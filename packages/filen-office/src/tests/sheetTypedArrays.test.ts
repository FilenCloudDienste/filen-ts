import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { columnName } from "../core/sheet/refs/cellRef"
import type { SheetCommandResult, SheetSessionApi } from "../core/sheet/protocol"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { cells } from "./sheetSessionFixtures"

// Which typed formulas are stored as dynamic arrays, which sorts and tables refuse where they fill more than one cell, and
// which as ordinary ones, with the value each shows (an array's first).

const ORDINARY: readonly (readonly [string, string])[] = [
	["=SUM(OFFSET(A2,0,0,4))", "100"],
	["=OFFSET(A2,1,0)", "20"],
	["=SUMPRODUCT(OFFSET(A2:A5,0,1)*2)", "20"],
	["=SUMPRODUCT(ABS(OFFSET(A2,0,0,4)))", "100"],
	["=SUMPRODUCT(IF(OFFSET(A2,0,0,4)>20,1,0))", "2"],
	["=SUM(OFFSET(A1,1,0,COUNT(A:A)))", "100"],
	['=INDIRECT("A3")', "20"],
	['=SUM(INDIRECT("A2:A5"))', "100"],
	['=SUMPRODUCT(LEN(INDIRECT("Data")))', "8"],
	['=SUMPRODUCT((INDIRECT("Data")>10)*INDIRECT("B2:B5"))', "9"],
	['=SUMPRODUCT(IFERROR(INDIRECT("Data")*1,0))', "100"],
	["=MAX(INDEX(A2:B5,0,1))", "40"],
	["=INDEX(A2:A5,3)", "30"],
	["=INDEX(Data,2)", "20"],
	["=SUMPRODUCT(--(INDEX(A2:B5,0,1)>20))", "2"],
	["=INDEX(B2:B5,MATCH(30,A2:A5,0))", "3"],
	["=LET(d,Data,SUM(d))", "100"],
	["=LET(d,A2:A5,SUM(d))", "100"],
	["=LET(d,A2:A5,SUMPRODUCT(ROW(d)*d))", "400"],
	["=LET(d,Data,LOOKUP(2,1/(d>10),ROW(d)))", "5"],
	["=LET(d,A2:A5,LOOKUP(2,1/(d>10),ROW(d)))", "5"],
	["=LET(d,Data,AGGREGATE(14,6,ROW(d)/(d>10),1))", "5"],
	["=LET(n,2,SUM(OFFSET(A2,0,0,n)))", "30"],
	["=LAMBDA(d,SUM(d))(A2:A5)", "100"],
	["=LAMBDA(d,SUMPRODUCT(ROW(d)*d))(Data)", "400"],
	["=SUM(OFFSET(A2,0,0,COUNTA(A2:A5)))", "100"],
	["=SUMPRODUCT(OFFSET(A2,0,0,COUNTA(A2:A5))*2)", "200"],
	["=SUM(Filled)", "100"],
	["=SUM(A2:INDEX(A2:A5,COUNTA(A2:A5)))", "100"],
	["=OFFSET(A2,1,0)*2", "40"],
	['=INDIRECT("A"&ROW(A3))*2', "40"],
	["=ROW(OFFSET(A2,1,0))", "3"],
	["=ROW(A5)-ROW(A2)", "3"],
	["=MIN(ROW(A2:A5))", "2"],
	["=ROW(A9)-MIN(ROW(Data))+1", "8"],
	["=SUMPRODUCT(ROW(A2:A5))", "14"],
	["=SUMPRODUCT(--(ROW(A2:A5)<=3),A2:A5)", "30"],
	["=COLUMN(B2)", "2"],
	["=COLUMNS(A2:B2)", "2"],
	["=MIN(COLUMN(A2:B2))", "1"],
	["=LOOKUP(30,A2:A5,B2:B5)", "3"],
	["=LOOKUP(30,Data,ROW(A2:A5))", "4"],
	["=AGGREGATE(9,6,A2:A5)", "100"],
	["=AGGREGATE(15,6,ROW(A2:A5)-1,1)", "1"],
	["=SUMPRODUCT(A2:A5,B2:B5)", "300"],
	["=SUMXMY2(Data,ROW(A2:A5))", "2254"],
	["=FORECAST(10,Data,ROW(A2:A5))", "90"],
	["=XMATCH(30,A2:A5)", "3"],
	["=XMATCH(4,ROW(A2:A5))", "3"],
	["=MATCH(30,A2:A5,0)", "3"],
	["=MATCH(30,OFFSET(A2,0,0,4),0)", "3"],
	["=IF(A2>5,SUM(A2:A5),0)", "100"],
	['=IF(OFFSET(A2,1,0)>5,"y","n")', "y"],
	["=IFS(A2>50,1,TRUE,SUM(A2:A5))", "100"],
	["=SUMPRODUCT(IFS(OFFSET(A2:A5,0,0)>20,1,TRUE,0))", "2"],
	['=IFERROR(VLOOKUP(99,A2:B5,2,FALSE),"none")', "none"],
	["=IFERROR(SUM(OFFSET(A2,0,0,4)),0)", "100"],
	["=CHOOSE(2,A2,A3)", "20"],
	["=SUM(CHOOSE(2,A2:A5,B2:B5))", "10"],
	["=SUMPRODUCT(CHOOSE(1+(OFFSET(A2,0,0,4)>20),1,2))", "6"],
	["=VLOOKUP(30,A2:B5,2,FALSE)", "3"],
	["=VLOOKUP(30,OFFSET(A2,0,0,4,2),2,FALSE)", "3"],
	["=SUM(A2:INDEX(A:A,4))", "60"],
	["=SUM(OFFSET(A1,1,0):OFFSET(A1,4,0))", "100"],
	['=SUM(INDIRECT("A"&2):INDIRECT("A"&5))', "100"],
	['=SUMPRODUCT((INDIRECT("A"&2):INDIRECT("A"&5)>20)*1)', "2"],
	["=SUM(Table1[h])", "100"],
	["=INDEX(Table1[v],MATCH(20,Table1[h],0))", "2"],
	["=SUM(OFFSET(Table1[[#Headers],[h]],1,0,4))", "100"],
	["=SUMPRODUCT(OFFSET(Table1[[#Headers],[h]],1,0,4)*2)", "200"],
	["=LET(t,Table1[h],SUMPRODUCT((t>10)*ROW(t)))", "12"],
	["=SUM(Data)", "100"],
	["=SUM(RelM)", "90"],
	["=Top*2", "20"],
	["=SUM(Ix)", "10"],
	["=ROW(Top)", "2"],
	["=COUNT(OFFSET(Top,0,0,3))", "3"],
	// Read in the formula's own row.
	['=MAX((INDIRECT("Data")=A2)*1)', "1"],
	// A name's array and what LET binds, each calculated with more than once.
	["=LET(w,Weights,a,OFFSET(A2,0,0,4),SUMPRODUCT(w*a))", "30"],
	["=LET(w,Weights,SUMPRODUCT(w*2)+SUMPRODUCT(w*OFFSET(A2,0,0,4))+SUM(w))", "33"],
	["=LET(d,{1;2;3},SUMPRODUCT((d>1)*d))", "5"],
	["=SUM(Weights)", "1"],
	["=SUM((ROW(A2:A5)=ROW())*1)", "1"],
	// Beside an array constant.
	["=SUM(SUBTOTAL(9,OFFSET(A2,{0;1;2},0)))", "60"],
	["=SUM(A2:A5)+SUM({1,2})", "103"],
	["=SUMPRODUCT(ROW(A2:A4)*{1;2;3})", "20"],
	['=LOOKUP(4,ROW(A2:A4),{"a";"b";"c"})', "c"],
	["=INDEX({5;6;7},ROW(A2))", "6"],
	["=MIN(ROW(A2:A4))+SUM({1,2})", "5"]
]

