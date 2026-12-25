import { MAX_CHART_POINTS, MAX_SERIES, type SeriesData } from "./data"
import type { Plot } from "./model"

// The range of values each plot draws on its value axis, from which computeScale picks the axis bounds: every value
// that is drawn counts, stacked and blank ones as the plots draw them.

// c:dispBlanksAs.
export type Blanks = "gap" | "zero" | "span"

export interface ValueRange {
	// Infinity and -Infinity until a value counts.
	min: number
	max: number
	// The smallest value above 0 (for the start of a logarithmic axis), Infinity without one.
	positiveMin: number
	// Percent-stacked data.
	percent: boolean
}

export function emptyRange(): ValueRange {
	return { min: Infinity, max: -Infinity, positiveMin: Infinity, percent: false }
}

// How a plot draws its missing points: areas and filled radars always as zero, bubbles and surfaces leave them out,
// the others follow c:dispBlanksAs.
export function plotBlanks(plot: Pick<Plot, "kind" | "filled">, blanks: Blanks): Blanks {
	if (plot.kind === "area" || (plot.kind === "radar" && plot.filled)) return "zero"

	return plot.kind === "bubble" || plot.kind === "surface" ? "gap" : blanks
}

// The same for the range of the plot's value axis: a logarithmic axis has no place for a zero, which is drawn at its
// start wherever that is.
export function rangeBlanks(plot: Pick<Plot, "kind" | "filled">, blanks: Blanks, logBase: number): Blanks {
	return logBase > 1 ? "gap" : plotBlanks(plot, blanks)
}

export function seriesValue(series: SeriesData, index: number, blanks: Blanks): number {
	const value = series.values.numbers?.[index] ?? Number.NaN

	return Number.isNaN(value) && blanks === "zero" ? 0 : value
}

// The points of a radar series drawn on a web of `spokes`: blanks drawn as zero go on past its last cached value, unless
// a crafted cache asks for a huge web.
export function radarPoints(series: SeriesData, spokes: number, blanks: Blanks): number {
	const { count } = series.values

	return blanks === "zero" && count > 0 && spokes * MAX_SERIES <= MAX_CHART_POINTS ? spokes : Math.min(spokes, count)
}

export function widenRange(range: ValueRange, value: number): void {
	if (!Number.isFinite(value)) return
	if (value < range.min) range.min = value
	if (value > range.max) range.max = value
	if (value > 0 && value < range.positiveMin) range.positiveMin = value
}

// Takes in a series' values, and the zero its missing points are drawn at. `places` holds each point's x value or date
// where only points with one are drawn.
export function widenSeries(range: ValueRange, series: SeriesData, blanks: Blanks, places?: ArrayLike<number> | null): void {
	for (let k = 0; k < series.values.count; k++) {
		const placed = places === undefined || places === null || Number.isFinite(places[k])

		widenRange(range, seriesValue(series, k, placed ? blanks : "gap"))
	}
}

// Takes in the ends of error bars, given as pairs of offsets (errorSpans) from the values of `data`.
export function widenErrorBars(range: ValueRange, spans: ArrayLike<number>, data: ArrayLike<number> | null, count: number): void {
	for (let k = 0; k < count; k++) {
		const v = data?.[k] ?? Number.NaN

		widenRange(range, v + (spans[k * 2] ?? Number.NaN))
		widenRange(range, v + (spans[k * 2 + 1] ?? Number.NaN))
	}
}

// Takes in a stacked plot of `count` points: its base at 0 and every sum it draws. Bars stack positive and negative
// values apart, lines and areas on one running sum.
export function widenStacked(range: ValueRange, plot: Pick<Plot, "kind" | "grouping" | "series">, count: number): void {
	if (count === 0) return

	const percent = plot.grouping === "percentStacked"
	const totals = new Float64Array(count)
	const above = new Float64Array(count)
	const below = plot.kind === "line" || plot.kind === "area" ? above : new Float64Array(count)

	range.percent ||= percent
	widenRange(range, 0)

	for (const series of plot.series) {
		for (let k = 0; k < series.values.count; k++) {
			const v = series.values.numbers?.[k] ?? Number.NaN

			if (Number.isFinite(v)) totals[k] = (totals[k] ?? 0) + Math.abs(v)
		}
	}

	for (const series of plot.series) {
		for (let k = 0; k < series.values.count; k++) {
			const v = series.values.numbers?.[k] ?? Number.NaN

			if (!Number.isFinite(v)) continue

			const total = totals[k] ?? 0
			const unit = percent ? total || 1 : 1
			const sums = v >= 0 ? above : below
			const sum = (sums[k] ?? 0) + v

			sums[k] = sum
			// Values that cancel out leave float noise: a sum just below 0 would add a step below the axis.
			widenRange(range, Math.abs(sum) < total * 1e-12 ? 0 : sum / unit)

			// A small segment counts by itself, so that a logarithmic axis shows it.
			if (v > 0) range.positiveMin = Math.min(range.positiveMin, v / unit)
		}
	}
}
