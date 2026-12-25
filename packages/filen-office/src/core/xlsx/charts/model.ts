import { DASH_PRESETS } from "../../drawingml/displayList"
import { D, drawingReader, type DrawingReader } from "../../drawingml/reader"
import { NodeKind, type XmlDocument } from "../../xml/index"

// A chart part as the chart editor shows it (ECMA-376 Part 1 §21.2.2): its plots with their series and the cells
// those read, its axes, title, legend and data labels. Read from the markup, never from a model the writer
// rebuilds: edits (edit.ts) change the elements named here and keep the rest as written.

export type ChartType = "column" | "bar" | "line" | "area" | "pie" | "doughnut" | "scatter" | "radar" | "other"
export type ChartGrouping = "clustered" | "stacked" | "percentStacked" | "standard"
export type ChartLegendPosition = "r" | "l" | "t" | "b" | "tr"
export type ChartLabelPosition = "bestFit" | "b" | "ctr" | "inBase" | "inEnd" | "l" | "outEnd" | "r" | "t"

export interface ChartLabels {
	readonly value: boolean
	readonly category: boolean
	readonly series: boolean
	readonly percent: boolean
	readonly position: ChartLabelPosition | null
}

// ST_PresetLineDashVal (§20.1.10.48).
export type ChartLineDash =
	| "solid"
	| "dot"
	| "dash"
	| "lgDash"
	| "dashDot"
	| "lgDashDot"
	| "lgDashDotDot"
	| "sysDash"
	| "sysDot"
	| "sysDashDot"
	| "sysDashDotDot"
// ST_MarkerStyle (§21.2.3.27) without "auto" and "picture".
export type ChartMarkerSymbol = "none" | "circle" | "square" | "diamond" | "triangle" | "x" | "star" | "dash" | "dot" | "plus"

// A series' own colour: none (automatic, from the chart style), an RGB one (RRGGBB), or one the editor cannot show
// as RGB (a theme colour, a gradient, a picture).
export type ChartColor = { readonly kind: "auto" } | { readonly kind: "rgb"; readonly rgb: string } | { readonly kind: "other" }

export interface ChartSeriesFormat {
	// The fill of a series drawn as areas (bars, areas, slices, filled radars), the line of the others (the markers'
	// fill where the line is hidden).
	readonly color: ChartColor
	// Its line (a filled series' border): "none" no line, null automatic.
	readonly dash: ChartLineDash | "none" | null
	// Line width in points, null automatic.
	readonly width: number | null
	// Line, scatter and radar series: the marker's symbol and size, null automatic.
	readonly marker: ChartMarkerSymbol | null
	readonly markerSize: number | null
}

export type ChartTrendlineType = "linear" | "exp" | "log" | "poly" | "power" | "movingAvg"

export interface ChartTrendline {
	readonly type: ChartTrendlineType
	readonly order: number | null
	readonly period: number | null
	readonly forward: number | null
	readonly backward: number | null
}

export type ChartErrorBarType = "both" | "plus" | "minus"
export type ChartErrorValueType = "fixedVal" | "percentage" | "stdDev" | "stdErr" | "cust"

export interface ChartErrorBars {
	// "x" or "y" where written (scatter and bubble series), null otherwise.
	readonly direction: "x" | "y" | null
	readonly type: ChartErrorBarType
	readonly valueType: ChartErrorValueType
	readonly value: number | null
	readonly endCap: boolean
}

export interface ChartSeriesInfo {
	// Its place among the chart's series in document order (what commands name).
	readonly index: number
	readonly idx: number
	readonly order: number
	// The name as cached (its cell's text) or as written.
	readonly name: string
	// The formulas (without "="), null where the series has none (a literal or nothing). Scatter and bubble series:
	// `categories` is their x values, `values` their y values.
	readonly nameRef: string | null
	readonly categories: string | null
	readonly values: string | null
	readonly labels: ChartLabels | null
	readonly format: ChartSeriesFormat
	readonly trendlines: readonly ChartTrendline[]
	readonly errorBars: readonly ChartErrorBars[]
}

export interface ChartPlotInfo {
	readonly index: number
	// The element (barChart, lineChart...).
	readonly element: string
	readonly type: ChartType
	readonly grouping: ChartGrouping | null
	readonly threeD: boolean
	// Its series are areas of colour (bars, areas, slices, filled radars): their colour is the fill, the line a border.
	readonly filled: boolean
	readonly series: readonly ChartSeriesInfo[]
	readonly axes: readonly number[]
	readonly labels: ChartLabels | null
}

