import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { deflateSync, strFromU8, unzipSync } from "fflate"
import { describe, expect, it, vi } from "vitest"
import { OdfPackage } from "../core/odf/package"
import { bytesSource, crc32, ZipArchive } from "../core/opc/index"
import { LABEL_POSITIONS, LEGENDS, MAX_CHART_BYTES, ODF_LABEL_POSITIONS, ODF_LEGENDS, readOdsCharts } from "../core/ods/charts/read"
import { odsChartsRefusal } from "../core/ods/charts/write"
import { odsToXlsx } from "../core/ods/convert/toXlsx"
import { openOds } from "../core/ods/open"
import { OdsIssues } from "../core/ods/issues"
import { OdsReadError } from "../core/ods/read/errors"
import { odsSource } from "../core/ods/source"
import { odsWriter } from "../core/ods/write/writer"
import { XLSX_FEATURES } from "../core/sheet/commands"
import type { SheetSessionApi } from "../core/sheet/protocol"
import { sheetRegistry } from "../core/sheet/registry"
import { RenderStyleTable, SheetSession, sessionFeature } from "../core/sheet/session"
import type { SheetDrawings } from "../core/xlsx/drawings/feature"
import { XlsxDocument } from "../core/xlsx/edit/document"
import type { SheetChartEdit } from "../core/xlsx/charts/edit"
import { XmlEditor } from "../core/xml/index"
import { CORPUS_DIR } from "./corpusDir"
import { odsBytes, table } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"
import { settle } from "./sheetNotesFixtures"

// ODF charts in an ODS session: each chart:chart object shows as a chart of its sheet, the chart editor's edits are
// written into the object (the rest of the package as it was), a frame on the page moves in table:shapes, and a
// chart the translation does not carry whole is refused rather than written otherwise.

const OBJECT_NS = [
	'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
	'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
	'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
	'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
	'xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0"',
	'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
	'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
	'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
	'xmlns:xlink="http://www.w3.org/1999/xlink"',
	'xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"'
].join(" ")

function chartObject(options: { readonly threeD?: boolean; readonly title?: string } = {}): string {
	return (
		`<?xml version="1.0" encoding="UTF-8"?><office:document-content ${OBJECT_NS} office:version="1.3"><office:automatic-styles>` +
		`<style:style style:name="ch3" style:family="chart"><style:chart-properties chart:stacked="false"${options.threeD === true ? ' chart:three-dimensional="true"' : ""}/></style:style>` +
		'<style:style style:name="ch5" style:family="chart"><style:chart-properties chart:display-label="true"/></style:style>' +
		'<style:style style:name="ch7" style:family="chart"><style:graphic-properties draw:fill-color="#004586"/></style:style>' +
		'</office:automatic-styles><office:body><office:chart><chart:chart svg:width="10cm" svg:height="6cm" chart:class="chart:bar">' +
		`<chart:title><text:p>${options.title ?? "Sales"}</text:p></chart:title><chart:legend chart:legend-position="end"/>` +
		'<chart:plot-area chart:style-name="ch3" table:cell-range-address="Data.A1:Data.B4">' +
		'<chart:axis chart:dimension="x" chart:name="primary-x"><chart:categories table:cell-range-address="Data.A2:Data.A4"/></chart:axis>' +
		'<chart:axis chart:dimension="y" chart:name="primary-y" chart:style-name="ch5"><chart:grid chart:class="major"/></chart:axis>' +
		'<chart:series chart:style-name="ch7" chart:values-cell-range-address="Data.B2:Data.B4" chart:label-cell-address="Data.B1" chart:class="chart:bar"/>' +
		"</chart:plot-area></chart:chart></office:chart></office:body></office:document-content>"
	)
}

const ROWS = ["Fruit,Sold", "Apple,3", "Pear,5", "Plum,7"]
	.map(line => {
		const [label, value] = line.split(",")
		const number = Number(value)
		const second = Number.isNaN(number)
			? `<table:table-cell office:value-type="string"><text:p>${value}</text:p></table:table-cell>`
			: `<table:table-cell office:value-type="float" office:value="${number}"><text:p>${number}</text:p></table:table-cell>`

		return `<table:table-row><table:table-cell office:value-type="string"><text:p>${label}</text:p></table:table-cell>${second}</table:table-row>`
	})
	.join("")

const FRAME =
	'<table:shapes><draw:frame draw:z-index="0" draw:name="Chart 1" svg:width="10cm" svg:height="6cm" svg:x="1cm" svg:y="2cm">' +
	'<draw:object xlink:href="./Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame></table:shapes>'

// `others`: more sheets of the workbook.
function workbook(object: string, others = ""): Uint8Array {
	return odsBytes({
		body: table("Data", ROWS, `${FRAME}<table:table-column table:number-columns-repeated="2"/>`) + others,
		extra: [{ name: "Object 1/content.xml", data: new TextEncoder().encode(object) }],
		manifestEntries:
			'<manifest:file-entry manifest:full-path="Object 1/" manifest:media-type="application/vnd.oasis.opendocument.chart"/>'
	})
}

// A session whose writer asks the charts, after each edit, whether the file can hold it (what the session's own
// edit check asks of them).
async function open(bytes: Uint8Array, checked = true): Promise<{ session: SheetSessionApi; document: XlsxDocument; sheet: number }> {
	const opened = await openOds(bytesSource(bytes.slice()))

	if (!opened.ok) throw new Error(opened.message)

	const writer = odsWriter(opened.workbook, undefined)
	const styles = new RenderStyleTable()
	const document = new XlsxDocument(opened.workbook, styles, {
		kind: "ods",
		settings: { author: "Test" },
		writer: {
			...writer,
			check: candidate => {
				if (!checked) return null

				const why = odsChartsRefusal(candidate)

				return why === null ? null : { reason: "chartUnsupported", detail: why }
			}
		}
	})
	const session = new SheetSession(
		document,
		styles,
		{ features: own => sheetRegistry([...XLSX_FEATURES, sessionFeature(own)]) },
		{ kind: "ods", slicing: IMMEDIATE },
		() => undefined
	)
	const info = await session.start()

	await session.intent()

	const sheet = info.sheets[0]?.id ?? 0

	await session.layout(sheet)
	await settle()

	return { session, document, sheet }
}

async function saved(session: SheetSessionApi): Promise<Uint8Array> {
	const result = await session.save()

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result.bytes
}

function entry(bytes: Uint8Array, name: string): string {
	return strFromU8(unzipSync(bytes)[name] ?? new Uint8Array(0))
}

const PART = "xl/charts/chart1.xml"

