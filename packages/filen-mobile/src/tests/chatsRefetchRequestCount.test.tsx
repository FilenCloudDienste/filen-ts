// @vitest-environment happy-dom

// Request counts for the chats listing + per-chat message pages against a REAL QueryClient, with the
// SDK boundary (listChats / listMessagesBefore) spied: what a launch, a foreground (socket AuthSuccess)
// and a concurrently mounted list / open chat actually put on the wire.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const sdk = vi.hoisted(() => ({
	listChats: vi.fn(),
	listMessagesBefore: vi.fn()
}))

vi.mock("@/features/transfers/transfers", () => ({ default: { upload: vi.fn() } }))
vi.mock("@/features/transfers/quota", () => ({ uploadQuotaRefusal: vi.fn(async () => null) }))
vi.mock("@/features/drive/drive", () => ({ default: { enablePublicLink: vi.fn() } }))
vi.mock("@/lib/utils", () => ({}))
vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapFileMeta: vi.fn(),
	unwrappedFileIntoDriveItem: vi.fn(),
	makeDriveItemPublicLink: vi.fn()
}))
// composeMessageList's module opens attachment previews.
vi.mock("@/features/drive/linkedFilePreview", () => ({ openLinkedFilePreview: vi.fn() }))
vi.mock("@/stores/useDrivePreview.store", () => ({ default: { getState: () => ({ open: vi.fn() }) } }))
vi.mock("@/lib/fileKindVerdicts", () => ({ default: { get: () => undefined } }))
vi.mock("@/features/chats/chatsInflight", () => ({ purgeChatInflightState: vi.fn() }))
vi.mock("@filen/sdk-rs", () => ({
	ChatTypingType: { Up: 0, Down: 1 },
	AnyNormalDir: { Dir: class {}, Root: class {} },
	DirMeta_Tags: { Decoded: "Decoded" }
}))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: async () => ({ authedSdkClient: sdk })
	}
}))

vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock())

import { renderHook, waitFor, cleanup } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { createElement, type ReactNode } from "react"
import queryClient from "@/queries/client"
import chats, { patchChatMessage } from "@/features/chats/chats"
import useChatsQuery from "@/features/chats/queries/useChats.query"
import useChatMessagesQuery, {
	chatMessagesQueryUpdate,
	chatMessagesQueryPatchReads,
	chatMessagesQueryGet,
	chatMessagesQueryFetch
} from "@/features/chats/queries/useChatMessages.query"
import useChatsStore, { applyChatMessagePatch, type ChatMessageWithInflightId } from "@/features/chats/store/useChats.store"
import { composeMessageList } from "@/features/chats/utils"
import { withoutInflight } from "@/features/chats/chatsWrap"
import { loadOlderMessages } from "@/features/chats/olderMessages"
import type { Chat, ChatMessage } from "@/types"
import { makeChat, makeChatMessage } from "@/tests/fixtures/chats"

function message(chatUuid: string, uuid: string, sentTimestamp: bigint): ChatMessage {
	return makeChatMessage({
		chat: chatUuid,
		sentTimestamp,
		inner: { uuid, senderId: 2n, senderEmail: "peer@test", senderAvatar: undefined, message: `text ${uuid}` }
	})
}

function chat(uuid: string, lastMessage: ChatMessage | undefined): Chat {
	return makeChat({ uuid, lastMessage, key: "key", name: undefined })
}

function seedMessages(chatUuid: string, messages: ChatMessage[]): void {
	chatMessagesQueryUpdate({
		params: { uuid: chatUuid },
		updater: messages.map(m => ({ ...m, inflightId: "" }))
	})
}

function deferred<T>() {
	let resolve: (value: T) => void = () => {}
	const promise = new Promise<T>(r => {
		resolve = r
	})

	return { promise, resolve }
}

function wrapper({ children }: { children: ReactNode }) {
	return createElement(QueryClientProvider, { client: queryClient }, children)
}

// 20 chats, each cache already ending at its lastMessage — the steady state after a short background.
const CHAT_COUNT = 20
const lasts = Array.from({ length: CHAT_COUNT }, (_, i) => message(`c${i}`, `m${i}`, BigInt(100 + i)))
const listing = lasts.map((last, i) => chat(`c${i}`, last))

