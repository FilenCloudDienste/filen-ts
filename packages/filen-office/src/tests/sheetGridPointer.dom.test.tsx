// @vitest-environment happy-dom
import { act } from "react"
import { describe, expect, it, vi } from "vitest"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../core/sheet/protocol"
import type { GridSelection, SheetCellPointer, SheetGridProps } from "../react/sheet/index"
import type { GridView } from "../react/sheet/view"
import { type MountedGrid, key, mountGrid, pointer, registerSheetGridDom, settleGrid } from "./sheetGridDomFixtures.dom"
import { sheetBody } from "./sheetKeysFixtures"
import { buildFixture } from "./sheetSessionFixtures"

// What a mouse press means on the grid: a merge is its first cell wherever it is pressed, a Mac's Control+click is the
// secondary one, a header drag keeps the ranges its press kept, Shift keeps the active cell in the selection, and a drag
// scrolls towards the start only from the scrolled part, staying on the frozen panes it began in.

registerSheetGridDom()

async function mount(body: string, props: Partial<SheetGridProps> = {}): Promise<MountedGrid> {
	return await mountGrid({
		bytes: buildFixture({ sheets: [{ name: "One", body }] }),
		recordCommands: true,
		props: { mac: false, ...props }
	})
}

function viewOf({ handle }: MountedGrid): GridView {
	const view = handle.renderer.currentView()

	if (view === null) throw new Error("no view")

	return view
}

interface At {
	readonly clientX: number
	readonly clientY: number
}

// `at`: how far into the cell's (or its merge's) box, as a share of its size.
function inCell({ handle }: MountedGrid, row: number, col: number, at = 0.5): At {
	const box = handle.cellRect({ row, col })

	if (box === null) throw new Error("off screen")

	return { clientX: box.x + box.width * at, clientY: box.y + box.height / 2 }
}

function click(grid: MountedGrid, at: At, init: PointerEventInit = {}): void {
	pointer(grid.scroller, "pointerdown", { ...at, ...init })
	pointer(grid.scroller, "pointerup", { ...at, ...init })
}

function doubleClick(grid: MountedGrid, at: At): void {
	click(grid, at)
	click(grid, at)
	act(() => {
		grid.scroller.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, ...at }))
	})
}

async function frames(count: number): Promise<void> {
	for (let k = 0; k < count; k++) await act(() => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))))
}

// "title" over A1:C1, "x" in E3.
const MERGED = `${sheetBody([["title"], [1], [null, null, null, null, "x"]])}<mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells>`

