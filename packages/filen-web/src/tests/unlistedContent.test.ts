import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryObserver, type QueryKey } from "@tanstack/react-query"
import type { Chat, Note } from "@filen/sdk-rs"

const { listNotes, listChats, getNoteContent } = vi.hoisted(() => ({
	getNoteContent: vi.fn<(note: Note) => Promise<string | undefined>>(),
	listNotes: vi.fn<() => Promise<Note[]>>(),
	listChats: vi.fn<() => Promise<Chat[]>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { listNotes, listChats, getNoteContent } }))

vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))

const { kvDelete } = vi.hoisted(() => ({ kvDelete: vi.fn<(key: string) => Promise<void>>(() => Promise.resolve()) }))

vi.mock("@/lib/storage/adapter", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/storage/adapter")>()),
	storage: () => Promise.resolve({ role: "leader", api: { kvDelete } })
}))

const index = vi.hoisted(() => ({ record: vi.fn(), remove: vi.fn<(uuids: string[]) => void>() }))

vi.mock("@/features/notes/lib/searchIndex", () => ({ noteSearchIndex: index }))

vi.mock("@/features/chats/lib/inflight", () => ({ purgeChatInflightState: () => Promise.resolve() }))

import { queryClient } from "@/queries/client"
import { PERSIST_PREFIX } from "@/queries/persist"
import { NOTES_QUERY_KEY, notesQueryGet, notesQueryRead, notesQueryRemove, notesQueryUpdate } from "@/features/notes/queries/notes"
import { currentNoteContent, noteContentQueryKey, noteContentQueryRead } from "@/features/notes/queries/noteContent"
import { socketAuthenticated, socketDropped } from "@/lib/sdk/socketSession"
import { useNotesInflightStore } from "@/features/notes/store/useNotesInflight"
import { CHATS_QUERY_KEY, chatsQueryFetch, chatsQueryGet } from "@/features/chats/queries/chats"
import { chatMessagesQueryKey } from "@/features/chats/queries/chatMessages"
import { useChatsInflightStore } from "@/features/chats/store/useChatsInflight"
import { setFocusedChat } from "@/features/chats/lib/focusedChat"
import { handleConversationDeleted } from "@/features/chats/lib/socketHandlers"
import { testUuid } from "@/tests/support/uuid"
import { mockNote } from "@/tests/fixtures/notes"
import { mockChatMessage, mockUndecryptableChat } from "@/tests/fixtures/sdk"

const KEPT = testUuid("kept")
const GONE = testUuid("gone")

const unmounts: (() => void)[] = []

function rowKey(queryKey: QueryKey): string {
	return `${PERSIST_PREFIX}-${JSON.stringify(queryKey)}`
}

async function deletedRows(): Promise<string[]> {
	await new Promise(resolve => setTimeout(resolve, 0))

	return kvDelete.mock.calls.map(([key]) => key)
}

function mount(queryKey: QueryKey, enabled: boolean): void {
	const observer = new QueryObserver(queryClient, {
		queryKey,
		queryFn: () => Promise.reject(new Error("unused")),
		enabled,
		staleTime: Infinity
	})

	unmounts.push(observer.subscribe(() => undefined))
}

function cached(queryKey: QueryKey): unknown {
	return queryClient.getQueryCache().find({ queryKey, exact: true })?.state.data
}

// Leaves the note's text in every place this tab keeps it, as opening the note under a live socket does.
async function readBody(uuid: Note["uuid"]): Promise<void> {
	getNoteContent.mockResolvedValueOnce("secret")
	await noteContentQueryRead(mockNote({ uuid }))
	expect(currentNoteContent(uuid)).toBe("secret")
	kvDelete.mockClear()
}

// The read's own copy of the text is only visible through the cache it confirms.
function readKept(uuid: string): boolean {
	queryClient.setQueryData(noteContentQueryKey(uuid), "secret")

	return currentNoteContent(uuid) !== undefined
}

function chat(uuid: string): Chat {
	return mockUndecryptableChat({ uuid: uuid as Chat["uuid"] })
}

const messages = [mockChatMessage({ message: "secret" })]

beforeEach(() => {
	vi.clearAllMocks()
	listNotes.mockReset()
	listChats.mockReset()
	queryClient.clear()
	socketDropped()
	useNotesInflightStore.setState({ inflightContent: {}, editingSessions: {}, outboxHydrated: true })
	useChatsInflightStore.setState({ inflightMessages: {} })
	setFocusedChat(null)
})

