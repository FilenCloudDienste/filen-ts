import auth from "@/lib/auth"
import { type FileVersion } from "@filen/sdk-rs"
import type { DriveItem } from "@/types"
import { unwrapParentUuid } from "@/lib/sdkUnwrap"
import { itemFromModified } from "@/features/drive/driveModified"
import {
	driveItemsQueryUpdateRoot,
	driveItemsQueryUpdateForNormalParent,
	driveItemsQueryGet,
	driveItemsQueryRemoveDirectoryFromPhotos,
	driveItemsQueryRestoreDirectoryToPhotos,
	driveItemsQueryRemoveDirectoryDescendantsFromRoots
} from "@/features/drive/queries/useDriveItems.query"
import socketCreateBatcher from "@/features/drive/socketCreateBatcher"
import { driveItemVersionsQueryInvalidate, driveItemVersionsQueryReadCurrent } from "@/features/drive/queries/useDriveItemVersions.query"
import { deselectFileVersion, dropFileVersion } from "@/features/drive/heldFileVersions"
import { rejoinFavorites, replaceSupersededVersion } from "@/features/drive/driveListingPatches"
import { markDirectorySizesStale } from "@/features/drive/queries/useDirectorySize.query"
import { upsertItem } from "@filen/shared"
import cache from "@/lib/cache"
import i18n from "@/lib/i18n"
import events from "@/lib/events"
import { forgetFoundTracks } from "@/features/audio/checkedTracks"

export async function deletePermanently({ item }: { item: DriveItem }) {
	if (item.type !== "directory" && item.type !== "file") {
		throw new Error("Invalid item type")
	}

	const { authedSdkClient } = await auth.getSdkClients()
	const unwrappedParentUuidPrevious = unwrapParentUuid(item.data.parent)

	if (item.type === "directory") {
		await authedSdkClient.deleteDirPermanently(item.data)
	} else {
		await authedSdkClient.deleteFilePermanently(item.data)
	}

	// A directory takes files with it that nothing names.
	forgetFoundTracks(item.type === "file" ? item.data.uuid : undefined)
	markDirectorySizesStale()

	// Always removed from the trash listing: trash items carry the `parent = Trash` sentinel, so
	// unwrappedParentUuidPrevious is always null for this function's only real callers.
	socketCreateBatcher.remove({
		uuid: item.data.uuid,
		parentUuid: unwrappedParentUuidPrevious,
		trash: "remove",
		forget: true
	})

	// Drop the item from an open preview showing it (permanently gone).
	events.emit("driveItemRemoved", {
		uuid: item.data.uuid
	})

	return item
}

export async function trash({ item }: { item: DriveItem }) {
	if (item.type !== "directory" && item.type !== "file") {
		throw new Error("Invalid item type")
	}

	const { authedSdkClient } = await auth.getSdkClients()
	const unwrappedParentUuidPrevious = unwrapParentUuid(item.data.parent)

	const modifiedItem = item.type === "directory" ? await authedSdkClient.trashDir(item.data) : await authedSdkClient.trashFile(item.data)

	// The item still exists, it just lives in the trash listing now.
	item = itemFromModified(modifiedItem)

	markDirectorySizesStale()

	// Recents is intentionally not re-added here: the removal takes the item out of every listing, and the
	// recents query refetches on mount (listRecents returns recent trashed items), so recents stays
	// server-authoritative.
	socketCreateBatcher.remove({
		uuid: item.data.uuid,
		parentUuid: unwrappedParentUuidPrevious,
		trash: item
	})

	if (item.type === "directory") {
		driveItemsQueryRemoveDirectoryFromPhotos({
			dirUuid: item.data.uuid
		})

		driveItemsQueryRemoveDirectoryDescendantsFromRoots(item.data.uuid)
	}

	// Drop the item from an open preview showing it (now lives in trash).
	events.emit("driveItemRemoved", {
		uuid: item.data.uuid
	})

	return item
}

