import { refuseOffline } from "@/lib/refuseOffline"
import { startUploads } from "@/features/drive/lib/upload"
import { startDownloads } from "@/features/drive/lib/download"
import { heicUploadConvertPreferenceCached } from "@/features/drive/queries/drive"
import { nativeTransfersAvailable } from "@/features/transfers/lib/nativeHost"
import { pickNativeUpload, retryNativeTransfers, retryOfflineRows, startNativeUploads } from "@/features/transfers/lib/nativeTransfers"
import { retryUploadRows } from "@/features/transfers/lib/retry"
import { useTransfersStore, type RetryOrigin, type Transfer } from "@/features/transfers/store/useTransfersStore"

// A transfer row's Retry and Upload again (transferRow.tsx), starting uploads as the upload menu does: through the
// desktop app's host where it runs. `origin` is how the re-run started (lib/autoRestart.ts).

function startFileUploads(files: File[], parentUuid: string | null, origin?: RetryOrigin): void {
	if (origin === undefined) {
		void (nativeTransfersAvailable() ? startNativeUploads(files, parentUuid) : startUploads(files, parentUuid))
	} else {
		void (nativeTransfersAvailable() ? startNativeUploads(files, parentUuid, { origin }) : startUploads(files, parentUuid, origin))
	}
}

// Re-runs the rows that can be: their uploads into the directory each went to, each download as it was asked for, and
// the desktop app's native rows through main, in one call. `origin` is how the re-run started (lib/autoRestart.ts); a
// manual Retry passes none, so its run may restart once.
export function retryTransfers(rows: readonly Transfer[], origin?: RetryOrigin): void {
	if (refuseOffline()) {
		return
	}

	const native: Transfer[] = []
	const others = retryUploadRows(rows, (files, parentUuid) => {
		startFileUploads(files, parentUuid, origin)
	})

	for (const row of others) {
		if (row.retry?.kind === "download") {
			void (origin === undefined ? startDownloads(row.retry.items) : startDownloads(row.retry.items, origin))
		} else if (row.retry?.kind === "native") {
			native.push(row)
		}
	}

	if (native.length > 0) {
		void retryNativeTransfers(native, origin)
	}

	const offline = rows.filter(row => row.status === "error" && row.offlineItem !== undefined)

	if (offline.length > 0) {
		void retryOfflineRows(offline)
	}
}

// "Upload again": the file picker, aimed at the failed row's directory; a pick replaces the row. On the desktop app
// without HEIC conversion its own open dialog, as the upload menu does (useUploadMenuActions.tsx).
export function uploadAgain(row: Transfer): void {
	if (refuseOffline()) {
		return
	}

	const parentUuid = row.parentUuid

	if (nativeTransfersAvailable() && heicUploadConvertPreferenceCached() === false) {
		void pickNativeUpload("file", parentUuid).then(started => {
			if (started) {
				useTransfersStore.getState().remove(row.id)
			}
		})

		return
	}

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
				useTransfersStore.getState().remove(row.id)
				startFileUploads(files, parentUuid)
			}
		},
		{ once: true }
	)
	// Attached while open: Safari opens no picker for a detached input.
	document.body.append(input)
	input.click()
}
