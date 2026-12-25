import type { SheetId, SheetLocale, SheetRange, SheetRefusalReason, SheetRgb } from "../../sheet/protocol"
import type { SheetChangeSink, SheetHandled } from "../../sheet/registry"
import { impliedFormula } from "../../sheet/cf/conditional"
import {
	cfFormatOf,
	cfSpecOf,
	CF_CELL_OPERATORS,
	CF_ICON_SETS,
	CF_TEXT_OPERATORS,
	CF_TIME_PERIODS,
	sameCfFormat,
	type SheetCfFormat,
	type SheetCfRuleChange,
	type SheetCfRuleEntry,
	type SheetCfRuleSpec,
	type SheetCfThreshold
} from "../../sheet/cf/edit"
import { textNumber, numberText } from "../../sheet/cf/formula/values"
import {
	CF_EXT,
	DATA_BAR_EXT,
	MAX_CF_RANGES,
	MAX_CF_RULE_RANGES,
	MAX_CF_RULES,
	cfBlockSqref,
	cfRuleNodes,
	parseSections,
	readCfRules,
	X14_NS,
	XM_NS,
	type CfRuleNode
} from "../../sheet/cf/rules"
import { sectionMarkup } from "../../sheet/cf/sections"
import { unwritableText } from "../../sheet/numfmt/edit"
import { cellName } from "../../sheet/refs/cellRef"
import { ruleFormulaAt } from "../../sheet/refs/formulaRefs"
import { decodeUtf8, encodeUtf8, escapeAttribute, escapeText, parseXml, XmlEditor, type XmlDocument } from "../../xml/index"
import { childElements } from "../read/styleRecords"
import { RefRefused } from "../refs/catalogue"
import { formatSqref, parseSqref } from "../refs/sqref"
import { refState } from "../refs/state"
import type { XlsxDxf, XlsxSheetModel } from "../model/types"
import { entryYear, readEntry } from "./cells"
import type { XlsxDocument } from "./document"
import { anchorOf, elementPrefix, moved, rangesFit, typedFormula, without, type Bound } from "./dv"

// Conditional formats added, edited, reordered and cleared (ECMA-376 Part 1 §18.3.1.18 conditionalFormatting,
// §18.3.1.10 cfRule; [MS-XLSX] §2.6.2 for the Excel 2010 half of a data bar). The sheet's conditionalFormatting
// sections and extLst are written again through the reference catalogue's state, so structure edits go on moving
// them: rules left as they were keep their bytes, a block whose rules all stay keeps its own.

// Excel's limit on a string constant in a formula.
const MAX_TEXT = 255
const NEGATIVE_COLOR = 0xff0000

type Refused = { readonly refused: SheetRefusalReason }

function qualify(prefix: string, local: string): string {
	return prefix === "" ? local : `${prefix}:${local}`
}

function argb(rgb: SheetRgb): string {
	return ((0xff000000 | rgb) >>> 0).toString(16).toUpperCase().padStart(8, "0")
}

function attributes(list: readonly (readonly [string, string | number | null | false])[]): string {
	return list
		.filter((entry): entry is readonly [string, string | number] => entry[1] !== null && entry[1] !== false)
		.map(([name, value]) => ` ${name}="${escapeAttribute(String(value))}"`)
		.join("")
}

// The dxf of a highlighting rule's format: Excel writes a solid fill's colour as both colours.
export function cfDxf(format: SheetCfFormat): XlsxDxf {
	const color = format.color === null ? undefined : { argb: Number.parseInt(argb(format.color), 16) }
	const font = {
		...(format.bold && { bold: true }),
		...(format.italic && { italic: true }),
		...(format.underline && { underline: "single" as const }),
		...(format.strike && { strike: true }),
		...(color !== undefined && { color })
	}
	const fill = format.fill === null ? undefined : { argb: Number.parseInt(argb(format.fill), 16) }
	const edge = format.border === null ? undefined : { style: "thin" as const, color: { argb: Number.parseInt(argb(format.border), 16) } }

	return {
		...(Object.keys(font).length > 0 && { font }),
		...(fill !== undefined && { fill: { kind: "pattern" as const, pattern: "solid" as const, fg: fill, bg: fill } }),
		...(edge !== undefined && { border: { left: edge, right: edge, top: edge, bottom: edge } })
	}
}

// Where a rule is written: its ranges, the cell its formulas are typed for, the session's locale and the
// worksheet's element prefix.
interface Writing {
	readonly document: XlsxDocument
	readonly ranges: readonly SheetRange[]
	readonly at: { readonly row: number; readonly col: number }
	readonly locale: SheetLocale | undefined
	readonly prefix: string
}

// What a data bar's Excel 2010 half held that the dialogs do not edit (lengths, direction, axis, negative bar colours):
// its x14:dataBar attributes and its colour elements' attributes by local name.
export interface KeptBar {
	readonly attributes: ReadonlyMap<string, string>
	readonly colors: ReadonlyMap<string, readonly (readonly [string, string])[]>
}

// A formula typed for the active cell, written for the top-left cell around the ranges.
function relative(formula: string, writing: Writing): string {
	const anchor = anchorOf(writing.ranges)

	return writing.at.row === anchor.row && writing.at.col === anchor.col ? formula : moved(formula, writing.at, anchor)
}

function formulaOf(typed: string, writing: Writing): Bound {
	const text = typed.trim()
	const formula = typedFormula(text.startsWith("=") ? text.slice(1) : text, writing.locale)

	return "refused" in formula ? formula : { formula: relative(formula.formula, writing) }
}

// A value a cell is compared with, as typed: "=" and a formula, a number (a date or time as its serial), a
// truth value, else text (a string constant).
function valueOf(typed: string, writing: Writing): Bound {
	const text = typed.trim()

	if (text.startsWith("=")) return formulaOf(text, writing)
	if (text === "") return { refused: "formula" }

	const entry = readEntry(text, false, writing.document.date1904, writing.locale, entryYear(writing.document))

	if (entry.type === "number") return { formula: numberText(entry.value) }
	if (entry.type === "boolean") return { formula: entry.value ? "TRUE" : "FALSE" }
	if (text.length > MAX_TEXT) return { refused: "tooLarge" }

	return { formula: `"${text.replace(/"/gu, '""')}"` }
}

