import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { drawingTheme } from "../core/drawingml/color"
import { presentationChartObject } from "../core/odp/write/chartObject"
import {
	chartEditOp,
	chartWorkbookOp,
	insertChartOp,
	sampleChartCells,
	sampleScatterCells,
	type ChartCell
} from "../core/presentation/edit/commands/chart"
import { heldChart, workbookCells, type Cell } from "../core/presentation/edit/apply/chart"
import { importSlidesOp } from "../core/presentation/edit/clip"
import type { ShapeNode, ShapeRef, SlideNode, SlideRef } from "../core/presentation/model"
import { cellsWorkbookXlsx, textWorkbookXlsx } from "../core/xlsx/convert/text"
import { parseXml } from "../core/xml/index"
import { chartData } from "../dom/presentation/engine/chart"
import { clipSlides } from "../dom/presentation/engine/clip"
import { viewCapability } from "../dom/presentation/engine/view"
import { CORPUS_DIR } from "./corpusDir"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// Edit Data: the chart follows its data's table (points and series added or taken away, along columns or rows), the
// numbers stay exact and keep their formats, a scatter chart's x values stay numbers, and an embedded .xls's
// conversion to .xlsx is undone and redone across saves without parts or relationships left behind.

type Format = "pptx" | "odp"
type Drive = Awaited<ReturnType<typeof driveSession>>

const CELLS = sampleChartCells({ categories: ["A", "B", "C", "D"], series: ["North", "South", "West"] })

function blank(format: Format): Uint8Array {
	return format === "odp"
		? odpBytes({ body: '<draw:page draw:name="One" draw:master-page-name="M"></draw:page>' })
		: buildPptx({ slides: [{ shapes: sp(2, "TextBox 1", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(para("x"))) }] })
}

function chartShape(d: Drive, slide: SlideRef): ShapeNode {
	return (d.session.deck.nodes.get(slide) as SlideNode).shapes.find(each => each.frame?.kind === "chart") as ShapeNode
}

async function inserted(
	format: Format,
	cells: ChartCell[][] = CELLS,
	type: "column" | "scatter" = "column"
): Promise<{ readonly d: Drive; readonly target: ShapeRef }> {
	const d = await driveSession(blank(format), format)
	const slide = d.session.deck.slides[0] as SlideRef

	expect(await d.command(insertChartOp(d.session.deck, slide, 0, type, cells))).toMatchObject({ ok: true })
	await d.save()

	return { d, target: { slide, id: chartShape(d, slide).id } }
}

async function workbook(rows: readonly (readonly Cell[])[]): Promise<Uint8Array> {
	const built = await cellsWorkbookXlsx(rows, "Sheet1")

	if (!built.ok) throw new Error(built.refusal.reason)

	return built.bytes
}

async function saved(d: Drive): Promise<Uint8Array> {
	const out = await d.save()

	expect(out.result).toMatchObject({ kind: "written" })

	return out.bytes as Uint8Array
}

function objectOf(bytes: Uint8Array): string {
	const files = unzipSync(bytes)
	const name = Object.keys(files).find(each => /^Object \d+\/content\.xml$/u.test(each)) as string

	return strFromU8(files[name] as Uint8Array)
}

function ranges(object: string): string[] {
	return [...object.matchAll(/chart:values-cell-range-address="([^"]+)"/gu)].map(match => (match[1] as string).replaceAll("&apos;", "'"))
}

async function seriesValues(d: Drive, target: ShapeRef): Promise<(string | null)[]> {
	return (await chartData(d.context, target)).info?.plots[0]?.series.map(series => series.values) ?? []
}

async function reopened(bytes: Uint8Array, format: Format): Promise<{ readonly d: Drive; readonly target: ShapeRef }> {
	const d = await driveSession(bytes, format)
	const slide = d.session.deck.slides[0] as SlideRef

	await viewCapability.render(d.context, [slide])

	return { d, target: { slide, id: chartShape(d, slide).id } }
}

