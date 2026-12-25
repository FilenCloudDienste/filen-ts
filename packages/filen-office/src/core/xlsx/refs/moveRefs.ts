import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../../sheet/protocol"
import {
	areaCells,
	movedArea,
	relativeAxis,
	rewriteFormula,
	ruleReferenceAt,
	sameSheet,
	type FormulaRef,
	type RefArea
} from "../../sheet/refs/formulaRefs"

// A reference after cells are cut and pasted (a move):
// - a cell or range wholly inside the cut range follows its cells (support.microsoft.com "Paste options": cell
//   references are adjusted when formulas are cut and pasted);
// - one wholly to cells the paste writes over (and the cut does not take) becomes #REF! (support.microsoft.com
//   "How to correct a #REF! error": a formula refers to a cell that is not valid once it is pasted over);
// - anything else stays as written: a range only partly over either (whole rows and columns are ranges over all their
//   cells), 3-D spans (LibreOffice's moveRange, which Microsoft's documents leave this to).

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

// The sheet whose cells a move may take from a reference: null for one into another workbook, a 3-D span, or none.
function movableSheet(ref: FormulaRef, own: string | null): string | null {
	return ref.external || ref.lastSheet !== null || ref.area === null ? null : (ref.sheet ?? own)
}

// A reference to cells on the cut's sheet, gone with them to `area`.
function followingReference(ref: FormulaRef, area: RefArea, own: string | null, move: CellMove): FormulaRef {
	return { ...ref, sheet: ref.sheet === null && own !== null && sameSheet(own, move.to) ? null : move.to, area }
}

interface Cell {
	readonly row: number
	readonly col: number
}

// How a move takes the range list of a rule (a conditional format, a validation).
export interface RuleMove {
	// The cell its formulas are written for, the list's first, and how far the new one is from it.
	readonly first: Cell
	readonly rows: number
	readonly cols: number
	// Whether the move changes the list.
	readonly changed: boolean
	// The list's used cells (all of them where none is), where they were: those that stay, and those that go with the
	// cut. The ones the paste writes over are in neither.
	readonly staying: readonly SheetRange[]
	readonly going: readonly SheetRange[]
	// Past the last row and column holding anything on the cut's sheet.
	readonly used: { readonly rows: number; readonly cols: number }
}

function cellCount(ranges: readonly SheetRange[]): number {
	return ranges.reduce((sum, range) => sum + (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1), 0)
}

// The first and last row (column) a reference covers read from offsets `from` to `to`, ending at the last used one
// unless it starts past that.
function reached(a: number, aAbs: boolean, b: number, bAbs: boolean, from: number, to: number, used: number): [number, number] {
	const first = Math.min(a + (aAbs ? 0 : from), b + (bAbs ? 0 : from))
	const last = Math.max(a + (aAbs ? 0 : to), b + (bAbs ? 0 : to))

	return [first, first < used ? Math.min(last, used - 1) : last]
}

// The area a relative reference covers read from the cells of a rule's list.
function spanned(area: RefArea, { first, staying, going, used }: RuleMove): RefArea {
	const read = [...staying, ...going]
	const [startRow, endRow] = reached(
		area.startRow,
		area.startRowAbs,
		area.endRow,
		area.endRowAbs,
		read.reduce((least, range) => Math.min(least, range.startRow), Infinity) - first.row,
		read.reduce((most, range) => Math.max(most, range.endRow), 0) - first.row,
		used.rows
	)
	const [startCol, endCol] = reached(
		area.startCol,
		area.startColAbs,
		area.endCol,
		area.endColAbs,
		read.reduce((least, range) => Math.min(least, range.startCol), Infinity) - first.col,
		read.reduce((most, range) => Math.max(most, range.endCol), 0) - first.col,
		used.cols
	)

	return { ...area, startRow, startCol, endRow, endCol }
}

// How many cells of `ranges` read cells within `block` only, through a reference written for the cell `first`.
function readersWithin(area: RefArea, first: Cell, ranges: readonly SheetRange[], block: SheetRange): number {
	const rows =
		area.kind === "cols"
			? [{ at: 0 }, { at: SHEET_MAX_ROWS - 1 }]
			: [
					{ at: area.startRow, relative: !area.startRowAbs },
					{ at: area.endRow, relative: !(area.range ? area.endRowAbs : area.startRowAbs) }
				]
	const cols =
		area.kind === "rows"
			? [{ at: 0 }, { at: SHEET_MAX_COLS - 1 }]
			: [
					{ at: area.startCol, relative: !area.startColAbs },
					{ at: area.endCol, relative: !(area.range ? area.endColAbs : area.startColAbs) }
				]
	let count = 0

	for (const range of ranges)
		count +=
			indexesWithin(rows, range.startRow - first.row, range.endRow - first.row, block.startRow, block.endRow, SHEET_MAX_ROWS) *
			indexesWithin(cols, range.startCol - first.col, range.endCol - first.col, block.startCol, block.endCol, SHEET_MAX_COLS)

	return count
}

