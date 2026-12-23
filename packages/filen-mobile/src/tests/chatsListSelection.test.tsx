// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, Fragment, type ReactNode } from "react"
import type { ChatParticipant } from "@filen/sdk-rs"
import type { Chat } from "@/types"
import type { MenuButton } from "@/components/ui/menu"
import type { HeaderItem } from "@/components/ui/header"

type HeaderProps = { title: string; rightItems: HeaderItem[]; search: { onChangeText: (text: string) => void } }
type BulkParams = { items: Chat[]; op: (chat: Chat) => Promise<unknown>; clearSelection: () => void }

const mocks = vi.hoisted(() => ({
	query: {
		status: "success" as string,
		data: undefined as unknown,
		refetch: vi.fn(async () => {})
	},
	queryOptions: [] as unknown[],
	header: null as unknown,
	bulk: [] as unknown[],
	chatsLib: {
		markAsRead: vi.fn(async () => {}),
		mute: vi.fn(async () => {}),
		delete: vi.fn(async () => {}),
		leave: vi.fn(async () => {})
	}
}))

vi.mock("@filen/sdk-rs", () => ({ FilenSdkError: class {}, ChatTypingType: { Up: 0, Down: 1 } }))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("@/lib/alerts", async () => await import("@/tests/mocks/alerts"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("@/lib/auth", () => ({ useStringifiedClient: () => ({ userId: 1n }) }))
vi.mock("@/hooks/useClearSelectionOnFocusChange", () => ({ default: () => {} }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => {
	const blocked = { userIds: new Set(), emails: new Set() }

	return { default: () => blocked }
})
vi.mock("@/features/contacts/contactsSelect", () => ({ selectContacts: vi.fn() }))
vi.mock("@/lib/router", () => ({ router: { push: vi.fn() } }))
vi.mock("@/components/ui/fullScreenLoadingModal", () => ({ runWithLoading: vi.fn() }))
vi.mock("@/features/chats/chats", () => ({ default: mocks.chatsLib }))
vi.mock("@/features/chats/queries/useChats.query", () => ({
	default: (options?: unknown) => {
		mocks.queryOptions.push(options)

		return mocks.query
	}
}))
vi.mock("@/features/chats/queries/useChatMessages.query", () => ({ chatMessagesQueryGet: () => undefined }))
vi.mock("@/lib/bulkOps", () => ({
	runBulk: vi.fn(async (params: unknown) => {
		mocks.bulk.push(params)
	})
}))
vi.mock("@/components/lazyWrapper", () => ({ LazyWrapper: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/safeAreaView", () => ({ default: ({ children }: { children?: ReactNode }) => children }))
vi.mock("@/components/ui/header", () => ({
	default: (props: unknown) => {
		mocks.header = props

		return null
	}
}))
vi.mock("@/components/ui/button", () => ({
	default: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => createElement("button", { onClick: onPress }, children)
}))
vi.mock("@/components/ui/listEmpty", () => ({
	default: ({ title }: { title: string }) => createElement("div", null, title),
	NoResultsEmpty: () => createElement("div", null, "no_results"),
	LoadErrorEmpty: ({ title, onRetry }: { title: string; onRetry: () => void }) =>
		createElement("div", null, title, createElement("button", { onClick: onRetry }, "try_again"))
}))
vi.mock("@/features/chats/components/list/chat", () => ({
	default: ({ info }: { info: { item: Chat } }) => createElement("span", null, `[${info.item.uuid}]`)
}))
vi.mock("@/components/ui/virtualList", () => ({
	default: ({
		data,
		loading,
		emptyComponent,
		renderItem
	}: {
		data: Chat[]
		loading: boolean
		emptyComponent: () => ReactNode
		renderItem: (info: { item: Chat }) => ReactNode
	}) => {
		if (loading) {
			return "loading"
		}

		if (data.length === 0) {
			return emptyComponent()
		}

		return data.map(item => createElement(Fragment, { key: item.uuid }, renderItem({ item })))
	}
}))

import Chats from "@/features/chats/components"
import useChatsStore from "@/features/chats/store/useChats.store"
import { makeChat, makeChatMessage } from "@/tests/fixtures/chats"

const ME = 1n
const participants = [{ userId: ME, email: "me@x.io" }] as ChatParticipant[]

function row(uuid: string, overrides: Partial<Chat> = {}): Chat {
	return makeChat({ uuid, name: uuid, ownerId: ME, participants, lastFocus: 100n, ...overrides })
}

function header(): HeaderProps {
	return mocks.header as HeaderProps
}

function menuButton(id: string): MenuButton | undefined {
	return header()
		.rightItems.flatMap(item => (item.type === "ellipsisMenu" ? (item.buttons ?? []) : []))
		.find(button => button.id === id)
}

async function press(id: string): Promise<void> {
	const button = menuButton(id)

	if (!button) {
		throw new Error(`no ${id} button`)
	}

	await act(async () => {
		await button.onPress?.()
	})
}

function select(...chats: Chat[]): void {
	act(() => useChatsStore.getState().setSelectedChats(chats))
}

function search(query: string): void {
	act(() => header().search.onChangeText(query))
}

function selectedUuids(): string[] {
	return useChatsStore.getState().selectedChats.map(chat => chat.uuid)
}

function lastBulk(): BulkParams {
	return mocks.bulk[mocks.bulk.length - 1] as BulkParams
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.query.status = "success"
	mocks.query.data = [row("alpha"), row("beta"), row("test-1"), row("test-2")]
	mocks.queryOptions = []
	mocks.bulk = []
	useChatsStore.getState().clearSelectedChats()
})

afterEach(() => {
	cleanup()
})

describe("select all while searching", () => {
	it("selects only the chats the search shows, then offers to deselect them", async () => {
		const { container } = render(<Chats />)

		search("test")

		expect(container.textContent).not.toContain("[alpha]")

		await press("selectAll")

		expect(selectedUuids().sort()).toEqual(["test-1", "test-2"])
		expect(menuButton("selectAll")?.title).toBe("deselect_all")
	})

	it("keeps the selection when the search matches nothing", async () => {
		const chat = row("alpha")

		render(<Chats />)
		select(chat)
		search("zzz")

		await press("selectAll")

		expect(selectedUuids()).toEqual(["alpha"])
	})

	it("keeps chats selected that the search hides, with their live flags", () => {
		render(<Chats />)

		mocks.query.data = [row("alpha", { muted: true }), row("test-1")]
		select(row("alpha"))
		search("test")

		expect(selectedUuids()).toEqual(["alpha"])
		expect(menuButton("bulkMute")?.title).toBe("unmute_all")
	})
})

describe("selection against the live list", () => {
	it("drops a chat that left the list, also when the last refetch failed", () => {
		const { rerender } = render(<Chats />)

		select(row("alpha"), row("beta"))

		mocks.query.status = "error"
		mocks.query.data = [row("beta")]
		rerender(<Chats />)

		expect(selectedUuids()).toEqual(["beta"])
	})

	it("drops everything when the loaded list is empty, nothing while there is no list", () => {
		mocks.query.data = undefined

		const { rerender } = render(<Chats />)

		select(row("alpha"))

		expect(selectedUuids()).toEqual(["alpha"])

		mocks.query.data = []
		rerender(<Chats />)

		expect(selectedUuids()).toEqual([])
	})

	it("marks a chat as read that became unread after it was selected", async () => {
		const live = row("alpha", { lastMessage: makeChatMessage({ sentTimestamp: 200n, inner: { senderId: 2n } }) })

		mocks.query.data = [live]
		render(<Chats />)
		select(row("alpha"))

		await press("bulkMarkAsRead")

		expect(lastBulk().items).toEqual([live])
	})

	it.each(["bulkMute", "bulkDelete"])("%s runs on the live rows", async id => {
		const live = row("alpha", { muted: true })

		mocks.query.data = [live]
		render(<Chats />)
		select(row("alpha"))

		await press(id)

		expect(lastBulk().items).toEqual([live])
	})

	it.each([
		["bulkDelete", ME, mocks.chatsLib.delete],
		["bulkLeave", 2n, mocks.chatsLib.leave]
	])("%s takes each finished chat out of the selection and keeps a failed one", async (id, ownerId, op) => {
		const alpha = row("alpha", { ownerId, lastMessage: makeChatMessage() })
		const beta = row("beta", { ownerId, lastMessage: makeChatMessage() })

		mocks.query.data = [alpha, beta]
		render(<Chats />)
		select(alpha, beta)

		await press(id)

		await act(async () => {
			await lastBulk().op(alpha)
		})

		expect(selectedUuids()).toEqual(["beta"])

		op.mockRejectedValueOnce(new Error("failed"))

		await act(async () => {
			await expect(lastBulk().op(beta)).rejects.toThrow("failed")
		})

		expect(selectedUuids()).toEqual(["beta"])
	})
})

describe("chat list states", () => {
	it("mounts exactly one fetching observer", () => {
		render(<Chats />)

		expect(mocks.queryOptions.filter(options => (options as { enabled?: boolean } | undefined)?.enabled !== false)).toHaveLength(1)
	})

	it("shows the load error instead of 'no chats' or 'no results', and retries", () => {
		mocks.query.status = "error"
		mocks.query.data = undefined

		const { container, getByText } = render(<Chats />)

		expect(container.textContent).toContain("could_not_load_chats")

		search("test")

		expect(container.textContent).toContain("could_not_load_chats")

		fireEvent.click(getByText("try_again"))

		expect(mocks.query.refetch).toHaveBeenCalledTimes(1)
	})

	it("keeps 'no chats' for a cached empty list whose refetch failed", () => {
		mocks.query.status = "error"
		mocks.query.data = []

		const { container } = render(<Chats />)

		expect(container.textContent).toContain("no_chats")
	})
})
