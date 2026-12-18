import { describe, expect, it } from "vitest"
import { CellFlag } from "../core/sheet/protocol"
import { parts } from "./xlsxWriteFixtures"
import { cells, changeOf, firstTile, openFixture, savedBytes, tileEntry, tileTexts } from "./sheetSessionFixtures"

// Legacy array formulas (Ctrl+Shift+Enter) over a block of cells calculate as Excel does
// (support.microsoft.com "Guidelines and examples of array formulas"): the array the formula gives fills the block, a
// single row or column (or one value) repeated over it and #N/A past a smaller array's end. An edit to what they read
// calculates the block again, shown and saved.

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

async function block(body: string) {
	const { session, info } = await openFixture({ sheets: [{ name: "One", body: `<sheetData>${body}</sheetData>` }] })
	const sheet = info.sheets[0]?.id ?? 0
	const texts = async (keys: readonly string[]): Promise<(string | undefined)[]> => {
		const shown = tileTexts(await firstTile(session, sheet))

		return keys.map(key => shown.get(key))
	}

	return { session, sheet, texts }
}

describe("sheet session: a legacy array formula over a block", () => {
	it("fills its block with TRANSPOSE again once what it reads changes, shown and saved", async () => {
		// A1:C1 = 1,2,3; E1:E3 = {=TRANSPOSE(A1:C1)}.
		const { session, sheet, texts } = await block(
			'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c><c r="E1"><f t="array" ref="E1:E3">TRANSPOSE(A1:C1)</f><v>1</v></c></row>' +
				'<row r="2"><c r="E2"><v>2</v></c></row><row r="3"><c r="E3"><v>3</v></c></row>'
		)

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[0, 1, "20"],
					[0, 2, "30"]
				])
			})
		)
		expect(await texts(["0,4", "1,4", "2,4"])).toEqual(["1", "20", "30"])

		// Calculated, not a result kept from the file.
		expect((tileEntry(await firstTile(session, sheet), 0, 4)?.flags ?? 0) & CellFlag.CACHED).toBe(0)

		const { sheet: xml, workbook } = await savedSheet(session)

		expect(cellXml(xml, "E1")).toContain('<f t="array" ref="E1:E3">TRANSPOSE(A1:C1)</f><v>1</v>')
		expect(cellXml(xml, "E2")).toContain("<v>20</v>")
		expect(cellXml(xml, "E3")).toContain("<v>30</v>")
		expect(fullCalc(workbook)).toBe(false)
		session.close()
	})

	it("calculates MMULT over a 2x2 block", async () => {
		const { session, sheet, texts } = await block(
			'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="D1"><f t="array" ref="D1:E2">MMULT(A1:B2,A1:B2)</f><v>7</v></c><c r="E1"><v>10</v></c></row>' +
				'<row r="2"><c r="A2"><v>3</v></c><c r="B2"><v>4</v></c><c r="D2"><v>15</v></c><c r="E2"><v>22</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "2"]]) }))
		// [[2,2],[3,4]]^2 = [[10,12],[18,22]]
		expect(await texts(["0,3", "0,4", "1,3", "1,4"])).toEqual(["10", "12", "18", "22"])
		session.close()
	})

	it("repeats one value, a row or a column over the block and gives #N/A past a smaller array", async () => {
		const { session, sheet, texts } = await block(
			'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c>' +
				'<c r="D1"><f t="array" ref="D1:D2">SUM(A1:B1)</f><v>3</v></c>' +
				'<c r="F1"><f t="array" ref="F1:G2">A1:B1*2</f><v>2</v></c><c r="G1"><v>4</v></c>' +
				'<c r="I1"><f t="array" ref="I1:I3">TRANSPOSE(A1:B1)</f><v>1</v></c></row>' +
				'<row r="2"><c r="D2"><v>3</v></c><c r="F2"><v>2</v></c><c r="G2"><v>4</v></c><c r="I2"><v>2</v></c></row>' +
				'<row r="3"><c r="I3" t="e"><v>#N/A</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "5"]]) }))
		expect(await texts(["0,3", "1,3"])).toEqual(["7", "7"])
		expect(await texts(["0,5", "0,6", "1,5", "1,6"])).toEqual(["10", "4", "10", "4"])
		expect(await texts(["0,8", "1,8", "2,8"])).toEqual(["5", "2", "#N/A"])
		session.close()
	})

	it("moves with a row inserted above it and calculates where it lands", async () => {
		const { session, sheet, texts } = await block(
			'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="D1"><f t="array" ref="D1:D2">TRANSPOSE(A1:B1)</f><v>1</v></c></row>' +
				'<row r="2"><c r="D2"><v>2</v></c></row>'
		)

		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 }))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 1, "7"]]) }))
		expect(await texts(["1,3", "2,3"])).toEqual(["1", "7"])

		const { sheet: xml } = await savedSheet(session)

		expect(cellXml(xml, "D2")).toContain('<f t="array" ref="D2:D3">TRANSPOSE(A2:B2)</f>')
		expect(cellXml(xml, "D3")).toContain("<v>7</v>")
		session.close()
	})

	it("keeps the file's results over a block calling a function the engine lacks", async () => {
		const { session, sheet, texts } = await block(
			'<row r="1"><c r="A1"><v>1</v></c><c r="D1"><f t="array" ref="D1:D2">GETPIVOTDATA(A1,A2)</f><v>5</v></c></row>' +
				'<row r="2"><c r="A2"><v>2</v></c><c r="D2"><v>6</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "3"]]) }))
		expect(await texts(["0,3", "1,3"])).toEqual(["5", "6"])
		expect(fullCalc((await savedSheet(session)).workbook)).toBe(true)
		session.close()
	})

	it("keeps the file's results over a block larger than the engine makes an array of", async () => {
		// D1:D200001 = {=A1*2}: one value repeated over 200,001 cells, past the engine's array cap.
		const { session, sheet, texts } = await block(
			'<row r="1"><c r="A1"><v>1</v></c><c r="D1"><f t="array" ref="D1:D200001">A1*2</f><v>2</v></c></row>' +
				'<row r="2"><c r="D2"><v>2</v></c></row>'
		)

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "5"]]) }))
		expect(await texts(["0,3", "1,3"])).toEqual(["2", "2"])
		expect((tileEntry(await firstTile(session, sheet), 0, 3)?.flags ?? 0) & CellFlag.CACHED).not.toBe(0)

		const { sheet: xml, workbook } = await savedSheet(session)

		expect(cellXml(xml, "D1")).toContain('<f t="array" ref="D1:D200001">A1*2</f><v>2</v>')
		expect(cellXml(xml, "D2")).toContain("<v>2</v>")
		expect(fullCalc(workbook)).toBe(true)
		session.close()
	})
})