describe("ODF charts in an ODS session", () => {
	it("shows a chart:chart as a chart of its sheet, reading its cells", async () => {
		const { session, sheet } = await open(workbook(chartObject()))
		const chart = await session.query("chart.get", { sheet, part: PART })

		expect(chart?.refusal).toBeNull()
		// The object's patch does not write the series' look or the chart style.
		expect(chart?.lookFixed).toBe(true)
		expect(chart?.info.title).toBe("Sales")
		expect(chart?.info.legend).toBe("r")
		expect(chart?.info.plots[0]?.type).toBe("column")
		expect(chart?.info.plots[0]?.series[0]).toMatchObject({
			nameRef: "Data!$B$1",
			categories: "Data!$A$2:$A$4",
			values: "Data!$B$2:$B$4"
		})
		expect(chart?.info.axes.map(axis => axis.majorGridlines)).toEqual([false, true])

		const drawn = await session.query("chart.render", { part: PART, width: 3_600_000, height: 2_160_000 })

		expect(drawn.kind).toBe("drawing")
		session.close()
	})

	it("saves untouched as the source's bytes", async () => {
		const bytes = workbook(chartObject())
		const { session } = await open(bytes)

		expect(await saved(session)).toEqual(bytes)
		session.close()
	})

	it("writes a title, legend and axis edit into the chart object, the rest of the package as it was", async () => {
		const bytes = workbook(chartObject())
		const { session, sheet } = await open(bytes)

		for (const edit of [
			{ kind: "title", text: "Fruit sold" },
			{ kind: "legend", position: "b" },
			{ kind: "axis", axis: 2, patch: { max: 10, gridlines: false, title: "Count" } }
		] as const)
			expect((await session.command({ type: "chart.edit", sheet, part: PART, edit })).ok).toBe(true)

		const written = await saved(session)
		const object = entry(written, "Object 1/content.xml")

		expect(object).toContain("<chart:title><text:p>Fruit sold</text:p></chart:title>")
		expect(object).toContain('chart:legend-position="bottom"')
		expect(object).toContain('chart:maximum="10"')
		expect(object).not.toContain('<chart:grid chart:class="major"/>')
		const body = (text: string): string => text.slice(text.indexOf("<office:body>"))

		expect(body(entry(written, "content.xml"))).toBe(body(entry(bytes, "content.xml")))
		session.close()

		const again = await open(written)
		const chart = await again.session.query("chart.get", { sheet: again.sheet, part: PART })

		expect(chart?.info.title).toBe("Fruit sold")
		expect(chart?.info.legend).toBe("b")
		expect(chart?.info.axes[1]).toMatchObject({ max: 10, majorGridlines: false, title: "Count" })
		again.session.close()
	})

	it("writes a series' cells and a new series", async () => {
		const { session, sheet } = await open(workbook(chartObject()))

		expect(
			(
				await session.command({
					type: "chart.edit",
					sheet,
					part: PART,
					edit: { kind: "series.set", series: 0, values: "Data!$B$2:$B$3" }
				})
			).ok
		).toBe(true)
		expect(
			(
				await session.command({
					type: "chart.edit",
					sheet,
					part: PART,
					edit: { kind: "series.add", plot: 0, name: "=Data!$A$1", categories: "Data!$A$2:$A$4", values: "Data!$B$2:$B$4" }
				})
			).ok
		).toBe(true)

		const written = await saved(session)
		const object = entry(written, "Object 1/content.xml")

		expect(object).toContain('chart:values-cell-range-address="Data.B2:Data.B3"')
		expect(object).toContain('chart:label-cell-address="Data.A1"')
		session.close()
	})

	for (const [label, axis, plotArea, values] of [
		["a row inserted above", "rows", "Data.A2:Data.B5", "Data.B3:Data.B5"],
		["a column inserted before", "cols", "Data.B1:Data.C4", "Data.C2:Data.C4"]
	] as const)
		it(`moves the plot area's range with its series' cells, ${label}`, async () => {
			const { session, sheet } = await open(workbook(chartObject()))
			const inserted = await session.command({ type: "axis.insert", sheet, axis, at: 0, count: 1 })

			expect(inserted.ok).toBe(true)

			const object = entry(await saved(session), "Object 1/content.xml")

			expect(object).toContain(`chart:values-cell-range-address="${values}"`)
			expect(object).toContain(`<chart:plot-area chart:style-name="ch3" table:cell-range-address="${plotArea}">`)
			session.close()
		})

	it("refuses an edit of a chart it cannot write whole when it is made, keeping the chart as it was", async () => {
		const bytes = workbook(chartObject({ threeD: true }))
		const { session, document, sheet } = await open(bytes)

		expect(odsSource(document.workbook)?.charts[0]?.refusal).toBe("three-dimensional")

		const result = await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "title", text: "New" } })

		expect(result.ok).toBe(false)
		expect(odsChartsRefusal(document)).toBeNull()
		expect((await session.query("chart.get", { sheet, part: PART }))?.info.title).toBe("Sales")
		session.close()
	})

	it("refuses an edit it has no ODF form for (an automatic title)", async () => {
		const { session, sheet } = await open(workbook(chartObject()))

		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "title", text: "" } })).ok).toBe(false)
		session.close()
	})

	it("refuses a series' look and the chart style, which it does not write, rather than losing them on save", async () => {
		const { session, sheet } = await open(workbook(chartObject()))

		for (const edit of [
			{ kind: "series.format", series: 0, format: { color: "FF0000" } },
			{ kind: "series.errorBars", series: 0, errorBars: { type: "both", valueType: "stdErr", endCap: true } },
			{ kind: "style", style: 3 }
		] as const)
			expect((await session.command({ type: "chart.edit", sheet, part: PART, edit })).ok).toBe(false)

		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "title", text: "Kept" } })).ok).toBe(true)
		session.close()
	})

	it("moves a frame on the page in table:shapes", async () => {
		const { session, sheet } = await open(workbook(chartObject()))
		const drawings = (await session.layout(sheet)).extensions?.drawings as SheetDrawings | undefined
		const frame = drawings?.objects[0]

		if (frame === undefined) throw new Error("no frame")

		const moved = await session.command({
			type: "drawing.move",
			sheet,
			key: frame.key,
			stamp: frame.stamp,
			anchor: { mode: "absolute", x: 12_700 * 72, y: 12_700 * 36, cx: 12_700 * 200, cy: 12_700 * 100 }
		})

		expect(moved.ok).toBe(true)

		const content = entry(await saved(session), "content.xml")

		expect(content).toContain('svg:x="72pt"')
		expect(content).toContain('svg:width="200pt"')
		session.close()
	})
})

// An object whose plot area and what follows it are `plot` and `own` (its own table).
function plotObject(chartClass: string, plot: string, own = "", title = "<text:p>Sales</text:p>"): string {
	return (
		`<?xml version="1.0" encoding="UTF-8"?><office:document-content ${OBJECT_NS} office:version="1.3"><office:automatic-styles/>` +
		`<office:body><office:chart><chart:chart svg:width="10cm" svg:height="6cm" chart:class="${chartClass}">` +
		`<chart:title>${title}</chart:title><chart:plot-area>${plot}</chart:plot-area>${own}</chart:chart></office:chart></office:body></office:document-content>`
	)
}

const Y_AXIS = '<chart:axis chart:dimension="y" chart:name="primary-y"/>'
const AXES = `<chart:axis chart:dimension="x" chart:name="primary-x"/>${Y_AXIS}`

