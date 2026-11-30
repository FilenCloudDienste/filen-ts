import { type } from "arktype"
import { describe, expect, it, vi } from "vitest"
import type * as sdk from "@filen/sdk-rs"
import { EMPTY_BLOCKED_USERS } from "@filen/shared/chatNotification"
import {
	applyChatChange,
	chatNotificationFor,
	contactNotificationFor,
	createNotifier,
	NOTIFICATION_EVENT_TYPES,
	type NotifierClient,
	type NotifierState
} from "../native/notifications.ts"
import { fromNativeSchema, type NativeNotificationsConfig, toNativeSchema } from "../shared/nativeProtocol.ts"

const ME = 1n
const CHAT = "5b1f6a2e-3c4d-4e5f-8a9b-0c1d2e3f4a5b"
const OTHER = "6c2a7b3f-4d5e-4f6a-9b0c-1d2e3f4a5b6c"
const NEW = "7d3b8c4a-5e6f-4a7b-8c1d-2e3f4a5b6c7d"
const LABELS = {
	undecryptableChat: "Encrypted conversation",
	soloFallback: "Just you",
	undecryptableMessage: "Message could not be decrypted",
	contactRequestTitle: "New contact request"
}
const ON: NativeNotificationsConfig = { chat: true, contact: true, labels: LABELS }

function participant(userId: bigint, email: string, nickName?: string): sdk.ChatParticipant {
	return { userId, email, nickName, permissionsAdd: false, added: 0n, appearOffline: false, lastActive: 0n }
}

function chat(overrides: Partial<sdk.Chat> = {}): sdk.Chat {
	return {
		uuid: CHAT,
		ownerId: ME,
		key: "key",
		participants: [participant(ME, "me@x.io", "Me"), participant(2n, "peer@x.io", "Peer")],
		muted: false,
		created: 0n,
		lastFocus: 100n,
		...overrides
	}
}

function message(overrides: Partial<sdk.ChatMessagePartial> = {}, sentTimestamp = 200n): sdk.ChatMessage {
	return {
		chat: CHAT,
		inner: { uuid: "m", senderId: 2n, senderEmail: "peer@x.io", senderNickName: "Peer", message: "hi", ...overrides },
		embedDisabled: false,
		edited: false,
		editedTimestamp: 0n,
		sentTimestamp
	}
}

function inChat(uuid: string, msg: sdk.ChatMessage): sdk.ChatMessage {
	return { ...msg, chat: uuid }
}

function state(chats: sdk.Chat[] = [chat()]): NotifierState {
	return { userId: ME, chats: new Map(chats.map(c => [c.uuid, c])), blocked: EMPTY_BLOCKED_USERS }
}

function messageEvent(msg: sdk.ChatMessage): sdk.SocketEvent {
	return { tag: "Chat", inner: [{ chatMessageId: 1n, inner: { tag: "MessageNew", inner: [{ msg }] } }] }
}

function chatEvent(inner: sdk.ChatEvent): sdk.SocketEvent {
	return { tag: "Chat", inner: [{ chatMessageId: 1n, inner }] }
}

const REQUEST: sdk.ContactRequestReceived = {
	uuid: "r1",
	senderId: 3n,
	senderEmail: "third@x.io",
	senderNickName: "",
	sentTimestamp: 1n
}

