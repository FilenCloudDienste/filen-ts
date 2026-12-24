import View, { CrossGlassContainerView } from "@/components/ui/view"
import { AnimatedView } from "@/components/ui/animated"
import { useAnimatedStyle, withTiming } from "react-native-reanimated"
import Text from "@/components/ui/text"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { PressableScale } from "@/components/ui/pressables"
import Ionicons from "@expo/vector-icons/Ionicons"
import useDrivePreviewStore from "@/stores/useDrivePreview.store"
import useViewLayout from "@/hooks/useViewLayout"
import { useEffect, Fragment, type ComponentProps } from "react"
import { useTranslation } from "react-i18next"
import { Platform, StyleSheet } from "react-native"
import DriveItemMenu from "@/features/drive/components/item/menu"
import useIsItemStoredOffline from "@/features/offline/hooks/useIsItemStoredOffline"
import { useShallow } from "zustand/shallow"
import { driveItemDisplayName } from "@/lib/decryption"
import { cn } from "@filen/shared"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import Menu from "@/components/ui/menu"
import useOpenExternalLink from "@/hooks/useOpenExternalLink"
import SafeAreaView from "@/components/ui/safeAreaView"
import HeaderScrim, { drivePreviewHeaderAppearance, SCRIM_FADE_DURATION_MS } from "@/components/drivePreview/headerScrim"
import { galleryItemNeedsSniff, galleryItemPreviewType } from "@/components/drivePreview/galleryRenderName"
import { type HeaderVisibilityStyle } from "@/components/drivePreview/gallery"
import logger from "@/lib/logger"

// The plain face (audio previews) has no glass and always draws its icon at 24.
const HeaderIconButton = ({
	name,
	size,
	plain,
	color
}: {
	name: ComponentProps<typeof Ionicons>["name"]
	size: number
	plain: boolean
	color: ComponentProps<typeof Ionicons>["color"]
}) => {
	if (plain) {
		return (
			<View className="size-11 flex-row items-center justify-center bg-transparent rounded-full">
				<Ionicons
					name={name}
					size={24}
					color="white"
				/>
			</View>
		)
	}

	return (
		<CrossGlassContainerView
			className={cn("size-11 flex-row items-center justify-center", Platform.OS === "android" && "bg-zinc-900")}
			theme={Platform.OS === "android" ? "dark" : undefined}
		>
			<Ionicons
				name={name}
				size={size}
				color={color}
			/>
		</CrossGlassContainerView>
	)
}

// The menus take no accessibility props, and Android's makes only its direct child activatable for TalkBack: this
// has to be that child, and names the icon-only button.
const HeaderMenuTrigger = ({ plain, color }: { plain: boolean; color: ComponentProps<typeof Ionicons>["color"] }) => {
	const { t } = useTranslation()

	return (
		<View
			className="bg-transparent"
			accessible={true}
			accessibilityRole="button"
			accessibilityLabel={t("more_actions")}
		>
			<HeaderIconButton
				name="ellipsis-horizontal"
				size={24}
				plain={plain}
				color={color}
			/>
		</View>
	)
}