describe("ODP Edit Data fits the chart to its table", () => {
	it("a row added is a point of every series, live, saved and reopened", async () => {
		const { d, target } = await inserted("odp")
		const rows = [...CELLS, ["E", 13, 14, 15]]

		expect(await d.command(chartWorkbookOp(target, await workbook(rows)))).toMatchObject({ ok: true })
		expect(await seriesValues(d, target)).toEqual(["'local-table'!$B$2:$B$6", "'local-table'!$C$2:$C$6", "'local-table'!$D$2:$D$6"])

		const bytes = await saved(d)

		expect(ranges(objectOf(bytes))).toEqual([
			"'local-table'.B2:'local-table'.B6",
			"'local-table'.C2:'local-table'.C6",
			"'local-table'.D2:'local-table'.D6"
		])

		const again = await reopened(bytes, "odp")

		expect(await seriesValues(again.d, again.target)).toEqual(await seriesValues(d, target))
	})

	it("a series taken away is gone; one added is read", async () => {
		const { d, target } = await inserted("odp")

		expect(await d.command(chartWorkbookOp(target, await workbook(CELLS.map(row => row.slice(0, 2)))))).toMatchObject({ ok: true })
		expect(ranges(objectOf(await saved(d)))).toEqual(["'local-table'.B2:'local-table'.B5"])

		expect(
			await d.command(chartWorkbookOp(target, await workbook(CELLS.map((row, k) => [...row, k === 0 ? "East" : k]))))
		).toMatchObject({ ok: true })
		expect(ranges(objectOf(await saved(d)))).toHaveLength(4)
	})

	for (const format of ["odp", "pptx"] as const)
		it(`${format}: a chart whose series are rows grows along its rows and gains a row's series`, async () => {
			const rows: ChartCell[][] = [
				[null, "Q1", "Q2", "Q3", "Q4"],
				["North", 1, 2, 3, 4],
				["South", 5, 6, 7, 8]
			]
			const { d, target } = await inserted(format, rows)
			const sheet = format === "odp" ? "'local-table'" : "Sheet1"

			expect(await seriesValues(d, target)).toEqual([`${sheet}!$B$2:$E$2`, `${sheet}!$B$3:$E$3`])

			const grown = [
				[...(rows[0] as ChartCell[]), "Q5"],
				[...(rows[1] as ChartCell[]), 9],
				[...(rows[2] as ChartCell[]), 10],
				["West", 11, 12, 13, 14, 15]
			]

			expect(await d.command(chartWorkbookOp(target, await workbook(grown)))).toMatchObject({ ok: true })
			expect(await seriesValues(d, target)).toEqual([`${sheet}!$B$2:$F$2`, `${sheet}!$B$3:$F$3`, `${sheet}!$B$4:$F$4`])

			const again = await reopened(await saved(d), format)

			expect(await seriesValues(again.d, again.target)).toEqual(await seriesValues(d, target))
		})
})

