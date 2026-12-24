import { describe, expect, it } from "vitest"
import { FormulaEngine, type EngineIteration, type EngineName, type EngineSheet } from "../core/sheet/formula/index"
import { ROW_FILTERED, ROW_HIDDEN, ROW_SHOWN } from "../core/sheet/formula/functions/plugin"
import { engineCellFormula } from "../core/sheet/refs/formulaRefs"
import { calculate as calculateTyped, engineRows, shownResult, type Typed } from "./sheetEngineFixtures"
import { cells, changeOf, firstTile, openFixture, tileTexts } from "./sheetSessionFixtures"

// SUBTOTAL and AGGREGATE over one cell given as a range or by a function, over an array of k, and filled down a column
// as running totals.

function calculate(rows: Typed[][]): Record<string, unknown> {
	return calculateTyped(rows, { stored: false })
}

const NAMES: EngineName[] = [
	{ name: "One", expression: "S!$B$2" },
	{ name: "OneRange", expression: "S!$B$2:$B$2" },
	{ name: "Alias", expression: "One" },
	{ name: "Chosen", expression: (engineCellFormula("IF(TRUE,S!$B$2)") ?? "").slice(1) },
	{ name: "Five", expression: "5" },
	{ name: "Top", expression: (engineCellFormula("AGGREGATE(14,6,S!$B$1:$B$3,{1,2})") ?? "").slice(1) }
]

// An engine over sheet "S", its rows shown as `states` says, and how often it was asked for one.
function engineOf(rows: readonly (readonly Typed[])[], states: ReadonlyMap<number, number>, iteration: EngineIteration | null = null) {
	const asked = { count: 0 }
	const engine = new FormulaEngine(
		[{ name: "S", rows: engineRows(rows, { stored: false }), formulas: [] } satisfies EngineSheet],
		NAMES,
		false,
		undefined,
		(_sheet, row) => {
			asked.count++

			return states.get(row) ?? ROW_SHOWN
		},
		undefined,
		undefined,
		undefined,
		false,
		iteration
	)

	return { engine, asked, value: (row: number, col: number) => shownResult(engine.result(0, row, col)) }
}

