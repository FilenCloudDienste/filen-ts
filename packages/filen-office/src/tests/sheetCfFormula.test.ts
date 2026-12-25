import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { describe, expect, it, vi } from "vitest"
import { FormulaEvaluator, formulaSheets, ruleTruth, type FormulaHost } from "../core/sheet/cf/formula/evaluate"
import { parseFormula } from "../core/sheet/cf/formula/syntax"
import { FormulaError, Unsupported, numberText, type FormulaRef, type Scalar } from "../core/sheet/cf/formula/values"
import { textNumbers } from "../core/sheet/cf/host"
import { listItems, meetsValidation } from "../core/sheet/dv/validate"
import type { DvRule } from "../core/sheet/dv/rules"
import { ISO_1900, type DateBase } from "../core/sheet/numfmt/date"
import { NUMFMT_EN_US } from "../core/sheet/numfmt/locale"
import type { SheetLocale } from "../core/sheet/protocol"
import { budget } from "./timing"
import { snapshotIfRetained } from "./retained"

// Rule formulas (conditional formats, validations) read and calculated as Excel does: array semantics, relative
// references moved from the anchor, the functions those rules use, and what is not calculated refused.

function grid(
	cells: Record<string, Scalar>,
	names: Record<string, string> = {},
	sheets: Record<string, number> = { One: 0 },
	extent: { readonly rows: number; readonly cols: number } = { rows: 100, cols: 30 },
	spills: Record<string, { readonly rows: number; readonly cols: number }> = {}
): FormulaHost {
	const key = (sheet: number, row: number, col: number): string => `${String(sheet)}:${String(row)}:${String(col)}`
	const map = new Map<string, Scalar>()

	for (const [address, value] of Object.entries(cells)) {
		const match = /^(?:(\w+)!)?([A-Z]+)(\d+)$/u.exec(address)

		if (match === null) throw new Error(address)

		const col = [...(match[2] ?? "")].reduce((acc, char) => acc * 26 + char.charCodeAt(0) - 64, 0) - 1

		map.set(key(sheets[match[1] ?? "One"] ?? 0, Number(match[3]) - 1, col), value)
	}

	return {
		value: (sheet, row, col) => map.get(key(sheet, row, col)) ?? null,
		forEach(ref: FormulaRef, visit) {
			const found: [number, number, Scalar][] = []

			for (const [k, value] of map) {
				const [sheet, row, col] = k.split(":").map(Number) as [number, number, number]

				if (
					sheet === ref.sheet &&
					row >= ref.startRow &&
					row <= ref.endRow &&
					col >= ref.startCol &&
					col <= ref.endCol &&
					value !== null
				)
					found.push([row, col, value])
			}

			found.sort((a, b) => a[0] - b[0] || a[1] - b[1])

			for (const [row, col, value] of found) visit(row, col, value)
		},
		extent: () => extent,
		spill: (sheet, row, col) =>
			Object.entries(spills).find(([address]) => {
				const match = /^(?:(\w+)!)?([A-Z]+)(\d+)$/u.exec(address)
				const column = [...(match?.[2] ?? "")].reduce((acc, char) => acc * 26 + char.charCodeAt(0) - 64, 0) - 1

				return sheets[match?.[1] ?? "One"] === sheet && Number(match?.[3]) - 1 === row && column === col
			})?.[1] ?? null,
		sheetByName: name => sheets[Object.keys(sheets).find(candidate => candidate.toUpperCase() === name.toUpperCase()) ?? ""] ?? null,
		definedName: name => names[name.toUpperCase()] ?? null,
		today: () => 45_000,
		now: () => 45_000.5,
		date1904: false
	}
}

function evaluate(host: FormulaHost, formula: string, at: [number, number] = [0, 0], anchor: [number, number] = [0, 0]): Scalar {
	const evaluator = new FormulaEvaluator(host)

	return evaluator.scalar(evaluator.evaluate(formula, { sheet: 0, anchorRow: anchor[0], anchorCol: anchor[1], row: at[0], col: at[1] }))
}

