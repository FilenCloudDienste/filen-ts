import { describe, expect, it } from "vitest"
import { SHEET_MAX_ROWS } from "../core/sheet/protocol"
import { SheetConditionalFormats } from "../core/sheet/cf/conditional"
import type { FormulaHost } from "../core/sheet/cf/formula/evaluate"
import type { Scalar } from "../core/sheet/cf/formula/values"
import { readConditionalFormats } from "../core/sheet/cf/rules"

// Past the last row holding a value, a column's blank cells under the same rules show one look when what the rules read
// there is blank too: read once, visited with the rows it holds on. Rows a rule reads differently are read cell by cell.

const HELD = 10
const LAST = SHEET_MAX_ROWS - 1

// Column A holding 1..HELD, B "x" in its fourth row.
function value(row: number, col: number): Scalar {
	if (col === 0) return row < HELD ? row + 1 : null
	if (col === 1) return row === 3 ? "x" : null

	return null
}

const host: FormulaHost = {
	value: (_sheet, row, col) => value(row, col),
	forEach(ref, visit) {
		for (let row = ref.startRow; row <= Math.min(ref.endRow, HELD - 1); row++)
			for (let col = ref.startCol; col <= Math.min(ref.endCol, 1); col++) {
				const held = value(row, col)

				if (held !== null) visit(row, col, held)
			}
	},
	extent: () => ({ rows: HELD, cols: 2 }),
	spill: () => null,
	sheetByName: () => null,
	definedName: () => null,
	today: () => 45_000,
	now: () => 45_000.5,
	date1904: false
}

// Each visit of column A, whole, as [row, rows].
function visits(sqref: string, rule: string): [number, number][] {
	const formats = new SheetConditionalFormats(
		1,
		readConditionalFormats([`<conditionalFormatting sqref="${sqref}">${rule}</conditionalFormatting>`], null, []),
		host
	)
	const seen: [number, number][] = []
	const decided = formats.looksOver(
		{ startRow: 0, startCol: 0, endRow: LAST, endCol: 0 },
		value,
		HELD,
		() => 0,
		false,
		(row, _col, _look, rows) => {
			seen.push([row, rows])
		}
	)

	expect(decided).toBe(true)

	return seen
}

const expression = (formula: string): string => `<cfRule type="expression" priority="1"><formula>${formula}</formula></cfRule>`

describe("looks on the blank rows of a whole column", () => {
	it("reads a blank-cell rule once past the values", () => {
		expect(visits("A:A", '<cfRule type="containsBlanks" priority="1"><formula>LEN(TRIM(A1))=0</formula></cfRule>')).toEqual([
			[HELD, SHEET_MAX_ROWS - HELD]
		])
	})

	it("reads a formula reading another column of the row once where that column is blank too", () => {
		const seen = visits("A:A", expression('$B1=""'))

		expect(seen.filter(([row]) => row < HELD)).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9].map(row => [row, 1]))
		expect(seen.filter(([row]) => row >= HELD)).toEqual([[HELD, SHEET_MAX_ROWS - HELD]])
	})

	it("reads cell by cell the rows a reference reads values on, or wraps past the sheet's end on", () => {
		// Below: the last row reads the first (a value); the row above the values' end reads a blank.
		expect(visits("A:A", expression('A2=""'))).toEqual([
			[HELD - 1, 1],
			[HELD, SHEET_MAX_ROWS - HELD - 1]
		])
		// Above: the two rows past the values read values.
		expect(visits("A3:A1048576", expression('A1=""'))).toEqual([[HELD + 2, SHEET_MAX_ROWS - HELD - 2]])
	})

	it("reads cell by cell a rule reading the row's position or a range growing with it", () => {
		expect(visits("A1:A20", expression("MOD(ROW(),2)=0"))).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19].map(row => [row, 1]))
		expect(visits("A1:A20", expression("COUNTBLANK($A$1:A1)>8"))).toEqual([
			[18, 1],
			[19, 1]
		])
	})

	it("reads cell by cell a rule the workbook's engine calculates", () => {
		const rows: number[] = []
		const engineHost: FormulaHost = {
			...host,
			calculate(_formula, position) {
				rows.push(position.row)

				return position.row + 1 > 20
			}
		}
		const formats = new SheetConditionalFormats(
			1,
			readConditionalFormats(
				[`<conditionalFormatting sqref="A1:A100">${expression('CELL("row",A1)>20')}</conditionalFormatting>`],
				null,
				[]
			),
			engineHost
		)
		const seen: [number, number][] = []

		formats.looksOver(
			{ startRow: HELD, startCol: 0, endRow: 99, endCol: 0 },
			value,
			HELD,
			() => 0,
			false,
			(row, _col, _look, count) => {
				seen.push([row, count])
			}
		)

		expect(seen).toEqual(Array.from({ length: 80 }, (_, index) => [20 + index, 1]))
		expect(rows).toEqual(Array.from({ length: 100 - HELD }, (_, index) => HELD + index))
	})

	it("splits the blank rows where the rules on them change", () => {
		const both =
			'<conditionalFormatting sqref="A:A"><cfRule type="containsBlanks" priority="2"><formula>LEN(TRIM(A1))=0</formula></cfRule></conditionalFormatting>' +
			'<conditionalFormatting sqref="A1:A100"><cfRule type="expression" priority="1" stopIfTrue="1"><formula>TRUE</formula></cfRule></conditionalFormatting>'
		const formats = new SheetConditionalFormats(1, readConditionalFormats([both], null, []), host)
		const seen: [number, number][] = []

		formats.looksOver(
			{ startRow: HELD, startCol: 0, endRow: LAST, endCol: 0 },
			value,
			HELD,
			() => 0,
			false,
			(row, _col, _look, rows) => {
				seen.push([row, rows])
			}
		)

		expect(seen).toEqual([
			[HELD, 100 - HELD],
			[100, SHEET_MAX_ROWS - 100]
		])
	})
})
