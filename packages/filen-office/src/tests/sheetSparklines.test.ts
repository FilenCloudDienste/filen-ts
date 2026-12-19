import { describe, expect, it } from "vitest"
import { CellFlag, type SheetSessionApi, type SheetTile } from "../core/sheet/protocol"
import { SPARKLINE_COLORS, SparklineColor, SparklineFlag, SparklineKindCode } from "../core/sheet/sparkline/layers"
import type { SheetSparklineGroup } from "../core/sheet/sparkline/xlsx"
import { cells, changeOf, openFixture, refusalOf, savedBytes, SML, tileEntry } from "./sheetSessionFixtures"
import { entries, settle } from "./sheetNotesFixtures"
import type { Fixture } from "./xlsxWriteFixtures"

// Sparklines: read from a worksheet's extLst onto the tiles of their location cells with their points, drawn again when
// the cells they plot change, inserted, cleared and restyled by group, saved and read back.

const X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"
const XM = "http://schemas.microsoft.com/office/excel/2006/main"
const XR2 = "http://schemas.microsoft.com/office/spreadsheetml/2015/revision2"
const URI = "{05C60535-1F16-4fd2-B633-F4F36F0B64E0}"

function row(r: number, values: readonly (number | null)[]): string {
	return `<row r="${String(r)}">${values
		.map((value, c) => (value === null ? "" : `<c r="${String.fromCharCode(65 + c)}${String(r)}"><v>${String(value)}</v></c>`))
		.join("")}</row>`
}

const DATA = `<sheetData>${row(1, [1, 3, 2, 5])}${row(2, [-1, 4, null, 2])}${row(3, [10, 20, 30, 40])}</sheetData>`

function sheetXml(body: string, ext: string): string {
	return (
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${SML}" xmlns:xr2="${XR2}" ` +
		`xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="xr2">${body}${ext}</worksheet>`
	)
}

// Groups as Excel writes them: a uid in a namespace only the root declares.
const GROUPS =
	`<extLst><ext uri="${URI}" xmlns:x14="${X14}"><x14:sparklineGroups xmlns:xm="${XM}">` +
	'<x14:sparklineGroup displayEmptyCellsAs="gap" markers="1" high="1" xr2:uid="{00000000-0003-0000-0000-000000000000}">' +
	'<x14:colorSeries rgb="FF376092"/><x14:colorNegative rgb="FFD00000"/><x14:colorAxis rgb="FF000000"/><x14:colorMarkers rgb="FFD00000"/>' +
	'<x14:colorHigh rgb="FF00B050"/>' +
	"<x14:sparklines><x14:sparkline><xm:f>Sheet1!A1:D1</xm:f><xm:sqref>F1</xm:sqref></x14:sparkline>" +
	"<x14:sparkline><xm:f>Sheet1!A2:D2</xm:f><xm:sqref>F2</xm:sqref></x14:sparkline></x14:sparklines></x14:sparklineGroup>" +
	'<x14:sparklineGroup type="column" minAxisType="custom" maxAxisType="group" manualMin="0">' +
	'<x14:colorSeries theme="4"/><x14:sparklines><x14:sparkline><xm:f>Sheet1!A3:D3</xm:f><xm:sqref>F3</xm:sqref></x14:sparkline>' +
	"</x14:sparklines></x14:sparklineGroup></x14:sparklineGroups></ext></extLst>"

const FIXTURE: Fixture = { sheets: [{ name: "Sheet1", xml: sheetXml(DATA, GROUPS) }] }

async function open(fixture: Fixture | Uint8Array = FIXTURE) {
	const opened = await openFixture(fixture)
	const sheet = opened.info.sheets[0]?.id ?? 0

	await opened.session.layout(sheet)
	await settle()

	return { session: opened.session, sheet }
}

async function tileOf(session: SheetSessionApi, sheet: number): Promise<SheetTile> {
	const { tiles } = await session.tiles(sheet, Uint32Array.of(0, 0))

	return tiles[0] as SheetTile
}

