import { describe, expect, it, vi } from "vitest"
import {
	CellFlag,
	type SheetCommandResult,
	type SheetEvent,
	type SheetRenderStyle,
	type SheetStyleAppend,
	type SheetTile
} from "../core/sheet/protocol"
import { bytesSource } from "../core/opc/index"
import { openXlsxSession } from "../core/sheet/commands"
import type { SheetSession } from "../core/sheet/session"
import { ICON_SETS } from "../core/sheet/cf/layers"
import { inThreadSheetHost } from "../dom/sheet/host"
import { XlsxDocument } from "../core/xlsx/edit/document"
import { IMMEDIATE, STYLES_WITH, cells, tileEntry } from "./sheetCfFixtures"
import { buildFixture, type Fixture } from "./xlsxWriteFixtures"
import { changeOf } from "./sheetSessionFixtures"

// Conditional formats on a session's tiles: each rule type's look, priorities and stopIfTrue, number formats in
// rules, data bars and icons, and tiles patched when a value a rule reads changes elsewhere.

class Looks {
	private readonly styles: SheetRenderStyle[] = []

	add(append: SheetStyleAppend | undefined): void {
		if (append === undefined) return

		append.styles.forEach((style, i) => {
			this.styles[append.from + i] = style
		})
	}

	of(tile: SheetTile, row: number, col: number): SheetRenderStyle {
		return this.styles[tileEntry(tile, row, col)?.style ?? 0] ?? {}
	}
}

async function open(fixture: Fixture) {
	const host = inThreadSheetHost()
	const result = await host.open(
		buildFixture(fixture),
		{ kind: "xlsx", slicing: IMMEDIATE, settings: { clock: () => Date.UTC(2023, 2, 15, 12) } },
		() => undefined
	)

	if (result.kind !== "opened") throw new Error(result.kind)

	const looks = new Looks()

	looks.add(result.info.styles)

	const sheet = result.info.sheets[0]?.id ?? 0

	// Formats show once the sheet is parsed (its preview rows show without them) and the statistics its rules need
	// are computed (in turns of their own).
	await result.session.layout(sheet)
	await new Promise(resolve => setTimeout(resolve, 0))

	const tile = async (tileRow = 0, tileCol = 0): Promise<SheetTile> => {
		const { tiles, styles } = await result.session.tiles(sheet, Uint32Array.of(tileRow, tileCol))

		looks.add(styles)

		return tiles[0] as SheetTile
	}

	return { session: result.session, sheet, tile, looks }
}

// Lets the session's work after a call land (a feature's ready hook, a build after an intent).
async function settle(): Promise<void> {
	for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

// A session whose events are kept, its first sheet laid out.
async function openWatched(fixture: Fixture) {
	const events: SheetEvent[] = []
	const result = await inThreadSheetHost().open(buildFixture(fixture), { kind: "xlsx", slicing: IMMEDIATE }, event => events.push(event))

	if (result.kind !== "opened") throw new Error(result.kind)

	const looks = new Looks()
	const sheetId = result.info.sheets[0]?.id ?? 0

	looks.add(result.info.styles)
	await result.session.layout(sheetId)

	const tile = async (): Promise<SheetTile> => {
		const { tiles, styles } = await result.session.tiles(sheetId, Uint32Array.of(0, 0))

		looks.add(styles)

		return tiles[0] as SheetTile
	}

	return { session: result.session, events, looks, tile }
}

// The last patch of the first tile the change events sent.
function lastPatch(events: readonly SheetEvent[]): SheetTile | undefined {
	return events.flatMap(event => (event.type === "change" ? event.change.patches : [])).findLast(t => t.tileRow === 0 && t.tileCol === 0)
}

// A cell's fill in the last patch of the first tile, the changes' looks taken in.
function patched(events: readonly SheetEvent[], looks: Looks, row: number, col: number): number | undefined {
	for (const event of events) if (event.type === "change") looks.add(event.change.styles)

	const patch = lastPatch(events)

	return patch === undefined ? undefined : looks.of(patch, row, col).fill
}

// Waits (up to two seconds) for what the session does in its own time: the quiet before a view's build, a later build.
async function waitFor(done: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10))

	expect(done()).toBe(true)
}

const RED = '<dxf><font><b/><color rgb="FF9C0006"/></font><fill><patternFill><bgColor rgb="FFFFC7CE"/></patternFill></fill></dxf>'
const GREEN = '<dxf><font><color rgb="FF006100"/></font><fill><patternFill><bgColor rgb="FFC6EFCE"/></patternFill></fill></dxf>'
const PERCENT = '<dxf><numFmt numFmtId="164" formatCode="0.0%"/></dxf>'

function column(values: readonly (number | string)[], col = "A"): string {
	return values
		.map(
			(value, i) =>
				`<row r="${String(i + 1)}"><c r="${col}${String(i + 1)}"${typeof value === "string" ? ' t="inlineStr"' : ""}>${typeof value === "string" ? `<is><t>${value}</t></is>` : `<v>${String(value)}</v>`}</c></row>`
		)
		.join("")
}

function sheet(rows: string, after: string): Fixture {
	return { sheets: [{ name: "One", body: `<sheetData>${rows}</sheetData>${after}` }], styles: STYLES_WITH([RED, GREEN, PERCENT]) }
}

