import { describe, expect, it } from "vitest"
import { CellFlag, type SheetCommand, type SheetRange } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { parts } from "./xlsxWriteFixtures"
import { cells, changeOf, firstTile, openFixture, refusalOf, savedBytes, tileEntry, tileTexts, IMMEDIATE } from "./sheetSessionFixtures"
import { odsBytes, odsContent, table } from "./odsFixtures"
import { relationship, TYPES } from "./xlsxRefsFixtures"

// Ctrl+Shift+Enter over a selection enters one legacy array formula over it (Excel's and Calc's array entry): stored
// in the first cell with the selection as its ref, the array it gives filling the selection, one undo step.

function cellXml(sheet: string, ref: string): string {
	return new RegExp(`<c r="${ref}"[^>]*>.*?</c>`).exec(sheet)?.[0] ?? ""
}

function range(startRow: number, startCol: number, endRow: number, endCol: number): SheetRange {
	return { startRow, startCol, endRow, endCol }
}

function array(sheet: number, at: SheetRange, entry: string): SheetCommand {
	return { type: "cells.array", sheet, range: at, entry }
}

const VALUES =
	'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c></row>' +
	'<row r="2"><c r="A2"><v>4</v></c><c r="B2"><v>5</v></c><c r="C2"><v>6</v></c></row>' +
	'<row r="3"><c r="A3"><v>7</v></c><c r="B3"><v>8</v></c><c r="C3"><v>9</v></c></row>'

async function sheetOf(body: string, extra = "") {
	const { session, info } = await openFixture({ sheets: [{ name: "One", body: `<sheetData>${body}</sheetData>${extra}` }] })
	const sheet = info.sheets[0]?.id ?? 0
	const texts = async (keys: readonly string[]): Promise<(string | undefined)[]> => {
		const shown = tileTexts(await firstTile(session, sheet))

		return keys.map(key => shown.get(key))
	}
	const saved = async (): Promise<string> => parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

	return { session, sheet, texts, saved }
}

