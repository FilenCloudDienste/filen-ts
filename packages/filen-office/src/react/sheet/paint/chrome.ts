import { columnName } from "../../../core/sheet/refs/cellRef"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../../../core/sheet/protocol"
import { shownIndices } from "../axis"
import type { GridSelection } from "../selection"
import type { SheetGridTheme } from "../theme"
import { rangeRects, segments, type GridRect } from "../layers"
import { SPLIT_BAR, paneScreen, type GridView } from "../view"
import { OUTLINE_BUTTON, groupCollapsed, groupsIn, levelCenter } from "../outline"
import { summaryOf } from "../../../core/sheet/outlineGroups"
import type { GridCanvas } from "./canvas"

// The chrome layer over the cells: column and row headers (the selection's tinted), the frozen panes' dividers,
// the selection's tint and outline, and a resize's guide. Cheap to draw again on every selection move, so the
// cells layer is left alone then. A right-to-left sheet's chrome is mirrored as its cells are (row headers on the
// right), its labels drawn unmirrored.

export interface ChromeScene {
	// Drawn over the selection, under the headers (layers.ts "chrome" layers).
	readonly overSelection?: (() => void) | undefined
	readonly view: GridView
	readonly theme: SheetGridTheme
	readonly pixelRatio: number
	// Null on a sheet with no cells (a chartsheet): nothing selected is drawn.
	readonly selection: GridSelection | null
	readonly merges: readonly SheetRange[]
	// A resize being dragged: the edge's position on screen.
	readonly guide: { readonly axis: "rows" | "cols"; readonly at: number } | null
	// A fill-handle drag: the range it would fill, outlined dashed.
	readonly fill?: SheetRange | null
	// A drag of the selection's border (cellDrag.ts): where the block would land, outlined thick, or with `insert` the
	// gridline it would be inserted at, a bar along the block's edge (Excel's I-beam).
	readonly move?: { readonly range: SheetRange; readonly insert: "rows" | "cols" | null } | null
	// The latest copy or cut on the sheet shown: a moving border round it, its dashes `offset` px along.
	readonly clip?: { readonly range: SheetRange; readonly offset: number } | null
	// The sheet is shown right to left (SheetLayout.rightToLeft): positions are laid out left to right and mirrored.
	readonly rightToLeft?: boolean
}

function layOut(canvas: GridCanvas, scene: ChromeScene): void {
	const { pixelRatio, view } = scene

	if (scene.rightToLeft === true) canvas.setTransform(-pixelRatio, 0, 0, pixelRatio, view.width * pixelRatio, 0)
	else canvas.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0)
}

// A label centred at x, y as laid out.
function label(canvas: GridCanvas, scene: ChromeScene, text: string, x: number, y: number): void {
	if (scene.rightToLeft !== true) {
		canvas.fillText(text, x, y)

		return
	}

	canvas.setTransform(scene.pixelRatio, 0, 0, scene.pixelRatio, 0, 0)
	canvas.fillText(text, scene.view.width - x, y)
	layOut(canvas, scene)
}

// How the selection covers a header's line: not at all, in part, or whole (a range of whole rows for a row header,
// whole columns for a column one), which Excel's headers show more strongly.
type Cover = "none" | "part" | "whole"

function coverOf(ranges: readonly SheetRange[], axis: "rows" | "cols", index: number): Cover {
	let cover: Cover = "none"

	for (const range of ranges) {
		if (axis === "rows" ? index < range.startRow || index > range.endRow : index < range.startCol || index > range.endCol) continue

		if (
			axis === "rows"
				? range.startCol === 0 && range.endCol >= SHEET_MAX_COLS - 1
				: range.startRow === 0 && range.endRow >= SHEET_MAX_ROWS - 1
		)
			return "whole"

		cover = "part"
	}

	return cover
}

