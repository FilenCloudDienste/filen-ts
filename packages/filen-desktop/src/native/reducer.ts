import type { ErrorKind, HaltReason, SyncPairInfo, SyncPassEvent, SyncPassReport, SyncProblemPage, WatchStatus } from "@filen/sdk-rs"
import type {
	DesktopSyncDeletionDecision,
	DesktopSyncHalt,
	DesktopSyncIssueCounts,
	DesktopSyncRefusal,
	DesktopSyncRetryOutcome,
	DesktopSyncStage,
	DesktopSyncTransfer
} from "@filen/shared/desktop"
import {
	type FromNative,
	type NativeActivity,
	type NativeAggregate,
	type NativePairRuntime,
	SYNC_TRANSFERS_KEPT
} from "../shared/nativeProtocol.ts"
import { transferRetryStateOf } from "@filen/shared/transferRetry"
import { stripVerbatimIn } from "../shared/verbatimPath.ts"
import { modeName, type NativeSdk } from "./addon.ts"
import { actionFailureText, classify, clip, clipPath, failureText } from "./errors.ts"
import { deletionDecision, refusal, reportSplit, unlistedUnsyncable } from "./plans.ts"

// How often at most the host reports what changed: overview pushes stay at 4 Hz however fast the engine emits.
export const FEED_INTERVAL_MS = 250
// Activity waiting for the next report; main keeps 200 per pair, so a burst past this drops its oldest entries.
const ACTIVITY_BUFFER = 1000
// The most remote directories the engine creates, or items it trashes, with one request (its SYNC_BULK_CHUNK). It
// announces them all before it sends it.
const ENGINE_BULK_CHUNK = 50

// What the host knows live about one pair, beyond what the engine stores.
export interface PairRuntime {
	syncing: boolean
	// The running pass's planned actions, and how many of them it has begun, or landed for file transfers.
	planned: number | null
	done: number
	// In flight, newest first: a transfer enters with its first progress and leaves once its bytes reach its size, it
	// landed or failed, or the pass ends.
	transfers: DesktopSyncTransfer[]
	lastSyncedAt: number | null
	lastError: string | null
	issues: DesktopSyncIssueCounts
	// Why each watcher no longer hears every change, null while it does (WatchStatus.localEventsDegraded and
	// remoteEventsDegraded). Replaced only when a reason changes, so a changed object is a changed reason.
	degraded: PairDegraded
	// The actions in flight of those announced before they run (all but file transfers), oldest first: one, or what one
	// request creates or trashes. Reported once the next one begins, a transfer moves, lands or fails, or the
	// pass is interrupted or completes. One that failed leaves on its ActionFailed.
	pending: NativeActivity[]
	// Before a pass starts: waiting for the cloud listing, or reading the local directory.
	stage: DesktopSyncStage | null
	halted: DesktopSyncHalt | null
	// A pass retrying the server after it was offline, until the pass shows it reached it (SERVER_ANSWERED, its
	// end, or a clean watch status): the aggregate stays offline through the outage's retries. Planned is no sign of it,
	// as the engine plans from its cache, so a retry waiting for another device's drive-write lock reads as offline until
	// it has the lock.
	retryingOffline: boolean
	refused: DesktopSyncRefusal | null
	// What became of the user's last decision on the held deletions, and the token of the batch it left held.
	heldDecision: HeldDecision | null
	// The pair's cloud directory was deleted or trashed. The engine keeps retrying it, so only a pass that succeeds
	// (after a restore from the trash) clears it; a failed or offline retry, or a paused pass that read nothing, keeps it.
	rootDeleted: boolean
	// Counts the passes that cleared rootDeleted: a root check answered before one of them is stale.
	rootGeneration: number
	// A pass ended since the host started: until then a watch's clean status is its start's, not a pass's.
	passEnded: boolean
	// The highest id of a pass that ended, and whether it failed. Ids only go up. A pass that found the pair paused did
	// nothing, and one that only found the cloud listing unfinished is tried again: neither counts.
	lastEnded: bigint
	lastEndedFailed: boolean
	// The retry of every failure that runs, null while none does: "asked" until requestPass names the first pass that
	// serves it, then that pass's id, then "settling" while the problems it left are counted.
	retry: "asked" | bigint | "settling" | null
	// The id of the last retry asked for (0 before one), which `retry` and `retryOutcome` are of.
	retryId: number
	// How the last retry that ran its pass went; null from a new retry on.
	retryOutcome: DesktopSyncRetryOutcome | null
	// The revision of the pair's problems last counted; null before.
	problemsRevision: string | null
}

export interface HeldDecision {
	outcome: DesktopSyncDeletionDecision
	token: string
}

export interface PairDegraded {
	local: string | null
	remote: string | null
}

const NOT_DEGRADED: PairDegraded = { local: null, remote: null }

function degradedOf(status: WatchStatus | undefined): PairDegraded {
	const local = status?.localEventsDegraded
	const remote = status?.remoteEventsDegraded

	return local === undefined && remote === undefined
		? NOT_DEGRADED
		: { local: local === undefined ? null : clip(local), remote: remote === undefined ? null : clip(remote) }
}

