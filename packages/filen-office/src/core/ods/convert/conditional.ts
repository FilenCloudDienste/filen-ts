import { minOf } from "../../arrays"
import type { SheetStyles } from "../../sheet/style/resolve"
import type { XlsxBorderEdge, XlsxColor, XlsxDxf, XlsxStyleTable } from "../../xlsx/model/types"
import { parseRangeRef } from "../../xlsx/write/text"
import { CF_EXT, DATA_BAR_EXT } from "../../sheet/cf/rules"
import { columnName } from "../../sheet/refs/cellRef"
import { booleanAttribute } from "../../xlsx/read/styleRecords"
import { encodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../xml/index"
import { DATES } from "../features"
import { ofSheetName, openFormula } from "../formula/toOf"

// Conditional formats (ECMA-376 Part 1 §18.3.1.18) as LibreOffice's calcext:conditional-formats, which an ODF 1.3
// document of extended conformance carries and LibreOffice reads (the inverse of the reader's features.ts cfRule):
// each rule's look a common cell style in styles.xml. Rules it has no form for (blanks, standard-deviation averages,
// and colour scales, data bars or icon sets outside LibreOffice's forms) are left out and counted.

// ST_TimePeriod (§18.18.82) to LibreOffice's calcext:date names.
const PERIODS: ReadonlyMap<string, string> = new Map(Object.entries(DATES).map(([ods, period]) => [period, ods]))

export interface SheetConditions {
	// calcext:conditional-formats, or "" for none.
	readonly markup: string
	readonly lost: number
}

const OPERATORS: Readonly<Record<string, string>> = {
	equal: "=",
	notEqual: "!=",
	lessThan: "<",
	lessThanOrEqual: "<=",
	greaterThan: ">",
	greaterThanOrEqual: ">="
}

function children(document: XmlDocument, node: number, local: string): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === local) out.push(child)

	return out
}

// Whether a formula names what the document written does not hold (a name or a sheet left out).
export type NamesLeftOut = (formula: string) => boolean

// A formula as calcext:value's expression: OpenFormula without its "of:="; null for one it cannot say or that names
// what is left out.
function expression(formula: string, leftOut: NamesLeftOut | null): string | null {
	if (leftOut?.(formula) === true) return null

	const written = openFormula(formula)

	return "refused" in written ? null : written.text.replace(/^of:=/, "")
}

// fo:border-* (§20.183) for a border edge's style, read back as that style (styles/cell.ts borderEdge).
const BORDER_LINES: Readonly<Record<string, string>> = {
	thin: "0.74pt solid",
	medium: "1.76pt solid",
	thick: "2.49pt solid",
	dashed: "0.74pt dashed",
	dotted: "0.74pt dotted",
	double: "2.01pt double",
	mediumDashed: "1.76pt dashed",
	dashDot: "0.74pt dot-dash",
	mediumDashDot: "1.76pt dot-dash",
	dashDotDot: "0.74pt dot-dot-dash",
	mediumDashDotDot: "1.76pt dot-dot-dash"
}

// Style names a package holds: a style added takes another name, and a look read from one of its styles (by dxf)
// names that style again.
export interface ConditionStyleNames {
	readonly taken: (name: string) => boolean
	readonly read: ReadonlyMap<number, string>
}

// Named styles for rules' looks, in styles.xml.
export class ConditionStyles {
	private readonly names = new Map<number, string>()
	private readonly elements: string[] = []
	private readonly dxfs: readonly XlsxDxf[]
	private readonly color: (color: XlsxColor) => number
	private readonly package: ConditionStyleNames | undefined
	private next = 1

	constructor(styles: XlsxStyleTable, sheetStyles: SheetStyles, names?: ConditionStyleNames) {
		this.dxfs = styles.dxfs
		this.color = color => sheetStyles.color(color)
		this.package = names
	}

	hex(color: XlsxColor): string | null {
		const rgb = this.color(color)

		return rgb < 0 ? null : `#${rgb.toString(16).padStart(6, "0")}`
	}

	get markup(): string {
		return this.elements.join("")
	}

