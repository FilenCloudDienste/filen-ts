import { describe, expect, it } from "vitest"
import { FormulaEngine, type RecalculatedCell } from "../core/sheet/formula/index"
import { engineCellFormula, storedFormula } from "../core/sheet/refs/formulaRefs"

// OFFSET with computed arguments (support.microsoft.com "OFFSET function"), a range ending in a function that gives a
// reference (A1:INDEX(A:A,n)), and INDIRECT reading LibreOffice's Calc A1 text in a workbook from an .ods file.

type Typed = string | number | boolean | null

function engineRows(rows: Typed[][]): (string | number | boolean | null)[][] {
	return rows.map(row =>
		row.map(cell => (typeof cell === "string" && cell.startsWith("=") ? (engineCellFormula(storedFormula(cell.slice(1))) ?? "") : cell))
	)
}

function build(rows: Typed[][], calcA1 = false): FormulaEngine {
	return new FormulaEngine(
		[
			{ name: "S", rows: engineRows(rows), formulas: [] },
			{ name: "My Sheet", rows: [[null, 7]], formulas: [] }
		],
		[],
		false,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		calcA1
	)
}

function value(engine: FormulaEngine, a1: string, sheet = 0): unknown {
	const col = a1.charCodeAt(0) - 65
	const row = Number(a1.slice(1)) - 1
	const result = engine.result(sheet, row, col)

	return result.error === true ? `!${String(result.value)}` : result.value
}

function set(engine: FormulaEngine, a1: string, content: Typed): RecalculatedCell[] {
	const [cell] = engineRows([[content]])

	return engine.set(0, [{ row: Number(a1.slice(1)) - 1, col: a1.charCodeAt(0) - 65, content: cell?.[0] ?? null }])
}

