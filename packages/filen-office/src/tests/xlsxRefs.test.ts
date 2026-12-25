import { describe, expect, it } from "vitest"
import { FormulaShift } from "../core/xlsx/refs/formulas"
import { planMove } from "../core/xlsx/refs/move"
import { pivotSource, slicerSource } from "../core/xlsx/refs/parts"
import { encodeUtf8 } from "../core/xml/index"
import { REF_CONSTRUCTS, planRefEdit, shiftEdges, shiftVmlAnchor, specifierColumns, type RefEdit } from "../core/xlsx/refs/index"
import { rewriteStructured } from "../core/xlsx/refs/structured"
import { MC, R, TYPES, X14, XM, cols, covered, edited, refused, relationship, rels, rows, sheetBody } from "./xlsxRefsFixtures"
import { buildFixture, openWorkbook, parts, saved, type Fixture } from "./xlsxWriteFixtures"
import { quotedSheetName } from "../core/sheet/index"
import type { SheetCommand, SheetCommandResult } from "../core/sheet/protocol"
import { cells, changeOf, openFixture, savedBytes, type OpenedFixture } from "./sheetSessionFixtures"

// The reference catalogue: every construct that refers to cells, moved by row and column inserts and deletes and
// by sheet deletes, renames and moves as Excel moves it, each saved through the gate and reverted to the source's
// bytes. The last test checks that every catalogue entry was exercised here.

const DATA =
	'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c></row>' +
	'<row r="2"><c r="A2"><v>4</v></c></row><row r="3"><c r="A3"><v>5</v></c></row><row r="4"><c r="A4"><v>6</v></c></row>' +
	'<row r="5"><c r="A5"><v>7</v></c></row></sheetData>'

function axisOp(type: "insert" | "delete", axis: "rows" | "cols", at: number, count: number) {
	return { kind: "axis" as const, target: "Data", shift: { type, axis, at, count } }
}

describe("formula text", () => {
	it("moves references into the edited sheet only", () => {
		const shift = new FormulaShift(axisOp("insert", "rows", 2, 3))

		expect(shift.shift("SUM(A1:A5)+A2+A3+$A$10", "Data")).toBe("SUM(A1:A8)+A2+A6+$A$13")
		expect(shift.shift("SUM(A1:A5)", "Other")).toBe("SUM(A1:A5)")
		expect(shift.shift("Data!A3+'Data'!B9+Other!A3", "Other")).toBe("Data!A6+'Data'!B12+Other!A3")
		// 3-D spans and other workbooks stay as written.
		expect(shift.shift("SUM(Data:Other!A3)+[1]Data!A3", "Data")).toBe("SUM(Data:Other!A3)+[1]Data!A3")
		expect(shift.shift("SUM(A:A)+SUM(3:4)", "Data")).toBe("SUM(A:A)+SUM(6:7)")
	})

	it("turns deleted references into #REF! and shrinks cut ranges", () => {
		const shift = new FormulaShift(axisOp("delete", "rows", 1, 2))

		expect(shift.shift("A2+A3+A4+SUM(A1:A5)+SUM(A2:A3)", "Data")).toBe("#REF!+#REF!+A2+SUM(A1:A3)+SUM(#REF!)")
		expect(shift.shift("Data!A2", "Other")).toBe("Data!#REF!")
	})

	it("moves anchored formulas to the new top-left cell", () => {
		const shift = new FormulaShift(axisOp("delete", "rows", 1, 1))

		// A2:A10 with A2>1, row 2 deleted: the new top-left is the old A3, whose formula is A3>1, now A2>1.
		expect(shift.shiftAnchored("A2>1", "Data", 1, 0)).toBe("A2>1")
	})

	it("keeps an anchored formula's references round the sheet's edge at their distance from the anchor", () => {
		const first = { row: 0, col: 0 }
		const below = new FormulaShift(axisOp("insert", "rows", 20, 1))
		const above = new FormulaShift(axisOp("insert", "rows", 0, 2))
		const deleted = new FormulaShift(axisOp("delete", "rows", 0, 1))

		expect(below.shiftAnchored("A1<>A1048576", "Data", 0, 0, first)).toBe("A1<>A1048576")
		expect(below.shiftAnchored("A1<>Data!A1048576", "Other", 0, 0, first)).toBe("A1<>Data!A1048576")
		// The anchor moves down, off the edge.
		expect(above.shiftAnchored("A1<>A1048576", "Data", 0, 0, first)).toBe("A3<>A2")
		expect(above.shiftAnchored("COUNTIF(A1048575:A1,A1)", "Data", 0, 0, first)).toBe("COUNTIF(A1:A3,A3)")
		// The first row goes, and the anchor is the row after it.
		expect(deleted.shiftAnchored("A1<>A1048576", "Data", 1, 0, first)).toBe("A1<>A1048576")
		expect(deleted.shiftAnchored("COUNTIF(A1048575:A1,A1)", "Data", 1, 0, first)).toBe("COUNTIF(A1048575:A1,A1)")
		expect(deleted.shiftAnchored("SUM($A$1:A1048576)+$B$9", "Data", 1, 0, first)).toBe("SUM($A$1:A1048576)+$B$8")
		// Columns alike, and cells shifted in a band across the reference alone.
		expect(new FormulaShift(axisOp("insert", "cols", 5, 1)).shiftAnchored("A1<>XFD1", "Data", 0, 0, first)).toBe("A1<>XFD1")

		const band = { ...axisOp("insert", "rows", 0, 1), shift: { ...axisOp("insert", "rows", 0, 1).shift, band: { start: 0, end: 0 } } }

		expect(new FormulaShift(band).shiftAnchored("A1<>A1048576", "Data", 0, 0, first)).toBe("A2<>A1")
	})

	it("keeps an anchored formula's range across the whole sheet whole when its first cell is deleted", () => {
		const first = { row: 0, col: 0 }
		const row = new FormulaShift(axisOp("delete", "rows", 0, 1))
		const second = new FormulaShift(axisOp("delete", "rows", 1, 1))

		expect(row.shiftAnchored("COUNTIF(A1:A1048576,A1)>1", "Data", 1, 0, first)).toBe("COUNTIF(A1:A1048575,A1)>1")
		expect(row.shiftAnchored("COUNTIF(1:1048576,A1)>1", "Data", 1, 0, first)).toBe("COUNTIF(1:1048575,A1)>1")
		expect(row.shiftAnchored("COUNTIF(Other!A1:A1048576,A1)>1", "Data", 1, 0, first)).toBe("COUNTIF(Other!A2:A1048576,A1)>1")
		expect(second.shiftAnchored("COUNTIF(A2:A1048576,A2)>1", "Data", 1, 0, { row: 1, col: 0 })).toBe("COUNTIF(A2:A1048575,A2)>1")
		expect(new FormulaShift(axisOp("delete", "cols", 0, 1)).shiftAnchored("COUNTIF(A1:XFD1,A1)>1", "Data", 0, 1, first)).toBe(
			"COUNTIF(A1:XFC1,A1)>1"
		)
	})

	it("moves an anchored formula's other references as any formula's", () => {
		const first = { row: 0, col: 0 }
		const above = new FormulaShift(axisOp("insert", "rows", 0, 1))

		// A range across the whole sheet does not wrap, nor do absolute references to its last rows.
		expect(above.shiftAnchored("COUNTIF(A1:A1048576,A1)", "Data", 0, 0, first)).toBe("COUNTIF(A2:A1048576,A2)")
		expect(above.shiftAnchored("A1=$A$1048575", "Data", 0, 0, first)).toBe("A2=$A$1048576")
		expect(above.shiftAnchored("A1=$A$1048576", "Data", 0, 0, first)).toBe("A2=#REF!")
		expect(new FormulaShift(axisOp("delete", "rows", 1, 1)).shiftAnchored("A5<>A2", "Data", 0, 0, { row: 4, col: 0 })).toBe("A4<>#REF!")
	})

	it("deletes, renames and moves sheets", () => {
		const order = ["Jan", "Feb", "Mar", "Apr"]
		const deleteFeb = new FormulaShift({ kind: "deleteSheet", target: "Feb", order })
		const deleteJan = new FormulaShift({ kind: "deleteSheet", target: "Jan", order })

		expect(deleteFeb.shift("Feb!A1+SUM(Feb!A1:B2)+Jan!A1", null)).toBe("#REF!A1+SUM(#REF!A1:B2)+Jan!A1")
		// Names that read as columns (JAN, MAR) are quoted.
		expect(deleteFeb.shift("SUM(Jan:Mar!A1)+SUM(Feb:Mar!A1)+SUM(Jan:Feb!A1)", null)).toBe("SUM(Jan:Mar!A1)+SUM('Mar'!A1)+SUM('Jan'!A1)")
		expect(deleteJan.shift("SUM(Jan:Apr!A1)+SUM(Jan:Jan!A1)", null)).toBe("SUM('Feb:Apr'!A1)+SUM(#REF!A1)")

		const rename = new FormulaShift({ kind: "renameSheet", target: "Feb", name: "Feb 2026" })

		expect(rename.shift("Feb!A1+SUM(Jan:Feb!A1)+'Feb'!B2", null)).toBe("'Feb 2026'!A1+SUM('Jan:Feb 2026'!A1)+'Feb 2026'!B2")

		const move = new FormulaShift({ kind: "moveSheet", order: ["Feb", "Mar", "Jan", "Apr"] })

		expect(move.shift("SUM(Jan:Mar!A1)+SUM(Feb:Apr!A1)", null)).toBe("SUM('Mar:Jan'!A1)+SUM(Feb:Apr!A1)")
	})

	it("breaks structured references to deleted tables and columns", () => {
		const tables = new Map([
			["T1", { deleted: false as const, columns: new Set(["B", "C D"]) }],
			["GONE", { deleted: true as const }]
		])

		expect(rewriteStructured("SUM(T1[A])+SUM(T1[B])+T1[[#This Row],[C D]]+Gone[x]+T1[[A]:[A]]", null, tables)).toBe(
			"SUM(T1[A])+SUM(#REF!)+#REF!+#REF!+T1[[A]:[A]]"
		)
		expect(rewriteStructured('[@B]*2&"T1[B]"+[1]Sheet!A1', "T1", tables)).toBe('#REF!*2&"T1[B]"+[1]Sheet!A1')
		expect(specifierColumns("[#Headers],[A]:[C]")).toEqual(["A", "C"])
		expect(specifierColumns("@[Col 'Name]")).toEqual(["Col Name"])
	})
})

describe("anchors", () => {
	const at = (index: number, offset = 0) => ({ index, offset })

	it("moves and sizes two-cell anchors", () => {
		const insert = { type: "insert" as const, axis: "rows" as const, at: 3, count: 2 }

		expect(shiftEdges(at(1), at(5, 10), "twoCell", insert)).toEqual({ from: at(1), to: at(7, 10) })
		expect(shiftEdges(at(3), at(5), "twoCell", insert)).toEqual({ from: at(5), to: at(7) })
		// The bottom edge on the boundary above the insert does not grow.
		expect(shiftEdges(at(1), at(3, 0), "twoCell", insert)).toEqual({ from: at(1), to: at(3, 0) })
		expect(shiftEdges(at(1), at(5), "oneCell", insert)).toEqual({ from: at(1), to: at(5) })
		expect(shiftEdges(at(4), at(6), "oneCell", insert)).toEqual({ from: at(6), to: at(8) })
		expect(shiftEdges(at(4), at(6), "absolute", insert)).toEqual({ from: at(4), to: at(6) })

		const remove = { type: "delete" as const, axis: "rows" as const, at: 2, count: 2 }

		expect(shiftEdges(at(1, 5), at(6, 5), "twoCell", remove)).toEqual({ from: at(1, 5), to: at(4, 5) })
		expect(shiftEdges(at(2, 5), at(3, 5), "twoCell", remove)).toEqual({ from: at(2), to: at(2) })
		expect(shiftVmlAnchor("1, 15, 2, 10, 3, 15, 6, 4", remove)).toBe("1, 15, 2, 0, 3, 15, 4, 4")
	})
})

