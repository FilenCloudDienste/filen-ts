import { describe, expect, it } from "vitest"
import { CellFlag } from "../core/sheet/protocol"
import { STYLES, parts } from "./xlsxWriteFixtures"
import { cells, changeOf, firstTile, openFixture, savedBytes, tileEntry, tileTexts } from "./sheetSessionFixtures"

// Data tables (support.microsoft.com "Calculate multiple results by using a data table"; ECMA-376 Part 1
// §18.3.1.40): each result is the formula cell's result with the input cell taking the table's value, the formulas
// between the two calculated again for it. An edit to anything those formulas read calculates the table again, shown
// and saved, the input cell and the formula cells keeping their own results.

function cellXml(sheet: string, ref: string): string {
	return new RegExp(`<c r="${ref}"[^>]*>.*?</c>`).exec(sheet)?.[0] ?? ""
}

async function savedSheet(session: Parameters<typeof savedBytes>[0]): Promise<{ sheet: string; workbook: string }> {
	const files = parts(await savedBytes(session))

	return { sheet: files["xl/worksheets/sheet1.xml"] ?? "", workbook: files["xl/workbook.xml"] ?? "" }
}

function fullCalc(workbook: string): boolean {
	return /<calcPr[^>]*\sfullCalcOnLoad="(?:1|true)"/.test(workbook)
}

async function open(body: string) {
	const { session, info } = await openFixture({ sheets: [{ name: "One", body: `<sheetData>${body}</sheetData>` }] })
	const sheet = info.sheets[0]?.id ?? 0
	const texts = async (keys: readonly string[]): Promise<(string | undefined)[]> => {
		const shown = tileTexts(await firstTile(session, sheet))

		return keys.map(key => shown.get(key))
	}
	const cached = async (row: number, col: number): Promise<boolean> =>
		((tileEntry(await firstTile(session, sheet), row, col)?.flags ?? 0) & CellFlag.CACHED) !== 0

	return { session, sheet, texts, cached }
}

// A1 input 5, D1 100, C1 = A1+D1, B3 = C1*2; values 1,2,3 in A4:A6 and the table B4:B6 (input A1, values down a column).
const COLUMN_TABLE =
	'<row r="1"><c r="A1"><v>5</v></c><c r="C1"><f>A1+D1</f><v>105</v></c><c r="D1"><v>100</v></c></row>' +
	'<row r="3"><c r="B3"><f>C1*2</f><v>210</v></c></row>' +
	'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><f t="dataTable" ref="B4:B6" dt2D="0" dtr="0" r1="A1"/><v>202</v></c></row>' +
	'<row r="5"><c r="A5"><v>2</v></c><c r="B5"><v>204</v></c></row>' +
	'<row r="6"><c r="A6"><v>3</v></c><c r="B6"><v>206</v></c></row>'