// A threshold's value: "=" and a formula, or a number (0 to 100 for a percent or percentile).
function thresholdValue(threshold: SheetCfThreshold, writing: Writing): Bound | Refused {
	const text = threshold.value.trim()

	if (unwritableText(text)) return { refused: "unsupported" }

	if (threshold.kind === "formula" || text.startsWith("=")) return formulaOf(text, writing)

	const entry = readEntry(text, false, writing.document.date1904, writing.locale, entryYear(writing.document))

	if (entry.type !== "number") return { refused: "formula" }
	if ((threshold.kind === "percent" || threshold.kind === "percentile") && (entry.value < 0 || entry.value > 100))
		return { refused: "formula" }

	return { formula: numberText(entry.value) }
}

// A threshold as a 2007 cfvo, or as an Excel 2010 one (its value an xm:f), `end` naming a data bar's end.
function cfvoMarkup(threshold: SheetCfThreshold, writing: Writing, x14: boolean, end: "min" | "max" | null): string | Refused {
	let type: string = threshold.kind

	if (threshold.kind === "auto") {
		if (end === null) return { refused: "formula" }

		type = x14 ? (end === "min" ? "autoMin" : "autoMax") : end
	}

	const gte = threshold.gte ? null : "0"
	const tag = x14 ? "x14:cfvo" : qualify(writing.prefix, "cfvo")

	if (type === "min" || type === "max" || type === "autoMin" || type === "autoMax") return `<${tag}${attributes([["type", type]])}/>`

	const value = thresholdValue(threshold, writing)

	if ("refused" in value) return { refused: value.refused }

	return x14
		? `<${tag}${attributes([
				["type", type],
				["gte", gte]
			])}><xm:f>${escapeText(value.formula)}</xm:f></${tag}>`
		: `<${tag}${attributes([
				["type", type],
				["val", value.formula],
				["gte", gte]
			])}/>`
}

function joined(parts: readonly (string | Refused)[]): string | Refused {
	let out = ""

	for (const part of parts) {
		if (typeof part !== "string") return part

		out += part
	}

	return out
}

const TEXT_OPERATOR: Readonly<Record<(typeof CF_TEXT_OPERATORS)[number], string>> = {
	containsText: "containsText",
	notContainsText: "notContains",
	beginsWith: "beginsWith",
	endsWith: "endsWith"
}

function isOneOf<T extends string>(list: readonly T[], value: string): value is T {
	return (list as readonly string[]).includes(value)
}

// A dxf for a highlighting rule's format, appended to the workbook's styles.
function appendedDxf(document: XlsxDocument): (format: SheetCfFormat) => number {
	return format => {
		const id = document.workbook.styles.appendDxf(cfDxf(format))

		document.workbook.changes.stylesAppended()

		return id
	}
}

