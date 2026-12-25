import { describe, expect, it } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/index"
import { engineSpillFormula, storedFormula } from "../core/sheet/refs/formulaRefs"
import { engineRows, shownResult, type Typed } from "./sheetEngineFixtures"
import { budget, cpuMs } from "./timing"

// Lookups over sorted values: LOOKUP, VLOOKUP and HLOOKUP with range_lookup TRUE, MATCH with match_type 1 and -1, and the
// next smaller or larger value and the binary searches of XMATCH and XLOOKUP. Text is ordered as a sort orders it, and a
// search reads a few cells of its range, not every one.

function engineOf(rows: Typed[][]): FormulaEngine {
	return new FormulaEngine([{ name: "S", rows: engineRows(rows, { stored: false }), formulas: [] }], [])
}

function shown(engine: FormulaEngine, row: number, col: number): unknown {
	return shownResult(engine.result(0, row, col))
}

// What the formulas give beside a table in columns A and B: written down column D.
function answers(table: Typed[][], formulas: string[]): unknown[] {
	const rows = Array.from({ length: Math.max(table.length, formulas.length) }, (_, r): Typed[] => [
		table[r]?.[0] ?? null,
		table[r]?.[1] ?? null,
		null,
		formulas[r] ?? null
	])
	const engine = engineOf(rows)

	try {
		return formulas.map((_, r) => shown(engine, r, 3))
	} finally {
		engine.destroy()
	}
}

describe("approximate lookups of text", () => {
	const SORTED: Typed[][] = [
		["Apfel", 1],
		["Öl", 2],
		["Zebra", 3]
	]

	it("order accented letters with their base letter, as a sort does", () => {
		expect(
			answers(SORTED, [
				'=LOOKUP("Zebra",A1:A3,B1:B3)',
				'=LOOKUP("zebra",A1:B3)',
				'=VLOOKUP("Zebra",A1:B3,2)',
				'=MATCH("Zebra",A1:A3,1)',
				'=VLOOKUP("Zebra",A:B,2)',
				'=LOOKUP("öl",A1:A3,B1:B3)',
				'=MATCH("Nuss",A1:A3)',
				'=XMATCH("Zebra",A1:A3,0,2)',
				'=XMATCH("Nuss",A1:A3,1)',
				'=XMATCH("Pilz",A1:A3,-1)',
				'=XMATCH("Nuss",A1:A3,1,2)',
				'=XMATCH("Pilz",A1:A3,-1,2)'
			])
		).toEqual([3, 3, 3, 3, 3, 2, 1, 3, 2, 2, 2, 2])
	})

	it("find the last text of a column for 々, which comes after it", () => {
		const texts: Typed[][] = [["apple"], ["zoo"], ["Öl"], [null], ["10x"], ["last"]]

		expect(answers(texts, ['=LOOKUP("々",A:A)', '=VLOOKUP("々",A1:A6,1)', '=MATCH("々",A1:A6)'])).toEqual(["last", "last", 6])
	})

	it("find every entry of a list sorted with SORT, hyphens and spaces among them", () => {
		const names = [
			"Smith-Jones",
			"Smithers",
			"T-shirt",
			"Tee",
			"Éclair",
			"Eis",
			"Zucker",
			"Über Uns",
			"Uhr",
			"a_b",
			"ab",
			"co-op",
			"coop",
			"Ärger",
			"Arger"
		]
		const engine = engineOf(
			names.map((name, r) => [
				name,
				null,
				`=INDEX(SORT($A$1:$A$15),${String(r + 1)})`,
				`=MATCH(C${String(r + 1)},$C$1:$C$15)`,
				`=LOOKUP(C${String(r + 1)},$C$1:$C$15)=C${String(r + 1)}`
			])
		)

		try {
			expect(names.map((_, r) => shown(engine, r, 3))).toEqual(names.map((_, r) => r + 1))
			expect(names.map((_, r) => shown(engine, r, 4))).toEqual(names.map(() => true))
		} finally {
			engine.destroy()
		}
	})

	it("find XLOOKUP's next smaller and larger text, and its binary searches", () => {
		expect(
			answers(SORTED, [
				'=XLOOKUP("Nuss",A1:A3,B1:B3,"none",1)',
				'=XLOOKUP("Pilz",A1:A3,B1:B3,"none",-1)',
				'=XLOOKUP("Nuss",A:A,B:B,"none",1)',
				'=XLOOKUP("zebra",A1:A3,B1:B3,"none",0,2)',
				'=XLOOKUP("Nuss",A1:A3,B1:B3,"none",0,2)',
				'=XLOOKUP("Nuss",A1:A3,B1:B3,"none",1,2)',
				'=XLOOKUP("Pilz",A1:A3,B1:B3,"none",-1,2)',
				'=XLOOKUP("Zwiebel",A1:A3,B1:B3,"none",1,2)'
			])
		).toEqual([2, 2, 2, 3, "none", 2, 2, "none"])
	})
})

