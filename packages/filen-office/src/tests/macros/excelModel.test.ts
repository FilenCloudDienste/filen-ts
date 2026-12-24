import { describe, expect, it } from "vitest"
import { MACRO_CELL } from "../../core/macros/bridge/protocol"
import { bgrToRgb, columnWidthPixels, emuToPoints, pointsToEmu, rgbToBgr, rowHeightPixels } from "../../core/macros/model/common"
import { EXCEL_PALETTE, MACRO_EXCEL_INTRINSICS } from "../../core/macros/model/constants"
import { MAX_COL_WIDTH, MAX_ROW_HEIGHT, MIN_SIZE } from "../../core/sheet/sizes/sizes"
import { excelHarness, FakeSheetHost } from "./fixtures/fakeSheetHost"

// The Excel object model against an in-memory page that answers the bridge protocol.

const main = (body: string): string => `Sub Main()\n${body}\nEnd Sub`

function printed(body: string, page = new FakeSheetHost(), init = {}): { lines: string[]; page: FakeSheetHost } {
	const h = excelHarness(main(body), page)
	const { result, lines } = h.run(init)

	if (result.outcome !== "done") {
		throw new Error(`${result.outcome}: ${result.error?.number} ${result.error?.description} ${result.terminationMessage ?? ""}`)
	}

	return { lines, page }
}

function lines(body: string, page?: FakeSheetHost, init = {}): string[] {
	return printed(body, page, init).lines
}

// Err.Number after statement under On Error Resume Next, and the run's refusals.
function errorOf(statement: string, page = new FakeSheetHost()): { number: number; refusals: string[] } {
	const h = excelHarness(main(`On Error Resume Next\n${statement}\nDebug.Print Err.Number`), page)
	const { result, lines: out } = h.run()

	if (result.outcome !== "done") {
		throw new Error(`${result.outcome}: ${result.terminationMessage ?? ""}`)
	}

	return { number: Number(out[0]), refusals: result.refusals.map(r => `${r.kind}:${r.name}`) }
}

describe("excel model: Range arithmetic and addresses", () => {
	it("parses addresses and answers Address, Row, Column and Count", () => {
		expect(
			lines(
				[
					'Debug.Print Range("b2").Address',
					'Debug.Print Range("A1:C3").Address',
					'Debug.Print Range("$B$2:A1").Address(False, False)',
					'Debug.Print Range("A:C").Address',
					'Debug.Print Range("3:5").Address',
					'Debug.Print Range("A1:B2,D4").Address',
					'Debug.Print Range("A1:C3").Row; Range("A1:C3").Column; Range("B2:D5").Count',
					'Debug.Print Range("A1", "C4").Address',
					'Debug.Print Range(Range("B2"), Range("A5")).Address',
					'Debug.Print Range("C3").Address(ReferenceStyle:=xlR1C1)',
					'Debug.Print Range("C3:D4").Address(False, False, xlR1C1, , Range("A1"))'
				].join("\n")
			)
		).toEqual([
			"$B$2",
			"$A$1:$C$3",
			"A1:B2",
			"$A:$C",
			"$3:$5",
			"$A$1:$B$2,$D$4",
			" 1  1  12 ",
			"$A$1:$C$4",
			"$A$2:$B$5",
			"R3C3",
			"R[2]C[2]:R[3]C[3]"
		])
	})

	it("refuses addresses that are not references", () => {
		for (const address of ['"MyName"', '"A0"', '"XFE1"', '"A1 B2"', '"[Book]Sheet1!A1"', '"Sheet1:Sheet2!A1"', 'String(300, "A")']) {
			expect(errorOf(`Set r = Range(${address})`).number).toBe(1004)
		}
	})

	it("does Offset, Resize, Cells, Item, Rows, Columns, EntireRow and EntireColumn", () => {
		expect(
			lines(
				[
					'Set r = Range("B2:D4")',
					"Debug.Print r.Offset(1, 2).Address",
					"Debug.Print r.Resize(2).Address; r.Resize(, 1).Address",
					"Debug.Print r.Cells(2, 3).Address; r.Cells(5).Address; r(1, 1).Address",
					'Debug.Print r.Cells(1, "B").Address',
					"Debug.Print r.Rows(2).Address; r.Columns(3).Address",
					"Debug.Print r.Rows.Count; r.Columns.Count; r.Cells.Count",
					"Debug.Print r.EntireRow.Address; r.EntireColumn.Address",
					'Debug.Print Cells(3, 2).Address; Cells(2, "C").Address',
					'Debug.Print Rows(4).Address; Columns("B").Address; Columns(3).Address; Rows("2:3").Address; Columns("B:D").Address'
				].join("\n")
			)
		).toEqual([
			"$D$3:$F$5",
			"$B$2:$D$3$B$2:$B$4",
			"$D$3$C$3$B$2",
			"$C$2",
			"$B$3:$D$3$D$2:$D$4",
			" 3  3  9 ",
			"$2:$4$B:$D",
			"$B$3$C$2",
			"$4:$4$B:$B$C:$C$2:$3$B:$D"
		])
	})

	it("raises 1004 for a range pushed off the sheet and overflows Count of the whole sheet", () => {
		expect(errorOf('Set r = Range("A1").Offset(-1, 0)').number).toBe(1004)
		expect(errorOf('Set r = Range("XFD1").Offset(0, 1)').number).toBe(1004)
		expect(errorOf('Set r = Range("A1").Resize(0)').number).toBe(1004)
		expect(errorOf("x = Cells.Count").number).toBe(6)
		expect(lines("Debug.Print Cells.CountLarge")).toEqual([" 17179869184 "])
	})

	it("does Union, Intersect and Areas", () => {
		expect(
			lines(
				[
					'Set u = Union(Range("A1:B2"), Range("D4"))',
					"Debug.Print u.Address; u.Areas.Count; u.Count; u.Areas(2).Address",
					'Set i = Intersect(Range("A1:C3"), Range("B2:D4"))',
					"Debug.Print i.Address",
					'Debug.Print Intersect(Range("A1"), Range("C3")) Is Nothing',
					"For Each a In u.Areas: Debug.Print a.Address: Next"
				].join("\n")
			)
		).toEqual(["$A$1:$B$2,$D$4 2  5 $D$4", "$B$2:$C$3", "True", "$A$1:$B$2", "$D$4"])
	})

	it("walks cells row by row, rows and columns with For Each", () => {
		expect(lines('For Each c In Range("A1:B2"): Debug.Print c.Address: Next')).toEqual(["$A$1", "$B$1", "$A$2", "$B$2"])
		expect(lines('For Each c In Range("A1:B2").Rows: Debug.Print c.Address: Next')).toEqual(["$A$1:$B$1", "$A$2:$B$2"])
		expect(lines('For Each c In Range("A1:B2").Columns: Debug.Print c.Address: Next')).toEqual(["$A$1:$A$2", "$B$1:$B$2"])
	})

	it("keeps Union on one sheet", () => {
		expect(errorOf('Set u = Union(Range("A1"), Worksheets(2).Range("A1"))').number).toBe(1004)
	})
})

describe("excel model: values", () => {
	it("reads Value, Value2, Text and Formula of one cell and of a block", () => {
		const page = new FakeSheetHost()

		page.set(0, 0, 42)
		page.set(0, 1, "text")
		page.set(1, 0, true)
		page.sheet().cells.set("1:1", { kind: MACRO_CELL.DATE, number: 43_831, text: "" })
		page.sheet().cells.set("2:0", { kind: MACRO_CELL.ERROR, number: 2007, text: "" })

		expect(
			lines(
				[
					'Debug.Print Range("A1").Value; Range("B1"); Range("A2").Value',
					'Debug.Print TypeName(Range("B2").Value); TypeName(Range("B2").Value2); Range("B2").Value2',
					'Debug.Print IsError(Range("A3").Value); CStr(Range("A3").Value)',
					'v = Range("A1:B2").Value',
					"Debug.Print LBound(v, 1); UBound(v, 1); LBound(v, 2); UBound(v, 2); v(1, 1); v(1, 2); v(2, 1)",
					'Debug.Print IsEmpty(Range("C9").Value)',
					'Debug.Print Range("A1").Text; Range("A1").Formula'
				].join("\n"),
				page
			)
		).toEqual([" 42 textTrue", "DateDouble 43831 ", "TrueError 2007", " 1  2  1  2  42 textTrue", "True", "4242"])
	})

	it("writes scalars, arrays and fills; strings are entries; coalesced into one write", () => {
		const page = new FakeSheetHost()

		lines(
			[
				'Range("A1").Value = 5',
				'Range("A2") = "7"',
				'Range("A3").Value = "hello"',
				'Range("A4").Value = True',
				'Range("A5").Value = DateSerial(2020, 1, 1)',
				'Range("A6").Value = CVErr(xlErrNA)',
				'Range("C1:D2").Value = 9',
				"Dim a(1 To 2, 1 To 3)\na(1, 1) = 1: a(1, 2) = 2: a(1, 3) = 3: a(2, 1) = 4: a(2, 2) = 5: a(2, 3) = 6",
				'Range("F1:G3").Value = a',
				'Range("I1:K2").Value = Array("x", "y", "z")',
				"Cells(1, 1).ClearContents"
			].join("\n"),
			page
		)

		expect(page.get(0, 0)).toBeUndefined()
		expect(page.get(1, 0)).toEqual({ kind: MACRO_CELL.NUMBER, number: 7, text: "" })
		expect(page.get(2, 0)?.text).toBe("hello")
		expect(page.get(3, 0)?.kind).toBe(MACRO_CELL.BOOLEAN)
		expect(page.get(4, 0)).toEqual({ kind: MACRO_CELL.DATE, number: 43_831, text: "" })
		expect(page.get(5, 0)).toEqual({ kind: MACRO_CELL.ERROR, number: 2042, text: "" })
		expect(page.get(1, 3)?.number).toBe(9)
		expect([page.get(0, 5)?.number, page.get(0, 6)?.number, page.get(1, 5)?.number, page.get(1, 6)?.number]).toEqual([1, 2, 4, 5])
		// Past the array's end: #N/A.
		expect(page.get(2, 5)).toEqual({ kind: MACRO_CELL.ERROR, number: 2042, text: "" })
		// A 1-D array fills every row.
		expect([page.get(1, 8)?.text, page.get(1, 10)?.text]).toEqual(["x", "z"])
		expect(page.log.filter(call => call.op === "sheet.write")).toHaveLength(1)
	})

	it("moves a formula's relative references when it fills many cells", () => {
		const page = new FakeSheetHost()

		lines('Range("B1:B3").Formula = "=A1*2+$C$1"\nRange("D1").Formula = "=A1"', page)

		expect([page.get(0, 1)?.formula, page.get(1, 1)?.formula, page.get(2, 1)?.formula, page.get(0, 3)?.formula]).toEqual([
			"=A1*2+$C$1",
			"=A2*2+$C$1",
			"=A3*2+$C$1",
			"=A1"
		])
	})

	it("raises the page's refusal of a formula as 1004 at the statement", () => {
		const page = new FakeSheetHost()
		const { number } = errorOf('Range("A1").Formula = "=HYPERLINK(""https://x"")"', page)

		expect(number).toBe(1004)
		expect(page.get(0, 0)).toBeUndefined()
	})

	it("ends the run when a write names more cells than a run may write", () => {
		const h = excelHarness(main("On Error Resume Next\nCells.Value = 1\nDebug.Print 1"))
		const { result } = h.run()

		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("hostBudget")
	})
})

