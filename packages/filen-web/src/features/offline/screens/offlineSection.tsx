import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { useQuery } from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import { ChevronRightIcon, HardDriveDownloadIcon, RefreshCwIcon } from "lucide-react"
import { cn, formatBytes } from "@filen/shared"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { useIsOnline } from "@/lib/useIsOnline"
import { useOfflineStatus } from "@/features/offline/lib/offlineStore"
import { syncOfflineNow } from "@/features/offline/lib/offlineActions"
import { offlineDirectoryQueryOptions, offlineItemsQueryOptions } from "@/features/offline/queries/offline"
import { offlineRowsOfItems, storedDirectoryName, type OfflineListRow } from "@/features/offline/lib/offlineRows"
import { useOfflineEntryRows } from "@/features/offline/hooks/useOfflineEntryRows"
import { OfflineEntryList } from "@/features/offline/components/offlineEntryList"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"

// The desktop app's Offline section: the marked items (`uuid` null) or a stored directory's children, read from the
// offline store, so it works offline. `name`: the directory's as the link gave it, its title until the store tells it.
export function OfflineSection({ uuid, name }: { uuid: string | null; name: string | undefined }) {
	return uuid === null ? (
		<OfflineItemsLevel />
	) : (
		<OfflineDirectoryLevel
			// A level's selection and cursor are its own.
			key={uuid}
			uuid={uuid}
			name={name}
		/>
	)
}

function OfflineItemsLevel() {
	const itemsQuery = useQuery(offlineItemsQueryOptions())

	return (
		<OfflineLevel
			directory={null}
			rows={itemsQuery.data === undefined ? null : offlineRowsOfItems(itemsQuery.data)}
			error={itemsQuery.isError ? itemsQuery.error : null}
		/>
	)
}

function OfflineDirectoryLevel({ uuid, name }: { uuid: string; name: string | undefined }) {
	const navigate = useNavigate()
	const directoryQuery = useQuery(offlineDirectoryQueryOptions(uuid))
	// Held for the session already (the sidebar's): a marked directory's name, no further read.
	const itemsQuery = useQuery(offlineItemsQueryOptions())
	const rows = useOfflineEntryRows(directoryQuery.data)
	// The store holds the directory no longer (its offline copy removed, or the tree dropped): back to the marked items.
	const gone = directoryQuery.data === null

	useEffect(() => {
		if (gone) {
			void navigate({ to: "/offline", replace: true })
		}
	}, [gone, navigate])

	return (
		<OfflineLevel
			// Renamed since the link was made, the store has the name now.
			directory={{ title: storedDirectoryName(uuid, directoryQuery.data, itemsQuery.data) ?? name }}
			rows={rows}
			error={directoryQuery.isError ? directoryQuery.error : null}
		/>
	)
}

// One level of the section: `directory` null for the marked items, else a stored directory titled `title` (undefined
// when not known: the way back alone).
function OfflineLevel({
	directory,
	rows,
	error
}: {
	directory: { title: string | undefined } | null
	rows: OfflineListRow[] | null
	error: Error | null
}) {
	const { t } = useTranslation("drive")
	const navigate = useNavigate()
	const isOnline = useIsOnline()
	const status = useOfflineStatus()
	// This level's bytes: a marked item's own, and its files'. A directory entry's children are another level's.
	const total = rows === null ? 0 : rows.reduce((sum, row) => (row.root || row.kind === "file" ? sum + row.size : sum), 0)

	function openDirectory(row: OfflineListRow): void {
		void navigate({ to: "/offline/$uuid", params: { uuid: row.uuid }, search: { name: row.name } })
	}

	return (
		<>
			<header className="flex h-14 shrink-0 items-center gap-3 px-4 app-region-chrome">
				<h1 className="flex min-w-0 flex-1 items-center gap-1 text-sm font-medium">
					{directory === null ? (
						t("driveOffline")
					) : (
						<>
							<Link
								to="/offline"
								className="shrink-0 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
							>
								{t("driveOffline")}
							</Link>
							{directory.title === undefined ? null : (
								<>
									<ChevronRightIcon
										aria-hidden="true"
										className="size-4 shrink-0 text-muted-foreground"
									/>
									<span className="truncate">{directory.title}</span>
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
				{error !== null ? (
					<Empty>
						<EmptyHeader>
							<EmptyTitle>{t("driveLoadError")}</EmptyTitle>
							<EmptyDescription>{errorLabel(error)}</EmptyDescription>
						</EmptyHeader>
					</Empty>
				) : rows === null ? (
					<div className="flex flex-1 items-center justify-center">
						<Spinner />
					</div>
				) : directory === null && rows.length === 0 ? (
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