describe("rule formulas", () => {
	it("moves relative references from the anchor and keeps absolute ones", () => {
		const host = grid({ A1: 1, A2: 5, B2: 7, C1: 10 })

		expect(evaluate(host, "A1>3", [1, 0])).toBe(true)
		expect(evaluate(host, "A1>3", [0, 0])).toBe(false)
		expect(evaluate(host, "$C$1-A1", [1, 1])).toBe(3)
		expect(evaluate(host, "A$1+1", [1, 0])).toBe(2)
		// Relative references wrap round the grid, as Excel's do in conditional formats.
		expect(evaluate(host, "A1", [0, 0], [1, 1])).toBe(null)
	})

	it("compares as Excel does: blank as the other side's empty, text above numbers, text without case", () => {
		const host = grid({ A1: "abc", A2: 0 })

		expect(evaluate(host, '"ABC"=A1')).toBe(true)
		expect(evaluate(host, "A1>99999")).toBe(true)
		expect(evaluate(host, "B1=0")).toBe(true)
		expect(evaluate(host, 'B1=""')).toBe(true)
		expect(evaluate(host, "TRUE>1")).toBe(true)
		expect(evaluate(host, "-2^2")).toBe(4)
		expect(evaluate(host, '"5"+1')).toBe(6)
		expect(evaluate(host, '"x"+1')).toBe(FormulaError.VALUE)
		expect(evaluate(host, "1/0")).toBe(FormulaError.DIV0)
		expect(evaluate(host, "50%")).toBe(0.5)
	})

	it("gives 0 to the power 0 as #NUM! and to a negative power as #DIV/0!, by POWER and ^ alike", () => {
		const host = grid({ A1: 0 })

		for (const formula of ["0^0", "POWER(0,0)", "A1^B1", "POWER(A1,B1)"]) expect(evaluate(host, formula)).toBe(FormulaError.NUM)
		for (const formula of ["0^-1", "POWER(0,-1)"]) expect(evaluate(host, formula)).toBe(FormulaError.DIV0)
		expect(evaluate(host, "POWER(2,10)")).toBe(1024)
		expect(evaluate(host, "POWER(-8,1/3)")).toBe(FormulaError.NUM)
		expect(evaluate(host, "POWER(10,400)")).toBe(FormulaError.NUM)
	})

	it("calculates the functions rules use", () => {
		const host = grid({ A1: "Apples", A2: 3, A3: 4, A4: 5, B1: "  x  y ", C1: 45_000 })

		expect(evaluate(host, 'NOT(ISERROR(SEARCH("pp",A1)))')).toBe(true)
		expect(evaluate(host, 'ISERROR(SEARCH("zz",A1))')).toBe(true)
		expect(evaluate(host, 'SEARCH("p?l",A1)')).toBe(2)
		expect(evaluate(host, 'FIND("a",A1)')).toBe(FormulaError.VALUE)
		expect(evaluate(host, "LEN(TRIM(B1))")).toBe(3)
		expect(evaluate(host, 'LEFT(A1,LEN("app"))="app"')).toBe(true)
		expect(evaluate(host, "MEDIAN(A2:A4)")).toBe(4)
		expect(evaluate(host, "SUM(A1:A4)")).toBe(12)
		expect(evaluate(host, "AVERAGE(A2:A4)")).toBe(4)
		expect(evaluate(host, 'COUNTIF(A1:A4,">3")')).toBe(2)
		expect(evaluate(host, 'COUNTIF(A1:A4,"app*")')).toBe(1)
		expect(evaluate(host, 'COUNTIFS(A2:A4,">2",A2:A4,"<5")')).toBe(2)
		expect(evaluate(host, "COUNTBLANK(A1:A6)")).toBe(2)
		expect(evaluate(host, "VLOOKUP(4,A2:A4,1,FALSE)")).toBe(4)
		expect(evaluate(host, "MATCH(5,A2:A4,0)")).toBe(3)
		expect(evaluate(host, "INDEX(A2:A4,2)")).toBe(4)
		expect(evaluate(host, 'IF(A2>2,"big","small")')).toBe("big")
		expect(evaluate(host, "AND(A2>2,A3>3)")).toBe(true)
		expect(evaluate(host, "OR(A2>9,A3>9)")).toBe(false)
		expect(evaluate(host, "MOD(ROW(),2)=0", [3, 0])).toBe(true)
		expect(evaluate(host, "FLOOR(C1,1)=TODAY()")).toBe(true)
		expect(evaluate(host, "YEAR(C1)")).toBe(2023)
		expect(evaluate(host, "MONTH(EDATE(C1,-1))")).toBe(2)
		expect(evaluate(host, "WEEKDAY(DATE(2023,3,15))")).toBe(4)
		expect(evaluate(host, "ISBLANK(Z9)")).toBe(true)
		expect(evaluate(host, "ADDRESS(2,3,4)")).toBe("C2")
		expect(evaluate(host, 'SUM(INDIRECT("A2:A3"))')).toBe(7)
		expect(evaluate(host, "SUM(OFFSET(A2,1,0,2,1))")).toBe(9)
		expect(evaluate(host, "SUMPRODUCT((A2:A4>3)*1)")).toBe(2)
		expect(evaluate(host, 'TEXT(C1,"yyyy-mm-dd")')).toBe("2023-03-15")
		// support.microsoft.com "PROPER function" examples.
		expect(evaluate(host, 'PROPER("this is a TITLE")')).toBe("This Is A Title")
		expect(evaluate(host, 'PROPER("2-way street")')).toBe("2-Way Street")
		expect(evaluate(host, 'PROPER("76BudGet")')).toBe("76Budget")
	})

	it("evaluates as an array formula, giving the top-left value", () => {
		const host = grid({ A1: "x", B1: "y", C1: "x" })

		expect(evaluate(host, 'OR($A1:$C1="y")')).toBe(true)
		expect(evaluate(host, 'AND($A1:$C1="x")')).toBe(false)
		expect(evaluate(host, "A1:C1")).toBe("x")
	})

	it("reads defined names and other sheets", () => {
		const host = grid({ A1: 2, "Two!B3": 9 }, { LIMIT: "One!$A$1*2" }, { One: 0, Two: 1 })

		expect(evaluate(host, "Limit")).toBe(4)
		expect(evaluate(host, "Two!B3+'Two'!$B$3")).toBe(18)
		expect(evaluate(host, "Missing")).toBe(FormulaError.NAME)
	})

	it("refuses what it does not calculate rather than guessing", () => {
		const host = grid({})

		expect(() => evaluate(host, 'WEBSERVICE("x")')).toThrow(Unsupported)
		// A name that is no function at all is Excel's #NAME? (a misspelt ISERROR).
		expect(evaluate(host, "ISERRROR(A1)")).toBe(FormulaError.NAME)
		expect(evaluate(host, "ISERROR(ISERRROR(A1))")).toBe(true)
		expect(() => evaluate(host, "Table1[Col]")).toThrow(Unsupported)
		expect(() => evaluate(host, "A1 B1")).toThrow(Unsupported)
		expect(() => evaluate(host, "Nowhere!A1")).toThrow(Unsupported)
		expect(() => parseFormula("SUM(")).toThrow(Unsupported)
	})

	it("knows which formulas move with the cell and which are volatile", () => {
		expect(parseFormula("$A$1>5").relative).toBe(false)
		expect(parseFormula("A1>5").relative).toBe(true)
		expect(parseFormula("ROW()=2").relative).toBe(true)
		expect(parseFormula("TODAY()").volatile).toBe(true)
	})

	it("counts a rule that reads a defined name as moving with the cell", () => {
		const host = grid({}, { ROWISEVEN: "MOD(ROW(),2)=0" })

		// Names are evaluated at each cell: a rule of a relative name alone must not be calculated once.
		expect(parseFormula("RowIsEven").relative).toBe(true)
		expect(parseFormula("AND(RowIsEven,$A$1=0)").relative).toBe(true)
		expect([0, 1, 2, 3].map(row => evaluate(host, "RowIsEven", [row, 0]))).toEqual([false, true, false, true])
		expect(parseFormula("$A$1+$B$2>0").relative).toBe(false)
	})

	it("takes only TRUE and non-zero numbers as a rule holding", () => {
		expect(ruleTruth(true)).toBe(true)
		expect(ruleTruth(2)).toBe(true)
		expect(ruleTruth(0)).toBe(false)
		expect(ruleTruth("TRUE")).toBe(false)
		expect(ruleTruth(null)).toBe(false)
	})

	it("writes numbers as Excel's text functions see them", () => {
		expect(numberText(0.1 + 0.2)).toBe("0.3")
		expect(numberText(1e20)).toBe("1E+20")
		expect(numberText(-12.5)).toBe("-12.5")
		expect(numberText(123456789012345680)).toBe("1.23456789012346E+17")
	})

	it("keeps a reference's whole shape past the sheet's used rows, its cells there blank", () => {
		const host = grid({ A1: 1, A2: 2, A3: 3, A4: 4, A5: 5, B3: 1, B4: 1, B5: 1 }, {}, { One: 0 }, { rows: 5, cols: 2 })

		expect(evaluate(host, 'SUMPRODUCT(--($A$1:$A$10=""))')).toBe(5)
		// Pairs A1 with B3: 1 + 2 + 3.
		expect(evaluate(host, "SUMPRODUCT($A$1:$A$8,$B$3:$B$10)")).toBe(6)
		expect(evaluate(host, "SUMPRODUCT($A$1:$A$4,$B$2:$B$5)")).toBe(2 + 3 + 4)
		expect(evaluate(host, "ROWS(--$A$1:$A$10)")).toBe(10)
		expect(evaluate(host, "PRODUCT($A$1:$A$10)")).toBe(120)
		expect(evaluate(host, "PRODUCT($A$6:$A$10)")).toBe(0)
		expect(evaluate(host, 'COUNTIF($A$1:$A$10,"")')).toBe(5)
		expect(evaluate(host, "COUNT(--($A$1:$A$10=0))")).toBe(10)
		expect(evaluate(host, "OR($A$6:$A$10=0)")).toBe(true)
		// A whole column is read as what it holds and a blank rest, not cell by cell.
		expect(evaluate(host, 'SUMPRODUCT(--($A:$A=""))')).toBe(1_048_576 - 5)
		expect(evaluate(host, 'SUMPRODUCT(($A:$A="")*($B:$B=""))')).toBe(1_048_576 - 5)
		expect(evaluate(host, "INDEX(--$A$1:$A$10,9)")).toBe(0)
		expect(evaluate(host, "INDEX(--$A$1:$A$10,2)")).toBe(2)
	})

	it("compares and subtracts numbers to Excel's 15 significant digits", () => {
		const host = grid({ A1: 0.1, A2: 0.2, A3: 0.3, B1: 1, B2: 1.00000000000001 })

		expect(evaluate(host, "A1+A2=A3")).toBe(true)
		expect(evaluate(host, "A1+A2<>A3")).toBe(false)
		expect(evaluate(host, "A1+A2>A3")).toBe(false)
		expect(evaluate(host, "A1+A2<=A3")).toBe(true)
		expect(evaluate(host, "A1+A2-A3")).toBe(0)
		expect(evaluate(host, "A3-A1-A2")).toBe(0)
		// A difference in the 15th digit is a difference.
		expect(evaluate(host, "B1=B2")).toBe(false)
		expect(evaluate(host, "B2>B1")).toBe(true)
		expect(evaluate(host, 'COUNTIF(A1:A3,"="&(A1+A2))')).toBe(1)
	})

	// Excel's 32,767-character text cap: longer text is #VALUE!, refused before a hostile rule builds it.
	it("gives #VALUE! for text past 32,767 characters", () => {
		const long = "a".repeat(32_767)
		const host = grid({ A1: long, A2: "b".repeat(20_000), A3: "@@", A4: "ß".repeat(20_000) })

		expect(evaluate(host, 'LEN(REPT("a",32767))')).toBe(32_767)
		expect(evaluate(host, 'REPT("a",32768)')).toBe(FormulaError.VALUE)
		expect(evaluate(host, 'LEN(A1&"")')).toBe(32_767)
		expect(evaluate(host, 'A1&"b"')).toBe(FormulaError.VALUE)
		expect(evaluate(host, 'REPT("a",32767)&REPT("a",32767)')).toBe(FormulaError.VALUE)
		expect(evaluate(host, "CONCATENATE(A2,A2)")).toBe(FormulaError.VALUE)
		expect(evaluate(host, "CONCAT(A1:A2)")).toBe(FormulaError.VALUE)
		expect(evaluate(host, "LEN(CONCAT(A2,A2:A2))")).toBe(FormulaError.VALUE)
		expect(evaluate(host, 'LEN(SUBSTITUTE(REPT("a",32767),"a",REPT("b",3000)))>0')).toBe(FormulaError.VALUE)
		expect(evaluate(host, 'SUBSTITUTE(REPT("a",32767),"a",REPT("b",32767))')).toBe(FormulaError.VALUE)
		expect(evaluate(host, 'LEN(SUBSTITUTE(A1,"a","bb",2))')).toBe(FormulaError.VALUE)
		expect(evaluate(host, 'LEN(SUBSTITUTE(A1,"aa","b"))')).toBe(16_384)
		expect(evaluate(host, 'LEN(SUBSTITUTE(REPT("ab",100),"a","xyz"))')).toBe(400)
		expect(evaluate(host, "TEXT(A2,A3)")).toBe(FormulaError.VALUE)
		expect(evaluate(host, 'LEN(TEXT(A2,"@"))')).toBe(20_000)
		expect(evaluate(host, "UPPER(A4)")).toBe(FormulaError.VALUE)
		expect(evaluate(host, 'ADDRESS(1,1,1,TRUE,REPT("\'",32767))')).toBe(FormulaError.VALUE)
		expect(evaluate(host, 'ADDRESS(1,1,1,TRUE,"it\'s")')).toBe("'it''s'!$A$1")
		expect(evaluate(host, 'ADDRESS(1,1,4,TRUE,"Data")')).toBe("Data!A1")
		expect(evaluate(host, 'LEN(ADDRESS(1,1,4,TRUE,REPT("a",32764)))')).toBe(32_767)
		expect(evaluate(host, 'ADDRESS(1,1,4,TRUE,REPT("a",32765))')).toBe(FormulaError.VALUE)
		// A rule built on capped text is simply false, never a broken sheet.
		expect(ruleTruth(evaluate(host, 'LEN(SUBSTITUTE(REPT("a",32767),"a",REPT("b",3000)))>0'))).toBe(false)
	})
})

// The criteria functions over whole columns: a blank-matching criterion counts the column's every blank arithmetically,
// never one by one (a million positions a column, sixteen million over sixteen columns).
describe("criteria over whole columns", () => {
	const host = grid({
		A1: "a",
		A2: "b",
		A3: "a",
		A5: "a",
		A6: "b",
		C1: "done",
		C2: "open",
		C4: "done",
		C5: "open",
		D1: 1,
		D2: 2,
		D3: 3,
		D4: 4,
		D5: 5,
		D6: 6,
		D7: 7
	})
	const ROWS = 1_048_576

	it("count, sum and average as over the used range, the blanks past it counted", () => {
		expect(evaluate(host, 'COUNTIFS($A:$A,"a",$C:$C,"<>done")')).toBe(2)
		expect(evaluate(host, 'COUNTIFS($A$1:$A$10,"a",$C$1:$C$10,"<>done")')).toBe(2)
		expect(evaluate(host, 'COUNTIFS($C:$C,"<>done")')).toBe(ROWS - 2)
		expect(evaluate(host, 'COUNTIFS($C$1:$C$10,"<>done")')).toBe(8)
		expect(evaluate(host, 'COUNTIFS($A:$A,"<>b",$C:$C,"")')).toBe(ROWS - 5)
		expect(evaluate(host, 'COUNTIFS($A$1:$A$10,"<>b",$C$1:$C$10,"")')).toBe(5)
		// Mixed: a pair blanks fail limits the count to its own matches, tested against the blank-accepting one.
		expect(evaluate(host, 'COUNTIFS($A:$A,"<>b",$C:$C,"open")')).toBe(1)
		expect(evaluate(host, 'COUNTIFS($C:$C,"open",$A:$A,"<>b")')).toBe(1)
		expect(evaluate(host, 'SUMIFS($D:$D,$C:$C,"<>done")')).toBe(23)
		expect(evaluate(host, 'SUMIFS($D$1:$D$10,$C$1:$C$10,"<>done")')).toBe(23)
		expect(evaluate(host, 'SUMIFS($D:$D,$A:$A,"<>b",$C:$C,"")')).toBe(10)
		expect(evaluate(host, 'SUMIF($C:$C,"<>done",$D:$D)')).toBe(23)
		expect(evaluate(host, 'AVERAGEIFS($D:$D,$C:$C,"<>done",$A:$A,"a")')).toBe(4)
		expect(evaluate(host, 'AVERAGEIF($C:$C,"",$D:$D)')).toBeCloseTo(16 / 3, 12)
		expect(evaluate(host, 'COUNTIFS($A:$A,"x",$C:$C,"<>done")')).toBe(0)
	})

	it("take sixteen whole columns without running out of room, and quickly", () => {
		expect(evaluate(host, 'COUNTIFS($A:$P,"<>x")')).toBe(16 * ROWS)
		expect(evaluate(host, 'COUNTIFS($A:$P,"<>a",$A:$P,"<>b")')).toBe(16 * ROWS - 5)
		expect(evaluate(host, 'SUMIFS($A:$P,$A:$P,"<>x")')).toBe(28)

		const start = performance.now()

		for (let row = 0; row < 200; row++) evaluate(host, 'COUNTIFS($C:$C,"<>done",$A:$A,$A1)', [row, 4], [0, 4])

		expect(performance.now() - start).toBeLessThan(budget(1_000))
	})
})

