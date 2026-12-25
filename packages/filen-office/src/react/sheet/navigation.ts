import { gridMove, type GridBounds } from "../../core/sheet/grid/navigation"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetAxisLayout, type SheetLayout, type SheetRange } from "../../core/sheet/protocol"
import { createGridAxis, shownIndex, shownIndices, shownStep, type GridAxis } from "./axis"
import type { GridAxes } from "./model"
import {
	cellSelection,
	extendAround,
	extendLines,
	extendSelection,
	movingEnd,
	singleCell,
	wholeCols,
	wholeRows,
	type GridPoint,
	type GridSelection
} from "./selection"
import type { AxisView } from "./view"

// Keyboard moves on the grid. Arrows, Home/End, PageUp/PageDown, Tab and Enter move the active cell (Shift extends
// the last range from its anchor, whole rows and columns staying whole); Tab and Enter inside a multi-cell selection
// cycle through its shown cells, range after range, as Excel does. Ctrl+arrows go to the edge of the data region,
// which the session knows: they answer a navigate request.

export interface GridKey {
	readonly key: string
	readonly shiftKey: boolean
	readonly ctrlKey: boolean
	readonly metaKey: boolean
	readonly altKey: boolean
}

export type GridKeyMove =
	| { readonly kind: "select"; readonly selection: GridSelection; readonly reveal: GridPoint }
	| { readonly kind: "navigate"; readonly direction: "up" | "down" | "left" | "right"; readonly extend: boolean }

const ARROWS = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" } as const

// In a right-to-left sheet the grid is mirrored and Left and Right move the way they point on screen: Right goes to
// the column before (as Excel does in a right-to-left sheet when the sheet is not protected; learn.microsoft.com
// Q&A 1378177 "Keyboard arrow-keys move cursor in opposite direction in protected Right-to-Left Excel Worksheet").
// Tab and Shift+Tab keep going to the next and previous column.
export function visualKey(key: string, layout: Pick<SheetLayout, "rightToLeft">): string {
	if (!layout.rightToLeft) return key

	return key === "ArrowLeft" ? "ArrowRight" : key === "ArrowRight" ? "ArrowLeft" : key
}

// The merge holding a cell, if one does.
export function mergeAt(merges: readonly SheetRange[], row: number, col: number): SheetRange | undefined {
	return merges.find(merge => row >= merge.startRow && row <= merge.endRow && col >= merge.startCol && col <= merge.endCol)
}

// The cell a cell stands for: the first of its merge, which holds what the merge shows.
export function mergeStart(point: GridPoint, merges: readonly SheetRange[]): GridPoint {
	const merge = mergeAt(merges, point.row, point.col)

	return merge === undefined ? point : { row: merge.startRow, col: merge.startCol }
}

// The next shown index from `from` (inclusive) in `direction`, no further than `to`, or -1. Whole rows and columns go
// on past the axis drawn: there the layout tells what is hidden.
function shownTo(axis: GridAxis, layout: SheetAxisLayout, from: number, to: number, direction: 1 | -1): number {
	if (direction === 1 ? from > to : from < to) return -1

	const end = Math.max(from, to) + 1
	let index = from < axis.count ? shownIndex(axis, from, direction) : -1

	if (index < 0 && end > axis.count) index = shownIndex(createGridAxis(layout, end, 1), from, direction)

	return index < 0 || (direction === 1 ? index > to : index < to) ? -1 : index
}

// A range as Tab or Enter goes through it: along its rows (Tab) or its columns (Enter), line by line.
interface Block {
	readonly first: number
	readonly last: number
	readonly firstLine: number
	readonly lastLine: number
}

function holds(block: Block, line: number, at: number): boolean {
	return line >= block.firstLine && line <= block.lastLine && at >= block.first && at <= block.last
}

