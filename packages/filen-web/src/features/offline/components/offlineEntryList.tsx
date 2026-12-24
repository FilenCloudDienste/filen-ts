import { useEffect, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { useVirtualList, type Virtualizer } from "@/lib/virtualList"
import { ExternalLinkIcon, HardDriveDownloadIcon, RotateCwIcon, Trash2Icon } from "lucide-react"
import { cn, formatBytes } from "@filen/shared"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { useIsOnline } from "@/lib/useIsOnline"
import { OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { useTouchLongPress } from "@/lib/useTouchLongPress"
import { useListboxNav, type ListboxSelection } from "@/lib/useListboxNav"
import { toggleSelection } from "@/features/publicLinks/lib/browse.logic"
import { fileIconKey } from "@/features/drive/lib/icon.logic"
import { listboxKeyTargetIsInteractive, openOptionContextMenu } from "@/features/drive/lib/listbox"
import { DirectoryGlyph, FileTypeIcon } from "@/features/drive/components/itemIcon"
import { MarqueeRect } from "@/features/drive/components/marqueeRect"
import {
	CONTEXT_TREE_MENU_FAMILY,
	DROPDOWN_TREE_MENU_FAMILY,
	type DirectoryTreeMenuFamily
} from "@/features/drive/components/directoryTreeSubmenu"
import { useMarqueeSelection } from "@/features/drive/hooks/useMarqueeSelection"
import { useRovingItemRefs } from "@/features/drive/hooks/useRovingItemRefs"
import { LIST_NAME_CLASS, LIST_ROW_CLASS, LIST_SIZE_COLUMN_CLASS, LIST_TRAILING_SLOT_CLASS } from "@/features/drive/lib/listingCells"
import { errorDtoOf } from "@/features/transfers/lib/nativeTransfers.logic"
import { openStoredInDefaultApp } from "@/features/openInApp/lib/openInApp"
import { retryOffline, unmarkOffline } from "@/features/offline/lib/offlineActions"
import type { OfflineListRow } from "@/features/offline/lib/offlineRows"
import { RowMenuTrigger } from "@/components/rowMenuTrigger"
import { Button } from "@/components/ui/button"
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu"
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"

const ROW_HEIGHT = 40
const HEADER_HEIGHT = 32
const OVERSCAN = 8
const FILES_COLUMN_CLASS = "hidden w-24 shrink-0 text-right md:block"
const STATUS_COLUMN_CLASS = "flex w-32 shrink-0 items-center gap-2 sm:w-44"
const NO_SELECTION: ListboxSelection = new Set()

type ScrollTo = Pick<Virtualizer<HTMLDivElement, Element>, "scrollToIndex">

const NO_SCROLL: ScrollTo = { scrollToIndex: () => undefined }

export interface OfflineEntryListProps {
	rows: readonly OfflineListRow[]
	emptyTitle: string
	onOpenDirectory: (row: OfflineListRow) => void
	// For a list sharing a scroll container with another (the listing's merged search): its header starts
	// `scrollMargin` below the container's top, which has `scrollPadding` of padding above its content.
	scrollElement?: HTMLDivElement | null
	scrollMargin?: number
	scrollPadding?: number
}

// The Offline section's columns: Name, Size, Files (a marked directory's stored files out of its files) and Status,
// under a header, as a listbox with drive's selection and keys: a click selects, Ctrl/Cmd toggles, Shift selects a
// range, a drag selects what it covers, a double-click or Enter opens, arrows and type-ahead move, and a right-click or
// the ⋯ trigger opens a row's menu, which acts on the selection it is part of. Only the rows in view mount. The
// selection is the list's own: a host remounts it (a `key`) for another level.
export function OfflineEntryList(props: OfflineEntryListProps) {
	if (props.rows.length === 0) {
		return (
			<Empty>
				<EmptyHeader>
					<EmptyMedia>
						<HardDriveDownloadIcon />
					</EmptyMedia>
					<EmptyTitle>{props.emptyTitle}</EmptyTitle>
				</EmptyHeader>
			</Empty>
		)
	}

	return <OfflineListbox {...props} />
}

function openRow(row: OfflineListRow, onOpenDirectory: (row: OfflineListRow) => void): void {
	if (row.kind === "directory") {
		onOpenDirectory(row)
	} else if (row.stored) {
		// Open in default app reads a row as it is (StoredOpenRow).
		void openStoredInDefaultApp(row)
	}
}

// A file the store has yet to keep has nothing to open.
function opens(row: OfflineListRow): boolean {
	return row.kind === "directory" || row.stored
}

function rowUuid(row: OfflineListRow): string {
	return row.uuid
}

function rowName(row: OfflineListRow): string {
	return row.name
}

function OfflineListbox({ rows, onOpenDirectory, scrollElement: sharedScroller, scrollMargin, scrollPadding }: OfflineEntryListProps) {
	const { t } = useTranslation("drive")
	const isOnline = useIsOnline()
	const [ownScroller, setOwnScroller] = useState<HTMLDivElement | null>(null)
	const [selection, setSelection] = useState<ListboxSelection>(NO_SELECTION)
	const [virtualizer, setVirtualizer] = useState<ScrollTo | null>(null)
	const { registerRef, focusItem } = useRovingItemRefs()
	const merged = sharedScroller !== undefined
	const scrollElement = merged ? sharedScroller : ownScroller
	// Where the rows start: in scroll space for the virtualizer (below the header when it shares the scroller), and in
	// the scroller's content space for the marquee (less its padding).
	const rowsMargin = merged ? (scrollMargin ?? 0) + HEADER_HEIGHT : 0
	const rowsTop = merged ? rowsMargin - (scrollPadding ?? 0) : 0
	// Rows gone from the list leave the selection, so its keys (Escape included) act only on rows still shown.
	const [selectionRows, setSelectionRows] = useState(rows)

	if (selectionRows !== rows) {
		setSelectionRows(rows)

		if (selection.size > 0) {
			const shown = new Set(rows.map(rowUuid))

			if ([...selection].some(uuid => !shown.has(uuid))) {
				setSelection(new Set([...selection].filter(uuid => shown.has(uuid))))
			}
		}
	}

	const nav = useListboxNav({
		items: rows,
		keyOf: rowUuid,
		nameOf: rowName,
		selection,
		onSelectionChange: setSelection,
		virtualizer: virtualizer ?? NO_SCROLL,
		focusItem,
		onOpen: index => {
			const row = rows[index]

			if (row !== undefined) {
				openRow(row, onOpenDirectory)
			}
		},
		initialKey: null,
		columns: 1,
		rowHeight: ROW_HEIGHT,
		// Merged, the listbox does not scroll: a page is what the shared scroller shows below the sticky header.
		viewportHeight: () => Math.max(0, (scrollElement?.clientHeight ?? 0) - (merged ? HEADER_HEIGHT : 0))
	})
	// A press-drag selects, from a row too: the rows are no drag sources.
	const marquee = useMarqueeSelection<ListboxSelection>({
		itemCount: rows.length,
		viewMode: "list",
		columns: 1,
		geometry: { rowHeight: ROW_HEIGHT, tileWidth: 0 },
		offsetTop: rowsTop,
		selection: {
			read: () => selection,
			write: setSelection,
			cover: (indices, preset) => {
				const next = new Set(preset)

				for (const index of indices) {
					const row = rows[index]

					if (row !== undefined) {
						next.add(row.uuid)
					}
				}

				return next
			}
		},
		scrollElement,
		setCursor: nav.setCursor,
		startsOnItems: true
	})

	// Scoped to the listbox: Enter opens the cursor row. A row's controls own their keys.
	const openRef = useAction(
		"drive.open",
		event => {
			if (listboxKeyTargetIsInteractive(event.target)) {
				return
			}

			const row = rows[nav.safeActiveIndex]

			if (row !== undefined) {
				event.preventDefault()
				openRow(row, onOpenDirectory)
			}
		},
		OUTSIDE_OVERLAYS,
		[rows, nav.safeActiveIndex, onOpenDirectory]
	)
	// The cursor row's own menu, as a right-click on it.
	const itemMenuRef = useAction(
		"drive.openItemMenu",
		event => {
			if (openOptionContextMenu(event.target)) {
				event.preventDefault()
			}
		},
		OUTSIDE_OVERLAYS
	)
	// Kept from the page's own: inside Drive's listing, its document-wide select-all and clear are its rows'.
	const selectAllRef = useAction(
		"drive.selectAll",
		event => {
			event.preventDefault()
			event.stopPropagation()
			setSelection(new Set(rows.map(rowUuid)))
		},
		OUTSIDE_OVERLAYS,
		[rows]
	)
	const clearRef = useAction(
		"drive.clearSelection",
		event => {
			event.stopPropagation()
			setSelection(NO_SELECTION)
		},
		{ ...OUTSIDE_OVERLAYS, enabled: selection.size > 0 }
	)

	function listboxRef(element: HTMLDivElement | null): void {
		if (!merged) {
			setOwnScroller(element)
		}

		openRef(element)
		itemMenuRef(element)
		selectAllRef(element)
		clearRef(element)
	}

	// The rows a menu opened on `row` acts on: the selection it is part of, or itself.
	function targetsOf(row: OfflineListRow): OfflineListRow[] {
		return selection.has(row.uuid) ? rows.filter(candidate => selection.has(candidate.uuid)) : [row]
	}

	// Decided once per selection: targetsOf reads every row.
	const selectionOffersMenu = selection.size < 2 || hasActions(menuActionsOf(rows.filter(row => selection.has(row.uuid))))

	function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
		nav.handleKeyDown(event)
	}

	const listbox = (
		<div
			ref={listboxRef}
			role="listbox"
			aria-multiselectable="true"
			aria-label={t("driveOffline")}
			tabIndex={-1}
			onKeyDown={handleKeyDown}
			onPointerDown={marquee.onPointerDown}
			className={merged ? "outline-none" : "min-h-0 flex-1 scrollbar-gutter-stable overflow-y-auto outline-none"}
		>
			<OfflineRowsLayer
				count={rows.length}
				keyOf={index => rows[index]?.uuid ?? index}
				scrollElement={scrollElement}
				scrollMargin={rowsMargin}
				// Shared, the header sticks over the rows' top.
				scrollPaddingStart={merged ? HEADER_HEIGHT : 0}
				onVirtualizer={setVirtualizer}
				above={
					<div
						aria-hidden="true"
						className="absolute inset-x-0"
						style={{ top: -rowsTop }}
					>
						<MarqueeRect store={marquee.rectStore} />
					</div>
				}
				renderRow={(index, start) => {
					const row = rows[index]

					return row === undefined ? null : (
						<OfflineRow
							key={row.uuid}
							row={row}
							index={index}
							total={rows.length}
							start={start}
							selected={selection.has(row.uuid)}
							active={index === nav.safeActiveIndex}
							online={isOnline}
							onPointerSelect={nav.handlePointerSelect}
							onOpen={() => {
								nav.setCursor(index)
								openRow(row, onOpenDirectory)
							}}
							onToggle={() => {
								nav.setCursor(index)
								setSelection(toggleSelection(selection, row.uuid))
							}}
							onRetarget={() => {
								nav.setCursor(index)
								setSelection(new Set([row.uuid]))
							}}
							offersMenu={selectionOffersMenu || !selection.has(row.uuid)}
							targetsOf={targetsOf}
							onOpenDirectory={onOpenDirectory}
							registerRef={registerRef}
						/>
					)
				}}
			/>
		</div>
	)

	return merged ? (
		<>
			<OfflineHeaderRow sticky />
			{listbox}
		</>
	) : (
		<div className="flex min-h-0 flex-1 flex-col">
			<OfflineHeaderRow sticky={false} />
			{listbox}
		</div>
	)
}

// The rows alone, so a scroll render reaches only this. It hands its engine up once, for the keys to scroll with.
function OfflineRowsLayer({
	count,
	keyOf,
	scrollElement,
	scrollMargin,
	scrollPaddingStart,
	onVirtualizer,
	above,
	renderRow
}: {
	count: number
	keyOf: (index: number) => string | number
	scrollElement: HTMLDivElement | null
	scrollMargin: number
	scrollPaddingStart: number
	onVirtualizer: (virtualizer: ScrollTo) => void
	above: ReactNode
	renderRow: (index: number, start: number) => ReactNode
}) {
	const list = useVirtualList({
		count,
		getScrollElement: () => scrollElement,
		estimateSize: () => ROW_HEIGHT,
		overscan: OVERSCAN,
		scrollMargin,
		scrollPaddingStart,
		getItemKey: keyOf
	})

	// The same engine for the layer's life.
	useEffect(() => {
		onVirtualizer(list.handle)
	}, [list.handle, onVirtualizer])

	return (
		<div
			role="presentation"
			className="relative w-full"
			style={{ height: list.totalSize }}
		>
			{above}
			{list.virtualItems.map(virtualRow => renderRow(virtualRow.index, virtualRow.start - scrollMargin))}
		</div>
	)
}

// Drive's list header over the columns: presentation, the rows' options carry their own text.
function OfflineHeaderRow({ sticky }: { sticky: boolean }) {
	const { t } = useTranslation("drive")

	return (
		<div
			aria-hidden="true"
			style={{ height: HEADER_HEIGHT }}
			className={cn(
				"flex shrink-0 items-center gap-3 border-b border-border/50 bg-card px-3 text-xs font-medium text-muted-foreground",
				sticky ? "sticky top-0 z-10" : "scrollbar-gutter-stable overflow-hidden"
			)}
		>
			<span className="min-w-0 flex-1 pl-8">{t("driveOfflineColumnName")}</span>
			<span className={cn(LIST_SIZE_COLUMN_CLASS, "text-right")}>{t("driveOfflineColumnSize")}</span>
			<span className={FILES_COLUMN_CLASS}>{t("driveOfflineColumnFiles")}</span>
			<span className={STATUS_COLUMN_CLASS}>{t("driveOfflineColumnStatus")}</span>
			<span className={LIST_TRAILING_SLOT_CLASS} />
		</div>
	)
}

interface OfflineRowProps {
	row: OfflineListRow
	index: number
	total: number
	start: number
	selected: boolean
	// The roving cursor, which holds the listbox's one tab stop.
	active: boolean
	online: boolean
	onPointerSelect: (index: number, event: MouseEvent<HTMLDivElement>, pointerType: string) => void
	onOpen: () => void
	onToggle: () => void
	// A right-click outside the selection: the selection becomes this row.
	onRetarget: () => void
	// Whether the rows its menu acts on have anything to offer.
	offersMenu: boolean
	targetsOf: (row: OfflineListRow) => OfflineListRow[]
	onOpenDirectory: (row: OfflineListRow) => void
	registerRef: (index: number, el: HTMLDivElement | null) => void
}

function OfflineRow({
	row,
	index,
	total,
	start,
	selected,
	active,
	online,
	onPointerSelect,
	onOpen,
	onToggle,
	onRetarget,
	offersMenu,
	targetsOf,
	onOpenDirectory,
	registerRef
}: OfflineRowProps) {
	const { t } = useTranslation("drive")
	// A held touch selects, as in drive; the context menu stays mouse-only.
	const press = useTouchLongPress<HTMLDivElement>({
		onLongPress: onToggle,
		onContextMenu: () => {
			if (!selected) {
				onRetarget()
			}
		}
	})
	const directory = row.kind === "directory"
	const sizeLabel = directory && !row.root ? "" : formatBytes(row.size)
	const filesLabel =
		directory && row.files !== null && row.storedFiles !== null
			? t("driveOfflineFilesStored", { stored: row.storedFiles, total: row.files })
			: ""

	return (
		<ContextMenu
			onOpenChange={(open, details) => {
				// Cancelled, not disabled: a disabled trigger lets the browser's own menu through.
				if (open && !offersMenu) {
					details.cancel()
				}
			}}
		>
			<ContextMenuTrigger
				render={
					<div
						ref={el => {
							registerRef(index, el)
						}}
						role="option"
						aria-selected={selected}
						aria-posinset={index + 1}
						aria-setsize={total}
						tabIndex={active ? 0 : -1}
						data-uuid={row.uuid}
						style={{
							position: "absolute",
							top: 0,
							left: 0,
							width: "100%",
							height: ROW_HEIGHT,
							transform: `translateY(${String(start)}px)`
						}}
						className={cn(
							LIST_ROW_CLASS,
							"group/row focus-ring-row outline-none select-none not-aria-selected:hover:bg-accent/50 aria-selected:bg-accent aria-selected:text-accent-foreground"
						)}
						{...press.handlers}
						onClick={event => {
							onPointerSelect(index, event, press.pointerType(event))
						}}
						// A touch tap already opened it.
						onDoubleClick={event => {
							if (press.pointerType(event) !== "touch") {
								onOpen()
							}
						}}
					>
						<span className="flex min-w-0 flex-1 items-center gap-3">
							{directory ? (
								<DirectoryGlyph
									color="default"
									className="size-5 shrink-0"
								/>
							) : (
								<FileTypeIcon
									iconKey={fileIconKey(row.name)}
									className={cn("size-5 shrink-0", !opens(row) && "opacity-50")}
								/>
							)}
							<span className={cn(LIST_NAME_CLASS, !opens(row) && "text-muted-foreground")}>{row.name}</span>
						</span>
						<span className={cn(LIST_SIZE_COLUMN_CLASS, "text-right text-xs text-muted-foreground tabular-nums")}>
							{sizeLabel}
						</span>
						<span className={cn(FILES_COLUMN_CLASS, "text-xs text-muted-foreground tabular-nums")}>{filesLabel}</span>
						<span className={cn(STATUS_COLUMN_CLASS, "text-xs text-muted-foreground")}>
							<OfflineStatus
								row={row}
								online={online}
							/>
						</span>
						<span className="flex shrink-0">
							<DropdownMenu>
								<RowMenuTrigger
									label={t("driveItemMenuTrigger")}
									reveal="row"
									tabIndex={active ? 0 : -1}
									disabled={!offersMenu}
								/>
								<DropdownMenuContent align="end">
									<OfflineRowMenuItems
										family={DROPDOWN_TREE_MENU_FAMILY}
										row={row}
										online={online}
										targetsOf={targetsOf}
										onOpenDirectory={onOpenDirectory}
									/>
								</DropdownMenuContent>
							</DropdownMenu>
						</span>
					</div>
				}
			/>
			<ContextMenuContent>
				<OfflineRowMenuItems
					family={CONTEXT_TREE_MENU_FAMILY}
					row={row}
					online={online}
					targetsOf={targetsOf}
					onOpenDirectory={onOpenDirectory}
				/>
			</ContextMenuContent>
		</ContextMenu>
	)
}

interface OfflineMenuActions {
	open: boolean
	// The marked items to retry and to remove, by uuid.
	retry: string[]
	remove: string[]
}

// What a menu on `targets` offers: Open on one row alone, Retry and Remove on the marked items among them.
function menuActionsOf(targets: readonly OfflineListRow[]): OfflineMenuActions {
	const roots = targets.filter(target => target.root)

	return {
		open: targets.length === 1,
		retry: roots.filter(root => root.state === "error").map(rowUuid),
		remove: roots.map(rowUuid)
	}
}

function hasActions(actions: OfflineMenuActions): boolean {
	return actions.open || actions.retry.length > 0 || actions.remove.length > 0
}

// A row's menu, behind a right-click and its ⋯ trigger alike: Open on the row itself, Retry and Remove on the marked
// items among the rows it acts on (the selection it is part of), each one store call. Mounted only while open, so the
// selection is read then.
function OfflineRowMenuItems({
	family,
	row,
	online,
	targetsOf,
	onOpenDirectory
}: {
	family: DirectoryTreeMenuFamily
	row: OfflineListRow
	online: boolean
	targetsOf: (row: OfflineListRow) => OfflineListRow[]
	onOpenDirectory: (row: OfflineListRow) => void
}) {
	const { t } = useTranslation("drive")
	const { Item } = family
	const actions = menuActionsOf(targetsOf(row))

	return (
		<>
			{actions.open ? (
				<Item
					disabled={!opens(row)}
					onClick={() => {
						openRow(row, onOpenDirectory)
					}}
				>
					<ExternalLinkIcon aria-hidden="true" />
					{t("driveActionOpen")}
				</Item>
			) : null}
			{actions.retry.length > 0 ? (
				<Item
					disabled={!online}
					onClick={() => {
						void retryOffline(actions.retry)
					}}
				>
					<RotateCwIcon aria-hidden="true" />
					{t("driveOfflineRetry")}
				</Item>
			) : null}
			{actions.remove.length > 0 ? (
				<Item
					onClick={() => {
						void unmarkOffline(actions.remove)
					}}
				>
					<Trash2Icon aria-hidden="true" />
					{t("driveActionRemoveOffline")}
				</Item>
			) : null}
		</>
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
							onClick={event => {
								// The row's own Retry: it neither selects nor opens the row.
								event.stopPropagation()
								void retryOffline([row.uuid])
							}}
							onDoubleClick={event => {
								event.stopPropagation()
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