export type ChartAxisKind = "cat" | "val" | "date" | "ser"

export interface ChartAxisInfo {
	readonly id: number
	readonly kind: ChartAxisKind
	readonly position: "b" | "l" | "r" | "t"
	readonly visible: boolean
	readonly min: number | null
	readonly max: number | null
	readonly major: number | null
	readonly minor: number | null
	readonly logBase: number | null
	readonly reversed: boolean
	// Its own number format, null when linked to the source.
	readonly format: string | null
	readonly title: string | null
	readonly majorGridlines: boolean
}

export interface ChartInfo {
	// Plain text of the title, "" for an automatic one; null when the chart has none.
	readonly title: string | null
	readonly legend: ChartLegendPosition | null
	readonly plots: readonly ChartPlotInfo[]
	readonly axes: readonly ChartAxisInfo[]
	// The built-in chart style (c:style, 1-48; 2 when absent): its column sets the automatic series colours.
	readonly style: number
}

const PLOTS: Readonly<Record<string, { type: ChartType; threeD: boolean }>> = {
	barChart: { type: "column", threeD: false },
	bar3DChart: { type: "column", threeD: true },
	lineChart: { type: "line", threeD: false },
	line3DChart: { type: "line", threeD: true },
	areaChart: { type: "area", threeD: false },
	area3DChart: { type: "area", threeD: true },
	pieChart: { type: "pie", threeD: false },
	pie3DChart: { type: "pie", threeD: true },
	ofPieChart: { type: "pie", threeD: false },
	doughnutChart: { type: "doughnut", threeD: false },
	scatterChart: { type: "scatter", threeD: false },
	radarChart: { type: "radar", threeD: false },
	stockChart: { type: "other", threeD: false },
	surfaceChart: { type: "other", threeD: false },
	surface3DChart: { type: "other", threeD: true },
	bubbleChart: { type: "other", threeD: false }
}

export const PLOT_ELEMENTS: ReadonlySet<string> = new Set(Object.keys(PLOTS))
export const AXIS_ELEMENTS: ReadonlyMap<string, ChartAxisKind> = new Map([
	["catAx", "cat"],
	["valAx", "val"],
	["dateAx", "date"],
	["serAx", "ser"]
])

export function val(reader: DrawingReader, node: number, local: string): string | undefined {
	return reader.attr(reader.child(node, D.C, local), "val")
}

function flag(reader: DrawingReader, node: number, local: string): boolean {
	const child = reader.child(node, D.C, local)

	return child >= 0 && reader.bool(child, "val", true)
}

function numberVal(reader: DrawingReader, node: number, local: string): number | null {
	const text = val(reader, node, local)
	const value = text === undefined ? Number.NaN : Number(text)

	return Number.isFinite(value) ? value : null
}

// The text of an a:p: its runs and fields, a line break for each a:br.
function paragraphText(reader: DrawingReader, paragraph: number): string {
	const document = reader.document
	let text = ""

	for (let child = document.firstChildElement(paragraph); child >= 0; child = document.nextSiblingElement(child)) {
		if (reader.group(child) !== D.A) continue

		const local = reader.local(child)

		if (local === "br") text += "\n"
		else if (local === "r" || local === "fld") text += reader.text(reader.child(child, D.A, "t"))
	}

	return text
}

// The plain text of a c:tx or c:title: its rich paragraphs joined by line breaks, or the cached text of its strRef.
export function plainText(reader: DrawingReader, owner: number): string {
	const tx = reader.child(owner, D.C, "tx")
	const rich = reader.child(tx, D.C, "rich")

	if (rich >= 0)
		return reader
			.children(rich, D.A, "p")
			.map(p => paragraphText(reader, p))
			.join("\n")

	const strRef = reader.child(tx, D.C, "strRef")
	const cache = reader.child(strRef, D.C, "strCache")

	return reader
		.children(cache, D.C, "pt")
		.map(pt => reader.text(reader.child(pt, D.C, "v")))
		.join(" ")
}