afterEach(() => {
	for (const unmount of unmounts.splice(0)) {
		unmount()
	}
})

describe("removing one item", () => {
	it("notesQueryRemove drops the note's content from memory and disk", async () => {
		queryClient.setQueryData(NOTES_QUERY_KEY, [mockNote({ uuid: GONE }), mockNote({ uuid: KEPT })])
		queryClient.setQueryData(noteContentQueryKey(GONE), "secret")
		queryClient.setQueryData(noteContentQueryKey(KEPT), "kept")

		notesQueryRemove(GONE)

		expect(notesQueryGet()?.map(n => n.uuid)).toEqual([KEPT])
		expect(queryClient.getQueryState(noteContentQueryKey(GONE))).toBeUndefined()
		expect(cached(noteContentQueryKey(KEPT))).toBe("kept")
		expect(await deletedRows()).toEqual([rowKey(noteContentQueryKey(GONE))])
	})

	it("notesQueryRemove drops the indexed text and the last read's copy too", async () => {
		socketAuthenticated()
		await readBody(GONE)

		notesQueryRemove(GONE)

		expect(index.remove).toHaveBeenCalledExactlyOnceWith([GONE])
		expect(readKept(GONE)).toBe(false)
	})

	it("a conversation deleted elsewhere drops its messages from memory and disk", async () => {
		queryClient.setQueryData(CHATS_QUERY_KEY, [chat(GONE), chat(KEPT)])
		queryClient.setQueryData(chatMessagesQueryKey(GONE), messages)

		await handleConversationDeleted(GONE)

		expect(chatsQueryGet()?.map(c => c.uuid)).toEqual([KEPT])
		expect(queryClient.getQueryState(chatMessagesQueryKey(GONE))).toBeUndefined()
		expect(await deletedRows()).toEqual([rowKey(chatMessagesQueryKey(GONE))])
	})
})