export function createPairRuntime(info?: SyncPairInfo, sdk?: NativeSdk): PairRuntime {
	const status = info?.watchStatus

	return {
		syncing: info?.passInFlight !== undefined,
		planned: null,
		done: 0,
		transfers: [],
		lastSyncedAt: info?.lastPassCompletedAtMs === undefined ? null : Number(info.lastPassCompletedAtMs),
		// A pass that only found the cloud listing unfinished is not ready yet, no error.
		lastError:
			info?.lastPassFailure === undefined || sdk === undefined || info.lastPassFailure.error.kind() === sdk.ErrorKind.StaleState
				? null
				: failureText(sdk, info.lastPassFailure),
		// Conflicts are the engine's held ones (RuntimeFeed.conflicts), the rest the last pass's counts.
		issues: { conflicts: 0, heldDeletions: 0, unsyncable: 0, unsyncableUnlisted: 0, skippedSymlinks: 0, failed: 0 },
		degraded: degradedOf(status),
		pending: [],
		stage: null,
		halted: sdk === undefined ? null : connectionHalt(sdk, info?.lastPassFailure?.error.kind()),
		retryingOffline: false,
		refused: null,
		heldDecision: null,
		rootDeleted: false,
		rootGeneration: 0,
		passEnded: false,
		lastEnded: 0n,
		lastEndedFailed: false,
		retry: null,
		retryId: 0,
		retryOutcome: null,
		problemsRevision: null
	}
}

export interface Reduced {
	changed: boolean
	activity: NativeActivity[]
	// A pass failed because the server no longer takes the session.
	authFailed: boolean
	// The passes that ended, with the report of each that completed and whether it reached the server (null when its
	// end does not say). `failedKind`: the error kind of a pass that failed.
	ended: { pairId: bigint; report: SyncPassReport | null; reached: boolean | null; failedKind?: ErrorKind }[]
	// The pairs whose retry's pass ended without failing: the problems it left say how it went.
	settling: string[]
	// The pairs whose pass showed the server answers again after an outage: their problems count again.
	answered: string[]
}

// The server could not be reached, or not trusted, at the pair's last word on it.
// A pass that read the cloud directory whole: not paused (it read nothing), not failed and not halted. It clears a
// deleted root and re-arms its check.
function readCloudDirectory(report: SyncPassReport): boolean {
	return report.passFailure === undefined && report.halted === undefined && !report.paused
}

function unreachable(halted: DesktopSyncHalt | null): boolean {
	return halted === "offline" || halted === "certificateUnverified"
}

// Unauthenticated is the sign-out flow's, not a state the pair shows.
function halt(sdk: NativeSdk, reason: HaltReason | undefined): DesktopSyncHalt | null {
	if (reason === undefined) {
		return null
	}

	switch (reason) {
		case sdk.HaltReason.LocalStorageFull:
			return "localStorageFull"
		case sdk.HaltReason.RemoteStorageFull:
			return "remoteStorageFull"
		case sdk.HaltReason.RemoteUnavailable:
			return "offline"
		case sdk.HaltReason.Unauthenticated:
			return null
		default:
			return reason satisfies never
	}
}

// A pass that failed because the server could not be reached (a lock request among them) is offline; one whose
// certificate the system did not verify says so, though the engine halts it as unreachable.
function connectionHalt(sdk: NativeSdk, kind: ErrorKind | undefined): DesktopSyncHalt | null {
	if (kind === sdk.ErrorKind.Reqwest) {
		return "offline"
	}

	return kind === sdk.ErrorKind.TlsVerification ? "certificateUnverified" : null
}

// A pass's halt: an unverified certificate first, then the engine's reason, then an unreachable server whatever halted.
function passHalt(sdk: NativeSdk, report: SyncPassReport): DesktopSyncHalt | null {
	const connection = connectionHalt(sdk, report.passFailure?.error.kind())

	return connection === "certificateUnverified" ? connection : (halt(sdk, report.halted) ?? connection)
}

// Only the pass that took a decision reports what became of it, while the batch it left stays held under the token of
// that report: it is true until another batch or none is held.
function decisionAfter(report: SyncPassReport, previous: HeldDecision | null): HeldDecision | null {
	const token = report.deletionToken

	if (token === undefined) {
		return null
	}

	if (report.deletionDecision !== undefined) {
		return { outcome: deletionDecision(report.deletionDecision), token }
	}

	return previous?.token === token ? previous : null
}

// The actions the engine announces before it runs them.
const BEGIN_KINDS = {
	CreatingRemoteDir: "createdRemoteDirectory",
	CreatingLocalDir: "createdLocalDirectory",
	TrashingRemote: "trashedRemote",
	DeletingLocal: "deletedLocal"
} as const

// The file transfers, which the engine announces once they landed, after their progress; a failed one never is.
const LANDED = {
	Uploading: { kind: "uploaded", direction: "upload" },
	Downloading: { kind: "downloaded", direction: "download" }
} as const

function applied(report: SyncPassReport): boolean {
	return (
		report.uploaded +
			report.downloaded +
			report.localDirsCreated +
			report.remoteDirsCreated +
			report.locallyDeleted +
			report.remotelyTrashed +
			report.movedRemote +
			report.movedLocal +
			report.failuresTotal >
		0n
	)
}

// The actions in flight are done, all but the newest `keep`: the next one began, a transfer moved, landed or failed, or
// the pass was interrupted or completed.
function finishPending(runtime: PairRuntime, activity: NativeActivity[], keep = 0): void {
	if (runtime.pending.length > keep) {
		activity.push(...runtime.pending.splice(0, runtime.pending.length - keep))
	}
}

