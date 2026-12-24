import { minOf } from "../../arrays"
import { OdfNs } from "../../odf/namespaces"
import { OdfStyleResolver } from "../../odf/resolve"
import { readElement, type OdfElement } from "../../odf/tree"
import { impliedFormula } from "../../sheet/cf/conditional"
import type { CfType } from "../../sheet/cf/rules"
import type { SheetRefusal } from "../../sheet/protocol"
import { cellName } from "../../sheet/refs/cellRef"
import type { XlsxDocument } from "../../xlsx/edit/document"
import type { XlsxBorderEdge, XlsxColor, XlsxDxf, XlsxWorkbookModel, XlsxSheetModel } from "../../xlsx/model/types"
import { parseSqref } from "../../xlsx/refs/sqref"
import { encodeUtf8, escapeAttribute, Namespaces, parseXml, type XmlDocument } from "../../xml/index"
import {
	barHalves,
	ConditionStyles,
	conditionMarkup,
	conditionTarget,
	halfId,
	readsNumber,
	sectionsDocument,
	type BarHalves
} from "../convert/conditional"
import { conditionalMarkup, conditionalSections } from "../features"
import { canonicalFormula } from "../formula/toOf"
import { OdsIssues } from "../issues"
import type { OdsSource, OdsTableSource } from "../source"
import { OdsCellStyles } from "../styles/cell"
import { addressBoxes, splitList, type Shifter } from "../unheld"
import { withCommonStyles } from "./commonStyles"
import { sourceTableOf } from "../workbook"
import { currentSection, sectionText } from "./features"

// A table's calcext:conditional-formats moved with its cells as LibreOffice moves them: each format's target ranges,
// its conditions' base cells and the references in their values; a range whose cells were all deleted left out, a
// format left with none dropped. Every other attribute and element stays as written (style names, rules the model
// cannot show). Where the model's conditional formatting is otherwise (rules added, edited, deleted or moved apart
// from LibreOffice's way), the table's formats are written anew from it: a rule that reads as a source rule does keeps
// that rule's element, the others converted, their looks the styles they were read from or common styles added to
// styles.xml; a rule the model cannot show keeps its element, moved (a reference to deleted cells as #REF!), beside
// its neighbours (withUnread). An edit is taken only where what is written, read back, is the model's conditional
// formatting.

// A format's target range list moved: the list now and its first cell, "gone" when every range was deleted, null
// where a range cannot be moved for sure.
export type MovedTarget = { readonly target: string; readonly corner: string } | "gone" | null

// Whether every cell an address names was deleted (its sheet, or all its rows or all its columns).
function deleted(text: string, shifter: Shifter, own: string): boolean {
	const boxes = addressBoxes(text, own)

	if (boxes === null || boxes.length === 0) return false

	return boxes.every(box => {
		const move = shifter.moves.get(box.sheet)

		if (move === null) return true
		if (move === undefined) return false

		const gone = (axis: typeof move.rows, low: number, high: number): boolean => {
			const first = axis.nextKept(low)
			const last = axis.previousKept(high)

			return first < 0 || last < 0 || first > last
		}

		return gone(move.rows, box.startRow, box.endRow) || gone(move.cols, box.startCol, box.endCol)
	})
}

// A range's first cell as written ("'My sheet'.C1" of "'My sheet'.C1:'My sheet'.C6").
function firstCell(range: string): string {
	for (let k = 0; k < range.length; k++) {
		if (range[k] === "'") {
			k++

			while (k < range.length && !(range[k] === "'" && range[k + 1] !== "'")) k += range[k] === "'" ? 2 : 1
		} else if (range[k] === ":") return range.slice(0, k)
	}

	return range
}

