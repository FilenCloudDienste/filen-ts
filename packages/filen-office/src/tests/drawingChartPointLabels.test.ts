import { describe, expect, it } from "vitest"
import { estimateHeight, estimateWidth } from "../core/drawingml/chart/builder"
import { convertChart } from "../core/drawingml/chart/index"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemFloat, ItemInt, ItemKind, type DrawingText, type TextParagraph } from "../core/drawingml/displayList"
import type { PaintContext } from "../core/drawingml/fill"
import { lastCachedValue, refreshChartCaches, type ChartCell, type ChartCells } from "../core/xlsx/charts/cache"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { CHART_PART, chartFixture, openCharts, partText } from "./sheetChartFixtures"
import { changeOf } from "./sheetNotesFixtures"
import { cells } from "./sheetSessionFixtures"

// Data labels with a text of their own (c:dLbl with c:tx) and the room a pie leaves for the labels outside it.

const EMU = 9525
const WIDTH = 480
const HEIGHT = 320
const NS =
	'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:c15="http://schemas.microsoft.com/office/drawing/2012/chart"'

interface Box {
	readonly text: string
	readonly x: number
	readonly y: number
	readonly w: number
	readonly h: number
	readonly paragraphs: readonly TextParagraph[]
}

function chartPart(plots: string, layout: string = "<c:layout/>", rest: string = ""): Uint8Array {
	return encodeUtf8(`<c:chartSpace ${NS}><c:chart>${rest}<c:plotArea>${layout}${plots}</c:plotArea></c:chart></c:chartSpace>`)
}

function convertPart(part: Uint8Array): DrawingList {
	const context: PaintContext = {
		list: new DrawingList(),
		theme: drawingTheme(undefined, () => "4472C4"),
		images: () => undefined,
		effects: false
	}

	return convertChart(context, parseXml(part), WIDTH * EMU, HEIGHT * EMU).list
}

function convert(plots: string, layout?: string, rest?: string): DrawingList {
	return convertPart(chartPart(plots, layout, rest))
}

function boxes(list: DrawingList, source?: string): Box[] {
	const out: Box[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.TEXT) continue

		const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

		if (text.kind !== "body") continue

		const shown = text.paragraphs.map(p => p.runs.map(r => (r.lineBreak ? "\n" : r.text)).join("")).join("\n")

		if (source !== undefined && shown !== source) continue

		out.push({
			text: shown,
			x: list.itemFloat(item, ItemFloat.X),
			y: list.itemFloat(item, ItemFloat.Y),
			w: list.itemFloat(item, ItemFloat.WIDTH),
			h: list.itemFloat(item, ItemFloat.HEIGHT),
			paragraphs: text.paragraphs
		})
	}

	return out
}

// Every path coordinate, item by item.
function geometry(list: DrawingList): number[][] {
	const out: number[][] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.PATH) continue

		const first = list.itemInt(item, ItemInt.FIRST_COORD)
		const next = item + 1 < list.itemCount ? list.itemInt(item + 1, ItemInt.FIRST_COORD) : list.coordCount

		out.push([...list.coords.subarray(first, next)])
	}

	return out
}

function numbers(values: readonly number[], format: string = "General"): string {
	return `<c:numLit><c:formatCode>${format}</c:formatCode><c:ptCount val="${values.length}"/>${values.map((v, k) => `<c:pt idx="${k}"><c:v>${v}</c:v></c:pt>`).join("")}</c:numLit>`
}

function strings(values: readonly string[]): string {
	return `<c:strLit><c:ptCount val="${values.length}"/>${values.map((v, k) => `<c:pt idx="${k}"><c:v>${v}</c:v></c:pt>`).join("")}</c:strLit>`
}

const FLAGS = ["showLegendKey", "showVal", "showCatName", "showSerName", "showPercent", "showBubbleSize"]

function flags(...on: readonly string[]): string {
	return FLAGS.map(flag => `<c:${flag} val="${on.includes(flag) ? 1 : 0}"/>`).join("")
}

function rich(...paragraphs: readonly string[]): string {
	return `<c:tx><c:rich><a:bodyPr/><a:lstStyle/>${paragraphs.map(p => `<a:p>${p}</a:p>`).join("")}</c:rich></c:tx>`
}