// A new rule's markup: the 2007 rule, and for a data bar its Excel 2010 half (as Excel writes one, so its bars
// start at zero and negative values draw from an axis; what `kept` holds of the half it replaces as that was).
// `dxfOf` gives a highlighting rule's dxf, called only once the rule is known to be written.
export function cfRuleMarkup(
	spec: SheetCfRuleSpec,
	writing: Writing,
	priority: number,
	stopIfTrue: boolean,
	dxfOf: (format: SheetCfFormat) => number = appendedDxf(writing.document),
	guid: () => string = newGuid,
	kept: KeptBar | null = null
): { readonly main: string; readonly x14: string | null } | Refused {
	const tag = qualify(writing.prefix, "cfRule")
	const formulaTag = qualify(writing.prefix, "formula")
	const cell = cellName(anchorOf(writing.ranges).row, anchorOf(writing.ranges).col)
	const common = (type: string): [string, string | number | null][] => [
		["type", type],
		["priority", priority],
		["stopIfTrue", stopIfTrue ? "1" : null]
	]
	const formulas = (list: readonly string[]): string => list.map(f => `<${formulaTag}>${escapeText(f)}</${formulaTag}>`).join("")
	const rule = (attrs: readonly (readonly [string, string | number | null | false])[], children: string): string =>
		children === "" ? `<${tag}${attributes(attrs)}/>` : `<${tag}${attributes(attrs)}>${children}</${tag}>`
	const highlight = (
		type: string,
		extra: readonly (readonly [string, string | number | null | false])[],
		children: string,
		format: SheetCfFormat
	): { readonly main: string; readonly x14: null } => ({
		main: rule([["type", type], ["dxfId", dxfOf(format)], ...common(type).slice(1), ...extra], children),
		x14: null
	})

	switch (spec.kind) {
		case "cellIs": {
			if (!isOneOf(CF_CELL_OPERATORS, spec.operator)) return { refused: "unsupported" }

			const two = spec.operator === "between" || spec.operator === "notBetween"
			const values: string[] = []

			for (const typed of two ? [spec.value1, spec.value2] : [spec.value1]) {
				if (unwritableText(typed)) return { refused: "unsupported" }

				const value = valueOf(typed, writing)

				if ("refused" in value) return { refused: value.refused }

				values.push(value.formula)
			}

			return highlight("cellIs", [["operator", spec.operator]], formulas(values), spec.format)
		}
		case "text": {
			if (!isOneOf(CF_TEXT_OPERATORS, spec.operator)) return { refused: "unsupported" }
			if (spec.text === "") return { refused: "formula" }
			if (unwritableText(spec.text)) return { refused: "unsupported" }
			if (spec.text.length > MAX_TEXT) return { refused: "tooLarge" }

			const implied = impliedFormula({ type: spec.operator, text: spec.text, timePeriod: null }, cell) ?? ""

			return highlight(
				spec.operator,
				[
					["operator", TEXT_OPERATOR[spec.operator]],
					["text", spec.text]
				],
				formulas([implied]),
				spec.format
			)
		}
		case "timePeriod": {
			if (!isOneOf(CF_TIME_PERIODS, spec.period)) return { refused: "unsupported" }

			const implied = impliedFormula({ type: "timePeriod", text: null, timePeriod: spec.period }, cell) ?? ""

			return highlight("timePeriod", [["timePeriod", spec.period]], formulas([implied]), spec.format)
		}
		case "blanks":
		case "errors": {
			const type =
				spec.kind === "blanks"
					? spec.not
						? "notContainsBlanks"
						: "containsBlanks"
					: spec.not
						? "notContainsErrors"
						: "containsErrors"

			return highlight(type, [], formulas([impliedFormula({ type, text: null, timePeriod: null }, cell) ?? ""]), spec.format)
		}
		case "duplicates":
			return highlight(spec.unique ? "uniqueValues" : "duplicateValues", [], "", spec.format)
		case "top10": {
			// Excel takes 1 to 1000 items, or 1 to 100 percent.
			if (!Number.isInteger(spec.rank) || spec.rank < 1 || spec.rank > (spec.percent ? 100 : 1000)) return { refused: "formula" }

			return highlight(
				"top10",
				[
					["percent", spec.percent ? "1" : null],
					["bottom", spec.bottom ? "1" : null],
					["rank", spec.rank]
				],
				"",
				spec.format
			)
		}
		case "average": {
			if (!Number.isInteger(spec.stdDev) || spec.stdDev < 0 || spec.stdDev > 3) return { refused: "formula" }

			return highlight(
				"aboveAverage",
				[
					["aboveAverage", spec.above ? null : "0"],
					["equalAverage", spec.equal ? "1" : null],
					["stdDev", spec.stdDev === 0 ? null : spec.stdDev]
				],
				"",
				spec.format
			)
		}
		case "expression": {
			if (unwritableText(spec.formula)) return { refused: "unsupported" }

			const formula = formulaOf(spec.formula, writing)

			if ("refused" in formula) return { refused: formula.refused }

			return highlight("expression", [], formulas([formula.formula]), spec.format)
		}
		case "colorScale": {
			if (spec.points.length !== 2 && spec.points.length !== 3) return { refused: "unsupported" }

			const cfvos = joined(spec.points.map(point => cfvoMarkup(point.threshold, writing, false, null)))

			if (typeof cfvos !== "string") return cfvos

			const colorTag = qualify(writing.prefix, "color")
			const colors = spec.points.map(point => `<${colorTag} rgb="${argb(point.color)}"/>`).join("")
			const scale = qualify(writing.prefix, "colorScale")

			return { main: rule(common("colorScale"), `<${scale}>${cfvos}${colors}</${scale}>`), x14: null }
		}
		case "dataBar": {
			const min2007 = cfvoMarkup(spec.min, writing, false, "min")
			const max2007 = cfvoMarkup(spec.max, writing, false, "max")
			const min2010 = cfvoMarkup(spec.min, writing, true, "min")
			const max2010 = cfvoMarkup(spec.max, writing, true, "max")
			const ends = joined([min2007, max2007])
			const ends2010 = joined([min2010, max2010])

			if (typeof ends !== "string") return ends
			if (typeof ends2010 !== "string") return ends2010

			const bar = qualify(writing.prefix, "dataBar")
			const color = argb(spec.color)
			const showValue = attributes([["showValue", spec.showValue ? null : "0"]])

			const id = guid()
			const extList = qualify(writing.prefix, "extLst")
			const ext = qualify(writing.prefix, "ext")
			const main = rule(
				common("dataBar"),
				`<${bar}${showValue}>${ends}<${qualify(writing.prefix, "color")} rgb="${color}"/></${bar}>` +
					`<${extList}><${ext} uri="${DATA_BAR_EXT}" xmlns:x14="${X14_NS}"><x14:id>${id}</x14:id></${ext}></${extList}>`
			)
			const border = spec.gradient ? `<x14:borderColor rgb="${color}"/>` : ""
			const keptAttribute = (name: string): string | null => kept?.attributes.get(name) ?? null
			const keptColor = (local: string, rgb: number): string => {
				const own = kept?.colors.get(local)

				return `<x14:${local}${own === undefined ? ` rgb="${argb(rgb)}"` : attributes(own)}/>`
			}
			const negative =
				keptColor("negativeFillColor", NEGATIVE_COLOR) + (spec.gradient ? keptColor("negativeBorderColor", NEGATIVE_COLOR) : "")
			const x14 =
				`<x14:cfRule type="dataBar" id="${id}"><x14:dataBar${attributes([
					["minLength", keptAttribute("minLength") ?? 0],
					["maxLength", keptAttribute("maxLength") ?? 100],
					["showValue", spec.showValue ? null : "0"],
					["border", spec.gradient ? "1" : null],
					["gradient", spec.gradient ? null : "0"],
					["direction", keptAttribute("direction")],
					["negativeBarColorSameAsPositive", keptAttribute("negativeBarColorSameAsPositive")],
					[
						"negativeBarBorderColorSameAsPositive",
						keptAttribute("negativeBarBorderColorSameAsPositive") ?? (spec.gradient ? "0" : null)
					],
					["axisPosition", keptAttribute("axisPosition")]
				])}>` +
				`${ends2010}<x14:fillColor rgb="${color}"/>${border}${negative}${keptColor("axisColor", 0)}</x14:dataBar></x14:cfRule>`

			return { main, x14 }
		}
		case "iconSet": {
			if (!isOneOf(CF_ICON_SETS, spec.set)) return { refused: "unsupported" }

			const count = Number(spec.set.charAt(0))

			if (spec.thresholds.length !== count - 1) return { refused: "formula" }

			const cfvos = joined([
				`<${qualify(writing.prefix, "cfvo")} type="percent" val="0"/>`,
				...spec.thresholds.map(threshold => cfvoMarkup(threshold, writing, false, null))
			])

			if (typeof cfvos !== "string") return cfvos

			const set = qualify(writing.prefix, "iconSet")

			return {
				main: rule(
					common("iconSet"),
					`<${set}${attributes([
						["iconSet", spec.set === "3TrafficLights1" ? null : spec.set],
						["showValue", spec.showValue ? null : "0"],
						["reverse", spec.reverse ? "1" : null]
					])}>${cfvos}</${set}>`
				),
				x14: null
			}
		}
	}
}

