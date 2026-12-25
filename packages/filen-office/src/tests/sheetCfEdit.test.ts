import { describe, expect, it } from "vitest"
import type {
	SheetCommandResult,
	SheetLocale,
	SheetRange,
	SheetRenderStyle,
	SheetSessionSettings,
	SheetStyleAppend,
	SheetTile
} from "../core/sheet/protocol"
import { CF_NO_FORMAT, cfAppliesTo, parseCfAppliesTo, type SheetCfFormat, type SheetCfRuleSpec } from "../core/sheet/cf/edit"
import { readConditionalFormats } from "../core/sheet/cf/rules"
import { inThreadSheetHost } from "../dom/sheet/host"
import { IMMEDIATE, STYLES_WITH, tileEntry } from "./sheetCfFixtures"
import { savedBytes } from "./sheetSessionFixtures"
import { buildFixture, parts, type Fixture } from "./xlsxWriteFixtures"
import { budget, cpuMs } from "./timing"

// Conditional formats added, cleared and managed in a session: the sections written (2007 rules, a data bar's Excel
// 2010 half), priorities, ranges cut and moved, edits undone, and the rules as the Rules Manager lists them.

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

async function open(fixture: Fixture | Uint8Array, settings: SheetSessionSettings = {}) {
	const result = await inThreadSheetHost().open(
		fixture instanceof Uint8Array ? fixture : buildFixture(fixture),
		{ kind: "xlsx", slicing: IMMEDIATE, settings },
		() => undefined
	)

	if (result.kind !== "opened") throw new Error(result.kind)

	const sheet = result.info.sheets[0]?.id ?? 0
	const looks = new Looks()

	looks.add(result.info.styles)
	await result.session.layout(sheet)

	const tile = async (): Promise<SheetTile> => {
		await new Promise(resolve => setTimeout(resolve, 0))

		const { tiles, styles } = await result.session.tiles(sheet, Uint32Array.of(0, 0))

		looks.add(styles)

		return tiles[0] as SheetTile
	}

	return { session: result.session, sheet, looks, tile }
}

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} ${result.refusal.detail ?? ""}`)
}

function range(startRow: number, startCol: number, endRow: number, endCol: number): SheetRange {
	return { startRow, startCol, endRow, endCol }
}

const X14 =
	'xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"'
const RED =
	'<dxf><font><color rgb="FF9C0006"/></font><fill><patternFill><bgColor rgb="FFFFC7CE"/></patternFill></fill><numFmt numFmtId="164" formatCode="0.0"/></dxf>'
const LIGHT_RED: SheetCfFormat = { ...CF_NO_FORMAT, color: 0x9c0006, fill: 0xffc7ce }

function column(values: readonly number[]): string {
	return values.map((value, i) => `<row r="${String(i + 1)}"><c r="A${String(i + 1)}"><v>${String(value)}</v></c></row>`).join("")
}

// A sheet with values in A1:A5, one rule over them and a validation in the extLst (which edits must keep).
const FORMATTED: Fixture = {
	styles: STYLES_WITH([RED]),
	sheets: [
		{
			name: "One",
			body:
				`<sheetData>${column([1, 5, 9, 2, 7])}</sheetData>` +
				'<conditionalFormatting sqref="A1:A5"><cfRule type="expression" dxfId="0" priority="1"><formula>A1&gt;6</formula></cfRule></conditionalFormatting>' +
				`<extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}" ${X14}><x14:dataValidations count="1"><x14:dataValidation type="list">` +
				"<x14:formula1><xm:f>$B$1:$B$2</xm:f></x14:formula1><xm:sqref>C1</xm:sqref></x14:dataValidation></x14:dataValidations></ext></extLst>"
		}
	]
}

const GREATER: SheetCfRuleSpec = { kind: "cellIs", operator: "greaterThan", value1: "4", value2: "", format: LIGHT_RED }

async function sheetXml(session: Awaited<ReturnType<typeof open>>["session"]): Promise<string> {
	return parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""
}