function formulaOf(reader: DrawingReader, source: number): string | null {
	if (source < 0) return null

	const ref = reader.childOf(source, D.C, new Set(["numRef", "strRef", "multiLvlStrRef"]))
	const formula = reader.child(ref, D.C, "f")

	return formula < 0 ? null : reader.text(formula).trim()
}

function labelsOf(reader: DrawingReader, dLbls: number): ChartLabels | null {
	if (dLbls < 0 || flag(reader, dLbls, "delete")) return null

	const position = val(reader, dLbls, "dLblPos")

	return {
		value: flag(reader, dLbls, "showVal"),
		category: flag(reader, dLbls, "showCatName"),
		series: flag(reader, dLbls, "showSerName"),
		percent: flag(reader, dLbls, "showPercent"),
		position: position === undefined ? null : (position as ChartLabelPosition)
	}
}

// Plot elements whose series are areas of colour: their spPr fill is the series' colour, its line a border.
export const FILLED_PLOTS: ReadonlySet<string> = new Set([
	"barChart",
	"bar3DChart",
	"areaChart",
	"area3DChart",
	"pieChart",
	"pie3DChart",
	"ofPieChart",
	"doughnutChart",
	"bubbleChart",
	"surfaceChart",
	"surface3DChart"
])

// The fill choice of a:spPr and a:ln (EG_FillProperties, EG_LineFillProperties).
export const FILL_ELEMENTS: ReadonlySet<string> = new Set(["noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill"])

export const LINE_DASHES: ReadonlySet<string> = new Set(DASH_PRESETS)
export const MARKER_SYMBOLS: ReadonlySet<string> = new Set([
	"none",
	"circle",
	"square",
	"diamond",
	"triangle",
	"x",
	"star",
	"dash",
	"dot",
	"plus"
])
export const TRENDLINE_TYPES: ReadonlySet<string> = new Set(["linear", "exp", "log", "poly", "power", "movingAvg"])
export const ERROR_VALUE_TYPES: ReadonlySet<string> = new Set(["fixedVal", "percentage", "stdDev", "stdErr", "cust"])
// An a:srgbClr value (ST_HexColorRGB).
export const RGB = /^[0-9A-Fa-f]{6}$/
const AUTO_COLOR: ChartColor = { kind: "auto" }
const OTHER_COLOR: ChartColor = { kind: "other" }

// The fill element of an a:spPr or a:ln, -1 for none.
export function fillOf(reader: DrawingReader, owner: number): number {
	const document = reader.document

	for (let child = owner < 0 ? -1 : document.firstChildElement(owner); child >= 0; child = document.nextSiblingElement(child))
		if (reader.group(child) === D.A && FILL_ELEMENTS.has(reader.local(child))) return child

	return -1
}

function colorOf(reader: DrawingReader, fill: number): ChartColor {
	if (fill < 0) return AUTO_COLOR
	if (reader.local(fill) !== "solidFill") return OTHER_COLOR

	const document = reader.document
	const color = document.firstChildElement(fill)
	const rgb =
		color >= 0 && reader.is(color, D.A, "srgbClr") && document.firstChildElement(color) < 0 ? reader.attr(color, "val") : undefined

	return rgb !== undefined && RGB.test(rgb) ? { kind: "rgb", rgb: rgb.toUpperCase() } : OTHER_COLOR
}

// Whether a plot's series are areas of colour: the filled plot elements, and radar plots of the filled style.
export function plotFilled(reader: DrawingReader, plot: number): boolean {
	const element = reader.local(plot)

	return FILLED_PLOTS.has(element) || (element === "radarChart" && val(reader, plot, "radarStyle") === "filled")
}

function seriesFormat(reader: DrawingReader, series: number, filled: boolean): ChartSeriesFormat {
	const spPr = reader.child(series, D.C, "spPr")
	const ln = reader.child(spPr, D.A, "ln")
	const lineFill = fillOf(reader, ln)
	const noLine = lineFill >= 0 && reader.local(lineFill) === "noFill"
	const dash = reader.attr(reader.child(ln, D.A, "prstDash"), "val")
	const width = ln < 0 ? Number.NaN : reader.number(ln, "w", Number.NaN)
	const marker = reader.child(series, D.C, "marker")
	const symbol = val(reader, marker, "symbol")

	return {
		// A series without a line (markers only) shows its colour on the markers.
		color: filled
			? colorOf(reader, fillOf(reader, spPr))
			: noLine
				? colorOf(reader, fillOf(reader, reader.child(marker, D.C, "spPr")))
				: colorOf(reader, lineFill),
		dash: noLine ? "none" : dash !== undefined && LINE_DASHES.has(dash) ? (dash as ChartLineDash) : null,
		width: Number.isFinite(width) && width >= 0 ? Math.round((width / 12700) * 100) / 100 : null,
		marker: symbol !== undefined && MARKER_SYMBOLS.has(symbol) ? (symbol as ChartMarkerSymbol) : null,
		markerSize: numberVal(reader, marker, "size")
	}
}

