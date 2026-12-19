import { CellFlag, type SheetTile } from "../../../core/sheet/protocol"
import { SPARKLINE_COLORS, SparklineColor, SparklineFlag, SparklineKindCode } from "../../../core/sheet/sparkline/layers"
import type { GridDecoration, GridPaintScene, SheetCellDecorator, SheetGridExtension } from "../layers"
import { rgb, type GridCanvas } from "../paint/canvas"

// Sparklines (the tile's "sparklines" layer) drawn in their cells under the text, as Excel draws them: a line through
// the points (markers on each, or on the high, low, first, last and negative ones), columns from the axis, or win/loss
// bars above and below the middle; the horizontal axis where zero is shown.

// Each layer's entries by entry, built when a cell of its tile is first drawn.
const indexes = new WeakMap<object, Map<number, number>>()

function indexOf(layer: { readonly entries: Uint16Array }, entry: number): number {
	let index = indexes.get(layer)

	if (index === undefined) {
		const built = new Map<number, number>()

		layer.entries.forEach((value, k) => built.set(value, k))
		index = built
		indexes.set(layer, built)
	}

	return index.get(entry) ?? -1
}

// Kept off the cell's edges and gridline by this much at 100 %.
const INSET = 2
// A marker's side at 100 %.
const MARKER = 4
// A column's share of its slot.
const BAR = 0.8
// Points per CSS pixel.
const PX_PER_PT = 4 / 3

export type SparklineLayer = NonNullable<NonNullable<SheetTile["layers"]>["sparklines"]>

// What marks a sparkline's points: its colours and flags, its highest and lowest values, its first and last points.
interface Marks {
	readonly layer: SparklineLayer
	readonly k: number
	readonly flags: number
	readonly high: number
	readonly low: number
	readonly first: number
	readonly last: number
}

// The colour a point is drawn in where the group marks it (high, low, first, last, negative over the given one), -1
// for none.
function pointColor(marks: Marks, i: number, value: number, fallback: number): number {
	const { layer, k, flags } = marks
	const color = (slot: number): number => layer.colors[k * SPARKLINE_COLORS + slot] ?? -1
	let chosen = fallback

	if ((flags & SparklineFlag.NEGATIVE) !== 0 && value < 0) chosen = color(SparklineColor.NEGATIVE)
	if ((flags & SparklineFlag.LOW) !== 0 && value === marks.low) chosen = color(SparklineColor.LOW)
	if ((flags & SparklineFlag.HIGH) !== 0 && value === marks.high) chosen = color(SparklineColor.HIGH)
	if ((flags & SparklineFlag.FIRST) !== 0 && i === marks.first) chosen = color(SparklineColor.FIRST)
	if ((flags & SparklineFlag.LAST) !== 0 && i === marks.last) chosen = color(SparklineColor.LAST)

	return chosen
}