describe("excel model: End, CurrentRegion, Find and UsedRange", () => {
	function table(): FakeSheetHost {
		const page = new FakeSheetHost()

		for (let row = 0; row < 5; row++) {
			for (let col = 0; col < 3; col++) {
				page.set(row, col, row * 10 + col)
			}
		}

		page.set(9, 0, "far")

		return page
	}

	it("lands where Ctrl+arrow lands", () => {
		expect(
			lines(
				[
					'Debug.Print Range("A1").End(xlDown).Address',
					'Debug.Print Range("A5").End(xlDown).Address',
					'Debug.Print Range("A1").End(xlToRight).Address',
					'Debug.Print Range("C5").End(xlUp).Address',
					"Debug.Print Cells(Rows.Count, 1).End(xlUp).Row",
					'Debug.Print Range("A1").End(xlUp).Address'
				].join("\n"),
				table()
			)
		).toEqual(["$A$5", "$A$10", "$C$1", "$C$1", " 10 ", "$A$1"])
	})

	it("finds the data region and the used range", () => {
		expect(lines('Debug.Print Range("B2").CurrentRegion.Address\nDebug.Print ActiveSheet.UsedRange.Address', table())).toEqual([
			"$A$1:$C$5",
			"$A$1:$C$5"
		])
	})

	it("raises 1004 for an invalid End direction", () => {
		expect(errorOf('Set r = Range("A1").End(3)').number).toBe(1004)
	})

	it("finds, finds next and answers Nothing", () => {
		const page = table()

		page.set(3, 1, "needle")
		page.set(7, 2, "Needle two")

		expect(
			lines(
				[
					'Set f = Cells.Find("needle")',
					"Debug.Print f.Address",
					"Set g = Cells.FindNext(f)",
					"Debug.Print g.Address",
					'Debug.Print Cells.Find("needle", LookAt:=xlWhole, MatchCase:=True).Address',
					'Debug.Print Range("A1:C5").Find("Needle two") Is Nothing'
				].join("\n"),
				page
			)
		).toEqual(["$B$4", "$C$8", "$B$4", "True"])
		expect(page.queries.find(query => query.type === "find")).toMatchObject({ limit: 1, start: "after", from: { row: 0, col: 0 } })
	})
})

describe("excel model: formats, BGR colours and units", () => {
	it("writes colours as RGB and reads them back as BGR", () => {
		const page = new FakeSheetHost()
		const out = lines(
			[
				'Range("A1").Font.Color = vbRed',
				'Range("A2").Interior.Color = RGB(0, 128, 255)',
				'Range("A3").Font.ColorIndex = 5',
				'Debug.Print Range("A1").Font.Color = vbRed; Hex(Range("A2").Interior.Color); Range("A3").Font.ColorIndex',
				'Debug.Print Range("A9").Interior.ColorIndex = xlNone; Range("A9").Interior.Color',
				'Range("A2").Interior.ColorIndex = xlNone'
			].join("\n"),
			page
		)

		expect(out).toEqual(["TrueFF8000 5 ", "True 16777215 "])
		expect(page.commands.filter(c => c.type === "format.apply").map(c => (c.type === "format.apply" ? c.patch : undefined))).toEqual([
			{ color: 0xff0000 },
			{ fill: 0x0080ff },
			{ color: 0x0000ff },
			{ fill: null }
		])
	})

	it("writes and reads fonts, alignment, wrap and number formats, Null when mixed", () => {
		const page = new FakeSheetHost()
		const out = lines(
			[
				'With Range("A1:B1").Font: .Bold = True: .Italic = 1: .Size = 14: .Name = "Arial": .Underline = xlUnderlineStyleDouble: End With',
				'Range("A1").HorizontalAlignment = xlCenter',
				'Range("A1").VerticalAlignment = xlTop',
				'Range("A1").WrapText = True',
				'Range("A1").NumberFormat = "0.00"',
				'Debug.Print Range("A1:B1").Font.Bold; Range("A1").Font.Size; Range("A1").Font.Name; Range("A1").Font.Underline',
				'Debug.Print Range("A1").HorizontalAlignment = xlCenter; Range("A1").VerticalAlignment = xlTop; Range("A1").WrapText; Range("A1").NumberFormat',
				'Debug.Print IsNull(Range("A1:C1").Font.Bold); Range("C1").HorizontalAlignment = xlGeneral'
			].join("\n"),
			page
		)

		expect(out).toEqual(["True 14 Arial-4119 ", "TrueTrueTrue0.00", "TrueTrue"])
		expect(page.style(0, 1)).toMatchObject({ bold: true, italic: true, size: 14, font: "Arial", underline: "double" })
	})

	it("refuses invalid colours and format values with 1004", () => {
		expect(errorOf('Range("A1").Font.Color = -1').number).toBe(1004)
		expect(errorOf('Range("A1").Interior.Color = &H1000000').number).toBe(1004)
		expect(errorOf('Range("A1").Font.ColorIndex = 57').number).toBe(1004)
		expect(errorOf('Range("A1").HorizontalAlignment = 99').number).toBe(1004)
		expect(errorOf('Range("A1").Font.Size = 410').number).toBe(1004)
		expect(errorOf('Range("A1").NumberFormat = String(256, "0")').number).toBe(1004)
	})

	it("converts BGR, palettes and units", () => {
		expect(bgrToRgb(0x0000ff)).toBe(0xff0000)
		expect(bgrToRgb(0x123456)).toBe(0x563412)
		expect(rgbToBgr(bgrToRgb(0xabcdef))).toBe(0xabcdef)
		expect(EXCEL_PALETTE).toHaveLength(56)
		expect(rowHeightPixels(15)).toBe(20)
		expect(columnWidthPixels(8.43)).toBe(64)
		expect(pointsToEmu(1)).toBe(12_700)
		expect(emuToPoints(914_400)).toBe(72)
		expect(MACRO_EXCEL_INTRINSICS.get("vbred")).toEqual({ type: "number", value: 255, numberType: "long" })
		expect(MACRO_EXCEL_INTRINSICS.get("xlup")).toEqual({ type: "number", value: -4162, numberType: "long" })
		expect(MACRO_EXCEL_INTRINSICS.get("vbcrlf")).toEqual({ type: "string", value: "\r\n" })
	})

	it("sends RowHeight and ColumnWidth as pixels", () => {
		const page = new FakeSheetHost()

		lines('Rows("2:3").RowHeight = 15\nColumns("B").ColumnWidth = 8.43', page)

		const resizes = page.commands.filter(c => c.type === "axis.resize")

		expect(resizes.map(c => (c.type === "axis.resize" ? [c.axis, [...c.indices], [...c.sizes]] : undefined))).toEqual([
			["rows", [1, 2], [20, 20]],
			["cols", [1], [64]]
		])
		expect(errorOf("Rows(1).RowHeight = 410").number).toBe(1004)
		expect(errorOf("Columns(1).ColumnWidth = 0").number).toBe(438)
		expect(errorOf("Rows.RowHeight = 12").number).toBe(1004)
	})

	it("keeps RowHeight and ColumnWidth within the sizes a sheet has, at both ends", () => {
		const page = new FakeSheetHost()

		lines(
			["Columns(1).ColumnWidth = 255", "Columns(1).ColumnWidth = 0.1", "Rows(1).RowHeight = 409", "Rows(1).RowHeight = 0.25"].join(
				"\n"
			),
			page
		)

		expect(page.commands.map(c => (c.type === "axis.resize" ? [c.axis, [...c.sizes]] : undefined))).toEqual([
			["cols", [MAX_COL_WIDTH]],
			["cols", [MIN_SIZE]],
			["rows", [MAX_ROW_HEIGHT]],
			["rows", [MIN_SIZE]]
		])
	})
})

