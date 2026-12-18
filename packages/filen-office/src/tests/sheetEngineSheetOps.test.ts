import { describe, expect, it } from "vitest"
import { SliceClock } from "../core/slicing"
import { FormulaEngine, type EngineSheet } from "../core/sheet/formula/index"

// Sheets removed, inserted and moved, and defined names changed, in the live engine: no build of the whole workbook.

function sheets(): EngineSheet[] {
	return [
		{ name: "A", rows: [[1], ["=SUM(A:C!A1)"]], formulas: [] },
		{ name: "B", rows: [[10]], formulas: [] },
		{ name: "C", rows: [[100]], formulas: [] },
		{ name: "D", rows: [[1000]], formulas: [] }
	]
}

describe("sheets changed in the live engine", () => {
	it("removes a sheet inside a 3-D span: the span reads the sheets left", () => {
		const engine = new FormulaEngine(sheets(), [])

		try {
			expect(engine.result(0, 1, 0)).toEqual({ value: 111 })
			engine.removeSheet(1)
			expect(engine.result(0, 1, 0)).toEqual({ value: 101 })
			// The sheets after it are one nearer.
			expect(engine.result(2, 0, 0)).toEqual({ value: 1000 })
		} finally {
			engine.destroy()
		}
	})

	it("inserts a sheet inside a 3-D span: what is written on it is read", () => {
		const engine = new FormulaEngine(sheets(), [])

		try {
			engine.insertSheet(2, "New")
			engine.set(2, [{ row: 0, col: 0, content: 5 }])
			expect(engine.result(0, 1, 0)).toEqual({ value: 116 })
			expect(engine.result(3, 0, 0)).toEqual({ value: 100 })
		} finally {
			engine.destroy()
		}
	})

	it("moves a sheet into and out of a 3-D span", () => {
		const engine = new FormulaEngine(sheets(), [])

		try {
			// D between A and C: read.
			engine.moveSheet(3, 1)
			expect(engine.result(0, 1, 0)).toEqual({ value: 1111 })
			// B after C: no longer read.
			engine.moveSheet(2, 3)
			expect(engine.result(0, 1, 0)).toEqual({ value: 1101 })
			expect(engine.result(3, 0, 0)).toEqual({ value: 10 })
		} finally {
			engine.destroy()
		}
	})

	it("answers SHEET and SHEETS by the sheets' order and count as sheets are removed, inserted and moved", () => {
		const engine = new FormulaEngine(
			[
				{ name: "A", rows: [[1]], formulas: [] },
				{ name: "B", rows: [["=SHEET()", "=SHEETS()", "=SHEET(C!A1)", '=SHEET("C")']], formulas: [] },
				{ name: "C", rows: [["=SHEET()"]], formulas: [] }
			],
			[]
		)
		const row = (sheet: number): unknown[] => [0, 1, 2, 3].map(col => engine.result(sheet, 0, col)?.value)

		try {
			expect(row(1)).toEqual([2, 3, 3, 3])
			expect(engine.result(2, 0, 0)).toEqual({ value: 3 })

			engine.removeSheet(0)
			expect(row(0)).toEqual([1, 2, 2, 2])
			expect(engine.result(1, 0, 0)).toEqual({ value: 2 })
			// A formula entered now answers the same.
			engine.set(0, [{ row: 1, col: 0, content: "=SHEET()" }])
			expect(engine.result(0, 1, 0)).toEqual({ value: 1 })

			engine.insertSheet(0, "Z")
			engine.set(0, [{ row: 0, col: 0, content: "=SHEET()" }])
			expect(engine.result(0, 0, 0)).toEqual({ value: 1 })
			expect(row(1)).toEqual([2, 3, 3, 3])
			expect(engine.result(2, 0, 0)).toEqual({ value: 3 })

			// Z last.
			engine.moveSheet(0, 2)
			expect(engine.result(2, 0, 0)).toEqual({ value: 3 })
			expect(row(0)).toEqual([1, 3, 2, 2])
			expect(engine.result(1, 0, 0)).toEqual({ value: 2 })
		} finally {
			engine.destroy()
		}
	})

	it("lets go of SHEET readers whose formula was given again, keeping the live ones", () => {
		const engine = new FormulaEngine(
			[
				{ name: "A", rows: [[1]], formulas: [] },
				{ name: "B", rows: [["=SHEET()"]], formulas: [] }
			],
			[]
		)
		const readers = (): number => (engine as unknown as { sheetReaders: ReadonlySet<unknown> }).sheetReaders.size

		try {
			for (let i = 0; i < 100; i++) engine.set(0, [{ row: 0, col: 0, content: `=SHEET()+${i}` }])

			// Two live readers: no more than as many again of those given again are held.
			expect(readers()).toBeLessThanOrEqual(4)
			expect(engine.result(0, 0, 0)).toEqual({ value: 100 })

			engine.moveSheet(1, 0)
			expect(engine.result(1, 0, 0)).toEqual({ value: 101 })
			expect(engine.result(0, 0, 0)).toEqual({ value: 1 })
		} finally {
			engine.destroy()
		}
	})

	it("keeps a sheet's own names with it as sheets move, and drops them with it", () => {
		const engine = new FormulaEngine(
			[
				{ name: "A", rows: [[2]], formulas: [] },
				{ name: "B", rows: [[3, "=Own*2"]], formulas: [] }
			],
			[{ name: "Own", expression: "B!$A$1", scope: 1 }]
		)

		try {
			expect(engine.result(1, 0, 1)).toEqual({ value: 6 })
			engine.moveSheet(1, 0)
			engine.set(0, [{ row: 0, col: 0, content: 4 }])
			expect(engine.result(0, 0, 1)).toEqual({ value: 8 })
			engine.removeSheet(0)
			engine.insertSheet(1, "C")
			engine.set(1, [{ row: 0, col: 0, content: "=A!A1" }])
			expect(engine.result(1, 0, 0)).toEqual({ value: 2 })
		} finally {
			engine.destroy()
		}
	})

	it("changes, adds and removes defined names: what reads them recalculated", () => {
		const engine = new FormulaEngine([{ name: "A", rows: [[2, 3, "=N*10"]], formulas: [] }], [{ name: "N", expression: "A!$A$1" }])

		try {
			expect(engine.result(0, 0, 2)).toEqual({ value: 20 })

			const changed = engine.setNames([{ name: "N", expression: "A!$B$1" }])

			expect(changed).toContainEqual(expect.objectContaining({ sheet: 0, row: 0, col: 2, value: 30 }))
			engine.setNames([{ name: "M", expression: "A!$A$1+1" }])
			engine.set(0, [{ row: 0, col: 3, content: "=M" }])
			expect(engine.result(0, 0, 3)).toEqual({ value: 3 })
			engine.setNames([], [{ name: "N", scope: undefined }])
			expect(engine.result(0, 0, 2).error).toBe(true)
		} finally {
			engine.destroy()
		}
	})

	it("refuses a name it cannot read, changing nothing", () => {
		const engine = new FormulaEngine([{ name: "A", rows: [[2, "=N"]], formulas: [] }], [{ name: "N", expression: "A!$A$1" }])

		try {
			expect(() => engine.setNames([{ name: "N", expression: "A!$A$1+(" }])).toThrow()
			expect(engine.result(0, 0, 1)).toEqual({ value: 2 })
		} finally {
			engine.destroy()
		}
	})
})

describe("an engine built in slices", () => {
	it("yields between parts and gives what a build at once gives", async () => {
		const rows = Array.from({ length: 20_000 }, (_, row) => [row, `=A${String(row + 1)}*2`])
		let pauses = 0
		let now = 0
		const clock = new SliceClock({
			sliceMs: 1,
			now: () => now++,
			pause: () => {
				pauses++

				return Promise.resolve()
			}
		})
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
			null,
			new Set(),
			true
		)

		try {
			const steps = engine.buildSteps()

			for (;;) {
				const step = steps.next()

				if (step.done === true) break
				if (clock.due) await clock.pause()
			}

			expect(pauses).toBeGreaterThan(1)
			expect(engine.result(0, 19_999, 1)).toEqual({ value: 39_998 })
		} finally {
			engine.destroy()
		}
	})
})
