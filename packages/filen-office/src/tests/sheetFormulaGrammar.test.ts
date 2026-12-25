import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { SheetSessionApi } from "../core/sheet/protocol"
import { ExternalAreas, externalValuesFormula } from "../core/sheet/formula/externalValues"
import { FormulaEngine } from "../core/sheet/formula/index"
import { previewable } from "../core/sheet/formula/preview"
import { engineCellFormula, shownFormula, storedFormula, unstoredTrimReference, wellFormedFormula } from "../core/sheet/refs/formulaRefs"
import { buildXlsx } from "./oracles/sheet/synthetic"
import { openFixture, tileTexts } from "./sheetSessionFixtures"

// What a formula's text becomes between the formula bar, the file and the engine.

function workbook(names: readonly string[], body: string): Uint8Array {
	return buildXlsx({
		sheets: names.map((name, at) => ({ name, body: at === 0 ? body : "<sheetData/>" })),
		application: { name: "Microsoft Excel", version: "16.0300" },
		calcPr: 'calcId="191029"'
	})
}

const row = (index: number, cells: string): string => `<row r="${String(index)}">${cells}</row>`
const number = (cell: string, value: number): string => `<c r="${cell}"><v>${String(value)}</v></c>`
const text = (cell: string, value: string): string => `<c r="${cell}" t="str"><v>${value}</v></c>`
// A1:A5 = 1 2 3 4 5 and B1:B5 = 10 20 30 40 50.
const NUMBERS = `<sheetData>${[1, 2, 3, 4, 5].map(at => row(at, number(`A${String(at)}`, at) + number(`B${String(at)}`, at * 10))).join("")}</sheetData>`

function position(cell: string): [number, number] {
	return [Number(cell.slice(1)) - 1, cell.charCodeAt(0) - 65]
}

async function open(bytes: Uint8Array): Promise<{ session: SheetSessionApi; sheets: number[] }> {
	const { session, info } = await openFixture(bytes)

	expect(await session.intent()).toEqual({ state: "writable" })

	return { session, sheets: info.sheets.map(sheet => sheet.id) }
}

async function type(session: SheetSessionApi, sheet: number, cell: string, input: string): Promise<boolean> {
	const [at, col] = position(cell)
	const result = await session.command({
		type: "cells.set",
		sheet,
		cells: { rows: Uint32Array.of(at), cols: Uint16Array.of(col), inputs: [input] }
	})

	return result.ok
}

async function shown(session: SheetSessionApi, sheet: number, cells: readonly string[]): Promise<(string | undefined)[]> {
	const [tile] = (await session.tiles(sheet, Uint32Array.of(0, 0))).tiles

	if (tile === undefined) throw new Error("no tile")

	const texts = tileTexts(tile)

	return cells.map(cell => texts.get(position(cell).join(",")))
}

async function savedFormula(session: SheetSessionApi, cell: string): Promise<string | undefined> {
	const result = await session.save()

	if (!result.ok) throw new Error("not saved")

	const xml = strFromU8(unzipSync(result.bytes)["xl/worksheets/sheet1.xml"] as Uint8Array)

	return new RegExp(`<c r="${cell}"[^>]*><f[^>]*>([^<]*)</f>`).exec(xml)?.[1]
}

