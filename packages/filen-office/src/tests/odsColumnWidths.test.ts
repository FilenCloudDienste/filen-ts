import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { SHEET_MAX_ROWS, type SheetCommand, type SheetSessionApi } from "../core/sheet/protocol"
import { axisEntryAt } from "../core/sheet/axisRuns"
import { odsProof } from "../core/ods/write/save"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, table } from "./odsFixtures"
import { IMMEDIATE, buildFixture, changeOf, firstTile, savedBytes, tileEntry } from "./sheetSessionFixtures"
import type { Fixture } from "./xlsxWriteFixtures"

// Column widths of an OpenDocument sheet, whose columns hold lengths and whose default is the file's own, through the
// edits that resize, format, hide, group and insert columns: as laid out, and as saved and read again.

const LAST_ROW = SHEET_MAX_ROWS - 1

const column = (name: string, width: string): string =>
	`<style:style style:name="${name}" style:family="table-column"><style:table-column-properties style:column-width="${width}"/></style:style>`

// LibreOffice's default column (85 px), one of 5 cm (189 px) and one of 8 cm (302 px).
const AUTOMATIC =
	column("co1", "2.258cm") +
	column("co2", "5cm") +
	column("co3", "8cm") +
	'<style:style style:name="ce1" style:family="table-cell"><style:table-cell-properties fo:background-color="#ffff00"/></style:style>'

const col = (style: string, repeat = 1, attributes = ""): string =>
	`<table:table-column table:style-name="${style}" table:number-columns-repeated="${repeat}"${attributes}/>`

const ROW = '<table:table-row><table:table-cell office:value-type="string"><text:p>a</text:p></table:table-cell></table:table-row>'

interface Opened {
	readonly session: SheetSessionApi
	readonly sheet: number
}

