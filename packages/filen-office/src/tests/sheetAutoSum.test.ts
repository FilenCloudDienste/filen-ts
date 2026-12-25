import { describe, expect, it } from "vitest"
import { autoSum, type AutoSumCells } from "../core/sheet/functions/autoSum"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../core/sheet/protocol"
import { openFixture } from "./sheetSessionFixtures"

// A sheet from rows of cells: numbers, text, or null for empty.
function sheet(rows: (number | string | null)[][]): AutoSumCells {
	const at = (row: number, col: number): number | string | null => rows[row]?.[col] ?? null

	return { number: (row, col) => typeof at(row, col) === "number", filled: (row, col) => at(row, col) !== null }
}

const cell = (row: number, col: number) => ({ startRow: row, startCol: col, endRow: row, endCol: col })
const area = (startRow: number, startCol: number, endRow: number, endCol: number): SheetRange => ({ startRow, startCol, endRow, endCol })

// What AutoSum writes ("A3 =SUM(A1:A2)", …), or the entry it opens.
function shown(result: ReturnType<typeof autoSum>): readonly string[] | string {
	return result.kind === "edit" ? result.entry : result.cells.map(at => `${"ABCDEFG"[at.col] ?? "?"}${String(at.row + 1)} ${at.entry}`)
}

function sums(rows: (number | string | null)[][], range: SheetRange, merges: readonly number[] = []): readonly string[] | string {
	return shown(autoSum(sheet(rows), range, { row: range.startRow, col: range.startCol }, merges))
}

