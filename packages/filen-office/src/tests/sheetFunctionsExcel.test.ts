import { describe, expect, it } from "vitest"
import { FormulaEngine, type EngineSheet } from "../core/sheet/formula/index"
import { absoluteCell, engineArrayFormula, engineCellFormula, engineFormula, holdsBracket } from "../core/sheet/refs/formulaRefs"
import { budget } from "./timing"
import { calculate as calculateTyped, shownResult, type Typed } from "./sheetEngineFixtures"

// The engine against Excel's own reading of formulas, where HyperFormula alone differs: each case is Excel's result
// per the function's page on support.microsoft.com (cited by the test).

// Sheet "S" (and "T" when given) from cells as typed, each formula passed to the engine as typed. Returns the value
// of each formula cell by its A1 name.
function calculate(rows: Typed[][], other?: Typed[][]): Record<string, unknown> {
	return calculateTyped(rows, { stored: false, other })
}

// Numbers to the decimals the function pages show.
function rounded(values: Record<string, unknown>, decimals = 9): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(values).map(([key, value]) => [key, typeof value === "number" ? Number(value.toFixed(decimals)) : value])
	)
}

// Each formula's value in column A, below the block 1 to 9 in A1:C3.
function onBlock(formulas: readonly string[]): unknown[] {
	const values = calculate([[1, 2, 3], [4, 5, 6], [7, 8, 9], ...formulas.map(formula => [`=${formula}`])])

	return formulas.map((_, index) => values[`A${String(index + 4)}`])
}

describe("Excel's coercion in the engine", () => {
	it("reads empty text as no number, and an empty cell as 0", () => {
		// "" from a formula is text: arithmetic on it is #VALUE! (support.microsoft.com "How to correct a #VALUE! error").
		expect(calculate([['=""', "=A1*2", "=A1+1", '=IFERROR(A1*2,"x")', "=D9*2", "=-A1"]])).toEqual({
			A1: "",
			B1: "!#VALUE!",
			C1: "!#VALUE!",
			D1: "x",
			E1: 0,
			F1: "!#VALUE!"
		})
	})

	it("counts an empty criterion cell as 0", () => {
		// COUNTIFS: "If the criteria argument is a reference to an empty cell, the COUNTIFS function treats the empty
		// cell as a 0 value."
		expect(calculate([[0, 1, "=COUNTIF(A1:B1,C9)", "=COUNTIFS(A1:B1,C9)", "=SUMIF(A1:B1,C9,A1:B1)"]])).toEqual({
			C1: 1,
			D1: 1,
			E1: 0
		})
	})
})

describe("TEXT", () => {
	it("formats through the cells' number formats", () => {
		expect(
			calculate([
				[
					0,
					2,
					'=TEXT(A1,"DD")&TEXT(A1,"MM")&TEXT(A1,"YYYY")',
					'=TEXT(B1*28,"mmmm")',
					'=TEXT(1234.5,"#,##0.00")',
					'=TEXT("12","0.0")'
				]
			])
		).toEqual({
			// Serial 0 is 1900-01-00 (ECMA-376 Part 1 §18.17.4.1).
			C1: "00011900",
			D1: "February",
			E1: "1,234.50",
			F1: "12.0"
		})
	})

	it("passes text through a text section, and shows logical values as they are", () => {
		expect(calculate([['=TEXT("ab","@!")', '=TEXT("ab","0")', '=TEXT(TRUE,"0")', '=TEXT(-1,"dd")', '=TEXT(5,"")']])).toEqual({
			A1: "ab!",
			B1: "ab",
			C1: "TRUE",
			D1: "!#VALUE!",
			E1: ""
		})
	})
})

describe("SUBTOTAL, AGGREGATE and COUNTBLANK", () => {
	it("leaves nested totals out", () => {
		// SUBTOTAL: "If there are other subtotals within ref1, ref2,… (or nested subtotals), these nested subtotals are
		// ignored to avoid double counting."
		expect(
			calculate([
				[1],
				[2],
				["=SUBTOTAL(9,A1:A2)"],
				[4],
				["=SUBTOTAL(9,A1:A4)"],
				["=SUM(A1:A4)"],
				["=AGGREGATE(9,0,A1:A4)"],
				["=AGGREGATE(9,4,A1:A4)"]
			])
		).toEqual({
			A3: 3,
			A5: 7,
			A6: 10,
			A7: 7,
			A8: 10
		})
	})

	it("calculates each SUBTOTAL function, raising the values' first error except for the counts", () => {
		const rows: Typed[][] = [[2, 4, "x", 6]]
		const formulas = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 109].map(type => [`=SUBTOTAL(${String(type)},A1:D1)`])

		// Results to Excel's 15 significant digits.
		expect(Object.values(calculate([...rows, ...formulas]))).toEqual(
			[4, 3, 4, 6, 2, 48, 2, Math.sqrt(8 / 3), 12, 4, 8 / 3, 12].map(value => Number(value.toPrecision(15)))
		)
		expect(
			calculate([[1, "=1/0"], ["=SUBTOTAL(9,A1:B1)"], ["=SUBTOTAL(2,A1:B1)"], ["=SUBTOTAL(3,A1:B1)"], ["=AGGREGATE(9,6,A1:B1)"]])
		).toEqual({
			B1: "!#DIV/0!",
			A2: "!#DIV/0!",
			A3: 1,
			A4: 2,
			A5: 1
		})
	})

	it("takes an array and k for AGGREGATE's LARGE to QUARTILE.EXC", () => {
		expect(
			calculate([
				[1, 5, 3, 9],
				[
					"=AGGREGATE(14,6,A1:D1,2)",
					"=AGGREGATE(15,6,A1:D1,1)",
					"=AGGREGATE(16,6,A1:D1,0.5)",
					"=AGGREGATE(12,6,A1:D1)",
					"=AGGREGATE(13,6,A1:D1)"
				]
			])
		).toEqual({ A2: 5, B2: 1, C2: 4, D2: 4, E2: "!#N/A" })
	})

	it("counts empty cells and empty text as blank", () => {
		// COUNTBLANK: "Cells with formulas that return "" (empty text) are also counted. Cells with zero values are
		// not counted."
		expect(calculate([['=""', 0, null, "x", "=COUNTBLANK(A1:D1)"]])).toEqual({ A1: "", E1: 2 })
	})
})

describe("Excel's reading of references", () => {
	it("intersects a range given alone with the formula's row or column, on any sheet", () => {
		const out = calculate(
			[
				[null, "=T!B1:D1", "=T!B1:D1"],
				[null, "=T!A1:A3"],
				[null, "=T!A1:A3"]
			],
			[
				[1, 2, 3, 4],
				[5, 6, 7, 8],
				[9, 10, 11, 12]
			]
		)

		// B1 meets T!B1:D1 in column B, C1 in column C; B2 and B3 meet T!A1:A3 in rows 2 and 3.
		expect(out).toEqual({ B1: 2, C1: 3, B2: 5, B3: 9 })
	})

	it("reads SUMIF's sum_range from its first cell with the range's size", () => {
		expect(
			calculate([
				["a", 1],
				["b", 2],
				["a", 4],
				['=SUMIF(A1:A3,"a",B1)', '=SUMIF(A1:A3,"a",B1:B2)', '=AVERAGEIF(A1:A3,"a",B1)']
			])
		).toEqual({
			A4: 5,
			B4: 5,
			C4: 2.5
		})
	})

	it("reads LOOKUP's one-cell result_vector along the lookup vector", () => {
		expect(calculate([[1, "x"], [2, "y"], [3, "z"], ["=LOOKUP(2.5,A1:A3,B1)"]])).toEqual({ A4: "y" })
	})

	it("counts INDEX's one-row array along the row", () => {
		// INDEX: "If array contains only one row or column, the corresponding row_num or column_num argument is
		// optional"; a number outside it is #REF!; 0 is the whole column or row.
		expect(
			calculate([
				[5, 6, 7],
				[1, 2, 3],
				["=INDEX(A1:C1,2)", "=INDEX(A1:C1,4)", "=SUM(INDEX(A1:C2,0,2))", "=INDEX(A1:C1,1,3)", "=SUM(INDEX(A1:C1,,0))"]
			])
		).toEqual({
			A3: 6,
			B3: "!#REF!",
			C3: 8,
			D3: 7,
			E3: 18
		})
	})

	it("gives HYPERLINK's friendly name as it is", () => {
		expect(calculate([[null, 4, '=HYPERLINK("#A1",A1)', '=HYPERLINK("#A1",B1)', '=HYPERLINK("#A1")']])).toEqual({
			C1: 0,
			D1: 4,
			E1: "#A1"
		})
	})

	it("reads serial 0 as 1900-01-00", () => {
		// ECMA-376 Part 1 §18.17.4.1: the 1900 date system's 0 is January 0, 1900; 60 is February 29, 1900.
		expect(calculate([["=DAY(0)", "=MONTH(0)", "=YEAR(0)", "=DAY(60)", "=MONTH(61)", "=DAY(B9)"]])).toEqual({
			A1: 0,
			B1: 1,
			C1: 1900,
			D1: 29,
			E1: 3,
			F1: 0
		})
	})
})

