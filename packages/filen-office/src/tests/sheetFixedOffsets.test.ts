import { describe, expect, it } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/index"
import { engineCellFormula, shiftFormula } from "../core/sheet/refs/formulaRefs"
import { buildXlsx } from "./oracles/sheet/synthetic"
import { openFixture, tileTexts } from "./sheetSessionFixtures"
import { budget, cpuMs } from "./timing"

// OFFSET with literal arguments, which the engine resolves as it parses, after rows and columns are inserted or deleted:
// it counts from the cell it is given, not from the one it gave before (support.microsoft.com "OFFSET function").

type Typed = string | number | null

const engineText = (cell: Typed): Typed =>
	typeof cell === "string" && cell.startsWith("=") ? (engineCellFormula(cell.slice(1)) ?? "") : cell

function build(rows: Typed[][], names: { name: string; expression: string }[] = []): FormulaEngine {
	return new FormulaEngine(
		[
			{ name: "S", rows: rows.map(row => row.map(engineText)), formulas: [] },
			{ name: "T", rows: [["=S!A1", engineText("=OFFSET(S!A1,2,0)")]], formulas: [] }
		],
		names
	)
}

function value(engine: FormulaEngine, row: number, col: number, sheet = 0): unknown {
	const result = engine.result(sheet, row, col)

	return result.error === true ? `!${String(result.value)}` : result.value
}

function timed(work: () => void): number {
	const start = cpuMs()

	work()

	const spent = cpuMs() - start

	if (process.env["PRINT_TIMES"] !== undefined) process.stderr.write(`${String(spent)} ms\n`)

	return spent
}

const NUMBERS = [2, 3, 1, 4, 2, 5]

