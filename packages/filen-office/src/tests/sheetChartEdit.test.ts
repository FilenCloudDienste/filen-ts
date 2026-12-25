import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { SheetSessionApi } from "../core/sheet/protocol"
import type { SheetChartEdit } from "../core/xlsx/charts/edit"
import { readChartInfo } from "../core/xlsx/charts/model"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { XsdOracle, xsdOracleMissing } from "./oracles/xsd"
import { changeOf, refusalOf } from "./sheetNotesFixtures"
import { buildFixture } from "./sheetSessionFixtures"
import {
	CHART_PART,
	KEPT,
	SHEET_CHART_PART,
	SOLD,
	barChart,
	chartFixture,
	openCharts,
	partText,
	series,
	withChartsheet
} from "./sheetChartFixtures"

// The chart editor's edits of a chart part: type, title, legend, data labels, axes and series, each written in
// schema order with everything else as written, undone exactly, and refused where the part holds what an edit would
// lose. Every edited part is checked against the ECMA-376 chart schema when xmllint and the schemas are there.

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

async function edited(
	edit: SheetChartEdit,
	chart = barChart([SOLD, KEPT])
): Promise<{ session: SheetSessionApi; sheet: number; text: string; source: string }> {
	const { session, sheets, bytes } = await openCharts(chartFixture(chart))
	const sheet = sheets[0] ?? 0

	changeOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit }))

	const text = await saved(session)

	valid(text)

	return { session, sheet, text, source: partText(bytes, CHART_PART) }
}

function info(text: string) {
	const read = readChartInfo(parseXml(encodeUtf8(text)))

	if (read === null) throw new Error("no chart")

	return read
}

