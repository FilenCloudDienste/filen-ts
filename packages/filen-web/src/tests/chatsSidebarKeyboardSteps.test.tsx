// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, type RenderResult } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import { QueryClient } from "@tanstack/react-query"
import type { Chat } from "@filen/sdk-rs"
import { EMPTY_BLOCKED_USERS } from "@filen/shared"

// The keys that open the next or previous conversation: the selection a click left on the old one follows, and the
// opened row is scrolled into view.

const h = vi.hoisted(() => ({ path: "/chats", navigate: vi.fn(), useChats: vi.fn(), setMuted: vi.fn() }))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: {} }))
vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))
vi.mock("@tanstack/react-router", () => ({
	Link: ({ to: _to, params, children, ...rest }: { to: string; params?: Record<string, string>; children?: ReactNode }) =>
		createElement("a", { ...rest, href: "#", "data-uuid": params?.["uuid"] }, children),
	useNavigate: () => h.navigate,
	useRouter: () => ({ state: { location: { pathname: h.path } } }),
	useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) =>
		select({ location: { pathname: h.path } })
}))
vi.mock("@/features/chats/queries/chats", () => ({ useChats: h.useChats }))
vi.mock("@/features/chats/hooks/useChatUnreadCount", () => ({ useChatUnreadCount: () => 0 }))
vi.mock("@/features/chats/lib/directActions", () => ({
	runSetChatMuted: h.setMuted,
	runSetChatsMuted: vi.fn(),
	runMarkChatRead: vi.fn(),
	runMarkChatsRead: vi.fn()
}))
vi.mock("@/queries/account", () => ({ useAccountQuery: () => ({ data: { id: 1n } }) }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ useBlockedUsers: () => EMPTY_BLOCKED_USERS }))
vi.mock("@/features/shell/components/sidebarPanel", () => ({
	ResizableSidebarPanel: ({ children }: { children?: ReactNode }) => createElement("div", null, children)
}))

import "@/lib/i18n"
import { ChatsSidebar } from "@/features/chats/components/chatsSidebar"
import { useChatsSelectionStore } from "@/features/chats/store/useChatsSelectionStore"
import { registerAllActions } from "@/lib/keymap/actions"
import { runLiveAction } from "@/lib/keymap/liveActions"
import { mockChat, mockChatParticipant } from "@/tests/fixtures/sdk"
import { testUuid } from "@/tests/support/uuid"

registerAllActions()

const VIEWPORT_HEIGHT = 300
const ROW_HEIGHT = 48

// None has a message, so the list orders them by uuid, descending: this order.
const chats: Chat[] = Array.from({ length: 40 }, (_, i) =>
	mockChat({
		uuid: testUuid(`chat${String(99 - i)}`),
		name: `Chat ${String(i)}`,
		participants: [mockChatParticipant({ userId: 1n, email: "me@filen.io" }), mockChatParticipant({ userId: 5n, email: "o@filen.io" })]
	})
)

function uuidAt(index: number): string {
	const chat = chats[index]

	if (chat === undefined) {
		throw new Error("no such chat")
	}

	return chat.uuid
}

let view: RenderResult
let scrollTo: ReturnType<typeof vi.fn<(options: ScrollToOptions) => void>>

function routeTo(path: string): void {
	h.path = path
	view.rerender(createElement(ChatsSidebar))
}

function open(index: number): void {
	routeTo(`/chats/${uuidAt(index)}`)
}

function row(index: number): HTMLElement | null {
	return document.querySelector<HTMLElement>(`a[data-uuid="${uuidAt(index)}"]`)
}

function click(index: number, init: MouseEventInit = {}): void {
	const link = row(index)

	if (link === null) {
		throw new Error("row not rendered")
	}

	fireEvent.click(link, init)
}

// Runs the command as its key does and follows the navigation it asks for.
function step(id: "chats.nextChat" | "chats.previousChat"): void {
	h.navigate.mockClear()

	act(() => {
		runLiveAction(id, null)
	})

	const target = h.navigate.mock.calls[0]?.[0] as { params: { uuid: string } } | undefined

	if (target === undefined) {
		throw new Error("no conversation opened")
	}

	routeTo(`/chats/${target.params.uuid}`)
}

function selected(): (string | undefined)[] {
	return useChatsSelectionStore.getState().selectedChats.map(chat => chat.name)
}