describe("binary searches", () => {
	const ASCENDING: Typed[][] = [[10], [20], [null], [20], ["text"], [30], [40]]
	const DESCENDING: Typed[][] = [[40], [30], [null], [20], ["text"], [20], [10]]

	it("of XMATCH find the last of equal values, or the value on the side asked for", () => {
		expect(
			answers(ASCENDING, [
				"=XMATCH(20,A1:A7,0,2)",
				"=XMATCH(25,A1:A7,0,2)",
				"=XMATCH(25,A1:A7,-1,2)",
				"=XMATCH(25,A1:A7,1,2)",
				"=XMATCH(5,A1:A7,-1,2)",
				"=XMATCH(5,A1:A7,1,2)",
				"=XMATCH(45,A1:A7,1,2)",
				"=XMATCH(35,A1:A300,1,2)"
			])
		).toEqual([4, "!#N/A", 4, 6, "!#N/A", 1, "!#N/A", 7])
		expect(
			answers(DESCENDING, [
				"=XMATCH(20,A1:A7,0,-2)",
				"=XMATCH(25,A1:A7,0,-2)",
				"=XMATCH(25,A1:A7,-1,-2)",
				"=XMATCH(25,A1:A7,1,-2)",
				"=XMATCH(5,A1:A7,-1,-2)",
				"=XMATCH(5,A1:A7,1,-2)",
				"=XMATCH(45,A1:A7,-1,-2)"
			])
		).toEqual([6, "!#N/A", 4, 2, "!#N/A", 7, 1])
	})

	it("of XLOOKUP answer as XMATCH's", () => {
		expect(
			answers(
				DESCENDING.map(([key], r) => [key ?? null, r + 1]),
				[
					"=XLOOKUP(20,A1:A7,B1:B7,0,0,-2)",
					"=XLOOKUP(25,A1:A7,B1:B7,0,-1,-2)",
					"=XLOOKUP(25,A1:A7,B1:B7,0,1,-2)",
					"=XLOOKUP(45,A1:A7,B1:B7,0,-1,-2)",
					"=XLOOKUP(25,A1:A7,B1:B7,0,-1)",
					"=XLOOKUP(20,A1:A7,B1:B7,0,-1,-1)",
					"=XLOOKUP(20,A1:A7,B1:B7,0,1)"
				]
			)
		).toEqual([6, 4, 2, 1, 4, 6, 4])
	})

	it("of LOOKUP read vectors, blocks and computed arrays", () => {
		const table: Typed[][] = [
			[1, "a"],
			[2, "b"],
			[null, "c"],
			[4, "d"]
		]

		expect(
			answers(table, [
				"=LOOKUP(3,A1:A4,B1:B4)",
				"=LOOKUP(3,A1:B4)",
				"=LOOKUP(9,A1:A4,B1:B3)",
				"=LOOKUP(9,A1:A4,A1:B4)",
				"=LOOKUP(9,A1:A4)",
				"=LOOKUP(2,{1,2,3},{7,8,9})",
				"=LOOKUP(2,{1,2,3;7,8,9})",
				'=LOOKUP(2,1/(B1:B4<>"d"),B1:B4)',
				"=LOOKUP(0,A1:A4)",
				"=LOOKUP(9.99E+307,A:A)",
				"=LOOKUP(9.99E+307,A:A,B:B)"
			])
		).toEqual(["b", "b", "d", "!#N/A", 4, 8, 8, "c", "!#N/A", 4, "d"])
	})
})

