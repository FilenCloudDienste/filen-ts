import { toast } from "sonner"
import { driveItemName } from "@filen/shared"
import {
	markItemVariantValid,
	type DesktopOffline,
	type DesktopOfflineMarkItem,
	type DesktopOfflineResult,
	type DesktopSdkRef
} from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { refuseOffline } from "@/lib/refuseOffline"
import { sdkApi } from "@/lib/sdk/client"
import { queryClient } from "@/queries/client"
import {
	asDirectoryOrFile,
	isLinkedEmbedItem,
	isSharedRootDriveItem,
	narrowItem,
	toAnyDirWithContext,
	type DriveItem,
	type SharedRootDriveItem
} from "@/features/drive/lib/item"
import { type DriveVariant } from "@/features/drive/lib/preferences"
import { DRIVE_LISTING_KEY_PREFIX } from "@/features/drive/queries/drive"
import { downloadItemOf, refOf, sdkDirOf, sdkFileOf } from "@/features/transfers/lib/nativeTransfers.logic"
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

type SharedDirectoryRow = Extract<DriveItem, { type: "sharedDirectory" | "sharedRootDirectory" }>

// One menu build's or one mark's reads of the cached listings: each index is built on first use by one pass over the
// cache, however many items ask. Cache reads only, never a fetch.
export interface OfflineMarkLookup {
	// The share context of the shared-with-me directory `uuid`, as the listing the user browsed through holds it; null
	// when no cached Shared with me listing holds it, or a nested one without its role.
	sharedParent(uuid: string): DesktopSdkRef | null
	// The user's own row of `uuid` (a directory or file arm), as any cached listing holds it.
	ownRow(uuid: string): DriveItem | undefined
}

function cachedRows(variant?: DriveVariant): (readonly DriveItem[])[] {
	return queryClient
		.getQueriesData<DriveItem[]>({
			queryKey: variant === undefined ? DRIVE_LISTING_KEY_PREFIX : [...DRIVE_LISTING_KEY_PREFIX, { variant }]
		})
		.flatMap(([, rows]) => (rows === undefined ? [] : [rows]))
}

export function offlineMarkLookup(): OfflineMarkLookup {
	let sharedDirs: Map<string, SharedDirectoryRow> | undefined
	let own: Map<string, DriveItem> | undefined
	// Serialized once per parent, when first asked for.
	const refs = new Map<string, DesktopSdkRef>()

	return {
		sharedParent(uuid) {
			if (sharedDirs === undefined) {
				sharedDirs = new Map()

				for (const rows of cachedRows("sharedIn")) {
					for (const row of rows) {
						if (row.type === "sharedRootDirectory" || (row.type === "sharedDirectory" && row.data.sharingRole !== undefined)) {
							sharedDirs.set(row.data.uuid, row)
						}
					}
				}
			}

			const held = refs.get(uuid)

			if (held !== undefined) {
				return held
			}

			const parent = sharedDirs.get(uuid)

			if (parent === undefined) {
				return null
			}

			const ref = refOf(
				parent.type === "sharedRootDirectory" ? "AnyDirWithContext.Shared.Root" : "AnyDirWithContext.Shared.Dir",
				toAnyDirWithContext(parent)
			)

			refs.set(uuid, ref)

			return ref
		},
		ownRow(uuid) {
			if (own === undefined) {
				own = new Map()

				for (const rows of cachedRows()) {
					for (const row of rows) {
						if (row.type === "directory" || row.type === "file") {
							own.set(row.data.uuid, row)
						}
					}
				}
			}

			return own.get(uuid)
		}
	}
}

function validMark(mark: DesktopOfflineMarkItem): DesktopOfflineMarkItem | null {
	return markItemVariantValid(mark) ? mark : null
}

// A Shared by me root, whose row holds neither its own Dir/File nor its real parent: the user's own item behind it.
function isOwnShareRoot(item: DriveItem, variant: DriveVariant): item is SharedRootDriveItem {
	return variant === "sharedOut" && isSharedRootDriveItem(item)
}

// The item as the desktop app's offline store marks it; null for what it never takes: an undecryptable item, a linked
// embed, a nested shared directory without its role, a file in a shared-with-me directory whose listing is not cached,
// or a Shared by me root whose own row no listing holds (markOffline resolves that one). Shared by me holds the user's
// own items, marked as their own.
export function offlineMarkItemOf(
	item: DriveItem,
	variant: DriveVariant,
	lookup: OfflineMarkLookup = offlineMarkLookup()
): DesktopOfflineMarkItem | null {
	if (item.data.undecryptable || isLinkedEmbedItem(item)) {
		return null
	}

	const uuid = item.data.uuid

	if (variant === "sharedOut") {
		switch (item.type) {
			case "sharedRootDirectory":
			case "sharedRootFile": {
				const own = lookup.ownRow(uuid)

				return own === undefined ? null : offlineMarkItemOf(own, "drive", lookup)
			}
			case "sharedDirectory":
				return validMark({
					uuid,
					kind: "directory",
					ref: refOf("AnyDirWithContext.Normal.Dir", sdkDirOf(item.data)),
					name: driveItemName(item),
					size: Number(item.data.size),
					parent: null
				})
			case "sharedFile":
				return validMark({
					uuid,
					kind: "file",
					ref: refOf("AnyFile.File", sdkFileOf(item.data)),
					name: driveItemName(item),
					size: Number(item.data.size),
					parent: null
				})
			default:
				break
		}
	}

	if (item.type === "sharedDirectory" && item.data.sharingRole === undefined) {
		return null
	}

	const parent = item.type === "sharedFile" ? lookup.sharedParent(item.data.parent) : null

	if (item.type === "sharedFile" && parent === null) {
		return null
	}

	return validMark({ uuid, ...downloadItemOf(item), parent })
}

