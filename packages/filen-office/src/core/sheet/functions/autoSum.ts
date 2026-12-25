import { rangeName } from "../refs/cellRef"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../protocol"

// AutoSum (Alt+=, Excel's "Use AutoSum to sum numbers" on support.microsoft.com): a SUM of the numbers next to the
// selection. One cell (or one merge): the numbers above it, else those to its left, as the entry to finish (Excel opens
// the formula for the user to check); none, an empty SUM() to fill in. Several blank cells: each column's sum of the
// numbers above, else each row's of those to the left. A block: its columns' sums in its empty last row (or, with none,
// in the first free row below it), or its rows' sums in its empty last column; with both empty, both and a grand total.
// Cells that hold something are never written over, and cells a merge covers get no sum.

declare module "../protocol" {
	interface SheetQueryMap {
		autoSum: {
			request: { readonly sheet: SheetId; readonly range: SheetRange; readonly active: SheetCell }
			result: SheetAutoSum
		}
	}
}

export type SheetAutoSum =
	// The entry to open in the active cell (with the caret before its last parenthesis).
	| { readonly kind: "edit"; readonly entry: string }
	// Sums written at once.
	| { readonly kind: "fill"; readonly cells: readonly { readonly row: number; readonly col: number; readonly entry: string }[] }

// One sheet's cells as AutoSum reads them.
export interface AutoSumCells {
	// The cell holds a number (a value, or a formula's numeric result).
	number(row: number, col: number): boolean
	// The cell holds anything at all.
	filled(row: number, col: number): boolean
}

// The run of numbers that ends next to (row, col) going up or left, as a range; null when the cell there holds none.
// Leading blanks between the cell and the numbers are passed over, as Excel's AutoSum reaches past them.
function run(cells: AutoSumCells, row: number, col: number, up: boolean): SheetRange | null {
	let at = up ? row - 1 : col - 1

	while (at >= 0 && !(up ? cells.filled(at, col) : cells.filled(row, at))) at--

	if (at < 0 || !(up ? cells.number(at, col) : cells.number(row, at))) return null

	const end = at

	while (at - 1 >= 0 && (up ? cells.number(at - 1, col) : cells.number(row, at - 1))) at--

	return up ? { startRow: at, startCol: col, endRow: end, endCol: col } : { startRow: row, startCol: at, endRow: row, endCol: end }
}

function sum(range: SheetRange): string {
	return `=SUM(${rangeName(range)})`
}

const EMPTY_SUM: SheetAutoSum = { kind: "edit", entry: "=SUM()" }

// The range's row (`rows`) or column `line` holds nothing.
function lineEmpty(cells: AutoSumCells, range: SheetRange, line: number, rows: boolean): boolean {
	if (rows) {
		for (let col = range.startCol; col <= range.endCol; col++) if (cells.filled(line, col)) return false
	} else {
		for (let row = range.startRow; row <= range.endRow; row++) if (cells.filled(row, line)) return false
	}

	return true
}

// The first free row (`rows`) or column from `line` on: nothing in the range's cells of it, and none of them covered by
// a merge, whose first cell alone would hold a sum. Null when the sheet ends first.
export function freeLine(cells: AutoSumCells, merges: ArrayLike<number>, range: SheetRange, line: number, rows: boolean): number | null {
	const limit = rows ? SHEET_MAX_ROWS : SHEET_MAX_COLS
	const along = rows ? 0 : 1
	const across = 1 - along
	const from = rows ? range.startCol : range.startRow
	const to = rows ? range.endCol : range.endRow
	let at = line

	while (at < limit) {
		if (!lineEmpty(cells, range, at, rows)) {
			at++

			continue
		}

		let next = at

		for (let k = 0; k + 3 < merges.length && next === at; k += 4) {
			const start = merges[k + along] ?? 0
			const end = merges[k + 2 + along] ?? 0
			const first = merges[k + across] ?? 0
			const last = Math.min(to, merges[k + 2 + across] ?? 0)

			if (start <= at && at <= end && first <= to && from <= last && (start < at || first < from || last > first)) next = end + 1
		}

		if (next === at) return at

		at = next
	}

	return null
}

// The places along row (`rows`) or column `line` that merges cover, their first cells left out.
function coveredAlong(merges: ArrayLike<number>, range: SheetRange, line: number, rows: boolean): ReadonlySet<number> {
	const along = rows ? 0 : 1
	const across = 1 - along
	const from = rows ? range.startCol : range.startRow
	const to = rows ? range.endCol : range.endRow
	const covered = new Set<number>()

	for (let k = 0; k + 3 < merges.length; k += 4) {
		const start = merges[k + along] ?? 0

		if (line < start || line > (merges[k + 2 + along] ?? 0)) continue

		const first = (merges[k + across] ?? 0) + (start === line ? 1 : 0)
		const end = Math.min(to, merges[k + 2 + across] ?? 0)

		for (let at = Math.max(from, first); at <= end; at++) covered.add(at)
	}

	return covered
}

// The cell holds nothing and no merge covers it.
function cellFree(cells: AutoSumCells, merges: ArrayLike<number>, row: number, col: number): boolean {
	return !cells.filled(row, col) && coveredAlong(merges, { startRow: row, startCol: col, endRow: row, endCol: col }, row, true).size === 0
}