// Wildcards in rule formulas (support.microsoft.com "Using wildcard characters in searches"): ? any one character,
// * any run, ~ making the next character literal, case ignored. Matched without backtracking.
describe("wildcards in rule formulas", () => {
	it("match ?, *, ~ and case, and give SEARCH's position", () => {
		const host = grid({ A1: "abc", A2: "ABC", A3: "a*c", A4: "a?c", A5: "axc", A6: "ac", B1: "x~y" })

		expect(evaluate(host, 'COUNTIF(A1:A6,"a?c")')).toBe(5)
		expect(evaluate(host, 'COUNTIF(A1:A6,"a~*c")')).toBe(1)
		expect(evaluate(host, 'COUNTIF(A1:A6,"a~?c")')).toBe(1)
		expect(evaluate(host, 'COUNTIF(A1:A6,"~a?c")')).toBe(5)
		expect(evaluate(host, 'COUNTIF(A1:A6,"A*")')).toBe(6)
		expect(evaluate(host, 'COUNTIF(A1:A6,"<>a*c")')).toBe(0)
		expect(evaluate(host, 'COUNTIF(B1,"x~~y")')).toBe(1)
		expect(evaluate(host, 'MATCH("A~?C",A1:A6,0)')).toBe(4)
		expect(evaluate(host, 'MATCH("*X*",A1:A6,0)')).toBe(5)
		expect(evaluate(host, 'VLOOKUP("a?c",A3:A6,1,FALSE)')).toBe("a*c")
		expect(evaluate(host, 'SEARCH("b?d","abcbxd")')).toBe(4)
		expect(evaluate(host, 'SEARCH("C*X","abcbxd")')).toBe(3)
		expect(evaluate(host, 'SEARCH("~*","a*b")')).toBe(2)
		expect(evaluate(host, 'SEARCH("b*","abcb",3)')).toBe(4)
		expect(evaluate(host, 'SEARCH("?","abc",3)')).toBe(3)
		expect(evaluate(host, 'SEARCH("x?","abc")')).toBe(FormulaError.VALUE)
	})

	it.each([3_000, 30_000])("tell at once that ten stars do not match %i characters", length => {
		const host = grid({ A1: "a".repeat(length) })
		const pattern = `${"*a".repeat(9)}*b`
		const start = performance.now()

		// A containsText rule's formula (conditional.ts impliedFormula), COUNTIF and MATCH.
		expect(evaluate(host, `NOT(ISERROR(SEARCH("${pattern}",A1)))`)).toBe(false)
		expect(evaluate(host, `COUNTIF(A1,"${pattern}")`)).toBe(0)
		expect(evaluate(host, `MATCH("${pattern}",A1:A1,0)`)).toBe(FormulaError.NA)
		expect(evaluate(host, `COUNTIF(A1,"${pattern.slice(0, -1)}")`)).toBe(1)
		expect(performance.now() - start).toBeLessThan(budget(1_000))
	})
})

// A tile's cells evaluated as one pass: a range its rules read for every cell is read once, with the same results.
describe("rule formulas evaluated as one pass", () => {
	const formulas = [
		"COUNTIF($A$1:$A$50,$A1)>1",
		"ISNUMBER(MATCH($A1,$B$1:$B$50,0))",
		"VLOOKUP($A1,$B$1:$C$50,2,FALSE)",
		"SUMPRODUCT(($A$1:$A$50=$A1)*1)",
		'COUNTIF($A$1:$A$50,"<>"&$A1)'
	]

	function cells(): Record<string, Scalar> {
		const values: Record<string, Scalar> = {}

		for (let r = 1; r <= 50; r++) {
			values[`A${String(r)}`] = r % 7 === 0 ? String(r % 5) : r % 5
			values[`B${String(r)}`] = r % 3 === 0 ? `${String(r)}` : r
			values[`C${String(r)}`] = `c${String(r)}`
		}

		return values
	}

	// Each formula over the rows, in a pass or not; and how often each range was walked.
	function run(host: FormulaHost, pass: boolean): { results: Scalar[]; walks: Map<string, number> } {
		const walks = new Map<string, number>()
		const spied: FormulaHost = {
			...host,
			forEach: (ref, visit) => {
				const key = `${String(ref.startRow)}:${String(ref.startCol)}:${String(ref.endRow)}:${String(ref.endCol)}`

				walks.set(key, (walks.get(key) ?? 0) + 1)
				host.forEach(ref, visit)
			}
		}
		const evaluator = new FormulaEvaluator(spied)
		const results: Scalar[] = []
		const all = (): void => {
			for (const formula of formulas) {
				const parsed = parseFormula(formula)

				for (let row = 0; row < 50; row++)
					results.push(evaluator.scalar(evaluator.evaluate(parsed, { sheet: 0, anchorRow: 0, anchorCol: 4, row, col: 4 })))
			}
		}

		if (pass) evaluator.pass(all)
		else all()

		return { results, walks }
	}

	it("gives the results each cell gives alone, reading each range a bounded number of times", () => {
		const host = grid(cells())
		const alone = run(host, false)
		const passed = run(host, true)

		expect(passed.results).toEqual(alone.results)
		// Alone, the ranges are read once per cell or more; in a pass twice for each use made of them (asked, then
		// kept): column A's counts and its array.
		expect(Math.max(...alone.walks.values())).toBeGreaterThanOrEqual(50)
		expect(passed.walks.get("0:0:49:0")).toBe(4)
		expect(passed.walks.get("0:1:49:1")).toBe(2)
		expect(passed.walks.get("0:1:49:2")).toBe(2)
	})

	it("reads what changed in the next pass, on its own sheet and another", () => {
		const values = cells()
		const host = grid(values, {}, { One: 0, Two: 1 })
		const evaluator = new FormulaEvaluator(host)
		const first = (formula: string): Scalar[] =>
			evaluator.pass(() =>
				[0, 1, 2].map(row =>
					evaluator.scalar(evaluator.evaluate(parseFormula(formula), { sheet: 0, anchorRow: 0, anchorCol: 4, row, col: 4 }))
				)
			)

		// Ten cells hold 1, one of them (A21) as text.
		expect(first("COUNTIF($A$1:$A$50,1)")).toEqual([10, 10, 10])
		expect(first("COUNTIF(Two!$A$1:$A$5,1)")).toEqual([0, 0, 0])

		const edited = grid({ ...values, A2: 1, "Two!A1": 1 }, {}, { One: 0, Two: 1 })
		const next = new FormulaEvaluator(edited)
		const again = (formula: string): Scalar[] =>
			next.pass(() =>
				[0, 1, 2].map(row =>
					next.scalar(next.evaluate(parseFormula(formula), { sheet: 0, anchorRow: 0, anchorCol: 4, row, col: 4 }))
				)
			)

		expect(again("COUNTIF($A$1:$A$50,1)")).toEqual([11, 11, 11])
		expect(again("COUNTIF(Two!$A$1:$A$5,1)")).toEqual([1, 1, 1])
	})

	it("keeps nothing past a pass: the host's next answer is read", () => {
		const values: Record<string, Scalar> = { A1: 1, A2: 1, A3: 2 }
		let host = grid(values)
		const evaluator = new FormulaEvaluator({
			value: (sheet, row, col) => host.value(sheet, row, col),
			forEach: (ref, visit) => {
				host.forEach(ref, visit)
			},
			extent: sheet => host.extent(sheet),
			spill: (sheet, row, col) => host.spill(sheet, row, col),
			sheetByName: name => host.sheetByName(name),
			definedName: (name, sheet) => host.definedName(name, sheet),
			today: () => host.today(),
			now: () => host.now(),
			date1904: false
		})
		const counts = (): Scalar[] =>
			evaluator.pass(() =>
				[0, 1, 2].map(row =>
					evaluator.scalar(
						evaluator.evaluate(parseFormula("COUNTIF($A$1:$A$3,1)"), { sheet: 0, anchorRow: 0, anchorCol: 1, row, col: 1 })
					)
				)
			)

		expect(counts()).toEqual([2, 2, 2])

		host = grid({ ...values, A3: 1 })

		expect(counts()).toEqual([3, 3, 3])
	})

	// A range read for one cell (a relative one, or one past what a pass keeps) is let go with the cell, not held to the
	// pass's end with what was made of it.
	it("holds no array read for a single cell until the pass ends", async () => {
		setFlagsFromString("--expose-gc")

		const gc = runInNewContext("gc") as () => void
		const values: Record<string, Scalar> = {}

		for (let r = 1; r <= 50; r++) {
			values[`A${String(r)}`] = r
			values[`B${String(r)}`] = r
		}

		const formulas = [
			"MATCH($A1,B1:B50,0)",
			"VLOOKUP($A1,B1:C50,1,FALSE)",
			// Kept from its second cell on, the next can no longer be: its arrays are each cell's own.
			"MATCH($A1,$D$1:$D$600000,0)",
			"MATCH($A1,$E$1:$E$600000,0)"
		]
		const evaluator = new FormulaEvaluator(grid(values, {}, { One: 0 }, { rows: 700_000, cols: 30 }))
		const read = evaluator.array.bind(evaluator)
		// What the collector let go of while the pass ran, by formula.
		const collected = formulas.map(() => 0)
		const registry = new FinalizationRegistry<number>(at => {
			collected[at] = (collected[at] ?? 0) + 1
		})
		let current = 0

		evaluator.array = value => {
			const array = read(value)

			registry.register(array, current)

			return array
		}

		evaluator.pass(() => {
			for (const [at, formula] of formulas.entries()) {
				const parsed = parseFormula(formula)

				current = at

				for (let row = 0; row < 5; row++)
					evaluator.scalar(evaluator.evaluate(parsed, { sheet: 0, anchorRow: 0, anchorCol: 25, row, col: 25 }))
			}

			gc()
		})

		// The registry reports in tasks of its own.
		for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setTimeout(resolve, 0))

		// Every cell's own array; of the kept range, the first cell's (asked, not yet kept).
		const expected = [5, 5, 1, 5]

		snapshotIfRetained(expected.some((count, at) => (collected[at] ?? 0) < count))
		expect(collected).toEqual(expected)
	})

	it("leaves data validation to see the entry under check", () => {
		const rule: DvRule = {
			ranges: [{ startRow: 0, startCol: 0, endRow: 49, endCol: 0 }],
			type: "custom",
			operator: "between",
			formula1: "COUNTIF($A$1:$A$50,A1)=1",
			formula2: null,
			allowBlank: true,
			hideDropDown: false,
			showInputMessage: false,
			showErrorMessage: true,
			errorStyle: "stop",
			errorTitle: null,
			error: null,
			promptTitle: null,
			prompt: null,
			extended: false
		}
		const host = grid({ A1: "x", A2: "y" })

		expect(meetsValidation(rule, { sheet: 0, row: 2, col: 0 }, "x", host)).toBe(false)
		expect(meetsValidation(rule, { sheet: 0, row: 2, col: 0 }, "z", host)).toBe(true)
		expect(meetsValidation(rule, { sheet: 0, row: 0, col: 0 }, "y", host)).toBe(false)
	})
})

