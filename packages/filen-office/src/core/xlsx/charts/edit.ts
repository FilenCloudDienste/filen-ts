import { D, drawingReader, type DrawingReader } from "../../drawingml/reader"
import { numFmtProblem, unwritableText } from "../../sheet/numfmt/edit"
import { NodeKind, XmlEditor, decodeUtf8, escapeAttribute, escapeText, type XmlDocument } from "../../xml/index"
import {
	AXIS_ELEMENTS,
	ERROR_VALUE_TYPES,
	FILL_ELEMENTS,
	FILLED_PLOTS,
	LINE_DASHES,
	MARKER_SYMBOLS,
	RGB,
	TRENDLINE_TYPES,
	axisNodes,
	chartRoot,
	fillOf,
	plotFilled,
	plotNodes,
	val,
	type ChartErrorBarType,
	type ChartErrorValueType,
	type ChartGrouping,
	type ChartLabelPosition,
	type ChartLabels,
	type ChartLegendPosition,
	type ChartLineDash,
	type ChartMarkerSymbol,
	type ChartTrendlineType,
	type ChartType
} from "./model"
import { CHART_STRICT_NAMESPACE } from "./parts"

// Chart edits as changes to the chart part's markup (ECMA-376 Part 1 §21.2.2): the elements an edit is about are
// rewritten in their schema order (dml-chart.xsd sequences), everything else stays as written. An element whose own
// extension list holds an extension this editor does not know is not rewritten: the edit refuses
// ("chartUnsupported"), so nothing a later Office version wrote is lost or left inconsistent.

export type ChartEditType = Exclude<ChartType, "radar" | "other">
// What a sheet's chart can be made or changed to: radar charts too.
export type SheetChartType = ChartEditType | "radar"

// A series' look; each field given is set, null makes it automatic.
export interface ChartSeriesFormatPatch {
	// RRGGBB: the fill of a series drawn as areas, the line (and markers) of the others.
	readonly color?: string | null
	// Its line, a filled series' border: "none" draws none.
	readonly dash?: ChartLineDash | "none" | null
	// Points.
	readonly width?: number | null
	// Line, scatter and radar series only.
	readonly marker?: ChartMarkerSymbol | null
	readonly markerSize?: number | null
}

export interface ChartTrendlinePatch {
	readonly type: ChartTrendlineType
	// Polynomial order (2-6) and moving average period (2-255).
	readonly order?: number
	readonly period?: number
	// Periods forecast forward and backward (not for a moving average); null none.
	readonly forward?: number | null
	readonly backward?: number | null
}

export interface ChartErrorBarsPatch {
	readonly type: ChartErrorBarType
	readonly valueType: Exclude<ChartErrorValueType, "cust">
	// The fixed value, percentage or number of standard deviations (none for the standard error).
	readonly value?: number
	readonly endCap: boolean
}

export interface ChartAxisPatch {
	readonly min?: number | null
	readonly max?: number | null
	readonly major?: number | null
	readonly minor?: number | null
	// A number format code; null links it to the source again.
	readonly format?: string | null
	// null removes it.
	readonly title?: string | null
	readonly visible?: boolean
	readonly gridlines?: boolean
}

export type SheetChartEdit =
	| { readonly kind: "type"; readonly plot: number; readonly type: SheetChartType; readonly grouping?: ChartGrouping }
	// "" shows the automatic title; null removes it.
	| { readonly kind: "title"; readonly text: string | null }
	| { readonly kind: "legend"; readonly position: ChartLegendPosition | null }
	// plot null: every plot. labels null: hidden.
	| { readonly kind: "labels"; readonly plot: number | null; readonly labels: ChartLabels | null }
	| { readonly kind: "axis"; readonly axis: number; readonly patch: ChartAxisPatch }
	// Ranges as typed (with or without "="); a name is a reference when it starts with "=", else the series' own text.
	| {
			readonly kind: "series.add"
			readonly plot: number
			readonly name: string | null
			readonly categories: string | null
			readonly values: string
	  }
	// `series`: the series' place among the chart's series; `id`, when given, its c:idx as the editor read it. A series
	// at that place with another c:idx is not the one meant: the c:idx then names it (an edit sent before the editor saw
	// the last one acts on the series it was meant for, or refuses once that series is gone).
	| { readonly kind: "series.remove"; readonly series: number; readonly id?: number }
	| { readonly kind: "series.move"; readonly series: number; readonly to: number; readonly id?: number }
	| {
			readonly kind: "series.set"
			readonly series: number
			readonly id?: number
			readonly name?: string | null
			readonly categories?: string | null
			readonly values?: string
	  }
	| { readonly kind: "series.format"; readonly series: number; readonly id?: number; readonly format: ChartSeriesFormatPatch }
	// The series' first trendline set (or one added); null removes them all.
	| { readonly kind: "series.trendline"; readonly series: number; readonly id?: number; readonly trendline: ChartTrendlinePatch | null }
	// The series' error bars along the value axis (y of a scatter series) set; null removes them.
	| { readonly kind: "series.errorBars"; readonly series: number; readonly id?: number; readonly errorBars: ChartErrorBarsPatch | null }
	// A built-in chart style (1-48): its colours replace the series' own.
	| { readonly kind: "style"; readonly style: number }

type ChartEditRefusal = "chartUnsupported" | "chartValue" | "formula" | "tooLarge"

// Why an edit cannot be made (SheetRefusal detail).
export class ChartEditRefused extends Error {
	readonly reason: ChartEditRefusal

	constructor(reason: ChartEditRefusal, detail: string) {
		super(detail)
		this.reason = reason
	}
}

function refuse(detail: string, reason: ChartEditRefusal = "chartUnsupported"): never {
	throw new ChartEditRefused(reason, detail)
}

// What an edit needs from the workbook: a series formula as stored (qualified, absolute, without "="), null when the
// text names no cells; and whether a range holds numbers only (categories are then a numRef, as Excel makes them).
export interface ChartFormulaHost {
	reference(text: string): string | null
	numeric(formula: string): boolean
}

// Extensions this editor keeps with the element they are in (they say nothing an edit here makes untrue): series
// ids (c16 uniqueId), data label extras (c15), the display of #N/A (c16r3), the c14 style.
const SAFE_EXTENSIONS: ReadonlySet<string> = new Set([
	"{C3380CC4-5D6E-409C-BE32-E72D297353CC}",
	"{CE6537A1-D6FC-4F65-9D91-7224C49458BB}",
	"{56B9EC1D-385E-4148-901F-78D8002777C0}",
	"{781A3756-C4B2-4CAC-9D66-4F8BD8637D16}"
])

// Schema order of the containers edits write into (dml-chart.xsd).
const ORDER: Readonly<Record<string, readonly string[]>> = {
	chart: [
		"title",
		"autoTitleDeleted",
		"pivotFmts",
		"view3D",
		"floor",
		"sideWall",
		"backWall",
		"plotArea",
		"legend",
		"plotVisOnly",
		"dispBlanksAs",
		"showDLblsOverMax",
		"extLst"
	],
	plotArea: [
		"layout",
		"areaChart",
		"area3DChart",
		"lineChart",
		"line3DChart",
		"stockChart",
		"radarChart",
		"scatterChart",
		"pieChart",
		"pie3DChart",
		"doughnutChart",
		"barChart",
		"bar3DChart",
		"ofPieChart",
		"surfaceChart",
		"surface3DChart",
		"bubbleChart",
		"valAx",
		"catAx",
		"dateAx",
		"serAx",
		"dTable",
		"spPr",
		"extLst"
	],
	title: ["tx", "layout", "overlay", "spPr", "txPr", "extLst"],
	legend: ["legendPos", "legendEntry", "layout", "overlay", "spPr", "txPr", "extLst"],
	scaling: ["logBase", "orientation", "max", "min", "extLst"],
	dLbls: [
		"dLbl",
		"delete",
		"numFmt",
		"spPr",
		"txPr",
		"dLblPos",
		"showLegendKey",
		"showVal",
		"showCatName",
		"showSerName",
		"showPercent",
		"showBubbleSize",
		"separator",
		"showLeaderLines",
		"leaderLines",
		"extLst"
	],
	catAx: [
		"axId",
		"scaling",
		"delete",
		"axPos",
		"majorGridlines",
		"minorGridlines",
		"title",
		"numFmt",
		"majorTickMark",
		"minorTickMark",
		"tickLblPos",
		"spPr",
		"txPr",
		"crossAx",
		"crosses",
		"crossesAt",
		"auto",
		"lblAlgn",
		"lblOffset",
		"tickLblSkip",
		"tickMarkSkip",
		"noMultiLvlLbl",
		"extLst"
	],
	valAx: [
		"axId",
		"scaling",
		"delete",
		"axPos",
		"majorGridlines",
		"minorGridlines",
		"title",
		"numFmt",
		"majorTickMark",
		"minorTickMark",
		"tickLblPos",
		"spPr",
		"txPr",
		"crossAx",
		"crosses",
		"crossesAt",
		"crossBetween",
		"majorUnit",
		"minorUnit",
		"dispUnits",
		"extLst"
	],
	dateAx: [
		"axId",
		"scaling",
		"delete",
		"axPos",
		"majorGridlines",
		"minorGridlines",
		"title",
		"numFmt",
		"majorTickMark",
		"minorTickMark",
		"tickLblPos",
		"spPr",
		"txPr",
		"crossAx",
		"crosses",
		"crossesAt",
		"auto",
		"lblOffset",
		"baseTimeUnit",
		"majorUnit",
		"majorTimeUnit",
		"minorUnit",
		"minorTimeUnit",
		"extLst"
	],
	serAx: [
		"axId",
		"scaling",
		"delete",
		"axPos",
		"majorGridlines",
		"minorGridlines",
		"title",
		"numFmt",
		"majorTickMark",
		"minorTickMark",
		"tickLblPos",
		"spPr",
		"txPr",
		"crossAx",
		"crosses",
		"crossesAt",
		"tickLblSkip",
		"tickMarkSkip",
		"extLst"
	],
	barChart: ["barDir", "grouping", "varyColors", "ser", "dLbls", "gapWidth", "overlap", "serLines", "axId", "extLst"],
	bar3DChart: ["barDir", "grouping", "varyColors", "ser", "dLbls", "gapWidth", "gapDepth", "shape", "axId", "extLst"],
	lineChart: ["grouping", "varyColors", "ser", "dLbls", "dropLines", "hiLowLines", "upDownBars", "marker", "smooth", "axId", "extLst"],
	line3DChart: ["grouping", "varyColors", "ser", "dLbls", "dropLines", "gapDepth", "axId", "extLst"],
	areaChart: ["grouping", "varyColors", "ser", "dLbls", "dropLines", "axId", "extLst"],
	area3DChart: ["grouping", "varyColors", "ser", "dLbls", "dropLines", "gapDepth", "axId", "extLst"],
	pieChart: ["varyColors", "ser", "dLbls", "firstSliceAng", "extLst"],
	pie3DChart: ["varyColors", "ser", "dLbls", "extLst"],
	ofPieChart: [
		"ofPieType",
		"varyColors",
		"ser",
		"dLbls",
		"gapWidth",
		"splitType",
		"splitPos",
		"custSplit",
		"secondPieSize",
		"serLines",
		"extLst"
	],
	doughnutChart: ["varyColors", "ser", "dLbls", "firstSliceAng", "holeSize", "extLst"],
	scatterChart: ["scatterStyle", "varyColors", "ser", "dLbls", "axId", "extLst"],
	radarChart: ["radarStyle", "varyColors", "ser", "dLbls", "axId", "extLst"]
}

