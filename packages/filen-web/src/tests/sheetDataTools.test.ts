import { describe, expect, it } from "vitest"
import type { SheetLayout } from "@filen/office/core/sheet"
import { parseBreaks, splitOf, splitPreview, tableAt, tableDataRange, type SplitChoices } from "@/features/spreadsheet/data/dataTools.logic"

// The data tools' choices before a command: the table holding a cell, a split from the Text to columns dialog's
// choices, and its preview.

const CHOICES: SplitChoices = {
	kind: "delimited",
	delimiters: { tab: false, semicolon: true, comma: true, space: false, other: "" },
	consecutive: false,
	qualifier: '"',
	breaks: ""
}

describe("data tools choices", () => {
	it("makes a delimited split of the checked delimiters, and none without one", () => {
		expect(splitOf(CHOICES)).toEqual({ kind: "delimited", delimiters: ";,", consecutive: false, qualifier: '"' })
		expect(splitOf({ ...CHOICES, delimiters: { ...CHOICES.delimiters, semicolon: false, comma: false, other: "|x" } })).toEqual({
			kind: "delimited",
			delimiters: "|",
			consecutive: false,
			qualifier: '"'
		})
		expect(splitOf({ ...CHOICES, delimiters: { tab: false, semicolon: false, comma: false, space: false, other: "" } })).toBeNull()
	})

	it("reads fixed-width breaks as ascending positions, refusing what is not one", () => {
		expect(parseBreaks("10, 4 4")).toEqual([4, 10])
		expect(parseBreaks("")).toEqual([])
		expect(parseBreaks("3, x")).toBeNull()
		expect(parseBreaks("0")).toBeNull()
		expect(splitOf({ ...CHOICES, kind: "fixed", breaks: "2" })).toEqual({ kind: "fixed", breaks: [2] })
	})

	it("previews the first texts split, with the widest row's column count", () => {
		expect(splitPreview(["a;b", "c,d,e"], splitOf(CHOICES))).toEqual({
			rows: [
				["a", "b"],
				["c", "d", "e"]
			],
			columns: 3
		})
		expect(splitPreview(["a;b"], null)).toEqual({ rows: [["a;b"]], columns: 1 })
	})

	it("finds the table holding a cell, its totals row left out of its data", () => {
		const table = {
			name: "Sales",
			range: { startRow: 1, startCol: 1, endRow: 5, endCol: 3 },
			headerRows: 1,
			totalsRows: 1,
			style: "TableStyleMedium2",
			firstColumn: false,
			lastColumn: false,
			rowStripes: true,
			columnStripes: false,
			filter: true
		}
		const layout = { extensions: { tables: { tables: [table] } } } as unknown as SheetLayout

		expect(tableAt(layout, 3, 2)).toBe(table)
		expect(tableAt(layout, 0, 2)).toBeNull()
		expect(tableAt(null, 3, 2)).toBeNull()
		expect(tableDataRange(table)).toEqual({ startRow: 1, startCol: 1, endRow: 4, endCol: 3 })
	})
})
