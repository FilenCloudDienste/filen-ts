import { type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { singleOrCountKey } from "@/lib/i18n"
import { useDialogHost } from "@/lib/useDialogHost"
import { type DriveItem } from "@/features/drive/lib/item"
import { type DriveVariant } from "@/features/drive/lib/preferences"
import { renameItem, trashItems, restoreItems, deleteItemsPermanently, disableLinks, emptyTrash } from "@/features/drive/lib/actions"
import { unshareItems } from "@/features/drive/lib/share/actions"
import { notifyIfNameIsHidden } from "@/features/drive/lib/hiddenNameNotice"
import {
	DRIVE_DELETE_PERMANENTLY,
	DRIVE_DISABLE_LINK,
	DRIVE_RESTORE,
	DRIVE_TRASH,
	DRIVE_UNSHARE,
	driveActivity
} from "@/features/drive/lib/activity"
import { type DriveActionDialogKind } from "@/features/drive/lib/selectionActions"
import { MoveTargetDialog } from "@/features/drive/components/moveTargetDialog"
import { ColorDialog } from "@/features/drive/components/colorDialog"
import { ItemDialog, RenameItemDialog } from "@/features/drive/components/itemDialogs"
import { undoTrash } from "@/features/drive/lib/undo"
import { runBulkActivity, type BulkActivitySpec } from "@/lib/activity/activity"
import { PreviewOverlay } from "@/features/preview/components/previewOverlay"
import type { SlideshowSource } from "@/features/preview/lib/slideshowTree"
import { keepPreviewOpenOnNavigate, usePreviewDialogState } from "@/features/preview/hooks/usePreviewDialogState"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import { TypedConfirmDialog } from "@/components/dialogs/typedConfirmDialog"
import { DotFilenConfirmDialog } from "@/features/drive/components/dotFilenConfirmDialog"
import { includesRootDotFilen } from "@/features/drive/lib/dotFilenGuard"
import { stillInTrash } from "@/features/drive/lib/stillInTrash"
import { cachedListing } from "@/features/drive/queries/drive"
import { openDriveDetails } from "@/features/drive/store/useDriveDetailsPanel"
import { DOT_FILEN_DIR_NAME } from "@filen/shared"

// The listing-level dialog host's own state shape: every action's dialog kind plus the trash toolbar's "emptyTrash"
// and the preview. "openAsText" opens the preview instead (handleDialogAction), so it is never a kind of its own.
type ActiveDialogKind = Exclude<DriveActionDialogKind, "openAsText"> | "emptyTrash" | "preview"

interface ActiveDialog {
	kind: ActiveDialogKind
	// For kind:"preview", the frozen pager snapshot taken at open time.
	items: DriveItem[]
	// Only meaningful for kind:"preview" — the opened slot's position within `items`. Every other kind
	// leaves this unset.
	index?: number
	// kind:"preview" opened through "Open as text".
	asText?: boolean
	// kind:"preview" opened from one directory's listing: where a slideshow takes its subdirectories from.
	slideshowSource?: SlideshowSource | undefined
	// kind:"rename" of the root `.filen`: its name was typed, so the rename dialog follows.
	dotFilenConfirmed?: boolean
	// A destination picker (move, copy, extract to) opened from a tree menu level's More…: that level's
	// root-to-directory uuid chain.
	startPath?: readonly string[] | undefined
}

export interface DriveDialogHost {
	isDialogOpen: boolean
	handleDialogAction: (kind: DriveActionDialogKind, items: DriveItem[], startPath?: readonly string[]) => void
	handleEmptyTrash: () => void
	openPreview: (items: DriveItem[], index: number, slideshowSource?: SlideshowSource) => void
	renderActiveDialog: () => ReactNode
}

interface UseDriveDialogHostParams {
	variant: DriveVariant
	// True when this listing would actually hide a dot-prefixed name (the preference AND
	// hiddenFilterAppliesTo) — computed once by the listing, since it already holds both halves.
	hiddenNoticeApplies: boolean
	// The listing: its details panel is where Info goes, the dialog only elsewhere (the sidebar tree's menu).
	infoOpensDetails?: boolean
	// The rows on screen stay listed when their items move, so a preview of them keeps its slots (PreviewOverlayProps).
	keepsMoved?: boolean
}

// One instance of whichever dialog activeDialog.kind names is rendered at a time (renderActiveDialog),
// never more than one. `dialogPending` is shared across the kinds whose async call the HOST itself owns
// (rename/trash/delete/emptyTrash/restoreSelected) — the move/color/versions/info dialogs run their own
// async calls internally and track their own pending state, since each needs more than one shared
// boolean can express (e.g. versions has an independent restore vs. delete-confirm flow).
export function useDriveDialogHost({
	variant,
	hiddenNoticeApplies,
	infoOpensDetails = false,
	keepsMoved = false
}: UseDriveDialogHostParams): DriveDialogHost {
	const { t } = useTranslation(["drive", "common"])
	const { activeDialog, setActiveDialog, dialogPending, isDialogOpen, closeActiveDialog, runDialogOutcome, runBulkDialogActivity } =
		useDialogHost<ActiveDialog>({ keepOpenOnNavigate: keepPreviewOpenOnNavigate })

	const { stepPreview, removeCurrentPreviewItem } = usePreviewDialogState(setActiveDialog, keepsMoved)

	// Opens the preview overlay for a frozen item snapshot at the given position.
	function openPreview(items: DriveItem[], index: number, slideshowSource?: SlideshowSource): void {
		setActiveDialog({ kind: "preview", items, index, slideshowSource })
	}

	// A slideshow's swap of the frozen pager list (its subdirectories' files, and back).
	function replacePreviewItems(items: DriveItem[], index: number): void {
		setActiveDialog(prev => (prev?.kind === "preview" ? { ...prev, items, index } : prev))
	}

	// Every "dialog" entry of the menus, the selection bar and the listing's keys, on the items it was offered for.
	function handleDialogAction(kind: DriveActionDialogKind, items: DriveItem[], startPath?: readonly string[]): void {
		// Just this file, with no pager: the siblings it would page through are the previewable files,
		// which it is not one of.
		if (kind === "openAsText") {
			setActiveDialog({ kind: "preview", items: items.slice(0, 1), index: 0, asText: true })

			return
		}

		if (kind === "info" && infoOpensDetails) {
			openDriveDetails(items)

			return
		}

		// Trash is reversible: it runs at once, its toast offering Undo. Only the root `.filen` asks first.
		if (kind === "trash" && !includesRootDotFilen(items)) {
			void runBulkActivity(trashActivity(items))

			return
		}

		setActiveDialog({ kind, items, startPath })
	}

	function trashActivity(items: DriveItem[]): BulkActivitySpec<DriveItem> {
		return driveActivity(items, DRIVE_TRASH, trashItems, { undo: undoTrash })
	}

	async function handleRenameSubmit(item: DriveItem, value: string): Promise<void> {
		const trimmed = value.trim()

		if (!(await runDialogOutcome(() => renameItem(item, trimmed)))) {
			return
		}

		// A rename has no success feedback of its own either — see newDirectory.tsx's identical call.
		notifyIfNameIsHidden(trimmed, "renamed", hiddenNoticeApplies)
	}

	// Every HOST-owned bulk-dialog confirm (trash/delete/restoreSelected/unshare/disable links) runs as an
	// activity (useDialogHost's runBulkDialogActivity) and prunes the succeeded items from the selection.
	async function handleTrashConfirm(items: DriveItem[]): Promise<void> {
		await runBulkDialogActivity(trashActivity(items))
	}

	async function handleDeleteConfirm(items: DriveItem[]): Promise<void> {
		const targets = stillInTrash(items, variant)

		if (targets.length === 0) {
			closeActiveDialog()

			return
		}

		await runBulkDialogActivity(driveActivity(targets, DRIVE_DELETE_PERMANENTLY, deleteItemsPermanently))
	}

	// A selection's restore CONFIRMS (one item restores directly — see selectionActions.ts's trash entries and
	// driveRestoreSelectedConfirmTitle's own doc comment).
	async function handleRestoreSelectedConfirm(items: DriveItem[]): Promise<void> {
		await runBulkDialogActivity(driveActivity(items, DRIVE_RESTORE, restoreItems))
	}

	// Root-only (see selectionActions.ts's unshare gate) — the sharedIn/sharedOut root-listing patch
	// lives inside unshareItems itself, keyed off the CURRENT variant (this listing's own).
	async function handleUnshareConfirm(items: DriveItem[]): Promise<void> {
		await runBulkDialogActivity(
			driveActivity(items, DRIVE_UNSHARE, (targets, onSettled) => unshareItems(targets, variant, onSettled), {
				prune: "row"
			})
		)
	}

	// Links only (see selectionActions.ts's disableLink gate) — revokes every selected item's
	// public link; disableLinks itself drops each succeeded item from the links listing.
	async function handleDisableLinkConfirm(items: DriveItem[]): Promise<void> {
		await runBulkDialogActivity(driveActivity(items, DRIVE_DISABLE_LINK, disableLinks))
	}

	// Trash toolbar's own trigger — targets the WHOLE trash, never a selection, so unlike
	// every other dialog this carries no items (renderActiveDialog's "emptyTrash" arm never reads
	// activeDialog.items).
	function handleEmptyTrash(): void {
		setActiveDialog({ kind: "emptyTrash", items: [] })
	}

	async function handleEmptyTrashConfirm(): Promise<void> {
		await runDialogOutcome(emptyTrash)
	}

	// The root `.filen` among the items: its typed confirm stands in for the plain one (trash, delete) or comes first
	// (rename). A move confirms when it runs (lib/dnd.ts's performMove, moveTargetDialog.tsx).
	function renderDotFilenConfirm(operation: "trash" | "delete" | "rename", items: DriveItem[], onConfirm: () => void): ReactNode {
		return (
			<DotFilenConfirmDialog
				open
				pending={dialogPending}
				operation={operation}
				multiple={items.length > 1}
				onOpenChange={open => {
					if (!open) {
						closeActiveDialog()
					}
				}}
				onConfirm={onConfirm}
			/>
		)
	}

	// One instance of whichever dialog is active, switching on activeDialog.kind — never more than one
	// mounted at a time.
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

				if (activeDialog.dotFilenConfirmed !== true && includesRootDotFilen(activeDialog.items)) {
					return renderDotFilenConfirm("rename", activeDialog.items, () => {
						setActiveDialog({ ...activeDialog, dotFilenConfirmed: true })
					})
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
			// Reached only for the root `.filen` (handleDialogAction runs any other trash at once).
			case "trash":
				return renderDotFilenConfirm("trash", activeDialog.items, () => {
					void handleTrashConfirm(activeDialog.items)
				})
			case "delete":
				if (includesRootDotFilen(activeDialog.items)) {
					return renderDotFilenConfirm("delete", activeDialog.items, () => {
						void handleDeleteConfirm(activeDialog.items)
					})
				}

				return (
					<ConfirmDialog
						open
						pending={dialogPending}
						title={t("driveDeletePermanentlyConfirmTitle")}
						body={t(
							singleOrCountKey(
								activeDialog.items.length,
								"driveDeletePermanentlyConfirmBodySingle",
								"driveDeletePermanentlyConfirmBody"
							),
							{ count: activeDialog.items.length }
						)}
						confirmLabel={t("driveActionDeletePermanently")}
						cancelLabel={t("common:cancel")}
						destructive
						onOpenChange={open => {
							if (!open) {
								closeActiveDialog()
							}
						}}
						onConfirm={() => {
							void handleDeleteConfirm(activeDialog.items)
						}}
					/>
				)
			case "restoreSelected":
				return (
					<ConfirmDialog
						open
						pending={dialogPending}
						title={t("driveRestoreSelectedConfirmTitle")}
						body={t(
							singleOrCountKey(
								activeDialog.items.length,
								"driveRestoreSelectedConfirmBodySingle",
								"driveRestoreSelectedConfirmBody"
							),
							{ count: activeDialog.items.length }
						)}
						confirmLabel={t("driveActionRestore")}
						cancelLabel={t("common:cancel")}
						onOpenChange={open => {
							if (!open) {
								closeActiveDialog()
							}
						}}
						onConfirm={() => {
							void handleRestoreSelectedConfirm(activeDialog.items)
						}}
					/>
				)
			case "emptyTrash": {
				const phrase = t("driveEmptyTrashTypedConfirmPhrase")
				const body = t("driveEmptyTrashConfirmBody", { phrase })
				// The trash listing is on screen whenever its Empty trash trigger is, so this reads no more than the cache.
				const holdsDotFilen = includesRootDotFilen(cachedListing("trash", null) ?? [])

				return (
					<TypedConfirmDialog
						open
						pending={dialogPending}
						title={t("driveEmptyTrashConfirmTitle")}
						body={holdsDotFilen ? `${body} ${t("driveEmptyTrashDotFilenNote", { name: DOT_FILEN_DIR_NAME })}` : body}
						matchLabel={t("common:confirmationPhrase")}
						matchValue={phrase}
						confirmLabel={t("driveActionEmptyTrash")}
						cancelLabel={t("common:cancel")}
						onOpenChange={open => {
							if (!open) {
								closeActiveDialog()
							}
						}}
						onConfirm={() => {
							void handleEmptyTrashConfirm()
						}}
					/>
				)
			}
			case "move":
				return activeDialog.items.length > 0 ? (
					<MoveTargetDialog
						items={activeDialog.items}
						initialPath={activeDialog.startPath}
						onClose={closeActiveDialog}
					/>
				) : null
			case "color": {
				// Color is offered only where every item is a directory (selectionActions.ts); this narrows that into a type.
				const directories = activeDialog.items.filter(item => item.type === "directory")

				if (directories.length === 0 || directories.length !== activeDialog.items.length) {
					return null
				}

				return (
					<ColorDialog
						directories={directories}
						onClose={closeActiveDialog}
					/>
				)
			}
			case "copy":
			case "versions":
			case "info":
			case "link":
			case "share":
			case "compress":
			case "extract":
			case "extractTo":
			case "addToNewPlaylist":
				return (
					<ItemDialog
						kind={activeDialog.kind}
						items={activeDialog.items}
						variant={variant}
						startPath={activeDialog.startPath}
						onClose={closeActiveDialog}
					/>
				)
			case "unshare":
				// Only ever dispatched for sharedRootDirectory/sharedRootFile arms (selectionActions.ts's root-only gate).
				return (
					<ConfirmDialog
						open
						pending={dialogPending}
						title={t("driveUnshareConfirmTitle")}
						body={t(singleOrCountKey(activeDialog.items.length, "driveUnshareConfirmBodySingle", "driveUnshareConfirmBody"), {
							count: activeDialog.items.length
						})}
						confirmLabel={t("driveActionUnshare")}
						cancelLabel={t("common:cancel")}
						destructive
						onOpenChange={open => {
							if (!open) {
								closeActiveDialog()
							}
						}}
						onConfirm={() => {
							void handleUnshareConfirm(activeDialog.items)
						}}
					/>
				)
			case "disableLink":
				return (
					<ConfirmDialog
						open
						pending={dialogPending}
						title={t("driveLinkDisableSelectedConfirmTitle")}
						body={t(
							singleOrCountKey(
								activeDialog.items.length,
								"driveLinkDisableSelectedConfirmBodySingle",
								"driveLinkDisableSelectedConfirmBody"
							),
							{ count: activeDialog.items.length }
						)}
						confirmLabel={t("driveLinkDisableAction")}
						cancelLabel={t("common:cancel")}
						destructive
						onOpenChange={open => {
							if (!open) {
								closeActiveDialog()
							}
						}}
						onConfirm={() => {
							void handleDisableLinkConfirm(activeDialog.items)
						}}
					/>
				)
			case "preview": {
				const previewIndex = activeDialog.index

				if (previewIndex === undefined) {
					return null
				}

				return (
					<PreviewOverlay
						variant={variant}
						items={activeDialog.items}
						index={previewIndex}
						keepsMoved={keepsMoved}
						onStep={stepPreview}
						onClose={closeActiveDialog}
						onItemRemoved={removeCurrentPreviewItem}
						asText={activeDialog.asText === true}
						slideshowSource={activeDialog.slideshowSource}
						onItemsReplaced={replacePreviewItems}
					/>
				)
			}
		}
	}

	return { isDialogOpen, handleDialogAction, handleEmptyTrash, openPreview, renderActiveDialog }
}