beforeEach(() => {
	queryClient.clear()
	useChatsStore.setState({ olderMessages: {} })
	sdk.listChats.mockReset()
	sdk.listMessagesBefore.mockReset()
	sdk.listChats.mockResolvedValue(listing)
	sdk.listMessagesBefore.mockImplementation(async (c: Chat) => (c.lastMessage ? [c.lastMessage] : []))

	queryClient.setQueryData(["useChatsQuery"], listing)
	listing.forEach((c, i) => seedMessages(c.uuid, [message(c.uuid, `older${i}`, 1n), lasts[i] as ChatMessage]))
})

// No vitest globals, so testing-library's auto-cleanup never runs: unmount observers explicitly.
afterEach(() => {
	cleanup()
})

describe("chats.refetchChatsAndMessages request counts", () => {
	it("unchanged chats: 1 listChats, 0 listMessagesBefore (was 1 + 20)", async () => {
		await chats.refetchChatsAndMessages()

		expect(sdk.listChats).toHaveBeenCalledTimes(1)
		expect(sdk.listMessagesBefore).not.toHaveBeenCalled()
	})

	it("repeated foregrounds keep re-reading only the listing (read state has no socket event while away)", async () => {
		await chats.refetchChatsAndMessages()
		await chats.refetchChatsAndMessages()
		await chats.refetchChatsAndMessages()

		expect(sdk.listChats).toHaveBeenCalledTimes(3)
		expect(sdk.listMessagesBefore).not.toHaveBeenCalled()
	})

	it("one chat's lastMessage moved: exactly 1 listMessagesBefore, and its page is replaced", async () => {
		const newer = message("c3", "m3-new", 500n)

		sdk.listChats.mockResolvedValue(listing.map(c => (c.uuid === "c3" ? chat("c3", newer) : c)))

		await chats.refetchChatsAndMessages()

		expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1)
		expect((sdk.listMessagesBefore.mock.calls[0]?.[0] as Chat).uuid).toBe("c3")
		expect(chatMessagesQueryGet({ uuid: "c3" })?.map(m => m.inner.uuid)).toEqual(["m3-new"])
	})

	it("same lastMessage uuid with a later edit: exactly 1", async () => {
		const edited = { ...(lasts[5] as ChatMessage), edited: true, editedTimestamp: 900n }

		sdk.listChats.mockResolvedValue(listing.map(c => (c.uuid === "c5" ? chat("c5", edited) : c)))

		await chats.refetchChatsAndMessages()

		expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1)
	})

	it("an empty chat whose cached page is []: 0", async () => {
		sdk.listChats.mockResolvedValue([...listing, chat("empty", undefined)])
		seedMessages("empty", [])

		await chats.refetchChatsAndMessages()

		expect(sdk.listMessagesBefore).not.toHaveBeenCalled()
	})

	it("a chat with no cached page: exactly 1", async () => {
		sdk.listChats.mockResolvedValue([...listing, chat("fresh", message("fresh", "f1", 1n))])

		await chats.refetchChatsAndMessages()

		expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1)
		expect(chatMessagesQueryGet({ uuid: "fresh" })?.map(m => m.inner.uuid)).toEqual(["f1"])
	})

	it("an open chat's in-flight read is shared, not duplicated", async () => {
		const newer = message("c0", "m0-new", 500n)
		const pending = deferred<ChatMessage[]>()

		sdk.listChats.mockResolvedValue(listing.map(c => (c.uuid === "c0" ? chat("c0", newer) : c)))
		sdk.listMessagesBefore.mockImplementation(() => pending.promise)

		// The chat screen mounts and starts its own read; the reconnect fan-out lands meanwhile.
		renderHook(() => useChatMessagesQuery({ uuid: "c0" }), { wrapper })

		await waitFor(() => expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1))

		const refetch = chats.refetchChatsAndMessages()

		await waitFor(() => expect(sdk.listChats).toHaveBeenCalledTimes(1))

		pending.resolve([newer])

		await refetch

		expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1)
	})

	it("the open chat is re-read even with an unchanged lastMessage: an older message deleted meanwhile drops out", async () => {
		renderHook(() => useChatMessagesQuery({ uuid: "c0" }), { wrapper })

		// The chat screen's own mount read.
		await waitFor(() => expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1))
		await waitFor(() => expect(queryClient.getQueryState(["useChatMessagesQuery", { uuid: "c0" }])?.fetchStatus).toBe("idle"))

		seedMessages("c0", [message("c0", "deleted-while-away", 1n), lasts[0] as ChatMessage])
		sdk.listMessagesBefore.mockClear()

		await chats.refetchChatsAndMessages()

		expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1)
		expect((sdk.listMessagesBefore.mock.calls[0]?.[0] as Chat).uuid).toBe("c0")
		expect(chatMessagesQueryGet({ uuid: "c0" })?.map(m => m.inner.uuid)).toEqual(["m0"])
	})

	it("the chats list's unread badges (disabled observers) don't make a chat count as open", async () => {
		for (const c of listing) {
			renderHook(() => useChatMessagesQuery({ uuid: c.uuid }, { enabled: false }), { wrapper })
		}

		await chats.refetchChatsAndMessages()

		expect(sdk.listMessagesBefore).not.toHaveBeenCalled()
	})

	it("a mounted chats list's in-flight listing read is shared, not duplicated", async () => {
		const pending = deferred<Chat[]>()

		sdk.listChats.mockImplementation(() => pending.promise)

		renderHook(() => useChatsQuery(), { wrapper })

		await waitFor(() => expect(sdk.listChats).toHaveBeenCalledTimes(1))

		const refetch = chats.refetchChatsAndMessages()

		pending.resolve(listing)

		await refetch

		expect(sdk.listChats).toHaveBeenCalledTimes(1)
		expect(sdk.listMessagesBefore).not.toHaveBeenCalled()
	})
})

