import { spliceAll } from "../../arrays"
import {
	DATE_1904_OFFSET,
	FilterTest,
	MAX_FILTER_CONDITIONS,
	MAX_FILTER_TEXT,
	MAX_FILTER_VALUES,
	datePeriod,
	filterContext,
	todaySerial,
	NO_ICON,
	iconCode,
	type CalendarParts,
	type FilterCell,
	type SheetFilterCriteria
} from "../../sheet/filter/criteria"
import {
	columnMarkup,
	criteriaMarkup,
	readAutoFilter,
	writeAutoFilter,
	type AutoFilter,
	type AutoFilterColumn
} from "../../sheet/filter/autoFilter"
import { columnName } from "../../sheet/refs/cellRef"
import { formulaInputs, formulaTranslator, sameSheet } from "../../sheet/refs/formulaRefs"
import { advancedCriteria, passesCriteria, type AdvancedCriteria } from "../../sheet/data/advancedFilter"
import { KEY_SEPARATOR, duplicateKeyPart } from "../../sheet/data/tools"
import { EN_US_LOCALE } from "../../sheet/input/locale"
import {
	FilterButton,
	MAX_CELL_LOOKS,
	type SheetCellLooks,
	type SheetFilterItem,
	type SheetFilterLayout,
	type SheetFilterValues
} from "../../sheet/filter/types"
import { ICON_SETS, schemaIcon } from "../../sheet/cf/layers"
import { serialDate, type DateParts } from "../../sheet/numfmt/index"
import {
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_ROWS,
	type SheetId,
	type SheetRange,
	type SheetRefusal,
	type SheetRgb,
	type SheetSortKey
} from "../../sheet/protocol"
import {
	defineSheetFeature,
	type SheetChangeSink,
	type SheetEditStep,
	type SheetHandled,
	type SheetReadContext
} from "../../sheet/registry"
import { SortType, compareSortValues, fillSortValue, textSortKey, type SortValue, type SortValueScratch } from "../../sheet/sort/order"
import { sameRange, usedPart } from "../../sheet/move/plan"
import { visibleRanges, type RowSpan } from "../../sheet/visibleRows"
import { decodeUtf8, parseXml, XmlEditor } from "../../xml/index"
import type { SheetStore } from "../model/store"
import { CellKind, RowFlag, type XlsxDefinedName, type XlsxSheetModel } from "../model/types"
import { lookFill, lookFontColor, sheetLooks } from "../../sheet/cf/xlsx"
import { RefRefused } from "../refs/catalogue"
import { editMarkup } from "../refs/markup"
import { tableInfo, type TableInfo } from "../refs/tables"
import { liveRelationships, refState } from "../refs/state"
import { intersects } from "../refs/moveRefs"
import { inGrid } from "../refs/sqref"
import { nameWithFormula } from "../refs/plan"
import { isoSerial } from "../../sheet/numfmt/date"
import { sliceClock, type Slicing } from "../../slicing"
import { parseRangeRef } from "../write/text"
import { entryYear, readEntry } from "./cells"
import type { XlsxDocument } from "./document"
import { sortRange } from "./sort"
import { MAX_HIDDEN_ROWS } from "./hide"
import { CellLog, NO_ROW, cellKeyOf, rowState, type RowState } from "./history"
import { sameBytes } from "../../docx/write/bytes"

// Autofilters (ECMA-376 Part 1 §18.3.1.2 autoFilter, §18.3.2): the sheet's own and each table's (§18.5.1.2). A
// column's criteria (criteria.ts) are set or cleared, and every data row of the range is hidden or shown again by
// all of the range's columns at once (§18.3.1.73 row hidden), as Excel applies a filter: rows another filter or the
// user hid inside the range show again when they pass. The sheet's autofilter keeps its _xlnm._FilterDatabase name
// (§18.2.6) on the range, as Excel writes it. Colours and icons are read as the cells show them, conditional formats
// applied. Criteria that cannot be decided here (a kind this reader does not know, a look a formula not calculated
// here decides) are kept as written, and a filter over them is refused rather than worked out wrongly.

const TABLE_TYPE = "/table"
const TABLE_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"
const FILTER_DATABASE = "_xlnm._FilterDatabase"

// --- Tables ---

export interface FilterTable {
	readonly info: TableInfo
	readonly filter: AutoFilter | null
	// The table's root element's own prefix.
	readonly prefix: string
}

interface ParsedTable {
	readonly bytes: Uint8Array
	readonly table: FilterTable | null
}

// What a session's filters read beside the sheets: each table part's source bytes once loaded (ready), parsed once
// per version of its bytes.
interface FilterCache {
	readonly loaded: Map<SheetId, true | string>
	readonly sources: Map<string, Uint8Array>
	readonly parsed: Map<string, ParsedTable>
	readonly sheetFilters: Map<SheetId, { readonly markup: string; readonly filter: AutoFilter | null }>
}

const caches = new WeakMap<XlsxDocument, FilterCache>()

function cacheOf(document: XlsxDocument): FilterCache {
	let cache = caches.get(document)

	if (cache === undefined) {
		cache = { loaded: new Map(), sources: new Map(), parsed: new Map(), sheetFilters: new Map() }
		caches.set(document, cache)
	}

	return cache
}

function tableRelationships(document: XlsxDocument, model: XlsxSheetModel): { id: string; part: string }[] {
	const out: { id: string; part: string }[] = []

	for (const relationship of liveRelationships(document.workbook, model.part, model.relationships.all))
		if (!relationship.external && relationship.type.endsWith(TABLE_TYPE) && relationship.partName !== undefined)
			out.push({ id: relationship.id, part: relationship.partName })

	return out
}

function parseTable(document: XlsxDocument, sheet: SheetId, relationship: string, part: string, bytes: Uint8Array): FilterTable | null {
	try {
		const contentType = document.workbook.parts.get(part)?.contentType ?? TABLE_CONTENT_TYPE
		const xml = editMarkup(bytes, `table ${part}`).document
		const info = tableInfo(xml, part, contentType, sheet, relationship, bytes, [])
		const root = xml.documentElement()
		let filter: AutoFilter | null = null

		for (let child = xml.firstChildElement(root); child >= 0; child = xml.nextSiblingElement(child)) {
			if (xml.localName(child) !== "autoFilter") continue

			filter = readAutoFilter(decodeUtf8(xml.raw(child)))
		}

		// A table's sort state is the table's child, not its filter's.
		const sortNode = (() => {
			for (let child = xml.firstChildElement(root); child >= 0; child = xml.nextSiblingElement(child))
				if (xml.localName(child) === "sortState") return child

			return -1
		})()

		if (filter !== null && sortNode >= 0) {
			const sort = readAutoFilter(
				`<autoFilter ref="${decodeUtf8(xml.raw(sortNode)).match(/\sref="([^"]*)"/)?.[1] ?? "A1"}">${decodeUtf8(xml.raw(sortNode))}</autoFilter>`
			)?.sort

			if (sort !== undefined && sort !== null) filter = { ...filter, sort }
		}

		return { info, filter, prefix: xml.prefix(root) }
	} catch (error) {
		if (error instanceof RefRefused) return null

		throw error
	}
}

// The sheet's tables as they now are, from bytes already at hand (null: some table part is not loaded yet).
function tablesNow(document: XlsxDocument, model: XlsxSheetModel): FilterTable[] | null {
	const cache = cacheOf(document)
	const state = refState(document.workbook)
	const out: FilterTable[] = []

	for (const { id, part } of tableRelationships(document, model)) {
		const bytes = state.heldPart(part) ?? cache.sources.get(part)

		if (bytes === undefined) return null

		const parsed = cache.parsed.get(part)

		if (parsed !== undefined && parsed.bytes === bytes) {
			if (parsed.table !== null) out.push(parsed.table)

			continue
		}

		const table = parseTable(document, model.id, id, part, bytes)

		cache.parsed.set(part, { bytes, table })

		if (table !== null) out.push(table)
	}

	return out
}

// Loads the sheet's table parts once (the feature's ready hook, and before any command reads them).
export async function loadTables(document: XlsxDocument, model: XlsxSheetModel): Promise<FilterTable[]> {
	const cache = cacheOf(document)
	const state = refState(document.workbook)

	for (const { part } of tableRelationships(document, model)) {
		if (state.heldPart(part) !== undefined || cache.sources.has(part)) continue

		const bytes = await state.partBytes(part)

		if (bytes !== null) cache.sources.set(part, bytes)
	}

	cache.loaded.set(model.id, true)

	return tablesNow(document, model) ?? []
}

// --- The sheet's own autofilter ---

function sheetFilterMarkup(document: XlsxDocument, model: XlsxSheetModel): string {
	const occurrences = refState(document.workbook).sectionMarkup(model, "autoFilter")

	return occurrences[0] ?? ""
}

function sheetFilter(document: XlsxDocument, model: XlsxSheetModel): AutoFilter | null {
	const cache = cacheOf(document)
	let markup: string

	try {
		markup = sheetFilterMarkup(document, model)
	} catch (error) {
		if (error instanceof RefRefused) return null

		throw error
	}

	const known = cache.sheetFilters.get(model.id)

	if (known !== undefined && known.markup === markup) return known.filter

	const filter = markup === "" ? null : readAutoFilter(markup)

	cache.sheetFilters.set(model.id, { markup, filter })

	return filter
}

// --- Filters of a sheet ---

// One filter range: the sheet's (table null) or a table's. `range` is the filter's own (a table's without its totals).
export interface FilterTarget {
	readonly table: FilterTable | null
	readonly filter: AutoFilter
	readonly range: SheetRange
}

function within(range: SheetRange, row: number, col: number): boolean {
	return row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol
}

// A table's data rows (between its header and totals rows), or null for none.
export function tableBody(table: FilterTable): SheetRange | null {
	const ref = table.info.ref
	const body = { ...ref, startRow: ref.startRow + Math.max(0, table.info.headerRows), endRow: ref.endRow - table.info.totalsRows }

	return body.startRow > body.endRow ? null : body
}

function tableFilterRange(table: FilterTable): SheetRange | null {
	const ref = table.info.ref

	if (table.info.headerRows <= 0) return null

	return { ...ref, endRow: ref.endRow - table.info.totalsRows }
}

// The sheet's filters with buttons: its own autofilter and each table's that has one.
export function filterTargets(document: XlsxDocument, model: XlsxSheetModel, tables: readonly FilterTable[]): FilterTarget[] {
	const out: FilterTarget[] = []
	const own = sheetFilter(document, model)

	if (own !== null) out.push({ table: null, filter: own, range: own.ref })

	for (const table of tables) {
		const range = tableFilterRange(table)

		if (table.filter !== null && range !== null) out.push({ table, filter: table.filter, range })
	}

	return out
}

// Whether the row holds a value or a formula in the columns from `startCol` to `endCol`.
function rowHasContent(store: SheetStore, row: number, startCol: number, endCol: number): boolean {
	const block = store.blocks[store.blockOf(row)]
	const index = block === undefined ? -1 : block.rowIndex(row)

	if (block === undefined || index < 0) return false

	const end = block.rowStarts[index + 1] ?? 0

	for (let k = block.rowStarts[index] ?? 0; k < end; k++) {
		const col = block.cols[k] ?? 0

		if (col < startCol) continue
		if (col > endCol) return false
		if ((block.kinds[k] ?? 0) !== CellKind.EMPTY || (block.formulas?.[k] ?? -1) >= 0) return true
	}

	return false
}

// The sheet's own filter with its range grown over the rows typed directly below it, as Excel finds the list again when
// a filter is applied: each next row that holds something in the range's columns joins, up to the first one that does
// not or that a table holds. A table's filter keeps its range (the table grows itself).
function grownTarget(model: XlsxSheetModel, target: FilterTarget, tables: readonly FilterTable[]): FilterTarget {
	if (target.table !== null) return target

	const store = model.store as SheetStore
	const { startCol, endCol } = target.range
	let endRow = target.range.endRow

	while (endRow + 1 < SHEET_MAX_ROWS && rowHasContent(store, endRow + 1, startCol, endCol)) {
		const row = { startRow: endRow + 1, endRow: endRow + 1, startCol, endCol }

		if (tables.some(table => intersects(table.info.ref, row))) break

		endRow++
	}

	return endRow === target.range.endRow ? target : { ...target, range: { ...target.range, endRow } }
}