describe("the app's functions, from their pages' examples", () => {
	it("LOOKUP and XMATCH", () => {
		const rows: Typed[][] = [
			[4.14, "red"],
			[4.19, "orange"],
			[5.17, "yellow"],
			[5.77, "green"],
			[6.39, "blue"]
		]

		expect(
			calculate([
				...rows,
				[
					"=LOOKUP(4.19,A1:A5,B1:B5)",
					"=LOOKUP(5.75,A1:A5,B1:B5)",
					"=LOOKUP(7.66,A1:A5,B1:B5)",
					"=LOOKUP(0,A1:A5,B1:B5)",
					"=LOOKUP(5.75,A1:B5)"
				],
				[
					'=LOOKUP(2,1/(B1:B5="green"),A1:A5)',
					"=XMATCH(4.19,A1:A5)",
					"=XMATCH(5,A1:A5,1)",
					"=XMATCH(5,A1:A5,-1)",
					'=XMATCH("y*",B1:B5,2)'
				]
			])
		).toEqual({
			A6: "orange",
			B6: "yellow",
			C6: "blue",
			D6: "!#N/A",
			E6: "yellow",
			A7: 5.77,
			B7: 2,
			C7: 3,
			D7: 2,
			E7: 3
		})
	})

	// support.microsoft.com MATCH: with match_type 0 and a text lookup_value, ? and * are wildcards and ~ escapes them.
	it("MATCH with match_type 0 takes wildcards", () => {
		expect(
			calculate([
				["apple", "ac", '=MATCH("b*",A1:A5,0)', '=MATCH("a?c",B1:B3,0)', '=INDEX(A1:A5,MATCH("*err*",A1:A5,0))'],
				["Banana", "abc", '=MATCH("~*",A1:A5,0)', '=MATCH("x*",E:E,0)', '=MATCH("b*",{"a";"b";"b*";"c"},1)'],
				["cherry", "x", '=MATCH("a~?c",B1:B5,0)', '=MATCH("a?c",{"ac";"abc";"x"},0)', '=MATCH("B*",A1:A5,0)'],
				["*", "a?c", null, null, "xylophone"],
				["b*", null, null, null, null]
			])
		).toEqual({
			C1: 2,
			D1: 2,
			E1: "cherry",
			C2: 4,
			D2: 4,
			E2: 3,
			C3: 4,
			D3: 2,
			E3: 2
		})
	})

	it("RANK, RANK.EQ and RANK.AVG", () => {
		expect(
			calculate([
				[7, 3.5, 3.5, 1, 2],
				["=RANK.EQ(A1,A1:E1,1)", "=RANK.EQ(E1,A1:E1)", "=RANK(B1,A1:E1,1)", "=RANK.AVG(B1,A1:E1)", "=RANK(9,A1:E1)"]
			])
		).toEqual({
			A2: 5,
			B2: 4,
			C2: 3,
			D2: 2.5,
			E2: "!#N/A"
		})
	})

	it("CONCAT and the text pieces", () => {
		const text = "Little Red Riding Hood's red hood"

		expect(
			calculate([
				[`'${text}`, "a", 1, true],
				[
					'=CONCAT(B1:D1,"-",1/4)',
					'=TEXTBEFORE(A1,"Red")',
					'=TEXTBEFORE(A1,"red",2,1)',
					'=TEXTBEFORE(A1,"red",-2,1)',
					'=TEXTBEFORE(A1,"red",,1)'
				],
				[
					'=TEXTAFTER(A1,"Red")',
					'=TEXTAFTER(A1,"basket")',
					'=TEXTAFTER(A1,"red",-1)',
					'=TEXTAFTER(A1,"basket",,,,"none")',
					'=TEXTAFTER(A1,"hood",2,1,1)'
				],
				[
					'=INDEX(TEXTSPLIT("Dakota Lennon Sanchez"," "),1,2)',
					'=INDEX(TEXTSPLIT("a,b;c",",",";"),2,2)',
					'=INDEX(TEXTSPLIT("a,,b",",",,TRUE),1,2)'
				]
			])
		).toEqual({
			A2: "a1TRUE-0.25",
			B2: "Little ",
			C2: "Little Red Riding Hood's ",
			D2: "Little ",
			E2: "Little ",
			A3: " Riding Hood's red hood",
			B3: "!#N/A",
			C3: " hood",
			D3: "none",
			E3: "",
			A4: "Lennon",
			B4: "!#N/A",
			C4: "b"
		})
	})

	it("NUMBERVALUE, DOLLAR and FIXED", () => {
		expect(
			calculate([
				[
					'=NUMBERVALUE("2.500,27",",",".")',
					'=NUMBERVALUE("3.5%")',
					'=NUMBERVALUE(" 1 000 ")',
					'=NUMBERVALUE("1.2.3")',
					'=NUMBERVALUE("")'
				],
				["=DOLLAR(1234.567,2)", "=DOLLAR(1234.567,-2)", "=DOLLAR(-1234.567,-2)", "=DOLLAR(-0.123,4)", "=DOLLAR(99.888)"],
				["=FIXED(1234.567,1)", "=FIXED(1234.567,-1)", "=FIXED(-1234.567,-1,TRUE)", "=FIXED(44.332)", "=FIXED(0.5,0)"]
			])
		).toEqual({
			A1: 2500.27,
			B1: 0.035,
			C1: 1000,
			D1: "!#VALUE!",
			E1: 0,
			A2: "$1,234.57",
			B2: "$1,200",
			C2: "($1,200)",
			D2: "($0.1230)",
			E2: "$99.89",
			A3: "1,234.6",
			B3: "1,230",
			C3: "-1230",
			D3: "44.33",
			E3: "1"
		})
	})

	it("TYPE", () => {
		expect(
			calculate([["'Smith", "=TYPE(A1)", '=TYPE("MR. "&A1)', "=TYPE(2+A1)", "=TYPE({1,2;3,4})", "=TYPE(TRUE)", "=TYPE(Z9)"]])
		).toEqual({
			B1: 2,
			C1: 2,
			D1: 16,
			E1: 64,
			F1: 4,
			G1: 1
		})
	})

	it("FORECAST, TREND and FREQUENCY", () => {
		const ys = [133890, 135000, 135790, 137300, 138130, 139100, 139900, 141120, 141890, 143230, 144000, 145290]
		const out = calculate([
			[6, 7, 9, 15, 21],
			[20, 28, 31, 38, 40],
			ys,
			ys.map((_, index) => index + 1),
			[79, 85, 78, 85, 50, 81, 95, 88, 97],
			[70, 79, 89],
			[
				"=FORECAST(30,A1:E1,A2:E2)",
				"=FORECAST.LINEAR(30,A1:E1,A2:E2)",
				"=TREND(A3:L3,A4:L4)",
				"=INDEX(TREND(A3:L3,A4:L4,13),1,1)",
				"=INDEX(FREQUENCY(A5:I5,A6:C6),1)",
				"=INDEX(FREQUENCY(A5:I5,A6:C6),3)",
				"=INDEX(FREQUENCY(A5:I5,A6:C6),4)"
			]
		])
		expect(rounded(out, 6)).toEqual({
			A7: 10.607253,
			B7: 10.607253,
			C7: 133953.333333,
			D7: 146171.515152,
			E7: 1,
			F7: 4,
			G7: 2
		})
	})

	it("MODE, MODE.SNGL, MODE.MULT, KURT and AVERAGEIFS", () => {
		expect(
			rounded(
				calculate([
					[5.6, 4, 4, 3, 2, 4],
					[1, 2, 3, 4, 3, 2, 1, 2, 3, 5, 6, 1],
					[3, 4, 5, 2, 3, 4, 5, 6, 4, 7],
					[
						"=MODE(A1:F1)",
						"=MODE.SNGL(A1:F1)",
						"=INDEX(MODE.MULT(A2:L2),3)",
						"=KURT(A3:J3)",
						'=AVERAGEIFS(A2:L2,A2:L2,">2",A2:L2,"<5")',
						"=MODE(1,2)"
					]
				])
			)
		).toEqual({ A4: 4, B4: 4, C4: 3, D4: -0.151799637, E4: 3.25, F4: "!#N/A" })
	})

	it("KURT and the deviations of SUBTOTAL are 0 for one value over and over, whatever its rounding", () => {
		// "If there are fewer than four data points, or if the standard deviation of the sample equals zero, KURT returns
		// the #DIV/0! error value." Ten times 0.1 sums to less than 1.
		expect(
			calculate([
				Array.from({ length: 10 }, () => 0.1),
				["=KURT(A1:J1)", "=SUBTOTAL(7,A1:J1)", "=AGGREGATE(10,6,A1:J1)", "=KURT(5,5,5,5)"]
			])
		).toEqual({ A2: "!#DIV/0!", B2: 0, C2: 0, D2: "!#DIV/0!" })
	})

	it("TAKE, DROP, CHOOSECOLS and CHOOSEROWS", () => {
		expect(
			calculate([
				[1, 2, 3],
				[4, 5, 6],
				[7, 8, 9],
				[
					"=SUM(TAKE(A1:C3,2))",
					"=SUM(TAKE(A1:C3,-1,-2))",
					"=SUM(DROP(A1:C3,1,1))",
					"=SUM(CHOOSECOLS(A1:C3,1,-1))",
					"=SUM(CHOOSEROWS(A1:C3,2))",
					"=TAKE(A1:C3,0)",
					"=CHOOSECOLS(A1:C3,4)"
				]
			])
		).toEqual({ A4: 21, B4: 17, C4: 28, D4: 30, E4: 15, F4: "!#CALC!", G4: "!#VALUE!" })
	})

	it("takes every row or column for a count left empty", () => {
		// "TAKE function": =TAKE(A2:C4,,2) returns the first two columns; #CALC! where rows or columns is 0.
		expect(
			onBlock([
				"SUM(TAKE(A1:C3,,1))",
				"SUM(TAKE(A1:C3,,-1))",
				"SUM(TAKE(A1:C3,2,))",
				"COLUMNS(TAKE(A1:C3,,2))",
				"SUM(TAKE(A1:C3,))",
				"SUM(TAKE(A1:C3,,))",
				"TAKE(A1:C3,,0)",
				"TAKE(A1:C3,D9)",
				"SUM(DROP(A1:C3,,1))",
				"SUM(DROP(A1:C3,))",
				"SUM(DROP(A1:C3,,))"
			])
		).toEqual([12, 18, 21, 2, 45, 45, "!#CALC!", "!#CALC!", 33, 45, 45])
	})

	it("reads every position of an array given to CHOOSECOLS and CHOOSEROWS", () => {
		// "CHOOSEROWS function": =CHOOSEROWS(A2:B7,{1,3},5,1) gives the rows =CHOOSEROWS(A2:B7,1,3,5,1) does.
		expect(
			onBlock([
				"CONCAT(CHOOSECOLS(A1:C3,{3,1}))",
				"CONCAT(CHOOSECOLS(A1:C3,{1;3}))",
				"CONCAT(CHOOSECOLS(A1:C3,{1,-1},2,1))",
				"CONCAT(CHOOSEROWS(A1:C3,SEQUENCE(2)))",
				"CONCAT(CHOOSEROWS(SORT(A1:C3,2,-1),SEQUENCE(2)))",
				"CONCAT(CHOOSEROWS(A1:C3,A1:C1))",
				"CONCAT(CHOOSEROWS(A1:C3,{2,1;3,3}))",
				'CONCAT(CHOOSEROWS(A1:C3,"2",TRUE))',
				"CHOOSECOLS(A1:C3,{1,4})",
				"CHOOSECOLS(A1:C3,{1,0})",
				"CHOOSEROWS(A1:C3,{1,#N/A})",
				'CHOOSEROWS(A1:C3,{1,"x"})',
				"CHOOSEROWS(A1:C3,1,)",
				"CHOOSEROWS(A1:C3,1/0)"
			])
		).toEqual([
			"316497",
			"134679",
			"132146547987",
			"123456",
			"789456",
			"123456789",
			"456123789789",
			"456123",
			"!#VALUE!",
			"!#VALUE!",
			"!#N/A",
			"!#VALUE!",
			"!#VALUE!",
			"!#DIV/0!"
		])
	})

	it("refuses to repeat rows past what an array may hold", () => {
		const start = performance.now()

		// No result of its own: the formula keeps the file's.
		expect(onBlock(["ROWS(CHOOSEROWS(A1:C3,SEQUENCE(60000,1,1,0)))", "ROWS(CHOOSEROWS(A1:C3,SEQUENCE(70000,1,1,0)))"])).toEqual([
			60_000,
			"!#ERROR!"
		])
		expect(performance.now() - start).toBeLessThan(budget(1_000))
	})

	it("truncates the counts and positions of TAKE, DROP, CHOOSECOLS and CHOOSEROWS", () => {
		// The pages are silent: truncated as the counts of EXPAND and WRAPROWS are.
		expect(
			onBlock([
				"SUM(TAKE(A1:C3,2.7))",
				"SUM(TAKE(A1:C3,-2.7))",
				"SUM(TAKE(A1:C3,ROWS(A1:C3)/2,2.9))",
				"SUM(TAKE(A1:C3,,1.5))",
				"TAKE(A1:C3,0.5)",
				"SUM(DROP(A1:C3,1.5))",
				"SUM(DROP(A1:C3,0.5,-1.9))",
				"SUM(CHOOSEROWS(A1:C3,1.9,-1.9))",
				"SUM(CHOOSECOLS(A1:C3,{1.9,2.9}))",
				"CHOOSECOLS(A1:C3,0.9)"
			])
		).toEqual([21, 39, 3, 12, "!#CALC!", 39, 27, 30, 27, "!#VALUE!"])
	})
})

