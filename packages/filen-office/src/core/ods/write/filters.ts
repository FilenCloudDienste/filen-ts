import { parseRangeRef } from "../../xlsx/write/text"
import { booleanAttribute } from "../../xlsx/read/styleRecords"
import { filterNumber } from "../../sheet/filter/criteria"
import { columnName } from "../../sheet/refs/cellRef"
import { ofSheetName } from "../formula/toOf"
import { encodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../xml/index"

// A sheet's autoFilter as the table:database-range LibreOffice keeps it in (ODF 1.3 Part 3 §9.4.15): its range with
// filter buttons, and its criteria as table:filter conditions (§9.5), the inverse of features.ts filterColumns. A
// criterion the reader cannot take back (top ten, dynamic, colour filters, "or" across columns, an equality with a
// wildcard inside its text) is refused.

export class FilterRefused extends Error {}

const OPERATORS: Readonly<Record<string, string>> = {
	equal: "=",
	notEqual: "!=",
	lessThan: "<",
	lessThanOrEqual: "<=",
	greaterThan: ">",
	greaterThanOrEqual: ">="
}

// A text test by whether anything may follow the text and precede it, in the names LibreOffice reads and writes (ODF's
// own, begins and !begins, it takes for an equality).
const STARTS = ["begins-with", "does-not-begin-with"] as const
const ENDS = ["ends-with", "does-not-end-with"] as const
const HOLDS = ["contains", "does-not-contain"] as const

interface Criterion {
	readonly operator: string
	readonly value: string
	// "number", or "text" for a value whose wildcard characters stand for themselves.
	readonly type?: "number" | "text"
	// Its value is a pattern with a wildcard inside, which no operator says: written as it is, only this reader takes it
	// for one.
	readonly pattern?: boolean
}

// The blank test, with the value LibreOffice gives it.
const EMPTY = { operator: "empty", value: "66", type: "number" } as const satisfies Criterion

// A customFilter as table:filter-condition says it.
function criterion(operator: string, value: string): Criterion {
	const said = OPERATORS[operator]

	if (said === undefined) throw new FilterRefused("A custom filter's operator")

	const negated = operator === "notEqual"

	if (negated && (value === "" || value === " ")) return { operator: "!empty", value: "67", type: "number" }
	if (operator === "equal" && value === "") return EMPTY
	if (!Number.isNaN(filterNumber(value))) return { operator: said, value, type: "number" }
	if (!negated && operator !== "equal") return { operator: said, value }

	// Each character, an escaped one ("~*") as one; a "*" at either end is what the operator says.
	const characters = value.match(/~[*?~]|[^]/g) ?? []
	const before = characters[0] === "*"
	const after = characters.length > 1 && characters.at(-1) === "*"
	const inner = characters.slice(before ? 1 : 0, after ? -1 : undefined)

	if (inner.includes("*") || inner.includes("?")) return { operator: said, value, pattern: true }

	const literal = inner.map(character => character.at(-1) ?? "").join("")

	if (before || after) return { operator: (before ? (after ? HOLDS : ENDS) : STARTS)[negated ? 1 : 0], value: literal }

	return /[*?~]/.test(literal) ? { operator: said, value: literal, type: "text" } : { operator: said, value }
}

function elements(document: XmlDocument, node: number, local: string): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === local) out.push(child)

	return out
}

function condition(field: number, operator: string, value: string, items: readonly string[] = [], type?: string): string {
	const set = items.map(item => `<table:filter-set-item table:value="${escapeAttribute(item)}"/>`).join("")
	const open = `<table:filter-condition table:field-number="${field}"${type === undefined ? "" : ` table:data-type="${type}"`} table:value="${escapeAttribute(value)}" table:operator="${escapeAttribute(operator)}"`

	return set === "" ? `${open}/>` : `${open}>${set}</table:filter-condition>`
}

