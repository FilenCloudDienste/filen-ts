import { describe, expect, it, vi } from "vitest"
import type { SheetAxisLayout, SheetCommand, SheetLayout } from "@filen/office/core/sheet"
import { createGridAxis, gridView } from "@filen/office/react/sheet"
import type { GridFields } from "@/features/spreadsheet/hooks/useGridFields"
import { splitAt } from "@/features/spreadsheet/menus/structure.logic"
import { splitWindow } from "@/features/spreadsheet/menus/structureCommands"

// View ▸ Split divides the window above and left of the active cell, as Excel does; again it removes the split.

function axisLayout(defaultSize: number): SheetAxisLayout {
	return {
		defaultSize,
		indices: new Uint32Array(0),
		sizes: new Float32Array(0),
		styles: new Uint32Array(0),
		flags: new Uint16Array(0)
	}
}

const LAYOUT: SheetLayout = {
	sheet: 0,
	version: 1,
	rowCount: 10,
	colCount: 5,
	rows: axisLayout(20),
	cols: axisLayout(64),
	merges: new Uint32Array(0),
	pane: null,
	zoom: 100,
	gridLines: true,
	headings: true,
	rightToLeft: false,
	protection: null
}

function view(scale: number, top = 0) {
	const axes = {
		rows: createGridAxis(LAYOUT.rows, 1000, scale),
		cols: createGridAxis(LAYOUT.cols, 100, scale),
		scale
	}

	return gridView(axes, LAYOUT, { top, left: 0 }, 800, 400)
}

describe("splitting the window at the active cell", () => {
	it("divides above and left of the active cell, the top-left pane from the first cell shown", () => {
		// Scrolled 10 rows down: rows 10.. shown, the active cell E15 is 4 rows and 4 columns in.
		expect(splitAt(view(1, 200), { row: 14, col: 4 }, 1)).toEqual({ x: 256, y: 80, firstRow: 10, firstCol: 0, topRow: 14, leftCol: 4 })
	})

	it("splits one axis when the active cell is the first shown on the other, in pixels at 100 %", () => {
		expect(splitAt(view(2), { row: 0, col: 2 }, 2)).toEqual({ x: 128, y: 0, firstRow: 0, firstCol: 0, topRow: 0, leftCol: 2 })
	})

	it("divides both axes in the middle when the active cell is the first shown", () => {
		const split = splitAt(view(1), { row: 0, col: 0 }, 1)

		expect(split).not.toBeNull()
		expect(split?.topRow).toBeGreaterThan(0)
		expect(split?.leftCol).toBeGreaterThan(0)
		// At the start of the row and column there.
		expect(split?.y).toBe((split?.topRow ?? 0) * 20)
		expect(split?.x).toBe((split?.leftCol ?? 0) * 64)
	})

	it("sends the split, and removes one that is there", () => {
		const command = vi.fn((_command: SheetCommand) => Promise.resolve())
		const grid = (split: SheetLayout["split"]) =>
			({
				sheet: 0,
				layout: { ...LAYOUT, split },
				selection: { active: { row: 3, col: 1 } },
				model: { intent: () => Promise.resolve(), command }
			}) as unknown as GridFields<"layout" | "selection" | "sheet">

		splitWindow(grid(null), view(1), 1)
		expect(command).toHaveBeenLastCalledWith({
			type: "view.split",
			sheet: 0,
			x: 64,
			y: 60,
			firstRow: 0,
			firstCol: 0,
			topRow: 3,
			leftCol: 1
		})

		splitWindow(grid({ x: 64, y: 60, firstRow: 0, firstCol: 0, topRow: 3, leftCol: 1 }), view(1), 1)
		expect(command).toHaveBeenLastCalledWith({ type: "view.split", sheet: 0, x: 0, y: 0 })
	})
})