describe("a merged cell under the pointer", () => {
	it("is its first cell for a click anywhere in it, a jitter while pressed, and Ctrl+click", async () => {
		const grid = await mount(MERGED)
		const { model, scroller } = grid
		const box = grid.handle.cellRect({ row: 0, col: 0 })

		expect(box?.width).toBeGreaterThan(150)

		pointer(scroller, "pointerdown", inCell(grid, 0, 0))
		pointer(scroller, "pointermove", { ...inCell(grid, 0, 0, 0.9), buttons: 1 })
		pointer(scroller, "pointerup", inCell(grid, 0, 0, 0.9))

		expect(model.getSnapshot().selection).toEqual({
			active: { row: 0, col: 0 },
			anchor: { row: 0, col: 0 },
			focus: { row: 0, col: 0 },
			ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 2 }]
		})
		expect(model.getSnapshot().active.text).toBe("title")

		// One cell: Enter leaves it.
		key(scroller, { key: "Enter", code: "Enter" })
		expect(model.getSnapshot().selection.active).toEqual({ row: 1, col: 0 })

		click(grid, inCell(grid, 0, 0, 0.9), { ctrlKey: true })
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 0 })
		expect(model.getSnapshot().selection.ranges).toHaveLength(2)
	})

	it("edits what the merge shows on a double-click on a covered cell", async () => {
		const activated: unknown[] = []
		const grid = await mount(MERGED, {
			onCellActivate: point => {
				activated.push(point)

				return false
			}
		})

		doubleClick(grid, inCell(grid, 0, 0))

		expect(activated).toEqual([{ row: 0, col: 0 }])
		expect(grid.model.getSnapshot().editing).toMatchObject({ row: 0, col: 0, text: "title" })
	})

	it("is told once to extensions as its first cell: a hover, a press, and the cells a taken press passes", async () => {
		const heard: SheetCellPointer[] = []
		const moved: unknown[] = []
		const grid = await mount(MERGED, {
			extensions: [
				{
					id: "point",
					pointer: event => {
						heard.push(event)

						return event.kind === "down" ? { move: point => moved.push(point), end: () => undefined } : undefined
					}
				}
			]
		})
		const { scroller } = grid

		pointer(scroller, "pointermove", { ...inCell(grid, 0, 0, 0.9), buttons: 0 })
		pointer(scroller, "pointermove", { ...inCell(grid, 0, 0), buttons: 0 })
		expect(heard).toEqual([expect.objectContaining({ kind: "hover", row: 0, col: 0 })])

		pointer(scroller, "pointerdown", inCell(grid, 0, 0))
		expect(heard.at(-1)).toMatchObject({ kind: "down", row: 0, col: 0 })

		pointer(scroller, "pointermove", { ...inCell(grid, 0, 0, 0.9), buttons: 1 })
		expect(moved).toEqual([])

		pointer(scroller, "pointermove", { ...inCell(grid, 2, 4), buttons: 1 })
		pointer(scroller, "pointermove", { ...inCell(grid, 0, 0, 0.9), buttons: 1 })
		expect(moved).toEqual([
			{ row: 2, col: 4 },
			{ row: 0, col: 0 }
		])
	})
})

describe("a drag onto a merge", () => {
	// A5:C5 and A41:C41 merged.
	const TOTALS = `${sheetBody([[1]])}<mergeCells count="2"><mergeCell ref="A5:C5"/><mergeCell ref="A41:C41"/></mergeCells>`

	it("tells an extension the pointer's own cell", async () => {
		const moved: unknown[] = []
		const grid = await mount(TOTALS, {
			extensions: [
				{
					id: "point",
					pointer: event => (event.kind === "down" ? { move: point => moved.push(point), end: () => undefined } : undefined)
				}
			]
		})

		pointer(grid.scroller, "pointerdown", inCell(grid, 0, 3))
		pointer(grid.scroller, "pointermove", { ...inCell(grid, 4, 0, 0.9), buttons: 1 })
		expect(moved).toEqual([{ row: 4, col: 2 }])
	})

	it("runs to the pointer's own cell, where Shift and an arrow go on", async () => {
		const grid = await mount(TOTALS)
		const { model, scroller } = grid
		const range = { startRow: 0, startCol: 0, endRow: 3, endCol: 2 }

		pointer(scroller, "pointerdown", inCell(grid, 0, 0))
		pointer(scroller, "pointermove", { ...inCell(grid, 4, 0, 0.9), buttons: 1 })
		pointer(scroller, "pointerup", inCell(grid, 4, 0, 0.9))
		expect(model.getSnapshot().selection.ranges).toEqual([{ ...range, endRow: 4 }])
		key(scroller, { key: "ArrowUp", code: "ArrowUp", shiftKey: true })
		expect(model.getSnapshot().selection.ranges).toEqual([range])

		click(grid, inCell(grid, 0, 0))
		click(grid, inCell(grid, 4, 0, 0.9), { shiftKey: true })
		key(scroller, { key: "ArrowUp", code: "ArrowUp", shiftKey: true })
		expect(model.getSnapshot().selection.ranges).toEqual([range])
	})

	it("leaves the merge's other columns out again once it scrolled back past it", async () => {
		const grid = await mount(TOTALS)
		const { model, scroller } = grid
		const at = inCell(grid, 5, 2)
		const range = () => model.getSnapshot().selection.ranges[0]
		const due: FrameRequestCallback[] = []
		// The pointer held past an edge for a frame, the sheet scrolled on by hand meanwhile.
		const held = (clientY: number, by: number): void => {
			pointer(scroller, "pointermove", { ...at, clientY, buttons: 1 })
			act(() => {
				grid.handle.renderer.scrollBy(0, by)

				for (const callback of due.splice(0)) callback(0)
			})
		}

		vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(callback => due.push(callback))

		pointer(scroller, "pointerdown", at)
		held(viewOf(grid).height + 1, 0)
		held(viewOf(grid).height + 1, (40 - viewOf(grid).rows.last) * 20)
		expect(range()).toMatchObject({ startRow: 5, startCol: 0, endRow: 40, endCol: 2 })

		held(-1, -100)
		expect(range()?.endRow).toBeGreaterThan(5)
		expect(range()?.endRow).toBeLessThan(40)
		expect(range()).toMatchObject({ startCol: 2, endCol: 2 })
		pointer(scroller, "pointerup", { ...at, clientY: -1 })
	})
})