describe("text ordered in rule formulas", () => {
	const host = grid({ A1: "Apfel", A2: "Öl", A3: "Zebra", B1: 1, B2: 2, B3: 3, C1: "Smithers", C2: "Smith-Jones", C3: "Smythe" })

	it("puts accented letters with their base letter, as a sort does", () => {
		expect(evaluate(host, "A2<A3")).toBe(true)
		expect(evaluate(host, "A2>A1")).toBe(true)
		expect(evaluate(host, "A3<=A2")).toBe(false)
		expect(evaluate(host, '"öl"=A2')).toBe(true)
		expect(evaluate(host, '"Ol"=A2')).toBe(false)
		expect(evaluate(host, 'MATCH("Zebra",A1:A3,1)')).toBe(3)
		expect(evaluate(host, 'VLOOKUP("Zebra",A1:B3,2)')).toBe(3)
		expect(evaluate(host, 'COUNTIF(A1:A3,"<Zebra")')).toBe(2)
	})

	// The workbook's engine compares through its collation, and searches a sorted list in the order a sort gives it.
	it("weighs a hyphen in the operators and passes over it in approximate lookups", () => {
		expect(evaluate(host, '"smithers">"Smith-Jones"')).toBe(true)
		expect(evaluate(host, 'MATCH("Smithers",C1:C3,1)')).toBe(1)
		expect(evaluate(host, 'MATCH("Smith-Jones",C1:C3,1)')).toBe(2)
	})
})

describe("INDIRECT of what rule formulas do not read", () => {
	it("asks the workbook's engine for text that may name a table", () => {
		const asked: string[] = []
		const host: FormulaHost = {
			...grid({ A1: "Rates", B1: 7 }, { ITEMS: "One!$B$1" }),
			calculate: formula => {
				asked.push(formula)

				return 6
			}
		}
		const evaluator = new FormulaEvaluator(host)
		const calculated = (formula: string): Scalar =>
			evaluator.scalar(evaluator.calculate(formula, { sheet: 0, anchorRow: 0, anchorCol: 0, row: 0, col: 0 }))

		expect(calculated('SUM(INDIRECT("Rates[Amount]"))')).toBe(6)
		expect(calculated('SUM(INDIRECT(A1&"[Amount]"))')).toBe(6)
		expect(calculated('SUM(INDIRECT("Rates"))')).toBe(6)
		expect(asked).toEqual(['SUM(INDIRECT("Rates[Amount]"))', 'SUM(INDIRECT(A1&"[Amount]"))', 'SUM(INDIRECT("Rates"))'])
		expect(calculated('SUM(INDIRECT("Items"))')).toBe(7)
		expect(calculated('SUM(INDIRECT("B1"))')).toBe(7)
		expect(calculated('INDIRECT("")')).toEqual(FormulaError.REF)
		expect(calculated('INDIRECT("1+1")')).toEqual(FormulaError.REF)
		expect(asked).toHaveLength(3)
	})

	// A dependent dropdown: the engine is not built for it, so what its parent cell names is judged here.
	it("judges text a cell holds that names nothing", () => {
		const rule: DvRule = {
			ranges: [{ startRow: 0, startCol: 1, endRow: 9, endCol: 1 }],
			type: "list",
			operator: "between",
			formula1: "INDIRECT($A1)",
			formula2: null,
			allowBlank: false,
			hideDropDown: false,
			showInputMessage: false,
			showErrorMessage: true,
			errorStyle: "stop",
			errorTitle: null,
			error: null,
			promptTitle: null,
			prompt: null,
			extended: false
		}
		const host = grid({ A1: "Fruit", A2: "Vegetables", A3: "Other [misc]", D1: "Apple", D2: "Pear" }, { FRUIT: "One!$D$1:$D$2" })
		const meets = (row: number, value: string): boolean | null => meetsValidation(rule, { sheet: 0, row, col: 1 }, value, host)

		expect(meets(0, "Pear")).toBe(true)
		expect(meets(0, "Leek")).toBe(false)
		expect(meets(1, "Leek")).toBe(false)
		expect(meets(2, "Leek")).toBe(false)
		expect(evaluate(host, "ISERROR(INDIRECT($A2))")).toBe(true)
	})

	it("has the engine built first where the formula names one", () => {
		const host = grid({}, { ITEMS: "One!$B$1" })
		const engine = (formula: string): boolean => formulaSheets(formula, 0, host).engine

		expect(engine('INDIRECT("Rates[Amount]")')).toBe(true)
		expect(engine('INDIRECT("Rates["&B1&"]")')).toBe(true)
		expect(engine('INDIRECT("Rates")')).toBe(true)
		expect(engine('INDIRECT("Items")')).toBe(false)
		expect(engine('INDIRECT("A1:A3")')).toBe(false)
		expect(engine("INDIRECT(A1)")).toBe(false)
	})
})

describe("spill range references in rule formulas", () => {
	// A1 spills Red, Green, Blue over A1:A3; D1 holds a dynamic array blocked (#SPILL!); C1 a plain value.
	const host = grid(
		{ A1: "Red", A2: "Green", A3: "Blue", A4: "Extra", C1: 1, D1: FormulaError.of("#SPILL!") },
		{},
		{ One: 0 },
		{ rows: 100, cols: 30 },
		{ A1: { rows: 3, cols: 1 }, D1: { rows: 2, cols: 1 } }
	)

	it("read what the array at the cell spills over now, #REF! where it holds none", () => {
		expect(evaluate(host, "COUNTA(_xlfn.ANCHORARRAY($A$1))")).toBe(3)
		expect(evaluate(host, "ROWS(_xlfn.ANCHORARRAY(A1))")).toBe(3)
		expect(evaluate(host, "_xlfn.ANCHORARRAY($C$1)")).toEqual(FormulaError.REF)
		expect(evaluate(host, "_xlfn.ANCHORARRAY($A$1:$A$2)")).toEqual(FormulaError.REF)
		expect(evaluate(host, "_xlfn.ANCHORARRAY($D$1)")).toEqual(FormulaError.of("#SPILL!"))
	})

	it("read an array whose first value is an error as its cells", () => {
		const failing = grid({ A1: FormulaError.NA, A2: 4, A3: 6 }, {}, { One: 0 }, { rows: 100, cols: 30 }, { A1: { rows: 3, cols: 1 } })

		expect(evaluate(failing, "ROWS(_xlfn.ANCHORARRAY($A$1))")).toBe(3)
		expect(evaluate(failing, "COUNT(_xlfn.ANCHORARRAY($A$1))")).toBe(2)
		expect(evaluate(failing, "INDEX(_xlfn.ANCHORARRAY($A$1),3)")).toBe(6)
		expect(evaluate(failing, "_xlfn.ANCHORARRAY($A$1)")).toEqual(FormulaError.NA)
	})

	it("offer and accept a list's items from it", () => {
		const rule: DvRule = {
			ranges: [{ startRow: 0, startCol: 1, endRow: 0, endCol: 1 }],
			type: "list",
			operator: "between",
			formula1: "_xlfn.ANCHORARRAY($A$1)",
			formula2: null,
			allowBlank: false,
			hideDropDown: false,
			showInputMessage: false,
			showErrorMessage: true,
			errorStyle: "stop",
			errorTitle: null,
			error: null,
			promptTitle: null,
			prompt: null,
			extended: false
		}
		const cell = { sheet: 0, row: 0, col: 1 }
		const items = listItems(rule, cell, host, (sheet, row, col) => {
			const text = String(host.value(sheet, row, col))

			return { text, input: text }
		})

		expect(items?.map(item => item.text)).toEqual(["Red", "Green", "Blue"])
		expect(meetsValidation(rule, cell, "green", host)).toBe(true)
		expect(meetsValidation(rule, cell, "Extra", host)).toBe(false)
	})
})

