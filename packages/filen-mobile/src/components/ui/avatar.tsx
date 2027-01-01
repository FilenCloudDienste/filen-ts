import Image from "@/components/ui/image"
import View from "@/components/ui/view"
import { cn } from "@filen/shared"
import Ionicons from "@expo/vector-icons/Ionicons"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import useNowMinute from "@/hooks/useNowMinute"
import { useRecyclingState } from "@shopify/flash-list"

// How long after the last activity someone counts as online.
const ONLINE_MS = 300_000

// Its own component: only it follows the clock.
const PresenceDot = ({ lastActive }: { lastActive: number }) => {
	const now = useNowMinute()

	return (
		<View
			className={cn(
				"size-3 absolute rounded-full z-100 bottom-0 right-0",
				lastActive > now - ONLINE_MS ? "bg-green-500" : "bg-gray-500"
			)}
		/>
	)
}

const Avatar = (props: {
	size?: number
	source?: string | null | undefined
	className?: string
	immediateFallback?: boolean
	group?: number
	lastActive?: number
}) => {
	const [hasError, setHasError] = useRecyclingState<boolean>(false, [props])
	const textMutedForeground = useResolveClassNames("text-muted-foreground")
	const size = props.size ?? 32

	return (
		<View className="bg-transparent flex-row items-center justify-center shrink-0">
			{props.lastActive ? <PresenceDot lastActive={props.lastActive} /> : null}
			<View
				className={cn(
					"flex-row overflow-hidden rounded-full bg-background-tertiary items-center justify-center shrink-0",
					props.className
				)}
				style={{
					width: size,
					height: size
				}}
			>
				{props.group ? (
					<Ionicons
						name="people"
						size={size * 0.7}
						color={textMutedForeground.color}
					/>
				) : props.immediateFallback || hasError || !props.source ? (
					<Ionicons
						name="person"
						size={size * 0.7}
						color={textMutedForeground.color}
					/>
				) : (
					<Image
						className="shrink-0 bg-transparent"
						source={{
							uri: props.source
						}}
						onError={() => setHasError(true)}
						onLoad={() => setHasError(false)}
						style={{
							width: size,
							height: size
						}}
						contentFit="cover"
						cachePolicy="disk"
						recyclingKey={`avatar-${props.source}`}
					/>
				)}
			</View>
		</View>
	)
}

export default Avatar