describe("Shift+click on a header", () => {
	it("keeps the ranges selected before it as the pointer moves", async () => {
		const grid = await mount(sheetBody([[1, 2, 3]]))
		const { model, scroller } = grid
		const view = viewOf(grid)
		const col = (at: number): At => ({ clientX: inCell(grid, 0, at).clientX, clientY: view.rows.header / 2 })
		const row = (at: number): At => ({ clientX: view.cols.header / 2, clientY: inCell(grid, at, 0).clientY })

		for (const [header, axis] of [
			[col, "Col"],
			[row, "Row"]
		] as const) {
			const spans = (): number[][] => model.getSnapshot().selection.ranges.map(range => [range[`start${axis}`], range[`end${axis}`]])

			click(grid, header(0))
			click(grid, header(2), { ctrlKey: true })
			pointer(scroller, "pointerdown", { ...header(4), shiftKey: true })
			pointer(scroller, "pointermove", { ...header(4), clientX: header(4).clientX + 1, shiftKey: true, buttons: 1 })
			expect(spans()).toEqual([
				[0, 0],
				[2, 4]
			])

			pointer(scroller, "pointermove", { ...header(5), shiftKey: true, buttons: 1 })
			pointer(scroller, "pointerup", header(5))
			expect(spans()).toEqual([
				[0, 0],
				[2, 5]
			])
		}
	})
})

describe("Shift with the pointer after the active cell moved off the anchor", () => {
	const down = (active: number): GridSelection => ({
		active: { row: active, col: 0 },
		anchor: { row: 0, col: 0 },
		focus: { row: 7, col: 0 },
		ranges: [{ startRow: 0, startCol: 0, endRow: 7, endCol: 0 }]
	})

	it("keeps the active cell in the selection wherever a press on a cell is dragged", async () => {
		const grid = await mount(sheetBody([[1, 2, 3]]))
		const { model, scroller } = grid
		const rows = (): number[][] => model.getSnapshot().selection.ranges.map(range => [range.startRow, range.endRow])

		act(() => model.select(down(4)))
		pointer(scroller, "pointerdown", { ...inCell(grid, 6, 0), shiftKey: true })
		expect(rows()).toEqual([[0, 6]])

		pointer(scroller, "pointermove", { ...inCell(grid, 2, 0), shiftKey: true, buttons: 1 })
		expect(rows()).toEqual([[2, 4]])

		// Back past the active cell, the range goes from the anchor again.
		pointer(scroller, "pointermove", { ...inCell(grid, 5, 0), shiftKey: true, buttons: 1 })
		expect(rows()).toEqual([[0, 5]])

		pointer(scroller, "pointermove", { ...inCell(grid, 1, 0), shiftKey: true, buttons: 1 })
		pointer(scroller, "pointerup", inCell(grid, 1, 0))
		expect(rows()).toEqual([[1, 4]])
		expect(model.getSnapshot().selection.active).toEqual({ row: 4, col: 0 })
	})

	it("keeps it in the rows or columns a press on a header takes and is dragged over", async () => {
		const grid = await mount(sheetBody([[1, 2, 3]]))
		const { model, scroller } = grid
		const view = viewOf(grid)
		const row = (at: number): At => ({ clientX: view.cols.header / 2, clientY: inCell(grid, at, 0).clientY })
		const col = (at: number): At => ({ clientX: inCell(grid, 0, at).clientX, clientY: view.rows.header / 2 })
		const range = (): SheetRange | undefined => model.getSnapshot().selection.ranges[0]

		act(() => model.select(down(7)))
		pointer(scroller, "pointerdown", { ...row(2), shiftKey: true })
		expect(range()).toEqual({ startRow: 2, startCol: 0, endRow: 7, endCol: SHEET_MAX_COLS - 1 })

		pointer(scroller, "pointermove", { ...row(9), shiftKey: true, buttons: 1 })
		expect(range()).toMatchObject({ startRow: 0, endRow: 9 })

		pointer(scroller, "pointermove", { ...row(4), shiftKey: true, buttons: 1 })
		pointer(scroller, "pointerup", row(4))
		expect(range()).toMatchObject({ startRow: 4, endRow: 7 })
		expect(model.getSnapshot().selection.active).toEqual({ row: 7, col: 0 })

		act(() =>
			model.select({
				active: { row: 0, col: 4 },
				anchor: { row: 0, col: 0 },
				focus: { row: 0, col: 4 },
				ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 4 }]
			})
		)
		click(grid, col(2), { shiftKey: true })
		expect(range()).toEqual({ startRow: 0, startCol: 2, endRow: SHEET_MAX_ROWS - 1, endCol: 4 })
	})
})

