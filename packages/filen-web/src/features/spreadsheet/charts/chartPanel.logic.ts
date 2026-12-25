import { rangeName, type SheetRange } from "@filen/office/core/sheet"
import {
	labelPositions,
	type ChartAxisInfo,
	type ChartEditType,
	type ChartErrorBars,
	type ChartErrorValueType,
	type ChartLineDash,
	type ChartMarkerSymbol,
	type ChartSeriesInfo,
	type ChartTrendlineType,
	type ChartGrouping,
	type ChartLabelPosition,
	type ChartLegendPosition,
	type ChartPlotInfo,
	type ChartType,
	type SheetChartType
} from "@filen/office/react/sheet/charts"
import type { PreviewKey } from "@/lib/i18n"

// What the chart editor panel offers and how it reads its fields: the chart types and layouts it makes, axis names,
// label positions every plot allows, and the number fields' text (empty is automatic).

// The types a chart can be changed to in any editor (presentations and documents too).
export const CHART_TYPES: readonly { readonly value: ChartEditType; readonly key: PreviewKey }[] = [
	{ value: "column", key: "previewSheetChartTypeColumn" },
	{ value: "bar", key: "previewSheetChartTypeBar" },
	{ value: "line", key: "previewSheetChartTypeLine" },
	{ value: "area", key: "previewSheetChartTypeArea" },
	{ value: "pie", key: "previewSheetChartTypePie" },
	{ value: "doughnut", key: "previewSheetChartTypeDoughnut" },
	{ value: "scatter", key: "previewSheetChartTypeScatter" }
]

// The types a sheet's chart is made as or changed to: radar charts too.
export const SHEET_CHART_TYPES: readonly { readonly value: SheetChartType; readonly key: PreviewKey }[] = [
	...CHART_TYPES,
	{ value: "radar", key: "previewSheetChartTypeRadar" }
]

// The types a group of a combination chart can take (the session refuses the others there).
export const COMBO_TYPES: ReadonlySet<SheetChartType> = new Set(["column", "line", "area"])

export function typeKey(type: ChartType): PreviewKey {
	return SHEET_CHART_TYPES.find(entry => entry.value === type)?.key ?? "previewSheetChartTypeOther"
}

export function editableType(type: ChartType): type is ChartEditType {
	return CHART_TYPES.some(entry => entry.value === type)
}

export function sheetEditableType(type: ChartType): type is SheetChartType {
	return SHEET_CHART_TYPES.some(entry => entry.value === type)
}

// The layouts a type has (none for pie, doughnut and scatter).
export function groupingOptions(type: ChartType): readonly { readonly value: ChartGrouping; readonly key: PreviewKey }[] {
	if (type === "column" || type === "bar")
		return [
			{ value: "clustered", key: "previewSheetChartGroupingClustered" },
			{ value: "stacked", key: "previewSheetChartGroupingStacked" },
			{ value: "percentStacked", key: "previewSheetChartGroupingPercent" }
		]

	if (type === "line" || type === "area")
		return [
			{ value: "standard", key: "previewSheetChartGroupingStandard" },
			{ value: "stacked", key: "previewSheetChartGroupingStacked" },
			{ value: "percentStacked", key: "previewSheetChartGroupingPercent" }
		]

	return []
}

export const LEGEND_OPTIONS: readonly { readonly value: ChartLegendPosition | "none"; readonly key: PreviewKey }[] = [
	{ value: "none", key: "previewSheetChartLegendNone" },
	{ value: "r", key: "previewSheetChartLegendRight" },
	{ value: "l", key: "previewSheetChartLegendLeft" },
	{ value: "t", key: "previewSheetChartLegendTop" },
	{ value: "b", key: "previewSheetChartLegendBottom" },
	{ value: "tr", key: "previewSheetChartLegendTopRight" }
]

const POSITION_KEYS: Readonly<Record<ChartLabelPosition, PreviewKey>> = {
	bestFit: "previewSheetChartPositionBestFit",
	ctr: "previewSheetChartPositionCenter",
	inEnd: "previewSheetChartPositionInsideEnd",
	inBase: "previewSheetChartPositionInsideBase",
	outEnd: "previewSheetChartPositionOutsideEnd",
	l: "previewSheetChartPositionLeft",
	r: "previewSheetChartPositionRight",
	t: "previewSheetChartPositionAbove",
	b: "previewSheetChartPositionBelow"
}