// The database range of an autoFilter section on `sheet` (its name as table:name shows it), null without one. `exact`
// refuses a pattern no operator says wherever it is; without it only what the reader takes otherwise is refused, as
// files saved with such a pattern must stay savable.
export function filterRange(markup: string, sheet: string, name: string, exact = false): string | null {
	if (markup.trim() === "") return null

	const document = parseXml(encodeUtf8(markup))
	const root = document.documentElement()
	const range = parseRangeRef(document.attribute(root, "ref") ?? "")

	if (range === undefined || range === null) throw new FilterRefused("An autoFilter range")

	const quoted = ofSheetName(sheet)
	const address = `${quoted}.${columnName(range.startCol)}${range.startRow + 1}:${quoted}.${columnName(range.endCol)}${range.endRow + 1}`
	const conditions: string[] = []
	let combined = "and"

	for (const filterColumn of elements(document, root, "filterColumn")) {
		const field = Number(document.attribute(filterColumn, "colId") ?? "0")
		const values = elements(document, filterColumn, "filters")[0]
		const customs = elements(document, filterColumn, "customFilters")[0]

		if (values !== undefined) {
			if (elements(document, values, "dateGroupItem").length > 0) throw new FilterRefused("A date-group filter")

			const items = elements(document, values, "filter").map(node => document.attribute(node, "val") ?? "")

			// Blanks are a value of no characters among others, the empty test alone. Such a value says them too where it is
			// the only one: read back it is one with the blanks.
			if (booleanAttribute(document, values, "blank", false)) {
				if (items.length === 0) {
					conditions.push(condition(field, EMPTY.operator, EMPTY.value, [], EMPTY.type))

					continue
				}

				if (!items.includes("")) items.push("")
			}

			if (items.length === 0) continue

			conditions.push(condition(field, "=", items[0] ?? "", items.length > 1 ? items : []))
		} else if (customs !== undefined) {
			const list = elements(document, customs, "customFilter")

			if (list.length > 2) throw new FilterRefused("More than two custom filters")

			const and = booleanAttribute(document, customs, "and", false)
			const criteria = list.map(custom =>
				criterion(document.attribute(custom, "operator") ?? "equal", document.attribute(custom, "val") ?? "")
			)

			const patterned = criteria.some(({ pattern }) => pattern === true)

			if (exact && patterned) throw new FilterRefused("A wildcard inside a custom filter's text")

			// Equalities alone, any of which shows a row, are read as a list of values: right for texts.
			const either = criteria.length > 0 && !(and && criteria.length > 1) && criteria.every(({ operator }) => operator === "=")

			if (either && criteria.every(({ type }) => type !== "number")) {
				if (patterned) throw new FilterRefused("A wildcard inside a custom filter's text")

				const values = criteria.map(({ value }) => value)

				conditions.push(condition(field, "=", values[0] ?? "", values.length > 1 ? values : []))

				continue
			}

			if (!and && criteria.length > 1) {
				if (elements(document, root, "filterColumn").length > 1)
					throw new FilterRefused("Custom filters joined by or with other columns")

				combined = "or"
			}

			for (const { operator, value, type } of criteria) {
				const said = condition(field, operator, value, [], type)

				if (!either) {
					conditions.push(said)

					continue
				}

				// A number is that between itself and itself (features.ts onlyNumber): LibreOffice writes "=" for one picked
				// from its list, which is the text its cells show.
				const terms =
					type === "number" ? [condition(field, ">=", value, [], type), condition(field, "<=", value, [], type)] : [said]

				// Each a group of its own, a text too: LibreOffice joins a condition after a group by and.
				if (criteria.length === 1) conditions.push(...terms)
				else conditions.push(`<table:filter-and>${terms.join("")}</table:filter-and>`)
			}
		} else {
			throw new FilterRefused("A top ten, dynamic or colour filter")
		}
	}

	const filter =
		conditions.length === 0
			? ""
			: conditions.length === 1
				? `<table:filter>${conditions[0] ?? ""}</table:filter>`
				: `<table:filter><table:filter-${combined}>${conditions.join("")}</table:filter-${combined}></table:filter>`

	return `<table:database-range table:name="${escapeAttribute(name)}" table:target-range-address="${escapeAttribute(address)}" table:display-filter-buttons="true">${filter}</table:database-range>`
}
