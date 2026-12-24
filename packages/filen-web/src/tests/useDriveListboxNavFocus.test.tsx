// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useEffect } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import type { Dir } from "@filen/sdk-rs"

vi.mock("@/queries/client", () => ({ queryClient: new QueryClient() }))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { useDriveListboxCursor } from "@/features/drive/hooks/useDriveListboxCursor"
import { useDriveListboxNav } from "@/features/drive/hooks/useDriveListboxNav"
import { useRovingItemRefs } from "@/features/drive/hooks/useRovingItemRefs"
import type { DriveVirtualizer } from "@/features/drive/hooks/useDriveVirtualizer"
import { testUuid } from "@/tests/support/uuid"

function item(name: string): DriveItem {
	return narrowItem({
		uuid: testUuid(name),
		parent: testUuid("parent"),
		color: "default",
		timestamp: 1_700_000_000_000n,
		favorited: false,
		meta: { type: "decoded", data: { name } }
	} satisfies Dir)
}

const scrollToIndex = vi.fn()
const virtualizer = { scrollToIndex } as unknown as DriveVirtualizer["active"]["handle"]
const [a, b, c] = ["a", "b", "c"].map(item) as [DriveItem, DriveItem, DriveItem]

interface ListProps {
	items: DriveItem[]
	splat?: string
	columns?: number
	// Rows a virtualizer leaves out.
	unmounted?: DriveItem[]
	// "focusless": its focused button was disabled or removed, so focus is on the page.
	dialog?: boolean | "focusless"
}

let moveCursor: (index: number) => void = () => undefined

function List({ items, splat = "", columns = 1, unmounted = [], dialog = false }: ListProps) {
	const itemRefs = useRovingItemRefs()
	const { safeActiveIndex, handleKeyDown, handlePointerSelect, handleFocus, handleBlur, setCursor } = useDriveListboxNav({
		items,
		cursor: useDriveListboxCursor({ items, variant: "drive", splat }),
		viewMode: columns > 1 ? "grid" : "list",
		columns,
		viewportHeight: () => 400,
		virtualizer,
		itemRefs,
		variant: "drive",
		splat,
		onOpen: vi.fn()
	})
	const rows = Array.from({ length: Math.ceil(items.length / columns) }, (_, row) => row)

	useEffect(() => {
		moveCursor = setCursor
	})

	return (
		<>
			<input aria-label="elsewhere" />
			<div
				role="listbox"
				tabIndex={-1}
				onKeyDown={handleKeyDown}
				onFocus={handleFocus}
				onBlur={handleBlur}
			>
				{rows.map(row => (
					// As the listing's virtualizers key them: a list row by its item, a grid row by its position.
					<div key={columns > 1 ? row : items[row]?.data.uuid}>
						{items.slice(row * columns, (row + 1) * columns).map((entry, column) => {
							const index = row * columns + column

							return unmounted.includes(entry) ? null : (
								<div
									key={entry.data.uuid}
									ref={el => {
										itemRefs.registerRef(index, el)
									}}
									role="option"
									aria-selected={false}
									aria-posinset={index + 1}
									tabIndex={index === safeActiveIndex ? 0 : -1}
									onClick={event => {
										handlePointerSelect(index, event, "mouse")
									}}
								>
									{entry.data.decryptedMeta?.name}
									<button type="button">{`menu ${entry.data.decryptedMeta?.name ?? ""}`}</button>
								</div>
							)
						})}
					</div>
				))}
			</div>
			{dialog ? (
				<div
					role="alertdialog"
					data-open=""
				>
					<button
						type="button"
						disabled={dialog === "focusless"}
					>
						confirm
					</button>
				</div>
			) : null}
		</>
	)
}

let frames: FrameRequestCallback[] = []

function flushFrames(): void {
	const pending = frames

	frames = []

	for (const callback of pending) {
		callback(0)
	}
}

function option(name: string): HTMLElement {
	return screen.getByText(name)
}

function focusRow(name: string): void {
	act(() => {
		option(name).focus()
		option(name).click()
	})
}

