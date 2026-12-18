import { relativeTarget } from "../../../opc/index"
import { CHART_WORKBOOK_ID, XLSX_CONTENT_TYPE } from "../../../xlsx/charts/rows"
import { CHART_CONTENT_TYPE } from "../../objects/chart"
import { DocxWriteError } from "../values"
import type { SaveParts } from "./index"

// Parts of new charts: each chart written becomes a part word/charts/chartN.xml with its workbook
// word/embeddings/Microsoft_Excel_Worksheet{N}.xlsx (the names Word gives them), and one chart relationship from the
// story part showing it. Every chart frame has parts of its own, as in Word (a copy's data is its own to edit).

export const CHART_RELATIONSHIP = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart"
const PACKAGE_RELATIONSHIP = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/package"

function freeNumbered(parts: SaveParts, name: (n: number) => string): string {
	for (let n = 1; ; n++) {
		const candidate = name(n)

		if (parts.freeName(candidate) === candidate) return candidate
	}
}

// The relationship id from story part `part` to a new part holding the chart of media handle `chart`, its data the
// workbook of handle `workbook`.
export function chartRelationship(parts: SaveParts, part: string, chart: number, workbook: number): string {
	const media = parts.context.media
	const chartBytes = media.bytes(chart)
	const workbookBytes = media.bytes(workbook)

	if (chartBytes === undefined || workbookBytes === undefined)
		throw new DocxWriteError("missingSource", `The chart of media ${String(chart)}`)

	const workbookName = freeNumbered(parts, n => `word/embeddings/Microsoft_Excel_Worksheet${n === 1 ? "" : String(n - 1)}.xlsx`)

	parts.add(workbookName, workbookBytes, XLSX_CONTENT_TYPE)

	const chartName = freeNumbered(parts, n => `word/charts/chart${String(n)}.xml`)

	parts.add(chartName, chartBytes, CHART_CONTENT_TYPE, {
		relationships: [{ id: CHART_WORKBOOK_ID, type: PACKAGE_RELATIONSHIP, target: relativeTarget(chartName, workbookName) }]
	})

	return parts.relationship(part, { type: CHART_RELATIONSHIP, target: relativeTarget(part, chartName) })
}
