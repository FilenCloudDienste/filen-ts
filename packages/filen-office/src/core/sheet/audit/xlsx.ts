import type { XlsxDocument } from "../../xlsx/edit/document"
import { CellKind, type XlsxSheetStore } from "../../xlsx/model/types"
import type { SheetId } from "../protocol"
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
		"audit.trace": { run: (context, request) => context.doc.traceCell(request, context.slicing, context.signal) },
		"audit.nextError": {
			run: async (context, request) => {
				if (!context.doc.sheets().some(summary => summary.id === request.sheet && summary.kind === "worksheet")) return null

				const model = await context.doc.ready(request.sheet, context.slicing, context.signal)

				return nextErrorCell(model.store, request.row, request.col)
			}
		}
	}
})

// The first error cell after (row, col) in reading order, else the first of the sheet (which may be that cell).
export function nextErrorCell(store: Pick<XlsxSheetStore, "blocks">, row: number, col: number): { row: number; col: number } | null {
	let after: { row: number; col: number } | null = null
	let first: { row: number; col: number } | null = null
	const before = (a: number, b: number, than: { row: number; col: number } | null): boolean =>
		than === null || a < than.row || (a === than.row && b < than.col)

	for (const block of store.blocks) {
		for (let r = 0; r < block.rowCount; r++) {
			const at = block.firstRow + (block.rows[r] ?? 0)
			const end = block.rowStarts[r + 1] ?? 0

			for (let i = block.rowStarts[r] ?? 0; i < end; i++) {
				if (block.kinds[i] !== CellKind.ERROR) continue

				const c = block.cols[i] ?? 0

				if (before(at, c, first)) first = { row: at, col: c }
				if ((at > row || (at === row && c > col)) && before(at, c, after)) after = { row: at, col: c }
			}
		}
	}

	return after ?? first
}
