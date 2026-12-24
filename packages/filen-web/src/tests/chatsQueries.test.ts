import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { Chat, ChatMessage, ChatParticipant } from "@filen/sdk-rs"

// Mock boundary matching notesQueries.test.ts: the real sdk client module imports a Vite
// `?worker`, unresolvable under node vitest.
const { listChats, listMessagesBefore } = vi.hoisted(() => ({
	listChats: vi.fn<() => Promise<Chat[]>>(),
	listMessagesBefore: vi.fn<(chat: Chat, before: bigint) => Promise<ChatMessage[]>>()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { listChats, listMessagesBefore }
}))

// Same rationale as notesQueries.test.ts's useQuery intercept: only the `enabled`/`queryFn` wiring
// this module owns is directly assertable, real internals never exercised.
const { useQuery } = vi.hoisted(() => ({ useQuery: vi.fn() }))

vi.mock("@tanstack/react-query", async importOriginal => {
	const actual = await importOriginal<typeof import("@tanstack/react-query")>()
	return { ...actual, useQuery }
})

// A bare, unconfigured QueryClient stands in for the real singleton — the patchers only need
// genuine setQueryData/getQueryData/cancelQueries cache mechanics, never the production client's
// OPFS-backed persistence pipeline.
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { queryClient as testQueryClient } from "@/queries/client"
import {
	CHATS_QUERY_KEY,
	chatsQueryGet,
	chatsQueryRemove,
	chatsQueryUpdate,
	chatsQueryUpsert,
	fetchChats,
	useChats
} from "@/features/chats/queries/chats"
import {
	chatMessagesQueryGet,
	chatMessagesQueryKey,
	chatMessagesQueryRemove,
	chatMessagesQueryUpdate,
	chatMessagesQueryUpsert,
	fetchChatMessages,
	fetchMessagesForChat,
	loadOlderChatMessages,
	mergeNewestPage,
	refreshNewestChatMessages,
	useChatMessages
} from "@/features/chats/queries/chatMessages"
import { testUuid } from "@/tests/support/uuid"
import { mockChat as fixtureChat, mockChatMessage, mockChatParticipant } from "@/tests/fixtures/sdk"

beforeEach(() => {
	vi.clearAllMocks()
	testQueryClient.clear()
})

function mockParticipant(overrides: Partial<ChatParticipant> = {}): ChatParticipant {
	return mockChatParticipant({ userId: 1n, email: "a@example.com", ...overrides })
}

function mockChat(overrides: Partial<Chat> = {}): Chat {
	return fixtureChat({ participants: [mockParticipant()], ...overrides })
}

function mockMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
	return mockChatMessage({ senderEmail: "a@example.com", message: "hello", sentTimestamp: 1_000n, ...overrides })
}

describe("fetchChats", () => {
	it("passes through sdkApi.listChats unchanged", async () => {
		const chats = [mockChat()]
		listChats.mockResolvedValueOnce(chats)

		await expect(fetchChats()).resolves.toBe(chats)
		expect(listChats).toHaveBeenCalledExactlyOnceWith()
	})

	it("propagates a rejection from sdkApi.listChats unchanged", async () => {
		const error = new Error("no authenticated client")
		listChats.mockRejectedValueOnce(error)

		await expect(fetchChats()).rejects.toBe(error)
	})
})

describe("useChats", () => {
	it("queries under the [chats, list] key", () => {
		useQuery.mockReturnValue({ status: "pending" })

		useChats()

		expect(useQuery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ queryKey: CHATS_QUERY_KEY, enabled: true }))
	})

	it("respects an enabled:false override (passive cache subscription, no fetch)", () => {
		useQuery.mockReturnValue({ status: "pending" })

		useChats({ enabled: false })

		expect(useQuery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ enabled: false }))
	})
})

describe("chatsQueryUpdate / chatsQueryGet", () => {
	it("defaults an uncached list to [] before applying the updater", () => {
		const chat = mockChat()

		chatsQueryUpdate(prev => [...prev, chat])

		expect(chatsQueryGet()).toEqual([chat])
	})

	it("passes the previously cached array through to the updater unchanged", () => {
		const first = mockChat({ uuid: testUuid("a") })
		const second = mockChat({ uuid: testUuid("b") })
		testQueryClient.setQueryData(CHATS_QUERY_KEY, [first])

		chatsQueryUpdate(prev => [...prev, second])

		expect(chatsQueryGet()).toEqual([first, second])
	})
})