// The first row a sort sent from a sheet's filter must leave where it is although the cells do not tell why, by document:
// one holding a formula the model does not carry, told before each edit (ods/write/check.ts).
const heldRows = new WeakMap<XlsxDocument, { readonly sheet: SheetId; readonly row: number }>()

export function holdFromRow(document: XlsxDocument, held: { readonly sheet: SheetId; readonly row: number } | null): void {
	if (held === null) heldRows.delete(document)
	else heldRows.set(document, held)
}

// Whether a cell of `row`, the one below `list`, totals it in the list's columns: a formula reading its cells, directly or
// through names, or one whose references are not known. One reading its own row alone is a data row's, and so is one
// filled down from the list's last row (a calculated column's), whatever it reads.
function totals(document: XlsxDocument, model: XlsxSheetModel, list: SheetRange, row: number): boolean {
	const store = model.store as SheetStore
	const texts: string[] = []

	store.forEachCell({ ...list, startRow: row, endRow: row }, (_row, col, slot) => {
		const id = store.formula(slot)

		if (id < 0) return

		const text = document.formulaText(model, id, row, col)
		const above = row > list.startRow ? store.locate(row - 1, col) : -1
		const aboveId = above < 0 ? -1 : store.formula(above)

		if (aboveId < 0 || formulaTranslator(document.formulaText(model, aboveId, row - 1, col))(1, 0) !== text) texts.push(text)
	})

	const own = document.workbook.sheet(model.id)?.name ?? ""

	// The names' own formulas join as they are met.
	for (const text of texts) {
		const { refs, names, dynamic } = formulaInputs(text)

		if (dynamic) return true

		for (const { sheet, lastSheet, area } of refs) {
			if (sheet !== null && lastSheet === null && !sameSheet(sheet, own)) continue

			const meetsRows =
				area.kind === "cols" ||
				(Math.min(area.startRow, area.endRow) <= list.endRow && Math.max(area.startRow, area.endRow) >= list.startRow)
			const meetsCols =
				area.kind === "rows" ||
				(Math.min(area.startCol, area.endCol) <= list.endCol && Math.max(area.startCol, area.endCol) >= list.startCol)

			if (meetsRows && meetsCols) return true
		}

		for (const name of names)
			for (const entry of document.workbook.definedNames)
				if (entry.name.toUpperCase() === name && !texts.includes(entry.formula)) texts.push(entry.formula)
	}

	return false
}

// The range a sort sent from a filter (sort.apply `filtered`) orders: the sheet's own filter's `range` grown as above but
// for a total below the list and what follows it, any other as it is. Read from the tables at hand (loadTables).
export function grownFilterRange(document: XlsxDocument, model: XlsxSheetModel, range: SheetRange): SheetRange {
	const tables = tablesNow(document, model) ?? []
	const own = filterTargets(document, model, tables).find(target => target.table === null)

	if (own === undefined || !sameRange(own.range, range)) return range

	const held = heldRows.get(document)
	const last = grownTarget(model, own, tables).range.endRow
	let endRow = range.endRow

	while (
		endRow < last &&
		(held?.sheet !== model.id || endRow + 1 < held.row) &&
		!totals(document, model, { ...range, startRow: range.startRow + 1, endRow }, endRow + 1)
	)
		endRow++

	return { ...range, endRow }
}

// The filter whose range holds the cell.
function targetAt(targets: readonly FilterTarget[], row: number, col: number): FilterTarget | undefined {
	return targets.find(target => within(target.range, row, col))
}

// A table without filter buttons as a slicer filters it: a filter whose every column hides its button (as Excel
// writes one a slicer sets); undefined when no such table holds the cell.
function buttonlessTarget(tables: readonly FilterTable[], row: number, col: number): FilterTarget | undefined {
	const table = tables.find(candidate => candidate.filter === null && within(candidate.info.ref, row, col))
	const range = table === undefined ? null : tableFilterRange(table)

	if (table === undefined || range === null) return undefined

	const name = table.prefix === "" ? "filterColumn" : `${table.prefix}:filterColumn`
	const columns = table.info.columns.map((_, colId) => ({
		colId,
		criteria: null,
		unknown: false,
		hiddenButton: true,
		showButton: true,
		markup: `<${name} colId="${String(colId)}" hiddenButton="1"/>`
	}))

	return { table, filter: { ref: range, columns, sort: null, markup: "", prefix: table.prefix }, range }
}

// --- Cells ---

const BLANK_CELL: FilterCell = { type: SortType.BLANK, number: 0, text: "", date: false }

// A cell's value without its shown text: its kind (a formula's result when it has one), its number and, for text
// and errors, the value's text. `pending` marks a formula without a shown result (read as blank).
interface CellValue {
	type: SortType
	number: number
	text: string
	pending: boolean
}

const CELL_VALUE: CellValue = { type: SortType.BLANK, number: 0, text: "", pending: false }

// Fills CELL_VALUE with the cell at `slot` (not negative).
function readValue(document: XlsxDocument, model: XlsxSheetModel, row: number, col: number, slot: number): CellValue {
	const store = model.store as SheetStore
	const out = CELL_VALUE
	let kind = store.kind(slot)
	let value = store.value(slot)

	out.number = 0
	out.text = ""
	out.pending = false

	const formula = store.formula(slot) >= 0
	const shown = formula ? document.shownResults.get(model.id)?.get(cellKeyOf(row, col)) : undefined

	if (formula && kind === CellKind.EMPTY && (shown === undefined || shown.value === null)) {
		out.type = SortType.BLANK
		out.pending = true

		return out
	}

	// A result the file does not store, or one calculated again on open, shown in place of the file's.
	if (shown !== undefined && (kind === CellKind.EMPTY || shown.recalculated === true)) {
		if (shown.value === null) {
			out.type = SortType.BLANK

			return out
		}

		if (typeof shown.value === "number") {
			kind = CellKind.NUMBER
			value = shown.value
		} else if (typeof shown.value === "boolean") {
			kind = CellKind.BOOLEAN
			value = shown.value ? 1 : 0
		} else {
			out.type = shown.error ? SortType.ERROR : SortType.TEXT
			out.text = shown.value

			return out
		}
	}

	switch (kind) {
		case CellKind.EMPTY:
			out.type = SortType.BLANK
			break
		case CellKind.NUMBER:
			out.type = SortType.NUMBER
			out.number = value
			break
		case CellKind.DATE:
			out.type = SortType.NUMBER
			out.number = isoSerial(store.strings.text(value), document.date1904)
			break
		case CellKind.BOOLEAN:
			out.type = SortType.BOOLEAN
			out.number = value
			break
		case CellKind.ERROR:
			out.type = SortType.ERROR
			out.text = store.strings.text(value)
			break
		default:
			out.type = SortType.TEXT
			out.text = document.stringOf(model, kind, value)
	}

	return out
}

// A cell's value as a filter reads it: its kind (a formula's result when it has one), its number and whether its
// format is a date's. `text` reads what it shows, only when asked. `emptyBlank`: a text of no characters
// (=IF(A2="","",A2)) is a blank, as an autofilter takes it.
export function readCell(
	document: XlsxDocument,
	model: XlsxSheetModel,
	row: number,
	col: number,
	slot: number,
	withText: boolean,
	emptyBlank = false
): FilterCell {
	if (slot < 0) return BLANK_CELL

	const cell = readValue(document, model, row, col, slot)

	if (cell.pending) return withText ? { ...BLANK_CELL, text: document.cellView(model.id, row, col).text } : BLANK_CELL
	if (cell.type === SortType.BLANK || (emptyBlank && cell.type === SortType.TEXT && cell.text === "")) return BLANK_CELL

	const date = cell.type === SortType.NUMBER && document.numFmt((model.store as SheetStore).style(slot)).isDate

	return {
		type: cell.type,
		number: cell.number,
		text: withText ? document.cellView(model.id, row, col).text : cell.text,
		date
	}
}

// A cell as a sort compares it: text by its sort key.
export function sortValueOf(cell: FilterCell, caseSensitive: boolean): SortValue {
	return cell.type === SortType.TEXT
		? { type: SortType.TEXT, number: 0, key: textSortKey(cell.text, caseSensitive) }
		: { type: cell.type, number: cell.number, key: "" }
}

// The cell at `slot` (not negative) as a sort compares it, refilled into `into`: no object per cell.
export function fillCellSortValue(
	document: XlsxDocument,
	model: XlsxSheetModel,
	row: number,
	col: number,
	slot: number,
	caseSensitive: boolean,
	into: SortValueScratch
): SortValue {
	const cell = readValue(document, model, row, col, slot)

	return fillSortValue(into, cell.type, cell.number, cell.type === SortType.TEXT ? textSortKey(cell.text, caseSensitive) : "")
}

function calendarOf(date1904: boolean): (serial: number) => CalendarParts | null {
	const parts: DateParts = { year: 0, month: 0, day: 0, weekday: 0 }

	return serial => {
		if (!Number.isFinite(serial) || serial < 0) return null

		const day = Math.floor(serial)

		serialDate(day, date1904, parts)

		const seconds = Math.round((serial - day) * 86_400)

		return {
			year: parts.year,
			month: parts.month,
			day: parts.day,
			hour: Math.floor(seconds / 3600) % 24,
			minute: Math.floor(seconds / 60) % 60,
			second: seconds % 60
		}
	}
}

// --- Working a filter out ---

interface ColumnTest {
	readonly col: number
	readonly test: FilterTest
	readonly withText: boolean
	readonly blank: boolean
	// A colour filter reads each cell's colours (a blank cell's from its row or column).
	readonly colors: boolean
	// What conditional formatting shows over the column's data rows, for a colour or icon filter.
	readonly looks: ColumnLooks | null
}

// What conditional formatting gives each data row's cell of a column (by offset from the range's second row): its
// fill and font colours (LOOK_UNSET where no rule sets one, -1 for none) and icon (filterIcon's numbers).
interface ColumnLooks {
	readonly fill: Int32Array | null
	readonly font: Int32Array | null
	readonly icons: Int32Array | null
}

const LOOK_UNSET = -2

function needsText(criteria: SheetFilterCriteria): boolean {
	return criteria.kind === "values" || criteria.kind === "custom"
}

// Why a column's criteria cannot be worked out here, or null.
function unworkable(column: AutoFilterColumn): SheetRefusal | null {
	if (column.unknown) return { reason: "filterCriteria", detail: "unknown" }

	return null
}

// What conditional formatting shows over `data` (one column) that the criteria read: colours, or icons. null when a
// look cannot be told here.
function columnLooks(
	document: XlsxDocument,
	model: XlsxSheetModel,
	data: SheetRange,
	criteria: Extract<SheetFilterCriteria, { kind: "color" | "icon" }>
): ColumnLooks | null {
	const count = data.endRow - data.startRow + 1
	const icon = criteria.kind === "icon"
	const values = new Int32Array(count).fill(icon ? NO_ICON : LOOK_UNSET)
	const read = sheetLooks(document, model, data, (row, _col, look, rows) => {
		const at = row - data.startRow

		if (icon) {
			if (look.icon !== null) values.fill(iconCode(look.icon.set, look.icon.icon), at, at + rows)

			return
		}

		const rgb = criteria.cell ? lookFill(document, look) : lookFontColor(document, look)

		if (rgb !== undefined) values.fill(rgb ?? -1, at, at + rows)
	})

	if (!read) return null

	return icon
		? { fill: null, font: null, icons: values }
		: { fill: criteria.cell ? values : null, font: criteria.cell ? null : values, icons: null }
}