	// A rule read from a package's condition naming no style is written without one again.
	name(dxf: number): string | undefined {
		if (dxf < 0) return this.package === undefined ? undefined : ""

		let name = this.names.get(dxf) ?? this.package?.read.get(dxf)

		if (name !== undefined) return name

		const record = this.dxfs[dxf]

		if (record === undefined) return undefined

		const hex = (color: XlsxColor | undefined): string | undefined => {
			const rgb = color === undefined || color.auto === true ? -1 : this.color(color)

			return rgb < 0 ? undefined : `#${rgb.toString(16).padStart(6, "0")}`
		}
		const font = record.font
		const text: string[] = []

		if (font?.bold !== undefined) text.push(` fo:font-weight="${font.bold ? "bold" : "normal"}"`)
		if (font?.italic !== undefined) text.push(` fo:font-style="${font.italic ? "italic" : "normal"}"`)
		if (font?.strike !== undefined) text.push(` style:text-line-through-style="${font.strike ? "solid" : "none"}"`)
		if (font?.underline !== undefined)
			text.push(
				font.underline === "none"
					? ' style:text-underline-style="none"'
					: ` style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color"${font.underline.startsWith("double") ? ' style:text-underline-type="double"' : ""}`
			)

		const fontColor = hex(font?.color)

		if (fontColor !== undefined) text.push(` fo:color="${fontColor}"`)

		const fill = record.fill
		const background = fill?.kind === "pattern" && fill.pattern !== "none" ? hex(fill.bg ?? fill.fg) : undefined
		const cellProperties: string[] = background === undefined ? [] : [` fo:background-color="${background}"`]
		const edge = (side: string, line: XlsxBorderEdge | undefined): void => {
			const written = line?.style === undefined ? undefined : BORDER_LINES[line.style]
			const color = hex(line?.color)

			if (written !== undefined) cellProperties.push(` fo:border-${side}="${written}${color === undefined ? "" : ` ${color}`}"`)
		}

		edge("left", record.border?.left)
		edge("right", record.border?.right)
		edge("top", record.border?.top)
		edge("bottom", record.border?.bottom)

		const cell = cellProperties.length === 0 ? "" : `<style:table-cell-properties${cellProperties.join("")}/>`

		name = `ConditionalStyle_${String(this.next++)}`

		while (this.package?.taken(name) === true) name = `ConditionalStyle_${String(this.next++)}`

		this.names.set(dxf, name)
		this.elements.push(
			`<style:style style:name="${name}" style:family="table-cell">${cell}${text.length === 0 ? "" : `<style:text-properties${text.join("")}/>`}</style:style>`
		)

		return name
	}
}

// Whether a cfvo's value names what its number is read from (a reference or a name) and is no number itself.
export function readsNumber(value: string): boolean {
	return !Number.isFinite(Number(value))
}

// A cfvo (§18.3.1.11) as a calcext entry's type and value; `automatic`: a data bar end its Excel 2010 half has
// Excel work out ([MS-XLSX] §2.6.75 autoMin, autoMax). A number read from a reference or a name is a formula entry.
// A percent or percentile so has no form (LibreOffice reads it as 0): null in a conversion (`leftOut` given), written
// unchanged for an .ods's own rules, which this package reads back.
function entry(
	document: XmlDocument,
	node: number,
	element: string,
	leftOut: NamesLeftOut | null,
	color?: string,
	automatic = false
): string | null {
	const type = document.attribute(node, "type") ?? "num"
	const value = document.attribute(node, "val") ?? "0"
	const types: Readonly<Record<string, string>> = {
		min: automatic ? "auto-minimum" : "minimum",
		max: automatic ? "auto-maximum" : "maximum",
		percentile: "percentile",
		percent: "percent",
		num: "number"
	}

	if (leftOut !== null && (type === "percent" || type === "percentile") && readsNumber(value)) return null

	const formula = type === "formula" || (type === "num" && readsNumber(value))
	const said = formula ? expression(value, leftOut) : value
	const kind = formula ? "formula" : types[type]

	if (said === null || kind === undefined) return null

	return `<calcext:${element} calcext:value="${escapeAttribute(type === "min" || type === "max" ? "0" : said)}" calcext:type="${kind}"${color === undefined ? "" : ` calcext:color="${color}"`}/>`
}

// The Excel 2010 data bar halves of conditional formatting sections parsed under one root ([MS-XLSX] §2.6.2): each
// x14 data bar's x14:dataBar by its rule's id (upper case), and every other element of their extLst (other x14 rules,
// other extensions), which LibreOffice has no form for.
export interface BarHalves {
	readonly bars: ReadonlyMap<string, number>
	readonly others: readonly number[]
}

const NO_HALVES: BarHalves = { bars: new Map(), others: [] }

// Conditional formatting sections and their extLst as one document, for barHalves to find each rule's half.
export function sectionsDocument(markup: string): XmlDocument {
	return parseXml(encodeUtf8(`<r>${markup}</r>`))
}

