import { describe, expect, it } from "vitest"
import { axisMoveOrder, orderedAxisSpans } from "../core/sheet/axisSpans"
import { SHEET_MAX_ROWS, type SheetAxis, type SheetAxisSpan, type SheetCommand, type SheetSessionApi } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { parts, type FixtureSheet } from "./xlsxWriteFixtures"
import { IMMEDIATE, cells, firstTile, openFixture, savedBytes, tileEntry, tileTexts, changeOf } from "./sheetSessionFixtures"
import { sheetBody } from "./sheetKeysFixtures"

// Rows and columns inserted or deleted at several spans at once (a selection of several ranges), as Excel does: an
// insert before each span, a delete of every span, in one undo step; what refers to the cells moves with them.

// A1:A8 hold 1..8; B1 sums them; C3:D3 merged; a rule over A5:A6, a validation on A7.
const SHEET: FixtureSheet = {
	name: "One",
	body:
		"<sheetData>" +
		Array.from(
			{ length: 8 },
			(_, k) =>
				`<row r="${String(k + 1)}"><c r="A${String(k + 1)}"><v>${String(k + 1)}</v></c>${k === 0 ? '<c r="B1"><f>SUM(A1:A8)</f><v>36</v></c>' : ""}</row>`
		).join("") +
		'</sheetData><mergeCells count="1"><mergeCell ref="C3:D3"/></mergeCells>' +
		'<conditionalFormatting sqref="A5:A6"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>0</formula></cfRule></conditionalFormatting>' +
		'<dataValidations count="1"><dataValidation type="whole" sqref="A7"><formula1>0</formula1></dataValidation></dataValidations>'
}

// styles.xml's children.
const STYLES =
	'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
	'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
	'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
	'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
	'<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
	'<dxfs count="1"><dxf><font><b/></font></dxf></dxfs>'

async function opened(): ReturnType<typeof openFixture> {
	return openFixture({ sheets: [SHEET], styles: STYLES })
}

function columnA(texts: Map<string, string>): string[] {
	return Array.from({ length: 12 }, (_, row) => texts.get(`${String(row)},0`) ?? "")
}

describe("axis spans: order and refusals", () => {
	it("moves the last span first, whatever order the command names them in", () => {
		expect(
			orderedAxisSpans(
				[
					{ at: 1, count: 2 },
					{ at: 7, count: 1 },
					{ at: 4, count: 1 }
				],
				100
			)
		).toEqual([
			{ at: 7, count: 1 },
			{ at: 4, count: 1 },
			{ at: 1, count: 2 }
		])
	})

	it("takes spans that touch, and refuses spans that overlap as Excel refuses overlapping selections", () => {
		expect(
			orderedAxisSpans(
				[
					{ at: 1, count: 2 },
					{ at: 3, count: 1 }
				],
				100
			)
		).toHaveLength(2)
		expect(
			orderedAxisSpans(
				[
					{ at: 1, count: 3 },
					{ at: 3, count: 1 }
				],
				100
			)
		).toEqual({ reason: "multipleSelection", detail: "overlapping" })
		expect(
			orderedAxisSpans(
				[
					{ at: 2, count: 1 },
					{ at: 2, count: 1 }
				],
				100
			)
		).toEqual({ reason: "multipleSelection", detail: "overlapping" })
	})

	it("refuses spans past the sheet or empty, and takes the one-span form as it is", () => {
		expect(orderedAxisSpans([], 100)).toEqual({ reason: "tooLarge" })
		expect(orderedAxisSpans([{ at: 99, count: 2 }], 100)).toEqual({ reason: "tooLarge" })
		expect(orderedAxisSpans([{ at: 0, count: 0 }], 100)).toEqual({ reason: "tooLarge" })
		expect(axisMoveOrder({ sheet: 0, axis: "rows", at: 3, count: 2 })).toEqual([{ at: 3, count: 2 }])
	})
})

