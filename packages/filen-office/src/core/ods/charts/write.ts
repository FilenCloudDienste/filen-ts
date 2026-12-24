import { maxOf, minOf } from "../../arrays"
import type { PartChange } from "../../opc/index"
import { partKey } from "../../opc/partNames"
import { OdfNs } from "../../odf/namespaces"
import { canonicalAttributes, elementName } from "../../odf/tree"
import { singleReference } from "../../sheet/refs/formulaRefs"
import { cellName } from "../../sheet/refs/cellRef"
import { chartBook } from "../../xlsx/charts/book"
import { readChartInfo, type ChartInfo, type ChartPlotInfo, type ChartSeriesInfo, type ChartType } from "../../xlsx/charts/model"
import type { XlsxDocument } from "../../xlsx/edit/document"
import { Namespaces, XmlEditor, decodeUtf8, encodeUtf8, escapeAttribute, escapeText, parseXml, type XmlDocument } from "../../xml/index"
import { odsSource, type OdsSource } from "../source"
import { addressBoxes } from "../unheld"
import { ofSheetName } from "../formula/toOf"
import { ODF_LEGENDS, chartOf, chartReference, labelProperties, translateChart, translateObjectChart, type OdsChartSource } from "./read"

// What a save writes of the charts an edit changed. A chart the editor changed is its object's content.xml patched
// where the chart part now differs from what was read (title, legend, plot type and grouping, axes, series and their
// cells, data labels), every other part of the object kept as it is (its frame is the drawing's, drawings/write.ts).
// The patched object is read back and must give the chart as edited. Anything else refuses (ChartRefused), and a
// chart the reading could not carry whole (OdsChartSource.refusal) is never written.

export class ChartRefused extends Error {}

export interface OdsChartWrite {
	// Object parts written again (Object 1/content.xml...).
	readonly replace: readonly PartChange[]
}

export const NO_CHART_WRITE: OdsChartWrite = { replace: [] }

function refuse(why: string): never {
	throw new ChartRefused(`A chart edit cannot be written to the OpenDocument file: ${why}`)
}

// --- Comparing charts ---

function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b)
}

// A reference without its anchors: what a chart reads, however it was typed.
function bare(ref: string | null | undefined): string | null {
	return ref === null || ref === undefined ? null : ref.replaceAll("$", "").replace(/^=/, "").toUpperCase()
}

// What a chart shows that its ODF form must keep: series by their cells (the name only where no cell gives it),
// labels as each series shows them, axes in order.
function shown(info: ChartInfo): unknown {
	return {
		title: info.title,
		legend: info.legend,
		plots: info.plots.map(plot => ({
			type: plot.type,
			grouping: plot.grouping,
			threeD: plot.threeD,
			series: plot.series.map(series => ({
				name: series.nameRef === null ? series.name : null,
				nameRef: bare(series.nameRef),
				categories: bare(series.categories),
				values: bare(series.values),
				labels: series.labels ?? plot.labels
			}))
		})),
		axes: info.axes.map(axis => ({ ...axis, id: 0 }))
	}
}

// Whether the series' look (colours, lines, markers, trendlines, error bars) and the chart style are as read: the
// patch does not write them, so an edit of them refuses rather than being lost on save. A type change drops what the
// new type cannot hold from the chart part only (the object keeps its own styles), which is no edit of the look.
function sameLook(was: ChartInfo, now: ChartInfo): boolean {
	if (was.style !== now.style) return false

	const before = new Map<number, { type: ChartType; series: ChartPlotInfo["series"][number] }>()

	for (const plot of was.plots) for (const series of plot.series) before.set(series.idx, { type: plot.type, series })

	for (const plot of now.plots)
		for (const series of plot.series) {
			const old = before.get(series.idx)

			if (
				old !== undefined &&
				old.type === plot.type &&
				!sameJson(
					{ format: old.series.format, trendlines: old.series.trendlines, errorBars: old.series.errorBars },
					{ format: series.format, trendlines: series.trendlines, errorBars: series.errorBars }
				)
			)
				return false
		}

	return true
}