function custom(formula: string): DvRule {
	return {
		ranges: [{ startRow: 0, startCol: 0, endRow: 49, endCol: 0 }],
		type: "custom",
		operator: "between",
		formula1: formula,
		formula2: null,
		allowBlank: true,
		hideDropDown: false,
		showInputMessage: false,
		showErrorMessage: true,
		errorStyle: "stop",
		errorTitle: null,
		error: null,
		promptTitle: null,
		prompt: null,
		extended: false
	}
}

// A parameter that takes one value, given several, is calculated for each (array formulas), as the workbook's engine has
// the same formulas.
describe("single-value parameters given an array", () => {
	const host = grid(
		{
			A1: "red apple",
			A2: "green pear",
			A3: "blue plum",
			A4: "stone",
			B1: 1,
			B2: 2,
			B3: 2,
			B4: 4,
			C1: "x",
			C2: "y",
			C3: "x",
			C4: "y",
			F1: "apple",
			F2: "pear",
			F3: "plum"
		},
		{},
		{ One: 0 },
		{ rows: 4, cols: 6 }
	)
	const down = (formula: string): Scalar[] => [0, 1, 2, 3].map(row => evaluate(host, formula, [row, 9], [0, 9]))

	it("finds any word of a list, by SEARCH, FIND and COUNTIF", () => {
		const expected = [true, true, true, false]

		expect(down("SUMPRODUCT(--ISNUMBER(SEARCH($F$1:$F$3,$A1)))>0")).toEqual(expected)
		expect(down("OR(ISNUMBER(FIND($F$1:$F$3,$A1)))")).toEqual(expected)
		expect(down('SUM(COUNTIF($A1,"*"&$F$1:$F$3&"*"))>0')).toEqual(expected)
		expect(down('COUNT(SEARCH({"apple","plum"},$A1))>0')).toEqual([true, false, true, false])
		expect(
			["a pear", "a stone"].map(value =>
				meetsValidation(custom("OR(ISNUMBER(SEARCH($F$1:$F$3,A1)))"), { sheet: 0, row: 5, col: 0 }, value, host)
			)
		).toEqual([true, false])
	})

	it("chooses by each condition, blanks as 0 and errors in their own place", () => {
		expect(down("$B1=MAX(IF($C$1:$C$4=$C1,$B$1:$B$4))")).toEqual([false, false, true, true])
		expect(evaluate(host, "SUM(IF($B$1:$B$4=2,1,0))")).toBe(2)
		expect(evaluate(host, "SUM(IF($B$1:$B$4=2,10,$B$1:$B$4))")).toBe(25)
		expect(evaluate(host, "MIN(IF({TRUE,FALSE},$B$2,$Z$9))")).toBe(0)
		expect(evaluate(host, "COUNT(IF({1,#N/A,1},5))")).toBe(2)
		expect(evaluate(host, "SUM(IFS($B$1:$B$4=2,1,$B$1:$B$4=4,10,TRUE,100))")).toBe(112)
		// A whole column's blank rest at once.
		expect(evaluate(host, 'SUM(IF($C:$C="y",$B:$B))')).toBe(6)
		expect(evaluate(host, 'SUM(IF($C:$C="",1,0))')).toBe(1_048_576 - 4)
		expect(evaluate(host, 'VLOOKUP("y",CHOOSE({1,2},$C$1:$C$4,$B$1:$B$4),2,FALSE)')).toBe(2)
	})

	it("keeps IF of one condition lazy and its branch a reference", () => {
		const rule = { ...custom('IF($C$1="x",$F$1:$F$3,WEBSERVICE("x"))'), type: "list" as const }
		const items = listItems(rule, { sheet: 0, row: 0, col: 9 }, host, (sheet, row, col) => {
			const text = `${String(row)}:${String(col)} ${String(host.value(sheet, row, col))}`

			return { text, input: text }
		})

		expect(items?.map(item => item.text)).toEqual(["0:5 apple", "1:5 pear", "2:5 plum"])
		expect(evaluate(host, 'ROWS(IFS($C$1="x",$F$1:$F$3,TRUE,WEBSERVICE("x")))')).toBe(3)
	})

	it("counts, sums and looks up each criterion and key", () => {
		expect(evaluate(host, "SUMPRODUCT(COUNTIF($B$1:$B$4,$B$1:$B$4))")).toBe(6)
		expect(evaluate(host, "SUMPRODUCT(1/COUNTIF($B$1:$B$4,$B$1:$B$4))")).toBe(3)
		expect(evaluate(host, 'SUM(COUNTIFS($C$1:$C$4,{"x","y"},$B$1:$B$4,">1"))')).toBe(3)
		expect(evaluate(host, 'SUM(SUMIF($C$1:$C$4,{"x","y"},$B$1:$B$4))')).toBe(9)
		expect(evaluate(host, 'MAX(SUMIFS($B$1:$B$4,$C$1:$C$4,{"x","y"}))')).toBe(6)
		expect(evaluate(host, 'MAX(AVERAGEIF($C$1:$C$4,{"x","y"},$B$1:$B$4))')).toBe(3)
		expect(evaluate(host, "SUMPRODUCT(--ISNUMBER(MATCH($F$1:$F$3,$F$1:$F$4,0)))")).toBe(3)
		expect(evaluate(host, 'SUM(VLOOKUP({"apple","plum"},$F$1:$F$3,1,FALSE)="plum")')).toBe(0)
		expect(evaluate(host, 'SUMPRODUCT(--(VLOOKUP({"apple","plum"},$F$1:$F$3,1,FALSE)="plum"))')).toBe(1)
		expect(evaluate(host, "SUM(LARGE($B$1:$B$4,{1,2}))")).toBe(6)
	})

	it("takes text, rows, columns and dates apart", () => {
		expect(evaluate(host, 'SUM(MID("123",ROW($A$1:$A$3),1)*1)')).toBe(6)
		expect(evaluate(host, 'SUM(MID("1234",ROW(INDIRECT("1:"&LEN("1234"))),1)*1)')).toBe(10)
		expect(evaluate(host, "MAX(($B$1:$B$4>0)*ROW($B$1:$B$4))")).toBe(4)
		expect(evaluate(host, "ROWS(ROW($B$2:$D$4))*10+COLUMNS(ROW($B$2:$D$4))")).toBe(31)
		expect(evaluate(host, "SUM(COLUMN($B$2:$D$4))")).toBe(9)
		expect(evaluate(host, "ROW($B$3)")).toBe(3)
		expect(evaluate(host, "COLUMN($B:$B)")).toBe(2)
		expect(evaluate(host, 'SUM(LEN(LEFT("abc",{1,2})))')).toBe(3)
		expect(evaluate(host, "SUM(ROUND({1.25,2.35},{0,1}))")).toBeCloseTo(3.4, 12)
		expect(evaluate(host, "SUM(WEEKDAY({45000,45001}))")).toBe(4 + 5)
		// Of more than an array holds, the first alone: the others are not guessed.
		expect(evaluate(host, "ROW($A:$A)")).toBe(1)
		expect(evaluate(host, "ROW($A:$A)=1")).toBe(true)
		expect(evaluate(host, "ROWS(ROW($A:$A))")).toBe(1_048_576)
		expect(() => evaluate(host, 'MAX(($A:$A<>"")*ROW($A:$A))')).toThrow(Unsupported)
		expect(() => evaluate(host, "SUM(ROW($A:$A)*COLUMN($1:$1))")).toThrow(Unsupported)
	})

	it("takes the first cell of a reference in N and T, and each value of an array", () => {
		expect(evaluate(host, "SUMPRODUCT(N($B$1:$B$4>1))")).toBe(3)
		expect(evaluate(host, "SUM(N({1,2,3}))")).toBe(6)
		expect(evaluate(host, 'SUM(LEN(T({"a","bb",3})))')).toBe(3)
		expect(evaluate(host, "SUM(N($B$2:$B$4))")).toBe(2)
		expect(evaluate(host, "LEN(T($A$1:$A$4))")).toBe(9)
		expect(evaluate(host, "SUM(N(OFFSET($B$1,{1},0)))")).toBe(2)
	})

	it("looks many keys up in a long range at once, and refuses work without end", () => {
		const many: Record<string, Scalar> = {}

		for (let r = 1; r <= 5_000; r++) many[`A${String(r)}`] = `k${String(r % 1_000)}`

		const long = grid(many, {}, { One: 0 }, { rows: 5_000, cols: 1 })
		const start = performance.now()

		expect(evaluate(long, "SUMPRODUCT(1/COUNTIF($A$1:$A$5000,$A$1:$A$5000))")).toBeCloseTo(1_000, 6)
		expect(evaluate(long, "SUMPRODUCT(--ISNUMBER(MATCH($A$1:$A$5000,$A$1:$A$5000,0)))")).toBe(5_000)
		expect(evaluate(long, "SUMPRODUCT(COUNTIFS($A$1:$A$5000,$A$1:$A$5000))")).toBe(25_000)
		expect(performance.now() - start).toBeLessThan(budget(1_000))
		expect(() => evaluate(long, 'SUM(COUNTIF($A$1:$A$5000,"*"&$A$1:$A$5000&"*"))')).toThrow(Unsupported)
	})
})

