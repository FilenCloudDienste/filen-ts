import { describe, expect, it } from "vitest"
import { FormulaEngine, type EngineName } from "../core/sheet/formula/index"
import { engineCellFormula } from "../core/sheet/refs/formulaRefs"
import { engineRows, shownResult, type Typed } from "./sheetEngineFixtures"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { firstTile, tileEntry } from "./sheetSessionFixtures"

// The functions that read their argument as a reference rather than as a value (ROWS, COLUMNS, ROW, COLUMN, ISFORMULA,
// FORMULATEXT, SHEET, SHEETS) given a defined name: Excel reads the name's reference. The engine read the name's value,
// not calculated yet, since such a function does not depend on what its argument holds.

const NAMES: EngineName[] = [
	{ name: "Data", expression: "S!$A$1:$A$3" },
	{ name: "Wide", expression: "S!$A$1:$B$3" },
	{ name: "One", expression: "S!$B$2" },
	{ name: "Cols", expression: "S!$C:$D" },
	{ name: "Alias", expression: "Data" },
	{ name: "Far", expression: "T!$B$5:$C$9" },
	{ name: "Dynamic", expression: (engineCellFormula("OFFSET(S!$A$1,0,0,COUNTA(S!$A:$A),1)") ?? "").slice(1) },
	{ name: "Seq", expression: (engineCellFormula("SEQUENCE(3)") ?? "").slice(1) },
	{ name: "Flt", expression: (engineCellFormula("FILTER(S!$B$1:$B$3,S!$B$1:$B$3>25)") ?? "").slice(1) }
]

const DATA: Typed[][] = [
	[1, 10],
	[2, "=A2*2"],
	[3, 30]
]

// Each formula written in column F of sheet "S" below DATA, its result.
function results(formulas: readonly string[], shownFormula?: (sheet: number, row: number, col: number) => string | null): unknown[] {
	const rows = engineRows([...DATA, ...formulas.map(formula => [null, null, null, null, null, formula])], { stored: false })
	const engine = new FormulaEngine(
		[
			{ name: "S", rows, formulas: [] },
			{ name: "T", rows: [], formulas: [] }
		],
		NAMES,
		false,
		() => undefined,
		undefined,
		undefined,
		undefined,
		shownFormula
	)

	try {
		return formulas.map((_, index) => shownResult(engine.result(0, DATA.length + index, 5)))
	} finally {
		engine.destroy()
	}
}