describe("a backslash in a string literal", () => {
	const cases: [formula: string, value: string | number][] = [
		['A1&"\\"&B1', "dir\\file"],
		['"\\"', "\\"],
		['"C:\\dir\\"&A1', "C:\\dir\\dir"],
		['SUBSTITUTE("a/b","/","\\")', "a\\b"],
		['FIND("\\","x\\y")', 2],
		['IF(RIGHT("x\\")="\\",1,2)', 1],
		['LEN("\\\\")', 2],
		['LEN("\\\\\\")', 3],
		['LEN("a\\b")', 3],
		['"a""\\"', 'a"\\'],
		['"a\\""b"', 'a\\"b'],
		['"""\\"""', '"\\"'],
		['LEN("a\\\nb")', 4],
		['LEN("a\\\r\nb")', 5],
		['LEN("a\\\\\nb")', 5],
		['LEN("a\\\u2028b")', 4]
	]

	it("is text, as Excel reads it, wherever it stands", () => {
		const engine = new FormulaEngine(
			[{ name: "S", rows: [["dir", "file"], ...cases.map(([formula]) => [engineCellFormula(formula)])], formulas: [] }],
			[]
		)

		try {
			expect(cases.map(([formula], at) => [formula, engine.result(0, at + 1, 0).value])).toEqual(cases)
		} finally {
			engine.destroy()
		}
	})

	it("is left in the literal where the engine reads it", () => {
		expect(engineCellFormula('"a\\b"&"\\\\"')).toBe('="a\\b"&"\\\\"')
		expect(engineCellFormula('"\\"&A1')).toBe("=(CHAR(92))&A1")
		expect(engineCellFormula('"x""y"')).toBe('=("x"&CHAR(34)&"y")')
	})

	it("calculates again in a formula from a file, and when typed", async () => {
		const formula = '<c r="C1" t="str"><f>A1&amp;"\\"&amp;B1</f><v>dir\\file</v></c>'
		const { session, sheets } = await open(
			workbook(["S"], `<sheetData>${row(1, text("A1", "dir") + text("B1", "file") + formula)}</sheetData>`)
		)
		const [sheet = 0] = sheets

		await type(session, sheet, "A1", "NEW")
		await type(session, sheet, "D1", '=SUBSTITUTE(C1,"\\","/")')
		expect(await shown(session, sheet, ["C1", "D1"])).toEqual(["NEW\\file", "NEW/file"])
		expect(await savedFormula(session, "C1")).toBe('A1&amp;"\\"&amp;B1')
		session.close()
	})

	it("calculates in a value kept of another workbook", () => {
		const data = { cells: new Map([[0, "C:\\data\\"]]), lastRow: 0, lastCol: 0 }
		const read = externalValuesFormula(
			"[1]Data!A1&B1",
			new Map([["1", { sheets: ["Data"], data: [data], names: [] }]]),
			new ExternalAreas()
		)

		expect(engineCellFormula(read ?? "")).toBe('=("C:\\data"&CHAR(92))&B1')
	})
})

describe("a deleted reference", () => {
	it("reaches the engine as the error alone, without its sheet or the range it ended", () => {
		expect(engineCellFormula("IFERROR(S!#REF!+1,0)")).toBe("=IFERROR(#REF!+1,0)")
		expect(engineCellFormula("SUM('My S'!#REF!:B5)")).toBe("=SUM(#REF!)")
		expect(engineCellFormula("SUM(A1:OFFSET(#REF!,2,0))")).toBe("=SUM(FILEN.RANGE(A1,FILEN.OFFSET(#REF!,2,0)))")
		expect(engineCellFormula("SUM(#REF!:OFFSET(A1,2,0))")).toBe("=SUM(#REF!)")
		expect(engineCellFormula('"S!#REF!"&#N/A')).toBe('="S!#REF!"&#N/A')
	})
})

describe("trim references on a sheet whose name has letters past ASCII", () => {
	it("are stored as Excel's calls with the whole name, and shown as typed", () => {
		const stored: Record<string, string> = {
			"SUM(Übersicht!A1:.A9)": "SUM(_xlfn._TRO_TRAILING(Übersicht!A1:A9))",
			"SUM(Größe!A:.A)": "SUM(_xlfn._TRO_TRAILING(Größe!A:A))",
			"数据!A.:.A": "_xlfn._TRO_ALL(数据!A:A)",
			"Año.1!A.:A+1": "_xlfn._TRO_LEADING(Año.1!A:A)+1"
		}

		for (const [typed, file] of Object.entries(stored)) {
			expect(storedFormula(typed)).toBe(file)
			expect(shownFormula(file)).toBe(typed)
			expect(unstoredTrimReference(typed)).toBe(false)
		}
	})

	it("are left to be refused where the text is no reference of one sheet's", () => {
		for (const typed of ["SUM(Übersicht:Größe!A1:.A9)", "[1]Übersicht!A1:.A9", "U\u0308bersicht!A1:.A9"]) {
			expect(storedFormula(typed)).toBe(typed)
			expect(unstoredTrimReference(typed)).toBe(true)
		}
	})

	it("shows a name once cut by the call as it was typed, so it can be entered again", () => {
		expect(shownFormula("SUM(Ü_xlfn._TRO_TRAILING(bersicht!A1:A9))")).toBe("SUM(Übersicht!A1:.A9)")
	})

	it("calculate", async () => {
		const { session, sheets } = await open(workbook(["Übersicht", "T"], NUMBERS))
		const [, sheet = 0] = sheets

		await type(session, sheet, "A1", "=SUM(Übersicht!A1:.A9)")
		expect(await shown(session, sheet, ["A1"])).toEqual(["15"])
		session.close()
	})
})

