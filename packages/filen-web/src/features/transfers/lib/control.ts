import { isJobRunning } from "@filen/shared"
import { desktopIdParts } from "@filen/shared/desktop"
import { sdkApi } from "@/lib/sdk/client"
import { desktopBridge } from "@/lib/desktop"
import { cancelSwDownload, notePickedFileCancel, notePickedFilePaused } from "@/features/drive/lib/saveDownload"
import { stopTransferWork } from "@/features/transfers/lib/transferStops"
import {
	isActiveTransfer,
	isDirectoryRunRow,
	isDriveJobDirection,
	isUnpausable,
	transferById,
	useTransfersStore,
	type Transfer
} from "@/features/transfers/store/useTransfersStore"
import { getDriveJob, useDriveJobsStore } from "@/features/transfers/store/useDriveJobsStore"

// A drive job's row stays active past its SDK job while what it made moves to the trash, which has no pause.
function isSettledJob(transfer: Transfer): boolean {
	const job = isDriveJobDirection(transfer.direction) ? getDriveJob(transfer.id) : undefined

	return job !== undefined && !isJobRunning(job)
}

// The row for an id, or undefined for an unknown id or an already-terminal transfer: nothing left to
// abort, pause or resume. Read from one snapshot per batch: acting on one row never changes another
// synchronously (the SDK calls are async posts).
function activeIn(transfers: readonly Transfer[], id: string): Transfer | undefined {
	const transfer = transferById(transfers, id)

	return transfer !== undefined && isActiveTransfer(transfer.status) ? transfer : undefined
}

export type JobStopMode = "keep" | "trash"

// The job settles as cancelled through its own report; "trash" then moves what a copy or an extract made
// to the trash (never a permanent delete). A compress leaves nothing behind, so it always keeps. The
// first request stands: its stop is already on its way, and a later one (Cancel all, sign-out) must not
// turn a "trash" into a "keep".
export function requestJobCancel(jobId: string, mode: JobStopMode): void {
	const job = getDriveJob(jobId)

	if (job === undefined || !isJobRunning(job) || job.cancelRequest !== null) {
		return
	}

	const { update } = useDriveJobsStore.getState()

	switch (job.kind) {
		case "copy":
			update("copy", jobId, running => ({ ...running, cancelRequest: mode }))
			break
		case "extract":
			update("extract", jobId, running => ({ ...running, cancelRequest: mode }))
			break
		case "compress":
			update("compress", jobId, running => ({ ...running, cancelRequest: "keep" }))
			break
	}

	// A paused job needs no resume first: the SDK's pause wait also ends on a stop.
	void sdkApi.cancelTransfer(jobId)
}

// Direction-agnostic cancel entry point for the active-row cancel button (transferRow.tsx) and cancel-all.
// Reads the live transfers straight from the store — this fires outside any particular
// runUpload/runDownload call's own scope, so there is no deps object to route through — and fires the
// worker-side abort. The in-flight runUpload/runDownload catch does the actual store settle+remove once
// the worker call rejects with "Cancelled"; this only triggers that rejection. A directory upload's row
// stops its whole run: marked first, so none of its files starts, then its files in flight abort through the
// run's one stop (sdk.worker.ts's uploadFile). The desktop app's native transfers stop in its host, in as few calls as it
// takes; their rows end through its events.
export function cancelTransfers(ids: readonly string[]): void {
	const { transfers, cancelUploadBatches } = useTransfersStore.getState()
	const runs = new Set<string>()
	const native: string[] = []

	for (const id of ids) {
		const transfer = activeIn(transfers, id)

		if (transfer?.native === true) {
			native.push(id)
		} else if (transfer !== undefined && isDirectoryRunRow(transfer)) {
			runs.add(id)
		}
	}

	for (const part of desktopIdParts(native)) {
		desktopBridge()?.transfers.cancel(part)
	}

	if (runs.size > 0) {
		cancelUploadBatches(runs)
	}

	for (const id of ids) {
		const transfer = activeIn(transfers, id)

		if (transfer === undefined || transfer.native === true) {
			continue
		}

		if (isDriveJobDirection(transfer.direction)) {
			// Keeps what the job already made; trashing it is an explicit choice made elsewhere.
			requestJobCancel(id, "keep")

			continue
		}

		if (stopTransferWork(id)) {
			continue
		}

		// A service-worker download is the worker's to stop, not the page's SDK's.
		if (transfer.direction === "download" && cancelSwDownload(id)) {
			continue
		}

		// Also stops a picked file's write between its attempts, when the SDK holds no call for it.
		if (transfer.direction === "download") {
			notePickedFileCancel(id)
		}

		void sdkApi.cancelTransfer(id)
	}
}

export function cancelTransfer(id: string): void {
	cancelTransfers([id])
}

// Sign-out: nothing may keep writing with the session being torn down. A drive job keeps what it made
// unless its stop already asked for the trash.
export function cancelActiveTransfers(): void {
	cancelUploadRuns()
	cancelTransfers(useTransfersStore.getState().transfers.map(transfer => transfer.id))
}

// Stops every running upload run from starting anything more: a directory upload's files that are still
// waiting on their directory (or on a HEIC conversion) are not transfers yet, so cancelling the transfers
// alone would let them start afterwards. For Cancel all and sign-out, never for one row's Cancel. A native run is the
// desktop app host's, which its row's cancel stops.
export function cancelUploadRuns(): void {
	const { uploadBatches, cancelUploadBatches } = useTransfersStore.getState()
	const running = new Set<string>()

	for (const id in uploadBatches) {
		const batch = uploadBatches[id]

		if (batch?.running === true && batch.ref.native !== true) {
			running.add(id)
		}
	}

	if (running.size > 0) {
		cancelUploadBatches(running)
	}
}

// Direction-agnostic pause/resume entry point for the active-row toggle (transferRow.tsx) and pause/resume
// all. Unlike cancel, pause never rejects the in-flight call the way abort does — the worker-side
// PauseSignal just stops delivering bytes/progress until resumed — so there is no later catch to react to,
// and the paused flag is flipped right here, in one store update, so the rows reflect it immediately.
export function setTransfersPaused(ids: readonly string[], paused: boolean): void {
	const { transfers } = useTransfersStore.getState()
	const eligible = new Set<string>()
	const native: string[] = []

	for (const id of ids) {
		const transfer = activeIn(transfers, id)

		if (transfer === undefined || isSettledJob(transfer) || isUnpausable(transfer)) {
			continue
		}

		if (transfer.native === true) {
			native.push(id)
		} else {
			void (paused ? sdkApi.pauseTransfer(id) : sdkApi.resumeTransfer(id))
			notePickedFilePaused(id, paused)
		}

		eligible.add(id)
	}

	for (const part of desktopIdParts(native)) {
		desktopBridge()?.transfers.setPaused(part, paused)
	}

	// Nothing eligible leaves the store untouched, so its subscribers hear nothing.
	if (eligible.size > 0) {
		useTransfersStore.getState().setPausedMany(eligible, paused)
	}
}

export function setTransferPaused(id: string, paused: boolean): void {
	setTransfersPaused([id], paused)
}