const ARRAYS: readonly (readonly [string, string])[] = [
	["=OFFSET(A2:A5,0,0)", "10"],
	["=SUM(OFFSET(A2:A5,0,0)*B2:B5)", "300"],
	["=SUMPRODUCT(ABS(OFFSET(A2:A5,0,0)))", "100"],
	["=SUMPRODUCT(IF(OFFSET(A2:A5,0,0)>20,1,0))", "2"],
	['=INDIRECT("A2:A5")', "10"],
	['=SUMPRODUCT(LEN(INDIRECT("A2:A5")))', "8"],
	['=SUMPRODUCT(IFERROR(INDIRECT("A2:A5")*1,0))', "100"],
	["=INDEX(A2:B5,0,2)", "1"],
	["=SUMPRODUCT(ABS(INDEX(A2:B5,0,1)))", "100"],
	["=INDEX(B2:B5,MATCH(1,(A2:A5=30)*(B2:B5=3),0))", "3"],
	["=INDEX(B2:B5,MATCH(1,INDEX((A2:A5=30)*(B2:B5=3),0),0))", "3"],
	["=LET(d,A2:A5,SUMPRODUCT((MOD(ROW(d),2)=0)*d))", "40"],
	["=LET(d,A2:A5,SUMPRODUCT(IF(ROW(d)>2,d,0)))", "90"],
	["=LET(d,A2:A5,ROW(d))", "2"],
	["=LET(d,A2:A5,FILTER(d,d>10))", "20"],
	["=LAMBDA(d,SUMPRODUCT(ABS(d)))(A2:A5)", "100"],
	["=SUM(MAP(A2:A5,LAMBDA(x,x*2)))", "200"],
	["=ROW(A2:A5)", "2"],
	["=SUMPRODUCT(MOD(ROW(A2:A5),2)*A2:A5)", "60"],
	["=SUMPRODUCT(COLUMN(A2:B2)*A2:B2)", "12"],
	["=LOOKUP(2,1/(A2:A5=30),B2:B5)", "3"],
	["=LOOKUP(2,1/(ABS(A2:A5)=30),B2:B5)", "3"],
	["=LOOKUP(2,1/IF(OFFSET($D$1,$D$2,-3):OFFSET($D$1,$D$5,-3)>20,1,0),B2:B5)", "4"],
	["=AGGREGATE(14,6,A2:A5/(B2:B5>1),1)", "40"],
	['=AGGREGATE(14,6,LEN(INDIRECT("A2:A5")),1)', "2"],
	["=SUMPRODUCT((A2:A5>10)*(B2:B5<4)*A2:A5)", "50"],
	["=SUMPRODUCT(ABS(A2:A5))", "100"],
	["=SUMPRODUCT(1/COUNTIF(A2:A5,A2:A5))", "4"],
	["=SUMPRODUCT(SUMIF(A2:A5,{10,20},B2:B5))", "3"],
	["=SUM(LARGE(A2:A5,{1,2}))", "70"],
	["=XMATCH(30,ABS(A2:A5))", "3"],
	["=XLOOKUP(30,A2:A5,B2:B5)", "3"],
	["=XLOOKUP(30,Data,ROW(A2:A5))", "4"],
	["=IF(A2:A5>20,1,0)", "0"],
	["=SUM(IF(A2:A5>20,1,0))", "2"],
	["=SUMPRODUCT(IF(A2:A5>20,1,0))", "2"],
	["=SUMPRODUCT(IFS(A2:A5>20,1,TRUE,0))", "2"],
	['=SUMPRODUCT(IFS(ABS(INDIRECT("A2:A5"))>20,1,TRUE,0))', "2"],
	["=SUMPRODUCT(IFERROR(A2:A5/B2:B5,0))", "40"],
	["=SUMPRODUCT(IFERROR(Data/B2:B5,0))", "40"],
	["=SUMPRODUCT(CHOOSE(1+(A2:A5>20),1,2))", "6"],
	['=SUMPRODUCT(SWITCH(INDIRECT("A2:A5"),20,1,0))', "1"],
	["=SUMPRODUCT(VLOOKUP(A2:A3,A2:B5,2,FALSE))", "3"],
	['=SUMPRODUCT(VLOOKUP(INDIRECT("A2:A3"),A2:B5,2,FALSE))', "3"],
	['=SUMPRODUCT(IF(INDIRECT("A"&2):INDIRECT("A"&5)>20,1,0))', "2"],
	["=SUMPRODUCT(IFERROR(OFFSET($D$1,$D$2,-3):OFFSET($D$1,$D$5,-3)*1,0))", "100"],
	['=SUMPRODUCT(IFS(ABS(INDIRECT("A"&2):INDIRECT("A"&5))>20,1,TRUE,0))', "2"],
	["=SUMPRODUCT(ABS(A2:INDEX(A2:A5,4)))", "100"],
	["=COLUMN(A2:B2)", "1"],
	['=SUMPRODUCT(IFERROR(1/INDIRECT("A2"):A5,0))', "0.208333333333333"],
	["=SUMPRODUCT(ABS(Table1[h]))", "100"],
	["=SUMPRODUCT(IF(Table1[h]>10,1,0))", "3"],
	["=SUMPRODUCT(IF(OFFSET(Table1[[#Headers],[h]],1,0,4)>20,1,0))", "2"],
	["=SUMPRODUCT(IFERROR(OFFSET(Table1[[#Headers],[h]],1,0,4)*1,0))", "100"],
	["=SUMPRODUCT(IF(OFFSET(A2,0,0,4)>Table2[One],1,0))", "2"],
	// A defined name of a range, or of what gives several values, is taken as the range, a table's column too.
	["=SUMPRODUCT(ABS(OFFSET(RelM,0,0)))", "90"],
	["=SUMPRODUCT(IF(OFFSET(RelM,0,0)>20,1,0))", "2"],
	["=INDEX(B2:B5,AGGREGATE(14,6,ROW(A2:A5)/(Data=A4),1)-1)", "3"],
	['=IFERROR(INDEX(B2:B5,AGGREGATE(15,6,(ROW(B2:B5)-ROW(B2)+1)/(Data>10),2)),"")', "3"],
	["=LET(d,Data,SUMPRODUCT((MOD(ROW(d),2)=0)*d))", "40"],
	["=LET(d,Data,SUMPRODUCT(IF(ROW(d)>2,d,0)))", "90"],
	["=LET(d,RelM,SUMPRODUCT(IF(ROW(d)>2,1,0)))", "4"],
	["=LAMBDA(d,SUMPRODUCT(ABS(d)))(Data)", "100"],
	["=ROW(Data)", "2"],
	["=SUMPRODUCT((MOD(ROW(Data),2)=0)*Data)", "40"],
	["=LOOKUP(2,1/(Data=30),ROW(A2:A5))", "4"],
	["=AGGREGATE(14,6,ROW(A2:A5)/(Data=30),1)", "4"],
	["=SUMPRODUCT(ABS(Data))", "100"],
	["=SUMPRODUCT(1/COUNTIF(Data,Data))", "4"],
	["=SUMPRODUCT(IF(Data>20,1,0))", "2"],
	["=SUMPRODUCT((Table1[h]>10)*Table1[v])", "9"],
	["=SUMPRODUCT(Ix*Data)", "300"],
	["=SUMPRODUCT(LEN(Ix))", "4"],
	["=SUMPRODUCT(OFFSET(A2,0,0,4)*Weights)", "30"],
	['=SUMPRODUCT(Weights*INDIRECT("Data"))', "30"]
]

