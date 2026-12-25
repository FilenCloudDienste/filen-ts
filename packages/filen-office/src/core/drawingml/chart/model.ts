import { D, type DrawingReader } from "../reader"
import { pointBudget, readSeries, type PointBudget, type SeriesData } from "./data"
import { readView3D, type View3D } from "./view3d"

// The plot area of a chart part (§21.2.2.145): its plots (c:barChart, c:lineChart...) and axes.

export type PlotKind = "bar" | "line" | "area" | "pie" | "doughnut" | "scatter" | "bubble" | "radar" | "surface"

// 3D bars and pies are projected by their c:view3D (view3d.ts); 3D lines and areas are drawn flat.
const PLOT_KINDS: Readonly<Record<string, PlotKind>> = {
	barChart: "bar",
	bar3DChart: "bar",
	lineChart: "line",
	line3DChart: "line",
	areaChart: "area",
	area3DChart: "area",
	pieChart: "pie",
	pie3DChart: "pie",
	// Bar-of-pie and pie-of-pie: a pie with some points split off into a second pie or a bar beside it (ofPie.ts).
	ofPieChart: "pie",
	doughnutChart: "doughnut",
	scatterChart: "scatter",
	// Drawn flat (c:bubble3D bubbles as plain circles).
	bubbleChart: "bubble",
	radarChart: "radar",
	// A contour: the surface seen from above, its values in bands (surface3DChart drawn so too, as approximated).
	surfaceChart: "surface",
	surface3DChart: "surface",
	// High-low-close (§21.2.2.198): its series as lines over the categories, drawn only as their own spPr and markers
	// say (no default line or marker), with the high-low lines and up-down bars between them.
	stockChart: "line"
}

export type Grouping = "standard" | "clustered" | "stacked" | "percentStacked"

export interface Plot {
	readonly kind: PlotKind
	// The element's local name (barChart, pie3DChart...).
	readonly element: string
	readonly node: number
	readonly series: SeriesData[]
	readonly axisIds: readonly number[]
	readonly grouping: Grouping
	// c:barDir="bar": categories run vertically.
	readonly horizontal: boolean
	readonly varyColors: boolean
	readonly gapWidth: number
	readonly overlap: number
	readonly firstSliceAngle: number
	readonly holeSize: number
	// lineChart c:marker, scatterStyle and radarStyle folded into: markers shown by default, areas filled, curves
	// smoothed. `lines` is whether a series without a line of its own has one: all but stock charts, whatever the
	// scatterStyle (a scatter series without lines says a:ln with a:noFill).
	readonly markers: boolean
	readonly lines: boolean
	readonly filled: boolean
	readonly smooth: boolean
	readonly dataLabels: number
	// c:hiLowLines (§21.2.2.80, line and stock charts): a line per category from its highest to its lowest value; -1.
	readonly hiLowLines: number
	// c:dropLines (§21.2.2.53, line and area charts): a line per category from its data points to the category axis; -1.
	readonly dropLines: number
	// c:upDownBars (§21.2.2.218, line and stock charts): a bar per category from the first series' value to the last's; -1.
	readonly upDownBars: number
	// Bubble charts: c:bubbleScale (percent of the default size), c:sizeRepresents (area or width), c:showNegBubbles.
	readonly bubbleScale: number
	readonly sizeByWidth: boolean
	readonly negativeBubbles: boolean
	// Surface charts: c:wireframe (band edges drawn as lines, not filled) and the c:bandFmt shape properties by band.
	readonly wireframe: boolean
	readonly bandFormats: ReadonlyMap<number, number>
	// 3D bars and pies: the chart's c:view3D; undefined for a flat plot.
	readonly view3D: View3D | undefined
	// 3D bars: c:gapDepth, the space between rows of bars, percent of a bar's depth.
	readonly gapDepth: number
}

export type AxisKind = "cat" | "val" | "date" | "ser"
// ST_TimeUnit (§21.2.3.48).
export type TimeUnit = "days" | "months" | "years"
export type AxisSide = "b" | "l" | "r" | "t"
// ST_TickMark.
export type TickMark = "out" | "in" | "cross" | "none"
// ST_BuiltInUnit and the divisor of each.
export type BuiltInUnit =
	| "hundreds"
	| "thousands"
	| "tenThousands"
	| "hundredThousands"
	| "millions"
	| "tenMillions"
	| "hundredMillions"
	| "billions"
	| "trillions"

