import { ItemFlag, rgba } from "../displayList"
import { D } from "../reader"
import { plainParagraph } from "../text"
import {
	axisPosition,
	axisSides,
	categoryBand,
	categoryPosition,
	crossingValue,
	drawRadarUnitLabel,
	tickLabels,
	valuePosition,
	type AxisState
} from "./axes"
import { estimateHeight, estimateWidth, labelBody, PX_PER_PT, type ChartBuilder, type Rect } from "./builder"
import { cacheLabels, type CachedValues, type ErrorBarData, type SeriesData } from "./data"
import { formatNumber } from "./format"
import { placeLabel, pointConfig, pointText, seriesLabels, type PendingLabel } from "./labels"
import type { Plot } from "./model"
import { backgroundColor, mutedText } from "./palette"
import { pieRadius, placeSliceLabel } from "./pieLabels"
import { scaleFraction, scaleMinorTicks, scaleTicks } from "./scale"
import { appendMarker, pointFill, pointOverridden, pointStroke, seriesName, type SeriesStyle } from "./series"
import { trendFit, trendLabel, type TrendFit } from "./trend"
import { radarPoints, seriesValue, type Blanks } from "./valueRange"
import { EDGE_SHADE, SIDE_SHADE, pieTilt, type BarDepth } from "./view3d"

// Drawing of each plot kind into the builder's list. Every series becomes one path item (plus one per
// point painted differently), so a long series costs one paint and one item, not one per point.

export interface PlotFrame {
	readonly builder: ChartBuilder
	readonly plot: Plot
	readonly styles: ReadonlyMap<number, SeriesStyle>
	readonly inner: Rect
	// The file gives the size of `inner` itself (a manual layout of the inner plot area).
	readonly manualInner: boolean
	// Category (or x) and value (or y) axes; undefined for pies.
	readonly categoryAxis: AxisState | undefined
	readonly valueAxis: AxisState | undefined
	readonly labels: PendingLabel[]
	// How the plot draws its missing points (plotBlanks).
	readonly blanks: Blanks
	// Category names shared by the plot (from the first series with categories).
	readonly categories: readonly string[]
	// On a date axis, each point's slot (NaN where it has no date); undefined when points sit by index.
	readonly slots: Float64Array | undefined
	// 3D bars: the depth behind the front of the plot.
	readonly depth?: BarDepth | undefined
}

// Points along the category axis: one per category, or on a date axis the points placed by date.
function pointTotal(frame: PlotFrame, category: AxisState): number {
	return frame.slots?.length ?? category.count
}

// Whether point `k` has a place along the category axis.
function placed(frame: PlotFrame, k: number): boolean {
	return frame.slots === undefined || !Number.isNaN(frame.slots[k] ?? Number.NaN)
}

// The category (slot) point `k` sits at.
function pointSlot(frame: PlotFrame, k: number): number {
	return frame.slots === undefined ? k : (frame.slots[k] ?? Number.NaN)
}

// On a date axis whose dates are out of order, the point indices sorted by slot (stable on ties, unplaced points
// last), so lines and areas join points in date order; null when the points already sit in order.
function slotOrder(frame: PlotFrame, count: number): Uint32Array | null {
	const slots = frame.slots

	if (slots === undefined) return null

	let last = -Infinity
	let sorted = true

	for (let k = 0; k < count; k++) {
		const slot = slots[k] ?? Number.NaN

		if (Number.isNaN(slot)) continue
		if (slot < last) {
			sorted = false

			break
		}

		last = slot
	}

	if (sorted) return null

	const order = new Uint32Array(count)

	for (let k = 0; k < count; k++) order[k] = k

	// TypedArray sort is stable; NaN slots compare after every date.
	return order.sort((a, b) => {
		const sa = slots[a] ?? Number.NaN
		const sb = slots[b] ?? Number.NaN

		if (Number.isNaN(sa)) return Number.isNaN(sb) ? 0 : 1
		if (Number.isNaN(sb)) return -1

		return sa - sb
	})
}

function clamp(value: number, low: number, high: number): number {
	return value < low ? low : value > high ? high : value
}

function axisClamp(state: AxisState, position: number): number {
	return clamp(position, Math.min(state.from, state.to), Math.max(state.from, state.to))
}

// Per-category sums for stacking: positive and negative totals, and the absolute total for percent.
function categoryTotals(plot: Plot, count: number, blanks: Blanks): Float64Array {
	const totals = new Float64Array(count)

	for (const series of plot.series) {
		for (let k = 0; k < count; k++) {
			const value = seriesValue(series, k, blanks)

			if (Number.isFinite(value)) totals[k] = (totals[k] ?? 0) + Math.abs(value)
		}
	}

	return totals
}

// Error bar end caps' half length, and the segments a curved trendline is drawn with.
const ERROR_CAP = 2.5 * PX_PER_PT
const TREND_SEGMENTS = 64
const TREND_WIDTH = 1.5 * PX_PER_PT

// Clips the segment to `box` (Liang-Barsky) into `out`; false when it misses.
function clipSegment(x0: number, y0: number, x1: number, y1: number, box: Rect, out: Float64Array): boolean {
	const dx = x1 - x0
	const dy = y1 - y0
	let t0 = 0
	let t1 = 1
	const edges = [-dx, x0 - box.x, dx, box.x + box.w - x0, -dy, y0 - box.y, dy, box.y + box.h - y0]

	for (let e = 0; e < 8; e += 2) {
		const p = edges[e] ?? 0
		const q = edges[e + 1] ?? 0

		if (p === 0) {
			if (q < 0) return false

			continue
		}

		const t = q / p

		if (p < 0) t0 = Math.max(t0, t)
		else t1 = Math.min(t1, t)

		if (t0 > t1) return false
	}

	// An end inside keeps its exact position, so segments meeting there stay joined.
	out[0] = t0 === 0 ? x0 : x0 + t0 * dx
	out[1] = t0 === 0 ? y0 : y0 + t0 * dy
	out[2] = t1 === 1 ? x1 : x0 + t1 * dx
	out[3] = t1 === 1 ? y1 : y0 + t1 * dy

	return true
}

// A polyline through the (x, y) pairs of `points` clipped to `box`; a non-finite pair breaks it.
function clippedPolyline(builder: ChartBuilder, points: readonly number[], box: Rect): void {
	const clipped = new Float64Array(4)
	let penX = Number.NaN
	let penY = Number.NaN

	for (let k = 2; k + 1 < points.length; k += 2) {
		const x0 = points[k - 2] ?? Number.NaN
		const y0 = points[k - 1] ?? Number.NaN
		const x1 = points[k] ?? Number.NaN
		const y1 = points[k + 1] ?? Number.NaN

		if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) continue
		if (!clipSegment(x0, y0, x1, y1, box, clipped)) continue

		const sx = clipped[0] ?? 0
		const sy = clipped[1] ?? 0

		if (sx !== penX || sy !== penY) builder.list.moveTo(sx, sy)

		penX = clipped[2] ?? 0
		penY = clipped[3] ?? 0
		builder.list.lineTo(penX, penY)
	}
}

function nodeNumber(builder: ChartBuilder, node: number, local: string): number {
	return builder.reader.number(builder.reader.child(node, D.C, local), "val", Number.NaN)
}

// Pixel (x, y) pairs of data points: x along the category (or x) axis, y on the value axis.
function pushPixel(frame: PlotFrame, out: number[], x: number, y: number): void {
	const along = frame.categoryAxis
	const across = frame.valueAxis

	if (along === undefined || across === undefined) return

	const a = Number.isFinite(x) ? axisPosition(along, along.scale === undefined ? x - 1 : x) : Number.NaN
	const logBase = across.scale?.logBase ?? 0
	const c = Number.isFinite(y) && (logBase <= 1 || y > 0) ? valuePosition(across, y) : Number.NaN

	if (across.horizontal) out.push(c, a)
	else out.push(a, c)
}

// c:trendline of a series (§21.2.2.211) over its points (x a category number or an x value): in axis order on
// category plots (slot order on a date axis), in data order on scatter and bubble plots. (`shiftX`, `shiftY`) moves the
// line with a 3D bar row standing behind the front.
function drawTrendlines(
	frame: PlotFrame,
	series: SeriesData,
	style: SeriesStyle,
	xs: number[],
	ys: number[],
	shiftX: number = 0,
	shiftY: number = 0
): void {
	const { builder, inner } = frame
	const reader = builder.reader
	// The row's own plane: the front plot rectangle moved back with the row.
	const box = shiftX !== 0 || shiftY !== 0 ? { x: inner.x + shiftX, y: inner.y + shiftY, w: inner.w, h: inner.h } : inner

	for (const node of series.trendlines) {
		const type = reader.attr(reader.child(node, D.C, "trendlineType"), "val") ?? "linear"
		const spPr = reader.child(node, D.C, "spPr")
		const points: number[] = []
		let fit: TrendFit | undefined

		if (type === "movingAvg") {
			const period = Math.round(nodeNumber(builder, node, "period"))
			const span = Number.isFinite(period) ? clamp(period, 2, 255) : 2
			let sum = 0

			for (let k = 0; k < ys.length; k++) {
				sum += ys[k] ?? 0

				if (k >= span) sum -= ys[k - span] ?? 0
				if (k >= span - 1) pushPixel(frame, points, xs[k] ?? Number.NaN, sum / span)
			}
		} else {
			fit = trendFit(type, xs, ys, nodeNumber(builder, node, "order"), nodeNumber(builder, node, "intercept"))

			if (fit === undefined || xs.length === 0) continue

			const curve = fit.curve

			const forward = nodeNumber(builder, node, "forward")
			const backward = nodeNumber(builder, node, "backward")
			let first = Infinity
			let last = -Infinity

			for (const x of xs) {
				first = Math.min(first, x)
				last = Math.max(last, x)
			}

			let low = first - (Number.isFinite(backward) ? Math.max(0, backward) : 0)
			const high = last + (Number.isFinite(forward) ? Math.max(0, forward) : 0)

			if ((type === "log" || type === "power") && low <= 0) low = first * 1e-3
			// A straight line stays straight on linear axes: one segment.
			const straight =
				type !== "poly" &&
				type !== "exp" &&
				type !== "log" &&
				type !== "power" &&
				(frame.valueAxis?.scale?.logBase ?? 0) <= 1 &&
				(frame.categoryAxis?.scale?.logBase ?? 0) <= 1
			const segments = straight ? 1 : TREND_SEGMENTS

			for (let s = 0; s <= segments; s++) {
				const x = low + ((high - low) * s) / segments

				pushPixel(frame, points, x, curve(x))
			}
		}

		const ln = reader.child(spPr, D.A, "ln")
		// Office's default trendline: a dotted 1.5pt line in the series colour.
		const stroke =
			ln < 0
				? builder.list.stroke({
						width: TREND_WIDTH,
						paint: builder.solid(style.color),
						dash: "sysDot",
						customDash: null,
						cap: "round",
						join: "round",
						miterLimit: 8,
						compound: "sng",
						inset: false
					})
				: builder.line(spPr, { color: style.color, width: TREND_WIDTH, round: true })

		if (shiftX !== 0 || shiftY !== 0)
			for (let p = 0; p < points.length; p += 2) {
				points[p] = (points[p] ?? Number.NaN) + shiftX
				points[p + 1] = (points[p + 1] ?? Number.NaN) + shiftY
			}

		if (stroke >= 0) {
			builder.begin()
			clippedPolyline(builder, points, box)
			builder.end(-1, stroke, box, 0, node)
		}

		// The label's box goes over the line, which runs through it when falling.
		if (fit !== undefined) trendlineLabel(frame, node, fit, points, box)
	}
}

