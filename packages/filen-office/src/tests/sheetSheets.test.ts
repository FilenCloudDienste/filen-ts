import { describe, expect, it, vi } from "vitest"
import { unzipSync, zipSync } from "fflate"
import { CellFlag, type SheetCommand, type SheetSessionApi } from "../core/sheet/protocol"
import type { SheetSession } from "../core/sheet/session"
import { XlsxDocument } from "../core/xlsx/edit/document"
import { encodeUtf8 } from "../core/xml/index"
import { buildFixture, parts, type Fixture } from "./xlsxWriteFixtures"
import { ZIP_ENTRY_TIME } from "./zipTime"
import { cells, changeOf, firstTile, openFixture, savedBytes, tileEntry, tileTexts } from "./sheetSessionFixtures"

// Sheets deleted, moved, hidden and shown, and tab colours: what the saved workbook holds, and that an undo gives
// the source back.

const THREE = {
	sheets: [
		{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' },
		{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData>' },
		{
			name: "Three",
			body: '<sheetData><row r="1"><c r="A1"><f>Two!A1+1</f><v>3</v></c><c r="B1"><f>SUM(One:Two!A1)</f><v>3</v></c></row></sheetData>'
		}
	],
	workbookTail:
		'<definedNames><definedName name="Local" localSheetId="1">Two!$A$1</definedName><definedName name="Global">Two!$A$1</definedName></definedNames>'
}

describe("sheet session: sheets deleted", () => {
	it("deletes a sheet, turns references to it into #REF! and drops its local names, and undoes to the source", async () => {
		const { session, info, bytes } = await openFixture(THREE)
		const [one, two, three] = info.sheets.map(sheet => sheet.id)
		const change = changeOf(await session.command({ type: "sheet.delete", sheet: two! }))

		expect(change.sheets?.map(sheet => sheet.name)).toEqual(["One", "Three"])

		const saved = parts(await savedBytes(session))

		expect(saved["xl/worksheets/sheet2.xml"]).toBeUndefined()
		expect(saved["xl/workbook.xml"]).not.toContain('name="Two"')
		expect(saved["xl/workbook.xml"]).not.toContain('name="Local"')
		expect(saved["xl/workbook.xml"]).toContain('<definedName name="Global">#REF!$A$1</definedName>')
		expect(saved["xl/worksheets/sheet3.xml"]).toContain("<f>#REF!A1+1</f>")
		// A 3-D span losing its last sheet narrows to the one before it.
		expect(saved["xl/worksheets/sheet3.xml"]).toContain("<f>SUM('One'!A1)</f>")
		expect(saved["[Content_Types].xml"]).not.toContain("sheet2.xml")
		expect(tileEntry(await firstTile(session, three!), 0, 0)?.input).toBe("=#REF!A1+1")

		changeOf(await session.undo())

		const undone = parts(await savedBytes(session))
		const source = parts(bytes)

		for (const name of Object.keys(source)) expect(undone[name], name).toBe(source[name])

		expect(one).toBeDefined()
		session.close()
	})

	it("shows results the file lacks after a delete, its undo and redo as when they were calculated first", async () => {
		const run = async (calculated: boolean): Promise<(string | undefined)[][]> => {
			const { session, info } = await openFixture({
				sheets: [
					{
						name: "One",
						body: '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1+Two!A1</f></c><c r="C1"><f>A1*4</f></c></row></sheetData>'
					},
					{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><v>2</v></c><c r="B1"><f>A1*5</f></c></row></sheetData>' },
					{ name: "Three", body: "<sheetData/>" }
				]
			})
			const [one, two] = info.sheets.map(sheet => sheet.id)
			const document = (session as unknown as SheetSession<XlsxDocument>).document
			const states: (string | undefined)[][] = []
			const shown = async (...sheets: number[]): Promise<void> => {
				const tiles = await Promise.all(sheets.map(async sheet => tileTexts(await firstTile(session, sheet))))

				states.push(tiles.flatMap(texts => [texts.get("0,1"), texts.get("0,2")]))
			}

			if (calculated) {
				await session.intent()
				await vi.waitFor(() => expect(document.engine).not.toBeNull(), { timeout: 5000 })
			} else expect(document.engine).toBeNull()

			changeOf(await session.command({ type: "sheet.delete", sheet: two! }))
			await shown(one!)
			changeOf(await session.undo())
			await shown(one!, two!)
			changeOf(await session.redo())
			await shown(one!)
			session.close()

			return states
		}
		const states = await run(false)

		expect(states).toEqual(await run(true))
		expect(states[1]).toEqual(["3", "4", "10", undefined])
	})

	// SHEET() reads the sheets' order: a move builds the engine for it too.
	it.each([
		["delete", "A1*4", "4"],
		["move", "A1*4+SHEET()", "5"]
	] as const)("shows results the file lacks after a refused %s", async (type, formula, result) => {
		const { session, info, events } = await openFixture({
			sheets: [
				{ name: "One", body: `<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>${formula}</f></c></row></sheetData>` },
				{ name: "Two", body: "<sheetData/>" },
				{ name: "Three", body: "<sheetData/>" }
			],
			workbookTail: '<extLst><ext uri="{X}" xmlns:x="urn:x"><x:ref>One:Two!A5</x:ref></ext></extLst>'
		})
		const sheet = info.sheets[2]!.id

		expect(tileTexts(await firstTile(session, info.sheets[0]!.id)).get("0,1") ?? "").toBe("")

		const refused = await session.command(type === "delete" ? { type: "sheet.delete", sheet } : { type: "sheet.move", sheet, to: 0 })

		expect(refused.ok ? null : refused.refusal).toEqual({ reason: "structureLocked", detail: "workbook extLst" })
		await session.intent()
		await vi.waitFor(
			() => {
				const patches = events.flatMap(event => (event.type === "change" ? event.change.patches : []))

				expect(patches.map(patch => tileTexts(patch).get("0,1"))).toContain(result)
			},
			{ timeout: 5000 }
		)
	})

	it("duplicates the sheet an undone delete had activated, which has no sheetViews", async () => {
		const { session, info } = await openFixture({
			sheets: ["One", "Two", "Three"].map(name => ({
				name,
				body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>'
			}))
		})
		const [one, two] = info.sheets.map(sheet => sheet.id)

		changeOf(await session.command({ type: "sheet.delete", sheet: one! }))
		changeOf(await session.undo())

		const change = changeOf(await session.command({ type: "sheet.duplicate", sheet: two! }))

		expect(change.sheets).toHaveLength(4)
		session.close()
	})

	const READERS: Fixture = {
		sheets: [
			{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>10</v></c></row></sheetData>' },
			{
				name: "Two",
				body:
					'<sheetData><row r="1"><c r="A1"><f>One!A1*2</f><v>20</v></c><c r="B1"><f>IFERROR(One!A1,-1)</f><v>10</v></c>' +
					'<c r="C1"><f>A1+1</f><v>21</v></c><c r="D1"><f>SUM(One!A:A)</f><v>10</v></c>' +
					'<c r="E1"><f>IFERROR(One!A1,0)+Three!A1</f><v>17</v></c><c r="F1"><f t="array" ref="F1:F2">One!A1:A2+1</f><v>11</v></c>' +
					'<c r="G1" t="str"><f>"#REF!A1"&amp;Three!A1</f><v>#REF!A17</v></c></row>' +
					'<row r="2"><c r="A2"><f t="shared" ref="A2:A4" si="0">One!$A$1*2</f><v>20</v></c><c r="B2"><f t="shared" ref="B2:B4" si="1">IFERROR(One!A1,-1)</f><v>10</v></c><c r="F2"><v>1</v></c></row>' +
					'<row r="3"><c r="A3"><f t="shared" si="0"/><v>20</v></c><c r="B3"><f t="shared" si="1"/><v>0</v></c></row>' +
					'<row r="4"><c r="A4"><f t="shared" si="0"/><v>20</v></c><c r="B4"><f t="shared" si="1"/><v>0</v></c></row></sheetData>'
			},
			{ name: "Three", body: '<sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData>' }
		]
	}
	// What Two shows, row by row, and what its file part holds as results.
	const LIVE = ["20", "10", "21", "10", "17", "11", "#REF!A17", "20", "10", "1", "20", "0", "20", "0"]
	const DEAD = ["#REF!", "-1", "#REF!", "#REF!", "7", "#REF!", "#REF!A17", "#REF!", "-1", "#REF!", "#REF!", "-1", "#REF!", "-1"]
	const shownOf = async (session: SheetSessionApi, sheet: number): Promise<string[]> => [
		...tileTexts(await firstTile(session, sheet)).values()
	]
	const storedOf = (saved: Uint8Array): string[] =>
		[...(parts(saved)["xl/worksheets/sheet2.xml"] ?? "").matchAll(/<v>([^<]*)<\/v>/gu)].map(match => match[1] ?? "")

	it.each([
		["the first edit", false],
		["an edit under a live engine", true]
	])("calculates what read the deleted sheet, filled-down formulas too (%s)", async (_, live) => {
		const { session, info } = await openFixture(READERS)
		const [one, two, three] = info.sheets.map(sheet => sheet.id) as [number, number, number]

		if (live) changeOf(await session.command({ type: "cells.set", sheet: three, cells: cells([[5, 5, "1"]]) }))

		expect(await shownOf(session, two)).toEqual(LIVE)

		changeOf(await session.command({ type: "sheet.delete", sheet: one }))

		expect(await shownOf(session, two)).toEqual(DEAD)
		expect(tileEntry(await firstTile(session, two), 2, 0)?.input).toBe("=#REF!$A$1*2")

		const saved = await savedBytes(session)

		expect(storedOf(saved)).toEqual(DEAD)
		expect(parts(saved)["xl/workbook.xml"]).not.toContain("fullCalcOnLoad")

		// What still reads a live sheet beside the dead reference follows it.
		changeOf(await session.command({ type: "cells.set", sheet: three, cells: cells([[0, 0, "8"]]) }))
		expect((await shownOf(session, two))[4]).toBe("8")
		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(await shownOf(session, two)).toEqual(LIVE)

		// The engine reads the sheet again.
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "11"]]) }))
		expect((await shownOf(session, two)).slice(0, 4)).toEqual(["22", "11", "23", "11"])
		expect(tileEntry(await firstTile(session, two), 3, 0)?.text).toBe("22")
		changeOf(await session.undo())
		changeOf(await session.redo())
		changeOf(await session.undo())
		changeOf(await session.command({ type: "sheet.delete", sheet: one }))
		changeOf(await session.undo())
		changeOf(await session.redo())
		expect(await shownOf(session, two)).toEqual(DEAD)
		session.close()
	})

	it("calculates a file's references to a sheet or cells that are gone", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>#REF!A1*2+A1</f><v>20</v></c>' +
						'<c r="C1"><f>IFERROR(\'Two Three\'!#REF!,-1)+A1</f><v>20</v></c><c r="D1"><f>B1+1</f><v>21</v></c></row></sheetData>'
				},
				{ name: "Two Three", body: "<sheetData/>" }
			]
		})
		const one = info.sheets[0]!.id

		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "2"]]) }))
		expect(await shownOf(session, one)).toEqual(["2", "#REF!", "1", "#REF!"])
		session.close()
	})

	it("calculates a formula whose cells a shift deleted", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>10</v></c></row><row r="2"><c r="A2"><v>5</v></c></row></sheetData>'
				},
				{
					name: "Two",
					body: '<sheetData><row r="1"><c r="A1"><f>One!A1*2</f><v>20</v></c><c r="B1"><f>IFERROR(One!A1,-1)</f><v>10</v></c></row></sheetData>'
				}
			]
		})
		const [one, two] = info.sheets.map(sheet => sheet.id) as [number, number]

		changeOf(
			await session.command({
				type: "cells.shift",
				sheet: one,
				range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
				edit: "delete",
				axis: "rows"
			})
		)
		expect(tileEntry(await firstTile(session, two), 0, 0)?.input).toBe("=One!#REF!*2")
		expect(await shownOf(session, two)).toEqual(["#REF!", "-1"])
		changeOf(await session.undo())
		expect(await shownOf(session, two)).toEqual(["20", "10"])
		changeOf(await session.redo())
		expect(await shownOf(session, two)).toEqual(["#REF!", "-1"])
		session.close()
	})

	it("keeps calculating a formula whose cells a shift deleted once their sheet goes too", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>10</v></c></row><row r="2"><c r="A2"><v>5</v></c></row></sheetData>'
				},
				{
					name: "Two",
					body: '<sheetData><row r="1"><c r="A1"><v>5</v></c><c r="B1"><f>IFERROR(One!A2,0)+A1</f><v>10</v></c></row></sheetData>'
				}
			]
		})
		const [one, two] = info.sheets.map(sheet => sheet.id) as [number, number]

		changeOf(await session.command({ type: "axis.delete", sheet: one, axis: "rows", at: 1, count: 1 }))
		expect(await shownOf(session, two)).toEqual(["5", "5"])
		changeOf(await session.command({ type: "sheet.delete", sheet: one }))
		changeOf(await session.command({ type: "cells.set", sheet: two, cells: cells([[0, 0, "9"]]) }))
		expect(await shownOf(session, two)).toEqual(["9", "9"])
		session.close()
	})

	it.each([
		["a copy", (one: number): SheetCommand => ({ type: "sheet.duplicate", sheet: one })],
		["a new sheet", (): SheetCommand => ({ type: "sheet.add" })]
	])("saves %s made again after the first was deleted", async (_, make) => {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>10</v></c></row></sheetData>' }]
		})
		const one = info.sheets[0]?.id as number
		const added = async (): Promise<number> =>
			changeOf(await session.command(make(one))).sheets?.find(sheet => sheet.id !== one)?.id as number

		changeOf(await session.command({ type: "sheet.delete", sheet: await added() }))
		await added()

		const reopened = await openFixture(await savedBytes(session))

		expect(reopened.info.sheets).toHaveLength(2)
		reopened.session.close()
		session.close()
	})

	it("refuses to delete the last visible sheet", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{ name: "One", body: "<sheetData/>" },
				{ name: "Two", body: "<sheetData/>" }
			],
			workbookTail: ""
		})

		changeOf(await session.command({ type: "sheet.state", sheet: info.sheets[1]!.id, state: "hidden" }))

		const result = await session.command({ type: "sheet.delete", sheet: info.sheets[0]!.id })

		expect(result.ok ? null : result.refusal.reason).toBe("lastSheet")
		session.close()
	})
})

