import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { CellFlag } from "../core/sheet/protocol"
import { HeldResult } from "../core/sheet/formula/formulaEngine"
import { RenderStyleTable } from "../core/sheet/session"
import { XlsxDocument } from "../core/xlsx/edit/document"
import { openXlsx } from "../core/xlsx/read/index"
import { buildFixture, parts } from "./xlsxWriteFixtures"
import { cells, changeOf, firstTile, openFixture, savedBytes, tileEntry, tileTexts } from "./sheetSessionFixtures"

async function document(workbookTail: string, body: string) {
	const opened = await openXlsx(bytesSource(buildFixture({ sheets: [{ name: "Data", body }], workbookTail })))

	if (!opened.ok) throw new Error(opened.reason)

	await opened.workbook.loadAll(0)

	const sheet = opened.workbook.sheets[0]?.model

	if (sheet === undefined || sheet === null) throw new Error("no sheet")

	const opening = new XlsxDocument(opened.workbook, new RenderStyleTable(), { kind: "xlsx" })

	opening.buildEngine()

	return { document: opening, sheet }
}

describe("defined names over huge areas", () => {
	it("holds a formula reading a name over a block whose filled part is past two million cells at its cached result, flagged as cached", async () => {
		// The cached 7 differs from what the sheet's values give: only a held result shows it. The sheet's cells reach
		// row and column 1,500, so even read only that far the block is past MAX_RANGE_CELLS.
		const { document: opened, sheet } = await document(
			'<definedNames><definedName name="Huge">Data!$A$1:$XFD$21949</definedName></definedNames>',
			'<sheetData><row r="1"><c r="A1"><v>3</v></c><c r="B1"><f>SUM(Huge)</f><v>7</v></c></row>' +
				'<row r="1500"><c r="BER1500"><v>1</v></c></row></sheetData>'
		)

		expect(opened.engineCell(sheet, 0, 1).content).toEqual(new HeldResult(7))
		expect(opened.engine?.result(0, 0, 1).value).toBe(7)

		const view = opened.cellView(sheet.id, 0, 1)

		expect(view.text).toBe("7")
		expect(view.flags & CellFlag.CACHED).toBe(CellFlag.CACHED)
		opened.dropEngine()
	})

	it("calculates formulas reading a huge block, and a name over one, its sheet fills only a little of", async () => {
		// A1:Z100000 holds 2.6 million cells; the sheet's cells reach row 2, so it is read to row 3, as Excel counts it.
		const { document: opened, sheet } = await document(
			'<definedNames><definedName name="Table">Data!$A$1:$Z$100000</definedName></definedNames>',
			'<sheetData><row r="1"><c r="A1"><v>3</v></c><c r="B1"><v>4</v></c>' +
				'<c r="AA1"><f>SUM(Table)</f><v>0</v></c><c r="AB1"><f>ROWS(Table)*COLUMNS(Table)</f><v>0</v></c>' +
				'<c r="AC1"><f>COUNTBLANK($A$1:$Z$100000)</f><v>0</v></c><c r="AD1"><f>VLOOKUP(3,$A$1:$Z$100000,2,FALSE)</f><v>0</v></c>' +
				'<c r="AE1"><f>INDEX(Table,50000,2)</f><v>9</v></c><c r="AF1"><f>SUMPRODUCT(($A$1:$Z$100000="")*1)</f><v>0</v></c></row>' +
				'<row r="2"><c r="A2"><v>3</v></c></row></sheetData>'
		)
		const results = [26, 27, 28, 29, 30, 31].map(col => opened.engine?.result(0, 0, col).value)

		expect(opened.engineCell(sheet, 0, 26).content).not.toBeInstanceOf(HeldResult)
		expect(results).toEqual([10, 2_600_000, 2_599_997, 4, 0, 2_599_997])
		opened.dropEngine()
	})

	it("holds a formula pairing huge blocks of two sheets, each of which its own sheet ends", async () => {
		const opened = await openXlsx(
			bytesSource(
				buildFixture({
					sheets: [
						{
							name: "One",
							body: '<sheetData><row r="1"><c r="AA1"><f>SUMPRODUCT(One!A1:Z100000*Two!A1:Z100000)</f><v>7</v></c></row></sheetData>'
						},
						{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' }
					]
				})
			)
		)

		if (!opened.ok) throw new Error(opened.reason)

		await opened.workbook.loadAll(0)
		await opened.workbook.loadAll(1)

		const document = new XlsxDocument(opened.workbook, new RenderStyleTable(), { kind: "xlsx" })
		document.buildEngine()
		// Each block would end where its own sheet's cells do: the products would pair cells of two sizes.
		expect(document.engine?.result(0, 0, 26).value).toBe(7)
		document.dropEngine()
	})

	it("holds a formula pairing a huge block with a range of another size at its cached result", async () => {
		// Cut short to the sheet's end, the huge block would no longer pair with the uncut keys as Excel pairs them.
		const { document: opened } = await document(
			'<definedNames><definedName name="Keys">Data!$K$1:$K$99999</definedName></definedNames>',
			'<sheetData><row r="1"><c r="A1"><f>XLOOKUP(1,$K$1:$K$99999,$L$1:$DK$100000)</f><v>7</v></c>' +
				'<c r="B1"><f>SUMPRODUCT(($K$2:$K$100001=1)*($L$1:$DK$100000))</f><v>8</v></c>' +
				'<c r="C1"><f>XLOOKUP(1,Keys,$L$1:$DK$100000)</f><v>9</v></c>' +
				'<c r="D1"><f>SUM($L$1:$DK$100000,OFFSET($K$1,0,0,5))</f><v>10</v></c>' +
				'<c r="E1"><f>SUM($L$1:$DK$100000)</f><v>0</v></c>' +
				'<c r="K1"><v>1</v></c><c r="L1"><v>2</v></c></row></sheetData>'
		)

		expect([0, 1, 2, 3, 4].map(col => opened.engine?.result(0, 0, col).value)).toEqual([7, 8, 9, 10, 2])
		opened.dropEngine()
	})

	it("calculates lookups pairing a huge block with smaller blocks of its rows, and over a header row beside it", async () => {
		// A lookup table A2:X100000 (2.4 million cells) filled in rows 2-6; its key column, other columns and header row.
		const rows = [1, 2, 3, 4, 5]
			.map(
				key =>
					`<row r="${String(key + 1)}"><c r="A${String(key + 1)}"><v>${String(key)}</v></c>` +
					`<c r="C${String(key + 1)}"><v>${String(key * 10)}</v></c><c r="D${String(key + 1)}"><v>${String(key * 100)}</v></c></row>`
			)
			.join("")
		const opened = await openXlsx(
			bytesSource(
				buildFixture({
					sheets: [
						{
							name: "One",
							body:
								'<sheetData><row r="1"><c r="A1"><v>3</v></c>' +
								'<c r="B1"><f>VLOOKUP(A1,Data!$A$2:$X$100000,3,FALSE)</f><v>0</v></c>' +
								'<c r="C1"><f>INDEX(Data!$A$2:$X$100000,MATCH(A1,Data!$A$2:$A$100000,0),3)</f><v>0</v></c>' +
								'<c r="D1"><f>XLOOKUP(A1,Data!$A$2:$A$100000,Data!$C$2:$X$100000)</f><v>0</v></c>' +
								'<c r="E1"><f>SUMIF(Data!$A$2:$A$100000,"&gt;2",Data!$C$2:$C$100000)+SUM(Data!$A$2:$X$100000)</f><v>0</v></c>' +
								'<c r="F1"><f>INDEX(Data!$A$2:$X$100000,MATCH(A1,Data!$A$2:$A$100000,0),MATCH("D",Data!$A$1:$X$1,0))</f><v>0</v></c>' +
								'<c r="G1"><f>SUM(Data!$A$2:$X$100000)+COUNTBLANK(Data!$A$2:$A$100000)+ROWS(Data!$A$2:$A$100000)</f><v>0</v></c>' +
								"</row></sheetData>"
						},
						{
							name: "Data",
							body: `<sheetData><row r="1"><c r="C1" t="inlineStr"><is><t>C</t></is></c><c r="D1" t="inlineStr"><is><t>D</t></is></c></row>${rows}</sheetData>`
						}
					]
				})
			)
		)

		if (!opened.ok) throw new Error(opened.reason)

		await opened.workbook.loadAll(0)
		await opened.workbook.loadAll(1)

		const document = new XlsxDocument(opened.workbook, new RenderStyleTable(), { kind: "xlsx" })

		document.buildEngine()

		const engine = document.engine

		if (engine === null) throw new Error("no engine")

		// SUM of the table: keys 15, C 150, D 1,500; the key column's blanks 99,999 - 5, its rows 99,999.
		expect([1, 2, 3, 4, 5, 6].map(col => engine.result(0, 0, col).value)).toEqual([30, 30, 30, 120 + 1665, 300, 1665 + 99_994 + 99_999])

		// A key written further down the table is found as the sheet's cells grow.
		engine.set(1, [
			{ row: 999, col: 0, content: 9 },
			{ row: 999, col: 2, content: 90 }
		])
		engine.set(0, [{ row: 0, col: 0, content: 9 }])
		expect([1, 2, 3].map(col => engine.result(0, 0, col).value)).toEqual([90, 90, 90])
		document.dropEngine()
	})

	it("holds a formula pairing a block cut short with a huge one of its rows with a range of other rows", async () => {
		// One!A1 reads Data!C2:C100000, which VLOOKUP's block cut short, with Other's: their sizes would differ.
		const opened = await openXlsx(
			bytesSource(
				buildFixture({
					sheets: [
						{
							name: "One",
							body:
								'<sheetData><row r="1"><c r="A1"><f>SUMPRODUCT(Data!$C$2:$C$100000,Other!$A$2:$A$100000)</f><v>7</v></c>' +
								'<c r="B1"><f>VLOOKUP(1,Data!$A$2:$X$100000,3,FALSE)</f><v>0</v></c>' +
								'<c r="C1"><f>SUMPRODUCT(Other!$A$2:$A$100000,Other!$B$2:$B$100000)</f><v>0</v></c></row></sheetData>'
						},
						{ name: "Data", body: '<sheetData><row r="2"><c r="A2"><v>1</v></c><c r="C2"><v>5</v></c></row></sheetData>' },
						{ name: "Other", body: '<sheetData><row r="2"><c r="A2"><v>2</v></c><c r="B2"><v>3</v></c></row></sheetData>' }
					]
				})
			)
		)

		if (!opened.ok) throw new Error(opened.reason)

		for (const sheet of [0, 1, 2]) await opened.workbook.loadAll(sheet)

		const document = new XlsxDocument(opened.workbook, new RenderStyleTable(), { kind: "xlsx" })

		document.buildEngine()

		const engine = document.engine

		if (engine === null) throw new Error("no engine")

		expect([0, 1, 2].map(col => engine.result(0, 0, col).value)).toEqual([7, 5, 6])

		// Entered anew, the same: not given to the engine (cut short, the pair would give #VALUE!).
		engine.set(0, [{ row: 1, col: 0, content: "=SUMPRODUCT(Data!$C$2:$C$100000,Other!$A$2:$A$100000)" }])
		expect(engine.result(0, 1, 0).value).toBe("#ERROR!")
		document.dropEngine()
	})

	it("holds a formula given before a huge block of its rows that pairs a smaller one with a range of other rows", async () => {
		const opened = await openXlsx(
			bytesSource(
				buildFixture({
					sheets: [
						{
							name: "One",
							body: '<sheetData><row r="1"><c r="A1"><f>SUMPRODUCT(Data!$C$2:$C$100000,Other!$A$2:$A$100000)</f><v>0</v></c></row></sheetData>'
						},
						{ name: "Data", body: '<sheetData><row r="2"><c r="A2"><v>1</v></c><c r="C2"><v>5</v></c></row></sheetData>' },
						{
							name: "Other",
							body: '<sheetData><row r="2"><c r="A2"><v>2</v></c></row><row r="50"><c r="A50"><v>3</v></c></row></sheetData>'
						}
					]
				})
			)
		)

		if (!opened.ok) throw new Error(opened.reason)

		for (const sheet of [0, 1, 2]) await opened.workbook.loadAll(sheet)

		const document = new XlsxDocument(opened.workbook, new RenderStyleTable(), { kind: "xlsx" })

		document.buildEngine()

		const engine = document.engine

		if (engine === null) throw new Error("no engine")

		expect(engine.result(0, 0, 0).value).toBe(10)

		// The huge block cuts Data!C2:C100000 short from now on: A1 keeps what it gave rather than pairing it with Other's.
		engine.set(0, [{ row: 0, col: 1, content: "=SUM(Data!$A$2:$X$100000)" }])
		expect(engine.result(0, 0, 1).value).toBe(6)
		engine.set(1, [{ row: 1, col: 2, content: 7 }])
		expect(engine.result(0, 0, 0).value).toBe(10)
		expect(engine.result(0, 0, 1).value).toBe(8)

		// Both written together, the pairing one first: it holds what it stored.
		engine.set(0, [
			{ row: 1, col: 0, content: "=SUMPRODUCT(Data!$C$2:$C$50000,Other!$A$2:$A$50000)", fallback: 4 },
			{ row: 1, col: 1, content: "=COUNT(Data!$A$2:$AX$50000)" }
		])
		expect(engine.result(0, 1, 0).value).toBe(4)
		expect(engine.result(0, 1, 1).value).toBe(2)
		document.dropEngine()
	})

	it("holds a formula over a huge block once a cell written below its sheet's cells makes it read past two million cells", async () => {
		const { document: opened } = await document(
			"",
			'<sheetData><row r="1"><c r="A1"><f>SUMPRODUCT(($K$1:$DK$100000="")*1)</f><v>0</v></c>' +
				'<c r="B1"><f>COUNTBLANK($K$1:$DK$100000)</f><v>0</v></c><c r="K1"><v>1</v></c></row></sheetData>'
		)
		const engine = opened.engine

		if (engine === null) throw new Error("no engine")

		// 105 columns read to row 1,002: still within what the engine reads.
		engine.set(0, [{ row: 1000, col: 12, content: 5 }])
		expect([engine.result(0, 0, 0).value, engine.result(0, 0, 1).value]).toEqual([10_499_998, 10_499_998])

		// Read to row 99,992 the block would be 10.5 million cells: both keep what they gave.
		engine.set(0, [{ row: 99_990, col: 113, content: 5 }])
		expect([engine.result(0, 0, 0).value, engine.result(0, 0, 1).value]).toEqual([10_499_998, 10_499_998])
		opened.dropEngine()
	})

	it("refuses rows inserted above a sheet's cells that would make a huge block read past two million cells", async () => {
		const { document: opened } = await document(
			"",
			'<sheetData><row r="1"><c r="AA1"><f>SUM($A$1:$Z$100000)</f><v>0</v></c></row>' +
				'<row r="80000"><c r="A80000"><v>1</v></c></row></sheetData>'
		)
		const engine = opened.engine

		if (engine === null) throw new Error("no engine")

		expect(engine.result(0, 0, 26).value).toBe(1)
		// 26 columns read to row 80,001 stay within it; to row 81,001 they would not.
		expect(engine.moveRefusal(0, { type: "insert", axis: "rows", at: 10, count: 100 })).toBeNull()
		expect(engine.moveRefusal(0, { type: "insert", axis: "rows", at: 10, count: 1000 })).toBe("tooLarge")
		expect(engine.moveRefusal(0, { type: "insert", axis: "rows", at: 90_000, count: 1000 })).toBeNull()
		opened.dropEngine()
	})

	it("calculates a formula reading a name over a small area, not flagged as cached", async () => {
		const { document: opened, sheet } = await document(
			'<definedNames><definedName name="Small">Data!$A$1:$A$2</definedName></definedNames>',
			'<sheetData><row r="1"><c r="A1"><v>3</v></c><c r="B1"><f>SUM(Small)</f><v>7</v></c></row></sheetData>'
		)

		expect(opened.engineCell(sheet, 0, 1).content).not.toBeInstanceOf(HeldResult)
		expect(opened.engine?.result(0, 0, 1).value).toBe(3)
		expect(opened.cellView(sheet.id, 0, 1).flags & CellFlag.CACHED).toBe(0)
		opened.dropEngine()
	})
})

describe("blocks past two million cells in a session", () => {
	it("calculates a lookup over one as its cells change and rows are inserted inside it", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "Data",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>10</v></c><c r="AA1"><f>SUM($A$1:$Z$100000)</f><v>11</v></c>' +
						'<c r="AB1"><f>VLOOKUP(2,$A$1:$Z$100000,2,FALSE)</f><v>0</v></c>' +
						'<c r="AC1"><f>XLOOKUP(2,$A$1:$A$100000,$B$1:$Z$100000)</f><v>0</v></c></row></sheetData>'
				}
			]
		})
		const sheet = info.sheets[0]?.id ?? 0
		const shown = async (): Promise<(string | undefined)[]> => {
			const tile = tileTexts(await firstTile(session, sheet))

			return [tile.get("0,26"), tile.get("0,27"), tile.get("0,28")]
		}

		expect(
			(
				await session.command({
					type: "cells.set",
					sheet,
					cells: cells([
						[1, 0, "2"],
						[1, 1, "20"]
					])
				})
			).ok
		).toBe(true)
		expect(await shown()).toEqual(["33", "20", "20"])

		// Inside the block: it grows, still read as far as the sheet's cells reach.
		expect((await session.command({ type: "axis.insert", sheet, axis: "rows", at: 1, count: 3 })).ok).toBe(true)
		expect((await session.command({ type: "cells.set", sheet, cells: cells([[2, 0, "4"]]) })).ok).toBe(true)
		expect(await shown()).toEqual(["37", "20", "20"])
		session.close()
	})

	it("keeps a formula pairing a smaller block with other rows at its result once a huge block of those rows is entered", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><f>SUMPRODUCT(Data!$C$2:$C$100000,Other!$A$2:$A$100000)</f><v>10</v></c></row></sheetData>'
				},
				{ name: "Data", body: '<sheetData><row r="2"><c r="A2"><v>1</v></c><c r="C2"><v>5</v></c></row></sheetData>' },
				{
					name: "Other",
					body: '<sheetData><row r="2"><c r="A2"><v>2</v></c></row><row r="50"><c r="A50"><v>3</v></c></row></sheetData>'
				}
			]
		})
		const one = info.sheets[0]?.id ?? 0
		const data = info.sheets[1]?.id ?? 1
		const shown = async (): Promise<(string | undefined)[]> => {
			const tile = tileTexts(await firstTile(session, one))

			return [tile.get("0,0"), tile.get("0,1")]
		}

		expect((await shown())[0]).toBe("10")
		expect(
			(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 1, "=VLOOKUP(1,Data!$A$2:$X$100000,3,FALSE)"]]) })).ok
		).toBe(true)
		expect(await shown()).toEqual(["10", "5"])
		expect((await session.command({ type: "cells.set", sheet: data, cells: cells([[1, 2, "7"]]) })).ok).toBe(true)
		expect(await shown()).toEqual(["10", "7"])
		session.close()
	})
})

