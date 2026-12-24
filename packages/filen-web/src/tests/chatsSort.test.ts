import { describe, expect, it } from "vitest"
import type { Chat, ChatMessage, ChatParticipant } from "@filen/sdk-rs"
import {
	chatDisplayName,
	chatMessagePreview,
	chatPreviewTier,
	chatTitle,
	compareBySentTimestamp,
	compareMessagesForDisplay,
	findDirectChat,
	isChatOwner,
	isChatUndecryptable,
	isLastMessageFromBlocked,
	messageSenderName,
	otherParticipants
} from "@/features/chats/lib/sort"
import { deriveBlockedUsers } from "@filen/shared"
import { mockPlainBlockedContact } from "@/tests/support/contactFixtures"
import { testUuid } from "@/tests/support/uuid"
import {
	mockChat as fixtureChat,
	mockChatMessage,
	mockChatParticipant,
	mockUndecryptableChat as fixtureUndecryptableChat,
	mockUndecryptableChatMessage
} from "@/tests/fixtures/sdk"

function mockParticipant(overrides: Partial<ChatParticipant> = {}): ChatParticipant {
	return mockChatParticipant({ userId: 1n, email: "a@example.com", ...overrides })
}

function mockChat(overrides: Partial<Chat> = {}): Chat {
	return fixtureChat({ participants: [mockParticipant()], ...overrides })
}

function mockUndecryptableChat(overrides: Omit<Partial<Chat>, "key"> = {}): Chat {
	return fixtureUndecryptableChat({ participants: [mockParticipant()], ...overrides })
}

function mockMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
	return mockChatMessage({ senderEmail: "a@example.com", message: "hello", sentTimestamp: 1_000n, ...overrides })
}

function mockUndecryptableMessage(overrides: Omit<Partial<ChatMessage>, "message"> = {}): ChatMessage {
	return mockUndecryptableChatMessage({ senderEmail: "a@example.com", sentTimestamp: 1_000n, ...overrides })
}

describe("compareBySentTimestamp", () => {
	it("orders oldest first, bigint-safe past Number precision", () => {
		const big = 2n ** 63n

		expect(compareBySentTimestamp({ sentTimestamp: big }, { sentTimestamp: big + 1n })).toBe(-1)
		expect(compareBySentTimestamp({ sentTimestamp: big + 1n }, { sentTimestamp: big })).toBe(1)
		expect(compareBySentTimestamp({ sentTimestamp: big }, { sentTimestamp: big })).toBe(0)
	})
})

describe("compareMessagesForDisplay", () => {
	it("orders oldest first, then a same-millisecond tie by uuid whatever the input order", () => {
		const first = { sentTimestamp: 5n, uuid: "a" }
		const second = { sentTimestamp: 5n, uuid: "b" }
		const older = { sentTimestamp: 0n, uuid: "z" }

		expect([second, first, older].sort(compareMessagesForDisplay)).toEqual([older, first, second])
		expect([first, older, second].sort(compareMessagesForDisplay)).toEqual([older, first, second])
	})
})

describe("isChatOwner", () => {
	it("is true when the given userId matches the chat's ownerId", () => {
		expect(isChatOwner(mockChat({ ownerId: 5n }), 5n)).toBe(true)
	})

	it("is false when the given userId does not match", () => {
		expect(isChatOwner(mockChat({ ownerId: 5n }), 6n)).toBe(false)
	})

	it("is false when userId is undefined (no resolved account yet)", () => {
		expect(isChatOwner(mockChat({ ownerId: 5n }), undefined)).toBe(false)
	})
})

describe("otherParticipants", () => {
	it("excludes only the viewer's own row", () => {
		const self = mockParticipant({ userId: 1n })
		const other = mockParticipant({ userId: 2n })

		expect(otherParticipants(mockChat({ participants: [self, other] }), 1n)).toEqual([other])
	})

	it("keeps every participant when the viewer is unresolved", () => {
		const participants = [mockParticipant({ userId: 1n }), mockParticipant({ userId: 2n })]

		expect(otherParticipants(mockChat({ participants }), undefined)).toEqual(participants)
	})
})