describe("sheet session: sheets moved", () => {
	it("moves a sheet, writes a 3-D span whose ends swapped in sheet order, and keeps local names on their sheet", async () => {
		const { session, info, bytes } = await openFixture(THREE)
		const one = info.sheets[0]!.id

		changeOf(await session.command({ type: "sheet.move", sheet: one, to: 2 }))

		const saved = parts(await savedBytes(session))
		const workbook = saved["xl/workbook.xml"] ?? ""

		expect(workbook.indexOf('name="Two"')).toBeLessThan(workbook.indexOf('name="One"'))
		expect(workbook).toContain('<definedName name="Local" localSheetId="0">Two!$A$1</definedName>')
		expect(saved["xl/worksheets/sheet3.xml"]).toContain("<f>SUM('Two:One'!A1)</f>")

		changeOf(await session.undo())
		expect(parts(await savedBytes(session))["xl/workbook.xml"]).toBe(parts(bytes)["xl/workbook.xml"])
		session.close()
	})
})

// Right after the open, before the engine is built: SUM over One:Six, the place of Six and the count of the sheets.
describe("sheet session: what reads the sheets' order when they change first", () => {
	const value = (n: number): string => `<sheetData><row r="1"><c r="A1"><v>${String(n)}</v></c></row></sheetData>`
	const source = {
		sheets: [
			{
				name: "Main",
				body:
					'<sheetData><row r="1"><c r="A1"><f>SUM(One:Six!A1)</f><v>111</v></c><c r="B1"><f>SHEET("Six")</f><v>4</v></c>' +
					'<c r="C1"><f>SHEETS()</f><v>5</v></c></row></sheetData>'
			},
			{ name: "One", body: value(1) },
			{ name: "Two", body: value(10) },
			{ name: "Six", body: value(100) },
			{ name: "Ten", body: value(1000) }
		]
	}

	it.each([
		["a sheet deleted", { type: "sheet.delete", sheet: 2 }, ["101", "3", "4"]],
		["a sheet moved", { type: "sheet.move", sheet: 2, to: 4 }, ["101", "3", "5"]],
		["a sheet added last", { type: "sheet.add" }, ["111", "4", "6"]],
		["a sheet added between", { type: "sheet.add", index: 1 }, ["111", "5", "6"]],
		["a sheet duplicated", { type: "sheet.duplicate", sheet: 2 }, ["121", "5", "6"]]
	] as const)("%s", async (_, command, after) => {
		const { session, info, bytes } = await openFixture(source)
		const ids = info.sheets.map(({ id }) => id)
		const results = async (): Promise<{ shown: (string | undefined)[]; saved: string[] }> => {
			const texts = tileTexts(await firstTile(session, ids[0] ?? 0))
			const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

			return {
				shown: ["0,0", "0,1", "0,2"].map(key => texts.get(key)),
				saved: Array.from(saved.matchAll(/<\/f><v>([^<]*)<\/v>/g), match => match[1] ?? "")
			}
		}

		changeOf(await session.command("sheet" in command ? { ...command, sheet: ids[command.sheet] ?? 0 } : command))
		expect(await results()).toEqual({ shown: after, saved: after })
		changeOf(await session.undo())
		expect(await savedBytes(session)).toEqual(bytes)
		changeOf(await session.redo())
		expect(await results()).toEqual({ shown: after, saved: after })
		session.close()
	})
})