// What the Excel 2010 half of a data bar rule holds that the dialogs do not edit; null for a rule without one.
function keptBar(markup: CfMarkup, node: CfRuleNode): KeptBar | null {
	const at = node.x14
		? { document: node.document, node: node.node }
		: node.linked === null || markup.ext === null
			? null
			: { document: markup.ext, node: node.linked.node }

	if (at === null) return null

	const { document } = at
	const bar = [...childElements(document, at.node)].find(child => document.localName(child) === "dataBar")

	if (bar === undefined) return null

	const own = (element: number): [string, string][] =>
		document
			.attributes(element)
			.filter(({ name }) => name !== "xmlns" && !name.startsWith("xmlns:"))
			.map(({ name, value }) => [name, value])
	const colors = new Map<string, readonly (readonly [string, string])[]>()

	for (const child of childElements(document, bar)) {
		const local = document.localName(child)

		if (local === "negativeFillColor" || local === "negativeBorderColor" || local === "axisColor") colors.set(local, own(child))
	}

	return { attributes: new Map(own(bar)), colors }
}

function newGuid(): string {
	return `{${globalThis.crypto.randomUUID().toUpperCase()}}`
}

// How far the first cell of a rule's ranges moves.
interface Shift {
	readonly rows: number
	readonly cols: number
}

// null for ranges whose first cell stays, or that had none.
function shiftOf(from: readonly SheetRange[], to: readonly SheetRange[]): Shift | null {
	if (from.length === 0 || to.length === 0) return null

	const first = anchorOf(from)
	const next = anchorOf(to)

	return first.row === next.row && first.col === next.col ? null : { rows: next.row - first.row, cols: next.col - first.col }
}

// A rule as written again: attributes set (null removes one) and, where its ranges' first cell moved, its formulas
// and formula thresholds moved with it, wrapping round the sheet's edges as rules read them. Its bytes as they were
// when nothing changes.
function editedRule(raw: string, set: ReadonlyMap<string, string | null>, shift: Shift | null): string {
	if (set.size === 0 && shift === null) return raw

	const document = parseXml(encodeUtf8(raw))
	const editor = new XmlEditor(document)
	const root = document.documentElement()

	for (const [name, value] of set) {
		const current = document.attribute(root, name)

		if (value === null) {
			if (current !== undefined) editor.removeAttribute(root, name)
		} else if (current !== value) editor.setAttribute(root, name, value)
	}

	if (shift !== null) {
		const visit = (node: number): void => {
			for (const child of childElements(document, node)) {
				const local = document.localName(child)

				if (local === "formula" || local === "f") {
					editor.setText(child, ruleFormulaAt(document.textContent(child), shift.rows, shift.cols))
				} else {
					const value = local === "cfvo" ? document.attribute(child, "val") : undefined

					if (value !== undefined && textNumber(value) === null)
						editor.setAttribute(child, "val", ruleFormulaAt(value, shift.rows, shift.cols))

					visit(child)
				}
			}
		}

		visit(root)
	}

	return editor.changed ? decodeUtf8(editor.serialize()) : raw
}

// One part of a rule as written: a 2007 rule or an Excel 2010 one, where it came from (null: new) and the ranges
// it is to apply to.
interface Part {
	readonly x14: boolean
	readonly origin: { readonly block: number; readonly node: number } | null
	readonly markup: string
	readonly sqref: string
}

// Blocks whose ranges an edit changes (by their node), 2007 and Excel 2010 ones.
interface Overrides {
	readonly main: ReadonlyMap<number, string>
	readonly x14: ReadonlyMap<number, string>
}

const NO_OVERRIDES: Overrides = { main: new Map(), x14: new Map() }

function rawOf(document: XmlDocument, node: number): string {
	return decodeUtf8(document.raw(node))
}

function openTag(document: XmlDocument, node: number, sqref: string | null): string {
	return `<${document.name(node)}${document
		.attributes(node)
		.map(({ name, value }) => ` ${name}="${escapeAttribute(name === "sqref" && sqref !== null ? sqref : value)}"`)
		.join("")}>`
}

// A block's ranges, read once: as parsed and as written again (normalised).
interface BlockRanges {
	readonly ranges: readonly SheetRange[]
	readonly sqref: string
}

const NO_RANGES: BlockRanges = { ranges: [], sqref: "" }

// The sheet's conditional formatting as written now.
class CfMarkup {
	readonly main: XmlDocument | null
	readonly ext: XmlDocument | null
	readonly nodes: readonly CfRuleNode[]
	private readonly blocks = new Map<string, BlockRanges>()
	private workDone: number | null = null

	constructor(main: XmlDocument | null, ext: XmlDocument | null) {
		this.main = main
		this.ext = ext
		this.nodes = cfRuleNodes(main, ext)
	}

	private block(x14: boolean, block: number): BlockRanges {
		const document = x14 ? this.ext : this.main

		if (document === null) return NO_RANGES

		const key = `${x14 ? "x" : "m"}${String(block)}`
		let entry = this.blocks.get(key)

		if (entry === undefined) {
			const ranges = parseSqref(cfBlockSqref({ document, block, x14 })) ?? []

			entry = { ranges, sqref: formatSqref(ranges) }
			this.blocks.set(key, entry)
		}

		return entry
	}

	// The ranges a block applies to now, by its node in its document.
	ranges(x14: boolean, block: number): readonly SheetRange[] {
		return this.block(x14, block).ranges
	}

	// The same, normalised as written.
	sqref(x14: boolean, block: number): string {
		return this.block(x14, block).sqref
	}

	// Rules times the ranges each applies to, as the reader bounds them (a data bar's Excel 2010 half is part of its
	// rule, not counted again); null past those bounds (a hostile file), whose edits would cost what the reader
	// refuses to.
	work(): number | null {
		if (this.workDone !== null) return this.workDone
		if (this.nodes.length > MAX_CF_RULES) return null

		let work = 0

		for (const node of this.nodes) {
			const own = this.ranges(node.x14, node.block).length
			const linked = node.linked === null ? 0 : this.ranges(true, node.linked.block).length

			if (own > MAX_CF_RANGES || linked > MAX_CF_RANGES) return null

			work += own

			if (work > MAX_CF_RULE_RANGES) return null
		}

		this.workDone = work

		return work
	}