// Whether a chart's look and style are fixed (sameLook refuses an edit of them): a chart read from the OpenDocument
// file, whose patch does not write them.
export function odsChartLookFixed(document: XlsxDocument, part: string): boolean {
	const key = partKey(part)

	return odsSource(document.workbook)?.charts.some(chart => partKey(chart.part) === key) ?? false
}

function infoOf(bytes: Uint8Array): ChartInfo {
	const info = readChartInfo(parseXml(bytes))

	if (info === null) refuse("the chart part does not read")

	return info
}

// --- The object's markup ---

interface ObjectMarkup {
	readonly document: XmlDocument
	readonly namespaces: Namespaces
	readonly editor: XmlEditor
	readonly styles: number
	readonly chart: number
	readonly plotArea: number
	// New styles, appended to office:automatic-styles.
	readonly added: string[]
	readonly taken: Set<string>
}

function elementsOf(document: XmlDocument, namespaces: Namespaces, parent: number, name: string): number[] {
	const out: number[] = []

	for (let node = parent < 0 ? -1 : document.firstChildElement(parent); node >= 0; node = document.nextSiblingElement(node))
		if (elementName(document, namespaces, node) === name) out.push(node)

	return out
}

function all(object: ObjectMarkup, parent: number, name: string): number[] {
	return elementsOf(object.document, object.namespaces, parent, name)
}

function first(object: ObjectMarkup, parent: number, name: string): number {
	return all(object, parent, name)[0] ?? -1
}

function attribute(object: ObjectMarkup, node: number, name: string): string | undefined {
	return canonicalAttributes(object.document, object.namespaces, node).get(name)
}

// Sets (or, for undefined, removes) an attribute under its canonical name (the object binds the canonical prefixes).
function set(object: ObjectMarkup, node: number, name: string, value: string | undefined): void {
	if (value === undefined) {
		if (object.document.attribute(node, name) !== undefined) object.editor.removeAttribute(node, name)
	} else {
		object.editor.setAttribute(node, name, value)
	}
}

// Prefixes the patch writes, which the object's root must bind to their namespaces.
const PREFIXES: readonly (readonly [string, string])[] = [
	["style", OdfNs.style],
	["chart", OdfNs.chart],
	["table", OdfNs.table],
	["text", OdfNs.text]
]

function objectMarkup(bytes: Uint8Array): ObjectMarkup {
	const document = parseXml(bytes)
	const namespaces = new Namespaces(document, { lenient: true })
	const root = document.documentElement()

	for (const [prefix, uri] of PREFIXES)
		if (document.attribute(root, `xmlns:${prefix}`) !== uri) refuse(`the object binds ${prefix} otherwise`)

	const styles = elementsOf(document, namespaces, root, "office:automatic-styles")[0] ?? -1
	const body = elementsOf(document, namespaces, root, "office:body")[0] ?? -1
	const office = elementsOf(document, namespaces, body, "office:chart")[0] ?? -1
	const chart = elementsOf(document, namespaces, office, "chart:chart")[0] ?? -1

	if (chart < 0) refuse("the object holds no chart")
	if (styles < 0) refuse("the object has no automatic styles")

	const taken = new Set<string>()

	for (const style of elementsOf(document, namespaces, styles, "style:style")) {
		const name = canonicalAttributes(document, namespaces, style).get("style:name")

		if (name !== undefined) taken.add(name)
	}

	return {
		document,
		namespaces,
		editor: new XmlEditor(document),
		styles,
		chart,
		plotArea: elementsOf(document, namespaces, chart, "chart:plot-area")[0] ?? -1,
		added: [],
		taken
	}
}

