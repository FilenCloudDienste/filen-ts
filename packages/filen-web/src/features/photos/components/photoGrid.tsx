import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "react-i18next"
import { SearchXIcon } from "lucide-react"
import { useShallow } from "zustand/shallow"
import { useVirtualList, type Virtualizer } from "@/lib/virtualList"
import { OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { useIsOnline } from "@/lib/useIsOnline"
import { useElementSize } from "@/lib/useElementSize"
import { selectableForSelectAll } from "@/features/drive/lib/selectionFlags"
import { isDriveActionOfflineGated, type DriveActionId } from "@/features/drive/lib/selectionActions"
import type { Options } from "react-hotkeys-hook"
import { reconcileSelectedItems } from "@/features/drive/components/directoryListing.logic"
import { listboxKeyTargetIsInteractive, openOptionContextMenu } from "@/features/drive/lib/listbox"
import { startDownloads } from "@/features/drive/lib/download"
import { runPhotosBulkFavorite } from "@/features/photos/lib/bulkFavorite"
import { photosOffer } from "@/features/photos/lib/itemActions"
import { canCopyToClipboard, shouldHandleClipboardShortcut } from "@/features/drive/lib/clipboard.logic"
import { clipboardShortcutContext, copyToClipboard } from "@/features/drive/lib/clipboard"
import { KEEP_SELECTION_PROPS } from "@/features/drive/lib/clickAway.logic"
import { SearchInput } from "@/features/drive/components/searchInput"
import { type PhotoItem } from "@/features/photos/lib/captureSort"
import { type PhotosListing } from "@/features/photos/queries/photos"
import { EMPTY_PHOTOS_FILTER, isPhotosFilterActive, type PhotosFilter, type PhotosKindFilter } from "@/features/photos/lib/search"
import {
	buildPhotosTimeline,
	formatTimelineMonth,
	gridCellWidth,
	timelineIndexAtPoint,
	timelineMarqueeIndices,
	timelineMonthTarget,
	timelineRowSize,
	type PhotosTimeline
} from "@/features/photos/lib/timeline"
import { usePhotosStore } from "@/features/photos/store/usePhotosStore"
import { photosPointerSelect, photosToggleSelect } from "@/features/photos/lib/pointerSelect"
import { usePhotosFilter } from "@/features/photos/hooks/usePhotosFilter"
import { useTimelineScrollAnchor } from "@/features/photos/hooks/useTimelineScrollAnchor"
import { usePhotosGridNav } from "@/features/photos/hooks/usePhotosGridNav"
import { useMarqueeSelection, type MarqueeRectStore } from "@/features/drive/hooks/useMarqueeSelection"
import { MarqueeRect } from "@/features/drive/components/marqueeRect"
import { useClickAwayDeselect } from "@/features/drive/hooks/useClickAwayDeselect"
import { usePhotosDialogHost } from "@/features/photos/hooks/usePhotosDialogHost"
import { resolveTileClickIntent, previewOpenTarget } from "@/features/photos/components/photoGrid.logic"
import { usePhotosGridDensityQuery } from "@/features/photos/queries/preferences"
import { DEFAULT_DENSITY_INDEX, tileSizeForDensity } from "@/features/photos/lib/gridDensity"
import { columnsForWidth } from "@/features/drive/lib/gridLayout"
import { PhotoTile, type PhotosBulkMenu, type PhotoTileProps } from "@/features/photos/components/photoTile"
import { setThumbnailVisibleSlots } from "@/features/drive/lib/thumbnails"
import { PhotosBulkActionBar } from "@/features/photos/components/bulkActionBar"
import { TimelineScrubber } from "@/features/photos/components/timelineScrubber"
import { Button } from "@/components/ui/button"
import { BULK_BAR_MIN_SELECTION } from "@/components/selectionActionBar"
import { EmptyMessage } from "@/components/emptyMessage"
import { ThumbnailRankContext } from "@/features/drive/lib/thumbnailRank"
import { rowRank } from "@/features/drive/lib/thumbnails.logic"
import { useWindowBarSlot } from "@/features/shell/lib/windowBarSlot"

// Spacer between tiles only, never along the grid's outer edges: CSS grid gap separates columns and
// the virtualizer's gap separates rows. 2px reads as a seam, not as padding.
const GRID_GAP = 2
const GRID_OVERSCAN = 3

const KIND_CHIPS: readonly {
	kind: PhotosKindFilter
	labelKey: "photosFilterAll" | "photosFilterImages" | "photosFilterVideos" | "photosFilterRaw"
}[] = [
	{ kind: "all", labelKey: "photosFilterAll" },
	{ kind: "image", labelKey: "photosFilterImages" },
	{ kind: "video", labelKey: "photosFilterVideos" },
	{ kind: "rawImage", labelKey: "photosFilterRaw" }
]

export interface PhotoGridProps {
	rootUuids: readonly string[]
	listing: PhotosListing
}

export function PhotoGrid({ rootUuids, listing }: PhotoGridProps) {
	const { t, i18n } = useTranslation(["drive", "photos"])
	const isOnline = useIsOnline()
	const windowBarSlot = useWindowBarSlot()
	const densityQuery = usePhotosGridDensityQuery()
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
	const { width: containerWidth, height: containerHeight } = useElementSize(scrollElement)
	const [anchorUuid, setAnchorUuid] = useState<string | null>(null)
	const [filter, setFilter] = useState<PhotosFilter>(EMPTY_PHOTOS_FILTER)
	const language = i18n.language
	const { query, favoritesOnly, kinds, kind, filtered } = usePhotosFilter(listing, filter, language)
	const items = filtered.items
	const selection = usePhotosStore(useShallow(state => state.selectedItems))

	// No hook call among these derivations: the compiler drops the memoization of a value created before a
	// hook call and passed to any call after it, and of every value sharing its scope.

	// Each selected photo as the grid now holds it, not as it was when selected: a rename or favorite
	// replaces it in the grid, never in the selection (see reconcileSelectedItems).
	const selectedItems = reconcileSelectedItems(selection, items)
	const selectedUuids = new Set(selectedItems.map(selected => selected.data.uuid))
	const hasSelection = selectedItems.length > 0
	// The density's tile size only decides how many columns fit; each tile then fills its share of the
	// width after the gaps, and rows are that tall, so no slack is left anywhere.
	const tileSize = tileSizeForDensity(densityQuery.data ?? DEFAULT_DENSITY_INDEX)
	const columns = columnsForWidth(containerWidth, tileSize, GRID_GAP)
	const cellSize = containerWidth > 0 ? gridCellWidth(containerWidth, columns, GRID_GAP) : tileSize
	const timeline = buildPhotosTimeline(filtered.entries, columns, cellSize, GRID_GAP)

	const { handleItemAction, handleBulkDialogAction, openPreview, renderActiveDialog } = usePhotosDialogHost({
		rootUuids,
		selectedItems
	})

	const bulkMenu: PhotosBulkMenu | undefined =
		selectedItems.length > 1 ? { items: selectedItems, onDialogAction: handleBulkDialogAction } : undefined

	// One open path shared by a plain click and Enter.
	function handleOpenAt(index: number): void {
		const target = previewOpenTarget(items, index)

		if (target) {
			openPreview(target.sources, target.index)
		}
	}

	// A fresh set of roots must never inherit the previous set's selection — the store outlives this grid,
	// which the screen remounts per set of roots (so anchor, cursor and search start fresh on their own).
	useEffect(() => {
		usePhotosStore.getState().clearSelectedItems()
	}, [])

	// This grid lays out its own tiles, so it sizes the shared thumbnail objectURL cache itself: the
	// visible rows plus one partial row, the cache's headroom covering the overscan rows either side.
	useEffect(() => {
		setThumbnailVisibleSlots(columns * (Math.ceil(containerHeight / cellSize) + 1))
	}, [columns, cellSize, containerHeight])
	// The virtualized list lives in PhotoGridRows, whose scroll-driven renders it keeps to itself; keyboard
	// navigation reaches its engine through this ref, set in a layout effect before any key event can land.
	const virtualizerRef = useRef<Virtualizer<HTMLDivElement, Element> | null>(null)

	useTimelineScrollAnchor(scrollElement, containerWidth > 0, timeline, items, virtualizerRef)

	// For ThumbnailRankContext: changes only with the timeline, and reads the visible rows when a slot frees.
	const rankThumbnail = (index: number) => rowRank(timeline.rowOfItem[index] ?? 0, virtualizerRef.current?.range ?? null)

	const { safeActiveIndex, handleKeyDown, registerRef, setActive, setCursor, moveTo, resetCursor } = usePhotosGridNav({
		items,
		timeline,
		virtualizer: {
			scrollToIndex: (index, options) => {
				virtualizerRef.current?.scrollToIndex(index, options)
			}
		},
		anchorUuid,
		setAnchorUuid
	})

	// A touch long-press, or a touch tap in selection mode: a Ctrl/Cmd+click's toggle.
	function handleTileToggle(index: number): void {
		const item = items[index]

		if (item) {
			photosToggleSelect(item, setAnchorUuid)
			setActive(index)
		}
	}

	// A right-click outside a selection moves it to that photo, as drive's does. With nothing selected it selects
	// nothing: one selected photo would turn the next click from an open into a select.
	function handleTileRetarget(index: number): void {
		const item = items[index]

		if (item && hasSelection) {
			usePhotosStore.getState().setSelectedItems([item])
			setCursor(index)
		}
	}

	// Plain click opens the viewer (browsing is the grid's whole point); once a selection is active a
	// plain click instead falls through to photosPointerSelect's own plain-click branch (select just this
	// item, or deselect it when it is the whole selection), exactly matching drive's plain-click
	// convention. A modifier click always builds/extends the selection regardless of selection state —
	// see photoGrid.logic.ts's own doc comment on resolveTileClickIntent for the full decision table (a
	// touch tap in selection mode toggles).
	function handleTileClick(index: number, event: MouseEvent<HTMLDivElement>, pointerType: string): void {
		const intent = resolveTileClickIntent(event, hasSelection, pointerType)

		if (intent.kind === "open") {
			// Before the viewer, which closes back onto this tile: the keys go on from the photo it showed.
			setCursor(index)
			handleOpenAt(index)

			return
		}

		if (intent.kind === "toggle") {
			handleTileToggle(index)

			return
		}

		photosPointerSelect(items, anchorUuid, setAnchorUuid, index, event)
		// The cursor follows the click, exactly as drive's own handlePointerSelect moves activeUuid.
		setActive(index)
	}

	// Rubber-band selection over blank grid space — the same hook the drive listing uses, with the
	// timeline's own hit-test (month headers make rows uneven) and photos' selection store injected.
	const marquee = useMarqueeSelection({
		items,
		hitTest: {
			indices: (rect, contentWidth) => timelineMarqueeIndices(rect, timeline, contentWidth),
			indexAtPoint: (x, y, contentWidth) => timelineIndexAtPoint(x, y, timeline, contentWidth)
		},
		selection: {
			read: () => usePhotosStore.getState().selectedItems,
			write: next => {
				usePhotosStore.getState().setSelectedItems(next)
			}
		},
		scrollElement,
		setCursor
	})

	// Drive parity (directoryListing.tsx): a plain click on empty space drops the selection.
	useClickAwayDeselect(selectedItems.length > 0, () => {
		usePhotosStore.getState().clearSelectedItems()
	})

	// The selection actions stand down under any open dialog or menu (OUTSIDE_OVERLAYS), a tile's menu
	// included; the key keeps its default for that layer.
	useAction(
		"photos.selectAll",
		keyboardEvent => {
			keyboardEvent.preventDefault()
			// selectableForSelectAll's undecryptable filter is a no-op here (isPhotoItem's own
			// precondition already excludes undecryptable rows) — reused for the same defense-in-depth
			// reason the drive listing keeps it rather than assuming the invariant holds forever.
			usePhotosStore.getState().setSelectedItems(selectableForSelectAll(items) as PhotoItem[])
		},
		OUTSIDE_OVERLAYS,
		[items]
	)

	useAction(
		"photos.clearSelection",
		() => {
			usePhotosStore.getState().clearSelectedItems()
		},
		OUTSIDE_OVERLAYS
	)

	// A key whose action offline disables is off with it (drive's set), so the palette does not offer it either. Download
	// stays on: its handler keeps Mod+S from the browser's Save Page As.
	function onlineGated(id: DriveActionId): Options {
		return { ...OUTSIDE_OVERLAYS, enabled: isOnline || !isDriveActionOfflineGated(id) }
	}

	// One selected photo or more, as drive's own trash key; under the offline rule the bulk bar's Trash
	// button uses (bulkActionBar.tsx) — a trash has nothing to reach without a connection. preventDefault:
	// Backspace still has a "go back" default in some engines.
	useAction(
		"photos.trash",
		keyboardEvent => {
			keyboardEvent.preventDefault()

			if (selectedItems.length === 0) {
				return
			}

			handleBulkDialogAction("trash")
		},
		onlineGated("trash"),
		[isOnline, selectedItems]
	)

	// Copies the selection onto the drive clipboard, for a paste into a Cloud Drive directory. Photos has
	// no directory to paste into, and no Move, so no paste or cut here. Stands down like drive's own
	// (useDriveClipboard.ts), leaving text copy to the browser.
	useAction(
		"photos.copy",
		keyboardEvent => {
			if (
				!shouldHandleClipboardShortcut(clipboardShortcutContext(keyboardEvent, true)) ||
				!canCopyToClipboard(selectedItems, "drive")
			) {
				return
			}

			keyboardEvent.preventDefault()
			copyToClipboard(selectedItems)
		},
		undefined,
		[selectedItems]
	)

	// Whether the selection's menus offer `id`, enabled: the keys below act where and as the bar does.
	function selectionOffers(id: DriveActionId): boolean {
		return photosOffer(selectedItems, id, isOnline)
	}

	// Drive's mod+s: preventDefault whatever happens, or the browser saves the page. Synchronous, so the save picker
	// keeps this keydown's user gesture.
	useAction(
		"photos.download",
		keyboardEvent => {
			keyboardEvent.preventDefault()

			if (selectionOffers("download")) {
				void startDownloads(selectedItems)
			}
		},
		OUTSIDE_OVERLAYS,
		[selectedItems, isOnline]
	)

	useAction(
		"photos.toggleFavorite",
		keyboardEvent => {
			if (selectionOffers("favorite")) {
				keyboardEvent.preventDefault()
				void runPhotosBulkFavorite(rootUuids, selectedItems)
			}
		},
		onlineGated("favorite"),
		[rootUuids, selectedItems, isOnline]
	)

	useAction(
		"photos.share",
		keyboardEvent => {
			if (selectionOffers("share")) {
				keyboardEvent.preventDefault()
				handleBulkDialogAction("share")
			}
		},
		onlineGated("share"),
		[selectedItems, isOnline]
	)

	// Rename and Info act on the photo under the cursor, as drive's do.
	useAction(
		"photos.rename",
		keyboardEvent => {
			const item = items[safeActiveIndex]

			if (item !== undefined && photosOffer([item], "rename", isOnline)) {
				keyboardEvent.preventDefault()
				handleItemAction("rename", item)
			}
		},
		onlineGated("rename"),
		[items, safeActiveIndex, isOnline]
	)

	useAction(
		"photos.info",
		keyboardEvent => {
			const item = items[safeActiveIndex]

			if (item !== undefined && photosOffer([item], "info", isOnline)) {
				keyboardEvent.preventDefault()
				handleItemAction("info", item)
			}
		},
		OUTSIDE_OVERLAYS,
		[items, safeActiveIndex, isOnline]
	)

	// A changed search or filter shows a different set: the selection, anchor, cursor and scroll position
	// of the old one go. A selection hidden by a filter would otherwise ride along into a bulk trash.
	function updateFilter(update: (prev: PhotosFilter) => PhotosFilter): void {
		setFilter(update)
		usePhotosStore.getState().clearSelectedItems()
		setAnchorUuid(null)
		resetCursor()
		scrollElement?.scrollTo({ top: 0 })
	}

	// The filter chips' keys. A kind's chip shows only while the photos hold more than one kind, and one the photos
	// hold, so its key does only what clicking it could.
	useAction(
		"photos.favoritesFilter",
		() => {
			updateFilter(prev => ({ ...prev, favoritesOnly: !prev.favoritesOnly }))
		},
		OUTSIDE_OVERLAYS,
		[scrollElement]
	)

	function pickKind(next: PhotosKindFilter): void {
		if (kinds.size > 1 && (next === "all" || kinds.has(next))) {
			updateFilter(prev => ({ ...prev, kind: next }))
		}
	}

	useAction(
		"photos.filterAll",
		() => {
			pickKind("all")
		},
		OUTSIDE_OVERLAYS,
		[kinds, scrollElement]
	)

	useAction(
		"photos.filterImages",
		() => {
			pickKind("image")
		},
		OUTSIDE_OVERLAYS,
		[kinds, scrollElement]
	)

	useAction(
		"photos.filterVideos",
		() => {
			pickKind("video")
		},
		OUTSIDE_OVERLAYS,
		[kinds, scrollElement]
	)

	useAction(
		"photos.filterRaw",
		() => {
			pickKind("rawImage")
		},
		OUTSIDE_OVERLAYS,
		[kinds, scrollElement]
	)

	// Scoped to the grid: they act on the focused tile. A tile's ⋯ trigger owns its keys, its native click opening
	// its menu.
	const openRef = useAction(
		"photos.open",
		keyboardEvent => {
			if (listboxKeyTargetIsInteractive(keyboardEvent.target)) {
				return
			}

			keyboardEvent.preventDefault()
			handleOpenAt(safeActiveIndex)
		},
		OUTSIDE_OVERLAYS,
		[items, safeActiveIndex]
	)

	const itemMenuRef = useAction(
		"photos.openItemMenu",
		keyboardEvent => {
			if (openOptionContextMenu(keyboardEvent.target)) {
				keyboardEvent.preventDefault()
			}
		},
		OUTSIDE_OVERLAYS
	)

	function jumpMonth(keyboardEvent: KeyboardEvent, step: 1 | -1): void {
		const target = timelineMonthTarget(safeActiveIndex, timeline, step)

		if (target !== null) {
			keyboardEvent.preventDefault()
			moveTo(target)
		}
	}

	const previousMonthRef = useAction(
		"photos.previousMonth",
		keyboardEvent => {
			jumpMonth(keyboardEvent, -1)
		},
		OUTSIDE_OVERLAYS,
		[items, safeActiveIndex, timeline]
	)

	const nextMonthRef = useAction(
		"photos.nextMonth",
		keyboardEvent => {
			jumpMonth(keyboardEvent, 1)
		},
		OUTSIDE_OVERLAYS,
		[items, safeActiveIndex, timeline]
	)

	return (
		<div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
			<div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 pb-3">
				<SearchInput
					action="photos.search"
					label={t("photos:photosSearch")}
					value={filter.query}
					onChange={next => {
						updateFilter(prev => ({ ...prev, query: next }))
					}}
					onClear={() => {
						updateFilter(prev => ({ ...prev, query: "" }))
					}}
					onFocusList={() => {
						if (items.length > 0) {
							moveTo(safeActiveIndex)
						}
					}}
				/>
				<div
					role="group"
					aria-label={t("photos:photosFilterLabel")}
					className="flex flex-wrap items-center gap-1"
					{...KEEP_SELECTION_PROPS}
				>
					{kinds.size > 1
						? KIND_CHIPS.filter(chip => chip.kind === "all" || kinds.has(chip.kind)).map(chip => (
								<Button
									key={chip.kind}
									variant={kind === chip.kind ? "secondary" : "outline"}
									size="xs"
									className="rounded-full"
									aria-pressed={kind === chip.kind}
									onClick={() => {
										updateFilter(prev => ({ ...prev, kind: chip.kind }))
									}}
								>
									{t(`photos:${chip.labelKey}`)}
								</Button>
							))
						: null}
					<Button
						variant={filter.favoritesOnly ? "secondary" : "outline"}
						size="xs"
						className="rounded-full"
						aria-pressed={filter.favoritesOnly}
						onClick={() => {
							updateFilter(prev => ({ ...prev, favoritesOnly: !prev.favoritesOnly }))
						}}
					>
						{t("photos:photosFilterFavorites")}
					</Button>
				</div>
				{isPhotosFilterActive({ query, kind, favoritesOnly }) ? (
					<span
						role="status"
						className="ml-auto text-xs text-muted-foreground tabular-nums"
					>
						{t("photos:photosResultCount", { count: items.length })}
					</span>
				) : null}
			</div>
			{items.length === 0 ? (
				<div className="flex flex-1 overflow-y-auto">
					<EmptyMessage
						icon={SearchXIcon}
						title={t("photos:photosNoMatchesTitle")}
						description={t("photos:photosNoMatchesBody")}
					>
						<Button
							variant="outline"
							onClick={() => {
								updateFilter(() => EMPTY_PHOTOS_FILTER)
							}}
						>
							{t("photos:photosClearFilters")}
						</Button>
					</EmptyMessage>
				</div>
			) : (
				<div className="flex min-h-0 flex-1">
					<div
						// The scroll container, and where the grid-scoped actions listen.
						ref={element => {
							setScrollElement(element)
							openRef(element)
							itemMenuRef(element)
							previousMonthRef(element)
							nextMonthRef(element)
						}}
						role="listbox"
						aria-multiselectable="true"
						aria-label={t("photos:photosGridLabel")}
						// Drive parity (directoryListing.tsx): the tab stop is the ACTIVE tile's own tabIndex={0},
						// never the container.
						tabIndex={-1}
						// The scrubber beside it is the scrollbar.
						className="min-h-0 min-w-0 flex-1 [scrollbar-width:none] overflow-y-auto [&::-webkit-scrollbar]:hidden"
						onKeyDown={handleKeyDown}
						onPointerDown={marquee.onPointerDown}
					>
						<ThumbnailRankContext value={rankThumbnail}>
							<PhotoGridRows
								scrollElement={scrollElement}
								timeline={timeline}
								items={items}
								rootUuids={rootUuids}
								columns={columns}
								cellSize={cellSize}
								selectedUuids={selectedUuids}
								safeActiveIndex={safeActiveIndex}
								registerRef={registerRef}
								onTileClick={handleTileClick}
								onTileToggle={handleTileToggle}
								onTileRetarget={handleTileRetarget}
								bulkMenu={bulkMenu}
								onItemAction={handleItemAction}
								rectStore={marquee.rectStore}
								virtualizerRef={virtualizerRef}
							/>
						</ThumbnailRankContext>
					</div>
					{scrollElement ? (
						<TimelineScrubber
							timeline={timeline}
							scrollElement={scrollElement}
						/>
					) : null}
				</div>
			)}
			{/* Centred on the whole window (the shell's bar slot, inside the row's drag region), as drive's is. */}
			{selectedItems.length >= BULK_BAR_MIN_SELECTION && windowBarSlot !== null
				? createPortal(
						<div className="max-w-full app-region-no-drag">
							<PhotosBulkActionBar
								rootUuids={rootUuids}
								selectedItems={selectedItems}
								onDialogAction={handleBulkDialogAction}
							/>
						</div>,
						windowBarSlot
					)
				: null}
			{renderActiveDialog()}
		</div>
	)
}

interface PhotoGridRowsProps {
	scrollElement: HTMLDivElement | null
	timeline: PhotosTimeline
	items: PhotoItem[]
	rootUuids: readonly string[]
	columns: number
	cellSize: number
	selectedUuids: ReadonlySet<string>
	safeActiveIndex: number
	registerRef: PhotoTileProps["registerRef"]
	onTileClick: PhotoTileProps["onTileClick"]
	onTileToggle: PhotoTileProps["onTileToggle"]
	onTileRetarget: PhotoTileProps["onTileRetarget"]
	bulkMenu: PhotosBulkMenu | undefined
	onItemAction: PhotoTileProps["onItemAction"]
	rectStore: MarqueeRectStore
	virtualizerRef: RefObject<Virtualizer<HTMLDivElement, Element> | null>
}

// Owns the virtualized list, which re-renders it on every range change while scrolling; split out so those renders
// stay here rather than reaching PhotoGrid.
function PhotoGridRows({
	scrollElement,
	timeline,
	items,
	rootUuids,
	columns,
	cellSize,
	selectedUuids,
	safeActiveIndex,
	registerRef,
	onTileClick,
	onTileToggle,
	onTileRetarget,
	bulkMenu,
	onItemAction,
	rectStore,
	virtualizerRef
}: PhotoGridRowsProps) {
	// Sizes come from the timeline, never from measuring.
	const list = useVirtualList({
		count: timeline.rows.length,
		getScrollElement: () => scrollElement,
		estimateSize: index => {
			const row = timeline.rows[index]

			return row === undefined ? cellSize : timelineRowSize(timeline, row)
		},
		gap: GRID_GAP,
		overscan: GRID_OVERSCAN,
		// Changing with the timeline is what makes the engine read row sizes again (it lays rows out again only when
		// its key function changes); the same function otherwise, so a scroll frame lays out nothing.
		getItemKey: index => timeline.rows[index]?.key ?? index
	})

	useLayoutEffect(() => {
		virtualizerRef.current = list.handle

		return () => {
			virtualizerRef.current = null
		}
	}, [list.handle, virtualizerRef])

	return (
		<div style={{ position: "relative", width: "100%", height: list.totalSize }}>
			{/* The FIRST child of the sized wrapper so it shares the tiles' own content-space origin. */}
			<MarqueeRect store={rectStore} />
			{list.virtualItems.map(virtualRow => {
				const row = timeline.rows[virtualRow.index]

				if (row === undefined) {
					return null
				}

				const rowStyle = {
					position: "absolute",
					top: 0,
					left: 0,
					width: "100%",
					height: virtualRow.size,
					transform: `translateY(${String(virtualRow.start)}px)`
				} as const

				if (row.kind === "header") {
					// Hidden from the listbox's own semantics, which only admit options; each tile still
					// names itself.
					return (
						<div
							key={virtualRow.key}
							aria-hidden="true"
							className="flex items-end px-4 pb-2 text-sm font-medium"
							style={rowStyle}
						>
							{formatTimelineMonth(undefined, row.year, row.month)}
						</div>
					)
				}

				return (
					<div
						key={virtualRow.key}
						style={{
							...rowStyle,
							display: "grid",
							gridTemplateColumns: `repeat(${String(columns)}, minmax(0, 1fr))`,
							gap: GRID_GAP
						}}
					>
						{items.slice(row.start, row.end).map((item, column) => {
							const itemIndex = row.start + column

							return (
								<PhotoTile
									key={item.data.uuid}
									rootUuids={rootUuids}
									item={item}
									index={itemIndex}
									total={items.length}
									selected={selectedUuids.has(item.data.uuid)}
									active={itemIndex === safeActiveIndex}
									registerRef={registerRef}
									onTileClick={onTileClick}
									onTileToggle={onTileToggle}
									onTileRetarget={onTileRetarget}
									bulkMenu={selectedUuids.has(item.data.uuid) ? bulkMenu : undefined}
									onItemAction={onItemAction}
								/>
							)
						})}
					</div>
				)
			})}
		</div>
	)
}
