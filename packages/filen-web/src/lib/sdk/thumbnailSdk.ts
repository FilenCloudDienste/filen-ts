import type * as Comlink from "comlink"
import type { AnyFile, JsClientConfig } from "@filen/sdk-rs"
import ThumbnailWorker from "@/workers/thumbnail.worker.ts?worker"
import type { ThumbnailWorkerApi } from "@/workers/thumbnail.worker"
import type { SdkThumbnailResult } from "@/workers/sdkRuntime"
import type { RawPreviewResult } from "@/features/preview/lib/rawPreview.logic"
import { sdkApi } from "@/lib/sdk/client"
import { sessionHandoff } from "@/lib/sdk/sessionHandoff"
import { onSessionEpoch, sessionEpoch } from "@/lib/sdk/sessionEpoch"
import { noteSessionRejection } from "@/lib/sdk/sessionHealth"
import { statelessWorker, type WorkerHandle } from "@/lib/workers/ownedWorker"
import { trackWorkerCalls } from "@/e2e-hooks/sdkCalls"
import { EarlyCancels } from "@/workers/earlyCancels"
import { getAppliedTransferConfig } from "@/features/settings/lib/transferConfig"
import { SDK_THUMBNAIL_DECODES } from "@/features/drive/lib/thumbnails.logic"
import { log } from "@/lib/log"
import { onSdkNetworkChange, sdkNetworkIsOnline } from "@/lib/sdk/sdkNetwork"

// Every thumbnail decode of the page runs in an SDK instance of its own, in its own worker (thumbnail.worker.ts),
// never in the SDK worker: wasm memory never shrinks, and decodes grow it by up to their memory budget each, which
// the session-long SDK worker would keep for good. This worker starts on the first decode and is terminated once it
// has sat idle, which returns its memory to the OS; sign-out terminates it at once, busy or not, with every other
// preview worker. Its session is a copy of the SDK worker's (sessionHandoff, as the service worker's), taken on the
// first call that needs one; a session change (sessionEpoch.ts) ends a worker holding the old one at once.

// The heavier engines' idle period (docxEngine.ts, presentationEngine.ts): a start costs an SDK instantiation and its
// threads, so a pause in scrolling should not pay it again.
const THUMBNAIL_SDK_IDLE_MS = 60_000

// The rayon pool only decrypts and hashes the chunks the decodes read; the decodes run on the SDK's own decode
// workers (as many as SDK_THUMBNAIL_DECODES). Each thread costs ~3 MB of the worker's memory.
const THUMBNAIL_SDK_THREADS = 2

const LABEL = "thumbnail-sdk"

type Remote = Comlink.Remote<ThumbnailWorkerApi>

interface Prepared {
	readonly remote: Remote
	readonly ready: Promise<void>
	// The session this worker holds or is taking, and the epoch it was copied at.
	session: { epoch: number; adopted: Promise<void> } | null
	// It holds the offline source's mode and files: deltas reach it from now on.
	synced: boolean
}

// The desktop offline store's stored files and the page's online state, as the offline store hands them over
// (features/offline/lib/offlineStore.ts); null in a browser.
export interface ThumbnailOfflineSource {
	files(): Iterable<string>
	size(): number
	offline(): boolean
}

const prepared = new WeakMap<WorkerHandle<ThumbnailWorkerApi>, Prepared>()
// The worker running now, if any: one at a time.
let live: WorkerHandle<ThumbnailWorkerApi> | null = null
// Art cancels that reached no worker: the call they name has not been sent yet.
const earlyCancels = new EarlyCancels()
let offlineSource: ThumbnailOfflineSource | null = null

function clientConfig(): JsClientConfig {
	return { ...getAppliedTransferConfig(), thumbnailDecodeConcurrency: SDK_THUMBNAIL_DECODES }
}

const pool = statelessWorker<ThumbnailWorkerApi>(
	() => new ThumbnailWorker(),
	THUMBNAIL_SDK_IDLE_MS,
	LABEL,
	(handle, reason) => {
		if (live === handle) {
			live = null
		}

		log.debug(LABEL, `worker terminated (${reason.message})`)
	}
)

