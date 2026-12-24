import { type MouseEvent } from "react"
import { useTranslation } from "react-i18next"
import { CheckIcon, PlayIcon, StarIcon } from "lucide-react"
import { type DriveActionDialogKind } from "@/features/drive/lib/selectionActions"
import { showVideoBadge } from "@/features/drive/components/driveTile.logic"
import { useFileKindVerdict } from "@/features/drive/hooks/useFileKindVerdict"
import { ItemThumbnail } from "@/features/drive/components/itemThumbnail"
import { DriveContextMenuContent, DriveDropdownMenuContent } from "@/features/drive/components/itemMenu"
import { OfflineTileBadge } from "@/features/offline/components/offlineTileBadge"
import { useIsFileAvailableOffline } from "@/features/offline/hooks/useIsAvailableOffline"
import { patchPhoto } from "@/features/photos/lib/actions"
import { runPhotosBulkFavorite } from "@/features/photos/lib/bulkFavorite"
import { PHOTOS_HIDDEN_ACTION_IDS, PHOTOS_ITEM_SHORTCUTS, photosParentNaming } from "@/features/photos/lib/itemActions"
import { type PhotoItem } from "@/features/photos/lib/captureSort"
import { cn, driveItemName } from "@filen/shared"
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu"
import { DropdownMenu } from "@/components/ui/dropdown-menu"
import { RowMenuTrigger } from "@/components/rowMenuTrigger"
import { useTouchLongPress } from "@/lib/useTouchLongPress"

// A right-click menu over the whole selection.
export interface PhotosBulkMenu {
	items: PhotoItem[]
	onDialogAction: (kind: DriveActionDialogKind, startPath?: readonly string[]) => void
}

export interface PhotoTileProps {
	rootUuids: readonly string[]
	item: PhotoItem
	index: number
	// The grid's full item count — see DriveTile's identical prop (virtualized set size).
	total: number
	selected: boolean
	// The roving-tabindex cursor: exactly one tile carries the grid's single tab stop (drive parity,
	// driveTile.tsx) — its face AND its ⋯ trigger, so tabbing into an unbounded virtualized grid costs
	// one stop, not one per tile.
	active: boolean
	registerRef: (index: number, el: HTMLDivElement | null) => void
	// Fires for every plain/modifier click on the tile's face — photoGrid.tsx's own handleTileClick
	// decides open-vs-select (photoGrid.logic.ts's resolveTileClickIntent) before this ever runs, so by
	// the time it's called the caller has already committed to one outcome; the tile itself stays a
	// dumb dispatcher with no click-intent logic of its own.
	onTileClick: (index: number, event: MouseEvent<HTMLDivElement>, pointerType: string) => void
	// A touch long-press: toggles the tile like a Ctrl/Cmd+click, where a mouse would right-click.
	onTileToggle: (index: number) => void
	// A right-click on a tile outside the selection.
	onTileRetarget: (index: number) => void
	// For the tiles of a selection of two or more only, so the others keep their props as it changes.
	bulkMenu: PhotosBulkMenu | undefined
	onItemAction: (kind: DriveActionDialogKind, item: PhotoItem, startPath?: readonly string[]) => void
}

