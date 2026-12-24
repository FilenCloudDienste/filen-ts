import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { Chat, ChatMessage, ChatParticipant, ChatTypingType } from "@filen/sdk-rs"

// sdkApi is mocked to the ops these paths call: the send-typing signal, the read-position write the open
// chat's messageNew schedules, the list read that write must survive, and the page read that syncs a thread.
const { sendTypingSignal, updateLastChatFocusTimesNow, listChats, listMessagesBefore } = vi.hoisted(() => ({
	listMessagesBefore: vi.fn<(chat: Chat, before: bigint) => Promise<ChatMessage[]>>(() => Promise.resolve([])),
	sendTypingSignal: vi.fn<() => Promise<void>>(() => Promise.resolve()),
	updateLastChatFocusTimesNow: vi.fn<(chats: Chat[]) => Promise<Chat[]>>(chats => Promise.resolve(chats)),
	listChats: vi.fn<() => Promise<Chat[]>>(() => Promise.resolve([]))
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { sendTypingSignal, updateLastChatFocusTimesNow, listChats, listMessagesBefore } }))

// Purge is mocked so conversationDeleted's ordering is observable and the outbox's heavy deps stay out of
// node.
const { purgeChatInflightState } = vi.hoisted(() => ({ purgeChatInflightState: vi.fn<() => Promise<void>>(() => Promise.resolve()) }))

vi.mock("@/features/chats/lib/inflight", () => ({ purgeChatInflightState }))

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

const { logWarn, logError } = vi.hoisted(() => ({ logWarn: vi.fn(), logError: vi.fn() }))

vi.mock("@/lib/log", () => ({ log: { warn: logWarn, error: logError, info: vi.fn(), debug: vi.fn() } }))

// The reconnect handler fires the bulk chat+messages refetch; mock it so the reconnect assertions observe
// the trigger without pulling the real fetch fan-out (and its sdkApi round trips) into node.
const { refetchChatsAndMessages } = vi.hoisted(() => ({ refetchChatsAndMessages: vi.fn<() => Promise<void>>(() => Promise.resolve()) }))

vi.mock("@/features/chats/lib/refetchChatsAndMessages", () => ({ refetchChatsAndMessages }))

