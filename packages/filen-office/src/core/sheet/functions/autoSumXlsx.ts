import type { SheetStore } from "../../xlsx/model/store"
import { CellKind, SLOT_BLOCK } from "../../xlsx/model/types"
import type { XlsxDocument } from "../../xlsx/edit/document"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../protocol"
import { defineSheetFeature } from "../registry"
import { autoSum, freeLine, isMerge, type AutoSumCells } from "./autoSum"

// AutoSum over an xlsx sheet's store.

function cellsOf(store: SheetStore): AutoSumCells {
	const at = (row: number, col: number): { kind: number; formula: boolean } | null => {
		if (row >= store.rowExtent || col >= store.colExtent) return null

		const slot = store.locate(row, col)

		if (slot < 0) return null

		const block = store.blocks[Math.floor(slot / SLOT_BLOCK)]
		const k = slot % SLOT_BLOCK

		return block === undefined ? null : { kind: block.kinds[k] ?? CellKind.EMPTY, formula: (block.formulas?.[k] ?? -1) >= 0 }
	}

	return {
		number: (row, col) => at(row, col)?.kind === CellKind.NUMBER,
		filled: (row, col) => {
			const cell = at(row, col)

			return cell !== null && (cell.kind !== CellKind.EMPTY || cell.formula)
		}
	}
}

// A range that runs to the sheet's last row or column, cut after the last of its cells that holds something, with the free
// line after that one for the sums. Null when none does. One whole merge stays as it is: it counts as its first cell.
function usedRange(store: SheetStore, cells: AutoSumCells, range: SheetRange, merges: ArrayLike<number>): SheetRange | null {
	const rows = range.startRow < range.endRow && range.endRow >= SHEET_MAX_ROWS - 1
	const cols = range.startCol < range.endCol && range.endCol >= SHEET_MAX_COLS - 1

	if ((!rows && !cols) || isMerge(merges, range)) return range

	let lastRow = -1
	let lastCol = -1

	store.forEachCell(range, (row, col, slot) => {
		if (store.kind(slot) === CellKind.EMPTY && store.formula(slot) < 0) return

		lastRow = row
		if (col > lastCol) lastCol = col
	})

	if (lastRow < 0) return null

	const used = { ...range, endRow: rows ? lastRow : range.endRow, endCol: cols ? lastCol : range.endCol }

	return {
		...used,
		endRow: rows ? (freeLine(cells, merges, used, lastRow + 1, true) ?? lastRow) : range.endRow,
		endCol: cols ? (freeLine(cells, merges, used, lastCol + 1, false) ?? lastCol) : range.endCol
	}
}

export const xlsxAutoSumFeature = defineSheetFeature<XlsxDocument>({
	id: "autoSum",
	queries: {
		autoSum: {
			run: async (context, request) => {
				const model = await context.doc.ready(request.sheet, context.slicing, context.signal)

				const store = model.store as SheetStore
				const cells = cellsOf(store)
				const range = usedRange(store, cells, request.range, model.merges)

				return range === null ? { kind: "edit", entry: "=SUM()" } : autoSum(cells, range, request.active, model.merges)
			}
		}
	}
})