describe("conditional formats edited in a session", () => {
	it("adds a highlighting rule first by priority, with a dxf of its own, and shows it", async () => {
		const { session, sheet, tile, looks } = await open(FORMATTED)

		ok(await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 0, 4, 0)], rule: GREATER }))

		const xml = await sheetXml(session)

		expect(xml).toMatch(/<cfRule type="cellIs" dxfId="1" priority="1" operator="greaterThan"><formula>4<\/formula><\/cfRule>/u)
		expect(xml).toContain('<cfRule type="expression" dxfId="0" priority="2">')
		// The validation in the extLst is kept as it was.
		expect(xml).toContain('<x14:dataValidation type="list">')

		const shown = await tile()

		expect(looks.of(shown, 1, 0).fill).toBe(0xffc7ce)
		expect(looks.of(shown, 0, 0).fill).toBeUndefined()
		session.close()
	})

	it("writes text, dates, duplicates, top and average rules as Excel does, and reads them back", async () => {
		const { session, sheet } = await open(FORMATTED)
		const ranges = [range(0, 1, 9, 1)]
		const rules: SheetCfRuleSpec[] = [
			{ kind: "text", operator: "beginsWith", text: 'a"b', format: LIGHT_RED },
			{ kind: "timePeriod", period: "last7Days", format: LIGHT_RED },
			{ kind: "duplicates", unique: false, format: LIGHT_RED },
			{ kind: "top10", bottom: true, percent: true, rank: 15, format: LIGHT_RED },
			{ kind: "average", above: false, equal: true, stdDev: 1, format: LIGHT_RED },
			{ kind: "blanks", not: true, format: LIGHT_RED },
			{ kind: "expression", formula: "=B1>$A$1", format: LIGHT_RED },
			{ kind: "cellIs", operator: "between", value1: "low", value2: "=$A$1", format: LIGHT_RED }
		]

		for (const rule of rules) ok(await session.command({ type: "conditionalFormat.add", sheet, ranges, rule }))

		const xml = await sheetXml(session)

		expect(xml).toContain(
			'type="beginsWith" dxfId="1" priority="8" operator="beginsWith" text="a&quot;b"><formula>LEFT(B1,LEN("a""b"))="a""b"</formula>'
		)
		expect(xml).toContain(
			'type="timePeriod" dxfId="1" priority="7" timePeriod="last7Days"><formula>AND(TODAY()-FLOOR(B1,1)&lt;=6,FLOOR(B1,1)&lt;=TODAY())</formula>'
		)
		expect(xml).toContain('type="top10" dxfId="1" priority="5" percent="1" bottom="1" rank="15"/>')
		expect(xml).toContain('type="aboveAverage" dxfId="1" priority="4" aboveAverage="0" equalAverage="1" stdDev="1"/>')
		expect(xml).toContain('<formula>"low"</formula><formula>$A$1</formula>')

		const listed = await session.query("conditionalFormat.rules", { sheet })

		expect(listed?.rules.map(rule => rule.rule)).toEqual([
			...[...rules].reverse(),
			{ kind: "expression", formula: "=A1>6", format: LIGHT_RED }
		])
		session.close()
	})

	it("types formulas for the active cell and writes them for the ranges' first cell", async () => {
		const { session, sheet } = await open(FORMATTED)

		ok(
			await session.command({
				type: "conditionalFormat.add",
				sheet,
				ranges: [range(2, 3, 5, 4)],
				rule: { kind: "expression", formula: "=E5>0", format: LIGHT_RED },
				at: { row: 4, col: 4 }
			})
		)
		expect(await sheetXml(session)).toContain(
			'<conditionalFormatting sqref="D3:E6"><cfRule type="expression" dxfId="1" priority="1"><formula>D3&gt;0</formula>'
		)
		expect((await session.query("conditionalFormat.rules", { sheet, at: { row: 4, col: 4 } }))?.rules[0]?.rule).toMatchObject({
			formula: "=E5>0"
		})
		session.close()
	})

	it("writes and lists formulas round the grid's edge for cells past it", async () => {
		const { session, sheet, tile, looks } = await open(FORMATTED)
		const ranges = [range(0, 0, 4, 0)]

		ok(
			await session.command({
				type: "conditionalFormat.add",
				sheet,
				ranges,
				rule: { kind: "expression", formula: "=A5>A4", format: LIGHT_RED },
				at: { row: 4, col: 0 }
			})
		)
		expect(await sheetXml(session)).toContain("<formula>A1&gt;A1048576</formula>")

		const shown = await tile()

		// 1, 5, 9, 2, 7: more than the cell above.
		expect([1, 2, 3, 4].map(row => looks.of(shown, row, 0).fill)).toEqual([0xffc7ce, 0xffc7ce, undefined, 0xffc7ce])

		// Listed for another cell and saved from there, only its format changed, it reads the same cells.
		const listed = async (row: number) => (await session.query("conditionalFormat.rules", { sheet, at: { row, col: 0 } }))?.rules ?? []
		const rules = await listed(4)

		expect(rules[0]?.rule).toMatchObject({ formula: "=A5>A4" })
		expect((await listed(0))[0]?.rule).toMatchObject({ formula: "=A1>A1048576" })
		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				rules: rules.map(({ id, ranges: over, stopIfTrue, rule }, i) => ({
					id,
					ranges: over,
					stopIfTrue,
					rule: i === 0 && rule?.kind === "expression" ? { ...rule, format: { ...LIGHT_RED, bold: true } } : null
				})),
				at: { row: 4, col: 0 }
			})
		)
		expect(await sheetXml(session)).toContain("<formula>A1&gt;A1048576</formula>")

		// Its first cell cleared, it is written for the next one.
		ok(await session.command({ type: "conditionalFormat.clear", sheet, ranges: [range(0, 0, 0, 0)] }))
		expect(await sheetXml(session)).toContain("<formula>A2&gt;A1</formula>")
		session.close()
	})

	it("reads no fill where a format names none, and none is written back", async () => {
		const none = '<dxf><font><b/></font><fill><patternFill patternType="none"><bgColor auto="1"/></patternFill></fill></dxf>'
		const { session, sheet } = await open({ ...FORMATTED, styles: STYLES_WITH([none]) })

		expect((await session.query("conditionalFormat.rules", { sheet }))?.rules[0]?.format).toEqual({ ...CF_NO_FORMAT, bold: true })
		session.close()
	})

	it("writes a data bar with its Excel 2010 half, a colour scale and an icon set, and reads them back", async () => {
		const { session, sheet, tile } = await open(FORMATTED)
		const ranges = [range(0, 0, 4, 0)]
		const auto = { kind: "auto", value: "", gte: true } as const
		const bar: SheetCfRuleSpec = { kind: "dataBar", color: 0x638ec6, gradient: false, min: auto, max: auto, showValue: true }
		const scale: SheetCfRuleSpec = {
			kind: "colorScale",
			points: [
				{ threshold: { kind: "min", value: "", gte: true }, color: 0xf8696b },
				{ threshold: { kind: "percentile", value: "50", gte: true }, color: 0xffeb84 },
				{ threshold: { kind: "max", value: "", gte: true }, color: 0x63be7b }
			]
		}
		const icons: SheetCfRuleSpec = {
			kind: "iconSet",
			set: "3Arrows",
			reverse: false,
			showValue: true,
			thresholds: [
				{ kind: "percent", value: "33", gte: true },
				{ kind: "percent", value: "67", gte: false }
			]
		}

		for (const rule of [scale, icons, bar]) ok(await session.command({ type: "conditionalFormat.add", sheet, ranges, rule }))

		const bytes = await savedBytes(session)
		const xml = parts(bytes)["xl/worksheets/sheet1.xml"] ?? ""
		const id = /<x14:id>(\{[^}]+\})<\/x14:id>/u.exec(xml)?.[1] ?? "none"

		expect(xml).toContain(`<x14:cfRule type="dataBar" id="${id}"><x14:dataBar minLength="0" maxLength="100" gradient="0">`)
		expect(xml).toContain(
			'<iconSet iconSet="3Arrows"><cfvo type="percent" val="0"/><cfvo type="percent" val="33"/><cfvo type="percent" val="67" gte="0"/></iconSet>'
		)
		// The validation's extension stays beside the new one.
		expect(xml).toContain("{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}")

		const shown = await tile()

		expect(shown.layers?.cfBars?.entries.length).toBe(5)
		expect(shown.layers?.cfIcons?.entries.length).toBe(5)
		session.close()

		const reopened = await open(bytes)
		const listed = (await reopened.session.query("conditionalFormat.rules", { sheet: reopened.sheet }))?.rules ?? []

		expect(listed.map(rule => rule.rule)).toEqual([bar, icons, scale, { kind: "expression", formula: "=A1>6", format: LIGHT_RED }])
		reopened.session.close()
	})

	it("clears rules from cells, moving formulas with the ranges' first cell, and from the whole sheet", async () => {
		const { session, sheet } = await open(FORMATTED)
		const auto = { kind: "auto", value: "", gte: true } as const

		ok(
			await session.command({
				type: "conditionalFormat.add",
				sheet,
				ranges: [range(0, 0, 4, 0)],
				rule: { kind: "dataBar", color: 0xff0000, gradient: true, min: auto, max: auto, showValue: true }
			})
		)
		ok(await session.command({ type: "conditionalFormat.clear", sheet, ranges: [range(0, 0, 1, 0)] }))

		let xml = await sheetXml(session)

		expect(xml).toContain(
			'<conditionalFormatting sqref="A3:A5"><cfRule type="expression" dxfId="0" priority="2"><formula>A3&gt;6</formula>'
		)
		expect(xml).toContain("<xm:sqref>A3:A5</xm:sqref>")

		ok(await session.command({ type: "conditionalFormat.clear", sheet, ranges: null }))
		xml = await sheetXml(session)

		expect(xml).not.toContain("conditionalFormatting")
		expect(xml).toContain("{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}")
		expect(xml).not.toContain("{78C0D931")

		ok(await session.undo())
		ok(await session.undo())
		expect(await sheetXml(session)).toContain('<conditionalFormatting sqref="A1:A5">')
		session.close()
	})

	it("draws again the cells a partly cleared rule keeps, which a scale works out over its whole range", async () => {
		const values = Array.from({ length: 70 }, (_, i) => i + 1)
		const { session, sheet } = await open({ sheets: [{ name: "One", body: `<sheetData>${column(values)}</sheetData>` }] })
		const scale: SheetCfRuleSpec = {
			kind: "colorScale",
			points: [
				{ threshold: { kind: "min", value: "", gte: true }, color: 0xf8696b },
				{ threshold: { kind: "max", value: "", gte: true }, color: 0x63be7b }
			]
		}

		ok(await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 0, 69, 0)], rule: scale }))
		// Both tiles of A1:A70 held, so a change to either comes back as a patch.
		await session.tiles(sheet, Uint32Array.of(0, 0, 1, 0))

		const result = await session.command({ type: "conditionalFormat.clear", sheet, ranges: [range(0, 0, 2, 0)] })

		if (!result.ok) throw new Error(result.refusal.reason)

		expect(result.change.patches.map(patch => patch.tileRow).sort()).toEqual([0, 1])
		session.close()
	})

	it("reorders, edits, moves and deletes rules as the Rules Manager leaves them", async () => {
		const { session, sheet } = await open(FORMATTED)

		ok(await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 0, 4, 0)], rule: GREATER }))

		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []
		const [greater, expression] = listed

		expect(listed.map(rule => rule.type)).toEqual(["cellIs", "expression"])
		if (greater === undefined || expression === undefined) throw new Error("rules")

		// The expression first and stopping, over other cells, its look unchanged (its dxf, number format and all, kept);
		// the cell rule edited; a new rule last.
		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				rules: [
					{
						id: expression.id,
						ranges: [range(0, 0, 9, 0)],
						stopIfTrue: true,
						rule: { kind: "expression", formula: "=A1>7", format: LIGHT_RED }
					},
					{ id: greater.id, ranges: greater.ranges, stopIfTrue: false, rule: { ...GREATER, value1: "8" } },
					{ id: null, ranges: [range(0, 2, 0, 2)], stopIfTrue: false, rule: { kind: "errors", not: false, format: CF_NO_FORMAT } }
				]
			})
		)

		let xml = await sheetXml(session)

		expect(xml).toContain(
			'<conditionalFormatting sqref="A1:A5"><cfRule type="cellIs" dxfId="1" priority="2" operator="greaterThan"><formula>8</formula>'
		)
		expect(xml).toContain(
			'<conditionalFormatting sqref="A1:A10"><cfRule type="expression" dxfId="0" priority="1" stopIfTrue="1"><formula>A1&gt;7</formula>'
		)
		expect(xml).toContain(
			'<conditionalFormatting sqref="C1"><cfRule type="containsErrors" dxfId="2" priority="3"><formula>ISERROR(C1)</formula>'
		)

		const now = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []

		expect(now.map(rule => [rule.type, rule.stopIfTrue])).toEqual([
			["expression", true],
			["cellIs", false],
			["containsErrors", false]
		])

		// Only the error rule left.
		const last = now[2]

		if (last === undefined) throw new Error("rule")

		ok(await session.command({ type: "conditionalFormat.manage", sheet, rules: [{ ...last, rule: null }] }))
		xml = await sheetXml(session)
		expect(xml.match(/<cfRule /gu)?.length).toBe(1)
		expect(xml).toContain('<cfRule type="containsErrors" dxfId="2" priority="1">')
		session.close()
	})

	it("keeps a rule's bytes and its block's while only others change, and lists unreadable rules without editing them", async () => {
		const unknown = '<cfRule type="somethingNew" priority="2" dxfId="0"/>'
		const iconX14 =
			`<extLst><ext uri="{78C0D931-6437-407D-A8EE-F0AAD7539E65}" ${X14}><x14:conditionalFormattings><x14:conditionalFormatting>` +
			'<x14:cfRule type="iconSet" priority="3" id="{11111111-2222-3333-4444-555555555555}"><x14:iconSet iconSet="3Stars"><x14:cfvo type="percent"><xm:f>0</xm:f></x14:cfvo>' +
			'<x14:cfvo type="percent"><xm:f>33</xm:f></x14:cfvo><x14:cfvo type="percent"><xm:f>67</xm:f></x14:cfvo></x14:iconSet></x14:cfRule><xm:sqref>B1:B5</xm:sqref>' +
			"</x14:conditionalFormatting></x14:conditionalFormattings></ext></extLst>"
		const { session, sheet } = await open({
			styles: STYLES_WITH([RED]),
			sheets: [
				{
					name: "One",
					body:
						`<sheetData>${column([1, 2])}</sheetData>` +
						`<conditionalFormatting sqref="A1:A5"><cfRule type="expression" dxfId="0" priority="1"><formula>A1&gt;6</formula></cfRule>${unknown}</conditionalFormatting>` +
						iconX14
				}
			]
		})
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []

		expect(listed.map(rule => [rule.type, rule.rule === null])).toEqual([
			["expression", false],
			[null, true],
			["iconSet", true]
		])

		// The x14 icon set to the top, the others after it.
		const [expression, other, stars] = listed

		if (expression === undefined || other === undefined || stars === undefined) throw new Error("rules")

		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				rules: [stars, expression, other].map(rule => ({
					id: rule.id,
					ranges: rule.ranges,
					stopIfTrue: rule.stopIfTrue,
					rule: null
				}))
			})
		)

		const xml = await sheetXml(session)

		expect(xml).toContain('<x14:cfRule type="iconSet" priority="1" id="{11111111-2222-3333-4444-555555555555}">')
		expect(xml).toContain('<cfRule type="somethingNew" priority="3" dxfId="0"/>')
		session.close()
	})

	it("refuses what the file cannot hold, and on a protected sheet", async () => {
		const { session, sheet } = await open(FORMATTED)
		const refusal = async (rule: SheetCfRuleSpec): Promise<string | null> => {
			const result = await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 0, 0, 0)], rule })

			return result.ok ? null : result.refusal.reason
		}

		expect(await refusal({ ...GREATER, value1: "=SUM(" })).toBe("formula")
		expect(await refusal({ ...GREATER, value1: "x".repeat(256) })).toBe("tooLarge")
		expect(await refusal({ kind: "text", operator: "containsText", text: "", format: LIGHT_RED })).toBe("formula")
		expect(await refusal({ kind: "top10", bottom: false, percent: true, rank: 101, format: LIGHT_RED })).toBe("formula")
		expect(await refusal({ kind: "expression", formula: "=\u0001", format: LIGHT_RED })).toBe("unsupported")

		// XML 1.0 holds no C0 controls but tab, LF and CR, in a threshold's formula as anywhere else.
		const bad = { kind: "formula", value: '=LEN("a\u0001")', gte: true } as const
		const auto = { kind: "auto", value: "", gte: true } as const

		expect(
			await refusal({
				kind: "colorScale",
				points: [
					{ threshold: bad, color: 0xf8696b },
					{ threshold: { kind: "max", value: "", gte: true }, color: 0x63be7b }
				]
			})
		).toBe("unsupported")
		expect(
			await refusal({
				kind: "dataBar",
				color: 0x638ec6,
				gradient: false,
				min: { kind: "num", value: '="x\u0002"', gte: true },
				max: auto,
				showValue: true
			})
		).toBe("unsupported")
		expect(
			await refusal({
				kind: "iconSet",
				set: "3Arrows",
				reverse: false,
				showValue: true,
				thresholds: [bad, { kind: "percent", value: "67", gte: true }]
			})
		).toBe("unsupported")

		const stale = await session.command({
			type: "conditionalFormat.manage",
			sheet,
			rules: [{ id: 7, ranges: [range(0, 0, 0, 0)], stopIfTrue: false, rule: null }]
		})

		expect(stale.ok ? null : stale.refusal.reason).toBe("unsupported")
		session.close()

		const locked = await open({ sheets: [{ name: "One", body: '<sheetData/><sheetProtection sheet="1"/>' }] })
		const result = await locked.session.command({
			type: "conditionalFormat.add",
			sheet: locked.sheet,
			ranges: [range(0, 0, 0, 0)],
			rule: GREATER
		})

		expect(result.ok ? null : result.refusal.reason).toBe("protectedSheet")
		locked.session.close()
	})

	it("adds the first rule to a sheet with none in its schema place, and clears it", async () => {
		const auto = { kind: "auto", value: "", gte: true } as const
		const { session, sheet } = await open({
			styles: STYLES_WITH([]),
			sheets: [
				{
					name: "One",
					body:
						`<sheetData>${column([1, 2])}</sheetData><mergeCells count="1"><mergeCell ref="D1:E1"/></mergeCells>` +
						'<dataValidations count="1"><dataValidation type="whole" sqref="F1"><formula1>1</formula1></dataValidation></dataValidations>' +
						'<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>'
				}
			]
		})

		ok(
			await session.command({
				type: "conditionalFormat.add",
				sheet,
				ranges: [range(0, 0, 1, 0)],
				rule: { kind: "dataBar", color: 0x638ec6, gradient: true, min: auto, max: auto, showValue: true }
			})
		)

		const xml = await sheetXml(session)
		const at = (text: string): number => xml.indexOf(text)

		expect(at("</mergeCells>")).toBeLessThan(at("<conditionalFormatting"))
		expect(at("</conditionalFormatting>")).toBeLessThan(at("<dataValidations"))
		// The sheet's own extLst (the data bar's 2007 rule holds one too) last.
		expect(at("<pageMargins")).toBeLessThan(xml.lastIndexOf("<extLst>"))
		expect(xml.lastIndexOf("<extLst>")).toBeGreaterThan(at("<dataValidations"))
		expect(xml).toContain("<xm:sqref>A1:A2</xm:sqref>")

		ok(await session.command({ type: "conditionalFormat.clear", sheet, ranges: null }))
		expect(await sheetXml(session)).not.toMatch(/conditionalFormatting|extLst/u)
		session.close()
	})

	it("edits a data bar in the Rules Manager, replacing its Excel 2010 half", async () => {
		const { session, sheet } = await open(FORMATTED)
		const auto = { kind: "auto", value: "", gte: true } as const
		const bar: SheetCfRuleSpec = { kind: "dataBar", color: 0x638ec6, gradient: true, min: auto, max: auto, showValue: true }

		ok(await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 0, 4, 0)], rule: bar }))

		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []

		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				rules: listed.map(entry => ({
					id: entry.id,
					ranges: entry.ranges,
					stopIfTrue: entry.stopIfTrue,
					rule: entry.type === "dataBar" ? { ...bar, color: 0x00ff00, gradient: false } : null
				}))
			})
		)

		const xml = await sheetXml(session)
		const ids = [...xml.matchAll(/<x14:id>(\{[^}]+\})<\/x14:id>/gu)].map(match => match[1])

		expect(xml.match(/<x14:cfRule /gu)?.length).toBe(1)
		expect(ids).toHaveLength(1)
		expect(xml).toContain(`<x14:cfRule type="dataBar" id="${ids[0] ?? ""}">`)
		expect(xml).toContain('<x14:fillColor rgb="FF00FF00"/>')
		expect(xml).not.toContain("FF638EC6")

		const now = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []

		expect(now[0]?.rule).toEqual({ ...bar, color: 0x00ff00, gradient: false })
		session.close()
	})

	it("keeps a text constant's quotes where it would read back as something else", async () => {
		const { session, sheet } = await open(FORMATTED)
		const ranges = [range(0, 1, 4, 1)]

		for (const value of ['="4"', '="TRUE"', '="=x"', "abc", '="\'x"', '="\'4"'])
			ok(await session.command({ type: "conditionalFormat.add", sheet, ranges, rule: { ...GREATER, value1: value } }))

		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []
		const values = listed.flatMap(entry => (entry.rule?.kind === "cellIs" ? [entry.rule.value1] : []))

		expect(values).toEqual(['="\'4"', '="\'x"', "abc", '="=x"', '="TRUE"', '="4"'])

		// Written again as they were.
		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				rules: listed.map(entry => ({ id: entry.id, ranges: entry.ranges, stopIfTrue: entry.stopIfTrue, rule: entry.rule }))
			})
		)

		const xml = await sheetXml(session)

		for (const formula of ['"4"', '"TRUE"', '"=x"', '"abc"', '"\'x"', '"\'4"']) expect(xml).toContain(`<formula>${formula}</formula>`)
		session.close()
	})

	it("appends no dxf when the Rules Manager refuses a later rule", async () => {
		const { session, sheet } = await open(FORMATTED)
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []
		const result = await session.command({
			type: "conditionalFormat.manage",
			sheet,
			rules: [
				{ id: null, ranges: [range(0, 1, 0, 1)], stopIfTrue: false, rule: { ...GREATER, format: { ...LIGHT_RED, bold: true } } },
				...listed.map(entry => ({ id: entry.id, ranges: entry.ranges, stopIfTrue: false, rule: null })),
				{ id: null, ranges: [range(0, 2, 0, 2)], stopIfTrue: false, rule: { ...GREATER, value1: "=SUM(" } }
			]
		})

		expect(result.ok ? null : result.refusal.reason).toBe("formula")
		ok(await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 0, 0, 0)], rule: GREATER }))
		// The new rule's dxf is the first appended.
		expect(await sheetXml(session)).toContain('<cfRule type="cellIs" dxfId="1" priority="1"')
		session.close()
	})

	it("refuses edits, and lists nothing, past the bounds the reader keeps to", async () => {
		// 51 rules over 100 000 ranges: past the rules-times-ranges bound.
		const sqref = Array.from({ length: 100_000 }, (_, i) => `A${String(i + 1)}`).join(" ")
		const rules = Array.from(
			{ length: 51 },
			(_, i) => `<cfRule type="expression" dxfId="0" priority="${String(i + 1)}"><formula>A1&gt;${String(i)}</formula></cfRule>`
		).join("")
		const { session, sheet } = await open({
			styles: STYLES_WITH([RED]),
			sheets: [{ name: "One", body: `<sheetData/><conditionalFormatting sqref="${sqref}">${rules}</conditionalFormatting>` }]
		})
		const reason = (result: SheetCommandResult): string | null => (result.ok ? null : result.refusal.reason)

		expect(await session.query("conditionalFormat.rules", { sheet })).toBeNull()
		expect(reason(await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 1, 0, 1)], rule: GREATER }))).toBe(
			"tooLarge"
		)
		expect(reason(await session.command({ type: "conditionalFormat.clear", sheet, ranges: null }))).toBe("tooLarge")
		expect(reason(await session.command({ type: "conditionalFormat.clear", sheet, ranges: [range(0, 0, 0, 0)] }))).toBe("tooLarge")
		expect(reason(await session.command({ type: "conditionalFormat.manage", sheet, rules: [] }))).toBe("tooLarge")
		session.close()
	})

	it("counts a data bar's Excel 2010 half with its rule, as the reader does", async () => {
		// 49 rules and one data bar (both halves) over 100 000 ranges each: at the rules-times-ranges bound, not past it.
		const sqref = Array.from({ length: 100_000 }, (_, i) => `A${String(i + 1)}`).join(" ")
		const id = "{11111111-2222-3333-4444-555555555555}"
		const rules = Array.from(
			{ length: 49 },
			(_, i) => `<cfRule type="expression" dxfId="0" priority="${String(i + 2)}"><formula>A1&gt;${String(i)}</formula></cfRule>`
		).join("")
		const bar =
			'<cfRule type="dataBar" priority="1"><dataBar><cfvo type="min"/><cfvo type="max"/><color rgb="FF638EC6"/></dataBar>' +
			`<extLst><ext uri="{B025F937-C7B1-47D3-B67F-A62EFF666E3E}" ${X14}><x14:id>${id}</x14:id></ext></extLst></cfRule>`
		const barX14 =
			`<extLst><ext uri="{78C0D931-6437-407D-A8EE-F0AAD7539E65}" ${X14}><x14:conditionalFormattings><x14:conditionalFormatting>` +
			`<x14:cfRule type="dataBar" id="${id}"><x14:dataBar minLength="0" maxLength="100"><x14:cfvo type="autoMin"/><x14:cfvo type="autoMax"/>` +
			`</x14:dataBar></x14:cfRule><xm:sqref>${sqref}</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings></ext></extLst>`
		const { session, sheet } = await open({
			styles: STYLES_WITH([RED]),
			sheets: [
				{ name: "One", body: `<sheetData/><conditionalFormatting sqref="${sqref}">${bar}${rules}</conditionalFormatting>${barX14}` }
			]
		})
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules

		expect(listed?.length).toBe(50)
		expect(listed?.[0]?.type).toBe("dataBar")
		session.close()
	})

	it("cuts and writes once an Excel 2010 half that many data bars name, keeping it while any is left", async () => {
		// 5 000 data bars of one cell each, all naming one Excel 2010 rule over 100 000 ranges.
		const sqref = Array.from({ length: 100_000 }, (_, i) => `A${String(i + 1)}`).join(" ")
		const id = "{11111111-2222-3333-4444-555555555555}"
		const bars = Array.from(
			{ length: 5_000 },
			(_, i) =>
				`<conditionalFormatting sqref="B${String(i + 1)}"><cfRule type="dataBar" priority="${String(i + 1)}"><dataBar><cfvo type="min"/><cfvo type="max"/>` +
				`<color rgb="FF638EC6"/></dataBar><extLst><ext uri="{B025F937-C7B1-47D3-B67F-A62EFF666E3E}" ${X14}><x14:id>${id}</x14:id></ext></extLst>` +
				"</cfRule></conditionalFormatting>"
		).join("")
		const barX14 =
			`<extLst><ext uri="{78C0D931-6437-407D-A8EE-F0AAD7539E65}" ${X14}><x14:conditionalFormattings><x14:conditionalFormatting>` +
			`<x14:cfRule type="dataBar" id="${id}"><x14:dataBar minLength="0" maxLength="100"><x14:cfvo type="autoMin"/><x14:cfvo type="autoMax"/>` +
			`</x14:dataBar></x14:cfRule><xm:sqref>${sqref}</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings></ext></extLst>`
		const { session, sheet } = await open({
			styles: STYLES_WITH([RED]),
			sheets: [{ name: "One", body: `<sheetData/>${bars}${barX14}` }]
		})
		const started = cpuMs()

		// Cuts that miss the Excel 2010 block and take the first bar.
		ok(await session.command({ type: "conditionalFormat.clear", sheet, ranges: [range(0, 1, 0, 1)] }))
		expect(cpuMs() - started).toBeLessThan(budget(5_000))

		const xml = await sheetXml(session)

		expect(xml.match(/<x14:cfRule /gu)?.length).toBe(1)
		expect(xml.match(/<cfRule type="dataBar"/gu)?.length).toBe(4_999)
		expect(xml).toContain(`<xm:sqref>${sqref}</xm:sqref>`)

		// Rules written again around a new one.
		ok(await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 2, 0, 2)], rule: GREATER }))

		const added = await sheetXml(session)

		expect(added.match(/<x14:cfRule /gu)?.length).toBe(1)
		expect(added.match(/<cfRule type="dataBar"/gu)?.length).toBe(4_999)
		expect(added).toContain(`<xm:sqref>${sqref}</xm:sqref>`)

		// The Rules Manager editing the first bar and keeping the rest: the edited one gets a half of its own, the shared
		// one stays once over its ranges.
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []
		const first = listed.findIndex(entry => entry.rule?.kind === "dataBar")
		const spec = listed[first]?.rule

		if (spec?.kind !== "dataBar") throw new Error("no data bar")

		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				rules: listed.map((entry, index) => ({
					id: entry.id,
					ranges: entry.ranges,
					stopIfTrue: entry.stopIfTrue,
					rule: index === first ? { ...spec, showValue: false } : null
				}))
			})
		)

		const managed = await sheetXml(session)

		expect(managed.match(/<x14:cfRule /gu)?.length).toBe(2)
		expect(managed.split(`id="${id}"`).length).toBe(2)
		expect(managed.match(/<cfRule type="dataBar"/gu)?.length).toBe(4_999)
		expect(managed).toContain(`<xm:sqref>${sqref}</xm:sqref>`)
		session.close()
	}, 30_000)

	it("reads what it writes as the renderer does", () => {
		const blocks = readConditionalFormats(
			[
				'<conditionalFormatting sqref="A1:A3"><cfRule type="cellIs" dxfId="0" priority="1" operator="between"><formula>1</formula><formula>"x"</formula></cfRule></conditionalFormatting>'
			],
			null,
			[{}]
		)

		expect(blocks[0]?.rules[0]?.formulas).toEqual(["1", '"x"'])
	})

	it("shows and reads a rule's ranges as the Rules Manager's Applies to does", () => {
		expect(cfAppliesTo([range(0, 0, 4, 1), range(1, 3, 1, 3)])).toBe("=$A$1:$B$5,$D$2")
		expect(parseCfAppliesTo("=$a$1:$B$5, D2")).toEqual([range(0, 0, 4, 1), range(1, 3, 1, 3)])
		expect(parseCfAppliesTo("=")).toBeNull()
		expect(parseCfAppliesTo("A1:nowhere")).toBeNull()
	})
})

