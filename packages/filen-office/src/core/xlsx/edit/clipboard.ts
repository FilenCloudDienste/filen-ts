import { spliceAll } from "../../arrays"
import {
	CellFlag,
	SHEET_MAX_COLS,
	SHEET_MAX_COPY_CELLS,
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_ROWS,
	type SheetId,
	type SheetQueryResult,
	type SheetRange,
	type SheetRefusal
} from "../../sheet/protocol"
import type { SheetChangeSink, SheetHandled } from "../../sheet/registry"
import {
	clipboardHtml,
	MAX_HTML_COPY_CELLS,
	MAX_HTML_COPY_LENGTH,
	parseClipboardHtml,
	type ClipBorders,
	type ClipCell,
	type ClipOutCell,
	type ClipValue
} from "../../sheet/clipboard/html"
import { r1c1ToA1 } from "../../sheet/clipboard/r1c1"
import { sheetText } from "../../sheet/readText"
import { clipRowAt, clipRows, parseTsv, pastedCells, pasteRepeats, type GridClip } from "../../sheet/clipboard/tsv"
import { sheetFunction } from "../../sheet/functions/catalogue"
import { cellKey, cellKeyCol, cellKeyRow } from "../../sheet/model/model"
import type { CellPosition } from "../../sheet/refs/cellRef"
import { rowHidden, visibleRanges, type RowSpan } from "../../sheet/visibleRows"
import {
	callsUnknown,
	engineLacks,
	engineSpelledName,
	externalReferenceSpans,
	formulaInputs,
	formulaSheets,
	formulaTranslator,
	holdsBracket,
	isOpenDocumentCall,
	prefixParameters,
	rewriteFormula,
	sameSheet,
	shownFormula
} from "../../sheet/refs/formulaRefs"
import { sliceClock, type Slicing } from "../../slicing"
import type { SheetStore } from "../model/store"
import {
	CellKind,
	FormulaKind,
	XfApply,
	type XlsxDefinedName,
	type XlsxSheetModel,
	type XlsxSourceCell,
	type XlsxStyleRuns
} from "../model/types"
import { planMove, type MovePlan } from "../refs/move"
import { moveReference, type CellMove } from "../refs/moveRefs"
import { nameWithFormula } from "../refs/plan"
import { parseRef } from "../refs/sqref"
import type { XlsxDocument } from "./document"
import { entryYear, readEntry, setCells, splitsArray, unshare, type CellInputs } from "./cells"
import { filteredOutRows } from "./filter"
import { appendXf, formatPlan, patchXf, StyleLimitError, type FormatPlanEntry } from "./format"
import { mergeCells, mergeRefusal } from "./merge"
import { namedRanges } from "./nameRanges"
import { styledRows, wholeAxis } from "./formatAxes"
import { changedBorder } from "./formatBorders"
import { ABSENT, type CellLog } from "./history"
import { Steps } from "./steps"

// The TSV clipboard: a copy is the cells' text as other spreadsheets paste it, with the session's own record of
// what the cells held (formulas, values a format dresses up, formats); a paste of that same text back writes what
// they held, a cut moving its cells.

// The formats copied rows and columns show where no cell is stored.
interface AxisLook {
	// What the cell at an offset in the copy (cellKey) shows.
	readonly cell: (offset: number) => number
	// The formats rows of the copied sheet have of their own, by row.
	readonly rows: ReadonlyMap<number, number>
	// A copied column's own format.
	readonly column: (clipCol: number) => number
	// The copied sheet's runs of formatted empty cells, none of which is a row's or column's format.
	readonly runs: XlsxStyleRuns | undefined
	// The columns from which a copied row may show another format than before them, in no order, where the copy's first is
	// pasted on column `at`. Rows with the same ones share an array.
	readonly edges: (clipRow: number, at: number) => readonly number[]
}

export interface XlsxClip {
	readonly id: number
	readonly sheet: SheetId
	readonly grid: GridClip
	// The formats of the copied cells by offset in the range (cellKey), where not the default one; another shows its row's
	// or column's (axes). Read both with clipStyle.
	readonly styles: ReadonlyMap<number, number>
	readonly axes: AxisLook
	// The source cells of copied cells holding markup the model does not (a picture in the cell, rich runs), by
	// offset: a paste of this clip carries it (a cut moves it, a copy shares it), a paste of other text does not.
	readonly sources: ReadonlyMap<number, XlsxSourceCell>
	// What a values paste writes for numbers and formula results, by offset (a string is text): the value, not the
	// text a format shows. Other cells paste their entry or text.
	readonly values: ReadonlyMap<number, number | boolean | string>
	// The formulas, numbers, booleans and errors copied from cells in the Text format, by offset: pasted with their
	// format they stay what they are, where an entry typed there is text.
	readonly literal: ReadonlySet<number>
	// The array formulas copied that fill more than their own cell, or were entered as one (Ctrl+Shift+Enter).
	readonly arrays: readonly ClipArray[]
	// The rows and columns of the copy that held anything (writtenPart).
	readonly used: { readonly rows: number; readonly cols: number }
}

// The format a copied cell showed.
export function clipStyle(clip: XlsxClip, offset: number): number {
	return clip.styles.get(offset) ?? clip.axes.cell(offset)
}

interface ClipArray {
	// The formula's cell in the clip.
	readonly offset: number
	// The rows and columns of the array.
	readonly rows: number
	readonly cols: number
	// Entered with Ctrl+Shift+Enter, and all its cells copied: pasted as such a formula. Any other spills.
	readonly block: boolean
	// The offsets of the copied cells holding its results, which the formula fills again where it is pasted.
	readonly results: readonly number[]
	// The formula, in the file's own syntax (no "=").
	readonly formula: string
	// The engine did not calculate it when it was copied: its results are the file's.
	readonly held: boolean
}

type ClipArraySize = Pick<ClipArray, "rows" | "cols">

interface ArrayAnchor {
	readonly row: number
	readonly col: number
	readonly ref: SheetRange
	readonly legacy: boolean
	readonly formula: string
	readonly held: boolean
}

// The array formula whose first cell is `row`, `col` (`flags`: the cell's as shown), unless it is a dynamic one of that
// cell alone.
function anchorAt(
	document: XlsxDocument,
	model: XlsxSheetModel,
	slot: number,
	row: number,
	col: number,
	flags: number
): ArrayAnchor | null {
	const store = model.store as SheetStore
	const id = store.formula(slot)

	if (id < 0 || store.formulas.kind(id) !== FormulaKind.ARRAY) return null

	const { ref, cellMetadata } = store.formulas.formula(id)

	if (ref === null || ref.startRow !== row || ref.startCol !== col) return null

	const legacy = cellMetadata < 0

	if (!legacy && ref.endRow === row && ref.endCol === col) return null

	const formula = document.formulaText(model, id, row, col)

	return {
		row,
		col,
		ref,
		legacy,
		formula,
		held: (flags & CellFlag.CACHED) !== 0 || (document.engine === null && lacks(document, formula))
	}
}

// Whether the engine lacks a function a formula calls, as far as its text tells.
function lacks({ workbook }: XlsxDocument, formula: string): boolean {
	return engineLacks(formula, undefined, namedRanges(workbook).names, workbook.format === "ods")
}

// What tells whether an array formula copied from elsewhere, or a while ago, shows an error here in place of its values:
// it names a sheet, name, table, other workbook or function this workbook does not have.
function missingReads(document: XlsxDocument): (formula: string) => Promise<boolean> {
	const { workbook } = document
	const { names: defined } = namedRanges(workbook)
	const sheets = new Set(workbook.sheets.map(entry => entry.name.toUpperCase()))
	let known: Set<string> | null = null

	return async formula => {
		if (lacks(document, formula) || formulaSheets(formula).some(name => !sheets.has(name.toUpperCase()))) return true

		const { names, tables } = formulaInputs(prefixParameters(formula))

		const externals = externalReferenceSpans(formula)
		const elsewhere = (name: string): boolean => externals.some(span => span.name?.toUpperCase() === name)

		if (names.some(name => !/^(?:_XLPM\..*|TRUE|FALSE)$/.test(name) && !defined.has(name) && !elsewhere(name))) return true
		if (!holdsBracket(formula)) return false

		if (known === null) {
			known = new Set()

			for (const entry of workbook.sheets) for (const table of await document.sheetTables(entry.id)) known.add(table.name)
		}

		const there = known

		return (
			tables.some(name => name !== "" && !there.has(name)) || externals.some(span => document.externalBooks?.has(span.book) !== true)
		)
	}
}

