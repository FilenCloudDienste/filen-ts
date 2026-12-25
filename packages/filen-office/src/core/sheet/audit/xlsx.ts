import type { XlsxDocument } from "../../xlsx/edit/document"
import { cellKeyOf, cellState, type ShownResult } from "../../xlsx/edit/history"
import { CellKind, type XlsxSheetStore } from "../../xlsx/model/types"
import { SHEET_MAX_COLS, type SheetId } from "../protocol"
import { defineSheetFeature } from "../registry"

// Formula auditing (Excel's Formulas ▸ Trace Precedents, Trace Dependents and Error Checking, Calc's Detective): one
// level of what a cell's formula reads, or of the formulas reading the cell, as the engine's dependency graph holds
// them (the arrows are the client's to draw), and the next cell holding an error value.

// A cell or range on one sheet.
export interface SheetTraceArea {
	readonly sheet: SheetId
	readonly startRow: number
	readonly startCol: number
	readonly endRow: number
	readonly endCol: number
}

// The areas one trace answers with at most; `more` says some were left out.
export const SHEET_TRACE_LIMIT = 1_000

declare module "../protocol" {
	interface SheetQueryMap {
		// Builds the engine when none is (as formulaPreview does). Refused "unavailable" when the workbook calculates
		// nothing here.
		"audit.trace": {
			request: {
				readonly sheet: SheetId
				readonly row: number
				readonly col: number
				readonly direction: "precedents" | "dependents"
			}
			result: { readonly areas: readonly SheetTraceArea[]; readonly more: boolean } | { readonly refused: "unavailable" }
		}
		// The next cell of the sheet holding an error value after (row, col), row by row, round past the end to the
		// start (the cell itself last); null when none does.
		"audit.nextError": {
			request: { readonly sheet: SheetId; readonly row: number; readonly col: number }
			result: { readonly row: number; readonly col: number } | null
		}
	}
}

export const xlsxAuditFeature = defineSheetFeature<XlsxDocument>({
	id: "audit",
	queries: {
		"audit.trace": { run: (context, request) => context.doc.traceCell(request, context.slicing, context.signal, context.engine) },
		"audit.nextError": {
			run: async (context, request) => {
				if (!context.doc.sheets().some(summary => summary.id === request.sheet && summary.kind === "worksheet")) return null

				const model = await context.doc.ready(request.sheet, context.slicing, context.signal)

				return nextErrorCell(model.store, context.doc.shownResults.get(request.sheet), request.row, request.col)
			}
		}
	}
})

// The first cell showing an error after (row, col) in reading order, else the first of the sheet (which may be that
// cell). `shown`: the results the session shows for cells that store none, or in place of the stored one.
export function nextErrorCell(
	store: XlsxSheetStore,
	shown: ReadonlyMap<number, ShownResult> | undefined,
	row: number,
	col: number
): { row: number; col: number } | null {
	let after: { row: number; col: number } | null = null
	let first: { row: number; col: number } | null = null
	const before = (a: number, b: number, than: { row: number; col: number } | null): boolean =>
		than === null || a < than.row || (a === than.row && b < than.col)
	const take = (r: number, c: number): void => {
		if (before(r, c, first)) first = { row: r, col: c }
		if ((r > row || (r === row && c > col)) && before(r, c, after)) after = { row: r, col: c }
	}

	for (const block of store.blocks) {
		for (let r = 0; r < block.rowCount; r++) {
			const at = block.firstRow + (block.rows[r] ?? 0)
			const end = block.rowStarts[r + 1] ?? 0

			for (let i = block.rowStarts[r] ?? 0; i < end; i++) {
				if (block.kinds[i] !== CellKind.ERROR) continue

				const c = block.cols[i] ?? 0
				const result = (block.formulas?.[i] ?? -1) < 0 ? undefined : shown?.get(cellKeyOf(at, c))

				if (result?.recalculated !== true || result.error) take(at, c)
			}
		}
	}

	for (const [key, result] of shown ?? []) {
		if (!result.error) continue

		const r = Math.floor(key / SHEET_MAX_COLS)
		const c = key % SHEET_MAX_COLS
		const cell = cellState(store, r, c, result)

		// As the cell shows it: a result stands in for a stored one only when recalculated.
		if (cell.formula >= 0 && (cell.kind === CellKind.EMPTY || result.recalculated === true)) take(r, c)
	}

	return after ?? first
}
