import { partKey } from "../../opc/partNames"
import {
	PIVOT_FUNCTIONS,
	PIVOT_TEXT_EN,
	columnCaptions,
	computePivot,
	dataFieldName,
	pivotTableBytes,
	sortedItems,
	type PivotCaptions,
	type PivotDataField,
	type PivotLayout,
	type PivotOutCell,
	type PivotOutput,
	type PivotTable,
	type PivotText
} from "../../sheet/pivot/compute"
import type { PivotSnapshot } from "../../sheet/formula/functions/pivotData"
import {
	SHEET_MAX_COLS,
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_ROWS,
	type SheetId,
	type SheetRange,
	type SheetRefusal
} from "../../sheet/protocol"
import { defineSheetFeature, type SheetChangeSink, type SheetEditStep, type SheetHandled } from "../../sheet/registry"
import { referenceText, sameSheet, singleReference } from "../../sheet/refs/formulaRefs"
import type { Slicing } from "../../slicing"
import { AnnotationWrites, freePartName, partFolder } from "../comments/parts"
import { sharedString, writeLogged } from "../edit/cells"
import type { XlsxDocument } from "../edit/document"
import { StyleLimitError, patchXf } from "../edit/format"
import { ABSENT, CellLog, type CellState } from "../edit/history"
import { addSheet } from "../edit/structure-basic"
import { BUILTIN_NUMBER_FORMATS } from "../model/styles"
import type { SheetStore } from "../model/store"
import { CellKind, type XlsxWorkbookModel } from "../model/types"
import { RefRefused } from "../refs/catalogue"
import { setPivotSourceRef, slicerSource } from "../refs/parts"
import { refState } from "../refs/state"
import { lastSegment } from "../refs/plan"
import { drawnSlicerCaches, parsedPart } from "../slicers/drawn"
import { SLICER_CACHE_TYPE, TIMELINE_CACHE_TYPE, readSlicerCache, type SlicerCacheRecord } from "../slicers/parts"
import { removeSlicerCaches } from "../slicers/unshown"
import { rootTag } from "../write/markup"
import { relationshipType } from "../write/namespaces"
import { boundPrefix } from "../write/workbook"
import {
	PIVOT_CACHE_TYPE,
	PIVOT_RECORDS_TYPE,
	PIVOT_TABLE_TYPE,
	cachePart,
	filteredTable,
	pageColumns,
	pivotArea,
	readPivotHead,
	recordsPart,
	refreshingCache,
	relativePath,
	relocatedTable,
	tablePart,
	takenCacheIds,
	withCache,
	withDateFilters,
	type PivotCacheField,
	type PivotDefinition,
	type PivotLocation
} from "./parts"
import {
	cacheRelation,
	gainedItems,
	keptCacheKeys,
	openPivot,
	othersHidden,
	partBytes,
	readSource,
	refreshedHidden,
	relationshipsOf,
	resolveSource,
	sheetTables,
	type Source
} from "./open"
import { loadPivotDirectory, pivotEntries, setPivotEntries, type PivotEntry } from "./directory"
import { onPivotsMoved, onPivotsRemoved, type PivotMove, type PivotRemoved } from "./moves"
import { PIVOT_LIST_ITEMS, type SheetPivotArea, type SheetPivotInfo, type SheetPivotLayout } from "./protocol"

// Pivot tables (ECMA-376 Part 1 §18.10): made from a range (pivot.create, on a new sheet or at a cell), laid out
// again from the field list (pivot.update: rows, columns, values, report filters, items filtered out, a new source),
// and refreshed from their source (pivot.refresh). Their cells are calculated here (sheet/pivot/compute.ts) and
// written as one edit with the parts; a refresh of a table this app does not write again changes only its location
// and asks its cache to be refreshed on load, keeping everything else it holds. Each sheet's tables are listed in its
// layout (pivots), read from their parts when the sheet is first opened.

// Excel puts a pivot table on a new sheet at A3, leaving room for report filters above it.
const NEW_SHEET_ROW = 2

function refused(refusal: SheetRefusal): { readonly refused: SheetRefusal } {
	return { refused: refusal }
}

// --- The sheets' tables ---

// The source the last edit laid a table out from, for the field list read after it. `before`: the state the edit ran on;
// `edited`: the one it made, null until the session has recorded it.
interface HeldSource {
	readonly part: string
	readonly source: Source
	readonly before: number
	readonly edited: number | null
}

class PivotIndex {
	private readonly sheets = new Map<SheetId, readonly SheetPivotArea[]>()
	private readonly loading = new Map<SheetId, Promise<readonly SheetPivotArea[]>>()
	// The field list's last answer, while nothing changed.
	cached: { readonly part: string; readonly edited: number; readonly info: SheetPivotInfo } | null = null
	private held: HeldSource | null = null

	hold(part: string, source: Source, before: number): void {
		this.held = { part, source, before, edited: null }
	}

	// What was read before may no longer be what the workbook holds.
	forget(): void {
		this.cached = null
		this.held = null
	}

	// The session shows the state `edited`, `ranges` changed since it last did: the source held is the one of the edit
	// that made that state, and goes with any other or when its cells changed too.
	shown(edited: number, ranges: ReadonlyMap<SheetId, readonly SheetRange[]>): void {
		const { held } = this

		if (held === null) return

		const { source } = held
		const made = held.edited ?? (edited === held.before ? null : edited)

		if ((made !== null && made !== edited) || ranges.get(source.sheet)?.some(range => overlaps(range, source.ref)) === true)
			this.held = null
		else this.held = { ...held, edited: made }
	}

	source(part: string, edited: number): Source | null {
		const { held } = this

		return held !== null && held.edited === edited && partKey(held.part) === partKey(part) ? held.source : null
	}

	get(sheet: SheetId): readonly SheetPivotArea[] | undefined {
		return this.sheets.get(sheet)
	}

	set(sheet: SheetId, areas: readonly SheetPivotArea[]): void {
		this.sheets.set(sheet, areas)
		this.loading.delete(sheet)
	}

	// Tables a structure edit moved (or its undo moved back).
	moved(sheet: SheetId, moves: readonly PivotMove[]): void {
		const areas = this.sheets.get(sheet)

		if (areas === undefined) return

		this.sheets.set(
			sheet,
			areas.map(entry => {
				const move = moves.find(candidate => partKey(candidate.part) === partKey(entry.part))

				return move === undefined ? entry : { ...entry, range: move.range, area: move.area }
			})
		)
	}

	// Tables a structure edit removed: returns what puts them back.
	removed(sheet: SheetId, tables: readonly PivotRemoved[]): () => void {
		const areas = this.sheets.get(sheet)
		const keys = new Set(tables.map(table => partKey(table.part)))

		this.forget()

		if (areas !== undefined)
			this.sheets.set(
				sheet,
				areas.filter(entry => !keys.has(partKey(entry.part)))
			)

		return () => {
			this.forget()

			if (areas !== undefined) {
				this.sheets.set(sheet, areas)

				return
			}

			// Read since the edit, without them: they are back.
			const read = this.sheets.get(sheet)

			if (read !== undefined)
				this.sheets.set(sheet, [
					...read,
					...tables
						.filter(table => !read.some(entry => partKey(entry.part) === partKey(table.part)))
						.map(({ part, name, range, area }) => ({ part, name, range, area }))
				])
		}
	}

