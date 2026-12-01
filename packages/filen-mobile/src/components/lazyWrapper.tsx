import View from "@/components/ui/view"
import { useIsFocused } from "expo-router"
import { useRef } from "react"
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
	const isFocused = useIsFocused()
	const didFocusOnce = useRef(false)

	if (isFocused) {
		// eslint-disable-next-line react-hooks-js/refs
		didFocusOnce.current = true
	}

	// eslint-disable-next-line react-hooks-js/refs
	if (!didFocusOnce.current) {
		return <LazyFallback />
	}

	return children
}