// A cell's fill (cell) or font colour as shown, conditional formatting's `looks` over the column's (index `index`)
// taken first; null for none or automatic.
function shownColor(
	document: XlsxDocument,
	model: XlsxSheetModel,
	row: number,
	col: number,
	slot: number,
	cell: boolean,
	looks: ColumnLooks | null,
	index: number
): SheetRgb | null {
	const set = (cell ? looks?.fill : looks?.font)?.[index] ?? LOOK_UNSET

	if (set !== LOOK_UNSET) return set < 0 ? null : set

	return cellColor(document, model, row, col, slot, cell)
}

// The distinct colours and icons the cells of `span` (one column, or one row) show, conditional formats applied; a
// cell at offset k along it counted where `counted(k)`.
export function cellLooksOf(
	document: XlsxDocument,
	model: XlsxSheetModel,
	span: SheetRange,
	counted: ((offset: number) => boolean) | null
): SheetCellLooks {
	const store = model.store as SheetStore
	const down = span.startCol === span.endCol
	const count = down ? span.endRow - span.startRow + 1 : span.endCol - span.startCol + 1
	// Down a column, the rows past every cell and style run the sheet holds all start from the column's format: what
	// they show is read once per look conditional formatting gives a run of them, and once for those it gives none.
	const held = down ? Math.max(0, Math.min(count, Math.max(store.rowExtent, model.styleRuns?.rowExtent ?? 0) - span.startRow)) : count
	let fill: Int32Array | null = null
	let font: Int32Array | null = null
	let icons: Int32Array | null = null
	// Past `held`: the looks counted rows show (icon codes NO_ICON for none), and whether a counted row shows no
	// conditional look. `next`: the first offset past `held` no visit has reached.
	const tailFills = new Set<number>()
	const tailFonts = new Set<number>()
	const tailIcons = new Set<number>()
	let tailPlain = false
	let next = held
	let plainFill: number | undefined
	let plainFont: number | undefined
	const plain = (cell: boolean): number => {
		const known = cell ? plainFill : plainFont

		if (known !== undefined) return known

		const rgb = cellColor(document, model, span.startRow + held, span.startCol, -1, cell) ?? -1

		if (cell) plainFill = rgb
		else plainFont = rgb

		return rgb
	}
	const anyCounted = (from: number, to: number): boolean => {
		if (counted === null) return from < to

		for (let k = from; k < to; k++) if (counted(k)) return true

		return false
	}
	const decided = sheetLooks(document, model, span, (row, col, look, rows) => {
		const k = down ? row - span.startRow : col - span.startCol
		const rgb = lookFill(document, look)
		const color = lookFontColor(document, look)
		const icon = look.icon === null ? NO_ICON : iconCode(look.icon.set, look.icon.icon)
		const within = Math.min(k + rows, held)

		if (k < within) {
			if (rgb !== undefined) (fill ??= new Int32Array(held).fill(LOOK_UNSET)).fill(rgb ?? -1, k, within)
			if (color !== undefined) (font ??= new Int32Array(held).fill(LOOK_UNSET)).fill(color, k, within)
			if (icon !== NO_ICON) (icons ??= new Int32Array(held).fill(NO_ICON)).fill(icon, k, within)
		}

		const from = Math.max(k, held)
		const to = k + rows

		if (from >= to) return

		if (!tailPlain && anyCounted(next, from)) tailPlain = true

		next = to

		if (!anyCounted(from, to)) return

		tailFills.add(rgb === undefined ? plain(true) : (rgb ?? -1))
		tailFonts.add(color ?? plain(false))
		tailIcons.add(icon)
	})

	if (!decided) {
		fill = null
		font = null
		icons = null
		tailFills.clear()
		tailFonts.clear()
		tailIcons.clear()
		tailPlain = false
		next = held
	}

	if (!tailPlain && anyCounted(next, count)) tailPlain = true

	// Every counted cell shows an icon or none once any shows one.
	const anyIcon = icons !== null || [...tailIcons].some(code => code !== NO_ICON)
	const fills = new Set<number>()
	const fonts = new Set<number>()
	const shownIcons = new Set<number>()
	const take = (k: number): void => {
		const row = down ? span.startRow + k : span.startRow
		const col = down ? span.startCol : span.startCol + k
		const ownFill = fill?.[k] ?? LOOK_UNSET
		const ownFont = font?.[k] ?? LOOK_UNSET
		const slot = ownFill === LOOK_UNSET || ownFont === LOOK_UNSET ? store.locate(row, col) : -1

		if (fills.size < MAX_CELL_LOOKS)
			fills.add(ownFill !== LOOK_UNSET ? ownFill : (cellColor(document, model, row, col, slot, true) ?? -1))
		if (fonts.size < MAX_CELL_LOOKS)
			fonts.add(ownFont !== LOOK_UNSET ? ownFont : (cellColor(document, model, row, col, slot, false) ?? -1))
		if (anyIcon && shownIcons.size < MAX_CELL_LOOKS) shownIcons.add(icons?.[k] ?? NO_ICON)
	}

	for (let k = 0; k < held; k++) if (counted === null || counted(k)) take(k)

	const add = (set: Set<number>, code: number): void => {
		if (set.size < MAX_CELL_LOOKS) set.add(code)
	}

	for (const code of tailFills) add(fills, code)
	for (const code of tailFonts) add(fonts, code)
	if (anyIcon) for (const code of tailIcons) add(shownIcons, code)

	if (tailPlain) {
		add(fills, plain(true))
		add(fonts, plain(false))

		if (anyIcon) add(shownIcons, NO_ICON)
	}

	const colors = (set: ReadonlySet<number>): (SheetRgb | null)[] => [...set].map(rgb => (rgb < 0 ? null : rgb))
	const setOf = (code: number): string => ICON_SETS[Math.floor(code / 8)] ?? ""
	// Only icons a filter or sort condition can name: the 2010 sets' are no §18.18.42 ST_IconSetType value.
	const offered = [...shownIcons].filter(code => code === NO_ICON || schemaIcon(setOf(code), code % 8))
	// "No icon" names the column's own set: "NoIcons" is not an ST_IconSetType value either.
	const firstIcon = offered.find(code => code !== NO_ICON)

	return {
		fills: colors(fills),
		fonts: colors(fonts),
		icons:
			firstIcon === undefined
				? []
				: offered.map(code =>
						code === NO_ICON ? { iconSet: setOf(firstIcon), iconId: -1 } : { iconSet: setOf(code), iconId: code % 8 }
					),
		undecided: !decided
	}
}

// A cell's fill (cell) or font colour as shown without conditional formatting; null for none or automatic.
export function cellColor(
	document: XlsxDocument,
	model: XlsxSheetModel,
	row: number,
	col: number,
	slot: number,
	cell: boolean
): SheetRgb | null {
	const style = slot < 0 ? document.startingStyle(model, row, col) : (model.store as SheetStore).style(slot)
	const render = document.styles.renderStyle(style)

	return (cell ? render.fill : render.color) ?? null
}

// A colour filter's colour, from its dxf (a solid fill's colour is the dxf's background colour, as Excel writes
// it); undefined when the dxf holds none this reads.
function dxfColor(document: XlsxDocument, dxfId: number, cell: boolean): SheetRgb | null | undefined {
	const dxf = document.workbook.styles.dxfs[dxfId]

	if (dxf === undefined) return undefined

	if (!cell) {
		const rgb = document.styles.color(dxf.font?.color)

		return rgb < 0 ? null : rgb
	}

	const fill = dxf.fill

	// An explicit none is no fill, whatever colours are left in it.
	if (fill === undefined || (fill.kind === "pattern" && fill.pattern === "none")) return null
	if (fill.kind !== "pattern") return undefined

	const rgb = document.styles.color(fill.bg ?? fill.fg)

	return rgb < 0 ? null : rgb
}

function today(document: XlsxDocument): number {
	return todaySerial((document.settings.clock ?? Date.now)(), document.date1904)
}

// Each column's test, the whole column's context worked out first, and what conditional formatting shows for a colour
// or icon filter; refused where that cannot be told here.
function columnTests(
	document: XlsxDocument,
	model: XlsxSheetModel,
	range: SheetRange,
	columns: readonly { readonly col: number; readonly criteria: SheetFilterCriteria }[]
): ColumnTest[] | SheetRefusal {
	const store = model.store as SheetStore
	const calendar = calendarOf(document.date1904)
	const now = today(document)

	const looks = new Map<number, ColumnLooks>()

	for (const { col, criteria } of columns) {
		if ((criteria.kind !== "color" && criteria.kind !== "icon") || range.endRow <= range.startRow) continue

		const read = columnLooks(
			document,
			model,
			{ startRow: range.startRow + 1, endRow: range.endRow, startCol: col, endCol: col },
			criteria
		)

		if (read === null) return { reason: "filterCriteria", detail: criteria.kind === "icon" ? "iconFilter" : "colorFilter" }

		looks.set(col, read)
	}

	return columns.map(({ col, criteria }) => {
		const numbers: number[] = []

		if (criteria.kind === "top10" || criteria.kind === "dynamic")
			store.forEachCell({ startRow: range.startRow + 1, endRow: range.endRow, startCol: col, endCol: col }, (row, _, slot) => {
				const cell = readCell(document, model, row, col, slot, false)

				if (cell.type === SortType.NUMBER) numbers.push(cell.number)
			})

		const test = new FilterTest(criteria, filterContext(criteria, numbers, now, document.date1904), calendar)

		return {
			col,
			test,
			withText: needsText(criteria),
			blank: test.passes(BLANK_CELL),
			colors: criteria.kind === "color" || criteria.kind === "icon",
			looks: looks.get(col) ?? null
		}
	})
}

// Whether each data row of `range` (from its second row) passes every test: 1 passes. In a range reaching the sheet's
// last row (a whole column's), the rows past the last one the sheet holds are no part of the list: they stay shown.
function passing(document: XlsxDocument, model: XlsxSheetModel, range: SheetRange, tests: readonly ColumnTest[]): Uint8Array {
	const store = model.store as SheetStore
	const count = range.endRow - range.startRow
	const pass = new Uint8Array(count).fill(1)
	const listed = range.endRow >= SHEET_MAX_ROWS - 1 ? Math.max(0, Math.min(count, store.rowExtent - 1 - range.startRow)) : count

	for (const { col, test, withText, blank, colors, looks } of tests) {
		// Rows with no cell in the column are blank (a colour or icon filter reads their look).
		const seen = blank && !colors ? null : new Uint8Array(count)
		const icons = looks?.icons ?? null
		const iconOf = icons === null ? undefined : (index: number) => icons[index] ?? NO_ICON

		store.forEachCell({ startRow: range.startRow + 1, endRow: range.endRow, startCol: col, endCol: col }, (row, _, slot) => {
			const index = row - range.startRow - 1

			if (seen !== null) seen[index] = 1
			if (pass[index] === 0) return

			const colorOf = colors ? (cell: boolean) => shownColor(document, model, row, col, slot, cell, looks, index) : undefined
			const icon = iconOf === undefined ? undefined : () => iconOf(index)

			if (!test.passes(readCell(document, model, row, col, slot, withText, true), colorOf, icon)) pass[index] = 0
		})

		if (seen === null) continue

		for (let index = 0; index < listed; index++) {
			if (seen[index] === 1 || pass[index] === 0) continue

			const row = range.startRow + 1 + index
			const passes = colors
				? test.passes(
						BLANK_CELL,
						cell => shownColor(document, model, row, col, -1, cell, looks, index),
						iconOf === undefined ? undefined : () => iconOf(index)
					)
				: blank

			if (!passes) pass[index] = 0
		}
	}

	return pass
}

// The rows whose hidden flag the filter changes, with their properties before and after.
interface RowChanges {
	readonly rows: number[]
	readonly before: RowState[]
	readonly after: RowState[]
}

function rowChanges(store: SheetStore, range: SheetRange, pass: Uint8Array): RowChanges | "tooLarge" {
	return rowsHidden(
		store,
		pass.length,
		index => range.startRow + 1 + index,
		index => pass[index] === 0
	)
}

