// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render as renderUnwrapped, cleanup, fireEvent, screen, act } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement, type ReactElement, type ReactNode } from "react"
import type { Dir, File } from "@filen/sdk-rs"
import "@/lib/i18n"

// The row/tile pull the SDK surface in transitively (item menu -> actions); a Vite `?worker` import is
// unresolvable under vitest and no case here reaches a worker op. The thumbnail + drop hooks are
// stubbed for the same reason: neither is what these assertions are about.
// The clipboard entries' shortcut badge, reduced to its action id (the registry isn't loaded here).
vi.mock("@/lib/keymap/kbd", async () => {
	const { createElement: element } = await import("react")
	return { Kbd: ({ action }: { action: string }) => element("span", null, ` ${action}`) }
})
// The Move submenu's tree levels read through this hook once opened; left loading here, since the tree
// itself is covered by directoryTreeSubmenu.test.ts.
vi.mock("@/features/drive/queries/drive", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/drive/queries/drive")>()
	return { ...actual, useDirectoryTreeChildrenQuery: () => ({ status: "pending" }) }
})
vi.mock("@/features/drive/hooks/useThumbnail", () => ({ useThumbnail: () => null }))
vi.mock("@/features/drive/hooks/useDriveDropTarget", () => ({
	dropHighlightClass: () => false,
	useDriveDropTarget: () => ({
		isOver: false,
		mode: "move",
		upload: false,
		attach: () => undefined,
		handlers: {
			onDragEnter: () => undefined,
			onDragOver: () => undefined,
			onDragLeave: () => undefined,
			onDrop: () => undefined
		}
	})
}))

import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { useDriveStore } from "@/features/drive/store/useDriveStore"
import { useDriveClipboardStore } from "@/features/drive/store/useDriveClipboardStore"
import { DriveRow, type DriveRowProps } from "@/features/drive/components/driveRow"
import { DriveTile } from "@/features/drive/components/driveTile"
import { testUuid } from "@/tests/support/uuid"
import { touchLongPress, touchTap } from "@/tests/support/touch"
import { endDrag, FAKE_FRAMES, moveOver, pressOn, stubHitTest } from "@/tests/support/pointerDrag"

// Rows and tiles read the offline badge's query.
function render(ui: ReactElement) {
	const client = new QueryClient()

	return renderUnwrapped(ui, {
		wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
	})
}

function dirItem(label: string): DriveItem {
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

function fileItem(): DriveItem {
	const file: File = {
		uuid: testUuid("file"),
		stableUUID: undefined,
		parent: testUuid("parent"),
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name: "notes.txt", mime: "text/plain", modified: 0n, size: 1n, key: "key", version: 2 } }
	}

	return narrowItem(file)
}

const ROW_INDEX = 4

function sharedProps(
	item: DriveItem,
	selected: boolean,
	onCursorMove: (index: number) => void,
	handlers: Partial<Pick<DriveRowProps, "onDialogAction">> = {}
) {
	return {
		item,
		index: ROW_INDEX,
		total: 9,
		selected,
		active: false,
		variant: "drive" as const,
		splat: "",
		selectedItems: selected ? [item, dirItem("other")] : [],
		onPointerSelect: () => undefined,
		onCursorMove,
		onOpen: () => undefined,
		onDialogAction: () => undefined,
		destinationActions: () => ({
			newDirectory: () => undefined,
			newTextFile: () => undefined,
			newOffice: () => undefined,
			pickFiles: () => undefined,
			pickDirectory: () => undefined
		}),
		registerRef: () => undefined,
		...handlers
	}
}

function renderRow(item: DriveItem, selected: boolean, onCursorMove: (index: number) => void) {
	return render(createElement(DriveRow, { ...sharedProps(item, selected, onCursorMove), start: 0, directorySize: undefined }))
}

function renderTile(item: DriveItem, selected: boolean, onCursorMove: (index: number) => void) {
	return render(createElement(DriveTile, sharedProps(item, selected, onCursorMove)))
}

function rightClick(container: HTMLElement): void {
	const row = container.querySelector('[role="option"]')

	if (!row) {
		throw new Error("no option row rendered")
	}

	fireEvent.contextMenu(row)
}