describe("OFFSET with computed arguments", () => {
	it("keeps the engine's own OFFSET where every argument is an integer literal", () => {
		expect(engineCellFormula("SUM(OFFSET(A1,0,0,2,1))")).toBe("=SUM(OFFSET(A1,0,0,2,1))")
		expect(engineCellFormula("OFFSET(A2, -1, +2)")).toBe("=OFFSET(A2, -1, +2)")
		// Off the grid: the engine would keep its #REF! for every row it is filled down.
		expect(engineCellFormula("OFFSET(A1, -1, +2)")).toBe("=FILEN.OFFSET(A1, -1, +2)")
		expect(engineCellFormula("A1:OFFSET(A1,2,0)")).toBe("=A1:OFFSET(A1,2,0)")
		expect(engineCellFormula("OFFSET(A1,0,B1-1)")).toBe("=FILEN.OFFSET(A1,0,B1-1)")
		expect(engineCellFormula("COUNTA(OFFSET(A1,,,3))")).toBe("=COUNTA(FILEN.OFFSET(A1,,,3))")
		expect(engineCellFormula('"OFFSET(A1,0,B1)"&A1')).toBe('="OFFSET(A1,0,B1)"&A1')
	})

	it("calculates rows, cols, height and width from expressions, omitted ones defaulting", () => {
		// A1:A3 1 2 3, C1 the column count; "OFFSET function": rows and cols may be any expression, height and width
		// default to the reference's own size.
		const engine = build([
			[1, 10, 2, "=OFFSET(A1,0,C1-1)", "=SUM(OFFSET(A1,0,0,C1+1,1))", "=OFFSET(A1,A1,0)", "=ROWS(OFFSET(A1,0,0,C1*2))"],
			[
				2,
				20,
				null,
				"=COUNTA(OFFSET(A1,,,3))",
				"=SUM(OFFSET(A1:B2,1,0))",
				"=SUM(OFFSET($A$1,0,0,COUNTA($A:$A),1))",
				"=OFFSET(A1,C1/2,0)"
			],
			[3, 30, null, "=OFFSET(A1,-1,0)", "=OFFSET(A1,0,0,0)", "=SUM(OFFSET(A1,0,0,,2))", '=OFFSET("A1",0,0)']
		])

		try {
			expect([value(engine, "D1"), value(engine, "E1"), value(engine, "F1"), value(engine, "G1")]).toEqual([10, 6, 2, 4])
			// A2:B3 sums 55; a fraction of a row is cut to a whole one (C1/2 is 1).
			expect([value(engine, "D2"), value(engine, "E2"), value(engine, "F2"), value(engine, "G2")]).toEqual([3, 55, 6, 2])
			// Off the grid or no height: #REF!; an empty height is the reference's; no reference: #VALUE!.
			expect([value(engine, "D3"), value(engine, "E3"), value(engine, "F3"), value(engine, "G3")]).toEqual([
				"!#REF!",
				"!#REF!",
				11,
				"!#VALUE!"
			])
		} finally {
			engine.destroy()
		}
	})

	it("is an error where it leaves the grid, and in no other row it is filled down", () => {
		const engine = build([
			[1, "=OFFSET(A1,-1,0)"],
			[2, "=OFFSET(A2,-1,0)"],
			[3, "=OFFSET(A3,-1,0)"]
		])

		try {
			expect([value(engine, "B1"), value(engine, "B2"), value(engine, "B3")]).toEqual(["!#REF!", 1, 2])
		} finally {
			engine.destroy()
		}
	})

	it("calculates again when an argument or a cell it reaches changes", () => {
		const engine = build([[1, 10, 100, 2, "=OFFSET(A1,0,D1-1)", "=SUM(OFFSET(A1,0,0,1,D1))"]])

		try {
			expect([value(engine, "E1"), value(engine, "F1")]).toEqual([10, 11])
			set(engine, "D1", 3)
			expect([value(engine, "E1"), value(engine, "F1")]).toEqual([100, 111])
			// C1 is read through OFFSET alone: the engine has no link to it.
			set(engine, "C1", 200)
			expect([value(engine, "E1"), value(engine, "F1")]).toEqual([200, 211])
		} finally {
			engine.destroy()
		}
	})

	it("finds its own cell among what it reaches as a circle, and is one area", () => {
		const engine = build([[1, "=SUM(OFFSET(A1,0,0,1,A1+1))", "=AREAS(OFFSET(A1,0,A1-1))", "=AREAS(A1:INDEX(A1:A3,2))"]])

		try {
			expect([value(engine, "B1"), value(engine, "C1"), value(engine, "D1")]).toEqual(["!#CYCLE!", 1, 1])
		} finally {
			engine.destroy()
		}
	})
})

describe("A range ending in a function", () => {
	it("joins the references both ends give", () => {
		const engine = build([
			[1, 2, "=SUM(A1:INDEX(A1:A3,B1))", '=SUM(A1:INDIRECT("A3"))', "=SUM(INDEX(A1:A3,2):A3)", "=SUM(A1:OFFSET(A1,B1,0))"],
			[
				2,
				2,
				"=ROWS(A1:INDEX(A:A,B1))",
				"=SUM(B1:INDEX(A1:A3,3))",
				"=SUM(A1:A2:INDEX(B1:B3,1))",
				"=SUM('My Sheet'!A1:INDEX('My Sheet'!B1:B1,1))"
			],
			[3, 3, null, null, null, null]
		])

		try {
			expect([value(engine, "C1"), value(engine, "D1"), value(engine, "E1"), value(engine, "F1")]).toEqual([3, 6, 5, 6])
			// B1:A3 is A1:B3; A1:A2:B1 is A1:B2.
			expect([value(engine, "C2"), value(engine, "D2"), value(engine, "E2"), value(engine, "F2")]).toEqual([2, 13, 7, 7])
		} finally {
			engine.destroy()
		}
	})

	it("calculates again when an end moves or a cell between them changes", () => {
		const engine = build([[1, 2, "=SUM(A1:INDEX(A1:A3,B1))", '=SUM(A1:INDIRECT("A"&B1))'], [2], [3]])

		try {
			expect([value(engine, "C1"), value(engine, "D1")]).toEqual([3, 3])
			set(engine, "B1", 3)
			expect([value(engine, "C1"), value(engine, "D1")]).toEqual([6, 6])
			// A2 lies between the ends, linked through neither.
			set(engine, "A2", 20)
			expect([value(engine, "C1"), value(engine, "D1")]).toEqual([24, 24])
		} finally {
			engine.destroy()
		}
	})
})

