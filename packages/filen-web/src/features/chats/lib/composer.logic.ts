import type { ChatMessage, ChatMessagePartial, ChatParticipant } from "@filen/sdk-rs"
import { matchesCombo, type ChordEvent } from "@filen/shared/keymap"
import { MAX_CHAT_MESSAGE_LENGTH, chatMessageRoom, nameSearchKey, replaceTextRange } from "@filen/shared"
import { matchesContactSearch, sortContactsByDisplayName } from "@/features/contacts/components/contactsList.logic"
import { isOwnMessage } from "@/features/chats/lib/sender"

// Pure, testable core of the chat composer — a port of filen-mobile's input send()/autocomplete logic
// (features/chats/components/chat/input/*). No React/store/IO here; composer.tsx is the thin shell that
// wires these to a <textarea>, the composer store and the send outbox.

// The server limits the ENCRYPTED message and the SDK checks nothing, so @filen/shared's chatMessageLimit measures
// what is sent. Sends over the cap are BLOCKED (button disabled + a near-limit counter), never truncated.
export { MAX_CHAT_MESSAGE_LENGTH }
// Surface the remaining-char counter once within this many chars of the cap (quiet until it matters).
export const CHAR_COUNTER_THRESHOLD = 512

// The last draft measured: a render asks for its limit, its counter and its remaining count.
let measured = { value: "", room: MAX_CHAT_MESSAGE_LENGTH }

export function isOverLimit(value: string): boolean {
	return remainingChars(value) < 0
}

// How many plain characters still fit, or, negative, how many at the end do not.
export function remainingChars(value: string): number {
	if (value !== measured.value) {
		measured = { value, room: chatMessageRoom(value) }
	}

	return measured.room
}

// Non-ASCII text takes several bytes a character, so while it fits no count of remaining characters is right.
export function shouldShowCounter(value: string): boolean {
	const remaining = remainingChars(value)

	return remaining < 0 || (remaining <= CHAR_COUNTER_THRESHOLD && !/[\u0080-\uffff]/.test(value))
}

// Send is allowed on any non-blank, within-limit body. NOT gated on connectivity — an offline send is
// the whole point of the outbox (it queues + persists, then flushes on reconnect).
export function canSend(value: string): boolean {
	return value.trim().length > 0 && !isOverLimit(value)
}

// Attach-menu pre-gate — UNLIKE send above, attach genuinely needs network right now (it starts an
// upload / opens the drive picker, neither of which queues), so this one DOES gate on connectivity.
// Kept alongside canSend precisely so the asymmetry between them reads as deliberate, not an
// oversight — see composer.tsx's own header comment. Also pre-gated on the account's own Pro status —
// createFileLink/createDirectoryLink (attachments.ts's own tail) reject on a free account server-side
// either way, but surfacing that AFTER an upload has already run is a wasted round trip and a late,
// confusing rejection; disabling the trigger up front is the proactive version of the same gate.
export function isAttachDisabled(uploadingCount: number, isOnline: boolean, isPro: boolean): boolean {
	return uploadingCount > 0 || !isOnline || !isPro
}

// Inserts a just-created attachment public-link url at the END of the current draft — mobile/old-web
// both append rather than caret-inserting an attachment (unlike mention/emoji, which replace the
// in-progress trigger token at the caret). A blank draft becomes just the url; a non-blank one gets a
// single separating space (never a newline — the composer is a single logical message, and a bare url
// on its own trailing token is exactly what embeds.logic.ts's classifier needs to recognize it later).
export function appendAttachmentUrl(draft: string, url: string): string {
	const trimmedEnd = draft.trimEnd()

	return trimmedEnd.length === 0 ? url : `${trimmedEnd} ${url}`
}

// The files a paste into the composer attaches. None when it also carries text: office apps and browsers put a
// picture of the copied selection beside its text, and that paste is the text.
export function pastedFiles(data: Pick<DataTransfer, "files" | "getData">): File[] {
	if (data.files.length === 0 || data.getData("text/plain").length > 0) {
		return []
	}

	return Array.from(data.files)
}