// `count` rows hidden or shown: each row `rowAt(index)` hidden where `hideAt(index)`.
function rowsHidden(
	store: SheetStore,
	count: number,
	rowAt: (index: number) => number,
	hideAt: (index: number) => boolean
): RowChanges | "tooLarge" {
	const changes: RowChanges = { rows: [], before: [], after: [] }
	let added = 0

	for (let index = 0; index < count; index++) {
		const row = rowAt(index)
		const state = rowState(store, row)
		const hidden = (state.flags & RowFlag.HIDDEN) !== 0
		const hide = hideAt(index)

		if (hidden === hide) continue

		// A row of no height reads as hidden too: shown, it takes the default height.
		const flat = !hide && state.height === 0

		if (state === NO_ROW && ++added > MAX_HIDDEN_ROWS) return "tooLarge"

		changes.rows.push(row)
		changes.before.push(state)
		changes.after.push({
			...state,
			flags: hide ? state.flags | RowFlag.HIDDEN : state.flags & ~(RowFlag.HIDDEN | (flat ? RowFlag.CUSTOM_HEIGHT : 0)),
			height: flat ? Number.NaN : state.height
		})
	}

	return changes
}

// --- Writing ---

// Values, conditions and dates as a filter writes them: within Excel's limits.
function criteriaRefusal(criteria: SheetFilterCriteria | null): SheetRefusal | null {
	if (criteria === null) return null

	switch (criteria.kind) {
		case "values":
			return criteria.values.length + criteria.dates.length > MAX_FILTER_VALUES
				? { reason: "tooLarge", detail: "filterValues" }
				: null
		case "custom":
			return criteria.conditions.length === 0 ||
				criteria.conditions.length > MAX_FILTER_CONDITIONS ||
				criteria.conditions.some(condition => condition.value.length > MAX_FILTER_TEXT)
				? { reason: "unsupported", detail: "customFilter" }
				: null
		case "top10":
			return !Number.isFinite(criteria.value) || criteria.value <= 0 || criteria.value > (criteria.percent ? 100 : 500)
				? { reason: "unsupported", detail: "top10" }
				: null
		case "dynamic":
		case "color":
			return null
		case "icon":
			return schemaIcon(criteria.iconSet, criteria.iconId) ? null : { reason: "unsupported", detail: "iconFilter" }
	}
}

// The dxf a colour filter names: a solid fill of the colour (both colours, as Excel writes it) or none, or the font
// colour (automatic for null). Styles are append-only: an equal appended dxf is reused.
export function colorDxf(document: XlsxDocument, criteria: { readonly cell: boolean; readonly color: SheetRgb | null }): number {
	const argb = criteria.color === null ? undefined : (0xff000000 | criteria.color) >>> 0
	const id = criteria.cell
		? document.workbook.styles.appendDxf({
				fill:
					argb === undefined
						? { kind: "pattern", pattern: "none" }
						: { kind: "pattern", pattern: "solid", fg: { argb }, bg: { argb } }
			})
		: document.workbook.styles.appendDxf({ font: { color: argb === undefined ? { auto: true } : { argb } } })

	document.workbook.changes.stylesAppended()

	return id
}

// What a column's criteria element says beyond the criteria (a threshold, a period, an average).
function criteriaExtra(
	document: XlsxDocument,
	model: XlsxSheetModel,
	range: SheetRange,
	col: number,
	criteria: SheetFilterCriteria
): { filterVal?: number; val?: number; maxVal?: number; dxfId?: number } {
	if (criteria.kind === "color") return { dxfId: colorDxf(document, criteria) }
	if (criteria.kind !== "top10" && criteria.kind !== "dynamic") return {}

	const store = model.store as SheetStore
	const numbers: number[] = []

	store.forEachCell({ startRow: range.startRow + 1, endRow: range.endRow, startCol: col, endCol: col }, (row, _, slot) => {
		const cell = readCell(document, model, row, col, slot, false)

		if (cell.type === SortType.NUMBER) numbers.push(cell.number)
	})

	const context = filterContext(criteria, numbers, today(document), document.date1904)

	if (criteria.kind === "top10") return { filterVal: context.threshold }
	if (criteria.type === "aboveAverage" || criteria.type === "belowAverage") return { val: context.average }

	const offset = document.date1904 ? DATE_1904_OFFSET : 0
	const period = datePeriod(criteria.type, today(document) + offset)

	return period === null ? {} : { val: period[0] - offset, maxVal: period[1] - offset }
}

// The filter's element on `ref` with the criteria of the sheet columns in `set` written anew (null clears them) and
// the other columns kept as written. Column ids count from the range's first column.
function filterWith(
	document: XlsxDocument,
	model: XlsxSheetModel,
	filter: AutoFilter | null,
	prefix: string,
	ref: SheetRange,
	set: ReadonlyMap<number, SheetFilterCriteria | null>,
	sort?: string | null
): string {
	const columns = new Map<number, string>()
	const byId = new Map((filter?.columns ?? []).map(column => [column.colId, column]))

	for (const column of filter?.columns ?? []) if (!set.has(ref.startCol + column.colId)) columns.set(column.colId, column.markup ?? "")

	for (const [col, criteria] of set) {
		const colId = col - ref.startCol
		const column = byId.get(colId) ?? null
		const own = filter?.prefix ?? prefix
		const markup = criteria === null ? null : criteriaMarkup(own, criteria, criteriaExtra(document, model, ref, col, criteria))

		columns.set(colId, columnMarkup(own, column, colId, markup))
	}

	for (const [colId, markup] of columns) if (markup === "") columns.delete(colId)

	return writeAutoFilter(filter, prefix, { ref, columns, ...(sort !== undefined && { sort }) })
}

// A table part with its autofilter (and, with `sort`, its sort state) replaced; null when it is already so.
function tableWith(table: FilterTable, filterMarkup: string | null, sort?: string | null): Uint8Array | null {
	const xml = parseXml(table.info.bytes)
	const root = xml.documentElement()
	const editor = new XmlEditor(xml)
	let filterNode = -1
	let sortNode = -1
	let firstAfter = -1

	for (let child = xml.firstChildElement(root); child >= 0; child = xml.nextSiblingElement(child)) {
		const local = xml.localName(child)

		if (local === "autoFilter") filterNode = child
		else if (local === "sortState") sortNode = child
		else if (firstAfter < 0) firstAfter = child
	}

	const place = (node: number, markup: string, before: number): void => {
		if (node >= 0) {
			if (markup === "") editor.remove(node)
			else editor.replace(node, markup)
		} else if (markup !== "") {
			if (before >= 0) editor.insertBefore(before, markup)
			else editor.append(root, markup)
		}
	}

	if (filterMarkup !== null) place(filterNode, filterMarkup, sortNode >= 0 ? sortNode : firstAfter)
	if (sort !== undefined) place(sortNode, sort ?? "", firstAfter)

	const after = editor.serialize()

	// Compared as written without an edit: the part as stored, or with another encoding declared.
	return sameBytes(after, new XmlEditor(xml).serialize()) ? null : after
}

// A sheet's name as a reference to it writes it before the "!": as it is, or in quotes (doubled inside) when it is not a
// plain name or reads as a cell (A1), an R1C1 reference (RC, R1C1) or a logical value (TRUE, FALSE).
export function quotedSheetName(name: string): string {
	return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) &&
		!/^[A-Za-z]{1,3}\d+$/.test(name) &&
		!/^[Rr]\d*[Cc]\d*$/.test(name) &&
		!/^(TRUE|FALSE)$/i.test(name)
		? name
		: `'${name.replaceAll("'", "''")}'`
}

function absoluteRange(range: SheetRange): string {
	return `$${columnName(range.startCol)}$${String(range.startRow + 1)}:$${columnName(range.endCol)}$${String(range.endRow + 1)}`
}

// The workbook's names with the sheet's _xlnm._FilterDatabase on `range` (added when missing), or null when that is
// already so.
function namesWith(document: XlsxDocument, sheet: SheetId, range: SheetRange): XlsxDefinedName[] | null {
	const entry = document.workbook.sheet(sheet)

	if (entry === undefined) return null

	const formula = `${quotedSheetName(entry.name)}!${absoluteRange(range)}`
	const names = document.workbook.definedNames
	const at = names.findIndex(name => name.sheet === sheet && name.name.toUpperCase() === FILTER_DATABASE.toUpperCase())
	const existing = names[at]

	if (existing !== undefined && existing.formula === formula) return null

	const next = names.slice()

	if (existing !== undefined) {
		const updated = nameWithFormula(existing, formula)

		if (updated === null) return null

		next[at] = updated
	} else {
		next.push({ name: FILTER_DATABASE, sheet, formula, hidden: true, source: null })
	}

	return next
}

// One filter edit: rows hidden or shown, the sheet's autofilter or a table part, and the filter database name; each
// side put back as a whole.
export interface FilterEditParts {
	readonly sheet: SheetId
	readonly rows: RowChanges | null
	readonly section: { readonly before: readonly string[]; readonly after: readonly string[] } | null
	readonly table: {
		readonly part: string
		readonly contentType: string
		readonly before: Uint8Array | undefined
		readonly after: Uint8Array
	} | null
	readonly names: { readonly before: readonly XlsxDefinedName[]; readonly after: readonly XlsxDefinedName[] } | null
	// filterMode as the edit leaves it; worked out from what the filters then hide when absent.
	readonly mode?: boolean
	// The advanced filter shown in place, where the edit changes it (null for none).
	readonly advanced?: { readonly before: AdvancedFilter | null; readonly after: AdvancedFilter | null }
}

// The advanced filter this session shows in place on a sheet, and whether it left repeated rows out. The file keeps
// no record of either: a sheet opened filtered has none, and Reapply lets its repeated rows through.
interface AdvancedFilter {
	readonly unique: boolean
}

const advancedFilters = new WeakMap<XlsxSheetModel, AdvancedFilter>()

function setAdvancedFilter(model: XlsxSheetModel, advanced: AdvancedFilter | null): void {
	if (advanced === null) advancedFilters.delete(model)
	else advancedFilters.set(model, advanced)
}

// The advanced filter shown in place on a sheet given to a copy of it.
export function copyAdvancedFilter(from: XlsxSheetModel, to: XlsxSheetModel): void {
	setAdvancedFilter(to, advancedFilters.get(from) ?? null)
}

// An edit's part that leaves the sheet's advanced filter as `after`; none where it is already so.
function advancedChange(model: XlsxSheetModel, after: AdvancedFilter | null): Pick<FilterEditParts, "advanced"> {
	const before = advancedFilters.get(model) ?? null

	return before === after ? {} : { advanced: { before, after } }
}

function applyParts(
	document: XlsxDocument,
	model: XlsxSheetModel,
	parts: FilterEditParts,
	which: "before" | "after",
	sink: SheetChangeSink
): void {
	const store = model.store as SheetStore
	const state = refState(document.workbook)

	if (parts.rows !== null && parts.rows.rows.length > 0) {
		const states = which === "before" ? parts.rows.before : parts.rows.after

		store.setRows(
			parts.rows.rows.map((row, index) => {
				const value = states[index] ?? NO_ROW

				return { row, height: value.height, style: value.style, flags: value.flags }
			})
		)
		document.workbook.changes.sheetRows(parts.sheet)
	}

	if (parts.section !== null) state.setSection(model, "autoFilter", which === "before" ? parts.section.before : parts.section.after)

	if (parts.table !== null)
		state.setPart(parts.table.part, parts.table.contentType, which === "before" ? parts.table.before : parts.table.after)

	const namesBefore = parts.names === null ? null : document.workbook.definedNames.slice()

	if (parts.names !== null) {
		const names = which === "before" ? parts.names.before : parts.names.after

		spliceAll(document.workbook.definedNames, 0, document.workbook.definedNames.length, names)
		document.workbook.changes.workbookSection("definedNames")
	}

	if (parts.advanced !== undefined) setAdvancedFilter(model, parts.advanced[which])

	if (parts.table !== null) document.structureChanged()

	// The live engine takes the names as they now are, and what reads them is recalculated.
	if (namesBefore !== null && document.engine !== null) document.syncEngine(namesBefore, new Map(), null, sink)

	filteringRanges.delete(document)
	sink.layout(parts.sheet)
}

