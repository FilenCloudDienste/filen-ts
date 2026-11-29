import { isBlocked, type BlockedUsers } from "./blocking"
import { chatDisplayNameCore, type NamedChat } from "./chatNames"
import { isMessageUnreadCore } from "./chatUnread"
import { contactDisplayName } from "./contacts"

// What a caller outside the root entry (the desktop host) needs beside the rule.
export { contactDisplayName } from "./contacts"
export { type BlockedUsers, deriveBlockedUsers, EMPTY_BLOCKED_USERS } from "./blocking"

// What a new chat message notifies, if anything: the one rule behind the desktop app's chat notifications. Takes
// pre-normalized shapes, as the wasm and Node-API chats differ (a `number` or `bigint` sender id, a flat or nested
// message), so each caller adapts its own.

// The OS truncates long bodies anyway; this only bounds what is handed to it.
export const NOTIFICATION_BODY_MAX_LENGTH = 200

let graphemes: Intl.Segmenter | null = null

// The first NOTIFICATION_BODY_MAX_LENGTH UTF-16 units, cut back to the start of the character there, so a body never
// ends in a lone surrogate or a broken-off piece of an emoji sequence (a flag, a toned or ZWJ emoji).
export function truncateNotificationBody(text: string): string {
	if (text.length <= NOTIFICATION_BODY_MAX_LENGTH) {
		return text
	}

	graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" })

	return text.slice(0, graphemes.segment(text).containing(NOTIFICATION_BODY_MAX_LENGTH)?.index ?? NOTIFICATION_BODY_MAX_LENGTH)
}

export interface NotificationMessage {
	senderId: bigint
	senderEmail: string
	senderNickName?: string | undefined
	// undefined: the message did not decrypt.
	message?: string | undefined
	sentTimestamp: bigint
}

export interface NotificationChat extends NamedChat {
	muted: boolean
	// undefined for a chat this account never focused, read as the epoch (as the server's unread count does).
	lastFocus?: bigint | undefined
	// The chat's key did not decrypt.
	undecryptable: boolean
}

export interface NotificationContent {
	title: string
	body: string
}

export interface ChatNotificationLabels {
	undecryptableChat: string
	soloFallback: string
	undecryptableMessage: string
}

// A new message is worth a notification when it counts as unread (someone else's, sender not blocked, chat not
// muted: the same rule the unread badge counts). A chat not known yet (its first message can beat the chat itself)
// has no mute state to read, so only the sender checks apply.
export function chatMessageNotification(
	message: NotificationMessage,
	chat: NotificationChat | undefined,
	userId: bigint | undefined,
	blocked: BlockedUsers,
	labels: ChatNotificationLabels
): NotificationContent | null {
	if (userId === undefined) {
		return null
	}

	const senderBlocked = (sender: { userId: bigint; email: string }) => isBlocked(sender, blocked)
	const notify =
		chat === undefined
			? message.senderId !== userId && !senderBlocked({ userId: message.senderId, email: message.senderEmail })
			: isMessageUnreadCore(
					message,
					{ muted: chat.muted, lastFocus: chat.lastFocus ?? 0n, hasLastMessage: true },
					userId,
					senderBlocked
				)

	if (!notify) {
		return null
	}

	const sender = contactDisplayName({ email: message.senderEmail, nickName: message.senderNickName })
	const text = truncateNotificationBody(message.message ?? labels.undecryptableMessage)

	if (chat === undefined) {
		return { title: sender, body: text }
	}

	// A group names the chat and prefixes the sender; a conversation with one other person is titled by them.
	return {
		title: chat.undecryptable ? labels.undecryptableChat : chatDisplayNameCore(chat, userId, labels.soloFallback),
		body: chat.participants.length > 2 ? `${sender}: ${text}` : text
	}
}