function ringed(): (string | null)[] {
	return [...document.querySelectorAll('[role="option"][aria-selected="true"] a')].map(element => element.getAttribute("data-uuid"))
}

function scroller(): HTMLElement {
	const element = screen.getByRole("group", { name: "Conversations" }).parentElement

	if (element === null) {
		throw new Error("no scroll element")
	}

	return element
}

beforeEach(() => {
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(VIEWPORT_HEIGHT)
	vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(VIEWPORT_HEIGHT)
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300)
	vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(chats.length * ROW_HEIGHT + 32)
	// jsdom has no scrollTo.
	scrollTo = vi.fn()
	Object.defineProperty(HTMLElement.prototype, "scrollTo", {
		configurable: true,
		value(this: HTMLElement, options: ScrollToOptions) {
			if (options.top !== this.scrollTop) {
				scrollTo(options)
				this.scrollTop = options.top ?? 0
				fireEvent.scroll(this)
			}
		}
	})
	h.path = "/chats"
	h.useChats.mockReturnValue({ data: chats, isPending: false, isError: false, error: null, refetch: vi.fn() })
	view = render(createElement(ChatsSidebar))
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
	vi.clearAllMocks()
	Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
})

describe("ChatsSidebar — the click selection follows the open conversation", () => {
	it("moves with a keyboard step, so the commands act on the conversation it opened", () => {
		click(0)
		open(0)
		step("chats.nextChat")

		expect(selected()).toEqual(["Chat 1"])
		expect(ringed()).toEqual([])

		act(() => {
			runLiveAction("chats.mute", null)
		})

		expect(h.setMuted).toHaveBeenCalledExactlyOnceWith(chats[1], true)

		// A Ctrl+click after the step adds to the open conversation, not to the one left behind.
		click(3, { ctrlKey: true, metaKey: true })

		expect(selected()).toEqual(["Chat 1", "Chat 3"])
	})

	it("moves with any other navigation, and clears when the opened conversation is not on screen", () => {
		click(0)
		open(0)
		open(2)

		expect(selected()).toEqual(["Chat 2"])

		routeTo(`/chats/${testUuid("unlisted")}`)

		expect(selected()).toEqual([])
	})

	it("keeps a plain click's own selection", () => {
		click(0)
		open(0)
		click(4)

		expect(selected()).toEqual(["Chat 4"])

		open(4)

		expect(selected()).toEqual(["Chat 4"])
	})

	it("keeps a selection of several, and a Ctrl+click on a conversation that is not open", () => {
		open(0)
		click(2, { ctrlKey: true, metaKey: true })
		step("chats.nextChat")

		expect(selected()).toEqual(["Chat 2"])
		expect(ringed()).toEqual([uuidAt(2)])

		click(3, { ctrlKey: true, metaKey: true })
		step("chats.nextChat")

		expect(selected()).toEqual(["Chat 2", "Chat 3"])
	})
})

describe("ChatsSidebar — a keyboard step reveals the row it opens", () => {
	it("scrolls only once the opened row is out of view, and again when stepping back to it", () => {
		open(0)
		step("chats.nextChat")

		// Fully in view already.
		expect(scrollTo).not.toHaveBeenCalled()

		for (let i = 0; i < 28; i++) {
			step("chats.nextChat")
		}

		expect(h.path).toBe(`/chats/${uuidAt(29)}`)
		// The section header takes 32px above the rows.
		expect(scroller().scrollTop).toBe(32 + 30 * ROW_HEIGHT - VIEWPORT_HEIGHT)
		expect(row(29)).not.toBeNull()

		act(() => {
			scroller().scrollTop = 0
			fireEvent.scroll(scroller())
		})

		expect(row(29)).toBeNull()

		open(28)
		step("chats.nextChat")

		expect(scroller().scrollTop).toBe(32 + 30 * ROW_HEIGHT - VIEWPORT_HEIGHT)
	})

	it("leaves the scroll position alone for any other navigation and for a changed list", () => {
		open(0)
		step("chats.nextChat")
		open(30)

		h.useChats.mockReturnValue({ data: chats.toReversed(), isPending: false, isError: false, error: null, refetch: vi.fn() })
		open(30)
		h.useChats.mockReturnValue({ data: chats.slice(5), isPending: false, isError: false, error: null, refetch: vi.fn() })
		open(30)

		expect(scrollTo).not.toHaveBeenCalled()
		expect(scroller().scrollTop).toBe(0)
	})
})