// Whether every row of the list this session's advanced filter shows is shown again: the filter is over (a table's on the
// same rows showed them).
function listShown(document: XlsxDocument, model: XlsxSheetModel): boolean {
	if (!advancedFilters.has(model)) return false

	const list = advancedRange(document, model, filterTargets(document, model, tablesNow(document, model) ?? []))

	return list !== null && !hiddenRowSpans(model).some(span => span.last > list.startRow && span.first <= list.endRow)
}

// Applies an edit's parts. filterMode is worked out when the edit is first applied and put back exactly on undo and
// redo, so an undone edit leaves the source's sheetPr as it was, also where the source's flag disagreed with its
// hidden rows.
function partsApplier(
	document: XlsxDocument,
	model: XlsxSheetModel,
	parts: FilterEditParts
): (which: "before" | "after", sink: SheetChangeSink) => void {
	let modes: { readonly before: boolean | undefined; readonly after: boolean | undefined } | null = null
	let ended: AdvancedFilter | null = null

	return (which, sink) => {
		const before = model.filterMode

		applyParts(document, model, parts, which, sink)

		if (modes === null) {
			if (parts.advanced === undefined && listShown(document, model)) ended = advancedFilters.get(model) ?? null
			if (ended !== null) setAdvancedFilter(model, null)

			if (parts.mode === undefined) syncFilterMode(document, model)
			else if (parts.mode !== (model.filterMode ?? sourceFilterMode(model))) setFilterMode(document, model, parts.mode)

			modes = { before, after: model.filterMode }
		} else {
			if (ended !== null) setAdvancedFilter(model, which === "before" ? ended : null)

			setFilterMode(document, model, which === "before" ? modes.before : modes.after)
		}

		// An advanced filter's range counts while the sheet is filtered (advancedRange).
		filteringRanges.delete(document)
	}
}

function setFilterMode(document: XlsxDocument, model: XlsxSheetModel, mode: boolean | undefined): void {
	if (model.filterMode === mode) return

	if (mode === undefined) delete model.filterMode
	else model.filterMode = mode

	document.workbook.changes.sheetSection(model.id, "sheetPr")
}

// The ranges of a sheet's filters that filter something (have criteria), worked out once per task: an evaluation
// asks for many rows. A filter edit drops them at once.
const filteringRanges = new WeakMap<XlsxDocument, Map<SheetId, readonly SheetRange[]>>()

function filterRanges(document: XlsxDocument, model: XlsxSheetModel): readonly SheetRange[] {
	let bySheet = filteringRanges.get(document)

	if (bySheet === undefined) {
		const held = new Map<SheetId, readonly SheetRange[]>()

		bySheet = held
		filteringRanges.set(document, held)
		void Promise.resolve().then(() => {
			if (filteringRanges.get(document) === held) filteringRanges.delete(document)
		})
	}

	let ranges = bySheet.get(model.id)

	if (ranges === undefined) {
		const tables = tablesNow(document, model)
		const all = filterTargets(document, model, tables ?? [])
		const targets = all.filter(filters).map(target => target.range)
		// A table's filter rules the list out (advancedRange): none counts before the tables are read.
		const advanced = tables === null ? null : advancedRange(document, model, all)

		if (advanced !== null) targets.push(advanced)

		ranges = targets
		bySheet.set(model.id, ranges)
	}

	return ranges
}

// Tells the document which hidden rows a filter hides (SUBTOTAL and AGGREGATE leave those out for every function):
// those in the body of a filter that filters something.
export function trackFilteredRows(document: XlsxDocument): void {
	document.filteredRow ??= (sheet, row) => {
		const model = document.model(sheet)

		return model !== null && filterRanges(document, model).some(range => row > range.startRow && row <= range.endRow)
	}
}

// Whether one of the sheet's filters with criteria hides a row of its range (sheetPr filterMode, §18.3.1.82).
function filtering(document: XlsxDocument, model: XlsxSheetModel): boolean {
	return filteredOutRows(document, model).length > 0
}

// The rows a selection's clear, format and fill pass over: while the sheet is filtered (filterMode), every hidden
// row, as Excel then acts on visible cells only; none otherwise, rows hidden by hand being edited as any other.
export function filteredOutRows(document: XlsxDocument, model: XlsxSheetModel): RowSpan[] {
	const ranges = filterRanges(document, model)

	if (ranges.length === 0) return []

	const spans = hiddenRowSpans(model)

	return spans.some(span => ranges.some(range => span.last > range.startRow && span.first <= range.endRow)) ? spans : []
}

// The sheet's hidden rows, as runs: ascending, apart from each other.
export function hiddenRowSpans(model: XlsxSheetModel): RowSpan[] {
	const store = model.store as SheetStore
	const spans: { first: number; last: number }[] = []
	const add = (first: number, last: number): void => {
		const previous = spans[spans.length - 1]

		if (previous !== undefined && previous.last + 1 >= first) previous.last = Math.max(previous.last, last)
		else spans.push({ first, last })
	}

	for (const block of store.blocks)
		for (let i = 0; i < block.rowCount; i++)
			if (((block.rowFlags[i] ?? 0) & RowFlag.HIDDEN) !== 0) {
				const row = block.firstRow + (block.rows[i] ?? 0)

				add(row, row)
			}

	// Rows the store does not hold (an OpenDocument sheet's runs), in among the store's.
	const runs = (model.rowRuns ?? []).filter(run => (run.flags & RowFlag.HIDDEN) !== 0)

	if (runs.length > 0) {
		const rows = spans.splice(0)

		for (const span of [...rows, ...runs].sort((a, b) => a.first - b.first)) add(span.first, span.last)
	}

	return spans
}

// A selection's ranges as the visible runs of their rows on a filtered sheet (filteredOutRows); as given otherwise.
export async function visibleSelection(
	document: XlsxDocument,
	sheet: SheetId,
	ranges: readonly SheetRange[]
): Promise<readonly SheetRange[]> {
	return visibleRanges(ranges, filteredOutRows(document, await document.ready(sheet)))
}

// A filter target with criteria: one that filters something.
function filters(target: FilterTarget): boolean {
	return target.filter.columns.some(column => column.criteria !== null || column.unknown)
}

// The sheetPr sections read for their filterMode, each parsed once.
const sourceFilterModes = new WeakMap<Uint8Array, boolean>()

// The source's own filterMode, read from its sheetPr.
function sourceFilterMode(model: XlsxSheetModel): boolean {
	const bytes = model.sections.find(section => section.name === "sheetPr")?.bytes ?? null

	if (bytes === null) return false

	let mode = sourceFilterModes.get(bytes)

	if (mode === undefined) {
		const document = parseXml(bytes)
		const value = document.attribute(document.documentElement(), "filterMode")

		mode = value === "1" || value === "true"
		sourceFilterModes.set(bytes, mode)
	}

	return mode
}

// filterMode follows what the sheet's filters now hide; left to the source while it agrees with it.
function syncFilterMode(document: XlsxDocument, model: XlsxSheetModel): void {
	const now = filtering(document, model)

	if (now === (model.filterMode ?? sourceFilterMode(model))) return

	model.filterMode = now
	document.workbook.changes.sheetSection(model.id, "sheetPr")
}

async function editStep(
	document: XlsxDocument,
	model: XlsxSheetModel,
	parts: FilterEditParts,
	changes: SheetChangeSink
): Promise<SheetEditStep> {
	const engine = document.engine !== null
	const apply = partsApplier(document, model, parts)

	apply("after", changes)

	// SUBTOTAL and AGGREGATE leave the rows a filter hides out. An engine a changed name could not be given to in place
	// was dropped (applyParts): it is built again, so the rows are what it recalculates. An advanced filter shown or
	// cleared may leave the rows as they are and still change whether a filter hides them.
	const rows = (parts.rows !== null && parts.rows.rows.length > 0) || parts.advanced !== undefined
	const results = new CellLog()

	if (rows) {
		trackFilteredRows(document)

		if (engine && document.engine === null && document.allReady && document.hasFormulas)
			await document.buildEngineSliced(changes, document.hostClock())

		document.rowsChanged(results, changes)
		results.seal((s, r, c) => document.state(s, r, c))
	}

	const bytes =
		(parts.rows?.rows.length ?? 0) * 48 +
		results.bytes +
		(parts.section === null ? 0 : (parts.section.before.join("").length + parts.section.after.join("").length) * 2) +
		(parts.table === null ? 0 : (parts.table.before?.length ?? 0) + parts.table.after.length) +
		(parts.names === null ? 0 : (parts.names.before.length + parts.names.after.length) * 64)
	const replay = (which: "before" | "after", sink: SheetChangeSink): void => {
		apply(which, sink)

		if (rows) document.rowsRestored(results, which, sink)
	}

	return { bytes, undo: sink => replay("before", sink), redo: sink => replay("after", sink) }
}

// A sort state written on its own (a sort of a filter's or table's range): applied or taken back as a whole.
export interface SortStateEdit {
	readonly bytes: number
	apply(which: "before" | "after", sink: SheetChangeSink): void
}

// The sort state `markup` on the sheet's autofilter (`target.table` null; its range and _FilterDatabase name become
// `target.range`, grown over the rows sorted with it) or as the table's own child (a table's sort state is the
// table's, beside its autofilter); null when it is already so.
export function sortStateParts(
	document: XlsxDocument,
	model: XlsxSheetModel,
	target: { readonly table: FilterTable | null; readonly filter: AutoFilter | null; readonly range: SheetRange },
	markup: string
): SortStateEdit | null {
	const state = refState(document.workbook)
	let parts: FilterEditParts

	if (target.table === null) {
		if (target.filter === null) return null

		let before: readonly string[]

		try {
			before = state.sectionMarkup(model, "autoFilter")
		} catch (error) {
			if (error instanceof RefRefused) return null

			throw error
		}

		const columns = new Map<number, string>()

		for (const column of target.filter.columns) if (column.markup !== null) columns.set(column.colId, column.markup)

		const after = writeAutoFilter(target.filter, model.prefix, { ref: target.range, columns, sort: markup })

		if (before.length === 1 && before[0] === after) return null

		// Only a range that grew names itself anew.
		const names = target.range.endRow === target.filter.ref.endRow ? null : namesWith(document, model.id, target.range)

		parts = {
			sheet: model.id,
			rows: null,
			section: { before, after: [after] },
			table: null,
			names: names === null ? null : { before: document.workbook.definedNames.slice(), after: names }
		}
	} else {
		const after = tableWith(target.table, null, markup)

		if (after === null) return null

		const part = target.table.info.part

		parts = {
			sheet: model.id,
			rows: null,
			section: null,
			table: { part, contentType: target.table.info.contentType, before: state.heldPart(part), after },
			names: null
		}
	}

	return {
		bytes: parts.section === null ? (parts.table?.after.length ?? 0) * 2 : markup.length * 4,
		apply: partsApplier(document, model, parts)
	}
}

// The edit that gives `target` the element `markup` (and the sort state `tableSort` for a table), its rows filtered
// by `criteria` (by sheet column), the name kept on the range. Parts left as they are stay out of it.
function filterEdit(
	document: XlsxDocument,
	model: XlsxSheetModel,
	target: { readonly table: FilterTable | null; readonly filter: AutoFilter | null; readonly range: SheetRange },
	markup: string,
	criteria: ReadonlyMap<number, SheetFilterCriteria>,
	tableSort?: string | null
): FilterEditParts | SheetRefusal {
	const store = model.store as SheetStore
	const sheet = model.id
	const range = target.range
	const tests = columnTests(
		document,
		model,
		range,
		[...criteria].map(([col, value]) => ({ col, criteria: value }))
	)

	if ("reason" in tests) return tests

	const rows = rowChanges(store, range, passing(document, model, range, tests))

	if (rows === "tooLarge") return { reason: "tooLarge", detail: "rows" }

	const state = refState(document.workbook)

	if (target.table === null) {
		let before: readonly string[]

		try {
			before = state.sectionMarkup(model, "autoFilter")
		} catch (error) {
			if (error instanceof RefRefused) return { reason: "structureLocked", detail: "autoFilter" }

			throw error
		}

		const names = markup === "" ? null : namesWith(document, sheet, range)
		const unchanged = markup === "" ? before.length === 0 : before.length === 1 && before[0] === markup

		return {
			sheet,
			rows,
			section: unchanged ? null : { before, after: markup === "" ? [] : [markup] },
			table: null,
			names: names === null ? null : { before: document.workbook.definedNames.slice(), after: names }
		}
	}

	const part = target.table.info.part
	const after = tableWith(target.table, markup, tableSort)

	return {
		sheet,
		rows,
		section: null,
		table: after === null ? null : { part, contentType: target.table.info.contentType, before: state.heldPart(part), after },
		names: null
	}
}

