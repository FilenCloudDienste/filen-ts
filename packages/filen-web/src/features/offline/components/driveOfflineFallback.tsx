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
import { pathBelow, storedDirectoryPath, type OfflineListRow } from "@/features/offline/lib/offlineRows"
import { OfflineEntryList } from "@/features/offline/components/offlineEntryList"

// The "Also available offline" heading's height, which the merged list's rows start below.
const SECTION_HEADING_HEIGHT = 40

// The entries below the stored directory at `path` of the marked item `root`, the directory itself left out.
function entriesBelow(entries: readonly DesktopOfflineEntry[], root: string, path: string): DesktopOfflineEntry[] {
	return entries.filter(entry => entry.root === root && (path === "" ? entry.path !== "" : entry.path.startsWith(`${path}/`)))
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
	const entries = directoryQuery.data
	// A directory's children hide by their own name, as the listing's rows do.
	const rows = useOfflineEntryRows(
		hideHidden && entries !== undefined && entries !== null ? entries.filter(entry => !isHiddenName(entry.name)) : entries
	)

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
			// Its selection is this directory's.
			key={uuid}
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

interface OfflineSearchHitsProps {
	query: string
	hits: readonly DriveItem[]
	within: string | null
	hideHidden: boolean
	onOpenDirectory: () => void
	scrollElement?: HTMLDivElement | null
	scrollMargin?: number
	scrollPadding?: number
	fallback: ReactNode
}

// Offline search's second section: the store's entries whose name holds `query`, less the SDK's hits (`hits`); only
// those below the stored directory `within` when there is one (the searched directory inside a marked tree), else the
// whole store's. Merged below the hits, it scrolls in their container: `scrollElement` given (even while still null)
// means merged, starting `scrollMargin` below its top (`scrollPadding` of it the container's padding); without it, the section scrolls on its own. With no such entry it
// shows `fallback` (null when merged). `onOpenDirectory`: a directory hit is about to open (the search ends).
export function OfflineSearchHits(props: OfflineSearchHitsProps) {
	const settledQuery = useDebouncedValue(props.query.trim(), SETCONFIG_DEBOUNCE_MS)
	const searchQuery = useQuery({
		...offlineSearchQueryOptions(settledQuery),
		enabled: settledQuery.length > 0,
		placeholderData: keepPreviousData
	})

	return props.within === null ? (
		<OfflineSearchSection
			{...props}
			entries={searchQuery.data}
			path=""
		/>
	) : (
		<OfflineSearchWithin
			{...props}
			within={props.within}
			entries={searchQuery.data}
		/>
	)
}

// The store's hits below the searched directory `within`, told by its children (a local read, no request).
function OfflineSearchWithin({
	within,
	entries,
	...props
}: Omit<OfflineSearchHitsProps, "within"> & { within: string; entries: readonly DesktopOfflineEntry[] | undefined }) {
	const withinQuery = useQuery(offlineDirectoryQueryOptions(within))
	const children = withinQuery.data
	let below = entries
	let path = ""

	if (withinQuery.status === "pending") {
		below = undefined
	} else if (entries !== undefined && children !== undefined && children !== null) {
		const child = children[0]

		path = storedDirectoryPath(children) ?? ""
		// A directory with no children has nothing below it.
		below = child === undefined ? [] : entriesBelow(entries, child.root, path)
	}
	// Not held any more (or unreadable): the whole store's, as outside a marked tree.

	return (
		<OfflineSearchSection
			{...props}
			entries={below}
			path={path}
		/>
	)
}

// The section itself over the hits in `entries`, all below the stored path `path` ("" for the whole store or a marked
// item's own).
function OfflineSearchSection({
	entries,
	path,
	hits,
	hideHidden,
	onOpenDirectory,
	scrollElement,
	scrollMargin,
	scrollPadding,
	fallback
}: Omit<OfflineSearchHitsProps, "query" | "within"> & { entries: readonly DesktopOfflineEntry[] | undefined; path: string }) {
	const { t } = useTranslation("drive")
	const navigate = useNavigate()
	// Hidden as Drive's own hits are: by a dot name on the way down from the searched directory.
	const rows = useOfflineEntryRows(
		hideHidden && entries !== undefined ? entries.filter(entry => !isHiddenSearchPath(pathBelow(entry, path))) : entries
	)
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
				{...(merged
					? { scrollElement, scrollMargin: (scrollMargin ?? 0) + SECTION_HEADING_HEIGHT, scrollPadding: scrollPadding ?? 0 }
					: {})}
			/>
		</section>
	)
}
