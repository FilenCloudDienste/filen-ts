import { useState } from "react"
import { useTranslation } from "react-i18next"
import { useVirtualizer } from "@tanstack/react-virtual"
import { ExternalLinkIcon, HardDriveDownloadIcon, RotateCwIcon, Trash2Icon } from "lucide-react"
import { cn, formatBytes } from "@filen/shared"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { useIsOnline } from "@/lib/useIsOnline"
import { observeElementOffsetFromAttach } from "@/lib/virtualScroll"
import { fileIconKey } from "@/features/drive/lib/icon.logic"
import { DirectoryGlyph, FileTypeIcon } from "@/features/drive/components/itemIcon"
import { LIST_NAME_CLASS, LIST_ROW_CLASS, LIST_SIZE_COLUMN_CLASS, LIST_TRAILING_SLOT_CLASS } from "@/features/drive/lib/listingCells"
import { errorDtoOf } from "@/features/transfers/lib/nativeTransfers.logic"
import { openStoredInDefaultApp } from "@/features/openInApp/lib/openInApp"
import { retryOffline, unmarkOffline } from "@/features/offline/lib/offlineActions"
import type { OfflineListRow } from "@/features/offline/lib/offlineRows"
import { RowMenuTrigger } from "@/components/rowMenuTrigger"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"

const ROW_HEIGHT = 40
const HEADER_HEIGHT = 32
const OVERSCAN = 8
const FILES_COLUMN_CLASS = "hidden w-24 shrink-0 text-right md:block"
const STATUS_COLUMN_CLASS = "flex w-32 shrink-0 items-center gap-2 sm:w-44"

export interface OfflineEntryListProps {
	rows: readonly OfflineListRow[]
	emptyTitle: string
	onOpenDirectory: (row: OfflineListRow) => void
	// For a list sharing a scroll container with another (the listing's merged search): rows scroll in it, `scrollMargin`
	// below its top.
	scrollElement?: HTMLElement | null
	scrollMargin?: number
}

// The Offline section's columns: Name, Size, Files (a marked directory's stored files out of its files) and Status, under
// a sticky header. Only the rows in view mount.
export function OfflineEntryList({ rows, emptyTitle, onOpenDirectory, scrollElement, scrollMargin }: OfflineEntryListProps) {
	const [ownScroller, setOwnScroller] = useState<HTMLDivElement | null>(null)

	if (rows.length === 0) {
		return (
			<Empty>
				<EmptyHeader>
					<EmptyMedia>
						<HardDriveDownloadIcon />
					</EmptyMedia>
					<EmptyTitle>{emptyTitle}</EmptyTitle>
				</EmptyHeader>
			</Empty>
		)
	}

	if (scrollElement !== undefined) {
		return (
			<OfflineTable
				rows={rows}
				scrollElement={scrollElement}
				scrollMargin={scrollMargin ?? 0}
				onOpenDirectory={onOpenDirectory}
			/>
		)
	}

	return (
		<div
			ref={setOwnScroller}
			className="min-h-0 flex-1 scrollbar-gutter-stable overflow-y-auto"
		>
			<OfflineTable
				rows={rows}
				scrollElement={ownScroller}
				scrollMargin={0}
				onOpenDirectory={onOpenDirectory}
			/>
		</div>
	)
}

// Kept to the virtualizer alone: useVirtualizer opts a component out of the React Compiler, so the header and the rows
// are components of their own.
function OfflineTable({
	rows,
	scrollElement,
	scrollMargin,
	onOpenDirectory
}: {
	rows: readonly OfflineListRow[]
	scrollElement: HTMLElement | null
	scrollMargin: number
	onOpenDirectory: (row: OfflineListRow) => void
}) {
	const isOnline = useIsOnline()
	// The rows start under the header.
	const rowsMargin = scrollMargin + HEADER_HEIGHT
	const virtualizer = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scrollElement,
		observeElementOffset: observeElementOffsetFromAttach,
		estimateSize: () => ROW_HEIGHT,
		overscan: OVERSCAN,
		scrollMargin: rowsMargin,
		getItemKey: index => rows[index]?.uuid ?? index
	})

	return (
		<div
			role="table"
			aria-rowcount={rows.length + 1}
		>
			<OfflineHeaderRow />
			<div
				role="rowgroup"
				className="relative w-full"
				style={{ height: virtualizer.getTotalSize() }}
			>
				{virtualizer.getVirtualItems().map(virtualRow => {
					const row = rows[virtualRow.index]

					return row === undefined ? null : (
						<OfflineRow
							key={virtualRow.key}
							row={row}
							index={virtualRow.index}
							start={virtualRow.start - rowsMargin}
							online={isOnline}
							onOpenDirectory={onOpenDirectory}
						/>
					)
				})}
			</div>
		</div>
	)
}

function OfflineHeaderRow() {
	const { t } = useTranslation("drive")

	return (
		<div
			role="rowgroup"
			className="sticky top-0 z-10 bg-card"
		>
			<div
				role="row"
				aria-rowindex={1}
				style={{ height: HEADER_HEIGHT }}
				className="flex items-center gap-3 border-b border-border/50 px-3 text-xs font-medium text-muted-foreground"
			>
				<span
					role="columnheader"
					className="min-w-0 flex-1 pl-8"
				>
					{t("driveOfflineColumnName")}
				</span>
				<span
					role="columnheader"
					className={cn(LIST_SIZE_COLUMN_CLASS, "text-right")}
				>
					{t("driveOfflineColumnSize")}
				</span>
				<span
					role="columnheader"
					className={FILES_COLUMN_CLASS}
				>
					{t("driveOfflineColumnFiles")}
				</span>
				<span
					role="columnheader"
					className={STATUS_COLUMN_CLASS}
				>
					{t("driveOfflineColumnStatus")}
				</span>
				<span
					aria-hidden="true"
					className={LIST_TRAILING_SLOT_CLASS}
				/>
			</div>
		</div>
	)
}