	async load(document: XlsxDocument, sheet: SheetId): Promise<readonly SheetPivotArea[]> {
		const known = this.sheets.get(sheet)

		if (known !== undefined) return known

		let pending = this.loading.get(sheet)

		if (pending === undefined) {
			pending = readAreas(document, sheet)
			this.loading.set(sheet, pending)
		}

		const areas = await pending

		if (!this.sheets.has(sheet)) this.sheets.set(sheet, areas)

		return this.sheets.get(sheet) ?? areas
	}
}

const indexes = new WeakMap<XlsxWorkbookModel, PivotIndex>()

onPivotsMoved((workbook, sheet, moves) => indexes.get(workbook)?.moved(sheet, moves))
onPivotsRemoved((workbook, sheet, tables) => pivotIndex(workbook).removed(sheet, tables))

function pivotIndex(workbook: XlsxWorkbookModel): PivotIndex {
	let index = indexes.get(workbook)

	if (index === undefined) {
		index = new PivotIndex()
		indexes.set(workbook, index)
	}

	return index
}

// Reads a part's relationships into the part map's cache (an empty list for a part an edit adds), which the change
// log allocates new relationship ids against.
async function readRelationships(workbook: XlsxWorkbookModel, part: string): Promise<void> {
	try {
		await workbook.parts.relationships(part)
	} catch {
		// A part without relationships.
	}
}

async function readAreas(document: XlsxDocument, sheet: SheetId): Promise<readonly SheetPivotArea[]> {
	const areas: SheetPivotArea[] = []

	for (const part of await sheetTables(document, sheet)) {
		const bytes = await partBytes(document.workbook, part)
		const head = bytes === null ? null : readPivotHead(bytes)

		if (head !== null) areas.push({ part, name: head.name, range: head.location.ref, area: pivotArea(head.location) })
	}

	return areas
}

function sourceText(source: Pick<Source, "sheetName" | "ref" | "name">): string {
	if (source.name !== null) return source.name

	return referenceText(
		{
			kind: "cell",
			range: true,
			...source.ref,
			startRowAbs: true,
			startColAbs: true,
			endRowAbs: true,
			endColAbs: true
		},
		source.sheetName
	)
}

// --- Layouts ---

// The layout a command asks for, made sound: fields that exist, each in one area, captions unique.
function layoutOf(
	asked: SheetPivotLayout,
	table: PivotTable,
	compact: boolean,
	base: Partial<PivotLayout>,
	text: PivotText | undefined
): PivotLayout {
	const count = table.fields.length
	const used = new Set<number>()
	const take = (fields: readonly number[]): number[] =>
		fields.filter(field => {
			if (!Number.isInteger(field) || field < 0 || field >= count || used.has(field)) return false

			used.add(field)

			return true
		})
	const rows = take(asked.rows)
	const cols = take(asked.cols)
	const filters = take(asked.filters)
	// A data field is not named as a field of the source.
	const taken = new Set(table.fields.map(field => field.name.toLowerCase()))
	const values: PivotDataField[] = []

	for (const value of asked.values) {
		if (!Number.isInteger(value.field) || value.field < 0 || value.field >= count || !PIVOT_FUNCTIONS.includes(value.fn)) continue

		// Kept as given: a trailing space ("Sales ") is how a data field shows its field's own name.
		const wanted = value.name
		const name =
			wanted !== undefined && wanted.trim() !== "" && !taken.has(wanted.toLowerCase())
				? wanted
				: dataFieldName(value.fn, table.fields[value.field]?.name ?? "", taken, text)

		taken.add(name.toLowerCase())
		values.push({ field: value.field, fn: value.fn, name })
	}

	const hidden = new Map<number, Set<string>>()

	for (const entry of asked.hidden) if (used.has(entry.field) && entry.keys.length > 0) hidden.set(entry.field, new Set(entry.keys))

	return {
		rows,
		cols,
		values,
		filters,
		hidden,
		compact: asked.compact ?? compact,
		rowGrandTotals: base.rowGrandTotals ?? true,
		colGrandTotals: base.colGrandTotals ?? true,
		noSubtotals: new Set([...(base.noSubtotals ?? [])].filter(field => field < count)),
		...(base.captions !== undefined && { captions: base.captions }),
		...(base.fieldCaptions !== undefined && {
			fieldCaptions: new Map([...base.fieldCaptions].filter(([field]) => field < count))
		})
	}
}

// A field's name as compared: trimmed and in any case, as a cache keeps a header's spaces that the source read here drops.
function fieldKey(name: string): string {
	return name.trim().toLowerCase()
}

// Where each field of `from` is in `to`, by its name; -1 for one it lacks. `renamed`: a field whose name is gone is the one
// in its place under a new name, when there are as many fields as before.
function fieldPlaces(from: readonly string[], to: readonly string[], renamed: boolean): readonly number[] {
	const before = from.map(fieldKey)
	const after = to.map(fieldKey)

	if (before.length === after.length && before.every((name, field) => name === after[field])) return before.map((_, field) => field)

	return before.map((name, field) => {
		const found = after.indexOf(name)

		return found < 0 && renamed && before.length === after.length && !before.includes(after[field] ?? "") ? field : found
	})
}

// A table's own field settings over another source's fields: each field at its place there, those it lacks left out.
function placedBase(layout: PivotLayout, places: readonly number[]): PivotLayout {
	const place = (field: number): number => places[field] ?? -1

	return {
		...layout,
		noSubtotals: new Set([...layout.noSubtotals].map(place).filter(field => field >= 0)),
		fieldCaptions: new Map(
			[...(layout.fieldCaptions ?? [])].flatMap(([field, caption]) => (place(field) < 0 ? [] : ([[place(field), caption]] as const)))
		)
	}
}

// A layout over another source's fields: each field at its place there, those it lacks left out.
function placedLayout<T extends SheetPivotLayout>(layout: T, places: readonly number[]): T {
	const place = (field: number): number => places[field] ?? -1
	const placed = (fields: readonly number[]): number[] => fields.map(place).filter(field => field >= 0)

	return {
		...layout,
		rows: placed(layout.rows),
		cols: placed(layout.cols),
		filters: placed(layout.filters),
		values: layout.values.flatMap(value => (place(value.field) < 0 ? [] : [{ ...value, field: place(value.field) }])),
		hidden: layout.hidden.flatMap(entry => (place(entry.field) < 0 ? [] : [{ ...entry, field: place(entry.field) }]))
	}
}

// The field names a table's field list indexes: its source's as they now are, else (it cannot be read) its cache's.
function listedNames(definition: PivotDefinition, source: Source | SheetRefusal): readonly string[] {
	return "reason" in source ? definition.fieldNames : source.table.fields.map(field => field.name)
}

