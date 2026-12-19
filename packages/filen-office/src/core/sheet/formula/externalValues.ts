import { EXTERNAL_FUNCTION } from "../functions/engineNames"
import { SHEET_MAX_COLS } from "../protocol"
import {
	externalReferenceSpans,
	sameSheet,
	singleReference,
	spanCallArguments,
	type CallArgument,
	type ExternalSpan,
	type RefArea,
	type SpanContext
} from "../refs/formulaRefs"

// References into other workbooks calculated from the values the file keeps of them (ECMA-376 Part 1 §18.14
// externalLink, sheetDataSet), as Excel and LibreOffice calculate them while the source is not open: nothing is ever
// read from the source itself. A cell holding a value is written into the formula as that value; a range, or a blank
// cell, as FILEN.EXTERNAL(id) (functions/external.ts), which gives its values (a blank as an empty cell) from one
// record per distinct reference. A formula reading other workbooks and this one follows its own cells.
// A reference passed whole to a function reads as a reference, not a value: SUM, COUNT and the like skip the text,
// logical values and blanks of a referenced cell but count a literal's, and a whole column or row has a million cells
// where the file keeps fewer. Such an argument is written only where it reads the same (FUNCTION_VALUES,
// AGGREGATES, TABLE_ARGUMENTS); anywhere else the formula keeps its stored result.

// A value the file keeps of a cell of another workbook.
export type ExternalValue = number | string | boolean | { readonly error: string }

export interface ExternalSheetValues {
	// By row * SHEET_MAX_COLS + col.
	readonly cells: ReadonlyMap<number, ExternalValue>
	// The last row and column holding a value, -1 for none.
	readonly lastRow: number
	readonly lastCol: number
}

export interface ExternalName {
	readonly name: string
	// The sheet (an index into `sheets`) a local name belongs to, null for a workbook name.
	readonly sheet: number | null
	// Without its "=".
	readonly refersTo: string
}

export interface ExternalBookValues {
	readonly sheets: readonly string[]
	// By sheet index: undefined where the file keeps no values of the sheet, or marks them failed to refresh.
	readonly data: readonly (ExternalSheetValues | undefined)[]
	readonly names: readonly ExternalName[]
}

// The cells one reference is written as at most: a larger range keeps the formula's stored result.
export const MAX_EXTERNAL_CELLS = 16_384
// The cells all distinct ranges of a document span at most, each built once and kept: past that a range keeps the
// formula's stored result, so ranges growing row by row (a running total filled down) cost no more than this.
export const MAX_EXTERNAL_AREA_CELLS = 262_144

// The cells of another workbook one reference names: what FILEN.EXTERNAL gives for it.
export interface ExternalArea {
	readonly data: ExternalSheetValues
	readonly startRow: number
	readonly startCol: number
	readonly endRow: number
	readonly endCol: number
	// A single cell (not a range of one), given as its value.
	readonly single: boolean
	// One cell given as a range with a blank beside it: the engine reads a one-cell range as its value, and an
	// aggregate counts what a value holds where it skips what a referenced cell does.
	readonly padded: boolean
}

// The references FILEN.EXTERNAL is called with, by id: one per distinct area of a sheet's values, so formulas reading
// the same range share its record (and its values, once built).
export class ExternalAreas {
	private readonly areas: ExternalArea[] = []
	// By the sheet's values, then the area's key: its id, or -1 for one holding a value no formula can read.
	private readonly ids = new WeakMap<ExternalSheetValues, Map<string, number>>()
	// The cells of the ranges given an id, a single cell not counted.
	private cells = 0

	area(id: number): ExternalArea | undefined {
		return this.areas[id]
	}

	idOf(
		data: ExternalSheetValues,
		startRow: number,
		startCol: number,
		endRow: number,
		endCol: number,
		single: boolean,
		padded = false
	): number {
		let known = this.ids.get(data)

		if (known === undefined) {
			known = new Map()
			this.ids.set(data, known)
		}

		const key = `${single ? "c" : padded ? "p" : "r"}${String(startRow)},${String(startCol)},${String(endRow)},${String(endCol)}`
		const id = known.get(key)

		if (id !== undefined) return id

		const cells = single ? 0 : (endRow - startRow + 1) * (endCol - startCol + 1) + (padded ? 1 : 0)
		const next =
			this.cells + cells <= MAX_EXTERNAL_AREA_CELLS && readable(data, startRow, startCol, endRow, endCol) ? this.areas.length : -1

		if (next >= 0) {
			this.areas.push({ data, startRow, startCol, endRow, endCol, single, padded })
			this.cells += cells
		}

		known.set(key, next)

		return next
	}
}

