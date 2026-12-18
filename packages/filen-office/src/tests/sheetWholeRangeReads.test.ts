import { describe, expect, it } from "vitest"
import { FormulaEngine, type EngineCell, type EngineName, type EngineSheet } from "../core/sheet/formula/index"
import { engineCellFormula, storedFormula } from "../core/sheet/refs/formulaRefs"
import { liveHeapNow } from "./liveHeap"
import { budget, cpuMs } from "./timing"

// Whole columns and rows spanning most of the grid (A:XFD, 1:1048576) read as far as their sheets' filled cells reach
// across as well as down, wherever the engine keeps empty cells (a large block's far corner); a formula, a defined
// name, an edit or an insert that would make one read past what the engine can read is held at the file's result.

type Typed = string | number | null

function cellOf(typed: Typed): EngineCell["content"] {
	return typeof typed === "string" && typed.startsWith("=") ? (engineCellFormula(storedFormula(typed.slice(1))) ?? "") : typed
}

// A sheet of typed cells at [row, col], each formula with the result the file stored for it (`STORED`).
const STORED = 42

function sheetOf(name: string, cells: readonly (readonly [number, number, Typed])[]): EngineSheet {
	const rows: EngineSheet["rows"] = []
	const formulas: EngineCell[] = []

	for (const [row, col, typed] of cells) {
		while (rows.length <= row) rows.push([])

		const line = rows[row] as EngineSheet["rows"][number]

		while (line.length <= col) line.push(null)

		line[col] = cellOf(typed)

		if (typeof typed === "string" && typed.startsWith("=")) formulas.push({ row, col, content: cellOf(typed), fallback: STORED })
	}

	return { name, rows, formulas }
}

// A column of `count` numbers 1, 2, … from A1 down.
function column(count: number): [number, number, Typed][] {
	return Array.from({ length: count }, (_, row) => [row, 0, row + 1] as [number, number, Typed])
}

function build(sheets: readonly EngineSheet[], names: readonly EngineName[] = []): { engine: FormulaEngine; held: string[] } {
	const held: string[] = []
	const engine = new FormulaEngine([...sheets], [...names], false, (sheet, row, col) =>
		held.push(`${String(sheet)},${String(row)},${String(col)}`)
	)

	return { engine, held }
}

const value = (engine: FormulaEngine, sheet: number, row: number, col: number): unknown => engine.result(sheet, row, col).value