describe("formula text as the engine is given it", () => {
	it("passes every criteria argument through the criterion reader, and nothing else", () => {
		expect(engineFormula('COUNTIFS(A:A,B1,C:C,"x")+SUMIF(A1:A3,{1,2},B1:B3)+SUMIFS(D:D,A:A,(B1),C:C,)')).toBe(
			'COUNTIFS(A:A,FILEN.CRITERION(B1),C:C,FILEN.CRITERION("x"))+SUMIF(A1:A3,FILEN.CRITERION({1,2}),B1:B3)+' +
				"SUMIFS(D:D,A:A,FILEN.CRITERION((B1)),C:C,FILEN.CRITERION())"
		)
		expect(engineFormula("COUNT(A1,B1)+_xlfn.MAXIFS(A:A,B:B,C1)")).toBe("COUNT(A1,B1)+MAXIFS(A:A,B:B,FILEN.CRITERION(C1))")
	})

	it("resizes SUMIF's sum_range only where both are plain references", () => {
		expect(engineCellFormula("SUMIF($A$1:$A$10,C1,B5)")).toBe("=SUMIF($A$1:$A$10,FILEN.CRITERION(C1),B5:B14)")
		expect(engineCellFormula("SUMIF(A1:B2,C1,Sheet2!D4:D9)")).toBe("=SUMIF(A1:B2,FILEN.CRITERION(C1),'Sheet2'!D4:E5)")
		expect(engineCellFormula("SUMIF(A:A,C1,B:B)")).toBe("=SUMIF(A:A,FILEN.CRITERION(C1),B:B)")
		expect(engineCellFormula("SUMIF(A1:A3,C1,OFFSET(B1,0,0))")).toBe("=SUMIF(A1:A3,FILEN.CRITERION(C1),OFFSET(B1,0,0))")
	})

	it("intersects a formula that is one range alone", () => {
		expect(engineCellFormula("'PF calculator'!B4:P4")).toBe("=FILEN.INTERSECT('PF calculator'!B4:P4)")
		expect(engineCellFormula("A:A")).toBe("=FILEN.INTERSECT(A:A)")
		expect(engineCellFormula("A1")).toBe("=A1")
		expect(engineCellFormula("A1:A2+1")).toBe("=A1:A2+1")
	})

	it("spells no name over a column of a range", () => {
		expect(engineFormula("SUM(AA:AA)+AA", new Map([["AA", "'Data'!$B$4"]]))).toBe("SUM(AA:AA)+'Data'!$B$4")
	})

	it("knows a reference into another workbook in a quoted sheet name", () => {
		expect(holdsBracket("'[2]1.2 BUDGET'!N43")).toBe(true)
		expect(holdsBracket("'[x'&A1")).toBe(false)
		expect(holdsBracket('"[2]"&A1')).toBe(false)
	})

	it("spells a name of one cell as that cell, a one-cell range included", () => {
		expect(absoluteCell("'Incoming Hazmat'!$J$7:$J$7")).toBe("'Incoming Hazmat'!$J$7")
		expect(absoluteCell("Data!$A$1")).toBe("'Data'!$A$1")
		expect(absoluteCell("Data!$A$1:$A$2")).toBeNull()
		expect(absoluteCell("Data!$A$1:A1")).toBeNull()
	})
})

describe("SUBTOTAL and AGGREGATE over hidden rows", () => {
	// Rows 2 and 3 hidden by a filter, row 4 by hand.
	const states = [0, 2, 2, 1, 0]
	const rows: EngineSheet["rows"] = [
		[1, "=SUBTOTAL(9,A1:A5)", "=SUBTOTAL(109,A1:A5)", "=AGGREGATE(9,5,A1:A5)", "=AGGREGATE(9,4,A1:A5)", "=SUM(A1:A5)"],
		[2],
		[4],
		[8],
		[16]
	]

	it("leaves filtered rows out of every SUBTOTAL, hidden ones out of 101-111 and AGGREGATE's options 1, 3, 5 and 7", () => {
		const hidden = new Set<number>()
		const engine = new FormulaEngine(
			[{ name: "S", rows: rows.map(row => [...row]), formulas: [] }],
			[],
			false,
			undefined,
			(_sheet, row) => (hidden.has(row) ? (states[row] ?? 0) : 0)
		)

		try {
			expect([1, 2, 3, 4, 5].map(col => engine.result(0, 0, col).value)).toEqual([31, 31, 31, 31, 31])

			for (const row of [1, 2, 3]) hidden.add(row)

			// Nothing read the rows' state yet: the totals are calculated again only when told.
			const changed = engine.rowsChanged()

			// Every total is reported (the unchanged one too: over-reporting costs only work).
			expect(changed.map(cell => `${String(cell.col)}=${String(cell.value)}`).sort()).toEqual(["1=25", "2=17", "3=17", "4=31"])
			expect([1, 2, 3, 4, 5].map(col => engine.result(0, 0, col).value)).toEqual([25, 17, 17, 31, 31])
		} finally {
			engine.destroy()
		}
	})

	it("leaves hidden rows out from the build on, by the sheet's own index whatever the engine numbers it", () => {
		// A sheet named like a number comes first among a record's keys, before sheets listed ahead of it.
		const seen: number[] = []
		const engine = new FormulaEngine(
			[
				{ name: "Totals", rows: [["=SUBTOTAL(109,'2'!A1:A3)", "=SUBTOTAL(9,'2'!A1:A3)"]], formulas: [] },
				{ name: "2", rows: [[1], [2], [4]], formulas: [] }
			],
			[],
			false,
			undefined,
			(sheet, row) => {
				seen.push(sheet)

				return sheet === 1 && row === 1 ? 1 : sheet === 1 && row === 2 ? 2 : 0
			}
		)

		try {
			expect([engine.result(0, 0, 0).value, engine.result(0, 0, 1).value]).toEqual([1, 3])
			expect(new Set(seen)).toEqual(new Set([1]))
		} finally {
			engine.destroy()
		}
	})

	it("follows its totals through inserted and deleted rows", () => {
		const hidden = new Set<number>()
		const engine = new FormulaEngine(
			[{ name: "S", rows: [[1], [2], ["=SUBTOTAL(109,A1:A2)"]], formulas: [] }],
			[],
			false,
			undefined,
			(_sheet, row) => (hidden.has(row) ? 1 : 0)
		)

		try {
			engine.insert(0, "rows", 0, 2)
			hidden.add(2)
			engine.rowsChanged()
			expect(engine.result(0, 4, 0).value).toBe(2)
			engine.remove(0, "rows", 0, 1)
			hidden.clear()
			hidden.add(0)
			engine.rowsChanged()
			expect(engine.result(0, 3, 0).value).toBe(3)
		} finally {
			engine.destroy()
		}
	})
})