describe("worksheet constructs", () => {
	it("moves cells, formulas, merges, the view, the dimension, formats, validations, links and names", async () => {
		const fixture: Fixture = {
			sheets: [
				{
					name: "Data",
					body:
						'<dimension ref="A1:C5"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/>' +
						'<selection pane="bottomLeft" activeCell="B3" sqref="B3:C4"/></sheetView></sheetViews>' +
						'<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="3"><c r="A3"><f>SUM(A1:A2)</f><v>1</v></c><c r="B3"><f t="shared" ref="B3:B5" si="0">A3*2</f><v>2</v></c></row>' +
						'<row r="4"><c r="B4"><f t="shared" si="0"/><v>0</v></c></row><row r="5"><c r="B5"><f t="shared" si="0"/><v>0</v></c></row></sheetData>' +
						'<mergeCells count="1"><mergeCell ref="A1:B2"/></mergeCells>' +
						'<conditionalFormatting sqref="A2:A5"><cfRule type="expression" priority="1"><formula>A2&gt;1</formula></cfRule></conditionalFormatting>' +
						'<dataValidations count="1"><dataValidation type="list" sqref="C3:C4"><formula1>$A$1:$A$3</formula1></dataValidation></dataValidations>' +
						'<hyperlinks><hyperlink ref="C5" location="Data!A2"/></hyperlinks>'
				},
				{ name: "Other", body: '<sheetData><row r="1"><c r="A1"><f>Data!A3+SUM(Data!A:A)</f><v>0</v></c></row></sheetData>' }
			],
			workbookTail:
				'<definedNames><definedName name="x">Data!$A$2:$A$4</definedName><definedName name="_xlnm.Print_Titles" localSheetId="0">Data!$1:$2</definedName></definedNames>'
		}
		const { sheet, files } = await edited(fixture, rows("insert", 1, 2), [
			"cells",
			"formulas",
			"merges",
			"sheetView",
			"dimension",
			"conditionalFormatting",
			"dataValidations",
			"hyperlinks",
			"definedNames"
		])

		expect(sheet).toContain('<dimension ref="A1:C7"/>')
		expect(sheet).toContain('<pane ySplit="4" topLeftCell="A5"')
		expect(sheet).toContain('<selection pane="bottomLeft" activeCell="B5" sqref="B5:C6"/>')
		expect(sheet).toContain('<c r="A5"><f>SUM(A1:A4)</f>')
		expect(sheet).toContain('<f t="shared" ref="B5:B7" si="0">A5*2</f>')
		expect(sheet).toContain('<mergeCell ref="A1:B4"/>')
		expect(sheet).toContain('<conditionalFormatting sqref="A4:A7"><cfRule type="expression" priority="1"><formula>A4&gt;1</formula>')
		expect(sheet).toContain("<formula1>$A$1:$A$5</formula1>")
		expect(sheet).toContain('<hyperlink ref="C7" location="Data!A4"/>')
		expect(files["xl/worksheets/sheet2.xml"]).toContain("<f>Data!A5+SUM(Data!A:A)</f>")
		expect(files["xl/workbook.xml"]).toContain('<definedName name="x">Data!$A$4:$A$6</definedName>')
		expect(files["xl/workbook.xml"]).toContain('localSheetId="0">Data!$1:$4</definedName>')
	})

	it("deletes rows: #REF!, shrinking ranges, constructs that go with their cells", async () => {
		const body =
			'<sheetData><row r="1"><c r="A1"><f>A3+SUM(A2:A4)+A2</f><v>1</v></c></row><row r="2"><c r="A2"><v>2</v></c></row>' +
			'<row r="3"><c r="A3"><v>3</v></c></row><row r="6"><c r="A6"><f>A3*2</f><v>6</v></c></row></sheetData>' +
			'<mergeCells count="2"><mergeCell ref="B2:C3"/><mergeCell ref="B5:C7"/></mergeCells>' +
			'<conditionalFormatting sqref="D2:D3 D5:D6"><cfRule type="expression" priority="1"><formula>D2&gt;$A$1</formula></cfRule></conditionalFormatting>' +
			'<hyperlinks><hyperlink ref="E2" location="A1"/><hyperlink ref="E6" location="A3"/></hyperlinks>'
		const { sheet } = await edited(sheetBody(body), rows("delete", 1, 3), [
			"cells",
			"formulas",
			"merges",
			"conditionalFormatting",
			"hyperlinks"
		])

		expect(sheet).toContain("<f>#REF!+SUM(#REF!)+#REF!</f>")
		expect(sheet).toContain('<c r="A3"><f>#REF!*2</f>')
		// B2:C3 gone; B5:C7 now B2:C4.
		expect(sheet).toContain('<mergeCells count="1"><mergeCell ref="B2:C4"/></mergeCells>')
		// D2:D3 gone, D5:D6 now D2:D3 and its top-left (once D5) reads D5's formula, D5>$A$1, as D2>$A$1.
		expect(sheet).toContain('<conditionalFormatting sqref="D2:D3"><cfRule type="expression" priority="1"><formula>D2&gt;$A$1</formula>')
		expect(sheet).toContain('<hyperlinks><hyperlink ref="E3" location="#REF!"/></hyperlinks>')
	})

	it("rewrites repeated sections together, in place of the first", async () => {
		const body =
			DATA +
			'<conditionalFormatting sqref="A1:A3"><cfRule type="expression" priority="1"><formula>A1&gt;1</formula></cfRule></conditionalFormatting>' +
			'<conditionalFormatting sqref="B2"><cfRule type="expression" priority="2"><formula>B2&gt;1</formula></cfRule></conditionalFormatting>' +
			'<conditionalFormatting sqref="C9"><cfRule type="expression" priority="3"><formula>C9&gt;1</formula></cfRule></conditionalFormatting>'
		const { sheet } = await edited(sheetBody(body), rows("delete", 1, 1), ["conditionalFormatting"])

		expect(sheet).toContain(
			'</sheetData><conditionalFormatting sqref="A1:A2"><cfRule type="expression" priority="1"><formula>A1&gt;1</formula></cfRule></conditionalFormatting>' +
				'<conditionalFormatting sqref="C8"><cfRule type="expression" priority="3"><formula>C8&gt;1</formula></cfRule></conditionalFormatting></worksheet>'
		)
	})

	it("keeps shared formulas shared where every member still reads as the master moved, unshares the rest", async () => {
		// B5:B8 share A2 (each the cell three rows up); an insert at row 4 moves every member but only the
		// references from row 4 on.
		const body =
			'<sheetData><row r="5"><c r="B5"><f t="shared" ref="B5:B8" si="0">A2</f><v>0</v></c></row><row r="6"><c r="B6"><f t="shared" si="0"/><v>0</v></c></row>' +
			'<row r="7"><c r="B7"><f t="shared" si="0"/><v>0</v></c></row><row r="8"><c r="B8"><f t="shared" si="0"/><v>0</v></c></row>' +
			'<row r="9"><c r="D9"><f t="shared" ref="D9:D11" si="1">D1+$A$1</f><v>0</v></c></row><row r="10"><c r="D10"><f t="shared" si="1"/><v>0</v></c></row>' +
			'<row r="11"><c r="D11"><f t="shared" si="1"/><v>0</v></c></row></sheetData>'
		const { sheet } = await edited(sheetBody(body), rows("insert", 3, 1), ["sharedFormulas"])

		expect(sheet).toContain('<c r="B6"><f t="shared" ref="B6:B7" si="0">A2</f>')
		expect(sheet).toContain('<c r="B7"><f t="shared" si="0"/>')
		expect(sheet).toContain('<c r="B8"><f>A5</f>')
		expect(sheet).toContain('<c r="B9"><f>A6</f>')
		// D9:D11 read D1:D3 and $A$1, all above: the group moves as one.
		expect(sheet).toContain('<c r="D10"><f t="shared" ref="D10:D12" si="1">D1+$A$1</f>')

		// The master's row deleted: the others keep their texts as formulas of their own.
		const masterGone = await edited(sheetBody(body), rows("delete", 4, 1), ["sharedFormulas"])

		expect(masterGone.sheet).toContain('<c r="B5"><f>A3</f>')
		expect(masterGone.sheet).toContain('<c r="B6"><f>A4</f>')
		expect(masterGone.sheet).toContain('<c r="B7"><f>#REF!</f>')
	})

	it("refuses to cut an array formula, moves a whole one and a data table's inputs", async () => {
		const array = '<sheetData><row r="2"><c r="A2"><f t="array" ref="A2:A4">B2:B4*2</f><v>0</v></c></row></sheetData>'

		expect(await refused(sheetBody(array), rows("insert", 2), "formulas")).toEqual({ reason: "arrayFormula", detail: "array formula" })
		expect(await refused(sheetBody(array), rows("delete", 2), "formulas")).toEqual({ reason: "arrayFormula", detail: "array formula" })

		const { sheet } = await edited(sheetBody(array), rows("insert", 0, 2), ["formulas"])

		expect(sheet).toContain('<c r="A4"><f t="array" ref="A4:A6">B4:B6*2</f>')

		const table =
			'<sheetData><row r="3"><c r="C3"><f t="dataTable" ref="C3:C5" dt2D="0" dtr="0" r1="A1"/><v>0</v></c></row></sheetData>'
		const moved = await edited(sheetBody(table), rows("insert", 0, 1), ["formulas"])

		expect(moved.sheet).toContain('ref="C4:C6"')
		expect(moved.sheet).toContain('r1="A2"')
	})

	it("widens column ranges for columns inserted inside them", async () => {
		const body = '<cols><col min="2" max="4" width="20" customWidth="1"/><col min="6" max="6" width="5" customWidth="1"/></cols>' + DATA
		const { sheet } = await edited(sheetBody(body), cols("insert", 2, 2), ["cols", "cells"])

		expect(sheet).toContain('<col min="2" max="6" width="20" customWidth="1"/><col min="8" max="8" width="5" customWidth="1"/>')

		const removed = await edited(sheetBody(body), cols("delete", 1, 4), ["cols"])

		expect(removed.sheet).toContain('<cols><col min="2" max="2" width="5" customWidth="1"/></cols>')
	})

	it("moves page breaks and drops those of deleted rows", async () => {
		const body = `${DATA}<rowBreaks count="2" manualBreakCount="2"><brk id="2" max="16383" man="1"/><brk id="4" max="16383" man="1"/></rowBreaks><colBreaks count="1" manualBreakCount="1"><brk id="3" max="1048575" man="1"/></colBreaks>`
		const inserted = await edited(sheetBody(body), rows("insert", 1, 2), ["breaks"])

		expect(inserted.sheet).toContain('<brk id="4" max="16383" man="1"/><brk id="6" max="16383" man="1"/>')

		const deleted = await edited(sheetBody(body), rows("delete", 2, 1), ["breaks"])

		expect(deleted.sheet).toContain('<rowBreaks count="1" manualBreakCount="1"><brk id="3" max="16383" man="1"/></rowBreaks>')

		const columns = await edited(sheetBody(body), cols("insert", 0, 1), ["breaks"])

		expect(columns.sheet).toContain('<colBreaks count="1" manualBreakCount="1"><brk id="4" max="1048575" man="1"/></colBreaks>')
	})

	it("moves the autofilter, its filter columns and sort state", async () => {
		const body =
			DATA +
			'<autoFilter ref="A1:D5"><filterColumn colId="1"><filters><filter val="2"/></filters></filterColumn><filterColumn colId="3"><filters><filter val="x"/></filters></filterColumn>' +
			'<sortState ref="A2:D5"><sortCondition ref="D2:D5"/></sortState></autoFilter>'
		const { sheet } = await edited(sheetBody(body), cols("delete", 1, 1), ["autoFilter"])

		// Column B (filter 1) is gone; D (filter 3) is now C (filter 2).
		expect(sheet).toContain(
			'<autoFilter ref="A1:C5"><filterColumn colId="2"><filters><filter val="x"/></filters></filterColumn><sortState ref="A2:C5"><sortCondition ref="C2:C5"/>'
		)

		const inserted = await edited(sheetBody(body), cols("insert", 0, 1), ["autoFilter"])

		expect(inserted.sheet).toContain('<autoFilter ref="B1:E5"><filterColumn colId="1">')
	})

	it("moves the sheet's sort state, ignored errors and protected ranges", async () => {
		const body =
			'<sheetData/><sheetProtection sheet="1"/><protectedRanges><protectedRange name="r" sqref="B2:B4"/><protectedRange name="s" sqref="C9"/></protectedRanges>' +
			'<sortState ref="A2:C6"><sortCondition ref="B2:B6"/></sortState><ignoredErrors><ignoredError sqref="A3:A9" numberStoredAsText="1"/><ignoredError sqref="C9" formula="1"/></ignoredErrors>'
		const { sheet } = await edited(sheetBody(body), rows("delete", 8, 1), ["protectedRanges", "ignoredErrors"])

		expect(sheet).toContain('<protectedRanges><protectedRange name="r" sqref="B2:B4"/></protectedRanges>')
		expect(sheet).toContain('<ignoredErrors><ignoredError sqref="A3:A8" numberStoredAsText="1"/></ignoredErrors>')

		const sorted = await edited(sheetBody(body), rows("insert", 0, 1), ["sortState", "protectedRanges", "ignoredErrors"])

		expect(sorted.sheet).toContain('<sortState ref="A3:C7"><sortCondition ref="B3:B7"/></sortState>')
	})

	it("moves conditional formats, validations and sparklines of the x14 extension", async () => {
		const body =
			DATA +
			`<extLst><ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" xmlns:x14="${X14}"><x14:conditionalFormattings><x14:conditionalFormatting xmlns:xm="${XM}">` +
			'<x14:cfRule type="expression" priority="2" id="{1}"><xm:f>A2&gt;Data!$B$1</xm:f></x14:cfRule><xm:sqref>A2:A4</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings></ext>' +
			`<ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}" xmlns:x14="${X14}"><x14:dataValidations count="1" xmlns:xm="${XM}"><x14:dataValidation type="list"><x14:formula1><xm:f>Data!$C$1:$C$3</xm:f></x14:formula1><xm:sqref>B2:B3</xm:sqref></x14:dataValidation></x14:dataValidations></ext>` +
			`<ext uri="{05C60535-1F16-4fd2-B633-F4F36F0B64E0}" xmlns:x14="${X14}"><x14:sparklineGroups xmlns:xm="${XM}"><x14:sparklineGroup><x14:sparklines>` +
			"<x14:sparkline><xm:f>Data!A1:C1</xm:f><xm:sqref>D1</xm:sqref></x14:sparkline><x14:sparkline><xm:f>Data!A2:C2</xm:f><xm:sqref>D2</xm:sqref></x14:sparkline>" +
			"</x14:sparklines></x14:sparklineGroup></x14:sparklineGroups></ext></extLst>"
		const { sheet } = await edited(sheetBody(body), rows("insert", 0, 1), [
			"conditionalFormattingX14",
			"dataValidationsX14",
			"sparklines"
		])

		expect(sheet).toContain("<xm:f>A3&gt;Data!$B$2</xm:f></x14:cfRule><xm:sqref>A3:A5</xm:sqref>")
		expect(sheet).toContain("<xm:f>Data!$C$2:$C$4</xm:f></x14:formula1><xm:sqref>B3:B4</xm:sqref>")
		expect(sheet).toContain("<xm:f>Data!A2:C2</xm:f><xm:sqref>D2</xm:sqref>")

		const deleted = await edited(sheetBody(body), rows("delete", 1, 1), ["sparklines", "dataValidationsX14"])

		expect(deleted.sheet).toContain(
			"<x14:sparklines><x14:sparkline><xm:f>Data!A1:C1</xm:f><xm:sqref>D1</xm:sqref></x14:sparkline></x14:sparklines>"
		)
		expect(deleted.sheet).toContain("<xm:f>Data!$C$1:$C$2</xm:f></x14:formula1><xm:sqref>B2</xm:sqref>")
	})

	it("refuses extensions and sections it does not know", async () => {
		const unknownExt = `${DATA}<extLst><ext uri="{00000000-0000-0000-0000-000000000000}"><x:thing xmlns:x="urn:x" ref="A1"/></ext></extLst>`

		expect(await refused(sheetBody(unknownExt), rows("insert", 0))).toEqual({
			reason: "structureLocked",
			detail: "extension {00000000-0000-0000-0000-000000000000}"
		})
		expect(await refused(sheetBody(`${DATA}<odd/>`), rows("insert", 0))).toEqual({ reason: "structureLocked", detail: "section odd" })
		// An extension that holds no reference to cells does not stop the edit.
		await edited(sheetBody(`${DATA}<extLst><ext uri="{64002731-A6B0-56B0-2670-7721B7C09600}"><x/></ext></extLst>`), rows("insert", 0))
	})

	it("moves custom views, scenarios, consolidation sources, watches, smart tags and published items", async () => {
		const body =
			DATA +
			'<scenarios current="0" sqref="B2:B3"><scenario name="s" count="1"><inputCells r="B2" val="1"/></scenario></scenarios>' +
			'<dataConsolidate><dataRefs count="1"><dataRef ref="A2:A5" sheet="Data"/></dataRefs></dataConsolidate>' +
			'<customSheetViews><customSheetView guid="{1}" topLeftCell="A2"><pane ySplit="1" topLeftCell="A3" state="frozen"/><selection activeCell="A4" sqref="A4"/>' +
			'<rowBreaks count="1" manualBreakCount="1"><brk id="3" max="16383" man="1"/></rowBreaks><autoFilter ref="A1:B5"/></customSheetView></customSheetViews>' +
			'<cellWatches><cellWatch r="A3"/></cellWatches><smartTags><cellSmartTags r="A4"><cellSmartTag type="0"/></cellSmartTags></smartTags>' +
			'<webPublishItems count="1"><webPublishItem id="1" divId="d" sourceType="range" sourceRef="A1:B4" destinationFile="x.htm"/></webPublishItems>'
		const { sheet } = await edited(sheetBody(body), rows("insert", 0, 1), [
			"scenarios",
			"dataConsolidate",
			"customSheetViews",
			"cellWatches",
			"smartTags",
			"webPublishItems"
		])

		expect(sheet).toContain('<scenarios current="0" sqref="B3:B4"><scenario name="s" count="1"><inputCells r="B3" val="1"/>')
		expect(sheet).toContain('<dataRef ref="A3:A6" sheet="Data"/>')
		// The frozen row (row 2, counted from the view's topLeftCell) moves down with the rows inserted above it.
		expect(sheet).toContain(
			'<customSheetView guid="{1}" topLeftCell="A3"><pane ySplit="1" topLeftCell="A4" state="frozen"/><selection activeCell="A5" sqref="A5"/>'
		)
		expect(sheet).toContain('<brk id="4" max="16383" man="1"/></rowBreaks><autoFilter ref="A2:B6"/>')
		expect(sheet).toContain('<cellWatch r="A4"/>')
		expect(sheet).toContain('<cellSmartTags r="A5">')
		expect(sheet).toContain('sourceRef="A2:B5"')

		const renamed = await edited(
			sheetBody(body),
			workbook => ({ kind: "renameSheet", sheet: workbook.sheets[0]?.id ?? 0, name: "Data 2" }),
			["dataConsolidate"]
		)

		expect(renamed.sheet).toContain('<dataRef ref="A2:A5" sheet="Data 2"/>')
	})

	describe("views' panes", () => {
		const viewsOf = async (view: string, edit: RefEdit): Promise<string> => {
			const { sheet } = await edited(
				sheetBody(`<sheetViews><sheetView workbookViewId="0">${view}</sheetView></sheetViews>${DATA}`),
				edit,
				["sheetView"]
			)

			return /<sheetView workbookViewId="0">(.*)<\/sheetView>/s.exec(sheet)?.[1] ?? ""
		}
		const pane = (attributes: string): string => `<pane ${attributes} state="frozen"/>`
		const ROW = pane('ySplit="1" topLeftCell="A2" activePane="bottomLeft"')
		const COL = pane('xSplit="1" topLeftCell="B1" activePane="topRight"')
		const BOTH = pane('xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight"')
		const BOTH_SELECTIONS =
			'<selection pane="topRight"/><selection pane="bottomLeft"/><selection pane="bottomRight" activeCell="C5" sqref="C5:D6"/>'

		it("shows rows and columns inserted at a scrolling pane's first cell", async () => {
			expect(await viewsOf(`${ROW}<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>`, rows("insert", 1, 3))).toBe(
				`${ROW}<selection pane="bottomLeft" activeCell="A5" sqref="A5"/>`
			)
			expect(await viewsOf(`${COL}<selection pane="topRight" activeCell="B1" sqref="B1"/>`, cols("insert", 1))).toBe(
				`${COL}<selection pane="topRight" activeCell="C1" sqref="C1"/>`
			)
			// In the frozen rows, or above the pane's first: moved.
			expect(await viewsOf(`${ROW}<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>`, rows("insert", 0))).toContain(
				'<pane ySplit="2" topLeftCell="A3"'
			)
			expect(
				await viewsOf(
					'<pane ySplit="1500" topLeftCell="A9" activePane="bottomLeft"/><selection activeCell="A9"/>',
					rows("insert", 8)
				)
			).toContain('<pane ySplit="1500" topLeftCell="A9"')
			expect(
				await viewsOf(
					'<pane ySplit="1500" topLeftCell="A9" activePane="bottomLeft"/><selection activeCell="A9"/>',
					rows("insert", 7)
				)
			).toContain('<pane ySplit="1500" topLeftCell="A10"')
		})

		it("keeps the active selection of a pane whose frozen rows or columns are deleted", async () => {
			expect(await viewsOf(`${ROW}<selection pane="bottomLeft" activeCell="A5" sqref="A5:B6"/>`, rows("delete", 0))).toBe(
				'<selection activeCell="A4" sqref="A4:B5"/>'
			)
			expect(await viewsOf(`${COL}<selection pane="topRight" activeCell="C1" sqref="C1"/>`, cols("delete", 0))).toBe(
				'<selection activeCell="B1" sqref="B1"/>'
			)
			// The top-left pane's own selection gives way to it.
			expect(
				await viewsOf(
					`${ROW}<selection activeCell="A1" sqref="A1"/><selection pane="bottomLeft" activeCell="A5" sqref="A5"/>`,
					rows("delete", 0)
				)
			).toBe('<selection activeCell="A4" sqref="A4"/>')
			// An active pane without a selection: the one the reader takes, the first.
			expect(
				await viewsOf(
					`${pane('ySplit="1" topLeftCell="A2"')}<selection pane="bottomLeft" activeCell="A5" sqref="A5"/>`,
					rows("delete", 0)
				)
			).toBe('<selection activeCell="A4" sqref="A4"/>')
		})

		it("leaves only the panes of the split that is left", async () => {
			expect(await viewsOf(BOTH + BOTH_SELECTIONS, rows("delete", 0))).toBe(
				`${COL}<selection pane="topRight" activeCell="C4" sqref="C4:D5"/>`
			)
			expect(await viewsOf(BOTH + BOTH_SELECTIONS, cols("delete", 0))).toBe(
				`${ROW}<selection pane="bottomLeft" activeCell="B5" sqref="B5:C6"/>`
			)
			// An active pane that stays keeps its selection.
			expect(
				await viewsOf(
					`${BOTH.replace("bottomRight", "topRight")}<selection activeCell="A1" sqref="A1"/><selection pane="topRight" activeCell="C1" sqref="C1"/><selection pane="bottomRight" activeCell="C5" sqref="C5"/>`,
					rows("delete", 0)
				)
			).toBe(`${COL}<selection activeCell="A1" sqref="A1"/><selection pane="topRight" activeCell="C1" sqref="C1"/>`)
		})

		it("does the same in custom views, and leaves panes no split of which goes as written", async () => {
			const custom = (view: string): Fixture =>
				sheetBody(`${DATA}<customSheetViews><customSheetView guid="{1}">${view}</customSheetView></customSheetViews>`)

			expect((await edited(custom(BOTH + BOTH_SELECTIONS), rows("delete", 0), ["customSheetViews"])).sheet).toContain(
				`<customSheetView guid="{1}">${COL}<selection pane="topRight" activeCell="C4" sqref="C4:D5"/></customSheetView>`
			)
			expect(
				(await edited(custom(`${ROW}<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>`), rows("insert", 1))).sheet
			).toContain(`${ROW}<selection pane="bottomLeft" activeCell="A3" sqref="A3"/>`)

			const two = pane('ySplit="2" topLeftCell="A3" activePane="bottomRight"')

			expect(await viewsOf(`${two}<selection pane="topRight" activeCell="A5" sqref="A5"/>`, rows("delete", 0))).toBe(
				`${two.replace('ySplit="2" topLeftCell="A3"', 'ySplit="1" topLeftCell="A2"')}<selection pane="topRight" activeCell="A4" sqref="A4"/>`
			)
		})
	})

	it("moves controls' anchors and linked cells", async () => {
		const xdr = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
		const body =
			DATA +
			`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice Requires="x14"><controls><mc:AlternateContent><mc:Choice Requires="x14"><control shapeId="1025" r:id="rId1" name="Check 1">` +
			`<controlPr defaultSize="0" linkedCell="$A$3" listFillRange="Data!$B$2:$B$4"><anchor moveWithCells="1" sizeWithCells="1"><from><xdr:col xmlns:xdr="${xdr}">1</xdr:col><xdr:colOff xmlns:xdr="${xdr}">0</xdr:colOff><xdr:row xmlns:xdr="${xdr}">2</xdr:row><xdr:rowOff xmlns:xdr="${xdr}">0</xdr:rowOff></from>` +
			`<to><xdr:col xmlns:xdr="${xdr}">2</xdr:col><xdr:colOff xmlns:xdr="${xdr}">0</xdr:colOff><xdr:row xmlns:xdr="${xdr}">3</xdr:row><xdr:rowOff xmlns:xdr="${xdr}">5</xdr:rowOff></to></anchor></controlPr></control></mc:Choice></mc:AlternateContent></controls></mc:Choice></mc:AlternateContent>`
		const fixture: Fixture = {
			sheets: [{ name: "Data", body, rels: relationship("rId1", "ctrlProp", "../ctrlProps/ctrlProp1.xml") }],
			parts: {
				"xl/ctrlProps/ctrlProp1.xml": {
					text: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<formControlPr xmlns="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" objectType="CheckBox" fmlaLink="$A$3"/>',
					type: TYPES.controlProperties
				}
			}
		}
		const { sheet, files } = await edited(fixture, rows("insert", 0, 2), ["controls", "formControls"])

		expect(sheet).toContain('linkedCell="$A$5" listFillRange="Data!$B$4:$B$6"')
		expect(sheet).toMatch(/<from><xdr:col[^>]*>1<\/xdr:col><xdr:colOff[^>]*>0<\/xdr:colOff><xdr:row[^>]*>4<\/xdr:row>/)
		expect(sheet).toMatch(/<to><xdr:col[^>]*>2<\/xdr:col><xdr:colOff[^>]*>0<\/xdr:colOff><xdr:row[^>]*>5<\/xdr:row>/)
		expect(files["xl/ctrlProps/ctrlProp1.xml"]).toContain('fmlaLink="$A$5"')
	})

	it("refuses an insert that would push cells off the sheet", async () => {
		expect(
			await refused(sheetBody('<sheetData><row r="1048576"><c r="A1048576"><v>1</v></c></row></sheetData>'), rows("insert", 0))
		).toEqual({
			reason: "tooLarge",
			detail: "cells"
		})
	})
})

