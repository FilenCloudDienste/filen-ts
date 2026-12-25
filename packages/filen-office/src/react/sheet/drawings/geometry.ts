import type { DrawingAnchor, DrawingMarker } from "../../../core/xlsx/drawings/anchor"
import type { SheetDrawingObject } from "../../../core/xlsx/drawings/feature"
import type { DrawingMacroArea } from "../../../core/xlsx/drawings/read"
import type { GridAxis } from "../axis"
import { inLead, type AxisView, type GridView } from "../view"

// Drawing objects on the grid: an anchor's box in the sheet's own pixels at the zoom (from A1's top left, through the
// axes the grid draws with), where that box is on screen, and the anchor a moved or resized box gets back. Offsets
// past a cell's size end at its far edge, as Excel draws them; indices past the axes' extent take the default size.

export const EMU_PER_PX = 9525

export interface SheetBox {
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
}

// Where `index` starts on the axis, px (past the axis's extent at its default size).
export function axisStart(axis: GridAxis, index: number): number {
	return index <= axis.count ? axis.offset(index) : axis.total + (index - axis.count) * axis.defaultSize
}

function axisSize(axis: GridAxis, index: number): number {
	return index < axis.count ? axis.size(index) : axis.defaultSize
}

function edge(axis: GridAxis, index: number, offset: number, scale: number): number {
	return axisStart(axis, index) + Math.min((offset / EMU_PER_PX) * scale, axisSize(axis, index))
}

export interface GridAxesLike {
	readonly rows: GridAxis
	readonly cols: GridAxis
	readonly scale: number
}

// The box an anchor puts its object in, px at the zoom from A1's top left.
export function anchorBox(anchor: DrawingAnchor, axes: GridAxesLike): SheetBox {
	const { rows, cols, scale } = axes

	switch (anchor.mode) {
		case "absolute":
			return {
				x: (anchor.x / EMU_PER_PX) * scale,
				y: (anchor.y / EMU_PER_PX) * scale,
				width: (anchor.cx / EMU_PER_PX) * scale,
				height: (anchor.cy / EMU_PER_PX) * scale
			}
		case "oneCell": {
			const x = edge(cols, anchor.from.col, anchor.from.colOff, scale)
			const y = edge(rows, anchor.from.row, anchor.from.rowOff, scale)

			return { x, y, width: (anchor.cx / EMU_PER_PX) * scale, height: (anchor.cy / EMU_PER_PX) * scale }
		}
		case "twoCell": {
			const x = edge(cols, anchor.from.col, anchor.from.colOff, scale)
			const y = edge(rows, anchor.from.row, anchor.from.rowOff, scale)

			return {
				x,
				y,
				width: Math.max(0, edge(cols, anchor.to.col, anchor.to.colOff, scale) - x),
				height: Math.max(0, edge(rows, anchor.to.row, anchor.to.rowOff, scale) - y)
			}
		}
	}
}

// The box an object is drawn into: a side it has none of (a straight line's), or less than a pixel of at 100 %, is that
// pixel, as in the frame its drawing is laid out in; never less than one on screen.
export function drawnBox(box: SheetBox, scale = 1): SheetBox {
	const least = Math.max(1, scale)

	return box.width >= least && box.height >= least
		? box
		: { ...box, width: Math.max(least, box.width), height: Math.max(least, box.height) }
}

// Whether a side of none between two markers is the hidden indices' they span, not one of its own (a straight line's:
// both markers at one place). A side in a hidden index is hidden with it.
function hiddenBetween(axis: GridAxis, from: number, to: number, toOffset: number): boolean {
	return axisSize(axis, from) === 0 || to - from > 1 || (toOffset > 0 && axisSize(axis, to) === 0)
}

// Whether hidden rows or columns leave an object (`box`: its anchor's) no height or width: there is nothing to draw.
export function collapsed(anchor: DrawingAnchor, box: SheetBox, axes: GridAxesLike): boolean {
	if (anchor.mode !== "twoCell" || (box.width > 0 && box.height > 0)) return false

	const { from, to } = anchor

	return (
		(box.width === 0 && hiddenBetween(axes.cols, from.col, to.col, to.colOff)) ||
		(box.height === 0 && hiddenBetween(axes.rows, from.row, to.row, to.rowOff))
	)
}

// The box an object prints in, null where there is nothing of it to draw: hidden rows or columns leave none of it, or it
// has no height or width without being a line (deleted rows or columns leave both markers at one place, as a line's).
export function printedBox(object: Pick<SheetDrawingObject, "anchor" | "line">, axes: GridAxesLike): SheetBox | null {
	const { anchor, line } = object
	const box = anchorBox(anchor, axes)
	const flat = line === true ? box.width === 0 && box.height === 0 : box.width === 0 || box.height === 0

	return flat || collapsed(anchor, box, axes) ? null : drawnBox(box, axes.scale)
}

