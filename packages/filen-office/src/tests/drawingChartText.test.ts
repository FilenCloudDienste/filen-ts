import { describe, expect, it } from "vitest"
import { estimateWidth, isWideChar, waterfallNames } from "../core/drawingml/chart/builder"
import { cachedText } from "../core/drawingml/chart/data"
import { CHART_TEXT_EN, convertChart, type ChartText } from "../core/drawingml/chart/index"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemFloat, ItemInt, ItemKind } from "../core/drawingml/displayList"
import { D, drawingReader } from "../core/drawingml/reader"
import { chartTextStamp } from "../core/xlsx/charts/render"
import { parseXml } from "../core/xml/index"

// The texts a chart draws: names read from several cells, the room they are given, and the words of the host's catalog.

const EMU = 9525
const PX_PER_PT = 4 / 3
const NS =
	'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'

const VALUES =
	'<c:val><c:numRef><c:f>S!B3:B4</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="2"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val>'
const AXES =
	'<c:catAx><c:axId val="1"/><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx>'

// The text of each cell, null for a blank one (which a cache leaves out).
function strings(cells: readonly (string | null)[]): string {
	const points = cells.map((cell, index) => (cell === null ? "" : `<c:pt idx="${index}"><c:v>${cell}</c:v></c:pt>`)).join("")

	return `<c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="${cells.length}"/>${points}</c:strCache></c:strRef>`
}

