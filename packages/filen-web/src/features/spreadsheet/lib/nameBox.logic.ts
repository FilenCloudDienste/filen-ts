import {
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	cellName,
	columnIndex,
	definedNameAt,
	definedNameProblem,
	shownDefinedName,
	type SheetId,
	type SheetQueryResult,
	type SheetRange,
	type SheetSummary
} from "@filen/office/core/sheet"
import { cellSelection, extendSelection, singleCell, type GridSelection } from "@filen/office/react/sheet"

export type NameBoxDefinedNames = SheetQueryResult<"names.list">

// Orders defined names as Excel does, without regard to case or accents. One collator for every sort: localeCompare
// with options builds a new ICU collator per call.
export const NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" })

// What the name box was given: a reference (a cell, a range from either corner, whole columns "A:C" or rows "1:3",
// "$" allowed) or a defined name, either one after a sheet name ("Sheet2!A1", "'My sheet'!B2"). null for anything
// else.
export type NameBoxTarget =
	| { readonly kind: "range"; readonly sheet: string | null; readonly range: SheetRange }
	| { readonly kind: "name"; readonly sheet: string | null; readonly name: string }

// Where it goes: a range on a worksheet.
export interface NameBoxPlace {
	readonly sheet: SheetId
	readonly range: SheetRange
}

interface NameBoxCell {
	readonly row: number
	readonly col: number
}

// The cell a file keeps names' relative references as read from: A1.
const FILE_CELL: NameBoxCell = { row: 0, col: 0 }

const CELL = /^\$?([A-Za-z]{1,3})\$?([0-9]{1,7})$/
const COLUMN = /^\$?([A-Za-z]{1,3})$/
const ROW = /^\$?([0-9]{1,7})$/
const CELL_SHAPED = /^([A-Za-z]{1,3})([0-9]+)$/
// How many names one name may go through (one naming another) before it counts as naming nothing.
const MAX_NAME_DEPTH = 4

function cell(text: string): { row: number; col: number } | null {
	const match = CELL.exec(text)

	if (match === null) {
		return null
	}

	const col = columnIndex(match[1] ?? "")
	const row = Number(match[2]) - 1

	return row >= 0 && row < SHEET_MAX_ROWS && col >= 0 && col < SHEET_MAX_COLS ? { row, col } : null
}

function column(text: string): number | null {
	const match = COLUMN.exec(text)

	if (match === null) {
		return null
	}

	const col = columnIndex(match[1] ?? "")

	return col >= 0 && col < SHEET_MAX_COLS ? col : null
}

function row(text: string): number | null {
	const match = ROW.exec(text)

	if (match === null) {
		return null
	}

	const index = Number(match[1]) - 1

	return index >= 0 && index < SHEET_MAX_ROWS ? index : null
}

function span(startRow: number, startCol: number, endRow: number, endCol: number): SheetRange {
	return {
		startRow: Math.min(startRow, endRow),
		startCol: Math.min(startCol, endCol),
		endRow: Math.max(startRow, endRow),
		endCol: Math.max(startCol, endCol)
	}
}

// The cells a reference without a sheet names: a cell, a range, whole columns or whole rows of the grid. null for
// anything else.
export function parseReference(text: string): SheetRange | null {
	const parts = text.split(":")

	if (parts.length > 2) {
		return null
	}

	const first = parts[0] ?? ""

	if (parts.length === 1) {
		const point = cell(first)

		return point === null ? null : span(point.row, point.col, point.row, point.col)
	}

	const second = parts[1] ?? ""
	const start = cell(first)
	const end = cell(second)

	if (start !== null && end !== null) {
		return span(start.row, start.col, end.row, end.col)
	}

	const startCol = column(first)
	const endCol = column(second)

	if (startCol !== null && endCol !== null) {
		return span(0, startCol, SHEET_MAX_ROWS - 1, endCol)
	}

	const startRow = row(first)
	const endRow = row(second)

	return startRow !== null && endRow !== null ? span(startRow, 0, endRow, SHEET_MAX_COLS - 1) : null
}

// The last "!" outside a quoted sheet name, -1 for none.
function sheetSeparator(text: string): number {
	let quoted = false
	let found = -1

	for (let k = 0; k < text.length; k++) {
		const char = text[k]

		if (char === "'") {
			quoted = !quoted
		} else if (char === "!" && !quoted) {
			found = k
		}
	}

	return found
}

// A sheet name as a reference writes it: quoted with "''" for a quote, or bare. null when it is neither.
function sheetName(text: string): string | null {
	if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
		const inner = text.slice(1, -1)

		return inner === "" || /'(?!')/.test(inner.replaceAll("''", "")) ? null : inner.replaceAll("''", "'")
	}

	return text === "" || /['\s]/.test(text) ? null : text
}

// Whether text has a cell's shape past the grid (YTD2024): no reference, and no name to define here, but one a workbook
// may hold.
function pastGrid(text: string): boolean {
	const match = CELL_SHAPED.exec(text)

	return match !== null && (columnIndex(match[1] ?? "") >= SHEET_MAX_COLS || Number(match[2]) > SHEET_MAX_ROWS)
}