const BUILT_IN_UNITS: Readonly<Record<BuiltInUnit, number>> = {
	hundreds: 1e2,
	thousands: 1e3,
	tenThousands: 1e4,
	hundredThousands: 1e5,
	millions: 1e6,
	tenMillions: 1e7,
	hundredMillions: 1e8,
	billions: 1e9,
	trillions: 1e12
}

function isBuiltInUnit(text: string): text is BuiltInUnit {
	return Object.hasOwn(BUILT_IN_UNITS, text)
}

// The c:builtInUnit of a c:dispUnits (its val defaulting to thousands), undefined when absent or unknown.
function builtInUnit(reader: DrawingReader, units: number): BuiltInUnit | undefined {
	const child = units < 0 ? -1 : reader.child(units, D.C, "builtInUnit")

	if (child < 0) return undefined

	const name = reader.attr(child, "val") ?? "thousands"

	return isBuiltInUnit(name) ? name : undefined
}

export interface Axis {
	readonly id: number
	readonly node: number
	readonly kind: AxisKind
	readonly side: AxisSide
	readonly deleted: boolean
	readonly reversed: boolean
	readonly min: number | undefined
	readonly max: number | undefined
	readonly major: number | undefined
	// c:minorUnit; undefined is automatic.
	readonly minor: number | undefined
	readonly logBase: number
	readonly crossAxis: number
	readonly crosses: "autoZero" | "min" | "max"
	readonly crossesAt: number | undefined
	readonly majorGridlines: number
	readonly minorGridlines: number
	// Format code from c:numFmt, undefined when linked to the source.
	readonly format: string | undefined
	readonly labelPosition: "nextTo" | "low" | "high" | "none"
	readonly majorTick: TickMark
	readonly minorTick: TickMark
	// c:dispUnits: tick labels show values divided by `displayUnit` (1 when none), with the
	// c:dispUnitsLbl node (-1 when absent) naming the unit (`displayUnitName`, undefined for a c:custUnit).
	readonly displayUnit: number
	readonly displayUnitName: BuiltInUnit | undefined
	readonly displayUnitLabel: number
	readonly spPr: number
	readonly txPr: number
	readonly title: number
	readonly crossBetween: "between" | "midCat"
	readonly labelSkip: number
	// Date axes (c:dateAx, §21.2.2.39): the unit points are spaced by and the unit of c:majorUnit; undefined is automatic.
	readonly baseTimeUnit: TimeUnit | undefined
	readonly majorTimeUnit: TimeUnit | undefined
}

function timeUnit(text: string | undefined): TimeUnit | undefined {
	return text === "days" || text === "months" || text === "years" ? text : undefined
}

// A tick mark element; absent is `fallback`, present without val the schema default "cross".
function tickMark(reader: DrawingReader, node: number, local: string, fallback: TickMark): TickMark {
	const child = reader.child(node, D.C, local)

	if (child < 0) return fallback

	const mark = reader.attr(child, "val")

	return mark === "out" || mark === "in" || mark === "none" ? mark : "cross"
}

function value(reader: DrawingReader, node: number, local: string): string | undefined {
	return reader.attr(reader.child(node, D.C, local), "val")
}

function flag(reader: DrawingReader, node: number, local: string, fallback: boolean): boolean {
	const child = reader.child(node, D.C, local)

	// CT_Boolean's val defaults to true.
	return child < 0 ? fallback : reader.bool(child, "val", true)
}

function numberValue(reader: DrawingReader, node: number, local: string): number | undefined {
	const child = reader.child(node, D.C, local)
	const result = child < 0 ? Number.NaN : reader.number(child, "val", Number.NaN)

	return Number.isNaN(result) ? undefined : result
}

const NO_BANDS: ReadonlyMap<number, number> = new Map()

function bandFormats(reader: DrawingReader, node: number): ReadonlyMap<number, number> {
	const out = new Map<number, number>()

	for (const band of reader.children(reader.child(node, D.C, "bandFmts"), D.C, "bandFmt")) {
		const index = numberValue(reader, band, "idx")
		const spPr = reader.child(band, D.C, "spPr")

		if (index !== undefined && index >= 0 && spPr >= 0) out.set(index, spPr)
	}

	return out
}

