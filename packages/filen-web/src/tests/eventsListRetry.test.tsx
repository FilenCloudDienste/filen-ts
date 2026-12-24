// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { UserEventResult } from "@filen/sdk-rs"
import { testUuid } from "@/tests/support/uuid"

const { getUserEvents } = vi.hoisted(() => ({
	getUserEvents: vi.fn<(filter?: unknown, timestamp?: bigint) => Promise<UserEventResult[]>>()
}))

vi.mock("@/lib/sdk/client", () => ({ sdkApi: { getUserEvents, getUserEvent: vi.fn() } }))
vi.mock("@/lib/log", () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("@/queries/persist", () => ({ persister: { persistQuery: vi.fn() } }))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))
vi.mock("@/features/settings/components/events/eventDetailDialog", () => ({ EventDetailDialog: () => null }))
vi.mock("@/features/settings/hooks/useEventModelContext", async () => {
	const ctx = (await import("@/tests/support/eventModelContext")).testEventModelContext()

	return { useEventModelContext: () => ctx }
})

import "@/lib/i18n"
import { queryClient } from "@/queries/client"
import { queryClientWrapper } from "@/tests/testQueryClient"
import { registerAllActions } from "@/lib/keymap/actions"
import { EventsList } from "@/features/settings/components/events/eventsList"

// The search box binds its key.
registerAllActions()

const NOW = BigInt(Date.now())

function login(id: bigint, ip: string): UserEventResult {
	return {
		type: "ok",
		id,
		timestamp: NOW - 3_600_000n + id * 1000n,
		uuid: testUuid(`evt${id.toString()}`),
		kind: { type: "login", ip, userAgent: "ua" }
	}
}

const PAGE_ONE = [login(30n, "198.51.100.1"), ...Array.from({ length: 9 }, (_, i) => login(29n - BigInt(i), "203.0.113.7"))]
const PAGE_TWO = [login(20n, "198.51.100.1"), login(19n, "192.0.2.9")]

function olderReads(): number {
	return getUserEvents.mock.calls.filter(call => call[1] !== undefined).length
}

function searchOlderButton(): HTMLElement | null {
	return screen.queryByRole("button", { name: "Search older events" })
}

function clickSearchOlder(): void {
	fireEvent.click(screen.getByRole("button", { name: "Search older events" }))
}

async function settle(): Promise<void> {
	await act(async () => {
		for (let i = 0; i < 10; i++) {
			await new Promise(resolve => setTimeout(resolve, 0))
		}
	})
}

async function search(query: string): Promise<void> {
	fireEvent.change(screen.getByRole("searchbox"), { target: { value: query } })
	await settle()
}

// A list whose rows overflow the panel only while no search narrows them, so mounting reads one page.
async function renderList(): Promise<void> {
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300)
	vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
		return Math.max(
			300,
			...Array.from(this.querySelectorAll<HTMLElement>("div.relative"), el => Number.parseFloat(el.style.height) || 0)
		)
	})
	render(
		<EventsList
			eventUuid={null}
			onOpenEvent={vi.fn()}
			onCloseEvent={vi.fn()}
			onReplaceEvent={vi.fn()}
		/>,
		{
			wrapper: queryClientWrapper(queryClient)
		}
	)
	await settle()

	expect(getUserEvents).toHaveBeenCalledTimes(1)
}

beforeEach(() => {
	HTMLElement.prototype.scrollTo = vi.fn()
	queryClient.clear()
	getUserEvents.mockReset()
	getUserEvents.mockResolvedValueOnce(PAGE_ONE).mockRejectedValueOnce(new Error("blip"))
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("events search after a failed older page", () => {
	it("offers the retry below matches too few to scroll, and shows what it reads", async () => {
		await renderList()
		await search("198.51.100.1")

		expect(olderReads()).toBe(1)

		getUserEvents.mockResolvedValueOnce(PAGE_TWO).mockResolvedValue([])
		clickSearchOlder()
		await waitFor(() => {
			expect(screen.getAllByText(/198\.51\.100\.1/)).toHaveLength(2)
		})
		expect(searchOlderButton()).toBeNull()
	})

	it("offers the retry with no match, loading in place of the empty state while it reads", async () => {
		await renderList()
		await search("192.0.2.9")

		expect(olderReads()).toBe(1)
		expect(screen.getByText("No matching events")).toBeTruthy()

		const retry = Promise.withResolvers<UserEventResult[]>()

		getUserEvents.mockImplementationOnce(() => retry.promise).mockResolvedValue([])
		clickSearchOlder()
		await settle()

		expect(olderReads()).toBe(2)
		expect(screen.queryByText("No matching events")).toBeNull()

		retry.resolve(PAGE_TWO)
		await waitFor(() => {
			expect(screen.getAllByText(/192\.0\.2\.9/)).toHaveLength(1)
		})
	})

	it("reads nothing by itself for another search, and offers the retry again when it fails too", async () => {
		await renderList()
		await search("192.0.2")
		await search("192.0.2.9")

		expect(olderReads()).toBe(1)

		getUserEvents.mockRejectedValueOnce(new Error("blip"))
		clickSearchOlder()
		await settle()

		expect(olderReads()).toBe(2)
		expect(searchOlderButton()).not.toBeNull()
	})
})
