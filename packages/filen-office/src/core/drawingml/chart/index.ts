import type { XmlDocument } from "../../xml/index"
import type { DrawingList, TextBodyProps, TextParagraph } from "../displayList"
import type { PaintContext } from "../fill"
import { D, EMU_PER_PX, drawingReader, type DrawingReader } from "../reader"
import { plainParagraph, type TextDefaults } from "../text"
import {
	autoRotateLabels,
	axisExtent,
	axisSides,
	axisState,
	crossingPosition,
	drawAxisLabels,
	drawAxisLine,
	drawGridlines,
	labelParagraphs,
	setSpan,
	tickLabels,
	type AxisState
} from "./axes"
import { cachedText, chartDate1904 } from "./data"
import { dateAxisLayout, dateSlots } from "./dateAxis"
import { drawChartex } from "./chartex"
import { drawDataTable, readDataTable, type DataTable } from "./dataTable"
import { chartStyleOf, showsAutomaticTitle } from "../../xlsx/charts/model"
import { formatNumber } from "./format"
import { CHART_TEXT_EN, ChartBuilder, PX_PER_PT, estimateHeight, estimateWidth, type ChartText, type Rect } from "./builder"
import { fitTitle, placedTitleX } from "./chartTitle"
import { emitLabels, type PendingLabel } from "./labels"
import { drawLegend, legendColumnOverflows, legendSize, type LegendEntry } from "./legend"
import { readPlotArea, type Plot } from "./model"
import { drawOfPie } from "./ofPie"
import { barDepth, depthInset } from "./view3d"
import { backgroundColor, mutedText, seriesColor, textColor } from "./palette"
import {
	drawBars,
	drawBubbles,
	drawLinesOrAreas,
	drawPie,
	drawRadar,
	drawScatter,
	drawSurface,
	dateCategories,
	errorSpans,
	plotCategories,
	surfaceTruncated,
	type PlotFrame,
	type SurfaceBand
} from "./plots"
import { computeScale, scaleBandEdges, scaleFraction, scaleTicks } from "./scale"
import { pointFill, seriesName, seriesStyles, type SeriesStyle } from "./series"
import {
	emptyRange,
	plotBlanks,
	radarPoints,
	rangeBlanks,
	widenErrorBars,
	widenRange,
	widenSeries,
	widenStacked,
	type Blanks,
	type ValueRange
} from "./valueRange"

// Legend entries of a per-point (varyColors) legend.
const MAX_LEGEND_ENTRIES = 512

export { CHART_TEXT_EN, type ChartText } from "./builder"
export { formatNumber } from "./format"
export { computeScale, scaleTicks, type Scale } from "./scale"

// Charts (c:chartSpace, ECMA-376 Part 1 §21.2) drawn from the values cached in the chart part into the
// drawing display list: plot area, gridlines, series, axes, data labels, legend and title. Text is placed
// in boxes for the layout engine; its size is only estimated here (see builder.ts). Chartex parts
// (cx:chartSpace) are drawn by chartex.ts.

export interface ChartConversion {
	readonly list: DrawingList
	// Whether anything was drawn; false sends the host to the drawing's fallback picture.
	readonly supported: boolean
	// Plot elements found (barChart, pie3DChart...).
	readonly plots: string[]
	// Plot elements (or "chart" for a part without one) that were not drawn.
	readonly unsupported: string[]
}

// Draw order of plot kinds in a combination chart: areas at the back, then bars, then lines and points.
const PLOT_RANK: Readonly<Record<string, number>> = {
	surface: 0,
	area: 0,
	bar: 1,
	pie: 1,
	doughnut: 1,
	radar: 2,
	bubble: 3,
	line: 3,
	scatter: 4
}

interface Manual {
	readonly x: number | undefined
	readonly y: number | undefined
	readonly w: number | undefined
	readonly h: number | undefined
	readonly edge: boolean
	readonly inner: boolean
}

function manualLayout(reader: DrawingReader, owner: number): Manual | undefined {
	const manual = reader.child(reader.child(owner, D.C, "layout"), D.C, "manualLayout")

	if (manual < 0) return undefined

	const get = (local: string): number | undefined => {
		const value = reader.number(reader.child(manual, D.C, local), "val", Number.NaN)

		return Number.isFinite(value) ? Math.max(-1, Math.min(2, value)) : undefined
	}

	return {
		x: get("x"),
		y: get("y"),
		w: get("w"),
		h: get("h"),
		edge: reader.attr(reader.child(manual, D.C, "xMode"), "val") === "edge",
		inner: reader.attr(reader.child(manual, D.C, "layoutTarget"), "val") === "inner"
	}
}