// Enter sends, Shift+Enter inserts a newline (the browser default). null for any other key or chord: Ctrl, Cmd
// or Alt with Enter is some shortcut's, never a send.
export function enterIntent(event: {
	key: string
	shiftKey: boolean
	ctrlKey: boolean
	metaKey: boolean
	altKey: boolean
}): "send" | "newline" | null {
	if (event.key !== "Enter" || event.ctrlKey || event.metaKey || event.altKey) {
		return null
	}

	return event.shiftKey ? "newline" : "send"
}

// The message field's own commands (keymap.ts chats.composer.*), as their live combos.
export interface ComposerKeys {
	send: string
	newline: string
	editLast: string
	cancel: string
	inlineCode: string
	attach: string
	attachFromDrive: string
}

export type ComposerKeyIntent = keyof ComposerKeys

const COMPOSER_KEY_ORDER: readonly ComposerKeyIntent[] = [
	"send",
	"newline",
	"cancel",
	"editLast",
	"inlineCode",
	"attach",
	"attachFromDrive"
]

// The command a keydown in the message field runs, or null. Chords match exactly (the shared matcher), so
// Ctrl/Cmd/Alt+Enter is no send unless bound to one; the first binding listed wins when two share a key.
export function composerKeyIntent(event: ChordEvent, keys: ComposerKeys, mac: boolean): ComposerKeyIntent | null {
	for (const intent of COMPOSER_KEY_ORDER) {
		if (matchesCombo(event, keys[intent], mac)) {
			return intent
		}
	}

	return null
}

// Shift+Enter alone: the field inserts the line break itself, with the browser's own undo.
export function isNativeLineBreak(event: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): boolean {
	return event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
}

// ArrowUp in an EMPTY composer edits the last own message (old-web affordance; mobile has no equivalent
// — kept because it is a small, loved web power-shortcut). Only fires on a truly
// empty input so it never hijacks caret navigation inside a draft.
export function shouldEditLastOnArrowUp(value: string): boolean {
	return value.length === 0
}

// The composer's per-chat mode. "reply" pins a quoted target above the input (embedded on the send as a
// denormalized ChatMessagePartial); "edit" loads a committed own message's text for an in-place edit
// (online-best-effort, NOT outbox-queued — parity with mobile/old-web).
export type ChatComposerMode = { kind: "new" } | { kind: "reply"; message: ChatMessage } | { kind: "edit"; message: ChatMessage }

export const NEW_MODE: ChatComposerMode = { kind: "new" }

// Denormalized reply snapshot embedded in the send (uuid + sender fields + body), mirroring mobile. Only
// the load-bearing subset of ChatMessagePartial — exactOptionalPropertyTypes: absent avatar OMITS the key.
export function buildReplyPartial(message: ChatMessage): ChatMessagePartial {
	const base = {
		uuid: message.uuid,
		senderId: message.senderId,
		senderEmail: message.senderEmail,
		senderNickName: message.senderNickName
	} satisfies Omit<ChatMessagePartial, "senderAvatar" | "message">

	return {
		...base,
		...(message.senderAvatar !== undefined ? { senderAvatar: message.senderAvatar } : {}),
		...(message.message !== undefined ? { message: message.message } : {})
	}
}

// ── Autocomplete: mention (`@`) + emoji (`:`) ────────────────────────────────────────────────────────
// A trigger is "active" when, scanning back from the caret, the nearest trigger char sits at the start of
// the input or right after whitespace, and the token between it and the caret has no whitespace. This is
// the web-native equivalent of mobile's findClosestIndexString slice — same intent (don't match the `@`
// inside an email, don't keep the popup open once the token is completed with a space).

export interface TriggerQuery {
	// Index of the trigger char in the raw value (where the replacement begins).
	start: number
	// The token AFTER the trigger char, up to the caret (never contains whitespace).
	query: string
}