function openRow(row: OfflineListRow, onOpenDirectory: (row: OfflineListRow) => void): void {
	if (row.kind === "directory") {
		onOpenDirectory(row)
	} else {
		// Open in default app reads a row as it is (StoredOpenRow).
		void openStoredInDefaultApp(row)
	}
}

function OfflineRow({
	row,
	index,
	start,
	online,
	onOpenDirectory
}: {
	row: OfflineListRow
	index: number
	start: number
	online: boolean
	onOpenDirectory: (row: OfflineListRow) => void
}) {
	const { t } = useTranslation("drive")
	const directory = row.kind === "directory"
	// A file the store has yet to keep has nothing to open.
	const opens = directory || row.stored
	const retryable = row.root && row.state === "error"
	const sizeLabel = directory && !row.root ? "" : formatBytes(row.size)
	const filesLabel =
		directory && row.files !== null && row.storedFiles !== null
			? t("driveOfflineFilesStored", { stored: row.storedFiles, total: row.files })
			: ""

	return (
		<div
			role="row"
			aria-rowindex={index + 2}
			data-uuid={row.uuid}
			style={{
				position: "absolute",
				top: 0,
				left: 0,
				width: "100%",
				height: ROW_HEIGHT,
				transform: `translateY(${String(start)}px)`
			}}
			className={cn(LIST_ROW_CLASS, "group/row hover:bg-accent/50")}
		>
			<span
				role="cell"
				className="flex min-w-0 flex-1 items-center gap-3"
			>
				{directory ? (
					<DirectoryGlyph
						color="default"
						className="size-5 shrink-0"
					/>
				) : (
					<FileTypeIcon
						iconKey={fileIconKey(row.name)}
						className={cn("size-5 shrink-0", !opens && "opacity-50")}
					/>
				)}
				<button
					type="button"
					disabled={!opens}
					className={cn(
						LIST_NAME_CLASS,
						"rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:text-muted-foreground"
					)}
					onClick={() => {
						openRow(row, onOpenDirectory)
					}}
				>
					{row.name}
				</button>
			</span>
			<span
				role="cell"
				className={cn(LIST_SIZE_COLUMN_CLASS, "text-right text-xs text-muted-foreground tabular-nums")}
			>
				{sizeLabel}
			</span>
			<span
				role="cell"
				className={cn(FILES_COLUMN_CLASS, "text-xs text-muted-foreground tabular-nums")}
			>
				{filesLabel}
			</span>
			<span
				role="cell"
				className={cn(STATUS_COLUMN_CLASS, "text-xs text-muted-foreground")}
			>
				<OfflineStatus
					row={row}
					online={online}
				/>
			</span>
			<span
				role="cell"
				className="flex shrink-0"
			>
				<DropdownMenu>
					<RowMenuTrigger
						label={t("driveItemMenuTrigger")}
						reveal="row"
					/>
					<DropdownMenuContent align="end">
						<DropdownMenuItem
							disabled={!opens}
							onClick={() => {
								openRow(row, onOpenDirectory)
							}}
						>
							<ExternalLinkIcon aria-hidden="true" />
							{t("driveActionOpen")}
						</DropdownMenuItem>
						{retryable ? (
							<DropdownMenuItem
								disabled={!online}
								onClick={() => {
									void retryOffline([row.uuid])
								}}
							>
								<RotateCwIcon aria-hidden="true" />
								{t("driveOfflineRetry")}
							</DropdownMenuItem>
						) : null}
						{row.root ? (
							<DropdownMenuItem
								onClick={() => {
									void unmarkOffline([row.uuid])
								}}
							>
								<Trash2Icon aria-hidden="true" />
								{t("driveActionRemoveOffline")}
							</DropdownMenuItem>
						) : null}
					</DropdownMenuContent>
				</DropdownMenu>
			</span>
		</div>
	)
}

function OfflineStatus({ row, online }: { row: OfflineListRow; online: boolean }) {
	const { t } = useTranslation("drive")

	switch (row.state) {
		case "ready":
			return <span className="truncate">{t("driveOfflineStatusReady")}</span>
		case "downloading":
			return <span className="truncate">{t("driveOfflineStatusDownloading")}</span>
		case "error": {
			const label = row.error === null ? "" : errorLabel(errorDtoOf(row.error))

			return (
				<>
					<span
						className="min-w-0 truncate text-destructive"
						title={label}
					>
						{label}
					</span>
					{row.root ? (
						<Button
							variant="outline"
							size="xs"
							className="shrink-0"
							disabled={!online}
							onClick={() => {
								void retryOffline([row.uuid])
							}}
						>
							{t("driveOfflineRetry")}
						</Button>
					) : null}
				</>
			)
		}
		default:
			// A file the store has yet to keep, whose Open waits for it.
			return row.kind === "file" && !row.stored ? <span className="truncate">{t("driveOfflineStatusDownloading")}</span> : null
	}
}