// Whether an edit changes nothing.
function emptyEdit(parts: FilterEditParts): boolean {
	return (parts.rows === null || parts.rows.rows.length === 0) && parts.section === null && parts.table === null && parts.names === null
}

// Whether a cell of the column's data rows that is not blank shows nothing (a number under ;;;): the list's value "".
function showsNothing(document: XlsxDocument, model: XlsxSheetModel, range: SheetRange, col: number): boolean {
	let found = false

	;(model.store as SheetStore).forEachCell(
		{ startRow: range.startRow + 1, endRow: range.endRow, startCol: col, endCol: col },
		(row, _, slot) => {
			if (found) return

			const cell = readCell(document, model, row, col, slot, true, true)

			found = cell.type !== SortType.BLANK && cell.text === ""
		}
	)

	return found
}

// Criteria of column `col` as the rows are judged by them: a text of no characters is a blank there (readCell), so a
// list naming one (<filter val=""/>, as earlier versions wrote for such cells) lets blanks through, unless the column
// holds another cell that value is.
function judged(
	document: XlsxDocument,
	model: XlsxSheetModel,
	range: SheetRange,
	col: number,
	criteria: SheetFilterCriteria
): SheetFilterCriteria {
	return criteria.kind === "values" && !criteria.blank && criteria.values.includes("") && !showsNothing(document, model, range, col)
		? { ...criteria, blank: true }
		: criteria
}

// Every column's criteria of a filter, by sheet column (a colour filter's colour read from its dxf), or why they cannot
// all be worked out.
function criteriaOf(
	document: XlsxDocument,
	model: XlsxSheetModel,
	filter: AutoFilter,
	range: SheetRange
): Map<number, SheetFilterCriteria> | SheetRefusal {
	const out = new Map<number, SheetFilterCriteria>()

	for (const column of filter.columns) {
		const refusal = unworkable(column)

		if (refusal !== null) return refusal
		if (column.criteria === null) continue

		if (column.criteria.kind === "color") {
			const color = dxfColor(document, column.dxfId ?? -1, column.criteria.cell)

			if (color === undefined) return { reason: "filterCriteria", detail: "colorFilter" }

			out.set(range.startCol + column.colId, { ...column.criteria, color })

			continue
		}

		const col = range.startCol + column.colId

		out.set(col, judged(document, model, range, col, column.criteria))
	}

	return out
}

// --- Advanced filters ---

// Excel's Data > Advanced shown in place, as Excel saves it: no autofilter, the list named _FilterDatabase and the
// criteria range Criteria (§18.2.5, both local to the list's sheet), and the sheet filtered (sheetPr filterMode) until
// the filter is cleared. Its range filters as an autofilter's does (SUBTOTAL, visible-cell edits); Clear shows its
// rows again and Reapply reads the criteria range again.

const CRITERIA_NAME = "_xlnm.Criteria"

function localName(document: XlsxDocument, sheet: SheetId, name: string): XlsxDefinedName | undefined {
	const upper = name.toUpperCase()

	return document.workbook.definedNames.find(entry => entry.sheet === sheet && entry.name.toUpperCase() === upper)
}

// A name's formula as a range of one sheet ("'My data'!$A$1:$C$9"), or null.
function nameArea(document: XlsxDocument, formula: string): { readonly sheet: SheetId; readonly range: SheetRange } | null {
	const bang = formula.lastIndexOf("!")

	if (bang <= 0) return null

	const written = formula.slice(0, bang)
	const quoted = written.length >= 2 && written.startsWith("'") && written.endsWith("'")
	const name = (quoted ? written.slice(1, -1).replaceAll("''", "'") : written).toLowerCase()
	const entry = document.workbook.sheets.find(candidate => candidate.name.toLowerCase() === name)
	const range = parseRangeRef(formula.slice(bang + 1).replaceAll("$", ""))

	return entry === undefined || range === undefined ? null : { sheet: entry.id, range }
}

function areaFormula(document: XlsxDocument, sheet: SheetId, range: SheetRange): string | null {
	const entry = document.workbook.sheet(sheet)

	return entry === undefined ? null : `${quotedSheetName(entry.name)}!${absoluteRange(range)}`
}

// The list an advanced filter shows in place on the sheet, or null for none. Excel keeps a _FilterDatabase name after
// an autofilter is removed: while the sheet has an autofilter or a table filters, filterMode is theirs, not a list's,
// unless this session showed the list so.
function advancedRange(document: XlsxDocument, model: XlsxSheetModel, targets: readonly FilterTarget[]): SheetRange | null {
	const formula = localName(document, model.id, FILTER_DATABASE)?.formula
	const shown = advancedFilters.has(model)

	if (formula === undefined || targets.some(target => target.table === null || (!shown && filters(target)))) return null

	const area = nameArea(document, formula)

	if (area === null || area.sheet !== model.id || area.range.endRow <= area.range.startRow) return null

	return shown || (model.filterMode ?? sourceFilterMode(model)) ? area.range : null
}

// `names` with the sheet's local name `name` on `formula` (null removes it), or why that cannot be written.
function withLocalName(
	names: readonly XlsxDefinedName[],
	sheet: SheetId,
	name: string,
	formula: string | null,
	hidden: boolean
): readonly XlsxDefinedName[] | SheetRefusal {
	const upper = name.toUpperCase()
	const at = names.findIndex(entry => entry.sheet === sheet && entry.name.toUpperCase() === upper)
	const existing = names[at]

	if (existing === undefined) return formula === null ? names : [...names, { name, sheet, formula, hidden, source: null }]
	if (formula === null) return names.filter((_, index) => index !== at)
	if (existing.formula === formula) return names

	const updated = nameWithFormula(existing, formula)

	return updated === null
		? { reason: "structureLocked", detail: "definedNames" }
		: names.map((entry, index) => (index === at ? updated : entry))
}

// The rows of `range` from `range.startRow + 1` to `last` (its first row the labels) that `criteria` (a criteria range,
// null for none) lets through, 1 by index; with `unique`, a row repeating an earlier one that passes does not.
export async function advancedRows(
	document: XlsxDocument,
	model: XlsxSheetModel,
	range: SheetRange,
	last: number,
	criteria: { readonly sheet: SheetId; readonly range: SheetRange } | null,
	unique: boolean,
	slicing?: Slicing
): Promise<Uint8Array | SheetRefusal> {
	const width = range.endCol - range.startCol + 1

	if ((last - range.startRow + 1) * width > 4 * SHEET_MAX_EDIT_CELLS) return { reason: "tooLarge" }

	const read = await advancedCriteriaOf(document, model, range, criteria, slicing)

	if ("reason" in read) return read

	const store = model.store as SheetStore
	const seen = new Set<string>()
	const pass = new Uint8Array(Math.max(0, last - range.startRow))
	const cells: FilterCell[] = new Array<FilterCell>(width).fill(BLANK_CELL)
	// Up to 4 x SHEET_MAX_EDIT_CELLS cells are read: the list yields between rows, its clock asked every 256 cells.
	const clock = slicing === undefined ? undefined : sliceClock(slicing)
	let unchecked = 0

	for (let row = range.startRow + 1; row <= last; row++) {
		unchecked += width

		if (clock !== undefined && unchecked >= 256) {
			unchecked = 0

			if (clock.due) await clock.pause()
		}

		for (let col = range.startCol; col <= range.endCol; col++)
			cells[col - range.startCol] = readCell(document, model, row, col, store.locate(row, col), true)

		let passes = passesCriteria(read, col => cells[col - range.startCol] ?? BLANK_CELL)

		if (passes && unique) {
			const key = cells.map(cell => duplicateKeyPart(cell.text)).join(KEY_SEPARATOR)

			if (seen.has(key)) passes = false
			else seen.add(key)
		}

		if (passes) pass[row - range.startRow - 1] = 1
	}

	return pass
}

// The criteria of an advanced filter, or why they do not read. A comparison's value reads as it would typed into a
// cell (in the session's locale), so dates and percentages compare by their numbers.
async function advancedCriteriaOf(
	document: XlsxDocument,
	model: XlsxSheetModel,
	range: SheetRange,
	criteria: { readonly sheet: SheetId; readonly range: SheetRange } | null,
	slicing: Slicing | undefined
): Promise<AdvancedCriteria | SheetRefusal> {
	if (criteria === null) return { alternatives: [] }

	const labels = new Map<string, number>()

	for (let col = range.endCol; col >= range.startCol; col--) {
		const label = document.cellView(model.id, range.startRow, col).text.trim().toLowerCase()

		if (label !== "") labels.set(label, col)
	}

	const source = await document.ready(criteria.sheet, slicing)
	const store = source.store as SheetStore
	const area = criteria.range
	const locale = document.settings.locale ?? EN_US_LOCALE
	const year = entryYear(document)

	return advancedCriteria(
		labels,
		area.endRow - area.startRow + 1,
		area.endCol - area.startCol + 1,
		(row, col) => {
			const at = { row: area.startRow + row, col: area.startCol + col }
			const slot = store.locate(at.row, at.col)
			const cell = readCell(document, source, at.row, at.col, slot, false)

			return {
				text:
					cell.type === SortType.BLANK
						? ""
						: cell.type === SortType.TEXT
							? cell.text
							: document.cellView(source.id, at.row, at.col).text,
				number: cell.type === SortType.NUMBER ? cell.number : null,
				formula: slot >= 0 && store.formula(slot) >= 0 && cell.type !== SortType.NUMBER && cell.type !== SortType.TEXT
			}
		},
		value => {
			const entry = readEntry(value, false, document.dateBase, locale, year)

			return entry.type === "number" ? entry.value : null
		}
	)
}

// Whether a filter of one of the sheet's tables hides the row: hidden now, and failing that filter's criteria (all its
// hidden rows, where those cannot be worked out here).
function hiddenByTable(document: XlsxDocument, model: XlsxSheetModel, list: SheetRange): (row: number) => boolean {
	const store = model.store as SheetStore
	const filtered: { readonly range: SheetRange; readonly pass: Uint8Array | null }[] = []

	for (const target of filterTargets(document, model, tablesNow(document, model) ?? [])) {
		const { range } = target

		if (target.table === null || !filters(target) || range.startRow >= list.endRow || range.endRow <= list.startRow) continue

		const criteria = criteriaOf(document, model, target.filter, range)
		const tests =
			"reason" in criteria
				? criteria
				: columnTests(
						document,
						model,
						range,
						[...criteria].map(([col, value]) => ({ col, criteria: value }))
					)

		filtered.push({ range, pass: "reason" in tests ? null : passing(document, model, range, tests) })
	}

	if (filtered.length === 0) return () => false

	return row =>
		(rowState(store, row).flags & RowFlag.HIDDEN) !== 0 &&
		filtered.some(({ range, pass }) => row > range.startRow && row <= range.endRow && pass?.[row - range.startRow - 1] !== 1)
}

