import { create } from "zustand"
import * as FileSystem from "expo-file-system"
import type { AnyNormalDir, FilenSdkErrorInterface, UploadError, DownloadError, NonRootItem } from "@filen/sdk-rs"
import type { DriveItem } from "@/types"
import type { CopyJobGlyph } from "@/features/copy/copyAdapter"
import { clampedRatio, type TransferRetryState } from "@filen/shared"

type UploadErrors = {
	upload: UploadError[]
	scan: FilenSdkErrorInterface[]
	unknown: Error[]
}

type DownloadErrors = {
	download: (Omit<DownloadError, "item"> & {
		item?: NonRootItem
	})[]
	scan: FilenSdkErrorInterface[]
	unknown: Error[]
}

export type Transfer = {
	id: string
	size: number
	bytesTransferred: number
	startedAt: number
	paused: boolean
	// The SDK holds it on the network (retrying a request, or waiting for the device's network): cleared by the SDK's
	// resume or end, never by bytes (other chunks move while one waits); a settled transfer leaves the list with it.
	// A copy row takes its job's.
	retryState?: TransferRetryState
	abort: () => void
	pause: () => void
	resume: () => void
} & (
	| {
			type: "uploadDirectory"
			errors: UploadErrors
			localFileOrDir: FileSystem.File | FileSystem.Directory
			parent: AnyNormalDir
			// Effective remote name — what the item is called once uploaded (the caller-supplied
			// override for files, else the local name). Rows display THIS: staged sources (share
			// intents, scanned documents) carry random tmp names a user can't recognize.
			name: string
	  }
	| {
			type: "uploadFile"
			errors: UploadErrors
			localFileOrDir: FileSystem.File | FileSystem.Directory
			parent: AnyNormalDir
			// See uploadDirectory.name.
			name: string
	  }
	| {
			type: "downloadFile"
			errors: DownloadErrors
			item: DriveItem
			destination: FileSystem.File
	  }
	| {
			// One row per copy job, however many items it holds (its detail lives in useCopyJobs.store).
			// abort stops the copy and keeps what it already made.
			type: "copy"
			name: string
			glyph: CopyJobGlyph
	  }
	| {
			type: "downloadDirectory"
			errors: DownloadErrors
			item: DriveItem
			destination: FileSystem.Directory
	  }
)

// A flat, monomorphic snapshot of a transfer that has reached a terminal,
// user-visible state (succeeded, completed with per-entry errors, or errored).
// Holds NO closures (no abort/pause/resume) and NO SDK handles, so retaining one
// is cheap and never leaks a uniffi resource. User-aborted/cancelled transfers are
// intentionally NOT kept here; "interrupted" is one the app stopped on leaving the
// foreground. "completedWithErrors" covers directory transfers
// that resolved Ok while individual entries failed — the SDK surfaces those only
// via the error callbacks, so resolution alone is not proof of full success.
export type FinishedTransfer = {
	id: string
	type: Transfer["type"]
	name: string
	size: number
	bytesTransferred: number
	startedAt: number
	finishedAt: number
	outcome: "succeeded" | "completedWithErrors" | "errored" | "interrupted"
	errorMessage: string | null
	// Number of per-entry errors accumulated on the live entry at settle time (all
	// buckets: upload/download + scan + unknown). 0 for clean successes; drives the
	// "Completed with N errors" row label for completedWithErrors.
	errorCount: number
	// Copies only: the row glyph, and what the job reports besides failures for the notes line.
	copyGlyph?: CopyJobGlyph
	copyNotes?: {
		skipped: number
		renamed: number
		savedAsVersion: number
		propagationFailed: number
	}
	// Copies only: top-level items "move to trash" could not move. A cancelled copy keeps its row only
	// while this is above 0.
	copyTrashFailed?: number
	// Copies only: no directory or file was made, e.g. every entry of a copy without a job error failed.
	copyNothingCopied?: boolean
}

// The most finished transfers retained for the current session. Beyond this the
// oldest entries are dropped so a long-running session uploading many small files
// can't accumulate unbounded memory. Session-only — never persisted.
export const MAX_FINISHED_TRANSFERS = 200

// Speed smoothing. The Rust SDK only emits byte-transferred events when the
// network delivers a chunk — on slow or jittery mobile connections that
// produces irregular bursts and brief 1-2 second blips between cell towers.
// A 5-second rolling window over cumulative bytes turns "burst, gap, burst"
// into a stable bytes/sec figure and absorbs typical cellular hiccups
// without flashing through zero.
const SPEED_WINDOW_MS = 5000
const STATS_UPDATE_THROTTLE_MS = 100

type Sample = {
	time: number
	cumulativeBytes: number
}

// Module-level speed state, isolated from the React store. None of this is
// consumed by UI; it just produces the smoothed `speed` value.
let interval: ReturnType<typeof setInterval> | undefined
let nextUpdateAt = 0
let lastTotalBytes = 0
let cumulativeBytes = 0
let samples: Sample[] = []

const EMPTY_STATS: TransfersStore["stats"] = {
	progress: 0,
	speed: 0
}

function resetSpeedState(): void {
	if (interval) {
		clearInterval(interval)
		interval = undefined
	}

	nextUpdateAt = 0
	lastTotalBytes = 0
	cumulativeBytes = 0
	samples = []
}

