import { describe, it, expect } from "vitest"
import {
	aggregateChatSelectionFlags,
	allVisibleChatsSelected,
	EMPTY_CHAT_FLAGS,
	chatHasUnread,
	countUnreadMessages,
	cachedMessagesMatchLastMessage,
	filterChatsBySearchQuery,
	startsUnreadMessages
} from "@/features/chats/chatSelectors"
import { chatLastFocus, deriveBlockedUsers, isBlocked, isMessageUnreadCore, type BlockedUsers } from "@filen/shared"
import type { ChatParticipant } from "@filen/sdk-rs"
import type { Chat, ChatMessage } from "@/types"
import type { ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"

const ME = 100n
const SOMEONE_ELSE = 200n

function participant(userId: bigint): ChatParticipant {
	return { userId } as ChatParticipant
}

function chatMessage(senderId: bigint, sentTimestamp: bigint, undecryptable = false): ChatMessage {
	return {
		sentTimestamp,
		inner: { senderId },
		undecryptable
	} as unknown as ChatMessage
}

function chat(overrides: Partial<Chat> = {}): Chat {
	return {
		uuid: "c",
		ownerId: ME,
		muted: false,
		participants: [],
		undecryptable: false,
		...overrides
	} as Chat
}

describe("allVisibleChatsSelected", () => {
	it("false when visibleChats is empty (nothing to select)", () => {
		expect(allVisibleChatsSelected([], [])).toBe(false)
	})

	it("false when selectedChats is empty but visibleChats is not", () => {
		expect(allVisibleChatsSelected([chat()], [])).toBe(false)
	})

	it("true when every visible chat is selected (counts match, same UUIDs)", () => {
		const a = chat({ uuid: "a" })
		const b = chat({ uuid: "b" })

		expect(allVisibleChatsSelected([a, b], [a, b])).toBe(true)
	})

	it("true when selectedChats has more entries than visible (new chat deselected after list shrinks)", () => {
		// selectedChats may carry stale entries; only visible UUIDs matter
		const a = chat({ uuid: "a" })
		const b = chat({ uuid: "b" })
		const extra = chat({ uuid: "extra" })

		expect(allVisibleChatsSelected([a, b], [a, b, extra])).toBe(true)
	})

	it("false when a new chat arrives (visibleChats grows) and the new one is NOT selected", () => {
		const a = chat({ uuid: "a" })
		const b = chat({ uuid: "b" })
		const newChat = chat({ uuid: "new" })

		// User had selected a + b; newChat arrives in visibleChats but is not selected
		expect(allVisibleChatsSelected([a, b, newChat], [a, b])).toBe(false)
	})

	it("true when a new chat arrives and it IS also in selectedChats", () => {
		const a = chat({ uuid: "a" })
		const b = chat({ uuid: "b" })
		const newChat = chat({ uuid: "new" })

		expect(allVisibleChatsSelected([a, b, newChat], [a, b, newChat])).toBe(true)
	})

	it("false when only a subset of visible chats are selected", () => {
		const a = chat({ uuid: "a" })
		const b = chat({ uuid: "b" })

		expect(allVisibleChatsSelected([a, b], [a])).toBe(false)
	})
})

describe("EMPTY_CHAT_FLAGS", () => {
	it("has count 0", () => {
		expect(EMPTY_CHAT_FLAGS.count).toBe(0)
	})

	it("has includesUndecryptable false", () => {
		expect(EMPTY_CHAT_FLAGS.includesUndecryptable).toBe(false)
	})

	it("has everyOwnedBySelf false", () => {
		expect(EMPTY_CHAT_FLAGS.everyOwnedBySelf).toBe(false)
	})

	it("has includesMuted false", () => {
		expect(EMPTY_CHAT_FLAGS.includesMuted).toBe(false)
	})

	it("has selfIsParticipantNotOwnerOfEvery false", () => {
		expect(EMPTY_CHAT_FLAGS.selfIsParticipantNotOwnerOfEvery).toBe(false)
	})

	it("has includesUnread false", () => {
		expect(EMPTY_CHAT_FLAGS.includesUnread).toBe(false)
	})

	it("mutation is silently ignored (frozen)", () => {
		const before = EMPTY_CHAT_FLAGS.count
		// In strict mode a mutation of a frozen object would throw,
		// but in a vitest node env assignment to a frozen property is silently dropped.
		// Either way the value must not change.
		try {
			EMPTY_CHAT_FLAGS.count = 999
		} catch {
			// thrown in strict mode — acceptable
		}

		expect(EMPTY_CHAT_FLAGS.count).toBe(before)
	})
})

describe("aggregateChatSelectionFlags", () => {
	it("returns EMPTY_CHAT_FLAGS on empty selection", () => {
		expect(aggregateChatSelectionFlags([], ME)).toBe(EMPTY_CHAT_FLAGS)
	})

	it("returns EMPTY_CHAT_FLAGS when userId is undefined", () => {
		expect(aggregateChatSelectionFlags([chat()], undefined)).toBe(EMPTY_CHAT_FLAGS)
	})

	it("counts chats — single element", () => {
		expect(aggregateChatSelectionFlags([chat()], ME).count).toBe(1)
	})

	it("counts chats — multiple elements", () => {
		expect(aggregateChatSelectionFlags([chat(), chat(), chat()], ME).count).toBe(3)
	})

	it("includesMuted true when any chat is muted", () => {
		expect(aggregateChatSelectionFlags([chat(), chat({ muted: true })], ME).includesMuted).toBe(true)
	})

	it("includesMuted false when none muted", () => {
		expect(aggregateChatSelectionFlags([chat(), chat()], ME).includesMuted).toBe(false)
	})

	it("everyOwnedBySelf true when user owns all", () => {
		expect(aggregateChatSelectionFlags([chat(), chat()], ME).everyOwnedBySelf).toBe(true)
	})

	it("everyOwnedBySelf false if any chat is owned by someone else", () => {
		expect(aggregateChatSelectionFlags([chat(), chat({ ownerId: SOMEONE_ELSE })], ME).everyOwnedBySelf).toBe(false)
	})

	it("selfIsParticipantNotOwnerOfEvery: true when user is participant + not owner of all", () => {
		const participated = chat({
			ownerId: SOMEONE_ELSE,
			participants: [participant(ME)]
		})

		expect(aggregateChatSelectionFlags([participated, participated], ME).selfIsParticipantNotOwnerOfEvery).toBe(true)
	})

	it("selfIsParticipantNotOwnerOfEvery: false if user owns any chat", () => {
		const owned = chat()
		const participated = chat({
			ownerId: SOMEONE_ELSE,
			participants: [participant(ME)]
		})

		expect(aggregateChatSelectionFlags([owned, participated], ME).selfIsParticipantNotOwnerOfEvery).toBe(false)
	})

	it("selfIsParticipantNotOwnerOfEvery: false if user is missing from a participant list", () => {
		const stranger = chat({
			ownerId: SOMEONE_ELSE,
			participants: [participant(SOMEONE_ELSE + 1n)]
		})

		expect(aggregateChatSelectionFlags([stranger], ME).selfIsParticipantNotOwnerOfEvery).toBe(false)
	})

	it("selfIsParticipantNotOwnerOfEvery: false when user is both owner and participant", () => {
		// Edge case: ownerId === userId AND userId also appears in participants.
		// The isOwner clause fires before the !isParticipant check, so the flag
		// correctly resets to false (owner cannot "leave", they must delete).
		const ownerWhoIsAlsoParticipant = chat({
			ownerId: ME,
			participants: [participant(ME), participant(SOMEONE_ELSE)]
		})

		expect(aggregateChatSelectionFlags([ownerWhoIsAlsoParticipant], ME).selfIsParticipantNotOwnerOfEvery).toBe(false)
	})

	it("combined: mixed muted + owner state", () => {
		const flags = aggregateChatSelectionFlags(
			[chat({ muted: true }), chat({ ownerId: SOMEONE_ELSE, participants: [participant(ME)] })],
			ME
		)

		expect(flags.count).toBe(2)
		expect(flags.includesMuted).toBe(true)
		expect(flags.everyOwnedBySelf).toBe(false)
		expect(flags.selfIsParticipantNotOwnerOfEvery).toBe(false)
	})
})

// Raw predicate coverage (muted/lastFocus/self/boundary matrices) moved to @filen/shared's
// src/tests/chatUnread.test.ts (chatHasUnreadCore) — these are thin adapter tests proving mobile's
// nested `.inner.senderId`/`.inner.senderEmail` shape and `lastFocus`/`lastMessage` mapping wire
// correctly into the shared core.
describe("chatHasUnread", () => {
	it("true when other user sent a newer message after lastFocus", () => {
		const c = chat({
			lastFocus: 100n as unknown as Chat["lastFocus"],
			lastMessage: chatMessage(SOMEONE_ELSE, 200n)
		})

		expect(chatHasUnread(c, ME)).toBe(true)
	})

	it("true when no lastFocus (undefined / never focused, read as the epoch)", () => {
		const c = chat({ lastMessage: chatMessage(SOMEONE_ELSE, 200n) })

		expect(chatHasUnread(c, ME)).toBe(true)
	})

	it("false when never focused and the only message is our own", () => {
		expect(chatHasUnread(chat({ lastMessage: chatMessage(ME, 200n) }), ME)).toBe(false)
	})

	it("true when chat.lastFocus is explicitly null (never focused)", () => {
		const c = chat({
			lastFocus: null as unknown as Chat["lastFocus"],
			lastMessage: chatMessage(SOMEONE_ELSE, 200n)
		})

		expect(chatHasUnread(c, ME)).toBe(true)
	})

	it("false when no lastMessage", () => {
		const c = chat({ lastFocus: 100n as unknown as Chat["lastFocus"] })

		expect(chatHasUnread(c, ME)).toBe(false)
	})

	it("true when message is undecryptable but still newer (undecryptable flag does not suppress unread)", () => {
		// chatHasUnread does not inspect the undecryptable flag on the message;
		// an undecryptable message still contributes to the unread calculation.
		const c = chat({
			lastFocus: 100n as unknown as Chat["lastFocus"],
			lastMessage: chatMessage(SOMEONE_ELSE, 200n, true)
		})

		expect(chatHasUnread(c, ME)).toBe(true)
	})
})

describe("aggregateChatSelectionFlags includesUnread", () => {
	it("false when no chats have unread", () => {
		const all = chat()

		expect(aggregateChatSelectionFlags([all, all], ME).includesUnread).toBe(false)
	})

	it("true when any chat has unread", () => {
		const read = chat()
		const unread = chat({
			lastFocus: 100n as unknown as Chat["lastFocus"],
			lastMessage: chatMessage(SOMEONE_ELSE, 200n)
		})

		expect(aggregateChatSelectionFlags([read, unread], ME).includesUnread).toBe(true)
	})

	it("false when the only chat with a newer message is muted", () => {
		const muted = chat({
			muted: true,
			lastFocus: 100n as unknown as Chat["lastFocus"],
			lastMessage: chatMessage(SOMEONE_ELSE, 200n)
		})

		expect(aggregateChatSelectionFlags([muted], ME).includesUnread).toBe(false)
	})
})

describe("aggregateChatSelectionFlags includesUndecryptable", () => {
	it("false when no chats are undecryptable", () => {
		expect(aggregateChatSelectionFlags([chat(), chat()], ME).includesUndecryptable).toBe(false)
	})

	it("true when any chat is undecryptable", () => {
		expect(aggregateChatSelectionFlags([chat(), chat({ undecryptable: true })], ME).includesUndecryptable).toBe(true)
	})

	it("EMPTY_CHAT_FLAGS has includesUndecryptable false", () => {
		expect(EMPTY_CHAT_FLAGS.includesUndecryptable).toBe(false)
	})

	it("true when every chat is undecryptable", () => {
		const u1 = chat({ undecryptable: true })
		const u2 = chat({ uuid: "c2", undecryptable: true })

		expect(aggregateChatSelectionFlags([u1, u2], ME).includesUndecryptable).toBe(true)
	})
})

// Raw predicate coverage (muted/lastFocus/self/boundary matrices) lives in @filen/shared's
// src/tests/chatUnread.test.ts (isMessageUnreadCore) — these are thin adapter tests proving mobile's
// nested `.inner.senderId`/`.inner.senderEmail` shape and `lastFocus`/`lastMessage` mapping wire
// correctly into the shared core.
describe("countUnreadMessages adapter mapping", () => {
	it("0 when userId is undefined (settled behaviour: userId === undefined ⇒ not unread)", () => {
		const msg = chatMessage(SOMEONE_ELSE, 200n)
		const c = chat({
			lastFocus: 100n as unknown as Chat["lastFocus"],
			lastMessage: chatMessage(SOMEONE_ELSE, 200n)
		})

		expect(countUnreadMessages([msg], c, undefined)).toBe(0)
	})

	it("counts every message from someone else in a chat never focused (undefined lastFocus)", () => {
		const messages = [chatMessage(SOMEONE_ELSE, 200n), chatMessage(ME, 250n), chatMessage(SOMEONE_ELSE, 300n)]

		expect(countUnreadMessages(messages, chat({ lastMessage: chatMessage(SOMEONE_ELSE, 300n) }), ME)).toBe(2)
	})

	it("1 when chat.lastFocus is explicitly null (never focused)", () => {
		const msg = chatMessage(SOMEONE_ELSE, 200n)
		const c = chat({
			lastFocus: null as unknown as Chat["lastFocus"],
			lastMessage: chatMessage(SOMEONE_ELSE, 200n)
		})

		expect(countUnreadMessages([msg], c, ME)).toBe(1)
	})

	it("0 when chat has no lastMessage (hasLastMessage derived from `!!chat.lastMessage`)", () => {
		const msg = chatMessage(SOMEONE_ELSE, 200n)
		const c = chat({
			lastFocus: 100n as unknown as Chat["lastFocus"]
			// no lastMessage
		})

		expect(countUnreadMessages([msg], c, ME)).toBe(0)
	})

	it("1 when sentTimestamp > lastFocus and sender is someone else", () => {
		const msg = chatMessage(SOMEONE_ELSE, 200n)
		const c = chat({
			lastFocus: 100n as unknown as Chat["lastFocus"],
			lastMessage: msg
		})

		expect(countUnreadMessages([msg], c, ME)).toBe(1)
	})
})

// The per-message predicate countUnreadMessages must match: the shared core behind mobile's adapter mapping.
function isMessageUnreadOracle(message: ChatMessage, c: Chat, userId: bigint | undefined, blocked: BlockedUsers): boolean {
	return isMessageUnreadCore(
		{ sentTimestamp: message.sentTimestamp, senderId: message.inner.senderId, senderEmail: message.inner.senderEmail },
		{ muted: c.muted, lastFocus: chatLastFocus(c), hasLastMessage: !!c.lastMessage },
		userId,
		sender => isBlocked(sender, blocked)
	)
}

describe("countUnreadMessages", () => {
	const BLOCKED = 99n
	const blocked = deriveBlockedUsers([{ uuid: "x", userId: BLOCKED, email: "spam@x.com", avatar: undefined, nickName: "S", timestamp: 0n }] as never)
	const byEmail = { ...chatMessage(300n, 500n), inner: { senderId: 300n, senderEmail: "spam@x.com" } } as unknown as ChatMessage
	const messages = [
		chatMessage(SOMEONE_ELSE, 200n),
		chatMessage(SOMEONE_ELSE, 50n),
		chatMessage(ME, 300n),
		chatMessage(BLOCKED, 400n),
		byEmail,
		chatMessage(SOMEONE_ELSE, 600n)
	]
	const lastMessage = chatMessage(SOMEONE_ELSE, 600n)

	it.each([
		["plain", chat({ lastFocus: 100n as unknown as Chat["lastFocus"], lastMessage }), ME],
		["muted", chat({ muted: true, lastFocus: 100n as unknown as Chat["lastFocus"], lastMessage }), ME],
		["null lastFocus", chat({ lastFocus: null as unknown as Chat["lastFocus"], lastMessage }), ME],
		["no lastMessage", chat({ lastFocus: 100n as unknown as Chat["lastFocus"] }), ME],
		["no user", chat({ lastFocus: 100n as unknown as Chat["lastFocus"], lastMessage }), undefined]
	])("equals the per-message predicate filter: %s", (_, c, userId) => {
		expect(countUnreadMessages(messages, c, userId, blocked)).toBe(messages.filter(m => isMessageUnreadOracle(m, c, userId, blocked)).length)
	})

	it("skips own, already-read and blocked (by id or email) senders", () => {
		expect(countUnreadMessages(messages, chat({ lastFocus: 100n as unknown as Chat["lastFocus"], lastMessage }), ME, blocked)).toBe(2)
	})
})

describe("startsUnreadMessages", () => {
	const focused = chat({ lastFocus: 100n as unknown as Chat["lastFocus"] })

	it("true only for the first message after lastFocus", () => {
		expect(startsUnreadMessages(chatMessage(SOMEONE_ELSE, 200n), chatMessage(SOMEONE_ELSE, 100n), focused)).toBe(true)
		expect(startsUnreadMessages(chatMessage(SOMEONE_ELSE, 300n), chatMessage(SOMEONE_ELSE, 200n), focused)).toBe(false)
		expect(startsUnreadMessages(chatMessage(SOMEONE_ELSE, 100n), undefined, focused)).toBe(false)
	})

	it("true for the oldest message of a chat never focused, false for the ones after it", () => {
		expect(startsUnreadMessages(chatMessage(SOMEONE_ELSE, 200n), undefined, chat())).toBe(true)
		expect(startsUnreadMessages(chatMessage(SOMEONE_ELSE, 300n), chatMessage(SOMEONE_ELSE, 200n), chat())).toBe(false)
	})
})

describe("filterChatsBySearchQuery", () => {
	const person = (userId: bigint, email: string, nickName = "") => ({ userId, email, nickName }) as ChatParticipant
	const text = (message: string) => ({ ...chatMessage(SOMEONE_ELSE, 1n), inner: { senderId: SOMEONE_ELSE, message } }) as ChatMessage
	const named = chat({ uuid: "named", name: "Project Alpha" })
	const byMessage = chat({ uuid: "message", name: "x", lastMessage: text("See you TOMORROW") })
	const byEmail = chat({ uuid: "email", name: "x", participants: [person(ME, "me@x.io"), person(SOMEONE_ELSE, "bob@x.io")] })
	const byNickName = chat({ uuid: "nick", name: "x", participants: [person(SOMEONE_ELSE, "c@x.io", "Carol")] })
	const solo = chat({ uuid: "solo", participants: [] })
	const all = [named, byMessage, byEmail, byNickName, solo]

	it.each([
		["the chat name", " alpha ", ["named"]],
		["the last message", "tomorrow", ["message"]],
		["a participant's email", "BOB@", ["email"]],
		["a participant's nickname", "carol", ["nick"]],
		["the name shown for a chat without others", "just", ["solo"]],
		["nothing", "zzz", []]
	])("matches %s", (_, query, uuids) => {
		expect(filterChatsBySearchQuery(all, query, ME, "Just you").map(c => c.uuid)).toEqual(uuids)
	})

	it.each([
		["NFC", "NFD"],
		["NFD", "NFC"]
	])("finds a %s name, message or nickname with a %s query", (textForm, queryForm) => {
		const accented = [
			chat({ uuid: "name", name: "Café".normalize(textForm) }),
			chat({ uuid: "text", name: "x", lastMessage: text("At the café".normalize(textForm)) }),
			chat({ uuid: "person", name: "x", participants: [person(SOMEONE_ELSE, "d@x.io", "Café Owner".normalize(textForm))] })
		]

		expect(filterChatsBySearchQuery([...all, ...accented], "café".normalize(queryForm), ME, "Just you")).toEqual(accented)
	})

	it("keeps every chat without a query", () => {
		expect(filterChatsBySearchQuery(all, "", ME, "Just you")).toEqual(all)
	})
})

describe("cachedMessagesMatchLastMessage", () => {
	function msg(uuid: string, sentTimestamp: bigint, overrides: Partial<ChatMessageWithInflightId> = {}): ChatMessageWithInflightId {
		return {
			inner: { uuid, message: `text ${uuid}` },
			sentTimestamp,
			editedTimestamp: 0n,
			edited: false,
			embedDisabled: false,
			inflightId: "",
			...overrides
		} as unknown as ChatMessageWithInflightId
	}

	it("false when nothing is cached", () => {
		expect(cachedMessagesMatchLastMessage(chat({ lastMessage: msg("a", 1n) }), undefined)).toBe(false)
	})

	it("true when the newest cached message is lastMessage", () => {
		expect(cachedMessagesMatchLastMessage(chat({ lastMessage: msg("b", 2n) }), [msg("b", 2n), msg("a", 1n)])).toBe(true)
	})

	it("false when lastMessage moved to a message the cache does not hold", () => {
		expect(cachedMessagesMatchLastMessage(chat({ lastMessage: msg("c", 3n) }), [msg("a", 1n), msg("b", 2n)])).toBe(false)
	})

	it("false for the same uuid with a later edit", () => {
		expect(
			cachedMessagesMatchLastMessage(chat({ lastMessage: msg("b", 2n, { editedTimestamp: 9n, edited: true }) }), [msg("b", 2n)])
		).toBe(false)
	})

	it("false for the same uuid with different content", () => {
		const last = msg("b", 2n)

		expect(cachedMessagesMatchLastMessage(chat({ lastMessage: last }), [{ ...last, inner: { ...last.inner, message: "old" } }])).toBe(false)
	})

	it("false when embeds were disabled on lastMessage", () => {
		expect(cachedMessagesMatchLastMessage(chat({ lastMessage: msg("b", 2n, { embedDisabled: true }) }), [msg("b", 2n)])).toBe(false)
	})

	it("true for an empty chat with an empty cached page, false when the cache still holds messages", () => {
		expect(cachedMessagesMatchLastMessage(chat(), [])).toBe(true)
		expect(cachedMessagesMatchLastMessage(chat(), [msg("a", 1n)])).toBe(false)
	})

	it("false for a chat with a lastMessage but an empty cached page", () => {
		expect(cachedMessagesMatchLastMessage(chat({ lastMessage: msg("a", 1n) }), [])).toBe(false)
	})

	it("ignores an optimistic copy newer than lastMessage", () => {
		const pending = msg("local-1", 5n, { inflightId: "local-1" })

		expect(cachedMessagesMatchLastMessage(chat({ lastMessage: msg("b", 2n) }), [msg("b", 2n), pending])).toBe(true)
	})

	it("counts an own committed message that still carries its inflight id", () => {
		const committed = msg("server-b", 2n, { inflightId: "local-1" })

		expect(cachedMessagesMatchLastMessage(chat({ lastMessage: msg("server-b", 2n) }), [msg("a", 1n), committed])).toBe(true)
	})
})
