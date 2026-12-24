import { describe, expect, it } from "vitest"
import { FormulaEngine, type EngineSheet } from "../core/sheet/formula/index"
import { engineCellFormula } from "../core/sheet/refs/formulaRefs"

type Typed = string | number | boolean | null

// The value of each formula cell of one sheet by its A1 name ("!" before an error's text).
function calculate(rows: Typed[][]): Record<string, unknown> {
	const sheets: EngineSheet[] = [
		{
			name: "S",
			rows: rows.map(row =>
				row.map(cell => (typeof cell === "string" && cell.startsWith("=") ? (engineCellFormula(cell.slice(1)) ?? "") : cell))
			),
			formulas: []
		}
	]
	const engine = new FormulaEngine(sheets, [])
	const out: Record<string, unknown> = {}

	try {
		rows.forEach((row, r) =>
			row.forEach((cell, c) => {
				if (typeof cell !== "string" || !cell.startsWith("=")) return

				const result = engine.result(0, r, c)

				out[`${String.fromCharCode(65 + c)}${String(r + 1)}`] = result.error === true ? `!${String(result.value)}` : result.value
			})
		)
	} finally {
		engine.destroy()
	}

	return out
}

// A header, then {apple, banana, cherry, TRUE, 5, Zed} with 1..6 beside them; a DCOUNTA criteria block in C1:C2.
const DATA: Typed[][] = [
	["Fruit", "N", "Fruit"],
	["apple", 1, ">b"],
	["banana", 2],
	["cherry", 3],
	[true, 4],
	[5, 5],
	["Zed", 6]
]

function withFormulas(formulas: string[]): Typed[][] {
	return [...DATA, ...formulas.map(formula => [null, null, null, formula])]
}

describe("criteria comparing text", () => {
	// Comparison operators compare text with text, without case; numbers, booleans and empty cells never match
	// (support.microsoft.com "COUNTIF function"; OpenDocument part 4, 4.11.8 and 6.4.9).
	it("count, sum and average the text cells the comparison holds for", () => {
		expect(
			calculate(
				withFormulas([
					'=COUNTIF(A2:A7,">b")',
					'=COUNTIF(A2:A7,"<c")',
					'=COUNTIF(A2:A7,">B")',
					'=COUNTIF(A2:A7,">=banana")',
					'=COUNTIF(A2:A7,"<=APPLE")',
					'=COUNTIF(A:A,"<c")',
					'=SUMIF(A2:A7,">b",B2:B7)',
					'=COUNTIFS(A2:A7,">b",B2:B7,"<6")',
					'=AVERAGEIFS(B2:B7,A2:A7,"<c")',
					"=DCOUNTA(A1:B7,B1,C1:C2)",
					'=COUNTIF(A2:A7,">b*")'
				])
			)
		).toEqual({
			D8: 3,
			D9: 2,
			D10: 3,
			D11: 3,
			D12: 1,
			D13: 2,
			D14: 11,
			D15: 2,
			D16: 1.5,
			D17: 3,
			// A wildcard is a literal character in a comparison: "banana", "cherry" and "Zed" sort after "b*".
			D18: 3
		})
	})

	it("reads an operator after the start as text to equal", () => {
		expect(calculate([["a>b", 5, "x=5", "x=5", '=COUNTIF(A1:D1,"a>b")', '=COUNTIF(A1:D1,"x=5")', '=COUNTIF(A1:D1,"a>*")']])).toEqual({
			E1: 1,
			F1: 2,
			G1: 1
		})
	})

	it("keeps an empty operand, numbers and booleans as they were", () => {
		expect(
			calculate(withFormulas(['=COUNTIF(A2:A7,">")', '=COUNTIF(A2:A7,">4")', "=COUNTIF(A2:A7,TRUE)", '=COUNTIF(A2:A7,"<>b*")']))
		).toEqual({ D8: 0, D9: 1, D10: 1, D11: 5 })
	})
})

// `data` in A and B, one formula per row in D: the formulas' values in their order.
function beside(data: Typed[][], formulas: string[]): unknown[] {
	const rows = Array.from({ length: Math.max(data.length, formulas.length) }, (_, r): Typed[] => [
		data[r]?.[0] ?? null,
		data[r]?.[1] ?? null,
		null,
		formulas[r] ?? null
	])
	const values = calculate(rows)

	return formulas.map((_, r) => values[`D${String(r + 1)}`])
}