describe("excel model: sheets", () => {
	it("reads the sheet list once and names, counts and indexes sheets", () => {
		const page = new FakeSheetHost(["Data", "Summary"])
		const out = lines(
			[
				'Debug.Print ActiveSheet.Name; Worksheets.Count; Worksheets(2).Name; Sheets("summary").Index',
				'Debug.Print ActiveSheet Is Worksheets("Data")',
				"For Each ws In Worksheets: Debug.Print ws.Name: Next",
				'Worksheets("Summary").Range("B2").Value = 3'
			].join("\n"),
			page
		)

		expect(out).toEqual(["Data 2 Summary 2 ", "True", "Data", "Summary"])
		expect(page.log.filter(call => call.op === "sheet.list")).toHaveLength(1)
		expect(page.get(1, 1, 1)?.number).toBe(3)
	})

	it("adds and renames sheets without reading the list again", () => {
		const page = new FakeSheetHost(["Data", "Summary"])
		const out = lines(
			[
				"Set ws = Worksheets.Add(After:=ActiveSheet)",
				'ws.Name = "Report"',
				"Debug.Print ws.Index; ActiveSheet.Name; Worksheets.Count; Worksheets(2).Name",
				'Sheets.Add Before:=Worksheets("Data")',
				"Debug.Print ActiveSheet.Index"
			].join("\n"),
			page
		)

		expect(out).toEqual([" 2 Report 3 Report", " 1 "])
		expect(page.sheets.map(sheet => sheet.name)).toEqual(["Sheet101", "Data", "Report", "Summary"])
		expect(page.log.filter(call => call.op === "sheet.list")).toHaveLength(1)
	})

	it("raises 9 for a sheet that does not exist and 1004 for a refused rename", () => {
		expect(errorOf('Set ws = Worksheets("Nope")').number).toBe(9)
		expect(errorOf("Set ws = Worksheets(5)").number).toBe(9)
		expect(errorOf('ActiveSheet.Name = String(40, "x")').number).toBe(1004)
	})

	it("resolves sheet-qualified addresses and Evaluate references", () => {
		const page = new FakeSheetHost(["Data", "My Sheet"])

		page.set(0, 0, 11, 1)

		expect(
			lines(
				["Debug.Print Range(\"'My Sheet'!A1\").Value", "Debug.Print Evaluate(\"'my sheet'!A1\").Value; [A1].Address"].join("\n"),
				page
			)
		).toEqual([" 11 ", " 11 $A$1"])
		expect(errorOf("Set r = Worksheets(1).Range(\"'My Sheet'!A1\")", new FakeSheetHost(["Data", "My Sheet"])).number).toBe(1004)
	})

	it("selects only on the active sheet and follows ActiveCell and Selection", () => {
		const page = new FakeSheetHost()
		const out = lines(
			[
				'Range("B2:C3").Select',
				"Debug.Print Selection.Address; ActiveCell.Address",
				"Worksheets(2).Activate",
				"Debug.Print ActiveSheet.Name",
				"On Error Resume Next",
				'Worksheets(1).Range("A1").Select',
				"Debug.Print Err.Number"
			].join("\n"),
			page
		)

		expect(out).toEqual(["$B$2:$C$3$B$2", "Sheet2", " 1004 "])
		expect(page.selections[0]).toEqual({ sheet: 0, ranges: [{ startRow: 1, startCol: 1, endRow: 2, endCol: 2 }] })
	})
})

describe("excel model: commands", () => {
	it("inserts and deletes whole rows and columns, refusing part of one", () => {
		const page = new FakeSheetHost()

		lines('Rows("2:3").Insert\nRange("A5").EntireRow.Delete\nColumns("B").Delete\nUnion(Rows(9), Rows(8)).Delete', page)

		expect(
			page.commands.map(c => (c.type === "axis.insert" || c.type === "axis.delete" ? [c.type, c.axis, c.spans] : undefined))
		).toEqual([
			["axis.insert", "rows", [{ at: 1, count: 2 }]],
			["axis.delete", "rows", [{ at: 4, count: 1 }]],
			["axis.delete", "cols", [{ at: 1, count: 1 }]],
			["axis.delete", "rows", [{ at: 7, count: 2 }]]
		])
		expect(errorOf('Range("A1:B2").Insert').number).toBe(438)
	})

	it("clears, copies, pastes and sorts", () => {
		const page = new FakeSheetHost()

		page.set(0, 0, 3)
		page.set(1, 0, 1)
		page.set(2, 0, 2)
		lines(
			[
				'Range("A1:A3").Copy',
				'Range("C1").PasteSpecial xlPasteValues',
				'Range("A1:A3").Sort Key1:=Range("A1"), Order1:=xlDescending',
				'Range("E1:F2").ClearFormats',
				"Application.CutCopyMode = False"
			].join("\n"),
			page
		)

		expect([page.get(0, 2)?.number, page.get(1, 2)?.number, page.get(2, 2)?.number]).toEqual([3, 1, 2])
		expect([page.get(0, 0)?.number, page.get(1, 0)?.number, page.get(2, 0)?.number]).toEqual([3, 2, 1])
		expect(page.commands.find(c => c.type === "clipboard.paste")).toMatchObject({ clip: 7, values: true, at: { row: 0, col: 2 } })
		expect(page.commands.find(c => c.type === "sort.apply")).toMatchObject({ keys: [{ index: 0, descending: true }], header: false })
		expect(page.commands.find(c => c.type === "cells.clear")).toMatchObject({ what: "formats" })
		expect(errorOf('Range("A1").PasteSpecial').number).toBe(1004)
	})

	it("copies to a Destination in one statement without changing the clip PasteSpecial uses", () => {
		const page = new FakeSheetHost()

		page.set(0, 0, 4)
		page.set(1, 0, 5)

		expect(
			lines('Range("A1:A2").Copy Destination:=Worksheets(2).Range("C3")\nDebug.Print Application.CutCopyMode = False', page)
		).toEqual(["True"])
		expect([page.get(2, 2, 1)?.number, page.get(3, 2, 1)?.number]).toEqual([4, 5])
		expect(page.commands.find(c => c.type === "clipboard.paste")).toMatchObject({ sheet: 1, at: { row: 2, col: 2 } })
		expect(errorOf('Range("A1").Copy Range("B1:C1,E1")').number).toBe(1004)
		expect(errorOf('Range("A1").Copy 5').number).toBe(13)
		expect(errorOf('Range("A1").Copy\nRange("A1").Copy Range("B1")\nRange("D1").PasteSpecial').number).toBe(0)
	})
})

describe("excel model: WorksheetFunction and Evaluate", () => {
	it("builds the formula from references and literals and returns its value", () => {
		const page = new FakeSheetHost()
		const formulas: string[] = []

		page.preview = formula => {
			formulas.push(formula)

			return formula.startsWith("=VLOOKUP")
				? { value: "#N/A", error: true, rows: 1, cols: 1 }
				: { value: 6, error: false, rows: 1, cols: 1 }
		}

		const out = lines(
			[
				'Debug.Print WorksheetFunction.Sum(Range("A1:A3"), 1.5, "x""y", True, Array(1, 2))',
				'Debug.Print Application.WorksheetFunction.Percentile_Inc(Range("A1:B2,D4"), 0.5) = 6',
				'Debug.Print CStr(Evaluate("VLOOKUP(1,A1:B2,2,FALSE)"))'
			].join("\n"),
			page
		)

		expect(out).toEqual([" 6 ", "True", "Error 2042"])
		expect(formulas[2]).toBe("=VLOOKUP(1,A1:B2,2,FALSE)")
		expect(formulas[0]).toBe('=SUM($A$1:$A$3,1.5,"x""y",TRUE,{1,2})')
		expect(formulas[1]).toBe("=PERCENTILE.INC(($A$1:$B$2,$D$4),0.5)")
	})

	it("raises 1004 when the function fails or is refused, and Evaluate answers CVErr", () => {
		const page = new FakeSheetHost()

		page.preview = formula =>
			formula.includes("WEBSERVICE") ? { refused: "formula" } : { value: "#DIV/0!", error: true, rows: 1, cols: 1 }

		expect(errorOf("x = WorksheetFunction.Average(1)", page)).toEqual({ number: 1004, refusals: [] })
		expect(errorOf("x = WorksheetFunction.NoSuchFunction(1)", page).number).toBe(438)
		expect(lines('Debug.Print CStr(Evaluate("1/0")); IsError(Evaluate(String(300, "1")))', page)).toEqual(["Error 2007True"])
	})

	it("refuses and counts formulas writtenFormulaProblem refuses, before they reach the page", () => {
		const page = new FakeSheetHost()
		const cases: readonly (readonly [statement: string, refusal: string])[] = [
			['x = WorksheetFunction.Hyperlink("http://x")', "links:WorksheetFunction HYPERLINK"],
			['x = WorksheetFunction.WebService("https://x")', "links:WorksheetFunction WEBSERVICE"],
			['x = WorksheetFunction.FilterXML("<a/>", "//a")', "links:WorksheetFunction FILTERXML"],
			['x = Evaluate("WEBSERVICE(""https://x"")")', "links:Evaluate WEBSERVICE"],
			['x = Evaluate("=INDIRECT(""A1"")")', "links:Evaluate INDIRECT"],
			['x = [HYPERLINK("http://x")]', "links:Evaluate HYPERLINK"],
			['x = Evaluate("SUM([Book.xlsx]Sheet1!A1)")', "links:Evaluate [reference]"],
			["x = Evaluate(\"SUM('[Book.xlsx]Call (2)'!A1)\")", "links:Evaluate [reference]"],
			['x = Application.Evaluate("CALL(""kernel32"",""x"")")', "os:Evaluate CALL"]
		]

		for (const [statement, refusal] of cases) {
			expect(errorOf(statement, page)).toEqual({ number: 1004, refusals: [refusal] })
		}

		expect(page.queries.filter(q => q.type === "formulaPreview")).toEqual([])
		// A function's name inside a string is not a call.
		expect(errorOf('x = Evaluate("LEN(""HYPERLINK("")")', page)).toEqual({ number: 0, refusals: [] })
		// Nor is a quoted sheet name's text (Excel allows "(", ")", spaces and "|" in one; a copy is named "Call (2)").
		for (const formula of ["SUM('Call (2)'!A1:A3)", "SUM('a|b'!A1:A3)", "SUM('Indirect (old)'!A1)", "SUM('It''s (1)'!A1)"]) {
			expect(errorOf(`x = Evaluate("${formula}")`, page)).toEqual({ number: 0, refusals: [] })
		}

		expect(errorOf('x = Evaluate("SUM(\'Call (2)\'!A1) + CALL(""k"",""x"")")', page)).toEqual({
			number: 1004,
			refusals: ["os:Evaluate CALL"]
		})
	})

	it("counts the page's refusal of a formula too", () => {
		const page = new FakeSheetHost()

		page.preview = () => ({ refused: "formula" })

		expect(errorOf('x = Evaluate("NEWFUNCTION(1)")', page)).toEqual({ number: 1004, refusals: ["links:Evaluate"] })
		expect(errorOf('x = WorksheetFunction.Sum(Range("A1"))', page)).toEqual({ number: 1004, refusals: ["links:WorksheetFunction"] })

		page.preview = () => ({ refused: "busy" })

		expect(errorOf('x = Evaluate("SUM(1)")', page)).toEqual({ number: 1004, refusals: [] })
	})

	it("leaves whole-column references to the page's cost check, for Evaluate and WorksheetFunction alike", () => {
		const page = new FakeSheetHost()
		const formulas: string[] = []

		page.preview = formula => {
			formulas.push(formula)

			return { value: 3, error: false, rows: 1, cols: 1 }
		}

		expect(
			lines(
				[
					'Debug.Print WorksheetFunction.CountA(Range("A:A")); WorksheetFunction.Sum(Columns(1)); WorksheetFunction.Match(1, Range("A:B"), 0)',
					'For i = 1 To 30: x = Evaluate("SUM(A:XFD)"): x = WorksheetFunction.Sum(Cells): Next',
					"Debug.Print x"
				].join("\n"),
				page
			)
		).toEqual([" 3  3  3 ", " 3 "])
		expect(formulas.slice(0, 3)).toEqual(["=COUNTA($A:$A)", "=SUM($A:$A)", "=MATCH(1,$A:$B,0)"])
		expect(formulas).toHaveLength(63)
	})

	it("ends the run on a formula past the preview caps", () => {
		const h = excelHarness(main('On Error Resume Next\nx = WorksheetFunction.Len(String(9000, "a"))\nDebug.Print 1'))
		const { result } = h.run()

		expect(result.termination).toBe("hostBudget")
	})

	it("refuses ranges of more than one sheet", () => {
		expect(errorOf('x = WorksheetFunction.Sum(Range("A1"), Worksheets(2).Range("A1"))').number).toBe(438)
	})
})

