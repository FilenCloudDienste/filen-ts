import { unturnedBox } from "../../drawingml/unturnedBox"
import { axisEntryAt, entriesBefore, entryCount } from "../../sheet/axisRuns"
import { AxisFlag, SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetAxisLayout } from "../../sheet/protocol"
import { EMU_PER_PX, type DrawingAnchor, type DrawingMarker } from "./anchor"

// Where an anchor's edges lie on the sheet, in EMU from its top left, through the sheet's row and column sizes (a
// hidden row or column has none). Offsets past a cell's size end at its far edge, as Excel draws them.

export interface SheetAxisPositions {
	// Where `index` starts, EMU.
	start(index: number): number
	size(index: number): number
}

// Positions along one axis of a sheet layout (pixels at 100 %, 9,525 EMU each); an entry may stand for a run.
export function axisPositions(layout: SheetAxisLayout): SheetAxisPositions {
	const count = layout.indices.length
	const sizeOf = (k: number): number => (((layout.flags[k] ?? 0) & AxisFlag.HIDDEN) !== 0 ? 0 : (layout.sizes[k] ?? layout.defaultSize))
	// Running difference from the default size before each entry.
	const before = new Float64Array(count + 1)

	for (let k = 0; k < count; k++) before[k + 1] = (before[k] ?? 0) + (sizeOf(k) - layout.defaultSize) * entryCount(layout, k)

	return {
		start: index => {
			const k = entriesBefore(layout, index) - 1
			const covered = k < 0 ? 0 : Math.min(entryCount(layout, k), index - (layout.indices[k] ?? 0))
			const difference = k < 0 ? 0 : (before[k] ?? 0) + (sizeOf(k) - layout.defaultSize) * covered

			return Math.round((index * layout.defaultSize + difference) * EMU_PER_PX)
		},
		size: index => {
			const k = axisEntryAt(layout, index)

			return Math.round((k < 0 ? layout.defaultSize : sizeOf(k)) * EMU_PER_PX)
		}
	}
}

function edge(axis: SheetAxisPositions, index: number, offset: number): number {
	return axis.start(index) + Math.min(offset, axis.size(index))
}

export interface AnchorBox {
	readonly x: number
	readonly y: number
	readonly cx: number
	readonly cy: number
}

// The box an anchor puts its object in, EMU.
export function anchorBox(anchor: DrawingAnchor, rows: SheetAxisPositions, cols: SheetAxisPositions): AnchorBox {
	const point = (marker: DrawingMarker): { x: number; y: number } => ({
		x: edge(cols, marker.col, marker.colOff),
		y: edge(rows, marker.row, marker.rowOff)
	})

	switch (anchor.mode) {
		case "absolute":
			return { x: anchor.x, y: anchor.y, cx: anchor.cx, cy: anchor.cy }
		case "oneCell": {
			const from = point(anchor.from)

			return { ...from, cx: anchor.cx, cy: anchor.cy }
		}
		case "twoCell": {
			const from = point(anchor.from)
			const to = point(anchor.to)

			return { ...from, cx: Math.max(0, to.x - from.x), cy: Math.max(0, to.y - from.y) }
		}
	}
}

// A box and its turned-by-90° counterpart for a rotation in degrees (unturnedBox), whole EMU.
export function turnedBox(box: AnchorBox, rotation: number): AnchorBox {
	const { x, y, w, h } = unturnedBox(box.x, box.y, box.cx, box.cy, rotation)

	return { x: Math.round(x), y: Math.round(y), cx: w, cy: h }
}

// The index whose span holds `at` (EMU, at least 0) and the offset into it: the last index starting at or before it, so
// an edge past hidden entries lies in the next shown one.
function spanAt(axis: SheetAxisPositions, at: number, limit: number): { index: number; offset: number } {
	let low = 0
	let high = limit - 1

	while (low < high) {
		const middle = (low + high + 1) >> 1

		if (axis.start(middle) <= at) low = middle
		else high = middle - 1
	}

	return { index: low, offset: Math.max(0, Math.min(at - axis.start(low), axis.size(low))) }
}

function markerAt(rows: SheetAxisPositions, cols: SheetAxisPositions, x: number, y: number): DrawingMarker {
	const col = spanAt(cols, x, SHEET_MAX_COLS)
	const row = spanAt(rows, y, SHEET_MAX_ROWS)

	return { row: row.index, col: col.index, rowOff: row.offset, colOff: col.offset }
}

// The anchor of the same kind as `like` (and its editAs) that puts an object in `box` (EMU, from A1's top left; an edge
// before the sheet's start lies on it).
export function boxAnchor(like: DrawingAnchor, box: AnchorBox, rows: SheetAxisPositions, cols: SheetAxisPositions): DrawingAnchor {
	const x = Math.max(0, Math.round(box.x))
	const y = Math.max(0, Math.round(box.y))
	const cx = Math.max(0, Math.round(box.cx))
	const cy = Math.max(0, Math.round(box.cy))

	switch (like.mode) {
		case "absolute":
			return { mode: "absolute", x, y, cx, cy }
		case "oneCell":
			return { mode: "oneCell", from: markerAt(rows, cols, x, y), cx, cy }
		case "twoCell":
			return { mode: "twoCell", editAs: like.editAs, from: markerAt(rows, cols, x, y), to: markerAt(rows, cols, x + cx, y + cy) }
	}
}