export function movedTarget(text: string, shifter: Shifter, own: string): MovedTarget {
	if (!shifter.changed) return { target: text, corner: firstCell(splitList(text)?.[0] ?? text) }

	const parts = splitList(text)

	if (parts === null) return null

	const kept: string[] = []

	for (const part of parts) {
		const moved = shifter.address(part, "formula", own)

		if (moved !== null) kept.push(moved)
		else if (!deleted(part, shifter, own)) return null
	}

	const first = kept[0]

	return first === undefined ? "gone" : { target: kept.join(" "), corner: firstCell(first) }
}

// One attribute of a format or of a rule in it (by its calcext local name) moved; undefined for one that names no
// cell. A base cell deleted while its format's cells are not is the format's first cell now.
export function movedAttribute(
	local: string,
	value: string,
	target: { readonly target: string; readonly corner: string },
	shifter: Shifter,
	own: string
): string | null | undefined {
	switch (local) {
		case "target-range-address":
			return target.target
		case "base-cell-address": {
			const moved = shifter.address(value, "formula", own)

			return moved !== null ? moved : deleted(value, shifter, own) ? target.corner : null
		}
		case "value":
			return shifter.formula(value, own, "formula")
		default:
			return undefined
	}
}

const CALCEXT = "calcext:"

function movedElement(element: OdfElement, target: { target: string; corner: string }, shifter: Shifter, own: string): OdfElement | null {
	let attributes: Map<string, string> | null = null

	for (const [name, value] of element.attributes) {
		if (!name.startsWith(CALCEXT)) continue

		const moved = movedAttribute(name.slice(CALCEXT.length), value, target, shifter, own)

		if (moved === null) return null
		if (moved === undefined || moved === value) continue

		attributes ??= new Map(element.attributes)
		attributes.set(name, moved)
	}

	let children: OdfElement[] | null = null

	for (const [index, child] of element.children.entries()) {
		const moved = movedElement(child, target, shifter, own)

		if (moved === null) return null
		if (moved === child) continue

		children ??= [...element.children]
		children[index] = moved
	}

	return attributes === null && children === null
		? element
		: { ...element, attributes: attributes ?? element.attributes, children: children ?? element.children }
}

// A string, or a bracketed reference (its body captured), of an OpenFormula expression.
const STRING_OR_REFERENCE = /"(?:[^"]|"")*"|\[((?:'(?:[^']|'')*'(?!')|[^[\]'])*)\]/g

// An element with its references to deleted cells as #REF!, as LibreOffice leaves them.
function withoutDeleted(element: OdfElement, shifter: Shifter, own: string): OdfElement {
	const value = element.attributes.get("calcext:value")
	const left = value?.replace(STRING_OR_REFERENCE, (whole, reference: string | undefined) =>
		reference !== undefined && deleted(reference, shifter, own) ? "#REF!" : whole
	)

	return {
		...element,
		attributes: left === undefined ? element.attributes : new Map(element.attributes).set("calcext:value", left),
		children: element.children.map(child => withoutDeleted(child, shifter, own))
	}
}

// calcext:conditional-formats elements moved, null where one cannot be for sure.
export function movedFormats(containers: readonly OdfElement[], shifter: Shifter, own: string): OdfElement[] | null {
	if (!shifter.changed) return [...containers]

	const out: OdfElement[] = []

	for (const container of containers) {
		const formats: OdfElement[] = []

		for (const format of container.children) {
			const text = format.attributes.get("calcext:target-range-address")

			if (format.name !== "calcext:conditional-format" || text === undefined) {
				formats.push(format)

				continue
			}

			const target = movedTarget(text, shifter, own)

			if (target === null) return null
			if (target === "gone") continue

			const moved = movedElement(format, target, shifter, own)

			if (moved === null) return null

			formats.push(moved)
		}

		out.push({ ...container, children: formats })
	}

	return out
}

// A range list as one spelling: a range of one cell as that cell ("C2:C2" is "C2").
function sqrefKey(sqref: string): string {
	return sqref
		.trim()
		.split(/\s+/)
		.map(range => {
			const [first = "", second] = range.toUpperCase().split(":")

			return second === undefined || second === first ? first : `${first}:${second}`
		})
		.join(" ")
}