function begin(runtime: PairRuntime, activity: NativeActivity[], entry: NativeActivity): void {
	// Another remote create or trash can be of the same request as those before it, which then still can fail.
	const bulk = entry.kind === BEGIN_KINDS.CreatingRemoteDir || entry.kind === BEGIN_KINDS.TrashingRemote

	finishPending(runtime, activity, bulk && runtime.pending[0]?.kind === entry.kind ? ENGINE_BULK_CHUNK - 1 : 0)
	runtime.pending.push(entry)
	runtime.done++
}

// Whether `entry` failed with the action the engine reports failed at `relPath`, which for a move is where it was going.
// A directory that could not be made takes along the ones under it, which the engine does not always tell of.
function failedWith(entry: NativeActivity, relPath: string): boolean {
	const path = entry.to ?? entry.relPath

	return path === relPath || (entry.kind === BEGIN_KINDS.CreatingRemoteDir && path?.startsWith(`${relPath}/`) === true)
}

// The pass that serves the retry ended: one that failed says so at once, otherwise the problems it left decide.
function endRetry(runtime: PairRuntime, failed: boolean): void {
	runtime.retry = failed ? null : "settling"
	runtime.retryOutcome = failed ? "failed" : null
}

// A pass ended. requestPass's id is the first that serves the retry: the first pass to end with that id or a later one
// does. Whether the retry now waits for its count.
function passEnded(runtime: PairRuntime, passId: bigint, failed: boolean): boolean {
	if (passId > runtime.lastEnded) {
		runtime.lastEnded = passId
		runtime.lastEndedFailed = failed
	}

	if (typeof runtime.retry !== "bigint" || passId < runtime.retry) {
		return false
	}

	endRetry(runtime, failed)

	return !failed
}

function endPass(runtime: PairRuntime): void {
	runtime.syncing = false
	runtime.planned = null
	runtime.done = 0
	runtime.transfers = []
	runtime.pending = []
	runtime.stage = null
}

// A pass tries the server again: its own end says how it went. The problems of the offline pass were the outage's, no
// attention while offline, so they leave with it until the pass reached the server and they are counted again.
// AwaitingRemote comes before PassStarted: the first marks the retry, the second finds the halt already cleared and
// keeps the mark.
function retrying(runtime: PairRuntime): void {
	runtime.retryingOffline ||= runtime.halted === "offline"

	if (runtime.halted === "offline") {
		runtime.halted = null
		runtime.lastError = null
		runtime.issues = { ...runtime.issues, failed: 0 }
	}
}

// The events that show the server answered the pass. The engine's remote actions are announced once the pass holds the
// drive lock, and a transfer moves bytes only after a request went through.
const SERVER_ANSWERED = new Set<SyncPassEvent["event"]["tag"]>([
	"Progress",
	"Uploading",
	"Downloading",
	"CreatingRemoteDir",
	"MovingRemote",
	"TrashingRemote"
])

// The events after which the engine's list of a pair's problems can differ.
const PROBLEMS_CHANGE = new Set<SyncPassEvent["event"]["tag"]>(["Planned", "ActionFailed", "PassCompleted", "PassFailed"])

