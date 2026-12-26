import { capBefore, isAttachedCap } from "../dropCap"
import { esc } from "../wml"
import type { XmlDocument } from "../../xml/index"
import { childNamed } from "./meaning"
import { attributeNamed, canonicalAttribute, type UnitTree } from "./plan"
import { wmlText } from "./sourceText"

// What a source table's cells hold that WordprocessingML has no form for (Part 3 §19.642 table:formula, §19.385
// office:value and the like): kept where a cell keeps its text, taken off one typed into.

// A cell's value: its type, the value it is, and the formula it is computed by.
const VALUE_ATTRIBUTES: ReadonlySet<string> = new Set([
	"office:value-type",
	"calcext:value-type",
	"office:value",
	"office:date-value",
	"office:time-value",
	"office:boolean-value",
	"office:string-value",
	"office:currency",
	"table:formula"
])

export function isCellValue(canonical: string): boolean {
	return VALUE_ATTRIBUTES.has(canonical)
}

// Whether a cell holds a value besides its text (a cell of text says only office:value-type "string", or nothing).
export function holdsValue(tree: UnitTree, cell: number): boolean {
	return tree.document.attributes(cell).some(attribute => {
		const canonical = canonicalAttribute(tree.namespaces, cell, attribute.name)

		return VALUE_ATTRIBUTES.has(canonical) && !(canonical === "office:value-type" && attribute.value === "string")
	})
}

// The source cell of a cell written anew.
export interface CellSource {
	// The value and protection it keeps, as markup (" office:value-type=..."): undefined for a cell of text.
	readonly attributes: string | undefined
	readonly style: string | undefined
	// The number format its style names (style:data-style-name), for a value kept.
	readonly dataStyle: string | undefined
	// Its translation: the w:tc and its document.
	readonly document: XmlDocument
	readonly cell: number
}

// `formula`: the table:formula to write for the source's (undefined: none).
export function valueMarkup(tree: UnitTree, cell: number, formula: (source: string) => string | undefined): string {
	let out = ""

	for (const attribute of tree.document.attributes(cell)) {
		const canonical = canonicalAttribute(tree.namespaces, cell, attribute.name)
		const value =
			canonical === "table:formula"
				? formula(attribute.value)
				: canonical === "table:protected" || (VALUE_ATTRIBUTES.has(canonical) && canonical !== "calcext:value-type")
					? attribute.value
					: undefined

		if (value !== undefined) out += ` ${canonical}="${esc(value)}"`
	}

	return out
}

// The blocks of a w:tc (a drop cap's paragraph is one with the paragraph after it).
export function blocksIn(document: XmlDocument, cell: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(cell); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if ((local === "p" && !isAttachedCap(document, child)) || local === "tbl") out.push(child)
	}

	return out
}

// What a cell shows, for telling a typed cell from a formatted or commented one: each paragraph's characters and fields'
// results.
export function cellText(document: XmlDocument, cell: number): string {
	return blocksIn(document, cell)
		.map(block => {
			if (document.localName(block) !== "p") return document.textContent(block)

			const cap = capBefore(document, block)

			return `${cap < 0 ? "" : document.textContent(cap)}${document.textContent(block)}\u0000${wmlText(document, block, false)}`
		})
		.join("\n")
}

