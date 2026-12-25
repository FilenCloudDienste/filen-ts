import { describe, expect, it } from "vitest"
import { engineOrdinaryFormula } from "../core/sheet/formula/index"
import { TILE_COLS, type SheetTile } from "../core/sheet/protocol"
import { sheetBody } from "./sheetKeysFixtures"
import { cells, changeOf, firstTile, openFixture, savedBytes, tileEntry } from "./sheetSessionFixtures"
import { parts } from "./xlsxWriteFixtures"

// Array constants in ordinary formulas (no array metadata in the file): Excel calculates over their every value, as
// LINEST's documentation does (support.microsoft.com "LINEST function", Example 2), while a range where one value is read
// meets the formula's row, and the cell shows the first value of an array.

const NUMBERS = [1, 2, 3, 4, 5, 7]
const LETTERS = ["a", "b", "a", "c", "b", "a"]

// Each formula in row 4, beside A4 (4), B4 (40) and D4 ("c").
const CASES: readonly (readonly [string, string])[] = [
	["SUM(LARGE(A1:A6,{1,2,3}))", "16"],
	["AVERAGE(SMALL(A1:A6,{1,2}))", "1.5"],
	["SUM(SUMIF(A1:A6,{1,2},B1:B6))", "30"],
	['SUM(COUNTIFS(D1:D6,{"a","b"}))', "5"],
	["OR(A1={5,1})", "TRUE"],
	["SUM({1,2,3}*A1)", "6"],
	['MAX(FIND({7,0},A6&"07"))', "2"],
	// Ranges read whole, before and after.
	['SUMPRODUCT((D1:D6={"a","b"})*A1:A6)', "18"],
	["SUMPRODUCT(LEN(D1:D6)*{2})", "12"],
	['VLOOKUP("b",CHOOSE({1,2},D1:D6,A1:A6),2,FALSE)', "2"],
	['VLOOKUP("c",IF({1,0},D1:D6,A1:A6),2,FALSE)', "4"],
	["SUM(INDEX(A1:A6,2),{1,2})", "5"],
	["SUM(A1:A6,{1,2})", "25"],
	// Ranges read for one value: the formula's row.
	["A1:A6*SUM({1,2})", "12"],
	["(A1:A6)*SUM({1,2})", "12"],
	["-A1:A6+SUM({1,2})", "-1"],
	["SUM(A1:A6*{1})", "4"],
	["Rates*SUM({1,2})", "12"],
	["SUM(SUMIF(D1:D6,D1:D6,A1:A6)*{1,2})", "12"],
	["IF(A1:A6>3,SUM({1,2}),0)", "3"],
	["IF(A1=1,B1:B6,{1,2})", "40"],
	["OFFSET(A1,0,0,6,1)*SUM({1,2})", "12"],
	['INDEX(D1:D6,A1:A6)&{""}', "c"],
	["IFS(A1=1,B1:B6)*SUM({1,2})", "120"],
	["SWITCH(A1:A6,4,B1:B6,A1:A6)*SUM({1,2})", "120"],
	["SWITCH(A1:A6,5,B1:B6,A1:A6)*SUM({1,2})", "12"],
	["A1:INDEX(A1:A6,5)*SUM({1,2})", "12"],
	["SUM(A1:INDEX(A1:A6,3),{1,2})", "9"],
	// An intersection is one reference.
	["A1:A6 A4:C4+{1}", "5"],
	["(A1:B6 A1:A9)*SUM({1,2})", "12"],
	["SUM((A1:A6 A2:C2)*{1,2})", "6"],
	// XLOOKUP of an array of values: the first value of each line it finds.
	["XLOOKUP({1,4},A1:A6,B1:B6)", "10"],
	["SUM(XLOOKUP({1,4},A1:A6,B1:B6))", "50"],
	["SUM(XLOOKUP({1;4;9},A1:A6,A1:B6,0))", "5"],
	['SUM(XLOOKUP({"a","c"},D1:D6,A1:A6,0,{0;0}))', "10"],
	['SUM(XLOOKUP(XLOOKUP({"b","c"},D1:D6,A1:A6),A1:A6,XLOOKUP("n",{"n"},B1:B6)))', "60"],
	// The first value of an array.
	["{1,2}*A1", "1"],
	["IF(A1,{1,2},0)", "1"],
	['"{A1:A6}"&A1:A6', "{A1:A6}4"]
]