// Label positions every plot of the chart allows ("default": none written, each plot's own place).
export function labelPositionOptions(
	plots: readonly ChartPlotInfo[]
): readonly { readonly value: ChartLabelPosition | "default"; readonly key: PreviewKey }[] {
	let shared: readonly ChartLabelPosition[] | null = null

	for (const plot of plots) {
		const allowed = labelPositions(plot.type, plot.grouping, plot.threeD)

		shared = shared === null ? allowed : shared.filter(position => allowed.includes(position))
	}

	return [
		{ value: "default", key: "previewSheetChartPositionDefault" },
		...(shared ?? []).map(value => ({ value, key: POSITION_KEYS[value] }))
	]
}

// An axis's name in the panel: horizontal or vertical by where it sits, "secondary" for the second of its direction.
export function axisKey(axis: ChartAxisInfo, axes: readonly ChartAxisInfo[]): PreviewKey {
	const horizontal = axis.position === "b" || axis.position === "t"
	const before = axes
		.slice(0, axes.indexOf(axis))
		.filter(other => (other.position === "b" || other.position === "t") === horizontal).length

	if (horizontal) return before === 0 ? "previewSheetChartAxisHorizontal" : "previewSheetChartAxisHorizontal2"

	return before === 0 ? "previewSheetChartAxisVertical" : "previewSheetChartAxisVertical2"
}

// A number field's text: "" is automatic (null); undefined when it is not a number.
export function numberField(text: string): number | null | undefined {
	const trimmed = text.trim()

	if (trimmed === "") return null

	const value = Number(trimmed)

	return Number.isFinite(value) ? value : undefined
}

export function numberText(value: number | null): string {
	return value === null ? "" : String(value)
}

// The selected range as a series' values ("B2:B9"; the chart qualifies it with its own sheet).
export function selectionReference(range: SheetRange | undefined): string | null {
	return range === undefined ? null : rangeName(range)
}

// A series' label in the panel: its name, else its number.
export function seriesLabel(name: string, index: number, numbered: (number: number) => string): string {
	return name.trim() === "" ? numbered(index + 1) : name
}

// --- Series look and chart colours ---

// The chart style's colour column (c:style 1-48 runs eight columns a row): what Excel's Change Colors picks.
export const COLOR_SCHEMES: readonly { readonly value: string; readonly key: PreviewKey }[] = [
	{ value: "1", key: "previewSheetChartColorsColorful" },
	{ value: "0", key: "previewSheetChartColorsGray" },
	{ value: "2", key: "previewSheetChartColorsAccent1" },
	{ value: "3", key: "previewSheetChartColorsAccent2" },
	{ value: "4", key: "previewSheetChartColorsAccent3" },
	{ value: "5", key: "previewSheetChartColorsAccent4" },
	{ value: "6", key: "previewSheetChartColorsAccent5" },
	{ value: "7", key: "previewSheetChartColorsAccent6" }
]

export function styleColumn(style: number): string {
	return String((style - 1) % 8)
}

// The style of `column` in the row `style` is in (the row is its effects, kept).
export function styleWithColumn(style: number, column: string): number {
	return Math.floor((style - 1) / 8) * 8 + Number(column) + 1
}

export const DASH_OPTIONS: readonly { readonly value: ChartLineDash | "none" | "auto"; readonly key: PreviewKey }[] = [
	{ value: "auto", key: "previewSheetChartAutomatic" },
	{ value: "none", key: "previewSheetChartDashNone" },
	{ value: "solid", key: "previewSheetChartDashSolid" },
	{ value: "sysDot", key: "previewSheetChartDashRoundDot" },
	{ value: "sysDash", key: "previewSheetChartDashSquareDot" },
	{ value: "dot", key: "previewSheetChartDashDot" },
	{ value: "dash", key: "previewSheetChartDashDash" },
	{ value: "dashDot", key: "previewSheetChartDashDashDot" },
	{ value: "lgDash", key: "previewSheetChartDashLongDash" },
	{ value: "lgDashDot", key: "previewSheetChartDashLongDashDot" },
	{ value: "lgDashDotDot", key: "previewSheetChartDashLongDashDotDot" },
	{ value: "sysDashDot", key: "previewSheetChartDashSquareDashDot" },
	{ value: "sysDashDotDot", key: "previewSheetChartDashSquareDashDotDot" }
]