describe("excel model: Application, Caller, dialogs and status", () => {
	it("answers Caller with the clicked shape's name, or CVErr(xlErrRef)", () => {
		expect(lines("Debug.Print Application.Caller", undefined, { caller: "Button 1" })).toEqual(["Button 1"])
		expect(lines("Debug.Print IsError(Application.Caller); CStr(Application.Caller)")).toEqual(["TrueError 2023"])
	})

	it("hides identity and keeps the no-op switches", () => {
		expect(
			lines(
				[
					'Debug.Print "[" & Application.UserName & "][" & Application.OrganizationName & "][" & Application.Path & "][" & ThisWorkbook.Path & "][" & ThisWorkbook.FullName & "]"',
					"Debug.Print Application.Version; Application.OperatingSystem",
					"Application.ScreenUpdating = False: Application.DisplayAlerts = False",
					"Debug.Print Application.ScreenUpdating; Application.DisplayAlerts; Application.EnableEvents"
				].join("\n")
			)
		).toEqual(["[][][][][]", "16.0Windows (64-bit) NT 10.00", "FalseFalseTrue"])
	})

	it("writes Application.UserName to a cell as an empty string", () => {
		const page = new FakeSheetHost()

		lines('Range("A1").Value = Application.UserName', page)

		expect(page.get(0, 0)).toBeUndefined()
		expect(page.log.find(call => call.op === "sheet.write")).toBeDefined()
	})

	it("shows MsgBox and InputBox through the bridge", () => {
		const page = new FakeSheetHost()

		page.answers.push(6, "typed", undefined, "12.5", undefined, "true")

		const out = lines(
			[
				'Debug.Print MsgBox("Continue?", vbYesNo + vbQuestion, "Title") = vbYes',
				'Debug.Print InputBox("Name?", "T", "def")',
				'Debug.Print "[" & InputBox("Again?") & "]"',
				'Debug.Print Application.InputBox("Number", , , , , , , 1) + 1',
				'Debug.Print Application.InputBox("Cancel me") = False',
				'Debug.Print Application.InputBox("Flag", , , , , , , 4)'
			].join("\n"),
			page
		)

		expect(out).toEqual(["True", "typed", "[]", " 13.5 ", "True", "True"])
		expect(page.dialogs[0]).toEqual({ op: "dialog.msgbox", prompt: "Continue?", buttons: 36, title: "Title" })
		expect(page.dialogs[1]).toEqual({ op: "dialog.inputbox", prompt: "Name?", title: "T", default: "def" })
		expect(errorOf('x = MsgBox("x", 7)').number).toBe(5)
		expect(errorOf('x = Application.InputBox("x", , , , , , , 16)').number).toBe(438)
	})

	it("sends StatusBar sanitized with the next call and the run's end, and reads it back", () => {
		const page = new FakeSheetHost()

		expect(
			lines(
				[
					'Application.StatusBar = "Working‮…"',
					"Debug.Print Application.StatusBar",
					'MsgBox "go"',
					'Application.StatusBar = "replaced before anything was sent"',
					"Application.StatusBar = False"
				].join("\n"),
				page
			)
		).toHaveLength(1)
		expect(page.statuses).toEqual(["Working…", ""])
		expect(page.dialogs).toHaveLength(1)
	})

	it("keeps a StatusBar set in a loop off the call budget and off the round trips", () => {
		const page = new FakeSheetHost()
		const h = excelHarness(
			main(
				'For i = 1 To 120000: Cells(i, 1).Value = i: Application.StatusBar = "Row " & i: Next\nDebug.Print Cells(120000, 1).Value'
			),
			page
		)
		const { result, lines: out } = h.run()

		expect(result.outcome).toBe("done")
		expect(out).toEqual([" 120000 "])
		expect(page.statuses).toEqual(["Row 120000"])
		expect(h.client.stats.calls).toBeLessThan(10)
	})
})

describe("excel model: attacker strings the host keeps", () => {
	it("caps StatusBar, Find text and sheet names before keeping or sending them", () => {
		const page = new FakeSheetHost()

		expect(lines('Application.StatusBar = String(100000, "x")\nDebug.Print Len(Application.StatusBar)', page)).toEqual([" 200 "])
		expect(page.statuses[0]?.length).toBe(200)
		expect(errorOf('Set f = Cells.Find(String(256, "a"))').number).toBe(1004)
		expect(errorOf('Set ws = Worksheets(String(32, "a"))').number).toBe(9)
		expect(errorOf('ActiveSheet.Name = ""').number).toBe(1004)
	})
})