// A merge brings a number into row (`rows`) or column `line` from one between the range's first and it, so the line's sum
// there would be missing. From the range's first line, that number is all there is and needs no sum.
function mergedNumber(cells: AutoSumCells, merges: ArrayLike<number>, range: SheetRange, line: number, rows: boolean): boolean {
	const along = rows ? 0 : 1
	const across = 1 - along
	const first = rows ? range.startRow : range.startCol
	const from = rows ? range.startCol : range.startRow
	const to = rows ? range.endCol : range.endRow

	for (let k = 0; k + 3 < merges.length; k += 4) {
		const start = merges[k + along] ?? 0

		if (start <= first || start >= line || line > (merges[k + 2 + along] ?? 0)) continue
		if ((merges[k + across] ?? 0) > to || from > (merges[k + 2 + across] ?? 0)) continue
		if (cells.number(merges[k] ?? 0, merges[k + 1] ?? 0)) return true
	}

	return false
}

// The range's own last row (`rows`) or column when it is empty; from merges that cover all of it, back to the one they
// start in. The first free one after the range when a merged number reaches into it.
function ownLine(cells: AutoSumCells, merges: ArrayLike<number>, range: SheetRange, rows: boolean): number | null {
	const first = rows ? range.startRow : range.startCol
	const width = rows ? range.endCol - range.startCol + 1 : range.endRow - range.startRow + 1

	for (let line = rows ? range.endRow : range.endCol; line >= first && lineEmpty(cells, range, line, rows); line--)
		if (coveredAlong(merges, range, line, rows).size < width)
			return mergedNumber(cells, merges, range, line, rows)
				? freeLine(cells, merges, range, (rows ? range.endRow : range.endCol) + 1, rows)
				: line

	return null
}

// The sums a selection of blank cells gets: in its first row of the numbers above, or in its first column of those to
// the left. A single column looks left first; the other way only when the first finds no numbers.
function besideNumbers(cells: AutoSumCells, merges: ArrayLike<number>, range: SheetRange): SheetAutoSum {
	const upFirst = range.endCol > range.startCol

	for (const up of [upFirst, !upFirst]) {
		const line = up ? range.startRow : range.startCol
		const covered = coveredAlong(merges, range, line, up)
		const out: { row: number; col: number; entry: string }[] = []

		for (let at = up ? range.startCol : range.startRow; at <= (up ? range.endCol : range.endRow); at++) {
			if (covered.has(at)) continue

			const row = up ? line : at
			const col = up ? at : line
			const target = run(cells, row, col, up)

			if (target !== null) out.push({ row, col, entry: sum(target) })
		}

		if (out.length > 0) return { kind: "fill", cells: out }
	}

	return EMPTY_SUM
}

function blank(cells: AutoSumCells, range: SheetRange): boolean {
	for (let row = range.startRow; row <= range.endRow; row++) if (!lineEmpty(cells, range, row, true)) return false

	return true
}

// The range is one whole merge.
export function isMerge(merges: ArrayLike<number>, range: SheetRange): boolean {
	for (let k = 0; k + 3 < merges.length; k += 4)
		if (
			merges[k] === range.startRow &&
			merges[k + 1] === range.startCol &&
			merges[k + 2] === range.endRow &&
			merges[k + 3] === range.endCol
		)
			return true

	return false
}

// `merges`: the sheet's, as quads of first row, first column, last row and last column.
export function autoSum(
	cells: AutoSumCells,
	range: SheetRange,
	active: { readonly row: number; readonly col: number },
	merges: ArrayLike<number> = []
): SheetAutoSum {
	const { startRow, startCol, endRow, endCol } = range
	const single = startRow === endRow && startCol === endCol ? active : isMerge(merges, range) ? { row: startRow, col: startCol } : null

	if (single !== null) {
		const target = run(cells, single.row, single.col, true) ?? run(cells, single.row, single.col, false)

		return target === null ? EMPTY_SUM : { kind: "edit", entry: sum(target) }
	}

	if (blank(cells, range)) return besideNumbers(cells, merges, range)

	const oneRow = startRow === endRow
	const ownRow = ownLine(cells, merges, range, true)
	const ownCol = ownLine(cells, merges, range, false)
	// The column the rows' sums go in, and the row the columns' sums go in. A one-row selection sums along the row, into
	// its empty last cell or the first free one after it.
	const intoCol = ownCol ?? (oneRow ? freeLine(cells, merges, range, endCol + 1, false) : null)
	const intoRow = ownRow ?? (oneRow || intoCol !== null ? null : freeLine(cells, merges, range, endRow + 1, true))
	const lastRow = ownRow === null ? endRow : Math.min(endRow, ownRow - 1)
	const lastCol = ownCol === null ? endCol : Math.min(endCol, ownCol - 1)
	const out: { row: number; col: number; entry: string }[] = []
	let whole = true

	if (intoCol !== null) {
		const covered = coveredAlong(merges, range, intoCol, false)

		for (let row = startRow; row <= lastRow; row++)
			if (covered.has(row)) whole = false
			else out.push({ row, col: intoCol, entry: sum({ startRow: row, startCol, endRow: row, endCol: lastCol }) })
	}

	if (intoRow !== null) {
		const covered = coveredAlong(merges, range, intoRow, true)

		for (let col = startCol; col <= lastCol; col++)
			if (covered.has(col)) whole = false
			else out.push({ row: intoRow, col, entry: sum({ startRow, startCol: col, endRow: lastRow, endCol: col }) })

		// Both the last row and the last column empty: the corner is the sum of the last row (LibreOffice's AutoSum, the
		// tie-break where Microsoft's page is silent), or of the numbers when a merge leaves out one of the sums. With both
		// totals after the range, it is a cell neither search looked at.
		if (intoCol !== null && cellFree(cells, merges, intoRow, intoCol))
			out.push({
				row: intoRow,
				col: intoCol,
				entry: sum(
					whole
						? { startRow: intoRow, startCol, endRow: intoRow, endCol: lastCol }
						: { startRow, startCol, endRow: lastRow, endCol: lastCol }
				)
			})
	}

	return out.length === 0 ? EMPTY_SUM : { kind: "fill", cells: out }
}
