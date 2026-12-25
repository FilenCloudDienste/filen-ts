import { isNameChar, skipQuoted } from "../../sheet/refs/scan"
import { decodeXstring } from "../model/strings"

// Structured references (MS-XLSX §2.2.2 Formulas, structure-reference): Table1[Col], Table1[[#Headers],[A]:[C]],
// Table1[@Col], and inside a table's own formulas [@Col] with no table name. They name a table and its columns, so
// a structure edit changes one only when the table, or a column it names, is deleted: it then becomes #REF!.

// `columns`: the deleted columns, by columnKey.
export type TableEdit = { readonly deleted: true } | { readonly deleted: false; readonly columns: ReadonlySet<string> }

const SPACE = 32
const EXCLAMATION = 33
const QUOTE = 34
const APOSTROPHE = 39
const BRACKET_OPEN = 91
const BRACKET_CLOSE = 93
// Brackets of one formula never closing that a rename reads past: each costs a scan to its end, and a formula Excel
// takes has none.
const MAX_UNCLOSED = 8

// Past a bracketed run (nested; "'" escapes the next character), or -1 when it never closes.
function bracketEnd(text: string, start: number): number {
	let depth = 0

	for (let index = start; index < text.length; index++) {
		const code = text.charCodeAt(index)

		if (code === APOSTROPHE) {
			index++

			continue
		}

		if (code === BRACKET_OPEN) depth++

		if (code === BRACKET_CLOSE && --depth === 0) return index + 1
	}

	return -1
}

function nameEnd(text: string, start: number): number {
	let end = start

	while (end < text.length && isNameChar(text.charCodeAt(end))) end++

	return end
}

// Past a workbook's index or name in brackets ([1], [Book.xlsx]) starting at `start`, or 0 when it holds a bracket or
// an apostrophe, as a structured reference's specifier does and an unquoted name of a workbook does not.
function bookEnd(text: string, start: number): number {
	for (let index = start + 1; index < text.length; index++) {
		const code = text.charCodeAt(index)

		if (code === BRACKET_CLOSE) return index + 1
		if (code === BRACKET_OPEN || code === APOSTROPHE) return 0
	}

	return 0
}

// Past a reference into another workbook starting at `start` ([1]!Name, [1]Sheet!A1, '[1]My sheet'!A1) and the
// bracketed run after its name (the end of the text when it never closes), or -1 when none starts there. [0] is this
// workbook; no local sheet's name holds "[".
function externalEnd(text: string, start: number): number {
	const quoted = text.charCodeAt(start) === APOSTROPHE
	const book = quoted ? start + 1 : start

	if (text.startsWith("[0]", book)) return -1

	const close = quoted ? skipQuoted(text, start, APOSTROPHE) : bookEnd(text, start)

	if (close === 0 || (quoted && !text.slice(book, close).includes("["))) return -1

	const prefix = quoted ? close : nameEnd(text, close)

	if (text.charCodeAt(prefix) !== EXCLAMATION) return -1

	const end = nameEnd(text, prefix + 1)

	if (text.charCodeAt(end) !== BRACKET_OPEN) return end

	const past = bracketEnd(text, end)

	return past < 0 ? text.length : past
}

// Past what holds no name of a table here starting at `start` (a string, a quoted sheet name, a reference into another
// workbook); `start` itself when nothing such does.
function pastOpaque(text: string, start: number, code: number): number {
	if (code !== QUOTE && code !== APOSTROPHE && code !== BRACKET_OPEN) return start

	const external = code === QUOTE ? -1 : externalEnd(text, start)

	if (external >= 0) return external

	return code === BRACKET_OPEN ? start : skipQuoted(text, start, code)
}

// A column's name as names are compared: a table part escapes a line break as _x000a_ (ST_Xstring), a formula holds
// it as itself or escaped too.
export function columnKey(name: string): string {
	return decodeXstring(name).replace(/\r\n?/g, "\n").toUpperCase()
}