describe("SUBTOTAL and AGGREGATE over one cell", () => {
	const ONE_CELL = [
		"B2",
		"B2:B2",
		"(B2:B2)",
		"INDEX(B1:B3,2)",
		"INDEX(A1:B3,2,2)",
		'INDIRECT("B2")',
		'INDIRECT("B2:B2")',
		"OFFSET(B1,C1,0)",
		"OFFSET(B1,1,0,1,1)",
		"One",
		"(OneRange)",
		"Alias",
		"Chosen",
		"INDEX(One,1)",
		"OFFSET(One,0,0)",
		"IF(TRUE,B2)",
		"IF(FALSE,B1,One)",
		"IFS(FALSE,B1,TRUE,B2:B2)",
		"CHOOSE(2,B1,B2)",
		"SWITCH(1,1,B2,B3)",
		"XLOOKUP(2,A1:A3,B1:B3)"
	]
	const CALLS = ["SUBTOTAL(9,", "SUBTOTAL(109,", "SUBTOTAL(103,", "AGGREGATE(9,5,", "AGGREGATE(4,1,"]
	const rows: Typed[][] = [
		[1, 5, 1],
		[2, 7],
		[4, 9]
	]

	for (const call of CALLS) rows.push(ONE_CELL.map(reference => `=${call}${reference})`))

	const answers = (states: Map<number, number>): unknown[][] => {
		const { engine, value } = engineOf(rows, states)

		try {
			return CALLS.map((_, index) => ONE_CELL.map((_reference, col) => value(3 + index, col)))
		} finally {
			engine.destroy()
		}
	}
	const all = (...values: number[]): number[][] => values.map(value => ONE_CELL.map(() => value))

	it("counts it while its row is shown", () => {
		expect(answers(new Map())).toEqual(all(7, 7, 1, 7, 7))
	})

	it("leaves it out where a filter hides its row", () => {
		expect(answers(new Map([[1, ROW_FILTERED]]))).toEqual(all(0, 0, 0, 0, 0))
	})

	it("leaves it out of 101-111 and AGGREGATE's options where its row is hidden by hand", () => {
		expect(answers(new Map([[1, ROW_HIDDEN]]))).toEqual(all(7, 0, 0, 0, 0))
	})

	it("reads a cell bound to a name in LET by its place", () => {
		const { engine, value } = engineOf(
			[
				[1, 5],
				[2, 7],
				[
					"=LET(_xlpm.r,B2:B2,SUBTOTAL(9,_xlpm.r))",
					"=LET(_xlpm.r,B2,SUBTOTAL(103,_xlpm.r))",
					"=LET(_xlpm.r,B1,SUBTOTAL(9,_xlpm.r)+_xlpm.r)",
					"=LET(_xlpm.r,B1,SUM(OFFSET(_xlpm.r,1,0),_xlpm.r))",
					"=LET(_xlpm.r,B2*1,SUBTOTAL(9,_xlpm.r))",
					"=LET(_xlpm.r,B9,_xlpm.r)",
					"=LET(_xlpm.r,B2:B2,SUBTOTAL(9,IF(TRUE,_xlpm.r)))"
				]
			],
			new Map([[1, ROW_FILTERED]])
		)

		try {
			expect([0, 1, 2, 3, 4, 5, 6].map(col => value(2, col))).toEqual([0, 0, 10, 12, 7, 0, 0])
		} finally {
			engine.destroy()
		}
	})

	it("leaves a filtered row out of the row or column XLOOKUP gives", () => {
		const { engine, value } = engineOf(
			[
				[1, 5, 6, "=SUBTOTAL(9,XLOOKUP(1,A1:A3,B1:C3))", "=SUBTOTAL(9,XLOOKUP(6,B1:C1,B1:C3))"],
				[2, 7, 8, "=SUBTOTAL(9,XLOOKUP(2,A1:A3,B1:C3))", "=SUM(XLOOKUP(2,A1:A3,B1:C3))"],
				[3, 9, 10]
			],
			new Map([[1, ROW_FILTERED]])
		)

		try {
			expect([value(0, 3), value(0, 4), value(1, 3), value(1, 4)]).toEqual([11, 16, 0, 15])
		} finally {
			engine.destroy()
		}
	})

	it("reads a value that a name or a choosing function gives as before", () => {
		const { engine, value } = engineOf(
			[
				[1, 5, "=SUBTOTAL(9,Five)", "=SUBTOTAL(9,IF(TRUE,B1*2))", "=SUBTOTAL(9,IF(1/0,B1))", "=SUBTOTAL(9,CHOOSE(3,B1))"],
				[2, 7, "=SUBTOTAL(9,IF(TRUE,4))", "=SUBTOTAL(9,XLOOKUP(9,A1:A2,B1:B2,6))", "=SUBTOTAL(9,IF(FALSE,B1))"]
			],
			new Map([
				[0, ROW_FILTERED],
				[1, ROW_FILTERED]
			])
		)

		try {
			expect([value(0, 2), value(0, 3), value(0, 4), value(0, 5)]).toEqual([5, 10, "!#DIV/0!", "!#VALUE!"])
			expect([value(1, 2), value(1, 3), value(1, 4)]).toEqual([4, 6, 0])
		} finally {
			engine.destroy()
		}
	})

	it("leaves out a nested total", () => {
		expect(
			calculate([
				[1, 2],
				[3, 4],
				[
					"=SUBTOTAL(9,A1:A2)",
					"=SUBTOTAL(9,A3:A3)",
					"=SUBTOTAL(9,INDEX(A1:A3,3))",
					'=SUBTOTAL(9,INDIRECT("A3"))',
					"=AGGREGATE(9,0,A3:A3)",
					"=AGGREGATE(9,4,A3:A3)"
				]
			])
		).toEqual({ A3: 4, B3: 0, C3: 0, D3: 0, E3: 0, F3: 4 })
	})

	it("leaves out a hidden cell's error, and raises a shown one's", () => {
		const formulas: Typed[][] = [["=1/0", "=SUBTOTAL(109,A1:A1)", "=SUBTOTAL(109,INDEX(A1:A2,1))", "=SUBTOTAL(109,A1)"], [1]]
		const read = (states: Map<number, number>): unknown[] => {
			const { engine, value } = engineOf(formulas, states)

			try {
				return [1, 2, 3].map(col => value(0, col))
			} finally {
				engine.destroy()
			}
		}

		expect(read(new Map())).toEqual(["!#DIV/0!", "!#DIV/0!", "!#DIV/0!"])
		expect(read(new Map([[0, ROW_HIDDEN]]))).toEqual([0, 0, 0])
	})

	it("reads logical values of a one-cell range as a range's, and arrays and typed values as before", () => {
		expect(
			calculate([
				[
					true,
					3,
					"=SUBTOTAL(9,A1:A1)",
					"=SUBTOTAL(9,A1:B1)",
					"=AGGREGATE(14,6,INDEX(A1:B1/(B1:B1>0),0),1)",
					"=AGGREGATE(9,4,INDEX({4,5},2))",
					"=SUBTOTAL(9,INDEX(A1:B1,5))",
					"=AGGREGATE(14,6,10^300*10^300,1)",
					"=AGGREGATE(9,6,INDEX(A1:B1,0))"
				]
			])
		).toEqual({ C1: 0, D1: 3, E1: 3, F1: 5, G1: "!#REF!", H1: "!#NUM!", I1: 3 })
	})
})

