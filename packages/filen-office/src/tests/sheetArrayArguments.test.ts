import { describe, expect, it } from "vitest"
import { engineOrdinaryFormula } from "../core/sheet/formula/index"
import { TILE_COLS, type SheetSessionApi, type SheetTile } from "../core/sheet/protocol"
import { sheetBody } from "./sheetKeysFixtures"
import { cells, changeOf, firstTile, openFixture, tileEntry } from "./sheetSessionFixtures"

// Ordinary formulas (no array metadata in the file) with a function or operator taking one value over a range, inside an
// argument Excel reads as an array without Ctrl+Shift+Enter: they calculate over its every cell, as the same text typed
// does, and a range outside such an argument still meets the formula's row.

const OPENED = [
	[700, 9, 30],
	[800, 1, 70],
	[-500, 8, 90],
	[600, -7, 20]
]
const CHANGED = [
	[1, 2, 3],
	[4, 3, 1],
	[9, 5, 2],
	[16, 4, 5]
]

// Each formula in row 3, beside A3 (4), B3 (3) and C3 (1), Many being A2:A5. Typed, each gives the same.
const LIFTED: readonly (readonly [string, string])[] = [
	["SLOPE(B2:B5,SQRT(A2:A5))", "0.8"],
	["ROUND(CORREL(B2:B5,ABS(-A2:A5)),6)", "0.708749"],
	["SUM(MMULT(TRANSPOSE(B2:B5),SQRT(A2:A5)))", "39"],
	["ROUND(CHISQ.TEST(B2:B5,SQRT(A2:A5)),6)", "0.418042"],
	["ROUND(CHITEST(B2:B5,SQRT(A2:A5)),6)", "0.418042"],
	["COVAR(B2:B5,SQRT(A2:A5))", "1"],
	["_xlfn.COVARIANCE.P(B2:B5,SQRT(A2:A5))", "1"],
	["ROUND(_xlfn.COVARIANCE.S(B2:B5,SQRT(A2:A5)),6)", "1.333333"],
	["ROUND(_xlfn.F.TEST(B2:B5,SQRT(A2:A5)),6)", "1"],
	["ROUND(FTEST(B2:B5,SQRT(A2:A5)),6)", "1"],
	["PEARSON(B2:B5,SQRT(A2:A5))", "0.8"],
	["RSQ(B2:B5,SQRT(A2:A5))", "0.64"],
	["ROUND(STEYX(B2:B5,SQRT(A2:A5)),6)", "0.948683"],
	["ROUND(_xlfn.T.TEST(B2:B5,SQRT(A2:A5),2,1),6)", "0.091721"],
	["ROUND(TTEST(B2:B5,SQRT(A2:A5),2,1),6)", "0.091721"],
	["MMULT(A2:B3,A2:B3*2)", "18"],
	["SUM(MMULT(ABS(MMULT(A2:B3,A2:B3)),A2:B3))", "250"],
	["SUM(MMULT(TRANSPOSE(B2:B5)*2,A2:A5))", "246"],
	["SLOPE(B2:B5,ROW(A2:A5))", "0.8"],
	["MMULT(COLUMN(A2:B2),A2:B3)", "9"],
	["SLOPE(B2:B5,SQRT(Many))", "0.8"],
	["SLOPE(B2:B5,(SQRT((Many))))", "0.8"],
	["SLOPE(B2:B5,IF(A2:A5>4,2,1))", "2"],
	["SLOPE(B2:B5,SQRT(IFERROR(A2:A5,0)))", "0.8"],
	["SLOPE(B2:B5,SQRT(OFFSET(A2,0,0,4)))", "0.8"],
	["IF(A3>0,SLOPE(B2:B5,SQRT(A2:A5)),0)", "0.8"],
	['IFERROR(SLOPE(B2:B5,SQRT(A2:A5)),"none")', "0.8"],
	// LET and LAMBDA names, whatever they hold.
	["LET(_xlpm.r,SLOPE(B2:B5,SQRT(A2:A5)),_xlpm.r+1)", "1.8"],
	["LET(_xlpm.k,A3,_xlpm.k+SLOPE(B2:B5,SQRT(A2:A5)))", "4.8"],
	["LET(_xlpm.d,A2:A5,SLOPE(B2:B5,SQRT(_xlpm.d)))", "0.8"],
	["LET(_xlpm.d,A2:A5,SUM(_xlpm.d)+SLOPE(B2:B5,SQRT(_xlpm.d)))", "30.8"],
	["LET(_xlpm.m,MMULT(A2:B3,A2:B3*2),INDEX(_xlpm.m,2,2)+1)", "35"],
	["LET(_xlpm.f,LAMBDA(_xlpm.x,_xlpm.x*2),_xlpm.f(A3)+SLOPE(B2:B5,SQRT(A2:A5)))", "8.8"],
	["LAMBDA(_xlpm.x,SUM(_xlpm.x))(A2:A5)+SLOPE(B2:B5,SQRT(A2:A5))", "30.8"],
	["LAMBDA(_xlpm.y,_xlpm.x,SLOPE(_xlpm.y,SQRT(_xlpm.x)))(B2:B5,A2:A5)", "0.8"],
	["LAMBDA(_xlpm.y,SLOPE(B2:B5,SQRT(A2:A5))+_xlpm.y)(1)", "1.8"],
	// A defined name's LAMBDA.
	["ROUND(SLOPE(B2:B5,Dbl(A2:A5)),6)", "0.069767"],
	["ROUND(SLOPE(B2:B5,SQRT(Dbl(A2:A5))),6)", "0.565685"],
	// Calculated so by the engine alone.
	["FORECAST(3,B2:B5,SQRT(A2:A5))", "3.9"],
	["FREQUENCY(SQRT(A2:A5),C2:C5)", "1"],
	["LINEST(B2:B5,SQRT(A2:A5))", "0.8"],
	["ROUND(TREND(B2:B5,SQRT(A2:A5)),6)", "2.3"],
	["SUMPRODUCT(B2:B5,SQRT(A2:A5))", "39"],
	["ROUND(INDEX(LINEST(B2:B5,LN(A2:A5)),1,2),6)", "2.038425"]
]