// Series children by plot element (CT_BarSer, CT_LineSer...).
const SERIES_ORDER: Readonly<Record<string, readonly string[]>> = {
	bar: [
		"idx",
		"order",
		"tx",
		"spPr",
		"invertIfNegative",
		"pictureOptions",
		"dPt",
		"dLbls",
		"trendline",
		"errBars",
		"cat",
		"val",
		"shape",
		"extLst"
	],
	line: ["idx", "order", "tx", "spPr", "marker", "dPt", "dLbls", "trendline", "errBars", "cat", "val", "smooth", "extLst"],
	area: ["idx", "order", "tx", "spPr", "pictureOptions", "dPt", "dLbls", "trendline", "errBars", "cat", "val", "extLst"],
	pie: ["idx", "order", "tx", "spPr", "explosion", "dPt", "dLbls", "cat", "val", "extLst"],
	scatter: ["idx", "order", "tx", "spPr", "marker", "dPt", "dLbls", "trendline", "errBars", "xVal", "yVal", "smooth", "extLst"],
	radar: ["idx", "order", "tx", "spPr", "marker", "dPt", "dLbls", "cat", "val", "extLst"]
}

type SeriesKind = "bar" | "line" | "area" | "pie" | "scatter" | "radar"

const SERIES_KIND: Readonly<Record<string, SeriesKind>> = {
	barChart: "bar",
	bar3DChart: "bar",
	lineChart: "line",
	line3DChart: "line",
	areaChart: "area",
	area3DChart: "area",
	pieChart: "pie",
	pie3DChart: "pie",
	ofPieChart: "pie",
	doughnutChart: "pie",
	scatterChart: "scatter",
	radarChart: "radar"
}

const TARGET_ELEMENT: Readonly<Record<SheetChartType, string>> = {
	column: "barChart",
	bar: "barChart",
	line: "lineChart",
	area: "areaChart",
	pie: "pieChart",
	doughnut: "doughnutChart",
	scatter: "scatterChart",
	radar: "radarChart"
}

// Where data labels may sit (ST_DLblPos), by plot (Excel's "Label Position" choices; others make Excel repair the file:
// of the 3-D plots only pies take one, [MS-OI29500] 2.1.1456).
export function labelPositions(type: ChartType, grouping: ChartGrouping | null, threeD = false): readonly ChartLabelPosition[] {
	if (threeD && type !== "pie") return []

	switch (type) {
		case "column":
		case "bar":
			return grouping === "clustered" ? ["ctr", "inEnd", "inBase", "outEnd"] : ["ctr", "inEnd", "inBase"]
		case "line":
		case "scatter":
			return ["ctr", "l", "r", "t", "b"]
		case "pie":
			return ["bestFit", "ctr", "inEnd", "outEnd"]
		default:
			return []
	}
}

interface Context {
	readonly document: XmlDocument
	readonly reader: DrawingReader
	readonly editor: XmlEditor
	// The chart namespace's prefix with its colon ("c:"), and DrawingML main's URI for rich text.
	readonly c: string
	readonly main: string
	readonly host: ChartFormulaHost
}

function raw(context: Context, node: number): string {
	return decodeUtf8(context.document.raw(node))
}

