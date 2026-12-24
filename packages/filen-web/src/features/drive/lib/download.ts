import type { AnyFile } from "@filen/sdk-rs"
import { driveItemName } from "@filen/shared"
import { sdkApi } from "@/lib/sdk/client"
import { runOp } from "@/lib/actions/outcome"
import { asErrorDTO } from "@/lib/sdk/errors"
import { refuseOffline } from "@/lib/refuseOffline"
import { asDirectoryOrFile, isDirectoryItem, type DriveItem } from "@/features/drive/lib/item"
import { throttle, PROGRESS_THROTTLE_MS } from "@filen/shared/throttle"
import {
	saveDownload,
	triggerSwDownload,
	isPickerCancelled,
	pipeToPickedFile,
	saveBlob,
	writeBytesToPickedFile,
	type SaveTarget,
	type FsaSaveTarget
} from "@/features/drive/lib/saveDownload"
import { previewCacheScope } from "@/features/preview/lib/accessMode"
import { getPreviewBytes } from "@/features/preview/lib/previewCache"
import { useTransfersStore, type RetryOrigin, type TransfersStore } from "@/features/transfers/store/useTransfersStore"
import { settleTransferFailure, toastDownloadFailed, type DownloadOutcome } from "@/features/transfers/lib/settle"
import { startZipDownload } from "@/features/drive/lib/downloadZip"
import { toastTransferStarted } from "@/features/transfers/lib/transferStartToast"
import { openProgressChannel } from "@/features/transfers/lib/progressChannel"
import { nativeTransfersAvailable, startNativeDownloads } from "@/features/transfers/lib/nativeHost"
import { isStoredFile } from "@/features/offline/lib/offlineStore"

// Extracts the SDK AnyFile a download op wants from a DriveItem's file arm. A directory item is a
// contract violation here — startDownloads below routes any directory to the zip path instead — so
// this throws rather than silently downloading nothing; runDownload's own try/catch turns that into
// a clean error outcome before anything (a save dialog, a transfer row) is shown for it.
export function narrowToAnyFile(item: DriveItem): AnyFile {
	const base = asDirectoryOrFile(item)

	if (base.type === "directory") {
		throw new Error("narrowToAnyFile: directory item cannot be downloaded as a file")
	}

	// `base.data` (File & ExtraData & {decryptedMeta}) is a structural superset of File — assignable
	// to AnyFile with no adapter, same reasoning as sdk.worker.ts's held-item rename/move/trash ops.
	return base.data
}

// DI mirror of RunUploadDeps (features/drive/lib/upload.ts), minus patchListing — a download is read-only
// w.r.t. the drive, so there is no cache to patch on success. `cancel` is unused by runDownload
// itself — the cancel button (transferRow.tsx) calls features/transfers/lib/control.ts's cancelTransfer,
// which calls sdkApi.cancelTransfer directly rather than through either deps object; this field stays
// for DI/testability parity with RunUploadDeps.
export interface RunDownloadDeps {
	download: (file: AnyFile, transferId: string, save: SaveTarget, onProgress: (bytes: bigint) => void) => Promise<void>
	cancel?: (transferId: string) => void
	store: Pick<TransfersStore, "add" | "setProgress" | "settle" | "remove"> & Partial<Pick<TransfersStore, "setRetry">>
	// Optional for the same DI reason as `cancel`: tells the user the download started, once it has a
	// place to save to.
	announceStart?: (name: string, count: number) => void
}

// One download attempt: resolve where it saves to (a picker-cancel here is a clean no-op, never an
// error — the user simply chose not to save), register it in the transfers store, stream it through
// the injected `download` op with THROTTLED progress, then settle. `Cancelled` (the SDK's abort
// rejection kind — see sdk.worker.ts's downloadFileToWriter) removes the row entirely rather than
// leaving a finished entry behind (mobile parity: an aborted transfer has no history). Never throws;
// LABEL-FIRST via runOp/asErrorDTO, mirroring runUpload. No listing patch — downloads don't mutate
// the drive.
// `origin` is how a re-run started (retryActions.ts), kept on its failed row's payload; `onStart` runs right before the
// row is added, never when nothing starts.
export async function runDownload(
	deps: RunDownloadDeps,
	args: { item: DriveItem; origin?: RetryOrigin | undefined; onStart?: (() => void) | undefined }
): Promise<DownloadOutcome> {
	const { item } = args

	let file: AnyFile
	try {
		file = narrowToAnyFile(item)
	} catch (e) {
		return { status: "error", dto: asErrorDTO(e) }
	}

	const id = crypto.randomUUID()
	const name = driveItemName(item)

	let save: SaveTarget
	try {
		save = await saveDownload(name)
	} catch (e) {
		if (isPickerCancelled(e)) {
			return { status: "success" }
		}

		return { status: "error", dto: asErrorDTO(e) }
	}

	args.onStart?.()
	deps.store.add({
		id,
		direction: "download",
		name,
		size: Number(item.data.size),
		bytesTransferred: 0,
		status: "downloading",
		parentUuid: null,
		startedAt: Date.now(),
		...(save.kind === "sw" ? { browserManaged: true as const } : {})
	})
	deps.announceStart?.(name, 1)

	const reportProgress = throttle((bytes: bigint) => {
		deps.store.setProgress(id, Number(bytes))
	}, PROGRESS_THROTTLE_MS)

	try {
		await runOp(deps.download(file, id, save, reportProgress))
	} catch (e) {
		const dto = asErrorDTO(e)

		if (settleTransferFailure(deps.store, id, dto, { kind: "download", items: [item], ...args.origin })) {
			return { status: "success" }
		}

		return { status: "error", dto, ...(save.kind === "sw" ? { browserManaged: true as const } : {}) }
	}

	deps.store.settle(id, "done")

	return { status: "success" }
}

