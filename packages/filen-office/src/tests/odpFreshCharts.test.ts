import { describe, expect, it } from "vitest"
import { drawingTheme } from "../core/drawingml/color"
import { presentationChartObject } from "../core/odp/write/chartObject"
import { freshOdp } from "../core/odp/write/fresh"
import { slideRef, type ShapeNode } from "../core/presentation/model"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { FIXTURE_FIRST_SLIDE, fixtureDeck } from "./fixtures/presentation/deck"
import { openOdpFixture, page, slideOf } from "./odpFixtures"

// A converted deck's chart is an ODF chart object (ODF 1.3 Part 3 §11) reading a table of its own that holds the
// part's cached data (a presentation has no sheet the object could read), embedded as draw:object.

const C = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'

function series(index: number, name: string, values: readonly number[]): string {
	const points = (list: readonly (string | number)[]) =>
		`<c:ptCount val="${String(list.length)}"/>${list.map((value, k) => `<c:pt idx="${String(k)}"><c:v>${String(value)}</c:v></c:pt>`).join("")}`

	return (
		`<c:ser><c:idx val="${String(index)}"/><c:order val="${String(index)}"/>` +
		`<c:tx><c:strRef><c:f>Sheet1!$${"BC"[index] ?? "B"}$1</c:f><c:strCache>${points([name])}</c:strCache></c:strRef></c:tx>` +
		`<c:cat><c:strRef><c:f>Sheet1!$A$2:$A$4</c:f><c:strCache>${points(["North", "South", "West"])}</c:strCache></c:strRef></c:cat>` +
		`<c:val><c:numRef><c:f>Sheet1!$${"BC"[index] ?? "B"}$2:$${"BC"[index] ?? "B"}$4</c:f><c:numCache>${points(values)}</c:numCache></c:numRef></c:val></c:ser>`
	)
}

const CHART =
	`<c:chartSpace ${C}><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>` +
	`${series(0, "Sales", [4.5, 2, 3])}${series(1, "Costs", [1, 1.5, 2])}<c:axId val="1"/><c:axId val="2"/></c:barChart>` +
	'<c:catAx><c:axId val="1"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:crossAx val="1"/></c:valAx></c:plotArea></c:chart></c:chartSpace>'

describe("fresh ODP charts", () => {
	it("writes a chart part as an object reading its own table of the part's cached data", () => {
		const object = presentationChartObject(
			parseXml(encodeUtf8(CHART)),
			drawingTheme(undefined, () => undefined),
			"10cm",
			"6cm"
		)

		if (object === undefined) throw new Error("no object")

		const content = decodeUtf8(object.content)

		expect(content).toContain('chart:class="chart:bar"')
		expect(content).toMatch(/<table:table table:name="local-table">/u)
		// The header row names the series, the first column the categories, a column per series.
		expect(content).toMatch(
			/<table:table-header-rows><table:table-row><table:table-cell\/><table:table-cell office:value-type="string"><text:p>Sales<\/text:p>/u
		)
		expect(content).toContain('office:value="4.5"')
		expect(content).toContain("<text:p>West</text:p>")
		expect(content).toMatch(/chart:values-cell-range-address="&apos;local-table&apos;\.B2:&apos;local-table&apos;\.B4"/u)
		expect(content).toMatch(/chart:values-cell-range-address="&apos;local-table&apos;\.C2:&apos;local-table&apos;\.C4"/u)
	})

	it("puts a series' own name into the table, read by reference (no foreign attribute)", () => {
		const literal = CHART.replace(
			/<c:tx><c:strRef><c:f>Sheet1!\$B\$1<\/c:f><c:strCache>.*?<\/c:strCache><\/c:strRef><\/c:tx>/u,
			"<c:tx><c:v>Own name</c:v></c:tx>"
		)
		const object = presentationChartObject(
			parseXml(encodeUtf8(literal)),
			drawingTheme(undefined, () => undefined),
			"10cm",
			"6cm"
		)
		const content = object === undefined ? "" : decodeUtf8(object.content)

		expect(literal).toContain("Own name")
		expect(content).toContain("<text:p>Own name</text:p>")
		expect(content).not.toContain("loext:label-string")
		expect(content).toMatch(/chart:label-cell-address="&apos;local-table&apos;\.B1"/u)
	})

	it("embeds the object as draw:object with its manifest entry, and names a chart it cannot write", async () => {
		const deck = fixtureDeck(1)
		const slide = deck.nodes.get(slideRef(FIXTURE_FIRST_SLIDE))

		if (slide === undefined) throw new Error("fixture slide missing")

		const frame = (id: number, part: string): ShapeNode => ({
			id,
			name: `Chart ${String(id)}`,
			hidden: false,
			kind: "frame",
			xfrm: { x: 914_400, y: 914_400, cx: 3_600_000, cy: 2_160_000, rot: 0, flipH: false, flipV: false },
			frame: { kind: "chart", part }
		})

		slide.shapes.push(frame(70, "/ppt/charts/chart1.xml"), frame(71, "/ppt/charts/missing.xml"))

		const document = parseXml(encodeUtf8(CHART))
		const fresh = await freshOdp(deck, {
			theme: () => undefined,
			picture: () => Promise.resolve(undefined),
			chart: shape =>
				shape.frame?.kind === "chart" && shape.frame.part === "/ppt/charts/chart1.xml"
					? presentationChartObject(
							document,
							drawingTheme(undefined, () => undefined),
							"10cm",
							"6cm"
						)
					: undefined
		})

		if ("kind" in fresh) throw new Error(`refused ${fresh.reason}`)

		const part = (name: string) => {
			const change = fresh.parts.find(entry => entry.name === name)

			return change === undefined ? "" : decodeUtf8(change.bytes as Uint8Array)
		}

		expect(part("content.xml")).toMatch(/<draw:frame draw:name="Chart 70"[^>]*><draw:object xlink:href="\.\/Object 1"/u)
		expect(part("Object 1/content.xml")).toContain("<office:chart>")
		expect(part("META-INF/manifest.xml")).toContain(
			'manifest:full-path="Object 1/" manifest:media-type="application/vnd.oasis.opendocument.chart"'
		)
		expect(fresh.report.omitted["chart frame"]).toBe(1)
	})
})

