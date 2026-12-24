import { chatDisplayNameCore, compareChats, compareIds, EMPTY_BLOCKED_USERS, contactDisplayName, type BlockedUsers } from "@filen/shared"
import type { Chat, ChatMessagePartial, ChatParticipant } from "@filen/sdk-rs"
import { safeAvatarUrl } from "@/lib/avatarUrl"
import { isSenderBlocked } from "@/features/chats/lib/sender"

// Oldest-first message order: send order and thread order both rest on it. Bigint-safe three-way compare.
export function compareBySentTimestamp(a: { sentTimestamp: bigint }, b: { sentTimestamp: bigint }): number {
	return a.sentTimestamp === b.sentTimestamp ? 0 : a.sentTimestamp < b.sentTimestamp ? -1 : 1
}

// A thread's display order: oldest first, then uuid, so two messages from the same millisecond keep one order
// whatever order a page or socket event delivered them in. Never for the send queue, where a tie keeps the
// order the messages were typed in.
export function compareMessagesForDisplay(a: { sentTimestamp: bigint; uuid: string }, b: { sentTimestamp: bigint; uuid: string }): number {
	return compareBySentTimestamp(a, b) || compareIds(a.uuid, b.uuid)
}

// A chat's group key failing to decrypt (`Chat.key === undefined`) is this surface's
// undecryptable signal; there is no `.undecryptable`
// field on the wasm Chat the way mobile's own wrapper type adds one.
export function isChatUndecryptable(chat: Chat): boolean {
	return chat.key === undefined
}

// Chat.ownerId is a single bigint on the Chat itself (unlike NoteParticipant's per-row isOwner flag). An
// unresolved viewer (account query not yet warm) is never the owner: undefined never equals a bigint.
export function isChatOwner(chat: Chat, userId: bigint | undefined): boolean {
	return chat.ownerId === userId
}

// The participants other than the viewer. Returns a new array.
export function otherParticipants(chat: Chat, userId: bigint | undefined): ChatParticipant[] {
	return chat.participants.filter(p => p.userId !== userId)
}

function isUnnamed(chat: Chat): boolean {
	return (chat.name ?? "") === ""
}

// The viewer's 1:1 with a user, or undefined. Of several, an unnamed one first (a named one may be a group the others
// left), then the most recently active; one without messages counts too. Reads no viewer id: every listed chat has the
// viewer as a participant, so two participants are the viewer and the user.
export function findDirectChat(chats: readonly Chat[], userId: bigint): Chat | undefined {
	let best: Chat | undefined

	for (const chat of chats) {
		if (chat.participants.length !== 2 || !chat.participants.some(p => p.userId === userId) || isChatUndecryptable(chat)) {
			continue
		}

		if (best === undefined || (isUnnamed(chat) === isUnnamed(best) ? compareChats(chat, best) < 0 : isUnnamed(chat))) {
			best = chat
		}
	}

	return best
}

// Display-name derivation for unnamed chats: an explicit chat.name wins, else the other
// participant(s)' nickName-or-email: @filen/shared's chatDisplayNameCore, the rule the desktop host's notifications use
// (shared with mobile's chatDisplayName, lib/decryption.ts).
//
// Undecryptable-placeholder COPY (mobile's i18n `cannot_decrypt_${uuid}` string) is passed in by the
// rendering components through chatTitle, so this foundation layer falls back to the raw uuid, not a
// placeholder string.
export function chatDisplayName(chat: Chat, currentUserId: bigint, soloFallback: string): string {
	return isChatUndecryptable(chat) ? chat.uuid : chatDisplayNameCore(chat, currentUserId, soloFallback)
}

// The title a chat renders under: the undecryptable placeholder, else the display name, else the uuid
// while the viewer is unresolved. Shared by the sidebar row and the thread header.
export function chatTitle(chat: Chat, currentUserId: bigint | undefined, undecryptableLabel: string, soloFallback: string): string {
	if (isChatUndecryptable(chat)) {
		return undecryptableLabel
	}

	return currentUserId !== undefined ? chatDisplayName(chat, currentUserId, soloFallback) : chat.uuid
}

// Participant-derived avatar image: the other participants sans self, keeping only a real avatar URL. A
// 1:1 uses the other person's image; anything else has no single representative image and falls back to
// undefined (the caller renders the display-name initial).
// Shared by the sidebar row (chatRow.tsx) and the thread header (messageThread.tsx).
export function chatAvatarUrl(chat: Chat, currentUserId: bigint | undefined): string | undefined {
	const others = otherParticipants(chat, currentUserId)

	if (others.length !== 1) {
		return undefined
	}

	return safeAvatarUrl(others[0]?.avatar)
}

// lastMessage preview-line derivation — the "last-message" tier ONLY of the full precedence
// (`typing > blocked > last-message > "no messages yet"`). chatPreviewTier below decides which tier
// wins; chatRow.tsx renders the copy for it. Returns null when there is no previewable text — the caller
// renders "no messages yet" for both "no lastMessage at all" and "lastMessage exists but is
// undecryptable" (mobile's own fallthrough: an undecryptable message has `message === undefined`, which
// this treats identically to absent).
export function chatMessagePreview(chat: Chat): string | null {
	if (!chat.lastMessage?.message) {
		return null
	}

	return chat.lastMessage.message
}

// Sender display name for a message, from its denormalized sender fields. Messages carry those fields
// inline rather than a contact record (so a sender who has since left still renders correctly), hence the
// adapter — the nickname-wins-over-email RULE itself stays in contactDisplayName, its single home.
export function messageSenderName(message: ChatMessagePartial): string {
	return contactDisplayName({ email: message.senderEmail, nickName: message.senderNickName })
}

// Whether a chat's last message came from a blocked sender.
export function isLastMessageFromBlocked(chat: Chat, blocked: BlockedUsers): boolean {
	const lastMessage = chat.lastMessage

	if (!lastMessage) {
		return false
	}

	return isSenderBlocked(lastMessage, blocked)
}

// Which of the four mutually exclusive preview tiers a conversation row renders. Decided here rather than
// as a chain of expressions in the row so the precedence is unit-testable: `typingLabel` and
// chatMessagePreview are both `string | null`, and a comparison loosened against the wrong nullish value
// silently pins a tier off forever while the surface still looks plausible.
//
// Deliberate divergence from mobile: "blocked" outranks the message tier and ignores whether the last
// message decrypted, so an undecryptable message from a blocked sender still previews as hidden rather
// than falling through to "no messages yet" — the fallthrough would leak that decryption failed as a
// separate signal.
export type ChatPreviewTier = "typing" | "blocked" | "message" | "empty"

export function chatPreviewTier(chat: Chat, typingLabel: string | null, blocked: BlockedUsers = EMPTY_BLOCKED_USERS): ChatPreviewTier {
	if (typingLabel !== null) {
		return "typing"
	}

	if (isLastMessageFromBlocked(chat, blocked)) {
		return "blocked"
	}

	return chatMessagePreview(chat) !== null ? "message" : "empty"
}