// Whether every value of an area is one a formula can hold.
function readable(data: ExternalSheetValues, startRow: number, startCol: number, endRow: number, endCol: number): boolean {
	for (let row = startRow; row <= endRow; row++)
		for (let col = startCol; col <= endCol; col++) {
			const value = data.cells.get(row * SHEET_MAX_COLS + col)

			if (value !== undefined && valueText(value, false) === null) return false
		}

	return true
}

// Functions that read a reference as a reference (where it is, whether it is one, its formula): given values in its
// place they would answer differently, so a formula calling one keeps its stored result.
// Files write the newer ones _xlfn.-prefixed (_xlfn.SHEET, _xlfn.FORMULATEXT).
const READS_REFERENCE = /(?:^|[^\w.])(?:_xlfn\.)?(?:ROW|COLUMN|CELL|ISREF|OFFSET|AREAS|SHEET|SHEETS|FORMULATEXT|ISFORMULA|INDIRECT)\s*\(/i

// Functions whose reference arguments count only what their cells hold, skipping blanks (and, but for COUNTA, text and
// logical values), however large: a whole column reads as the part the file keeps.
const AGGREGATES: ReadonlySet<string> = new Set([
	"SUM",
	"AVERAGE",
	"COUNT",
	"COUNTA",
	"MIN",
	"MAX",
	"PRODUCT",
	"MEDIAN",
	"SUMSQ",
	"STDEV",
	"STDEV.S",
	"STDEVP",
	"STDEV.P",
	"VAR",
	"VAR.S",
	"VARP",
	"VAR.P"
])

// The table argument of lookups that read past the kept part of a whole column as blanks they never match.
const TABLE_ARGUMENTS: ReadonlyMap<string, number> = new Map([
	["VLOOKUP", 1],
	["HLOOKUP", 1],
	["MATCH", 1]
])

// Arguments that take one value, a referenced cell read as the value it holds: every argument (-1), or the one at an
// index (a condition or a lookup value, where the others may pass a reference on).
const FUNCTION_VALUES: ReadonlyMap<string, number> = new Map([
	...[
		"ABS",
		"INT",
		"ROUND",
		"ROUNDUP",
		"ROUNDDOWN",
		"TRUNC",
		"MOD",
		"POWER",
		"SQRT",
		"EXP",
		"LN",
		"LOG",
		"LOG10",
		"SIGN",
		"LEN",
		"UPPER",
		"LOWER",
		"PROPER",
		"TRIM",
		"CLEAN",
		"LEFT",
		"RIGHT",
		"MID",
		"TEXT",
		"VALUE",
		"EXACT",
		"FIND",
		"SEARCH",
		"SUBSTITUTE",
		"REPLACE",
		"REPT",
		"CONCATENATE",
		"CODE",
		"T",
		"N",
		"NOT",
		"ISNUMBER",
		"ISTEXT",
		"ISNONTEXT",
		"ISLOGICAL",
		"ISBLANK",
		"ISERROR",
		"ISERR",
		"ISNA"
	].map(name => [name, -1] as const),
	...["IF", "CHOOSE", "SWITCH", "VLOOKUP", "HLOOKUP", "MATCH", "XLOOKUP", "XMATCH"].map(name => [name, 0] as const)
])

// Whether a cell's value written in place of the argument reads as the cell would.
function readsAsValue(argument: CallArgument): boolean {
	const index = FUNCTION_VALUES.get(argument.call)

	return index === -1 || index === argument.index || TABLE_ARGUMENTS.get(argument.call) === argument.index
}

// Whether the argument reads a whole column or row the same at the size the file keeps of it.
function sizeFree(argument: CallArgument | null): boolean {
	return argument !== null && (AGGREGATES.has(argument.call) || TABLE_ARGUMENTS.get(argument.call) === argument.index)
}

// The error values a formula can be written with.
const ERRORS: ReadonlySet<string> = new Set([
	"#NULL!",
	"#DIV/0!",
	"#VALUE!",
	"#REF!",
	"#NAME?",
	"#NUM!",
	"#N/A",
	"#GETTING_DATA",
	"#SPILL!",
	"#CALC!",
	"#FIELD!",
	"#BLOCKED!",
	"#CONNECT!",
	"#BUSY!",
	"#UNKNOWN!",
	"#EXTERNAL!"
])

// Whether a formula refers to another workbook, by the book its brackets name.
export function readsExternal(formula: string, book?: string): boolean {
	const spans = externalReferenceSpans(formula)

	return book === undefined ? spans.length > 0 : spans.some(span => span.book === book)
}

// The formula with every reference into another workbook written as the values `books` keep of it; the same string
// when it holds none. Null when one cannot be: a book or sheet the file keeps no values of, a 3-D span, a name that
// is not a reference or a constant, a range past MAX_EXTERNAL_CELLS, a value no formula can be written with, a call
// that reads a reference as one, or an argument that would read differently (see above).
export function externalValuesFormula(
	formula: string,
	books: ReadonlyMap<string, ExternalBookValues>,
	areas: ExternalAreas
): string | null {
	const spans = externalReferenceSpans(formula)

	if (spans.length === 0) return formula
	if (READS_REFERENCE.test(formula)) return null

	const contexts = spanCallArguments(formula, spans)
	let out = ""
	let pending = 0

	for (const [k, span] of spans.entries()) {
		const context: SpanContext = contexts[k] ?? null

		// An operand of a reference operator (A1:B2, A1 B1, (A1,B1)) names cells with its neighbour: a value in its
		// place would turn the operator into another one, or into a reference to this workbook.
		if (context === "operand") return null

		const book = books.get(span.book)
		const values = book === undefined ? null : spanValues(span, book, areas, context)

		if (values === null) return null

		out += formula.slice(pending, span.start) + values
		pending = span.end
	}

	return out + formula.slice(pending)
}

function spanValues(span: ExternalSpan, book: ExternalBookValues, areas: ExternalAreas, argument: CallArgument | null): string | null {
	if (span.name !== null) return nameValues(span.name, book, areas, argument)
	if (span.sheet === null || span.lastSheet !== null || span.area === null) return null

	const index = book.sheets.findIndex(name => sameSheet(name, span.sheet ?? ""))

	return index < 0 ? null : areaValues(book, index, span.area, areas, argument)
}

// A workbook name of the book: the cells it refers to on one of its sheets, or the constant it holds.
function nameValues(name: string, book: ExternalBookValues, areas: ExternalAreas, argument: CallArgument | null): string | null {
	const upper = name.toUpperCase()
	const named = book.names.find(entry => entry.sheet === null && entry.name.toUpperCase() === upper)

	if (named === undefined) return null

	const text = named.refersTo.trim()
	const constant = constantText(text)

	if (constant !== null) return constant

	const ref = singleReference(text)

	if (ref === null || ref.external || ref.sheet === null || ref.lastSheet !== null || ref.area === null) return null

	const index = book.sheets.findIndex(sheet => sameSheet(sheet, ref.sheet ?? ""))

	return index < 0 ? null : areaValues(book, index, ref.area, areas, argument)
}

const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
const STRING = /^"(?:[^"]|"")*"$/