// The equation and R² label of a trendline (c:dispEq, c:dispRSqr, c:trendlineLbl), as Office places it by default:
// above the line's last point inside the plot, ending there.
function trendlineLabel(frame: PlotFrame, node: number, fit: TrendFit, points: readonly number[], box: Rect): void {
	const { builder } = frame
	const reader = builder.reader
	const flag = (local: string): boolean => {
		const child = reader.child(node, D.C, local)

		return child >= 0 && reader.bool(child, "val", true)
	}
	const equation = flag("dispEq")
	const rSquared = flag("dispRSqr")

	if (!equation && !rSquared) return

	let x = Number.NaN
	let y = Number.NaN

	for (let p = points.length - 2; p >= 0; p -= 2) {
		const px = points[p] ?? Number.NaN
		const py = points[p + 1] ?? Number.NaN

		if (px >= box.x && px <= box.x + box.w && py >= box.y && py <= box.y + box.h) {
			x = px
			y = py

			break
		}
	}

	if (Number.isNaN(x)) return

	const label = reader.child(node, D.C, "trendlineLbl")
	const numFmt = reader.child(label, D.C, "numFmt")
	const code = numFmt < 0 ? undefined : reader.attr(numFmt, "formatCode")
	const text = builder.textProps(reader.child(label, D.C, "txPr"))
	const paragraphs = trendLabel(fit, equation, rSquared, code === "General" ? undefined : code, text, builder.date1904)
	let width = 0

	for (const paragraph of paragraphs) width = Math.max(width, estimateWidth(paragraph.runs.map(run => run.text).join(""), text.size))

	const w = Math.min(box.w, width + 8)
	const h = Math.min(box.h, estimateHeight(text.size, paragraphs.length))
	const placed: Rect = { x: clamp(x - w, box.x, box.x + box.w - w), y: clamp(y - h - 4, box.y, box.y + box.h - h), w, h }
	const spPr = reader.child(label, D.C, "spPr")

	if (spPr >= 0) {
		builder.begin()
		builder.rect(placed.x, placed.y, placed.w, placed.h)
		builder.end(builder.fill(spPr, undefined), builder.line(spPr, undefined), placed, 0, label)
	}

	frame.labels.push({ paragraphs, box: placed, anchor: "ctr", source: label < 0 ? node : label })
}

function customAmount(values: CachedValues, index: number): number {
	const numbers = values.numbers

	if (numbers === null) return 0

	// A single value applies to every point.
	const value = numbers[values.count === 1 ? 0 : index] ?? Number.NaN

	return Number.isFinite(value) ? value : 0
}

// The error bar of each point of `data` as offsets from its value: low at [2k], high at [2k + 1], NaN where it has
// none. Standard deviation bars centre on the series mean, as Office draws them; standard error is Office's
// sqrt(Σy² / (n(n - 1))). Both are of the series alone.
export function errorSpans(bars: ErrorBarData, data: ArrayLike<number> | null, count: number): Float64Array {
	const out = new Float64Array(count * 2).fill(Number.NaN)
	let mean = Number.NaN
	let deviation = 0
	let error = 0

	if (bars.valueType === "stdDev" || bars.valueType === "stdErr") {
		let n = 0
		let sum = 0
		let squares = 0

		for (let k = 0; k < count; k++) {
			const v = data?.[k] ?? Number.NaN

			if (!Number.isFinite(v)) continue

			n++
			sum += v
			squares += v * v
		}

		mean = n > 0 ? sum / n : Number.NaN

		let spread = 0

		for (let k = 0; k < count; k++) {
			const v = data?.[k] ?? Number.NaN

			if (Number.isFinite(v)) spread += (v - mean) * (v - mean)
		}

		deviation = n > 1 ? Math.sqrt(spread / (n - 1)) : 0
		error = n > 1 ? Math.sqrt(squares / (n * (n - 1))) : 0
	}

	for (let k = 0; k < count; k++) {
		const v = data?.[k] ?? Number.NaN

		if (!Number.isFinite(v)) continue

		let centre = 0
		let plus: number
		let minus: number

		switch (bars.valueType) {
			case "percentage":
				plus = minus = (Math.abs(v) * bars.value) / 100
				break
			case "stdDev":
				centre = mean - v
				plus = minus = bars.value * deviation
				break
			case "stdErr":
				plus = minus = error
				break
			case "cust":
				plus = bars.custom === undefined ? 0 : customAmount(bars.custom.plus, k)
				minus = bars.custom === undefined ? 0 : customAmount(bars.custom.minus, k)
				break
			default:
				plus = minus = bars.value
		}

		const low = centre - (bars.minus ? minus : 0)
		const high = centre + (bars.plus ? plus : 0)

		if (Number.isFinite(low) && Number.isFinite(high)) {
			out[k * 2] = low
			out[k * 2 + 1] = high
		}
	}

	return out
}

// c:errBars (§21.2.2.55) along `axis`: `data` the values the amounts derive from, `anchors` the axis value each
// point is drawn at (NaN where it is not), `totals` the percent-stacking totals, `cross` each point's pixel on the
// other direction, `lift` a pixel offset along `axis` (a 3D bar row's shift back from the front).
function drawErrorBars(
	frame: PlotFrame,
	bars: ErrorBarData,
	axis: AxisState,
	data: ArrayLike<number> | null,
	count: number,
	anchors: ArrayLike<number>,
	totals: Float64Array | null,
	cross: ArrayLike<number>,
	lift: number = 0
): void {
	const builder = frame.builder
	const stroke = builder.line(bars.spPr, { color: mutedText(builder.theme, 0.65), width: 0.75 * PX_PER_PT, round: false })

	if (stroke < 0) return

	const spans = errorSpans(bars, data, count)
	const horizontal = axis.horizontal
	const cap = (end: number, c: number): void => {
		if (horizontal) builder.segment(end, c - ERROR_CAP, end, c + ERROR_CAP)
		else builder.segment(c - ERROR_CAP, end, c + ERROR_CAP, end)
	}

	builder.begin()

	for (let k = 0; k < count; k++) {
		const anchor = anchors[k] ?? Number.NaN
		const c = cross[k] ?? Number.NaN
		const lowOffset = spans[k * 2] ?? Number.NaN
		const highOffset = spans[k * 2 + 1] ?? Number.NaN

		if (!Number.isFinite(anchor) || !Number.isFinite(c) || Number.isNaN(lowOffset)) continue

		const unit = totals === null ? 1 : 1 / ((totals[k] ?? 0) || 1)
		const lowRaw = axisPosition(axis, anchor + lowOffset * unit)
		const highRaw = axisPosition(axis, anchor + highOffset * unit)
		const lowClamped = axisClamp(axis, lowRaw)
		const highClamped = axisClamp(axis, highRaw)
		const low = lowClamped + lift
		const high = highClamped + lift

		if (low !== high) {
			if (horizontal) builder.segment(low, c, high, c)
			else builder.segment(c, low, c, high)
		}

		// A cap only where the bar ends inside the plot.
		if (!bars.endCaps) continue
		if (bars.minus && lowClamped === lowRaw) cap(low, c)
		if (bars.plus && highClamped === highRaw) cap(high, c)
	}

	builder.end(-1, stroke, frame.inner, 0, bars.node)
}

// Error bars and trendlines of a series on a category plot: `anchors` the value each point is drawn at
// (stacked, NaN where it is not), `cross` its pixel along the category axis. Trendlines fit the raw values
// at x = 1, 2, 3..., taken in `sequence` order (slot order on an out-of-order date axis) so a moving average
// runs along the axis. (`shiftX`, `shiftY`) is a 3D bar row's shift back from the front, already in `cross`.
function categoryOverlays(
	frame: PlotFrame,
	series: SeriesData,
	style: SeriesStyle,
	count: number,
	anchors: ArrayLike<number>,
	totals: Float64Array | null,
	cross: ArrayLike<number>,
	sequence: Uint32Array | null,
	shiftX: number = 0,
	shiftY: number = 0
): void {
	const value = frame.valueAxis
	const values = series.values.numbers

	if (value === undefined) return

	const lift = value.horizontal ? shiftX : shiftY

	for (const bars of series.errorBars)
		if (bars.direction === "y" || frame.plot.horizontal) drawErrorBars(frame, bars, value, values, count, anchors, totals, cross, lift)

	if (series.trendlines.length === 0) return

	const xs: number[] = []
	const ys: number[] = []

	const points = Math.min(count, series.values.count)
	const length = sequence === null ? points : sequence.length

	for (let j = 0; j < length; j++) {
		const k = sequence === null ? j : (sequence[j] ?? j)

		if (k >= points) continue

		const v = values?.[k] ?? Number.NaN

		if (!Number.isFinite(v) || !placed(frame, k)) continue

		xs.push(pointSlot(frame, k) + 1)
		ys.push(v)
	}

	drawTrendlines(frame, series, style, xs, ys, shiftX, shiftY)
}

