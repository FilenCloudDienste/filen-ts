import { describe, expect, it, vi } from "vitest"
import { FormulaEngine, type EngineCell, type EngineSheet } from "../core/sheet/formula/index"
import {
	criteriaGroup,
	criteriaPositions,
	criteriaValues,
	criteriaValuesSet,
	type CriteriaGraph,
	type CriteriaGroup
} from "../core/sheet/formula/criteriaCache"
import { engineCellFormula } from "../core/sheet/refs/formulaRefs"
import { rng } from "./mulberry32"

type Typed = string | number | boolean | null

function content(cell: Typed): EngineCell["content"] {
	return typeof cell === "string" && cell.startsWith("=") ? (engineCellFormula(cell.slice(1)) ?? "") : cell
}

function build(rows: Typed[][]): FormulaEngine {
	const sheets: EngineSheet[] = [{ name: "S", rows: rows.map(row => row.map(content)), formulas: [] }]

	return new FormulaEngine(sheets, [])
}

// Every formula cell's value ("!" before an error's text) by "row,col".
function results(engine: FormulaEngine, rows: Typed[][]): Record<string, unknown> {
	const out: Record<string, unknown> = {}

	rows.forEach((row, r) =>
		row.forEach((cell, c) => {
			if (typeof cell !== "string" || !cell.startsWith("=")) return

			const result = engine.result(0, r, c)

			out[`${String(r)},${String(c)}`] = result.error === true ? `!${String(result.value)}` : result.value
		})
	)

	return out
}

// The cells `work` has the engine read from its graph.
function graphReads(engine: FormulaEngine, work: () => void): number {
	const inner = Reflect.get(engine, "engine") as { dependencyGraph: { getScalarValue: (address: unknown) => unknown } }
	const reads = vi.spyOn(inner.dependencyGraph, "getScalarValue")

	try {
		work()

		return reads.mock.calls.length
	} finally {
		reads.mockRestore()
	}
}

const ROWS = 80
const KEYS = ["a", "b", "c", "A", 1, 2, true, null]

// Keys in A, numbers in B, a formula over B in C (recalculated, so its change is reported by the engine, not typed),
// and in D..K the criteria functions over A:C, over fixed ranges, whole columns and growing ones, most sharing their
// ranges and criteria so their results are kept and reused.
function sheet(): Typed[][] {
	const rows: Typed[][] = []

	for (let r = 0; r < ROWS; r++) {
		const n = r + 1

		rows.push([
			KEYS[r % KEYS.length] ?? null,
			r % 7 === 0 ? "x" : r * 3 - 40,
			`=B${String(n)}*2`,
			`=SUMIF($A$1:$A$${String(ROWS)},A${String(n)},$B$1:$B$${String(ROWS)})`,
			`=COUNTIF(A:A,A${String(n)})`,
			`=SUMIFS(C:C,A:A,A${String(n)},B:B,">0")`,
			`=AVERAGEIF($A$1:$A$${String(ROWS)},A${String(n)},$C$1:$C$${String(ROWS)})`,
			`=MAXIFS($C$1:$C$${String(ROWS)},$A$1:$A$${String(ROWS)},A${String(n)})`,
			`=MINIFS($B$1:$B$${String(ROWS)},$A$1:$A$${String(ROWS)},"<>"&A${String(n)})`,
			`=COUNTIFS($A$1:A${String(n)},A${String(n)})`,
			`=COUNTIF($C$1:$C$${String(ROWS)},">"&B${String(n)})`
		])
	}

	return rows
}