// A colour as it shows: an ARGB value by its RGB, any other as written.
function colorKey(color: XlsxColor | undefined): unknown {
	if (color === undefined || color.auto === true) return null

	return color.argb === undefined ? color : color.argb & 0xffffff
}

function edgeKey(edge: XlsxBorderEdge | undefined): unknown {
	return edge?.style === undefined ? null : [edge.style, colorKey(edge.color)]
}

// A dxf as what a rule's cells show with it: its font, fill, border and number format.
function lookKey(dxf: XlsxDxf | undefined): string {
	if (dxf === undefined) return "null"

	const font = dxf.font
	const fill = dxf.fill
	const border = dxf.border
	const fillKey =
		fill === undefined
			? null
			: fill.kind === "gradient"
				? fill
				: fill.pattern === "none"
					? null
					: fill.pattern === "solid"
						? ["solid", colorKey(fill.bg ?? fill.fg)]
						: [fill.pattern, colorKey(fill.fg), colorKey(fill.bg)]

	return JSON.stringify([
		font?.bold === true,
		font?.italic === true,
		font?.underline === undefined || font.underline === "none" ? null : font.underline,
		font?.strike === true,
		colorKey(font?.color),
		fillKey,
		[border?.left, border?.right, border?.top, border?.bottom, border?.diagonal].map(edgeKey),
		border?.diagonalUp === true,
		border?.diagonalDown === true,
		dxf.numFmt?.code ?? null
	])
}

// Rule types whose formula is implied by the rule (§18.3.1.10): one written as implied says nothing more.
const IMPLIED: ReadonlySet<string> = new Set([
	"containsText",
	"notContainsText",
	"beginsWith",
	"endsWith",
	"containsBlanks",
	"notContainsBlanks",
	"containsErrors",
	"notContainsErrors",
	"timePeriod"
])

function isImplied(type: string): type is CfType {
	return IMPLIED.has(type)
}

// A rule of conditional formatting sections: its block and node, keyed by its ranges and what it tests and shows.
interface RuleEntry {
	readonly sqref: string
	readonly rule: number
	readonly key: string
}

// The rules of conditional formatting sections in the order they apply, their data bars' Excel 2010 halves, and the
// keys of what their extLst holds that no rule names (an x14 rule of its own, another extension).
interface RuleEntries {
	readonly entries: readonly RuleEntry[]
	readonly halves: BarHalves
	readonly stray: readonly string[]
}

// An element as all it holds: its name, attributes and children (text where it has none).
function elementKey(document: XmlDocument, node: number): unknown[] {
	const attributes: [string, string][] = []

	for (const { name, value } of document.attributes(node))
		if (name !== "xmlns" && !name.startsWith("xmlns:")) attributes.push([name, value])

	attributes.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))

	const children: unknown[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		children.push(elementKey(document, child))

	return [document.localName(node), attributes, children.length > 0 ? children : document.textContent(node)]
}

// An Excel 2010 data bar's colour as it shows: an RGB value, any other as written.
function barColorKey(document: XmlDocument, bar: number, local: string): unknown {
	for (let child = document.firstChildElement(bar); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) !== local) continue

		const rgb = document.attribute(child, "rgb")

		return rgb !== undefined && /^[0-9A-Fa-f]{8}$/.test(rgb) ? rgb.slice(2).toLowerCase() : elementKey(document, child)
	}

	return null
}

// A cfvo's type as it is written: a number read from a cell is a formula.
function thresholdType(document: XmlDocument, node: number, value: string): string {
	const type = document.attribute(node, "type") ?? "num"

	return type === "num" && readsNumber(value) ? "formula" : type
}