describe("chats.fetchMissingMessages request counts", () => {
	it("reads only the pages missing from the cache and never the listing", async () => {
		queryClient.setQueryData(["useChatsQuery"], [...listing, chat("fresh", message("fresh", "f1", 1n))])

		await chats.fetchMissingMessages()

		expect(sdk.listChats).not.toHaveBeenCalled()
		expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1)
		expect((sdk.listMessagesBefore.mock.calls[0]?.[0] as Chat).uuid).toBe("fresh")
	})

	it("shares the read the fan-out already has in flight for the same chat", async () => {
		const pending = deferred<ChatMessage[]>()

		sdk.listChats.mockResolvedValue([...listing, chat("fresh", message("fresh", "f1", 1n))])
		sdk.listMessagesBefore.mockImplementation(() => pending.promise)

		const refetch = chats.refetchChatsAndMessages()

		// The listing commits first, which is what flips the badge hook's missing-pages effect.
		await waitFor(() => expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1))

		const missing = chats.fetchMissingMessages()

		pending.resolve([message("fresh", "f1", 1n)])

		await Promise.all([refetch, missing])

		expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1)
	})
})

// A chat of `m1`..`m<n>`, each sent at its number, answered like the server: the newest 100 before the cursor.
describe("an open chat with older pages loaded", () => {
	const PAGE = 100
	const SCREEN = "screen-a"
	let server: ChatMessage[] = []
	let open: Chat = chat("long", undefined)

	function range(from: number, to: number): ChatMessage[] {
		return Array.from({ length: to - from + 1 }, (_, i) => message("long", `m${from + i}`, BigInt(from + i)))
	}

	function uuids(from: number, to: number): string[] {
		return range(from, to).map(m => m.inner.uuid)
	}

	function cachedUuids(): string[] {
		return (chatMessagesQueryGet({ uuid: "long" }) ?? []).map(m => m.inner.uuid)
	}

	// Oldest first.
	function shownUuids(): string[] {
		return composeMessageList({
			queryMessages: chatMessagesQueryGet({ uuid: "long" }) ?? [],
			fetchedMessages: useChatsStore.getState().olderMessages[SCREEN]?.messages ?? [],
			inflightMessages: [],
			failedMessages: []
		})
			.map(m => m.inner.uuid)
			.toReversed()
	}

	function receive(from: number, to: number): void {
		server = [...server, ...range(from, to)]

		chatMessagesQueryUpdate({
			params: { uuid: "long" },
			updater: prev => [...prev, ...range(from, to).map(withoutInflight)]
		})
	}

	function loadOlder() {
		return loadOlderMessages({ chat: open, instanceId: SCREEN, isMounted: () => true })
	}

	beforeEach(() => {
		server = range(1, 300)
		open = chat("long", server.at(-1))

		sdk.listMessagesBefore.mockImplementation(async (_chat: Chat, before: bigint) =>
			server.filter(m => m.sentTimestamp < before).slice(-PAGE)
		)

		queryClient.setQueryData(["useChatsQuery"], [open])
		seedMessages("long", range(201, 300))
	})

	it("keeps the messages the newest page pushed out above the older pages", async () => {
		await loadOlder()
		receive(301, 312)

		await chatMessagesQueryFetch({ uuid: "long", chat: open })

		expect(shownUuids()).toEqual(uuids(101, 312))
		// The older pages stay in the store.
		expect(cachedUuids()).toHaveLength(112)
	})

	it("keeps them when they arrived while disconnected", async () => {
		await loadOlder()
		server = range(1, 312)

		await chatMessagesQueryFetch({ uuid: "long", chat: open })

		expect(shownUuids()).toEqual(uuids(101, 312))
	})

	it("keeps an own committed message, not an optimistic copy", async () => {
		const own = { ...(range(205, 205)[0] as ChatMessage), inflightId: "sent" }
		const optimistic = { ...message("long", "local", 206n), inflightId: "local" }

		await loadOlder()

		chatMessagesQueryUpdate({
			params: { uuid: "long" },
			updater: prev => [...prev.map(m => (m.inner.uuid === "m205" ? own : m)), optimistic]
		})
		receive(301, 312)

		await chatMessagesQueryFetch({ uuid: "long", chat: open })

		expect(cachedUuids()).toContain("m205")
		expect(cachedUuids()).not.toContain("local")
	})

	it("replaces the list while no older page is loaded", async () => {
		receive(301, 312)

		await chatMessagesQueryFetch({ uuid: "long", chat: open })

		expect(cachedUuids()).toEqual(uuids(213, 312))
	})

	it("keeps the older pages when deletions make the newest page reach into them", async () => {
		await loadOlder()

		server = server.filter(m => m.sentTimestamp <= 250n || m.sentTimestamp > 260n)

		chatMessagesQueryUpdate({
			params: { uuid: "long" },
			updater: prev => prev.filter(m => m.sentTimestamp <= 250n || m.sentTimestamp > 260n)
		})

		await chatMessagesQueryFetch({ uuid: "long", chat: open })

		expect(shownUuids()).toEqual([...uuids(101, 250), ...uuids(261, 300)])
	})

	it("drops older pages the newest page no longer reaches, and loads on from its end", async () => {
		await loadOlder()
		server = range(1, 450)

		await chatMessagesQueryFetch({ uuid: "long", chat: open })

		expect(shownUuids()).toEqual(uuids(351, 450))

		await loadOlder()

		expect(shownUuids()).toEqual(uuids(251, 450))
	})

	it("an older page asked for before the list moved is asked for again from the new end", async () => {
		const pending = deferred<ChatMessage[]>()

		sdk.listMessagesBefore.mockImplementationOnce(() => pending.promise)

		const load = loadOlder()

		await waitFor(() => expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1))

		server = range(1, 312)

		await chatMessagesQueryFetch({ uuid: "long", chat: open })

		pending.resolve(range(101, 200))

		await load

		expect(sdk.listMessagesBefore.mock.calls.map(call => call[1] as bigint).filter(before => before < 1000n)).toEqual([201n, 213n])
		expect(shownUuids()).toEqual(uuids(113, 312))
	})

	it("reports the message the history starts at, and drops a page landing after unmount", async () => {
		await loadOlderMessages({ chat: open, instanceId: SCREEN, isMounted: () => false })

		expect(useChatsStore.getState().olderMessages[SCREEN]).toBeUndefined()

		expect(await loadOlder()).toBeNull()
		expect(await loadOlder()).toBeNull()
		expect(await loadOlder()).toBe("m1")
	})

	it("changes made to a message while its older page is being read stay on the page", async () => {
		const pending = deferred<ChatMessage[]>()

		sdk.listMessagesBefore.mockImplementationOnce(() => pending.promise)

		const load = loadOlder()

		await waitFor(() => expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1))

		// No list holds them yet: a delete and a disabled embed come without their chat, an edit with it.
		chatMessagesQueryPatchReads("m150", "delete")
		chatMessagesQueryPatchReads("m151", m => ({ ...m, embedDisabled: true }))
		patchChatMessage({ chatUuid: "long", messageUuid: "m152", patch: m => ({ ...m, edited: true }) })
		receive(301, 301)
		pending.resolve(range(101, 200))

		await load

		const older = useChatsStore.getState().olderMessages[SCREEN]?.messages ?? []

		expect(shownUuids()).toEqual([...uuids(101, 149), ...uuids(151, 301)])
		expect(older.filter(m => m.embedDisabled).map(m => m.inner.uuid)).toEqual(["m151"])
		expect(older.filter(m => m.edited).map(m => m.inner.uuid)).toEqual(["m152"])
		expect(older).toHaveLength(99)
	})

	it("an older page whose only message is deleted while it is read is not the start of the history", async () => {
		const pending = deferred<ChatMessage[]>()

		sdk.listMessagesBefore.mockImplementationOnce(() => pending.promise)

		const load = loadOlder()

		await waitFor(() => expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1))

		chatMessagesQueryPatchReads("m200", "delete")
		pending.resolve(range(200, 200))

		expect(await load).toBeNull()
		expect(shownUuids()).toEqual(uuids(201, 300))
	})

	it("an optimistic copy is never the end to load from", async () => {
		seedMessages("long", [])
		chatMessagesQueryUpdate({
			params: { uuid: "long" },
			updater: [{ ...message("long", "local", 5n), inflightId: "local" }]
		})

		expect(await loadOlder()).toBeNull()
		expect(sdk.listMessagesBefore).not.toHaveBeenCalled()
	})
})

