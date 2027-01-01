import {
	CellFlag,
	SHEET_ERROR_CODES,
	SHEET_MAX_CELL_TEXT,
	SHEET_MAX_COLS,
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_FORMULA_TEXT,
	SHEET_MAX_ROWS,
	type SheetId,
	type SheetLocale,
	type SheetRange,
	type SheetRefusal,
	type SheetTypedCells,
	SheetValueKind
} from "../../sheet/protocol"
import type { SheetChangeSink, SheetEditStep, SheetHandled } from "../../sheet/registry"
import { parseCellInput } from "../../sheet/input/cellInput"
import { EN_US_LOCALE, percentNumber } from "../../sheet/input/locale"
import {
	holdsBracket,
	holdsTrimReference,
	MAX_ARRAY_CELLS,
	regexPatterns,
	storedFormula,
	unstoredTrimReference,
	wellFormedFormula,
	withoutIntersections
} from "../../sheet/refs/formulaRefs"
import { Regex } from "../../sheet/formula/regex/index"
import { CALLS_PIVOT } from "../../sheet/formula/functions/pivotData"
import type { SheetStore } from "../model/store"
import { CellKind, FormulaKind, type XlsxFormulaTable, type XlsxRichRun, type XlsxSheetModel } from "../model/types"
import { decodeXstring } from "../model/strings"
import { liveRelationships } from "../refs/state"
import { dateSerial, ISO_1900, type DateBase } from "../../sheet/numfmt/date"
import { showsPercent } from "../../sheet/numfmt/format"
import type { NumFmt } from "../../sheet/numfmt/parse"
import { encodeXstring, type XlsxDocument } from "./document"
import type { RecalculatedCell } from "../../sheet/formula/index"
import { ENGINE_SLICE, StyleLimitError, appendXf, cellStep, clearFormats, reportLogged, typedXf } from "./format"
import { joinedRuns, paragraphRuns } from "./formatRuns"
import { sliceClock, type SliceClock, type Slicing } from "../../slicing"
import { ABSENT, CellLog, cellKeyOf, type CellState } from "./history"
import { typedSpills } from "./spill"
import { ArrayResults, arrayRefs, legacyArrayAt } from "./legacyArrays"
import { namedRanges } from "./nameRanges"

// Cell entries (cells.set) and clearing (cells.clear): what is typed, read as Excel reads it in that cell, written
// into the store with its formula and its implied format, then recalculated. Undo writes the cells back as they were.

// What a typed entry is, once read.
type Entry =
	| { readonly type: "empty" }
	| { readonly type: "formula"; readonly text: string }
	// `quoted`: kept as text with a quote prefix though no apostrophe was typed (a value written as text).
	| { readonly type: "text"; readonly text: string; readonly quoted?: boolean }
	| { readonly type: "number"; readonly value: number; readonly format?: string }
	| { readonly type: "boolean"; readonly value: boolean }
	| { readonly type: "error"; readonly text: string }

// The error values a cell holds as constants (ECMA-376 Part 1, the formula grammar's error-constant): typed or
// pasted, each is that error, as in Excel, not text.
const ERRORS: ReadonlyMap<string, string> = new Map(
	["#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A"].map(error => [error, error])
)

// Those errors by their codes (SHEET_ERROR_CODES), for a value written as one.
const ERROR_TEXTS: ReadonlyMap<number, string> = new Map(
	[...SHEET_ERROR_CODES].filter(([text]) => ERRORS.has(text)).map(([text, code]) => [code, text])
)

// The clock's year where the session runs, for a date typed without one (3/15, 1-Jan).
export function entryYear(document: XlsxDocument): number {
	return new Date((document.settings.clock ?? Date.now)()).getFullYear()
}

// ISO_1900's days 0 and 1 as typedSerial writes a day, which a locale's own reading takes for text.
const ISO_1900_FIRST_DAYS = /^\s*1899-12-3[01]\s*$/

// What is typed into a cell, read as Excel reads it there: into a Text ("@") cell, as text, a formula too. With the
// session's locale, as typed in it (cellInput.ts); without one, in the file's own (en-US) syntax. `year` is the
// clock's (entryYear), for a date typed without one. A date before the first one the workbook counts is text, as in
// Excel; ISO_1900's is its day 0 (1899-12-30), that of a time alone.
export function readEntry(input: string, textFormat: boolean, date1904: DateBase, locale?: SheetLocale, year?: number): Entry {
	if (textFormat && input !== "" && !input.startsWith("'")) return { type: "text", text: input }

	const canonical = date1904 === ISO_1900 && ISO_1900_FIRST_DAYS.test(input)
	const parsed = parseCellInput(input, canonical ? undefined : locale, year)

	switch (parsed.type) {
		case "empty":
			return parsed
		case "formula":
			return { type: "formula", text: parsed.formula }
	}

	const value = parsed.value

	if (typeof value === "string") {
		const error = ERRORS.get(value.toUpperCase())

		return error === undefined || input.startsWith("'") ? { type: "text", text: value } : { type: "error", text: error }
	}
	if (typeof value === "boolean") return { type: "boolean", value }
	if (typeof value === "number")
		return parsed.impliedFormat === undefined ? { type: "number", value } : { type: "number", value, format: parsed.impliedFormat }

	const day = dateSerial(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate(), date1904)

	if (day < (date1904 === false ? 1 : 0)) return { type: "text", text: input }

	const ofDay = (value.getUTCHours() * 3600 + value.getUTCMinutes() * 60 + value.getUTCSeconds()) / 86_400

	return {
		type: "number",
		value: day + ofDay,
		...(parsed.impliedFormat !== undefined && { format: parsed.impliedFormat })
	}
}

// What of an entry no cell can hold: a number past a double (1e400 reads as Infinity), text or a formula longer
// than Excel's limits. Null when it fits.
function entryTooLarge(entry: Entry): "number" | "text" | "formula" | null {
	switch (entry.type) {
		case "number":
			return Number.isFinite(entry.value) ? null : "number"
		case "text":
			return entry.text.length > SHEET_MAX_CELL_TEXT ? "text" : null
		case "formula":
			return entry.text.length > SHEET_MAX_FORMULA_TEXT ? "formula" : null
		default:
			return null
	}
}

// The array formulas and data tables of a sheet: their ranges, whose cells change only together.
function arrayRanges(model: XlsxSheetModel): SheetRange[] {
	const formulas = model.store.formulas
	const ranges: SheetRange[] = []

	for (let id = 0; id < formulas.length; id++) {
		const kind = formulas.kind(id)

		if (kind !== FormulaKind.ARRAY && kind !== FormulaKind.DATA_TABLE) continue

		const formula = formulas.formula(id)
		const ref = formula.ref

		// A dynamic array's range is what it spills over: a cell of it may be written (the array is then #SPILL!).
		if (kind === FormulaKind.ARRAY && formula.cellMetadata >= 0) continue

		// Still the formula of its range's first cell (an edit may have replaced the whole array).
		if (ref !== null && (model.store as SheetStore).formula(model.store.locate(ref.startRow, ref.startCol)) === id) ranges.push(ref)
	}

	return ranges
}

// Whether a formula is a dynamic array of one cell (=SUM(A1:A3*B1:B3)), which copies and moves as an ordinary one does.
export function singleDynamicArray(formulas: XlsxFormulaTable, id: number): boolean {
	if (formulas.kind(id) !== FormulaKind.ARRAY) return false

	const { cellMetadata, ref } = formulas.formula(id)

	return cellMetadata >= 0 && ref !== null && ref.startRow === ref.endRow && ref.startCol === ref.endCol
}

// A copy of a formula at `row`, `col` with `text`: a dynamic array of one cell stays one, any other is ordinary there.
export function addFormulaCopy(formulas: XlsxFormulaTable, id: number, text: string, row: number, col: number, flags: number): number {
	const single = singleDynamicArray(formulas, id)

	return formulas.add({
		kind: single ? FormulaKind.ARRAY : FormulaKind.NORMAL,
		text,
		sharedIndex: -1,
		ref: single ? { startRow: row, startCol: col, endRow: row, endCol: col } : null,
		flags,
		cellMetadata: single ? formulas.formula(id).cellMetadata : -1
	})
}

function inRange(range: SheetRange, row: number, col: number): boolean {
	return row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol
}

// The array formulas and data tables of more than one cell: a single-cell range is always written whole.
function splittableRanges(model: XlsxSheetModel): SheetRange[] {
	return arrayRanges(model).filter(range => range.endRow > range.startRow || range.endCol > range.startCol)
}

// Whether `inside` of a range's cells, written, take part of it without the rest.
function splitBy(range: SheetRange, inside: number): boolean {
	return inside > 0 && inside < (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1)
}

// Up to this many range-by-cell checks, scanning every cell per range is cheaper than indexing the ranges first.
const SCAN_LIMIT = 1 << 16

