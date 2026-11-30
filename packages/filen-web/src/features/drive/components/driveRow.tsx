import { useTranslation } from "react-i18next"
import { HardDriveDownloadIcon, StarIcon } from "lucide-react"
import { ItemThumbnail } from "@/features/drive/components/itemThumbnail"
import { formatItemSize, formatModifiedDate } from "@/features/drive/lib/format"
import { DriveDropdownMenuContent } from "@/features/drive/components/itemMenu"
import { DRIVE_ACTION_SHORTCUTS } from "@/features/drive/lib/selectionActions"
import { DriveCellContextMenuContent } from "@/features/drive/components/bulkMenu"
import { useDriveItemCell, type DriveItemCellProps } from "@/features/drive/hooks/useDriveItemCell"
import { dropHighlightClass } from "@/features/drive/hooks/useDriveDropTarget"
import { cn } from "@filen/shared"
import { LIST_MODIFIED_COLUMN_CLASS, LIST_NAME_CLASS, LIST_ROW_CLASS, LIST_SIZE_COLUMN_CLASS } from "@/features/drive/lib/listingCells"
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu"
import { DropdownMenu } from "@/components/ui/dropdown-menu"
import { RowMenuTrigger } from "@/components/rowMenuTrigger"
import { ItemLocationLabel } from "@/features/drive/components/itemLocationLabel"
import { useIsAvailableOffline } from "@/features/offline/hooks/useIsAvailableOffline"

// A muted text column beside the name: a search hit's path, a flat listing row's location, a share's counterparty.
const LIST_TRAIL_TEXT_CLASS = "hidden max-w-48 min-w-0 shrink truncate text-xs text-muted-foreground sm:block md:hidden lg:block"

export interface DriveRowProps extends DriveItemCellProps {
	// The virtualizer's offset for this row. A number, not a style object, so the compiled row keeps its
	// memoized menu subtree across listing re-renders that leave the offset alone.
	start: number
	// This directory's resolved bytes from the listing's ONE useDriveDirectorySizes call (never mounted
	// per-row — see directoryListing.tsx), undefined while pending — passed straight through to formatItemSize.
	directorySize: number | undefined
}