describe("chatsQueryUpsert", () => {
	it("appends a chat not already present", () => {
		const chat = mockChat()

		chatsQueryUpsert(chat)

		expect(chatsQueryGet()).toEqual([chat])
	})

	it("replaces an existing chat in place, preserving position", () => {
		const first = mockChat({ uuid: testUuid("a") })
		const second = mockChat({ uuid: testUuid("b") })
		testQueryClient.setQueryData(CHATS_QUERY_KEY, [first, second])

		const updatedFirst = { ...first, muted: true }
		chatsQueryUpsert(updatedFirst)

		expect(chatsQueryGet()).toEqual([updatedFirst, second])
	})
})

describe("chatsQueryRemove", () => {
	it("removes a chat by uuid, leaving the rest untouched", () => {
		const first = mockChat({ uuid: testUuid("a") })
		const second = mockChat({ uuid: testUuid("b") })
		testQueryClient.setQueryData(CHATS_QUERY_KEY, [first, second])

		chatsQueryRemove(testUuid("a"))

		expect(chatsQueryGet()).toEqual([second])
	})
})

describe("chatMessagesQueryKey", () => {
	it("builds the [chats, messages, {chatUuid}] tuple with the cursor kept OUT of the key", () => {
		expect(chatMessagesQueryKey("abc")).toEqual(["chats", "messages", { chatUuid: "abc" }])
	})
})

describe("fetchChatMessages", () => {
	it("resolves the chat from the chats list cache and fetches the initial page via listMessagesBefore", async () => {
		const chat = mockChat({ uuid: testUuid("a") })
		testQueryClient.setQueryData(CHATS_QUERY_KEY, [chat])
		const messages = [mockMessage({ sentTimestamp: 1n }), mockMessage({ uuid: testUuid("m2"), sentTimestamp: 2n })]
		listMessagesBefore.mockResolvedValueOnce(messages)

		const result = await fetchChatMessages(chat.uuid)

		expect(result).toEqual([messages[0], messages[1]])
		expect(listMessagesBefore).toHaveBeenCalledExactlyOnceWith(chat, expect.any(BigInt))
	})

	it("sorts the fetched page ascending by sentTimestamp regardless of return order", async () => {
		const chat = mockChat({ uuid: testUuid("a") })
		testQueryClient.setQueryData(CHATS_QUERY_KEY, [chat])
		const older = mockMessage({ uuid: testUuid("older"), sentTimestamp: 1n })
		const newer = mockMessage({ uuid: testUuid("newer"), sentTimestamp: 2n })
		listMessagesBefore.mockResolvedValueOnce([newer, older])

		const result = await fetchChatMessages(chat.uuid)

		expect(result.map(m => m.uuid)).toEqual([older.uuid, newer.uuid])
	})

	it("returns the already-cached messages (never []) when the chat is not in the chats list cache", async () => {
		const cached = [mockMessage()]
		testQueryClient.setQueryData(chatMessagesQueryKey("missing"), cached)

		const result = await fetchChatMessages("missing")

		expect(result).toBe(cached)
		expect(listMessagesBefore).not.toHaveBeenCalled()
	})

	it("returns [] for an uncached miss on a chat not in the list", async () => {
		await expect(fetchChatMessages("missing")).resolves.toEqual([])
	})

	// A refetch (window focus, remount, reconnect) returns only the newest page; the paged-in history
	// above it must survive or the thread the user scrolled through vanishes under them.
	it("keeps older pages already merged into the cache when a refetch returns only the newest page", async () => {
		const chat = mockChat({ uuid: testUuid("a") })
		testQueryClient.setQueryData(CHATS_QUERY_KEY, [chat])

		const pagedIn = mockMessage({ uuid: testUuid("old"), sentTimestamp: 1n })
		const newest = mockMessage({ uuid: testUuid("new"), sentTimestamp: 9n })
		// The page load's first read of the thread: what precedes it in the cache then is a restored row, not paged in.
		listMessagesBefore.mockResolvedValueOnce([newest])
		await fetchChatMessages(chat.uuid)
		testQueryClient.setQueryData(chatMessagesQueryKey(chat.uuid), [pagedIn, newest])
		listMessagesBefore.mockResolvedValueOnce([newest])

		const result = await fetchChatMessages(chat.uuid)

		expect(result.map(m => m.uuid)).toEqual([pagedIn.uuid, newest.uuid])
	})
})