// A scatter chart of a series per x range, each reading column B of the rows its x range has; undefined: it names none.
function scatter(domains: readonly (string | undefined)[], axes = AXES): string {
	return plotObject(
		"chart:scatter",
		axes +
			domains
				.map(
					domain =>
						'<chart:series chart:values-cell-range-address="Data.B2:Data.B4" chart:class="chart:scatter">' +
						`${domain === undefined ? "" : `<chart:domain table:cell-range-address="${domain}"/>`}<chart:data-point chart:repeated="3"/></chart:series>`
				)
				.join("")
	)
}

async function infoOf(session: SheetSessionApi, sheet: number) {
	const chart = await session.query("chart.get", { sheet, part: PART })

	if (chart === null) throw new Error("no chart")

	return chart.info
}

async function xRanges(session: SheetSessionApi, sheet: number): Promise<(string | null)[]> {
	return (await infoOf(session, sheet)).plots.flatMap(plot => plot.series.map(series => series.categories))
}

// Each series of a saved object with the x range it names itself.
function domainsOf(bytes: Uint8Array): (string | null)[] {
	return [...entry(bytes, "Object 1/content.xml").matchAll(/<chart:series\b[^>]*?(?:\/>|>.*?<\/chart:series>)/gu)].map(
		([series]) => /^<chart:series[^>]*><chart:domain table:cell-range-address="([^"]*)"\/>/u.exec(series)?.[1] ?? null
	)
}

// Saves, opens what was saved and returns its x ranges.
async function reopened(bytes: Uint8Array): Promise<(string | null)[]> {
	const again = await open(bytes)
	const ranges = await xRanges(again.session, again.sheet)

	again.session.close()

	return ranges
}

describe("ODF scatter charts", () => {
	const A = "Data.A2:Data.A4"
	const B = "Data.B2:Data.B4"

	it("gives a series without an x range the chart's first one, as LibreOffice leaves a repeated one out", async () => {
		const bytes = workbook(scatter([A, undefined, B, undefined]))
		const { session, sheet } = await open(bytes)

		expect(await xRanges(session, sheet)).toEqual(["Data!$A$2:$A$4", "Data!$A$2:$A$4", "Data!$B$2:$B$4", "Data!$A$2:$A$4"])
		session.close()

		const converted = await odsToXlsx(bytes)

		if (!converted.ok) throw new Error(converted.message)

		expect(entry(converted.bytes, "xl/charts/chart1.xml").match(/<c:xVal>/gu)).toHaveLength(4)
	})

	it("does not name a series after its x range's column in the copy of the cells the object carries", async () => {
		const copy =
			'<table:table table:name="local-table"><table:table-header-columns><table:table-column/></table:table-header-columns><table:table-header-rows><table:table-row><table:table-cell/><table:table-cell><text:p>Column A</text:p></table:table-cell><table:table-cell><text:p>Column B</text:p></table:table-cell></table:table-row></table:table-header-rows></table:table>'
		const { session, sheet } = await open(workbook(scatter([A]).replace("</chart:chart>", `${copy}</chart:chart>`)))

		expect((await infoOf(session, sheet)).plots[0]?.series[0]?.name).toBe("")
		session.close()
	})

	it("reads the x axis' categories where no series names an x range", async () => {
		const axes = `<chart:axis chart:dimension="x" chart:name="primary-x"><chart:categories table:cell-range-address="${A}"/></chart:axis>${Y_AXIS}`
		const { session, sheet } = await open(workbook(scatter([undefined, B], axes)))

		expect(await xRanges(session, sheet)).toEqual(["Data!$A$2:$A$4", "Data!$B$2:$B$4"])
		session.close()
	})

	for (const [label, domains, moved, renamed] of [
		["one series", [A], ["Data.A3:Data.A5"], ["Fruit.A3:Fruit.A5"]],
		["an x range the series share", [A, undefined], ["Data.A3:Data.A5", null], ["Fruit.A3:Fruit.A5", null]],
		["an x range each", [A, B], ["Data.A3:Data.A5", "Data.B3:Data.B5"], ["Fruit.A3:Fruit.A5", "Fruit.B3:Fruit.B5"]]
	] as const)
		it(`takes a title edit, a row inserted above and a sheet renamed, with ${label}`, async () => {
			const { session, sheet } = await open(workbook(scatter(domains)))

			expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "title", text: "New" } })).ok).toBe(true)
			expect(domainsOf(await saved(session))).toEqual(domains.map(domain => domain ?? null))
			expect((await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 })).ok).toBe(true)
			expect(domainsOf(await saved(session))).toEqual(moved)
			expect((await session.command({ type: "sheet.rename", sheet, name: "Fruit" })).ok).toBe(true)

			const bytes = await saved(session)

			expect(domainsOf(bytes)).toEqual(renamed)
			expect(entry(bytes, "Object 1/content.xml")).toContain('chart:values-cell-range-address="Fruit.B3:Fruit.B5"')

			const ranges = await xRanges(session, sheet)

			session.close()
			expect(await reopened(bytes)).toEqual(ranges)
		})

	it("moves an x range the axis holds on the axis", async () => {
		const axes = `<chart:axis chart:dimension="x" chart:name="primary-x"><chart:categories table:cell-range-address="${A}"/></chart:axis>${Y_AXIS}`
		const { session, sheet } = await open(workbook(scatter([undefined, undefined], axes)))

		expect((await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 })).ok).toBe(true)

		const bytes = await saved(session)

		expect(domainsOf(bytes)).toEqual([null, null])
		expect(entry(bytes, "Object 1/content.xml")).toContain('<chart:categories table:cell-range-address="Data.A3:Data.A5"/>')
		session.close()
	})

	it("hands a shared x range on when its series goes", async () => {
		const { session, sheet } = await open(workbook(scatter([A, undefined, undefined])))

		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "series.remove", series: 0 } })).ok).toBe(true)

		const bytes = await saved(session)

		expect(domainsOf(bytes)).toEqual([A, null])
		expect(await reopened(bytes)).toEqual(["Data!$A$2:$A$4", "Data!$A$2:$A$4"])
		session.close()
	})

	it("changes the x range of one series, the others keeping theirs", async () => {
		const { session, sheet } = await open(workbook(scatter([A, undefined, undefined])))
		const set = (series: number, categories: string) =>
			session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "series.set", series, categories } })

		expect((await set(1, "Data!$B$2:$B$4")).ok).toBe(true)
		expect(domainsOf(await saved(session))).toEqual([A, B, null])
		expect((await set(0, "Data!$A$3:$A$4")).ok).toBe(true)

		const bytes = await saved(session)

		expect(domainsOf(bytes)).toEqual(["Data.A3:Data.A4", B, A])
		expect(await reopened(bytes)).toEqual(["Data!$A$3:$A$4", "Data!$B$2:$B$4", "Data!$A$2:$A$4"])
		session.close()
	})

	it("writes the x range of an added series", async () => {
		const { session, sheet } = await open(workbook(scatter([A])))
		const add = (categories: string) =>
			session.command({
				type: "chart.edit",
				sheet,
				part: PART,
				edit: { kind: "series.add", plot: 0, name: null, categories, values: "Data!$B$2:$B$4" }
			})

		expect((await add("Data!$B$2:$B$4")).ok).toBe(true)
		expect((await add("Data!$A$2:$A$4")).ok).toBe(true)

		const bytes = await saved(session)

		expect(domainsOf(bytes)).toEqual([A, B, null])
		expect(await reopened(bytes)).toEqual(["Data!$A$2:$A$4", "Data!$B$2:$B$4", "Data!$A$2:$A$4"])
		session.close()
	})

	it("writes a series added after another one was removed", async () => {
		const bars = plotObject(
			"chart:bar",
			AXES +
				["Data.B2:Data.B3", "Data.B3:Data.B4"]
					.map(values => `<chart:series chart:values-cell-range-address="${values}" chart:class="chart:bar"/>`)
					.join("")
		)

		for (const [object, categories, domains] of [
			[bars, null, [null, null]],
			[scatter([A, undefined]), "Data!$B$2:$B$4", [A, B]]
		] as const) {
			const { session, sheet } = await open(workbook(object))
			const edit = (change: object): Promise<{ readonly ok: boolean }> =>
				session.command({ type: "chart.edit", sheet, part: PART, edit: change } as Parameters<typeof session.command>[0])

			expect((await edit({ kind: "series.remove", series: 0 })).ok).toBe(true)
			expect((await edit({ kind: "series.add", plot: 0, name: null, categories, values: "Data!$B$2:$B$4" })).ok).toBe(true)

			const ranges = await xRanges(session, sheet)
			const bytes = await saved(session)

			expect(domainsOf(bytes)).toEqual(domains)
			expect(await reopened(bytes)).toEqual(ranges)
			session.close()
		}
	})

	it("saves a series removed before or after the chart's type or grouping changed", async () => {
		const bars = plotObject(
			"chart:bar",
			AXES +
				["Data.B2:Data.B3", "Data.B3:Data.B4"]
					.map(values => `<chart:series chart:values-cell-range-address="${values}" chart:class="chart:bar"/>`)
					.join("")
		)
		const remove: SheetChartEdit = { kind: "series.remove", series: 0 }
		const changes: [SheetChartEdit, string][] = [
			[{ kind: "type", plot: 0, type: "line" }, "chart:line"],
			[{ kind: "type", plot: 0, type: "column", grouping: "stacked" }, "chart:bar"]
		]

		for (const [change, chartClass] of changes)
			for (const edits of [
				[change, remove],
				[remove, change]
			]) {
				const { session, sheet } = await open(workbook(bars))

				for (const edit of edits) expect((await session.command({ type: "chart.edit", sheet, part: PART, edit })).ok).toBe(true)

				const object = entry(await saved(session), "Object 1/content.xml")

				expect(object.match(/<chart:series [^>]*>/gu)).toEqual([
					`<chart:series chart:values-cell-range-address="Data.B3:Data.B4" chart:class="${chartClass}"/>`
				])
				session.close()
			}
	})

	it("refuses to turn a scatter chart's x ranges into categories", async () => {
		const { session, sheet } = await open(workbook(scatter([A, undefined])))

		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "type", plot: 0, type: "line" } })).ok).toBe(
			false
		)
		session.close()
	})
})