// Ordinary formulas giving an error or fewer of the values: the array's are right.
const NEEDS_ARRAY: readonly (readonly [string, string])[] = [
	["=SUM(OFFSET(A2,0,0,4)*2)", "200"],
	["=SUM(Table1[h]*1)", "100"],
	["=SUM(INDEX(A2:B5,0,1)*2)", "200"],
	["=MAX(ROW(A2:A5))", "5"],
	["=SUM(ROW(A2:A5))", "14"],
	["=SUM(COLUMN(A2:B2))", "3"],
	["=MATCH(4,ROW(A2:A5),0)", "3"],
	["=LET(d,Data,SUM(ROW(d)))", "14"],
	['=IFERROR(SUM(INDIRECT("Data")*1),0)', "100"],
	['=COUNT(-INDIRECT("Data"))', "4"],
	["=OFFSET(A2,0,0,3)", "10"],
	["=SUM(OFFSET(A2,0,0,4)*Weights)", "30"],
	["=MAX(OFFSET(A2,0,0,4)+Weights)", "40.4"],
	["=LET(d,OFFSET(A2,0,0,4)*1,SUM(d*2)+SUM(d))", "300"],
	["=LET(d,ROW(A2:A5),SUM(d*2)+SUM(d))", "42"],
	// Rows and columns numbered beside an array constant, which an ordinary formula calculates over whole.
	["=SUM(SUBTOTAL(9,OFFSET(A2,ROW(A2:A4)-2,0)))+SUM({1})", "61"],
	["=SUM(SUBTOTAL(9,OFFSET(A2,ROW(A2:A4)-2,0))*{1;0;1})", "40"],
	["=SUM(SUBTOTAL(9,OFFSET(A2,ROW(A2:A4)-2,{0,1})))", "66"],
	['=SUM(MID("123",ROW(INDIRECT("1:3")),1)*{1;1;1})', "6"],
	["=SUM(ROW(A2:A4)*{1;2;3})", "20"],
	["=SUM(ROW(A2:A4),{1,2})", "12"],
	["=MATCH(3,ROW(A2:A4)*{1;1;1},0)", "2"],
	["=SUM({1,2})+SUM(COLUMN(A2:C2))", "9"],
	["=LET(a,ROW(A2:A4)-1,b,SUM({1,2}),SUM(a)+b)", "9"]
]

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason}`)
}

// The formulas typed three columns apart in row 2 of a sheet with two tables: the value and storage of each as saved.
// `blank`: over A2:B5 left empty, filled in once the formulas stand; `row`: 0-based, the row they are typed in.
async function stored(
	formulas: readonly string[],
	blank: false | "all" | "last" = false,
	row = 1
): Promise<(readonly [string, string | undefined, "array" | "ordinary"])[]> {
	const { session }: { session: SheetSessionApi } = await openKeys({
		sheets: [
			{
				name: "S",
				body: sheetBody([
					["n", "v", null, "i", null, "h", "v", null, "One", "Two"],
					[10, 1, null, 1, null, 10, 1, null, 20, 2],
					[20, 2, null, 2, null, 20, 2],
					[30, 3, null, 3, null, 30, 3],
					[40, 4, null, 4, null, 40, 4]
				])
			}
		],
		workbookTail:
			'<definedNames><definedName name="Data">S!$A$2:$A$5</definedName><definedName name="Filled">OFFSET(S!$A$2,0,0,COUNTA(S!$A$2:$A$5))</definedName><definedName name="Ix">INDEX(S!$A$2:$B$5,0,2)</definedName><definedName name="RelM">S!$A2:$A5</definedName><definedName name="Top">S!$A$2</definedName><definedName name="Weights">{0.1;0.2;0.3;0.4}</definedName></definedNames>'
	})

	await session.intent()

	for (const range of [
		{ startRow: 0, startCol: 5, endRow: 4, endCol: 6 },
		{ startRow: 0, startCol: 8, endRow: 1, endCol: 9 }
	])
		ok(await session.command({ type: "table.create", sheet: 0, range, header: true }))

	const DATA: readonly [number, number, string][] = [10, 20, 30, 40].flatMap((value, index): [number, number, string][] => [
		[index + 1, 0, String(value)],
		[index + 1, 1, String(index + 1)]
	])
	const later = blank === false ? [] : DATA.filter(([at]) => blank === "all" || at > 1)

	if (later.length > 0)
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells(later.map(([line, col]) => [line, col, ""])) }))

	const at = (index: number): number => 20 + index * 3

	ok(
		await session.command({
			type: "cells.set",
			sheet: 0,
			cells: cells(formulas.map((formula, index): [number, number, string] => [row, at(index), formula]))
		})
	)

	if (later.length > 0) ok(await session.command({ type: "cells.set", sheet: 0, cells: cells(later) }))

	const saved = await session.save()

	session.close()

	if (!saved.ok) throw new Error(`not saved: ${saved.reason}`)

	const xml = strFromU8(unzipSync(saved.bytes)["xl/worksheets/sheet1.xml"] as Uint8Array)

	return formulas.map((formula, index) => {
		const cell = new RegExp(`<c r="${columnName(at(index))}${String(row + 1)}"[^>]*>.*?</c>`).exec(xml)?.[0] ?? ""

		return [formula, /<v>(.*?)<\/v>/.exec(cell)?.[1], cell.includes('t="array"') ? "array" : "ordinary"]
	})
}

describe("a typed formula", () => {
	it("is an ordinary formula where that shows its value", async () => {
		expect(await stored(ORDINARY.map(([formula]) => formula))).toEqual(ORDINARY.map(([formula, value]) => [formula, value, "ordinary"]))
	})

	it("is a dynamic array where a range stands in it and a function or operator is given an array for one value", async () => {
		expect(await stored(ARRAYS.map(([formula]) => formula))).toEqual(ARRAYS.map(([formula, value]) => [formula, value, "array"]))
	})

	it("is a dynamic array where an ordinary formula would not show its value", async () => {
		expect(await stored(NEEDS_ARRAY.map(([formula]) => formula))).toEqual(
			NEEDS_ARRAY.map(([formula, value]) => [formula, value, "array"])
		)
	})

	it("is stored by what it reads where it draws a random number, not by the number drawn", async () => {
		const drawn = await stored([
			"=SMALL(ROW(A2:A5),1)+RAND()",
			"=INDEX(ROW(A2:A5),1)*RANDBETWEEN(1000,900000)",
			"=MAX(ROW(A2:A5))+RAND()"
		])

		expect(drawn.map(([, , storage]) => storage)).toEqual(["ordinary", "ordinary", "array"])
		expect(Math.floor(Number(drawn[0]?.[1]))).toBe(2)
		expect(Math.floor(Number(drawn[2]?.[1]))).toBe(5)
	})

	const BLANK_FIRST: readonly (readonly [string, string])[] = [
		["=SUM(OFFSET(A2,0,0,4)*2)", "200"],
		['=SUM(INDIRECT("A2:A5")*2)', "200"],
		['=SUM(2*INDIRECT("Data"))', "200"],
		["=SUM(-OFFSET(A2,0,0,4))", "-100"],
		["=SUM(OFFSET(A2,0,0,4)*OFFSET(B2,0,0,4))", "300"],
		["=SUM(LEN(OFFSET(A2,0,0,4)))", "8"],
		["=SUM(INDEX(A2:B5,0,1)*2)", "200"],
		["=LET(d,OFFSET(A2,0,0,4),SUM(d*2))", "200"],
		['=IFERROR(SUM(INDIRECT("Data")*1),0)', "100"],
		["=SUM(SUBTOTAL(9,OFFSET(A2,ROW(A2:A4)-2,0)))", "60"],
		["=SUM(SUBTOTAL(9,OFFSET(A2,ROW(A2:A4)-2,0)))+SUM({1})", "61"],
		// As many cells as are filled in: none or one while they are blank.
		["=SUM(OFFSET(A2,0,0,COUNTA(A2:A5))*2)", "200"],
		["=SUM(OFFSET(A2,0,0,MAX(1,COUNTA(A2:A5)))*2)", "200"],
		["=IFERROR(SUM(OFFSET(A2,0,0,COUNTA(A2:A5))*2),0)", "200"],
		["=SUM(OFFSET(A2,0,0,COUNTA(A2:A5))*OFFSET(B2,0,0,COUNTA(B2:B5)))", "300"],
		["=SUM(2*OFFSET(A2,0,0,1,COUNTA(A2:B2)))", "22"],
		["=LET(n,COUNTA(A2:A5),SUM(OFFSET(A2,0,0,n)*2))", "200"],
		['=SUM(INDIRECT("A2:A"&COUNTA(A2:A5)+1)*2)', "200"],
		["=SUM(A2:INDEX(A2:A5,COUNTA(A2:A5))*2)", "200"],
		["=SUM(Filled*2)", "200"]
	]

	it.each([
		["blank cells", "all"],
		["cells filled in the formula's own row alone", "last"]
	] as const)("is a dynamic array by what it calculates over %s, not by the values it gives there", async (_case, blank) => {
		expect(
			await stored(
				BLANK_FIRST.map(([formula]) => formula),
				blank
			)
		).toEqual(BLANK_FIRST.map(([formula, value]) => [formula, value, "array"]))
	})

	it("is a dynamic array over blank cells in a row the range does not cross too", async () => {
		expect(
			await stored(
				BLANK_FIRST.map(([formula]) => formula),
				"all",
				8
			)
		).toEqual(BLANK_FIRST.map(([formula, value]) => [formula, value, "array"]))
	})

	it("is an ordinary formula over blank cells where an ordinary one reads as many", async () => {
		const read = ORDINARY.filter(([formula]) =>
			[
				"=SUM(OFFSET(A2,0,0,4))",
				"=OFFSET(A2,1,0)",
				"=SUM(OFFSET(A2,0,0,COUNTA(A2:A5)))",
				"=SUMPRODUCT(OFFSET(A2,0,0,COUNTA(A2:A5))*2)",
				"=SUM(Filled)",
				"=SUM(A2:INDEX(A2:A5,COUNTA(A2:A5)))",
				"=OFFSET(A2,1,0)*2",
				'=INDIRECT("A"&ROW(A3))*2',
				"=SUMPRODUCT(ABS(OFFSET(A2,0,0,4)))",
				'=SUM(INDIRECT("A2:A5"))',
				'=SUMPRODUCT((INDIRECT("Data")>10)*INDIRECT("B2:B5"))',
				"=INDEX(A2:A5,3)",
				"=LET(d,A2:A5,SUMPRODUCT(ROW(d)*d))",
				"=SUMPRODUCT(--(ROW(A2:A5)<=3),A2:A5)",
				"=AGGREGATE(9,6,A2:A5)",
				'=SUMPRODUCT((INDIRECT("A"&2):INDIRECT("A"&5)>20)*1)',
				"=SUM((ROW(A2:A5)=ROW())*1)",
				"=SUM(SUBTOTAL(9,OFFSET(A2,{0;1;2},0)))",
				"=LET(w,Weights,a,OFFSET(A2,0,0,4),SUMPRODUCT(w*a))"
			].includes(formula)
		)

		expect(read).toHaveLength(19)
		expect(
			await stored(
				read.map(([formula]) => formula),
				"all"
			)
		).toEqual(read.map(([formula, value]) => [formula, value, "ordinary"]))
	})
})
