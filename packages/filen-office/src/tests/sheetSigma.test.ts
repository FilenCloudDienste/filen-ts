import { describe, expect, it } from "vitest"
import { findMatcher, foldText, wildcardMatcher } from "../core/sheet/find/match"
import { calculate as calculateTyped, type Typed } from "./sheetEngineFixtures"

// Greek has two small sigmas for one capital: a word-final Σ lower-cases to ς, any other to σ. Matching without regard
// to case takes all three as one letter, wherever the search text and the cell's text end.

const plain = { matchCase: false, wholeCell: false }

function calculate(rows: Typed[][]): Record<string, unknown> {
	return calculateTyped(rows, { stored: false })
}

describe("sigma in case-blind matching", () => {
	it("finds a capital sigma inside a word for a search that ends in one", () => {
		for (const [query, text] of [
			["ΠΑΣ", "ΠΑΣΧΑ"],
			["πας", "ΠΑΣΧΑ"],
			["πασ", "ΠΑΣ"],
			["οδος", "ΟΔΟΣ"],
			["οδοσ", "ΟΔΟΣ"],
			["ΟΔΟΣ", "οδος"],
			["Δ.Σ.", "Δ.Σ.Α."],
			// A unit whose lower case is two keeps the offsets, sigma folded there too.
			["ΠΑΣ", "İΠΑΣΧΑ"]
		] as const)
			expect([query, findMatcher(query, plain)?.test(text)]).toEqual([query, true])

		expect(findMatcher("ΠΑΣ", plain)?.replace("ΠΑΣΧΑ ΠΑΣ", "x")).toBe("xΧΑ x")
		expect(findMatcher("οδοσ", { matchCase: false, wholeCell: true })?.test("ΟΔΟΣ")).toBe(true)
		expect(findMatcher("οδοσ", { matchCase: true, wholeCell: false })?.test("οδος")).toBe(false)
		expect(foldText("ΣΑΣ")).toBe("σασ")
	})

	it("passes a filter's contains, begins with and ends with", () => {
		expect(wildcardMatcher("*ΠΑΣ*", false).test("ΤΟ ΠΑΣΧΑ", true)).toBe(true)
		expect(wildcardMatcher("ΠΑΣ*", false).test("ΠΑΣΧΑ", true)).toBe(true)
		expect(wildcardMatcher("*σ", false).test("οδος", true)).toBe(true)
	})

	it("is one letter for SEARCH, with and without a wildcard", () => {
		expect(
			calculate([
				[
					"ΤΟ ΠΑΣΧΑ",
					'=SEARCH("ΠΑΣ",A1)',
					'=SEARCH("Π?Σ",A1)',
					'=SEARCH("πασχ",A1)',
					'=SEARCH("ς","ΟΔΟΣ")',
					'=SEARCH("σ","ΣΑΣ",2)',
					'=SEARCH("ο?ος","ΟΔΟΣ")'
				]
			])
		).toEqual({ B1: 4, C1: 4, D1: 4, E1: 4, F1: 3, G1: 1 })
	})

	it("leaves the rest of SEARCH as it is", () => {
		expect(
			calculate([
				[
					'=SEARCH("E","Statements",6)',
					'=SEARCH("x","abc")',
					'=SEARCH("a","abc",0)',
					'=SEARCH("a","abc",4)',
					'=SEARCH("","abc")',
					'=SEARCH("~?","a?c")',
					'=SEARCH(1/0,"abc")',
					"=SEARCH(2,123)"
				]
			])
		).toEqual({ A1: 7, B1: "!#VALUE!", C1: "!#VALUE!", D1: "!#VALUE!", E1: 1, F1: 2, G1: "!#DIV/0!", H1: 2 })
	})

	it("is one letter for the criteria functions and the wildcard lookups", () => {
		expect(
			calculate([
				["ΠΑΣΧΑ", 1, '=COUNTIF(A1:A3,"ΠΑΣ*")', '=COUNTIF(A1:A3,"*Σ")', '=COUNTIF(A1:A3,"οδοσ")', '=COUNTIF(A1:A3,"<>οδοσ")'],
				["ΟΔΟΣ", 2, '=MATCH("ΠΑΣ*",A1:A3,0)', '=VLOOKUP("*ΑΣ*",A1:B3,2,FALSE)', '=XLOOKUP("ΠΑΣ*",A1:A3,B1:B3,0,2)'],
				["οδος", 4, '=SUMIF(A1:A3,"?δος",B1:B3)']
			])
		).toEqual({ C1: 1, D1: 2, E1: 2, F1: 1, C2: 1, D2: 1, E2: 1, C3: 6 })
	})

	it("counts the same however often a list is read", () => {
		// Long enough for the list's index, which answers a criterion of equality once the list is read again.
		const LIST = ["ΟΔΟΣ", "οδος", "οδοσ", "ΠΑΣΧΑ"]
		const CRITERIA = ['"οδοσ"', '"ΟΔΟΣ"', '"οδος"', '"πασχα"', '"οδοσ*"', '"<>οδοσ"']
		const rows: Typed[][] = Array.from({ length: 40 }, (_, row) => [LIST[row % LIST.length] ?? null, 1])

		for (let round = 0; round < 3; round++)
			for (const [index, criterion] of CRITERIA.entries()) {
				const row = rows[round * CRITERIA.length + index]

				row?.push(
					`=COUNTIF(A$1:A$40,${criterion})`,
					`=SUMIF(A$1:A$40,${criterion},B$1:B$40)`,
					`=COUNTIFS(A$1:A$40,${criterion},B$1:B$40,1)`
				)
			}

		const counted = calculate(rows)
		const wanted = [30, 30, 30, 10, 30, 10]

		for (let row = 0; row < 3 * CRITERIA.length; row++)
			for (const col of ["C", "D", "E"])
				expect([col, row, counted[`${col}${String(row + 1)}`]]).toEqual([col, row, wanted[row % CRITERIA.length]])
	})
})