describe("findDirectChat", () => {
	const self = mockParticipant({ userId: 1n })
	const other = mockParticipant({ userId: 2n, email: "b@example.com" })
	const third = mockParticipant({ userId: 3n, email: "c@example.com" })
	const pair = [self, other]

	it("finds the 1:1 with the user, one without messages included", () => {
		const direct = mockChat({ uuid: testUuid("direct"), participants: pair })

		expect(findDirectChat([mockChat({ uuid: testUuid("other"), participants: [self, third] }), direct], 2n)).toBe(direct)
	})

	it("skips groups, chats the user left and undecryptable chats", () => {
		const chats = [
			mockChat({ participants: [self, other, third] }),
			mockChat({ participants: [self] }),
			mockUndecryptableChat({ participants: pair })
		]

		expect(findDirectChat(chats, 2n)).toBeUndefined()
	})

	it("takes the most recently active of several", () => {
		const empty = mockChat({ uuid: testUuid("empty"), participants: pair })
		const older = mockChat({ uuid: testUuid("older"), participants: pair, lastMessage: mockMessage({ sentTimestamp: 1_000n }) })
		const newer = mockChat({ uuid: testUuid("newer"), participants: pair, lastMessage: mockMessage({ sentTimestamp: 2_000n }) })

		expect(findDirectChat([empty, older, newer], 2n)).toBe(newer)
		expect(findDirectChat([newer, older, empty], 2n)).toBe(newer)
	})

	it("takes an unnamed chat over a named one, and a named one when it is the only match", () => {
		const named = mockChat({
			uuid: testUuid("named"),
			name: "Team",
			participants: pair,
			lastMessage: mockMessage({ sentTimestamp: 2_000n })
		})
		const unnamed = mockChat({ uuid: testUuid("unnamed"), name: "", participants: pair })

		expect(findDirectChat([named, unnamed], 2n)).toBe(unnamed)
		expect(findDirectChat([unnamed, named], 2n)).toBe(unnamed)
		expect(findDirectChat([named], 2n)).toBe(named)
	})
})

describe("isChatUndecryptable", () => {
	it("is true when key is undefined", () => {
		expect(isChatUndecryptable(mockUndecryptableChat())).toBe(true)
	})

	it("is false when key is present", () => {
		expect(isChatUndecryptable(mockChat({ key: "k" }))).toBe(false)
	})
})

describe("chatDisplayName — display-name derivation table", () => {
	const self = 1n
	const solo = "Just you"

	it("falls back to the raw uuid for an undecryptable chat, ignoring name/participants", () => {
		const uuid = testUuid("undecryptable")
		const chat = mockUndecryptableChat({ uuid, name: "should be ignored" })

		expect(chatDisplayName(chat, self, solo)).toBe(uuid)
	})

	it("uses the explicit chat name when set", () => {
		const chat = mockChat({ name: "Team Chat", participants: [mockParticipant({ userId: self })] })

		expect(chatDisplayName(chat, self, solo)).toBe("Team Chat")
	})

	it("ignores an empty-string name and falls through to participant derivation", () => {
		const other = mockParticipant({ userId: 2n, email: "other@example.com" })
		const chat = mockChat({ name: "", participants: [mockParticipant({ userId: self }), other] })

		expect(chatDisplayName(chat, self, solo)).toBe("other@example.com")
	})

	it("excludes the current user from the joined group name", () => {
		const p1 = mockParticipant({ userId: 2n, email: "other@example.com" })
		const chat = mockChat({ participants: [mockParticipant({ userId: self, email: "self@example.com" }), p1] })

		expect(chatDisplayName(chat, self, solo)).toBe("other@example.com")
	})

	it("returns the solo fallback when every other participant left (only self remains)", () => {
		const chat = mockChat({ participants: [mockParticipant({ userId: self })] })

		expect(chatDisplayName(chat, self, solo)).toBe(solo)
	})

	it("returns the solo fallback when the participants array is completely empty", () => {
		const chat = mockChat({ participants: [] })

		expect(chatDisplayName(chat, self, solo)).toBe(solo)
	})

	it("a custom chat name wins over the solo fallback", () => {
		const chat = mockChat({ name: "Team Chat", participants: [] })

		expect(chatDisplayName(chat, self, solo)).toBe("Team Chat")
	})
})

describe("chatTitle", () => {
	const undecryptable = "Cannot decrypt"
	const solo = "Just you"

	it("returns the undecryptable label, even with no resolved viewer", () => {
		const chat = mockUndecryptableChat({ name: "should be ignored" })

		expect(chatTitle(chat, 1n, undecryptable, solo)).toBe(undecryptable)
		expect(chatTitle(chat, undefined, undecryptable, solo)).toBe(undecryptable)
	})

	it("returns the display name once the viewer is resolved", () => {
		const chat = mockChat({ participants: [mockParticipant({ userId: 1n })] })

		expect(chatTitle(chat, 1n, undecryptable, solo)).toBe(solo)
	})

	it("falls back to the uuid while the viewer is unresolved", () => {
		const uuid = testUuid("unresolved")
		const chat = mockChat({ uuid, name: "Team Chat" })

		expect(chatTitle(chat, undefined, undecryptable, solo)).toBe(uuid)
	})
})