// Whether a source read before an edit wrote `covered` on `sheet` reads the same after it: its cells are no formulas'
// results and the edit neither wrote in the range asked for nor may have moved where the sheet's columns end, which cuts it.
function readsSame(document: XlsxDocument, source: Source, asked: SheetRange, sheet: SheetId, covered: readonly SheetRange[]): boolean {
	const { ref } = source

	if (source.sheet === sheet && (asked.endCol > ref.endCol || covered.some(written => overlaps(written, ref)))) return false

	const store = document.model(source.sheet)?.store as SheetStore | undefined
	let formulas = store === undefined

	store?.forEachCell(ref, (_, __, slot) => {
		formulas ||= store.formula(slot) >= 0
	})

	return !formulas
}

function protocolLayout(layout: PivotLayout): Required<SheetPivotLayout> {
	return {
		rows: layout.rows,
		cols: layout.cols,
		filters: layout.filters,
		values: layout.values.map(value => ({ field: value.field, fn: value.fn, name: value.name })),
		hidden: [...layout.hidden].map(([field, keys]) => ({ field, keys: [...keys] })),
		compact: layout.compact
	}
}

function formatCode(document: XlsxDocument, id: number | undefined): string | undefined {
	if (id === undefined || id === 0) return undefined

	return document.workbook.styles.numFmts.get(id) ?? BUILTIN_NUMBER_FORMATS.get(id)
}

// The cache's fields: the items of each field an area holds (filters keep theirs), in ascending order.
function cacheFields(table: PivotTable, layout: PivotLayout): PivotCacheField[] {
	const shown = new Set([...layout.rows, ...layout.cols, ...layout.filters])

	return table.fields.map((field, index) => ({ name: field.name, items: shown.has(index) ? sortedItems(field) : null }))
}

// --- Cells ---

// Where a table's body goes: at `origin`, lowered when its report filters would not fit above it.
function bodyLocation(origin: { row: number; col: number }, output: PivotOutput): PivotLocation | null {
	const pages = output.pages.length
	const row = Math.max(origin.row, pages > 0 ? pages + 1 : 0)
	const endRow = row + output.rows - 1
	const endCol = origin.col + output.cols - 1

	if (endRow >= SHEET_MAX_ROWS || endCol >= SHEET_MAX_COLS) return null

	return {
		ref: { startRow: row, startCol: origin.col, endRow, endCol },
		firstHeaderRow: output.firstHeaderRow,
		firstDataRow: output.firstDataRow,
		firstDataCol: output.firstDataCol,
		rowPageCount: pages,
		colPageCount: pages > 0 ? 1 : 0
	}
}

// The cells a table holds: its body and, above it and a blank row, its report filters (what is beside those is not its).
function covered(location: PivotLocation): readonly SheetRange[] {
	return [location.ref, ...filterRanges(location)]
}

// A table's report filters: a caption and its value, those of the next column of filters a blank column further.
function filterRanges(location: PivotLocation): SheetRange[] {
	const { ref, rowPageCount } = location
	const ranges: SheetRange[] = []

	if (rowPageCount <= 0 || ref.startRow < 2) return ranges

	const end = Math.min(SHEET_MAX_COLS, ref.startCol + pageColumns(location.colPageCount))

	for (let col = ref.startCol; col < end; col += 3)
		ranges.push({
			startRow: Math.max(0, ref.startRow - rowPageCount - 1),
			startCol: col,
			endRow: ref.startRow - 2,
			endCol: Math.min(SHEET_MAX_COLS - 1, col + 1)
		})

	return ranges
}

// The reference a table at `location` on `sheet` keeps for its source: the rows asked for, or, where the table lies in
// them (as it did not `before`), only those read, so that it does not read itself.
function keptRef(source: Source, sheet: SheetId, location: PivotLocation, before: PivotLocation | null): SheetRange {
	const lies = (at: PivotLocation): boolean => covered(at).some(range => overlaps(range, source.ref))

	return source.sheet === sheet && lies(location) && (before === null || !lies(before)) ? source.range : source.ref
}

function overlaps(a: SheetRange, b: SheetRange): boolean {
	return a.startRow <= b.endRow && b.startRow <= a.endRow && a.startCol <= b.endCol && b.startCol <= a.endCol
}

function inside(range: SheetRange, row: number, col: number): boolean {
	return row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol
}

// The cells right of a stored area that hold the table's own captions: an area stored only as wide as the table's columns
// leaves out the captions over them that are more. In any case, as a refresh writes the source's header and the cache keeps
// the name it had. A cell holding anything else there is not the table's.
async function captionsBeside(document: XlsxDocument, sheet: SheetId, definition: PivotDefinition): Promise<SheetRange[]> {
	const { ref, firstDataCol } = definition.location
	const captions = columnCaptions(definition.layout, definition.fieldNames)
	const beside: SheetRange[] = []

	if (firstDataCol + captions.length <= ref.endCol - ref.startCol + 1) return beside

	const model = await document.ready(sheet)
	const row = ref.startRow

	captions.forEach((caption, index) => {
		const col = ref.startCol + firstDataCol + index

		if (col <= ref.endCol || col >= SHEET_MAX_COLS) return

		const { kind, value, formula } = document.state(sheet, row, col)
		const typed = formula < 0 && (kind === CellKind.SHARED_STRING || kind === CellKind.INLINE_STRING)

		if (typed && fieldKey(document.stringOf(model, kind, value)) === fieldKey(caption))
			beside.push({ startRow: row, startCol: col, endRow: row, endCol: col })
	})

	return beside
}

