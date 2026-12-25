import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { convertSheet } from "../core/ods/convert/index"
import { openOds } from "../core/ods/open"
import { openTextSession } from "../core/sheet/text"
import { encodeUtf8 } from "../core/xml/index"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsDocument, table } from "./odsFixtures"
import { IMMEDIATE, changeOf, openFixture, savedBytes } from "./sheetSessionFixtures"
import { parts } from "./xlsxWriteFixtures"

// A split window (View > Split): panes that scroll on their own, written as the first view's pane in state "split"
// (ECMA-376 Part 1 §18.3.1.66, positions in twips), as split mode 1 in an OpenDocument spreadsheet's settings.xml
// (positions in pixels), and kept in the session for a text file.

const SHEET = "xl/worksheets/sheet1.xml"

describe("view.split on a workbook", () => {
	it("splits the window, writes the pane in twips, removes it, and undoes to the source", async () => {
		const { session, info, bytes } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetViews><sheetView tabSelected="1" workbookViewId="0"><selection activeCell="F20" sqref="F20"/></sheetView></sheetViews><sheetData/>'
				}
			]
		})
		const sheet = info.sheets[0]!.id
		const split = changeOf(
			await session.command({ type: "view.split", sheet, x: 200, y: 100, firstRow: 2, firstCol: 0, topRow: 19, leftCol: 5 })
		)

		expect(split.layouts[0]?.layout.split).toEqual({ x: 200, y: 100, firstRow: 2, firstCol: 0, topRow: 19, leftCol: 5 })
		expect(split.layouts[0]?.layout.pane).toBeNull()
		expect(split.state.dirty).toBe(true)

		const saved = parts(await savedBytes(session))[SHEET] ?? ""

		expect(saved).toContain('topLeftCell="A3"')
		expect(saved).toContain('<pane xSplit="3000" ySplit="1500" topLeftCell="F20" activePane="bottomRight" state="split"/>')
		expect(saved).toContain('<selection pane="bottomRight" activeCell="F20" sqref="F20"/>')

		// The same split again is no edit.
		const same = await session.command({ type: "view.split", sheet, x: 200, y: 100, firstRow: 2, firstCol: 0, topRow: 19, leftCol: 5 })

		expect(same.ok ? same.change.layouts : null).toEqual([])

		const removed = changeOf(await session.command({ type: "view.split", sheet, x: 0, y: 0 }))

		expect(removed.layouts[0]?.layout.split).toBeNull()
		expect(parts(await savedBytes(session))[SHEET]).not.toContain("<pane")

		changeOf(await session.undo())
		changeOf(await session.undo())

		expect(parts(await savedBytes(session))[SHEET]).toBe(parts(bytes)[SHEET])
		session.close()
	})

	it("reads a file's split, keeps it byte for byte, and lets frozen panes replace it", async () => {
		const body =
			'<sheetViews><sheetView workbookViewId="0"><pane xSplit="2475" ySplit="1440" topLeftCell="D12" activePane="bottomRight"/>' +
			'<selection pane="topRight" activeCell="C1" sqref="C1"/><selection pane="bottomRight" activeCell="D12" sqref="D12"/></sheetView></sheetViews><sheetData/>'
		const { session, info, bytes } = await openFixture({ sheets: [{ name: "One", body }] })
		const sheet = info.sheets[0]!.id
		const layout = await session.layout(sheet)

		expect(layout.split).toEqual({ x: 165, y: 96, firstRow: 0, firstCol: 0, topRow: 11, leftCol: 3 })
		expect(parts(await savedBytes(session))[SHEET]).toBe(parts(bytes)[SHEET])

		const frozen = changeOf(await session.command({ type: "view.freeze", sheet, rows: 2, cols: 0 }))

		expect(frozen.layouts[0]?.layout.split).toBeNull()
		expect(frozen.layouts[0]?.layout.pane).toEqual({ rows: 2, cols: 0, firstRow: 0, firstCol: 0, topRow: 2, leftCol: 0 })

		const saved = parts(await savedBytes(session))[SHEET] ?? ""

		expect(saved).toContain('<pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/>')
		// The selections of panes the frozen rows do not have go with them.
		expect(saved).not.toContain('pane="topRight"')
		session.close()
	})

	it("replaces frozen panes with a split and moves the split's lower pane with rows inserted above it", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews><sheetData/>'
				}
			]
		})
		const sheet = info.sheets[0]!.id
		const split = changeOf(await session.command({ type: "view.split", sheet, x: 0, y: 60, topRow: 10 }))

		expect(split.layouts[0]?.layout.pane).toBeNull()
		expect(split.layouts[0]?.layout.split).toEqual({ x: 0, y: 60, firstRow: 0, firstCol: 0, topRow: 10, leftCol: 0 })
		expect(parts(await savedBytes(session))[SHEET]).toContain(
			'<pane ySplit="900" topLeftCell="A11" activePane="bottomLeft" state="split"/>'
		)

		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 2 }))

		expect((await session.layout(sheet)).split?.topRow).toBe(12)
		session.close()
	})

	it("saves a split placed at a zoom whose cells are no whole pixels at 100 %", async () => {
		// Column B and row 4 of default cells as drawn: 58 and 54 pixels at 90 %, 70 and 66 at 110 %.
		for (const [x, y, twips] of [
			[58 / 0.9, 54 / 0.9, 'xSplit="967" ySplit="900"'],
			[70 / 1.1, 66 / 1.1, 'xSplit="955" ySplit="900"']
		] as const) {
			const { session, info, bytes } = await openFixture({
				sheets: [{ name: "One", body: '<sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetData/>' }]
			})
			const command = { type: "view.split", sheet: info.sheets[0]!.id, x, y, topRow: 3, leftCol: 1 } as const

			changeOf(await session.command(command))
			expect(parts(await savedBytes(session))[SHEET]).toContain(`<pane ${twips} topLeftCell="B4"`)

			const same = await session.command(command)

			expect(same.ok ? same.change.layouts : null).toEqual([])

			changeOf(await session.undo())
			expect(parts(await savedBytes(session))[SHEET]).toBe(parts(bytes)[SHEET])

			// Less than half a twip is no split.
			const none = await session.command({ ...command, x: 0.01, y: 0.01 })

			expect(none.ok ? none.change.layouts : null).toEqual([])
			session.close()
		}
	})

	it("converts to OpenDocument with a split between two pixels", async () => {
		for (const [pane, split] of [
			['xSplit="967" ySplit="900" topLeftCell="B4"', { x: 64, y: 60, topLeftRow: 3, topLeftCol: 1 }],
			['xSplit="967" ySplit="7" topLeftCell="B4"', { x: 64, y: 0, topLeftCol: 1 }],
			['ySplit="7" topLeftCell="A4"', undefined]
		] as const) {
			const { session, bytes } = await openFixture({
				sheets: [
					{
						name: "One",
						body: `<sheetViews><sheetView workbookViewId="0"><pane ${pane}/></sheetView></sheetViews><sheetData/>`
					}
				]
			})

			session.close()

			const result = await convertSheet(bytes, "xlsx", "ods")

			if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

			const back = await openOds(bytesSource(result.bytes))

			if (!back.ok) throw new Error(back.message)

			const read = back.workbook.sheets[0]?.model?.view.split

			if (split === undefined) expect(read).toBeUndefined()
			else expect(read).toMatchObject(split)
		}
	})

	it("refuses a split past the sheet or of no number", async () => {
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: "<sheetData/>" }] })
		const sheet = info.sheets[0]!.id
		const reason = async (command: { x: number; y: number; topRow?: number }): Promise<string | null> => {
			const result = await session.command({ type: "view.split", sheet, ...command })

			return result.ok ? null : result.refusal.reason
		}

		expect(await reason({ x: -1, y: 0 })).toBe("tooLarge")
		expect(await reason({ x: Number.NaN, y: 10 })).toBe("tooLarge")
		expect(await reason({ x: 0, y: 10, topRow: 1_048_576 })).toBe("tooLarge")
		session.close()
	})
})