// Its progress reaches the store through the worker's one progress channel (progressChannel.ts); a retried write
// (pipeToPickedFile) downloads again from 0.
function downloadViaFsa(file: AnyFile, transferId: string, save: FsaSaveTarget, onProgress: (bytes: bigint) => void): Promise<void> {
	openProgressChannel()

	return pipeToPickedFile(save, transferred => sdkApi.downloadFileToWriter(file, transferId, transferred), {
		transferId,
		onRetry: () => {
			onProgress(0n)
		}
	})
}

// Saves a file the preview overlay already holds whole instead of downloading it again: everything it
// shows from a buffer (documents, text, PDFs, spreadsheets, HEIC). Streamed video, audio and images are
// never held, so they always download. Read when the download starts, so a preview closed meanwhile
// (which clears its cache) just means a normal download.
async function saveHeldBytes(bytes: Uint8Array, transferId: string, save: SaveTarget, onProgress: (bytes: bigint) => void): Promise<void> {
	if (save.kind === "fsa") {
		await writeBytesToPickedFile(save, bytes, transferId)
	} else {
		saveBlob(new Blob([bytes as Uint8Array<ArrayBuffer>]), save.name)
	}

	onProgress(BigInt(bytes.byteLength))
}

// The real wiring behind RunDownloadDeps.download: bytes the preview already holds first, else branches
// on SaveTarget.kind; the fsa branch reports through the worker's progress channel, as uploads do. The
// sw branch settles on the service worker's own report of the stream, progress included
// (saveDownload.ts's triggerSwDownload).
export const defaultDownloadDeps: RunDownloadDeps = {
	download: (file, transferId, save, onProgress) => {
		const held = getPreviewBytes(previewCacheScope("authed", undefined), file.uuid)

		if (held !== undefined) {
			return saveHeldBytes(held, transferId, save, onProgress)
		}

		return save.kind === "fsa"
			? downloadViaFsa(file, transferId, save, onProgress)
			: triggerSwDownload(file, save, transferId, bytes => {
					onProgress(BigInt(bytes))
				})
	},
	cancel: transferId => {
		void sdkApi.cancelTransfer(transferId)
	},
	store: useTransfersStore.getState(),
	announceStart: (name, count) => {
		toastTransferStarted({ direction: "download", name, count, noun: "items" })
	}
}

function isHeldPreview(items: readonly DriveItem[]): boolean {
	const [item] = items

	return (
		items.length === 1 &&
		item !== undefined &&
		!isDirectoryItem(item) &&
		getPreviewBytes(previewCacheScope("authed", undefined), item.data.uuid) !== undefined
	)
}

// A directory, or more than one item at all, zips into one archive rather than N separate save
// dialogs — the SDK does the recursion + zip in one native call, the exact inverse of upload's own
// JS-orchestrated multi-file fan-out. Only a lone file downloads directly. Exported as the single
// routing predicate startDownloads below branches on, and the single unifying PRESENCE/shape gate
// every download entry point (item-menu/bulk-bar/keymap) reads — their own ENABLED gate is now
// unconditional (the service-worker zip path covers every dir/multi selection, not just FSA browsers).
export function needsZip(items: DriveItem[]): boolean {
	return items.length > 1 || items.some(item => isDirectoryItem(item))
}

// The offline gate of a download the desktop app's host runs: true, after the offline toast, unless every item is a
// file the offline store holds (main copies those from the store). Every native download entry point passes it.
export function nativeDownloadRefusedOffline(items: readonly DriveItem[]): boolean {
	return !items.every(item => !isDirectoryItem(item) && isStoredFile(item.data.uuid)) && refuseOffline()
}

// The one call a download entry point makes. Mirrors startUploads' partial-failure toast
// (features/drive/lib/upload.ts) on error, but deliberately drops the success toast: runDownload's return is
// the shared 2-state VoidActionOutcome, so a user cancelling the save picker (a clean no-op) is
// INDISTINGUISHABLE here from a real completed download — both resolve {status:"success"}. Rather
// than widen that cross-cutting type, this just never claims "downloaded" on success; the transfers
// row it creates is already the signal that a download started and finished.
// On desktop the native host downloads to a real directory, never as a zip; a lone file the preview holds whole still
// saves from those bytes here (nothing crosses to the host).
// `onStart` runs once the download has a place to save to (runDownload), on desktop once the host took it.
export async function startDownloads(items: DriveItem[], origin?: RetryOrigin, onStart?: () => void): Promise<void> {
	if (items.length === 0) {
		return
	}

	// Offline, only a lone file the preview holds whole can still save (from those bytes), and on desktop files the
	// offline store holds (main copies them from the store).
	const held = isHeldPreview(items)

	if (!held && (nativeTransfersAvailable() ? nativeDownloadRefusedOffline(items) : refuseOffline())) {
		return
	}

	if (nativeTransfersAvailable() && !held) {
		await (origin === undefined && onStart === undefined
			? startNativeDownloads(items)
			: startNativeDownloads(items, { origin, onStart }))

		return
	}

	if (needsZip(items)) {
		await (onStart === undefined ? startZipDownload(items, origin) : startZipDownload(items, origin, onStart))

		return
	}

	const [item] = items

	if (item === undefined) {
		return
	}

	const outcome = await runDownload(defaultDownloadDeps, { item, origin, onStart })

	if (outcome.status === "error") {
		toastDownloadFailed(driveItemName(item), outcome)
	}
}