// An Excel 2010 data bar half as what LibreOffice holds of it ([MS-XLSX] §2.6.30, defaults as its schema's): its
// fill, its negative and axis colours, axis position, direction and lengths, and which ends are automatic. Its rule's
// id and its borders, which LibreOffice has no form for, left out.
function barKey(document: XmlDocument, bar: number): unknown[] {
	const flag = (name: string, fallback: boolean): boolean => {
		const value = document.attribute(bar, name)

		return value === undefined ? fallback : value === "1" || value === "true"
	}
	const number = (name: string, fallback: number): number => {
		const value = Number(document.attribute(bar, name) ?? fallback)

		return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : fallback
	}
	const ends: string[] = []

	for (let child = document.firstChildElement(bar); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === "cfvo") ends.push(thresholdType(document, child, document.textContent(child)))

	return [
		flag("gradient", true),
		flag("negativeBarColorSameAsPositive", false) ? "positive" : (barColorKey(document, bar, "negativeFillColor") ?? "ff0000"),
		barColorKey(document, bar, "axisColor") ?? "000000",
		document.attribute(bar, "axisPosition") ?? "automatic",
		document.attribute(bar, "direction") ?? "context",
		number("minLength", 10),
		number("maxLength", 90),
		ends
	]
}

// The rules of conditional formatting sections (parsed under one root) in the order they apply: by priority, ties as
// written. A rule's key holds its ranges, its attributes but its priority (a dxf by its look) and its children, formulas
// as canonicalFormula has them, one implied by its type left out, a data bar's Excel 2010 half by what LibreOffice holds
// of it.
function ruleEntries(document: XmlDocument, dxfs: readonly XlsxDxf[]): RuleEntries {
	const halves = barHalves(document)
	const linked = new Set<string>()
	const looks = new Map<number, string>()
	const look = (id: number): string => {
		let key = looks.get(id)

		if (key === undefined) {
			key = lookKey(dxfs[id])
			looks.set(id, key)
		}

		return key
	}
	const key = (node: number, implied: string | null): unknown[] => {
		const attributes: [string, string][] = []
		const threshold = document.localName(node) === "cfvo" ? thresholdType(document, node, document.attribute(node, "val") ?? "0") : null

		for (const { name, value } of document.attributes(node)) {
			if (name === "priority" || name === "xmlns" || name.startsWith("xmlns:")) continue

			attributes.push([
				name,
				name === "dxfId"
					? look(Number(value))
					: threshold !== null && name === "type"
						? threshold
						: threshold === "formula" && name === "val"
							? canonicalFormula(value)
							: value
			])
		}

		attributes.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))

		const children: unknown[] = []
		const first = document.firstChildElement(node)

		for (let child = first; child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (implied !== null && local === "formula" && document.textContent(child).trim() === implied) continue

			if (local === "extLst" && document.localName(node) === "cfRule") {
				const id = halfId(document, node)
				const bar = id === null ? undefined : halves.bars.get(id)

				if (id !== null && bar !== undefined) {
					linked.add(id)
					children.push(["x14", barKey(document, bar)])

					continue
				}
			}

			children.push(key(child, null))
		}

		// An element of no children left: its text (none where its children were left out).
		const text = children.length === 0 && first < 0 ? document.textContent(node) : ""

		return [
			document.localName(node),
			attributes,
			children.length > 0 ? children : document.localName(node) === "formula" ? canonicalFormula(text) : text
		]
	}
	const found: { entry: RuleEntry; priority: number }[] = []
	const root = document.documentElement()

	for (let block = document.firstChildElement(root); block >= 0; block = document.nextSiblingElement(block)) {
		if (document.localName(block) !== "conditionalFormatting") continue

		const sqref = document.attribute(block, "sqref") ?? ""
		const ranges = parseSqref(sqref.toUpperCase()) ?? []
		const anchor =
			ranges.length === 0 ? "A1" : cellName(minOf(ranges.map(range => range.startRow)), minOf(ranges.map(range => range.startCol)))
		const ranged = sqrefKey(sqref)

		for (let rule = document.firstChildElement(block); rule >= 0; rule = document.nextSiblingElement(rule)) {
			if (document.localName(rule) !== "cfRule") continue

			const type = document.attribute(rule, "type") ?? ""
			const implied = isImplied(type)
				? impliedFormula(
						{
							type,
							text: document.attribute(rule, "text") ?? null,
							timePeriod: document.attribute(rule, "timePeriod") ?? null
						},
						anchor
					)
				: null
			const priority = Number(document.attribute(rule, "priority"))

			found.push({
				entry: { sqref, rule, key: JSON.stringify([ranged, key(rule, implied)]) },
				priority: Number.isFinite(priority) ? priority : Number.MAX_SAFE_INTEGER
			})
		}
	}

	const stray = halves.others.map(node => JSON.stringify(elementKey(document, node)))

	for (const [id, bar] of halves.bars) if (!linked.has(id)) stray.push(JSON.stringify(elementKey(document, document.parent(bar))))

	return { entries: found.sort((a, b) => a.priority - b.priority).map(item => item.entry), halves, stray }
}

