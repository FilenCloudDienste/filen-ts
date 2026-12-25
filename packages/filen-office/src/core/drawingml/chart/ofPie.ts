import { D, type DrawingReader } from "../reader"
import { PX_PER_PT } from "./builder"
import { placeLabel, pointConfig, pointText, seriesLabels, type LabelConfig, type LabelText } from "./labels"
import { mutedText } from "./palette"
import { fitRadius, placeSliceLabel, type SliceLabel, type SlicePlace } from "./pieLabels"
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

// A slice of the pie, or of the second one.
interface PieSlice extends Slice {
	readonly start: number
	readonly sweep: number
	readonly second: boolean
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
	const full = Math.max(1, Math.min(inner.h / (2 * Math.max(grow, hasSecond ? size : 0)), inner.w / units))
	const labels = seriesLabels(builder, plot.dataLabels, series.node)
	const name = seriesName(series, 0, builder.chartText)
	// The joined slice faces the second plot, centred on the right; the pie's other slices follow it clockwise.
	const otherSweep = hasSecond ? (other / total) * Math.PI * 2 : 0
	const slices: PieSlice[] = []
	let angle = otherSweep / 2

	for (const slice of primary) {
		const sweep = (slice.value / total) * Math.PI * 2

		slices.push({ ...slice, start: angle, sweep, second: false })
		angle += sweep
	}

	const joined: PieSlice = { index: count, value: other, start: -otherSweep / 2, sweep: otherSweep, second: false }

	if (hasSecond) slices.push(joined)

	if (hasSecond && !bar) {
		angle = Math.PI - ((split[0]?.value ?? 0) / other) * Math.PI

		for (const slice of split) {
			const sweep = (slice.value / other) * Math.PI * 2

			slices.push({ ...slice, start: angle, sweep, second: true })
			angle += sweep
		}
	}

	// The label of a slice, `pending` labels being there already.
	const labelOf = (slice: Slice, pending: number): { config: LabelConfig; text: LabelText } | undefined => {
		const config = labels === undefined ? undefined : pointConfig(labels, slice.index, { length: pending })

		if (config === undefined) return undefined

		const text = pointText(builder, config, {
			series,
			index: slice.index,
			name,
			category: slice.index === count ? (builder.chartText.other ?? "Other") : (frame.categories[slice.index] ?? ""),
			value: slice.value,
			share: slice.value / total
		})

		return text === "" ? undefined : { config, text }
	}
	const labelled: (SliceLabel & { readonly slice: PieSlice })[] = []

	for (const slice of slices) {
		const label = labelOf(slice, frame.labels.length + labelled.length)

		if (label !== undefined)
			labelled.push({ ...label, middle: slice.start + slice.sweep / 2, sweep: slice.sweep, source: series.node, slice })
	}

	// The layout of a pie of radius `r`: the left edge of its second plot, and where its slices stand.
	const centreOf = (r: number): number => inner.x + (inner.w - r * units) / 2 + r * grow
	const secondLeftOf = (r: number): number => centreOf(r) + r * grow + r * gap * 0.5
	const cy = inner.y + inner.h / 2
	const placeOf = (slice: PieSlice, r: number): SlicePlace => {
		if (slice.second) return { x: secondLeftOf(r) + r * size, y: cy, r0: 0, r1: r * size, squash: 1, rim: 0 }

		const point = style.points.get(slice.index)
		const shift = (r * Math.max(0, point !== undefined && Number.isFinite(point.explosion) ? point.explosion : style.explosion)) / 100
		const middle = slice.start + slice.sweep / 2

		return { x: centreOf(r) + shift * Math.cos(middle), y: cy + shift * Math.sin(middle), r0: 0, r1: r, squash: 1, rim: 0 }
	}
	const radius = fitRadius(frame, full, labelled, (label, r) => placeOf(label.slice, r), hasSecond)

	for (const slice of slices) drawSlice(frame, style, slice, placeOf(slice, radius), series.node)
	for (const label of labelled) frame.labels.push(placeSliceLabel(label, placeOf(label.slice, radius), inner))

	if (!hasSecond) return

	const ox = placeOf(joined, radius).x
	const secondRadius = radius * size
	const secondLeft = secondLeftOf(radius)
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

			const label = labelOf(slice, frame.labels.length)

			if (label !== undefined)
				frame.labels.push(placeLabel(label.text, label.config, secondLeft + width / 2, y + h / 2, "ctr", series.node, inner))

			y += h
		}

		topX = secondLeft
		topY = top
		bottomX = secondLeft
		bottomY = top + height
	} else {
		topX = secondLeft + secondRadius
		topY = cy - secondRadius
		bottomX = topX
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

function drawSlice(frame: PlotFrame, style: SeriesStyle, slice: PieSlice, place: SlicePlace, source: number): void {
	const { builder } = frame
	const { x, y, r1: r } = place
	const a0 = slice.start
	const a1 = slice.start + slice.sweep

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
	builder.end(pointFill(builder, style, slice.index), pointStroke(style, slice.index), frame.inner, 0, source)
}