describe("names", () => {
	it("refuses a workbook name with a reference to no sheet", async () => {
		const fixture: Fixture = {
			...sheetBody(DATA),
			workbookTail: '<definedNames><definedName name="rel">A1+1</definedName></definedNames>'
		}

		expect(await refused(fixture, rows("insert", 0), "definedNames")).toEqual({
			reason: "structureLocked",
			detail: "definedNames: rel"
		})
	})

	it("drops a deleted sheet's local names and breaks references to it", async () => {
		const fixture: Fixture = {
			sheets: [
				{ name: "Data", body: DATA },
				{ name: "Other", body: '<sheetData><row r="1"><c r="A1"><f>Data!A1+SUM(Data:Other!B2)</f><v>0</v></c></row></sheetData>' },
				{ name: "Last", body: "<sheetData/>" }
			],
			workbookTail:
				'<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">Data!$A$1:$C$5</definedName><definedName name="g">Data!$B$2</definedName></definedNames>'
		}
		const { files } = await edited(fixture, { kind: "deleteSheet", sheet: 0 }, ["definedNames", "formulas"])

		expect(files["xl/workbook.xml"]).toContain('<definedNames><definedName name="g">#REF!$B$2</definedName></definedNames>')
		expect(files["xl/worksheets/sheet2.xml"]).toContain("<f>#REF!A1+SUM(Other!B2)</f>")
	})

	it("keeps a rewritten name's other attributes", async () => {
		const fixture: Fixture = {
			...sheetBody(DATA),
			workbookTail:
				'<definedNames><definedName name="g" comment="the input" description="d" function="1" vbProcedure="1" xlm="1" functionGroupId="14" shortcutKey="g" publishToServer="1">Data!$B$2</definedName></definedNames>'
		}
		const { files } = await edited(fixture, rows("insert", 0), ["definedNames"])

		expect(files["xl/workbook.xml"]).toContain(
			'<definedName name="g" comment="the input" description="d" function="1" vbProcedure="1" xlm="1" functionGroupId="14" shortcutKey="g" publishToServer="1">Data!$B$3</definedName>'
		)
	})
})