	// The rectangle around the ranges of `nodes`' blocks.
	bounds(nodes: readonly CfRuleNode[], more: readonly SheetRange[] = []): SheetRange | null {
		const seen = new Set<string>()
		const ranges: SheetRange[] = [...more]

		for (const node of nodes) {
			const key = `${node.x14 ? "x" : "m"}${String(node.block)}`

			if (seen.has(key)) continue

			seen.add(key)

			for (const range of this.ranges(node.x14, node.block)) ranges.push(range)
		}

		return boundsOf(ranges)
	}

	// The ranges a block is to apply to: as `moved` says, else as now.
	target(x14: boolean, block: number, moved: Overrides = NO_OVERRIDES): string {
		return (x14 ? moved.x14 : moved.main).get(block) ?? this.sqref(x14, block)
	}

	// The parts a rule as it is keeps: its own and a data bar's Excel 2010 half, which keeps its block's ranges while
	// the rule's are unchanged (several bars may name one half over ranges of its own) and follows them otherwise, to
	// `ranges`, its formulas moved from its own first cell.
	parts(node: CfRuleNode, markup: string, sqref: string, ranges: readonly SheetRange[] = []): Part[] {
		const parts: Part[] = [{ x14: node.x14, origin: { block: node.block, node: node.node }, markup, sqref }]

		if (node.linked !== null && this.ext !== null) {
			const follows = sqref !== this.sqref(node.x14, node.block)
			const raw = rawOf(this.ext, node.linked.node)

			parts.push({
				x14: true,
				origin: node.linked,
				markup: follows ? editedRule(raw, new Map(), shiftOf(this.ranges(true, node.linked.block), ranges)) : raw,
				sqref: follows ? sqref : this.sqref(true, node.linked.block)
			})
		}

		return parts
	}

	// The sections written with `parts` (their order the order of the rules in each block) and the blocks whose
	// ranges change (`ranges`, by block, a part placed there taking them).
	write(parts: readonly Part[], prefix: string, moved: Overrides = NO_OVERRIDES): { main: string; ext: string } {
		const placed = new Map<string, string[]>()
		const added = { main: new Map<string, string[]>(), x14: new Map<string, string[]>() }
		const keyOf = (x14: boolean, block: number): string => `${x14 ? "x" : "m"}${String(block)}`
		const target = (x14: boolean, block: number): string => this.target(x14, block, moved)

		// The markups written for each Excel 2010 rule node: several 2007 data bars may name one (matched by its id),
		// each markup of it written once.
		const halves = new Map<number, Set<string>>()

		for (const part of parts) {
			if (part.x14 && part.origin !== null) {
				const written = halves.get(part.origin.node)

				if (written === undefined) halves.set(part.origin.node, new Set([part.markup]))
				else if (written.has(part.markup)) continue
				else written.add(part.markup)
			}

			if (part.origin !== null && target(part.x14, part.origin.block) === part.sqref) {
				const key = keyOf(part.x14, part.origin.block)
				const list = placed.get(key) ?? []

				list.push(part.markup)
				placed.set(key, list)
			} else {
				const map = part.x14 ? added.x14 : added.main
				const list = map.get(part.sqref) ?? []

				list.push(part.markup)
				map.set(part.sqref, list)
			}
		}

		// A block written again: its own bytes while its rules and ranges are as they were.
		const block = (document: XmlDocument, node: number, x14: boolean): string => {
			const rules = placed.get(keyOf(x14, node)) ?? []

			if (rules.length === 0) return ""

			const before = [...childElements(document, node)].filter(child => document.localName(child) === "cfRule")
			const sqref = (x14 ? moved.x14 : moved.main).get(node)

			if (
				sqref === undefined &&
				rules.length === before.length &&
				rules.every((markup, i) => markup === rawOf(document, before[i] ?? -1))
			)
				return rawOf(document, node)

			const rest = [...childElements(document, node)].filter(child => document.localName(child) !== "cfRule")

			if (!x14)
				return `${openTag(document, node, sqref ?? null)}${rules.join("")}${rest.map(child => rawOf(document, child)).join("")}</${document.name(node)}>`

			const tail = rest
				.map(child =>
					document.localName(child) === "sqref" && sqref !== undefined
						? `<${document.name(child)}>${escapeText(sqref)}</${document.name(child)}>`
						: rawOf(document, child)
				)
				.join("")

			return `${openTag(document, node, null)}${rules.join("")}${tail}</${document.name(node)}>`
		}

		const main: string[] = []

		if (this.main !== null)
			for (const node of childElements(this.main, this.main.documentElement()))
				main.push(this.main.localName(node) === "conditionalFormatting" ? block(this.main, node, false) : rawOf(this.main, node))

		const cfTag = qualify(prefix, "conditionalFormatting")

		for (const [sqref, rules] of added.main) main.push(`<${cfTag} sqref="${escapeAttribute(sqref)}">${rules.join("")}</${cfTag}>`)

		const newX14 = [...added.x14].map(
			([sqref, rules]) =>
				`<x14:conditionalFormatting xmlns:x14="${X14_NS}" xmlns:xm="${XM_NS}">${rules.join("")}<xm:sqref>${escapeText(sqref)}</xm:sqref></x14:conditionalFormatting>`
		)

		return { main: main.join(""), ext: this.writeExt(block, newX14.join(""), prefix) }
	}

