import * as Comlink from "comlink"
import RenderWorker from "@/features/preview/imageEdit/worker/render.worker.ts?worker"
import type { RenderWorkerApi } from "@/features/preview/imageEdit/worker/render.worker"
import type { EditCapabilities, EditSession, ImageEditSource } from "@/features/preview/imageEdit/types"
import { idleResource } from "@/lib/idleResource"
import { deviceProfile } from "@/lib/deviceProfile"
import { edit } from "@/lib/pixelBudget"
import { recoverIfNewerBuild } from "@/lib/appUpdate"
import { WorkerGoneError, workerEndedError } from "@/lib/workers/ownedWorker.logic"

// The image editor's render worker, spun up on Edit. Each open session holds ONE use of it for its whole life,
// so the idle teardown (which frees the full-resolution source, the GPU context and the JPEG codec's wasm heap,
// which never shrinks) only starts once the editor is left.
const RENDER_WORKER_IDLE_MS = 30_000
const LABEL = "image edit render"

interface RenderWorkerResource {
	worker: Worker
	remote: Comlink.Remote<RenderWorkerApi>
	// Why the worker ended, once it broke or was torn down: its proxy is then released and a call in flight would never
	// answer.
	ended: Error | null
	// The calls in flight on it, each rejected at that moment.
	pending: Set<(reason: Error) => void>
	// The sessions open on it, each ended at that moment.
	sessions: Set<(reason: Error) => void>
}

// Ends every session and call on `resource`, before its proxy is released. Idempotent: the first reason stands.
function endResource(resource: RenderWorkerResource, reason: Error): void {
	if (resource.ended !== null) {
		return
	}

	resource.ended = reason

	for (const end of [...resource.sessions]) {
		end(reason)
	}

	for (const reject of [...resource.pending]) {
		reject(reason)
	}
}

// `run` on `resource`'s remote, rejected when the worker ends first. Each call registers itself only while in flight, so
// nothing it returned (an exported blob) is held once it is done.
async function callOn<T>(resource: RenderWorkerResource, run: (remote: Comlink.Remote<RenderWorkerApi>) => Promise<T>): Promise<T> {
	if (resource.ended !== null) {
		throw resource.ended
	}

	const ended = Promise.withResolvers<never>()

	resource.pending.add(ended.reject)

	try {
		return await Promise.race([run(resource.remote), ended.promise])
	} finally {
		resource.pending.delete(ended.reject)
	}
}

let live: RenderWorkerResource | null = null

const renderWorker = idleResource<RenderWorkerResource>(
	() => {
		const worker = new RenderWorker()
		const resource: RenderWorkerResource = {
			worker,
			remote: Comlink.wrap<RenderWorkerApi>(worker),
			ended: null,
			pending: new Set(),
			sessions: new Set()
		}

		worker.addEventListener("error", () => {
			// A deploy that changed this worker removes its old file (appUpdate.ts).
			recoverIfNewerBuild()
			endResource(resource, new WorkerGoneError(LABEL, "error"))
			renderWorker.invalidate(resource)
		})
		worker.addEventListener("messageerror", () => {
			endResource(resource, new WorkerGoneError(LABEL, "messageerror"))
			renderWorker.invalidate(resource)
		})

		live = resource

		return resource
	},
	resource => {
		if (live === resource) {
			live = null
		}

		// Not a break (that ended them already): sign-out, or the idle teardown, which no open session outlives.
		endResource(resource, workerEndedError(LABEL, "released at sign-out"))
		resource.remote[Comlink.releaseProxy]()
		resource.worker.terminate()
	},
	RENDER_WORKER_IDLE_MS
)

// Device facts do not change within a tab: asked of the first session's worker only.
let capabilities: Promise<EditCapabilities> | null = null

function probe(resource: RenderWorkerResource): Promise<EditCapabilities> {
	if (capabilities !== null) {
		return capabilities
	}

	const asked = callOn(resource, remote => remote.probe()).then(
		result => ({ ...result, maxPixels: edit(deviceProfile()) }),
		(error: unknown) => {
			// Asked again of the next worker, unless that happened meanwhile.
			if (capabilities === asked) {
				capabilities = null
			}

			throw error
		}
	)

	capabilities = asked

	return asked
}

// Pixels cross to the worker by transfer: the bitmap or buffer is detached here.
function transferred(source: ImageEditSource): ImageEditSource {
	switch (source.kind) {
		case "blob":
			return source
		case "bitmap":
			return Comlink.transfer(source, [source.bitmap])
		case "rgba":
			return Comlink.transfer(source, [source.data.buffer])
	}
}

function closedError(): Error {
	return new Error("image edit session closed")
}

export async function openEditSession(): Promise<{ session: EditSession; capabilities: EditCapabilities }> {
	const hold = Promise.withResolvers<undefined>()
	const acquired = Promise.withResolvers<RenderWorkerResource>()

	renderWorker
		.use(async resource => {
			acquired.resolve(resource)
			await hold.promise
		})
		// A worker that failed to start: nothing is held.
		.catch((error: unknown) => {
			acquired.reject(error)
		})

	const resource = await acquired.promise
	const lost = Promise.withResolvers<undefined>()
	// Why nothing more is asked of the worker, once the session is over.
	let ended: Error | null = null

	const end = (reason: Error): void => {
		if (ended !== null) {
			return
		}

		ended = reason
		resource.sessions.delete(end)
		hold.resolve(undefined)

		if (reason instanceof WorkerGoneError) {
			lost.resolve(undefined)
		}
	}

	resource.sessions.add(end)

	const opened = await Promise.all([callOn(resource, remote => remote.open()), probe(resource)]).catch((error: unknown) => {
		end(closedError())

		throw error
	})
	const [id, caps] = opened

	// `run` on the session's worker, while the session is open.
	const call = async <T>(run: (remote: Comlink.Remote<RenderWorkerApi>) => Promise<T>): Promise<T> => {
		if (ended !== null) {
			throw ended
		}

		return await callOn(resource, run)
	}

	const session: EditSession = {
		attach: async (canvas, cssWidth, cssHeight, devicePixelRatio) => {
			await call(remote => remote.attach(id, Comlink.transfer(canvas, [canvas]), cssWidth, cssHeight, devicePixelRatio))
		},
		resize: (cssWidth, cssHeight, devicePixelRatio) => {
			if (ended === null) {
				resource.remote.resize(id, cssWidth, cssHeight, devicePixelRatio).catch(() => undefined)
			}
		},
		load: (source, info) => call(remote => remote.load(id, transferred(source), info)),
		// Fire and forget: the worker keeps only the latest recipe and draws it on its next frame.
		render: (recipe, options) => {
			if (ended === null) {
				resource.remote.render(id, recipe, options).catch(() => undefined)
			}
		},
		filterThumbnails: (recipe, size) => call(remote => remote.filterThumbnails(id, recipe, size)),
		export: (recipe, target, meta) => call(remote => remote.export(id, recipe, target, meta)),
		// Frees the session in the worker, then lets the idle teardown start (the close is already posted, so it
		// runs before any teardown could).
		close: () => {
			if (ended !== null) {
				return
			}

			resource.remote.close(id).catch(() => undefined)
			end(closedError())
		},
		lost: lost.promise
	}

	return { session, capabilities: caps }
}

// Logout: the worker held this account's picture at full resolution; it goes now, open session or not.
export function releaseImageEditWorker(): void {
	if (live !== null) {
		renderWorker.invalidate(live)
	}
}