// Whether a legend beside the plot lists a plot's series last to first, as Office does where the plot draws them from
// the bottom up: stacks, and clustered horizontal bars.
function drawnUpward(plot: Plot, category: AxisState | undefined): boolean {
	const stacked = plot.grouping === "stacked" || plot.grouping === "percentStacked"

	if (plot.kind === "area") return stacked
	if (plot.kind !== "bar") return false

	return plot.horizontal ? plot.grouping === "clustered" && category?.axis.reversed !== true : stacked
}

// The legend's entries without the `deleted` ones (c:legendEntry c:idx, counted in series order); `beside` the plot, in
// the order their series are drawn.
function legendEntries(
	builder: ChartBuilder,
	plots: readonly Plot[],
	styles: ReadonlyMap<number, SeriesStyle>,
	categories: ReadonlyMap<Plot, string[]>,
	bands: ReadonlyMap<Plot, readonly SurfaceBand[]>,
	deleted: ReadonlySet<number>,
	beside: boolean,
	plotAxes: ReadonlyMap<Plot, { category: AxisState | undefined }>
): LegendEntry[] {
	const out: LegendEntry[] = []
	let index = 0
	let position = 0
	const add = (entry: LegendEntry): void => {
		if (!deleted.has(index++)) out.push(entry)
	}

	for (const plot of plots) {
		const plotBands = bands.get(plot)

		// A surface's legend names its value bands.
		if (plotBands !== undefined) {
			for (const band of plotBands)
				add({ text: band.label, fill: band.fill, stroke: band.stroke, line: band.fill < 0, marker: undefined })

			position += plot.series.length

			continue
		}

		const lineKind = plot.kind === "line" || plot.kind === "scatter" || (plot.kind === "radar" && !plot.filled)
		const first = plot.series[0]
		const firstStyle = first === undefined ? undefined : styles.get(first.node)

		if (firstStyle?.vary === true && first !== undefined) {
			const names = categories.get(plot) ?? []

			// One entry per point, up to what a legend can show.
			for (let k = 0; k < Math.min(MAX_LEGEND_ENTRIES, Math.max(names.length, first.values.count)); k++) {
				add({
					text: names[k] ?? String(k + 1),
					fill: pointFill(builder, firstStyle, k),
					stroke: firstStyle.stroke,
					line: false,
					marker: undefined
				})
			}

			position += plot.series.length

			continue
		}

		const start = out.length

		for (const series of plot.series) {
			const style = styles.get(series.node)

			if (style !== undefined) {
				add({
					text: seriesName(series, position, builder.chartText),
					fill: lineKind ? -1 : style.fill,
					stroke: style.stroke,
					line: lineKind,
					marker: style.marker
				})
			}

			position++
		}

		if (beside && drawnUpward(plot, plotAxes.get(plot)?.category)) out.push(...out.splice(start).reverse())
	}

	return out
}

// How far (px) a horizontal value axis's label reaches left and right of its tick: turned, it ends or starts there.
function labelReach(state: AxisState, label: string): [number, number] {
	const width = estimateWidth(label, state.text.size)
	const radians = (state.rotation * Math.PI) / 180
	const thick = (Math.abs(Math.sin(radians)) * estimateHeight(state.text.size)) / 2
	const along = Math.abs(Math.cos(radians)) * width

	if (state.rotation === 0) return [width / 2, width / 2]

	return state.rotation < 0 ? [along + thick, thick] : [thick, along + thick]
}

function titleParagraphs(
	builder: ChartBuilder,
	title: number,
	defaults: TextDefaults,
	fallback: string
): { paragraphs: TextParagraph[]; rotation: number } {
	const reader = builder.reader
	const tx = reader.child(title, D.C, "tx")
	const rich = reader.child(tx, D.C, "rich")

	if (rich >= 0) {
		const text = labelParagraphs(builder, title, defaults, fallback)

		return { paragraphs: text.paragraphs, rotation: text.rotation ?? 0 }
	}

	return { paragraphs: [plainParagraph(cachedText(reader, tx) ?? fallback, defaults)], rotation: 0 }
}

