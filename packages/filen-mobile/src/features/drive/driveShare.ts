import auth from "@/lib/auth"
import { SharedRootItem, type Contact } from "@filen/sdk-rs"
import type { DriveItem } from "@/types"
import {
	driveItemsQueryGet,
	driveItemsQueryUpdate,
	driveItemsQueryUpdateRoot
} from "@/features/drive/queries/useDriveItems.query"
import { getSharerIdentity } from "@/features/drive/driveSharer"
import { unwrapDirMeta, unwrapFileMeta, unwrappedDirIntoDriveItem, unwrappedFileIntoDriveItem } from "@/lib/sdkUnwrap"
import cache from "@/lib/cache"

/**
 * Share a single owned file or directory with another Filen user. Dispatches
 * to the right SDK call based on the item type. Re-encrypts directory
 * contents under the recipient's public key (the SDK handles the heavy
 * lifting; mobile shows no progress, so both callbacks are undefined). Throws on
 * error so callers can wrap in `run()` / `runBulk` for UI feedback.
 */
export async function shareWithFilenUser({ item, contact }: { item: DriveItem; contact: Contact }) {
	if (item.type !== "directory" && item.type !== "file") {
		throw new Error("Invalid item type for share")
	}

	const { authedSdkClient } = await auth.getSdkClients()

	if (item.type === "directory") {
		await authedSdkClient.shareDir(item.data, contact, undefined, undefined)

		return
	}

	await authedSdkClient.shareFile(item.data, contact)
}

export async function removeShare({ item, parentUuid }: { item: DriveItem; parentUuid?: string }) {
	if (item.type !== "sharedRootDirectory" && item.type !== "sharedFile" && item.type !== "sharedRootFile") {
		throw new Error("Invalid item type")
	}

	const { authedSdkClient } = await auth.getSdkClients()

	await authedSdkClient.removeSharedItem(
		item.type === "sharedRootDirectory" ? new SharedRootItem.Dir(item.data) : new SharedRootItem.File(item.data)
	)

	const withoutItem = (prev: DriveItem[]) => prev.filter(i => i.data.uuid !== item.data.uuid)

	if (parentUuid) {
		for (const type of ["sharedOut", "sharedIn"] as const) {
			driveItemsQueryUpdate({
				params: {
					path: {
						type,
						uuid: parentUuid
					}
				},
				updater: withoutItem
			})
		}
	}

	// The shared-out root lists an item once per receiver, and only this row's receiver lost access.
	const receiver = getSharerIdentity(item)?.userId

	driveItemsQueryUpdateRoot("sharedOut", prev =>
		prev.filter(i => i.data.uuid !== item.data.uuid || getSharerIdentity(i)?.userId !== receiver)
	)
	driveItemsQueryUpdateRoot("sharedIn", withoutItem)

	forgetShare(item.data.uuid)
}

// Drops what the caches hold of an ended share. An item the user shared out is their own: its normal views
// stay, or the next remote change of it would find no parent and reach no listing.
function forgetShare(uuid: string): void {
	const stillShared = driveItemsQueryGet({
		path: {
			type: "sharedOut",
			uuid: null
		}
	})?.find(row => row.data.uuid === uuid)

	// Cached again, as the cached context can be the one of the receiver who just lost access.
	if (stillShared) {
		cache.cacheDriveItem(stillShared)

		return
	}

	const file = cache.fileUuidToNormalFile.get(uuid)
	const dir = cache.getNormalDir(uuid)

	if (file) {
		cache.cacheNewFile(file, unwrappedFileIntoDriveItem(unwrapFileMeta(file)))
	} else if (dir) {
		cache.directoryUuidToAnySharedDirWithContext.delete(uuid)
		cache.cacheNewNormalDir(dir, unwrappedDirIntoDriveItem(unwrapDirMeta(dir)))
	} else {
		cache.forgetItem(uuid)
	}
}
