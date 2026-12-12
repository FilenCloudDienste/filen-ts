import type { DesktopTransferError } from "@filen/shared/desktop"
import type { TransferRetryState } from "@filen/shared"
import { log } from "@/lib/log"
import { errorLogKey, errorLogText, type ErrorDTO } from "@/lib/sdk/errors"
import {
	isActiveTransfer,
	isDirectoryRunRow,
	rowMovedAt,
	runFileOf,
	transferById,
	transfersIndexOf,
	useTransfersStore,
	type Transfer,
	type TransfersStore
} from "@/features/transfers/store/useTransfersStore"

// Log lines that explain a failed or stalled upload or download in an exported log. Nothing here runs per chunk or per
// progress tick: one line per failure (repeats summed), and while an upload or download is active one shared check
// every DIAGNOSTICS_TICK_MS.

const SCOPE = "transfers"

export const DIAGNOSTICS_TICK_MS = 15_000
// Bytes unchanged this long count as a stall.
export const STALL_MS = 60_000
// A tick this much later than due means the page was frozen or the machine slept.
export const LATE_MS = 30_000
// A hidden tab's timers may be held to one run a minute, so only a gap past that counts there.
export const HIDDEN_LATE_MS = 90_000
// After a stalled row moves again, a stall of it needs this long: a slow link reports per chunk, a minute apart or more.
export const REARMED_STALL_MS = 180_000
// Stall and recovery lines per tick; the rest are counted in one line.
const MAX_LINES_PER_TICK = 5
// Failure lines of one kind per window; the rest are counted in one line when it ends.
export const FAILURE_WINDOW_MS = 60_000
export const FAILURE_LINES_PER_WINDOW = 10

export interface DiagnosticsContext {
	// The app's reachability, as one short token.
	reachability: () => string
	// The applied transfer preset's name.
	preset: () => string
}

let context: DiagnosticsContext = { reachability: () => "?", preset: () => "?" }

interface Watch {
	bytes: number
	// A directory run's settled files: its bytes stand still while it settles empty ones.
	settled: number
	changedAt: number
	// Logged as stalled (bytes started, not all sent) or finalizing (all sent, not settled) since it last moved.
	stalled: boolean
	// How long its bytes must stand to count as stalled: longer once it recovered from a stall.
	threshold: number
	// Paused or waiting its turn at the last check.
	held: boolean
	// Went back to 0 (a retried write): not a row waiting its turn.
	restarted: boolean
	// Its retry state at the last check: a change of a row logged as stalled is logged too.
	retryState: TransferRetryState | undefined
	tick: number
}

const watched = new Map<string, Watch>()
let timer: ReturnType<typeof setInterval> | undefined
let lastTickAt = 0
let lastTickHidden = false
let tickNumber = 0
// When any transfer last moved, settled, paused or resumed (or the check started).
let anyMovedAt = 0
// Uploads and downloads active at the last store change: a drop is a settle, which counts as movement.
let lastActive = 0
// The one line for a queue where nothing has started, logged until something moves.
let queueIdleLogged = false

// One kind's failures: its window, what the window logged and summed, and the lines a window allows, halved after each
// window that summed some (down to one) and whole again after a quiet one.
interface FailureBucket {
	since: number
	allowance: number
	logged: number
	suppressed: number
	// The window summed some, so the next one, if it follows straight on, allows half as many.
	saturated: boolean
	flush: ReturnType<typeof setTimeout> | undefined
}

const failureBuckets = new Map<string, FailureBucket>()

function flushFailures(key: string, bucket: FailureBucket): void {
	clearTimeout(bucket.flush)
	bucket.flush = undefined

	if (bucket.suppressed > 0) {
		log.warn(SCOPE, `failed +${String(bucket.suppressed)} more err=${key}`)

		bucket.saturated = true
		bucket.suppressed = 0
	}
}

// Whether a failure of `key` gets its own line: the first `allowance` of a window do, the rest are summed in one line
// when it ends (one timer, only while some are summed).
function admitFailure(key: string, now: number): boolean {
	let bucket = failureBuckets.get(key)

	if (bucket === undefined) {
		bucket = { since: now, allowance: FAILURE_LINES_PER_WINDOW, logged: 0, suppressed: 0, saturated: false, flush: undefined }

		failureBuckets.set(key, bucket)
	} else if (now - bucket.since >= FAILURE_WINDOW_MS) {
		flushFailures(key, bucket)

		const followsOn = now - bucket.since < FAILURE_WINDOW_MS * 2

		bucket.allowance = bucket.saturated && followsOn ? Math.max(1, Math.floor(bucket.allowance / 2)) : FAILURE_LINES_PER_WINDOW
		bucket.saturated = false
		bucket.since = now
		bucket.logged = 0
	}

	if (bucket.logged < bucket.allowance) {
		bucket.logged++

		return true
	}

	bucket.suppressed++

	if (bucket.flush === undefined) {
		const summed = bucket

		summed.flush = setTimeout(
			() => {
				flushFailures(key, summed)
			},
			summed.since + FAILURE_WINDOW_MS - now
		)
	}

	return false
}