describe("chart editing", () => {
	it("reads a chart for the editor: plots, series and their cells, axes, title and legend", async () => {
		const { session, sheets } = await openCharts(chartFixture(barChart([SOLD, KEPT], { title: "Fruit" })))
		const got = await session.query("chart.get", { sheet: sheets[0] ?? 0, part: CHART_PART })

		expect(got?.refusal).toBeNull()
		expect(got?.lookFixed).toBe(false)
		expect(got?.info.title).toBe("Fruit")
		expect(got?.info.legend).toBe("r")
		expect(got?.info.plots.map(plot => [plot.type, plot.grouping])).toEqual([["column", "clustered"]])
		expect(got?.info.plots[0]?.series.map(series => [series.name, series.nameRef, series.categories, series.values])).toEqual([
			["Sold", "Data!$B$1", "Data!$A$2:$A$4", "Data!$B$2:$B$4"],
			["Kept", "Data!$C$1", "Data!$A$2:$A$4", "Data!$C$2:$C$4"]
		])
		expect(got?.info.axes.map(axis => [axis.id, axis.kind, axis.position])).toEqual([
			[111, "cat", "b"],
			[222, "val", "l"]
		])
		// A part the sheet does not show is no chart of it.
		expect(await session.query("chart.get", { sheet: sheets[1] ?? 0, part: CHART_PART })).toBeNull()
		session.close()
	})

	it("sets the title text keeping its run properties, shows the automatic one, and removes it", async () => {
		const chart = barChart([SOLD], { title: "Old" })
		const set = await edited({ kind: "title", text: "Sales <2024>\nby fruit" }, chart)

		expect(set.text).toContain('<a:r><a:rPr lang="en-GB" b="1"/><a:t>Sales &lt;2024&gt;</a:t></a:r>')
		expect(info(set.text).title).toBe("Sales <2024>\nby fruit")
		set.session.close()

		const removed = await edited({ kind: "title", text: null }, chart)

		expect(removed.text).not.toContain("<c:title>")
		expect(removed.text).toContain('<c:autoTitleDeleted val="1"/>')
		removed.session.close()

		const added = await edited({ kind: "title", text: "New" })

		expect(added.text).toMatch(/<c:chart><c:title><c:tx><c:rich xmlns:a="[^"]+"><a:bodyPr\/>/)
		expect(added.text).toContain('<c:autoTitleDeleted val="0"/>')
		added.session.close()
	})

	it("moves and removes the legend", async () => {
		const moved = await edited({ kind: "legend", position: "b" })

		expect(info(moved.text).legend).toBe("b")
		moved.session.close()

		const removed = await edited({ kind: "legend", position: null })

		expect(info(removed.text).legend).toBeNull()
		removed.session.close()
	})

	it("sets an axis's bounds, units, format, title, visibility and gridlines in schema order", async () => {
		const { text, session } = await edited({
			kind: "axis",
			axis: 222,
			patch: { min: 0, max: 10, major: 2, format: '0.0"kg"', title: "Count", gridlines: false }
		})
		const axis = info(text).axes.find(entry => entry.id === 222)

		expect(axis).toMatchObject({ min: 0, max: 10, major: 2, format: '0.0"kg"', title: "Count", majorGridlines: false })
		expect(text).toContain('<c:scaling><c:orientation val="minMax"/><c:max val="10"/><c:min val="0"/></c:scaling>')
		session.close()
	})

	it("refuses bounds that cross, units that are not positive and bounds on a category axis", async () => {
		const { session, sheets } = await openCharts(chartFixture(barChart([SOLD])))
		const sheet = sheets[0] ?? 0
		const edit = (patch: object, axis = 222) =>
			session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: { kind: "axis", axis, patch } })

		// A value the user typed and can correct, refused as the value, not the chart.
		expect(refusalOf(await edit({ min: 5, max: 1 }))).toBe("chartValue")
		expect(refusalOf(await edit({ min: 3, max: 3 }))).toBe("chartValue")
		expect(refusalOf(await edit({ major: 0 }))).toBe("chartValue")
		expect(refusalOf(await edit({ minor: -1 }))).toBe("chartValue")
		expect(refusalOf(await edit({ min: Number.NaN }))).toBe("chartValue")
		expect(refusalOf(await edit({ major: Number.POSITIVE_INFINITY }))).toBe("chartValue")
		// What the editor cannot change on this chart.
		expect(refusalOf(await edit({ min: 0 }, 111))).toBe("chartUnsupported")
		session.close()
	})

	it("shows data labels on every series, at a position the type allows", async () => {
		const { text, session } = await edited({
			kind: "labels",
			plot: null,
			labels: { value: true, category: false, series: false, percent: false, position: "outEnd" }
		})

		expect(info(text).plots[0]?.series.every(series => series.labels?.value === true && series.labels.position === "outEnd")).toBe(true)
		session.close()

		const { session: other, sheets } = await openCharts(chartFixture(barChart([SOLD])))

		expect(
			refusalOf(
				await other.command({
					type: "chart.edit",
					sheet: sheets[0] ?? 0,
					part: CHART_PART,
					edit: {
						kind: "labels",
						plot: 0,
						labels: { value: true, category: false, series: false, percent: false, position: "t" }
					}
				})
			)
		).toBe("chartUnsupported")
		other.close()
	})

	it.each([
		["stacked", false],
		["percentStacked", false],
		["clustered", true]
	] as const)("drops an outside-end label position a %s grouping does not allow", async (grouping, kept) => {
		const { session, sheet } = await edited({
			kind: "labels",
			plot: null,
			labels: { value: true, category: false, series: false, percent: false, position: "outEnd" }
		})

		expect(await saved(session)).toContain('<c:dLblPos val="outEnd"/>')
		changeOf(
			await session.command({
				type: "chart.edit",
				sheet,
				part: CHART_PART,
				edit: { kind: "type", plot: 0, type: "column", grouping }
			})
		)

		const text = await saved(session)

		valid(text)
		expect(info(text).plots[0]?.grouping).toBe(grouping)
		expect(text.includes('<c:dLblPos val="outEnd"/>')).toBe(kept)
		session.close()
	})

	it("changes a column chart into a line chart, keeping series ids and their cells", async () => {
		const extension =
			'<c:extLst><c:ext uri="{C3380CC4-5D6E-409C-BE32-E72D297353CC}" xmlns:c16="http://schemas.microsoft.com/office/drawing/2014/chart"><c16:uniqueId val="{00000000-0001}"/></c:ext></c:extLst>'
		const chart = barChart([{ ...SOLD, extra: extension }, KEPT])
		const { text, session } = await edited({ kind: "type", plot: 0, type: "line" }, chart)
		const read = info(text)

		expect(read.plots.map(plot => [plot.element, plot.type, plot.grouping])).toEqual([["lineChart", "line", "standard"]])
		expect(read.plots[0]?.series.map(series => series.values)).toEqual(["Data!$B$2:$B$4", "Data!$C$2:$C$4"])
		expect(text).toContain("c16:uniqueId")
		expect(text).not.toContain("invertIfNegative")
		expect(read.axes.map(axis => axis.kind)).toEqual(["cat", "val"])
		session.close()
	})

	it("turns columns into bars by turning the axes, and stacks them", async () => {
		const { text, session } = await edited({ kind: "type", plot: 0, type: "bar", grouping: "stacked" })
		const read = info(text)

		expect(read.plots[0]?.type).toBe("bar")
		expect(read.plots[0]?.grouping).toBe("stacked")
		expect(text).toContain('<c:overlap val="100"/>')
		expect(read.axes.map(axis => [axis.kind, axis.position])).toEqual([
			["cat", "l"],
			["val", "b"]
		])
		session.close()
	})

	it("makes a pie without axes, and a column chart of a pie with new ones", async () => {
		const pie = await edited({ kind: "type", plot: 0, type: "pie" })
		const read = info(pie.text)

		expect(read.plots[0]?.element).toBe("pieChart")
		expect(read.axes).toEqual([])
		expect(pie.text).toContain('<c:varyColors val="1"/>')
		pie.session.close()

		const back = await edited({ kind: "type", plot: 0, type: "column" }, pie.text)
		const axes = info(back.text).axes

		expect(axes.map(axis => [axis.kind, axis.position])).toEqual([
			["cat", "b"],
			["val", "l"]
		])
		expect(info(back.text).plots[0]?.axes).toEqual(axes.map(axis => axis.id))
		back.session.close()
	})

	it("makes a scatter chart of x and y values on two value axes", async () => {
		const { text, session } = await edited({ kind: "type", plot: 0, type: "scatter" })

		expect(text).toContain("<c:xVal><c:strRef><c:f>Data!$A$2:$A$4</c:f>")
		expect(text).toContain("<c:yVal><c:numRef><c:f>Data!$B$2:$B$4</c:f>")
		expect(info(text).axes.map(axis => axis.kind)).toEqual(["val", "val"])
		expect(text).toContain('<c:crossBetween val="midCat"/>')
		session.close()
	})

	it("adds, sets, moves and removes series", async () => {
		const added = await edited(
			{ kind: "series.add", plot: 0, name: "=Other!A1", categories: "A2:A4", values: "=Data!C2:C4" },
			barChart([SOLD])
		)
		const series = info(added.text).plots[0]?.series ?? []

		expect(series.map(entry => [entry.idx, entry.order, entry.nameRef, entry.categories, entry.values])).toEqual([
			[0, 0, "Data!$B$1", "Data!$A$2:$A$4", "Data!$B$2:$B$4"],
			[1, 1, "Other!$A$1", "Data!$A$2:$A$4", "Data!$C$2:$C$4"]
		])
		// Its caches come from the cells.
		expect(added.text).toContain('<c:f>Other!$A$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>9</c:v></c:pt></c:strCache>')
		added.session.close()

		// A name without "=" is the name itself, though it reads like a cell.
		const set = await edited({ kind: "series.set", series: 1, name: "Q1", values: "Data!$B$3:$B$4" })

		expect(info(set.text).plots[0]?.series[1]).toMatchObject({ name: "Q1", nameRef: null, values: "Data!$B$3:$B$4" })
		set.session.close()

		const moved = await edited({ kind: "series.move", series: 1, to: 0 })

		expect(info(moved.text).plots[0]?.series.map(entry => [entry.name, entry.order])).toEqual([
			["Kept", 0],
			["Sold", 1]
		])
		moved.session.close()

		const removed = await edited({ kind: "series.remove", series: 0 })

		expect(info(removed.text).plots[0]?.series.map(entry => entry.name)).toEqual(["Kept"])
		removed.session.close()
	})

	it("gives an added series an idx and order no series of the chart has, the ones Excel keeps filtered out included", async () => {
		const filtered =
			'<c:extLst><c:ext uri="{02D57815-91ED-43cb-92C2-25804820EDAC}" xmlns:c15="http://schemas.microsoft.com/office/drawing/2012/chart"><c15:filteredBarSeries><c15:ser><c:idx val="2"/><c:order val="2"/><c:tx><c:v>Hidden</c:v></c:tx><c:invertIfNegative val="0"/><c:val><c:numLit><c:formatCode>General</c:formatCode><c:ptCount val="1"/><c:pt idx="0"><c:v>1</c:v></c:pt></c:numLit></c:val></c15:ser></c15:filteredBarSeries></c:ext></c:extLst>'
		const added = await edited(
			{ kind: "series.add", plot: 0, name: "New", categories: null, values: "=Data!$C$2:$C$4" },
			barChart([SOLD, KEPT], { plotExtra: filtered })
		)

		expect([...added.text.matchAll(/<c:idx val="(\d+)"\/>/g)].map(match => match[1])).toEqual(["0", "1", "3", "2"])
		expect([...added.text.matchAll(/<c:order val="(\d+)"\/>/g)].map(match => match[1])).toEqual(["0", "1", "3", "2"])
		added.session.close()
	})

	it("acts on the series an edit names by its id, and refuses once that series is gone", async () => {
		const { session, sheets } = await openCharts(chartFixture(barChart([SOLD, KEPT, { ...KEPT, name: "Data!$A$1" }])))
		const sheet = sheets[0] ?? 0
		const remove = { kind: "series.remove", series: 1, id: 1 } as const

		// The same click twice: the second, sent before the editor read the chart again, still names series 1.
		changeOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: remove }))
		expect(refusalOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: remove }))).toBe("chartUnsupported")
		changeOf(
			await session.command({
				type: "chart.edit",
				sheet,
				part: CHART_PART,
				edit: { kind: "series.set", series: 2, id: 2, name: "Third" }
			})
		)

		const series = info(await saved(session)).plots[0]?.series ?? []

		expect(series.map(entry => [entry.idx, entry.name])).toEqual([
			[0, "Sold"],
			[2, "Third"]
		])
		session.close()
	})

	it("refuses a series range that names no cells of the workbook", async () => {
		const { session, sheets } = await openCharts(chartFixture(barChart([SOLD])))
		const sheet = sheets[0] ?? 0

		for (const values of ["Nowhere!A1:A3", "SUM(A1:A3)", "[1]Data!A1", ""])
			expect(
				refusalOf(
					await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: { kind: "series.set", series: 0, values } })
				)
			).toBe("formula")

		session.close()
	})

	it("refuses to rewrite what holds an extension it does not know, and keeps the part", async () => {
		const unknown = '<c:extLst><c:ext uri="{02D57815-91ED-43cb-92C2-25804820EDAC}"><x/></c:ext></c:extLst>'
		const { session, sheets, bytes } = await openCharts(chartFixture(barChart([SOLD], { plotExtra: unknown })))
		const sheet = sheets[0] ?? 0

		expect(
			refusalOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: { kind: "type", plot: 0, type: "line" } }))
		).toBe("chartUnsupported")
		// What does not touch that element still edits.
		changeOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: { kind: "legend", position: "t" } }))
		expect(await saved(session)).toContain(unknown)
		await session.undo()
		expect(await saved(session)).toBe(partText(bytes, CHART_PART))
		session.close()
	})

	it("undoes and redoes an edit exactly", async () => {
		const { session, sheets, bytes } = await openCharts(chartFixture(barChart([SOLD, KEPT])))
		const sheet = sheets[0] ?? 0

		changeOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: { kind: "type", plot: 0, type: "area" } }))

		const after = await saved(session)

		await session.undo()
		expect(await saved(session)).toBe(partText(bytes, CHART_PART))
		await session.redo()
		expect(await saved(session)).toBe(after)
		session.close()
	})
})