// Each formula alone in column A, its value by formula.
function column(formulas: readonly string[]): Record<string, unknown> {
	const values = rounded(calculate(formulas.map(formula => [`=${formula}`])))

	return Object.fromEntries(formulas.map((formula, row) => [formula, values[`A${String(row + 1)}`]]))
}

// Each case's expected value beside its formula.
function expectColumn(cases: Readonly<Record<string, unknown>>): void {
	expect(column(Object.keys(cases))).toEqual(cases)
}

describe("rounding and remainders as Excel calculates them", () => {
	it("rounds INT down and gives MOD the divisor's sign", () => {
		// "INT function", "MOD function"; ECMA-376 Part 1 §18.17.7.169, §18.17.7.218.
		expectColumn({
			"INT(8.9)": 8,
			"INT(-8.9)": -9,
			"INT(-2.7)": -3,
			"INT(-0.5)": -1,
			"MOD(3,2)": 1,
			"MOD(-3,2)": 1,
			"MOD(3,-2)": -1,
			"MOD(-3,-2)": -1,
			"MOD(-1.5,1)": 0.5,
			"MOD(6,-3)": 0,
			"MOD(6.3,2.1)": 0,
			"MOD(-6.3,2.1)": 0,
			"MOD(0.7,0.1)": 0,
			"MOD(5.1,1)": 0.1,
			"MOD(3,0)": "!#DIV/0!"
		})
	})

	it("rounds the decimal number Excel holds, with num_digits truncated", () => {
		// The pages' examples ("ROUND function", "ROUNDUP function", "ROUNDDOWN function", "TRUNC function"), and values
		// whose binary form is just below the decimal one.
		expectColumn({
			"ROUND(2.15,1)": 2.2,
			"ROUND(2.149,1)": 2.1,
			"ROUND(-1.475,2)": -1.48,
			"ROUND(21.5,-1)": 20,
			"ROUND(626.3,-3)": 1000,
			"ROUND(1.98,-1)": 0,
			"ROUND(-50.55,-2)": -100,
			"ROUND(1.005,2)": 1.01,
			"ROUND(2.675,2)": 2.68,
			"ROUND(1.234,1.9)": 1.2,
			"ROUNDUP(3.2,0)": 4,
			"ROUNDUP(76.9,0)": 77,
			"ROUNDUP(3.14159,3)": 3.142,
			"ROUNDUP(-3.14159,1)": -3.2,
			"ROUNDUP(31415.92654,-2)": 31500,
			"ROUNDUP(0.1+0.2,1)": 0.3,
			"ROUNDDOWN(3.14159,3)": 3.141,
			"ROUNDDOWN(-3.14159,1)": -3.1,
			"ROUNDDOWN(31415.92654,-2)": 31400,
			"ROUNDDOWN(0.29,2)": 0.29,
			"ROUNDDOWN(-0.29,2)": -0.29,
			"ROUNDDOWN(8.94-8,2)": 0.94,
			"TRUNC(8.9)": 8,
			"TRUNC(-8.9)": -8,
			"TRUNC(PI(),3)": 3.141,
			"TRUNC(4.35,2)": 4.35
		})
	})

	it("rounds EVEN and ODD away from zero, and truncates for ISEVEN and ISODD", () => {
		// "EVEN function", "ODD function"; ECMA-376 Part 1 §18.17.7.177 and §18.17.7.183 (ISODD(-15) is TRUE).
		expectColumn({
			"EVEN(1.5)": 2,
			"EVEN(3)": 4,
			"EVEN(-1)": -2,
			"EVEN(0)": 0,
			"ODD(1.5)": 3,
			"ODD(2)": 3,
			"ODD(-1)": -1,
			"ODD(-2)": -3,
			"ODD(0)": 1,
			"ISEVEN(12.456)": true,
			"ISEVEN(-15)": false,
			"ISODD(12.456)": false,
			"ISODD(-15)": true,
			"ISODD(-1.5)": true
		})
	})

	it("keeps a number that is already a multiple of the significance", () => {
		// "CEILING function": CEILING(1.5,0.1) is 1.5, a multiple kept as it is; the binary quotients of these are a step
		// off the whole number. LibreOffice 7.5 gives each as it is.
		expectColumn({
			"CEILING(0.07,0.01)": 0.07,
			"CEILING(2.1,0.3)": 2.1,
			"CEILING(-0.3,0.1)": -0.3,
			"CEILING.MATH(2.7,0.3)": 2.7,
			"CEILING.MATH(0.07,0.01)": 0.07,
			"FLOOR(0.3,0.1)": 0.3,
			"FLOOR.MATH(0.3,0.1)": 0.3,
			"FLOOR.MATH(0.6,0.2)": 0.6,
			"CEILING.PRECISE(0.07,0.01)": 0.07,
			"ISO.CEILING(0.07,0.01)": 0.07,
			"FLOOR.PRECISE(0.3,0.1)": 0.3,
			"FLOOR.PRECISE(2014.6,0.2)": 2014.6,
			"MROUND(0.3,0.1)": 0.3
		})
	})

	it("rounds to multiples as CEILING, FLOOR and their variants do", () => {
		// The pages' examples; CEILING's significance of 0 as LibreOffice gives it; MROUND's page shows it on the binary
		// value (6.05 is just below 6.05).
		expectColumn({
			"CEILING(2.5,1)": 3,
			"CEILING(-2.5,-2)": -4,
			"CEILING(-2.5,2)": -2,
			"CEILING(1.5,0.1)": 1.5,
			"CEILING(0.234,0.01)": 0.24,
			"CEILING(2.5,-2)": "!#NUM!",
			"CEILING(2.5,0)": 0,
			"FLOOR(3.7,2)": 2,
			"FLOOR(-2.5,-2)": -2,
			"FLOOR(2.5,-2)": "!#NUM!",
			"FLOOR(1.58,0.1)": 1.5,
			"FLOOR(0.234,0.01)": 0.23,
			"FLOOR(2.5,0)": "!#DIV/0!",
			"CEILING.MATH(24.3,5)": 25,
			"CEILING.MATH(6.7)": 7,
			"CEILING.MATH(-8.1,2)": -8,
			"CEILING.MATH(-5.5,2,-1)": -6,
			"FLOOR.MATH(24.3,5)": 20,
			"FLOOR.MATH(6.7)": 6,
			"FLOOR.MATH(-8.1,2)": -10,
			"FLOOR.MATH(-5.5,2,-1)": -4,
			"CEILING.PRECISE(4.3)": 5,
			"CEILING.PRECISE(-4.3)": -4,
			"CEILING.PRECISE(4.3,-2)": 6,
			"ISO.CEILING(-4.3,2)": -4,
			"FLOOR.PRECISE(-3.2,-1)": -4,
			"FLOOR.PRECISE(3.2,-1)": 3,
			"MROUND(10,3)": 9,
			"MROUND(-10,-3)": -9,
			"MROUND(1.3,0.2)": 1.4,
			"MROUND(5,-2)": "!#NUM!",
			"MROUND(6.05,0.1)": 6
		})
	})
})

describe("date differences as Excel calculates them", () => {
	it("counts DATEDIF in every unit, in either case", () => {
		// "DATEDIF function" and ECMA-376 Part 1 §18.17.7.75; "MD" and "YD" where the page is silent as LibreOffice
		// counts them, "MD" negative as the page's known issue says it can be.
		expectColumn({
			'DATEDIF(DATE(2001,1,1),DATE(2003,1,1),"Y")': 2,
			'DATEDIF(DATE(2001,6,1),DATE(2002,8,15),"D")': 440,
			'DATEDIF(DATE(2001,6,1),DATE(2002,8,15),"YD")': 75,
			'DATEDIF(DATE(2020,1,1),DATE(2021,3,1),"m")': 14,
			'DATEDIF(DATE(2001,6,1),DATE(2002,8,15),"md")': 14,
			'DATEDIF(DATE(2001,6,1),DATE(2002,8,15),"ym")': 2,
			'DATEDIF(DATE(2015,1,31),DATE(2015,3,1),"MD")': -2,
			'DATEDIF(DATE(2001,8,15),DATE(2002,6,1),"YD")': 290,
			'DATEDIF(DATE(2000,2,29),DATE(2001,2,28),"YD")': 365,
			'DATEDIF(DATE(2000,2,29),DATE(2004,2,28),"Y")': 3,
			'DATEDIF(DATE(2000,2,29),DATE(2001,2,28),"M")': 11,
			'DATEDIF(DATE(2001,6,1)+0.9,DATE(2001,6,2)+0.1,"D")': 1,
			'DATEDIF(1,61,"m")': 2,
			'DATEDIF(DATE(2001,6,2),DATE(2001,6,1),"D")': "!#NUM!",
			'DATEDIF(DATE(2001,6,1),DATE(2002,8,15),"X")': "!#NUM!"
		})
	})

	it("moves a start on February's last day to the 30th in DAYS360's U.S. method", () => {
		// "DAYS360 function": the start date on its month's last day becomes the 30th; then an end on the 31st after a
		// start on the 30th becomes the 30th too.
		expectColumn({
			"DAYS360(DATE(2011,1,30),DATE(2011,12,31))": 330,
			"DAYS360(DATE(2011,1,1),DATE(2011,1,30))": 29,
			"DAYS360(DATE(2011,1,1),DATE(2011,12,31),TRUE)": 359,
			"DAYS360(DATE(2011,2,28),DATE(2011,3,31))": 30,
			"DAYS360(DATE(2011,2,28),DATE(2011,3,31),TRUE)": 32,
			"DAYS360(DATE(2011,1,29),DATE(2011,3,31))": 62,
			"DAYS360(DATE(2011,3,31),DATE(2011,2,28))": -32,
			"DAYS360(DATE(2011,2,28),DATE(2011,2,28))": 0
		})
	})
})