import { queryClient as testQueryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"
import { CHATS_QUERY_KEY, chatsQueryGet, chatsQueryFetch } from "@/features/chats/queries/chats"
import { chatMessagesQueryKey, chatMessagesQueryGet, refreshNewestChatMessages } from "@/features/chats/queries/chatMessages"
import { socketAuthenticated } from "@/lib/sdk/socketSession"
import { chatHasUnread } from "@/features/chats/lib/unread.logic"
import { useChatTypingStore } from "@/features/chats/store/useChatTyping"
import { useSocketStatusStore } from "@/features/chats/store/useSocketStatus"
import { setFocusedChat, getFocusedChat } from "@/features/chats/lib/focusedChat"
import { signalTyping, signalStopped, TYPING_EXPIRY_MS, clearAllTyping } from "@/features/chats/lib/typing"
import {
	handleChatEvent,
	handleConversationDeleted,
	handleReconnecting,
	handleAuthSuccess,
	resetSocketReconnectState,
	flushChatFocusPersist,
	CHAT_FOCUS_PERSIST_DELAY_MS
} from "@/features/chats/lib/socketHandlers"
import { sync } from "@/features/chats/lib/sync"
import { testUuid } from "@/tests/support/uuid"
import { optimistic } from "@/tests/support/chatsOutbox"
import { mockChatMessage, mockChatParticipant, mockUndecryptableChat } from "@/tests/fixtures/sdk"

function makeChat(uuid: string, overrides: Partial<Chat> = {}): Chat {
	return { ...mockUndecryptableChat({ uuid: testUuid(uuid) }), ...overrides }
}

function makeMessage(uuid: string, chatUuid: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
	return mockChatMessage({
		uuid: testUuid(uuid),
		chat: testUuid(chatUuid),
		senderId: 2,
		senderEmail: "peer@x.io",
		senderNickName: "Peer",
		message: `msg-${uuid}`,
		sentTimestamp: 100n,
		...overrides
	})
}

function participant(userId: bigint): ChatParticipant {
	return mockChatParticipant({ userId, email: `u${userId.toString()}@x.io`, nickName: `u${userId.toString()}` })
}

function seedChats(chats: Chat[]): void {
	testQueryClient.setQueryData(CHATS_QUERY_KEY, chats)
}

function seedMessages(chatUuid: string, messages: ChatMessage[]): void {
	testQueryClient.setQueryData(chatMessagesQueryKey(testUuid(chatUuid)), messages)
}

function getChats(): Chat[] {
	return chatsQueryGet() ?? []
}

function getMessages(chatUuid: string): ChatMessage[] {
	return chatMessagesQueryGet(testUuid(chatUuid)) ?? []
}

function typingEvent(chatUuid: string, senderId: number, typingType: ChatTypingType, overrides: Record<string, unknown> = {}) {
	return {
		inner: {
			type: "typing" as const,
			chat: testUuid(chatUuid),
			senderId,
			senderEmail: "peer@x.io",
			senderNickName: "Peer",
			timestamp: 1n,
			typingType,
			...overrides
		},
		chatMessageId: 0n
	}
}

beforeEach(() => {
	testQueryClient.clear()
	useChatTypingStore.setState({ typing: {} })
	setFocusedChat(null)
	// The reconnect latch is module state: a test that arms it and does not clear it makes the NEXT
	// test's bare authSuccess read as a recovery. That is order-dependent, and it failed at 2 of 5
	// shuffle seeds before this line.
	resetSocketReconnectState()
	vi.clearAllMocks()
	updateLastChatFocusTimesNow.mockImplementation(chats => Promise.resolve(chats))
	listChats.mockImplementation(() => Promise.resolve([]))
})

afterEach(() => {
	vi.useRealTimers()
	clearAllTyping()
})

describe("chat socket handlers — messages", () => {
	it("messageNew appends a foreign message and refreshes the conversation row's lastMessage", () => {
		vi.useFakeTimers()
		seedChats([makeChat("c1")])
		seedMessages("c1", [])

		handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m1", "c1", { sentTimestamp: 200n }) }, chatMessageId: 0n })
		vi.runAllTimers()

		expect(getMessages("c1").map(m => m.uuid)).toEqual([testUuid("m1")])
		expect(getChats()[0]?.lastMessage?.uuid).toBe(testUuid("m1"))
	})

	it("messageNew de-dups by server uuid (event AFTER commit — already in cache — never doubles)", () => {
		vi.useFakeTimers()
		seedChats([makeChat("c1")])
		seedMessages("c1", [makeMessage("m1", "c1")])

		handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m1", "c1") }, chatMessageId: 0n })
		vi.runAllTimers()

		expect(getMessages("c1")).toHaveLength(1)
	})

	it("messageNew for an OWN message defers the cache patch by the reconcile delay", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 2n })
		seedChats([makeChat("c1")])
		seedMessages("c1", [])

		handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2 }) }, chatMessageId: 0n })

		// Not applied before the own-message reconcile window elapses.
		vi.advanceTimersByTime(100)
		expect(getMessages("c1")).toHaveLength(0)

		// Past the reconcile delay (3s).
		vi.advanceTimersByTime(3_100)
		expect(getMessages("c1")).toHaveLength(1)
	})

	// A follower tab holds no optimistic copy to reconcile: its pending bubble drops when the leader's drain
	// broadcast lands, so a parked echo would leave the thread without the message for the whole delay.
	it("messageNew for an OWN message on an outbox follower applies without the reconcile delay", () => {
		vi.useFakeTimers()
		const role = vi.spyOn(sync, "outboxRole", "get").mockReturnValue("follower")

		try {
			testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 2n })
			seedChats([makeChat("c1")])
			seedMessages("c1", [])

			handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2 }) }, chatMessageId: 0n })
			vi.advanceTimersByTime(10)

			expect(getMessages("c1").map(m => m.uuid)).toEqual([testUuid("m1")])
		} finally {
			role.mockRestore()
		}
	})

	it("messageEdited inside the reconcile window lands on the parked own-message echo", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 2n })
		seedChats([makeChat("c1")])
		seedMessages("c1", [])

		handleChatEvent({
			inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2, message: "helo" }) },
			chatMessageId: 0n
		})
		vi.advanceTimersByTime(100)
		handleChatEvent({
			inner: {
				type: "messageEdited",
				chat: testUuid("c1"),
				uuid: testUuid("m1"),
				newContent: { Decrypted: "hello" },
				editedTimestamp: 9n
			},
			chatMessageId: 0n
		})
		vi.advanceTimersByTime(5_000)

		expect(getMessages("c1")).toHaveLength(1)
		expect(getMessages("c1")[0]).toMatchObject({ message: "hello", edited: true, editedTimestamp: 9n })
		expect(getChats()[0]?.lastMessage).toMatchObject({ message: "hello", edited: true })
	})

	it("messageEmbedDisabled inside the reconcile window lands on the parked own-message echo", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 2n })
		seedChats([makeChat("c1")])
		seedMessages("c1", [])

		handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2 }) }, chatMessageId: 0n })
		vi.advanceTimersByTime(100)
		handleChatEvent({ inner: { type: "messageEmbedDisabled", uuid: testUuid("m1") }, chatMessageId: 0n })
		vi.advanceTimersByTime(5_000)

		expect(getMessages("c1")[0]?.embedDisabled).toBe(true)
	})

	// The own echo is parked for the reconcile delay, so a reply can land before it does.
	it("messageNew never moves a chat's lastMessage back to an older message", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([makeChat("c1")])
		seedMessages("c1", [])
		const own = makeMessage("m1", "c1", { senderId: 1, sentTimestamp: 100n })
		const reply = makeMessage("m2", "c1", { senderId: 2, sentTimestamp: 200n })

		handleChatEvent({ inner: { type: "messageNew", msg: own }, chatMessageId: 0n })
		vi.advanceTimersByTime(1_000)
		handleChatEvent({ inner: { type: "messageNew", msg: reply }, chatMessageId: 0n })
		vi.runAllTimers()

		const chat = getChats()[0]
		expect(getMessages("c1").map(m => m.uuid)).toEqual([own.uuid, reply.uuid])
		expect(chat?.lastMessage?.uuid).toBe(reply.uuid)
		expect(chat !== undefined ? chatHasUnread(chat, 1n) : false).toBe(true)
	})

	it("unread gating: a FOREIGN message advances lastFocus for the FOCUSED chat (stays read)", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([makeChat("c1", { lastFocus: 50n })])
		seedMessages("c1", [])
		setFocusedChat(testUuid("c1"))

		handleChatEvent({
			inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2, sentTimestamp: 200n }) },
			chatMessageId: 0n
		})
		vi.runAllTimers()

		const chat = getChats()[0]
		expect(chat?.lastFocus).toBe(200n)
		expect(chat !== undefined ? chatHasUnread(chat, 1n) : true).toBe(false)
	})

	// The read position the open chat advanced must reach the server: a list re-read (tab return, reconnect,
	// reload) replaces the row with the server's lastFocus.
	it("a FOCUSED burst persists lastFocus once after the debounce, so a list re-read keeps the chat read", async () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		// The server's row once the burst landed: its lastMessage moved, its lastFocus only on a write.
		let server = makeChat("c1", { lastFocus: 50n, lastMessage: makeMessage("m3", "c1", { sentTimestamp: 400n }) })
		listChats.mockImplementation(() => Promise.resolve([server]))
		updateLastChatFocusTimesNow.mockImplementation(chats => {
			server = { ...server, lastFocus: 500n }

			return Promise.resolve(chats.map(c => ({ ...c, lastFocus: 500n })))
		})
		seedChats([makeChat("c1", { lastFocus: 50n })])
		seedMessages("c1", [])
		setFocusedChat(testUuid("c1"))

		for (const [uuid, sentTimestamp] of [
			["m1", 200n],
			["m2", 300n],
			["m3", 400n]
		] as const) {
			handleChatEvent({ inner: { type: "messageNew", msg: makeMessage(uuid, "c1", { sentTimestamp }) }, chatMessageId: 0n })
			vi.advanceTimersByTime(10)
		}

		expect(updateLastChatFocusTimesNow).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(CHAT_FOCUS_PERSIST_DELAY_MS)

		expect(updateLastChatFocusTimesNow).toHaveBeenCalledTimes(1)
		expect(updateLastChatFocusTimesNow.mock.calls[0]?.[0][0]?.lastFocus).toBe(400n)
		expect(getChats()[0]?.lastFocus).toBe(500n)

		vi.useRealTimers()
		await chatsQueryFetch()

		const chat = getChats()[0]
		expect(chat?.lastFocus).toBe(500n)
		expect(chat !== undefined ? chatHasUnread(chat, 1n) : true).toBe(false)
	})

	it("a message in a hidden tab schedules no read-position write", () => {
		vi.useFakeTimers()
		vi.stubGlobal("document", { visibilityState: "hidden" })
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([makeChat("c1", { lastFocus: 50n })])
		seedMessages("c1", [])
		setFocusedChat(testUuid("c1"))

		handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m1", "c1", { sentTimestamp: 200n }) }, chatMessageId: 0n })
		vi.runAllTimers()
		flushChatFocusPersist()

		expect(getChats()[0]?.lastFocus).toBe(50n)
		expect(updateLastChatFocusTimesNow).not.toHaveBeenCalled()
	})

	it("closing the thread flushes a pending read-position write at once", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([makeChat("c1", { lastFocus: 50n })])
		seedMessages("c1", [])
		setFocusedChat(testUuid("c1"))

		handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m1", "c1", { sentTimestamp: 200n }) }, chatMessageId: 0n })
		vi.advanceTimersByTime(10)
		flushChatFocusPersist(testUuid("c1"))

		expect(updateLastChatFocusTimesNow).toHaveBeenCalledTimes(1)

		vi.runAllTimers()

		expect(updateLastChatFocusTimesNow).toHaveBeenCalledTimes(1)
	})

	it("unread gating: a FOREIGN message in a NON-focused chat leaves lastFocus (derives unread)", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([makeChat("c1", { lastFocus: 50n })])
		seedMessages("c1", [])
		setFocusedChat(testUuid("other"))

		handleChatEvent({
			inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2, sentTimestamp: 200n }) },
			chatMessageId: 0n
		})
		vi.runAllTimers()

		const chat = getChats()[0]
		expect(chat?.lastFocus).toBe(50n)
		expect(chat !== undefined ? chatHasUnread(chat, 1n) : false).toBe(true)
	})

	// The SDK hands over lastFocus undefined for a chat this account never focused, whatever the .d.ts says.
	it("unread gating: a FOREIGN message advances lastFocus for the FOCUSED chat even when it was never focused", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([{ ...makeChat("c1"), lastFocus: undefined } as unknown as Chat])
		seedMessages("c1", [])
		setFocusedChat(testUuid("c1"))

		handleChatEvent({
			inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2, sentTimestamp: 200n }) },
			chatMessageId: 0n
		})
		vi.runAllTimers()

		const chat = getChats()[0]
		expect(chat?.lastFocus).toBe(200n)
		expect(chat !== undefined ? chatHasUnread(chat, 1n) : true).toBe(false)
	})

	it("unread gating: a FOREIGN message in a NON-focused chat that was never focused derives unread", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([{ ...makeChat("c1"), lastFocus: undefined } as unknown as Chat])
		seedMessages("c1", [])
		setFocusedChat(testUuid("other"))

		handleChatEvent({
			inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2, sentTimestamp: 200n }) },
			chatMessageId: 0n
		})
		vi.runAllTimers()

		const chat = getChats()[0]
		expect(chat?.lastFocus).toBeUndefined()
		expect(chat !== undefined ? chatHasUnread(chat, 1n) : false).toBe(true)
	})

	it("a FOREIGN message in a NON-focused chat writes NO badge invalidation — the message landing in cache re-derives the count", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([makeChat("c1", { lastFocus: 50n })])
		seedMessages("c1", [])
		setFocusedChat(testUuid("other"))
		const invalidate = vi.spyOn(testQueryClient, "invalidateQueries")

		handleChatEvent({
			inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2, sentTimestamp: 200n }) },
			chatMessageId: 0n
		})
		vi.runAllTimers()

		// The message is resident in the chat's cache (the derived count reads it directly), and no scalar
		// query is invalidated — the whole point of the client-derived rework.
		expect(getMessages("c1").some(m => m.uuid === testUuid("m1"))).toBe(true)
		expect(invalidate).not.toHaveBeenCalled()
	})

	it("messageEdited patches content + stamps edited from the Decrypted arm", () => {
		seedMessages("c1", [makeMessage("m1", "c1", { message: "old" })])

		handleChatEvent({
			inner: {
				type: "messageEdited",
				chat: testUuid("c1"),
				uuid: testUuid("m1"),
				newContent: { Decrypted: "new" },
				editedTimestamp: 9n
			},
			chatMessageId: 0n
		})

		expect(getMessages("c1")[0]).toMatchObject({ message: "new", edited: true, editedTimestamp: 9n })
	})

	it("messageEdited skips (and logs) an Encrypted body", () => {
		seedMessages("c1", [makeMessage("m1", "c1", { message: "old" })])

		handleChatEvent({
			inner: {
				type: "messageEdited",
				chat: testUuid("c1"),
				uuid: testUuid("m1"),
				newContent: { Encrypted: "cipher" },
				editedTimestamp: 9n
			},
			chatMessageId: 0n
		})

		expect(getMessages("c1")[0]?.message).toBe("old")
		expect(logWarn).toHaveBeenCalled()
	})

	it("messageDelete finds the owning thread and removes the message", () => {
		seedChats([makeChat("c1")])
		seedMessages("c1", [makeMessage("m1", "c1"), makeMessage("m2", "c1")])

		handleChatEvent({ inner: { type: "messageDelete", uuid: testUuid("m1") }, chatMessageId: 0n })

		expect(getMessages("c1").map(m => m.uuid)).toEqual([testUuid("m2")])
	})

	// Send-then-delete: the echo of an own message is still parked when the delete lands, so it is in no
	// cache for the removal to find. Left alone, the park would re-append the deleted message — and the
	// server 404s a second delete of it, so the ghost could not be removed again.
	it("messageDelete inside the reconcile window drops the parked own-message echo", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 2n })
		seedChats([makeChat("c1")])
		seedMessages("c1", [])

		handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2 }) }, chatMessageId: 0n })

		vi.advanceTimersByTime(100)
		handleChatEvent({ inner: { type: "messageDelete", uuid: testUuid("m1") }, chatMessageId: 0n })

		vi.advanceTimersByTime(5_000)

		expect(getMessages("c1")).toEqual([])
		// Nor may the deleted message be stamped onto the conversation row as its last message.
		expect(getChats()[0]?.lastMessage).toBeUndefined()
		// A parked echo is a known message — not the "unknown uuid" the warning is for.
		expect(logWarn).not.toHaveBeenCalled()
	})

	it("messageDelete for a uuid that is neither cached nor parked still warns", () => {
		seedChats([makeChat("c1")])
		seedMessages("c1", [])

		handleChatEvent({ inner: { type: "messageDelete", uuid: testUuid("unknown") }, chatMessageId: 0n })

		expect(logWarn).toHaveBeenCalled()
	})

	it("messageEmbedDisabled flips embedDisabled on the matched message", () => {
		seedChats([makeChat("c1")])
		seedMessages("c1", [makeMessage("m1", "c1")])

		handleChatEvent({ inner: { type: "messageEmbedDisabled", uuid: testUuid("m1") }, chatMessageId: 0n })

		expect(getMessages("c1")[0]?.embedDisabled).toBe(true)
	})
})