describe("function names standing for functions", () => {
	const roundTrips = (cases: Record<string, string>): void => {
		for (const [typed, file] of Object.entries(cases)) {
			expect(storedFormula(typed)).toBe(file)
			expect(storedFormula(shownFormula(file))).toBe(file)
		}
	}

	it("are marked in a stack given as GROUPBY's or PIVOTBY's function", () => {
		roundTrips({
			"GROUPBY(A2:A8,D2:D8,HSTACK(SUM,AVERAGE))": "_xlfn.GROUPBY(A2:A8,D2:D8,_xlfn.HSTACK(_xleta.SUM,_xleta.AVERAGE))",
			"groupby(A2:A8,D2:D8, vstack( sum , count ),3)": "_xlfn.GROUPBY(A2:A8,D2:D8, _xlfn.VSTACK( _xleta.SUM , _xleta.COUNT ),3)",
			"PIVOTBY(A2:A8,B2:B8,D2:D8,HSTACK(SUM,LAMBDA(x,MAX(x))))":
				"_xlfn.PIVOTBY(A2:A8,B2:B8,D2:D8,_xlfn.HSTACK(_xleta.SUM,_xlfn.LAMBDA(_xlpm.x,MAX(_xlpm.x))))"
		})
	})

	it("are names of the workbook everywhere else in a helper's arguments", () => {
		roundTrips({
			"GROUPBY(Year,Sales,SUM)": "_xlfn.GROUPBY(Year,Sales,_xleta.SUM)",
			"PIVOTBY(Year,Month,Sales,SUM,,,Type)": "_xlfn.PIVOTBY(Year,Month,Sales,_xleta.SUM,,,Type)",
			"REDUCE(Rate,A1:A3,SUM)": "_xlfn.REDUCE(Rate,A1:A3,_xleta.SUM)",
			"GROUPBY(HSTACK(Year,Month),Sales,SUM)": "_xlfn.GROUPBY(_xlfn.HSTACK(Year,Month),Sales,_xleta.SUM)",
			"GROUPBY(A1:A3,HSTACK(Value,Rate),HSTACK(SUM,COUNT))":
				"_xlfn.GROUPBY(A1:A3,_xlfn.HSTACK(Value,Rate),_xlfn.HSTACK(_xleta.SUM,_xleta.COUNT))",
			"GROUPBY(IF(A1=1,Year,Month),Sales,SUM)": "_xlfn.GROUPBY(IF(A1=1,Year,Month),Sales,_xleta.SUM)",
			"HSTACK(SUM,AVERAGE)": "_xlfn.HSTACK(SUM,AVERAGE)"
		})
	})

	it("are marked among the values IF, IFS, SWITCH and CHOOSE give a helper's function, never in a condition", () => {
		roundTrips({
			"GROUPBY(A1:A4,B1:B4,IF(Year=1,SUM,AVERAGE))": "_xlfn.GROUPBY(A1:A4,B1:B4,IF(Year=1,_xleta.SUM,_xleta.AVERAGE))",
			"GROUPBY(A1:A4,B1:B4,IF(Year,SUM,AVERAGE))": "_xlfn.GROUPBY(A1:A4,B1:B4,IF(Year,_xleta.SUM,_xleta.AVERAGE))",
			'GROUPBY(A1:A4,B1:B4,SWITCH(Type,"Sum",SUM,Month,AVERAGE,COUNT))':
				'_xlfn.GROUPBY(A1:A4,B1:B4,_xlfn.SWITCH(Type,"Sum",_xleta.SUM,Month,_xleta.AVERAGE,_xleta.COUNT))',
			"BYROW(A1:B3,CHOOSE(Month,SUM,IFS(Year,MAX,Day,MIN)))":
				"_xlfn.BYROW(A1:B3,CHOOSE(Month,_xleta.SUM,_xlfn.IFS(Year,_xleta.MAX,Day,_xleta.MIN)))",
			"GROUPBY(A1:A4,B1:B4,IF(A1,HSTACK(SUM,MAX),SUM))":
				"_xlfn.GROUPBY(A1:A4,B1:B4,IF(A1,_xlfn.HSTACK(_xleta.SUM,_xleta.MAX),_xleta.SUM))"
		})
	})

	it("are marked as the value of a LET name that is called or given to a helper as its function", () => {
		roundTrips({
			"LET(f,SUM,f(A1:A3))": "_xlfn.LET(_xlpm.f,_xleta.SUM,_xlpm.f(A1:A3))",
			"LET(x,1,f,IF(A1=1,SUM,MAX),x+f(A1:A3))": "_xlfn.LET(_xlpm.x,1,_xlpm.f,IF(A1=1,_xleta.SUM,_xleta.MAX),_xlpm.x+_xlpm.f(A1:A3))",
			'LET(f,SWITCH("Sum","Sum",SUM,AVERAGE),GROUPBY(A1:A4,B1:B4,f))':
				'_xlfn.LET(_xlpm.f,_xlfn.SWITCH("Sum","Sum",_xleta.SUM,_xleta.AVERAGE),_xlfn.GROUPBY(A1:A4,B1:B4,_xlpm.f))',
			"LET(f,SUM,GROUPBY(A1:A4,B1:B4,HSTACK(f,MAX)))":
				"_xlfn.LET(_xlpm.f,_xleta.SUM,_xlfn.GROUPBY(A1:A4,B1:B4,_xlfn.HSTACK(_xlpm.f,_xleta.MAX)))",
			"LET(d,Date,d+1)": "_xlfn.LET(_xlpm.d,Date,_xlpm.d+1)",
			"LET(d,Year,GROUPBY(d,B1:B4,SUM))": "_xlfn.LET(_xlpm.d,Year,_xlfn.GROUPBY(_xlpm.d,B1:B4,_xleta.SUM))"
		})
	})

	it("are found in calls nested as deep as Excel takes them", () => {
		let formula = "SUM"

		for (let depth = 0; depth < 60; depth++) formula = `LET(f${String(depth)},${formula},f${String(depth)}(A1))`

		expect(storedFormula(formula)).toContain("_xlpm.f0,_xleta.SUM,_xlpm.f0(A1)")
	})

	it("calculate when typed", async () => {
		const { session, sheets } = await open(workbook(["S"], NUMBERS))
		const [sheet = 0] = sheets

		await type(session, sheet, "D1", "=GROUPBY(A1:A2,B1:B2,HSTACK(SUM,COUNT),0,0)")
		await type(session, sheet, "H1", "=LET(f,SUM,f(A1:A3))")
		expect(await shown(session, sheet, ["D2", "E2", "F2", "H1"])).toEqual(["1", "10", "1", "6"])
		expect(await savedFormula(session, "D1")).toBe("_xlfn.GROUPBY(A1:A2,B1:B2,_xlfn.HSTACK(_xleta.SUM,_xleta.COUNT),0,0)")
		session.close()
	})
})

