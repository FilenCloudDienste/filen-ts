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
import { cells, changeOf, firstTile, openFixture, tileTexts } from "./sheetSessionFixtures"
import { budget, cpuMs } from "./timing"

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

// The functions orderFormulas gives.
const ORDERS = 13

// The rank and order functions over one block, calculated here from its values row by row (an error as "!" and its
// text): what the engine gives whether it reads the block or the numbers kept of it.
function naive(block: readonly Typed[], x: number, k: number): unknown[] {
	const error = block.find(value => typeof value === "string" && value.startsWith("!"))

	if (error !== undefined) return Array.from({ length: ORDERS }, () => error)

	const numbers = block.filter(value => typeof value === "number")
	const sorted = [...numbers].sort((a, z) => a - z)
	const n = numbers.length
	const below = numbers.filter(value => value < x).length
	const equal = numbers.filter(value => value === x).length
	const above = n - below - equal
	const ranked = (place: number): unknown => (equal === 0 ? "!#N/A" : place)
	const share = (exclusive: boolean): unknown => {
		if (n === 0) return "!#NUM!"

		const place = (count: number): number => (n === 1 ? 1 : exclusive ? (count + 1) / (n + 1) : count / (n - 1))
		const cut = (value: number): number => Math.floor(Number((value * 1e6).toPrecision(15))) / 1e6

		if (equal > 0) return cut(place(below))
		if (below === 0 || above === 0) return "!#N/A"

		const lower = sorted[below - 1] ?? 0
		const upper = sorted[below] ?? 0
		const low = place(sorted.indexOf(lower))

		return cut(low + ((x - lower) / (upper - lower)) * (place(below) - low))
	}
	const middle = n >> 1
	// The value at a place counted from 1, between two values where it is no whole number.
	const between = (place: number): unknown => {
		const lower = sorted[Math.floor(place) - 1]

		return lower === undefined || place > n ? "!#NUM!" : lower + (place % 1) * ((sorted[Math.floor(place)] ?? lower) - lower)
	}

	return [
		ranked(above + 1),
		ranked(below + 1),
		ranked(above + (equal + 1) / 2),
		share(false),
		share(true),
		sorted[n - k] ?? "!#NUM!",
		sorted[k - 1] ?? "!#NUM!",
		n === 0 ? "!#NUM!" : n % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : sorted[middle],
		n === 0 ? "!#NUM!" : ((sorted[0] ?? 0) + (sorted[n - 1] ?? 0)) / 2,
		between((k / 128) * (n - 1) + 1),
		between((k / 128) * (n + 1)),
		between(((k % 5) / 4) * (n - 1) + 1),
		between((((k % 3) + 1) / 4) * (n + 1))
	].map(value => (value === 0 ? 0 : value))
}

function orderFormulas(block: string, x: string, k: string): Typed[] {
	return [
		`=RANK(${x},${block})`,
		`=RANK.EQ(${x},${block},1)`,
		`=RANK.AVG(${x},${block})`,
		`=PERCENTRANK.INC(${block},${x},6)`,
		`=PERCENTRANK.EXC(${block},${x},6)`,
		// Truncated to k.
		`=LARGE(${block},${k}+0.9)`,
		`=SMALL(${block},${k})`,
		`=MEDIAN(${block})`,
		`=MEDIAN(LARGE(${block},1),SMALL(${block},1))`,
		`=PERCENTILE(${block},${k}/128)`,
		`=PERCENTILE.EXC(${block},${k}/128)`,
		// Truncated to the quartile.
		`=QUARTILE(${block},MOD(${k},5)+0.9)`,
		`=QUARTILE.EXC(${block},MOD(${k},3)+1)`
	]
}

// A value of the block as the sheet's column B makes it of column A: a formula, so its change is the engine's to report.
function doubled(value: Typed): Typed {
	return typeof value === "number" ? value * 2 : (value ?? 0)
}

const ERRORS: Record<string, Typed> = { "=1/0": "!#DIV/0!", "=NA()": "!#N/A" }

function read(value: Typed): Typed {
	return (typeof value === "string" ? ERRORS[value] : undefined) ?? value
}

