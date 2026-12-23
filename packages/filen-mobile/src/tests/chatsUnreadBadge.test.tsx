// @vitest-environment happy-dom

// The Chats tab's unread count against a real QueryClient: the resync commits the list first and each chat's
// message page after it.

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

const h = vi.hoisted(() => ({
	sdk: {
		listChats: vi.fn(),
		listMessagesBefore: vi.fn()
	},
	client: { userId: 1n, email: "me@test" },
	blocked: { userIds: new Set<bigint>(), emails: new Set<string>() }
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
vi.mock("@/features/chats/chatsInflight", () => ({ purgeChatInflightState: vi.fn() }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ default: () => h.blocked }))
vi.mock("@filen/sdk-rs", () => ({
	ChatTypingType: { Up: 0, Down: 1 },
	AnyNormalDir: { Dir: class {}, Root: class {} },
	DirMeta_Tags: { Decoded: "Decoded" }
}))

vi.mock("@/lib/auth", () => ({
	default: {
		getSdkClients: async () => ({ authedSdkClient: h.sdk })
	},
	useStringifiedClient: () => h.client
}))

vi.mock("@/queries/client", async () => await (await import("@/tests/mocks/queryClient")).createQueryClientMock())

import { renderHook, waitFor, cleanup, act } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { createElement, type ReactNode } from "react"
import queryClient from "@/queries/client"
import chats from "@/features/chats/chats"
import useChatsUnreadCount from "@/features/chats/hooks/useChatsUnreadCount"
import { chatMessagesQueryUpdate } from "@/features/chats/queries/useChatMessages.query"
import { withoutInflight } from "@/features/chats/chatsWrap"
import { compileWithReactCompiler, compilerFailures } from "@/tests/compileWithReactCompiler"
import type { Chat, ChatMessage } from "@/types"
import { makeChat, makeChatMessage } from "@/tests/fixtures/chats"

function wrapper({ children }: { children: ReactNode }) {
	return createElement(QueryClientProvider, { client: queryClient }, children)
}

function message(chatUuid: string, uuid: string, sentTimestamp: bigint): ChatMessage {
	return makeChatMessage({
		chat: chatUuid,
		sentTimestamp,
		inner: { uuid, senderId: 2n, senderEmail: "peer@test", senderAvatar: undefined, message: uuid }
	})
}

function chat(uuid: string, lastMessage: ChatMessage): Chat {
	return makeChat({ uuid, lastMessage, lastFocus: 100n, key: "key", name: undefined })
}

function seed(chatUuid: string, messages: ChatMessage[]): void {
	chatMessagesQueryUpdate({ params: { uuid: chatUuid }, updater: messages.map(withoutInflight) })
}

// Past the resync and the notifications it schedules.
async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 60))
	})
}

const read = message("c1", "read", 50n)
const unread = message("c1", "unread", 300n)
let pages: Record<string, ChatMessage[]> = {}

beforeEach(() => {
	queryClient.clear()
	pages = { c1: [read] }
	h.sdk.listChats.mockReset().mockResolvedValue([chat("c1", read)])
	h.sdk.listMessagesBefore.mockReset().mockImplementation(async (c: Chat) => {
		await new Promise(resolve => setTimeout(resolve, 10))

		return pages[c.uuid]
	})
})

afterEach(() => {
	cleanup()
})

describe("useChatsUnreadCount against the message caches", () => {
	it("counts a message that arrived while the app was in the background once its page lands", async () => {
		queryClient.setQueryData(["useChatsQuery"], [chat("c1", read)])
		seed("c1", [read])

		const { result } = renderHook(() => useChatsUnreadCount(), { wrapper })

		await settle()

		expect(result.current).toBe(0)

		pages = { c1: [read, unread] }
		h.sdk.listChats.mockResolvedValue([chat("c1", unread)])

		await act(async () => {
			await chats.refetchChatsAndMessages()
		})

		await waitFor(() => expect(result.current).toBe(1))
	})

	it("counts the first pages of an empty cache", async () => {
		pages = { c1: [read, unread] }
		h.sdk.listChats.mockResolvedValue([chat("c1", unread)])

		const { result } = renderHook(() => useChatsUnreadCount(), { wrapper })

		await waitFor(() => expect(result.current).toBe(1))
	})

	it("a burst of pages renders once", async () => {
		const chatUuids = Array.from({ length: 20 }, (_, i) => `b${i}`)

		h.sdk.listChats.mockResolvedValue(chatUuids.map(uuid => chat(uuid, message(uuid, `${uuid}-last`, 300n))))
		queryClient.setQueryData(["useChatsQuery"], await h.sdk.listChats())

		for (const uuid of chatUuids) {
			seed(uuid, [message(uuid, `${uuid}-last`, 300n)])
		}

		let renders = 0
		const { result } = renderHook(
			() => {
				renders++

				return useChatsUnreadCount()
			},
			{ wrapper }
		)

		await settle()

		expect(result.current).toBe(20)

		renders = 0

		await act(async () => {
			for (const uuid of chatUuids) {
				seed(uuid, [message(uuid, `${uuid}-a`, 200n), message(uuid, `${uuid}-last`, 300n)])
			}

			await new Promise(resolve => setTimeout(resolve, 20))
		})

		expect(result.current).toBe(40)
		expect(renders).toBe(1)
	})

	it("a changed focus time recounts a chat whose messages stayed the same", async () => {
		pages = { c1: [read, unread] }
		h.sdk.listChats.mockResolvedValue([chat("c1", unread)])

		const { result } = renderHook(() => useChatsUnreadCount(), { wrapper })

		await waitFor(() => expect(result.current).toBe(1))

		act(() => {
			queryClient.setQueryData(["useChatsQuery"], [{ ...chat("c1", unread), lastFocus: 400n }])
		})

		await waitFor(() => expect(result.current).toBe(0))
	})
})

// The compiled hook keeps the count of a render whose inputs are unchanged.
it("the React Compiler keys the count on the message version", () => {
	const { events, code } = compileWithReactCompiler("features/chats/hooks/useChatsUnreadCount.ts")

	expect(compilerFailures(events)).toEqual([])
	expect(code).toMatch(/\$\[\d+\]\s*!==\s*messagesVersion/)
})
