import { escapeAttribute } from "../../xml/index"
import { cellRef } from "../../xlsx/write/text"
import { SHEET_MAX_ROWS, type SheetRange } from "../../sheet/protocol"
import type { PivotFunction } from "../../sheet/pivot/compute"
import { pivotArea, readPivotDefinition, type PivotDefinition } from "../../xlsx/pivot/parts"
import { ofSheetName } from "../formula/toOf"
import type { SheetLossyReport } from "./report"
import type { SheetTable } from "./structured"

// Pivot tables (ECMA-376 Part 1 §18.10) as DataPilot tables (ODF 1.3 Part 3 §9.6): the source range, each field's
// orientation, each data field's function, the grand totals, subtotals, a report filter's chosen item and hidden
// items. The table's cells are written as they are; LibreOffice lays the table out again when it is refreshed.

// A pivot table part a worksheet relates to, with its cache.
export interface SheetPivotPart {
	readonly sheet: string
	readonly table: Uint8Array
	// The cache part's path (null for none), and its bytes (null when unread).
	readonly cachePath: string | null
	readonly cache: Uint8Array | null
}

// table:function (ODF 1.3 Part 3 §19.643).
const FUNCTIONS: Readonly<Record<PivotFunction, string>> = {
	sum: "sum",
	count: "count",
	average: "average",
	max: "max",
	min: "min",
	product: "product",
	countNums: "countnums",
	stdDev: "stdev",
	stdDevp: "stdevp",
	var: "var",
	varp: "varp"
}

// Why a table cannot be laid out again here that only changes how it looks, not what it shows: a DataPilot table
// holds none of these and lays itself out on refresh.
const LAYOUT_ONLY: ReadonlySet<string> = new Set([
	"field headers hidden",
	"merged labels",
	"outline form",
	"mixed layout forms",
	"subtotal position",
	"report filter arrangement",
	"items without data",
	"item order",
	"sorting",
	"collapsed items",
	"values position",
	"values on rows"
])

// Why a table's source is not a range of this workbook's cells as they are: another workbook, no worksheet source,
// fields or items calculated or grouped from the cells. A DataPilot table written from it would refresh from other data.
const SOURCE_REFUSALS: readonly string[] = [
	"cache",
	"source",
	"external source",
	"calculated field",
	"grouped field",
	"calculated items",
	"OLAP"
]

function dataLayout(orientation: "row" | "column"): string {
	return `<table:data-pilot-field table:source-field-name="Data" table:orientation="${orientation}" table:is-data-layout-field="true"/>`
}

function attr(name: string, value: string): string {
	return ` ${name}="${escapeAttribute(value)}"`
}

function address(sheet: string, range: SheetRange): string {
	const quoted = ofSheetName(sheet)

	return `${quoted}.${cellRef(range.startRow, range.startCol)}:${quoted}.${cellRef(range.endRow, range.endCol)}`
}

export interface PivotSheets {
	// The sheet's name as the workbook spells it, undefined for none.
	name(sheet: string): string | undefined
	// The last row holding a cell, -1 for none.
	lastRow(sheet: string): number
}

// The source's sheet and range: a worksheet range (whole columns stopping at the sheet's last row), or a table's
// cells without its totals row. Null when it is neither, or when the cache is not those cells as they are.
function sourceOf(
	definition: PivotDefinition,
	host: string,
	tables: ReadonlyMap<string, SheetTable>,
	sheets: PivotSheets
): { sheet: string; range: SheetRange } | null {
	const source = definition.source

	if (source === null || SOURCE_REFUSALS.some(why => definition.refreshRefusals.has(why))) return null

	if (source.name !== null) {
		const table = tables.get(source.name.toUpperCase())

		if (table === undefined) return null

		return { sheet: table.sheet, range: { ...table.ref, endRow: Math.max(table.ref.startRow, table.ref.endRow - table.totalsRows) } }
	}

	const sheet = sheets.name(source.sheet ?? host)

	if (sheet === undefined || source.ref === null) return null

	const range = source.ref

	return {
		sheet,
		range:
			range.endRow >= SHEET_MAX_ROWS - 1
				? { ...range, endRow: Math.max(range.startRow, Math.min(range.endRow, sheets.lastRow(sheet))) }
				: range
	}
}