// The sparkline a tile draws at a cell: its kind, flags, colours, axis and points.
function sparklineAt(tile: SheetTile, r: number, c: number) {
	const layer = tile.layers?.sparklines
	const entry = (() => {
		const position = ((r & 63) << 5) | (c & 31)

		for (let i = 0; i < tile.count; i++) if (tile.positions[i] === position) return i

		return -1
	})()
	const k = layer === undefined ? -1 : Array.from(layer.entries).indexOf(entry)

	if (layer === undefined || k < 0) return null

	return {
		kind: layer.kinds[k],
		flags: layer.flags[k] ?? 0,
		colors: Array.from(layer.colors.slice(k * SPARKLINE_COLORS, (k + 1) * SPARKLINE_COLORS)),
		min: layer.mins[k],
		max: layer.maxs[k],
		values: Array.from(layer.values.slice(layer.starts[k], layer.starts[k + 1]))
	}
}

async function groupsOf(session: SheetSessionApi, sheet: number): Promise<readonly SheetSparklineGroup[] | undefined> {
	await settle()

	return (await session.layout(sheet)).extensions?.sparklines
}

describe("sparklines", () => {
	it("draws each sparkline in its location cell with its points, colours and axis", async () => {
		const { session, sheet } = await open()
		const tile = await tileOf(session, sheet)
		const first = sparklineAt(tile, 0, 5)
		const second = sparklineAt(tile, 1, 5)
		const column = sparklineAt(tile, 2, 5)

		expect(((tileEntry(tile, 0, 5)?.flags ?? 0) & CellFlag.SPARKLINE) !== 0).toBe(true)
		expect(first).toMatchObject({ kind: SparklineKindCode.LINE, min: 1, max: 5, values: [1, 3, 2, 5] })
		expect((first?.flags ?? 0) & (SparklineFlag.MARKERS | SparklineFlag.HIGH)).toBe(SparklineFlag.MARKERS | SparklineFlag.HIGH)
		expect(first?.colors[SparklineColor.SERIES]).toBe(0x376092)
		expect(first?.colors[SparklineColor.HIGH]).toBe(0x00b050)
		expect(first?.colors[SparklineColor.LOW]).toBe(-1)
		// An empty cell is a gap.
		expect(second?.values.map(value => (Number.isNaN(value) ? "gap" : value))).toEqual([-1, 4, "gap", 2])
		// A custom minimum and the group's maximum.
		expect(column).toMatchObject({ kind: SparklineKindCode.COLUMN, min: 0, max: 40, values: [10, 20, 30, 40] })
		expect((column?.colors[SparklineColor.SERIES] ?? -1) >= 0).toBe(true)

		expect((await groupsOf(session, sheet))?.map(group => [group.kind, group.markers, group.ranges])).toEqual([
			["line", true, [{ startRow: 0, startCol: 5, endRow: 1, endCol: 5 }]],
			["column", false, [{ startRow: 2, startCol: 5, endRow: 2, endCol: 5 }]]
		])
		session.close()
	})

	it("draws a sparkline again when a cell it plots changes, and leaves hidden rows' cells out", async () => {
		const { session, sheet } = await open()

		await tileOf(session, sheet)

		const change = changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 1, "9"]]) }))

		expect(change.patches.some(patch => patch.tileRow === 0 && patch.tileCol === 0)).toBe(true)
		expect(sparklineAt(await tileOf(session, sheet), 0, 5)?.values).toEqual([1, 9, 2, 5])
		session.close()

		// A sparkline down a column whose second row is hidden.
		const hidden = await open({
			sheets: [
				{
					name: "Sheet1",
					xml: sheetXml(
						'<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="2" hidden="1"><c r="A2"><v>7</v></c></row><row r="3"><c r="A3"><v>3</v></c></row></sheetData>',
						`<extLst><ext uri="${URI}" xmlns:x14="${X14}"><x14:sparklineGroups xmlns:xm="${XM}"><x14:sparklineGroup>` +
							"<x14:sparklines><x14:sparkline><xm:f>Sheet1!A1:A3</xm:f><xm:sqref>C1</xm:sqref></x14:sparkline></x14:sparklines>" +
							"</x14:sparklineGroup></x14:sparklineGroups></ext></extLst>"
					)
				}
			]
		})

		expect(sparklineAt(await tileOf(hidden.session, hidden.sheet), 0, 2)?.values).toEqual([1, 3])
		hidden.session.close()
	})

	it("inserts a group of sparklines, one per location cell, saves it in the extLst and reads it back", async () => {
		const { session, sheet } = await open({ sheets: [{ name: "Data", body: DATA }] })

		changeOf(
			await session.command({
				type: "sparkline.insert",
				sheet,
				kind: "line",
				data: { startRow: 0, startCol: 0, endRow: 2, endCol: 3 },
				location: { startRow: 0, startCol: 4, endRow: 2, endCol: 4 }
			})
		)

		const tile = await tileOf(session, sheet)

		expect(sparklineAt(tile, 0, 4)?.values).toEqual([1, 3, 2, 5])
		expect(sparklineAt(tile, 2, 4)?.values).toEqual([10, 20, 30, 40])
		expect((await groupsOf(session, sheet))?.map(group => group.ranges)).toEqual([[{ startRow: 0, startCol: 4, endRow: 2, endCol: 4 }]])

		const saved = await savedBytes(session)
		const xml = entries(saved)["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain(`<extLst><ext uri="${URI}" xmlns:x14="${X14}"><x14:sparklineGroups xmlns:xm="${XM}">`)
		expect(xml).toContain("<x14:sparkline><xm:f>Data!A1:D1</xm:f><xm:sqref>E1</xm:sqref></x14:sparkline>")
		expect(xml).toContain("<xm:f>Data!A3:D3</xm:f><xm:sqref>E3</xm:sqref>")

		const reopened = await open(saved)

		expect(sparklineAt(await tileOf(reopened.session, reopened.sheet), 1, 4)?.values.length).toBe(4)
		reopened.session.close()

		// Undone, the sheet has none again.
		expect((await session.undo()).ok).toBe(true)
		expect(await groupsOf(session, sheet)).toBeUndefined()
		expect(sparklineAt(await tileOf(session, sheet), 0, 4)).toBeNull()
		session.close()
	})

	it("plots columns for a row of locations, and replaces the sparklines already in the location", async () => {
		const { session, sheet } = await open()

		changeOf(
			await session.command({
				type: "sparkline.insert",
				sheet,
				kind: "stacked",
				data: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
				location: { startRow: 1, startCol: 5, endRow: 1, endCol: 6 }
			})
		)

		const tile = await tileOf(session, sheet)

		expect(sparklineAt(tile, 1, 5)).toMatchObject({ kind: SparklineKindCode.STACKED, values: [1, -1, 10] })
		expect(sparklineAt(tile, 1, 6)?.values).toEqual([3, 4, 20])
		// F2 left the first group, F1 stays in it.
		expect((await groupsOf(session, sheet))?.map(group => [group.kind, group.ranges])).toEqual([
			["line", [{ startRow: 0, startCol: 5, endRow: 0, endCol: 5 }]],
			["column", [{ startRow: 2, startCol: 5, endRow: 2, endCol: 5 }]],
			[
				"stacked",
				[
					{ startRow: 1, startCol: 5, endRow: 1, endCol: 5 },
					{ startRow: 1, startCol: 6, endRow: 1, endCol: 6 }
				]
			]
		])
		session.close()
	})

	it("refuses a location that is not one row or column, and data that does not fit it", async () => {
		const { session, sheet } = await open()
		const insert = (data: { startRow: number; startCol: number; endRow: number; endCol: number }, location: typeof data) =>
			session.command({ type: "sparkline.insert", sheet, kind: "line", data, location })

		expect(
			refusalOf(await insert({ startRow: 0, startCol: 0, endRow: 1, endCol: 1 }, { startRow: 5, startCol: 5, endRow: 6, endCol: 6 }))
		).toBe("unsupported")
		expect(
			refusalOf(await insert({ startRow: 0, startCol: 0, endRow: 2, endCol: 3 }, { startRow: 5, startCol: 5, endRow: 6, endCol: 5 }))
		).toBe("unsupported")
		expect(
			refusalOf(await insert({ startRow: 0, startCol: 0, endRow: 1, endCol: 1 }, { startRow: 5, startCol: 5, endRow: 5, endCol: 5 }))
		).toBe("unsupported")

		// Data on a sheet that is not a worksheet is told apart from data that does not fit.
		const elsewhere = await session.command({
			type: "sparkline.insert",
			sheet,
			kind: "line",
			data: { startRow: 0, startCol: 0, endRow: 0, endCol: 3 },
			dataSheet: 999,
			location: { startRow: 5, startCol: 5, endRow: 5, endCol: 5 }
		})

		expect(elsewhere.ok ? null : elsewhere.refusal.detail).toBe("sparklineDataSheet")
		session.close()
	})

	it("draws every sparkline of a group sharing its axis again when one of them plots a changed cell", async () => {
		const ext =
			`<extLst><ext uri="${URI}" xmlns:x14="${X14}"><x14:sparklineGroups xmlns:xm="${XM}">` +
			'<x14:sparklineGroup minAxisType="group" maxAxisType="group"><x14:sparklines>' +
			"<x14:sparkline><xm:f>Sheet1!A1:B1</xm:f><xm:sqref>F1</xm:sqref></x14:sparkline>" +
			"<x14:sparkline><xm:f>Sheet1!A70:B70</xm:f><xm:sqref>F70</xm:sqref></x14:sparkline>" +
			"</x14:sparklines></x14:sparklineGroup></x14:sparklineGroups></ext></extLst>"
		const { session, sheet } = await open({
			sheets: [{ name: "Sheet1", xml: sheetXml(`<sheetData>${row(1, [1, 4])}${row(70, [2, 3])}</sheetData>`, ext) }]
		})
		const lower = async () => {
			const { tiles } = await session.tiles(sheet, Uint32Array.of(1, 0))

			return sparklineAt(tiles[0] as SheetTile, 69, 5)
		}

		expect(await lower()).toMatchObject({ min: 1, max: 4, values: [2, 3] })

		const change = changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "1000"]]) }))

		expect(change.patches.some(patch => patch.tileRow === 1 && patch.tileCol === 0)).toBe(true)
		expect(await lower()).toMatchObject({ min: 2, max: 1000, values: [2, 3] })
		session.close()
	})

	it("clears the selected sparklines, dropping the groups and the extension left empty", async () => {
		const { session, sheet } = await open()

		changeOf(await session.command({ type: "sparkline.clear", sheet, ranges: [{ startRow: 1, startCol: 5, endRow: 2, endCol: 5 }] }))
		expect((await groupsOf(session, sheet))?.map(group => group.ranges)).toEqual([[{ startRow: 0, startCol: 5, endRow: 0, endCol: 5 }]])
		expect(sparklineAt(await tileOf(session, sheet), 2, 5)).toBeNull()

		changeOf(await session.command({ type: "sparkline.clear", sheet, ranges: [{ startRow: 0, startCol: 0, endRow: 9, endCol: 9 }] }))
		expect(await groupsOf(session, sheet)).toBeUndefined()
		expect(entries(await savedBytes(session))["xl/worksheets/sheet1.xml"]).not.toContain("extLst")
		// Nothing left to clear.
		expect(
			await session.command({ type: "sparkline.clear", sheet, ranges: [{ startRow: 0, startCol: 0, endRow: 9, endCol: 9 }] })
		).toMatchObject({
			ok: true
		})
		session.close()
	})

	it("changes the type, the points marked and the colour of the selection's groups", async () => {
		const { session, sheet } = await open()

		changeOf(
			await session.command({
				type: "sparkline.group",
				sheet,
				ranges: [{ startRow: 1, startCol: 5, endRow: 1, endCol: 5 }],
				patch: { kind: "column", markers: false, low: true, color: 0x112233 }
			})
		)

		const tile = await tileOf(session, sheet)
		const first = sparklineAt(tile, 0, 5)

		expect(first?.kind).toBe(SparklineKindCode.COLUMN)
		expect((first?.flags ?? 0) & (SparklineFlag.MARKERS | SparklineFlag.LOW)).toBe(SparklineFlag.LOW)
		expect(first?.colors[SparklineColor.SERIES]).toBe(0x112233)
		// The other group is left as it was.
		expect(sparklineAt(tile, 2, 5)?.colors[SparklineColor.SERIES]).not.toBe(0x112233)

		const xml = entries(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain('<x14:colorSeries rgb="FF112233"/>')
		expect(xml).toMatch(/<x14:sparklineGroup displayEmptyCellsAs="gap" high="1" xr2:uid="[^"]+" type="column" low="1">/)
		session.close()
	})
	it("follows its cells when rows are inserted above them", async () => {
		const { session, sheet } = await open()

		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 }))

		const tile = await tileOf(session, sheet)

		expect(sparklineAt(tile, 0, 5)).toBeNull()
		expect(sparklineAt(tile, 1, 5)?.values).toEqual([1, 3, 2, 5])
		expect(entries(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain("<xm:f>Sheet1!A2:D2</xm:f><xm:sqref>F2</xm:sqref>")
		session.close()
	})

	it("puts a new group's extension after conditional formats' and before later extensions", async () => {
		const ext =
			'<extLst><ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" xmlns:x14="' +
			X14 +
			'"><x14:conditionalFormattings/></ext><ext uri="{01252117-D84E-4E92-8308-4BE1C098FCBB}"><x:other xmlns:x="urn:other"/></ext></extLst>'
		const { session, sheet } = await open({ sheets: [{ name: "Sheet1", xml: sheetXml(DATA, ext) }] })

		changeOf(
			await session.command({
				type: "sparkline.insert",
				sheet,
				kind: "column",
				data: { startRow: 0, startCol: 0, endRow: 0, endCol: 3 },
				location: { startRow: 0, startCol: 5, endRow: 0, endCol: 5 }
			})
		)

		const xml = entries(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""
		const order = ["{78C0D931", URI, "{01252117"].map(uri => xml.indexOf(uri))

		expect(order.every(at => at >= 0)).toBe(true)
		expect([...order].sort((a, b) => a - b)).toEqual(order)
		session.close()
	})

	// Sparklines in F1:F40 each plotting a whole row of cells (A100:XFD100 and below), in one group or one each.
	function wideGroups(shared: boolean): string {
		const line = (r: number) =>
			`<x14:sparkline><xm:f>Sheet1!A${String(100 + r)}:XFD${String(100 + r)}</xm:f><xm:sqref>F${String(r + 1)}</xm:sqref></x14:sparkline>`
		const lines = Array.from({ length: 40 }, (_, r) => line(r))
		const groups = shared
			? `<x14:sparklineGroup minAxisType="group" maxAxisType="group"><x14:sparklines>${lines.join("")}</x14:sparklines></x14:sparklineGroup>`
			: lines.map(one => `<x14:sparklineGroup><x14:sparklines>${one}</x14:sparklines></x14:sparklineGroup>`).join("")

		return `<extLst><ext uri="${URI}" xmlns:x14="${X14}"><x14:sparklineGroups xmlns:xm="${XM}">${groups}</x14:sparklineGroups></ext></extLst>`
	}

	function wideData(): string {
		return `<sheetData>${Array.from({ length: 40 }, (_, r) => row(100 + r, [r, r + 1])).join("")}</sheetData>`
	}

	it("draws a tile's sparklines empty past the cells one tile may read", async () => {
		const { session, sheet } = await open({ sheets: [{ name: "Sheet1", xml: sheetXml(wideData(), wideGroups(false)) }] })
		const tile = await tileOf(session, sheet)
		const drawn = Array.from({ length: 40 }, (_, r) => sparklineAt(tile, r, 5))

		// 2^19 cells: 32 whole rows.
		expect(drawn.slice(0, 32).every(line => line?.values.length === 16384 && line.max === drawn.indexOf(line) + 1)).toBe(true)
		expect(drawn.slice(32).every(line => line !== null && line.values.length === 0 && Number.isNaN(line.max))).toBe(true)
		expect(tile.layers?.sparklines?.values.length).toBe(32 * 16384)
		session.close()
	})

	it("leaves hidden columns out of a tile's sparklines when the sheet lists every column on its own", async () => {
		// One <col> per column, every other one hidden: the column B each row's second number is in among them.
		const cols = `<cols>${Array.from(
			{ length: 16384 },
			(_, c) => `<col min="${String(c + 1)}" max="${String(c + 1)}" width="9"${c % 2 === 1 ? ' hidden="1"' : ""}/>`
		).join("")}</cols>`
		const { session, sheet } = await open({ sheets: [{ name: "Sheet1", xml: sheetXml(cols + wideData(), wideGroups(false)) }] })
		const tile = await tileOf(session, sheet)
		const drawn = Array.from({ length: 32 }, (_, r) => sparklineAt(tile, r, 5))

		expect(drawn.every((line, r) => line?.values.length === 8192 && line.max === r)).toBe(true)
		session.close()
	})

	it("draws a group sharing its axis empty when its sparklines together read more cells than a tile may", async () => {
		const { session, sheet } = await open({ sheets: [{ name: "Sheet1", xml: sheetXml(wideData(), wideGroups(true)) }] })
		const tile = await tileOf(session, sheet)

		for (let r = 0; r < 40; r++) expect(sparklineAt(tile, r, 5)?.values.length).toBe(0)
		expect(tile.layers?.sparklines?.values.length).toBe(0)
		session.close()
	})

	it("redraws sparklines naming another sheet when that sheet's cells change", async () => {
		const ext =
			`<extLst><ext uri="${URI}" xmlns:x14="${X14}"><x14:sparklineGroups xmlns:xm="${XM}"><x14:sparklineGroup><x14:sparklines>` +
			"<x14:sparkline><xm:f>'data sheet'!A1:B1</xm:f><xm:sqref>F1</xm:sqref></x14:sparkline>" +
			"</x14:sparklines></x14:sparklineGroup></x14:sparklineGroups></ext></extLst>"
		const opened = await openFixture({
			sheets: [
				{ name: "Sheet1", xml: sheetXml("<sheetData/>", ext) },
				{ name: "Data Sheet", xml: sheetXml(`<sheetData>${row(1, [1, 2])}</sheetData>`, "") }
			]
		})
		const [own, data] = opened.info.sheets.map(entry => entry.id)
		const session = opened.session

		await session.layout(own ?? 0)
		await settle()
		expect(sparklineAt(await tileOf(session, own ?? 0), 0, 5)?.values).toEqual([1, 2])

		const change = changeOf(await session.command({ type: "cells.set", sheet: data ?? 0, cells: cells([[0, 1, "7"]]) }))

		expect(change.patches.some(patch => patch.sheet === own)).toBe(true)
		expect(sparklineAt(await tileOf(session, own ?? 0), 0, 5)?.values).toEqual([1, 7])
		session.close()
	})
})