// Folds a chunk of engine events into the pairs' runtime. Progress only updates the transfer it belongs to: it never
// becomes activity, and what reaches main is the coalesced state.
export function reduceEvents(sdk: NativeSdk, state: Map<string, PairRuntime>, events: readonly SyncPassEvent[]): Reduced {
	const activity: NativeActivity[] = []
	const ended: Reduced["ended"] = []
	const settling: string[] = []
	const answered: string[] = []
	let authFailed = false

	for (const { pairId: id, passId, emittedAtMs, event } of events) {
		const pairId = id.toString()
		const at = Number(emittedAtMs)
		let runtime = state.get(pairId)

		if (runtime === undefined) {
			runtime = createPairRuntime()
			state.set(pairId, runtime)
		}

		// Once per outage, not with every progress.
		if (runtime.retryingOffline && SERVER_ANSWERED.has(event.tag)) {
			runtime.retryingOffline = false
			answered.push(pairId)
		}

		switch (event.tag) {
			case "AwaitingRemote":
				// The engine announces the wait for the cloud listing before PassStarted, and that wait is the pass trying
				// the server again (it can last as long as another device holds the drive-write lock).
				retrying(runtime)
				runtime.stage = { kind: "waitingForCloud" }
				break
			case "Scanning": {
				const { progress } = event.inner

				runtime.stage = {
					kind: "indexing",
					entries: Number(progress.entries),
					filesToHash: Number(progress.filesToHash),
					bytesToHash: Number(progress.bytesToHash),
					filesHashed: Number(progress.filesHashed),
					bytesHashed: Number(progress.bytesHashed)
				}
				break
			}
			case "PassStarted":
				endPass(runtime)
				runtime.syncing = true
				retrying(runtime)
				break
			case "Planned":
				runtime.planned = Number(event.inner.actions)
				break
			case "Uploading":
			case "Downloading": {
				const relPath = clipPath(event.inner.relPath)
				const { kind, direction } = LANDED[event.tag]

				finishPending(runtime, activity)
				runtime.done++
				runtime.transfers = runtime.transfers.filter(entry => entry.relPath !== relPath || entry.direction !== direction)
				activity.push({ pairId, at, kind, relPath })
				break
			}
			case "Progress": {
				const relPath = clipPath(event.inner.relPath)
				const direction = event.inner.direction === sdk.TransferDirection.Upload ? "upload" : "download"
				const transfer = runtime.transfers.find(entry => entry.relPath === relPath && entry.direction === direction)
				const bytes = Number(event.inner.bytes)
				const total = Number(event.inner.total)

				// No transfer runs beside the actions announced before they run.
				finishPending(runtime, activity)

				// All bytes moved: its end follows once the file landed or failed.
				if (total > 0 && bytes >= total) {
					if (transfer !== undefined) {
						runtime.transfers = runtime.transfers.filter(entry => entry !== transfer)
					}
				} else if (transfer !== undefined) {
					transfer.bytes = bytes
					transfer.total = total
				} else {
					runtime.transfers = [{ relPath, direction, bytes, total }, ...runtime.transfers.slice(0, SYNC_TRANSFERS_KEPT - 1)]
				}

				break
			}
			case "NetworkState": {
				const relPath = clipPath(event.inner.relPath)
				const direction = event.inner.direction === sdk.TransferDirection.Upload ? "upload" : "download"
				const transfer = runtime.transfers.find(entry => entry.relPath === relPath && entry.direction === direction)
				const retry = transferRetryStateOf(event.inner.state.tag)

				// Only a transfer still listed has a row to show it on.
				if (transfer !== undefined) {
					if (retry === null) {
						delete transfer.retry
					} else {
						transfer.retry = retry
					}
				}

				break
			}
			case "CreatingRemoteDir":
			case "CreatingLocalDir":
			case "TrashingRemote":
			case "DeletingLocal":
				begin(runtime, activity, { pairId, at, kind: BEGIN_KINDS[event.tag], relPath: clipPath(event.inner.relPath) })
				break
			case "MovingRemote":
			case "MovingLocal":
				begin(runtime, activity, {
					pairId,
					at,
					kind: event.tag === "MovingRemote" ? "movedRemote" : "movedLocal",
					relPath: clipPath(event.inner.from),
					to: clipPath(event.inner.to)
				})
				break
			case "AdoptedBaseline":
				// Counted towards progress; an adoption moves nothing, so it is no activity.
				finishPending(runtime, activity)
				runtime.done++
				break
			case "Quarantined":
				activity.push({ pairId, at, kind: "binned", relPath: clipPath(event.inner.relPath), to: clipPath(event.inner.binPath) })
				break
			case "ActionFailed": {
				const { failure } = event.inner
				const relPath = clipPath(failure.relPath)

				if (failure.step === sdk.SyncFailureStep.Upload || failure.step === sdk.SyncFailureStep.Download) {
					// A transfer's: the actions announced before it are done, a move to its own path too.
					finishPending(runtime, activity)
				} else if (runtime.pending.length > 0) {
					runtime.pending = runtime.pending.filter(entry => !failedWith(entry, relPath))
				}

				runtime.transfers = runtime.transfers.filter(entry => entry.relPath !== relPath)

				activity.push({ pairId, at, kind: "failed", relPath, detail: actionFailureText(failure) })
				break
			}
			case "Conflict":
				activity.push({ pairId, at, kind: "conflict", relPath: clipPath(event.inner.relPath) })
				break
			case "DeletionsHeld":
				activity.push({ pairId, at, kind: "deletionsHeld", detail: event.inner.count.toString() })
				break
			case "Interrupted":
				// Only the transfers in flight were given up: a pass stops between announced actions, never within one.
				finishPending(runtime, activity)
				runtime.transfers = []
				break
			case "PassCompleted": {
				const { report } = event.inner

				finishPending(runtime, activity)
				endPass(runtime)

				// A pass that found the pair paused did nothing: the one after the resume serves a retry. One that failed, was
				// refused, or gave up actions it planned (it could not take the drive lock, was cancelled by a pause or stopped
				// at the store) did not get to everything the retry asked for: it could not finish.
				if (
					!report.paused &&
					passEnded(runtime, passId, report.passFailure !== undefined || report.refused !== undefined || report.interrupted > 0n)
				) {
					settling.push(pairId)
				}

				runtime.passEnded = true
				runtime.retryingOffline = false
				runtime.lastSyncedAt = at
				runtime.lastError = report.passFailure === undefined ? null : failureText(sdk, report.passFailure)
				runtime.halted = passHalt(sdk, report)
				runtime.refused = refusal(sdk, report.refused)

				// A pass that found the pair paused looked at no deletion.
				if (!report.paused) {
					runtime.heldDecision = decisionAfter(report, runtime.heldDecision)
				}

				if (readCloudDirectory(report)) {
					runtime.rootDeleted = false
					runtime.rootGeneration++
				}

				// A report's conflicts are the ones its pass planned: none for a pass that read nothing (paused, a
				// wake with nothing announced), so not the count held. The host reads that one after it, and the problems
				// the engine remembers too. Its list keeps the first 1000 unsyncable paths; its counts cover them all.
				runtime.issues = {
					conflicts: runtime.issues.conflicts,
					heldDeletions: Number(report.heldDeletions),
					...reportSplit(report),
					unsyncableUnlisted: unlistedUnsyncable(sdk, report),
					failed: runtime.issues.failed
				}
				authFailed ||=
					report.passFailure?.error.kind() === sdk.ErrorKind.Unauthenticated || report.halted === sdk.HaltReason.Unauthenticated
				ended.push({ pairId: id, report, reached: !unreachable(runtime.halted) })

				// A safety-net pass that found nothing to do is no news.
				if (applied(report) || report.passFailure !== undefined) {
					activity.push({ pairId, at, kind: "passCompleted" })
				}

				break
			}
			case "PassFailed": {
				const kind = event.inner.error.kind()

				endPass(runtime)
				runtime.passEnded = true

				// The cloud listing did not finish in time: not ready yet. The engine tries again on its own, and the pair
				// keeps waiting for the cloud until a pass starts.
				if (kind === sdk.ErrorKind.StaleState) {
					runtime.stage = { kind: "waitingForCloud" }
					ended.push({ pairId: id, report: null, reached: null })
					break
				}

				if (passEnded(runtime, passId, true)) {
					settling.push(pairId)
				}

				// Its kind decides again: an unreachable server is offline through `halted`.
				runtime.retryingOffline = false
				// The event carries no isWorded: a pass that fails outright returns its own error, never one it words (those
				// are a report's failures, which reach PassCompleted).
				runtime.lastError = failureText(sdk, {
					relPath: "",
					step: sdk.SyncFailureStep.Pass,
					error: event.inner.error,
					isWorded: false
				})
				runtime.halted = connectionHalt(sdk, kind)
				ended.push({ pairId: id, report: null, reached: !unreachable(runtime.halted), failedKind: kind })
				authFailed ||= kind === sdk.ErrorKind.Unauthenticated
				activity.push({ pairId, at, kind: "passFailed", detail: runtime.lastError })
				break
			}
		}
	}

	return { changed: events.length > 0, activity, authFailed, ended, settling, answered }
}