describe("LET and LAMBDA names at an end of a range", () => {
	it("keep their prefix, and whole columns, sheets and cells never get one", () => {
		const stored: Record<string, string> = {
			"LET(first,A1,last,A5,SUM(first:last))": "_xlfn.LET(_xlpm.first,A1,_xlpm.last,A5,SUM(_xlpm.first:_xlpm.last))",
			"LET(first,A1,last,A5,SUM(first : last))": "_xlfn.LET(_xlpm.first,A1,_xlpm.last,A5,SUM(_xlpm.first : _xlpm.last))",
			"LET(x,A1,SUM(x:B5))": "_xlfn.LET(_xlpm.x,A1,SUM(_xlpm.x:B5))",
			"LET(x,A1,SUM(B5:x))": "_xlfn.LET(_xlpm.x,A1,SUM(B5:_xlpm.x))",
			"LET(s,A1,SUM(s:INDEX(A:A,5)))": "_xlfn.LET(_xlpm.s,A1,SUM(_xlpm.s:INDEX(A:A,5)))",
			"LET(s,A5,SUM(INDEX(A:A,1):s))": "_xlfn.LET(_xlpm.s,A5,SUM(INDEX(A:A,1):_xlpm.s))",
			"MAP(A1:A5,LAMBDA(r,SUM(A$1:r)))": "_xlfn.MAP(A1:A5,_xlfn.LAMBDA(_xlpm.r,SUM(A$1:_xlpm.r)))",
			"LET(p,A1,q,B2,SUM(p:q:C9))": "_xlfn.LET(_xlpm.p,A1,_xlpm.q,B2,SUM(p:q:C9))",
			"LET(p,A1,qq1x,B2,SUM(p:qq1x:C9))": "_xlfn.LET(_xlpm.p,A1,_xlpm.qq1x,B2,SUM(_xlpm.p:_xlpm.qq1x:C9))",
			"LET(f,LAMBDA(n,INDEX(A:A,n)),SUM(A1:f(2)))": "_xlfn.LET(_xlpm.f,_xlfn.LAMBDA(_xlpm.n,INDEX(A:A,_xlpm.n)),SUM(A1:_xlpm.f(2)))",
			"LET(x,A1,SUM(x:'My Sheet'!B5))": "_xlfn.LET(_xlpm.x,A1,SUM(_xlpm.x:'My Sheet'!B5))",
			"LET(a,1,SUM(A:A)+a)": "_xlfn.LET(_xlpm.a,1,SUM(A:A)+_xlpm.a)",
			"LET(a,1,SUM(A : A)+a)": "_xlfn.LET(_xlpm.a,1,SUM(A : A)+_xlpm.a)",
			"LET(a,1,SUM(Sheet1!A:A,$A:B)+a)": "_xlfn.LET(_xlpm.a,1,SUM(Sheet1!A:A,$A:B)+_xlpm.a)",
			"LET(jan,1,SUM(Jan:Mar!A1)+jan)": "_xlfn.LET(_xlpm.jan,1,SUM(Jan:Mar!A1)+_xlpm.jan)",
			"LET(f,LAMBDA(v,v),x,A1:A3,f(x))": "_xlfn.LET(_xlpm.f,_xlfn.LAMBDA(_xlpm.v,_xlpm.v),_xlpm.x,A1:A3,_xlpm.f(_xlpm.x))"
		}

		for (const [typed, file] of Object.entries(stored)) {
			expect(storedFormula(typed)).toBe(file)
			expect(shownFormula(file)).toBe(typed)
			expect(storedFormula(file)).toBe(file)
		}
	})

	it("keep their prefix shown where two of them would read as whole columns", () => {
		const file = "_xlfn.LET(_xlpm.s,A1,_xlpm.e,A5,SUM(_xlpm.s:_xlpm.e)+_xlpm.s)"

		expect(shownFormula(file)).toBe("LET(s,A1,e,A5,SUM(_xlpm.s:_xlpm.e)+s)")
		expect(storedFormula(shownFormula(file))).toBe(file)
	})

	it("keep their prefix shown before another sheet's cell, where they would read as a 3-D reference's first sheet", () => {
		const file = "_xlfn.LET(_xlpm.start,Data!A2,SUM(_xlpm.start:Data!A100)+_xlpm.start)"

		expect(shownFormula(file)).toBe("LET(start,Data!A2,SUM(_xlpm.start:Data!A100)+start)")
		expect(wellFormedFormula(shownFormula(file))).toBe(true)
		expect(storedFormula(shownFormula(file))).toBe(file)
		expect(shownFormula("_xlfn.LET(_xlpm.x,A1,SUM(_xlpm.x : Data!A9))")).toBe("LET(x,A1,SUM(x : Data!A9))")
		expect(storedFormula("LET(x,A1,SUM(x : Data!A9))")).toBe("_xlfn.LET(_xlpm.x,A1,SUM(_xlpm.x : Data!A9))")
	})

	it("reach the engine as ends of the range function", () => {
		expect(engineCellFormula("_xlfn.LET(_xlpm.first,A1,_xlpm.last,A5,SUM(_xlpm.first:_xlpm.last))")).toBe(
			"=LET(_xlpm.first,A1,_xlpm.last,A5,SUM(FILEN.RANGE(_xlpm.first,_xlpm.last)))"
		)
		expect(engineCellFormula("SUM(_xlfn.MAP(A1:A5,_xlfn.LAMBDA(_xlpm.r,SUM(A$1 : _xlpm.r))))")).toContain(
			"SUM(FILEN.RANGE(A$1,_xlpm.r))"
		)
		expect(engineCellFormula("_xlfn.LET(_xlpm.x,A1,SUM(_xlpm.x:T!B5))")).toContain("FILEN.RANGE(_xlpm.x,'T'!B5)")
		expect(engineCellFormula("_xlfn.LET(_xlpm.x,A1:B2,SUM(_xlpm.x))")).toBe("=LET(_xlpm.x,A1:B2,SUM(_xlpm.x))")
	})
})

