// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { Dir } from "@filen/sdk-rs"

// The thumbnail service reaches the Vite `?worker` client, unresolvable under vitest.
vi.mock("@/features/drive/lib/thumbnails", () => ({ setThumbnailViewport: vi.fn() }))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { useDriveVirtualizer } from "@/features/drive/hooks/useDriveVirtualizer"
import { ROW_HEIGHT, TILE_ROW_HEIGHT } from "@/features/drive/lib/gridLayout"
import { testUuid } from "@/tests/support/uuid"
import type { DriveViewMode } from "@/features/drive/lib/preferences"

function directoryItem(label: string): DriveItem {
	const dir: Dir = {
		uuid: testUuid(label),
		parent: testUuid("parent"),
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: label } }
	}

	return narrowItem(dir)
}

// jsdom has no layout: give the scroll element a real viewport height and a settable scrollTop.
function scrollContainer(scrollTop: number): HTMLDivElement {
	const element = document.createElement("div")
	let top = scrollTop

	// The virtualizer sizes the viewport off clientHeight/clientWidth and measures rows off offsetHeight.
	Object.defineProperty(element, "offsetHeight", { configurable: true, value: 400 })
	Object.defineProperty(element, "offsetWidth", { configurable: true, value: 800 })
	Object.defineProperty(element, "clientHeight", { configurable: true, value: 400 })
	Object.defineProperty(element, "clientWidth", { configurable: true, value: 800 })
	Object.defineProperty(element, "scrollTop", {
		configurable: true,
		get: () => top,
		set: (value: number) => {
			top = value
		}
	})
	document.body.appendChild(element)

	return element
}

const items = Array.from({ length: 200 }, (_, index) => directoryItem(String(index)))

describe("useDriveVirtualizer active instance", () => {
	afterEach(() => {
		document.body.replaceChildren()
	})

	it("attaches only the active virtualizer to the scroll element", () => {
		const { result, rerender } = renderHook(({ mode }: { mode: DriveViewMode }) => useDriveVirtualizer(items, mode, 0, 50), {
			initialProps: { mode: "grid" }
		})
		const element = scrollContainer(0)

		act(() => {
			result.current.setScrollElement(element)
		})

		expect(result.current.grid.handle.scrollElement).toBe(element)
		expect(result.current.list.handle.scrollElement).toBeNull()

		rerender({ mode: "list" })

		expect(result.current.list.handle.scrollElement).toBe(element)
		expect(result.current.grid.handle.scrollElement).toBeNull()
	})

	// A re-enabled instance reads no offset when it attaches, so it must start from where the shared element
	// was scrolled while it was inactive.
	it("starts a re-enabled virtualizer from the element's current scroll position", () => {
		const { result, rerender } = renderHook(({ mode }: { mode: DriveViewMode }) => useDriveVirtualizer(items, mode, 0, 50), {
			initialProps: { mode: "grid" }
		})
		const element = scrollContainer(0)

		act(() => {
			result.current.setScrollElement(element)
		})

		element.scrollTop = ROW_HEIGHT * 50

		act(() => {
			element.dispatchEvent(new Event("scroll"))
		})

		rerender({ mode: "list" })

		expect(result.current.list.handle.scrollOffset).toBe(ROW_HEIGHT * 50)
		expect(result.current.list.virtualItems.some(row => row.index === 50)).toBe(true)
		expect(result.current.list.virtualItems.some(row => row.index === 0)).toBe(false)
	})

	// The cursor's row is the listbox's only tab stop, and holds the focus the arrow keys start from.
	it("keeps the cursor's row rendered when it is scrolled out of view", () => {
		const { result, rerender } = renderHook(({ mode }: { mode: DriveViewMode }) => useDriveVirtualizer(items, mode, 0, 5), {
			initialProps: { mode: "list" }
		})
		const element = scrollContainer(0)

		act(() => {
			result.current.setScrollElement(element)
		})

		element.scrollTop = ROW_HEIGHT * 100

		act(() => {
			element.dispatchEvent(new Event("scroll"))
		})

		const rendered = result.current.list.virtualItems.map(row => row.index)

		expect(rendered[0]).toBe(5)
		expect(rendered[1]).toBeGreaterThan(80)
		expect(rendered).toContain(100)

		element.scrollTop = TILE_ROW_HEIGHT * 20
		rerender({ mode: "grid" })

		const cursorRow = Math.floor(5 / result.current.columns)
		const renderedRows = result.current.grid.virtualItems.map(row => row.index)

		expect(renderedRows[0]).toBe(cursorRow)
		expect(renderedRows[1]).toBeGreaterThan(10)
	})

	it("pins no row of an empty listing", () => {
		const { result } = renderHook(() => useDriveVirtualizer([], "list", 0, 0))

		act(() => {
			result.current.setScrollElement(scrollContainer(0))
		})

		expect(result.current.list.virtualItems).toEqual([])
	})
})