// Tab (across) or Enter (down) with several cells selected: the next shown one of the active cell's range, at its end
// the next range's first, wrapping round; an active cell in no range goes to the last one's. A merge is one stop, at its
// first cell (shown or not), and a cell several ranges hold is the last one's. Where nothing is shown the selection
// stays.
function cycle(
	selection: GridSelection,
	across: boolean,
	back: boolean,
	axes: GridAxes,
	layout: SheetLayout,
	merges: readonly SheetRange[]
): GridSelection {
	const direction = back ? -1 : 1
	const nextLine = (from: number, to: number, way: 1 | -1 = direction): number =>
		across ? shownTo(axes.rows, layout.rows, from, to, way) : shownTo(axes.cols, layout.cols, from, to, way)
	const nextAt = (from: number, to: number): number =>
		across ? shownTo(axes.cols, layout.cols, from, to, direction) : shownTo(axes.rows, layout.rows, from, to, direction)
	const blockOf = (range: SheetRange): Block =>
		across
			? { first: range.startCol, last: range.endCol, firstLine: range.startRow, lastLine: range.endRow }
			: { first: range.startRow, last: range.endRow, firstLine: range.startCol, lastLine: range.endCol }
	const point = (line: number, at: number): GridPoint => (across ? { row: line, col: at } : { row: at, col: line })
	const mergeOn = (line: number, at: number): Block | undefined => {
		const { row, col } = point(line, at)
		const merge = mergeAt(merges, row, col)

		return merge === undefined ? undefined : blockOf(merge)
	}
	const blocks = selection.ranges.map(blockOf)
	const owner = (line: number, at: number): number => blocks.findLastIndex(block => holds(block, line, at))
	// The line a merge is met on: its first shown one, or -1 when `index` is not the range its first cell is in.
	const stopLine = (merge: Block, index: number): number =>
		owner(merge.firstLine, merge.first) === index ? nextLine(merge.firstLine, merge.lastLine, 1) : -1

	// The next stop of range `index`, after `from` or from the range's edge.
	const stopIn = (index: number, from: { readonly line: number; readonly at: number } | null): GridPoint | null => {
		const block = blocks[index] as Block
		const [near, far] = back ? [block.last, block.first] : [block.first, block.last]
		const [nearLine, farLine] = back ? [block.lastLine, block.firstLine] : [block.firstLine, block.lastLine]
		let line = nextLine(from?.line ?? nearLine, farLine)
		let at = from !== null && line === from.line ? from.at + direction : near

		while (line >= 0) {
			const whole = at === near
			// How far the merges and later ranges passed on the line go on: a line they hold whole is followed by its like.
			let alike = farLine

			for (at = nextAt(at, far); at >= 0;) {
				const merge = mergeOn(line, at)
				const stop = merge === undefined ? -1 : stopLine(merge, index)
				const passed = merge ?? blocks.find((other, k) => k > index && holds(other, line, at))

				if (passed === undefined) return point(line, at)
				if (merge !== undefined && line === stop) return point(merge.firstLine, merge.first)

				alike = back ? Math.max(alike, stop < 0 ? passed.firstLine : stop + 1) : Math.min(alike, passed.lastLine)
				at = nextAt((back ? passed.first : passed.last) + direction, far)
			}

			line = nextLine((whole ? alike : line) + direction, farLine)
			at = near
		}

		return null
	}

	const { row, col } = selection.active
	let [line, at] = across ? [row, col] : [col, row]
	let index = owner(line, at)
	const merge = mergeOn(line, at)
	const first = merge === undefined ? -1 : owner(merge.firstLine, merge.first)

	// A merge is left from its far edge, on the line it is met on.
	if (merge !== undefined && first >= 0) {
		const stop = stopLine(merge, first)

		index = first
		line = stop < 0 ? merge.firstLine : stop
		at = back ? merge.first : merge.last
	}

	let next = index < 0 ? null : stopIn(index, { line, at })

	if (index < 0) index = back ? blocks.length : blocks.length - 2

	for (let entered = 0; next === null && entered < blocks.length; entered++) {
		index = (index + direction + blocks.length) % blocks.length
		next = stopIn(index, null)
	}

	return next === null ? selection : { ...selection, active: next }
}

// The rows (columns) a page key moves by: those shown on screen but one.
export function pageStep(view: Pick<AxisView, "axis" | "first" | "last"> | undefined, fallback: number): number {
	return view === undefined ? fallback : Math.max(1, shownIndices(view.axis, view.first, view.last).length - 1)
}

// The column `steps` shown ones from `col`, or the farthest there is: past the columns drawn too, as the sheet grows
// to it.
export function screenCol(axis: GridAxis, layout: SheetLayout, col: number, steps: number, direction: 1 | -1): number {
	let at = col

	for (let step = 0; step < steps; step++) {
		const next = shownTo(axis, layout.cols, at + direction, direction === 1 ? SHEET_MAX_COLS - 1 : 0, direction)

		if (next < 0) break

		at = next
	}

	return at
}

function boundsOf(axes: GridAxes, layout: SheetLayout, merges: readonly SheetRange[], pageRows: number): GridBounds {
	return {
		rowCount: axes.rows.count,
		colCount: axes.cols.count,
		lastUsedRow: Math.max(0, layout.rowCount - 1),
		lastUsedCol: Math.max(0, layout.colCount - 1),
		pageRows,
		page: (row, direction) => shownStep(axes.rows, row, pageRows, direction),
		hiddenRow: row => axes.rows.hidden(row),
		hiddenCol: col => axes.cols.hidden(col),
		mergeAt: (row, col) => mergeAt(merges, row, col)
	}
}