// Gives an element a chart style of its own: a copy of its style (or a new one) with chart properties changed.
function restyle(object: ObjectMarkup, node: number, changes: ReadonlyMap<string, string | undefined>): void {
	const current = attribute(object, node, "chart:style-name")
	const style =
		current === undefined
			? undefined
			: all(object, object.styles, "style:style").find(candidate => attribute(object, candidate, "style:name") === current)
	let name = "chF1"

	for (let n = 2; object.taken.has(name); n++) name = `chF${n}`

	object.taken.add(name)

	let markup =
		style === undefined
			? `<style:style style:name="${name}" style:family="chart"><style:chart-properties/></style:style>`
			: decodeUtf8(object.document.raw(style)).replace(/style:name="[^"]*"/, `style:name="${escapeAttribute(name)}"`)

	if (!/<style:chart-properties\b/.test(markup)) {
		markup = markup.endsWith("/>")
			? `${markup.slice(0, -2)}><style:chart-properties/></style:style>`
			: markup.replace(/(<style:style\b[^>]*>)/, "$1<style:chart-properties/>")
	}

	markup = markup.replace(/<style:chart-properties\b[^>]*?\/?>/, tag => {
		let out = tag

		for (const [attributeName, value] of changes) {
			out = out.replace(new RegExp(`\\s${attributeName}="[^"]*"`), "")

			if (value !== undefined) out = out.replace(/(\/?>)$/, ` ${attributeName}="${escapeAttribute(value)}"$1`)
		}

		return out
	})
	object.added.push(markup)
	object.editor.setAttribute(node, "chart:style-name", name)
}

function paragraphs(text: string): string {
	return text
		.split("\n")
		.map(line => `<text:p>${escapeText(line)}</text:p>`)
		.join("")
}

// An Excel reference ("Data!$B$2:$B$4", "(a,b)") as a cell range address (§19.587: "Data.B2:Data.B4", areas apart).
export function odfAddress(ref: string, ownSheet: string): string {
	const text = ref.trim().replace(/^=/, "")
	const areas = text.startsWith("(") && text.endsWith(")") ? text.slice(1, -1).split(",") : [text]

	return areas
		.map(area => {
			const parsed = singleReference(area.trim())

			if (parsed === null || parsed.area === null || parsed.external || parsed.lastSheet !== null) refuse(`the reference ${area}`)

			const sheet = parsed.sheet ?? ownSheet
			const quoted = ofSheetName(sheet)

			return parsed.areaText
				.replaceAll("$", "")
				.split(":")
				.map(end => `${quoted}.${end}`)
				.join(":")
		})
		.join(" ")
}

const CLASS_OF: Readonly<Record<ChartType, string | null>> = {
	column: "chart:bar",
	bar: "chart:bar",
	line: "chart:line",
	area: "chart:area",
	pie: "chart:circle",
	doughnut: "chart:ring",
	scatter: "chart:scatter",
	radar: "chart:radar",
	other: null
}

// The class a series of the chart names: the series of a ring are circles, as LibreOffice writes and draws them.
function seriesClass(type: ChartType): string | null {
	return type === "doughnut" ? "chart:circle" : CLASS_OF[type]
}