describe("criteria functions keeping their results and ranges", () => {
	it("give what a fresh engine gives after every edit: typed, cleared, recalculated to an error", () => {
		const rows = sheet()
		const engine = build(rows)
		const next = rng(7)

		try {
			expect(results(engine, rows)).toEqual(results(build(rows), rows))

			for (let step = 0; step < 60; step++) {
				const row = Math.floor(next() * ROWS)
				const kind = Math.floor(next() * 4)
				let col: number
				let value: Typed

				if (kind === 0) {
					// A key typed (or cleared): what the criteria ranges hold.
					col = 0
					value = KEYS[Math.floor(next() * KEYS.length)] ?? null
				} else if (kind === 1) {
					// A number typed into B: C's formula recalculates, a change the engine reports as it calculates.
					col = 1
					value = Math.floor(next() * 100) - 50
				} else if (kind === 2) {
					// A cell cleared.
					col = 1
					value = null
				} else {
					// Text typed into B: C's formula gives #VALUE!, which the sums over C give.
					col = 1
					value = "x"
				}

				const line = rows[row] ?? []

				line[col] = value
				engine.set(0, [{ row, col, content: content(value) }])

				const fresh = build(rows)

				try {
					expect(results(engine, rows), `step ${String(step)}: ${String(row)},${String(col)} = ${String(value)}`).toEqual(
						results(fresh, rows)
					)
				} finally {
					fresh.destroy()
				}
			}
		} finally {
			engine.destroy()
		}
	})

	it("follow rows inserted and removed above their ranges", () => {
		const rows = sheet()
		const engine = build(rows)

		try {
			const before = engine.result(0, 10, 3).value

			engine.insert(0, "rows", 0, 2)
			// The formula of row 11 is now in row 13; a key written in a new row above the ranges is outside them.
			engine.set(0, [{ row: 0, col: 0, content: "a" }])
			expect(engine.result(0, 12, 3).value).toBe(before)

			engine.remove(0, "rows", 0, 2)
			expect(engine.result(0, 10, 3).value).toBe(before)

			// Within the ranges again: row 1's key "a" changed to "b".
			engine.set(0, [{ row: 0, col: 0, content: "b" }])

			const changed = rows.map(line => [...line])
			const first = changed[0] ?? []

			first[0] = "b"

			const fresh = build(changed)

			try {
				expect(results(engine, changed)).toEqual(results(fresh, changed))
			} finally {
				fresh.destroy()
			}
		} finally {
			engine.destroy()
		}
	})

	// The circle's values change in its rounds without the engine reporting them: nothing kept from a round outlives it.
	it("read a circle's latest values at each round of an iteration", () => {
		const rows: EngineSheet["rows"] = [[null, '=1+SUMIF(C1:C40,">0")/2', "=B1"]]

		for (let r = 1; r < 40; r++) rows.push([null, null, 0])

		const engine = new FormulaEngine(
			[{ name: "S", rows, formulas: [] }],
			[],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			{ count: 100, delta: 0.000_001 }
		)

		try {
			// B1 = 1 + B1/2 settles at 2.
			expect(engine.result(0, 0, 1).value).toBeCloseTo(2, 4)
		} finally {
			engine.destroy()
		}
	})

	// A column of n calls over the same n-cell ranges reads them about n times per recalculation, not n²: with nothing
	// kept, every call would read both ranges from the graph again.
	it("read their ranges once per recalculation, not once per call", () => {
		const n = 1500
		const rows: Typed[][] = []

		for (let r = 0; r < n; r++)
			rows.push([`k${String(r % 40)}`, r, `=SUMIF($A$1:$A$${String(n)},A${String(r + 1)},$B$1:$B$${String(n)})`])

		const engine = build(rows)

		try {
			const inner = Reflect.get(engine, "engine") as { dependencyGraph: { getScalarValue: (address: unknown) => unknown } }
			const reads = vi.spyOn(inner.dependencyGraph, "getScalarValue")

			try {
				// A key changed in the criteria range: every call recalculates.
				engine.set(0, [{ row: 0, col: 0, content: "k1" }])

				const first = rows[0] ?? []

				first[0] = "k1"

				const expected = rows.reduce((sum, row) => sum + (row[0] === "k1" ? Number(row[1]) : 0), 0)

				expect(engine.result(0, 1, 2).value).toBe(expected)
				expect(reads.mock.calls.length).toBeLessThan(n * 10)
			} finally {
				reads.mockRestore()
			}
		} finally {
			engine.destroy()
		}
	})

	// One call reads a range that is its values and its condition, or two of its conditions, once: not yet worth a copy.
	it.each([
		['=COUNTIF(A2:A2001,">"&C1)', 1],
		['=SUMIFS(B2:B2001,A2:A2001,">"&C1,A2:A2001,"<1500")', 2]
	])("copy a range at its second read, not at its first: %s", (formula, ranges) => {
		const n = 2000
		const rows: Typed[][] = [[formula, null, 5]]

		for (let r = 0; r < n; r++) rows.push([r, 1])

		const engine = build(rows)
		const criterion = (value: number): number =>
			graphReads(engine, () => {
				engine.set(0, [{ row: 0, col: 2, content: value }])
			})

		try {
			engine.set(0, [
				{ row: 1, col: 0, content: 1 },
				{ row: 1, col: 1, content: 2 }
			])
			expect(criterion(1000)).toBeGreaterThanOrEqual(ranges * n)
			expect(criterion(1100)).toBeLessThan(n / 10)
		} finally {
			engine.destroy()
		}
	})

	// A summary with a column per month reads each month's ranges once per row: all are kept until the next row.
	it.each([12, 30])("keep the ranges of a summary over %i sheets from row to row", months => {
		const n = 200
		const keys = 20
		const names = Array.from({ length: months }, (_, m) => `M${String(m)}`)
		const data = Array.from({ length: n }, (_, r): Typed[] => [`k${String(r % keys)}`, r % 7, r % 3, r % 2, r])
		const formula = (name: string, key: number): string => {
			const column = (letter: string): string => `${name}!$${letter}$1:$${letter}$${String(n)}`

			return `=SUMIFS(${column("E")},${column("A")},"k${String(key)}",${column("B")},"<>"&Type!$A$1,${column("C")},"<>9",${column("D")},"<>9")`
		}
		const engine = new FormulaEngine(
			[
				{
					name: "Summary",
					rows: Array.from({ length: keys }, (_, key) => names.map(name => content(formula(name, key)))),
					formulas: []
				},
				...names.map(name => ({ name, rows: data, formulas: [] })),
				{ name: "Type", rows: [[8]], formulas: [] }
			],
			[]
		)

		try {
			const reads = graphReads(engine, () => {
				engine.set(months + 1, [{ row: 0, col: 0, content: 1 }])
			})
			const expected = data.reduce((sum, [key, type, , , value]) => sum + (key === "k3" && type !== 1 ? Number(value) : 0), 0)

			expect(engine.result(0, 3, months - 1).value).toBe(expected)
			// Each of a month's five ranges a few times over, not once per row.
			expect(reads).toBeLessThan(months * 5 * n * 3)
		} finally {
			engine.destroy()
		}
	})

	describe("within what is kept in all", () => {
		const keyOf = (value: unknown): unknown => value
		// Ranges a column wide over a graph of `values` by row: whether a range's values are kept, and how many of its
		// cells hold 1 by its index, each within the two calls that earn them.
		const ranges = (height: number, value: (row: number) => number) => {
			const graph: CriteriaGraph = {
				lazilyTransformingAstService: { version: () => 0 },
				isPlaceholder: () => false,
				getScalarValue: ({ row }) => value(row)
			}
			const group = (left: number): CriteriaGroup => {
				const made = criteriaGroup(graph, [{ sheet: 0, top: 0, left, height, width: 1 }])

				if (made === null) throw new Error("no group")

				return made
			}

			// The first value reported.
			criteriaValuesSet(graph, 1, 0, 0, 0, 0)

			return {
				graph,
				kept: (left: number): boolean => criteriaValues(graph, group(left), 0, 0) !== null,
				values: (left: number): boolean =>
					(criteriaValues(graph, group(left), 0, height) ?? criteriaValues(graph, group(left), 0, height)) !== null,
				found: (left: number): number | undefined => {
					const positions = (): number | undefined => {
						const found = criteriaPositions(graph, group(left), 0, keyOf, [1])

						// The call compares every cell where it has no index.
						if (found === null) criteriaValues(graph, group(left), 0, height)

						return found?.count
					}

					return positions() ?? positions()
				}
			}
		}

		it("keep values before indexes, and those kept before others", () => {
			const height = 125_000
			const { graph, kept, values, found } = ranges(height, row => row % 2)
			const all = Array.from({ length: 16 }, (_, left) => left)

			expect(values(0)).toBe(true)
			expect(found(0)).toBe(height / 2)
			// 2,097,152 values are kept in all: sixteen of these ranges, or fourteen and the index.
			expect(all.map(values)).toEqual(all.map(() => true))
			expect(values(16)).toBe(false)
			expect(found(0)).toBeUndefined()
			expect(all.map(kept)).toEqual(all.map(() => true))

			// A change frees the ranges it cuts back.
			criteriaValuesSet(graph, 0, 0, 1, height, 15)
			expect(found(0)).toBe(height / 2)
		})

		// An entry of an index takes many times a value: 50,000 keys take a third of what is kept, two keys next to nothing.
		it("count an index by its keys", () => {
			const height = 50_000
			const distinct = ranges(height, row => row)
			const repeated = ranges(height, row => row % 2)

			expect([0, 1, 2, 3].map(distinct.found)).toEqual([1, 1, undefined, undefined])
			expect([0, 1, 2, 3].map(distinct.kept)).toEqual([true, true, true, true])
			expect([0, 1, 2, 3].map(repeated.found)).toEqual(Array(4).fill(height / 2))
		})
	})
})