const xdr = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
const A = "http://schemas.openxmlformats.org/drawingml/2006/main"
const C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

function marker(name: string, col: number, row: number, rowOff = 0): string {
	return `<xdr:${name}><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>${rowOff}</xdr:rowOff></xdr:${name}>`
}

const DRAWING =
	`${DECLARATION}<xdr:wsDr xmlns:xdr="${xdr}" xmlns:a="${A}" xmlns:r="${R}">` +
	`<xdr:twoCellAnchor>${marker("from", 1, 1)}${marker("to", 3, 4, 10)}<xdr:sp macro="" textlink="$A$3"><xdr:nvSpPr><xdr:cNvPr id="2" name="s"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr/></xdr:sp><xdr:clientData/></xdr:twoCellAnchor>` +
	`<xdr:twoCellAnchor editAs="oneCell">${marker("from", 1, 6)}${marker("to", 3, 8)}<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="3" name="c"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm/><a:graphic><a:graphicData uri="${C}"><c:chart xmlns:c="${C}" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>` +
	'<xdr:absoluteAnchor><xdr:pos x="0" y="0"/><xdr:ext cx="10" cy="10"/><xdr:sp macro=""><xdr:nvSpPr><xdr:cNvPr id="4" name="t"/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr/></xdr:sp><xdr:clientData/></xdr:absoluteAnchor></xdr:wsDr>'
const CHART =
	`${DECLARATION}<c:chartSpace xmlns:c="${C}" xmlns:a="${A}"><c:chart><c:plotArea><c:barChart><c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:strRef><c:f>Data!$A$1</c:f></c:strRef></c:tx>` +
	"<c:cat><c:strRef><c:f>Data!$A$2:$A$5</c:f></c:strRef></c:cat><c:val><c:numRef><c:f>(Data!$B$2:$B$3,Data!$B$5)</c:f></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>"

const OBJECTS: Fixture = {
	sheets: [
		{
			name: "Data",
			body: `${DATA}<drawing r:id="rId1"/>`,
			rels: relationship("rId1", "drawing", "../drawings/drawing1.xml")
		}
	],
	parts: {
		"xl/drawings/drawing1.xml": { text: DRAWING, type: TYPES.drawing },
		"xl/drawings/_rels/drawing1.xml.rels": {
			text: rels(relationship("rId1", "chart", "../charts/chart1.xml")),
			type: TYPES.relationships
		},
		"xl/charts/chart1.xml": { text: CHART, type: TYPES.chart }
	}
}

describe("drawings and charts", () => {
	it("moves anchors, text links and chart series formulas", async () => {
		const { files } = await edited(OBJECTS, rows("insert", 2, 2), ["drawingAnchors", "drawingTextLinks", "chartFormulas"])
		const drawing = files["xl/drawings/drawing1.xml"] ?? ""

		// The shape (two-cell) grows over the insert; the chart (one-cell) starts below it and moves; the absolute one stays.
		expect(drawing).toContain(`${marker("from", 1, 1)}${marker("to", 3, 6, 10)}`)
		expect(drawing).toContain('textlink="$A$5"')
		expect(drawing).toContain(`${marker("from", 1, 8)}${marker("to", 3, 10)}`)
		expect(drawing).toContain('<xdr:absoluteAnchor><xdr:pos x="0" y="0"/>')
		expect(files["xl/charts/chart1.xml"]).toContain("<c:f>Data!$A$2:$A$7</c:f>")
		expect(files["xl/charts/chart1.xml"]).toContain("<c:f>(Data!$B$2:$B$5,Data!$B$7)</c:f>")
	})

	it("breaks chart formulas into a deleted sheet", async () => {
		const fixture: Fixture = { ...OBJECTS, sheets: [{ name: "Chart", body: "<sheetData/>" }, ...OBJECTS.sheets] }
		const { files } = await edited(fixture, workbook => ({ kind: "deleteSheet", sheet: workbook.sheets[1]?.id ?? 1 }), [
			"chartFormulas"
		])

		expect(files["xl/charts/chart1.xml"]).toContain("<c:f>#REF!$A$2:$A$5</c:f>")
	})
})

const COMMENTS: Fixture = {
	sheets: [
		{
			name: "Data",
			body: `${DATA}<legacyDrawing r:id="rId2"/>`,
			rels:
				relationship("rId1", "comments", "../comments1.xml") +
				relationship("rId2", "vmlDrawing", "../drawings/vmlDrawing1.vml") +
				'<Relationship Id="rId3" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../threadedComments/threadedComment1.xml"/>'
		}
	],
	parts: {
		"xl/comments1.xml": {
			text: `${DECLARATION}<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>a</author></authors><commentList><comment ref="B2" authorId="0"><text><t>one</t></text></comment><comment ref="B4" authorId="0"><text><t>two</t></text></comment></commentList></comments>`,
			type: TYPES.comments
		},
		"xl/drawings/vmlDrawing1.vml": {
			text:
				'<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">' +
				'<v:shape id="_x0000_s1" type="#_x0000_t202"><x:ClientData ObjectType="Note"><x:Anchor>2, 15, 0, 10, 4, 15, 4, 4</x:Anchor><x:Row>1</x:Row><x:Column>1</x:Column></x:ClientData></v:shape>' +
				'<v:shape id="_x0000_s2" type="#_x0000_t202"><x:ClientData ObjectType="Note"><x:Anchor>2, 15, 2, 10, 4, 15, 6, 4</x:Anchor><x:Row>3</x:Row><x:Column>1</x:Column></x:ClientData></v:shape>' +
				'<v:shape id="_x0000_s3" type="#_x0000_t201"><x:ClientData ObjectType="Checkbox"><x:Anchor>5, 0, 5, 0, 6, 0, 6, 0</x:Anchor><x:FmlaLink>$A$5</x:FmlaLink></x:ClientData></v:shape></xml>',
			type: TYPES.vml
		},
		"xl/threadedComments/threadedComment1.xml": {
			text: `${DECLARATION}<ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"><threadedComment ref="B2" dT="2026-01-01T00:00:00.00" personId="{1}" id="{2}"><text>one</text></threadedComment><threadedComment ref="B4" dT="2026-01-01T00:00:00.00" personId="{1}" id="{3}"><text>two</text></threadedComment></ThreadedComments>`,
			type: TYPES.threaded
		}
	}
}

describe("comments", () => {
	it("moves notes, their shapes and threads; those of deleted cells go", async () => {
		const { files } = await edited(COMMENTS, rows("delete", 1, 1), ["comments", "commentShapes", "threadedComments"])

		expect(files["xl/comments1.xml"]).toContain('<commentList><comment ref="B3" authorId="0"><text><t>two</t>')
		expect(files["xl/comments1.xml"]).not.toContain(">one<")
		expect(files["xl/drawings/vmlDrawing1.vml"]).not.toContain("_x0000_s1")
		expect(files["xl/drawings/vmlDrawing1.vml"]).toContain("<x:Anchor>2, 15, 1, 10, 4, 15, 5, 4</x:Anchor><x:Row>2</x:Row>")
		expect(files["xl/drawings/vmlDrawing1.vml"]).toContain("<x:FmlaLink>$A$4</x:FmlaLink>")
		expect(files["xl/threadedComments/threadedComment1.xml"]).toContain('<threadedComment ref="B3"')
		expect(files["xl/threadedComments/threadedComment1.xml"]).not.toContain('ref="B2"')
	})
})

function tableXml(ref: string, columns: string[], extra = "", options = ""): string {
	return (
		`${DECLARATION}<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="T1" displayName="T1" ref="${ref}"${options}>` +
		`<autoFilter ref="${ref}"/><tableColumns count="${columns.length}">${columns.join("")}</tableColumns><tableStyleInfo name="TableStyleMedium2" showRowStripes="1"/>${extra}</table>`
	)
}

const TABLE_DATA =
	'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>A</t></is></c><c r="B1" t="inlineStr"><is><t>B</t></is></c><c r="C1" t="inlineStr"><is><t>C</t></is></c></row>' +
	'<row r="2"><c r="A2"><v>1</v></c><c r="B2"><v>2</v></c><c r="C2"><f>T1[[#This Row],[A]]+T1[[#This Row],[B]]</f><v>3</v></c></row>' +
	'<row r="3"><c r="A3"><v>4</v></c><c r="B3"><v>5</v></c><c r="C3"><f>T1[[#This Row],[A]]+T1[[#This Row],[B]]</f><v>9</v></c></row>' +
	'<row r="5"><c r="E5"><f>SUM(T1[B])+SUM(T1[C])</f><v>0</v></c></row></sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts>'

function tables(table: string, sharedStrings?: string): Fixture {
	return {
		sheets: [{ name: "Data", body: TABLE_DATA, rels: relationship("rId1", "table", "../tables/table1.xml") }],
		...(sharedStrings !== undefined && { sharedStrings }),
		parts: { "xl/tables/table1.xml": { text: table, type: TYPES.table } }
	}
}

const COLUMNS = [
	'<tableColumn id="1" name="A"/>',
	'<tableColumn id="2" name="B"/>',
	'<tableColumn id="3" name="C"><calculatedColumnFormula>T1[[#This Row],[A]]+T1[[#This Row],[B]]</calculatedColumnFormula></tableColumn>'
]