describe("excel model: refusals", () => {
	const cases: readonly (readonly [statement: string, error: number, refusal: string])[] = [
		["ThisWorkbook.Save", 1004, "lifecycle:Workbook.save"],
		['ThisWorkbook.SaveAs "x.xlsm"', 1004, "lifecycle:Workbook.saveas"],
		["ThisWorkbook.Close", 1004, "lifecycle:Workbook.close"],
		["ActiveSheet.PrintOut", 1004, "lifecycle:Worksheet.printout"],
		["Set p = ThisWorkbook.VBProject", 1004, "selfModification:Workbook.vbproject"],
		["Set v = Application.VBE", 1004, "selfModification:Application.vbe"],
		['Application.OnTime Now, "Main"', 1004, "os:Application.ontime"],
		['Application.OnKey "{F1}", "Main"', 1004, "os:Application.onkey"],
		["Application.Quit", 1004, "lifecycle:Application.quit"],
		['x = Application.ExecuteExcel4Macro("EXEC(""calc"")")', 1004, "os:Application.executeexcel4macro"],
		['ActiveSheet.Hyperlinks.Add Range("A1"), "https://x"', 1004, "links:Worksheet.hyperlinks"],
		['Set h = Range("A1").Hyperlinks', 1004, "links:Range.hyperlinks"],
		['ThisWorkbook.FollowHyperlink "https://x"', 1004, "links:Workbook.followhyperlink"],
		['Workbooks.Open "https://x/evil.xlsm"', 1004, "documents:Workbooks.open"],
		["Workbooks.Add", 1004, "documents:Workbooks.add"],
		['Application.Run "evil.xlam!X"', 1004, "documents:Application.Run evil.xlam!X"],
		['x = CallByName(Application, "VBE", VbGet)', 1004, "selfModification:VBE"],
		["Set d = Application.Dialogs", 1004, "lifecycle:Application.dialogs"],
		['ThisWorkbook.UpdateLink "x"', 1004, "links:Workbook.updatelink"],
		["Application.DDETerminate 1", 1004, "links:Application.ddeterminate"],
		['x = Application.DDEInitiate("cmd", "x")', 1004, "links:Application.ddeinitiate"],
		["Application.Run \"'Other.xlsm'!X\"", 1004, "documents:Application.Run 'Other.xlsm'!X"],
		['Application.Run "[Other.xlsm]Sheet1!X"', 1004, "documents:Application.Run [Other.xlsm]Sheet1!X"]
	]

	for (const [statement, error, refusal] of cases) {
		it(`refuses ${statement}`, () => {
			const { number, refusals } = errorOf(statement)

			expect(number).toBe(error)
			expect(refusals).toEqual([refusal])
		})
	}

	it("treats escape-attempt names as members no object has", () => {
		for (const name of ["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
			expect(errorOf(`x = CallByName(Range("A1"), "${name}", VbGet)`).number).toBe(438)
			expect(errorOf(`x = CallByName(Application, "${name}", VbGet)`).number).toBe(438)
			expect(errorOf(`x = CallByName(WorksheetFunction, "${name}", VbMethod, 1)`).number).toBe(438)
		}
	})

	it("is not tricked by a typed variable or TypeName", () => {
		expect(
			lines(
				'Dim r As Range\nSet r = Range("A1")\nDim ws As Excel.Worksheet\nSet ws = ActiveSheet\nDebug.Print TypeName(r); TypeName(ws); TypeName(Application); TypeOf r Is Range'
			)
		).toEqual(["RangeWorksheetApplicationTrue"])
		expect(errorOf('Dim ws As Worksheet\nSet ws = Range("A1")').number).toBe(13)
	})
})

describe("excel model: document modules (Me and unqualified members)", () => {
	const sheetModule = (source: string): { name: string; source: string; kind: "document" }[] => [
		{ name: "Sheet2", kind: "document", source },
		{ name: "ThisWorkbook", kind: "document", source: 'Sub Book()\n    Range("A1").Value = 7\n    Debug.Print Me.Name\nEnd Sub' }
	]

	it("refuses Range, Cells and Me in a sheet's module whose sheet is not known, writing nothing", () => {
		for (const statement of ['Range("A1").Value = 5', "Cells(1, 1).Value = 5", 'Me.Range("A1").Value = 5', "x = [A1]"]) {
			const page = new FakeSheetHost()
			const h = excelHarness(
				sheetModule(`Sub Main()\n    On Error Resume Next\n    ${statement}\n    Debug.Print Err.Number; Err.Description\nEnd Sub`),
				page
			)
			const { result, lines: out } = h.run()

			expect(result.outcome).toBe("done")
			expect(out[0]).toMatch(/^ 438 Not supported in Filen/)
			expect(page.get(0, 0)).toBeUndefined()
			expect(page.log.some(call => call.op === "sheet.write")).toBe(false)
		}
	})

	it("means the module's own sheet by its codeName, never the active sheet", () => {
		const page = new FakeSheetHost()

		page.sheet(1).codeName = "Sheet2"

		const h = excelHarness(
			sheetModule(
				[
					"Sub Main()",
					'    Range("A1").Value = 5',
					"    Cells(2, 1).Value = 6",
					'    Me.Range("B1").Value = 7',
					'    Debug.Print Me.Name; Me.Index; Me.CodeName; Range("A1").Worksheet.Name',
					'    Debug.Print Evaluate("A1").Value; [A2].Value',
					"End Sub"
				].join("\n")
			),
			page
		)
		const { result, lines: out } = h.run()

		expect(result.outcome).toBe("done")
		expect(out).toEqual(["Sheet2 2 Sheet2Sheet2", " 5  6 "])
		expect([page.get(0, 0, 1)?.number, page.get(1, 0, 1)?.number, page.get(0, 1, 1)?.number]).toEqual([5, 6, 7])
		expect(page.get(0, 0, 0)).toBeUndefined()
	})

	it("treats the workbook's module as the workbook: unqualified Range is the active sheet's", () => {
		const page = new FakeSheetHost()
		const h = excelHarness(sheetModule("Sub Main()\nEnd Sub"), page)
		const { result, lines: out } = h.run({ workbookCodeName: "ThisWorkbook", workbookName: "Book.xlsm" }, "Book")

		expect(result.outcome).toBe("done")
		expect(out).toEqual(["Book.xlsm"])
		expect(page.get(0, 0, 0)?.number).toBe(7)
	})

	it("refuses the host-refused members through Me too, counted once", () => {
		const page = new FakeSheetHost()

		page.sheet(1).codeName = "Sheet2"

		const h = excelHarness(
			sheetModule("Sub Main()\n    On Error Resume Next\n    Me.PrintOut\n    Debug.Print Err.Number\nEnd Sub"),
			page
		)
		const { result, lines: out } = h.run()

		expect(out).toEqual([" 1004 "])
		expect(result.refusals.map(r => `${r.kind}:${r.name}:${r.count}`)).toEqual(["lifecycle:Worksheet.printout:1"])
	})
})

describe("excel model: Workbook name, Application.Run, Shapes, Names and sizes", () => {
	it("answers Workbook.Name and FullName with the file's name and finds the workbook by it", () => {
		const init = { workbookName: "Book.xlsm" }

		expect(
			lines(
				'Debug.Print ThisWorkbook.Name; "|"; ThisWorkbook.FullName; "|"; ThisWorkbook.Path; "|"; Workbooks("book.XLSM").Name; Workbooks("Book").Name',
				undefined,
				init
			)
		).toEqual(["Book.xlsm|Book.xlsm||Book.xlsmBook.xlsm"])
		expect(lines('Debug.Print "[" & ActiveWorkbook.Name & "]"')).toEqual(["[]"])
		expect(errorOf('Set w = Workbooks("Other.xlsm")').number).toBe(9)
	})

	it("runs this project's procedures by name, module and file name", () => {
		const h = excelHarness([
			{
				name: "Module1",
				source: [
					"Sub Main()",
					'    Debug.Print Application.Run("Twice", 21)',
					'    Application.Run "Module2.Mark", "x"',
					'    Debug.Print Application.Run("\'Book.xlsm\'!Twice", 2); Application.Run("Book.xlsm!Module1.Twice", 3)',
					'    Application.Run "Mark"',
					"    On Error Resume Next",
					'    Application.Run "Nope"',
					"    Debug.Print Err.Number: Err.Clear",
					'    Application.Run "Other.xlsm!Twice", 1',
					"    Debug.Print Err.Number",
					"End Sub",
					"Function Twice(n)",
					"    Twice = n * 2",
					"End Function"
				].join("\n")
			},
			{ name: "Module2", source: 'Sub Mark(Optional s = "none")\n    Debug.Print "mark "; s\nEnd Sub' }
		])
		const { result, lines: out } = h.run({ workbookName: "Book.xlsm" })

		expect(result.outcome).toBe("done")
		expect(out).toEqual([" 42 ", "mark x", " 4  6 ", "mark none", " 1004 ", " 1004 "])
		expect(result.refusals.map(r => `${r.kind}:${r.name}`)).toEqual(["documents:Application.Run Other.xlsm!Twice"])
	})

	it("caps the macro name an Application.Run error message shows", () => {
		const { lines: out } = excelHarness(
			main('On Error Resume Next\nApplication.Run String(5000, "x")\nDebug.Print Err.Number; Len(Err.Description)')
		).run()

		expect(out).toEqual([` 1004  ${"Cannot run the macro ''".length + 255} `])
	})

	it("lists Shapes with Name and OnAction, by index, name and Caller", () => {
		const page = new FakeSheetHost()

		page.sheet(0).shapes.push({ name: "Button 1", onAction: "Main" }, { name: "Logo", onAction: "" })

		expect(
			lines(
				[
					"Debug.Print ActiveSheet.Shapes.Count; ActiveSheet.Shapes(2).Name",
					'Debug.Print ActiveSheet.Shapes("button 1").OnAction; ActiveSheet.Shapes(Application.Caller).Name',
					"For Each s In ActiveSheet.Shapes: Debug.Print s.Name;: Next: Debug.Print",
					"Debug.Print Worksheets(2).Shapes.Count"
				].join("\n"),
				page,
				{ caller: "Logo" }
			)
		).toEqual([" 2 Logo", "MainLogo", "Button 1Logo", " 0 "])
		expect(errorOf("Set s = ActiveSheet.Shapes(3)", page).number).toBe(9)
		expect(errorOf('Set s = ActiveSheet.Shapes("Nope")', page).number).toBe(1004)
		expect(errorOf('ActiveSheet.Shapes(1).OnAction = "Evil"', page).number).toBe(438)
	})

	it("reads Workbook and Worksheet Names, and RefersToRange", () => {
		const page = new FakeSheetHost()

		page.set(1, 0, 9)
		page.names.push(
			{ name: "Total", refersTo: "=Sheet1!$A$1:$A$3", visible: true },
			{ name: "Rate", refersTo: "=0.2", visible: false, sheet: 1 }
		)

		expect(
			lines(
				[
					"Debug.Print ThisWorkbook.Names.Count; ThisWorkbook.Names(2).Name; Names_(1)",
					'Debug.Print ThisWorkbook.Names("total").RefersTo; ThisWorkbook.Names("Total").RefersToRange.Address',
					'Debug.Print ThisWorkbook.Names("Total").RefersToRange.Cells(2, 1).Value; Worksheets(2).Names.Count; Worksheets(1).Names.Count',
					"For Each n In ActiveWorkbook.Names: Debug.Print n.Visible;: Next: Debug.Print"
				]
					.join("\n")
					.replace("; Names_(1)", ""),
				page
			)
		).toEqual([" 2 Sheet2!Rate", "=Sheet1!$A$1:$A$3$A$1:$A$3", " 9  1  0 ", "TrueFalse"])
		expect(errorOf('Set r = ThisWorkbook.Names("Sheet2!Rate").RefersToRange', page).number).toBe(1004)
		expect(errorOf('ThisWorkbook.Names("Total").RefersTo = "=A1"', page).number).toBe(438)
	})

	it("reads a name's relative references from the active cell", () => {
		const page = new FakeSheetHost()

		// Sheet1!A1:A10 as typed at D5, kept as read from A1.
		page.names.push({ name: "Total", refersTo: "=Sheet1!XFB1048573:XFB6", visible: true })

		expect(
			lines(
				[
					'Set n = ThisWorkbook.Names("Total")',
					'Range("D5").Select',
					"Debug.Print n.RefersTo; n.Value; n; n.RefersToRange.Address",
					'Range("E6").Select',
					"Debug.Print n.RefersTo; n.RefersToRange.Address"
				].join("\n"),
				page
			)
		).toEqual(["=Sheet1!A1:A10=Sheet1!A1:A10=Sheet1!A1:A10$A$1:$A$10", "=Sheet1!B2:B11$B$2:$B$11"])
	})

	it("reads a built-in name's references as written, whatever cell is active", () => {
		const page = new FakeSheetHost()

		page.names.push({ name: "_xlnm.Print_Area", refersTo: "=Sheet1!A1:C10", visible: true })

		expect(lines('Range("D5").Select\nDebug.Print ThisWorkbook.Names("_xlnm.Print_Area").RefersTo', page)).toEqual(["=Sheet1!A1:C10"])
	})

	it("reads RowHeight and ColumnWidth back, Null when they differ", () => {
		const page = new FakeSheetHost()

		expect(
			lines(
				[
					'Debug.Print Range("A1").RowHeight; Range("A1").ColumnWidth',
					"Rows(2).RowHeight = 30: Columns(2).ColumnWidth = 12",
					'Debug.Print Rows(2).RowHeight; Columns("B").ColumnWidth; IsNull(Range("A1:A2").RowHeight); IsNull(Range("A1:B1").ColumnWidth)'
				].join("\n"),
				page
			)
		).toEqual([" 15  8.43 ", " 30  12 TrueTrue"])
		expect(page.queries.find(q => q.type === "axisSize")).toEqual({
			type: "axisSize",
			sheet: 0,
			axis: "rows",
			spans: [{ at: 0, count: 1 }]
		})
	})
})

describe("excel model: recorded-macro constants and named arguments", () => {
	it("knows xlHAlign and xlVAlign and writes them", () => {
		const page = new FakeSheetHost()

		expect(
			lines(
				[
					"Debug.Print xlHAlignCenter; xlHAlignLeft; xlHAlignRight; xlHAlignGeneral; xlVAlignCenter; xlVAlignTop; xlVAlignBottom",
					'With Range("A1"): .HorizontalAlignment = xlHAlignCenter: .VerticalAlignment = xlVAlignTop: End With',
					'Range("B1").HorizontalAlignment = xlHAlignGeneral'
				].join("\n"),
				page
			)
		).toEqual(["-4108 -4131 -4152  1 -4108 -4160 -4107 "])
		expect(page.style(0, 0)).toMatchObject({ align: "center", valign: "top" })
		expect(page.style(0, 1).align).toBeNull()
	})

	it("accepts xlColorIndexAutomatic for an interior as no fill", () => {
		const page = new FakeSheetHost()

		lines('Range("A1").Interior.Color = vbRed\nRange("A1").Interior.ColorIndex = xlColorIndexAutomatic', page)

		expect(page.style(0, 0).fill).toBeNull()
		expect(errorOf('Range("A1").Interior.ColorIndex = 57').number).toBe(1004)
	})

	it("parses Type:= and other keyword-named arguments", () => {
		const page = new FakeSheetHost()

		page.answers.push("41", "x")

		expect(
			lines('Debug.Print Application.InputBox(Prompt:="n", Type:=1) + 1\nx = Application.InputBox("t", Type:=2): Debug.Print x', page)
		).toEqual([" 42 ", "x"])
		expect(errorOf('x = Application.InputBox("r", Type:=64)').number).toBe(438)
	})
})

// Err.Number of statement under On Error Resume Next with the page answering the dialogs with answers.
function pickError(statement: string, ...answers: (string | undefined)[]): number {
	const page = new FakeSheetHost()

	page.answers.push(...answers)

	return errorOf(statement, page).number
}

describe("excel model: Application.InputBox Type:=8", () => {
	it("returns the picked range on the active sheet as a Range the macro can write through", () => {
		const page = new FakeSheetHost()

		page.answers.push("$B$2:$C$3")

		const out = lines(
			[
				'Set r = Application.InputBox("Pick cells", "Range", Type:=8)',
				"Debug.Print TypeName(r); r.Address; r.Worksheet.Name; r.Count",
				"r.Value = 5"
			].join("\n"),
			page
		)

		expect(out).toEqual(["Range$B$2:$C$3Sheet1 4 "])
		expect(page.dialogs).toEqual([{ op: "dialog.inputbox", prompt: "Pick cells", title: "Range", type: 8 }])
		expect(page.get(1, 1)?.number).toBe(5)
		expect(page.get(2, 2)?.number).toBe(5)
		expect(page.get(0, 0)).toBeUndefined()
	})

	it("reads sheet-qualified, leading '=', multi-area, whole-row and whole-column answers", () => {
		const page = new FakeSheetHost(["Sheet1", "My data"])

		page.answers.push("'My data'!$A$1:$B$2", "  ='my DATA'!C3 ", "A1,C3:D4", "Sheet1!$2:$3", "B:C")

		const out = lines(
			[
				"For i = 1 To 5",
				'Set r = Application.InputBox("p", Type:=8)',
				'Debug.Print r.Worksheet.Name & "|" & r.Address & "|" & r.Areas.Count',
				"Next"
			].join("\n"),
			page
		)

		expect(out).toEqual(["My data|$A$1:$B$2|1", "My data|$C$3|1", "Sheet1|$A$1,$C$3:$D$4|2", "Sheet1|$2:$3|1", "Sheet1|$B:$C|1"])
	})

	it("returns False on Cancel, which Set refuses", () => {
		const page = new FakeSheetHost()

		page.answers.push(undefined)

		expect(lines('x = Application.InputBox("p", Type:=8)\nDebug.Print TypeName(x); x = False', page)).toEqual(["BooleanTrue"])
		expect(pickError('Set r = Application.InputBox("p", Type:=8)', undefined)).toBe(424)
	})

	it("is error 13 for answers that are not an A1 range of a worksheet in this workbook", () => {
		const long = `A1${",B2".repeat(200)}`

		for (const answer of [
			"MyName",
			"",
			"hello world",
			"[Book]Sheet1!A1",
			"Sheet1:Sheet2!A1",
			"Nowhere!A1",
			"A0",
			"XFE1",
			long,
			"Sheet1!A1,Sheet2!B2",
			"=SUM(A1)"
		]) {
			expect(pickError('Set r = Application.InputBox("p", Type:=8)', answer)).toBe(13)
		}
	})

	it("refuses a picked chart sheet or macro sheet", () => {
		const page = new FakeSheetHost()

		for (const [id, name, kind] of [
			[5, "Chart1", "chartsheet"],
			[6, "Macro1", "macrosheet"]
		] as const) {
			page.sheets.push({
				id,
				name,
				kind,
				state: "visible",
				cells: new Map(),
				styles: new Map(),
				shapes: [],
				rowSizes: new Map(),
				colSizes: new Map(),
				filteredOut: new Set()
			})
		}

		page.answers.push("Chart1!A1", "Macro1!A1")

		const out = lines(
			[
				"On Error Resume Next",
				'Set r = Application.InputBox("p", Type:=8): Debug.Print Err.Number: Err.Clear',
				'Set r = Application.InputBox("p", Type:=8): Debug.Print Err.Number'
			].join("\n"),
			page
		)

		expect(out).toEqual([" 13 ", " 13 "])
	})

	it("reads other allowed types first and falls back to text when the answer is not a reference", () => {
		const page = new FakeSheetHost()

		page.answers.push("D4", "not a ref", "12", "true", "B2")

		const out = lines(
			[
				'Set r = Application.InputBox("p", Type:=8 + 2): Debug.Print TypeName(r); r.Address',
				'x = Application.InputBox("p", Type:=8 + 2): Debug.Print TypeName(x); x',
				'x = Application.InputBox("p", Type:=8 + 1): Debug.Print TypeName(x); x',
				'x = Application.InputBox("p", Type:=8 + 4): Debug.Print TypeName(x); x',
				'Set r = Application.InputBox("p", Type:=1 + 2 + 4 + 8): Debug.Print r.Address'
			].join("\n"),
			page
		)

		expect(out).toEqual(["Range$D$4", "Stringnot a ref", "Double 12 ", "BooleanTrue", "$B$2"])
		expect(page.dialogs.map(call => (call as { type?: number }).type)).toEqual([10, 10, 9, 12, 15])
	})

	it("sends a Range Default as its address, qualified off the active sheet", () => {
		const page = new FakeSheetHost(["Sheet1", "Q1 sales"])

		page.answers.push("A1", "A1", "A1")

		lines(
			[
				'Set r = Application.InputBox("p", Default:=Range("B2:C3"), Type:=8)',
				'Set r = Application.InputBox("p", Default:=Union(Worksheets(2).Range("A1"), Worksheets(2).Range("C3:D4")), Type:=8)',
				'Set r = Application.InputBox("p", Default:="$E$5", Type:=8)'
			].join("\n"),
			page
		)

		expect(page.dialogs.map(call => (call as { default?: string }).default)).toEqual([
			"$B$2:$C$3",
			"'Q1 sales'!$A$1,'Q1 sales'!$C$3:$D$4",
			"$E$5"
		])
	})

	it("round-trips a Default it sent from another sheet back to that sheet", () => {
		const page = new FakeSheetHost(["Sheet1", "Q1 sales"])

		page.answers.push("'Q1 sales'!$A$1,'Q1 sales'!$C$3:$D$4")

		expect(lines('Set r = Application.InputBox("p", Type:=8)\nDebug.Print r.Worksheet.Name; r.Address', page)).toEqual([
			"Q1 sales$A$1,$C$3:$D$4"
		])
	})

	it("keeps a Range Default a type mismatch for types without 8", () => {
		expect(pickError('x = Application.InputBox("p", Default:=Range("A1"), Type:=2)', "x")).toBe(13)
	})

	it("refuses types it does not support", () => {
		for (const type of [0, 16, 32, 64, 24, -8]) {
			expect(pickError(`x = Application.InputBox("p", Type:=${type})`, "A1")).toBe(438)
		}
	})

	it("needs an active sheet for an unqualified answer", () => {
		const page = new FakeSheetHost()

		page.answers.push("A1")

		const h = excelHarness(main('On Error Resume Next\nSet r = Application.InputBox("p", Type:=8)\nDebug.Print Err.Number'), page)
		const { result, lines: out } = h.run({ host: "docx" })

		expect(result.outcome).toBe("done")
		expect(out).toEqual([" 13 "])
	})
})

describe("excel model: a Let of a member that returns a Range", () => {
	it("writes the cells of the Range a Worksheet, Application or Range member returns", () => {
		for (const statement of [
			"ActiveSheet.Cells(1, 1) = 5",
			'Worksheets("Sheet1").Range("A1") = 5',
			'ActiveSheet.Range("A1", "A1") = 5',
			"With ActiveSheet: .Cells(1, 1) = 5: End With",
			"Dim ws As Worksheet: Set ws = ActiveSheet: For i = 1 To 1: ws.Cells(i, 1) = 5: Next",
			"Application.ActiveCell = 5",
			"Application.Selection = 5",
			'Application.Range("A1") = 5',
			"Application.Cells(1, 1) = 5",
			"ActiveCell.Offset(0, 0) = 5",
			'Range("A1:B2").Cells(1, 1) = 5',
			'Range("A1:B2").Item(1, 1) = 5',
			'Range("A1").Resize(1, 1) = 5',
			'Range("A1").Areas(1) = 5',
			'Range("A1").Areas.Item(1) = 5',
			'Set a = Range("A1").Areas: a(1) = 5',
			'ThisWorkbook.Names("First").RefersToRange = 5',
			// Replies the run waits for: the used range, the region, Ctrl+arrow.
			"ActiveSheet.UsedRange = 5",
			'Range("A1").CurrentRegion = 5',
			'Range("A1").End(xlUp) = 5'
		]) {
			const page = new FakeSheetHost()

			page.names.push({ name: "First", refersTo: "=Sheet1!$A$1", visible: true })
			lines(statement, page)
			expect([statement, page.get(0, 0)?.number]).toEqual([statement, 5])
		}

		const page = new FakeSheetHost()

		lines('Worksheets("Sheet2").Range("A1:B2") = 3: Range("B2:D3").Rows(2) = Array(1, 2, 3)', page)
		expect([page.get(1, 1, 1)?.number, page.get(2, 1)?.number, page.get(2, 3)?.number]).toEqual([3, 1, 3])
	})

	it("writes through Me and the unqualified members of a sheet's module, before the sheets are read", () => {
		for (const statement of ["Me.Cells(1, 1) = 5", 'Me.Range("A1") = 5', 'Range("A1") = 5', "Cells(1, 1) = 5"]) {
			const page = new FakeSheetHost()

			page.sheet(1).codeName = "Sheet2"

			const { result } = excelHarness([{ name: "Sheet2", kind: "document", source: main(statement) }], page).run()

			expect([statement, result.outcome, page.get(0, 0, 1)?.number, page.get(0, 0)]).toEqual([statement, "done", 5, undefined])
		}
	})

	it("keeps Set and a Let of a method or an unknown member an error, running nothing", () => {
		const page = new FakeSheetHost()

		page.set(0, 0, 1)

		for (const statement of [
			'Set ActiveSheet.Cells(1, 1) = Range("B1")',
			'Set Range("A1").Offset(0, 0) = Range("B1")',
			'Range("A1").EntireRow.Delete = 1',
			'Range("A1").Clear = 1',
			'Range("A1").Copy = 1',
			"ActiveSheet.Nothing_ = 1"
		]) {
			expect([statement, errorOf(statement, page).number]).toEqual([statement, 438])
		}

		expect(page.commands).toEqual([])
		expect(page.queries).toEqual([])
	})

	it("counts a refused member once", () => {
		expect(errorOf('ActiveSheet.Hyperlinks(1) = "x"').refusals).toHaveLength(1)
	})
})

describe("excel model: Insert with a pending copy", () => {
	const column = (page: FakeSheetHost, rows: number, sheet = 0): (number | undefined)[] =>
		Array.from({ length: rows }, (_, row) => page.get(row, 0, sheet)?.number)
	const numbered = (): FakeSheetHost => {
		const page = new FakeSheetHost()

		for (let row = 0; row < 5; row++) {
			page.set(row, 0, row + 1)
		}

		return page
	}

	it("inserts the copied rows, as many as were copied, and again for another Insert", () => {
		const page = numbered()

		lines("Rows(5).Copy: Rows(3).Insert Shift:=xlDown", page)
		expect(column(page, 6)).toEqual([1, 2, 5, 3, 4, 5])

		const twice = numbered()

		lines('Rows("1:2").Copy: Rows(5).Insert: Rows(1).Insert', twice)
		expect(column(twice, 9)).toEqual([1, 2, 1, 2, 3, 4, 1, 2, 5])

		const recorded = numbered()

		lines("Rows(2).Select: Selection.Copy: Selection.Insert Shift:=xlDown: Application.CutCopyMode = False", recorded)
		expect(column(recorded, 6)).toEqual([1, 2, 2, 3, 4, 5])
	})

	it("fills several rows with one copied row, on another sheet too", () => {
		const page = numbered()

		lines('Rows(5).Copy: Rows("2:4").Insert: Worksheets(2).Rows(1).Insert', page)
		expect(column(page, 8)).toEqual([1, 5, 5, 5, 2, 3, 4, 5])
		expect(column(page, 2, 1)).toEqual([5, undefined])
	})

	it("inserts blank rows once the copy ended: CutCopyMode = False, a write, a clear, a delete or a sort", () => {
		for (const between of [
			"Application.CutCopyMode = False",
			"Application.CutCopyMode = 0",
			'Range("D1").Value = 9',
			'Range("D1").Formula = "=A1"',
			'Range("D1").ClearContents',
			"Rows(9).Delete",
			'Range("D1:D2").Sort Key1:=Range("D1")'
		]) {
			const page = numbered()

			lines(`Rows(5).Copy: ${between}: Rows(2).Insert`, page)
			expect([between, column(page, 3)]).toEqual([between, [1, undefined, 2]])
		}

		// Copy with a Destination leaves no copy pending.
		const page = numbered()

		lines("Rows(5).Copy Rows(9): Rows(2).Insert", page)
		expect(column(page, 3)).toEqual([1, undefined, 2])
	})

	it("keeps the copy pending through a paste, and the clip through an edit", () => {
		const page = numbered()

		lines('Rows(5).Copy: Range("A9").PasteSpecial: Rows(2).Insert', page)
		expect(column(page, 3)).toEqual([1, 5, 2])
		expect(errorOf('Range("A1").Copy: Range("D1").Value = 1: Range("E1").PasteSpecial', numbered()).number).toBe(0)
	})

	it("reads CutCopyMode as whether a copy is pending, as Insert does", () => {
		expect(
			lines(
				[
					'Rows(5).Copy: Debug.Print Application.CutCopyMode: Range("D1").Value = 1: Debug.Print Application.CutCopyMode',
					"Rows(5).Copy: Rows(3).Insert: Debug.Print Application.CutCopyMode",
					"Application.CutCopyMode = False: Debug.Print Application.CutCopyMode"
				].join("\n"),
				numbered()
			)
		).toEqual([" 1 ", "False", " 1 ", "False"])
	})

	it("inserts as many rows as a copy of filtered rows holds", () => {
		const page = numbered()

		page.sheet().filteredOut.add(1)
		lines('Rows("1:3").Copy: Rows(5).Insert', page)
		expect(column(page, 7)).toEqual([1, 2, 3, 4, 1, 3, 5])

		const refused = numbered()

		refused.sheet().filteredOut.add(1)
		expect(errorOf('Rows("1:3").Copy: Rows("5:7").Insert', refused).number).toBe(438)
		expect(errorOf("Rows(2).Copy: Rows(5).Insert", refused).number).toBe(438)
		expect(refused.commands).toEqual([])
	})

	it("refuses an Insert of copied cells it cannot do, inserting nothing", () => {
		for (const statement of [
			// Not whole rows, or of the other axis.
			'Range("A1:B2").Copy: Rows(5).Insert',
			'Columns("A").Copy: Rows(5).Insert',
			// Into the copied rows, a count that is no multiple of theirs, and several areas.
			'Rows("2:4").Copy: Rows(3).Insert',
			'Rows("1:2").Copy: Rows("5:7").Insert',
			"Rows(1).Copy: Union(Rows(5), Rows(8)).Insert",
			// More cells than one paste may write.
			'Columns("A").Copy: Columns("C").Insert',
			'Rows("1:13").Copy: Rows(20).Insert',
			// The refusal of part of a row comes first.
			'Range("A1:B2").Copy: Range("C1:D2").Insert'
		]) {
			const page = numbered()

			expect([statement, errorOf(statement, page).number]).toEqual([statement, 438])
			expect(page.commands).toEqual([])
		}

		const page = numbered()

		expect(errorOf('Rows("1:2").Copy: Rows(1048576).Insert', page).number).toBe(1004)
		expect(page.commands).toEqual([])
	})
})

describe("excel model: selections", () => {
	it("keeps each sheet's selection and active cell while the run moves between sheets", () => {
		const page = new FakeSheetHost()

		page.set(4, 2, 42)
		expect(
			lines(
				[
					'Range("C5").Select: Sheets(2).Select: Range("B3").Select: Sheets(1).Select',
					"Debug.Print ActiveCell.Address; Selection.Address",
					"ActiveCell.Copy: Sheets(2).Select: ActiveSheet.Paste",
					"Debug.Print ActiveCell.Address",
					"Sheets(1).Activate: ActiveCell.Offset(1, 0).Select: Debug.Print ActiveCell.Address"
				].join("\n"),
				page
			)
		).toEqual(["$C$5$C$5", "$B$3", "$C$6"])
		expect(page.get(2, 1, 1)?.number).toBe(42)
	})

	it("takes the selection the grid shows on a sheet the run has not selected on", () => {
		const page = new FakeSheetHost()

		page.shown.set(1, { ranges: [{ startRow: 1, startCol: 1, endRow: 3, endCol: 3 }], active: { row: 2, col: 2 } })
		expect(lines("Sheets(2).Activate: Debug.Print Selection.Address; ActiveCell.Address", page)).toEqual(["$B$2:$D$4$C$3"])
		expect(page.selections).toEqual([{ sheet: 1, ranges: [] }])
	})

	it("starts at A1 on a sheet whose selection the page does not say", () => {
		const page = new FakeSheetHost()

		page.shown.set(1, {} as never)
		expect(lines("Sheets(2).Activate: Debug.Print Selection.Address; ActiveCell.Address", page)).toEqual(["$A$1$A$1"])
	})

	it("asks the grid again for a sheet it no longer holds the selection of", () => {
		const page = new FakeSheetHost(Array.from({ length: 70 }, (_, i) => `S${i}`))

		expect(
			lines(
				'Range("C5").Select: For Each ws In Worksheets: ws.Activate: Next: Worksheets(1).Activate: Debug.Print ActiveCell.Address',
				page
			)
		).toEqual(["$C$5"])
		expect(page.selections.at(-1)).toEqual({ sheet: 0, ranges: [] })
	})

	it("starts at A1 on a sheet it adds, and keeps the other's", () => {
		expect(
			lines(
				[
					'Set ws = ActiveSheet: Range("C5").Select: Worksheets.Add: Debug.Print ActiveCell.Address',
					"ws.Activate: Debug.Print ActiveCell.Address"
				].join("\n")
			)
		).toEqual(["$A$1", "$C$5"])
	})

	it("activates a cell inside the selection without changing the selection", () => {
		const page = new FakeSheetHost()

		expect(
			lines(
				[
					'Range("A1:C3").Select: Range("B2").Activate: Debug.Print Selection.Address; ActiveCell.Address',
					"ActiveSheet.Activate: Debug.Print Selection.Address; ActiveCell.Address",
					"Selection.Value = 1",
					'Range("A1:B2,D4:E5").Select: Range("E5").Activate: Debug.Print Selection.Address; ActiveCell.Address',
					'Range("G7").Activate: Debug.Print Selection.Address; ActiveCell.Address'
				].join("\n"),
				page
			)
		).toEqual(["$A$1:$C$3$B$2", "$A$1:$C$3$B$2", "$A$1:$B$2,$D$4:$E$5$E$5", "$G$7$G$7"])
		expect(page.get(2, 2)?.number).toBe(1)
		expect(page.selections[1]).toEqual({
			sheet: 0,
			ranges: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 2 }],
			active: { row: 1, col: 1 }
		})
		expect(errorOf('Worksheets(2).Range("A1").Activate').number).toBe(1004)
	})

	it("starts every run at the grid's selection", () => {
		const page = new FakeSheetHost()
		const h = excelHarness(main('Debug.Print ActiveCell.Address: Range("C5").Select'), page)
		const init = {
			sheet: { active: 0, selection: [{ startRow: 0, startCol: 0, endRow: 3, endCol: 3 }], activeCell: { row: 1, col: 1 } }
		}

		expect(h.run(init).lines).toEqual(["$B$2"])
		expect(h.run(init).lines).toEqual(["$B$2"])
	})
})