describe("arguments Excel truncates", () => {
	it("truncates positions, counts, offsets and flags rather than refusing them", () => {
		// Each page's "truncated" remark (CHOOSE, EDATE, EOMONTH, YEARFRAC, the base conversions' places, BASE), ECMA-376
		// Part 1 §18.17.7.344 for WEEKDAY, and LibreOffice for the text positions, DB and the cumulative payments where
		// the pages are silent.
		expectColumn({
			'MID("Fluid Flow",1.9,5.9)': "Fluid",
			'REPLACE("abcdefghijk",6.9,5.9,"*")': "abcde*k",
			'FIND("M","Miriam McGovern",3.9)': 8,
			'SEARCH("e","Statements",6.9)': 7,
			'SUBSTITUTE("Quarter 1, 2011","1","2",3.9)': "Quarter 1, 2012",
			'FIND("a","abc",0.5)': "!#VALUE!",
			"CHOOSE(2.9,1,2,3)": 2,
			"EDATE(DATE(2011,1,15),1.9)": 40589,
			"EDATE(DATE(2011,1,15),-1.9)": 40527,
			"EOMONTH(DATE(2011,1,1),1.9)": 40602,
			"EOMONTH(DATE(2011,1,1),-1.9)": 40543,
			"WEEKDAY(DATE(2008,2,14),2.9)": 4,
			"WEEKNUM(DATE(2012,3,9),2.9)": 11,
			"YEARFRAC(DATE(2012,1,1),DATE(2012,7,30),3.9)": 0.578082192,
			"DEC2BIN(9.9)": "1001",
			"DEC2BIN(-9.9)": "1111110111",
			"DEC2HEX(100.7,4)": "0064",
			"DEC2OCT(58.9,3.9)": "072",
			'HEX2BIN("F",8.9)': "00001111",
			'BIN2HEX("11111011",4.9)': "00FB",
			"BASE(15.9,2,10.9)": "0000001111",
			'DECIMAL("FF",16.9)': 255,
			"DB(1000000,100000,6,1.9,7.9)": 186083.333333333,
			"DB(1000000,100000,6.5,1,7)": 173833.333333333,
			"CUMIPMT(0.0075,360,125000,13.9,24.9,0)": -11135.232130751,
			"CUMPRINC(0.0075,360,125000,13.9,24.9,0)": -934.107123421,
			// "BITRSHIFT function": shift_amount "must be an integer", and one outside the constraints is #NUM!.
			"BITRSHIFT(13,2.9)": "!#NUM!",
			"TDIST(1.959999998,60.9,2.9)": 0.05464493
		})
	})

	it("truncates the index of VLOOKUP and HLOOKUP", () => {
		// The pages are silent; LibreOffice truncates it.
		expect(
			onBlock([
				"VLOOKUP(4,A1:C3,2.7,FALSE)",
				"VLOOKUP(4,A1:C3,(0.1+0.2)*10,FALSE)",
				"VLOOKUP(4,A1:C3,3.5,FALSE)",
				"VLOOKUP(5,A1:C3,2.7)",
				"HLOOKUP(2,A1:C3,2.7,FALSE)",
				"VLOOKUP(2,{1,3;2,4},2.5,FALSE)",
				"HLOOKUP(2,{1,2;3,4},2.5,FALSE)",
				"VLOOKUP(4,A1:C3,0.5,FALSE)",
				"VLOOKUP(4,A1:C3,4,FALSE)"
			])
		).toEqual([5, 6, 6, 5, 5, 4, 4, "!#VALUE!", "!#REF!"])
	})

	it("gives CHOOSE #VALUE! for an index out of its list, and passes on any other error", () => {
		// "CHOOSE function": "If index_num is less than 1 or greater than the number of the last value in the list, CHOOSE
		// returns the #VALUE! error value."
		expectColumn({
			"CHOOSE(0,1,2)": "!#VALUE!",
			"CHOOSE(-1,1,2)": "!#VALUE!",
			"CHOOSE(0.5,1,2)": "!#VALUE!",
			"CHOOSE(3,1,2)": "!#VALUE!",
			"CHOOSE(Z99,1,2)": "!#VALUE!",
			"CHOOSE(2.9,1,2)": 2,
			"ERROR.TYPE(CHOOSE(3,1,2))": 3,
			"CHOOSE(1,SQRT(-1))": "!#NUM!",
			"CHOOSE(2,1,SQRT(-1))": "!#NUM!",
			"CHOOSE(1,1,SQRT(-1))": 1,
			"CHOOSE(SQRT(-1),1)": "!#NUM!",
			"SUM(CHOOSE(3,A1:A2,B1:B2))": "!#VALUE!",
			"INDEX(TAKE(CHOOSE({0,3,1,2},5,SQRT(-1)),1),1,1)": "!#VALUE!",
			"INDEX(TAKE(CHOOSE({0,3,1,2},5,SQRT(-1)),1),1,2)": "!#VALUE!",
			"INDEX(TAKE(CHOOSE({0,3,1,2},5,SQRT(-1)),1),1,3)": 5,
			"INDEX(TAKE(CHOOSE({0,3,1,2},5,SQRT(-1)),1),1,4)": "!#NUM!"
		})
	})

	it("gives #N/A where an array CHOOSE was given does not reach", () => {
		expect(
			onBlock([
				"INDEX(TAKE(CHOOSE({1,2},A1:A3,B1:B2),3),3,2)",
				"SUMPRODUCT(IFNA(CHOOSE({1,2},A1:A3,B1:B2),0))",
				"VLOOKUP(9,CHOOSE({1,2},C1:C3,B1:B2),2,FALSE)",
				'IFNA(VLOOKUP(9,CHOOSE({1,2},C1:C3,B1:B2),2,FALSE),"none")',
				"VLOOKUP(6,CHOOSE({1,2},C1:C3,B1:B2),2,FALSE)",
				"INDEX(TAKE(CHOOSE({1;2},A1:A3),3),3,1)",
				// Empty cells the array does reach are blank.
				"VLOOKUP(9,CHOOSE({1,2},C:C,E:E),2,FALSE)",
				"INDEX(TAKE(CHOOSE({1,2},A1:A3,E1:E3),3),3,2)"
			])
		).toEqual(["!#N/A", 19, "!#N/A", "none", 5, "!#N/A", 0, 0])
	})

	it("reads the empty rest of a whole column CHOOSE was given as blank", () => {
		// T has keys in B1:B5 and numbers in A1:A3 and C1:C3, U two numbers in A1:A2, each column empty below them.
		const T: EngineSheet["rows"] = ["k1", "k2", "k3", "k4", "k5"].map((key, row) =>
			row < 3 ? [row + 1, key, (row + 1) * 10] : [null, key]
		)
		const U: EngineSheet["rows"] = [[7], [8]]
		const shown = (formula: string | null): unknown => {
			const engine = new FormulaEngine(
				[
					{ name: "S", rows: [[formula]], formulas: [] },
					{ name: "T", rows: T, formulas: [] },
					{ name: "U", rows: U, formulas: [] }
				],
				[{ name: "Rates", expression: "{1;2;3}" }]
			)

			try {
				return shownResult(engine.result(0, 0, 0))
			} finally {
				engine.destroy()
			}
		}

		for (const [text, value] of [
			['VLOOKUP("k4",CHOOSE({1,2},T!$B$1:$B$9,T!A:A),2,FALSE)', 0],
			['IFNA(VLOOKUP("k5",CHOOSE({1,2},T!B1:B9,T!A:A),2,FALSE),"none")', 0],
			['SUMPRODUCT(CHOOSE({1,2},INDIRECT("T!C:C"),INDIRECT("U!A:A")))', 75]
		] as const) {
			expect.soft(shown(engineCellFormula(text)), text).toBe(value)
			expect.soft(shown(engineArrayFormula(text)), text).toBe(value)
		}

		for (const [text, value] of [
			["SUM(CHOOSE({1,2},T!A:A,T!C1:C1048576))", 66],
			["SUM(CHOOSE({1,2},T!C1:C1048576,U!A:A*2))", 90],
			["INDEX(CHOOSE({1;2},T!A1:J1,U!1:1),2,9)", 0],
			// Computed from a whole column, its rest is what an empty cell gives.
			["INDEX(CHOOSE({1,2},T!C1:C9,U!A:A+1),9,2)", 1],
			['INDEX(CHOOSE({1,2},T!C1:C9,U!A:A&"x"),9,2)', "x"],
			['INDEX(CHOOSE({1;2},T!A1:J1,U!1:1&"x"),2,9)', "x"],
			['INDEX(CHOOSE({1,2,2},T!A1:C9,U!A:B&"x"),9,2)', "x"],
			['INDEX(CHOOSE({1,2,2},T!A1:C9,U!A:B&"x"),9,3)', "!#N/A"],
			// Where that cannot be told, no result of its own: the formula keeps the file's.
			["INDEX(CHOOSE({1,2},T!C1:C9,ROW(U!A:A)),9,2)", "!#ERROR!"],
			// So is what is looked up for an empty cell. Not told: what each is counted as, or what a name's array was computed from.
			['VLOOKUP("k4",CHOOSE({1,2},T!B1:B9,COUNTIF(U!A:A,U!A:A)),2,FALSE)', "!#ERROR!"],
			['VLOOKUP("k4",CHOOSE({1,2},T!B1:B9,IFERROR(VLOOKUP(U!A:A,T!A1:C5,3,FALSE),"")),2,FALSE)', ""],
			['IFNA(VLOOKUP("k4",CHOOSE({1,2},T!B1:B9,ISNUMBER(MATCH(U!A:A,T!A1:A5,0))),2,FALSE),"none")', false],
			['_xlfn.LET(_xlpm.d,U!A:A*2,IFNA(VLOOKUP("k4",CHOOSE({1,2},T!B1:B9,_xlpm.d),2,FALSE),"none"))', "!#ERROR!"],
			['IFERROR(VLOOKUP("k4",CHOOSE({1,2},T!B1:B9,DATE(U!A:A,1,1)),2,FALSE),"none")', "!#ERROR!"],
			["SUM(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)))", "!#ERROR!"],
			// Nor for a function that reads an error as a value: as one of an array's, or leaving it out or counting it.
			['INDEX(IFERROR(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)),"n"),9,2)', "!#ERROR!"],
			["SUM(IFERROR(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)),0))", "!#ERROR!"],
			["SUM(--ISERROR(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1))))", "!#ERROR!"],
			["SUM(--ISNUMBER(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1))))", "!#ERROR!"],
			["COUNT(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)))", "!#ERROR!"],
			["COUNTA((CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1))))", "!#ERROR!"],
			["AGGREGATE(9,6,CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)))", "!#ERROR!"],
			["AGGREGATE(2,4,CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)))", "!#ERROR!"],
			["COUNT(INDEX(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)),0,1))", 3],
			['INDEX(IFERROR(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)),"n"),2,2)', 2923],
			['SUM(IFERROR(VLOOKUP({"k1";"k2"},CHOOSE({1,2},T!B1:B9,DATE(U!A:A,1,1)),2,FALSE),0))', 5481],
			// Nor for a lookup that finds nothing where it searched there.
			['IFNA(MATCH(5,INDEX(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)),0,2),0),"none")', "!#ERROR!"],
			['IFNA(VLOOKUP(5,CHOOSE({2,1},T!C1:C9,DATE(U!A:A,1,1)),2,FALSE),"none")', "!#ERROR!"],
			['_xlfn.XLOOKUP(5,INDEX(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)),0,2),T!B1:B9,"none")', "!#ERROR!"],
			['IFNA(VLOOKUP("k9",CHOOSE({1,2},T!B1:B9,DATE(U!A:A,1,1)),2,FALSE),"none")', "none"],
			["MATCH(2923,INDEX(CHOOSE({1,2},T!C1:C9,DATE(U!A:A,1,1)),0,2),0)", 2],
			// One that reads what is there is calculated.
			['VLOOKUP("k2",CHOOSE({1,2},T!B1:B9,DATE(U!A:A,1,1)),2,FALSE)', 2923],
			['VLOOKUP("k2",CHOOSE({1,2},T!B1:B9,COUNTIF(U!A:A,U!A:A)),2,FALSE)', 1],
			['_xlfn.LET(_xlpm.d,U!A:A*2,VLOOKUP("k2",CHOOSE({1,2},T!B1:B9,_xlpm.d),2,FALSE))', 16],
			// An array a name holds is one that ends where no whole column is among what it was computed from line by line.
			["_xlfn.LET(_xlpm.k,T!A1:A3&T!B1:B3,COUNT(CHOOSE({1,2},_xlpm.k,T!A1:A5)))", 3],
			['_xlfn.LET(_xlpm.k,T!A1:A3&T!B1:B3,IFERROR(VLOOKUP("qq",CHOOSE({1,2},_xlpm.k,T!A1:A5),2,0),"none"))', "none"],
			['_xlfn.LET(_xlpm.d,_xlfn._xlws.FILTER(T!C1:C5,T!C1:C5>10),INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.d),"-"),5,2))', "-"],
			['_xlfn.LET(_xlpm.d,_xlfn._xlws.FILTER(T!C:C,T!C:C>10),INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.d),"-"),5,2))', "-"],
			['_xlfn.LET(_xlpm.s,SUM(U!A:A*1),_xlpm.d,U!A1:A2*_xlpm.s,INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.d),"-"),5,2))', "-"],
			['_xlfn.LET(_xlpm.d,U!A:A*2,_xlpm.e,U!A1:A2*SUM(_xlpm.d),INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.e),"-"),5,2))', "-"],
			['_xlfn.LET(_xlpm.d,U!A:A*2,_xlpm.e,_xlpm.d,INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.e),"-"),5,2))', "!#ERROR!"],
			['_xlfn.LET(_xlpm.d,U!A:A*2,_xlpm.e,_xlpm.d+1,INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.e),"-"),5,2))', "!#ERROR!"],
			['_xlfn.LET(_xlpm.d,U!A:A*2,INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.d&U!A:A),"-"),5,2))', "!#ERROR!"],
			[
				'_xlfn.LET(_xlpm.f,_xlfn.LAMBDA(_xlpm.x,U!A:A*_xlpm.x),_xlpm.d,_xlpm.f(2),INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.d),"-"),5,2))',
				"!#ERROR!"
			],
			['_xlfn.LAMBDA(_xlpm.k,INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.k),"-"),5,2))(U!A1:A2*2)', "-"],
			['_xlfn.LAMBDA(_xlpm.k,INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.k),"-"),5,2))(U!A:A*2)', "!#ERROR!"],
			['INDEX(_xlfn.BYCOL(U!A1:A2*2,_xlfn.LAMBDA(_xlpm.k,INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.k),"-"),5,2))),1)', "-"],
			[
				'_xlfn.LET(_xlpm.d,U!A:A*2,INDEX(_xlfn.BYCOL(_xlpm.d,_xlfn.LAMBDA(_xlpm.k,INDEX(IFERROR(CHOOSE({1,2},T!B1:B5,_xlpm.k),"-"),5,2))),1))',
				"!#ERROR!"
			],
			// Nor told past a column INDEX takes of such an array, or in a LAMBDA called where it is written.
			['_xlfn.LET(_xlpm.d,INDEX(U!A:B*2,0,1),IFNA(VLOOKUP("k5",CHOOSE({1,2},T!B1:B5,_xlpm.d),2,0),"none"))', "!#ERROR!"],
			[
				'_xlfn.LET(_xlpm.d,_xlfn.LAMBDA(_xlpm.x,U!A:A*_xlpm.x)(2),IFNA(VLOOKUP("k5",CHOOSE({1,2},T!B1:B5,_xlpm.d),2,0),"none"))',
				"!#ERROR!"
			],
			[
				'_xlfn.LET(_xlpm.d,_xlfn.LAMBDA(_xlpm.x,U!A1:A2*_xlpm.x)(2),IFNA(VLOOKUP("k5",CHOOSE({1,2},T!B1:B5,_xlpm.d),2,0),"none"))',
				"none"
			],
			['_xlfn.LET(_xlpm.d,SUM(INDEX(U!A:B*2,0,1))*U!A1:A2,IFNA(VLOOKUP("k5",CHOOSE({1,2},T!B1:B5,_xlpm.d),2,0),"none"))', "none"],
			// A defined name's array ends where what it is defined by does.
			["SUM(IFERROR(CHOOSE({1,2},Rates,T!A1:A5),0))", 12],
			["COUNT(CHOOSE({1,2},Rates,T!A1:A5))", 6],
			['IFERROR(VLOOKUP("zz",CHOOSE({1,2},Rates,T!B1:B5),2,FALSE),"none")', "none"],
			[
				'_xlfn.REDUCE(U!A:A*2,{1},_xlfn.LAMBDA(_xlpm.rates,_xlpm.k,IFNA(VLOOKUP("k5",CHOOSE({1,2},T!B1:B5,_xlpm.rates),2,0),"none")))',
				"!#ERROR!"
			],
			// The index of an empty cell is 0. Past the columns given, and past a block that ends, there is nothing.
			["INDEX(CHOOSE(U!A:A,T!C1:C9),9,1)", "!#VALUE!"],
			["INDEX(CHOOSE({1,1,1},T!A:B,T!A1:C9),9,2)", 0],
			["INDEX(CHOOSE({1,1,2},T!A:B,T!A1:C9),9,3)", 0],
			["INDEX(CHOOSE({1,1,1},T!A:B,T!A1:C9),9,3)", "!#N/A"],
			["INDEX(CHOOSE({1,2},T!C1:C9,U!A1:A2),9,2)", "!#N/A"]
		] as const)
			expect.soft(shown(engineArrayFormula(text)), text).toBe(value)
	}, 30_000)

	it("gives ROMAN #VALUE! out of 0 to 3999 and nothing for 0", () => {
		// "ROMAN function": negative and past 3999 are #VALUE!; LibreOffice gives "" for 0.
		expectColumn({
			"ROMAN(499,0)": "CDXCIX",
			"ROMAN(499.9)": "CDXCIX",
			"ROMAN(499,1)": "LDVLIV",
			"ROMAN(3999.9)": "MMMCMXCIX",
			"ROMAN(0)": "",
			"ROMAN(-1)": "!#VALUE!",
			"ROMAN(4000)": "!#VALUE!"
		})
	})
})

