import { describe, expect, it } from "vitest"
import { FormulaEngine, type EngineName } from "../core/sheet/formula/index"
import { engineCellFormula } from "../core/sheet/refs/formulaRefs"
import { engineRows, shownResult, type Typed } from "./sheetEngineFixtures"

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