// Ranges read for one value beside them: the formula's row.
const BESIDE: readonly (readonly [string, string])[] = [
	["A2:A5*SLOPE(B2:B5,SQRT(A2:A5))", "3.2"],
	["Many*SLOPE(B2:B5,SQRT(A2:A5))", "3.2"],
	["ROUND(SLOPE(B2:B5,SQRT(A2:A5)),C2:C5)", "0.8"],
	["IF(A2:A5=4,B2:B5,0)+SLOPE(B2:B5,SQRT(A2:A5))", "3.8"],
	["ROW(A2:A5)+SLOPE(B2:B5,SQRT(A2:A5))", "2.8"],
	["ROUND(TTEST(B2:B5,SQRT(A2:A5),C2:C5,1),6)", "0.045861"],
	["FORECAST(A2:A5,B2:B5,SQRT(A2:A5))+SLOPE(B2:B5,SQRT(A2:A5))", "5.5"],
	["LET(_xlpm.d,A2:A5,SLOPE(B2:B5,SQRT(_xlpm.d))+_xlpm.d)", "4.8"],
	["LET(_xlpm.d,A2:A5,_xlpm.e,_xlpm.d,IF(_xlpm.e>1,_xlpm.e,0)+SLOPE(B2:B5,SQRT(A2:A5)))", "4.8"],
	["LET(_xlpm.d,Many,ROW(_xlpm.d)+SLOPE(B2:B5,SQRT(A2:A5)))", "2.8"],
	["LET(_xlpm.d,A2:A5,_xlpm.r,SLOPE(B2:B5,SQRT(A2:A5)),_xlpm.d)*2", "8"],
	["LET(_xlpm.r,SLOPE(B2:B5,SQRT(A2:A5)),A2:A5)", "4"],
	["LET(_xlpm.f,LAMBDA(_xlpm.x,_xlpm.x*2),_xlpm.f(A2:A5)+SLOPE(B2:B5,SQRT(A2:A5)))", "8.8"],
	// A defined name's LAMBDA, whose body is not in the formula.
	["IF(C3=1,Dbl(A2:A5),SLOPE(B2:B5,SQRT(A2:A5)))", "8"],
	["IF(C3=1,SUM(Dbl(A2:A5)),SLOPE(B2:B5,SQRT(A2:A5)))", "8"],
	["IF(C3=1,Times(2),SLOPE(B2:B5,SQRT(A2:A5)))", "8"],
	["IF(C3=1,LET(_xlpm.f,Dbl,_xlpm.f(A2:A5)),SLOPE(B2:B5,SQRT(A2:A5)))", "8"]
]

