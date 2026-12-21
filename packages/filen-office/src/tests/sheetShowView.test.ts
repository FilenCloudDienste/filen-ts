import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { convertSheet } from "../core/ods/convert/index"
import { openOds } from "../core/ods/open"
import type { SheetCommand, SheetId } from "../core/sheet/protocol"
import type { SheetChangeSink } from "../core/sheet/registry"
import { showView } from "../core/xlsx/edit/showView"
import { openTextSession } from "../core/sheet/text"
import { encodeUtf8 } from "../core/xml/index"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsDocument, table } from "./odsFixtures"
import { IMMEDIATE, changeOf, openFixture, savedBytes } from "./sheetSessionFixtures"
import { buildFixture, parts } from "./xlsxWriteFixtures"

// Gridlines and row and column headings turned on and off (View > Show): written into the sheet's view
// (ECMA-376 §18.3.1.87 showGridLines, showRowColHeaders), into an OpenDocument spreadsheet's settings.xml
// (ShowGrid per sheet, HasColumnRowHeaders for the document), and kept in the session for a text file.

describe("view.show on a workbook", () => {
	it("hides gridlines and headings in the layout and the sheet view, and undoes to the source", async () => {
		const { session, info, bytes } = await openFixture({
			sheets: [{ name: "One", body: '<sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews><sheetData/>' }]
		})
		const sheet = info.sheets[0]!.id
		const grid = changeOf(await session.command({ type: "view.show", sheet, gridLines: false }))

		expect(grid.layouts[0]?.layout.gridLines).toBe(false)
		expect(grid.layouts[0]?.layout.headings).toBe(true)
		expect(grid.state.dirty).toBe(true)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain('showGridLines="0"')

		const headings = changeOf(await session.command({ type: "view.show", sheet, headings: false }))

		expect(headings.layouts[0]?.layout.headings).toBe(false)

		const written = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(written).toContain('showGridLines="0"')
		expect(written).toContain('showRowColHeaders="0"')

		// Asking for what is already shown is no edit.
		const same = await session.command({ type: "view.show", sheet, gridLines: false })

		expect(same.ok ? same.change.layouts : null).toEqual([])

		changeOf(await session.undo())
		changeOf(await session.undo())

		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])

		const redone = changeOf(await session.redo())

		expect(redone.layouts[0]?.layout.gridLines).toBe(false)
		session.close()
	})

	it("shows the gridlines a file hides again", async () => {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: '<sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews><sheetData/>' }]
		})
		const sheet = info.sheets[0]!.id
		const shown = changeOf(await session.command({ type: "view.show", sheet, gridLines: true }))

		expect(shown.layouts[0]?.layout.gridLines).toBe(true)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).not.toContain("showGridLines")
		session.close()
	})
})

