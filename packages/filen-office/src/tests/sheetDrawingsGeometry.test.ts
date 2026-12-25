import { describe, expect, it } from "vitest"
import { createGridAxis } from "../react/sheet/axis"
import { anchorBox, anchorOf, draggedBox, mirroredHandle, otherPanes, placeOnScreen } from "../react/sheet/drawings/geometry"
import { gridView } from "../react/sheet/view"
import type { DrawingAnchor } from "../core/xlsx/drawings/anchor"
import type { SheetAxisLayout, SheetLayout } from "../core/sheet/protocol"

// Drawing objects on the grid: an anchor's box through the axes the grid draws with (zoom, custom and hidden sizes,
// past the extent), the anchor a dragged box gets back, and where a box shows with frozen panes and in a split window.

function axisLayout(defaultSize: number, entries: readonly (readonly [number, number, number?])[] = []): SheetAxisLayout {
	return {
		defaultSize,
		indices: Uint32Array.from(entries.map(entry => entry[0])),
		sizes: Float32Array.from(entries.map(entry => entry[1])),
		styles: new Uint32Array(entries.length),
		flags: Uint16Array.from(entries.map(entry => entry[2] ?? 0))
	}
}

const LIMITS = { rows: 1_048_576, cols: 16_384 }

function axes(scale = 1) {
	return {
		// Column B is 100 px wide; row 3 is hidden.
		cols: createGridAxis(axisLayout(64, [[1, 100]]), 50, scale),
		rows: createGridAxis(axisLayout(20, [[2, 20, 1]]), 100, scale),
		scale
	}
}