// An advanced filter shown in place on `list`: its data rows hidden where `pass` (by index) is 0 and shown where 1
// (and past what `pass` covers) but for those a table's filter hides, the sheet's autofilter turned off with the rows
// it hid shown, the names set and the sheet filtered: one step.
export async function advancedFilterInPlace(
	document: XlsxDocument,
	model: XlsxSheetModel,
	list: SheetRange,
	pass: Uint8Array,
	criteria: { readonly sheet: SheetId; readonly range: SheetRange } | null,
	unique: boolean,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	await document.engineBeforeRows(changes)

	const sheet = model.id
	const own = sheetFilter(document, model)
	let section: FilterEditParts["section"] = null

	if (own !== null)
		try {
			section = { before: refState(document.workbook).sectionMarkup(model, "autoFilter"), after: [] }
		} catch (error) {
			if (error instanceof RefRefused) return { refused: { reason: "structureLocked", detail: "autoFilter" } }

			throw error
		}

	const rows: number[] = []
	const hide: boolean[] = []
	const top = Math.min(list.startRow, own?.ref.startRow ?? list.startRow)
	const bottom = Math.max(list.endRow, own?.ref.endRow ?? list.endRow)
	const tableHides = hiddenByTable(document, model, { ...list, startRow: top, endRow: bottom })

	pass.forEach((passes, index) => {
		const row = list.startRow + 1 + index

		rows.push(row)
		hide.push(passes === 0 || tableHides(row))
	})

	// Hidden rows past those read: the list's own, and those of the autofilter turned off outside the list.
	const read = list.startRow + pass.length
	const inList = (row: number): boolean => row > list.startRow && row <= list.endRow

	for (const span of hiddenRowSpans(model))
		for (let row = Math.max(span.first, top + 1); row <= Math.min(span.last, bottom); row++)
			if (!tableHides(row) && (inList(row) ? row > read : own !== null && row > own.ref.startRow && row <= own.ref.endRow)) {
				rows.push(row)
				hide.push(false)
			}

	const changed = rowsHidden(
		model.store as SheetStore,
		rows.length,
		index => rows[index] ?? 0,
		index => hide[index] === true
	)

	if (changed === "tooLarge") return { refused: { reason: "tooLarge", detail: "rows" } }

	const before = document.workbook.definedNames
	const database = areaFormula(document, sheet, list)
	const criteriaFormula = criteria === null ? null : areaFormula(document, criteria.sheet, criteria.range)
	const named = database === null ? before : withLocalName(before, sheet, FILTER_DATABASE, database, true)

	if ("reason" in named) return { refused: named }

	const names = withLocalName(named, sheet, CRITERIA_NAME, criteriaFormula, false)

	if ("reason" in names) return { refused: names }

	return editStep(
		document,
		model,
		{
			sheet,
			rows: changed,
			section,
			table: null,
			names: names === before ? null : { before: before.slice(), after: names.slice() },
			mode: true,
			...advancedChange(model, { unique })
		},
		changes
	)
}

// The advanced filter on `list` cleared: its rows shown but for those a table's filter hides, the sheet no longer
// filtered unless a table's does (the names kept, as Excel keeps them).
async function advancedFilterOff(
	document: XlsxDocument,
	model: XlsxSheetModel,
	list: SheetRange,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const rows: number[] = []
	const tableHides = hiddenByTable(document, model, list)

	for (const span of hiddenRowSpans(model))
		for (let row = Math.max(span.first, list.startRow + 1); row <= Math.min(span.last, list.endRow); row++)
			if (!tableHides(row)) rows.push(row)

	const changed = rowsHidden(
		model.store as SheetStore,
		rows.length,
		index => rows[index] ?? 0,
		() => false
	)

	if (changed === "tooLarge") return { refused: { reason: "tooLarge", detail: "rows" } }

	return editStep(
		document,
		model,
		{ sheet: model.id, rows: changed, section: null, table: null, names: null, ...advancedChange(model, null) },
		changes
	)
}

// The advanced filter on `list` applied again: its criteria range read again from its name.
async function advancedReapply(
	document: XlsxDocument,
	model: XlsxSheetModel,
	list: SheetRange,
	changes: SheetChangeSink,
	slicing: Slicing | undefined
): Promise<SheetHandled> {
	const formula = localName(document, model.id, CRITERIA_NAME)?.formula
	const criteria = formula === undefined ? null : nameArea(document, formula)

	if (formula !== undefined && criteria === null) return { refused: { reason: "criteriaRange", detail: "name" } }

	const unique = advancedFilters.get(model)?.unique ?? false
	const last = Math.min(list.endRow, (model.store as SheetStore).rowExtent - 1)
	const pass = await advancedRows(document, model, list, last, criteria, unique, slicing)

	return "reason" in pass ? { refused: pass } : advancedFilterInPlace(document, model, list, pass, criteria, unique, changes)
}

// --- Commands ---

async function context(document: XlsxDocument, sheet: SheetId): Promise<{ model: XlsxSheetModel; tables: FilterTable[] } | SheetRefusal> {
	const model = await document.ready(sheet)

	try {
		return { model, tables: await loadTables(document, model) }
	} catch (error) {
		if (error instanceof RefRefused) return { reason: "structureLocked", detail: "tables" }

		throw error
	}
}

// The range of the sheet's own autofilter, or null when it has none.
export function sheetFilterRange(document: XlsxDocument, model: XlsxSheetModel): SheetRange | null {
	return sheetFilter(document, model)?.ref ?? null
}

// A filter turned off as filter.toggle turns it off, the rows it hid shown again: the sheet's own (`table` null) or
// a table's buttons. Null when there is none to turn off.
export async function filterOff(
	document: XlsxDocument,
	model: XlsxSheetModel,
	table: FilterTable | null,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	let parts: FilterEditParts | SheetRefusal

	if (table === null) {
		const own = sheetFilter(document, model)

		if (own === null) return null

		await document.engineBeforeRows(changes)
		parts = filterEdit(document, model, { table: null, filter: own, range: own.ref }, "", new Map())
	} else {
		const range = tableFilterRange(table)

		if (table.filter === null || range === null) return null

		await document.engineBeforeRows(changes)
		parts = filterEdit(document, model, { table, filter: table.filter, range }, "", new Map())
	}

	return "reason" in parts ? { refused: parts } : editStep(document, model, parts, changes)
}

// The sheet's tables as they now are, once loaded (loadTables); none before.
export function sheetTables(document: XlsxDocument, model: XlsxSheetModel): readonly FilterTable[] {
	return cacheOf(document).loaded.get(model.id) === true ? (tablesNow(document, model) ?? []) : []
}

async function toggleFilter(
	document: XlsxDocument,
	sheet: SheetId,
	range: SheetRange,
	active: { readonly row: number; readonly col: number },
	changes: SheetChangeSink
): Promise<SheetHandled> {
	if (!inGrid(range)) return { refused: { reason: "tooLarge" } }

	const found = await context(document, sheet)

	if ("reason" in found) return { refused: found }

	await document.engineBeforeRows(changes)

	const { model, tables } = found
	const store = model.store as SheetStore

	// Turning a filter on or off is not among what sheet protection allows (autoFilter only lets existing ones be used).
	if (model.protection !== null) return { refused: { reason: "protectedSheet", detail: "autoFilter" } }

	const own = sheetFilter(document, model)

	if (own !== null) {
		const parts = filterEdit(document, model, { table: null, filter: own, range: own.ref }, "", new Map())

		return "reason" in parts ? { refused: parts } : editStep(document, model, parts, changes)
	}

	const table = tables.find(candidate => within(candidate.info.ref, active.row, active.col))

	if (table !== undefined) {
		const filterRange = tableFilterRange(table)

		if (filterRange === null) return { refused: { reason: "unsupported", detail: "tableHeader" } }

		// Off, the table keeps its sort state; on, it starts with no criteria.
		const markup = table.filter === null ? writeAutoFilter(null, table.prefix, { ref: filterRange, columns: new Map() }) : ""
		const parts = filterEdit(document, model, { table, filter: table.filter, range: filterRange }, markup, new Map())

		return "reason" in parts ? { refused: parts } : editStep(document, model, parts, changes)
	}

	// Whole columns (rows) are filtered as far as the sheet holds anything, their first row at least.
	const list = usedPart(range, Math.max(1, store.rowExtent), Math.max(1, store.colExtent)) ?? range

	// A new filter cannot cross a table or a merge that reaches out of the range's header row.
	if (tables.some(candidate => intersects(candidate.info.ref, list))) return { refused: { reason: "structureLocked", detail: "tables" } }

	const markup = writeAutoFilter(null, model.prefix, { ref: list, columns: new Map() })
	const parts = filterEdit(document, model, { table: null, filter: null, range: list }, markup, new Map())

	if ("reason" in parts) return { refused: parts }

	// The sheet's filter is the autofilter from here on.
	return editStep(document, model, { ...parts, ...advancedChange(model, null) }, changes)
}

// `buttonless`: a table without filter buttons takes the criteria too (a slicer's), its buttons hidden.
export async function setColumn(
	document: XlsxDocument,
	sheet: SheetId,
	row: number,
	col: number,
	criteria: SheetFilterCriteria | null,
	changes: SheetChangeSink,
	buttonless = false
): Promise<SheetHandled> {
	const refusal = criteriaRefusal(criteria)

	if (refusal !== null) return { refused: refusal }

	const found = await context(document, sheet)

	if ("reason" in found) return { refused: found }

	await document.engineBeforeRows(changes)

	const { model, tables } = found
	const at = targetAt(filterTargets(document, model, tables), row, col) ?? (buttonless ? buttonlessTarget(tables, row, col) : undefined)

	if (at === undefined) return { refused: { reason: "unsupported", detail: "noFilter" } }

	const target = grownTarget(model, at, tables)

	const all = criteriaOf(
		document,
		model,
		{ ...target.filter, columns: target.filter.columns.filter(column => target.range.startCol + column.colId !== col) },
		target.range
	)

	if ("reason" in all) return { refused: all }

	if (criteria === null) all.delete(col)
	else all.set(col, judged(document, model, target.range, col, criteria))

	const own = target.filter.columns.find(column => target.range.startCol + column.colId === col)

	if (criteria === null && own === undefined) return null

	const markup = filterWith(document, model, target.filter, target.filter.prefix, target.range, new Map([[col, criteria]]))
	const parts = filterEdit(document, model, target, markup, all)

	if ("reason" in parts) return { refused: parts }

	return emptyEdit(parts) ? null : editStep(document, model, parts, changes)
}

async function clearFilter(
	document: XlsxDocument,
	sheet: SheetId,
	row: number,
	col: number,
	changes: SheetChangeSink
): Promise<SheetHandled> {
	const found = await context(document, sheet)

	if ("reason" in found) return { refused: found }

	await document.engineBeforeRows(changes)

	const { model, tables } = found
	const targets = filterTargets(document, model, tables)
	const target = targetAt(targets, row, col)

	if (target === undefined) {
		const list = advancedRange(document, model, targets)

		return list !== null && within(list, row, col)
			? advancedFilterOff(document, model, list, changes)
			: { refused: { reason: "unsupported", detail: "noFilter" } }
	}

	const clear = new Map<number, SheetFilterCriteria | null>()

	for (const column of target.filter.columns)
		if (column.criteria !== null || column.unknown) clear.set(target.range.startCol + column.colId, null)

	const markup = filterWith(document, model, target.filter, target.filter.prefix, target.range, clear)
	const parts = filterEdit(document, model, target, markup, new Map())

	if ("reason" in parts) return { refused: parts }

	return emptyEdit(parts) ? null : editStep(document, model, parts, changes)
}

