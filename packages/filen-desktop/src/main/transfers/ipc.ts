import { type } from "arktype"
import type { DesktopDownloadItem, DesktopTransferKind, DesktopUploadParent } from "@filen/shared/desktop"
import {
	CHANNELS,
	PAGE_ITEMS_MAX,
	PAGE_SDK_MAX_LENGTH,
	TRANSFER_ITEMS_MAX,
	type TransfersCall,
	transfersChannel
} from "../../shared/channels.ts"
import { countSchema, sdkRefSchema, sdkValuesFit, transferIdSchema } from "../../shared/nativeProtocol.ts"
import { pinned } from "../../shared/schema.ts"
import { type CheckedCall, checkedCalls, type IpcMain, pageOf, registerCalls } from "../pages.ts"
import type { TransfersService } from "./service.ts"

// What one call may carry: a download PAGE_ITEMS_MAX items, SDK values of PAGE_SDK_MAX_LENGTH together (the service splits
// it for the host); the other calls TRANSFER_ITEMS_MAX ids.
const kindSchema = pinned<DesktopTransferKind>()(type("'file' | 'directory'"))

// Also what a drag-out prepare carries.
export const downloadItemSchema = pinned<DesktopDownloadItem>()(
	type({ kind: kindSchema, ref: sdkRefSchema, name: "0 < string <= 1024", size: countSchema, "+": "reject" })
)

// Takes the value alone, like the host's specsFit, so a passing check stays fast.
function downloadItemsFit(items: DesktopDownloadItem[]): boolean {
	return sdkValuesFit(items, item => item.ref.value.length, PAGE_SDK_MAX_LENGTH)
}

const downloadItemsSchema = downloadItemSchema.array().moreThanLength(0).atMostLength(PAGE_ITEMS_MAX).narrow(downloadItemsFit)

// Also what an open-in-app "Upload to Filen…" carries.
export const uploadParentSchema = pinned<DesktopUploadParent>()(type({ uuid: "string.uuid", ref: sdkRefSchema, "+": "reject" }))

const idsSchema = transferIdSchema.array().moreThanLength(0).atMostLength(TRANSFER_ITEMS_MAX)

const call = checkedCalls<TransfersService>("transfers")

const CALLS: Record<TransfersCall, CheckedCall<TransfersService>> = {
	download: call(
		type([downloadItemsSchema]).or([downloadItemsSchema, type({ "ask?": "boolean", "+": "reject" })]),
		(service, _page, [items, options]) =>
			service.startDownload({
				items,
				destination: options?.ask === true ? { kind: "prefs", ask: true } : { kind: "prefs" },
				origin: "page",
				revealable: true
			})
	),
	retry: call(type([idsSchema]), (service, _page, [ids]) => service.retry(ids)),
	cancel: call(type([idsSchema]), (service, _page, [ids]) => {
		service.cancel(ids)
	}),
	setPaused: call(type([idsSchema, "boolean"]), (service, _page, [ids, paused]) => {
		service.setPaused(ids, paused)
	}),
	reveal: call(type([transferIdSchema]), (service, _page, [id]) => service.reveal(id)),
	open: call(type([transferIdSchema]), (service, _page, [id]) => service.open(id)),
	chooseDownloadDirectory: call(type([]), service => service.chooseDownloadDirectory()),
	takeTurn: call(type([transferIdSchema, "boolean"]), (service, page, [id, paused]) => service.takeTurn(page, id, paused)),
	releaseTurn: call(type([transferIdSchema]), (service, page, [id]) => {
		service.releaseTurn(page, id)
	}),
	pauseTurn: call(type([transferIdSchema, "boolean"]), (service, page, [id, paused]) => {
		service.pauseTurn(page, id, paused)
	})
}

// Every transfers request answers the app's own top-level document only, with arguments checked before the service
// sees them. Where downloads go only main's dialogs and the stored pref decide.
export function registerTransfersIpc(ipc: IpcMain, service: TransfersService, trusted: (senderUrl: string | undefined) => boolean): void {
	registerCalls(ipc, CALLS, transfersChannel, service, trusted)

	ipc.on(CHANNELS.transfersSubscribe, (event, on) => {
		if (trusted(event.senderFrame?.url) && typeof on === "boolean") {
			service.subscribe(pageOf(event.sender), on)
		}
	})
}