describe("functions reading a defined name as a reference", () => {
	it("give the size and position of the name's reference", () => {
		expect(
			results([
				"=ROWS(Data)",
				"=COLUMNS(Wide)",
				"=ROWS(One)",
				"=COLUMNS(One)",
				"=ROW(Data)",
				"=COLUMN(One)",
				"=ROW(Far)",
				"=COLUMN(Far)",
				"=ROWS((Data))",
				"=ROWS(Alias)",
				"=COLUMNS(Cols)",
				"=ROWS(Cols)",
				"=INDEX(Data,ROWS(Data))",
				"=SHEET(Data)",
				"=SHEET(Far)",
				"=SHEETS(Data)"
			])
		).toEqual([3, 2, 1, 1, 1, 2, 5, 2, 3, 3, 2, 1_048_576, 3, 1, 2, 1])
	})

	it("give the error of a number out of range, not a size", () => {
		expect(results(["=ROWS(SQRT(-1))", "=COLUMNS(LN(0))", "=ROWS(EXP(1000))", '=IFERROR(COLUMNS(LN(0)),"none")'])).toEqual([
			"!#NUM!",
			"!#NUM!",
			"!#NUM!",
			"none"
		])
	})

	it("tell whether the name's cell holds a formula, and give its formula", () => {
		const shown = (sheet: number, row: number, col: number): string | null => (sheet === 0 && row === 1 && col === 1 ? "=A2*2" : null)

		expect(results(["=ISFORMULA(One)", "=ISFORMULA(Data)", "=FORMULATEXT(One)", "=FORMULATEXT(Data)"], shown)).toEqual([
			true,
			false,
			"=A2*2",
			"!#N/A"
		])
	})

	it("read a name over a formula as its expression where it is no reference", () => {
		expect(results(["=ROWS(Dynamic)", "=COLUMNS(Dynamic)"])).toEqual([3, 1])

		// What the expression reads is read as it would be written in the cell itself.
		const rows = engineRows(
			[...DATA, [null, null, null, null, null, "=ROWS(Dynamic)", "=ROWS(OFFSET(S!$A$1,0,0,COUNTA(S!$A:$A),1))"]],
			{
				stored: false
			}
		)
		const engine = new FormulaEngine(
			[{ name: "S", rows, formulas: [] }],
			NAMES.filter(({ name }) => name === "Dynamic"),
			false,
			() => undefined
		)

		try {
			engine.set(0, [{ row: 4, col: 0, content: 5 }])
			expect([5, 6].map(col => engine.result(0, 3, col).value)).toEqual([4, 4])
		} finally {
			engine.destroy()
		}
	})

	it("follow a name for one cell where a function moves or passes on its reference", () => {
		expect(
			results([
				"=OFFSET(One,1,0)",
				"=SUM(OFFSET(One,-1,0,3,1))",
				"=OFFSET(IF(TRUE,One),1,-1)",
				"=SUM(INDEX(One,1):B3)",
				"=ISREF(IF(TRUE,One))"
			])
		).toEqual([30, 44, 3, 34, true])
	})

	it("keep the value of a name that calculates an array, which is no reference", () => {
		expect(
			results([
				"=COLUMNS(CHOOSE(1,Seq))",
				"=COLUMNS(IF(TRUE,Flt))",
				"=ROWS(IF(TRUE,Flt))",
				"=FORMULATEXT(IF(TRUE,Seq))",
				"=ISREF(IF(TRUE,Seq))",
				"=SUM(IF(TRUE,Flt))"
			])
		).toEqual([1, 1, 1, "!#N/A", false, 30])
	})

	it("keep giving the size after the sheet is edited", () => {
		const rows = engineRows([...DATA, [null, null, null, null, null, "=ROWS(Data)+COLUMNS(Wide)"]], { stored: false })
		const engine = new FormulaEngine([{ name: "S", rows, formulas: [] }], NAMES.slice(0, 3), false, () => undefined)

		try {
			expect(engine.result(0, 3, 5).value).toBe(5)
			engine.set(0, [{ row: 0, col: 0, content: 7 }])
			expect(engine.result(0, 3, 5).value).toBe(5)
			engine.insert(0, "rows", 1, 2)
			expect(engine.result(0, 5, 5).value).toBe(7)
		} finally {
			engine.destroy()
		}
	})
})

