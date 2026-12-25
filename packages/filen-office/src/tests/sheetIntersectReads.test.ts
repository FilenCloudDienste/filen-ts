import type { HyperFormula } from "hyperformula"
import { describe, expect, it, vi } from "vitest"
import { FormulaEngine, type EngineSheet } from "../core/sheet/formula/index"
import { budget } from "./timing"

// A range where one value is wanted (=B:B in an ordinary formula, written FILEN.INTERSECT(B:B) for the engine) reads
// the one cell in the formula's row: never the range's every value, which made each such formula cost the range.

describe("implicit intersection", () => {
	it("reads one cell per formula, so thousands of them over a whole column recalculate quickly", { timeout: 60_000 }, () => {
		const rows: EngineSheet["rows"] = []

		for (let row = 0; row < 4_000; row++) rows.push(["=FILEN.INTERSECT(B:B)", row])

		const engine = new FormulaEngine([{ name: "S", rows, formulas: [] }], [])

		try {
			expect(engine.result(0, 3_999, 0)).toEqual({ value: 3_999 })

			const start = performance.now()
			const changes = engine.set(0, [{ row: 2_000, col: 1, content: -1 }])

			expect(performance.now() - start).toBeLessThan(budget(500))
			expect(changes).toContainEqual({ sheet: 0, row: 2_000, col: 0, value: -1 })
		} finally {
			engine.destroy()
		}
	})

	it("gives #VALUE! where the formula's row or column misses the range, and the cell of a row or a column", () => {
		const engine = new FormulaEngine(
			[
				{
					name: "S",
					rows: [
						[1, 2, 3],
						[4, null, "=FILEN.INTERSECT(A1:C1)"],
						["=FILEN.INTERSECT(A1:A2)", "=FILEN.INTERSECT(B5:B9)"]
					],
					formulas: []
				}
			],
			[]
		)

		try {
			expect(engine.result(0, 1, 2)).toEqual({ value: 3 })
			expect(engine.result(0, 2, 0)).toEqual({ value: "#VALUE!", error: true })
			expect(engine.result(0, 2, 1)).toEqual({ value: "#VALUE!", error: true })
		} finally {
			engine.destroy()
		}
	})

	// Numbers 1 to 5 in B2:B6 (B2:F2 across) of S, read by a formula on the fourth line of T.
	it.each([
		["rows", 0, "insert", 0, 2],
		["rows", 0, "insert", 2, 2],
		["rows", 0, "insert", 3, 0],
		["rows", 0, "delete", 0, 4],
		["rows", 0, "delete", 2, 4],
		["rows", 1, "insert", 0, 4],
		["rows", 1, "delete", 0, 2],
		["cols", 0, "insert", 0, 2],
		["cols", 0, "delete", 2, 4],
		["cols", 1, "insert", 0, 4],
		["cols", 1, "delete", 0, 2]
	] as const)("follows the range or the formula moved: %s of sheet %i, %s at %i", (axis, sheet, type, at, expected) => {
		const place = (line: number, across: number): [number, number] => (axis === "rows" ? [line, across] : [across, line])
		const rows: EngineSheet["rows"] = Array.from({ length: 7 }, () => new Array<number | null>(7).fill(null))

		for (let index = 0; index < 5; index++) {
			const [row, col] = place(index + 1, 1)

			;(rows[row] as (number | null)[])[col] = index + 1
		}

		const range = axis === "rows" ? "S!B2:B6" : "S!B2:F2"
		const name = axis === "rows" ? "S!$B$2:$B$6" : "S!$B$2:$F$2"
		const cells: EngineSheet["rows"] = []
		const formulas = [`=FILEN.INTERSECT(${range})`, "=FILEN.INTERSECT(Data)"]

		formulas.forEach((formula, index) => {
			const [row, col] = place(3, 1 + index)

			while (cells.length <= row) cells.push([])

			const line = cells[row] as EngineSheet["rows"][number]

			while (line.length <= col) line.push(null)

			line[col] = formula
		})

		const engine = new FormulaEngine(
			[
				{ name: "S", rows, formulas: [] },
				{ name: "T", rows: cells, formulas: [] }
			],
			[{ name: "Data", expression: name }]
		)
		const read = (line: number): unknown[] => formulas.map((_, index) => engine.result(1, ...place(line, 1 + index)).value)

		try {
			expect(read(3)).toEqual([3, 3])
			engine[type === "insert" ? "insert" : "remove"](sheet, axis, at, 1)
			expect(read(sheet === 0 ? 3 : type === "insert" ? 4 : 2)).toEqual([expected, expected])
		} finally {
			engine.destroy()
		}
	})

	it.each(["insert", "remove"] as const)("calculates on once a line holding one is gone: %s", type => {
		for (const sheet of [0, 1]) {
			const engine = new FormulaEngine(
				[
					{ name: "S", rows: [[null], [null, 1], [null, 2], [null, 3], [null, 4], [null, 5]], formulas: [] },
					{ name: "T", rows: [["=SUM(S!B2:B6)"], [], [null, null, null, "=FILEN.INTERSECT(S!B2:B6)"]], formulas: [] }
				],
				[]
			)

			try {
				expect(engine.result(1, 2, 3).value).toBe(2)
				engine.remove(1, "cols", 3, 1)
				engine[type](sheet, "rows", 2, 1)
				expect(engine.result(1, 0, 0).value).toBe(type === "remove" && sheet === 0 ? 13 : 15)
			} finally {
				engine.destroy()
			}
		}
	})

	it("leaves the formulas of other sheets as they are when rows or columns move", () => {
		const engine = new FormulaEngine(
			[
				{ name: "S", rows: [[1], [2]], formulas: [] },
				{ name: "T", rows: [["=FILEN.INTERSECT(S!A1:A2)"]], formulas: [] },
				{ name: "Other", rows: [[1], [2]], formulas: [] }
			],
			[]
		)
		const { dependencyGraph } = (engine as unknown as { readonly engine: HyperFormula }).engine
		const vertex = dependencyGraph.addressMapping.getCell({ sheet: 1, row: 0, col: 0 }) as unknown as { getAddress(): unknown }
		const moved = vi.spyOn(vertex, "getAddress")

		try {
			engine.insert(2, "rows", 0, 1)
			engine.remove(2, "rows", 0, 1)
			expect(moved).not.toHaveBeenCalled()
			engine.insert(0, "rows", 0, 1)
			expect(moved).toHaveBeenCalled()
			expect(engine.result(1, 0, 0).value).toBe("#VALUE!")
		} finally {
			engine.destroy()
		}
	})
})