describe("sheet session: a defined name over a 3-D span", () => {
	const value = (n: number): string => `<sheetData><row r="1"><c r="A1"><v>${String(n)}</v></c></row></sheetData>`
	// Names over the span itself, over a sum of it and over that name; a formula of the last sheet reading one.
	const source = {
		sheets: [
			{
				name: "Main",
				body:
					'<sheetData><row r="1"><c r="A1"><f>YearTotal</f><v>111</v></c><c r="B1"><f>A1*2</f><v>222</v></c>' +
					'<c r="C1"><f>SUM(Span)+1</f><v>112</v></c><c r="D1"><f>Twice</f><v>222</v></c></row></sheetData>'
			},
			{ name: "Jan", body: value(1) },
			{ name: "Feb", body: value(10) },
			{
				name: "Mar",
				body: '<sheetData><row r="1"><c r="A1"><v>100</v></c><c r="B1"><f>YearTotal</f><v>111</v></c></row></sheetData>'
			}
		],
		workbookTail:
			'<definedNames><definedName name="Span">Jan:Mar!$A$1</definedName><definedName name="Twice">YearTotal*2</definedName>' +
			'<definedName name="YearTotal">SUM(Jan:Mar!$A$1)</definedName></definedNames>'
	}
	const read = async (session: Awaited<ReturnType<typeof openFixture>>["session"], sheet: number) => {
		const texts = tileTexts(await firstTile(session, sheet))
		const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		return {
			shown: ["0,0", "0,1", "0,2", "0,3"].map(key => texts.get(key)),
			saved: Array.from(saved.matchAll(/<\/f><v>([^<]*)<\/v>/g), match => match[1] ?? "")
		}
	}

	it.each([
		["a sheet added last", { type: "sheet.add" }, 111],
		["a sheet added between", { type: "sheet.add", index: 2 }, 111],
		["a sheet of the span duplicated", { type: "sheet.duplicate", sheet: 2 }, 121],
		["a sheet within the span deleted", { type: "sheet.delete", sheet: 2 }, 101],
		["the span's last sheet deleted", { type: "sheet.delete", sheet: 3 }, 11],
		["a sheet moved out of the span", { type: "sheet.move", sheet: 2, to: 0 }, 101]
	] as const)("is calculated through %s, first of all edits, its undo and redo", async (_, command, total) => {
		const { session, info, bytes } = await openFixture(source)
		const ids = info.sheets.map(({ id }) => id)
		const main = ids[0] ?? 0
		const after = [total, total * 2, total + 1, total * 2].map(String)

		changeOf(await session.command("sheet" in command ? { ...command, sheet: ids[command.sheet] ?? 0 } : command))
		expect(await read(session, main)).toEqual({ shown: after, saved: after })
		changeOf(await session.undo())
		expect(await savedBytes(session)).toEqual(bytes)
		changeOf(await session.redo())
		expect(await read(session, main)).toEqual({ shown: after, saved: after })
		session.close()
	})

	it("follows its cells: a value typed, a row inserted into one of its sheets", async () => {
		const { session, info } = await openFixture(source)
		const [main = 0, jan = 0, feb = 0] = info.sheets.map(({ id }) => id)

		changeOf(await session.command({ type: "cells.set", sheet: jan, cells: cells([[0, 0, "5"]]) }))
		expect((await read(session, main)).shown).toEqual(["115", "230", "116", "230"])
		changeOf(await session.command({ type: "axis.insert", sheet: feb, axis: "rows", at: 0, count: 1 }))
		expect((await read(session, main)).shown).toEqual(["105", "210", "106", "210"])
		changeOf(await session.undo())
		expect((await read(session, main)).shown).toEqual(["115", "230", "116", "230"])
		session.close()
	})

	it("is given to the engine again only where the edited sheet is one the name reads", async () => {
		const { session, info } = await openFixture({
			...source,
			workbookTail:
				'<definedNames><definedName name="Mixed">SUM(Jan:Feb!$A$1)+Mar!$A$1</definedName>' +
				'<definedName name="Span">Jan:Mar!$A$1</definedName><definedName name="Twice">Mixed*2</definedName>' +
				'<definedName name="YearTotal">SUM(Jan:Mar!$A$1)</definedName></definedNames>'
		})
		const [main = 0, , feb = 0, mar = 0] = info.sheets.map(({ id }) => id)
		const given: number[] = []
		const recalculate = vi.spyOn(XlsxDocument.prototype, "recalculate")
		const count = async (edit: () => Promise<unknown>): Promise<void> => {
			recalculate.mockClear()
			await edit()
			given.push(recalculate.mock.calls.reduce((sum, [, cells]) => sum + cells.length, 0))
		}

		try {
			// A first edit builds the engine.
			changeOf(await session.command({ type: "cells.set", sheet: feb, cells: cells([[0, 0, "20"]]) }))

			const before = ["121", "242", "122", "242"]

			expect((await read(session, main)).shown).toEqual(before)
			await count(async () => changeOf(await session.command({ type: "axis.insert", sheet: main, axis: "rows", at: 3, count: 1 })))
			await count(async () => changeOf(await session.undo()))
			expect(given).toEqual([0, 0])
			expect((await read(session, main)).shown).toEqual(before)

			// The cell Mixed names on its own goes with its row, and is back with it.
			await count(async () => changeOf(await session.command({ type: "axis.delete", sheet: mar, axis: "rows", at: 0, count: 1 })))
			expect((await read(session, main)).shown).toEqual(["21", "42", "22", "#REF!"])
			await count(async () => changeOf(await session.undo()))
			expect((await read(session, main)).shown).toEqual(before)
			expect(given.slice(2).every(cells => cells > 0)).toBe(true)
		} finally {
			recalculate.mockRestore()
		}

		session.close()
	})

	it("reads a span that ends at a sheet's copy, its name in quotes with parentheses", async () => {
		const { session, info } = await openFixture(source)
		const mar = info.sheets[3]?.id ?? 0

		// The copy gets a name of its own: SUM('Jan:Mar (2)'!$A$1).
		const change = changeOf(await session.command({ type: "sheet.duplicate", sheet: mar }))
		const copy = change.sheets?.at(-1)?.id ?? 0

		expect(tileEntry(await firstTile(session, copy), 0, 1)?.text).toBe("211")
		changeOf(
			await session.command({
				type: "cells.set",
				sheet: copy,
				cells: cells([
					[0, 0, "300"],
					[0, 2, "=SUM('Jan:Mar (2)'!A1)"]
				])
			})
		)

		const tile = await firstTile(session, copy)

		expect([tileEntry(tile, 0, 1)?.text, tileEntry(tile, 0, 2)?.text]).toEqual(["411", "411"])
		session.close()
	})
})