describe("a message cached before a newest-page read that the page no longer holds", () => {
	const chat = mockChat({ uuid: testUuid("a") })
	const m1 = mockMessage({ uuid: testUuid("m1"), sentTimestamp: 1n })
	const m2 = mockMessage({ uuid: testUuid("m2"), sentTimestamp: 2n })
	const m3 = mockMessage({ uuid: testUuid("m3"), sentTimestamp: 3n })
	const readers: [string, () => Promise<ChatMessage[] | undefined>][] = [
		["fetchChatMessages", () => fetchChatMessages(chat.uuid)],
		[
			"refreshNewestChatMessages",
			async () => {
				await refreshNewestChatMessages(chat)

				return chatMessagesQueryGet(chat.uuid)
			}
		]
	]

	beforeEach(() => {
		testQueryClient.setQueryData(CHATS_QUERY_KEY, [chat])
	})

	it.each(readers)("%s drops the deleted newest message", async (_name, read) => {
		testQueryClient.setQueryData(chatMessagesQueryKey(chat.uuid), [m1, m2, m3])
		listMessagesBefore.mockResolvedValueOnce([m1, m2])

		expect(await read()).toEqual([m1, m2])
	})

	it.each(readers)("%s keeps a message that arrived during the read, also past an empty page", async (_name, read) => {
		for (const page of [[m1], []]) {
			testQueryClient.setQueryData(chatMessagesQueryKey(chat.uuid), [m1, m2])
			listMessagesBefore.mockImplementationOnce(() => {
				testQueryClient.setQueryData(chatMessagesQueryKey(chat.uuid), [m1, m2, m3])

				return Promise.resolve(page)
			})

			expect(await read()).toEqual([...page, m3])
		}
	})
})