// Conditional formatting sections as they decide what cells show: their rules in the order they apply, each by its
// ranges, what it tests and the look it gives (a dxf by its properties).
export function conditionsKey(markup: string, dxfs: readonly XlsxDxf[]): string {
	if (markup.trim() === "") return ""

	const { entries, stray } = ruleEntries(sectionsDocument(markup), dxfs)

	if (entries.length === 0 && stray.length === 0) return ""

	return JSON.stringify(stray.length === 0 ? entries.map(entry => entry.key) : [entries.map(entry => entry.key), stray])
}

// A sheet's conditional formatting as the save has it: its conditionalFormatting sections, then its extLst (which
// holds its data bars' Excel 2010 halves).
export function currentConditions(workbook: XlsxWorkbookModel, model: XlsxSheetModel): string {
	return (
		(currentSection(workbook, model, "conditionalFormatting") ?? sectionText(model.sections, "conditionalFormatting")) +
		(currentSection(workbook, model, "extLst") ?? sectionText(model.sections, "extLst"))
	)
}

// What each source table's formats, moved as the sheets were, read as: null for a table whose formats cannot move.
function movedSections(source: OdsSource, shifter: Shifter | null, index: number): string | null {
	const table = source.tables[index]

	if (table === undefined || table.conditionalFormats.length === 0) return ""

	const moved = shifter === null ? table.conditionalFormats : movedFormats(table.conditionalFormats, shifter, table.name)

	return moved === null ? null : conditionalMarkup(conditionalSections(moved, table.name, source.styles, new OdsIssues()))
}

// An element as markup in the canonical calcext prefix (the content writer declares it); null for one holding text or
// a name of another namespace, which the writer could not say so.
function serialized(element: OdfElement): string | null {
	if (!element.name.startsWith("calcext:") || element.text.trim() !== "") return null

	let out = `<${element.name}`

	for (const [name, value] of element.attributes) {
		if (!name.startsWith("calcext:")) return null

		out += ` ${name}="${escapeAttribute(value)}"`
	}

	if (element.children.length === 0) return `${out}/>`

	out += ">"

	for (const child of element.children) {
		const markup = serialized(child)

		if (markup === null) return null

		out += markup
	}

	return `${out}</${element.name}>`
}

// Whether a rule's element names no cell (a base cell, or a formula entry's references): the same on any sheet.
function addressFree(element: OdfElement): boolean {
	return (
		!element.attributes.has("calcext:base-cell-address") &&
		element.attributes.get("calcext:type") !== "formula" &&
		element.children.every(addressFree)
	)
}

// A rule of a source table, moved as the sheets were: its element as markup, and whether it is one the model cannot
// show (it reads as no rule).
interface SourceRule {
	readonly markup: string
	readonly unread: boolean
}

// A source format with the rules of it that are kept: its ranges moved, as an address list and (from a rule that
// reads) as a sqref.
interface SourceFormat {
	readonly target: string
	readonly sqref: string | null
	readonly rules: readonly SourceRule[]
}

interface SourceRules {
	readonly formats: SourceFormat[]
	// Those that read, by what each reads as on its own.
	readonly pool: Map<string, SourceRule[]>
}