// The ranges a LAMBDA is called with in place, beside an array constant: whole or the formula's row, as its body reads
// them.
const IN_PLACE: readonly (readonly [string, string])[] = [
	["LAMBDA(_xlpm.x,SUM(_xlpm.x))(A2:A5)+SUM({1,2})", "33"],
	["LAMBDA(_xlpm.x,_xlpm.x*2)(A2:A5)+SUM({1,2})", "11"],
	["LAMBDA(_xlpm.x,SUM(_xlpm.x)+_xlpm.x)(A2:A5)+SUM({1,2})", "37"],
	["LAMBDA(_xlpm.x,_xlpm.y,_xlpm.x*_xlpm.y)(A2:A5,B2:B5)+SUM({1,2})", "15"],
	["LAMBDA(_xlpm.x,_xlpm.x)(A2:A5)+SUM({1,2})", "7"],
	["LAMBDA(_xlpm.x,Dbl(_xlpm.x))(A2:A5)+SUM({1,2})", "11"],
	["LAMBDA(_xlpm.x,LET(_xlpm.y,_xlpm.x,_xlpm.y*2))(A2:A5)+SUM({1,2})", "11"],
	["LAMBDA(_xlpm.x,SUM(_xlpm.x*2))(A3*{1,2})", "24"],
	["LAMBDA(_xlpm.x,SUM(_xlpm.x*{1,2}))(A2:A5)", "90"]
]

// Where a typed formula stands, clear of what the others spill.
const typedAt = (k: number): readonly [number, number] => [7 + (k % 5) * 5, 4 + Math.floor(k / 5) * 3]
const change = (session: SheetSessionApi) =>
	session.command({
		type: "cells.set",
		sheet: 0,
		cells: cells(CHANGED.flatMap((row, r) => row.map((value, c) => [r + 1, c, String(value)] as const)))
	})
const source = (formulas: readonly (readonly [string, string])[]) => ({
	sheets: [
		{
			name: "One",
			body: sheetBody([
				["x", "y", "z"],
				...OPENED.map((row, r) => [...row, ...(r === 1 ? formulas.map(([f]) => ({ f, v: "?" })) : [])])
			])
		}
	],
	workbookTail:
		'<definedNames><definedName name="Dbl">_xlfn.LAMBDA(_xlpm.x,_xlpm.x*2)</definedName><definedName name="Many">One!$A$2:$A$5</definedName><definedName name="Times">_xlfn.LAMBDA(_xlpm.k,One!$A$2:$A$5*_xlpm.k)</definedName></definedNames>'
})