describe("AGGREGATE over an array of k", () => {
	it("gives each k's value in k's shape, an error in its own place", () => {
		expect(
			calculate([
				[1, 5, "=1/0", 3, 9],
				[
					"=SUM(AGGREGATE(14,6,A1:E1,{1,2,3}))",
					"=SUMPRODUCT(AGGREGATE(15,6,A1:E1,{1,2}))",
					"=SUM(AGGREGATE(16,6,A1:E1,{0,1}))",
					"=SUM(AGGREGATE(17,6,A1:E1,{0;4}))",
					"=IFERROR(INDEX(AGGREGATE(14,6,A1:E1,{1,99}),1,1),-1)",
					"=IFERROR(INDEX(AGGREGATE(14,6,A1:E1,{1,99}),1,2),-1)",
					"=ROWS(AGGREGATE(14,6,A1:E1,{1;2;3}))",
					"=COLUMNS(AGGREGATE(14,6,A1:E1,{1;2;3}))",
					"=SUM(AGGREGATE(14,4,A1:E1,{1,2}))",
					"=SUMPRODUCT(AGGREGATE(14,6,A1:E1,COLUMN(A1:C1)))",
					"=AGGREGATE(14,6,A1:E1,{2})"
				]
			])
		).toEqual({
			C1: "!#DIV/0!",
			A2: 17,
			B2: 4,
			C2: 10,
			D2: 10,
			E2: 9,
			F2: -1,
			G2: 3,
			H2: 1,
			I2: "!#DIV/0!",
			J2: 17,
			K2: 5
		})
	})

	it("gives one value where it is the whole of an ordinary formula: the first of an array's, its own row's of a range", () => {
		expect(
			calculate([
				[1, 5, "=AGGREGATE(14,6,B1:B5,{1,2,3})", "=AGGREGATE(14,6,B1:B5,A1:A3)"],
				[3, 7, "=(AGGREGATE(15,6,B1:B5,{2;1}))", "=AGGREGATE(14,6,B1:B5,(A1:A3))"],
				[2, 9, "=AGGREGATE(14,6,B1:B5,A1:A3*1)", "=AGGREGATE(14,6,B1:B5,A1:A3)"],
				[null, 11, "=AGGREGATE(14,6,B1:B5,{99,1})", "=AGGREGATE(14,6,B1:B5,A1:A3)"],
				[null, 13, "=SUM(AGGREGATE(14,6,B1:B5,A1:A3))", "=IFERROR(AGGREGATE(14,6,B1:B5,{1,2}),0)"]
			])
		).toEqual({
			C1: 13,
			D1: 13,
			C2: 7,
			D2: 9,
			C3: 13,
			D3: 11,
			C4: "!#NUM!",
			D4: "!#VALUE!",
			C5: 33,
			D5: 13
		})
	})

	it("keeps every value in a defined name and in LET", () => {
		const { engine, value } = engineOf(
			[
				[1, 5, "=SUM(Top)"],
				[2, 7, "=LET(_xlpm.x,AGGREGATE(14,6,B1:B3,{1,2}),SUM(_xlpm.x))"],
				[3, 9]
			],
			new Map()
		)

		try {
			expect([value(0, 2), value(1, 2)]).toEqual([16, 16])
		} finally {
			engine.destroy()
		}
	})

	it("takes one value alone for the function and the option", () => {
		expect(calculate([[1, 2, "=SUM(AGGREGATE({14,15},6,A1:B1,1))", "=SUM(AGGREGATE(14,{6,7},A1:B1,1))"]])).toEqual({
			C1: "!#VALUE!",
			D1: "!#VALUE!"
		})
	})
})

