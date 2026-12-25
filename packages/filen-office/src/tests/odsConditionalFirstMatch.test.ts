import { describe, expect, it } from "vitest"
import { CF_NO_FORMAT } from "../core/sheet/cf/edit"
import { SheetConditionalFormats, type CfLook, type CfLookStatus } from "../core/sheet/cf/conditional"
import type { FormulaHost } from "../core/sheet/cf/formula/evaluate"
import type { Scalar } from "../core/sheet/cf/formula/values"
import { readConditionalFormats } from "../core/sheet/cf/rules"
import {
	CellFlag,
	SHEET_MAX_ROWS,
	type SheetCommand,
	type SheetOpened,
	type SheetRenderStyle,
	type SheetSessionApi,
	type SheetStyleAppend,
	type SheetTile
} from "../core/sheet/protocol"
import type { XlsxDxf } from "../core/xlsx/model/types"
import { inThreadSheetHost } from "../dom/sheet/host"
import { convertSheet } from "../core/ods/convert/index"
import { partText } from "./sheetChartFixtures"
import { odsBytes, table } from "./odsFixtures"
import { STYLES_WITH } from "./sheetCfFixtures"
import { IMMEDIATE, openFixture, savedBytes, tileEntry } from "./sheetSessionFixtures"

// An OpenDocument sheet's conditional formats as LibreOffice applies them: the first condition naming a style that
// holds on a cell, over all formats there, gives its style, even one that sets nothing; colour scales, data bars and
// icon sets apply beside it, a scale's colour over its fill. An xlsx sheet's rules that hold still combine.

const RED = 0xff0000
const GREEN = 0x00ff00
const BLUE = 0x0000ff

const STYLES =
	'<style:style style:name="Default" style:family="table-cell"/>' +
	'<style:style style:name="Bad" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties fo:background-color="#ff0000"/></style:style>' +
	'<style:style style:name="Good" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties fo:background-color="#00ff00"/></style:style>' +
	'<style:style style:name="Strong" style:family="table-cell" style:parent-style-name="Default"><style:text-properties fo:font-weight="bold" fo:color="#0000ff"/></style:style>'

// A condition, its formulas written for A1.
const condition = (style: string, value: string): string =>
	`<calcext:condition calcext:apply-style-name="${style}" calcext:value="${value}" calcext:base-cell-address="S.A1"/>`
const format = (range: string, rules: string): string =>
	`<calcext:conditional-format calcext:target-range-address="${range}">${rules}</calcext:conditional-format>`
const BAR =
	'<calcext:data-bar calcext:positive-color="#638ec6"><calcext:formatting-entry calcext:value="0" calcext:type="minimum"/><calcext:formatting-entry calcext:value="0" calcext:type="maximum"/></calcext:data-bar>'
const SCALE =
	'<calcext:color-scale><calcext:color-scale-entry calcext:value="0" calcext:type="minimum" calcext:color="#ffff00"/><calcext:color-scale-entry calcext:value="0" calcext:type="maximum" calcext:color="#00ffff"/></calcext:color-scale>'

const cell = (value: number | null): string =>
	value === null
		? "<table:table-cell/>"
		: `<table:table-cell office:value-type="float" office:value="${String(value)}"><text:p>${String(value)}</text:p></table:table-cell>`

// Column A's values from the first row, the formats over them.
function fileOf(values: readonly (number | null)[], formats: string) {
	const rows = values.map(value => `<table:table-row>${cell(value)}</table:table-row>`).join("")
	return odsBytes({
		styles: STYLES,
		body: table("S", `${rows}<calcext:conditional-formats>${formats}</calcext:conditional-formats>`)
	})
}

async function open(values: readonly (number | null)[], formats: string) {
	const result = await inThreadSheetHost().open(fileOf(values, formats), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind === "failed" ? result.message : result.kind)

	return result
}

// The render styles a session has sent, by session: each is sent once.
const sent = new WeakMap<SheetSessionApi, SheetRenderStyle[]>()

