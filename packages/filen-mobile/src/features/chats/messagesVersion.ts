import { notifyManager } from "@tanstack/react-query"
import { queryClient } from "@/queries/client"
import { BASE_QUERY_KEY } from "@/features/chats/queries/useChatMessages.query"

// The tab's unread sum (useChatsUnreadCount) reads each chat's messages without observing them: a resync lands the
// pages after the list, and an edit or delete patches messages without touching the list. This moves on every write to
// a chat's messages and is an input of the sum. One cache listener, attached at load so no write goes unseen before
// the first subscriber. Removals are left out: with gcTime Infinity only the logout wipe removes a messages query, and
// a render there would read the missing pages again.
let messagesVersion = 0
let notifyPending = false
const listeners = new Set<() => void>()

queryClient.getQueryCache().subscribe(event => {
	if (event.type !== "updated" || event.action.type !== "success" || event.query.queryKey[0] !== BASE_QUERY_KEY) {
		return
	}

	messagesVersion++

	// A burst of pages shares one notification, delivered with the query observers' own.
	if (notifyPending || listeners.size === 0) {
		return
	}

	notifyPending = true

	notifyManager.schedule(() => {
		notifyPending = false

		for (const listener of listeners) {
			listener()
		}
	})
})

export function subscribeMessagesVersion(listener: () => void): () => void {
	listeners.add(listener)

	return () => {
		listeners.delete(listener)
	}
}

export function getMessagesVersion(): number {
	return messagesVersion
}