describe("criteria over mixed cells", () => {
	const NA = FormulaError.NA
	const host = grid({ A1: 5, A2: "5", A3: 7, A4: NA, A5: 5, A6: 9, B1: 1, B2: 2, B3: 2, B4: 4, B5: 3, B6: 9, D1: 0, D2: "0" })

	it("match a number and the text reading as it alike, whatever the criterion is given as", () => {
		expect(evaluate(host, "COUNTIF($A$1:$A$6,5)")).toBe(3)
		expect(evaluate(host, "COUNTIF($A$1:$A$6,A1)")).toBe(3)
		expect(evaluate(host, 'COUNTIF($A$1:$A$6,"5")')).toBe(3)
		expect(evaluate(host, 'COUNTIF($A$1:$A$6,"<>5")')).toBe(3)
		expect(evaluate(host, "SUMIF($A$1:$A$6,5,$B$1:$B$6)")).toBe(6)
		expect(evaluate(host, "COUNTIFS($A$1:$A$6,5,$B$1:$B$6,2)")).toBe(1)
		// A blank criterion is 0.
		expect(evaluate(host, "COUNTIF($D$1:$D$3,$E$1)")).toBe(2)
		expect(evaluate(host, 'COUNTIF($A$1:$A$6,">=5")')).toBe(4)
		expect(meetsValidation(custom("COUNTIF($A:$A,A1)=1"), { sheet: 0, row: 8, col: 0 }, 7, host)).toBe(false)
		expect(meetsValidation(custom("COUNTIF($A:$A,A1)=1"), { sheet: 0, row: 8, col: 0 }, 8, host)).toBe(true)
	})

	it("give the first error among the cells they add up", () => {
		expect(evaluate(host, "SUMIF($B$1:$B$6,4,$A$1:$A$6)")).toBe(NA)
		expect(evaluate(host, 'SUMIF($B$1:$B$6,">0",$A$1:$A$6)')).toBe(NA)
		expect(evaluate(host, "SUMIFS($A$1:$A$6,$B$1:$B$6,4)")).toBe(NA)
		expect(evaluate(host, "AVERAGEIF($B$1:$B$6,4,$A$1:$A$6)")).toBe(NA)
		expect(evaluate(host, "AVERAGEIFS($A$1:$A$6,$B$1:$B$6,4)")).toBe(NA)
		// An error where the criteria do not hold is none of theirs.
		expect(evaluate(host, "SUMIF($B$1:$B$6,2,$A$1:$A$6)")).toBe(7)
		expect(evaluate(host, "AVERAGEIF($B$1:$B$6,3,$A$1:$A$6)")).toBe(5)
	})

	it("leave an error out by name, and take other text after # as text", () => {
		const text = grid({ A1: "#1 first", A2: FormulaError.VALUE, A3: "x" })

		expect(evaluate(host, 'SUMIF($A$1:$A$6,"<>#N/A")')).toBe(26)
		expect(evaluate(host, 'SUMIFS($A$1:$A$6,$A$1:$A$6,"<>#N/A",$B$1:$B$6,">2")')).toBe(14)
		expect(evaluate(host, 'COUNTIF($A$1:$A$6,"<>#N/A")')).toBe(5)
		expect(evaluate(host, 'COUNTIF($A$1:$A$6,"#n/a")')).toBe(1)
		expect(evaluate(text, 'COUNTIF($A$1:$A$3,"#1 first")')).toBe(1)
		expect(evaluate(text, 'COUNTIF($A$1:$A$3,"<>#1 first")')).toBe(2)
	})
})

describe("approximate lookups", () => {
	it("skip what the key does not compare with, as the workbook's engine does", () => {
		const gaps = { G1: 1, G3: 3, G6: 9, H1: 10, H3: 30, H6: 90 }
		const host = grid(
			{ ...gaps, J1: "Date", J2: 10, J3: 20, J5: 40, J6: FormulaError.NA, J7: 60 },
			{},
			{ One: 0 },
			{ rows: 40, cols: 10 }
		)

		expect(evaluate(host, "MATCH(9.99E+307,$G:$G)")).toBe(6)
		expect(evaluate(host, "MATCH(9.99E+307,$G$1:$G$6)")).toBe(6)
		expect(evaluate(host, "VLOOKUP(9,$G$1:$H$6,2)")).toBe(90)
		expect(evaluate(host, "VLOOKUP(8,$G$1:$H$6,2)")).toBe(30)
		expect(evaluate(host, 'MATCH(45,{1,2,"a","b",40,50})')).toBe(5)
		expect(evaluate(host, 'HLOOKUP(45,{1,2,"a","b",40,50},1)')).toBe(40)
		expect(evaluate(host, 'MATCH(3,{9,"a","b",5,2,1},-1)')).toBe(4)
		expect(evaluate(host, "MATCH(9.99E+307,$J:$J)")).toBe(7)
		expect(evaluate(host, "MATCH(5,$J:$J)")).toBe(FormulaError.NA)
		expect(evaluate(host, "MATCH({3,3},{1,3,3,3,5})")).toBe(4)
		expect(evaluate(host, "MATCH($Z$1,$G$1:$G$6)")).toBe(FormulaError.NA)
	})
})

describe("text in rule formulas", () => {
	it("gives SEARCH's place in the text as it is written, without regard to case", () => {
		const host = grid({ A1: "Hauptstraße 5", A2: "ΟΔΟΣΑ", A3: "ας", A4: "МОСКВА", A5: "Éclair" })

		expect(evaluate(host, 'SEARCH(" ","Straße 5")')).toBe(7)
		expect(evaluate(host, 'SEARCH("5",A1)')).toBe(13)
		expect(evaluate(host, 'SEARCH("S",A1,11)')).toBe(FormulaError.VALUE)
		expect(evaluate(host, 'SEARCH("ß",A1)')).toBe(10)
		expect(evaluate(host, 'MID(A1,SEARCH(" ",A1)+1,9)="5"')).toBe(true)
		expect(evaluate(host, 'SEARCH("ΟΔΟΣ",A2)')).toBe(1)
		expect(evaluate(host, 'SEARCH("σ",A3)')).toBe(2)
		expect(evaluate(host, 'SEARCH("ква",A4)')).toBe(4)
		expect(evaluate(host, 'SEARCH("éc",A5)')).toBe(1)
	})

	it("orders text as the workbook's engine does, accented letters beside their own", () => {
		const host = grid({ A1: "Äpfel", A2: "Apfel", A3: "Zug", A4: "Éclair", B1: "Adler", B2: "Ägidius", B3: "Zander" })

		expect(evaluate(host, 'A1<"M"')).toBe(true)
		expect(evaluate(host, 'A4<"F"')).toBe(true)
		expect(evaluate(host, '"é"<"z"')).toBe(true)
		expect(evaluate(host, '"_a"<"a"')).toBe(true)
		expect(evaluate(host, '"a-b"<"ab"')).toBe(true)
		expect(evaluate(host, 'COUNTIF(A1:A4,"<m")')).toBe(3)
		expect(evaluate(host, "MATCH(B2,B1:B3,1)")).toBe(2)
		// Equal as before: case alone, not accents, and texts the collation cannot tell apart stay apart.
		expect(evaluate(host, '"É"="é"')).toBe(true)
		expect(evaluate(host, '"e"="é"')).toBe(false)
		expect(evaluate(host, '"e\u0301"="\u00e9"')).toBe(false)
	})

	it("gives #REF! for INDIRECT to a sheet the workbook lacks", () => {
		const host = grid({ A1: "One", A2: "Gone", "Two!A1": 4 }, { FAR: "Gone!$A$1" }, { One: 0, Two: 1 })
		const missing = (row: number): Scalar => evaluate(host, 'ISERROR(INDIRECT("\'"&$A1&"\'!A1"))', [row, 1], [0, 1])

		expect([0, 1].map(missing)).toEqual([false, true])
		expect(evaluate(host, "INDIRECT(\"'Nope'!A1\")")).toBe(FormulaError.REF)
		expect(evaluate(host, 'INDIRECT("Nope!A1:B2")')).toBe(FormulaError.REF)
		expect(evaluate(host, 'INDIRECT("Nope!Name")')).toBe(FormulaError.REF)
		expect(evaluate(host, 'IFERROR(INDIRECT("Nope!A1"),7)')).toBe(7)
		expect(evaluate(host, 'INDIRECT("two!A1")')).toBe(4)
		expect(() => evaluate(host, 'INDIRECT("Far")')).toThrow(Unsupported)
		expect(meetsValidation(custom('ISERROR(INDIRECT("\'"&A1&"\'!A1"))'), { sheet: 0, row: 4, col: 0 }, "Gone", host)).toBe(true)
	})
})