// IF, IFS, SWITCH, CHOOSE, XLOOKUP and INDEX give references ("Using references in formulas"): joined with ":", or
// passed to OFFSET, SUMIF, ROWS and ISREF as references. A1:A3 hold 1 2 3, B1:B3 10 20 30.
describe("A function giving a reference", () => {
	const formulas = [
		"=SUM(A1:CHOOSE(2,A2,A3))",
		"=SUM(XLOOKUP(2,A1:A3,B1:B3):B3)",
		"=SUM(B1:XLOOKUP(2,A1:A3,B1:B3))",
		"=SUM(IF(TRUE,A1,A2):A3)",
		'=SUMIF(XLOOKUP(2,A1:A3,A1:A3):A3,">0")',
		"=SUM(OFFSET(XLOOKUP(2,A1:A3,B1:B3),0,0,2))",
		"=SUM(XLOOKUP(2,A1:A3,B1:B3):XLOOKUP(3,A1:A3,B1:B3))",
		"=SUM(A1:SWITCH(2,1,A1,2,A3))",
		"=SUM(IFS(FALSE,A1,TRUE,A2):A3)",
		"=SUM(A1:XLOOKUP(9,A1:A3,A1:A3,A2))",
		"=SUM(A1:IF(TRUE,INDEX(A1:A3,2)))",
		'=SUMIF(IF(TRUE,A1:A3,B1:B3),">1")',
		'=SUMIF(CHOOSE(2,A1:A2,A2:A3),">0")',
		"=ROWS(IF(TRUE,A1:A3))",
		"=SUM(CHOOSE(2,A1:A2,A2:A3))",
		"=SUM(XLOOKUP(20,B1:B3,A1:B3):B1)"
	]
	const expected = [6, 50, 30, 6, 5, 50, 50, 6, 5, 3, 3, 5, 5, 3, 5, 33]

	function workbook(): FormulaEngine {
		return build([
			[1, 10, null, formulas[0] ?? null],
			[2, 20, null, formulas[1] ?? null],
			[3, 30, null, formulas[2] ?? null],
			...formulas.slice(3).map(formula => [null, null, null, formula])
		])
	}

	const column = (engine: FormulaEngine) => formulas.map((_, index) => value(engine, `D${index + 1}`))

	it("joins, offsets and conditionally sums the references they give", () => {
		const engine = workbook()

		try {
			expect(column(engine)).toEqual(expected)
		} finally {
			engine.destroy()
		}
	})

	it("calculates again when the lookup moves the end or a cell it reaches changes", () => {
		const engine = workbook()

		try {
			// XLOOKUP(2,..) now finds A3, so its end is B3 (SUM(B3:B3)) and OFFSET reaches B3:B4.
			set(engine, "A2", 5)
			set(engine, "A3", 2)
			expect([value(engine, "D2"), value(engine, "D3"), value(engine, "D6")]).toEqual([30, 60, 30])
			set(engine, "B3", 31)
			expect([value(engine, "D2"), value(engine, "D3"), value(engine, "D6")]).toEqual([31, 61, 31])
		} finally {
			engine.destroy()
		}
	})

	it("gives the errors Excel does where no reference is chosen", () => {
		const engine = build([
			[1, 10, null, "=SUM(A1:XLOOKUP(9,A1:A3,A1:A3))"],
			[2, 20, null, "=SUM(A1:CHOOSE(4,A2,A3))"],
			[3, 30, null, "=SUM(A1:IF(FALSE,A2))"],
			[null, null, null, "=SUM(A1:SWITCH(9,1,A2))"],
			[null, null, null, "=SUM(A1:XLOOKUP(2,A1:A3,B1:B2))"]
		])

		try {
			expect(["D1", "D2", "D3", "D4", "D5"].map(at => value(engine, at))).toEqual([
				"!#N/A",
				"!#VALUE!",
				"!#VALUE!",
				"!#N/A",
				"!#VALUE!"
			])
		} finally {
			engine.destroy()
		}
	})

	it("is a reference to ISREF", () => {
		const engine = build([
			[1, null, null, "=ISREF(XLOOKUP(2,A1:A3,A1:A3))", "=ISREF(CHOOSE(1,A1,A2))", "=ISREF(IF(TRUE,1,A1))"],
			[2, null, null, "=ISREF(SWITCH(1,1,A3))", "=ISREF(IFS(TRUE,A1:A2))", '=ISREF(XLOOKUP(9,A1:A3,A1:A3,"none"))'],
			[3]
		])

		try {
			expect([value(engine, "D1"), value(engine, "E1"), value(engine, "F1")]).toEqual([true, true, false])
			expect([value(engine, "D2"), value(engine, "E2"), value(engine, "F2")]).toEqual([true, true, false])
		} finally {
			engine.destroy()
		}
	})

	it("gives the cell in the formula's row where an ordinary formula is the function alone", () => {
		const formulas = [
			"=IF(TRUE,A1:A3)",
			"=CHOOSE(1,A1:A3,B1:B3)",
			"=SWITCH(1,1,A1:A3)",
			"=IF($A$1>0,B:B,A:A)",
			"=CHOOSE($A$1,B:B,A:A)",
			"=IF($A$1>0,B1:B3,A1:A3)",
			"=(CHOOSE(2,A1:A3,B1:B3))",
			"=IF(TRUE,B1:B3)*2",
			"=IFERROR(CHOOSE(2,A:A,B:B),0)",
			"=IF(FALSE,A1,IF(TRUE,B1:B3))",
			"=IF(TRUE,B1:B3,UNIQUE(A1:A3))",
			"=CHOOSE(1,B1:B3,SORT(A1:A3))",
			"=IF(TRUE,B1:B3,SEQUENCE(3))",
			"=LET(x,1,IF(TRUE,B1:B3))",
			"=LET(x,IF(TRUE,B1:B3),x)",
			"=LAMBDA(v,v)(IF(TRUE,B1:B3))",
			"=SUM(LET(x,1,IF(TRUE,B1:B3)))",
			"=INDEX(IF(TRUE,B1:B3),1,1)",
			"=INDEX((IF(TRUE,B1:B3)),1,1)"
		]
		const expected = [2, 2, 2, 20, 20, 20, 20, 40, 20, 20, 20, 20, 20, 20, 20, 20, 60, 10, 10]

		// Each in D2, the row of A2 and B2.
		const results = formulas.map(formula => {
			const engine = build([
				[1, 10],
				[2, 20, null, formula],
				[3, 30]
			])

			try {
				return value(engine, "D2")
			} finally {
				engine.destroy()
			}
		})

		expect(results).toEqual(expected)
	})

	it("counts a whole column a function gives as the grid's every row", () => {
		const engine = build([
			[1, 10, null, "=ROWS(IF(TRUE,A:A))", "=COLUMNS(CHOOSE(1,5:5))", "=ROWS(IF(TRUE,A1:A3))"],
			[2, 20, null, "=SUM(IF(TRUE,A:A))", '=ROWS(IF(TRUE,"x"))', "=ROWS(IF(TRUE,1/0))"],
			[3, 30, null, "=ROWS(IF(TRUE,Z:Z))", "=ROWS(IF(TRUE,SEQUENCE(4)))", "=COLUMNS(XLOOKUP(2,A1:A3,A1:B3))"]
		])

		try {
			expect([value(engine, "D1"), value(engine, "E1"), value(engine, "F1")]).toEqual([1048576, 16384, 3])
			expect([value(engine, "D2"), value(engine, "E2"), value(engine, "F2")]).toEqual([6, 1, "!#DIV/0!"])
			expect([value(engine, "D3"), value(engine, "E3"), value(engine, "F3")]).toEqual([1048576, 4, 2])
		} finally {
			engine.destroy()
		}
	})
})