// The distinct values among the written cells' rows or columns (those `skip` leaves out excepted), ascending.
function distinctSorted(values: ArrayLike<number>, skip?: Uint8Array): Float64Array {
	const seen = new Set<number>()

	for (let i = 0; i < values.length; i++) if (skip?.[i] !== 1) seen.add(values[i] ?? 0)

	return Float64Array.from(seen).sort()
}

// The first position of ascending `values` at or past `value`.
function lowerBound(values: Float64Array, value: number): number {
	let low = 0
	let high = values.length

	while (low < high) {
		const mid = (low + high) >>> 1

		if ((values[mid] ?? 0) < value) low = mid + 1
		else high = mid
	}

	return low
}

// The last range of `bucket` (ascending by `start`) starting at or before `at`, or -1.
function lastStarting(bucket: readonly number[], ranges: readonly SheetRange[], at: number, start: "startRow" | "startCol"): number {
	let low = 0
	let high = bucket.length

	while (low < high) {
		const mid = (low + high) >>> 1

		if ((ranges[bucket[mid] ?? 0]?.[start] ?? 0) <= at) low = mid + 1
		else high = mid
	}

	return low === 0 ? -1 : (bucket[low - 1] ?? -1)
}

// Per written cell, the index in `ranges` of the range holding it, or -1 (also for the cells `skip` leaves out).
// The ranges must not overlap (arrayRangesOverlap), so a cell is in at most one. Each range is filed under the written columns it spans
// when it is no wider than tall, else under the written rows it spans; a bucket's ranges share that line, so they
// are ascending and separate along the other axis and the one holding a cell is found by binary search. The cost is
// one pass over the cells plus the filed (range, written line) pairs, never a pass over the cells per range.
export function arrayRangeOwners(
	ranges: readonly SheetRange[],
	rows: ArrayLike<number>,
	cols: ArrayLike<number>,
	skip?: Uint8Array
): Int32Array {
	const count = rows.length
	const owners = new Int32Array(count).fill(-1)

	if (ranges.length === 0 || count === 0) return owners

	const writtenRows = distinctSorted(rows, skip)
	const writtenCols = distinctSorted(cols, skip)
	const byCol = new Map<number, number[]>()
	const byRow = new Map<number, number[]>()
	const file = (buckets: Map<number, number[]>, line: number, id: number): void => {
		const bucket = buckets.get(line)

		if (bucket === undefined) buckets.set(line, [id])
		else bucket.push(id)
	}
	const ids = Array.from(ranges, (_, id) => id)

	// Down a column the ranges are filed in row order, along a row in column order, so every bucket is ascending.
	for (const id of ids.sort((a, b) => (ranges[a]?.startRow ?? 0) - (ranges[b]?.startRow ?? 0))) {
		const range = ranges[id]

		if (range === undefined || range.endCol - range.startCol > range.endRow - range.startRow) continue

		for (let k = lowerBound(writtenCols, range.startCol); k < writtenCols.length && (writtenCols[k] ?? 0) <= range.endCol; k++)
			file(byCol, writtenCols[k] ?? 0, id)
	}

	for (const id of ids.sort((a, b) => (ranges[a]?.startCol ?? 0) - (ranges[b]?.startCol ?? 0))) {
		const range = ranges[id]

		if (range === undefined || range.endCol - range.startCol <= range.endRow - range.startRow) continue

		for (let k = lowerBound(writtenRows, range.startRow); k < writtenRows.length && (writtenRows[k] ?? 0) <= range.endRow; k++)
			file(byRow, writtenRows[k] ?? 0, id)
	}

	for (let i = 0; i < count; i++) {
		if (skip?.[i] === 1) continue

		const row = rows[i] ?? 0
		const col = cols[i] ?? 0
		const down = byCol.get(col)
		const tall = down === undefined ? -1 : lastStarting(down, ranges, row, "startRow")

		if (tall >= 0 && (ranges[tall]?.endRow ?? -1) >= row) {
			owners[i] = tall

			continue
		}

		const along = byRow.get(row)
		const wide = along === undefined ? -1 : lastStarting(along, ranges, col, "startCol")

		if (wide >= 0 && (ranges[wide]?.endCol ?? -1) >= col) owners[i] = wide
	}

	return owners
}

// Which of `ranges` the written cells split, from the range holding each cell.
function splitRanges(ranges: readonly SheetRange[], owners: Int32Array): Uint8Array {
	const inside = new Float64Array(ranges.length)
	const split = new Uint8Array(ranges.length)

	for (let i = 0; i < owners.length; i++) {
		const owner = owners[i] ?? -1

		if (owner >= 0) inside[owner] = (inside[owner] ?? 0) + 1
	}

	for (let id = 0; id < ranges.length; id++) {
		const range = ranges[id]

		if (range !== undefined && splitBy(range, inside[id] ?? 0)) split[id] = 1
	}

	return split
}

// The cells inside `range`, by a scan of every cell (those `skip` leaves out excepted).
function scanInside(range: SheetRange, rows: ArrayLike<number>, cols: ArrayLike<number>, skip?: Uint8Array): number {
	let inside = 0

	for (let i = 0; i < rows.length; i++) {
		if (skip?.[i] !== 1 && inRange(range, rows[i] ?? 0, cols[i] ?? 0)) inside++
	}

	return inside
}

// How many ranges cover each column, kept while a sweep moves down the rows: a range adds to its columns from its first
// row and is taken off past its last. `own` is what was added to a node's whole span, `top` the most of its span.
// Only the columns up to the ranges' last one are kept: no range covers a column past it.
class ColumnCover {
	private readonly size: number
	private readonly own: Int32Array
	private readonly top: Int32Array

	constructor(ranges: readonly SheetRange[]) {
		let last = 0

		for (const range of ranges) if (range.endCol > last) last = range.endCol

		const columns = Math.min(last + 1, SHEET_MAX_COLS)
		let size = 1

		while (size < columns) size *= 2

		this.size = size
		this.own = new Int32Array(size * 2)
		this.top = new Int32Array(size * 2)
	}

	add(range: SheetRange, delta: number): void {
		this.change(Math.max(range.startCol, 0), Math.min(range.endCol, this.size - 1), delta, 1, 0, this.size - 1)
	}

	// The most ranges covering one column of first..last.
	most(first: number, last: number): number {
		return this.query(Math.max(first, 0), Math.min(last, this.size - 1), 1, 0, this.size - 1)
	}

	private change(first: number, last: number, delta: number, node: number, low: number, high: number): void {
		if (last < low || first > high) return

		if (first <= low && high <= last) {
			this.own[node] = (this.own[node] ?? 0) + delta
			this.top[node] = (this.top[node] ?? 0) + delta

			return
		}

		const mid = (low + high) >>> 1

		this.change(first, last, delta, node * 2, low, mid)
		this.change(first, last, delta, node * 2 + 1, mid + 1, high)
		this.top[node] = (this.own[node] ?? 0) + Math.max(this.top[node * 2] ?? 0, this.top[node * 2 + 1] ?? 0)
	}

	private query(first: number, last: number, node: number, low: number, high: number): number {
		if (last < low || first > high) return 0
		if (first <= low && high <= last) return this.top[node] ?? 0

		const mid = (low + high) >>> 1

		return (
			(this.own[node] ?? 0) +
			Math.max(this.query(first, last, node * 2, low, mid), this.query(first, last, node * 2 + 1, mid + 1, high))
		)
	}
}

// The ids of `ranges`, ascending by first row and by last row, for a sweep down the rows.
function sweepOrders(ranges: readonly SheetRange[]): { readonly starts: Uint32Array; readonly ends: Uint32Array } {
	const ids = Uint32Array.from(ranges, (_, id) => id)

	return {
		starts: ids.slice().sort((a, b) => (ranges[a]?.startRow ?? 0) - (ranges[b]?.startRow ?? 0)),
		ends: ids.sort((a, b) => (ranges[a]?.endRow ?? 0) - (ranges[b]?.endRow ?? 0))
	}
}

// Whether any two of `ranges` share a cell. Excel never writes overlapping array ranges, but a file may hold them, and
// a cell in two ranges has no single owner (arrayRangeOwners). One sweep down the rows: a range overlaps an earlier
// one exactly when, at its first row, some of its columns are still covered.
export function arrayRangesOverlap(ranges: readonly SheetRange[]): boolean {
	if (ranges.length < 2) return false

	const { starts, ends } = sweepOrders(ranges)
	const cover = new ColumnCover(ranges)
	let ended = 0

	for (const id of starts) {
		const range = ranges[id]

		if (range === undefined) continue

		// A range ending above this one started above it too, so it was added already.
		for (; ended < ends.length && (ranges[ends[ended] ?? 0]?.endRow ?? 0) < range.startRow; ended++) {
			const done = ranges[ends[ended] ?? 0]

			if (done !== undefined) cover.add(done, -1)
		}

		if (cover.most(range.startCol, range.endCol) > 0) return true

		cover.add(range, 1)
	}

	return false
}

