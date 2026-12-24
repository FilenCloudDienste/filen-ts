import type { ReactNode, SyntheticEvent } from "react"
import { useTranslation } from "react-i18next"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { isHiddenName, isHiddenSearchPath } from "@filen/shared"
import type { DesktopOfflineEntry, DesktopOfflineSearchWithin } from "@filen/shared/desktop"
import { useDebouncedValue } from "@/lib/useDebouncedValue"
import { LoadingState } from "@/components/loadingState"
import { PendingState } from "@/components/pendingState"
import { AllHiddenMessage } from "@/features/drive/components/allHiddenMessage"
import type { DriveItem } from "@/features/drive/lib/item"
import { SETCONFIG_DEBOUNCE_MS } from "@/features/drive/lib/searchStatus.logic"
import { offlineDirectoryQueryOptions, offlineItemsQueryOptions, offlineSearchQueryOptions } from "@/features/offline/queries/offline"
import { OFFLINE_SECTION_ATTRIBUTE } from "@/features/offline/lib/offlineSection"
import { useOfflineEntryRows } from "@/features/offline/hooks/useOfflineEntryRows"
import { pathBelow, storedDirectoryPath, type OfflineListRow } from "@/features/offline/lib/offlineRows"
import { OfflineEntryList } from "@/features/offline/components/offlineEntryList"

// The "Also available offline" heading's height, which the merged list's rows start below.
const SECTION_HEADING_HEIGHT = 40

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

	if (directoryQuery.isError || entries === null) {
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

	// Entries, but no rows: all of them hidden.
	if (rows.length === 0 && entries !== undefined && entries.length > 0) {
		return (
			<div className="flex flex-1 overflow-y-auto">
				<AllHiddenMessage />
			</div>
		)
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

	return props.within === null ? (
		<OfflineSearchScoped
			{...props}
			query={settledQuery}
			scope={null}
		/>
	) : (
		<OfflineSearchWithin
			{...props}
			query={settledQuery}
			within={props.within}
		/>
	)
}

// The searched directory `within` as a place in the store, told by its children (a local read, no request).
function OfflineSearchWithin({ within, ...props }: Omit<OfflineSearchHitsProps, "within"> & { within: string }) {
	const withinQuery = useQuery(offlineDirectoryQueryOptions(within))
	const children = withinQuery.data

	if (withinQuery.status === "pending") {
		return (
			<OfflineSearchSection
				{...props}
				entries={undefined}
				path=""
			/>
		)
	}

	// Not held any more (or unreadable): the whole store's, as outside a marked tree.
	if (children === undefined || children === null) {
		return (
			<OfflineSearchScoped
				{...props}
				scope={null}
			/>
		)
	}

	const child = children[0]

	// A directory with no children has nothing below it.
	if (child === undefined) {
		return (
			<OfflineSearchSection
				{...props}
				entries={[]}
				path=""
			/>
		)
	}

	return (
		<OfflineSearchScoped
			{...props}
			scope={{ root: child.root, path: storedDirectoryPath(children) ?? "" }}
		/>
	)
}

// The store's hits for the settled `query`, below `scope` when given (the host scopes them before its limit), asking for
// as many more as Drive's own hits so leaving those out does not starve the section.
function OfflineSearchScoped({ scope, ...props }: Omit<OfflineSearchHitsProps, "within"> & { scope: DesktopOfflineSearchWithin | null }) {
	const searchQuery = useQuery({
		...offlineSearchQueryOptions(props.query, scope, props.hits.length),
		enabled: props.query.length > 0,
		placeholderData: keepPreviousData
	})

	return (
		<OfflineSearchSection
			{...props}
			entries={searchQuery.data}
			path={scope === null ? null : scope.path}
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
}: Omit<OfflineSearchHitsProps, "query" | "within"> & { entries: readonly DesktopOfflineEntry[] | undefined; path: string | null }) {
	const { t } = useTranslation("drive")
	const navigate = useNavigate()
	// The whole store's hits hide by their marked item's own name too (a marked ".ssh" and all below it): its name from
	// the items held for the session, no request.
	const itemsQuery = useQuery({ ...offlineItemsQueryOptions(), enabled: hideHidden && path === null })
	const rootNames = new Map<string, string>()

	if (hideHidden && path === null) {
		for (const item of itemsQuery.data ?? []) {
			rootNames.set(item.uuid, item.name)
		}
	}

	// Hidden as Drive's own hits are: by a dot name on the way down from the searched directory.
	function searchPath(entry: DesktopOfflineEntry): string {
		if (path !== null) {
			return pathBelow(entry, path)
		}

		const rootName = rootNames.get(entry.root)

		return rootName === undefined ? entry.path : entry.path === "" ? rootName : `${rootName}/${entry.path}`
	}

	const rows = useOfflineEntryRows(
		hideHidden && entries !== undefined ? entries.filter(entry => !isHiddenSearchPath(searchPath(entry))) : entries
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
			{...{ [OFFLINE_SECTION_ATTRIBUTE]: "" }}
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
