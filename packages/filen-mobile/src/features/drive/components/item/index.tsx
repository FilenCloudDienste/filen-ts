import View from "@/components/ui/view"
import { PressableScale } from "@/components/ui/pressables"
import Menu from "@/features/drive/components/item/menu"
import HighlightOverlay from "@/features/drive/components/item/highlightOverlay"
import Text from "@/components/ui/text"
import type { ListRenderItemInfo } from "@/components/ui/virtualList"
import type { DriveItem } from "@/types"
import Size from "@/features/drive/components/item/size"
import Ionicons from "@expo/vector-icons/Ionicons"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import Date from "@/features/drive/components/item/date"
import ShareEmail from "@/features/drive/components/item/shareEmail"
import { Platform } from "react-native"
import type { DrivePath } from "@/hooks/useDrivePath"
import { cn } from "@filen/shared"
import { Checkbox } from "@/components/ui/checkbox"
import { useRecyclingState } from "@shopify/flash-list"
import Thumbnail from "@/features/drive/components/item/thumbnail"
import { IndicatorBadge } from "@/features/drive/components/item/indicators"
import useDriveItemInteraction from "@/features/drive/hooks/useDriveItemInteraction"
import useDriveItemIndicators from "@/features/drive/hooks/useDriveItemIndicators"
import { driveItemDisplayName } from "@/lib/decryption"
import { useTranslation } from "react-i18next"
import { useIsDriveItemCut } from "@/features/drive/store/useDriveClipboard.store"

const Item = ({
	info,
	drivePath,
	getListItems,
	searchParentPath,
	highlighted
}: {
	info: ListRenderItemInfo<DriveItem>
	drivePath: DrivePath
	getListItems: () => DriveItem[]
	// Cache-search only: the hit's parent path relative to the search root. When non-empty, the
	// row shows the item's full relative path as a third line. Undefined in normal browsing.
	searchParentPath?: string
	// True for the single row "open containing directory" navigated here to reveal, for as long as
	// its tint plays out.
	highlighted?: boolean
}) => {
	const { t } = useTranslation()
	const textForeground = useResolveClassNames("text-foreground")
	const [isMenuOpen, setIsMenuOpen] = useRecyclingState<boolean>(false, [info.item.data.uuid])
	const { onPress, isSelected, disabled, navigateOnly, hasCheckbox, checkbox, verdict } = useDriveItemInteraction({
		info,
		drivePath,
		getListItems
	})
	const { showFavorited, showOffline, isStoredOffline, hasSyncError } = useDriveItemIndicators({
		item: info.item,
		drivePath
	})
	const isCut = useIsDriveItemCut(info.item.data.uuid)

	return (
		<View
			className={cn(
				"w-full h-auto flex-row items-center flex-1",
				Platform.OS === "android" && isMenuOpen
					? drivePath.type === "offline"
						? "bg-background-tertiary"
						: "bg-background-secondary"
					: "bg-transparent",
				disabled && !navigateOnly && "opacity-50"
			)}
		>
			{/* First child so it paints BEHIND the row, which is transparent throughout — the tint
			    reads as a row background rather than a wash over the label and thumbnail. */}
			{highlighted && <HighlightOverlay />}
			{/* A column: iOS's menu puts a view of its own around the row, which only a column stretches to the full
			    width. In a row it is as wide as its content, and a flex-1 child has no width at all. */}
			<Menu
				className="w-full h-auto flex-1 justify-center"
				type="context"
				disabled={!!drivePath.selectOptions}
				isAnchoredToRight={true}
				previewBackground={true}
				item={info.item}
				onCloseMenu={() => setIsMenuOpen(false)}
				onOpenMenu={() => setIsMenuOpen(true)}
				drivePath={drivePath}
				isStoredOffline={isStoredOffline}
				isSelected={isSelected}
				verdict={verdict}
			>
				<View
					className={cn(
						"w-full h-auto flex-row bg-transparent items-center gap-4",
						// The row's gutter moves onto the children on Android so the pressable reaches the row
						// edges — its ripple is masked to its own box, and long-press covers the whole row
						// (see pressables.tsx). iOS has no ripple, so it keeps the gutter here.
						Platform.OS !== "android" && "px-4",
						// Inside the menu, so the lifted context-menu preview shows the cut state too.
						isCut && "opacity-50"
					)}
				>
					{hasCheckbox && (
						<View className={cn("flex-row h-full items-center justify-center bg-transparent shrink-0", Platform.OS === "android" && "pl-4")}>
							<Checkbox
								{...checkbox}
								hitSlop={16}
							/>
						</View>
					)}
					<PressableScale
						className={cn(
							"flex-1 min-w-0 h-auto flex-row gap-4 bg-transparent",
							Platform.OS === "android" && (hasCheckbox ? "pr-4" : "px-4")
						)}
						onPress={onPress}
					>
						<View className="bg-transparent shrink-0 items-center flex-row">
							{showFavorited && (
								<IndicatorBadge
									type="favorited"
									size={14}
									positionClassName="bottom-1 -right-2.5"
									bgClassName="bg-background-tertiary"
								/>
							)}
							{showOffline && (
								<IndicatorBadge
									type="offline"
									size={14}
									positionClassName="bottom-1 -left-2.5"
									bgClassName="bg-background-tertiary"
								/>
							)}
							<Thumbnail
								item={info.item}
								verdict={verdict}
								target={info.target}
								size={{
									icon: 38,
									thumbnail: 38
								}}
							/>
						</View>
						<View className="flex-1 flex-row items-center border-b border-separator py-3 bg-transparent">
							<View className="flex-1 flex-col justify-center gap-0.5 bg-transparent">
								<Text
									numberOfLines={1}
									ellipsizeMode="middle"
									className="text-foreground"
								>
									{driveItemDisplayName(info.item)}
								</Text>
								<Text
									className="text-xs text-muted-foreground"
									numberOfLines={1}
									ellipsizeMode="middle"
								>
									<Date info={info} />
									<Size
										info={info}
										drivePath={drivePath}
									/>
								</Text>
								{searchParentPath !== undefined && searchParentPath.length > 0 && (
									<Text
										className="text-xs text-muted-foreground"
										numberOfLines={1}
										ellipsizeMode="head"
									>
										{`${searchParentPath}/${driveItemDisplayName(info.item)}`}
									</Text>
								)}
								<ShareEmail
									info={info}
									drivePath={drivePath}
								/>
								{hasSyncError && (
									<Text
										className="text-xs text-red-500"
										numberOfLines={1}
										ellipsizeMode="middle"
									>
										{t("offline_sync_failed")}
									</Text>
								)}
							</View>
							{Platform.OS === "android" && !drivePath.selectOptions && (
								<View className="flex-row items-center shrink-0 bg-transparent pl-4">
									<Menu
										type="dropdown"
										isAnchoredToRight={true}
										item={info.item}
										drivePath={drivePath}
										isStoredOffline={isStoredOffline}
										isSelected={isSelected}
										verdict={verdict}
									>
										<View
											className="pl-4 h-full items-center justify-center flex-row bg-transparent"
											accessible={true}
											accessibilityRole="button"
											accessibilityLabel={t("more_actions")}
										>
											<Ionicons
												name="ellipsis-horizontal"
												size={20}
												color={textForeground.color}
											/>
										</View>
									</Menu>
								</View>
							)}
						</View>
					</PressableScale>
				</View>
			</Menu>
		</View>
	)
}

export default Item
