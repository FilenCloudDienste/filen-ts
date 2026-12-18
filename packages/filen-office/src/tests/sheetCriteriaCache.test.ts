import { describe, expect, it, vi } from "vitest"
import { FormulaEngine, type EngineCell, type EngineSheet } from "../core/sheet/formula/index"
import { engineCellFormula } from "../core/sheet/refs/formulaRefs"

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

// A seeded generator, so a failure repeats.
function random(seed: number): () => number {
	let state = seed

	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648

		return state / 2_147_483_648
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
		const next = random(7)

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
})
