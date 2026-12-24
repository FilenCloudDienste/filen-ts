import { sameDefinedName } from "../../sheet/definedNames"
import type { SheetId, SheetRange } from "../../sheet/protocol"
import { callArguments, definedNameAt, sheetNameNeedsQuotes } from "../../sheet/refs/formulaRefs"
import type { XlsxSheetEntry, XlsxWorkbookModel } from "../model/types"
import { parseRef } from "../refs/sqref"
import { inSheet, parseRangeRef } from "../write/text"
import { leavesWorkbook } from "./target"

// Where a link inside the workbook goes: a location (§18.3.1.47 location; HYPERLINK's "#" link_location) is a
// reference (cells, whole columns "B:B" or rows "3:3"), optionally on a named sheet, or a defined name (local to the
// link's sheet first, then the workbook's; "Sheet2!Name" is Sheet2's own). In an OpenDocument spreadsheet it may be a
// sheet's name alone ("#Two"), which names the sheet however its cells move.

export interface LinkPlace {
	readonly sheet: SheetId
	readonly range: SheetRange
}

interface LinkCell {
	readonly row: number
	readonly col: number
}

// The cell a file keeps names' relative references as read from: A1.
const FILE_CELL: LinkCell = { row: 0, col: 0 }

// The last "!" outside a quoted sheet name, -1 for none.
function sheetSeparator(text: string): number {
	let quoted = false
	let found = -1

	for (let k = 0; k < text.length; k++) {
		const char = text[k]

		if (char === "'") quoted = !quoted
		else if (char === "!" && !quoted) found = k
	}

	return found
}

function sheetName(text: string): string {
	const trimmed = text.trim()

	return trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2 ? trimmed.slice(1, -1).replaceAll("''", "'") : trimmed
}

const WHOLE_AXIS = /^(?:[A-Za-z]{1,3}:[A-Za-z]{1,3}|\d{1,7}:\d{1,7})$/

// Whether text without "$" has the form of cells, whole columns or whole rows, in or past the grid.
export function cellsForm(text: string): boolean {
	return WHOLE_AXIS.test(text) || parseRangeRef(text) !== undefined
}

// The cells a reference names, null for one past the grid (which a defined name's text may look like: YTD2024).
export function reference(text: string): SheetRange | null {
	const plain = text.trim().replaceAll("$", "")
	const range = WHOLE_AXIS.test(plain) ? parseRef(plain) : parseRangeRef(plain)

	return range !== null && range !== undefined && inSheet(range) ? range : null
}

// Where a link with a relationship goes: its target with the fragment its location holds ("https://host/page" and
// "part"), the location then being no place in the workbook. Null for a link to one.
export function externalTarget(target: string | undefined, location: string | null): string | null {
	if (!leavesWorkbook(target, location ?? "")) return null

	const place = (location ?? "").replace(/^#/, "")

	// An address the location repeats is no fragment of it.
	if (place === target) return target

	// The shared link policy takes no white space in an address.
	const fragment = place.replace(/\s/g, space => encodeURIComponent(space))

	return fragment === "" || target.includes("#") ? target : `${target}#${fragment}`
}

// A name's relative references read from `cell`, the link's.
export function resolvePlace(workbook: XlsxWorkbookModel, own: SheetId, location: string, cell: LinkCell = FILE_CELL): LinkPlace | null {
	const place = resolveReference(workbook, own, location, cell)

	if (place !== null) return place

	const sheet = sheetAlone(workbook, own, location)

	return sheet === null ? null : { sheet: sheet.id, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 } }
}

// The sheet name a place of an OpenDocument spreadsheet writes, quoted or not ("Two", "$Two", "$'My Sheet'").
export function placeSheetName(text: string): string {
	const name = text.replace(/^\$/, "")

	return /^'.*'$/s.test(name) ? name.slice(1, -1).replaceAll("''", "'") : name
}

// The sheet an OpenDocument spreadsheet's location names alone, null where it is a reference, a defined name or no sheet.
export function sheetAlone(workbook: XlsxWorkbookModel, own: SheetId, location: string): XlsxSheetEntry | null {
	if (workbook.format !== "ods") return null

	const name = placeSheetName(location.replace(/^#/, "")).toUpperCase()
	const sheet = workbook.sheets.find(entry => entry.kind === "worksheet" && entry.name.toUpperCase() === name)

	return sheet === undefined || resolveReference(workbook, own, location) !== null ? null : sheet
}

// A sheet's location by its name alone, or by its first cell where the name alone would read as something else.
export function sheetLocation(workbook: XlsxWorkbookModel, name: string): string {
	if (!/[!$'.:#]/.test(name) && !cellsForm(name.trim()) && !workbook.definedNames.some(defined => sameDefinedName(defined.name, name)))
		return name

	return `${sheetNameNeedsQuotes(name) ? `'${name.replaceAll("'", "''")}'` : name}!A1`
}

// A reference or a defined name (its relative references read from `cell`), never a sheet's name alone.
export function resolveReference(
	workbook: XlsxWorkbookModel,
	own: SheetId,
	location: string,
	cell: LinkCell = FILE_CELL,
	depth = 0
): LinkPlace | null {
	let text = location.trim()

	if (text.startsWith("#")) text = text.slice(1)
	if (text === "" || depth > 4) return null

	const bang = sheetSeparator(text)
	let on = own

	if (bang >= 0) {
		const name = sheetName(text.slice(0, bang)).toUpperCase()
		const sheet = workbook.sheets.find(entry => entry.name.toUpperCase() === name)

		if (sheet === undefined || sheet.kind !== "worksheet") return null

		on = sheet.id
		text = text.slice(bang + 1).trim()
	}

	const range = reference(text)

	if (range !== null) return { sheet: on, range }

	const named = (scope: SheetId | null) => workbook.definedNames.find(name => name.sheet === scope && sameDefinedName(name.name, text))
	const defined = named(on) ?? (bang >= 0 ? undefined : named(null))

	return defined === undefined ? null : resolveReference(workbook, on, definedNameAt(defined, cell.row, cell.col), cell, depth + 1)
}

// A HYPERLINK formula's arguments as written, split at top-level commas (strings, sheet names, structured references,
// parentheses and array constants kept whole). Null when the formula is not one call of HYPERLINK.
export function hyperlinkArguments(formula: string): string[] | null {
	const match = /^\s*=?\s*(?:_xlfn\.)?HYPERLINK\s*\(/i.exec(formula)
	const call = match === null ? null : callArguments(formula, match[0].length - 1)

	return call === null || formula.slice(call.end).trim() !== "" ? null : call.args.map(argument => argument.trim())
}

// A string literal's text, null when the argument is not one.
export function stringLiteral(argument: string): string | null {
	return /^"(?:[^"]|"")*"$/.test(argument) ? argument.slice(1, -1).replaceAll('""', '"') : null
}