// The last overlap verdict per sheet with the corners of the ranges it was taken for (copied: a formula's range may be
// changed in place). The ranges change only with the sheet's array formulas, so repeated writes compare them (one
// pass) instead of sweeping them again.
const overlapVerdicts = new WeakMap<XlsxSheetModel, { readonly corners: Float64Array; readonly overlap: boolean }>()

function sameCorners(corners: Float64Array, ranges: readonly SheetRange[]): boolean {
	if (corners.length !== ranges.length * 4) return false

	for (let i = 0; i < ranges.length; i++) {
		const range = ranges[i]

		if (
			range === undefined ||
			corners[i * 4] !== range.startRow ||
			corners[i * 4 + 1] !== range.startCol ||
			corners[i * 4 + 2] !== range.endRow ||
			corners[i * 4 + 3] !== range.endCol
		)
			return false
	}

	return true
}

function sheetRangesOverlap(model: XlsxSheetModel, ranges: readonly SheetRange[]): boolean {
	const known = overlapVerdicts.get(model)

	if (known !== undefined && sameCorners(known.corners, ranges)) return known.overlap

	const overlap = arrayRangesOverlap(ranges)
	const corners = new Float64Array(ranges.length * 4)

	ranges.forEach((range, i) => {
		corners[i * 4] = range.startRow
		corners[i * 4 + 1] = range.startCol
		corners[i * 4 + 2] = range.endRow
		corners[i * 4 + 3] = range.endCol
	})
	overlapVerdicts.set(model, { corners, overlap })

	return overlap
}

// Whether any written cell lies inside any of `ranges`, stopping at the first.
function touchesAny(ranges: readonly SheetRange[], rows: ArrayLike<number>, cols: ArrayLike<number>): boolean {
	for (const range of ranges) {
		for (let i = 0; i < rows.length; i++) if (inRange(range, rows[i] ?? 0, cols[i] ?? 0)) return true
	}

	return false
}

// Per written cell, 1 when it lies inside any of `ranges` (which may overlap), by one sweep down the rows.
export function insideArrayRanges(ranges: readonly SheetRange[], rows: ArrayLike<number>, cols: ArrayLike<number>): Uint8Array {
	const inside = new Uint8Array(rows.length)

	if (ranges.length === 0 || rows.length === 0) return inside

	const { starts, ends } = sweepOrders(ranges)
	const order = Uint32Array.from({ length: rows.length }, (_, i) => i).sort((a, b) => (rows[a] ?? 0) - (rows[b] ?? 0))
	const cover = new ColumnCover(ranges)
	let started = 0
	let ended = 0

	for (const i of order) {
		const row = rows[i] ?? 0
		const col = cols[i] ?? 0

		for (; started < starts.length && (ranges[starts[started] ?? 0]?.startRow ?? 0) <= row; started++) {
			const range = ranges[starts[started] ?? 0]

			if (range !== undefined) cover.add(range, 1)
		}

		// Every range ending above this row started above it, so it was added before it is taken off.
		for (; ended < ends.length && (ranges[ends[ended] ?? 0]?.endRow ?? 0) < row; ended++) {
			const range = ranges[ends[ended] ?? 0]

			if (range !== undefined) cover.add(range, -1)
		}

		if (col < SHEET_MAX_COLS && cover.most(col, col) > 0) inside[i] = 1
	}

	return inside
}

// Whether the cells take part of an array formula's range without the rest of it. Where a file's array ranges
// overlap, no range has a clear set of cells, so a write into any of them is taken as splitting one. Those inside
// `cleared` are gone before the cells are written.
export function splitsArray(
	model: XlsxSheetModel,
	rows: ArrayLike<number>,
	cols: ArrayLike<number>,
	cleared: SheetRange | null = null
): boolean {
	const ranges =
		cleared === null
			? splittableRanges(model)
			: splittableRanges(model).filter(
					range => !inRange(cleared, range.startRow, range.startCol) || !inRange(cleared, range.endRow, range.endCol)
				)

	if (ranges.length === 0 || rows.length === 0) return false

	// Few enough checks to scan: a write touching no range splits none, whether or not the ranges overlap.
	if (ranges.length * rows.length <= SCAN_LIMIT) {
		if (!touchesAny(ranges, rows, cols)) return false
		if (sheetRangesOverlap(model, ranges)) return true

		return ranges.some(range => splitBy(range, scanInside(range, rows, cols)))
	}

	if (sheetRangesOverlap(model, ranges)) return insideArrayRanges(ranges, rows, cols).includes(1)

	return splitRanges(ranges, arrayRangeOwners(ranges, rows, cols)).includes(1)
}

// The header rows of the sheet's tables: a header cell names its table column (§18.5.1.2), so editing its text
// would rename the column, which the table part keeps on its own.
export async function tableHeaders(document: XlsxDocument, model: XlsxSheetModel): Promise<SheetRange[]> {
	const headers: SheetRange[] = []

	for (const table of await document.sheetTables(model.id))
		if (table.headerRows > 0) headers.push({ ...table.range, endRow: table.range.startRow + table.headerRows - 1 })

	return headers
}

// Whether writing these cells changes a table header's text (tableHeaders): `text` gives the i-th cell's new text (null
// for a value that is no text), asked only of a header cell. A sheet without tables is not read. With `changed`, every
// such cell is passed to it, not only the first.
export async function changesTableHeader(
	document: XlsxDocument,
	sheet: SheetId,
	model: XlsxSheetModel,
	rows: ArrayLike<number>,
	cols: ArrayLike<number>,
	text: (i: number) => string | null,
	changed?: (i: number) => void
): Promise<boolean> {
	if (
		!liveRelationships(document.workbook, model.part, model.relationships.all).some(relationship =>
			relationship.type.endsWith("/table")
		)
	)
		return false

	const headers = await tableHeaders(document, model)
	let any = false

	for (let i = 0; i < rows.length; i++) {
		const row = rows[i] ?? 0
		const col = cols[i] ?? 0

		if (headers.some(range => inRange(range, row, col)) && document.cellView(sheet, row, col).text !== text(i)) {
			if (changed === undefined) return true

			changed(i)
			any = true
		}
	}

	return any
}

// A shared formula's children (§18.3.1.40) are written as the master's text moved to them: before its master is
// overwritten or moved, each becomes a formula of its own with that text (logged, so undo gives the group back).
export function unshare(document: XlsxDocument, sheet: SheetId, masterRow: number, masterCol: number, log: CellLog): void {
	const model = document.model(sheet)

	if (model === null) return

	const store = model.store as SheetStore
	const formulas = store.formulas
	const master = store.formula(store.locate(masterRow, masterCol))

	if (master < 0 || formulas.kind(master) !== FormulaKind.SHARED_MASTER) return

	const shared = formulas.sharedIndex(master)
	const ref = formulas.formula(master).ref ?? { startRow: masterRow, startCol: masterCol, endRow: masterRow, endCol: masterCol }
	const cells: { row: number; col: number; text: string }[] = []

	store.forEachCell(ref, (row, col, slot) => {
		const id = store.formula(slot)

		if (id >= 0 && (id === master || (formulas.kind(id) === FormulaKind.SHARED_CHILD && formulas.sharedIndex(id) === shared)))
			cells.push({ row, col, text: document.formulaText(model, id, row, col) })
	})

	for (const cell of cells) {
		const state = document.state(sheet, cell.row, cell.col)
		const formula = formulas.add({ kind: FormulaKind.NORMAL, text: cell.text, sharedIndex: -1, ref: null, flags: 0, cellMetadata: -1 })

		log.touch(sheet, cell.row, cell.col, () => state, false)
		document.write(sheet, cell.row, cell.col, { ...state, formula })
	}
}

export function sharedString(document: XlsxDocument, text: string): number {
	const strings = document.workbook.sharedStrings
	const encoded = encodeXstring(text)
	const found = strings.find(encoded)

	if (found >= 0) return found

	const index = strings.append(encoded)

	document.workbook.changes.sharedStringsAppended()

	return index
}

// A rich text's runs with [from, to) of its text (decoded) replaced: the run the change starts in takes `replacement`
// (at the text's end, the last run), runs left empty go. Null when the runs do not cover the text.
function splicedRuns(runs: readonly XlsxRichRun[], length: number, from: number, to: number, replacement: string): XlsxRichRun[] | null {
	const spliced: XlsxRichRun[] = []
	let start = 0

	for (let i = 0; i < runs.length; i++) {
		const run = runs[i] as XlsxRichRun
		const text = decodeXstring(run.text)
		const end = start + text.length
		const takes = (from >= start && from < end) || (from === length && i === runs.length - 1)
		const kept =
			text.slice(0, Math.max(0, Math.min(end, from) - start)) +
			(takes ? replacement : "") +
			text.slice(Math.min(text.length, Math.max(0, to - start)))

		if (kept !== "") spliced.push({ text: encodeXstring(kept), font: run.font })

		start = end
	}

	return start === length ? spliced : null
}

