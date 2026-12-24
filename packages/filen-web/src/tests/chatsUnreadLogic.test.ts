import { describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { Chat, ChatMessage } from "@filen/sdk-rs"

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

// Wrapped (not spied: an ESM spy would not intercept sumUnread's own import) so the memo test can count
// recounts; every other caller still runs the real implementation.
vi.mock("@/features/chats/hooks/useChatUnreadCount", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/chats/hooks/useChatUnreadCount")>()

	return { ...actual, countUnreadMessages: vi.fn(actual.countUnreadMessages) }
})

import { isMessageUnread, chatHasUnread, chatLastFocus } from "@/features/chats/lib/unread.logic"
import { countUnreadMessages } from "@/features/chats/hooks/useChatUnreadCount"
import { sumUnread } from "@/features/chats/hooks/useChatsUnreadCount"
import { deriveBlockedUsers, EMPTY_BLOCKED_USERS } from "@filen/shared"
import { testUuid } from "@/tests/support/uuid"
import { mockChat as fixtureChat, mockChatMessage } from "@/tests/fixtures/sdk"

// With a last message newer than lastFocus, as the list serves a chat that has anything unread.
function mockChat(overrides: Partial<Chat> = {}): Chat {
	return fixtureChat({ lastFocus: 100n, lastMessage: mockMessage(), ...overrides })
}

function mockMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
	return mockChatMessage({ senderId: 2, senderEmail: "peer@x.io", senderNickName: "Peer", sentTimestamp: 200n, ...overrides })
}

// What the SDK hands over for a chat this account never focused: sdk-rs.d.ts types lastFocus as bigint,
// but an unset focus arrives as undefined.
function neverFocusedChat(overrides: Partial<Chat> = {}): Chat {
	return { ...mockChat(overrides), lastFocus: undefined } as unknown as Chat
}

const SELF = 1n

describe("chatLastFocus", () => {
	it("reads a chat never focused as the epoch, whether lastFocus is undefined or absent", () => {
		const absent: Partial<Chat> = mockChat()

		delete absent.lastFocus

		expect(chatLastFocus(neverFocusedChat())).toBe(0n)
		expect(chatLastFocus(absent)).toBe(0n)
	})

	it("passes a focus time through", () => {
		expect(chatLastFocus(mockChat({ lastFocus: 100n }))).toBe(100n)
	})
})

// Raw predicate coverage (muted/lastFocus/self/boundary/blocked-scan matrices) moved to
// @filen/shared's src/tests/chatUnread.test.ts (isMessageUnreadCore / chatHasUnreadCore) — these are
// thin adapter tests proving web's flat `senderId: number` → `BigInt()` coercion, the never-focused
// `lastFocus` read as the epoch, and `getMessages(uuid)` reader closure map correctly into the shared core.
describe("isMessageUnread", () => {
	it("is unread: a foreign message newer than lastFocus in an unmuted chat", () => {
		expect(isMessageUnread(mockMessage({ sentTimestamp: 200n }), mockChat({ lastFocus: 100n }), SELF)).toBe(true)
	})

	it("is unread: a foreign message in a chat this account never focused", () => {
		expect(isMessageUnread(mockMessage({ sentTimestamp: 200n }), neverFocusedChat(), SELF)).toBe(true)
	})

	it("is not unread: our own message in a chat this account never focused", () => {
		expect(isMessageUnread(mockMessage({ senderId: 1, sentTimestamp: 200n }), neverFocusedChat(), SELF)).toBe(false)
	})

	it("is not unread: our own message (senderId coerced from number to bigint before compare)", () => {
		expect(isMessageUnread(mockMessage({ senderId: 1, sentTimestamp: 200n }), mockChat(), SELF)).toBe(false)
	})

	it("is not unread: an unresolved current user id", () => {
		expect(isMessageUnread(mockMessage({ sentTimestamp: 200n }), mockChat(), undefined)).toBe(false)
	})

	it("is not unread: the sender is blocked by userId", () => {
		const blocked = deriveBlockedUsers([{ userId: 2n, email: "other@x.io" }])

		expect(isMessageUnread(mockMessage({ senderId: 2, sentTimestamp: 200n }), mockChat(), SELF, blocked)).toBe(false)
	})

	it("is not unread: the sender is blocked by email fallback (userId mismatch)", () => {
		const blocked = deriveBlockedUsers([{ userId: 999n, email: "peer@x.io" }])

		expect(
			isMessageUnread(mockMessage({ senderId: 2, senderEmail: "peer@x.io", sentTimestamp: 200n }), mockChat(), SELF, blocked)
		).toBe(false)
	})
})

