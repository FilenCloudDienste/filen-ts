import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { unzipSync } from "fflate"
import { chartLayout, chartSource, newChartPart } from "../core/xlsx/charts/create"
import type { ChartCell, ChartSheetCells } from "../core/xlsx/charts/cache"
import type { SheetChartType } from "../core/xlsx/charts/edit"
import { readChartInfo } from "../core/xlsx/charts/model"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../core/sheet/protocol"
import { assertWellFormed, decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { XsdOracle, xsdOracleMissing } from "./oracles/xsd"
import { changeOf } from "./sheetNotesFixtures"
import { CHART_PART, KEPT, SOLD, barChart, chartFixture, openCharts, partText } from "./sheetChartFixtures"
import type { Fixture } from "./xlsxWriteFixtures"

// A chart inserted from a range (the series and labels read as Excel reads a selection), with its part, its frame in
// the sheet's drawing, the relationships and content type; and a chart frame deleted with the parts only it has.

const MISSING = xsdOracleMissing()
let oracle: XsdOracle | null = null

beforeAll(() => {
	oracle = MISSING === undefined ? new XsdOracle() : null
})

afterAll(() => {
	oracle?.dispose()
})

// A date cell: a serial in a date format, or in one showing its time only.
interface DateValue {
	readonly date: number
	readonly format?: string
}

type Value = string | number | DateValue | null

function sheetOf(rows: readonly (readonly Value[])[]): ChartSheetCells {
	const cell = (value: Value | undefined): ChartCell =>
		value === null || value === undefined
			? { kind: "empty", number: Number.NaN, text: "", format: "General" }
			: typeof value === "number"
				? { kind: "number", number: value, text: String(value), format: "General" }
				: typeof value === "object"
					? { kind: "number", number: value.date, text: String(value.date), format: value.format ?? "yyyy-mm-dd" }
					: { kind: "text", number: Number.NaN, text: value, format: "General" }

	return {
		lastRow: rows.length - 1,
		lastCol: 9,
		cell: (row, col) => cell(rows[row]?.[col]),
		hidden: () => false,
		hiddenRow: () => false,
		hiddenCol: () => false
	}
}

const range = (endRow: number, endCol: number) => ({ startRow: 0, startCol: 0, endRow, endCol })
const day = (index: number): DateValue => ({ date: 45_292 + index })
const hour = (hours: number): DateValue => ({ date: hours / 24, format: "h:mm" })
const hoursLong = (hours: number, format: string = "[h]:mm"): DateValue => ({ date: hours / 24, format })

// The categories and the series (name, values) a table's whole range makes, without the sheet's name.
function sourceOf(rows: readonly (readonly Value[])[], type: SheetChartType): (string | null)[][] {
	const all = range(rows.length - 1, Math.max(...rows.map(row => row.length)) - 1)
	const { categories, series } = chartSource("Data", all, chartLayout(sheetOf(rows), all, type), type)
	const short = (text: string | null): string | null => text?.replace(/Data!|\$/g, "") ?? null

	return [[short(categories)], ...series.map(line => [short(line.name), short(line.values)])]
}

// A chart of `asked` inserted beside it and saved: its series, its frame's first column and its part.
async function insertedChart(
	fixture: Fixture,
	asked: SheetRange,
	type: SheetChartType = "column"
): Promise<{ series: (string | null)[][]; col: number; chart: string }> {
	const { session, sheets } = await openCharts(fixture)
	const sheet = sheets[0] ?? 0

	changeOf(
		await session.command({
			type: "chart.insert",
			sheet,
			range: asked,
			chart: type,
			placement: { from: { row: asked.startRow, col: Math.min(16_383, asked.endCol + 2), rowOff: 0, colOff: 0 } }
		})
	)

	const anchor = (await session.layout(sheet)).extensions?.drawings?.objects.at(-1)?.anchor
	const result = await session.save()

	if (!result.ok) throw new Error(result.message)
	if (anchor === undefined || !("from" in anchor)) throw new Error("no anchor")

	const chart = partText(result.bytes, "xl/charts/chart2.xml")

	session.close()

	return {
		series: (readChartInfo(parseXml(encodeUtf8(chart)))?.plots[0]?.series ?? []).map(line => [line.name, line.categories, line.values]),
		col: anchor.from.col,
		chart
	}
}

describe("chart insertion", () => {
	it("reads a selection as Excel does: more rows than columns makes each column a series", () => {
		const table = sheetOf([
			["Fruit", "Sold", "Kept"],
			["Apple", 3, 1],
			["Pear", 5, 2],
			["Plum", 7, 4]
		])

		expect(chartLayout(table, range(3, 2), "column")).toEqual({ byColumns: true, nameLine: true, categoryLine: true })
		// As many rows as columns: each row is a series.
		expect(
			chartLayout(
				sheetOf([
					[null, "Q1", "Q2"],
					["East", 1, 2],
					["West", 3, 4]
				]),
				range(2, 2),
				"column"
			)
		).toEqual({
			byColumns: false,
			nameLine: true,
			categoryLine: true
		})
		// Numbers only: no labels.
		expect(
			chartLayout(
				sheetOf([
					[1, 2],
					[3, 4],
					[5, 6]
				]),
				range(2, 1),
				"line"
			)
		).toEqual({ byColumns: true, nameLine: false, categoryLine: false })
	})

	it("plots every value of a single numeric column or row, and names the series only by text in the first cell", () => {
		const column = sheetOf([[5], [1], [2], [3], [4], [6], [7], [8], [9], [10]])
		const columnLayout = chartLayout(column, range(9, 0), "column")

		expect(columnLayout).toEqual({ byColumns: true, nameLine: false, categoryLine: false })
		expect(chartSource("Data", range(9, 0), columnLayout, "column").series).toEqual([{ name: null, values: "Data!$A$1:$A$10" }])

		const row = sheetOf([[5, 1, 2, 3, 4, 6, 7, 8, 9, 10]])
		const rowLayout = chartLayout(row, range(0, 9), "column")

		expect(rowLayout).toEqual({ byColumns: false, nameLine: false, categoryLine: false })
		expect(chartSource("Data", range(0, 9), rowLayout, "column").series).toEqual([{ name: null, values: "Data!$A$1:$J$1" }])

		// A text header over one numeric column stays the series name.
		const named = chartLayout(sheetOf([["Sales"], [1], [2], [3]]), range(3, 0), "column")

		expect(named.nameLine).toBe(true)
		expect(chartSource("Data", range(3, 0), named, "column").series).toEqual([{ name: "Data!$A$1", values: "Data!$A$2:$A$4" }])
		expect(chartLayout(sheetOf([["Sales", 1, 2, 3]]), range(0, 3), "column").nameLine).toBe(true)

		// An empty first cell over numbers is no name.
		const blank = chartLayout(sheetOf([[null], [1], [2], [3]]), range(3, 0), "column")

		expect(blank.nameLine).toBe(false)
		expect(chartSource("Data", range(3, 0), blank, "column").series).toEqual([{ name: null, values: "Data!$A$1:$A$4" }])
		expect(chartLayout(sheetOf([[null, 1, 2, 3]]), range(0, 3), "column").nameLine).toBe(false)
		// A scatter of one numeric column is one series of every value.
		expect(chartSource("Data", range(9, 0), chartLayout(column, range(9, 0), "scatter"), "scatter")).toEqual({
			categories: null,
			series: [{ name: null, values: "Data!$A$1:$A$10" }]
		})
	})

	it("takes a first column of dates as the categories", () => {
		const table: Value[][] = [
			["Date", "Sales"],
			[day(0), 10],
			[day(1), 20],
			[day(2), 15]
		]

		for (const type of ["line", "column", "bar", "pie"] as const) {
			expect(sourceOf(table, type)).toEqual([["A2:A4"], ["B1", "B2:B4"]])
			// Without a header row.
			expect(sourceOf(table.slice(1), type)).toEqual([["A1:A3"], [null, "B1:B3"]])
		}

		// A scatter chart's x values, however few rows there are.
		expect(sourceOf(table, "scatter")).toEqual([["A2:A4"], ["B1", "B2:B4"]])
		expect(
			sourceOf(
				[
					["Date", "North", "South", "West"],
					[day(0), 1, 2, 3],
					[day(1), 4, 5, 6]
				],
				"scatter"
			)
		).toEqual([["A2:A3"], ["B1", "B2:B3"], ["C1", "C2:C3"], ["D1", "D2:D3"]])
	})

	it("takes a first row of dates as a header over numbers, never over more dates", () => {
		const months: Value[][] = [
			["Region", day(0), day(31), day(60)],
			["East", 1, 2, 3],
			["West", 4, 5, 6]
		]

		for (const type of ["line", "column", "bar"] as const)
			expect(sourceOf(months, type)).toEqual([["B1:D1"], ["A2", "B2:D2"], ["A3", "B3:D3"]])

		expect(sourceOf(months, "pie")).toEqual([["B1:D1"], ["A2", "B2:D2"]])
		// A blank below a date says nothing about it.
		expect(sourceOf([months[0] ?? [], ["East", null, 2, 3], ["West", 4, 5, 6]], "line")[0]).toEqual(["B1:D1"])
		// Start and end dates without a header keep their first row.
		expect(
			sourceOf(
				[
					[day(0), day(3)],
					[day(1), null],
					[day(2), day(5)]
				],
				"column"
			)
		).toEqual([["A1:A3"], [null, "B1:B3"]])
		expect(
			sourceOf(
				[
					["Plan", day(0), day(3)],
					["Build", day(1), day(4)],
					["Ship", day(2), day(5)],
					["Rest", day(3), day(6)]
				],
				"bar"
			)
		).toEqual([["A1:A4"], [null, "B1:B4"], [null, "C1:C4"]])
		// The same laid out in rows keeps its first column.
		expect(
			sourceOf(
				[
					["Plan", "Build", "Ship", "Rest"],
					[day(0), day(1), day(2), day(3)],
					[day(3), day(4), day(5), day(6)]
				],
				"bar"
			)
		).toEqual([["A1:D1"], [null, "A2:D2"], [null, "A3:D3"]])
	})

	it("takes dates over times as a header, never times over times", () => {
		expect(
			sourceOf(
				[
					["Name", day(0), day(1), day(2)],
					["Ann", hour(8), hour(7.5), hour(6)],
					["Ben", hour(4), hour(8), hour(8)]
				],
				"column"
			)
		).toEqual([["B1:D1"], ["A2", "B2:D2"], ["A3", "B3:D3"]])
		// Dates beside times name the rows.
		expect(
			sourceOf(
				[
					["Date", "In", "Out", "Break"],
					[day(0), hour(9), hour(17), hour(0.5)],
					[day(1), hour(8), hour(16), hour(1)]
				],
				"column"
			)
		).toEqual([["B1:D1"], ["A2", "B2:D2"], ["A3", "B3:D3"]])
		// In and out times without a header keep their first row.
		expect(
			sourceOf(
				[
					["Ann", hour(9), hour(17)],
					["Ben", hour(8), hour(16)],
					["Cat", hour(10), hour(18)],
					["Dan", hour(7), hour(15)]
				],
				"column"
			)
		).toEqual([["A1:A4"], [null, "B1:B4"], [null, "C1:C4"]])
	})

	it("plots elapsed times, which are amounts and label nothing", () => {
		for (const format of ["[h]:mm", "[mm]:ss", "[ss].00", '[=0]"";[h]:mm']) {
			const spent = (hours: number): DateValue => hoursLong(hours, format)

			expect(
				sourceOf(
					[
						["Planned", "Actual"],
						[spent(30), spent(28)],
						[spent(12), spent(15)],
						[spent(40), spent(41)]
					],
					"column"
				)
			).toEqual([[null], ["A1", "A2:A4"], ["B1", "B2:B4"]])
		}

		// Dates over or beside them are labels.
		expect(
			sourceOf(
				[
					["Name", day(0), day(1), day(2)],
					["Ann", hoursLong(8), hoursLong(7.5), hoursLong(6)],
					["Ben", hoursLong(4), hoursLong(8), hoursLong(8)]
				],
				"column"
			)
		).toEqual([["B1:D1"], ["A2", "B2:D2"], ["A3", "B3:D3"]])
		expect(
			sourceOf(
				[
					[day(0), hoursLong(8)],
					[day(1), hoursLong(7)],
					[day(2), hoursLong(6)]
				],
				"column"
			)
		).toEqual([["A1:A3"], [null, "B1:B3"]])
	})

	it("keeps the first row of dates over dates whose other column ends there", () => {
		expect(
			sourceOf(
				[
					[day(0), day(3)],
					[day(1), null],
					[day(2), null]
				],
				"column"
			)
		).toEqual([["A1:A3"], [null, "B1:B3"]])
		// The same laid out in rows keeps its first column.
		expect(
			sourceOf(
				[
					[day(0), day(1), day(2)],
					[day(3), null, null]
				],
				"column"
			)
		).toEqual([[null], [null, "A1:C1"], [null, "A2:C2"]])

		// Months without values yet still head their columns.
		for (const corner of ["Region", null])
			expect(
				sourceOf(
					[
						[corner, day(0), day(31), day(60)],
						["East", 1, null, null],
						["West", 4, null, null]
					],
					"column"
				)
			).toEqual([["B1:D1"], ["A2", "B2:D2"], ["A3", "B3:D3"]])
	})

	it("takes a first column of dates as a scatter chart's x values, however few its rows", () => {
		expect(
			sourceOf(
				[
					[day(0), 1, 2, 3],
					[day(1), 4, 5, 6]
				],
				"scatter"
			)
		).toEqual([["A1:A2"], [null, "B1:B2"], [null, "C1:C2"], [null, "D1:D2"]])
		// Beside another column of dates, of times, or under a header of numbers.
		expect(
			sourceOf(
				[
					[day(0), day(3), 5],
					[day(1), day(4), 6]
				],
				"scatter"
			)
		).toEqual([["A1:A2"], [null, "B1:B2"], [null, "C1:C2"]])
		expect(
			sourceOf(
				[
					[day(0), hour(9), hour(17)],
					[day(1), hour(8), hour(16)]
				],
				"scatter"
			)
		).toEqual([["A1:A2"], [null, "B1:B2"], [null, "C1:C2"]])
		expect(
			sourceOf(
				[
					["Date", 2023, 2024, 2025],
					[day(0), 1, 2, 3],
					[day(1), 4, 5, 6]
				],
				"scatter"
			)[0]
		).toEqual(["A1:A3"])
		// A first row of nothing but dates holds the x values itself.
		expect(
			sourceOf(
				[
					[day(0), day(1), day(2)],
					[day(3), day(4), day(5)]
				],
				"scatter"
			)
		).toEqual([["A1:C1"], [null, "A2:C2"]])
	})

	it("reads a scatter chart's points by rows when they lie in rows", () => {
		expect(
			sourceOf(
				[
					["X", 1, 2, 3, 4, 5],
					["Y", 2, 4, 6, 8, 10]
				],
				"scatter"
			)
		).toEqual([["B1:F1"], ["A2", "B2:F2"]])
		expect(
			sourceOf(
				[
					[1, 2, 3, 4, 5],
					[2, 4, 6, 8, 10]
				],
				"scatter"
			)
		).toEqual([["A1:E1"], [null, "A2:E2"]])
		expect(
			sourceOf(
				[
					[day(0), day(1), day(2)],
					[2, 4, 6]
				],
				"scatter"
			)
		).toEqual([["A1:C1"], [null, "A2:C2"]])
		expect(sourceOf([[1, 2, 3, 4, 5]], "scatter")).toEqual([[null], [null, "A1:E1"]])
		expect(sourceOf([["Sales", 1, 2, 3]], "scatter")).toEqual([[null], ["A1", "B1:D1"]])

		// A header row over fewer rows than columns still heads columns, whatever its corner holds.
		for (const corner of ["X", null])
			expect(
				sourceOf(
					[
						[corner, "A", "B", "C"],
						[1, 2, 3, 4],
						[2, 4, 5, 6]
					],
					"scatter"
				)
			).toEqual([["A2:A3"], ["B1", "B2:B3"], ["C1", "C2:C3"], ["D1", "D2:D3"]])

		// Dates head columns beside a corner that is no date itself.
		expect(
			sourceOf(
				[
					["X", day(0), day(31), day(60)],
					[1, 2, 3, 4],
					[2, 4, 5, 6]
				],
				"scatter"
			)
		).toEqual([["A2:A3"], ["B1", "B2:B3"], ["C1", "C2:C3"], ["D1", "D2:D3"]])

		// Names beside the values without a header, more rows than columns: by columns.
		expect(
			sourceOf(
				[
					["a", 1],
					["b", 2],
					["c", 3]
				],
				"scatter"
			)
		).toEqual([["A1:A3"], [null, "B1:B3"]])
	})

	it("charts whole columns, rows and sheets as far as the sheet's cells, beside them", async () => {
		const table = [
			["Sold", "Data!$A$2:$A$4", "Data!$B$2:$B$4"],
			["Kept", "Data!$A$2:$A$4", "Data!$C$2:$C$4"]
		]
		const fixture = chartFixture(barChart([SOLD]))
		const whole = { startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }
		const cached = '<c:ptCount val="3"/><c:pt idx="0"><c:v>3</c:v></c:pt>'

		for (const [asked, series, col] of [
			[{ ...whole, endCol: 2 }, table, 4],
			[{ ...whole, endCol: 1 }, table.slice(0, 1), 3],
			[{ ...whole, startCol: 1, endCol: 1 }, [["Sold", null, "Data!$B$2:$B$4"]], 3],
			[{ ...whole, endRow: 3 }, table, 4],
			[whole, table, 4]
		] as const) {
			const inserted = await insertedChart(fixture, asked)

			expect(inserted.series).toEqual(series)
			expect(inserted.col).toBe(col)
			expect(inserted.chart).toContain(cached)
		}
	})

	it("keeps the blank rows of a range that ends before the sheet does", async () => {
		const inserted = await insertedChart(chartFixture(barChart([SOLD])), range(9, 1))

		expect(inserted.series).toEqual([["Sold", "Data!$A$2:$A$10", "Data!$B$2:$B$10"]])
		expect(inserted.col).toBe(3)
	})

	it("charts an empty sheet's first cell, and refuses more cells in use than a chart takes", async () => {
		const whole = { startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }
		const fixture = chartFixture(barChart([SOLD]))
		const withBody = (data: string): Fixture => ({
			...fixture,
			sheets: fixture.sheets.map((sheet, index) =>
				index === 0 ? { ...sheet, body: `<sheetData>${data}</sheetData><drawing r:id="rId1"/>` } : sheet
			)
		})
		const empty = await insertedChart(withBody(""), whole)

		expect(empty.series).toEqual([["", null, "Data!$A$1"]])
		expect(empty.col).toBe(2)

		const { session, sheets } = await openCharts(
			withBody('<row r="1"><c r="A1"><v>1</v></c></row><row r="600000"><c r="B600000"><v>2</v></c></row>')
		)

		expect(
			await session.command({
				type: "chart.insert",
				sheet: sheets[0] ?? 0,
				range: { ...whole, endCol: 1 },
				chart: "column",
				placement: { from: { row: 0, col: 3, rowOff: 0, colOff: 0 } }
			})
		).toMatchObject({ ok: false, refusal: { reason: "tooLarge", detail: "chart" } })
		session.close()
	})

	it("refuses a series of more points than a chart plots", async () => {
		const points = 1 << 18
		const fixture = chartFixture(barChart([SOLD]))
		const { session, sheets } = await openCharts({
			...fixture,
			sheets: fixture.sheets.map((sheet, index) =>
				index === 0
					? {
							...sheet,
							body:
								`<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>1</v></c></row><row r="${String(points + 1)}">` +
								`<c r="B${String(points + 1)}"><v>2</v></c></row></sheetData><drawing r:id="rId1"/>`
						}
					: sheet
			)
		})
		const insert = (endRow: number) =>
			session.command({
				type: "chart.insert",
				sheet: sheets[0] ?? 0,
				range: range(endRow, 1),
				chart: "column",
				placement: { from: { row: 0, col: 3, rowOff: 0, colOff: 0 } }
			})

		// Whole columns, and the same cells given as a range.
		for (const endRow of [SHEET_MAX_ROWS - 1, points])
			expect(await insert(endRow)).toMatchObject({ ok: false, refusal: { reason: "tooLarge", detail: "chart" } })

		changeOf(await insert(points - 1))
		session.close()
	})

	it("writes formulas with characters XML cannot carry as well-formed markup", () => {
		const part = newChartPart(
			{ categories: "'A\u0001'!$A$2:$A$4", series: [{ name: "'A\u0001'!$B$1", values: "'A\u0001'!$B$2:$B$4" }] },
			"column",
			undefined,
			{ strict: false, date1904: false, numericCategories: false }
		)

		expect(() => {
			assertWellFormed(parseXml(part))
		}).not.toThrow()
		expect(decodeUtf8(part)).toContain("<c:f>'A\ufffd'!$B$1</c:f>")
	})

	it("inserts a chart of the selection: part, frame, relationships and content type, valid and saved", async () => {
		const { session, sheets } = await openCharts(chartFixture(barChart([SOLD, KEPT])))
		const sheet = sheets[0] ?? 0

		changeOf(
			await session.command({
				type: "chart.insert",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 3, endCol: 2 },
				chart: "column",
				placement: { from: { row: 5, col: 4, rowOff: 0, colOff: 0 } }
			})
		)

		const layout = await session.layout(sheet)
		const frames = layout.extensions?.drawings?.objects.filter(object => object.kind === "chart") ?? []

		expect(frames.map(object => object.chartPart)).toEqual([CHART_PART, "xl/charts/chart2.xml"])

		const result = await session.save()

		if (!result.ok) throw new Error(result.message)

		const files = unzipSync(result.bytes)
		const chart = decodeUtf8(files["xl/charts/chart2.xml"] ?? new Uint8Array(0))
		const read = readChartInfo(parseXml(encodeUtf8(chart)))

		expect(read?.plots[0]?.series.map(series => [series.name, series.categories, series.values])).toEqual([
			["Sold", "Data!$A$2:$A$4", "Data!$B$2:$B$4"],
			["Kept", "Data!$A$2:$A$4", "Data!$C$2:$C$4"]
		])
		expect(chart).toContain('<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="3"/><c:pt idx="0"><c:v>3</c:v></c:pt>')
		expect(decodeUtf8(files["[Content_Types].xml"] ?? new Uint8Array(0))).toContain(
			'<Override PartName="/xl/charts/chart2.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>'
		)
		expect(decodeUtf8(files["xl/drawings/_rels/drawing1.xml.rels"] ?? new Uint8Array(0))).toMatch(
			/Type="[^"]*\/chart" Target="\.\.\/charts\/chart2\.xml"/
		)
		expect(decodeUtf8(files["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))).toContain(
			'<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id='
		)

		if (oracle !== null)
			for (const name of ["xl/charts/chart2.xml", "xl/drawings/drawing1.xml"])
				expect([...(oracle.validate([files[name] ?? new Uint8Array(0)])[0]?.keys() ?? [])]).toEqual([])

		// The insert undoes completely.
		await session.undo()

		const undone = await session.save()

		if (!undone.ok) throw new Error(undone.message)

		expect(Object.keys(unzipSync(undone.bytes))).not.toContain("xl/charts/chart2.xml")
		session.close()
	})

	it("inserts every type it offers, each valid against the schema", async () => {
		for (const type of ["column", "bar", "line", "area", "pie", "doughnut", "scatter"] as const) {
			const { session, sheets } = await openCharts(chartFixture(barChart([SOLD])))

			changeOf(
				await session.command({
					type: "chart.insert",
					sheet: sheets[0] ?? 0,
					range: { startRow: 0, startCol: 0, endRow: 3, endCol: 2 },
					chart: type,
					placement: { from: { row: 5, col: 4, rowOff: 0, colOff: 0 } }
				})
			)

			const result = await session.save()

			if (!result.ok) throw new Error(result.message)

			const chart = partText(result.bytes, "xl/charts/chart2.xml")

			expect(readChartInfo(parseXml(encodeUtf8(chart)))?.plots[0]?.type).toBe(type)

			if (oracle !== null) expect([...(oracle.validate([encodeUtf8(chart)])[0]?.keys() ?? [])]).toEqual([])

			session.close()
		}
	})

	it("deletes a chart frame with its chart part and the style and colours only it has", async () => {
		const style =
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cs:chartStyle xmlns:cs="http://schemas.microsoft.com/office/drawing/2012/chartStyle" id="201"/>'
		const fixture = chartFixture(barChart([SOLD]), {
			"xl/charts/style1.xml": { text: style, type: "application/vnd.ms-office.chartstyle+xml" },
			"xl/charts/_rels/chart1.xml.rels": {
				text:
					'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
					'<Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2011/relationships/chartStyle" Target="style1.xml"/></Relationships>',
				type: "application/vnd.openxmlformats-package.relationships+xml"
			}
		})
		const { session, sheets } = await openCharts(fixture)
		const sheet = sheets[0] ?? 0
		const frame = (await session.layout(sheet)).extensions?.drawings?.objects.find(object => object.kind === "chart")

		if (frame === undefined) throw new Error("no chart frame")

		changeOf(await session.command({ type: "drawing.delete", sheet, objects: [{ key: frame.key, stamp: frame.stamp }] }))

		const result = await session.save()

		if (!result.ok) throw new Error(result.message)

		const names = Object.keys(unzipSync(result.bytes))

		expect(names).not.toContain(CHART_PART)
		expect(names).not.toContain("xl/charts/style1.xml")
		expect(names).not.toContain("xl/charts/_rels/chart1.xml.rels")
		session.close()
	})
})