// A blank cell of the default format.
const PLAIN = { present: true, kind: CellKind.EMPTY, value: 0, style: 0, formula: -1, shown: undefined } as const

type CellEmptier = (row: number, col: number, before: CellState) => CellState

// What a cell becomes once emptied (its contents gone, its format kept): nothing for the default format, but a cell of
// a copy of it where the row or column is formatted, whose format a missing cell shows. The values an array fills its
// range with stand in no cell of their own there: gone, they leave none. Throws StyleLimitError.
export function cellEmptier(document: XlsxDocument, model: XlsxSheetModel): CellEmptier {
	let copy = -1
	let filled: readonly SheetRange[] | null = null

	return (row, col, before) => {
		if (!before.present) return ABSENT

		let style = before.style

		if (style === 0) {
			const base = document.workbook.styles.cellXfs[0]

			if (base === undefined || document.startingStyle(model, row, col) === 0) return ABSENT
			if (before.formula < 0 && (filled ??= arrayRefs(model)).some(range => inRange(range, row, col))) return ABSENT
			if (copy < 0) copy = appendXf(document, { ...base }, true)

			style = copy
		}

		return { present: true, kind: CellKind.EMPTY, value: 0, style, formula: -1, shown: undefined }
	}
}

// Puts `replacement` in place of [from, to) of a text constant's text (as typed: a quote prefix counts) as one step:
// the cell stays text whatever the new text would read as typed, with its format and, for rich text, its runs, as
// Excel's spelling Change edits the string. Null when the cell holds no text constant there or nothing changes.
export async function spliceText(
	document: XlsxDocument,
	sheet: SheetId,
	row: number,
	col: number,
	from: number,
	to: number,
	replacement: string,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const model = await document.ready(sheet)
	const existing = document.state(sheet, row, col)

	if (
		!existing.present ||
		existing.formula >= 0 ||
		(existing.kind !== CellKind.SHARED_STRING && existing.kind !== CellKind.INLINE_STRING)
	)
		return null

	const view = document.cellView(sheet, row, col)

	// What an array formula or a data table gives is no constant.
	if ((view.flags & CellFlag.FORMULA_HIDDEN) !== 0 || new ArrayResults(model).holds(row, col, -1)) return null

	const text = document.stringOf(model, existing.kind, existing.value)
	const typed = view.input ?? text
	const shift = typed.length - text.length

	if (shift < 0 || !typed.endsWith(text) || from < shift || to < from || to > typed.length) return null

	const next = text.slice(0, from - shift) + replacement + text.slice(to - shift)

	if (next === text) return null
	if (document.locked(sheet, row, col)) return { refused: { reason: "protectedSheet" } }
	if (next.length > SHEET_MAX_CELL_TEXT) return { refused: { reason: "tooLarge", detail: "text" } }
	if (await changesTableHeader(document, sheet, model, [row], [col], () => next)) return { refused: { reason: "tableHeader" } }

	const clock = slicing === undefined ? undefined : sliceClock(slicing)

	// Built from the cells as they stand before this edit, so the edit is what it recalculates.
	if (document.engine === null && document.allReady && document.hasFormulas) {
		await document.loadTables()
		await document.buildEngineSliced(changes, clock ?? document.hostClock())
	}

	let state: CellState

	if (next === "") {
		try {
			state = cellEmptier(document, model)(row, col, existing)
		} catch (error) {
			if (error instanceof StyleLimitError) return { refused: { reason: "styleLimit" } }

			throw error
		}
	} else {
		const strings = document.workbook.sharedStrings
		const spliced =
			existing.kind === CellKind.SHARED_STRING
				? splicedRuns(strings.runs(existing.value) ?? [], text.length, from - shift, to - shift, replacement)
				: null
		let value: number

		if (spliced !== null && spliced.length > 0) {
			// As the file saved reads back: runs left beside one in their font join it, and in an OpenDocument cell a line
			// end goes to the run before it.
			const runs = document.workbook.format === "ods" ? paragraphRuns(spliced) : joinedRuns(spliced)

			value = strings.append(encodeXstring(next), runs)
			document.workbook.changes.sharedStringsAppended()
		} else value = sharedString(document, next)

		state = { present: true, kind: CellKind.SHARED_STRING, value, style: existing.style, formula: -1, shown: undefined }
	}

	return writeLogged(document, sheet, [row], [col], [state], new CellLog(), changes, slicing)
}

// The cell an entry becomes. `array`: the range a formula is entered over as one legacy array formula. `older`: the
// formula was written before dynamic arrays and stays an ordinary one.
function entryState(
	document: XlsxDocument,
	model: XlsxSheetModel,
	row: number,
	col: number,
	input: string,
	entry: Entry,
	existing: CellState,
	emptied: CellEmptier,
	array: SheetRange | undefined,
	older: boolean
): CellState {
	if (entry.type === "empty") return emptied(row, col, existing)

	const start = existing.present ? existing.style : document.startingStyle(model, row, col)
	const quoted = (input.startsWith("'") && entry.type !== "formula") || (entry.type === "text" && entry.quoted === true)
	const style = typedXf(document, start, quoted, entry.type === "number" ? entry.format : undefined)

	switch (entry.type) {
		case "formula": {
			// The cell's own formula typed again as shown (F2, Enter) stays as it is: one written before dynamic arrays
			// is not made one.
			if (array === undefined && existing.present && existing.formula >= 0) {
				const kind = model.store.formulas.kind(existing.formula)

				if (
					kind !== FormulaKind.ARRAY &&
					kind !== FormulaKind.DATA_TABLE &&
					entry.text === document.shownFormulaText(model, existing.formula, row, col)
				)
					return { present: true, kind: CellKind.EMPTY, value: 0, style, formula: existing.formula, shown: undefined }
			}

			const ordinary = array === undefined && !older ? ordinaryFormula(document, model, entry.text, row, col) : -1

			if (ordinary >= 0) return { present: true, kind: CellKind.EMPTY, value: 0, style, formula: ordinary, shown: undefined }

			const stored = storedFormula(entry.text)
			const cm =
				array === undefined && !older && mayGiveArray(document, model, stored, row, col) ? document.newDynamicArrayCm() : null
			const formula = model.store.formulas.add({
				kind: array === undefined && cm === null ? FormulaKind.NORMAL : FormulaKind.ARRAY,
				text: encodeXstring(stored),
				sharedIndex: -1,
				ref: array ?? (cm === null ? null : { startRow: row, startCol: col, endRow: row, endCol: col }),
				flags: 0,
				cellMetadata: cm ?? -1
			})

			return { present: true, kind: CellKind.EMPTY, value: 0, style, formula, shown: undefined }
		}
		case "text":
			return {
				present: true,
				kind: CellKind.SHARED_STRING,
				value: sharedString(document, entry.text),
				style,
				formula: -1,
				shown: undefined
			}
		case "number":
			// Under precision as displayed it is stored as its format shows it.
			return {
				present: true,
				kind: CellKind.NUMBER,
				value: document.displayedValue(style, entry.value),
				style,
				formula: -1,
				shown: undefined
			}
		case "boolean":
			return { present: true, kind: CellKind.BOOLEAN, value: entry.value ? 1 : 0, style, formula: -1, shown: undefined }
		case "error":
			return {
				present: true,
				kind: CellKind.ERROR,
				value: model.store.strings.intern(entry.text),
				style,
				formula: -1,
				shown: undefined
			}
	}
}

// The ordinary formula an OpenDocument spreadsheet shows as `typed`, with an @ (shownFormulaText), added to the sheet's
// formulas; -1 for none. OpenFormula has no such operator: its ordinary formulas read one value from a range without it.
function ordinaryFormula(document: XlsxDocument, model: XlsxSheetModel, typed: string, row: number, col: number): number {
	if (document.workbook.format !== "ods" || !typed.includes("@")) return -1

	const plain = withoutIntersections(typed)

	if (plain === typed) return -1

	const id = model.store.formulas.add({
		kind: FormulaKind.NORMAL,
		text: encodeXstring(storedFormula(plain)),
		sharedIndex: -1,
		ref: null,
		flags: 0,
		cellMetadata: -1
	})

	return document.shownFormulaText(model, id, row, col) === typed ? id : -1
}