	private writeExt(block: (document: XmlDocument, node: number, x14: boolean) => string, added: string, prefix: string): string {
		const document = this.ext
		const listTag = qualify(prefix, "extLst")
		const extTag = qualify(prefix, "ext")
		const newExt = (content: string): string =>
			`<${extTag} uri="${CF_EXT}" xmlns:x14="${X14_NS}"><x14:conditionalFormattings>${content}</x14:conditionalFormattings></${extTag}>`

		if (document === null) return added === "" ? "" : `<${listTag}>${newExt(added)}</${listTag}>`

		// What each extension list becomes: its conditional formatting extensions' new content ("" drops one), and
		// whether any extension is left in it.
		const plans: { list: number; contents: Map<number, string>; append: string; kept: number }[] = []
		let pending = added

		for (const list of childElements(document, document.documentElement())) {
			if (document.localName(list) !== "extLst") continue

			const plan = { list, contents: new Map<number, string>(), append: "", kept: 0 }

			for (const ext of childElements(document, list)) {
				if (document.localName(ext) !== "ext") continue

				const holder =
					(document.attribute(ext, "uri") ?? "").toUpperCase() === CF_EXT
						? [...childElements(document, ext)].find(child => document.localName(child) === "conditionalFormattings")
						: undefined

				if (holder === undefined) {
					plan.kept++

					continue
				}

				const content =
					[...childElements(document, holder)]
						.map(node =>
							document.localName(node) === "conditionalFormatting" ? block(document, node, true) : rawOf(document, node)
						)
						.join("") + pending

				pending = ""
				plan.contents.set(ext, content)

				if (content !== "") plan.kept++
			}

			if (pending !== "") {
				plan.append = newExt(pending)
				plan.kept++
				pending = ""
			}

			plans.push(plan)
		}

		const editor = new XmlEditor(document)

		for (const plan of plans) {
			if (plan.kept === 0) {
				editor.remove(plan.list)

				continue
			}

			for (const [ext, content] of plan.contents) {
				const holder = [...childElements(document, ext)].find(child => document.localName(child) === "conditionalFormattings") ?? -1

				if (content === "") editor.remove(ext)
				else if (
					document.isSelfClosing(holder) ||
					content !== decodeUtf8(document.bytes.subarray(document.contentStart(holder), document.contentEnd(holder)))
				)
					editor.setContent(holder, content)
			}

			if (plan.append !== "") editor.append(plan.list, plan.append)
		}

		const text = editor.changed ? decodeUtf8(editor.serialize()) : decodeUtf8(document.bytes)
		const inner = text.slice(text.indexOf("<sections>") + "<sections>".length, text.lastIndexOf("</sections>"))

		return pending === "" ? inner : `${inner}<${listTag}>${newExt(pending)}</${listTag}>`
	}
}

function priorityOf(node: CfRuleNode): number {
	const value = Number(node.document.attribute(node.node, "priority"))

	return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER
}

// The rules by priority (ties in the order they are read, as they are applied).
function byPriority(nodes: readonly CfRuleNode[]): number[] {
	return nodes.map((_, id) => id).sort((a, b) => priorityOf(nodes[a] as CfRuleNode) - priorityOf(nodes[b] as CfRuleNode) || a - b)
}

function boundsOf(ranges: readonly SheetRange[]): SheetRange | null {
	if (ranges.length === 0) return null

	let startRow = Infinity
	let startCol = Infinity
	let endRow = -1
	let endCol = -1

	for (const range of ranges) {
		startRow = Math.min(startRow, range.startRow)
		startCol = Math.min(startCol, range.startCol)
		endRow = Math.max(endRow, range.endRow)
		endCol = Math.max(endCol, range.endCol)
	}

	return { startRow, startCol, endRow, endCol }
}

const REFUSED_DETAIL = "conditionalFormatting"

interface Loaded {
	readonly model: XlsxSheetModel
	readonly prefix: string
	readonly before: { readonly main: string; readonly ext: string }
	// The sections' occurrences as held: each one element (structure edits move them one by one).
	readonly occurrences: { readonly main: readonly string[]; readonly ext: readonly string[] }
	readonly markup: CfMarkup
}

// The sheet's conditional formatting to edit, or why it cannot be.
async function load(
	document: XlsxDocument,
	sheet: SheetId
): Promise<Loaded | { readonly refused: { reason: SheetRefusalReason; detail?: string } }> {
	const model = await document.ready(sheet)

	// Excel offers no conditional formatting on a protected sheet.
	if (model.protection !== null) return { refused: { reason: "protectedSheet", detail: REFUSED_DETAIL } }

	const workbook = document.workbook
	const prefix = await elementPrefix(workbook, model)
	const state = refState(workbook)
	let mainOccurrences: readonly string[]
	let extOccurrences: readonly string[]

	try {
		mainOccurrences = state.sectionMarkup(model, "conditionalFormatting")
		extOccurrences = state.sectionMarkup(model, "extLst")
	} catch (error) {
		if (error instanceof RefRefused) return { refused: error.refusal }

		throw error
	}

	const main = mainOccurrences.join("")
	const ext = extOccurrences.join("")
	const mainDocument = main.trim() === "" ? null : parseSections(main)
	const extDocument = ext.trim() === "" ? null : parseSections(ext)

	if ((mainDocument === null && main.trim() !== "") || (extDocument === null && ext.trim() !== ""))
		return { refused: { reason: "unsupported", detail: REFUSED_DETAIL } }

	const markup = new CfMarkup(mainDocument, extDocument)

	if (markup.work() === null) return { refused: { reason: "tooLarge", detail: REFUSED_DETAIL } }

	return { model, prefix, before: { main, ext }, occurrences: { main: mainOccurrences, ext: extOccurrences }, markup }
}

// Sections written as one string, as occurrences of one element each.
function occurrencesOf(markup: string): readonly string[] {
	if (markup.trim() === "") return []

	const document = parseSections(markup)

	return document === null ? [markup] : [...childElements(document, document.documentElement())].map(node => rawOf(document, node))
}