// The x ranges of a scatter chart's series as the object says them: each series' own (chart:domain, §11.9), else the
// first one before it, else the x axis' categories. `sources`: per series now, the one it was (-1: added). Called for
// each series now, in their order, what it returns makes the k-th read its x range: an added one's element starts with
// the markup given.
function scatterDomains(
	object: ObjectMarkup,
	xAxis: number | undefined,
	elements: readonly number[],
	was: readonly ChartSeriesInfo[],
	now: readonly ChartSeriesInfo[],
	sources: readonly number[],
	address: (ref: string) => string
): (k: number) => string {
	const rangeOf = (node: number): string | undefined => (node < 0 ? undefined : attribute(object, node, "table:cell-range-address"))
	const key = (range: string | undefined): string | null => (range === undefined ? null : (bare(chartReference(range)) ?? range))
	const nodes = elements.map(element => all(object, element, "chart:domain").find(candidate => rangeOf(candidate) !== undefined) ?? -1)
	const categories = xAxis === undefined ? -1 : first(object, xAxis, "chart:categories")
	const changed = (k: number): boolean => {
		const before = was[sources[k] ?? -1]

		return before === undefined || bare(before.categories) !== bare(now[k]?.categories)
	}
	const typed = (k: number): string | undefined => {
		const ref = now[k]?.categories ?? null

		return ref === null ? undefined : address(ref)
	}
	let axis = rangeOf(categories)
	// The range each series had, whoever named it.
	let named: string | undefined
	const held = nodes.map(node => {
		const own = rangeOf(node)

		named ??= own

		return own ?? named ?? axis
	})
	// The axis' range moves with the series that read it, where they all read one range now.
	const readers = sources.flatMap((source, k) => (axis !== undefined && source >= 0 && key(held[source]) === key(axis) ? [k] : []))

	if (readers.length > 0 && readers.every(changed) && new Set(readers.map(k => key(typed(k)))).size === 1) {
		axis = typed(readers[0] ?? -1)

		if (axis === undefined) object.editor.remove(categories)
		else set(object, categories, "table:cell-range-address", axis)
	}

	// The first range a series now names.
	let shared: string | undefined

	return k => {
		const source = sources[k] ?? -1
		const range = changed(k) ? typed(k) : held[source]
		const node = nodes[source] ?? -1

		if (node >= 0) {
			if (range === undefined) object.editor.remove(node)
			else if (key(range) !== key(rangeOf(node))) set(object, node, "table:cell-range-address", range)

			shared ??= range

			return ""
		}

		if (range === undefined || key(range) === key(shared ?? axis)) return ""

		const markup = `<chart:domain table:cell-range-address="${escapeAttribute(range)}"/>`

		shared ??= range

		if (source >= 0) object.editor.prepend(elements[source] ?? -1, markup)

		return markup
	}
}

function sheetOf(ref: string | null): string | null {
	if (ref === null) return null

	return singleReference(ref.replace(/^\(|\)$/g, "").split(",")[0] ?? "")?.sheet ?? null
}

