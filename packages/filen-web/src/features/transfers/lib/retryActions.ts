import { refuseOffline } from "@/lib/refuseOffline"
import { startUploads, startUploadsInto } from "@/features/drive/lib/upload"
import { retryDirectoryUploads } from "@/features/drive/lib/uploadDirectory"
import { startDownloads } from "@/features/drive/lib/download"
import { retryVideoExport } from "@/features/preview/videoEdit/keptExport"
import { retryNativeTransfers, retryOfflineRows } from "@/features/transfers/lib/nativeTransfers"
import { retryUploadRows, runRetry, startableRows } from "@/features/transfers/lib/retry"
import { useTransfersStore, type RetryOrigin, type Transfer } from "@/features/transfers/store/useTransfersStore"

// A transfer row's Retry and Upload again (transferRow.tsx), starting uploads as the upload menu does: from the page.

// Re-runs the rows that can be: their uploads, each into the directory it went to, the directories that failed whole and
// the desktop app's native rows (through main) in one call each, and each download and video export as it was asked for.
// `origin` is how the re-run started (lib/autoRestart.ts); a manual Retry passes none, so its run may restart once.
export function retryTransfers(rows: readonly Transfer[], origin?: RetryOrigin): void {
	if (refuseOffline()) {
		return
	}

	// Restarted once, whatever comes of it: a row its new run refuses waits for the user.
	if (origin?.autoRestarted === true) {
		useTransfersStore.getState().clearNetworkFailed(new Set(rows.map(row => row.id)))
	}

	const startable = startableRows(rows)

	retryUploadRows(
		startable,
		(uploads, settle) => startUploadsInto(uploads, origin, settle),
		(directories, settle) =>
			retryDirectoryUploads(directories, origin, () => {
				settle(true)
			})
	)

	for (const row of startable) {
		const { retry } = row

		if (retry?.kind === "download") {
			void runRetry([row], settle =>
				startDownloads(retry.items, origin, () => {
					settle(true)
				})
			)
		} else if (retry?.kind === "videoExport") {
			// Takes the row out itself, and puts it back when the run fails without one of its own.
			retryVideoExport(retry.request, row.id)
		}
	}

	const native = startable.filter(row => row.retry?.kind === "native")

	if (native.length > 0) {
		void runRetry(native, () => retryNativeTransfers(native, origin))
	}

	const offline = startable.filter(row => row.offlineItem !== undefined)

	if (offline.length > 0) {
		void runRetry(offline, () => retryOfflineRows(offline))
	}
}

// "Upload again": the file picker, aimed at the failed row's directory; a pick whose upload starts replaces the row.
export function uploadAgain(row: Transfer): void {
	if (refuseOffline()) {
		return
	}

	const parentUuid = row.parentUuid

	const input = document.createElement("input")

	input.type = "file"
	input.multiple = true
	input.hidden = true

	function done(): void {
		input.remove()
	}

	input.addEventListener("cancel", done, { once: true })
	input.addEventListener(
		"change",
		() => {
			const files = Array.from(input.files ?? [])

			done()

			if (files.length > 0) {
				void startUploads(files, parentUuid, taken => {
					if (taken) {
						useTransfersStore.getState().remove(row.id)
					}
				})
			}
		},
		{ once: true }
	)
	// Attached while open: Safari opens no picker for a detached input.
	document.body.append(input)
	input.click()
}