describe("a reference made as a formula calculates", () => {
	// A1:A4 = 2, 3, 1, 4. Both formulas read A1:A3 by the 3 in A2: 6. With a row
	// inserted before it they read 2, a blank and 3; with the third row deleted, 2, 3 and 4.
	const rows: Typed[][] = [
		[2, null, null, null, "=SUM(OFFSET(A1,0,0,A2,1))"],
		[3, null, null, null, "=SUM(A1:INDEX(A:A,A2))"],
		[1, null, null, null, "=E1*100"],
		[4]
	]

	it("is made again after rows are inserted or deleted, and after that is undone", () => {
		const engine = build(rows)
		const shown = (...cells: string[]): unknown[] => cells.map(cell => value(engine, cell))

		try {
			expect(shown("E1", "E2", "E3")).toEqual([6, 6, 600])
			engine.insert(0, "rows", 1, 1)
			expect(shown("E1", "E3", "E4")).toEqual([5, 5, 500])
			engine.remove(0, "rows", 1, 1, true)
			expect(shown("E1", "E2", "E3")).toEqual([6, 6, 600])
			// A cell only the reference made reads.
			set(engine, "A3", 10)
			expect(shown("E1", "E2", "E3")).toEqual([15, 15, 1500])
			engine.remove(0, "rows", 2, 1)
			expect(shown("E1", "E2")).toEqual([9, 9])
		} finally {
			engine.destroy()
		}
	})

	it("is followed where a column inserted before its cell moved it", () => {
		const engine = build(rows)

		try {
			engine.insert(0, "cols", 1, 1)
			set(engine, "A3", 10)
			expect([value(engine, "F1"), value(engine, "F2"), value(engine, "F3")]).toEqual([15, 15, 1500])
		} finally {
			engine.destroy()
		}
	})
})