function add({ session, info }: SheetOpened, append: SheetStyleAppend | undefined): SheetRenderStyle[] {
	const styles = sent.get(session) ?? []

	for (const more of styles.length === 0 ? [info.styles, append] : [append])
		more?.styles.forEach((style, k) => {
			styles[more.from + k] = style
		})

	sent.set(session, styles)

	return styles
}

async function ok(opened: SheetOpened, command: SheetCommand): Promise<void> {
	const result = await opened.session.command(command)

	if (!result.ok) throw new Error(`${command.type}: ${JSON.stringify(result.refusal)}`)

	add(opened, result.change.styles)
}

// What column A's cells show of the looks under test, and whether each has a data bar.
async function shown(opened: SheetOpened, rows: number) {
	const sheet = opened.info.sheets[0]?.id ?? 0

	await opened.session.layout(sheet)

	const { tiles, styles: append } = await opened.session.tiles(sheet, Uint32Array.of(0, 0))
	const styles = add(opened, append)

	return Array.from({ length: rows }, (_, row) => {
		const entry = tileEntry(tiles[0] as SheetTile, row, 0)
		const style = styles[entry?.style ?? 0] ?? {}

		return {
			fill: style.fill ?? null,
			bold: style.bold === true,
			color: style.color ?? null,
			bar: ((entry?.flags ?? 0) & CellFlag.CF_BAR) !== 0
		}
	})
}

const PLAIN = { fill: null, bold: false, color: null, bar: false }

