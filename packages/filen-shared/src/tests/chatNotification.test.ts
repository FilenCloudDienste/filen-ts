import { describe, expect, it } from "vitest"
import {
	chatDisplayNameCore,
	chatMessageNotification,
	deriveBlockedUsers,
	EMPTY_BLOCKED_USERS,
	NOTIFICATION_BODY_MAX_LENGTH,
	type NotificationChat,
	type NotificationMessage
} from "@filen/shared"

const ME = 1n
const LABELS = { undecryptableChat: "Encrypted conversation", soloFallback: "Just you", undecryptableMessage: "Unreadable" }

function participant(userId: bigint, email: string, nickName: string) {
	return { userId, email, nickName }
}

function mockChat(overrides: Partial<NotificationChat> = {}): NotificationChat {
	return {
		participants: [participant(ME, "me@x.io", "Me"), participant(2n, "peer@x.io", "Peer")],
		muted: false,
		lastFocus: 100n,
		undecryptable: false,
		...overrides
	}
}

function mockMessage(overrides: Partial<NotificationMessage> = {}): NotificationMessage {
	return { senderId: 2n, senderEmail: "peer@x.io", senderNickName: "Peer", message: "hi", sentTimestamp: 200n, ...overrides }
}

describe("chatMessageNotification", () => {
	it("titles a one-to-one message by the other person", () => {
		expect(chatMessageNotification(mockMessage(), mockChat(), ME, EMPTY_BLOCKED_USERS, LABELS)).toEqual({ title: "Peer", body: "hi" })
	})

	it("names the group and prefixes the sender", () => {
		const chat = mockChat({
			name: "Team",
			participants: [participant(ME, "me@x.io", "Me"), participant(2n, "peer@x.io", "Peer"), participant(3n, "third@x.io", "")]
		})

		expect(chatMessageNotification(mockMessage(), chat, ME, EMPTY_BLOCKED_USERS, LABELS)).toEqual({ title: "Team", body: "Peer: hi" })
	})

	it("titles an undecryptable chat with its label", () => {
		expect(chatMessageNotification(mockMessage(), mockChat({ undecryptable: true }), ME, EMPTY_BLOCKED_USERS, LABELS)?.title).toBe(
			"Encrypted conversation"
		)
	})

	it("stays silent for own, blocked, muted or already-read messages", () => {
		expect(chatMessageNotification(mockMessage({ senderId: ME }), mockChat(), ME, EMPTY_BLOCKED_USERS, LABELS)).toBeNull()
		expect(
			chatMessageNotification(mockMessage(), mockChat(), ME, deriveBlockedUsers([{ userId: 2n, email: "peer@x.io" }]), LABELS)
		).toBeNull()
		expect(chatMessageNotification(mockMessage(), mockChat({ muted: true }), ME, EMPTY_BLOCKED_USERS, LABELS)).toBeNull()
		expect(chatMessageNotification(mockMessage({ sentTimestamp: 50n }), mockChat(), ME, EMPTY_BLOCKED_USERS, LABELS)).toBeNull()
	})

	it("reads a chat never focused as focused at the epoch", () => {
		expect(chatMessageNotification(mockMessage(), mockChat({ lastFocus: undefined }), ME, EMPTY_BLOCKED_USERS, LABELS)).not.toBeNull()
	})

	it("stays silent before the account is known", () => {
		expect(chatMessageNotification(mockMessage(), mockChat(), undefined, EMPTY_BLOCKED_USERS, LABELS)).toBeNull()
	})

	it("falls back to the sender for a chat not known yet, still skipping own and blocked senders", () => {
		expect(chatMessageNotification(mockMessage({ senderNickName: "" }), undefined, ME, EMPTY_BLOCKED_USERS, LABELS)).toEqual({
			title: "peer@x.io",
			body: "hi"
		})
		expect(chatMessageNotification(mockMessage({ senderId: ME }), undefined, ME, EMPTY_BLOCKED_USERS, LABELS)).toBeNull()
		expect(
			chatMessageNotification(mockMessage(), undefined, ME, deriveBlockedUsers([{ userId: 2n, email: "peer@x.io" }]), LABELS)
		).toBeNull()
	})

	it("labels an undecryptable message and bounds a long one", () => {
		expect(chatMessageNotification(mockMessage({ message: undefined }), mockChat(), ME, EMPTY_BLOCKED_USERS, LABELS)?.body).toBe(
			"Unreadable"
		)
		expect(
			chatMessageNotification(mockMessage({ message: "x".repeat(1000) }), mockChat(), ME, EMPTY_BLOCKED_USERS, LABELS)?.body
		).toHaveLength(NOTIFICATION_BODY_MAX_LENGTH)
	})

	it("never cuts a long body inside an emoji", () => {
		// The flag's two code points (four UTF-16 units) straddle the limit.
		const message = `${"x".repeat(NOTIFICATION_BODY_MAX_LENGTH - 2)}🇩🇪 and more`

		expect(chatMessageNotification(mockMessage({ message }), mockChat(), ME, EMPTY_BLOCKED_USERS, LABELS)?.body).toBe(
			"x".repeat(NOTIFICATION_BODY_MAX_LENGTH - 2)
		)
	})
})

describe("chatDisplayNameCore", () => {
	it("prefers the explicit name, else the others' names, else the solo fallback", () => {
		expect(chatDisplayNameCore(mockChat({ name: "Team" }), ME, "Just you")).toBe("Team")
		expect(chatDisplayNameCore(mockChat({ name: "" }), ME, "Just you")).toBe("Peer")
		expect(chatDisplayNameCore(mockChat({ participants: [participant(ME, "me@x.io", "Me")] }), ME, "Just you")).toBe("Just you")
	})
})