// A cell reference in a Writer formula (<A1>, <A1:B2>, <Table1.A1>), its columns and rows moved to where `column` and
// `row` say (undefined: they stay); the formula undefined where one is gone (none, or -1) or cannot be read. References
// into another table than `table` are its own. `span`: where the rows from one to another are now (undefined: between where
// those two are).
export function shiftedFormula(
	formula: string,
	table: string | undefined,
	column: ((index: number) => number | undefined) | undefined,
	row?: (index: number) => number | undefined,
	span?: (first: number, last: number) => readonly [number, number] | undefined
): string | undefined {
	let lost = false
	const letter = (name: string): string => {
		if (column === undefined) return name

		const index = name.length === 1 ? name.charCodeAt(0) - 0x41 : -1
		const moved = index >= 0 && index < 26 ? column(index) : undefined

		if (moved === undefined || moved < 0 || moved >= 26) lost = true

		return String.fromCharCode(0x41 + (moved ?? 0))
	}
	const number = (name: string): string => {
		const moved = row === undefined ? Number(name) - 1 : row(Number(name) - 1)

		if (moved === undefined || moved < 0) lost = true

		return row === undefined ? name : String((moved ?? 0) + 1)
	}
	const numbers = (from: string, to: string): readonly string[] => {
		if (span === undefined) return [number(from), number(to)]

		const first = Number(from) - 1
		const last = Number(to) - 1
		const rows = span(Math.min(first, last), Math.max(first, last)) ?? []

		if (rows.length === 0) lost = true

		return (first <= last ? rows : rows.toReversed()).map(at => String(at + 1))
	}
	const out = formula.replace(/<([^<>]*)>/gu, (whole, inner: string) => {
		const match = /^(?:(.*)\.)?([A-Za-z]+)(\d+)(?::([A-Za-z]+)(\d+))?$/u.exec(inner)

		if (match === null) {
			lost = true

			return whole
		}

		const [, name, from = "", fromRow = "", to, toRow = ""] = match

		if (name !== undefined && name !== table) return whole

		const [first, last] = to === undefined ? [number(fromRow)] : numbers(fromRow, toRow)

		return `<${name === undefined ? "" : `${name}.`}${letter(from)}${first}${to === undefined ? "" : `:${letter(to)}${last}`}>`
	})

	return lost ? undefined : out
}

// Comparisons past which pairLike pairs in order.
export const LIKE_LIMIT = 40_000

// Pairs of removed and added items in order, one for each removed item where there are as many added ones, of the
// greatest total `score` (0 to 1 each; undefined: never a pair). Past `limit` comparisons, paired as they come.
export function pairLike(
	removed: number,
	added: number,
	score: (removed: number, added: number) => number | undefined,
	limit = LIKE_LIMIT
): number[] {
	const out = new Array<number>(removed).fill(-1)

	if (removed === 0 || added === 0) return out

	if (removed * added > limit) {
		for (let k = 0; k < Math.min(removed, added); k++) if (score(k, k) !== undefined) out[k] = k

		return out
	}

	const width = added + 1
	const best = new Float64Array((removed + 1) * width)
	const scores = new Float64Array(removed * added)

	for (let r = removed - 1; r >= 0; r--) {
		for (let a = added - 1; a >= 0; a--) {
			const own = score(r, a)

			// Any pair before none.
			scores[r * added + a] = own === undefined ? -1 : own + 0.001
			best[r * width + a] = Math.max(
				best[(r + 1) * width + a] ?? 0,
				best[r * width + a + 1] ?? 0,
				own === undefined ? 0 : own + 0.001 + (best[(r + 1) * width + a + 1] ?? 0)
			)
		}
	}

	for (let r = 0, a = 0; r < removed && a < added;) {
		const own = scores[r * added + a] ?? -1
		const here = best[r * width + a] ?? 0

		if (own >= 0 && here === own + (best[(r + 1) * width + a + 1] ?? 0)) out[r++] = a++
		else if (here === (best[r * width + a + 1] ?? 0)) a++
		else r++
	}

	return out
}

// How alike two texts are: what they begin and end alike with, as a share of the longer one.
export function likeness(a: string, b: string): number {
	if (a === b) return 1

	const shorter = Math.min(a.length, b.length)
	let start = 0
	let end = 0

	while (start < shorter && a.charCodeAt(start) === b.charCodeAt(start)) start++
	while (end < shorter - start && a.charCodeAt(a.length - 1 - end) === b.charCodeAt(b.length - 1 - end)) end++

	return (start + end) / Math.max(a.length, b.length)
}

// The table:name of a source table.
export function tableName(tree: UnitTree, table: number): string | undefined {
	return attributeNamed(tree, table, "table:name")
}

// The cells of a table row.
export function cellsOf(document: XmlDocument, row: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(row); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === "tc") out.push(child)
	}

	return out
}

// The grid column each of a row's cells starts in.
export function cellColumns(document: XmlDocument, cells: readonly number[]): number[] {
	let column = 0

	return cells.map(tc => {
		const start = column
		const tcPr = childNamed(document, tc, "tcPr")

		column += tcPr < 0 ? 1 : Number(document.attribute(childNamed(document, tcPr, "gridSpan"), "w:val") ?? "1") || 1

		return start
	})
}

// Whether a cell's text (cellText) has any characters.
export function showsText(text: string): boolean {
	return text.replaceAll("\u0000", "").replaceAll("\n", "") !== ""
}
