import { formatValue } from "../../sheet/numfmt/index"
import type { SheetRange } from "../../sheet/protocol"
import { XmlEditor, parseXml } from "../../xml/index"
import { refreshChartCaches, type ChartCell, type ChartCells, type ChartSheetCells } from "./cache"
import { chartLayout, chartSource, newChartPart } from "./create"
import type { ChartEditType } from "./edit"
import type { ChartGrouping } from "./model"

// A chart over rows of cells a document holds as its own data (a slide's or a page's chart, its data embedded as a
// one-sheet workbook): the cells as a sheet charts read, and a new chart part over them, as Excel makes one from a
// selection (its first row and column the names).

export const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
// The relationship a chart part names its embedded workbook by (c:externalData, ECMA-376 Part 1 §21.2.2.63).
export const CHART_WORKBOOK_ID = "rId1"
// The cells a chart's own data may hold, counted as the rectangle of its rows (a chart, not a sheet).
export const MAX_CHART_DATA_CELLS = 100_000

// A number shown in a format of its own (a SpreadsheetML format code, ECMA-376 Part 1 §18.8.31: a date, a percentage).
export interface FormattedNumber {
	readonly number: number
	readonly format: string
}

// A cell of a chart's own data: text, a number, a number in a format of its own, or empty.
export type TableCell = string | number | FormattedNumber | null

export type RowsChartCells = ChartCells & { readonly sheets: readonly string[] }

export function isFormatted(cell: TableCell): cell is FormattedNumber {
	return cell !== null && typeof cell === "object"
}

const EMPTY: ChartCell = { kind: "empty", number: Number.NaN, text: "", format: "General" }

// The width of the rectangle rows of cells make (ragged rows count as their longest).
export function rowsWidth(rows: readonly (readonly TableCell[])[]): number {
	let width = 0

	for (const row of rows) if (row.length > width) width = row.length

	return width
}

// Rows of cells as one sheet named `name`.
export function rowsCells(rows: readonly (readonly TableCell[])[], name: string): RowsChartCells {
	const width = rowsWidth(rows)
	const sheet: ChartSheetCells = {
		lastRow: rows.length - 1,
		lastCol: width - 1,
		hidden: () => false,
		hiddenRow: () => false,
		hiddenCol: () => false,
		cell(row, col) {
			const value = rows[row]?.[col] ?? null

			if (value === null || value === "") return EMPTY
			if (typeof value === "number")
				return { kind: "number", number: value, text: formatValue(value, "General").text, format: "General" }
			if (isFormatted(value))
				return { kind: "number", number: value.number, text: formatValue(value.number, value.format).text, format: value.format }

			return { kind: "text", number: Number.NaN, text: value, format: "General" }
		}
	}

	return { sheets: [name], names: () => undefined, sheet: requested => (requested.toUpperCase() === name.toUpperCase() ? sheet : null) }
}

// c:externalData at the chart space's end (newChartPart writes nothing after c:chart).
function withExternalData(bytes: Uint8Array): Uint8Array {
	const document = parseXml(bytes)
	const editor = new XmlEditor(document)

	editor.append(document.documentElement(), `<c:externalData r:id="${CHART_WORKBOOK_ID}"><c:autoUpdate val="0"/></c:externalData>`)

	return editor.serialize()
}

export type RowsChartRefusal = "empty" | "tooLarge" | "noSeries"

// A new chart part of `type` over `rows` on sheet `sheetName`, its caches read from them; `external`: it names its
// embedded workbook (CHART_WORKBOOK_ID). Always transitional: a Strict package opens view-only and takes no new chart.
export function newRowsChart(
	rows: readonly (readonly TableCell[])[],
	type: ChartEditType,
	grouping: ChartGrouping | undefined,
	sheetName: string,
	external: boolean
): { readonly bytes: Uint8Array; readonly cells: RowsChartCells } | { readonly refused: RowsChartRefusal; readonly detail: string } {
	const height = rows.length
	const width = rowsWidth(rows)

	if (height < 1 || width < 1) return { refused: "empty", detail: "a chart without cells" }
	if (height * width > MAX_CHART_DATA_CELLS) return { refused: "tooLarge", detail: `${String(height)} × ${String(width)} cells` }

	const read = rowsCells(rows, sheetName)
	const sheet = read.sheet(sheetName) as ChartSheetCells
	const range: SheetRange = { startRow: 0, startCol: 0, endRow: height - 1, endCol: width - 1 }
	const layout = chartLayout(sheet, range, type)
	const source = chartSource(sheetName, range, layout, type)

	if (source.series.length === 0) return { refused: "noSeries", detail: "a chart without a series" }

	const first = layout.byColumns ? sheet.cell(layout.nameLine ? 1 : 0, 0) : sheet.cell(0, layout.nameLine ? 1 : 0)
	let bytes = newChartPart(source, type, grouping, {
		strict: false,
		date1904: false,
		numericCategories: layout.categoryLine && first.kind === "number"
	})

	if (external) bytes = withExternalData(bytes)

	return { bytes: refreshChartCaches(bytes, read).bytes, cells: read }
}
