import type { Chat, ChatMessage } from "@filen/sdk-rs"
import { notifyManager } from "@tanstack/react-query"
import { sdkApi } from "@/lib/sdk/client"
import { chatsQueryPatchLastMessage } from "@/features/chats/queries/chats"
import { chatMessagesQueryRemove, chatMessagesQueryUpsert } from "@/features/chats/queries/chatMessages"
import { followDeletedMessage } from "@/features/chats/lib/deletedLastMessage"
import { cancelOwnMessageEcho } from "@/features/chats/lib/parkedOwnMessages"
import { attemptOp, type VoidActionOutcome } from "@/lib/actions/outcome"

export type { VoidActionOutcome }

// Message-level actions that need no OUTBOX. Copy-to-clipboard is a pure client affordance with
// nothing to patch, so it lives in components/thread/useMessageActions.ts rather than here. Edit/disableEmbed are ONLINE-only / best-effort — NOT routed through the send
// outbox — mirroring mobile/old-web: only the initial SEND is fault-tolerant, an edit/embed-toggle
// targets an already-committed server uuid and a failure just surfaces its own error toast.

// Sender-only (verified against mobile's message menu.tsx: `isOwner = message.senderId === userId` —
// the MESSAGE sender, not the chat owner; a chat owner cannot delete another participant's message).
// The gate itself lives in messageMenu.logic.ts's descriptor builder (the entry is absent for a non-
// sender); this function stays a plain SDK call + cache patch, same posture as every other action here.
export async function deleteMessage(chat: Chat, message: ChatMessage): Promise<VoidActionOutcome> {
	const outcome = await attemptOp(sdkApi.deleteMessage(chat, message))

	if (outcome.status === "error") {
		return outcome
	}

	// One notify batch, so the thread and the row's preview render the delete together. The SDK reads what precedes the
	// message only when it is the last one of the chat passed in; otherwise it returns that chat's own, which may have
	// been deleted since.
	notifyManager.batch(() => {
		chatMessagesQueryRemove(chat.uuid, message.uuid)
		followDeletedMessage(message.uuid, chat.lastMessage?.uuid === message.uuid ? outcome.item : undefined)
	})
	// Deleting a message this client sent seconds ago: its own socket echo may still be parked (see
	// parkedOwnMessages), holding a patch that would re-append what was just deleted. Not covered by the
	// removal above — a parked echo is in no cache yet.
	cancelOwnMessageEcho(message.uuid)

	return { status: "success" }
}

// Sender-only (gate lives in messageMenu.logic — the entry is absent for a non-sender). editMessage
// returns the re-encrypted ChatMessage (same uuid, edited=true); the returned message patches the
// thread cache, and the row's preview when it is the last one, without waiting for the socket echo. Online-best-
// effort: a failure returns an error DTO and the caller (composer) restores the input for a retry.
// Unchanged text is a no-op success: the SDK would still send it and mark the message edited.
export async function editMessage(chat: Chat, message: ChatMessage, newMessage: string): Promise<VoidActionOutcome> {
	if (newMessage === message.message) {
		return { status: "success" }
	}

	const outcome = await attemptOp(sdkApi.editMessage(chat, message, newMessage))

	if (outcome.status === "error") {
		return outcome
	}

	const updated = outcome.item

	chatMessagesQueryUpsert(chat.uuid, updated)
	chatsQueryPatchLastMessage(updated.uuid, () => updated)

	return { status: "success" }
}

// Sender-only (gate lives in messageMenu.logic's `hasEmbeds` param — the entry is absent once no
// active embed remains, including right after this itself flips it). Confirm-free (mobile/old-web
// both fire it direct off a click/hover-X, no dialog). `message.chat` (the ChatMessage's own uuid
// field) is enough to patch the right thread cache — this takes only the message, not a Chat, since
// the wasm op itself (disableMessageEmbed(message)) needs no separate chat argument either.
export async function disableMessageEmbed(message: ChatMessage): Promise<VoidActionOutcome> {
	const outcome = await attemptOp(sdkApi.disableMessageEmbed(message))

	if (outcome.status === "error") {
		return outcome
	}

	const updated = outcome.item

	chatMessagesQueryUpsert(message.chat, updated)

	return { status: "success" }
}