// `pageRows`: the shown rows a page key moves by (pageStep).
// `tabOrigin`: where the run of Tabs that reached the active cell began (SheetGridModel.tabOrigin), for Enter.
export function keyMove(
	pressed: GridKey,
	selection: GridSelection,
	axes: GridAxes,
	layout: SheetLayout,
	merges: readonly SheetRange[],
	pageRows: number,
	tabOrigin: GridPoint | null = null
): GridKeyMove | null {
	const key = visualKey(pressed.key, layout)
	const event = key === pressed.key ? pressed : { ...pressed, key }

	const mod = event.ctrlKey || event.metaKey
	const arrow = ARROWS[event.key as keyof typeof ARROWS] as (typeof ARROWS)[keyof typeof ARROWS] | undefined

	if (arrow !== undefined && mod && !event.altKey) return { kind: "navigate", direction: arrow, extend: event.shiftKey }

	if ((event.key === "Tab" || event.key === "Enter") && !mod && !event.altKey && !singleCell(selection, merges)) {
		const next = cycle(selection, event.key === "Tab", event.shiftKey, axes, layout, merges)

		return { kind: "select", selection: next, reveal: next.active }
	}

	const extend = event.shiftKey && event.key !== "Tab" && event.key !== "Enter"
	const range = selection.ranges[selection.ranges.length - 1]
	const rowsWhole = extend && wholeRows(range)
	const colsWhole = extend && wholeCols(range)
	const from = extend ? movingEnd(selection) : mergeStart(selection.active, merges)
	const alongRows = event.key === "ArrowLeft" || event.key === "ArrowRight"
	const alongCols = event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "PageUp" || event.key === "PageDown"

	// Whole rows (columns) go no further along themselves.
	if ((rowsWhole && alongRows) || (colsWhole && alongCols)) return { kind: "select", selection, reveal: from }

	const moved = gridMove(event, { anchor: extend ? selection.anchor : from, focus: from }, boundsOf(axes, layout, merges, pageRows))

	if (moved === null) return null

	// Enter at the end of a run of Tabs: the next row, in the column the run began in (a merge there: its first cell).
	if (
		tabOrigin !== null &&
		event.key === "Enter" &&
		!event.shiftKey &&
		tabOrigin.row === from.row &&
		moved.focus.row !== from.row &&
		!axes.cols.hidden(tabOrigin.col)
	) {
		const merge = mergeAt(merges, moved.focus.row, tabOrigin.col)
		const point = merge === undefined ? { row: moved.focus.row, col: tabOrigin.col } : { row: merge.startRow, col: merge.startCol }

		return { kind: "select", selection: cellSelection(point, merges), reveal: point }
	}

	if (extend) {
		// Mod+Home and Mod+End name a cell, as Home and End do on whole rows; any other key moves across whole lines, as
		// Home and End do over the whole sheet.
		const toCell = (event.key === "Home" || event.key === "End") && (mod || rowsWhole)

		if (toCell && !mod && colsWhole)
			return {
				kind: "select",
				selection: extendAround(selection, { row: selection.focus.row, col: moved.focus.col }, merges),
				reveal: moved.focus
			}

		return { kind: "select", selection: (toCell ? extendAround : extendLines)(selection, moved.focus, merges), reveal: moved.focus }
	}

	// Mod+A (the used area) moves the anchor too.
	if (moved.anchor.row !== moved.focus.row || moved.anchor.col !== moved.focus.col)
		return {
			kind: "select",
			selection: extendSelection(cellSelection(moved.anchor, merges), moved.focus, merges),
			reveal: moved.focus
		}

	return { kind: "select", selection: cellSelection(moved.focus, merges), reveal: moved.focus }
}

// Where Ctrl+Shift+arrow extends the last range from, to the data region's edge, and how. Whole rows (columns) move
// across themselves whole; along themselves they are cut back from their moving end, the whole sheet to whole columns
// or rows, the active cell staying inside. Null where there is no way on: the moving end at the sheet's edge.
export function extendFrom(
	selection: GridSelection,
	direction: "up" | "down" | "left" | "right"
): { readonly from: GridPoint; readonly extend: typeof extendSelection } | null {
	const range = selection.ranges[selection.ranges.length - 1]
	const sideways = direction === "left" || direction === "right"

	if (!(sideways ? wholeRows(range) : wholeCols(range))) return { from: movingEnd(selection), extend: extendLines }

	const { focus } = selection
	const at = sideways ? focus.col : focus.row
	const edge = direction === "up" || direction === "left" ? 0 : (sideways ? SHEET_MAX_COLS : SHEET_MAX_ROWS) - 1

	if (at === edge) return null

	const end = movingEnd(selection)

	return {
		from: sideways ? { row: end.row, col: at } : { row: at, col: end.col },
		extend: (current, point, merges) =>
			extendAround(
				current,
				sideways ? { row: current.focus.row, col: point.col } : { row: point.row, col: current.focus.col },
				merges
			)
	}
}

// One step from a cell the way the arrow points on screen: from the cell itself, also inside a merge.
export function stepFrom(
	point: GridPoint,
	direction: "up" | "down" | "left" | "right",
	axes: GridAxes,
	layout: SheetLayout,
	merges: readonly SheetRange[]
): GridSelection {
	const key = { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" }[direction]
	const moved = gridMove(
		{ key: visualKey(key, layout), shiftKey: false, ctrlKey: false, metaKey: false, altKey: false },
		{ anchor: point, focus: point },
		boundsOf(axes, layout, merges, 1)
	)

	return cellSelection(moved?.focus ?? point, merges)
}
