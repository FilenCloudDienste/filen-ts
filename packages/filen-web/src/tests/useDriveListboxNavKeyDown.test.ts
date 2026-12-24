// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import { act, renderHook } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { Dir, UuidStr } from "@filen/sdk-rs"

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { useDriveListboxCursor } from "@/features/drive/hooks/useDriveListboxCursor"
import { useDriveListboxNav } from "@/features/drive/hooks/useDriveListboxNav"
import { ROW_HEIGHT } from "@/features/drive/lib/gridLayout"
import type { DriveVirtualizer } from "@/features/drive/hooks/useDriveVirtualizer"

function item(label: string): DriveItem {
	const dir: Dir = {
		uuid: `${label}-0000-0000-0000-000000000000` as UuidStr,
		parent: "parent-0000-0000-0000-000000000000",
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name: label } }
	}

	return narrowItem(dir)
}

const items = [item("a"), item("b")]

function renderNav(listItems = items, viewportHeight = 0) {
	const onOpen = vi.fn()
	const virtualizer = { scrollToIndex: vi.fn() } as unknown as DriveVirtualizer["active"]["handle"]
	const itemRefs: DriveVirtualizer["itemRefs"] = { registerRef: vi.fn(), focusItem: vi.fn() }
	const { result } = renderHook(() =>
		useDriveListboxNav({
			items: listItems,
			cursor: useDriveListboxCursor({ items: listItems, variant: "drive", splat: "" }),
			viewMode: "list",
			columns: 1,
			viewportHeight: () => viewportHeight,
			virtualizer,
			itemRefs,
			variant: "drive",
			splat: "",
			onOpen
		})
	)

	return { result, onOpen }
}

function keyDown(key: string, listbox: HTMLElement, target: EventTarget): ReactKeyboardEvent<HTMLDivElement> {
	return {
		key,
		shiftKey: false,
		target,
		currentTarget: listbox,
		preventDefault: vi.fn()
	} as unknown as ReactKeyboardEvent<HTMLDivElement>
}

beforeEach(() => {
	useDriveStore.setState({ selectedItems: [], pendingReveal: null })
})

describe("useDriveListboxNav — key presses", () => {
	// Enter is drive.open's, a registered action the listing scopes to this listbox.
	it("leaves Enter inside the listbox to drive.open", () => {
		const { result, onOpen } = renderNav()
		const listbox = document.createElement("div")
		const row = listbox.appendChild(document.createElement("div"))
		const preventDefault = vi.fn()

		act(() => {
			result.current.handleKeyDown({ ...keyDown("Enter", listbox, row), preventDefault })
		})

		expect(onOpen).not.toHaveBeenCalled()
		expect(preventDefault).not.toHaveBeenCalled()
	})

	it("PageDown and PageUp move the cursor by a screenful, at least a row", () => {
		const { result } = renderNav()
		const listbox = document.createElement("div")
		const row = listbox.appendChild(document.createElement("div"))

		act(() => {
			result.current.handleKeyDown(keyDown("PageDown", listbox, row))
		})

		expect(result.current.safeActiveIndex).toBe(1)

		act(() => {
			result.current.handleKeyDown(keyDown("PageUp", listbox, row))
		})

		expect(result.current.safeActiveIndex).toBe(0)
	})

	// The listbox is as tall as its rows; only its scroller has the height of what is on screen.
	it("PageDown moves by what the scroller shows, and Shift+PageDown selects no more than that", () => {
		const many = Array.from({ length: 100 }, (_, index) => item(String(index)))
		const { result } = renderNav(many, ROW_HEIGHT * 10)
		const listbox = document.createElement("div")
		const row = listbox.appendChild(document.createElement("div"))

		Object.defineProperty(listbox, "clientHeight", { value: 20_000 })

		act(() => {
			result.current.handleKeyDown(keyDown("PageDown", listbox, row))
		})

		expect(result.current.safeActiveIndex).toBe(10)

		act(() => {
			result.current.handleKeyDown({ ...keyDown("PageDown", listbox, row), shiftKey: true })
		})

		expect(result.current.safeActiveIndex).toBe(20)
		expect(useDriveStore.getState().selectedItems).toEqual(many.slice(10, 21))
	})

	// A row's ⋯ menu is portaled out of the listbox yet still bubbles through it in the React tree.
	it("ignores key presses from a portaled menu (Enter on a menu item opens nothing, Space selects nothing)", () => {
		const { result, onOpen } = renderNav()
		const listbox = document.createElement("div")
		const menuItem = document.body.appendChild(document.createElement("div"))

		act(() => {
			result.current.handleKeyDown(keyDown("Enter", listbox, menuItem))
			result.current.handleKeyDown(keyDown(" ", listbox, menuItem))
		})

		expect(onOpen).not.toHaveBeenCalled()
		expect(useDriveStore.getState().selectedItems).toEqual([])
	})

	// The active row's ⋯ trigger is in the tab sequence and sits inside the listbox: Enter/Space on it
	// must reach the button, whose native click is what opens its menu.
	it("leaves Enter and Space on a row's ⋯ trigger to the button (no open, no toggle, no preventDefault)", () => {
		const { result, onOpen } = renderNav()
		const listbox = document.createElement("div")
		const row = listbox.appendChild(document.createElement("div"))
		const trigger = row.appendChild(document.createElement("button"))
		const preventDefault = vi.fn()

		act(() => {
			for (const key of ["Enter", " "]) {
				result.current.handleKeyDown({ ...keyDown(key, listbox, trigger), preventDefault })
			}
		})

		expect(onOpen).not.toHaveBeenCalled()
		expect(useDriveStore.getState().selectedItems).toEqual([])
		expect(preventDefault).not.toHaveBeenCalled()
	})

	// A chord with Enter, Space or an arrow is some shortcut's (Shift+Enter, Mod+Enter, Alt+ArrowUp): the listbox
	// neither opens, toggles nor moves on it, and leaves its default alone.
	it("is modifier-exact on Enter, Space and the arrows", () => {
		const { result, onOpen } = renderNav()
		const listbox = document.createElement("div")
		const row = listbox.appendChild(document.createElement("div"))
		const preventDefault = vi.fn()

		act(() => {
			for (const modifier of ["shiftKey", "ctrlKey", "metaKey", "altKey"] as const) {
				for (const key of ["Enter", " "]) {
					result.current.handleKeyDown({ ...keyDown(key, listbox, row), [modifier]: true, preventDefault })
				}
			}

			for (const modifier of ["ctrlKey", "metaKey", "altKey"] as const) {
				result.current.handleKeyDown({ ...keyDown("ArrowDown", listbox, row), [modifier]: true, preventDefault })
			}
		})

		expect(onOpen).not.toHaveBeenCalled()
		expect(useDriveStore.getState().selectedItems).toEqual([])
		expect(preventDefault).not.toHaveBeenCalled()
	})
})