describe("view.show on a text file", () => {
	it("keeps gridlines and headings in the session: the file stays as it was", async () => {
		const bytes = encodeUtf8("a,b\n1,2\n")
		const opened = await openTextSession(bytes.slice(), { kind: "csv", slicing: IMMEDIATE }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const session = opened.session
		const hidden = changeOf(await session.command({ type: "view.show", sheet: 0, gridLines: false, headings: false }))

		expect(hidden.layouts[0]?.layout.gridLines).toBe(false)
		expect(hidden.layouts[0]?.layout.headings).toBe(false)
		expect(hidden.state.dirty).toBe(false)
		expect(hidden.state.canUndo).toBe(false)
		session.close()
	})
})

describe("view.show on an OpenDocument spreadsheet", () => {
	// A change sink that keeps nothing: the undo's layouts are read from the models.
	const SINK = new Proxy({}, { get: () => () => undefined }) as SheetChangeSink
	const ROW =
		'<table:table-column/><table:table-row><table:table-cell office:value-type="string"><text:p>a</text:p></table:table-cell></table:table-row>'

	async function open() {
		const host = inThreadSheetHost()
		const result = await host.open(
			odsBytes({ body: table("S", "", ROW) + table("T", "", ROW) }),
			{ kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } },
			() => undefined
		)

		if (result.kind !== "opened") throw new Error(result.kind === "failed" ? result.message : result.kind)

		await result.session.intent()

		return { session: result.session, sheets: result.info.sheets.map(sheet => sheet.id) }
	}

	async function run(session: Awaited<ReturnType<typeof open>>["session"], command: SheetCommand): Promise<void> {
		const result = await session.command(command)

		if (!result.ok) throw new Error(`${command.type}: ${JSON.stringify(result.refusal)}`)
	}

	it("writes one sheet's grid and the document's headers into settings.xml, and reads them back", async () => {
		const { session, sheets } = await open()
		const [one = 0, two = 1] = sheets

		await run(session, { type: "view.show", sheet: one, gridLines: false })
		await run(session, { type: "view.show", sheet: two, headings: false })

		const result = await session.save()

		if (!result.ok) throw new Error(result.message)

		const settings = strFromU8(unzipSync(result.bytes)["settings.xml"] ?? new Uint8Array(0))

		expect(settings).toContain('<config:config-item config:name="HasColumnRowHeaders" config:type="boolean">false</config:config-item>')
		expect(settings).toContain('<config:config-item config:name="ShowGrid" config:type="boolean">false</config:config-item>')

		const back = await openOds(bytesSource(result.bytes))

		if (!back.ok) throw new Error(back.message)

		const document = odsDocument(back)

		await document.readyAllSheets()

		expect(document.model(0)?.view.gridLines).toBe(false)
		expect(document.model(1)?.view.gridLines).toBe(true)
		// The headers are the document's: hidden on one sheet, hidden on all.
		expect(document.model(0)?.view.headings).toBe(false)
		expect(document.model(1)?.view.headings).toBe(false)
		session.close()
	})

	it("hides the headers on every sheet, the active one's undo putting all of them back", async () => {
		const opened = await openOds(bytesSource(odsBytes({ body: table("S", "", ROW) + table("T", "", ROW) + table("U", "", ROW) })))

		if (!opened.ok) throw new Error(opened.message)

		const document = odsDocument(opened)
		const laidOut: SheetId[] = []
		const step = await showView(document, 0, { headings: false }, { layout: sheet => laidOut.push(sheet) })

		if (step === null || "refused" in step) throw new Error("no edit")

		expect(document.allReady).toBe(true)
		expect([0, 1, 2].map(sheet => document.model(sheet)?.view.headings)).toEqual([false, false, false])
		expect(laidOut).toEqual([0, 1, 2])

		await step.undo(SINK)

		expect([0, 1, 2].map(sheet => document.model(sheet)?.view.headings)).toEqual([true, true, true])
	})

	it("gives a sheet added after the headers are hidden the document's headers, and saves them hidden", async () => {
		const { session, sheets } = await open()

		await run(session, { type: "view.show", sheet: sheets[0] ?? 0, headings: false })

		const added = changeOf(await session.command({ type: "sheet.add", name: "New" }))
		const fresh = added.sheets?.find(sheet => sheet.name === "New")?.id

		if (fresh === undefined) throw new Error("no sheet added")

		expect((await session.layout(fresh)).headings).toBe(false)

		const result = await session.save()

		if (!result.ok) throw new Error(result.message)

		const settings = strFromU8(unzipSync(result.bytes)["settings.xml"] ?? new Uint8Array(0))

		expect(settings).toContain('<config:config-item config:name="HasColumnRowHeaders" config:type="boolean">false</config:config-item>')
		session.close()
	})
})

describe("headings converted to OpenDocument", () => {
	it("gives every sheet the active sheet's headings, as an OpenDocument spreadsheet holds one setting, and notes a sheet that differed", async () => {
		const bytes = buildFixture({
			sheets: [
				{ name: "One", body: '<sheetViews><sheetView showRowColHeaders="0" workbookViewId="0"/></sheetViews><sheetData/>' },
				{ name: "Two", body: '<sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetData/>' },
				{ name: "Three", body: '<sheetViews><sheetView showRowColHeaders="0" workbookViewId="0"/></sheetViews><sheetData/>' }
			]
		})
		const result = await convertSheet(bytes, "xlsx", "ods")

		if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

		expect(result.lossy.find(feature => feature.kind === "other")?.sheets).toEqual(["Two"])

		const opened = await openOds(bytesSource(result.bytes))

		if (!opened.ok) throw new Error(opened.message)

		expect(opened.workbook.sheets.map(entry => entry.model?.view.headings)).toEqual([false, false, false])
	})
})
