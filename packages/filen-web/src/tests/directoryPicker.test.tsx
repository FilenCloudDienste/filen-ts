// @vitest-environment jsdom

// The drive pickers' shared list: each directory opens at its top, and a directory row opens on a tap or an activation
// without a pointer, while a mouse needs the double click.
import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react"
import type { UseQueryResult } from "@tanstack/react-query"
import type { Dir, UuidStr } from "@filen/sdk-rs"
import "@/lib/i18n"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import { PICKER_ROW_HEIGHT, PickerDirectoryRow, PickerListShell } from "@/features/drive/components/directoryPicker"
import { DriveFilePickerList } from "@/features/drive/components/driveFilePickerDialog"
import { mockViewportHeight } from "@/tests/support/viewport"

type DirectoryItem = Extract<DriveItem, { type: "directory" }>

function dir(name: string): DirectoryItem {
	const item = narrowItem({
		uuid: name as UuidStr,
		parent: "parent" as UuidStr,
		color: "default",
		timestamp: 0n,
		favorited: false,
		meta: { type: "decoded", data: { name } }
	} satisfies Dir)

	if (item.type !== "directory") {
		throw new Error("not a directory")
	}

	return item
}

function level(prefix: string): DirectoryItem[] {
	return Array.from({ length: 200 }, (_, index) => dir(`${prefix}-${String(index)}`))
}

function listing(data: DriveItem[]): UseQueryResult<DriveItem[]> {
	return { status: "success", data } as unknown as UseQueryResult<DriveItem[]>
}

beforeEach(() => {
	mockViewportHeight(element => element.classList.contains("overflow-y-auto"), 400)
})

afterEach(cleanup)

describe("the scroll position", () => {
	function shell(directory: string | null, rows: DirectoryItem[]) {
		return (
			<PickerListShell
				directory={directory}
				listingQuery={listing(rows)}
				count={rows.length}
				rowKey={index => rows[index]?.data.uuid ?? String(index)}
				renderRow={index => <button type="button">{rows[index]?.data.uuid}</button>}
			/>
		)
	}

	function files(directory: string | null, rows: DirectoryItem[]) {
		return (
			<DriveFilePickerList
				directory={directory}
				listingQuery={listing(rows)}
				rows={rows}
				pending={null}
				onDescend={vi.fn()}
				onPick={vi.fn()}
			/>
		)
	}

	function scrollBox(container: HTMLElement): HTMLElement {
		const box = container.querySelector<HTMLElement>(".overflow-y-auto")

		if (box === null) {
			throw new Error("no scroll box")
		}

		return box
	}

	it.each([
		["the directory list", shell],
		["the file list", files]
	])("starts at the top in another directory already listed, in %s", (_, list) => {
		const { container, rerender } = render(list(null, level("root")))

		scrollBox(container).scrollTop = 100 * PICKER_ROW_HEIGHT
		fireEvent.scroll(scrollBox(container))
		expect(screen.queryByRole("button", { name: "root-100" })).not.toBeNull()

		rerender(list("child", level("child")))

		expect(scrollBox(container).scrollTop).toBe(0)
		expect(screen.queryByRole("button", { name: "child-0" })).not.toBeNull()
		expect(screen.queryByRole("button", { name: "child-100" })).toBeNull()
	})

	it("stays when the open directory is listed again", () => {
		const { container, rerender } = render(shell("child", level("child")))

		scrollBox(container).scrollTop = 100 * PICKER_ROW_HEIGHT
		fireEvent.scroll(scrollBox(container))
		rerender(shell("child", [...level("child"), dir("child-new")]))

		expect(scrollBox(container).scrollTop).toBe(100 * PICKER_ROW_HEIGHT)
		expect(screen.queryByRole("button", { name: "child-100" })).not.toBeNull()
	})
})