describe("excel model: ColorIndex 0", () => {
	it("clears a fill and a font colour, other invalid indices staying 1004", () => {
		const page = new FakeSheetHost()

		lines(
			'With Range("A1"): .Interior.Color = vbRed: .Font.Color = vbRed: .Interior.ColorIndex = 0: .Font.ColorIndex = 0: End With',
			page
		)
		expect(page.commands.slice(2)).toMatchObject([{ patch: { fill: null } }, { patch: { color: null } }])

		for (const index of [-1, 57]) {
			expect(errorOf(`Range("A1").Interior.ColorIndex = ${index}`).number).toBe(1004)
			expect(errorOf(`Range("A1").Font.ColorIndex = ${index}`).number).toBe(1004)
		}
	})
})

describe("excel model: names of a worksheet", () => {
	it("finds a sheet's name with or without the sheet, and a built-in one without its prefix", () => {
		const page = new FakeSheetHost()

		page.names.push(
			{ name: "Rate", refersTo: "=0.2", visible: true, sheet: 1 },
			{ name: "_xlnm.Print_Area", refersTo: "=Sheet2!A1:C10", visible: true, sheet: 1 },
			{ name: "Rate", refersTo: "=0.5", visible: true }
		)

		expect(
			lines(
				[
					'Range("D5").Select',
					'Debug.Print Worksheets(2).Names("Rate").RefersTo; Worksheets(2).Names("Sheet2!rate").Name; ThisWorkbook.Names("Rate").RefersTo',
					'Set n = Worksheets(2).Names("Print_Area")',
					"Debug.Print n.Name; n.RefersTo; n.RefersToRange.Address",
					'Debug.Print Worksheets(2).Names("_xlnm.Print_Area").Name; ThisWorkbook.Names("Sheet2!_xlnm.Print_Area").Name'
				].join("\n"),
				page
			)
		).toEqual(["=0.2Sheet2!Rate=0.5", "Sheet2!Print_Area=Sheet2!A1:C10$A$1:$C$10", "Sheet2!Print_AreaSheet2!Print_Area"])
		// Several sheets can have one: the workbook's collection needs the sheet.
		expect(errorOf('Set n = ThisWorkbook.Names("Print_Area")', page).number).toBe(1004)
		expect(errorOf('Set n = Worksheets(1).Names("Rate")', page).number).toBe(1004)
	})
})

