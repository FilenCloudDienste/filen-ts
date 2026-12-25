import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { openOds } from "../core/ods/open"
import type { SheetCommand, SheetId } from "../core/sheet/protocol"
import type { XlsxSheetView } from "../core/xlsx/model/types"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, table } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"

// The per-sheet views of settings.xml through an edit and a save: where a sheet is scrolled to (LibreOffice shows a
// sheet with no row split in its bottom pane, so its row is PositionBottom), and whose entry is whose once sheets are
// deleted, renamed and added.

const ROW =
	'<table:table-row><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell></table:table-row>'

function entry(name: string, items: Readonly<Record<string, number>>): string {
	return `<config:config-item-map-entry config:name="${name}">${Object.entries(items)
		.map(
			([key, value]) =>
				`<config:config-item config:name="${key}" config:type="${key.endsWith("Mode") ? "short" : "int"}">${String(value)}</config:config-item>`
		)
		.join("")}</config:config-item-map-entry>`
}

function settings(...entries: string[]): string {
	return `<config:config-item-set config:name="ooo:view-settings"><config:config-item-map-indexed config:name="Views"><config:config-item-map-entry><config:config-item-map-named config:name="Tables">${entries.join("")}</config:config-item-map-named></config:config-item-map-entry></config:config-item-map-indexed></config:config-item-set>`
}

function file(names: readonly string[], ...entries: string[]): Uint8Array {
	return odsBytes({ body: names.map(name => table(name, ROW)).join(""), settings: settings(...entries) })
}

