import type { ListRenderItemInfo } from "@/components/ui/virtualList"
import type { DriveItem, DriveItemFileExtracted } from "@/types"
import type { DrivePath } from "@/hooks/useDrivePath"
import useDriveStore, { isDriveItemInSelection } from "@/features/drive/store/useDrive.store"
import useDriveSelectStore, { selectDriveSelectSelection } from "@/features/drive/store/useDriveSelect.store"
import useDrivePreviewStore from "@/stores/useDrivePreview.store"
import type { GalleryItemTagged } from "@/components/drivePreview/gallery"
import { getDriveItemPreviewType } from "@/lib/previewType"
import {
	isDriveItemDisabled,
	isDriveItemNavigateOnly,
	nextDriveSelectSelection,
	resolveDriveNavigationTarget,
	isFileItem,
	driveItemHasLeadingCheckbox
} from "@/features/drive/driveSelectors"
import { router } from "@/lib/router"
import useFileKindVerdict from "@/hooks/useFileKindVerdict"
import { type ContentVerdict } from "@filen/shared"

// The files to page through, each once: the gallery keys its pages by uuid, and the shared roots list a file once per
// counterpart. The pressed file's page is the pressed row.
function previewItems(listItems: DriveItem[], pressed: DriveItemFileExtracted): GalleryItemTagged[] {
	const seen = new Set<string>()
	const items: GalleryItemTagged[] = []

	for (const item of listItems) {
		if (!isFileItem(item) || seen.has(item.data.uuid)) {
			continue
		}

		seen.add(item.data.uuid)
		items.push({
			type: "drive",
			data: item.data.uuid === pressed.data.uuid ? pressed : item
		})
	}

	return items
}

export default function useDriveItemInteraction({
	info,
	drivePath,
	getListItems
}: {
	info: ListRenderItemInfo<DriveItem>
	drivePath: DrivePath
	getListItems: () => DriveItem[]
}): {
	onPress: () => void
	isSelected: boolean
	disabled: boolean
	navigateOnly: boolean
	hasCheckbox: boolean
	// The file's content verdict, followed for the row's icon, thumbnail and menu; null for none or a directory.
	verdict: ContentVerdict | null
	checkbox: {
		value: boolean
		onValueChange: (() => void) | undefined
		color: "transparent" | undefined
	}
} {
	const isSelected = useDriveStore(state => isDriveItemInSelection(state.selectedItems, info.item))
	const areDriveItemsSelected = useDriveStore(state => state.selectedItems.length > 0)
	const selectSessionId = drivePath.selectOptions?.id
	const isSelectedFromDriveSelect = useDriveSelectStore(state =>
		selectDriveSelectSelection(state, selectSessionId).some(i => i.data.uuid === info.item.data.uuid && i.type === info.item.type)
	)
	const verdict = useFileKindVerdict(isFileItem(info.item) ? info.item.data.uuid : null) ?? null
	const previewType = isFileItem(info.item) ? getDriveItemPreviewType(info.item, verdict) : null

	const disabled = isDriveItemDisabled({
		item: info.item,
		drivePath,
		previewType
	})

	const navigateOnly = isDriveItemNavigateOnly({
		item: info.item,
		drivePath,
		disabled
	})

	const onPressSelectForDriveSelect = () => {
		if (disabled) {
			return
		}

		if (drivePath.selectOptions && drivePath.selectOptions.intention === "select") {
			const selectionType = drivePath.selectOptions.type

			useDriveSelectStore.getState().setSelectedItems(drivePath.selectOptions.id, prev =>
				nextDriveSelectSelection({
					prev,
					item: info.item,
					type: selectionType
				})
			)

			return
		}
	}

	const onPress = () => {
		// Undecryptable items have no meaningful preview or navigation target —
		// suppress the open intent so the row stays inert. With a selection active
		// the row and its checkbox still toggle it; never from a picker.
		if (info.item.data.undecryptable) {
			if (!drivePath.selectOptions && areDriveItemsSelected) {
				useDriveStore.getState().toggleSelectedItem(info.item)
			}

			return
		}

		if (disabled && !navigateOnly) {
			return
		}

		if (!navigateOnly) {
			if (isSelectedFromDriveSelect) {
				onPressSelectForDriveSelect()

				return
			}

			// In a select-intention picker, tapping a file row/tile toggles the pick —
			// opening a preview here would hijack the selection flow. Must run before the
			// areDriveItemsSelected branch so a lingering in-drive multi-select can't
			// swallow picker taps into the wrong store. Directories keep navigating;
			// their pick affordance is the checkbox.
			if (drivePath.selectOptions?.intention === "select" && isFileItem(info.item)) {
				onPressSelectForDriveSelect()

				return
			}

			if (areDriveItemsSelected) {
				useDriveStore.getState().toggleSelectedItem(info.item)

				return
			}

			if (isFileItem(info.item)) {
				useDrivePreviewStore.getState().open({
					initialItem: {
						type: "drive",
						data: {
							item: info.item,
							drivePath
						}
					},
					items: previewItems(getListItems(), info.item)
				})

				return
			}
		}

		const navigationTarget = resolveDriveNavigationTarget({
			item: info.item,
			drivePath
		})

		if (navigationTarget) {
			router.push(navigationTarget)

			return
		}
	}

	// The picker's checkbox is disabled-gated in value, handler and colour; the bulk one is not.
	const checkbox = drivePath.selectOptions
		? {
				value: disabled ? false : isSelectedFromDriveSelect,
				onValueChange: disabled ? undefined : onPressSelectForDriveSelect,
				color: disabled ? ("transparent" as const) : undefined
			}
		: {
				value: isSelected,
				onValueChange: onPress,
				color: undefined
			}

	return {
		onPress,
		isSelected,
		disabled,
		navigateOnly,
		hasCheckbox: driveItemHasLeadingCheckbox({ drivePath, areDriveItemsSelected }),
		checkbox,
		verdict
	}
}
