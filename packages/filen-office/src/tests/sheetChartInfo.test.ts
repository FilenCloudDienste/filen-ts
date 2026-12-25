import { describe, expect, it } from "vitest"
import { convertChart } from "../core/drawingml/chart/index"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList } from "../core/drawingml/displayList"
import { EMU_PER_PX } from "../core/drawingml/reader"
import { readChartInfo } from "../core/xlsx/charts/model"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { CHART_PART, KEPT, SOLD, barChart, chartFixture, openCharts, series } from "./sheetChartFixtures"
import { changeOf } from "./sheetNotesFixtures"

// What the chart editor reads of a chart part where the markup says it in more than one way: titles of several lines
// and fields, the automatic title, and the ranges of point charts.

const TITLE_OFF = '<c:autoTitleDeleted val="1"/>'
const TITLE_AUTO = '<c:autoTitleDeleted val="0"/>'

function info(text: string) {
	const read = readChartInfo(parseXml(encodeUtf8(text)))

	if (read === null) throw new Error("no chart")

	return read
}

function titleOf(paragraphs: string): string {
	return `<c:title><c:tx><c:rich><a:bodyPr/>${paragraphs}</c:rich></c:tx></c:title>`
}

describe("chart titles", () => {
	const broken = "<a:p><a:pPr/><a:r><a:t>Sales</a:t></a:r><a:br><a:rPr/></a:br><a:r><a:t>2025</a:t></a:r><a:endParaRPr/></a:p>"
	const field =
		'<a:p><a:r><a:t>As of </a:t></a:r><a:fld id="{1}" type="datetime1"><a:rPr/><a:t>1/2/2025</a:t></a:fld><a:r><a:t>!</a:t></a:r></a:p>'

	it("reads line breaks, fields and paragraphs of a chart title in order", () => {
		const read = (paragraphs: string) => info(barChart([SOLD]).replace(TITLE_OFF, titleOf(paragraphs))).title

		expect(read(broken)).toBe("Sales\n2025")
		expect(read(field)).toBe("As of 1/2/2025!")
		expect(read(broken + field)).toBe("Sales\n2025\nAs of 1/2/2025!")
	})

	it("reads those of an axis title", () => {
		const read = (paragraphs: string) =>
			info(barChart([SOLD]).replace('<c:axPos val="b"/>', `<c:axPos val="b"/>${titleOf(paragraphs)}`)).axes[0]?.title

		expect(read(broken)).toBe("Sales\n2025")
		expect(read(field)).toBe("As of 1/2/2025!")
	})

	it("reads the automatic title a chart of one series shows, and none where nothing is shown", () => {
		const theme = drawingTheme(undefined, () => undefined)
		const both = (chart: string): [string | null, boolean] => {
			const document = parseXml(encodeUtf8(chart))
			const { list } = convertChart(
				{ list: new DrawingList(), theme, images: () => undefined, effects: false },
				document,
				480 * EMU_PER_PX,
				320 * EMU_PER_PX
			)

			// The title is the one text of 18 points.
			return [info(chart).title, JSON.stringify(list.texts).includes('"size":18')]
		}

		expect(both(barChart([SOLD]).replace(TITLE_OFF, TITLE_AUTO))).toEqual(["", true])
		expect(both(barChart([SOLD]))).toEqual([null, false])
		expect(both(barChart([SOLD]).replace(TITLE_OFF, "<c:autoTitleDeleted/>"))).toEqual([null, false])
		expect(both(barChart([SOLD]).replace(TITLE_OFF, ""))).toEqual([null, false])
		expect(both(barChart([SOLD, KEPT]).replace(TITLE_OFF, TITLE_AUTO))).toEqual([null, false])
		// The series of every plot count.
		expect(
			both(
				barChart([SOLD])
					.replace(TITLE_OFF, TITLE_AUTO)
					.replace(
						"</c:barChart>",
						`</c:barChart><c:lineChart>${series(KEPT, 1)}<c:axId val="111"/><c:axId val="222"/></c:lineChart>`
					)
			)
		).toEqual([null, false])
	})

	it("reads the automatic title once removing a series leaves one", async () => {
		const { session, sheets } = await openCharts(chartFixture(barChart([SOLD, KEPT]).replace(TITLE_OFF, TITLE_AUTO)))
		const sheet = sheets[0] ?? 0

		expect((await session.query("chart.get", { sheet, part: CHART_PART }))?.info.title).toBeNull()
		changeOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: { kind: "series.remove", series: 1, id: 1 } }))
		expect((await session.query("chart.get", { sheet, part: CHART_PART }))?.info.title).toBe("")
		changeOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: { kind: "title", text: null } }))
		expect((await session.query("chart.get", { sheet, part: CHART_PART }))?.info.title).toBeNull()
		session.close()
	})
})

describe("chart series ranges", () => {
	it.each(["scatterChart", "bubbleChart"])("reads the x and y values of a %s", element => {
		const points =
			'<c:ser><c:idx val="0"/><c:order val="0"/><c:xVal><c:numRef><c:f>Data!$A$2:$A$4</c:f></c:numRef></c:xVal>' +
			"<c:yVal><c:numRef><c:f>Data!$B$2:$B$4</c:f></c:numRef></c:yVal></c:ser>"
		const chart = barChart([]).replace(/<c:barChart>.*<\/c:barChart>/u, `<c:${element}>${points}</c:${element}>`)

		expect(info(chart).plots[0]?.series.map(one => [one.categories, one.values])).toEqual([["Data!$A$2:$A$4", "Data!$B$2:$B$4"]])
	})
})
