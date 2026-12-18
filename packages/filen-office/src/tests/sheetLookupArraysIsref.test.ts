import { describe, expect, it } from "vitest"
import { FormulaEngine, type EngineName } from "../core/sheet/formula/index"
import { engineRows, shownResult, type Typed } from "./sheetEngineFixtures"

// VLOOKUP and HLOOKUP over arrays as well as ranges, and ISREF telling references from values, as Excel's
// (support.microsoft.com "VLOOKUP function", "IS functions"). The engine's own lookups gave #VALUE! for any
// table_array but a range, and its ISREF was TRUE for #REF! alone.

const NAMES: EngineName[] = [
	{ name: "Data", expression: "S!$A$1:$B$3" },
	{ name: "Rate", expression: "0.2" }
]

const DATA: Typed[][] = [
	["a", 1],
	["b", 2],
	["c", 3]
]

// An engine over sheet "S" (DATA, then each formula in column C of the rows below) and an empty sheet "T".
function withFormulas(formulas: readonly string[], check: (engine: FormulaEngine, results: () => unknown[]) => void): void {
	const rows = engineRows([...DATA, ...formulas.map(formula => [null, null, formula])], { stored: false })
	const engine = new FormulaEngine(
		[
			{ name: "S", rows, formulas: [] },
			{ name: "T", rows: [], formulas: [] }
		],
		NAMES,
		false,
		() => undefined
	)

	try {
		check(engine, () => formulas.map((_, index) => shownResult(engine.result(0, DATA.length + index, 2))))
	} finally {
		engine.destroy()
	}
}

function results(formulas: readonly string[]): unknown[] {
	let found: unknown[] = []

	withFormulas(formulas, (_, read) => {
		found = read()
	})

	return found
}

describe("VLOOKUP and HLOOKUP over arrays", () => {
	it("search an array constant", () => {
		expect(
			results([
				'=VLOOKUP(2,{1,"x";2,"y"},2,FALSE)',
				'=VLOOKUP(2.5,{1,"x";2,"y";3,"z"},2,TRUE)',
				'=VLOOKUP(2.5,{1,"x";2,"y";3,"z"},2)',
				'=VLOOKUP("B",{"a",1;"b",2},2,FALSE)',
				'=VLOOKUP("b*",{"a",1;"bc",2},2,FALSE)',
				'=VLOOKUP(9,{1,"x";2,"y"},2,FALSE)',
				'=VLOOKUP(2,{1,"x";2,"y"},3,FALSE)',
				'=VLOOKUP(2,{1,"x";2,"y"},0,FALSE)',
				"=HLOOKUP(2,{1,2;3,4},2,FALSE)",
				"=HLOOKUP(2,{1,2;3,4},3,FALSE)",
				'=HLOOKUP("z",{"x","y";3,4},2,FALSE)'
			])
		).toEqual(["y", "y", "y", 2, 2, "!#N/A", "!#REF!", "!#VALUE!", 4, "!#REF!", "!#N/A"])
	})

	it("search a calculated array in an ordinary formula (the left lookup over CHOOSE)", () => {
		expect(
			results([
				"=VLOOKUP(2,CHOOSE({1,2},B1:B3,A1:A3),2,FALSE)",
				"=VLOOKUP(3,(CHOOSE({1,2},B1:B3,A1:A3)),2,FALSE)",
				'=VLOOKUP("bb",CHOOSE({1,2},A1:A3&A1:A3,B1:B3),2,FALSE)',
				"=HLOOKUP(1,TRANSPOSE(CHOOSE({1,2},B1:B3,A1:A3)),2,FALSE)",
				'=VLOOKUP("c",VSTACK(A1:B2,A3:B3),2,FALSE)',
				'=VLOOKUP("c",SORT(A1:B3,1,-1),2,FALSE)'
			])
		).toEqual(["b", "c", 2, "a", 3, 3])
	})

	it("keep searching ranges and names as before", () => {
		expect(
			results([
				'=VLOOKUP("b",A1:B3,2,FALSE)',
				'=VLOOKUP("c",Data,2,FALSE)',
				'=HLOOKUP("a",A1:B3,3,FALSE)',
				'=VLOOKUP("a",A:B,2,FALSE)'
			])
		).toEqual([2, 3, "c", 1])
	})

	it("calculate again when a cell the calculated array reads changes", () => {
		withFormulas(["=VLOOKUP(2,CHOOSE({1,2},B1:B3,A1:A3),2,FALSE)"], (engine, read) => {
			expect(read()).toEqual(["b"])
			engine.set(0, [{ row: 1, col: 0, content: "q" }])
			expect(read()).toEqual(["q"])
		})
	})
})

describe("ISREF", () => {
	it("is TRUE for references and FALSE for values", () => {
		expect(
			results([
				"=ISREF(A1)",
				"=ISREF(A1:B2)",
				"=ISREF(A:A)",
				"=ISREF(1:1)",
				"=ISREF((A1))",
				"=ISREF(T!A1)",
				"=ISREF(Data)",
				"=ISREF(OFFSET(A1,1,0))",
				"=ISREF(OFFSET(A1,B1,0))",
				'=ISREF(INDIRECT("A1"))',
				'=ISREF(INDIRECT("T!B2:C3"))',
				"=ISREF(INDEX(A1:B3,2,1))",
				"=ISREF(1)",
				'=ISREF("A1")',
				"=ISREF(Rate)",
				"=ISREF(A1+1)",
				"=ISREF({1,2})",
				"=ISREF(#REF!)",
				"=ISREF(INDEX({1,2},1,1))",
				'=ISREF(INDIRECT("Missing!A1"))',
				"=ISREF(SUM(A1:A3))"
			])
		).toEqual([
			true,
			true,
			true,
			true,
			true,
			true,
			true,
			true,
			true,
			true,
			true,
			true,
			false,
			false,
			false,
			false,
			false,
			false,
			false,
			false,
			false
		])
	})

	it("follows a sheet name an INDIRECT reads as the cell holding it changes", () => {
		withFormulas(['=ISREF(INDIRECT("\'"&A1&"\'!A1"))'], (engine, read) => {
			expect(read()).toEqual([false])
			engine.set(0, [{ row: 0, col: 0, content: "T" }])
			expect(read()).toEqual([true])
		})
	})
})
