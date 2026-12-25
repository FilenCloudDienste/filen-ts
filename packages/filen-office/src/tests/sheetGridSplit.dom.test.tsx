// @vitest-environment happy-dom
import { act } from "react"
import { describe, expect, it } from "vitest"
import type { GridView } from "../react/sheet/view"
import { mountGrid, pointer, registerSheetGridDom, settleGrid, type MountedGrid } from "./sheetGridDomFixtures.dom"
import { buildFixture } from "./sheetSessionFixtures"

// A split window in the grid: the top pane starts at its own first row and scrolls on its own under the wheel, the
// bottom pane from the split's first row, either pane anywhere in the sheet; revealing a row above both panes moves
// the top pane alone.

registerSheetGridDom()

// Split 1500 twips (100 px) below the cells' top, the bottom pane from row 31.
const SPLIT = buildFixture({
	sheets: [
		{
			name: "One",
			body: '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1500" topLeftCell="A31" activePane="bottomLeft"/><selection pane="bottomLeft" activeCell="A31" sqref="A31"/></sheetView></sheetViews><sheetData/>'
		}
	]
})

function view(grid: MountedGrid): GridView {
	const current = grid.handle.renderer.currentView()

	if (current === null) throw new Error("no view")

	return current
}

function wheel(grid: MountedGrid, clientY: number, deltaY: number): void {
	const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY })

	// happy-dom's WheelEvent leaves out the mouse fields of its init.
	Object.defineProperty(event, "clientX", { value: 200 })
	Object.defineProperty(event, "clientY", { value: clientY })
	act(() => {
		grid.scroller.dispatchEvent(event)
	})
	grid.paint()
}

describe("a split window in the grid", () => {
	it("starts each pane at its own first row and scrolls the top pane alone under the wheel", async () => {
		const grid = await mountGrid({ bytes: SPLIT })
		const rows = view(grid).rows
		const rowHeight = rows.axis.size(0)

		expect(rows.split).toBe(true)
		expect(rows.frozenFirst).toBe(0)
		expect(rows.frozenSize).toBe(100)
		expect(rows.first).toBe(30)

		// A wheel over the top pane moves it by whole rows; the bottom pane keeps its first row.
		wheel(grid, rows.header + 10, rowHeight * 3)

		const moved = view(grid).rows

		expect(moved.frozenFirst).toBe(3)
		expect(moved.first).toBe(30)

		// Revealing a row above the top pane brings it in there.
		act(() => {
			grid.handle.renderer.reveal({ row: 1, col: 0 })
		})
		await settleGrid()
		expect(view(grid).rows.frozenFirst).toBe(1)
		expect(view(grid).rows.first).toBe(30)

		// The top pane scrolled past the bottom pane's rows leaves the bottom pane where it is.
		wheel(grid, rows.header + 10, rowHeight * 40)

		const past = view(grid).rows

		expect(past.frozenFirst).toBe(41)
		expect(past.first).toBe(30)
	})

	it("drags within the top pane without scrolling the bottom one, which a drag from it scrolls to its start", async () => {
		const grid = await mountGrid({ bytes: SPLIT })
		const rows = view(grid).rows
		const at = (y: number, x = 200) => ({ clientX: x, clientY: y })
		const frames = async (count: number): Promise<void> => {
			for (let k = 0; k < count; k++)
				await act(() => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))))
		}

		pointer(grid.scroller, "pointerdown", at(rows.header + 10))
		pointer(grid.scroller, "pointermove", { ...at(rows.header + 50), buttons: 1 })
		await frames(4)
		pointer(grid.scroller, "pointerup", at(rows.header + 50))

		expect(grid.model.getSnapshot().selection.ranges).toEqual([expect.objectContaining({ startRow: 0, endRow: 2 })])
		expect(view(grid).rows.first).toBe(30)

		pointer(grid.scroller, "pointerdown", at(rows.header + rows.frozenSize + 10))
		pointer(grid.scroller, "pointermove", { ...at(rows.header + 50), buttons: 1 })
		await frames(60)
		pointer(grid.scroller, "pointerup", at(rows.header + 50))

		expect(view(grid).rows.scroll).toBe(0)
		// The top pane's row under the pointer.
		expect(grid.model.getSnapshot().selection.ranges).toEqual([expect.objectContaining({ startRow: 2, endRow: 30 })])
	})

	it("joins the panes again when the split goes, the sheet going on from the bottom pane", async () => {
		const grid = await mountGrid({ bytes: SPLIT, forwardEvents: true })
		const sheet = grid.model.getSnapshot().sheet

		await act(async () => {
			await grid.model.intent()
			await grid.model.command({ type: "view.split", sheet, x: 0, y: 0 })
		})
		await settleGrid()
		grid.paint()

		const rows = view(grid).rows

		expect(rows.split).toBe(false)
		expect(rows.frozenSize).toBe(0)
		expect(rows.first).toBe(30)
	})
})