// Arguments read as references, not for their value, whatever the formula's row or column: they depend on no cell.
const REFERENCES: readonly (readonly [string, string])[] = [
	['VLOOKUP("b",CHOOSE({1,2},D1:D6,A1:A6),COLUMN(B:B),FALSE)', "2"],
	["LARGE({3,1,2},ROW(1:1))", "3"],
	['VLOOKUP(ROW(2:2),{1,"p";2,"q"},2,0)', "q"],
	['CHOOSE(ROW(1:1),"x","y")&{""}', "x"],
	["MOD(ROW(1:1),{2})", "1"],
	["ROW(A1:A3)+SUM({0})", "1"],
	["COLUMN((A1:C1))*{1}", "1"],
	["SUM(ROW(A1:A3)*{1;2;3})", "6"],
	["SUM(COLUMN(A1:C1),{1,2})", "4"],
	["SUMPRODUCT(ROW(A1:A3)*{1;2;3})", "14"],
	['CELL("address",A1:A3)&{""}', "$A$1"],
	['ISFORMULA(A1:A3)&{""}', "FALSE"],
	["SHEET(A1:A3)*{1}", "1"],
	["ROWS(A1:A3)*{1}", "3"],
	['ISREF(A1:A3)&{""}', "TRUE"]
]

// Functions whose arguments are arrays, and those of them that take one value.
const READ_WHOLE: readonly (readonly [string, string])[] = [
	["SUM(MMULT({1,2,3},ROW(A1:A3)*A2))", "28"],
	["SUM(MMULT({1,2,3},SQRT(A1:A3^2)))", "14"],
	["SUM(MMULT(COLUMN(A1:C1),{1;1;1}))", "6"],
	["SUM(MMULT(TRANSPOSE(ROW(A1:A3)^0),{1;1;1}))", "3"],
	["SUM(MMULT({1,2,3},A1:A3*1))", "14"],
	["SUM(MINVERSE(ROW(A1:B2)^{1,0}))", "1"],
	["SLOPE({3;5;9},ROW(A1:A3)*A2)", "1.5"],
	["SLOPE({3;5;9},A1:A3*A2)", "1.5"],
	["ROUND(CORREL({3;5;9},ROW(A1:A3)*A2),4)", "0.982"],
	["ROUND(PEARSON({3;5;9},ROW(A1:A3)),4)", "0.982"],
	["ROUND(RSQ({3;5;9},ROW(A1:A3)*A2),4)", "0.9643"],
	["ROUND(STEYX({3;5;9},ROW(A1:A3)),4)", "0.8165"],
	["COVAR({3;5;9},ROW(A1:A3))", "2"],
	["COVARIANCE.S({3;5;9},ROW(A1:A3))", "3"],
	["ROUND(CHISQ.TEST({3;5;9},ROW(A1:A3)),6)", "0.000035"],
	["ROUND(TTEST({3;5;9},ROW(A1:A3),2,1),4)", "0.0927"],
	["ROUND(FTEST({3;5;9},ROW(A1:A3)),4)", "0.1935"],
	["INTERCEPT({3;5;9},ROW(A1:A3))", "-0.333333333"],
	["MODE(ROW(A1:A3),{2,5})", "2"],
	["SUM(FREQUENCY(ROW(A1:A3),{1,2}))", "3"],
	["PROB(ROW(A1:A3),{0.2;0.3;0.5},2)", "0.3"],
	// Their one-value arguments are not.
	['LOOKUP(A1:A6,{0,3,5},{"F","D","C"})', "D"],
	['LOOKUP(ROW(A1:A3)*A1:A6,{0,3,5},{"F","D","C"})', "D"],
	["FORECAST(A1:A6,{3;5;9},{1;2;3})", "11.66666667"],
	["FORECAST(ROW(A1:A3),{3;5;9},{1;2;3})", "2.666666667"]
]

