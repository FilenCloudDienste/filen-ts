// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { Dir } from "@filen/sdk-rs"

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { type DriveVariant } from "@/features/drive/lib/preferences"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { useDriveListboxCursor } from "@/features/drive/hooks/useDriveListboxCursor"
import { useDriveListboxNav } from "@/features/drive/hooks/useDriveListboxNav"
// Whole-statement `import type` (not the inline keyword — see lib/cache.ts): the inline form doesn't
// reliably elide here, and useDriveVirtualizer's own module graph reaches the Vite `?worker` client.
import type { DriveVirtualizer } from "@/features/drive/hooks/useDriveVirtualizer"
import { testUuid } from "@/tests/support/uuid"

// The reveal effect is the most intricate piece of the "Open containing directory" flow: it has to
// fire AFTER the [variant, splat] navigation reset (which clears the selection in the same commit),
// exactly once, only for its own listing, and re-arm when the row lands late.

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

const SPLAT = "a/b"

// useDriveListboxNav takes its virtualizer and item-ref registry as plain params, so both stub
// trivially; the rAF focus poll itself is covered in useRovingItemRefs.test.ts.
function renderNav(items: DriveItem[], splat = SPLAT, variant: DriveVariant = "drive") {
	const scrollToIndex = vi.fn()
	const virtualizer = { scrollToIndex } as unknown as DriveVirtualizer["active"]["handle"]
	const itemRefs: DriveVirtualizer["itemRefs"] = { registerRef: vi.fn(), focusItem: vi.fn() }

	const rendered = renderHook(
		(props: { items: DriveItem[] }) =>
			useDriveListboxNav({
				items: props.items,
				cursor: useDriveListboxCursor({ items: props.items, variant, splat }),
				viewportHeight: () => 0,
				viewMode: "list",
				columns: 1,
				virtualizer,
				itemRefs,
				variant,
				splat,
				onOpen: vi.fn()
			}),
		{ initialProps: { items } }
	)

	return { ...rendered, scrollToIndex }
}

beforeEach(() => {
	useDriveStore.setState({ selectedItems: [], pendingReveal: null })
})

describe("useDriveListboxNav — pending reveal", () => {
	it("reveals on mount: selects the requested row, moves the cursor to it and scrolls it into view", () => {
		const items = [item("a"), item("b"), item("c")]
		useDriveStore.setState({ pendingReveal: { variant: "drive", uuid: items[1]?.data.uuid ?? "", splat: SPLAT } })

		const { result, scrollToIndex } = renderNav(items)

		// The navigation reset clears the selection in the same commit — a reveal effect declared
		// before it would leave the selection empty.
		expect(useDriveStore.getState().selectedItems.map(i => i.data.uuid)).toEqual([items[1]?.data.uuid])
		expect(result.current.safeActiveIndex).toBe(1)
		expect(scrollToIndex).toHaveBeenCalledWith(1, { align: "auto" })
	})

	it("consumes the request exactly once — a later re-render neither re-selects nor scrolls again", () => {
		const items = [item("a"), item("b")]
		useDriveStore.setState({ pendingReveal: { variant: "drive", uuid: items[1]?.data.uuid ?? "", splat: SPLAT } })

		const { rerender, scrollToIndex } = renderNav(items)

		expect(useDriveStore.getState().pendingReveal).toBeNull()

		const callsAfterReveal = scrollToIndex.mock.calls.length
		useDriveStore.getState().clearSelectedItems()
		rerender({ items })

		expect(scrollToIndex.mock.calls.length).toBe(callsAfterReveal)
		expect(useDriveStore.getState().selectedItems).toEqual([])
	})

	it("ignores — and drops — a request whose splat is not this listing's", () => {
		const items = [item("a"), item("b")]
		useDriveStore.setState({ pendingReveal: { variant: "drive", uuid: items[1]?.data.uuid ?? "", splat: "somewhere/else" } })

		const { result, scrollToIndex } = renderNav(items)

		expect(useDriveStore.getState().selectedItems).toEqual([])
		expect(useDriveStore.getState().pendingReveal).toBeNull()
		expect(result.current.safeActiveIndex).toBe(0)
		expect(scrollToIndex).not.toHaveBeenCalled()
	})

	// The flat listings share the drive root's empty splat, and the listing being left sees the request first.
	it("leaves the drive root's request to it when another variant with the same splat holds the item too", () => {
		const items = [item("a"), item("b")]
		const { result, scrollToIndex } = renderNav(items, "", "recents")

		act(() => {
			useDriveStore.getState().requestReveal({ variant: "drive", uuid: items[1]?.data.uuid ?? "", splat: "" })
		})

		expect(useDriveStore.getState().pendingReveal).not.toBeNull()
		expect(useDriveStore.getState().selectedItems).toEqual([])
		expect(result.current.safeActiveIndex).toBe(0)
		expect(scrollToIndex).not.toHaveBeenCalled()

		renderNav(items, "", "drive")

		expect(useDriveStore.getState().pendingReveal).toBeNull()
		expect(useDriveStore.getState().selectedItems).toEqual([items[1]])
	})

	it("drops the drive root's request when the user went to another variant with the same splat", () => {
		const items = [item("a"), item("b")]
		useDriveStore.setState({ pendingReveal: { variant: "drive", uuid: items[1]?.data.uuid ?? "", splat: "" } })

		renderNav(items, "", "favorites")

		expect(useDriveStore.getState().pendingReveal).toBeNull()
		expect(useDriveStore.getState().selectedItems).toEqual([])
	})

	it("re-arms when the item lands later — the virtualized/late-fetch case", () => {
		const target = item("late")
		useDriveStore.setState({ pendingReveal: { variant: "drive", uuid: target.data.uuid, splat: SPLAT } })

		const { result, rerender, scrollToIndex } = renderNav([])

		expect(useDriveStore.getState().pendingReveal).not.toBeNull()
		expect(scrollToIndex).not.toHaveBeenCalled()

		rerender({ items: [item("a"), target] })

		expect(useDriveStore.getState().selectedItems.map(i => i.data.uuid)).toEqual([target.data.uuid])
		expect(result.current.safeActiveIndex).toBe(1)
		expect(scrollToIndex).toHaveBeenCalledWith(1, { align: "auto" })
	})
})
