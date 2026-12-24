import type { DriveItem } from "@/types"
import cache from "@/lib/cache"
import { normalParentUuidOf } from "@/lib/sdkUnwrap"
import {
	driveItemsQueryMoveFileInPhotos,
	driveItemsQueryUpdate,
	driveItemsQueryUpdateGlobal,
	driveItemsQueryUpdateRoot
} from "@/features/drive/queries/useDriveItems.query"

type FileItem = Extract<DriveItem, { type: "file" }>

// Restored items and new files that are favourites (re)join Favorites, which only a favourite toggle fills
// otherwise. One write for all of them. The row of an item that is no favourite stays: it became one since.
export function rejoinFavorites(items: readonly DriveItem[]): void {
	const favorites = items.filter(item => (item.type === "file" || item.type === "directory") && item.data.favorited)

	if (favorites.length === 0) {
		return
	}

	const uuids = new Set(favorites.map(item => item.data.uuid))

	driveItemsQueryUpdateRoot("favorites", prev => [...prev.filter(row => !uuids.has(row.data.uuid)), ...favorites])
}

// The row of an own item after a change of that item. A shared-out row, one per receiver, only takes the name: it
// carries the share, which the own item knows nothing of.
function changedRow(row: DriveItem, item: DriveItem): DriveItem {
	if (row.data.uuid !== item.data.uuid) {
		return row
	}

	if (row.type === item.type) {
		return item
	}

	if (item.type === "file" && (row.type === "sharedFile" || row.type === "sharedRootFile")) {
		const { meta, decryptedMeta, undecryptable } = item.data

		// Spread per type, which keeps each variant's own shape.
		return row.type === "sharedFile"
			? { ...row, data: { ...row.data, meta, decryptedMeta, undecryptable } }
			: { ...row, data: { ...row.data, meta, decryptedMeta, undecryptable } }
	}

	if (item.type === "directory" && (row.type === "sharedDirectory" || row.type === "sharedRootDirectory")) {
		const { meta, decryptedMeta, undecryptable } = item.data

		return row.type === "sharedDirectory"
			? { ...row, data: { ...row.data, inner: { ...row.data.inner, meta }, decryptedMeta, undecryptable } }
			: { ...row, data: { ...row.data, inner: { ...row.data.inner, meta }, decryptedMeta, undecryptable } }
	}

	return row
}

// A renamed, recoloured or favourited own item in every listing that holds it.
export function replaceChangedItem({ item, parentUuid }: { item: DriveItem; parentUuid: string }): void {
	driveItemsQueryUpdateGlobal({
		parentUuid,
		updater: prev => prev.map(row => changedRow(row, item))
	})

	// A patched shared-out row was cached under the uuid, which own screens read the item by.
	cache.cacheDriveItem(item)
}

// The restored version in place of the row it supersedes, whose favourite it keeps: the server gives the
// version the current file's flag, but the socket event carries the version's own.
function withoutSuperseded(prev: DriveItem[], previousUuid: string, item: FileItem): DriveItem[] {
	if (!prev.some(row => row.data.uuid === previousUuid)) {
		return prev
	}

	let listed = prev.some(row => row.data.uuid === item.data.uuid)
	const next: DriveItem[] = []

	for (const row of prev) {
		if (row.data.uuid !== previousUuid) {
			next.push(row)
		} else if (row.type === "file" && !listed) {
			listed = true

			next.push(
				row.data.favorited === item.data.favorited
					? item
					: {
							...item,
							data: {
								...item.data,
								favorited: row.data.favorited
							}
						}
			)
		}
	}

	return next
}

// A restored version is the file under a new uuid: it takes the superseded row's place in every listing. The
// shares and the public link end with the old uuid, so those rows go. Applies in any order with the socket
// event of the same restore. The caller upserts the file into its parent afterwards.
export function replaceSupersededVersion({
	previousUuid,
	item,
	parentUuid
}: {
	previousUuid: string
	item: DriveItem
	parentUuid: string
}): void {
	if (item.type !== "file" || previousUuid === item.data.uuid) {
		return
	}

	driveItemsQueryUpdateRoot("links", prev => prev.filter(row => row.data.uuid !== previousUuid))

	driveItemsQueryUpdateGlobal({
		parentUuid,
		updater: prev => withoutSuperseded(prev, previousUuid, item)
	})
}

// The virtual roots listing own items from anywhere in the drive, under rows that carry their parent.
const MOVED_ROOT_TYPES = ["favorites", "recents", "links"] as const

// A move leaves the item where it is in the virtual roots, under its new parent (replace-only and same-type: a
// shared-out row has no parent to change). Photos follows the camera-upload tree instead: a file leaves or joins it
// with its new directory (driveItemsQueryMoveFileInPhotos). The socket's payload carries no colour, so without a
// known one a directory's row keeps its own. A row already under the new parent stays, for the event of a move made
// here: a move changes nothing else.
export function replaceMovedItem({
	item,
	previousParentUuid,
	colorKnown = true
}: {
	item: DriveItem
	// Null when not known.
	previousParentUuid: string | null
	colorKnown?: boolean
}): void {
	const moved = (row: DriveItem): DriveItem => {
		if (row.data.uuid !== item.data.uuid || row.type !== item.type || normalParentUuidOf(row) === normalParentUuidOf(item)) {
			return row
		}

		if (colorKnown || item.type !== "directory" || row.type !== "directory") {
			return item
		}

		return {
			...item,
			data: {
				...item.data,
				color: row.data.color
			}
		}
	}
	const updater = (prev: DriveItem[]) => (prev.some(row => row.data.uuid === item.data.uuid) ? prev.map(moved) : prev)

	for (const type of MOVED_ROOT_TYPES) {
		driveItemsQueryUpdate({
			params: {
				path: {
					type,
					uuid: null
				}
			},
			updater
		})
	}

	if (item.type === "file") {
		driveItemsQueryMoveFileInPhotos({ item, previousParentUuid, updater })
	}
}
