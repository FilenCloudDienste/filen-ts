import type { DirPublicLink, LinkedDirsAndFiles } from "@filen/sdk-rs"
import { unwrapDirMeta, unwrapFileMeta, unwrappedDirIntoDriveItem, unwrappedFileIntoDriveItem } from "@/lib/sdkUnwrap"
import { driveItemsQueryRefetchFailedLinkedListing } from "@/features/drive/queries/useDriveItems.query"
import type { DriveItem } from "@/types"
import cache from "@/lib/cache"

// The rows of a directory listed through a public link, cached with the link context its subdirectories list with.
export function cacheLinkedListing({ dirs, files, meta }: LinkedDirsAndFiles & { meta: DirPublicLink | null }): DriveItem[] {
	const items: DriveItem[] = []

	for (const dir of dirs) {
		const driveItem = unwrappedDirIntoDriveItem(unwrapDirMeta(dir.inner))

		items.push(driveItem)

		cache.cacheNewLinkedDir(dir, driveItem, meta)
		driveItemsQueryRefetchFailedLinkedListing(driveItem.data.uuid)
	}

	for (const file of files) {
		const driveItem = unwrappedFileIntoDriveItem(unwrapFileMeta(file))

		items.push(driveItem)

		cache.cacheDriveItemReference(driveItem)
	}

	return items
}