describe("Edit Data leaves what the chart did not read out of it", () => {
	const B_TO_D = ["Sheet1!$B$2:$B$5", "Sheet1!$C$2:$C$5", "Sheet1!$D$2:$D$5"]

	// A pptx whose chart reads A1:D5 of a workbook holding `rows` (the chart part through `patch`).
	async function deckOver(
		rows: readonly (readonly Cell[])[],
		patch: (chart: string) => string = chart => chart
	): Promise<{ readonly d: Drive; readonly target: ShapeRef }> {
		const { d } = await inserted("pptx")
		const files = unzipSync(d.drive.files.get(d.drive.current) as Uint8Array)
		const embedded = Object.keys(files).find(name => name.startsWith("ppt/embeddings/")) as string

		files[embedded] = (await workbook(rows)).slice()
		files["ppt/charts/chart1.xml"] = strToU8(patch(strFromU8(files["ppt/charts/chart1.xml"] as Uint8Array)))

		return reopened(zipSync(files), "pptx")
	}

	// `rows` with the number at B2 changed.
	function changed(rows: readonly (readonly Cell[])[]): Cell[][] {
		return rows.map((row, r) => row.map((cell, c) => (r === 1 && c === 1 ? 43 : cell)))
	}

	// The first number the first series caches.
	function firstValue(d: Drive, target: ShapeRef): string | undefined {
		const frame = chartShape(d, target.slide).frame as { readonly part: string }
		const chart = new TextDecoder().decode(heldChart(d.session.deck, frame.part)?.document.bytes)

		return /<c:val>.*?<c:v>([^<]*)<\/c:v>/su.exec(chart)?.[1]
	}

	const beside: readonly (readonly [string, Cell[][]])[] = [
		["a column beside the table", CELLS.map((row, r) => [...row, r === 0 ? "Notes" : r])],
		["a totals row under the table", [...CELLS, ["Total", 14.8, 11.4, 12]]],
		["a hint text below the table", [...CELLS, [], [], ["To resize the chart data range, drag its corner."]]]
	]

	for (const [what, rows] of beside)
		it(`${what} stays out of the chart`, async () => {
			const { d, target } = await deckOver(rows)

			expect(await d.command(chartWorkbookOp(target, await workbook(changed(rows))))).toMatchObject({ ok: true })
			expect(await seriesValues(d, target)).toEqual(B_TO_D)
			expect(firstValue(d, target)).toBe("43")

			const again = await reopened(await saved(d), "pptx")

			expect(await seriesValues(again.d, again.target)).toEqual(B_TO_D)
		})

	it("a row added above a hint text is a point; the hint is not", async () => {
		const hint = ["To resize the chart data range, drag its corner."]
		const { d, target } = await deckOver([...CELLS, [], [], hint])

		expect(await d.command(chartWorkbookOp(target, await workbook([...CELLS, ["E", 1, 2, 3], [], hint])))).toMatchObject({ ok: true })
		expect(await seriesValues(d, target)).toEqual(["Sheet1!$B$2:$B$6", "Sheet1!$C$2:$C$6", "Sheet1!$D$2:$D$6"])
	})

	it("a row taken away beside notes is no point any more", async () => {
		const notes = (rows: readonly (readonly Cell[])[]): Cell[][] =>
			Array.from({ length: 8 }, (_, r) => [...(rows[r] ?? [null, null, null, null]), null, `Note ${String(r)}`])
		const { d, target } = await deckOver(notes(CELLS))

		expect(await d.command(chartWorkbookOp(target, await workbook(notes(CELLS.slice(0, 4)))))).toMatchObject({ ok: true })
		expect(await seriesValues(d, target)).toEqual(["Sheet1!$B$2:$B$4", "Sheet1!$C$2:$C$4", "Sheet1!$D$2:$D$4"])
	})

	// `rows` with `count` rows taken away at `index` and `added` in their place.
	const spliced = (rows: readonly (readonly Cell[])[], index: number, count: number, ...added: Cell[][]): Cell[][] => [
		...rows.slice(0, index).map(row => [...row]),
		...added,
		...rows.slice(index + count).map(row => [...row])
	]
	const upTo = (row: number): string[] => ["B", "C", "D"].map(col => `Sheet1!$${col}$2:$${col}$${String(row)}`)
	const TOTAL: Cell[] = ["Total", 14.8, 11.4, 12]
	const totalled = [...CELLS, TOTAL]
	const hinted = [...CELLS, [], ["To resize the chart data range, drag its corner."]]
	// A total without a label: its sum tells it, and changes with the rows above it.
	const sum = (...values: number[]): Cell[] => [null, ...values]
	const summed = [...CELLS, sum(14.8, 11.4, 12)]
	const E: Cell[] = ["E", 1, 2, 3]
	const F: Cell[] = ["F", 4, 5, 6]
	const G: Cell[] = ["G", 7, 8, 9]
	const moved: readonly (readonly [string, Cell[][], Cell[][], number])[] = [
		["a row inserted inside a table over a total", totalled, spliced(totalled, 4, 0, E), 6],
		["two rows inserted, the total summed again", totalled, [...spliced(CELLS, 2, 0, E, F), ["Total", 19.8, 18.4, 21]], 7],
		["the total moved down, a row typed above it", totalled, spliced(totalled, 5, 0, E), 6],
		["a row added above the total, an average under it", totalled, [...spliced(totalled, 5, 0, E), ["Average", 3, 3, 3]], 6],
		["a blank row inserted above the total", totalled, spliced(totalled, 5, 0, []), 5],
		["a blank row inserted inside the table", totalled, spliced(totalled, 4, 0, []), 6],
		["a row taken away above the total", totalled, spliced(totalled, 3, 1), 4],
		["the last row taken away above the total", totalled, spliced(totalled, 4, 1), 4],
		["two rows inserted above a hint", hinted, spliced(hinted, 3, 0, E, F), 7],
		["two rows taken away above a hint", hinted, spliced(hinted, 2, 2), 3],
		["the blank row above a hint taken away", hinted, spliced(hinted, 5, 1), 5],
		["the last category renamed", totalled, spliced(totalled, 4, 1, ["Z", 4.5, 2.8, 5]), 5],
		["the rows below the ones the chart reads sorted", [...CELLS, E, F, G], [...CELLS, G, F, E], 5],
		["a row inserted above a total without a label", summed, [...spliced(CELLS, 2, 0, E), sum(15.8, 13.4, 15)], 6],
		["a row inserted above the last one and such a total", summed, [...spliced(CELLS, 4, 0, E), sum(15.8, 13.4, 15)], 6],
		["a row added between the last one and such a total", summed, [...CELLS, E, sum(15.8, 13.4, 15)], 6],
		["a row taken away above such a total", summed, [...spliced(CELLS, 3, 1), sum(12.3, 7, 9)], 4],
		["the last row taken away above such a total", summed, [...spliced(CELLS, 4, 1), sum(10.3, 8.6, 7)], 4],
		["a row taken away above two such lines", [...summed, sum(3.7, 2.85, 3)], [...spliced(CELLS, 3, 1), sum(9, 8, 7), sum(3, 2, 1)], 4],
		["such a total summed again, a note under it", summed, [...CELLS, sum(43, 11.4, 12), ["Note"]], 5],
		["a row inserted, the total named anew", totalled, [...spliced(CELLS, 3, 0, E), ["Sum", 15.8, 13.4, 15]], 6],
		["a row taken away, the total named anew", totalled, [...spliced(CELLS, 2, 1), ["Sum", 12.3, 7, 9]], 4]
	]

	for (const [what, rows, now, last] of moved)
		it(`${what}: the chart ends where its table does`, async () => {
			const { d, target } = await deckOver(rows)

			expect(await d.command(chartWorkbookOp(target, await workbook(now)))).toMatchObject({ ok: true })
			expect(await seriesValues(d, target)).toEqual(upTo(last))
		})

	it("a chart without categories keeps its last point as a row is inserted above a total", async () => {
		const values = (rows: readonly (readonly Cell[])[]): Cell[][] => rows.map(row => [null, ...row.slice(1)])
		const { d, target } = await deckOver(values(summed), chart => chart.replace(/<c:cat>.*?<\/c:cat>/gsu, ""))

		expect(
			await d.command(chartWorkbookOp(target, await workbook(values([...spliced(CELLS, 2, 0, E), sum(15.8, 13.4, 15)]))))
		).toMatchObject({
			ok: true
		})
		expect(await seriesValues(d, target)).toEqual(upTo(6))
	})

	it("odp: the chart ends where its table does as rows come and go above a total", async () => {
		const { d, target } = await inserted("odp")
		const steps: readonly (readonly [Cell[][], number])[] = [
			[[...CELLS, [], TOTAL], 5],
			[totalled, 5],
			[spliced(totalled, 4, 0, E), 6],
			[spliced(totalled, 3, 1), 4]
		]

		for (const [rows, last] of steps) {
			expect(await d.command(chartWorkbookOp(target, await workbook(rows)))).toMatchObject({ ok: true })
			expect(await seriesValues(d, target)).toEqual(upTo(last).map(range => range.replace("Sheet1", "'local-table'")))
		}
	})

	it("a column inserted, then taken away, beside a series removed from the chart", async () => {
		const { d, target } = await inserted("pptx")
		const wider = CELLS.map((row, r) => [...row.slice(0, 2), r === 0 ? "New" : r, ...row.slice(2)])

		expect(await d.command(chartEditOp(target, { kind: "series.remove", series: 2, id: 2 }))).toMatchObject({ ok: true })
		expect(await d.command(chartWorkbookOp(target, await workbook(wider)))).toMatchObject({ ok: true })
		expect(await seriesValues(d, target)).toEqual(B_TO_D)
		expect(await d.command(chartWorkbookOp(target, await workbook(CELLS)))).toMatchObject({ ok: true })
		expect(await seriesValues(d, target)).toEqual(B_TO_D.slice(0, 2))
	})

	it("formatted cells without a value are no data", async () => {
		const { d, target } = await deckOver(CELLS)
		const files = unzipSync(await workbook(changed(CELLS)))
		const sheet = Object.keys(files).find(name => name.startsWith("xl/worksheets/")) as string

		files[sheet] = strToU8(
			strFromU8(files[sheet] as Uint8Array).replace(
				"</sheetData>",
				'<row r="6"><c r="A6" s="0"/></row><row r="9"><c r="F9" s="0"/></row></sheetData>'
			)
		)

		expect(await d.command(chartWorkbookOp(target, zipSync(files)))).toMatchObject({ ok: true })
		expect(await seriesValues(d, target)).toEqual(B_TO_D)
		expect(firstValue(d, target)).toBe("43")
	})

	it("a series removed from the chart stays removed, before and after a save", async () => {
		const { d, target } = await inserted("pptx")

		expect(await d.command(chartEditOp(target, { kind: "series.remove", series: 2, id: 2 }))).toMatchObject({ ok: true })
		expect(await d.command(chartWorkbookOp(target, await workbook(changed(CELLS))))).toMatchObject({ ok: true })
		expect(await seriesValues(d, target)).toEqual(B_TO_D.slice(0, 2))

		const again = await reopened(await saved(d), "pptx")

		expect(await again.d.command(chartWorkbookOp(again.target, await workbook(CELLS)))).toMatchObject({ ok: true })
		expect(await seriesValues(again.d, again.target)).toEqual(B_TO_D.slice(0, 2))
	})

	it("a pie keeps the series its workbook never held", async () => {
		const pie = (chart: string): string =>
			chart
				.replace(/<c:barChart>.*?(<c:ser>.*<\/c:ser>).*?<\/c:barChart>/su, "<c:pieChart>$1</c:pieChart>")
				.replace(/<c:invertIfNegative [^>]*>/gu, "")
				.replace(/<c:(cat|val)Ax>.*?<\/c:\1Ax>/gsu, "")
		const rows = CELLS.map(row => row.slice(0, 2))
		const { d, target } = await deckOver(rows, pie)

		expect((await chartData(d.context, target)).info?.plots[0]?.type).toBe("pie")
		expect(await d.command(chartWorkbookOp(target, await workbook(changed(rows))))).toMatchObject({ ok: true })
		expect(await seriesValues(d, target)).toEqual(B_TO_D)
	})

	it("an unchanged workbook leaves the chart part as it is, a range ending in blank rows included", async () => {
		const { d, target } = await deckOver(CELLS, chart =>
			chart.replaceAll("$5<", "$9<").replaceAll('<c:ptCount val="4"/>', '<c:ptCount val="8"/>')
		)
		const before = unzipSync(d.drive.files.get(d.drive.current) as Uint8Array)["ppt/charts/chart1.xml"]
		const data = await chartData(d.context, target, { workbook: true })

		expect(await d.command(chartWorkbookOp(target, data.workbook?.bytes as Uint8Array))).toMatchObject({ ok: true })
		expect(unzipSync(await saved(d))["ppt/charts/chart1.xml"]).toEqual(before)
	})

	it("odp: a column beside the chart's own table stays out of it, a row added is read", async () => {
		const { d } = await inserted("odp")
		const bytes = unzipSync(d.drive.files.get(d.drive.current) as Uint8Array)
		const name = Object.keys(bytes).find(each => /^Object \d+\/content\.xml$/u.test(each)) as string
		const notes = CELLS.map((row, r) => [...row, r === 0 ? "Notes" : r])

		// The object's table with a fifth column no series reads.
		let row = 0

		bytes[name] = strToU8(
			strFromU8(bytes[name] as Uint8Array).replace(
				/<\/table:table-row>/gu,
				() =>
					`${row++ === 0 ? '<table:table-cell office:value-type="string"><text:p>Notes</text:p></table:table-cell>' : `<table:table-cell office:value-type="float" office:value="${String(row - 1)}"><text:p>${String(row - 1)}</text:p></table:table-cell>`}</table:table-row>`
			)
		)

		const again = await reopened(zipSync(bytes), "odp")

		expect(await again.d.command(chartWorkbookOp(again.target, await workbook(changed(notes))))).toMatchObject({ ok: true })
		expect(await seriesValues(again.d, again.target)).toEqual([
			"'local-table'!$B$2:$B$5",
			"'local-table'!$C$2:$C$5",
			"'local-table'!$D$2:$D$5"
		])
		expect(await again.d.command(chartWorkbookOp(again.target, await workbook([...changed(notes), ["E", 1, 2, 3, 4]])))).toMatchObject({
			ok: true
		})
		expect(ranges(objectOf(await saved(again.d)))).toEqual([
			"'local-table'.B2:'local-table'.B6",
			"'local-table'.C2:'local-table'.C6",
			"'local-table'.D2:'local-table'.D6"
		])
	})
})