// The sections written as `after`, one undo step, the cells of `bounds` drawn again.
function commit(
	loaded: Loaded,
	document: XlsxDocument,
	sheet: SheetId,
	after: { readonly main: string; readonly ext: string },
	bounds: SheetRange | null,
	changes: SheetChangeSink
): SheetHandled {
	const { before, model } = loaded
	const mainChanged = after.main !== before.main
	const extChanged = after.ext !== before.ext

	if (!mainChanged && !extChanged) return null

	const state = refState(document.workbook)
	const written = { main: mainChanged ? occurrencesOf(after.main) : [], ext: extChanged ? occurrencesOf(after.ext) : [] }
	const write = (sections: { readonly main: readonly string[]; readonly ext: readonly string[] }, sink: SheetChangeSink): void => {
		if (mainChanged) state.setSection(model, "conditionalFormatting", sections.main)
		if (extChanged) state.setSection(model, "extLst", sections.ext)
		if (bounds !== null) sink.look(sheet, bounds)
	}

	write(written, changes)

	return {
		bytes: 2 * (after.main.length + after.ext.length + before.main.length + before.ext.length),
		undo: sink => write(loaded.occurrences, sink),
		redo: sink => write(written, sink)
	}
}

function refusedRule(reason: SheetRefusalReason): SheetHandled {
	return { refused: { reason, detail: REFUSED_DETAIL } }
}

// A new rule over `ranges`, first by priority (as Excel adds one): the others keep their order after it.
export async function addConditionalFormat(
	document: XlsxDocument,
	sheet: SheetId,
	ranges: readonly SheetRange[],
	spec: SheetCfRuleSpec,
	changes: SheetChangeSink,
	at?: { readonly row: number; readonly col: number },
	locale?: SheetLocale
): Promise<SheetHandled> {
	if (ranges.length === 0) return null
	if (!rangesFit(ranges)) return refusedRule("tooLarge")

	const loaded = await load(document, sheet)

	if ("refused" in loaded) return loaded

	const { markup, prefix } = loaded

	if (markup.nodes.length >= MAX_CF_RULES || (markup.work() ?? MAX_CF_RULE_RANGES) + ranges.length > MAX_CF_RULE_RANGES)
		return refusedRule("tooLarge")

	const writing: Writing = { document, ranges, at: at ?? anchorOf(ranges), locale, prefix }
	const made = cfRuleMarkup(spec, writing, 1, false)

	if ("refused" in made) return refusedRule(made.refused)

	const sqref = formatSqref(ranges)
	const parts: Part[] = [{ x14: false, origin: null, markup: made.main, sqref }]

	if (made.x14 !== null) parts.push({ x14: true, origin: null, markup: made.x14, sqref })

	const rank = new Map(byPriority(markup.nodes).map((id, index) => [id, index]))

	markup.nodes.forEach((node, id) => {
		const priority = String((rank.get(id) ?? 0) + 2)

		parts.push(
			...markup.parts(
				node,
				editedRule(rawOf(node.document, node.node), new Map([["priority", priority]]), null),
				markup.target(node.x14, node.block)
			)
		)
	})

	return commit(loaded, document, sheet, markup.write(parts, prefix), boundsOf(ranges), changes)
}

// The rules taken off the cells of `cuts` (every rule of the sheet for null): a rule left on other cells keeps its
// formulas for them (moved with its ranges' first cell), one left on none goes.
export async function clearConditionalFormats(
	document: XlsxDocument,
	sheet: SheetId,
	cuts: readonly SheetRange[] | null,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	if (cuts !== null && cuts.length === 0) return null
	if (cuts !== null && !rangesFit(cuts)) return refusedRule("tooLarge")

	const loaded = await load(document, sheet)

	if ("refused" in loaded) return loaded

	const { markup, prefix } = loaded

	if (cuts === null) return commit(loaded, document, sheet, markup.write([], prefix), markup.bounds(markup.nodes), changes)

	const moved = { main: new Map<number, string>(), x14: new Map<number, string>() }
	const shifts = new Map<string, Shift>()
	const removed = new Set<string>()
	// Blocks the cuts miss, each checked once: several 2007 data bars may name one Excel 2010 block.
	const kept = new Set<string>()
	const keyOf = (x14: boolean, block: number): string => `${x14 ? "x" : "m"}${String(block)}`
	const cut = (x14: boolean, block: number): void => {
		const key = keyOf(x14, block)

		if (kept.has(key) || removed.has(key) || shifts.has(key) || (x14 ? moved.x14 : moved.main).has(block)) return

		const ranges = markup.ranges(x14, block)
		const left = ranges.length === 0 ? ranges : without(ranges, cuts)

		if (left.length === ranges.length && left.every((range, i) => range === ranges[i])) {
			kept.add(key)

			return
		}
		if (left.length === 0) {
			removed.add(key)

			return
		}

		const shift = shiftOf(ranges, left)

		;(x14 ? moved.x14 : moved.main).set(block, formatSqref(left))

		if (shift !== null) shifts.set(key, shift)
	}

	for (const node of markup.nodes) {
		cut(node.x14, node.block)

		if (node.linked !== null) cut(true, node.linked.block)
	}

	const parts: Part[] = []
	const ext = markup.ext
	// Excel 2010 halves already written (by node).
	const halves = new Set<number>()

	for (const node of markup.nodes) {
		const key = keyOf(node.x14, node.block)

		if (removed.has(key)) continue

		parts.push({
			x14: node.x14,
			origin: { block: node.block, node: node.node },
			markup: editedRule(rawOf(node.document, node.node), new Map(), shifts.get(key) ?? null),
			sqref: markup.target(node.x14, node.block, moved)
		})

		const linked = node.linked

		if (linked === null || ext === null || removed.has(keyOf(true, linked.block)) || halves.has(linked.node)) continue

		halves.add(linked.node)
		parts.push({
			x14: true,
			origin: linked,
			markup: editedRule(rawOf(ext, linked.node), new Map(), shifts.get(keyOf(true, linked.block)) ?? null),
			sqref: markup.target(true, linked.block, moved)
		})
	}

	// Rules worked out over their whole range (scales, bars, ranks, averages) change on the cells left too.
	const touched = (x14: boolean, block: number): boolean => removed.has(keyOf(x14, block)) || (x14 ? moved.x14 : moved.main).has(block)
	const redrawn = markup.nodes.filter(node => touched(node.x14, node.block) || (node.linked !== null && touched(true, node.linked.block)))

	return commit(loaded, document, sheet, markup.write(parts, prefix, moved), markup.bounds(redrawn, cuts), changes)
}