function headers(canvas: GridCanvas, scene: ChromeScene, axis: "rows" | "cols"): void {
	const { view, theme, selection } = scene
	const own = axis === "cols" ? view.cols : view.rows
	const other = axis === "cols" ? view.rows : view.cols

	if (other.header === 0) return

	const band = other.header
	// The headings lie past this axis's outline bar.
	const from = own.gutter

	canvas.fillStyle = theme.headerBackground

	if (axis === "cols") canvas.fillRect(own.header, 0, view.width - own.header, band)
	else canvas.fillRect(0, own.header, band, view.height - own.header)

	if (from > 0) {
		canvas.fillStyle = theme.headerLine

		if (axis === "cols") canvas.fillRect(own.header, from - 1, view.width - own.header, 1)
		else canvas.fillRect(from - 1, own.header, 1, view.height - own.header)
	}

	for (const part of segments(own)) {
		canvas.save()
		canvas.beginPath()

		if (axis === "cols") canvas.rect(part.start, from, part.end - part.start, band - from)
		else canvas.rect(from, part.start, band - from, part.end - part.start)

		canvas.clip()

		for (const index of shownIndices(own.axis, part.first, part.last)) {
			const size = own.axis.size(index)
			const start = paneScreen(own, index, part.lead)
			const cover = selection === null ? "none" : coverOf(selection.ranges, axis, index)

			if (cover !== "none") {
				canvas.fillStyle = cover === "whole" ? theme.headerSelectedBackground : theme.headerActiveBackground

				if (axis === "cols") canvas.fillRect(start, from, size, band - from)
				else canvas.fillRect(from, start, band - from, size)
			}

			canvas.fillStyle = theme.headerLine

			if (axis === "cols") canvas.fillRect(start + size - 1, from, 1, band - from)
			else canvas.fillRect(from, start + size - 1, band - from, 1)

			// Hidden lines just before: a second line a pixel past the boundary, so the run shows as Excel's double line.
			if (index > 0 && size >= 3 && own.axis.size(index - 1) === 0) {
				if (axis === "cols") canvas.fillRect(start + 1, from, 1, band - from)
				else canvas.fillRect(from, start + 1, band - from, 1)
			}

			// A band kept only for the other bar's level buttons has no labels.
			if (size >= 6 && view.headings) {
				canvas.fillStyle =
					cover === "whole" ? theme.headerSelectedText : cover === "part" ? theme.headerActiveText : theme.headerText

				if (axis === "cols") label(canvas, scene, columnName(index), start + size / 2, (from + band) / 2)
				else label(canvas, scene, String(index + 1), (from + band) / 2, start + size / 2)
			}
		}

		canvas.restore()
	}

	canvas.fillStyle = theme.headerLine

	if (axis === "cols") canvas.fillRect(0, band - 1, view.width, 1)
	else canvas.fillRect(band - 1, 0, 1, view.height)
}

function drawSelection(canvas: GridCanvas, scene: ChromeScene, selection: GridSelection): void {
	const { view, theme } = scene

	// The selection: a tint over every range (the active cell left clear), then outlines: 2 px round the last range,
	// 1 px round the others and round the active cell when more than it is selected. Each has a 1 px halo inside it,
	// drawn first, so a line never loses to another outline's halo.
	canvas.fillStyle = theme.selectionFill

	for (const range of selection.ranges)
		for (const rect of rangeRects(view, range)) canvas.fillRect(rect.x, rect.y, rect.width, rect.height)

	const activeRange = scene.merges.find(
		merge =>
			selection.active.row >= merge.startRow &&
			selection.active.row <= merge.endRow &&
			selection.active.col >= merge.startCol &&
			selection.active.col <= merge.endCol
	) ?? { startRow: selection.active.row, startCol: selection.active.col, endRow: selection.active.row, endCol: selection.active.col }
	const activeRects = rangeRects(view, activeRange)

	for (const rect of activeRects) canvas.clearRect(rect.x, rect.y, rect.width, rect.height)

	const last = selection.ranges.length - 1
	const outlines: { rect: GridRect; width: number }[] = []

	selection.ranges.forEach((range, k) => {
		for (const rect of rangeRects(view, range)) outlines.push({ rect, width: k === last ? 2 : 1 })
	})

	if (last > 0 || !sameRange(selection.ranges[0], activeRange)) for (const rect of activeRects) outlines.push({ rect, width: 1 })

	canvas.fillStyle = theme.selectionHalo

	for (const { rect, width } of outlines) ring(canvas, rect, width, 1)

	canvas.fillStyle = theme.selectionLine

	for (const { rect, width } of outlines) ring(canvas, rect, 0, width)
}

