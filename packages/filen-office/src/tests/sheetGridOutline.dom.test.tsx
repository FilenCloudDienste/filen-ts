// @vitest-environment happy-dom
import { act } from "react"
import { describe, expect, it } from "vitest"
import { mountGrid, registerSheetGridDom } from "./sheetGridDomFixtures.dom"
import { buildFixture } from "./sheetSessionFixtures"

// The outline bar on a mounted grid: a sheet without headings keeps a blank band only for the level buttons, which
// takes no press, and a view-only grid draws and takes no outline button.

registerSheetGridDom()

// Rows 2-3 and columns B-C grouped on a sheet that hides its row and column headings.
const GROUPED = buildFixture({
	sheets: [
		{
			name: "One",
			body:
				'<sheetViews><sheetView workbookViewId="0" showRowColHeaders="0"/></sheetViews>' +
				'<cols><col min="2" max="3" width="9" customWidth="1" outlineLevel="1"/></cols><sheetData>' +
				'<row r="1"><c r="A1"><v>1</v></c></row>' +
				'<row r="2" outlineLevel="1"><c r="A2"><v>2</v></c></row>' +
				'<row r="3" outlineLevel="1"><c r="A3"><v>3</v></c></row>' +
				'<row r="4"><c r="A4"><v>4</v></c></row></sheetData>'
		}
	]
})

async function mounted() {
	const grid = await mountGrid({ bytes: GROUPED })
	const view = grid.handle.renderer.currentView()

	if (view === null) throw new Error("no view")

	return { ...grid, view }
}

describe("SheetGrid outline bar", () => {
	it("takes no press on the blank band a sheet without headings keeps for the level buttons", async () => {
		const { handle, view } = await mounted()
		const middle = view.rows.header + 10

		expect(view.headings).toBe(false)
		expect(view.rows.gutter).toBeGreaterThan(0)
		expect(view.cols.header).toBeGreaterThan(view.rows.gutter)
		// Beside the cells, past the bar.
		expect(handle.hit(view.rows.gutter + 4, middle)).toBeNull()
		// Above the cells, past the corner.
		expect(handle.hit(view.cols.header + 20, view.rows.header - 4)).toBeNull()
		// The level buttons still take a press.
		expect(handle.hit(8, view.rows.header - 10)).toEqual({ kind: "outline", axis: "rows", edit: { op: "level", level: 1 } })
		// The cells are cells.
		expect(handle.hit(view.cols.header + 20, middle)).toEqual({ kind: "cell", row: 0, col: 0 })
	})

	it("draws no outline button and takes no press on the bar in a view-only grid", async () => {
		const { handle, model, paint, chrome } = await mounted()

		act(() => model.setReadOnly(true))
		chrome.reset()
		paint()

		const view = handle.renderer.currentView()

		if (view === null) throw new Error("no view")

		expect(view.outlineButtons).toBe(false)
		// The bars keep their brackets; no band is kept for level buttons not drawn.
		expect(view.rows.header).toBe(view.cols.gutter)
		expect(view.cols.header).toBe(view.rows.gutter)
		expect(handle.hit(8, view.rows.header + 30)).toBeNull()
		expect(handle.hit(view.cols.header + 70, 8)).toBeNull()
		expect(chrome.calls.filter(call => call.op === "fillText")).toEqual([])
	})
})