describe("sheet session: an array formula entered over a range", () => {
	it("fills the range with the array, saves one array formula and recalculates once what it reads changes", async () => {
		const { session, sheet, texts, saved } = await sheetOf(VALUES)

		changeOf(await session.command(array(sheet, range(0, 4, 2, 4), "=A1:A3*10")))
		expect(await texts(["0,4", "1,4", "2,4"])).toEqual(["10", "40", "70"])

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 0, "5"]]) }))
		expect(await texts(["1,4"])).toEqual(["50"])

		const xml = await saved()

		expect(cellXml(xml, "E1")).toContain('<f t="array" ref="E1:E3">A1:A3*10</f><v>10</v>')
		expect(cellXml(xml, "E2")).not.toContain("<f")
		expect(cellXml(xml, "E2")).toContain("<v>50</v>")
		expect(cellXml(xml, "E3")).toContain("<v>70</v>")
		session.close()
	})

	it("repeats a single row over a block and gives #N/A past the array, as Excel fills a larger selection", async () => {
		const { session, sheet, texts } = await sheetOf(VALUES)

		changeOf(await session.command(array(sheet, range(4, 0, 5, 3), "=A1:C1*2")))
		expect(await texts(["4,0", "4,1", "4,2", "4,3", "5,0", "5,2"])).toEqual(["2", "4", "6", "#N/A", "2", "6"])
		session.close()
	})

	it("calculates MMULT over a 2x2 block and is one undo step", async () => {
		const { session, sheet, texts } = await sheetOf(VALUES)

		changeOf(await session.command(array(sheet, range(4, 0, 5, 1), "=MMULT(A1:B2,A1:B2)")))
		// [[1,2],[4,5]]^2 = [[9,12],[24,33]]
		expect(await texts(["4,0", "4,1", "5,0", "5,1"])).toEqual(["9", "12", "24", "33"])

		await session.undo()
		expect(await texts(["4,0", "4,1", "5,0", "5,1"])).toEqual([undefined, undefined, undefined, undefined])

		await session.redo()
		expect(await texts(["4,0", "5,1"])).toEqual(["9", "33"])
		session.close()
	})

	it("over one cell stores a single-cell array formula giving the array's first value", async () => {
		const { session, sheet, texts, saved } = await sheetOf(VALUES)

		changeOf(await session.command(array(sheet, range(4, 4, 4, 4), "=A1:A3*2")))
		expect(await texts(["4,4", "5,4"])).toEqual(["2", undefined])
		expect(cellXml(await saved(), "E5")).toContain('<f t="array" ref="E5">A1:A3*2</f>')
		session.close()
	})

	it("re-enters an existing array over its whole range from one of its cells, and keeps a part of it refused", async () => {
		const { session, sheet, texts, saved } = await sheetOf(VALUES)

		changeOf(await session.command(array(sheet, range(0, 4, 2, 4), "=A1:A3*10")))

		// Typed into one cell of the array as an ordinary entry, or entered over part of it: refused.
		expect(refusalOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 4, "=1"]]) }))).toBe("arrayFormula")
		expect(refusalOf(await session.command(array(sheet, range(1, 4, 3, 4), "=1")))).toBe("arrayFormula")

		// Entered from its middle cell: the whole array takes the new formula.
		changeOf(await session.command(array(sheet, range(1, 4, 1, 4), "=B1:B3*10")))
		expect(await texts(["0,4", "1,4", "2,4"])).toEqual(["20", "50", "80"])

		// Entered over a range holding all of it: the old array is replaced.
		changeOf(await session.command(array(sheet, range(0, 4, 3, 4), "=C1:C3")))
		expect(await texts(["0,4", "1,4", "2,4", "3,4"])).toEqual(["3", "6", "9", "#N/A"])

		const xml = await saved()

		expect(cellXml(xml, "E1")).toContain('<f t="array" ref="E1:E4">C1:C3</f>')
		expect(xml.match(/t="array"/g)?.length).toBe(1)

		// Cleared as a whole, it goes.
		changeOf(await session.command({ type: "cells.clear", sheet, ranges: [range(0, 4, 3, 4)], what: "contents" }))
		expect(await texts(["0,4", "3,4"])).toEqual([undefined, undefined])
		session.close()
	})

	it("refuses an entry that is no formula, a merged cell, a malformed formula and a range past the array cap", async () => {
		const { session, sheet } = await sheetOf(VALUES, '<mergeCells count="1"><mergeCell ref="G1:H1"/></mergeCells>')

		expect(refusalOf(await session.command(array(sheet, range(4, 0, 5, 0), "5")))).toBe("formula")
		expect(refusalOf(await session.command(array(sheet, range(4, 0, 5, 0), "=SUM(")))).toBe("formula")
		expect(refusalOf(await session.command(array(sheet, range(0, 5, 1, 6), "=A1")))).toBe("merged")
		expect(refusalOf(await session.command(array(sheet, range(0, 0, 300_000, 0), "=A1")))).toBe("tooLarge")
		session.close()
	})

	it("refuses a multi-cell array formula over a table", async () => {
		const tablePart =
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="T" displayName="T" ref="F1:G3"><autoFilter ref="F1:G3"/><tableColumns count="2"><tableColumn id="1" name="K"/><tableColumn id="2" name="V"/></tableColumns></table>'
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						`<sheetData>${VALUES.replace("</row>", '<c r="F1" t="inlineStr"><is><t>K</t></is></c><c r="G1" t="inlineStr"><is><t>V</t></is></c></row>')}</sheetData>` +
						'<tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
					rels: relationship("rId1", "table", "../tables/table1.xml")
				}
			],
			parts: { "xl/tables/table1.xml": { text: tablePart, type: TYPES.table } }
		})
		const sheet = info.sheets[0]?.id ?? 0
		const result = await session.command(array(sheet, range(1, 6, 2, 6), "=A2:A3"))

		expect(result.ok).toBe(false)

		if (!result.ok) expect(result.refusal).toEqual({ reason: "arrayFormula", detail: "table" })

		// Next to the table it is entered.
		changeOf(await session.command(array(sheet, range(1, 8, 2, 8), "=A2:A3")))
		session.close()
	})

	it("refuses a single cell in a table header, whose text names the column, and enters one in the table's body", async () => {
		const tablePart =
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="T" displayName="T" ref="F1:G3"><autoFilter ref="F1:G3"/><tableColumns count="2"><tableColumn id="1" name="K"/><tableColumn id="2" name="V"/></tableColumns></table>'
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						`<sheetData>${VALUES.replace("</row>", '<c r="F1" t="inlineStr"><is><t>K</t></is></c><c r="G1" t="inlineStr"><is><t>V</t></is></c></row>')}</sheetData>` +
						'<tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
					rels: relationship("rId1", "table", "../tables/table1.xml")
				}
			],
			parts: { "xl/tables/table1.xml": { text: tablePart, type: TYPES.table } }
		})
		const sheet = info.sheets[0]?.id ?? 0

		expect(refusalOf(await session.command(array(sheet, range(0, 6, 0, 6), "=A1")))).toBe("tableHeader")
		expect(tileTexts(await firstTile(session, sheet)).get("0,6")).toBe("V")

		changeOf(await session.command(array(sheet, range(1, 6, 1, 6), "=A1:A3*2")))
		expect(tileTexts(await firstTile(session, sheet)).get("1,6")).toBe("2")
		session.close()
	})

	it("refuses a locked cell of a protected sheet", async () => {
		const { session, sheet } = await sheetOf(VALUES, '<sheetProtection sheet="1"/>')

		expect(refusalOf(await session.command(array(sheet, range(4, 0, 5, 0), "=A1:A2")))).toBe("protectedSheet")
		session.close()
	})

	it("gives every cell of an array its formula to edit from, and re-enters it from one of them unchanged", async () => {
		const { session, sheet, texts } = await sheetOf(VALUES)

		changeOf(await session.command(array(sheet, range(0, 4, 2, 4), "=A1:A3*10")))

		const tile = await firstTile(session, sheet)

		for (const row of [0, 1, 2]) {
			const entry = tileEntry(tile, row, 4)

			expect(entry?.input).toBe("=A1:A3*10")
			expect((entry?.flags ?? 0) & CellFlag.FORMULA).toBe(CellFlag.FORMULA)
		}

		expect(tileEntry(tile, 1, 0)?.input).toBeNull()

		const detail = await session.query("cell", { sheet, row: 2, col: 4 })

		expect(detail.input).toBe("=A1:A3*10")

		// What its last cell holds, entered again from it with Ctrl+Shift+Enter: the array as it was.
		changeOf(await session.command(array(sheet, range(2, 4, 2, 4), detail.input)))
		expect(await texts(["0,4", "1,4", "2,4"])).toEqual(["10", "40", "70"])

		// Undone, the cells hold no array and edit from their values.
		await session.undo()
		await session.undo()
		expect(tileEntry(await firstTile(session, sheet), 1, 4)).toBeNull()
		session.close()
	})

	// Excel never holds a block back for another array: the dynamic array it meets shows #SPILL!.
	it.each([
		["reaching below it", "=SORT(A1:A5)", ["1", "2", "3", "4", "5"]],
		["ending within it", "=SORT(A1:A3)", ["1", "3", "5", undefined, undefined]]
	])("fills a range over part of a dynamic array's spill %s", async (_name, sort, sorted) => {
		const { session, sheet, texts, saved } = await sheetOf("")
		const column = ["0,3", "1,3", "2,3", "3,3", "4,3"]
		const filled = ["0,2", "1,2", "2,2", ...column]

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[0, 0, "5"],
					[1, 0, "3"],
					[2, 0, "1"],
					[3, 0, "4"],
					[4, 0, "2"],
					[0, 3, sort]
				])
			})
		)
		expect(await texts(column)).toEqual(sorted)

		// D1 spills through D2:D3, which the block C2:D3 takes.
		changeOf(await session.command(array(sheet, range(1, 2, 2, 3), "=A1:A1*3")))

		const entered = [undefined, "15", "15", "#SPILL!", "15", "15", undefined, undefined]
		const check = async (): Promise<void> => {
			expect(await texts(filled)).toEqual(entered)

			const xml = await saved()

			expect(cellXml(xml, "C2")).toContain('<f t="array" ref="C2:D3">A1:A1*3</f><v>15</v>')
			for (const cell of ["D2", "C3", "D3"]) expect(cellXml(xml, cell)).toContain("<v>15</v>")
			expect(cellXml(xml, "D1")).toContain('<f t="array" ref="D1">')
			expect(cellXml(xml, "D1")).toContain("<v>#SPILL!</v>")
			expect(xml).not.toContain('<c r="D5"><v>')
		}

		await check()
		await session.undo()
		expect(await texts(filled)).toEqual([undefined, undefined, undefined, ...sorted])
		await session.redo()
		await check()

		// Cleared, the block leaves the cells to the dynamic array again.
		changeOf(await session.command({ type: "cells.clear", sheet, ranges: [range(1, 2, 2, 3)], what: "contents" }))
		expect(await texts(filled)).toEqual([undefined, undefined, undefined, ...sorted])
		await session.undo()
		await check()
		session.close()
	})

	it("fills a range starting at a dynamic array's own cell, over part of another's spill", async () => {
		const { session, sheet, texts } = await sheetOf("")

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[0, 0, "5"],
					[0, 3, "=SEQUENCE(3)"],
					[1, 2, "=SEQUENCE(4,1,7)"]
				])
			})
		)
		expect(await texts(["0,3", "1,3", "2,3", "1,2", "4,2"])).toEqual(["1", "2", "3", "7", "10"])

		changeOf(await session.command(array(sheet, range(1, 2, 2, 3), "=A1:A1*3")))
		expect(await texts(["0,3", "1,2", "1,3", "2,2", "2,3", "3,2", "4,2"])).toEqual([
			"#SPILL!",
			"15",
			"15",
			"15",
			"15",
			undefined,
			undefined
		])

		await session.undo()
		expect(await texts(["0,3", "1,3", "2,3", "1,2", "4,2"])).toEqual(["1", "2", "3", "7", "10"])
		session.close()
	})

	it("enters the array on every sheet of a group", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{ name: "One", body: `<sheetData>${VALUES}</sheetData>` },
				{ name: "Two", body: `<sheetData>${VALUES}</sheetData>` }
			]
		})
		const [one, two] = info.sheets.map(sheet => sheet.id) as [number, number]

		changeOf(await session.command({ type: "sheets.group", sheets: [one, two], command: array(one, range(0, 4, 2, 4), "=A1:A3*10") }))

		for (const sheet of [one, two]) expect(tileTexts(await firstTile(session, sheet)).get("2,4")).toBe("70")

		changeOf(await session.undo())

		for (const sheet of [one, two]) expect(tileTexts(await firstTile(session, sheet)).get("2,4")).toBeUndefined()
		session.close()
	})

	it("saves to an OpenDocument spreadsheet as a matrix formula over the range", async () => {
		const host = inThreadSheetHost()
		const cell = (value: number): string =>
			`<table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell>`
		const bytes = odsBytes({ body: table("One", [1, 2, 3].map(value => `<table:table-row>${cell(value)}</table:table-row>`).join("")) })
		const opened = await host.open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const session = opened.session
		const sheet = opened.info.sheets[0]?.id ?? 0

		await session.intent()
		changeOf(await session.command(array(sheet, range(0, 2, 2, 2), "=A1:A3*3")))

		const shown = tileTexts(await firstTile(session, sheet))

		expect(["0,2", "1,2", "2,2"].map(key => shown.get(key))).toEqual(["3", "6", "9"])

		const saved = await session.save()

		if (!saved.ok) throw new Error(saved.reason)

		const content = odsContent(saved.bytes)

		expect(content).toMatch(/table:formula="of:=\[\.A1:\.A3\]\*3"[^>]*table:number-matrix-columns-spanned="1"/)
		expect(content).toMatch(/table:number-matrix-rows-spanned="3"/)
		session.close()
	})
})