type Points = readonly (string | number | null)[]

function cache(points: Points): string {
	return `<c:ptCount val="${String(points.length)}"/>${points.map((value, k) => (value === null ? "" : `<c:pt idx="${String(k)}"><c:v>${String(value)}</c:v></c:pt>`)).join("")}`
}

function source(local: string, ref: string, points: Points): string {
	const kind = points.some(point => typeof point === "string") ? "str" : "num"

	return `<c:${local}><c:${kind}Ref><c:f>${ref}</c:f><c:${kind}Cache>${cache(points)}</c:${kind}Cache></c:${kind}Ref></c:${local}>`
}

function xySeries(index: number, x: Points | string, y: Points): string {
	return (
		`<c:ser><c:idx val="${String(index)}"/><c:order val="${String(index)}"/>${source("tx", `Sheet1!$${"BDF"[index] ?? "B"}$1`, [`S${String(index + 1)}`])}` +
		`${typeof x === "string" ? x : source("xVal", `Sheet1!$${"ACE"[index] ?? "A"}$2:$${"ACE"[index] ?? "A"}$4`, x)}` +
		`${source("yVal", `Sheet1!$${"BDF"[index] ?? "B"}$2:$${"BDF"[index] ?? "B"}$4`, y)}</c:ser>`
	)
}

function plots(markup: string): string {
	return `<c:chartSpace ${C}><c:chart><c:plotArea>${markup}<c:valAx><c:axId val="1"/><c:crossAx val="2"/></c:valAx><c:valAx><c:axId val="2"/><c:crossAx val="1"/></c:valAx></c:plotArea></c:chart></c:chartSpace>`
}

const scatter = (series: string): string =>
	`<c:scatterChart><c:scatterStyle val="lineMarker"/>${series}<c:axId val="1"/><c:axId val="2"/></c:scatterChart>`

function converted(chart: string): { readonly content: Uint8Array; readonly lost: boolean } {
	const object = presentationChartObject(
		parseXml(encodeUtf8(chart)),
		drawingTheme(undefined, () => undefined),
		"10cm",
		"6cm"
	)

	if (object === undefined) throw new Error("no object")

	return object
}

// The object's own table, cells by their number, else their text.
function tableRows(content: Uint8Array): string[][] {
	return [...decodeUtf8(content).matchAll(/<table:table-row>(.*?)<\/table:table-row>/gu)].map(row =>
		[...(row[1] ?? "").matchAll(/<table:table-cell(?:\/>|([^>]*)>(.*?)<\/table:table-cell>)/gu)].map(
			cell => /office:value="([^"]*)"/u.exec(cell[1] ?? "")?.[1] ?? (cell[2] ?? "").replace(/<[^>]*>/gu, "")
		)
	)
}

