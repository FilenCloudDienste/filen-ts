import { describe, expect, it } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/index"
import { engineSpillFormula, storedFormula } from "../core/sheet/refs/formulaRefs"
import { engineRows, shownResult, type Typed } from "./sheetEngineFixtures"
import { budget, cpuMs } from "./timing"

// Exact lookups (VLOOKUP, HLOOKUP, MATCH, XLOOKUP) into a range searched again read its index, kept until a value in
// the range changes: each answer stays the one a read of the whole range gives, and n lookups into n rows cost about
// n, at build and at an edit of the range.

const ROWS = 64

function engineOf(rows: Typed[][]): FormulaEngine {
	return new FormulaEngine([{ name: "S", rows: engineRows(rows, { stored: false }), formulas: [] }], [])
}

function shown(engine: FormulaEngine, row: number, col: number): unknown {
	return shownResult(engine.result(0, row, col))
}

// Keys k0..k63 in A, their numbers in B; lookups in D from row 0.
function table(lookups: string[]): Typed[][] {
	return Array.from({ length: Math.max(ROWS, lookups.length) }, (_, r) => [
		r < ROWS ? `k${String(r)}` : null,
		r < ROWS ? r : null,
		null,
		lookups[r] ?? null
	])
}

describe("exact lookups read an index of their range", () => {
	it("answer as a full read does, text without case, from the first or the last", () => {
		const engine = engineOf(
			table([
				'=VLOOKUP("k5",$A$1:$B$64,2,FALSE)',
				'=VLOOKUP("K5",$A$1:$B$64,2,FALSE)',
				'=MATCH("k63",$A$1:$A$64,0)',
				'=XLOOKUP("k10",$A$1:$A$64,$B$1:$B$64)',
				'=XLOOKUP("nope",$A$1:$A$64,$B$1:$B$64,"none")',
				"=MATCH(7,$B$1:$B$64,0)",
				'=MATCH("7",$B$1:$B$64,0)',
				'=VLOOKUP("k5",$A:$B,2,FALSE)',
				'=VLOOKUP("k6",$A:$B,2,FALSE)'
			])
		)

		try {
			expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map(r => shown(engine, r, 3))).toEqual([5, 5, 64, 10, "none", 8, "!#N/A", 5, 6])
		} finally {
			engine.destroy()
		}
	})

	it("answer HLOOKUP across a row, and follow an edit of it", () => {
		const keys: Typed[] = Array.from({ length: ROWS }, (_, c) => `h${String(c)}`)
		const engine = engineOf([keys, keys.map((_, c) => c), ['=HLOOKUP("H9",$A$1:$BL$2,2,FALSE)', '=HLOOKUP("h9",$A$1:$BL$2,2,FALSE)']])

		try {
			expect([shown(engine, 2, 0), shown(engine, 2, 1)]).toEqual([9, 9])

			engine.set(0, [{ row: 0, col: 9, content: "x" }])
			expect([shown(engine, 2, 0), shown(engine, 2, 1)]).toEqual(["!#N/A", "!#N/A"])
		} finally {
			engine.destroy()
		}
	})

	it("follows an edit of the range, of a formula feeding it, and rows inserted above it", () => {
		const rows = table([
			'=VLOOKUP("k5",$A$1:$B$64,2,FALSE)',
			'=VLOOKUP("k5",$A$1:$B$64,2,FALSE)',
			'=MATCH("x",$A$1:$A$64,0)',
			'=MATCH("y",$A$1:$A$64,0)',
			'=XLOOKUP("k5",$A$1:$A$64,$B$1:$B$64,"none",0,-1)',
			'=MATCH("k30",INDIRECT("A1:A64"),0)',
			'=MATCH("k30",INDIRECT("A1:A64"),0)'
		])

		// A20 reads F1: a formula in the searched range.
		rows[19] = ["=F1", 19, null, rows[19]?.[3] ?? null]
		rows[0] = ["k0", 0, null, rows[0]?.[3] ?? null, null, "k19"]

		const engine = engineOf(rows)

		try {
			expect([0, 1, 2, 3, 4, 5, 6].map(r => shown(engine, r, 3))).toEqual([5, 5, "!#N/A", "!#N/A", 5, 31, 31])

			// A second k5 below the first: the first still answers VLOOKUP, the last XLOOKUP from the end.
			engine.set(0, [{ row: 40, col: 0, content: "K5" }])
			expect([0, 1, 4].map(r => shown(engine, r, 3))).toEqual([5, 5, 40])

			// The first k5 gone.
			engine.set(0, [{ row: 5, col: 0, content: "x" }])
			expect([0, 1, 2, 4].map(r => shown(engine, r, 3))).toEqual([40, 40, 6, 40])

			// A formula in the range changes through the cell it reads.
			engine.set(0, [{ row: 0, col: 5, content: "y" }])
			expect(shown(engine, 3, 3)).toBe(20)

			// Rows inserted above the table move it, and every answer with it; INDIRECT reads the rows now at A1:A64.
			engine.insert(0, "rows", 0, 2)
			expect([2, 3, 4, 5, 6, 7, 8].map(r => shown(engine, r, 3))).toEqual([40, 40, 6, 20, 40, 33, 33])
		} finally {
			engine.destroy()
		}
	})

	it("follows a spill growing and shrinking in the searched range", () => {
		const rows: Typed[][] = Array.from({ length: ROWS }, () => [null, null, null])

		rows[0] = [null, null, "=MATCH(40,$A$1:$A$64,0)"]
		rows[1] = [null, null, "=MATCH(40,$A$1:$A$64,0)"]

		const engine = engineOf(rows)
		const spill = (count: number): void => {
			engine.set(0, [
				{
					row: 0,
					col: 0,
					content: engineSpillFormula(storedFormula(`SEQUENCE(${String(count)})`)) ?? "",
					spill: { rows: 1, cols: 1 }
				}
			])
		}

		try {
			spill(10)
			expect([shown(engine, 0, 2), shown(engine, 1, 2)]).toEqual(["!#N/A", "!#N/A"])

			spill(50)
			expect([shown(engine, 0, 2), shown(engine, 1, 2)]).toEqual([40, 40])

			spill(20)
			expect([shown(engine, 0, 2), shown(engine, 1, 2)]).toEqual(["!#N/A", "!#N/A"])
		} finally {
			engine.destroy()
		}
	})
})

