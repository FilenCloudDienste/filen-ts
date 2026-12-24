import View from "@/components/ui/view"
import { type DriveItemFileExtracted } from "@/types"
import { type ListRenderItemInfo } from "@/components/ui/virtualList"
import { type ViewStyle } from "react-native"
import { cn } from "@filen/shared"
import { getDriveItemPreviewType } from "@/lib/previewType"
import Thumbnail from "@/features/drive/components/item/thumbnail"
import Ionicons from "@expo/vector-icons/Ionicons"
import useIsItemStoredOffline from "@/features/offline/hooks/useIsItemStoredOffline"
import { PressableOpacity } from "@/components/ui/pressables"
import { type DrivePath } from "@/hooks/useDrivePath"
import Menu from "@/features/drive/components/item/menu"
import useDrivePreviewStore from "@/stores/useDrivePreview.store"
import useDriveStore, { isUuidSelected } from "@/features/drive/store/useDrive.store"
import { IndicatorBadge } from "@/features/drive/components/item/indicators"
import useFileKindVerdict from "@/hooks/useFileKindVerdict"
import { driveItemDisplayName } from "@/lib/decryption"

function VideoIndicator() {
	return (
		<View className="bg-transparent flex-row items-center justify-center absolute bottom-0.5 right-0.5 z-10">
			<View className="bg-white rounded-full p-0.5 flex-row items-center justify-center">
				<Ionicons
					name="play"
					size={13}
					color="black"
				/>
			</View>
		</View>
	)
}

export const Photo = ({
	info,
	size,
	drivePath,
	getListItems
}: {
	info: ListRenderItemInfo<DriveItemFileExtracted>
	size: number
	drivePath: DrivePath
	getListItems: () => DriveItemFileExtracted[]
}) => {
	const verdict = useFileKindVerdict(info.item.data.uuid) ?? null
	const previewType = getDriveItemPreviewType(info.item, verdict)
	const isSelected = useDriveStore(state => isUuidSelected(state.selectedItems, info.item.data.uuid))
	const arePhotosSelected = useDriveStore(state => state.selectedItems.length > 0)

	const isStoredOffline = useIsItemStoredOffline(info.item)

	const viewStyle: ViewStyle = {
		width: size,
		height: size
	}

	const onPress = () => {
		// In selection mode, tap toggles. Else open the preview.
		if (arePhotosSelected) {
			useDriveStore.getState().toggleSelectedItem(info.item)

			return
		}

		// items must be the isPhotoGridItem-filtered grid; the store's photos branch does not re-filter.
		useDrivePreviewStore.getState().open({
			initialItem: {
				type: "drive",
				data: {
					item: info.item,
					drivePath
				}
			},
			items: getListItems().map(item => ({
				type: "drive",
				data: item
			}))
		})
	}

	return (
		<View
			style={viewStyle}
			className="p-px"
		>
			<Menu
				style={viewStyle}
				type="context"
				isAnchoredToRight={true}
				previewBackground={true}
				item={info.item}
				drivePath={drivePath}
				isStoredOffline={isStoredOffline}
				isSelected={isSelected}
				verdict={verdict}
			>
				<View style={viewStyle}>
					<PressableOpacity
						className={cn("items-center justify-center flex-1 overflow-hidden", isSelected && "opacity-60")}
						onPress={onPress}
						style={viewStyle}
						// The thumbnail fills the cell, so Android's background-layer ripple would never be
						// seen behind it (see pressables.tsx).
						foreground={true}
						accessibilityRole="button"
						accessibilityLabel={driveItemDisplayName(info.item)}
						// Never undefined: Android then keeps the last state, on recycled cells too.
						accessibilityState={arePhotosSelected ? { selected: isSelected } : {}}
					>
						{previewType === "video" && <VideoIndicator />}
						{info.item.type === "file" && info.item.data.favorited && (
							<IndicatorBadge
								type="favorited"
								size={13}
								positionClassName="bottom-0.5 left-0.5"
								bgClassName="bg-white"
							/>
						)}
						{isStoredOffline && (
							<IndicatorBadge
								type="offline"
								size={13}
								positionClassName="top-0.5 right-0.5"
								bgClassName="bg-background-secondary"
							/>
						)}
						{arePhotosSelected && (
							<View
								className={cn(
									"size-5 absolute top-0.5 left-0.5 z-10 flex-row items-center justify-center rounded-full",
									isSelected ? "bg-blue-500" : "bg-black/40 border border-white"
								)}
							>
								{isSelected && (
									<Ionicons
										name="checkmark"
										size={14}
										color="white"
									/>
								)}
							</View>
						)}
						<Thumbnail
							item={info.item}
							verdict={verdict}
							target={info.target}
							contentFit="cover"
							size={{
								icon: size / 2,
								thumbnail: size - 2
							}}
						/>
					</PressableOpacity>
				</View>
			</Menu>
		</View>
	)
}

export default Photo