describe("ODF doughnut charts", () => {
	const slices = (chartClass: string): string =>
		`<chart:series chart:values-cell-range-address="Data.B2:Data.B4" chart:class="${chartClass}"/>`

	it("reads a ring chart's series as rings, whichever class they name", async () => {
		for (const chartClass of ["chart:circle", "chart:ring"]) {
			const { session, sheet } = await open(workbook(plotObject("chart:ring", slices(chartClass))))

			expect((await infoOf(session, sheet)).plots.map(plot => plot.type)).toEqual(["doughnut"])
			session.close()
		}
	})

	it("writes a pie made a doughnut as LibreOffice does: a ring chart of circle series", async () => {
		const { session, sheet } = await open(workbook(plotObject("chart:circle", slices("chart:circle"))))

		expect(
			(await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "type", plot: 0, type: "doughnut" } })).ok
		).toBe(true)

		const object = entry(await saved(session), "Object 1/content.xml")

		expect(object).toMatch(/<chart:chart [^>]*chart:class="chart:ring"/u)
		expect(object).toMatch(/<chart:series [^>]*chart:class="chart:circle"/u)
		session.close()
	})
})

describe("ODF chart text", () => {
	it("reads a title in document order", async () => {
		const title = (markup: string): string => plotObject("chart:bar", AXES, "", `<text:p>${markup}</text:p>`)

		for (const [markup, text] of [
			["Sales<text:line-break/>2026", "Sales\n2026"],
			["Net <text:span>profit</text:span> 2026", "Net profit 2026"],
			["<text:span>Net</text:span> <text:span>profit</text:span>", "Net profit"],
			['a<text:s text:c="2"/>b<text:tab/>c', "a  b\tc"]
		] as const) {
			const { session, sheet } = await open(workbook(title(markup)))

			expect((await infoOf(session, sheet)).title).toBe(text)
			session.close()
		}
	})

	it("reads an axis title in document order", async () => {
		const axes = `<chart:axis chart:dimension="x" chart:name="primary-x"><chart:title><text:p>Per<text:line-break/>year</text:p></chart:title></chart:axis>${Y_AXIS}`
		const { session, sheet } = await open(workbook(plotObject("chart:bar", axes)))

		expect((await infoOf(session, sheet)).axes[0]?.title).toBe("Per\nyear")
		session.close()
	})
})

describe("ODF series named by text", () => {
	const named = (attributes: string, own = ""): string =>
		plotObject("chart:bar", `${AXES}<chart:series chart:values-cell-range-address="Data.B2:Data.B4" ${attributes}/>`, own)
	const LITERAL = 'loext:label-string="&quot;Say &quot;&quot;hi&quot;&quot;&quot;"'
	const HEADER =
		'<table:table table:name="local-table"><table:table-header-columns><table:table-column/></table:table-header-columns><table:table-header-rows><table:table-row><table:table-cell/><table:table-cell><text:p>Header</text:p></table:table-cell></table:table-row></table:table-header-rows><table:table-rows/></table:table>'

	async function nameOf(object: string): Promise<[string, string | null]> {
		const { session, sheet } = await open(workbook(object))
		const series = (await infoOf(session, sheet)).plots[0]?.series[0]

		session.close()

		return [series?.name ?? "", series?.nameRef ?? null]
	}

	it("takes the name from its cell, else its text, else the chart's own table", async () => {
		expect(await nameOf(named(LITERAL))).toEqual(['Say "hi"', null])
		expect(await nameOf(named(LITERAL, HEADER))).toEqual(['Say "hi"', null])
		expect((await nameOf(named(`chart:label-cell-address="Data.B1" ${LITERAL}`)))[1]).toBe("Data!$B$1")
		// No string literal of its own.
		expect(await nameOf(named('loext:label-string="Data.B1"', HEADER))).toEqual(["Header", null])
	})

	it("keeps the text through another edit and drops it for a cell or no name", async () => {
		const after = async (edit: SheetChartEdit): Promise<string> => {
			const { session, sheet } = await open(workbook(named(LITERAL)))

			expect((await session.command({ type: "chart.edit", sheet, part: PART, edit })).ok).toBe(true)

			const object = entry(await saved(session), "Object 1/content.xml")

			session.close()

			return object
		}

		expect(await after({ kind: "title", text: "New" })).toContain(LITERAL)

		const celled = await after({ kind: "series.set", series: 0, name: "=Data!$B$1" })

		expect(celled).toContain('chart:label-cell-address="Data.B1"')
		expect(celled).not.toContain("loext:label-string")
		expect(await after({ kind: "series.set", series: 0, name: null })).not.toContain("loext:label-string")
	})
})