describe("Edit Data keeps numbers exact and in their formats", () => {
	const exact: ChartCell[][] = [
		[null, "S"],
		["a", 1234567.891234],
		["b", 0.1 + 0.2],
		["c", 123456789012345]
	]

	for (const format of ["odp", "pptx"] as const)
		it(`${format}: the workbook Edit Data opens holds every number exactly`, async () => {
			const { d, target } = await inserted(format, exact)
			const data = await chartData(d.context, target, { workbook: true })
			const cells = await workbookCells(data.workbook?.bytes as Uint8Array)

			if ("kind" in cells) throw new Error(cells.reason)

			const sheet = cells.sheet(cells.sheets[0] as string)

			expect([1, 2, 3].map(row => sheet?.cell(row, 1).number)).toEqual([1234567.891234, 0.1 + 0.2, 123456789012345])
		})

	it("odp: Edit Data applied unchanged writes every value back exactly", async () => {
		const { d, target } = await inserted("odp", exact)
		const data = await chartData(d.context, target, { workbook: true })

		expect(await d.command(chartWorkbookOp(target, data.workbook?.bytes as Uint8Array))).toMatchObject({ ok: true })

		const object = objectOf(await saved(d))

		for (const value of ["1234567.891234", String(0.1 + 0.2), "123456789012345"]) expect(object).toContain(`office:value="${value}"`)
	})

	it("odp: dates and percentages keep their formats through Edit Data, save and the next Edit Data", async () => {
		const { d, target } = await inserted("odp")
		const rows: Cell[][] = [
			[null, "S"],
			[
				{ number: 45292, format: "m/d/yyyy" },
				{ number: 0.25, format: "0%" }
			],
			[
				{ number: 45293, format: "m/d/yyyy" },
				{ number: 0.5, format: "0%" }
			]
		]

		expect(await d.command(chartWorkbookOp(target, await workbook(rows)))).toMatchObject({ ok: true })

		const bytes = await saved(d)
		const object = objectOf(bytes)

		expect(object).toMatch(/<number:date-style /u)
		expect(object).toMatch(/<number:percentage-style /u)
		expect(object).toMatch(/office:value-type="float" office:value="0.25"><text:p>25%<\/text:p>/u)
		expect(object).toContain("<text:p>1/1/2024</text:p>")
		// Both axes, linked to their cells' format, state it: the dates on x, the percentages on y.
		expect(
			[...object.matchAll(/<chart:axis chart:dimension="([xy])"[^>]*chart:style-name="(ltA\d+)"/gu)].map(match => match[1])
		).toEqual(["x", "y"])
		expect([
			...object.matchAll(/style:data-style-name="ltN\d+"[^>]*><style:chart-properties chart:link-data-style-to-source="false"/gu)
		]).toHaveLength(2)

		const again = await reopened(bytes, "odp")
		const data = await chartData(again.d.context, again.target, { workbook: true })
		const cells = await workbookCells(data.workbook?.bytes as Uint8Array)

		if ("kind" in cells) throw new Error(cells.reason)

		const sheet = cells.sheet(cells.sheets[0] as string)

		expect([sheet?.cell(1, 0).text, sheet?.cell(1, 1).text, sheet?.cell(2, 1).number]).toEqual(["1/1/2024", "25%", 0.5])
	})

	it("odp: a scatter chart's x values stay numbers after Edit Data", async () => {
		const { d, target } = await inserted("odp", sampleScatterCells({ x: "X", y: "Y" }), "scatter")
		const rows: Cell[][] = [
			["X", "Y"],
			[10, 1],
			[20, 4],
			[40, 2]
		]

		expect(await d.command(chartWorkbookOp(target, await workbook(rows)))).toMatchObject({ ok: true })

		const now = chartShape(d, target.slide).frame as { readonly part: string }
		const document = heldChart(d.session.deck, now.part)?.document
		const markup = document === undefined ? "" : new TextDecoder().decode(document.bytes)
		const xVal = markup.slice(markup.indexOf("<c:xVal>"), markup.indexOf("</c:xVal>"))

		expect(xVal).toMatch(/<c:num(Ref|Lit)>/u)
		expect([...xVal.matchAll(/<c:v>([^<]*)<\/c:v>/gu)].map(match => match[1])).toEqual(["10", "20", "40"])
	})
})

