import type { SheetId, SheetRange } from "../../sheet/protocol"
import { definedNameAt, sheetNameNeedsQuotes } from "../../sheet/refs/formulaRefs"
import type { XlsxSheetEntry, XlsxWorkbookModel } from "../model/types"
import { parseRangeRef } from "../write/text"

// Where a link inside the workbook goes: a location (§18.3.1.47 location; HYPERLINK's "#" link_location) is a
// reference, optionally on a named sheet, or a defined name (local to the link's sheet first, then the workbook's). In an
// OpenDocument spreadsheet it may be a sheet's name alone ("#Two"), which names the sheet however its cells move.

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

function reference(text: string): SheetRange | null {
	return parseRangeRef(text.trim().replaceAll("$", "")) ?? null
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
	const upper = name.toUpperCase()

	if (!/[!$'.:#]/.test(name) && reference(name) === null && !workbook.definedNames.some(defined => defined.name.toUpperCase() === upper))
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

	if (bang >= 0) {
		const name = sheetName(text.slice(0, bang)).toUpperCase()
		const sheet = workbook.sheets.find(entry => entry.name.toUpperCase() === name)
		const range = reference(text.slice(bang + 1))

		return sheet === undefined || sheet.kind !== "worksheet" || range === null ? null : { sheet: sheet.id, range }
	}

	const range = reference(text)

	if (range !== null) return { sheet: own, range }

	const upper = text.toUpperCase()
	const defined =
		workbook.definedNames.find(name => name.sheet === own && name.name.toUpperCase() === upper) ??
		workbook.definedNames.find(name => name.sheet === null && name.name.toUpperCase() === upper)

	return defined === undefined
		? null
		: resolveReference(workbook, defined.sheet ?? own, definedNameAt(defined, cell.row, cell.col), cell, depth + 1)
}

// A HYPERLINK formula's arguments as written: up to its first two, split at top-level commas (strings, parentheses
// and array constants kept whole). Null when the formula is not one call of HYPERLINK.
export function hyperlinkArguments(formula: string): string[] | null {
	const match = /^\s*=?\s*(?:_xlfn\.)?HYPERLINK\s*\(/i.exec(formula)

	if (match === null) return null

	const args: string[] = []
	let depth = 0
	let quoted = false
	let start = match[0].length

	for (let k = start; k < formula.length; k++) {
		const char = formula[k]

		if (quoted) {
			if (char === '"') {
				if (formula[k + 1] === '"') k++
				else quoted = false
			}

			continue
		}

		if (char === '"') quoted = true
		else if (char === "(" || char === "{") depth++
		else if (char === ")" || char === "}") {
			if (depth === 0) {
				args.push(formula.slice(start, k).trim())

				return formula.slice(k + 1).trim() === "" ? args : null
			}

			depth--
		} else if (char === "," && depth === 0) {
			args.push(formula.slice(start, k).trim())
			start = k + 1
		}
	}

	return null
}

// A string literal's text, null when the argument is not one.
export function stringLiteral(argument: string): string | null {
	return /^"(?:[^"]|"")*"$/.test(argument) ? argument.slice(1, -1).replaceAll('""', '"') : null
}