// Applies what changed from `was` to `now` to the object's chart:chart.
function patch(object: ObjectMarkup, was: ChartInfo, now: ChartInfo, ownSheet: string): void {
	const { chart, plotArea, editor } = object
	const address = (ref: string): string => odfAddress(ref, sheetOf(ref) ?? ownSheet)

	if (!sameJson(was.title, now.title)) {
		const title = first(object, chart, "chart:title")

		if (now.title === "") refuse("an automatic title")

		if (now.title === null) {
			if (title >= 0) editor.remove(title)
		} else if (title >= 0) {
			editor.setContent(title, paragraphs(now.title))
		} else {
			editor.prepend(chart, `<chart:title>${paragraphs(now.title)}</chart:title>`)
		}
	}

	if (was.legend !== now.legend) {
		const legend = first(object, chart, "chart:legend")
		const position = now.legend === null ? undefined : ODF_LEGENDS.get(now.legend)

		if (now.legend === null) {
			if (legend >= 0) editor.remove(legend)
		} else if (position === undefined) {
			refuse(`a legend at ${now.legend}`)
		} else if (legend >= 0) {
			set(object, legend, "chart:legend-position", position)
		} else if (plotArea >= 0) {
			editor.insertBefore(plotArea, `<chart:legend chart:legend-position="${position}"/>`)
		}
	}

	const wasPlot = was.plots[0]
	const nowPlot = now.plots[0]

	if (was.plots.length !== 1 || now.plots.length !== 1 || wasPlot === undefined || nowPlot === undefined)
		refuse("a chart of more than one plot")
	if (nowPlot.threeD !== wasPlot.threeD) refuse("a three-dimensional chart")

	// The class of the series kept below, when the chart's kind changed. One that goes is left alone: an edit inside what
	// is removed would overlap the removal.
	let keptClass: string | undefined

	if (nowPlot.type !== wasPlot.type || nowPlot.grouping !== wasPlot.grouping) {
		const chartClass = CLASS_OF[nowPlot.type]

		if (chartClass === null) refuse(`a ${nowPlot.type} chart`)

		set(object, chart, "chart:class", chartClass)
		keptClass = seriesClass(nowPlot.type) ?? chartClass

		restyle(
			object,
			plotArea,
			new Map([
				["chart:vertical", nowPlot.type === "bar" ? "true" : "false"],
				["chart:stacked", nowPlot.grouping === "stacked" ? "true" : "false"],
				["chart:percentage", nowPlot.grouping === "percentStacked" ? "true" : "false"]
			])
		)
	}

	const xAxis = all(object, plotArea, "chart:axis").find(axis => attribute(object, axis, "chart:dimension") === "x")
	const wasSeries = wasPlot.series
	const nowSeries = nowPlot.series

	const scatter = wasPlot.type === "scatter" && nowPlot.type === "scatter"

	if (!scatter && new Set(nowSeries.map(series => bare(series.categories))).size > 1) refuse("series with categories of their own")

	const categories = nowSeries[0]?.categories ?? null

	if (!scatter && nowSeries.length > 0 && bare(categories) !== bare(wasSeries[0]?.categories)) {
		if (nowPlot.type === "scatter") refuse("scatter x values")
		if (xAxis === undefined) refuse("categories without an axis")

		const current = first(object, xAxis, "chart:categories")

		if (categories === null) {
			if (current >= 0) editor.remove(current)
		} else if (current >= 0) {
			set(object, current, "table:cell-range-address", address(categories))
		} else {
			editor.append(xAxis, `<chart:categories table:cell-range-address="${escapeAttribute(address(categories))}"/>`)
		}
	}

	// Series: each one now is one it was (in order, some left out) or added after them all.
	const elements = all(object, plotArea, "chart:series")

	if (elements.length !== wasSeries.length) refuse("series the object does not hold")
	// X values of the chart's own table, which no reference shows missing: another type labels by the table's first column.
	if (
		wasPlot.type === "scatter" &&
		!scatter &&
		wasSeries.some(series => series.categories === null) &&
		elements.some(element => first(object, element, "chart:domain") >= 0)
	)
		refuse("scatter x values")

	let cursor = 0
	const sources: number[] = []

	for (const series of nowSeries) {
		let source = -1

		for (let k = cursor; k < wasSeries.length && source < 0; k++) if (wasSeries[k]?.idx === series.idx) source = k

		// By place while one is left: a removal and an addition keep the count.
		if (source < 0 && cursor < wasSeries.length && !sources.includes(-1) && nowSeries.length === wasSeries.length) source = cursor
		if (source >= 0) cursor = source + 1

		sources.push(source)
	}

	const writeDomain = scatter ? scatterDomains(object, xAxis, elements, wasSeries, nowSeries, sources, address) : undefined
	const kept = new Set(sources)
	const added: string[] = []

	for (const [k, series] of nowSeries.entries()) {
		const source = sources[k] ?? -1
		const node = elements[source] ?? -1
		const before = source < 0 ? undefined : wasSeries[source]

		// Values of the chart's own table stay where they are; those a series reads there by its place, only while it keeps it.
		if (
			series.values === null &&
			(before === undefined ||
				before.values !== null ||
				(source !== k && attribute(object, node, "chart:values-cell-range-address") === undefined))
		)
			refuse("a series without cells")
		if (series.nameRef === null && series.name !== "" && before?.name !== series.name) refuse("a series named by text of its own")

		const values = series.values === null ? undefined : address(series.values)
		const label = series.nameRef === null ? undefined : address(series.nameRef)
		const domain = writeDomain?.(k) ?? ""

		if (source < 0) {
			added.push(
				`<chart:series chart:values-cell-range-address="${escapeAttribute(values ?? "")}"${label === undefined ? "" : ` chart:label-cell-address="${escapeAttribute(label)}"`} chart:class="${seriesClass(nowPlot.type) ?? "chart:bar"}"${domain === "" ? "/>" : `>${domain}</chart:series>`}`
			)

			if (series.labels !== null) refuse("labels on a new series")

			continue
		}

		if (added.length > 0) refuse("series moved")
		if (keptClass !== undefined && attribute(object, node, "chart:class") !== undefined) set(object, node, "chart:class", keptClass)

		if (bare(before?.values) !== bare(series.values)) set(object, node, "chart:values-cell-range-address", values)
		if (bare(before?.nameRef) !== bare(series.nameRef) || (series.nameRef === null && before?.name !== series.name)) {
			set(object, node, "chart:label-cell-address", label)
			// A name written as text (LibreOffice's) goes with the one it was.
			set(object, node, "loext:label-string", undefined)
		}
		if (!sameJson(before?.labels ?? wasPlot.labels, series.labels ?? nowPlot.labels))
			restyle(object, node, new Map(labelProperties(series.labels ?? nowPlot.labels)))
	}

	elements.forEach((node, k) => {
		if (!kept.has(k)) editor.remove(node)
	})

	if (added.length > 0) {
		const last = elements[elements.length - 1]

		if (last === undefined) refuse("series added to a chart without any")

		editor.insertAfter(last, added.join(""))
	}

	if (now.axes.length !== was.axes.length) refuse("axes added or removed")

	const axisElements = all(object, plotArea, "chart:axis")

	now.axes.forEach((axis, k) => {
		const before = was.axes[k]

		if (before === undefined || sameJson({ ...axis, id: 0 }, { ...before, id: 0 })) return
		if (axis.kind !== before.kind || axis.position !== before.position) refuse("an axis moved")
		if (axis.format !== before.format) refuse("an axis number format")
		if (axis.logBase !== null && axis.logBase !== 10) refuse(`a logarithmic base of ${axis.logBase}`)

		const node = axisElements.find(candidate => attribute(object, candidate, "chart:dimension") === (k === 0 ? "x" : "y"))

		if (node === undefined) refuse("an axis the object lacks")

		const changes = new Map<string, string | undefined>()

		if (axis.min !== before.min) changes.set("chart:minimum", axis.min === null ? undefined : String(axis.min))
		if (axis.max !== before.max) changes.set("chart:maximum", axis.max === null ? undefined : String(axis.max))

		if (axis.major !== before.major || axis.minor !== before.minor) {
			if (axis.minor !== null && axis.major === null) refuse("a minor unit without a major one")

			const divisor = axis.minor === null || axis.major === null ? null : axis.major / axis.minor

			if (divisor !== null && (!Number.isInteger(divisor) || divisor < 1)) refuse("a minor unit that does not divide the major one")

			changes.set("chart:interval-major", axis.major === null ? undefined : String(axis.major))
			changes.set("chart:interval-minor-divisor", divisor === null ? undefined : String(divisor))
		}

		if (axis.logBase !== before.logBase) changes.set("chart:logarithmic", axis.logBase === null ? "false" : "true")
		if (axis.reversed !== before.reversed) changes.set("chart:reverse-direction", axis.reversed ? "true" : "false")
		if (axis.visible !== before.visible) changes.set("chart:visible", axis.visible ? "true" : "false")
		if (changes.size > 0) restyle(object, node, changes)

		if (axis.title !== before.title) {
			const title = first(object, node, "chart:title")

			if (axis.title === "") refuse("an automatic axis title")

			if (axis.title === null) {
				if (title >= 0) editor.remove(title)
			} else if (title >= 0) {
				editor.setContent(title, paragraphs(axis.title))
			} else {
				editor.prepend(node, `<chart:title>${paragraphs(axis.title)}</chart:title>`)
			}
		}

		if (axis.majorGridlines !== before.majorGridlines) {
			const grid = all(object, node, "chart:grid").find(
				candidate => (attribute(object, candidate, "chart:class") ?? "major") === "major"
			)

			if (axis.majorGridlines && grid === undefined) editor.append(node, '<chart:grid chart:class="major"/>')
			if (!axis.majorGridlines && grid !== undefined) editor.remove(grid)
		}
	})

	// The plot area's own range (the data range LibreOffice offers to edit): moved as the ranges it holds were.
	if (plotArea >= 0) {
		const current = attribute(object, plotArea, "table:cell-range-address")
		const next = current === undefined ? null : movedPlotArea(current, rangePairs(wasPlot, nowPlot, ownSheet), ownSheet)

		if (next !== null && next !== current) set(object, plotArea, "table:cell-range-address", next)
	}

	if (object.added.length > 0) editor.append(object.styles, object.added.join(""))
}

