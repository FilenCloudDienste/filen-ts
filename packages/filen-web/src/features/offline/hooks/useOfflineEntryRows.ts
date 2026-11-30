import { useQuery } from "@tanstack/react-query"
import type { DesktopOfflineEntry, DesktopOfflineItem, DesktopOfflineScope } from "@filen/shared/desktop"
import { useOfflineMarks } from "@/features/offline/lib/offlineStore"
import { offlineItemsQueryOptions } from "@/features/offline/queries/offline"
import { offlineRowsOfEntries, type OfflineListRow } from "@/features/offline/lib/offlineRows"

const NO_ROOTS: ReadonlySet<string> = new Set()
const NO_ITEMS: readonly DesktopOfflineItem[] = []

// Stored entries as rows, each knowing whether it syncs back (its marked item's scope). null until both the entries and
// the marked items were read; without the items (a failed read), no row is known to sync back.
export function useOfflineEntryRows(entries: readonly DesktopOfflineEntry[] | null | undefined): OfflineListRow[] | null {
	const roots = useOfflineMarks()?.roots ?? NO_ROOTS
	const itemsQuery = useQuery(offlineItemsQueryOptions())

	if (entries === undefined || entries === null || itemsQuery.status === "pending") {
		return null
	}

	const scopes = new Map<string, DesktopOfflineScope>()

	for (const item of itemsQuery.data ?? NO_ITEMS) {
		scopes.set(item.uuid, item.scope)
	}

	return offlineRowsOfEntries(entries, roots, scopes)
}
