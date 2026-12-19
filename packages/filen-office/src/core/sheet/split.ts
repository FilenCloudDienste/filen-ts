import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetSplit } from "./protocol"

// A "view.split" request read against the view it splits (a workbook's sheet view, a text file's session).

export interface SplitRequest {
	// Where the panes divide, in pixels at 100 % from the cells' top left (0 and 0 remove the split).
	readonly x: number
	readonly y: number
	// The top-left pane's first row and column (by default the view's), and the bottom-right pane's (by default the
	// same; on an axis not split, always the same).
	readonly firstRow?: number
	readonly firstCol?: number
	readonly topRow?: number
	readonly leftCol?: number
}

// The largest split position taken: far past any window.
export const SPLIT_MAX = 100_000

// The split a request comes to from a view starting at `topRow` and `leftCol`: null removes it, "refused" when it
// does not fit the sheet.
export function requestedSplit(request: SplitRequest, topRow: number, leftCol: number): SheetSplit | null | "refused" {
	const { x, y } = request
	const firstRow = request.firstRow ?? topRow
	const firstCol = request.firstCol ?? leftCol
	const top = y > 0 ? (request.topRow ?? firstRow) : firstRow
	const left = x > 0 ? (request.leftCol ?? firstCol) : firstCol

	if (
		!Number.isFinite(x) ||
		!Number.isFinite(y) ||
		x < 0 ||
		y < 0 ||
		x > SPLIT_MAX ||
		y > SPLIT_MAX ||
		![firstRow, firstCol, top, left].every(Number.isInteger) ||
		Math.min(firstRow, firstCol, top, left) < 0 ||
		Math.max(firstRow, top) >= SHEET_MAX_ROWS ||
		Math.max(firstCol, left) >= SHEET_MAX_COLS
	)
		return "refused"

	return x === 0 && y === 0 ? null : { x, y, firstRow, firstCol, topRow: top, leftCol: left }
}