describe("dates, times and grouped numbers held as text", () => {
	const DE: SheetLocale = { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" }
	const read = (locale: SheetLocale | undefined, date1904: DateBase = false): FormulaHost["numberOfText"] =>
		textNumbers(locale, () => Date.UTC(2026, 5, 1, 12), date1904)
	const cells = { A1: "2024-01-05", A2: "$1,000", A3: "12:30", A4: "stone", A5: "1/5/2024 12:00", A6: "", B1: 1.5, B2: 1.234 }

	it("count as numbers where a formula needs one, as in a cell", () => {
		const host: FormulaHost = { ...grid(cells), numberOfText: read(undefined) }

		expect(evaluate(host, "A1+0")).toBe(45_296)
		expect(evaluate(host, "--A1")).toBe(45_296)
		expect(evaluate(host, "VALUE(A1)")).toBe(45_296)
		expect(evaluate(host, "VALUE(A2)")).toBe(1_000)
		expect(evaluate(host, "VALUE(A3)")).toBeCloseTo(12.5 / 24, 12)
		expect(evaluate(host, "A5*1")).toBe(45_296.5)
		expect(evaluate(host, "WEEKDAY(A1)")).toBe(6)
		expect(evaluate(host, "YEAR(A1)")).toBe(2024)
		expect(evaluate(host, 'TEXT(A1,"yyyy")')).toBe("2024")
		expect(evaluate(host, 'SUM("1,000",1)')).toBe(1_001)
		expect(evaluate(host, 'COUNT("1/5/2024","x")')).toBe(1)
		expect(evaluate(host, '"2/29/1900"+0')).toBe(60)
		// Words and empty text are none, and text compares as text.
		expect(evaluate(host, "VALUE(A4)")).toBe(FormulaError.VALUE)
		expect(evaluate(host, "A6+1")).toBe(FormulaError.VALUE)
		expect(evaluate(host, "A1<TODAY()")).toBe(false)
		expect(evaluate(host, "COUNTIF(A1:A6,45296)")).toBe(1)
	})

	const german = (values: Record<string, Scalar>): FormulaHost => ({
		...grid(values),
		numberOfText: read(DE),
		numFmtLocale: { ...NUMFMT_EN_US, decimal: DE.decimal, group: DE.group }
	})

	it("read in the workbook's locale and date system", () => {
		const host = german({ ...cells, C1: "5.1.2024", C2: "1.234,5", C3: "1.234" })

		expect(evaluate(host, "C1+0")).toBe(45_296)
		expect(evaluate(host, "C2+0")).toBe(1_234.5)
		expect(evaluate(host, "C3+0")).toBe(1_234)
		expect(evaluate(host, "VALUE(B2)")).toBe(1.234)
		expect(evaluate({ ...grid(cells), date1904: true, numberOfText: read(undefined, true) }, "A1+0")).toBe(45_296 - 1_462)

		// An OpenDocument workbook counts from 1899-12-30, without a 1900-02-29.
		const plain: FormulaHost = { ...grid({ A1: "1900-01-01" }), date1904: ISO_1900, numberOfText: read(undefined, ISO_1900) }

		expect(evaluate(plain, "A1+0")).toBe(2)
		expect(evaluate(plain, '"2/29/1900"+0')).toBe(FormulaError.VALUE)
	})

	it("read back the numbers a formula wrote as text, whatever their digits", () => {
		const host = german({ A1: 1.5, A2: 24.12, A3: 12.345, A4: 1.234, A5: 1_234.5, A6: 1e-12 })

		expect(evaluate(host, "LEFT(A1,3)*2")).toBe(3)

		for (const row of [1, 2, 3, 4, 5, 6]) {
			const cell = `A${String(row)}`
			const value = host.value(0, row - 1, 0)

			for (const formula of [
				`(${cell}&"")+0`,
				`SUBSTITUTE(${cell}," ","")*1`,
				`VALUE(CONCATENATE(${cell}))`,
				`VALUE(MID(${cell},1,99))`
			])
				expect(evaluate(host, formula), formula).toBe(value)
		}

		expect(evaluate(host, 'VALUE(TEXT(A3,"0.000"))')).toBe(12.345)
		expect(evaluate(host, 'VALUE(TEXT(A5,"#,##0.00"))')).toBe(1_234.5)
		expect(evaluate(host, 'A3&""')).toBe("12,345")
		expect(evaluate(grid({ A3: 12.345 }), 'A3&""')).toBe("12.345")
		expect(
			[12.345, 2000].map(value => meetsValidation(custom('SUBSTITUTE(A1," ","")*1>100'), { sheet: 0, row: 8, col: 0 }, value, host))
		).toEqual([false, true])
	})

	it("count in a criterion a formula put together", () => {
		const host = german({ A1: 12.345, A2: 12.5, A3: 2000, A4: "12,345", A5: "12.345", A6: 45_296, A7: "5.1.2024" })

		expect(evaluate(host, 'COUNTIF($A$1:$A$3,">"&A1)')).toBe(2)
		expect(evaluate(host, 'COUNTIF($A$1:$A$3,"<="&A2)')).toBe(2)
		// A number, and the text spelled as the criterion.
		expect(evaluate(host, 'COUNTIF($A$1:$A$4,A1&"")')).toBe(2)
		expect(evaluate(host, 'COUNTIF($A$1:$A$4,"<>"&A1)')).toBe(2)
		expect(evaluate(host, "COUNTIF($A$1:$A$7,A4)")).toBe(3)
		expect(evaluate(host, "COUNTIF($A$1:$A$7,A7)")).toBe(2)
		// As the file has it.
		expect(evaluate(host, 'COUNTIF($A$1:$A$3,"<12.4")')).toBe(1)
	})

	it.each<[string, (values: Record<string, Scalar>) => FormulaHost, [number, string][]]>([
		[
			"a German",
			german,
			[
				[12.5, "12,5"],
				[1_234.5, "1.234,5"],
				[45_296, "5.1.2024"],
				[12.345, "12,345"]
			]
		],
		[
			"an American",
			values => ({ ...grid(values), numberOfText: read(undefined) }),
			[
				[1_000, "1,000"],
				[45_296, "1/5/2024"],
				[45_296, "5 Jan 2024"]
			]
		]
	])("are twins of the number they read as in %s workbook, whichever of the two is asked for", (_name, open, twins) => {
		for (const [number, text] of twins) {
			const host = open({
				...Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`A${String(index + 4)}`, `word ${String(index)}`])),
				A1: number,
				A2: text,
				A3: number + 1,
				B1: 1,
				B2: 2,
				B3: 4
			})
			const evaluator = new FormulaEvaluator(host)

			for (const [formula, expected] of [
				["COUNTIF($A$1:$A$20,$A1)", [2, 2, 1]],
				['COUNTIF($A$1:$A$20,"<>"&$A1)', [18, 18, 19]],
				['COUNTIFS($A$1:$A$20,$A1,$B$1:$B$20,">0")', [2, 2, 1]],
				["SUMIF($A$1:$A$20,$A1,$B$1:$B$20)", [3, 3, 4]]
			] as const) {
				const all = (): Scalar[] =>
					[0, 1, 2, 0, 1, 2].map(row =>
						evaluator.scalar(evaluator.evaluate(formula, { sheet: 0, anchorRow: 0, anchorCol: 9, row, col: 9 }))
					)

				expect(all(), `${formula} ${text}`).toEqual([...expected, ...expected])
				expect(evaluator.pass(all), `${formula} ${text}`).toEqual([...expected, ...expected])
			}

			expect(meetsValidation(custom("COUNTIF($A:$A,A1)=1"), { sheet: 0, row: 30, col: 0 }, number, host)).toBe(false)
			expect(meetsValidation(custom("COUNTIF($A:$A,A1)=1"), { sheet: 0, row: 30, col: 0 }, text, host)).toBe(false)
		}
	})
})

