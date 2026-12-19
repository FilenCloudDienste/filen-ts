import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { SheetSessionApi } from "../core/sheet/protocol"
import { newChartPart } from "../core/xlsx/charts/create"
import type { SheetChartEdit } from "../core/xlsx/charts/edit"
import { readChartInfo } from "../core/xlsx/charts/model"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { XsdOracle, xsdOracleMissing } from "./oracles/xsd"
import { changeOf, refusalOf } from "./sheetNotesFixtures"
import { A, C, CHART_PART, KEPT, SOLD, barChart, chartFixture, openCharts, partText } from "./sheetChartFixtures"

// The chart editor's look edits: a series' colour, line, markers, trendline and error bars, the chart style's
// colours, and radar charts. Each is written in schema order with the rest as written, read back as the editor shows
// it, undone exactly, and refused where the plot cannot hold it. Every edited part is checked against the ECMA-376
// chart schema when xmllint and the schemas are there.

const MISSING = xsdOracleMissing()
let oracle: XsdOracle | null = null

beforeAll(() => {
	oracle = MISSING === undefined ? new XsdOracle() : null
})

afterAll(() => {
	oracle?.dispose()
})

function valid(text: string): void {
	if (oracle === null) return

	expect([...(oracle.validate([encodeUtf8(text)])[0]?.keys() ?? [])]).toEqual([])
}

async function saved(session: SheetSessionApi): Promise<string> {
	const result = await session.save()

	if (!result.ok) throw new Error(result.message)

	return partText(result.bytes, CHART_PART)
}

function info(text: string) {
	const read = readChartInfo(parseXml(encodeUtf8(text)))

	if (read === null) throw new Error("no chart")

	return read
}

async function editing(
	edits: readonly SheetChartEdit[],
	chart = barChart([SOLD, KEPT])
): Promise<{ session: SheetSessionApi; sheet: number; text: string; source: string }> {
	const { session, sheets, bytes } = await openCharts(chartFixture(chart))
	const sheet = sheets[0] ?? 0

	for (const edit of edits) changeOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit }))

	const text = await saved(session)

	valid(text)

	return { session, sheet, text, source: partText(bytes, CHART_PART) }
}

async function refused(edit: SheetChartEdit, before: readonly SheetChartEdit[] = [], chart = barChart([SOLD, KEPT])): Promise<unknown> {
	const { session, sheets } = await openCharts(chartFixture(chart))
	const sheet = sheets[0] ?? 0

	for (const step of before) changeOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: step }))

	const reason = refusalOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit }))

	session.close()

	return reason
}

const RED = { kind: "rgb", rgb: "FF0000" } as const

