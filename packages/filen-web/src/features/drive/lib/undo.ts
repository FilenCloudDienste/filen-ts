import { currentRootUuid, moveItems, renameItems, restoreItems } from "@/features/drive/lib/actions"
import { DRIVE_MOVE_BACK, DRIVE_RESTORE, driveActivity } from "@/features/drive/lib/activity"
import { isSharedRootDriveItem, withName, type DriveItem } from "@/features/drive/lib/item"
import type { ResolvedMove } from "@/features/drive/lib/moveConflicts"
import { runBulkActivity } from "@/lib/activity/activity"
import type { BulkOutcome, BulkProgress } from "@/lib/actions/bulk"

// The Undo of a drive action's result toast, built from the items as the action was handed them. A move's also
// needs what its conflict step did: the names it gave and the files it replaced.

// A trash's way back: every trashed item restored into the directory it left.
export function undoTrash(trashed: DriveItem[]): (() => void) | null {
	if (trashed.length === 0) {
		return null
	}

	return () => {
		void runBulkActivity(driveActivity(trashed, DRIVE_RESTORE, restoreItems))
	}
}

// Moves each item back into the parent it had before the move, one moveItems run per parent, in parallel. An item the
// move renamed (`renames`, by uuid) goes back under that name, which the server and its shares hold, and takes its
// original one only there: the directory it leaves still holds that name. An item whose rename back fails fails, and a
// run over it again moves nothing (it is where it is sent) before it renames.
export async function moveItemsBack(
	items: DriveItem[],
	onSettled?: BulkProgress,
	renames?: ReadonlyMap<string, string>
): Promise<BulkOutcome<DriveItem>> {
	const byParent = new Map<string, DriveItem[]>()
	// The renamed ones as they now are, and the names they had.
	const originals = new Map<DriveItem, DriveItem>()
	const originalNames = new Map<string, string>()

	for (const item of items) {
		const newName = renames?.get(item.data.uuid)
		const originalName = item.data.decryptedMeta?.name
		let current = item

		if (newName !== undefined && originalName !== undefined) {
			current = withName(item, newName)
			originals.set(current, item)
			originalNames.set(item.data.uuid, originalName)
		}

		const group = byParent.get(item.data.parent)

		if (group === undefined) {
			byParent.set(item.data.parent, [current])
		} else {
			group.push(current)
		}
	}

	let settled = 0
	const outcomes = await Promise.all(
		Array.from(byParent, ([parent, group]) =>
			moveItems(group, parent, () => {
				settled += 1
				onSettled?.(settled, items.length)
			})
		)
	)

	const moved = outcomes.flatMap(outcome => outcome.succeeded)
	const failed = outcomes.flatMap(outcome => outcome.failed)

	if (originals.size === 0) {
		return { succeeded: moved, failed }
	}

	const renamed = await renameItems(
		moved.filter(item => originals.has(item)),
		originalNames
	)
	const original = (item: DriveItem): DriveItem => originals.get(item) ?? item

	return {
		succeeded: [...moved.filter(item => !originals.has(item)), ...renamed.succeeded.map(original)],
		failed: [...failed, ...renamed.failed].map(({ item, error }) => ({ item: original(item), error }))
	}
}

// A move's way back, for the items that changed directory (one already in the destination stayed where it was). A null
// destination is the drive root. None for the whole run when an item replaced a file, which is now a version of the moved
// one and no move brings back, or came from the Shared by me root, whose rows don't say where they are.
export function undoMove(
	moved: DriveItem[],
	destinationUuid: string | null,
	resolved?: Pick<ResolvedMove, "renames" | "replaced">
): (() => void) | null {
	if (moved.some(item => resolved?.replaced?.has(item.data.uuid) === true || isSharedRootDriveItem(item))) {
		return null
	}

	const destination = destinationUuid ?? currentRootUuid()
	const changed = moved.filter(item => item.data.parent !== destination)

	if (changed.length === 0) {
		return null
	}

	return () => {
		void runBulkActivity(
			driveActivity(changed, DRIVE_MOVE_BACK, (items, onSettled) => moveItemsBack(items, onSettled, resolved?.renames))
		)
	}
}