// Error bars (x and y) and trendlines of a scatter or bubble series: `xData` its x values, `xs`/`ys` its points'
// pixels.
function xyOverlays(
	frame: PlotFrame,
	series: SeriesData,
	style: SeriesStyle,
	xData: Float64Array,
	xs: Float64Array,
	ys: Float64Array
): void {
	const xAxis = frame.categoryAxis
	const yAxis = frame.valueAxis
	const count = xs.length
	const yData = series.values.numbers

	if (xAxis === undefined || yAxis === undefined || yData === null) return

	for (const bars of series.errorBars) {
		if (bars.direction === "y") {
			const anchors = new Float64Array(count)

			for (let k = 0; k < count; k++) anchors[k] = Number.isFinite(ys[k] ?? Number.NaN) ? (yData[k] ?? Number.NaN) : Number.NaN

			drawErrorBars(frame, bars, yAxis, yData, count, anchors, null, xs)
		} else {
			const anchors = new Float64Array(count)
			const shift = xAxis.scale === undefined ? 1 : 0

			for (let k = 0; k < count; k++)
				anchors[k] = Number.isFinite(xs[k] ?? Number.NaN) ? (xData[k] ?? Number.NaN) - shift : Number.NaN

			drawErrorBars(frame, bars, xAxis, xData, count, anchors, null, ys)
		}
	}

	if (series.trendlines.length === 0) return

	const px: number[] = []
	const py: number[] = []

	for (let k = 0; k < count; k++) {
		const x = xData[k] ?? Number.NaN
		const y = yData[k] ?? Number.NaN

		if (!Number.isFinite(x) || !Number.isFinite(y)) continue

		px.push(x)
		py.push(y)
	}

	drawTrendlines(frame, series, style, px, py)
}

export function drawBars(frame: PlotFrame): void {
	const { builder, plot, inner, styles } = frame
	const category = frame.categoryAxis
	const value = frame.valueAxis

	if (category === undefined || value === undefined) return

	const stacked = plot.grouping === "stacked" || plot.grouping === "percentStacked"
	const percent = plot.grouping === "percentStacked"
	const depth = frame.depth
	// 3D bars of standard grouping stand in rows one behind another, a series a row (the first in front).
	const rows = depth === undefined ? 1 : depth.rows
	const n = stacked || rows > 1 ? 1 : Math.max(1, plot.series.length)
	const overlap = stacked ? 1 : clamp(plot.overlap, -100, 100) / 100
	const gap = clamp(plot.gapWidth, 0, 500) / 100
	const band = categoryBand(category)
	const width = band / (n - (n - 1) * overlap + gap)
	const start = (-(n - (n - 1) * overlap) * width) / 2
	const count = pointTotal(frame, category)
	const base = crossingValue(value, category.axis)
	const positive = new Float64Array(count)
	const negative = new Float64Array(count)
	const totals = percent ? categoryTotals(plot, count, frame.blanks) : null
	const vertical = !plot.horizontal
	const position = { x: 0, y: 0, w: 0, h: 0, end: 0, origin: 0, along: 0 }
	const sequence = plot.series.some(series => series.trendlines.length > 0) ? slotOrder(frame, count) : null
	// The current row's shift back from the front, and each bar's own depth.
	const shift = { x: 0, y: 0 }
	const barDx = depth === undefined ? 0 : (depth.dx / rows) * depth.fill
	const barDy = depth === undefined ? 0 : (depth.dy / rows) * depth.fill
	const edgeShade = depth === undefined ? -1 : builder.solid(rgba("000000", EDGE_SHADE))
	const sideShade = depth === undefined ? -1 : builder.solid(rgba("000000", SIDE_SHADE))
	const place = (k: number, offset: number, low: number, high: number): void => {
		const c0 = categoryPosition(category, pointSlot(frame, k)) + start + offset
		const p0 = axisClamp(value, valuePosition(value, low))
		const p1 = axisClamp(value, valuePosition(value, high))
		const alongShift = vertical ? shift.x : shift.y
		const valueShift = vertical ? shift.y : shift.x

		position.origin = p0 + valueShift
		position.end = p1 + valueShift
		position.along = c0 + width / 2 + alongShift

		if (vertical) {
			position.x = Math.min(c0, c0 + width) + shift.x
			position.w = Math.abs(width)
			position.y = Math.min(p0, p1) + shift.y
			position.h = Math.abs(p1 - p0)
		} else {
			position.y = Math.min(c0, c0 + width) + shift.y
			position.h = Math.abs(width)
			position.x = Math.min(p0, p1) + shift.x
			position.w = Math.abs(p1 - p0)
		}
	}
	// The fronts of `points` as one item.
	const paintFronts = (entry: SeriesBars, points: readonly number[], fill: number, stroke: number): void => {
		builder.begin()

		for (const k of points) {
			place(k, entry.offset, entry.lows[k] ?? 0, entry.highs[k] ?? 0)
			builder.rect(position.x, position.y, position.w, position.h)
		}

		builder.end(fill, stroke, inner, 0, entry.series.node)
	}
	const paintSeriesFronts = (entry: SeriesBars): void => {
		const { style } = entry

		paintFronts(entry, entry.regular, style.fill, style.stroke)

		for (const k of entry.special) paintFronts(entry, [k], pointFill(builder, style, k), pointStroke(style, k))
	}
	// Whether the face (`side` or not) of a 3D stacked segment lies against another segment of its column, where
	// nothing of it shows: its end toward the axis unless it is the column's only segment there, its far end unless
	// it is the last of its sign. Needs `position` placed.
	const buried = (entry: SeriesBars, k: number, side: boolean): boolean => {
		if (!stacked || (vertical ? side : !side)) return false

		const low = entry.lows[k] ?? 0
		const high = entry.highs[k] ?? 0

		if (low === high) return true

		const recede = vertical ? barDy : barDx
		const atOrigin = recede > 0 ? position.origin >= position.end : position.origin <= position.end

		if (atOrigin) return low !== 0 || ((positive[k] ?? 0) > 0 && (negative[k] ?? 0) < 0)

		return high !== (high > low ? positive[k] : negative[k])
	}
	// The faces the depth of the bars of `points` shows beside their fronts (top or bottom, and side), each in the
	// bar's fill under a darkening.
	const paintFaces = (entry: SeriesBars, points: readonly number[], fill: number, stroke: number): void => {
		for (const side of [false, true]) {
			if (side ? barDx === 0 : barDy === 0) continue

			for (const paint of [fill, side ? sideShade : edgeShade]) {
				// Without a fill there is nothing to darken.
				if (paint !== fill && fill < 0) continue

				builder.begin()

				for (const k of points) {
					place(k, entry.offset, entry.lows[k] ?? 0, entry.highs[k] ?? 0)

					if (!buried(entry, k, side)) appendDepthFace(builder, position, barDx, barDy, side)
				}

				builder.end(paint, paint === fill ? stroke : -1, inner, 0, entry.series.node)
			}
		}
	}
	// The faces of a row of 3D bars, before any front of it (each front stands nearer than every face). Faces are
	// painted from the bar the depth recedes away from: one item a series when no bar's faces reach a bar of another
	// category, else bar by bar in that order, so nearer faces cover the ones behind them.
	const paintRowFaces = (entries: readonly SeriesBars[]): void => {
		const along = vertical ? barDx : barDy
		const sign = along < 0 ? -1 : 1
		const reach = Math.abs(along)

		if (reach <= gap * Math.abs(width)) {
			// Within a cluster, neighbours' faces overlap: the series further along the depth go later.
			const forward = along * width >= 0

			for (let i = 0; i < entries.length; i++) {
				const entry = entries[forward ? i : entries.length - 1 - i]

				if (entry === undefined) continue

				const { style } = entry

				paintFaces(entry, entry.regular, style.fill, style.stroke)

				for (const k of entry.special) paintFaces(entry, [k], pointFill(builder, style, k), pointStroke(style, k))
			}

			return
		}

		const owners: number[] = []
		const points: number[] = []
		const keys: number[] = []

		entries.forEach((entry, index) => {
			for (const list of [entry.regular, entry.special])
				for (const k of list) {
					owners.push(index)
					points.push(k)
					keys.push((categoryPosition(category, pointSlot(frame, k)) + entry.offset) * sign)
				}
		})

		// Stable: a stack's segments keep their series order.
		const order = Array.from(keys.keys()).sort((a, b) => (keys[a] ?? 0) - (keys[b] ?? 0))
		const spacing = Math.abs(width) + reach
		const run: number[] = []

		for (let i = 0; i < order.length;) {
			const first = order[i] ?? 0
			const entry = entries[owners[first] ?? 0]

			if (entry === undefined) break

			const k0 = points[first] ?? 0
			const special = pointOverridden(entry.style, k0)
			let j = i + 1

			run.length = 0
			run.push(k0)

			// Bars of one series and paint share an item while their faces cannot reach one another.
			while (!special && j < order.length) {
				const next = order[j] ?? 0
				const previous = order[j - 1] ?? 0
				const k = points[next] ?? 0

				if (owners[next] !== owners[first] || pointOverridden(entry.style, k)) break
				if ((keys[next] ?? 0) - (keys[previous] ?? 0) < spacing) break

				run.push(k)
				j++
			}

			if (special) paintFaces(entry, run, pointFill(builder, entry.style, k0), pointStroke(entry.style, k0))
			else paintFaces(entry, run, entry.style.fill, entry.style.stroke)

			i = j
		}
	}
	// One series' bars: each point's extent (stacked, NaN high where it has none), and its points in the series' own
	// paint and those with their own.
	const measure = (order: number): SeriesBars | undefined => {
		const series = plot.series[order]
		const style = series === undefined ? undefined : styles.get(series.node)

		if (series === undefined || style === undefined) return undefined

		const points = Math.min(count, series.values.count)
		const lows = new Float64Array(points)
		const highs = new Float64Array(points).fill(Number.NaN)

		for (let k = 0; k < points; k++) {
			let v = seriesValue(series, k, frame.blanks)

			if (!Number.isFinite(v) || !placed(frame, k)) continue
			if (totals !== null) v = (totals[k] ?? 0) === 0 ? 0 : v / (totals[k] ?? 1)

			let low = base
			let high = v

			if (stacked) {
				low = v >= 0 ? (positive[k] ?? 0) : (negative[k] ?? 0)
				high = low + v

				if (v >= 0) positive[k] = high
				else negative[k] = high
			}

			lows[k] = low
			highs[k] = high
		}

		const regular: number[] = []
		const special: number[] = []

		for (let k = 0; k < points; k++) {
			if (Number.isNaN(highs[k] ?? Number.NaN)) continue
			if (pointOverridden(style, k)) special.push(k)
			else regular.push(k)
		}

		return { order, series, style, offset: stacked || rows > 1 ? 0 : order * width * (1 - overlap), lows, highs, regular, special }
	}
	const setShift = (order: number): void => {
		shift.x = depth === undefined || rows === 1 ? 0 : (depth.dx * order) / rows
		shift.y = depth === undefined || rows === 1 ? 0 : (depth.dy * order) / rows
	}
	// Error bars, trendlines and labels of a series, moved with its row.
	const finish = (entry: SeriesBars): void => {
		const { order, series, style, offset, lows, highs } = entry
		const points = highs.length
		const labels = seriesLabels(builder, plot.dataLabels, series.node)

		setShift(order)

		if (series.errorBars.length > 0 || series.trendlines.length > 0) {
			const centres = new Float64Array(points)

			for (let k = 0; k < points; k++)
				centres[k] = categoryPosition(category, pointSlot(frame, k)) + start + offset + width / 2 + (vertical ? shift.x : shift.y)

			categoryOverlays(frame, series, style, points, highs, totals, centres, sequence, shift.x, shift.y)
		}

		if (labels === undefined) return

		for (let k = 0; k < points; k++) {
			const config = pointConfig(labels, k, frame.labels)
			const raw = seriesValue(series, k, frame.blanks)

			if (config === undefined || Number.isNaN(highs[k] ?? Number.NaN)) continue

			place(k, offset, lows[k] ?? 0, highs[k] ?? 0)

			const share = totals === null ? Number.NaN : raw / ((totals[k] ?? 0) || 1)
			const text = pointText(builder, config, {
				series,
				index: k,
				name: seriesName(series, order, builder.chartText),
				category: frame.categories[k] ?? "",
				value: raw,
				share
			})

			if (text === "") continue

			const where = config.position || (stacked ? "ctr" : "outEnd")
			// Direction the bar grows in, in pixels along the value axis.
			const grows = position.end - position.origin >= 0 ? 1 : -1
			const tip = where === "inBase" ? position.origin : where === "ctr" ? (position.origin + position.end) / 2 : position.end
			const empty = Math.abs(position.end - position.origin) < NO_LENGTH
			const outward = empty
				? emptyBarSide(frame, category, value, base, lows[k] ?? 0, highs[k] ?? 0, where)
				: where === "outEnd" || where === "inBase"
					? grows
					: -grows
			const side = where === "ctr" ? "ctr" : vertical ? (outward > 0 ? "b" : "t") : outward > 0 ? "r" : "l"

			const label = placeLabel(
				text,
				config,
				vertical ? position.along : tip,
				vertical ? tip : position.along,
				side,
				series.node,
				inner,
				// Beside upright bars stands the next label; between lying ones few lines fit.
				vertical ? Math.abs(band) : inner.w * 0.4
			)

			// Above an axis at the top of a chart without a title, the label would leave the chart.
			frame.labels.push(empty && label.box.y < 0 ? { ...label, box: { ...label.box, y: 0 } } : label)
		}
	}

	if (depth === undefined) {
		for (let order = 0; order < plot.series.length; order++) {
			const entry = measure(order)

			if (entry === undefined) continue

			paintSeriesFronts(entry)
			finish(entry)
		}
	} else if (rows > 1) {
		// Rows are drawn from the back.
		for (let order = plot.series.length - 1; order >= 0; order--) {
			const entry = measure(order)

			if (entry === undefined) continue

			setShift(order)
			paintRowFaces([entry])
			paintSeriesFronts(entry)
			finish(entry)
		}
	} else {
		const entries: SeriesBars[] = []

		for (let order = 0; order < plot.series.length; order++) {
			const entry = measure(order)

			if (entry !== undefined) entries.push(entry)
		}

		setShift(0)
		paintRowFaces(entries)

		for (const entry of entries) paintSeriesFronts(entry)
		for (const entry of entries) finish(entry)
	}
}