interface Box {
	readonly sheet: string
	readonly startRow: number
	readonly startCol: number
	readonly endRow: number
	readonly endCol: number
}

// A reference's areas as boxes, null for none or one that does not read.
function boxesOf(ref: string | null, ownSheet: string): Box[] | null {
	if (ref === null) return null

	const text = ref.trim().replace(/^=/, "")
	const areas = text.startsWith("(") && text.endsWith(")") ? text.slice(1, -1).split(",") : [text]
	const out: Box[] = []

	for (const area of areas) {
		const parsed = singleReference(area.trim())

		if (parsed === null || parsed.area === null || parsed.external || parsed.lastSheet !== null) return null

		const { startRow, startCol, endRow, endCol } = parsed.area

		out.push({ sheet: parsed.sheet ?? ownSheet, startRow, startCol, endRow, endCol })
	}

	return out
}

// Each range a series held before beside the range it holds now (by its idx), as boxes.
function rangePairs(was: ChartPlotInfo, now: ChartPlotInfo, ownSheet: string): [Box, Box][] {
	const pairs: [Box, Box][] = []

	for (const before of was.series) {
		const after = now.series.find(series => series.idx === before.idx)

		if (after === undefined) continue

		for (const key of ["values", "nameRef", "categories"] as const) {
			const a = boxesOf(before[key], ownSheet)
			const b = boxesOf(after[key], ownSheet)

			if (a === null || b === null || a.length !== b.length) continue

			a.forEach((box, k) => {
				const other = b[k]

				if (other !== undefined) pairs.push([box, other])
			})
		}
	}

	return pairs
}