describe("ROW and COLUMN of a function giving a reference", () => {
	it("give the reference's first row and column", () => {
		expect(
			results([
				'=ROW(INDIRECT("A2"))',
				'=COLUMN(INDIRECT("C1"))',
				"=ROW(OFFSET(A1,A1,0))",
				"=ROW(INDEX(A1:C4,2,2))",
				"=COLUMN(INDEX(A1:C4,1,2))",
				"=ROW(IF(TRUE,A2,A3))",
				"=ROW(A2:INDEX(A1:A4,3))",
				'=ROW(INDIRECT("101:103"))',
				"=ROW(Dynamic)",
				'=ROW(INDIRECT("nonsense"))',
				"=ROW(SUM(A1:A3))"
			])
		).toEqual([2, 3, 2, 2, 2, 2, 2, 101, 1, "!#REF!", "!#VALUE!"])
	})

	it("give all of them where arrays are evaluated", () => {
		expect(
			results([
				'=SUMPRODUCT(ROW(INDIRECT("101:103")))',
				'=SUMPRODUCT(COLUMN(INDIRECT("B1:D9")))',
				'=SUMPRODUCT(--MID("123",ROW(INDIRECT("1:"&LEN("123"))),1))',
				"=SUMPRODUCT(ROW(OFFSET(A1,A1,0,A3)))",
				// More rows than an array may hold.
				'=SUMPRODUCT(ROW(INDIRECT("A:A")))'
			])
		).toEqual([306, 9, 6, 9, "!#ERROR!"])
	})

	it("find no circle in the formula's own cell, and follow what the reference is made from", () => {
		const rows = engineRows(
			[
				[
					3,
					'=SUMPRODUCT(ROW(INDIRECT("1:"&A1)))',
					'=ROWS(INDIRECT("1:"&A1))',
					'=ISREF(INDIRECT("1:3"))',
					"=ROW(OFFSET(E4,-3,0,A1))"
				],
				[
					'=COLUMNS(INDIRECT("A1:C3"))',
					'=ROW(INDEX(INDIRECT("A1:C3"),2,2))',
					'=SUM(INDIRECT("A1:C3"))',
					'=ROW(INDIRECT("A"&INDIRECT("A3")))',
					'=ROW(A1:INDEX(INDIRECT("A1:E3"),2,1))'
				],
				[2]
			],
			{ stored: false }
		)
		const engine = new FormulaEngine([{ name: "S", rows, formulas: [] }], [])
		const row = (at: number) => [0, 1, 2, 3, 4].map(col => shownResult(engine.result(0, at, col)))

		try {
			expect([row(0), row(1)]).toEqual([
				[3, 6, 3, true, 1],
				[3, 2, "!#CYCLE!", 2, 1]
			])
			engine.set(0, [{ row: 0, col: 0, content: 4 }])
			// A cell the text is made from, itself read through INDIRECT.
			engine.set(0, [{ row: 2, col: 0, content: 7 }])
			expect([row(0).slice(1, 3), row(1)[3]]).toEqual([[10, 4], 7])
		} finally {
			engine.destroy()
		}
	})

	it("read a LET name bound to a reference", () => {
		expect(results(["=LET(_xlpm.r,A2:B3,ROW(_xlpm.r))", "=LET(_xlpm.r,B2:C3,COLUMN(_xlpm.r))"])).toEqual([2, 2])
	})

	// Typed: a dynamic array as Excel stores it, not its first number alone.
	it("give all of them to a formula typed over them", async () => {
		const formulas = [
			'=SUM(ROW(INDIRECT("1:10")))',
			'=PRODUCT(ROW(INDIRECT("1:"&A2)))',
			'=SUM(ROW(INDIRECT("1:3"))*2)',
			'=TEXTJOIN("-",TRUE,ROW(INDIRECT("1:3")))',
			"=SUM(ROW(A1:A3))",
			"=SUM(COLUMN(A1:C1))",
			"=ROW(A2:A2)",
			// One number for the first row.
			"=SUM(@ROW(A1:A3)*2)",
			'=@ROW(INDIRECT("2:3"))+1',
			// What the reference is made from is an array all the same.
			"=@ROW(INDEX(A1:A3,MATCH(1,(A1:A3>1)*(A1:A3<5),0)))",
			"=@COLUMN(OFFSET(A1,0,SUM((A1:A3>1)*1),1,2))"
		]
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1], [5], [3]]) }] })

		await session.intent()

		for (const [index, formula] of formulas.entries()) {
			const result = await session.command({
				type: "cells.set",
				sheet: 0,
				cells: { rows: Uint32Array.of(4 + index), cols: Uint16Array.of(3), inputs: [formula] }
			})

			expect(result.ok).toBe(true)
		}

		const tile = await firstTile(session, 0)

		expect(formulas.map((_, index) => tileEntry(tile, 4 + index, 3)?.text)).toEqual([
			"55",
			"120",
			"12",
			"1-2-3",
			"6",
			"6",
			"2",
			"2",
			"3",
			"3",
			"3"
		])
		session.close()
	})
})
