import { useEffect } from "react"
import useChatsStore, { type Suggestions } from "@/features/chats/store/useChats.store"

// Highest first. "reply" is the reply/edit banner, which is up for as long as such a message is written.
const PRIORITY: readonly Suggestions[] = ["mentions", "emojis", "reply"]

// The chat input popups (banner, mentions, emojis) share one place: each mirrors its own visibility into the store
// under `kind` and hides while one of a higher priority is visible. Never both ways, or two of them would keep hiding
// each other. `compute` receives whether such a popup is visible; its result is returned as-is.
export function useSuggestionSlot<T extends { show: boolean }>(kind: Suggestions, compute: (othersVisible: boolean) => T): T {
	const othersVisible = useChatsStore(state => state.suggestionsVisible.some(s => PRIORITY.indexOf(s) < PRIORITY.indexOf(kind)))
	const result = compute(othersVisible)
	const show = result.show

	useEffect(() => {
		if (!show) {
			return
		}

		useChatsStore.getState().setSuggestionsVisible(prev => [...prev.filter(s => s !== kind), kind])

		return () => {
			useChatsStore.getState().setSuggestionsVisible(prev => prev.filter(s => s !== kind))
		}
	}, [show, kind])

	return result
}

export default useSuggestionSlot
