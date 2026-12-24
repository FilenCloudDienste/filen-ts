import View, { KeyboardStickyView, CrossGlassContainerView } from "@/components/ui/view"
import { useKeyboardState, KeyboardController } from "react-native-keyboard-controller"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import Ionicons from "@expo/vector-icons/Ionicons"
import { useSafeAreaInsets } from "react-native-safe-area-context"
import { PressableScale } from "@/components/ui/pressables"
import alerts from "@/lib/alerts"
import logger from "@/lib/logger"
import { useTranslation } from "react-i18next"

const Toolbar = () => {
	const { t } = useTranslation()
	const keyboardState = useKeyboardState()
	const textPrimary = useResolveClassNames("text-primary")

	const onPress = () => {
		if (!keyboardState.isVisible) {
			return
		}

		KeyboardController.dismiss().catch(err => {
			logger.error("notes", "keyboard dismiss failed", { error: err })
			alerts.error(err)
		})
	}

	const insets = useSafeAreaInsets()

	if (!keyboardState.isVisible) {
		return null
	}

	return (
		<KeyboardStickyView>
			<View
				className="absolute z-50 bg-transparent"
				style={{
					bottom: 16,
					right: 16 + insets.right
				}}
			>
				<CrossGlassContainerView className="items-center justify-center rounded-full size-11">
					<PressableScale
						rippleColor="transparent"
						onPress={onPress}
						hitSlop={32}
						accessibilityRole="button"
						accessibilityLabel={t("hide_keyboard")}
					>
						<Ionicons
							name="checkmark"
							size={24}
							color={textPrimary.color}
						/>
					</PressableScale>
				</CrossGlassContainerView>
			</View>
		</KeyboardStickyView>
	)
}

export default Toolbar
