import View, { CrossGlassContainerView } from "@/components/ui/view"
import Text from "@/components/ui/text"
import { useEffect } from "react"
import { Platform } from "react-native"
import usePhotosStore from "@/features/photos/store/usePhotos.store"
import { simpleDateNoTime } from "@/lib/time"
import { captureTimestamp } from "@/lib/sort"
import { type DriveItemFileExtracted } from "@/types"
import { useHeaderHeight } from "expo-router/react-navigation"

// Takes the date from the current items: the list reports only a change of the visible indices, not of the photos
// behind them.
export const DateRange = ({ items }: { items: DriveItemFileExtracted[] }) => {
	const firstVisibleIndex = usePhotosStore(state => state.firstVisibleIndex)
	const headerHeight = useHeaderHeight()
	const firstVisibleItem = firstVisibleIndex === null ? undefined : items[firstVisibleIndex]

	// The list goes with this pill, and the next one reports its own index.
	useEffect(() => {
		return () => {
			usePhotosStore.getState().setFirstVisibleIndex(null)
		}
	}, [])

	if (firstVisibleItem === undefined) {
		return null
	}

	return (
		<View
			className="absolute bg-transparent"
			style={{
				top:
					Platform.select({
						ios: headerHeight,
						default: 0
					}) + 8,
				right: 8,
				zIndex: 100
			}}
		>
			<CrossGlassContainerView className="p-2 items-center justify-center">
				{/* The timestamp the grid is sorted by: the raw `created` can be a garbage date the capture key clamps away. */}
				<Text className="text-sm">{simpleDateNoTime(new Date(captureTimestamp(firstVisibleItem)))}</Text>
			</CrossGlassContainerView>
		</View>
	)
}

export default DateRange