// Writes the table's cells at `location` over what `previous` covered (cleared where the new table leaves it): the
// edit's step, or why the table cannot go there.
async function writeCells(
	document: XlsxDocument,
	sheet: SheetId,
	output: PivotOutput,
	location: PivotLocation,
	previous: readonly SheetRange[],
	part: string | null,
	changes: SheetChangeSink,
	slicing: Slicing | undefined
): Promise<SheetEditStep | SheetRefusal | null> {
	const model = await document.ready(sheet)
	const store = model.store as SheetStore
	const areas = covered(location)

	// Other tables, tables and merged cells it would cover.
	for (const other of await pivotIndex(document.workbook).load(document, sheet))
		if ((part === null || partKey(other.part) !== partKey(part)) && areas.some(area => overlaps(other.area, area)))
			return { reason: "pivotOverlap", detail: other.name }

	for (const table of await document.sheetTables(sheet))
		if (areas.some(area => overlaps(table.range, area))) return { reason: "pivotOverlap", detail: "table" }

	const merges = model.merges

	for (let k = 0; k + 3 < merges.length; k += 4) {
		const merge = { startRow: merges[k] ?? 0, startCol: merges[k + 1] ?? 0, endRow: merges[k + 2] ?? 0, endCol: merges[k + 3] ?? 0 }

		if (areas.some(area => overlaps(merge, area))) return { reason: "pivotOverlap", detail: "merge" }
	}

	// What else the new area covers must be empty, unless the table covered it before (the sheet's stored cells only).
	let held = false

	for (const area of areas)
		store.forEachCell(area, (row, col) => {
			if (held || previous.some(range => inside(range, row, col))) return

			const state = document.state(sheet, row, col)

			if (state.kind !== CellKind.EMPTY || state.formula >= 0) held = true
		})

	if (held) return { reason: "pivotOverlap", detail: "cells" }

	const top = location.ref.startRow
	const left = location.ref.startCol
	const key = (row: number, col: number): number => row * SHEET_MAX_COLS + col
	// The report filters' captions and values above the body, then the body (rows relative to its top).
	const cells: PivotOutCell[] = []

	output.pages.forEach((page, index) => {
		const row = -output.pages.length - 1 + index

		cells.push(
			{ row, col: 0, value: { kind: "text", text: page.name }, bold: true, indent: 0 },
			{ row, col: 1, value: { kind: "text", text: page.value }, bold: false, indent: 0 }
		)
	})

	for (const cell of output.cells) cells.push(cell)

	const written = new Set<number>()

	for (const cell of cells) written.add(key(top + cell.row, left + cell.col))

	// What the old area held that the new one leaves.
	const cleared: number[] = []

	for (const range of previous)
		store.forEachCell(range, (row, col) => {
			if (!written.has(key(row, col))) cleared.push(row, col)
		})

	if (written.size + cleared.length / 2 > SHEET_MAX_EDIT_CELLS) return { reason: "tooLarge", detail: "pivot" }
	if (written.size === 0 && cleared.length === 0) return null

	// Strings and styles are added once nothing refuses the table.
	const rows: number[] = []
	const cols: number[] = []
	const list: CellState[] = []
	const styles = new Map<string, number>()
	const styleOf = (bold: boolean, indent: number, format: string | undefined): number => {
		const id = `${bold ? 1 : 0}|${String(indent)}|${format ?? ""}`
		let style = styles.get(id)

		if (style === undefined) {
			style = 0

			if (bold) style = patchXf(document, style, { bold: true })
			if (indent > 0) style = patchXf(document, style, { indent })
			if (format !== undefined && format !== "General") style = patchXf(document, style, { numFmt: format })

			styles.set(id, style)
		}

		return style
	}

	try {
		// The last cell at a place is the one written (each place once).
		for (let k = cells.length - 1; k >= 0; k--) {
			const cell = cells[k] as PivotOutCell

			if (!written.delete(key(top + cell.row, left + cell.col))) continue

			const { value } = cell
			const style = styleOf(cell.bold, cell.indent, value.kind === "number" ? value.format : undefined)

			rows.push(top + cell.row)
			cols.push(left + cell.col)
			list.push(
				value.kind === "number"
					? { present: true, kind: CellKind.NUMBER, value: value.number, style, formula: -1, shown: undefined }
					: value.kind === "error"
						? {
								present: true,
								kind: CellKind.ERROR,
								value: store.strings.intern(value.text),
								style,
								formula: -1,
								shown: undefined
							}
						: {
								present: true,
								kind: CellKind.SHARED_STRING,
								value: sharedString(document, value.text),
								style,
								formula: -1,
								shown: undefined
							}
			)
		}
	} catch (error) {
		if (error instanceof StyleLimitError) return { reason: "styleLimit" }

		throw error
	}

	for (let k = 0; k < cleared.length; k += 2) {
		rows.push(cleared[k] ?? 0)
		cols.push(cleared[k + 1] ?? 0)
		list.push(ABSENT)
	}

	return writeLogged(document, sheet, rows, cols, list, new CellLog(), changes, slicing)
}

// --- Parts ---

// One pivot edit's parts, relationships, workbook sections and the sheet's list of tables, made forward once, then
// undone and redone as recorded.
class PivotWrites {
	readonly writes: AnnotationWrites
	private readonly workbook: XlsxWorkbookModel
	private readonly sections: { readonly name: string; readonly before: string; readonly after: string }[] = []
	private areas: {
		readonly sheet: SheetId
		readonly before: readonly SheetPivotArea[]
		readonly after: readonly SheetPivotArea[]
	} | null = null
	private snapshots: {
		readonly document: XlsxDocument
		readonly sheet: SheetId
		readonly before: readonly PivotEntry[]
		readonly after: readonly PivotEntry[]
		readonly results: CellLog
		readonly tableBytes: number
	} | null = null

	constructor(workbook: XlsxWorkbookModel) {
		this.workbook = workbook
		this.writes = new AnnotationWrites(workbook)
	}

	// Each section once.
	setWorkbookSection(name: string, before: string, after: string): void {
		this.sections.push({ name, before, after })
		refState(this.workbook).setWorkbookSection(name, after)
	}

	setAreas(sheet: SheetId, before: readonly SheetPivotArea[], after: readonly SheetPivotArea[]): void {
		this.areas = { sheet, before, after }
		pivotIndex(this.workbook).set(sheet, after)
	}

	// The table `part` as GETPIVOTDATA reads it from now on, and every GETPIVOTDATA calculated again (logged).
	setSnapshot(
		document: XlsxDocument,
		sheet: SheetId,
		part: string,
		area: SheetRange,
		snapshot: PivotSnapshot,
		changes: SheetChangeSink
	): void {
		const before = pivotEntries(document, sheet)

		if (before === undefined) return

		// First: before a table that could not be read, which may cover the sheet.
		const after = [{ part, area, snapshot }, ...before.filter(entry => partKey(entry.part) !== partKey(part))]
		const replaced = before.find(entry => partKey(entry.part) === partKey(part))?.snapshot ?? null
		const results = new CellLog()

		setPivotEntries(document, sheet, after)
		document.pivotsChanged(results, changes)
		results.seal((s, r, c) => document.state(s, r, c))
		this.snapshots = {
			document,
			sheet,
			before,
			after,
			results,
			// The records this step holds for its undo and redo: the table's before and after.
			tableBytes:
				pivotTableBytes(snapshot.table) +
				(replaced === null || replaced.table === snapshot.table ? 0 : pivotTableBytes(replaced.table))
		}
	}

	get bytes(): number {
		return this.writes.bytes + (this.snapshots === null ? 0 : this.snapshots.results.bytes + this.snapshots.tableBytes)
	}

	undo(sink?: SheetChangeSink): void {
		if (this.snapshots !== null) {
			const { document, sheet, before, results } = this.snapshots

			setPivotEntries(document, sheet, before)

			if (sink !== undefined) document.pivotsRestored(results, "before", sink)
		}

		if (this.areas !== null) pivotIndex(this.workbook).set(this.areas.sheet, this.areas.before)

		for (const { name, before } of this.sections) refState(this.workbook).setWorkbookSection(name, before)

		this.writes.undo()
	}

	redo(sink: SheetChangeSink): void {
		this.writes.redo()

		for (const { name, after } of this.sections) refState(this.workbook).setWorkbookSection(name, after)

		if (this.areas !== null) pivotIndex(this.workbook).set(this.areas.sheet, this.areas.after)

		if (this.snapshots !== null) {
			const { document, sheet, after, results } = this.snapshots

			setPivotEntries(document, sheet, after)
			document.pivotsRestored(results, "after", sink)
		}
	}
}

