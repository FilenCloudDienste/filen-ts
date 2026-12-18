import { describe, expect, it } from "vitest"
import { convertChart } from "../core/drawingml/chart/index"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemInt, ItemKind, type DrawingText } from "../core/drawingml/displayList"
import { refreshChartCaches, type ChartCell, type ChartCells } from "../core/xlsx/charts/cache"
import { CHARTEX_TYPE } from "../core/xlsx/charts/parts"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { changeOf } from "./sheetNotesFixtures"
import { cells } from "./sheetSessionFixtures"
import { CHART_PART, chartFixture, openCharts, partText } from "./sheetChartFixtures"

// Office 2016 charts (cx:chartSpace: waterfall, treemap and the like) cache their cells in cx:chartData: drawn and
// saved from the cells as they now are, as a classic chart's caches are.

const CX = "http://schemas.microsoft.com/office/drawing/2014/chartex"

function level(values: readonly (string | number)[], attrs: string = ""): string {
	const points = values.map((value, idx) => (value === "" ? "" : `<cx:pt idx="${String(idx)}">${String(value)}</cx:pt>`)).join("")

	return `<cx:lvl ptCount="${String(values.length)}"${attrs}>${points}</cx:lvl>`
}

function chartex(options: {
	readonly categories?: string
	readonly values?: string
	readonly name?: string
	readonly categoryFormula?: string
	readonly layout?: string
}): string {
	const categories =
		options.categories ??
		`<cx:strDim type="cat"><cx:f>${options.categoryFormula ?? "Data!$A$2:$A$4"}</cx:f>${level(["Apple", "Pear", "Plum"], ' name="Fruit"')}</cx:strDim>`
	const values =
		options.values ?? `<cx:numDim type="val"><cx:f>Data!$B$2:$B$4</cx:f>${level([3, 5, 7], ' formatCode="General"')}</cx:numDim>`

	return (
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cx:chartSpace xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:cx="${CX}">` +
		`<cx:chartData><cx:data id="0">${categories}${values}</cx:data></cx:chartData>` +
		`<cx:chart><cx:plotArea><cx:plotAreaRegion><cx:series layoutId="${options.layout ?? "waterfall"}"><cx:tx><cx:txData><cx:f>Data!$B$1</cx:f><cx:v>${options.name ?? "Sold"}</cx:v></cx:txData></cx:tx><cx:dataId val="0"/></cx:series></cx:plotAreaRegion>` +
		'<cx:axis id="0"><cx:catScaling gapWidth="0.5"/><cx:tickLabels/></cx:axis><cx:axis id="1"><cx:valScaling/><cx:majorGridlines/><cx:tickLabels/></cx:axis></cx:plotArea></cx:chart></cx:chartSpace>'
	)
}

function grid(values: Record<string, string | number>): ChartCells {
	const cell = (value: string | number | undefined): ChartCell =>
		value === undefined
			? { kind: "empty", number: Number.NaN, text: "", format: "General" }
			: typeof value === "number"
				? { kind: "number", number: value, text: String(value), format: "General" }
				: { kind: "text", number: Number.NaN, text: value, format: "General" }

	return {
		names: name => (name === "_xlchart.v1.0" ? "Data!$B$2:$B$4" : undefined),
		sheet: name =>
			name.toUpperCase() === "DATA"
				? {
						lastRow: 9,
						lastCol: 9,
						cell: (row, col) => cell(values[`${String.fromCharCode(65 + col)}${String(row + 1)}`]),
						hidden: () => false,
						hiddenRow: () => false,
						hiddenCol: () => false
					}
				: null
	}
}

const CELLS = { A1: "Fruit", A2: "Apple", A3: "Pear", A4: "Plum", B1: "Sold", B2: 3, B3: 5, B4: 7 }

function refreshed(xml: string, values: Record<string, string | number>): { changed: boolean; text: string; same: boolean } {
	const bytes = encodeUtf8(xml)
	const result = refreshChartCaches(bytes, grid(values))

	return { changed: result.changed, text: decodeUtf8(result.bytes), same: result.bytes === bytes }
}

describe("chartex caches", () => {
	it("keeps a chart's bytes when its data equals its cells", () => {
		const result = refreshed(chartex({}), CELLS)

		expect(result.changed).toBe(false)
		expect(result.same).toBe(true)
		// A number level without a format code reads as General.
		expect(
			refreshed(chartex({ values: `<cx:numDim type="val"><cx:f>Data!$B$2:$B$4</cx:f>${level([3, 5, 7])}</cx:numDim>` }), CELLS).same
		).toBe(true)
	})

	it("writes edited values, categories and series names, keeping a level's name", () => {
		const result = refreshed(chartex({}), { ...CELLS, A3: "Quince", B1: "Sales", B3: 50, B4: "n/a" })

		expect(result.changed).toBe(true)
		expect(result.text).toContain(
			'<cx:numDim type="val"><cx:f>Data!$B$2:$B$4</cx:f><cx:lvl ptCount="3" formatCode="General"><cx:pt idx="0">3</cx:pt><cx:pt idx="1">50</cx:pt></cx:lvl></cx:numDim>'
		)
		expect(result.text).toContain(
			'<cx:strDim type="cat"><cx:f>Data!$A$2:$A$4</cx:f><cx:lvl ptCount="3" name="Fruit"><cx:pt idx="0">Apple</cx:pt><cx:pt idx="1">Quince</cx:pt><cx:pt idx="2">Plum</cx:pt></cx:lvl></cx:strDim>'
		)
		expect(result.text).toContain("<cx:txData><cx:f>Data!$B$1</cx:f><cx:v>Sales</cx:v></cx:txData>")
	})

	it("reads values through a defined name, as Excel writes chartex references", () => {
		const values = `<cx:numDim type="val"><cx:f dir="row">_xlchart.v1.0</cx:f>${level([3, 5, 7], ' formatCode="General"')}</cx:numDim>`
		const result = refreshed(chartex({ values }), { ...CELLS, B2: 9 })

		expect(result.text).toContain(
			'<cx:f dir="row">_xlchart.v1.0</cx:f><cx:lvl ptCount="3" formatCode="General"><cx:pt idx="0">9</cx:pt>'
		)
	})

	it("writes a hierarchy's levels, the one nearest the values first", () => {
		// A treemap of Data!A2:B4 (region, then item) sized by C2:C4.
		const categories = `<cx:strDim type="cat"><cx:f>Data!$A$2:$B$4</cx:f>${level(["x", "y", "z"])}${level(["North", "", "South"])}</cx:strDim>`
		const values = `<cx:numDim type="size"><cx:f>Data!$C$2:$C$4</cx:f>${level([1, 2, 3], ' formatCode="General"')}</cx:numDim>`
		const data = { A2: "North", A4: "South", B2: "Oak", B3: "Elm", B4: "Fir", C2: 1, C3: 2, C4: 3 }
		const result = refreshed(chartex({ categories, values, layout: "treemap" }), data)

		expect(result.text).toContain(
			'<cx:f>Data!$A$2:$B$4</cx:f><cx:lvl ptCount="3"><cx:pt idx="0">Oak</cx:pt><cx:pt idx="1">Elm</cx:pt><cx:pt idx="2">Fir</cx:pt></cx:lvl><cx:lvl ptCount="3"><cx:pt idx="0">North</cx:pt><cx:pt idx="2">South</cx:pt></cx:lvl></cx:strDim>'
		)
		// The values were equal: left as written.
		expect(result.text).toContain(values)
	})

	it("lays a hierarchy out as its formula's dir states, not as the range's shape guesses", () => {
		// Data!A2:B3 with two values: the shape alone reads its rows as the points; dir="col" makes its columns them.
		const values = `<cx:numDim type="val"><cx:f>Data!$C$2:$C$3</cx:f>${level([1, 2], ' formatCode="General"')}</cx:numDim>`
		const data = { A2: "North", B2: "South", A3: "Oak", B3: "Fir", C2: 1, C3: 2 }
		const byColumns = refreshed(
			chartex({ categories: `<cx:strDim type="cat"><cx:f dir="col">Data!$A$2:$B$3</cx:f>${level(["a", "b"])}</cx:strDim>`, values }),
			data
		)

		expect(byColumns.text).toContain(
			'<cx:f dir="col">Data!$A$2:$B$3</cx:f><cx:lvl ptCount="2"><cx:pt idx="0">Oak</cx:pt><cx:pt idx="1">Fir</cx:pt></cx:lvl><cx:lvl ptCount="2"><cx:pt idx="0">North</cx:pt><cx:pt idx="1">South</cx:pt></cx:lvl></cx:strDim>'
		)

		const byRows = refreshed(
			chartex({ categories: `<cx:strDim type="cat"><cx:f dir="row">Data!$A$2:$B$3</cx:f>${level(["a", "b"])}</cx:strDim>`, values }),
			data
		)

		expect(byRows.text).toContain(
			'<cx:f dir="row">Data!$A$2:$B$3</cx:f><cx:lvl ptCount="2"><cx:pt idx="0">South</cx:pt><cx:pt idx="1">Fir</cx:pt></cx:lvl><cx:lvl ptCount="2"><cx:pt idx="0">North</cx:pt><cx:pt idx="1">Oak</cx:pt></cx:lvl></cx:strDim>'
		)
	})

	it("escapes a literal _xHHHH_ in the cache and draws it back as written in the cell", () => {
		const legend = '</cx:plotArea><cx:legend pos="t" align="ctr" overlay="0"/></cx:chart>'
		const xml = chartex({ layout: "funnel" }).replace("</cx:plotArea></cx:chart>", legend)
		const result = refreshed(xml, { ...CELLS, A3: "_x0041_", B1: "_x0041_" })

		expect(result.changed).toBe(true)
		expect(result.text).toContain('<cx:pt idx="1">_x005F_x0041_</cx:pt>')
		expect(result.text).toContain("<cx:v>_x005F_x0041_</cx:v>")

		const list = new DrawingList()
		const context = { list, theme: drawingTheme(undefined, () => "000000"), images: () => undefined, effects: false }

		convertChart(context, parseXml(encodeUtf8(result.text)), 480 * 9525, 320 * 9525)

		const drawn: string[] = []

		for (let item = 0; item < list.itemCount; item++) {
			if (list.kind(item) !== ItemKind.TEXT) continue

			const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

			if (text.kind === "body") drawn.push(text.paragraphs.map(p => p.runs.map(r => r.text).join("")).join("\n"))
		}

		// The category label and the legend's series name.
		expect(drawn.filter(text => text === "_x0041_")).toHaveLength(2)
		expect(drawn.some(text => text.includes("_x005F_"))).toBe(false)
	})

	it("turns number categories that now hold text into text ones", () => {
		const categories = `<cx:numDim type="cat"><cx:f>Data!$A$2:$A$4</cx:f>${level([1, 2, 3], ' formatCode="General"')}</cx:numDim>`
		const result = refreshed(chartex({ categories }), { ...CELLS, A2: 1, A3: 2, A4: "three" })

		expect(result.text).toContain(
			'<cx:strDim type="cat"><cx:f>Data!$A$2:$A$4</cx:f><cx:lvl ptCount="3"><cx:pt idx="0">1</cx:pt><cx:pt idx="1">2</cx:pt><cx:pt idx="2">three</cx:pt></cx:lvl></cx:strDim>'
		)
	})
})

describe("chartex charts in a session", () => {
	const request = { part: CHART_PART, width: 4_572_000, height: 2_743_200 }

	async function open(): Promise<Awaited<ReturnType<typeof openCharts>>> {
		const fixture = chartFixture(chartex({}))

		return openCharts({ ...fixture, parts: { ...fixture.parts, [CHART_PART]: { text: chartex({}), type: CHARTEX_TYPE } } })
	}

	it("draws an edit of its cells at once, and saves the cells' values", async () => {
		const { session, sheets } = await open()
		const first = await session.query("chart.render", request)

		expect(first.kind).toBe("drawing")
		expect((await session.query("chart.render", { ...request, since: first.stamp })).kind).toBe("same")

		changeOf(await session.command({ type: "cells.set", sheet: sheets[0] ?? 0, cells: cells([[2, 1, "50"]]) }))

		const after = await session.query("chart.render", { ...request, since: first.stamp })

		expect(after.kind).toBe("drawing")
		expect(after.stamp).not.toBe(first.stamp)
		expect(first.kind === "drawing" && after.kind === "drawing" ? Array.from(after.drawing.coords) : []).not.toEqual(
			first.kind === "drawing" ? Array.from(first.drawing.coords) : []
		)

		const saved = await session.save()

		if (!saved.ok) throw new Error(saved.message)

		expect(saved.changedParts).toContain(CHART_PART)
		expect(partText(saved.bytes, CHART_PART)).toContain(
			'<cx:f>Data!$B$2:$B$4</cx:f><cx:lvl ptCount="3" formatCode="General"><cx:pt idx="0">3</cx:pt><cx:pt idx="1">50</cx:pt><cx:pt idx="2">7</cx:pt></cx:lvl>'
		)
		session.close()
	})

	it("leaves the chart's bytes when nothing it reads was edited", async () => {
		const { session, sheets, bytes } = await open()

		changeOf(await session.command({ type: "cells.set", sheet: sheets[0] ?? 0, cells: cells([[8, 6, "12"]]) }))

		const saved = await session.save()

		if (!saved.ok) throw new Error(saved.message)

		expect(saved.changedParts).not.toContain(CHART_PART)
		expect(partText(saved.bytes, CHART_PART)).toBe(partText(bytes, CHART_PART))
		session.close()
	})
})