async function reapplyFilter(
	document: XlsxDocument,
	sheet: SheetId,
	row: number,
	col: number,
	changes: SheetChangeSink,
	slicing: Slicing | undefined
): Promise<SheetHandled> {
	const found = await context(document, sheet)

	if ("reason" in found) return { refused: found }

	await document.engineBeforeRows(changes)

	const { model, tables } = found
	const targets = filterTargets(document, model, tables)
	const at = targetAt(targets, row, col)

	if (at === undefined) {
		const list = advancedRange(document, model, targets)

		return list !== null && within(list, row, col)
			? advancedReapply(document, model, list, changes, slicing)
			: { refused: { reason: "unsupported", detail: "noFilter" } }
	}

	const target = grownTarget(model, at, tables)

	const all = criteriaOf(document, model, target.filter, target.range)

	if ("reason" in all) return { refused: all }

	// Dynamic periods, averages and thresholds are worked out again, as of now; the rest stays as written.
	const renewed = new Map([...all].filter(([, criteria]) => criteria.kind === "top10" || criteria.kind === "dynamic"))
	const markup = filterWith(document, model, target.filter, target.filter.prefix, target.range, renewed)
	const parts = filterEdit(document, model, target, markup, all)

	if ("reason" in parts) return { refused: parts }

	const filtered = emptyEdit(parts) ? null : await editStep(document, model, parts, changes)
	// The sort state is applied again too, over the rows the filter now shows (as Excel's Reapply does): left alone
	// where it does not read here, protection does not allow sorting, or the sort is refused.
	const keys = document.protects(sheet, "sort") === null ? sortKeysOf(document, target.filter, target.range) : null
	const sorted =
		keys === null
			? null
			: await sortRange(
					document,
					{
						type: "sort.apply",
						sheet,
						range: { ...target.range, startRow: target.range.startRow + 1 },
						orientation: "rows",
						header: false,
						caseSensitive: target.filter.sort?.caseSensitive === true,
						keys
					},
					changes,
					undefined,
					true
				)

	if (sorted === null || "refused" in sorted) return filtered
	if (filtered === null) return sorted

	return {
		bytes: filtered.bytes + sorted.bytes,
		undo: async sink => {
			await sorted.undo(sink)
			await filtered.undo(sink)
		},
		redo: async sink => {
			await filtered.redo(sink)
			await sorted.redo(sink)
		}
	}
}

// A filter's sort state as sort keys over its range (a colour's from its dxf), or null when it has none or one that
// does not read here (left to right, a key outside the range, a sortBy not known).
function sortKeysOf(document: XlsxDocument, filter: AutoFilter, range: SheetRange): SheetSortKey[] | null {
	const sort = filter.sort

	if (sort === null || sort.columnSort || sort.conditions.length === 0 || range.endRow <= range.startRow) return null

	const keys: SheetSortKey[] = []

	for (const condition of sort.conditions) {
		const col = condition.ref.startCol
		const by = condition.by

		if (condition.ref.endCol !== col || col < range.startCol || col > range.endCol || by === null) return null

		if (by === undefined) {
			keys.push({ index: col, descending: condition.descending })

			continue
		}

		switch (by.sortBy) {
			case "cellColor":
			case "fontColor": {
				const color = dxfColor(document, by.dxfId, by.sortBy === "cellColor")

				if (color === undefined) return null

				keys.push({ index: col, descending: condition.descending, by: { kind: by.sortBy, color } })
				break
			}
			case "icon":
				keys.push({ index: col, descending: condition.descending, by: { kind: "icon", iconSet: by.iconSet, iconId: by.iconId } })
				break
			case "value":
				keys.push({ index: col, descending: condition.descending, by: { kind: "list", items: by.customList } })
				break
		}
	}

	return keys
}

// --- The values list ---

function dominantKind(numbers: number, dates: number, texts: number): "text" | "number" | "date" {
	if (dates > 0 && dates >= numbers - dates && dates >= texts) return "date"
	if (numbers > texts) return "number"

	return "text"
}

// `every`: a slicer's list, every value of the column's rows (not only those the other columns' criteria let
// through), each marked with whether such a row holds it (`data`); blanks counted in every row.
export async function filterValues(
	document: XlsxDocument,
	sheet: SheetId,
	row: number,
	col: number,
	limit: number,
	every = false
): Promise<SheetFilterValues | null> {
	// A sheet an edit took away while the request was on its way has no filter.
	if (document.entry(sheet) === undefined) return null

	const found = await context(document, sheet)

	if ("reason" in found) return null

	const { model, tables } = found
	const at = targetAt(filterTargets(document, model, tables), row, col) ?? (every ? buttonlessTarget(tables, row, col) : undefined)

	if (at === undefined) return null

	const target = grownTarget(model, at, tables)

	const store = model.store as SheetStore
	const range = target.range
	const own = target.filter.columns.find(column => range.startCol + column.colId === col)
	const others = criteriaOf(document, model, { ...target.filter, columns: target.filter.columns.filter(column => column !== own) }, range)
	const otherTests =
		"reason" in others
			? []
			: columnTests(
					document,
					model,
					range,
					[...others].map(([c, criteria]) => ({ col: c, criteria }))
				)
	const shown =
		"reason" in otherTests || otherTests.length === 0
			? new Uint8Array(range.endRow - range.startRow).fill(1)
			: passing(document, model, range, otherTests)
	const criteria = own?.criteria ?? null
	const resolved = own === undefined ? null : criteriaOf(document, model, { ...target.filter, columns: [own] }, range)
	const ownTests =
		criteria === null || resolved === null || "reason" in resolved
			? null
			: columnTests(document, model, range, [{ col, criteria: resolved.get(col) ?? criteria }])
	const test = ownTests === null || "reason" in ownTests ? null : (ownTests[0]?.test ?? null)
	const calendar = calendarOf(document.date1904)
	const seen = new Map<string, { value: SortValue; item: SheetFilterItem }>()
	let blanks = 0
	let blankChecked = criteria === null
	let numbers = 0
	let dates = 0
	let texts = 0
	let present = 0
	let more = false
	// Every mode: listed items no let-through row holds yet, the let-through rows with a cell, and those blank.
	let dataless = 0
	let throughPresent = 0
	let throughBlanks = 0

	store.forEachCell({ startRow: range.startRow + 1, endRow: range.endRow, startCol: col, endCol: col }, (r, _, slot) => {
		const through = shown[r - range.startRow - 1] !== 0

		if (!through && !every) return

		// Once the list is full, only the counts and listed items' data flags still change: the rest needs no display
		// text.
		const text = !more || (every && through && dataless > 0)
		const cell = readCell(document, model, r, col, slot, text, true)

		if (every || through) present++
		if (every && through) throughPresent++

		if (cell.type === SortType.BLANK) {
			blanks++

			if (every && through) throughBlanks++

			return
		}

		if (cell.type === SortType.NUMBER) {
			numbers++

			if (cell.date) dates++
		} else texts++

		if (more && !text) return

		const key = cell.text.toLowerCase()
		const known = seen.get(key)

		if (known !== undefined) {
			if (every && through && known.item.data !== true) {
				known.item = { ...known.item, data: true }
				dataless--
			}

			return
		}

		if (more) return

		if (seen.size >= limit) {
			more = true

			return
		}

		const checked = test === null ? true : test.passes(cell, own => cellColor(document, model, r, col, slot, own))
		const parts = cell.date ? calendar(cell.number) : null
		const item: SheetFilterItem = {
			text: cell.text,
			checked,
			...(parts === null ? {} : { date: { year: parts.year, month: parts.month, day: parts.day } }),
			...(every ? { data: through } : {})
		}

		if (every && !through) dataless++

		seen.set(key, { value: sortValueOf(cell, false), item })
	})

	// Rows the store holds no cell for in the column are blank too.
	let throughRows = 0

	for (const value of shown) throughRows += value

	const shownRows = every ? range.endRow - range.startRow : throughRows
	blanks += shownRows - present

	if (blanks > 0 && test !== null) blankChecked = test.passes(BLANK_CELL)

	const items = [...seen.values()].sort((a, b) => compareSortValues(a.value, b.value, false)).map(entry => entry.item)
	const header = document.cellView(sheet, range.startRow, col).text
	const sortCondition = target.filter.sort?.conditions[0]
	const sorted =
		sortCondition !== undefined && sortCondition.ref.startCol === col && sortCondition.ref.endCol === col
			? sortCondition.descending
				? "descending"
				: "ascending"
			: null

	return {
		table: target.table?.info.name ?? null,
		range,
		header,
		items,
		blank:
			blanks === 0
				? null
				: every
					? { checked: blankChecked, data: throughBlanks > 0 || throughRows > throughPresent }
					: { checked: blankChecked },
		more,
		criteria,
		unknown: own?.unknown === true,
		kind: dominantKind(numbers, dates, texts),
		sorted,
		looks:
			range.endRow > range.startRow
				? cellLooksOf(
						document,
						model,
						{ startRow: range.startRow + 1, endRow: range.endRow, startCol: col, endCol: col },
						k => shown[k] === 1
					)
				: { fills: [], fonts: [], icons: [], undecided: false }
	}
}

// --- Layout ---

function buttonsOf(target: FilterTarget): Uint8Array {
	const width = target.range.endCol - target.range.startCol + 1
	const buttons = new Uint8Array(width).fill(FilterButton.SHOWN)

	for (const column of target.filter.columns) {
		if (column.colId >= width) continue

		let bits = column.hiddenButton || !column.showButton ? 0 : FilterButton.SHOWN

		if (column.criteria !== null || column.unknown) bits |= FilterButton.FILTERED

		buttons[column.colId] = bits
	}

	const sort = target.filter.sort

	for (const condition of sort?.conditions ?? []) {
		if (sort?.columnSort === true || condition.ref.startCol !== condition.ref.endCol) continue

		const at = condition.ref.startCol - target.range.startCol

		if (at >= 0 && at < width)
			buttons[at] = (buttons[at] ?? 0) | (condition.descending ? FilterButton.DESCENDING : FilterButton.ASCENDING)
	}

	return buttons
}

function filterLayout(context: SheetReadContext<XlsxDocument>, sheet: SheetId): SheetFilterLayout | undefined {
	const document = context.doc
	const model = document.model(sheet) ?? document.previews.get(sheet)?.model ?? null

	if (model === null) return undefined

	const loaded = cacheOf(document).loaded.get(sheet) === true
	const tables = loaded ? (tablesNow(document, model) ?? []) : []
	const targets = filterTargets(document, model, tables)
	// A table's filter rules the list out (advancedRange): none is shown before the tables are read (the ready hook).
	const advanced = loaded || tableRelationships(document, model).length === 0 ? advancedRange(document, model, targets) : null

	if (targets.length === 0 && advanced === null) return undefined

	return {
		ranges: targets.map(target => ({ table: target.table?.info.name ?? null, range: target.range, buttons: buttonsOf(target) })),
		...(advanced !== null && { advanced })
	}
}

// --- Feature ---

export const filterFeature = defineSheetFeature<XlsxDocument>({
	id: "filter",
	commands: {
		"filter.toggle": {
			info: { write: true },
			run: (context, command) => toggleFilter(context.doc, command.sheet, command.range, command.active, context.changes)
		},
		"filter.column": {
			info: { write: true, protection: "autoFilter" },
			run: (context, command) => setColumn(context.doc, command.sheet, command.row, command.col, command.criteria, context.changes)
		},
		"filter.clear": {
			info: { write: true, protection: "autoFilter" },
			run: (context, command) => clearFilter(context.doc, command.sheet, command.row, command.col, context.changes)
		},
		"filter.reapply": {
			info: { write: true, protection: "autoFilter" },
			run: (context, command) => reapplyFilter(context.doc, command.sheet, command.row, command.col, context.changes, context.slicing)
		}
	},
	queries: {
		"filter.values": {
			run: (context, request) =>
				filterValues(
					context.doc,
					request.sheet,
					request.row,
					request.col,
					Math.max(1, Math.min(MAX_FILTER_VALUES, Math.floor(request.limit)))
				)
		}
	},
	ready: async (context, sheet) => {
		trackFilteredRows(context.doc)

		const model = await context.doc.ready(sheet, context.slicing, context.signal)
		const tables = await loadTables(context.doc, model)

		// The list an advanced filter shows waits for the tables only where the sheet has some (filterLayout).
		return {
			ranges: [],
			layout:
				tables.some(table => table.filter !== null) ||
				(tableRelationships(context.doc, model).length > 0 && localName(context.doc, sheet, FILTER_DATABASE) !== undefined)
		}
	},
	layout: { filters: filterLayout }
})