export function barHalves(document: XmlDocument): BarHalves {
	const bars = new Map<string, number>()
	const others: number[] = []
	const root = document.documentElement()

	for (const list of children(document, root, "extLst")) {
		for (let ext = document.firstChildElement(list); ext >= 0; ext = document.nextSiblingElement(ext)) {
			const formats =
				document.localName(ext) === "ext" && (document.attribute(ext, "uri") ?? "").toUpperCase() === CF_EXT
					? children(document, ext, "conditionalFormattings")
					: []

			if (formats.length === 0) {
				others.push(ext)

				continue
			}

			for (const format of formats)
				for (let block = document.firstChildElement(format); block >= 0; block = document.nextSiblingElement(block)) {
					for (let rule = document.firstChildElement(block); rule >= 0; rule = document.nextSiblingElement(rule)) {
						const local = document.localName(rule)

						if (local === "sqref") continue

						const id = document.attribute(rule, "id")?.trim().toUpperCase()
						const bar =
							local === "cfRule" && document.attribute(rule, "type") === "dataBar"
								? children(document, rule, "dataBar")[0]
								: undefined

						if (id === undefined || bar === undefined || bars.has(id)) others.push(rule)
						else bars.set(id, bar)
					}
				}
		}
	}

	return { bars, others }
}

// The id (upper case) of the Excel 2010 half a 2007 rule's extLst names, null for none.
export function halfId(document: XmlDocument, rule: number): string | null {
	for (const list of children(document, rule, "extLst"))
		for (const ext of children(document, list, "ext")) {
			if ((document.attribute(ext, "uri") ?? "").toUpperCase() !== DATA_BAR_EXT) continue

			const id = children(document, ext, "id")[0]

			if (id !== undefined) return document.textContent(id).trim().toUpperCase()
		}

	return null
}

// A colour scale, data bar or icon set (§18.3.1.16, §18.3.1.28, §18.3.1.49) as LibreOffice's; undefined for any other
// rule, null for one it cannot say.
function scaleMarkup(
	document: XmlDocument,
	rule: number,
	styles: ConditionStyles,
	halves: BarHalves,
	leftOut: NamesLeftOut | null
): string | null | undefined {
	const type = document.attribute(rule, "type")
	const colorOf = (node: number | undefined): string | null => {
		if (node === undefined) return null

		const rgb = document.attribute(node, "rgb")

		if (rgb !== undefined && /^[0-9A-Fa-f]{8}$/.test(rgb)) return `#${rgb.slice(2).toLowerCase()}`

		const theme = document.attribute(node, "theme")

		return theme === undefined
			? null
			: styles.hex({
					theme: Number(theme),
					...(document.attribute(node, "tint") !== undefined && { tint: Number(document.attribute(node, "tint")) })
				})
	}

	if (type === "colorScale") {
		const scale = children(document, rule, "colorScale")[0]

		if (scale === undefined) return null

		const values = children(document, scale, "cfvo")
		const colors = children(document, scale, "color")

		if (values.length < 2 || values.length > 3 || colors.length !== values.length) return null

		const entries = values.map((node, k) => {
			const color = colorOf(colors[k])

			return color === null ? null : entry(document, node, "color-scale-entry", leftOut, color)
		})

		return entries.some(item => item === null) ? null : `<calcext:color-scale>${entries.join("")}</calcext:color-scale>`
	}

	if (type === "dataBar") {
		const bar = children(document, rule, "dataBar")[0]

		if (bar === undefined) return null

		const id = halfId(document, rule)
		const half = id === null ? undefined : halves.bars.get(id)
		const automatic =
			half === undefined
				? []
				: children(document, half, "cfvo").map(node => /^auto(?:Min|Max)$/.test(document.attribute(node, "type") ?? ""))
		const values = children(document, bar, "cfvo").map((node, k) =>
			entry(document, node, "formatting-entry", leftOut, undefined, automatic[k] === true)
		)
		const color = colorOf(children(document, bar, "color")[0])

		if (values.length !== 2 || values.some(item => item === null) || color === null) return null

		const extended = half === undefined ? "" : barAttributes(document, half, colorOf)

		if (extended === null) return null

		return `<calcext:data-bar calcext:positive-color="${color}"${extended}${booleanAttribute(document, bar, "showValue", true) ? "" : ' calcext:show-value="false"'}>${values.join("")}</calcext:data-bar>`
	}

	if (type === "iconSet") {
		const set = children(document, rule, "iconSet")[0]

		if (set === undefined || booleanAttribute(document, set, "reverse", false) || booleanAttribute(document, set, "custom", false))
			return null

		const values = children(document, set, "cfvo").map(node => entry(document, node, "formatting-entry", leftOut))

		if (values.some(item => item === null)) return null

		return `<calcext:icon-set calcext:icon-set-type="${escapeAttribute(document.attribute(set, "iconSet") ?? "3TrafficLights1")}"${booleanAttribute(document, set, "showValue", true) ? "" : ' calcext:show-value="false"'}>${values.join("")}</calcext:icon-set>`
	}

	return undefined
}

