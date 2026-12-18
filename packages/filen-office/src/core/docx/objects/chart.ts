import type { Slicing } from "../../slicing"
import type { ChartEditType } from "../../xlsx/charts/edit"
import type { ChartGrouping } from "../../xlsx/charts/model"
import { CHART_TYPE } from "../../xlsx/charts/parts"
import { newRowsChart, type TableCell } from "../../xlsx/charts/rows"
import { cellsWorkbookXlsx } from "../../xlsx/convert/text"

// A new chart's parts: its DrawingML chart over cells, and the one-sheet workbook it names as its data
// (c:externalData, ECMA-376 Part 1 §21.2.2.63), as Word embeds one for Edit Data.

export const CHART_CONTENT_TYPE = CHART_TYPE
// The sheet a new chart's data is on (Word's own name for it).
const CHART_DATA_SHEET = "Sheet1"

// The chart part and workbook of a new chart of `type` over `cells`; undefined when they make no chart (no cells,
// too many, no series).
export async function newChartParts(
	cells: readonly (readonly TableCell[])[],
	type: ChartEditType,
	grouping: ChartGrouping | undefined,
	slicing?: Slicing
): Promise<{ readonly chart: Uint8Array; readonly workbook: Uint8Array } | undefined> {
	const made = newRowsChart(cells, type, grouping, CHART_DATA_SHEET, true)

	if ("refused" in made) return undefined

	const workbook = await cellsWorkbookXlsx(cells, CHART_DATA_SHEET, slicing === undefined ? {} : { slicing })

	return workbook.ok ? { chart: made.bytes, workbook: workbook.bytes } : undefined
}