// A chart of `series` cells per row, its data its own: rows straight under table:table, as Excel writes them.
const OWN_TABLE =
	'<table:table table:name="local-table"><table:table-header-columns><table:table-column/></table:table-header-columns>' +
	"<table:table-header-rows><table:table-row><table:table-cell/><table:table-cell><text:p>1981</text:p></table:table-cell><table:table-cell><text:p>1991</text:p></table:table-cell></table:table-row></table:table-header-rows>" +
	[
		["65 to 74", 6, 13],
		["75 or more", 3, 4]
	]
		.map(
			([label, ...values]) =>
				`<table:table-row><table:table-cell><text:p>${String(label)}</text:p></table:table-cell>${values.map(value => `<table:table-cell office:value-type="float" office:value="${String(value)}"/>`).join("")}</table:table-row>`
		)
		.join("") +
	"</table:table>"

// The bar chart of OWN_TABLE's columns, or its rows, with the table named as `own` writes it.
function ownObject(own = "local-table", rows = false, tableMarkup = OWN_TABLE): string {
	const range = (from: string, to: string): string => `${own}.${from}:${own === "local-table" ? "" : own}.${to}`
	const series = (label: string, values: string): string =>
		`<chart:series chart:label-cell-address="${own}.${label}" chart:values-cell-range-address="${values}" chart:class="chart:bar"/>`

	return plotObject(
		"chart:bar",
		`<chart:axis chart:dimension="x" chart:name="primary-x"><chart:categories table:cell-range-address="${rows ? range("$B$1", "$C$1") : range("$A$2", "$A$3")}"/></chart:axis>${Y_AXIS}` +
			(rows
				? series("$A$2", range("$B$2", "$C$2")) + series("$A$3", range("$B$3", "$C$3"))
				: series("$B$1", range("$B$2", "$B$3")) + series("$C$1", range("$C$2", "$C$3"))),
		tableMarkup
	)
}

async function converted(bytes: Uint8Array): Promise<{ readonly chart: string; readonly lossy: readonly unknown[] }> {
	const result = await odsToXlsx(bytes)

	if (!result.ok) throw new Error(result.message)

	return { chart: entry(result.bytes, "xl/charts/chart1.xml"), lossy: result.lossy }
}

async function openedOf(bytes: Uint8Array) {
	const opened = await openOds(bytesSource(bytes))

	if (!opened.ok) throw new Error(opened.message)

	return opened
}

function values(chart: string): string[][] {
	return [...chart.matchAll(/<c:(?:val|yVal)><c:numLit>(.*?)<\/c:numLit>/gu)].map(([, markup = ""]) =>
		[...markup.matchAll(/<c:v>([^<]*)<\/c:v>/gu)].map(([, value = ""]) => value)
	)
}

