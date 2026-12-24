import { useQuery } from "@tanstack/react-query"
import type { DesktopOfflineItem } from "@filen/shared/desktop"
import { isDirectoryItem, type DriveItem } from "@/features/drive/lib/item"
import { isDesktopApp } from "@/lib/desktop"
import { useOfflineHas } from "@/features/offline/lib/offlineStore"
import { offlineItemsQueryOptions } from "@/features/offline/queries/offline"

// One set per items result, shared by every row's select.
const readyByItems = new WeakMap<readonly DesktopOfflineItem[], ReadonlySet<string>>()

function readyUuidsOf(items: readonly DesktopOfflineItem[]): ReadonlySet<string> {
	let ready = readyByItems.get(items)

	if (ready === undefined) {
		ready = new Set(items.flatMap(item => (item.state === "ready" ? [item.uuid] : [])))
		readyByItems.set(items, ready)
	}

	return ready
}

// A file counts once its copy is stored. Always false in a browser.
export function useIsFileAvailableOffline(uuid: string): boolean {
	const stored = useOfflineHas("files", uuid)

	return isDesktopApp() && stored
}

// A directory counts only as a marked root whose download finished: one inside
// a marked tree is listed before its files are stored, so it carries no badge (its stored files carry theirs).
// Always false in a browser.
export function useIsAvailableOffline(item: DriveItem): boolean {
	const uuid = item.data.uuid
	const directory = isDirectoryItem(item)
	const desktop = isDesktopApp()
	const stored = useIsFileAvailableOffline(uuid)
	const root = useOfflineHas("roots", uuid)
	const readQuery = desktop && directory && root
	const { data: ready = false } = useQuery({
		...offlineItemsQueryOptions(),
		enabled: readQuery,
		select: items => readyUuidsOf(items).has(uuid)
	})

	if (!desktop) {
		return false
	}

	return directory ? root && ready : stored
}