describe("view.split on an OpenDocument spreadsheet", () => {
	it("writes split mode 1 into settings.xml and reads it back", async () => {
		const host = inThreadSheetHost()
		const row =
			'<table:table-column/><table:table-row><table:table-cell office:value-type="string"><text:p>a</text:p></table:table-cell></table:table-row>'
		const opened = await host.open(
			odsBytes({ body: table("S", "", row) }),
			{ kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind === "failed" ? opened.message : opened.kind)

		await opened.session.intent()

		const sheet = opened.info.sheets[0]!.id
		const result = await opened.session.command({ type: "view.split", sheet, x: 120, y: 0, leftCol: 4 })

		expect(result.ok).toBe(true)

		const saved = await opened.session.save()

		if (!saved.ok) throw new Error(saved.message)

		const settings = strFromU8(unzipSync(saved.bytes)["settings.xml"] ?? new Uint8Array(0))

		expect(settings).toContain('<config:config-item config:name="HorizontalSplitMode" config:type="short">1</config:config-item>')
		expect(settings).toContain('<config:config-item config:name="HorizontalSplitPosition" config:type="int">120</config:config-item>')
		expect(settings).toContain('<config:config-item config:name="PositionRight" config:type="int">4</config:config-item>')

		const back = await openOds(bytesSource(saved.bytes))

		if (!back.ok) throw new Error(back.message)

		const document = odsDocument(back)

		await document.readyAllSheets()

		expect(document.model(0)?.view.split).toEqual({ x: 120, y: 0, topLeftRow: 0, topLeftCol: 4 })
		opened.session.close()
	})

	it("saves a split placed at a zoom whose cells are no whole pixels at 100 %", async () => {
		const opened = await inThreadSheetHost().open(
			odsBytes({ body: table("S", "", "<table:table-column/><table:table-row><table:table-cell/></table:table-row>") }),
			{ kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind === "failed" ? opened.message : opened.kind)

		await opened.session.intent()

		const command = { type: "view.split", sheet: opened.info.sheets[0]!.id, x: 70 / 1.1, y: 54 / 0.9, topRow: 3, leftCol: 1 } as const

		changeOf(await opened.session.command(command))

		const same = await opened.session.command(command)

		expect(same.ok ? same.change.layouts : null).toEqual([])

		const saved = await opened.session.save()

		if (!saved.ok) throw new Error(saved.message)

		const back = await openOds(bytesSource(saved.bytes))

		if (!back.ok) throw new Error(back.message)

		expect(back.workbook.sheets[0]?.model?.view.split).toEqual({ x: 64, y: 60, topLeftRow: 3, topLeftCol: 1 })
		opened.session.close()
	})
})

describe("view.split on a text file", () => {
	it("keeps the split in the session, and frozen panes replace it", async () => {
		const opened = await openTextSession(encodeUtf8("a,b\n1,2\n"), { kind: "csv", slicing: IMMEDIATE }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const { session } = opened
		const change = changeOf(await session.command({ type: "view.split", sheet: 0, x: 0, y: 80, topRow: 40 }))

		expect(change.layouts[0]?.layout.split).toEqual({ x: 0, y: 80, firstRow: 0, firstCol: 0, topRow: 40, leftCol: 0 })
		expect(change.state.dirty).toBe(false)

		changeOf(await session.command({ type: "view.freeze", sheet: 0, rows: 1, cols: 0 }))

		const layout = await session.layout(0)

		expect(layout.split).toBeNull()
		expect(layout.pane).not.toBeNull()

		changeOf(await session.command({ type: "view.split", sheet: 0, x: 50, y: 0 }))
		expect((await session.layout(0)).pane).toBeNull()
		session.close()
	})
})