// A bar shorter than this (px) has no length: its two ends differ by rounding at most.
const NO_LENGTH = 1e-6

// The direction (1 or -1, in pixels along the value axis) the label of a bar without a length goes: there is no inside,
// so toward higher values, unless the category labels stand there. A negative bar cut off at the axis's end keeps its
// side (its inner end faces the axis). `base` is the value bars start at, `low` and `high` the bar's own ends.
function emptyBarSide(
	frame: PlotFrame,
	category: AxisState,
	value: AxisState,
	base: number,
	low: number,
	high: number,
	where: string
): number {
	const up = value.to < value.from ? -1 : 1
	const end = valuePosition(value, high)
	const at = axisClamp(value, end)

	if (where !== "inEnd" && high < 0 && high < low && at !== end) return -up

	// On other segments of its stack: away from where their labels go.
	if (Math.abs(at - valuePosition(value, base)) > NO_LENGTH) return where === "inEnd" ? up : -up

	return categoryLabelsBeyond(frame, category, at, up) ? -up : up
}

// Whether the category labels stand right beside `at` (px along the value axis), in the direction `toward` (1 or -1).
function categoryLabelsBeyond(frame: PlotFrame, category: AxisState, at: number, toward: number): boolean {
	const { inner } = frame
	const { deleted, labelPosition } = category.axis

	if (category.table === 0 && (deleted || labelPosition === "none")) return false

	const side = axisSides(category).labels

	if (side !== (category.horizontal ? (toward < 0 ? "t" : "b") : toward < 0 ? "l" : "r")) return false

	const atEdge = category.table > 0 || labelPosition === "low" || labelPosition === "high"
	const edge = side === "t" ? inner.y : side === "b" ? inner.y + inner.h : side === "l" ? inner.x : inner.x + inner.w

	return Math.abs((atEdge ? edge : category.line) - at) < 1
}

// One series of a bar plot, measured: its bars' offset in a cluster, each point's low and high value (high NaN where
// the point has no bar), and its points in the series' own paint and in their own.
interface SeriesBars {
	readonly order: number
	readonly series: SeriesData
	readonly style: SeriesStyle
	readonly offset: number
	readonly lows: Float64Array
	readonly highs: Float64Array
	readonly regular: readonly number[]
	readonly special: readonly number[]
}

// The face a box swept by (dx, dy) shows beside its front rectangle: along its top or bottom edge, or (`side`) along
// its left or right edge, whichever the depth recedes past.
function appendDepthFace(
	builder: ChartBuilder,
	front: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
	dx: number,
	dy: number,
	side: boolean
): void {
	const list = builder.list
	const { x, y, w, h } = front

	if (side) {
		const edge = dx > 0 ? x + w : x

		list.moveTo(edge, y)
		list.lineTo(edge + dx, y + dy)
		list.lineTo(edge + dx, y + h + dy)
		list.lineTo(edge, y + h)
	} else {
		const edge = dy < 0 ? y : y + h

		list.moveTo(x, edge)
		list.lineTo(x + w, edge)
		list.lineTo(x + w + dx, edge + dy)
		list.lineTo(x + dx, edge + dy)
	}

	list.close()
}

// Catmull-Rom through the points [from, to) of xs/ys as cubic segments, from the current point.
function smoothRun(builder: ChartBuilder, xs: Float64Array, ys: Float64Array, run: readonly number[]): void {
	for (let r = 0; r + 1 < run.length; r++) {
		const p0 = run[Math.max(0, r - 1)] ?? 0
		const p1 = run[r] ?? 0
		const p2 = run[r + 1] ?? 0
		const p3 = run[Math.min(run.length - 1, r + 2)] ?? 0
		const x1 = xs[p1] ?? 0
		const y1 = ys[p1] ?? 0
		const x2 = xs[p2] ?? 0
		const y2 = ys[p2] ?? 0

		builder.list.cubicTo(
			x1 + ((xs[p2] ?? 0) - (xs[p0] ?? 0)) / 6,
			y1 + ((ys[p2] ?? 0) - (ys[p0] ?? 0)) / 6,
			x2 - ((xs[p3] ?? 0) - (xs[p1] ?? 0)) / 6,
			y2 - ((ys[p3] ?? 0) - (ys[p1] ?? 0)) / 6,
			x2,
			y2
		)
	}
}

// A polyline through finite points; NaN breaks the line (gaps) unless blanks span them.
// `order`, when given, is the sequence the points are joined in; otherwise index order.
function polyline(
	builder: ChartBuilder,
	xs: Float64Array,
	ys: Float64Array,
	smooth: boolean,
	span: boolean,
	closed: boolean,
	order: Uint32Array | null = null
): void {
	let run: number[] = []
	const flush = (): void => {
		if (run.length === 0) return

		builder.list.moveTo(xs[run[0] ?? 0] ?? 0, ys[run[0] ?? 0] ?? 0)

		if (smooth && run.length > 2) {
			smoothRun(builder, xs, ys, run)
		} else {
			for (let r = 1; r < run.length; r++) builder.list.lineTo(xs[run[r] ?? 0] ?? 0, ys[run[r] ?? 0] ?? 0)
		}

		if (closed) builder.list.close()

		run = []
	}

	for (let j = 0; j < xs.length; j++) {
		const k = order === null ? j : (order[j] ?? j)

		if (Number.isFinite(xs[k] ?? Number.NaN) && Number.isFinite(ys[k] ?? Number.NaN)) run.push(k)
		else if (!span) flush()
	}

	flush()
}

function drawMarkers(builder: ChartBuilder, style: SeriesStyle, xs: Float64Array, ys: Float64Array, inner: Rect, source: number): void {
	const marker = style.marker

	if (marker === undefined) return

	builder.begin()

	for (let k = 0; k < xs.length; k++) {
		const x = xs[k] ?? Number.NaN
		const y = ys[k] ?? Number.NaN

		if (Number.isFinite(x) && Number.isFinite(y)) appendMarker(builder, marker.symbol, x, y, marker.radius)
	}

	builder.end(marker.fill, marker.stroke, inner, 0, source)
}

// The x value of point `k` of a scatter or bubble series as its label shows it; its number (where it is drawn) in a
// series without x values.
function xName(frame: PlotFrame, series: SeriesData, k: number): string {
	const { count, strings, numbers, formatCode } = series.categories

	if (count === 0) return String(k + 1)
	if (strings !== null) return strings[k] ?? ""

	return formatNumber(numbers?.[k] ?? Number.NaN, frame.categoryAxis?.axis.format ?? formatCode, frame.builder.date1904)
}

// `ownX`: categories are named by the series' own x values, not the plot's shared category names.
function pointLabels(
	frame: PlotFrame,
	series: SeriesData,
	order: number,
	xs: Float64Array,
	ys: Float64Array,
	fallback: "r" | "ctr" | "t",
	ownX: boolean = false
): void {
	const labels = seriesLabels(frame.builder, frame.plot.dataLabels, series.node)

	if (labels === undefined) return

	for (let k = 0; k < xs.length; k++) {
		const config = pointConfig(labels, k, frame.labels)
		const x = xs[k] ?? Number.NaN
		const y = ys[k] ?? Number.NaN
		const raw = series.values.numbers?.[k] ?? Number.NaN

		if (config === undefined || !Number.isFinite(x) || !Number.isFinite(y)) continue

		const text = pointText(frame.builder, config, {
			series,
			index: k,
			name: seriesName(series, order, frame.builder.chartText),
			category: ownX ? xName(frame, series, k) : (frame.categories[k] ?? ""),
			value: raw,
			share: Number.NaN
		})
		const where = config.position
		const side = where === "t" || where === "b" || where === "l" || where === "r" || where === "ctr" ? where : fallback

		if (text !== "") frame.labels.push(placeLabel(text, config, x, y, side, series.node, frame.inner))
	}
}