function activeTrigger(value: string, caret: number, trigger: string): TriggerQuery | null {
	if (caret <= 0 || caret > value.length) {
		return null
	}

	for (let i = caret - 1; i >= 0; i--) {
		const ch = value.charAt(i)

		if (ch === trigger) {
			const before = i === 0 ? "" : value.charAt(i - 1)

			if (i !== 0 && !/\s/.test(before)) {
				// Trigger is glued to a preceding non-space (e.g. the `@` in an email) — not an activation.
				return null
			}

			const query = value.slice(i + 1, caret)

			if (/\s/.test(query)) {
				return null
			}

			return { start: i, query }
		}

		if (/\s/.test(ch)) {
			return null
		}
	}

	return null
}

export function activeMentionQuery(value: string, caret: number): TriggerQuery | null {
	return activeTrigger(value, caret, "@")
}

// Emoji needs this many chars after the `:` before it opens so a lone `:` or a `http:` fragment doesn't
// spuriously trigger it.
const EMOJI_MIN_QUERY = 2

export function activeEmojiQuery(value: string, caret: number): TriggerQuery | null {
	const found = activeTrigger(value, caret, ":")

	if (found === null || found.query.length < EMOJI_MIN_QUERY) {
		return null
	}

	// A text smiley (":-D"), which the search would match to hyphens inside shortcodes. Only "-1" starts with one.
	if (found.query.startsWith("-") && found.query !== "-1") {
		return null
	}

	return found
}

// Filter conversation participants for a mention token: exclude self, match display-name OR email
// (case-insensitive substring), sort by display name. Empty query lists everyone (minus self).
export function filterMentionParticipants(
	participants: readonly ChatParticipant[],
	query: string,
	currentUserId: bigint | undefined
): ChatParticipant[] {
	const normalized = nameSearchKey(query)

	return sortContactsByDisplayName(
		participants.filter(participant => {
			if (currentUserId !== undefined && participant.userId === currentUserId) {
				return false
			}

			return matchesContactSearch(participant, normalized)
		})
	)
}

// Mentions are stored as `@<email> ` (raw text; MENTION_REGEX re-parses on render) — mobile parity.
export function applyMention(value: string, mention: TriggerQuery, participant: ChatParticipant): ReturnType<typeof replaceTextRange> {
	return replaceTextRange(value, mention.start, mention.start + 1 + mention.query.length, `@${participant.email} `)
}

// Replaces the in-progress `:token` with the given completion text (+ a trailing space to keep typing
// flowing). A standard emoji completes to its native unicode glyph; a custom (image-backed) one has no
// glyph, so the caller passes the literal `:name:` shortcode instead — composer.tsx's selectEmoji picks
// which.
export function applyEmoji(value: string, emoji: TriggerQuery, replacement: string): ReturnType<typeof replaceTextRange> {
	return replaceTextRange(value, emoji.start, emoji.start + 1 + emoji.query.length, `${replacement} `)
}

// The last CONFIRMED own message eligible for an ArrowUp edit: newest-first own, decryptable, committed
// message. Operates on the composed (ascending) thread list, so it scans from the end. `excludeUuids`
// carries the still-pending/failed optimistic entries (their uuid IS their inflightId, which the server
// doesn't know) so ArrowUp never loads an uncommitted send into edit mode.
export function lastEditableOwnMessage(
	messages: readonly ChatMessage[],
	currentUserId: bigint | undefined,
	excludeUuids?: ReadonlySet<string>
): ChatMessage | undefined {
	if (currentUserId === undefined) {
		return undefined
	}

	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]

		if (message === undefined) {
			continue
		}

		if (excludeUuids?.has(message.uuid) === true) {
			continue
		}

		if (message.message !== undefined && isOwnMessage(message, currentUserId)) {
			return message
		}
	}

	return undefined
}
