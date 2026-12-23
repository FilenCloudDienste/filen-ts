import { type Chat, type ChatMessage } from "@/types"
import {
	type BlockedUsers,
	EMPTY_BLOCKED_USERS,
	isBlocked,
	countUnreadCore,
	chatHasUnreadCore,
	chatLastFocus,
	contactDisplayName,
	isListedChat,
	isOneOnOneWithBlocked
} from "@filen/shared"
import type { ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import { NO_INFLIGHT_ID } from "@/features/chats/chatsWrap"
import { chatDisplayName } from "@/lib/decryption"

/**
 * Aggregated flags for a Chats selection, computed in a single pass.
 *
 * Used by the Chats list header to enable/disable / relabel bulk-action
 * menu entries. Replaces the prior pattern of 3+ independent
 * `useShallow(state => state.selectedChats.some(...))` subscriptions.
 */
export type ChatSelectionFlags = {
	count: number
	includesMuted: boolean
	everyOwnedBySelf: boolean
	/**
	 * True iff every selected chat has the current user as a participant AND
	 * the current user is NOT the owner of any. Gates "Leave" (participants
	 * leave; owners delete).
	 */
	selfIsParticipantNotOwnerOfEvery: boolean
	/**
	 * True iff any selected chat has at least one unread message from someone
	 * other than the current user and isn't muted. Computed from `lastFocus`
	 * vs. `lastMessage.sentTimestamp` — the same predicate
	 * `useChatUnreadCount` uses, but at the Chat level (no per-chat message
	 * query needed). Gates the bulk Mark-as-read action.
	 */
	includesUnread: boolean
	/**
	 * True iff any selected chat is undecryptable (e.g. encryption key didn't
	 * decrypt). Gates non-Delete/Leave bulk actions away to avoid issuing SDK
	 * calls that would no-op or fail on placeholder data.
	 */
	includesUndecryptable: boolean
}

export const EMPTY_CHAT_FLAGS: ChatSelectionFlags = Object.freeze({
	count: 0,
	includesMuted: false,
	everyOwnedBySelf: false,
	selfIsParticipantNotOwnerOfEvery: false,
	includesUnread: false,
	includesUndecryptable: false
}) as ChatSelectionFlags

// isMessageUnreadCore summed over `messages`, without per-message adapter objects.
export function countUnreadMessages(
	messages: readonly ChatMessage[],
	chat: Chat,
	userId: bigint | undefined,
	blocked: BlockedUsers = EMPTY_BLOCKED_USERS
): number {
	return countUnreadCore(
		messages,
		{ muted: chat.muted, lastFocus: chatLastFocus(chat), hasLastMessage: !!chat.lastMessage },
		userId,
		message => message.sentTimestamp,
		message => message.inner.senderId,
		message => isBlocked({ userId: message.inner.senderId, email: message.inner.senderEmail }, blocked)
	)
}

export function chatHasUnread(
	c: Chat,
	userId: bigint,
	blocked: BlockedUsers = EMPTY_BLOCKED_USERS,
	getMessages?: (uuid: string) => readonly ChatMessage[] | undefined
): boolean {
	return chatHasUnreadCore(
		{ muted: c.muted, lastFocus: chatLastFocus(c) },
		c.lastMessage
			? { sentTimestamp: c.lastMessage.sentTimestamp, senderId: c.lastMessage.inner.senderId, senderEmail: c.lastMessage.inner.senderEmail }
			: undefined,
		userId,
		sender => isBlocked(sender, blocked),
		() => getMessages?.(c.uuid)?.map(m => ({ sentTimestamp: m.sentTimestamp, senderId: m.inner.senderId, senderEmail: m.inner.senderEmail }))
	)
}

/**
 * Whether `message` is the first one after the chat's last focus, given the message before it. The caller
 * checks the sender.
 */
export function startsUnreadMessages(message: ChatMessage, prevMessage: ChatMessage | undefined, chat: Chat): boolean {
	const lastFocus = chatLastFocus(chat)

	return message.sentTimestamp > lastFocus && !(prevMessage && prevMessage.sentTimestamp > lastFocus)
}

/**
 * Whether a chat's cached message page already ends at the listing's `lastMessage`, so re-reading it
 * would return what is held. Compared on edit and embed state too: an edit keeps the uuid. Optimistic
 * copies (uuid still the local inflight id) are not server messages and are skipped.
 */
export function cachedMessagesMatchLastMessage(chat: Chat, messages: readonly ChatMessageWithInflightId[] | undefined): boolean {
	if (!messages) {
		return false
	}

	let newest: ChatMessageWithInflightId | undefined

	for (const message of messages) {
		if (message.inflightId !== NO_INFLIGHT_ID && message.inner.uuid === message.inflightId) {
			continue
		}

		if (!newest || message.sentTimestamp > newest.sentTimestamp) {
			newest = message
		}
	}

	const last = chat.lastMessage

	if (!last || !newest) {
		return !last && !newest
	}

	return (
		newest.inner.uuid === last.inner.uuid &&
		newest.editedTimestamp === last.editedTimestamp &&
		newest.inner.message === last.inner.message &&
		newest.embedDisabled === last.embedDisabled
	)
}

/**
 * The chats the list holds: owned by us or holding a message, minus 1:1s with a blocked user.
 * Membership of this set decides whether a chat can stay selected; a search only hides rows.
 */
export function visibleChats(chats: readonly Chat[], selfUserId: bigint | undefined, blocked: BlockedUsers): Chat[] {
	return chats.filter(chat => isListedChat(chat, selfUserId) && !isOneOnOneWithBlocked(chat, selfUserId, blocked))
}

/** The chats whose shown name, last message or participants match the search. */
export function filterChatsBySearchQuery(
	chats: Chat[],
	searchQuery: string,
	selfUserId: bigint | undefined,
	soloFallback: string
): Chat[] {
	const query = searchQuery.toLowerCase().trim()

	if (query.length === 0) {
		return chats
	}

	return chats.filter(chat => {
		if (selfUserId !== undefined && chatDisplayName(chat, selfUserId, soloFallback).toLowerCase().includes(query)) {
			return true
		}

		if (chat.lastMessage?.inner.message?.toLowerCase().includes(query)) {
			return true
		}

		return chat.participants.some(
			participant => participant.email.toLowerCase().includes(query) || contactDisplayName(participant).toLowerCase().includes(query)
		)
	})
}

/**
 * Returns true iff every chat in `visibleChats` is present in `selectedChats`
 * (matched by uuid), AND `visibleChats` is non-empty.
 *
 * Deliberately UUID-based rather than count-based so that a new chat arriving
 * while selection mode is active (causing `visibleChats.length` to diverge from
 * `selectedChats.length`) does not incorrectly flip the toggle label.
 */
export function allVisibleChatsSelected(visibleChats: readonly Chat[], selectedChats: readonly Chat[]): boolean {
	if (visibleChats.length === 0) {
		return false
	}

	const selectedUuids = new Set(selectedChats.map(c => c.uuid))

	return visibleChats.every(c => selectedUuids.has(c.uuid))
}

export function aggregateChatSelectionFlags(
	chats: readonly Chat[],
	userId: bigint | undefined,
	blocked: BlockedUsers = EMPTY_BLOCKED_USERS,
	getMessages?: (uuid: string) => readonly ChatMessage[] | undefined
): ChatSelectionFlags {
	if (chats.length === 0 || userId === undefined) {
		return EMPTY_CHAT_FLAGS
	}

	let includesMuted = false
	let everyOwnedBySelf = true
	let selfIsParticipantNotOwnerOfEvery = true
	let includesUnread = false
	let includesUndecryptable = false

	for (const c of chats) {
		if (c.muted) {
			includesMuted = true
		}

		const isOwner = c.ownerId === userId
		const isParticipant = c.participants.some(p => p.userId === userId)

		if (!isOwner) {
			everyOwnedBySelf = false
		}

		if (isOwner || !isParticipant) {
			selfIsParticipantNotOwnerOfEvery = false
		}

		if (chatHasUnread(c, userId, blocked, getMessages)) {
			includesUnread = true
		}

		if (c.undecryptable) {
			includesUndecryptable = true
		}
	}

	return {
		count: chats.length,
		includesMuted,
		everyOwnedBySelf,
		selfIsParticipantNotOwnerOfEvery,
		includesUnread,
		includesUndecryptable
	}
}