function smoothFlag(frame: PlotFrame, series: SeriesData): boolean {
	const node = frame.builder.reader.child(series.node, D.C, "smooth")

	return node < 0 ? frame.plot.smooth : frame.builder.reader.bool(node, "val", true)
}

export function drawLinesOrAreas(frame: PlotFrame): void {
	const { builder, plot, inner, styles } = frame
	const category = frame.categoryAxis
	const value = frame.valueAxis

	if (category === undefined || value === undefined) return

	const count = pointTotal(frame, category)
	const stacked = plot.grouping === "stacked" || plot.grouping === "percentStacked"
	const percent = plot.grouping === "percentStacked"
	const area = plot.kind === "area"
	const blanks = frame.blanks
	const totals = percent ? categoryTotals(plot, count, blanks) : null
	const cumulative = new Float64Array(count)
	const base = crossingValue(value, category.axis)
	const baseY = axisClamp(value, valuePosition(value, base))
	const xs = new Float64Array(count)
	// Per category, the series' highest and lowest y (for the high-low and drop lines).
	const extents = plot.hiLowLines >= 0 || plot.dropLines >= 0
	const tops = extents ? new Float64Array(count).fill(Number.NaN) : null
	const bottoms = extents ? new Float64Array(count).fill(Number.NaN) : null
	const widen = (ys: Float64Array): void => {
		if (tops === null || bottoms === null) return

		for (let k = 0; k < count; k++) {
			const y = ys[k] ?? Number.NaN

			if (!Number.isFinite(y)) continue

			const top = tops[k] ?? Number.NaN
			const bottom = bottoms[k] ?? Number.NaN

			tops[k] = Number.isFinite(top) ? Math.min(top, y) : y
			bottoms[k] = Number.isFinite(bottom) ? Math.max(bottom, y) : y
		}
	}

	for (let k = 0; k < count; k++) xs[k] = categoryPosition(category, pointSlot(frame, k))

	const sequence = slotOrder(frame, count)
	const upDown = plot.upDownBars >= 0 && plot.series.length > 1
	// One series' points on the value axis, stacked on `running`.
	const place = (series: SeriesData, running: Float64Array, wantTips: boolean): SeriesRow => {
		const ys = new Float64Array(count).fill(Number.NaN)
		const previous = area && stacked ? running.slice() : null
		// The value each point is drawn at, for its error bars and the up-down bars.
		const tips = wantTips ? new Float64Array(count).fill(Number.NaN) : null

		for (let k = 0; k < Math.min(count, series.values.count); k++) {
			let v = seriesValue(series, k, blanks)

			if (!Number.isFinite(v) || !placed(frame, k)) continue
			if (totals !== null) v = (totals[k] ?? 0) === 0 ? 0 : v / (totals[k] ?? 1)
			if (stacked) {
				v += running[k] ?? 0
				running[k] = v
			}

			ys[k] = axisClamp(value, valuePosition(value, v))

			if (tips !== null) tips[k] = v
		}

		return { ys, tips, previous }
	}

	// Up-down bars and the high-low lines go under the series: a first pass finds every category's extent and keeps
	// only the first and last series' points.
	if (upDown) {
		const running = new Float64Array(count)
		const lastOrder = plot.series.length - 1
		let open: SeriesRow | undefined
		let close: SeriesRow | undefined

		for (let order = 0; order <= lastOrder; order++) {
			const series = plot.series[order]

			if (series === undefined || styles.get(series.node) === undefined) continue

			const row = place(series, running, order === 0 || order === lastOrder)

			widen(row.ys)

			if (order === 0) open = row
			if (order === lastOrder) close = row
		}

		highLowLines(frame, xs, tops, bottoms, count)
		upDownBars(frame, xs, open, close, count)
	}

	plot.series.forEach((series, order) => {
		const style = styles.get(series.node)

		if (style === undefined) return

		const { ys, tips, previous } = place(series, cumulative, series.errorBars.length > 0)

		if (!upDown) widen(ys)

		if (area) {
			builder.begin()

			let first = -1
			let last = -1

			for (let j = 0; j < count; j++) {
				const k = sequence === null ? j : (sequence[j] ?? j)

				if (!Number.isFinite(ys[k] ?? Number.NaN)) continue
				if (first < 0) {
					first = j
					builder.list.moveTo(xs[k] ?? 0, previous === null ? baseY : axisClamp(value, valuePosition(value, previous[k] ?? 0)))
				}

				builder.list.lineTo(xs[k] ?? 0, ys[k] ?? 0)
				last = j
			}

			if (first >= 0) {
				for (let j = last; j >= first; j--) {
					const k = sequence === null ? j : (sequence[j] ?? j)

					if (Number.isFinite(xs[k] ?? Number.NaN))
						builder.list.lineTo(
							xs[k] ?? 0,
							previous === null ? baseY : axisClamp(value, valuePosition(value, previous[k] ?? 0))
						)
				}

				builder.list.close()
			}

			builder.end(style.fill, style.stroke, inner, ItemFlag.EVEN_ODD, series.node)
			categoryOverlays(frame, series, style, count, tips ?? ys, totals, xs, sequence)
			pointLabels(frame, series, order, xs, ys, "ctr")

			return
		}

		builder.begin()
		polyline(builder, xs, ys, smoothFlag(frame, series), blanks === "span", false, sequence)
		builder.end(-1, style.stroke, inner, 0, series.node)
		drawMarkers(builder, style, xs, ys, inner, series.node)
		categoryOverlays(frame, series, style, count, tips ?? ys, totals, xs, sequence)
		pointLabels(frame, series, order, xs, ys, "r")
	})

	// Drop lines: from each category's points to the category axis.
	if (tops !== null && bottoms !== null && plot.dropLines >= 0) {
		const stroke = builder.line(builder.reader.child(plot.dropLines, D.C, "spPr"), {
			color: mutedText(builder.theme, 0.65),
			width: 0.75 * PX_PER_PT,
			round: false
		})
		const axisLine = axisClamp(value, category.line)

		if (stroke >= 0) {
			builder.begin()

			for (let k = 0; k < count; k++) {
				const top = tops[k] ?? Number.NaN
				const bottom = bottoms[k] ?? Number.NaN

				if (!Number.isFinite(top) || !Number.isFinite(bottom)) continue

				const from = Math.min(top, axisLine)
				const to = Math.max(bottom, axisLine)

				if (from !== to) builder.segment(xs[k] ?? 0, from, xs[k] ?? 0, to)
			}

			builder.end(-1, stroke, inner, 0, plot.dropLines)
		}
	}

	if (!upDown) highLowLines(frame, xs, tops, bottoms, count)
}

interface SeriesRow {
	// Each point's position on the value axis and, when wanted, the value it is drawn at.
	readonly ys: Float64Array
	readonly tips: Float64Array | null
	// Stacked areas: the running total under the series.
	readonly previous: Float64Array | null
}

// High-low lines: from each category's highest value to its lowest.
function highLowLines(frame: PlotFrame, xs: Float64Array, tops: Float64Array | null, bottoms: Float64Array | null, count: number): void {
	const { builder, plot, inner } = frame

	if (tops === null || bottoms === null || plot.hiLowLines < 0) return

	const stroke = builder.line(builder.reader.child(plot.hiLowLines, D.C, "spPr"), {
		color: mutedText(builder.theme, 0.75),
		width: 1,
		round: false
	})

	if (stroke < 0) return

	builder.begin()

	for (let k = 0; k < count; k++) {
		const top = tops[k] ?? Number.NaN
		const bottom = bottoms[k] ?? Number.NaN

		if (Number.isFinite(top) && Number.isFinite(bottom) && top !== bottom) builder.segment(xs[k] ?? 0, top, xs[k] ?? 0, bottom)
	}

	builder.end(-1, stroke, inner, 0, plot.hiLowLines)
}

// Up-down bars (c:upDownBars): per category a bar from the first series' value to the last series' value, in
// c:upBars where the last is higher, c:downBars where it is lower; c:gapWidth (percent of a bar's width) between
// neighbouring bars. Unstyled, they are Office's: up bars in the background colour, down bars dark, both outlined.
function upDownBars(frame: PlotFrame, xs: Float64Array, open: SeriesRow | undefined, close: SeriesRow | undefined, count: number): void {
	const { builder, plot, inner } = frame
	const category = frame.categoryAxis
	const reader = builder.reader
	const node = plot.upDownBars

	const opens = open?.tips ?? null
	const closes = close?.tips ?? null

	if (category === undefined || open === undefined || close === undefined || opens === null || closes === null) return

	const gap = clamp(nodeNumber(builder, node, "gapWidth"), 0, 500)
	const width = Math.abs(categoryBand(category)) / (1 + (Number.isFinite(gap) ? gap : 150) / 100)
	const edge = mutedText(builder.theme, 0.65)
	const outline = { color: edge, width: 0.75 * PX_PER_PT, round: false }
	const up = reader.child(reader.child(node, D.C, "upBars"), D.C, "spPr")
	const down = reader.child(reader.child(node, D.C, "downBars"), D.C, "spPr")

	for (const rising of [true, false]) {
		const spPr = rising ? up : down

		builder.begin()

		for (let k = 0; k < count; k++) {
			const from = opens[k] ?? Number.NaN
			const to = closes[k] ?? Number.NaN
			const y0 = open.ys[k] ?? Number.NaN
			const y1 = close.ys[k] ?? Number.NaN

			if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(y0) || !Number.isFinite(y1) || to > from !== rising)
				continue

			const x = xs[k] ?? 0

			builder.rect(x - width / 2, Math.min(y0, y1), width, Math.abs(y1 - y0))
		}

		builder.end(builder.fill(spPr, rising ? backgroundColor(builder.theme) : edge), builder.line(spPr, outline), inner, 0, node)
	}
}

// How far (px) beyond the plot a point still counts as on its edge.
const PLOT_EDGE = 0.5

function grownRect(rect: Rect, by: number): Rect {
	return { x: rect.x - by, y: rect.y - by, w: rect.w + by * 2, h: rect.h + by * 2 }
}

