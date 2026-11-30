import type { ReactNode, SyntheticEvent } from "react"
import { useTranslation } from "react-i18next"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { isHiddenName, isHiddenSearchPath } from "@filen/shared"
import type { DesktopOfflineEntry } from "@filen/shared/desktop"
import { useDebouncedValue } from "@/lib/useDebouncedValue"
import { LoadingState } from "@/components/loadingState"
import { PendingState } from "@/components/pendingState"
import type { DriveItem } from "@/features/drive/lib/item"
import { SETCONFIG_DEBOUNCE_MS } from "@/features/drive/lib/searchStatus.logic"
import { offlineDirectoryQueryOptions, offlineSearchQueryOptions } from "@/features/offline/queries/offline"
import { useOfflineEntryRows } from "@/features/offline/hooks/useOfflineEntryRows"
import type { OfflineListRow } from "@/features/offline/lib/offlineRows"
import { OfflineEntryList } from "@/features/offline/components/offlineEntryList"

// The "Also available offline" heading's height, which the merged list's rows start below.
const SECTION_HEADING_HEIGHT = 40

// Whether the listing's "hide hidden items" leaves an entry out: a dot name, or one below a dot-named directory of its
// marked item.
function hiddenEntry(entry: DesktopOfflineEntry): boolean {
	return isHiddenName(entry.name) || isHiddenSearchPath(entry.path)
}

function shownEntries(entries: readonly DesktopOfflineEntry[] | null | undefined, hideHidden: boolean) {
	return hideHidden && entries !== undefined && entries !== null ? entries.filter(entry => !hiddenEntry(entry)) : entries
}

// The entries below a stored directory, known from its children (`children`): the same marked item, a path under
// theirs. A directory with no children has nothing below it.
function entriesBelow(entries: readonly DesktopOfflineEntry[], children: readonly DesktopOfflineEntry[]): DesktopOfflineEntry[] {
	const child = children[0]

	if (child === undefined) {
		return []
	}

	// A child's path is the directory's, "/" and its name; a marked directory's own path is "".
	const path = child.path.length > child.name.length ? child.path.slice(0, child.path.length - child.name.length - 1) : ""

	return entries.filter(entry => entry.root === child.root && (path === "" ? entry.path !== "" : entry.path.startsWith(`${path}/`)))
}

// A Drive directory the listing has no rows for while offline, read from the offline store instead (the directory is
// inside a marked tree). Gone from the store meanwhile, it reads as any other directory unavailable offline.
export function OfflineDirectoryFallback({
	uuid,
	hideHidden,
	onOpenDirectory
}: {
	uuid: string
	hideHidden: boolean
	onOpenDirectory: (row: OfflineListRow) => void
}) {
	const { t } = useTranslation("drive")
	const directoryQuery = useQuery(offlineDirectoryQueryOptions(uuid))
	const rows = useOfflineEntryRows(shownEntries(directoryQuery.data, hideHidden))

	if (directoryQuery.isError || directoryQuery.data === null) {
		return (
			<PendingState
				fetchStatus="paused"
				size="lg"
			/>
		)
	}

	if (rows === null) {
		return <LoadingState size="lg" />
	}

	return (
		<OfflineEntryList
			rows={rows}
			emptyTitle={t("driveOfflineDirectoryEmpty")}
			onOpenDirectory={onOpenDirectory}
		/>
	)
}

// Presses inside the section are its own: the scroller around it neither marquees nor opens its background menu on them.
function stop(event: SyntheticEvent): void {
	event.stopPropagation()
}

// Offline search's second section: the store's entries whose name holds `query`, less the SDK's hits (`hits`); only
// those below the stored directory `within` when there is one (the searched directory inside a marked tree), else the
// whole store's. Merged below the hits, it scrolls in their container: `scrollElement` given (even while still null)
// means merged, starting `scrollMargin` below its top; without it, the section scrolls on its own. With no such entry it
// shows `fallback` (null when merged). `onOpenDirectory`: a directory hit is about to open (the search ends).
export function OfflineSearchHits({
	query,
	hits,
	within,
	hideHidden,
	onOpenDirectory,
	scrollElement,
	scrollMargin,
	fallback
}: {
	query: string
	hits: readonly DriveItem[]
	within: string | null
	hideHidden: boolean
	onOpenDirectory: () => void
	scrollElement?: HTMLElement | null
	scrollMargin?: number
	fallback: ReactNode
}) {
	const { t } = useTranslation("drive")
	const navigate = useNavigate()
	const settledQuery = useDebouncedValue(query.trim(), SETCONFIG_DEBOUNCE_MS)
	const searchQuery = useQuery({
		...offlineSearchQueryOptions(settledQuery),
		enabled: settledQuery.length > 0,
		placeholderData: keepPreviousData
	})
	// The searched directory's children: what tells which entries are below it (a local read, no request).
	const withinQuery = useQuery({ ...offlineDirectoryQueryOptions(within ?? ""), enabled: within !== null })
	let entries = searchQuery.data

	if (entries !== undefined && within !== null) {
		if (withinQuery.status === "pending") {
			entries = undefined
		} else if (withinQuery.data !== undefined && withinQuery.data !== null) {
			entries = entriesBelow(entries, withinQuery.data)
		}
		// Not held any more (or unreadable): the whole store's, as outside a marked tree.
	}

	const rows = useOfflineEntryRows(shownEntries(entries, hideHidden))
	const shown = new Set<string>()

	for (const hit of hits) {
		shown.add(hit.data.uuid)
	}

	const extra = rows === null ? [] : rows.filter(row => !shown.has(row.uuid))

	if (extra.length === 0) {
		return fallback
	}

	// The store browses its own directories: their path in Drive is not known here.
	function openDirectory(row: OfflineListRow): void {
		onOpenDirectory()
		void navigate({ to: "/offline/$uuid", params: { uuid: row.uuid }, search: { name: row.name } })
	}

	const merged = scrollElement !== undefined

	return (
		<section
			aria-label={t("driveOfflineSearchSection")}
			className={merged ? undefined : "flex min-h-0 flex-1 flex-col"}
			onPointerDown={stop}
			onContextMenu={stop}
		>
			<h2
				style={{ height: SECTION_HEADING_HEIGHT }}
				className="flex shrink-0 items-center border-t border-border/50 px-3 text-xs font-medium text-muted-foreground"
			>
				{t("driveOfflineSearchSection")}
			</h2>
			<OfflineEntryList
				rows={extra}
				emptyTitle=""
				onOpenDirectory={openDirectory}
				{...(merged ? { scrollElement, scrollMargin: (scrollMargin ?? 0) + SECTION_HEADING_HEIGHT } : {})}
			/>
		</section>
	)
}