describe("excel model: Union of touching ranges", () => {
	it("joins them into one area, whatever their order", () => {
		expect(
			lines(
				[
					'Set u = Union(Range("A1"), Range("A2")): Debug.Print u.Address; u.Areas.Count',
					'Debug.Print Union(Range("A2"), Range("A1")).Address; Union(Range("C1:C2"), Range("B1:B2")).Address',
					'Debug.Print Union(Range("A1"), Range("B1"), Range("A2:B2")).Address',
					'Set u = Range("A1"): For Each c In Range("A1:B2"): Set u = Union(u, c): Next: Debug.Print u.Areas.Count',
					// Overlapping, diagonal or of another size: as given.
					'Debug.Print Union(Range("A1:A2"), Range("A2:A3")).Address; Union(Range("A1"), Range("B2")).Address',
					'Debug.Print Union(Range("A1:B1"), Range("A2")).Address; Range("A1,A2").Address'
				].join("\n")
			)
		).toEqual(["$A$1:$A$2 1 ", "$A$1:$A$2$B$1:$C$2", "$A$1:$B$2", " 2 ", "$A$1:$A$2,$A$2:$A$3$A$1,$B$2", "$A$1:$B$1,$A$2$A$1,$A$2"])
	})

	it("collects more rows than a Range has areas when they touch, upwards too", () => {
		for (const [from, to, step] of [
			[3, 5001, 1],
			[5000, 2, -1]
		]) {
			const page = new FakeSheetHost()

			lines(`Set d = Rows(${from! - step!}): For i = ${from} To ${to} Step ${step}: Set d = Union(d, Rows(i)): Next: d.Delete`, page)
			expect(page.commands).toEqual([{ type: "axis.delete", sheet: 0, axis: "rows", spans: [{ at: 1, count: 5000 }] }])
		}
	})
})