// The legend's entries as their places and what each says of them: "x" hides it, "f" formats it.
function legendEntries(text: string): string[] {
	return [...text.matchAll(/<c:legendEntry><c:idx val="(\d+)"\/>(<c:delete val="1"\/>)?/g)].map(
		match => `${match[1] ?? ""}${match[2] === undefined ? "f" : "x"}`
	)
}

const hidden = (place: number): string => `<c:legendEntry><c:idx val="${String(place)}"/><c:delete val="1"/></c:legendEntry>`
const formatted = (place: number): string =>
	`<c:legendEntry><c:idx val="${String(place)}"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr b="1"/></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr></c:legendEntry>`
const withEntries = (chart: string, entries: string): string => chart.replace('<c:legendPos val="r"/>', `<c:legendPos val="r"/>${entries}`)
const TRENDLINE = '<c:trendline><c:trendlineType val="linear"/><c:dispRSqr val="0"/><c:dispEq val="0"/></c:trendline>'
// A series of a column chart with children before its categories.
const beforeCategories = (chart: string, position: number, markup: string): string => {
	let at = -1

	for (let n = 0; n <= position; n++) at = chart.indexOf("<c:cat>", at + 1)

	return `${chart.slice(0, at)}${markup}${chart.slice(at)}`
}
// A column chart of `bars` and a line chart of `lines` on the same axes.
const comboChart = (bars: string, lines: string): string =>
	barChart([]).replace(
		'<c:gapWidth val="150"/><c:axId val="111"/><c:axId val="222"/></c:barChart>',
		`${bars}<c:gapWidth val="150"/><c:axId val="111"/><c:axId val="222"/></c:barChart><c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${lines.replaceAll('<c:invertIfNegative val="0"/>', "")}<c:axId val="111"/><c:axId val="222"/></c:lineChart>`
	)