beforeEach(() => {
	useDriveStore.setState({ selectedItems: [] })
	useDriveClipboardStore.getState().clear()
})

afterEach(() => {
	cleanup()
})

describe("right-click retarget", () => {
	it("a row retargets the selection AND the roving cursor/anchor", () => {
		const item = dirItem("target")
		const onCursorMove = vi.fn()
		const { container } = renderRow(item, false, onCursorMove)

		rightClick(container)

		expect(useDriveStore.getState().selectedItems).toEqual([item])
		expect(onCursorMove).toHaveBeenCalledExactlyOnceWith(ROW_INDEX)
	})

	it("a tile retargets both the same way", () => {
		const item = dirItem("target")
		const onCursorMove = vi.fn()
		const { container } = renderTile(item, false, onCursorMove)

		rightClick(container)

		expect(useDriveStore.getState().selectedItems).toEqual([item])
		expect(onCursorMove).toHaveBeenCalledExactlyOnceWith(ROW_INDEX)
	})

	it("leaves an already-selected row's selection and cursor alone (the bulk menu opens over the whole selection)", () => {
		const item = dirItem("target")
		const onCursorMove = vi.fn()
		const { container } = renderRow(item, true, onCursorMove)

		rightClick(container)

		expect(useDriveStore.getState().selectedItems).toEqual([])
		expect(onCursorMove).not.toHaveBeenCalled()
	})
})

describe("drag retarget", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: [...FAKE_FRAMES] })
		// jsdom has no 2D canvas; the chip is drawn only where there is one.
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
		stubHitTest()
	})

	afterEach(() => {
		endDrag()
		vi.useRealTimers()
	})

	it.each([
		["row", renderRow],
		["tile", renderTile]
	])("dragging an unselected %s moves the selection and the roving cursor/anchor to it", (_, renderCell) => {
		const item = dirItem("target")
		const onCursorMove = vi.fn()

		useDriveStore.setState({ selectedItems: [dirItem("other")] })
		renderCell(item, false, onCursorMove)
		pressOn(screen.getByRole("option"))

		expect(onCursorMove).not.toHaveBeenCalled()

		moveOver(null)

		expect(useDriveStore.getState().selectedItems).toEqual([item])
		expect(onCursorMove).toHaveBeenCalledExactlyOnceWith(ROW_INDEX)
	})

	it("dragging a selected row leaves the cursor alone", () => {
		const item = dirItem("target")
		const onCursorMove = vi.fn()

		useDriveStore.setState({ selectedItems: [item, dirItem("other")] })
		renderRow(item, true, onCursorMove)
		pressOn(screen.getByRole("option"))
		moveOver(null)

		expect(onCursorMove).not.toHaveBeenCalled()
	})
})

describe("New submenu", () => {
	function renderWith(item: DriveItem, variant: DriveRowProps["variant"], destinationActions: DriveRowProps["destinationActions"]) {
		return render(
			createElement(DriveRow, {
				...sharedProps(item, false, () => undefined),
				variant,
				destinationActions,
				start: 0,
				directorySize: undefined
			})
		)
	}

	// The entries' labels without the listing's key hints.
	function labels(): string[] {
		return screen.getAllByRole("menuitem").map(entry => {
			const label = entry.cloneNode(true) as HTMLElement

			for (const hint of label.querySelectorAll("[data-slot=menu-shortcut]")) {
				hint.remove()
			}

			return label.textContent.trim()
		})
	}

	it("sits under Open, beside Paste, on a directory row, and points each entry at that directory", async () => {
		const actions = { newDirectory: vi.fn(), newTextFile: vi.fn(), newOffice: vi.fn(), pickFiles: vi.fn(), pickDirectory: vi.fn() }
		const destinationActions = vi.fn(() => actions)
		const item = dirItem("target")
		const { container } = renderWith(item, "drive", destinationActions)

		rightClick(container)

		// No shortcut on the row's Paste: mod+v pastes into the listing on screen, not into this row.
		expect(labels().slice(0, 3)).toEqual(["Open", "New", "Paste"])

		const trigger = screen.getByRole("menuitem", { name: "New" })

		await act(async () => {
			trigger.focus()
			fireEvent.keyDown(trigger, { key: "ArrowRight" })
			await Promise.resolve()
		})
		fireEvent.click(screen.getByRole("menuitem", { name: "Upload files" }))

		expect(destinationActions).toHaveBeenCalledWith(item.data.uuid)
		expect(actions.pickFiles).toHaveBeenCalledOnce()
	})

	it("is absent where the directory can never be written into, and on files", () => {
		const destinationActions = vi.fn()

		for (const variant of ["favorites", "recents", "trash", "links", "sharedIn"] as const) {
			const { container } = renderWith(dirItem("target"), variant, destinationActions)

			rightClick(container)
			expect(labels()).not.toContain("New")
			cleanup()
		}

		const { container } = renderWith(fileItem(), "drive", destinationActions)

		rightClick(container)
		expect(labels()).not.toContain("New")
		expect(labels()).not.toContain("Paste")
	})
})

