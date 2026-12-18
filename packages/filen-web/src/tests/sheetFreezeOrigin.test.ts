import { describe, expect, it, vi } from "vitest"
import type { SheetCommand } from "@filen/office/core/sheet"
import type { GridView } from "@filen/office/react/sheet"
import type { GridFields } from "@/features/spreadsheet/hooks/useGridFields"
import { freezePane, viewOrigin } from "@/features/spreadsheet/menus/structure.logic"
import { freezeEnabled, freezeTo } from "@/features/spreadsheet/menus/structureCommands"

// Freeze Panes freezes from the first row and column the view shows to the active cell, as Excel and Calc do.

const UNFROZEN_AT_C300 = { rows: { first: 299 }, cols: { first: 2 } }

describe("freezing from the view's first cell", () => {
	it("freezes 5 rows from row 300 when scrolled there with the active cell on row 305", () => {
		const origin = viewOrigin(UNFROZEN_AT_C300)

		expect(origin).toEqual({ row: 299, col: 2 })
		expect(freezePane("panes", { row: 304, col: 3 }, origin)).toEqual({ rows: 5, cols: 1, firstRow: 299, firstCol: 2 })
	})

	it("freezes nothing on an axis whose active cell is at or before the view's first", () => {
		const origin = viewOrigin(UNFROZEN_AT_C300)

		expect(freezePane("panes", { row: 304, col: 2 }, origin)).toEqual({ rows: 5, cols: 0, firstRow: 299, firstCol: 0 })
		expect(freezePane("panes", { row: 10, col: 5 }, origin)).toEqual({ rows: 0, cols: 3, firstRow: 0, firstCol: 2 })
	})

	it("turns Freeze Panes off while panes exist, so a scrolled frozen view never freezes every row above the cell", () => {
		const pane = { rows: 2, cols: 0, firstRow: 0, firstCol: 0, topRow: 499, leftCol: 0 }
		const at = (row: number, col: number, frozen: boolean) =>
			({ layout: { pane: frozen ? pane : null }, selection: { active: { row, col } } }) as unknown as Parameters<
				typeof freezeEnabled
			>[0]

		const sheetFirst = { row: 0, col: 0 }

		expect(freezeEnabled(at(504, 0, true), "panes", sheetFirst)).toBe(false)
		expect(freezeEnabled(at(504, 0, true), "none", sheetFirst)).toBe(true)
		expect(freezeEnabled(at(504, 0, true), "topRow", sheetFirst)).toBe(true)
		expect(freezeEnabled(at(504, 0, false), "panes", sheetFirst)).toBe(true)
		expect(freezeEnabled(at(0, 0, false), "panes", sheetFirst)).toBe(false)
	})

	it("turns Freeze Panes off when the active cell is at, or above and left of, the view's first cell", () => {
		const at = (row: number, col: number) =>
			({ layout: { pane: null }, selection: { active: { row, col } } }) as unknown as Parameters<typeof freezeEnabled>[0]
		const origin = viewOrigin(UNFROZEN_AT_C300)

		expect(freezeEnabled(at(299, 2), "panes", origin)).toBe(false)
		expect(freezeEnabled(at(10, 1), "panes", origin)).toBe(false)
		expect(freezeEnabled(at(300, 2), "panes", origin)).toBe(true)
		expect(freezeEnabled(at(10, 3), "panes", origin)).toBe(true)
		expect(freezeEnabled(at(299, 2), "topRow", origin)).toBe(true)
	})

	it("counts from the sheet's first with no view", () => {
		expect(viewOrigin(null)).toEqual({ row: 0, col: 0 })
		expect(freezePane("panes", { row: 4, col: 2 })).toEqual({ rows: 4, cols: 2, firstRow: 0, firstCol: 0 })
	})

	it("keeps the top row and first column items at the sheet's first", () => {
		expect(freezePane("topRow", { row: 304, col: 3 }, { row: 299, col: 2 })).toEqual({ rows: 1, cols: 0, firstRow: 0, firstCol: 0 })
		expect(freezePane("firstColumn", { row: 304, col: 3 }, { row: 299, col: 2 })).toEqual({
			rows: 0,
			cols: 1,
			firstRow: 0,
			firstCol: 0
		})
	})

	it("sends the view's first row and column with the frozen counts, and nothing for panes at the view's first cell", () => {
		const command = vi.fn((_command: SheetCommand) => Promise.resolve())
		const grid = (row: number, col: number) =>
			({
				sheet: 0,
				selection: { active: { row, col } },
				model: { intent: () => Promise.resolve(), command }
			}) as unknown as GridFields<"selection" | "sheet">
		const view = UNFROZEN_AT_C300 as unknown as GridView

		freezeTo(grid(304, 3), "panes", view)
		expect(command).toHaveBeenLastCalledWith({ type: "view.freeze", sheet: 0, rows: 5, cols: 1, firstRow: 299, firstCol: 2 })

		command.mockClear()
		freezeTo(grid(299, 2), "panes", view)
		expect(command).not.toHaveBeenCalled()
	})
})