const names = (text: string): string[] => info(text).plots.flatMap(plot => plot.series.map(entry => entry.name))

describe("chart edits of what other producers write", () => {
	const errorBars = (direction: string): string =>
		`<c:errBars>${direction}<c:errBarType val="both"/><c:errValType val="fixedVal"/><c:noEndCap val="0"/><c:val val="1"/></c:errBars>`
	const X = errorBars('<c:errDir val="x"/>')
	const Y = errorBars('<c:errDir val="y"/>')

	async function scatterChart(bars: string): Promise<string> {
		const { text, session } = await edited({ kind: "type", plot: 0, type: "scatter" }, barChart([SOLD]))

		session.close()

		return text.replace("<c:xVal>", `${bars}<c:xVal>`)
	}

	it.each(["line", "column", "bar", "area"] as const)("keeps only the value error bars of a scatter series made a %s one", async type => {
		for (const bars of [X + Y, X + errorBars("")]) {
			const { text, session } = await edited({ kind: "type", plot: 0, type }, await scatterChart(bars))

			expect(info(text).plots[0]?.series[0]?.errorBars.map(entry => entry.direction)).toEqual([bars === X + Y ? "y" : null])
			session.close()
		}
	})

	it("keeps both error bars of a scatter series that stays one, and one of a column series that holds two", async () => {
		const same = await edited({ kind: "type", plot: 0, type: "scatter" }, await scatterChart(X + Y))

		expect(info(same.text).plots[0]?.series[0]?.errorBars.map(entry => entry.direction)).toEqual(["x", "y"])
		same.session.close()

		const grouped = await edited(
			{ kind: "type", plot: 0, type: "column", grouping: "stacked" },
			beforeCategories(barChart([SOLD, KEPT]), 0, X + Y)
		)

		expect(info(grouped.text).plots[0]?.series[0]?.errorBars.map(entry => entry.direction)).toEqual(["y"])
		grouped.session.close()

		// The one a series has stays, whatever its direction.
		const single = await edited(
			{ kind: "type", plot: 0, type: "column", grouping: "stacked" },
			beforeCategories(barChart([SOLD, KEPT]), 0, X)
		)

		expect(info(single.text).plots[0]?.series[0]?.errorBars.map(entry => entry.direction)).toEqual(["x"])
		single.session.close()
	})

	it("writes straight lines for a chart made a line or scatter one, and leaves a line's own look on a new grouping", async () => {
		for (const type of ["line", "scatter"] as const) {
			const { text, session } = await edited({ kind: "type", plot: 0, type })

			expect(text.match(/<c:smooth val="0"\/>(?:<c:extLst>.*?<\/c:extLst>)?<\/c:ser>/g)).toHaveLength(2)
			session.close()
		}

		const line = (await edited({ kind: "type", plot: 0, type: "line" })).text.replaceAll('<c:smooth val="0"/>', "")
		const { text, session } = await edited({ kind: "type", plot: 0, type: "line", grouping: "stacked" }, line)

		expect(text).not.toContain("<c:smooth")
		session.close()
	})

	it.each([
		["column", "stacked"],
		["bar", "clustered"],
		["line", "standard"]
	] as const)("keeps the axes of a 3-D column chart that names no third one, made a %s %s chart", async (type, grouping) => {
		const chart = barChart([SOLD, KEPT])
			.replaceAll("c:barChart>", "c:bar3DChart>")
			.replace('<c:axId val="222"/></c:bar3DChart>', '<c:axId val="222"/><c:axId val="0"/></c:bar3DChart>')
			.replace(
				'<c:axId val="222"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="1"/>',
				'<c:axId val="222"/><c:scaling><c:orientation val="minMax"/><c:max val="20"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>Units</a:t></a:r></a:p></c:rich></c:tx></c:title><c:numFmt formatCode="0.00" sourceLinked="0"/>'
			)
		const { text, session } = await edited({ kind: "type", plot: 0, type, grouping }, chart)
		const read = info(text)

		expect(read.plots[0]).toMatchObject({ type, grouping, threeD: false, axes: [111, 222] })
		expect(read.axes.map(axis => axis.id)).toEqual([111, 222])
		expect(read.axes[1]).toMatchObject({ title: "Units", max: 20, format: "0.00", majorGridlines: false })
		session.close()
	})

	it("writes no label position in a 3-D column or line chart, and takes away the ones it holds", async () => {
		const labels = { value: true, category: true, series: false, percent: false, position: "outEnd" } as const
		const flags =
			'<c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/>'
		const held = `<c:dLbls><c:dLbl><c:idx val="1"/><c:dLblPos val="ctr"/>${flags}</c:dLbl><c:dLblPos val="outEnd"/>${flags}</c:dLbls>`
		const column = barChart([SOLD, KEPT]).replaceAll("c:barChart>", "c:bar3DChart>")
		const line = (await edited({ kind: "type", plot: 0, type: "line" })).text
			.replaceAll("c:lineChart>", "c:line3DChart>")
			.replace('<c:marker val="1"/>', "")
			.replaceAll('<c:smooth val="0"/>', "")
			.replace("</c:line3DChart>", '<c:axId val="0"/></c:line3DChart>')

		for (const chart of [column, line])
			for (const source of [chart, beforeCategories(chart, 0, held)]) {
				const { text, session } = await edited({ kind: "labels", plot: null, labels }, source)

				expect(text).not.toContain("<c:dLblPos")
				expect(info(text).plots[0]?.series.map(entry => entry.labels)).toEqual([
					{ ...labels, position: null },
					{ ...labels, position: null }
				])
				session.close()
			}
	})

	it("keeps the legend key, separator and leader lines of data labels", async () => {
		const LINES = '<c:leaderLines><c:spPr><a:ln w="9525"/></c:spPr></c:leaderLines>'
		const dLbls = (tail: string, key = "1"): string =>
			`<c:dLbls><c:showLegendKey val="${key}"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/>${tail}</c:dLbls>`
		const pie = (await edited({ kind: "type", plot: 0, type: "pie" }, barChart([SOLD]))).text
		const labels = { value: true, category: true, series: false, percent: false, position: "ctr" } as const
		const tail = `<c:separator>\n</c:separator><c:showLeaderLines val="0"/>${LINES}`
		const plotLabels = (chart: string, markup: string): string => chart.replace("</c:ser><c:first", `</c:ser>${markup}<c:first`)
		const written = (text: string): string[] =>
			[...text.matchAll(/<c:dLbls>.*?<\/c:dLbls>/gs)].map(match =>
				match[0].replace(/<c:show(?:Val|CatName|SerName|Percent|BubbleSize) val="\d"\/>/g, "").replace('<c:dLblPos val="ctr"/>', "")
			)
		const kept = `<c:dLbls><c:showLegendKey val="1"/>${tail}</c:dLbls>`
		const run = async (chart: string): Promise<string[]> => {
			const { text, session } = await edited({ kind: "labels", plot: null, labels }, chart)

			session.close()

			return written(text)
		}

		// The plot's own, and a series' new labels standing in for them.
		expect(await run(plotLabels(pie, dLbls(tail)))).toEqual([kept, kept])
		expect(await run(plotLabels(beforeCategories(pie, 0, '<c:dLbls><c:delete val="1"/></c:dLbls>'), dLbls(tail)))).toEqual([kept, kept])
		// Shown labels without leader lines get none; a pie's new labels do.
		expect((await run(beforeCategories(pie, 0, dLbls("", "0"))))[0]).toBe('<c:dLbls><c:showLegendKey val="0"/></c:dLbls>')
		expect(await run(pie)).toEqual(
			Array.from({ length: 2 }, () => '<c:dLbls><c:showLegendKey val="0"/><c:showLeaderLines val="1"/></c:dLbls>')
		)

		// Turned off and on again, a pie's labels have their leader lines as new ones do.
		const off = await edited(
			{ kind: "labels", plot: null, labels: null },
			pie.replace("</c:ser><c:first", `</c:ser>${dLbls("")}<c:first`)
		)

		off.session.close()
		expect((await run(off.text)).every(entry => entry.includes('<c:showLeaderLines val="1"/>'))).toBe(true)

		const separated = barChart([SOLD]).replace("</c:ser>", `</c:ser>${dLbls("<c:separator>; </c:separator>", "0")}`)

		expect((await run(separated))[0]).toBe('<c:dLbls><c:showLegendKey val="0"/><c:separator>; </c:separator></c:dLbls>')
	})

	it("gives a series' new labels the number format, shape and text of the plot's, and keeps those of its own", async () => {
		const look = (format: string): string =>
			`<c:numFmt formatCode="${format}" sourceLinked="0"/><c:spPr><a:noFill/></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr b="1"/></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`
		const dLbls = (head: string): string =>
			`<c:dLbls>${head}<c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>`
		const chart = barChart([SOLD, KEPT]).replace("<c:gapWidth", `${dLbls(look("0.00"))}<c:gapWidth`)
		const labels = { value: true, category: true, series: false, percent: false, position: null } as const
		const heads = async (source: string): Promise<string[]> => {
			const { text, session } = await edited({ kind: "labels", plot: null, labels }, source)

			session.close()

			return [...text.matchAll(/<c:dLbls>(.*?)<c:showLegendKey/gs)].map(match => match[1] ?? "")
		}

		expect(await heads(chart)).toEqual([look("0.00"), look("0.00"), look("0.00")])
		expect(await heads(beforeCategories(chart, 0, dLbls(look("0%"))))).toEqual([look("0%"), look("0.00"), look("0.00")])
		expect(await heads(beforeCategories(chart, 0, dLbls("")))).toEqual(["", look("0.00"), look("0.00")])
	})

	it("acts on the series at the place an edit names when two share an id", async () => {
		const chart = comboChart(series(SOLD, 0), series(KEPT, 0))
		const { session, sheets } = await openCharts(chartFixture(chart))
		const sheet = sheets[0] ?? 0

		changeOf(
			await session.command({
				type: "chart.edit",
				sheet,
				part: CHART_PART,
				edit: { kind: "series.set", series: 1, id: 0, name: "Line" }
			})
		)
		expect(names(await saved(session))).toEqual(["Sold", "Line"])
		changeOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: { kind: "series.remove", series: 1, id: 0 } }))
		expect(names(await saved(session))).toEqual(["Sold"])
		session.close()
	})

	it("keeps the look of a title that is a field", async () => {
		const chart = barChart([SOLD], { title: "Old" })
			.replace("<a:r><a:rPr", '<a:fld id="{B0E6C1A4-0000-4000-8000-000000000001}" type="CELLRANGE"><a:rPr')
			.replace("</a:t></a:r>", "</a:t></a:fld>")
		const { text, session } = await edited({ kind: "title", text: "New" }, chart)

		expect(text).toContain('<a:r><a:rPr lang="en-GB" b="1"/><a:t>New</a:t></a:r>')
		session.close()
	})
})