describe("chatHasUnread (cheap boolean tier, with blocked cross-ref)", () => {
	it("true for a foreign newer lastMessage", () => {
		const chat = mockChat({ lastFocus: 0n, lastMessage: mockMessage({ senderId: 2, sentTimestamp: 900n }) })

		expect(chatHasUnread(chat, SELF)).toBe(true)
	})

	it("false for our own last message (senderId coerced from number to bigint before compare)", () => {
		expect(chatHasUnread(mockChat({ lastFocus: 0n, lastMessage: mockMessage({ senderId: 1, sentTimestamp: 900n }) }), SELF)).toBe(false)
	})

	it("true for a foreign lastMessage in a chat this account never focused", () => {
		expect(chatHasUnread(neverFocusedChat({ lastMessage: mockMessage({ senderId: 2, sentTimestamp: 900n }) }), SELF)).toBe(true)
	})
})

describe("chatHasUnread with a blocked last-message sender", () => {
	const blocked = deriveBlockedUsers([{ userId: 2n, email: "peer@x.io" }])

	function blockedLastMessageChat(overrides: Partial<Chat> = {}): Chat {
		return mockChat({
			lastFocus: 100n,
			lastMessage: mockMessage({ senderId: 2, senderEmail: "peer@x.io", sentTimestamp: 900n }),
			...overrides
		})
	}

	it("is true when an older cached message from a non-blocked sender is still unread (getMessages(uuid) wiring)", () => {
		const older = mockMessage({ uuid: testUuid("older"), senderId: 3, senderEmail: "third@x.io", sentTimestamp: 500n })

		expect(chatHasUnread(blockedLastMessageChat(), SELF, blocked, () => [older])).toBe(true)
	})

	it("answers on the cheap path without touching the reader when the last sender is not blocked", () => {
		const chat = mockChat({
			lastFocus: 100n,
			lastMessage: mockMessage({ senderId: 3, senderEmail: "third@x.io", sentTimestamp: 900n })
		})
		const getMessages = vi.fn(() => undefined)

		expect(chatHasUnread(chat, SELF, blocked, getMessages)).toBe(true)
		expect(getMessages).not.toHaveBeenCalled()
	})
})

describe("countUnreadMessages", () => {
	// The resync does not read a chat its row proves read, so a message deleted while the socket was down stays cached.
	it("is zero when the row proves the chat read, whatever its cache still holds", () => {
		const deleted = mockMessage({ sentTimestamp: 200n })

		expect(
			countUnreadMessages([deleted], mockChat({ lastMessage: mockMessage({ sentTimestamp: 100n }) }), SELF, EMPTY_BLOCKED_USERS)
		).toBe(0)
	})

	it("counts exactly the unread messages, excluding own, old, and blocked senders", () => {
		const chat = mockChat({ lastFocus: 100n })
		const blocked = deriveBlockedUsers([{ userId: 3n, email: "b@x.io" }])
		const messages = [
			mockMessage({ uuid: testUuid("m1"), senderId: 2, sentTimestamp: 150n }), // unread
			mockMessage({ uuid: testUuid("m2"), senderId: 2, sentTimestamp: 200n }), // unread
			mockMessage({ uuid: testUuid("m3"), senderId: 1, sentTimestamp: 250n }), // own → no
			mockMessage({ uuid: testUuid("m4"), senderId: 2, sentTimestamp: 50n }), // old → no
			mockMessage({ uuid: testUuid("m5"), senderId: 3, sentTimestamp: 300n }) // blocked → no
		]

		expect(countUnreadMessages(messages, chat, SELF, blocked)).toBe(2)
	})

	it("is zero for an empty message list", () => {
		expect(countUnreadMessages([], mockChat(), SELF, EMPTY_BLOCKED_USERS)).toBe(0)
	})

	it("counts every foreign message in a chat this account never focused", () => {
		const messages = [
			mockMessage({ uuid: testUuid("m1"), senderId: 2, sentTimestamp: 150n }),
			mockMessage({ uuid: testUuid("m2"), senderId: 2, sentTimestamp: 200n }),
			mockMessage({ uuid: testUuid("m3"), senderId: 1, sentTimestamp: 250n })
		]

		expect(countUnreadMessages(messages, neverFocusedChat(), SELF, EMPTY_BLOCKED_USERS)).toBe(2)
	})

	it("is zero for a muted chat or an unknown user", () => {
		const messages = [mockMessage({ senderId: 2, sentTimestamp: 150n })]

		expect(countUnreadMessages(messages, mockChat({ muted: true }), SELF, EMPTY_BLOCKED_USERS)).toBe(0)
		expect(countUnreadMessages(messages, mockChat(), undefined, EMPTY_BLOCKED_USERS)).toBe(0)
	})

	it("does not count a message sent exactly at lastFocus", () => {
		const messages = [mockMessage({ sentTimestamp: 100n })]

		expect(countUnreadMessages(messages, mockChat({ lastFocus: 100n }), SELF, EMPTY_BLOCKED_USERS)).toBe(0)
	})
})