describe("series look", () => {
	it("reads a series as automatic when it sets nothing of its own", async () => {
		const { text, session } = await editing([])
		const series = info(text).plots[0]?.series[0]

		expect(series?.format).toEqual({ color: { kind: "auto" }, dash: null, width: null, marker: null, markerSize: null })
		expect(series?.trendlines).toEqual([])
		expect(series?.errorBars).toEqual([])
		expect(info(text).style).toBe(2)
		session.close()
	})

	it("fills a bar series, draws its border, and makes both automatic again", async () => {
		const set = await editing([
			{ kind: "series.format", series: 0, id: 0, format: { color: "ff0000" } },
			{ kind: "series.format", series: 0, id: 0, format: { dash: "sysDash", width: 1.5 } }
		])
		const format = info(set.text).plots[0]?.series[0]?.format

		expect(format).toMatchObject({ color: RED, dash: "sysDash", width: 1.5 })
		expect(set.text).toContain(
			'<c:tx><c:strRef><c:f>Data!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Sold</c:v></c:pt></c:strCache></c:strRef></c:tx>' +
				'<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:ln w="19050"><a:prstDash val="sysDash"/></a:ln></c:spPr><c:invertIfNegative val="0"/>'
		)
		set.session.close()

		const reset = await editing(
			[{ kind: "series.format", series: 0, id: 0, format: { color: null, dash: null, width: null } }],
			set.text
		)

		expect(reset.text).not.toContain("<c:spPr>")
		expect(info(reset.text).plots[0]?.series[0]?.format.color).toEqual({ kind: "auto" })
		reset.session.close()
	})

	it("keeps what else a series' shape properties hold, and declares DrawingML where the part binds it to no prefix", async () => {
		// The part binds DrawingML main to no prefix of its own; the first series' spPr binds it to d.
		const withPrefix = barChart([SOLD, KEPT])
			.replace(` xmlns:a="${A}"`, "")
			.replace('<c:invertIfNegative val="0"/>', `<c:spPr xmlns:d="${A}"><d:effectLst/></c:spPr><c:invertIfNegative val="0"/>`)
		const { text, session } = await editing([{ kind: "series.format", series: 0, id: 0, format: { color: "00FF00" } }], withPrefix)

		expect(text).toContain(`<c:spPr xmlns:d="${A}"><d:solidFill><d:srgbClr val="00FF00"/></d:solidFill><d:effectLst/></c:spPr>`)
		session.close()

		const bare = await editing([{ kind: "series.format", series: 1, id: 1, format: { color: "0000FF" } }], withPrefix)

		expect(bare.text).toContain(`<c:spPr xmlns:a="${A}"><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></c:spPr>`)
		expect(info(bare.text).plots[0]?.series[1]?.format.color).toEqual({ kind: "rgb", rgb: "0000FF" })
		bare.session.close()
	})

	it("colours a line series' line and markers, sets its marker, and hides its line", async () => {
		const { text, session } = await editing([
			{ kind: "type", plot: 0, type: "line" },
			{ kind: "series.format", series: 0, id: 0, format: { color: "FF0000", marker: "diamond", markerSize: 9 } },
			{ kind: "series.format", series: 1, id: 1, format: { dash: "none" } }
		])
		const [sold, kept] = info(text).plots[0]?.series ?? []

		expect(sold?.format).toMatchObject({ color: RED, marker: "diamond", markerSize: 9 })
		expect(text).toContain(
			'<c:spPr><a:ln><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln></c:spPr><c:marker><c:symbol val="diamond"/><c:size val="9"/>' +
				'<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln></c:spPr></c:marker>'
		)
		expect(kept?.format.dash).toBe("none")
		expect(text).toContain("<c:spPr><a:ln><a:noFill/></a:ln></c:spPr>")
		session.close()
	})

	it("colours the markers of a series without a line and keeps its line hidden", async () => {
		const hidden = await editing([
			{ kind: "type", plot: 0, type: "line" },
			{ kind: "series.format", series: 0, id: 0, format: { dash: "none" } }
		])

		hidden.session.close()

		// As Excel writes a scatter series of markers only.
		const markersOnly = hidden.text.replace(
			"<c:spPr><a:ln><a:noFill/></a:ln></c:spPr>",
			'<c:spPr><a:ln w="25400" cap="rnd"><a:noFill/><a:round/></a:ln></c:spPr>'
		)
		const { text, session } = await editing([{ kind: "series.format", series: 0, id: 0, format: { color: "00FF00" } }], markersOnly)

		expect(text).toContain(
			'<c:spPr><a:ln w="25400" cap="rnd"><a:noFill/><a:round/></a:ln></c:spPr><c:marker><c:spPr><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>'
		)
		expect(info(text).plots[0]?.series[0]?.format).toMatchObject({ color: { kind: "rgb", rgb: "00FF00" }, dash: "none" })
		session.close()

		const automatic = await editing([{ kind: "series.format", series: 0, id: 0, format: { color: null } }], text)

		expect(info(automatic.text).plots[0]?.series[0]?.format).toMatchObject({ color: { kind: "auto" }, dash: "none" })
		automatic.session.close()
	})

	it("fills a filled radar series rather than drawing its line, and takes no markers there", async () => {
		const radar = await editing([{ kind: "type", plot: 0, type: "radar" }])

		radar.session.close()

		const filled = radar.text.replace('<c:radarStyle val="marker"/>', '<c:radarStyle val="filled"/>')
		const { text, session } = await editing([{ kind: "series.format", series: 0, id: 0, format: { color: "FF0000" } }], filled)
		const plot = info(text).plots[0]

		expect(plot?.filled).toBe(true)
		expect(plot?.series[0]?.format.color).toEqual(RED)
		expect(text).toContain('<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>')
		expect(text).not.toContain("<c:marker>")
		session.close()
		expect(await refused({ kind: "series.format", series: 0, format: { marker: "circle" } }, [], filled)).toBe("chartUnsupported")
	})

	it("refuses a colour of its own on a pie series, markers on bars and values it cannot write", async () => {
		expect(
			await refused({ kind: "series.format", series: 0, format: { color: "FF0000" } }, [{ kind: "type", plot: 0, type: "pie" }])
		).toBe("chartUnsupported")
		expect(await refused({ kind: "series.format", series: 0, format: { marker: "circle" } })).toBe("chartUnsupported")
		expect(await refused({ kind: "series.format", series: 0, format: { color: "red" } })).toBe("chartValue")
		expect(await refused({ kind: "series.format", series: 0, format: { width: 0 } })).toBe("chartValue")
		expect(await refused({ kind: "series.format", series: 0, format: { width: Number.NaN } })).toBe("chartValue")
		expect(
			await refused({ kind: "series.format", series: 0, format: { markerSize: 1 } }, [{ kind: "type", plot: 0, type: "line" }])
		).toBe("chartValue")
	})

	it("undoes a look edit exactly", async () => {
		const { session, sheets, bytes } = await openCharts(chartFixture(barChart([SOLD, KEPT])))
		const sheet = sheets[0] ?? 0

		changeOf(
			await session.command({
				type: "chart.edit",
				sheet,
				part: CHART_PART,
				edit: { kind: "series.format", series: 1, id: 1, format: { color: "123456", dash: "dash" } }
			})
		)
		await session.undo()
		expect(await saved(session)).toBe(partText(bytes, CHART_PART))
		session.close()
	})
})