// The sidebar previews, searches and derives unread from the row's lastMessage, not from the thread.
describe("chat socket handlers — the row's last message", () => {
	const m1 = makeMessage("m1", "c1", { sentTimestamp: 100n })
	const m2 = makeMessage("m2", "c1", { sentTimestamp: 200n })

	function edit(uuid: string): void {
		handleChatEvent({
			inner: {
				type: "messageEdited",
				chat: testUuid("c1"),
				uuid: testUuid(uuid),
				newContent: { Decrypted: "after" },
				editedTimestamp: 9n
			},
			chatMessageId: 0n
		})
	}

	function remove(uuid: string): void {
		handleChatEvent({ inner: { type: "messageDelete", uuid: testUuid(uuid) }, chatMessageId: 0n })
	}

	// A thread whose newest page was read under a live socket.
	async function seedSyncedThread(messages: ChatMessage[]): Promise<void> {
		const chat = makeChat("c1", { lastMessage: messages.at(-1) ?? m1 })

		seedChats([chat])
		socketAuthenticated()
		listMessagesBefore.mockResolvedValueOnce(messages)
		await refreshNewestChatMessages(chat)
	}

	async function settle(): Promise<void> {
		await new Promise(resolve => setTimeout(resolve, 5))
	}

	it("messageEdited follows an edit of the last message onto the row, with or without a cached thread", () => {
		seedChats([makeChat("c1", { lastMessage: m2 })])

		edit("m2")

		expect(getChats()[0]?.lastMessage).toEqual({ ...m2, message: "after", edited: true, editedTimestamp: 9n })
		expect(chatMessagesQueryGet(testUuid("c1"))).toBeUndefined()
	})

	it("messageEdited and messageDelete of an older message leave the list unwritten", () => {
		seedChats([makeChat("c1", { lastMessage: m2 })])
		seedMessages("c1", [m1, m2])
		const before = chatsQueryGet()

		edit("m1")
		remove("m1")

		expect(chatsQueryGet()).toBe(before)
		expect(getMessages("c1")).toEqual([m2])
	})

	it("messageDelete moves the row on to the newest message left in a synced thread, not to an unsent copy", async () => {
		await seedSyncedThread([m1, m2])
		seedMessages("c1", [m1, m2, optimistic(testUuid("c1"), testUuid("inflight"), 300n)])

		remove("m2")

		expect(getChats()[0]?.lastMessage).toEqual(m1)
		await settle()
		expect(listChats).not.toHaveBeenCalled()
	})

	it("messageDelete of a synced thread's only message leaves the row without one", async () => {
		await seedSyncedThread([m1])

		remove("m1")

		expect(getChats()[0]).not.toHaveProperty("lastMessage")
	})

	it("messageDelete re-reads the list when no thread is cached, keeping the row's preview until then", async () => {
		seedChats([makeChat("c1", { lastMessage: m2 })])
		listChats.mockResolvedValue([makeChat("c1", { lastMessage: m1 })])

		remove("m2")

		expect(getChats()[0]?.lastMessage).toEqual(m2)
		await settle()
		expect(getChats()[0]?.lastMessage).toEqual(m1)
		expect(listChats).toHaveBeenCalledTimes(1)
		expect(logWarn).not.toHaveBeenCalled()
	})

	it("messageDelete does not take a thread only socket messages filled for the whole chat", async () => {
		seedChats([makeChat("c1", { lastMessage: m2 })])
		seedMessages("c1", [m2])
		listChats.mockResolvedValue([makeChat("c1", { lastMessage: m1 })])

		remove("m2")

		expect(getMessages("c1")).toEqual([])
		expect(getChats()[0]?.lastMessage).toEqual(m2)
		await settle()
		expect(getChats()[0]?.lastMessage).toEqual(m1)
	})

	it("a second delete that overtakes the re-read makes it read once more", async () => {
		const first = Promise.withResolvers<Chat[]>()
		seedChats([makeChat("c1", { lastMessage: m2 })])
		listChats
			.mockImplementationOnce(() => first.promise)
			.mockResolvedValue([makeChat("c1", { lastMessage: makeMessage("m0", "c1", { sentTimestamp: 50n }) })])

		remove("m2")
		await settle()
		remove("m1")
		first.resolve([makeChat("c1", { lastMessage: m1 })])
		await settle()

		expect(getChats()[0]?.lastMessage?.uuid).toBe(testUuid("m0"))
		expect(listChats).toHaveBeenCalledTimes(2)
	})

	it("a failed re-read keeps the row as it is", async () => {
		seedChats([makeChat("c1", { lastMessage: m2 })])
		listChats.mockRejectedValue(new Error("offline"))

		remove("m2")
		await settle()

		expect(getChats()[0]?.lastMessage).toEqual(m2)
		expect(logWarn).toHaveBeenCalled()
	})
})