describe("ODF charts holding their own data", () => {
	for (const [label, own, rows, names, categories, points] of [
		[
			"in columns",
			"local-table",
			false,
			["1981", "1991"],
			["65 to 74", "75 or more"],
			[
				["6", "3"],
				["13", "4"]
			]
		],
		[
			"in rows",
			"local-table",
			true,
			["65 to 74", "75 or more"],
			["1981", "1991"],
			[
				["6", "13"],
				["3", "4"]
			]
		],
		[
			"under a quoted name",
			"'local-table'",
			false,
			["1981", "1991"],
			["65 to 74", "75 or more"],
			[
				["6", "3"],
				["13", "4"]
			]
		]
	] as const)
		it(`shows and converts series ${label}`, async () => {
			const bytes = workbook(ownObject(own, rows))
			const { session, sheet } = await open(bytes)
			const series = (await infoOf(session, sheet)).plots[0]?.series ?? []

			expect(series.map(one => [one.name, one.nameRef, one.values])).toEqual(names.map(name => [name, null, null]))

			const drawn = JSON.stringify(await session.query("chart.render", { part: PART, width: 3_600_000, height: 2_160_000 }))

			for (const text of categories) expect(drawn).toContain(text)

			session.close()

			const { chart, lossy } = await converted(bytes)

			expect(values(chart)).toEqual(points)
			expect(chart).not.toContain("<c:f>")
			expect(lossy).toEqual([])
		})

	it("gives each series of a combined chart its own values where their classes alternate", async () => {
		const series = (column: string, chartClass: string): string =>
			`<chart:series chart:label-cell-address="local-table.$${column}$1" chart:values-cell-range-address="local-table.$${column}$2:.$${column}$2" chart:class="chart:${chartClass}"/>`
		const row = (cells: string): string => `<table:table-row><table:table-cell/>${cells}</table:table-row>`
		const object = plotObject(
			"chart:bar",
			AXES + series("B", "bar") + series("C", "line") + series("D", "bar"),
			`<table:table table:name="local-table"><table:table-rows>${row(["Sales", "Target", "Costs"].map(name => `<table:table-cell><text:p>${name}</text:p></table:table-cell>`).join(""))}${row([11, 21, 31].map(value => `<table:table-cell office:value-type="float" office:value="${String(value)}"/>`).join(""))}</table:table-rows></table:table>`
		)
		const { chart } = await converted(workbook(object))
		const plot = (kind: string): (string | undefined)[][] =>
			[
				...(new RegExp(`<c:${kind}>.*</c:${kind}>`, "u").exec(chart)?.[0] ?? "").matchAll(
					/<c:tx><c:v>([^<]*)<\/c:v><\/c:tx>.*?<c:val>.*?<c:v>([^<]*)<\/c:v>/gu
				)
			].map(([, ...found]) => found)

		expect(plot("barChart")).toEqual([
			["Sales", "11"],
			["Costs", "31"]
		])
		expect(plot("lineChart")).toEqual([["Target", "21"]])
	})

	it("takes a title, legend and axis edit and saves it, the data as written", async () => {
		const { session, sheet } = await open(workbook(ownObject()))

		for (const edit of [
			{ kind: "title", text: "New" },
			{ kind: "legend", position: "b" },
			{ kind: "axis", axis: 2, patch: { max: 20 } },
			{ kind: "series.remove", series: 0 }
		] as const)
			expect((await session.command({ type: "chart.edit", sheet, part: PART, edit })).ok).toBe(true)

		const bytes = await saved(session)

		expect(entry(bytes, "Object 1/content.xml")).toContain(OWN_TABLE)
		session.close()
		expect(values((await converted(bytes)).chart)).toEqual([["13", "4"]])
	})

	it("reads x values from its own table, shared ones too", async () => {
		const point = (attributes: string, inner = ""): string =>
			`<chart:series chart:values-cell-range-address="${attributes}" chart:class="chart:scatter">${inner}</chart:series>`
		const object = plotObject(
			"chart:scatter",
			AXES +
				point("local-table.$C$2:.$C$3", '<chart:domain table:cell-range-address="local-table.$B$2:.$B$3"/>') +
				point("local-table.$B$2:.$B$3"),
			OWN_TABLE
		)
		const literal = '<c:xVal><c:numLit><c:formatCode>General</c:formatCode><c:ptCount val="2"/><c:pt idx="0"><c:v>6</c:v></c:pt>'
		const { session, sheet } = await open(workbook(object))

		expect((await converted(workbook(object))).chart.split(literal)).toHaveLength(3)
		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "type", plot: 0, type: "line" } })).ok).toBe(
			false
		)
		// The x range goes on with the series that shared it.
		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "series.remove", series: 0 } })).ok).toBe(true)

		const bytes = await saved(session)

		expect(domainsOf(bytes)).toEqual(["local-table.$B$2:.$B$3"])
		expect((await converted(bytes)).chart.split(literal)).toHaveLength(2)
		session.close()
	})

	const CELLS = { label: "Data.$B$1", categories: "Data.$A$2:.$A$3", values: "Data.$B$2:.$B$3" }

	// A chart of one series: what `own` names read from its own table, the rest from cells.
	function mixedObject(own: Partial<typeof CELLS>, chartClass = "chart:bar"): string {
		const at = { ...CELLS, ...own }

		return plotObject(
			chartClass,
			`<chart:axis chart:dimension="x" chart:name="primary-x"><chart:categories table:cell-range-address="${at.categories}"/></chart:axis>${Y_AXIS}` +
				`<chart:series chart:label-cell-address="${at.label}" chart:values-cell-range-address="${at.values}" chart:class="${chartClass}"/>`,
			OWN_TABLE
		)
	}

	it("keeps values read from cells beside a name or categories of its own", async () => {
		const live = "<c:f>Data!$B$2:$B$3</c:f>"
		const named = await converted(workbook(mixedObject({ label: "local-table.$C$1" })))

		expect(named.lossy).toEqual([])
		expect(named.chart).toContain(live)
		expect(named.chart).toContain("<c:tx><c:v>1991</c:v></c:tx>")
		expect(named.chart).toContain("<c:f>Data!$A$2:$A$3</c:f>")

		const points = await converted(workbook(mixedObject({ label: "local-table.$C$1" }, "chart:scatter")))

		expect(points.chart).toContain("<c:tx><c:v>1991</c:v></c:tx>")

		const labelled = await converted(workbook(mixedObject({ categories: "local-table.$A$2:.$A$3" })))

		expect(labelled.lossy).toEqual([])
		expect(labelled.chart).toContain(live)
		expect(labelled.chart).toContain(
			'<c:cat><c:strLit><c:ptCount val="2"/><c:pt idx="0"><c:v>65 to 74</c:v></c:pt><c:pt idx="1"><c:v>75 or more</c:v></c:pt></c:strLit></c:cat>'
		)
		expect(labelled.chart).toContain("<c:f>Data!$B$1</c:f>")
	})

	it("reads the values of one series from cells and another's from its own table", async () => {
		const series = (label: string, range: string): string =>
			`<chart:series chart:label-cell-address="${label}" chart:values-cell-range-address="${range}" chart:class="chart:bar"/>`
		const object = plotObject(
			"chart:bar",
			AXES + series("local-table.$B$1", "Data.$B$2:.$B$3") + series("local-table.$C$1", "local-table.$C$2:.$C$3"),
			OWN_TABLE
		)
		const { session, sheet } = await open(workbook(object))

		expect((await infoOf(session, sheet)).plots[0]?.series.map(one => [one.name, one.values])).toEqual([
			["1981", "Data!$B$2:$B$3"],
			["1991", null]
		])
		// The last series of its own data gone, the other's name is still the table's.
		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "series.remove", series: 1 } })).ok).toBe(true)

		const { chart } = await converted(await saved(session))

		expect(chart).toContain("<c:tx><c:v>1981</c:v></c:tx>")
		expect(chart).toContain("<c:f>Data!$B$2:$B$3</c:f>")
		session.close()
	})

	it("takes cells for the values of its only series, the name and categories still its own", async () => {
		const own = { label: "local-table.$B$1", categories: "local-table.$A$2:.$A$3", values: "local-table.$B$2:.$B$3" }
		const { session, sheet } = await open(workbook(mixedObject(own)))
		const edit = { kind: "series.set", series: 0, values: "=Data!$B$2:$B$3" } as const

		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit })).ok).toBe(true)

		const bytes = await saved(session)

		expect(entry(bytes, "Object 1/content.xml")).toContain('chart:values-cell-range-address="Data.B2:Data.B3"')

		const { chart } = await converted(bytes)

		expect(chart).toContain("<c:f>Data!$B$2:$B$3</c:f>")
		expect(chart).toContain("<c:tx><c:v>1981</c:v></c:tx>")
		expect(chart).toContain("<c:v>75 or more</c:v>")
		session.close()
	})

	it("copies with its sheet, the copy's object holding the data", async () => {
		for (const object of [ownObject(), mixedObject({ label: "local-table.$B$1", categories: "local-table.$A$2:.$A$3" })]) {
			const { session, sheet } = await open(workbook(object))

			// Edited before the copy: the copy's object says the chart as it is.
			expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "title", text: "New" } })).ok).toBe(true)
			expect((await session.command({ type: "sheet.duplicate", sheet })).ok).toBe(true)

			const bytes = await saved(session)
			const copy = entry(bytes, "Object 2/content.xml")

			session.close()
			expect(copy).toContain(OWN_TABLE)
			expect(copy).toContain("<text:p>New</text:p>")

			const result = await odsToXlsx(bytes)

			if (!result.ok) throw new Error(result.message)

			const [first, second] = [1, 2].map(n => entry(result.bytes, `xl/charts/chart${String(n)}.xml`))

			expect(result.lossy).toEqual([])
			expect(second).toContain("<c:v>75 or more</c:v>")
			// What it reads from cells it reads from the copy's.
			expect(second).toBe(first?.replaceAll("Data!", "'Data (2)'!"))
		}
	})

	describe("of many points", () => {
		const cell = (value: number): string => `<table:table-cell office:value-type="float" office:value="${String(value)}"/>`
		const cells = (points: number): string[] => Array.from({ length: points }, (_, k) => cell(k + 1))
		const line = (range: string, rows: string): string =>
			plotObject(
				"chart:line",
				`${AXES}<chart:series chart:values-cell-range-address="${range}" chart:class="chart:line"/>`,
				`<table:table table:name="local-table"><table:table-rows><table:table-row><table:table-cell/></table:table-row>${rows}</table:table-rows></table:table>`
			)
		const row = (inner: string): string => `<table:table-row><table:table-cell/>${inner}</table:table-row>`
		// Under a header row, beside a label column.
		const column = (points: number): string => line(`local-table.$B$2:.$B$${String(points + 1)}`, cells(points).map(row).join(""))

		for (const [label, object, points] of [
			["in a column", column(10_000), 10_000],
			["in a row", line("local-table.$B$2:.$BES$2", row(cells(1500).join(""))), 1500]
		] as const)
			it(`reads all ${String(points)} ${label}`, async () => {
				const { chart, lossy } = await converted(workbook(object))
				const read = values(chart)[0] ?? []

				expect(lossy).toEqual([])
				expect(read).toHaveLength(points)
				expect(read.at(-1)).toBe(String(points))
			})

		for (const [label, object] of [
			["more points than it reads", column(10_001)],
			["points past the rows it reads", line("local-table.$B$10500:.$B$10502", row(cell(1)))],
			["points past the columns it reads", line("local-table.$ZZX$2:.$ZZZ$2", row(cell(1)))]
		] as const)
			it(`names a chart of ${label}`, async () => {
				const { chart, lossy } = await converted(workbook(object))

				expect(chart).toBe("")
				expect(lossy).toHaveLength(1)
			})
	})

	it("names a chart whose series repeat more of its own categories or x values than it reads", async () => {
		const column = "<table:table-header-columns><table:table-column/></table:table-header-columns>"
		const cells = (columns: string): string =>
			`<table:table table:name="local-table">${columns}<table:table-rows><table:table-row><table:table-cell office:value-type="float" office:value="1" table:number-columns-repeated="9000"/></table:table-row><table:table-row><table:table-cell><text:p>${"x".repeat(3_000_000)}</text:p></table:table-cell></table:table-row></table:table-rows></table:table>`
		const series = (chartClass: string, inner = ""): string =>
			`<chart:series chart:values-cell-range-address="local-table.$A$1:.$B$1" chart:class="${chartClass}">${inner}</chart:series>`

		for (const object of [
			plotObject(
				"chart:bar",
				`<chart:axis chart:dimension="x" chart:name="primary-x"><chart:categories table:cell-range-address="local-table.$A$2:.$A$2"/></chart:axis>${series("chart:bar").repeat(250)}`,
				cells("")
			),
			// Without references, its first column.
			plotObject("chart:bar", '<chart:series chart:class="chart:bar"/>'.repeat(250), cells(column)),
			plotObject(
				"chart:scatter",
				series("chart:scatter", '<chart:domain table:cell-range-address="local-table.$A$1:.$MHD$1"/>') +
					series("chart:scatter").repeat(249),
				cells("")
			),
			// Cells the file itself puts in an x range.
			plotObject(
				"chart:scatter",
				`<chart:series chart:class="chart:scatter"><chart:domain>${'<table:table-cell office:value-type="float" office:value="1"/>'.repeat(20_000)}</chart:domain></chart:series>${'<chart:series chart:class="chart:scatter"/>'.repeat(120)}`
			)
		]) {
			const opened = await openedOf(workbook(object))

			expect(odsSource(opened.workbook)?.charts).toEqual([])
			expect(opened.issues).toContainEqual(expect.objectContaining({ kind: "drawing", detail: "chart Object 1 does not read" }))
		}
	})

	it("keeps the cells of a chart that carries a copy of them", async () => {
		const { session, sheet } = await open(workbook(chartObject().replace("</chart:chart>", `${OWN_TABLE}</chart:chart>`)))

		expect((await infoOf(session, sheet)).plots[0]?.series[0]).toMatchObject({
			nameRef: "Data!$B$1",
			categories: "Data!$A$2:$A$4",
			values: "Data!$B$2:$B$4"
		})
		session.close()
	})

	it("reads a sheet of the table's name", async () => {
		const { session, sheet } = await open(workbook(ownObject(), table("Local-Table", ROWS)))

		expect((await infoOf(session, sheet)).plots[0]?.series[0]?.values).toBe("'local-table'!$B$2:$B$3")
		session.close()
	})

	it("names a chart whose own table does not read instead of showing it empty", async () => {
		const wide = `<table:table table:name="local-table"><table:table-rows>${'<table:table-row><table:table-cell table:number-columns-repeated="1000" office:value="1"/></table:table-row>'.repeat(1001)}</table:table-rows></table:table>`

		for (const object of [ownObject("local-table", false, wide), ownObject("local-table", false, "")]) {
			const opened = await openedOf(workbook(object))

			expect(odsSource(opened.workbook)?.charts).toEqual([])
			expect(opened.issues).toContainEqual(expect.objectContaining({ kind: "drawing", detail: "chart Object 1 does not read" }))
		}
	})
})

