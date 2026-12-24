// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { StrictMode, createElement, type ReactNode } from "react"
import type { Chat, ChatMessage } from "@filen/sdk-rs"

const { listChats, listMessagesBefore, editMessage, deleteMessage, disableMessageEmbed, persistQuery } = vi.hoisted(() => ({
	listChats: vi.fn<() => Promise<Chat[]>>(),
	listMessagesBefore: vi.fn<(chat: Chat, before: bigint) => Promise<ChatMessage[]>>(),
	editMessage: vi.fn<(chat: Chat, message: ChatMessage, text: string) => Promise<ChatMessage>>(),
	deleteMessage: vi.fn<(chat: Chat, message: ChatMessage) => Promise<Chat>>(),
	disableMessageEmbed: vi.fn<(message: ChatMessage) => Promise<ChatMessage>>(),
	persistQuery: vi.fn<(query: { state: { data: unknown } }) => Promise<void>>(() => Promise.resolve())
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { listChats, listMessagesBefore, editMessage, deleteMessage, disableMessageEmbed } }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/queries/persist", async importOriginal => ({
	...(await importOriginal<typeof import("@/queries/persist")>()),
	persister: { persistQuery }
}))
vi.mock("@/features/chats/lib/inflight", () => ({ purgeChatInflightState: () => Promise.resolve() }))

import { queryClient } from "@/queries/client"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { CHATS_QUERY_KEY } from "@/features/chats/queries/chats"
import {
	CHAT_MESSAGES_CAP,
	chatMessagesQueryGet,
	chatMessagesQueryKey,
	chatMessagesQueryUpdate,
	loadOlderChatMessages,
	refreshNewestChatMessages,
	useChatMessages
} from "@/features/chats/queries/chatMessages"
import * as messageActions from "@/features/chats/lib/messageActions"
import { handleChatEvent, handleConversationDeleted, resetSocketReconnectState } from "@/features/chats/lib/socketHandlers"
import { socketAuthenticated } from "@/lib/sdk/socketSession"
import { testUuid } from "@/tests/support/uuid"
import { mockChat, mockChatMessage } from "@/tests/fixtures/sdk"

const PAGE = 100

// What the server holds, oldest first; message `n` was sent at `n`.
let server: ChatMessage[] = []
let chat: Chat
let chats = 0

function message(n: number, overrides: Partial<ChatMessage> = {}): ChatMessage {
	return mockChatMessage({
		uuid: testUuid(`m${String(n)}`),
		chat: chat.uuid,
		message: String(n),
		sentTimestamp: BigInt(n),
		...overrides
	})
}

function run(from: number, to: number): ChatMessage[] {
	return Array.from({ length: to - from + 1 }, (_, i) => message(from + i))
}

function serve(before: bigint): ChatMessage[] {
	return server.filter(m => m.sentTimestamp < before).slice(0 - PAGE)
}

// The slice as [oldest, newest, length], once checked to have no hole against the server.
function slice(): [bigint | undefined, bigint | undefined, number] {
	const messages = chatMessagesQueryGet(chat.uuid) ?? []
	const oldest = messages[0]?.sentTimestamp ?? 0n

	expect(messages.map(m => m.uuid)).toEqual(server.filter(m => m.sentTimestamp >= oldest).map(m => m.uuid))

	return [messages[0]?.sentTimestamp, messages.at(-1)?.sentTimestamp, messages.length]
}

function restore(messages: ChatMessage[]): void {
	queryClient.setQueryData(chatMessagesQueryKey(chat.uuid), messages, { updatedAt: 1_000 })
}

async function settle(): Promise<void> {
	await act(async () => {
		for (let i = 0; i < 10; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}
	})
}

async function openThread() {
	const thread = renderHook<ReturnType<typeof useChatMessages>, { uuid: string }>(({ uuid }) => useChatMessages(uuid), {
		wrapper: queryClientWrapper(queryClient),
		initialProps: { uuid: chat.uuid }
	})

	await settle()

	return thread
}

async function pageOlder(): Promise<ChatMessage[]> {
	const oldest = chatMessagesQueryGet(chat.uuid)?.[0]
	let page: ChatMessage[] = []

	await act(async () => {
		page = await loadOlderChatMessages(chat, oldest?.sentTimestamp ?? 0n)
	})

	return page
}

