import { run } from "@filen/shared"
import type { Chat } from "@filen/sdk-rs"
import { log } from "@/lib/log"
import { sync } from "@/features/chats/lib/sync"
import { deleteDraft } from "@/features/chats/lib/drafts"
import { chatMessagesQueryUpdate } from "@/features/chats/queries/chatMessages"
import {
	useChatsInflightStore,
	dropChatSendState,
	dequeueInflightMessage,
	clearInflightError,
	type ChatMessageWithInflightId
} from "@/features/chats/store/useChatsInflight"

// Failed-send helpers + per-chat outbox purge — a port of mobile's chatsInflight.ts. All are
// best-effort and silent (callers own UX / must not fail a succeeded removal over cleanup).

// Purges every piece of per-chat send state when a chat is removed: queued unsent messages, their
// error/strike records, the persisted queue on disk, AND the per-chat composer draft. Called from all
// removal paths (leaveChat, deleteChat in lib/actions.ts, and the conversationDeleted
// socket event, via socketHandlers.ts's handleConversationDeleted). Never throws; never fires UI.
export async function purgeChatInflightState(chatUuid: string): Promise<void> {
	// Drop the persisted draft (best-effort, never throws).
	await deleteDraft(chatUuid)

	dropChatSendState(chatUuid)

	// Best-effort: flushToDisk reports failure as `false` and logs internally; the run() guard
	// additionally keeps even an unexpected throw from failing a succeeded removal (this purge must
	// never reject).
	const flushResult = await run(async () => {
		await sync.flushToDisk(useChatsInflightStore.getState().inflightMessages)
	})

	if (!flushResult.success) {
		log.error("chats-inflight", "failed to flush inflight purge to disk", chatUuid, flushResult.error)
	}
}

// "Retry": puts a failed send back on the queue (the 3-strike drop removes doomed messages from it),
// clears its error/strike state so the bubble returns to pending with a fresh retry budget, persists
// the queue and kicks a sync pass; a follower tab forwards it to the leader instead. Safe to call while
// the message is still queued (no duplicate is enqueued). Silent — callers own UX.
export async function retryInflightMessage({ chat, message }: { chat: Chat; message: ChatMessageWithInflightId }): Promise<void> {
	// Prefer the error record's snapshot (authoritative for dropped messages); fall back to the passed
	// message.
	const snapshot = useChatsInflightStore.getState().inflightErrors[message.inflightId]?.message ?? message

	// A follower owns no loop and no disk: the leader gets the send again and runs it.
	if (sync.forwardRetry(chat, snapshot)) {
		clearInflightError(message.inflightId)

		return
	}

	useChatsInflightStore.getState().setInflightMessages(prev => {
		const existing = prev[chat.uuid]

		if (existing?.messages.some(m => m.inflightId === message.inflightId)) {
			return prev
		}

		return {
			...prev,
			[chat.uuid]: {
				chat,
				messages: [...(existing?.messages ?? []), snapshot]
			}
		}
	})

	clearInflightError(message.inflightId)

	const retryFlushed = await sync.flushToDisk(useChatsInflightStore.getState().inflightMessages)

	if (!retryFlushed) {
		log.error("chats-inflight", "retryInflightMessage flush failed — message memory-only", message.inflightId, chat.uuid)
	}

	// Other tabs still show the send as failed: a state listing it again turns their bubble back to pending
	// (no-op in a single tab).
	sync.broadcastState()

	sync.syncNow()
}

// "Remove": discards a failed send entirely — drops it from the queue, its error/strike record, and
// the optimistic copy in the message cache (so the bubble disappears immediately instead of lingering
// until the next refetch), persists the queue and sends what waited behind it. Silent — callers own UX.
export async function removeInflightMessage({ chat, message }: { chat: Chat; message: ChatMessageWithInflightId }): Promise<void> {
	const wasQueued =
		useChatsInflightStore.getState().inflightMessages[chat.uuid]?.messages.some(m => m.inflightId === message.inflightId) ?? false

	dequeueInflightMessage(chat.uuid, message.inflightId)
	clearInflightError(message.inflightId)

	// The optimistic copy's uuid IS its inflightId.
	chatMessagesQueryUpdate(chat.uuid, prev => prev.filter(m => m.uuid !== message.inflightId))

	const removeFlushed = await sync.flushToDisk(useChatsInflightStore.getState().inflightMessages)

	if (!removeFlushed) {
		log.warn("chats-inflight", "removeInflightMessage flush failed — removed message may re-appear", message.inflightId, chat.uuid)
	}

	// Other tabs mirror the queue: they drop the message too, also when nothing is left for a pass to send (no-op in a
	// single tab).
	sync.broadcastState()

	// A chat stops at a failed message that stays queued: the ones behind it go out now, not on the resend timer.
	if (wasQueued && (useChatsInflightStore.getState().inflightMessages[chat.uuid]?.messages.length ?? 0) > 0) {
		sync.executeNow()
	}
}