function unescape(name: string): string {
	return name.replace(/'(.)/g, "$1")
}

// An unbracketed name without the spaces beside it. Other white space (a line break) is part of the name.
function unspaced(name: string): string {
	let start = 0
	let end = name.length

	while (start < end && name.charCodeAt(start) === SPACE) start++
	while (end > start && name.charCodeAt(end - 1) === SPACE) end--

	return name.slice(start, end)
}

// The column names a specifier (the text inside the outer brackets) names; special items (#Data, #This Row) name
// none.
export function specifierColumns(inner: string): string[] {
	const columns: string[] = []
	// A bracketed name keeps its spaces (they are part of it); an unbracketed one's ends are the brackets' spacing.
	const item = (name: string): void => {
		if (name !== "" && !name.startsWith("#")) columns.push(unescape(name))
	}

	if (inner.trimStart().startsWith("@")) {
		const rest = inner.trimStart().slice(1)
		const bracketed = rest.trim()

		item(bracketed.startsWith("[") && bracketed.endsWith("]") ? bracketed.slice(1, -1) : unspaced(rest))

		return columns
	}

	if (!inner.trimStart().startsWith("[")) {
		item(unspaced(inner))

		return columns
	}

	// [[#Headers],[A]:[C]] and [@[A]]: every bracketed part.
	for (let index = 0; index < inner.length; index++) {
		if (inner.charCodeAt(index) === APOSTROPHE) {
			index++

			continue
		}

		if (inner.charCodeAt(index) !== BRACKET_OPEN) continue

		const end = bracketEnd(inner, index)

		if (end < 0) break

		item(inner.slice(index + 1, end - 1))
		index = end - 1
	}

	return columns
}

function broken(table: string, columns: readonly string[], tables: ReadonlyMap<string, TableEdit>): boolean {
	const edit = tables.get(table.toUpperCase())

	if (edit === undefined) return false
	if (edit.deleted) return true

	return columns.some(column => edit.columns.has(columnKey(column)))
}

// The formula with every structured reference into a deleted table or column replaced by #REF!. `context`: the
// table whose own formula this is (its references may omit the table's name).
export function rewriteStructured(text: string, context: string | null, tables: ReadonlyMap<string, TableEdit>): string {
	let out = ""
	let pending = 0
	let index = 0

	while (index < text.length) {
		const code = text.charCodeAt(index)
		const past = pastOpaque(text, index, code)

		if (past > index) {
			index = past

			continue
		}

		if (code === 35) {
			// An error literal (#REF!, #N/A): its letters are not a name.
			index++
			while (index < text.length && (isNameChar(text.charCodeAt(index)) || text.charCodeAt(index) === 47)) index++

			continue
		}

		const start = index
		let table: string | null

		if (isNameChar(code) && (code < 48 || code > 57)) {
			const end = nameEnd(text, index)

			if (text.charCodeAt(end) !== BRACKET_OPEN) {
				index = end

				continue
			}

			table = text.slice(index, end)
			index = end
		} else if (code === BRACKET_OPEN) {
			table = context
		} else {
			index++

			continue
		}

		const end = bracketEnd(text, index)

		if (end < 0) break

		// [0]Sheet1!A1 names this workbook, not a table.
		const workbook = text.charCodeAt(nameEnd(text, end)) === EXCLAMATION

		if (!workbook && table !== null && broken(table, specifierColumns(text.slice(index + 1, end - 1)), tables)) {
			out += `${text.slice(pending, start)}#REF!`
			pending = end
		}

		index = end
	}

	return pending === 0 ? text : out + text.slice(pending)
}

// The formula with every structured reference to a table in `names` (upper case -> new name) naming the new one.
export function renameTables(text: string, names: ReadonlyMap<string, string>): string {
	let out = ""
	let pending = 0
	let index = 0
	let unclosed = 0

	while (index < text.length) {
		const code = text.charCodeAt(index)
		const past = pastOpaque(text, index, code)

		if (past > index) {
			index = past

			continue
		}

		if (code === BRACKET_OPEN) {
			// Column names: an apostrophe in them escapes, and a double quote is a character of the name.
			const end = bracketEnd(text, index)

			if (end < 0 && ++unclosed > MAX_UNCLOSED) break

			index = end < 0 ? index + 1 : end

			continue
		}

		if (!isNameChar(code) || (code >= 48 && code <= 57)) {
			index++

			continue
		}

		const end = nameEnd(text, index)
		const renamed = text.charCodeAt(end) === BRACKET_OPEN ? names.get(text.slice(index, end).toUpperCase()) : undefined

		if (renamed !== undefined) {
			out += `${text.slice(pending, index)}${renamed}`
			pending = end
		}

		index = end
	}

	return pending === 0 ? text : out + text.slice(pending)
}