// The next older page, held open until released.
function holdPage(): () => void {
	const gate = Promise.withResolvers<undefined>()

	listMessagesBefore.mockImplementationOnce(async (_chat, before) => {
		const page = serve(before)

		await gate.promise

		return page
	})

	return () => {
		gate.resolve(undefined)
	}
}

function scrollThread(scrollTop: number): void {
	const scroller = document.createElement("div")

	scroller.setAttribute("data-chat-thread", "")
	Object.defineProperty(scroller, "scrollTop", { value: scrollTop })
	document.body.replaceChildren(scroller)
}

beforeEach(() => {
	vi.clearAllMocks()
	queryClient.clear()
	document.body.replaceChildren()
	resetSocketReconnectState()
	socketAuthenticated()
	// A chat of its own per test: which threads were read is kept for the page load.
	chat = mockChat({ uuid: testUuid(`c${String(chats++)}`), lastFocus: 1_000_000n })
	server = run(1, 1_000)
	queryClient.setQueryData(CHATS_QUERY_KEY, [chat])
	listChats.mockImplementation(() => Promise.resolve([chat]))
	listMessagesBefore.mockImplementation((_chat, before) => Promise.resolve(serve(before)))
})

describe("message changes during an older page's read", () => {
	const target = (): ChatMessage => message(850)

	async function during(change: () => unknown): Promise<ChatMessage | undefined> {
		restore(run(901, 1_000))

		const release = holdPage()
		const loading = loadOlderChatMessages(chat, 901n)

		await act(async () => {
			await change()
		})
		release()

		const page = await loading
		const cached = chatMessagesQueryGet(chat.uuid)?.find(m => m.uuid === target().uuid)

		expect(chatMessagesQueryGet(chat.uuid)?.[0]?.sentTimestamp).toBe(801n)
		expect(page.find(m => m.uuid === target().uuid)).toEqual(cached)

		return cached
	}

	it("a socket edit reaches it", async () => {
		const cached = await during(() => {
			handleChatEvent({
				inner: {
					type: "messageEdited",
					chat: chat.uuid,
					uuid: target().uuid,
					newContent: { Decrypted: "after" },
					editedTimestamp: 9n
				},
				chatMessageId: 1n
			})
		})

		expect(cached).toMatchObject({ message: "after", edited: true, editedTimestamp: 9n })
	})

	it("a socket delete reaches it", async () => {
		expect(
			await during(() => {
				handleChatEvent({ inner: { type: "messageDelete", uuid: target().uuid }, chatMessageId: 1n })
			})
		).toBeUndefined()
	})

	it("a socket embed change reaches it", async () => {
		expect(
			await during(() => {
				handleChatEvent({ inner: { type: "messageEmbedDisabled", uuid: target().uuid }, chatMessageId: 1n })
			})
		).toMatchObject({ embedDisabled: true })
	})

	it("this client's own edit, embed change and delete reach it", async () => {
		editMessage.mockResolvedValueOnce({ ...target(), message: "mine", edited: true })
		expect(await during(() => messageActions.editMessage(chat, target(), "mine"))).toMatchObject({ message: "mine", edited: true })

		disableMessageEmbed.mockResolvedValueOnce({ ...target(), embedDisabled: true })
		expect(await during(() => messageActions.disableMessageEmbed(target()))).toMatchObject({ embedDisabled: true })

		deleteMessage.mockResolvedValueOnce(chat)
		expect(await during(() => messageActions.deleteMessage(chat, target()))).toBeUndefined()
	})

	it("reads past a page they emptied: an empty page means the end of history", async () => {
		server = run(1, 3)
		restore([message(3)])
		listMessagesBefore.mockImplementationOnce(() => {
			handleChatEvent({ inner: { type: "messageDelete", uuid: message(2).uuid }, chatMessageId: 1n })

			return Promise.resolve([message(2)])
		})

		expect(await loadOlderChatMessages(chat, 3n)).toEqual([message(1)])
		expect(chatMessagesQueryGet(chat.uuid)).toEqual([message(1), message(3)])
	})

	it("a delete during the resync's newest page read is not undone by it", async () => {
		restore(run(901, 1_000))

		const release = holdPage()
		const resync = refreshNewestChatMessages(chat)

		handleChatEvent({ inner: { type: "messageDelete", uuid: message(950).uuid }, chatMessageId: 1n })
		release()
		await resync

		expect(chatMessagesQueryGet(chat.uuid)?.some(m => m.uuid === message(950).uuid)).toBe(false)
	})
})