// The plot area's ranges, each moved as the series ranges inside it were (its corners by as much as theirs); as it
// is where one holds none of them or does not read.
function movedPlotArea(current: string, pairs: readonly [Box, Box][], ownSheet: string): string | null {
	const boxes = addressBoxes(current, ownSheet)

	if (boxes === null) return null

	const out: string[] = []

	for (const box of boxes) {
		const inside = pairs.filter(
			([before]) =>
				before.sheet === box.sheet &&
				before.startRow >= box.startRow &&
				before.endRow <= box.endRow &&
				before.startCol >= box.startCol &&
				before.endCol <= box.endCol
		)

		if (inside.length === 0) return null

		const bound = (side: 0 | 1, pick: (box: Box) => number, low: boolean): number => {
			const values = inside.map(pair => pick(pair[side]))

			return low ? minOf(values) : maxOf(values)
		}
		const startRow = box.startRow + bound(1, b => b.startRow, true) - bound(0, b => b.startRow, true)
		const startCol = box.startCol + bound(1, b => b.startCol, true) - bound(0, b => b.startCol, true)
		const endRow = box.endRow + bound(1, b => b.endRow, false) - bound(0, b => b.endRow, false)
		const endCol = box.endCol + bound(1, b => b.endCol, false) - bound(0, b => b.endCol, false)

		if (startRow < 0 || startCol < 0 || endRow < startRow || endCol < startCol) return null

		out.push(odfAddress(`${cellName(startRow, startCol)}:${cellName(endRow, endCol)}`, box.sheet))
	}

	return out.join(" ")
}

// The object's content.xml with the chart edited as `now` says, proved by reading it back. `sheets`: the sheets (upper
// case) of the workbook it was read in, which reads the object's own table as literals; none given, its references to
// the table are read as such (a presentation's object).
export function patchObject(bytes: Uint8Array, was: ChartInfo, now: ChartInfo, ownSheet: string, sheets?: ReadonlySet<string>): Uint8Array {
	const object = objectMarkup(bytes)

	patch(object, was, now, ownSheet)

	const written = object.editor.serialize()
	const chart = chartOf(parseXml(written))

	if (chart === null) refuse("the written object does not read")

	const translated =
		sheets === undefined
			? translateChart(chart.chart, chart.styles)
			: translateObjectChart(chart.chart, chart.styles, written.length, sheets)

	if (translated === undefined) refuse("the written object does not read")

	const back = readChartInfo(parseXml(encodeUtf8(translated.markup)))

	if (back === null || translated.refusal !== null || !sameJson(shown(back), shown(now))) refuse("the chart reads back otherwise")

	return written
}

