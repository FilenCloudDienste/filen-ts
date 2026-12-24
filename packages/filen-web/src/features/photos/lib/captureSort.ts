import { compareNamesThenIds, driveItemName, estimateCaptureTimestamp } from "@filen/shared"
import type { DriveItem } from "@/features/drive/lib/item"

// Every item a photos listing ever holds is the "file" arm (isPhotoItem's own precondition — a
// directory or an undecryptable row never survives the predicate), so this module works against that
// narrower arm directly rather than DriveItem's full six-member union.
export type PhotoItem = Extract<DriveItem, { type: "file" }>

// See @filen/shared's estimateCaptureTimestamp for the floor/ceiling/min-of-candidates rationale.
export function captureTimestamp(item: PhotoItem): number {
	return estimateCaptureTimestamp(Number(item.data.timestamp), item.data.decryptedMeta?.created, item.data.decryptedMeta?.modified)
}

// Two photos with the same capture time (a burst, an import): natural name, then uuid.
function compareCaptureTies(a: PhotoItem, b: PhotoItem): number {
	return compareNamesThenIds(driveItemName(a), a.data.uuid, driveItemName(b), b.data.uuid)
}

// Descending by capture timestamp, ties broken by name then uuid (deterministic across refetches — the
// input's own order is raw query data, not stable). No parts-cache dance like drive's own sort.ts: a
// photos listing is a single flat capture-sorted pass, not a multi-mode, hot resort-on-every-click
// surface, and names are compared only on a tie.
export function sortPhotosByCaptureDesc(items: PhotoItem[]): PhotoItem[] {
	return items
		.map(item => ({ item, key: captureTimestamp(item) }))
		.sort((a, b) => (a.key !== b.key ? b.key - a.key : compareCaptureTies(a.item, b.item)))
		.map(({ item }) => item)
}

// `photos` (sorted as above) with `placed` where they sort, each instead of the row it already has: a new name alone
// moves a row among equal capture times.
export function placePhotos(photos: readonly PhotoItem[], placed: readonly PhotoItem[]): PhotoItem[] {
	const uuids = new Set(placed.map(photo => photo.data.uuid))

	return mergePhotosByCaptureDesc([photos.filter(photo => !uuids.has(photo.data.uuid)), sortPhotosByCaptureDesc([...placed])])
}

// Lists each sorted by sortPhotosByCaptureDesc, merged into that same order in one pass over a handful of heads. A
// photo listed twice (it sorts next to itself) is kept once.
export function mergePhotosByCaptureDesc(lists: readonly (readonly PhotoItem[])[]): PhotoItem[] {
	const positions = lists.map(() => 0)
	// Each list's head's capture time, computed once per head.
	const keys = lists.map(list => (list[0] === undefined ? 0 : captureTimestamp(list[0])))
	const out: PhotoItem[] = []

	for (;;) {
		let best = -1
		let bestItem: PhotoItem | undefined
		let bestKey = 0

		for (let index = 0; index < lists.length; index++) {
			const item = lists[index]?.[positions[index] ?? 0]
			const key = keys[index] ?? 0

			if (
				item !== undefined &&
				(bestItem === undefined || key > bestKey || (key === bestKey && compareCaptureTies(item, bestItem) < 0))
			) {
				best = index
				bestItem = item
				bestKey = key
			}
		}

		if (bestItem === undefined) {
			return out
		}

		const next = (positions[best] ?? 0) + 1
		const following = lists[best]?.[next]

		positions[best] = next
		keys[best] = following === undefined ? 0 : captureTimestamp(following)

		if (out.at(-1)?.data.uuid !== bestItem.data.uuid) {
			out.push(bestItem)
		}
	}
}