export function parseNameBox(input: string): NameBoxTarget | null {
	const text = input.trim()
	const bang = sheetSeparator(text)
	const sheet = bang < 0 ? null : sheetName(text.slice(0, bang))

	if (bang >= 0 && sheet === null) {
		return null
	}

	const rest = bang < 0 ? text : text.slice(bang + 1)
	const range = parseReference(rest)

	if (range !== null) {
		return { kind: "range", sheet, range }
	}

	return definedNameProblem(rest) === null || pastGrid(rest) ? { kind: "name", sheet, name: rest } : null
}

// One answer's defined names by scope (a sheet's id, null for the workbook's) and upper-case shown name, the first of
// each kept as a lookup in order would find it. Built once per answer, so following names is one map lookup each, not
// a pass over every name.
type NameIndex = ReadonlyMap<SheetId | null, ReadonlyMap<string, NameBoxDefinedNames[number]>>

const nameIndexes = new WeakMap<NameBoxDefinedNames, NameIndex>()

function nameIndex(names: NameBoxDefinedNames): NameIndex {
	const held = nameIndexes.get(names)

	if (held !== undefined) {
		return held
	}

	const index = new Map<SheetId | null, Map<string, NameBoxDefinedNames[number]>>()

	for (const entry of names) {
		let scoped = index.get(entry.sheet)

		if (scoped === undefined) {
			scoped = new Map()
			index.set(entry.sheet, scoped)
		}

		const key = shownDefinedName(entry.name).toUpperCase()

		if (!scoped.has(key)) {
			scoped.set(key, entry)
		}
	}

	nameIndexes.set(names, index)

	return index
}

function worksheetNamed(sheets: readonly SheetSummary[], name: string): SheetSummary | undefined {
	const upper = name.toUpperCase()

	return sheets.find(entry => entry.name.toUpperCase() === upper)
}

function resolve(
	target: NameBoxTarget,
	own: SheetId,
	sheets: readonly SheetSummary[],
	names: NameIndex,
	active: NameBoxCell,
	depth: number
): NameBoxPlace | null {
	let scope = own

	if (target.sheet !== null) {
		const named = worksheetNamed(sheets, target.sheet)

		if (named?.kind !== "worksheet") {
			return null
		}

		scope = named.id
	}

	if (target.kind === "range") {
		return { sheet: scope, range: target.range }
	}

	if (depth >= MAX_NAME_DEPTH) {
		return null
	}

	const upper = target.name.toUpperCase()
	// A sheet's own name before the workbook's; "Sheet2!Name" names only Sheet2's own.
	const defined = names.get(scope)?.get(upper) ?? (target.sheet === null ? names.get(null)?.get(upper) : undefined)

	if (defined === undefined) {
		return null
	}

	const formula = definedNameAt(defined, active.row, active.col).trim()
	const refers = parseNameBox(formula.startsWith("=") ? formula.slice(1) : formula)

	return refers === null ? null : resolve(refers, defined.sheet ?? scope, sheets, names, active, depth + 1)
}

// Where a target goes from sheet `own`: its sheet found whatever its case (a worksheet; a chartsheet's or a missing
// sheet's is nowhere), a name looked up as Excel does (the sheet's own, then the workbook's) and followed to one area
// of a worksheet, its relative references read from the active cell. null for nowhere.
export function resolveNameBox(
	target: NameBoxTarget,
	own: SheetId,
	sheets: readonly SheetSummary[],
	names: NameBoxDefinedNames,
	active: NameBoxCell = FILE_CELL
): NameBoxPlace | null {
	return resolve(target, own, sheets, nameIndex(names), active, 0)
}

// The names the box's list offers on sheet `own`, sorted as Excel sorts them: the workbook's and the sheet's own (which
// hides a workbook name it shares), those that name one area of a worksheet (whatever the active cell: moving a
// relative reference keeps it an area).
export function nameBoxNames(own: SheetId, sheets: readonly SheetSummary[], names: NameBoxDefinedNames): string[] {
	const index = nameIndex(names)
	const listed = new Map<string, string>()

	for (const entry of names) {
		if (entry.sheet !== null && entry.sheet !== own) {
			continue
		}

		const name = shownDefinedName(entry.name)
		const key = name.toUpperCase()

		if (!listed.has(key) && resolve({ kind: "name", sheet: null, name }, own, sheets, index, FILE_CELL, 0) !== null) {
			listed.set(key, name)
		}
	}

	return [...listed.values()].sort(NAME_COLLATOR.compare)
}

// The selection a place makes: its range grown to the merges it cuts, the active cell its top left.
export function nameBoxSelection(range: SheetRange, merges: readonly SheetRange[]): GridSelection {
	const start = { row: range.startRow, col: range.startCol }
	const grown = extendSelection(cellSelection(start, merges), { row: range.endRow, col: range.endCol }, merges)
	const last = grown.ranges[grown.ranges.length - 1] ?? range
	const active = { row: last.startRow, col: last.startCol }

	return { ...grown, active, anchor: active }
}

// What the box shows: the active cell, as Excel's Name Box shows it (a merge by its top-left cell).
export function nameBoxShown(selection: GridSelection, merges: readonly SheetRange[]): string {
	const last = selection.ranges[selection.ranges.length - 1]

	return singleCell(selection, merges) && last !== undefined
		? cellName(last.startRow, last.startCol)
		: cellName(selection.active.row, selection.active.col)
}