// Whether the menus offer Make available offline for `item`: it is free and the store takes it. The Set checks run
// first; a Shared by me root no listing holds the own row of is offered on its type alone and resolved on the click.
export function offersOfflineMark(item: DriveItem, variant: DriveVariant, marks: OfflineMarks, lookup: OfflineMarkLookup): boolean {
	const own = isOwnShareRoot(item, variant) ? lookup.ownRow(item.data.uuid) : undefined

	if (offlineMarkState(own ?? item, marks) !== "free") {
		return false
	}

	if (isOwnShareRoot(item, variant) && own === undefined) {
		return !item.data.undecryptable
	}

	return offlineMarkItemOf(item, variant, lookup) !== null
}

// A Shared by me root's own Dir/File, by one request: Mark runs only online.
async function fetchOwnRow(item: SharedRootDriveItem): Promise<DriveItem | undefined> {
	const raw = item.type === "sharedRootDirectory" ? await sdkApi.getDirectory(item.data.uuid) : await sdkApi.getFile(item.data.uuid)

	return raw === undefined ? undefined : narrowItem(raw)
}

// Marks the free items of `items` (never a marked one or one inside a marked tree). Needs the network.
export async function markOffline(items: readonly DriveItem[], variant: DriveVariant): Promise<void> {
	const offline = desktopBridge()?.offline
	const marks = offlineMarks()

	if (offline === undefined || marks === undefined || refuseOffline()) {
		return
	}

	const lookup = offlineMarkLookup()
	const marked: DesktopOfflineMarkItem[] = []

	try {
		for (const item of items) {
			// A Shared by me root is marked as the own item behind it, which decides whether it is free.
			const own = isOwnShareRoot(item, variant) ? (lookup.ownRow(item.data.uuid) ?? (await fetchOwnRow(item))) : undefined

			if (isOwnShareRoot(item, variant) && own === undefined) {
				continue
			}

			const subject = own ?? item
			const mark =
				offlineMarkState(subject, marks) === "free"
					? offlineMarkItemOf(subject, own === undefined ? variant : "drive", lookup)
					: null

			if (mark !== null) {
				marked.push(mark)
			}
		}
	} catch (e) {
		toast.error(errorLabel(e))

		return
	}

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

// The menus' two entries on the items they were offered for on `variant`: Make available offline marks the free ones,
// Remove offline copy unmarks the marked ones.
export function runOfflineAction(id: "makeOffline" | "removeOffline", items: readonly DriveItem[], variant: DriveVariant): void {
	if (id === "makeOffline") {
		void markOffline(items, variant)

		return
	}

	const marks = offlineMarks()

	if (marks !== undefined) {
		void unmarkOffline(items.flatMap(item => (marks.roots.has(item.data.uuid) ? [item.data.uuid] : [])))
	}
}

// Removes the marked items `uuids` and their copies. Local only, so it runs offline too.
export async function unmarkOffline(uuids: readonly string[]): Promise<void> {
	if (uuids.length > 0) {
		await runStoreCall(offline => offline.unmark([...uuids]), false)
	}
}

// Removes every marked item and its copy (Settings' Remove all). Local only, so it runs offline too.
export async function removeAllOffline(): Promise<void> {
	await runStoreCall(offline => offline.removeAll(), false)
}

// Re-checks the marked items `uuids` (the Offline section's Retry). Needs the network.
export async function retryOffline(uuids: readonly string[]): Promise<void> {
	if (uuids.length > 0) {
		await runStoreCall(offline => offline.retry([...uuids]), true)
	}
}

// Re-checks every marked item (the Offline section's Sync now). Needs the network.
export async function syncOfflineNow(): Promise<void> {
	await runStoreCall(offline => offline.syncNow(), true)
}

// One store call, its failure toasted. `network`: refused while offline.
async function runStoreCall(call: (offline: DesktopOffline) => Promise<DesktopOfflineResult<null>>, network: boolean): Promise<void> {
	const offline = desktopBridge()?.offline

	if (offline === undefined || (network && refuseOffline())) {
		return
	}

	let result: DesktopOfflineResult<null>

	try {
		result = await call(offline)
	} catch (e) {
		toast.error(errorLabel(e))

		return
	}

	if (!result.ok) {
		toastNativeFailure(result.error)
	}
}