describe("an OFFSET with literal arguments", () => {
	it("counts from its cell after rows are inserted or deleted, and after that is undone", () => {
		const formulas = [
			"=SUM(OFFSET(A1,0,0,3,1))",
			"=OFFSET(A1,2,0)",
			"=SUM(A1:OFFSET(A1,2,0))",
			"=OFFSET(A3,-1,0)",
			"=OFFSET(A1,0,0)",
			"=B2*10"
		]
		const engine = build(NUMBERS.map((number, row) => [number, formulas[row] ?? null]))
		const shown = (rows: readonly number[]): unknown[] => rows.map(row => value(engine, row, 1))

		try {
			expect(shown([0, 1, 2, 3, 4, 5])).toEqual([6, 1, 6, 3, 2, 10])
			engine.insert(0, "rows", 1, 1)
			expect(shown([0, 2, 3, 4, 5, 6])).toEqual([5, 3, 5, 3, 2, 30])
			expect(value(engine, 0, 1, 1)).toBe(3)
			engine.set(0, [{ row: 1, col: 0, content: 100 }])
			expect(shown([0, 2, 3, 4, 5, 6])).toEqual([105, 3, 105, 3, 2, 30])
			engine.remove(0, "rows", 1, 1, true)
			expect(shown([0, 1, 2, 3, 4, 5])).toEqual([6, 1, 6, 3, 2, 10])
			engine.remove(0, "rows", 1, 1)
			// 2 1 4 2 5: the formula in row 2 went with it, and A3's own cell is now A2.
			expect(shown([0, 1, 2, 3, 4])).toEqual([7, 7, 2, 2, "!#REF!"])
			// The cell the first two count from is deleted with their row.
			engine.remove(0, "rows", 0, 1)
			expect(shown([0, 1, 2])).toEqual(["!#REF!", "!#REF!", "!#REF!"])
		} finally {
			engine.destroy()
		}
	})

	it("is an error once the other end of its range is deleted, on another sheet too", () => {
		const removed = (at: number): unknown[] => {
			const formulas = ["=SUM(S!A3:OFFSET(S!A6,-1,0))", "=SUM(OFFSET(S!A3,1,0):S!A7)", "=SUM(S!A1:A8)"].map(engineText)
			const engine = new FormulaEngine(
				[
					{ name: "S", rows: [1, 2, 3, 4, 5, 6, 7, 8].map(number => [number]), formulas: [] },
					{ name: "T", rows: [formulas], formulas: [] }
				],
				[]
			)

			try {
				expect([value(engine, 0, 0, 1), value(engine, 0, 1, 1), value(engine, 0, 2, 1)]).toEqual([12, 22, 36])
				engine.remove(0, "rows", at, 1)

				return [value(engine, 0, 0, 1), value(engine, 0, 1, 1), value(engine, 0, 2, 1)]
			} finally {
				engine.destroy()
			}
		}

		expect(removed(2)).toEqual(["!#REF!", "!#REF!", 33])
		expect(removed(6)).toEqual([12, "!#REF!", 29])
	})

	it("counts from its cell in a defined name", () => {
		const engine = build(
			NUMBERS.map((number, row) => [number, row === 0 ? "=Third" : null]),
			[{ name: "Third", expression: "OFFSET(S!$A$1,2,0)" }]
		)

		try {
			expect(value(engine, 0, 1)).toBe(1)
			engine.insert(0, "rows", 1, 1)
			expect(value(engine, 0, 1)).toBe(3)
			engine.remove(0, "rows", 1, 2)
			expect(value(engine, 0, 1)).toBe(4)
		} finally {
			engine.destroy()
		}
	})

	it("gives what the formulas calculated afresh give after random insertions and deletions of rows and columns", () => {
		let seed = 11
		const random = (below: number): number => {
			seed = (seed * 16807) % 2147483647

			return seed % below
		}

		for (let round = 0; round < 15; round++) {
			const cell = (): string => `${"ABCD"[random(4)] ?? "A"}${String(3 + random(6))}`
			// In F1:M1, above and beside the numbers in A3:D10.
			let texts = Array.from({ length: 8 }, (_, at) => {
				const offset = `OFFSET(${cell()},${String(random(5) - 2)},${String(random(3) - 1)}${at % 2 === 0 ? `,${String(1 + random(3))},${String(1 + random(2))}` : ""})`

				return at % 4 === 1 ? `SUM(${cell()}:${offset})` : at % 4 === 3 ? `SUM(${offset}:${cell()})` : `SUM(${offset})`
			})
			let grid: Typed[][] = Array.from({ length: 10 }, (_, row) => (row < 2 ? [] : Array.from({ length: 4 }, () => 1 + random(90))))
			let first = 5
			const placed = (): Typed[][] =>
				grid.map((line, row) => (row > 0 ? line : [...Array.from({ length: first }, () => null), ...texts.map(text => `=${text}`)]))
			const engine = build(placed())

			try {
				for (let step = 0; step < 6; step++) {
					const axis = random(3) === 0 ? "cols" : "rows"
					const at = axis === "rows" ? 1 + random(9) : random(4)
					const type = random(3) > 0 || first < 3 ? "insert" : "delete"

					texts = texts.map(text => shiftFormula(text, "S", "S", { type, axis, at, count: 1 }).formula)

					if (type === "insert") engine.insert(0, axis, at, 1)
					else engine.remove(0, axis, at, 1)

					if (axis === "cols") first += type === "insert" ? 1 : -1

					if (axis === "rows") {
						if (type === "insert") grid.splice(at, 0, [])
						else grid.splice(at, 1)
					} else
						grid = grid.map(line => {
							const next = Array.from({ length: Math.max(line.length, at) }, (_, col) => line[col] ?? null)

							if (type === "insert") next.splice(at, 0, null)
							else next.splice(at, 1)

							return next
						})

					const fresh = build(placed())

					try {
						const row = (from: FormulaEngine): unknown[] => texts.map((_, index) => value(from, 0, first + index))

						expect(row(engine), texts.join(" | ")).toEqual(row(fresh))
					} finally {
						fresh.destroy()
					}
				}
			} finally {
				engine.destroy()
			}
		}
	})

	it("carries a balance down thousands of rows, each from the cell above its own, at little cost for an edit", () => {
		const rows = 5000
		const engine = build(
			Array.from({ length: rows }, (_, row) => [1, row === 0 ? "=A1" : `=OFFSET(B${String(row + 1)},-1,0)+A${String(row + 1)}`])
		)

		try {
			expect(value(engine, rows - 1, 1)).toBe(rows)
			expect(timed(() => engine.set(0, [{ row: rows - 2, col: 0, content: 11 }]))).toBeLessThan(budget(150))
			expect(value(engine, rows - 1, 1)).toBe(rows + 10)
			expect(timed(() => engine.insert(0, "rows", rows - 1, 1))).toBeLessThan(budget(1500))
			// The row above the last is empty now.
			expect([value(engine, rows - 2, 1), value(engine, rows, 1)]).toEqual([rows + 9, 1])
		} finally {
			engine.destroy()
		}
	})
})

describe("an OFFSET with literal arguments in a workbook", () => {
	it("is right after a row is inserted, in the .xlsx cell and through undo", async () => {
		const body = `<sheetData>${NUMBERS.map((number, row) => `<row r="${String(row + 1)}"><c r="A${String(row + 1)}"><v>${String(number)}</v></c>${row === 0 ? '<c r="E1"><f>SUM(OFFSET(A1,0,0,3,1))</f><v>6</v></c>' : ""}</row>`).join("")}</sheetData>`
		const { session, info } = await openFixture(
			buildXlsx({
				sheets: [{ name: "S", body }],
				application: { name: "Microsoft Excel", version: "16.0300" },
				calcPr: 'calcId="191029"'
			})
		)
		const sheet = info.sheets[0]?.id ?? 0
		const shown = async (): Promise<string | undefined> => {
			const [tile] = (await session.tiles(sheet, Uint32Array.of(0, 0))).tiles

			return tile === undefined ? undefined : tileTexts(tile).get("0,4")
		}

		await session.intent()
		expect((await session.command({ type: "axis.insert", sheet, axis: "rows", at: 1, count: 1 })).ok).toBe(true)
		expect(await shown()).toBe("5")
		expect((await session.undo()).ok).toBe(true)
		expect(await shown()).toBe("6")
		session.close()
	})
})