// A verdict as last proved, reused while the bytes it was proved from are the same array (a part's bytes are replaced,
// never changed in place): every edit asks again, and each would otherwise parse, patch and prove every chart edited
// earlier in the session. A refusal is kept as the error to throw again.
interface Proof<T> {
	readonly now: Uint8Array
	readonly ownSheet: string
	readonly result: T | ChartRefused
}

const chartProofs = new WeakMap<OdsChartSource, Proof<Uint8Array | null>>()

function proved<T>(known: Proof<T> | undefined, now: Uint8Array, ownSheet: string, prove: () => T, keep: (proof: Proof<T>) => void): T {
	if (known !== undefined && known.now === now && known.ownSheet === ownSheet) {
		if (known.result instanceof ChartRefused) throw known.result

		return known.result
	}

	try {
		const result = prove()

		keep({ now, ownSheet, result })

		return result
	} catch (error) {
		if (error instanceof ChartRefused) keep({ now, ownSheet, result: error })

		throw error
	}
}

// The object's content.xml with its chart as the part `now` shows it, null when it shows it already.
function objectAs(source: OdsSource, chart: OdsChartSource, read: Uint8Array, now: Uint8Array, ownSheet: string): Uint8Array | null {
	const was = infoOf(read)
	const edited = infoOf(now)

	if (!sameLook(was, edited)) refuse("a series' colours, lines, trendlines or error bars, or the chart style")
	if (sameJson(shown(was), shown(edited))) return null
	if (chart.refusal !== null) refuse(chart.refusal)

	const sheets = new Set(source.tables.map(table => table.name.toUpperCase()))

	return patchObject(chart.content, was, edited, ownSheet, sheets)
}

// The content.xml of an object of its own for the copy `now` of a chart, all its object holds with it (its own table);
// null for one the object does not take.
export function copiedObject(source: OdsSource, chart: OdsChartSource, now: Uint8Array): Uint8Array | null {
	const read = source.parts.get(chart.part)

	if (read === undefined) return null

	try {
		return objectAs(source, chart, read, now, source.tables[chart.table]?.name ?? "") ?? chart.content
	} catch (error) {
		if (error instanceof ChartRefused) return null

		throw error
	}
}

// The object's content.xml for a chart as it now is, null when it needs no writing.
function chartObject(source: OdsSource, chart: OdsChartSource, now: Uint8Array | null): Uint8Array | null {
	const read = source.parts.get(chart.part)

	if (now === null || read === undefined || now === read) return null

	const ownSheet = source.tables[chart.table]?.name ?? ""

	return proved(
		chartProofs.get(chart),
		now,
		ownSheet,
		() => objectAs(source, chart, read, now, ownSheet),
		proof => chartProofs.set(chart, proof)
	)
}

// Why the charts and their frames as they now are cannot be written to the OpenDocument file, null when they can (or
// nothing changed): asked once an edit ran, so an edit the file cannot hold is refused when made.
export function odsChartsRefusal(document: XlsxDocument): string | null {
	const source = odsSource(document.workbook)

	if (source === undefined || source.charts.length === 0) return null

	try {
		written(document, source)

		return null
	} catch (error) {
		if (error instanceof ChartRefused) return error.message

		throw error
	}
}

function written(document: XlsxDocument, source: OdsSource): OdsChartWrite {
	const book = chartBook(document.workbook)
	const replace: PartChange[] = []

	for (const chart of source.charts) {
		const object = chartObject(source, chart, book.bytes(chart.part))

		if (object !== null) replace.push({ name: `${chart.object}/content.xml`, bytes: object })
	}

	return { replace }
}

export async function writeOdsCharts(document: XlsxDocument, source: OdsSource): Promise<OdsChartWrite> {
	if (source.charts.length === 0) return NO_CHART_WRITE

	// Every chart part's source bytes read, so each one's state now is known.
	await chartBook(document.workbook).load(document)

	return written(document, source)
}