describe("chatNotificationFor", () => {
	it("words a message as the page did, and main accepts it", () => {
		const notification = chatNotificationFor(message(), state(), ON)

		expect(notification).toEqual({ t: "notification", target: { kind: "chat", chat: CHAT }, title: "Peer", body: "hi" })
		expect(fromNativeSchema(notification)).toEqual(notification)
	})

	it("is none for own, muted, blocked or read messages, and with chat notifications off", () => {
		expect(chatNotificationFor(message({ senderId: ME }), state(), ON)).toBeNull()
		expect(chatNotificationFor(message(), state([chat({ muted: true })]), ON)).toBeNull()
		expect(chatNotificationFor(message({}, 50n), state(), ON)).toBeNull()
		expect(
			chatNotificationFor(message(), { ...state(), blocked: { userIds: new Set([2n]), emails: new Set<string>() } }, ON)
		).toBeNull()
		expect(chatNotificationFor(message(), state(), { ...ON, chat: false })).toBeNull()
	})

	it("titles an undecryptable chat and body, and a chat not known by the sender", () => {
		expect(chatNotificationFor(message({ message: undefined }), state([chat({ key: undefined })]), ON)).toMatchObject({
			title: "Encrypted conversation",
			body: "Message could not be decrypted"
		})
		expect(chatNotificationFor(message({ senderNickName: undefined }), state([]), ON)).toMatchObject({
			title: "peer@x.io",
			body: "hi"
		})
	})
})

describe("protocol", () => {
	it("carries the config to the host and refuses unknown fields", () => {
		expect(toNativeSchema({ t: "notifications", config: ON })).toEqual({ t: "notifications", config: ON })
		expect(toNativeSchema({ t: "notifications", config: { ...ON, extra: 1 } })).toBeInstanceOf(type.errors)
		expect(fromNativeSchema({ t: "notification", target: { kind: "chat", chat: "" }, title: "a", body: "b" })).toBeInstanceOf(
			type.errors
		)
	})
})

describe("contactNotificationFor", () => {
	it("names the sender under the request title, or is none when off", () => {
		expect(contactNotificationFor(REQUEST, ON)).toEqual({
			t: "notification",
			target: { kind: "contactRequest", uuid: "r1" },
			title: "New contact request",
			body: "third@x.io"
		})
		expect(contactNotificationFor(REQUEST, { ...ON, contact: false })).toBeNull()
	})
})

describe("applyChatChange", () => {
	it("follows new, renamed, joined, left and deleted chats", () => {
		const known = state([])

		expect(applyChatChange({ tag: "ConversationsNew", inner: [{ chat: chat() }] }, known)).toBe(true)
		applyChatChange({ tag: "ConversationNameEdited", inner: [{ chat: CHAT, newName: { tag: "Decrypted", inner: ["Team"] } }] }, known)
		expect(known.chats.get(CHAT)?.name).toBe("Team")
		applyChatChange({ tag: "ConversationParticipantNew", inner: [{ chat: CHAT, participant: participant(3n, "third@x.io") }] }, known)
		expect(known.chats.get(CHAT)?.participants).toHaveLength(3)
		applyChatChange({ tag: "ConversationParticipantLeft", inner: [{ uuid: CHAT, userId: 3n }] }, known)
		expect(known.chats.get(CHAT)?.participants).toHaveLength(2)
		applyChatChange({ tag: "ConversationParticipantLeft", inner: [{ uuid: CHAT, userId: ME }] }, known)
		expect(known.chats.has(CHAT)).toBe(false)
		applyChatChange({ tag: "ConversationsNew", inner: [{ chat: chat() }] }, known)
		applyChatChange({ tag: "ConversationDeleted", inner: [{ uuid: CHAT }] }, known)
		expect(known.chats.has(CHAT)).toBe(false)
		expect(applyChatChange({ tag: "MessageDelete", inner: [{ uuid: "m" }] }, known)).toBe(false)
	})
})

function fakeClient(chats: () => sdk.Chat[] = () => [chat()]) {
	let listener: sdk.SocketEventListener | null = null
	const destroy = vi.fn()
	const client = {
		addEventListener: vi.fn((next: sdk.SocketEventListener) => {
			listener = next

			return Promise.resolve({ uniffiDestroy: destroy } as unknown as sdk.ListenerHandle)
		}),
		listChats: vi.fn(() => Promise.resolve(chats())),
		getBlockedContacts: vi.fn(() => Promise.resolve([] as sdk.BlockedContact[])),
		toStringified: vi.fn(() => Promise.resolve({ userId: ME } as sdk.StringifiedClient))
	}

	return {
		client: client as unknown as NotifierClient & typeof client,
		destroy,
		emit: (event: sdk.SocketEvent) => {
			listener?.onEvent(event)
		}
	}
}