export function paintChrome(canvas: GridCanvas, scene: ChromeScene): void {
	const { view, theme, selection } = scene

	layOut(canvas, scene)
	canvas.clearRect(0, 0, view.width, view.height)

	if (selection !== null) drawSelection(canvas, scene, selection)

	// The copy's moving border, as Excel's: dashes of the line over the halo, so it shows on any fill.
	if (scene.clip !== undefined && scene.clip !== null) {
		canvas.lineWidth = 1
		canvas.strokeStyle = theme.selectionHalo
		dashedRing(canvas, view, scene.clip.range, [])
		canvas.strokeStyle = theme.selectionLine
		canvas.lineDashOffset = -scene.clip.offset
		dashedRing(canvas, view, scene.clip.range, CLIP_DASH)
		canvas.lineDashOffset = 0
	}

	if (scene.fill !== undefined && scene.fill !== null) {
		canvas.strokeStyle = theme.selectionLine
		canvas.lineWidth = 1
		dashedRing(canvas, view, scene.fill, [3, 2])
	}

	if (scene.move !== undefined && scene.move !== null) drawMove(canvas, scene, scene.move)

	if (scene.overSelection !== undefined) {
		scene.overSelection()
		layOut(canvas, scene)
	}

	// Frozen panes' dividers.
	canvas.fillStyle = theme.frozenLine

	if (view.rows.frozen > 0 && !view.rows.split) canvas.fillRect(0, view.rows.header + view.rows.frozenSize - 1, view.width, 1)
	if (view.cols.frozen > 0 && !view.cols.split) canvas.fillRect(view.cols.header + view.cols.frozenSize - 1, 0, 1, view.height)

	// A split window's bars, wider than a frozen pane's line, over the edge of the leading pane.
	if (view.rows.split && view.rows.frozenSize > 0)
		canvas.fillRect(0, view.rows.header + view.rows.frozenSize - SPLIT_BAR, view.width, SPLIT_BAR)
	if (view.cols.split && view.cols.frozenSize > 0)
		canvas.fillRect(view.cols.header + view.cols.frozenSize - SPLIT_BAR, 0, SPLIT_BAR, view.height)

	canvas.font = theme.headerFont
	canvas.textAlign = "center"
	canvas.textBaseline = "middle"
	headers(canvas, scene, "cols")
	headers(canvas, scene, "rows")

	// The corner.
	if (view.cols.header > 0 && view.rows.header > 0) {
		canvas.fillStyle = theme.headerBackground
		canvas.fillRect(0, 0, view.cols.header, view.rows.header)
		canvas.fillStyle = theme.headerLine
		canvas.fillRect(view.cols.header - 1, 0, 1, view.rows.header)
		canvas.fillRect(0, view.rows.header - 1, view.cols.header, 1)
	}

	outlineBar(canvas, scene, "rows")
	outlineBar(canvas, scene, "cols")

	if (scene.guide !== null) {
		canvas.fillStyle = theme.resizeLine

		if (scene.guide.axis === "cols") canvas.fillRect(scene.guide.at - 1, 0, 2, view.height)
		else canvas.fillRect(0, scene.guide.at - 1, view.width, 2)
	}
}

// An axis's outline bar: the level buttons in the corner, and along the axis each shown group's bracket and every
// group's button on its summary (+ collapsed, − shown). Laid out as `axis` runs: `across` the bar, `along` the axis.
function outlineBar(canvas: GridCanvas, scene: ChromeScene, axis: "rows" | "cols"): void {
	const { view, theme } = scene
	const own = axis === "rows" ? view.rows : view.cols
	const other = axis === "rows" ? view.cols : view.rows
	const outline = own.outline

	if (own.gutter === 0) return

	const rect = (across: number, along: number, thick: number, long: number): void => {
		if (axis === "rows") canvas.fillRect(across, along, thick, long)
		else canvas.fillRect(along, across, long, thick)
	}
	const button = (across: number, along: number, text: string | null, collapsed: boolean): void => {
		const half = Math.floor(OUTLINE_BUTTON / 2)
		const x = Math.round(across) - half
		const y = Math.round(along) - half

		canvas.fillStyle = theme.headerBackground
		rect(x, y, OUTLINE_BUTTON, OUTLINE_BUTTON)
		canvas.fillStyle = theme.headerText
		rect(x, y, OUTLINE_BUTTON, 1)
		rect(x, y + OUTLINE_BUTTON - 1, OUTLINE_BUTTON, 1)
		rect(x, y, 1, OUTLINE_BUTTON)
		rect(x + OUTLINE_BUTTON - 1, y, 1, OUTLINE_BUTTON)

		if (text !== null) {
			if (axis === "rows") label(canvas, scene, text, x + OUTLINE_BUTTON / 2, y + OUTLINE_BUTTON / 2 + 0.5)
			else label(canvas, scene, text, y + OUTLINE_BUTTON / 2, x + OUTLINE_BUTTON / 2 + 0.5)

			return
		}

		// − drawn across the axis's direction, + with the stroke along it too.
		if (axis === "rows") {
			canvas.fillRect(x + 3, y + half, OUTLINE_BUTTON - 6, 1)

			if (collapsed) canvas.fillRect(x + half, y + 3, 1, OUTLINE_BUTTON - 6)
		} else {
			canvas.fillRect(y + 3, x + half, OUTLINE_BUTTON - 6, 1)

			if (collapsed) canvas.fillRect(y + half, x + 3, 1, OUTLINE_BUTTON - 6)
		}
	}

	// The level buttons, in the other axis's heading part of the corner.
	const corner = (other.gutter + own.header) / 2
	const buttons = view.outlineButtons

	if (buttons) {
		canvas.font = OUTLINE_FONT

		for (let level = 1; level <= outline.depth + 1; level++) button(levelCenter(level), corner, String(level), false)

		canvas.font = theme.headerFont
	}

	for (const part of segments(own)) {
		canvas.save()
		canvas.beginPath()

		if (axis === "rows") canvas.rect(0, part.start, own.gutter, part.end - part.start)
		else canvas.rect(part.start, 0, part.end - part.start, own.gutter)

		canvas.clip()

		for (const group of groupsIn(outline, part.first, part.last)) {
			const across = Math.round(levelCenter(group.level))
			const collapsed = groupCollapsed(own.axis, group)
			const summary = summaryOf(group, outline.after)

			if (!collapsed) {
				const first = Math.max(group.start, part.first)
				const last = Math.min(group.end, part.last)
				const start = paneScreen(own, first, part.lead)
				const end = paneScreen(own, last, part.lead) + own.axis.size(last)

				canvas.fillStyle = theme.headerText
				rect(across, start + 1, 1, Math.max(0, end - start - 2))

				// The tick at the end away from the summary.
				if (outline.after ? first === group.start : last === group.end) rect(across, outline.after ? start + 1 : end - 2, 5, 1)
			}

			if (buttons && summary >= part.first && summary <= part.last && summary < own.axis.count && own.axis.size(summary) > 0)
				button(across, paneScreen(own, summary, part.lead) + own.axis.size(summary) / 2, null, collapsed)
		}

		canvas.restore()
	}
}

