import { describe, expect, it } from "vitest"
import {
	MACRO_CELL,
	type MacroCall,
	type MacroReply,
	type MacroSandboxMessage,
	macroReplyBytes
} from "../../../core/macros/bridge/protocol"
import { MACRO_HEAP_LIMITS } from "../../../core/macros/limits"
import { FakeDocxHost } from "../fixtures/fakeDocxHost"
import { FakeSheetHost } from "../fixtures/fakeSheetHost"
import { calcFixture, main, type UnoPage, unoHarness, writerFixture } from "./harness"

// The UNO subset beyond what LibreOffice's recording pins (uno.json): what it
// sends the page, the formula syntax it writes and reads, refusals, malformed replies and the budgets.

const SHEET = "ThisComponent.Sheets.getByIndex(0)"

function calls(page: { readonly log: readonly MacroCall[] }, op: MacroCall["op"]): MacroCall[] {
	return page.log.filter(call => call.op === op)
}

// A page that answers like page but lets reply rewrite a call's reply first.
function tampered(page: UnoPage, reply: (call: MacroCall, result: unknown) => unknown): UnoPage {
	return {
		answer: (message: MacroSandboxMessage) => {
			const answered = page.answer(message)

			if (message.type !== "call" || answered.reply.outcome !== "ok") {
				return answered
			}

			const result: MacroReply = { outcome: "ok", result: reply(message.call, answered.reply.result) }

			return { seq: answered.seq, bytes: macroReplyBytes(result), reply: result }
		}
	}
}