describe("trendlines and error bars", () => {
	it("adds a trendline, changes its kind and forecast, and removes it", async () => {
		const added = await editing([{ kind: "series.trendline", series: 0, id: 0, trendline: { type: "poly", order: 3, forward: 2 } }])

		expect(info(added.text).plots[0]?.series[0]?.trendlines).toEqual([
			{ type: "poly", order: 3, period: null, forward: 2, backward: null }
		])
		expect(added.text).toContain(
			'<c:trendline><c:trendlineType val="poly"/><c:order val="3"/><c:forward val="2"/><c:dispRSqr val="0"/><c:dispEq val="0"/></c:trendline><c:cat>'
		)
		added.session.close()

		const moving = await editing(
			[{ kind: "series.trendline", series: 0, id: 0, trendline: { type: "movingAvg", period: 4 } }],
			added.text
		)

		expect(info(moving.text).plots[0]?.series[0]?.trendlines).toEqual([
			{ type: "movingAvg", order: null, period: 4, forward: null, backward: null }
		])
		moving.session.close()

		const removed = await editing([{ kind: "series.trendline", series: 0, id: 0, trendline: null }], moving.text)

		expect(removed.text).not.toContain("trendline")
		removed.session.close()
	})

	it("keeps a trendline's order or period when its kind is chosen again without one", async () => {
		const poly = await editing([
			{ kind: "series.trendline", series: 0, id: 0, trendline: { type: "poly", order: 4 } },
			{ kind: "series.trendline", series: 0, id: 0, trendline: { type: "poly" } }
		])

		expect(info(poly.text).plots[0]?.series[0]?.trendlines[0]?.order).toBe(4)
		poly.session.close()

		const moving = await editing([
			{ kind: "series.trendline", series: 0, id: 0, trendline: { type: "movingAvg", period: 5 } },
			{ kind: "series.trendline", series: 0, id: 0, trendline: { type: "movingAvg" } }
		])

		expect(info(moving.text).plots[0]?.series[0]?.trendlines[0]?.period).toBe(5)
		moving.session.close()

		// Another kind starts from the default.
		const changed = await editing([{ kind: "series.trendline", series: 0, id: 0, trendline: { type: "movingAvg" } }], poly.text)

		expect(info(changed.text).plots[0]?.series[0]?.trendlines[0]?.period).toBe(2)
		changed.session.close()
	})

	it("keeps a trendline's own name, line and equation when its kind changes", async () => {
		const own =
			'<c:trendline><c:name>Fit</c:name><c:spPr><a:ln w="12700"/></c:spPr><c:trendlineType val="linear"/><c:intercept val="1"/>' +
			'<c:dispRSqr val="1"/><c:dispEq val="1"/></c:trendline>'
		const chart = barChart([SOLD, KEPT]).replace('<c:invertIfNegative val="0"/><c:cat>', `<c:invertIfNegative val="0"/>${own}<c:cat>`)
		const { text, session } = await editing([{ kind: "series.trendline", series: 0, trendline: { type: "exp" } }], chart)

		expect(text).toContain(
			'<c:trendline><c:name>Fit</c:name><c:spPr><a:ln w="12700"/></c:spPr><c:trendlineType val="exp"/><c:intercept val="1"/><c:dispRSqr val="1"/><c:dispEq val="1"/></c:trendline>'
		)
		session.close()
	})

	it("refuses a trendline on a stacked or pie plot, and an order out of range", async () => {
		expect(
			await refused({ kind: "series.trendline", series: 0, trendline: { type: "linear" } }, [
				{ kind: "type", plot: 0, type: "column", grouping: "stacked" }
			])
		).toBe("chartUnsupported")
		expect(
			await refused({ kind: "series.trendline", series: 0, trendline: { type: "linear" } }, [{ kind: "type", plot: 0, type: "pie" }])
		).toBe("chartUnsupported")
		expect(await refused({ kind: "series.trendline", series: 0, trendline: { type: "poly", order: 7 } })).toBe("chartValue")
		expect(await refused({ kind: "series.trendline", series: 0, trendline: { type: "linear", forward: -1 } })).toBe("chartValue")
	})

	it("sets error bars as a percentage, then the standard error, and removes them", async () => {
		const set = await editing([
			{ kind: "series.errorBars", series: 0, id: 0, errorBars: { type: "plus", valueType: "percentage", value: 10, endCap: false } }
		])

		expect(info(set.text).plots[0]?.series[0]?.errorBars).toEqual([
			{ direction: null, type: "plus", valueType: "percentage", value: 10, endCap: false }
		])
		expect(set.text).toContain(
			'<c:errBars><c:errBarType val="plus"/><c:errValType val="percentage"/><c:noEndCap val="1"/><c:val val="10"/></c:errBars><c:cat>'
		)
		set.session.close()

		const standard = await editing(
			[{ kind: "series.errorBars", series: 0, id: 0, errorBars: { type: "both", valueType: "stdErr", endCap: true } }],
			set.text
		)

		expect(standard.text).toContain(
			'<c:errBars><c:errBarType val="both"/><c:errValType val="stdErr"/><c:noEndCap val="0"/></c:errBars>'
		)
		standard.session.close()

		const removed = await editing([{ kind: "series.errorBars", series: 0, id: 0, errorBars: null }], standard.text)

		expect(removed.text).not.toContain("errBars")
		removed.session.close()
	})

	it("writes a scatter series' error bars along y, keeping those along x", async () => {
		const { text, session } = await editing([
			{ kind: "type", plot: 0, type: "scatter" },
			{ kind: "series.errorBars", series: 0, errorBars: { type: "both", valueType: "fixedVal", value: 2, endCap: true } }
		])

		expect(info(text).plots[0]?.series[0]?.errorBars).toEqual([
			{ direction: "y", type: "both", valueType: "fixedVal", value: 2, endCap: true }
		])
		session.close()
	})

	it("refuses error bars on a pie and a negative amount", async () => {
		expect(
			await refused({ kind: "series.errorBars", series: 0, errorBars: { type: "both", valueType: "stdErr", endCap: true } }, [
				{ kind: "type", plot: 0, type: "doughnut" }
			])
		).toBe("chartUnsupported")
		expect(
			await refused({
				kind: "series.errorBars",
				series: 0,
				errorBars: { type: "both", valueType: "fixedVal", value: -1, endCap: true }
			})
		).toBe("chartValue")
	})
})