// The least and greatest pixel an axis shows points at. computeScale rounds the bounds the file gives, so a point on one
// can lie a little beyond the plot.
function shownSpan(state: AxisState, low: number, high: number): [number, number] {
	const { axis, scale } = state

	if (scale === undefined) return [low, high]

	const ends = [
		valuePosition(state, Math.min(scale.min, axis.min ?? scale.min)),
		valuePosition(state, Math.max(scale.max, axis.max ?? scale.max))
	]

	return [Math.min(low, ...ends), Math.max(high, ...ends)]
}

// The plot with the room points on its edge need.
function shownRect(inner: Rect, xAxis: AxisState, yAxis: AxisState): Rect {
	const [left, right] = shownSpan(xAxis, inner.x, inner.x + inner.w)
	const [top, bottom] = shownSpan(yAxis, inner.y, inner.y + inner.h)

	return grownRect({ x: left, y: top, w: right - left, h: bottom - top }, PLOT_EDGE)
}

interface XyPoints {
	// Every point's pixel, NaN where it has none.
	readonly xs: Float64Array
	readonly ys: Float64Array
	// The same without the points beyond the plot, which draw no marker, bubble, label or error bar; the same arrays
	// when there are none.
	readonly shownXs: Float64Array
	readonly shownYs: Float64Array
	// The x values, for error bars and trendlines.
	readonly xData: Float64Array | null
}

// The first `count` points of a scatter or bubble series; those in `area` show.
function xyPoints(xAxis: AxisState, yAxis: AxisState, series: SeriesData, count: number, blanks: Blanks, area: Rect): XyPoints {
	const xs = new Float64Array(count)
	const ys = new Float64Array(count)
	const numbers = series.categories.numbers
	const xData = series.errorBars.length > 0 || series.trendlines.length > 0 ? new Float64Array(count) : null
	const { x: left, y: top, w, h } = area
	let shownXs = xs
	let shownYs = ys

	for (let k = 0; k < count; k++) {
		// String x values plot at 1, 2, 3... as Office does.
		const xValue = numbers === null ? k + 1 : (numbers[k] ?? Number.NaN)
		const yValue = seriesValue(series, k, blanks)
		const along = Number.isFinite(xValue) ? axisPosition(xAxis, xAxis.scale === undefined ? xValue - 1 : xValue) : Number.NaN
		const across = Number.isFinite(yValue) ? valuePosition(yAxis, yValue) : Number.NaN

		xs[k] = along
		ys[k] = across

		if (xData !== null) xData[k] = xValue

		const beyond = along < left || along > left + w || across < top || across > top + h

		if (beyond && shownXs === xs) {
			shownXs = xs.slice()
			shownYs = ys.slice()
		}

		if (shownXs !== xs) {
			shownXs[k] = beyond ? Number.NaN : along
			shownYs[k] = beyond ? Number.NaN : across
		}
	}

	return { xs, ys, shownXs, shownYs, xData }
}

// A clip to `rect`, placed as the chart's items are. Call it outside begin() and end().
function rectClip(builder: ChartBuilder, rect: Rect): number {
	const list = builder.list
	const { commandCount, coordCount } = list

	builder.rect(rect.x, rect.y, rect.w, rect.h)

	return list.clip(builder.matrix, commandCount, coordCount, false, -1)
}

// The line of a scatter series, cut at the edge of `area` where it runs to a point beyond it.
function scatterLine(frame: PlotFrame, series: SeriesData, stroke: number, points: XyPoints, area: Rect): void {
	const { builder, inner } = frame
	const { xs, ys } = points
	const smooth = smoothFlag(frame, series)
	const span = frame.blanks === "span"

	if (stroke < 0) return

	if (points.shownXs === xs || smooth) {
		// A curve is clipped as drawn, with room for the width of a line along the edge.
		const room = (builder.list.strokes[stroke]?.width ?? 0) / 2
		const clip = points.shownXs === xs ? -1 : rectClip(builder, grownRect(area, room))
		const item = builder.list.itemCount

		builder.begin()
		polyline(builder, xs, ys, smooth, span, false)
		builder.end(-1, stroke, inner, 0, series.node)

		if (clip >= 0) builder.list.setItemClip(item, clip)

		return
	}

	const pairs: number[] = []

	for (let k = 0; k < xs.length; k++) {
		const x = xs[k] ?? Number.NaN
		const y = ys[k] ?? Number.NaN

		if (!span || (Number.isFinite(x) && Number.isFinite(y))) pairs.push(x, y)
	}

	builder.begin()
	clippedPolyline(builder, pairs, area)
	builder.end(-1, stroke, inner, 0, series.node)
}

export function drawScatter(frame: PlotFrame): void {
	const { builder, plot, inner, styles } = frame
	const xAxis = frame.categoryAxis
	const yAxis = frame.valueAxis

	if (xAxis === undefined || yAxis === undefined) return

	const area = shownRect(inner, xAxis, yAxis)

	plot.series.forEach((series, order) => {
		const style = styles.get(series.node)

		if (style === undefined) return

		const points = xyPoints(xAxis, yAxis, series, series.values.count, frame.blanks, area)
		const { shownXs, shownYs, xData } = points

		scatterLine(frame, series, style.stroke, points, area)
		drawMarkers(builder, style, shownXs, shownYs, inner, series.node)

		if (xData !== null) xyOverlays(frame, series, style, xData, shownXs, shownYs)

		pointLabels(frame, series, order, shownXs, shownYs, "r", true)
	})
}

// Bubbles: the largest of the plot is a quarter of its shorter side across at c:bubbleScale 100, the others scaled
// by area (or width); each a circle of its own, the larger drawn first so smaller ones stay visible.
export function drawBubbles(frame: PlotFrame): void {
	const { builder, plot, inner } = frame
	const xAxis = frame.categoryAxis
	const yAxis = frame.valueAxis

	if (xAxis === undefined || yAxis === undefined) return

	let largest = 0

	for (const series of plot.series) {
		const sizes = series.sizes?.numbers

		if (sizes === null || sizes === undefined) continue

		for (const size of sizes)
			if (Number.isFinite(size) && (size > 0 || plot.negativeBubbles)) largest = Math.max(largest, Math.abs(size))
	}

	if (!(largest > 0)) return

	const maxRadius = ((Math.min(inner.w, inner.h) / 4) * plot.bubbleScale) / 100 / 2
	const area = shownRect(inner, xAxis, yAxis)
	const points = plot.series.map(series =>
		xyPoints(xAxis, yAxis, series, Math.min(series.values.count, series.sizes?.numbers?.length ?? 0), "gap", area)
	)
	// Where the axes leave points out, a bubble reaching past the plot is cut at its edge.
	const cut = points.some(entry => entry.shownXs !== entry.xs)
	let clip = -1

	plot.series.forEach((series, order) => {
		const style = frame.styles.get(series.node)
		const sizes = series.sizes?.numbers
		const placedPoints = points[order]

		if (style === undefined || sizes === null || sizes === undefined || placedPoints === undefined) return

		const { shownXs: xs, shownYs: ys, xData } = placedPoints
		const count = xs.length
		const radii = new Float64Array(count)
		const drawn: number[] = []

		for (let k = 0; k < count; k++) {
			const size = sizes[k] ?? Number.NaN

			if (!Number.isFinite(xs[k] ?? Number.NaN) || !Number.isFinite(ys[k] ?? Number.NaN) || !Number.isFinite(size)) continue
			if (size === 0 || (size < 0 && !plot.negativeBubbles)) continue

			const share = Math.abs(size) / largest

			radii[k] = maxRadius * (plot.sizeByWidth ? share : Math.sqrt(share))
			drawn.push(k)
		}

		drawn.sort((a, b) => (radii[b] ?? 0) - (radii[a] ?? 0) || a - b)

		for (const k of drawn) {
			const x = xs[k] ?? 0
			const y = ys[k] ?? 0
			const r = radii[k] ?? 0
			// A negative bubble is drawn hollow, as Office does.
			const negative = (sizes[k] ?? 0) < 0
			const over = cut && (x - r < area.x || x + r > area.x + area.w || y - r < area.y || y + r > area.y + area.h)

			if (over && clip < 0) clip = rectClip(builder, area)

			const item = builder.list.itemCount

			builder.begin()
			builder.list.moveTo(x + r, y)
			builder.arc(x, y, r, 0, Math.PI * 2)
			builder.list.close()
			const stroke = pointStroke(style, k)

			builder.end(
				negative ? -1 : pointFill(builder, style, k),
				negative && stroke < 0 ? builder.plainStroke(style.color, 0.75 * PX_PER_PT, false) : stroke,
				inner,
				0,
				series.node
			)

			if (over) builder.list.setItemClip(item, clip)
		}

		if (xData !== null) xyOverlays(frame, series, style, xData, xs, ys)

		pointLabels(frame, series, order, xs, ys, "r", true)
	})
}

export interface SurfaceBand {
	readonly low: number
	readonly high: number
	readonly label: string
	readonly fill: number
	readonly stroke: number
}

// Grid cells of a surface drawn at most; past it the rest of the grid is left out (and reported).
export const MAX_SURFACE_CELLS = 1 << 16

// Corners of a triangle clipped to the values in [low, high], interpolated linearly along its edges
// (Sutherland-Hodgman against the two thresholds); fewer than 3 corners when it misses the band.
function clipToBand(xs: number[], ys: number[], vs: number[], low: number, high: number): { xs: number[]; ys: number[] } {
	let px = xs
	let py = ys
	let pv = vs

	for (const [limit, above] of [
		[low, true],
		[high, false]
	] as const) {
		const nx: number[] = []
		const ny: number[] = []
		const nv: number[] = []

		for (let k = 0; k < pv.length; k++) {
			const j = (k + 1) % pv.length
			const a = pv[k] ?? 0
			const b = pv[j] ?? 0
			const inA = above ? a >= limit : a <= limit
			const inB = above ? b >= limit : b <= limit

			if (inA) {
				nx.push(px[k] ?? 0)
				ny.push(py[k] ?? 0)
				nv.push(a)
			}

			if (inA !== inB) {
				const t = (limit - a) / (b - a)

				nx.push((px[k] ?? 0) + t * ((px[j] ?? 0) - (px[k] ?? 0)))
				ny.push((py[k] ?? 0) + t * ((py[j] ?? 0) - (py[k] ?? 0)))
				nv.push(limit)
			}
		}

		px = nx
		py = ny
		pv = nv

		if (pv.length < 3) break
	}

	return { xs: px, ys: py }
}