describe("a list read that landed", () => {
	const lists = [
		{
			name: "notes",
			key: noteContentQueryKey,
			seed: "secret" as unknown,
			listKey: NOTES_QUERY_KEY as QueryKey,
			answer: (uuids: string[]) => listNotes.mockResolvedValueOnce(uuids.map(uuid => mockNote({ uuid: uuid as Note["uuid"] }))),
			read: () => notesQueryRead() as Promise<unknown>
		},
		{
			name: "chats",
			key: chatMessagesQueryKey,
			seed: messages as unknown,
			listKey: CHATS_QUERY_KEY as QueryKey,
			answer: (uuids: string[]) => listChats.mockResolvedValueOnce(uuids.map(chat)),
			read: () => chatsQueryFetch() as Promise<unknown>
		}
	]

	describe.each(lists)("$name", ({ key, seed, listKey, answer, read }) => {
		function seedBoth(updatedAt = 1): void {
			queryClient.setQueryData(key(GONE), seed, { updatedAt })
			queryClient.setQueryData(key(KEPT), seed, { updatedAt })
		}

		it("drops the text of what it no longer holds, and only that", async () => {
			seedBoth()
			queryClient.setQueryData(["drive", "content", { uuid: GONE }], "other")
			answer([KEPT])

			await read()

			expect(queryClient.getQueryState(key(GONE))).toBeUndefined()
			expect(cached(key(KEPT))).toEqual(seed)
			expect(cached(["drive", "content", { uuid: GONE }])).toBe("other")
			expect(await deletedRows()).toEqual([rowKey(key(GONE))])
		})

		it("drops nothing for an empty list, a failed read, or a patch", async () => {
			seedBoth()
			answer([])
			await read()
			expect(cached(key(GONE))).toEqual(seed)

			listNotes.mockRejectedValueOnce(new Error("offline"))
			listChats.mockRejectedValueOnce(new Error("offline"))
			await expect(read()).rejects.toThrow("offline")
			expect(cached(key(GONE))).toEqual(seed)

			queryClient.setQueryData(listKey, [{ uuid: KEPT }])
			expect(cached(key(GONE))).toEqual(seed)
			expect(await deletedRows()).toEqual([])
		})

		it("keeps text written since the read began", async () => {
			seedBoth(Date.now() + 60_000)
			answer([KEPT])

			await read()

			expect(cached(key(GONE))).toEqual(seed)
		})

		it("keeps the text on screen", async () => {
			seedBoth()
			mount(key(GONE), true)
			answer([KEPT])

			await read()

			expect(cached(key(GONE))).toEqual(seed)
		})
	})

	it("drops the indexed text and the last read's copy of a gone note, and only of that one", async () => {
		socketAuthenticated()
		await readBody(KEPT)
		await readBody(GONE)
		await new Promise(resolve => setTimeout(resolve, 5))
		listNotes.mockResolvedValueOnce([mockNote({ uuid: KEPT })])

		await notesQueryRead()

		expect(index.remove).toHaveBeenCalledExactlyOnceWith([GONE])
		expect(readKept(GONE)).toBe(false)
		expect(currentNoteContent(KEPT)).toBe("secret")

		listNotes.mockResolvedValueOnce([mockNote({ uuid: KEPT })])
		queryClient.removeQueries({ queryKey: noteContentQueryKey(GONE) })
		queryClient.removeQueries({ queryKey: NOTES_QUERY_KEY })
		socketAuthenticated()
		await notesQueryRead()

		expect(listNotes).toHaveBeenCalledTimes(2)
		expect(index.remove).toHaveBeenCalledTimes(1)
	})

	it("keeps a note being edited, one with a queued edit, and everything while the outbox is still loading", async () => {
		const answerKept = () => {
			listNotes.mockResolvedValueOnce([mockNote({ uuid: KEPT })])
			queryClient.setQueryData(noteContentQueryKey(GONE), "secret", { updatedAt: 1 })
		}

		// An editing session disables the query, whose observer stays.
		answerKept()
		mount(noteContentQueryKey(GONE), false)
		await notesQueryRead()
		expect(cached(noteContentQueryKey(GONE))).toBe("secret")

		unmounts.pop()?.()
		answerKept()
		useNotesInflightStore.setState({
			inflightContent: { [GONE]: [{ timestamp: 1, note: mockNote({ uuid: GONE }), content: "typed" }] }
		})
		await notesQueryRead()
		expect(cached(noteContentQueryKey(GONE))).toBe("secret")

		answerKept()
		useNotesInflightStore.setState({ inflightContent: {}, outboxHydrated: false })
		await notesQueryRead()
		expect(cached(noteContentQueryKey(GONE))).toBe("secret")

		answerKept()
		useNotesInflightStore.setState({ outboxHydrated: true })
		await notesQueryRead()
		expect(cached(noteContentQueryKey(GONE))).toBeUndefined()
	})

	it("keeps the open chat and one with a queued send, but not one only its list row's badge observes", async () => {
		const answerKept = () => {
			listChats.mockResolvedValueOnce([chat(KEPT)])
			queryClient.setQueryData(chatMessagesQueryKey(GONE), messages, { updatedAt: 1 })
		}

		answerKept()
		setFocusedChat(GONE)
		await chatsQueryFetch()
		expect(cached(chatMessagesQueryKey(GONE))).toEqual(messages)

		answerKept()
		setFocusedChat(null)
		useChatsInflightStore.setState({ inflightMessages: { [GONE]: { chat: chat(GONE), messages: [] } } })
		await chatsQueryFetch()
		expect(cached(chatMessagesQueryKey(GONE))).toEqual(messages)

		answerKept()
		useChatsInflightStore.setState({ inflightMessages: {} })
		mount(chatMessagesQueryKey(GONE), false)
		await chatsQueryFetch()
		expect(cached(chatMessagesQueryKey(GONE))).toBeUndefined()
	})

	it("ignores a read a patch cancelled", async () => {
		const read = Promise.withResolvers<Note[]>()
		listNotes.mockReturnValueOnce(read.promise)
		queryClient.setQueryData(NOTES_QUERY_KEY, [mockNote({ uuid: GONE })], { updatedAt: 1 })
		queryClient.setQueryData(noteContentQueryKey(GONE), "secret", { updatedAt: 1 })
		const reading = notesQueryRead()
		await vi.waitFor(() => {
			expect(listNotes).toHaveBeenCalledTimes(1)
		})

		notesQueryUpdate(prev => prev)
		read.resolve([mockNote({ uuid: KEPT })])
		await reading

		expect(cached(noteContentQueryKey(GONE))).toBe("secret")
	})
})