describe("sheet session: a data table", () => {
	it("calculates again once what its formula reads changes, shown and saved", async () => {
		const { session, sheet, texts, cached } = await open(COLUMN_TABLE)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 3, "200"]]) }))
		expect(await texts(["3,1", "4,1", "5,1"])).toEqual(["402", "404", "406"])
		// The input cell and the formula cells keep their own results.
		expect(await texts(["0,0", "0,2", "2,1"])).toEqual(["5", "205", "410"])
		expect(await cached(3, 1)).toBe(false)

		const { sheet: xml, workbook } = await savedSheet(session)

		expect(cellXml(xml, "B4")).toContain('<f t="dataTable" ref="B4:B6" dt2D="0" dtr="0" r1="A1"/><v>402</v>')
		expect(cellXml(xml, "B5")).toContain("<v>404</v>")
		expect(cellXml(xml, "B6")).toContain("<v>406</v>")
		expect(cellXml(xml, "A1")).toContain("<v>5</v>")
		expect(fullCalc(workbook)).toBe(false)
		session.close()
	})

	it("draws other random numbers for each of its values, beside a dynamic array too", async () => {
		const { session, sheet, texts } = await open(COLUMN_TABLE)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 2, "=RAND()"]]) }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 5, "=RANDARRAY(3)"]]) }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 2, "=RAND()+0*A1"]]) }))

		const drawn = await texts(["2,1", "3,1", "4,1", "5,1", "0,5", "1,5", "2,5"])

		expect(drawn).not.toContain(undefined)
		expect(new Set(drawn).size).toBe(7)
		session.close()
	})

	it("fills its cells over part of a dynamic array's spill, which shows #SPILL!", async () => {
		const { session, sheet, texts } = await open('<row r="1"><c r="A1"><v>4</v></c></row>')
		const shown = ["1,5", "2,5", "3,5", "4,4", "4,5", "5,4", "5,5"]
		const table = ["#SPILL!", undefined, undefined, "7", "0", "10", "0"]

		// F2 spills over F2:F5; the table D4:F6 fills E5:F6, F4 its second formula cell.
		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[1, 5, "=SEQUENCE(4)"],
					[3, 4, "=A1*3+1"],
					[4, 3, "2"],
					[5, 3, "3"]
				])
			})
		)
		expect(await texts(shown)).toEqual(["1", "2", "3", undefined, "4", undefined, undefined])

		changeOf(
			await session.command({
				type: "whatIf.dataTable",
				sheet,
				range: { startRow: 3, startCol: 3, endRow: 5, endCol: 5 },
				rowInput: null,
				colInput: { row: 0, col: 0 }
			})
		)
		expect(await texts(shown)).toEqual(table)
		await session.undo()
		expect(await texts(shown)).toEqual(["1", "2", "3", undefined, "4", undefined, undefined])
		await session.redo()
		expect(await texts(shown)).toEqual(table)
		session.close()
	})

	it("calculates again when a value of the table changes", async () => {
		const { session, sheet, texts } = await open(COLUMN_TABLE)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[4, 0, "10"]]) }))
		expect(await texts(["3,1", "4,1", "5,1"])).toEqual(["202", "220", "206"])
		session.close()
	})

	it("stays as it is when only the input cell changes", async () => {
		const { session, sheet, texts } = await open(COLUMN_TABLE)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "50"]]) }))
		expect(await texts(["2,1", "3,1", "4,1", "5,1"])).toEqual(["300", "202", "204", "206"])
		session.close()
	})

	it("calculates again where its formula's own result does not change", async () => {
		// B3 = IF(A1>2,D1,0) is 0 at A1 = 1; the table gives D1 for its value 3.
		const { session, sheet, texts } = await open(
			'<row r="1"><c r="A1"><v>1</v></c><c r="D1"><v>100</v></c></row>' +
				'<row r="3"><c r="B3"><f>IF(A1&gt;2,D1,0)</f><v>0</v></c></row>' +
				'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><f t="dataTable" ref="B4:B5" dt2D="0" dtr="0" r1="A1"/><v>0</v></c></row>' +
				'<row r="5"><c r="A5"><v>3</v></c><c r="B5"><v>100</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 3, "7"]]) }))
		expect(await texts(["2,1", "3,1", "4,1"])).toEqual(["0", "0", "7"])
		session.close()
	})

	it("calculates with the numbers the cells between show under precision as displayed", async () => {
		// A1 input 1, C1 = A1/3 shown 0.33, B3 = C1*3000+D1; the table B4:B5 for 1 and 2.
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="C1" s="2"><f>A1/3</f><v>0.33</v></c><c r="D1"><v>0</v></c></row>' +
						'<row r="3"><c r="B3"><f>C1*3000+D1</f><v>990</v></c></row>' +
						'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><f t="dataTable" ref="B4:B5" dt2D="0" dtr="0" r1="A1"/><v>990</v></c></row>' +
						'<row r="5"><c r="A5"><v>2</v></c><c r="B5"><v>2010</v></c></row></sheetData>'
				}
			],
			styles: STYLES.replace(
				/<cellXfs count="2">(.*?)<\/cellXfs>/u,
				'<cellXfs count="3">$1<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
			),
			workbookTail: '<calcPr calcId="191029" fullPrecision="0"/>'
		})
		const sheet = info.sheets[0]?.id ?? 0

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 3, "1"]]) }))

		const shown = tileTexts(await firstTile(session, sheet))

		expect(["0,2", "2,1", "3,1", "4,1"].map(key => shown.get(key))).toEqual(["0.33", "991", "991", "2011"])
		expect(cellXml((await savedSheet(session)).sheet, "B5")).toContain("<v>2011</v>")
		session.close()
	})

	it("calculates a table of values across a row, a formula per row", async () => {
		// A1 input; A3 = A1*10, A4 = A1+1; values 1,2 in B2:C2; the table B3:C4 (dtr).
		const { session, sheet, texts } = await open(
			'<row r="1"><c r="A1"><v>0</v></c></row>' +
				'<row r="2"><c r="B2"><v>1</v></c><c r="C2"><v>2</v></c></row>' +
				'<row r="3"><c r="A3"><f>A1*10</f><v>0</v></c><c r="B3"><f t="dataTable" ref="B3:C4" dt2D="0" dtr="1" r1="A1"/><v>0</v></c><c r="C3"><v>0</v></c></row>' +
				'<row r="4"><c r="A4"><f>A1+1</f><v>1</v></c><c r="B4"><v>0</v></c><c r="C4"><v>0</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 2, "5"]]) }))
		expect(await texts(["2,1", "2,2", "3,1", "3,2"])).toEqual(["10", "50", "2", "6"])
		session.close()
	})

	it("calculates a two-variable table", async () => {
		// A1, B1 inputs; A3 = A1*B1; row values 2,3 in B3:C3 (r1 = A1), column values 10,20 in A4:A5 (r2 = B1).
		const { session, sheet, texts } = await open(
			'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>1</v></c></row>' +
				'<row r="3"><c r="A3"><f>A1*B1</f><v>1</v></c><c r="B3"><v>2</v></c><c r="C3"><v>3</v></c></row>' +
				'<row r="4"><c r="A4"><v>10</v></c><c r="B4"><f t="dataTable" ref="B4:C5" dt2D="1" dtr="1" r1="A1" r2="B1"/><v>0</v></c><c r="C4"><v>0</v></c></row>' +
				'<row r="5"><c r="A5"><v>20</v></c><c r="B5"><v>0</v></c><c r="C5"><v>0</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[3, 0, "11"]]) }))
		expect(await texts(["3,1", "3,2", "4,1", "4,2"])).toEqual(["22", "33", "40", "60"])
		expect(await texts(["0,0", "0,1", "2,0"])).toEqual(["1", "1", "1"])
		session.close()
	})

	it("reads an input cell through a SUMIF and a lookup", async () => {
		// B1 = SUMIF(A1:A2,">2"), C1 = VLOOKUP(A1,E1:F3,2,FALSE); B3 = B1+C1; the input A1 takes 1 and 3.
		const { session, sheet, texts } = await open(
			'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>SUMIF(A1:A2,"&gt;2")</f><v>0</v></c><c r="C1"><f>VLOOKUP(A1,E1:F3,2,FALSE)</f><v>10</v></c><c r="E1"><v>1</v></c><c r="F1"><v>10</v></c></row>' +
				'<row r="2"><c r="A2"><v>0</v></c><c r="E2"><v>2</v></c><c r="F2"><v>20</v></c></row>' +
				'<row r="3"><c r="B3"><f>B1+C1</f><v>10</v></c><c r="E3"><v>3</v></c><c r="F3"><v>30</v></c></row>' +
				'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><f t="dataTable" ref="B4:B5" dt2D="0" dtr="0" r1="A1"/><v>10</v></c></row>' +
				'<row r="5"><c r="A5"><v>3</v></c><c r="B5"><v>33</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[2, 5, "300"]]) }))
		expect(await texts(["3,1", "4,1"])).toEqual(["10", "303"])
		// What the table calculated with is set back: the lookup and the criteria sum read the input's own value.
		expect(await texts(["0,1", "0,2", "2,1"])).toEqual(["0", "10", "10"])
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 0, "5"]]) }))
		expect(await texts(["0,1", "3,1", "4,1"])).toEqual(["5", "15", "308"])
		session.close()
	})

	it("calculates what reads the input cell through INDIRECT", async () => {
		// C1 = INDIRECT("A1")*2, B3 = C1+1; the input A1 takes 1 and 2.
		const { session, sheet, texts } = await open(
			'<row r="1"><c r="A1"><v>0</v></c><c r="C1"><f>INDIRECT("A1")*2</f><v>0</v></c></row>' +
				'<row r="3"><c r="B3"><f>C1+1</f><v>1</v></c></row>' +
				'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><f t="dataTable" ref="B4:B5" dt2D="0" dtr="0" r1="A1"/><v>0</v></c></row>' +
				'<row r="5"><c r="A5"><v>2</v></c><c r="B5"><v>0</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[4, 0, "4"]]) }))
		expect(await texts(["3,1", "4,1"])).toEqual(["3", "9"])
		expect(await texts(["0,2", "2,1"])).toEqual(["0", "1"])
		session.close()
	})

	it("calculates again when a cell its INDIRECT reads for a value of the table changes", async () => {
		// C1 = INDIRECT("E"&A1), B3 = C1+0; the input A1 takes 1 and 2, so C1 reads E1 and E2 for the table alone.
		const { session, sheet, texts } = await open(
			'<row r="1"><c r="A1"><v>5</v></c><c r="C1"><f>INDIRECT("E"&amp;A1)</f><v>50</v></c><c r="E1"><v>10</v></c></row>' +
				'<row r="2"><c r="E2"><v>20</v></c></row>' +
				'<row r="3"><c r="B3"><f>C1+0</f><v>50</v></c></row>' +
				'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><f t="dataTable" ref="B4:B5" dt2D="0" dtr="0" r1="A1"/><v>10</v></c></row>' +
				'<row r="5"><c r="A5"><v>2</v></c><c r="B5"><v>20</v></c><c r="E5"><v>50</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 4, "11"]]) }))
		expect(await texts(["3,1", "4,1"])).toEqual(["11", "20"])
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 4, "99"]]) }))
		expect(await texts(["3,1", "4,1"])).toEqual(["11", "99"])
		expect(await texts(["0,2", "2,1"])).toEqual(["50", "50"])
		session.close()
	})

	it("calculates what its INDIRECT reads for a value of the table where that reads the input cell", async () => {
		// C1 = INDIRECT("E"&A1), E1 = A1*100, E2 = A1*1000, B3 = C1+F1: for the value 1 C1 reads E1 at A1 = 1.
		const { session, sheet, texts } = await open(
			'<row r="1"><c r="A1"><v>5</v></c><c r="C1"><f>INDIRECT("E"&amp;A1)</f><v>0</v></c><c r="E1"><f>A1*100</f><v>500</v></c></row>' +
				'<row r="2"><c r="E2"><f>A1*1000</f><v>5000</v></c></row>' +
				'<row r="3"><c r="B3"><f>C1+F1</f><v>0</v></c></row>' +
				'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><f t="dataTable" ref="B4:B5" dt2D="0" dtr="0" r1="A1"/><v>0</v></c></row>' +
				'<row r="5"><c r="A5"><v>2</v></c><c r="B5"><v>0</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 5, "0"]]) }))
		expect(await texts(["3,1", "4,1"])).toEqual(["100", "2000"])
		// What the table calculated with is set back.
		expect(await texts(["0,4", "1,4", "0,2", "2,1"])).toEqual(["500", "5000", "0", "0"])
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 5, "1"]]) }))
		expect(await texts(["3,1", "4,1"])).toEqual(["101", "2001"])
		session.close()
	})

	it("keeps the file's results, marked, where an edit leaves it a case it cannot calculate", async () => {
		const { session, sheet, texts, cached } = await open(COLUMN_TABLE)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 3, "200"]]) }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[3, 3, "=B4+1"]]) }))
		expect(await texts(["3,1", "3,3"])).toEqual(["402", "403"])
		// B3 a dynamic array: what it spills is written after a calculation, not in one of the table's cases.
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[2, 1, "=SEQUENCE(1,2,C1*3,0)"]]) }))
		expect(await texts(["3,1", "4,1", "5,1", "3,3"])).toEqual(["402", "404", "406", "403"])
		expect(await cached(3, 1)).toBe(true)

		const { sheet: xml, workbook } = await savedSheet(session)

		expect(cellXml(xml, "B4")).toContain("<v>402</v>")
		expect(fullCalc(workbook)).toBe(true)
		session.close()
	})

	it("calculates again once an undo leaves it a case it can calculate", async () => {
		const { session, sheet, texts, cached } = await open(COLUMN_TABLE)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[3, 3, "=B4+1"]]) }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[2, 1, "=SEQUENCE(1,2,C1*3,0)"]]) }))
		expect(await texts(["3,1", "4,1", "5,1"])).toEqual(["202", "204", "206"])
		expect(await cached(3, 1)).toBe(true)
		changeOf(await session.undo())
		expect(await texts(["2,1", "3,1", "4,1", "5,1", "3,3"])).toEqual(["210", "202", "204", "206", "203"])
		expect(await cached(3, 1)).toBe(false)
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 3, "200"]]) }))
		expect(await texts(["3,1", "4,1", "5,1", "3,3"])).toEqual(["402", "404", "406", "403"])
		expect(await cached(3, 1)).toBe(false)

		const { sheet: xml, workbook } = await savedSheet(session)

		expect(cellXml(xml, "B4")).toContain("<v>402</v>")
		expect(cellXml(xml, "B6")).toContain("<v>406</v>")
		expect(fullCalc(workbook)).toBe(false)
		session.close()
	})

	it("holds again, marked, where a redo after an undo leaves it a case it cannot calculate", async () => {
		const { session, sheet, texts, cached } = await open(COLUMN_TABLE)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[3, 3, "=B4+1"]]) }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[2, 1, "=SEQUENCE(1,2,C1*3,0)"]]) }))
		expect(await cached(3, 1)).toBe(true)
		changeOf(await session.undo())
		expect(await cached(3, 1)).toBe(false)
		changeOf(await session.redo())
		expect(await texts(["3,1", "4,1", "5,1", "3,3"])).toEqual(["202", "204", "206", "203"])
		expect(await cached(3, 1)).toBe(true)
		expect(fullCalc((await savedSheet(session)).workbook)).toBe(true)
		// Held again, it is tried again once what its formula reads changes.
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[2, 1, "=C1*2"]]) }))
		expect(await texts(["3,1", "4,1", "3,3"])).toEqual(["202", "204", "203"])
		expect(await cached(3, 1)).toBe(false)
		session.close()
	})

	it("holds again, marked, where a redo restores an edit its held results were made stale by", async () => {
		const { session, sheet, texts, cached } = await open(COLUMN_TABLE)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[2, 1, "=SEQUENCE(1,2,C1*3,0)"]]) }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 3, "200"]]) }))
		expect(await cached(3, 1)).toBe(true)
		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(await cached(3, 1)).toBe(false)
		changeOf(await session.redo())
		expect(await texts(["3,1", "4,1", "5,1"])).toEqual(["202", "204", "206"])
		expect(await cached(3, 1)).toBe(true)
		expect(fullCalc((await savedSheet(session)).workbook)).toBe(true)
		session.close()
	})

	it("calculates again once an edit leaves it a case it can calculate, and holds again where one does not", async () => {
		const { session, sheet, texts, cached } = await open(COLUMN_TABLE)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[2, 1, "=SEQUENCE(1,2,C1*3,0)"]]) }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 3, "200"]]) }))
		expect(await texts(["3,1", "4,1"])).toEqual(["202", "204"])
		expect(await cached(3, 1)).toBe(true)
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[2, 1, "=C1*2"]]) }))
		expect(await texts(["3,1", "4,1", "5,1"])).toEqual(["402", "404", "406"])
		expect(await cached(3, 1)).toBe(false)
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[2, 1, "=SEQUENCE(1,2,C1,0)"]]) }))
		expect(await texts(["3,1", "4,1"])).toEqual(["402", "404"])
		expect(await cached(3, 1)).toBe(true)
		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[3, 1, "=C2"]]) }))
		expect(await texts(["4,1", "5,1", "6,1"])).toEqual(["201", "202", "203"])
		expect(await cached(4, 1)).toBe(false)
		expect(fullCalc((await savedSheet(session)).workbook)).toBe(false)
		session.close()
	})

	it("calculates two tables over one formula and an empty input cell", async () => {
		// A1 empty, B3 = A1+D1; one table B4:B5 and another D4:D5 over it.
		const { session, sheet, texts, cached } = await open(
			'<row r="1"><c r="D1"><v>1</v></c></row>' +
				'<row r="3"><c r="B3"><f>A1+D1</f><v>1</v></c><c r="D3"><f>B3*10</f><v>10</v></c></row>' +
				'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><f t="dataTable" ref="B4:B5" dt2D="0" dtr="0" r1="A1"/><v>2</v></c>' +
				'<c r="C4"><v>1</v></c><c r="D4"><f t="dataTable" ref="D4:D5" dt2D="0" dtr="0" r1="A1"/><v>20</v></c></row>' +
				'<row r="5"><c r="A5"><v>2</v></c><c r="B5"><v>3</v></c><c r="C5"><v>2</v></c><c r="D5"><v>30</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 3, "5"]]) }))
		expect(await texts(["3,1", "4,1", "3,3", "4,3"])).toEqual(["6", "7", "60", "70"])
		expect(await texts(["2,1", "2,3"])).toEqual(["5", "50"])
		expect(await cached(3, 1)).toBe(false)
		expect(await cached(3, 3)).toBe(false)
		session.close()
	})

	it("moves with a row inserted above it and calculates where it lands", async () => {
		const { session, sheet, texts } = await open(COLUMN_TABLE)

		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 3, "0"]]) }))
		expect(await texts(["4,1", "5,1", "6,1"])).toEqual(["2", "4", "6"])

		const { sheet: xml } = await savedSheet(session)

		expect(cellXml(xml, "B5")).toContain('<f t="dataTable" ref="B5:B7" r1="A2"/><v>2</v>')
		expect(cellXml(xml, "B7")).toContain("<v>6</v>")
		session.close()
	})

	it("keeps the file's results where its input cell was deleted", async () => {
		const { session, sheet, texts, cached } = await open(COLUMN_TABLE.replace('r1="A1"', 'r1="A1" del1="1"'))

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 3, "200"]]) }))
		expect(await texts(["3,1", "4,1", "5,1"])).toEqual(["202", "204", "206"])
		expect(await cached(3, 1)).toBe(true)
		expect(fullCalc((await savedSheet(session)).workbook)).toBe(true)
		session.close()
	})
})