describe("approximate lookups over blank rows below the table", () => {
	it("answer as over the table alone where it is sorted, and as before where it is not", () => {
		const formulas = (end: number): string[] =>
			[0, 1, 2, 5, 7, 9, 12].flatMap(key => [
				`=MATCH(${String(key)},A$1:A$${String(end)})`,
				`=LOOKUP(${String(key)},A$1:A$${String(end)})`,
				`=MATCH(${String(key)},B$1:B$${String(end)},-1)`
			])
		const table = Array.from({ length: 6 }, (_, r): Typed[] => [r * 2, 12 - r * 2])

		expect(answers(table, formulas(1000))).toEqual(answers(table, formulas(6)))
		// Not sorted: where the search ends depends on where it starts, in the middle of the range, blank rows included.
		expect(answers([[5], [1], [9], [2], [8]], ["=MATCH(6,A1:A5)", "=MATCH(6,A1:A8)", "=MATCH(6,A1:A12)"])).toEqual([2, 4, 2])
	})

	it("see values written, spilled and moved into those rows", () => {
		// Column D makes the sheet longer than its table.
		const rows = Array.from({ length: 300 }, (_, r): Typed[] => [r < 5 ? r : null, r < 5 ? `v${String(r)}` : null, null, 1])

		rows[0]?.push("=VLOOKUP(1000,A$1:B$200,2)", "=MATCH(1000,A$1:A$200)", "=LOOKUP(1000,A$1:A$200,B$1:B$200)")

		const engine = engineOf(rows)
		const read = (row = 0): unknown[] => [4, 5, 6].map(col => shown(engine, row, col))

		try {
			expect(read()).toEqual(["v4", 5, "v4"])

			engine.set(0, [
				{ row: 59, col: 0, content: 77 },
				{ row: 59, col: 1, content: "new" }
			])
			expect(read()).toEqual(["new", 60, "new"])

			engine.set(0, [{ row: 59, col: 0, content: null }])
			expect(read()).toEqual(["v4", 5, "v4"])

			engine.set(0, [
				{ row: 9, col: 0, content: engineSpillFormula(storedFormula("SEQUENCE(100)")) ?? "", spill: { rows: 1, cols: 1 } }
			])
			expect(read()[1]).toBe(109)

			engine.set(0, [{ row: 9, col: 0, content: null }])
			expect(read()[1]).toBe(5)

			engine.insert(0, "rows", 1, 20)
			expect(read()).toEqual(["v4", 25, "v4"])
		} finally {
			engine.destroy()
		}
	})

	it("see values written along a row", () => {
		const engine = engineOf([[1, 2, 3], ["a", "b", "c"], ["=HLOOKUP(99,A1:Z2,2)"], Array.from({ length: 26 }, () => 1)])

		try {
			expect(shown(engine, 2, 0)).toBe("c")

			engine.set(0, [
				{ row: 0, col: 9, content: 50 },
				{ row: 1, col: 9, content: "z" }
			])
			expect(shown(engine, 2, 0)).toBe("z")
		} finally {
			engine.destroy()
		}
	})

	it("cost no read of each of them", { timeout: budget(60_000) }, () => {
		const rows = Array.from({ length: 3000 }, (_, r): Typed[] => {
			const key = String(r % 60)

			return [
				r < 50 ? r : null,
				r < 50 ? r : null,
				`=VLOOKUP(${key},$A$1:$B$10000,2)+MATCH(${key},$A$1:$A$10000)+LOOKUP(${key},$A$1:$A$10000,$B$1:$B$10000)`
			]
		})
		const start = cpuMs()
		const engine = engineOf(rows)

		try {
			expect(shown(engine, 2999, 2)).toBe(49 + 50 + 49)
			// Reading the blank rows took about 3 s for each of VLOOKUP and MATCH, and 7 s for LOOKUP.
			expect(cpuMs() - start).toBeLessThan(budget(2_000))
		} finally {
			engine.destroy()
		}
	})
})

describe("next smaller and larger text at scale", () => {
	it("cost no sort key per value read, with spaces, hyphens and accents in the text", { timeout: budget(120_000) }, () => {
		const count = 2000
		const last = String(count)
		const names = Array.from({ length: count }, (_, r) => `Customer-name ${String(r + 1).padStart(5, "0")} é`)
		const build = (list: string[]): { cost: number; shown: unknown[] } => {
			const start = cpuMs()
			const engine = engineOf(
				list.map((name, r) => {
					const key = `A${String(r + 1)}&"q"`

					return [
						name,
						name,
						`=XMATCH(${key},$A$1:$A$${last},-1)`,
						`=XMATCH(${key},$A$1:$A$${last},1)`,
						`=XLOOKUP(${key},$A$1:$A$${last},$B$1:$B$${last},"none",-1)`,
						`=XLOOKUP(${key},$A$1:$A$${last},$B$1:$B$${last},"none",1)`
					]
				})
			)

			try {
				return { cost: cpuMs() - start, shown: [2, 3, 4, 5].map(col => shown(engine, 0, col)) }
			} finally {
				engine.destroy()
			}
		}
		const ascending = build(names)
		const descending = build(names.toReversed())

		expect(ascending.shown).toEqual([1, 2, names[0], names[1]])
		expect(descending.shown).toEqual([1, "!#N/A", names[count - 1], "none"])
		// Up to three keys per value read took 28 s for the four columns.
		expect(ascending.cost).toBeLessThan(budget(5_000))
		expect(descending.cost).toBeLessThan(budget(5_000))
	})
})

describe("sorted lookups at scale", () => {
	it("build and recalculate thousands of them over one table in linear time", { timeout: budget(60_000) }, () => {
		const count = 5000
		const last = String(count)
		const rows = Array.from({ length: count }, (_, r): Typed[] => {
			const key = `A${String(r + 1)}`

			return [
				r,
				r * 2,
				`=LOOKUP(${key},$A$1:$A$${last},$B$1:$B$${last})`,
				`=LOOKUP(${key},$A$1:$B$${last})`,
				`=XMATCH(${key},$A$1:$A$${last},0,2)`
			]
		})
		let start = cpuMs()
		const engine = engineOf(rows)
		const built = cpuMs() - start

		try {
			expect([2, 3, 4].map(col => shown(engine, count - 1, col))).toEqual([(count - 1) * 2, (count - 1) * 2, count])

			start = cpuMs()
			engine.set(0, [{ row: 0, col: 0, content: -1 }])
			const edited = cpuMs() - start

			expect([2, 3, 4].map(col => shown(engine, 7, col))).toEqual([14, 14, 8])
			// Copying the vectors at each call took over 3 s for each of the three, to build and again per edit.
			expect(built).toBeLessThan(budget(2_000))
			expect(edited).toBeLessThan(budget(1_000))
		} finally {
			engine.destroy()
		}
	})
})