describe("legend entries", () => {
	const third = { ...KEPT, name: "Data!$A$2", nameCache: "Apple" }
	const fourth = { ...KEPT, name: "Data!$A$3", nameCache: "Pear" }
	const FOUR = barChart([SOLD, KEPT, third, fourth])

	it.each([
		["remove an earlier series", { kind: "series.remove", series: 0 }, ["1x", "2f"]],
		["remove the hidden series", { kind: "series.remove", series: 2 }, ["2f"]],
		["move the hidden series up", { kind: "series.move", series: 2, to: 0 }, ["0x", "3f"]],
		["move a series down past it", { kind: "series.move", series: 0, to: 3 }, ["1x", "2f"]],
		["add a series", { kind: "series.add", plot: 0, name: "New", categories: null, values: "=Data!$B$2:$B$4" }, ["2x", "3f"]]
	] as const)("follow their series: %s", async (_name, edit, expected) => {
		const { text, session } = await edited(edit, withEntries(FOUR, hidden(2) + formatted(3)))

		expect(legendEntries(text)).toEqual(expected)
		session.close()
	})

	it("are placed by c:order, plot by plot", async () => {
		// Drawn as Kept, Sold: entry 1 is Sold's.
		const swapped = barChart([SOLD, KEPT]).replace('<c:order val="0"/>', '<c:order val="5"/>')
		const removed = await edited({ kind: "series.remove", series: 1 }, withEntries(swapped, hidden(1)))

		expect(legendEntries(removed.text)).toEqual(["0x"])
		removed.session.close()

		const combo = withEntries(comboChart(series(SOLD, 0) + series(KEPT, 1), series(third, 2) + series(fourth, 3)), hidden(3))
		const added = await edited({ kind: "series.add", plot: 0, name: "New", categories: null, values: "=Data!$B$2:$B$4" }, combo)

		expect(names(added.text)).toEqual(["Sold", "Kept", "New", "Apple", "Pear"])
		expect(legendEntries(added.text)).toEqual(["4x"])
		added.session.close()

		const moved = await edited({ kind: "series.move", series: 3, to: 0 }, combo)

		expect(legendEntries(moved.text)).toEqual(["2x"])
		moved.session.close()
	})

	it("of trendlines come after every series and go with theirs", async () => {
		const both = beforeCategories(beforeCategories(barChart([SOLD, KEPT]), 0, TRENDLINE), 1, TRENDLINE)
		// Sold, Kept, Sold's trendline (formatted), Kept's (hidden).
		const chart = withEntries(both, formatted(2) + hidden(3))
		const cases: readonly (readonly [SheetChartEdit, readonly string[]])[] = [
			[{ kind: "series.remove", series: 0 }, ["1x"]],
			[{ kind: "series.move", series: 1, to: 0 }, ["2x", "3f"]],
			[{ kind: "series.add", plot: 0, name: "New", categories: null, values: "=Data!$B$2:$B$4" }, ["3f", "4x"]],
			[{ kind: "series.trendline", series: 0, trendline: null }, ["2x"]],
			[{ kind: "series.trendline", series: 0, trendline: { type: "log" } }, ["2f", "3x"]]
		]

		for (const [edit, expected] of cases) {
			const { text, session } = await edited(edit, chart)

			expect(legendEntries(text)).toEqual(expected)
			session.close()
		}

		const second = withEntries(beforeCategories(barChart([SOLD, KEPT]), 1, TRENDLINE), hidden(2))
		const { text, session } = await edited({ kind: "series.trendline", series: 0, trendline: { type: "linear" } }, second)

		expect(legendEntries(text)).toEqual(["3x"])
		session.close()
	})

	it("of points stay while the legend lists points, and go once it lists series or the other way round", async () => {
		const add = { kind: "series.add", plot: 0, name: "New", categories: null, values: "=Data!$B$2:$B$4" } as const
		const pie = withEntries((await edited({ kind: "type", plot: 0, type: "pie" }, barChart([SOLD]))).text, hidden(1))
		const added = await edited(add, pie)

		expect(legendEntries(added.text)).toEqual(["1x"])
		added.session.close()

		const varied = (chart: string): string =>
			withEntries(chart.replace('<c:varyColors val="0"/>', '<c:varyColors val="1"/>'), hidden(1))
		const toSeries = await edited(add, varied(barChart([SOLD])))

		expect(legendEntries(toSeries.text)).toEqual([])
		toSeries.session.close()

		const toPoints = await edited({ kind: "series.remove", series: 0 }, varied(barChart([SOLD, KEPT])))

		expect(legendEntries(toPoints.text)).toEqual([])
		toPoints.session.close()
	})

	it("go with a type change that turns the legend from points to series or back, and stay with any other", async () => {
		const pie = (await edited({ kind: "type", plot: 0, type: "pie" }, barChart([SOLD]))).text
		const varied = barChart([SOLD]).replace('<c:varyColors val="0"/>', '<c:varyColors val="1"/>')
		const cases: readonly (readonly [string, SheetChartEdit, readonly string[]])[] = [
			[pie, { kind: "type", plot: 0, type: "column" }, []],
			[pie, { kind: "type", plot: 0, type: "doughnut" }, ["0x"]],
			[varied, { kind: "type", plot: 0, type: "column", grouping: "stacked" }, []],
			[varied, { kind: "type", plot: 0, type: "pie" }, ["0x"]],
			[barChart([SOLD, KEPT]), { kind: "type", plot: 0, type: "pie" }, []],
			[barChart([SOLD, KEPT]), { kind: "type", plot: 0, type: "line" }, ["0x"]]
		]

		for (const [chart, edit, expected] of cases) {
			const { text, session } = await edited(edit, withEntries(chart, hidden(0)))

			expect(legendEntries(text)).toEqual(expected)
			session.close()
		}
	})

	it("of trendlines go when a type or grouping change drops the trendlines", async () => {
		const chart = withEntries(beforeCategories(barChart([SOLD, KEPT]), 0, TRENDLINE), hidden(1) + hidden(2))

		for (const [edit, expected] of [
			[{ kind: "type", plot: 0, type: "column", grouping: "stacked" }, ["1x"]],
			[{ kind: "type", plot: 0, type: "radar" }, ["1x"]],
			[{ kind: "type", plot: 0, type: "line" }, ["1x", "2x"]]
		] as const) {
			const { text, session } = await edited(edit, chart)

			expect(legendEntries(text)).toEqual(expected)
			session.close()
		}
	})
})