export function DriveRow({
	item,
	index,
	total,
	selected,
	active,
	variant,
	start,
	splat,
	searchParentPath,
	directorySize,
	selectedItems,
	onPointerSelect,
	onCursorMove,
	onOpen,
	onDialogAction,
	destinationActions,
	registerRef
}: DriveRowProps) {
	const { t } = useTranslation("drive")
	const availableOffline = useIsAvailableOffline(item)
	const { name, open, dragSource, searchHit, destination, drop, shared, bulkMenu, cut, press } = useDriveItemCell({
		item,
		index,
		variant,
		splat,
		selected,
		selectedItems,
		searchParentPath,
		destinationActions,
		onOpen,
		onCursorMove
	})

	return (
		<ContextMenu>
			{/* render-prop merge onto the SAME role="option" div (see ui/badge.tsx's idiom) rather than a
			new wrapper — ContextMenuTrigger's own onContextMenu/touch handlers merge in alongside the
			row's existing onClick/onDoubleClick/ref (Base UI's mergeProps chains same-name handlers
			instead of overwriting, and merges the ref array), so select/open/roving-tabindex are
			unaffected. The row's own handlers run first, which is how a touch press declines the
			trigger's long-press menu (useTouchLongPress). */}
			<ContextMenuTrigger
				render={
					<div
						ref={el => {
							registerRef(index, el)
							drop.attach(el)
						}}
						role="option"
						aria-selected={selected}
						aria-posinset={index + 1}
						aria-setsize={total}
						tabIndex={active ? 0 : -1}
						style={{
							position: "absolute",
							top: 0,
							left: 0,
							width: "100%",
							transform: `translateY(${String(start)}px)`
						}}
						className={cn(
							LIST_ROW_CLASS,
							"group/row focus-ring-row outline-none select-none not-aria-selected:hover:bg-accent/50 aria-selected:bg-accent aria-selected:text-accent-foreground",
							dropHighlightClass(drop),
							cut && "*:not-data-[slot=dropdown-menu-trigger]:opacity-50"
						)}
						data-cut={cut ? "" : undefined}
						{...press.handlers}
						// Composed, not spread over each other: touch long-presses (press), a mouse or pen drags.
						onPointerDown={event => {
							press.handlers.onPointerDown(event)
							dragSource?.onPointerDown(event)
						}}
						onClick={event => {
							onPointerSelect(index, event, press.pointerType(event))
						}}
						// A touch tap already opened it.
						onDoubleClick={event => {
							if (press.pointerType(event) !== "touch") {
								open()
							}
						}}
						{...drop.handlers}
					>
						<ItemThumbnail
							item={item}
							index={index}
							imgClassName="size-6 shrink-0 rounded-md object-cover"
							iconClassName="size-6 shrink-0"
						/>
						<span className={LIST_NAME_CLASS}>{name}</span>
						{/* These two ride with the Modified column (see directoryListing.tsx's header): their flex
						    base size is their own content width while the name's is 0, so every pixel the card is
						    short comes out of the name first. Non-monotonic on purpose — the card is widest just
						    below md and narrowest just above it, because that is where the shell puts the sidebar
						    back into the row. What they carry stays reachable in the item info dialog. */}
						{searchHit ? (
							<span className={LIST_TRAIL_TEXT_CLASS}>{searchParentPath}</span>
						) : (
							<ItemLocationLabel
								item={item}
								active={active}
								className={LIST_TRAIL_TEXT_CLASS}
							/>
						)}
						{shared ? <span className={LIST_TRAIL_TEXT_CLASS}>{t(shared.labelKey, { name: shared.name })}</span> : null}
						{availableOffline ? (
							<span
								data-offline-badge=""
								title={t("driveAvailableOffline")}
								className="flex shrink-0"
							>
								<HardDriveDownloadIcon
									aria-hidden="true"
									className="size-3.5 shrink-0 text-muted-foreground"
								/>
								<span className="sr-only">{t("driveAvailableOffline")}</span>
							</span>
						) : null}
						{item.data.favorited ? (
							<>
								<StarIcon
									aria-hidden="true"
									className="size-3.5 shrink-0 fill-amber-500 text-amber-500"
								/>
								<span className="sr-only">{t("driveFavorited")}</span>
							</>
						) : null}
						<span className={cn(LIST_SIZE_COLUMN_CLASS, "text-right text-xs text-muted-foreground tabular-nums")}>
							{formatItemSize(item, directorySize)}
						</span>
						<span className={cn(LIST_MODIFIED_COLUMN_CLASS, "text-right text-xs text-muted-foreground")}>
							{formatModifiedDate(item)}
						</span>
						<DropdownMenu>
							<RowMenuTrigger
								label={t("driveItemMenuTrigger")}
								reveal="row"
								// Roving-tabindex-friendly: only the active row's trigger joins the normal Tab
								// sequence, matching the row's own tabIndex — otherwise every visible row would
								// add its own Tab stop, defeating the listbox's one-stop roving pattern.
								tabIndex={active ? 0 : -1}
							/>
							{/* The ⋯ dropdown stays single-item — it is a per-row affordance, and the bulk
							    surface already has its own bar plus the context menu below. */}
							<DriveDropdownMenuContent
								items={[item]}
								variant={variant}
								onDialogAction={onDialogAction}
								searchHit={searchHit}
								onOpen={open}
								destination={destination}
								shortcuts={DRIVE_ACTION_SHORTCUTS}
							/>
						</DropdownMenu>
					</div>
				}
			/>
			<DriveCellContextMenuContent
				bulkMenu={bulkMenu}
				item={item}
				variant={variant}
				selectedItems={selectedItems}
				onDialogAction={onDialogAction}
				searchHit={searchHit}
				onOpen={open}
				destination={destination}
			/>
		</ContextMenu>
	)
}