describe("Control+click on a Mac", () => {
	it("is the secondary click: it keeps a selection it lands in, takes the cell or column it lands on otherwise, and drags nothing", async () => {
		const grid = await mount(sheetBody([[1, 2, 3]]), { mac: true })
		const { model, scroller } = grid
		const held = [{ startRow: 0, startCol: 0, endRow: 1, endCol: 2 }]

		pointer(scroller, "pointerdown", inCell(grid, 0, 0))
		pointer(scroller, "pointermove", { ...inCell(grid, 1, 2), buttons: 1 })
		pointer(scroller, "pointerup", inCell(grid, 1, 2))

		click(grid, inCell(grid, 1, 1), { ctrlKey: true })
		expect(model.getSnapshot().selection.ranges).toEqual(held)

		// On the border no drag starts either.
		pointer(scroller, "pointerdown", { ...inCell(grid, 1, 2, 0.99), ctrlKey: true })
		pointer(scroller, "pointermove", { ...inCell(grid, 4, 4), ctrlKey: true, buttons: 1 })
		pointer(scroller, "pointerup", { ...inCell(grid, 4, 4), ctrlKey: true })
		await settleGrid()
		expect(grid.commands).toEqual([])
		expect(model.getSnapshot().selection.ranges).toEqual(held)

		click(grid, inCell(grid, 5, 4), { ctrlKey: true })
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 5, startCol: 4, endRow: 5, endCol: 4 }])

		click(grid, { clientX: inCell(grid, 0, 1).clientX, clientY: viewOf(grid).rows.header / 2 }, { ctrlKey: true })
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 1, endRow: SHEET_MAX_ROWS - 1, endCol: 1 }])

		// Command adds a range.
		click(grid, inCell(grid, 5, 4), { metaKey: true })
		expect(model.getSnapshot().selection.ranges).toHaveLength(2)
	})

	it("starts no fill from the handle", async () => {
		const grid = await mount(sheetBody([[1]]), { mac: true })
		const fill = grid.sheet.querySelector(".fo-sheet-fill-handle") as Element

		pointer(fill, "pointerdown", { ...inCell(grid, 0, 0, 1), ctrlKey: true })
		pointer(fill, "pointermove", { ...inCell(grid, 3, 0), ctrlKey: true, buttons: 1 })
		pointer(fill, "pointerup", { ...inCell(grid, 3, 0), ctrlKey: true })
		await settleGrid()

		expect(grid.commands).toEqual([])
	})
})

// Two rows and one column frozen, the scrolled part away from its start.
const FROZEN =
	'<sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="2" topLeftCell="B3" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>' +
	sheetBody([
		["a", "b", "c", "d", "e"],
		[1, 2, 3, 4, 5]
	])