describe("mergeNewestPage", () => {
	it("prepends the cached history that sits above the page's window", () => {
		const older = mockMessage({ uuid: testUuid("older"), sentTimestamp: 1n })
		const inWindow = mockMessage({ uuid: testUuid("in"), sentTimestamp: 5n })

		expect(mergeNewestPage([older, inWindow], [inWindow]).map(m => m.uuid)).toEqual([older.uuid, inWindow.uuid])
	})

	it("drops a cached message inside the page's window that the page no longer carries (a server-side delete)", () => {
		const deleted = mockMessage({ uuid: testUuid("deleted"), sentTimestamp: 6n })
		const kept = mockMessage({ uuid: testUuid("kept"), sentTimestamp: 5n })
		const newest = mockMessage({ uuid: testUuid("newest"), sentTimestamp: 7n })

		expect(mergeNewestPage([kept, deleted, newest], [kept, newest]).map(m => m.uuid)).toEqual([kept.uuid, newest.uuid])
	})

	it("takes the page's version of a message inside the window (a server-side edit)", () => {
		const stale = mockMessage({ uuid: testUuid("a"), sentTimestamp: 5n, message: "before" })
		const edited = { ...stale, message: "after", edited: true }

		expect(mergeNewestPage([stale], [edited])).toEqual([edited])
	})

	it("keeps a message newer than the page's newest (a socket delivery that raced the fetch)", () => {
		const inPage = mockMessage({ uuid: testUuid("in"), sentTimestamp: 5n })
		const raced = mockMessage({ uuid: testUuid("raced"), sentTimestamp: 6n })

		expect(mergeNewestPage([inPage, raced], [inPage]).map(m => m.uuid)).toEqual([inPage.uuid, raced.uuid])
	})

	it("drops older cached history the page does not reach, so no gap is left behind it", () => {
		const oldHistory = mockMessage({ uuid: testUuid("old"), sentTimestamp: 1n })
		const oldNewest = mockMessage({ uuid: testUuid("old-newest"), sentTimestamp: 2n })
		const pageOldest = mockMessage({ uuid: testUuid("page-oldest"), sentTimestamp: 50n })
		const pageNewest = mockMessage({ uuid: testUuid("page-newest"), sentTimestamp: 60n })
		const raced = mockMessage({ uuid: testUuid("raced"), sentTimestamp: 70n })

		expect(mergeNewestPage([oldHistory, oldNewest, raced], [pageOldest, pageNewest]).map(m => m.uuid)).toEqual([
			pageOldest.uuid,
			pageNewest.uuid,
			raced.uuid
		])
	})

	it("drops older cached history when only a message delivered live after a reconnect overlaps the page", () => {
		const oldHistory = mockMessage({ uuid: testUuid("old"), sentTimestamp: 1n })
		const oldNewest = mockMessage({ uuid: testUuid("old-newest"), sentTimestamp: 2n })
		const pageOldest = mockMessage({ uuid: testUuid("page-oldest"), sentTimestamp: 50n })
		const live = mockMessage({ uuid: testUuid("live"), sentTimestamp: 70n })

		expect(mergeNewestPage([oldHistory, oldNewest, live], [pageOldest, live]).map(m => m.uuid)).toEqual([pageOldest.uuid, live.uuid])
	})

	it("empties the slice when the page is empty (every message is gone server-side)", () => {
		expect(mergeNewestPage([mockMessage()], [])).toEqual([])
	})

	it("never mutates the cached array in place", () => {
		const cached = [mockMessage({ uuid: testUuid("a"), sentTimestamp: 1n })]
		const snapshot = [...cached]

		mergeNewestPage(cached, [mockMessage({ uuid: testUuid("b"), sentTimestamp: 9n })])

		expect(cached).toEqual(snapshot)
	})
})

describe("useChatMessages", () => {
	it("disables the query for an empty chatUuid", () => {
		useQuery.mockReturnValue({ status: "pending" })

		useChatMessages("")

		expect(useQuery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ enabled: false }))
	})

	it("enables the query once a chatUuid is given", () => {
		useQuery.mockReturnValue({ status: "pending" })

		useChatMessages("abc")

		expect(useQuery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ enabled: true, queryKey: chatMessagesQueryKey("abc") }))
	})

	it("stays disabled under an enabled:false override even with a non-empty uuid (passive read)", () => {
		useQuery.mockReturnValue({ status: "pending" })

		useChatMessages("abc", { enabled: false })

		expect(useQuery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ enabled: false }))
	})
})

describe("fetchMessagesForChat", () => {
	it("fetches the newest page for a Chat object directly (no cache resolution) and sorts ascending", async () => {
		const chat = mockChat()
		const older = mockMessage({ uuid: testUuid("older"), sentTimestamp: 1n })
		const newer = mockMessage({ uuid: testUuid("newer"), sentTimestamp: 9n })
		listMessagesBefore.mockResolvedValueOnce([newer, older])

		await expect(fetchMessagesForChat(chat)).resolves.toEqual([older, newer])
		expect(listMessagesBefore).toHaveBeenCalledExactlyOnceWith(chat, expect.any(BigInt))
	})
})

describe("chatMessagesQueryUpdate / chatMessagesQueryGet", () => {
	it("scopes the cache per chat uuid", () => {
		const messageA = mockMessage({ uuid: testUuid("a") })
		const messageB = mockMessage({ uuid: testUuid("b") })

		chatMessagesQueryUpdate("chat-a", prev => [...prev, messageA])
		chatMessagesQueryUpdate("chat-b", prev => [...prev, messageB])

		expect(chatMessagesQueryGet("chat-a")).toEqual([messageA])
		expect(chatMessagesQueryGet("chat-b")).toEqual([messageB])
	})
})

