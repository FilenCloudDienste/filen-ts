import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import View, { CrossGlassContainerView } from "@/components/ui/view"
import { PressableScale } from "@/components/ui/pressables"
import Ionicons from "@expo/vector-icons/Ionicons"
import { useTranslation } from "react-i18next"
import { type AccessibilityProps } from "react-native"

// Spread because pressto leaves it out of its prop type, although it does reach native through the prop spread.
const HIDDEN_FROM_TALKBACK = {
	importantForAccessibility: "no-hide-descendants"
} satisfies AccessibilityProps

const EllipsisMenuTrigger = () => {
	const { t } = useTranslation()
	const textForeground = useResolveClassNames("text-foreground")

	// On Android the menu makes only its direct child open it for TalkBack, so the outermost view carries the name. The
	// pressable is clickable by itself there and would be a second, unnamed stop that doesn't open the menu.
	return (
		<View
			className="bg-transparent"
			accessible={true}
			accessibilityRole="button"
			accessibilityLabel={t("more_actions")}
		>
			<CrossGlassContainerView>
				<PressableScale
					className="size-9 items-center justify-center"
					rippleColor="transparent"
					accessible={false}
					{...HIDDEN_FROM_TALKBACK}
				>
					<Ionicons
						name="ellipsis-horizontal"
						size={20}
						color={textForeground.color}
					/>
				</PressableScale>
			</CrossGlassContainerView>
		</View>
	)
}

export default EllipsisMenuTrigger