function readPlot(
	reader: DrawingReader,
	node: number,
	kind: PlotKind,
	budget: PointBudget,
	seriesCount: { count: number },
	chart: number
): Plot {
	const element = reader.local(node)
	const groupingText = value(reader, node, "grouping")
	const grouping: Grouping =
		groupingText === "stacked" || groupingText === "percentStacked" || groupingText === "clustered" || groupingText === "standard"
			? groupingText
			: kind === "bar"
				? "clustered"
				: "standard"
	const scatterStyle = value(reader, node, "scatterStyle") ?? "marker"
	const radarStyle = value(reader, node, "radarStyle") ?? "standard"
	const axisIds = reader.children(node, D.C, "axId").map(axis => reader.number(axis, "val", -1))
	let markers = true
	let lines = true
	let filled = kind === "bar" || kind === "area" || kind === "pie" || kind === "doughnut"
	let smooth = false

	if (kind === "line") markers = flag(reader, node, "marker", element === "lineChart")
	if (element === "stockChart") {
		markers = false
		lines = false
	}
	if (kind === "scatter") {
		markers = scatterStyle !== "line" && scatterStyle !== "smooth" && scatterStyle !== "none"
		smooth = scatterStyle === "smooth" || scatterStyle === "smoothMarker"
	}
	if (kind === "radar") {
		markers = radarStyle === "marker"
		filled = radarStyle === "filled"
	}

	return {
		kind,
		element,
		node,
		series: readSeries(reader, node, kind === "scatter" || kind === "bubble", budget, seriesCount, kind === "bubble"),
		axisIds,
		grouping,
		horizontal: value(reader, node, "barDir") === "bar",
		varyColors: flag(reader, node, "varyColors", false),
		gapWidth: numberValue(reader, node, "gapWidth") ?? 150,
		overlap: numberValue(reader, node, "overlap") ?? (grouping === "stacked" || grouping === "percentStacked" ? 100 : 0),
		firstSliceAngle: numberValue(reader, node, "firstSliceAng") ?? 0,
		holeSize: kind === "doughnut" ? Math.max(1, Math.min(90, numberValue(reader, node, "holeSize") ?? 50)) : 0,
		markers,
		lines,
		filled,
		smooth,
		dataLabels: reader.child(node, D.C, "dLbls"),
		hiLowLines: kind === "line" ? reader.child(node, D.C, "hiLowLines") : -1,
		dropLines: kind === "line" || kind === "area" ? reader.child(node, D.C, "dropLines") : -1,
		upDownBars: kind === "line" ? reader.child(node, D.C, "upDownBars") : -1,
		bubbleScale: Math.max(0, Math.min(300, numberValue(reader, node, "bubbleScale") ?? 100)),
		sizeByWidth: value(reader, node, "sizeRepresents") === "w",
		negativeBubbles: flag(reader, node, "showNegBubbles", false),
		wireframe: kind === "surface" && flag(reader, node, "wireframe", false),
		bandFormats: kind === "surface" ? bandFormats(reader, node) : NO_BANDS,
		view3D: chart < 0 ? undefined : readView3D(reader, chart, element),
		gapDepth: numberValue(reader, node, "gapDepth") ?? 150
	}
}

const AXIS_KINDS: Readonly<Record<string, AxisKind>> = { catAx: "cat", valAx: "val", dateAx: "date", serAx: "ser" }

