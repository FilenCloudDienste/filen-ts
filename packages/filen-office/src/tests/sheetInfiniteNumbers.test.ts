import { describe, expect, it } from "vitest"
import { convertSheet } from "../core/ods/convert"
import type { SheetCommand, SheetId, SheetRange, SheetSessionApi } from "../core/sheet/protocol"
import { buildFixture, cells, changeOf, firstTile, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { parts } from "./xlsxWriteFixtures"

// A file's number past a double, or its text "Infinity": shown as #NUM!, kept as written while its row is
// rewritten, and written as that error in a cell that has no source.

const range = (startRow: number, startCol: number, endRow: number, endCol: number): SheetRange => ({ startRow, startCol, endRow, endCol })

const VALUES = ["Infinity", "-Infinity", "1e999"] as const

function fixture(value: string): Uint8Array {
	return buildFixture({
		sheets: [
			{
				name: "One",
				body:
					`<sheetData><row r="1"><c r="A1"><v>${value}</v></c><c r="B1"><v>3</v></c></row>` +
					'<row r="2"><c r="A2"><v>5</v></c><c r="B2"><v>1</v></c></row></sheetData>'
			},
			{ name: "Two", body: "<sheetData/>" }
		]
	})
}

// The sheets' markup after the commands and a save, and what the first shows when the saved file is opened again.
async function after(
	value: string,
	run: (session: SheetSessionApi, one: SheetId, two: SheetId) => Promise<readonly SheetCommand[]>
): Promise<{ readonly one: string; readonly two: string; readonly shown: Map<string, string> }> {
	const { session, info } = await openFixture(fixture(value))
	const one = info.sheets[0]?.id ?? 0
	const two = info.sheets[1]?.id ?? 0

	expect(tileTexts(await firstTile(session, one)).get("0,0")).toBe("#NUM!")
	await session.intent()

	for (const command of await run(session, one, two)) changeOf(await session.command(command))

	const bytes = await savedBytes(session)

	// A second save of the same document too.
	await savedBytes(session)
	session.close()

	const reopened = await openFixture(bytes)
	const shown = tileTexts(await firstTile(reopened.session, reopened.info.sheets[0]?.id ?? 0))

	reopened.session.close()

	const saved = parts(bytes)

	return { one: saved["xl/worksheets/sheet1.xml"] ?? "", two: saved["xl/worksheets/sheet2.xml"] ?? "", shown }
}

async function paste(
	session: SheetSessionApi,
	from: SheetId,
	to: SheetId,
	at: { readonly row: number; readonly col: number },
	extra: object = {}
): Promise<SheetCommand> {
	const copy = await session.query("copy", { sheet: from, range: range(0, 0, 0, 0), cut: "cut" in extra })

	if (!("clip" in copy)) throw new Error("copy refused")

	return { type: "clipboard.paste", sheet: to, at, text: copy.text, clip: copy.clip, ...("cut" in extra ? {} : extra) }
}

describe.each(VALUES)("a number %s in a file", value => {
	const kept = `<v>${value}</v>`

	it("keeps its text when another cell of its row is typed into", async () => {
		const { one, shown } = await after(value, async (_, sheet) => [{ type: "cells.set", sheet, cells: cells([[0, 3, "9"]]) }])

		expect(one).toContain(`<c r="A1">${kept}</c>`)
		expect(shown.get("0,0")).toBe("#NUM!")
		expect(shown.get("0,3")).toBe("9")
	})

	it("keeps its text when it is formatted", async () => {
		const { one } = await after(value, async (_, sheet) => [
			{ type: "format.apply", sheet, ranges: [range(0, 0, 0, 0)], patch: { bold: true } },
			{ type: "cells.set", sheet, cells: cells([[0, 3, "9"]]) }
		])

		expect(one).toMatch(new RegExp(`<c r="A1" s="\\d+">${kept}</c>`))
	})

	it("keeps its text through a column inserted before it", async () => {
		const { one } = await after(value, async (_, sheet) => [
			{ type: "axis.insert", sheet, axis: "cols", at: 0, count: 1 },
			{ type: "cells.set", sheet, cells: cells([[0, 0, "9"]]) }
		])

		expect(one).toContain(`<c r="B1">${kept}</c>`)
	})

	it("is written as #NUM! by a sort that moves it to another row, and by a fill", async () => {
		const sort: SheetCommand = {
			type: "sort.apply",
			sheet: 0,
			range: range(0, 0, 1, 1),
			orientation: "rows",
			header: false,
			caseSensitive: false,
			keys: [{ index: 1, descending: false }]
		}
		const sorted = await after(value, async (_, sheet) => [{ ...sort, sheet }])

		expect(sorted.one).toContain('<c r="A2" t="e"><v>#NUM!</v></c>')
		expect([sorted.shown.get("0,0"), sorted.shown.get("1,0")]).toEqual(["5", "#NUM!"])

		const filled = await after(value, async (_, sheet) => [
			{ type: "fill.copy", sheet, ranges: [range(0, 0, 1, 0)], direction: "down" }
		])

		expect(filled.one).toContain(`<c r="A1">${kept}</c>`)
		expect(filled.one).toContain('<c r="A2" t="e"><v>#NUM!</v></c>')
	})

	it("converts to OpenDocument as the error it is shown as, like a formula's result", async () => {
		const source = buildFixture({
			sheets: [
				{
					name: "One",
					body: `<sheetData><row r="1"><c r="A1"><v>${value}</v></c><c r="B1"><f>C1*2</f><v>${value}</v></c><c r="C1"><v>3</v></c></row></sheetData>`
				}
			]
		})
		const converted = await convertSheet(source, "xlsx", "ods")

		if (!converted.ok) throw new Error(converted.message)

		expect(converted.lossy).toEqual([])

		const content = parts(converted.bytes)["content.xml"] ?? ""

		expect(content).toMatch(/<table:table-cell[^>]* table:formula="of:=#NUM!"[^>]*><text:p>#NUM!<\/text:p>/)
		expect(content).toMatch(/<table:table-cell[^>]* table:formula="of:=\[\.C1\]\*2"[^>]*><text:p>#NUM!<\/text:p>/)
		expect(content).not.toContain("INF")
	})

	it("saves on a copy of its sheet", async () => {
		const { one } = await after(value, async (_, sheet) => [
			{ type: "sheet.duplicate", sheet },
			{ type: "cells.set", sheet, cells: cells([[0, 3, "9"]]) }
		])

		expect(one).toContain(`<c r="A1">${kept}</c>`)
	})

	it.each<[string, "one" | "two", string, Parameters<typeof after>[1]]>([
		["pasted in its row", "one", "E1", async (session, sheet) => [await paste(session, sheet, sheet, { row: 0, col: 4 })]],
		["pasted in another row", "one", "E6", async (session, sheet) => [await paste(session, sheet, sheet, { row: 5, col: 4 })]],
		[
			"pasted as a value",
			"one",
			"E6",
			async (session, sheet) => [await paste(session, sheet, sheet, { row: 5, col: 4 }, { values: true })]
		],
		["pasted on another sheet", "two", "E6", async (session, one, two) => [await paste(session, one, two, { row: 5, col: 4 })]],
		["cut and pasted", "one", "E6", async (session, sheet) => [await paste(session, sheet, sheet, { row: 5, col: 4 }, { cut: true })]],
		[
			"moved",
			"one",
			"E6",
			async (_, sheet) => [{ type: "cells.move", sheet, range: range(0, 0, 0, 0), to: { row: 5, col: 4 }, copy: false }]
		]
	])("is the error it is shown as where it is %s", async (_, on, ref, run) => {
		expect((await after(value, run))[on]).toContain(`<c r="${ref}" t="e"><v>#NUM!</v></c>`)
	})
})
