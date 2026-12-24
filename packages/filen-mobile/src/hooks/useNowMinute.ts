import { useSyncExternalStore } from "react"
import { AppState } from "react-native"
import { createMinuteTick } from "@filen/shared"

const tick = createMinuteTick(setRunning => {
	if (AppState.currentState === "background") {
		setRunning(false)
	}

	const subscription = AppState.addEventListener("change", state => {
		if (state === "active") {
			setRunning(true)
		} else if (state === "background") {
			setRunning(false)
		}
	})

	return () => {
		subscription.remove()
	}
})

// The current time truncated to the minute, as reactive state: a clock read during render is invisible to the React
// Compiler's memo keys, so whatever it feeds would freeze. Every consumer shares one timer, stopped in the background.
export default function useNowMinute(): number {
	return useSyncExternalStore(tick.subscribe, tick.getSnapshot, tick.getSnapshot)
}