describe("PickerDirectoryRow", () => {
	// Every level holds one directory and is already listed: a descend shows the next one in the same place at once.
	function Levels({ onDescend }: { onDescend: (uuid: string) => void }) {
		const [depth, setDepth] = useState(0)
		const directory = dir(`level-${String(depth)}`)

		return (
			<PickerDirectoryRow
				key={directory.data.uuid}
				directory={directory}
				disabled={false}
				onDescend={uuid => {
					onDescend(uuid)
					setDepth(depth + 1)
				}}
			/>
		)
	}

	function renderLevels() {
		const onDescend = vi.fn<(uuid: string) => void>()

		render(<Levels onDescend={onDescend} />)

		return onDescend
	}

	let now = 0

	beforeEach(() => {
		// Past the last tap of the test before.
		now += 10_000
	})

	function dispatch(event: Event): void {
		Object.defineProperty(event, "timeStamp", { value: now })
		fireEvent(screen.getByRole("button"), event)
	}

	// The `detail`th press in a row, on whatever row is there by now, as the browser dispatches it.
	function press(pointerType: string, detail: number): void {
		dispatch(new PointerEvent("pointerdown", { bubbles: true, pointerType }))
		now += 60
		dispatch(new PointerEvent("pointerup", { bubbles: true, pointerType }))
		dispatch(new MouseEvent("click", { bubbles: true, detail }))
	}

	it("opens on one tap", () => {
		const onDescend = renderLevels()

		press("touch", 1)

		expect(onDescend).toHaveBeenCalledExactlyOnceWith("level-0")
	})

	it("takes the pointer type from the click where no press reached the row", () => {
		const onDescend = renderLevels()

		dispatch(new PointerEvent("click", { bubbles: true, detail: 1, pointerType: "touch" }))

		expect(onDescend).toHaveBeenCalledExactlyOnceWith("level-0")
	})

	it("opens one level on a double tap", () => {
		const onDescend = renderLevels()

		press("touch", 1)
		now += 100
		press("touch", 2)
		fireEvent.doubleClick(screen.getByRole("button"), { detail: 2 })

		expect(onDescend).toHaveBeenCalledExactlyOnceWith("level-0")
	})

	it("opens one level on a double tap whose taps both report detail 1 (iOS), and the next on a later tap", () => {
		const onDescend = renderLevels()

		press("touch", 1)
		now += 300
		press("touch", 1)
		fireEvent.doubleClick(screen.getByRole("button"), { detail: 2 })
		expect(onDescend).toHaveBeenCalledExactlyOnceWith("level-0")

		now += 100
		press("touch", 1)
		expect(onDescend).toHaveBeenCalledTimes(2)
		expect(onDescend).toHaveBeenLastCalledWith("level-1")
	})

	it("opens on a click without a pointer (Space, a screen reader), also after a mouse press", () => {
		const onDescend = renderLevels()

		press("mouse", 1)
		fireEvent.click(screen.getByRole("button"), { detail: 0 })

		expect(onDescend).toHaveBeenCalledExactlyOnceWith("level-0")
	})

	it("opens on a screen reader's click that reports detail 1 and no pointer type (Firefox), also after a mouse press", () => {
		const onDescend = renderLevels()

		dispatch(new PointerEvent("click", { bubbles: true, detail: 1, pointerType: "" }))
		expect(onDescend).toHaveBeenCalledExactlyOnceWith("level-0")

		press("mouse", 1)
		expect(onDescend).toHaveBeenCalledTimes(1)

		dispatch(new PointerEvent("click", { bubbles: true, detail: 1, pointerType: "" }))
		expect(onDescend).toHaveBeenCalledTimes(2)
		expect(onDescend).toHaveBeenLastCalledWith("level-1")
	})

	it("only focuses on a mouse click, and opens one level on a double click", () => {
		const onDescend = renderLevels()

		press("mouse", 1)
		expect(onDescend).not.toHaveBeenCalled()

		press("mouse", 2)
		fireEvent.doubleClick(screen.getByRole("button"), { detail: 2 })
		expect(onDescend).toHaveBeenCalledExactlyOnceWith("level-0")
	})

	it("keeps Enter from also clicking", () => {
		const onDescend = renderLevels()
		const enter = createEvent.keyDown(screen.getByRole("button"), { key: "Enter" })

		fireEvent(screen.getByRole("button"), enter)

		expect(enter.defaultPrevented).toBe(true)
		expect(onDescend).toHaveBeenCalledExactlyOnceWith("level-0")
	})
})