export function paintSparkline(canvas: GridCanvas, cell: GridDecoration, scene: GridPaintScene): void {
	const layer = (cell.tile as SheetTile).layers?.sparklines

	if (layer === undefined) return

	const k = indexOf(layer, cell.entry)

	if (k < 0) return

	const start = layer.starts[k] ?? 0
	const count = (layer.starts[k + 1] ?? start) - start
	const min = layer.mins[k] ?? Number.NaN
	const max = layer.maxs[k] ?? Number.NaN

	if (count === 0 || Number.isNaN(min) || Number.isNaN(max)) return

	const { box } = cell
	const inset = INSET * scene.scale
	const left = box.x + inset
	const top = box.y + inset
	const width = box.width - 1 - 2 * inset
	const height = box.height - 1 - 2 * inset

	if (width <= 1 || height <= 1) return

	const kind = layer.kinds[k] ?? SparklineKindCode.LINE
	const flags = layer.flags[k] ?? 0
	const series = layer.colors[k * SPARKLINE_COLORS + SparklineColor.SERIES] ?? -1
	const axisColor = layer.colors[k * SPARKLINE_COLORS + SparklineColor.AXIS] ?? -1
	const span = max - min
	const value = (i: number): number => layer.values[start + i] ?? Number.NaN
	// Where a value lies, top to bottom (the axis's ends clamp it; a flat sparkline sits in the middle).
	const yOf = (v: number): number => (span === 0 ? top + height / 2 : top + ((max - Math.min(max, Math.max(min, v))) / span) * height)
	const dated = (flags & SparklineFlag.DATED) !== 0 && layer.positions.length > 0
	let high = -Infinity
	let low = Infinity
	let first = -1
	let last = -1

	for (let i = 0; i < count; i++) {
		const v = value(i)

		if (Number.isNaN(v)) continue

		high = Math.max(high, v)
		low = Math.min(low, v)

		if (first < 0) first = i

		last = i
	}

	const marks: Marks = { layer, k, flags, high, low, first, last }

	canvas.save()
	canvas.beginPath()
	canvas.rect(box.x, box.y, box.width, box.height)
	canvas.clip()

	if (kind === SparklineKindCode.LINE) {
		const xOf = (i: number): number =>
			dated ? left + (layer.positions[start + i] ?? 0) * width : count === 1 ? left + width / 2 : left + (i / (count - 1)) * width
		const spanGaps = (flags & SparklineFlag.SPAN) !== 0

		if ((flags & SparklineFlag.AXIS) !== 0 && axisColor >= 0 && min <= 0 && max >= 0) axisLine(canvas, axisColor, left, width, yOf(0))

		if (series >= 0) {
			canvas.strokeStyle = rgb(series)
			canvas.lineWidth = Math.max(1, (layer.weights[k] ?? 0.75) * PX_PER_PT * scene.scale)
			canvas.setLineDash([])
			canvas.beginPath()

			let open = false

			for (let i = 0; i < count; i++) {
				const v = value(i)

				if (Number.isNaN(v) || (dated && Number.isNaN(layer.positions[start + i] ?? Number.NaN))) {
					if (!spanGaps) open = false

					continue
				}

				if (open) canvas.lineTo(xOf(i), yOf(v))
				else canvas.moveTo(xOf(i), yOf(v))

				open = true
			}

			canvas.stroke()
		}

		const side = MARKER * scene.scale
		const markers = (flags & SparklineFlag.MARKERS) !== 0 ? (layer.colors[k * SPARKLINE_COLORS + SparklineColor.MARKERS] ?? -1) : -1

		for (let i = 0; i < count; i++) {
			const v = value(i)

			if (Number.isNaN(v)) continue

			const color = pointColor(marks, i, v, markers)

			if (color < 0) continue

			canvas.fillStyle = rgb(color)
			canvas.fillRect(xOf(i) - side / 2, yOf(v) - side / 2, side, side)
		}
	} else {
		const slot = width / count
		const bar = Math.max(1, slot * BAR)
		const stacked = kind === SparklineKindCode.STACKED
		// Columns rise from zero, or from the axis's end nearer to it; win/loss bars from the middle.
		const base = stacked ? top + height / 2 : yOf(Math.min(max, Math.max(min, 0)))

		if ((flags & SparklineFlag.AXIS) !== 0 && axisColor >= 0 && (stacked || (min <= 0 && max >= 0)))
			axisLine(canvas, axisColor, left, width, base)

		for (let i = 0; i < count; i++) {
			const v = value(i)

			if (Number.isNaN(v) || (stacked && v === 0)) continue

			const color = pointColor(marks, i, v, series)

			if (color < 0) continue

			const x = left + i * slot + (slot - bar) / 2
			let y0 = base
			let y1 = stacked ? (v > 0 ? top : top + height) : yOf(v)

			// A value at the axis still shows: a pixel high.
			if (Math.abs(y1 - y0) < 1) y1 = v < 0 ? y0 + 1 : y0 - 1
			if (y1 < y0) [y0, y1] = [y1, y0]

			canvas.fillStyle = rgb(color)
			canvas.fillRect(x, y0, bar, y1 - y0)
		}
	}

	canvas.restore()
}

function axisLine(canvas: GridCanvas, color: number, left: number, width: number, y: number): void {
	canvas.strokeStyle = rgb(color)
	canvas.lineWidth = 1
	canvas.setLineDash([])
	canvas.beginPath()
	canvas.moveTo(left, Math.round(y) + 0.5)
	canvas.lineTo(left + width, Math.round(y) + 0.5)
	canvas.stroke()
}

export const SPARKLINE_DECORATOR: SheetCellDecorator = { id: "sparklines", mask: CellFlag.SPARKLINE, phase: "under", paint: paintSparkline }

// The grid extension that draws sparklines.
export const SPARKLINES_EXTENSION: SheetGridExtension = { id: "sparklines", decorators: [SPARKLINE_DECORATOR] }