describe("ThisComponent", () => {
	it("is the document of the run's host", () => {
		const { lines, result } = unoHarness(main("Debug.Print TypeName(ThisComponent)\nx = ThisComponent.Sheets"), writerFixture()).run()

		expect(lines).toEqual(["Object"])
		expect(result.error?.number).toBe(438)
	})

	it("has neither Sheets nor Text in a presentation", () => {
		for (const member of ["Sheets", "getSheets()", "Text", "getText()"]) {
			const { result } = unoHarness(main(`x = ThisComponent.${member}`), calcFixture(), { host: "deck" }).run()

			expect(result.error?.number, member).toBe(438)
		}
	})

	it("takes no arguments and has no indexed Sheets", () => {
		expect(unoHarness(main("x = ThisComponent(0)"), calcFixture()).run().result.error?.number).toBe(438)
		expect(unoHarness(main("x = ThisComponent.Sheets(0)"), calcFixture()).run().result.error?.number).toBe(438)
	})

	it("refuses saving, printing and closing, and counts each", () => {
		const cases: [string, string][] = [
			["ThisComponent.store()", "lifecycle:SpreadsheetDocument.store"],
			['ThisComponent.storeToURL("file:///tmp/x.ods", Array())', "files:SpreadsheetDocument.storetourl"],
			['ThisComponent.storeAsURL("https://example.com/x", Array())', "files:SpreadsheetDocument.storeasurl"],
			["ThisComponent.print(Array())", "lifecycle:SpreadsheetDocument.print"],
			["ThisComponent.close(True)", "lifecycle:SpreadsheetDocument.close"],
			["ThisComponent.dispose()", "lifecycle:SpreadsheetDocument.dispose"]
		]

		for (const [statement, refusal] of cases) {
			const page = calcFixture()
			const { result } = unoHarness(main(`On Error Resume Next\n${statement}\nDebug.Print Err.Number`), page).run()

			expect(result.output.trim(), statement).toBe("1004")
			expect(
				result.refusals.map(r => `${r.kind}:${r.name}`),
				statement
			).toEqual([refusal])
			expect(page.log, statement).toEqual([])
		}
	})

	it("never reaches a JS property through a member or a sheet name", () => {
		for (const key of ["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
			// A name VBA cannot spell bare is written in brackets.
			const name = key.startsWith("_") ? `[${key}]` : key

			for (const statement of [
				`x = ThisComponent.${name}`,
				`x = ThisComponent.Sheets.${name}`,
				`x = ${SHEET}.${name}`,
				`x = ${SHEET}.getCellByPosition(0, 0).${name}`,
				`${SHEET}.getCellByPosition(0, 0).${name} = 1`
			]) {
				expect(unoHarness(main(statement), calcFixture()).run().result.error?.number, statement).toBe(438)
			}

			expect(unoHarness(main(`x = ThisComponent.Sheets.getByName("${key}")`), calcFixture()).run().result.error?.number).toBe(1)
			expect(unoHarness(main(`x = ThisComponent.Text.${name}`), writerFixture()).run().result.error?.number).toBe(438)
		}
	})

	it("refuses named arguments", () => {
		expect(unoHarness(main(`${SHEET}.getCellByPosition(0, 0).setValue(value:=1)`), calcFixture()).run().result.error?.number).toBe(446)
	})
})

describe("Sheets", () => {
	it("reads the sheet list once per run, without flushing pending writes", () => {
		const page = calcFixture()
		const { result } = unoHarness(
			main(`c = ${SHEET}.getCellByPosition(2, 2)
c.setValue(1)
o = ThisComponent.Sheets
a = o.getByName("Sheet2")
b = o.getByIndex(0)
c.setValue(2)`),
			page
		).run()

		expect(result.outcome).toBe("done")
		expect(calls(page, "sheet.list")).toHaveLength(1)
		expect(calls(page, "sheet.write")).toHaveLength(1)
		expect(page.log.at(-1)?.op).toBe("sheet.write")
		expect(page.get(2, 2)?.number).toBe(2)
	})

	it("asks the page for the sheet list once in a loop that names the sheet every time", () => {
		const page = calcFixture()
		const { result } = unoHarness(
			main(`For i = 0 To 499
ThisComponent.Sheets.getByName("Sheet1").getCellByPosition(3, i).setValue(i)
ThisComponent.Sheets.getByIndex(0).getCellRangeByName("Sheet1.E1").setValue(i)
Next`),
			page
		).run()

		expect(result.outcome).toBe("done")
		expect(calls(page, "sheet.list")).toHaveLength(1)
		expect(page.get(499, 3)?.number).toBe(499)
		expect(page.get(0, 4)?.number).toBe(499)
	})

	it("reads the list again after an Office-model module adds or renames a sheet, not after its other commands", () => {
		const page = calcFixture()
		const modules = [
			{
				name: "Basic",
				source: main(`Dim kept As Object
kept = ThisComponent.Sheets
x = kept.getByName("Sheet2")
OfficeSheets
ThisComponent.Sheets.getByName("Renamed").getCellByPosition(7, 7).setValue(1)
ThisComponent.Sheets.getByName("Renamed").getCellRangeByName("Renamed.H9").setValue(2)
kept.getByName("Sheet2").getCellByPosition(8, 8).setValue(3)
OfficeClear
x = ThisComponent.Sheets.getByName("Renamed")
Debug.Print "after"`)
			},
			{
				name: "Office",
				source: `Option VBASupport 1
Sub OfficeSheets()
Worksheets.Add
Worksheets("Sheet2").Name = "Renamed"
End Sub
Sub OfficeClear()
Worksheets("Sheet1").Range("A1").ClearContents
End Sub`
			}
		]
		const harness = unoHarness(modules, page, { office: true })
		const { lines, result } = harness.run()

		expect(result.error).toBeUndefined()
		expect(lines).toEqual(["after"])
		expect(page.get(7, 7, 1)?.number).toBe(1)
		expect(page.get(8, 7, 1)?.number).toBe(2)
		expect(page.get(8, 8, 1)?.number).toBe(3)

		// The UNO model's reads: the first, and one after the add and the rename. Every other one is the Excel model's.
		const ops = page.log.map(call => (call.op === "sheet.command" ? call.command.type : call.op))
		const changed = ops.lastIndexOf("sheet.rename")

		expect(ops[0]).toBe("sheet.list")
		expect(ops.slice(changed).filter(op => op === "sheet.list")).toHaveLength(1)
	})

	it("holds the list on the ledger once, whatever the number of Sheets objects", () => {
		const names = Array.from({ length: 200 }, (_, index) => `Sheet ${index} ${"x".repeat(200)}`)
		const used = (objects: number): number => {
			const harness = unoHarness(
				`Dim kept(99) As Object
Sub Main()
For i = 0 To ${objects - 1}
kept(i) = ThisComponent.Sheets
x = kept(i).getByIndex(0)
Next
End Sub`,
				new FakeSheetHost(names)
			)

			expect(harness.run().result.outcome).toBe("done")
			harness.vm.ledger.collect()

			return harness.vm.ledger.used
		}
		const list = names.reduce((bytes, name) => bytes + 3 * name.length, 0)
		const one = used(1)

		expect(one).toBeGreaterThan(list)
		expect(used(100) - one).toBeLessThan(list)
	})

	it("reads the sheet list again in a later run for a Sheets object kept in a module variable", () => {
		const page = calcFixture()
		const harness = unoHarness(
			`Dim oSheets As Object
Sub First()
oSheets = ThisComponent.Sheets
x = oSheets.getByIndex(0)
End Sub
Sub Second()
oSheets.getByName("Sheet1").getCellByPosition(5, 5).setValue(42)
oSheets.getByIndex(0).getCellByPosition(6, 6).setValue(7)
End Sub`,
			page
		)

		expect(harness.run("First").result.outcome).toBe("done")

		// Between the runs the user reorders and renames the sheets: id 1 is now "Sheet1" and first, id 0 is "Old".
		const [first, second] = page.sheets

		first!.name = "Old"
		second!.name = "Sheet1"
		page.sheets.reverse()

		expect(harness.run("Second").result.outcome).toBe("done")
		expect(calls(page, "sheet.list")).toHaveLength(2)
		expect(page.get(5, 5, 1)?.number).toBe(42)
		expect(page.get(6, 6, 1)?.number).toBe(7)
		expect(page.get(5, 5, 0)).toBeUndefined()
		expect(page.get(6, 6, 0)).toBeUndefined()
	})

	it("finds no sheet for a name longer than any sheet's", () => {
		const { result } = unoHarness(main('x = ThisComponent.Sheets.getByName(String(100000, "a"))'), calcFixture()).run()

		expect(result.error?.number).toBe(1)
	})

	it("ends the run on a malformed sheet list", () => {
		for (const sheets of [
			"nope",
			[{ id: -1, name: "Sheet1" }],
			[{ id: 0.5, name: "Sheet1" }],
			[{ id: 0, name: 7 }],
			[{ id: 0, name: "x".repeat(256) }],
			[null]
		]) {
			const page = tampered(calcFixture(), (call, result) => (call.op === "sheet.list" ? { ...(result as object), sheets } : result))
			const { result } = unoHarness(main('On Error Resume Next\nx = ThisComponent.Sheets.getByIndex(0)\nDebug.Print "after"'), page, {
				host: "sheet"
			}).run()

			expect(result.outcome).toBe("terminated")
			expect(result.termination).toBe("protocol")
			expect(result.output).toBe("")
		}
	})
})

describe("cells", () => {
	it("coalesces writes and reads a tile once", () => {
		const page = calcFixture()
		const { lines } = unoHarness(
			main(`s = ${SHEET}
For i = 0 To 999
s.getCellByPosition(3, i).setValue(i)
Next
t = 0
For i = 0 To 49
t = t + s.getCellByPosition(3, i).getValue()
Next
Debug.Print t`),
			page
		).run()

		expect(lines).toEqual([" 1225 "])
		expect(calls(page, "sheet.write")).toHaveLength(1)
		expect(calls(page, "sheet.read")).toHaveLength(1)
		expect(page.get(999, 3)?.number).toBe(999)
	})

	it("writes text as text and an empty string as an empty cell", () => {
		const page = calcFixture()

		unoHarness(main(`s = ${SHEET}\ns.getCellByPosition(0, 0).setString("=1+1")\ns.getCellByPosition(1, 0).String = ""`), page).run()

		expect(page.get(0, 0)).toEqual({ kind: MACRO_CELL.STRING, number: 0, text: "=1+1" })
		expect(page.get(0, 1)).toBeUndefined()
	})

	it("writes setFormula constants as LibreOffice reads them", () => {
		const page = calcFixture()

		unoHarness(
			main(`s = ${SHEET}
s.getCellByPosition(0, 0).setFormula("'12")
s.getCellByPosition(0, 1).setFormula("TRUE")
s.getCellByPosition(0, 2).setFormula("#N/A")
s.getCellByPosition(0, 3).setFormula("42")
s.getCellByPosition(0, 4).setFormula("'")`),
			page
		).run()

		expect(page.get(0, 0)).toEqual({ kind: MACRO_CELL.STRING, number: 0, text: "12" })
		expect(page.get(1, 0)).toEqual({ kind: MACRO_CELL.NUMBER, number: 1, text: "" })
		expect(page.get(2, 0)).toEqual({ kind: MACRO_CELL.STRING, number: 0, text: "#N/A" })
		expect(page.get(3, 0)).toEqual({ kind: MACRO_CELL.NUMBER, number: 42, text: "" })
		expect(page.get(4, 0)).toBeUndefined()
	})

	it("shows text the page would enter as a date without a year after an apostrophe, and copies it as text", () => {
		for (const text of ["3/15", "1/2", "1-2", "Mar 5", "2/29", "3/15 14:30"]) {
			const page = calcFixture()

			page.set(4, 4, text)

			const { lines, result } = unoHarness(
				main(`s = ${SHEET}
Debug.Print s.getCellByPosition(4, 4).getFormula()
s.getCellByPosition(5, 5).setFormula(s.getCellByPosition(4, 4).getFormula())`),
				page
			).run()

			expect(result.outcome, text).toBe("done")
			expect(lines, text).toEqual([`'${text}`])

			const [write] = page.log.filter(call => call.op === "sheet.write")

			expect([...(write?.cells.kinds ?? [])], text).toEqual([MACRO_CELL.STRING])
		}

		for (const text of ["13/45", "abc", "A-1"]) {
			const page = calcFixture()

			page.set(4, 4, text)

			expect(unoHarness(main(`Debug.Print ${SHEET}.getCellByPosition(4, 4).getFormula()`), page).run().lines).toEqual([text])
		}
	})

	it("refuses a range name that is too long without parsing it", () => {
		const { result } = unoHarness(main(`x = ${SHEET}.getCellRangeByName(String(2000, "A"))`), calcFixture()).run()

		expect(result.error?.number).toBe(1)
	})

	it("keeps a cell held in a module variable across runs", () => {
		const page = calcFixture()
		const harness = unoHarness(
			`Dim held As Object
Sub First()
held = ThisComponent.Sheets.getByName("Sheet2").getCellByPosition(1, 1)
End Sub
Sub Second()
held.setValue(9)
End Sub`,
			page
		)

		expect(harness.run("First").result.outcome).toBe("done")
		expect(harness.run("Second").result.outcome).toBe("done")
		expect(page.get(1, 1, 1)?.number).toBe(9)
	})
})

describe("formulas", () => {
	function written(formula: string): string | undefined {
		const page = calcFixture()
		const { result } = unoHarness(
			main(`${SHEET}.getCellByPosition(2, 0).setFormula(${JSON.stringify(formula).replaceAll('\\"', '""')})`),
			page
		).run()

		expect(result.outcome, formula).toBe("done")

		return page.get(0, 2)?.formula
	}

	it("writes LibreOffice's API syntax in the file's en-US syntax", () => {
		expect(written("=SUM(A1;B1)")).toBe("=SUM(A1,B1)")
		expect(written("=sum(a1;b1)")).toBe("=SUM(a1,b1)")
		expect(written("=Sheet2.A1+$Sheet2.$B$2")).toBe("=Sheet2!A1+Sheet2!$B$2")
		expect(written("='My sheet'.A1:'My sheet'.B2")).toBe("='My sheet'!A1:B2")
		expect(written("=$'It''s'.A1")).toBe("='It''s'!A1")
		expect(written("=SUM(Sheet2.A1:Sheet1.B2)")).toBe("=SUM(Sheet2:Sheet1!A1:B2)")
		expect(written('=IF(A1>0;"x;y|z";2)')).toBe('=IF(A1>0,"x;y|z",2)')
		expect(written("={1;2|3;4}")).toBe("={1,2;3,4}")
		expect(written("=NORM.DIST(1;0;1;1)+1.5")).toBe("=NORM.DIST(1,0,1,1)+1.5")
		expect(written("=A1*Sheet2.B$3/.5")).toBe("=A1*Sheet2!B$3/.5")
	})

	it("writes whole columns and rows of another sheet", () => {
		expect(written("=SUM(Sheet2.A:A)")).toBe("=SUM(Sheet2!A:A)")
		expect(written("=SUM($Sheet2.$A:$B)")).toBe("=SUM(Sheet2!$A:$B)")
		expect(written("=VLOOKUP(A1;Sheet2.A:B;2;0)")).toBe("=VLOOKUP(A1,Sheet2!A:B,2,0)")
		expect(written("=SUM(Sheet2.1:3)")).toBe("=SUM(Sheet2!1:3)")
		expect(written("=SUM('My sheet'.A:A)+SUM($'My sheet'.$1:3)")).toBe("=SUM('My sheet'!A:A)+SUM('My sheet'!$1:3)")
		expect(written("=SUM(Sheet2.A:sheet2.B)")).toBe("=SUM(Sheet2!A:B)")
		expect(written("=SUM('My sheet'.1:$'My sheet'.3)")).toBe("=SUM('My sheet'!1:3)")
	})

	it("keeps dotted names and numbers that are no column or row of a sheet", () => {
		for (const formula of [
			"=Tax.A*2",
			"=Tax.A+B1",
			"=SUM(Tax.A:3)",
			"=SUM(Tax.A:B1)",
			"=SUM(Tax.A:SUM(1))",
			"=SUM(1.5:3)",
			"=1.5*A1"
		]) {
			expect(written(formula)).toBe(formula)
		}
	})

	it("writes a range over sheets as a 3-D reference", () => {
		expect(written("=SUM(Sheet1.A1:Sheet2.A1)")).toBe("=SUM(Sheet1:Sheet2!A1)")
		expect(written("=SUM($Sheet1.$A$1:$Sheet2.B2;1)")).toBe("=SUM(Sheet1:Sheet2!$A$1:B2,1)")
		expect(written("=SUM('My sheet'.A1:Sheet2.A1)")).toBe("=SUM('My sheet:Sheet2'!A1)")
		expect(written("=SUM(Sheet2.A1:$'It''s'.A1)")).toBe("=SUM('Sheet2:It''s'!A1)")
		expect(written("=SUM(Sheet1.A:Sheet2.B)+SUM(Sheet1.2:Sheet2.2)")).toBe("=SUM(Sheet1:Sheet2!A:B)+SUM(Sheet1:Sheet2!2:2)")
		expect(written("=SUM(A1:Sheet2.B2)")).toBe("=SUM(A1:Sheet2!B2)")
		expect(written("=Sheet1.A1:Sheet2.#REF!")).toBe("=Sheet1!A1:Sheet2!#REF!")
	})

	it("refuses a call or a document behind a sheet's cell and a colon", () => {
		for (const formula of ["=Sheet1.A:DDE(1;2;3)", "=Sheet1.A1:'file:///etc/passwd'#$Sheet1.A1"]) {
			const page = calcFixture()
			const { result } = unoHarness(main(`${SHEET}.getCellByPosition(2, 0).setFormula("${formula}")`), page).run()

			expect(result.error?.number, formula).toBe(1004)
			expect(result.refusals.map(refusal => refusal.kind)).toEqual(["links"])
		}
	})

	function read(formula: string): string {
		const page = calcFixture()

		page.sheet(0).cells.set("0:2", { kind: MACRO_CELL.EMPTY, number: 0, text: "", formula })

		const { lines } = unoHarness(main(`Debug.Print ${SHEET}.getCellByPosition(2, 0).getFormula()`), page).run()

		return lines[0] ?? ""
	}

	it("reads the file's formulas in LibreOffice's API syntax", () => {
		expect(read("=SUM(A1,B1)")).toBe("=SUM(A1;B1)")
		expect(read("=Sheet2!A1+'My sheet'!$B$2")).toBe("=Sheet2.A1+'My sheet'.$B$2")
		expect(read("=SUM((A1,B1),C1)")).toBe("=SUM((A1~B1);C1)")
		expect(read('=IF(A1>0,"x,y",{1,2;3,4})')).toBe('=IF(A1>0;"x,y";{1;2|3;4})')
		expect(read("=(1+2)*3")).toBe("=(1+2)*3")
		expect(read("=SUM(Sheet2!A:A,Sheet2!1:3)")).toBe("=SUM(Sheet2.A:A;Sheet2.1:3)")
	})

	it("reads a 3-D reference as a range whose ends name their sheets", () => {
		expect(read("=SUM(Sheet1:Sheet2!A1,1)")).toBe("=SUM(Sheet1.A1:Sheet2.A1;1)")
		expect(read("=SUM(Sheet1:Sheet2!$A$1:B2)")).toBe("=SUM(Sheet1.$A$1:Sheet2.B2)")
		expect(read("=SUM('My sheet:Sheet2'!A1)")).toBe("=SUM('My sheet'.A1:Sheet2.A1)")
		expect(read("=SUM('It''s:v1.2'!A:B)")).toBe("=SUM('It''s'.A:'v1.2'.B)")
		// Names that look like a column or a cell are quoted in the file only.
		expect(read("=SUM('Jan:Dec'!A1)")).toBe("=SUM(Jan.A1:Dec.A1)")
		expect(read("=SUM('Q1:Q4'!A1:B2)")).toBe("=SUM(Q1.A1:Q4.B2)")
		expect(read("=SUM('2024:Größe_1'!A1)")).toBe("=SUM('2024'.A1:Größe_1.A1)")
		expect(read('=A1&"Sheet1:Sheet2!A1"&Sheet2!A1:B2')).toBe('=A1&"Sheet1:Sheet2!A1"&Sheet2.A1:B2')
	})

	it("reads a range from a sheet's name to a cell as two references, not as a 3-D one", () => {
		expect(read("=SUM(Data!Start:Data!A10)")).toBe("=SUM(Data.Start:Data.A10)")
		expect(read("=SUM('My sheet'!Start:Data!A10,Sheet1:Sheet2!A1)")).toBe("=SUM('My sheet'.Start:Data.A10;Sheet1.A1:Sheet2.A1)")
	})

	it("quotes a sheet's name that holds a dot, which the file writes bare", () => {
		expect(read("=SUM(Jan.2024!A1:A3,v1.2!A:A)")).toBe("=SUM('Jan.2024'.A1:A3;'v1.2'.A:A)")
		expect(read("=Jan.2024!#REF!+Tax.A")).toBe("='Jan.2024'.#REF!+Tax.A")
		expect(written("=SUM('Jan.2024'.A1:A3;'v1.2'.A:A)")).toBe("=SUM('Jan.2024'!A1:A3,'v1.2'!A:A)")
	})

	it("keeps error literals as they are written", () => {
		expect(read("=#REF!+1")).toBe("=#REF!+1")
		expect(read("=SUM(#REF!,A1)")).toBe("=SUM(#REF!;A1)")
		expect(read("=1/0+#DIV/0!")).toBe("=1/0+#DIV/0!")
		expect(read("=#NULL!")).toBe("=#NULL!")
		expect(read("=#NUM!*2")).toBe("=#NUM!*2")
		expect(read("=IF(ISNA(A1),#NAME?,#N/A)")).toBe("=IF(ISNA(A1);#NAME?;#N/A)")
		expect(read("=Sheet1!#REF!")).toBe("=Sheet1.#REF!")
		expect(read("='My sheet'!#REF!+Sheet2!A1")).toBe("='My sheet'.#REF!+Sheet2.A1")
		expect(written("=#REF!+1")).toBe("=#REF!+1")
		expect(written("=SUM(#REF!;A1)")).toBe("=SUM(#REF!,A1)")
		expect(written("=1/0+#DIV/0!")).toBe("=1/0+#DIV/0!")
		expect(written("=Sheet1.#REF!")).toBe("=Sheet1!#REF!")
		expect(written("=$Sheet1.#REF!")).toBe("=Sheet1!#REF!")
		expect(written("='My sheet'.#REF!+Sheet2.A1")).toBe("='My sheet'!#REF!+Sheet2!A1")
		expect(written("=Sheet1.A1:Sheet1.#REF!")).toBe("=Sheet1!A1:Sheet1!#REF!")
	})

	it("round-trips error literals through getFormula and setFormula", () => {
		for (const formula of ["=#REF!+1", "=SUM(#REF!,A1)", "=1/0+#DIV/0!", "=Sheet1!#REF!", "='My sheet'!#REF!"]) {
			roundTrips(formula)
		}
	})

	it("round-trips whole columns, whole rows and 3-D references", () => {
		for (const formula of [
			"=SUM(Sheet2!A:A)",
			"=SUM('My sheet'!$1:3)",
			"=SUM(Sheet1:Sheet2!A1)",
			"=SUM('It''s:Sheet2'!$A$1:B2,1)",
			"=SUM(Sheet1:Sheet2!A:B)",
			"=SUM('My sheet:v1.2'!A1)",
			"=SUM('Jan:Dec'!A1:B2)",
			"=SUM('Q1:Q4'!A1)",
			"=SUM('2024:Größe_1'!A1)"
		]) {
			roundTrips(formula)
		}

		// The file's bare form of a name with a dot comes back quoted.
		roundTrips("=SUM(Jan.2024!A1:A3,v1.2!A:A)", "=SUM('Jan.2024'!A1:A3,'v1.2'!A:A)")
	})

	function roundTrips(formula: string, copy = formula): void {
		const page = calcFixture()

		page.sheet(0).cells.set("0:2", { kind: MACRO_CELL.EMPTY, number: 0, text: "", formula })

		const { result } = unoHarness(main(`Set c = ${SHEET}.getCellByPosition(2, 0)\nc.setFormula(c.getFormula())`), page).run()

		expect(result.outcome, formula).toBe("done")
		expect(page.get(0, 2)?.formula, formula).toBe(copy)
	}

	it("refuses links, DDE and refused calls before anything is sent, and counts them", () => {
		const cases: [string, string][] = [
			['=HYPERLINK("https://example.com";"x")', "links:setFormula HYPERLINK"],
			['=indirect("A1")', "links:setFormula INDIRECT"],
			['=WEBSERVICE("https://example.com")', "links:setFormula WEBSERVICE"],
			['=FILTERXML("<a/>";"//a")', "links:setFormula FILTERXML"],
			['=DDE("soffice";"x.ods";"Sheet1.A1")', "links:setFormula DDE"],
			["='file:///etc/passwd'#$Sheet1.A1", "links:setFormula reference to another document"],
			["=A1|B1", "links:setFormula DDE"],
			["=[other.xlsx]Sheet1!A1", "links:setFormula [reference]"],
			['=CALL("kernel32";"x")', "os:setFormula CALL"]
		]

		for (const [formula, refusal] of cases) {
			const page = calcFixture()
			const source = `On Error Resume Next\n${SHEET}.getCellByPosition(2, 0).setFormula(${JSON.stringify(formula).replaceAll('\\"', '""')})\nDebug.Print Err.Number`
			const { result } = unoHarness(main(source), page).run()

			expect(result.output.trim(), formula).toBe("1004")
			expect(
				result.refusals.map(r => `${r.kind}:${r.name}`),
				formula
			).toEqual([refusal])
			expect(calls(page, "sheet.write"), formula).toEqual([])
			expect(page.get(0, 2), formula).toBeUndefined()
		}
	})

	it("surfaces the page's refusal of a formula as error 1004 at the statement", () => {
		const page = calcFixture()
		const refusing: UnoPage = {
			answer: message => {
				if (message.type === "call" && message.call.op === "sheet.write") {
					const reply: MacroReply = { outcome: "refused", reason: "This formula is not allowed" }

					return { seq: message.seq, bytes: macroReplyBytes(reply), reply }
				}

				return page.answer(message)
			}
		}
		const { lines } = unoHarness(
			main(`On Error Resume Next
c = ${SHEET}.getCellByPosition(2, 0)
c.Formula = "=NOSUCHFUNCTION(A1)"
Debug.Print Err.Number
Debug.Print "after"`),
			refusing,
			{ host: "sheet" }
		).run()

		expect(lines).toEqual([" 1004 ", "after"])
		expect(page.get(0, 2)).toBeUndefined()
	})

	it("refuses a formula longer than a cell takes", () => {
		const { result } = unoHarness(main(`${SHEET}.getCellByPosition(0, 0).setFormula("=" & String(8200, "1"))`), calcFixture()).run()

		expect(result.error?.number).toBe(1004)
	})

	it("does not support the union operator", () => {
		const { result } = unoHarness(main(`${SHEET}.getCellByPosition(0, 0).setFormula("=SUM(A1~B1)")`), calcFixture()).run()

		expect(result.error?.number).toBe(438)
		expect(result.error?.description).toContain("Not supported in Filen")
	})
})

describe("Text", () => {
	it("writes paragraph marks, line breaks and tabs as the story takes them", () => {
		const page = writerFixture()

		unoHarness(main('ThisComponent.Text.setString("a" & Chr(13) & Chr(10) & "b" & Chr(10) & "c" & Chr(9) & "d")'), page).run()

		expect(page.text).toBe("a\r\vb\vc\td\r")
	})

	it("reads the story once for its length and once per chunk", () => {
		const page = new FakeDocxHost(["x".repeat(1_100_000), "y"])
		const { lines } = unoHarness(
			main("s = ThisComponent.Text.getString()\nDebug.Print Len(s)\nDebug.Print Mid(s, 1100000, 3)"),
			page
		).run()

		expect(lines).toEqual([" 1100002 ", "x", "y"])
		expect(page.log.map(call => (call.op === "docx.read" ? `${call.from}-${call.to}` : call.op))).toEqual([
			"0-0",
			"0-1048576",
			"1048576-1100002"
		])
	})

	it("ends the run when the story changes between two reads of one getString", () => {
		const page = new FakeDocxHost(["x".repeat(1_100_000)])
		let reads = 0
		const changing = tampered(page, (call, result) =>
			call.op === "docx.read" && ++reads === 3 ? { ...(result as object), length: page.text.length + 1 } : result
		)
		const { result } = unoHarness(main("On Error Resume Next\nx = ThisComponent.Text.String\nDebug.Print 1"), changing, {
			host: "docx"
		}).run()

		expect(result.termination).toBe("protocol")
	})

	it("ends the run on a malformed read", () => {
		for (const tamper of [
			(r: object) => ({ ...r, text: 5 }),
			(r: object) => ({ ...r, length: 0 }),
			(r: object) => ({ ...r, length: 1.5 }),
			(r: object) => ({ ...r, text: "extra" }),
			() => null
		]) {
			const page = tampered(writerFixture(), (call, result) => (call.op === "docx.read" ? tamper(result as object) : result))
			const { result } = unoHarness(main("On Error Resume Next\nx = ThisComponent.Text.getString()"), page, { host: "docx" }).run()

			expect(result.termination).toBe("protocol")
		}
	})

	it("refuses a story longer than a string can be before reading it (error 7)", () => {
		const page = writerFixture()
		const huge = tampered(page, (call, result) =>
			call.op === "docx.read" ? { ...(result as object), length: MACRO_HEAP_LIMITS.stringChars + 2 } : result
		)
		const { result } = unoHarness(main("x = ThisComponent.Text.getString()"), huge, { host: "docx" }).run()

		expect(result.error?.number).toBe(7)
		expect(calls(page, "docx.read")).toHaveLength(1)
	})

	it("refuses control characters and leaves the story as it was", () => {
		const page = writerFixture()
		const { result } = unoHarness(main('ThisComponent.Text.setString("a" & Chr(11) & "b")'), page).run()

		expect(result.error?.number).toBe(438)
		expect(page.text).toBe("Hello world\rSecond paragraph\r")
		expect(page.log).toEqual([])
	})

	it("surfaces the page's refusal (protection) as error 1004", () => {
		const page = writerFixture()

		page.protectedSpans.push([0, 5])

		const { result } = unoHarness(main('ThisComponent.Text.String = "x"'), page).run()

		expect(result.error?.number).toBe(1004)
		expect(page.text).toBe("Hello world\rSecond paragraph\r")
	})
})

describe("StarBasic functions of the UNO group", () => {
	it("gives MsgBox to StarBasic modules through the bridge", () => {
		const page = new FakeSheetHost()
		const { lines } = unoHarness(main('Debug.Print MsgBox("Hi", MB_YESNO)'), page).run()

		expect(lines).toEqual([" 1 "])
		expect(page.dialogs).toEqual([{ op: "dialog.msgbox", prompt: "Hi", buttons: 4 }])
	})

	it("has LibreOffice's RGB in StarBasic and VBA's under Option VBASupport 1", () => {
		const modules = [
			{ name: "Basic", source: main("Debug.Print RGB(1, 2, 3)\nVbaRgb") },
			{ name: "Vba", source: "Option VBASupport 1\nSub VbaRgb()\nDebug.Print RGB(1, 2, 3)\nEnd Sub" }
		]

		for (const office of [false, true]) {
			expect(unoHarness(modules, calcFixture(), { office }).run().lines).toEqual([" 66051 ", " 197121 "])
		}
	})
})
