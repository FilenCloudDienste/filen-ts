import { useState } from "react"
import { useIsFocused } from "expo-router"

// False until the screen is first focused, true from then on. Every tab is mounted at launch, so this holds back
// what a tab needs only once it is opened.
export default function useDidFocusOnce(): boolean {
	const isFocused = useIsFocused()
	const [didFocusOnce, setDidFocusOnce] = useState(isFocused)

	// Set during render, so the first focused render already sees it.
	if (isFocused && !didFocusOnce) {
		setDidFocusOnce(true)
	}

	return didFocusOnce
}