describe("chartsheets", () => {
	it("finds a chartsheet's chart and its size, draws it and edits it there only", async () => {
		const bytes = withChartsheet(buildFixture(chartFixture(barChart([SOLD]))), barChart([SOLD, KEPT]))
		const { session, sheets } = await openCharts(bytes)
		const graph = sheets[2] ?? 0

		expect(await session.query("chart.sheet", { sheet: graph })).toEqual({
			part: SHEET_CHART_PART,
			width: 5_486_400,
			height: 3_657_600
		})
		expect(await session.query("chart.sheet", { sheet: sheets[0] ?? 0 })).toBeNull()
		expect((await session.query("chart.render", { part: SHEET_CHART_PART, width: 5_486_400, height: 3_657_600 })).kind).toBe("drawing")

		changeOf(
			await session.command({
				type: "chart.edit",
				sheet: graph,
				part: SHEET_CHART_PART,
				edit: { kind: "title", text: "On its own sheet" }
			})
		)
		// A chart another sheet shows is not this sheet's to edit.
		expect(
			refusalOf(
				await session.command({ type: "chart.edit", sheet: graph, part: CHART_PART, edit: { kind: "legend", position: null } })
			)
		).toBe("chartUnsupported")

		const result = await session.save()

		if (!result.ok) throw new Error(result.message)

		const text = partText(result.bytes, SHEET_CHART_PART)

		expect(info(text).title).toBe("On its own sheet")
		valid(text)
		session.close()
	})
})
