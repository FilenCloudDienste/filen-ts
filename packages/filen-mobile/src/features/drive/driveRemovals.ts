import type { DriveItem } from "@/types"
import cache from "@/lib/cache"
import { driveItemsQueryUpdateGlobal, driveItemsQueryUpdateRoot } from "@/features/drive/queries/useDriveItems.query"

// An item that left its listings: trashed, archived or deleted for good.
export type DriveRemoval = {
	uuid: string
	// The directory it was in. Without one only the trash can hold it.
	parentUuid?: string | null
	// The row the trash gets for it, or "remove" to drop the one it has.
	trash?: DriveItem | "remove"
	// It no longer exists: the session caches forget it.
	forget?: boolean
}

// Applies removals in one write per listing, with the outcome they have one after the other.
export function applyDriveRemovals(removals: readonly DriveRemoval[]): void {
	const removed = new Set<string>()
	const parentUuids = new Set<string>()
	const leftTrash = new Set<string>()
	const trashed = new Map<string, DriveItem>()

	for (const { uuid, parentUuid, trash } of removals) {
		if (parentUuid) {
			removed.add(uuid)
			parentUuids.add(parentUuid)
		}

		if (parentUuid || trash) {
			// Leaves the trash too, or moves to its end.
			trashed.delete(uuid)
		}

		if (trash === "remove") {
			leftTrash.add(uuid)
		} else if (trash) {
			trashed.set(uuid, trash)
		}
	}

	for (const parentUuid of parentUuids) {
		driveItemsQueryUpdateGlobal({
			parentUuid,
			updater: prev => prev.filter(i => !removed.has(i.data.uuid))
		})
	}

	if (leftTrash.size > 0 || trashed.size > 0) {
		driveItemsQueryUpdateRoot("trash", prev => [
			...prev.filter(i => !leftTrash.has(i.data.uuid) && !trashed.has(i.data.uuid)),
			...trashed.values()
		])
	}

	// Last: a listing write caches any row it keeps that the caches lack, this one until it left.
	for (const { uuid, forget } of removals) {
		if (forget) {
			cache.forgetItem(uuid)
		}
	}
}
