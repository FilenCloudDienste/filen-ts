import { useEffect } from "react"
import View, { CrossGlassContainerView } from "@/components/ui/view"
import Text from "@/components/ui/text"
import { AccessibilityInfo, Platform } from "react-native"
import { useTranslation } from "react-i18next"
import { useHeaderHeight } from "expo-router/react-navigation"
import useCameraUploadStore from "@/features/cameraUpload/store/useCameraUpload.store"

// The date pill's row (dateRange.tsx: 8 offset, p-2 around one text-sm leading-5 line): this pill stacks
// below it on the same edge, so the two never meet however narrow the screen, and it stays clear of the
// selection circle in a cell's top-left corner.
const DATE_ROW_HEIGHT = 8 + 36

/**
 * "Waiting for power to upload": camera upload is on with "Only while charging" and its last pass was
 * skipped or stopped off power. `active` is the screen's reading of the config; the store flag is selected
 * here, so only this line re-renders when it changes. Announced once per appearance: a polite live region
 * on Android, an announcement on iOS.
 */
export const WaitingForPower = ({ active }: { active: boolean }) => {
	const { t } = useTranslation()
	const waitingForPower = useCameraUploadStore(state => state.waitingForPower)
	const headerHeight = useHeaderHeight()
	const visible = active && waitingForPower
	const label = t("camera_upload_waiting_for_power")

	useEffect(() => {
		if (visible && Platform.OS === "ios") {
			AccessibilityInfo.announceForAccessibility(label)
		}
	}, [visible, label])

	if (!visible) {
		return null
	}

	return (
		<View
			className="absolute bg-transparent"
			pointerEvents="none"
			accessibilityLiveRegion="polite"
			style={{
				top:
					Platform.select({
						ios: headerHeight,
						default: 0
					}) +
					DATE_ROW_HEIGHT +
					8,
				right: 8,
				maxWidth: "70%",
				zIndex: 100
			}}
		>
			<CrossGlassContainerView className="p-2 items-center justify-center">
				<Text
					className="text-sm text-muted-foreground leading-5"
					numberOfLines={1}
				>
					{label}
				</Text>
			</CrossGlassContainerView>
		</View>
	)
}

export default WaitingForPower