describe("chatMessagePreview — lastMessage tier only", () => {
	it("returns null when there is no lastMessage", () => {
		expect(chatMessagePreview(mockChat())).toBeNull()
	})

	it("returns null when the lastMessage is undecryptable (message undefined)", () => {
		const chat = mockChat({ lastMessage: mockUndecryptableMessage() })

		expect(chatMessagePreview(chat)).toBeNull()
	})

	it("returns the lastMessage's text when present", () => {
		const chat = mockChat({ lastMessage: mockMessage({ message: "hey there" }) })

		expect(chatMessagePreview(chat)).toBe("hey there")
	})
})

describe("messageSenderName", () => {
	it("prefers a non-empty nickname", () => {
		expect(messageSenderName(mockMessage({ senderNickName: "Zoe", senderEmail: "zoe@example.com" }))).toBe("Zoe")
	})

	it("falls back to the email when the nickname is undefined", () => {
		expect(messageSenderName(mockMessage({ senderNickName: undefined, senderEmail: "zoe@example.com" }))).toBe("zoe@example.com")
	})

	it("falls back to the email when the nickname is an empty string", () => {
		expect(messageSenderName(mockMessage({ senderNickName: "", senderEmail: "zoe@example.com" }))).toBe("zoe@example.com")
	})
})

describe("isLastMessageFromBlocked", () => {
	const blocked = deriveBlockedUsers([mockPlainBlockedContact({ userId: 9n, email: "zoe@example.com" })])

	it("is false when the chat has no lastMessage", () => {
		expect(isLastMessageFromBlocked(mockChat(), blocked)).toBe(false)
	})

	// senderId is `number` on the wasm surface — this pins the BigInt coercion against a bigint userId.
	it("is true when the numeric senderId matches a blocked bigint userId", () => {
		const chat = mockChat({ lastMessage: mockMessage({ senderId: 9, senderEmail: "unlisted@example.com" }) })

		expect(isLastMessageFromBlocked(chat, blocked)).toBe(true)
	})

	it("is true when only the email matches", () => {
		const chat = mockChat({ lastMessage: mockMessage({ senderId: 77, senderEmail: "ZOE@example.com" }) })

		expect(isLastMessageFromBlocked(chat, blocked)).toBe(true)
	})

	it("is false when neither identity matches", () => {
		const chat = mockChat({ lastMessage: mockMessage({ senderId: 77, senderEmail: "other@example.com" }) })

		expect(isLastMessageFromBlocked(chat, blocked)).toBe(false)
	})
})

describe("chatPreviewTier", () => {
	const blocked = deriveBlockedUsers([mockPlainBlockedContact({ userId: 9n, email: "zoe@example.com" })])

	function chatFromBlockedSender(): Chat {
		return mockChat({ lastMessage: mockMessage({ senderId: 9, senderEmail: "zoe@example.com", message: "hidden" }) })
	}

	// A live typing label always wins — the blocked treatment must never bleed onto it.
	it("returns typing when a typing label is present, even with a blocked last sender", () => {
		expect(chatPreviewTier(chatFromBlockedSender(), "Zoe is typing…", blocked)).toBe("typing")
	})

	it("returns blocked when nobody is typing and the last sender is blocked", () => {
		expect(chatPreviewTier(chatFromBlockedSender(), null, blocked)).toBe("blocked")
	})

	it("returns message when nobody is typing, nobody is blocked and the last message has text", () => {
		const chat = mockChat({ lastMessage: mockMessage({ senderId: 3, senderEmail: "c@example.com", message: "hey" }) })

		expect(chatPreviewTier(chat, null, blocked)).toBe("message")
	})

	it("returns empty when there is no lastMessage at all", () => {
		expect(chatPreviewTier(mockChat(), null, blocked)).toBe("empty")
	})

	// Documented divergence from mobile: blocked outranks the message tier and ignores decryptability, so
	// an undecryptable message from a blocked sender never falls through to "no messages yet".
	it("returns blocked for an undecryptable last message from a blocked sender", () => {
		const chat = mockChat({ lastMessage: mockUndecryptableMessage({ senderId: 9, senderEmail: "zoe@example.com" }) })

		expect(chatPreviewTier(chat, null, blocked)).toBe("blocked")
	})

	it("never returns blocked when the blocked argument is omitted (fail-open default)", () => {
		expect(chatPreviewTier(chatFromBlockedSender(), null)).toBe("message")
	})
})