describe("whole columns and rows spanning the grid", () => {
	it.each([
		["a block across every column, then every row", ["=COUNTA(S!A1:XFD8)", "=SUM(S!1:1048576)"], [3, 6]],
		["every row, then a block across every column", ["=SUM(S!1:1048576)", "=COUNTA(S!A1:XFD8)"], [6, 3]],
		["a tall block, then every column", ["=COUNTA(S!A1:Z50000)", "=SUM(S!A:XFD)"], [3, 6]]
	] as const)("read as far as the filled cells, past a block's far corner: %s", (_case, formulas, results) => {
		const heap = liveHeapNow()
		const started = cpuMs()
		const engine = new FormulaEngine(
			[
				sheetOf("S", column(3)),
				sheetOf(
					"F",
					formulas.map((formula, col) => [0, col, formula] as const)
				)
			],
			[]
		)

		try {
			expect(cpuMs() - started).toBeLessThan(budget(600))
			expect(liveHeapNow() - heap).toBeLessThan(400 * 1024 * 1024)
			expect(formulas.map((_, col) => value(engine, 1, 0, col))).toEqual(results)
		} finally {
			engine.destroy()
		}
	})

	it("read every row of a sheet filled in its last column only as far down as its cells", () => {
		const heap = liveHeapNow()
		const started = cpuMs()
		const engine = new FormulaEngine(
			[
				sheetOf("S", [...column(3), [7, 16_383, 4]]),
				sheetOf("F", [
					[0, 0, "=SUM(S!1:1048576)"],
					[0, 1, "=ROWS(S!1:1048576)"],
					[0, 2, "=COLUMNS(S!A:XFD)"],
					[0, 3, "=COUNTBLANK(S!1:1048576)"],
					[0, 4, '=COUNTIF(S!1:1048576,"")'],
					[0, 5, "=INDEX(S!1:1048576,900000,3)"],
					[0, 6, "=SUM(S!A:XFD)"],
					[0, 7, "=COUNTA(S!1:1048576)"]
				])
			],
			[]
		)

		try {
			expect(cpuMs() - started).toBeLessThan(budget(600))
			expect(liveHeapNow() - heap).toBeLessThan(64 * 1024 * 1024)

			const cells = 1_048_576 * 16_384

			expect([0, 1, 2, 3, 4, 5, 6, 7].map(col => value(engine, 1, 0, col))).toEqual([
				10,
				1_048_576,
				16_384,
				cells - 4,
				cells - 4,
				0,
				10,
				4
			])

			// Written further down: read that far.
			engine.set(0, [{ row: 9, col: 1, content: 5 }])
			expect([0, 6, 7].map(col => value(engine, 1, 0, col))).toEqual([15, 15, 5])
		} finally {
			engine.destroy()
		}
	})

	it("hold a formula reading a whole range past what the engine can read, the file's result kept", () => {
		// Filled down to row 1,048,576 and across to XFD: every row reads the whole grid.
		const { engine, held } = build([
			sheetOf("S", [
				[0, 0, 1],
				[0, 16_383, 2],
				[1_048_575, 0, 3]
			]),
			sheetOf("F", [
				[0, 0, "=SUM(S!1:1048576)"],
				[0, 1, "=SUM(S!A:XFD)"],
				[0, 2, "=SUM(S!A:A)"]
			])
		])

		try {
			expect([0, 1, 2].map(col => value(engine, 1, 0, col))).toEqual([STORED, STORED, 4])
			expect(held.sort()).toEqual(["1,0,0", "1,0,1"])
		} finally {
			engine.destroy()
		}
	})

	// S is filled 200 rows down column A; T across to XFD in its first row. S!1:300 reads 300 rows two columns wide
	// alone, but 200 rows 16,385 columns wide once a formula reads whole rows of both sheets, which end together.
	const S = sheetOf("S", column(200))
	const T = sheetOf("T", [[0, 16_383, 1]])
	const PAIRED = "=SUM(S!1:1)+SUM(T!1:1)"

	it.each([
		["before", ["=SUM(S!1:300)", PAIRED]],
		["after", [PAIRED, "=SUM(S!1:300)"]]
	] as const)(
		"hold a whole range read past what it can once its sheet's whole ranges end with another's, the pair %s",
		(_case, formulas) => {
			const { engine } = build([
				S,
				T,
				sheetOf(
					"F",
					formulas.map((formula, col) => [0, col, formula] as const)
				)
			])

			try {
				expect(formulas.map((formula, col) => (formula === PAIRED ? 2 : STORED) === value(engine, 2, 0, col))).toEqual([true, true])
			} finally {
				engine.destroy()
			}
		}
	)

	it("hold a formula pairing sheets whose whole ranges given to the engine would read past what it can together", () => {
		const { engine } = build([S, T, sheetOf("F", [[0, 0, "=SUM(S!1:300)"]])])

		try {
			expect(value(engine, 2, 0, 0)).toBe(20_100)

			engine.set(2, [{ row: 0, col: 1, content: cellOf(PAIRED), fallback: STORED }])
			expect([0, 1].map(col => value(engine, 2, 0, col))).toEqual([20_100, STORED])

			// The sheets stay apart: S's whole rows read as before.
			engine.set(0, [{ row: 0, col: 0, content: 1_000 }])
			expect(value(engine, 2, 0, 0)).toBe(21_099)
		} finally {
			engine.destroy()
		}
	})

	it("leave out a defined name reading a whole range past what the engine can read, and hold what reads it", () => {
		const names: EngineName[] = [
			{ name: "Rows", expression: "S!$1:$300" },
			{ name: "Some", expression: "S!$1:$2" }
		]
		const { engine } = build(
			[
				sheetOf("S", [...column(200), [0, 16_383, 1]]),
				sheetOf("F", [
					[0, 0, "=SUM(Rows)"],
					[0, 1, "=SUM(Some)"]
				])
			],
			names
		)

		try {
			expect([0, 1].map(col => value(engine, 1, 0, col))).toEqual([STORED, 4])
		} finally {
			engine.destroy()
		}
	})

	it("built again with a formula held when a cell written makes its whole range read past what the engine can", () => {
		const { engine } = build([sheetOf("S", column(200)), sheetOf("F", [[0, 0, "=SUM(S!1:300)"]])])

		try {
			expect(value(engine, 1, 0, 0)).toBe(20_100)

			const started = cpuMs()

			engine.set(0, [{ row: 0, col: 16_383, content: 1 }])
			expect(cpuMs() - started).toBeLessThan(budget(600))
			expect(value(engine, 1, 0, 0)).toBe(20_100)

			// Held: what it reads no longer recalculates it.
			engine.set(0, [{ row: 0, col: 0, content: 1_000 }])
			expect(value(engine, 1, 0, 0)).toBe(20_100)
		} finally {
			engine.destroy()
		}
	})

	it("hold a formula and its whole range written in one set, whichever comes first", () => {
		const { engine } = build([sheetOf("S", column(200))])

		try {
			engine.set(0, [
				{ row: 0, col: 2, content: cellOf("=SUM(1:300)"), fallback: STORED },
				{ row: 0, col: 16_383, content: 1 }
			])
			expect(value(engine, 0, 0, 2)).toBe(STORED)
		} finally {
			engine.destroy()
		}
	})

	it("refuse rows inserted above the filled cells that would make a whole range read past what the engine can", () => {
		const { engine } = build([
			sheetOf("S", [
				[0, 0, 1],
				[1, 0, 2],
				[0, 16_383, 3]
			]),
			sheetOf("F", [[0, 0, "=SUM(S!1:100000)"]])
		])

		try {
			expect(value(engine, 1, 0, 0)).toBe(6)
			expect(engine.moveRefusal(0, { type: "insert", axis: "rows", at: 0, count: 50 })).toBeNull()
			expect(engine.moveRefusal(0, { type: "insert", axis: "rows", at: 0, count: 200 })).toBe("tooLarge")
			// Below the filled cells nothing moves.
			expect(engine.moveRefusal(0, { type: "insert", axis: "rows", at: 2, count: 200 })).toBeNull()
		} finally {
			engine.destroy()
		}
	})

	it("count only the whole ranges given to the engine: one held at build refuses no insert and builds nothing again", () => {
		const { engine } = build([sheetOf("S", [...column(200), [0, 16_383, 1]]), sheetOf("F", [[0, 0, "=SUM(S!1:300)"]])])
		const inner = (): unknown => (engine as unknown as { readonly engine: unknown }).engine

		try {
			expect(value(engine, 1, 0, 0)).toBe(STORED)
			expect(engine.moveRefusal(0, { type: "insert", axis: "rows", at: 0, count: 1 })).toBeNull()

			const before = inner()

			engine.set(0, [{ row: 200, col: 0, content: 201 }])
			expect(inner()).toBe(before)
		} finally {
			engine.destroy()
		}
	})
})