// Each series' values and x range, without the table's name.
function seriesRanges(content: Uint8Array): (string | undefined)[][] {
	const plain = (address: string | undefined): string | undefined => address?.replaceAll("&apos;local-table&apos;.", "")

	return [...decodeUtf8(content).matchAll(/<chart:series ([^>]*?)(?:\/>|>(.*?)<\/chart:series>)/gu)].map(match => [
		plain(/chart:values-cell-range-address="([^"]*)"/u.exec(match[1] ?? "")?.[1]),
		plain(/chart:label-cell-address="([^"]*)"/u.exec(match[1] ?? "")?.[1]),
		plain(/<chart:domain table:cell-range-address="([^"]*)"/u.exec(match[2] ?? "")?.[1])
	])
}

// The x and y values a reopened object's series are drawn from.
async function reopenedPoints(content: Uint8Array): Promise<string[][]> {
	const opened = await openOdpFixture({
		body: page(
			'<draw:frame svg:x="0cm" svg:y="0cm" svg:width="12cm" svg:height="9cm"><draw:object xlink:href="./Object 1"/></draw:frame>'
		),
		extra: [
			{ name: "Object 1/content.xml", data: content, mediaType: "text/xml" },
			{ name: "Object 1/", data: new Uint8Array(), mediaType: "application/vnd.oasis.opendocument.chart" }
		]
	})
	const frame = (await slideOf(opened, 0)).shapes.find(shape => shape.frame?.kind === "chart")?.frame
	const document = frame?.kind === "chart" ? opened.parts.document(frame.part) : undefined
	const markup = document === undefined ? "" : decodeUtf8(document.bytes)

	return [...markup.matchAll(/<c:(xVal|yVal)>(.*?)<\/c:\1>/gu)].map(match =>
		[...(match[2] ?? "").matchAll(/<c:v>([^<]*)<\/c:v>/gu)].map(value => value[1] ?? "")
	)
}

