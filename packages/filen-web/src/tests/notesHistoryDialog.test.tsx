// @vitest-environment jsdom

// A note edited for years keeps hundreds of versions: the history list mounts a window of them, and the oldest one
// stays reachable and previewable. A failed read offers another try, a version that cannot be rendered stays inside the
// dialog, and only who may edit the note may restore one.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { createElement } from "react"
import type { Note, NoteHistory } from "@filen/sdk-rs"
import "@/lib/i18n"
import { stubElementSize } from "@/tests/stubElementSize"

const COUNT = 300

const { state, refetch, history } = vi.hoisted(() => ({
	state: { query: null as null | { status: "error"; error: unknown; isFetching: boolean; data?: NoteHistory[] }, throws: false },
	refetch: vi.fn(() => Promise.resolve()),
	history: Array.from({ length: 300 }, (_, index): NoteHistory => ({
		id: BigInt(index + 1),
		preview: `version ${String(index)}`,
		content: `content ${String(index)}`,
		editedTimestamp: 1_700_000_000_000n - BigInt(index) * 60_000n,
		editorId: 1n,
		noteType: "text"
	}))
}))

vi.mock("@/features/notes/queries/notes", () => ({ useLiveNote: (note: Note) => note }))
vi.mock("@/features/notes/queries/noteHistory", () => ({
	useNoteHistoryQuery: () => ({ ...(state.query ?? { status: "success", data: history }), refetch })
}))
vi.mock("@/queries/account", () => ({ useAccountSelect: (select: (info: { id: bigint }) => unknown) => select({ id: 1n }) }))
vi.mock("@/features/notes/lib/history", () => ({ restoreNoteFromHistory: vi.fn() }))
vi.mock("@/features/notes/components/reader/noteReaderByType", () => ({
	NoteReaderByType: ({ content }: { content: string }) => {
		if (state.throws) {
			throw new RangeError("Maximum call stack size exceeded")
		}

		return createElement("p", null, content)
	}
}))

import { HistoryDialog } from "@/features/notes/components/historyDialog"

const note = { uuid: "11111111-1111-1111-1111-111111111111", noteType: "text", ownerId: 1n, participants: [] } as unknown as Note

let restoreSize: () => void = () => undefined
const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")

beforeAll(() => {
	restoreSize = stubElementSize({ clientHeight: 400, clientWidth: 400 })
	// Rows are measured, and jsdom measures every box as empty: each one reports a real row's height.
	Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 52 })
})

afterAll(() => {
	restoreSize()

	if (offsetHeight !== undefined) {
		Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeight)
	}
})

afterEach(() => {
	cleanup()
	state.query = null
	state.throws = false
})

function viewFirst(): void {
	const first = screen.getAllByRole("listitem")[0]

	if (first === undefined) {
		throw new Error("no rows")
	}

	fireEvent.click(within(first).getByRole("button", { name: "View" }))
}

describe("HistoryDialog with many versions", () => {
	it("mounts a window of the versions, each placed among all of them", () => {
		render(createElement(HistoryDialog, { note, onClose: vi.fn() }))

		const rows = screen.getAllByRole("listitem")

		expect(rows.length).toBeGreaterThan(0)
		expect(rows.length).toBeLessThan(40)
		expect(rows[0]?.getAttribute("aria-setsize")).toBe(String(COUNT))
	})

	it("reaches the oldest version by scrolling, and previews it", () => {
		render(createElement(HistoryDialog, { note, onClose: vi.fn() }))

		const scroller = screen.getAllByRole("listitem")[0]?.closest("ul")?.parentElement

		if (scroller === null || scroller === undefined) {
			throw new Error("no scroller")
		}

		act(() => {
			scroller.scrollTop = COUNT * 54
			scroller.dispatchEvent(new Event("scroll"))
		})

		const oldest = screen.getAllByRole("listitem").find(row => row.getAttribute("aria-posinset") === String(COUNT))

		if (oldest === undefined) {
			throw new Error("oldest version not mounted")
		}

		expect(oldest.textContent).toContain(`version ${String(COUNT - 1)}`)

		fireEvent.click(within(oldest).getByRole("button", { name: "View" }))

		expect(screen.getByText(`content ${String(COUNT - 1)}`)).toBeTruthy()
	})

	it("restores from the preview page after a confirmation", () => {
		render(createElement(HistoryDialog, { note, onClose: vi.fn() }))

		const first = screen.getAllByRole("listitem")[0]

		if (first === undefined) {
			throw new Error("no rows")
		}

		fireEvent.click(within(first).getByRole("button", { name: "View" }))
		fireEvent.click(screen.getByRole("button", { name: "Restore" }))

		expect(screen.getByText("Restore this version?")).toBeTruthy()
		expect(screen.getByText(/stays in the history/)).toBeTruthy()
	})
})

describe("HistoryDialog restore access", () => {
	const shared = (permissionsWrite: boolean) =>
		({ ...note, ownerId: 2n, participants: [{ userId: 1n, isOwner: false, permissionsWrite }] }) as unknown as Note

	it("lets a participant who can only view read versions, not restore them", () => {
		render(createElement(HistoryDialog, { note: shared(false), onClose: vi.fn() }))

		expect(screen.queryByRole("button", { name: "Restore" })).toBeNull()

		viewFirst()

		expect(screen.getByText("content 0")).toBeTruthy()
		expect(screen.queryByRole("button", { name: "Restore" })).toBeNull()
	})

	it("offers restore to a participant who can edit", () => {
		render(createElement(HistoryDialog, { note: shared(true), onClose: vi.fn() }))

		expect(screen.getAllByRole("button", { name: "Restore" }).length).toBeGreaterThan(0)

		viewFirst()

		expect(screen.getByRole("button", { name: "Restore" })).toBeTruthy()
	})
})

describe("HistoryDialog failures", () => {
	it("says why the versions could not be read and reads them again on Try again", () => {
		state.query = { status: "error", error: new Error("Gateway down"), isFetching: false }
		render(createElement(HistoryDialog, { note, onClose: vi.fn() }))

		expect(screen.getByRole("alert").textContent).toContain("Couldn't load history")

		fireEvent.click(screen.getByRole("button", { name: "Try again" }))

		expect(refetch).toHaveBeenCalledTimes(1)
	})

	it("disables Try again while a read runs", () => {
		state.query = { status: "error", error: new Error("Gateway down"), isFetching: true }
		render(createElement(HistoryDialog, { note, onClose: vi.fn() }))

		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Try again" }).disabled).toBe(true)
	})

	it("keeps the versions it holds when reading them again fails", () => {
		state.query = { status: "error", error: new Error("Gateway down"), isFetching: false, data: history }
		render(createElement(HistoryDialog, { note, onClose: vi.fn() }))

		expect(screen.queryByRole("alert")).toBeNull()
		expect(screen.getAllByRole("listitem").length).toBeGreaterThan(0)
	})

	it("contains a version that cannot be rendered, with the way back to the list", () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined)
		state.throws = true
		render(createElement(HistoryDialog, { note, onClose: vi.fn() }))
		viewFirst()

		expect(screen.getByRole("alert").textContent).toContain("This note couldn't be displayed.")

		fireEvent.click(screen.getByRole("button", { name: "Back to list" }))

		expect(screen.getAllByRole("listitem").length).toBeGreaterThan(0)
	})
})