describe("the thread's slice", () => {
	it("the first read of a page load drops the restored older part, whichever read is first", async () => {
		const deleted = message(850, { message: "deleted while the app was closed" })

		server = server.filter(m => m.uuid !== deleted.uuid)
		restore([...run(701, 849), deleted, ...run(851, 1_000)])
		await openThread()

		expect(slice()).toEqual([901n, 1_000n, PAGE])

		chat = mockChat({ uuid: testUuid("bulk"), lastFocus: 1_000_000n })
		server = server.map(m => ({ ...m, chat: chat.uuid }))
		queryClient.setQueryData(CHATS_QUERY_KEY, [chat])
		restore([...run(601, 849), deleted, ...run(851, 1_000)])
		await refreshNewestChatMessages(chat)

		expect(slice()).toEqual([901n, 1_000n, PAGE])
		// The row on disk was over the cap, and this read persists nothing by itself.
		expect(persistQuery).toHaveBeenCalledTimes(1)
	})

	it("keeps the restored older part for a reader scrolled into it, until the next mount after they leave", async () => {
		restore(run(701, 1_000))
		scrollThread(-500)

		const thread = await openThread()

		expect(slice()).toEqual([701n, 1_000n, 300])

		thread.unmount()
		document.body.replaceChildren()
		await settle()
		await openThread()

		expect(slice()).toEqual([901n, 1_000n, PAGE])
	})

	it.each(["mount", "resync"])("keeps the restored unread messages past the newest page until they are read (%s)", async reader => {
		async function read(): Promise<void> {
			queryClient.setQueryData(CHATS_QUERY_KEY, [chat])

			if (reader === "resync") {
				await refreshNewestChatMessages(chat)

				return
			}

			const thread = await openThread()

			thread.unmount()
			await settle()
		}

		chat = { ...chat, lastFocus: 750n }
		restore(run(701, 1_000))
		await read()
		expect(slice()).toEqual([751n, 1_000n, 250])

		// Never compared with the server, so they go like the rest of the restored part once read.
		chat = { ...chat, lastFocus: 1_000n }
		await read()
		expect(slice()).toEqual([901n, 1_000n, PAGE])
	})

	it("a reader at the newest message keeps none of it", async () => {
		restore(run(701, 1_000))
		scrollThread(0)
		await openThread()

		expect(slice()).toEqual([901n, 1_000n, PAGE])
	})

	it("keeps every page an open thread scrolled in, and trims to the cap when it is left", async () => {
		const thread = await openThread()

		for (let i = 0; i < 4; i++) {
			await pageOlder()
		}

		await act(() => refreshNewestChatMessages(chat))
		expect(slice()).toEqual([501n, 1_000n, 500])

		const readAt = queryClient.getQueryState(chatMessagesQueryKey(chat.uuid))?.dataUpdatedAt

		thread.unmount()
		await settle()

		expect(slice()).toEqual([701n, 1_000n, CHAT_MESSAGES_CAP])
		expect(queryClient.getQueryState(chatMessagesQueryKey(chat.uuid))?.dataUpdatedAt).toBe(readAt)
		expect(persistQuery).toHaveBeenCalledTimes(1)
		expect(persistQuery.mock.calls[0]?.[0].state.data).toHaveLength(CHAT_MESSAGES_CAP)
	})

	it("is trimmed when the thread moves to another chat, but not for a passive observer leaving", async () => {
		const other = mockChat({ uuid: testUuid("other") })
		const thread = await openThread()
		const badge = renderHook(() => useChatMessages(chat.uuid, { enabled: false }), { wrapper: queryClientWrapper(queryClient) })

		for (let i = 0; i < 4; i++) {
			await pageOlder()
		}

		badge.unmount()
		await settle()
		expect(slice()[2]).toBe(500)

		thread.rerender({ uuid: other.uuid })
		await settle()
		expect(slice()[2]).toBe(CHAT_MESSAGES_CAP)
	})

	it("survives StrictMode's second subscription", async () => {
		await openThread()

		for (let i = 0; i < 4; i++) {
			await pageOlder()
		}

		renderHook(() => useChatMessages(chat.uuid), {
			wrapper: ({ children }: { children: ReactNode }) =>
				createElement(StrictMode, null, queryClientWrapper(queryClient)({ children }))
		})
		await settle()

		expect(slice()[2]).toBe(500)
	})

	it("never trims a message newer than lastFocus", async () => {
		chat = { ...chat, lastFocus: 600n }
		queryClient.setQueryData(CHATS_QUERY_KEY, [chat])

		const thread = await openThread()

		for (let i = 0; i < 5; i++) {
			await pageOlder()
		}

		thread.unmount()
		await settle()

		expect(slice()).toEqual([601n, 1_000n, 400])
	})

	it("trims a muted chat whatever its lastFocus, and reopens it without a read", async () => {
		chat = { ...chat, muted: true, lastFocus: 600n }
		queryClient.setQueryData(CHATS_QUERY_KEY, [chat])
		restore(run(601, 1_000))

		const thread = await openThread()

		expect(slice()).toEqual([901n, 1_000n, PAGE])

		for (let i = 0; i < 4; i++) {
			await pageOlder()
		}

		thread.unmount()
		await settle()

		expect(slice()).toEqual([701n, 1_000n, CHAT_MESSAGES_CAP])

		listMessagesBefore.mockClear()
		await openThread()

		expect(listMessagesBefore).not.toHaveBeenCalled()
	})

	it("is not written back when the open chat is deleted", async () => {
		const thread = await openThread()

		for (let i = 0; i < 4; i++) {
			await pageOlder()
		}

		const release = holdPage()
		const loading = pageOlder()

		// The route drops the thread with the chat's row.
		await act(async () => {
			await handleConversationDeleted(chat.uuid)
			thread.rerender({ uuid: "" })
		})
		release()

		expect(await loading).toEqual([])
		expect(chatMessagesQueryGet(chat.uuid)).toBeUndefined()
		expect(persistQuery).not.toHaveBeenCalled()
	})
})