// The outbox's leader writes the read position after a send, into its own cache only.
describe("chat socket handlers — an own message reads its chat", () => {
	it.each([true, false])("in a follower tab, with no write of its own (chat still open: %s)", open => {
		vi.useFakeTimers()
		const role = vi.spyOn(sync, "outboxRole", "get").mockReturnValue("follower")

		try {
			testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
			const unread = makeMessage("m1", "c1", { sentTimestamp: 200n })
			seedChats([makeChat("c1", { lastFocus: 50n, lastMessage: unread })])
			seedMessages("c1", [unread])
			setFocusedChat(open ? testUuid("c1") : null)

			handleChatEvent({
				inner: { type: "messageNew", msg: makeMessage("m2", "c1", { senderId: 1, sentTimestamp: 300n }) },
				chatMessageId: 0n
			})
			vi.runAllTimers()

			expect(getChats()[0]?.lastFocus).toBe(300n)
			expect(updateLastChatFocusTimesNow).not.toHaveBeenCalled()
		} finally {
			role.mockRestore()
		}
	})

	it("never past a foreign message that came after it", () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([makeChat("c1", { lastFocus: 50n })])
		seedMessages("c1", [])

		handleChatEvent({
			inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 1, sentTimestamp: 200n }) },
			chatMessageId: 0n
		})
		handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m2", "c1", { sentTimestamp: 300n }) }, chatMessageId: 0n })
		vi.runAllTimers()

		const [row] = getChats()

		expect(row?.lastFocus).toBe(200n)
		expect(row !== undefined && chatHasUnread(row, 1n)).toBe(true)
	})
})