// A contour: the series' values over the categories (across) and the series (up), each cell split into two
// triangles whose parts in each value band fill with the band's paint; a wireframe draws the bands' lower edges.
export function drawSurface(frame: PlotFrame, rows: AxisState | undefined, bands: readonly SurfaceBand[]): void {
	const { builder, plot, inner } = frame
	const columns = frame.categoryAxis

	if (columns === undefined || bands.length === 0) return

	const series = plot.series.length === 1 ? [plot.series[0], plot.series[0]] : plot.series
	const rowCount = series.length
	let columnCount = 0

	for (const entry of series) columnCount = Math.max(columnCount, entry?.values.count ?? 0)

	if (rowCount < 2 || columnCount === 0) return

	const wide = columnCount === 1 ? 2 : columnCount
	const valueAt = (i: number, j: number): number => series[j]?.values.numbers?.[columnCount === 1 ? 0 : i] ?? Number.NaN
	const cells = Math.min(MAX_SURFACE_CELLS, (wide - 1) * (rowCount - 1))
	// Everything but the band test is the same for every band: grid positions and each triangle's value range
	// (NaN for a triangle with a missing point, which Office leaves empty) are computed once.
	const columnX = new Float64Array(wide)
	const rowY = new Float64Array(rowCount)
	const triangleMin = new Float64Array(cells * 2)
	const triangleMax = new Float64Array(cells * 2)

	for (let i = 0; i < wide; i++) columnX[i] = columnCount === 1 ? (i === 0 ? inner.x : inner.x + inner.w) : categoryPosition(columns, i)
	for (let j = 0; j < rowCount; j++) {
		rowY[j] =
			rows !== undefined && plot.series.length > 1 ? categoryPosition(rows, j) : inner.y + inner.h - (j * inner.h) / (rowCount - 1)
	}

	for (let cell = 0; cell < cells; cell++) {
		const i = cell % (wide - 1)
		const j = Math.floor(cell / (wide - 1))
		const v00 = valueAt(i, j)
		const v10 = valueAt(i + 1, j)
		const v01 = valueAt(i, j + 1)
		const v11 = valueAt(i + 1, j + 1)
		const first = Number.isFinite(v00) && Number.isFinite(v10) && Number.isFinite(v11)
		const second = Number.isFinite(v00) && Number.isFinite(v11) && Number.isFinite(v01)

		triangleMin[cell * 2] = first ? Math.min(v00, v10, v11) : Number.NaN
		triangleMax[cell * 2] = first ? Math.max(v00, v10, v11) : Number.NaN
		triangleMin[cell * 2 + 1] = second ? Math.min(v00, v11, v01) : Number.NaN
		triangleMax[cell * 2 + 1] = second ? Math.max(v00, v11, v01) : Number.NaN
	}

	for (let band = 0; band < bands.length; band++) {
		const { low, high, fill, stroke } = bands[band] as SurfaceBand
		// Values beyond the axis fall in the end bands.
		const bottom = band === 0 ? -Infinity : low
		const top = band === bands.length - 1 ? Infinity : high

		builder.begin()

		for (let cell = 0; cell < cells; cell++) {
			for (let half = 0; half < 2; half++) {
				const min = triangleMin[cell * 2 + half] ?? Number.NaN
				const max = triangleMax[cell * 2 + half] ?? Number.NaN

				if (Number.isNaN(min)) continue
				if (fill >= 0 ? max < bottom || min > top : !(band > 0 && min < low && max > low)) continue

				const i = cell % (wide - 1)
				const j = Math.floor(cell / (wide - 1))
				const x0 = columnX[i] ?? 0
				const x1 = columnX[i + 1] ?? 0
				const y0 = rowY[j] ?? 0
				const y1 = rowY[j + 1] ?? 0
				const v00 = valueAt(i, j)
				const v11 = valueAt(i + 1, j + 1)
				const t =
					half === 0
						? [x0, y0, v00, x1, y0, valueAt(i + 1, j), x1, y1, v11]
						: [x0, y0, v00, x1, y1, v11, x0, y1, valueAt(i, j + 1)]
				const vs = [t[2] ?? 0, t[5] ?? 0, t[8] ?? 0]

				if (fill >= 0) {
					const part = clipToBand([t[0] ?? 0, t[3] ?? 0, t[6] ?? 0], [t[1] ?? 0, t[4] ?? 0, t[7] ?? 0], vs, bottom, top)

					if (part.xs.length < 3) continue

					builder.list.moveTo(part.xs[0] ?? 0, part.ys[0] ?? 0)

					for (let k = 1; k < part.xs.length; k++) builder.list.lineTo(part.xs[k] ?? 0, part.ys[k] ?? 0)

					builder.list.close()
				} else {
					// The band's lower edge through the triangle: where two of its edges cross the value.
					const points: number[] = []

					for (let k = 0; k < 3; k++) {
						const a = vs[k] ?? 0
						const b = vs[(k + 1) % 3] ?? 0

						if (a < low === b < low) continue

						const s = (low - a) / (b - a)

						points.push((t[k * 3] ?? 0) + s * ((t[((k + 1) % 3) * 3] ?? 0) - (t[k * 3] ?? 0)))
						points.push((t[k * 3 + 1] ?? 0) + s * ((t[((k + 1) % 3) * 3 + 1] ?? 0) - (t[k * 3 + 1] ?? 0)))
					}

					if (points.length >= 4) builder.segment(points[0] ?? 0, points[1] ?? 0, points[2] ?? 0, points[3] ?? 0)
				}
			}
		}

		builder.end(fill, fill >= 0 ? -1 : stroke, inner, 0, plot.node)
	}
}

// Whether a surface plot has more grid cells than are drawn.
export function surfaceTruncated(plot: Plot): boolean {
	let columns = 0

	for (const series of plot.series) columns = Math.max(columns, series.values.count)

	return plot.kind === "surface" && (Math.max(2, columns) - 1) * (Math.max(2, plot.series.length) - 1) > MAX_SURFACE_CELLS
}

export function drawPie(frame: PlotFrame): void {
	const { builder, plot, inner, styles } = frame
	const rings = plot.kind === "doughnut" ? plot.series : plot.series.slice(0, 1)

	if (rings.length === 0) return

	let maxExplosion = 0

	for (const series of rings) {
		const style = styles.get(series.node)

		if (style === undefined) continue

		maxExplosion = Math.max(maxExplosion, style.explosion)

		for (const point of style.points.values())
			if (Number.isFinite(point.explosion)) maxExplosion = Math.max(maxExplosion, point.explosion)
	}

	// A 3D pie is a tilted disc: squashed vertically, its rim's front showing below its top.
	const tilt = plot.kind === "pie" && plot.view3D !== undefined ? pieTilt(plot.view3D) : undefined
	const squash = tilt?.squash ?? 1
	const rimShare = tilt?.thickness ?? 0
	const cx = inner.x + inner.w / 2
	const full = Math.max(1, Math.min(inner.w / 2, inner.h / (2 * squash + rimShare)) / (1 + Math.min(400, maxExplosion) / 100))
	// A 3D pie's c:view3D rotY turns it in place of c:firstSliceAng.
	const startAngle = ((plot.firstSliceAngle + (tilt?.turn ?? 0) - 90) * Math.PI) / 180
	const outer = plot.kind === "pie" ? pieRadius(frame, full, startAngle, squash, rimShare) : full
	const rim = outer * rimShare
	const cy = inner.y + (inner.h - rim) / 2
	const hole = plot.kind === "doughnut" ? (outer * plot.holeSize) / 100 : 0
	const thickness = (outer - hole) / rings.length
	const slices: TiltedSlice[] = []

	rings.forEach((series, ring) => {
		const style = styles.get(series.node)

		if (style === undefined) return

		const count = series.values.count
		const values = series.values.numbers
		let total = 0

		for (let k = 0; k < count; k++) {
			const v = Math.abs(values?.[k] ?? Number.NaN)

			if (Number.isFinite(v)) total += v
		}

		if (total <= 0) return

		const r1 = hole + thickness * (ring + 1)
		const r0 = plot.kind === "doughnut" ? hole + thickness * ring : 0
		const labels = seriesLabels(builder, plot.dataLabels, series.node)
		let angle = startAngle

		for (let k = 0; k < count; k++) {
			const v = Math.abs(values?.[k] ?? Number.NaN)

			if (!Number.isFinite(v) || v === 0) continue

			const sweep = (v / total) * Math.PI * 2
			const a0 = angle
			const a1 = angle + sweep
			const middle = (a0 + a1) / 2
			const point = style.points.get(k)
			const explosion = point !== undefined && Number.isFinite(point.explosion) ? point.explosion : style.explosion
			const shift = plot.kind === "doughnut" ? 0 : (outer * explosion) / 100
			const x = cx + shift * Math.cos(middle)
			const y = cy + shift * Math.sin(middle) * squash

			angle = a1

			if (tilt !== undefined) {
				// Drawn once every slice's place is known, back to front.
				slices.push({ x, y, a0, a1, fill: pointFill(builder, style, k), stroke: pointStroke(style, k), source: series.node })
			} else {
				builder.begin()

				if (sweep >= Math.PI * 2 - 1e-9) {
					builder.list.moveTo(x + r1, y)
					builder.arc(x, y, r1, 0, Math.PI * 2)
					builder.list.close()

					if (r0 > 0) {
						builder.list.moveTo(x + r0, y)
						builder.arc(x, y, r0, 0, -Math.PI * 2)
						builder.list.close()
					}
				} else if (r0 > 0) {
					builder.list.moveTo(x + r1 * Math.cos(a0), y + r1 * Math.sin(a0))
					builder.arc(x, y, r1, a0, a1)
					builder.list.lineTo(x + r0 * Math.cos(a1), y + r0 * Math.sin(a1))
					builder.arc(x, y, r0, a1, a0)
					builder.list.close()
				} else {
					builder.list.moveTo(x, y)
					builder.list.lineTo(x + r1 * Math.cos(a0), y + r1 * Math.sin(a0))
					builder.arc(x, y, r1, a0, a1)
					builder.list.close()
				}

				builder.end(pointFill(builder, style, k), pointStroke(style, k), inner, ItemFlag.EVEN_ODD, series.node)
			}

			const config = labels === undefined ? undefined : pointConfig(labels, k, frame.labels)

			if (config === undefined) continue

			const text = pointText(builder, config, {
				series,
				index: k,
				name: seriesName(series, ring, builder.chartText),
				category: frame.categories[k] ?? "",
				value: values?.[k] ?? 0,
				share: v / total
			})

			if (text === "") continue

			frame.labels.push(placeSliceLabel({ text, config, middle, sweep, source: series.node }, { x, y, r0, r1, squash, rim }, inner))
		}
	})

	if (tilt !== undefined) drawTiltedSlices(builder, slices, outer, squash, rim, maxExplosion > 0, inner)
}