describe("chart style", () => {
	it("writes the style before the chart, and its colours replace the series' own and their points'", async () => {
		const point =
			'<c:dPt><c:idx val="1"/><c:invertIfNegative val="0"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:ln w="9525"/></c:spPr></c:dPt>'
		const chart = barChart([SOLD, KEPT]).replace('<c:invertIfNegative val="0"/><c:cat>', `<c:invertIfNegative val="0"/>${point}<c:cat>`)
		const { text, session } = await editing(
			[
				{ kind: "series.format", series: 0, format: { color: "FF0000", width: 2 } },
				{ kind: "style", style: 10 }
			],
			chart
		)

		expect(info(text).style).toBe(10)
		expect(text).toContain('<c:roundedCorners val="0"/><c:style val="10"/><c:chart>')
		expect(info(text).plots[0]?.series.map(series => series.format.color)).toEqual([{ kind: "auto" }, { kind: "auto" }])
		// The border stays: only colours go.
		expect(info(text).plots[0]?.series[0]?.format.width).toBe(2)
		expect(text).toContain(
			'<c:dPt><c:idx val="1"/><c:invertIfNegative val="0"/><c:bubble3D val="0"/><c:spPr><a:ln w="9525"/></c:spPr></c:dPt>'
		)
		session.close()
	})

	it("sets c14:style and its c:style fallback together", async () => {
		const alternate =
			'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="c14" xmlns:c14="http://schemas.microsoft.com/office/drawing/2007/8/2/chart"><c14:style val="102"/></mc:Choice><mc:Fallback><c:style val="2"/></mc:Fallback></mc:AlternateContent>'
		const chart = barChart([SOLD]).replace('<c:roundedCorners val="0"/>', `<c:roundedCorners val="0"/>${alternate}`)
		const { text, session } = await editing([{ kind: "style", style: 42 }], chart)

		expect(text).toContain('<c14:style val="142"/>')
		expect(text).toContain('<mc:Fallback><c:style val="42"/></mc:Fallback>')
		expect(info(text).style).toBe(42)
		session.close()
	})

	it("reads the first style of the chart space, wherever it sits, and one outside 1-48 as the default", async () => {
		const chart = barChart([SOLD])

		expect(info(chart.replace("</c:chart>", '</c:chart><c:style val="7"/>')).style).toBe(7)
		expect(info(chart.replace('<c:roundedCorners val="0"/>', '<c:roundedCorners val="0"/><c:style val="49"/>')).style).toBe(2)
		expect(info(chart.replace('<c:roundedCorners val="0"/>', '<c:roundedCorners val="0"/><c:style val="3.5"/>')).style).toBe(2)

		// A style after the chart (outside the schema, so the saved part is not validated): the edit writes one before
		// the chart, which is the one read.
		const { session, sheets } = await openCharts(chartFixture(chart.replace("</c:chart>", '</c:chart><c:style val="7"/>')))

		changeOf(await session.command({ type: "chart.edit", sheet: sheets[0] ?? 0, part: CHART_PART, edit: { kind: "style", style: 12 } }))
		expect(info(await saved(session)).style).toBe(12)
		session.close()
	})

	it("refuses a style outside 1-48", async () => {
		expect(await refused({ kind: "style", style: 0 })).toBe("chartValue")
		expect(await refused({ kind: "style", style: 49 })).toBe("chartValue")
		expect(await refused({ kind: "style", style: 2.5 })).toBe("chartValue")
	})
})

