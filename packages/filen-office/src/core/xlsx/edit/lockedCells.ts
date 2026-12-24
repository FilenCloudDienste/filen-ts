import type { SheetId, SheetRange } from "../../sheet/protocol"
import type { SheetStore } from "../model/store"
import { RowFlag, type XlsxSheetModel } from "../model/types"
import type { XlsxDocument } from "./document"

type Locks = (style: number) => boolean

// The columns `from`..`to` whose format locks their empty cells, as [first, last] spans in ascending order.
function lockedColumns(model: XlsxSheetModel, from: number, to: number, locks: Locks): [number, number][] {
	const spans: [number, number][] = []
	const add = (first: number, last: number, style: number): void => {
		if (first <= last && locks(style)) spans.push([first, last])
	}
	let next = from

	for (const range of model.cols.filter(entry => entry.style >= 0).sort((a, b) => a.first - b.first)) {
		const first = Math.max(next, range.first)
		const last = Math.min(to, range.last)

		if (first > last) continue

		add(next, first - 1, 0)
		add(first, last, range.style)
		next = last + 1
	}

	add(next, to, 0)

	return spans
}

function widthWithin(spans: readonly (readonly [number, number])[], first: number, last: number): number {
	let width = 0

	for (const span of spans) width += Math.max(0, Math.min(last, span[1]) - Math.max(first, span[0]) + 1)

	return width
}

// Whether a protected sheet's `range` holds a locked cell, blank ones included (document.locked of every cell): blank
// cells are counted by the runs, rows and columns that give them their format (document.startingStyle), not visited.
export function holdsLockedCell(document: XlsxDocument, sheet: SheetId, range: SheetRange): boolean {
	const model = document.model(sheet)

	if (model === null || model.protection === null) return false

	const { startRow, startCol, endRow, endCol } = range
	const locks: Locks = style => document.styles.locked(style)
	const runs = model.styleRuns
	const columns = lockedColumns(model, startCol, endCol, locks)
	const columnsWidth = widthWithin(columns, startCol, endCol)
	const wholeRow: [number, number][] = [[startCol, endCol]]
	// Whether a blank cell of rows `first`..`last` is locked: `spans` (`width` columns) lock those outside runs, and
	// `held` and `heldInRuns` cells of them are not blank.
	const blankLocked = (
		first: number,
		last: number,
		spans: readonly (readonly [number, number])[],
		width: number,
		held: number,
		heldInRuns: number
	): boolean => {
		let blank = width * (last - first + 1) - held
		let blankInRuns = -heldInRuns

		runs?.forEach({ startRow: first, startCol, endRow: last, endCol }, (fromRow, fromCol, toRow, toCol, style) => {
			const rows = toRow - fromRow + 1

			blank -= rows * widthWithin(spans, fromCol, toCol)

			if (locks(style)) blankInRuns += rows * (toCol - fromCol + 1)
		})

		return blank > 0 || blankInRuns > 0
	}
	let next = startRow

	for (const block of (model.store as SheetStore).blocks) {
		if (block.firstRow > endRow) break
		if (block.lastRow < startRow) continue

		for (let i = 0; i < block.rowCount; i++) {
			const row = block.firstRow + (block.rows[i] ?? 0)

			if (row < startRow) continue
			if (row > endRow) break
			// The rows before it that hold nothing of their own.
			if (row > next && blankLocked(next, row - 1, columns, columnsWidth, 0, 0)) return true

			next = row + 1

			const own = ((block.rowFlags[i] ?? 0) & RowFlag.CUSTOM_FORMAT) !== 0 ? (block.rowStyles[i] ?? -1) : -1
			const ownLocks = own >= 0 && locks(own)
			const spans = own < 0 ? columns : ownLocks ? wholeRow : []
			const width = own < 0 ? columnsWidth : ownLocks ? endCol - startCol + 1 : 0
			let held = 0
			let heldInRuns = 0

			for (let k = block.rowStarts[i] ?? 0; k < (block.rowStarts[i + 1] ?? 0); k++) {
				const col = block.cols[k] ?? 0

				if (col < startCol) continue
				if (col > endCol) break
				if (locks(block.styles[k] ?? 0)) return true

				const run = runs?.styleAt(row, col) ?? -1

				if (run < 0) held += widthWithin(spans, col, col)
				else if (locks(run)) heldInRuns++
			}

			if (blankLocked(row, row, spans, width, held, heldInRuns)) return true
		}
	}

	return next <= endRow && blankLocked(next, endRow, columns, columnsWidth, 0, 0)
}