describe("exact lookups on an iterated circle", () => {
	it("read the circle's values of each round", () => {
		const rows: Typed[][] = Array.from({ length: 40 }, (_, r) => [100 + r])

		// C1 counts up to 5 through itself; A40 follows it, and B1 and B2 find A40's final 6 in the range holding it.
		rows[39] = ["=C1+1"]
		rows[0] = [100, "=IFERROR(MATCH(6,$A$1:$A$40,0),0)", "=MIN(C1+1,5)+0*B1+0*B2"]
		rows[1] = [101, "=IFERROR(MATCH(6,$A$1:$A$40,0),0)"]

		const engine = new FormulaEngine(
			[{ name: "S", rows: engineRows(rows, { stored: false }), formulas: [] }],
			[],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			{ count: 100, delta: 0.001 }
		)

		try {
			expect([shown(engine, 0, 2), shown(engine, 39, 0), shown(engine, 0, 1), shown(engine, 1, 1)]).toEqual([5, 6, 40, 40])
		} finally {
			engine.destroy()
		}
	})
})

describe("exact lookups at scale", () => {
	it("index a sparse whole column of a tall sheet by its stored cells", { timeout: budget(60_000) }, () => {
		const engine = engineOf([
			["a", 1, null, '=VLOOKUP("a",$A:$B,2,FALSE)'],
			["b", 2, null, '=VLOOKUP("b",$A:$B,2,FALSE)']
		])

		try {
			// A cell in the grid's last row makes the sheet a million rows tall.
			engine.set(0, [{ row: 1_048_575, col: 25, content: "x" }])

			const runs: number[] = []

			for (let edit = 0; edit < 20; edit++) {
				const start = cpuMs()

				engine.set(0, [{ row: 0, col: 0, content: edit % 2 === 0 ? "c" : "a" }])
				runs.push(cpuMs() - start)
				expect([shown(engine, 0, 3), shown(engine, 1, 3)]).toEqual([edit % 2 === 0 ? "!#N/A" : 1, 2])
			}

			// Indexed up to the sheet's height, each edit took about 36 ms; its two stored cells take well under one.
			expect(runs.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(budget(200))
		} finally {
			engine.destroy()
		}
	})

	it("build and recalculate 10,000 VLOOKUPs into 10,000 rows in linear time", { timeout: budget(60_000) }, () => {
		const count = 10_000
		const rows: Typed[][] = Array.from({ length: count }, (_, r) => [
			`key${String(r)}`,
			r,
			`=VLOOKUP("key${String(count - 1 - r)}",$A$1:$B$${String(count)},2,FALSE)`
		])
		let start = cpuMs()
		const engine = engineOf(rows)
		const built = cpuMs() - start

		try {
			expect(shown(engine, 0, 2)).toBe(count - 1)
			expect(shown(engine, count - 1, 2)).toBe(0)

			// An edit of the key column recalculates every lookup into it.
			start = cpuMs()
			engine.set(0, [{ row: 0, col: 0, content: `key${String(count - 1)}` }])
			const edited = cpuMs() - start

			expect(shown(engine, 0, 2)).toBe(0)
			expect(shown(engine, 1, 2)).toBe(count - 2)

			// A full read per lookup took about 2.5 s to build and as long per edit.
			expect(built).toBeLessThan(budget(1_500))
			expect(edited).toBeLessThan(budget(500))
		} finally {
			engine.destroy()
		}
	})
})