// A source table's rules, moved as the sheets were, added to `into` (a rule that reads and cannot be moved or written
// as it was, or whose cells are all gone, gives none); null where one the model cannot show cannot be. `anywhere`:
// only rules that read and name no cell, for another sheet (a copy's).
function sourceRules(
	table: OdsTableSource,
	shifter: Shifter | null,
	styles: OdsCellStyles,
	anywhere: boolean,
	into: SourceRules = { formats: [], pool: new Map() }
): SourceRules | null {
	const entriesOf = (container: OdfElement): readonly RuleEntry[] =>
		ruleEntries(
			sectionsDocument(conditionalMarkup(conditionalSections([container], table.name, styles, new OdsIssues()))),
			styles.table.dxfs
		).entries

	for (const container of table.conditionalFormats) {
		for (const format of container.children) {
			if (format.name !== "calcext:conditional-format") continue

			const rules: SourceRule[] = []
			let target = ""
			let sqref: string | null = null

			for (const rule of format.children) {
				if (anywhere && !addressFree(rule)) continue

				const single: OdfElement = { ...container, children: [{ ...format, children: [rule] }] }
				let moved = shifter === null ? single : (movedFormats([single], shifter, table.name)?.[0] ?? null)

				if (moved === null && shifter !== null && !anywhere && entriesOf(single).length === 0)
					moved = movedFormats([withoutDeleted(single, shifter, table.name)], shifter, table.name)?.[0] ?? null

				const kept = moved?.children[0]

				// Its cells are all gone.
				if (moved !== null && kept === undefined) continue

				const element = kept?.children[0]
				const markup = element === undefined ? null : serialized(element)
				const entry = moved === null ? undefined : entriesOf(moved)[0]
				// As the source has it: one an edit left unreadable was read, and is the model's.
				const unread = entry === undefined && entriesOf(single).length === 0

				if (unread && markup === null && !anywhere) return null
				if (markup === null || (entry === undefined && !unread)) continue

				const source: SourceRule = { markup, unread }

				rules.push(source)
				target = kept?.attributes.get("calcext:target-range-address") ?? ""

				if (entry === undefined) continue

				sqref = entry.sqref

				const list = into.pool.get(entry.key)

				if (list === undefined) into.pool.set(entry.key, [source])
				else list.push(source)
			}

			into.formats.push({ target, sqref, rules })
		}
	}

	return into
}

// A format written anew: its rules, each with the unread rules beside it, and the formats of unread rules alone
// before and after it.
interface WrittenFormat {
	readonly sqref: string
	readonly target: string
	readonly base: string
	readonly rules: { markup: string }[]
	before: string
	after: string
}

function formatMarkup(target: string, rules: string): string {
	return `<calcext:conditional-format calcext:target-range-address="${escapeAttribute(target)}">${rules}</calcext:conditional-format>`
}

// Puts the source's unread rules among the formats written, `homes` where its rules that read are: each beside its
// neighbours in its format, or in a format of the same ranges, or in one of its own between those it stood between.
// Gives the formats that stand after every other.
function withUnread(
	source: readonly SourceFormat[],
	formats: readonly WrittenFormat[],
	homes: ReadonlyMap<SourceRule, { readonly format: WrittenFormat; readonly rule: { markup: string } }>
): string {
	const byRanges = new Map<string, WrittenFormat>()
	let previous: WrittenFormat | null = null
	let waiting = ""

	for (const format of formats) byRanges.set(sqrefKey(format.sqref), format)

	for (const { target, sqref, rules } of source) {
		let home: WrittenFormat | null = null
		let last: { markup: string } | null = null
		// Unread rules before the first neighbour still there: those that stood first in the format, and the others.
		let head = ""
		let rest = ""
		let read = false

		for (const rule of rules) {
			const placed = homes.get(rule)

			if (rule.unread) {
				if (last !== null) last.markup += rule.markup
				else if (read) rest += rule.markup
				else head += rule.markup

				continue
			}

			read = true

			if (placed === undefined) continue
			if (last === null) placed.rule.markup = head + rest + placed.rule.markup

			last = placed.rule
			home = placed.format
		}

		if (home === null) {
			if (head === "" && rest === "") continue

			home = sqref === null ? null : (byRanges.get(sqrefKey(sqref)) ?? null)

			const top = home?.rules[0]
			const bottom = home?.rules[home.rules.length - 1]

			if (home === null || top === undefined || bottom === undefined) {
				const alone = formatMarkup(target, head + rest)

				if (previous === null) waiting += alone
				else previous.after += alone

				continue
			}

			top.markup = head + top.markup
			bottom.markup += rest
		}

		home.before += waiting
		waiting = ""
		previous = home
	}

	return waiting
}

