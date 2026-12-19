import { D, type DrawingReader } from "../reader"
import { PX_PER_PT, type ChartBuilder } from "./builder"
import type { SeriesData } from "./data"
import { labelText, placeLabel, pointConfig, seriesLabels, type SeriesLabels } from "./labels"
import { mutedText } from "./palette"
import type { PlotFrame } from "./plots"
import { pointFill, pointStroke, seriesName, type SeriesStyle } from "./series"

// Bar-of-pie and pie-of-pie (c:ofPieChart): the points c:splitType picks leave the pie for a second pie
// (c:ofPieType "pie") or a stacked bar ("bar") on its right, c:secondPieSize percent of the pie's size and
// c:gapWidth apart, and are shown in the pie as one slice (point index = the point count) facing it, joined to
// it by c:serLines.

function numberChild(reader: DrawingReader, node: number, local: string): number {
	const child = reader.child(node, D.C, local)

	return child < 0 ? Number.NaN : reader.number(child, "val", Number.NaN)
}

function clamp(value: number, low: number, high: number, fallback: number): number {
	return Number.isFinite(value) ? Math.max(low, Math.min(high, value)) : fallback
}

// Which points go to the second plot, by c:splitType: the last c:splitPos points ("pos"; "auto", the last third
// of them, unless c:splitPos says), those below c:splitPos ("val"), those below c:splitPos percent of the total
// ("percent"), or those c:custSplit lists ("cust"). `values` are the points' magnitudes (NaN for none).
export function secondPlotPoints(reader: DrawingReader, node: number, values: ArrayLike<number>, count: number): Uint8Array {
	const out = new Uint8Array(count)
	const type = reader.attr(reader.child(node, D.C, "splitType"), "val") ?? "auto"
	const position = numberChild(reader, node, "splitPos")

	if (type === "cust") {
		for (const point of reader.children(reader.child(node, D.C, "custSplit"), D.C, "secondPiePt")) {
			const index = reader.number(point, "val", -1)

			if (index >= 0 && index < count) out[index] = 1
		}

		return out
	}

	if (type === "val" || type === "percent") {
		let total = 0

		for (let k = 0; k < count; k++) total += Number.isFinite(values[k] ?? Number.NaN) ? (values[k] ?? 0) : 0

		for (let k = 0; k < count; k++) {
			const value = values[k] ?? Number.NaN

			if (!Number.isFinite(value) || !Number.isFinite(position)) continue

			const measure = type === "percent" ? (total > 0 ? (value / total) * 100 : 0) : value

			if (measure < position) out[k] = 1
		}

		return out
	}

	const last = Number.isFinite(position) ? Math.round(position) : Math.round(count / 3)

	for (let k = Math.max(0, count - Math.max(0, last)); k < count; k++) out[k] = 1

	return out
}

interface Slice {
	readonly index: number
	readonly value: number
}