export async function restore({ item }: { item: DriveItem }) {
	if (item.type !== "directory" && item.type !== "file") {
		throw new Error("Invalid item type")
	}

	// Capture before reassignment — for the search self-heal emit below (Effect D keys its
	// tombstone on the pre-restore uuid).
	const previousUuid = item.data.uuid

	const { authedSdkClient } = await auth.getSdkClients()
	const modifiedItem =
		item.type === "directory" ? await authedSdkClient.restoreDir(item.data) : await authedSdkClient.restoreFile(item.data)

	item = itemFromModified(modifiedItem)

	markDirectorySizesStale()
	// A queued removal of this item (its trash event) must not land after the insert below.
	socketCreateBatcher.flushNow()

	const unwrappedParentUuid = unwrapParentUuid(item.data.parent)

	if (unwrappedParentUuid) {
		driveItemsQueryUpdateForNormalParent({
			parentUuid: unwrappedParentUuid,
			updater: prev => upsertItem(prev, item)
		})

		if (item.type === "directory") {
			driveItemsQueryRestoreDirectoryToPhotos({
				dirUuid: item.data.uuid,
				parentUuid: unwrappedParentUuid
			})
		}
	}

	driveItemsQueryUpdateRoot("trash", prev => prev.filter(i => i.data.uuid !== item.data.uuid))
	rejoinFavorites([item])

	// Drop the item from an open preview showing it (restored out of trash).
	events.emit("driveItemRemoved", {
		uuid: item.data.uuid
	})

	// Un-suppress an active subtree cache-search: if this item was trashed while a /drive
	// search was open, Effect D tombstoned it; this clears that tombstone (keyed on the
	// pre-restore uuid + the restored uuid) so the next snapshot re-includes it. The gallery
	// + Effect D only REPLACE present rows on this event, so the just-emitted removal above
	// isn't undone (the item is absent → no-op there).
	events.emit("driveItemUpdated", {
		previousUuid,
		item
	})
}

export async function emptyTrash() {
	const { authedSdkClient } = await auth.getSdkClients()

	await authedSdkClient.emptyTrash()

	forgetFoundTracks()
	socketCreateBatcher.flushNow()

	// Forget every previously-trashed item so cache.uuidToAnyDriveItem doesn't
	// retain zombies. Read the trash listing before clearing it.
	const trashed = driveItemsQueryGet({
		path: {
			type: "trash",
			uuid: null
		}
	})

	if (trashed) {
		for (const item of trashed) {
			cache.forgetItem(item.data.uuid)
		}
	}

	markDirectorySizesStale()

	driveItemsQueryUpdateRoot("trash", () => [])
}

export async function restoreFileVersion({ item, version }: { item: DriveItem; version: FileVersion }) {
	if (item.type !== "file") {
		throw new Error("Invalid item type")
	}

	// A version restore is a content change, so the file's uuid rotates. Capture
	// the pre-restore uuid to re-point any open preview keyed by the old uuid.
	const previousUuid = item.data.uuid

	const { authedSdkClient } = await auth.getSdkClients()

	// Before the call, which can still fail once the restore has landed: a later delete of the selected
	// versions would then take the live file with it.
	deselectFileVersion(version.uuid)

	const modifiedFile = await authedSdkClient.restoreFileVersion(item.data, version).catch((e: unknown) => {
		driveItemVersionsQueryInvalidate({ uuid: previousUuid })

		throw e
	})

	item = itemFromModified(modifiedFile)
	markDirectorySizesStale()
	// A queued removal of the version (from when an edit archived it) must not land after the insert below.
	socketCreateBatcher.flushNow()

	const unwrappedParentUuid = unwrapParentUuid(item.data.parent)

	if (unwrappedParentUuid) {
		replaceSupersededVersion({
			previousUuid,
			item,
			parentUuid: unwrappedParentUuid
		})

		driveItemsQueryUpdateForNormalParent({
			parentUuid: unwrappedParentUuid,
			updater: prev => upsertItem(prev, item),
			sharedOut: false
		})
	}

	// Drop the now-promoted version from the versions list. Keyed on `previousUuid`, NOT
	// item.data.uuid: a version restore ROTATES the file's uuid (the SDK sets
	// file.uuid = version.uuid), so item.data.uuid is now the NEW uuid, while the
	// file-versions screen queries by the PRE-rotation uuid it was opened with (route
	// param, never re-set).
	// (deleteVersion below does NOT rotate the uuid, so its item.data.uuid key is correct.)
	dropFileVersion({
		fileUuid: previousUuid,
		versionUuid: version.uuid
	})

	// Re-point an open drive preview from the old uuid to the restored file, so it
	// shows the restored content (and edits/saves build on it, not stale bytes).
	events.emit("driveItemUpdated", {
		previousUuid,
		item
	})

	return item
}

export async function deleteVersion({ item, version }: { item: DriveItem; version: FileVersion }) {
	if (item.type !== "file") {
		throw new Error("Invalid item type")
	}

	// The server deletes whatever the uuid names, the live file included, and nothing brings it back. A version
	// restored elsewhere since it was picked is that file, and gone from the list.
	if (
		version.uuid === item.data.uuid ||
		!(await driveItemVersionsQueryReadCurrent({ uuid: item.data.uuid })).some(listed => listed.uuid === version.uuid)
	) {
		throw new Error(i18n.t("remote_change_title"))
	}

	const { authedSdkClient } = await auth.getSdkClients()

	await authedSdkClient.deleteFileVersion(version)

	forgetFoundTracks(version.uuid)

	// Purged from any active selection too, so the header count and a later bulk-delete can't reference
	// a UUID that no longer exists.
	dropFileVersion({
		fileUuid: item.data.uuid,
		versionUuid: version.uuid
	})
}