describe("chat socket handlers — conversations", () => {
	it("conversationsNew upserts the chat into the list", () => {
		seedChats([makeChat("c1")])

		handleChatEvent({ inner: { type: "conversationsNew", chat: makeChat("c2") }, chatMessageId: 0n })

		expect(
			getChats()
				.map(c => c.uuid)
				.sort()
		).toEqual([testUuid("c1"), testUuid("c2")].sort())
	})

	it("conversationNameEdited patches the name from the Decrypted arm", () => {
		seedChats([makeChat("c1", { name: "old" })])

		handleChatEvent({
			inner: { type: "conversationNameEdited", chat: testUuid("c1"), newName: { Decrypted: "new" } },
			chatMessageId: 0n
		})

		expect(getChats()[0]?.name).toBe("new")
	})

	it("conversationParticipantNew adds/replaces a participant", () => {
		seedChats([makeChat("c1", { participants: [participant(1n)] })])

		handleChatEvent({
			inner: { type: "conversationParticipantNew", chat: testUuid("c1"), participant: participant(2n) },
			chatMessageId: 0n
		})

		expect(
			getChats()[0]
				?.participants.map(p => p.userId)
				.sort()
		).toEqual([1n, 2n])
	})

	it("conversationParticipantLeft filters a participant", () => {
		seedChats([makeChat("c1", { participants: [participant(1n), participant(2n)] })])

		handleChatEvent({ inner: { type: "conversationParticipantLeft", uuid: testUuid("c1"), userId: 1n }, chatMessageId: 0n })

		expect(getChats()[0]?.participants.map(p => p.userId)).toEqual([2n])
	})

	it("conversationParticipantLeft for the CURRENT user removes the chat entirely (left from another tab/device)", async () => {
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([makeChat("c1", { participants: [participant(1n), participant(2n)] }), makeChat("c2")])
		seedMessages("c1", [makeMessage("m1", "c1")])
		setFocusedChat(testUuid("c1"))

		handleChatEvent({ inner: { type: "conversationParticipantLeft", uuid: testUuid("c1"), userId: 1n }, chatMessageId: 0n })

		// The self-removal runs the fire-and-forget conversationDeleted path — flush it.
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(purgeChatInflightState).toHaveBeenCalledWith(testUuid("c1"))
		expect(getChats().map(c => c.uuid)).toEqual([testUuid("c2")])
		expect(getMessages("c1")).toEqual([])
		expect(getFocusedChat()).toBeNull()
	})

	it("conversationParticipantLeft for ANOTHER user only filters the participant, never removes the chat", async () => {
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 1n })
		seedChats([makeChat("c1", { participants: [participant(1n), participant(2n)] })])

		handleChatEvent({ inner: { type: "conversationParticipantLeft", uuid: testUuid("c1"), userId: 2n }, chatMessageId: 0n })

		await new Promise(resolve => setTimeout(resolve, 0))

		expect(purgeChatInflightState).not.toHaveBeenCalled()
		expect(getChats().map(c => c.uuid)).toEqual([testUuid("c1")])
		expect(getChats()[0]?.participants.map(p => p.userId)).toEqual([1n])
	})

	it("conversationDeleted purges FIRST, then removes the chat + clears typing + focus", async () => {
		seedChats([makeChat("c1"), makeChat("c2")])
		seedMessages("c1", [makeMessage("m1", "c1")])
		useChatTypingStore.setState({ typing: { [testUuid("c1")]: [] } })
		setFocusedChat(testUuid("c1"))

		let chatStillPresentWhenPurgeRan = false
		purgeChatInflightState.mockImplementation(() => {
			chatStillPresentWhenPurgeRan = getChats().some(c => c.uuid === testUuid("c1"))

			return Promise.resolve()
		})

		await handleConversationDeleted(testUuid("c1"))

		expect(purgeChatInflightState).toHaveBeenCalledWith(testUuid("c1"))
		expect(chatStillPresentWhenPurgeRan).toBe(true)
		expect(getChats().map(c => c.uuid)).toEqual([testUuid("c2")])
		expect(useChatTypingStore.getState().typing[testUuid("c1")]).toBeUndefined()
		expect(getFocusedChat()).toBeNull()
	})

	it("conversationDeleted cancels a still-pending own-message reconcile timeout — no ghost message-cache slice", async () => {
		vi.useFakeTimers()
		testQueryClient.setQueryData(ACCOUNT_QUERY_KEY, { id: 2n })
		seedChats([makeChat("c1")])
		seedMessages("c1", [])

		// Own send: the reconcile patch is parked for OWN_MESSAGE_RECONCILE_DELAY_MS (3s).
		handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2 }) }, chatMessageId: 0n })

		// The chat is deleted well inside that window, before the parked patch has fired.
		vi.advanceTimersByTime(100)
		await handleConversationDeleted(testUuid("c1"))

		// Advance well past the reconcile delay — a cancelled timeout must never recreate the purged slice.
		vi.advanceTimersByTime(5_000)

		expect(getMessages("c1")).toEqual([])
	})
})