describe("conditional formats edited in a session, kept as written", () => {
	it("keeps what a data bar's Excel 2010 half holds beyond the Rules Manager's fields when it is edited there", async () => {
		const id = "{11111111-2222-3333-4444-555555555555}"
		const bar =
			'<cfRule type="dataBar" priority="1"><dataBar><cfvo type="min"/><cfvo type="max"/><color rgb="FF638EC6"/></dataBar>' +
			`<extLst><ext uri="{B025F937-C7B1-47D3-B67F-A62EFF666E3E}" ${X14}><x14:id>${id}</x14:id></ext></extLst></cfRule>`
		const half =
			`<extLst><ext uri="{78C0D931-6437-407D-A8EE-F0AAD7539E65}" ${X14}><x14:conditionalFormattings><x14:conditionalFormatting>` +
			`<x14:cfRule type="dataBar" id="${id}"><x14:dataBar minLength="10" maxLength="90" border="1" direction="rightToLeft" axisPosition="middle" negativeBarColorSameAsPositive="1">` +
			'<x14:cfvo type="autoMin"/><x14:cfvo type="autoMax"/><x14:fillColor rgb="FF638EC6"/><x14:borderColor rgb="FF638EC6"/>' +
			'<x14:negativeFillColor rgb="FF00B050"/><x14:negativeBorderColor theme="5" tint="0.4"/><x14:axisColor rgb="FF7030A0"/></x14:dataBar></x14:cfRule>' +
			"<xm:sqref>A1:A5</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings></ext></extLst>"
		const { session, sheet } = await open({
			styles: STYLES_WITH([RED]),
			sheets: [
				{
					name: "One",
					body: `<sheetData>${column([1, -2, 3, 4, 5])}</sheetData><conditionalFormatting sqref="A1:A5">${bar}</conditionalFormatting>${half}`
				}
			]
		})
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []
		const spec = listed[0]?.rule

		if (spec?.kind !== "dataBar") throw new Error("no data bar")

		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				rules: [{ id: 0, ranges: listed[0]?.ranges ?? [], stopIfTrue: false, rule: { ...spec, showValue: false } }]
			})
		)

		const xml = await sheetXml(session)

		expect(xml).toMatch(/<x14:dataBar [^>]*minLength="10" maxLength="90"/u)
		expect(xml).toContain('direction="rightToLeft"')
		expect(xml).toContain('negativeBarColorSameAsPositive="1"')
		expect(xml).toContain('axisPosition="middle"')
		expect(xml).toContain(
			'<x14:negativeFillColor rgb="FF00B050"/><x14:negativeBorderColor theme="5" tint="0.4"/><x14:axisColor rgb="FF7030A0"/>'
		)

		const now = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []

		expect(now[0]?.rule).toEqual({ ...spec, showValue: false })
		session.close()
	})

	it("keeps the colour of a data bar whose Excel 2010 half names none when another field is edited", async () => {
		const id = "{11111111-2222-3333-4444-555555555555}"
		const { session, sheet } = await open({
			styles: STYLES_WITH([RED]),
			sheets: [
				{
					name: "One",
					body:
						`<sheetData>${column([1, 2, 3])}</sheetData><conditionalFormatting sqref="A1:A3"><cfRule type="dataBar" priority="1"><dataBar><cfvo type="min"/><cfvo type="max"/>` +
						`<color rgb="FF63C384"/></dataBar><extLst><ext uri="{B025F937-C7B1-47D3-B67F-A62EFF666E3E}" ${X14}><x14:id>${id}</x14:id></ext></extLst></cfRule></conditionalFormatting>` +
						`<extLst><ext uri="{78C0D931-6437-407D-A8EE-F0AAD7539E65}" ${X14}><x14:conditionalFormattings><x14:conditionalFormatting>` +
						`<x14:cfRule type="dataBar" id="${id}"><x14:dataBar minLength="0" maxLength="100" border="1"><x14:cfvo type="autoMin"/><x14:cfvo type="autoMax"/>` +
						'<x14:borderColor rgb="FF63C384"/></x14:dataBar></x14:cfRule><xm:sqref>A1:A3</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings></ext></extLst>'
				}
			]
		})
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []
		const spec = listed[0]?.rule

		if (spec?.kind !== "dataBar") throw new Error("no data bar")

		expect(spec.color).toBe(0x63c384)

		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				rules: [
					{
						id: 0,
						ranges: listed[0]?.ranges ?? [],
						stopIfTrue: false,
						rule: { ...spec, min: { kind: "num", value: "0", gte: true } }
					}
				]
			})
		)

		const xml = await sheetXml(session)

		expect(xml).toContain('<color rgb="FF63C384"/>')
		expect(xml).toContain('<x14:fillColor rgb="FF63C384"/>')
		expect(xml).not.toContain("FF638EC6")
		session.close()
	})

	it("shows a scale added with a number threshold read from a cell, listed as it was typed", async () => {
		const { session, sheet, tile, looks } = await open({
			sheets: [{ name: "One", body: `<sheetData>${column([0, 5, 10])}</sheetData>` }]
		})
		const rule: SheetCfRuleSpec = {
			kind: "colorScale",
			points: [
				{ threshold: { kind: "min", value: "", gte: true }, color: 0xffffff },
				{ threshold: { kind: "num", value: "=$A$2", gte: true }, color: 0xff0000 }
			]
		}

		ok(await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 0, 2, 0)], rule }))

		const result = await session.command({
			type: "cells.set",
			sheet,
			cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["1"] }
		})

		if (!result.ok) throw new Error(result.refusal.reason)

		looks.add(result.change.styles)

		const shown = await tile()

		expect([0, 1, 2].map(row => looks.of(shown, row, 0).fill)).toEqual([0xffffff, 0xff0000, 0xff0000])
		expect((await session.query("conditionalFormat.rules", { sheet }))?.rules[0]?.rule).toEqual(rule)
		expect(await sheetXml(session)).toContain('<cfvo type="num" val="$A$2"/>')
		session.close()
	})

	it("holds each block as an occurrence of its own, so structure edits move rules added over several ranges", async () => {
		const { session, sheet } = await open(FORMATTED)
		const bold: SheetCfRuleSpec = { kind: "duplicates", unique: false, format: { ...CF_NO_FORMAT, bold: true } }

		ok(await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 1, 4, 1)], rule: bold }))
		ok(await session.command({ type: "conditionalFormat.add", sheet, ranges: [range(0, 3, 4, 3)], rule: bold }))
		ok(
			await session.command({
				type: "cells.shift",
				sheet,
				range: range(0, 3, 0, 3),
				edit: "insert",
				axis: "rows"
			})
		)

		const xml = await sheetXml(session)

		expect(xml).toContain('<conditionalFormatting sqref="D2:D6">')
		expect(xml).toContain('<conditionalFormatting sqref="B1:B5">')
		session.close()
	})
})

