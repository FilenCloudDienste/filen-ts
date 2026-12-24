import type { Chat, ChatMessage } from "@filen/sdk-rs"
import { newestMessage } from "@filen/shared"
import { log } from "@/lib/log"
import { chatsQueryFetch, chatsQueryGet, chatsQueryPatchLastMessage } from "@/features/chats/queries/chats"
import { chatMessagesQueryGet, chatMessagesSynced } from "@/features/chats/queries/chatMessages"
import { isOptimisticCopy } from "@/features/chats/lib/sync.logic"

// The messages deleted since the list re-read below began; null while none runs.
let deletedDuringReread: Set<string> | null = null

// Re-reads the list for a row whose last message was deleted and whose thread cannot tell what precedes it. The row
// keeps the deleted preview until then: without one it would say the chat has no messages, and could drop off the list.
// A read already in flight, which this joins, or one a further delete overtook can still hold a deleted message: it
// reads again then.
async function rereadListAfterDelete(messageUuid: string): Promise<void> {
	const deleted = new Set([messageUuid])

	deletedDuringReread = deleted

	try {
		for (let reads = 0; reads < 3; reads++) {
			const chats = await chatsQueryFetch()

			if (!chats.some(c => c.lastMessage !== undefined && deleted.has(c.lastMessage.uuid))) {
				return
			}
		}
	} catch (e) {
		log.warn("chats", "re-reading the chat list after a delete failed", e)
	} finally {
		deletedDuringReread = null
	}
}

// Moves the row a deleted message was the preview of, if any, on to the newest message left. Only a synced thread knows
// it: a socket message alone can have created the cached one. Else `answer`, the chat as the delete's own answer has it.
// Call once the thread no longer holds the message.
export function followDeletedMessage(messageUuid: string, answer?: Chat): void {
	deletedDuringReread?.add(messageUuid)

	const chatUuid = chatsQueryGet()?.find(c => c.lastMessage?.uuid === messageUuid)?.uuid

	if (chatUuid === undefined) {
		return
	}

	const messages = chatMessagesSynced(chatUuid) ? chatMessagesQueryGet(chatUuid) : undefined

	if (messages !== undefined) {
		chatsQueryPatchLastMessage(messageUuid, () =>
			messages.reduce<ChatMessage | undefined>((newest, m) => (isOptimisticCopy(m) ? newest : newestMessage(newest, m)), undefined)
		)
	} else if (answer !== undefined) {
		chatsQueryPatchLastMessage(messageUuid, () => answer.lastMessage)
	} else if (deletedDuringReread === null) {
		void rereadListAfterDelete(messageUuid)
	}
}
