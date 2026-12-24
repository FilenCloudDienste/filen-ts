// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { MouseEvent as ReactMouseEvent } from "react"
import { act, renderHook } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { Dir } from "@filen/sdk-rs"
import { shareIdentityFromRole } from "@filen/shared"

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { useDriveListboxCursor } from "@/features/drive/hooks/useDriveListboxCursor"
import { useDriveListboxNav } from "@/features/drive/hooks/useDriveListboxNav"
import type { DriveVirtualizer } from "@/features/drive/hooks/useDriveVirtualizer"
import { receiverRow } from "@/tests/fixtures/sdk"
import { testUuid } from "@/tests/support/uuid"

function item(label: string): DriveItem {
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

function click(init: { detail?: number; shiftKey?: boolean; ctrlKey?: boolean } = {}): ReactMouseEvent<HTMLDivElement> {
	return {
		shiftKey: init.shiftKey ?? false,
		metaKey: false,
		ctrlKey: init.ctrlKey ?? false,
		detail: init.detail ?? 1,
		nativeEvent: {}
	} as ReactMouseEvent<HTMLDivElement>
}

const first = item("a")
const items = [first, item("b"), item("c")]

function renderNav(listItems: DriveItem[] = items, onOpen: (index: number) => void = vi.fn()) {
	const virtualizer = { scrollToIndex: vi.fn() } as unknown as DriveVirtualizer["active"]["handle"]
	const itemRefs: DriveVirtualizer["itemRefs"] = { registerRef: vi.fn(), focusItem: vi.fn() }

	return renderHook(() =>
		useDriveListboxNav({
			items: listItems,
			cursor: useDriveListboxCursor({ items: listItems, variant: "drive", splat: "" }),
			viewportHeight: () => 0,
			viewMode: "list",
			columns: 1,
			virtualizer,
			itemRefs,
			variant: "drive",
			splat: "",
			onOpen
		})
	)
}

function selectedLabels(): string[] {
	return useDriveStore.getState().selectedItems.map(selected => selected.data.uuid.slice(0, 1))
}

beforeEach(() => {
	useDriveStore.setState({ selectedItems: [], pendingReveal: null })
})

describe("useDriveListboxNav — plain click", () => {
	it("selects an unselected item, then a second plain click deselects it", () => {
		const { result } = renderNav()

		act(() => {
			result.current.handlePointerSelect(1, click(), "mouse")
		})
		expect(selectedLabels()).toEqual(["b"])

		act(() => {
			result.current.handlePointerSelect(1, click(), "mouse")
		})
		expect(selectedLabels()).toEqual([])
		// The cursor stays on the item, as a click puts it there.
		expect(result.current.safeActiveIndex).toBe(1)
	})

	it("keeps an unselected item selected across a double-click (detail 1 then 2)", () => {
		const { result } = renderNav()

		act(() => {
			result.current.handlePointerSelect(2, click({ detail: 1 }), "mouse")
		})
		act(() => {
			result.current.handlePointerSelect(2, click({ detail: 2 }), "mouse")
		})

		expect(selectedLabels()).toEqual(["c"])
	})

	it("ends a double-click on the sole selected item with it still selected", () => {
		useDriveStore.setState({ selectedItems: [first] })
		const { result } = renderNav()

		act(() => {
			result.current.handlePointerSelect(0, click({ detail: 1 }), "mouse")
		})
		act(() => {
			result.current.handlePointerSelect(0, click({ detail: 2 }), "mouse")
		})

		expect(selectedLabels()).toEqual(["a"])
	})

	it("narrows a multi-selection to the clicked item", () => {
		const { result } = renderNav()

		act(() => {
			result.current.handlePointerSelect(0, click(), "mouse")
		})
		act(() => {
			result.current.handlePointerSelect(2, click({ shiftKey: true }), "mouse")
		})
		expect(selectedLabels()).toEqual(["a", "b", "c"])

		act(() => {
			result.current.handlePointerSelect(1, click(), "mouse")
		})
		expect(selectedLabels()).toEqual(["b"])
	})

	it("ctrl-click still toggles membership", () => {
		const { result } = renderNav()

		act(() => {
			result.current.handlePointerSelect(0, click(), "mouse")
		})
		act(() => {
			result.current.handlePointerSelect(1, click({ ctrlKey: true }), "mouse")
		})
		expect(selectedLabels()).toEqual(["a", "b"])

		act(() => {
			result.current.handlePointerSelect(0, click({ ctrlKey: true }), "mouse")
		})
		expect(selectedLabels()).toEqual(["b"])
	})
})

describe("useDriveListboxNav — touch", () => {
	function tap(result: { current: ReturnType<typeof useDriveListboxNav> }, index: number): void {
		act(() => {
			result.current.handlePointerSelect(index, click(), "touch")
		})
	}

	it("opens on a tap with nothing selected, moving the cursor but selecting nothing", () => {
		const onOpen = vi.fn()
		const { result } = renderNav(items, onOpen)

		tap(result, 2)

		expect(onOpen).toHaveBeenCalledExactlyOnceWith(2)
		expect(selectedLabels()).toEqual([])
		expect(result.current.safeActiveIndex).toBe(2)
	})

	it("toggles on a tap while a selection exists, and opens again once it is empty", () => {
		const onOpen = vi.fn()
		const { result } = renderNav(items, onOpen)

		// What a long-press leaves behind (useDriveItemCell), after the mount's own selection reset.
		act(() => {
			useDriveStore.setState({ selectedItems: [first] })
		})

		tap(result, 1)
		expect(selectedLabels()).toEqual(["a", "b"])
		expect(result.current.safeActiveIndex).toBe(1)

		tap(result, 0)
		tap(result, 1)
		expect(selectedLabels()).toEqual([])
		expect(onOpen).not.toHaveBeenCalled()

		tap(result, 2)
		expect(onOpen).toHaveBeenCalledExactlyOnceWith(2)
	})

	it("ranges a Shift tap from the anchor a toggling tap set", () => {
		const { result } = renderNav()

		act(() => {
			useDriveStore.setState({ selectedItems: [first] })
		})
		tap(result, 1)
		act(() => {
			result.current.handlePointerSelect(2, click({ shiftKey: true }), "touch")
		})

		expect(selectedLabels()).toEqual(["b", "c"])
	})
})

describe("useDriveListboxNav — one shared item's per-receiver rows", () => {
	const bob = receiverRow(1)
	const carol = receiverRow(2)

	function selectedReceivers(): number[] {
		return useDriveStore
			.getState()
			.selectedItems.map(selected =>
				selected.type === "sharedRootFile" ? Number(shareIdentityFromRole(selected.data.sharingRole)?.userId ?? -1) : -1
			)
	}

	it("moves a plain-click selection to the other receiver's row, with the cursor on it", () => {
		const { result } = renderNav([bob, carol])

		act(() => {
			result.current.handlePointerSelect(0, click(), "mouse")
		})
		act(() => {
			result.current.handlePointerSelect(1, click(), "mouse")
		})

		expect(selectedReceivers()).toEqual([2])
		expect(result.current.safeActiveIndex).toBe(1)
	})

	it("ctrl-click toggles each receiver's row on its own", () => {
		const { result } = renderNav([bob, carol])

		act(() => {
			result.current.handlePointerSelect(0, click({ ctrlKey: true }), "mouse")
		})
		act(() => {
			result.current.handlePointerSelect(1, click({ ctrlKey: true }), "mouse")
		})
		expect(selectedReceivers()).toEqual([1, 2])

		act(() => {
			result.current.handlePointerSelect(0, click({ ctrlKey: true }), "mouse")
		})
		expect(selectedReceivers()).toEqual([2])
		expect(result.current.safeActiveIndex).toBe(0)
	})

	it("extends a shift range from the receiver row the anchor is on", () => {
		const { result } = renderNav([bob, carol, first])

		act(() => {
			result.current.handlePointerSelect(1, click(), "mouse")
		})
		act(() => {
			result.current.handlePointerSelect(2, click({ shiftKey: true }), "mouse")
		})

		expect(selectedReceivers()).toEqual([2, -1])
	})
})