const OUTLINE_FONT = "9px system-ui, sans-serif"

// The copy's dashes: a step of the moving border moves them one pixel, round a period of CLIP_DASH_PERIOD.
const CLIP_DASH = [4, 4]
export const CLIP_DASH_PERIOD = 8

// A 1 px line on a range's left and top gridlines and its right and bottom ones, dashed `dash`.
function dashedRing(canvas: GridCanvas, view: GridView, range: SheetRange, dash: number[]): void {
	canvas.setLineDash(dash)

	for (const rect of rangeRects(view, range)) {
		canvas.beginPath()
		canvas.rect(rect.x - 0.5, rect.y - 0.5, rect.width, rect.height)
		canvas.stroke()
	}

	canvas.setLineDash([])
}

// The line over the halo, as the selection's, so it shows on any fill.
function drawMove(
	canvas: GridCanvas,
	scene: ChromeScene,
	move: { readonly range: SheetRange; readonly insert: "rows" | "cols" | null }
): void {
	const rects = rangeRects(scene.view, move.range)

	if (move.insert === null) {
		canvas.fillStyle = scene.theme.selectionHalo

		for (const rect of rects) ring(canvas, rect, 0, 4)

		canvas.fillStyle = scene.theme.selectionLine

		for (const rect of rects) ring(canvas, rect, 0, 3)

		return
	}

	// The bar sits on the block's leading gridline: the pieces of the range (across frozen panes) that start there.
	const rows = move.insert === "rows"
	const lead = rects.reduce((least, rect) => Math.min(least, rows ? rect.y : rect.x), Number.POSITIVE_INFINITY)
	const bars = rects
		.filter(rect => (rows ? rect.y : rect.x) === lead)
		.map(rect =>
			rows
				? { x: rect.x - 1, y: rect.y - 3, width: rect.width + 1, height: 5 }
				: { x: rect.x - 3, y: rect.y - 1, width: 5, height: rect.height + 1 }
		)

	canvas.fillStyle = scene.theme.selectionHalo

	for (const bar of bars) canvas.fillRect(bar.x, bar.y, bar.width, bar.height)

	canvas.fillStyle = scene.theme.selectionLine

	for (const bar of bars)
		canvas.fillRect(bar.x + (rows ? 0 : 1), bar.y + (rows ? 1 : 0), bar.width - (rows ? 0 : 2), bar.height - (rows ? 2 : 0))
}

// A ring `width` wide, `inset` inside the rectangle's edges (its left and top gridlines included), so it never
// covers the neighbouring cells' text.
function ring(canvas: GridCanvas, rect: GridRect, inset: number, width: number): void {
	const x = rect.x - 1 + inset
	const y = rect.y - 1 + inset
	const w = rect.width + 1 - 2 * inset
	const h = rect.height + 1 - 2 * inset

	if (w <= 0 || h <= 0) return

	canvas.fillRect(x, y, w, width)
	canvas.fillRect(x, y + h - width, w, width)
	canvas.fillRect(x, y, width, h)
	canvas.fillRect(x + w - width, y, width, h)
}

function sameRange(a: SheetRange | undefined, b: SheetRange): boolean {
	return a !== undefined && a.startRow === b.startRow && a.startCol === b.startCol && a.endRow === b.endRow && a.endCol === b.endCol
}