function constantText(text: string): string | null {
	if (NUMBER.test(text)) return text.startsWith("-") ? `(${text})` : text
	if (STRING.test(text)) return text

	const upper = text.toUpperCase()

	if (upper === "TRUE" || upper === "FALSE" || ERRORS.has(upper)) return upper

	return null
}

function areaValues(
	book: ExternalBookValues,
	sheet: number,
	area: RefArea,
	areas: ExternalAreas,
	argument: CallArgument | null
): string | null {
	const data = book.data[sheet]

	if (data === undefined) return null
	if ((area.kind === "cols" || area.kind === "rows") && !sizeFree(argument)) return null

	const startRow = area.kind === "cols" ? 0 : area.startRow
	const startCol = area.kind === "rows" ? 0 : area.startCol
	const endRow = area.kind === "cols" ? Math.max(0, data.lastRow) : area.range || area.kind === "rows" ? area.endRow : area.startRow
	const endCol = area.kind === "rows" ? Math.max(0, data.lastCol) : area.range || area.kind === "cols" ? area.endCol : area.startCol
	const single = area.kind === "cell" && !area.range

	if (startRow === endRow && startCol === endCol) {
		const value = data.cells.get(startRow * SHEET_MAX_COLS + startCol)

		if (typeof value !== "number" && argument !== null && !readsAsValue(argument)) {
			if (!AGGREGATES.has(argument.call)) return null

			const id = areas.idOf(data, startRow, startCol, endRow, endCol, false, true)

			return id < 0 ? null : `${EXTERNAL_FUNCTION}(${String(id)})`
		}

		if (single && value !== undefined) return valueText(value, true)
	} else if (endRow < startRow || endCol < startCol || (endRow - startRow + 1) * (endCol - startCol + 1) > MAX_EXTERNAL_CELLS) return null

	const id = areas.idOf(data, startRow, startCol, endRow, endCol, single)

	return id < 0 ? null : `${EXTERNAL_FUNCTION}(${String(id)})`
}

function valueText(value: ExternalValue, alone: boolean): string | null {
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return null

		const text = String(value)

		return alone && value < 0 ? `(${text})` : text
	}

	if (typeof value === "boolean") return value ? "TRUE" : "FALSE"
	if (typeof value === "string") return `"${value.replaceAll('"', '""')}"`

	return ERRORS.has(value.error.toUpperCase()) ? value.error.toUpperCase() : null
}