describe("ODF chart edits proved once", () => {
	const set = (sheet: number, row: number, input: string) =>
		({ type: "cells.set", sheet, cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(3), inputs: [input] } }) as const

	// XmlEditor serialisations while `run` runs: one per chart object patched (and per table:shapes written).
	async function serialized(run: () => Promise<unknown>): Promise<number> {
		const serialize = vi.spyOn(XmlEditor.prototype, "serialize")

		try {
			await run()

			return serialize.mock.calls.length
		} finally {
			serialize.mockRestore()
		}
	}

	it("does not patch an edited chart again for a later cell edit, and saves what it proved", async () => {
		const { session, sheet } = await open(workbook(chartObject()))

		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "title", text: "Fruit sold" } })).ok).toBe(
			true
		)
		expect(await serialized(async () => expect((await session.command(set(sheet, 0, "x"))).ok).toBe(true))).toBe(0)
		expect(await serialized(async () => expect((await session.command(set(sheet, 1, "y"))).ok).toBe(true))).toBe(0)

		// A second edit of the chart is proved again, from its new bytes.
		expect(
			await serialized(async () =>
				expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "legend", position: "b" } })).ok).toBe(
					true
				)
			)
		).toBeGreaterThan(0)

		const object = entry(await saved(session), "Object 1/content.xml")

		expect(object).toContain("<chart:title><text:p>Fruit sold</text:p></chart:title>")
		expect(object).toContain('chart:legend-position="bottom"')
		session.close()
	})

	it("proves a chart again once a rename rewrites its references", async () => {
		const { session, sheet } = await open(workbook(chartObject()))

		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "title", text: "Fruit sold" } })).ok).toBe(
			true
		)
		expect((await session.command({ type: "sheet.rename", sheet, name: "Fruit" })).ok).toBe(true)
		expect((await session.command(set(sheet, 0, "x"))).ok).toBe(true)

		const object = entry(await saved(session), "Object 1/content.xml")

		expect(object).toContain("<chart:title><text:p>Fruit sold</text:p></chart:title>")
		expect(object).toContain('chart:values-cell-range-address="Fruit.B2:Fruit.B4"')
		session.close()
	})

	it("keeps refusing a chart it refused, and lets later edits through once the refused one is undone", async () => {
		const { session, document, sheet } = await open(workbook(chartObject({ threeD: true })), false)

		expect((await session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "title", text: "New" } })).ok).toBe(true)

		const why = odsChartsRefusal(document)

		expect(why).toContain("three-dimensional")
		expect(odsChartsRefusal(document)).toBe(why)
		expect((await session.command(set(sheet, 0, "x"))).ok).toBe(true)
		expect(odsChartsRefusal(document)).toBe(why)
		session.close()

		const checked = await open(workbook(chartObject()))

		expect((await checked.session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "title", text: "" } })).ok).toBe(false)
		expect((await checked.session.command(set(checked.sheet, 0, "x"))).ok).toBe(true)
		expect((await checked.session.command({ type: "chart.edit", sheet, part: PART, edit: { kind: "title", text: "Kept" } })).ok).toBe(
			true
		)
		expect(entry(await saved(checked.session), "Object 1/content.xml")).toContain("<chart:title><text:p>Kept</text:p></chart:title>")
		checked.session.close()
	})
})