const GalleryHeader = ({
	animatedStyle,
	goBack
}: {
	// Carries pointerEvents beside the opacity (headerVisibilityStyle): a pointerEvents prop here would compete
	// with the animated value on re-render.
	animatedStyle: ReturnType<typeof useAnimatedStyle<HeaderVisibilityStyle>>
	goBack: () => void
}) => {
	const { t } = useTranslation()
	const insets = useSafeAreaInsets()
	const { onLayout, layout } = useViewLayout()
	const textForeground = useResolveClassNames("text-foreground")
	const openExternalLink = useOpenExternalLink("drivePreview")
	const currentItem = useDrivePreviewStore(useShallow(state => state.currentItem))
	const drivePath = useDrivePreviewStore(useShallow(state => state.drivePath))

	const currentItemPreviewType = currentItem ? galleryItemPreviewType(currentItem) : "unknown"

	// The previews that stay transparent AND scroll text under this header need a backdrop, or the
	// title competes with whatever line is behind it — see headerScrim.
	const { solidHeader, needsScrim, themedTitle, themedIcons } = drivePreviewHeaderAppearance({
		previewType: currentItemPreviewType,
		needsSniff: currentItem !== null && galleryItemNeedsSniff(currentItem),
		platform: Platform.OS
	})
	const plainIcons = currentItemPreviewType === "audio"
	const iconColor = themedIcons ? textForeground.color : "white"
	const bgBackground = useResolveClassNames("bg-background")
	const contentScrolled = useDrivePreviewStore(useShallow(state => state.contentScrolled))

	// The scrim earns its place only once content is actually behind the title, so it fades in on
	// the scrolled crossing rather than being painted from the first frame. Applied to a wrapper
	// NESTED inside the header's own animated opacity, so the two multiply: a header hidden for
	// immersive video cannot show a visible scrim through it.
	const scrimAnimatedStyle = useAnimatedStyle(() => {
		return {
			opacity: withTiming(contentScrolled ? 1 : 0, {
				duration: SCRIM_FADE_DURATION_MS
			})
		}
	}, [contentScrolled])

	const isStoredOffline = useIsItemStoredOffline(currentItem && currentItem.type === "drive" ? currentItem.data : null)

	// The full height this header occupies, on both platforms: the measured row PLUS the top inset its
	// SafeAreaView puts above it. Consumers overlay content under the header and offset by this, so a
	// per-platform meaning meant every one of them had to re-add the inset on iOS — and each did it
	// differently, or not at all.
	useEffect(() => {
		useDrivePreviewStore.getState().setHeaderHeight(layout.height + insets.top)
	}, [layout.height, insets.top])

	return (
		<AnimatedView
			className={cn("absolute top-0 left-0 right-0 z-1000", solidHeader ? "bg-background" : "bg-transparent")}
			style={animatedStyle}
		>
			{needsScrim && (
				<AnimatedView
					style={[StyleSheet.absoluteFill, scrimAnimatedStyle]}
					pointerEvents="none"
				>
					<HeaderScrim color={bgBackground.backgroundColor as string} />
				</AnimatedView>
			)}
			<SafeAreaView
				edges={["top", "left", "right"]}
				className="bg-transparent"
			>
				<View
					className={cn(
						"flex-row items-center px-4 py-3 pt-0 min-h-11 gap-10 justify-between",
						solidHeader ? "bg-background" : "bg-transparent"
					)}
					onLayout={onLayout}
				>
					<PressableScale
						className="size-11 items-center justify-center"
						onPress={goBack}
						hitSlop={10}
						rippleColor="transparent"
						accessibilityRole="button"
						accessibilityLabel={t("close")}
					>
						<HeaderIconButton
							name="close-outline"
							size={30}
							plain={plainIcons}
							color={iconColor}
						/>
					</PressableScale>
					<Text
						className={cn("flex-1 font-semibold text-base text-center", themedTitle ? "text-foreground" : "text-white")}
						numberOfLines={1}
						ellipsizeMode="middle"
					>
						{currentItem ? (currentItem.type === "drive" ? driveItemDisplayName(currentItem.data) : currentItem.data.name) : ""}
					</Text>
					{currentItem && !drivePath?.selectOptions ? (
						<Fragment>
							{currentItem.type === "drive" ? (
								<DriveItemMenu
									type="dropdown"
									item={currentItem.data}
									drivePath={
										drivePath ?? {
											type: "linked",
											uuid: null
										}
									}
									isStoredOffline={isStoredOffline}
									isPreview={true}
									isNoPreviewPage={currentItemPreviewType === "unknown" && !currentItem.unplayable}
								>
									<HeaderMenuTrigger
										plain={plainIcons}
										color={iconColor}
									/>
								</DriveItemMenu>
							) : (
								<Menu
									type="dropdown"
									buttons={[
										{
											id: "openLink",
											title: t("open_link"),
											icon: "openExternal",
											onPress: () => {
												// Routed through the app's single funnel for untrusted links rather than a local
												// copy of the same flow. This site previously had no scheme check at all — it
												// relied on its callers only ever supplying already-validated https URLs.
												openExternalLink(currentItem.data.url).catch(err => {
													logger.error("drivePreview", "failed to open a linked file url", { error: err })
												})
											}
										}
									]}
								>
									<HeaderMenuTrigger
										plain={false}
										color={iconColor}
									/>
								</Menu>
							)}
						</Fragment>
					) : (
						<View className="size-11 flex-row items-center justify-center bg-transparent" />
					)}
				</View>
			</SafeAreaView>
		</AnimatedView>
	)
}

export default GalleryHeader