describe("a scatter chart's x values", () => {
	it("puts x values of a series' own into a column before its values", async () => {
		const object = converted(plots(scatter(`${xySeries(0, [1, 2, 3], [4, 5, 6])}${xySeries(1, [10, 20, 30, 40], [7, 8, 9, 11])}`)))

		expect(object.lost).toBe(false)
		expect(tableRows(object.content)).toEqual([
			["", "S1", "", "S2"],
			["1", "4", "10", "7"],
			["2", "5", "20", "8"],
			["3", "6", "30", "9"],
			["", "", "40", "11"]
		])
		expect(seriesRanges(object.content)).toEqual([
			["B2:B5", "B1", "A2:A5"],
			["D2:D5", "D1", "C2:C5"]
		])
		expect(await reopenedPoints(object.content)).toEqual([
			["1", "2", "3"],
			["4", "5", "6"],
			["10", "20", "30", "40"],
			["7", "8", "9", "11"]
		])
	})

	it("keeps x values series share in the one column, whatever cells they came from", () => {
		const shared = converted(plots(scatter(`${xySeries(0, [1, 2, 3], [4, 5, 6])}${xySeries(1, [1, 2, 3], [7, 8, 9])}`)))

		expect(tableRows(shared.content)).toEqual([
			["", "S1", "S2"],
			["1", "4", "7"],
			["2", "5", "8"],
			["3", "6", "9"]
		])
		expect(seriesRanges(shared.content)).toEqual([
			["B2:B4", "B1", "A2:A4"],
			["C2:C4", "C1", "A2:A4"]
		])

		const again = converted(
			plots(scatter(`${xySeries(0, [1, 2, 3], [4, 5, 6])}${xySeries(1, [10, 20], [7, 8])}${xySeries(2, [10, 20], [9, 11])}`))
		)

		expect(seriesRanges(again.content)).toEqual([
			["B2:B4", "B1", "A2:A4"],
			["D2:D4", "D1", "C2:C4"],
			["E2:E4", "E1", "C2:C4"]
		])
	})

	it("keeps a later series' x values when the first has none", async () => {
		const object = converted(plots(scatter(`${xySeries(0, "", [4, 5, 6])}${xySeries(1, [10, 20, 30], [7, 8, 9])}`)))

		expect(object.lost).toBe(false)
		// The first series reads the first column, which holds no other series' x values.
		expect(tableRows(object.content).map(row => row[0])).not.toContain("10")
		expect(seriesRanges(object.content)).toEqual([
			["B2:B4", "B1", undefined],
			["D2:D4", "D1", "C2:C4"]
		])
		expect(await reopenedPoints(object.content)).toContainEqual(["10", "20", "30"])
	})

	it("reports x values no cells give as lost", () => {
		const literal = `<c:xVal><c:numLit>${cache([10, 20, 30])}</c:numLit></c:xVal>`

		expect(converted(plots(scatter(`${xySeries(0, [1, 2, 3], [4, 5, 6])}${xySeries(1, literal, [7, 8, 9])}`))).lost).toBe(true)
	})

	it("reports a series of blank x cells as lost where it takes another one's x values", () => {
		const uncached = "<c:xVal><c:numRef><c:f>Sheet1!$C$2:$C$4</c:f></c:numRef></c:xVal>"

		for (const blank of [[null, null, null], uncached]) {
			const beside = (x: Points): boolean =>
				converted(plots(scatter(`${xySeries(0, x, [4, 5, 6])}${xySeries(1, blank, [7, 8, 9])}`))).lost

			expect(beside([5, 6, 7])).toBe(true)
			// No x values to take.
			expect(beside([null, null, null])).toBe(false)
		}
	})

	it("keeps the categories and the x values of bars drawn with points", () => {
		const bars = series(0, "Sales", [4.5, 2, 3])
		const chart = (first: string): string =>
			plots(
				`<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${first}<c:axId val="1"/><c:axId val="2"/></c:barChart>${scatter(xySeries(1, [10, 20, 30], [7, 8, 9]))}`
			)
		const object = converted(chart(bars))

		expect(tableRows(object.content)[1]).toEqual(["North", "4.5", "10", "7"])
		expect(seriesRanges(object.content)).toEqual([
			["B2:B4", "B1", undefined],
			["D2:D4", "D1", "C2:C4"]
		])
		expect(decodeUtf8(object.content)).toContain(
			'<chart:categories table:cell-range-address="&apos;local-table&apos;.A2:&apos;local-table&apos;.A4"/>'
		)
		// Bars without categories are not labelled with the points' x values.
		expect(tableRows(converted(chart(bars.replace(/<c:cat>.*?<\/c:cat>/u, ""))).content)[1]).toEqual(["", "4.5", "10", "7"])
	})

	it("reports the categories of bars drawn after points as lost", () => {
		const bars = series(1, "Sales", [4.5, 2, 3])
		const chart = (x: Points | string, later: string): string =>
			plots(
				`${scatter(xySeries(0, x, [7, 8, 9]))}<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${later}<c:axId val="1"/><c:axId val="2"/></c:barChart>`
			)

		expect(converted(chart([10, 20, 30], bars)).lost).toBe(true)
		// The points have no x values either.
		expect(converted(chart("", bars)).lost).toBe(true)
		expect(converted(chart([10, 20, 30], bars.replace(/<c:cat>.*?<\/c:cat>/u, ""))).lost).toBe(false)
	})
})

describe("multi-level categories", () => {
	const leveled = (...levels: readonly Points[]): string =>
		CHART.replaceAll(
			/<c:cat>.*?<\/c:cat>/gu,
			`<c:cat><c:multiLvlStrRef><c:f>Sheet1!$A$2:$B$5</c:f><c:multiLvlStrCache><c:ptCount val="4"/>${levels
				.map(level => `<c:lvl>${cache(level).replace(/<c:ptCount[^>]*>/u, "")}</c:lvl>`)
				.join("")}</c:multiLvlStrCache></c:multiLvlStrRef></c:cat>`
		)
	const labels = (chart: string): (string | undefined)[] =>
		tableRows(converted(chart).content)
			.slice(1)
			.map(row => row[0])

	it("joins the levels outermost first, each outer value standing until the next, and reports the levels lost", () => {
		const chart = leveled(["Q1", "Q2", "Q1", "Q2"], ["2025", null, "2026", null], ["Plan", null, null, null])

		expect(labels(chart)).toEqual(["Plan 2025 Q1", "Plan 2025 Q2", "Plan 2026 Q1", "Plan 2026 Q2"])
		expect(converted(chart).lost).toBe(true)
	})

	it("leaves a single level as it is", () => {
		const chart = leveled(["Q1", "Q2", null, "Q4"])

		expect(labels(chart)).toEqual(["Q1", "Q2", "", "Q4"])
		expect(converted(chart).lost).toBe(false)
	})

	it("keeps the innermost level where the joined text grows past any axis", () => {
		const long = "x".repeat(400_000)

		expect(labels(leveled(["Q1", "Q2", "Q3", "Q4"], [long, null, null, null]))).toEqual(["Q1", "Q2", "Q3", "Q4"])
	})
})