function isByteDirection(direction: Transfer["direction"]): boolean {
	return direction === "upload" || direction === "download"
}

// Uploads and downloads still running.
function activeByteTransfers(transfers: readonly Transfer[]): number {
	const index = transfersIndexOf(transfers)

	return index.activeCount - index.activeJobs
}

function visibility(): string {
	return typeof document === "undefined" ? "?" : document.visibilityState
}

function online(): string {
	return typeof navigator === "undefined" ? "?" : String(navigator.onLine)
}

function failureFields(id: string, now: number): string | undefined {
	const state = useTransfersStore.getState()
	const row = transferById(state.transfers, id)

	if (row !== undefined) {
		// A drive job's row is not a byte transfer.
		if (!isByteDirection(row.direction)) {
			return undefined
		}

		const changedAt = rowMovedAt(id) ?? watched.get(id)?.changedAt ?? row.startedAt

		return `dir=${row.direction} size=${String(row.size)} done=${String(row.bytesTransferred)} ms=${String(now - row.startedAt)} idle=${String(now - changedAt)}`
	}

	const file = runFileOf(id)

	return file === undefined
		? undefined
		: `dir=upload size=${String(file.size)} done=${String(file.bytesTransferred)} ms=${String(now - file.startedAt)} idle=${String(now - file.movedAt)}`
}

function logFailure(word: string, id: string, key: string, err: () => string): void {
	try {
		const now = Date.now()
		const fields = failureFields(id, now)

		if (fields === undefined || !admitFailure(key, now)) {
			return
		}

		const { transfers } = useTransfersStore.getState()

		log.warn(
			SCOPE,
			`${word} id=${id} ${fields} vis=${visibility()} online=${online()} reach=${context.reachability()} active=${String(activeByteTransfers(transfers))} preset=${context.preset()} err=${err()}`
		)
	} catch {
		// Diagnostics never change how a transfer ends.
	}
}

// One line per failed upload or download, logged before it settles (a cancel is not a failure). `id` is a row's or a
// directory run's file's; anything else is not a transfer and logs nothing.
export function logTransferFailure(id: string, dto: ErrorDTO): void {
	if (dto.kind !== "Cancelled") {
		logFailure("failed", id, errorLogKey(dto), () => errorLogText(dto))
	}
}

// The desktop app's native row that failed, or (`partial`) finished with some items failed. Its code and kind only:
// the host's message can name local paths and request URLs.
export function logNativeTransferFailure(id: string, partial: boolean, error: DesktopTransferError | undefined): void {
	const text = error === undefined ? "none" : `code=${error.code}${error.kind === undefined ? "" : ` kind=${error.kind}`}`

	logFailure(partial ? "partial" : "failed", id, `native/${error?.code ?? "none"}`, () => text)
}

// What a row's progress reads: its bytes, and a directory run's settled files.
function settledOf(state: Pick<TransfersStore, "uploadBatches">, transfer: Transfer): number {
	return isDirectoryRunRow(transfer) ? (state.uploadBatches[transfer.id]?.settledFiles ?? 0) : 0
}

// A row with nothing to measure yet: a zip still walking its tree, a directory run still scanning or of empty files.
function isPreparing(state: Pick<TransfersStore, "uploadBatches">, transfer: Transfer): boolean {
	return (
		(transfer.size === 0 && transfer.bytesTransferred === 0) ||
		(isDirectoryRunRow(transfer) && state.uploadBatches[transfer.id]?.scanning === true)
	)
}

function emitCapped(level: "warn" | "info", lines: readonly string[], more: string): void {
	for (const line of lines.slice(0, MAX_LINES_PER_TICK)) {
		log[level](SCOPE, line)
	}

	if (lines.length > MAX_LINES_PER_TICK) {
		log[level](SCOPE, `${more} +${String(lines.length - MAX_LINES_PER_TICK)} more`)
	}
}