describe("chat socket handlers — typing", () => {
	it("a 'down' signal sets a typing user (senderId BigInt-coerced) and 'up' clears it", () => {
		handleChatEvent(typingEvent("c1", 2, "down"))

		const list = useChatTypingStore.getState().typing[testUuid("c1")]
		expect(list?.map(u => u.senderId)).toEqual([2n])

		handleChatEvent(typingEvent("c1", 2, "up"))
		expect(useChatTypingStore.getState().typing[testUuid("c1")]).toBeUndefined()
	})

	it("a repeated 'down' refreshes without duplicating the same sender", () => {
		handleChatEvent(typingEvent("c1", 2, "down"))
		handleChatEvent(typingEvent("c1", 2, "down"))

		expect(useChatTypingStore.getState().typing[testUuid("c1")]).toHaveLength(1)
	})

	it("the expiry watchdog auto-clears a stranded typing user", () => {
		vi.useFakeTimers()
		handleChatEvent(typingEvent("c1", 2, "down"))

		expect(useChatTypingStore.getState().typing[testUuid("c1")]).toHaveLength(1)

		vi.advanceTimersByTime(TYPING_EXPIRY_MS + 1)
		expect(useChatTypingStore.getState().typing[testUuid("c1")]).toBeUndefined()
	})

	it("a messageNew from a typing sender clears their typing state", () => {
		vi.useFakeTimers()
		seedChats([makeChat("c1")])
		seedMessages("c1", [])
		handleChatEvent(typingEvent("c1", 2, "down"))
		expect(useChatTypingStore.getState().typing[testUuid("c1")]).toHaveLength(1)

		handleChatEvent({ inner: { type: "messageNew", msg: makeMessage("m1", "c1", { senderId: 2 }) }, chatMessageId: 0n })
		expect(useChatTypingStore.getState().typing[testUuid("c1")]).toBeUndefined()
	})

	it("SEND: throttles 'down' to one signal per burst, then a single 'up' on stop", async () => {
		const chat = makeChat("send1")

		signalTyping(chat)
		signalTyping(chat)

		await new Promise(resolve => setTimeout(resolve, 5))
		expect(sendTypingSignal).toHaveBeenCalledTimes(1)
		expect(sendTypingSignal).toHaveBeenLastCalledWith(chat, "down")

		signalStopped(chat)
		await new Promise(resolve => setTimeout(resolve, 5))
		expect(sendTypingSignal).toHaveBeenLastCalledWith(chat, "up")
	})

	it("SEND: signalStopped with no outstanding 'down' emits nothing", async () => {
		signalStopped(makeChat("send2"))

		await new Promise(resolve => setTimeout(resolve, 5))
		expect(sendTypingSignal).not.toHaveBeenCalled()
	})
})

describe("chat socket handlers — reconnect", () => {
	it("authSuccess alone (no prior reconnecting) does NOT resync or touch the status indicator", () => {
		useSocketStatusStore.getState().setStatus("connected")

		handleAuthSuccess()

		expect(refetchChatsAndMessages).not.toHaveBeenCalled()
		expect(useSocketStatusStore.getState().status).toBe("connected")
	})

	it("reconnecting flips the disconnect indicator to reconnecting", () => {
		useSocketStatusStore.getState().setStatus("connected")

		handleReconnecting()

		expect(useSocketStatusStore.getState().status).toBe("reconnecting")
	})

	it("a reconnecting → authSuccess pair fires the bulk resync and restores the connected indicator", () => {
		handleReconnecting()
		handleAuthSuccess()

		expect(refetchChatsAndMessages).toHaveBeenCalledOnce()
		expect(useSocketStatusStore.getState().status).toBe("connected")

		// The flag resets — a second authSuccess without a new reconnecting is a no-op.
		refetchChatsAndMessages.mockClear()
		handleAuthSuccess()
		expect(refetchChatsAndMessages).not.toHaveBeenCalled()
	})
})