// How many of the distances `from` to `to` put both ends of a reference within `low` to `high`, its relative ones moved
// by that distance and past the sheet's last row or column going on at its first.
function indexesWithin(
	ends: readonly { readonly at: number; readonly relative?: boolean }[],
	from: number,
	to: number,
	low: number,
	high: number,
	size: number
): number {
	const relative = ends.filter(end => end.relative === true)

	if (ends.some(end => end.relative !== true && (end.at < low || end.at > high))) return 0
	if (relative.length === 0) return to - from + 1

	let count = 0

	for (const past of [0, size]) {
		const start = Math.max(from, ...relative.map(end => low - end.at + past))
		const end = Math.min(to, ...relative.map(item => high - item.at + past))

		count += Math.max(0, end - start + 1)
	}

	return count
}

// An absolute coordinate `at` of a reference that goes with the cut, moved `by`. One past the cut's cells (`first` to
// `last`), beyond the used ones, stays on the grid, and at the grid's end where it was there.
function movedAbsolute(at: number, by: number, first: number, last: number, size: number): number {
	if (at >= first && at <= last) return at + by

	return at === size - 1 ? at : Math.min(at + by, size - 1)
}

// A relative reference of a rule after the move, still written for the list's old first cell. Every cell of the list
// reads cells of its own through it, and the cut may take those of some only:
// - all of them, up to the last used cell (the column of $D1 beside its rows): the reference goes with them. A cell
//   that moved keeps its distance to what it reads, so where most of the list goes its absolute coordinates alone do.
// - some, the list itself unchanged: the reference goes with them where most cells read them, and becomes #REF! where
//   the paste writes over all they read.
// - some, the list changed: the cells left still read theirs, so the absolute coordinates go only where more cells went
//   with those they read.
// A tie is decided by what the first cell reads.
function moveRuleReference(ref: FormulaRef, area: RefArea, own: string | null, move: CellMove, rule: RuleMove): MovedRef {
	const sheet = movableSheet(ref, own)

	if (sheet === null) return undefined

	const { first, staying, going, changed } = rule
	const read = moveReference({ ...ref, area: spanned(area, rule) }, own, move)

	if (read === null && !changed) return null
	if (!sameSheet(sheet, move.sheet)) return undefined

	const left = cellCount(staying)
	const gone = cellCount(going)
	// Whether the relative coordinates go too.
	let whole = left >= gone

	if (!read) {
		const following = changed ? readersWithin(area, first, going, move.range) : readersWithin(area, first, staying, move.range)
		const others = left + gone - following

		if (following < others || (following === others && !contains(move.range, areaCells(area)))) return undefined

		whole = !changed
	}

	const rows = area.kind === "cols" ? 0 : move.destination.startRow - move.range.startRow
	const cols = area.kind === "rows" ? 0 : move.destination.startCol - move.range.startCol
	const next = (whole ? ruleReferenceAt(ref, rows, cols)?.area : null) ?? area
	const row = (at: number): number => movedAbsolute(at, rows, move.range.startRow, move.range.endRow, SHEET_MAX_ROWS)
	const col = (at: number): number => movedAbsolute(at, cols, move.range.startCol, move.range.endCol, SHEET_MAX_COLS)

	return followingReference(
		ref,
		{
			...next,
			startRow: next.startRowAbs ? row(next.startRow) : next.startRow,
			startCol: next.startColAbs ? col(next.startCol) : next.startCol,
			endRow: next.endRowAbs ? row(next.endRow) : next.endRow,
			endCol: next.endColAbs ? col(next.endCol) : next.endCol
		},
		own,
		move
	)
}

// A rule's formula after the move, written for its list's new first cell. A wholly absolute reference moves as a cell's
// formula has it (moveReference).
export function moveRuleFormula(text: string, own: string | null, move: CellMove, rule: RuleMove): string {
	return rewriteFormula(text, ref => {
		const area = ref.area

		if (area === null || !(relativeAxis(area, "rows") || relativeAxis(area, "cols"))) return moveReference(ref, own, move)

		const next = moveRuleReference(ref, area, own, move, rule)

		if (next === null || (rule.rows === 0 && rule.cols === 0)) return next

		return ruleReferenceAt(next ?? ref, rule.rows, rule.cols)
	})
}

// `own`: the sheet of the formula (unqualified references name it), null for one without.
export function moveReference(ref: FormulaRef, own: string | null, move: CellMove): MovedRef {
	const area = ref.area
	const sheet = movableSheet(ref, own)

	if (sheet === null || area === null) return undefined

	const box = areaCells(area)
	const onSource = sameSheet(sheet, move.sheet)

	if (onSource && contains(move.range, box)) {
		const rows = move.destination.startRow - move.range.startRow
		const cols = move.destination.startCol - move.range.startCol

		return followingReference(ref, movedArea(area, rows, cols), own, move)
	}

	if (sameSheet(sheet, move.to) && contains(move.destination, box) && !(onSource && intersects(move.range, box))) return null

	return undefined
}