describe("tables", () => {
	it("are not written by an edit elsewhere that does not reach them", async () => {
		const fixture: Fixture = {
			sheets: [
				{ name: "Other", body: DATA },
				{ name: "Data", body: TABLE_DATA, rels: relationship("rId1", "table", "../tables/table1.xml") }
			],
			parts: { "xl/tables/table1.xml": { text: tableXml("A1:C3", COLUMNS), type: TYPES.table } }
		}

		for (const edit of [rows("insert", 0, 1), { kind: "renameSheet" as const, sheet: 0, name: "Renamed" }]) {
			const workbook = await openWorkbook(buildFixture(fixture))

			for (const entry of workbook.sheets) await workbook.load(entry.id)

			const result = await planRefEdit(workbook, edit)

			if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.refusal)}`)

			result.plan.apply()

			expect([...workbook.changes.parts.keys()]).not.toContain("xl/tables/table1.xml")
		}
	})

	it("grow with rows inserted inside and move with rows inserted above", async () => {
		const grown = await edited(tables(tableXml("A1:C3", COLUMNS)), rows("insert", 2, 1), ["tables"])

		expect(grown.files["xl/tables/table1.xml"]).toContain('ref="A1:C4"><autoFilter ref="A1:C4"/>')

		const moved = await edited(tables(tableXml("A1:C3", COLUMNS)), rows("insert", 0, 2), ["tables"])

		expect(moved.files["xl/tables/table1.xml"]).toContain('ref="A3:C5"><autoFilter ref="A3:C5"/>')
	})

	it("get a new named column, with its header cell, for a column inserted inside", async () => {
		const { files, sheet } = await edited(
			tables(tableXml("A1:C3", COLUMNS)),
			cols("insert", 1, 1),
			["tables", "tableColumns", "cells"],
			["xl/sharedStrings.xml"]
		)

		expect(files["xl/tables/table1.xml"]).toContain(
			'<tableColumns count="4"><tableColumn id="1" name="A"/><tableColumn id="4" name="Column1"/><tableColumn id="2" name="B"/>'
		)
		expect(files["xl/tables/table1.xml"]).toContain('ref="A1:D3"')
		// The header cell names the column, through the shared strings.
		expect(sheet).toMatch(/<c r="B1" t="s"><v>(\d+)<\/v><\/c>/)
		expect(files["xl/sharedStrings.xml"]).toContain("<t>Column1</t>")
	})

	it("lose a deleted column, and references to it break", async () => {
		const { files, sheet } = await edited(tables(tableXml("A1:C3", COLUMNS)), cols("delete", 1, 1), [
			"tableColumns",
			"structuredReferences"
		])

		expect(files["xl/tables/table1.xml"]).toContain(
			'<tableColumns count="2"><tableColumn id="1" name="A"/><tableColumn id="3" name="C"><calculatedColumnFormula>T1[[#This Row],[A]]+#REF!</calculatedColumnFormula>'
		)
		expect(sheet).toContain("<f>T1[[#This Row],[A]]+#REF!</f>")
		expect(sheet).toContain("<f>SUM(#REF!)+SUM(T1[C])</f>")
	})

	it("go when every row is deleted, with their part and relationship", async () => {
		const { files, sheet, workbook } = await edited(tables(tableXml("A1:C3", COLUMNS)), rows("delete", 0, 3), [
			"tables",
			"structuredReferences"
		])

		expect(files["xl/tables/table1.xml"]).toBeUndefined()
		expect(sheet).not.toContain("tableParts")
		expect(sheet).toContain("<f>SUM(#REF!)+SUM(#REF!)</f>")
		expect(workbook.sheets[0]?.name).toBe("Data")
	})

	it("go together when one delete takes several, the others kept", async () => {
		const table = (id: number, col: string) =>
			`${DECLARATION}<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="${String(id)}" name="T${String(id)}" displayName="T${String(id)}" ref="${col}1:${col}2">` +
			`<autoFilter ref="${col}1:${col}2"/><tableColumns count="1"><tableColumn id="1" name="H${String(id)}"/></tableColumns></table>`
		const header = (col: string, id: number) => `<c r="${col}1" t="inlineStr"><is><t>H${String(id)}</t></is></c>`
		const fixture: Fixture = {
			sheets: [
				{
					name: "Data",
					body:
						`<sheetData><row r="1">${header("A", 1)}${header("B", 2)}${header("D", 3)}</row>` +
						'<row r="2"><c r="A2"><v>1</v></c><c r="B2"><v>2</v></c><c r="D2"><v>3</v></c></row></sheetData>' +
						'<tableParts count="3"><tablePart r:id="rId1"/><tablePart r:id="rId2"/><tablePart r:id="rId3"/></tableParts>',
					rels:
						relationship("rId1", "table", "../tables/table1.xml") +
						relationship("rId2", "table", "../tables/table2.xml") +
						relationship("rId3", "table", "../tables/table3.xml")
				}
			],
			parts: {
				"xl/tables/table1.xml": { text: table(1, "A"), type: TYPES.table },
				"xl/tables/table2.xml": { text: table(2, "B"), type: TYPES.table },
				"xl/tables/table3.xml": { text: table(3, "D"), type: TYPES.table }
			}
		}
		const { files, sheet } = await edited(fixture, cols("delete", 0, 2), ["tables"])

		expect(files["xl/tables/table1.xml"]).toBeUndefined()
		expect(files["xl/tables/table2.xml"]).toBeUndefined()
		expect(files["xl/tables/table3.xml"]).toContain('ref="B1:B2"')
		expect(sheet).toContain('<tableParts count="1"><tablePart r:id="rId3"/></tableParts>')
		expect(files["xl/worksheets/_rels/sheet1.xml.rels"]).not.toMatch(/rId1|rId2/)
		expect(files["[Content_Types].xml"]).not.toMatch(/table1\.xml|table2\.xml/)
	})

	it("refuse deleting the header row, the totals row or every data row alone", async () => {
		expect(await refused(tables(tableXml("A1:C3", COLUMNS)), rows("delete", 0, 1))).toEqual({
			reason: "structureLocked",
			detail: "tables: header row"
		})
		expect(await refused(tables(tableXml("A1:C3", COLUMNS)), rows("delete", 1, 2))).toEqual({
			reason: "structureLocked",
			detail: "tables: every data row"
		})
		expect(await refused(tables(tableXml("A1:C4", COLUMNS, "", ' totalsRowCount="1"')), rows("delete", 3, 1))).toEqual({
			reason: "structureLocked",
			detail: "tables: totals row"
		})
	})

	it("with a query table refuse columns added or removed", async () => {
		const fixture = tables(tableXml("A1:C3", COLUMNS, "", ' tableType="queryTable"'))
		const withQuery: Fixture = {
			...fixture,
			parts: {
				...fixture.parts,
				"xl/tables/_rels/table1.xml.rels": {
					text: rels(relationship("rId1", "queryTable", "../queryTables/queryTable1.xml")),
					type: TYPES.relationships
				},
				"xl/queryTables/queryTable1.xml": {
					text: `${DECLARATION}<queryTable xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="q" connectionId="1"/>`,
					type: TYPES.queryTable
				}
			}
		}

		expect(await refused(withQuery, cols("delete", 1, 1), "queryTables")).toEqual({ reason: "structureLocked", detail: "queryTables" })
	})

	describe("deleted whole, then undone", () => {
		const TABLE = "xl/tables/table1.xml"
		// T1 (A3:B5) in the file, its rows, columns or cells deleted whole.
		const inFile: Fixture = {
			sheets: [
				{
					name: "Data",
					body:
						'<sheetData><row r="1"><c r="D1"><v>9</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>K</t></is></c><c r="B3" t="inlineStr"><is><t>V</t></is></c></row>' +
						'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><v>2</v></c></row><row r="5"><c r="A5"><v>3</v></c><c r="B5"><v>4</v></c></row></sheetData>' +
						'<tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
					rels: relationship("rId1", "table", "../tables/table1.xml")
				}
			],
			parts: {
				[TABLE]: {
					text: tableXml("A3:B5", ['<tableColumn id="1" name="K"/>', '<tableColumn id="2" name="V"/>']),
					type: TYPES.table
				}
			}
		}
		// The table lies at `top` when deleted.
		const deletions = (sheet: number, top: number): SheetCommand[] => [
			{ type: "axis.delete", sheet, axis: "rows", at: top, count: 3 },
			{ type: "axis.delete", sheet, axis: "cols", at: 0, count: 2 },
			{
				type: "cells.shift",
				sheet,
				range: { startRow: top, startCol: 0, endRow: top + 2, endCol: 1 },
				edit: "delete",
				axis: "rows"
			}
		]
		const run = async (opened: OpenedFixture, command: SheetCommand): Promise<void> => {
			changeOf(await opened.session.command(command))
		}
		const names = async (opened: OpenedFixture): Promise<string[]> => {
			const layout = await opened.session.layout(opened.info.sheets[0]!.id)

			return (layout.extensions?.tables?.tables ?? []).map(table => table.name)
		}
		// The saved package before the delete, after its undo, after the redo and after another undo.
		const undone = async (opened: OpenedFixture, command: SheetCommand): Promise<Record<string, string>> => {
			const before = parts(await savedBytes(opened.session))
			const [name] = await names(opened)

			await run(opened, command)
			expect(parts(await savedBytes(opened.session))[TABLE]).toBeUndefined()
			changeOf(await opened.session.undo())
			expect(await names(opened)).toEqual([name])
			expect(parts(await savedBytes(opened.session))).toEqual(before)
			changeOf(await opened.session.redo())
			expect(parts(await savedBytes(opened.session))[TABLE]).toBeUndefined()
			changeOf(await opened.session.undo())
			expect(parts(await savedBytes(opened.session))).toEqual(before)

			return before
		}

		it("are as the file has them when no edit wrote them", async () => {
			for (const k of [0, 1, 2]) {
				const opened = await openFixture(inFile)
				const files = await undone(opened, deletions(opened.info.sheets[0]!.id, 2)[k]!)

				expect(files[TABLE]).toBe(inFile.parts?.[TABLE]?.text)

				const result = await opened.session.save()

				expect(result.ok && result.changedParts).toEqual([])
				opened.session.close()
			}
		})

		it("lie where an earlier edit moved them", async () => {
			for (const k of [0, 1, 2]) {
				const opened = await openFixture(inFile)
				const sheet = opened.info.sheets[0]!.id

				await run(opened, { type: "axis.insert", sheet, axis: "rows", at: 0, count: 2 })

				const files = await undone(opened, deletions(sheet, 4)[k]!)

				expect(files[TABLE]).toContain('ref="A5:B7"')
				opened.session.close()
			}
		})

		it("keep the style an earlier edit gave them", async () => {
			const opened = await openFixture(inFile)
			const sheet = opened.info.sheets[0]!.id

			await run(opened, { type: "table.style", sheet, row: 2, col: 0, style: "TableStyleDark3" })

			const files = await undone(opened, deletions(sheet, 2)[0]!)

			expect(files[TABLE]).toContain('tableStyleInfo name="TableStyleDark3"')
			opened.session.close()
		})

		it("come back, with their relationship, when the session made them", async () => {
			for (const k of [0, 1, 2]) {
				const opened = await openFixture(sheetBody("<sheetData/>"))
				const sheet = opened.info.sheets[0]!.id

				await run(opened, {
					type: "cells.set",
					sheet,
					cells: cells([
						[2, 0, "K"],
						[2, 1, "V"],
						[3, 0, "1"],
						[4, 1, "2"],
						[9, 3, "x"]
					])
				})
				await run(opened, { type: "table.create", sheet, range: { startRow: 2, startCol: 0, endRow: 4, endCol: 1 }, header: true })

				const files = await undone(opened, deletions(sheet, 2)[k]!)

				expect(files[TABLE]).toContain('ref="A3:B5"')
				expect(files["xl/worksheets/_rels/sheet1.xml.rels"]).toContain("table1.xml")

				// Back past the table's creation, and forward again.
				changeOf(await opened.session.undo())
				expect(parts(await savedBytes(opened.session))[TABLE]).toBeUndefined()
				changeOf(await opened.session.redo())
				expect(parts(await savedBytes(opened.session))).toEqual(files)
				opened.session.close()
			}
		})
	})
})

describe("a table part read by every reader alike", () => {
	const ok = (result: SheetCommandResult): void => {
		if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.refusal)}`)
	}
	// Valid XML from a writer other than Excel: attributes in single quotes.
	const singleQuoted =
		`${DECLARATION}<table xmlns='http://schemas.openxmlformats.org/spreadsheetml/2006/main' id='7' name='T' displayName='T' ref='A1:B2'>` +
		"<autoFilter ref='A1:B2'/><tableColumns count='2'><tableColumn id='1' name='K'/><tableColumn id='2' name='V'/></tableColumns></table>"
	const body =
		'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>K</t></is></c><c r="B1" t="inlineStr"><is><t>V</t></is></c></row>' +
		'<row r="2"><c r="A2"><v>1</v></c><c r="B2"><v>2</v></c><c r="D2"><f>SUM(Shown[V])</f><v>2</v></c></row></sheetData>' +
		'<tableParts count="1"><tablePart r:id="rId1"/></tableParts>'
	const fixture = (table: string): Fixture => ({
		sheets: [{ name: "One", body, rels: relationship("rId1", "table", "../tables/table1.xml") }],
		parts: { "xl/tables/table1.xml": { text: table, type: TYPES.table } }
	})

	it("gives a duplicated sheet's table a fresh id when the part's attributes are single-quoted", async () => {
		const { session, info } = await openFixture(fixture(singleQuoted))

		ok(await session.command({ type: "sheet.duplicate", sheet: info.sheets[0]!.id }))

		const copy = parts(await savedBytes(session))["xl/tables/table2.xml"] ?? ""

		expect(copy).toMatch(/\sid=["']8["']/)
		expect(copy).toMatch(/\sdisplayName=["']T_2["']/)
		session.close()
	})

	it("refuses a merge through a table whose part's attributes are single-quoted", async () => {
		const { session, info } = await openFixture(fixture(singleQuoted))
		const result = await session.command({
			type: "merge.cells",
			sheet: info.sheets[0]!.id,
			ranges: [{ startRow: 1, startCol: 1, endRow: 1, endCol: 2 }],
			mode: "merge",
			discard: true
		})

		expect(result.ok ? null : result.refusal).toEqual({ reason: "merged", detail: "table" })
		session.close()
	})

	it("names a table by its displayName in the filter layout and in structured references", async () => {
		const table = singleQuoted.replace("name='T' displayName='T'", 'name="Internal" displayName="Shown"')
		const { session, info } = await openFixture(fixture(table))
		const sheetId = info.sheets[0]!.id
		const values = await session.query("filter.values", { sheet: sheetId, row: 0, col: 0, limit: 4 })

		expect(values?.table).toBe("Shown")
		expect((await session.layout(sheetId)).extensions?.filters?.ranges[0]?.table).toBe("Shown")
		session.close()

		const { sheet } = await edited(fixture(table), cols("delete", 1, 1), ["tableColumns", "structuredReferences"])

		expect(sheet).toContain("<f>SUM(#REF!)</f>")
	})
})

describe("a sheet's name in a reference", () => {
	it("is quoted when it reads as a cell, an R1C1 reference or a logical value, or is no plain name", () => {
		for (const name of ["RC", "R1C1", "r2c", "TRUE", "false", "A1", "XFD1048576", "My Sheet", "1st", ""])
			expect(quotedSheetName(name)).toBe(`'${name}'`)

		expect(quotedSheetName("Bob's")).toBe("'Bob''s'")

		for (const name of ["Data", "Sheet1", "Q1.Sales", "_x", "TRUEish", "RCX"]) expect(quotedSheetName(name)).toBe(name)
	})
})

describe("pivots, slicers, timelines", () => {
	const cache = (ref: string, sheet: string) =>
		`${DECLARATION}<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${R}" r:id="rId1"><cacheSource type="worksheet"><worksheetSource ref="${ref}" sheet="${sheet}"/></cacheSource><cacheFields count="0"/></pivotCacheDefinition>`
	const pivot = {
		sheets: [
			{ name: "Data", body: DATA },
			{ name: "Pivot", body: "<sheetData/>", rels: relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml") }
		],
		parts: {
			"xl/pivotCache/pivotCacheDefinition1.xml": { text: cache("A1:B5", "Data"), type: TYPES.pivotCache },
			"xl/pivotTables/pivotTable1.xml": {
				text: `${DECLARATION}<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="P1" cacheId="1" dataCaption="Values"><location ref="B3:C9" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/></pivotTableDefinition>`,
				type: TYPES.pivotTable
			}
		}
	} satisfies Fixture

	it("move a pivot cache's source as a reference: grown by an insert inside it, refused when deleted whole", async () => {
		const grown = await edited(pivot, rows("insert", 2), ["pivotSources"])

		expect(grown.files["xl/pivotCache/pivotCacheDefinition1.xml"]).toContain('<worksheetSource ref="A1:B6" sheet="Data"/>')

		const moved = await edited(pivot, rows("insert", 0, 2), ["pivotSources"])

		expect(moved.files["xl/pivotCache/pivotCacheDefinition1.xml"]).toContain('<worksheetSource ref="A3:B7" sheet="Data"/>')

		const shrunk = await edited(pivot, rows("delete", 1, 2), ["pivotSources"])

		expect(shrunk.files["xl/pivotCache/pivotCacheDefinition1.xml"]).toContain('<worksheetSource ref="A1:B3" sheet="Data"/>')

		const wider = await edited(pivot, cols("insert", 1), ["pivotSources"])

		expect(wider.files["xl/pivotCache/pivotCacheDefinition1.xml"]).toContain('<worksheetSource ref="A1:C5" sheet="Data"/>')
		expect(await refused(pivot, rows("delete", 0, 5), "pivotSources")).toEqual({ reason: "pivot", detail: "pivotSources" })
		expect(await refused(pivot, { kind: "deleteSheet", sheet: 0 })).toEqual({ reason: "pivot", detail: "pivotSources: sheet deleted" })
	})

	it("move a pivot table whole, refusing an edit into it or of part of it", async () => {
		const location = (files: Record<string, string>) =>
			/<location ref="([^"]+)"/.exec(files["xl/pivotTables/pivotTable1.xml"] ?? "")?.[1]

		expect(location((await edited(pivot, rows("insert", 1, 1, 1), ["pivotTables"])).files)).toBe("B4:C10")
		expect(location((await edited(pivot, rows("insert", 2, 3, 1), ["pivotTables"])).files)).toBe("B6:C12")
		expect(location((await edited(pivot, rows("delete", 0, 2, 1), ["pivotTables"])).files)).toBe("B1:C7")
		expect(location((await edited(pivot, cols("insert", 0, 1, 1), ["pivotTables"])).files)).toBe("C3:D9")
		expect(location((await edited(pivot, cols("delete", 0, 1, 1), ["pivotTables"])).files)).toBe("A3:B9")

		expect(await refused(pivot, rows("insert", 3, 1, 1), "pivotTables")).toEqual({ reason: "pivot", detail: "pivotTables" })
		expect(await refused(pivot, rows("delete", 8, 1, 1), "pivotTables")).toEqual({ reason: "pivot", detail: "pivotTables" })
		expect(await refused(pivot, rows("delete", 0, 3, 1), "pivotTables")).toEqual({ reason: "pivot", detail: "pivotTables" })
		expect(await refused(pivot, cols("insert", 2, 1, 1), "pivotTables")).toEqual({ reason: "pivot", detail: "pivotTables" })

		// Below and right of both: nothing moves.
		await edited(pivot, rows("insert", 10, 1, 1), [])
		await edited(pivot, cols("insert", 5, 1), [])
	})

	it("move a pivot table with its report filters, refusing an insert between them and its body", async () => {
		const filtered: Fixture = {
			...pivot,
			parts: {
				...pivot.parts,
				"xl/pivotTables/pivotTable1.xml": {
					text: `${DECLARATION}<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="P1" cacheId="1" dataCaption="Values"><location ref="B5:C9" firstHeaderRow="1" firstDataRow="1" firstDataCol="1" rowPageCount="1" colPageCount="1"/></pivotTableDefinition>`,
					type: TYPES.pivotTable
				}
			}
		}
		const { files } = await edited(filtered, rows("insert", 2, 1, 1), ["pivotTables"])

		expect(files["xl/pivotTables/pivotTable1.xml"]).toContain('<location ref="B6:C10"')
		expect(await refused(filtered, rows("insert", 3, 1, 1), "pivotTables")).toEqual({ reason: "pivot", detail: "pivotTables" })
	})

	it("move a pivot table with report filters laid out over several columns as one block", async () => {
		// Two groups of filters (colPageCount 2): B3:C3 and E3:F3 over a body one column wide.
		const wide: Fixture = {
			...pivot,
			parts: {
				...pivot.parts,
				"xl/pivotTables/pivotTable1.xml": {
					text: `${DECLARATION}<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="P1" cacheId="1" dataCaption="Values"><location ref="B5:B9" firstHeaderRow="1" firstDataRow="1" firstDataCol="1" rowPageCount="1" colPageCount="2"/></pivotTableDefinition>`,
					type: TYPES.pivotTable
				}
			}
		}

		expect(await refused(wide, cols("insert", 3, 1, 1), "pivotTables")).toEqual({ reason: "pivot", detail: "pivotTables" })
		expect(await refused(wide, cols("delete", 5, 1, 1), "pivotTables")).toEqual({ reason: "pivot", detail: "pivotTables" })

		const { files } = await edited(wide, rows("insert", 0, 1, 1), ["pivotTables"])

		expect(files["xl/pivotTables/pivotTable1.xml"]).toContain('<location ref="B6:B10"')
		// Right of the filters: nothing moves.
		await edited(wide, cols("insert", 6, 1, 1), [])
	})

	describe("a pivot table deleted whole", () => {
		const RECORDS_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheRecords+xml"
		const table = (name: string, ref: string) =>
			`${DECLARATION}<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="${name}" cacheId="3" dataCaption="Values"><location ref="${ref}" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/></pivotTableDefinition>`
		const toCache = {
			text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
			type: TYPES.relationships
		}
		// The cache over Data!A1:B5 (or `source`), related from the workbook as Excel relates it, with its records.
		const wired = (source = cache("A1:B5", "Data"), second = false): Fixture => ({
			sheets: [
				{ name: "Data", body: DATA },
				{
					name: "Pivot",
					body: "<sheetData/>",
					rels:
						relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml") +
						(second ? relationship("rId2", "pivotTable", "../pivotTables/pivotTable2.xml") : "")
				}
			],
			workbookTail: '<pivotCaches><pivotCache cacheId="3" r:id="rIdCache"/></pivotCaches>',
			workbookRelationships: relationship("rIdCache", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml"),
			parts: {
				"xl/pivotCache/pivotCacheDefinition1.xml": { text: source, type: TYPES.pivotCache },
				"xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels": {
					text: rels(relationship("rId1", "pivotCacheRecords", "pivotCacheRecords1.xml")),
					type: TYPES.relationships
				},
				"xl/pivotCache/pivotCacheRecords1.xml": {
					text: `${DECLARATION}<pivotCacheRecords xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="0"/>`,
					type: RECORDS_TYPE
				},
				"xl/pivotTables/pivotTable1.xml": { text: table("P1", "B3:C9"), type: TYPES.pivotTable },
				"xl/pivotTables/_rels/pivotTable1.xml.rels": toCache,
				...(second
					? {
							"xl/pivotTables/pivotTable2.xml": { text: table("P2", "B20:C25"), type: TYPES.pivotTable },
							"xl/pivotTables/_rels/pivotTable2.xml.rels": toCache
						}
					: {})
			}
		})
		const CACHE_PARTS = [
			"xl/pivotCache/pivotCacheDefinition1.xml",
			"xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels",
			"xl/pivotCache/pivotCacheRecords1.xml"
		]

		it("goes with the cache only it reads, and comes back on undo", async () => {
			const { files } = await edited(wired(), rows("delete", 0, 10, 1), ["pivotTables", "pivotSources"])

			expect(files["xl/pivotTables/pivotTable1.xml"]).toBeUndefined()
			expect(files["xl/pivotTables/_rels/pivotTable1.xml.rels"]).toBeUndefined()

			for (const name of CACHE_PARTS) expect(files[name], name).toBeUndefined()

			expect(files["xl/workbook.xml"]).not.toContain("pivotCache")
			expect(files["xl/_rels/workbook.xml.rels"]).not.toContain("pivotCacheDefinition")
			expect(files["xl/worksheets/_rels/sheet2.xml.rels"] ?? "").not.toContain("pivotTable")
			expect(files["[Content_Types].xml"]).not.toMatch(/pivotTable1|pivotCache/)

			// Its rows and the rows of its source (on its own sheet) deleted together: both go.
			const local = await edited(wired(cache("E1:F3", "Pivot")), rows("delete", 0, 10, 1), ["pivotTables"])

			expect(local.files["xl/pivotCache/pivotCacheDefinition1.xml"]).toBeUndefined()

			// Whole columns too.
			const byColumns = await edited(wired(), cols("delete", 0, 4, 1), ["pivotTables"])

			expect(byColumns.files["xl/pivotTables/pivotTable1.xml"]).toBeUndefined()
		})

		it("drops the views' pivot selections naming it", async () => {
			const selection = (id: string) =>
				`<pivotSelection pane="topLeft" showHeader="1" activeRow="3" activeCol="1" click="1" r:id="${id}"><pivotArea type="normal" dataOnly="0" fieldPosition="0"/></pivotSelection>`
			const base = wired(cache("A1:B5", "Data"), true)
			const views: Fixture = {
				...base,
				sheets: [
					base.sheets[0] ?? { name: "Data" },
					{
						...base.sheets[1],
						name: "Pivot",
						body: `<sheetViews><sheetView workbookViewId="0">${selection("rId1")}${selection("rId2")}<selection activeCell="B4" sqref="B4"/></sheetView></sheetViews><sheetData/><customSheetViews><customSheetView guid="{00000000-0000-0000-0000-000000000001}">${selection("rId1")}<selection activeCell="B4" sqref="B4"/></customSheetView></customSheetViews>`
					}
				]
			}
			const { files } = await edited(views, rows("delete", 0, 10, 1), ["pivotTables", "sheetView", "customSheetViews"])
			const sheet = files["xl/worksheets/sheet2.xml"] ?? ""

			expect(sheet).not.toContain('r:id="rId1"')
			expect(sheet.match(/<pivotSelection\b/g)?.length).toBe(1)
			expect(sheet).toContain('r:id="rId2"')
			expect(sheet.match(/<selection activeCell="B1" sqref="B1"\/>/g)?.length).toBe(2)
		})

		it("keeps a cache another table reads", async () => {
			const { files } = await edited(wired(cache("A1:B5", "Data"), true), rows("delete", 0, 10, 1), ["pivotTables"])

			expect(files["xl/pivotTables/pivotTable1.xml"]).toBeUndefined()
			expect(files["xl/pivotTables/pivotTable2.xml"]).toContain('<location ref="B10:C15"')

			for (const name of CACHE_PARTS) expect(files[name], name).toBeDefined()

			expect(files["xl/workbook.xml"]).toContain('<pivotCache cacheId="3" r:id="rIdCache"/>')
			expect(files["xl/worksheets/_rels/sheet2.xml.rels"]).not.toContain("pivotTable1.xml")
			expect(files["xl/worksheets/_rels/sheet2.xml.rels"]).toContain("pivotTable2.xml")

			// The kept cache's source is deleted whole with the table: refused, as before.
			expect(await refused(wired(cache("E1:F3", "Pivot"), true), rows("delete", 0, 10, 1))).toEqual({
				reason: "pivot",
				detail: "pivotSources"
			})
		})

		it("refuses when a pivot chart or a slicer reads it", async () => {
			const chart = (name: string): Fixture => ({
				...wired(),
				parts: {
					...wired().parts,
					"xl/charts/chart1.xml": {
						text: `${DECLARATION}<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:pivotSource><c:name>${name}</c:name><c:fmtId val="0"/></c:pivotSource><c:chart/></c:chartSpace>`,
						type: TYPES.chart
					}
				}
			})

			expect(await refused(chart("[Book1.xlsx]Pivot!P1"), rows("delete", 0, 10, 1))).toEqual({
				reason: "pivot",
				detail: "pivotTables: chart"
			})
			expect(await refused(chart("'[Book1.xlsx]Pivot'!p1"), rows("delete", 0, 10, 1))).toEqual({
				reason: "pivot",
				detail: "pivotTables: chart"
			})
			// A chart of another sheet's table of that name: the table goes.
			await edited(chart("[Book1.xlsx]Data!P1"), rows("delete", 0, 10, 1), ["pivotTables"])

			// The sheet renamed, the chart names it as it is now, spelled as before, and still refuses.
			const names: [before: string, name: string, after: string][] = [
				["[Book1.xlsx]Pivot!P1", "New", "[Book1.xlsx]New!P1"],
				["[Book1.xlsx]Pivot!P1", "R&D's sums", "[Book1.xlsx]R&amp;D's sums!P1"],
				["'[Book1.xlsx]Pivot'!P1", "Bob's", "'[Book1.xlsx]Bob''s'!P1"],
				["[Book1.xlsx]'pivot'!P1", "New", "[Book1.xlsx]'New'!P1"],
				["Pivot!P1", "New", "New!P1"]
			]

			for (const [before, name, after] of names) {
				const renamed = await edited(chart(before), { kind: "renameSheet", sheet: 1, name }, ["pivotSources"])

				expect(renamed.files["xl/charts/chart1.xml"]).toBe(chart(after).parts?.["xl/charts/chart1.xml"]?.text)

				const workbook = await openWorkbook(buildFixture(chart(before)))
				const rename = await planRefEdit(workbook, { kind: "renameSheet", sheet: 1, name })

				if (!rename.ok) throw new Error(JSON.stringify(rename.refusal))

				rename.plan.apply()
				workbook.sheets[1]!.name = name
				expect(await planRefEdit(workbook, rows("delete", 0, 10, 1))).toEqual({
					ok: false,
					refusal: { reason: "pivot", detail: "pivotTables: chart" }
				})
			}

			// Charts of another sheet's table, of a table alone, and other names in a chart stay as written.
			for (const name of ["[Pivot.xlsx]Data!P1", "Pivot!P1!P1", "P1"]) {
				const other = await edited(chart(name), { kind: "renameSheet", sheet: 1, name: "New" })

				expect(other.files["xl/charts/chart1.xml"]).toBe(chart(name).parts?.["xl/charts/chart1.xml"]?.text)
			}

			const trendline = chart("[Book1.xlsx]Pivot!P1")
			const text = (trendline.parts?.["xl/charts/chart1.xml"]?.text ?? "").replace(
				"<c:chart/>",
				"<c:chart><c:trendline><c:name>Pivot!P1</c:name></c:trendline></c:chart>"
			)
			const kept = await edited(
				{ ...trendline, parts: { ...trendline.parts, "xl/charts/chart1.xml": { text, type: TYPES.chart } } },
				{ kind: "renameSheet", sheet: 1, name: "New" }
			)

			expect(kept.files["xl/charts/chart1.xml"]).toContain("<c:name>[Book1.xlsx]New!P1</c:name>")
			expect(kept.files["xl/charts/chart1.xml"]).toContain("<c:trendline><c:name>Pivot!P1</c:name></c:trendline>")

			const slicer = (table: string): Fixture => ({
				...wired(cache("A1:B5", "Data"), true),
				parts: {
					...wired(cache("A1:B5", "Data"), true).parts,
					"xl/slicerCaches/slicerCache1.xml": {
						text: `${DECLARATION}<x14:slicerCacheDefinition xmlns:x14="${X14}" name="S" sourceName="A"><x14:pivotTables><x14:pivotTable tabId="2" name="${table}"/></x14:pivotTables></x14:slicerCacheDefinition>`,
						type: TYPES.slicerCache
					}
				}
			})

			expect(await refused(slicer("P1"), rows("delete", 0, 10, 1))).toEqual({ reason: "pivot", detail: "slicerSources" })
			// A slicer of the sheet's other table: the table goes.
			await edited(slicer("P2"), rows("delete", 0, 10, 1), ["pivotTables"])
		})
	})

	it("rename a pivot cache's source sheet", async () => {
		const { files } = await edited(pivot, { kind: "renameSheet", sheet: 0, name: "Source" }, ["pivotSources"])

		expect(files["xl/pivotCache/pivotCacheDefinition1.xml"]).toContain('<worksheetSource ref="A1:B5" sheet="Source"/>')
	})

	describe("a pivot cache over several consolidation ranges", () => {
		const CACHE = "xl/pivotCache/pivotCacheDefinition1.xml"
		const sets = (...items: string[]) =>
			`<rangeSets count="${String(items.length)}">${items.map(item => `<rangeSet i1="0" ${item}/>`).join("")}</rangeSets>`
		const consolidation = (...items: string[]): Fixture => ({
			...pivot,
			workbookTail: '<definedNames><definedName name="Rates">Data!$A$1:$B$5</definedName></definedNames>',
			parts: {
				...pivot.parts,
				[CACHE]: {
					text: `${DECLARATION}<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${R}"><cacheSource type="consolidation"><consolidation><pages count="1"><page count="1"><pageItem name="Data"/></page></pages>${sets(...items)}</consolidation></cacheSource><cacheFields count="0"/></pivotCacheDefinition>`,
					type: TYPES.pivotCache
				}
			}
		})
		// Two ranges on Data, one on Pivot, one of another workbook, one by name.
		const several = (first: string, second: string, sheet = "Data", name = "Rates") => [
			`ref="${first}" sheet="${sheet}"`,
			'ref="F1:G5" sheet="Pivot"',
			'ref="A1:B5" sheet="Data" r:id="rId1"',
			`name="${name}"`,
			`i2="1" ref="${second}" sheet="${sheet}"`
		]
		const fixture = consolidation(...several("A1:B5", "D3:E9"))

		it("moves, grows and shrinks each with its own sheet's cells", async () => {
			const cases: [RefEdit, string[]][] = [
				[rows("insert", 0, 2), several("A3:B7", "D5:E11")],
				[rows("insert", 2), several("A1:B6", "D4:E10")],
				[rows("insert", 5), several("A1:B5", "D3:E10")],
				[rows("delete", 1, 2), several("A1:B3", "D2:E7")],
				[cols("insert", 1), several("A1:C5", "E3:F9")]
			]

			for (const [edit, after] of cases) {
				const { files } = await edited(fixture, edit, ["pivotSources"])

				expect(files[CACHE], JSON.stringify(edit)).toContain(sets(...after))
			}

			await edited(fixture, rows("insert", 20), [])
		})

		it("follows a renamed sheet and a renamed name", async () => {
			const sheet = await edited(fixture, { kind: "renameSheet", sheet: 0, name: "R&D" }, ["pivotSources"])

			expect(sheet.files[CACHE]).toContain(sets(...several("A1:B5", "D3:E9", "R&amp;D")))

			const name = await edited(fixture, { kind: "renameName", sheet: 0, scope: null, from: "rates", to: "Prices" }, ["pivotSources"])

			expect(name.files[CACHE]).toContain(sets(...several("A1:B5", "D3:E9", "Data", "Prices")))
		})

		it("refuses what would delete one, move part of one or delete its sheet, but another workbook's", async () => {
			const band = (at: number, start: number, end: number): RefEdit => ({
				kind: "axis",
				sheet: 0,
				shift: { type: "insert", axis: "rows", at, count: 1, band: { start, end } }
			})

			expect(await refused(fixture, rows("delete", 0, 5))).toEqual({ reason: "pivot", detail: "pivotSources" })
			expect(await refused(fixture, cols("delete", 3, 2))).toEqual({ reason: "pivot", detail: "pivotSources" })
			expect(await refused(fixture, band(0, 1, 2))).toEqual({ reason: "pivot", detail: "pivotSources" })
			expect(await refused(fixture, { kind: "deleteSheet", sheet: 0 })).toEqual({
				reason: "pivot",
				detail: "pivotSources: sheet deleted"
			})

			const { files } = await edited(consolidation('ref="A1:B5" sheet="Data" r:id="rId1"'), { kind: "deleteSheet", sheet: 0 })

			expect(files[CACHE]).toContain(sets('ref="A1:B5" sheet="Data" r:id="rId1"'))
		})

		it("is not cut whole, but in part and in another workbook", async () => {
			const cut = async (item: string, endRow: number) => {
				const workbook = await openWorkbook(buildFixture(consolidation(item, 'ref="F1:G5" sheet="Pivot"')))

				for (const { id } of workbook.sheets) await workbook.load(id)

				return planMove(workbook, {
					sheet: "Data",
					range: { startRow: 0, startCol: 0, endRow, endCol: 1 },
					to: "Data",
					destination: { startRow: 20, startCol: 0, endRow: 20 + endRow, endCol: 1 }
				})
			}

			expect(await cut('ref="A1:B5" sheet="Data"', 4)).toEqual({ ok: false, refusal: { reason: "pivot", detail: "pivotSources" } })
			expect((await cut('ref="A1:B5" sheet="Data"', 3)).ok).toBe(true)
			expect((await cut('ref="A1:B5" sheet="Data" r:id="rId1"', 4)).ok).toBe(true)
		})

		it("refuses to delete a table one names or to make it a range", async () => {
			const base = tables(tableXml("A1:C3", COLUMNS))
			const named: Fixture = {
				...base,
				parts: { ...base.parts, [CACHE]: consolidation('name="t1"').parts?.[CACHE] ?? { text: "", type: "" } }
			}

			expect(await refused(named, rows("delete", 0, 3))).toEqual({ reason: "pivot", detail: "pivotSources: table deleted" })

			const { session } = await openFixture(named)
			const result = await session.command({ type: "table.toRange", sheet: 0, row: 1, col: 0 })

			expect(result.ok ? result : result.refusal).toEqual({ reason: "pivot" })
			session.close()
		})
	})

	it("read a pivot cache's and a slicer's source from the part's head", () => {
		const head = (body: string, prefix = "") =>
			encodeUtf8(
				`${DECLARATION}<!-- <cacheSource><worksheetSource sheet="Wrong"/></cacheSource> --><${prefix}pivotCacheDefinition xmlns${prefix === "" ? "" : `:${prefix.slice(0, -1)}`}="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${body}</${prefix}pivotCacheDefinition>`
			)

		expect(
			pivotSource(
				head('<cacheSource type="worksheet"><worksheetSource ref="A1:B5" sheet="Data"/></cacheSource><cacheFields count="0"/>'),
				"p"
			)
		).toEqual({
			sheet: "Data",
			ref: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 },
			name: null
		})
		expect(
			pivotSource(head("<x:cacheSource type='worksheet'><x:worksheetSource name='T1' r:id='rId1'/></x:cacheSource>", "x:"), "p")
		).toEqual({ sheet: null, ref: null, name: "T1" })
		expect(
			pivotSource(head("<cacheSource type='worksheet'><worksheetSource sheet='O&apos;Brien' ref='C3'/></cacheSource>"), "p")
		).toEqual({
			sheet: "O'Brien",
			ref: { startRow: 2, startCol: 2, endRow: 2, endCol: 2 },
			name: null
		})
		// An external source and a worksheetSource outside cacheSource are no source of cells; a consolidation's ranges are
		// read by pivotRangeSets.
		expect(pivotSource(head('<cacheSource type="external" connectionId="1"/><worksheetSource sheet="Data"/>'), "p")).toBeNull()
		expect(
			pivotSource(head('<cacheSource type="consolidation"><consolidation><rangeSets count="0"/></consolidation></cacheSource>'), "p")
		).toBeNull()
		expect(
			pivotSource(head('<cacheFields count="0"/><cacheSource type="worksheet"><worksheetSource sheet="Late"/></cacheSource>'), "p")
				?.sheet
		).toBe("Late")
		expect(() => pivotSource(head("<cacheSource><worksheetSource sheet=Data/></cacheSource>"), "p")).toThrow()

		// What parseXml reads before the root reads here too: a UTF-8 byte order mark, UTF-16 with or without one,
		// and an external document type declaration; an internal subset refuses.
		const plain = head('<cacheSource type="worksheet"><worksheetSource ref="A1:B5" sheet="Dätä"/></cacheSource>')
		const expected = pivotSource(plain, "p")
		const utf16 = (bytes: Uint8Array, bom: boolean, littleEndian: boolean) => {
			const text = new TextDecoder().decode(bytes)
			const out = new Uint8Array((bom ? 2 : 0) + text.length * 2)

			if (bom) out.set(littleEndian ? [0xff, 0xfe] : [0xfe, 0xff])

			for (let k = 0; k < text.length; k++) {
				const unit = text.charCodeAt(k)
				const at = (bom ? 2 : 0) + k * 2

				out[at + (littleEndian ? 0 : 1)] = unit & 0xff
				out[at + (littleEndian ? 1 : 0)] = unit >> 8
			}

			return out
		}
		const withBom = (bytes: Uint8Array) => new Uint8Array([0xef, 0xbb, 0xbf, ...bytes])
		const doctype = (bytes: Uint8Array, declaration: string) =>
			encodeUtf8(new TextDecoder().decode(bytes).replace(DECLARATION, `${DECLARATION}${declaration}`))

		expect(expected?.sheet).toBe("Dätä")
		expect(pivotSource(withBom(plain), "p")).toEqual(expected)
		expect(pivotSource(utf16(plain, true, true), "p")).toEqual(expected)
		expect(pivotSource(utf16(plain, true, false), "p")).toEqual(expected)
		expect(pivotSource(utf16(plain, false, true), "p")).toEqual(expected)
		expect(pivotSource(doctype(plain, '<!DOCTYPE pivotCacheDefinition SYSTEM "a>b.dtd">\n'), "p")).toEqual(expected)
		expect(() => pivotSource(doctype(plain, "<!DOCTYPE pivotCacheDefinition [<!ENTITY e 'x'>]>"), "p")).toThrow(/malformed/)
		expect(() => pivotSource(doctype(plain, "<!DOCTYPE a SYSTEM 'a'><!DOCTYPE b SYSTEM 'b'>"), "p")).toThrow(/malformed/)

		const slicer = (body: string) =>
			encodeUtf8(
				`${DECLARATION}<x14:slicerCacheDefinition xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:x15="http://schemas.microsoft.com/office/spreadsheetml/2010/11/main" name="S">${body}</x14:slicerCacheDefinition>`
			)

		expect(
			slicerSource(
				slicer(
					'<x14:pivotTables><x14:pivotTable tabId="2" name="P1"/><x14:pivotTable name="P2"/><x14:pivotTable tabId=\'5\' name="P3"/></x14:pivotTables>'
				),
				"s"
			)
		).toEqual({
			table: null,
			pivotSheets: [2, 5]
		})
		expect(
			slicerSource(
				slicer('<x14:extLst><x14:ext uri="{x}"><x15:tableSlicerCache tableId="3" column="2"/></x14:ext></x14:extLst>'),
				"s"
			)
		).toEqual({
			table: { id: 3, column: 2 },
			pivotSheets: []
		})

		const pivots = slicer('<x14:pivotTables><x14:pivotTable tabId="2" name="P1"/></x14:pivotTables>')

		expect(slicerSource(withBom(pivots), "s")).toEqual({ table: null, pivotSheets: [2] })
		expect(slicerSource(utf16(pivots, true, true), "s")).toEqual({ table: null, pivotSheets: [2] })
	})

	it("refuse removing what a slicer or timeline reads", async () => {
		const slicer = (body: string) =>
			`${DECLARATION}<slicerCacheDefinition xmlns="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:x15="http://schemas.microsoft.com/office/spreadsheetml/2010/11/main" name="S" sourceName="B">${body}</slicerCacheDefinition>`
		const withSlicer = (body: string, type: string = TYPES.slicerCache): Fixture => {
			const base = tables(tableXml("A1:C3", COLUMNS))

			return {
				...base,
				sheets: [...base.sheets, { name: "Other", body: "<sheetData/>" }],
				parts: { ...base.parts, "xl/slicerCaches/slicerCache1.xml": { text: slicer(body), type } }
			}
		}
		const tableSlicer = withSlicer(
			'<extLst><ext uri="{2F2917AC-EB37-4324-AD4E-5DD8C200BD13}"><x15:tableSlicerCache tableId="1" column="2"/></ext></extLst>'
		)

		expect(await refused(tableSlicer, cols("delete", 1, 1), "slicerSources")).toEqual({
			reason: "structureLocked",
			detail: "slicerSources"
		})
		await edited(tableSlicer, cols("delete", 2, 1), ["slicerSources"])

		const pivotSlicer = withSlicer('<pivotTables><pivotTable tabId="2" name="P1"/></pivotTables>')

		expect(await refused(pivotSlicer, { kind: "deleteSheet", sheet: 1 })).toEqual({
			reason: "structureLocked",
			detail: "slicerSources"
		})

		const timeline = withSlicer('<pivotTables><pivotTable tabId="2" name="P1"/></pivotTables>', TYPES.timelineCache)

		expect(await refused(timeline, { kind: "deleteSheet", sheet: 1 }, "timelineSources")).toEqual({
			reason: "structureLocked",
			detail: "timelineSources"
		})
	})
})

describe("workbook parts", () => {
	it("move query parameters, real-time data cells and mapped single cells; leave external links", async () => {
		const fixture: Fixture = {
			sheets: [
				{
					name: "Data",
					body: '<sheetData><row r="1"><c r="A1"><f>[1]Data!A1+A2</f><v>0</v></c></row></sheetData>',
					rels: relationship("rId1", "tableSingleCells", "../tables/tableSingleCells1.xml")
				}
			],
			parts: {
				"xl/connections.xml": {
					text: `${DECLARATION}<connections xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><connection id="1" name="c" type="4"><webPr url="x"/><parameters count="1"><parameter name="p" parameterType="cell" cell="Data!$B$3"/></parameters></connection></connections>`,
					type: TYPES.connections
				},
				"xl/volatileDependencies.xml": {
					text: `${DECLARATION}<volTypes xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><volType type="realTimeData"><main first="x"><tp><v>1</v><stp>a</stp><tr r="C4" s="1"/></tp></main></volType></volTypes>`,
					type: TYPES.volatile
				},
				"xl/tables/tableSingleCells1.xml": {
					text: `${DECLARATION}<singleXmlCells xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><singleXmlCell id="1" r="D5" connectionId="0"><xmlCellPr id="1" uniqueName="u"><xmlPr mapId="1" xpath="/a" xmlDataType="string"/></xmlCellPr></singleXmlCell></singleXmlCells>`,
					type: TYPES.singleCells
				},
				"xl/externalLinks/externalLink1.xml": {
					text: `${DECLARATION}<externalLink xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><externalBook xmlns:r="${R}" r:id="rId1"><sheetNames><sheetName val="Data"/></sheetNames></externalBook></externalLink>`,
					type: TYPES.externalLink
				}
			},
			calcChain: true
		}
		const { files, sheet } = await edited(fixture, rows("insert", 0, 1), [
			"connections",
			"volatileDependencies",
			"singleXmlCells",
			"externalLinks",
			"calcChain"
		])

		expect(files["xl/connections.xml"]).toContain('cell="Data!$B$4"')
		expect(files["xl/volatileDependencies.xml"]).toContain('<tr r="C5" s="1"/>')
		expect(files["xl/tables/tableSingleCells1.xml"]).toContain('r="D6"')
		expect(sheet).toContain("<f>[1]Data!A1+A3</f>")
		expect(files["xl/calcChain.xml"]).toBeUndefined()
	})

	it("moves a query parameter whose sheet name is written with an entity", async () => {
		const fixture: Fixture = {
			sheets: [{ name: "R&amp;D", body: DATA }],
			parts: {
				"xl/connections.xml": {
					text: `${DECLARATION}<connections xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><connection id="1" name="c" type="4"><webPr url="x"/><parameters count="1"><parameter name="p" parameterType="cell" cell="'R&amp;D'!$B$3"/></parameters></connection></connections>`,
					type: TYPES.connections
				}
			}
		}
		const { files } = await edited(fixture, rows("insert", 0, 1), ["connections"])

		expect(files["xl/connections.xml"]).toContain('cell="&apos;R&amp;D&apos;!$B$4"')
	})

	it("leaves rich values, their styles, every signature of the macro project and custom ribbons as they are", async () => {
		for (const [type, part = "xl/part.xml"] of [
			["application/vnd.ms-excel.rdrichvalue+xml"],
			["application/vnd.ms-excel.richvaluerel+xml"],
			["application/vnd.ms-excel.richStyles+xml"],
			["application/vnd.ms-office.vbaProjectSignature"],
			["application/vnd.ms-office.vbaProjectSignatureAgile"],
			["application/vnd.ms-office.vbaProjectSignatureV3"],
			["application/xml", "customUI/customUI14.xml"],
			["application/xml", "userCustomization/customUI.xml"]
		] as const) {
			// A picture placed in a cell: an error cell with value metadata.
			const fixture: Fixture = {
				...sheetBody('<sheetData><row r="1"><c r="A1" t="e" vm="1"><v>#VALUE!</v></c></row></sheetData>'),
				parts: { [part]: { text: "<part>Data!A1</part>", type } }
			}
			const { files, sheet } = await edited(fixture, rows("insert", 0))

			expect(sheet, type).toMatch(/<c r="A2"[^>]* vm="1"/)
			expect(files[part], type).toBe("<part>Data!A1</part>")
			await edited(fixture, { kind: "renameSheet", sheet: 0, name: "New" })

			const workbook = await openWorkbook(buildFixture(fixture))

			await workbook.load(0)

			const cell = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
			const destination = { startRow: 2, startCol: 2, endRow: 2, endCol: 2 }

			expect((await planMove(workbook, { sheet: "Data", range: cell, to: "Data", destination })).ok, type).toBe(true)
		}
	})

	it("refuses parts it does not know and shared workbook revisions", async () => {
		const unknown: Fixture = {
			...sheetBody(DATA),
			parts: { "xl/odd.xml": { text: "<odd/>", type: "application/vnd.example.odd+xml" } }
		}

		expect(await refused(unknown, rows("insert", 0))).toEqual({
			reason: "structureLocked",
			detail: "part application/vnd.example.odd+xml"
		})

		const revisions: Fixture = {
			...sheetBody(DATA),
			parts: {
				"xl/revisions/revisionHeaders.xml": {
					text: "<headers/>",
					type: "application/vnd.openxmlformats-officedocument.spreadsheetml.revisionHeaders+xml"
				}
			}
		}

		expect(await refused(revisions, rows("insert", 0))).toEqual({ reason: "structureLocked", detail: "revisions" })
	})
})

describe("sheet operations", () => {
	it("renames and moves sheets in formulas, names and validations of every sheet", async () => {
		const fixture: Fixture = {
			sheets: [
				{ name: "Jan", body: DATA },
				{
					name: "Feb",
					body:
						'<sheetData><row r="1"><c r="A1"><f>Jan!A1+SUM(Jan:Mar!A1)</f><v>0</v></c></row></sheetData>' +
						'<dataValidations count="1"><dataValidation type="list" sqref="B1"><formula1>Jan!$A$1:$A$3</formula1></dataValidation></dataValidations>'
				},
				{ name: "Mar", body: "<sheetData/>" }
			],
			workbookTail: '<definedNames><definedName name="n">Jan!$A$1</definedName></definedNames>'
		}
		const renamed = await edited(fixture, { kind: "renameSheet", sheet: 0, name: "January 2026" }, [
			"formulas",
			"dataValidations",
			"definedNames"
		])

		expect(renamed.files["xl/worksheets/sheet2.xml"]).toContain("<f>'January 2026'!A1+SUM('January 2026:Mar'!A1)</f>")
		expect(renamed.files["xl/worksheets/sheet2.xml"]).toContain("<formula1>'January 2026'!$A$1:$A$3</formula1>")
		expect(renamed.files["xl/workbook.xml"]).toContain(">'January 2026'!$A$1</definedName>")

		const moved = await edited(fixture, { kind: "moveSheet", sheet: 0, to: 2 }, ["formulas"])

		expect(moved.files["xl/worksheets/sheet2.xml"]).toContain("<f>Jan!A1+SUM('Mar:Jan'!A1)</f>")
	})
})

describe("cut and paste over x14 extensions", () => {
	const DV_URI = "{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}"
	const CF_URI = "{78C0D931-6437-407d-A8EE-F0AAD7539E65}"

	function validations(cells: readonly string[]): string {
		return (
			`<ext uri="${DV_URI}" xmlns:x14="${X14}"><x14:dataValidations count="${cells.length}" xmlns:xm="${XM}">` +
			cells
				.map(
					cell =>
						`<x14:dataValidation type="list"><x14:formula1><xm:f>Data!$C$1:$C$3</xm:f></x14:formula1><xm:sqref>${cell}</xm:sqref></x14:dataValidation>`
				)
				.join("") +
			"</x14:dataValidations></ext>"
		)
	}

	function formats(cells: readonly string[]): string {
		return (
			`<ext uri="${CF_URI}" xmlns:x14="${X14}"><x14:conditionalFormattings>` +
			cells
				.map(
					(cell, k) =>
						`<x14:conditionalFormatting xmlns:xm="${XM}"><x14:cfRule type="expression" priority="${k + 1}" id="{${k + 1}}"><xm:f>Data!$B$1&gt;0</xm:f></x14:cfRule><xm:sqref>${cell}</xm:sqref></x14:conditionalFormatting>`
				)
				.join("") +
			"</x14:conditionalFormattings></ext>"
		)
	}

	// Cuts A10:A11 and pastes it over B2:B3; the saved sheet.
	async function pasted(exts: string): Promise<string> {
		const workbook = await openWorkbook(buildFixture(sheetBody(`${DATA}<extLst>${exts}</extLst>`)))

		await workbook.load(0)

		const result = await planMove(workbook, {
			sheet: "Data",
			range: { startRow: 9, startCol: 0, endRow: 10, endCol: 0 },
			to: "Data",
			destination: { startRow: 1, startCol: 1, endRow: 2, endCol: 1 }
		})

		if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.refusal)}`)

		result.plan.apply()

		return parts(await saved(workbook))["xl/worksheets/sheet1.xml"] ?? ""
	}

	it("counts the validations left once", async () => {
		const sheet = await pasted(validations(["B2", "B3", "B5"]))

		expect(sheet).toContain('<x14:dataValidations count="1"')
		expect(sheet).toContain("<xm:sqref>B5</xm:sqref>")
		expect(sheet).not.toContain("<xm:sqref>B2</xm:sqref>")
	})

	it("drops a container written over whole with its ext, and the extension list with its last ext", async () => {
		const kept = await pasted(validations(["B2", "B3"]) + formats(["D1"]))

		expect(kept).not.toContain("dataValidation")
		expect(kept).not.toContain(DV_URI)
		expect(kept).toContain("<xm:sqref>D1</xm:sqref>")

		expect(await pasted(validations(["B2", "B3"]))).not.toContain("extLst")
	})

	it("drops x14 conditional formats written over whole the same way", async () => {
		const kept = await pasted(formats(["B2", "B3"]) + validations(["D1"]))

		expect(kept).not.toContain("conditionalFormatting")
		expect(kept).not.toContain(CF_URI)
		expect(kept).toContain('<x14:dataValidations count="1"')

		const some = await pasted(formats(["B2", "D1"]))

		expect(some).toContain("<x14:conditionalFormattings><x14:conditionalFormatting")
		expect(some).toContain("<xm:sqref>D1</xm:sqref>")
		expect(await pasted(formats(["B2", "B3"]))).not.toContain("extLst")
	})
})

describe("the catalogue", () => {
	it("has a test for every entry", () => {
		expect(REF_CONSTRUCTS.filter(construct => !covered.has(construct))).toEqual([])
	})
})