// The index whose span holds `at` and the offset into it (EMU at 100 %), past the axis's extent too.
function cellAt(axis: GridAxis, at: number, scale: number, limit: number): { index: number; offset: number } {
	const position = Math.max(0, at)
	let index: number

	if (position >= axis.total) index = axis.count + Math.floor((position - axis.total) / axis.defaultSize)
	else index = axis.indexAt(position)

	index = Math.min(index, limit - 1)

	const offset = Math.min(position - axisStart(axis, index), axisSize(axis, index))

	return { index, offset: Math.max(0, Math.round((offset / scale) * EMU_PER_PX)) }
}

function marker(axes: GridAxesLike, x: number, y: number, limits: { rows: number; cols: number }): DrawingMarker {
	const col = cellAt(axes.cols, x, axes.scale, limits.cols)
	const row = cellAt(axes.rows, y, axes.scale, limits.rows)

	return { row: row.index, col: col.index, rowOff: row.offset, colOff: col.offset }
}

// The anchor of the same kind as `anchor` (and its editAs) that puts the object in `box`.
export function anchorOf(anchor: DrawingAnchor, box: SheetBox, axes: GridAxesLike, limits: { rows: number; cols: number }): DrawingAnchor {
	const emu = (px: number): number => Math.max(0, Math.round((px / axes.scale) * EMU_PER_PX))
	const x = Math.max(0, box.x)
	const y = Math.max(0, box.y)

	switch (anchor.mode) {
		case "absolute":
			return { mode: "absolute", x: emu(x), y: emu(y), cx: emu(box.width), cy: emu(box.height) }
		case "oneCell":
			return { mode: "oneCell", from: marker(axes, x, y, limits), cx: emu(box.width), cy: emu(box.height) }
		case "twoCell":
			return {
				mode: "twoCell",
				editAs: anchor.editAs,
				from: marker(axes, x, y, limits),
				to: marker(axes, x + Math.max(0, box.width), y + Math.max(0, box.height), limits)
			}
	}
}

// Where a sheet position along an axis is on screen: in the frozen part when it lies there, else in the scrolled part.
export function screenAt(view: AxisView, at: number, frozen: boolean): number {
	return frozen
		? view.header + at - view.axis.offset(view.frozenFirst)
		: view.header + view.frozenSize + at - view.bodyStart - view.scroll
}

// Whether a box starting at `index` is drawn in the frozen part of the axis (on a split axis, in the leading pane
// when the trailing one does not show it).
export function inFrozen(view: AxisView, index: number): boolean {
	return view.frozen > 0 && inLead(view, index)
}

export interface ScreenPlacement {
	// The box on screen, from the grid's top left (laid out: mirror it for a right-to-left sheet).
	readonly box: SheetBox
	// The part of the screen it may draw in (its pane, below the headers).
	readonly clip: SheetBox
}

// The parts of an axis an object is drawn in, by whether each is the leading (frozen) one: where the cell its leading
// edge is in places it first, then, on a split axis, the other pane when that shows part of it too (Excel draws an
// object in every pane that shows it). Where neither pane shows it, the one it is placed in.
const LEAD: readonly boolean[] = [true]
const TRAIL: readonly boolean[] = [false]
const LEAD_TRAIL: readonly boolean[] = [true, false]
const TRAIL_LEAD: readonly boolean[] = [false, true]

function axisParts(view: AxisView, start: number, size: number): readonly boolean[] {
	const placed = inFrozen(view, view.axis.indexAt(start)) && start < view.axis.offset(view.frozenEnd)

	if (!view.split) return placed ? LEAD : TRAIL

	// A line has no size: it still takes a pixel.
	const end = start + Math.max(1, size)
	const leadFrom = view.axis.offset(view.frozenFirst)
	const lead = start < leadFrom + view.frozenSize && end > leadFrom
	const trailFrom = view.bodyStart + view.scroll
	const trail = view.bodyView > 0 && start < trailFrom + view.bodyView && end > trailFrom

	if (lead && trail) return placed ? LEAD_TRAIL : TRAIL_LEAD
	if (lead) return LEAD
	if (trail) return TRAIL

	return placed ? LEAD : TRAIL
}