// Steps run in order, undone in reverse.
function chain(steps: readonly (SheetEditStep | null)[], writes: PivotWrites, report: (sink: SheetChangeSink) => void): SheetEditStep {
	const list = steps.filter((step): step is SheetEditStep => step !== null)

	return {
		bytes: list.reduce((sum, step) => sum + step.bytes, 0) + writes.bytes,
		undo: async sink => {
			writes.undo(sink)

			for (let k = list.length - 1; k >= 0; k--) await list[k]?.undo(sink)

			report(sink)
		},
		redo: async sink => {
			for (const step of list) await step.redo(sink)

			writes.redo(sink)
			report(sink)
		}
	}
}

function failed(error: unknown): SheetRefusal {
	if (error instanceof RefRefused) return error.refusal

	throw error
}

function withArea(list: readonly SheetPivotArea[], part: string, area: SheetPivotArea): SheetPivotArea[] {
	return [...list.filter(entry => partKey(entry.part) !== partKey(part)), area]
}

// --- Commands ---

async function createPivot(
	document: XlsxDocument,
	command: {
		readonly sheet: SheetId
		readonly range: SheetRange
		readonly target: { readonly sheet: SheetId; readonly row: number; readonly col: number } | null
		readonly layout?: SheetPivotLayout
	},
	changes: SheetChangeSink,
	slicing: Slicing | undefined,
	edited: number
): Promise<SheetHandled> {
	const { range, target } = command

	if (document.workbook.format === "ods") return refused({ reason: "unsupported", detail: "pivotTables" })
	if (range.startRow > range.endRow || range.startCol > range.endCol) return refused({ reason: "pivotSource", detail: "range" })

	await loadPivotDirectory(document)

	const source = await readSource(document, command.sheet, range, null)

	if ("reason" in source) return refused(source)

	const text = document.settings.sheetText?.pivot
	const captions: PivotCaptions | undefined =
		text === undefined
			? undefined
			: { grandTotal: text.grandTotal, rowHeader: text.rowLabels, colHeader: text.columnLabels, values: text.values }
	const layout = layoutOf(
		command.layout ?? { rows: [], cols: [], filters: [], values: [], hidden: [] },
		source.table,
		true,
		captions === undefined ? {} : { captions },
		text
	)
	const output = computePivot(source.table, layout)

	if (output === null) return refused({ reason: "tooLarge", detail: "pivot" })

	const workbook = document.workbook

	if (target !== null) {
		if (document.entry(target.sheet)?.kind !== "worksheet") return refused({ reason: "unsupported", detail: "sheet" })

		const protection = document.protects(target.sheet, "pivotTables")

		if (protection !== null) return refused(protection)
	} else if (document.workbookProtection()?.structure === true) return refused({ reason: "protectedWorkbook" })

	// The workbook's caches, read before anything is written (a section another edit holds refuses).
	let caches: string
	let takenIds: Set<number>
	let workbookPrefix: string
	let relationshipsPrefix: string | null

	try {
		caches = refState(workbook).workbookMarkup("pivotCaches")
		takenIds = takenCacheIds(caches, refState(workbook).workbookMarkup("extLst"))

		const root = await workbook.parts.read(workbook.workbookPart)

		workbookPrefix = rootTag(root).prefix
		relationshipsPrefix = boundPrefix(root)
	} catch (error) {
		return refused(failed(error))
	}

	// A new sheet before the source's, as Excel adds one (after the last when the order is locked).
	let sheetStep: SheetEditStep | null = null
	let sheet: SheetId

	if (target === null) {
		const at = workbook.sheets.findIndex(entry => entry.id === command.sheet)
		const existing = new Set(workbook.sheets.map(entry => entry.id))
		let added = await addSheet(document, undefined, Math.max(0, at), changes, slicing)

		if (added !== null && "refused" in added && added.refused.reason !== "tooLarge")
			added = await addSheet(document, undefined, undefined, changes, slicing)

		if (added === null) return refused({ reason: "unsupported", detail: "sheet" })
		if ("refused" in added) return added

		sheetStep = added

		const created = workbook.sheets.find(entry => !existing.has(entry.id))

		if (created === undefined) {
			await sheetStep.undo(changes)

			return refused({ reason: "unsupported", detail: "sheet" })
		}

		sheet = created.id
		pivotIndex(workbook).set(sheet, [])
	} else sheet = target.sheet

	const undoSheet = async (): Promise<void> => {
		if (sheetStep !== null) await sheetStep.undo(changes)
	}
	const areasBefore = await pivotIndex(workbook).load(document, sheet)
	const location = bodyLocation(target === null ? { row: NEW_SHEET_ROW, col: 0 } : { row: target.row, col: target.col }, output)

	if (location === null) {
		await undoSheet()

		return refused({ reason: "tooLarge", detail: "pivot" })
	}

	// An empty table's placeholder is checked as any table's area is, though it writes nothing.
	const cellsStep = await writeCells(document, sheet, output, location, [], null, changes, slicing)

	if (cellsStep !== null && "reason" in cellsStep) {
		await undoSheet()

		return refused(cellsStep)
	}

	// The parts: cache and records (related from the workbook), the table (from the sheet, relating to the cache).
	const entry = document.entry(sheet)

	if (entry === undefined) {
		await cellsStep?.undo(changes)
		await undoSheet()

		return refused({ reason: "unsupported", detail: "sheet" })
	}

	const writes = new PivotWrites(workbook)
	let made: string

	try {
		const folder = partFolder(workbook)
		const strict = workbook.strict
		const cache = freePartName(workbook, n => `${folder}pivotCache/pivotCacheDefinition${String(n)}.xml`)
		const names = new Set(areasBefore.map(area => area.name.toLowerCase()))
		let n = 1

		while (names.has(`pivottable${String(n)}`)) n++

		const name = `PivotTable${String(n)}`
		let cacheId = 0

		for (const id of takenIds) cacheId = Math.max(cacheId, id)

		cacheId++
		const fields = cacheFields(source.table, layout)

		const records = freePartName(workbook, n => `${folder}pivotCache/pivotCacheRecords${String(n)}.xml`)

		writes.writes.setPart(records, PIVOT_RECORDS_TYPE, recordsPart(strict))

		const table = freePartName(workbook, n => `${folder}pivotTables/pivotTable${String(n)}.xml`)

		made = table

		for (const source of [cache, table, entry.part, workbook.workbookPart]) await readRelationships(workbook, source)

		const recordsRelationship = writes.writes.addRelationship(cache, {
			type: relationshipType(strict, "pivotCacheRecords"),
			target: relativePath(cache, records)
		})

		writes.writes.setPart(
			cache,
			PIVOT_CACHE_TYPE,
			cachePart({
				strict,
				source: { sheet: source.sheetName, ref: keptRef(source, sheet, location, null), name: null },
				fields,
				recordsId: recordsRelationship.id
			})
		)
		writes.writes.setPart(
			table,
			PIVOT_TABLE_TYPE,
			tablePart({
				strict,
				name,
				cacheId,
				location,
				fields,
				layout,
				dataFormats: [],
				dataCaption: captions?.values ?? PIVOT_TEXT_EN.values,
				styleInfo: null,
				extLst: null,
				attributes: null
			})
		)
		writes.writes.addRelationship(table, { type: relationshipType(strict, "pivotCacheDefinition"), target: relativePath(table, cache) })
		writes.writes.addRelationship(entry.part, { type: relationshipType(strict, "pivotTable"), target: relativePath(entry.part, table) })

		const workbookRelationship = writes.writes.addRelationship(workbook.workbookPart, {
			type: relationshipType(strict, "pivotCacheDefinition"),
			target: relativePath(workbook.workbookPart, cache)
		})

		writes.setWorkbookSection(
			"pivotCaches",
			caches,
			withCache(caches, cacheId, workbookRelationship.id, workbookPrefix, relationshipsPrefix, strict)
		)
		writes.setAreas(
			sheet,
			areasBefore,
			withArea(areasBefore, table, { part: table, name, range: location.ref, area: pivotArea(location) })
		)
		writes.setSnapshot(document, sheet, table, pivotArea(location), { table: source.table, layout }, changes)
	} catch (error) {
		writes.undo()
		await cellsStep?.undo(changes)
		await undoSheet()

		return refused(failed(error))
	}

	const report = (sink: SheetChangeSink): void => {
		pivotIndex(workbook).forget()
		sink.layout(sheet)
	}

	report(changes)

	if (readsSame(document, source, range, sheet, covered(location))) pivotIndex(workbook).hold(made, source, edited)

	changes.select(sheet, {
		activeRow: location.ref.startRow,
		activeCol: location.ref.startCol,
		ranges: [
			{
				startRow: location.ref.startRow,
				startCol: location.ref.startCol,
				endRow: location.ref.startRow,
				endCol: location.ref.startCol
			}
		]
	})

	return chain([sheetStep, cellsStep], writes, report)
}