describe("functions of arrays in ordinary formulas", () => {
	it.each([
		["calculate what a function or operator gives for every cell", LIFTED],
		["leave ranges beside them the formula's row", BESIDE],
		["read what a LAMBDA is called with in place as its body does", IN_PLACE]
	])("%s once an input changes", async (_, formulas) => {
		const { session } = await openFixture(source(formulas))

		changeOf(await change(session))

		const { tiles } = await session.tiles(0, Uint32Array.of(0, 0, 0, 1))
		const shown = (col: number): string | undefined => tileEntry(tiles[Math.floor(col / TILE_COLS)] as SheetTile, 2, col)?.text

		expect(formulas.map(([formula], k) => [formula, shown(k + 3)])).toEqual(formulas)
		session.close()
	})

	it("read a blank cell beside them as blank", async () => {
		const LIFT = "SLOPE(B2:B5,SQRT(A2:A5))"
		// Column D is empty.
		const blank: readonly (readonly [string, string])[] = [
			[`IF(D2:D5="","none"&A3,${LIFT})`, "none4"],
			[`IF(D:D="","none"&A3,${LIFT})`, "none4"],
			[`IF(Gap="","none"&A3,${LIFT})`, "none4"],
			[`IF(ISBLANK(D2:D5),"none"&A3,${LIFT})`, "none4"],
			[`IF(LEN(D2:D5)=0,"none"&A3,${LIFT})`, "none4"],
			[`IF(EXACT(D2:D5,""),"none"&A3,${LIFT})`, "none4"],
			[`IF(ISNUMBER(D2:D5),${LIFT},"none"&A3)`, "none4"],
			[`LET(_xlpm.q,D2:D5,IF(_xlpm.q="","none"&A3,${LIFT}))`, "none4"],
			[`"a"&D2:D5&${LIFT}`, "a0.8"],
			['IF(D2:D5="","none"&A3,SUM(A3*{1,2}))', "none4"],
			['IF(_xlfn.SINGLE(D2:D5)="","none"&A3,A3)', "none4"],
			[`D2:D5+${LIFT}`, "0.8"],
			// Searched as 0, as one cell is.
			['LOOKUP(D2:D5,{0,60,70},{"F","D","C"})&A3', "F4"],
			['LOOKUP(D:D,{0,60,70},{"F","D","C"})&A3', "F4"],
			['LOOKUP(_xlfn.SINGLE(D2:D5),{0,60,70},{"F","D","C"})&A3', "F4"],
			['LOOKUP(D3,{0,60,70},{"F","D","C"})&A3', "F4"],
			["_xlfn.XMATCH(_xlfn.SINGLE(D2:D5),{5;0;7})&A3", "24"],
			["_xlfn.XMATCH(D3,{5;0;7})&A3", "24"],
			// The cell alone shows 0.
			[`IF(A3<100,D2:D5,${LIFT})`, "0"],
			["IF(A3<100,_xlfn.SINGLE(D2:D5))", "0"]
		]
		const { session } = await openFixture({
			sheets: [
				{
					name: "One",
					body: sheetBody([
						["x", "y", "z"],
						...OPENED.map((row, r) => [...row, ...(r === 1 ? [null, ...blank.map(([f]) => ({ f, v: "?" }))] : [])])
					])
				}
			],
			workbookTail: '<definedNames><definedName name="Gap">One!$D$2:$D$5</definedName></definedNames>'
		})

		changeOf(await change(session))
		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[2, blank.length + 4, "=@D2:D5"]]) }))

		const { tiles } = await session.tiles(0, Uint32Array.of(0, 0, 0, 1))
		const shown = (col: number): string | undefined => tileEntry(tiles[Math.floor(col / TILE_COLS)] as SheetTile, 2, col)?.text

		expect(shown(blank.length + 4)).toBe("0")
		expect(blank.map(([formula], k) => [formula, shown(k + 4)])).toEqual(blank)
		session.close()
	})

	it("give what the same text typed gives", async () => {
		const { session } = await openFixture(source([]))

		changeOf(await change(session))
		changeOf(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: cells(LIFTED.map(([formula], k) => [...typedAt(k), `=${formula.replace(/_xlfn\.|_xlpm\./g, "")}`]))
			})
		)

		const tile = await firstTile(session, 0)

		expect(LIFTED.map(([formula], k) => [formula, tileEntry(tile, ...typedAt(k))?.text])).toEqual(LIFTED)
		session.close()
	})

	it("are given to the engine as arrays only where it would not calculate one", () => {
		const text = (formula: string): string | null => engineOrdinaryFormula(formula, undefined, undefined, name => name === "Many")

		expect(text("SLOPE(B2:B5,SQRT(A2:A5))")).toBe("=INDEX(ARRAYFORMULA(SLOPE(B2:B5,SQRT(A2:A5))),1,1)")
		expect(text("SLOPE(B2:B5,Many*2)")).toBe("=INDEX(ARRAYFORMULA(SLOPE(B2:B5,Many*2)),1,1)")

		for (const formula of [
			"SLOPE(B2:B5,A2:A5)",
			"SLOPE(B2:B5,(Many))",
			"SLOPE(B2:B5,One*2)",
			"SLOPE(B2:B5,OFFSET(A2,0,0,4))",
			"SLOPE(B2:B5,A2:A5)*A2:A5",
			"SLOPE(B2:B5,IF(A2>0,A2:A5,C2:C5))",
			"TTEST(B2:B5,A2:A5,C2:C5,1)",
			"CORREL(B2:B5,A2:A5)&SQRT(A2:A5)",
			"FORECAST(3,B2:B5,SQRT(A2:A5))",
			"LET(_xlpm.d,A2:A5,_xlpm.d+SLOPE(B2:B5,_xlpm.d))",
			'"SLOPE(B2:B5,A2:A5*2)"&A2:A5'
		])
			expect(text(formula)).toBe(`=${formula}`)

		// What a name holds may be an array, or a LAMBDA gives a range: neither can be intersected.
		expect(text("LET(_xlpm.m,MMULT(A2:B3,A2:B3*2),SUM(_xlpm.m*2))")).toBe(
			"=INDEX((LET(_xlpm.m,MMULT(A2:B3,A2:B3*2),SUM(_xlpm.m*2))),1,1)"
		)
		expect(text("LAMBDA(_xlpm.x,_xlpm.x)(A2:A5)+SLOPE(B2:B5,SQRT(A2:A5))")).toBe(
			"=FILEN.CALL(LAMBDA(_xlpm.x,_xlpm.x),A2:A5)+SLOPE(B2:B5,SQRT(A2:A5))"
		)
		expect(engineOrdinaryFormula("Dbl(A3)+SLOPE(B2:B5,SQRT(A2:A5))", undefined, new Set(["DBL"]))).toBe(
			"=FILEN.CALL(Dbl,A3)+SLOPE(B2:B5,SQRT(A2:A5))"
		)
		expect(text("SUMPRODUCT(SLOPE(B2:B5,A2:A5*2)*A2:A5)")).toBe("=ARRAYFORMULA(SUMPRODUCT(SLOPE(B2:B5,A2:A5*2)*A2:A5))")
		expect(text("MMULT(TRANSPOSE(A2:B3),A2:B3)")).toBe("=INDEX((MMULT(TRANSPOSE(A2:B3),A2:B3)),1,1)")
	})
})
