import {
	SHEET_MAX_COLS,
	type SheetRange,
	type SheetSparklineGroup,
	type SparklineGroupPatch,
	type SparklineKind
} from "@filen/office/core/sheet"
import type { PreviewKey } from "@/lib/i18n"

// The Insert Sparklines dialog's defaults and the sparkline menu's choices, as Excel's Sparkline tab offers them.

export const SPARKLINE_KINDS: readonly { readonly kind: SparklineKind; readonly key: PreviewKey }[] = [
	{ kind: "line", key: "previewSheetSparklineLine" },
	{ kind: "column", key: "previewSheetSparklineColumn" },
	{ kind: "stacked", key: "previewSheetSparklineWinLoss" }
]

export type SparklinePoint = "high" | "low" | "negative" | "first" | "last" | "markers"

// The points a group can mark (Excel's Show group), in its order.
export const SPARKLINE_POINTS: readonly { readonly point: SparklinePoint; readonly key: PreviewKey }[] = [
	{ point: "high", key: "previewSheetSparklineHigh" },
	{ point: "low", key: "previewSheetSparklineLow" },
	{ point: "negative", key: "previewSheetSparklineNegative" },
	{ point: "first", key: "previewSheetSparklineFirst" },
	{ point: "last", key: "previewSheetSparklineLast" },
	{ point: "markers", key: "previewSheetSparklineMarkers" }
]

const LAST_COL = SHEET_MAX_COLS - 1

function intersects(a: SheetRange, b: SheetRange): boolean {
	return a.startRow <= b.endRow && b.startRow <= a.endRow && a.startCol <= b.endCol && b.startCol <= a.endCol
}

// The first group with a sparkline in the selection, undefined for none.
export function sparklineGroupIn(
	groups: readonly SheetSparklineGroup[] | undefined,
	selection: readonly SheetRange[]
): SheetSparklineGroup | undefined {
	return groups?.find(group => group.ranges.some(range => selection.some(selected => intersects(range, selected))))
}

// Where the dialog proposes the sparklines of `data` go: the column right of it, one cell per row (the cell right of
// a single row); null at the sheet's last column.
export function defaultLocation(data: SheetRange): SheetRange | null {
	const col = data.endCol + 1

	if (col > LAST_COL) return null

	return data.startRow === data.endRow
		? { startRow: data.startRow, startCol: col, endRow: data.startRow, endCol: col }
		: { startRow: data.startRow, startCol: col, endRow: data.endRow, endCol: col }
}

// A group's point shown or hidden.
export function pointPatch(point: SparklinePoint, shown: boolean): SparklineGroupPatch {
	return { [point]: shown }
}