// The sheet's rules as the Rules Manager leaves them, in priority order: rules it does not list are deleted, a rule
// whose ranges changed goes to a block of its own (its formulas moved with their first cell), and an edited rule is
// written again (keeping its dxf while its format is unchanged).
export async function manageConditionalFormats(
	document: XlsxDocument,
	sheet: SheetId,
	list: readonly SheetCfRuleChange[],
	changes: SheetChangeSink,
	at?: { readonly row: number; readonly col: number },
	locale?: SheetLocale
): Promise<SheetHandled> {
	if (list.length > MAX_CF_RULES) return refusedRule("tooLarge")

	const loaded = await load(document, sheet)

	if ("refused" in loaded) return loaded

	const { markup, prefix } = loaded
	const nodes = markup.nodes
	const seen = new Set<number>()
	let work = 0

	for (const change of list) {
		work += change.ranges.length

		if (change.ranges.length === 0 || work > MAX_CF_RULE_RANGES || !rangesFit(change.ranges)) return refusedRule("tooLarge")
		if (
			change.id === null
				? change.rule === null
				: !Number.isInteger(change.id) || change.id < 0 || change.id >= nodes.length || seen.has(change.id)
		)
			return refusedRule("unsupported")
		if (change.id !== null) seen.add(change.id)
	}

	const dxfs = document.workbook.styles.dxfs
	const rgbOf = (color: Parameters<typeof document.styles.color>[0]): number => document.styles.color(color)
	const writingOf = (change: SheetCfRuleChange): Writing => ({
		document,
		ranges: change.ranges,
		at: at ?? anchorOf(change.ranges),
		locale,
		prefix
	})

	// Every rule written again is checked before any dxf is appended, so a refused one leaves the styles as they were.
	for (const change of list)
		if (change.rule !== null) {
			const made = cfRuleMarkup(change.rule, writingOf(change), 1, change.stopIfTrue, () => 0)

			if ("refused" in made) return refusedRule(made.refused)
		}

	const append = appendedDxf(document)
	const parts: Part[] = []

	for (const [index, change] of list.entries()) {
		const priority = index + 1
		const sqref = formatSqref(change.ranges)
		const node = change.id === null ? undefined : nodes[change.id]

		if (node !== undefined && change.rule === null) {
			const own = editedRule(
				rawOf(node.document, node.node),
				new Map([
					["priority", String(priority)],
					["stopIfTrue", change.stopIfTrue ? "1" : null]
				]),
				sqref === markup.sqref(node.x14, node.block) ? null : shiftOf(markup.ranges(node.x14, node.block), change.ranges)
			)

			parts.push(...markup.parts(node, own, sqref, change.ranges))

			continue
		}

		if (change.rule === null) return refusedRule("unsupported")

		const dxfId = node === undefined || node.x14 ? undefined : node.document.attribute(node.node, "dxfId")
		const keepId = dxfId === undefined ? Number.NaN : Number(dxfId)
		// The dxf the rule had, kept while its format is unchanged (it may hold more than the dialog edits).
		const keep = Number.isInteger(keepId) && keepId >= 0 ? { id: keepId, format: cfFormatOf(dxfs[keepId] ?? null, rgbOf) } : null
		const made = cfRuleMarkup(
			change.rule,
			writingOf(change),
			priority,
			change.stopIfTrue,
			format => (keep !== null && sameCfFormat(keep.format, format) ? keep.id : append(format)),
			newGuid,
			change.rule.kind === "dataBar" && node !== undefined ? keptBar(markup, node) : null
		)

		if ("refused" in made) return refusedRule(made.refused)

		parts.push({
			x14: false,
			origin: node === undefined || node.x14 ? null : { block: node.block, node: node.node },
			markup: made.main,
			sqref
		})

		if (made.x14 !== null)
			parts.push({
				x14: true,
				origin: node === undefined ? null : node.x14 ? { block: node.block, node: node.node } : node.linked,
				markup: made.x14,
				sqref
			})
	}

	const bounds = markup.bounds(
		nodes,
		list.flatMap(change => change.ranges)
	)

	return commit(loaded, document, sheet, markup.write(parts, prefix), bounds, changes)
}

// The sheet's rules by priority as the Rules Manager lists them, typed for `at` (each rule's own first cell when
// absent); null when its conditional formatting does not read.
export function conditionalRuleEntries(
	document: XlsxDocument,
	model: XlsxSheetModel,
	at: { readonly row: number; readonly col: number } | undefined,
	locale: SheetLocale | undefined
): SheetCfRuleEntry[] | null {
	const workbook = document.workbook
	const main = sectionMarkup(workbook, model, "conditionalFormatting").markup().join("")
	const ext = sectionMarkup(workbook, model, "extLst").markup().join("")
	const mainDocument = main.trim() === "" ? null : parseSections(main)
	const extDocument = ext.trim() === "" ? null : parseSections(ext)

	if ((mainDocument === null && main.trim() !== "") || (extDocument === null && ext.trim() !== "")) return null

	const markup = new CfMarkup(mainDocument, extDocument)

	if (markup.work() === null) return null

	const rules = readCfRules(markup.nodes, extDocument, workbook.styles.dxfs)
	const rgbOf = (color: Parameters<typeof document.styles.color>[0]): number => document.styles.color(color)
	const year = entryYear(document)

	return byPriority(markup.nodes).map(id => {
		const node = markup.nodes[id] as CfRuleNode
		const rule = rules[id] ?? null
		const ranges = markup.ranges(node.x14, node.block)
		const anchor = ranges.length === 0 ? { row: 0, col: 0 } : anchorOf(ranges)
		const highlight = rule !== null && rule.colorScale === null && rule.dataBar === null && rule.iconSet === null

		return {
			id,
			ranges,
			stopIfTrue:
				node.document.attribute(node.node, "stopIfTrue") === "1" || node.document.attribute(node.node, "stopIfTrue") === "true",
			rule: rule === null ? null : cfSpecOf(rule, rgbOf, { locale, anchor, at: at ?? anchor, year }),
			type: rule?.type ?? null,
			format: highlight ? cfFormatOf(rule.dxf, rgbOf) : null
		}
	})
}
