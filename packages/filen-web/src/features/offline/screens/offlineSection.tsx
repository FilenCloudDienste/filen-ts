import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { useQuery } from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import { ChevronRightIcon, HardDriveDownloadIcon, RefreshCwIcon } from "lucide-react"
import { cn, formatBytes } from "@filen/shared"
import type { DesktopOfflineItem, DesktopOfflineScope } from "@filen/shared/desktop"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { useIsOnline } from "@/lib/useIsOnline"
import { useOfflineMarks, useOfflineStatus } from "@/features/offline/lib/offlineStore"
import { syncOfflineNow } from "@/features/offline/lib/offlineActions"
import { offlineDirectoryQueryOptions, offlineItemsQueryOptions } from "@/features/offline/queries/offline"
import { offlineRowsOfEntries, offlineRowsOfItems, type OfflineListRow } from "@/features/offline/lib/offlineRows"
import { OfflineEntryList } from "@/features/offline/components/offlineEntryList"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"

const NO_ROOTS: ReadonlySet<string> = new Set()
const NO_ITEMS: readonly DesktopOfflineItem[] = []

// The desktop app's Offline section: the marked items (`uuid` null) or a stored directory's children, read from the
// offline store, so it works offline. `name`: the directory's, for its title.
export function OfflineSection({ uuid, name }: { uuid: string | null; name: string | undefined }) {
	const { t } = useTranslation("drive")
	const navigate = useNavigate()
	const isOnline = useIsOnline()
	const status = useOfflineStatus()
	const roots = useOfflineMarks()?.roots ?? NO_ROOTS
	const itemsQuery = useQuery(offlineItemsQueryOptions())
	const directoryQuery = useQuery({ ...offlineDirectoryQueryOptions(uuid ?? ""), enabled: uuid !== null })
	const query = uuid === null ? itemsQuery : directoryQuery
	let rows: OfflineListRow[] | null = null

	if (uuid === null) {
		rows = itemsQuery.data === undefined ? null : offlineRowsOfItems(itemsQuery.data)
	} else if (directoryQuery.data !== undefined && directoryQuery.data !== null && itemsQuery.status !== "pending") {
		// Without the items (a failed read), no row is known to sync back.
		const scopes = new Map<string, DesktopOfflineScope>()

		for (const item of itemsQuery.data ?? NO_ITEMS) {
			scopes.set(item.uuid, item.scope)
		}

		rows = offlineRowsOfEntries(directoryQuery.data, roots, scopes)
	}

	// The store holds the directory no longer (its offline copy removed, or the tree dropped): back to the marked items.
	const gone = uuid !== null && directoryQuery.data === null

	useEffect(() => {
		if (gone) {
			void navigate({ to: "/offline", replace: true })
		}
	}, [gone, navigate])

	// This level's bytes: a marked item's own, and its files'. A directory entry's children are another level's.
	const total = rows === null ? 0 : rows.reduce((sum, row) => (row.root || row.kind === "file" ? sum + row.size : sum), 0)

	function openDirectory(row: OfflineListRow): void {
		void navigate({ to: "/offline/$uuid", params: { uuid: row.uuid }, search: { name: row.name } })
	}

	return (
		<>
			<header className="flex h-14 shrink-0 items-center gap-3 px-4 app-region-chrome">
				<h1 className="flex min-w-0 flex-1 items-center gap-1 text-sm font-medium">
					{uuid === null ? (
						t("driveOffline")
					) : (
						<>
							<Link
								to="/offline"
								className="shrink-0 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
							>
								{t("driveOffline")}
							</Link>
							{/* A link without the name (typed or shared) shows the way back alone. */}
							{name === undefined ? null : (
								<>
									<ChevronRightIcon
										aria-hidden="true"
										className="size-4 shrink-0 text-muted-foreground"
									/>
									<span className="truncate">{name}</span>
								</>
							)}
						</>
					)}
				</h1>
				<Button
					variant="outline"
					size="sm"
					className="ml-auto shrink-0"
					disabled={!isOnline || status?.syncing === true}
					onClick={() => {
						void syncOfflineNow()
					}}
				>
					<RefreshCwIcon
						aria-hidden="true"
						className={cn(status?.syncing === true && "animate-spin motion-reduce:animate-none")}
					/>
					{t("driveOfflineSyncNow")}
				</Button>
			</header>
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
				{query.isError ? (
					<Empty>
						<EmptyHeader>
							<EmptyTitle>{t("driveLoadError")}</EmptyTitle>
							<EmptyDescription>{errorLabel(query.error)}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : rows === null ? (
					<div className="flex flex-1 items-center justify-center">
						<Spinner />
					</div>
				) : uuid === null && rows.length === 0 ? (
					<Empty>
						<EmptyHeader>
							<EmptyMedia>
								<HardDriveDownloadIcon />
							</EmptyMedia>
							<EmptyTitle>{t("driveOfflineEmpty")}</EmptyTitle>
							<EmptyDescription>{t("driveOfflineEmptyHint")}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : (
					<>
						<OfflineEntryList
							rows={rows}
							emptyTitle={t("driveOfflineDirectoryEmpty")}
							onOpenDirectory={openDirectory}
						/>
						{rows.length === 0 ? null : (
							<p className="shrink-0 border-t border-border/50 px-4 py-2 text-right text-xs text-muted-foreground tabular-nums">
								{t("driveOfflineTotal", { size: formatBytes(total), count: rows.length })}
							</p>
						)}
					</>
				)}
			</div>
		</>
	)
}
