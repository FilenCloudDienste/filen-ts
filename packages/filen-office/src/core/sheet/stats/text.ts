import { trimmedFieldNumeric } from "../csv/csvView"
import { EN_US_LOCALE, localizedNumber } from "../input/locale"
import { formatGeneral } from "../numfmt"
import type { SheetQueryRequest } from "../protocol"
import { defineSheetFeature, type SheetReadContext } from "../registry"
import { ERRORS } from "../sort/text"
import type { TextSheetDocument } from "../text"
import { SelectionStatsWalk, type SheetSelectionStats } from "./stats"

// The status bar's summary over a text file's fields, read as sorting reads them: a field that shows as a number is
// the number the session's locale reads it as, an error text an error, the rest text.

const HASH = 35

export async function textSelectionStats(
	context: SheetReadContext<TextSheetDocument>,
	request: SheetQueryRequest<"selectionStats">
): Promise<SheetSelectionStats> {
	const rows = context.doc.rows
	const locale = context.doc.settings.locale ?? EN_US_LOCALE
	const walk = new SelectionStatsWalk<true>(context, request)

	scan: for (let index = walk.firstRange; index < request.ranges.length; index++) {
		const range = request.ranges[index]

		if (range === undefined) continue

		const lastRow = Math.min(range.endRow, rows.length - 1)

		for (let row = walk.firstRow(index, range); row <= lastRow; row++) {
			const fields = rows[row] ?? []
			const lastCol = Math.min(range.endCol, fields.length - 1)

			for (let col = range.startCol; col <= lastCol; col++) {
				const text = fields[col] ?? ""

				if (text === "") continue

				const trimmed = text.trim()
				const number = trimmedFieldNumeric(trimmed, locale) ? localizedNumber(trimmed, locale) : null

				if (number !== null && Number.isFinite(number.value)) walk.number(number.value, true)
				// Every error text starts with "#": no other field is looked up.
				else if (trimmed.charCodeAt(0) === HASH && ERRORS.has(trimmed.toUpperCase())) walk.fail()
				else walk.text()
			}

			if (walk.due(Math.max(0, lastCol - range.startCol + 1)) && (await walk.stops(index, row + 1))) break scan
		}
	}

	return walk.result((_format, value) => formatGeneral(value, locale.decimal))
}

export const textSelectionStatsFeature = defineSheetFeature<TextSheetDocument>({
	id: "selectionStats",
	queries: {
		selectionStats: { run: textSelectionStats }
	}
})