describe("a running SUBTOTAL column", () => {
	const CALLS = [
		"SUBTOTAL(1,",
		"SUBTOTAL(2,",
		"SUBTOTAL(3,",
		"SUBTOTAL(103,",
		"SUBTOTAL(4,",
		"SUBTOTAL(5,",
		"SUBTOTAL(6,",
		"SUBTOTAL(9,",
		"SUBTOTAL(109,",
		"AGGREGATE(9,2,",
		"AGGREGATE(9,6,",
		"AGGREGATE(9,7,",
		"AGGREGATE(3,5,",
		"SUBTOTAL(7,",
		"AGGREGATE(12,6,"
	]
	const VALUES: Typed[] = [0.1, "text", 0.2, null, -3, true, "=1/0", "=SUBTOTAL(9,A1:A3)", 12, "=A9*2", 0.7, 5]

	// Each total over A1:An (and A1:Bn) beside one that reads the same cells as two references, which is never a running one.
	function sheet(length: number): Typed[][] {
		return Array.from({ length }, (_, row) => {
			const end = String(row + 1)

			return [
				VALUES[row % VALUES.length] ?? null,
				row % 5 === 0 ? row : null,
				...CALLS.flatMap(call => [
					`=${call}A$1:A${end})`,
					`=${call}A$1:A${end},ZZ$1)`,
					`=${call}A$1:B${end})`,
					`=${call}A$1:B${end},ZZ$1)`
				])
			]
		})
	}

	it("gives what each total gives alone, through hidden rows, nested totals, errors and edits", () => {
		const length = 36
		const states = new Map<number, number>()
		const { engine, value } = engineOf(sheet(length), states)
		const check = (): void => {
			for (let row = 0; row < length; row++)
				for (let col = 0; col < CALLS.length * 4; col += 2)
					expect([row, CALLS[col >> 2], value(row, 2 + col)]).toEqual([row, CALLS[col >> 2], value(row, 3 + col)])
		}

		try {
			check()
			states.set(2, ROW_FILTERED).set(6, ROW_HIDDEN).set(18, ROW_HIDDEN).set(20, ROW_FILTERED)
			engine.rowsChanged()
			check()
			states.clear()
			states.set(0, ROW_FILTERED)
			engine.rowsChanged()
			check()

			const before = value(length - 1, 2 + 4 * 2)

			engine.set(0, [
				{ row: 3, col: 0, content: 40 },
				{ row: 6, col: 0, content: 1 }
			])
			check()
			expect(value(length - 1, 2 + 4 * 2)).toBe(Number(before) + 1)

			// The value a cell held, now a nested total's.
			engine.set(0, [{ row: 3, col: 0, content: "=SUBTOTAL(9,A3:A3)+39.8" }])
			check()
			engine.insert(0, "rows", 2, 1)
			engine.remove(0, "rows", 7, 1)
			engine.rowsChanged()
			check()
		} finally {
			engine.destroy()
		}
	})

	it("reads each row once for the whole column", () => {
		const length = 2000
		const states = new Map([[5, ROW_FILTERED]])
		const { engine, asked, value } = engineOf(
			Array.from({ length }, (_, row) => [`=SUBTOTAL(3,B$1:B${String(row + 1)})`, row % 3 === 0 ? `=${String(row)}+1` : row]),
			states
		)

		try {
			expect(value(length - 1, 0)).toBe(length - 1)

			asked.count = 0
			states.set(9, ROW_FILTERED)
			engine.rowsChanged()
			expect(value(length - 1, 0)).toBe(length - 2)
			expect(asked.count).toBeLessThan(length * 3)

			asked.count = 0
			engine.set(0, [{ row: 0, col: 1, content: null }])
			expect(value(length - 1, 0)).toBe(length - 3)
			expect(asked.count).toBeLessThan(length * 3)
		} finally {
			engine.destroy()
		}
	})

	it("reads the input a data table gives", async () => {
		// C1 totals the input A1 and A2; the table B4:B6 gives C1 for A1 = 1, 2, 3.
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>5</v></c><c r="C1"><f>SUBTOTAL(9,A1:A2)</f><v>7</v></c></row>' +
						'<row r="2"><c r="A2"><v>2</v></c></row><row r="3"><c r="B3"><f>C1</f><v>7</v></c></row>' +
						'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><f t="dataTable" ref="B4:B6" dt2D="0" dtr="0" r1="A1"/><v>3</v></c></row>' +
						'<row r="5"><c r="A5"><v>2</v></c><c r="B5"><v>4</v></c></row>' +
						'<row r="6"><c r="A6"><v>3</v></c><c r="B6"><v>5</v></c></row></sheetData>'
				}
			]
		})
		const sheet = info.sheets[0]?.id ?? 0

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 0, "10"]]) }))

		const shown = tileTexts(await firstTile(session, sheet))

		expect(["0,2", "3,1", "4,1", "5,1"].map(key => shown.get(key))).toEqual(["15", "11", "12", "13"])
		session.close()
	})

	it("reads the last values of a circle through its cells", () => {
		// x = x/2 + 3, the total read by itself and again below.
		const { engine, value } = engineOf([["=A3/2+1", "=SUBTOTAL(9,A1:A2)"], [2], ["=SUBTOTAL(9,A1:A2)"]], new Map(), {
			count: 100,
			delta: 1e-9
		})

		try {
			expect([value(2, 0), value(0, 1)].map(result => Number(Number(result).toFixed(6)))).toEqual([6, 6])
		} finally {
			engine.destroy()
		}
	})
})
