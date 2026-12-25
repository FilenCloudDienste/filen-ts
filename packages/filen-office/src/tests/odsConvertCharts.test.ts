import { describe, expect, it } from "vitest"
import { drawingTheme } from "../core/drawingml/color"
import { chartOf, translateChart } from "../core/ods/charts/read"
import { chartObject, type ChartObject } from "../core/ods/convert/chart"
import { readChartInfo } from "../core/xlsx/charts/model"
import { encodeUtf8, parseXml } from "../core/xml/index"

// The points and pies of a chart part converted to an ODF chart object: colours a point states itself, colours varied
// by point only where a chart varies them, and a pie's direction and categories.

const C = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
const AXES =
	'<c:catAx><c:axId val="1"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx>'
const VARY = '<c:varyColors val="1"/>'
const PLAIN = '<c:varyColors val="0"/>'

function rgb(color: string): string {
	return `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`
}

function point(index: number, fill: string): string {
	return `<c:dPt><c:idx val="${String(index)}"/><c:spPr>${fill}</c:spPr></c:dPt>`
}

function series(index: number, inner = "", count: number | null = 3): string {
	const column = "BC"[index] ?? "B"
	const cache = count === null ? "" : `<c:numCache><c:ptCount val="${String(count)}"/></c:numCache>`

	return (
		`<c:ser><c:idx val="${String(index)}"/><c:order val="${String(index)}"/>${inner}<c:cat><c:strRef><c:f>Data!$A$1:$A$3</c:f></c:strRef></c:cat>` +
		`<c:val><c:numRef><c:f>Data!$${column}$1:$${column}$3</c:f>${cache}</c:numRef></c:val></c:ser>`
	)
}

function part(plots: string, axes = ""): string {
	return `<c:chartSpace ${C}><c:chart><c:plotArea>${plots}${axes}</c:plotArea></c:chart></c:chartSpace>`
}

function bars(vary: string, content: string): string {
	return part(
		`<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${vary}${content}<c:axId val="1"/><c:axId val="2"/></c:barChart>`,
		AXES
	)
}

function round(element: "pieChart" | "doughnutChart", content: string): string {
	return part(`<c:${element}>${VARY}${content}<c:firstSliceAng val="90"/></c:${element}>`)
}

function convert(markup: string): ChartObject {
	const object = chartObject(
		parseXml(encodeUtf8(markup)),
		drawingTheme(undefined, () => undefined),
		"Data",
		"10cm",
		"6cm"
	)

	if (object === null) throw new Error("no object")

	return object
}

// The properties a chart style holds, of its chart or its graphic part.
function properties(content: string, style: string | undefined, kind: "chart" | "graphic"): string | undefined {
	const markup = content.split("<style:style ").find(one => one.startsWith(`style:name="${style ?? ""}"`))

	return new RegExp(`<style:${kind}-properties ([^>]*)/>`, "u").exec(markup ?? "")?.[1]
}

// Per series, its points: each one's graphic properties, or how many it stands for when it has no style.
function points(content: string): string[][] {
	return [...content.matchAll(/<chart:series .*?<\/chart:series>/gu)].map(one =>
		[...one[0].matchAll(/<chart:data-point([^>]*)\/>/gu)].map(([, attributes = ""]) => {
			const style = /chart:style-name="(\w+)"/u.exec(attributes)?.[1]

			return style === undefined
				? `plain ${/chart:repeated="(\d+)"/u.exec(attributes)?.[1] ?? "1"}`
				: (properties(content, style, "graphic") ?? "no graphic")
		})
	)
}

function filled(color: string): string {
	return `draw:fill="solid" draw:fill-color="#${color}"`
}

function readBack(content: string): string {
	const held = chartOf(parseXml(encodeUtf8(content)))

	if (held === null) throw new Error("no chart")

	const translated = translateChart(held.chart, held.styles)

	expect(translated.refusal).toBeNull()

	return translated.markup
}