describe("INDIRECT with Calc A1 text", () => {
	it("follows Sheet.A1 and $Sheet.$A$1 in a workbook from an .ods file", () => {
		const engine = build(
			[[null, 9, '=INDIRECT("S.B1")', '=INDIRECT("$S.$B$1")', "=INDIRECT(\"'My Sheet'.B1\")", '=SUM(INDIRECT("S.A1:S.B1"))']],
			true
		)

		try {
			expect([value(engine, "C1"), value(engine, "D1"), value(engine, "E1"), value(engine, "F1")]).toEqual([9, 9, 7, 9])
			set(engine, "B1", 5)
			expect([value(engine, "C1"), value(engine, "D1"), value(engine, "F1")]).toEqual([5, 5, 5])
		} finally {
			engine.destroy()
		}
	})

	it("reads Excel A1 first, and no Calc A1 text in any other workbook", () => {
		const ods = build([[null, 9, '=INDIRECT("S!B1")']], true)
		const xlsx = build([[null, 9, '=INDIRECT("S.B1")', '=INDIRECT("$S.$B$1")']])

		try {
			expect(value(ods, "C1")).toBe(9)
			expect([value(xlsx, "C1"), value(xlsx, "D1")]).toEqual(["!#REF!", "!#REF!"])
		} finally {
			ods.destroy()
			xlsx.destroy()
		}
	})
})