// What else reads a table's cache: `refusal`, why it is not written again (another pivot table reads it, or a slicer or
// timeline shown reads the table: their items would change); `unshown`, the slicer caches on the table no slicer shows,
// which go when it is.
async function cacheReaders(
	document: XlsxDocument,
	sheet: SheetId,
	part: string,
	name: string,
	cache: string
): Promise<{ readonly refusal: string | null; readonly unshown: readonly SlicerCacheRecord[] }> {
	const workbook = document.workbook

	for (const entry of document.worksheets())
		for (const other of await sheetTables(document, entry.id)) {
			if (partKey(other) === partKey(part)) continue

			const otherCache = await cacheRelation(workbook, other)

			if (otherCache !== null && partKey(otherCache) === partKey(cache)) return { refusal: "shared cache", unshown: [] }
		}

	const sheetId = document.entry(sheet)?.sheetId

	// The slicer and timeline caches the file holds and those edits added (one an edit removed has no bytes).
	const caches = new Map<string, { readonly name: string; readonly contentType: string }>()

	for (const candidate of workbook.parts.parts()) caches.set(partKey(candidate.name), candidate)
	for (const [added, write] of workbook.changes.parts)
		if (write !== null) caches.set(partKey(added), { name: added, contentType: write.contentType })

	const unshown: SlicerCacheRecord[] = []
	let drawn: ReadonlySet<string> | null = null

	for (const [key, { name: reader, contentType }] of caches) {
		if (!/slicerCache|timelineCache/i.test(contentType)) continue

		const bytes = await partBytes(workbook, reader)

		if (bytes === null) continue

		try {
			if (sheetId === undefined || !slicerSource(bytes, reader).pivotSheets.includes(sheetId)) continue
		} catch (error) {
			if (error instanceof RefRefused) return { refusal: "slicer", unshown: [] }

			throw error
		}

		// One whose slicers were all deleted stays in the package and shows nothing.
		drawn ??= await drawnSlicerCaches(document)

		if (drawn.has(key) || (contentType !== SLICER_CACHE_TYPE && contentType !== TIMELINE_CACHE_TYPE))
			return { refusal: "slicer", unshown: [] }

		// A timeline's names a pivot cache of its own, which stays.
		if (contentType !== SLICER_CACHE_TYPE) continue

		const record = await parsedPart(document, SLICER_CACHE_TYPE, reader, read => readSlicerCache(reader, read))

		if (record?.pivot?.tables.some(table => table.tabId === sheetId && table.name === name) === true) unshown.push(record)
	}

	return { refusal: null, unshown }
}

// One field's filter as a slicer or timeline sets it: the items hidden (by key; null leaves them), and the date range
// (null for none; absent leaves it).
export interface PivotFieldFilter {
	readonly field: string
	readonly hidden: ReadonlySet<string> | null
	readonly dates?: { readonly start: number; readonly end: number; readonly name: string; readonly id: number } | null
}

// A pivot table's cells calculated again with one field filtered as `filter` says, the field's filter written in its
// part and the rest of the part kept: what a slicer or timeline connected to it does.
export function filterPivot(
	document: XlsxDocument,
	sheet: SheetId,
	part: string,
	filter: PivotFieldFilter,
	changes: SheetChangeSink,
	slicing: Slicing | undefined
): Promise<SheetHandled> {
	return updatePivot(document, { sheet, part, filter }, changes, slicing)
}