function readAxis(reader: DrawingReader, node: number, kind: AxisKind): Axis {
	const scaling = reader.child(node, D.C, "scaling")
	const side = value(reader, node, "axPos")
	const crosses = value(reader, node, "crosses")
	const labelPosition = value(reader, node, "tickLblPos")
	const majorTick = value(reader, node, "majorTickMark")
	const units = reader.child(node, D.C, "dispUnits")
	const unitName = builtInUnit(reader, units)
	const customUnit = units < 0 ? undefined : numberValue(reader, units, "custUnit")
	let displayUnit = 1

	if (kind === "val" && unitName !== undefined) displayUnit = BUILT_IN_UNITS[unitName]
	else if (kind === "val" && customUnit !== undefined && customUnit > 0 && Number.isFinite(customUnit)) displayUnit = customUnit
	const numFmt = reader.child(node, D.C, "numFmt")
	const logBase = numberValue(reader, scaling, "logBase") ?? 0

	return {
		id: numberValue(reader, node, "axId") ?? -1,
		node,
		kind,
		side: side === "b" || side === "l" || side === "r" || side === "t" ? side : kind === "val" ? "l" : "b",
		deleted: flag(reader, node, "delete", false),
		reversed: value(reader, scaling, "orientation") === "maxMin",
		min: numberValue(reader, scaling, "min"),
		max: numberValue(reader, scaling, "max"),
		major: numberValue(reader, node, "majorUnit"),
		minor: numberValue(reader, node, "minorUnit"),
		logBase: logBase >= 2 && logBase <= 1000 ? logBase : 0,
		crossAxis: numberValue(reader, node, "crossAx") ?? -1,
		crosses: crosses === "min" || crosses === "max" ? crosses : "autoZero",
		crossesAt: numberValue(reader, node, "crossesAt"),
		majorGridlines: reader.child(node, D.C, "majorGridlines"),
		minorGridlines: reader.child(node, D.C, "minorGridlines"),
		format: numFmt >= 0 && !reader.bool(numFmt, "sourceLinked", false) ? reader.attr(numFmt, "formatCode") : undefined,
		labelPosition: labelPosition === "low" || labelPosition === "high" || labelPosition === "none" ? labelPosition : "nextTo",
		majorTick: majorTick === "in" || majorTick === "cross" || majorTick === "none" ? majorTick : "out",
		minorTick: tickMark(reader, node, "minorTickMark", "none"),
		displayUnit,
		displayUnitName: displayUnit === 1 ? undefined : unitName,
		displayUnitLabel: displayUnit === 1 ? -1 : reader.child(units, D.C, "dispUnitsLbl"),
		spPr: reader.child(node, D.C, "spPr"),
		txPr: reader.child(node, D.C, "txPr"),
		title: reader.child(node, D.C, "title"),
		crossBetween: value(reader, node, "crossBetween") === "midCat" ? "midCat" : "between",
		labelSkip: Math.max(0, numberValue(reader, node, "tickLblSkip") ?? 0),
		baseTimeUnit: kind === "date" ? timeUnit(value(reader, node, "baseTimeUnit")) : undefined,
		majorTimeUnit: kind === "date" ? timeUnit(value(reader, node, "majorTimeUnit")) : undefined
	}
}

export interface PlotArea {
	readonly node: number
	readonly plots: Plot[]
	readonly axes: Map<number, Axis>
	// Plot kinds found (element names), and the ones or parts of them not drawn or drawn approximated.
	readonly found: string[]
	readonly unsupported: string[]
	// Series in every plot, drawn or not (an automatic title shows only for a chart of one series).
	readonly seriesTotal: number
}

// `chart` is the c:chart holding the plot area, whose c:view3D 3D plots are seen by (-1: drawn flat).
export function readPlotArea(reader: DrawingReader, plotArea: number, chart: number = -1): PlotArea {
	const plots: Plot[] = []
	const axes = new Map<number, Axis>()
	const found: string[] = []
	const unsupported: string[] = []
	const document = reader.document
	const budget = pointBudget()
	const seriesCount = { count: 0 }

	for (let child = plotArea < 0 ? -1 : document.firstChildElement(plotArea); child >= 0; child = document.nextSiblingElement(child)) {
		if (reader.group(child) !== D.C) continue

		const local = document.localName(child)
		const kind = Object.hasOwn(PLOT_KINDS, local) ? PLOT_KINDS[local] : undefined
		const axisKind = Object.hasOwn(AXIS_KINDS, local) ? AXIS_KINDS[local] : undefined

		if (kind !== undefined) {
			found.push(local)
			plots.push(readPlot(reader, child, kind, budget, seriesCount, chart))

			if (local === "surface3DChart" || local === "line3DChart" || local === "area3DChart") unsupported.push(local)
			// Cylinders, cones and pyramids are drawn as boxes.
			if (local === "bar3DChart" && (value(reader, child, "shape") ?? "box") !== "box") unsupported.push("bar3DChart:shape")
		} else if (axisKind !== undefined) {
			const axis = readAxis(reader, child, axisKind)

			if (!axes.has(axis.id)) axes.set(axis.id, axis)
		}
	}

	return {
		node: plotArea,
		plots,
		axes,
		found,
		unsupported,
		seriesTotal: plots.reduce((sum, plot) => sum + plot.series.length, 0)
	}
}
