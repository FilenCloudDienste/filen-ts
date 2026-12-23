import { ActivityIndicator, type StyleProp, type ViewStyle } from "react-native"
import { useTranslation } from "react-i18next"
import { cn } from "@filen/shared"
import View from "@/components/ui/view"
import Text from "@/components/ui/text"
import { PressableScale } from "@/components/ui/pressables"
import { type ResolvedColor } from "@/hooks/useResolveClassNames"
import Ionicons from "@expo/vector-icons/Ionicons"

type PreviewStatusIcon = "cloud-offline-outline" | "warning-outline" | "document-outline"

// View defaults to bg-background; gallery pages pass bg-transparent. The gallery behind them is black in both
// themes, hence the white default: a page with a themed background passes its own colour.
export const PreviewSpinner = ({
	className,
	style,
	color = "white"
}: {
	className?: string
	style?: StyleProp<ViewStyle>
	color?: ResolvedColor
}) => {
	return (
		<View
			className={cn("flex-1 items-center justify-center", className)}
			style={style}
		>
			<ActivityIndicator
				size="small"
				color={color}
			/>
		</View>
	)
}

// Icon and text only, for callers that own their container (overlays). `onBlack`: shown on the gallery's black
// backdrop instead of a themed background.
export const PreviewStatusMessage = ({ icon, text, onBlack = false }: { icon: PreviewStatusIcon; text: string; onBlack?: boolean }) => {
	return (
		<>
			<Ionicons
				name={icon}
				size={48}
				color="#9ca3af"
			/>
			<Text className={cn("mt-4 text-center text-sm leading-5", onBlack ? "text-white/70" : "text-muted-foreground")}>{text}</Text>
		</>
	)
}

export const PreviewRetryButton = ({ onRetry }: { onRetry: () => void }) => {
	const { t } = useTranslation()

	return (
		<PressableScale
			className="mt-4"
			onPress={onRetry}
			hitSlop={10}
		>
			<Text className="text-sm leading-5 text-primary">{t("retry")}</Text>
		</PressableScale>
	)
}

export const PreviewMessage = ({
	icon,
	text,
	onRetry,
	onBlack,
	className,
	style
}: {
	icon: PreviewStatusIcon
	text: string
	onRetry?: () => void
	onBlack?: boolean
	className?: string
	style?: StyleProp<ViewStyle>
}) => {
	return (
		<View
			className={cn("flex-1 items-center justify-center px-8", className)}
			style={style}
		>
			<PreviewStatusMessage
				icon={icon}
				text={text}
				onBlack={onBlack}
			/>
			{onRetry && <PreviewRetryButton onRetry={onRetry} />}
		</View>
	)
}
