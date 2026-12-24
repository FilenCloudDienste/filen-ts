import * as Comlink from "comlink"
import ExportWorker from "@/features/preview/videoEdit/worker/export.worker.ts?worker"
import type {
	ExportWorkerApi,
	ExportWorkerProgress,
	ExportWorkerResult,
	StartExportArgs
} from "@/features/preview/videoEdit/worker/exportApi"
import { idleResource } from "@/lib/idleResource"
import { recoverIfNewerBuild } from "@/lib/appUpdate"
import { settleGuard } from "@/lib/workers/settleGuard"

// The page's handle on the export worker, spun up for an export (or a plan) and torn down once idle: the demuxer, the
// codecs and the GPU pass are freed with it.
const EXPORT_WORKER_IDLE_MS = 30_000

interface ExportWorkerResource {
	worker: Worker
	remote: Comlink.Remote<ExportWorkerApi>
	// Settles when the worker died (a crash, an out-of-memory kill) or was given up: a call in flight would never answer.
	lost: PromiseWithResolvers<string>
	// Torn down: its released proxy throws at any use.
	gone: boolean
}

// Ends every run on `resource` and terminates it; the next export starts a fresh worker.
function loseWorker(resource: ExportWorkerResource, message: string): void {
	resource.lost.resolve(message)
	exportWorker.invalidate(resource)
}

const exportWorker = idleResource<ExportWorkerResource>(
	() => {
		const worker = new ExportWorker({ name: "video-export" })
		const resource: ExportWorkerResource = {
			worker,
			remote: Comlink.wrap<ExportWorkerApi>(worker),
			lost: Promise.withResolvers<string>(),
			gone: false
		}

		worker.addEventListener("error", event => {
			// A deploy that changed this worker removes its old file (appUpdate.ts).
			recoverIfNewerBuild()
			loseWorker(resource, event.message || "the export worker stopped")
		})

		return resource
	},
	resource => {
		resource.gone = true
		resource.remote[Comlink.releaseProxy]()
		resource.worker.terminate()
	},
	EXPORT_WORKER_IDLE_MS
)

// One export run in the worker: its answer, and how to stop it.
export interface ExportRun {
	result: Promise<ExportWorkerResult>
	cancel(): void
	// Gives up on a worker that does not answer: terminates it, for every export it runs, and settles `result` (as
	// cancelled after a cancel(), else as the worker's loss). Nothing once the run answered. Idempotent.
	abandon(): void
}

export interface Exporter {
	run(args: StartExportArgs, onProgress: (progress: ExportWorkerProgress) => void): ExportRun
}

// The worker holds one use for the export's whole life, so its idle teardown never cuts one short.
export const exporter: Exporter = {
	run(args, onProgress) {
		let live: ExportWorkerResource | null = null
		let cancelled = false
		let answered = false
		// A report that arrives after the export ended would show it running again.
		const progress = settleGuard(onProgress)
		const result = exportWorker.use(async resource => {
			live = resource

			if (cancelled) {
				args.source.close()
				args.output.close()

				return { status: "cancelled" } satisfies ExportWorkerResult
			}

			return await Promise.race([
				resource.remote.startExport(Comlink.transfer(args, [args.source, args.output]), Comlink.proxy(progress.callback)),
				resource.lost.promise.then((message): ExportWorkerResult =>
					cancelled ? { status: "cancelled" } : { status: "error", message, refusal: null, cause: "workerLost" }
				)
			])
		})

		return {
			result: result
				.finally(() => {
					answered = true
					progress.settle()
				})
				.catch((error: unknown): ExportWorkerResult => ({
					status: "error",
					message: error instanceof Error ? error.message : String(error),
					refusal: null
				})),
			cancel: () => {
				cancelled = true

				if (live?.gone === false) {
					void live.remote.cancel(args.exportId).catch(() => undefined)
				}
			},
			abandon: () => {
				if (live !== null && !answered) {
					loseWorker(live, "the export worker stopped answering")
				}
			}
		}
	}
}
