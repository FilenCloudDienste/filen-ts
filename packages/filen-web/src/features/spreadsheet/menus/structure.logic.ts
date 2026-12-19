import {
	AxisFlag,
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	type SheetAxis,
	type SheetAxisLayout,
	type SheetLayout,
	type SheetPane,
	type SheetRange
} from "@filen/office/core/sheet"
import { hitAxis, screenOf, type AxisView } from "@filen/office/react/sheet"

export interface AxisSpan {
	readonly start: number
	readonly end: number
}

// The rows (columns) a selection spans, each range once, overlaps joined.
export function selectionSpans(ranges: readonly SheetRange[], axis: SheetAxis): AxisSpan[] {
	const spans = ranges
		.map(range => (axis === "rows" ? { start: range.startRow, end: range.endRow } : { start: range.startCol, end: range.endCol }))
		.sort((a, b) => a.start - b.start)
	const joined: AxisSpan[] = []

	for (const span of spans) {
		const last = joined.at(-1)

		if (last !== undefined && span.start <= last.end + 1)
			joined[joined.length - 1] = { start: last.start, end: Math.max(last.end, span.end) }
		else joined.push(span)
	}

	return joined
}

export function spanCount(spans: readonly AxisSpan[]): number {
	return spans.reduce((count, span) => count + span.end - span.start + 1, 0)
}

// Whether an axis hides any index in the spans (a row or column of no size reads as hidden too). An entry may stand
// for a run of indices (SheetAxisLayout.counts).
export function hidesWithin(layout: SheetAxisLayout, spans: readonly AxisSpan[]): boolean {
	for (let k = 0; k < layout.indices.length; k++) {
		if (((layout.flags[k] ?? 0) & AxisFlag.HIDDEN) === 0 && layout.sizes[k] !== 0) continue

		const first = layout.indices[k] ?? 0
		const last = first + (layout.counts?.[k] ?? 1) - 1

		if (spans.some(span => first <= span.end && last >= span.start)) return true
	}

	return false
}

// What "Unhide" shows again, as Excel does: the hidden rows (columns) inside the selection's spans, and those next to
// them (a selection of the rows either side of a hidden one), within the sheet. Null when there are none.
export function unhideSpans(spans: readonly AxisSpan[], layout: SheetLayout | null, axis: SheetAxis): AxisSpan[] | null {
	if (layout === null) return null

	const last = (axis === "rows" ? SHEET_MAX_ROWS : SHEET_MAX_COLS) - 1
	const widened = spans.map(span => ({ start: Math.max(0, span.start - 1), end: Math.min(last, span.end + 1) }))

	if (!hidesWithin(axis === "rows" ? layout.rows : layout.cols, widened)) return null

	return widened
}

// The panes the freeze items set: frozen rows and columns.
export type FreezeTarget = "panes" | "topRow" | "firstColumn" | "none"

export interface FreezeSpec {
	readonly rows: number
	readonly cols: number
	readonly firstRow: number
	readonly firstCol: number
}

// A cell on the sheet: the active cell, the view's first.
export interface FreezeCell {
	readonly row: number
	readonly col: number
}

// What of an axis the grid shows (an AxisView's fields): the scrolled part's first index.
interface ShownAxis {
	readonly first: number
}

// The first row and column an unfrozen view shows (Freeze Panes is off while panes exist). The sheet's first when the
// grid shows nothing yet.
export function viewOrigin(view: { readonly rows: ShownAxis; readonly cols: ShownAxis } | null): FreezeCell {
	if (view === null) return { row: 0, col: 0 }

	return { row: view.rows.first, col: view.cols.first }
}

// Freeze Panes freezes from the view's first row and column to the active cell, as Excel and Calc do: a view scrolled
// to row 300 frozen at row 305 keeps 5 rows in view, not 304. An axis whose active cell is at or before the view's
// first freezes nothing.
export function freezePane(target: FreezeTarget, active: FreezeCell, origin: FreezeCell = { row: 0, col: 0 }): FreezeSpec {
	switch (target) {
		case "panes": {
			const rows = Math.max(0, active.row - origin.row)
			const cols = Math.max(0, active.col - origin.col)

			return { rows, cols, firstRow: rows > 0 ? origin.row : 0, firstCol: cols > 0 ? origin.col : 0 }
		}
		case "topRow":
			return { rows: 1, cols: 0, firstRow: 0, firstCol: 0 }
		case "firstColumn":
			return { rows: 0, cols: 1, firstRow: 0, firstCol: 0 }
		case "none":
			return { rows: 0, cols: 0, firstRow: 0, firstCol: 0 }
	}
}

// Freezing at the view's first cell (or above and left of it) freezes nothing: Excel then splits at the centre; here
// the item is off.
export function canFreezePanes(active: FreezeCell, origin: FreezeCell): boolean {
	return active.row > origin.row || active.col > origin.col
}

export function samePane(a: SheetPane | null, b: SheetPane | null): boolean {
	if (a === null || b === null) return a === b

	return (
		a.rows === b.rows &&
		a.cols === b.cols &&
		a.firstRow === b.firstRow &&
		a.firstCol === b.firstCol &&
		a.topRow === b.topRow &&
		a.leftCol === b.leftCol
	)
}

// A split window as View ▸ Split makes it: where the panes divide (pixels at 100 % from the cells' top left), the
// top-left pane's first row and column and the bottom-right pane's.
export interface SplitSpec {
	readonly x: number
	readonly y: number
	readonly firstRow: number
	readonly firstCol: number
	readonly topRow: number
	readonly leftCol: number
}

// One axis's split at `index`: the pixels from the cells' start to it, 0 where it is the first shown or off screen.
function splitAxis(axis: AxisView, index: number): { readonly first: number; readonly at: number; readonly index: number } {
	const first = axis.frozen > 0 ? axis.frozenFirst : axis.first
	const shown = index > first && ((axis.frozen > 0 && index < axis.frozenEnd) || (index >= axis.first && index <= axis.last))

	return { first, at: shown ? Math.max(0, screenOf(axis, index) - axis.header) : 0, index }
}

// An axis divided in the middle of its cells' area, at the start of the index there.
function middleSplit(axis: AxisView): { readonly first: number; readonly at: number; readonly index: number } {
	const first = axis.frozen > 0 ? axis.frozenFirst : axis.first
	const hit = hitAxis(axis, axis.header + Math.max(0, axis.view - axis.header) / 2)
	const index = hit === null || hit.part === "header" ? first : hit.index

	return index > first ? splitAxis(axis, index) : { first, at: 0, index: first }
}

// Excel's View ▸ Split at the active cell: the panes divide above and left of it, the top-left pane starting at the
// first row and column shown and the bottom-right at the active cell. An axis whose active cell is the first shown
// (or off screen) is not split; when neither axis is, both divide in the middle. Null when the view is too small.
// `scale`: the zoom drawn (1 at 100 %).
export function splitAt(view: { readonly rows: AxisView; readonly cols: AxisView }, active: FreezeCell, scale: number): SplitSpec | null {
	let rows = splitAxis(view.rows, active.row)
	let cols = splitAxis(view.cols, active.col)

	if (rows.at === 0 && cols.at === 0) {
		rows = middleSplit(view.rows)
		cols = middleSplit(view.cols)
	}

	if ((rows.at === 0 && cols.at === 0) || !(scale > 0)) return null

	return {
		x: cols.at / scale,
		y: rows.at / scale,
		firstRow: rows.first,
		firstCol: cols.first,
		topRow: rows.at > 0 ? rows.index : rows.first,
		leftCol: cols.at > 0 ? cols.index : cols.first
	}
}
