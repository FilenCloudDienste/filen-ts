import { type } from "arktype"
import { DESKTOP_OFFLINE_SEARCH_MAX, DESKTOP_OFFLINE_UUID_RE, type DesktopOfflineMarkItem, OFFLINE_QUERY_MAX } from "@filen/shared/desktop"
import {
	CHANNELS,
	type OfflineCall,
	offlineChannel,
	PAGE_ITEMS_MAX,
	PAGE_SDK_MAX_LENGTH,
	TRANSFER_ITEMS_MAX
} from "../../shared/channels.ts"
import { markItemSchema, markItemSdkLength, offlineSearchWithinSchema, sdkValuesFit } from "../../shared/nativeProtocol.ts"
import { type CheckedCall, checkedCalls, type IpcMain, pageOf, registerCalls } from "../pages.ts"
import type { OfflineService } from "./service.ts"

// What one call may carry: a mark PAGE_ITEMS_MAX items, SDK values of PAGE_SDK_MAX_LENGTH together (the service splits it
// for the host); the other calls TRANSFER_ITEMS_MAX uuids. An empty list is answered by the service without the host.

// The value alone, like the host's markItemsFit, so a passing check stays fast.
function markItemsFit(items: DesktopOfflineMarkItem[]): boolean {
	return sdkValuesFit(items, markItemSdkLength, PAGE_SDK_MAX_LENGTH)
}

const markItemsSchema = markItemSchema.array().atMostLength(PAGE_ITEMS_MAX).narrow(markItemsFit)

const uuidSchema = type(DESKTOP_OFFLINE_UUID_RE)

const uuidsSchema = uuidSchema.array().atMostLength(TRANSFER_ITEMS_MAX)

const querySchema = type.string.moreThanLength(0).atMostLength(OFFLINE_QUERY_MAX)

const limitSchema = type.number.divisibleBy(1).atLeast(1).atMost(DESKTOP_OFFLINE_SEARCH_MAX)

const call = checkedCalls<OfflineService>("offline")

const CALLS: Record<OfflineCall, CheckedCall<OfflineService>> = {
	mark: call(type([markItemsSchema]), (service, _page, [items]) => service.mark(items)),
	unmark: call(type([uuidsSchema]), (service, _page, [uuids]) => service.unmark(uuids)),
	items: call(type([]), service => service.items()),
	listDirectory: call(type([uuidSchema]), (service, _page, [uuid]) => service.listDirectory(uuid)),
	search: call(type([querySchema, limitSchema, offlineSearchWithinSchema.or("null")]), (service, _page, [query, limit, within]) =>
		service.search(query, limit, within)
	),
	syncNow: call(type([]), service => service.syncNow()),
	retry: call(type([uuidsSchema]), (service, _page, [uuids]) => service.retry(uuids)),
	removeAll: call(type([]), service => service.removeAll())
}

// Every offline request answers the app's own top-level document only, with arguments checked before the service sees
// them.
export function registerOfflineIpc(ipc: IpcMain, service: OfflineService, trusted: (senderUrl: string | undefined) => boolean): void {
	registerCalls(ipc, CALLS, offlineChannel, service, trusted)

	ipc.on(CHANNELS.offlineSubscribe, (event, on) => {
		if (trusted(event.senderFrame?.url) && typeof on === "boolean") {
			service.subscribe(pageOf(event.sender), on)
		}
	})
}