function updateTransfers({
	transfers,
	state,
	addToNextUpdateAt
}: {
	transfers: Transfer[]
	state: TransfersStore
	addToNextUpdateAt: boolean
}): {
	transfers: Transfer[]
	stats: TransfersStore["stats"]
} {
	const now = Date.now()

	// Tear down when the batch finishes.
	if (transfers.length === 0) {
		resetSpeedState()

		return {
			transfers,
			stats: state.stats.progress === 0 && state.stats.speed === 0 ? state.stats : EMPTY_STATS
		}
	}

	// Spin up the back-stop interval when a new batch starts. Without it, a
	// long pause between SDK events would freeze the displayed stats; the
	// interval keeps advancing the speed window so speed decays naturally
	// toward 0 on a stalled connection.
	if (!interval) {
		interval = setInterval(() => {
			useTransfersStore.setState(s => {
				const next = updateTransfers({
					transfers: s.transfers,
					state: s,
					addToNextUpdateAt: false
				})

				// Returning the current state skips zustand's notify, so paused or stalled queues don't wake
				// every subscriber 10x/s. The speed window above still advanced.
				return next.stats === s.stats ? s : next
			})
		}, STATS_UPDATE_THROTTLE_MS)

		// Establish a baseline anchor so the first measured interval produces
		// a meaningful (non-spike) speed.
		nextUpdateAt = 0
		lastTotalBytes = 0
		cumulativeBytes = 0
		samples = [
			{
				time: now,
				cumulativeBytes: 0
			}
		]
	}

	// Counted on every call, throttled or not: a settled transfer leaves the array and takes its bytes with it,
	// so they have to be counted while its row is there. Clamping at 0 handles that drop — cumulativeBytes never
	// decreases, so window deltas are always a meaningful "bytes transferred since N seconds ago".
	let totalBytesTransferred = 0

	for (const transfer of transfers) {
		totalBytesTransferred += transfer.bytesTransferred
	}

	cumulativeBytes += Math.max(0, totalBytesTransferred - lastTotalBytes)
	lastTotalBytes = totalBytesTransferred

	// Throttle stats updates to a fixed cadence. SDK-driven calls advance the
	// throttle so a flood of byte events doesn't recompute N times per second;
	// interval-driven calls don't, so an SDK event can squeeze in if it
	// arrives shortly after the interval has already fired.
	if (now < nextUpdateAt) {
		return {
			transfers,
			stats: state.stats
		}
	}

	let totalSize = 0
	let pausedCount = 0

	for (const transfer of transfers) {
		totalSize += transfer.size

		if (transfer.paused) {
			pausedCount++
		}
	}

	samples.push({
		time: now,
		cumulativeBytes
	})

	// Trim samples older than the window. Keep at least one sample so the
	// window always has an anchor to compute a delta against.
	const cutoff = now - SPEED_WINDOW_MS
	let dropCount = 0

	while (dropCount < samples.length - 1 && (samples[dropCount] as Sample).time < cutoff) {
		dropCount++
	}

	if (dropCount > 0) {
		samples.splice(0, dropCount)
	}

	let speed = 0

	if (pausedCount < transfers.length && samples.length >= 2) {
		const oldest = samples[0] as Sample
		const newest = samples[samples.length - 1] as Sample
		const timeDelta = newest.time - oldest.time

		if (timeDelta > 0) {
			// (bytes_in_window * 1000) / window_span_ms = bytes/sec
			speed = ((newest.cumulativeBytes - oldest.cumulativeBytes) * 1000) / timeDelta
		}
	}

	const progress = clampedRatio(totalBytesTransferred, totalSize)

	if (addToNextUpdateAt) {
		nextUpdateAt = now + STATS_UPDATE_THROTTLE_MS
	}

	return {
		transfers,
		stats:
			progress === state.stats.progress && speed === state.stats.speed
				? state.stats
				: {
						progress,
						speed
					}
	}
}

export type TransfersStore = {
	transfers: Transfer[]
	finishedTransfers: FinishedTransfer[]
	stats: {
		progress: number
		speed: number
	}
	setTransfers: (fn: Transfer[] | ((prev: Transfer[]) => Transfer[])) => void
	// Append a settled (succeeded/errored) snapshot, then cap at MAX_FINISHED_TRANSFERS by
	// dropping the OLDEST entries. Deliberately a plain set() that touches ONLY finishedTransfers
	// — it must never recompute stats or touch the speed interval (those are active-only).
	addFinishedTransfer: (finished: FinishedTransfer) => void
	removeFinishedTransfer: (id: string) => void
	updateFinishedTransfer: (id: string, fn: (finished: FinishedTransfer) => FinishedTransfer) => void
	clearFinishedTransfers: () => void
}

export const useTransfersStore = create<TransfersStore>(set => ({
	transfers: [],
	finishedTransfers: [],
	stats: EMPTY_STATS,
	setTransfers(fn) {
		set(state => {
			const transfers = typeof fn === "function" ? fn(state.transfers) : fn

			return updateTransfers({
				transfers,
				state,
				addToNextUpdateAt: true
			})
		})
	},
	addFinishedTransfer(finished) {
		set(state => {
			const next = [...state.finishedTransfers, finished]

			// Drop the oldest entries (front of the array) once over the cap.
			if (next.length > MAX_FINISHED_TRANSFERS) {
				next.splice(0, next.length - MAX_FINISHED_TRANSFERS)
			}

			return {
				finishedTransfers: next
			}
		})
	},
	removeFinishedTransfer(id) {
		set(state => ({
			finishedTransfers: state.finishedTransfers.filter(finished => finished.id !== id)
		}))
	},
	clearFinishedTransfers() {
		set(state => (state.finishedTransfers.length === 0 ? state : { finishedTransfers: [] }))
	},
	updateFinishedTransfer(id, fn) {
		set(state => {
			const index = state.finishedTransfers.findIndex(finished => finished.id === id)
			const current = state.finishedTransfers[index]

			if (!current) {
				return state
			}

			const finishedTransfers = [...state.finishedTransfers]

			finishedTransfers[index] = fn(current)

			return {
				finishedTransfers
			}
		})
	}
}))

export default useTransfersStore
