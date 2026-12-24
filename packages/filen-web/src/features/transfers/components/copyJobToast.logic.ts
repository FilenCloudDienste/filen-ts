import { isCopyJobRunning } from "@filen/shared"
import { isCopyTrashPending, type CopyJob } from "@/features/drive/lib/copy.logic"
import { RESULT_TOAST_MS, RESULT_TOAST_WITH_PROBLEMS_MS } from "@/lib/toastDurations"
import { type ErrorDTO } from "@/lib/sdk/errors"
import type { NamespaceKey } from "@/lib/i18n"
import { retryStatusLabelKey } from "@/features/transfers/components/transferRow.logic"

// Pure reads of a copy job for its progress card, so what the card says is testable without rendering.

// How long the card stays: for as long as its job still does something (running, paused, moving its
// copies to the trash), then a few seconds once it is done, longer when there is something to read.

export function copyCardDuration(job: CopyJob): number {
	if (isCopyJobRunning(job) || isCopyTrashPending(job)) {
		return Infinity
	}

	return job.outcome.status === "done" && job.cancelRequest === null && job.failures.length === 0
		? RESULT_TOAST_MS
		: RESULT_TOAST_WITH_PROBLEMS_MS
}

export type CopyJobTitle =
	| { key: "transfersCopyCardTitleRunning" | "transfersCopyCardTitleDone"; count: number; destination: string }
	| { key: "transfersCopyCardTitleEnded"; destination: string }

export function copyJobTitle(job: CopyJob): CopyJobTitle {
	const destination = job.destination.name

	switch (job.outcome.status) {
		case "running":
			return { key: "transfersCopyCardTitleRunning", count: job.itemCount, destination }
		case "done":
			// A stop asking for the trash undoes even a copy that finished before the stop reached it.
			return job.cancelRequest === "trash"
				? { key: "transfersCopyCardTitleEnded", destination }
				: { key: "transfersCopyCardTitleDone", count: job.itemCount, destination }
		default:
			return { key: "transfersCopyCardTitleEnded", destination }
	}
}

// Plural keys are named by their base; i18next picks _one/_other from `count`.
export type CopyJobStatusKey =
	| "transfersStatusDone"
	| "transfersStatusPaused"
	| "transfersStatusRetrying"
	| "transfersStatusWaitingForNetwork"
	| "transfersCopyFailedItems"
	| "transfersCopyPhaseCancelling"
	| "transfersCopyPhasePausing"
	| "transfersCopyPhaseScanning"
	| "transfersCopyPhaseCreatingDirectories"
	| "transfersCopyPhaseFinishing"
	| "transfersCopyCancelledKept"
	| "transfersCopyCancelledTrashFailed"
	| "transfersCopyCancelledTrashed"
	| "transfersCopyTrashFailed"
	| "transfersCopyTrashed"
	| "transfersCopyMovingToTrash"

// A status whose string counts takes the count; the others take nothing.
export type CopyJobKeyStatus =
	| { kind: "key"; key: Extract<CopyJobStatusKey, NamespaceKey<"transfers">>; count?: never }
	| { kind: "key"; key: Exclude<CopyJobStatusKey, NamespaceKey<"transfers">>; count: number }

// The line under the title. A failed copy's error is put into words where it's shown, so the text
// follows the language; what its stop's move to the trash did follows it.
export type CopyJobStatus =
	| CopyJobKeyStatus
	| { kind: "files"; done: number; count: number }
	| { kind: "error"; error: ErrorDTO; trash?: CopyJobKeyStatus }
	| { kind: "quota"; neededBytes: number; freeBytes: number }

export function copyJobStatus(job: CopyJob): CopyJobStatus {
	if (isCopyTrashPending(job)) {
		return { kind: "key", key: "transfersCopyMovingToTrash" }
	}

	switch (job.outcome.status) {
		case "running":
			return runningStatus(job)
		case "done":
			return trashedStatus(job) ?? { kind: "key", key: "transfersStatusDone" }
		case "doneWithFailures":
			return trashedStatus(job) ?? { kind: "key", key: "transfersCopyFailedItems", count: job.failures.length }
		case "quotaExceeded":
			return { kind: "quota", neededBytes: job.outcome.neededBytes, freeBytes: job.outcome.freeBytes }
		case "failed": {
			const trash = trashedStatus(job)

			return trash === undefined ? { kind: "error", error: job.outcome.error } : { kind: "error", error: job.outcome.error, trash }
		}
		case "cancelled":
			return cancelledStatus(job)
	}
}

// What the stop's move to the trash did, for a copy that ended before the stop reached it.
function trashedStatus(job: CopyJob): CopyJobKeyStatus | undefined {
	if (job.trashResult === null) {
		return undefined
	}

	if (job.trashResult.failed > 0) {
		return { kind: "key", key: "transfersCopyTrashFailed" }
	}

	return { kind: "key", key: "transfersCopyTrashed", count: job.trashResult.moved }
}

function runningStatus(job: CopyJob): CopyJobStatus {
	if (job.cancelling || job.cancelRequest !== null) {
		return { kind: "key", key: "transfersCopyPhaseCancelling" }
	}

	if (job.paused) {
		return { kind: "key", key: "transfersStatusPaused" }
	}

	if (job.pausing) {
		return { kind: "key", key: "transfersCopyPhasePausing" }
	}

	if (job.retryState !== null) {
		return { kind: "key", key: retryStatusLabelKey(job.retryState) }
	}

	switch (job.phase) {
		case "scanning":
			return { kind: "key", key: "transfersCopyPhaseScanning" }
		case "creatingDirectories":
			return { kind: "key", key: "transfersCopyPhaseCreatingDirectories" }
		case "finishing":
			return { kind: "key", key: "transfersCopyPhaseFinishing" }
		default:
			return { kind: "files", done: job.counts.filesDone, count: job.totals.files }
	}
}

function cancelledStatus(job: CopyJob): CopyJobStatus {
	if (job.trashResult === null) {
		// The stop asked for the trash but found no new top-level item to move; a file saved as a new version stays.
		return job.cancelRequest === "trash"
			? { kind: "key", key: "transfersCopyCancelledTrashed", count: 0 }
			: { kind: "key", key: "transfersCopyCancelledKept" }
	}

	if (job.trashResult.failed > 0) {
		return { kind: "key", key: "transfersCopyCancelledTrashFailed" }
	}

	return { kind: "key", key: "transfersCopyCancelledTrashed", count: job.trashResult.moved }
}

export const COPY_CARD_FAILURES_SHOWN = 20
export const COPY_CARD_ACTIVE_SHOWN = 5

export type CopyJobNoteKey =
	| "transfersCopyRenamedNote"
	| "transfersCopySkippedNote"
	| "transfersCopySavedAsVersionNote"
	| "transfersCopyPropagationNote"

// The notes the details section lists, each with its count; zero counts are left out.
export function copyJobNotes(job: CopyJob): { key: CopyJobNoteKey; count: number }[] {
	const notes: { key: CopyJobNoteKey; count: number }[] = [
		{ key: "transfersCopyRenamedNote", count: job.renamedCount },
		{ key: "transfersCopySkippedNote", count: job.counts.entriesSkipped },
		{ key: "transfersCopySavedAsVersionNote", count: job.savedAsVersionCount },
		{ key: "transfersCopyPropagationNote", count: job.propagationFailedCount }
	]

	return notes.filter(note => note.count > 0)
}