function run(text: string, props: string = ""): string {
	return `<a:r><a:rPr lang="en-US"${props}/><a:t>${text}</a:t></a:r>`
}

function field(type: string, cached: string = `[${type}]`): string {
	return `<a:fld id="{B9C0A77E-C861-480B-B61B-EA4EDEAE4B4E}" type="${type}"><a:rPr lang="en-US"/><a:pPr/><a:t>${cached}</a:t></a:fld>`
}

const RANGED = '<c:extLst><c:ext uri="{CE6537A1-D6FC-4f65-9D91-7224C49458BB}"><c15:showDataLabelsRange val="1"/></c:ext></c:extLst>'

function dLbl(index: number, content: string, shown: string = flags("showVal")): string {
	return `<c:dLbl><c:idx val="${index}"/>${content}${shown}</c:dLbl>`
}

const AXES =
	'<c:catAx><c:axId val="1"/><c:scaling/><c:delete val="1"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling/><c:delete val="1"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx>'

function bars(points: string, base: string = flags("showVal"), extension: string = "", formats: string = ""): string {
	return `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>Rate</c:v></c:tx><c:dLbls>${points}${formats}${base}</c:dLbls><c:cat>${strings(["A", "B", "C"])}</c:cat><c:val>${numbers([42.9, 27.1, 14.6])}</c:val>${extension}</c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}`
}

const texts = (plots: string): string[] => boxes(convert(plots)).map(box => box.text)