async function updatePivot(
	document: XlsxDocument,
	command: {
		readonly sheet: SheetId
		readonly part: string
		readonly layout?: SheetPivotLayout
		readonly source?: string
		readonly filter?: PivotFieldFilter
	},
	changes: SheetChangeSink,
	slicing: Slicing | undefined,
	edited?: number
): Promise<SheetHandled> {
	const { sheet, part } = command
	const workbook = document.workbook

	await loadPivotDirectory(document)

	const open = await openPivot(document, sheet, part)

	if (open === null) return refused({ reason: "pivotUnsupported", detail: "pivot table" })

	const { definition } = open
	const rewrite = command.layout !== undefined && command.filter === undefined
	const fieldFilter = command.filter
	const filterField =
		fieldFilter === undefined ? -1 : definition.fieldNames.findIndex(name => fieldKey(name) === fieldKey(fieldFilter.field))

	if (fieldFilter !== undefined && filterField < 0) return refused({ reason: "pivotSource", detail: fieldFilter.field })

	if (definition.refreshRefusal !== null) return refused({ reason: "pivotUnsupported", detail: definition.refreshRefusal })
	if (rewrite && definition.rewriteRefusal !== null) return refused({ reason: "pivotUnsupported", detail: definition.rewriteRefusal })

	const readers = rewrite && open.cache !== null ? await cacheReaders(document, sheet, part, definition.name, open.cache) : null

	if (readers !== null && readers.refusal !== null) return refused({ reason: "pivotUnsupported", detail: readers.refusal })

	// The source: the one asked for, else the cache's.
	let where: { sheet: SheetId; range: SheetRange; name: string | null } | SheetRefusal

	if (command.source !== undefined) {
		const ref = singleReference(command.source.trim().replace(/^=/, ""))
		const named = document
			.worksheets()
			.find(entry => ref?.sheet !== null && ref?.sheet !== undefined && sameSheet(entry.name, ref.sheet))
		const area = ref?.area

		where =
			ref === null || ref.external || area === null || area === undefined || named === undefined
				? { reason: "pivotSource", detail: "reference" }
				: {
						sheet: named.id,
						range: {
							startRow: area.kind === "cols" ? 0 : area.startRow,
							startCol: area.kind === "rows" ? 0 : area.startCol,
							endRow: area.kind === "cols" ? SHEET_MAX_ROWS - 1 : area.endRow,
							endCol: area.kind === "rows" ? SHEET_MAX_COLS - 1 : area.endCol
						},
						name: null
					}
	} else where = await resolveSource(document, definition.source)

	if ("reason" in where) return refused(where)

	const source = await readSource(document, where.sheet, where.range, where.name)

	if ("reason" in source) return refused(source)

	const fieldsNow = source.table.fields.map(field => field.name)
	// The layout asked for names fields as the field list does (listedNames); the table's own settings, as its cache does.
	const own = command.source === undefined ? source : await ownSource(document, definition)
	const listed = listedNames(definition, own)
	const toNow = fieldPlaces(listed, fieldsNow, false)
	const ownPlaces = fieldPlaces(definition.fieldNames, listed, true)
	const places = ownPlaces.map(field => toNow[field] ?? -1)
	const filteredHidden = fieldFilter?.hidden ?? null
	const base = rewrite
		? layoutOf(
				placedLayout(command.layout, toNow),
				source.table,
				definition.layout.compact,
				placedBase(definition.layout, places),
				document.settings.sheetText?.pivot
			)
		: filteredHidden === null
			? definition.layout
			: {
					...definition.layout,
					hidden: new Map([
						...[...definition.layout.hidden].filter(([field]) => field !== filterField),
						...(filteredHidden.size === 0 ? [] : [[filterField, new Set(filteredHidden)] as const])
					])
				}
	// The date ranges filtering it: the one asked for in place of the field's own.
	const dateFilters = new Map(definition.dateFilters)
	const askedDates = fieldFilter?.dates

	if (askedDates === null) dateFilters.delete(filterField)
	else if (askedDates !== undefined) dateFilters.set(filterField, askedDates)

	// A refresh reads the fields by their names in the cache: a source that lost one cannot be laid out.
	if (
		!rewrite &&
		(definition.fieldNames.length !== fieldsNow.length ||
			definition.fieldNames.some((name, index) => fieldKey(name) !== fieldKey(fieldsNow[index] ?? "")))
	)
		return refused({ reason: "pivotUnsupported", detail: "source fields changed" })

	// Data fields keep the number format they had: matched by field and function when laid out again, the n-th such
	// data field taking the n-th one's.
	const claimed = new Set<number>()
	const formats = rewrite
		? base.values.map(value => {
				const field = places.indexOf(value.field)
				const before = definition.layout.values.findIndex(
					(old, index) => !claimed.has(index) && field >= 0 && old.field === field && old.fn === value.fn
				)

				if (before < 0) return undefined

				claimed.add(before)

				return definition.dataFormats[before]
			})
		: definition.dataFormats
	// A report filter set to one item shows only that item, also one the source gained since; one whose item the
	// source lost shows all. A filter laid out again to show other items of the field list is no longer set to one item.
	const hidden = new Map(base.hidden)
	const pageItems = new Map<number, string>()

	for (const [old, key] of definition.layout.pageItems ?? []) {
		const field = places[old] ?? -1
		const stored = definition.layout.hidden.get(old) ?? new Set<string>()
		const asked = base.hidden.get(field) ?? new Set<string>()

		// The field list shows the source's items as a refresh hides them (refreshedHidden), or what is stored without one.
		const kept =
			rewrite && !("reason" in own)
				? own.table.fields[ownPlaces[old] ?? -1]?.items.every(item => asked.has(item.key) !== (item.key === key)) === true
				: asked.size === stored.size && [...stored].every(entry => asked.has(entry))

		if (field < 0 || !base.filters.includes(field) || !kept) continue

		const others = othersHidden(source.table, field, key)

		if (others === null) {
			hidden.delete(field)

			continue
		}

		hidden.set(field, others)
		pageItems.set(field, key)
	}

	// A layout asked for lists what it hides; otherwise a field hiding items, those asked for a field too, hides those its
	// source gained.
	if (!rewrite) {
		const settled = new Map(definition.layout.pageItems)

		if (filteredHidden !== null && !pageItems.has(filterField)) settled.delete(filterField)

		const asked = { ...open, definition: { ...definition, layout: { ...base, pageItems: settled } } }

		for (const [field, keys] of gainedItems(document, asked, source.table, places))
			hidden.set(field, new Set([...(hidden.get(field) ?? []), ...keys]))
	}

	const layout: PivotLayout = {
		...base,
		hidden,
		pageItems,
		values: base.values.map((value, index): PivotDataField => {
			const code = formatCode(document, formats[index])

			return code === undefined
				? { field: value.field, fn: value.fn, name: value.name }
				: { field: value.field, fn: value.fn, name: value.name, format: code }
		})
	}
	const calculated = withDateFilters(layout, source.table, dateFilters)
	const output = computePivot(source.table, calculated)

	if (output === null) return refused({ reason: "tooLarge", detail: "pivot" })

	// An empty table wrote nothing in its placeholder but its report filters: what is there now is not the table's.
	const old = definition.layout
	const wasEmpty = old.rows.length === 0 && old.cols.length === 0 && old.values.length === 0
	const previous = wasEmpty
		? filterRanges(definition.location)
		: [...covered(definition.location), ...(await captionsBeside(document, sheet, definition))]
	const location = bodyLocation({ row: definition.location.ref.startRow, col: definition.location.ref.startCol }, output)

	if (location === null) return refused({ reason: "tooLarge", detail: "pivot" })

	const index = pivotIndex(workbook)
	const areasBefore = await index.load(document, sheet)
	const cellsStep = await writeCells(document, sheet, output, location, previous, part, changes, slicing)

	if (cellsStep !== null && "reason" in cellsStep) return refused(cellsStep)

	const writes = new PivotWrites(workbook)
	const strict = workbook.strict

	try {
		if (rewrite) {
			const fields = cacheFields(source.table, layout)
			let recordsId: string | null = null

			if (readers !== null && readers.unshown.length > 0) {
				const before = refState(workbook).workbookMarkup("extLst")

				writes.setWorkbookSection("extLst", before, await removeSlicerCaches(document, writes.writes, readers.unshown))
			}

			if (open.cache !== null) {
				const records = (await relationshipsOf(workbook, open.cache)).find(
					relationship =>
						!relationship.external &&
						relationship.partName !== undefined &&
						lastSegment(relationship.type) === "pivotCacheRecords"
				)

				if (records?.partName !== undefined) {
					writes.writes.setPart(records.partName, PIVOT_RECORDS_TYPE, recordsPart(strict))
					recordsId = records.id
				} else {
					const name = freePartName(workbook, n => `${partFolder(workbook)}pivotCache/pivotCacheRecords${String(n)}.xml`)

					await readRelationships(workbook, open.cache)

					writes.writes.setPart(name, PIVOT_RECORDS_TYPE, recordsPart(strict))
					recordsId = writes.writes.addRelationship(open.cache, {
						type: relationshipType(strict, "pivotCacheRecords"),
						target: relativePath(open.cache, name)
					}).id
				}

				writes.writes.setPart(
					open.cache,
					workbook.parts.get(open.cache)?.contentType ?? PIVOT_CACHE_TYPE,
					cachePart({
						strict,
						source:
							where.name !== null
								? { sheet: null, ref: null, name: where.name }
								: {
										sheet: source.sheetName,
										ref: keptRef(source, sheet, location, command.source === undefined ? definition.location : null),
										name: null
									},
						fields,
						recordsId
					})
				)
			}

			writes.writes.setPart(
				part,
				workbook.parts.get(part)?.contentType ?? PIVOT_TABLE_TYPE,
				tablePart({
					strict,
					name: definition.name,
					cacheId: definition.cacheId,
					location,
					fields,
					layout,
					dataFormats: formats,
					dataCaption: definition.dataCaption,
					styleInfo: definition.styleInfo,
					extLst: definition.extLst,
					attributes: {
						other: definition.attributes.other,
						form: layout.compact === definition.layout.compact ? definition.attributes.form : null
					}
				})
			)
		} else {
			if (open.cache !== null && open.cacheBytes !== null) {
				const ref = keptRef(source, sheet, location, definition.location)
				const cache =
					source.name !== null || ref === source.ref ? open.cacheBytes : setPivotSourceRef(open.cacheBytes, ref, open.cache)
				const refreshing = refreshingCache(cache)

				if (refreshing !== open.cacheBytes)
					writes.writes.setPart(open.cache, workbook.parts.get(open.cache)?.contentType ?? PIVOT_CACHE_TYPE, refreshing)
			}

			writes.writes.setPart(
				part,
				workbook.parts.get(part)?.contentType ?? PIVOT_TABLE_TYPE,
				fieldFilter === undefined
					? relocatedTable(open.table, location)
					: filteredTable(open.table, location, filterField, {
							keys:
								open.cache === null || open.cacheBytes === null
									? []
									: (keptCacheKeys(document, open.cache, open.cacheBytes)[filterField] ?? []),
							hidden: filteredHidden,
							...(askedDates === undefined ? {} : { dates: dateFilters.get(filterField) ?? null })
						})
			)
		}
	} catch (error) {
		writes.undo()
		await cellsStep?.undo(changes)

		return refused(failed(error))
	}

	writes.setAreas(
		sheet,
		areasBefore,
		withArea(areasBefore, part, { part, name: definition.name, range: location.ref, area: pivotArea(location) })
	)
	writes.setSnapshot(document, sheet, part, pivotArea(location), { table: source.table, layout: calculated }, changes)

	const report = (sink: SheetChangeSink): void => {
		index.forget()
		sink.layout(sheet)
	}

	report(changes)

	if (edited !== undefined && readsSame(document, source, where.range, sheet, [...covered(location), ...previous]))
		index.hold(part, source, edited)

	return chain([cellsStep], writes, report)
}

