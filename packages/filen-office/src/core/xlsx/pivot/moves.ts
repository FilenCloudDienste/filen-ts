import type { SheetId, SheetRange } from "../../sheet/protocol"
import type { XlsxWorkbookModel } from "../model/types"

// Pivot tables a structure edit moved or removed (refs/plan.ts), handed to what holds their areas per workbook (the
// sheets' lists of tables, GETPIVOTDATA's directory) on the edit, its undo and its redo. Those register here, so the
// reference planner does not load them; a workbook whose tables were never read holds nothing to move.

export interface PivotMove {
	readonly part: string
	// The table's body (location) and everything it covers (its report filters too), where the edit leaves them.
	readonly range: SheetRange
	readonly area: SheetRange
}

type PivotMoveListener = (workbook: XlsxWorkbookModel, sheet: SheetId, moves: readonly PivotMove[]) => void

const listeners: PivotMoveListener[] = []

export function onPivotsMoved(listener: PivotMoveListener): void {
	listeners.push(listener)
}

export function pivotsMoved(workbook: XlsxWorkbookModel, sheet: SheetId, moves: readonly PivotMove[]): void {
	for (const listener of listeners) listener(workbook, sheet, moves)
}

export interface PivotRemoved extends PivotMove {
	readonly name: string
}

// A removal's listener takes the tables out of its list and returns what puts them back (null: nothing to put back).
type PivotRemoveListener = (workbook: XlsxWorkbookModel, sheet: SheetId, tables: readonly PivotRemoved[]) => (() => void) | null

const removeListeners: PivotRemoveListener[] = []

export function onPivotsRemoved(listener: PivotRemoveListener): void {
	removeListeners.push(listener)
}

// The tables of `sheet` gone: returns their undo.
export function pivotsRemoved(workbook: XlsxWorkbookModel, sheet: SheetId, tables: readonly PivotRemoved[]): () => void {
	const undos: (() => void)[] = []

	for (const listener of removeListeners) {
		const undo = listener(workbook, sheet, tables)

		if (undo !== null) undos.push(undo)
	}

	return () => {
		for (let k = undos.length - 1; k >= 0; k--) undos[k]?.()
	}
}