describe("radar charts", () => {
	it("changes a column chart into a radar chart on a category and a value axis, and back", async () => {
		const radar = await editing([{ kind: "type", plot: 0, type: "radar" }])
		const read = info(radar.text)

		expect(read.plots.map(plot => [plot.element, plot.type])).toEqual([["radarChart", "radar"]])
		expect(radar.text).toContain('<c:radarChart><c:radarStyle val="marker"/><c:varyColors val="0"/><c:ser>')
		expect(radar.text).not.toContain("invertIfNegative")
		expect(read.axes.map(axis => axis.kind)).toEqual(["cat", "val"])
		radar.session.close()

		const back = await editing([{ kind: "type", plot: 0, type: "column" }], radar.text)

		expect(info(back.text).plots[0]?.type).toBe("column")
		back.session.close()
	})

	it("makes a new radar chart of a selection", () => {
		const text = decodeUtf8(
			newChartPart({ categories: "Data!$A$2:$A$4", series: [{ name: "Data!$B$1", values: "Data!$B$2:$B$4" }] }, "radar", undefined, {
				strict: false,
				date1904: false,
				numericCategories: false
			})
		)

		valid(text)
		expect(text).toContain('<c:radarChart><c:radarStyle val="marker"/><c:varyColors val="0"/>')
		expect(info(text).axes.map(axis => axis.kind)).toEqual(["cat", "val"])
		expect(text).toContain(`xmlns:c="${C}"`)
	})
})
