import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { withCommonStyles } from "../core/ods/write/commonStyles"
import { odsProof } from "../core/ods/write/save"
import { CF_NO_FORMAT, type SheetCfFormat, type SheetCfRuleSpec } from "../core/sheet/cf/edit"
import type { SheetCommand, SheetRange } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, table, type OdsParts } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"

// Conditional formats added, edited, deleted and cleared in an OpenDocument sheet: written back as LibreOffice's
// calcext:conditional-formats, new looks as common styles in styles.xml, rules left as they were kept as written, and
// what LibreOffice has no form for refused.

const STYLES =
	'<style:style style:name="Default" style:family="table-cell"/>' +
	'<style:style style:name="Bad" style:family="table-cell" style:parent-style-name="Default"><style:text-properties fo:font-weight="bold" fo:font-size="14pt"/></style:style>' +
	'<style:style style:name="ConditionalStyle_1" style:family="table-cell" style:parent-style-name="Default"/>'
const COLUMNS = '<table:table-column table:number-columns-repeated="4"/>'
const ROWS = ["1", "2", "3", "5", "4", "6"]
	.map(
		v =>
			`<table:table-row><table:table-cell office:value-type="float" office:value="${v}"><text:p>${v}</text:p></table:table-cell><table:table-cell table:number-columns-repeated="3"/></table:table-row>`
	)
	.join("")
const FORMATS =
	"<calcext:conditional-formats>" +
	'<calcext:conditional-format calcext:target-range-address="S.A1:S.A6">' +
	'<calcext:condition calcext:apply-style-name="Bad" calcext:value="&gt;3" calcext:base-cell-address="S.A1"/>' +
	"</calcext:conditional-format>" +
	'<calcext:conditional-format calcext:target-range-address="S.B1:S.B6">' +
	'<calcext:data-bar calcext:positive-color="#638ec6" calcext:gradient="false" calcext:axis-color="#7030a0"><calcext:formatting-entry calcext:value="0" calcext:type="auto-minimum"/><calcext:formatting-entry calcext:value="0" calcext:type="auto-maximum"/></calcext:data-bar>' +
	"</calcext:conditional-format>" +
	"</calcext:conditional-formats>"
const PLAIN: OdsParts = { styles: STYLES, body: table("S", ROWS, COLUMNS) }
const FORMATTED: OdsParts = { styles: STYLES, body: table("S", ROWS + FORMATS, COLUMNS) }
const A = { startRow: 0, startCol: 0, endRow: 5, endCol: 0 }
const C = { startRow: 0, startCol: 2, endRow: 5, endCol: 2 }
const LOOK: SheetCfFormat = { bold: true, italic: true, underline: true, strike: false, color: 0xff0000, fill: 0xffff00, border: 0x0000ff }