describe("data labels with their own text", () => {
	it("shows typed text in place of the value, for its own point only", () => {
		expect(texts(bars(dLbl(0, rich(run("2,962")))))).toEqual(["2,962", "27.1", "14.6"])
	})

	it("shows the cached text of a reference", () => {
		const tx =
			'<c:tx><c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Record month</c:v></c:pt></c:strCache></c:strRef></c:tx>'

		expect(texts(bars(dLbl(1, tx)))).toEqual(["42.9", "Record month", "14.6"])
		expect(texts(bars(dLbl(1, "<c:tx><c:strRef><c:f>S!A1</c:f></c:strRef></c:tx>")))).toEqual(["42.9", "27.1", "14.6"])
	})

	it("fills the fields of a text from the point", () => {
		const label = rich(field("SERIESNAME") + run(" ") + field("CATEGORYNAME") + run(": ") + field("VALUE", "9"))

		expect(texts(bars(dLbl(0, label), flags("showVal"), "", '<c:numFmt formatCode="0.00" sourceLinked="0"/>'))).toEqual([
			"Rate A: 42.90",
			"27.10",
			"14.60"
		])
	})

	it("fills the fields of an xy point", () => {
		const label = rich(field("XVALUE") + run("/") + field("YVALUE") + run("/") + field("BUBBLESIZE"))
		const chart = `<c:bubbleChart><c:ser><c:idx val="0"/><c:order val="0"/><c:dLbls>${dLbl(1, label)}${flags()}</c:dLbls><c:xVal>${numbers([1, 2.5])}</c:xVal><c:yVal>${numbers([10, 20])}</c:yVal><c:bubbleSize>${numbers([3, 7])}</c:bubbleSize></c:ser><c:axId val="1"/><c:axId val="2"/></c:bubbleChart><c:valAx><c:axId val="1"/><c:scaling/><c:delete val="1"/><c:axPos val="b"/><c:crossAx val="2"/></c:valAx><c:valAx><c:axId val="2"/><c:scaling/><c:delete val="1"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx>`

		expect(texts(chart)).toEqual(["2.5/20/7"])
	})

	it("shows the cells of a label range and never the field's placeholder", () => {
		const range =
			'<c:extLst><c:ext uri="{02D57815-91ED-43cb-92C2-25804820EDAC}"><c15:datalabelsRange><c15:f>S!H1:H3</c15:f><c15:dlblRangeCache><c:ptCount val="3"/><c:pt idx="0"><c:v>No knowledge</c:v></c:pt><c:pt idx="2"><c:v>Some</c:v></c:pt></c15:dlblRangeCache></c15:datalabelsRange></c:ext></c:extLst>'
		const label = rich(field("CELLRANGE"))
		const points = [0, 1, 2].map(k => dLbl(k, label, flags() + RANGED)).join("")

		expect(texts(bars(points, flags(), range))).toEqual(["No knowledge", "Some"])
		expect(texts(bars(points, flags()))).toEqual([])
		expect(texts(bars(dLbl(0, label)))).toEqual(["42.9", "27.1", "14.6"])
		expect(texts(bars(dLbl(0, rich(field("CELLREF"))) + dLbl(1, rich(field("CELLREF", "Peak")))))).toEqual(["42.9", "Peak", "14.6"])
	})

	it("keeps a deleted label and one that shows nothing hidden", () => {
		const text = rich(run("Typed"))

		expect(texts(bars(dLbl(0, `${text}<c:delete val="1"/>`) + dLbl(1, text, flags())))).toEqual(["14.6"])
	})

	it("sizes the box for the text's runs and paragraphs and aligns it to its side of the point", () => {
		const label = (props: string) =>
			`<c:lineChart><c:ser><c:idx val="0"/><c:order val="0"/><c:dLbls>${dLbl(0, rich(run("Wide", ' sz="2000"'), `<a:pPr${props}/>${run("x")}`), `<c:dLblPos val="r"/>${flags("showVal")}`)}${flags()}</c:dLbls><c:val>${numbers([1, 2])}</c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:lineChart>${AXES}`
		const [box] = boxes(convert(label("")))
		const [aligned] = boxes(convert(label(' algn="ctr"')))

		expect(box?.text).toBe("Wide\nx")
		expect(box?.w).toBeCloseTo(estimateWidth("Wide", 20) + 4, 3)
		expect(box?.h).toBeCloseTo(estimateHeight(20) + estimateHeight(10), 3)
		expect(box?.paragraphs.map(p => p.align)).toEqual(["l", "l"])
		expect(aligned?.paragraphs.map(p => p.align)).toEqual(["l", "ctr"])
	})

	// The boxes of labels beside one another, none on another.
	const expectApart = (placed: readonly Box[]): void => {
		placed.forEach((box, k) => {
			const next = placed[k + 1]

			if (next !== undefined) expect(box.x + box.w <= next.x || box.y + box.h <= next.y || next.y + next.h <= box.y).toBe(true)
		})
	}

	it("wraps long texts on neighbouring bars instead of running them into each other", () => {
		const names = ["No knowledge or experience", "Some knowledge or experience", "Works in the area every day"]
		const list = convert(bars(names.map((name, k) => dLbl(k, rich(run(name)))).join("")))
		const placed = boxes(list)

		expect(placed.map(box => box.text)).toEqual(names)
		expectApart(placed)

		for (let item = 0; item < list.itemCount; item++) {
			const text = list.kind(item) === ItemKind.TEXT ? list.texts[list.itemInt(item, ItemInt.REF)] : undefined

			if (text?.kind === "body") expect(text.body.wrap).toBe(true)
		}
	})

	it("keeps a text beside a lying bar wide, for the bars are close", () => {
		const text = "Works in the area every single day"
		const chart = bars(dLbl(0, rich(run(text)))).replace('<c:barDir val="col"/>', '<c:barDir val="bar"/>')
		const [box] = boxes(convert(chart), text)

		expect(box?.h).toBeLessThanOrEqual(estimateHeight(10, 2) + 0.01)
		expect((box?.x ?? 0) + (box?.w ?? WIDTH)).toBeLessThanOrEqual(WIDTH)
	})

	it("wraps the cached text of a reference, and no text made of the label's parts", () => {
		const long = "No knowledge or experience"
		const tx = `<c:tx><c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${long}</c:v></c:pt></c:strCache></c:strRef></c:tx>`
		const line = estimateHeight(10)

		expect(boxes(convert(bars(dLbl(0, tx))), long)[0]?.h).toBeGreaterThan(line * 1.5)
		expect(boxes(convert(bars("", flags("showSerName")).replace("Rate", long)), long)[0]?.h).toBeCloseTo(line, 3)
	})

	it("keeps a text beside the last point inside the chart", () => {
		const chart = `<c:lineChart><c:ser><c:idx val="0"/><c:order val="0"/><c:dLbls>${dLbl(1, rich(run("The highest value so far")), `<c:dLblPos val="r"/>${flags("showVal")}`)}${flags()}</c:dLbls><c:val>${numbers([1, 2])}</c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:lineChart>${AXES.replace("</c:valAx>", '<c:crossBetween val="midCat"/></c:valAx>')}`
		const [box] = boxes(convert(chart))

		expect((box?.x ?? 0) + (box?.w ?? WIDTH)).toBeLessThanOrEqual(WIDTH)
		expect(box?.y).toBeGreaterThanOrEqual(0)
	})

	it("fills a pie's fields, in its second pie too", () => {
		const label = (index: number) => dLbl(index, rich(field("CATEGORYNAME"), field("PERCENTAGE")), flags("showPercent"))
		const ser = `<c:ser><c:idx val="0"/><c:order val="0"/><c:dLbls>${label(0)}${label(2)}${flags()}</c:dLbls><c:cat>${strings(["A", "B", "C"])}</c:cat><c:val>${numbers([2, 1, 1])}</c:val></c:ser>`

		expect(texts(`<c:pieChart>${ser}</c:pieChart>`)).toEqual(["A\n50%", "C\n25%"])
		expect(texts(`<c:ofPieChart><c:ofPieType val="bar"/>${ser}</c:ofPieChart>`)).toEqual(["A\n50%", "C\n25%"])
	})
})