describe("Move submenu", () => {
	async function openMove(): Promise<HTMLElement> {
		const move = screen.getByRole("menuitem", { name: "Move" })

		await act(async () => {
			move.focus()
			fireEvent.keyDown(move, { key: "ArrowRight" })
			await Promise.resolve()
		})

		return move
	}

	it("the single-item menu offers Move as a submenu whose picker entry opens the move dialog for the item", async () => {
		const item = dirItem("target")
		const onItemAction = vi.fn()
		const { container } = render(
			createElement(DriveRow, {
				...sharedProps(item, false, () => undefined, { onDialogAction: onItemAction }),
				start: 0,
				directorySize: undefined
			})
		)

		rightClick(container)
		const move = await openMove()
		expect(move.getAttribute("aria-haspopup")).toBe("menu")

		fireEvent.click(screen.getByRole("menuitem", { name: /^Choose destination…\s*drive\.move$/ }))
		expect(onItemAction).toHaveBeenCalledExactlyOnceWith("move", [item], undefined)
	})

	it("the bulk menu offers the same submenu, its picker entry dispatching the bulk move", async () => {
		const item = dirItem("target")
		const onBulkAction = vi.fn()
		const { container } = render(
			createElement(DriveRow, {
				...sharedProps(item, true, () => undefined, { onDialogAction: onBulkAction }),
				start: 0,
				directorySize: undefined
			})
		)

		rightClick(container)
		const move = await openMove()
		expect(move.getAttribute("aria-haspopup")).toBe("menu")

		fireEvent.click(screen.getByRole("menuitem", { name: /^Choose destination…\s*drive\.move$/ }))
		expect(onBulkAction).toHaveBeenCalledExactlyOnceWith("move", [item, dirItem("other")], undefined)
	})

	// The ⋯ dropdown is mounted inside the row (unlike the context menu, a sibling of its trigger), so its
	// portaled popups' clicks bubble through the React tree into the row's own handlers.
	it("clicks and double-clicks inside the ⋯ dropdown's submenu never reach the row's own handlers", async () => {
		const item = dirItem("target")
		const onPointerSelect = vi.fn()
		const onOpen = vi.fn()
		render(
			createElement(DriveRow, {
				...sharedProps(item, false, () => undefined),
				onPointerSelect,
				onOpen,
				start: 0,
				directorySize: undefined
			})
		)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "More actions" }))
			await Promise.resolve()
		})
		// A click on an open submenu's trigger closes it again, so the trigger takes its clicks before it opens.
		const move = screen.getByRole("menuitem", { name: "Move" })
		fireEvent.click(move)
		fireEvent.doubleClick(move)
		await openMove()
		fireEvent.click(screen.getByText("Cloud Drive"))
		fireEvent.doubleClick(screen.getByText("Cloud Drive"))

		expect(onPointerSelect).not.toHaveBeenCalled()
		expect(onOpen).not.toHaveBeenCalled()
	})
})

