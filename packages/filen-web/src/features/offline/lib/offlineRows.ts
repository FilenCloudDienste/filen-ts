import type {
	DesktopOfflineEntry,
	DesktopOfflineItem,
	DesktopOfflineItemState,
	DesktopOfflineScope,
	DesktopTransferError,
	DesktopTransferKind
} from "@filen/shared/desktop"

// One row of the Offline section's columns: a marked item (offlineRowsOfItems) or a stored entry (offlineRowsOfEntries).
// stored: a file's copy is on disk (always true for directories). root: a marked item, which can be removed or retried.
// scope: whether its edits sync back (own) or not (shared); null when unknown. stableUuid: DesktopOfflineItem.stableUuid
// or DesktopOfflineEntry.stableUuid, null for directories and shared-in files; a store-only own file opens writable
// through open-in-app with it. state, error, files, storedFiles: a marked item's own, null for entries.
export interface OfflineListRow {
	uuid: string
	kind: DesktopTransferKind
	name: string
	size: number
	lastModified: number | null
	stored: boolean
	root: boolean
	scope: DesktopOfflineScope | null
	parentUuid: string | null
	stableUuid: string | null
	state: DesktopOfflineItemState | null
	error: DesktopTransferError | null
	files: number | null
	storedFiles: number | null
}

const NAME_ORDER = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })

// Directories first, then by name as people read numbers.
function sortRows(rows: OfflineListRow[]): OfflineListRow[] {
	return rows.sort((a, b) => (a.kind === b.kind ? NAME_ORDER.compare(a.name, b.name) : a.kind === "directory" ? -1 : 1))
}

export function offlineRowsOfItems(items: readonly DesktopOfflineItem[]): OfflineListRow[] {
	return sortRows(
		items.map(item => ({
			uuid: item.uuid,
			kind: item.kind,
			name: item.name,
			size: item.size,
			lastModified: null,
			stored: item.kind === "directory" || item.storedFiles > 0,
			root: true,
			scope: item.scope,
			parentUuid: item.parentUuid,
			stableUuid: item.stableUuid,
			state: item.state,
			error: item.error,
			files: item.files,
			storedFiles: item.storedFiles
		}))
	)
}

// roots: the marked items' uuids; scopes: item uuid → scope (from offlineItemsQueryOptions), so a row knows whether it
// can sync back.
export function offlineRowsOfEntries(
	entries: readonly DesktopOfflineEntry[],
	roots: ReadonlySet<string>,
	scopes: ReadonlyMap<string, DesktopOfflineScope>
): OfflineListRow[] {
	return sortRows(
		entries.map(entry => ({
			uuid: entry.uuid,
			kind: entry.kind,
			name: entry.name,
			size: entry.size,
			lastModified: entry.lastModified,
			stored: entry.stored,
			root: roots.has(entry.uuid),
			scope: scopes.get(entry.root) ?? null,
			parentUuid: entry.parentUuid,
			stableUuid: entry.stableUuid,
			state: null,
			error: null,
			files: null,
			storedFiles: null
		}))
	)
}