// What a pass keeps of a range for the aggregates and criteria functions: each range read a bounded number of times, the
// results those of each cell alone.
describe("aggregates and criteria in one pass", () => {
	const ROWS = 50
	const values: Record<string, Scalar> = {}

	for (let r = 1; r <= ROWS; r++) {
		values[`A${String(r)}`] = r % 7 === 0 ? String(r % 5) : r % 5
		values[`B${String(r)}`] = r % 4 === 0 ? "Done" : r % 4 === 1 ? "done" : r % 11 === 0 ? null : "open"
		values[`C${String(r)}`] = r / 10
		values[`D${String(r)}`] = r === 30 ? FormulaError.NA : r / 3
	}

	const host = grid(values, {}, { One: 0 }, { rows: ROWS, cols: 5 })

	function run(formula: string, pass: boolean): { results: Scalar[]; walks: number } {
		let walks = 0
		const evaluator = new FormulaEvaluator({
			...host,
			forEach: (ref, visit) => {
				if (ref.endRow > ref.startRow) walks++

				host.forEach(ref, visit)
			}
		})
		const parsed = parseFormula(formula)
		const results: Scalar[] = []
		const all = (): void => {
			for (let row = 0; row < ROWS; row++)
				results.push(evaluator.scalar(evaluator.evaluate(parsed, { sheet: 0, anchorRow: 0, anchorCol: 9, row, col: 9 })))
		}

		if (pass) evaluator.pass(all)
		else all()

		return { results, walks }
	}

	// Each formula and the most walks its ranges may take over the fifty cells.
	it.each([
		["$C1=MAX($C$1:$C$50)", 2],
		["$C1>AVERAGE($C$1:$C$50)", 2],
		["$C1-MIN($C$1:$C$50)-MAX($C$1:$C$50)-SUM($C$1:$C$50)", 2],
		["$C1+SUM($D$1:$D$50)", 2],
		["COUNT($D$1:$D$50)+COUNTA($B$1:$B$50)+$C1", 4],
		["$C1>MEDIAN($C$1:$C$50)", 2],
		["LARGE($C$1:$C$50,$A1+1)+SMALL($C$1:$C$50,2)", 2],
		["COUNTIFS($A$1:$A$50,$A1,$B$1:$B$50,$B1)", 4],
		['COUNTIFS($A$1:$A$50,$A1,$B$1:$B$50,"<>done",$C$1:$C$50,">"&$C1)', 6],
		["SUMIF($A$1:$A$50,$A1,$C$1:$C$50)", 3],
		["SUMIF($A$1:$A$50,$A1,$C$2)", 3],
		["SUMIF($A$1:$A$50,$A1,$D$1:$D$50)", 3],
		["SUMIFS($C$1:$C$50,$A$1:$A$50,$A1,$B$1:$B$50,$B1)", 5],
		["AVERAGEIF($A$1:$A$50,$A1,$C$1:$C$50)", 3],
		["AVERAGEIFS($C$1:$C$50,$B$1:$B$50,$B1,$A$1:$A$50,$A1)", 5],
		['SUMIFS($C$1:$C$50,$B$1:$B$50,"<>done")+$C1', 4]
	])("%s reads its ranges at most %i times", (formula, most) => {
		const alone = run(formula, false)
		const passed = run(formula, true)

		expect(passed.results).toEqual(alone.results)
		expect(alone.walks).toBeGreaterThanOrEqual(ROWS)
		expect(passed.walks).toBeLessThanOrEqual(most)
	})

	it.each([
		['COUNTIF($C$1:$C$50,">"&$C1)', 2],
		['COUNTIF($A$1:$A$50,"<="&$A1)', 2],
		['COUNTIFS($B$1:$B$50,"<"&$B1)', 2],
		// What reads nothing of the cell's own is calculated for two cells of the pass at most.
		['SUMPRODUCT(($B$1:$B$50=$B1)*(COUNTIF($C$1:$C$50,"<"&$C$1:$C$50)=0))', 6],
		['SUMPRODUCT(($A$1:$A$50=$A1)/COUNTIFS($A$1:$A$50,$A$1:$A$50,$B$1:$B$50,$B$1:$B$50&"*"))', 210]
	])("%s orders its range once, in at most %i walks", (formula, most) => {
		const passed = run(formula, true)

		expect(passed.results).toEqual(run(formula, false).results)
		expect(passed.walks).toBeLessThanOrEqual(most)
	})

	it("counts by order as cell by cell, ties, blanks, other types and accents included", () => {
		const list: Scalar[] = ["b", "Ä", "a", null, "B", 3, "3", true, "é", "e", 3, -1, FormulaError.NA, "", "ß", "ss", 2.5, "zz", "Z"]
		const mixed = grid(Object.fromEntries(list.map((value, index) => [`A${String(index + 1)}`, value])))
		const evaluator = new FormulaEvaluator(mixed)

		for (const op of ["<", "<=", ">", ">="]) {
			const formula = parseFormula(`COUNTIF($A$1:$A$20,"${op}"&IF(ISERROR($A1),"m",$A1))`)
			const all = (): Scalar[] =>
				list.map((_, row) => evaluator.scalar(evaluator.evaluate(formula, { sheet: 0, anchorRow: 0, anchorCol: 9, row, col: 9 })))

			expect(evaluator.pass(all), op).toEqual(all())
		}
	})

	it("walks a range that grows with the row for each row alone, not indexing it for the row's other cells", () => {
		let reads = 0
		const evaluator = new FormulaEvaluator({
			...host,
			value: (sheet, row, col) => {
				reads++

				return host.value(sheet, row, col)
			}
		})
		const formula = parseFormula("COUNTIFS($A$1:$A1,$A1,$B$1:$B1,$B1)>1")

		evaluator.pass(() => {
			for (let row = 0; row < ROWS; row++)
				for (let col = 9; col < 13; col++) evaluator.evaluate(formula, { sheet: 0, anchorRow: 0, anchorCol: 9, row, col })
		})

		// The criteria's own two cells.
		expect(reads).toBe(ROWS * 4 * 2)
	})

	it.each([
		["COUNTIF($A$1:$A$50,A1:A50)>1", 50, 2],
		["IF(ISNUMBER(MATCH(A1:A50,$A$1:$A$50,0)),SUMIF($A$1:$A$50,A1:A50,$C$1:$C$50),-A1:A50)", 400, 8],
		["IFERROR(VLOOKUP(A1:A50,$A$1:$C$50,3,FALSE),0)+LEN(LEFT(B1:B50,{1,2}))", 200, 4]
	])("%s reads what its first cell needs, not the range it takes one value from", (formula, most, walked) => {
		let reads = 0
		let walks = 0
		const evaluator = new FormulaEvaluator({
			...host,
			value: (sheet, row, col) => {
				reads++

				return host.value(sheet, row, col)
			},
			forEach: (ref, visit) => {
				walks++
				host.forEach(ref, visit)
			}
		})
		const single = formula.replace(/([AB])1:\1\d+/gu, (_range, col: string) => `${col}1`)
		const at = (row: number) => ({ sheet: 0, anchorRow: 0, anchorCol: 9, row, col: 9 })

		evaluator.pass(() => {
			for (let row = 0; row < ROWS; row++)
				expect(evaluator.scalar(evaluator.calculate(formula, at(row)))).toBe(evaluate(host, single, [row, 9], [0, 9]))
		})

		expect(reads).toBeLessThanOrEqual(most)
		expect(walks).toBeLessThanOrEqual(walked)
	})

	it("keeps no call that reads a name moving with the cell by its text", () => {
		const named = grid({ A1: 1, A2: 2, A3: 3, A4: 4, A5: 5 }, { REL: "One!$A1" })
		const evaluator = new FormulaEvaluator(named)

		for (const formula of ['INDIRECT("Rel")+0', 'SUM(INDIRECT("Rel"))', 'IF(TRUE,INDIRECT("Rel"))'])
			expect(
				evaluator.pass(() =>
					[0, 1, 2, 3, 4].map(row =>
						evaluator.scalar(evaluator.calculate(formula, { sheet: 0, anchorRow: 0, anchorCol: 9, row, col: 9 }))
					)
				),
				formula
			).toEqual([1, 2, 3, 4, 5])
	})

	it("sorts a computed array once for all the places asked of it", () => {
		const many: Record<string, Scalar> = {}

		for (let r = 1; r <= 2_000; r++) {
			many[`B${String(r)}`] = (r * 7919) % 2_000
			many[`C${String(r)}`] = r % 20
		}

		const long = grid(many, {}, { One: 0 }, { rows: 2_000, cols: 3 })
		const evaluator = new FormulaEvaluator(long)
		const formula = parseFormula("SUMPRODUCT(LARGE(($C$1:$C$2000=$C1)*$B$1:$B$2000,ROW($1:$1000)))")
		const start = performance.now()
		const sums = evaluator.pass(() =>
			Array.from({ length: 64 }, (_, row) =>
				evaluator.scalar(evaluator.evaluate(formula, { sheet: 0, anchorRow: 0, anchorCol: 9, row, col: 9 }))
			)
		)

		expect(performance.now() - start).toBeLessThan(budget(2_000))

		for (const [row, sum] of sums.entries()) {
			let expected = 0

			for (let r = 1; r <= 2_000; r++) if (r % 20 === (row + 1) % 20) expected += (r * 7919) % 2_000

			expect(sum).toBe(expected)
		}
	})

	it("reads a text as a number once in a pass, for a range that grows with the row too", () => {
		const dates: Record<string, Scalar> = {}

		for (let r = 1; r <= 400; r++) dates[`A${String(r)}`] = `2024-01-${String((r % 28) + 1).padStart(2, "0")}`

		const read = vi.fn(textNumbers())
		const evaluator = new FormulaEvaluator({ ...grid(dates, {}, { One: 0 }, { rows: 400, cols: 3 }), numberOfText: read })
		const counts = evaluator.pass(() =>
			Array.from({ length: 64 }, (_, row) =>
				evaluator.scalar(
					evaluator.evaluate("COUNTIF($A$1:$A1,$A1)", { sheet: 0, anchorRow: 0, anchorCol: 9, row: 300 + row, col: 9 })
				)
			)
		)

		expect(counts).toEqual(Array.from({ length: 64 }, (_, row) => Math.floor((300 + row) / 28) + 1))
		expect(read).toHaveBeenCalledTimes(28)
	})

	it("bounds what the lifted functions of one pass walk together, and names the formula given up on", () => {
		const many: Record<string, Scalar> = {}

		for (let r = 1; r <= 1_000; r++) many[`A${String(r)}`] = `k${String(r)}`

		const refused = new Set<string>()
		const calculated = vi.fn()
		const evaluator = new FormulaEvaluator({
			...grid(many, {}, { One: 0 }, { rows: 1_000, cols: 3 }),
			refused,
			calculate: calculated
		})
		const at = (row: number) => ({ sheet: 0, anchorRow: 0, anchorCol: 9, row, col: 9 })
		const heavy = 'SUM(COUNTIF($A$1:$A$1000,"*"&$A$1:$A$1000&$C1&"*"))'
		const start = performance.now()

		evaluator.pass(() => {
			expect(() => {
				for (let row = 0; row < 64; row++) evaluator.calculate(heavy, at(row))
			}).toThrow(Unsupported)
			// From then on without a walk.
			expect(() => evaluator.calculate(heavy, at(0))).toThrow(Unsupported)
		})

		expect(performance.now() - start).toBeLessThan(budget(3_000))
		expect([...refused]).toEqual([`0:0:0:0:9 ${heavy}`])
		expect(calculated).not.toHaveBeenCalled()
	})

	it("bounds how many cells of arrays its functions calculate, for each tile's rows anew", () => {
		const long = 20_000
		const ofLong = grid({ A1: 1 }, {}, { One: 0 }, { rows: long, cols: 3 })
		const evaluator = new FormulaEvaluator(ofLong)
		const at = (row: number) => ({ sheet: 0, anchorRow: 0, anchorCol: 9, row, col: 9 })
		const formula = (rows: number): string => `SUM(COUNTIF($A$1:$A$2,A1:A${String(rows)}))`

		evaluator.pass(() => {
			// Each criterion is found at once, and there are too many.
			expect(() => {
				for (let row = 0; row < 64; row++) evaluator.calculate(formula(long), at(row))
			}).toThrow(Unsupported)
			// What a tile may calculate, over the rows of many.
			for (let row = 0; row < 640; row++) evaluator.calculate(formula(4_000), at(row))
		})
	})

	it("adds several ranges up in their order, as without a pass", () => {
		for (const formula of ["SUM($D$1:$D$29,$C$1:$C$50)+$A1", "SUM(0.1,$C$1:$C$50)+$A1", "AVERAGE($C$1:$C$50,$D$1:$D$29,0.7)+$A1"])
			expect(run(formula, true).results).toEqual(run(formula, false).results)
	})

	it("tells a number, its text, a logical and a blank criterion apart", () => {
		const mixed = grid({
			A1: 1,
			A2: "1",
			A3: true,
			A4: "TRUE",
			A5: 0,
			A6: "x",
			B1: 1,
			B2: 2,
			B3: 4,
			B4: 8,
			B5: 16,
			B6: 32,
			C1: 1,
			C2: true,
			C3: "TRUE",
			C5: "x"
		})
		const formula = parseFormula("SUMIF($A$1:$A$6,$C1,$B$1:$B$6)")
		const evaluator = new FormulaEvaluator(mixed)
		const all = (): Scalar[] =>
			[0, 1, 2, 3, 4, 0, 1, 2, 3, 4].map(row =>
				evaluator.scalar(evaluator.evaluate(formula, { sheet: 0, anchorRow: 0, anchorCol: 9, row, col: 9 }))
			)

		expect(evaluator.pass(all)).toEqual(all())
	})
})

describe("computed whole columns in aggregates", () => {
	const host = grid({ A1: "x", A2: "y", A3: "x", B1: 5, B2: 9, B3: 7 }, {}, { One: 0 }, { rows: 3, cols: 2 })

	it("take the blank rest at once", () => {
		const start = performance.now()

		for (let row = 0; row < 100; row++) {
			expect(evaluate(host, '$B1=MAX(($A:$A="x")*$B:$B)', [row % 3, 5], [0, 5])).toBe(row % 3 === 2)
			expect(evaluate(host, 'SUM(($A:$A="x")*$B:$B)')).toBe(12)
		}

		expect(performance.now() - start).toBeLessThan(budget(500))
		expect(evaluate(host, 'SUM(($A:$A="")*2)')).toBe((1_048_576 - 3) * 2)
		expect(evaluate(host, 'AVERAGE(($A:$A="")*1)')).toBeCloseTo((1_048_576 - 3) / 1_048_576, 12)
		expect(evaluate(host, "MIN($B:$B-1)")).toBe(-1)
		expect(evaluate(host, 'PRODUCT(($A:$A="")*-1)=0')).toBe(true)
		expect(evaluate(host, 'PRODUCT(1-2*($A$1:$A$8=""))')).toBe(-1)
		expect(evaluate(host, "SUM(1/$B:$B)")).toBe(FormulaError.DIV0)
		expect(evaluate(host, 'MAX(($A:$B="x")*3)')).toBe(3)
		// These need every value of the rest: no more than they visit.
		expect(evaluate(host, "LARGE(--$B$1:$B$6,4)")).toBe(0)
		expect(() => evaluate(host, 'MEDIAN(($A:$B="x")*3)')).toThrow(Unsupported)
	})
})
