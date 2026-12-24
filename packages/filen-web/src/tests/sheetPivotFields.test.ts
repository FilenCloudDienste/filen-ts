import { describe, expect, it } from "vitest"
import type { SheetPivotLayout } from "@filen/office/core/sheet"
import { refusalKey } from "@/features/spreadsheet/lib/sheetMessages.logic"
import {
	PIVOT_AREAS,
	PIVOT_FUNCTION_KEYS,
	addField,
	fieldAxis,
	moveEntry,
	parseRange,
	pivotAt,
	removeEntry,
	removeField,
	reorderEntry,
	setFunction,
	setHidden
} from "@/features/spreadsheet/pivot/pivot.logic"
import { preview } from "@/locales/en/preview"

// The PivotTable Fields pane's edits, the Create PivotTable dialog's references and the pivot refusals' toasts.

const EMPTY: SheetPivotLayout = { rows: [], cols: [], filters: [], values: [], hidden: [] }

describe("pivot field list", () => {
	it("adds a checked field as Excel does: numbers to Values, the rest to Rows", () => {
		const layout = addField(addField(EMPTY, 0, false), 2, true)

		expect(layout).toEqual({ ...EMPTY, rows: [0], values: [{ field: 2, fn: "sum" }] })
		// Checked again: nothing changes.
		expect(addField(layout, 0, false)).toBe(layout)
		expect(fieldAxis(layout, 0)).toBe("rows")
	})

	it("moves a field between areas, out of the axis area it was in", () => {
		const layout: SheetPivotLayout = { ...EMPTY, rows: [0, 1], values: [{ field: 2, fn: "sum" }] }
		const fields = [{ numeric: false }, { numeric: true }, { numeric: true }]

		expect(moveEntry(layout, "rows", 1, "cols", fields)).toEqual({ ...layout, rows: [0], cols: [1] })
		expect(moveEntry(layout, "values", 0, "filters", fields)).toEqual({ ...layout, filters: [2], values: [] })
		expect(moveEntry(layout, "values", 0, "values", fields)).toBe(layout)
		expect(reorderEntry(layout, "rows", 0, 1).rows).toEqual([1, 0])
		expect(reorderEntry(layout, "rows", 0, -1)).toBe(layout)
	})

	it("counts a text field moved to Values and sums a numeric one, by the field and not its place in the area", () => {
		const layout: SheetPivotLayout = { ...EMPTY, rows: [3, 2] }
		const fields = [{ numeric: true }, { numeric: false }, { numeric: true }, { numeric: false }]

		expect(moveEntry(layout, "rows", 0, "values", fields)).toEqual({ ...layout, rows: [2], values: [{ field: 3, fn: "count" }] })
		expect(moveEntry(layout, "rows", 1, "values", fields)).toEqual({ ...layout, rows: [3], values: [{ field: 2, fn: "sum" }] })
	})

	it("drops a field's filter with it, and names a value anew when its function changes", () => {
		const filtered = setHidden({ ...EMPTY, rows: [0], values: [{ field: 2, fn: "sum", name: "Sum of Sales" }] }, 0, new Set(["swest"]))

		expect(filtered.hidden).toEqual([{ field: 0, keys: ["swest"] }])
		expect(removeField(filtered, 0)).toEqual({ ...EMPTY, values: [{ field: 2, fn: "sum", name: "Sum of Sales" }] })
		expect(removeEntry(filtered, "rows", 0).hidden).toEqual([])
		expect(setHidden(filtered, 0, new Set()).hidden).toEqual([])
		expect(setFunction(filtered, 0, "average").values).toEqual([{ field: 2, fn: "average" }])
	})

	it("finds the table under a cell, its report filters included", () => {
		const pivots = [
			{
				part: "p",
				name: "PivotTable1",
				range: { startRow: 2, startCol: 0, endRow: 5, endCol: 1 },
				area: { startRow: 0, startCol: 0, endRow: 5, endCol: 1 }
			}
		]

		expect(pivotAt(pivots, 0, 1)?.part).toBe("p")
		expect(pivotAt(pivots, 6, 0)).toBeUndefined()
		expect(pivotAt(undefined, 0, 0)).toBeUndefined()
	})

	it("reads the dialog's references on the sheet shown or another", () => {
		const sheets = [
			{ id: 1, name: "Data" },
			{ id: 2, name: "My sheet" }
		]

		expect(parseRange("Data!$A$1:$C$6", sheets, 2)).toEqual({ sheet: 1, range: { startRow: 0, startCol: 0, endRow: 5, endCol: 2 } })
		expect(parseRange("'my sheet'!H3", sheets, 1)).toEqual({ sheet: 2, range: { startRow: 2, startCol: 7, endRow: 2, endCol: 7 } })
		expect(parseRange("B2:C3", sheets, 2)?.sheet).toBe(2)
		expect(parseRange("A:C", sheets, 1)?.range).toEqual({ startRow: 0, startCol: 0, endRow: 1_048_575, endCol: 2 })
		expect(parseRange("Nope!A1", sheets, 1)).toBeNull()
		expect(parseRange("not a reference", sheets, 1)).toBeNull()
	})

	it("has a message for every area, function and refusal", () => {
		for (const { key } of [...PIVOT_AREAS, ...PIVOT_FUNCTION_KEYS]) expect(preview).toHaveProperty(key)

		for (const reason of ["pivotUnsupported", "pivotOverlap", "pivotSource"] as const)
			expect(preview).toHaveProperty(refusalKey({ reason }, "xlsx"))
	})
})
