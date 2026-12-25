import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { openXlsxSession } from "../core/sheet/commands"
import type { SheetSession } from "../core/sheet/session"
import { openTextSession } from "../core/sheet/text"
import type { XlsxDocument } from "../core/xlsx/edit/document"
import { freezePanes } from "../core/xlsx/edit/freeze"
import { encodeUtf8 } from "../core/xml/index"
import { parts } from "./xlsxWriteFixtures"
import { IMMEDIATE, buildFixture, cells, openFixture, savedBytes, changeOf } from "./sheetSessionFixtures"

// Frozen panes: written into the sheet's first view (§18.3.1.66), shown in the layout; a text file keeps them in
// the session alone.

describe("sheet session: frozen panes", () => {
	it("freezes rows and columns into the first view, unfreezes, and undoes to the source", async () => {
		const { session, info, bytes } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetViews><sheetView tabSelected="1" workbookViewId="0"><selection activeCell="C4" sqref="C4"/></sheetView></sheetViews><sheetData/>'
				}
			]
		})
		const sheet = info.sheets[0]!.id
		const frozen = changeOf(await session.command({ type: "view.freeze", sheet, rows: 3, cols: 2 }))

		expect(frozen.layouts[0]?.layout.pane).toEqual({ rows: 3, cols: 2, firstRow: 0, firstCol: 0, topRow: 3, leftCol: 2 })
		expect(frozen.state.dirty).toBe(true)

		const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(saved).toContain('<pane xSplit="2" ySplit="3" topLeftCell="C4" activePane="bottomRight" state="frozen"/>')
		expect(saved).toContain('<selection pane="bottomRight" activeCell="C4" sqref="C4"/>')

		const top = changeOf(await session.command({ type: "view.freeze", sheet, rows: 1, cols: 0 }))

		expect(top.layouts[0]?.layout.pane).toEqual({ rows: 1, cols: 0, firstRow: 0, firstCol: 0, topRow: 1, leftCol: 0 })
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain(
			'<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
		)

		const none = changeOf(await session.command({ type: "view.freeze", sheet, rows: 0, cols: 0 }))

		expect(none.layouts[0]?.layout.pane).toBeNull()
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).not.toContain("<pane")

		for (let k = 0; k < 3; k++) changeOf(await session.undo())

		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		session.close()
	})

	it("freezes after rows were inserted, keeping the views as the insert left them", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetViews><sheetView workbookViewId="0"><selection activeCell="A5" sqref="A5"/></sheetView><sheetView workbookViewId="1"><selection activeCell="B9" sqref="B9"/></sheetView></sheetViews><sheetData/>'
				}
			]
		})
		const sheet = info.sheets[0]!.id

		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 2 }))
		changeOf(await session.command({ type: "view.freeze", sheet, rows: 1, cols: 0 }))

		const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		// The second view (workbook view 1) moved with the insert; the first is frozen.
		expect(saved).toContain('activeCell="B11" sqref="B11"')
		expect(saved).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>')
		session.close()
	})

	it("starts a frozen view at the first row and column it freezes, as the panes it writes count from there", async () => {
		// ySplit and xSplit count the rows and columns of the top-left pane, which starts at the view's topLeftCell
		// (ECMA-376 Part 1 §18.3.1.66, §18.3.1.87); the frozen rows and columns here start at A1.
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetViews><sheetView workbookViewId="0" topLeftCell="C40"><selection activeCell="D45" sqref="D45"/></sheetView></sheetViews><sheetData/>'
				}
			]
		})
		const sheet = info.sheets[0]!.id
		const view = async (): Promise<string> =>
			/<sheetView\b[^>]*>/.exec(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? "")?.[0] ?? ""

		changeOf(await session.command({ type: "view.freeze", sheet, rows: 1, cols: 0 }))
		// Columns are not frozen: the view keeps its horizontal scroll.
		expect(await view()).toBe('<sheetView workbookViewId="0" topLeftCell="C1">')

		changeOf(await session.command({ type: "view.freeze", sheet, rows: 2, cols: 1 }))
		expect(await view()).toBe('<sheetView workbookViewId="0">')

		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(await view()).toBe('<sheetView workbookViewId="0" topLeftCell="C40">')
		session.close()
	})

	// Excel freezes the rows (columns) shown when the view is scrolled: the view's topLeftCell is the first frozen one,
	// ySplit (xSplit) counts from it (MS-OI29500 §2.1.640 d), and the pane's topLeftCell is where the scrolling
	// pane starts ([MS-XLS] Pane rwTop, colLeft).
	for (const [name, view, pane] of [
		[
			"frozen rows of a scrolled view",
			'<sheetView workbookViewId="0" topLeftCell="A4"><pane ySplit="2" topLeftCell="A6" activePane="bottomLeft" state="frozen"/></sheetView>',
			{ rows: 2, cols: 0, firstRow: 3, firstCol: 0, topRow: 5, leftCol: 0 }
		],
		[
			"frozen columns of a view scrolled down",
			'<sheetView workbookViewId="0" topLeftCell="A16"><pane xSplit="2" topLeftCell="C1" activePane="topRight" state="frozen"/></sheetView>',
			{ rows: 0, cols: 2, firstRow: 0, firstCol: 0, topRow: 15, leftCol: 2 }
		],
		[
			"frozen rows and columns, the scrolling pane scrolled on",
			'<sheetView workbookViewId="0" topLeftCell="A12"><pane xSplit="2" ySplit="3" topLeftCell="C33" activePane="bottomRight" state="frozen"/></sheetView>',
			{ rows: 3, cols: 2, firstRow: 11, firstCol: 0, topRow: 32, leftCol: 2 }
		],
		[
			"frozen rows of a view scrolled right",
			'<sheetView workbookViewId="0" topLeftCell="B1"><pane ySplit="5" topLeftCell="A365" activePane="bottomLeft" state="frozen"/></sheetView>',
			{ rows: 5, cols: 0, firstRow: 0, firstCol: 0, topRow: 364, leftCol: 1 }
		]
	] as const) {
		it(`shows ${name} as Excel does, and saves it as it was`, async () => {
			const { session, info, bytes } = await openFixture({
				sheets: [
					{ name: "One", body: `<sheetViews>${view}</sheetViews><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>` }
				]
			})
			const sheet = info.sheets[0]!.id

			expect((await session.layout(sheet)).pane).toEqual(pane)

			// An edit elsewhere keeps the view as written.
			changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 5, "x"]]) }))
			expect(/<sheetViews>[\s\S]*<\/sheetViews>/.exec(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? "")?.[0]).toBe(
				/<sheetViews>[\s\S]*<\/sheetViews>/.exec(parts(bytes)["xl/worksheets/sheet1.xml"] ?? "")?.[0]
			)
			session.close()
		})
	}

	it("moves a frozen block that starts past the first row with rows inserted above and in it", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetViews><sheetView workbookViewId="0" topLeftCell="A4"><pane ySplit="2" topLeftCell="A6" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>'
				}
			]
		})
		const sheet = info.sheets[0]!.id
		const pane = async (): Promise<unknown> => (await session.layout(sheet)).pane

		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 2 }))
		expect(await pane()).toEqual({ rows: 2, cols: 0, firstRow: 5, firstCol: 0, topRow: 7, leftCol: 0 })
		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 6, count: 1 }))
		expect(await pane()).toEqual({ rows: 3, cols: 0, firstRow: 5, firstCol: 0, topRow: 8, leftCol: 0 })
		changeOf(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 4, count: 2 }))
		expect(await pane()).toEqual({ rows: 2, cols: 0, firstRow: 4, firstCol: 0, topRow: 6, leftCol: 0 })

		const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(saved).toContain('<sheetView workbookViewId="0" topLeftCell="A5"><pane ySplit="2" topLeftCell="A7"')
		session.close()
	})

	it("drops the selections of panes a smaller split no longer has", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/>' +
						'<selection pane="topRight" activeCell="B1" sqref="B1"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/><selection pane="bottomRight" activeCell="C3" sqref="C3"/></sheetView></sheetViews><sheetData/>'
				}
			]
		})

		changeOf(await session.command({ type: "view.freeze", sheet: info.sheets[0]!.id, rows: 1, cols: 0 }))

		const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(saved).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>')
		expect(saved).not.toContain('pane="topRight"')
		expect(saved).not.toContain('pane="bottomRight"')
		expect([...saved.matchAll(/<selection\b/g)].length).toBe(1)
		session.close()
	})

	it("unfreezes as the last frozen row is deleted, keeping the active cell, and freezes again on undo", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetViews><sheetView workbookViewId="0"><selection activeCell="A5" sqref="A5"/></sheetView></sheetViews><sheetData/>'
				}
			]
		})
		const sheet = info.sheets[0]!.id
		const text = async (): Promise<string> => parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		changeOf(await session.command({ type: "view.freeze", sheet, rows: 1, cols: 0 }))

		const frozen = await text()

		changeOf(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 0, count: 1 }))

		expect((await session.layout(sheet)).pane).toBeNull()
		expect(await text()).toContain('<sheetView workbookViewId="0"><selection activeCell="A4" sqref="A4"/></sheetView>')

		changeOf(await session.undo())
		expect(await text()).toBe(frozen)
		session.close()
	})

	it("moves with inserted and deleted rows on a sheet whose source has no views, and on one added", async () => {
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: "<sheetData/>" }] })
		const one = info.sheets[0]!.id
		const added = changeOf(await session.command({ type: "sheet.add" })).sheets!.find(({ id }) => id !== one)!.id

		for (const [sheet, part] of [
			[one, "xl/worksheets/sheet1.xml"],
			[added, "xl/worksheets/sheet2.xml"]
		] as const) {
			const text = async (): Promise<string> => parts(await savedBytes(session))[part] ?? ""

			changeOf(await session.command({ type: "view.freeze", sheet, rows: 1, cols: 0 }))

			const frozen = await text()

			changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 }))
			expect(await text()).toContain('<pane ySplit="2" topLeftCell="A3"')
			expect((await session.layout(sheet)).pane?.rows).toBe(2)

			changeOf(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 0, count: 2 }))
			expect(await text()).not.toContain("<pane")
			expect((await session.layout(sheet)).pane).toBeNull()

			changeOf(await session.undo())
			changeOf(await session.undo())
			expect(await text()).toBe(frozen)
			expect((await session.layout(sheet)).pane?.rows).toBe(1)
		}

		session.close()
	})

	it("freezes from the first row and column a scrolled view shows, as Excel and Calc do", async () => {
		// Scrolled to C300, frozen at D305: rows 300-304 and column C stay in view, not rows 1-304 (which would fill
		// the window and leave nothing to scroll).
		const opened = await openXlsxSession(
			bytesSource(
				buildFixture({
					sheets: [
						{
							name: "One",
							body: '<sheetViews><sheetView tabSelected="1" workbookViewId="0" topLeftCell="C300"><selection activeCell="D305" sqref="D305"/></sheetView></sheetViews><sheetData/>'
						}
					]
				})
			),
			{ kind: "xlsx", slicing: IMMEDIATE },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const session = opened.session as SheetSession<XlsxDocument>
		const sheet = opened.info.sheets[0]!.id

		await session.document.ready(sheet)

		const laidOut: number[] = []
		const step = freezePanes(
			session.document,
			sheet,
			{ rows: 5, cols: 1, firstRow: 299, firstCol: 2 },
			{ layout: id => laidOut.push(id) }
		)

		expect(step !== null && "undo" in step).toBe(true)
		expect(laidOut).toEqual([sheet])
		expect(session.document.model(sheet)?.view).toMatchObject({
			frozen: { rows: 5, cols: 1, topLeftRow: 304, topLeftCol: 3 },
			topRow: 299,
			leftCol: 2
		})
		expect((await session.layout(sheet)).pane).toEqual({ rows: 5, cols: 1, firstRow: 299, firstCol: 2, topRow: 304, leftCol: 3 })

		// Past the sheet's last row once counted from the first frozen one.
		expect(freezePanes(session.document, sheet, { rows: 2, cols: 0, firstRow: 1_048_575 }, { layout: () => undefined })).toEqual({
			refused: { reason: "tooLarge" }
		})
		// A scrolling pane that starts inside the frozen rows.
		expect(freezePanes(session.document, sheet, { rows: 5, cols: 0, firstRow: 299, topRow: 300 }, { layout: () => undefined })).toEqual(
			{
				refused: { reason: "tooLarge" }
			}
		)

		// Unfreezing keeps the view where it starts.
		freezePanes(session.document, sheet, { rows: 0, cols: 0 }, { layout: () => undefined })
		expect(session.document.model(sheet)?.view).toMatchObject({ frozen: null, topRow: 299, leftCol: 2 })
		session.close()
	})

	it("writes a frozen block that starts past the first row and column as Excel does", async () => {
		const opened = await openXlsxSession(
			bytesSource(
				buildFixture({
					sheets: [
						{
							name: "One",
							body: '<sheetViews><sheetView tabSelected="1" workbookViewId="0" topLeftCell="C300"><selection activeCell="D305" sqref="D305"/></sheetView></sheetViews><sheetData/>'
						}
					]
				})
			),
			{ kind: "xlsx", slicing: IMMEDIATE },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const session = opened.session as SheetSession<XlsxDocument>
		const sheet = opened.info.sheets[0]!.id

		await session.document.ready(sheet)
		freezePanes(session.document, sheet, { rows: 5, cols: 1, firstRow: 299, firstCol: 2 }, { layout: () => undefined })
		// An edit, so the save writes the sheet.
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "1"]]) }))

		const saved = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(saved).toContain('topLeftCell="C300"')
		expect(saved).toContain('<pane xSplit="1" ySplit="5" topLeftCell="D305" activePane="bottomRight" state="frozen"/>')
		session.close()
	})

	it("refuses a split past the sheet", async () => {
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: "<sheetData/>" }] })
		const result = await session.command({ type: "view.freeze", sheet: info.sheets[0]!.id, rows: 1_048_576, cols: 0 })

		expect(result.ok ? null : result.refusal.reason).toBe("tooLarge")
		session.close()
	})

	it("keeps a text file's panes in the session: the file stays as it was", async () => {
		const bytes = encodeUtf8("a,b\n1,2\n")
		const opened = await openTextSession(bytes.slice(), { kind: "csv", slicing: IMMEDIATE }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const change = changeOf(await opened.session.command({ type: "view.freeze", sheet: 0, rows: 1, cols: 0 }))

		expect(change.layouts[0]?.layout.pane).toEqual({ rows: 1, cols: 0, firstRow: 0, firstCol: 0, topRow: 1, leftCol: 0 })
		expect(change.state.dirty).toBe(false)
		expect((await opened.session.layout(0)).pane).toEqual({ rows: 1, cols: 0, firstRow: 0, firstCol: 0, topRow: 1, leftCol: 0 })
		opened.session.close()
	})

	it("freezes a text file from the first row and column a scrolled view shows", async () => {
		const opened = await openTextSession(encodeUtf8("a,b\n1,2\n"), { kind: "csv", slicing: IMMEDIATE }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const { session } = opened
		const change = changeOf(await session.command({ type: "view.freeze", sheet: 0, rows: 5, cols: 1, firstRow: 299, firstCol: 2 }))

		expect(change.layouts[0]?.layout.pane).toEqual({ rows: 5, cols: 1, firstRow: 299, firstCol: 2, topRow: 304, leftCol: 3 })

		// An axis with nothing frozen starts at the sheet's first.
		changeOf(await session.command({ type: "view.freeze", sheet: 0, rows: 2, cols: 0, firstRow: 10, firstCol: 7 }))
		expect((await session.layout(0)).pane).toEqual({ rows: 2, cols: 0, firstRow: 10, firstCol: 0, topRow: 12, leftCol: 0 })

		const refused = async (command: { rows: number; cols: number; firstRow?: number; firstCol?: number; topRow?: number }) => {
			const result = await session.command({ type: "view.freeze", sheet: 0, ...command })

			return result.ok ? null : result.refusal.reason
		}

		expect(await refused({ rows: 1, cols: 0, firstRow: -1 })).toBe("tooLarge")
		expect(await refused({ rows: 1, cols: 0, firstRow: 1.5 })).toBe("tooLarge")
		// A scrolling pane that starts inside the frozen rows.
		expect(await refused({ rows: 5, cols: 0, firstRow: 299, topRow: 300 })).toBe("tooLarge")
		session.close()
	})

	it("takes the first frozen row and column from the command in a workbook", async () => {
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: "<sheetData/>" }] })
		const sheet = info.sheets[0]!.id
		const change = changeOf(await session.command({ type: "view.freeze", sheet, rows: 5, cols: 0, firstRow: 299, firstCol: 4 }))

		expect(change.layouts[0]?.layout.pane).toEqual({ rows: 5, cols: 0, firstRow: 299, firstCol: 0, topRow: 304, leftCol: 0 })
		session.close()
	})
})
