import chats from "@/features/chats/chats"
import { chatMessagesQueryGet, chatMessagesReadOlder } from "@/features/chats/queries/useChatMessages.query"
import useChatsStore, { type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import { oldestServerMessage, withoutInflight } from "@/features/chats/chatsWrap"
import { type Chat } from "@/types"

// Where a mounted list's next older page ends. Optimistic and failed sends don't count: one left over from long ago
// would skip the history between it and the loaded messages.
export function oldestLoadedMessage(chatUuid: string, instanceId: string): ChatMessageWithInflightId | undefined {
	return oldestServerMessage(
		[
			oldestServerMessage(chatMessagesQueryGet({ uuid: chatUuid }) ?? []),
			oldestServerMessage(useChatsStore.getState().olderMessages[instanceId]?.messages ?? [])
		].filter(message => message !== undefined)
	)
}

/**
 * Loads the page before a mounted list's oldest message into the store. Resolves to that message's uuid when nothing
 * is older. A refetch landing meanwhile can move the list's end; the answer then leaves a gap below the new one, so
 * the page is read again from there.
 */
export async function loadOlderMessages({
	chat,
	instanceId,
	isMounted
}: {
	chat: Chat
	instanceId: string
	isMounted: () => boolean
}): Promise<string | null> {
	let oldest = oldestLoadedMessage(chat.uuid, instanceId)

	while (oldest) {
		const before = oldest.sentTimestamp
		const { snapshot, patched } = await chatMessagesReadOlder(chat.uuid, async () =>
			(
				await chats.listBefore({
					chat,
					before
				})
			).map(withoutInflight)
		)

		// A page landing after unmount would outlive the screen in the store.
		if (!isMounted()) {
			return null
		}

		const current = oldestLoadedMessage(chat.uuid, instanceId)

		if (current?.inner.uuid === oldest.inner.uuid) {
			// The server's own page: one emptied by deletions made meanwhile can still have history before it.
			if (snapshot.length === 0) {
				return oldest.inner.uuid
			}

			useChatsStore.getState().appendOlderMessages(instanceId, chat.uuid, patched)

			return null
		}

		oldest = current
	}

	return null
}