describe("a LAMBDA's optional parameters", () => {
	it("are stored as Excel declares and uses them, and shown in brackets", () => {
		const stored: Record<string, string> = {
			"LAMBDA(x,[y],IF(ISOMITTED(y),x,x+y))(A1)":
				"_xlfn.LAMBDA(_xlpm.x,_xlop.y,IF(_xlfn.ISOMITTED(_xlpm.y),_xlpm.x,_xlpm.x+_xlpm.y))(A1)",
			"LAMBDA([_a1],[Größe],_a1&Größe)()": "_xlfn.LAMBDA(_xlop._a1,_xlop.Größe,_xlpm._a1&_xlpm.Größe)()",
			"LET(f,LAMBDA(a,[b],a),f(1))": "_xlfn.LET(_xlpm.f,_xlfn.LAMBDA(_xlpm.a,_xlop.b,_xlpm.a),_xlpm.f(1))"
		}

		for (const [typed, file] of Object.entries(stored)) {
			expect(wellFormedFormula(typed)).toBe(true)
			expect(storedFormula(typed)).toBe(file)
			expect(shownFormula(file)).toBe(typed)
			expect(storedFormula(file)).toBe(file)
		}
	})

	it("are no structured reference, nor is one of those a parameter", () => {
		const stored: Record<string, string> = {
			"LAMBDA(x,[Amount])(1)": "_xlfn.LAMBDA(_xlpm.x,[Amount])(1)",
			"LAMBDA(x,x+SUM([@Col],Table1[Col],[Col]))(1)": "_xlfn.LAMBDA(_xlpm.x,_xlpm.x+SUM([@Col],Table1[Col],[Col]))(1)",
			"LAMBDA([@Col],[1]Sheet1!A1,1)(1,2)": "_xlfn.LAMBDA([@Col],[1]Sheet1!A1,1)(1,2)",
			"LET(x,[Amount],x)": "_xlfn.LET(_xlpm.x,[Amount],_xlpm.x)"
		}

		for (const [typed, file] of Object.entries(stored)) expect(storedFormula(typed)).toBe(file)
	})

	it("leave a formula one that can be previewed", () => {
		expect(previewable("LAMBDA(x,[y],x)(1)")).toBe(true)
		expect(previewable("LAMBDA(x,[y],x+[Amount])(1)")).toBe(false)
	})

	it("once stored with both prefixes are shown, and entered again stored, as Excel's", () => {
		const shownText = shownFormula("_xlfn.LAMBDA(_xlpm.x,_xlpm._xlop.y,IF(_xlfn.ISOMITTED(y),_xlpm.x,_xlpm.x+y))(1)")

		expect(shownText).toBe("LAMBDA(x,[y],IF(ISOMITTED(y),x,x+y))(1)")
		expect(storedFormula(shownText)).toBe("_xlfn.LAMBDA(_xlpm.x,_xlop.y,IF(_xlfn.ISOMITTED(_xlpm.y),_xlpm.x,_xlpm.x+_xlpm.y))(1)")
	})
})

