import { describe, expect, it } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/index"
import { inThreadSheetHost } from "../dom/sheet/host"
import { engineCellFormula, shiftFormula, storedFormula } from "../core/sheet/refs/formulaRefs"
import { buildXlsx } from "./oracles/sheet/synthetic"
import { tileTexts } from "./sheetSessionFixtures"
import { budget, cpuMs } from "./timing"

// SUMIF and AVERAGEIF read their sum_range from its upper-left cell at their range's size (support.microsoft.com "SUMIF
// function"), a whole column on either side too.

type Typed = string | number | null

const engineText = (cell: Typed): Typed =>
	typeof cell === "string" && cell.startsWith("=") ? (engineCellFormula(storedFormula(cell.slice(1))) ?? "") : cell

function build(rows: Typed[][], other: Typed[][] = []): FormulaEngine {
	return new FormulaEngine(
		[
			{ name: "S", rows: rows.map(row => row.map(engineText)), formulas: [] },
			{ name: "T", rows: other.map(row => row.map(engineText)), formulas: [] }
		],
		[]
	)
}

function results(engine: FormulaEngine, rows: number, col: number): unknown[] {
	return Array.from({ length: rows }, (_, row) => {
		const result = engine.result(0, row, col)

		return result.error === true ? `!${String(result.value)}` : result.value
	})
}

function set(engine: FormulaEngine, row: number, col: number, content: Typed): void {
	engine.set(0, [{ row, col, content: engineText(content) }])
}

// A1:A5 = 1 2 3 4 5, B1:B7 = 10 20 30 40 50 600 7000.
const DATA: Typed[][] = [
	[1, 10],
	[2, 20],
	[3, 30],
	[4, 40],
	[5, 50],
	[null, 600],
	[null, 7000]
]
const withFormulas = (formulas: string[]): Typed[][] => DATA.map(([a = null, b = null], row) => [a, b, null, formulas[row] ?? null])