// support.microsoft.com "Using wildcard characters in searches": ? is any one character, * any run, ~ makes the next
// character literal. Matched without backtracking: a pattern of many stars over a long text takes no longer than one.
describe("wildcard criteria and SEARCH", () => {
	it("match ?, *, ~ and case as Excel does, anchored in criteria and found anywhere by SEARCH", () => {
		expect(
			calculate([
				["abc", '=COUNTIF(A1:A7,"a?c")', '=COUNTIF(A1:A7,"a~*c")', '=COUNTIF(A1:A7,"a~?c")', '=COUNTIF(A1:A7,"*b*")', 1],
				["ac", '=COUNTIF(A1:A7,"b")', '=COUNTIF(A1:A7,"<>a*")', '=COUNTIF(A1:A7,"a*c")', '=COUNTIF(A1:A7,"~a?c")', 2],
				["abbc", '=SEARCH("b?d","abcbxd")', '=SEARCH("c*x","abcbxd")', '=SEARCH("~*","a*b")', '=SEARCH("B*D","abcbxd")', 3],
				["ABC", '=SEARCH("x?","abc")', '=SEARCH("b*","abc",3)', '=SEARCH("?","abc",2)', '=SUMIF(A1:A7,"a?c",F1:F7)', 4],
				["a*c", '=COUNTIFS(A1:A7,"*~*c")', '=SEARCH("c*~?","abc?d")', null, null, 5],
				["a?c", null, null, null, null, 6],
				["xyz", null, null, null, null, 7]
			])
		).toEqual({
			B1: 4,
			C1: 1,
			D1: 1,
			E1: 3,
			B2: 0,
			C2: 1,
			D2: 6,
			E2: 4,
			B3: 4,
			C3: 3,
			D3: 2,
			E3: 2,
			B4: "!#VALUE!",
			C4: "!#VALUE!",
			D4: 2,
			E4: 16,
			B5: 1,
			C5: 3
		})
	})

	it("take no time to tell that ten stars do not match a long text", () => {
		const long = "a".repeat(30_000)
		const pattern = `${"*a".repeat(9)}*b`
		const start = performance.now()
		const results = calculate([
			[long, `=COUNTIF(A1,"${pattern}")`, `=SEARCH("${pattern}",A1)`, `=COUNTIF(A1,"${pattern.slice(0, -1)}")`]
		])

		expect(performance.now() - start).toBeLessThan(budget(2_000))
		expect(results).toEqual({ B1: 0, C1: "!#VALUE!", D1: 1 })
	})
})