async function flush(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		await Promise.resolve()
	}
}

function notifier() {
	const post = vi.fn()
	const log = { info: vi.fn(), warn: vi.fn() }

	return { notifier: createNotifier({ post, log, describe: String }), post, log }
}

describe("createNotifier", () => {
	it("listens only while configured on with a client, to the events it reads", async () => {
		const { notifier: n } = notifier()
		const fake = fakeClient()

		n.attach(fake.client)
		expect(fake.client.addEventListener).not.toHaveBeenCalled()
		n.configure(ON)
		expect(fake.client.addEventListener).toHaveBeenCalledWith(expect.anything(), NOTIFICATION_EVENT_TYPES, expect.anything())
		expect(NOTIFICATION_EVENT_TYPES).toContain("reconnecting")
		await flush()

		n.configure({ ...ON, chat: false, contact: false })
		expect(fake.destroy).toHaveBeenCalledTimes(1)

		n.configure(ON)
		await flush()
		n.stop()
		expect(fake.destroy).toHaveBeenCalledTimes(2)
		n.configure(ON)
		expect(fake.client.addEventListener).toHaveBeenCalledTimes(2)
	})

	it("reads chats lazily once, again only after a stale sign or an unknown chat, and posts what is worth it", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()

		n.configure(ON)
		n.attach(fake.client)
		await flush()
		expect(fake.client.listChats).not.toHaveBeenCalled()

		fake.emit(messageEvent(message()))
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(1)
		expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Peer", body: "hi" }))

		fake.emit(messageEvent(message({ message: "again" })))
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(1)
		expect(post).toHaveBeenCalledTimes(2)

		// The window was focused: a mute there is read before the next message.
		n.stale()
		fake.client.listChats.mockResolvedValueOnce([chat({ muted: true })])
		fake.emit(messageEvent(message()))
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)
		expect(post).toHaveBeenCalledTimes(2)

		// Own messages never read anything.
		n.stale()
		fake.emit(messageEvent(message({ senderId: ME })))
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)

		fake.emit({ tag: "Contact", inner: [{ contactMessageId: 1n, inner: { tag: "ContactRequestReceived", inner: [REQUEST] } }] })
		expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ target: { kind: "contactRequest", uuid: "r1" } }))
	})

	it("follows chat changes without reading, and reads again after a reconnect", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient(() => [])

		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit(messageEvent(message()))
		await flush()
		expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Peer", body: "hi" }))

		fake.emit(chatEvent({ tag: "ConversationsNew", inner: [{ chat: chat({ name: "Team" }) }] }))
		fake.emit(messageEvent(message()))
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(1)
		expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Team" }))

		fake.emit({ tag: "AuthSuccess" })
		fake.emit(messageEvent(message()))
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)
	})

	it("decides on what it knows when the chats cannot be read, logging no content", async () => {
		const { notifier: n, post, log } = notifier()
		const fake = fakeClient()

		fake.client.listChats.mockRejectedValueOnce(new Error("offline"))
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit(messageEvent(message({ message: "secret text" })))
		await flush()
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ title: "Peer", body: "secret text" }))
		expect(log.warn).toHaveBeenCalledWith("notifications: chats not read: Error: offline")
	})

	it("drops a listener that registered after it was turned off", async () => {
		const { notifier: n } = notifier()
		const fake = fakeClient()

		n.configure(ON)
		n.attach(fake.client)
		n.stop()
		await flush()
		expect(fake.destroy).toHaveBeenCalledTimes(1)
	})

	it("reads the chats once the listener authenticates, notifying nothing", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient(() => [chat({ lastMessage: message() })])

		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(1)
		expect(post).not.toHaveBeenCalled()
	})

	it("tells when the socket drops and when it is back, not for its first sign-in", async () => {
		const onSocketDown = vi.fn()
		const onSocketUp = vi.fn()
		const n = createNotifier({ post: vi.fn(), log: { info: vi.fn(), warn: vi.fn() }, describe: String, onSocketDown, onSocketUp })
		const fake = fakeClient()

		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(onSocketUp).not.toHaveBeenCalled()

		fake.emit({ tag: "Reconnecting" })
		expect(onSocketDown).toHaveBeenCalledOnce()

		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(onSocketUp).toHaveBeenCalledOnce()

		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(onSocketUp).toHaveBeenCalledOnce()
	})

	it("after a reconnect notifies each unmuted chat's newer last message once", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()

		fake.client.listChats.mockResolvedValueOnce([
			chat({ lastMessage: message({}, 200n) }),
			chat({ uuid: OTHER, muted: true, lastMessage: inChat(OTHER, message({}, 200n)) })
		])
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(post).not.toHaveBeenCalled()

		const afterOutage = [
			chat({ lastMessage: message({ message: "missed" }, 400n) }),
			chat({ uuid: OTHER, muted: true, lastMessage: inChat(OTHER, message({}, 500n)) }),
			chat({ uuid: NEW, lastFocus: 100n, lastMessage: inChat(NEW, message({ message: "new chat" }, 250n)) })
		]

		fake.client.listChats.mockResolvedValue(afterOutage)
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ target: { kind: "chat", chat: CHAT }, body: "missed" }))
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ target: { kind: "chat", chat: NEW }, body: "new chat" }))
		expect(post).toHaveBeenCalledTimes(2)

		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(post).toHaveBeenCalledTimes(2)
	})

	it("never repeats a message it notified live before the drop", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()

		fake.client.listChats.mockResolvedValueOnce([chat({ lastMessage: message({}, 200n) })])
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		fake.emit(messageEvent(message({ message: "live" }, 300n)))
		await flush()
		expect(post).toHaveBeenCalledTimes(1)

		fake.client.listChats.mockResolvedValue([chat({ lastMessage: message({ message: "live" }, 300n) })])
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)
		expect(post).toHaveBeenCalledTimes(1)
	})

	it("never posts a chat's history from before the user was added to it, only what came after", async () => {
		for (const [sentTimestamp, posts] of [
			[999n, 0],
			[1001n, 1]
		] as const) {
			const { notifier: n, post } = notifier()
			const fake = fakeClient()

			fake.client.listChats.mockResolvedValueOnce([chat({ lastMessage: message({}, 200n) })])
			n.configure(ON)
			n.attach(fake.client)
			await flush()
			fake.emit({ tag: "AuthSuccess" })
			await flush()
			// The SDK builds a joined chat without its last message or last focus.
			fake.emit(chatEvent({ tag: "ConversationsNew", inner: [{ chat: chat({ uuid: NEW, created: 1000n, lastFocus: undefined }) }] }))

			fake.client.listChats.mockResolvedValue([
				chat({ lastMessage: message({}, 200n) }),
				chat({
					uuid: NEW,
					created: 1000n,
					lastFocus: undefined,
					lastMessage: inChat(NEW, message({ message: "old" }, sentTimestamp))
				})
			])
			fake.emit({ tag: "Reconnecting" })
			fake.emit({ tag: "AuthSuccess" })
			await flush()
			expect(post, String(sentTimestamp)).toHaveBeenCalledTimes(posts)
		}
	})

	it("owes the catch-up to the next read when the chats cannot be read after a reconnect", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()

		fake.client.listChats.mockResolvedValueOnce([chat({ lastMessage: message({}, 200n) })])
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()

		fake.client.listChats.mockRejectedValueOnce(new Error("offline"))
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(post).not.toHaveBeenCalled()

		fake.client.listChats.mockResolvedValue([
			chat({ lastMessage: message({ message: "missed" }, 400n) }),
			chat({ uuid: NEW, lastFocus: 100n, lastMessage: inChat(NEW, message({ message: "new chat" }, 250n)) })
		])
		fake.emit(messageEvent(message({ message: "latest" }, 450n)))
		await flush()
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ target: { kind: "chat", chat: CHAT }, body: "latest" }))
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ target: { kind: "chat", chat: NEW }, body: "new chat" }))
		expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ body: "missed" }))
		expect(post).toHaveBeenCalledTimes(2)
	})

	it("catches up on a listing read after the reconnect, not one in flight across it", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()
		const before = [chat({ lastMessage: message({}, 200n) })]

		fake.client.listChats.mockResolvedValueOnce(before)
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()

		let release: (chats: sdk.Chat[]) => void = () => undefined

		fake.client.listChats.mockReturnValueOnce(
			new Promise<sdk.Chat[]>(resolve => {
				release = resolve
			})
		)
		fake.emit(messageEvent(inChat(NEW, message({ message: "unknown chat" }, 210n))))
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)

		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		fake.client.listChats.mockResolvedValue([chat({ lastMessage: message({ message: "missed" }, 400n) })])
		release(before)
		await flush()
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(3)
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ target: { kind: "chat", chat: CHAT }, body: "missed" }))
	})

	it("only seeds on a reconnect when the first seed read failed", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()

		fake.client.listChats.mockRejectedValueOnce(new Error("offline"))
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()

		fake.client.listChats.mockResolvedValue([chat({ lastMessage: message({ message: "old unread" }, 400n) })])
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)
		expect(post).not.toHaveBeenCalled()

		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(3)
		expect(post).not.toHaveBeenCalled()
	})

	it("reads nothing on a reconnect and catches up on nothing with chat notifications off", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient(() => [chat({ lastMessage: message({}, 400n) })])

		n.configure({ ...ON, chat: false })
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(fake.client.listChats).not.toHaveBeenCalled()
		expect(post).not.toHaveBeenCalled()
	})

	it("keeps the catch-up of a second outage that began during the first one's read", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()

		fake.client.listChats.mockResolvedValueOnce([
			chat({ lastMessage: message({}, 200n) }),
			chat({ uuid: OTHER, lastMessage: inChat(OTHER, message({}, 200n)) })
		])
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()

		let release: (chats: sdk.Chat[]) => void = () => undefined

		fake.client.listChats.mockReturnValueOnce(
			new Promise<sdk.Chat[]>(resolve => {
				release = resolve
			})
		)
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		fake.client.listChats.mockResolvedValue([
			chat({ lastMessage: message({ message: "first" }, 300n) }),
			chat({ uuid: OTHER, lastMessage: inChat(OTHER, message({ message: "second" }, 500n)) })
		])
		release([
			chat({ lastMessage: message({ message: "first" }, 300n) }),
			chat({ uuid: OTHER, lastMessage: inChat(OTHER, message({}, 200n)) })
		])
		await flush()
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(3)
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ body: "first" }))
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ body: "second" }))
		expect(post).toHaveBeenCalledTimes(2)
	})

	it("forgets the seed of a chat no longer listed, but not of one heard live during the read", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()
		const returned = chat({ uuid: OTHER, lastFocus: 100n, lastMessage: inChat(OTHER, message({ message: "returned" }, 200n)) })

		fake.client.listChats.mockResolvedValueOnce([chat({ lastMessage: message({}, 200n) }), returned])
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()

		// OTHER was left: its seed goes. NEW is heard live while a listing taken before it was created is read.
		let release: (chats: sdk.Chat[]) => void = () => undefined

		fake.client.listChats.mockReturnValueOnce(
			new Promise<sdk.Chat[]>(resolve => {
				release = resolve
			})
		)
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		fake.emit(messageEvent(inChat(NEW, message({ message: "live new" }, 210n))))
		release([chat({ lastMessage: message({}, 200n) })])
		await flush()
		expect(post).toHaveBeenCalledTimes(1)

		// Back in OTHER, it is judged as a new chat; NEW keeps the seed of its live message.
		fake.client.listChats.mockResolvedValue([
			chat({ lastMessage: message({}, 200n) }),
			returned,
			chat({ uuid: NEW, lastFocus: 100n, lastMessage: inChat(NEW, message({ message: "live new" }, 210n)) })
		])
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ target: { kind: "chat", chat: OTHER }, body: "returned" }))
		expect(post).toHaveBeenCalledTimes(2)
	})

	it("owes nothing heard while chat notifications were off, and seeds once they are back on", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()

		fake.client.listChats.mockResolvedValueOnce([chat({ lastMessage: message({}, 200n) })])
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()

		// Armed, but the read failed: switching chat off drops what is owed.
		fake.client.listChats.mockRejectedValueOnce(new Error("offline"))
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		n.configure({ ...ON, chat: false })
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)

		fake.client.listChats.mockResolvedValue([chat({ lastMessage: message({ message: "while off" }, 400n) })])
		n.configure(ON)
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(3)
		expect(post).not.toHaveBeenCalled()

		fake.emit(messageEvent(message({ message: "live" }, 450n)))
		await flush()
		expect(post).toHaveBeenCalledTimes(1)
		expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ body: "live" }))

		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(post).toHaveBeenCalledTimes(1)
	})

	it("forgets the seeds when the listener stops: the next reconnect only seeds", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()

		fake.client.listChats.mockResolvedValueOnce([chat({ lastMessage: message({}, 200n) })])
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()

		n.configure({ ...ON, chat: false, contact: false })
		n.configure(ON)
		await flush()
		fake.client.listChats.mockResolvedValue([chat({ lastMessage: message({ message: "while stopped" }, 400n) })])
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)
		expect(post).not.toHaveBeenCalled()
	})

	it("catches up on nothing from a blocked sender", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()

		fake.client.listChats.mockResolvedValueOnce([chat({ lastMessage: message({}, 200n) })])
		n.configure(ON)
		n.attach(fake.client)
		await flush()
		fake.emit({ tag: "AuthSuccess" })
		await flush()

		fake.client.listChats.mockResolvedValue([chat({ lastMessage: message({ message: "blocked" }, 400n) })])
		fake.client.getBlockedContacts.mockResolvedValue([{ uuid: "b", userId: 2n, email: "peer@x.io", nickName: "Peer", timestamp: 0n }])
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)
		expect(post).not.toHaveBeenCalled()
	})

	it("reads nothing for chat messages while chat notifications are off, and seeds once they are back on", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient(() => [chat({ lastMessage: message({ message: "while off" }, 400n) })])

		n.configure({ ...ON, chat: false })
		n.attach(fake.client)
		await flush()
		fake.emit(messageEvent(message({}, 200n)))
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		fake.emit(messageEvent(message({}, 300n)))
		await flush()
		expect(fake.client.listChats).not.toHaveBeenCalled()
		expect(fake.client.getBlockedContacts).not.toHaveBeenCalled()
		expect(post).not.toHaveBeenCalled()

		n.configure(ON)
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(1)
		expect(post).not.toHaveBeenCalled()

		// Seeded by that read: a reconnect with the same listing owes nothing.
		fake.emit({ tag: "Reconnecting" })
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)
		expect(post).not.toHaveBeenCalled()
	})

	it("only seeds on a reconnect when the re-enable read failed during an outage", async () => {
		const { notifier: n, post } = notifier()
		const fake = fakeClient()

		n.configure({ ...ON, chat: false })
		n.attach(fake.client)
		await flush()
		fake.emit(messageEvent(message({}, 200n)))
		await flush()
		expect(fake.client.listChats).not.toHaveBeenCalled()

		// The outage spans switching chat on, and the seed read then fails: the reconnect only seeds.
		fake.emit({ tag: "Reconnecting" })
		fake.client.listChats.mockRejectedValueOnce(new Error("offline"))
		n.configure(ON)
		await flush()
		fake.client.listChats.mockResolvedValue([chat({ lastMessage: message({ message: "while off" }, 400n) })])
		fake.emit({ tag: "AuthSuccess" })
		await flush()
		expect(fake.client.listChats).toHaveBeenCalledTimes(2)
		expect(post).not.toHaveBeenCalled()
	})
})
