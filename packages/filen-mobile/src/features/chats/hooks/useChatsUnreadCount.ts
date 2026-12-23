import useChatsQuery from "@/features/chats/queries/useChats.query"
import { chatMessagesQueryGet } from "@/features/chats/queries/useChatMessages.query"
import chats from "@/features/chats/chats"
import { getMessagesVersion, subscribeMessagesVersion } from "@/features/chats/messagesVersion"
import { useEffect, useSyncExternalStore } from "react"
import { useStringifiedClient } from "@/lib/auth"
import useEffectOnce from "@/hooks/useEffectOnce"
import { countUnreadMessages } from "@/features/chats/chatSelectors"
import useBlockedUsers from "@/features/contacts/hooks/useBlockedUsers"
import logger from "@/lib/logger"
import { type BlockedUsers } from "@filen/shared"
import { type Chat, type ChatMessage } from "@/types"

type ChatsUnread = {
	unreadCount: number
	hasMissingMessages: boolean
}

const NOTHING_UNREAD: ChatsUnread = {
	unreadCount: 0,
	hasMissingMessages: false
}

// Per-chat counts by messages array: every write builds a new one, so an event recounts only the chat it changed.
const countsByMessages = new WeakMap<
	readonly ChatMessage[],
	{
		chat: Chat
		userId: bigint
		blocked: BlockedUsers
		count: number
	}
>()

// The caches are read, not observed: _messagesVersion only makes a memoised call run again once one changed.
function sumUnread(chats: readonly Chat[], userId: bigint, blocked: BlockedUsers, _messagesVersion: number): ChatsUnread {
	let unreadCount = 0
	let hasMissingMessages = false

	for (const chat of chats) {
		const messages = chatMessagesQueryGet({
			uuid: chat.uuid
		})

		if (!messages) {
			hasMissingMessages = true

			continue
		}

		if (messages.length === 0) {
			continue
		}

		const counted = countsByMessages.get(messages)

		// The chat holds the focus time and the mute state.
		if (counted?.chat === chat && counted.userId === userId && counted.blocked === blocked) {
			unreadCount += counted.count

			continue
		}

		const count = countUnreadMessages(messages, chat, userId, blocked)

		countsByMessages.set(messages, {
			chat,
			userId,
			blocked,
			count
		})

		unreadCount += count
	}

	return {
		unreadCount,
		hasMissingMessages
	}
}

export function useChatsUnreadCount() {
	const stringifiedClient = useStringifiedClient()
	const blocked = useBlockedUsers()

	const chatsQuery = useChatsQuery({
		enabled: false
	})

	const messagesVersion = useSyncExternalStore(subscribeMessagesVersion, getMessagesVersion)

	// Read the DATA (#103): a stale count beats reporting zero unread while offline.
	const { unreadCount, hasMissingMessages } =
		chatsQuery.data && stringifiedClient
			? sumUnread(chatsQuery.data, stringifiedClient.userId, blocked, messagesVersion)
			: NOTHING_UNREAD

	useEffect(() => {
		if (hasMissingMessages && stringifiedClient) {
			chats.fetchMissingMessages().catch(e => logger.warn("chats", "fetchMissingMessages failed", { error: e }))
		}
	}, [hasMissingMessages, stringifiedClient])

	useEffectOnce(() => {
		if (!stringifiedClient) {
			return
		}

		chats.refetchChatsAndMessages().catch(err => {
			logger.error("chats", "initial refetchChatsAndMessages failed", { error: err })
		})
	})

	return unreadCount
}

export default useChatsUnreadCount