describe("chatMessagesQueryUpsert", () => {
	it("inserts a new message in ascending sentTimestamp order", () => {
		const older = mockMessage({ uuid: testUuid("older"), sentTimestamp: 1n })
		const newer = mockMessage({ uuid: testUuid("newer"), sentTimestamp: 2n })
		testQueryClient.setQueryData(chatMessagesQueryKey("chat-a"), [older])

		chatMessagesQueryUpsert("chat-a", newer)

		expect(chatMessagesQueryGet("chat-a")?.map(m => m.uuid)).toEqual([older.uuid, newer.uuid])
	})

	it("does not insert a message older than the slice, which would leave a gap below it", () => {
		const cached = [mockMessage({ uuid: testUuid("newer"), sentTimestamp: 2n })]
		testQueryClient.setQueryData(chatMessagesQueryKey("chat-a"), cached)

		chatMessagesQueryUpsert("chat-a", mockMessage({ uuid: testUuid("older"), sentTimestamp: 1n }))

		expect(chatMessagesQueryGet("chat-a")).toEqual(cached)
	})

	it("replaces an existing message in place by uuid (e.g. a later edit)", () => {
		const message = mockMessage({ uuid: testUuid("a"), message: "original" })
		testQueryClient.setQueryData(chatMessagesQueryKey("chat-a"), [message])

		const edited = { ...message, message: "edited" }
		chatMessagesQueryUpsert("chat-a", edited)

		expect(chatMessagesQueryGet("chat-a")).toEqual([edited])
	})
})

describe("chatMessagesQueryRemove", () => {
	it("removes a message by uuid, leaving the rest untouched", () => {
		const first = mockMessage({ uuid: testUuid("a") })
		const second = mockMessage({ uuid: testUuid("b") })
		testQueryClient.setQueryData(chatMessagesQueryKey("chat-a"), [first, second])

		chatMessagesQueryRemove("chat-a", testUuid("a"))

		expect(chatMessagesQueryGet("chat-a")).toEqual([second])
	})
})

describe("loadOlderChatMessages — prepend + uuid-dedupe", () => {
	it("prepends an older page ahead of the existing (newer) cached messages", async () => {
		const chat = mockChat({ uuid: testUuid("a") })
		const existing = mockMessage({ uuid: testUuid("existing"), sentTimestamp: 10n })
		testQueryClient.setQueryData(chatMessagesQueryKey(chat.uuid), [existing])

		const older = mockMessage({ uuid: testUuid("older"), sentTimestamp: 5n })
		listMessagesBefore.mockResolvedValueOnce([older])

		const page = await loadOlderChatMessages(chat, 10n)

		expect(page).toEqual([older])
		expect(chatMessagesQueryGet(chat.uuid)?.map(m => m.uuid)).toEqual([older.uuid, existing.uuid])
		expect(listMessagesBefore).toHaveBeenCalledExactlyOnceWith(chat, 10n)
	})

	it("drops any page entry that already exists in the cache instead of duplicating it", async () => {
		const chat = mockChat({ uuid: testUuid("a") })
		const existing = mockMessage({ uuid: testUuid("shared"), sentTimestamp: 5n })
		testQueryClient.setQueryData(chatMessagesQueryKey(chat.uuid), [existing])

		// The server-returned "older" page overlaps the cache boundary and re-includes `existing`
		// (e.g. a socket-delivered message landed there between the two requests).
		const brandNewOlder = mockMessage({ uuid: testUuid("older"), sentTimestamp: 1n })
		listMessagesBefore.mockResolvedValueOnce([brandNewOlder, existing])

		await loadOlderChatMessages(chat, 5n)

		const cached = chatMessagesQueryGet(chat.uuid)
		expect(cached?.map(m => m.uuid)).toEqual([brandNewOlder.uuid, existing.uuid])
		expect(cached).toHaveLength(2)
	})

	it("never mutates the pre-existing cache array in place", async () => {
		const chat = mockChat({ uuid: testUuid("a") })
		const existing = mockMessage({ uuid: testUuid("existing"), sentTimestamp: 10n })
		const existingArray = [existing]
		testQueryClient.setQueryData(chatMessagesQueryKey(chat.uuid), existingArray)

		listMessagesBefore.mockResolvedValueOnce([mockMessage({ uuid: testUuid("older"), sentTimestamp: 1n })])

		await loadOlderChatMessages(chat, 10n)

		expect(existingArray).toEqual([existing])
	})
})
