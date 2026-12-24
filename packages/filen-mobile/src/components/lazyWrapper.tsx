import View from "@/components/ui/view"
import useDidFocusOnce from "@/hooks/useDidFocusOnce"
import { useResolveClassNames } from "@/hooks/useResolveClassNames"
import { ActivityIndicator } from "react-native"

function LazyFallback() {
	const textForeground = useResolveClassNames("text-foreground")

	return (
		<View className="flex-1 flex-row items-center justify-center p-10">
			<ActivityIndicator
				size="small"
				color={textForeground.color}
			/>
		</View>
	)
}

export function LazyWrapper({ children }: { children: React.ReactNode }) {
	const didFocusOnce = useDidFocusOnce()

	if (!didFocusOnce) {
		return <LazyFallback />
	}

	return children
}