describe("excel model: Sort and recorded constants", () => {
	it("refuses Header:=xlGuess and sends the other headers", () => {
		const page = new FakeSheetHost()

		expect(errorOf('Range("A1:B9").Sort Key1:=Range("A1"), Header:=xlGuess', page).number).toBe(438)
		expect(page.commands).toEqual([])
		lines('With Range("A1:B9"): .Sort Range("A1"), Header:=xlYes: .Sort Range("A1"), Header:=xlNo: .Sort Range("A1"): End With', page)
		expect(page.commands.map(c => c.type === "sort.apply" && c.header)).toEqual([true, false, false])
	})

	it("names a sort key by its column or row of the sheet", () => {
		const page = new FakeSheetHost()

		lines(
			[
				'Range("B3:D9").Sort Range("C3"), xlDescending',
				'Range("B3:D9").Sort Key1:=Range("B5"), Orientation:=xlSortRows',
				'Range("B3:D9").Sort Key1:=Range("B5"), Orientation:=xlLeftToRight'
			].join("\n"),
			page
		)
		expect(page.commands).toMatchObject([
			{ orientation: "rows", keys: [{ index: 2, descending: true }] },
			{ orientation: "cols", keys: [{ index: 4, descending: false }] },
			{ orientation: "cols", keys: [{ index: 4, descending: false }] }
		])
		expect(errorOf('Range("B3:D9").Sort Range("A3")').number).toBe(1004)
	})

	it("knows the constants a recorded Insert, PasteSpecial and Sort name, under Option Explicit", () => {
		const page = new FakeSheetHost()

		page.set(0, 0, 1)

		const run = (body: string): string[] => {
			const { result, lines: out } = excelHarness(`Option Explicit\n${main(body)}`, page).run()

			expect(result.outcome).toBe("done")

			return out
		}

		run(
			[
				"Rows(5).Insert Shift:=xlDown, CopyOrigin:=xlFormatFromLeftOrAbove",
				'Range("A1").Copy',
				'Range("B1").PasteSpecial Paste:=xlPasteValues, Operation:=xlPasteSpecialOperationNone, SkipBlanks:=False, Transpose:=False',
				'Range("A1:B9").Sort Key1:=Range("A1"), Header:=xlNo, Orientation:=xlSortColumns, SortMethod:=xlPinYin, DataOption1:=xlSortTextAsNumbers'
			].join("\n")
		)
		expect(page.commands.map(c => c.type)).toEqual(["axis.insert", "clipboard.paste", "sort.apply"])
		expect(
			run(
				[
					"Debug.Print xlFormatFromRightOrBelow; xlPasteSpecialOperationAdd; xlPasteSpecialOperationSubtract",
					"Debug.Print xlPasteSpecialOperationMultiply; xlPasteSpecialOperationDivide; xlSortRows; xlStroke",
					"Debug.Print xlSortValues; xlSortLabels"
				].join("\n")
			)
		).toEqual([" 1  2  3 ", " 4  5  2  2 ", " 1  2 "])

		for (const kind of [
			"xlPasteAllExceptBorders",
			"xlPasteAllMergingConditionalFormats",
			"xlPasteAllUsingSourceTheme",
			"xlPasteColumnWidths",
			"xlPasteComments",
			"xlPasteFormulasAndNumberFormats",
			"xlPasteValidation",
			"xlPasteValuesAndNumberFormats"
		]) {
			expect(run(`On Error Resume Next\nRange("A1").Copy: Range("B1").PasteSpecial ${kind}\nDebug.Print Err.Number`)).toEqual([
				" 438 "
			])
		}
	})
})

describe("excel model: column widths of a workbook whose digit is not 7 px", () => {
	const init = (digitPx?: number): object => ({
		sheet: {
			active: 0,
			selection: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
			activeCell: { row: 0, col: 0 },
			...(digitPx === undefined ? {} : { digitPx })
		}
	})
	const sizes = (page: FakeSheetHost): number[] => page.commands.flatMap(c => (c.type === "axis.resize" ? [...c.sizes] : []))

	it("writes and reads ColumnWidth in the workbook's digit, 7 px when the page does not say", () => {
		const page = new FakeSheetHost()

		page.sheet().colSizes.set(1, 72)
		expect(lines("Columns(1).ColumnWidth = 20: Debug.Print Columns(2).ColumnWidth; Columns(1).ColumnWidth", page, init(8))).toEqual([
			" 8.38  20 "
		])
		expect(sizes(page)).toEqual([165])

		const seven = new FakeSheetHost()

		expect(lines("Columns(1).ColumnWidth = 20: Debug.Print Columns(2).ColumnWidth", seven, init())).toEqual([" 8.43 "])
		expect(sizes(seven)).toEqual([145])
	})

	it("sends no width past the widest column", () => {
		for (const digit of [7, 8, 9]) {
			const page = new FakeSheetHost()

			lines("Columns(1).ColumnWidth = 255", page, init(digit))
			expect(sizes(page)).toEqual([MAX_COL_WIDTH])
		}
	})
})
