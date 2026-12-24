import { toast } from "sonner"
import type { DesktopTransferError } from "@filen/shared/desktop"
import { driveItemName } from "@filen/shared"
import { desktopBridge } from "@/lib/desktop"
import { errorLabel } from "@/lib/i18n/errorLabel"
import type { DriveItem } from "@/features/drive/lib/item"
import { toastTransferStarted } from "@/features/transfers/lib/transferStartToast"
import { downloadItemOf, errorDtoOf } from "@/features/transfers/lib/nativeTransfers.logic"
import { isActiveTransfer, transferById, useTransfersStore, type RetryOrigin } from "@/features/transfers/store/useTransfersStore"

// Whether the desktop app's native host takes the page's transfers, and its downloads. Kept apart from the feed
// (nativeTransfers.ts), which the download paths need none of. What stays on the page's own download path: public-link
// downloads, archive entries, Download as, and a lone file the preview holds whole (download.ts).

let feedRunning = false
// Rows main started for lib/autoRestart.ts's restart, until they settle: a failure of theirs is not restarted again.
const autoRestartedNative = new Set<string>()

// On desktop, once the signed-in shell started the feed.
export function nativeTransfersAvailable(): boolean {
	return feedRunning
}

export function nativeFeedChanged(running: boolean): void {
	feedRunning = running

	if (!running) {
		autoRestartedNative.clear()
	}
}

// Whether the settling row was started by an auto-restart; forgets it.
export function takeAutoRestartedNative(id: string): boolean {
	return autoRestartedNative.delete(id)
}

// The rows main started for an auto-restart, so their failure is not restarted again. A row that already failed before
// main answered is marked in the store instead.
export function markAutoRestartedNative(ids: readonly string[]): void {
	const store = useTransfersStore.getState()
	const settled = new Set<string>()

	for (const id of ids) {
		const row = transferById(store.transfers, id)

		if (row === undefined || isActiveTransfer(row.status)) {
			autoRestartedNative.add(id)
		} else if (row.retry?.kind === "native") {
			settled.add(id)
			store.setRetry(id, { ...row.retry, autoRestarted: true })
		}
	}

	if (settled.size > 0) {
		store.clearNetworkFailed(settled)
	}
}

// Native failures share one toast: a start that fails ends the rows it added first (their group's toast), then answers
// with the failure, which replaces it.
export const NATIVE_FAILURE_TOAST_ID = "transfers.native.failure"

export function toastNativeFailure(error: DesktopTransferError): void {
	toast.error(errorLabel(errorDtoOf(error)), { id: NATIVE_FAILURE_TOAST_ID })
}

// `ask`: always main's directory picker ("Download to…").
// `origin`: an auto-restart's re-run (lib/autoRestart.ts), whose rows are not restarted again.
// `onStart`: main took the download, neither refusing it nor canceled in its picker.
export async function startNativeDownloads(
	items: DriveItem[],
	options?: { ask?: boolean | undefined; origin?: RetryOrigin | undefined; onStart?: (() => void) | undefined }
): Promise<void> {
	const bridge = desktopBridge()
	const [first] = items

	if (bridge === undefined || first === undefined) {
		return
	}

	try {
		const result = await bridge.transfers.download(items.map(downloadItemOf), options?.ask === true ? { ask: true } : undefined)

		if (!result.ok) {
			toastNativeFailure(result.error)

			return
		}

		if (result.value.status === "started") {
			options?.onStart?.()
		}

		if (result.value.status === "started" && options?.origin?.autoRestarted === true) {
			markAutoRestartedNative(result.value.ids)
		}

		if (result.value.status === "started" && result.value.ids.length > 0) {
			toastTransferStarted({ direction: "download", name: driveItemName(first), count: result.value.ids.length, noun: "items" })
		}
	} catch (e) {
		toast.error(errorLabel(e))
	}
}
