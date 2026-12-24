// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { createElement, type ComponentType } from "react"
import { EMPTY_BLOCKED_USERS } from "@filen/shared"

// The chat pane without a conversation: while the queries that decide it have no data and wait for a connection it
// says so, as the conversation list beside it does.

const h = vi.hoisted(() => ({ useChats: vi.fn(), useAccountQuery: vi.fn(), useContactsQuery: vi.fn() }))

vi.mock("@tanstack/react-router", () => ({
	createFileRoute: () => (options: object) => ({ options, useParams: () => ({ uuid: "stored" }) }),
	useNavigate: () => vi.fn()
}))
vi.mock("@/features/chats/queries/chats", () => ({ useChats: h.useChats }))
vi.mock("@/queries/account", () => ({ useAccountQuery: h.useAccountQuery }))
vi.mock("@/features/contacts/queries/contacts", () => ({ useContactsQuery: h.useContactsQuery }))
vi.mock("@/features/contacts/hooks/useBlockedUsers", () => ({ useBlockedUsers: () => EMPTY_BLOCKED_USERS }))
vi.mock("@/features/chats/components/thread/messageThread", () => ({ MessageThread: () => null }))
vi.mock("@/features/shell/lib/lastOpened", () => ({
	readLastOpened: vi.fn(),
	rememberLastOpened: vi.fn(),
	useLastOpened: () => "stored"
}))

import "@/lib/i18n"
import { ChatsPlaceholder } from "@/features/chats/components/thread/chatsPlaceholder"
import { Route as IndexRoute } from "@/routes/_app/chats.index"
import { Route as DetailRoute } from "@/routes/_app/chats.$uuid"

const OFFLINE = "Unavailable offline"
const LOADING = "Loading conversation…"
const HELD = { data: [], isPending: false, fetchStatus: "idle" }

function renderRoute(route: { options: { component?: unknown } }): void {
	render(createElement(route.options.component as ComponentType))
}

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

describe("ChatsPlaceholder", () => {
	it("says it is unavailable offline while the list waits for a connection, in a window drag region", () => {
		const { container } = render(
			<ChatsPlaceholder
				loading
				loadingFetchStatus="paused"
			/>
		)

		expect(screen.getByText(OFFLINE)).toBeTruthy()
		expect(screen.queryByText(LOADING)).toBeNull()
		expect(container.querySelector(".app-region-chrome")).not.toBeNull()
	})

	it("says it is loading while the list is fetched, and prompts once nothing loads", () => {
		const { rerender } = render(
			<ChatsPlaceholder
				loading
				loadingFetchStatus="fetching"
			/>
		)

		expect(screen.getByText(LOADING)).toBeTruthy()

		rerender(
			<ChatsPlaceholder
				loading={false}
				loadingFetchStatus="paused"
			/>
		)

		expect(screen.queryByText(LOADING)).toBeNull()
		expect(screen.queryByText(OFFLINE)).toBeNull()
	})
})

describe("the chat routes offline", () => {
	it("a conversation link says it is unavailable while the list was never loaded", () => {
		h.useChats.mockReturnValue({ data: undefined, isPending: true, fetchStatus: "paused" })
		renderRoute(DetailRoute)

		expect(screen.getByText(OFFLINE)).toBeTruthy()
	})

	it.each(["useChats", "useAccountQuery", "useContactsQuery"] as const)("the index says so while %s has no data", missing => {
		for (const name of ["useChats", "useAccountQuery", "useContactsQuery"] as const) {
			h[name].mockReturnValue(name === missing ? { data: undefined, isPending: true, fetchStatus: "paused" } : HELD)
		}

		renderRoute(IndexRoute)

		expect(screen.getByText(OFFLINE)).toBeTruthy()
	})

	it("the index ignores a paused refetch of data it holds", () => {
		h.useChats.mockReturnValue({ data: undefined, isPending: true, fetchStatus: "fetching" })
		h.useAccountQuery.mockReturnValue({ data: { id: 1n }, isPending: false, fetchStatus: "paused" })
		h.useContactsQuery.mockReturnValue({ data: undefined, isPending: false, fetchStatus: "paused" })
		renderRoute(IndexRoute)

		expect(screen.getByText(LOADING)).toBeTruthy()
		expect(screen.queryByText(OFFLINE)).toBeNull()
	})
})