describe("chart points to ODF", () => {
	it("keeps the colour a bar states itself in a chart that does not vary its colours", () => {
		const object = convert(bars(PLAIN, series(0, point(1, rgb("FF0000")))))

		expect(points(object.content)).toEqual([["plain 1", filled("ff0000"), "plain 1"]])
		expect(object.lost).toBe(false)
	})

	it("writes no points for bars that vary nothing and fill nothing of their own", () => {
		const bare = '<c:dPt><c:idx val="1"/><c:bubble3D val="0"/></c:dPt>'

		expect(points(convert(bars(PLAIN, series(0))).content)).toEqual([[]])
		expect(points(convert(bars("", series(0))).content)).toEqual([[]])
		expect(points(convert(bars(PLAIN, series(0, bare))).content)).toEqual([[]])
	})

	it("varies the points of a single series of bars, not those of several or of an area", () => {
		const area = part(`<c:areaChart>${VARY}${series(0)}<c:axId val="1"/><c:axId val="2"/></c:areaChart>`, AXES)

		expect(points(convert(bars(VARY, series(0))).content)).toEqual([[filled("4472c4"), filled("ed7d31"), filled("a5a5a5")]])
		expect(points(convert(bars(VARY, series(0) + series(1))).content)).toEqual([[], []])
		expect(points(convert(area).content)).toEqual([[]])
	})

	it("counts the series of the plot, not of the chart", () => {
		const line = `<c:lineChart>${PLAIN}${series(1)}<c:axId val="1"/><c:axId val="2"/></c:lineChart>`
		const combined = bars(VARY, series(0)).replace("</c:barChart>", `</c:barChart>${line}`)

		expect(points(convert(combined).content)).toEqual([[filled("4472c4"), filled("ed7d31"), filled("a5a5a5")], []])
	})

	it("keeps a slice of no fill unfilled", () => {
		const object = convert(round("doughnutChart", series(0, point(2, "<a:noFill/>"))))

		expect(points(object.content)).toEqual([[filled("4472c4"), filled("ed7d31"), 'draw:fill="none"']])
		expect(object.lost).toBe(false)
		expect(readBack(object.content)).toMatch(/<c:idx val="2"\/><c:bubble3D val="0"\/><c:spPr><a:noFill\/>/u)
	})

	it("counts a point's pattern as lost and leaves the point its series' colour", () => {
		const object = convert(bars(PLAIN, series(0, point(1, '<a:pattFill prst="pct5"/>'))))

		expect(points(object.content)).toEqual([[]])
		expect(object.lost).toBe(true)
	})

	it("reaches a point the value cache does not count, within the bound", () => {
		const own = point(-1, rgb("00FF00")) + point(1, rgb("FF0000")) + point(1024, rgb("0000FF"))

		expect(points(convert(bars(PLAIN, series(0, own, null))).content)).toEqual([["plain 1", filled("ff0000")]])
	})

	it("keeps the outline a point states itself, of a hollow bar too", () => {
		const outline = `<a:ln w="19050">${rgb("4472C4")}</a:ln>`
		const stroked = 'draw:stroke="solid" svg:stroke-color="#4472c4"'
		const hollow = convert(bars(PLAIN, series(0, point(1, `<a:noFill/>${outline}`))))

		expect(points(hollow.content)).toEqual([["plain 1", `draw:fill="none" ${stroked}`, "plain 1"]])
		expect(hollow.lost).toBe(false)
		expect(points(convert(readBack(hollow.content)).content)).toEqual([["plain 1", `draw:fill="none" ${stroked}`]])
		expect(points(convert(bars(PLAIN, series(0, point(1, outline)))).content)).toEqual([["plain 1", stroked, "plain 1"]])
		expect(points(convert(round("pieChart", series(0, point(0, `${rgb("FF0000")}<a:ln><a:noFill/></a:ln>`)))).content)).toEqual([
			[`${filled("ff0000")} draw:stroke="none"`, filled("ed7d31"), filled("a5a5a5")]
		])
		expect(convert(bars(PLAIN, series(0, point(1, '<a:ln><a:pattFill prst="pct5"/></a:ln>')))).lost).toBe(true)
	})

	it("carries a bar's own colour through the reader and back", () => {
		const markup = readBack(convert(bars(PLAIN, series(0, point(1, rgb("FF0000"))))).content)

		expect(points(convert(markup).content)).toEqual([["plain 1", filled("ff0000")]])
	})
})

describe("chart titles to ODF", () => {
	it("keeps the line breaks and fields of a title", () => {
		const title =
			'<c:title><c:tx><c:rich><a:p><a:r><a:t>Sales</a:t></a:r><a:br/><a:fld id="{1}" type="datetime1"><a:t>2025</a:t></a:fld></a:p></c:rich></c:tx></c:title>'
		const { content } = convert(bars(PLAIN, series(0)).replace("<c:plotArea>", `${title}<c:plotArea>`))

		expect(content).toContain("<chart:title><text:p>Sales<text:line-break/>2025</text:p></chart:title>")
		expect(readChartInfo(parseXml(encodeUtf8(readBack(content))))?.title).toBe("Sales\n2025")
	})
})

describe("pies to ODF", () => {
	for (const [element, type, chartClass] of [
		["pieChart", "pie", "chart:circle"],
		["doughnutChart", "doughnut", "chart:ring"]
	] as const)
		it(`writes a ${type} clockwise with its categories, on hidden axes`, () => {
			const { content } = convert(round(element, series(0)))
			const x =
				/<chart:axis chart:dimension="x" chart:name="primary-x" chart:style-name="(\w+)"><chart:categories table:cell-range-address="Data\.A1:Data\.A3"\/><\/chart:axis>/u.exec(
					content
				)?.[1]
			const y = /<chart:axis chart:dimension="y" chart:name="primary-y" chart:style-name="(\w+)"\/>/u.exec(content)?.[1]

			expect(properties(content, x, "chart")).toBe('chart:visible="false" chart:reverse-direction="false"')
			expect(properties(content, y, "chart")).toBe('chart:visible="false" chart:reverse-direction="true"')
			expect(content).toMatch(new RegExp(`<chart:chart [^>]*chart:class="${chartClass}"`, "u"))
			expect(content).not.toContain("chart:wall")
			expect(content).not.toContain("chart:attached-axis")

			const info = readChartInfo(parseXml(encodeUtf8(readBack(content))))

			expect(info?.axes).toEqual([])
			expect(info?.plots.map(plot => plot.type)).toEqual([type])
			expect(info?.plots[0]?.series[0]?.categories).toBe("Data!$A$1:$A$3")
		})

	it("leaves a ring's series the class of their chart", () => {
		expect(convert(round("doughnutChart", series(0))).content).not.toMatch(/<chart:series [^>]*chart:class/u)
		expect(convert(round("pieChart", series(0))).content).toMatch(/<chart:series [^>]*chart:class="chart:circle"/u)
	})
})