// An equality criterion finds its cells in an index of the range's values (criteriaCache.ts) once the range is read
// again: it finds what comparing every cell finds.
describe("criteria functions finding equal cells by index", () => {
	const CELLS: Typed[] = [
		"a",
		"A",
		"é",
		"É",
		"e",
		"a>b",
		"a*",
		"ab",
		"a~",
		"<18",
		"a\nb",
		"ΟΔΟΣ",
		"οδοσ",
		"οδος",
		"ΑΣ1",
		"ας1",
		1,
		"1",
		"1.0",
		1 + Number.EPSILON,
		1 + 4 * Number.EPSILON,
		1 + 5 * Number.EPSILON,
		1 - Number.EPSILON,
		0,
		"0",
		-2.5,
		"-2.5",
		"1,000",
		1000,
		"50%",
		0.5,
		"1/1/2020",
		43_831,
		true,
		false,
		'="TRUE"',
		null,
		'=""',
		"=NA()",
		"#NULL!",
		"=DATE(2020,1,1)",
		1e300,
		5e-324
	]
	const CRITERIA = [
		...CELLS.map((_, r) => `$A$${String(r + 1)}`),
		'"=a"',
		'"=A*"',
		'"a~*"',
		'"<>a"',
		'""',
		'"="',
		'"=50%"',
		'"TRUE"',
		'"=<18"',
		'">=1"',
		'"#N/A"',
		'"missing"'
	]

	it("give what comparing every cell gives", () => {
		const cells = [...CELLS, ...[...CELLS].reverse()]
		const last = String(cells.length)
		const data = cells.map((cell, r): Typed[] => [cell, r, `k${String(r % 3)}`, null])
		const [first = [], ...others] = data
		const formulas = CRITERIA.flatMap(criterion => [
			`=COUNTIF($A$1:$A$${last},${criterion})`,
			`=SUMIF($A$1:$A$${last},${criterion},$B$1:$B$${last})`,
			`=COUNTIFS($A$1:$A$${last},${criterion},$B$1:$B$${last},"<60",$C$1:$C$${last},"k1")`
		])
		const engine = build([[...first, ...formulas], ...others])

		try {
			for (const [index, formula] of formulas.entries()) {
				// An engine whose only call finds nothing kept: it compares every cell.
				const alone = build([[...first, formula], ...others])

				try {
					expect(engine.result(0, 0, 4 + index), formula).toEqual(alone.result(0, 0, 4))
				} finally {
					alone.destroy()
				}
			}
		} finally {
			engine.destroy()
		}
	})

	// A's keys read the counts above them and D sums itself above: each cell is set between two reads of ranges sharing
	// its column, which must see neither its value before nor the cells not calculated yet.
	it("follow running ranges over cells calculated between their reads", () => {
		const height = 120
		const rows: Typed[][] = []

		for (let r = 0; r < height; r++) {
			const n = String(r + 1)
			const above = String(r)

			rows.push([
				r === 0 ? 1 : `=MOD(B${above}+C${n},5)`,
				`=COUNTIF(A$1:A${n},A${n})`,
				(r * 7) % 11,
				r === 0 ? 1 : `=MOD(SUMIF(A$1:A${above},A${n},D$1:D${above}),97)+1`
			])
		}

		const expected = (): number[][] => {
			const out: number[][] = []

			for (let r = 0; r < height; r++) {
				const key = r === 0 ? 1 : ((out[r - 1]?.[1] ?? 0) + Number(rows[r]?.[2])) % 5
				const same = out.filter(row => row[0] === key)

				out.push([key, same.length + 1, r === 0 ? 1 : (same.reduce((sum, row) => sum + (row[2] ?? 0), 0) % 97) + 1])
			}

			return out
		}
		const engine = build(rows)
		const read = (): unknown[][] => rows.map((_, r) => [0, 1, 3].map(col => engine.result(0, r, col).value))
		const next = rng(11)

		try {
			expect(read()).toEqual(expected())

			for (let step = 0; step < 40; step++) {
				const row = 1 + Math.floor(next() * (height - 1))
				const value = Math.floor(next() * 11)
				const line = rows[row] ?? []

				line[2] = value
				engine.set(0, [{ row, col: 2, content: value }])
				expect(read(), `step ${String(step)}`).toEqual(expected())
			}
		} finally {
			engine.destroy()
		}
	})

	it.each([
		["a duplicate check", (n: number, r: number) => `=COUNTIF($A$1:$A$${String(n)},A${String(r)})`],
		["a running count", (_: number, r: number) => `=COUNTIF(A$1:A${String(r)},A${String(r)})`],
		[
			"a sum by two keys",
			(n: number, r: number) => `=SUMIFS($B$1:$B$${String(n)},$C$1:$C$${String(n)},"k",$A$1:$A$${String(n)},A${String(r)})`
		],
		[
			"a running sum of itself",
			(_: number, r: number) => (r === 1 ? "=1" : `=SUMIF(A$1:A${String(r - 1)},A${String(r)},D$1:D${String(r - 1)})+1`)
		]
	])("do work that grows with the rows, not with their square: %s", (_, formula) => {
		const n = 1500
		const rows: Typed[][] = []

		for (let r = 0; r < n; r++) rows.push([`Key ${String(r)}`, r, "k", formula(n, r + 1)])

		const engine = build(rows)
		const inner = Reflect.get(engine, "engine") as {
			dependencyGraph: { getScalarValue: (address: unknown) => unknown }
			evaluator: { interpreter: { arithmeticHelper: { normalizeString: (text: string) => string } } }
		}
		const reads = vi.spyOn(inner.dependencyGraph, "getScalarValue")
		const compared = vi.spyOn(inner.evaluator.interpreter.arithmeticHelper, "normalizeString")

		try {
			engine.set(0, [{ row: 0, col: 0, content: "Key 7" }])
			expect(reads.mock.calls.length).toBeLessThan(n * 20)
			expect(compared.mock.calls.length).toBeLessThan(n * 20)
		} finally {
			reads.mockRestore()
			compared.mockRestore()
		}

		const [first = [], ...others] = rows
		const fresh = build([["Key 7", ...first.slice(1)], ...others])

		try {
			for (const row of [0, 7, 8, n - 1]) expect(engine.result(0, row, 3)).toEqual(fresh.result(0, row, 3))
		} finally {
			fresh.destroy()
			engine.destroy()
		}
	})
})