function trendlineOf(reader: DrawingReader, node: number): ChartTrendline {
	const type = val(reader, node, "trendlineType") ?? "linear"

	return {
		type: TRENDLINE_TYPES.has(type) ? (type as ChartTrendlineType) : "linear",
		order: numberVal(reader, node, "order"),
		period: numberVal(reader, node, "period"),
		forward: numberVal(reader, node, "forward"),
		backward: numberVal(reader, node, "backward")
	}
}

function errorBarsOf(reader: DrawingReader, node: number): ChartErrorBars {
	const direction = val(reader, node, "errDir")
	const type = val(reader, node, "errBarType")
	const valueType = val(reader, node, "errValType") ?? "fixedVal"

	return {
		direction: direction === "x" || direction === "y" ? direction : null,
		type: type === "plus" || type === "minus" ? type : "both",
		valueType: ERROR_VALUE_TYPES.has(valueType) ? (valueType as ChartErrorValueType) : "fixedVal",
		value: numberVal(reader, node, "val"),
		endCap: !flag(reader, node, "noEndCap")
	}
}

// The chart style (c:style, ST_Style 1-48), which may sit inside mc:AlternateContent next to c14:style (whose values are
// 100 higher): the first one among the chart space's children in document order; 2 when absent or out of range.
export function chartStyleOf(reader: DrawingReader, space: number): number {
	const document = reader.document

	for (let child = space < 0 ? -1 : document.firstChildElement(space); child >= 0; child = document.nextSiblingElement(child)) {
		const group = reader.group(child)

		if (group === D.C && reader.local(child) === "style") return styleValue(reader, child)
		if (group !== D.MC) continue

		const end = document.end(child)

		for (let node = child + 1; node < document.count && document.start(node) < end; node++) {
			if (document.kind(node) !== NodeKind.Element || document.localName(node) !== "style") continue

			const own = reader.group(node)

			if (own === D.C || own === D.C14) return styleValue(reader, node)
		}
	}

	return 2
}

function styleValue(reader: DrawingReader, node: number): number {
	const value = reader.number(node, "val", 2)
	const style = value > 100 ? value - 100 : value

	return Number.isInteger(style) && style >= 1 && style <= 48 ? style : 2
}

function seriesName(reader: DrawingReader, series: number): string {
	const tx = reader.child(series, D.C, "tx")
	const literal = reader.child(tx, D.C, "v")

	return literal >= 0 ? reader.text(literal) : plainText(reader, series)
}

export function chartRoot(reader: DrawingReader): { space: number; chart: number; plotArea: number } {
	const root = reader.document.documentElement()
	const space = root >= 0 && reader.is(root, D.C, "chartSpace") ? root : -1
	const chart = reader.child(space, D.C, "chart")

	return { space, chart, plotArea: reader.child(chart, D.C, "plotArea") }
}

// Whether a chart without a c:title shows its automatic one: only where c:autoTitleDeleted is written as false, and the
// chart has one series over all its plots.
export function showsAutomaticTitle(reader: DrawingReader, chart: number, seriesTotal: number): boolean {
	const deleted = reader.child(chart, D.C, "autoTitleDeleted")

	return seriesTotal === 1 && deleted >= 0 && !reader.bool(deleted, "val", true)
}

export function plotNodes(reader: DrawingReader, plotArea: number): number[] {
	const out: number[] = []
	const document = reader.document

	for (let child = plotArea < 0 ? -1 : document.firstChildElement(plotArea); child >= 0; child = document.nextSiblingElement(child))
		if (reader.group(child) === D.C && PLOT_ELEMENTS.has(reader.local(child))) out.push(child)

	return out
}