// A sheet's conditional formatting as calcext:conditional-formats ("" for none), its rules in the order they apply
// and those of the same ranges in one format (as LibreOffice reads a SpreadsheetML block), with the source's rules
// the model cannot show; null where a rule has no LibreOffice form.
function writtenSheet(
	current: string,
	dxfs: readonly XlsxDxf[],
	sheet: string,
	{ formats: source, pool }: SourceRules,
	styles: ConditionStyles
): string | null {
	const document = sectionsDocument(current)
	const formats: WrittenFormat[] = []
	const homes = new Map<SourceRule, { readonly format: WrittenFormat; readonly rule: { markup: string } }>()
	const { entries, halves, stray } = ruleEntries(document, dxfs)

	if (stray.length > 0) return null

	for (const entry of entries) {
		let format = formats[formats.length - 1]

		if (format?.sqref !== entry.sqref) {
			const place = conditionTarget(entry.sqref, sheet)

			if (place === null) return null

			format = { sqref: entry.sqref, target: place.target, base: place.base, rules: [], before: "", after: "" }
			formats.push(format)
		}

		const kept = pool.get(entry.key)?.shift()
		const markup = kept?.markup ?? conditionMarkup(document, entry.rule, format.base, styles, halves)

		if (markup === null) return null

		const rule = { markup }

		format.rules.push(rule)

		if (kept !== undefined) homes.set(kept, { format, rule })
	}

	const last = withUnread(source, formats, homes)
	const written = formats
		.map(format => `${format.before}${formatMarkup(format.target, format.rules.map(rule => rule.markup).join(""))}${format.after}`)
		.join("")

	return written === "" && last === "" ? "" : `<calcext:conditional-formats>${written}${last}</calcext:conditional-formats>`
}

// The sheets whose conditional formats are written anew, by id: calcext:conditional-formats ("" for none). `styles`:
// the common styles their rules name that the package lacks.
export interface ConditionsPlan {
	readonly sheets: ReadonlyMap<number, string>
	readonly styles: string
}

// The formats a save writes anew: of each source table whose formats, moved as the sheets were, are not the model's,
// and of each new table holding some (but a conversion's, written with the table); null where a rule cannot be. A new
// table (a copy) holds the model's rules only.
export function conditionsPlan(
	document: XlsxDocument,
	source: OdsSource,
	shifter: Shifter | null,
	conversion: boolean
): ConditionsPlan | null {
	const workbook = document.workbook
	const dxfs = workbook.styles.dxfs
	const sheet = source.styles.styleSheet
	const styles = new ConditionStyles(workbook.styles, document.styles, {
		taken: name => sheet.style("table-cell", name, "content") !== undefined,
		read: source.styles.conditionStyles
	})
	const sheets = new Map<number, string>()
	// Rules naming no cell of every source table, for new tables (copies), built once one needs them.
	let anywhere: SourceRules | null = null

	for (const entry of workbook.sheets) {
		const model = entry.model

		if (model === null || entry.kind !== "worksheet") continue

		const own = sourceTableOf(source, entry)
		const current = currentConditions(workbook, model)

		if (own === null) {
			if (conversion || current.trim() === "") continue
		} else {
			const expected = movedSections(source, shifter, entry.id)

			if (expected !== null && conditionsKey(expected, dxfs) === conditionsKey(current, dxfs)) continue
		}

		if (own === null && anywhere === null) {
			anywhere = { formats: [], pool: new Map() }

			for (const table of source.tables) sourceRules(table, shifter, source.styles, true, anywhere)
		}

		const rules =
			own === null
				? { formats: [], pool: new Map([...(anywhere?.pool ?? [])].map(([key, list]) => [key, [...list]])) }
				: sourceRules(own, shifter, source.styles, false)
		const markup = rules === null ? null : writtenSheet(current, dxfs, entry.name, rules, styles)

		if (markup === null) return null

		sheets.set(entry.id, markup)
	}

	return { sheets, styles: styles.markup }
}

