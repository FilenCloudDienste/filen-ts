import type { File as SdkFile } from "@filen/sdk-rs"
import { driveItemName, type QuotaVerdict } from "@filen/shared"
import { abortSavePort, SAVE_PORT_SETTLE_MS } from "@filen/shared/savePort"
import { asDirectoryOrFile, narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { editedCopyName } from "@/features/drive/lib/copyName"
import { editedSaveTimes, outOfTrash, runPreviewSave, withOwnDirectory, type PreviewSaveDeps } from "@/features/drive/lib/previewSave.logic"
import { settleTransferFailure } from "@/features/transfers/lib/settle"
import { onTransferCancel } from "@/features/transfers/lib/transferStops"
import type { Transfer, TransfersStore } from "@/features/transfers/store/useTransfersStore"
import type { EncodeCapabilities } from "@/lib/media/playback/capabilities.logic"
import type { ActionOutcome } from "@/lib/actions/outcome"
import { log } from "@/lib/log"
import { RANGE_OUTAGE_TIMEOUT_MS } from "@/lib/media/rangePort"
import { asErrorDTO, ErrorWithDTO, plainErrorDTO } from "@/lib/sdk/errors"
import { exportBlockers, planExport, plannedRanges, sourceToOutputTime, type PlanContext } from "@/features/preview/videoEdit/lib/plan"
import { containerMime, videoSaveTargets } from "@/features/preview/videoEdit/lib/targets"
import type { Exporter } from "@/features/preview/videoEdit/exportClient"
import type { ExportWorkerProgress, ExportWorkerResult } from "@/features/preview/videoEdit/worker/exportApi"
import type {
	ExportProgress,
	TimeRange,
	VideoEditRecipe,
	VideoSaveErrorCode,
	VideoSaveOutcome,
	VideoSaveRefusal,
	VideoSaveTarget,
	VideoSourceInfo
} from "@/features/preview/videoEdit/types"

// A video export saved into the drive, end to end, from the page: the offline gate, the plan's own refusals, one new
// version of a file at a time, a re-check that the file was not changed elsewhere (an in-place save would otherwise
// make a version over someone else's), the copy's free name (resolved right before the upload, and held until the
// save ends so two copies never take the same one), then the export worker writing into the SDK worker's upload over
// a save port, as a transfer row (progress, ETA, cancel, pause; sign-out cancels it; a running row keeps the tab from
// closing unasked). The storage pre-flight runs on the estimate (+10 %), never handed to the upload as a size. The
// upload only finishes once the export committed: a cancel, a failure, a stall and a worker lost before its commit all
// end it without a version; a worker lost later changes nothing. After a new version, the watch state's resume point
// follows the edit as the worker wrote it.

// The quota pre-flight's margin over the plan's estimate.
const QUOTA_MARGIN = 1.1

// The worker beats every ~250 ms from the start of the export until it answers; none for this long means it is gone.
const HEARTBEAT_LOST_MS = 30_000

// No progress for this long (and the row free to move) is a stall: an export that will not finish. Progress is output
// written while exporting, then the upload's bytes once the export committed.
export const EXPORT_STALL_MS = 120_000

// The same while a read of the original is pending: the SDK holds it through an outage the page may not see (its
// network interface stays up), and fails it itself well before this.
const SOURCE_STALL_MS = RANGE_OUTAGE_TIMEOUT_MS

// The same while the upload has bytes to send. The SDK fails it itself, but over fetch only once a chunk went unanswered
// for its whole deadline, which grows with the chunk transfers allowed at once (about 110 minutes at the most of them)
// and may start up to 15 minutes into the outage. It reports a wait only from its second retry on.
const UPLOAD_STALL_MS = 150 * 60_000

// How long a worker asked to stop may take to answer before it is given up. It is shared with the other exports running,
// which end with it.
const CANCEL_GRACE_MS = 15_000

const WATCHDOG_INTERVAL_MS = 5_000

// A watchdog tick this late means the page itself was not running (a closed lid, a backgrounded tab), its worker frozen
// with it. Background timer throttling (up to a minute between ticks) also lands here.
const PAGE_SUSPENDED_MS = HEARTBEAT_LOST_MS

// ETA only once enough of the output exists to extrapolate from.
const ETA_MIN_FRACTION = 0.02

export interface VideoSaveRequest {
	// The file as the editor opened it.
	item: DriveItem
	recipe: VideoEditRecipe
	info: VideoSourceInfo
	target: VideoSaveTarget
	// Words a copy's name: "clip (edited).mp4", then "clip (edited 2).mp4"...
	copySuffix: (n: number) => string
}

export interface VideoSaveDeps {
	isOnline: () => boolean
	encodeCapabilities: () => Promise<EncodeCapabilities>
	// The account keeps versions; undefined when not known yet.
	versioning: () => boolean | undefined
	ios: () => boolean
	rootUuid: () => string
	getFileByStableUuid: (stableUuid: string) => Promise<SdkFile | undefined>
	// Names taken in a directory, lowercased as the server compares them.
	takenNames: (parent: string | null) => Promise<ReadonlySet<string>>
	// Serves `item`'s ranges on `port` under the abort `token`.
	openSourcePort: (port: MessagePort, item: DriveItem, token: string) => Promise<void>
	cancelSourceReads: (token: string) => void
	exporter: Exporter
	saveDeps: PreviewSaveDeps
	checkQuota: (neededBytes: bigint) => Promise<QuotaVerdict>
	transfers: Pick<TransfersStore, "add" | "settle" | "remove" | "setItem" | "setSize">
	isPaused: (transferId: string) => boolean
	// The transfer row's upload waits for its turn among the desktop host's files at once (never in a browser).
	waitingForTurn: (transferId: string) => boolean
	// The SDK holds the export's transfers on the network: there is none, or the transfer row's upload is sending a
	// failed request again.
	waitingForNetwork: (transferId: string) => boolean
	// The bytes the transfer row's upload has sent so far.
	uploadedBytes: (transferId: string) => number
	// Cancels the upload under the row's id, if one is open.
	cancelTransfer: (transferId: string) => void
	rebaseWatchState: (params: {
		stableUuid: string
		previous: { uuid: string; size: number }
		uuid: string
		size: number
		duration: number
		map: (seconds: number) => number | null
	}) => Promise<void>
	// Keeps the screen on; returns the release.
	keepAwake: () => () => void
	now: () => number
	setInterval: (run: () => void, ms: number) => unknown
	clearInterval: (handle: unknown) => void
}

export interface VideoSaveHandle {
	// The transfer row's id (also the export's).
	readonly id: string
	readonly done: Promise<VideoSaveOutcome>
	cancel(): void
	// Stops reporting progress to the editor; the save continues as its transfer row.
	detach(): void
}

// ── Running exports ─────────────────────────────────────────────────────────

interface RunningExport {
	// The file's stable uuid (its uuid when it has none): versions of one file share it.
	file: string
	target: VideoSaveTarget
	// A copy's name once resolved, lowercased, and the directory it goes into: no other copy takes it meanwhile.
	copy: { parent: string | null; name: string } | null
}

// Every save from start to settle, by save id.
const running = new Map<string, RunningExport>()
const runningListeners = new Set<() => void>()

function runningChanged(): void {
	for (const listener of [...runningListeners]) {
		listener()
	}
}

function fileKey(file: SdkFile): string {
	return file.stableUUID ?? file.uuid
}

// Whether a save of an edit of this file (a new version or a copy) is running, from any editor or none.
export function isVideoExportRunning(stableUuid: string): boolean {
	for (const entry of running.values()) {
		if (entry.file === stableUuid) {
			return true
		}
	}

	return false
}

// Calls `listener` whenever a save starts or ends; returns the unsubscribe (useSyncExternalStore's shape).
export function subscribeVideoExports(listener: () => void): () => void {
	runningListeners.add(listener)

	return () => {
		runningListeners.delete(listener)
	}
}

function refused(reason: VideoSaveRefusal, detail?: string): VideoSaveOutcome {
	if (detail !== undefined) {
		log.info("video-edit", `save refused (${reason})`, detail)
	}

	return { status: "refused", reason }
}

function failed(code: VideoSaveErrorCode, cause: unknown): VideoSaveOutcome {
	log.warn("video-edit", `save failed (${code})`, cause)

	return { status: "error", code }
}

export function exportProgressOf(progress: ExportWorkerProgress, elapsedMs: number): ExportProgress {
	const fraction = progress.outputDuration > 0 ? Math.min(1, Math.max(0, progress.outputSeconds / progress.outputDuration)) : 0

	return {
		fraction,
		bytesWritten: progress.bytesWritten,
		etaSeconds: fraction >= ETA_MIN_FRACTION && fraction < 1 ? Math.ceil(((elapsedMs / 1000) * (1 - fraction)) / fraction) : null
	}
}

export function startVideoSave(
	deps: VideoSaveDeps,
	request: VideoSaveRequest,
	onProgress?: (progress: ExportProgress) => void
): VideoSaveHandle {
	const id = crypto.randomUUID()
	const base = asDirectoryOrFile(request.item)
	let report = onProgress
	let cancelRequested = false
	let cancelRun: (() => void) | null = null

	const cancel = (): void => {
		cancelRequested = true
		cancelRun?.()
	}

	const start = (): Promise<VideoSaveOutcome> => {
		if (base.type !== "file") {
			return Promise.resolve(refused("target", "not a file"))
		}

		const file = fileKey(base.data)

		// One new version of a file at a time: a second would stack on the first, made from the same original.
		if (request.target === "inPlace" && [...running.values()].some(entry => entry.file === file && entry.target === "inPlace")) {
			return Promise.resolve(refused("busy"))
		}

		const entry: RunningExport = { file, target: request.target, copy: null }

		running.set(id, entry)
		runningChanged()

		// The row's cancel, a sign-out's included: before its upload is open, the SDK has nothing to cancel under its id.
		const release = onTransferCancel(id, cancel)

		return runSave(deps, request, id, entry, {
			progress: progress => {
				report?.(progress)
			},
			cancelled: () => cancelRequested,
			onRun: stop => {
				cancelRun = stop
			}
		}).finally(() => {
			release()
			running.delete(id)
			runningChanged()
		})
	}

	return {
		id,
		done: start(),
		cancel,
		detach: () => {
			report = undefined
		}
	}
}

// What the watchdog judges a running export by.
interface Liveness {
	lastBeat: number
	lastAdvance: number
	written: number
	seconds: number
	uploaded: number
	// A read of the original waits for its bytes.
	sourcePending: boolean
	// The output waits for the upload to take more of it.
	uploadPending: boolean
	// The export handed over its whole output; only the upload is left.
	committed: boolean
	// The worker's answer is in: it beats no more.
	answered: boolean
	// When the export was first asked to stop.
	stoppedAt: number | null
}

interface SaveHooks {
	progress: (progress: ExportProgress) => void
	cancelled: () => boolean
	onRun: (cancel: () => void) => void
}

// The copy's free name in `parent`, held by `entry` from here on: the directory's names and every name a running save
// holds there are taken.
async function reserveCopyName(
	deps: VideoSaveDeps,
	request: VideoSaveRequest,
	entry: RunningExport,
	name: string,
	parent: string | null
): Promise<string> {
	const taken = new Set(await deps.takenNames(parent))

	for (const other of running.values()) {
		if (other !== entry && other.copy?.parent === parent) {
			taken.add(other.copy.name)
		}
	}

	const copyName = editedCopyName(
		name,
		videoSaveTargets({ name, container: request.info.container }).copyExtension,
		request.copySuffix,
		taken
	)

	entry.copy = { parent, name: copyName.toLowerCase() }

	return copyName
}

async function runSave(
	deps: VideoSaveDeps,
	request: VideoSaveRequest,
	id: string,
	entry: RunningExport,
	hooks: SaveHooks
): Promise<VideoSaveOutcome> {
	const { item, recipe, info, target } = request
	const base = asDirectoryOrFile(item)

	if (base.type !== "file") {
		return refused("target", "not a file")
	}

	if (!deps.isOnline()) {
		return refused("offline")
	}

	const name = driveItemName(base)
	const context: PlanContext = { name, versioning: deps.versioning(), ios: deps.ios() }
	const caps = await deps.encodeCapabilities()
	const plan = planExport(recipe, info, caps, context)
	const blockers = exportBlockers(recipe, info, caps, context)

	if (blockers.length > 0) {
		return refused("unavailable", blockers.join(", "))
	}

	if (!plan.targets.includes(target)) {
		return refused("target", `${target} is not offered for this file`)
	}

	const stableUuid = target === "inPlace" ? base.data.stableUUID : undefined
	let own: DriveItem | undefined

	if (stableUuid === undefined) {
		// A file shared out on its own finds its directory now (withOwnDirectory), once: the upload takes what it found.
		own = await withOwnDirectory(item, deps.saveDeps.getFile)

		if (own === undefined) {
			return { status: "remoteChanged", currentUuid: null }
		}
	} else {
		// A new version must be of the version the edit was made on, under the name and in the directory it has by now: a
		// rename or a move since the editor opened keeps the version.
		const head = await deps.getFileByStableUuid(stableUuid)

		if (head?.uuid !== base.data.uuid) {
			return { status: "remoteChanged", currentUuid: head?.uuid ?? null }
		}

		own = narrowItem(outOfTrash(head))
	}

	const parent = own.data.parent === deps.rootUuid() ? null : own.data.parent

	if (hooks.cancelled()) {
		return { status: "cancelled" }
	}

	// Resolved now rather than when the editor asked: a copy saved meanwhile (here or elsewhere) has its name listed.
	const copyName = target === "copy" ? await reserveCopyName(deps, request, entry, name, parent) : null

	if (hooks.cancelled()) {
		return { status: "cancelled" }
	}

	const row: Omit<Transfer, "paused"> = {
		id,
		direction: "upload",
		name: copyName ?? driveItemName(asDirectoryOrFile(own)),
		size: plan.estimateBytes,
		bytesTransferred: 0,
		status: "uploading",
		parentUuid: parent,
		startedAt: deps.now()
	}

	deps.transfers.add(row)

	const releaseAwake = deps.keepAwake()
	const save = new MessageChannel()
	const source = new MessageChannel()
	const token = crypto.randomUUID()
	const started = deps.now()
	const liveness: Liveness = {
		lastBeat: started,
		lastAdvance: started,
		written: -1,
		seconds: -1,
		uploaded: -1,
		sourcePending: false,
		uploadPending: false,
		committed: false,
		answered: false,
		stoppedAt: null
	}
	let stalled: VideoSaveErrorCode | null = null
	// Asked to stop: ends a storage check still under way, during which nothing reads the save port, so a worker waiting to
	// write could not answer its cancel.
	const stopped = Promise.withResolvers<null>()

	try {
		await deps.openSourcePort(source.port1, item, token)

		const run = deps.exporter.run(
			{
				exportId: id,
				source: source.port2,
				size: Number(base.data.size),
				recipe,
				info,
				caps,
				context,
				output: save.port1,
				fallbackCreationTime: Number(editedSaveTimes(item, deps.now()).created)
			},
			progress => {
				const now = deps.now()

				liveness.lastBeat = now

				if (progress.bytesWritten !== liveness.written || progress.outputSeconds !== liveness.seconds) {
					liveness.written = progress.bytesWritten
					liveness.seconds = progress.outputSeconds
					liveness.lastAdvance = now
				}

				const sourcePending = progress.sourcePending === true
				const uploadPending = progress.uploadPending === true

				// The transfer moved again: the export gets a full window to make something of it.
				if ((liveness.sourcePending && !sourcePending) || (liveness.uploadPending && !uploadPending)) {
					liveness.lastAdvance = now
				}

				liveness.sourcePending = sourcePending
				liveness.uploadPending = uploadPending

				if (progress.phase === "committed" && !liveness.committed) {
					liveness.committed = true
					liveness.lastAdvance = now
				}

				hooks.progress(exportProgressOf(progress, now - started))
			}
		)
		// Its source reads end too: a healthy worker waiting on one answers at once.
		const stopExport = (): void => {
			liveness.stoppedAt ??= deps.now()
			run.cancel()
			deps.cancelSourceReads(token)
		}
		const stop = (): void => {
			stopExport()
			stopped.resolve(null)
			deps.cancelTransfer(id)
		}
		const answer = run.result.then(result => {
			liveness.answered = true

			if (result.status === "done" || (result.status === "error" && result.cause === "upload")) {
				liveness.committed = true
			}

			return result
		})

		hooks.onRun(stop)

		if (hooks.cancelled()) {
			stop()
		}

		let lastTick = deps.now()
		const watchdog = deps.setInterval(() => {
			const now = deps.now()
			const gap = now - lastTick

			lastTick = now

			// The time the page missed is not held against the worker: shifting its windows rather than restarting them
			// keeps a throttled page (a late tick every time) detecting a dead worker, one interval's worth per tick.
			if (gap > PAGE_SUSPENDED_MS) {
				const missed = gap - WATCHDOG_INTERVAL_MS

				liveness.lastBeat = Math.min(now, liveness.lastBeat + missed)
				liveness.lastAdvance = Math.min(now, liveness.lastAdvance + missed)

				if (liveness.stoppedAt !== null) {
					liveness.stoppedAt = Math.min(now, liveness.stoppedAt + missed)
				}
			}

			// Asked to stop, by a verdict here or a cancel: that stands. The transfer's cancel is sent again, since one sent
			// before the upload registered reached nothing.
			if (liveness.stoppedAt !== null) {
				deps.cancelTransfer(id)

				if (now - liveness.stoppedAt > CANCEL_GRACE_MS) {
					run.abandon()
				}

				return
			}

			if (!liveness.answered && now - liveness.lastBeat > HEARTBEAT_LOST_MS) {
				// Past its commit the upload needs nothing more from the worker, and decides alone.
				if (!liveness.committed) {
					stalled = "workerLost"
					stop()
				}

				run.abandon()

				return
			}

			// Ended without a commit: a paused or queued upload would not notice that its writer is gone.
			if (liveness.answered && !liveness.committed) {
				stop()

				return
			}

			// A paused row, or one whose upload waits for its turn or for the network, makes no progress by design: its
			// stall window starts over once it moves again.
			if (deps.isPaused(id) || deps.waitingForTurn(id) || deps.waitingForNetwork(id)) {
				liveness.lastAdvance = now

				return
			}

			let stallMs = EXPORT_STALL_MS

			if (liveness.committed) {
				const uploaded = deps.uploadedBytes(id)

				if (uploaded !== liveness.uploaded) {
					liveness.uploaded = uploaded
					liveness.lastAdvance = now

					return
				}

				// Once every byte is up, the upload is finishing the file, which gets as long as the worker waits for it.
				// Bounded here too, since the worker's own wait ends without ending the upload.
				stallMs = uploaded >= liveness.written ? SAVE_PORT_SETTLE_MS : UPLOAD_STALL_MS
			} else if (liveness.uploadPending) {
				stallMs = UPLOAD_STALL_MS
			} else if (liveness.sourcePending) {
				stallMs = SOURCE_STALL_MS
			}

			if (now - liveness.lastAdvance > stallMs) {
				stalled = "stalled"
				stop()
			}
		}, WATCHDOG_INTERVAL_MS)

		let uploaded: ActionOutcome<DriveItem>
		let exported: ExportWorkerResult

		try {
			const upload = runPreviewSave(
				{
					...deps.saveDeps,
					checkQuota: async needed => {
						const verdict = await Promise.race([stopped.promise, deps.checkQuota(needed)])

						if (verdict === null) {
							throw new ErrorWithDTO(plainErrorDTO("stopped before the upload", "Cancelled"))
						}

						return verdict
					}
				},
				{
					item: own,
					// Queued with the other transfers under the desktop app's files at once, unlike an editor's save.
					content: { port: save.port2, quotaBytes: plan.estimateBytes * QUOTA_MARGIN, transferId: id, fileTurn: true },
					...(copyName === null ? {} : { asNewFile: copyName }),
					times: editedSaveTimes(item, deps.now()),
					mime: containerMime(plan.container)
				}
			)
				.catch((error: unknown): ActionOutcome<DriveItem> => {
					// Only the storage check rejects, the port still here.
					abortSavePort(save.port2, "cancelled")

					return { status: "error", dto: asErrorDTO(error) }
				})
				.then(outcome => {
					// Refused or failed before the export finished: it stops writing into a port nobody reads.
					if (outcome.status === "error") {
						stopExport()
					}

					return outcome
				})

			;[uploaded, exported] = await Promise.all([upload, answer])
		} finally {
			deps.clearInterval(watchdog)
		}

		return await settle(deps, request, {
			id,
			uploaded,
			exported,
			committed: liveness.committed,
			stalled,
			plan,
			copyName,
			cancelled: hooks.cancelled()
		})
	} catch (error) {
		// Ports never handed over (the source could not be opened) are closed here; handed-over ones are their holders'.
		save.port1.close()
		save.port2.close()
		source.port2.close()
		deps.transfers.settle(id, "error")

		return failed("unknown", error)
	} finally {
		deps.cancelSourceReads(token)
		source.port1.close()
		releaseAwake()
	}
}

async function settle(
	deps: VideoSaveDeps,
	request: VideoSaveRequest,
	result: {
		id: string
		uploaded: ActionOutcome<DriveItem>
		exported: ExportWorkerResult
		// The export handed over its whole output, whatever its worker answered after.
		committed: boolean
		stalled: VideoSaveErrorCode | null
		plan: ReturnType<typeof planExport>
		copyName: string | null
		// The editor (or the row) asked for a cancel.
		cancelled: boolean
	}
): Promise<VideoSaveOutcome> {
	const { id, uploaded, exported, stalled, plan, copyName } = result
	const { transfers } = deps

	// The upload only finishes on the export's commit, so a made file is the export's whole output, whatever the
	// worker could still report after it (it may have died meanwhile).
	if (uploaded.status === "success") {
		const saved = asDirectoryOrFile(uploaded.item)

		transfers.settle(id, "done")
		transfers.setItem(id, uploaded.item)

		// The row held the estimate until now.
		if (saved.type === "file") {
			transfers.setSize(id, Number(saved.data.size))
		}

		if (exported.status !== "done") {
			log.warn("video-edit", "the upload made the file but the export worker did not report done", exported)
		}

		if (copyName === null && saved.type === "file") {
			// What the worker wrote; the plan's ranges (which may differ by a frame or two) only when it did not say.
			const written =
				exported.status === "done"
					? { bounds: exported.bounds, duration: exported.outputDuration }
					: { bounds: plannedRanges(request.recipe, request.info, plan.mode), duration: plan.outputDuration }

			await rebaseWatch(deps, request, saved.data, written.bounds, written.duration)
		}

		return { status: "done", item: uploaded.item }
	}

	if (stalled !== null) {
		transfers.settle(id, "error")

		return failed(stalled, exported)
	}

	if (exported.status === "error" && exported.refusal !== null) {
		transfers.settle(id, "error")

		return refused(exported.refusal, exported.message)
	}

	if (uploaded.dto.kind === "MaxStorageReached") {
		transfers.settle(id, "cancelled")
		transfers.remove(id)

		return refused("quota", uploaded.dto.message)
	}

	// The export's own failure, which ended the upload as cancelled. After the commit only the upload's end counts.
	if (exported.status === "error" && !result.committed) {
		transfers.settle(id, "error")

		return failed(exported.cause === "workerLost" ? "workerLost" : "unknown", exported.message)
	}

	// A cancel (the editor's, the row's, a sign-out) drops the row; anything else (the upload failed, which stopped the
	// export) stays as a failed row.
	if (result.cancelled) {
		transfers.settle(id, "cancelled")
		transfers.remove(id)

		return { status: "cancelled" }
	}

	return settleTransferFailure(transfers, id, uploaded.dto) ? { status: "cancelled" } : failed("uploadFailed", uploaded.dto.message)
}

async function rebaseWatch(
	deps: VideoSaveDeps,
	request: VideoSaveRequest,
	saved: SdkFile,
	bounds: readonly TimeRange[],
	duration: number
): Promise<void> {
	const original = asDirectoryOrFile(request.item)

	if (original.type !== "file" || saved.stableUUID === undefined) {
		return
	}

	await deps
		.rebaseWatchState({
			stableUuid: saved.stableUUID,
			previous: { uuid: original.data.uuid, size: Number(original.data.size) },
			uuid: saved.uuid,
			size: Number(saved.size),
			duration,
			map: seconds => sourceToOutputTime(bounds, request.recipe.speed, seconds)
		})
		.catch((error: unknown) => {
			log.warn("video-edit", "moving the watch state onto the edited version failed", error)
		})
}