function series(index: number, tx: string, categories: readonly string[] = ["A", "B"]): string {
	return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx>${tx}</c:tx><c:cat>${strings(categories)}</c:cat>${VALUES}</c:ser>`
}

interface Label {
	readonly text: string
	readonly x: number
	readonly w: number
}

function drawn(part: string, chartText?: ChartText): Label[] {
	const { list } = convertChart(
		{ list: new DrawingList(), theme: drawingTheme(undefined, () => undefined), images: () => undefined, effects: false },
		parseXml(new TextEncoder().encode(part)),
		480 * EMU,
		320 * EMU,
		undefined,
		undefined,
		chartText
	)
	const out: Label[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.TEXT) continue

		const text = list.texts[list.itemInt(item, ItemInt.REF)]

		if (text?.kind !== "body") continue

		out.push({
			text: text.paragraphs.map(paragraph => paragraph.runs.map(run => run.text).join("")).join("\n"),
			x: list.itemFloat(item, ItemFloat.X),
			w: list.itemFloat(item, ItemFloat.WIDTH)
		})
	}

	return out
}

function labels(bars: string, options: { readonly dir?: string; readonly legend?: string } = {}): Label[] {
	const legend = options.legend === undefined ? "" : `<c:legend><c:legendPos val="${options.legend}"/></c:legend>`

	return drawn(
		`<c:chartSpace ${NS}><c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:barChart><c:barDir val="${options.dir ?? "col"}"/><c:grouping val="clustered"/>${bars}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}</c:plotArea>${legend}</c:chart></c:chartSpace>`
	)
}

function legendNames(...names: readonly string[]): string[] {
	return labels(names.map((name, index) => series(index, name)).join(""), { legend: "r" })
		.map(label => label.text)
		.slice(-names.length)
}

describe("series names of several cells", () => {
	it("joins the cells with a space and leaves blank ones out", () => {
		expect(legendNames(strings(["2019", "Q1"]), strings([null, "Q2"]))).toEqual(["2019 Q1", "Q2"])
		expect(legendNames(strings(["2019", "", "Q_x0041_"]))).toEqual(["2019 QA"])
	})

	it("keeps the name of one cell and the generated one of blank cells", () => {
		expect(legendNames(strings([" North  East "]), strings([null, null]), strings([""]), "<c:v>Literal</c:v>")).toEqual([
			" North  East ",
			"Series2",
			"Series3",
			"Literal"
		])
	})

	it("formats and joins the points of a number cache", () => {
		const cache = (points: string): string =>
			`<c:numRef><c:f>S!A1:A3</c:f><c:numCache><c:formatCode>0.0</c:formatCode><c:ptCount val="3"/>${points}</c:numCache></c:numRef>`

		expect(legendNames(cache('<c:pt idx="0"><c:v>2019</c:v></c:pt><c:pt idx="2"><c:v>4</c:v></c:pt>'), cache(""))).toEqual([
			"2019.0 4.0",
			"Series2"
		])
	})
})

describe("the cached text of a title's reference", () => {
	const text = (tx: string): string | undefined => {
		const reader = drawingReader(parseXml(new TextEncoder().encode(`<c:title ${NS}><c:tx>${tx}</c:tx></c:title>`)))

		return cachedText(reader, reader.child(reader.document.documentElement(), D.C, "tx"))
	}

	it("joins its non-empty points with a space", () => {
		expect(text(strings(["Sales", null, "", "Eur_x006F_pe"]))).toBe("Sales Europe")
		expect(text(strings(["Sales"]))).toBe("Sales")
	})

	it("tells an empty text from no cached point", () => {
		expect(text(strings([""]))).toBe("")
		expect(text(strings([null]))).toBeUndefined()
		expect(text("<c:strRef><c:f>S!A1</c:f></c:strRef>")).toBeUndefined()
	})
})

describe("chart and axis titles of several cells", () => {
	const titled = (tx: string): string[] => {
		const title = `<c:title><c:tx>${tx}</c:tx><c:overlay val="0"/></c:title>`
		const axes = AXES.replace('<c:axPos val="l"/>', `<c:axPos val="l"/>${title}`)
		const part = `<c:chartSpace ${NS}><c:chart>${title}<c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${series(0, strings(["S"]))}${series(1, strings(["T"]))}<c:axId val="1"/><c:axId val="2"/></c:barChart>${axes}</c:plotArea></c:chart></c:chartSpace>`

		return drawn(part).map(label => label.text)
	}

	it("draw their non-empty cells joined with a space", () => {
		expect(titled(strings(["Sales", null, "Europe"])).filter(text => text === "Sales Europe")).toHaveLength(2)
	})

	it("fall back to the generated words where no cell is cached", () => {
		expect(titled(strings([null, null]))).toEqual(expect.arrayContaining(["Chart Title", "Axis Title"]))
	})
})

describe("the estimated width of a text", () => {
	const NAME = "第一季度销售总额统计"

	it("counts a wide character as one em, a surrogate pair as one character", () => {
		expect(estimateWidth(NAME, 10)).toBeCloseTo(10 * 10 * PX_PER_PT, 6)
		expect(estimateWidth("한국 AB", 10)).toBeCloseTo((2 + 3 * 0.6) * 10 * PX_PER_PT, 6)
		expect(estimateWidth("😀𠮷", 10)).toBeCloseTo(2 * 10 * PX_PER_PT, 6)
		// The widest line, not the longest one.
		expect(estimateWidth(`abcdef\n${NAME.slice(0, 5)}\nab`, 10)).toBeCloseTo(5 * 10 * PX_PER_PT, 6)
	})

	it("keeps 0.6 em for every other character", () => {
		for (const text of ["", "a", "Quarter 1", "Größe", "Привет"])
			expect(estimateWidth(text, 10)).toBe(text.length * 10 * PX_PER_PT * 0.6)
	})

	it("tells wide characters by their code point", () => {
		expect([..."a…é"].some(char => isWideChar(char.codePointAt(0) ?? 0))).toBe(false)
		expect([..."あ中한😀"].every(char => isWideChar(char.codePointAt(0) ?? 0))).toBe(true)
	})

	it("keeps wide category names of a horizontal bar chart inside it", () => {
		const label = labels(series(0, strings(["S"]), [NAME, "B"]), { dir: "bar" }).find(entry => entry.text === NAME)

		expect(label?.w).toBeGreaterThanOrEqual(NAME.length * 10 * PX_PER_PT)
		expect(label?.x).toBeGreaterThanOrEqual(0)
	})

	it("keeps wide legend entries apart", () => {
		const [first, second] = labels(series(0, strings([NAME])) + series(1, strings(["销售总额"])), { legend: "b" }).slice(-2)

		expect(first?.text).toBe(NAME)
		expect(second?.x).toBeGreaterThan((first?.x ?? 0) + NAME.length * 10 * PX_PER_PT)
	})
})

describe("the words of the host's catalog", () => {
	const GERMAN: ChartText = { series: "Datenreihe{n}", chartTitle: "Diagrammtitel", axisTitle: "Achsentitel" }

	it("names a waterfall's bars, in English where the host names none", () => {
		expect(waterfallNames(CHART_TEXT_EN)).toEqual(["Increase", "Decrease", "Total"])
		expect(waterfallNames({ ...GERMAN, increase: "Zunahme", total: "Summe" })).toEqual(["Zunahme", "Decrease", "Summe"])
	})

	it("draws a waterfall's legend with them, in the room they need", () => {
		const part =
			'<cx:chartSpace xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex"><cx:chartData><cx:data id="0"><cx:numDim type="val"><cx:f>S!B1:B2</cx:f><cx:lvl ptCount="2" formatCode="General"><cx:pt idx="0">3</cx:pt><cx:pt idx="1">-2</cx:pt></cx:lvl></cx:numDim></cx:data></cx:chartData><cx:chart><cx:plotArea><cx:plotAreaRegion><cx:series layoutId="waterfall"><cx:dataId val="0"/></cx:series></cx:plotAreaRegion></cx:plotArea><cx:legend pos="r" align="ctr" overlay="0"/></cx:chart></cx:chartSpace>'
		const own = { increase: "Zunahme gegenüber dem Vorjahr", decrease: "Abnahme", total: "Summe" }
		const words = Object.values(own)
		const shown = drawn(part, { ...GERMAN, ...own })
		const legend = shown.filter(label => words.includes(label.text))
		const left = Math.min(...legend.map(label => label.x))

		expect(legend.map(label => label.text)).toEqual(words)
		expect(shown.some(label => /Increase|Decrease|Total/.test(label.text))).toBe(false)
		for (const label of shown) if (!legend.includes(label)) expect(label.x + label.w).toBeLessThanOrEqual(left)
	})

	it("stamps a drawing with every word it may hold", () => {
		const words: readonly ChartText[] = [
			GERMAN,
			{ ...GERMAN, series: "Reihe{n}" },
			{ ...GERMAN, chartTitle: "Titel" },
			{ ...GERMAN, axisTitle: "Titel" },
			{ ...GERMAN, displayUnits: { millions: "Millionen" } },
			{ ...GERMAN, displayUnits: { millions: "Mio." } },
			{ ...GERMAN, other: "Andere" },
			{ ...GERMAN, increase: "Zunahme" },
			{ ...GERMAN, decrease: "Zunahme" },
			{ ...GERMAN, total: "Zunahme" }
		]

		expect(chartTextStamp(CHART_TEXT_EN)).toBe("")
		expect(new Set(words.map(chartTextStamp)).size).toBe(words.length)
		expect(chartTextStamp({ ...GERMAN })).toBe(chartTextStamp(GERMAN))
	})
})