// Page-anchored frames, the k-th showing objects[k].
function framesNaming(objects: readonly string[]): string {
	return `<table:shapes>${objects
		.map(
			(object, k) =>
				`<draw:frame draw:z-index="${String(k)}" draw:name="Chart ${String(k + 1)}" svg:width="10cm" svg:height="6cm" svg:x="1cm" svg:y="2cm">` +
				`<draw:object xlink:href="./${object}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>`
		)
		.join("")}</table:shapes>`
}

// A workbook whose frames show `frames` (object names), holding `objects` (each one's content.xml, compressed once).
function chartsWorkbook(frames: readonly string[], objects: readonly string[], data: Uint8Array): Uint8Array {
	const compressed = deflateSync(data)
	const crc = crc32(data)

	return odsBytes({
		body: table("Data", ROWS, `${framesNaming(frames)}<table:table-column table:number-columns-repeated="2"/>`),
		extra: objects.map(object => ({ name: `${object}/content.xml`, data, compressed, crc })),
		manifestEntries: objects
			.map(
				object =>
					`<manifest:file-entry manifest:full-path="${object}/" manifest:media-type="application/vnd.oasis.opendocument.chart"/>`
			)
			.join("")
	})
}

// Names of the object content.xml entries read while `run` runs.
async function objectReads(run: () => Promise<unknown>): Promise<string[]> {
	const read = vi.spyOn(ZipArchive.prototype, "read")
	const names: string[] = []

	try {
		await run()

		for (const [entry] of read.mock.calls)
			if (entry.name.endsWith("/content.xml") && entry.name !== "content.xml") names.push(entry.name)
	} finally {
		read.mockRestore()
	}

	return names
}

describe("ODF chart objects as read", () => {
	it("reads, parses and holds an object once however many frames show it", async () => {
		const bytes = chartsWorkbook(["Object 1", "Object 1", "Object 1"], ["Object 1"], new TextEncoder().encode(chartObject()))
		let charts: readonly { readonly content: Uint8Array }[] = []
		const reads = await objectReads(async () => {
			const opened = await openOds(bytesSource(bytes))

			if (!opened.ok) throw new Error(opened.message)

			charts = odsSource(opened.workbook)?.charts ?? []
		})

		expect(reads).toEqual(["Object 1/content.xml"])
		expect(charts.length).toBe(3)
		expect(charts.every(chart => chart.content === charts[0]?.content)).toBe(true)
	})

	it("stops reading objects once their content passes the workbook's budget", { timeout: 60_000 }, async () => {
		// Each object under the per-object cap, four of them within the budget, the fifth past it.
		const size = Math.floor(MAX_CHART_BYTES / 4.5)
		const head = chartObject()
		const data = new TextEncoder().encode(`${head}<!--${" ".repeat(size - head.length - 7)}-->`)
		const objects = ["Object 1", "Object 2", "Object 3", "Object 4", "Object 5"]
		const bytes = chartsWorkbook(objects, objects, data)
		let issues: readonly { readonly kind: string; readonly detail: string | undefined }[] = []
		let charts = 0
		const reads = await objectReads(async () => {
			const opened = await openOds(bytesSource(bytes))

			if (!opened.ok) throw new Error(opened.message)

			issues = opened.issues
			charts = odsSource(opened.workbook)?.charts.length ?? 0
		})

		expect(reads).toEqual(objects.slice(0, 4).map(object => `${object}/content.xml`))
		expect(charts).toBe(4)
		expect(issues).toContainEqual(expect.objectContaining({ kind: "drawing", detail: "charts past the limit" }))
	})

	it("stops when aborted", async () => {
		const opened = await OdfPackage.open(
			bytesSource(chartsWorkbook(["Object 1"], ["Object 1"], new TextEncoder().encode(chartObject())))
		)

		if (!opened.ok) throw new Error(opened.message)

		const prefixes = new Map([
			["draw", "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"],
			["svg", "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"],
			["table", "urn:oasis:names:tc:opendocument:xmlns:table:1.0"],
			["xlink", "http://www.w3.org/1999/xlink"]
		])
		const reading = readOdsCharts({
			odf: opened.package,
			prefixes,
			tables: [{ index: 0, name: "Data", shapes: new TextEncoder().encode(framesNaming(["Object 1"])), frames: [] }],
			issues: new OdsIssues(),
			signal: { aborted: true }
		})

		await expect(reading).rejects.toBeInstanceOf(OdsReadError)
		await expect(reading).rejects.toMatchObject({ code: "aborted" })
	})

	it("writes back every label and legend position it reads", () => {
		for (const [odf, drawing] of LABEL_POSITIONS) expect(ODF_LABEL_POSITIONS.get(drawing)).toBe(odf)
		for (const [odf, drawing] of LEGENDS) expect(ODF_LEGENDS.get(drawing)).toBe(odf)
		expect(ODF_LABEL_POSITIONS.size).toBe(LABEL_POSITIONS.size)
		expect(ODF_LEGENDS.size).toBe(LEGENDS.size)
	})
})

const DIR = join(CORPUS_DIR, "ods")
const CORPUS = [
	"lo__chart-import-basic.ods",
	"lo__tdf31231.ods",
	"lo__fdo67682-2.ods",
	"odftk__chart_positioning_import_xml_MSO15.ods",
	"govuk__FC2521_Percentage_of_owner-occupiers_aged_65__still_repaying_mortgage.ods"
].filter(name => existsSync(join(DIR, name)))

describe.skipIf(CORPUS.length === 0)("ODF charts of the corpus", () => {
	it("draws every chart object, and saves each workbook untouched as its bytes", { timeout: 300_000 }, async () => {
		let charts = 0
		const placeholders: string[] = []

		for (const name of CORPUS) {
			const bytes = new Uint8Array(readFileSync(join(DIR, name)))
			const { session, document } = await open(bytes)
			const source = odsSource(document.workbook)

			for (const chart of source?.charts ?? []) {
				charts++

				const drawn = await session.query("chart.render", { part: chart.part, width: 3_600_000, height: 2_160_000 })

				if (drawn.kind !== "drawing") placeholders.push(`${name} ${chart.object}`)
			}

			expect(await saved(session)).toEqual(bytes)
			session.close()
		}

		expect(charts).toBe(99)
		expect(placeholders).toEqual([])
	})
})
