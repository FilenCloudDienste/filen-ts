import type { Rect } from "./builder"
import { roomFor, textWidth } from "./faceWidth"
import { placeLabel, pointConfig, pointText, seriesLabels, type LabelConfig, type LabelText, type PendingLabel } from "./labels"
import type { PlotFrame } from "./plots"
import { seriesName } from "./series"

// Data labels of pie slices: on the slice, or outside it where asked or (best fit) where the slice is narrow. A pie
// whose size the file leaves open is drawn smaller to keep the outside ones inside the plot.

export interface SliceLabel {
	readonly text: LabelText
	readonly config: LabelConfig
	// The angle of the slice's middle, and the slice's sweep (radians).
	readonly middle: number
	readonly sweep: number
	readonly source: number
}

// Where a slice stands: its own centre (the pie's, moved by the explosion) and radii, and for a 3D pie the vertical
// squash and the height of its rim.
export interface SlicePlace {
	readonly x: number
	readonly y: number
	readonly r0: number
	readonly r1: number
	readonly squash: number
	readonly rim: number
}

function isOutside(config: LabelConfig, sweep: number): boolean {
	const where = config.position || "bestFit"

	return where === "outEnd" || (where === "bestFit" && sweep < 0.35)
}

export function placeSliceLabel(label: SliceLabel, place: SlicePlace, inner: Rect): PendingLabel {
	const { config, middle } = label
	const { r0, r1 } = place
	const outside = isOutside(config, label.sweep)
	const where = config.position
	const radius = outside ? r1 + 6 : where === "inEnd" ? r1 * 0.8 : where === "ctr" ? (r0 + r1) / 2 : r0 + (r1 - r0) * 0.65
	const cos = Math.cos(middle)
	const sin = Math.sin(middle)
	const side = !outside ? "ctr" : Math.abs(cos) < 0.3 ? (sin < 0 ? "t" : "b") : cos > 0 ? "r" : "l"
	const placed = placeLabel(
		label.text,
		config,
		place.x + radius * cos,
		// Outside a 3D pie's front, below its rim.
		place.y + radius * sin * place.squash + (outside && sin > 0 ? place.rim : 0),
		side,
		label.source,
		inner
	)

	if (typeof label.text !== "string") return placed

	// The pie is sized by these boxes: as wide as the typeface sets the text, not placeLabel's wider estimate.
	const { box } = placed
	const { size, font, bold } = config.text
	const w = roomFor(textWidth(label.text, size, font, bold)) + 4

	return { ...placed, box: { ...box, x: box.x + (side === "l" ? box.w - w : side === "r" ? 0 : (box.w - w) / 2), w } }
}

// What bounds a pie: the plot rectangle, whose size the file may set itself (a manual layout of the inner plot area).
export interface PieBounds {
	readonly inner: Rect
	readonly manualInner?: boolean | undefined
}

// The largest pie radius up to `full` at which the outside labels stay inside the plot, at least half of `full`.
// `place` gives a label's slice in a pie of a radius, linear in that radius; `moving`: the pie's centre moves with it.
export function fitRadius<T extends SliceLabel>(
	bounds: PieBounds,
	full: number,
	labels: readonly T[],
	place: (label: T, radius: number) => SlicePlace,
	moving = false
): number {
	if (bounds.manualInner === true) return full

	const inner = bounds.inner
	const least = full / 2
	let radius = full
	// How far a box passes an edge in the full and the smallest pie. An edge it passes by more than half as far in the
	// smallest one is no reason to shrink the pie.
	const fit = (most: number, fewest: number): void => {
		if (most > 0 && fewest <= most / 2) radius = Math.min(radius, fewest >= 0 ? least : least + (least * fewest) / (fewest - most))
	}

	for (const label of labels) {
		if (!isOutside(label.config, label.sweep)) continue

		const { box: a, anchor } = placeSliceLabel(label, place(label, full), inner)
		const { box: b } = placeSliceLabel(label, place(label, least), inner)

		fit(inner.y - a.y, inner.y - b.y)
		fit(a.y + a.h - inner.y - inner.h, b.y + b.h - inner.y - inner.h)

		// A smaller pie does not bring in the ends of a label above or below it, unless its centre moves.
		if (anchor !== "ctr" && !moving) continue

		fit(inner.x - a.x, inner.x - b.x)
		fit(a.x + a.w - inner.x - inner.w, b.x + b.w - inner.x - inner.w)
	}

	return radius
}

// The radius of a pie (c:pieChart, c:pie3DChart) that fills the plot with radius `full`, with room for its labels.
export function pieRadius(frame: PlotFrame, full: number, startAngle: number, squash: number, rimShare: number): number {
	const { builder, plot, inner } = frame
	const series = plot.series[0]
	const style = series === undefined ? undefined : frame.styles.get(series.node)
	const labels = series === undefined ? undefined : seriesLabels(builder, plot.dataLabels, series.node)

	if (series === undefined || style === undefined || labels === undefined) return full

	const { count, numbers } = series.values
	const outside: (SliceLabel & { readonly explosion: number })[] = []
	let total = 0
	let angle = startAngle
	// Labels so far, those on the slices too: past the limit none is drawn.
	let pending = frame.labels.length

	for (let k = 0; k < count; k++) {
		const v = Math.abs(numbers?.[k] ?? Number.NaN)

		if (Number.isFinite(v)) total += v
	}

	for (let k = 0; k < count; k++) {
		const value = numbers?.[k] ?? Number.NaN
		const v = Math.abs(value)

		if (!Number.isFinite(v) || v === 0) continue

		const sweep = (v / total) * Math.PI * 2
		const middle = angle + sweep / 2
		const config = pointConfig(labels, k, { length: pending })

		angle += sweep

		if (config === undefined) continue

		pending++

		if (!isOutside(config, sweep)) continue

		const name = seriesName(series, 0, builder.chartText)
		const text = pointText(builder, config, { series, index: k, name, category: frame.categories[k] ?? "", value, share: v / total })

		if (text === "") continue

		const point = style.points.get(k)
		const explosion = point !== undefined && Number.isFinite(point.explosion) ? point.explosion : style.explosion

		outside.push({ text, config, middle, sweep, source: series.node, explosion })
	}

	return fitRadius(frame, full, outside, (label, radius) => {
		const shift = (radius * label.explosion) / 100
		const rim = radius * rimShare

		return {
			x: inner.x + inner.w / 2 + shift * Math.cos(label.middle),
			y: inner.y + (inner.h - rim) / 2 + shift * Math.sin(label.middle) * squash,
			r0: 0,
			r1: radius,
			squash,
			rim
		}
	})
}