// The copied arrays of these first cells, with where their results lie in the copy.
function copiedArrays(
	store: SheetStore,
	grid: Pick<GridClip, "range" | "sourceRows">,
	anchors: readonly ArrayAnchor[]
): readonly ClipArray[] {
	const { range } = grid

	return anchors.map(({ row, col, ref, legacy, formula, held }) => {
		const clipRow = clipRowAt(grid, row)
		const rows = ref.endRow - ref.startRow + 1
		const results: number[] = []

		store.forEachCell({ ...ref, endCol: Math.min(ref.endCol, range.endCol) }, (r, c, slot) => {
			const at = (r === row && c === col) || store.formula(slot) >= 0 ? -1 : clipRowAt(grid, r)

			if (at >= 0) results.push(cellKey(at, c - range.startCol))
		})

		return {
			offset: cellKey(clipRow, col - range.startCol),
			rows,
			cols: ref.endCol - ref.startCol + 1,
			block: legacy && ref.endCol <= range.endCol && clipRowAt(grid, ref.endRow) === clipRow + rows - 1,
			results,
			formula,
			held
		}
	})
}

function field(text: string): string {
	return /[\t\n\r"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

function lineEnds(text: string): string {
	return text.replace(/\r\n?/g, "\n")
}

export async function copyCells(
	document: XlsxDocument,
	sheet: SheetId,
	range: SheetRange,
	cut: boolean,
	withText = true
): Promise<SheetQueryResult<"copy">> {
	const rows = range.endRow - range.startRow + 1
	const cols = range.endCol - range.startCol + 1

	if (rows <= 0 || cols <= 0) return { refused: "tooLarge" }

	// A sheet an edit took away while the request was on its way has nothing to copy.
	if (document.workbook.sheet(sheet) === undefined) return { clip: document.nextClip++, text: "" }

	// What the copy's text holds is bounded, not the range: a whole column, row or sheet selected copies the used cells.
	const store = (await document.ready(sheet)).store as SheetStore
	const usedRows = Math.min(rows, store.rowExtent - range.startRow)
	const usedCols = Math.min(cols, store.colExtent - range.startCol)

	if (usedRows > 0 && usedCols > 0 && usedRows * usedCols > SHEET_MAX_COPY_CELLS) return { refused: "tooLarge" }

	// A copy of filtered data takes its visible rows only; a cut moves the whole range, hidden rows too, as Excel's does.
	const clip = await clipOf(document, sheet, range, cut, document.nextClip++, !cut)

	document.holdCopy(clip)

	return {
		clip: clip.id,
		text: withText ? clip.grid.tsv : "",
		...(clip.grid.sourceRows !== undefined && { rows: clipRows(clip.grid) })
	}
}

// The "text" query: a sheet's cells as shown, every row (a filter's hidden ones too), the session's held copy untouched.
export async function sheetCellsText(
	document: XlsxDocument,
	sheet: SheetId,
	range: SheetRange | undefined,
	maxChars: number
): Promise<SheetQueryResult<"text">> {
	if (document.workbook.sheet(sheet) === undefined) return { text: "", truncated: false }

	const store = (await document.ready(sheet)).store as SheetStore

	return sheetText(
		{
			rows: store.rowExtent,
			cols: store.colExtent,
			cells: (area, visit) => {
				store.forEachCell(area, (row, col) => {
					visit(row, col, document.cellView(sheet, row, col).text)
				})
			}
		},
		range,
		maxChars
	)
}

interface CopiedRows {
	// The runs of rows copied, in order.
	readonly runs: readonly SheetRange[]
	// The source row of each copied row, when the runs leave rows out.
	readonly sourceRows?: Uint32Array
}

// The rows a copy of `range` takes: while the sheet is filtered, its visible rows only (filteredOutRows), as Excel
// copies filtered data; every row otherwise.
function copiedRows(document: XlsxDocument, model: XlsxSheetModel, range: SheetRange, visibleOnly: boolean): CopiedRows {
	const whole = [range]
	const runs = visibleOnly ? visibleRanges(whole, filteredOutRows(document, model)) : whole

	if (runs === whole) return { runs }

	let count = 0

	for (const run of runs) count += run.endRow - run.startRow + 1

	const sourceRows = new Uint32Array(count)
	let i = 0

	for (const run of runs) for (let row = run.startRow; row <= run.endRow; row++) sourceRows[i++] = row

	return { runs, sourceRows }
}

// How many of the ascending `sourceRows` lie above `rowExtent`.
function usedSourceRows(sourceRows: Uint32Array, rowExtent: number): number {
	let low = 0
	let high = sourceRows.length

	while (low < high) {
		const mid = (low + high) >>> 1

		if ((sourceRows[mid] ?? 0) < rowExtent) low = mid + 1
		else high = mid
	}

	return low
}

// Each cell of `runs` with its row in the copy (the runs' rows one after the other).
function forEachCopied(
	store: SheetStore,
	runs: readonly SheetRange[],
	visit: (row: number, col: number, slot: number, clipRow: number) => void
): void {
	let base = 0

	for (const run of runs) {
		const start = run.startRow - base

		store.forEachCell(run, (row, col, slot) => visit(row, col, slot, row - start))
		base += run.endRow - run.startRow + 1
	}
}

// The formats the rows and columns of a copied range show where no cell is stored (XlsxDocument.startingStyle), as they
// are now.
function axisLook(model: XlsxSheetModel, range: SheetRange, sourceRows: ArrayLike<number> | undefined): AxisLook {
	const { styleRuns } = model
	const cols = model.cols.filter(col => col.style >= 0 && col.last >= range.startCol && col.first <= range.endCol)
	const rows = styledRows(model.store as SheetStore)
	const sheetRow = (clipRow: number): number => sourceRows?.[clipRow] ?? range.startRow + clipRow
	const columnStyle = (col: number): number => cols.find(entry => col >= entry.first && col <= entry.last)?.style ?? 0
	const edges = new Set<number>()
	const edge = (first: number, last: number): void => {
		if (first > range.startCol) edges.add(first - range.startCol)
		if (last < range.endCol) edges.add(last + 1 - range.startCol)
	}

	for (const col of cols) if (col.style > 0) edge(col.first, col.last)

	const colEdges = [...edges]
	const shared = new Map<string, readonly number[]>()
	const placed = (own: readonly number[], at: number): readonly number[] => {
		const key = `${String(at)}:${own.join(",")}`
		let known = shared.get(key)

		if (known === undefined) shared.set(key, (known = own.map(edge => edge + at)))

		return known
	}

	return {
		cell: offset => {
			const row = sheetRow(cellKeyRow(offset))
			const col = range.startCol + cellKeyCol(offset)
			const run = styleRuns?.styleAt(row, col) ?? -1

			return run >= 0 ? run : (rows.get(row) ?? columnStyle(col))
		},
		rows,
		column: clipCol => columnStyle(range.startCol + clipCol),
		runs: styleRuns,
		edges: (clipRow, at) => {
			const row = sheetRow(clipRow)
			const own = rows.has(row) ? [] : colEdges

			if (styleRuns === undefined) return placed(own, at)

			edges.clear()
			styleRuns.forEach({ ...range, startRow: row, endRow: row }, (_top, startCol, _bottom, endCol) => edge(startCol, endCol))

			return placed(edges.size === 0 ? own : [...own, ...edges], at)
		}
	}
}

const VALUE_FLAGS = CellFlag.BOOLEAN | CellFlag.ERROR

// The record a copy of `range` makes (its text, entries, formats and markup), held nowhere: a copy keeps it as the
// session's latest, a drag of the cells (cells.move) pastes it at once and leaves the clipboard's alone. `visibleOnly`:
// the rows a filter hides are left out.
export async function clipOf(
	document: XlsxDocument,
	sheet: SheetId,
	range: SheetRange,
	cut: boolean,
	id: number,
	visibleOnly = false
): Promise<XlsxClip> {
	const cols = range.endCol - range.startCol + 1
	const model = await document.ready(sheet)
	const store = model.store as SheetStore
	const { runs, sourceRows } = copiedRows(document, model, range, visibleOnly)
	// The text stops at the used cells (only stored cells are visited, and the rest are blank); the clip keeps the
	// whole range, whose formats, merges and validations a cut moves.
	const textCols = Math.max(0, Math.min(cols, store.colExtent - range.startCol))
	const textRows =
		sourceRows === undefined
			? Math.max(0, Math.min(range.endRow - range.startRow + 1, store.rowExtent - range.startRow))
			: usedSourceRows(sourceRows, store.rowExtent)
	const lines: string[][] = Array.from({ length: textCols === 0 ? 0 : textRows }, () => new Array<string>(textCols).fill(""))
	const inputs = new Map<number, string>()
	const styles = new Map<number, number>()
	const sources = new Map<number, XlsxSourceCell>()
	const values = new Map<number, number | boolean | string>()
	const literal = new Set<number>()
	const anchors: ArrayAnchor[] = []
	const axes = axisLook(model, range, sourceRows)
	const { dateBase } = document
	const locale = document.settings.locale
	const year = entryYear(document)

	forEachCopied(store, runs, (row, col, slot, clipRow) => {
		const view = document.cellView(sheet, row, col)
		const offset = cellKey(clipRow, col - range.startCol)
		const line = lines[clipRow]
		const value = copiedValue(document, model, sheet, row, col, view.text)
		const id = store.formula(slot)
		// A data table is no formula an entry can write: its cells are copied as their results.
		const dataTable = id >= 0 && store.formulas.kind(id) === FormulaKind.DATA_TABLE
		const formula = id >= 0 && !dataTable

		if (line !== undefined) line[col - range.startCol] = field(view.text)

		if (!formula && value.kind === "text") {
			// Text is pasted as text: quoted where it would read as a number, date, boolean or error (as the paste reads
			// it, in the session's locale), so "007" stays "007".
			const read = readEntry(value.text, false, dateBase, locale, year)
			const entry = read.type === "text" && read.text === value.text ? value.text : `'${value.text}`

			if (entry !== view.text) inputs.set(offset, entry)
		} else if (view.input !== null && !dataTable) inputs.set(offset, view.input)

		if (value.kind === "number" || (formula && (value.kind === "boolean" || value.kind === "text")))
			values.set(offset, value.kind === "text" ? value.text : value.value)

		if (view.xf !== 0 || axes.cell(offset) !== 0) styles.set(offset, view.xf)

		if ((view.flags & CellFlag.TEXT_FORMAT) !== 0 && (formula || value.kind === "number" || (view.flags & VALUE_FLAGS) !== 0))
			literal.add(offset)

		// One whose formula is hidden is copied as its values.
		const anchor =
			formula && (view.flags & CellFlag.FORMULA_HIDDEN) === 0 ? anchorAt(document, model, slot, row, col, view.flags) : null

		if (anchor !== null) anchors.push(anchor)

		if (store.carriesMarkup(slot)) {
			const source = store.sourceCell(slot, model.part)

			if (source !== null) sources.set(offset, source)
		}
	})

	const text = lines.map(line => line.join("\t")).join("\r\n")
	const entry = document.workbook.sheet(sheet)
	const rows = { range, ...(sourceRows !== undefined && { sourceRows }) }

	return {
		id,
		sheet,
		grid: { tsv: text, sheet: entry?.name ?? "", cut, inputs, ...rows },
		styles,
		axes,
		sources,
		values,
		literal,
		arrays: copiedArrays(store, rows, anchors),
		used: { rows: textRows, cols: textCols }
	}
}

// --- A cut's move ---

// A cut moves its cells: every formula and name of the workbook moves its references as moveReference says (they
// follow the cut cells; one wholly to cells the paste writes over becomes #REF!), and so do the formulas of sections
// and parts, with the formats, validations, hyperlinks and merges of the cut cells (refs/move.ts). Its source is
// cleared as cells.clear clears it, and checked the same way first.

const BUILT_IN = /^_xlnm\./i

interface Repoint {
	readonly sheet: SheetId
	readonly row: number
	readonly col: number
	readonly text: string
	// A shared formula's master whose text changes: its group is unshared first.
	readonly master: boolean
}

interface CutPlan {
	// The cut's cells as they stand.
	readonly cells: readonly { readonly row: number; readonly col: number }[]
	readonly repoints: readonly Repoint[]
	readonly names: { readonly before: readonly XlsxDefinedName[]; readonly after: readonly XlsxDefinedName[] } | null
	readonly parts: MovePlan
}

// The workbook's names as before or after the cut: the live engine takes them in place, and what reads them is
// recalculated, stored into `log` (none on undo and redo, whose log puts back what the edit changed).
function setNames(document: XlsxDocument, names: readonly XlsxDefinedName[], log: CellLog | null, sink: SheetChangeSink): void {
	const workbook = document.workbook
	const before = workbook.definedNames.slice()

	spliceAll(workbook.definedNames, 0, workbook.definedNames.length, names)
	workbook.changes.workbookSection("definedNames")

	if (document.engine !== null) document.syncEngine(before, new Map(), log, sink, [], log !== null)
}

function isLetter(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isDigit(code: number): boolean {
	return code >= 48 && code <= 57
}

function inside(range: SheetRange, row: number, col: number): boolean {
	return row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol
}

// Whether formula text may refer to cells of `range`: a run of letters then digits that reads as a cell inside it,
// or a whole row or column range. Every reference is such a run, so a formula this says no to refers to none.
function mayReferInto(text: string, range: SheetRange): boolean {
	let i = 0

	while (i < text.length) {
		let j = i

		if (text.charCodeAt(j) === 36) j++

		const lettersStart = j
		let col = 0

		while (j < text.length && isLetter(text.charCodeAt(j))) {
			if (j - lettersStart < 3) col = col * 26 + ((text.charCodeAt(j) | 0x20) - 96)

			j++
		}

		const letters = j - lettersStart

		if (letters === 0) {
			// 1:3 (whole rows) or A:C (whole columns, after its letters) may meet the range.
			if (text.charCodeAt(j) === 58 || (isDigit(text.charCodeAt(j)) && /^\$?\d+:\$?\d/.test(text.slice(j)))) return true

			i = Math.max(j, i + 1)

			continue
		}

		if (text.charCodeAt(j) === 58 && letters <= 3) return true
		if (text.charCodeAt(j) === 36) j++

		const digitsStart = j
		let row = 0

		while (j < text.length && isDigit(text.charCodeAt(j))) {
			if (j - digitsStart < 8) row = row * 10 + text.charCodeAt(j) - 48

			j++
		}

		if (letters <= 3 && j > digitsStart && j - digitsStart <= 7 && inside(range, row - 1, col - 1)) return true

		i = j
	}

	return false
}

// Whether text may name `sheet` as a reference's sheet.
function mayName(text: string, sheet: string): boolean {
	if (!text.includes("!")) return false

	const upper = text.toUpperCase()
	const name = sheet.toUpperCase()

	return upper.includes(name) || (name.includes("'") && upper.includes(name.replaceAll("'", "''")))
}

// A formula on `own` (null for a workbook-wide name) after the move.
function moved(text: string, own: string | null, move: CellMove): string {
	return rewriteFormula(text, ref => moveReference(ref, own, move))
}

// Whether a formula on `own` may refer to the moved or the written-over cells.
function mayMeet(text: string, own: string | null, move: CellMove): boolean {
	return (
		(own !== null && sameSheet(own, move.sheet) && mayReferInto(text, move.range)) ||
		(own !== null && sameSheet(own, move.to) && mayReferInto(text, move.destination)) ||
		mayName(text, move.sheet) ||
		mayName(text, move.to)
	)
}

// The cut's checks (its cells are cleared as cells.clear would clear them) and what it moves, before anything
// changes.
async function planCut(
	document: XlsxDocument,
	cut: XlsxClip,
	sheet: SheetId,
	destination: SheetRange,
	slicing: Slicing | undefined
): Promise<CutPlan | { refused: SheetRefusal }> {
	const source = cut.grid.range
	const sourceModel = await document.ready(cut.sheet)
	const cells: { row: number; col: number }[] = []

	;(sourceModel.store as SheetStore).forEachCell(source, (row, col) => cells.push({ row, col }))

	for (const { row, col } of cells) if (document.locked(cut.sheet, row, col)) return { refused: { reason: "protectedSheet" } }

	const rows = Uint32Array.from(cells, cell => cell.row)
	const cols = Uint32Array.from(cells, cell => cell.col)

	if (splitsArray(sourceModel, rows, cols)) return { refused: { reason: "arrayFormula" } }

	await document.readyAllSheets(slicing)

	if (!document.allReady) return { refused: { reason: "structureLocked", detail: "unreadSheet" } }

	const workbook = document.workbook
	const move: CellMove = {
		sheet: workbook.sheet(cut.sheet)?.name ?? "",
		range: source,
		to: workbook.sheet(sheet)?.name ?? "",
		destination
	}

	// Names move like formulas (their attributes kept). A sheet's built-in ones (its print titles, its print area) are
	// places on that sheet: they stay when the cells go to another one, and where others are written over them.
	const before = workbook.definedNames.slice()
	const after: XlsxDefinedName[] = []

	for (const defined of before) {
		const own = defined.sheet === null ? null : (workbook.sheet(defined.sheet)?.name ?? null)
		const builtIn = own !== null && BUILT_IN.test(defined.name)
		const stays = (builtIn && cut.sheet !== sheet) || !mayMeet(defined.formula, own, move)
		const followed = stays ? defined.formula : moved(defined.formula, own, move)
		const formula = builtIn && followed.includes("#REF!") ? defined.formula : followed
		const next = formula === defined.formula ? defined : nameWithFormula(defined, formula)

		if (next === null) return { refused: { reason: "structureLocked", detail: "definedNames" } }

		after.push(next)
	}

	const names = after.some((defined, i) => defined !== before[i]) ? { before, after } : null

	const repoints: Repoint[] = []
	const clock = slicing === undefined ? undefined : sliceClock(slicing)

	for (const entry of workbook.sheets) {
		const model = entry.model as XlsxSheetModel | null

		if (model === null) continue

		const store = model.store as SheetStore
		const formulas = store.formulas
		const own = entry.id === cut.sheet

		for (const block of store.blocks) {
			if (block.formulas === null) continue

			// A block at a time: calls wait in the session's order, so the store does not change meanwhile.
			if (clock?.due === true) await clock.pause()

			for (let i = 0; i < block.rowCount; i++) {
				const row = block.firstRow + (block.rows[i] ?? 0)

				for (let k = block.rowStarts[i] ?? 0; k < (block.rowStarts[i + 1] ?? 0); k++) {
					const id = block.formulas[k] ?? -1

					if (id < 0) continue

					const col = block.cols[k] ?? 0

					// Cleared by the cut, or written over by the paste.
					if (own && inside(source, row, col)) continue
					if (entry.id === sheet && inside(destination, row, col)) continue

					const kind = formulas.kind(id)

					if (kind === FormulaKind.DATA_TABLE) {
						const formula = formulas.formula(id)

						for (const input of [formula.r1, formula.r2]) {
							const cell = input === undefined ? null : parseRef(input)

							if (
								cell !== null &&
								((own && inside(source, cell.startRow, cell.startCol)) ||
									(entry.id === sheet && inside(destination, cell.startRow, cell.startCol)))
							)
								return { refused: { reason: "structureLocked", detail: "dataTable" } }
						}

						continue
					}

					const text = document.formulaText(model, id, row, col)

					if (!mayMeet(text, entry.name, move)) continue

					const next = moved(text, entry.name, move)

					if (next === text) continue

					// As many cells as one edit writes.
					if (repoints.length === SHEET_MAX_EDIT_CELLS) return { refused: { reason: "tooLarge" } }

					repoints.push({ sheet: entry.id, row, col, text: next, master: kind === FormulaKind.SHARED_MASTER })
				}
			}
		}
	}

	const parts = await planMove(workbook, move, slicing)

	return parts.ok ? { cells, repoints, names, parts: parts.plan } : { refused: parts.refusal }
}

// Clears the cut's cells (a shared formula's master unshared first, so its children keep their formulas) and
// moves the references into them, logged into the paste's step; sections and parts with them.
function applyCut(document: XlsxDocument, cut: XlsxClip, plan: CutPlan, log: CellLog, changes: SheetChangeSink): void {
	const source = document.model(cut.sheet)

	if (source === null) return

	for (const { row, col } of plan.cells) {
		const formula = document.state(cut.sheet, row, col).formula

		if (formula >= 0 && source.store.formulas.kind(formula) === FormulaKind.SHARED_MASTER) unshare(document, cut.sheet, row, col, log)
	}

	for (const repoint of plan.repoints) if (repoint.master) unshare(document, repoint.sheet, repoint.row, repoint.col, log)

	const before = document.statesBefore(cut.sheet)

	for (const { row, col } of plan.cells) log.touch(cut.sheet, row, col, () => before(row, col), true)

	document.writeCells(
		cut.sheet,
		plan.cells.map(({ row, col }) => ({ row, col, state: ABSENT }))
	)

	for (const repoint of plan.repoints) {
		const model = document.model(repoint.sheet)
		const state = document.state(repoint.sheet, repoint.row, repoint.col)

		if (model === null || state.formula < 0) continue

		const formulas = model.store.formulas
		const before = formulas.formula(state.formula)
		// An array keeps its range; anything else becomes a formula of its own.
		const formula = formulas.add(
			before.kind === FormulaKind.ARRAY
				? { ...before, text: repoint.text }
				: { kind: FormulaKind.NORMAL, text: repoint.text, sharedIndex: -1, ref: null, flags: 0, cellMetadata: -1 }
		)

		log.touch(repoint.sheet, repoint.row, repoint.col, () => state, true)
		document.write(repoint.sheet, repoint.row, repoint.col, { ...state, formula })
	}

	plan.parts.apply()

	if (plan.names !== null) setNames(document, plan.names.after, log, changes)

	changes.content(cut.sheet, cut.grid.range)
}

// A paste's text: its own, else (none sent) the held copy's when `clipId` names it, which is then pasted as its own.
export function pastedText(document: XlsxDocument, clipId: number | undefined, text: string | undefined): string {
	if (text !== undefined) return text

	const held = document.clip

	return held !== null && clipId === held.id ? held.grid.tsv : ""
}

// The session's latest copy when `clipId` names it, `text` is still its text and the sheet it came from is still there.
export function ownClip(document: XlsxDocument, clipId: number | undefined, text: string): XlsxClip | null {
	const held = document.clip

	return held !== null &&
		clipId === held.id &&
		lineEnds(text) === lineEnds(held.grid.tsv) &&
		document.workbook.sheet(held.sheet) !== undefined
		? held
		: null
}

export const NO_ROWS: readonly RowSpan[] = []

// The rows a paste repeated down an area leaves out: while the sheet is filtered and the pasted block is one row
// (`tileRows`, read only then), the hidden ones, as Excel fills a filtered selection's visible cells only; none
// otherwise, a taller block landing on consecutive rows.
export function repeatSkips(document: XlsxDocument, model: XlsxSheetModel, tileRows: () => number): readonly RowSpan[] {
	const hidden = filteredOutRows(document, model)

	return hidden.length > 0 && tileRows() === 1 ? hidden : NO_ROWS
}

// A values paste of `clip`: its values in full (numbers and formulas' results, in the file's own syntax), its other
// entries but formulas (quoted text), else what the cells show; never a cut.
function valuesGrid(clip: XlsxClip): GridClip {
	const inputs = new Map<number, string>()

	for (const [offset, input] of clip.grid.inputs) if (!input.startsWith("=")) inputs.set(offset, input)

	for (const [offset, value] of clip.values)
		inputs.set(
			offset,
			typeof value === "string" ? `'${value}` : typeof value === "boolean" ? (value ? "TRUE" : "FALSE") : String(value)
		)

	return { ...clip.grid, cut: false, inputs }
}

// The cells an array entered at `row`, `col` fills.
export function arrayRange(row: number, col: number, array: { readonly rows: number; readonly cols: number }): SheetRange {
	return { startRow: row, startCol: col, endRow: row + array.rows - 1, endCol: col + array.cols - 1 }
}

export interface PastedArrays {
	// The offsets of the cells pasted empty: an array pasted with them fills them.
	readonly filled: ReadonlySet<number>
	// The arrays pasted as Ctrl+Shift+Enter formulas, by their first cell's offset.
	readonly blocks: ReadonlyMap<number, ClipArray>
}

export const NO_ARRAYS: PastedArrays = { filled: new Set(), blocks: new Map() }

// How a paste of the clip's formulas takes its arrays: those the engine calculates fill their cells again, where their
// results would stand in their way (#SPILL!); another keeps the results beside its formula, which may be all there is
// of them once its own cell changed.
export async function pastedArrays(document: XlsxDocument, clip: XlsxClip, changes: SheetChangeSink): Promise<PastedArrays> {
	if (clip.arrays.length === 0) return NO_ARRAYS

	await document.engineBeforeRows(changes)

	const filled = new Set<number>()
	const blocks = new Map<number, ClipArray>()

	if (document.engine === null) return NO_ARRAYS

	const model = document.model(clip.sheet)
	const missing = missingReads(document)

	for (const array of clip.arrays) {
		const clipRow = cellKeyRow(array.offset)
		const row = clip.grid.sourceRows?.[clipRow] ?? clip.grid.range.startRow + clipRow
		const col = clip.grid.range.startCol + cellKeyCol(array.offset)

		const { formula } = document.state(clip.sheet, row, col)
		// Judged again by the engine while the copied cell still holds the formula.
		const held =
			model !== null && formula >= 0 && document.formulaText(model, formula, row, col) === array.formula
				? (document.cellView(clip.sheet, row, col).flags & CellFlag.CACHED) !== 0
				: array.held

		if (held || (await missing(array.formula))) continue

		for (const offset of array.results) filled.add(offset)

		if (array.block) blocks.set(array.offset, array)
	}

	return { filled, blocks }
}

// The part of each repeat a paste of the clip writes: of whole columns (rows), as many rows (columns) as the copy or
// the sheet it lands on uses, whose old cells it empties.
export function writtenPart(clip: XlsxClip, store: SheetStore, at: { readonly row: number; readonly col: number }) {
	const { range } = clip.grid
	const rows = clipRows(clip.grid)
	const cols = range.endCol - range.startCol + 1

	return {
		rows:
			range.startRow === 0 && range.endRow === SHEET_MAX_ROWS - 1
				? Math.min(rows, Math.max(clip.used.rows, store.rowExtent - at.row))
				: rows,
		cols:
			range.startCol === 0 && range.endCol === SHEET_MAX_COLS - 1
				? Math.min(cols, Math.max(clip.used.cols, store.colExtent - at.col))
				: cols
	}
}

// The sheet row a clip's row was copied from.
export function sourceRowOf(held: XlsxClip, clipRow: number): number {
	return held.grid.sourceRows?.[clipRow] ?? held.grid.range.startRow + clipRow
}

// What whole rows or columns copied show past their cells, pasted whole on `range`: each column's own format, alike ones
// as one range; each row's, or for a row without one what its cells show through the copied sheet's columns, so that it
// stays without one where the columns it lands on show the same. A whole sheet starts plain, which clears the formats of
// the rows there, and takes its columns' formats, then those of its rows. Whole columns and sheets bring the runs of
// formatted empty cells an OpenDocument sheet keeps apart from both.
export function axisFormats(
	held: XlsxClip,
	range: SheetRange,
	clipCell: (row: number, col: number) => CellPosition,
	skipped: readonly RowSpan[]
): FormatPlanEntry[] {
	const whole = wholeAxis(range)

	// Cells repeated to the sheet's edge, or a whole sheet's visible rows, are pasted cell by cell alone.
	if (whole === null || wholeAxis(held.grid.range) !== whole) return []

	const { axes } = held

	if (whole === "rows") {
		const rows: number[] = []

		for (let row = range.startRow; row <= range.endRow; row++) if (!rowHidden(skipped, row)) rows.push(row)

		return rows.length === 0
			? []
			: [
					{
						range,
						patch: (_xf, row, col) => axes.cell(cellKey(clipCell(row, range.startCol).row, col - range.startCol)),
						lines: { rows, splits: row => axes.edges(clipCell(row, range.startCol).row, range.startCol) }
					}
				]
	}

	const out: FormatPlanEntry[] = whole === "all" ? [{ range, patch: () => 0 }] : []
	let start = range.startCol
	let style = axes.column(clipCell(range.startRow, start).col)

	for (let col = start + 1; col <= range.endCol + 1; col++) {
		const next = col > range.endCol ? -1 : axes.column(clipCell(range.startRow, col).col)

		if (next === style) continue

		const own = style

		out.push({ range: { ...range, startCol: start, endCol: col - 1 }, patch: () => own })
		start = col
		style = next
	}

	if (whole === "all" && axes.rows.size > 0) {
		// The whole sheet lands on itself: each row on its own.
		const rows = [...axes.rows.keys()].sort((a, b) => a - b)

		out.push({
			range: { ...range, startRow: rows[0] ?? 0, endRow: rows[rows.length - 1] ?? 0 },
			patch: (_xf, row) => axes.rows.get(row) ?? 0,
			lines: { rows }
		})
	}

	// Over those formats, the runs of empty cells with others.
	if (axes.runs !== undefined) {
		const cols: number[] = []
		const width = held.grid.range.endCol - held.grid.range.startCol + 1

		for (let col = range.startCol; col <= range.endCol; col += width) cols.push(col)

		out.push({ range, patch: xf => xf, runs: { from: axes.runs, range: held.grid.range, cols } })
	}

	return out
}

// The format axisFormats gave the cell a copied one at `cell` is pasted on, where whole ones are pasted.
export function axisGiven(held: XlsxClip, cell: CellPosition): number {
	const whole = wholeAxis(held.grid.range)

	if (whole === "rows") return held.axes.cell(cellKey(cell.row, cell.col))

	return (whole === "all" ? held.axes.rows.get(cell.row) : undefined) ?? held.axes.column(cell.col)
}

// clipboard.paste: the session's own copy when `clip` names it and the text is still its text, else the text read
// as tab-separated values. `values` pastes the copy's values alone (Paste Values): no formats, formulas or markup, and
// a cut is a copy. Repeated over the paste area `area` as pasteRepeats says, each copy with its own formats and markup.
export async function pasteCells(
	document: XlsxDocument,
	sheet: SheetId,
	at: { readonly row: number; readonly col: number },
	text: string,
	clipId: number | undefined,
	changes: SheetChangeSink,
	slicing?: Slicing,
	values = false,
	area?: SheetRange
): Promise<SheetHandled> {
	// The session's own copy, while the sheet it came from is there (a cut whose sheet went is a cut no more).
	return pasteClip(document, sheet, at, text, ownClip(document, clipId, text), changes, slicing, values, area, true)
}

// A paste of `held` (a clip, or null for text alone). `latest`: `held` is the session's latest copy, which a pasted
// cut then names where its cells went; a drag's own clip (cells.move) is held nowhere.
export async function pasteClip(
	document: XlsxDocument,
	sheet: SheetId,
	at: { readonly row: number; readonly col: number },
	text: string,
	held: XlsxClip | null,
	changes: SheetChangeSink,
	slicing: Slicing | undefined,
	values: boolean,
	area: SheetRange | undefined,
	latest: boolean
): Promise<SheetHandled> {
	const grid = held === null ? null : values ? valuesGrid(held) : held.grid
	// What the paste carries beyond entries: none for values.
	const own = values ? null : held
	const target = document.workbook.sheet(sheet)

	if (target === undefined) return { refused: { reason: "tooLarge" } }

	// The paste area's merges: a copy that would cut through one is pasted once.
	const model = await document.ready(sheet)
	const cut = own?.grid.cut === true ? own : null
	const block = pastedCells(
		text,
		grid,
		at,
		target.name,
		SHEET_MAX_EDIT_CELLS,
		area,
		area === undefined ? undefined : model.merges,
		held === null ? undefined : writtenPart(held, model.store as SheetStore, at)
	)

	if (block === null || at.row + block.rows > SHEET_MAX_ROWS || at.col + block.cols > SHEET_MAX_COLS)
		return { refused: { reason: "tooLarge" } }

	const range = { startRow: at.row, startCol: at.col, endRow: at.row + block.rows - 1, endCol: at.col + block.cols - 1 }
	// A pasted cell's offset in the clip (the same in every copy of it).
	const heldRows = grid === null ? 1 : clipRows(grid)
	const clipCols = grid === null ? 1 : grid.range.endCol - grid.range.startCol + 1
	const offsetOf = (cell: { readonly row: number; readonly col: number }): number =>
		cellKey((cell.row - at.row) % heldRows, (cell.col - at.col) % clipCols)
	// One row repeated down a filtered area lands on its visible rows only, as Excel pastes it.
	const skipped = block.rows > 1 ? repeatSkips(document, model, () => (grid === null ? parseTsv(text).length : heldRows)) : NO_ROWS
	// Whole columns or rows bring their own formats, on a protected sheet those of the cells written alone.
	const axes =
		own === null || model.protection !== null
			? []
			: axisFormats(own, range, (row, col) => ({ row: (row - at.row) % heldRows, col: (col - at.col) % clipCols }), skipped)

	// A cut moves what refers to its cells, though none of them holds anything.
	if (block.cells.length === 0 && cut === null && axes.length === 0) return null

	const cells = skipped.length === 0 ? block.cells : block.cells.filter(cell => !rowHidden(skipped, cell.row))
	const styles = own === null ? undefined : Int32Array.from(cells, cell => clipStyle(own, offsetOf(cell)))
	const store = model.store as SheetStore
	// A values paste's own entries are in the file's own syntax; what the cells show is read in the session's locale.
	const canonical = values && grid !== null ? Uint8Array.from(cells, cell => (grid.inputs.has(offsetOf(cell)) ? 1 : 0)) : undefined
	const plan = cut === null ? null : await planCut(document, cut, sheet, range, slicing)

	if (plan !== null && "refused" in plan) return plan

	const { filled, blocks } = own === null ? NO_ARRAYS : await pastedArrays(document, own, changes)
	// Cells of this clip that hold markup the model does not carry their source cells (the writer keeps that markup).
	const origins =
		own === null || own.sources.size === 0
			? undefined
			: Float64Array.from(cells, cell => {
					const offset = offsetOf(cell)
					const source = filled.has(offset) ? undefined : own.sources.get(offset)

					return source === undefined ? -1 : store.carry(source)
				})
	// Numbers as they are: an entry shows a date to the second.
	const numbers =
		own === null
			? undefined
			: Float64Array.from(cells, cell => {
					const offset = offsetOf(cell)
					const value = filled.has(offset) ? undefined : own.values.get(offset)

					return typeof value === "number" && own.grid.inputs.get(offset)?.startsWith("=") !== true ? value : Number.NaN
				})
	const entered = new Map<number, SheetRange>()

	if (blocks.size > 0)
		cells.forEach((cell, i) => {
			const array = blocks.get(offsetOf(cell))

			if (array !== undefined) entered.set(i, arrayRange(cell.row, cell.col, array))
		})

	const inputs: CellInputs = {
		rows: Uint32Array.from(cells, cell => cell.row),
		cols: Uint32Array.from(cells, cell => cell.col),
		inputs: filled.size === 0 ? cells.map(cell => cell.input) : cells.map(cell => (filled.has(offsetOf(cell)) ? "" : cell.input)),
		...(styles !== undefined && { styles }),
		...(origins !== undefined && { origins }),
		...(canonical !== undefined && { canonical }),
		...(numbers !== undefined && { numbers }),
		...(own !== null && own.literal.size > 0 && { literal: Uint8Array.from(cells, cell => (own.literal.has(offsetOf(cell)) ? 1 : 0)) }),
		...(entered.size > 0 && { arrays: entered }),
		...(cut !== null && cut.sheet === sheet && { cleared: cut.grid.range }),
		...(plan !== null && { merges: plan.parts.merges })
	}

	const write = async (): Promise<SheetHandled> => {
		const handled = await setCells(
			document,
			sheet,
			inputs,
			changes,
			cut === null || plan === null ? undefined : log => applyCut(document, cut, plan, log, changes),
			slicing
		)

		if (handled === null || "refused" in handled) return handled

		const move = {}

		if (cut !== null) document.cellsLeft(cut.sheet, cut.grid.range, move)
		if (latest && cut !== null && block.clip !== null) document.placeCopy({ ...cut, sheet, grid: block.clip })

		if (cut === null || plan === null) return handled

		const { parts, names } = plan

		return {
			bytes: handled.bytes,
			// The cells first: what the names give the engine is compared with them (syncEngine, not storing).
			undo: async sink => {
				parts.revert()
				await handled.undo(sink)

				if (names !== null) setNames(document, names.before, null, sink)

				document.cellsLeft(sheet, range, move)
			},
			redo: async sink => {
				parts.apply()
				await handled.redo(sink)

				if (names !== null) setNames(document, names.after, null, sink)

				document.cellsLeft(cut.sheet, cut.grid.range, move)
			}
		}
	}

	const pasted = await formattedFirst(document, sheet, axes, changes, slicing, write)

	if (pasted !== null && !("refused" in pasted)) changes.select(sheet, { activeRow: at.row, activeCol: at.col, ranges: [range] })

	return pasted
}

// A paste's cells written over the formats its whole rows or columns bring (axisFormats), as one step. Where those
// would write more cells than an edit may, the cells are pasted alone.
export async function formattedFirst(
	document: XlsxDocument,
	sheet: SheetId,
	axes: readonly FormatPlanEntry[],
	changes: SheetChangeSink,
	slicing: Slicing | undefined,
	write: () => Promise<SheetHandled>
): Promise<SheetHandled> {
	if (axes.length === 0) return write()

	const formatted = await formatPlan(document, sheet, axes, changes, slicing)

	if (formatted !== null && "refused" in formatted)
		return formatted.refused.reason === "tooLarge" ? ((await write()) ?? formatted) : formatted

	const steps = new Steps()
	const refusal = (await steps.add(formatted, changes)) ?? (await steps.add(await write(), changes))

	return refusal === null ? steps.step() : { refused: refusal }
}

// --- HTML ---

// A number past a double is copied as the error it is shown as.
function copiedNumber(value: number): ClipValue {
	return Number.isFinite(value) ? { kind: "number", value } : { kind: "typed", text: "#NUM!" }
}

function copiedValue(document: XlsxDocument, model: XlsxSheetModel, sheet: SheetId, row: number, col: number, text: string): ClipValue {
	const state = document.state(sheet, row, col)

	if (state.formula >= 0 && state.shown !== undefined) {
		const value = state.shown.value

		if (state.shown.error || value === null) return text === "" ? { kind: "empty" } : { kind: "typed", text }

		return typeof value === "number"
			? copiedNumber(value)
			: typeof value === "boolean"
				? { kind: "boolean", value }
				: { kind: "text", text: value }
	}

	switch (state.kind) {
		case CellKind.NUMBER:
			return copiedNumber(state.value)
		case CellKind.BOOLEAN:
			return { kind: "boolean", value: state.value !== 0 }
		case CellKind.SHARED_STRING:
		case CellKind.INLINE_STRING:
		case CellKind.FORMULA_STRING:
			return { kind: "text", text: document.stringOf(model, state.kind, state.value) }
		default:
			return text === "" ? { kind: "empty" } : { kind: "typed", text }
	}
}

// A range as clipboard HTML (html.ts): what each cell shows, its value, formula and format. Null past
// MAX_HTML_COPY_CELLS or MAX_HTML_COPY_LENGTH.
export async function copyHtml(
	document: XlsxDocument,
	sheet: SheetId,
	range: SheetRange,
	cut = false
): Promise<SheetQueryResult<"copyHtml">> {
	const rows = range.endRow - range.startRow + 1
	const cols = range.endCol - range.startCol + 1

	if (rows <= 0 || cols <= 0 || rows * cols > MAX_HTML_COPY_CELLS || document.workbook.sheet(sheet) === undefined) return { html: null }

	const model = await document.ready(sheet)
	const store = model.store as SheetStore
	const cells = new Map<number, ClipOutCell>()
	const anchors: ArrayAnchor[] = []
	// The rows copyCells takes, so the HTML and the text hold the same cells.
	const { runs, sourceRows } = copiedRows(document, model, range, !cut)

	forEachCopied(store, runs, (row, col, slot, clipRow) => {
		const view = document.cellView(sheet, row, col)
		const formula = store.formula(slot)
		const anchor = (view.flags & CellFlag.FORMULA_HIDDEN) === 0 ? anchorAt(document, model, slot, row, col, view.flags) : null

		if (anchor?.held === false) anchors.push(anchor)

		const text =
			formula < 0 || (view.flags & CellFlag.FORMULA_HIDDEN) !== 0 || store.formulas.kind(formula) === FormulaKind.DATA_TABLE
				? null
				: document.formulaText(model, formula, row, col)

		cells.set(cellKey(clipRow, col - range.startCol), {
			text: view.text,
			value: copiedValue(document, model, sheet, row, col, view.text),
			// In the file's own syntax, whatever the session's locale shows (a paste reads it so).
			formula: text === null ? null : `=${text}`,
			ordinary: text !== null && document.shownFormulaText(model, formula, row, col) !== shownFormula(text),
			style: document.styles.renderStyle(view.xf),
			numFmt: document.styles.numFmtCode(view.xf)
		})
	})

	for (const array of copiedArrays(store, { range, ...(sourceRows !== undefined && { sourceRows }) }, anchors)) {
		const out = cells.get(array.offset)

		if (array.block && out !== undefined) cells.set(array.offset, { ...out, array: { rows: array.rows, cols: array.cols } })

		for (const offset of array.results) {
			const result = cells.get(offset)

			if (result !== undefined)
				cells.set(offset, {
					...result,
					resultOf: { up: cellKeyRow(offset) - cellKeyRow(array.offset), left: cellKeyCol(offset) - cellKeyCol(array.offset) }
				})
		}
	}

	return {
		html: clipboardHtml(
			sourceRows?.length ?? rows,
			cols,
			{ row: range.startRow, col: range.startCol },
			(row, col) => cells.get(cellKey(row, col)) ?? null,
			MAX_HTML_COPY_LENGTH,
			sourceRows
		)
	}
}

// Whether a pasted cell's entry is in the file's own syntax (a formula, a value the HTML says exactly) rather than text
// typed in the session's locale.
function canonicalInput(cell: ClipCell): boolean {
	return cell.formula !== null || (cell.value.kind !== "typed" && cell.value.kind !== "empty")
}

function errorText(text: string): boolean {
	return text.startsWith("#") && readEntry(text, false, false).type === "error"
}

// Whether a pasted cell's entry is no text in the Text format either: a formula, or a value of another kind.
function literalInput(cell: ClipCell): boolean {
	const { value } = cell

	return cell.formula !== null || value.kind === "number" || value.kind === "boolean" || (value.kind === "typed" && errorText(value.text))
}

// The cells of a pasted table, a formula calling a function neither this app nor Excel has (Google Sheets' QUERY,
// ARRAYFORMULA) left out where the table says its result: it could only show #NAME?.
function knownFormulas(document: XlsxDocument, cells: readonly ClipCell[]): readonly ClipCell[] {
	if (!cells.some(cell => cell.formula !== null)) return cells

	const { workbook } = document
	const names = new Set(workbook.definedNames.map(defined => defined.name.toUpperCase()))
	const known = (name: string): boolean =>
		sheetFunction(name) !== undefined ||
		engineSpelledName(name) !== undefined ||
		names.has(name.toUpperCase()) ||
		(workbook.format === "ods" && isOpenDocumentCall(name))

	return cells.map(cell =>
		cell.formula !== null &&
		cell.value.kind !== "typed" &&
		cell.value.kind !== "empty" &&
		callsUnknown(cell.formula.text.slice(1), known)
			? { ...cell, formula: null }
			: cell
	)
}

// The arrays of a pasted table (copyHtml's marks) whose formula it keeps: the cells they fill, pasted empty, and those
// entered with Ctrl+Shift+Enter, by cell. One whose marks do not add up spills; one not calculated here keeps the
// results beside its formula.
async function tableArrays(
	document: XlsxDocument,
	cells: readonly ClipCell[],
	changes: SheetChangeSink
): Promise<{ filled: ReadonlySet<ClipCell>; blocks: ReadonlyMap<ClipCell, ClipArraySize> }> {
	const formulas = new Map<number, ClipCell>()
	const results = new Map<number, ClipCell[]>()

	for (const cell of cells) {
		if (cell.formula !== null) formulas.set(cellKey(cell.row, cell.col), cell)
		else if (cell.resultOf !== undefined && cell.resultOf.row >= 0 && cell.resultOf.col >= 0) {
			const key = cellKey(cell.resultOf.row, cell.resultOf.col)
			const found = results.get(key)

			if (found === undefined) results.set(key, [cell])
			else found.push(cell)
		}
	}

	const filled = new Set<ClipCell>()
	const blocks = new Map<ClipCell, ClipArraySize>()
	const arrays = [...formulas].filter(([key, anchor]) => anchor.array !== undefined || results.has(key))

	if (arrays.length === 0) return { filled, blocks }

	// As a write of formulas does (writeEntries): a workbook without any has no engine yet.
	if (document.engine === null && document.allReady) {
		await document.loadTables()
		await document.buildEngineSliced(changes, document.hostClock())
	}

	if (document.engine === null) return { filled, blocks }

	const missing = missingReads(document)

	for (const [key, anchor] of arrays) {
		const own = results.get(key) ?? []
		const { array } = anchor

		if (await missing(anchor.formula?.text.slice(1) ?? "")) continue

		for (const cell of own) filled.add(cell)

		if (
			array !== undefined &&
			array.rows * array.cols === own.length + 1 &&
			own.every(
				cell =>
					cell.row < anchor.row + array.rows &&
					cell.col < anchor.col + array.cols &&
					cell.row >= anchor.row &&
					cell.col >= anchor.col
			)
		)
			blocks.set(anchor, array)
	}

	return { filled, blocks }
}

// The entry a pasted cell is typed as at `row`, `col`: its formula moved there, else its value as this app reads it
// back exactly (text as text, numbers in full).
function pastedInput(cell: ClipCell, row: number, col: number): string {
	const formula = cell.formula

	if (formula !== null) {
		const text = formula.text.slice(1)

		return formula.kind === "r1c1"
			? `=${r1c1ToA1(text, row, col)}`
			: `=${formulaTranslator(text)(row - formula.row, col - formula.col)}`
	}

	const value = cell.value

	switch (value.kind) {
		case "typed":
			// Text formatted as Text stays text; an error is one in any format.
			return cell.format?.numFmt === "@" && !errorText(value.text) ? `'${value.text}` : value.text
		case "text":
			return `'${value.text}`
		case "number":
			return String(value.value)
		case "boolean":
			return value.value ? "TRUE" : "FALSE"
		case "empty":
			return ""
	}
}

// The cell format a pasted cell takes: the workbook's default with the HTML's format (and borders), plus the number
// format its entry implies when the HTML names none (a date typed as text). -1 for the format typing gives, when the
// table says nothing of formats at all. Each distinct format is made once.
function pastedXf(
	document: XlsxDocument,
	cell: ClipCell,
	input: string,
	formatted: boolean,
	made: Map<string, number>,
	year: number
): number {
	if (!formatted) return -1

	const implied =
		cell.format?.numFmt === undefined && cell.formula === null
			? readEntry(input, false, document.dateBase, canonicalInput(cell) ? undefined : document.settings.locale, year)
			: null
	const format =
		implied?.type === "number" && implied.format !== undefined ? { ...cell.format, numFmt: implied.format } : (cell.format ?? {})
	const key = JSON.stringify([format, cell.borders])
	let xf = made.get(key)

	if (xf === undefined) {
		xf = patchXf(document, 0, format)
		xf = cell.borders === null ? xf : borderedXf(document, xf, cell.borders)
		made.set(key, xf)
	}

	return xf
}

function borderedXf(document: XlsxDocument, index: number, borders: ClipBorders): number {
	const styles = document.workbook.styles
	const xf = styles.cellXfs[index] ?? styles.cellXfs[0]

	if (xf === undefined) return index

	const border = changedBorder(styles.borders[xf.borderId] ?? {}, borders)

	return appendXf(document, { ...xf, borderId: styles.appendBorder(border), flags: xf.flags | XfApply.BORDER })
}

// clipboard.pasteHtml: the session's own copy when `clip` names it and the text is still its text; else the HTML's
// first table, its values, formulas and formats (html.ts); else the text as tab-separated values. Repeated over the
// paste area `area` as pasteRepeats says, each copy's formulas moved to where it lands.
export async function pasteHtml(
	document: XlsxDocument,
	sheet: SheetId,
	at: { readonly row: number; readonly col: number },
	html: string,
	text: string,
	clipId: number | undefined,
	changes: SheetChangeSink,
	slicing?: Slicing,
	area?: SheetRange
): Promise<SheetHandled> {
	if (ownClip(document, clipId, text) !== null) return pasteCells(document, sheet, at, text, clipId, changes, slicing, false, area)

	const table = parseClipboardHtml(html, SHEET_MAX_EDIT_CELLS)

	if (table === "tooLarge") return { refused: { reason: "tooLarge" } }
	if (table === null) return pasteCells(document, sheet, at, text, clipId, changes, slicing, false, area)
	if (at.row + table.rows > SHEET_MAX_ROWS || at.col + table.cols > SHEET_MAX_COLS) return { refused: { reason: "tooLarge" } }

	const model = await document.ready(sheet)
	const { down, across } = pasteRepeats(table.rows, table.cols, at, area, model.merges)
	const copies = down * across

	if (table.cells.length * copies > SHEET_MAX_EDIT_CELLS) return { refused: { reason: "tooLarge" } }

	// One row repeated down a filtered area lands on its visible rows only (repeatSkips).
	const skipped = down > 1 ? repeatSkips(document, model, () => table.rows) : NO_ROWS
	const skips = (tileRow: number): boolean => skipped.length > 0 && rowHidden(skipped, at.row + tileRow)
	// The table's spans are merged where they land, as Excel pastes them; one that cannot be is a refusal up front.
	const merges: SheetRange[] = []

	for (let tileRow = 0; tileRow < down; tileRow++)
		for (let tileCol = 0; tileCol < across && !skips(tileRow); tileCol++) {
			const row = at.row + tileRow * table.rows
			const col = at.col + tileCol * table.cols

			for (const span of table.spans)
				merges.push({
					startRow: row + span.startRow,
					startCol: col + span.startCol,
					endRow: row + span.endRow,
					endCol: col + span.endCol
				})
		}

	const mergeRefused = merges.length === 0 ? null : await mergeRefusal(document, sheet, merges)

	if (mergeRefused !== null) return { refused: mergeRefused }

	const pasted = knownFormulas(document, table.cells)
	const { filled, blocks } = await tableArrays(document, pasted, changes)
	const formatted = pasted.some(cell => cell.format !== null || cell.borders !== null)
	const made = new Map<string, number>()
	const count = table.cells.length * copies
	const rows = new Uint32Array(count)
	const cols = new Uint32Array(count)
	const inputs: string[] = []
	const styles = new Int32Array(count)
	const canonical = new Uint8Array(count)
	const literal = new Uint8Array(count)
	const ordinary = new Uint8Array(count)
	const arrays = new Map<number, SheetRange>()
	const year = entryYear(document)
	let i = 0

	try {
		for (let tileRow = 0; tileRow < down; tileRow++)
			for (let tileCol = 0; tileCol < across && !skips(tileRow); tileCol++)
				for (const cell of pasted) {
					const row = at.row + tileRow * table.rows + cell.row
					const col = at.col + tileCol * table.cols + cell.col
					const input = filled.has(cell) ? "" : pastedInput(cell, row, col)
					const array = blocks.get(cell)

					if (array !== undefined) arrays.set(i, arrayRange(row, col, array))

					rows[i] = row
					cols[i] = col
					inputs.push(input)
					styles[i] = pastedXf(document, cell, input, formatted, made, year)
					canonical[i] = canonicalInput(cell) ? 1 : 0
					literal[i] = literalInput(cell) ? 1 : 0
					ordinary[i] = cell.ordinary === true ? 1 : 0
					i++
				}
	} catch (error) {
		if (error instanceof StyleLimitError) return { refused: { reason: "styleLimit" } }

		throw error
	}

	const written = {
		rows: rows.subarray(0, i),
		cols: cols.subarray(0, i),
		inputs,
		canonical: canonical.subarray(0, i),
		literal: literal.subarray(0, i),
		ordinary: ordinary.subarray(0, i),
		...(arrays.size > 0 && { arrays })
	}
	const handled = await setCells(
		document,
		sheet,
		formatted ? { ...written, styles: styles.subarray(0, i) } : written,
		changes,
		undefined,
		slicing
	)

	if (handled === null || "refused" in handled) return handled

	changes.select(sheet, {
		activeRow: at.row,
		activeCol: at.col,
		ranges: [{ startRow: at.row, startCol: at.col, endRow: at.row + table.rows * down - 1, endCol: at.col + table.cols * across - 1 }]
	})

	if (merges.length === 0) return handled

	// The cells the spans cover were pasted empty: the merge drops nothing.
	const merged = await mergeCells(document, sheet, merges, "merge", true, changes)

	if (merged === null) return handled

	// Refused past the check above (more formats than a workbook holds): the paste is taken back, so nothing changed.
	if ("refused" in merged) {
		await handled.undo(changes)

		return merged
	}

	return {
		bytes: handled.bytes + merged.bytes,
		undo: async sink => {
			await merged.undo(sink)
			await handled.undo(sink)
		},
		redo: async sink => {
			await handled.redo(sink)
			await merged.redo(sink)
		}
	}
}