describe("AutoSum", () => {
	it("sums the numbers above a cell, else those to its left, as an entry to finish", () => {
		const cells = sheet([
			["Item", "Jan"],
			["a", 1],
			["b", 2],
			[null, null],
			[3, 4, null]
		])

		expect(autoSum(cells, cell(3, 1), { row: 3, col: 1 })).toEqual({ kind: "edit", entry: "=SUM(B2:B3)" })
		expect(autoSum(cells, cell(4, 2), { row: 4, col: 2 })).toEqual({ kind: "edit", entry: "=SUM(A5:B5)" })
		expect(autoSum(cells, cell(0, 3), { row: 0, col: 3 })).toEqual({ kind: "edit", entry: "=SUM()" })
	})

	it("passes over blanks between the cell and the numbers above, and stops at text", () => {
		expect(autoSum(sheet([["x"], [1], [2], [null], [null]]), cell(4, 0), { row: 4, col: 0 })).toEqual({
			kind: "edit",
			entry: "=SUM(A2:A3)"
		})
	})

	it("puts a block's column sums in its empty last row, or the row below it", () => {
		const cells = sheet([
			[1, 2],
			[3, 4],
			[null, null]
		])

		expect(autoSum(cells, { startRow: 0, startCol: 0, endRow: 2, endCol: 1 }, { row: 0, col: 0 })).toEqual({
			kind: "fill",
			cells: [
				{ row: 2, col: 0, entry: "=SUM(A1:A2)" },
				{ row: 2, col: 1, entry: "=SUM(B1:B2)" }
			]
		})
		expect(autoSum(cells, { startRow: 0, startCol: 0, endRow: 1, endCol: 1 }, { row: 0, col: 0 })).toEqual({
			kind: "fill",
			cells: [
				{ row: 2, col: 0, entry: "=SUM(A1:A2)" },
				{ row: 2, col: 1, entry: "=SUM(B1:B2)" }
			]
		})
	})

	it("puts a block's row sums in its empty last column, and a row's sum after it", () => {
		const cells = sheet([
			[1, 2, null],
			[3, 4, null]
		])

		expect(autoSum(cells, { startRow: 0, startCol: 0, endRow: 1, endCol: 2 }, { row: 0, col: 0 })).toEqual({
			kind: "fill",
			cells: [
				{ row: 0, col: 2, entry: "=SUM(A1:B1)" },
				{ row: 1, col: 2, entry: "=SUM(A2:B2)" }
			]
		})
		expect(autoSum(cells, { startRow: 0, startCol: 0, endRow: 0, endCol: 1 }, { row: 0, col: 0 })).toEqual({
			kind: "fill",
			cells: [{ row: 0, col: 2, entry: "=SUM(A1:B1)" }]
		})
	})

	// LibreOffice 7.5 (UNO .uno:AutoSum over A1:C3): C1 =SUM(A1:B1), C2 =SUM(A2:B2), A3 =SUM(A1:A2), B3 =SUM(B1:B2),
	// C3 =SUM(A3:B3).
	it("fills row sums, column sums and a grand total when the block's last row and last column are both empty", () => {
		const cells = sheet([
			[1, 2, null],
			[3, 4, null],
			[null, null, null]
		])

		expect(autoSum(cells, { startRow: 0, startCol: 0, endRow: 2, endCol: 2 }, { row: 0, col: 0 })).toEqual({
			kind: "fill",
			cells: [
				{ row: 0, col: 2, entry: "=SUM(A1:B1)" },
				{ row: 1, col: 2, entry: "=SUM(A2:B2)" },
				{ row: 2, col: 0, entry: "=SUM(A1:A2)" },
				{ row: 2, col: 1, entry: "=SUM(B1:B2)" },
				{ row: 2, col: 2, entry: "=SUM(A3:B3)" }
			]
		})
	})

	it("totals each column above a blank row of cells, and each row left of a blank column", () => {
		const cells = [
			[1, 2],
			[3, 4]
		]

		expect(sums(cells, area(2, 0, 2, 1))).toEqual(["A3 =SUM(A1:A2)", "B3 =SUM(B1:B2)"])
		expect(sums(cells, area(0, 2, 1, 2))).toEqual(["C1 =SUM(A1:B1)", "C2 =SUM(A2:B2)"])
	})

	it("leaves out a blank cell with no numbers above, and looks left only when no cell has any", () => {
		expect(sums([["x", 1, null], [null, 2, null], [5]], area(2, 1, 2, 3))).toEqual(["B3 =SUM(B1:B2)"])
		expect(
			sums(
				[
					["a", "b"],
					[1, 2]
				],
				area(1, 2, 1, 3)
			)
		).toEqual(["C2 =SUM(A2:B2)"])
		expect(sums([[1], [2]], area(2, 0, 3, 0))).toEqual(["A3 =SUM(A1:A2)"])
	})

	it("puts no sums of blanks into a blank block", () => {
		const cells = [
			[1, 2],
			[3, 4]
		]

		expect(sums(cells, area(2, 0, 3, 1))).toEqual(["A3 =SUM(A1:A2)", "B3 =SUM(B1:B2)"])
		expect(sums(cells, area(0, 2, 1, 3))).toEqual(["C1 =SUM(A1:B1)", "C2 =SUM(A2:B2)"])
		expect(sums([], area(2, 0, 3, 1))).toBe("=SUM()")
		expect(sums([], area(2, 0, 2, 1))).toBe("=SUM()")
	})

	it("passes over what follows a block, to the next free row or column", () => {
		expect(sums([[1], [3], [999]], area(0, 0, 1, 0))).toEqual(["A4 =SUM(A1:A2)"])
		expect(
			sums(
				[
					[1, 2],
					[3, 4],
					[null, "x"]
				],
				area(0, 0, 1, 1)
			)
		).toEqual(["A4 =SUM(A1:A2)", "B4 =SUM(B1:B2)"])
		expect(sums([[1, 2, "note"]], area(0, 0, 0, 1))).toEqual(["D1 =SUM(A1:B1)"])
	})

	it("writes nothing past the sheet's last row or column", () => {
		const full: AutoSumCells = { number: () => true, filled: () => true }
		const row = SHEET_MAX_ROWS - 1
		const col = SHEET_MAX_COLS - 1

		expect(shown(autoSum(full, area(row - 1, 0, row, 0), { row, col: 0 }))).toBe("=SUM()")
		expect(shown(autoSum(full, area(0, col - 1, 0, col), { row: 0, col }))).toBe("=SUM()")
	})

	it("reads a merge as its first cell", () => {
		const cells = [
			[1, 2],
			[3, 4]
		]

		// One merge selected.
		expect(sums(cells, area(2, 0, 2, 1), [2, 0, 2, 1])).toBe("=SUM(A1:A2)")
		// A total row holding one: nothing into its covered cell.
		expect(sums(cells, area(0, 0, 2, 1), [2, 0, 2, 1])).toEqual(["A3 =SUM(A1:A2)"])
		// The grand total stays whole without the covered column's.
		expect(sums(cells, area(0, 0, 2, 2), [2, 0, 2, 1])).toEqual([
			"C1 =SUM(A1:B1)",
			"C2 =SUM(A2:B2)",
			"A3 =SUM(A1:A2)",
			"C3 =SUM(A1:B2)"
		])
		// Blank total cells merged over two rows, or two columns.
		expect(sums(cells, area(0, 0, 3, 1), [2, 0, 3, 0, 2, 1, 3, 1])).toEqual(["A3 =SUM(A1:A2)", "B3 =SUM(B1:B2)"])
		expect(sums([[1, 2]], area(0, 0, 0, 3), [0, 2, 0, 3])).toEqual(["C1 =SUM(A1:B1)"])
		// A merged title that reaches over the empty last column.
		expect(sums([["Title"], [1, 2], [3, 4]], area(0, 0, 2, 2), [0, 0, 0, 2])).toEqual(["C2 =SUM(A2:B2)", "C3 =SUM(A3:B3)"])
	})

	it("totals a number merged into the empty last row or column too, after the block", () => {
		const down = [[1, 2], [3, 4], [null]]

		expect(sums(down, area(0, 0, 2, 1), [1, 0, 2, 0])).toEqual(["A4 =SUM(A1:A3)", "B4 =SUM(B1:B3)"])
		expect(sums(down, area(0, 0, 2, 2), [1, 0, 2, 0])).toEqual([
			"C1 =SUM(A1:B1)",
			"C2 =SUM(A2:B2)",
			"C3 =SUM(A3:B3)",
			"A4 =SUM(A1:A3)",
			"B4 =SUM(B1:B3)",
			"C4 =SUM(A4:B4)"
		])
		expect(
			sums(
				[
					[1, 2],
					[3, 4]
				],
				area(0, 0, 1, 2),
				[0, 1, 0, 2]
			)
		).toEqual(["D1 =SUM(A1:C1)", "D2 =SUM(A2:C2)"])
		// Next to a merged label, or under a merged number that is all of its row, the block's own line stays free.
		expect(sums([[1, 2], ["x", 4], [null]], area(0, 0, 2, 1), [1, 0, 2, 0])).toEqual(["B3 =SUM(B1:B2)"])
		expect(sums([[2024], [1, 2], [3, 4]], area(0, 0, 2, 2), [0, 0, 0, 2])).toEqual(["C2 =SUM(A2:B2)", "C3 =SUM(A3:B3)"])
	})

	it("leaves out the grand total when its cell, diagonal to the block, is taken", () => {
		const block = area(0, 0, 2, 2)
		const totals = ["D1 =SUM(A1:C1)", "D2 =SUM(A2:C2)", "D3 =SUM(A3:C3)", "A4 =SUM(A1:A3)", "B4 =SUM(B1:B3)", "C4 =SUM(C1:C3)"]
		// One number merged into both the empty last row and the empty last column.
		const both = [[1, 2], [4, 5], [null]]

		expect(sums(both, block, [1, 1, 2, 2])).toEqual([...totals, "D4 =SUM(A4:C4)"])
		expect(sums([...both, [null, null, null, "note"]], block, [1, 1, 2, 2])).toEqual(totals)
		// Covered by a blank merge that starts above it, or left of it.
		expect(sums(both, block, [1, 1, 2, 2, 2, 3, 3, 3])).toEqual(totals)
		expect(sums(both, block, [1, 1, 2, 2, 3, 2, 3, 3])).toEqual(totals)
		// One merge per direction.
		expect(sums([[1, 2], [3, 4], [null], [null, null, null, 9]], block, [1, 0, 2, 0, 1, 1, 1, 2])).toEqual(totals)
	})

	it("passes over merges that cover the cells after a block", () => {
		// The block's own last value, merged down.
		expect(sums([[1], [2]], area(0, 0, 2, 0), [1, 0, 2, 0])).toEqual(["A4 =SUM(A1:A3)"])
		// A merged value below the block.
		expect(sums([[1], [2], [999]], area(0, 0, 1, 0), [2, 0, 3, 0])).toEqual(["A5 =SUM(A1:A2)"])
		// A merge whose first cell is in another column.
		expect(sums([[null, 1], [null, 2], ["note"]], area(0, 1, 1, 1), [2, 0, 2, 1])).toEqual(["B4 =SUM(B1:B2)"])
		// A blank merge over several of the block's own columns, or rows.
		const block = [
			[1, 2],
			[3, 4]
		]

		expect(sums(block, area(0, 0, 1, 1), [2, 0, 2, 1])).toEqual(["A4 =SUM(A1:A2)", "B4 =SUM(B1:B2)"])
		expect(sums(block, area(0, 0, 1, 1), [2, 0, 2, 3])).toEqual(["A4 =SUM(A1:A2)", "B4 =SUM(B1:B2)"])
		expect(sums(block, area(0, 0, 1, 1), [2, 1, 2, 3])).toEqual(["A3 =SUM(A1:A2)", "B3 =SUM(B1:B2)"])
	})
})