// An Excel 2010 data bar's properties LibreOffice holds ([MS-XLSX] §2.6.30, defaults as its schema's) as calcext
// attributes; null for one it cannot say (a direction of its own, a colour of no RGB). Borders it has no form for.
function barAttributes(document: XmlDocument, bar: number, colorOf: (node: number | undefined) => string | null): string | null {
	const direction = document.attribute(bar, "direction")

	if (direction !== undefined && direction !== "context") return null

	const out: string[] = []

	if (!booleanAttribute(document, bar, "gradient", true)) out.push(' calcext:gradient="false"')

	if (!booleanAttribute(document, bar, "negativeBarColorSameAsPositive", false)) {
		const node = children(document, bar, "negativeFillColor")[0]
		const negative = node === undefined ? "#ff0000" : colorOf(node)

		if (negative === null) return null

		out.push(` calcext:negative-color="${negative}"`)
	}

	const position = document.attribute(bar, "axisPosition")

	if (position === "middle" || position === "none") out.push(` calcext:axis-position="${position}"`)

	const axisNode = children(document, bar, "axisColor")[0]
	const axis = axisNode === undefined ? "#000000" : colorOf(axisNode)

	if (axis === null) return null

	out.push(` calcext:axis-color="${axis}"`)

	const length = (name: string, fallback: number): number => {
		const value = Number(document.attribute(bar, name) ?? fallback)

		return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : fallback
	}
	const min = length("minLength", 10)
	const max = length("maxLength", 90)

	if (min !== 0) out.push(` calcext:min-length="${min}"`)
	if (max !== 100) out.push(` calcext:max-length="${max}"`)

	return out.join("")
}

// One rule's calcext:condition value, null for a rule it has no form for.
function conditionValue(document: XmlDocument, rule: number, leftOut: NamesLeftOut | null): string | null {
	const type = document.attribute(rule, "type") ?? ""
	const formulas = children(document, rule, "formula").map(node => document.textContent(node))
	const quoted = (text: string): string => `"${text.replaceAll('"', '""')}"`

	switch (type) {
		case "cellIs": {
			const operator = document.attribute(rule, "operator") ?? "equal"
			const [first = "", second = ""] = formulas

			if (operator === "between" || operator === "notBetween") {
				const low = expression(first, leftOut)
				const high = expression(second, leftOut)

				return low === null || high === null ? null : `${operator === "notBetween" ? "not-" : ""}between(${low},${high})`
			}

			const value = expression(first, leftOut)
			const symbol = OPERATORS[operator]

			return value === null || symbol === undefined ? null : `${symbol}${value}`
		}
		case "expression": {
			const value = expression(formulas[0] ?? "", leftOut)

			return value === null ? null : `formula-is(${value})`
		}
		case "beginsWith":
		case "endsWith":
		case "containsText":
		case "notContainsText": {
			const text = document.attribute(rule, "text")
			const names: Readonly<Record<string, string>> = {
				beginsWith: "begins-with",
				endsWith: "ends-with",
				containsText: "contains-text",
				notContainsText: "not-contains-text"
			}

			return text === undefined ? null : `${names[type] ?? ""}(${quoted(text)})`
		}
		case "top10": {
			const rank = document.attribute(rule, "rank") ?? "10"
			const bottom = booleanAttribute(document, rule, "bottom", false)
			const percent = booleanAttribute(document, rule, "percent", false)

			return `${bottom ? "bottom" : "top"}-${percent ? "percent" : "elements"}(${rank})`
		}
		case "duplicateValues":
			return "duplicate"
		case "uniqueValues":
			return "unique"
		case "aboveAverage": {
			const above = booleanAttribute(document, rule, "aboveAverage", true)
			const equal = booleanAttribute(document, rule, "equalAverage", false)

			if (document.attribute(rule, "stdDev") !== undefined) return null

			return `${above ? "above" : "below"}-${equal ? "equal-" : ""}average`
		}
		case "containsErrors":
			return "error"
		case "notContainsErrors":
			return "no-error"
		default:
			return null
	}
}