describe("a chart part converted to an ODP object keeps its number formats", () => {
	const chart = (categories: string, values: string): Uint8Array =>
		strToU8(
			'<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
				'<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>S</c:v></c:pt></c:strCache></c:strRef></c:tx>' +
				`<c:cat><c:numRef><c:f>Sheet1!$A$2:$A$3</c:f><c:numCache><c:formatCode>${categories}</c:formatCode><c:ptCount val="2"/><c:pt idx="0"><c:v>45292</c:v></c:pt><c:pt idx="1"><c:v>45293</c:v></c:pt></c:numCache></c:numRef></c:cat>` +
				`<c:val><c:numRef><c:f>Sheet1!$B$2:$B$3</c:f><c:numCache><c:formatCode>${values}</c:formatCode><c:ptCount val="2"/><c:pt idx="0"><c:v>0.25</c:v></c:pt><c:pt idx="1"><c:v>0.5</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>` +
				'<c:axId val="1"/><c:axId val="2"/></c:barChart><c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="General" sourceLinked="1"/><c:crossAx val="2"/></c:catAx>' +
				'<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:numFmt formatCode="General" sourceLinked="1"/><c:crossAx val="1"/></c:valAx></c:plotArea></c:chart></c:chartSpace>'
		)
	const NO_THEME = drawingTheme(undefined, () => undefined)

	it("date categories and percent values: the table's cells and the source-linked axes", () => {
		const object = presentationChartObject(parseXml(chart("m/d/yyyy", "0%")), NO_THEME, "10cm", "8cm")
		const content = strFromU8(object?.content as Uint8Array)

		expect(object?.lost).toBe(false)
		expect(content).toContain("<text:p>1/1/2024</text:p>")
		expect(content).toMatch(/office:value-type="float" office:value="0.25"><text:p>25%<\/text:p>/u)
		// Each axis states the format of the cells it shows (no source to link to).
		expect([
			...content.matchAll(
				/style:data-style-name="([^"]+)"[^>]*><style:chart-properties[^>]*chart:link-data-style-to-source="false"/gu
			)
		]).toHaveLength(2)
	})

	it("a format no data style can say is reported lost", () => {
		expect(presentationChartObject(parseXml(chart("mmmmm", "0%")), NO_THEME, "10cm", "8cm")?.lost).toBe(true)
	})
})