// A watch's status, published after every pass and when it starts or ends. `reached`: whether the server was reached,
// null when the status does not say.
export function reduceWatchStatus(
	sdk: NativeSdk,
	runtime: PairRuntime,
	status: WatchStatus
): { authFailed: boolean; reached: boolean | null } {
	const degraded = degradedOf(status)

	if (degraded.local !== runtime.degraded.local || degraded.remote !== runtime.degraded.remote) {
		runtime.degraded = degraded
	}

	// A cloud listing that did not finish in time is not ready yet, no error.
	let reached: boolean | null = null
	const failure = status.lastFailure
	const failureKind = failure?.error.kind()

	if (failure !== undefined && failureKind !== sdk.ErrorKind.StaleState) {
		runtime.lastError = failureText(sdk, failure)
		runtime.halted = connectionHalt(sdk, failureKind) ?? runtime.halted
		reached = !unreachable(runtime.halted)
	} else if (status.consecutiveFailures === 0 && failure === undefined && runtime.passEnded) {
		runtime.retryingOffline = false

		// The engine can publish a status still carrying the previous failure just before the clean one: the outage is over.
		if (unreachable(runtime.halted)) {
			runtime.halted = null
			runtime.lastError = null
			reached = true
		}
	}

	if (status.state === sdk.WatchState.Stopped || status.state === sdk.WatchState.PairRemoved) {
		endPass(runtime)

		// The watch runs no pass to serve a retry. One whose pass ended is told all the same.
		if (runtime.retry !== "settling") {
			runtime.retry = null
		}
	}

	return { authFailed: failureKind === sdk.ErrorKind.Unauthenticated, reached }
}

export function runtimeOf(sdk: NativeSdk, info: SyncPairInfo, runtime: PairRuntime): NativePairRuntime {
	return {
		id: info.id.toString(),
		localRoot: info.localRoot,
		remoteRoot: info.remoteRoot,
		mode: modeName(sdk, info.mode),
		paused: info.paused,
		syncing: runtime.syncing,
		progress:
			runtime.syncing && runtime.planned !== null ? { done: Math.min(runtime.done, runtime.planned), total: runtime.planned } : null,
		transfers: runtime.transfers.map(transfer => ({ ...transfer })),
		lastSyncedAt: runtime.lastSyncedAt,
		lastError: runtime.lastError,
		retrying: runtime.retry !== null,
		retryId: runtime.retryId,
		retryOutcome: runtime.retryOutcome,
		problemsRevision: runtime.problemsRevision,
		issues: runtime.issues,
		degraded: runtime.degraded,
		stage: runtime.stage,
		halted: runtime.rootDeleted ? "remoteRootDeleted" : runtime.halted,
		refused: runtime.refused,
		...(runtime.heldDecision === null ? {} : { deletionDecision: runtime.heldDecision.outcome })
	}
}

// Being offline is no attention: the engine backs off and syncs once the server is back. The failures such a pass
// reports are the outage's (the error and the work it held back), so they are none either.
function needsAttention(runtime: PairRuntime): boolean {
	const { issues } = runtime
	const offline = runtime.halted === "offline"

	return (
		runtime.rootDeleted ||
		(runtime.lastError !== null && !offline) ||
		runtime.refused !== null ||
		issues.conflicts + issues.heldDeletions + issues.unsyncable + (offline ? 0 : issues.failed) > 0
	)
}

export type ProblemCount = Pick<SyncProblemPage, "total" | "revision" | "groups">

