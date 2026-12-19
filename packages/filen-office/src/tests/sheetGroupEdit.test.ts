import { describe, expect, it } from "vitest"
import type { SheetSession } from "../core/sheet/session"
import type { XlsxDocument } from "../core/xlsx/edit/document"
import { inThreadSheetHost } from "../dom/sheet/host"
import { parts } from "./xlsxWriteFixtures"
import { buildFixture, cells, changeOf, firstTile, openFixture, refusalOf, savedBytes, tileEntry } from "./sheetSessionFixtures"

// Grouped sheets: one edit made on every sheet of the group, undone and redone as one step; a refusal on any sheet
// leaves every sheet as it was.

const THREE = {
	sheets: [
		{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' },
		{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData>' },
		{ name: "Three", body: '<sheetData><row r="1"><c r="A1"><v>3</v></c></row></sheetData>' }
	],
	workbookTail: ""
}

async function texts(session: Awaited<ReturnType<typeof openFixture>>["session"], sheets: readonly number[], row: number, col: number) {
	const found: (string | null)[] = []

	for (const sheet of sheets) found.push(tileEntry(await firstTile(session, sheet), row, col)?.text ?? null)

	return found
}

describe("sheet session: grouped sheets", () => {
	it("writes an entry on every sheet of the group, and undoes and redoes it as one step", async () => {
		const { session, info } = await openFixture(THREE)
		const [one, two, three] = info.sheets.map(sheet => sheet.id) as [number, number, number]
		const change = changeOf(
			await session.command({
				type: "sheets.group",
				sheets: [one, three],
				command: { type: "cells.set", sheet: one, cells: cells([[1, 1, "Total"]]) }
			})
		)

		expect(change.state.canUndo).toBe(true)
		expect(await texts(session, [one, two, three], 1, 1)).toEqual(["Total", null, "Total"])

		changeOf(await session.undo())
		expect(await texts(session, [one, two, three], 1, 1)).toEqual([null, null, null])

		changeOf(await session.redo())
		expect(await texts(session, [one, two, three], 1, 1)).toEqual(["Total", null, "Total"])

		const saved = parts(await savedBytes(session))

		expect(saved["xl/worksheets/sheet1.xml"]).toContain('r="B2"')
		expect(saved["xl/worksheets/sheet2.xml"]).not.toContain('r="B2"')
		expect(saved["xl/worksheets/sheet3.xml"]).toContain('r="B2"')
		session.close()
	})

	it("formats the same cells of every sheet of the group", async () => {
		const { session, info } = await openFixture(THREE)
		const [one, two] = info.sheets.map(sheet => sheet.id) as [number, number]
		const range = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }

		changeOf(
			await session.command({
				type: "sheets.group",
				sheets: [one, two],
				command: { type: "format.apply", sheet: one, ranges: [range], patch: { bold: true } }
			})
		)

		const styles = await Promise.all([one, two].map(async sheet => tileEntry(await firstTile(session, sheet), 0, 0)?.style ?? 0))

		expect(styles[0]).not.toBe(0)
		expect(styles[1]).toBe(styles[0])
		session.close()
	})

	it("refuses the whole group when one sheet refuses, leaving the sheets before it as they were", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{ name: "One", body: "<sheetData/>" },
				{ name: "Locked", body: '<sheetData/><sheetProtection sheet="1"/>' }
			],
			workbookTail: ""
		})
		const [one, locked] = info.sheets.map(sheet => sheet.id) as [number, number]
		const result = await session.command({
			type: "sheets.group",
			sheets: [one, locked],
			command: { type: "cells.set", sheet: one, cells: cells([[0, 0, "x"]]) }
		})

		expect(refusalOf(result)).toBe("protectedSheet")
		expect(await texts(session, [one, locked], 0, 0)).toEqual([null, null])
		// The refused group left no step: undoing the next edit leaves nothing to undo.
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[5, 5, "y"]]) }))
		expect(changeOf(await session.undo()).state.canUndo).toBe(false)
		session.close()
	})

	it("reads the protection of a grouped sheet not parsed yet before formatting it", async () => {
		const bytes = buildFixture({
			sheets: [
				{ name: "One", body: "<sheetData/>" },
				{ name: "Locked", body: '<sheetData/><sheetProtection sheet="1"/>' }
			],
			workbookTail: ""
		})
		// No slices of its own: the sheets after the first stay unparsed until asked for.
		const opened = await inThreadSheetHost().open(bytes, { kind: "xlsx" }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const { session, info } = opened
		const [one, locked] = info.sheets.map(sheet => sheet.id) as [number, number]
		const range = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
		const document = (session as SheetSession<XlsxDocument>).document

		// A proof that parses nothing: the sheet is still unparsed when its protection is asked for.
		document.prove = () => Promise.resolve({ state: "writable" })

		expect(document.isReady(locked)).toBe(false)

		const result = await session.command({
			type: "sheets.group",
			sheets: [locked, one],
			command: { type: "format.apply", sheet: one, ranges: [range], patch: { bold: true } }
		})

		expect(refusalOf(result)).toBe("protectedSheet")
		expect(tileEntry(await firstTile(session, one), 0, 0)?.style ?? 0).toBe(0)
		session.close()
	})

	it("refuses an edit grouped sheets do not share", async () => {
		const { session, info } = await openFixture(THREE)
		const [one, two] = info.sheets.map(sheet => sheet.id) as [number, number]
		const result = await session.command({
			type: "sheets.group",
			sheets: [one, two],
			command: { type: "sheet.rename", sheet: one, name: "Renamed" }
		})

		expect(refusalOf(result)).toBe("unsupported")
		session.close()
	})
})
