import { cn } from "@filen/shared"
import View from "@/components/ui/view"
import Text from "@/components/ui/text"
import Ionicons from "@expo/vector-icons/Ionicons"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import Button from "@/components/ui/button"
import { useTranslation } from "react-i18next"

// Standard empty-state cell rendered inside list emptyComponent slots.
// `flex-1` + center alignment puts the content at the true middle of the list area.
// For `FlashList.ListEmptyComponent` usage, the list must set
// `contentContainerStyle={{ flexGrow: 1 }}` so this view can stretch to fill.
// `onBlack`: shown on a backdrop that is black in both themes.
const ListEmpty = ({
	icon,
	title,
	description,
	action,
	onBlack = false
}: {
	icon: React.ComponentProps<typeof Ionicons>["name"]
	title: string
	description?: string
	action?: React.ReactNode
	onBlack?: boolean
}) => {
	const mutedClassName = onBlack ? "text-white/70" : "text-muted-foreground"
	const mutedStyle = useResolveClassNames(mutedClassName)

	return (
		<View className="flex-1 items-center justify-center bg-transparent gap-0.5 px-16">
			<Ionicons
				name={icon}
				size={64}
				color={mutedStyle.color}
			/>
			<Text className={cn("text-base mt-1 text-center max-w-xs", onBlack ? "text-white" : "text-foreground")}>{title}</Text>
			{description ? <Text className={cn("text-xs text-center max-w-xs", mutedClassName)}>{description}</Text> : null}
			{action ? <View className="mt-4 bg-transparent">{action}</View> : null}
		</View>
	)
}

export const NoResultsEmpty = () => {
	const { t } = useTranslation()

	return (
		<ListEmpty
			icon="search-outline"
			title={t("no_results")}
			description={t("no_results_description")}
		/>
	)
}

export const LoadErrorEmpty = ({ title, onRetry, retryLabel }: { title: string; onRetry: () => void; retryLabel?: string }) => {
	const { t } = useTranslation()

	return (
		<ListEmpty
			icon="warning-outline"
			title={title}
			description={t("please_check_connection")}
			action={<Button onPress={onRetry}>{retryLabel ?? t("try_again")}</Button>}
		/>
	)
}

export default ListEmpty