export function drawOfPie(frame: PlotFrame): void {
	const { builder, plot, inner, styles } = frame
	const reader = builder.reader
	const series = plot.series[0]
	const style = series === undefined ? undefined : styles.get(series.node)

	if (series === undefined || style === undefined) return

	const count = series.values.count
	const magnitudes = new Float64Array(count)

	for (let k = 0; k < count; k++) magnitudes[k] = Math.abs(series.values.numbers?.[k] ?? Number.NaN)

	const second = secondPlotPoints(reader, plot.node, magnitudes, count)
	const primary: Slice[] = []
	const split: Slice[] = []
	let total = 0
	let other = 0

	for (let k = 0; k < count; k++) {
		const value = magnitudes[k] ?? Number.NaN

		if (!Number.isFinite(value) || value === 0) continue

		total += value

		if (second[k] === 1) {
			split.push({ index: k, value })
			other += value
		} else primary.push({ index: k, value })
	}

	if (total <= 0) return

	const bar = reader.attr(reader.child(plot.node, D.C, "ofPieType"), "val") === "bar"
	const size = clamp(numberChild(reader, plot.node, "secondPieSize"), 5, 200, 75) / 100
	const gap = clamp(numberChild(reader, plot.node, "gapWidth"), 0, 500, 150) / 100
	let explosion = style.explosion

	for (const point of style.points.values()) if (Number.isFinite(point.explosion)) explosion = Math.max(explosion, point.explosion)

	const grow = 1 + Math.min(400, Math.max(0, explosion)) / 100
	const hasSecond = split.length > 0
	// Widths in units of the pie's radius: the pie, the gap, and the second pie or bar.
	const secondWidth = hasSecond ? (bar ? (size * 2) / 3 : size * 2) : 0
	const units = 2 * grow + (hasSecond ? gap * 0.5 + secondWidth : 0)
	// The second plot is 2·size radii tall, which passes the pie's height above 100%.
	const radius = Math.max(1, Math.min(inner.h / (2 * Math.max(grow, hasSecond ? size : 0)), inner.w / units))
	const left = inner.x + (inner.w - radius * units) / 2
	const cx = left + radius * grow
	const cy = inner.y + inner.h / 2
	const labels = seriesLabels(builder, plot.dataLabels, series.node)
	const name = seriesName(series, 0, builder.chartText)
	const otherName = builder.chartText.other ?? "Other"
	// The joined slice faces the second plot, centred on the right; the pie's other slices follow it clockwise.
	const otherSweep = hasSecond ? (other / total) * Math.PI * 2 : 0
	let angle = otherSweep / 2
	const shiftOf = (index: number): number => {
		const point = style.points.get(index)

		return (radius * Math.max(0, point !== undefined && Number.isFinite(point.explosion) ? point.explosion : style.explosion)) / 100
	}

	for (const slice of primary) {
		const sweep = (slice.value / total) * Math.PI * 2

		drawSlice(builder, style, slice.index, cx, cy, radius, angle, angle + sweep, shiftOf(slice.index), series.node, frame)
		sliceLabel(frame, labels, style, series, name, frame.categories[slice.index] ?? "", slice, total, cx, cy, radius, angle, sweep)
		angle += sweep
	}

	if (!hasSecond) return

	const otherShift = shiftOf(count)
	const ox = cx + otherShift
	const otherSlice: Slice = { index: count, value: other }

	drawSlice(builder, style, count, cx, cy, radius, -otherSweep / 2, otherSweep / 2, otherShift, series.node, frame)
	sliceLabel(frame, labels, style, series, name, otherName, otherSlice, total, cx, cy, radius, -otherSweep / 2, otherSweep)

	const secondRadius = radius * size
	const secondLeft = cx + radius * grow + radius * gap * 0.5
	// Where the connector lines end on the second plot: its top and bottom.
	let topX: number
	let topY: number
	let bottomX: number
	let bottomY: number

	if (bar) {
		const width = (secondRadius * 2) / 3
		const height = secondRadius * 2
		const top = cy - secondRadius
		let y = top

		for (const slice of split) {
			const h = (slice.value / other) * height

			builder.begin()
			builder.rect(secondLeft, y, width, h)
			builder.end(pointFill(builder, style, slice.index), pointStroke(style, slice.index), inner, 0, series.node)
			barLabel(frame, labels, series, name, frame.categories[slice.index] ?? "", slice, total, secondLeft + width / 2, y + h / 2)
			y += h
		}

		topX = secondLeft
		topY = top
		bottomX = secondLeft
		bottomY = top + height
	} else {
		const scx = secondLeft + secondRadius
		let start = Math.PI - ((split[0]?.value ?? 0) / other) * Math.PI

		for (const slice of split) {
			const sweep = (slice.value / other) * Math.PI * 2

			drawSlice(builder, style, slice.index, scx, cy, secondRadius, start, start + sweep, 0, series.node, frame)
			sliceLabel(
				frame,
				labels,
				style,
				series,
				name,
				frame.categories[slice.index] ?? "",
				slice,
				total,
				scx,
				cy,
				secondRadius,
				start,
				sweep,
				true
			)
			start += sweep
		}

		topX = scx
		topY = cy - secondRadius
		bottomX = scx
		bottomY = cy + secondRadius
	}

	const lines = reader.child(plot.node, D.C, "serLines")

	if (lines < 0) return

	const stroke = builder.line(reader.child(lines, D.C, "spPr"), {
		color: mutedText(builder.theme, 0.65),
		width: 0.75 * PX_PER_PT,
		round: false
	})

	if (stroke < 0) return

	builder.begin()
	builder.segment(ox + radius * Math.cos(-otherSweep / 2), cy + radius * Math.sin(-otherSweep / 2), topX, topY)
	builder.segment(ox + radius * Math.cos(otherSweep / 2), cy + radius * Math.sin(otherSweep / 2), bottomX, bottomY)
	builder.end(-1, stroke, inner, 0, lines)
}