beforeEach(() => {
	frames = []
	scrollToIndex.mockClear()
	useDriveStore.setState({ selectedItems: [], pendingReveal: null })
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.push(callback)

		return frames.length
	})
})

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
})

describe("useDriveListboxNav — focus after the focused row left", () => {
	it("moves to the row that took its place, without scrolling", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("b")
		rerender(<List items={[a, c]} />)

		expect(document.activeElement).toBe(document.body)

		flushFrames()

		expect(document.activeElement).toBe(option("c"))
		expect(scrollToIndex).not.toHaveBeenCalled()
	})

	it("moves to the new last row when the last one left", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("c")
		rerender(<List items={[a, b]} />)
		flushFrames()

		expect(document.activeElement).toBe(option("b"))
	})

	it("moves on when the row about to take the focus leaves within the frame", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("c")
		rerender(<List items={[a, b]} />)
		rerender(<List items={[a]} />)
		flushFrames()

		expect(document.activeElement).toBe(option("a"))
	})

	it("counts the row's own menu trigger as the row", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("b")
		act(() => {
			screen.getByText("menu b").focus()
		})
		rerender(<List items={[a, c]} />)
		flushFrames()

		expect(document.activeElement).toBe(option("c"))
	})

	it("follows a grid tile that is mounted again in another row", () => {
		const { rerender } = render(
			<List
				items={[a, b, c]}
				columns={2}
			/>
		)

		focusRow("c")
		rerender(
			<List
				items={[a, c]}
				columns={2}
			/>
		)

		expect(document.activeElement).toBe(document.body)

		flushFrames()

		expect(document.activeElement).toBe(option("c"))
	})

	// A single item's confirm stays open until the item is gone.
	it("takes focus back once the dialog that removed the row closes, never from under it", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("b")
		rerender(
			<List
				items={[a, b, c]}
				dialog
			/>
		)
		act(() => {
			screen.getByText("confirm").focus()
		})
		rerender(
			<List
				items={[a, c]}
				dialog
			/>
		)
		flushFrames()

		expect(document.activeElement).toBe(screen.getByText("confirm"))

		rerender(<List items={[a, c]} />)
		flushFrames()

		expect(document.activeElement).toBe(option("c"))
	})

	// A dialog whose focused button is disabled while it runs, or removed, leaves the focus on the page behind it.
	it("takes no focus behind an open dialog that lost its own, and takes it once the dialog closes", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("b")

		for (const items of [
			[a, b, c],
			[a, c]
		]) {
			rerender(
				<List
					items={items}
					dialog
				/>
			)
			act(() => {
				screen.getByText("confirm").focus()
			})
			// jsdom keeps the focus on a button being disabled, browsers drop it.
			act(() => {
				screen.getByText("confirm").blur()
			})
			rerender(
				<List
					items={items}
					dialog="focusless"
				/>
			)
			flushFrames()

			expect(document.activeElement).toBe(document.body)
		}

		rerender(<List items={[a, c]} />)
		flushFrames()

		expect(document.activeElement).toBe(option("c"))
	})

	it("takes no focus behind a dialog that opened within the frame before it would move", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("b")
		rerender(<List items={[a, c]} />)
		rerender(
			<List
				items={[a, c]}
				dialog="focusless"
			/>
		)
		flushFrames()

		expect(document.activeElement).toBe(document.body)
	})

	// A bulk removal lands in several writes, in the order its items settle.
	it.each([
		["list", 1],
		["grid", 3]
	])("keeps the cursor on the row it moved to as rows above it leave (%s)", (_, columns) => {
		const all = "abcdefghijk".split("").map(item)
		const named = (names: string) => all.filter(entry => names.includes(entry.data.decryptedMeta?.name ?? "-"))
		const { rerender } = render(
			<List
				items={all}
				columns={columns}
			/>
		)

		focusRow("e")
		rerender(
			<List
				items={named("abcdfghijk")}
				columns={columns}
			/>
		)
		act(flushFrames)

		expect(document.activeElement).toBe(option("f"))

		rerender(
			<List
				items={named("fghijk")}
				columns={columns}
			/>
		)
		act(flushFrames)

		expect(document.activeElement).toBe(option("f"))
		expect(option("f").tabIndex).toBe(0)

		// The range starts there too, its anchor having left with the row.
		fireEvent.keyDown(option("f"), { key: "ArrowRight", shiftKey: true })
		fireEvent.keyDown(option("f"), { key: "ArrowDown", shiftKey: true })

		const selected = useDriveStore.getState().selectedItems

		expect(selected).toEqual(columns > 1 ? named("fghij") : named("fg"))
	})

	it("moves the cursor with the focus of another row's menu trigger", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("a")
		act(() => {
			screen.getByText("menu b").focus()
		})

		expect(option("b").tabIndex).toBe(0)

		rerender(<List items={[a, c]} />)
		act(flushFrames)

		expect(document.activeElement).toBe(option("c"))
	})

	it("moves a range anchor that is not selected along with it", () => {
		render(<List items={[a, b, c]} />)

		focusRow("a")
		act(() => {
			useDriveStore.getState().clearSelectedItems()
			screen.getByText("menu c").focus()
		})
		fireEvent.keyDown(option("c"), { key: "ArrowUp", shiftKey: true })

		expect(useDriveStore.getState().selectedItems).toEqual([b, c])
	})

	it("keeps a range anchor that is still selected when another row's menu trigger takes the focus", () => {
		const [d, e] = [item("d"), item("e")]

		render(<List items={[a, b, c, d, e]} />)

		focusRow("a")
		act(() => {
			screen.getByText("menu c").focus()
		})

		expect(option("c").tabIndex).toBe(0)

		act(() => {
			option("e").focus()
		})
		fireEvent.click(option("e"), { shiftKey: true })

		expect(useDriveStore.getState().selectedItems).toEqual([a, b, c, d, e])
	})

	it("keeps the range anchor when a press focuses the row a Shift+click extends to", () => {
		render(<List items={[a, b, c]} />)

		focusRow("a")
		act(() => {
			option("c").focus()
		})
		fireEvent.click(option("c"), { shiftKey: true })

		expect(useDriveStore.getState().selectedItems).toEqual([a, b, c])
	})

	it("leaves focus alone when something else took it, also within the frame before it would move", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("b")
		act(() => {
			screen.getByLabelText("elsewhere").focus()
		})
		rerender(<List items={[a, c]} />)
		flushFrames()

		expect(document.activeElement).toBe(screen.getByLabelText("elsewhere"))

		focusRow("c")
		rerender(<List items={[a]} />)
		act(() => {
			screen.getByLabelText("elsewhere").focus()
		})
		flushFrames()

		expect(document.activeElement).toBe(screen.getByLabelText("elsewhere"))
	})

	it("does nothing for a row that had lost focus to the page before it left", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("b")
		act(() => {
			option("b").blur()
		})
		rerender(<List items={[a, c]} />)
		flushFrames()

		expect(document.activeElement).toBe(document.body)
	})

	it("does nothing after a navigation", () => {
		const { rerender } = render(<List items={[a, b]} />)

		focusRow("b")
		rerender(
			<List
				items={[c]}
				splat="next"
			/>
		)
		flushFrames()

		expect(document.activeElement).toBe(document.body)
	})

	it("forgets a row scrolled out of the window: its later removal pulls no focus", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		// The cursor, whose row stays mounted, moved on without the focus.
		act(() => {
			option("b").focus()
		})
		act(() => {
			moveCursor(0)
		})
		rerender(
			<List
				items={[a, b, c]}
				unmounted={[b]}
			/>
		)
		rerender(<List items={[a, c]} />)
		flushFrames()

		expect(document.activeElement).toBe(document.body)
	})

	it("leaves the focus to a pending reveal", () => {
		const { rerender } = render(<List items={[a, b, c]} />)

		focusRow("b")
		act(() => {
			useDriveStore.getState().requestReveal({ variant: "drive", uuid: testUuid("late"), splat: "" })
		})
		rerender(<List items={[a, c]} />)
		flushFrames()

		expect(document.activeElement).toBe(document.body)
	})
})