// The problems that ask for attention: all but an unreachable server's. The engine keeps trying those on its own, and
// lists them until a pass that reached the server ends: from the server's first answer to that pass on the pair is no
// longer offline, and an action that fails as the connection drops is counted before the pass halts offline. The outage
// shows as offline.
export function attentionProblems(sdk: NativeSdk, counted: ProblemCount): number {
	const outage = counted.groups.find(group => group.cause === sdk.SyncProblemCause.ServerUnreachable)?.count ?? 0n

	return Number(counted.total > outage ? counted.total - outage : 0n)
}

export interface RuntimeFeed {
	// The engine's pairs as listPairs reads them; a pair's runtime lives while it is listed.
	setPairs(infos: readonly SyncPairInfo[]): void
	pair(pairId: string): SyncPairInfo | undefined
	// How many conflicts the engine holds for the pair, as listConflicts counts them.
	conflicts(pairId: string, total: number): void
	events(events: readonly SyncPassEvent[]): void
	// The cache's SyncRootsDeleted: the unpaused pairs syncing one of these cloud directories show it deleted.
	rootsDeleted(roots: readonly string[]): void
	// The user resumed the pair: its next InvalidState failure checks the cloud directory again, checked or not.
	resumed(pairId: string): void
	// The user decides anew on the pair's held deletions, before the engine is told: what became of the last decision is
	// over.
	heldDecided(pairId: string): void
	// A retry of the pair's failures is asked for, before retryAll: the pages show it from now on. Its id, which
	// `retryPass` names; null for a pair not listed.
	retryAsked(pairId: string): number | null
	// The first pass id that serves retry `retryId` (requestPass's), or null when it could not ask for one. Nothing for
	// a retry a newer one replaced.
	retryPass(pairId: string, retryId: number, pass: bigint | null): void
	// The engine's problems of the pair changed with no event to say so (a retry marked them, the mode changed).
	problemsChanged(pairId: string): void
	watchStatus(pairId: bigint, status: WatchStatus): void
	subscribe(on: boolean): void
	stop(): void
}

