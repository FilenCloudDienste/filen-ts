import { useEffect, useRef } from "react"
import { AppState } from "react-native"
import type { DrivePath } from "@/hooks/useDrivePath"
import useRefetchAfterSocketGap from "@/hooks/useRefetchAfterSocketGap"
import useSocketStore from "@/stores/useSocket.store"
import copyRunner from "@/features/copy/copyRunner"
import { remoteListingPosition } from "@/features/cameraUpload/remoteListing"
import { driveItemsQueryKey, driveItemsQueryReadAgain } from "@/features/drive/queries/useDriveItems.query"

// Re-reads a screen's listing after a socket gap (see useRefetchAfterSocketGap). The offline listing is local.
export default function useDriveListingGapRefetch(path: DrivePath, enabled: boolean): void {
	const isPhotos = path.type === "photos"
	// The remote walks the Photos grid may take over: those started since the app last came back from the
	// background or the socket last dropped, so camera upload's foreground pass and the grid share one.
	const remoteListingSince = useRef(0)

	useEffect(() => {
		if (!isPhotos) {
			return
		}

		const mark = () => {
			remoteListingSince.current = remoteListingPosition()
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

	useRefetchAfterSocketGap({
		enabled: enabled && path.type !== "offline",
		reads: [
			{
				queryKey: driveItemsQueryKey({ path }),
				read: async () => {
					if (!copyRunner.refetchOnceWritten(path)) {
						await driveItemsQueryReadAgain({ path }, remoteListingSince.current)
					}
				}
			}
		]
	})
}