describe("Edit Data of a scatter chart whose series have x values of their own", () => {
	const source = (local: string, ref: string, points: readonly (string | number)[], kind: "num" | "str" = "num"): string =>
		`<c:${local}><c:${kind}Ref><c:f>${ref}</c:f><c:${kind}Cache><c:ptCount val="${String(points.length)}"/>${points
			.map((value, k) => `<c:pt idx="${String(k)}"><c:v>${String(value)}</c:v></c:pt>`)
			.join("")}</c:${kind}Cache></c:${kind}Ref></c:${local}>`
	const line = (index: number, x: string, y: string, xs: readonly number[], ys: readonly number[]): string =>
		`<c:ser><c:idx val="${String(index)}"/><c:order val="${String(index)}"/>${source("tx", `Sheet1!$${y}$1`, [`S${String(index + 1)}`], "str")}` +
		`${source("xVal", `Sheet1!$${x}$2:$${x}$4`, xs)}${source("yVal", `Sheet1!$${y}$2:$${y}$4`, ys)}</c:ser>`
	const chart = (series: string): string =>
		`<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:scatterChart><c:scatterStyle val="lineMarker"/>${series}<c:axId val="1"/><c:axId val="2"/></c:scatterChart><c:valAx><c:axId val="1"/><c:crossAx val="2"/></c:valAx><c:valAx><c:axId val="2"/><c:crossAx val="1"/></c:valAx></c:plotArea></c:chart></c:chartSpace>`

	// The inserted chart's file with `name` (its chart object or part) put in its place, opened again.
	async function replaced(format: Format, name: RegExp, content: Uint8Array): Promise<Awaited<ReturnType<typeof reopened>>> {
		const { d } = await inserted(format, sampleScatterCells({ x: "X", y: "Y" }), "scatter")
		const files = unzipSync(d.drive.files.get(d.drive.current) as Uint8Array)

		files[Object.keys(files).find(each => name.test(each)) as string] = new Uint8Array(content)

		return reopened(zipSync(files), format)
	}

	async function pointsOf(d: Drive, target: ShapeRef): Promise<(readonly [string | null, string | null])[]> {
		return (await chartData(d.context, target)).info?.plots[0]?.series.map(series => [series.categories, series.values] as const) ?? []
	}

	it("odp: a converted chart keeps each series' x column", async () => {
		const object = presentationChartObject(
			parseXml(strToU8(chart(`${line(0, "A", "B", [1, 2, 3], [4, 5, 6])}${line(1, "C", "D", [10, 20, 30], [7, 8, 9])}`))),
			drawingTheme(undefined, () => undefined),
			"10cm",
			"8cm"
		)
		const { d, target } = await replaced("odp", /^Object \d+\/content\.xml$/u, object?.content as Uint8Array)
		const before = await pointsOf(d, target)

		expect(before).toEqual([
			["'local-table'!$A$2:$A$4", "'local-table'!$B$2:$B$4"],
			["'local-table'!$C$2:$C$4", "'local-table'!$D$2:$D$4"]
		])

		const rows: Cell[][] = [
			[null, "S1", null, "S2"],
			[1, 4, 11, 7],
			[2, 5, 22, 8],
			[3, 6, 33, 9]
		]

		expect(await d.command(chartWorkbookOp(target, await workbook(rows)))).toMatchObject({ ok: true })
		expect(await pointsOf(d, target)).toEqual(before)
		expect(ranges(objectOf(await saved(d)))).toHaveLength(2)

		const document = heldChart(d.session.deck, (chartShape(d, target.slide).frame as { readonly part: string }).part)?.document
		const xVals = [...strFromU8(document?.bytes as Uint8Array).matchAll(/<c:xVal>(.*?)<\/c:xVal>/gu)].map(match =>
			[...(match[1] as string).matchAll(/<c:v>([^<]*)<\/c:v>/gu)].map(value => value[1])
		)

		expect(xVals).toEqual([
			["1", "2", "3"],
			["11", "22", "33"]
		])
	})

	it("pptx: an x column after the values is not taken for a series", async () => {
		const { d, target } = await replaced(
			"pptx",
			/^ppt\/charts\/chart\d+\.xml$/u,
			strToU8(chart(`${line(0, "A", "B", [1, 2, 3], [4, 5, 6])}${line(1, "D", "C", [10, 20, 30], [7, 8, 9])}`))
		)
		const rows: Cell[][] = [
			[null, "S1", "S2", "X2"],
			[1, 4, 7, 10],
			[2, 5, 8, 20],
			[3, 6, 9, 30]
		]

		expect(await d.command(chartWorkbookOp(target, await workbook(rows)))).toMatchObject({ ok: true })
		expect(await pointsOf(d, target)).toEqual([
			["Sheet1!$A$2:$A$4", "Sheet1!$B$2:$B$4"],
			["Sheet1!$D$2:$D$4", "Sheet1!$C$2:$C$4"]
		])
	})
})

