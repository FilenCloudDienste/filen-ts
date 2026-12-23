import type { DriveItem } from "@/types"
import type { DrivePath } from "@/hooks/useDrivePath"
import { type OfflineParent, type OfflineUuidParent } from "@/features/offline/offlineHelpers"
import { isOwnItemView } from "@/features/drive/driveSelectors"
import { getRealDriveItemParent, normalParentUuidOf } from "@/lib/sdkUnwrap"

// The directory an item is made available offline under (storeItemOffline); null when it can't be. An own item whose
// directory is not cached yet names it by uuid, to be looked up on use: menus are built while their rows render, and a
// read that caches the directory later keeps an unchanged row, so nothing renders it again.
export function offlineParentOf({ item, drivePath }: { item: DriveItem; drivePath: DrivePath }): OfflineParent | OfflineUuidParent | null {
	const parent = getRealDriveItemParent({ item, drivePath })

	if (parent !== null || !isOwnItemView(drivePath)) {
		return parent
	}

	const uuid = normalParentUuidOf(item)

	return uuid === null ? null : { kind: "uuid", uuid }
}