// Converts one chart part. `width`/`height` are the frame extent in EMU. `matrix` places the chart in a list that is
// not its own (a chart inside a group): its items go through it, and the list keeps its own size. `chartText` names
// what the file leaves unnamed (unnamed series, automatic titles).
export function convertChart(
	context: PaintContext,
	document: XmlDocument,
	width: number,
	height: number,
	list?: DrawingList,
	matrix?: readonly number[],
	chartText: ChartText = CHART_TEXT_EN
): ChartConversion {
	const target = list ?? context.list
	const paintContext: PaintContext = target === context.list ? context : { ...context, list: target }
	const W = Math.max(0, width / EMU_PER_PX)
	const H = Math.max(0, height / EMU_PER_PX)

	if (matrix === undefined) {
		target.width = W
		target.height = H
	}

	const reader = drawingReader(document)
	const root = document.documentElement()

	// Office 2016 chart types (waterfall, treemap...) live in a cx:chartSpace part.
	if (root >= 0 && reader.is(root, D.Cx, "chartSpace")) {
		const result = drawChartex(paintContext, reader, root, W, H, matrix, chartText)

		return { list: target, ...result }
	}

	const chart = root >= 0 && reader.is(root, D.C, "chartSpace") ? reader.child(root, D.C, "chart") : -1

	if (chart < 0) return { list: target, supported: false, plots: [], unsupported: ["chart"] }

	const theme = context.theme
	const area = readPlotArea(reader, reader.child(chart, D.C, "plotArea"), chart)
	// Plots without series still get the chart frame and title, as Office draws them.
	const drawable = area.plots.filter(plot => plot.series.length > 0)

	if (area.plots.length === 0 || W <= 0 || H <= 0) {
		return {
			list: target,
			supported: false,
			plots: area.found,
			unsupported: area.unsupported.length > 0 ? area.unsupported : ["empty"]
		}
	}

	const date1904 = chartDate1904(reader)
	const base: TextDefaults = { size: 10, color: textColor(theme), font: theme.minorFont.latin, bold: false, italic: false }
	const probe = new ChartBuilder(paintContext, reader, 2, date1904, base)
	const builder = new ChartBuilder(
		paintContext,
		reader,
		chartStyleOf(reader, root),
		date1904,
		probe.textProps(reader.child(root, D.C, "txPr"), base),
		matrix,
		chartText
	)
	const blanksNode = reader.child(chart, D.C, "dispBlanksAs")
	const blanksValue = blanksNode < 0 ? "gap" : (reader.attr(blanksNode, "val") ?? "zero")
	const blanks: Blanks = blanksValue === "span" || blanksValue === "zero" ? blanksValue : "gap"

	// Chart area.
	const chartSpPr = reader.child(root, D.C, "spPr")
	const rounded = reader.bool(reader.child(root, D.C, "roundedCorners"), "val", reader.child(root, D.C, "roundedCorners") < 0)
	const frame: Rect = { x: 0, y: 0, w: W, h: H }

	builder.begin()

	if (rounded) builder.roundRect(0.5, 0.5, W - 1, H - 1, Math.min(W, H) * 0.06)
	else builder.rect(0.5, 0.5, W - 1, H - 1)

	builder.end(
		builder.fill(chartSpPr, chartSpPr < 0 ? backgroundColor(theme) : undefined),
		builder.line(chartSpPr, chartSpPr < 0 ? { color: mutedText(theme, 0.15), width: 1, round: false } : undefined),
		frame,
		0,
		root
	)

	// Series styles, colours continuing across plots by c:idx.
	let seriesCount = 0
	let highestIndex = 0

	for (const plot of drawable) {
		seriesCount += plot.series.length

		for (const series of plot.series) highestIndex = Math.max(highestIndex, series.index)
	}

	// c:idx keeps its gaps after deleted series, so the shades run to the highest one (bounded, or a single huge
	// index would darken every other series). A lone series keeps the middle shade.
	const seriesTotal = seriesCount <= 1 ? seriesCount : Math.max(seriesCount, Math.min(255, highestIndex) + 1)

	const styles = new Map<number, SeriesStyle>()

	for (const plot of drawable) for (const [node, style] of seriesStyles(builder, plot, seriesTotal)) styles.set(node, style)

	// Axes used by the plots, oriented by the plot that uses them.
	const states = new Map<number, AxisState>()
	const radial = new Set<number>()
	const ranges = new Map<number, ValueRange>()
	const plotAxes = new Map<Plot, { category: AxisState | undefined; value: AxisState | undefined }>()
	// Axes a plot uses but does not draw (a surface's value axis: its bands show the values), and surfaces' series axes.
	const unplotted = new Set<number>()
	const surfaceRows = new Map<Plot, AxisState | undefined>()
	const state = (id: number | undefined): AxisState | undefined => {
		if (id === undefined) return undefined

		let existing = states.get(id)

		if (existing === undefined) {
			const axis = area.axes.get(id)

			if (axis === undefined) return undefined

			const rotation = builder.textRotation(axis.txPr)

			existing = axisState(
				axis,
				builder.textProps(axis.txPr),
				rotation === undefined || Math.abs(rotation) > 360 ? 0 : rotation,
				// No rotation, or one beyond a turn: Excel 2013 and later write rot="-60000000" for "automatic".
				rotation === undefined || Math.abs(rotation) > 360
			)
			states.set(id, existing)
		}

		return existing
	}
	const rangeOf = (id: number): ValueRange => {
		const range = ranges.get(id) ?? emptyRange()

		ranges.set(id, range)

		return range
	}
	const categories = new Map<Plot, string[]>()

	for (const plot of drawable) {
		if (plot.kind === "pie" || plot.kind === "doughnut") {
			categories.set(plot, plotCategories(plot, date1904, undefined))
			plotAxes.set(plot, { category: undefined, value: undefined })

			continue
		}

		if (plot.kind === "surface") {
			const category = state(plot.axisIds[0])
			const value = state(plot.axisIds[1])
			const rows = state(plot.axisIds[2])

			if (category === undefined || value === undefined) continue

			const names = plotCategories(plot, date1904, category.axis.format)
			const range = rangeOf(value.axis.id)
			let count = names.length

			for (const series of plot.series) {
				count = Math.max(count, series.values.count)
				widenSeries(range, series, plotBlanks(plot, blanks))
			}

			// Seen from above: categories across, series up the side, points on the grid lines.
			category.used = true
			category.horizontal = true
			category.between = false
			category.count = Math.max(category.count, count)
			category.categories = names.length >= category.categories.length ? names : category.categories
			value.used = true
			value.horizontal = false
			value.format = value.axis.format ?? plot.series[0]?.values.formatCode ?? "General"
			unplotted.add(value.axis.id)

			if (rows !== undefined) {
				rows.used = true
				rows.horizontal = false
				rows.between = false
				rows.count = plot.series.length
				rows.categories = plot.series.map((series, order) => seriesName(series, order, builder.chartText))
			}

			categories.set(plot, names)
			plotAxes.set(plot, { category, value })
			surfaceRows.set(plot, rows)

			continue
		}

		const first = state(plot.axisIds[0])
		const second = state(plot.axisIds[1])
		const xy = plot.kind === "scatter" || plot.kind === "bubble"
		const swap = !xy && first?.axis.kind === "val" && second !== undefined && second.axis.kind !== "val"
		const category = swap ? second : first
		const value = swap ? first : second

		if (category === undefined || value === undefined) continue

		category.used = true
		value.used = true

		if (xy) {
			category.horizontal =
				!(category.axis.side === "l" || category.axis.side === "r") || value.axis.side === "l" || value.axis.side === "r"
			value.horizontal = !category.horizontal
		} else {
			category.horizontal = !plot.horizontal
			value.horizontal = plot.horizontal
		}

		if (plot.kind === "radar") {
			radial.add(category.axis.id)
			radial.add(value.axis.id)
		}

		plotAxes.set(plot, { category, value })

		const names = plotCategories(plot, date1904, category.axis.format)

		categories.set(plot, names)

		const stacked = plot.grouping === "stacked" || plot.grouping === "percentStacked"
		const percent = plot.grouping === "percentStacked"
		let count = 0

		for (const series of plot.series) count = Math.max(count, series.values.count)

		const range = rangeOf(value.axis.id)
		const shown = rangeBlanks(plot, blanks, value.axis.logBase)

		// Automatic axis bounds take in the error bars' ends, as Office scales them.
		if (xy) {
			for (const series of plot.series) {
				const xs = series.categories.numbers

				widenSeries(range, series, shown, xs)

				if (category.axis.kind === "val") {
					const along = rangeOf(category.axis.id)

					for (let k = 0; k < series.values.count; k++) widenRange(along, xs === null ? k + 1 : (xs[k] ?? Number.NaN))
				}

				for (const bars of series.errorBars) {
					if (bars.direction === "x" && category.axis.kind !== "val") continue

					const data = bars.direction === "x" ? xs : series.values.numbers
					const count = bars.direction === "x" ? (xs?.length ?? 0) : series.values.count

					widenErrorBars(bars.direction === "x" ? rangeOf(category.axis.id) : range, errorSpans(bars, data, count), data, count)
				}
			}
		} else if (stacked) {
			widenStacked(range, plot, count)
		} else {
			// On a date axis only the points with a date are drawn.
			const dates = category.axis.kind === "date" && plot.kind !== "radar" ? dateCategories(plot)?.numbers : undefined

			for (const series of plot.series) {
				const { numbers, count } = series.values

				widenSeries(range, series, shown, dates)

				for (const bars of series.errorBars)
					if (bars.direction === "y" || plot.horizontal) widenErrorBars(range, errorSpans(bars, numbers, count), numbers, count)
			}
		}

		if (category.axis.kind !== "val") {
			category.count = Math.max(category.count, count, names.length)
			category.categories = names.length >= category.categories.length ? names : category.categories
			// Bars always sit in bands; lines and areas follow the value axis's c:crossBetween.
			category.between =
				plot.kind === "bar" || plot.kind === "radar" ? true : category.between && value.axis.crossBetween === "between"
		}

		if (value.axis.format === undefined) value.format = percent ? "0%" : (plot.series[0]?.values.formatCode ?? "General")
		else value.format = value.axis.format
	}

	// Date axes over numeric categories: points spaced by date in the axis's base unit. A date axis also used by a plot
	// it cannot place by date (text categories, radar) stays a category axis, as Office shows text on one.
	const datePlots = new Map<AxisState, Plot[]>()
	const textDateAxes = new Set<AxisState>()

	for (const [plot, axes] of plotAxes) {
		const category = axes.category

		if (category?.axis.kind !== "date" || surfaceRows.has(plot)) continue
		if ((plot.kind === "bar" || plot.kind === "line" || plot.kind === "area") && dateCategories(plot) !== undefined) {
			const list = datePlots.get(category) ?? []

			list.push(plot)
			datePlots.set(category, list)
		} else textDateAxes.add(category)
	}

	const slots = new Map<Plot, Float64Array>()

	for (const [category, list] of datePlots) {
		if (textDateAxes.has(category)) continue

		const dates: number[] = []

		for (const plot of list) for (const date of dateCategories(plot)?.numbers ?? []) dates.push(date)

		const layout = dateAxisLayout(
			category.axis,
			dates,
			date1904,
			category.axis.format ?? dateCategories(list[0])?.formatCode ?? "General",
			category.horizontal ? W * 0.7 : H * 0.6,
			category.text.size,
			category.horizontal
		)

		if (layout === undefined) continue

		category.dates = layout.scale
		category.dateTicks = layout.ticks
		category.count = layout.count
		category.categories = layout.labels

		for (const plot of list)
			slots.set(plot, dateSlots(layout.scale, dateCategories(plot)?.numbers ?? new Float64Array(0), layout.count))
	}

	for (const axisStateValue of states.values()) {
		if (axisStateValue.axis.kind === "val" && axisStateValue.axis.format !== undefined)
			axisStateValue.format = axisStateValue.axis.format
		if (axisStateValue.categories.length === 0 && axisStateValue.axis.kind !== "val") {
			axisStateValue.categories = Array.from({ length: axisStateValue.count }, (_, k) => String(k + 1))
		}
	}

	// Radars that draw blanks as zero go on at zero over the spokes past a series' values, once every plot has added its
	// spokes.
	for (const [plot, { category, value }] of plotAxes) {
		if (plot.kind !== "radar" || category === undefined || value === undefined) continue

		const shown = rangeBlanks(plot, blanks, value.axis.logBase)

		if (plot.series.some(series => radarPoints(series, category.count, shown) > series.values.count))
			widenRange(rangeOf(value.axis.id), 0)
	}

	// Value scales from the data ranges and an estimate of the axis length.
	for (const [id, axisStateValue] of states) {
		if (axisStateValue.axis.kind !== "val") continue

		const range = ranges.get(id) ?? emptyRange()
		const length = axisStateValue.horizontal ? W * 0.7 : H * 0.6
		const spacing = axisStateValue.horizontal ? 72 : estimateHeight(axisStateValue.text.size) * 2

		axisStateValue.scale = computeScale({
			dataMin: range.min === Infinity ? 0 : range.min,
			dataMax: range.max === -Infinity ? 1 : range.max,
			min: axisStateValue.axis.min,
			max: axisStateValue.axis.max,
			major: axisStateValue.axis.major,
			logBase: axisStateValue.axis.logBase,
			maxIntervals: Math.max(2, Math.min(10, Math.floor(length / spacing))),
			percent: range.percent,
			dataPositiveMin: range.positiveMin
		})
	}

	// Surface bands: one per interval of the value axis's ticks, coloured by c:bandFmt or the series colours.
	const bands = new Map<Plot, SurfaceBand[]>()

	for (const plot of drawable) {
		const scale = plot.kind === "surface" ? plotAxes.get(plot)?.value?.scale : undefined

		if (scale === undefined) continue

		const value = plotAxes.get(plot)?.value
		const edges = scaleBandEdges(scale)
		const list: SurfaceBand[] = []
		const count = edges.length - 1
		const unit = value?.axis.displayUnit ?? 1

		for (let k = 0; k < count; k++) {
			const low = edges[k] ?? 0
			const high = edges[k + 1] ?? 0
			const color = seriesColor(builder.theme, builder.style, k, count)
			const spPr = plot.bandFormats.get(k) ?? -1
			const format = value?.format ?? "General"

			list.push({
				low,
				high,
				// Band names read in the value axis's display unit, as its tick labels do.
				label: `${formatNumber(low / unit, format, date1904)}-${formatNumber(high / unit, format, date1904)}`,
				fill: plot.wireframe ? -1 : builder.fill(spPr, color),
				stroke: plot.wireframe ? builder.line(spPr, { color, width: 1.5 * PX_PER_PT, round: true }) : builder.line(spPr, undefined)
			})
		}

		bands.set(plot, list)
	}

	const pad = Math.max(4, Math.min(10, Math.min(W, H) * 0.03))
	let content: Rect = { x: pad, y: pad, w: Math.max(1, W - pad * 2), h: Math.max(1, H - pad * 2) }

	// Title: c:title, or the series name of a single-series chart whose auto title is not deleted.
	const titleNode = reader.child(chart, D.C, "title")
	const allSeries = drawable.flatMap(plot => plot.series)
	let title: { paragraphs: TextParagraph[]; box: Rect; body: TextBodyProps } | undefined

	if (titleNode >= 0 || showsAutomaticTitle(reader, chart, area.seriesTotal)) {
		const defaults = builder.textProps(reader.child(titleNode, D.C, "txPr"), { ...builder.text, size: 18, bold: true })
		const fallback =
			allSeries.length === 1
				? seriesName(allSeries[0] as (typeof allSeries)[number], 0, builder.chartText)
				: builder.chartText.chartTitle
		const text = titleParagraphs(builder, titleNode, defaults, fallback)
		const fit = fitTitle(text.paragraphs, defaults.size, text.rotation, content.w, content.h / 2)
		const manual = manualLayout(reader, titleNode)

		if (manual?.x !== undefined && manual.y !== undefined) {
			title = {
				// Office's box fits the text, which so starts at its x; the box here is an estimate.
				paragraphs: fit.lines === 1 ? text.paragraphs.map(paragraph => ({ ...paragraph, align: "l" as const })) : text.paragraphs,
				box: { x: placedTitleX(fit, manual.x * W, W), y: manual.y * H, w: fit.width, h: fit.height },
				body: fit.body
			}
		} else {
			const x = content.x + (content.w - fit.width) / 2

			title = { paragraphs: text.paragraphs, box: { x, y: content.y, w: fit.width, h: fit.height }, body: fit.body }
		}

		const overlay = reader.bool(reader.child(titleNode, D.C, "overlay"), "val", false)

		if (!overlay && manual === undefined)
			content = { x: content.x, y: content.y + fit.height + pad, w: content.w, h: Math.max(1, content.h - fit.height - pad) }
	}

	// Legend.
	const legendNode = reader.child(chart, D.C, "legend")
	let legend: { entries: LegendEntry[]; text: TextDefaults; box: Rect; across: boolean; placed: boolean } | undefined

	if (legendNode >= 0) {
		const deleted = new Set<number>()

		for (const entry of reader.children(legendNode, D.C, "legendEntry")) {
			if (reader.bool(reader.child(entry, D.C, "delete"), "val", false))
				deleted.add(reader.number(reader.child(entry, D.C, "idx"), "val", -1))
		}

		const text = builder.textProps(reader.child(legendNode, D.C, "txPr"))
		const sideValue = reader.attr(reader.child(legendNode, D.C, "legendPos"), "val") ?? "r"
		const side = sideValue === "l" || sideValue === "t" || sideValue === "b" || sideValue === "tr" ? sideValue : "r"
		const horizontal = side === "t" || side === "b"
		const entries = legendEntries(builder, drawable, styles, categories, bands, deleted, !horizontal, plotAxes)
		const { w: boxWidth, h: boxHeight } = legendSize(entries, text, content, horizontal)
		const manual = manualLayout(reader, legendNode)
		const placed = manual?.x !== undefined && manual.y !== undefined
		let across = horizontal
		let box: Rect

		if (manual?.x !== undefined && manual.y !== undefined) {
			// Without a size of its own, the legend's is an estimate: kept inside the chart.
			box = {
				x: manual.w === undefined ? Math.min(manual.x * W, Math.max(0, W - boxWidth)) : manual.x * W,
				y: manual.h === undefined ? Math.min(manual.y * H, Math.max(0, H - boxHeight)) : manual.y * H,
				w: manual.w === undefined ? boxWidth : manual.w * W,
				h: manual.h === undefined ? boxHeight : manual.h * H
			}
			// A legend beside the plot made too low for a column flows across its box.
			across ||= manual.w !== undefined && manual.h !== undefined && legendColumnOverflows(entries, text, box.h)
		} else if (side === "t") {
			box = { x: content.x + (content.w - boxWidth) / 2, y: content.y, w: boxWidth, h: boxHeight }
		} else if (side === "b") {
			box = { x: content.x + (content.w - boxWidth) / 2, y: content.y + content.h - boxHeight, w: boxWidth, h: boxHeight }
		} else if (side === "l") {
			box = { x: content.x, y: content.y + (content.h - boxHeight) / 2, w: boxWidth, h: boxHeight }
		} else if (side === "tr") {
			box = { x: content.x + content.w - boxWidth, y: content.y, w: boxWidth, h: boxHeight }
		} else {
			box = { x: content.x + content.w - boxWidth, y: content.y + (content.h - boxHeight) / 2, w: boxWidth, h: boxHeight }
		}

		const overlay = reader.bool(reader.child(legendNode, D.C, "overlay"), "val", false)

		// A legend moved by hand keeps its space at its side: Office lays the plot area out as if it were
		// still there.
		if (!overlay && entries.length > 0) {
			const reservedHeight = manual === undefined ? boxHeight : Math.min(content.h * 0.8, box.h)
			const reservedWidth = manual === undefined ? boxWidth : Math.min(content.w * 0.8, box.w)

			if (side === "t") {
				content = {
					x: content.x,
					y: content.y + reservedHeight + pad,
					w: content.w,
					h: Math.max(1, content.h - reservedHeight - pad)
				}
			} else if (side === "b") {
				content = { x: content.x, y: content.y, w: content.w, h: Math.max(1, content.h - reservedHeight - pad) }
			} else if (side === "l") {
				content = {
					x: content.x + reservedWidth + pad,
					y: content.y,
					w: Math.max(1, content.w - reservedWidth - pad),
					h: content.h
				}
			} else {
				content = { x: content.x, y: content.y, w: Math.max(1, content.w - reservedWidth - pad), h: content.h }
			}
		}

		if (entries.length > 0) legend = { entries, text, box, across, placed }
	}

	// Data table: under the first horizontal category axis of a bar, line or area plot, for the plots on that axis.
	const tableNode = reader.child(area.node, D.C, "dTable")
	let table: DataTable | undefined
	let tableAxis: AxisState | undefined

	if (tableNode >= 0) {
		const tabled = drawable.find(plot => {
			const category = plotAxes.get(plot)?.category

			return (
				(plot.kind === "bar" || plot.kind === "line" || plot.kind === "area") &&
				category?.horizontal === true &&
				category.axis.kind !== "val"
			)
		})
		const category = tabled === undefined ? undefined : plotAxes.get(tabled)?.category

		if (tabled !== undefined && category !== undefined) {
			const onAxis = drawable.filter(plot => plot.kind !== "surface" && plotAxes.get(plot)?.category === category)

			const columnSlots = slots.get(tabled)
			// A date axis's labels are its ticks; the table heads each point with its own date.
			table = readDataTable(
				builder,
				tableNode,
				onAxis,
				styles,
				columnSlots === undefined ? category.categories : (categories.get(tabled) ?? []),
				slots,
				columnSlots
			)

			if (table !== undefined) {
				category.table = table.height
				tableAxis = category
			}
		}
	}

	for (const axisStateValue of states.values()) {
		axisStateValue.crossed = states.get(axisStateValue.axis.crossAxis)
		axisStateValue.titleRoom = (axisStateValue.horizontal ? H : W) / 3

		const at = manualLayout(reader, axisStateValue.axis.title)

		if (at?.edge === true && at.x !== undefined && at.y !== undefined) axisStateValue.titleAt = { x: at.x * W, y: at.y * H }
	}

	// A surface's axes meet at its lower left corner, whatever they cross (its value axis is not drawn).
	for (const [plot, rows] of surfaceRows) {
		const category = plotAxes.get(plot)?.category

		if (category !== undefined) category.crossed = undefined
		if (rows !== undefined) rows.crossed = undefined
	}

	// Plot area: manual layout, else what is left after the axes' labels.
	const plotAreaNode = area.node
	const manualPlot = manualLayout(reader, plotAreaNode)
	let outer: Rect = content
	let innerTarget = false

	if (manualPlot?.x !== undefined && manualPlot.y !== undefined && manualPlot.w !== undefined && manualPlot.h !== undefined) {
		outer = { x: manualPlot.x * W, y: manualPlot.y * H, w: Math.max(1, manualPlot.w * W), h: Math.max(1, manualPlot.h * H) }
		innerTarget = manualPlot.inner
	}

	let inner = outer

	if (!innerTarget) {
		const reserve = { t: 0, b: 0, l: 0, r: 0 }
		// Vertical axes first: the room they leave is the length horizontal category labels are fitted to.
		const cartesianStates = [...states.entries()]
			.filter(([id]) => !radial.has(id) && !unplotted.has(id))
			.sort(([, a], [, b]) => Number(a.horizontal) - Number(b.horizontal))

		for (const [, axisStateValue] of cartesianStates) {
			if (axisStateValue.horizontal) autoRotateLabels(axisStateValue, Math.max(1, outer.w - reserve.l - reserve.r))

			const extent = axisExtent(builder, axisStateValue)
			const side = axisSides(axisStateValue).labels

			reserve[side] = Math.max(reserve[side], extent)
		}

		if (table !== undefined) reserve.l = Math.max(reserve.l, table.labelWidth)

		// Room for the labels at the ends of horizontal value axes, which reach past their ticks, where the chart's edge
		// is nearer than they reach.
		for (const [, axisStateValue] of cartesianStates) {
			const { axis, scale } = axisStateValue

			if (!axisStateValue.horizontal || !axisStateValue.used || axis.deleted) continue
			if (scale === undefined || axis.labelPosition === "none" || axisStateValue.table > 0) continue

			const labels = tickLabels(axisStateValue, builder.date1904)
			const length = Math.max(0, outer.w - reserve.l - reserve.r)
			const most = outer.w / 4

			for (const [k, value] of scaleTicks(scale).entries()) {
				const [left, right] = labelReach(axisStateValue, labels[k] ?? "")
				const fraction = scaleFraction(scale, value)
				const at = (axis.reversed ? 1 - fraction : fraction) * length

				reserve.l = Math.max(reserve.l, Math.min(most, left - at - outer.x))
				reserve.r = Math.max(reserve.r, Math.min(most, right - (length - at) - (W - outer.x - outer.w)))
			}
		}

		inner = {
			x: outer.x + reserve.l,
			y: outer.y + reserve.t,
			w: Math.max(1, outer.w - reserve.l - reserve.r),
			h: Math.max(1, outer.h - reserve.t - reserve.b)
		}
	}

	// 3D bars: the plot keeps room behind their fronts for their depth.
	const solid = drawable.find(plot => plot.kind === "bar" && plot.view3D !== undefined)
	const depth = solid?.view3D === undefined ? undefined : barDepth(solid.view3D, solid, inner, plotAxes.get(solid)?.category?.count ?? 1)

	if (depth !== undefined) inner = depthInset(inner, depth)

	if (innerTarget)
		for (const [id, axisStateValue] of states)
			if (!radial.has(id) && axisStateValue.horizontal) autoRotateLabels(axisStateValue, inner.w)

	for (const axisStateValue of states.values()) setSpan(axisStateValue, inner)

	for (const axisStateValue of states.values()) {
		const cross = axisStateValue.crossed

		axisStateValue.line =
			cross === undefined ? (axisStateValue.horizontal ? inner.y + inner.h : inner.x) : crossingPosition(cross, axisStateValue.axis)
	}

	// Plot area fill.
	const plotSpPr = reader.child(plotAreaNode, D.C, "spPr")

	if (plotSpPr >= 0) {
		builder.begin()
		builder.rect(inner.x, inner.y, inner.w, inner.h)
		builder.end(builder.fill(plotSpPr, undefined), builder.line(plotSpPr, undefined), inner, 0, plotAreaNode)
	}

	const cartesian = [...states.entries()].filter(([id]) => !radial.has(id) && !unplotted.has(id)).map(([, value]) => value)

	for (const axisStateValue of cartesian) if (axisStateValue.axis.kind === "val") drawGridlines(builder, axisStateValue, inner)
	for (const axisStateValue of cartesian) if (axisStateValue.axis.kind !== "val") drawGridlines(builder, axisStateValue, inner)

	const pending: PendingLabel[] = []
	const ordered = [...drawable].sort((a, b) => (PLOT_RANK[a.kind] ?? 0) - (PLOT_RANK[b.kind] ?? 0))

	for (const plot of ordered) {
		const axes = plotAxes.get(plot)

		if (axes === undefined) continue

		const plotFrame: PlotFrame = {
			builder,
			plot,
			styles,
			inner,
			manualInner: innerTarget,
			categoryAxis: axes.category,
			valueAxis: axes.value,
			labels: pending,
			blanks: plotBlanks(plot, blanks),
			categories: categories.get(plot) ?? [],
			slots: slots.get(plot),
			depth: plot.view3D === undefined ? undefined : depth
		}

		switch (plot.kind) {
			case "bar":
				drawBars(plotFrame)
				break
			case "line":
			case "area":
				drawLinesOrAreas(plotFrame)
				break
			case "scatter":
				drawScatter(plotFrame)
				break
			case "bubble":
				drawBubbles(plotFrame)
				break
			case "surface":
				drawSurface(plotFrame, surfaceRows.get(plot), bands.get(plot) ?? [])
				break
			case "pie":
				if (plot.element === "ofPieChart") drawOfPie(plotFrame)
				else drawPie(plotFrame)
				break
			case "doughnut":
				drawPie(plotFrame)
				break
			case "radar":
				drawRadar(plotFrame)
				break
		}
	}

	for (const axisStateValue of cartesian) drawAxisLine(builder, axisStateValue)
	for (const axisStateValue of cartesian)
		if (tickLabels(axisStateValue, builder.date1904).length > 0 || axisStateValue.axis.title >= 0)
			drawAxisLabels(builder, axisStateValue, inner)

	if (table !== undefined && tableAxis !== undefined) drawDataTable(builder, table, tableAxis, inner.x, inner.y + inner.h, inner.w)

	emitLabels(builder, pending, W, H)

	if (legend !== undefined) {
		const { entries, text, box, across, placed } = legend
		const spPr = reader.child(legendNode, D.C, "spPr")

		if (spPr >= 0) {
			builder.begin()
			builder.rect(box.x, box.y, box.w, box.h)
			builder.end(builder.fill(spPr, undefined), builder.line(spPr, undefined), box, 0, legendNode)
		}

		drawLegend(builder, legendNode, entries, text, box, across, placed ? H : undefined)
	}

	if (title !== undefined) builder.label(title.paragraphs, title.box, title.body, titleNode)

	const truncated = drawable.some(surfaceTruncated) ? ["surfaceCells"] : []

	return { list: target, supported: true, plots: area.found, unsupported: [...area.unsupported, ...truncated] }
}