describe("sheet session: rows inserted and deleted at several spans", () => {
	it("inserts before each span, moving formulas, merges, rules and validations, and undoes in one step", async () => {
		const { session, info, bytes } = await opened()
		const sheet = info.sheets[0]!.id

		changeOf(
			await session.command({
				type: "axis.insert",
				sheet,
				axis: "rows",
				spans: [
					{ at: 1, count: 2 },
					{ at: 4, count: 1 }
				]
			})
		)

		expect(columnA(tileTexts(await firstTile(session, sheet)))).toEqual(["1", "", "", "2", "3", "4", "", "5", "6", "7", "8", ""])

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain("SUM(A1:A11)")
		expect(xml).toContain('ref="C5:D5"')
		expect(xml).toContain('sqref="A8:A9"')
		expect(xml).toContain('sqref="A10"')

		expect(changeOf(await session.undo()).state.canUndo).toBe(false)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])

		changeOf(await session.redo())
		expect(columnA(tileTexts(await firstTile(session, sheet)))).toEqual(["1", "", "", "2", "3", "4", "", "5", "6", "7", "8", ""])
		session.close()
	})

	it("deletes every span, moving what refers to the rows after them", async () => {
		const { session, info, bytes } = await opened()
		const sheet = info.sheets[0]!.id

		changeOf(
			await session.command({
				type: "axis.delete",
				sheet,
				axis: "rows",
				spans: [
					{ at: 4, count: 1 },
					{ at: 1, count: 2 }
				]
			})
		)

		expect(columnA(tileTexts(await firstTile(session, sheet))).slice(0, 6)).toEqual(["1", "4", "6", "7", "8", ""])

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain("SUM(A1:A5)")
		expect(xml).not.toContain("<mergeCell ")
		expect(xml).toContain('sqref="A3"')
		expect(xml).toContain('sqref="A4"')

		changeOf(await session.undo())
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		session.close()
	})

	it("refuses overlapping spans and changes nothing", async () => {
		const { session, info } = await opened()
		const result = await session.command({
			type: "axis.delete",
			sheet: info.sheets[0]!.id,
			axis: "rows",
			spans: [
				{ at: 1, count: 3 },
				{ at: 2, count: 1 }
			]
		})

		expect(result.ok ? null : result.refusal).toEqual({ reason: "multipleSelection", detail: "overlapping" })
		expect(result.ok ? null : result.state.dirty).toBe(false)
		session.close()
	})

	it("takes back the spans it moved when a later one is refused", async () => {
		const last = SHEET_MAX_ROWS - 1
		const { session, info, bytes } = await openFixture({
			sheets: [
				{
					name: "One",
					body: `<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="${String(last)}"><c r="A${String(last)}"><v>2</v></c></row></sheetData>`
				}
			]
		})
		// The first insert (the later span) moves the last cell to the sheet's last row; the second would push it off.
		const result = await session.command({
			type: "axis.insert",
			sheet: info.sheets[0]!.id,
			axis: "rows",
			spans: [
				{ at: 0, count: 1 },
				{ at: 5, count: 1 }
			]
		})

		expect(result.ok ? null : result.refusal.reason).toBe("tooLarge")
		expect(result.ok ? null : { canUndo: result.state.canUndo, dirty: result.state.dirty }).toEqual({ canUndo: false, dirty: false })
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		session.close()
	})
})

// Formulas of every kind a move changes: running totals, ranges cut at their ends, a name of one cell, a shared group,
// results the file keeps none of (columns F and G), another sheet's.
const ROWS = 16
const formulas = Array.from({ length: ROWS }, (_, k) => {
	const row = k + 1

	return [
		(k * 7) % 11,
		{ f: `SUM(A$1:A${String(row)})`, v: 0 },
		{ f: `A${String(((k + 5) % ROWS) + 1)}*2`, v: 0 },
		{ f: `RATE+A${String(row)}`, v: 0 },
		null,
		`=SUM(A${String(Math.max(1, row - 3))}:A${String(row)})`,
		k % 5 === 0 ? `=FORMULATEXT(C${String(row)})` : `=SUBTOTAL(109,A2:A${String(row + 1)})`
	]
})
const shared = (body: string): string =>
	Array.from({ length: 8 }, (_, k) => k + 4).reduce(
		(xml, row) =>
			xml.replace(
				`<c r="F${String(row)}">`,
				`<c r="E${String(row)}" s="1">${row === 4 ? '<f t="shared" ref="E4:E11" si="0">A4*$A$6</f>' : '<f t="shared" si="0"/>'}<v>0</v></c><c r="F${String(row)}">`
			),
		body
	)

const MOVED = {
	sheets: [
		{ name: "One", body: `${shared(sheetBody(formulas))}<mergeCells count="1"><mergeCell ref="L14:M15"/></mergeCells>` },
		{ name: "Two", body: sheetBody(formulas.map((_, k) => [{ f: `One!A${String(k + 1)}+SUM(One!A2:B9)`, v: 0 }])) }
	],
	styles: STYLES.replace(
		/<cellXfs.*<\/cellXfs>/,
		'<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="1" borderId="0" xfId="0" applyFill="1"/></cellXfs>'
	),
	workbookTail: '<definedNames><definedName name="RATE">One!$A$6</definedName></definedNames>'
}