describe("a sum_range of another size than its range", () => {
	it("is read from its first cell at the range's size where one of the two is a whole column", () => {
		const engine = build(
			withFormulas([
				'=SUMIF(A2:A5,">2",B:B)',
				'=SUMIF(A:A,">2",B1:B2)',
				'=SUMIF(A:A,">2",B1)',
				'=SUMIF(A:A,">2",B2:B3)',
				'=AVERAGEIF(A2:A5,">2",B:B)',
				'=AVERAGEIF(A:A,">3",$B$1:$B$2)',
				'=SUMIF(A:A,">2",B:B)'
			])
		)

		try {
			// A3:A5 meet the criterion: B2:B4 below A2:A5's first cell, B3:B5 beside them, B4:B6 from B2.
			expect(results(engine, 7, 3)).toEqual([90, 120, 120, 690, 30, 45, 120])
		} finally {
			engine.destroy()
		}
	})

	it("is read so along a row, across two columns, on another sheet and where a criterion meets empty cells", () => {
		const engine = build(
			withFormulas([
				'=SUMIF(5:5,">0",T!A1:B1)',
				'=SUMIF(A:B,">39",T!A1)',
				'=SUMIF(T!A:A,">1",B1:B2)',
				'=SUMIF(A:A,"",T!B1:B2)',
				'=SUMIF(A:A,">2",OFFSET(B1,0,0))'
			]),
			[
				[1, 2, 3],
				[4, 5, 6],
				[7, 8, 9],
				[10, 11, 12],
				[null, 100],
				[null, 200],
				[null, 300],
				[null, 400],
				[null, 500]
			]
		)

		try {
			// A5, B5 and D5: T!A1, T!B1 and T!D1. B4:B7: T!B4:B7. T!A2:A4: B2:B4. A6 down is empty: T!B6:B9.
			expect(results(engine, 5, 3)).toEqual([3, 611, 90, 1400, 120])
		} finally {
			engine.destroy()
		}
	})

	it("calculates again when a cell past the written sum_range changes, after rows are inserted above too", () => {
		const engine = build(withFormulas(['=SUMIF(A:A,">2",B1:B2)', '=SUMIF(A2:A5,">2",B:B)']))

		try {
			set(engine, 4, 1, 51)
			set(engine, 5, 0, 9)
			expect(results(engine, 2, 3)).toEqual([721, 90])
			engine.insert(0, "rows", 0, 1)
			// B2:B3 is still read beside A:A from B2. The whole column starts in row 1: B1:B4 for A3:A6, B1 empty.
			expect(results(engine, 3, 3)).toEqual([null, 7691, 60])
			set(engine, 7, 1, 7001)
			expect(results(engine, 3, 3)).toEqual([null, 7692, 60])
		} finally {
			engine.destroy()
		}
	})

	it("leaves out the formula's own cell under the column it sums, and is a circle where it meets the criterion", () => {
		const engine = build([
			["a", 1],
			["b", 2],
			["a", 4],
			[null, '=SUMIF(A:A,"a",B1:B3)']
		])

		try {
			expect(results(engine, 4, 1)).toEqual([1, 2, 4, 5])
			set(engine, 0, 1, 10)
			expect(results(engine, 4, 1)).toEqual([10, 2, 4, 14])
			set(engine, 3, 0, "a")
			expect(results(engine, 4, 1)).toEqual([10, 2, 4, "!#CYCLE!"])
		} finally {
			engine.destroy()
		}
	})

	it("is read once for formulas filled down, which follow every edit of what they read", () => {
		const count = 20_000
		const keys = 1000
		const engine = build(
			Array.from({ length: count }, (_, row) => [
				row % keys,
				1,
				null,
				...(row < keys
					? [row, `=SUMIF($A$1:$A$${String(count)},D${String(row + 1)},B:B)`, `=AVERAGEIF(A:A,D${String(row + 1)},B$1)`]
					: [])
			])
		)
		const shown = (): unknown[][] => [0, keys - 1].map(row => [engine.result(0, row, 4).value, engine.result(0, row, 5).value])
		const start = cpuMs()

		try {
			expect(shown()).toEqual([
				[20, 1],
				[20, 1]
			])
			// The last row's amount, past the written B$1, and its key.
			set(engine, count - 1, 1, 22)
			expect(shown()).toEqual([
				[20, 1],
				[41, 2.05]
			])
			set(engine, count - 1, 0, 0)
			expect(shown()).toEqual([
				[42, 2],
				[19, 1]
			])
			engine.insert(0, "rows", count - 1, 1)
			expect(shown()).toEqual([
				[42, 2],
				[19, 1]
			])
			expect(cpuMs() - start).toBeLessThan(budget(1500))
		} finally {
			engine.destroy()
		}
	})

	it("gives what the formula calculated afresh gives after random insertions and deletions", () => {
		const own = "S"
		const formulas = [
			'SUMIF(A3:A9,">2",B:B)',
			'SUMIF(A:A,">2",B2:B4)',
			'SUMIF(A3:A9,">2",B1)',
			'AVERAGEIF(A2:A6,">0",B:B)',
			'SUMIF(A4:A8,"<9",B1:B3)'
		]
		let seed = 7
		const random = (below: number): number => {
			seed = (seed * 16807) % 2147483647

			return seed % below
		}

		for (let round = 0; round < 12; round++) {
			// The formulas in row 1 of E on, the data in A2:B12.
			const grid: Typed[][] = Array.from({ length: 12 }, (_, row) => (row === 0 ? [null, null] : [random(6), random(90) + 1]))
			let texts = formulas

			grid[0] = [null, null, null, null, ...texts.map(text => `=${text}`)]

			const engine = build(grid)

			try {
				for (let step = 0; step < 6; step++) {
					const at = 1 + random(10)
					const insert = random(3) > 0

					texts = texts.map(
						text => shiftFormula(text, own, own, { type: insert ? "insert" : "delete", axis: "rows", at, count: 1 }).formula
					)

					if (insert) {
						engine.insert(0, "rows", at, 1)
						grid.splice(at, 0, [random(6), 5])
						engine.set(0, [
							{ row: at, col: 0, content: grid[at]?.[0] ?? null },
							{ row: at, col: 1, content: 5 }
						])
					} else {
						engine.remove(0, "rows", at, 1)
						grid.splice(at, 1)
					}

					const fresh = build([[null, null, null, null, ...texts.map(text => `=${text}`)], ...grid.slice(1)])

					try {
						const row = (from: FormulaEngine): unknown[] => texts.map((_, index) => from.result(0, 0, 4 + index).value)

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
})

describe("a sum_range of another size in a workbook", () => {
	it("keeps its total right when an amount changes, and saves it", async () => {
		const row = (index: number, amount: number, extra = ""): string =>
			`<row r="${String(index)}"><c r="A${String(index)}" t="str"><v>${index % 2 === 0 ? "Rent" : "Food"}</v></c><c r="B${String(index)}"><v>${String(amount)}</v></c>${extra}</row>`
		const formula = (cell: string, text: string, stored: number): string => `<c r="${cell}"><f>${text}</f><v>${String(stored)}</v></c>`
		const bytes = buildXlsx({
			sheets: [
				{
					name: "S",
					body: `<sheetData>${row(1, 1, formula("D1", 'SUMIF(A:A,"Rent",B1:B2)', 10))}${row(2, 2, formula("D2", 'SUMIF(A2:A4,"Rent",B:B)', 4))}${row(3, 3, formula("D3", "D1*2", 20))}${row(4, 8)}</sheetData>`
				}
			],
			application: { name: "Microsoft Excel", version: "16.0300" },
			calcPr: 'calcId="191029"'
		})
		const slicing = { sliceMs: 1e6, now: () => 0, pause: () => Promise.resolve() }
		const opened = await inThreadSheetHost().open(bytes, { kind: "xlsx", slicing }, () => undefined)

		if (opened.kind !== "opened") throw new Error(`expected an open, got ${opened.kind}`)

		const { session, info } = opened
		const sheet = info.sheets[0]?.id ?? 0

		await session.intent()

		const done = await session.command({
			type: "cells.set",
			sheet,
			cells: { rows: Uint32Array.of(3), cols: Uint16Array.of(1), inputs: ["9"] }
		})

		expect(done.ok).toBe(true)

		const [tile] = (await session.tiles(sheet, Uint32Array.of(0, 0))).tiles

		if (tile === undefined) throw new Error("no tile")

		const texts = tileTexts(tile)

		expect([texts.get("0,3"), texts.get("1,3"), texts.get("2,3")]).toEqual(["11", "4", "22"])
		session.close()
	})
})