describe("drawing geometry", () => {
	it("puts a two-cell anchor's box on its cells, offsets in EMU, a hidden row taking no height", () => {
		const anchor: DrawingAnchor = {
			mode: "twoCell",
			editAs: "twoCell",
			from: { row: 1, col: 1, rowOff: 95250, colOff: 0 },
			to: { row: 4, col: 2, rowOff: 0, colOff: 9525 * 32 }
		}

		expect(anchorBox(anchor, axes())).toEqual({ x: 64, y: 30, width: 132, height: 30 })
		// At 200 % everything doubles.
		expect(anchorBox(anchor, axes(2))).toEqual({ x: 128, y: 60, width: 264, height: 60 })
	})

	it("ends an offset past its cell at the cell's far edge, and reaches past the axes' extent at the default size", () => {
		const anchor: DrawingAnchor = {
			mode: "oneCell",
			from: { row: 200, col: 0, rowOff: 9525 * 500, colOff: 0 },
			cx: 9525 * 10,
			cy: 9525 * 5
		}

		// Rows 0-99 hold 99 × 20 px (row 2 hidden); row 200 starts 100 default rows on; the offset stops at 20 px.
		expect(anchorBox(anchor, axes())).toEqual({ x: 0, y: 99 * 20 + 100 * 20 + 20, width: 10, height: 5 })
	})

	it("gives back the anchor of the same kind for a moved box, its far edge on a boundary in the next cell", () => {
		const anchor: DrawingAnchor = {
			mode: "twoCell",
			editAs: "oneCell",
			from: { row: 0, col: 0, rowOff: 0, colOff: 0 },
			to: { row: 1, col: 1, rowOff: 0, colOff: 0 }
		}

		expect(anchorOf(anchor, { x: 64, y: 40, width: 100, height: 20 }, axes(), LIMITS)).toEqual({
			mode: "twoCell",
			editAs: "oneCell",
			// y 40 is row 3's top (row 2 is hidden at 40 px).
			from: { row: 3, col: 1, rowOff: 0, colOff: 0 },
			to: { row: 4, col: 2, rowOff: 0, colOff: 0 }
		})
		expect(anchorOf({ mode: "absolute", x: 0, y: 0, cx: 1, cy: 1 }, { x: 10, y: 5, width: 20, height: 10 }, axes(2), LIMITS)).toEqual({
			mode: "absolute",
			x: 9525 * 5,
			y: Math.round(9525 * 2.5),
			cx: 9525 * 10,
			cy: 9525 * 5
		})
	})

	it("keeps a picture's proportions on a corner handle, and moves the far edge on an edge handle", () => {
		const start = { x: 60, y: 30, width: 100, height: 50 }

		expect(draggedBox(start, "se", 50, 0, true)).toEqual({ x: 60, y: 30, width: 150, height: 75 })
		expect(draggedBox(start, "nw", -50, 0, true)).toEqual({ x: 10, y: 5, width: 150, height: 75 })
		expect(draggedBox(start, "e", 30, 99, false)).toEqual({ x: 60, y: 30, width: 130, height: 50 })
		expect(draggedBox(start, null, 5, -5, false)).toEqual({ x: 65, y: 25, width: 100, height: 50 })
		// Never smaller than a few pixels.
		expect(draggedBox(start, "w", 500, 0, false).width).toBe(4)
	})

	it("ends a resize at the sheet's top and left edges, the far edges where they are, as the anchor it writes", () => {
		const start = { x: 10, y: 20, width: 118, height: 140 }
		const anchor: DrawingAnchor = { mode: "absolute", x: 0, y: 0, cx: 0, cy: 0 }
		const written = (box: ReturnType<typeof draggedBox>) => anchorBox(anchorOf(anchor, box, axes(), LIMITS), axes())
		const west = draggedBox(start, "w", -40, 0, false)
		const north = draggedBox(start, "n", 0, -50, false)

		expect(west).toEqual({ x: 0, y: 20, width: 128, height: 140 })
		expect(written(west)).toEqual(west)
		expect(north).toEqual({ x: 10, y: 0, width: 118, height: 160 })
		expect(written(north)).toEqual(north)
		expect(draggedBox(start, "nw", -40, -50, false)).toEqual({ x: 0, y: 0, width: 128, height: 160 })

		// The ratio kept: both sides give way to the edge met first, and the far corner stays.
		const wide = { x: 20, y: 10, width: 100, height: 50 }
		const kept = (from: typeof wide, handle: "nw" | "ne" | "sw", dx: number, dy: number): number[] =>
			Object.values(draggedBox(from, handle, dx, dy, true)).map(value => Math.round(value * 1000) / 1000 + 0)

		expect(kept(wide, "nw", -100, 0)).toEqual([0, 0, 120, 60])
		expect(kept(wide, "ne", 0, -60)).toEqual([20, 0, 120, 60])
		expect(kept({ ...wide, y: 400 }, "sw", -100, 0)).toEqual([0, 400, 120, 60])
		// A whole object moved past the edge keeps its size: its anchor stops there.
		expect(draggedBox(start, null, -40, 0, false)).toEqual({ x: -30, y: 20, width: 118, height: 140 })
	})

	it("keeps a line level or upright, makes one level again, and never shrinks it to a point", () => {
		const level = { x: 10, y: 20, width: 118, height: 0 }
		const upright = { x: 10, y: 20, width: 0, height: 100 }

		expect(draggedBox(level, "se", 30, 0, false)).toEqual({ ...level, width: 148 })
		expect(draggedBox(upright, "sw", 0, 30, false)).toEqual({ ...upright, height: 130 })
		// A hand's drift keeps it level; a drag beyond that slants it.
		expect(draggedBox(level, "se", 30, 3, false, true)).toEqual({ ...level, width: 148 })
		expect(draggedBox(level, "se", 30, 12, false, true)).toEqual({ ...level, width: 148, height: 12 })
		expect(draggedBox({ ...level, height: 4 }, "se", 30, -2, false, true)).toEqual({ ...level, width: 148 })
		expect(draggedBox({ ...level, height: 40 }, "se", 0, -40, false, true)).toEqual(level)
		expect(draggedBox({ ...level, height: 40 }, "nw", 200, 200, false, true)).toEqual({ x: 124, y: 60, width: 4, height: 0 })
		expect(draggedBox(level, "e", -500, 0, false, true)).toEqual({ ...level, width: 4 })
		// Its ratio kept, a side at nothing divides by nothing.
		expect(draggedBox({ ...level, height: 40 }, "se", -500, -500, true, true)).toEqual({
			x: 10,
			y: 20,
			width: 4,
			height: 4 / (118 / 40)
		})
	})

	it("names the handle a right-to-left sheet mirrors a physical one onto", () => {
		expect((["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const).map(mirroredHandle)).toEqual([
			"ne",
			"n",
			"nw",
			"w",
			"sw",
			"s",
			"se",
			"e"
		])
		expect(mirroredHandle(null)).toBeNull()
	})

	it("places a box in the scrolled pane below the frozen rows, and one on a frozen row over them", () => {
		const layout = {
			headings: true,
			rows: axisLayout(20),
			cols: axisLayout(64),
			pane: { rows: 2, cols: 0, firstRow: 0, firstCol: 0 }
		} as unknown as SheetLayout
		const view = gridView(axes(), layout, { top: 100, left: 0 }, 800, 600)
		const scrolled = placeOnScreen(view, { x: 64, y: 200, width: 10, height: 10 })
		const frozen = placeOnScreen(view, { x: 64, y: 5, width: 10, height: 10 })

		// Headers: 20 px of column header, 32 px of row header; two frozen rows of 20 px.
		expect(scrolled.box.y).toBe(20 + 40 + 200 - 40 - 100)
		expect(scrolled.clip.y).toBe(60)
		expect(frozen.box.y).toBe(25)
		expect(frozen.clip.y).toBe(20)
	})

	it("draws a box crossing a split in each pane that shows part of it, clipped to that pane", () => {
		const flat = { cols: createGridAxis(axisLayout(64), 50, 1), rows: createGridAxis(axisLayout(20), 100, 1), scale: 1 }
		const layout = {
			headings: true,
			rows: axisLayout(20),
			cols: axisLayout(64),
			pane: null,
			split: { x: 0, y: 120, firstRow: 0, firstCol: 0, topRow: 6, leftCol: 0 }
		} as unknown as SheetLayout
		// Rows 2 to 20, across the split under row 6; the lower pane scrolled to row 10.
		const chart = { x: 64, y: 40, width: 100, height: 360 }
		const view = gridView(flat, layout, { top: 200, left: 0 }, 800, 600)
		const placed = placeOnScreen(view, chart)
		const others = otherPanes(view, chart)

		// The upper pane: 20 px of column header, 120 px tall.
		expect(placed.box.y).toBe(20 + 40)
		expect(placed.clip).toMatchObject({ y: 20, height: 120 })
		expect(others).toHaveLength(1)
		expect(others[0]?.box.y).toBe(20 + 120 + 40 - 200)
		expect(others[0]?.clip).toMatchObject({ y: 140, height: 600 - 140 })
		expect(others[0]?.box.x).toBe(placed.box.x)

		// One pane alone shows it: drawn there only, even when it starts above the upper pane's first row.
		expect(otherPanes(view, { x: 64, y: 400, width: 100, height: 40 })).toHaveLength(0)

		const away = gridView(flat, layout, { top: 200, left: 0, leadRow: 30 }, 800, 600)
		const lower = placeOnScreen(away, chart)

		expect(lower.clip.y).toBe(140)
		expect(lower.box.y).toBe(20 + 120 + 40 - 200)
		expect(otherPanes(away, chart)).toHaveLength(0)
	})
})