// A table's own source, for its field list: its header (the fields' names), and its records only for a report filter set to
// one item.
async function ownSource(document: XlsxDocument, definition: PivotDefinition): Promise<Source | SheetRefusal> {
	const where = await resolveSource(document, definition.source)

	if ("reason" in where) return where

	const { startRow, endRow } = where.range

	return readSource(
		document,
		where.sheet,
		{ ...where.range, endRow: (definition.layout.pageItems?.size ?? 0) > 0 ? endRow : startRow },
		where.name
	)
}

async function pivotInfo(document: XlsxDocument, sheet: SheetId, part: string, edited: number): Promise<SheetPivotInfo | null> {
	const index = pivotIndex(document.workbook)
	const cached = index.cached

	if (cached !== null && cached.edited === edited && partKey(cached.part) === partKey(part)) return cached.info

	const open = await openPivot(document, sheet, part)

	if (open === null) return null

	const { definition } = open
	let source: Source | SheetRefusal | null = index.source(part, edited)

	if (source === null) {
		const where = await resolveSource(document, definition.source)

		source = "reason" in where ? where : await readSource(document, where.sheet, where.range, where.name)
	}

	// In the fields' order, the items hidden as a refresh hides them.
	const places = fieldPlaces(definition.fieldNames, listedNames(definition, source), true)
	const hidden = "reason" in source ? definition.layout.hidden : refreshedHidden(document, open, source.table, places)
	const layout = placedLayout(protocolLayout({ ...definition.layout, hidden }), places)
	const fields =
		"reason" in source
			? definition.fieldNames.map(name => ({ name, items: [], more: false, numeric: false }))
			: source.table.fields.map(field => {
					const items = sortedItems(field)

					return {
						name: field.name,
						items: items.slice(0, PIVOT_LIST_ITEMS).map(item => ({ key: item.key, label: item.label })),
						more: items.length > PIVOT_LIST_ITEMS,
						numeric:
							items.some(item => item.kind === "number") &&
							items.every(item => item.kind === "number" || item.kind === "blank")
					}
				})
	const refreshRefusal: SheetRefusal | null =
		definition.refreshRefusal !== null
			? { reason: "pivotUnsupported", detail: definition.refreshRefusal }
			: "reason" in source
				? source
				: null
	const shared =
		refreshRefusal === null && definition.rewriteRefusal === null && open.cache !== null
			? (await cacheReaders(document, sheet, part, definition.name, open.cache)).refusal
			: null
	const why = definition.rewriteRefusal ?? shared
	const info: SheetPivotInfo = {
		name: definition.name,
		source: "reason" in source ? (definition.source?.name ?? definition.source?.sheet ?? "") : sourceText(source),
		fields,
		layout,
		rewriteRefusal: refreshRefusal ?? (why === null ? null : { reason: "pivotUnsupported", detail: why }),
		refreshRefusal
	}

	index.forget()
	index.cached = { part, edited, info }

	return info
}

export const pivotFeature = defineSheetFeature<XlsxDocument>({
	id: "pivots",
	commands: {
		"pivot.create": {
			info: { write: true },
			run: (context, command) => createPivot(context.doc, command, context.changes, context.slicing, context.edited)
		},
		"pivot.update": {
			info: { write: true, protection: "pivotTables" },
			run: (context, command) => updatePivot(context.doc, command, context.changes, context.slicing, context.edited)
		},
		"pivot.refresh": {
			info: { write: true, protection: "pivotTables" },
			run: (context, command) =>
				updatePivot(context.doc, { sheet: command.sheet, part: command.part }, context.changes, context.slicing, context.edited)
		}
	},
	queries: {
		"pivot.get": { run: (context, request) => pivotInfo(context.doc, request.sheet, request.part, context.edited) }
	},
	ready: async (context, sheet) => {
		const areas = await pivotIndex(context.doc.workbook).load(context.doc, sheet)

		return { ranges: [], layout: areas.length > 0 }
	},
	layout: {
		pivots: (context, sheet) => {
			const areas = pivotIndex(context.doc.workbook).get(sheet)

			return areas === undefined || areas.length === 0 ? undefined : areas
		}
	},
	observe: (context, change) => pivotIndex(context.doc.workbook).shown(context.edited, change.ranges)
})