export const MARKER_OPTIONS: readonly { readonly value: ChartMarkerSymbol | "auto"; readonly key: PreviewKey }[] = [
	{ value: "auto", key: "previewSheetChartAutomatic" },
	{ value: "none", key: "previewSheetChartMarkerNone" },
	{ value: "circle", key: "previewSheetChartMarkerCircle" },
	{ value: "square", key: "previewSheetChartMarkerSquare" },
	{ value: "diamond", key: "previewSheetChartMarkerDiamond" },
	{ value: "triangle", key: "previewSheetChartMarkerTriangle" },
	{ value: "x", key: "previewSheetChartMarkerX" },
	{ value: "star", key: "previewSheetChartMarkerStar" },
	{ value: "plus", key: "previewSheetChartMarkerPlus" },
	{ value: "dash", key: "previewSheetChartMarkerDash" },
	{ value: "dot", key: "previewSheetChartMarkerDot" }
]

export const TRENDLINE_OPTIONS: readonly { readonly value: ChartTrendlineType | "none"; readonly key: PreviewKey }[] = [
	{ value: "none", key: "previewSheetChartTrendlineNone" },
	{ value: "linear", key: "previewSheetChartTrendlineLinear" },
	{ value: "exp", key: "previewSheetChartTrendlineExp" },
	{ value: "log", key: "previewSheetChartTrendlineLog" },
	{ value: "poly", key: "previewSheetChartTrendlinePoly" },
	{ value: "power", key: "previewSheetChartTrendlinePower" },
	{ value: "movingAvg", key: "previewSheetChartTrendlineMovingAvg" }
]

export const ERROR_BAR_OPTIONS: readonly { readonly value: Exclude<ChartErrorValueType, "cust"> | "none"; readonly key: PreviewKey }[] = [
	{ value: "none", key: "previewSheetChartErrorBarsNone" },
	{ value: "stdErr", key: "previewSheetChartErrorBarsStdErr" },
	{ value: "percentage", key: "previewSheetChartErrorBarsPercentage" },
	{ value: "stdDev", key: "previewSheetChartErrorBarsStdDev" },
	{ value: "fixedVal", key: "previewSheetChartErrorBarsFixed" }
]

export const ERROR_DIRECTION_OPTIONS: readonly { readonly value: ChartErrorBars["type"]; readonly key: PreviewKey }[] = [
	{ value: "both", key: "previewSheetChartErrorBarsBoth" },
	{ value: "plus", key: "previewSheetChartErrorBarsPlus" },
	{ value: "minus", key: "previewSheetChartErrorBarsMinus" }
]

const LINE_PLOTS: ReadonlySet<string> = new Set(["lineChart", "line3DChart", "scatterChart", "radarChart"])
const AREA_PLOTS: ReadonlySet<string> = new Set(["barChart", "bar3DChart", "areaChart", "area3DChart"])
const SLICE_PLOTS: ReadonlySet<string> = new Set(["pieChart", "pie3DChart", "ofPieChart", "doughnutChart"])
const ANALYSIS_PLOTS: ReadonlySet<string> = new Set(["barChart", "lineChart", "areaChart", "scatterChart"])

// What a series of the plot can set (what the session takes there, as Excel's Format Data Series offers it): its
// colour (slices take the chart's), its line or border, markers on lines (a filled radar draws none), trendlines on
// unstacked 2-D bar, line, area and scatter plots, error bars on those stacked or not.
export function seriesLook(plot: ChartPlotInfo): {
	readonly color: boolean
	readonly line: boolean
	readonly lined: boolean
	readonly trendline: boolean
	readonly errorBars: boolean
} {
	const lined = !plot.filled && LINE_PLOTS.has(plot.element)
	const area = AREA_PLOTS.has(plot.element) || (plot.filled && plot.element === "radarChart")
	const analysis = ANALYSIS_PLOTS.has(plot.element)

	return {
		color: lined || area,
		line: lined || area || SLICE_PLOTS.has(plot.element),
		lined,
		trendline: analysis && plot.grouping !== "stacked" && plot.grouping !== "percentStacked",
		errorBars: analysis
	}
}

// The error bars the panel edits: along the value axis (y of a scatter series).
export function valueErrorBars(series: ChartSeriesInfo, plot: ChartPlotInfo): ChartErrorBars | null {
	return (plot.element === "scatterChart" ? series.errorBars.find(bars => bars.direction !== "x") : series.errorBars[0]) ?? null
}
