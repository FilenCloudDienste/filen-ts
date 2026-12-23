import { confirmedAction } from "@/lib/confirmedAction"
import type { DriveItem } from "@/types"
import type { DrivePath } from "@/hooks/useDrivePath"
import { type MenuButton } from "@/components/ui/menu"
import { type TFunction } from "i18next"
import { runWithLoading } from "@/components/ui/fullScreenLoadingModal"
import drive from "@/features/drive/drive"
import alerts from "@/lib/alerts"
import logger from "@/lib/logger"
import { isFileItem } from "@/features/drive/driveSelectors"
import { confirmDotFilenOperation, isRootDotFilenItem, type DotFilenOperation } from "@/features/drive/dotFilenGuard"

// Shared shape for confirmed destructive drive actions (trash / delete / remove
// offline / remove share / stop sharing / disable link): prompt → guard cancel →
// runWithLoading(action) → guard failure → optionally pop back when we just purged
// a file we may be previewing. Returns the onPress handler. Mirrors notes'
// `confirmedNoteAction`.
export function confirmedDriveAction({
	item,
	promptTitle,
	promptMessage,
	promptOkText,
	promptDestructive = true,
	action,
	dismissOnSuccess,
	dotFilenOperation
}: {
	item: DriveItem
	promptTitle: string
	promptMessage: string
	promptOkText: string
	// The plain `trash` action (buildTrashButton) is the one site that omits destructive
	// styling on the alert itself — default true preserves the destructive look everywhere else.
	promptDestructive?: boolean
	// Return value is awaited then discarded (matches the original `await drive.X(...)`).
	action: () => Promise<unknown>
	// When true and the purged item is a previewable file, pop back (closes the
	// file preview / detail route sitting on top). Call sites set this from their
	// preview context — see `isPreview` in createMenuButtons.
	dismissOnSuccess: boolean
	// The root `.filen` is confirmed by typing its name instead (dotFilenGuard.ts).
	dotFilenOperation?: DotFilenOperation
}): () => Promise<void> {
	const operation = dotFilenOperation !== undefined && isRootDotFilenItem(item) ? dotFilenOperation : undefined

	return confirmedAction({
		promptTitle,
		promptMessage,
		promptOkText,
		promptDestructive,
		action,
		// Only files are previewed (a directory tap navigates into it), so the dismiss
		// targets any previewable file type — including the shared* variants opened from
		// the sharedIn/sharedOut/links galleries (the old `type === "file"` check missed those).
		dismiss: dismissOnSuccess ? () => isFileItem(item) : undefined,
		confirm: operation === undefined ? undefined : () => confirmDotFilenOperation(operation, [item])
	})
}

// Trash / restore / delete-permanently are shared by the decryptable and undecryptable menus.
// All three emit driveItemRemoved, which the gallery's own subscriber acts on — advancing to a
// neighbour, or popping (once) when it was the last previewed item. So they never self-pop
// (dismissOnSuccess: false): a second pop double-navigated past a single-item preview and closed
// a multi-item gallery instead of advancing.

// By item type too: drive.trash rejects the shared variants the Shared Out rows are.
export function offersTrash(drivePath: DrivePath, item: DriveItem): boolean {
	return (
		(item.type === "file" || item.type === "directory") &&
		drivePath.type !== "trash" &&
		drivePath.type !== "sharedIn" &&
		drivePath.type !== "offline" &&
		drivePath.type !== "linked"
	)
}

export function buildTrashButton({ item, t }: { item: DriveItem; t: TFunction }): MenuButton {
	return {
		id: "trash",
		requiresOnline: true,
		title: t("trash"),
		icon: "trash",
		destructive: true,
		onPress: confirmedDriveAction({
			item,
			promptTitle: t("trash_item"),
			promptMessage: t("confirm_trash"),
			promptOkText: t("trash"),
			// Trash is recoverable, so its confirm alert is the one not styled destructive.
			promptDestructive: false,
			action: () => drive.trash({ item }),
			dismissOnSuccess: false,
			dotFilenOperation: "trash"
		})
	}
}

export function buildRestoreButton({ item, t }: { item: DriveItem; t: TFunction }): MenuButton {
	return {
		id: "restore",
		requiresOnline: true,
		title: t("restore"),
		icon: "restore",
		onPress: async () => {
			const result = await runWithLoading(async () => {
				await drive.restore({
					item
				})
			})

			if (!result.success) {
				logger.error("drive", "restore failed", { error: result.error, uuid: item.data.uuid })
				alerts.error(result.error)
			}
		}
	}
}

export function buildDeletePermanentlyButton({ item, t }: { item: DriveItem; t: TFunction }): MenuButton {
	return {
		id: "deletePermanently",
		requiresOnline: true,
		title: t("delete_permanently"),
		icon: "delete",
		destructive: true,
		onPress: confirmedDriveAction({
			item,
			promptTitle: t("delete_permanently"),
			promptMessage: t("confirm_delete_permanently"),
			promptOkText: t("delete_permanently"),
			action: () => drive.deletePermanently({ item }),
			dismissOnSuccess: false,
			dotFilenOperation: "delete"
		})
	}
}

// Remove share / Stop sharing / Disable public link: the one action that ends the share or link a root row
// stands for, or null below the root and for item types the call rejects. All three go by uuid, so the
// undecryptable menu offers them too. None emits driveItemRemoved, so the preview has to pop itself.
export function buildRevokeButton({
	item,
	drivePath,
	isPreview,
	t
}: {
	item: DriveItem
	drivePath: DrivePath
	isPreview?: boolean
	t: TFunction
}): MenuButton | null {
	if (drivePath.uuid) {
		return null
	}

	const dismissOnSuccess = isPreview === true
	const isShare = item.type === "sharedRootDirectory" || item.type === "sharedRootFile" || item.type === "sharedFile"

	if (drivePath.type === "sharedIn" && isShare) {
		return {
			id: "removeShare",
			requiresOnline: true,
			title: t("remove_share"),
			icon: "delete",
			destructive: true,
			onPress: confirmedDriveAction({
				item,
				promptTitle: t("remove_share"),
				promptMessage: t("confirm_remove_share"),
				promptOkText: t("remove_share"),
				action: () => drive.removeShare({ item }),
				dismissOnSuccess
			})
		}
	}

	if (drivePath.type === "sharedOut" && isShare) {
		return {
			id: "stopSharing",
			requiresOnline: true,
			title: t("stop_sharing"),
			icon: "delete",
			destructive: true,
			onPress: confirmedDriveAction({
				item,
				promptTitle: t("stop_sharing"),
				promptMessage: t("confirm_stop_sharing"),
				promptOkText: t("stop_sharing"),
				action: () => drive.removeShare({ item }),
				dismissOnSuccess
			})
		}
	}

	if (drivePath.type === "links" && (item.type === "file" || item.type === "directory")) {
		return {
			id: "disablePublicLink",
			requiresOnline: true,
			title: t("disable_public_link"),
			icon: "delete",
			destructive: true,
			onPress: confirmedDriveAction({
				item,
				promptTitle: t("disable_public_link"),
				promptMessage: t("confirm_disable_public_link"),
				promptOkText: t("disable"),
				action: () => drive.disablePublicLink({ item }),
				dismissOnSuccess
			})
		}
	}

	return null
}
