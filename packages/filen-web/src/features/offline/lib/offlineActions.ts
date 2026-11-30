import { toast } from "sonner"
import { markItemVariantValid, type DesktopOfflineMarkItem, type DesktopSdkRef } from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { refuseOffline } from "@/lib/refuseOffline"
import { queryClient } from "@/queries/client"
import { asDirectoryOrFile, isLinkedEmbedItem, toAnyDirWithContext, type DriveItem } from "@/features/drive/lib/item"
import { DRIVE_LISTING_KEY_PREFIX } from "@/features/drive/queries/drive"
import { downloadItemOf, refOf } from "@/features/transfers/lib/nativeTransfers.logic"
import { toastNativeFailure } from "@/features/transfers/lib/nativeHost"
import { offlineMarks, type OfflineMarks } from "@/features/offline/lib/offlineStore"

// root: the item is marked itself; inside: it lies in a marked directory's tree, which keeps it; free: neither.
export type OfflineMarkState = "root" | "inside" | "free"

export function offlineMarkState(item: DriveItem, marks: OfflineMarks): OfflineMarkState {
	if (marks.roots.has(item.data.uuid)) {
		return "root"
	}

	return marks.directories.has(asDirectoryOrFile(item).data.parent) ? "inside" : "free"
}

// The share context of the shared-with-me directory `uuid`, as the listing the user browsed through holds it: a cache
// read, never a fetch. null when no cached Shared with me listing holds it, or a nested one without its role.
function sharedParentRef(uuid: string): DesktopSdkRef | null {
	for (const [, rows] of queryClient.getQueriesData<DriveItem[]>({ queryKey: [...DRIVE_LISTING_KEY_PREFIX, { variant: "sharedIn" }] })) {
		const parent = rows?.find(row => row.data.uuid === uuid)

		if (parent?.type === "sharedRootDirectory") {
			return refOf("AnyDirWithContext.Shared.Root", toAnyDirWithContext(parent))
		}

		if (parent?.type === "sharedDirectory" && parent.data.sharingRole !== undefined) {
			return refOf("AnyDirWithContext.Shared.Dir", toAnyDirWithContext(parent))
		}
	}

	return null
}

// The item as the desktop app's offline store marks it; null for what it never takes: an undecryptable item, a linked
// embed, a nested shared directory without its role, or a file in a shared directory whose listing is not cached.
export function offlineMarkItemOf(item: DriveItem): DesktopOfflineMarkItem | null {
	if (item.data.undecryptable || isLinkedEmbedItem(item) || (item.type === "sharedDirectory" && item.data.sharingRole === undefined)) {
		return null
	}

	const parent = item.type === "sharedFile" ? sharedParentRef(item.data.parent) : null

	if (item.type === "sharedFile" && parent === null) {
		return null
	}

	const mark: DesktopOfflineMarkItem = { uuid: item.data.uuid, ...downloadItemOf(item), parent }

	return markItemVariantValid(mark) ? mark : null
}

// Marks the free items of `items` (never a marked one or one inside a marked tree). Needs the network.
export async function markOffline(items: readonly DriveItem[]): Promise<void> {
	const offline = desktopBridge()?.offline
	const marks = offlineMarks()

	if (offline === undefined || marks === undefined || refuseOffline()) {
		return
	}

	const marked = items.flatMap(item => (offlineMarkState(item, marks) === "free" ? (offlineMarkItemOf(item) ?? []) : []))

	if (marked.length === 0) {
		return
	}

	let result: Awaited<ReturnType<typeof offline.mark>>

	try {
		result = await offline.mark(marked)
	} catch (e) {
		toast.error(errorLabel(e))

		return
	}

	if (!result.ok) {
		toastNativeFailure(result.error)
	}
}

// The menus' two entries on the items they were offered for: Make available offline marks the free ones, Remove offline
// copy unmarks the marked ones.
export function runOfflineAction(id: "makeOffline" | "removeOffline", items: readonly DriveItem[]): void {
	if (id === "makeOffline") {
		void markOffline(items)

		return
	}

	const marks = offlineMarks()

	if (marks !== undefined) {
		void unmarkOffline(items.flatMap(item => (marks.roots.has(item.data.uuid) ? [item.data.uuid] : [])))
	}
}

// Removes the marked items `uuids` and their copies. Local only, so it runs offline too.
export async function unmarkOffline(uuids: readonly string[]): Promise<void> {
	const offline = desktopBridge()?.offline

	if (offline === undefined || uuids.length === 0) {
		return
	}

	let result: Awaited<ReturnType<typeof offline.unmark>>

	try {
		result = await offline.unmark([...uuids])
	} catch (e) {
		toast.error(errorLabel(e))

		return
	}

	if (!result.ok) {
		toastNativeFailure(result.error)
	}
}