describe("array sizes bounded before they are built", () => {
	it("gives TEXTSPLIT's over-cap error before padding a split of hundreds of millions of cells", () => {
		const start = performance.now()
		const out = calculate([
			[
				'=ROWS(TEXTSPLIT(REPT(",",16000)&REPT(";",16000),",",";"))',
				'=COLUMNS(TEXTSPLIT(REPT(",",20000),","))',
				'=ROWS(TEXTSPLIT(REPT(",",400)&REPT(";",400),",",";"))',
				'=COLUMNS(TEXTSPLIT(REPT(",",400)&REPT(";",400),",",";"))'
			]
		])

		expect(performance.now() - start).toBeLessThan(budget(2_000))
		expect(out).toEqual({ A1: "!#ERROR!", B1: "!#NUM!", C1: 401, D1: 401 })
	})

	it("refuses an oversized MUNIT behind a defined name", () => {
		const names = [
			{ name: "Big", expression: engineFormula("MUNIT(3000)") },
			{ name: "Mid", expression: engineFormula("MUNIT(400)") }
		]
		const engine = new FormulaEngine(
			[
				{
					name: "S",
					rows: [
						[engineCellFormula("SUM(Big)") ?? "", engineCellFormula("SUM(Mid)") ?? "", engineCellFormula("SUM(MUNIT(3))") ?? ""]
					],
					formulas: []
				}
			],
			names
		)
		const start = performance.now()

		try {
			expect([0, 1, 2].map(col => engine.result(0, 0, col))).toEqual([
				{ value: "#VALUE!", error: true },
				{ value: 400 },
				{ value: 3 }
			])
		} finally {
			engine.destroy()
		}

		expect(performance.now() - start).toBeLessThan(budget(1_000))
	})

	it("refuses an oversized SEQUENCE behind a defined name", () => {
		const names = [
			{ name: "Big", expression: engineFormula("SEQUENCE(3000,3000)") },
			{ name: "Mid", expression: engineFormula("SEQUENCE(400,400)") }
		]
		const engine = new FormulaEngine(
			[
				{
					name: "S",
					rows: [
						[
							engineCellFormula("SUM(Big)") ?? "",
							engineCellFormula("SUM(Mid)") ?? "",
							engineCellFormula("SUM(SEQUENCE(2,3,10,2))") ?? ""
						]
					],
					formulas: []
				}
			],
			names
		)
		const start = performance.now()

		try {
			expect([0, 1, 2].map(col => engine.result(0, 0, col))).toEqual([
				{ value: "#VALUE!", error: true },
				{ value: 12_800_080_000 },
				{ value: 90 }
			])
		} finally {
			engine.destroy()
		}

		expect(performance.now() - start).toBeLessThan(budget(1_000))
	})

	it("sorts by each line once, the first key on a line deciding its direction", () => {
		const rows: Typed[][] = Array.from({ length: 20_000 }, (_, row) => [(row * 7919) % 20_000, row])

		rows[0]?.push(
			"=INDEX(SORT(A1:B20000,SEQUENCE(20000,1,1,0)),1,2)",
			"=INDEX(SORT(A1:B20000,1),1,2)",
			"=INDEX(SORT(A1:B20000,SEQUENCE(20000,1,1,0)),20000,2)",
			"=INDEX(SORT(A1:B20000,1),20000,2)"
		)

		const start = performance.now()
		const out = calculate(rows)

		expect(performance.now() - start).toBeLessThan(budget(3_000))
		expect(out["C1"]).toBe(out["D1"])
		expect(out["E1"]).toBe(out["F1"])

		expect(
			calculate([
				["b", 2, "x"],
				["a", 2, "y"],
				["a", 1, "z"],
				[
					"=CONCAT(SORT(A1:C3,{1,2,1}))",
					"=CONCAT(SORT(A1:C3,{1,2}))",
					"=CONCAT(SORT(A1:C3,{1,1,2},{-1,1,1}))",
					"=CONCAT(SORT(A1:C3,{1,2},{-1,1}))"
				]
			])
		).toEqual({ A4: "a1za2yb2x", B4: "a1za2yb2x", C4: "b2xa1za2y", D4: "b2xa1za2y" })
	})
})