describe("array constants in ordinary formulas", () => {
	it("calculate over their every value once an input changes, and save it", async () => {
		const row = (r: number): (string | number)[] => [0, (r + 1) * 10, "", "zz"]
		const { session } = await openFixture({
			sheets: [
				{
					name: "One",
					body: sheetBody([row(0), row(1), row(2), [...row(3), ...CASES.map(([f]) => ({ f, v: 0 }))], row(4), row(5)])
				}
			],
			workbookTail: '<definedNames><definedName name="Rates">One!$A$1:$A$6</definedName></definedNames>'
		})

		changeOf(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: cells([
					...NUMBERS.map((value, r) => [r, 0, String(value)] as const),
					...LETTERS.map((value, r) => [r, 3, value] as const)
				])
			})
		)

		const { tiles } = await session.tiles(0, Uint32Array.of(0, 0, 0, 1))
		const shown = (col: number): string | undefined => tileEntry(tiles[Math.floor(col / TILE_COLS)] as SheetTile, 3, col)?.text

		expect(CASES.map(([formula], k) => [formula, shown(k + 4)])).toEqual(CASES)

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain("<f>SUM(LARGE(A1:A6,{1,2,3}))</f><v>16</v>")
		session.close()
	})

	it.each([
		["read arguments taken as references so", REFERENCES],
		["read the arguments of functions of arrays whole", READ_WHOLE]
	])("%s, in a file without results", async (_, formulas) => {
		const { session } = await openFixture({
			sheets: [
				{
					name: "One",
					body: sheetBody([
						...NUMBERS.slice(0, 3).map((value, r) => [value, 0, 0, LETTERS[r] ?? ""]),
						[4, 0, 0, "c", ...formulas.map(([formula]) => `=${formula}`)],
						...NUMBERS.slice(4).map((value, k) => [value, 0, 0, LETTERS[k + 4] ?? ""])
					])
				}
			]
		})
		const shown = async (): Promise<unknown> => {
			const tile = await firstTile(session, 0)

			return formulas.map(([formula], k) => [formula, tileEntry(tile, 3, k + 4)?.text])
		}

		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[9, 0, "=1+1"]]) }))
		await expect.poll(shown).toEqual(formulas)
		session.close()
	})

	// A name for a range however it is defined: a plain reference is among the cases above.
	it.each([
		["OFFSET", "OFFSET(One!$A$1,0,0,COUNT(One!$A:$A),1)"],
		["A1:INDEX", "One!$A$1:INDEX(One!$A$1:$A$9,COUNT(One!$A$1:$A$9))"],
		["another name", "Other"]
	])("read one value of a name defined as %s", async (_, definition) => {
		const formulas = [
			'VLOOKUP(Score,{0,"F";60,"D";70,"C"},2)',
			"INDEX({5,6,7},MATCH(Score,{0,60,70}))",
			"Score*SUM({1,2})",
			'IF(OR(Score={61,72}),"yes","no")'
		]
		const { session } = await openFixture({
			sheets: [{ name: "One", body: sheetBody([20, 20, 61, 61].map(score => [score, ...formulas.map(f => ({ f, v: "?" }))])) }],
			workbookTail: `<definedNames><definedName name="Other">One!$A$1:$A$4</definedName><definedName name="Score">${definition}</definedName></definedNames>`
		})

		changeOf(
			await session.command({ type: "cells.set", sheet: 0, cells: cells([61, 72, 20, 90].map((v, r) => [r, 0, String(v)] as const)) })
		)

		const tile = await firstTile(session, 0)

		expect([0, 1, 2, 3].map(r => formulas.map((_formula, k) => tileEntry(tile, r, k + 1)?.text))).toEqual([
			["D", "6", "183", "yes"],
			["C", "7", "216", "yes"],
			["F", "5", "60", "no"],
			["C", "7", "270", "no"]
		])
		session.close()
	})

	it("keep the file's result where the engine calculates no array of what they give", async () => {
		const formulas = [
			'INDIRECT({"A1","A2"})',
			'SUM(SUMIF(INDIRECT({"A1:A2","B1:B2"}),">0"))',
			"SUM(SUBTOTAL(9,OFFSET(A1,{0,1},0)))",
			"SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,ROW(A1:A2)-ROW(A1),0)))",
			'SUM(SUMIF(OFFSET(A1:A2,0,{0,1}),">0"))'
		]
		const { session } = await openFixture({
			sheets: [
				{
					name: "One",
					body: sheetBody([
						[1, 3, ...formulas.map(f => ({ f, v: 10 }))],
						[2, 4]
					])
				}
			]
		})

		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[1, 0, "5"]]) }))

		const tile = await firstTile(session, 0)

		// SUBTOTAL of an array of references is calculated.
		expect(formulas.map((_, k) => tileEntry(tile, 0, k + 2)?.text)).toEqual(["10", "10", "6", "6", "10"])
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain('<f>INDIRECT({"A1","A2"})</f><v>10</v>')
		session.close()
	})

	it("calculate so typed too", async () => {
		const { session } = await openFixture({ sheets: [{ name: "One", body: sheetBody([["abc123"]]) }] })

		changeOf(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: cells([
					[1, 0, '=LEFT(A1,MIN(FIND({0,1,2,3,4,5,6,7,8,9},A1&"0123456789"))-1)'],
					[2, 0, "=SUM({1,2,3}*2)"]
				])
			})
		)

		const tile = await firstTile(session, 0)

		expect([tileEntry(tile, 1, 0)?.text, tileEntry(tile, 2, 0)?.text]).toEqual(["abc", "12"])
		expect(tileEntry(tile, 2, 1)).toBeNull()
		session.close()
	})

	it("leave what numbers rows beside one an array typed, and one number typed with its @", async () => {
		const { session } = await openFixture({ sheets: [{ name: "One", body: sheetBody([[10], [20], [30], [40], [50]]) }] })
		const formulas = ["=SUM(SUBTOTAL(9,OFFSET(A1,ROW(A1:A3)-1,0)))+SUM({1})", "=SUM(SUBTOTAL(9,OFFSET(A1,@ROW(A1:A3)-1,0)))+SUM({1})"]

		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells(formulas.map((formula, r) => [r + 5, 3, formula])) }))

		const tile = await firstTile(session, 0)

		expect(formulas.map((_, r) => tileEntry(tile, r + 5, 3))).toMatchObject([
			{ input: formulas[0], text: "61" },
			{ input: formulas[1], text: "11" }
		])
		session.close()
	})

	it("show @ where one value is read, not among arguments read as arrays, and typed again edited mean the same", async () => {
		const formulas: readonly (readonly [string, string, string])[] = [
			["SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,ROW(A1:A3)-1,0)))", "SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,ROW(A1:A3)-1,0)))", "60"],
			["SUMPRODUCT(LEN(A1:A3))", "SUMPRODUCT(LEN(A1:A3))", "6"],
			["SUMPRODUCT(LEN(INDEX(A1:B3,0,1)))", "SUMPRODUCT(LEN(INDEX(A1:B3,0,1)))", "6"],
			["LOOKUP(A1:A3,{0,20},A1:A2/LEN(A1:A2))", "LOOKUP(@A1:A3,{0,20},A1:A2/LEN(A1:A2))", "5"],
			["AGGREGATE(14,6,ROW(A1:A3)/(LEN(A1:A3)=2),1)", "AGGREGATE(14,6,ROW(A1:A3)/(LEN(A1:A3)=2),1)", "3"],
			["SUM(LARGE(A1:A3,ROW(A1:A3)),{1})", "SUM(LARGE(A1:A3,@ROW(A1:A3)),{1})", "31"]
		]
		const { session } = await openFixture({
			sheets: [
				{
					name: "One",
					body: sheetBody([
						[10, 0, ...formulas.map(([f, , v]) => ({ f, v: Number(v) }))],
						[20, 0],
						[30, 0]
					])
				}
			]
		})
		const opened = await firstTile(session, 0)

		expect(formulas.map((_, k) => tileEntry(opened, 0, k + 2))).toMatchObject(
			formulas.map(([, shown, text]) => ({ input: `=${shown}`, text }))
		)
		changeOf(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: cells(formulas.map((_, k) => [0, k + 2, `${tileEntry(opened, 0, k + 2)?.input ?? ""}+0`]))
			})
		)

		const edited = await firstTile(session, 0)

		expect(formulas.map((_, k) => tileEntry(edited, 0, k + 2)?.text)).toEqual(formulas.map(([, , text]) => text))
		session.close()
	})

	it("are evaluated as arrays once, only where a formula holds one", () => {
		expect(engineOrdinaryFormula("SUM(A1:A3)")).toBe("=SUM(A1:A3)")
		expect(engineOrdinaryFormula('A1&"{"')).toBe('=A1&"{"')
		expect(engineOrdinaryFormula("SUM(LINEST(A1:A3,B1:B3)*{9,1})")).toBe("=INDEX(ARRAYFORMULA(SUM(LINEST(A1:A3,B1:B3)*{9,1})),1,1)")
		expect(
			engineOrdinaryFormula("'It''s'!Many+One+SUM({1,2})", undefined, undefined, (name, sheet) => name === "Many" && sheet === "It's")
		).toBe("=INDEX(ARRAYFORMULA(FILEN.INTERSECT('It''s'!Many)+One+SUM({1,2})),1,1)")
		expect(engineOrdinaryFormula("'Q1'!A1:A3*SUM({1,2})")).toBe("=INDEX(ARRAYFORMULA(FILEN.INTERSECT('Q1'!A1:A3)*SUM({1,2})),1,1)")
	})
})