function children(context: Context, node: number): number[] {
	const out: number[] = []
	const document = context.document

	for (let child = node < 0 ? -1 : document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		out.push(child)

	return out
}

function chartChild(context: Context, node: number, local: string): number {
	return context.reader.child(node, D.C, local)
}

// Refuses when the element's own extension list holds an extension not known to be safe to keep.
function checkExtensions(context: Context, node: number, what: string): void {
	const list = chartChild(context, node, "extLst")

	for (const ext of children(context, list)) {
		const uri = (context.reader.attr(ext, "uri") ?? "").toUpperCase()

		if (!SAFE_EXTENSIONS.has(uri)) refuse(`${what} extension ${uri}`)
	}
}

// Writes `markup` as the `local` child of `parent` (replacing one there), in schema order; null removes it.
function setChild(context: Context, parent: number, order: readonly string[], local: string, markup: string | null): void {
	const existing = chartChild(context, parent, local)

	if (existing >= 0) {
		if (markup === null) context.editor.remove(existing)
		else context.editor.replace(existing, markup)

		return
	}

	if (markup === null) return

	insertChild(context, parent, order, local, markup)
}

function insertChild(context: Context, parent: number, order: readonly string[], local: string, markup: string): void {
	const rank = order.indexOf(local)

	for (const child of children(context, parent)) {
		if (context.reader.group(child) !== D.C) continue

		const childRank = order.indexOf(context.reader.local(child))

		if (childRank > rank) {
			context.editor.insertBefore(child, markup)

			return
		}
	}

	context.editor.append(parent, markup)
}

function valElement(context: Context, local: string, value: string | number): string {
	return `<${context.c}${local} val="${escapeAttribute(String(value))}"/>`
}

// Rich text for a title (§21.2.2.156): one paragraph per line, the run properties of the text it replaces kept.
function richMarkup(context: Context, text: string, previous: number): string {
	const reader = context.reader
	const rich = reader.child(reader.child(previous, D.C, "tx"), D.C, "rich")
	const bodyPr = reader.child(rich, D.A, "bodyPr")
	const lstStyle = reader.child(rich, D.A, "lstStyle")
	const paragraph = reader.child(rich, D.A, "p")
	const pPr = reader.child(paragraph, D.A, "pPr")
	const run = reader.child(paragraph, D.A, "r")
	const rPr = reader.child(run >= 0 ? run : reader.child(paragraph, D.A, "fld"), D.A, "rPr")
	const head = `${bodyPr >= 0 ? raw(context, bodyPr) : "<a:bodyPr/>"}${lstStyle >= 0 ? raw(context, lstStyle) : "<a:lstStyle/>"}`
	const paragraphProperties = pPr >= 0 ? raw(context, pPr) : "<a:pPr><a:defRPr/></a:pPr>"
	const runProperties = rPr >= 0 ? raw(context, rPr) : '<a:rPr lang="en-US"/>'
	const paragraphs = text
		.split(/\r\n|\r|\n/)
		.map(line => `<a:p>${paragraphProperties}<a:r>${runProperties}<a:t>${escapeText(line)}</a:t></a:r></a:p>`)
		.join("")

	// Inside the copied properties "a" is the source's own prefix only when it was bound so: rich text written here
	// declares it on c:rich.
	return `<${context.c}tx><${context.c}rich xmlns:a="${context.main}">${head}${paragraphs}</${context.c}rich></${context.c}tx>`
}

function checkText(text: string): void {
	if (text.length > 1024) refuse("title", "tooLarge")
	if (unwritableText(text)) refuse("title text")
}

// A title (chart or axis) with `text`; "" an automatic one (no text of its own).
function titleMarkup(context: Context, node: number, text: string): string {
	const order = ORDER["title"] ?? []

	if (node < 0) {
		return `<${context.c}title>${text === "" ? "" : richMarkup(context, text, -1)}${valElement(context, "overlay", 0)}</${context.c}title>`
	}

	checkExtensions(context, node, "title")

	let out = text === "" ? "" : richMarkup(context, text, node)

	for (const child of children(context, node)) {
		const local = context.reader.local(child)

		if (context.reader.group(child) === D.C && local === "tx") continue
		if (order.includes(local) || context.reader.group(child) !== D.C) out += raw(context, child)
	}

	return `${startTag(context, node)}${out}</${context.document.name(node)}>`
}

// An element's start tag as written (its attributes and declarations kept), made a non-empty one.
function startTag(context: Context, node: number): string {
	const document = context.document
	const tag = decodeUtf8(document.bytes.subarray(document.start(node), document.openEnd(node)))

	return tag.endsWith("/>") ? `${tag.slice(0, -2)}>` : tag
}

function editTitle(context: Context, chart: number, text: string | null): void {
	const order = ORDER["chart"] ?? []
	const title = chartChild(context, chart, "title")

	if (text === null) {
		setChild(context, chart, order, "title", null)
		setChild(context, chart, order, "autoTitleDeleted", valElement(context, "autoTitleDeleted", 1))

		return
	}

	checkText(text)
	setChild(context, chart, order, "title", titleMarkup(context, title, text))
	setChild(context, chart, order, "autoTitleDeleted", valElement(context, "autoTitleDeleted", 0))
}

function editLegend(context: Context, chart: number, position: ChartLegendPosition | null): void {
	const order = ORDER["chart"] ?? []
	const legend = chartChild(context, chart, "legend")

	if (position === null) {
		setChild(context, chart, order, "legend", null)

		return
	}

	if (legend < 0) {
		setChild(
			context,
			chart,
			order,
			"legend",
			`<${context.c}legend>${valElement(context, "legendPos", position)}${valElement(context, "overlay", 0)}</${context.c}legend>`
		)

		return
	}

	checkExtensions(context, legend, "legend")
	setChild(context, legend, ORDER["legend"] ?? [], "legendPos", valElement(context, "legendPos", position))
}

// The c:dLbls when it holds settings of its own: one that only deletes the labels has none (CT_DLbls is a choice).
function ownLabels(context: Context, node: number): number {
	return chartChild(context, node, "delete") >= 0 ? -1 : node
}

function showsLabels(context: Context, node: number): boolean {
	return ["showLegendKey", "showVal", "showCatName", "showSerName", "showPercent", "showBubbleSize"].some(local => {
		const flag = chartChild(context, node, local)

		return flag >= 0 && context.reader.bool(flag, "val", true)
	})
}

// Data labels (CT_DLbls) showing what `labels` asks, the labels of single points, their number format, shape and text
// properties, legend key, separator and leader lines kept. New labels of a series take all but the single points' from
// the plot's (`plotLabels`), which they stand in for.
function labelsMarkup(
	context: Context,
	node: number,
	labels: ChartLabels,
	pie: boolean,
	positioned: boolean,
	plotLabels: number = -1
): string {
	let kept = ""

	if (node >= 0) {
		checkExtensions(context, node, "data labels")

		for (const child of context.reader.children(node, D.C, "dLbl"))
			kept += positioned ? raw(context, child) : withoutPositions(context, child)
	}

	const own = ownLabels(context, node)
	const source = own >= 0 ? own : ownLabels(context, plotLabels)

	for (const local of ["numFmt", "spPr", "txPr"]) kept += keptChildren(context, source, local)

	const position = labels.position === null || !positioned ? "" : valElement(context, "dLblPos", labels.position)
	const flags =
		(keptChildren(context, source, "showLegendKey") || valElement(context, "showLegendKey", 0)) +
		valElement(context, "showVal", labels.value ? 1 : 0) +
		valElement(context, "showCatName", labels.category ? 1 : 0) +
		valElement(context, "showSerName", labels.series ? 1 : 0) +
		valElement(context, "showPercent", pie && labels.percent ? 1 : 0) +
		valElement(context, "showBubbleSize", 0)
	// Labels already shown without c:showLeaderLines have none: only a pie's new labels get them.
	const leader =
		keptChildren(context, source, "showLeaderLines") ||
		(pie && !showsLabels(context, source) ? valElement(context, "showLeaderLines", 1) : "")

	return (
		`<${context.c}dLbls>${kept}${position}${flags}${keptChildren(context, source, "separator")}${leader}` +
		`${keptChildren(context, source, "leaderLines")}${keptChildren(context, node, "extLst")}</${context.c}dLbls>`
	)
}

function hiddenLabelsMarkup(context: Context): string {
	return `<${context.c}dLbls>${
		valElement(context, "showLegendKey", 0) +
		valElement(context, "showVal", 0) +
		valElement(context, "showCatName", 0) +
		valElement(context, "showSerName", 0) +
		valElement(context, "showPercent", 0) +
		valElement(context, "showBubbleSize", 0)
	}</${context.c}dLbls>`
}

function plotType(context: Context, plot: number): { type: ChartType; grouping: ChartGrouping | null } {
	const element = context.reader.local(plot)
	const grouping = val(context.reader, plot, "grouping") as ChartGrouping | undefined
	const kind = SERIES_KIND[element]
	const type: ChartType =
		kind === "bar"
			? val(context.reader, plot, "barDir") === "bar"
				? "bar"
				: "column"
			: kind === "pie"
				? element === "doughnutChart"
					? "doughnut"
					: "pie"
				: kind === undefined
					? "other"
					: kind

	return {
		type,
		grouping: grouping ?? (type === "column" || type === "bar" ? "clustered" : type === "line" || type === "area" ? "standard" : null)
	}
}

function editLabels(context: Context, plots: readonly number[], labels: ChartLabels | null): void {
	for (const plot of plots) {
		const element = context.reader.local(plot)
		const order = ORDER[element]
		const seriesOrder = SERIES_ORDER[SERIES_KIND[element] ?? ""]

		if (order === undefined || seriesOrder === undefined) refuse(`labels on ${element}`)

		const { type, grouping } = plotType(context, plot)

		const pie = type === "pie" || type === "doughnut"
		// A 3-D plot other than a pie takes no position. One asked for is left out rather than refused: a chart may hold
		// one already, and the editor sends it back with every other change to the labels.
		const positioned = !element.includes("3D") || type === "pie"

		if (positioned && labels !== null && labels.position !== null && !labelPositions(type, grouping).includes(labels.position))
			refuse("label position")

		const own = chartChild(context, plot, "dLbls")

		for (const series of context.reader.children(plot, D.C, "ser")) {
			checkExtensions(context, series, "series")

			const existing = chartChild(context, series, "dLbls")

			setChild(
				context,
				series,
				seriesOrder,
				"dLbls",
				labels === null ? null : labelsMarkup(context, existing, labels, pie, positioned, own)
			)
		}

		setChild(
			context,
			plot,
			order,
			"dLbls",
			labels === null ? (own < 0 ? null : hiddenLabelsMarkup(context)) : labelsMarkup(context, own, labels, pie, positioned)
		)
	}
}

function checkNumber(value: number | null | undefined, what: string): void {
	if (value !== null && value !== undefined && !Number.isFinite(value)) refuse(what, "chartValue")
}

function editAxis(context: Context, axis: number, patch: ChartAxisPatch): void {
	const reader = context.reader
	const local = reader.local(axis)
	const order = ORDER[local] ?? []
	const kind = AXIS_ELEMENTS.get(local)
	const scaled = kind === "val" || kind === "date"

	checkExtensions(context, axis, "axis")

	if (!scaled && (patch.min !== undefined || patch.max !== undefined || patch.major !== undefined || patch.minor !== undefined))
		refuse("category axis bounds")

	checkNumber(patch.min, "axis minimum")
	checkNumber(patch.max, "axis maximum")
	checkNumber(patch.major, "axis unit")
	checkNumber(patch.minor, "axis unit")

	for (const unit of [patch.major, patch.minor]) if (unit !== undefined && unit !== null && unit <= 0) refuse("axis unit", "chartValue")

	if (patch.min !== undefined || patch.max !== undefined) {
		const scaling = chartChild(context, axis, "scaling")
		const scalingOrder = ORDER["scaling"] ?? []
		const min =
			patch.min === undefined ? (reader.child(scaling, D.C, "min") >= 0 ? Number(val(reader, scaling, "min")) : null) : patch.min
		const max =
			patch.max === undefined ? (reader.child(scaling, D.C, "max") >= 0 ? Number(val(reader, scaling, "max")) : null) : patch.max

		if (min !== null && max !== null && !(min < max)) refuse("axis bounds", "chartValue")
		if (scaling < 0) refuse("axis scaling")

		checkExtensions(context, scaling, "axis scaling")

		if (patch.max !== undefined)
			setChild(context, scaling, scalingOrder, "max", patch.max === null ? null : valElement(context, "max", patch.max))
		if (patch.min !== undefined)
			setChild(context, scaling, scalingOrder, "min", patch.min === null ? null : valElement(context, "min", patch.min))
	}

	if (patch.major !== undefined)
		setChild(context, axis, order, "majorUnit", patch.major === null ? null : valElement(context, "majorUnit", patch.major))
	if (patch.minor !== undefined)
		setChild(context, axis, order, "minorUnit", patch.minor === null ? null : valElement(context, "minorUnit", patch.minor))

	if (patch.format !== undefined) {
		if (patch.format !== null && numFmtProblem(patch.format) !== null) refuse("number format", "formula")

		setChild(
			context,
			axis,
			order,
			"numFmt",
			patch.format === null
				? `<${context.c}numFmt formatCode="General" sourceLinked="1"/>`
				: `<${context.c}numFmt formatCode="${escapeAttribute(patch.format)}" sourceLinked="0"/>`
		)
	}

	if (patch.title !== undefined) {
		if (patch.title !== null) checkText(patch.title)

		setChild(
			context,
			axis,
			order,
			"title",
			patch.title === null || patch.title === "" ? null : titleMarkup(context, chartChild(context, axis, "title"), patch.title)
		)
	}

	if (patch.visible !== undefined) setChild(context, axis, order, "delete", valElement(context, "delete", patch.visible ? 0 : 1))
	if (patch.gridlines !== undefined)
		setChild(
			context,
			axis,
			order,
			"majorGridlines",
			patch.gridlines
				? chartChild(context, axis, "majorGridlines") >= 0
					? raw(context, chartChild(context, axis, "majorGridlines"))
					: `<${context.c}majorGridlines/>`
				: null
		)
}

// --- Series ---

function seriesNodes(context: Context, plots: readonly number[]): { plot: number; series: number }[] {
	return plots.flatMap(plot => context.reader.children(plot, D.C, "ser").map(series => ({ plot, series })))
}

// The highest c:idx or c:order of the plots' series, the series an extension holds included (the c15 filtered
// series Excel keeps when a series is unticked in the chart filter): both are unique in a chart (§21.2.2.84,
// §21.2.2.128). -1 for none.
function highestOfSeries(context: Context, plots: readonly number[], local: "idx" | "order"): number {
	const reader = context.reader
	const document = context.document
	let highest = -1

	for (const plot of plots) {
		const end = document.end(plot)

		for (let node = plot + 1; node < document.count && document.start(node) < end; node++) {
			if (document.kind(node) !== NodeKind.Element || !reader.is(node, D.C, local)) continue

			const parent = document.parent(node)

			if (parent >= 0 && reader.local(parent) === "ser") highest = Math.max(highest, reader.number(node, "val", -1))
		}
	}

	return highest
}

function seriesOf(
	context: Context,
	all: readonly { plot: number; series: number }[],
	edit: { readonly series: number; readonly id?: number }
): { plot: number; series: number } {
	const { id } = edit
	const at = all[edit.series]
	const named = (entry: { series: number }): boolean => context.reader.number(chartChild(context, entry.series, "idx"), "val", -1) === id
	const found = id === undefined || (at !== undefined && named(at)) ? at : all.find(named)

	return found ?? refuse("series")
}

function formulaMarkup(context: Context, element: "strRef" | "numRef", formula: string): string {
	return `<${context.c}${element}><${context.c}f>${escapeText(formula)}</${context.c}f></${context.c}${element}>`
}

function nameMarkup(context: Context, text: string): string {
	// As in Excel's Edit Series dialog: "=" starts a reference, anything else is the name itself.
	if (text.trimStart().startsWith("="))
		return `<${context.c}tx>${formulaMarkup(context, "strRef", reference(context, text))}</${context.c}tx>`

	checkText(text)

	return `<${context.c}tx><${context.c}v>${escapeText(text)}</${context.c}v></${context.c}tx>`
}

function reference(context: Context, text: string): string {
	const formula = context.host.reference(text)

	if (formula === null) refuse("series range", "formula")

	return formula
}

function categoriesMarkup(context: Context, local: "cat" | "xVal", text: string): string {
	const formula = reference(context, text)

	return `<${context.c}${local}>${formulaMarkup(context, context.host.numeric(formula) ? "numRef" : "strRef", formula)}</${context.c}${local}>`
}

function valuesMarkup(context: Context, local: "val" | "yVal", text: string): string {
	return `<${context.c}${local}>${formulaMarkup(context, "numRef", reference(context, text))}</${context.c}${local}>`
}

function editSeries(context: Context, plot: number, series: number, edit: Extract<SheetChartEdit, { kind: "series.set" }>): void {
	const element = context.reader.local(plot)
	const kind = SERIES_KIND[element]
	const order = SERIES_ORDER[kind ?? ""]

	if (kind === undefined || order === undefined) refuse(`series of ${element}`)

	checkExtensions(context, series, "series")

	const scatter = kind === "scatter"

	if (edit.name !== undefined) setChild(context, series, order, "tx", edit.name === null ? null : nameMarkup(context, edit.name))
	if (edit.categories !== undefined) {
		const local = scatter ? "xVal" : "cat"

		setChild(context, series, order, local, edit.categories === null ? null : categoriesMarkup(context, local, edit.categories))
	}

	if (edit.values !== undefined) {
		const local = scatter ? "yVal" : "val"

		setChild(context, series, order, local, valuesMarkup(context, local, edit.values))
	}
}

function addSeries(context: Context, plots: readonly number[], plot: number, edit: Extract<SheetChartEdit, { kind: "series.add" }>): void {
	const element = context.reader.local(plot)
	const kind = SERIES_KIND[element]
	const order = ORDER[element]

	if (kind === undefined || order === undefined) refuse(`series of ${element}`)

	const all = seriesNodes(context, plots)

	if (all.length >= 255) refuse("series", "tooLarge")

	const idx = highestOfSeries(context, plots, "idx") + 1
	const next = highestOfSeries(context, plots, "order") + 1
	const scatter = kind === "scatter"
	let markup = valElement(context, "idx", idx) + valElement(context, "order", next)

	if (edit.name !== null) markup += nameMarkup(context, edit.name)
	if (kind === "bar") markup += valElement(context, "invertIfNegative", 0)
	if (edit.categories !== null) markup += categoriesMarkup(context, scatter ? "xVal" : "cat", edit.categories)

	markup += valuesMarkup(context, scatter ? "yVal" : "val", edit.values)

	if (kind === "line" || kind === "scatter") markup += valElement(context, "smooth", 0)

	const last = context.reader.children(plot, D.C, "ser").at(-1)
	const series = `<${context.c}ser>${markup}</${context.c}ser>`

	if (last !== undefined) context.editor.insertAfter(last, series)
	else insertChild(context, plot, order, "ser", series)
}

// An element's markup with its `local` child's value set, as written when it has none.
function withVal(context: Context, element: number, local: string, value: number): string {
	const document = context.document
	const node = chartChild(context, element, local)
	const bytes = document.raw(element)

	if (node < 0) return decodeUtf8(bytes)

	const start = document.start(element)
	const before = decodeUtf8(bytes.subarray(0, document.start(node) - start))
	const after = decodeUtf8(bytes.subarray(document.end(node) - start))

	return `${before}${valElement(context, local, value)}${after}`
}

// The plot's series in their new order.
function moveSeries(context: Context, plot: number, from: number, to: number): readonly number[] {
	const list = context.reader.children(plot, D.C, "ser")

	if (to < 0 || to >= list.length) refuse("series position")

	const moved = list.slice()
	const [taken] = moved.splice(from, 1)

	if (taken === undefined) refuse("series position")

	moved.splice(to, 0, taken)

	const orders = list.map(series => Number(val(context.reader, series, "order") ?? 0)).sort((a, b) => a - b)

	list.forEach((slot, position) => {
		const series = moved[position]

		if (series !== undefined) context.editor.replace(slot, withVal(context, series, "order", orders[position] ?? position))
	})

	return moved
}

// --- Legend entries ---

// A series as the legend lists it: its node and its trendlines', -1 for what an edit adds.
interface LegendSeries {
	readonly node: number
	readonly trendlines: readonly number[]
}

function legendSeries(context: Context, plot: number): readonly LegendSeries[] {
	const reader = context.reader

	return reader
		.children(plot, D.C, "ser")
		.map((node, position) => {
			const idx = reader.number(chartChild(context, node, "idx"), "val", position)

			return {
				node,
				order: reader.number(chartChild(context, node, "order"), "val", idx),
				trendlines: reader.children(node, D.C, "trendline")
			}
		})
		.sort((a, b) => a.order - b.order)
}

// Whether the legend names a plot's points or value bands rather than its `count` series.
function listsPoints(context: Context, plot: number, count: number): boolean {
	const element = context.reader.local(plot)
	const kind = SERIES_KIND[element]

	if (kind === "pie" || element === "surfaceChart" || element === "surface3DChart") return true
	if (count !== 1 || (kind !== "bar" && element !== "bubbleChart")) return false

	const vary = chartChild(context, plot, "varyColors")

	return vary >= 0 && context.reader.bool(vary, "val", true)
}

// A c:legendEntry names its entry by place: the series, plot by plot, each plot's by c:order, then the trendlines. With
// `plot`'s series changed by `change`, every entry follows what it names and goes with it. Entries that name points stay
// as written; all go when the legend turns from points to series or back, as they name nothing it lists any more.
// `toPoints`: whether the legend names `plot`'s points once changed, when its kind changes with it.
function renumberLegend(
	context: Context,
	chart: number,
	plots: readonly number[],
	plot: number,
	change: (series: readonly LegendSeries[]) => readonly LegendSeries[],
	toPoints?: boolean
): void {
	const reader = context.reader
	const entries = reader.children(chartChild(context, chart, "legend"), D.C, "legendEntry")

	if (entries.length === 0) return

	const before = plots.map(node => ({ plot: node, series: legendSeries(context, node) }))
	const after = before.map(entry => (entry.plot === plot ? { plot, series: change(entry.series) } : entry))
	const nodesIn = (lists: typeof before): number[] => {
		const series = lists.flatMap(entry => entry.series)

		return [...series.map(entry => entry.node), ...series.flatMap(entry => entry.trendlines)]
	}
	const points = before.some(entry => listsPoints(context, entry.plot, entry.series.length))
	const pointsAfter = after.some(entry =>
		entry.plot === plot && toPoints !== undefined ? toPoints : listsPoints(context, entry.plot, entry.series.length)
	)
	const switched = points !== pointsAfter

	if (points && !switched) return

	const was = nodesIn(before)
	const now = nodesIn(after)
	const kept: { place: number; markup: string }[] = []

	for (const entry of switched ? [] : entries) {
		const place = reader.number(chartChild(context, entry, "idx"), "val", -1)
		const node = was[place]
		// One past the last entry stays past it.
		const next = node !== undefined ? now.indexOf(node) : place < 0 ? place : place + now.length - was.length

		if (node === undefined || next >= 0)
			kept.push({ place: next, markup: next < 0 ? raw(context, entry) : withVal(context, entry, "idx", next) })
	}

	kept.sort((a, b) => a.place - b.place)
	entries.forEach((entry, slot) => {
		const next = kept[slot]

		if (next === undefined) context.editor.remove(entry)
		else context.editor.replace(entry, next.markup)
	})
}

// --- Series look ---

// a:spPr and a:ln children by slot (CT_ShapeProperties, CT_LineProperties), the fill choice one slot.
const SHAPE_ORDER: readonly string[] = ["xfrm", "custGeom", "prstGeom", "fill", "ln", "effectLst", "effectDag", "scene3d", "sp3d", "extLst"]
const LINE_ORDER: readonly string[] = ["fill", "dash", "join", "headEnd", "tailEnd", "extLst"]
const MARKER_ORDER: readonly string[] = ["symbol", "size", "spPr", "extLst"]
const TRENDLINE_ORDER: readonly string[] = [
	"name",
	"spPr",
	"trendlineType",
	"order",
	"period",
	"forward",
	"backward",
	"intercept",
	"dispRSqr",
	"dispEq",
	"trendlineLbl",
	"extLst"
]
const ERROR_BARS_ORDER: readonly string[] = ["errDir", "errBarType", "errValType", "noEndCap", "plus", "minus", "val", "spPr", "extLst"]
const ERROR_TYPES: ReadonlySet<string> = new Set(["both", "plus", "minus"])

interface LinePatch {
	readonly color?: string | null
	readonly dash?: ChartLineDash | "none" | null
	readonly width?: number | null
}

// The DrawingML main prefix (with its colon) to write at `node`, and the declaration it needs there when the part
// binds none.
function mainPrefix(context: Context, node: number): { readonly a: string; readonly declaration: string } {
	const namespaces = context.reader.namespaces
	const bound = namespaces.prefixFor(node, context.main)

	if (bound !== undefined) return { a: bound === "" ? "" : `${bound}:`, declaration: "" }

	const scope = namespaces.inScope(node)
	let prefix = "a"

	for (let n = 0; scope.has(prefix); n++) prefix = `a${String(n)}`

	return { a: `${prefix}:`, declaration: ` xmlns:${prefix}="${escapeAttribute(context.main)}"` }
}

function slotOf(local: string, line: boolean): string {
	if (FILL_ELEMENTS.has(local)) return "fill"
	if (line && (local === "prstDash" || local === "custDash")) return "dash"
	if (line && (local === "round" || local === "bevel" || local === "miter")) return "join"

	return local
}

// An element's children as written, by slot; anything the schema does not put there refuses.
function slots(context: Context, node: number, group: D, order: readonly string[], line: boolean, what: string): Map<string, string> {
	const out = new Map<string, string>()

	for (const child of children(context, node)) {
		const slot = slotOf(context.reader.local(child), line)

		if (context.reader.group(child) !== group || !order.includes(slot)) refuse(what)

		out.set(slot, (out.get(slot) ?? "") + raw(context, child))
	}

	return out
}

function ordered(order: readonly string[], parts: ReadonlyMap<string, string>): string {
	let out = ""

	for (const slot of order) out += parts.get(slot) ?? ""

	return out
}

function solidFill(a: string, rgb: string): string {
	return `<${a}solidFill><${a}srgbClr val="${rgb.toUpperCase()}"/></${a}solidFill>`
}

function isNoFill(context: Context, owner: number): boolean {
	const fill = fillOf(context.reader, owner)

	return fill >= 0 && context.reader.local(fill) === "noFill"
}

// An a:ln with `patch` applied; null when nothing is left. A line set to none stays so when only its colour changes
// (a series of markers only takes the colour on its markers).
function lineMarkup(context: Context, ln: number, a: string, patch: LinePatch): string | null {
	const parts = ln < 0 ? new Map<string, string>() : slots(context, ln, D.A, LINE_ORDER, true, "line")
	let hidden = isNoFill(context, ln)

	if (patch.dash !== undefined) {
		if (patch.dash === "none") {
			hidden = true
			parts.set("fill", `<${a}noFill/>`)
			parts.delete("dash")
		} else {
			if (hidden) parts.delete("fill")

			hidden = false

			if (patch.dash === null) parts.delete("dash")
			else parts.set("dash", `<${a}prstDash val="${patch.dash}"/>`)
		}
	}

	if (patch.color !== undefined && !hidden) {
		if (patch.color === null) parts.delete("fill")
		else parts.set("fill", solidFill(a, patch.color))
	}

	let attributes = ""

	for (const attribute of ln < 0 ? [] : context.document.attributes(ln))
		if (attribute.name !== "w" || patch.width === undefined) attributes += ` ${attribute.name}="${escapeAttribute(attribute.value)}"`

	if (patch.width !== undefined && patch.width !== null) attributes += ` w="${String(Math.round(patch.width * 12700))}"`

	const body = ordered(LINE_ORDER, parts)

	if (body === "" && attributes.trim() === "") return null

	const name = ln < 0 ? `${a}ln` : context.document.name(ln)

	return `<${name}${attributes}>${body}</${name}>`
}

// A c:spPr (in `owner`) with its fill and line changed: a fill of null removes the colour (`keepNone`: "no fill"
// stays). Null when nothing is left.
function shapeMarkup(
	context: Context,
	owner: number,
	spPr: number,
	fill: string | null | undefined,
	line: LinePatch | undefined,
	keepNone: boolean
): string | null {
	const { a, declaration } = mainPrefix(context, spPr >= 0 ? spPr : owner)
	const parts = spPr < 0 ? new Map<string, string>() : slots(context, spPr, D.A, SHAPE_ORDER, false, "shape properties")

	if (fill !== undefined) {
		if (fill !== null) parts.set("fill", solidFill(a, fill))
		else if (!(keepNone && isNoFill(context, spPr))) parts.delete("fill")
	}

	if (line !== undefined) {
		const markup = lineMarkup(context, context.reader.child(spPr, D.A, "ln"), a, line)

		if (markup === null) parts.delete("ln")
		else parts.set("ln", markup)
	}

	const body = ordered(SHAPE_ORDER, parts)

	if (body === "") return null

	const tag = spPr >= 0 ? startTag(context, spPr) : `<${context.c}spPr>`
	const name = spPr >= 0 ? context.document.name(spPr) : `${context.c}spPr`

	return `${declaration === "" ? tag : `${tag.slice(0, -1)}${declaration}>`}${body}</${name}>`
}

function markerMarkup(context: Context, series: number, patch: ChartSeriesFormatPatch, keepNone: boolean): string | null {
	const marker = chartChild(context, series, "marker")

	if (marker >= 0) checkExtensions(context, marker, "marker")

	const parts = marker < 0 ? new Map<string, string>() : slots(context, marker, D.C, MARKER_ORDER, false, "marker")

	if (patch.marker !== undefined) {
		if (patch.marker === null) parts.delete("symbol")
		else parts.set("symbol", valElement(context, "symbol", patch.marker))
	}

	if (patch.markerSize !== undefined) {
		if (patch.markerSize === null) parts.delete("size")
		else parts.set("size", valElement(context, "size", patch.markerSize))
	}

	if (patch.color !== undefined) {
		const markup = shapeMarkup(
			context,
			marker >= 0 ? marker : series,
			chartChild(context, marker, "spPr"),
			patch.color,
			{ color: patch.color },
			keepNone
		)

		if (markup === null) parts.delete("spPr")
		else parts.set("spPr", markup)
	}

	const body = ordered(MARKER_ORDER, parts)

	if (body === "") return null

	return marker >= 0
		? `${startTag(context, marker)}${body}</${context.document.name(marker)}>`
		: `<${context.c}marker>${body}</${context.c}marker>`
}

function checkFormat(patch: ChartSeriesFormatPatch): void {
	const { color, dash, width, marker, markerSize } = patch

	if (color !== undefined && color !== null && !RGB.test(color)) refuse("series colour", "chartValue")
	if (dash !== undefined && dash !== null && dash !== "none" && !LINE_DASHES.has(dash)) refuse("line dash", "chartValue")
	if (width !== undefined && width !== null && !(Number.isFinite(width) && width > 0 && width <= 1584)) refuse("line width", "chartValue")
	if (marker !== undefined && marker !== null && !MARKER_SYMBOLS.has(marker)) refuse("marker", "chartValue")
	if (markerSize !== undefined && markerSize !== null && !(Number.isInteger(markerSize) && markerSize >= 2 && markerSize <= 72))
		refuse("marker size", "chartValue")
}

// `reset`: the chart style's colours replace the series' own (a slice's colour included; lines and fills set to none
// stay so).
function editSeriesFormat(context: Context, plot: number, series: number, patch: ChartSeriesFormatPatch, reset: boolean): void {
	const element = context.reader.local(plot)
	const kind = SERIES_KIND[element]
	const order = SERIES_ORDER[kind ?? ""]

	if (kind === undefined || order === undefined) refuse(`series of ${element}`)

	checkExtensions(context, series, "series")
	checkFormat(patch)

	const filled = plotFilled(context.reader, plot)
	const lined = !filled && (kind === "line" || kind === "scatter" || kind === "radar")

	// Slices take their colours from the chart style (c:varyColors) or each point's own.
	if (patch.color !== undefined && kind === "pie" && !reset) refuse("colour of a pie series")
	if ((patch.marker !== undefined || patch.markerSize !== undefined) && !lined) refuse("markers")

	const line: LinePatch = {
		...(lined && patch.color !== undefined ? { color: patch.color } : {}),
		...(patch.dash === undefined ? {} : { dash: patch.dash }),
		...(patch.width === undefined ? {} : { width: patch.width })
	}
	const touchesLine = line.color !== undefined || line.dash !== undefined || line.width !== undefined

	if ((filled && patch.color !== undefined) || touchesLine)
		setChild(
			context,
			series,
			order,
			"spPr",
			shapeMarkup(
				context,
				series,
				chartChild(context, series, "spPr"),
				filled ? patch.color : undefined,
				touchesLine ? line : undefined,
				reset
			)
		)

	if (lined && (patch.marker !== undefined || patch.markerSize !== undefined || patch.color !== undefined))
		setChild(context, series, order, "marker", markerMarkup(context, series, patch, reset))

	if (!reset || patch.color !== null) return

	// Points' own colours (c:dPt spPr) go too.
	for (const point of context.reader.children(series, D.C, "dPt")) {
		const spPr = chartChild(context, point, "spPr")

		if (spPr < 0) continue

		checkExtensions(context, point, "data point")

		const markup = shapeMarkup(context, point, spPr, filled ? null : undefined, lined ? { color: null } : undefined, true)

		if (markup === null) context.editor.remove(spPr)
		else context.editor.replace(spPr, markup)
	}
}

// Plots that take trendlines and error bars: 2-D bar, line, area and scatter plots.
function analysisKind(context: Context, plot: number, what: string): { kind: SeriesKind; order: readonly string[] } {
	const element = context.reader.local(plot)
	const kind = SERIES_KIND[element]
	const order = SERIES_ORDER[kind ?? ""]

	if (
		kind === undefined ||
		order === undefined ||
		!(kind === "bar" || kind === "line" || kind === "area" || kind === "scatter") ||
		element.includes("3D")
	)
		refuse(`${what} on ${element}`)

	return { kind, order }
}

function keptChildren(context: Context, node: number, local: string): string {
	return node < 0
		? ""
		: context.reader
				.children(node, D.C, local)
				.map(child => raw(context, child))
				.join("")
}

function wholeIn(value: number | undefined, low: number, high: number, fallback: number, what: string): number {
	const out = value ?? fallback

	if (!(Number.isInteger(out) && out >= low && out <= high)) refuse(what, "chartValue")

	return out
}

function editTrendline(context: Context, plot: number, series: number, patch: ChartTrendlinePatch | null): void {
	const { order } = analysisKind(context, plot, "trendline")
	const { grouping } = plotType(context, plot)

	// Excel draws none on stacked plots (a type change drops them there).
	if (grouping === "stacked" || grouping === "percentStacked") refuse("trendline on a stacked plot")

	checkExtensions(context, series, "series")

	const existing = context.reader.children(series, D.C, "trendline")

	if (patch === null) {
		for (const node of existing) context.editor.remove(node)

		return
	}

	if (!TRENDLINE_TYPES.has(patch.type)) refuse("trendline type", "chartValue")

	const first = existing[0] ?? -1
	const sameType = first >= 0 && (val(context.reader, first, "trendlineType") ?? "linear") === patch.type
	// A patch without an order or period keeps the trendline's own while its type stays; 2 otherwise.
	const ownWhole = (local: string, low: number, high: number): number => {
		const value = sameType ? Number(val(context.reader, first, local)) : Number.NaN

		return Number.isInteger(value) && value >= low && value <= high ? value : 2
	}
	const moving = patch.type === "movingAvg"
	const polynomialOrder = patch.type === "poly" ? wholeIn(patch.order, 2, 6, ownWhole("order", 2, 6), "trendline order") : null
	const period = moving ? wholeIn(patch.period, 2, 255, ownWhole("period", 2, 255), "trendline period") : null

	for (const forecast of [patch.forward, patch.backward])
		if (forecast !== undefined && forecast !== null && !(Number.isFinite(forecast) && forecast >= 0)) refuse("forecast", "chartValue")

	if (first >= 0) {
		checkExtensions(context, first, "trendline")
		slots(context, first, D.C, TRENDLINE_ORDER, false, "trendline")
	}

	const kept = (local: string): string => keptChildren(context, first, local)
	const forecast = (local: "forward" | "backward", value: number | null | undefined): string =>
		moving ? "" : value === undefined ? kept(local) : value === null ? "" : valElement(context, local, value)
	// A moving average shows no equation or R² (Excel refuses them there); the intercept is set for these fits only.
	const display = moving
		? valElement(context, "dispRSqr", 0) + valElement(context, "dispEq", 0)
		: (kept("dispRSqr") || valElement(context, "dispRSqr", 0)) + (kept("dispEq") || valElement(context, "dispEq", 0))
	const intercept = patch.type === "linear" || patch.type === "exp" || patch.type === "poly" ? kept("intercept") : ""
	const body =
		kept("name") +
		kept("spPr") +
		valElement(context, "trendlineType", patch.type) +
		(polynomialOrder === null ? "" : valElement(context, "order", polynomialOrder)) +
		(period === null ? "" : valElement(context, "period", period)) +
		forecast("forward", patch.forward) +
		forecast("backward", patch.backward) +
		intercept +
		display +
		(moving ? "" : kept("trendlineLbl")) +
		kept("extLst")

	if (first >= 0) context.editor.replace(first, `${startTag(context, first)}${body}</${context.document.name(first)}>`)
	else insertChild(context, series, order, "trendline", `<${context.c}trendline>${body}</${context.c}trendline>`)
}

const ERROR_DEFAULTS: Readonly<Record<string, number>> = { fixedVal: 1, percentage: 5, stdDev: 1 }

function editErrorBars(context: Context, plot: number, series: number, patch: ChartErrorBarsPatch | null): void {
	const { kind, order } = analysisKind(context, plot, "error bars")

	checkExtensions(context, series, "series")

	const scatter = kind === "scatter"
	const nodes = context.reader.children(series, D.C, "errBars")
	const target = scatter ? nodes.find(node => (val(context.reader, node, "errDir") ?? "y") === "y") : nodes[0]

	if (patch === null) {
		if (target !== undefined) context.editor.remove(target)

		return
	}

	const valueType: string = patch.valueType

	// Custom values read from cells of their own, which this edit does not write.
	if (!ERROR_TYPES.has(patch.type) || valueType === "cust" || !ERROR_VALUE_TYPES.has(valueType)) refuse("error bars", "chartValue")

	const value = patch.valueType === "stdErr" ? null : (patch.value ?? ERROR_DEFAULTS[patch.valueType] ?? 1)

	if (value !== null && !(Number.isFinite(value) && value >= 0 && (patch.valueType !== "stdDev" || value > 0)))
		refuse("error amount", "chartValue")

	const node = target ?? -1

	if (node >= 0) {
		checkExtensions(context, node, "error bars")
		slots(context, node, D.C, ERROR_BARS_ORDER, false, "error bars")
	}

	const body =
		(scatter ? valElement(context, "errDir", "y") : keptChildren(context, node, "errDir")) +
		valElement(context, "errBarType", patch.type) +
		valElement(context, "errValType", patch.valueType) +
		valElement(context, "noEndCap", patch.endCap ? 0 : 1) +
		(value === null ? "" : valElement(context, "val", value)) +
		keptChildren(context, node, "spPr") +
		keptChildren(context, node, "extLst")

	if (node >= 0) context.editor.replace(node, `${startTag(context, node)}${body}</${context.document.name(node)}>`)
	else insertChild(context, series, order, "errBars", `<${context.c}errBars>${body}</${context.c}errBars>`)
}

// Children of c:chartSpace c:style goes before (CT_ChartSpace).
const AFTER_STYLE: ReadonlySet<string> = new Set(["clrMapOvr", "pivotSource", "protection", "chart"])

function editStyle(context: Context, space: number, plots: readonly number[], style: number): void {
	if (!(Number.isInteger(style) && style >= 1 && style <= 48)) refuse("chart style", "chartValue")

	const reader = context.reader
	const document = context.document
	let found = false
	let before = -1

	for (const child of children(context, space)) {
		const group = reader.group(child)
		const local = reader.local(child)

		if (group === D.C && AFTER_STYLE.has(local)) {
			before = child

			break
		}

		if (group === D.C && local === "style") {
			context.editor.setAttribute(child, "val", String(style))
			found = true
		} else if (group === D.MC) {
			// Office writes c14:style (100 higher) with c:style as its fallback.
			const end = document.end(child)

			for (let node = child + 1; node < document.count && document.start(node) < end; node++) {
				if (document.kind(node) !== NodeKind.Element || reader.local(node) !== "style") continue

				const own = reader.group(node)

				if (own === D.C || own === D.C14) {
					context.editor.setAttribute(node, "val", String(own === D.C14 ? style + 100 : style))
					found = true
				}
			}
		}
	}

	if (!found) {
		if (before < 0) refuse("chart part")

		context.editor.insertBefore(before, valElement(context, "style", style))
	}

	for (const plot of plots) {
		if (SERIES_KIND[reader.local(plot)] === undefined) continue

		for (const series of reader.children(plot, D.C, "ser")) editSeriesFormat(context, plot, series, { color: null }, true)
	}
}

// --- Type ---

// A child element renamed (cat and xVal, val and yVal hold the same types).
function renamed(context: Context, node: number, to: string): string {
	const document = context.document
	const name = document.name(node)
	const prefix = name.includes(":") ? `${name.slice(0, name.indexOf(":"))}:` : ""
	const text = raw(context, node)
	const open = `<${name}`

	if (!text.startsWith(open)) return text

	const body = `<${prefix}${to}${text.slice(open.length)}`

	return document.isSelfClosing(node) ? body : `${body.slice(0, body.length - `</${name}>`.length)}</${prefix}${to}>`
}

// Data labels without their positions (what one plot kind allows another does not).
function withoutPositions(context: Context, node: number): string {
	const document = context.document
	const start = document.start(node)
	const bytes = document.raw(node)
	const cuts: [number, number][] = []
	const end = document.end(node)

	for (let n = node + 1; n < document.count && document.start(n) < end; n++)
		if (document.kind(n) === NodeKind.Element && context.reader.is(n, D.C, "dLblPos"))
			cuts.push([document.start(n) - start, document.end(n) - start])

	let out = ""
	let at = 0

	for (const [from, to] of cuts) {
		out += decodeUtf8(bytes.subarray(at, from))
		at = to
	}

	return out + decodeUtf8(bytes.subarray(at))
}

// The c:errBars a series converted to the kind `to` takes: x bars mean nothing off a scatter plot, and a bar or line
// series holds one c:errBars (CT_BarSer, CT_LineSer).
function convertedErrorBars(context: Context, series: number, from: string, to: string): readonly number[] {
	const isX = (node: number): boolean => val(context.reader, node, "errDir") === "x"
	const all = context.reader.children(series, D.C, "errBars")
	const bars = from === "scatter" && to !== "scatter" ? all.filter(node => !isX(node)) : all

	return bars.length > 1 && (to === "bar" || to === "line") ? [bars.find(node => !isX(node)) ?? bars[0] ?? -1] : bars
}

// `sameFamily`: the series stay areas of colour, or lines and points (their spPr and points' colours keep their sense).
function convertSeries(context: Context, series: number, from: string, to: string, stacked: boolean, sameFamily: boolean): string {
	const order = SERIES_ORDER[to] ?? []
	const parts = new Map<string, string[]>()

	checkExtensions(context, series, "series")

	const errorBars = convertedErrorBars(context, series, from, to)

	for (const child of children(context, series)) {
		if (context.reader.group(child) !== D.C) refuse("series markup")

		let local = context.reader.local(child)
		let markup = raw(context, child)

		if (to === "scatter" && (local === "cat" || local === "val")) {
			local = local === "cat" ? "xVal" : "yVal"
			markup = renamed(context, child, local)
		} else if (from === "scatter" && to !== "scatter" && (local === "xVal" || local === "yVal")) {
			local = local === "xVal" ? "cat" : "val"
			markup = renamed(context, child, local)
		}

		if (!sameFamily && (local === "spPr" || local === "dPt")) continue
		if (local === "trendline" && stacked) continue
		if (local === "errBars" && !errorBars.includes(child)) continue
		if (local === "dLbls") markup = withoutPositions(context, child)

		const list = parts.get(local) ?? []

		list.push(markup)
		parts.set(local, list)
	}

	// Excel smooths a line or scatter series without c:smooth.
	if ((to === "line" || to === "scatter") && from !== "line" && from !== "scatter" && !parts.has("smooth"))
		parts.set("smooth", [valElement(context, "smooth", 0)])

	let out = ""

	for (const local of order) out += (parts.get(local) ?? []).join("")

	return `<${context.c}ser>${out}</${context.c}ser>`
}

function newAxisId(taken: Set<number>): number {
	// Excel's own ids are large arbitrary numbers; any unsigned int unique in the chart does.
	let id = 50_000_000 + taken.size * 7919

	while (taken.has(id)) id++

	taken.add(id)

	return id
}

function axisMarkup(context: Context, kind: "catAx" | "valAx", id: number, cross: number, position: string, between: string): string {
	const common =
		valElement(context, "axId", id) +
		`<${context.c}scaling>${valElement(context, "orientation", "minMax")}</${context.c}scaling>` +
		valElement(context, "delete", 0) +
		valElement(context, "axPos", position) +
		(kind === "valAx" ? `<${context.c}majorGridlines/>` : "") +
		`<${context.c}numFmt formatCode="General" sourceLinked="1"/>` +
		valElement(context, "majorTickMark", kind === "valAx" ? "none" : "out") +
		valElement(context, "minorTickMark", "none") +
		valElement(context, "tickLblPos", "nextTo") +
		valElement(context, "crossAx", cross) +
		valElement(context, "crosses", "autoZero")
	const tail =
		kind === "catAx"
			? valElement(context, "auto", 1) +
				valElement(context, "lblAlgn", "ctr") +
				valElement(context, "lblOffset", 100) +
				valElement(context, "noMultiLvlLbl", 0)
			: valElement(context, "crossBetween", between)

	return `<${context.c}${kind}>${common}${tail}</${context.c}${kind}>`
}

const COMMON_AXIS: readonly string[] = [
	"axId",
	"scaling",
	"delete",
	"axPos",
	"majorGridlines",
	"minorGridlines",
	"title",
	"numFmt",
	"majorTickMark",
	"minorTickMark",
	"tickLblPos",
	"spPr",
	"txPr",
	"crossAx",
	"crosses",
	"crossesAt"
]

// An axis as another kind (category and value axes share their first children), at `position` when given.
function convertAxis(context: Context, axis: number, kind: "catAx" | "valAx", position: string | null, between: string): string {
	checkExtensions(context, axis, "axis")

	let out = ""

	for (const local of COMMON_AXIS) {
		for (const child of context.reader.children(axis, D.C, local)) {
			out += local === "axPos" && position !== null ? valElement(context, "axPos", position) : raw(context, child)
		}
	}

	if (kind === "catAx")
		out +=
			valElement(context, "auto", 1) +
			valElement(context, "lblAlgn", "ctr") +
			valElement(context, "lblOffset", 100) +
			valElement(context, "noMultiLvlLbl", 0)
	else {
		out += valElement(context, "crossBetween", between)

		for (const local of ["majorUnit", "minorUnit", "dispUnits"])
			for (const child of context.reader.children(axis, D.C, local)) out += raw(context, child)
	}

	return `<${context.c}${kind}>${out}</${context.c}${kind}>`
}

const SWAP: Readonly<Record<string, string>> = { b: "l", l: "b", t: "r", r: "t" }

function editType(
	context: Context,
	chart: number,
	plotArea: number,
	plots: readonly number[],
	index: number,
	type: SheetChartType,
	grouping: ChartGrouping | undefined
): void {
	const plot = plots[index]

	if (plot === undefined) refuse("plot")

	const reader = context.reader
	const element = reader.local(plot)
	const from = SERIES_KIND[element]

	if (from === undefined || element === "ofPieChart") refuse(`type of ${element}`)

	checkExtensions(context, plot, "plot")

	const combo = plots.length > 1

	if (combo && !(type === "column" || type === "line" || type === "area")) refuse("type in a combination chart")

	const target = TARGET_ELEMENT[type]
	const to = SERIES_KIND[target] ?? "bar"
	const groupingIn = plotType(context, plot).grouping
	const groupingOut: ChartGrouping | null =
		type === "column" || type === "bar"
			? grouping === "stacked" || grouping === "percentStacked"
				? grouping
				: grouping === undefined && (groupingIn === "stacked" || groupingIn === "percentStacked") && from === "bar"
					? groupingIn
					: "clustered"
			: type === "line" || type === "area"
				? grouping === "stacked" || grouping === "percentStacked" || grouping === "standard"
					? grouping
					: "standard"
				: null
	const stacked = groupingOut === "stacked" || groupingOut === "percentStacked"
	const series = reader.children(plot, D.C, "ser")
	const plotLabels = chartChild(context, plot, "dLbls")
	const changedKind = to !== from || target !== element
	// A new grouping allows other positions (outEnd is for clustered bars only): they go, as on a new kind.
	const labels =
		plotLabels < 0 ? "" : changedKind || groupingIn !== groupingOut ? withoutPositions(context, plotLabels) : raw(context, plotLabels)
	const filledFrom = plotFilled(reader, plot)
	// A radar plot keeps its style when it stays one; a new plot's style is written below.
	const filledTo = target === element ? filledFrom : FILLED_PLOTS.has(target)
	const seriesMarkup = series.map(node => convertSeries(context, node, from, to, stacked, filledFrom === filledTo)).join("")
	// The category and value axes: a 3-D plot may name a third, 0 where it has none.
	const axisIds = reader
		.children(plot, D.C, "axId")
		.slice(0, 2)
		.map(node => reader.number(node, "val", -1))
	const allAxes = axisNodes(reader, plotArea)
	const byId = new Map(allAxes.map(axis => [reader.number(chartChild(context, axis, "axId"), "val", -1), axis] as const))
	const needsAxes = to !== "pie"
	let ids: number[] = []

	if (needsAxes) {
		const taken = new Set(byId.keys())

		if (axisIds.length === 2 && axisIds.every(id => byId.has(id))) {
			ids = axisIds

			const [first, second] = ids.map(id => byId.get(id) ?? -1)
			const fromDirection = from === "bar" && val(reader, plot, "barDir") === "bar" ? "bar" : "column"
			const toDirection = type === "bar" ? "bar" : "column"
			const swap = fromDirection !== toDirection
			const position = (node: number): string | null => {
				const current = val(reader, node, "axPos") ?? "b"

				return swap ? (SWAP[current] ?? current) : null
			}

			if (first !== undefined && first >= 0 && second !== undefined && second >= 0) {
				const firstKind = reader.local(first)
				const sharedElsewhere = plots.some(
					other =>
						other !== plot && reader.children(other, D.C, "axId").some(node => ids.includes(reader.number(node, "val", -1)))
				)

				if (to === "scatter" && firstKind !== "valAx") {
					if (sharedElsewhere) refuse("shared axis")

					context.editor.replace(first, convertAxis(context, first, "valAx", position(first), "midCat"))
				} else if (from === "scatter" && to !== "scatter" && firstKind === "valAx") {
					if (sharedElsewhere) refuse("shared axis")

					context.editor.replace(first, convertAxis(context, first, "catAx", position(first), "between"))
				} else if (swap) {
					context.editor.replace(
						first,
						convertAxis(context, first, firstKind === "valAx" ? "valAx" : "catAx", position(first), "between")
					)
				}

				if (reader.local(second) === "valAx" && (swap || to === "scatter" || from === "scatter"))
					context.editor.replace(
						second,
						convertAxis(context, second, "valAx", position(second), to === "scatter" ? "midCat" : "between")
					)
			}
		} else {
			const first = newAxisId(taken)
			const second = newAxisId(taken)
			const horizontal = type === "bar"

			ids = [first, second]

			const markup =
				axisMarkup(context, to === "scatter" ? "valAx" : "catAx", first, second, horizontal ? "l" : "b", "midCat") +
				axisMarkup(context, "valAx", second, first, horizontal ? "b" : "l", to === "scatter" ? "midCat" : "between")

			// Axes are a choice group in CT_PlotArea: they go before dTable, spPr and extLst.
			insertChild(context, plotArea, ORDER["plotArea"] ?? [], "serAx", markup)
		}
	}

	const c = context.c
	const head =
		target === "barChart"
			? valElement(context, "barDir", type === "bar" ? "bar" : "col") +
				valElement(context, "grouping", groupingOut ?? "clustered") +
				valElement(context, "varyColors", 0)
			: target === "lineChart" || target === "areaChart"
				? valElement(context, "grouping", groupingOut ?? "standard") + valElement(context, "varyColors", 0)
				: target === "scatterChart"
					? valElement(context, "scatterStyle", "lineMarker") + valElement(context, "varyColors", 0)
					: target === "radarChart"
						? (target === element && chartChild(context, plot, "radarStyle") >= 0
								? raw(context, chartChild(context, plot, "radarStyle"))
								: valElement(context, "radarStyle", "marker")) + valElement(context, "varyColors", 0)
						: valElement(context, "varyColors", 1)
	const keep = (local: string, fallback: string): string => {
		const node = chartChild(context, plot, local)

		return node >= 0 && target === element ? raw(context, node) : fallback
	}
	const tail =
		target === "barChart"
			? keep("gapWidth", valElement(context, "gapWidth", 150)) + (stacked ? valElement(context, "overlap", 100) : "")
			: target === "lineChart"
				? valElement(context, "marker", 1)
				: target === "pieChart"
					? keep("firstSliceAng", valElement(context, "firstSliceAng", 0))
					: target === "doughnutChart"
						? keep("firstSliceAng", valElement(context, "firstSliceAng", 0)) +
							keep("holeSize", valElement(context, "holeSize", 75))
						: ""
	const axes = ids.map(id => valElement(context, "axId", id)).join("")
	const extension = chartChild(context, plot, "extLst")

	context.editor.replace(
		plot,
		`<${c}${target}>${head}${seriesMarkup}${labels}${tail}${axes}${extension >= 0 ? raw(context, extension) : ""}</${c}${target}>`
	)

	// Only a pie names its points: every other plot is written without varying colours.
	const trendlines = !stacked && (SERIES_ORDER[to] ?? []).includes("trendline")

	renumberLegend(
		context,
		chart,
		plots,
		plot,
		list => (trendlines ? list : list.map(entry => ({ node: entry.node, trendlines: [] }))),
		to === "pie"
	)

	// Axes no plot refers to any more go.
	const used = new Set<number>(ids)

	for (const other of plots)
		if (other !== plot) for (const node of reader.children(other, D.C, "axId")) used.add(reader.number(node, "val", -1))

	for (const [id, axis] of byId) if (!used.has(id)) context.editor.remove(axis)
}

// --- Entry ---

// `edit` applied to a chart part's markup. Throws ChartEditRefused when it cannot be made.
export function applyChartEdit(document: XmlDocument, edit: SheetChartEdit, host: ChartFormulaHost): Uint8Array {
	const reader = drawingReader(document)
	const { space, chart, plotArea } = chartRoot(reader)

	if (chart < 0 || plotArea < 0) refuse("chart part")
	if (reader.child(space, D.C, "pivotSource") >= 0) refuse("pivot chart")

	const prefix = document.prefix(space)
	const strict = reader.namespaces.elementUri(space) === CHART_STRICT_NAMESPACE
	const context: Context = {
		document,
		reader,
		editor: new XmlEditor(document),
		c: prefix === "" ? "" : `${prefix}:`,
		main: strict ? "http://purl.oclc.org/ooxml/drawingml/main" : "http://schemas.openxmlformats.org/drawingml/2006/main",
		host
	}
	const plots = plotNodes(reader, plotArea)
	const all = seriesNodes(context, plots)

	switch (edit.kind) {
		case "title":
			editTitle(context, chart, edit.text)
			break
		case "legend":
			editLegend(context, chart, edit.position)
			break
		case "labels": {
			const target = edit.plot === null ? plots : [plots[edit.plot] ?? refuse("plot")]

			editLabels(context, target, edit.labels)
			break
		}
		case "axis": {
			const axis = axisNodes(reader, plotArea).find(node => reader.number(chartChild(context, node, "axId"), "val", -1) === edit.axis)

			if (axis === undefined) refuse("axis")

			editAxis(context, axis, edit.patch)
			break
		}
		case "type":
			editType(context, chart, plotArea, plots, edit.plot, edit.type, edit.grouping)
			break
		case "series.add": {
			const plot = plots[edit.plot] ?? refuse("plot")

			addSeries(context, plots, plot, edit)
			renumberLegend(context, chart, plots, plot, series => [...series, { node: -1, trendlines: [] }])
			break
		}
		case "series.remove": {
			const found = seriesOf(context, all, edit)

			context.editor.remove(found.series)
			renumberLegend(context, chart, plots, found.plot, series => series.filter(entry => entry.node !== found.series))
			break
		}
		case "series.move": {
			const found = seriesOf(context, all, edit)
			const inPlot = reader.children(found.plot, D.C, "ser")
			const moved = moveSeries(context, found.plot, inPlot.indexOf(found.series), edit.to)

			renumberLegend(context, chart, plots, found.plot, series => moved.flatMap(node => series.filter(entry => entry.node === node)))
			break
		}
		case "series.set": {
			const found = seriesOf(context, all, edit)

			editSeries(context, found.plot, found.series, edit)
			break
		}
		case "series.format": {
			const found = seriesOf(context, all, edit)

			editSeriesFormat(context, found.plot, found.series, edit.format, false)
			break
		}
		case "series.trendline": {
			const found = seriesOf(context, all, edit)
			const has = chartChild(context, found.series, "trendline") >= 0

			editTrendline(context, found.plot, found.series, edit.trendline)

			// Set in place, a trendline keeps its legend entry.
			if (has !== (edit.trendline !== null))
				renumberLegend(context, chart, plots, found.plot, series =>
					series.map(entry => (entry.node === found.series ? { node: entry.node, trendlines: has ? [] : [-1] } : entry))
				)

			break
		}
		case "series.errorBars": {
			const found = seriesOf(context, all, edit)

			editErrorBars(context, found.plot, found.series, edit.errorBars)
			break
		}
		case "style":
			editStyle(context, space, plots, edit.style)
			break
	}

	return context.editor.serialize()
}
