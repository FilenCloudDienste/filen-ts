import { type MenuButton } from "@/components/ui/menu"
import type { DriveItem } from "@/types"
import type { DrivePath } from "@/hooks/useDrivePath"
import { type TFunction } from "i18next"
import {
	buildDeletePermanentlyButton,
	buildRestoreButton,
	buildRevokeButton,
	buildTrashButton,
	offersTrash
} from "@/features/drive/components/item/menuActionsShared"

// Undecryptable items only support what goes by uuid alone — every other
// action (rename/move/share/download/info/etc.) requires decrypted meta.
// In trash view that is Restore + Delete-permanently, so the user can still
// recover or purge. Elsewhere it is ending the share or link at the root of
// its view, and Trash where the item can be trashed.
export function buildUndecryptableMenuButtons({
	item,
	drivePath,
	isPreview,
	t
}: {
	item: DriveItem
	drivePath: DrivePath
	isPreview?: boolean
	t: TFunction
}): MenuButton[] {
	if (drivePath.type === "trash") {
		return item.type === "file" || item.type === "directory"
			? [buildRestoreButton({ item, t }), buildDeletePermanentlyButton({ item, t })]
			: []
	}

	const revokeButton = buildRevokeButton({ item, drivePath, isPreview, t })

	return [...(revokeButton ? [revokeButton] : []), ...(offersTrash(drivePath, item) ? [buildTrashButton({ item, t })] : [])]
}
