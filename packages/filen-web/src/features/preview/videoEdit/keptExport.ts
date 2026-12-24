import { toast } from "sonner"
import { stableUuidOf } from "@/features/drive/store/useDriveClipboardStore"
import { recordOwnSave } from "@/features/preview/lib/ownSaves"
import { usePreviewUnsavedGuardStore } from "@/features/preview/store/usePreviewUnsavedGuard"
import { startVideoExport } from "@/features/preview/videoEdit/client"
import { REFUSAL_LABELS, SAVE_ERROR_LABELS } from "@/features/preview/videoEdit/lib/availability"
import { requestVideoReopen } from "@/features/preview/videoEdit/reopen"
import { isVideoExportRunning } from "@/features/preview/videoEdit/save"
import type { VideoExportRequest, VideoExportRun, VideoSaveOutcome } from "@/features/preview/videoEdit/types"
import { transferById, useTransfersStore, type Transfer } from "@/features/transfers/store/useTransfersStore"
import { i18n } from "@/lib/i18n"
import { RESULT_TOAST_WITH_PROBLEMS_MS } from "@/lib/toastDurations"

// Video saves running without an editor: each one's end is told by a toast, and a failed one keeps its request (the
// edits exist nowhere else) on that toast and on its failed transfer row, both offering to run it again or to open it in
// the editor. In memory only: gone with the row, the toast or the page.

// The toast each kept request is offered on, while it shows.
const offers = new Map<VideoExportRequest, string>()
let offerCount = 0

// Offers the request again on a toast. One no failed row keeps (`transferId`: the save's row, which it may never have
// added, or taken away) has only this toast left, which then stays until it is answered.
function offer(request: VideoExportRequest, transferId: string | null, description: string | undefined, changedElsewhere = false): void {
	const id = `video-export:${String(++offerCount)}`
	const row = transferId === null ? undefined : transferById(useTransfersStore.getState().transfers, transferId)
	// The toast fades out for a moment after a press, its buttons still there.
	let answered = false
	const forget = (): void => {
		if (offers.get(request) === id) {
			offers.delete(request)
		}
	}
	const once = (run: () => void) => (): void => {
		if (!answered) {
			answered = true
			forget()
			run()
		}
	}

	offers.set(request, id)
	toast.error(i18n.t("preview:previewVideoSaveBackgroundFailed", { name: request.name }), {
		id,
		...(description === undefined ? {} : { description }),
		duration: row?.retry === undefined ? Infinity : RESULT_TOAST_WITH_PROBLEMS_MS,
		onDismiss: forget,
		onAutoClose: forget,
		// A new version over someone else's is refused every time: the edits can still go into a copy.
		action: {
			label: i18n.t(changedElsewhere ? "preview:previewVideoSaveAsCopy" : "common:tryAgain"),
			onClick: once(() => {
				retryVideoExport(changedElsewhere ? { ...request, target: "copy" } : request, transferId)
			})
		},
		cancel: {
			label: i18n.t("preview:previewVideoSaveOpenInEditor"),
			onClick: once(() => {
				openVideoExport(request, transferId, changedElsewhere)
			})
		}
	})
}

function dismissOffer(request: VideoExportRequest): void {
	const shown = offers.get(request)

	if (shown !== undefined) {
		offers.delete(request)
		toast.dismiss(shown)
	}
}

// The request is in hand elsewhere now (a new run, the editor): neither its row nor its toast offers it a second time.
function release(request: VideoExportRequest, transferId: string | null): void {
	dismissOffer(request)

	if (transferId !== null) {
		useTransfersStore.getState().remove(transferId)
	}
}

function failureText(outcome: Exclude<VideoSaveOutcome, { status: "done" | "cancelled" }>): string | undefined {
	switch (outcome.status) {
		case "refused":
			return i18n.t(`preview:${REFUSAL_LABELS[outcome.reason]}`)
		case "remoteChanged":
			return i18n.t(outcome.currentUuid === null ? "preview:previewRemoteDeletedTitle" : "preview:previewRemoteChangedTitle")
		case "error":
			return outcome.code === "unknown" ? undefined : i18n.t(`preview:${SAVE_ERROR_LABELS[outcome.code]}`)
	}
}

// Tells how `run`, a save of `request`, ends. `replaced` is the failed row it was started from: back in the list when the
// run fails without a row of its own (refused offline), so the edits are not left on the toast alone.
export function followVideoExport(
	request: VideoExportRequest,
	run: Pick<VideoExportRun, "done" | "transferId">,
	replaced?: Transfer
): void {
	void run.done.then(outcome => {
		if (outcome.status === "cancelled") {
			return
		}

		if (outcome.status === "done") {
			recordOwnSave(outcome.item.data.uuid)
			toast.success(
				i18n.t(request.target === "copy" ? "preview:previewVideoSaveDoneCopy" : "preview:previewVideoSaveDone", {
					name: request.name
				})
			)

			return
		}

		const { transfers, add, setRetry } = useTransfersStore.getState()
		let id = run.transferId()

		if (replaced !== undefined && (id === null || transferById(transfers, id) === undefined)) {
			add(replaced)
			id = replaced.id
		}

		// Only a row that stayed as a failed one takes it. Without a networkFailedAt: a whole re-encode never starts by itself.
		if (id !== null) {
			setRetry(id, { kind: "videoExport", request })
		}

		offer(request, id, failureText(outcome), outcome.status === "remoteChanged")
	})
}

// Runs a kept save again, as asked for; `transferId` is its failed row, which the new run's replaces.
export function retryVideoExport(request: VideoExportRequest, transferId: string | null): void {
	const replaced = transferId === null ? undefined : transferById(useTransfersStore.getState().transfers, transferId)

	release(request, transferId)

	const settled = request.saveStarted?.(request.target)
	const run = startVideoExport(request)

	void run.done.then(outcome => {
		// Edits made meanwhile are never dropped for the version this made: the preview hears of that one as of any newer.
		const kept = request.target === "inPlace" && usePreviewUnsavedGuardStore.getState().dirty

		settled?.(outcome.status === "done" && !kept ? outcome.item : null)
	})
	followVideoExport(request, run, replaced)
}

// Opens a kept save in the editor, its edits as they were; what stops that is said with the request offered again.
export function openVideoExport(request: VideoExportRequest, transferId: string | null, changedElsewhere = false): void {
	dismissOffer(request)

	if (isVideoExportRunning(stableUuidOf(request.item) ?? request.item.data.uuid)) {
		offer(request, transferId, i18n.t("preview:previewVideoEditExportRunning"), changedElsewhere)

		return
	}

	const opening = requestVideoReopen({
		request,
		settled: outcome => {
			if (outcome === "ready") {
				release(request, transferId)

				return
			}

			offer(
				request,
				transferId,
				outcome === "superseded"
					? undefined
					: i18n.t(outcome === "failed" ? "preview:previewVideoEditLoadFailed" : "preview:previewVideoEditUnavailable"),
				changedElsewhere
			)
		}
	})

	if (!opening) {
		offer(request, transferId, i18n.t("preview:previewVideoSaveOpenBlocked"), changedElsewhere)
	}
}

// Sign-out: the kept edits belong to this account.
export function dropKeptVideoExports(): void {
	for (const request of [...offers.keys()]) {
		dismissOffer(request)
	}
}