// Turns the engine's firehose into main's messages: at most one round per interval, carrying the activity since the
// last one (always), the aggregate when it changed, and the overview while main is subscribed.
export function createRuntimeFeed(
	sdk: NativeSdk,
	deps: {
		post(message: FromNative): void
		onAuthFailed(): void
		onPassEnded(pairId: bigint, report: SyncPassReport | null): void
		// The server is reachable again after an outage: once per outage, however many pairs recover.
		onReachable(): void
		// An outage starts: the first pair that cannot reach the server while none was unreached.
		onUnreachable?(): void
		// Whether a pair's cloud directory is gone; null when the check failed.
		checkRootGone?(remoteRoot: string): Promise<boolean | null>
		// How many problems the engine remembers of the pair (listProblems with no page), by cause, and their revision.
		countProblems?(pairId: bigint): Promise<ProblemCount>
		log: { info(message: string): void; warn(message: string): void }
	},
	intervalMs = FEED_INTERVAL_MS
): RuntimeFeed {
	const infos = new Map<string, SyncPairInfo>()
	const state = new Map<string, PairRuntime>()
	let activity: NativeActivity[] = []
	let aggregate: NativeAggregate = "idle"
	let aggregateBusy = false
	let subscribed = false
	let dirty = false
	let stopped = false
	let timer: NodeJS.Timeout | undefined
	// The pairs whose last word was that the server could not be reached; `outage` until the first of them reaches it.
	const unreached = new Set<string>()
	let outage = false
	// The pairs whose cloud directory was checked since their last pass that read it, or is being checked.
	const rootChecked = new Set<string>()
	// The pairs whose problems the next flush counts again: a pass met or ended some, or the pair is new.
	const recount = new Set<string>()
	// Per pair, the last count asked for: an older answer that lands after it is dropped.
	const problemReads = new Map<string, number>()
	let problemRead = 0
	// The last retry id given out, of any pair. From the clock, so a restarted host's ids do not repeat one a page has
	// told the outcome of.
	let retryIds = Date.now()

	function reachedServer(pairId: string, reached: boolean | null): void {
		if (reached === false) {
			if (!unreached.has(pairId)) {
				unreached.add(pairId)

				if (!outage) {
					outage = true
					deps.onUnreachable?.()
				}
			}
		} else if (reached === true && unreached.delete(pairId) && outage) {
			outage = false
			deps.onReachable()
		}
	}

	function markRootsDeleted(roots: readonly string[]): void {
		const deleted = new Set(roots.map(root => root.toLowerCase()))
		let marked = false

		// A paused pair runs no pass that would clear it; resumed, its failing pass checks the root.
		for (const [pairId, info] of infos) {
			if (!info.paused && deleted.has(info.remoteRoot.toLowerCase())) {
				runtimeFor(pairId).rootDeleted = true
				marked = true
			}
		}

		if (marked) {
			dirty = true
			schedule()
		}
	}

	// After a host restart the cache does not tell of a root deleted before it: a pass failing with InvalidState
	// checks the pair's cloud directory, once until a pass reads it again (and once more after each resume) unless
	// the check itself failed. An answer that arrives after a pass succeeded, or the pair was removed, is dropped.
	function checkRoot(pairId: string): void {
		const check = deps.checkRootGone
		const info = infos.get(pairId)

		if (
			check === undefined ||
			info === undefined ||
			info.paused ||
			rootChecked.has(pairId) ||
			state.get(pairId)?.rootDeleted === true
		) {
			return
		}

		const runtime = runtimeFor(pairId)
		const generation = runtime.rootGeneration

		rootChecked.add(pairId)

		check(info.remoteRoot)
			.then(gone => {
				if (gone === null) {
					rootChecked.delete(pairId)
				} else if (
					gone &&
					!stopped &&
					state.get(pairId) === runtime &&
					runtime.rootGeneration === generation &&
					infos.get(pairId)?.paused === false
				) {
					runtime.rootDeleted = true
					dirty = true
					schedule()
				}
			})
			.catch(() => {
				rootChecked.delete(pairId)
			})
	}

	// Into `issues.failed`, from memory: the engine waits for no pass. The problems that ask for attention, or null when
	// they could not be counted.
	async function countProblems(pairId: string): Promise<number | null> {
		if (deps.countProblems === undefined) {
			return null
		}

		const read = ++problemRead

		problemReads.set(pairId, read)

		let counted: ProblemCount

		try {
			counted = await deps.countProblems(BigInt(pairId))
		} catch (error) {
			const failure = classify(sdk, error)

			deps.log.warn(`sync: problems not counted: ${failure === "unauthenticated" ? failure : failure.code}`)

			return null
		}

		const runtime = state.get(pairId)
		const total = attentionProblems(sdk, counted)

		if (!stopped && runtime !== undefined && problemReads.get(pairId) === read) {
			// What a pass retrying after an outage still lists is the outage's until it reaches the server (see `retrying`).
			runtime.issues = { ...runtime.issues, failed: runtime.retryingOffline ? 0 : total }
			runtime.problemsRevision = counted.revision.toString()
			dirty = true
			schedule()
		}

		return total
	}

	// The retry's pass ended without failing: none left is resolved. A count read after that end, so none it could
	// leave out.
	function settleRetry(pairId: string): void {
		const runtime = state.get(pairId)
		const retryId = runtime?.retryId

		void countProblems(pairId).then(total => {
			if (runtime !== undefined && state.get(pairId) === runtime && runtime.retryId === retryId && runtime.retry === "settling") {
				runtime.retry = null
				runtime.retryOutcome = total === null ? null : total === 0 ? "resolved" : "remaining"
				dirty = true
				schedule()
			}
		})
	}

	function schedule(): void {
		if (!stopped) {
			timer ??= setTimeout(flush, intervalMs)
		}
	}

	// A retry's start and its pass, at once: the page hears of them before the call that asked for the retry answers.
	function flushNow(): void {
		if (!stopped) {
			clearTimeout(timer)
			flush()
		}
	}

	function runtimeFor(pairId: string): PairRuntime {
		let runtime = state.get(pairId)

		if (runtime === undefined) {
			runtime = createPairRuntime(infos.get(pairId), sdk)
			state.set(pairId, runtime)
			logDegraded(pairId, NOT_DEGRADED, runtime.degraded)
		}

		return runtime
	}

	// Once per reason a watcher reports, and once when the remote one clears: the reasons are the OS's or the
	// engine's error text, which the pair detail only summarizes. The text keeps its paths, as host lines do; it reaches
	// the log file as every host line does (stderr, piped by main/native/supervisor.ts into main's log, whose
	// formatLogLine runs redact() on it), so credentials in it are masked like anywhere else.
	function logDegraded(pairId: string, before: PairDegraded, after: PairDegraded): void {
		for (const side of ["local", "remote"] as const) {
			const reason = after[side]

			if (reason === before[side]) {
				continue
			}

			if (reason === null) {
				deps.log.info(`sync: pair ${pairId} ${side} watching restored`)
			} else {
				deps.log.warn(`sync: pair ${pairId} ${side} watching degraded: ${stripVerbatimIn(reason)}`)
			}
		}
	}

	function flush(): void {
		timer = undefined

		for (const pairId of recount) {
			if (infos.has(pairId)) {
				void countProblems(pairId)
			}
		}

		recount.clear()

		if (activity.length > 0) {
			deps.post({ t: "activity", entries: activity })
			activity = []
		}

		// Attention first; then offline while every running pair is halted offline or retrying after it; then syncing,
		// where a retry during the outage does not count.
		let attention = false
		let running = 0
		let offline = 0
		let syncing = false
		// Every pair is read, past one that needs attention too: `busy` says whether any pass runs, or waits to before it
		// starts (for the cloud listing, which can wait on another device's drive-write lock, or reading the local tree),
		// which the precedence-ordered state hides. Quit and restart ask while one does; a retry during an outage does not
		// count.
		let busy = false

		for (const [pairId, info] of infos) {
			const runtime = runtimeFor(pairId)

			if (needsAttention(runtime)) {
				attention = true
			} else if (!info.paused) {
				running++

				if (runtime.halted === "offline" || runtime.retryingOffline) {
					offline++
				}
			}

			syncing ||= runtime.syncing && !runtime.retryingOffline
			busy ||= (runtime.syncing || (runtime.stage !== null && !info.paused)) && !runtime.retryingOffline
		}

		const next: NativeAggregate = attention
			? "attention"
			: running > 0 && offline === running
				? "offline"
				: syncing
					? "syncing"
					: "idle"

		if (next !== aggregate || busy !== aggregateBusy) {
			aggregate = next
			aggregateBusy = busy
			deps.post({ t: "aggregate", state: next, syncing: busy })
		}

		if (subscribed && dirty) {
			deps.post({ t: "overview", pairs: [...infos.values()].map(info => runtimeOf(sdk, info, runtimeFor(info.id.toString()))) })
		}

		dirty = false
	}

	return {
		setPairs: list => {
			infos.clear()

			for (const info of list) {
				const pairId = info.id.toString()
				const known = state.has(pairId)

				infos.set(pairId, info)

				if (!known) {
					recount.add(pairId)
				}

				// A pause ends a retry's wait without a word on it: the pass that would serve it runs after the resume. One
				// whose pass ended is told all the same.
				if (info.paused && runtimeFor(pairId).retry !== "settling") {
					runtimeFor(pairId).retry = null
				}

				// A pair's stored last pass is its word until a pass of its own speaks.
				if (!known && unreachable(runtimeFor(pairId).halted)) {
					reachedServer(pairId, false)
				}
			}

			for (const pairId of state.keys()) {
				if (!infos.has(pairId)) {
					state.delete(pairId)
					unreached.delete(pairId)
				}
			}

			for (const pairId of rootChecked) {
				if (!infos.has(pairId)) {
					rootChecked.delete(pairId)
				}
			}

			for (const pairId of problemReads.keys()) {
				if (!infos.has(pairId)) {
					problemReads.delete(pairId)
				}
			}

			// A removed pair's outage is no one's.
			outage &&= unreached.size > 0

			dirty = true
			schedule()
		},
		pair: pairId => infos.get(pairId),
		conflicts: (pairId, total) => {
			const runtime = state.get(pairId)

			if (runtime !== undefined && runtime.issues.conflicts !== total) {
				runtime.issues = { ...runtime.issues, conflicts: total }
				dirty = true
				schedule()
			}
		},
		events: events => {
			const reduced = reduceEvents(sdk, state, events)

			// What a pass meets is listed by its Planned and ActionFailed, and what ended is gone by its end. The ones an
			// outage's retry left uncounted count once the server answered it.
			for (const { pairId, event } of events) {
				if (PROBLEMS_CHANGE.has(event.tag)) {
					recount.add(pairId.toString())
				}
			}

			for (const pairId of reduced.answered) {
				recount.add(pairId)
			}

			for (const pairId of reduced.settling) {
				settleRetry(pairId)
			}

			if (reduced.activity.length > 0) {
				activity.push(...reduced.activity)

				if (activity.length > ACTIVITY_BUFFER) {
					activity = activity.slice(-ACTIVITY_BUFFER)
				}
			}

			if (reduced.authFailed) {
				deps.onAuthFailed()
			}

			for (const { pairId, report, reached, failedKind } of reduced.ended) {
				deps.post({ t: "passEnded", pairId: pairId.toString() })
				deps.onPassEnded(pairId, report)
				reachedServer(pairId.toString(), reached)

				// The directory was there for that pass: a deletion after it, whose cache message was lost or cleared by
				// a pass already in flight, is checked again on the next InvalidState failure.
				if (report !== null && readCloudDirectory(report)) {
					rootChecked.delete(pairId.toString())
				} else if (failedKind === sdk.ErrorKind.InvalidState) {
					checkRoot(pairId.toString())
				}
			}

			if (reduced.changed) {
				dirty = true
				schedule()
			}
		},
		rootsDeleted: markRootsDeleted,
		resumed: pairId => {
			rootChecked.delete(pairId)
		},
		heldDecided: pairId => {
			const runtime = state.get(pairId)

			if (runtime !== undefined && runtime.heldDecision !== null) {
				runtime.heldDecision = null
				dirty = true
				schedule()
			}
		},
		retryAsked: pairId => {
			if (!infos.has(pairId)) {
				return null
			}

			const runtime = runtimeFor(pairId)

			runtime.retryId = ++retryIds
			runtime.retry = infos.get(pairId)?.paused === true ? null : "asked"
			runtime.retryOutcome = null
			dirty = true
			flushNow()

			return runtime.retryId
		},
		retryPass: (pairId, retryId, pass) => {
			const runtime = state.get(pairId)

			// A removed pair has none, and a newer retry replaced this one's wait.
			if (runtime === undefined || runtime.retryId !== retryId) {
				return
			}

			// A paused pair runs no pass to end the wait, so one that the pair list shows paused waits for none.
			if (pass === null || infos.get(pairId)?.paused === true) {
				runtime.retry = null
			} else if (runtime.lastEnded >= pass) {
				// Its pass already ended: its events can come before requestPass answers.
				endRetry(runtime, runtime.lastEndedFailed)

				if (!runtime.lastEndedFailed) {
					settleRetry(pairId)
				}
			} else {
				runtime.retry = pass
			}

			dirty = true
			flushNow()
		},
		problemsChanged: pairId => {
			if (infos.has(pairId)) {
				recount.add(pairId)
				schedule()
			}
		},
		watchStatus: (pairId, status) => {
			const runtime = runtimeFor(pairId.toString())
			const before = runtime.degraded
			const { authFailed, reached } = reduceWatchStatus(sdk, runtime, status)

			if (runtime.degraded !== before) {
				logDegraded(pairId.toString(), before, runtime.degraded)
			}

			if (authFailed) {
				deps.onAuthFailed()
			}

			reachedServer(pairId.toString(), reached)

			dirty = true
			schedule()
		},
		subscribe: on => {
			subscribed = on

			if (on) {
				dirty = true
				schedule()
			}
		},
		stop: () => {
			stopped = true
			clearTimeout(timer)
			timer = undefined
		}
	}
}