// A conditionalFormatting section's sqref on `sheet` as calcext:target-range-address, with the cell its formulas are
// for (SpreadsheetML's: the top-left cell of the rectangle around the ranges); null for no range.
export function conditionTarget(sqref: string, sheet: string): { readonly target: string; readonly base: string } | null {
	const ranges = sqref.split(/\s+/).flatMap(text => {
		const range = parseRangeRef(text)

		return range === null || range === undefined ? [] : [range]
	})

	if (ranges.length === 0) return null

	const name = ofSheetName(sheet)
	const target = ranges
		.map(
			range =>
				`${name}.${columnName(range.startCol)}${range.startRow + 1}${range.startRow === range.endRow && range.startCol === range.endCol ? "" : `:${name}.${columnName(range.endCol)}${range.endRow + 1}`}`
		)
		.join(" ")
	const base = `${name}.${columnName(minOf(ranges.map(range => range.startCol)))}${minOf(ranges.map(range => range.startRow)) + 1}`

	return { target, base }
}

// One cfRule as a calcext condition, colour scale, data bar, icon set or date condition, its formulas for `base`;
// null for a rule LibreOffice has no form for, or one written with a formula naming what is left out (`leftOut`, a
// conversion's; null for an .ods's own rules, whose percent and percentile thresholds stay as they were read).
export function conditionMarkup(
	document: XmlDocument,
	rule: number,
	base: string,
	styles: ConditionStyles,
	halves: BarHalves,
	leftOut: NamesLeftOut | null = null
): string | null {
	const scale = scaleMarkup(document, rule, styles, halves, leftOut)

	if (scale !== undefined) return scale

	const dxf = Number(document.attribute(rule, "dxfId") ?? "-1")
	const style = styles.name(dxf)

	// A Date Occurring (§18.3.1.10 @timePeriod): calcext:date-is, which has no value or base cell.
	if (document.attribute(rule, "type") === "timePeriod") {
		const date = PERIODS.get(document.attribute(rule, "timePeriod") ?? "")

		return date === undefined || style === undefined
			? null
			: `<calcext:date-is calcext:date="${date}" calcext:style="${escapeAttribute(style)}"/>`
	}

	const value = conditionValue(document, rule, leftOut)

	if (value === null || style === undefined) return null

	return `<calcext:condition calcext:apply-style-name="${escapeAttribute(style)}" calcext:value="${escapeAttribute(value)}" calcext:base-cell-address="${escapeAttribute(base)}"/>`
}

// The Excel 2010 rules LibreOffice has no form for: x14 rules of their own, and halves no 2007 rule names (`named`).
function strayRules(document: XmlDocument, halves: BarHalves, named: ReadonlySet<string>): number {
	let stray = halves.others.filter(
		node => document.localName(node) === "cfRule" || children(document, node, "conditionalFormattings").length > 0
	).length

	for (const id of halves.bars.keys()) if (!named.has(id)) stray++

	return stray
}

// A sheet's conditional formatting sections, with the extLst holding its Excel 2010 rules, as
// calcext:conditional-formats.
export function sheetConditions(
	sections: readonly string[],
	sheet: string,
	styles: ConditionStyles,
	leftOut: NamesLeftOut
): SheetConditions {
	if (sections.length === 0) return { markup: "", lost: 0 }

	const document = sectionsDocument(sections.join(""))
	const halves = barHalves(document)
	const named = new Set<string>()
	const formats: string[] = []
	let lost = 0

	for (const section of children(document, document.documentElement(), "conditionalFormatting")) {
		const place = conditionTarget(document.attribute(section, "sqref") ?? "", sheet)
		const rules = children(document, section, "cfRule").sort(
			(a, b) => Number(document.attribute(a, "priority") ?? "0") - Number(document.attribute(b, "priority") ?? "0")
		)
		const conditions: string[] = []

		for (const rule of rules) {
			const id = halfId(document, rule)
			const half = id === null ? undefined : halves.bars.get(id)

			if (id !== null) named.add(id)

			let condition = place === null ? null : conditionMarkup(document, rule, place.base, styles, halves, leftOut)

			// A bar's border has no form.
			if (condition === null || (half !== undefined && booleanAttribute(document, half, "border", false))) lost++
			// A bar whose half has none is written without it.
			if (condition === null && half !== undefined && place !== null)
				condition = conditionMarkup(document, rule, place.base, styles, NO_HALVES, leftOut)

			if (condition !== null) conditions.push(condition)
		}

		if (place !== null && conditions.length > 0)
			formats.push(
				`<calcext:conditional-format calcext:target-range-address="${escapeAttribute(place.target)}">${conditions.join("")}</calcext:conditional-format>`
			)
	}

	return {
		markup: formats.length === 0 ? "" : `<calcext:conditional-formats>${formats.join("")}</calcext:conditional-formats>`,
		lost: lost + strayRules(document, halves, named)
	}
}