// The package's styles with those added read over them, as a reading of the written file has them.
function writtenStyles(source: OdsSource, added: string): OdsCellStyles {
	let styleSheet = source.styles.styleSheet

	if (added !== "") {
		const document = parseXml(
			encodeUtf8(
				`<office:document-content xmlns:office="${OdfNs.office}" xmlns:style="${OdfNs.style}" xmlns:fo="${OdfNs.fo}"><office:automatic-styles>${added}</office:automatic-styles><office:body/></office:document-content>`
			)
		)

		styleSheet = styleSheet.withAutomatic({
			document,
			namespaces: new Namespaces(document),
			root: document.documentElement(),
			bodyStart: -1,
			sliced: false
		})
	}

	return new OdsCellStyles(styleSheet, new OdfStyleResolver(styleSheet), new OdsIssues())
}

// What formats written so read back as: conditional formatting sections.
function readBack(markup: string, sheet: string, styles: OdsCellStyles): string {
	if (markup === "") return ""

	const document = parseXml(encodeUtf8(`<r xmlns:calcext="${OdfNs.calcext}">${markup}</r>`))
	const element = readElement(document, new Namespaces(document), document.firstChildElement(document.documentElement()))

	return conditionalMarkup(conditionalSections([element], sheet, styles, new OdsIssues()))
}

// Whether the package's styles.xml can take common styles (what the save's withCommonStyles needs of it), by source.
const placeable = new WeakMap<OdsSource, boolean>()

function holdsCommonStyles(source: OdsSource): boolean {
	let verdict = placeable.get(source)

	if (verdict === undefined) {
		const styles = source.styles.styleSheet.stylesDocument

		verdict = styles !== undefined && withCommonStyles(styles.raw(styles.documentElement()), "") !== null
		placeable.set(source, verdict)
	}

	return verdict
}

// Whether the conditional formatting the model holds now can be written: each table's source formats moved as the
// sheets were, or formats written anew that read back as the model's.
export function conditionsRefusal(document: XlsxDocument, source: OdsSource, shifter: Shifter): SheetRefusal | null {
	const refused: SheetRefusal = { reason: "unsupported", detail: "conditionalFormatting" }
	const plan = conditionsPlan(document, source, shifter, false)

	if (plan === null) return refused
	if (plan.sheets.size === 0) return null
	// The save adds new looks to styles.xml's common styles.
	if (plan.styles !== "" && !holdsCommonStyles(source)) return refused

	const workbook = document.workbook
	const styles = writtenStyles(source, plan.styles)

	for (const [id, markup] of plan.sheets) {
		const entry = workbook.sheets.find(candidate => candidate.id === id)
		const model = entry?.model ?? null

		if (entry === undefined || model === null) return refused

		const read = readBack(markup, entry.name, styles)

		if (conditionsKey(read, styles.table.dxfs) !== conditionsKey(currentConditions(workbook, model), workbook.styles.dxfs))
			return refused
	}

	return null
}

export function sameConditions(a: string, dxfsA: readonly XlsxDxf[], b: string, dxfsB: readonly XlsxDxf[]): boolean {
	return conditionsKey(a, dxfsA) === conditionsKey(b, dxfsB)
}
