import type * as Napi from "@filen/sdk-rs"
import type { TransferErrorSdk } from "../transferErrors.ts"

// The offline store's napi surface. Listings, the socket listener and the event ids run on the host's sync client;
// every download runs on its transfers client.
export const OFFLINE_LIST_METHODS = [
	"root",
	"getDirOptional",
	"getFileOptional",
	"getFileByStableUuidOptional",
	"listDir",
	"listSharedDir",
	"listInSharedRoot",
	"listDirRecursiveWithPaths",
	"addEventListener",
	"getLastEventIds"
] as const satisfies readonly (keyof Napi.JsClient)[]

export const OFFLINE_DOWNLOAD_METHODS = ["downloadFileToPath", "downloadDirRecursively"] as const satisfies readonly (keyof Napi.JsClient)[]

export type OfflineListClient = Pick<Napi.JsClient, (typeof OFFLINE_LIST_METHODS)[number]>

export type OfflineDownloadClient = Pick<Napi.JsClient, (typeof OFFLINE_DOWNLOAD_METHODS)[number]>

export interface OfflineSdk extends TransferErrorSdk, Pick<typeof Napi, "ManagedAbortController"> {}

function hasFunctions(value: object, names: readonly string[]): boolean {
	return names.every(name => typeof (value as Record<string, unknown>)[name] === "function")
}

// The addon and both clients as the offline store's surface, or null when the loaded addon predates it.
export function offlineBindings(
	addon: object,
	sync: object,
	transfers: object
): { sdk: OfflineSdk; sync: OfflineListClient; transfers: OfflineDownloadClient } | null {
	if (
		!hasFunctions(addon, ["ManagedAbortController"]) ||
		!hasFunctions(sync, OFFLINE_LIST_METHODS) ||
		!hasFunctions(transfers, OFFLINE_DOWNLOAD_METHODS)
	) {
		return null
	}

	return { sdk: addon as OfflineSdk, sync: sync as OfflineListClient, transfers: transfers as OfflineDownloadClient }
}