async function open(parts: OdsParts) {
	const host = inThreadSheetHost()
	const result = await host.open(odsBytes(parts), { kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind === "failed" ? result.message : result.kind)

	return { session: result.session, sheet: result.info.sheets[0]?.id ?? 0 }
}

type Session = Awaited<ReturnType<typeof open>>["session"]

async function ok(session: Session, command: SheetCommand): Promise<void> {
	const result = await session.command(command)

	if (!result.ok) throw new Error(`${command.type}: ${JSON.stringify(result.refusal)}`)
}

async function refusal(session: Session, command: SheetCommand): Promise<unknown> {
	const result = await session.command(command)

	return result.ok ? "ok" : result.refusal
}

async function saved(session: Session): Promise<{ bytes: Uint8Array; content: string; styles: string }> {
	const result = await session.save()

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	const files = unzipSync(result.bytes)

	return {
		bytes: result.bytes,
		content: strFromU8(files["content.xml"] ?? new Uint8Array(0)),
		styles: strFromU8(files["styles.xml"] ?? new Uint8Array(0))
	}
}

const formats = (xml: string): string =>
	(/<calcext:conditional-formats>[\s\S]*?<\/calcext:conditional-formats>/.exec(xml)?.[0] ?? "").replaceAll("&gt;", ">")

function add(sheet: number, ranges: readonly SheetRange[], rule: SheetCfRuleSpec): SheetCommand {
	return { type: "conditionalFormat.add", sheet, ranges, rule }
}

beforeAll(() => {
	odsProof.whole = true
})
afterAll(() => {
	odsProof.whole = false
})

describe("ODS conditional formats edited", () => {
	it("adds a rule to a sheet without formats, its look a new common style, and reads it back", async () => {
		const { session, sheet } = await open(PLAIN)

		await ok(session, add(sheet, [A], { kind: "cellIs", operator: "greaterThan", value1: "2", value2: "", format: LOOK }))

		const { bytes, content, styles } = await saved(session)

		// The package's own ConditionalStyle_1 keeps its name: the new style takes the next.
		expect(formats(content)).toBe(
			'<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="S.A1:S.A6"><calcext:condition calcext:apply-style-name="ConditionalStyle_2" calcext:value=">2" calcext:base-cell-address="S.A1"/></calcext:conditional-format></calcext:conditional-formats>'
		)
		expect(styles).toContain(
			'<style:style style:name="ConditionalStyle_2" style:family="table-cell"><style:table-cell-properties fo:background-color="#ffff00" fo:border-left="0.74pt solid #0000ff" fo:border-right="0.74pt solid #0000ff" fo:border-top="0.74pt solid #0000ff" fo:border-bottom="0.74pt solid #0000ff"/>'
		)
		session.close()

		const again = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (again.kind !== "opened") throw new Error(again.kind)

		const listed = await again.session.query("conditionalFormat.rules", { sheet: again.info.sheets[0]?.id ?? 0 })

		expect(listed?.rules.map(entry => entry.rule)).toEqual([
			{ kind: "cellIs", operator: "greaterThan", value1: "2", value2: "", format: LOOK }
		])
		again.session.close()
	})

	it("keeps the elements of rules left as they were, and a style a rule was read from", async () => {
		const { session, sheet } = await open(FORMATTED)

		await ok(
			session,
			add(sheet, [C], { kind: "top10", bottom: false, percent: false, rank: 2, format: { ...CF_NO_FORMAT, bold: true } })
		)

		const written = formats((await saved(session)).content)

		// The new rule first; its look is Bad's as read (bold), so it names Bad.
		expect(written).toBe(
			'<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="S.C1:S.C6"><calcext:condition calcext:apply-style-name="Bad" calcext:value="top-elements(2)" calcext:base-cell-address="S.C1"/></calcext:conditional-format>' +
				FORMATS.replace("<calcext:conditional-formats>", "").replaceAll("&gt;", ">")
		)
		session.close()
	})

	it("edits a rule's value, keeping the style it names", async () => {
		const { session, sheet } = await open(FORMATTED)
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []
		const first = listed[0]
		const rule = first?.rule

		if (rule?.kind !== "cellIs") throw new Error("no comparison")

		await ok(session, {
			type: "conditionalFormat.manage",
			sheet,
			rules: listed.map(entry => ({
				id: entry.id,
				ranges: entry.ranges,
				stopIfTrue: false,
				rule: entry === first ? { ...rule, value1: "4" } : null
			}))
		})

		const { content, styles } = await saved(session)

		expect(formats(content)).toContain(
			'<calcext:condition calcext:apply-style-name="Bad" calcext:value=">4" calcext:base-cell-address="S.A1"/>'
		)
		expect(formats(content)).toContain('calcext:gradient="false" calcext:axis-color="#7030a0"')
		expect(styles).not.toContain("ConditionalStyle_2")
		session.close()
	})

	it("deletes a rule, and clears the sheet's", async () => {
		const { session, sheet } = await open(FORMATTED)
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []

		await ok(session, {
			type: "conditionalFormat.manage",
			sheet,
			rules: listed.slice(1).map(entry => ({ id: entry.id, ranges: entry.ranges, stopIfTrue: false, rule: null }))
		})

		const written = formats((await saved(session)).content)

		expect(written).not.toContain("calcext:condition ")
		expect(written).toContain("calcext:data-bar")

		await ok(session, { type: "conditionalFormat.clear", sheet, ranges: null })

		expect((await saved(session)).content).not.toContain("calcext:conditional-format")
		session.close()
	})

	it("lets rows and columns go in and out and cells move once the cells of a sheet's only rule are deleted", async () => {
		const one = FORMATS.replace(
			/<calcext:conditional-format calcext:target-range-address="S\.B1:S\.B6">.*?<\/calcext:conditional-format>/s,
			""
		)

		for (const axis of ["rows", "cols"] as const) {
			const { session, sheet } = await open({ styles: STYLES, body: table("S", ROWS + one, COLUMNS) })

			await ok(session, { type: "axis.delete", sheet, axis: "cols", at: 0, count: 1 })
			await ok(session, { type: "axis.insert", sheet, axis, at: 1, count: 1 })
			await ok(session, { type: "axis.delete", sheet, axis, at: 2, count: 1 })
			await ok(session, {
				type: "cells.move",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
				to: { row: 8, col: 3 },
				copy: false
			})

			expect((await saved(session)).content).not.toContain("<calcext:conditional-format ")
			session.close()
		}
	})

	it("takes a formula however its functions and constants are spelled", async () => {
		for (const [formula, written] of [
			["=IF(A1>0,TRUE(),FALSE())", "formula-is(IF([.A1]>0;TRUE();FALSE()))"],
			["=A1=true", "formula-is([.A1]=TRUE())"],
			["=isnumber(A1)", "formula-is(ISNUMBER([.A1]))"]
		] as const) {
			const { session, sheet } = await open(PLAIN)

			await ok(session, add(sheet, [A], { kind: "expression", formula, format: LOOK }))
			expect(formats((await saved(session)).content)).toContain(written)
			session.close()
		}

		const { session, sheet } = await open(PLAIN)
		const min = { kind: "formula", value: "=sum($A$1:$A$2)", gte: true } as const
		const max = { kind: "max", value: "", gte: true } as const

		await ok(session, add(sheet, [A], { kind: "dataBar", color: 0x638ec6, gradient: true, min, max, showValue: true }))
		expect((await session.save()).ok).toBe(true)
		session.close()
	})

	it("writes the source's bytes again once the edit is undone", async () => {
		const { session, sheet } = await open(FORMATTED)

		await ok(session, add(sheet, [C], { kind: "duplicates", unique: true, format: LOOK }))
		const undone = await session.undo()

		expect(undone.ok).toBe(true)

		const { content, styles } = await saved(session)

		expect(formats(content)).toBe(FORMATS.replaceAll("&gt;", ">"))
		expect(styles).not.toContain("ConditionalStyle_2")
		session.close()
	})

	it("writes a data bar, colour scale, icon set, text and date rule LibreOffice reads", async () => {
		const { session, sheet } = await open(PLAIN)
		const auto = { kind: "auto", value: "", gte: true } as const
		const bold = { ...CF_NO_FORMAT, bold: true }

		await ok(session, add(sheet, [A], { kind: "dataBar", color: 0x638ec6, gradient: true, min: auto, max: auto, showValue: false }))
		await ok(
			session,
			add(sheet, [C], {
				kind: "colorScale",
				points: [
					{ threshold: { kind: "min", value: "", gte: true }, color: 0xff0000 },
					{ threshold: { kind: "max", value: "", gte: true }, color: 0x00ff00 }
				]
			})
		)
		await ok(
			session,
			add(sheet, [C], {
				kind: "iconSet",
				set: "3Arrows",
				reverse: false,
				showValue: true,
				thresholds: [
					{ kind: "percent", value: "33", gte: true },
					{ kind: "percent", value: "67", gte: true }
				]
			})
		)
		await ok(session, add(sheet, [C], { kind: "text", operator: "containsText", text: 'a"b', format: bold }))
		await ok(session, add(sheet, [C], { kind: "timePeriod", period: "last7Days", format: bold }))

		const written = formats((await saved(session)).content)

		expect(written).toContain(
			'<calcext:data-bar calcext:positive-color="#638ec6" calcext:negative-color="#ff0000" calcext:axis-color="#000000" calcext:show-value="false"><calcext:formatting-entry calcext:value="0" calcext:type="auto-minimum"/>'
		)
		expect(written).toContain('<calcext:date-is calcext:date="last-7-days" calcext:style="ConditionalStyle_2"/>')
		expect(written).toContain('calcext:value="contains-text(&quot;a&quot;&quot;b&quot;)"')
		expect(written).toContain('<calcext:icon-set calcext:icon-set-type="3Arrows">')
		expect(written).toContain('calcext:type="minimum" calcext:color="#ff0000"')
		session.close()
	})

	it("writes a number threshold read from a cell as a formula, which it reads back", async () => {
		const { session, sheet } = await open(PLAIN)
		const from = (kind: "num" | "formula", value: string) => ({ kind, value, gte: true }) as const
		const scale = (threshold: ReturnType<typeof from>): SheetCfRuleSpec => ({
			kind: "colorScale",
			points: [
				{ threshold: { kind: "min", value: "", gte: true }, color: 0xff0000 },
				{ threshold, color: 0x00ff00 }
			]
		})

		await ok(session, add(sheet, [A], scale(from("num", "=$B$1"))))
		await ok(session, add(sheet, [A], scale(from("num", "7"))))
		await ok(
			session,
			add(sheet, [C], {
				kind: "dataBar",
				color: 0x638ec6,
				gradient: true,
				min: from("num", "=sum($A$1:$A$2)"),
				max: from("num", "9"),
				showValue: true
			})
		)

		const { bytes, content } = await saved(session)
		const written = formats(content)

		expect(written).toContain('calcext:value="[.$B$1]" calcext:type="formula" calcext:color="#00ff00"')
		expect(written).toContain('calcext:value="7" calcext:type="number" calcext:color="#00ff00"')
		expect(written).toContain(
			'<calcext:formatting-entry calcext:value="SUM([.$A$1:.$A$2])" calcext:type="formula"/><calcext:formatting-entry calcext:value="9" calcext:type="number"/>'
		)
		session.close()

		const again = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (again.kind !== "opened") throw new Error(again.kind)

		const listed = (await again.session.query("conditionalFormat.rules", { sheet: again.info.sheets[0]?.id ?? 0 }))?.rules ?? []

		expect(listed.map(entry => entry.rule)).toContainEqual(scale(from("formula", "=$B$1")))
		again.session.close()
	})

	// Files written before a number threshold's reference was written as a formula.
	it.each([
		["number", 'calcext:value="[.$B$2]" calcext:type="formula"'],
		["percent", 'calcext:value="$B$2" calcext:type="percent"']
	])("keeps a %s threshold holding a plain reference beside an edit, and moves it with its cell", async (type, moved) => {
		const scale = `<calcext:color-scale><calcext:color-scale-entry calcext:value="0" calcext:type="minimum" calcext:color="#ff0000"/><calcext:color-scale-entry calcext:value="$B$1" calcext:type="${type}" calcext:color="#00ff00"/></calcext:color-scale>`
		const { session, sheet } = await open({
			styles: STYLES,
			body: table(
				"S",
				`${ROWS}<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="S.A1:S.A6">${scale}</calcext:conditional-format></calcext:conditional-formats>`,
				COLUMNS
			)
		})

		await ok(session, add(sheet, [C], { kind: "duplicates", unique: true, format: LOOK }))
		expect(formats((await saved(session)).content)).toContain(`calcext:value="$B$1" calcext:type="${type}"`)

		await ok(session, { type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 })
		expect(formats((await saved(session)).content)).toContain(moved)
		session.close()
	})

	it("reads a solid bar as one, and keeps its fill and axis colour when it is edited", async () => {
		const { session, sheet } = await open(FORMATTED)
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []
		const bar = listed.find(entry => entry.rule?.kind === "dataBar")
		const rule = bar?.rule

		if (rule?.kind !== "dataBar") throw new Error("no data bar")

		expect(rule.gradient).toBe(false)

		await ok(session, {
			type: "conditionalFormat.manage",
			sheet,
			rules: listed.map(entry => ({
				id: entry.id,
				ranges: entry.ranges,
				stopIfTrue: false,
				rule: entry === bar ? { ...rule, color: 0x00b050 } : null
			}))
		})

		expect(formats((await saved(session)).content)).toContain(
			'<calcext:data-bar calcext:positive-color="#00b050" calcext:gradient="false" calcext:axis-color="#7030a0"><calcext:formatting-entry calcext:value="0" calcext:type="auto-minimum"/>'
		)
		session.close()
	})

	it("keeps a bar's negative colour, axis position and lengths when it is edited", async () => {
		const bar =
			'<calcext:data-bar calcext:positive-color="#638ec6" calcext:negative-color="#c00000" calcext:axis-position="middle" calcext:axis-color="#000000" calcext:min-length="5" calcext:max-length="80"><calcext:formatting-entry calcext:value="0" calcext:type="minimum"/><calcext:formatting-entry calcext:value="0" calcext:type="maximum"/></calcext:data-bar>'
		const { session, sheet } = await open({
			styles: STYLES,
			body: table(
				"S",
				`${ROWS}<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="S.A1:S.A6">${bar}</calcext:conditional-format></calcext:conditional-formats>`,
				COLUMNS
			)
		})
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []
		const rule = listed[0]?.rule

		if (rule?.kind !== "dataBar") throw new Error("no data bar")

		await ok(session, {
			type: "conditionalFormat.manage",
			sheet,
			rules: listed.map(entry => ({ id: entry.id, ranges: entry.ranges, stopIfTrue: false, rule: { ...rule, showValue: false } }))
		})

		expect(formats((await saved(session)).content)).toContain(
			'<calcext:data-bar calcext:positive-color="#638ec6" calcext:negative-color="#c00000" calcext:axis-position="middle" calcext:axis-color="#000000" calcext:min-length="5" calcext:max-length="80" calcext:show-value="false"><calcext:formatting-entry calcext:value="0" calcext:type="minimum"/>'
		)
		session.close()
	})

	it("adds a solid-fill bar LibreOffice reads as one", async () => {
		const { session, sheet } = await open(PLAIN)
		const auto = { kind: "auto", value: "", gte: true } as const
		const spec = { kind: "dataBar", color: 0x638ec6, gradient: false, min: auto, max: auto, showValue: true } as const

		await ok(session, add(sheet, [A], spec))

		const { bytes, content } = await saved(session)

		expect(formats(content)).toContain('<calcext:data-bar calcext:positive-color="#638ec6" calcext:gradient="false"')
		session.close()

		const again = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (again.kind !== "opened") throw new Error(again.kind)

		const listed = await again.session.query("conditionalFormat.rules", { sheet: again.info.sheets[0]?.id ?? 0 })

		expect(listed?.rules.map(entry => entry.rule)).toEqual([spec])
		again.session.close()
	})

	it("refuses a new look where styles.xml has no place for common styles", async () => {
		const files = unzipSync(odsBytes(PLAIN))
		const { mimetype = new Uint8Array(0), ...rest } = files
		const bytes = zipSync({
			mimetype: [mimetype, { level: 0 }],
			...rest,
			"styles.xml": strToU8('<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"/>')
		})
		const host = inThreadSheetHost()
		const opened = await host.open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const sheet = opened.info.sheets[0]?.id ?? 0

		expect(
			await refusal(
				opened.session,
				add(sheet, [A], { kind: "cellIs", operator: "greaterThan", value1: "2", value2: "", format: LOOK })
			)
		).toEqual({ reason: "unsupported", detail: "conditionalFormatting" })
		// A rule of no look needs no style.
		await ok(
			opened.session,
			add(sheet, [A], {
				kind: "dataBar",
				color: 0x638ec6,
				gradient: true,
				min: { kind: "auto", value: "", gte: true },
				max: { kind: "auto", value: "", gte: true },
				showValue: true
			})
		)
		expect((await opened.session.save()).ok).toBe(true)
		opened.session.close()
	})

	it("adds rules to a new sheet", async () => {
		const { session, sheet } = await open(PLAIN)

		await ok(session, { type: "sheet.add", name: "New" })
		// Sheets are numbered as they come.
		await ok(session, add(sheet + 1, [A], { kind: "average", above: true, equal: false, stdDev: 0, format: LOOK }))

		expect((await saved(session)).content).toContain(
			'<calcext:conditional-format calcext:target-range-address="New.A1:New.A6"><calcext:condition calcext:apply-style-name="ConditionalStyle_2" calcext:value="above-average"'
		)
		session.close()
	})

	it("refuses what LibreOffice has no form for", async () => {
		const { session, sheet } = await open(FORMATTED)
		const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []
		const unsupported = { reason: "unsupported", detail: "conditionalFormatting" }

		expect(await refusal(session, add(sheet, [C], { kind: "blanks", not: false, format: LOOK }))).toEqual(unsupported)
		expect(await refusal(session, add(sheet, [C], { kind: "average", above: true, equal: false, stdDev: 1, format: LOOK }))).toEqual(
			unsupported
		)
		expect(
			await refusal(session, {
				type: "conditionalFormat.manage",
				sheet,
				rules: listed.map(entry => ({ id: entry.id, ranges: entry.ranges, stopIfTrue: true, rule: null }))
			})
		).toEqual(unsupported)
		expect(formats((await saved(session)).content)).toBe(FORMATS.replaceAll("&gt;", ">"))
		session.close()
	})
})

describe("ODS rules the model cannot show, beside edits", () => {
	const YEAR = '<calcext:date-is calcext:date="this-year" calcext:style="Bad"/>'
	const STARS =
		'<calcext:icon-set calcext:icon-set-type="3Stars"><calcext:formatting-entry calcext:value="0" calcext:type="percent"/><calcext:formatting-entry calcext:value="33" calcext:type="percent"/><calcext:formatting-entry calcext:value="67" calcext:type="percent"/></calcext:icon-set>'
	const over = (value: number, column = "A"): string =>
		`<calcext:condition calcext:apply-style-name="Bad" calcext:value=">${value}" calcext:base-cell-address="S.${column}1"/>`
	const format = (column: string, rules: string): string =>
		`<calcext:conditional-format calcext:target-range-address="S.${column}1:S.${column}6">${rules}</calcext:conditional-format>`
	const all = (...list: string[]): string => `<calcext:conditional-formats>${list.join("")}</calcext:conditional-formats>`
	const parts = (written: string): OdsParts => ({ styles: STYLES, body: table("S", ROWS + written, COLUMNS) })
	const unique = { kind: "duplicates", unique: true, format: { ...CF_NO_FORMAT, bold: true } } as const
	const UNIQUE = '<calcext:condition calcext:apply-style-name="Bad" calcext:value="unique" calcext:base-cell-address="S.C1"/>'

	it("stay in their format, between the rules they stand between, when a rule is added elsewhere", async () => {
		const mixed = format("A", STARS + over(3) + YEAR + over(1))
		const { session, sheet } = await open(parts(all(mixed)))

		await ok(session, add(sheet, [C], unique))

		expect(formats((await saved(session)).content)).toBe(all(format("C", UNIQUE), mixed))
		session.close()
	})

	it("keep formats of their own where they stood among the others", async () => {
		const { session, sheet } = await open(parts(all(format("A", STARS), format("B", over(2, "B")), format("A", YEAR))))

		await ok(session, add(sheet, [C], unique))

		expect(formats((await saved(session)).content)).toBe(
			all(format("C", UNIQUE), format("A", STARS), format("B", over(2, "B")), format("A", YEAR))
		)
		session.close()
	})

	it("stay in their format when the rule beside them is edited, and when it is deleted", async () => {
		const { session, sheet } = await open(parts(all(format("A", YEAR + over(3) + STARS))))
		const manage = async (value: string | null): Promise<string> => {
			const listed = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []

			await ok(session, {
				type: "conditionalFormat.manage",
				sheet,
				rules:
					value === null
						? []
						: listed.map(entry => {
								if (entry.rule?.kind !== "cellIs") throw new Error("no comparison")

								return { id: entry.id, ranges: entry.ranges, stopIfTrue: false, rule: { ...entry.rule, value1: value } }
							})
			})

			return formats((await saved(session)).content)
		}

		expect(await manage("4")).toBe(all(format("A", YEAR + over(4) + STARS)))
		expect(await manage(null)).toBe(all(format("A", YEAR + STARS)))
		session.close()
	})

	it("refuse the edit where one holds what cannot be written again", async () => {
		const foreign = YEAR.replace("/>", ' table:name="x"/>')
		const { session, sheet } = await open(parts(all(format("A", foreign))))

		expect(await refusal(session, add(sheet, [C], unique))).toEqual({ reason: "unsupported", detail: "conditionalFormatting" })
		expect(formats((await saved(session)).content)).toBe(all(format("A", foreign)))
		session.close()
	})

	it("moves an unedited rule's formula with its ranges' first cell, past the first row to the last", async () => {
		const formula =
			'<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="S.A4:S.A6">' +
			'<calcext:condition calcext:apply-style-name="Bad" calcext:value="formula-is([.A4]&lt;&gt;[.A3])" calcext:base-cell-address="S.A4"/>' +
			"</calcext:conditional-format></calcext:conditional-formats>"
		const { session, sheet } = await open({ styles: STYLES, body: table("S", ROWS + formula, COLUMNS) })
		const [listed] = (await session.query("conditionalFormat.rules", { sheet }))?.rules ?? []

		if (listed === undefined) throw new Error("no rule")

		await ok(session, {
			type: "conditionalFormat.manage",
			sheet,
			rules: [{ id: listed.id, ranges: [A], stopIfTrue: listed.stopIfTrue, rule: null }]
		})

		const { bytes } = await saved(session)

		session.close()

		const again = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (again.kind !== "opened") throw new Error(again.kind)

		const read = await again.session.query("conditionalFormat.rules", {
			sheet: again.info.sheets[0]?.id ?? 0,
			at: { row: 3, col: 0 }
		})

		expect(read?.rules.map(entry => [entry.ranges, entry.rule?.kind === "expression" ? entry.rule.formula : null])).toEqual([
			[[A], "=A4<>A3"]
		])
		again.session.close()
	})
})

describe("common styles added to styles.xml", () => {
	const style = '<style:style style:name="X" style:family="table-cell"/>'
	const ns = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
	const both = `${ns} xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"`
	const added = (xml: string): string | null => {
		const bytes = withCommonStyles(strToU8(xml), style)

		return bytes === null ? null : strFromU8(bytes)
	}

	it("adds them at the end of office:styles, an empty one or one it creates in its schema place", () => {
		expect(
			added(`<?xml version="1.0"?><office:document-styles ${both}><office:styles><a/></office:styles></office:document-styles>`)
		).toBe(`<?xml version="1.0"?><office:document-styles ${both}><office:styles><a/>${style}</office:styles></office:document-styles>`)
		expect(added(`<office:document-styles ${both}><office:styles/></office:document-styles>`)).toBe(
			`<office:document-styles ${both}><office:styles>${style}</office:styles></office:document-styles>`
		)
		expect(added(`<office:document-styles ${both}><office:automatic-styles/></office:document-styles>`)).toBe(
			`<office:document-styles ${both}><office:styles>${style}</office:styles><office:automatic-styles/></office:document-styles>`
		)
	})

	it("declares the style and fo prefixes where the root binds them otherwise, and finds office's own prefix", () => {
		const other = 'xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'

		expect(added(`<o:document-styles ${other}><o:styles></o:styles></o:document-styles>`)).toBe(
			`<o:document-styles ${other}><o:styles><style:style xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" style:name="X" style:family="table-cell"/></o:styles></o:document-styles>`
		)
		expect(added("<document-styles/>")).toBeNull()
	})
})