describe("cut dimming", () => {
	function isDimmed(container: HTMLElement): boolean {
		return container.querySelector('[role="option"]')?.hasAttribute("data-cut") ?? false
	}

	it("dims a cut row and tile until the clipboard changes, and never a copied one", () => {
		const item = dirItem("target")
		const other = dirItem("other")
		const row = renderRow(item, false, () => undefined)
		const tile = renderTile(item, false, () => undefined)

		expect(isDimmed(row.container)).toBe(false)

		act(() => {
			useDriveClipboardStore.getState().set({ mode: "cut", items: [item] })
		})

		expect(isDimmed(row.container)).toBe(true)
		expect(isDimmed(tile.container)).toBe(true)

		act(() => {
			useDriveClipboardStore.getState().set({ mode: "cut", items: [other] })
		})

		expect(isDimmed(row.container)).toBe(false)

		act(() => {
			useDriveClipboardStore.getState().set({ mode: "copy", items: [item] })
		})

		expect(isDimmed(row.container)).toBe(false)
		expect(isDimmed(tile.container)).toBe(false)
	})
})

describe("row positioning and size", () => {
	it("places the row at the virtualizer offset and labels a directory with its resolved size", () => {
		const { container } = render(
			createElement(DriveRow, { ...sharedProps(dirItem("sized"), false, () => undefined), start: 120, directorySize: 4_096 })
		)
		const row = container.querySelector<HTMLElement>('[role="option"]')

		expect(row?.style.position).toBe("absolute")
		expect(row?.style.top).toBe("0px")
		expect(row?.style.left).toBe("0px")
		expect(row?.style.width).toBe("100%")
		expect(row?.style.transform).toBe("translateY(120px)")
		expect(row?.textContent).toContain("4 KiB")
	})

	it("leaves a pending directory's size blank", () => {
		const { container } = render(
			createElement(DriveRow, { ...sharedProps(dirItem("pending"), false, () => undefined), start: 0, directorySize: undefined })
		)

		expect(container.querySelector('[role="option"]')?.textContent).not.toContain("KiB")
	})
})

describe("touch", () => {
	function option(container: HTMLElement): HTMLElement {
		const row = container.querySelector<HTMLElement>('[role="option"]')

		if (!row) {
			throw new Error("no option row rendered")
		}

		return row
	}

	function renderCell(kind: "row" | "tile", props: Partial<DriveRowProps>) {
		const base = { ...sharedProps(dirItem("target"), false, () => undefined), ...props }

		return render(
			kind === "row" ? createElement(DriveRow, { ...base, start: 0, directorySize: undefined }) : createElement(DriveTile, base)
		)
	}

	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it.each(["row", "tile"] as const)("a %s reports a tap as touch, and a double tap never opens on top of it", kind => {
		const onPointerSelect = vi.fn<DriveRowProps["onPointerSelect"]>()
		const onOpen = vi.fn()
		const { container } = renderCell(kind, { onPointerSelect, onOpen })

		touchTap(option(container))
		touchTap(option(container))
		fireEvent.doubleClick(option(container), { detail: 2 })

		expect(onPointerSelect).toHaveBeenCalledTimes(2)
		expect(onPointerSelect.mock.calls.map(call => call[2])).toEqual(["touch", "touch"])
		expect(onOpen).not.toHaveBeenCalled()

		fireEvent.pointerDown(option(container), { pointerType: "mouse", pointerId: 2, isPrimary: true, button: 0 })
		fireEvent.click(option(container), { detail: 1 })
		fireEvent.doubleClick(option(container), { detail: 2 })

		expect(onPointerSelect.mock.calls[2]?.[2]).toBe("mouse")
		expect(onOpen).toHaveBeenCalledExactlyOnceWith(ROW_INDEX)
	})

	it.each(["row", "tile"] as const)("a %s long-press toggles the item like a Ctrl+click, with no menu and no click after it", kind => {
		const onPointerSelect = vi.fn()
		const onCursorMove = vi.fn()
		const other = dirItem("other")
		const { container } = renderCell(kind, { onPointerSelect, onCursorMove })

		useDriveStore.setState({ selectedItems: [other] })
		touchLongPress(option(container))

		expect(useDriveStore.getState().selectedItems.map(selected => selected.data.uuid)).toEqual([other.data.uuid, testUuid("target")])
		expect(onCursorMove).toHaveBeenCalledExactlyOnceWith(ROW_INDEX)
		expect(onPointerSelect).not.toHaveBeenCalled()
		expect(screen.queryByRole("menu")).toBeNull()
	})
})