// Starts the worker's SDK once: from the SDK worker's compiled module (shared, not copied), so only instantiation
// and the threads' start are paid. A worker that fails to start is replaced on the next call.
function prepare(handle: WorkerHandle<ThumbnailWorkerApi>): Prepared {
	const held = prepared.get(handle)

	if (held !== undefined) {
		return held
	}

	live = handle

	const remote = import.meta.env.VITE_E2E === "1" ? trackWorkerCalls(handle.remote, LABEL) : handle.remote
	const startedAt = performance.now()

	// Ahead of the start (Comlink keeps the order); the SDK starts online.
	if (!sdkNetworkIsOnline()) {
		postNetwork(remote, false)
	}

	const ready = (async () => {
		const module = await sdkApi.wasmModule().catch((e: unknown) => {
			log.warn(LABEL, "the SDK worker's module is unavailable; compiling", e)

			return null
		})

		await remote.start(module, THUMBNAIL_SDK_THREADS, clientConfig())
		syncOffline(handle)
		log.debug(
			LABEL,
			`worker started in ${String(Math.round(performance.now() - startedAt))} ms (${module === null ? "compiled" : "shared module"}, ${String(THUMBNAIL_SDK_THREADS)} threads)`
		)
	})()

	ready.catch((e: unknown) => {
		log.warn(LABEL, "worker failed to start", e)
		pool.invalidate(handle)
	})

	const state: Prepared = { remote, ready, session: null, synced: false }

	prepared.set(handle, state)

	return state
}

function postNetwork(remote: Remote, online: boolean): void {
	remote.setNetworkOnline(online).catch((e: unknown) => {
		log.debug(LABEL, "network state not posted", e)
	})
}

onSdkNetworkChange(online => {
	const state = live === null ? undefined : prepared.get(live)

	if (state !== undefined) {
		postNetwork(state.remote, online)
	}
})

function posted(call: Promise<void>): void {
	call.catch((e: unknown) => {
		log.debug(LABEL, "offline state not posted", e)
	})
}

// A started worker gets the offline mode, and the stored files when there are any, then every delta: Comlink keeps the
// order, so a delta is neither lost nor applied twice. A 100 000-file set is about 3.7 MB of strings per start.
function syncOffline(handle: WorkerHandle<ThumbnailWorkerApi>): void {
	const state = prepared.get(handle)
	const source = offlineSource

	if (state === undefined) {
		return
	}

	if (source !== null) {
		posted(state.remote.setOfflineMode(source.offline()))

		if (source.size() > 0) {
			posted(state.remote.setOfflineFiles([...source.files()]))
		}
	}

	state.synced = true
}

// The running worker, once it holds the offline state.
function syncedWorker(): Prepared | undefined {
	const state = live === null ? undefined : prepared.get(live)

	return state?.synced === true ? state : undefined
}

// A worker that started before the source was set holds no mode yet: it gets it now (the files follow with the
// store's first snapshot).
export function setThumbnailOfflineSource(source: ThumbnailOfflineSource): void {
	offlineSource = source
	thumbnailOfflineModeChanged(source.offline())
}

// A snapshot of the store: its whole file list replaces the running worker's.
export function thumbnailOfflineReplaced(files: string[]): void {
	const state = syncedWorker()

	if (state !== undefined) {
		posted(state.remote.setOfflineFiles(files))
	}
}

export function thumbnailOfflineChanged(added: string[], removed: string[]): void {
	const state = syncedWorker()

	if (state !== undefined) {
		posted(state.remote.changeOfflineFiles(added, removed))
	}
}

export function thumbnailOfflineModeChanged(offline: boolean): void {
	const state = syncedWorker()

	if (state !== undefined) {
		posted(state.remote.setOfflineMode(offline))
	}
}

// The session, copied into the worker once. Never one older than the current epoch: a change while it is copied
// fails the copy, and the epoch listener below ends the worker.
function adoptSession(state: Prepared): Promise<void> {
	const epoch = sessionEpoch()

	if (state.session !== null) {
		return state.session.epoch === epoch ? state.session.adopted : Promise.reject(new Error("the thumbnail SDK holds a past session"))
	}

	const adopted = (async () => {
		const { blob, config } = await sessionHandoff()

		if (sessionEpoch() !== epoch) {
			throw new Error("the session changed while the thumbnail SDK took it")
		}

		await state.remote.adoptSession(blob, { ...config, thumbnailDecodeConcurrency: SDK_THUMBNAIL_DECODES })
		log.debug(LABEL, "session adopted")
	})()
	const session = { epoch, adopted }

	state.session = session
	// A copy that failed (signed out, say) is taken again by the next call.
	adopted.catch(() => {
		if (state.session === session) {
			state.session = null
		}
	})

	return adopted
}

