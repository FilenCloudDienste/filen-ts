import { describe, expect, it } from "vitest"
import { CellFlag, type SheetTile } from "../core/sheet/protocol"
import { SPARKLINE_COLORS, SparklineColor, SparklineFlag, SparklineKindCode } from "../core/sheet/sparkline/layers"
import { SPARKLINE_DECORATOR } from "../react/sheet/overlays/sparklines"
import type { GridDecoration, GridPaintScene } from "../react/sheet/layers"
import type { GridTile } from "../react/sheet/tiles"
import { RecordingCanvas } from "./sheetGridCanvas"

// Sparklines as the grid draws them from a tile's layer: a line through the points with its marked ones, columns from
// the axis with negative ones in their colour, win/loss bars from the middle.

const SERIES = 0x376092
const NEGATIVE = 0xd00000
const HIGH = 0x00b050

function tile(kind: number, flags: number, values: readonly number[], min: number, max: number): GridTile {
	const colors = new Array<number>(SPARKLINE_COLORS).fill(-1)

	colors[SparklineColor.SERIES] = SERIES
	colors[SparklineColor.NEGATIVE] = NEGATIVE
	colors[SparklineColor.HIGH] = HIGH
	colors[SparklineColor.AXIS] = 0

	const layers: SheetTile["layers"] = {
		sparklines: {
			entries: Uint16Array.of(0),
			kinds: Uint8Array.of(kind),
			flags: Uint16Array.of(flags),
			colors: Int32Array.from(colors),
			weights: Float32Array.of(0.75),
			mins: Float64Array.of(min),
			maxs: Float64Array.of(max),
			starts: Uint32Array.of(0, values.length),
			values: Float64Array.from(values),
			positions: new Float32Array(0)
		}
	}

	return {
		key: 0,
		sheet: 0,
		tileRow: 0,
		tileCol: 0,
		version: 1,
		count: 1,
		positions: Uint16Array.of(0),
		texts: Int32Array.of(-1),
		inputs: Int32Array.of(-1),
		styles: Uint32Array.of(0),
		flags: Uint32Array.of(CellFlag.SPARKLINE),
		strings: [],
		layers
	}
}

const SCENE = { scale: 1, pixelRatio: 1 } as unknown as GridPaintScene
// 105 × 25: drawn in 100 × 20 from (12, 22).
const BOX = { x: 10, y: 20, width: 105, height: 25 }

function paint(grid: GridTile): RecordingCanvas {
	const canvas = new RecordingCanvas()
	const cell: GridDecoration = { row: 0, col: 0, flags: CellFlag.SPARKLINE, tile: grid, entry: 0, box: BOX }

	SPARKLINE_DECORATOR.paint(canvas, cell, SCENE)

	return canvas
}

function ops(canvas: RecordingCanvas, op: string): number[][] {
	return canvas.calls.filter(call => call.op === op).map(call => call.args as number[])
}

describe("sparkline painting", () => {
	it("draws a line through the points, breaking at a gap, and marks the highest point", () => {
		const canvas = paint(tile(SparklineKindCode.LINE, SparklineFlag.HIGH, [0, 10, Number.NaN, 5, 0], 0, 10))

		expect(ops(canvas, "moveTo")).toEqual([
			[12, 42],
			[87, 32]
		])
		expect(ops(canvas, "lineTo")).toEqual([
			[37, 22],
			[112, 42]
		])
		expect(canvas.calls.find(call => call.op === "stroke")?.stroke).toBe("#376092")

		const marked = canvas.calls.filter(call => call.op === "fillRect")

		expect(marked.map(call => [call.fill, call.args[0], call.args[1]])).toEqual([["#00b050", 35, 20]])
	})

	it("spans a gap when the group says so", () => {
		const canvas = paint(tile(SparklineKindCode.LINE, SparklineFlag.SPAN, [0, Number.NaN, 10], 0, 10))

		expect(ops(canvas, "moveTo")).toHaveLength(1)
		expect(ops(canvas, "lineTo")).toEqual([[112, 22]])
	})

	it("draws columns from zero, negative ones in their colour, with the axis", () => {
		const canvas = paint(tile(SparklineKindCode.COLUMN, SparklineFlag.NEGATIVE | SparklineFlag.AXIS, [10, -10], -10, 10))
		const bars = canvas.calls.filter(call => call.op === "fillRect")

		// Two slots of 50 px, bars 40 px wide in their middle; zero at y 32.
		expect(bars.map(call => [call.fill, ...call.args])).toEqual([
			["#376092", 17, 22, 40, 10],
			["#d00000", 67, 32, 40, 10]
		])
		expect(ops(canvas, "moveTo")).toEqual([[12, 32.5]])
	})

	it("draws win/loss bars up and down from the middle, none for zero", () => {
		const canvas = paint(tile(SparklineKindCode.STACKED, 0, [3, 0, -7], -7, 3))
		const bars = canvas.calls.filter(call => call.op === "fillRect").map(call => call.args)

		expect(bars).toHaveLength(2)
		expect(bars[0]?.[1]).toBe(22)
		expect(bars[0]?.[3]).toBe(10)
		expect(bars[1]?.[1]).toBe(32)
		expect(bars[1]?.[3]).toBe(10)
	})

	it("draws nothing for a sparkline without points", () => {
		const canvas = paint(tile(SparklineKindCode.LINE, 0, [], Number.NaN, Number.NaN))

		expect(canvas.calls.filter(call => call.op === "stroke" || call.op === "fillRect")).toEqual([])
	})
})
