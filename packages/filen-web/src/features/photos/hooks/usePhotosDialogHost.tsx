import { type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { useDialogHost } from "@/lib/useDialogHost"
import { type DriveActionDialogKind } from "@/features/drive/lib/selectionActions"
import { renamePhotoItem, trashPhotos, patchPhoto } from "@/features/photos/lib/actions"
import { type PhotoItem } from "@/features/photos/lib/captureSort"
import { DRIVE_TRASH, driveActivity } from "@/features/drive/lib/activity"
import { prunePhotoSelection, usePhotosStore } from "@/features/photos/store/usePhotosStore"
import { type DriveItem } from "@/features/drive/lib/item"
import { keepPreviewOpenOnNavigate, usePreviewDialogState } from "@/features/preview/hooks/usePreviewDialogState"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"
import { PHOTOS_HIDDEN_ACTION_IDS, photosParentNaming } from "@/features/photos/lib/itemActions"
import { ItemDialog, RenameItemDialog } from "@/features/drive/components/itemDialogs"
import { undoTrash } from "@/features/drive/lib/undo"
import { runBulkActivity } from "@/lib/activity/activity"

// The photos surface's own dialog kind — narrower than drive's ActiveDialogKind (no move/color/
// unshare/delete/import/emptyTrash/restoreSelected/disableLink/extract: none of those ever reach a photos
// item — see itemActions.ts's own doc comments on what's dropped and why). "preview" is the one addition
// beyond the per-item menu's own seven kinds — opened directly by a tile click, never via
// handleItemAction, mirroring useDriveDialogHost's identical split between menu-dispatched kinds and
// its own dedicated openPreview entry point.
type PhotosDialogKind = "rename" | "copy" | "versions" | "info" | "link" | "share" | "compress" | "preview"

// The preview arm holds the frozen pager snapshot + position usePreviewDialogState folds events into
// — a DriveItem[], since a reconciled rename re-narrows its item.
type ActivePhotosDialog =
	// `startPath`: the copy picker opened from a tree menu level's More… opens at that level.
	| { kind: Exclude<PhotosDialogKind, "preview">; items: PhotoItem[]; startPath?: readonly string[] | undefined }
	| { kind: "preview"; items: DriveItem[]; index: number }

export interface PhotosDialogHost {
	isDialogOpen: boolean
	handleItemAction: (kind: DriveActionDialogKind, item: PhotoItem, startPath?: readonly string[]) => void
	handleBulkDialogAction: (kind: DriveActionDialogKind, startPath?: readonly string[]) => void
	openPreview: (items: DriveItem[], index: number) => void
	renderActiveDialog: () => ReactNode
}

interface UsePhotosDialogHostParams {
	rootUuids: readonly string[]
	selectedItems: PhotoItem[]
}

// The photos-scoped counterpart of drive's useDriveDialogHost, trimmed to the eight dialog kinds the
// photos menu/bar/grid ever dispatch. rename/trash route through this file's own PhotoItem-cache-
// patching wrappers (features/photos/lib/actions.ts); copy/versions/info/link/share/compress/preview
// reuse the EXACT same generic dialog components drive uses unchanged (the two that take the `variant`
// the preview overlay does — the overlay itself and the info dialog — get "drive", see their render-site
// comments), so there is no photos-specific fork of any of them beyond props: the preview's favorite
// patch, and the photos selection pruning plus directory naming the share and compress dialogs take.
export function usePhotosDialogHost({ rootUuids, selectedItems }: UsePhotosDialogHostParams): PhotosDialogHost {
	const { t } = useTranslation("common")
	// Compress (its dialog and the preview's menu) reads directory names from what Photos holds and names a
	// mix of directories after Photos.
	const compressParentNaming = photosParentNaming(rootUuids, t("modulePhotos"))
	const { activeDialog, setActiveDialog, dialogPending, isDialogOpen, closeActiveDialog, runDialogOutcome } =
		useDialogHost<ActivePhotosDialog>({ keepOpenOnNavigate: keepPreviewOpenOnNavigate })

	// A removal from the preview patches no photos listing: a remote move can keep the photo under the
	// root, while the server's echo of a trash or delete drops it from the listing without a walk
	// (invalidatePhotosListing). Only the open pager itself converges here. A moved photo keeps its slot: one that
	// left the root still exists, and leaves the grid behind the viewer with its next walk.
	const { stepPreview, removeCurrentPreviewItem } = usePreviewDialogState(setActiveDialog, true)

	// Opens the preview overlay for a frozen item snapshot at the given position — called from the
	// grid's own tile click handler with the whole sorted media set, never
	// scoped to a smaller sibling list the way drive's audio-exclusion dance needs (a photos listing is
	// already image/video-only by construction).
	function openPreview(items: DriveItem[], index: number): void {
		setActiveDialog({ kind: "preview", items, index })
	}

	// selectionActions.ts's DriveActionDialogKind is wider than PhotosDialogKind (drive's own menu can
	// dispatch move/color/unshare/delete/import too) — a photos item under PHOTOS_HIDDEN_ACTION_IDS never
	// gets a descriptor carrying one of those, so this narrows defensively and no-ops rather than
	// widening the type.
	function handleItemAction(kind: DriveActionDialogKind, item: PhotoItem, startPath?: readonly string[]): void {
		if (
			kind !== "rename" &&
			kind !== "copy" &&
			kind !== "versions" &&
			kind !== "info" &&
			kind !== "link" &&
			kind !== "share" &&
			kind !== "compress"
		) {
			if (kind === "trash") {
				trash([item])
			}

			return
		}

		setActiveDialog({ kind, items: [item], startPath })
	}

	function handleBulkDialogAction(kind: DriveActionDialogKind, startPath?: readonly string[]): void {
		if (kind === "trash") {
			trash(selectedItems)

			return
		}

		if (kind !== "copy" && kind !== "share" && kind !== "compress") {
			return
		}

		setActiveDialog({ kind, items: selectedItems, startPath })
	}

	// What a share succeeded on, or a compress is to remove, leaves the photos selection, not drive's.
	function pruneSelection(uuids: string[]): void {
		usePhotosStore.getState().removeFromSelection(uuids)
	}

	async function handleRenameSubmit(item: PhotoItem, value: string): Promise<void> {
		await runDialogOutcome(() => renamePhotoItem(rootUuids, item, value.trim()))
	}

	// Reversible, so it runs at once with Undo on its toast. A restored photo rejoins the grid with the restore's echo.
	function trash(items: PhotoItem[]): void {
		void runBulkActivity(
			driveActivity(items, DRIVE_TRASH, (targets, onSettled) => trashPhotos(rootUuids, targets, onSettled), {
				prune: prunePhotoSelection,
				undo: undoTrash
			})
		)
	}

	function renderActiveDialog(): ReactNode {
		if (!activeDialog) {
			return null
		}

		switch (activeDialog.kind) {
			case "rename": {
				const item = activeDialog.items[0]

				if (!item) {
					return null
				}

				return (
					<RenameItemDialog
						item={item}
						pending={dialogPending}
						onClose={closeActiveDialog}
						onSubmit={value => {
							void handleRenameSubmit(item, value)
						}}
					/>
				)
			}
			case "copy":
			case "versions":
			case "info":
			case "link":
			case "share":
			case "compress":
				return (
					<ItemDialog
						kind={activeDialog.kind}
						items={activeDialog.items}
						startPath={activeDialog.startPath}
						// A photos item is always an owned, non-trashed file under the user's own drive, so it
						// carries no sharing counterparty row, and a compress may remove it afterwards.
						variant="drive"
						onClose={closeActiveDialog}
						onShared={pruneSelection}
						onSourcesDisposing={pruneSelection}
						compressParentNaming={compressParentNaming}
					/>
				)
			case "preview":
				return (
					<PreviewOverlay
						// A photos item is always an owned, non-trashed file under the user's own drive — the
						// same descriptor set + editable/download gating "drive" resolves for a normal listing
						// is exactly right here too (see PreviewOverlayProps' own doc comment: the overlay is
						// reused entirely as shipped, no photos-specific variant).
						variant="drive"
						items={activeDialog.items}
						index={activeDialog.index}
						keepsMoved
						onStep={stepPreview}
						onClose={closeActiveDialog}
						onItemRemoved={removeCurrentPreviewItem}
						onFavoriteToggled={item => {
							patchPhoto(rootUuids, item)
						}}
						hiddenMenuActionIds={PHOTOS_HIDDEN_ACTION_IDS}
						compressParentNaming={compressParentNaming}
						onSourcesDisposing={pruneSelection}
					/>
				)
		}
	}

	return { isDialogOpen, handleItemAction, handleBulkDialogAction, openPreview, renderActiveDialog }
}