// Another sign-in, a password change or a sign-out: a worker holding (or taking) the previous session ends now, its
// calls in flight with it, and the next call starts a fresh one. One that only ever served public links keeps going.
onSessionEpoch(() => {
	const handle = live

	if (handle !== null && (prepared.get(handle)?.session ?? null) !== null) {
		log.debug(LABEL, "session changed; ending the worker")
		pool.invalidate(handle)
	}
})

function run<R>(authed: boolean, call: (remote: Remote) => Promise<R>): Promise<R> {
	const result = pool.use(async handle => {
		const state = prepare(handle)

		await state.ready

		if (authed) {
			await adoptSession(state)
		}

		return await call(state.remote)
	})

	// An API key the server no longer accepts reaches the session check from here too. A failed decode is no
	// evidence about the network, so it never asks for a reachability probe.
	result.catch(noteSessionRejection)

	return result
}

function cancelled(): DOMException {
	return new DOMException("thumbnail art cancelled", "AbortError")
}

export const thumbnailSdk = {
	// A drive file's thumbnail (sdk.worker.ts persists it).
	makeThumbnail: (file: AnyFile, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> =>
		run<SdkThumbnailResult>(true, remote => remote.makeThumbnail(file, maxWidth, maxHeight, lossyQuality)),
	// Bytes the page holds (an upload that just landed, an embedded preview).
	makeThumbnailFromFile: (file: File, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> =>
		run<SdkThumbnailResult>(true, remote => remote.makeThumbnailFromFile(file, maxWidth, maxHeight, lossyQuality)),
	// A public link's file, and bytes of one, without a session.
	makeLinkedThumbnail: (file: AnyFile, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> =>
		run<SdkThumbnailResult>(false, remote => remote.makeLinkedThumbnail(file, maxWidth, maxHeight, lossyQuality)),
	makeLinkedThumbnailFromFile: (file: File, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> =>
		run<SdkThumbnailResult>(false, remote => remote.makeLinkedThumbnailFromFile(file, maxWidth, maxHeight, lossyQuality)),
	// An audio file's embedded cover, transferred to the worker.
	makeCoverThumbnail: (cover: Uint8Array, maxWidth: number, maxHeight: number, lossyQuality: number): Promise<SdkThumbnailResult> =>
		run<SdkThumbnailResult>(true, remote => remote.makeCoverThumbnail(cover, maxWidth, maxHeight, lossyQuality)),
	// A range of a file (an embedded cover, a sidecar image) as Videos art. Cancelled by `token` through cancel().
	makeArtFromRange: (
		file: AnyFile,
		range: { offset: number; size: number },
		size: { maxWidth: number; maxHeight: number; lossyQuality: number },
		token: string
	): Promise<SdkThumbnailResult | { type: "notImage" }> =>
		run<SdkThumbnailResult | { type: "notImage" }>(true, remote =>
			earlyCancels.take(token) ? Promise.reject(cancelled()) : remote.makeArtFromRange(file, range, size, token)
		),
	// A stored RAW's embedded preview from its local copy, offline; null when the copy is not served or unreadable (the
	// caller reads through the SDK then). Needs no session. Cancelled by `token` through cancel().
	makeLocalRawPreview: (uuid: string, size: number, token: string): Promise<RawPreviewResult | null> =>
		run<RawPreviewResult | null>(false, remote =>
			earlyCancels.take(token) ? Promise.reject(cancelled()) : remote.makeLocalRawPreview(uuid, size, token)
		),
	cancel: (token: string): void => {
		const handle = live
		const state = handle === null ? undefined : prepared.get(handle)

		if (state === undefined) {
			earlyCancels.add(token)

			return
		}

		// The worker remembers a token whose call it has not received yet.
		void state.remote.cancel(token).catch(() => undefined)
	}
}

// The desktop app locked: an idle worker (and the session copy in it) goes now rather than after its idle period.
export function releaseIdleThumbnailSdk(): void {
	pool.disposeIfIdle()
}