// The calls of OFFSET and INDIRECT, which make the range they read as they calculate, and of ROW and COLUMN numbering a
// LET or LAMBDA name, which may stand for a defined name's range.
const READS_RANGE = /\b(?:OFFSET|INDIRECT)\s*\(|\b(?:ROW|COLUMN)\s*\([\s(]*_xlpm\./i

// Whether a formula written at `row`, `col` may give an array: a dynamic array then, as Excel stores it, spilling from
// its cell. A defined name of a range counts as the range.
function mayGiveArray(document: XlsxDocument, model: XlsxSheetModel, formula: string, row: number, col: number): boolean {
	const { workbook } = document
	const named =
		workbook.definedNames.length === 0 ? null : namedRanges(workbook).resolved(formula, workbook.sheet(model.id)?.name ?? "", row, col)

	if (typedSpills(named?.text ?? formula)) return true

	const ranges = formula.includes(":") || holdsBracket(formula)

	// The engine calculates the formula to tell, over a named range as slowly as the cell will.
	if (!ranges && !READS_RANGE.test(formula) && (named === null || (named.cells && readsWhole(formula)))) return false

	return document.givesArray(model.id, formula, row, col, ranges || named !== null)
}

const WHOLE_READERS: ReadonlySet<string> = new Set(["AVERAGE", "COUNT", "COUNTA", "MAX", "MEDIAN", "MIN", "PRODUCT", "SUM"])

// Whether a formula's every parenthesis calls a function reading its ranges whole, for one value.
function readsWhole(formula: string): boolean {
	return !formula.includes("{") && [...formula.matchAll(/([\w.]*)\(/g)].every(match => WHOLE_READERS.has(match[1]?.toUpperCase() ?? ""))
}

export interface CellInputs {
	readonly rows: ArrayLike<number>
	readonly cols: ArrayLike<number>
	readonly inputs: readonly string[]
	// A format each cell takes as it is (a paste of this workbook's own cells), -1 for the one typing implies.
	readonly styles?: ArrayLike<number>
	// The source cell each carries (XlsxSheetStore.carry, a paste of this workbook's own cells), -1 for none.
	readonly origins?: ArrayLike<number>
	// 1 where the input is in the file's own (en-US) syntax rather than typed in the session's locale: a value or
	// formula a paste carries exactly (this workbook's own copy, clipboard HTML's typed values).
	readonly canonical?: ArrayLike<number>
	// Typed by hand (cells.set, Ctrl+Enter): a number into a percent cell reads as percent, as Excel types it; a paste
	// or a replace keeps its value.
	readonly typed?: boolean
	// The number each cell takes as it is, whatever its input reads as (a paste of this workbook's own cells, whose
	// entries show a date to the second); NaN for none.
	readonly numbers?: ArrayLike<number>
	// 1 where the input is a formula, number, boolean or error in a Text-format cell too, whose typed entries are text:
	// a cell pasted with its format.
	readonly literal?: ArrayLike<number>
	// The legacy array formulas (Ctrl+Shift+Enter) among the cells, by the index of their first cell: the range each
	// fills, whose other cells are written empty.
	readonly arrays?: ReadonlyMap<number, SheetRange>
	// 1 where the input is a formula written before dynamic arrays, without the @ it is shown with: an ordinary one.
	readonly ordinary?: ArrayLike<number>
	// The cells of this sheet `prepare` clears.
	readonly cleared?: SheetRange
	// The sheet's merges once `prepare` ran, where it moves them (XlsxSheetModel.merges).
	readonly merges?: ArrayLike<number>
}

// Why a typed formula cannot be written, or null when it can.
function formulaRefusal(document: XlsxDocument, text: string): SheetRefusal | null {
	if (!wellFormedFormula(text)) return { reason: "formula" }
	// A pattern written in the formula that the app's regular expressions do not run (a backreference, a pattern
	// past what they hold): refused, rather than kept without a result.
	if (regexPatterns(text).some(pattern => !Regex.runs(pattern))) return { reason: "formula", detail: "regex" }
	// OpenFormula has no trim reference, nor a call an .ods reads back as Excel's stored form of one; SpreadsheetML
	// holds one only as the call storedFormula makes of it.
	if (document.workbook.format === "ods" ? holdsTrimReference(text) : unstoredTrimReference(text))
		return { reason: "formula", detail: "trimReference" }

	return null
}

// How a write reads its cells: the i-th cell's entry in a cell of `format`, or why it cannot be written; the text a
// table header would take from it (null: no text); and its input, whose leading apostrophe keeps a constant text.
interface EntryReader {
	readonly count: number
	readonly rows: ArrayLike<number>
	readonly cols: ArrayLike<number>
	entry(i: number, format: NumFmt): Entry | SheetRefusal
	headerText(i: number): string | null
	input(i: number): string
	readonly styles?: ArrayLike<number>
	readonly origins?: ArrayLike<number>
	readonly arrays?: ReadonlyMap<number, SheetRange>
	readonly ordinary?: ArrayLike<number>
	readonly cleared?: SheetRange
	readonly merges?: ArrayLike<number>
}

// Writes typed entries (cells.set, a paste). `prepare` runs once the edit is known to go ahead, before the cells
// are written (a cut paste clears its source there), logging into the same step.
export async function setCells(
	document: XlsxDocument,
	sheet: SheetId,
	cells: CellInputs,
	changes: SheetChangeSink,
	prepare?: (log: CellLog) => void,
	slicing?: Slicing
): Promise<SheetHandled> {
	const year = entryYear(document)
	const input = (i: number): string => cells.inputs[i] ?? ""

	return writeEntries(
		document,
		sheet,
		{
			count: cells.inputs.length,
			rows: cells.rows,
			cols: cells.cols,
			entry: (i, format) => {
				const number = cells.numbers?.[i] ?? Number.NaN

				if (!Number.isNaN(number)) return { type: "number", value: number + 0 }

				const read = readEntry(
					input(i),
					format.isText && cells.literal?.[i] !== 1,
					document.dateBase,
					cells.canonical?.[i] === 1 ? undefined : document.settings.locale,
					year
				)

				// Automatic percent entry ("Format numbers as percentages"): a plain number of 1 or more typed into a cell its
				// format shows as a percentage is that many percent; one below 1 is kept, the format showing it times 100.
				return cells.typed === true &&
					read.type === "number" &&
					read.format === undefined &&
					Math.abs(read.value) >= 1 &&
					showsPercent(format, read.value)
					? { type: "number", value: percentNumber(read.value) }
					: read
			},
			headerText: input,
			input,
			...(cells.styles !== undefined && { styles: cells.styles }),
			...(cells.origins !== undefined && { origins: cells.origins }),
			...(cells.arrays !== undefined && { arrays: cells.arrays }),
			...(cells.ordinary !== undefined && { ordinary: cells.ordinary }),
			...(cells.cleared !== undefined && { cleared: cells.cleared }),
			...(cells.merges !== undefined && { merges: cells.merges })
		},
		changes,
		prepare,
		slicing
	)
}

// Formats a date written as a value takes in a General cell, as Excel gives them: a day, a time of day, or both.
const VALUE_DATE_FORMAT = "m/d/yyyy"
const VALUE_TIME_FORMAT = "h:mm:ss AM/PM"
const VALUE_DATE_TIME_FORMAT = "m/d/yyyy h:mm"

const VALUES_REFUSAL: SheetRefusal = { reason: "unsupported", detail: "values" }

// Writes values as they are (cells.values): not in the session's locale, no automatic percent; an ENTRY read as typed
// in en-US (month-first dates, a formula in the file's own syntax). Text that would read as something else as an entry keeps a quote prefix, so it stays text when edited.
export async function setTypedCells(
	document: XlsxDocument,
	sheet: SheetId,
	cells: SheetTypedCells,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const reader = typedReader(document, cells)

	return "reason" in reader ? { refused: reader } : writeEntries(document, sheet, reader, changes, undefined, slicing)
}

// How a typed write (cells.values) reads its cells, or why its columns cannot be read.
function typedReader(document: XlsxDocument, cells: SheetTypedCells): EntryReader | SheetRefusal {
	const { rows, cols, kinds, numbers, strings } = cells
	const count = kinds.length

	if (count > SHEET_MAX_EDIT_CELLS) return { reason: "tooLarge" }
	if (rows.length !== count || cols.length !== count || numbers.length !== count) return VALUES_REFUSAL

	const year = entryYear(document)
	// The i-th cell's text, for STRING and ENTRY; undefined when its index names none.
	const text = (i: number): string | undefined => {
		const index = numbers[i] ?? -1

		return Number.isInteger(index) && index >= 0 && index < strings.length ? strings[index] : undefined
	}

	return {
		count,
		rows,
		cols,
		entry: (i, format) => {
			const value = numbers[i] ?? 0

			switch (kinds[i]) {
				case SheetValueKind.EMPTY:
					return { type: "empty" }
				case SheetValueKind.NUMBER:
					// -0 is 0 in a cell.
					return { type: "number", value: value + 0 }
				case SheetValueKind.BOOLEAN:
					return { type: "boolean", value: value !== 0 }
				case SheetValueKind.DATE: {
					const format = Number.isInteger(value)
						? VALUE_DATE_FORMAT
						: value >= 0 && value < 1
							? VALUE_TIME_FORMAT
							: VALUE_DATE_TIME_FORMAT

					return { type: "number", value: value + 0, format }
				}
				case SheetValueKind.ERROR: {
					const error = ERROR_TEXTS.get(value)

					return error === undefined ? VALUES_REFUSAL : { type: "error", text: error }
				}
				case SheetValueKind.STRING: {
					const written = text(i)

					if (written === undefined) return VALUES_REFUSAL
					if (written === "") return { type: "empty" }

					// Edited, it is read in the session's locale; as an entry, in en-US. A leading apostrophe is
					// dropped from any edit input, a Text-format one included.
					const quoted =
						written.startsWith("'") ||
						(!format.isText &&
							(readEntry(written, false, document.dateBase, document.settings.locale, year).type !== "text" ||
								readEntry(written, false, document.dateBase, EN_US_LOCALE, year).type !== "text"))

					return { type: "text", text: written, quoted }
				}
				case SheetValueKind.ENTRY: {
					const written = text(i)

					return written === undefined ? VALUES_REFUSAL : readEntry(written, format.isText, document.dateBase, EN_US_LOCALE, year)
				}
				default:
					return VALUES_REFUSAL
			}
		},
		headerText: i => {
			const value = numbers[i] ?? 0

			switch (kinds[i]) {
				case SheetValueKind.EMPTY:
					return ""
				case SheetValueKind.NUMBER:
					return String(value + 0)
				case SheetValueKind.BOOLEAN:
					return value !== 0 ? "TRUE" : "FALSE"
				case SheetValueKind.ERROR:
					return ERROR_TEXTS.get(value) ?? null
				case SheetValueKind.STRING:
				case SheetValueKind.ENTRY:
					return text(i) ?? null
				default:
					return null
			}
		},
		input: i => (kinds[i] === SheetValueKind.ENTRY ? (text(i) ?? "") : "")
	}
}

// The i-th cell's entry, read by the format the cell takes (a supplied one, as a paste of own cells has, replaces the
// one it lands on), or why no cell takes it.
function checkedEntry(document: XlsxDocument, model: XlsxSheetModel, cells: EntryReader, i: number): Entry | SheetRefusal {
	const store = model.store as SheetStore
	const row = cells.rows[i] ?? 0
	const col = cells.cols[i] ?? 0
	const slot = store.locate(row, col)
	const style = cells.styles?.[i] ?? -1
	const xf = style >= 0 ? style : slot < 0 ? document.startingStyle(model, row, col) : store.style(slot)
	const entry = cells.entry(i, document.numFmt(xf))

	if ("reason" in entry) return entry

	const refusal = entry.type === "formula" ? formulaRefusal(document, entry.text) : null

	if (refusal !== null) return refusal

	const tooLarge = entryTooLarge(entry)

	return tooLarge === null ? entry : { reason: "tooLarge", detail: tooLarge }
}

// The cells of a typed write (cells.values) that writeEntries would refuse, each for its own reason, so the others
// can be written without them: `refused` holds their indices in order, `refusal` the first one's reason (null when
// none is). A cell left out may leave an array formula's range written only in part, so that range's cells are left
// out too. A write whose columns cannot be read, or to a sheet without cells, refuses every cell.
export async function typedCellRefusals(
	document: XlsxDocument,
	sheet: SheetId,
	cells: SheetTypedCells,
	slicing?: Slicing
): Promise<{ readonly refused: Uint32Array; readonly refusal: SheetRefusal | null }> {
	const count = cells.kinds.length
	const reader = typedReader(document, cells)
	const kind = document.sheets().find(summary => summary.id === sheet)?.kind

	if ("reason" in reader) return { refused: Uint32Array.from({ length: count }, (_, i) => i), refusal: reader }
	if (kind !== "worksheet" && kind !== "macrosheet")
		return { refused: Uint32Array.from({ length: count }, (_, i) => i), refusal: VALUES_REFUSAL }

	const model = await document.ready(sheet)
	const clock = slicing === undefined ? undefined : sliceClock(slicing)
	const { rows, cols } = reader
	const skip = new Uint8Array(count)
	const first: { at: number; refusal: SheetRefusal | null } = { at: count, refusal: null }
	let skipped = 0

	const refuse = (i: number, refusal: SheetRefusal): void => {
		if (skip[i] === 1) return

		skip[i] = 1
		skipped++

		if (i < first.at) {
			first.at = i
			first.refusal = refusal
		}
	}

	for (let i = 0; i < count; i++) {
		const row = rows[i] ?? 0
		const col = cols[i] ?? 0

		if (row >= SHEET_MAX_ROWS || col >= SHEET_MAX_COLS) refuse(i, { reason: "tooLarge" })
		else if (document.locked(sheet, row, col)) refuse(i, { reason: "protectedSheet" })
		else {
			const entry = checkedEntry(document, model, reader, i)

			if ("reason" in entry) refuse(i, entry)
		}

		if ((i & SLICE_MASK) === SLICE_MASK) await due(clock)
	}

	await changesTableHeader(document, sheet, model, rows, cols, reader.headerText, i => refuse(i, { reason: "tableHeader" }))

	// Separate array ranges: a range's cells left out never change another range's count. Overlapping ones (a malformed
	// file): every written cell inside one is left out, as splitsArray refuses any such write.
	const ranges = splittableRanges(model)

	const scan = ranges.length * count <= SCAN_LIMIT

	if (ranges.length > 0 && count > 0 && (!scan || touchesAny(ranges, rows, cols))) {
		const refuseArray = (i: number): void => refuse(i, { reason: "arrayFormula" })

		if (sheetRangesOverlap(model, ranges)) {
			const inside = insideArrayRanges(ranges, rows, cols)

			await due(clock)

			for (let i = 0; i < count; i++) {
				if (inside[i] === 1) refuseArray(i)
				if ((i & SLICE_MASK) === SLICE_MASK) await due(clock)
			}
		} else if (scan) {
			for (const range of ranges) {
				if (splitBy(range, scanInside(range, rows, cols, skip))) {
					for (let i = 0; i < count; i++) if (inRange(range, rows[i] ?? 0, cols[i] ?? 0)) refuseArray(i)
				}
			}
		} else {
			const owners = arrayRangeOwners(ranges, rows, cols, skip)
			const split = splitRanges(ranges, owners)

			await due(clock)

			for (let i = 0; i < count; i++) {
				const owner = owners[i] ?? -1

				if (owner >= 0 && split[owner] === 1) refuseArray(i)
				if ((i & SLICE_MASK) === SLICE_MASK) await due(clock)
			}
		}
	}

	const refused = new Uint32Array(skipped)
	let at = 0

	for (let i = 0; i < count; i++) {
		if (skip[i] === 1) refused[at++] = i
	}

	return { refused, refusal: first.refusal }
}

async function writeEntries(
	document: XlsxDocument,
	sheet: SheetId,
	cells: EntryReader,
	changes: SheetChangeSink,
	prepare?: (log: CellLog) => void,
	slicing?: Slicing
): Promise<SheetHandled> {
	const model = await document.ready(sheet)
	const count = cells.count
	const clock = slicing === undefined ? undefined : sliceClock(slicing)

	if (count > SHEET_MAX_EDIT_CELLS || cells.rows.length !== count || cells.cols.length !== count)
		return { refused: { reason: "tooLarge" } }

	for (let i = 0; i < count; i++) {
		if ((cells.rows[i] ?? 0) >= SHEET_MAX_ROWS || (cells.cols[i] ?? 0) >= SHEET_MAX_COLS) return { refused: { reason: "tooLarge" } }
		if (document.locked(sheet, cells.rows[i] ?? 0, cells.cols[i] ?? 0)) return { refused: { reason: "protectedSheet" } }
		if ((i & SLICE_MASK) === SLICE_MASK) await due(clock)
	}

	const entries: Entry[] = []

	for (let i = 0; i < count; i++) {
		const entry = checkedEntry(document, model, cells, i)

		if ("reason" in entry) return { refused: entry }

		entries.push(entry)

		if ((i & SLICE_MASK) === SLICE_MASK) await due(clock)
	}

	if (splitsArray(model, cells.rows, cells.cols, cells.cleared)) return { refused: { reason: "arrayFormula" } }

	if (await changesTableHeader(document, sheet, model, cells.rows, cells.cols, cells.headerText))
		return { refused: { reason: "tableHeader" } }

	for (const target of cells.arrays?.values() ?? []) {
		// One of a single cell is written whole wherever a formula is.
		if (target.startRow === target.endRow && target.startCol === target.endCol) continue

		const refusal = await arrayRefusal(document, model, target, cells.merges ?? model.merges)

		if (refusal !== null) return { refused: refusal }
	}

	// The pivot tables a formula calling GETPIVOTDATA reads, known before the engine calculates it.
	if (entries.some(entry => entry.type === "formula" && CALLS_PIVOT.test(entry.text))) await document.loadPivotTables()

	// Built from the cells as they stand before this edit, so the edit is what it recalculates.
	if (document.engine === null && document.allReady && (document.hasFormulas || entries.some(entry => entry.type === "formula"))) {
		await document.loadTables()
		await document.buildEngineSliced(changes, clock ?? document.hostClock())
	}

	// Whether a typed structured reference gives an array is asked of the tables as they now are.
	if (document.engine !== null && entries.some(entry => entry.type === "formula" && holdsBracket(entry.text))) await document.loadTables()

	const log = new CellLog()
	const states: CellState[] = []
	const emptied = cellEmptier(document, model)

	try {
		for (let i = 0; i < count; i++) {
			const row = cells.rows[i] ?? 0
			const col = cells.cols[i] ?? 0
			const style = cells.styles?.[i] ?? -1
			const origin = cells.origins?.[i] ?? -1
			const existing = document.state(sheet, row, col)
			const state = entryState(
				document,
				model,
				row,
				col,
				cells.input(i),
				entries[i] as Entry,
				existing,
				// One given a format shows that one: no cell where its row or column has it.
				style < 0
					? emptied
					: style === 0
						? () => emptied(row, col, { ...PLAIN, formula: existing.present ? existing.formula : -1 })
						: () => (document.startingStyle(model, row, col) === style ? ABSENT : { ...PLAIN, style }),
				cells.arrays?.get(i),
				cells.ordinary?.[i] === 1
			)
			const styled =
				style < 0 || (entries[i]?.type === "empty" && (state.present || origin < 0)) ? state : { ...state, present: true, style }

			states.push(origin < 0 ? styled : { ...styled, origin })

			if ((i & SLICE_MASK) === SLICE_MASK) await due(clock)
		}
	} catch (error) {
		// Refused, the edit leaves no metadata part behind.
		document.takeMadeMetadata()?.remove()

		if (error instanceof StyleLimitError) return { refused: { reason: "styleLimit" } }

		throw error
	}

	prepare?.(log)

	// The metadata part made for the workbook's first dynamic array goes with the edit's undo.
	const made = document.takeMadeMetadata()
	const step = await writeLogged(document, sheet, cells.rows, cells.cols, states, log, changes, slicing)

	if (made === null) return step

	return {
		...step,
		undo: async sink => {
			await step.undo(sink)
			made.remove()
		},
		redo: async sink => {
			made.add()
			await step.redo(sink)
		}
	}
}

// Why a legacy array formula cannot fill `target`, or null when it can: more cells than the engine makes an array of, a
// merged cell (`merges`: the sheet's), or a table (Excel: "Multi-cell array formulas aren't allowed in tables").
async function arrayRefusal(
	document: XlsxDocument,
	model: XlsxSheetModel,
	target: SheetRange,
	merges: ArrayLike<number>
): Promise<SheetRefusal | null> {
	const count = (target.endRow - target.startRow + 1) * (target.endCol - target.startCol + 1)

	if (count > MAX_ARRAY_CELLS) return { reason: "tooLarge" }

	for (let m = 0; m + 3 < merges.length; m += 4)
		if (
			(merges[m] ?? 0) <= target.endRow &&
			(merges[m + 2] ?? 0) >= target.startRow &&
			(merges[m + 1] ?? 0) <= target.endCol &&
			(merges[m + 3] ?? 0) >= target.startCol
		)
			return { reason: "merged" }

	return count > 1 &&
		liveRelationships(document.workbook, model.part, model.relationships.all).some(relationship =>
			relationship.type.endsWith("/table")
		) &&
		(await document.sheetTables(model.id)).some(
			table =>
				table.range.startRow <= target.endRow &&
				table.range.endRow >= target.startRow &&
				table.range.startCol <= target.endCol &&
				table.range.endCol >= target.startCol
		)
		? { reason: "arrayFormula", detail: "table" }
		: null
}

// Ctrl+Shift+Enter: `input`, a formula as typed, entered as one legacy array formula over `range` (Excel's and Calc's
// array entry), stored in its first cell with the range as its ref; the array it gives fills the range. A single cell
// of an existing multi-cell array formula enters over that array's range, as editing any cell of it does in Excel.
// Refused over part of another array formula or data table, and where arrayRefusal says.
export async function setArrayFormula(
	document: XlsxDocument,
	sheet: SheetId,
	range: SheetRange,
	input: string,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const model = await document.ready(sheet)
	const single = range.startRow === range.endRow && range.startCol === range.endCol
	const target = (single ? legacyArrayAt(model, range.startRow, range.startCol)?.ref : undefined) ?? range
	const rowCount = target.endRow - target.startRow + 1
	const colCount = target.endCol - target.startCol + 1
	const count = rowCount * colCount

	if (
		rowCount <= 0 ||
		colCount <= 0 ||
		count > SHEET_MAX_EDIT_CELLS ||
		target.endRow >= SHEET_MAX_ROWS ||
		target.endCol >= SHEET_MAX_COLS
	)
		return { refused: { reason: "tooLarge" } }

	// Read as a formula whatever the first cell's format: the entry is an array formula's.
	const entry = readEntry(input, false, document.dateBase, document.settings.locale, entryYear(document))

	if (entry.type !== "formula") return { refused: { reason: "formula" } }
	if (entry.text.length > SHEET_MAX_FORMULA_TEXT) return { refused: { reason: "tooLarge", detail: "formula" } }

	const refusal = formulaRefusal(document, entry.text)

	if (refusal !== null) return { refused: refusal }

	const rows = new Uint32Array(count)
	const cols = new Uint32Array(count)
	const clock = slicing === undefined ? undefined : sliceClock(slicing)

	for (let i = 0; i < count; i++) {
		const row = target.startRow + Math.floor(i / colCount)
		const col = target.startCol + (i % colCount)

		rows[i] = row
		cols[i] = col

		if (document.locked(sheet, row, col)) return { refused: { reason: "protectedSheet" } }
		if ((i & SLICE_MASK) === SLICE_MASK) await due(clock)
	}

	const blocked = await arrayRefusal(document, model, target, model.merges)

	if (blocked !== null && blocked.reason !== "arrayFormula") return { refused: blocked }
	if (splitsArray(model, rows, cols)) return { refused: { reason: "arrayFormula" } }
	if (blocked !== null) return { refused: blocked }

	// A single cell in a table: not in its header, whose text names the column.
	if (await changesTableHeader(document, sheet, model, rows, cols, () => null)) return { refused: { reason: "tableHeader" } }

	if (CALLS_PIVOT.test(entry.text)) await document.loadPivotTables()

	// Built from the cells as they stand before this edit, so the edit is what it recalculates.
	if (document.engine === null && document.allReady) {
		await document.loadTables()
		await document.buildEngineSliced(changes, clock ?? document.hostClock())
	}

	if (document.engine !== null && holdsBracket(entry.text)) await document.loadTables()

	const states: CellState[] = []

	try {
		const formula = model.store.formulas.add({
			kind: FormulaKind.ARRAY,
			text: encodeXstring(storedFormula(entry.text)),
			sharedIndex: -1,
			ref: { startRow: target.startRow, startCol: target.startCol, endRow: target.endRow, endCol: target.endCol },
			flags: 0,
			cellMetadata: -1
		})

		for (let i = 0; i < count; i++) {
			const row = rows[i] ?? 0
			const col = cols[i] ?? 0
			const existing = document.state(sheet, row, col)
			const style = typedXf(document, existing.present ? existing.style : document.startingStyle(model, row, col), false, undefined)

			// The first cell holds the formula; the others hold the results it fills them with.
			states.push({ present: true, kind: CellKind.EMPTY, value: 0, style, formula: i === 0 ? formula : -1, shown: undefined })

			if ((i & SLICE_MASK) === SLICE_MASK) await due(clock)
		}
	} catch (error) {
		if (error instanceof StyleLimitError) return { refused: { reason: "styleLimit" } }

		throw error
	}

	return writeLogged(document, sheet, rows, cols, states, new CellLog(), changes, slicing)
}

// Cells between two looks at the slice clock in a sliced edit (a power of two, less one).
const SLICE_MASK = 255

function due(clock: SliceClock | undefined): Promise<void> | undefined {
	return clock?.due === true ? clock.pause() : undefined
}

// A queued state still naming the shared formula its cell held when the state was read, where the group was split since
// (or a cut took the cell): a formula of its own with that text, as a child without its master names none.
function unsharedState(store: SheetStore, row: number, col: number, state: CellState): CellState {
	const { formulas } = store
	const id = state.formula
	const kind = id < 0 ? FormulaKind.NORMAL : formulas.kind(id)

	if ((kind !== FormulaKind.SHARED_CHILD && kind !== FormulaKind.SHARED_MASTER) || store.formula(store.locate(row, col)) === id)
		return state

	const text = formulas.expanded(id, row, col)

	return { ...state, formula: formulas.add({ kind: FormulaKind.NORMAL, text, sharedIndex: -1, ref: null, flags: 0, cellMetadata: -1 }) }
}

// Writes an edit's cells (shared formulas split first, each cell logged), recalculates what reads them and reports
// them: the edit's step. With `slicing` (the in-thread host) every stage yields once the slice is up; the session
// answers nothing else until the edit is done, so nothing reads the cells half written.
export async function writeLogged(
	document: XlsxDocument,
	sheet: SheetId,
	rows: ArrayLike<number>,
	cols: ArrayLike<number>,
	states: readonly CellState[],
	log: CellLog,
	changes: SheetChangeSink,
	slicing: Slicing | undefined
): Promise<SheetEditStep> {
	const clock = slicing === undefined ? undefined : sliceClock(slicing)
	const store = (document.model(sheet)?.store ?? null) as SheetStore | null
	const before = document.statesBefore(sheet)
	let writes: { row: number; col: number; state: CellState }[] = []
	let held = false

	for (let i = 0; i < states.length; i++) {
		const row = rows[i] ?? 0
		const col = cols[i] ?? 0
		const { formula } = document.state(sheet, row, col)

		// A master written as it is still stands for its children.
		if (store !== null && formula >= 0 && states[i]?.formula !== formula && store.formulas.kind(formula) === FormulaKind.SHARED_MASTER)
			unshare(document, sheet, row, col, log)

		// (Read also for a cell the log holds already, one a cut emptied and pastes over: it is written over all the same.)
		const state = before(row, col)

		if (!log.touch(sheet, row, col, () => state, true)) held = true

		writes.push({ row, col, state: states[i] as CellState })

		if ((i & SLICE_MASK) === SLICE_MASK) await due(clock)
	}

	// A cell given more than once takes its last content: the store's batches name each cell once.
	if (held) writes = [...new Map(writes.map(write => [cellKeyOf(write.row, write.col), write])).values()]
	if (store !== null) for (const write of writes) write.state = unsharedState(store, write.row, write.col, write.state)

	await document.writeCellsSliced(sheet, writes, false, clock)

	// What a dynamic array may not spill over includes the tables, read again after a structure edit.
	if (document.engine !== null) await document.loadTables()

	await recalculateSliced(document, log, changes, clock)

	const state = (s: SheetId, r: number, c: number): CellState => document.state(s, r, c)

	for (let from = 0; ; from += WRITE_PART) {
		log.seal(state, from, Math.min(log.size, from + WRITE_PART))

		if (from + WRITE_PART >= log.size) break

		await due(clock)
	}

	reportLogged(log, changes, "content")

	return cellStep(document, log, sink => reportLogged(log, sink, "content"), true, slicing)
}

// Log entries sealed between two looks at the slice clock.
const WRITE_PART = 4096

// The engine gets the cells the edit wrote, sheet by sheet, and its results go into the log.
export function recalculateLogged(document: XlsxDocument, log: CellLog, changes: SheetChangeSink): void {
	if (document.engine === null) return

	for (const [sheet, list] of directCells(log)) document.recalculate(sheet, list, log, changes)
}

// recalculateLogged with the engine given the cells ENGINE_SLICE at a time, its evaluation held until all are in (what
// reads them is recalculated once), yielding between parts once the clock's slice is up. The engine then calculates
// every cell the edit made dirty in one call, which cannot be cut between cells; it is not cut by releasing evaluation
// part by part either, which would calculate what reads them once per part. The 50 ms rule binds the app's own work:
// a recalculation the user's formulas make larger (many deep recursions in one paste) is one task in the worker, as it
// is one in Excel.
async function recalculateSliced(
	document: XlsxDocument,
	log: CellLog,
	changes: SheetChangeSink,
	clock: SliceClock | undefined
): Promise<void> {
	const engine = document.engine

	if (clock === undefined || engine === null) {
		recalculateLogged(document, log, changes)

		return
	}

	const bySheet = directCells(log)
	let results: RecalculatedCell[]

	try {
		engine.holdEvaluation()

		for (const [sheet, list] of bySheet) {
			const model = document.model(sheet)
			const index = document.engineIndex(sheet)

			if (model === null || index < 0) continue

			for (let start = 0; start < list.length; start += ENGINE_SLICE) {
				engine.set(
					index,
					list.slice(start, start + ENGINE_SLICE).map(cell => document.engineCell(model, cell.row, cell.col))
				)
				await due(clock)
			}
		}

		results = await engine.releaseEvaluation(true, clock)
	} catch {
		// Built again from the cells when next needed, as a failing recalculate leaves it.
		document.dropEngine()

		return
	}

	let first = true

	for (const [sheet, list] of bySheet) {
		await document.applyRecalculatedSliced(sheet, list, first ? results : [], log, changes, clock)
		first = false
	}
}

// The cells an edit wrote itself, by sheet.
function directCells(log: CellLog): Map<SheetId, { row: number; col: number }[]> {
	const bySheet = new Map<SheetId, { row: number; col: number }[]>()

	for (let i = 0; i < log.size; i++) {
		if (log.direct[i] !== true) continue

		const sheet = log.sheets[i] ?? 0
		let list = bySheet.get(sheet)

		if (list === undefined) {
			list = []
			bySheet.set(sheet, list)
		}

		list.push({ row: log.rows[i] ?? 0, col: log.cols[i] ?? 0 })
	}

	return bySheet
}

// cells.clear: contents (values and formulas; formats stay), formats (back to the default; values stay) or all.
export async function clearCells(
	document: XlsxDocument,
	sheet: SheetId,
	ranges: readonly SheetRange[],
	what: "contents" | "formats" | "all",
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const model = await document.ready(sheet)
	const store = model.store as SheetStore
	const clock = slicing === undefined ? undefined : sliceClock(slicing)
	const targets: { row: number; col: number }[] = []

	for (const range of ranges) {
		let tooMany = false

		store.forEachCell(range, (row, col) => {
			if (targets.length >= SHEET_MAX_EDIT_CELLS) tooMany = true
			else targets.push({ row, col })
		})

		if (tooMany) return { refused: { reason: "tooLarge" } }
	}

	for (const { row, col } of targets) if (document.locked(sheet, row, col)) return { refused: { reason: "protectedSheet" } }

	// Formats clear as format.clear does (whole columns' and rows' own formats too): one implementation.
	if (what === "formats") return clearFormats(document, sheet, ranges, changes)

	const rows = Uint32Array.from(targets, target => target.row)
	const cols = Uint32Array.from(targets, target => target.col)

	if (splitsArray(model, rows, cols)) return { refused: { reason: "arrayFormula" } }
	// A header cell left empty would no longer name its table column; one already empty stays allowed.
	if (await changesTableHeader(document, sheet, model, rows, cols, () => "")) return { refused: { reason: "tableHeader" } }

	const log = new CellLog()
	const changedRows: number[] = []
	const changedCols: number[] = []
	const cleared: CellState[] = []
	const emptied = cellEmptier(document, model)

	try {
		for (let i = 0; i < targets.length; i++) {
			const { row, col } = targets[i] as { row: number; col: number }
			const before = document.state(sheet, row, col)

			// Without contents there is nothing to clear but the cell itself.
			if (before.kind === CellKind.EMPTY && before.formula < 0 && (what === "contents" || !before.present)) continue

			changedRows.push(row)
			changedCols.push(col)
			cleared.push(what === "all" ? ABSENT : emptied(row, col, before))

			if ((i & SLICE_MASK) === SLICE_MASK) await due(clock)
		}
	} catch (error) {
		if (error instanceof StyleLimitError) return { refused: { reason: "styleLimit" } }

		throw error
	}

	// An engine an earlier edit dropped is built from the cells as they stand, so the clear is what it recalculates.
	if (cleared.length > 0) await document.engineBeforeRows(changes)

	const contents =
		cleared.length === 0 ? null : await writeLogged(document, sheet, changedRows, changedCols, cleared, log, changes, slicing)

	if (what === "contents") return contents

	// Clear All: the contents, then the formats as format.clear clears them; refused formats take the contents back.
	const formats = await clearFormats(document, sheet, ranges, changes)

	if (formats !== null && "refused" in formats) {
		await contents?.undo(changes)

		return formats
	}

	if (formats === null || contents === null) return formats ?? contents

	const done = contents

	return {
		bytes: done.bytes + formats.bytes,
		undo: async sink => {
			await formats.undo(sink)
			await done.undo(sink)
		},
		redo: async sink => {
			await done.redo(sink)
			await formats.redo(sink)
		}
	}
}
