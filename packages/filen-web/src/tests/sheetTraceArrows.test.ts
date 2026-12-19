import { describe, expect, it } from "vitest"
import { DEFAULT_THEME, type GridCanvas, type GridPaintScene } from "@filen/office/react/sheet"
import { TRACE_FRONTIER, cellKey, mergeArrows, traceLayer, traceLevel } from "@/features/spreadsheet/formulas/traceArrows"

// Tracer arrows one level at a time: what each level draws and where the next one starts.

describe("tracing formulas a level at a time", () => {
	it("draws an arrow from each area a formula reads, and goes on from the cells read", () => {
		const formula = { sheet: 1, row: 0, col: 2 }
		const level = traceLevel(
			"precedents",
			[
				{
					cell: formula,
					areas: [
						{ sheet: 1, startRow: 0, startCol: 0, endRow: 1, endCol: 0 },
						{ sheet: 2, startRow: 4, startCol: 4, endRow: 4, endCol: 4 }
					]
				}
			],
			new Set([cellKey(formula)])
		)

		expect(level.arrows.map(arrow => arrow.to)).toEqual([formula, formula])
		expect(level.next).toEqual([
			{ sheet: 1, row: 0, col: 0 },
			{ sheet: 1, row: 1, col: 0 },
			{ sheet: 2, row: 4, col: 4 }
		])
	})

	it("draws an arrow to each formula reading a cell, and goes on from those formulas, none twice", () => {
		const cell = { sheet: 1, row: 0, col: 0 }
		const level = traceLevel(
			"dependents",
			[{ cell, areas: [{ sheet: 1, startRow: 0, startCol: 1, endRow: 0, endCol: 1 }] }],
			new Set([cellKey(cell), "1:0:1"])
		)

		expect(level.arrows).toEqual([
			{ from: { sheet: 1, startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, to: { sheet: 1, row: 0, col: 1 } }
		])
		expect(level.next).toEqual([])
	})

	it("bounds the next level", () => {
		const formula = { sheet: 1, row: 0, col: 0 }
		const level = traceLevel(
			"precedents",
			[{ cell: formula, areas: [{ sheet: 1, startRow: 10, startCol: 0, endRow: 1_000_000, endCol: 0 }] }],
			new Set()
		)

		expect(level.next.length).toBe(TRACE_FRONTIER)
	})

	it("draws an arrow once", () => {
		const arrow = { from: { sheet: 1, startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, to: { sheet: 1, row: 1, col: 1 } }

		expect(mergeArrows([arrow], [{ ...arrow }, { ...arrow, to: { sheet: 1, row: 2, col: 2 } }]).length).toBe(2)
	})
})

// A canvas that keeps the fill of every rectangle filled.
function recorder(): { canvas: GridCanvas; fills: (string | object)[] } {
	const fills: (string | object)[] = []
	const saved: (string | object)[] = []
	const none = (): undefined => undefined
	const canvas: GridCanvas = {
		fillStyle: "#000000",
		strokeStyle: "#000000",
		lineWidth: 1,
		font: "",
		textAlign: "left",
		textBaseline: "top",
		beginPath: none,
		clip: none,
		clearRect: none,
		createPattern: () => null,
		fillRect: () => {
			fills.push(canvas.fillStyle)
		},
		fillText: none,
		lineTo: none,
		measureText: () => ({ width: 0 }),
		moveTo: none,
		rect: none,
		restore: () => {
			canvas.fillStyle = saved.pop() ?? canvas.fillStyle
		},
		rotate: none,
		save: () => {
			saved.push(canvas.fillStyle)
		},
		setLineDash: none,
		setTransform: none,
		stroke: none,
		translate: none
	}

	return { canvas, fills }
}

describe("painting tracer arrows", () => {
	it("fills the mark for another sheet with the grid's background, not white", () => {
		const theme = { ...DEFAULT_THEME, background: "#121212", text: "#f5f5f5" }
		const scene: Pick<GridPaintScene, "theme" | "scale" | "cellBox" | "rangeRects"> = {
			theme,
			scale: 1,
			cellBox: () => ({ x: 100, y: 100, width: 60, height: 20 }),
			rangeRects: () => []
		}
		const { canvas, fills } = recorder()

		traceLayer([{ from: { sheet: 2, startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, to: { sheet: 1, row: 3, col: 3 } }], 1).paint(
			canvas,
			scene as GridPaintScene
		)

		// The sheet mark, then the arrow's start dot.
		expect(fills).toEqual([theme.background, theme.text])
	})
})