describe("rules moved to other cells in the Rules Manager", () => {
	const rule = (type: string, formula: string, extra = ""): string =>
		`<cfRule type="${type}" dxfId="0" priority="1"${extra}><formula>${formula}</formula></cfRule>`
	const block = (sqref: string, rules: string): string => `<conditionalFormatting sqref="${sqref}">${rules}</conditionalFormatting>`

	// The sheet with every rule over `ranges`, none of them edited.
	async function widened(body: string, ranges: SheetRange[], values: readonly number[] = []) {
		const opened = await open({
			styles: STYLES_WITH([RED]),
			sheets: [{ name: "One", body: `<sheetData>${column(values)}</sheetData>${body}` }]
		})
		const { session, sheet } = opened
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []

		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				rules: listed.map(entry => ({ id: entry.id, ranges, stopIfTrue: entry.stopIfTrue, rule: null }))
			})
		)

		return { ...opened, xml: await sheetXml(session) }
	}

	it("moves a rule's formulas with its ranges' first cell, absolute references left alone", async () => {
		const text = rule("containsText", 'NOT(ISERROR(SEARCH("late",A1)))', ' operator="containsText" text="late"')
		const moved = await widened(block("A1:A3", text), [range(0, 2, 2, 2)])

		expect(moved.xml).toContain(block("C1:C3", text.replace("A1", "C1")))
		moved.session.close()

		const up = await widened(block("A5:A10", rule("expression", "A5&gt;$B$2+A$5+$C5")), [range(0, 0, 9, 0)])

		expect(up.xml).toContain(block("A1:A10", rule("expression", "A1&gt;$B$2+A$5+$C1")))
		up.session.close()
	})

	it("highlights the cells the formula is true of after its ranges are widened up", async () => {
		const { session, tile, looks, xml } = await widened(
			block("A5:A10", rule("expression", "A5&gt;5")),
			[range(0, 0, 9, 0)],
			[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
		)
		const shown = await tile()

		expect(xml).toContain("<formula>A1&gt;5</formula>")
		expect(Array.from({ length: 10 }, (_, row) => looks.of(shown, row, 0).fill === 0xffc7ce)).toEqual(
			Array.from({ length: 10 }, (_, row) => row >= 5)
		)
		session.close()
	})

	it("keeps a reference to the cell above when the ranges reach the first row, and through later edits", async () => {
		const { session, sheet, tile, looks, xml } = await widened(
			block("A5:A10", rule("expression", "A5&lt;&gt;A4")),
			[range(0, 0, 9, 0)],
			[1, 1, 2, 2, 2, 3, 3, 3, 3, 4]
		)
		const shown = await tile()

		// The cell above the first row is the last row's, as Excel keeps it.
		expect(xml).toContain("<formula>A1&lt;&gt;A1048576</formula>")
		expect(Array.from({ length: 10 }, (_, row) => looks.of(shown, row, 0).fill === 0xffc7ce)).toEqual([
			true,
			false,
			true,
			false,
			false,
			true,
			false,
			false,
			false,
			true
		])

		// Listed for the active cell, and edited from it.
		const at = { row: 4, col: 0 }
		const listed = (await session.query("conditionalFormat.rules", { sheet, at }))?.rules[0]

		expect(listed?.rule).toEqual({ kind: "expression", formula: "=A5<>A4", format: LIGHT_RED })
		if (listed === undefined || listed.rule === null) throw new Error("no rule")

		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				at,
				rules: [{ id: listed.id, ranges: listed.ranges, stopIfTrue: true, rule: listed.rule }]
			})
		)
		expect(await sheetXml(session)).toContain("<formula>A1&lt;&gt;A1048576</formula>")

		ok(await session.command({ type: "conditionalFormat.clear", sheet, ranges: [range(0, 0, 3, 0)] }))
		expect(await sheetXml(session)).toContain("<formula>A5&lt;&gt;A4</formula>")
		session.close()
	})

	it("keeps that reference when rows are inserted and deleted", async () => {
		const { session, sheet, tile, looks } = await widened(
			block("A5:A10", rule("expression", "A5&lt;&gt;A4")),
			[range(0, 0, 9, 0)],
			[1, 1, 2, 2, 2, 3, 3, 3, 3, 4]
		)
		const highlighted = async (count: number): Promise<number[]> => {
			const shown = await tile()

			return Array.from({ length: count }, (_, row) => row).filter(row => looks.of(shown, row, 0).fill === 0xffc7ce)
		}

		await tile()
		ok(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 20, count: 1 }))
		expect(await sheetXml(session)).toContain(block("A1:A10", rule("expression", "A1&lt;&gt;A1048576")))
		expect(await highlighted(10)).toEqual([0, 2, 5, 9])

		ok(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 0, count: 1 }))
		expect(await sheetXml(session)).toContain(block("A1:A9", rule("expression", "A1&lt;&gt;A1048576")))
		expect(await highlighted(9)).toEqual([0, 1, 4, 8])

		ok(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 }))
		expect(await sheetXml(session)).toContain(block("A2:A10", rule("expression", "A2&lt;&gt;A1")))
		expect(await highlighted(10)).toEqual([1, 2, 5, 9])
		session.close()
	})

	it("keeps a rule's bytes where its ranges' first cell stays", async () => {
		const written = '<cfRule  priority="1" type="expression" dxfId="0" ><formula> A5 &gt; 5 </formula></cfRule>'
		const { session, xml } = await widened(block("A5:A10", written), [range(4, 0, 19, 0)])

		expect(xml).toContain(block("A5:A20", written))
		session.close()
	})

	it("moves a data bar's formula thresholds in both halves, its Excel 2010 one by its own ranges", async () => {
		const id = "{11111111-2222-3333-4444-555555555555}"
		const bar = (value: string): string =>
			`<cfRule type="dataBar" priority="1"><dataBar><cfvo type="num" val="0"/><cfvo type="formula" val="${value}"/><color rgb="FF638EC6"/></dataBar>` +
			`<extLst><ext uri="{B025F937-C7B1-47D3-B67F-A62EFF666E3E}" ${X14}><x14:id>${id}</x14:id></ext></extLst></cfRule>`
		const half = (value: string): string =>
			`<x14:cfRule type="dataBar" id="${id}"><x14:dataBar><x14:cfvo type="num"><xm:f>0</xm:f></x14:cfvo><x14:cfvo type="formula"><xm:f>${value}</xm:f></x14:cfvo>` +
			'<x14:fillColor rgb="FF638EC6"/></x14:dataBar></x14:cfRule>'
		const body = (sqref: string): string =>
			`${block("A5:A10", bar("B5"))}<extLst><ext uri="{78C0D931-6437-407D-A8EE-F0AAD7539E65}" ${X14}><x14:conditionalFormattings>` +
			`<x14:conditionalFormatting>${half("B5")}<xm:sqref>${sqref}</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings></ext></extLst>`
		const same = await widened(body("A5:A10"), [range(0, 0, 9, 0)])

		expect(same.xml).toContain(block("A1:A10", bar("B1")))
		expect(same.xml).toContain(`${half("B1")}<xm:sqref>A1:A10</xm:sqref>`)
		same.session.close()

		const own = await widened(body("A4:A10"), [range(0, 0, 9, 0)])

		expect(own.xml).toContain(block("A1:A10", bar("B1")))
		expect(own.xml).toContain(`${half("B2")}<xm:sqref>A1:A10</xm:sqref>`)
		own.session.close()

		// The rule's ranges kept: the half keeps its own, and its bytes.
		const kept = await widened(body("A4:A10"), [range(4, 0, 9, 0)])

		expect(kept.xml).toContain(body("A4:A10"))
		kept.session.close()
	})
})