describe("AutoSum in a workbook", () => {
	const row = (at: number, cells: Readonly<Record<string, number>>): string =>
		`<row r="${String(at)}">${Object.entries(cells)
			.map(([name, value]) => `<c r="${name}${String(at)}"><v>${String(value)}</v></c>`)
			.join("")}</row>`
	const LAST_ROW = SHEET_MAX_ROWS - 1
	const LAST_COL = SHEET_MAX_COLS - 1

	async function query(rows: string, ranges: readonly SheetRange[], merges: readonly string[] = []) {
		const merged = merges.length === 0 ? "" : `<mergeCells>${merges.map(ref => `<mergeCell ref="${ref}"/>`).join("")}</mergeCells>`
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: `<sheetData>${rows}</sheetData>${merged}` }] })
		const at = info.sheets[0]?.id

		if (at === undefined) throw new Error("no sheet")

		const results: (readonly string[] | string)[] = []

		for (const range of ranges)
			results.push(
				shown(await session.query("autoSum", { sheet: at, range, active: { sheet: at, row: range.startRow, col: range.startCol } }))
			)

		session.close()

		return results
	}

	it("opens the entry for a selected merge", async () => {
		const numbers = row(1, { A: 1, B: 2 }) + row(2, { A: 3, B: 4 })

		expect(await query(numbers, [area(2, 0, 2, 1)], ["A3:B3"])).toEqual(["=SUM(A1:A2)"])
		expect(await query(numbers, [area(2, 0, 3, 0)], ["A3:A4"])).toEqual(["=SUM(A1:A2)"])
		expect(await query(numbers, [area(2, 0, 3, 1)], ["A3:B4"])).toEqual(["=SUM(A1:A2)"])
		expect(await query(numbers, [area(0, 0, 2, 1)], ["A3:B3"])).toEqual([["A3 =SUM(A1:A2)"]])
		// Merges that reach the sheet's last column, or its last row.
		expect(await query(numbers, [area(2, 0, 2, LAST_COL)], ["A3:XFD3"])).toEqual(["=SUM(A1:A2)"])
		expect(await query(numbers, [area(2, 1, LAST_ROW, 1)], ["B3:B1048576"])).toEqual(["=SUM(B1:B2)"])
	})

	it("sums whole columns under their own last value", async () => {
		const numbers = row(1, { A: 1, B: 2 }) + row(2, { A: 3, B: 4 }) + row(3, { B: 5 }) + row(4, { B: 6 })

		expect(
			await query(numbers, [
				area(0, 0, LAST_ROW, 0),
				area(0, 0, LAST_ROW, 1),
				// From a cell down to the end of the sheet.
				area(1, 1, LAST_ROW, 1),
				area(0, 3, LAST_ROW, 3),
				area(0, 0, LAST_ROW, LAST_COL)
			])
		).toEqual([
			["A3 =SUM(A1:A2)"],
			["A5 =SUM(A1:A4)", "B5 =SUM(B1:B4)"],
			["B5 =SUM(B2:B4)"],
			"=SUM()",
			["C1 =SUM(A1:B1)", "C2 =SUM(A2:B2)", "C3 =SUM(A3:B3)", "C4 =SUM(A4:B4)", "A5 =SUM(A1:A4)", "B5 =SUM(B1:B4)", "C5 =SUM(A5:B5)"]
		])
	})

	it("keeps summing down whole columns, and along whole rows, that hold one line", async () => {
		expect(await query(row(1, { A: 1, B: 2 }), [area(0, 0, LAST_ROW, 0), area(0, 0, LAST_ROW, 1), area(0, 0, 0, LAST_COL)])).toEqual([
			["A2 =SUM(A1)"],
			["A2 =SUM(A1)", "B2 =SUM(B1)"],
			["C1 =SUM(A1:B1)"]
		])
		expect(await query(row(1, { A: 1 }) + row(2, { A: 2 }), [area(0, 0, 0, LAST_COL), area(0, 0, 1, LAST_COL)])).toEqual([
			["B1 =SUM(A1)"],
			["B1 =SUM(A1)", "B2 =SUM(A2)"]
		])
	})

	it("sums a whole column below a merge that holds its last value, and opens an entry in an empty sheet", async () => {
		expect(await query(row(1, { A: 1 }) + row(2, { A: 3 }), [area(0, 0, LAST_ROW, 0)], ["A2:A4"])).toEqual([["A5 =SUM(A1:A4)"]])
		expect(await query("", [area(0, 0, LAST_ROW, LAST_COL)])).toEqual(["=SUM()"])
	})
})