describe("ODS conditional formats", () => {
	it("give a cell the first style that holds, one that sets nothing too", async () => {
		const opened = await open(
			[null, 5, 95],
			format("S.A1:S.A3", condition("Default", "formula-is(ISBLANK([.A1]))") + condition("Bad", "&lt;10"))
		)

		expect(await shown(opened, 3)).toEqual([PLAIN, { ...PLAIN, fill: RED }, PLAIN])
		opened.session.close()
	})

	it("do not combine the styles of one format's conditions", async () => {
		const opened = await open([95, 60, 5], format("S.A1:S.A3", condition("Good", "&gt;=90") + condition("Strong", "&gt;=50")))

		expect(await shown(opened, 3)).toEqual([{ ...PLAIN, fill: GREEN }, { ...PLAIN, bold: true, color: BLUE }, PLAIN])
		opened.session.close()
	})

	it("do not combine the styles of formats over the same cells", async () => {
		const opened = await open(
			[95, 60, 95],
			format("S.A1:S.A2", condition("Strong", "&gt;=50")) + format("S.A1:S.A3", condition("Good", "&gt;=90"))
		)

		expect(await shown(opened, 3)).toEqual([
			{ ...PLAIN, bold: true, color: BLUE },
			{ ...PLAIN, bold: true, color: BLUE },
			{ ...PLAIN, fill: GREEN }
		])
		opened.session.close()
	})

	it("draw a data bar and a colour scale beside a condition that held, in its format and in a later one", async () => {
		const same = await open([95, 60, 5], format("S.A1:S.A3", condition("Good", "&gt;=90") + BAR + condition("Strong", "&gt;=50")))

		expect(await shown(same, 3)).toEqual([
			{ ...PLAIN, fill: GREEN, bar: true },
			{ ...PLAIN, bold: true, color: BLUE, bar: true },
			{ ...PLAIN, bar: true }
		])
		same.session.close()

		const later = await open([95, 5], format("S.A1:S.A2", condition("Default", "&gt;=90")) + format("S.A1:S.A2", BAR + SCALE))

		expect(await shown(later, 2)).toEqual([
			{ ...PLAIN, fill: 0x00ffff, bar: true },
			{ ...PLAIN, fill: 0xffff00, bar: true }
		])
		later.session.close()
	})

	it("fill a cell by its colour scale rather than the style that held, whichever comes first", async () => {
		const good = condition("Good", "&gt;=60")
		const colors = [
			{ ...PLAIN, fill: 0x00ffff },
			{ ...PLAIN, fill: 0xffff00 }
		]

		for (const formats of [
			format("S.A1:S.A2", good + SCALE),
			format("S.A1:S.A2", SCALE + good),
			format("S.A1:S.A2", good) + format("S.A1:S.A2", SCALE),
			format("S.A1:S.A2", SCALE) + format("S.A1:S.A2", good)
		]) {
			const opened = await open([95, 5], formats)

			expect(await shown(opened, 2)).toEqual(colors)
			opened.session.close()
		}
	})

	it("pass over a condition naming no style, in its format and in an earlier one", async () => {
		const unstyled = '<calcext:condition calcext:value="&gt;=90" calcext:base-cell-address="S.A1"/>'
		const strong = { ...PLAIN, bold: true, color: BLUE }

		for (const formats of [unstyled, condition("", "&gt;=90")].flatMap(none => [
			format("S.A1:S.A2", none + condition("Strong", "&gt;=50")),
			format("S.A1:S.A2", none) + format("S.A1:S.A2", condition("Strong", "&gt;=50"))
		])) {
			const opened = await open([95, 60], formats)

			expect(await shown(opened, 2)).toEqual([strong, strong])
			opened.session.close()
		}
	})

	it("write a condition naming no style again without one, and convert it to a rule without a look", async () => {
		const bytes = fileOf([95, 60, 5], format("S.A1:S.A3", condition("", "&gt;=90") + condition("Default", "&gt;=50")))
		const result = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(result.kind)

		await ok(result, {
			type: "conditionalFormat.clear",
			sheet: result.info.sheets[0]?.id ?? 0,
			ranges: [{ startRow: 2, startCol: 0, endRow: 2, endCol: 0 }]
		})

		const content = partText(await savedBytes(result.session), "content.xml")

		expect(content).toContain('calcext:apply-style-name="" calcext:value=">=90"')
		expect(content).toContain('calcext:apply-style-name="Default" calcext:value=">=50"')
		result.session.close()

		const converted = await convertSheet(bytes, "ods", "xlsx")

		if (!converted.ok) throw new Error(converted.message)

		const written = partText(converted.bytes, "xl/worksheets/sheet1.xml")

		expect(written).toMatch(/<cfRule type="cellIs" priority="1" operator="greaterThanOrEqual">/)
	})

	it("read a rule added in the session the same way, as the saved file shows it", async () => {
		const opened = await open([95, 60], format("S.A1:S.A2", condition("Strong", "&gt;=50")))
		const sheet = opened.info.sheets[0]?.id ?? 0
		const expected = [
			{ ...PLAIN, fill: RED },
			{ ...PLAIN, bold: true, color: BLUE }
		]

		await ok(opened, {
			type: "conditionalFormat.add",
			sheet,
			ranges: [{ startRow: 0, startCol: 0, endRow: 1, endCol: 0 }],
			rule: { kind: "cellIs", operator: "greaterThan", value1: "90", value2: "", format: { ...CF_NO_FORMAT, fill: RED } }
		})
		expect(await shown(opened, 2)).toEqual(expected)

		const again = await inThreadSheetHost().open(await savedBytes(opened.session), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (again.kind !== "opened") throw new Error(again.kind)

		expect(await shown(again, 2)).toEqual(expected)
		opened.session.close()
		again.session.close()
	})

	it("sort and filter by the colours the cells show", async () => {
		const opened = await open(
			[1, 95, null, 60, 5],
			format(
				"S.A1:S.A5",
				condition("Default", "formula-is(ISBLANK([.A1]))") + condition("Strong", "&gt;=90") + condition("Bad", "&gt;=0")
			)
		)
		const sheet = opened.info.sheets[0]?.id ?? 0
		const range = { startRow: 0, startCol: 0, endRow: 4, endCol: 0 }

		await ok(opened, { type: "filter.toggle", sheet, range, active: { row: 0, col: 0 } })

		const values = await opened.session.query("filter.values", { sheet, row: 0, col: 0, limit: 100 })

		expect(new Set(values?.looks.fills)).toEqual(new Set([RED, null]))
		await ok(opened, { type: "filter.toggle", sheet, range, active: { row: 0, col: 0 } })
		await ok(opened, {
			type: "sort.apply",
			sheet,
			range,
			orientation: "rows",
			header: true,
			caseSensitive: false,
			keys: [{ index: 0, descending: false, by: { kind: "cellColor", color: RED } }]
		})

		const { tiles } = await opened.session.tiles(sheet, Uint32Array.of(0, 0))

		expect([1, 2, 3].map(row => tileEntry(tiles[0] as SheetTile, row, 0)?.text)).toEqual(["60", "5", "95"])
		opened.session.close()
	})
})

describe("xlsx conditional formats", () => {
	it("still combine what the rules that hold set", async () => {
		const opened = await openFixture({
			sheets: [
				{
					name: "S",
					body:
						'<sheetData><row r="1"><c r="A1"><v>95</v></c></row></sheetData>' +
						'<conditionalFormatting sqref="A1"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThanOrEqual"><formula>90</formula></cfRule><cfRule type="cellIs" dxfId="1" priority="2" operator="greaterThanOrEqual"><formula>50</formula></cfRule></conditionalFormatting>'
				}
			],
			styles: STYLES_WITH([
				'<dxf><fill><patternFill><bgColor rgb="FF00FF00"/></patternFill></fill></dxf>',
				'<dxf><font><b/><color rgb="FF0000FF"/></font></dxf>'
			])
		})

		expect(await shown(opened, 1)).toEqual([{ fill: GREEN, bold: true, color: BLUE, bar: false }])
		opened.session.close()
	})
})

describe("rules evaluated with the first match only", () => {
	const HELD = 4
	const value = (row: number, col: number): Scalar => (col === 0 && row < HELD ? row + 1 : null)
	const host: FormulaHost = {
		value: (_sheet, row, col) => value(row, col),
		forEach(ref, visit) {
			for (let row = ref.startRow; row <= Math.min(ref.endRow, HELD - 1); row++) if (ref.startCol === 0) visit(row, 0, row + 1)
		},
		extent: () => ({ rows: HELD, cols: 1 }),
		spill: () => null,
		sheetByName: () => null,
		definedName: () => null,
		today: () => 45_000,
		now: () => 45_000.5,
		date1904: false
	}
	const dxfs: XlsxDxf[] = [
		{},
		{ fill: { kind: "pattern", pattern: "solid", bg: { argb: 0xffff0000 } } },
		{ font: { bold: true } },
		{ numFmt: { id: 170, code: "0.00" } }
	]
	const rule = (priority: number, dxf: number, formula: string): string =>
		`<cfRule type="expression" priority="${String(priority)}" dxfId="${String(dxf)}"><formula>${formula}</formula></cfRule>`
	const scaleTo = (type: string, val: string): string =>
		`<cfRule type="colorScale" priority="8"><colorScale><cfvo type="${type}" val="${val}"/><cfvo type="num" val="1"/><color rgb="FF0000FF"/><color rgb="FF0000FF"/></colorScale></cfRule>`
	const scale =
		'<cfRule type="colorScale" priority="9"><colorScale><cfvo type="num" val="0"/><cfvo type="num" val="1"/><color rgb="FF000000"/><color rgb="FF000000"/></colorScale></cfRule>'
	const of = (rules: string, firstMatch = true): SheetConditionalFormats =>
		new SheetConditionalFormats(
			1,
			readConditionalFormats([`<conditionalFormatting sqref="A:A">${rules}</conditionalFormatting>`], null, dxfs),
			host,
			null,
			firstMatch
		)
	const lookOf = (formats: SheetConditionalFormats, status: CfLookStatus): CfLook | null => {
		const rules = formats.rulesOn({ startRow: 0, startCol: 0, endRow: 0, endCol: 0 })

		return formats.look(
			rules,
			rules.map(() => Uint8Array.of(1)),
			0,
			1,
			0,
			0,
			color => (color?.argb ?? 0) & 0xffffff,
			false,
			status
		)
	}
	// Calculated by no engine here.
	const UNKNOWN = 'CELL("row",A1)=1'

	it("leaves later styles undecided below a rule not calculated, but not a scale", () => {
		const status = { undecided: false }

		expect(lookOf(of(rule(1, 2, UNKNOWN) + rule(2, 1, "TRUE")), status)).toBeNull()
		expect(status.undecided).toBe(true)
		expect(lookOf(of(rule(1, 1, UNKNOWN) + rule(2, 1, "TRUE") + scale), status)?.fill).toEqual({ kind: "solid", rgb: 0 })
		expect(lookOf(of(rule(1, 2, UNKNOWN) + rule(2, 1, "TRUE"), false), status)?.fill).toMatchObject({ kind: "dxf" })
		expect(lookOf(of(rule(1, 1, UNKNOWN) + scale, false), status)?.fill ?? null).toBeNull()
	})

	it("fills a cell by the first of its scales, leaving the fill undecided below one not calculated", () => {
		const status = { undecided: false }

		expect(lookOf(of(rule(1, 1, "TRUE") + scaleTo("num", "0") + scale), status)?.fill).toEqual({ kind: "solid", rgb: 0x0000ff })
		expect(status.undecided).toBe(false)
		expect(lookOf(of(scaleTo("formula", "CELL(&quot;row&quot;,A1)") + scale), status)?.fill ?? null).toBeNull()
		expect(status.undecided).toBe(true)
		expect(lookOf(of(rule(1, 1, "TRUE") + scaleTo("formula", "CELL(&quot;row&quot;,A1)")), status)?.fill ?? null).toBeNull()
	})

	it("does not read an unknown rule below the one that held", () => {
		const status = { undecided: false }

		expect(lookOf(of(rule(1, 1, "TRUE") + rule(2, 2, UNKNOWN)), status)?.fill).toMatchObject({ kind: "dxf" })
		expect(status.undecided).toBe(false)
	})

	it("passes over a rule without a style, whether it can be calculated or not", () => {
		const status = { undecided: false }
		const unstyled = (formula: string): string =>
			`<cfRule type="expression" priority="1" dxfId="-1"><formula>${formula}</formula></cfRule>`

		for (const formula of ["TRUE", UNKNOWN])
			expect(lookOf(of(unstyled(formula) + rule(2, 1, "TRUE")), status)?.fill).toMatchObject({ kind: "dxf" })

		expect(status.undecided).toBe(false)
	})

	it("leaves later styles out while a rule's statistics are not read", () => {
		const top = '<cfRule type="top10" priority="1" dxfId="2" rank="1"/>'
		const status = { undecided: false }
		const waiting = of(top + rule(2, 1, "TRUE"))

		waiting.warming = true
		expect(lookOf(waiting, status)).toBeNull()
		expect(status.undecided).toBe(true)

		waiting.warming = false
		expect(lookOf(waiting, { undecided: false })?.fill).toMatchObject({ kind: "dxf" })
	})

	it("gives number formats by the first style that holds, whatever that style sets", () => {
		const formatted = (rules: string): (string | null)[] => {
			const found: (string | null)[] = Array.from({ length: HELD }, () => null)

			of(rules).formatsOver(
				{ startRow: 0, startCol: 0, endRow: HELD - 1, endCol: 0 },
				value,
				() => false,
				(row, _col, look) => {
					found[row] = look.numFmt
				}
			)

			return found
		}
		const format = rule(3, 3, "A1&gt;1")

		expect(formatted(format)).toEqual([null, "0.00", "0.00", "0.00"])
		// A style of no formats, one of a font, one naming none, and one not calculated here.
		expect(formatted(rule(1, 0, "A1=2") + rule(2, 2, "A1=3") + format)).toEqual([null, null, null, "0.00"])
		expect(formatted(rule(1, -1, "A1=2") + format)).toEqual([null, "0.00", "0.00", "0.00"])
		expect(formatted(rule(1, 2, UNKNOWN) + format)).toEqual([null, null, null, null])
		expect(formatted(scale + rule(1, 2, "TRUE"))).toEqual([null, null, null, null])
	})

	it("reads the blank rows of a column alike", () => {
		const fills: [number, number, boolean][] = []
		const decided = of(rule(1, 0, "ISBLANK(A1)") + rule(2, 1, "A1&lt;3")).looksOver(
			{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: 0 },
			value,
			HELD,
			() => 0,
			false,
			(row, _col, look, rows) => {
				fills.push([row, rows, look.fill !== null])
			}
		)

		expect(decided).toBe(true)
		expect(fills).toEqual([
			[0, 1, true],
			[1, 1, true],
			[HELD, SHEET_MAX_ROWS - HELD, false]
		])
	})
})