describe("changes made while a chat is being read", () => {
	const kept = message("c0", "kept", 10n)
	const edited = message("c0", "edited", 11n)
	const deleted = message("c0", "deleted", 12n)
	const arrived = message("c0", "arrived", 13n)

	function change(): void {
		const updaters: ((prev: ChatMessageWithInflightId[]) => ChatMessageWithInflightId[])[] = [
			prev => (prev.some(m => m.inner.uuid === arrived.inner.uuid) ? prev : [...prev, withoutInflight(arrived)]),
			prev => applyChatMessagePatch(prev, "edited", m => ({ ...m, edited: true, inner: { ...m.inner, message: "new text" } })),
			prev => applyChatMessagePatch(prev, "deleted", "delete")
		]

		for (const updater of updaters) {
			chatMessagesQueryUpdate({ params: { uuid: "c0" }, updater })
		}
	}

	function expectChanged(): void {
		const cached = chatMessagesQueryGet({ uuid: "c0" }) ?? []

		expect(cached.map(m => m.inner.uuid)).toEqual(["kept", "edited", "arrived"])
		expect(cached[1]?.inner.message).toBe("new text")
	}

	beforeEach(() => {
		seedMessages("c0", [kept, edited, deleted])
	})

	it.each([
		["does not hold them", [kept, edited, deleted]],
		["holds them", [kept, { ...edited, edited: true, inner: { ...edited.inner, message: "new text" } }, arrived]]
	])("stay when the page of a resync %s", async (_, page) => {
		const pending = deferred<ChatMessage[]>()

		sdk.listMessagesBefore.mockImplementation(() => pending.promise)

		const read = chatMessagesQueryFetch({ uuid: "c0", chat: listing[0] as Chat })

		await waitFor(() => expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1))

		change()
		pending.resolve(page)

		await read

		expectChanged()
	})

	it("stay when the open screen's own read lands", async () => {
		const pending = deferred<ChatMessage[]>()

		sdk.listMessagesBefore.mockImplementation(() => pending.promise)

		renderHook(() => useChatMessagesQuery({ uuid: "c0" }), { wrapper })

		await waitFor(() => expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(1))

		change()
		pending.resolve([kept, edited, deleted])

		await waitFor(() => expect(queryClient.getQueryState(["useChatMessagesQuery", { uuid: "c0" }])?.fetchStatus).toBe("idle"))

		expectChanged()
	})

	it("reach a message only the page holds, whatever chat is being read", async () => {
		const pending = deferred<ChatMessage[]>()

		sdk.listMessagesBefore.mockImplementation(() => pending.promise)

		const reads = [listing[0] as Chat, listing[1] as Chat].map(c => chatMessagesQueryFetch({ uuid: c.uuid, chat: c }))

		await waitFor(() => expect(sdk.listMessagesBefore).toHaveBeenCalledTimes(2))

		chatMessagesQueryPatchReads("gone", "delete")
		chatMessagesQueryPatchReads("shown", m => ({ ...m, embedDisabled: true }))
		pending.resolve([kept, message("c0", "gone", 14n), message("c0", "shown", 15n)])

		await Promise.all(reads)

		for (const uuid of ["c0", "c1"]) {
			const cached = chatMessagesQueryGet({ uuid }) ?? []

			expect(cached.map(m => m.inner.uuid)).toEqual(["kept", "shown"])
			expect(cached.map(m => m.embedDisabled)).toEqual([false, true])
		}
	})

	it("the newest message deleted while disconnected still drops out", async () => {
		sdk.listMessagesBefore.mockResolvedValue([kept, edited])

		await chatMessagesQueryFetch({ uuid: "c0", chat: listing[0] as Chat })

		expect(chatMessagesQueryGet({ uuid: "c0" })?.map(m => m.inner.uuid)).toEqual(["kept", "edited"])
	})
})