describe("rank and order functions keeping their range's numbers in order", () => {
	const HEIGHT = 40
	const VALUES: Typed[] = [3, 3, 7, -2, 0, -0, 12.5, 7, 1, "x", "'9", true, null, 5, 3]

	// Values in A, their formulas in B, an x and a k in C and D, and in E.. the functions over A:B.
	function orderSheet(values: readonly Typed[], count: number): Typed[][] {
		return values.map((value, r) => {
			const n = String(r + 1)

			return [
				value,
				`=IF(ISNUMBER(A${n}),A${n}*2,A${n})`,
				(r % 30) - 6 + (r % 3 === 0 ? 0.5 : 0),
				r * 2 + 1,
				...orderFormulas(`$A$1:$B$${String(count)}`, `$C${n}`, `$D${n}`)
			]
		})
	}

	function shown(engine: FormulaEngine, row: number): unknown[] {
		return Array.from({ length: ORDERS }, (_, index) => {
			const result = engine.result(0, row, 4 + index)

			return result.error === true ? `!${String(result.value)}` : result.value
		})
	}

	function expectOrders(engine: FormulaEngine, rows: readonly (readonly Typed[])[], values: readonly Typed[], message: string): void {
		const block = values.flatMap(value => [read(value), read(doubled(value))])

		rows.forEach((row, r) => {
			if (row.length < 5) return

			expect(shown(engine, r), `${message}, row ${String(r + 1)}`).toEqual(naive(block, Number(row[2]), Number(row[3])))
		})
	}

	it("give what the range's values give after every edit: ties, text, blanks, errors and recalculated values", () => {
		const next = rng(11)
		const values = Array.from({ length: HEIGHT }, () => VALUES[Math.floor(next() * VALUES.length)] ?? null)
		const rows = orderSheet(values, HEIGHT)
		const engine = build(rows)
		const failed = new Set<number>()

		try {
			expectOrders(engine, rows, values, "built")

			for (let step = 0; step < 60; step++) {
				// An error typed now and then, all taken out again a few steps later.
				const clearing = step % 6 === 5
				const edits = clearing ? [...failed] : [Math.floor(next() * HEIGHT)]

				if (clearing) failed.clear()

				const changes = edits.map(row => {
					const kind = next()
					const value =
						!clearing && kind < 0.15
							? "=1/0"
							: !clearing && kind < 0.3
								? "=NA()"
								: (VALUES[Math.floor(next() * VALUES.length)] ?? null)

					if (typeof value === "string" && value.startsWith("=")) failed.add(row)
					else failed.delete(row)

					values[row] = value

					return { row, col: 0, content: content(value) }
				})

				if (changes.length > 0) engine.set(0, changes)

				expectOrders(engine, rows, values, `step ${String(step)}`)
			}
		} finally {
			engine.destroy()
		}
	})

	it("follow rows inserted into and removed from their range", () => {
		const values: Typed[] = Array.from({ length: HEIGHT }, (_, r) => (r * 7) % 13)
		const rows = orderSheet(values, HEIGHT)
		const engine = build(rows)

		try {
			expectOrders(engine, rows, values, "built")

			// The new rows hold a value in A alone: B's blank there is no 0.
			engine.insert(0, "rows", 10, 2)
			engine.set(0, [
				{ row: 10, col: 0, content: 6 },
				{ row: 11, col: 0, content: 100 }
			])
			rows.splice(10, 0, [], [])

			const block = [...values.flatMap(value => [value, doubled(value)]), 6, 100]
			const expected = (row: readonly Typed[]): unknown[] => naive(block, Number(row[2]), Number(row[3]))

			rows.forEach((row, r) => {
				if (row.length > 0) expect(shown(engine, r), `inserted, row ${String(r + 1)}`).toEqual(expected(row))
			})

			engine.remove(0, "rows", 10, 2)
			rows.splice(10, 2)
			expectOrders(engine, rows, values, "removed")

			engine.remove(0, "rows", 0, 3)
			rows.splice(0, 3)
			values.splice(0, 3)
			expectOrders(engine, rows, values, "removed from the top")
		} finally {
			engine.destroy()
		}
	})

	it("read a circle's latest values at each round of an iteration", () => {
		// C1 = B1 and C1:C40's largest is read three times in each round: B1 = 1 + B1/2 settles at 2, or at 6 with a 10 in C2.
		const rows: EngineSheet["rows"] = [[null, "=1+(LARGE(C1:C40,1)+LARGE(C1:C40,1)+LARGE(C1:C40,1))/6", "=B1"]]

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
			expect(engine.result(0, 0, 1).value).toBeCloseTo(2, 4)
			engine.set(0, [{ row: 1, col: 2, content: 10 }])
			expect(engine.result(0, 0, 1).value).toBeCloseTo(6, 4)
			engine.set(0, [{ row: 1, col: 2, content: 0 }])
			expect(engine.result(0, 0, 1).value).toBeCloseTo(2, 4)
		} finally {
			engine.destroy()
		}
	})

	// A1:A40 holds 1 to 40. D1 reads it several times, F1 again; the table gives D1 for A1 = 100, 0 and 7. What the
	// table calculates with the input's other values is not kept for the cells calculated after it.
	it("read a data table's input value for it alone, and an edit undone", async () => {
		const row = (n: number, more = ""): string => `<row r="${String(n)}"><c r="A${String(n)}"><v>${String(n)}</v></c>${more}</row>`
		const formula = "LARGE(A1:A40,1)+1000*SMALL(A1:A40,1)+1000000*RANK(A2,A1:A40,1)"
		const tables = [100, 0, 7].map(
			(value, index) =>
				`<c r="H${String(index + 3)}"><v>${String(value)}</v></c><c r="I${String(index + 3)}">${index === 0 ? '<f t="dataTable" ref="I3:I5" dt2D="0" dtr="0" r1="A1"/>' : ""}<v>0</v></c>`
		)
		const body = Array.from({ length: 40 }, (_, index) => {
			const n = index + 1

			if (n === 1) return row(n, `<c r="D1"><f>${formula}</f><v>0</v></c><c r="F1"><f>${formula}</f><v>0</v></c>`)
			if (n === 2) return row(n, '<c r="I2"><f>D1</f><v>0</v></c>')

			return row(n, tables[n - 3] ?? "")
		}).join("")
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: `<sheetData>${body}</sheetData>` }] })
		const sheet = info.sheets[0]?.id ?? 0
		const read = async (): Promise<(string | undefined)[]> => {
			const texts = tileTexts(await firstTile(session, sheet))

			return ["0,3", "0,5", "2,8", "3,8", "4,8"].map(key => texts.get(key))
		}

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[39, 0, "50"]]) }))
		expect(await read()).toEqual(["2001050", "2001050", "1002100", "2000050", "1002050"])
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 0, "60"]]) }))
		expect(await read()).toEqual(["40001060", "40001060", "39003100", "40000060", "40003060"])
		await session.undo()
		expect(await read()).toEqual(["2001050", "2001050", "1002100", "2000050", "1002050"])
		session.close()
	})

	it("read their range a few times per recalculation, not once per call", () => {
		const n = 1000

		for (const formula of [
			"RANK(A?,A$1:A$#)",
			"RANK.AVG(A?,A$1:A$#,1)",
			"PERCENTRANK(A$1:A$#,A?)",
			"LARGE(A$1:A$#,?)",
			"MEDIAN(A$1:A$#)",
			"PERCENTILE(A$1:A$#,?/#)",
			"PERCENTILE.EXC(A$1:A$#,0.9)",
			"QUARTILE(A$1:A$#,3)",
			"QUARTILE.EXC(A$1:A$#,1)"
		]) {
			const engine = build(
				Array.from({ length: n }, (_, r) => [
					(r * 7919) % n,
					`=${formula.replaceAll("?", String(r + 1)).replaceAll("#", String(n))}`
				])
			)

			try {
				const inner = Reflect.get(engine, "engine") as {
					dependencyGraph: { getScalarValue: (address: unknown) => unknown; getCellValue: (address: unknown) => unknown }
				}
				const scalars = vi.spyOn(inner.dependencyGraph, "getScalarValue")
				const values = vi.spyOn(inner.dependencyGraph, "getCellValue")

				try {
					engine.set(0, [{ row: 5, col: 0, content: 1_000_000 }])
					expect(scalars.mock.calls.length + values.mock.calls.length, formula).toBeLessThan(n * 10)
				} finally {
					scalars.mockRestore()
					values.mockRestore()
				}
			} finally {
				engine.destroy()
			}
		}
	})

	it("rank 8,000 values in little time", () => {
		const n = 8000
		const engine = build(Array.from({ length: n }, (_, r) => [(r * 7919) % n, `=RANK(A${String(r + 1)},A$1:A$${String(n)})`]))

		try {
			const started = cpuMs()

			engine.set(0, [{ row: 0, col: 0, content: n }])

			expect(cpuMs() - started).toBeLessThan(budget(500))
			expect(engine.result(0, 0, 1).value).toBe(1)
		} finally {
			engine.destroy()
		}
	})
})