function tick(): void {
	const now = Date.now()
	const gap = now - lastTickAt
	const state = useTransfersStore.getState()
	const vis = visibility()
	const hidden = vis === "hidden"
	// A gap that began in a hidden tab was paced as one, whatever the tab is now.
	const late = gap - DIAGNOSTICS_TICK_MS > (hidden || lastTickHidden ? HIDDEN_LATE_MS : LATE_MS)

	lastTickAt = now
	lastTickHidden = hidden
	tickNumber++

	if (late) {
		log.warn(SCOPE, `timer late gap=${String(gap)} vis=${vis} active=${String(activeByteTransfers(state.transfers))}`)
		// The page was not running: nothing could move meanwhile, so every clock starts again now.
		anyMovedAt = now
		queueIdleLogged = false
	}

	const stalls: string[] = []
	const recoveries: string[] = []
	let moved = false
	let queued = 0
	let started = 0

	for (const transfer of state.transfers) {
		if (!isByteDirection(transfer.direction) || !isActiveTransfer(transfer.status)) {
			continue
		}

		const bytes = transfer.bytesTransferred
		const settled = settledOf(state, transfer)
		// Paused, or waiting its turn for the archive slot.
		const held = transfer.paused || transfer.waitingForSlot === true
		let watch = watched.get(transfer.id)

		if (watch === undefined) {
			watch = {
				bytes,
				settled,
				changedAt: bytes === 0 ? transfer.startedAt : (rowMovedAt(transfer.id) ?? now),
				stalled: false,
				threshold: STALL_MS,
				held,
				restarted: false,
				retryState: transfer.retryState,
				tick: tickNumber
			}

			watched.set(transfer.id, watch)
		}

		watch.tick = tickNumber

		if (transfer.retryState !== watch.retryState) {
			if (watch.stalled) {
				stalls.push(
					`${transfer.retryState ?? "resumed"} id=${transfer.id} dir=${transfer.direction} size=${String(transfer.size)} bytes=${String(bytes)}`
				)
			}

			watch.retryState = transfer.retryState
		}

		// A pause or a resume changes what the queue can do: its clock starts again. Staying paused does not.
		if (held !== watch.held) {
			watch.held = held
			anyMovedAt = now
			queueIdleLogged = false
		}

		if (late) {
			watch.bytes = bytes
			watch.settled = settled
			watch.changedAt = now
			watch.stalled = false

			continue
		}

		if (watch.bytes !== bytes || watch.settled !== settled) {
			// Back to 0 (a retried write starting over): activity, not progress after a stall.
			if (bytes < watch.bytes) {
				watch.restarted = bytes === 0
			} else if (watch.stalled) {
				recoveries.push(`moving again id=${transfer.id} stalled=${String(now - watch.changedAt)}`)

				watch.threshold = REARMED_STALL_MS
			}

			watch.changedAt = watch.bytes === bytes ? now : (rowMovedAt(transfer.id) ?? now)
			watch.bytes = bytes
			watch.settled = settled
			watch.stalled = false
			moved = true

			continue
		}

		// Held: not stalled, and its own clock starts again.
		if (held) {
			watch.changedAt = now
			watch.stalled = false

			continue
		}

		if (isPreparing(state, transfer)) {
			watch.changedAt = now

			continue
		}

		// Not started: queued behind the others for as long as they take, never a stall of its own. One that went back
		// to 0 (a retried write) has started.
		if (bytes === 0 && !watch.restarted) {
			queued++

			continue
		}

		started++

		if (!watch.stalled && now - watch.changedAt >= watch.threshold) {
			watch.stalled = true
			// Held by the SDK on the network: its state says why. Every byte acknowledged: what remains is the finalize
			// (the drive lock, upload/done), not the transfer.
			const what = transfer.retryState ?? (transfer.size > 0 && bytes >= transfer.size ? "finalizing" : "stalled")

			stalls.push(
				`${what} id=${transfer.id} dir=${transfer.direction} size=${String(transfer.size)} bytes=${String(bytes)} ms=${String(now - watch.changedAt)}`
			)
		}
	}

	// Settled or removed since the last tick: a transfer that finished moved the queue.
	for (const [id, watch] of watched) {
		if (watch.tick !== tickNumber) {
			watched.delete(id)

			moved = true
		}
	}

	if (moved) {
		anyMovedAt = Math.max(anyMovedAt, now)
		queueIdleLogged = false
	} else if (started === 0 && queued > 0 && !queueIdleLogged && now - anyMovedAt >= STALL_MS) {
		// Only rows that have not started, and none of them for a while: nothing is getting going at all.
		queueIdleLogged = true
		log.warn(SCOPE, `none started queued=${String(queued)} ms=${String(now - anyMovedAt)}`)
	}

	emitCapped("warn", stalls, "stalled")
	emitCapped("info", recoveries, "moving again")
}

function startTimer(): void {
	lastTickAt = Date.now()
	lastTickHidden = visibility() === "hidden"
	anyMovedAt = lastTickAt
	queueIdleLogged = false
	timer = setInterval(tick, DIAGNOSTICS_TICK_MS)
}

function stopTimer(): void {
	clearInterval(timer)
	timer = undefined
	watched.clear()
}

function follow(transfers: readonly Transfer[]): void {
	const active = activeByteTransfers(transfers)

	// One settled between two ticks, unseen by them (a small file done in under a tick).
	if (active < lastActive) {
		anyMovedAt = Date.now()
	}

	lastActive = active

	if (active > 0 && timer === undefined) {
		startTimer()
	} else if (active === 0 && timer !== undefined) {
		stopTimer()
	}
}

// Runs the shared check only while an upload or download is active. Returns the stop.
export function startTransferDiagnostics(next: DiagnosticsContext): () => void {
	context = next

	follow(useTransfersStore.getState().transfers)

	const unsubscribe = useTransfersStore.subscribe((state, prev) => {
		if (state.transfers !== prev.transfers) {
			follow(state.transfers)
		}
	})

	return () => {
		unsubscribe()
		stopTimer()

		for (const [key, bucket] of failureBuckets) {
			flushFailures(key, bucket)
		}

		failureBuckets.clear()
	}
}