function placeIn(view: GridView, box: SheetBox, rowsLead: boolean, colsLead: boolean): ScreenPlacement {
	const top = rowsLead ? view.rows.header : view.rows.header + view.rows.frozenSize
	const left = colsLead ? view.cols.header : view.cols.header + view.cols.frozenSize
	// A split's leading pane scrolls on its own: what it draws stays in it. Frozen parts go on into the scrolled one.
	const bottom = rowsLead && view.rows.split ? top + view.rows.frozenSize : view.height
	const right = colsLead && view.cols.split ? left + view.cols.frozenSize : view.width

	return {
		box: { x: screenAt(view.cols, box.x, colsLead), y: screenAt(view.rows, box.y, rowsLead), width: box.width, height: box.height },
		clip: { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
	}
}

// An object's box on screen, and the pane it is drawn in (by the cell its top-left corner is in; on a split axis, a
// pane that shows part of it).
export function placeOnScreen(view: GridView, box: SheetBox): ScreenPlacement {
	const rows = axisParts(view.rows, box.y, box.height)
	const cols = axisParts(view.cols, box.x, box.width)

	return placeIn(view, box, rows[0] ?? false, cols[0] ?? false)
}

const NO_PLACEMENTS: readonly ScreenPlacement[] = []

// The other panes of a split window that show part of the object placeOnScreen places, each with the box where that
// pane draws it, clipped to it (none without a split, or where one pane alone shows it).
export function otherPanes(view: GridView, box: SheetBox): readonly ScreenPlacement[] {
	if (!view.rows.split && !view.cols.split) return NO_PLACEMENTS

	const rows = axisParts(view.rows, box.y, box.height)
	const cols = axisParts(view.cols, box.x, box.width)

	if (rows.length === 1 && cols.length === 1) return NO_PLACEMENTS

	const out: ScreenPlacement[] = []

	for (const rowsLead of rows) {
		for (const colsLead of cols) {
			if (rowsLead === rows[0] && colsLead === cols[0]) continue

			out.push(placeIn(view, box, rowsLead, colsLead))
		}
	}

	return out
}

// Whether a box placed on screen (placeOnScreen's) meets the view widened by `margin` times its size on each side.
export function nearView(view: { readonly width: number; readonly height: number }, box: SheetBox, margin: number): boolean {
	const dx = view.width * margin
	const dy = view.height * margin

	return box.x < view.width + dx && box.x + box.width > -dx && box.y < view.height + dy && box.y + box.height > -dy
}

// Whether two sets of keys hold the same keys.
export function sameKeys(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
	if (a.size !== b.size) return false

	for (const key of b) if (!a.has(key)) return false

	return true
}

// A selection handle: a corner or an edge, by compass point.
export type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w"

const MIN_SIZE = 4

const MIRRORED: Readonly<Record<Handle, Handle>> = { nw: "ne", n: "n", ne: "nw", e: "w", se: "sw", s: "s", sw: "se", w: "e" }

// The handle of the sheet's own box that a handle on screen is on a right-to-left sheet, which shows the box mirrored.
export function mirroredHandle(handle: Handle | null): Handle | null {
	return handle === null ? null : MIRRORED[handle]
}

// The box after a drag of (dx, dy) screen px from `start`, by `handle` (null: the whole object). A resize ends at the
// sheet's top and left edges, its far edges staying where they are. `line`: a line or connector, which may have no
// height or no width; a side a corner leaves within a few pixels of none has none.
export function draggedBox(start: SheetBox, handle: Handle | null, dx: number, dy: number, keepRatio: boolean, line = false): SheetBox {
	if (handle === null) return { ...start, x: start.x + dx, y: start.y + dy }

	let { x, y, width, height } = start
	const west = handle.includes("w")
	const east = handle.includes("e")
	const north = handle.startsWith("n")
	const south = handle.startsWith("s")
	const corner = (east || west) && (north || south)
	// A side is never made thinner than a few pixels, or than it was.
	const minWidth = line ? 0 : Math.min(MIN_SIZE, start.width)
	const minHeight = line ? 0 : Math.min(MIN_SIZE, start.height)

	if (east) width = Math.max(minWidth, start.width + dx)
	if (west) width = Math.max(minWidth, start.width - dx)
	if (south) height = Math.max(minHeight, start.height + dy)
	if (north) height = Math.max(minHeight, start.height - dy)

	// A line keeps a length.
	if (line && width < MIN_SIZE && height < MIN_SIZE) {
		if (corner ? start.width >= start.height : east || west) width = MIN_SIZE
		else height = MIN_SIZE
	}

	if (keepRatio && corner && start.width > 0 && start.height > 0) {
		const ratio = start.width / start.height

		if (width / height > ratio) height = width / ratio
		else width = height * ratio

		// One factor for both sides, by the edge met first.
		const fit = Math.min(1, west ? (start.x + start.width) / width : 1, north ? (start.y + start.height) / height : 1)

		width *= fit
		height *= fit
	} else {
		if (corner && height < MIN_SIZE && (line || start.height === 0)) height = 0
		else if (corner && width < MIN_SIZE && (line || start.width === 0)) width = 0
		if (west) width = Math.min(width, start.x + start.width)
		if (north) height = Math.min(height, start.y + start.height)
	}

	if (west) x = start.x + start.width - width
	if (north) y = start.y + start.height - height

	return { x, y, width, height }
}

// The topmost member of a group whose box holds (`x`, `y`), fractions of the object's box as drawn, when it carries a
// macro; undefined for none (a member without one drawn over one with one takes the press).
export function macroAreaAt(object: Pick<SheetDrawingObject, "macroAreas">, x: number, y: number): DrawingMacroArea | undefined {
	const areas = object.macroAreas ?? []

	for (let k = areas.length - 1; k >= 0; k--) {
		const area = areas[k]

		if (area !== undefined && x >= area.x && x <= area.x + area.width && y >= area.y && y <= area.y + area.height) {
			return area.macro === "" ? undefined : area
		}
	}

	return undefined
}

// The macro a press at (`x`, `y`), fractions of the object's box as drawn, runs: the object's own, else the topmost
// member of a group whose box holds the point; undefined for none.
export function macroAt(object: Pick<SheetDrawingObject, "macro" | "macroAreas">, x: number, y: number): string | undefined {
	return object.macro ?? macroAreaAt(object, x, y)?.macro
}