interface TiltedSlice {
	readonly x: number
	readonly y: number
	readonly a0: number
	readonly a1: number
	readonly fill: number
	readonly stroke: number
	readonly source: number
}

// The slices of a tilted pie (radius r, squashed vertically by `squash`, `rim` thick): first the cut faces of each
// slice (which only an exploded pie shows) and the front of its rim (where its edge faces the viewer), from the back
// slices to the front ones, each in the slice's fill under a darkening, then the tops over them. Sorts `slices`.
function drawTiltedSlices(
	builder: ChartBuilder,
	slices: TiltedSlice[],
	r: number,
	squash: number,
	rim: number,
	exploded: boolean,
	box: Rect
): void {
	const list = builder.list
	const ry = r * squash
	const full = Math.PI * 2
	const edgeShade = builder.solid(rgba("000000", EDGE_SHADE))
	const sideShade = builder.solid(rgba("000000", SIDE_SHADE))
	const depthOrder = slices.sort((a, b) => Math.sin((a.a0 + a.a1) / 2) - Math.sin((b.a0 + b.a1) / 2))
	// The faces `append` adds, in the slice's fill and again under `shade` (an empty path draws nothing).
	const twice = (slice: TiltedSlice, shade: number, append: () => void): void => {
		for (const paint of [slice.fill, shade]) {
			// Without a fill there is nothing to darken.
			if (paint !== slice.fill && slice.fill < 0) continue

			builder.begin()
			append()
			builder.end(paint, paint === slice.fill ? slice.stroke : -1, box, 0, slice.source)
		}
	}

	if (rim > 0) {
		for (const slice of depthOrder) {
			const { x, y, a0, a1 } = slice

			if (exploded && a1 - a0 < full - 1e-9) {
				twice(slice, edgeShade, () => {
					for (const a of [a0, a1]) {
						const ex = x + r * Math.cos(a)
						const ey = y + ry * Math.sin(a)

						list.moveTo(x, y)
						list.lineTo(ex, ey)
						list.lineTo(ex, ey + rim)
						list.lineTo(x, y + rim)
						list.close()
					}
				})
			}

			// The rim faces the viewer where the edge runs along the front half, angles (0, π) after whole turns.
			twice(slice, sideShade, () => {
				for (let turn = Math.floor(a0 / full) * full; turn < a1; turn += full) {
					const b0 = Math.max(a0, turn)
					const b1 = Math.min(a1, turn + Math.PI)

					if (b1 - b0 <= 1e-9) continue

					list.moveTo(x + r * Math.cos(b0), y + ry * Math.sin(b0))
					builder.arc(x, y, r, b0, b1, ry)
					list.lineTo(x + r * Math.cos(b1), y + ry * Math.sin(b1) + rim)
					builder.arc(x, y + rim, r, b1, b0, ry)
					list.close()
				}
			})
		}
	}

	for (const slice of depthOrder) {
		const { x, y, a0, a1 } = slice

		builder.begin()

		if (a1 - a0 >= full - 1e-9) {
			list.moveTo(x + r, y)
			builder.arc(x, y, r, 0, full, ry)
		} else {
			list.moveTo(x, y)
			list.lineTo(x + r * Math.cos(a0), y + ry * Math.sin(a0))
			builder.arc(x, y, r, a0, a1, ry)
		}

		list.close()
		builder.end(slice.fill, slice.stroke, box, 0, slice.source)
	}
}

// Radar: categories on spokes clockwise from the top, values outward from the centre. The axes are drawn
// here (a web of gridlines, spokes and labels), not by the cartesian axis code.
export function drawRadar(frame: PlotFrame): void {
	const { builder, plot, inner, styles } = frame
	const category = frame.categoryAxis
	const value = frame.valueAxis
	const scale = value?.scale

	if (category === undefined || value === undefined || scale === undefined) return

	const count = Math.max(1, category.count)
	const text = category.text
	const labelSpace = category.axis.deleted || category.axis.labelPosition === "none" ? 4 : estimateHeight(text.size) * 1.5
	const cx = inner.x + inner.w / 2
	const cy = inner.y + inner.h / 2
	const radius = Math.max(1, Math.min(inner.w, inner.h) / 2 - labelSpace)
	const angles = new Float64Array(count)
	const box: Rect = { x: cx - radius, y: cy - radius, w: radius * 2, h: radius * 2 }

	for (let k = 0; k < count; k++) angles[k] = -Math.PI / 2 + (k * Math.PI * 2) / count

	const reach = (v: number): number => radius * clamp(scaleFraction(scale, v), 0, 1)
	const ticks = scaleTicks(scale)
	const gridStroke =
		value.axis.majorGridlines < 0
			? -1
			: builder.line(builder.reader.child(value.axis.majorGridlines, D.C, "spPr"), {
					color: mutedText(builder.theme, 0.15),
					width: 1,
					round: false
				})
	const minorStroke =
		value.axis.minorGridlines < 0
			? -1
			: builder.line(builder.reader.child(value.axis.minorGridlines, D.C, "spPr"), {
					color: mutedText(builder.theme, 0.07),
					width: 1,
					round: false
				})

	// One closed polygon through every spoke per radius.
	const web = (radii: readonly number[], stroke: number): void => {
		builder.begin()

		for (const r of radii) {
			for (let k = 0; k <= count; k++) {
				const angle = angles[k % count] ?? 0
				const x = cx + r * Math.cos(angle)
				const y = cy + r * Math.sin(angle)

				if (k === 0) builder.list.moveTo(x, y)
				else builder.list.lineTo(x, y)
			}
		}

		builder.end(-1, stroke, box, 0, value.axis.node)
	}

	if (minorStroke >= 0) {
		// Minor values skip the major ones; rings closer than 2px apart are noise.
		const radii = scaleMinorTicks(scale, value.axis.minor)
			.map(reach)
			.filter(r => r > 0)

		if (radii.length > 0 && radius / (radii.length + 1) >= 2) web(radii, minorStroke)
	}

	if (gridStroke >= 0) {
		const radii = ticks.map(reach).filter(r => r > 0)

		if (radii.length > 0) web(radii, gridStroke)
	}

	const spokeStroke = category.axis.deleted
		? -1
		: builder.line(category.axis.spPr, { color: mutedText(builder.theme, 0.15), width: 1, round: false })

	if (spokeStroke >= 0) {
		builder.begin()

		for (let k = 0; k < count; k++)
			builder.segment(cx, cy, cx + radius * Math.cos(angles[k] ?? 0), cy + radius * Math.sin(angles[k] ?? 0))

		builder.end(-1, spokeStroke, box, 0, category.axis.node)
	}

	const blanks = frame.blanks

	plot.series.forEach((series, position) => {
		const style = styles.get(series.node)

		if (style === undefined) return

		const xs = new Float64Array(count).fill(Number.NaN)
		const ys = new Float64Array(count).fill(Number.NaN)
		const points = radarPoints(series, count, blanks)

		for (let k = 0; k < points; k++) {
			const v = seriesValue(series, k, blanks)

			if (!Number.isFinite(v)) continue

			xs[k] = cx + reach(v) * Math.cos(angles[k] ?? 0)
			ys[k] = cy + reach(v) * Math.sin(angles[k] ?? 0)
		}

		// Spanned blanks close the ring over missing spokes; else it is open at each gap, walked from the first one so
		// the run through the first spoke stays whole.
		const gap = blanks === "span" ? -1 : xs.findIndex(x => Number.isNaN(x))
		const order = gap < 0 ? null : Uint32Array.from({ length: count }, (_, j) => (gap + 1 + j) % count)

		builder.begin()
		polyline(builder, xs, ys, false, gap < 0, gap < 0, order)
		builder.end(plot.filled ? style.fill : -1, style.stroke, box, ItemFlag.EVEN_ODD, series.node)
		drawMarkers(builder, style, xs, ys, box, series.node)
		pointLabels(frame, series, position, xs, ys, "t")
	})

	if (!value.axis.deleted && value.axis.labelPosition !== "none") {
		const valueText = value.text
		const labels = tickLabels(value, builder.date1904)
		let widest = 0

		ticks.forEach((tick, index) => {
			const label = labels[index] ?? ""
			const width = estimateWidth(label, valueText.size) + 4
			const height = estimateHeight(valueText.size)
			const y = cy - reach(tick)

			widest = Math.max(widest, width)
			builder.label(
				[plainParagraph(label, valueText, "r")],
				{ x: cx - 4 - width, y: y - height / 2, w: width, h: height },
				labelBody("ctr"),
				value.axis.node
			)
		})

		drawRadarUnitLabel(builder, value, cx, cy, radius, widest)
	}

	if (!category.axis.deleted && category.axis.labelPosition !== "none") {
		for (let k = 0; k < count; k++) {
			const label = category.categories[k] ?? ""

			if (label === "") continue

			const angle = angles[k] ?? 0
			const x = cx + (radius + 4) * Math.cos(angle)
			const y = cy + (radius + 4) * Math.sin(angle)
			const width = estimateWidth(label, text.size) + 4
			const height = estimateHeight(text.size)
			const cos = Math.cos(angle)
			const sin = Math.sin(angle)
			const left = Math.abs(cos) < 0.2 ? x - width / 2 : cos > 0 ? x : x - width
			const top = Math.abs(sin) < 0.2 ? y - height / 2 : sin > 0 ? y : y - height

			builder.label(
				[plainParagraph(label, text, Math.abs(cos) < 0.2 ? "ctr" : cos > 0 ? "l" : "r")],
				{ x: left, y: top, w: width, h: height },
				labelBody("ctr"),
				category.axis.node
			)
		}
	}
}

// The categories of a plot (the first series' with any) when they are numbers: the dates a date axis places.
export function dateCategories(plot: Plot | undefined): (CachedValues & { readonly numbers: Float64Array }) | undefined {
	for (const series of plot?.series ?? []) {
		if (series.categories.count === 0) continue

		const numbers = series.categories.numbers

		return numbers === null ? undefined : { ...series.categories, numbers }
	}

	return undefined
}

// The category names of a plot: the first series' categories, formatted with `format` when numeric.
export function plotCategories(plot: Plot, date1904: boolean, format: string | undefined): string[] {
	for (const series of plot.series) {
		if (series.categories.count > 0) return cacheLabels(series.categories, date1904, format)
	}

	return []
}