describe("the cells data labels show", () => {
	const GUID = "{B9C0A77E-C861-480B-B61B-EA4EDEAE4B4E}"
	const RANGE = "Data!$A$2:$A$4"
	const extension = (content: string) => `<c:extLst><c:ext uri="{02D57815-91ED-43cb-92C2-25804820EDAC}">${content}</c:ext></c:extLst>`
	const cache = (values: readonly string[]) =>
		`<c:ptCount val="${values.length}"/>${values.map((v, k) => `<c:pt idx="${k}"><c:v>${v}</c:v></c:pt>`).join("")}`
	const table = (guid: string, cached: string | undefined, formula: string = "Data!$C$1") =>
		extension(
			`<c15:dlblFieldTable><c15:dlblFTEntry><c15:txfldGUID>${guid}</c15:txfldGUID><c15:f>${formula}</c15:f>${cached === undefined ? "" : `<c15:dlblFieldTableCache>${cache([cached])}</c15:dlblFieldTableCache>`}</c15:dlblFTEntry></c15:dlblFieldTable>`
		)
	// The values of B2:B4, none of them split off into the bar.
	const chart = (points: string, ranged: readonly string[] | undefined): string =>
		`<c:ofPieChart><c:ofPieType val="bar"/><c:ser><c:idx val="0"/><c:order val="0"/><c:dLbls>${points}${flags()}</c:dLbls><c:val><c:numRef><c:f>Data!$B$2:$B$4</c:f><c:numCache><c:formatCode>General</c:formatCode>${cache(["30", "20", "10"])}</c:numCache></c:numRef></c:val>${ranged === undefined ? "" : extension(`<c15:datalabelsRange><c15:f>${RANGE}</c15:f><c15:dlblRangeCache>${cache(ranged)}</c15:dlblRangeCache></c15:datalabelsRange>`)}</c:ser><c:splitType val="pos"/><c:splitPos val="0"/></c:ofPieChart>`
	const RANGE_POINTS = [0, 1, 2].map(k => dLbl(k, rich(field("CELLRANGE") + run("=") + field("VALUE")), flags() + RANGED)).join("")
	const NAMED = chart(RANGE_POINTS, ["Anna", "Bert", "Cleo"])
	const VISIBLE = '<c:plotVisOnly val="1"/>'

	function grid(rows: readonly (readonly [string, number])[], hidden: readonly number[] = [], c1: string = ""): ChartCells {
		const cell = (value: string | number): ChartCell =>
			typeof value === "number"
				? { kind: "number", number: value, text: String(value), format: "General" }
				: { kind: value === "" ? "empty" : "text", number: Number.NaN, text: value, format: "General" }

		return {
			names: () => undefined,
			sheet: () => ({
				lastRow: 3,
				lastCol: 2,
				cell: (row, col) => cell(row === 0 ? (col === 2 ? c1 : "") : (rows[row - 1]?.[col] ?? "")),
				hidden: row => hidden.includes(row),
				hiddenRow: row => hidden.includes(row),
				hiddenCol: () => false
			})
		}
	}

	const ROWS = [
		["Anna", 30],
		["Bert", 20],
		["Cleo", 10]
	] as const
	const shown = (plots: string, source: ChartCells): string[] =>
		boxes(convertPart(refreshChartCaches(chartPart(plots, undefined, VISIBLE), source, { shown: true }).bytes))
			.map(box => box.text)
			.sort()

	it("names each point by its own cell after a sort, a hidden row and a renamed cell", () => {
		expect(shown(NAMED, grid(ROWS))).toEqual(["Anna=30", "Bert=20", "Cleo=10"])
		expect(shown(NAMED, grid([...ROWS].reverse()))).toEqual(["Anna=30", "Bert=20", "Cleo=10"])
		expect(shown(NAMED, grid(ROWS, [1]))).toEqual(["Bert=20", "Cleo=10"])
		expect(shown(NAMED, grid([["Zoe", 30], ROWS[1], ROWS[2]]))).toEqual(["Bert=20", "Cleo=10", "Zoe=30"])
	})

	it("shows the points' own values where other rows are hidden than the typed labels were made for", () => {
		const typed = [0, 1, 2].map(k => dLbl(k, rich(run(["Oslo", "Berlin", "Rome"][k] ?? "")), flags("showVal"))).join("")
		const cell = dLbl(1, "<c:tx><c:strRef><c:f>Data!$C$1</c:f></c:strRef></c:tx>", flags("showVal"))
		// Saved with the first row hidden: its cache holds the two others.
		const two = chart(typed, undefined).replace(cache(["30", "20", "10"]), cache(["20", "10"]))

		expect(shown(chart(typed, undefined), grid(ROWS))).toEqual(["Berlin", "Oslo", "Rome"])
		expect(shown(chart(typed, undefined), grid(ROWS, [1]))).toEqual(["10", "20"])
		expect(shown(two, grid(ROWS, [1]))).toEqual(["Berlin", "Oslo"])
		expect(shown(two, grid(ROWS))).toEqual(["10", "20", "30"])
		expect(shown(chart(cell, undefined), grid(ROWS, [1], "Peak"))).toEqual(["10"])
		// What a save writes keeps them.
		expect(decodeUtf8(refreshChartCaches(chartPart(chart(typed, undefined), undefined, VISIBLE), grid(ROWS, [1])).bytes)).toContain(
			"Berlin"
		)
	})

	it("shows nothing for label cells that are now empty", () => {
		const labels = [0, 1, 2].map(k => dLbl(k, rich(field("CELLRANGE")))).join("")

		expect(shown(chart(labels, ["Anna", "Bert", "Cleo"]), grid(ROWS.map(([, value]) => ["", value] as const)))).toEqual([])
	})

	it("keeps a chart's bytes when its label cells are as cached, and writes them where they are not", () => {
		const part = chartPart(chart(RANGE_POINTS + dLbl(9, "", table(GUID, "Peak")), ["Anna", "Bert", "Cleo"]))
		const stale = chartPart(chart(RANGE_POINTS + dLbl(9, "", table(GUID, undefined)), ["Anna", "Bert"]))

		expect(refreshChartCaches(part, grid(ROWS, [], "Peak")).changed).toBe(false)
		expect(decodeUtf8(refreshChartCaches(stale, grid(ROWS, [], "Peak")).bytes)).toBe(decodeUtf8(part))
	})

	it("fills only the label cells without a cache where the cached ones are to stay", () => {
		const part = (labels: readonly string[], peak: string | undefined): Uint8Array =>
			chartPart(chart(RANGE_POINTS + dLbl(9, "", table(GUID, peak)), labels))
		const filled = refreshChartCaches(part(["Old", "Older"], undefined), grid(ROWS, [], "Peak"), { missing: true })

		expect(decodeUtf8(filled.bytes)).toBe(decodeUtf8(part(["Old", "Older"], "Peak")))
	})

	it("reads the last cached value of a reference that a label names too", () => {
		const part = chart(dLbl(0, "", table(GUID, "Label").replace("Data!$C$1", "Data!$B$2:$B$4")), undefined)

		expect(decodeUtf8(chartPart(part)).match(/<c15:f>Data!\$B\$2:\$B\$4/gu)).toHaveLength(1)
		expect(lastCachedValue(parseXml(chartPart(part)), "Data!$B$2:$B$4")).toBe("10")
	})

	it("shows the cell of a field from the label's field table", () => {
		const label = (rest: string, cached?: string) => chart(dLbl(0, rich(field("CELLREF", cached)), flags("showVal") + rest), undefined)

		expect(texts(label(table(GUID.toLowerCase(), "Record month")))).toEqual(["Record month"])
		expect(texts(label(table(GUID, "Record month"), "Old"))).toEqual(["Record month"])
		// Another field's entry, one without a cache, and no table.
		expect(texts(label(table("{00000000-0000-0000-0000-000000000000}", "Other")))).toEqual(["30"])
		expect(texts(label(table(GUID, undefined)))).toEqual(["30"])
		expect(texts(label(""))).toEqual(["30"])
		// Read again from its cell, in a hidden row too.
		expect(shown(label(table(GUID, "Record month")), grid(ROWS, [0], "Best month"))).toEqual(["Best month"])
	})

	it("shows the cell of a linked label in a hidden row too, and nothing once it is empty", () => {
		const tx = `<c:tx><c:strRef><c:f>Data!$C$1</c:f><c:strCache>${cache(["Record month"])}</c:strCache></c:strRef></c:tx>`
		const linked = chart(dLbl(0, tx), undefined)

		expect(shown(linked, grid(ROWS, [0], "Best month"))).toEqual(["Best month"])
		expect(shown(linked, grid(ROWS))).toEqual([])
	})

	it("keeps labels, numbered by the visible points, on their points through edits and a save", async () => {
		// Row 3 is hidden: the file's cache leaves it out, a save's holds every cell.
		const labels = dLbl(0, "", flags("showVal")) + dLbl(1, rich(run("note ") + field("VALUE")))
		const part = decodeUtf8(
			chartPart(chart(labels, undefined).replace(cache(["30", "20", "10"]), cache(["3", "7"])), undefined, VISIBLE)
		)
		const fixture = chartFixture(part)
		const data = fixture.sheets[0] ?? { name: "Data", body: "" }
		const { session, sheets } = await openCharts({
			...fixture,
			sheets: [{ ...data, body: (data.body ?? "").replace('<row r="3">', '<row r="3" hidden="1">') }, ...fixture.sheets.slice(1)]
		})
		const labelsOf = async (from: typeof session): Promise<string[]> => {
			const render = await from.query("chart.render", { part: CHART_PART, width: WIDTH * EMU, height: HEIGHT * EMU })

			return render.kind === "drawing"
				? render.drawing.texts
						.flatMap(text => (text.kind === "body" ? [text.paragraphs[0]?.runs.map(r => r.text).join("") ?? ""] : []))
						.filter(text => /^(note )?\d+$/.test(text))
				: []
		}
		const sheet = sheets[0] ?? 0

		expect(await labelsOf(session)).toEqual(["3", "note 7"])

		changeOf(await session.command({ type: "chart.edit", sheet, part: CHART_PART, edit: { kind: "title", text: "Fruit" } }))
		expect(await labelsOf(session)).toEqual(["3", "note 7"])

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 1, "4"]]) }))
		expect(await labelsOf(session)).toEqual(["4", "note 7"])

		const saved = await session.save()

		if (!saved.ok) throw new Error("not saved")

		session.close()

		const { session: again } = await openCharts(saved.bytes)

		expect(await labelsOf(again)).toEqual(["4", "note 7"])
		again.close()
	})

	it("follows the label cells of a workbook through edits, inserted rows and a save", async () => {
		const part = decodeUtf8(chartPart(NAMED.replace(RANGE, "Other!$A$2:$A$4"), undefined, VISIBLE))
		const fixture = chartFixture(part)
		const names = ["Anna", "Bert", "Cleo"].map(
			(name, k) => `<row r="${k + 2}"><c r="A${k + 2}" t="inlineStr"><is><t>${name}</t></is></c></row>`
		)
		const { session, sheets } = await openCharts({
			...fixture,
			sheets: [fixture.sheets[0] ?? { name: "Data", body: "" }, { name: "Other", body: `<sheetData>${names.join("")}</sheetData>` }]
		})
		const other = sheets[1] ?? 0
		const request = { part: CHART_PART, width: WIDTH * EMU, height: HEIGHT * EMU }
		const labels = (render: Awaited<ReturnType<typeof session.query<"chart.render">>>): string[] =>
			render.kind === "drawing"
				? render.drawing.texts
						.flatMap(text => (text.kind === "body" ? [text.paragraphs[0]?.runs.map(r => r.text).join("") ?? ""] : []))
						.sort()
				: []
		const first = await session.query("chart.render", request)

		// The values are B2:B4 of Data: 3, 5 and 7.
		expect(labels(first)).toEqual(["Anna=3", "Bert=5", "Cleo=7"])

		// Only the labels read this sheet.
		changeOf(await session.command({ type: "cells.set", sheet: other, cells: cells([[1, 0, "Zoe"]]) }))
		expect(labels(await session.query("chart.render", { ...request, since: first.stamp }))).toEqual(["Bert=5", "Cleo=7", "Zoe=3"])

		changeOf(await session.command({ type: "axis.insert", sheet: other, axis: "rows", at: 0, count: 1 }))
		expect(labels(await session.query("chart.render", request))).toEqual(["Bert=5", "Cleo=7", "Zoe=3"])

		const saved = await session.save()

		expect(saved.ok && partText(saved.bytes, CHART_PART)).toContain(
			`<c15:f>Other!$A$3:$A$5</c15:f><c15:dlblRangeCache>${cache(["Zoe", "Bert", "Cleo"])}</c15:dlblRangeCache>`
		)
		session.close()
	})
})