function drawSlice(
	builder: ChartBuilder,
	style: SeriesStyle,
	index: number,
	cx: number,
	cy: number,
	r: number,
	a0: number,
	a1: number,
	shift: number,
	source: number,
	frame: PlotFrame
): void {
	const middle = (a0 + a1) / 2
	const x = cx + shift * Math.cos(middle)
	const y = cy + shift * Math.sin(middle)

	builder.begin()

	if (a1 - a0 >= Math.PI * 2 - 1e-9) {
		builder.list.moveTo(x + r, y)
		builder.arc(x, y, r, 0, Math.PI * 2)
	} else {
		builder.list.moveTo(x, y)
		builder.list.lineTo(x + r * Math.cos(a0), y + r * Math.sin(a0))
		builder.arc(x, y, r, a0, a1)
	}

	builder.list.close()
	builder.end(pointFill(builder, style, index), pointStroke(style, index), frame.inner, 0, source)
}

// A pie slice's data label: inside the slice, or outside it where asked or (best fit) where the slice is narrow.
function sliceLabel(
	frame: PlotFrame,
	labels: SeriesLabels | undefined,
	style: SeriesStyle,
	series: SeriesData,
	name: string,
	category: string,
	slice: Slice,
	total: number,
	cx: number,
	cy: number,
	r: number,
	a0: number,
	sweep: number,
	secondary: boolean = false
): void {
	const config = labels === undefined ? undefined : pointConfig(labels, slice.index, frame.labels)

	if (config === undefined) return

	const text = labelText(config, name, category, slice.value, series.values.formatCode, slice.value / total, frame.builder.date1904)

	if (text === "") return

	const middle = a0 + sweep / 2
	const point = style.points.get(slice.index)
	const shift = secondary
		? 0
		: (r * Math.max(0, point !== undefined && Number.isFinite(point.explosion) ? point.explosion : style.explosion)) / 100
	const where = config.position || "bestFit"
	const outside = where === "outEnd" || (where === "bestFit" && sweep < 0.35)
	const radius = shift + (outside ? r + 6 : where === "inEnd" ? r * 0.8 : where === "ctr" ? r / 2 : r * 0.65)
	const x = cx + radius * Math.cos(middle)
	const y = cy + radius * Math.sin(middle)
	const side = !outside ? "ctr" : Math.abs(Math.cos(middle)) < 0.3 ? (Math.sin(middle) < 0 ? "t" : "b") : Math.cos(middle) > 0 ? "r" : "l"

	frame.labels.push(placeLabel(text, config, x, y, side, series.node))
}

function barLabel(
	frame: PlotFrame,
	labels: SeriesLabels | undefined,
	series: SeriesData,
	name: string,
	category: string,
	slice: Slice,
	total: number,
	x: number,
	y: number
): void {
	const config = labels === undefined ? undefined : pointConfig(labels, slice.index, frame.labels)

	if (config === undefined) return

	const text = labelText(config, name, category, slice.value, series.values.formatCode, slice.value / total, frame.builder.date1904)

	if (text !== "") frame.labels.push(placeLabel(text, config, x, y, "ctr", series.node))
}
