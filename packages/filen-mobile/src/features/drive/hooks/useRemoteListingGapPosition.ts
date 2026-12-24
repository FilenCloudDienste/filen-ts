import { useEffect, useRef, type RefObject } from "react"
import { AppState } from "react-native"
import useSocketStore from "@/stores/useSocket.store"
import { remoteListingPosition } from "@/features/cameraUpload/remoteListing"

// The remote walks the Photos grid may take over: those started since it mounted, the app last came back from the
// background or the socket last dropped, so a pass of camera upload and the grid share one. Tracked for Photos only.
export default function useRemoteListingGapPosition(isPhotos: boolean): RefObject<number> {
	const position = useRef(0)

	useEffect(() => {
		if (!isPhotos) {
			return
		}

		const mark = () => {
			position.current = remoteListingPosition()
		}

		// Only the first "active" after a background marks: a biometric prompt makes the app inactive and active again
		// after the pass has started its walk. Kept across an "inactive", which iOS can report in between.
		let wasBackground = AppState.currentState === "background"

		mark()

		const appStateSubscription = AppState.addEventListener("change", nextAppState => {
			if (nextAppState === "background") {
				wasBackground = true
			} else if (nextAppState === "active" && wasBackground) {
				wasBackground = false

				mark()
			}
		})
		const unsubscribeSocket = useSocketStore.subscribe((state, prev) => {
			if (prev.state === "connected" && state.state !== "connected") {
				mark()
			}
		})

		return () => {
			appStateSubscription.remove()
			unsubscribeSocket()
		}
	}, [isPhotos])

	return position
}