describe("room for the labels outside a pie", () => {
	const TITLE =
		'<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:rPr sz="1800"/><a:t>Title</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>'
	const pie = (
		values: readonly number[],
		position: string,
		options: { element?: string; view?: string; series?: string; category?: string; of?: string } = {}
	): string => {
		const element = options.element ?? "pieChart"
		const names = values.map((_, k) => `${options.category ?? "Cat"}${k + 1}`)

		return `<c:${element}>${options.of ?? ""}<c:varyColors val="1"/><c:ser><c:idx val="0"/><c:order val="0"/>${options.series ?? ""}<c:cat>${strings(names)}</c:cat><c:val>${numbers(values)}</c:val></c:ser><c:dLbls>${position === "" ? "" : `<c:dLblPos val="${position}"/>`}${flags("showCatName")}</c:dLbls></c:${element}>`
	}
	const labels = (list: DrawingList) => boxes(list).filter(box => box.text !== "Title")
	const expectInside = (list: DrawingList): void => {
		const title = boxes(list, "Title")[0]
		const top = title === undefined ? 0 : title.y + title.h
		const placed = labels(list)

		expect(placed.length).toBeGreaterThan(0)

		for (const box of placed) {
			expect(box.x).toBeGreaterThanOrEqual(0)
			expect(box.x + box.w).toBeLessThanOrEqual(WIDTH)
			expect(box.y).toBeGreaterThanOrEqual(top)
			expect(box.y + box.h).toBeLessThanOrEqual(HEIGHT)
		}
	}

	it("keeps labels below and above the pie inside the chart and off its title", () => {
		expectInside(convert(pie([1, 1, 1], "outEnd"), undefined, TITLE))
		expectInside(convert(pie([45, 30, 20, 3, 2], ""), undefined, TITLE))
	})

	it("counts an explosion and a 3D pie's rim", () => {
		const exploded = '<c:explosion val="40"/>'

		expectInside(convert(pie([1, 1, 1], "outEnd", { series: exploded }), undefined, TITLE))
		expectInside(
			convert(
				pie([1, 1, 1], "outEnd", { element: "pie3DChart", series: exploded }),
				undefined,
				`${TITLE}<c:view3D><c:rotX val="60"/><c:rotY val="0"/></c:view3D>`
			)
		)
	})

	it("keeps the labels of a pie of pie and its second pie inside the chart", () => {
		for (const type of ["pie", "bar"])
			expectInside(
				convert(pie([30, 25, 20, 3, 2], "outEnd", { element: "ofPieChart", of: `<c:ofPieType val="${type}"/>` }), undefined, TITLE)
			)
	})

	it("brings a long label above the second pie inside the chart", () => {
		const names = ["A", "B", "C", "x".repeat(28), "E"]
		const plots = `<c:ofPieChart><c:ofPieType val="pie"/><c:ser><c:idx val="0"/><c:order val="0"/><c:cat>${strings(names)}</c:cat><c:val>${numbers([60, 30, 20, 1, 20])}</c:val></c:ser><c:dLbls>${flags("showCatName")}</c:dLbls><c:splitType val="pos"/><c:splitPos val="3"/></c:ofPieChart>`

		expectInside(convert(plots))
	})

	const radiusOf = (plots: string): number => {
		const slice = geometry(convert(plots))[1] ?? []

		return Math.max(...slice.filter((_, k) => k % 2 === 0)) - WIDTH / 2
	}

	it("keeps at least half of the pie's size, and all of it where a label does not fit even then", () => {
		const radius = (position: string, length: number): number => radiusOf(pie([1, 1], position, { category: "x".repeat(length) }))

		expect(radius("ctr", 20)).toBeGreaterThan(100)
		expect(radius("outEnd", 21)).toBeCloseTo(radius("ctr", 21) / 2, 2)
		expect(radius("outEnd", 60)).toBeCloseTo(radius("ctr", 60), 2)
	})

	it("wraps a long typed label beside the pie and shrinks the pie for the wrapped one only", () => {
		const text = "Residential 45% (171 039 buildings in 2020)"
		const typed = `<c:pieChart><c:varyColors val="1"/><c:ser><c:idx val="0"/><c:order val="0"/><c:dLbls>${dLbl(0, rich(run(text)), `<c:dLblPos val="outEnd"/>${flags("showPercent")}`)}<c:dLblPos val="outEnd"/>${flags("showPercent")}</c:dLbls><c:val>${numbers([45, 30, 17, 8])}</c:val></c:ser></c:pieChart>`

		expectInside(convert(typed))
		expect(boxes(convert(typed), text)).toHaveLength(1)
		expect(radiusOf(typed)).toBeGreaterThan(radiusOf(typed.replaceAll("outEnd", "ctr")) * 0.7)
	})

	it("shrinks a pie by no more than its labels' typeface needs", () => {
		const names = ["Residential", "Commercial buildings", "Industrial", "Agricultural and other"]
		const labelled = (position: string): string =>
			`<c:pieChart><c:varyColors val="1"/><c:ser><c:idx val="0"/><c:order val="0"/><c:cat>${strings(names)}</c:cat><c:val>${numbers([40, 30, 20, 10])}</c:val></c:ser><c:dLbls><c:dLblPos val="${position}"/>${flags("showCatName", "showPercent")}</c:dLbls></c:pieChart>`

		expect(radiusOf(labelled("outEnd"))).toBeGreaterThan(radiusOf(labelled("ctr")) * 0.7)
		expect(radiusOf(labelled("outEnd"))).toBeLessThan(radiusOf(labelled("ctr")))
	})

	it("leaves pies without outside labels, doughnuts and manual inner layouts at their size", () => {
		const manual =
			'<c:layout><c:manualLayout><c:layoutTarget val="inner"/><c:xMode val="edge"/><c:yMode val="edge"/><c:x val="0.1"/><c:y val="0.1"/><c:w val="0.8"/><c:h val="0.8"/></c:manualLayout></c:layout>'
		const bare = (plots: string): string => plots.replace(/<c:dLbls>.*<\/c:dLbls>/, "")

		for (const element of ["pieChart", "pie3DChart", "ofPieChart"]) {
			const inside = pie([4, 3, 2, 2], "ctr", { element })
			const outside = pie([4, 3, 2, 2], "outEnd", { element })

			expect(geometry(convert(inside))).toEqual(geometry(convert(bare(inside))))
			expect(geometry(convert(outside, manual))).toEqual(geometry(convert(bare(outside), manual)))
			expect(geometry(convert(outside))).not.toEqual(geometry(convert(bare(outside))))
		}

		const doughnut = pie([40, 1, 40], "", { element: "doughnutChart" })

		expect(geometry(convert(doughnut))).toEqual(geometry(convert(bare(doughnut))))
	})
})
