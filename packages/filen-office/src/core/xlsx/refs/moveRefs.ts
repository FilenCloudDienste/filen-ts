import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../../sheet/protocol"
import { relativeAxis, rewriteFormula, ruleReferenceAt, sameSheet, type FormulaRef, type RefArea } from "../../sheet/refs/formulaRefs"

// A reference after cells are cut and pasted (a move):
// - a cell or range wholly inside the cut range follows its cells (support.microsoft.com "Paste options": cell
//   references are adjusted when formulas are cut and pasted);
// - one wholly to cells the paste writes over (and the cut does not take) becomes #REF! (support.microsoft.com
//   "How to correct a #REF! error": a formula refers to a cell that is not valid once it is pasted over);
// - anything else stays as written: a range only partly over either, whole rows and columns, 3-D spans
//   (LibreOffice's moveRange, which Microsoft's documents leave this to).

export interface CellMove {
	// The cut range's sheet, and the paste's.
	readonly sheet: string
	readonly range: SheetRange
	readonly to: string
	readonly destination: SheetRange
}

// A changed reference, null for #REF!, undefined to keep it.
export type MovedRef = FormulaRef | null | undefined

export function intersects(a: SheetRange, b: SheetRange): boolean {
	return a.startRow <= b.endRow && b.startRow <= a.endRow && a.startCol <= b.endCol && b.startCol <= a.endCol
}

export function contains(outer: SheetRange, inner: SheetRange): boolean {
	return (
		outer.startRow <= inner.startRow && outer.startCol <= inner.startCol && outer.endRow >= inner.endRow && outer.endCol >= inner.endCol
	)
}

// A rule (a conditional format, a validation) whose range list the move changed.
export interface RuleMove {
	// Its formulas' cell, the list's first: how far the new one is from the old, and whether the cut moved it.
	readonly rows: number
	readonly cols: number
	readonly cut: boolean
	// Around the old list's used cells the paste does not write over, as offsets from its first cell.
	readonly reach: SheetRange
	// Past the last row and column holding anything on the cut's sheet.
	readonly used: { readonly rows: number; readonly cols: number }
	// Whether at least as many of the list's used cells stay as go with the cut.
	readonly stays: boolean
}

// The first and last row (column) a reference covers read from offsets `from` to `to`, ending at the last used one
// unless it starts past that.
function reached(a: number, aAbs: boolean, b: number, bAbs: boolean, from: number, to: number, used: number): [number, number] {
	const first = Math.min(a + (aAbs ? 0 : from), b + (bAbs ? 0 : from))
	const last = Math.max(a + (aAbs ? 0 : to), b + (bAbs ? 0 : to))

	return [first, first < used ? Math.min(last, used - 1) : last]
}

// The area a relative reference covers read from the cells of a rule's list.
function spanned(area: RefArea, { reach, used }: RuleMove): RefArea {
	const [startRow, endRow] = reached(
		area.startRow,
		area.startRowAbs,
		area.endRow,
		area.endRowAbs,
		reach.startRow,
		reach.endRow,
		used.rows
	)
	const [startCol, endCol] = reached(
		area.startCol,
		area.startColAbs,
		area.endCol,
		area.endColAbs,
		reach.startCol,
		reach.endCol,
		used.cols
	)

	return { ...area, startRow, startCol, endRow, endCol }
}

// An absolute coordinate `at` of a reference the cut takes whole, moved `by`. One past the cut's cells (`first` to `last`),
// beyond the used ones, stays on the grid, and at the grid's end where it was there.
function movedAbsolute(at: number, by: number, first: number, last: number, size: number): number {
	if (at >= first && at <= last) return at + by

	return at === size - 1 ? at : Math.min(at + by, size - 1)
}

// A rule's formula after the move. What it names relative to the cell goes with the list's first cell, not with the
// one cell it names, as every cell of the list reads it. Where the cut takes everything the list reads by a reference
// (the column of $D1 beside its rows) up to the last used cell, the reference follows: its absolute coordinates by the
// cut's offset, its relative ones too when most of the list stays. Otherwise the absolute coordinates beside relative
// ones ($A$1:A1) follow where the first cell was cut. A wholly absolute reference moves as a cell's formula has it
// (moveReference).
export function moveRuleFormula(text: string, own: string | null, move: CellMove, rule: RuleMove): string {
	return rewriteFormula(text, ref => {
		const area = ref.area

		if (area === null || !(relativeAxis(area, "rows") || relativeAxis(area, "cols"))) return moveReference(ref, own, move)

		const whole = moveReference({ ...ref, area: spanned(area, rule) }, own, move)

		if (whole) {
			const rows = move.destination.startRow - move.range.startRow
			const cols = move.destination.startCol - move.range.startCol
			const next = ruleReferenceAt(ref, rule.rows + (rule.stays ? rows : 0), rule.cols + (rule.stays ? cols : 0))?.area ?? area
			const row = (at: number): number => movedAbsolute(at, rows, move.range.startRow, move.range.endRow, SHEET_MAX_ROWS)
			const col = (at: number): number => movedAbsolute(at, cols, move.range.startCol, move.range.endCol, SHEET_MAX_COLS)

			return {
				...whole,
				area: {
					...next,
					startRow: next.startRowAbs ? row(next.startRow) : next.startRow,
					startCol: next.startColAbs ? col(next.startCol) : next.startCol,
					endRow: next.endRowAbs ? row(next.endRow) : next.endRow,
					endCol: next.endColAbs ? col(next.endCol) : next.endCol
				}
			}
		}

		return (rule.cut ? moveReference(ref, own, move) : undefined) ?? ruleReferenceAt(ref, rule.rows, rule.cols)
	})
}

// `own`: the sheet of the formula (unqualified references name it), null for one without.
export function moveReference(ref: FormulaRef, own: string | null, move: CellMove): MovedRef {
	const area = ref.area

	if (ref.external || ref.lastSheet !== null || area === null || area.kind !== "cell") return undefined

	const sheet = ref.sheet ?? own

	if (sheet === null) return undefined

	const box = {
		startRow: Math.min(area.startRow, area.endRow),
		startCol: Math.min(area.startCol, area.endCol),
		endRow: Math.max(area.startRow, area.endRow),
		endCol: Math.max(area.startCol, area.endCol)
	}
	const onSource = sameSheet(sheet, move.sheet)

	if (onSource && contains(move.range, box)) {
		const rows = move.destination.startRow - move.range.startRow
		const cols = move.destination.startCol - move.range.startCol

		return {
			...ref,
			sheet: ref.sheet === null && own !== null && sameSheet(own, move.to) ? null : move.to,
			area: {
				...area,
				startRow: area.startRow + rows,
				endRow: area.endRow + rows,
				startCol: area.startCol + cols,
				endCol: area.endCol + cols
			}
		}
	}

	if (sameSheet(sheet, move.to) && contains(move.destination, box) && !(onSource && intersects(move.range, box))) return null

	return undefined
}