async function views(bytes: Uint8Array): Promise<Record<string, XlsxSheetView | undefined>> {
	const opened = await openOds(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	return Object.fromEntries(opened.workbook.sheets.map(sheet => [sheet.name, sheet.model?.view]))
}

async function edited(bytes: Uint8Array, commands: (sheets: readonly SheetId[]) => readonly SheetCommand[]): Promise<Uint8Array> {
	const result = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	const { session, info } = result

	await session.intent()

	for (const command of commands(info.sheets.map(sheet => sheet.id))) {
		const done = await session.command(command)

		if (!done.ok) throw new Error(`${command.type}: ${JSON.stringify(done.refusal)}`)
	}

	const saved = await session.save()

	session.close()

	if (!saved.ok) throw new Error(`${saved.reason}: ${saved.message}`)

	return saved.bytes
}

const settingsText = (bytes: Uint8Array): string => strFromU8(unzipSync(bytes)["settings.xml"] ?? new Uint8Array(0))

// The names of the per-sheet entries, in order.
const entryNames = (bytes: Uint8Array): string[] =>
	[...settingsText(bytes).matchAll(/<config:config-item-map-entry config:name="([^"]*)"/g)].map(match => match[1] ?? "")

const stated = (bytes: Uint8Array, name: string): string | undefined =>
	new RegExp(`config:name="${name}" config:type="int">(\\d+)<`).exec(settingsText(bytes))?.[1]

const FROZEN_COL = { HorizontalSplitMode: 2, VerticalSplitMode: 0, HorizontalSplitPosition: 1, PositionRight: 1 }
const SPLIT_COL = { HorizontalSplitMode: 1, VerticalSplitMode: 0, HorizontalSplitPosition: 120, PositionRight: 4 }

describe("the row an ODS sheet is scrolled to", () => {
	const hideGrid = ([sheet = 0]: readonly SheetId[]): SheetCommand[] => [{ type: "view.show", sheet, gridLines: false }]

	for (const [label, panes] of [
		["no panes", {}],
		["only columns frozen", FROZEN_COL],
		["only columns split", SPLIT_COL]
	] as const) {
		it(`is read from the bottom pane and kept by a view edit, with ${label}`, async () => {
			const source = file(["S"], entry("S", { PositionTop: 0, PositionBottom: 100, ...panes }))
			const view = (await views(source))["S"]

			expect(view?.topRow).toBe(100)
			if (view?.frozen) expect(view.frozen).toEqual({ rows: 0, cols: 1, topLeftRow: 100, topLeftCol: 1 })
			if (view?.split) expect(view.split).toEqual({ x: 120, y: 0, topLeftRow: 100, topLeftCol: 4 })

			const bytes = await edited(source, hideGrid)

			// PositionTop too: released versions read the row there.
			expect([stated(bytes, "PositionTop"), stated(bytes, "PositionBottom")]).toEqual(["100", "100"])
			expect((await views(bytes))["S"]).toMatchObject({ topRow: 100, gridLines: false })
		})

		it(`is read from the top pane where a file states it only there, with ${label}`, async () => {
			const source = file(["S"], entry("S", { PositionTop: 40, PositionBottom: 0, ...panes }))

			expect((await views(source))["S"]?.topRow).toBe(40)
			expect(stated(await edited(source, hideGrid), "PositionBottom")).toBe("40")
		})
	}

	it("shows rows inserted at the scrolling pane's first, frozen or split", async () => {
		const insert =
			(at: number) =>
			([sheet = 0]: readonly SheetId[]): SheetCommand[] => [{ type: "axis.insert", sheet, axis: "rows", at, count: 2 }]
		const frozen = file(["S"], entry("S", { VerticalSplitMode: 2, VerticalSplitPosition: 1, PositionTop: 0, PositionBottom: 1 }))
		const split = file(["S"], entry("S", { VerticalSplitMode: 1, VerticalSplitPosition: 90, PositionTop: 0, PositionBottom: 8 }))

		expect((await views(await edited(frozen, insert(1))))["S"]?.frozen).toMatchObject({ rows: 1, topLeftRow: 1 })
		expect((await views(await edited(frozen, insert(0))))["S"]?.frozen).toMatchObject({ rows: 3, topLeftRow: 3 })
		expect((await views(await edited(split, insert(8))))["S"]?.split).toMatchObject({ y: 90, topLeftRow: 8 })
		expect((await views(await edited(split, insert(7))))["S"]?.split).toMatchObject({ y: 90, topLeftRow: 10 })
	})

	it("stays the top pane's with rows frozen", async () => {
		const source = file(["S"], entry("S", { VerticalSplitMode: 2, VerticalSplitPosition: 12, PositionTop: 10, PositionBottom: 100 }))
		const bytes = await edited(source, hideGrid)

		for (const view of [(await views(source))["S"], (await views(bytes))["S"]]) {
			expect(view?.topRow).toBe(10)
			expect(view?.frozen).toEqual({ rows: 2, cols: 0, topLeftRow: 100, topLeftCol: 0 })
		}
	})

	it("is kept when the first column is frozen", async () => {
		const bytes = await edited(file(["S"], entry("S", { PositionTop: 0, PositionBottom: 100 })), ([sheet = 0]) => [
			{ type: "view.freeze", sheet, rows: 0, cols: 1 }
		])

		expect((await views(bytes))["S"]).toMatchObject({ topRow: 100, frozen: { rows: 0, cols: 1 } })
	})

	it("does not stop a save when the top row is frozen on a sheet scrolled right", async () => {
		const bytes = await edited(file(["S"], entry("S", { PositionLeft: 5 })), ([sheet = 0]) => [
			{ type: "view.freeze", sheet, rows: 1, cols: 0 }
		])

		expect((await views(bytes))["S"]).toMatchObject({ leftCol: 5, frozen: { rows: 1, cols: 0 } })
	})
})

describe("the views of deleted, renamed and added ODS sheets", () => {
	const TWO = [entry("Sheet1", { CursorPositionY: 3 }), entry("Sheet2", { CursorPositionY: 8 })]

	it("gives a sheet renamed to a deleted one's name its own view", async () => {
		const bytes = await edited(file(["Sheet1", "Sheet2"], ...TWO), ([one = 0, two = 0]) => [
			{ type: "sheet.delete", sheet: two },
			{ type: "sheet.rename", sheet: one, name: "Sheet2" }
		])

		expect(entryNames(bytes)).toEqual(["Sheet2"])
		expect((await views(bytes))["Sheet2"]?.activeRow).toBe(3)
	})

	it("does so where an earlier save left the deleted sheet's entry", async () => {
		const deleted = await edited(file(["Sheet1", "Sheet2"], ...TWO), ([, two = 0]) => [{ type: "sheet.delete", sheet: two }])
		const bytes = await edited(deleted, ([one = 0]) => [{ type: "sheet.rename", sheet: one, name: "Sheet2" }])

		expect(entryNames(bytes)).toEqual(["Sheet2"])
		expect((await views(bytes))["Sheet2"]?.activeRow).toBe(3)
	})

	it("keeps of two entries of one name the one that was read", async () => {
		const source = file(["Data"], entry("Data", { CursorPositionY: 3 }), entry("Data", { CursorPositionY: 8 }))
		const bytes = await edited(source, ([sheet = 0]) => [{ type: "sheet.rename", sheet, name: "Other" }])

		expect(entryNames(bytes)).toEqual(["Other"])
		expect((await views(bytes))["Other"]?.activeRow).toBe(8)
	})

	it("writes one entry for a sheet added under a deleted one's name", async () => {
		const bytes = await edited(file(["Sheet1", "Sheet2"], ...TWO), ([, two = 0]) => [
			{ type: "sheet.delete", sheet: two },
			{ type: "sheet.add", name: "Sheet2" }
		])

		expect(entryNames(bytes)).toEqual(["Sheet1", "Sheet2"])
		expect((await views(bytes))["Sheet2"]?.activeRow).toBe(0)
	})

	it("swaps two sheets' names, each keeping its view", async () => {
		const bytes = await edited(file(["Sheet1", "Sheet2"], ...TWO), ([one = 0, two = 0]) => [
			{ type: "sheet.rename", sheet: one, name: "Between" },
			{ type: "sheet.rename", sheet: two, name: "Sheet1" },
			{ type: "sheet.rename", sheet: one, name: "Sheet2" }
		])
		const read = await views(bytes)

		expect([read["Sheet1"]?.activeRow, read["Sheet2"]?.activeRow]).toEqual([8, 3])
		expect(entryNames(bytes).sort()).toEqual(["Sheet1", "Sheet2"])
	})

	it("leaves no empty map where every entry was a deleted sheet's", async () => {
		const bytes = await edited(file(["Sheet1"], entry("Gone", { CursorPositionY: 8 })), ([sheet = 0]) => [
			{ type: "sheet.rename", sheet, name: "Gone" }
		])

		expect(settingsText(bytes)).not.toContain('config:name="Tables"')
		expect((await views(bytes))["Gone"]?.activeRow).toBe(0)
	})
})
