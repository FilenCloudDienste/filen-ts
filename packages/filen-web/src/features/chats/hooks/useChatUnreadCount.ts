import type { Chat, ChatMessage } from "@filen/sdk-rs"
import { useChatMessages } from "@/features/chats/queries/chatMessages"
import { chatLastFocus, chatUnreadProvablyZero, isMessageUnread } from "@/features/chats/lib/unread.logic"
import type { BlockedUsers } from "@filen/shared"

// Pure per-chat unread tally — the number of messages in `messages` that count as unread for `chat`
// (isMessageUnread: newer than lastFocus, not ours, not from a blocked sender, chat not muted). A chat its row
// proves read counts 0 whatever is cached: the resync does not read it, so a message deleted while the socket was
// down can still be there. Exported bare so the derivation is unit-testable without a React render.
export function countUnreadMessages(
	messages: readonly ChatMessage[],
	chat: Chat,
	userId: bigint | undefined,
	blocked: BlockedUsers
): number {
	if (userId === undefined || chatUnreadProvablyZero(chat)) {
		return 0
	}

	// Compared here first, as isMessageUnread would, to skip its per-message allocations.
	const lastFocus = chatLastFocus(chat)
	let count = 0

	for (const message of messages) {
		if (message.sentTimestamp > lastFocus && isMessageUnread(message, chat, userId, blocked)) {
			count++
		}
	}

	return count
}

// Per-chat numeric unread count — a PASSIVE cache read (`enabled: false`), so a rendered row never fires
// its own listMessagesBefore; it derives off whatever the bulk refetch (or the open thread) has already
// populated for this chat. A chat whose message cache is still unresolved reads as 0 here (the global
// count hook is what notices the gap and triggers a self-heal). The blocked set arrives as a parameter
// from the sidebar's single enabled read — a per-row observer would be one query subscription per row.
export function useChatUnreadCount(chat: Chat, userId: bigint | undefined, blocked: BlockedUsers): number {
	const messagesQuery = useChatMessages(chat.uuid, { enabled: false })

	if (messagesQuery.data === undefined) {
		return 0
	}

	return countUnreadMessages(messagesQuery.data, chat, userId, blocked)
}