async function scrolled(body = FROZEN, dx = 0, dy = 300, props: Partial<SheetGridProps> = {}): Promise<MountedGrid> {
	const grid = await mount(body, props)

	act(() => grid.handle.renderer.scrollBy(dx, dy))
	grid.paint()
	await settleGrid()

	return grid
}

describe("a drag at the edge of the scrolled part", () => {
	it("stays in the frozen row it began in, the sheet where it is", async () => {
		const grid = await scrolled()
		const { model, scroller } = grid
		const top = viewOf(grid).rows.scroll

		expect(top).toBe(300)

		pointer(scroller, "pointerdown", inCell(grid, 0, 1))
		pointer(scroller, "pointermove", { ...inCell(grid, 0, 3), buttons: 1 })
		await frames(4)
		pointer(scroller, "pointerup", inCell(grid, 0, 3))

		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 1, endRow: 0, endCol: 3 }])
		expect(viewOf(grid).rows.scroll).toBe(top)
	})

	it("fills, and moves by the border, within the frozen row", async () => {
		const grid = await scrolled()
		const { commands, handle, scroller, sheet } = grid
		const top = viewOf(grid).rows.scroll

		click(grid, inCell(grid, 0, 1))
		grid.paint()

		const fill = sheet.querySelector(".fo-sheet-fill-handle") as Element
		const box = handle.cellRect({ row: 0, col: 1 }) as { x: number; y: number; width: number; height: number }

		pointer(fill, "pointerdown", { clientX: box.x + box.width, clientY: box.y + box.height })
		pointer(fill, "pointermove", { ...inCell(grid, 0, 3), buttons: 1 })
		await frames(4)
		pointer(fill, "pointerup", inCell(grid, 0, 3))
		await settleGrid()

		expect(commands.at(-1)).toMatchObject({ type: "fill.auto", target: { startRow: 0, startCol: 1, endRow: 0, endCol: 3 } })

		click(grid, inCell(grid, 1, 1))
		pointer(scroller, "pointerdown", inCell(grid, 1, 1, 0.99))
		pointer(scroller, "pointermove", { ...inCell(grid, 1, 4), buttons: 1 })
		await frames(4)
		pointer(scroller, "pointerup", inCell(grid, 1, 4))
		await settleGrid()

		expect(commands.at(-1)).toMatchObject({ type: "cells.move", to: { row: 1, col: 4 } })
		expect(viewOf(grid).rows.scroll).toBe(top)
	})

	it("from the scrolled part scrolls back to its start, then takes the frozen cell under a still pointer and rests", async () => {
		const grid = await scrolled(FROZEN, 0, 30)
		const { model, scroller } = grid

		pointer(scroller, "pointerdown", inCell(grid, 8, 2))
		pointer(scroller, "pointermove", { ...inCell(grid, 1, 2), buttons: 1 })
		// Still scrolling: the first scrolled row, not the frozen one.
		expect(model.getSnapshot().selection.focus.row).toBeGreaterThan(1)

		await frames(30)

		expect(viewOf(grid).rows.scroll).toBe(0)
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 1, startCol: 2, endRow: 8, endCol: 2 }])

		const settled = model.getSnapshot()

		await frames(4)
		expect(model.getSnapshot()).toBe(settled)

		// Over the header strip: the first row.
		pointer(scroller, "pointermove", { clientX: inCell(grid, 1, 2).clientX, clientY: 5, buttons: 1 })
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 2, endRow: 8, endCol: 2 }])
		pointer(scroller, "pointerup", { clientX: inCell(grid, 1, 2).clientX, clientY: 5 })
	})

	it("scrolls on past the bottom and the right from a frozen pane too", async () => {
		const grid = await scrolled(FROZEN, 0, 0)
		const { model, scroller } = grid
		const before = viewOf(grid)
		const due: FrameRequestCallback[] = []

		// It scrolls for as long as the pointer is held there: run by hand.
		vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(callback => due.push(callback))
		pointer(scroller, "pointerdown", inCell(grid, 0, 0))
		pointer(scroller, "pointermove", { clientX: 860, clientY: 460, buttons: 1 })

		for (let k = 0; k < 6; k++)
			act(() => {
				for (const callback of due.splice(0)) callback(0)
			})

		const after = viewOf(grid)

		pointer(scroller, "pointerup", { clientX: 860, clientY: 460 })

		expect(after.rows.scroll).toBeGreaterThan(before.rows.scroll)
		expect(after.cols.scroll).toBeGreaterThan(before.cols.scroll)
		expect(model.getSnapshot().selection.focus).toEqual({ row: after.rows.last, col: after.cols.last })
	})

	it("scrolls back towards column A in a right-to-left sheet", async () => {
		const grid = await scrolled(
			`<sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews>${sheetBody([[1, 2, 3]])}`,
			200,
			0
		)
		const { model, scroller } = grid
		const from = viewOf(grid).cols.first + 3

		pointer(scroller, "pointerdown", inCell(grid, 2, from))
		// Past the row header, at the right.
		pointer(scroller, "pointermove", { clientX: 830, clientY: inCell(grid, 2, from).clientY, buttons: 1 })
		await frames(40)
		pointer(scroller, "pointerup", { clientX: 830, clientY: inCell(grid, 2, from).clientY })

		expect(viewOf(grid).cols.scroll).toBe(0)
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 2, startCol: 0, endRow: 2, endCol: from }])
	})

	it("over the headers selects once for each header reached, and scrolls along its axis alone", async () => {
		const grid = await scrolled()
		const { model, scroller } = grid
		const header = viewOf(grid).rows.header / 2
		const top = viewOf(grid).rows.scroll

		pointer(scroller, "pointerdown", { clientX: inCell(grid, 0, 1).clientX, clientY: header })
		pointer(scroller, "pointermove", { clientX: inCell(grid, 0, 2).clientX, clientY: header, buttons: 1 })

		const held = model.getSnapshot()

		expect(held.selection.ranges).toEqual([{ startRow: 0, startCol: 1, endRow: SHEET_MAX_ROWS - 1, endCol: 2 }])

		await frames(4)
		pointer(scroller, "pointermove", { clientX: inCell(grid, 0, 2).clientX + 1, clientY: header, buttons: 1 })
		await frames(2)

		expect(model.getSnapshot()).toBe(held)
		expect(viewOf(grid).rows.scroll).toBe(top)
		pointer(scroller, "pointerup", { clientX: inCell(grid, 0, 2).clientX, clientY: header })

		// Over the frozen row headers.
		const side = viewOf(grid).cols.header / 2

		pointer(scroller, "pointerdown", { clientX: side, clientY: inCell(grid, 0, 0).clientY })
		pointer(scroller, "pointermove", { clientX: side, clientY: inCell(grid, 1, 0).clientY, buttons: 1 })
		await frames(4)

		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 0, endRow: 1, endCol: SHEET_MAX_COLS - 1 }])
		expect(viewOf(grid).rows.scroll).toBe(top)
		pointer(scroller, "pointerup", { clientX: side, clientY: inCell(grid, 1, 0).clientY })
	})
})

describe("the selection's border on a grid zoomed out", () => {
	it("leaves the cell's middle and the next cell to selecting", async () => {
		const grid = await mount(sheetBody([[1], [2], [3], [4], [5], [6]]))
		const { model, scroller } = grid

		act(() => model.setZoom(25))
		grid.paint()
		await settleGrid()
		click(grid, inCell(grid, 4, 0))

		pointer(scroller, "pointerdown", inCell(grid, 4, 0))
		pointer(scroller, "pointermove", { ...inCell(grid, 19, 3), buttons: 1 })
		pointer(scroller, "pointerup", inCell(grid, 19, 3))
		await settleGrid()

		expect(grid.commands).toEqual([])
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 4, startCol: 0, endRow: 19, endCol: 3 }])

		click(grid, inCell(grid, 4, 0))
		click(grid, inCell(grid, 5, 0))
		expect(model.getSnapshot().selection.active).toEqual({ row: 5, col: 0 })
	})
})