describe("an embedded .xls through Edit Data, undo and redo across saves", () => {
	const XLS = join(CORPUS_DIR, "xls", "csvkit__test.xls")

	// A pptx whose chart's data is an embedded .xls (an OLE object, as a pptx converted from a .ppt holds it).
	async function xlsDeck(): Promise<Uint8Array> {
		const { d } = await inserted("pptx")
		const files = unzipSync(d.drive.files.get(d.drive.current) as Uint8Array)
		const embedded = Object.keys(files).find(name => name.startsWith("ppt/embeddings/")) as string

		delete files[embedded]
		files["ppt/embeddings/Microsoft_Excel_97-2003_Worksheet1.xls"] = readFileSync(XLS)
		files["ppt/charts/_rels/chart1.xml.rels"] = strToU8(
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
				'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="../embeddings/Microsoft_Excel_97-2003_Worksheet1.xls"/></Relationships>'
		)
		files["[Content_Types].xml"] = strToU8(
			strFromU8(files["[Content_Types].xml"] as Uint8Array).replace(
				"<Default ",
				'<Default Extension="xls" ContentType="application/vnd.ms-excel"/><Default '
			)
		)

		return zipSync(files)
	}

	// The chart and embedded parts of a saved file, and the charts its slide relates.
	function parts(bytes: Uint8Array): readonly [string, string] {
		const files = unzipSync(bytes)

		return [
			Object.keys(files)
				.filter(name => /^ppt\/(charts\/chart\d+\.xml|embeddings\/)/u.test(name))
				.sort()
				.join(","),
			(strFromU8(files["ppt/slides/_rels/slide1.xml.rels"] as Uint8Array).match(/charts\/chart\d+\.xml/gu) ?? []).join(",")
		]
	}

	it.skipIf(!existsSync(XLS))("each save holds the one chart its frame names, with its workbook, nothing else", async () => {
		const source = await xlsDeck()
		const d = await driveSession(source, "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await viewCapability.render(d.context, [slide])

		const target = { slide, id: chartShape(d, slide).id }
		// The undo writes the source's chart and workbook back, bytes and names (the parts its step names).
		const same = (bytes: Uint8Array): void => {
			const before = unzipSync(source)
			const after = unzipSync(bytes)

			for (const name of xls.split(",")) expect(after[name], name).toEqual(before[name])
		}
		const data = await textWorkbookXlsx(
			[
				["", "S"],
				["x", "5"],
				["y", "6"]
			],
			"Sheet1"
		)

		if (!data.ok) throw new Error(data.refusal.reason)

		const xls = "ppt/charts/chart1.xml,ppt/embeddings/Microsoft_Excel_97-2003_Worksheet1.xls"
		const xlsx = "ppt/charts/chart2.xml,ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx"

		expect(await d.command(chartWorkbookOp(target, data.bytes))).toMatchObject({ ok: true })
		expect(parts(await saved(d))).toEqual([xlsx, "charts/chart2.xml"])
		expect((await d.undo()).ok).toBe(true)

		const back = await saved(d)

		expect(parts(back)).toEqual([xls, "charts/chart1.xml"])
		same(back)
		expect((await d.redo()).ok).toBe(true)
		expect(parts(await saved(d))).toEqual([xlsx, "charts/chart2.xml"])
		expect((await d.undo()).ok).toBe(true)

		const again = await saved(d)

		expect(parts(again)).toEqual([xls, "charts/chart1.xml"])
		same(again)
	})
})

describe("Edit Data of a chart on a slide pasted from another deck", () => {
	const ROWS = [...CELLS, ["E", 13, 14, 15]]

	// What the file at `bytes` holds of the chart on its slide `at`: its first series' cells, and those of its workbook.
	async function fileData(bytes: Uint8Array, at: number): Promise<{ readonly values: unknown; readonly last: unknown }> {
		const d = await driveSession(bytes, "pptx")
		const slide = d.session.deck.slides[at] as SlideRef

		await viewCapability.render(d.context, [slide])

		const data = await chartData(d.context, { slide, id: chartShape(d, slide).id }, { workbook: true })
		const cells = await workbookCells(data.workbook?.bytes as Uint8Array)

		if ("kind" in cells) throw new Error(cells.reason)

		return { values: data.info?.plots[0]?.series[0]?.values, last: cells.sheet(cells.sheets[0] as string)?.cell(5, 1).number }
	}

	it.each([1, 2])("opens it before the first save and after, and saves it: pasted %i times", async times => {
		const from = await inserted("pptx")
		const made = await clipSlides(from.d.context, [from.target.slide])

		if (!made.ok) throw new Error(made.refusal)

		const d = await driveSession(blank("pptx"), "pptx")

		for (let k = 0; k < times; k++) {
			const op = importSlidesOp(made.slides, d.session.deck.slides, 0)

			if (typeof op === "string") throw new Error(op)

			expect(await d.command(op)).toMatchObject({ ok: true })
		}

		const targets = d.session.deck.slides.slice(1).map(slide => ({ slide, id: chartShape(d, slide).id }))
		const first = targets[0] as ShapeRef
		const last = targets.at(-1) as ShapeRef
		const offered = () => Promise.all(targets.map(async target => (await chartData(d.context, target)).data))

		expect(await offered()).toEqual(targets.map(() => true))
		expect(await d.command(chartEditOp(first, { kind: "title", text: "Title" }))).toMatchObject({ ok: true })
		expect(await offered()).toEqual(targets.map(() => true))
		await saved(d)
		expect(await offered()).toEqual(targets.map(() => true))

		// Changed after the save, undone past one, and changed again while the one before stays saved.
		expect(await d.command(chartWorkbookOp(last, await workbook(ROWS)))).toMatchObject({ ok: true })

		const edited = { values: "Sheet1!$B$2:$B$6", last: 13 }
		const plain = { values: "Sheet1!$B$2:$B$5", last: Number.NaN }

		expect(await fileData(await saved(d), times)).toEqual(edited)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await fileData(await saved(d), times)).toEqual(plain)
		expect(await d.redo()).toMatchObject({ ok: true })
		expect(await fileData(await saved(d), times)).toEqual(edited)
		if (times > 1) expect(await fileData(d.drive.files.get(d.drive.current) as Uint8Array, 1)).toEqual(plain)
	})

	it("changed before the first save, it is written with the slide", async () => {
		const from = await inserted("pptx")
		const made = await clipSlides(from.d.context, [from.target.slide])

		if (!made.ok) throw new Error(made.refusal)

		const d = await driveSession(blank("pptx"), "pptx")
		const op = importSlidesOp(made.slides, d.session.deck.slides, 0)

		if (typeof op === "string") throw new Error(op)

		expect(await d.command(op)).toMatchObject({ ok: true })

		const slide = d.session.deck.slides[1] as SlideRef

		expect(await d.command(chartWorkbookOp({ slide, id: chartShape(d, slide).id }, await workbook(ROWS)))).toMatchObject({ ok: true })

		const bytes = await saved(d)

		expect(await fileData(bytes, 1)).toEqual({ values: "Sheet1!$B$2:$B$6", last: 13 })
		expect(Object.keys(unzipSync(bytes)).filter(name => name.startsWith("ppt/embeddings/"))).toHaveLength(1)
	})
})
