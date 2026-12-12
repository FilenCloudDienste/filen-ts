import { useShallow } from "zustand/shallow"
import { router } from "@/lib/router"
import { ActivityIndicator } from "react-native"
import { formatBytesPerSecond } from "@filen/shared"
import { useTranslation } from "react-i18next"
import Ionicons from "@expo/vector-icons/Ionicons"
import useTransfersStore, { type Transfer } from "@/features/transfers/store/useTransfers.store"
import View from "@/components/ui/view"
import Text from "@/components/ui/text"
import { PressableScale } from "@/components/ui/pressables"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import AnimatedProgressBar from "@/components/floatingBar/animatedProgressBar"
import { copyingItemCount } from "@/features/copy/copyRowText"
import { retryStateLabelKey, transfersRetryState } from "@/features/transfers/retryState"

/**
 * Returns true when at least one transfer is actively making progress
 * (i.e. not paused). Used to decide whether to show a spinner vs. a
 * paused indicator in SpeedDisplay.
 */
export function anyActiveTransfer(transfers: Transfer[]): boolean {
	return transfers.some(t => !t.paused)
}

const SpeedDisplay = () => {
	const { t } = useTranslation()
	const { speed, hasActive, retryState } = useTransfersStore(
		useShallow(s => ({
			speed: s.stats.speed,
			hasActive: anyActiveTransfer(s.transfers),
			retryState: transfersRetryState(s.transfers)
		}))
	)
	const textForeground = useResolveClassNames("text-foreground")

	if (!hasActive) {
		return (
			<Ionicons
				name="pause-circle-outline"
				size={20}
				color={textForeground.color}
				style={{ flexShrink: 0 }}
			/>
		)
	}

	// Nothing moves while the SDK holds a transfer on the network: say why instead of spinning.
	if (speed === 0 && retryState !== null) {
		return (
			<Text
				className="text-xs shrink-0 text-muted-foreground"
				numberOfLines={1}
			>
				{t(retryStateLabelKey(retryState))}
			</Text>
		)
	}

	if (speed === 0) {
		return (
			<ActivityIndicator
				className="shrink-0"
				size="small"
				color={textForeground.color}
			/>
		)
	}

	return (
		<Text
			className="text-xs shrink-0"
			numberOfLines={1}
			ellipsizeMode="middle"
		>
			{formatBytesPerSecond(speed)}
		</Text>
	)
}

const TransfersSlot = () => {
	const { t } = useTranslation()
	const { count, copyingItems } = useTransfersStore(
		useShallow(state => ({
			count: state.transfers.length,
			copyingItems: copyingItemCount(state.transfers)
		}))
	)

	if (count === 0) {
		return null
	}

	return (
		<PressableScale
			className="flex-1 flex-col overflow-hidden min-h-11"
			rippleColor="transparent"
			onPress={() => {
				router.push("/transfers")
			}}
		>
			<View className="flex-row items-center justify-between bg-transparent px-3 py-2 gap-3 flex-1">
				<Text
					className="text-xs shrink-0 flex-1"
					numberOfLines={1}
					ellipsizeMode="middle"
				>
					{copyingItems === null ? t("transfers_active", { count }) : t("copying_items", { count: copyingItems })}
				</Text>
				<SpeedDisplay />
			</View>
			<AnimatedProgressBar />
		</PressableScale>
	)
}

export default TransfersSlot