// What both sheets show, and their parts as saved.
async function shown(session: SheetSessionApi, sheets: readonly number[]): Promise<{ cells: string[]; saved: (string | undefined)[] }> {
	const texts: string[] = []

	for (const sheet of sheets) {
		const tile = await firstTile(session, sheet)

		for (let row = 0; row < 40; row++)
			for (let col = 0; col < 16; col++) {
				const cell = tileEntry(tile, row, col)

				if (cell !== null)
					texts.push(`${String(sheet)}!${String(row)},${String(col)} ${cell.text} ${String(cell.input)} ${String(cell.flags)}`)
			}
	}

	const saved = parts(await savedBytes(session))

	return { cells: texts, saved: ["xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml", "xl/workbook.xml"].map(name => saved[name]) }
}

describe("sheet session: several spans as one step or a step each", () => {
	const rows: readonly SheetAxisSpan[] = [
		{ at: 1, count: 1 },
		{ at: 5, count: 2 },
		{ at: 9, count: 1 },
		{ at: 13, count: 1 }
	]
	const cols: readonly SheetAxisSpan[] = [
		{ at: 0, count: 1 },
		{ at: 2, count: 1 },
		{ at: 5, count: 1 }
	]

	it.each<[string, "axis.insert" | "axis.delete", SheetAxis, readonly SheetAxisSpan[]]>([
		["rows inserted", "axis.insert", "rows", rows],
		["rows deleted", "axis.delete", "rows", rows],
		["columns inserted", "axis.insert", "cols", cols],
		["columns deleted", "axis.delete", "cols", cols]
	])("reads and saves the same: %s, undone, edited after it and redone", async (_, type, axis, spans) => {
		const one = await openFixture(MOVED)
		const each = await openFixture(MOVED)
		const sheets = one.info.sheets.map(sheet => sheet.id)
		const sheet = sheets[0] ?? 0
		const both = async (run: (session: SheetSessionApi, times: number) => Promise<void>): Promise<void> => {
			await run(one.session, 1)
			await run(each.session, spans.length)
		}
		const same = async (): Promise<Awaited<ReturnType<typeof shown>>> => {
			const read = await shown(one.session, sheets)

			expect(read).toEqual(await shown(each.session, sheets))

			return read
		}
		const move = (): Promise<void> =>
			both(async (session, times) => {
				if (times === 1) changeOf(await session.command({ type, sheet, axis, spans } as SheetCommand))
				else
					for (const span of [...spans].reverse()) changeOf(await session.command({ type, sheet, axis, ...span } as SheetCommand))
			})
		const undo = (): Promise<void> =>
			both(async (session, times) => {
				for (let k = 0; k < times; k++) changeOf(await session.undo())
			})
		// A number the formulas read, and what the engine makes of it.
		const typed = async (): Promise<void> => {
			await both(async session => void changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[2, 0, "100"]]) })))
			await same()
			await both(async session => void changeOf(await session.undo()))
		}

		await both(async session => {
			// Two arrays: the second blocked by the merged cells until rows go.
			for (const cell of [cells([[1, 9, "=SORT(A2:A8)"]]), cells([[10, 11, "=SORT(A2:A8)"]])])
				changeOf(await session.command({ type: "cells.set", sheet, cells: cell }))
		})
		await same()
		await move()

		const moved = await same()

		await undo()
		await same()
		await typed()
		await move()
		await undo()
		await both(async (session, times) => {
			for (let k = 0; k < times; k++) changeOf(await session.redo())
		})

		expect((await same()).cells).toEqual(moved.cells)

		await typed()
		one.session.close()
		each.session.close()
	})
})