export function axisNodes(reader: DrawingReader, plotArea: number): number[] {
	const out: number[] = []
	const document = reader.document

	for (let child = plotArea < 0 ? -1 : document.firstChildElement(plotArea); child >= 0; child = document.nextSiblingElement(child))
		if (reader.group(child) === D.C && AXIS_ELEMENTS.has(reader.local(child))) out.push(child)

	return out
}

export function readChartInfo(document: XmlDocument): ChartInfo | null {
	const reader = drawingReader(document)
	const { space, chart, plotArea } = chartRoot(reader)

	if (chart < 0) return null

	const titleNode = reader.child(chart, D.C, "title")
	const legendNode = reader.child(chart, D.C, "legend")
	const legendPosition = val(reader, legendNode, "legendPos") ?? "r"
	let seriesIndex = 0
	const plots = plotNodes(reader, plotArea).map((node, index): ChartPlotInfo => {
		const element = reader.local(node)
		const kind = PLOTS[element] ?? { type: "other" as const, threeD: false }
		const grouping = val(reader, node, "grouping")
		const type = kind.type === "column" && val(reader, node, "barDir") === "bar" ? "bar" : kind.type
		const filled = plotFilled(reader, node)
		const points = element === "scatterChart" || element === "bubbleChart"

		return {
			index,
			element,
			type,
			grouping:
				grouping === "clustered" || grouping === "stacked" || grouping === "percentStacked" || grouping === "standard"
					? grouping
					: type === "column" || type === "bar"
						? "clustered"
						: type === "line" || type === "area"
							? "standard"
							: null,
			threeD: kind.threeD,
			filled,
			axes: reader.children(node, D.C, "axId").map(axis => reader.number(axis, "val", -1)),
			labels: labelsOf(reader, reader.child(node, D.C, "dLbls")),
			series: reader.children(node, D.C, "ser").map(series => ({
				index: seriesIndex++,
				idx: numberVal(reader, series, "idx") ?? 0,
				order: numberVal(reader, series, "order") ?? 0,
				name: seriesName(reader, series),
				nameRef: formulaOf(reader, reader.child(series, D.C, "tx")),
				categories: formulaOf(reader, reader.child(series, D.C, points ? "xVal" : "cat")),
				values: formulaOf(reader, reader.child(series, D.C, points ? "yVal" : "val")),
				labels: labelsOf(reader, reader.child(series, D.C, "dLbls")),
				format: seriesFormat(reader, series, filled),
				trendlines: reader.children(series, D.C, "trendline").map(node => trendlineOf(reader, node)),
				errorBars: reader.children(series, D.C, "errBars").map(node => errorBarsOf(reader, node))
			}))
		}
	})
	const axes = axisNodes(reader, plotArea).map((node): ChartAxisInfo => {
		const scaling = reader.child(node, D.C, "scaling")
		const numFmt = reader.child(node, D.C, "numFmt")
		const position = val(reader, node, "axPos")
		const title = reader.child(node, D.C, "title")

		return {
			id: numberVal(reader, node, "axId") ?? -1,
			kind: AXIS_ELEMENTS.get(reader.local(node)) ?? "val",
			position: position === "b" || position === "l" || position === "r" || position === "t" ? position : "l",
			visible: !flag(reader, node, "delete"),
			min: numberVal(reader, scaling, "min"),
			max: numberVal(reader, scaling, "max"),
			major: numberVal(reader, node, "majorUnit"),
			minor: numberVal(reader, node, "minorUnit"),
			logBase: numberVal(reader, scaling, "logBase"),
			reversed: val(reader, scaling, "orientation") === "maxMin",
			format: numFmt >= 0 && !reader.bool(numFmt, "sourceLinked", false) ? (reader.attr(numFmt, "formatCode") ?? null) : null,
			title: title < 0 ? null : plainText(reader, title),
			majorGridlines: reader.child(node, D.C, "majorGridlines") >= 0
		}
	})

	return {
		title: titleNode >= 0 ? plainText(reader, titleNode) : showsAutomaticTitle(reader, chart, seriesIndex) ? "" : null,
		legend:
			legendNode < 0 ? null : ((["r", "l", "t", "b", "tr"].includes(legendPosition) ? legendPosition : "r") as ChartLegendPosition),
		plots,
		axes,
		style: chartStyleOf(reader, space)
	}
}