// One DataPilot table, and whether it shows what the pivot table shows: false where a setting it does not hold
// (another kind of item filter, a calculation the source does not hold) changes the result.
function dataPilotTable(
	part: SheetPivotPart,
	definition: PivotDefinition,
	name: string,
	source: { sheet: string; range: SheetRange }
): { markup: string; whole: boolean } {
	const { layout, fieldNames } = definition
	let whole = definition.dateFilters.size === 0
	const onAxis = new Set([...layout.rows, ...layout.cols, ...layout.filters])

	for (const why of definition.refreshRefusals) if (!LAYOUT_ONLY.has(why)) whole = false

	// A member is named by its text (numbers and dates by how LibreOffice formats them, which is not known here).
	const textOf = (field: number, key: string): string | undefined => definition.memberTexts.get(field)?.get(key)

	// Hidden items are any field's (one on no axis filters the records); a report filter with an item chosen shows that
	// item alone.
	const level = (field: number, subtotals: boolean, hides: boolean): string => {
		const members: string[] = []

		if (hides)
			for (const key of layout.hidden.get(field) ?? []) {
				const text = textOf(field, key)

				if (text === undefined) whole = false
				else members.push(`<table:data-pilot-member${attr("table:name", text)} table:display="false"/>`)
			}

		const totals = subtotals
			? layout.noSubtotals.has(field)
				? ""
				: '<table:data-pilot-subtotals><table:data-pilot-subtotal table:function="auto"/></table:data-pilot-subtotals>'
			: ""
		const inner = `${totals}${members.length === 0 ? "" : `<table:data-pilot-members>${members.join("")}</table:data-pilot-members>`}`

		return inner === "" ? "" : `<table:data-pilot-level>${inner}</table:data-pilot-level>`
	}

	const field = (index: number, orientation: string, extra: string, subtotals: boolean, hides: boolean): string => {
		const inner = level(index, subtotals, hides)

		return `<table:data-pilot-field${attr("table:source-field-name", fieldNames[index] ?? "")}${attr("table:orientation", orientation)}${extra}${inner === "" ? "/>" : `>${inner}</table:data-pilot-field>`}`
	}

	const fields: string[] = []
	// More than one data field: their captions a field of their own (Excel's Σ Values), where the table puts them
	// (after the column fields when it does not say). A field's place on its axis is its order among the axis's.
	const values = layout.values.length > 1 ? (definition.valuesField ?? { axis: "column", at: layout.cols.length }) : null
	const axis = (indexes: readonly number[], orientation: "row" | "column"): void => {
		indexes.forEach((index, at) => {
			if (values?.axis === orientation && values.at === at) fields.push(dataLayout(orientation))

			fields.push(field(index, orientation, "", true, true))
		})

		if (values?.axis === orientation && values.at >= indexes.length) fields.push(dataLayout(orientation))
	}

	axis(layout.rows, "row")
	axis(layout.cols, "column")

	for (const index of layout.filters) {
		const chosen = layout.pageItems?.get(index)
		const text = chosen === undefined ? undefined : textOf(index, chosen)

		if (chosen !== undefined && text === undefined) whole = false

		// table:selected-page is required on a page field; with no item chosen it is written empty and marked ignored
		// (loext:ignore-selected-page, as LibreOffice writes it), the hidden members filtering instead.
		const page = text === undefined ? ' table:selected-page="" loext:ignore-selected-page="true"' : attr("table:selected-page", text)

		fields.push(field(index, "page", page, false, chosen === undefined))
	}

	for (const index of layout.hidden.keys()) if (!onAxis.has(index)) fields.push(field(index, "hidden", "", false, true))

	for (const value of layout.values) fields.push(field(value.field, "data", attr("table:function", FUNCTIONS[value.fn]), false, false))

	const grand =
		layout.rowGrandTotals && layout.colGrandTotals ? "both" : layout.rowGrandTotals ? "row" : layout.colGrandTotals ? "column" : "none"

	// No filter button: Excel has none, and LibreOffice's takes a row above the table.
	return {
		markup:
			`<table:data-pilot-table${attr("table:name", name)}${attr("table:target-range-address", address(part.sheet, pivotArea(definition.location)))}${attr("table:grand-total", grand)} table:show-filter-button="false">` +
			`<table:source-cell-range${attr("table:cell-range-address", address(source.sheet, source.range))}/>${fields.join("")}</table:data-pilot-table>`,
		whole
	}
}

// The workbook's pivot tables as a table:data-pilot-tables element ("" for none). A table whose source is not a range
// of this workbook stays as its cells, reported; one converted without all it shows is reported too.
export function dataPilotTables(
	parts: readonly SheetPivotPart[],
	tables: ReadonlyMap<string, SheetTable>,
	sheets: PivotSheets,
	date1904: boolean,
	report: SheetLossyReport
): string {
	const written: string[] = []
	// DataPilot table names are the document's (Excel's are each sheet's own).
	const taken = new Set<string>()

	for (const part of parts) {
		let definition: PivotDefinition

		try {
			definition = readPivotDefinition(part.table, part.cache, date1904, { memberTexts: true })
		} catch {
			report.note("pivotTable", part.sheet)

			continue
		}

		const source = sourceOf(definition, part.sheet, tables, sheets)

		const { layout } = definition

		if (source === null || layout.rows.length + layout.cols.length + layout.filters.length + layout.values.length === 0) {
			report.note("pivotTable", part.sheet)

			continue
		}

		const base = definition.name === "" ? "DataPilot" : definition.name
		let name = base

		for (let n = 2; taken.has(name.toUpperCase()); n++) name = `${base}_${String(n)}`

		taken.add(name.toUpperCase())

		const { markup, whole } = dataPilotTable(part, definition, name, source)

		if (!whole) report.note("pivotTable", part.sheet)

		written.push(markup)
	}

	return written.length === 0 ? "" : `<table:data-pilot-tables>${written.join("")}</table:data-pilot-tables>`
}