describe("sheet session: a dynamic array across several spans deleted", () => {
	it("is blocked again once undone, after its cells changed too", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: `${sheetBody(Array.from({ length: 24 }, (_, k) => [30 - k]))}<mergeCells count="1"><mergeCell ref="E21:F22"/></mergeCells>`
				}
			]
		})
		const sheet = info.activeSheet
		const array = async (row: number): Promise<string | undefined> => tileEntry(await firstTile(session, sheet), row, 4)?.text

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[17, 4, "=SORT(A2:A6)"]]) }))
		expect(await array(17)).toBe("#SPILL!")

		// The first moves make room for it, the later ones cut what it reads.
		const spans = [1, 5, 12, 19].map(at => ({ at, count: 2 }))

		changeOf(await session.command({ type: "axis.delete", sheet, axis: "rows", spans }))
		expect([await array(11), await array(12)]).toEqual(["26", "27"])

		changeOf(await session.undo())
		expect(await array(17)).toBe("#SPILL!")

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[3, 0, "2"]]) }))
		expect(await array(17)).toBe("#SPILL!")
		session.close()
	})
})

describe("sheet session: the headers of a table's new columns", () => {
	const HEADERS = '<row r="1"><c r="A1" t="inlineStr"><is><t>HA</t></is></c><c r="B1" t="inlineStr"><is><t>HB</t></is></c>'
	const table = (tail: string, workbookTail?: string) => ({
		sheets: [
			{
				name: "One",
				body:
					`<sheetData>${HEADERS}${tail}</row>` +
					Array.from(
						{ length: 11 },
						(_, k) => `<row r="${String(k + 2)}"><c r="A${String(k + 2)}"><v>${String(18 - k)}</v></c></row>`
					).join("") +
					'</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
				rels: '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/>'
			}
		],
		parts: {
			"xl/tables/table1.xml": {
				text: '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="T1" displayName="T1" ref="A1:B4"><autoFilter ref="A1:B4"/><tableColumns count="2"><tableColumn id="1" name="HA"/><tableColumn id="2" name="HB"/></tableColumns></table>',
				type: "application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"
			}
		},
		...(workbookTail !== undefined && { workbookTail })
	})

	it("count in the formulas over them, the insert made and redone", async () => {
		const { session, info } = await openFixture(table('<c r="D1"><f>COUNTA(A1:B1)</f><v>2</v></c>'))
		const sheet = info.activeSheet
		const count = async (col: number): Promise<string | undefined> => tileEntry(await firstTile(session, sheet), 0, col)?.text

		await session.intent()
		changeOf(await session.command({ type: "axis.insert", sheet, axis: "cols", at: 1, count: 2 }))
		expect(await count(5)).toBe("4")
		changeOf(await session.undo())
		expect(await count(3)).toBe("2")
		changeOf(await session.redo())
		expect(await count(5)).toBe("4")
		session.close()
	})

	it.each([
		["rows deleted", { type: "axis.delete", axis: "rows", spans: [7, 10].map(at => ({ at, count: 1 })) } as const],
		["one row deleted", { type: "axis.delete", axis: "rows", at: 10, count: 1 } as const],
		[
			"a sort",
			{
				type: "sort.apply",
				range: { startRow: 6, startCol: 0, endRow: 9, endCol: 0 },
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 0, descending: false }]
			} as const
		]
	])("stay in the file once %s and undone, a dynamic array calculated by hand between", async (_name, command) => {
		const { session, info } = await openFixture(table("", '<calcPr calcMode="manual"/>'))
		const sheet = info.activeSheet

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 6, "=SORT(A8:A9)"]]) }))
		changeOf(await session.command({ type: "axis.insert", sheet, axis: "cols", at: 1, count: 1 }))
		changeOf(await session.command({ ...command, sheet }))
		changeOf(await session.command({ type: "calc.now" }))
		changeOf(await session.undo())
		await savedBytes(session)
		expect(tileEntry(await firstTile(session, sheet), 0, 1)?.text).toBe("Column1")
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain('<c r="B1"')
		session.close()
	})
})

describe("text session: rows deleted at several spans", () => {
	it("deletes every span of a CSV in one step", async () => {
		const host = inThreadSheetHost()
		const result = await host.open(new TextEncoder().encode("a\nb\nc\nd\ne\n"), { kind: "csv", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(result.kind)

		const { session, info } = result
		const sheet = info.sheets[0]!.id

		changeOf(
			await session.command({
				type: "axis.delete",
				sheet,
				axis: "rows",
				spans: [
					{ at: 1, count: 1 },
					{ at: 3, count: 1 }
				]
			})
		)
		expect(columnA(tileTexts(await firstTile(session, sheet))).slice(0, 4)).toEqual(["a", "c", "e", ""])

		changeOf(await session.undo())
		expect(columnA(tileTexts(await firstTile(session, sheet))).slice(0, 6)).toEqual(["a", "b", "c", "d", "e", ""])
		session.close()
	})
})