describe("conditional formats on tiles", () => {
	it("applies a cell value rule's font and fill (a dxf's solid fill is its bgColor)", async () => {
		const { tile, looks, session } = await open(
			sheet(
				column([1, 7, 3]),
				'<conditionalFormatting sqref="A1:A3"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>5</formula></cfRule></conditionalFormatting>'
			)
		)
		const first = await tile()

		expect(looks.of(first, 1, 0)).toMatchObject({ bold: true, color: 0x9c0006, fill: 0xffc7ce })
		expect(looks.of(first, 0, 0).fill).toBeUndefined()
		session.close()
	})

	it("applies the higher priority rule's properties first and stops at stopIfTrue", async () => {
		const { tile, looks, session } = await open(
			sheet(
				column([10, 4]),
				'<conditionalFormatting sqref="A1:A2"><cfRule type="cellIs" dxfId="1" priority="2" operator="greaterThan"><formula>3</formula></cfRule>' +
					'<cfRule type="cellIs" dxfId="0" priority="1" stopIfTrue="1" operator="greaterThan"><formula>5</formula></cfRule></conditionalFormatting>'
			)
		)
		const first = await tile()

		// A1 holds the first rule, which stops the second.
		expect(looks.of(first, 0, 0)).toMatchObject({ bold: true, fill: 0xffc7ce })
		expect(looks.of(first, 1, 0)).toMatchObject({ color: 0x006100, fill: 0xc6efce })
		session.close()
	})

	it("draws no fill where the winning format names none, whatever colour is left in it", async () => {
		for (const color of ['auto="1"', 'rgb="FFFFFFCC"']) {
			const none = `<dxf><fill><patternFill patternType="none"><bgColor ${color}/></patternFill></fill></dxf>`
			const fixture = sheet(
				column([10, 4]),
				'<conditionalFormatting sqref="A1:A2"><cfRule type="cellIs" dxfId="1" priority="2" operator="greaterThan"><formula>3</formula></cfRule>' +
					'<cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>5</formula></cfRule></conditionalFormatting>'
			)
			const { tile, looks, session } = await open({ ...fixture, styles: STYLES_WITH([none, GREEN]) })
			const first = await tile()

			// The rule under it gives its font still, not its fill.
			expect(looks.of(first, 0, 0).color).toBe(0x006100)
			expect(looks.of(first, 0, 0).fill).toBeUndefined()
			expect(looks.of(first, 1, 0).fill).toBe(0xc6efce)
			session.close()
		}
	})

	it("moves an expression's relative references with the cell", async () => {
		const { tile, looks, session } = await open(
			sheet(
				'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>0</v></c></row><row r="2"><c r="A2"><v>2</v></c><c r="B2"><v>1</v></c></row>',
				'<conditionalFormatting sqref="A1:A2"><cfRule type="expression" dxfId="0" priority="1"><formula>$B1=1</formula></cfRule></conditionalFormatting>'
			)
		)
		const first = await tile()

		expect(looks.of(first, 0, 0).fill).toBeUndefined()
		expect(looks.of(first, 1, 0).fill).toBe(0xffc7ce)
		session.close()
	})

	it("reads a formula as written for the top-left cell around the rule's ranges, whatever their order", async () => {
		const { tile, looks, session } = await open(
			sheet(
				'<row r="1"><c r="B1"><v>1</v></c></row><row r="5"><c r="B5"><v>1</v></c></row><row r="6"><c r="B6"><v>0</v></c></row>',
				'<conditionalFormatting sqref="A5:A6 A1:A2"><cfRule type="expression" dxfId="0" priority="1"><formula>$B1=1</formula></cfRule></conditionalFormatting>'
			)
		)
		const first = await tile()

		expect(looks.of(first, 0, 0).fill).toBe(0xffc7ce)
		expect(looks.of(first, 1, 0).fill).toBeUndefined()
		expect(looks.of(first, 4, 0).fill).toBe(0xffc7ce)
		expect(looks.of(first, 5, 0).fill).toBeUndefined()
		session.close()
	})

	it("tests text, blanks and dates with Excel's formulas when the file writes none", async () => {
		const { tile, looks, session } = await open(
			sheet(
				column(["Apples", "pears", "  "]) + '<row r="4"><c r="A4"><v>45000.6</v></c></row>',
				'<conditionalFormatting sqref="A1:A4"><cfRule type="containsText" dxfId="0" priority="1" operator="containsText" text="PP"/>' +
					'<cfRule type="containsBlanks" dxfId="1" priority="2"/><cfRule type="timePeriod" dxfId="1" priority="3" timePeriod="today"/></conditionalFormatting>'
			)
		)
		const first = await tile()

		expect(looks.of(first, 0, 0).fill).toBe(0xffc7ce)
		expect(looks.of(first, 1, 0).fill).toBeUndefined()
		expect(looks.of(first, 2, 0).fill).toBe(0xc6efce)
		expect(looks.of(first, 3, 0).fill).toBe(0xc6efce)
		// A blank cell the rule covers is drawn too.
		expect(looks.of(first, 4, 0).fill).toBeUndefined()
		session.close()
	})

	it("ranks top and bottom values, averages and duplicates over the rule's range", async () => {
		const { tile, looks, session } = await open(
			sheet(
				column([5, 9, 9, 1, 3, "x"]),
				'<conditionalFormatting sqref="A1:A6"><cfRule type="top10" dxfId="0" priority="1" rank="1"/></conditionalFormatting>' +
					'<conditionalFormatting sqref="A1:A6"><cfRule type="aboveAverage" dxfId="1" priority="2" aboveAverage="0"/></conditionalFormatting>' +
					'<conditionalFormatting sqref="A1:A6"><cfRule type="duplicateValues" dxfId="2" priority="3"/></conditionalFormatting>'
			)
		)
		const first = await tile()

		// Both 9s are the top one (ties count).
		expect(looks.of(first, 1, 0).fill).toBe(0xffc7ce)
		expect(looks.of(first, 2, 0).fill).toBe(0xffc7ce)
		// Below the average of 5.4 (text is not counted).
		expect(looks.of(first, 0, 0).fill).toBe(0xc6efce)
		expect(looks.of(first, 3, 0).fill).toBe(0xc6efce)
		expect(looks.of(first, 4, 0).fill).toBe(0xc6efce)
		// A duplicate takes the third rule's number format too.
		expect(tileEntry(first, 1, 0)?.text).toBe("900.0%")
		expect(tileEntry(first, 1, 0)?.input).toBe("9")
		session.close()
	})

	it("shows a value through a rule's number format, out of the General layer", async () => {
		const { tile, session } = await open(
			sheet(
				column([0.25, 3]),
				'<conditionalFormatting sqref="A1"><cfRule type="cellIs" dxfId="2" priority="1" operator="lessThan"><formula>1</formula></cfRule></conditionalFormatting>'
			)
		)
		const first = await tile()

		expect(tileEntry(first, 0, 0)?.text).toBe("25.0%")
		expect(tileEntry(first, 0, 0)?.input).toBe("0.25")
		expect([...(first.layers?.general?.entries ?? [])].map(entry => first.positions[entry])).toEqual([32])
		session.close()
	})

	it("fills a colour scale's cells between its colours", async () => {
		const { tile, looks, session } = await open(
			sheet(
				column([0, 50, 100]),
				'<conditionalFormatting sqref="A1:A3"><cfRule type="colorScale" priority="1"><colorScale><cfvo type="min"/><cfvo type="max"/>' +
					'<color rgb="FFFFFFFF"/><color rgb="FFFF0000"/></colorScale></cfRule></conditionalFormatting>'
			)
		)
		const first = await tile()

		expect(looks.of(first, 0, 0).fill).toBe(0xffffff)
		expect(looks.of(first, 1, 0).fill).toBe(0xff8080)
		expect(looks.of(first, 2, 0).fill).toBe(0xff0000)
		session.close()
	})

	it("gives cells with the same look one style, and cells whose rules differ another", async () => {
		const { tile, looks, session } = await open(
			sheet(
				column([0, 0, 0, 0, 100]),
				'<conditionalFormatting sqref="A1:A5"><cfRule type="colorScale" priority="2"><colorScale><cfvo type="min"/><cfvo type="max"/>' +
					'<color rgb="FFFFFFFF"/><color rgb="FFFF0000"/></colorScale></cfRule></conditionalFormatting>' +
					'<conditionalFormatting sqref="A3:A4"><cfRule type="cellIs" dxfId="1" priority="1" operator="equal"><formula>0</formula></cfRule></conditionalFormatting>'
			)
		)
		const first = await tile()
		const style = (row: number) => tileEntry(first, row, 0)?.style

		expect([0, 1, 2, 3, 4].map(row => looks.of(first, row, 0).fill)).toEqual([0xffffff, 0xffffff, 0xc6efce, 0xc6efce, 0xff0000])
		expect(looks.of(first, 2, 0).color).toBe(0x006100)
		expect(style(0)).toBe(style(1))
		expect(style(2)).toBe(style(3))
		expect(new Set([style(0), style(2), style(4)]).size).toBe(3)
		session.close()
	})

	it("lays out data bars, a 2010 bar's negative values from its axis", async () => {
		const { tile, session } = await open(
			sheet(
				column([-5, 0, 5, 10]),
				'<conditionalFormatting sqref="A1:A4"><cfRule type="dataBar" priority="1"><dataBar><cfvo type="min"/><cfvo type="max"/><color rgb="FF638EC6"/></dataBar>' +
					'<extLst><ext uri="{B025F937-C7B1-47D3-B67F-A62EFF666E3E}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:id>{00000000-0000-0000-0000-000000000001}</x14:id></ext></extLst>' +
					"</cfRule></conditionalFormatting>" +
					'<extLst><ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main">' +
					'<x14:conditionalFormattings><x14:conditionalFormatting><x14:cfRule type="dataBar" id="{00000000-0000-0000-0000-000000000001}">' +
					'<x14:dataBar minLength="0" maxLength="100" gradient="0" negativeBarColorSameAsPositive="0" axisPosition="automatic"><x14:cfvo type="autoMin"/><x14:cfvo type="autoMax"/>' +
					'<x14:negativeFillColor rgb="FFFF0000"/><x14:axisColor rgb="FF000000"/></x14:dataBar></x14:cfRule><xm:sqref>A1:A4</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings></ext></extLst>'
			)
		)
		const first = await tile()
		const bars = first.layers?.cfBars

		expect(bars?.entries.length).toBe(4)
		expect((tileEntry(first, 0, 0)?.flags ?? 0) & CellFlag.CF_BAR).not.toBe(0)

		const at = (row: number) => {
			const k = [...(bars?.entries ?? [])].findIndex(entry => first.positions[entry] === row * 32)

			return { start: bars?.starts[k], end: bars?.ends[k], axis: bars?.axes[k], fill: bars?.fills[k], flags: bars?.flags[k] }
		}

		// The axis a third of the way in (0 between -5 and 10).
		expect(at(0).axis).toBeCloseTo(1 / 3)
		expect(at(0)).toMatchObject({ start: 0, fill: 0xff0000, flags: 0 })
		expect(at(0).end).toBeCloseTo(1 / 3)
		expect(at(3).start).toBeCloseTo(1 / 3)
		expect(at(3).end).toBeCloseTo(1)
		expect(at(2).end).toBeCloseTo(2 / 3)
		session.close()
	})

	it("takes the colour and the hidden value of a data bar's 2007 half where its 2010 one names none", async () => {
		const x14 =
			'xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"'
		// As Excel writes a bar: its fill in the 2007 half only.
		const linked = (col: string, attributes: string, color: string, half: string) => ({
			block:
				`<conditionalFormatting sqref="${col}1:${col}2"><cfRule type="dataBar" priority="1"><dataBar${attributes}><cfvo type="min"/><cfvo type="max"/>${color}</dataBar>` +
				`<extLst><ext uri="{B025F937-C7B1-47D3-B67F-A62EFF666E3E}" ${x14}><x14:id>{00000000-0000-0000-0000-00000000000${col}}</x14:id></ext></extLst></cfRule></conditionalFormatting>`,
			rule:
				`<x14:conditionalFormatting><x14:cfRule type="dataBar" id="{00000000-0000-0000-0000-00000000000${col}}"><x14:dataBar minLength="0" maxLength="100" ${half}</x14:dataBar></x14:cfRule>` +
				`<xm:sqref>${col}1:${col}2</xm:sqref></x14:conditionalFormatting>`
		})
		const auto = '<x14:cfvo type="autoMin"/><x14:cfvo type="autoMax"/>'
		const bars = [
			linked("A", "", '<color rgb="FF63C384"/>', `border="1" negativeBarColorSameAsPositive="1">${auto}`),
			linked("B", ' showValue="0"', '<color theme="4"/>', `>${auto}<x14:negativeFillColor rgb="FFFF0000"/>`),
			linked("C", ' showValue="0"', '<color rgb="FF63C384"/>', `showValue="1">${auto}<x14:fillColor rgb="FF0000FF"/>`),
			linked("D", "", "", `>${auto}`)
		]
		const row = (r: number, value: number): string =>
			`<row r="${String(r)}">${["A", "B", "C", "D"].map(col => `<c r="${col}${String(r)}"><v>${String(value)}</v></c>`).join("")}</row>`
		const {
			tile,
			session,
			sheet: id
		} = await open(
			sheet(
				row(1, -5) + row(2, 10),
				bars.map(bar => bar.block).join("") +
					`<extLst><ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" ${x14}><x14:conditionalFormattings>${bars.map(bar => bar.rule).join("")}</x14:conditionalFormattings></ext></extLst>`
			)
		)
		const first = await tile()
		const layer = first.layers?.cfBars
		const at = (r: number, col: number) => {
			const k = [...(layer?.entries ?? [])].findIndex(entry => first.positions[entry] === r * 32 + col)

			return { fill: layer?.fills[k], border: layer?.borders[k], start: layer?.starts[k], end: layer?.ends[k] }
		}

		expect(at(1, 0)).toMatchObject({ fill: 0x63c384, border: 0x63c384 })
		expect(at(0, 0)).toMatchObject({ fill: 0x63c384, border: 0x63c384 })
		// The lengths are the 2010 half's.
		expect(at(0, 0).start).toBe(0)
		expect(at(1, 0).end).toBeCloseTo(1)
		expect(tileEntry(first, 1, 0)?.text).toBe("10")

		const listed = (await session.query("conditionalFormat.rules", { sheet: id }))?.rules ?? []
		const colors = listed.map(entry => (entry.rule?.kind === "dataBar" ? entry.rule.color : null))

		expect(at(1, 1).fill).toBe(colors[1])
		expect(colors).toEqual([0x63c384, expect.any(Number), 0x0000ff, 0x638ec6])
		expect(colors[1]).not.toBe(0x638ec6)
		expect(at(0, 1).fill).toBe(0xff0000)
		expect(tileEntry(first, 1, 1)?.text).toBe("")

		expect(at(1, 2).fill).toBe(0x0000ff)
		expect(tileEntry(first, 1, 2)?.text).toBe("10")
		expect(at(1, 3).fill).toBe(0x638ec6)
		session.close()
	})

	it.each(["num", "percent", "percentile"])(
		"reads a %s threshold that holds a reference, and patches the tile when it changes",
		async type => {
			const values = Array.from({ length: 10 }, (_, i) => i * 10)
			const rows = (limit: number): string => column(values).replace("</c></row>", `</c><c r="B1"><v>${String(limit)}</v></c></row>`)
			const rules = (val: string): string =>
				`<conditionalFormatting sqref="A1:A10"><cfRule type="colorScale" priority="1"><colorScale><cfvo type="min"/><cfvo type="${type}" val="${val}"/><cfvo type="max"/>` +
				'<color rgb="FFFFFFFF"/><color rgb="FFFF0000"/><color rgb="FF000000"/></colorScale></cfRule>' +
				`<cfRule type="dataBar" priority="2"><dataBar><cfvo type="min"/><cfvo type="${type}" val="${val}"/><color rgb="FF638EC6"/></dataBar></cfRule>` +
				`<cfRule type="iconSet" priority="3"><iconSet iconSet="3Arrows"><cfvo type="percent" val="0"/><cfvo type="${type}" val="${val}"/><cfvo type="percent" val="90"/></iconSet></cfRule></conditionalFormatting>`
			const shown = (tile: SheetTile, looks: Looks) => ({
				fills: values.map((_, row) => looks.of(tile, row, 0).fill),
				ends: [...(tile.layers?.cfBars?.ends ?? [])],
				icons: [...(tile.layers?.cfIcons?.icons ?? [])]
			})
			const literal = async (val: number) => {
				const { tile, looks, session } = await open(sheet(rows(val), rules(String(val))))
				const out = shown(await tile(), looks)

				session.close()

				return out
			}
			const { tile, looks, session, sheet: id } = await open(sheet(rows(40), rules("$B$1")))
			const [at40, at70] = [await literal(40), await literal(70)]

			expect(at40.icons).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1, 2])
			expect(at40).not.toEqual(at70)
			expect(shown(await tile(), looks)).toEqual(at40)

			const change = changeOf(await session.command({ type: "cells.set", sheet: id, cells: cells([[0, 1, "70"]]) }))

			looks.add(change.styles)
			expect(shown(change.patches.find(patch => patch.tileRow === 0) as SheetTile, looks)).toEqual(at70)
			session.close()
		}
	)

	it("reads an Excel 2010 rule's number threshold from another sheet", async () => {
		const { tile, looks, session } = await open({
			sheets: [
				{
					name: "One",
					body:
						`<sheetData>${column([0, 5, 10])}</sheetData>` +
						'<extLst><ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main">' +
						'<x14:conditionalFormattings><x14:conditionalFormatting><x14:cfRule type="colorScale" priority="1" id="{00000000-0000-0000-0000-000000000001}"><x14:colorScale>' +
						'<x14:cfvo type="min"/><x14:cfvo type="num"><xm:f>Other!$A$1</xm:f></x14:cfvo><x14:color rgb="FFFFFFFF"/><x14:color rgb="FFFF0000"/></x14:colorScale></x14:cfRule>' +
						"<xm:sqref>A1:A3</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings></ext></extLst>"
				},
				{ name: "Other", body: `<sheetData>${column([5])}</sheetData>` }
			],
			styles: STYLES_WITH([])
		})

		await settle()

		const first = await tile()

		expect([0, 1, 2].map(row => looks.of(first, row, 0).fill)).toEqual([0xffffff, 0xff0000, 0xff0000])
		session.close()
	})

	it("gives icons by threshold, hiding the value but keeping it to edit", async () => {
		const { tile, session } = await open(
			sheet(
				column([0, 40, 80]),
				'<conditionalFormatting sqref="A1:A3"><cfRule type="iconSet" priority="1"><iconSet iconSet="3Arrows" showValue="0">' +
					'<cfvo type="percent" val="0"/><cfvo type="percent" val="33"/><cfvo type="percent" val="67"/></iconSet></cfRule></conditionalFormatting>'
			)
		)
		const first = await tile()
		const icons = first.layers?.cfIcons

		expect([...(icons?.icons ?? [])]).toEqual([0, 1, 2])
		expect([...(icons?.sets ?? [])].map(set => ICON_SETS[set])).toEqual(["3Arrows", "3Arrows", "3Arrows"])
		expect(tileEntry(first, 1, 0)?.text).toBe("")
		expect(tileEntry(first, 1, 0)?.input).toBe("40")
		session.close()
	})

	it("patches the other tiles of a rule's range when a value it ranks changes", async () => {
		const values = Array.from({ length: 100 }, (_, i) => i + 1)
		const {
			session,
			sheet: id,
			tile,
			looks
		} = await open(
			sheet(
				column(values),
				'<conditionalFormatting sqref="A1:A100"><cfRule type="top10" dxfId="0" priority="1" rank="1"/></conditionalFormatting>'
			)
		)
		const lower = await tile(1, 0)

		await tile(0, 0)
		expect(looks.of(lower, 99, 0).fill).toBe(0xffc7ce)

		const change = changeOf(await session.command({ type: "cells.set", sheet: id, cells: cells([[0, 0, "1000"]]) }))
		const patched = change.patches.find(patch => patch.tileRow === 1)

		looks.add(change.styles)
		expect(patched).toBeDefined()
		expect(looks.of(patched as SheetTile, 99, 0).fill).toBeUndefined()

		const undone = changeOf(await session.undo())
		const back = undone.patches.find(patch => patch.tileRow === 1)

		looks.add(undone.styles)
		expect(looks.of(back as SheetTile, 99, 0).fill).toBe(0xffc7ce)
		session.close()
	})

	it("reads other sheets through names, once they are read, and leaves a rule it cannot calculate unapplied", async () => {
		const { tile, looks, session } = await open({
			sheets: [
				{
					name: "One",
					body:
						"<sheetData>" +
						column([1, 2]) +
						"</sheetData>" +
						'<conditionalFormatting sqref="A1"><cfRule type="expression" dxfId="0" priority="1"><formula>STATUS="Empty"</formula></cfRule></conditionalFormatting>' +
						'<conditionalFormatting sqref="A2"><cfRule type="expression" dxfId="1" priority="2"><formula>WEBSERVICE("https://example.com")="x"</formula></cfRule></conditionalFormatting>'
				},
				{ name: "Checks", body: '<sheetData><row r="2"><c r="M2" t="inlineStr"><is><t>Empty</t></is></c></row></sheetData>' }
			],
			styles: STYLES_WITH([RED, GREEN, PERCENT]),
			workbookTail: '<definedNames><definedName name="STATUS">Checks!$M$2</definedName></definedNames>'
		})
		const first = await tile()

		expect(looks.of(first, 0, 0).fill).toBe(0xffc7ce)
		expect(looks.of(first, 1, 0).fill).toBeUndefined()
		session.close()
	})

	// The rules' own evaluator lacks these functions (and reads no LET): the workbook's engine calculates them, built for
	// them in a workbook with no formula, each formula moved to its cell (ROW() reading the cell's row).
	it("applies rules calling functions only the workbook's engine calculates, cell by cell", async () => {
		const { tile, looks, session } = await open(
			sheet(
				column([1, 2.5, 3, 4]),
				'<conditionalFormatting sqref="A1:A4"><cfRule type="expression" dxfId="0" priority="1"><formula>AND(TRUNC($A1)=$A1,MOD(ROW(),2)=1)</formula></cfRule></conditionalFormatting>' +
					'<conditionalFormatting sqref="B1:B4"><cfRule type="expression" dxfId="1" priority="2"><formula>_xlfn.LET(_xlpm.x,_xlfn.STDEV.S($A$1:$A$4),$A1&gt;_xlpm.x)</formula></cfRule></conditionalFormatting>'
			)
		)

		await settle()

		const first = await tile()

		expect([0, 1, 2, 3].map(row => looks.of(first, row, 0).fill)).toEqual([0xffc7ce, undefined, 0xffc7ce, undefined])
		expect([0, 1, 2, 3].map(row => looks.of(first, row, 1).color)).toEqual([undefined, 0x006100, 0x006100, 0x006100])
		session.close()
	})

	// The build runs beside the session's queue: in a worker host no edit may come between its parts.
	it.each([
		["at once in a worker host", "turns", false],
		["in slices of the in-thread host", "slicing", true]
	] as const)("builds the engine for such rules %s", async (_label, option, paused) => {
		const rows = Array.from(
			{ length: 2000 },
			(_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><f>${i}+1</f><v>${i + 1}</v></c></row>`
		).join("")
		let now = 0
		let building = false
		let session: SheetSession<XlsxDocument> | null = null
		const opened = await openXlsxSession(
			bytesSource(
				buildFixture(
					sheet(
						rows,
						'<conditionalFormatting sqref="A1:A4"><cfRule type="expression" dxfId="0" priority="1"><formula>TRUNC($A1)=$A1</formula></cfRule></conditionalFormatting>'
					)
				)
			),
			{
				kind: "xlsx",
				[option]: {
					sliceMs: 1,
					// Every check finds the slice over, the load's longer ones too.
					now: () => (now += 16),
					pause: () => {
						building ||= session?.document.engineBuilding === true

						return new Promise<void>(resolve => setImmediate(resolve))
					}
				}
			},
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(`expected an open, got ${opened.kind}`)

		session = opened.session

		const document = opened.session.document

		await waitFor(() => document.engine !== null)
		expect(building).toBe(paused)
		opened.session.close()
	})

	// A workbook with results open calculates again (TODAY(), or one the file lacks) has its engine built by the session,
	// which sends what it shows as a change and keeps it while the workbook is only viewed: the rules' tiles are patched.
	it.each([
		["a volatile formula", '<c r="C1"><f>TODAY()</f><v>1</v></c>'],
		["a formula without its result", '<c r="C1"><f>A1*2</f></c>']
	])("applies such rules in a workbook with %s, while it is only viewed", async (_label, formula) => {
		const { session, events, looks, tile } = await openWatched(
			sheet(
				`<row r="1"><c r="A1"><v>1</v></c>${formula}</row><row r="2"><c r="A2"><v>2.5</v></c></row>`,
				'<conditionalFormatting sqref="A1:A2"><cfRule type="expression" dxfId="0" priority="1"><formula>TRUNC($A1)=$A1</formula></cfRule></conditionalFormatting>'
			)
		)

		await tile()
		await waitFor(() => patched(events, looks, 0, 0) === 0xffc7ce)

		const last = lastPatch(events)

		expect(last).toBeDefined()
		expect(looks.of(last as SheetTile, 1, 0).fill).toBeUndefined()
		expect(events.some(event => event.type === "engine")).toBe(false)
		session.close()
	})

	// Built by a rule, the engine is built again once dropped (the workbook declared view-only): a tile asked for then is
	// patched with the rule applied.
	it("builds the engine again for such rules once it was dropped", async () => {
		const { session, events, looks, tile } = await openWatched(
			sheet(
				'<row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2"><v>2.5</v></c></row>',
				'<conditionalFormatting sqref="A1:A2"><cfRule type="expression" dxfId="0" priority="1"><formula>TRUNC($A1)=$A1</formula></cfRule></conditionalFormatting>'
			)
		)

		await settle()
		expect(looks.of(await tile(), 0, 0).fill).toBe(0xffc7ce)

		session.viewOnly()
		events.length = 0

		expect(looks.of(await tile(), 0, 0).fill).toBeUndefined()
		await waitFor(() => patched(events, looks, 0, 0) === 0xffc7ce)
		session.close()
	})

	// A build that fails is not tried again by every tile asking for the rule's engine (each a whole workbook's build),
	// nor reported building and failing again while the workbook is edited; an edit tries it again.
	it.each([
		["", false],
		['<c r="C1"><f>A1*2</f></c>', false],
		["", true],
		['<c r="C1"><f>A1*2</f></c>', true]
	])("tries a failed engine build once, not on every tile (%s, editing %s)", async (formula, editing) => {
		const calls: unknown[] = []
		const failing = (): never => {
			calls.push(null)

			throw new Error("build failed")
		}
		// A build at once and one in slices (a session given slicing) alike.
		const at = vi.spyOn(XlsxDocument.prototype, "buildEngine").mockImplementation(failing)
		const sliced = vi.spyOn(XlsxDocument.prototype, "buildEngineSliced").mockImplementation(() => Promise.resolve().then(failing))
		const builds = {
			mock: { calls },
			mockRestore: (): void => {
				at.mockRestore()
				sliced.mockRestore()
			}
		}

		try {
			const { session, events, tile } = await openWatched(
				sheet(
					`<row r="1"><c r="A1"><v>1</v></c>${formula}</row><row r="2"><c r="A2"><v>2.5</v></c></row>`,
					'<conditionalFormatting sqref="A1:A2"><cfRule type="expression" dxfId="0" priority="1"><formula>TRUNC($A1)=$A1</formula></cfRule></conditionalFormatting>'
				)
			)

			if (editing) await session.intent()

			await tile()
			await waitFor(() => builds.mock.calls.length > 0)
			await settle()

			const tried = builds.mock.calls.length
			const reported = events.filter(event => event.type === "engine").length

			for (let i = 0; i < 5; i++) {
				await tile()
				await settle()
			}

			expect(builds.mock.calls.length).toBe(tried)
			expect(events.filter(event => event.type === "engine").length).toBe(reported)

			if (formula === "" && !editing) {
				// Edited cells are tried with again, once (a workbook without formulas: the edit itself builds none).
				await session.intent()
				changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[1, 0, "3"]]) }))
				await tile()
				await settle()

				const again = builds.mock.calls.length

				expect(again).toBeGreaterThan(tried)

				await tile()
				await settle()
				expect(builds.mock.calls.length).toBe(again)
			}

			session.close()
		} finally {
			builds.mockRestore()
		}
	})

	// The tiles the client holds are sent again only for what waits for the engine: a build no rule needs sends none.
	it("sends no tile again when the engine is built and no rule waits for it", async () => {
		const { session, events, tile } = await openWatched(
			sheet(
				'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f><v>2</v></c></row>',
				'<conditionalFormatting sqref="A1:A2"><cfRule type="expression" dxfId="0" priority="1"><formula>$A1=1</formula></cfRule></conditionalFormatting>'
			)
		)

		await tile()
		await settle()
		events.length = 0
		await session.intent()
		await waitFor(() => events.some(event => event.type === "engine" && event.state === "ready"))
		await settle()

		expect(events.flatMap(event => (event.type === "change" ? event.change.patches : []))).toEqual([])
		session.close()
	})

	it("keeps a number format's colour over a rule's font colour, and draws a rule's borders", async () => {
		const { tile, looks, session } = await open({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1" s="2"><v>-4</v></c><c r="B1"><v>4</v></c></row></sheetData>' +
						'<conditionalFormatting sqref="A1:B1"><cfRule type="cellIs" dxfId="0" priority="1" operator="notEqual"><formula>0</formula></cfRule></conditionalFormatting>'
				}
			],
			styles: STYLES_WITH([
				'<dxf><font><color rgb="FF0000FF"/></font><border><bottom style="thick"><color rgb="FF00FF00"/></bottom></border></dxf>'
			])
				.replace(
					'<cellXfs count="2">',
					'<numFmts count="1"><numFmt numFmtId="164" formatCode="0;[Red]-0"/></numFmts><cellXfs count="3">'
				)
				.replace("</cellXfs>", '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>')
		})
		const first = await tile()

		expect(looks.of(first, 0, 0).color).toBe(0xff0000)
		expect(looks.of(first, 0, 1).color).toBe(0x0000ff)
		expect(looks.of(first, 0, 1).bottom).toEqual({ style: "thick", color: 0x00ff00 })
		session.close()
	})

	it("sends the tiles of rules reading a name again when the name changes, on undo and redo too", async () => {
		const formats = (formula: string): string =>
			`<conditionalFormatting sqref="A1:A2"><cfRule type="expression" dxfId="0" priority="1"><formula>${formula}</formula></cfRule></conditionalFormatting>`
		const named = (formula: string): Fixture => ({
			...sheet(column([7, 1]), formats(formula)),
			workbookTail: '<definedNames><definedName name="Limit">5</definedName></definedNames>'
		})
		const { session, tile, looks } = await open(named("A1&gt;Limit"))
		const held = async (change: Promise<SheetCommandResult>): Promise<number | undefined> => {
			const { patches, styles } = changeOf(await change)

			looks.add(styles)
			expect(patches.length).toBe(1)

			return looks.of(patches[0] as SheetTile, 0, 0).fill
		}

		expect(looks.of(await tile(), 0, 0).fill).toBe(0xffc7ce)
		expect(
			await held(
				session.command({
					type: "names.define",
					name: "Limit",
					scope: null,
					formula: "10",
					replaces: { name: "Limit", scope: null }
				})
			)
		).toBeUndefined()
		expect(await held(session.undo())).toBe(0xffc7ce)
		expect(await held(session.redo())).toBeUndefined()
		expect(await held(session.undo())).toBe(0xffc7ce)
		expect(await held(session.command({ type: "names.delete", names: [{ name: "Limit", scope: null }] }))).toBeUndefined()
		session.close()

		// A rule whose reads are known is left alone.
		const plain = await open(named("A1&gt;5"))

		await plain.tile()
		expect(changeOf(await plain.session.command({ type: "names.delete", names: [{ name: "Limit", scope: null }] })).patches).toEqual([])
		plain.session.close()
	})

	it("moves the formats with an inserted row", async () => {
		const {
			session,
			sheet: id,
			tile,
			looks
		} = await open(
			sheet(
				column([1, 7]),
				'<conditionalFormatting sqref="A1:A2"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>5</formula></cfRule></conditionalFormatting>'
			)
		)

		await tile()
		changeOf(await session.command({ type: "axis.insert", sheet: id, axis: "rows", at: 0, count: 1 }))

		const moved = await tile()

		expect(looks.of(moved, 2, 0).fill).toBe(0xffc7ce)
		expect(looks.of(moved, 1, 0).fill).toBeUndefined()
		session.close()
	})

	it("applies rules over a hostile number of ranges within a budget of rules times ranges", async () => {
		// 100,000 ranges (A1 A3 A5 ...) and 2,000 rules: past the budget, rules beyond it are not read.
		const sqref = Array.from({ length: 100_000 }, (_, i) => `A${String(i * 2 + 1)}`).join(" ")
		const rules = Array.from(
			{ length: 2_000 },
			(_, i) => `<cfRule type="expression" dxfId="0" priority="${String(i + 1)}"><formula>$B1=1</formula></cfRule>`
		).join("")
		const { tile, looks, session } = await open(
			sheet(
				'<row r="1"><c r="B1"><v>1</v></c></row><row r="3"><c r="B3"><v>0</v></c></row>',
				`<conditionalFormatting sqref="${sqref}">${rules}</conditionalFormatting>`
			)
		)
		const first = await tile()

		expect(looks.of(first, 0, 0).fill).toBe(0xffc7ce)
		expect(looks.of(first, 2, 0).fill).toBeUndefined()
		session.close()
	})

	it("keeps every rule over a few thousand ranges, and repaints what they read from around the ranges", async () => {
		// 3,000 ranges (A1 A3 ... A5999): more than a rule's reach is kept per range for.
		const sqref = Array.from({ length: 3_000 }, (_, i) => `A${String(i * 2 + 1)}`).join(" ")
		const {
			session,
			sheet: id,
			tile,
			looks
		} = await open(
			sheet(
				'<row r="1"><c r="A1"><v>0.5</v></c><c r="B1"><v>1</v></c><c r="D1"><v>1</v></c></row><row r="65"><c r="C65"><v>1</v></c></row>' +
					'<row r="67"><c r="B67"><v>0</v></c></row>',
				`<conditionalFormatting sqref="${sqref}">` +
					'<cfRule type="expression" dxfId="0" priority="1"><formula>$B1=1</formula></cfRule>' +
					'<cfRule type="expression" dxfId="1" priority="2"><formula>$C1=1</formula></cfRule>' +
					'<cfRule type="expression" dxfId="2" priority="3"><formula>$D1=1</formula></cfRule></conditionalFormatting>'
			)
		)
		const top = await tile(0, 0)
		const lower = await tile(1, 0)

		expect(looks.of(top, 0, 0)).toMatchObject({ bold: true, fill: 0xffc7ce })
		expect(tileEntry(top, 0, 0)?.text).toBe("50.0%")
		expect(looks.of(lower, 64, 0)).toMatchObject({ color: 0x006100, fill: 0xc6efce })
		expect(looks.of(lower, 66, 0).fill).toBeUndefined()

		const change = changeOf(await session.command({ type: "cells.set", sheet: id, cells: cells([[66, 1, "1"]]) }))
		const patched = change.patches.find(patch => patch.tileRow === 1)

		looks.add(change.styles)
		expect(patched).toBeDefined()
		expect(looks.of(patched as SheetTile, 66, 0).fill).toBe(0xffc7ce)
		session.close()
	})
})