describe("criteria equal to an error", () => {
	// COUNTIF(range,"#N/A") counts the cells holding that error, SUMIF(range,"<>#N/A") totals the others.
	const ERRORS: Typed[][] = [["=1*1"], ["=NA()"], [3], ["=1/0"], ["#NULL!"], ["x"]]

	it("are met by the cells holding it", () => {
		expect(
			beside(ERRORS, [
				'=COUNTIF(A1:A6,"#N/A")',
				"=COUNTIF(A1:A6,NA())",
				"=COUNTIF(A1:A6,A4)",
				'=COUNTIF(A1:A6,"=#div/0!")',
				'=COUNTIF(A1:A6,"#NULL!")',
				"=COUNTIF(A1:A6,A5)",
				'=COUNTIF(A1:A6,"#NAME?")'
			])
		).toEqual([1, 1, 1, 1, 1, 1, 0])
	})

	it("are met by the cells holding each one of a range of criteria", () => {
		expect(
			beside(
				[["=1*1"], ["=NA()"], ["=1+2"], ["=NA()"], ["x"]],
				[
					"=SUMPRODUCT(COUNTIF(A1:A5,A1:A5))",
					"=SUMPRODUCT(1/COUNTIF(A1:A5,A1:A5))",
					"=SUMPRODUCT(COUNTIFS(A1:A5,A1:A5,A1:A5,A1:A5))",
					"=SUMPRODUCT(SUMIF(A1:A5,A2:A2,A2:A6))",
					"=COUNTIFS(A1:A5,A2)"
				]
			)
		).toEqual([7, 4, 7, 3, 2])
	})

	it("are met by every other cell with <>", () => {
		expect(
			beside(ERRORS, [
				'=COUNTIF(A1:A6,"<>#N/A")',
				'=SUMIF(A1:A3,"<>#N/A")',
				'=SUMIFS(A1:A3,A1:A3,"<>#N/A")',
				'=AVERAGEIF(A1:A3,"<>#N/A")',
				'=MAXIFS(A1:A3,A1:A3,"<>#N/A")',
				// Another error among the cells met is still the result.
				'=SUMIF(A1:A6,"<>#N/A")',
				// The empty rest of the column meets it.
				'=COUNTIF(A:A,"<>#N/A")',
				'=COUNTIF(A:A,"#N/A")'
			])
		).toEqual([5, 4, 4, 2, 3, "!#DIV/0!", 1_048_575, 1])
	})

	it("read the same in a database function's criteria", () => {
		const rows: Typed[][] = [["N", null, "N"], [1, null, "<>#N/A"], ["=NA()"], [3, null, null, "=DSUM(A1:A4,1,C1:C2)"]]

		expect(calculate(rows)["D4"]).toBe(4)
	})
})

describe("the empty criterion", () => {
	// "" is met by empty cells and cells holding empty text, "=" by empty cells alone.
	it("counts empty text too, = only empty cells", () => {
		const data: Typed[][] = [
			["x", 1],
			['=""', 2],
			[null, 4],
			["y", 8]
		]

		expect(
			beside(data, [
				'=COUNTIF(A1:A4,"")',
				'=COUNTIF(A1:A4,"=")',
				"=COUNTBLANK(A1:A4)",
				'=COUNTIF(A1:A4,"<>")',
				'=SUMIF(A1:A4,"",B1:B4)',
				'=COUNTIFS(A1:A4,"",B1:B4,">2")',
				'=COUNTIF(A:A,"")-COUNTBLANK(A:A)'
			])
		).toEqual([2, 1, 2, 3, 6, 1, 0])
	})

	it("counts the distinct values of a range holding empty text", () => {
		expect(beside([["x"], ['=""'], ["y"], ["y"]], ['=SUMPRODUCT((A1:A4<>"")/COUNTIF(A1:A4,A1:A4&""))'])).toEqual([2])
	})
})

describe("a criterion's operand", () => {
	const BANDS: Typed[][] = [
		["x", 1],
		["x", 2],
		["y", 3],
		["18-25", 4],
		["<18", 5],
		[">65", 6],
		["a\nb", 7],
		["a", 8]
	]

	it("may start with an operator character", () => {
		expect(
			beside(BANDS, [
				'=COUNTIF(A1:A8,"="&A5)',
				'=COUNTIF(A1:A8,"<>"&A5)',
				'=SUMIF(A1:A8,"="&A6,B1:B8)',
				'=COUNTIF(A1:A8,"==5")',
				// Every other text sorts after "<18".
				'=COUNTIF(A1:A8,"><18")'
			])
		).toEqual([1, 7, 6, 0, 7])
	})

	it("is compared whole over its line breaks", () => {
		expect(
			beside(BANDS, [
				'=SUMIFS(B1:B8,A1:A8,"="&A7)',
				'=SUMIF(A1:A8,"<>"&A7,B1:B8)',
				"=SUMIF(A1:A8,A7,B1:B8)",
				// Text, not the number its first line reads as.
				'=COUNTIF(B1:B8,">5"&CHAR(10)&"x")',
				'=COUNTIF(B1:B8,"=5"&CHAR(10)&"x")',
				// A number before a line break stays one.
				'=COUNTIF(B1:B8,"=5"&CHAR(10))',
				'=COUNTIF(B1:B8,">5"&CHAR(10))'
			])
		).toEqual([7, 29, 7, 0, 0, 1, 3])
	})
})