it("calculates a formula naming a deleted sheet again once that is undone, held no longer", async () => {
	const { session, info } = await openFixture({
		sheets: [
			{
				name: "Main",
				body: '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1+Two!A1</f><v>3</v></c></row></sheetData>'
			},
			{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData>' }
		]
	})
	const [main = 0, two = 0] = info.sheets.map(({ id }) => id)

	await session.intent()
	changeOf(await session.command({ type: "sheet.delete", sheet: two }))
	changeOf(await session.undo())
	changeOf(await session.command({ type: "cells.set", sheet: main, cells: cells([[0, 0, "5"]]) }))

	const entry = tileEntry(await firstTile(session, main), 0, 1)

	expect(entry?.text).toBe("7")
	expect((entry?.flags ?? 0) & CellFlag.CACHED).toBe(0)
	expect(parts(await savedBytes(session))["xl/workbook.xml"]).not.toContain("fullCalcOnLoad")
	session.close()
})

it("shows what a 3-D span reads through undo and redo of a move made before the engine is built", async () => {
	const value = (n: number): string => `<sheetData><row r="1"><c r="A1"><v>${String(n)}</v></c></row></sheetData>`
	const { session, info } = await openFixture({
		sheets: [
			{ name: "Main", body: '<sheetData><row r="1"><c r="A1"><f>SUM(One:Three!A1)</f><v>7</v></c></row></sheetData>' },
			{ name: "One", body: value(1) },
			{ name: "Two", body: value(2) },
			{ name: "Three", body: value(4) }
		]
	})
	const [main = 0, , two = 0] = info.sheets.map(({ id }) => id)
	const shown = async (): Promise<string | undefined> => {
		await session.intent()

		return tileTexts(await firstTile(session, main)).get("0,0")
	}

	changeOf(await session.command({ type: "sheet.move", sheet: two, to: 3 }))
	expect(await shown()).toBe("5")
	changeOf(await session.undo())
	expect(await shown()).toBe("7")
	changeOf(await session.redo())
	expect(await shown()).toBe("5")
	changeOf(await session.undo())
	expect(await shown()).toBe("7")
	session.close()
})

// A filled-down formula is one shared master and children whose stored text is empty, each reading a name over a
// 3-D span; the stored results are stale (99). A delete or move that rewrites the name recalculates them all.
const SPANNED = {
	sheets: [
		{
			name: "One",
			body:
				'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f t="shared" ref="B1:B3" si="0">A1*SUM(Span)</f><v>99</v></c></row>' +
				'<row r="2"><c r="A2"><v>2</v></c><c r="B2"><f t="shared" si="0"/><v>99</v></c></row>' +
				'<row r="3"><c r="A3"><v>3</v></c><c r="B3"><f t="shared" si="0"/><v>99</v></c></row></sheetData>'
		},
		{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData>' },
		{ name: "Three", body: '<sheetData><row r="1"><c r="A1"><v>3</v></c></row></sheetData>' }
	],
	workbookTail: '<definedNames><definedName name="Span">Two:Three!$A$1</definedName></definedNames>'
}

async function spannedResults(session: Awaited<ReturnType<typeof openFixture>>["session"], sheet: number) {
	const tile = await firstTile(session, sheet)
	const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

	return {
		shown: [0, 1, 2].map(row => tileEntry(tile, row, 1)?.text),
		saved: ["B1", "B2", "B3"].map(ref => new RegExp(`<c r="${ref}"[^>]*>.*?<v>(.*?)</v></c>`).exec(saved)?.[1])
	}
}

// A name pointing at a sheet, read by a filled-down formula (a shared master and children) and an ordinary one, all
// with stale stored results (99).
const NAMED_CELL = {
	sheets: [
		{
			name: "One",
			body:
				'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f t="shared" ref="B1:B3" si="0">A1*Rate</f><v>99</v></c>' +
				'<c r="C1"><f>IFERROR(Rate,0)+1</f><v>99</v></c><c r="D1"><f>Rate+1</f><v>99</v></c></row>' +
				'<row r="2"><c r="A2"><v>2</v></c><c r="B2"><f t="shared" si="0"/><v>99</v></c></row>' +
				'<row r="3"><c r="A3"><v>3</v></c><c r="B3"><f t="shared" si="0"/><v>99</v></c></row></sheetData>'
		},
		{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData>' }
	],
	workbookTail: '<definedNames><definedName name="Rate">Two!$A$1</definedName></definedNames>'
}

async function namedResults(session: Awaited<ReturnType<typeof openFixture>>["session"], sheet: number) {
	const tile = await firstTile(session, sheet)
	const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""
	const cells = [
		[0, 1, "B1"],
		[1, 1, "B2"],
		[2, 1, "B3"],
		[0, 2, "C1"],
		[0, 3, "D1"]
	] as const

	return {
		shown: cells.map(([row, col]) => tileEntry(tile, row, col)?.text),
		saved: cells.map(([, , ref]) => new RegExp(`<c r="${ref}"[^>]*>.*?<v>(.*?)</v></c>`).exec(saved)?.[1])
	}
}

describe("sheet session: shared formulas reading a name a sheet edit changed", () => {
	it("recalculates every child once a delete narrows the name", async () => {
		const { session, info } = await openFixture(SPANNED)
		const [one, , three] = info.sheets.map(sheet => sheet.id)

		changeOf(await session.command({ type: "sheet.delete", sheet: three! }))
		expect(parts(await savedBytes(session))["xl/workbook.xml"]).toContain("<definedName name=\"Span\">'Two'!$A$1</definedName>")
		expect(await spannedResults(session, one!)).toEqual({ shown: ["2", "4", "6"], saved: ["2", "4", "6"] })
		session.close()
	})

	it("calculates what reads a name into a deleted sheet as #REF!, master and children alike, and undoes", async () => {
		const { session, info } = await openFixture(NAMED_CELL)
		const [one, two] = info.sheets.map(sheet => sheet.id)

		changeOf(await session.command({ type: "sheet.delete", sheet: two! }))
		expect(parts(await savedBytes(session))["xl/workbook.xml"]).toContain('<definedName name="Rate">#REF!$A$1</definedName>')
		expect(await namedResults(session, one!)).toEqual({
			shown: ["#REF!", "#REF!", "#REF!", "1", "#REF!"],
			saved: ["#REF!", "#REF!", "#REF!", "1", "#REF!"]
		})

		changeOf(await session.undo())
		expect(await namedResults(session, one!)).toEqual({
			shown: ["99", "99", "99", "99", "99"],
			saved: ["99", "99", "99", "99", "99"]
		})
		session.close()
	})

	it("recalculates every child once a move swaps the name's span", async () => {
		const { session, info } = await openFixture(SPANNED)
		const [one, two] = info.sheets.map(sheet => sheet.id)

		changeOf(await session.command({ type: "sheet.move", sheet: two!, to: 2 }))

		expect(await spannedResults(session, one!)).toEqual({ shown: ["5", "10", "15"], saved: ["5", "10", "15"] })
		session.close()
	})
})

it("duplicates a sheet without a view of its own that a deletion, undone, made the active one", async () => {
	const { session, info } = await openFixture({
		sheets: [
			{ name: "One", body: "<sheetData/>" },
			{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData>' }
		]
	})
	const [one = 0, two = 0] = info.sheets.map(({ id }) => id)

	changeOf(await session.command({ type: "sheet.delete", sheet: one }))
	changeOf(await session.undo())

	const copy = changeOf(await session.command({ type: "sheet.duplicate", sheet: two })).sheets?.at(-1)?.id ?? 0

	expect(tileTexts(await firstTile(session, copy)).get("0,0")).toBe("7")

	const reopened = await openFixture(await savedBytes(session))

	expect(reopened.info.sheets.map(({ name }) => name)).toEqual(["One", "Two", "Two (2)"])
	reopened.session.close()
	session.close()
})

describe("sheet session: sheets hidden and shown", () => {
	it("hides the active sheet, moving the active tab to the next visible one, and shows it again", async () => {
		const { session, info, bytes } = await openFixture({
			sheets: [
				{ name: "One", body: '<sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews><sheetData/>' },
				{ name: "Two", body: '<sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetData/>' }
			]
		})
		const one = info.sheets[0]!.id
		const change = changeOf(await session.command({ type: "sheet.state", sheet: one, state: "hidden" }))

		expect(change.sheets?.find(sheet => sheet.id === one)?.state).toBe("hidden")

		const saved = parts(await savedBytes(session))

		expect(saved["xl/workbook.xml"]).toContain('<sheet name="One" sheetId="1" r:id="rId1" state="hidden"/>')
		expect(saved["xl/workbook.xml"]).toMatch(/activeTab="1"/)
		expect(saved["xl/worksheets/sheet1.xml"]).not.toContain('tabSelected="1"')
		expect(saved["xl/worksheets/sheet2.xml"]).toContain('tabSelected="1"')

		changeOf(await session.command({ type: "sheet.state", sheet: one, state: "visible" }))
		expect(parts(await savedBytes(session))["xl/workbook.xml"]).toContain('<sheet name="One" sheetId="1" r:id="rId1"/>')

		changeOf(await session.undo())
		changeOf(await session.undo())

		const undone = parts(await savedBytes(session))

		for (const name of ["xl/workbook.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"])
			expect(undone[name], name).toBe(parts(bytes)[name])

		session.close()
	})

	it("refuses to hide the last visible sheet, and refuses under workbook structure protection", async () => {
		const single = await openFixture({ sheets: [{ name: "One", body: "<sheetData/>" }] })
		const hidden = await single.session.command({ type: "sheet.state", sheet: single.info.sheets[0]!.id, state: "hidden" })

		expect(hidden.ok ? null : hidden.refusal.reason).toBe("lastSheet")
		single.session.close()

		const locked = await openFixture({
			sheets: [
				{ name: "One", body: "<sheetData/>" },
				{ name: "Two", body: "<sheetData/>" }
			],
			workbookTail: '<workbookProtection lockStructure="1"/>'
		})
		const refused = await locked.session.command({ type: "sheet.state", sheet: locked.info.sheets[0]!.id, state: "hidden" })

		expect(refused.ok ? null : refused.refusal.reason).toBe("protectedWorkbook")
		locked.session.close()
	})
})

describe("sheet session: tab colours", () => {
	it("writes a tab colour into the sheet's properties and takes it off", async () => {
		const { session, info, bytes } = await openFixture({ sheets: [{ name: "One", body: "<sheetData/>" }] })
		const one = info.sheets[0]!.id
		const change = changeOf(await session.command({ type: "sheet.tabColor", sheet: one, color: 0xff0000 }))

		expect(change.sheets?.[0]?.tabColor).toBe(0xff0000)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain('<tabColor rgb="FFFF0000"/>')

		changeOf(await session.command({ type: "sheet.tabColor", sheet: one, color: null }))
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		session.close()
	})
})

function withPart(fixture: Fixture, name: string, text: string): Uint8Array {
	const files = unzipSync(buildFixture(fixture))

	files[name] = Uint8Array.from(encodeUtf8(text))

	return new Uint8Array(zipSync(files, { mtime: ZIP_ENTRY_TIME }))
}

describe("sheet session: the sheet list after an undo", () => {
	it("writes the workbook's sheet list as it was, white space included, once a move is undone", async () => {
		const fixture = {
			sheets: [
				{ name: "One", body: "<sheetData/>" },
				{ name: "Two", body: "<sheetData/>" }
			]
		}
		const source = parts(buildFixture(fixture))
		const spaced = (source["xl/workbook.xml"] ?? "").replace("<sheets>", "<sheets>\n    ").replace("</sheets>", "\n  </sheets>")
		const { session, info, bytes } = await openFixture(withPart(fixture, "xl/workbook.xml", spaced))

		changeOf(await session.command({ type: "sheet.move", sheet: info.sheets[0]!.id, to: 1 }))
		changeOf(await session.undo())
		expect(parts(await savedBytes(session))["xl/workbook.xml"]).toBe(parts(bytes)["xl/workbook.xml"])
		session.close()
	})
})

describe("sheet session: a sheet added after one the session added was deleted", () => {
	const ONE = { sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' }] }
	const SEQUENCES: readonly (readonly ["add" | "duplicate", "add" | "duplicate", boolean])[] = [
		["add", "add", false],
		["add", "duplicate", false],
		["duplicate", "add", false],
		["duplicate", "duplicate", false],
		["add", "add", true],
		["duplicate", "duplicate", true]
	]

	for (const [first, second, saves] of SEQUENCES)
		it(`saves ${first}, delete, ${second}${saves ? ", saved in between" : ""}, and undoes to the source`, async () => {
			const { session, info, bytes } = await openFixture(ONE)
			const one = info.sheets[0]!.id
			const make = async (kind: "add" | "duplicate"): Promise<number> => {
				const change = changeOf(
					await session.command(kind === "add" ? { type: "sheet.add" } : { type: "sheet.duplicate", sheet: one })
				)

				return change.sheets!.find(sheet => sheet.id !== one)!.id
			}
			const added = await make(first)

			if (saves) await savedBytes(session)

			changeOf(await session.command({ type: "sheet.delete", sheet: added }))

			if (saves) await savedBytes(session)

			await make(second)

			const saved = await savedBytes(session)
			const reopened = await openFixture(saved)

			expect(reopened.info.sheets).toHaveLength(2)
			reopened.session.close()

			for (let k = 0; k < 3; k++) changeOf(await session.undo())

			expect(await savedBytes(session)).toEqual(bytes)

			for (let k = 0; k < 3; k++) changeOf(await session.redo())

			expect(parts(await savedBytes(session))).toEqual(parts(saved))
			session.close()
		})
})