describe("the row's preview after this client's own delete", () => {
	it("comes from the synced thread, not from a snapshot taken before an earlier delete", async () => {
		await openThread()

		const snapshot = { ...chat, lastMessage: message(1_000) }

		queryClient.setQueryData(CHATS_QUERY_KEY, [snapshot])
		// Listed before the second delete.
		deleteMessage.mockResolvedValueOnce({ ...chat, lastMessage: message(999) }).mockResolvedValueOnce(snapshot)

		await act(async () => {
			await messageActions.deleteMessage(snapshot, message(1_000))
			await messageActions.deleteMessage(snapshot, message(999))
		})

		expect(queryClient.getQueryData<Chat[]>(CHATS_QUERY_KEY)?.[0]?.lastMessage).toEqual(message(998))
		expect(listChats).not.toHaveBeenCalled()
	})
})

describe("an older page whose cursor is no longer the slice's end", () => {
	it("is read again from the new end while the thread is open", async () => {
		await openThread()

		const release = holdPage()
		const loading = pageOlder()

		// More than a page arrived meanwhile: the newest page no longer reaches the cached messages.
		server = run(1, 1_200)
		await act(() => refreshNewestChatMessages(chat))
		expect(slice()).toEqual([1_101n, 1_200n, PAGE])
		release()

		expect(await loading).toEqual(run(1_001, 1_100))
		expect(slice()).toEqual([1_001n, 1_200n, 200])
	})

	it("is dropped once the thread was left", async () => {
		const thread = await openThread()
		const release = holdPage()
		const loading = pageOlder()

		thread.unmount()
		await settle()
		release()

		expect(await loading).toEqual([])
		expect(slice()).toEqual([901n, 1_000n, PAGE])
	})

	it("does not take an unsent copy with an old client time for the slice's end", async () => {
		await openThread()
		act(() => {
			chatMessagesQueryUpdate(chat.uuid, prev => [...prev, { ...message(1, { uuid: testUuid("inflight") }), inflightId: "inflight" }])
		})

		// The newest page then replaces the older part, so only the copy still reaches back to the cursor.
		const release = holdPage()
		const loading = loadOlderChatMessages(chat, 901n)

		server = run(1, 1_200)
		act(() => {
			chatMessagesQueryUpdate(chat.uuid, prev => [...run(1_101, 1_200), ...prev.slice(-1)])
		})
		release()

		expect(await loading).toEqual(run(1_001, 1_100))
		expect(chatMessagesQueryGet(chat.uuid)).toHaveLength(2 * PAGE + 1)
	})
})