// Square media tile — mirrors driveTile.tsx's own face/badge composition (thumbnail-or-icon, a
// tinted backdrop, opaque-thumbnail-safe selection ring) but with the favorite badge in the BOTTOM-left
// corner (mobile parity) instead of driveTile's own top-left placement, where the select check is, and
// the offline badge right of it.
export function PhotoTile({
	rootUuids,
	item,
	index,
	total,
	selected,
	active,
	registerRef,
	onTileClick,
	onTileToggle,
	onTileRetarget,
	bulkMenu,
	onItemAction
}: PhotoTileProps) {
	const { t } = useTranslation(["drive", "photos", "common"])
	const verdict = useFileKindVerdict(item.data.uuid)
	const availableOffline = useIsFileAvailableOffline(item.data.uuid)
	const name = driveItemName(item)
	const compressParentNaming = photosParentNaming(rootUuids, t("common:modulePhotos"))
	const press = useTouchLongPress<HTMLDivElement>({
		onLongPress: () => {
			onTileToggle(index)
		},
		onContextMenu: () => {
			if (!selected) {
				onTileRetarget(index)
			}
		}
	})

	return (
		<ContextMenu>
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
						title={name}
						// Fills its grid cell: tiles sit flush, so the focused one is raised to keep its ring above
						// its neighbors.
						className="group/tile relative focus-ring-row outline-none select-none focus-visible:z-10"
						{...press.handlers}
						onClick={event => {
							onTileClick(index, event, press.pointerType(event))
						}}
					>
						{/* What a screen reader calls the tile: with the badges' text as its content, the title no longer names it. */}
						<span className="sr-only">{name}</span>
						<div className="relative flex aspect-square w-full items-center justify-center overflow-hidden bg-muted/40">
							<ItemThumbnail
								item={item}
								index={index}
								imgClassName="size-full object-cover"
								iconClassName="size-14"
							/>
							{/* Above the image, so the inset ring stays inside the tile instead of over its neighbors. */}
							{selected ? <div className="absolute inset-0 bg-background/30 ring-2 ring-ring ring-inset" /> : null}
							{item.data.favorited || availableOffline ? (
								<div className="absolute bottom-1 left-1 flex gap-1">
									{item.data.favorited ? (
										<div className="flex size-6 items-center justify-center rounded-full bg-background/80 shadow-sm">
											<StarIcon
												aria-hidden="true"
												className="size-3.5 fill-amber-500 text-amber-500"
											/>
											<span className="sr-only">{t("driveFavorited")}</span>
										</div>
									) : null}
									{availableOffline ? <OfflineTileBadge /> : null}
								</div>
							) : null}
							{showVideoBadge(item, verdict) ? (
								<div className="absolute right-1 bottom-1 flex size-6 items-center justify-center rounded-full bg-background/80 shadow-sm">
									<PlayIcon
										aria-hidden="true"
										className="size-3 fill-foreground text-foreground"
									/>
									<span className="sr-only">{t("driveVideoItem")}</span>
								</div>
							) : null}
							{/* Shown on hover and keyboard focus too, as the pointer's way to select: a click on it toggles the
							    tile like a Ctrl/Cmd+click. A coarse pointer selects by long-press, so it shows there once selected. */}
							<div
								data-photo-select-check=""
								aria-hidden={selected ? undefined : true}
								className={cn(
									"absolute top-1 left-1 flex size-6 cursor-pointer items-center justify-center rounded-full shadow-sm transition-opacity",
									selected
										? "bg-primary"
										: "border-2 border-white/90 bg-black/20 opacity-0 group-hover/tile:opacity-100 group-focus-visible/tile:opacity-100 pointer-coarse:hidden"
								)}
								onClick={event => {
									event.stopPropagation()
									onTileToggle(index)
								}}
							>
								{selected ? (
									<>
										<CheckIcon
											aria-hidden="true"
											className="size-3.5 text-primary-foreground"
										/>
										<span className="sr-only">{t("driveItemSelected")}</span>
									</>
								) : (
									<CheckIcon
										aria-hidden="true"
										className="size-3.5 text-white"
									/>
								)}
							</div>
							<DropdownMenu>
								<RowMenuTrigger
									label={t("driveItemMenuTrigger")}
									reveal="tile"
									tabIndex={active ? 0 : -1}
								/>
								{/* The ⋯ dropdown stays single-item — see DriveRow's identical note. */}
								<DriveDropdownMenuContent
									items={[item]}
									variant="drive"
									hiddenActionIds={PHOTOS_HIDDEN_ACTION_IDS}
									shortcuts={PHOTOS_ITEM_SHORTCUTS}
									compressParentNaming={compressParentNaming}
									onDialogAction={(kind, _items, startPath) => {
										onItemAction(kind, item, startPath)
									}}
									onFavoriteToggled={updated => {
										patchPhoto(rootUuids, updated)
									}}
								/>
							</DropdownMenu>
						</div>
					</div>
				}
			/>
			<DriveContextMenuContent
				items={bulkMenu?.items ?? [item]}
				variant="drive"
				hiddenActionIds={PHOTOS_HIDDEN_ACTION_IDS}
				shortcuts={PHOTOS_ITEM_SHORTCUTS}
				compressParentNaming={compressParentNaming}
				onDialogAction={(kind, _items, startPath) => {
					if (bulkMenu === undefined) {
						onItemAction(kind, item, startPath)
					} else {
						bulkMenu.onDialogAction(kind, startPath)
					}
				}}
				onFavoriteToggled={updated => {
					patchPhoto(rootUuids, updated)
				}}
				onBulkFavorite={() => {
					if (bulkMenu !== undefined) {
						void runPhotosBulkFavorite(rootUuids, bulkMenu.items)
					}
				}}
			/>
		</ContextMenu>
	)
}