describe("TREND's fit whatever the units of x", () => {
	it("fits x of any scale as it fits x unscaled", () => {
		const fitted = (xs: string): string[] => [1, 2, 3].map(row => `=INDEX(TREND({1;2;4},${xs}),${String(row)},1)`)

		expect(
			rounded(calculate([fitted("{1;2;3}"), fitted("{0.0000001;0.0000002;0.0000003}"), fitted("{10000000;20000000;30000000}")]))
		).toEqual({
			A1: 0.833333333,
			B1: 2.333333333,
			C1: 3.833333333,
			A2: 0.833333333,
			B2: 2.333333333,
			C2: 3.833333333,
			A3: 0.833333333,
			B3: 2.333333333,
			C3: 3.833333333
		})
		expect(
			rounded(
				calculate([
					[
						"=INDEX(TREND({1;2;3},{0.0000001;0.0000002;0.0000003}),3,1)",
						"=FORECAST(0.0000002,{1;2;3},{0.0000001;0.0000002;0.0000003})"
					]
				])
			)
		).toEqual({ A1: 3, B1: 2 })
	})

	it("leaves a collinear predictor out, small or large: the fit of the first alone", () => {
		// LINEST, whose fit TREND's is, "checks for collinearity and removes any redundant X columns from the regression
		// model" (support.microsoft.com "LINEST function").
		const out = calculate([
			[1, 1, 2, 10000001, 130000003],
			[3, 2, 4, 10000002, 130000006],
			[2, 3, 6, 10000003, 130000009],
			[5, 4, 8, 10000004, 130000012],
			[
				"=INDEX(TREND(A1:A4,B1:C4),1,1)",
				"=INDEX(TREND(A1:A4,D1:E4),1,1)",
				"=INDEX(TREND(A1:A4,B1:B4),1,1)",
				"=INDEX(TREND({1;2;3;4;5},{1,2;3,4;4,5;6,7;7,8},{9,11;12,14}),1,1)",
				"=INDEX(TREND(A1:A4,D1:E4),4,1)"
			]
		])

		// D5: the exponent of the page's example for GROWTH of e to those ys (learn.microsoft.com "Excel statistical
		// functions: GROWTH"), 472.43 from Excel 2003 on.
		expect(rounded(out)).toEqual({ A5: 1.1, B5: 1.1, C5: 1.1, D5: 6.157894737, E5: 4.4 })
	})

	it("leaves out a time given twice, as a date and in hours, in either order, whatever the rounding of the date", () => {
		const known = [120, 95, 131, 104, 140, 99, 150, 118, 109, 160, 125, 138]
		const out = calculate([
			...known.map((y, index) => [y, 46000 + (index + 7) / 24, index + 7, 46000 + (index + 7) / 24]),
			[
				"=INDEX(TREND(A1:A12,B1:B12,46001),1,1)",
				"=INDEX(TREND(A1:A12,B1:C12,{46001,24}),1,1)",
				"=INDEX(TREND(A1:A12,C1:D12,{24,46001}),1,1)",
				"=INDEX(LINEST(A1:A12,B1:C12),1,1)",
				"=INDEX(LINEST(A1:A12,C1:D12),1,1)"
			]
		])

		expect(rounded(out, 6)).toEqual({ A13: 151.4662, B13: 151.4662, C13: 151.4662, D13: 0, E13: 0 })
	})

	it("leaves out a whole number repeated but for a constant, in either order, at irregular steps", () => {
		const days = [3, 4, 6, 9, 10, 11, 16, 17, 20, 24, 25, 27]
		const hours = [0, 1, 3, 4, 7, 9, 10]
		const cases = [
			{ known: [12, 15, 14, 19, 22, 21, 30, 28, 35, 40, 39, 44], x: days.map(day => [20260100 + day, day]) },
			{ known: [1, 2, 2, 3, 5, 5, 6], x: hours.map(hour => [1767225600 + hour * 3600, hour]) },
			{ known: [1, 2, 2, 3, 5, 5, 6], x: hours.map(hour => [1767225600 + hour * 86400, hour]) }
		]

		for (const { known, x } of cases) {
			const n = String(known.length)
			const fit = (columns: string, row: number, column: number): string =>
				`=INDEX(LINEST(A1:A${n},${columns}1:${columns === "B" ? "C" : "D"}${n},TRUE,TRUE),${String(row)},${String(column)})`
			const out = calculate([
				...known.map((y, at) => [y, x[at]?.[0] ?? 0, x[at]?.[1] ?? 0, x[at]?.[0] ?? 0]),
				[fit("B", 1, 1), fit("C", 1, 1), fit("B", 4, 2), fit("C", 4, 2)]
			])
			const row = String(known.length + 1)

			expect([out[`A${row}`], out[`B${row}`], out[`C${row}`], out[`D${row}`]]).toEqual([0, 0, known.length - 2, known.length - 2])
		}
	})

	it("keeps the powers of a date in the fit: the leading coefficient is that of the days counted from 0", () => {
		const known = [120, 95, 131, 104, 140, 99, 150, 118, 109, 160, 125, 138]
		const out = calculate([
			...known.map((y, index) => [y, 46000 + index, index]),
			[
				"=INDEX(LINEST(A1:A12,B1:B12^{1,2}),1,1)",
				"=INDEX(LINEST(A1:A12,C1:C12^{1,2}),1,1)",
				"=INDEX(LINEST(A1:A12,B1:B12^{1,2,3}),1,1)",
				"=INDEX(LINEST(A1:A12,C1:C12^{1,2,3}),1,1)"
			]
		])

		expect(rounded(out, 4)).toEqual({ A13: 0.0407, B13: 0.0407, C13: -0.0219, D13: -0.0219 })
	})

	it("keeps the powers of days, hours and months in the fit where rounding leaves them enough", () => {
		const cases = [
			{ rows: 60, powers: "{1,2,3,4}", x: (at: number) => [46000 + at, at] },
			{ rows: 30, powers: "{1,2,3,4}", x: (at: number) => [46000 + at, at] },
			{ rows: 60, powers: "{1,2,3}", x: (at: number) => [46000 + at / 24, at / 24] },
			{ rows: 10, powers: "{1,2,3}", x: (at: number) => [202401 + at, at] }
		]

		for (const { rows, powers, x } of cases) {
			const last = String(rows)
			const fit = (column: string, row: number): string =>
				`=INDEX(LINEST(A1:A${last},${column}1:${column}${last}^${powers},TRUE,TRUE),${String(row)},1)`
			const out = calculate([
				...Array.from({ length: rows }, (_, at) => [100 + 30 * Math.sin((at * 5) / rows) + ((at * 7) % 5), ...x(at)]),
				[fit("B", 1), fit("C", 1), fit("B", 3), fit("C", 3)]
			])
			const [far, near, farR2, nearR2] = ["A", "B", "C", "D"].map(column => Number(out[`${column}${String(rows + 1)}`]))

			expect(Math.abs((far ?? 0) / (near ?? 0) - 1)).toBeLessThan(0.06)
			expect(farR2).toBeCloseTo(nearR2 ?? 0, 2)
		}
	})

	it("gives the mean of y for a constant x, whatever its rounding, and for a single observation", () => {
		expect(
			rounded(
				calculate([
					[
						"=INDEX(TREND({2;4;7},{5;5;5},4),1,1)",
						"=INDEX(TREND({2;4;7},{0.1;0.1;0.1},4),1,1)",
						"=INDEX(TREND({2;4;7},{0.3;0.30000000000000004;0.3},4),1,1)",
						"=INDEX(TREND({5},{1}),1,1)",
						"=INDEX(TREND({1;2;4;5},{0.1,1;0.1,2;0.1,3;0.1,4}),1,1)",
						"=INDEX(TREND({2;4;7},{0;0;0},4,FALSE),1,1)"
					]
				])
			)
		).toEqual({ A1: 4.333333333, B1: 4.333333333, C1: 4.333333333, D1: 5, E1: 0.9, F1: 0 })
	})

	it("fits an x far from 0 that varies, and gives #NUM! where its squares overflow", () => {
		expect(
			rounded(
				calculate([
					[
						"=INDEX(TREND({1;2;3;4},{10000001;10000002;10000003;10000004},10000006),1,1)",
						"=INDEX(TREND({1;2;3},{1E+200;2E+200;3E+200}),1,1)",
						"=INDEX(TREND({1;2;3;4},{1E+200,1;2E+200,2;3E+200,4;4E+200,5}),1,1)"
					]
				]),
				6
			)
		).toEqual({ A1: 6, B1: "!#NUM!", C1: "!#NUM!" })
	})

	it("gives #REF! for new x's without a value for each of several predictors", () => {
		// "if known_y's is in a single column, known_x's and new_x's must have the same number of columns"
		// (support.microsoft.com "TREND function").
		const column = (xs: string): string => `=INDEX(TREND({1;2;4;5},{1,5;2,3;3,8;4,1}${xs}),1,1)`
		const row = (xs: string): string => `=INDEX(TREND({1,2,4,5},{1,2,3,4;5,3,8,1}${xs}),1,1)`

		expect(
			rounded(
				calculate([
					[column(",{5}"), column(",{5,2}"), column(",{5,2,9}"), column(',{5,"a",9}')],
					[row(",{5}"), row(",{5;2}"), row(",{5;2;9}"), row(",{5,6;2,3}")],
					[`${column("").slice(0, -4)}4,1)`, `${row("").slice(0, -4)}1,4)`, "=INDEX(TREND({1;2;4},{1;2;3},{4,5,6}),1,3)"]
				])
			)
		).toEqual({
			A1: "!#REF!",
			B1: 6.46090535,
			C1: "!#REF!",
			D1: "!#VALUE!",
			A2: "!#REF!",
			B2: 6.46090535,
			C2: "!#REF!",
			D2: 6.46090535,
			A3: 4.927983539,
			B3: 4.927983539,
			C3: 8.333333333
		})
	})

	it("keeps the fit through the origin without const", () => {
		expect(rounded(calculate([["=INDEX(TREND({2;4;7},{1;2;3},{4},FALSE),1,1)"]]))).toEqual({ A1: 8.857142857 })
	})

	it("fits several predictors of different units as it fits them unscaled", () => {
		const ys = [3, 5, 4, 8, 7, 10]
		const us = [1, 2, 3, 4, 5, 6]
		const vs = [2, 1, 4, 3, 6, 8]
		// Nearly u (1 - R² about 1e-8): independent still.
		const ws = us.map((u, row) => u + [20, -20, 0, 0, -20, 20][row]! / 100_000)
		// Columns A y; B:C u, v; D:E at 1e-7 and 1e7; F:G at 1 and 1e13; H:I at 0.001 and 1e9; J:K u, w; L:M u, w at 1e5.
		const data: Typed[][] = ys.map((y, row) => {
			const u = us[row]!
			const v = vs[row]!
			const w = ws[row]!

			return [y, u, v, u * 1e-7, v * 1e7, u, v * 1e13, u * 0.001, v * 1e9, u, w, u, w * 100_000]
		})
		const fits = [
			"TREND(A1:A6,B1:C6)",
			"TREND(A1:A6,D1:E6)",
			"TREND(A1:A6,F1:G6)",
			"TREND(A1:A6,B1:C6,B1:C6,FALSE)",
			"TREND(A1:A6,H1:I6,H1:I6,FALSE)",
			"TREND(A1:A6,J1:K6)",
			"TREND(A1:A6,L1:M6)"
		]
		const out = calculate([...data, ...ys.map((_, row) => fits.map(fit => `=INDEX(${fit},${String(row + 1)},1)`))])

		for (let row = 7; row <= 12; row++) {
			const [plain, small, large, origin, originScaled, near, nearScaled] = "ABCDEFG"
				.split("")
				.map(col => out[`${col}${String(row)}`])

			expect(typeof plain).toBe("number")
			expect(typeof origin).toBe("number")
			expect(typeof near).toBe("number")
			expect(small).toBeCloseTo(plain as number, 6)
			expect(large).toBeCloseTo(plain as number, 6)
			expect(originScaled).toBeCloseTo(origin as number, 6)
			expect(nearScaled).toBeCloseTo(near as number, 5)
		}
	})
})

describe("INTERCEPT and FORECAST", () => {
	it("pair the same values: INTERCEPT is FORECAST at 0", () => {
		const out = calculate([
			[1, "'a", 3, true, 7, 4],
			[2, 4, null, 5, 9, 3],
			["=INTERCEPT(A1:F1,A2:F2)", "=FORECAST(0,A1:F1,A2:F2)", "=INTERCEPT(A1:F1,A2:E2)", "=FORECAST(0,A1:F1,A2:E2)"]
		])

		expect(out["A3"]).toBe(out["B3"])
		expect(rounded(out)).toEqual({ A3: 0.581395349, B3: 0.581395349, C3: "!#N/A", D3: "!#N/A" })
	})
})

describe("TEXTBEFORE, TEXTAFTER and TEXTSPLIT ignoring case", () => {
	it("keep their pieces where lower case lengthens a letter", () => {
		expect(
			calculate([
				["'İstanbul-TR"],
				['=TEXTBEFORE(A1,"-",1,1)', '=TEXTAFTER(A1,"-",1,1)', '=TEXTAFTER(A1,"-",-1,1)', '=TEXTBEFORE(A1,"-",-1,1)'],
				['=TEXTAFTER("aİb-c","İB",1,1)', '=TEXTBEFORE("aİb-c","İB",1,1)', '=TEXTAFTER("aİb-c","İb",1,0)'],
				[
					'=INDEX(TEXTSPLIT("İxİ-İyİ-z","-",,,1),1,2)',
					'=INDEX(TEXTSPLIT("İxİ-İyİ-z","-",,,1),1,3)',
					'=INDEX(TEXTSPLIT("İaXİbxc","x",,,1),1,2)'
				],
				['=TEXTBEFORE("aXb","x",1,1)', '=TEXTAFTER("aXb","x",1,1)', '=TEXTBEFORE("aXb","x",1,0)']
			])
		).toEqual({
			A2: "İstanbul",
			B2: "TR",
			C2: "TR",
			D2: "İstanbul",
			A3: "-c",
			B3: "a",
			C3: "-c",
			A4: "İyİ",
			B4: "z",
			C4: "İb",
			A5: "a",
			B5: "b",
			C5: "!#N/A"
		})
	})
})