describe("a formula reading a name the workbook lacks", () => {
	it("is shown with the @ of a range once the name is one, and without it once it is a cell", async () => {
		const row = (r: number): string =>
			`<row r="${String(r)}"><c r="A${String(r)}"><v>${String(r)}</v></c><c r="B${String(r)}"><f>Rate*2</f><v>7</v></c></row>`
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: `<sheetData>${row(1)}${row(2)}</sheetData>` }] })
		const one = info.sheets[0]!.id
		const shown = async (): Promise<unknown[]> => {
			const tile = await firstTile(session, one)

			return [0, 1].map(at => [tileEntry(tile, at, 1)?.input, tileEntry(tile, at, 1)?.text])
		}
		const define = async (formula: string, replaces: boolean): Promise<void> => {
			changeOf(
				await session.command({
					type: "names.define",
					name: "Rate",
					scope: null,
					formula,
					...(replaces && { replaces: { name: "Rate", scope: null } })
				})
			)
		}

		expect((await shown()).map(cell => (cell as unknown[])[0])).toEqual(["=Rate*2", "=Rate*2"])
		await define("One!$A$1:$A$2", false)
		expect(await shown()).toEqual([
			["=@Rate*2", "2"],
			["=@Rate*2", "4"]
		])
		await define("One!$A$2", true)
		expect(await shown()).toEqual([
			["=Rate*2", "4"],
			["=Rate*2", "4"]
		])
		session.close()
	})

	it("is calculated as any other once the name is defined", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>Bad+D1</f><v>7</v></c><c r="C1"><f>B1*2</f><v>14</v></c><c r="D1"><f>Rate</f><v>3</v></c></row>' +
						'<row r="2"><c r="A2"><v>100</v></c><c r="B2"><v>3</v></c><c r="C2"><v>4</v></c></row></sheetData>'
				}
			],
			workbookTail: '<definedNames><definedName name="Rate">One!$B$2</definedName></definedNames>'
		})
		const one = info.sheets[0]!.id
		const shown = async (): Promise<(string | undefined)[]> => {
			const tile = await firstTile(session, one)

			return [1, 2, 3].map(col => tileEntry(tile, 0, col)?.text)
		}
		const cached = async (): Promise<boolean> => ((tileEntry(await firstTile(session, one), 0, 1)?.flags ?? 0) & CellFlag.CACHED) !== 0

		// The engine is built with the name missing: the formula holds the file's result.
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[5, 0, "1"]]) }))
		expect(await cached()).toBe(true)

		changeOf(await session.command({ type: "names.define", name: "Bad", scope: null, formula: "One!$A$2" }))
		expect(await shown()).toEqual(["103", "206", "3"])
		expect(await cached()).toBe(false)

		changeOf(
			await session.command({
				type: "names.define",
				name: "Rate",
				scope: null,
				formula: "One!$C$2",
				replaces: { name: "Rate", scope: null }
			})
		)
		expect(await shown()).toEqual(["104", "208", "4"])

		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[1, 0, "200"]]) }))
		expect(await shown()).toEqual(["204", "408", "4"])

		const saved = parts(await savedBytes(session))

		expect(saved["xl/workbook.xml"]).not.toContain("fullCalcOnLoad")
		expect(saved["xl/worksheets/sheet1.xml"]).toContain("<f>Bad+D1</f><v>204</v>")
		session.close()
	})
})
