import type { ReactNode, SyntheticEvent } from "react"
import { useTranslation } from "react-i18next"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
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

// A Drive directory the listing has no rows for while offline, read from the offline store instead (the directory is
// inside a marked tree). Gone from the store meanwhile, it reads as any other directory unavailable offline.
export function OfflineDirectoryFallback({ uuid, onOpenDirectory }: { uuid: string; onOpenDirectory: (row: OfflineListRow) => void }) {
	const { t } = useTranslation("drive")
	const directoryQuery = useQuery(offlineDirectoryQueryOptions(uuid))
	const rows = useOfflineEntryRows(directoryQuery.data)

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

// Presses and keys inside the section are its own: the listbox around it neither marquees, moves its cursor nor opens
// its background menu on them.
function stop(event: SyntheticEvent): void {
	event.stopPropagation()
}

// Offline search's second section: the store's entries whose name holds `query`, less the SDK's hits (`hits`). Merged
// below those hits, it scrolls in their container (`scrollElement`), starting `scrollMargin` below its top; alone (no
// `scrollElement`), it scrolls on its own. With no such entry it shows `fallback` (null when merged).
export function OfflineSearchHits({
	query,
	hits,
	scrollElement,
	scrollMargin,
	fallback
}: {
	query: string
	hits: readonly DriveItem[]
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
	const rows = useOfflineEntryRows(searchQuery.data)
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
		void navigate({ to: "/offline/$uuid", params: { uuid: row.uuid }, search: { name: row.name } })
	}

	const merged = scrollElement !== undefined

	return (
		<section
			aria-label={t("driveOfflineSearchSection")}
			className={merged ? undefined : "flex min-h-0 flex-1 flex-col"}
			onPointerDown={stop}
			onKeyDown={stop}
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