describe("operators no file grammar holds", () => {
	it("refuses a space beside what is no reference, and reads one between any two references", () => {
		for (const formula of [
			"5 3",
			"SUM(5 3)",
			"1 000+5",
			"A1 5",
			"5 A1",
			"SUM(A1:A3 5)",
			'"a" A1',
			"{1,2} A1",
			"TRUE FALSE",
			"A1 TRUE",
			"5% A1",
			"A1% B1",
			"1:A1 B2",
			"A1 3+2",
			"A1 3:",
			"A1 (5):3",
			"A1:5",
			"1:B2",
			'A1:"a"',
			"TRUE:A1",
			"A:A Jan:Mar!1",
			"Jan:Mar!1 A:A",
			"Jan:Mar!1:A5",
			"1:3:5",
			"A1:B2:3",
			"A1:3:B2",
			"1:3:5:B2",
			"TRUE:3:4",
			"5%:3:4",
			"A:A A1:3"
		])
			expect([formula, wellFormedFormula(formula)]).toEqual([formula, false])

		for (const formula of [
			"SUM(1:1 A:A)",
			"SUM(A:A 3:3)",
			"A1:B2 2:2",
			"$1:$2 $A1",
			"1 : 1 A:A",
			"A:A 3 : 3 B:B",
			"INDEX(A:A,3) A:A",
			"A:A INDEX(A:A,3)",
			"A1:INDEX(A:A,3) 2:2",
			"(A1:B2) (B1:B3)",
			"A1:B2 (B1:C3):D9",
			"A1# A1:A9",
			"Table1[Col] 3:3",
			"LET(x,A1:B2,x B:B)",
			"#REF! A1",
			"Sheet1!#REF! A1",
			"SUM(#REF!$1:$3)",
			"#REF!1:3",
			"IFERROR(SUM(#REF!$1:$3),0)+1",
			"SUM(#REF!A:B)",
			"SUM(#REF!A1:B2)",
			"Sheet1!1:3 A1:A9",
			"'My Sheet'!1:3 A1:A9",
			"-A1:B2 B1:B3",
			"SUM (A1)",
			"SUM(1:.3 A:.A)",
			"SUM(Sheet2!1.:.3)",
			"A1:B1 A:A 1:1",
			"SUM(Sheet1:Sheet2!2:2)",
			"SUM(Jan:Mar!$1:$3)",
			"SUM([1]S:T!1:3)",
			"SUM(1:1,Jan:Mar!1:3)",
			"@Sheet1:Sheet2!2:2",
			"Jan:Mar!1:1 A:A",
			"A:A Jan:Mar!1:1",
			"SUM(Jan:Mar!A:B)",
			"SUM(Jan:Mar!A1:B2)",
			"SUM('Jan:Mar'!2:2)",
			"SUM(A1:B2:3:4)",
			"SUM(1:3:5:6)",
			"SUM(A1:3:4)",
			"SUM(1:3:A5)",
			"SUM(A1:B2:Sheet1!$3 : $4)",
			"A:A A1:3:4",
			"A1:Jan:Mar!1:2",
			"A:A 1:3:5:6 B:B"
		])
			expect([formula, wellFormedFormula(formula)]).toEqual([formula, true])
	})

	it("takes # after a cell or a name, a range's last cell among them, and stores it as ANCHORARRAY", () => {
		const stored: Record<string, string> = {
			"SUM(A1:B2#)": "SUM(A1:_xlfn.ANCHORARRAY(B2))",
			"A1:$B$2#*2": "A1:_xlfn.ANCHORARRAY($B$2)*2",
			"A1#/2": "_xlfn.ANCHORARRAY(A1)/2",
			"A1#/B2#": "_xlfn.ANCHORARRAY(A1)/_xlfn.ANCHORARRAY(B2)",
			"A1:MyName#": "A1:_xlfn.ANCHORARRAY(MyName)",
			"A1#:B5": "_xlfn.ANCHORARRAY(A1):B5",
			"INDEX(A1#,1):B2#": "INDEX(_xlfn.ANCHORARRAY(A1),1):_xlfn.ANCHORARRAY(B2)"
		}

		for (const [typed, file] of Object.entries(stored)) {
			expect([typed, wellFormedFormula(typed)]).toEqual([typed, true])
			expect(storedFormula(typed)).toBe(file)
			expect(shownFormula(file)).toBe(typed)
		}

		// The last cell is on the range's sheet, spelled out once stored.
		expect(storedFormula("SUM('My S'!A1:B2#)")).toBe("SUM('My S'!A1:_xlfn.ANCHORARRAY('My S'!B2))")
		expect(storedFormula(shownFormula("SUM('My S'!A1:_xlfn.ANCHORARRAY('My S'!B2))"))).toBe(
			"SUM('My S'!A1:_xlfn.ANCHORARRAY('My S'!B2))"
		)

		for (const formula of [
			"5#",
			'"x"#',
			"TRUE#",
			"SUM(A1:A3)#",
			"INDEX(A:A,1)#",
			"(A1)#",
			"A:A#",
			"1:1#",
			"A1##",
			"A1 #",
			"Table1[Col]#",
			"[1]Sheet1!A1#",
			"Sheet1:Sheet2!A1#",
			"Sheet1:Sheet2!1:2#"
		])
			expect([formula, wellFormedFormula(formula)]).toEqual([formula, false])
	})

	it("takes @ before a reference, a lost one too, a name, a call, a group or another @, and stores it as SINGLE", () => {
		const stored: Record<string, string> = {
			"SUM(@(A1:A3))": "SUM(_xlfn.SINGLE((A1:A3)))",
			"@(@A1:A3+1)": "_xlfn.SINGLE((_xlfn.SINGLE(A1:A3)+1))",
			"@5": "_xlfn.SINGLE(5)",
			"@[Col]": "_xlfn.SINGLE([Col])",
			"@'My Sheet'!A1:A3": "_xlfn.SINGLE('My Sheet'!A1:A3)",
			"@LAMBDA(x,x)(A1:A3)": "_xlfn.SINGLE(_xlfn.LAMBDA(_xlpm.x,_xlpm.x)(A1:A3))",
			// As a file's formula shows once copied off the sheet: refusing it refuses the copy.
			"LEN(@#REF!)*2": "LEN(_xlfn.SINGLE(#REF!))*2",
			"@#REF!A1": "_xlfn.SINGLE(#REF!A1)",
			"@@A1:A3": "_xlfn.SINGLE(_xlfn.SINGLE(A1:A3))",
			"SUM(@(A1:A3) @(A2:A4))": "SUM(_xlfn.SINGLE((A1:A3)) _xlfn.SINGLE((A2:A4)))",
			"SUM(A1:A3 #REF!)": "SUM(A1:A3 #REF!)"
		}

		for (const [typed, file] of Object.entries(stored)) {
			expect([typed, wellFormedFormula(typed)]).toEqual([typed, true])
			expect(storedFormula(typed)).toBe(file)
			expect(shownFormula(file)).toBe(typed)
		}

		expect(wellFormedFormula("@ A1:A3")).toBe(true)
		expect(storedFormula("@ A1:A3")).toBe("_xlfn.SINGLE(A1:A3)")

		for (const formula of ['@"x"', "@-A1", "@+A1", "@{1,2}", "@#", "@@", "@"])
			expect([formula, wellFormedFormula(formula)]).toEqual([formula, false])
	})

	it("are refused when typed, and those with a spelling calculate", async () => {
		const { session, sheets } = await open(workbook(["S", "T"], NUMBERS))
		const [sheet = 0] = sheets

		for (const input of ["=5 3", '=@"x"', "=SUM(A1:A3)#", `=${"@".repeat(8000)}`])
			expect(await type(session, sheet, "D1", input)).toBe(false)

		// A pasted text of thousands is answered, as no formula that calculates.
		expect(await type(session, sheet, "D3", `=${"@".repeat(8000)}A1`)).toBe(true)
		expect((await shown(session, sheet, ["D3"]))[0]).toMatch(/^#/)

		expect(await type(session, sheet, "D2", "=@(A1:A3)*10")).toBe(true)
		expect(await type(session, sheet, "D3", "=SUM(A:B 3:3)")).toBe(true)
		expect(await type(session, sheet, "D6", "=SUM(S:T!1:1)")).toBe(true)
		expect(await shown(session, sheet, ["D1", "D2", "D3", "D6"])).toEqual([undefined, "20", "33", "11"])
		expect(await savedFormula(session, "D2")).toBe("_xlfn.SINGLE((A1:A3))*10")
		session.close()
	})
})