async function openBytes(bytes: Uint8Array, kind: "ods" | "xlsx" = "ods"): Promise<Opened> {
	const result = await inThreadSheetHost().open(bytes, { kind, slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	return { session: result.session, sheet: result.info.activeSheet }
}

const open = (columns: string): Promise<Opened> => openBytes(odsBytes({ automatic: AUTOMATIC, body: table("S", ROW, columns) }))

async function widths({ session, sheet }: Opened, count: number): Promise<number[]> {
	const { cols } = await session.layout(sheet)

	return Array.from({ length: count }, (_, index) => {
		const entry = axisEntryAt(cols, index)

		return entry < 0 ? cols.defaultSize : (cols.sizes[entry] ?? 0)
	})
}

// The first columns' widths as shown, the same once saved and opened again.
async function expectWidths(opened: Opened, expected: readonly number[], kind: "ods" | "xlsx" = "ods"): Promise<void> {
	expect(await widths(opened, expected.length)).toEqual(expected)

	const again = await openBytes(await savedBytes(opened.session), kind)

	expect(await widths(again, expected.length)).toEqual(expected)
	again.session.close()
}

const run = async ({ session }: Opened, command: SheetCommand): Promise<void> => void changeOf(await session.command(command))

const columns = (first: number, last = first) => ({ startRow: 0, startCol: first, endRow: LAST_ROW, endCol: last })

const bold = (opened: Opened, first: number, last = first): Promise<void> =>
	run(opened, { type: "format.apply", sheet: opened.sheet, ranges: [columns(first, last)], patch: { bold: true } })

const resize = (opened: Opened, index: number, px: number): Promise<void> =>
	run(opened, {
		type: "axis.resize",
		sheet: opened.sheet,
		axis: "cols",
		indices: Uint32Array.of(index),
		sizes: Float32Array.of(px)
	})

async function pasteWidths({ session, sheet }: Opened, from: number, to: number): Promise<void> {
	const copy = await session.query("copy", { sheet, range: { startRow: 0, startCol: from, endRow: 0, endCol: from }, cut: false })

	if (!("clip" in copy)) throw new Error("copy refused")

	changeOf(
		await session.command({
			type: "clipboard.paste",
			sheet,
			at: { row: 0, col: to },
			text: copy.text,
			clip: copy.clip,
			special: { paste: "columnWidths", operation: "none", skipBlanks: false, transpose: false }
		})
	)
}

// Every save proved by the whole file too where the columns it wrote proved it.
beforeAll(() => {
	odsProof.whole = true
})
afterAll(() => {
	odsProof.whole = false
})

describe("OpenDocument column widths", () => {
	it("keeps the widths of columns formatted together", async () => {
		const opened = await open(col("co2") + col("co3") + col("co1", 1022))

		await bold(opened, 0, 2)
		await expectWidths(opened, [189, 302, 85, 85])
		await run(opened, { type: "format.clear", sheet: opened.sheet, ranges: [columns(0, 2)] })
		await expectWidths(opened, [189, 302, 85, 85])
		opened.session.close()
	})

	it("keeps a default column's width when it is formatted, and resizes it after", async () => {
		const opened = await open(col("co1", 1024))

		await bold(opened, 2)
		await expectWidths(opened, [85, 85, 85, 85])
		await resize(opened, 2, 120)
		await expectWidths(opened, [85, 85, 120, 85])
		await resize(opened, 2, Number.NaN)
		await expectWidths(opened, [85, 85, 85, 85])
		opened.session.close()
	})

	it("keeps a default column's width when it is hidden and shown", async () => {
		const opened = await open(col("co1", 1024))
		const hide = (hidden: boolean): Promise<void> =>
			run(opened, { type: "axis.hide", sheet: opened.sheet, axis: "cols", spans: [{ start: 3, end: 4 }], hidden })

		await hide(true)
		expect(await widths(opened, 6)).toEqual([85, 85, 85, 85, 85, 85])
		await hide(false)
		await expectWidths(opened, [85, 85, 85, 85, 85, 85])
		opened.session.close()
	})

	it("keeps a default column's width when it is grouped and ungrouped", async () => {
		const opened = await open(col("co1", 1024))
		const outline = (op: "group" | "ungroup"): Promise<void> =>
			run(opened, { type: "axis.outline", sheet: opened.sheet, axis: "cols", edit: { op, spans: [{ start: 3, end: 4 }] } })

		await outline("group")
		await expectWidths(opened, [85, 85, 85, 85, 85, 85])
		await outline("ungroup")
		await expectWidths(opened, [85, 85, 85, 85, 85, 85])
		opened.session.close()
	})

	it("inserts a column of the default width beside a formatted one", async () => {
		const opened = await open(col("co2", 1, ' table:default-cell-style-name="ce1"') + col("co1", 1023))

		await run(opened, { type: "axis.insert", sheet: opened.sheet, axis: "cols", at: 1, count: 1 })
		await expectWidths(opened, [189, 85, 85])
		opened.session.close()
	})

	it("tells formulas the default column's width", async () => {
		const opened = await open(col("co1", 1024))

		await run(opened, {
			type: "cells.set",
			sheet: opened.sheet,
			cells: { rows: Uint32Array.of(1), cols: Uint16Array.of(0), inputs: ['=CELL("width",C1)'] }
		})
		// 85 px / 7 px a digit.
		expect(tileEntry(await firstTile(opened.session, opened.sheet), 1, 0)?.text).toBe("12")
		opened.session.close()
	})

	it("resizes a column with a width of its own, and takes it back", async () => {
		const opened = await open(col("co2") + col("co1", 1023))

		await resize(opened, 0, 150)
		await expectWidths(opened, [150, 85])
		await opened.session.undo()
		await expectWidths(opened, [189, 85])
		await opened.session.redo()
		await expectWidths(opened, [150, 85])
		await resize(opened, 0, Number.NaN)
		await expectWidths(opened, [85, 85])
		opened.session.close()
	})

	it("sets a column with a width of its own back to the default", async () => {
		const opened = await open(col("co2") + col("co1", 1023))

		await resize(opened, 0, Number.NaN)
		await expectWidths(opened, [85, 85])
		opened.session.close()
	})

	it("resizes one of columns declared together, the others keeping their width", async () => {
		const opened = await open(col("co1") + col("co2", 3) + col("co1", 1020))

		await resize(opened, 2, 60)
		await expectWidths(opened, [85, 189, 60, 189, 85])
		await resize(opened, 2, Number.NaN)
		await expectWidths(opened, [85, 189, 85, 189, 85])
		opened.session.close()
	})

	it("pastes a column's width, its own or the default", async () => {
		const opened = await open(col("co2") + col("co1", 1, ' table:default-cell-style-name="ce1"') + col("co1", 1022))

		await pasteWidths(opened, 0, 4)
		await expectWidths(opened, [189, 85, 85, 85, 189])
		await pasteWidths(opened, 1, 0)
		await expectWidths(opened, [85, 85, 85, 85, 189])
		opened.session.close()
	})
})

describe("xlsx widths without customWidth", () => {
	const fixture = (cols: string): Fixture => ({
		sheets: [{ name: "S", body: `<cols>${cols}</cols><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>` }]
	})

	it("resets and pastes them", async () => {
		const opened = await openBytes(buildFixture(fixture('<col min="2" max="2" width="25"/>')), "xlsx")

		await pasteWidths(opened, 1, 3)
		await expectWidths(opened, [64, 175, 64, 175], "xlsx")
		await resize(opened, 1, Number.NaN)
		await expectWidths(opened, [64, 64, 64, 175], "xlsx")
		opened.session.close()
	})

	it("changes nothing where that width is the default's", async () => {
		const opened = await openBytes(buildFixture(fixture('<col min="2" max="2" width="9.140625" style="0"/>')), "xlsx")

		await resize(opened, 1, Number.NaN)
		await pasteWidths(opened, 1, 3)
		expect(changeOf(await opened.session.undo()).state.canRedo).toBe(false)
		opened.session.close()
	})
})