describe("dates typed without a year in a rule", () => {
	const US: SheetLocale = { decimal: ".", group: ",", argument: ",", dateOrder: "mdy" }
	const SETTINGS: SheetSessionSettings = { locale: US, clock: () => Date.UTC(2023, 5, 15, 12) }

	it("take the clock's year, as compared values and thresholds", async () => {
		const { session, sheet } = await open(FORMATTED, SETTINGS)
		const ranges = [range(0, 1, 4, 1)]

		ok(await session.command({ type: "conditionalFormat.add", sheet, ranges, rule: { ...GREATER, value1: "3/15" } }))
		ok(
			await session.command({
				type: "conditionalFormat.add",
				sheet,
				ranges,
				rule: {
					kind: "colorScale",
					points: [
						{ threshold: { kind: "num", value: "3/15", gte: true }, color: 0xf8696b },
						{ threshold: { kind: "max", value: "", gte: true }, color: 0x63be7b }
					]
				}
			})
		)

		const xml = await sheetXml(session)

		expect(xml).toContain("<formula>45000</formula>")
		expect(xml).toContain('<cfvo type="num" val="45000"/>')
		session.close()
	})

	it("keep the quotes of a text constant that would read as one", async () => {
		const { session, sheet } = await open(
			{
				styles: STYLES_WITH([RED]),
				sheets: [
					{
						name: "One",
						body: '<sheetData/><conditionalFormatting sqref="A1:A5"><cfRule type="cellIs" dxfId="0" priority="1" operator="equal"><formula>"3/15"</formula></cfRule></conditionalFormatting>'
					}
				]
			},
			SETTINGS
		)
		const [listed] = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []

		if (listed?.rule?.kind !== "cellIs") throw new Error("no comparison")

		expect(listed.rule.value1).toBe('="3/15"')

		ok(
			await session.command({
				type: "conditionalFormat.manage",
				sheet,
				rules: [{ id: listed.id, ranges: listed.ranges, stopIfTrue: true, rule: listed.rule }]
			})
		)
		expect(await sheetXml(session)).toContain('<formula>"3/15"</formula>')
		session.close()
	})
})