describe("sumUnread (global tally + missing-cache self-heal signal)", () => {
	const chatA = mockChat({ uuid: testUuid("a"), lastFocus: 100n })
	const chatB = mockChat({ uuid: testUuid("b"), lastFocus: 100n, lastMessage: mockMessage({ senderId: 2, sentTimestamp: 150n }) })

	it("sums unread across every chat whose message cache is resident", () => {
		const cache = new Map<string, ChatMessage[]>([
			[chatA.uuid, [mockMessage({ uuid: testUuid("m1"), senderId: 2, sentTimestamp: 150n })]],
			[
				chatB.uuid,
				[
					mockMessage({ uuid: testUuid("m2"), senderId: 2, sentTimestamp: 150n }),
					mockMessage({ uuid: testUuid("m3"), senderId: 2, sentTimestamp: 200n })
				]
			]
		])

		const result = sumUnread([chatA, chatB], uuid => cache.get(uuid), SELF, EMPTY_BLOCKED_USERS)

		expect(result).toEqual({ count: 3, hasMissingMessages: false })
	})

	it("flags hasMissingMessages and skips (does NOT zero-count) a chat with no resident message cache", () => {
		const cache = new Map<string, ChatMessage[]>([[chatA.uuid, [mockMessage({ senderId: 2, sentTimestamp: 150n })]]])

		const result = sumUnread([chatA, chatB], uuid => cache.get(uuid), SELF, EMPTY_BLOCKED_USERS)

		// chatB's cache is undefined → excluded from the count and flagged for a bulk self-heal.
		expect(result).toEqual({ count: 1, hasMissingMessages: true })
	})

	it("reuses a chat's count only while its message array, chat, user and blocked set are unchanged", () => {
		const counted = vi.mocked(countUnreadMessages)
		const messagesA = [mockMessage({ uuid: testUuid("m1"), senderId: 2, sentTimestamp: 150n })]
		const messagesB = [mockMessage({ uuid: testUuid("m2"), senderId: 2, sentTimestamp: 150n })]
		const cache = new Map<string, ChatMessage[]>([
			[chatA.uuid, messagesA],
			[chatB.uuid, messagesB]
		])
		const read = (uuid: string) => cache.get(uuid)
		const recounted = () => {
			const arrays = counted.mock.calls.map(([messages]) => messages)

			counted.mockClear()

			return arrays
		}

		counted.mockClear()

		expect(sumUnread([chatA, chatB], read, SELF, EMPTY_BLOCKED_USERS).count).toBe(2)
		expect(recounted()).toEqual([messagesA, messagesB])

		// Same inputs: served from the per-chat memo, no chat recounted.
		expect(sumUnread([chatA, chatB], read, SELF, EMPTY_BLOCKED_USERS).count).toBe(2)
		expect(recounted()).toHaveLength(0)

		// A new array for one chat recounts that chat only.
		const nextB = [...messagesB, mockMessage({ uuid: testUuid("m3"), senderId: 2, sentTimestamp: 200n })]

		cache.set(chatB.uuid, nextB)
		expect(sumUnread([chatA, chatB], read, SELF, EMPTY_BLOCKED_USERS).count).toBe(3)

		const afterNewArray = recounted()

		expect(afterNewArray).toHaveLength(1)
		expect(afterNewArray[0]).toBe(nextB)

		// A new chat object (focus moved) over the same array recounts that chat only.
		expect(sumUnread([{ ...chatA, lastFocus: 150n }, chatB], read, SELF, EMPTY_BLOCKED_USERS).count).toBe(2)

		const afterNewChat = recounted()

		expect(afterNewChat).toHaveLength(1)
		expect(afterNewChat[0]).toBe(messagesA)

		// A new blocked set over the same arrays recounts both chats.
		const blockedPeer = deriveBlockedUsers([{ userId: 2n, email: "peer@x.io" }])

		expect(sumUnread([chatA, chatB], read, SELF, blockedPeer).count).toBe(0)
		expect(recounted()).toHaveLength(2)

		// A different user over the same arrays and blocked set recounts both chats.
		expect(sumUnread([chatA, chatB], read, undefined, blockedPeer).count).toBe(0)
		expect(recounted()).toHaveLength(2)
	})

	it("is a clean zero for no chats", () => {
		expect(sumUnread([], () => undefined, SELF, EMPTY_BLOCKED_USERS)).toEqual({ count: 0, hasMissingMessages: false })
	})
})
