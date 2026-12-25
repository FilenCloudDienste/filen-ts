import { createReadStream } from "node:fs"
import { Readable } from "node:stream"
import { describe, expect, it } from "vitest"
import { proportionalWidth } from "../core/drawingml/chart/axes"
import { ChartBuilder, estimateWidth } from "../core/drawingml/chart/builder"
import { convertChart } from "../core/drawingml/chart/index"
import { drawLegend, legendSize, type LegendEntry } from "../core/drawingml/chart/legend"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemFloat, ItemInt, ItemKind, type TextBodyProps, type TextParagraph } from "../core/drawingml/displayList"
import type { PaintContext } from "../core/drawingml/fill"
import { bodyFrame } from "../core/drawingml/paintShared"
import { drawingReader } from "../core/drawingml/reader"
import { DEFAULT_TEXT } from "../core/drawingml/text"
import { PdfFontSet } from "../core/pdfwrite/fonts/index"
import type { PdfByteStream } from "../core/pdfwrite/fonts/assets"
import { parseXml } from "../core/xml/index"

// What stands around a chart's plot: its title, its legend and the room kept for the end labels of its axes.

const EMU = 9525
const W = 480
const H = 288
const CATS = ["A", "B", "C"]

function context(): PaintContext {
	return { list: new DrawingList(), theme: drawingTheme(undefined, () => "4472C4"), images: () => undefined, effects: false }
}

function convert(chart: string, width: number = W, height: number = H): DrawingList {
	const part = `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart>${chart}</c:chart></c:chartSpace>`

	return convertChart(context(), parseXml(new TextEncoder().encode(part)), width * EMU, height * EMU).list
}

function strings(values: readonly string[]): string {
	return `<c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="${values.length}"/>${values.map((value, k) => `<c:pt idx="${k}"><c:v>${value}</c:v></c:pt>`).join("")}</c:strCache></c:strRef>`
}

function numbers(values: readonly number[]): string {
	return `<c:numRef><c:f>S!A1</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${values.map((value, k) => `<c:pt idx="${k}"><c:v>${value}</c:v></c:pt>`).join("")}</c:numCache></c:numRef>`
}

function series(index: number, name: string, values: readonly number[] = [1, 2, 3], categories: readonly string[] = CATS): string {
	return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx>${strings([name])}</c:tx><c:cat>${strings(categories)}</c:cat><c:val>${numbers(values)}</c:val></c:ser>`
}

interface AxisOptions {
	readonly orientation?: string
	readonly text?: string
	readonly valueSide?: string
	readonly labels?: string
}

function axes(
	horizontal: boolean,
	{ orientation = "minMax", text = "", labels = "nextTo" }: AxisOptions = {},
	valueOrientation = "minMax"
): string {
	return `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="${orientation}"/></c:scaling><c:delete val="0"/><c:axPos val="${horizontal ? "l" : "b"}"/><c:crossAx val="2"/><c:crosses val="autoZero"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:orientation val="${valueOrientation}"/></c:scaling><c:delete val="0"/><c:axPos val="${horizontal ? "b" : "l"}"/><c:tickLblPos val="${labels}"/>${text}<c:crossAx val="1"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`
}

function bars(grouping: string, direction: string, ...list: string[]): string {
	return `<c:barChart><c:barDir val="${direction}"/><c:grouping val="${grouping}"/><c:varyColors val="0"/>${list.join("")}<c:axId val="1"/><c:axId val="2"/></c:barChart>`
}

function pie(count: number): string {
	const names = Array.from({ length: count }, (_, k) => `Category ${k}`)

	return `<c:pieChart><c:varyColors val="1"/>${series(
		0,
		"Share",
		names.map(() => 1),
		names
	)}</c:pieChart>`
}

const COLUMNS = `<c:plotArea><c:layout/>${bars("clustered", "col", series(0, "One"), series(1, "Two"))}${axes(false)}</c:plotArea>`

interface Label {
	readonly text: string
	readonly aligns: string[]
	readonly body: TextBodyProps
	readonly paragraphs: readonly TextParagraph[]
	readonly x: number
	readonly y: number
	readonly w: number
	readonly h: number
}

function labels(list: DrawingList): Label[] {
	const out: Label[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.TEXT) continue

		const text = list.texts[list.itemInt(item, ItemInt.REF)]

		if (text?.kind !== "body") continue

		out.push({
			text: text.paragraphs.map(p => p.runs.map(r => r.text).join("")).join("\n"),
			aligns: text.paragraphs.map(p => p.align),
			body: text.body,
			paragraphs: text.paragraphs,
			x: list.itemFloat(item, ItemFloat.X),
			y: list.itemFloat(item, ItemFloat.Y),
			w: list.itemFloat(item, ItemFloat.WIDTH),
			h: list.itemFloat(item, ItemFloat.HEIGHT)
		})
	}

	return out
}

function labelOf(list: DrawingList, start: string): Label {
	const found = labels(list).find(label => label.text.startsWith(start))

	if (found === undefined) throw new Error(`no label ${start}`)

	return found
}

// The names of the legend's entries, top to bottom, then left to right.
function entryOrder(list: DrawingList, names: readonly string[]): string[] {
	return labels(list)
		.filter(label => names.includes(label.text))
		.sort((a, b) => a.y - b.y || a.x - b.x)
		.map(label => label.text)
}

function plotTop(list: DrawingList): number {
	return Math.min(
		...labels(list)
			.filter(label => /^[\d.]+$/.test(label.text))
			.map(label => label.y + label.h / 2)
	)
}

function title(paragraphs: string, { layout = "", listStyle = "", body = "<a:bodyPr/>" } = {}): string {
	return `<c:title><c:tx><c:rich>${body}${listStyle}${paragraphs}</c:rich></c:tx>${layout}<c:overlay val="0"/></c:title>`
}

function paragraph(text: string, properties: string = "", size: number = 1400): string {
	return `<a:p>${properties}<a:r><a:rPr sz="${size}"/><a:t>${text}</a:t></a:r></a:p>`
}

function placedAt(x: number, y: number, w?: number, h?: number): string {
	const size = w === undefined || h === undefined ? "" : `<c:w val="${w}"/><c:h val="${h}"/>`

	return `<c:layout><c:manualLayout><c:xMode val="edge"/><c:yMode val="edge"/><c:x val="${x}"/><c:y val="${y}"/>${size}</c:manualLayout></c:layout>`
}

const FONTS = new PdfFontSet({
	assets: {
		open: file =>
			Promise.resolve(
				Readable.toWeb(createReadStream(new URL(`../../assets/fonts/${file}`, import.meta.url))) as unknown as PdfByteStream
			)
	}
})

// The px a label's lines take at the advances of the fonts they are drawn in, wrapped to its box where it wraps.
async function measured(label: Label): Promise<{ lines: string[]; widest: number }> {
	const run = label.paragraphs[0]?.runs[0]

	if (run === undefined) throw new Error("no run")

	const request = { family: run.font, bold: run.bold, italic: false, slot: "ascii" as const }

	await FONTS.prepare(label.text, 0, label.text.length, request)

	const width = (text: string, px: number) => (FONTS.shape(text, 0, text.length, request, { level: 0, flags: 0 }).width * px) / 1000
	const frame = bodyFrame(label.body, label.paragraphs, [label.x, label.y, label.w, label.h], { left: 10_000 }, (text, _, px) =>
		width(text, px)
	)
	const lines = (frame?.lines ?? []).map(line => line.spans.map(span => span.text).join(""))

	return { lines, widest: Math.max(...lines.map(line => width(line.trimEnd(), (run.size * 96) / 72))) }
}

const LONG = "Average monthly active customers by region and product line, 2021 to 2025"

describe("chart titles", () => {
	it("centres rich paragraphs with no alignment written and keeps a written one", () => {
		const two = convert(title(paragraph("Habitat retention category") + paragraph("(biodiversity units)")) + COLUMNS)

		expect(labelOf(two, "Habitat").aligns).toEqual(["ctr", "ctr"])
		expect(labelOf(convert(title(paragraph("Sales by region")) + COLUMNS), "Sales").aligns).toEqual(["ctr"])

		const written = title(paragraph("Sales by region", '<a:pPr algn="l"/>') + paragraph("all"))

		expect(labelOf(convert(written + COLUMNS), "Sales").aligns).toEqual(["l", "ctr"])

		const inherited = title(paragraph("Sales by region"), { listStyle: '<a:lstStyle><a:lvl1pPr algn="r"/></a:lstStyle>' })

		expect(labelOf(convert(inherited + COLUMNS), "Sales").aligns).toEqual(["r"])
	})

	it("starts a one-line title placed by hand at its x, and centres the lines of a longer one on its widest", async () => {
		const one = labelOf(convert(title(paragraph("Sales by region"), { layout: placedAt(0.25, 0.02) }) + COLUMNS), "Sales")

		expect(one.x).toBeCloseTo(120)
		expect(one.aligns).toEqual(["l"])

		const cached = `<c:title><c:tx>${strings(["Sales by region"])}</c:tx>${placedAt(0.25, 0.02)}</c:title>`

		expect(labelOf(convert(cached + COLUMNS), "Sales")).toMatchObject({ x: one.x, aligns: ["l"] })

		const layout = placedAt(0.25, 0.02)
		const face = (text: string) => `<a:p><a:r><a:rPr sz="1400"><a:latin typeface="Arial"/></a:rPr><a:t>${text}</a:t></a:r></a:p>`
		const two = labelOf(convert(title(face("Habitat retention category") + face("(units)"), { layout }) + COLUMNS), "Habitat")

		expect(two.aligns).toEqual(["ctr", "ctr"])
		expect(two.x).toBeCloseTo(120)
		// The widest line starts within a few px of the written x.
		expect(Math.abs(two.x + two.w / 2 - (await measured(two)).widest / 2 - 120)).toBeLessThanOrEqual(6)
	})

	it("wraps a title wider than the chart and starts the plot below its lines", () => {
		const list = convert(title(paragraph(LONG)) + COLUMNS)
		const long = labelOf(list, "Average")
		const line = 14 * (96 / 72) * 1.2

		expect(long.body.wrap).toBe(true)
		expect(long.h).toBeCloseTo(2 * line)
		expect(long.x).toBeGreaterThanOrEqual(0)
		expect(long.x + long.w).toBeLessThanOrEqual(W + 0.01)
		expect(long.w).toBeGreaterThan(W * 0.9)
		expect(plotTop(list)).toBeGreaterThan(long.y + long.h)

		const short = labelOf(convert(title(paragraph("Sales")) + COLUMNS), "Sales")

		expect(short.body.wrap).toBe(false)
		expect(short.h).toBeCloseTo(line)
	})

	it("counts the wrapped lines of each paragraph and line break at its own size", () => {
		const broken = `<a:p><a:r><a:rPr sz="1400"/><a:t>${LONG}</a:t></a:r><a:br><a:rPr sz="1400"/></a:br><a:r><a:rPr sz="1400"/><a:t>All</a:t></a:r></a:p>`
		const label = labelOf(convert(title(broken + paragraph("small print", "", 700)) + COLUMNS), "Average")

		expect(label.h).toBeCloseTo((3 * 14 + 7) * (96 / 72) * 1.2)

		// Text without spaces breaks anywhere.
		const wide = labelOf(convert(title(paragraph("売".repeat(40))) + COLUMNS), "売")

		expect(wide.body.wrap).toBe(true)
		expect(wide.h).toBeCloseTo(2 * 14 * (96 / 72) * 1.2)

		// A run holding nothing but a line feed has no width.
		const feed = `<a:p><a:r><a:t>\n</a:t></a:r><a:r><a:rPr sz="1400"/><a:t>${LONG}</a:t></a:r></a:p>`

		expect(labels(convert(title(feed) + COLUMNS)).find(label => label.text.includes("Average"))?.h).toBeGreaterThan(0)
	})

	it("leaves the plot room under a title too long for the chart, and turned titles on one line", () => {
		const list = convert(title(paragraph(`${LONG} `.repeat(14))) + COLUMNS)
		const long = labelOf(list, "Average")

		expect(long.body.verticalOverflow).toBe("ellipsis")
		expect(long.h).toBeLessThanOrEqual(H / 2)
		expect(plotTop(list)).toBeLessThan(H * 0.7)

		const turned = labelOf(convert(title(paragraph(LONG), { body: '<a:bodyPr rot="-5400000"/>' }) + COLUMNS), "Average")

		expect(turned.body.wrap).toBe(false)
	})

	it("allows for bold and wide faces when it wraps a title and counts its lines", async () => {
		const cases = [
			["Arial", 1800, "Average number of beneficiaries per household"],
			["Arial", 1400, "Average number of beneficiaries per household in 2021/22"],
			["Arial", 1200, "Qualification profile, 2000 - 2020, Energy production and utilities"],
			["Arial", 1800, `${"Average number of beneficiaries per household"} in the northern regions and the islands`],
			["Georgia", 1800, "Number of beneficiaries per household"],
			["Georgia", 1400, "Average number of beneficiaries per household in 2021/22"],
			["Courier New", 1400, "Beneficiaries per household in 2021/22"],
			["Calibri", 1800, "Average number of beneficiaries per household and year"]
		] as const

		for (const [font, size, text] of cases) {
			const run = `<a:p><a:r><a:rPr sz="${size}" b="1"><a:latin typeface="${font}"/></a:rPr><a:t>${text}</a:t></a:r></a:p>`
			const label = labelOf(convert(title(run) + COLUMNS), text)
			const { lines, widest } = await measured(label)
			const middle = label.x + label.w / 2

			expect(middle - widest / 2, `${font} ${text}`).toBeGreaterThanOrEqual(0)
			expect(middle + widest / 2, `${font} ${text}`).toBeLessThanOrEqual(W)
			expect(lines.join("").replaceAll(" ", ""), `${font} ${text}`).toBe(text.replaceAll(" ", ""))
			// Every line is reserved.
			expect(label.h, `${font} ${text}`).toBeGreaterThanOrEqual((lines.length * size * 1.2 * 96) / 7200 - 0.01)
		}

		const caps = '<a:p><a:r><a:rPr sz="1400" cap="all"/><a:t>Average number of beneficiaries per household</a:t></a:r></a:p>'

		expect(labelOf(convert(title(caps) + COLUMNS), "Average").body.wrap).toBe(true)
	})

	it("keeps a wrapped title placed by hand inside the chart", () => {
		const long = labelOf(convert(title(paragraph(LONG), { layout: placedAt(0.3, 0.02) }) + COLUMNS), "Average")

		expect(long.body.wrap).toBe(true)
		expect(long.aligns).toEqual(["ctr"])
		expect(long.x).toBeGreaterThanOrEqual(0)
		expect(long.x + long.w).toBeLessThanOrEqual(W + 0.01)
	})

	it("moves a title that fits the chart but not the room right of its x left", async () => {
		const run = (text: string, x: number) =>
			title(`<a:p><a:r><a:rPr sz="1800" b="1"><a:latin typeface="Arial"/></a:rPr><a:t>${text}</a:t></a:r></a:p>`, {
				layout: placedAt(x, 0.02)
			})
		const moved = labelOf(convert(run("Average beneficiaries per household", 0.35) + COLUMNS), "Average")

		expect(moved.body.wrap).toBe(false)
		expect(moved.x).toBeGreaterThan(0)
		expect(moved.x + (await measured(moved)).widest).toBeLessThanOrEqual(W)

		// Widths are estimates: a title that may just fit keeps its x.
		const { widest } = await measured(moved)

		expect(labelOf(convert(run("Average beneficiaries per household", (W - widest - 1) / W) + COLUMNS), "Average").x).toBeCloseTo(
			W - widest - 1
		)
	})
})

function legend(side: string, extra: string = ""): string {
	return `<c:legend><c:legendPos val="${side}"/>${extra}</c:legend>`
}

describe("chart legends", () => {
	it("keeps a one-row legend across the bottom or top on one row", () => {
		const names = ["2019", "2020", "2021", "2022", "2023", "2024"]
		const plot = `<c:plotArea><c:layout/>${bars("clustered", "col", ...names.map((name, k) => series(k, name)))}${axes(false)}</c:plotArea>`

		for (const side of ["b", "t"]) {
			const entries = labels(convert(plot + legend(side))).filter(label => names.includes(label.text))

			expect(entries).toHaveLength(names.length)
			expect(new Set(entries.map(entry => entry.y)).size).toBe(1)
			expect(entries.every(entry => entry.y + entry.h <= H)).toBe(true)
		}
	})

	it("closes up the rows of a crowded side legend before it leaves out those past its bottom", () => {
		const entries = (count: number) =>
			labels(convert(`<c:plotArea><c:layout/>${pie(count)}</c:plotArea>${legend("r")}`)).filter(label =>
				label.text.startsWith("Category")
			)

		expect(entries(16)).toHaveLength(16)
		expect(entries(16).every(entry => entry.y + entry.h <= H)).toBe(true)

		const crowded = entries(30)

		expect(crowded.length).toBeGreaterThanOrEqual(16)
		expect(crowded.length).toBeLessThan(30)
		expect(crowded.every(entry => entry.y + entry.h <= H)).toBe(true)
	})

	it("leaves the plot room above a legend of many rows", () => {
		const entries = labels(convert(`<c:plotArea><c:layout/>${pie(200)}</c:plotArea>${legend("b")}`))

		expect(entries.length).toBeGreaterThan(20)
		expect(entries.every(entry => entry.y >= 0 && entry.y + entry.h <= H)).toBe(true)
	})

	it("flows a side legend's entries across a box made too low for a column", () => {
		const names = ["UK Born", "Non-UK Born", "Rate in UK Born", "Rate in Non-UK Born"]
		const plot = `<c:plotArea><c:layout/>${bars("clustered", "col", ...names.map((name, k) => series(k, name)))}${axes(false)}</c:plotArea>`
		const wide = labels(convert(plot + legend("r", placedAt(0.122, 0.909, 0.733, 0.0876)), 720, 441)).filter(label =>
			names.includes(label.text)
		)

		expect(wide).toHaveLength(4)
		expect(wide.every(entry => entry.y + entry.h <= 441 + 1)).toBe(true)

		// A box high enough for the column keeps it.
		const tall = labels(convert(plot + legend("r", placedAt(0.4, 0.3, 0.5, 0.4)), 720, 441)).filter(label => names.includes(label.text))

		expect(new Set(tall.map(entry => entry.x)).size).toBe(1)
	})

	it("moves a legend placed too low for its rows up", () => {
		const names = ["Employed for wages", "Self-employment income", "Unemployment benefits"]
		const plot = `<c:plotArea><c:layout/>${bars("clustered", "col", ...names.map((name, k) => series(k, name)))}${axes(false)}</c:plotArea>`
		const entries = labels(convert(plot + legend("b", placedAt(0.1, 0.92, 0.75, 0.07)))).filter(label => names.includes(label.text))

		expect(entries).toHaveLength(3)
		expect(new Set(entries.map(entry => entry.y)).size).toBe(2)
		expect(entries.every(entry => entry.y + entry.h <= H + 1)).toBe(true)
	})

	it("closes up the rows of a legend sized by hand before they leave its box", () => {
		const names = Array.from({ length: 10 }, (_, k) => `Series ${k}`)
		const plot = `<c:plotArea><c:layout/>${bars("clustered", "col", ...names.map((name, k) => series(k, name)))}${axes(false)}</c:plotArea>`
		// Ten rows fit it at 16 px, not at the loose 18 px.
		const entries = labels(convert(plot + legend("r", placedAt(0.8, 28.8 / H, 0.18, 170 / H)))).filter(label =>
			names.includes(label.text)
		)

		expect(entries).toHaveLength(10)
		expect(entries.every(entry => entry.y + entry.h <= 28.8 + 170 + 0.01)).toBe(true)
	})

	it("breaks a name too long for the legend into lines inside it, then ends it in an ellipsis", () => {
		const name = "Average monthly active customers by region and product line 2021-25"
		const plot = (first: string) =>
			`<c:plotArea><c:layout/>${bars("clustered", "col", series(0, first), series(1, "Two"))}${axes(false)}</c:plotArea>`
		const shown = (label: Label) =>
			(
				bodyFrame(label.body, label.paragraphs, [label.x, label.y, label.w, label.h], { left: 10_000 }, (text, _, px) =>
					proportionalWidth(text, (px * 72) / 96)
				)?.lines ?? []
			)
				.flatMap(line => line.spans.map(span => span.text))
				.join("")
				.replaceAll(" ", "")

		for (const side of ["r", "l"]) {
			const list = convert(plot(name) + legend(side))
			const long = labelOf(list, "Average")

			expect(long.x).toBeGreaterThanOrEqual(0)
			expect(long.x + long.w).toBeLessThanOrEqual(W + 0.01)
			expect(shown(long)).toBe(name.replaceAll(" ", ""))
			// The next entry starts below its lines; one that fits is drawn whole, on one line.
			expect(labelOf(list, "Two").y).toBeGreaterThanOrEqual(long.y + long.h - 0.01)
			expect(labelOf(list, "Two").body.wrap).toBe(false)
			expect(shown(labelOf(convert(plot(`${name}, `.repeat(4)) + legend(side)), "Average"))).toMatch(/^Average.*…$/)
		}
	})

	it("shows the whole of a name that needs another line in a wide face", async () => {
		const names = ["Public Sector Cash Receipts", "Public Sector Current Expenditure"]
		const plot = `<c:plotArea><c:layout/>${bars("clustered", "col", ...names.map((name, k) => series(k, name)))}${axes(false)}</c:plotArea>`

		for (const [font, size, width] of [
			["Arial", 1400, 0.16],
			["Arial", 1200, 0.14],
			["Georgia", 1400, 0.16],
			["Calibri", 1600, 0.16]
		] as const) {
			const text = `<c:txPr><a:bodyPr/><a:p><a:pPr><a:defRPr sz="${size}"><a:latin typeface="${font}"/></a:defRPr></a:pPr></a:p></c:txPr>`
			const list = convert(plot + legend("r", placedAt(0.8, 0.2, width, 0.3) + text), 900, 457)

			for (const name of names) {
				const { lines } = await measured(labelOf(list, name))

				expect(lines.join("").replaceAll(" ", ""), font).toBe(name.replaceAll(" ", ""))
			}
		}
	})

	it("keeps the entries of a row apart in a wide face", async () => {
		const names = ["Average household income", "Average household spending", "Average household savings"]
		const plot = `<c:plotArea><c:layout/>${bars("clustered", "col", ...names.map((name, k) => series(k, name)))}${axes(false)}</c:plotArea>`
		const text =
			'<c:txPr><a:bodyPr/><a:p><a:pPr><a:defRPr sz="1000" b="1"><a:latin typeface="Arial"/></a:defRPr></a:pPr></a:p></c:txPr>'
		const list = convert(plot + legend("b", text), 720, 441)
		const entries = names.map(name => labelOf(list, name)).sort((a, b) => a.y - b.y || a.x - b.x)

		for (const [k, entry] of entries.entries()) {
			const next = entries[k + 1]
			const right = entry.x + (await measured(entry)).widest

			// The next entry's key stands before its name.
			expect(right).toBeLessThan(next !== undefined && next.y === entry.y ? next.x - 14 : 720)
		}
	})

	it("keeps rows for the line breaks written in names", () => {
		const row = 10 * (96 / 72) * 1.2
		const drawn = (names: readonly string[], place: string) => {
			const plot = `<c:plotArea><c:layout/>${bars("clustered", "col", ...names.map((name, k) => series(k, name)))}${axes(false)}</c:plotArea>`

			return labels(convert(plot + place)).filter(label =>
				names.some(name => label.paragraphs[0]?.runs[0]?.text === name.split("\n")[0])
			)
		}
		const apart = (entries: readonly Label[]) => {
			for (const [k, entry] of entries.entries()) {
				const next = entries[k + 1]

				if (next !== undefined) expect(next.y).toBeGreaterThanOrEqual(entry.y + entry.h - 0.01)
			}
		}
		const long = "Average monthly customers\nby product line and region of the country\n2021"
		const side = drawn(["Sales\nregion one", long, "Costs"], legend("r"))

		expect(side).toHaveLength(3)
		expect(side[0]?.h).toBeGreaterThanOrEqual(2 * row)
		expect(side[1]?.h).toBeGreaterThanOrEqual(3 * row)
		expect(side[2]?.h).toBeLessThan(2 * row)
		apart(side)

		// Entries of one row share the height of its highest.
		const [first, second] = drawn(["Costs", "Sales\nregion one"], legend("b"))

		expect(first?.y).toBe(second?.y)
		expect(first?.h).toBeGreaterThanOrEqual(2 * row)
		expect((first?.y ?? 0) + (first?.h ?? 0)).toBeLessThanOrEqual(H)

		// Where rows close up, the lines without room end in an ellipsis.
		const crowded = drawn(
			Array.from({ length: 12 }, (_, k) => `Region ${k}\nsales`),
			legend("r")
		)

		expect(crowded).toHaveLength(12)
		expect(crowded.every(entry => entry.body.verticalOverflow === "ellipsis")).toBe(true)
		apart(crowded)

		// They count towards the height a column takes.
		const low = drawn(["Sales\none", "Costs\ntwo"], legend("r", placedAt(0.1, 0.85, 0.8, 0.14)))

		expect(low[0]?.y).toBe(low[1]?.y)
	})

	it("sizes and draws a legend with one flow", () => {
		const reader = drawingReader(parseXml(new TextEncoder().encode("<a/>")))
		const entries: LegendEntry[] = Array.from({ length: 40 }, (_, k) => ({
			text: `Entry ${k}`,
			fill: 0,
			stroke: -1,
			line: k % 3 === 0
		}))
		const room = { x: 0, y: 0, w: 333, h: 1000 }
		const size = legendSize(entries, DEFAULT_TEXT, room, true)
		const ctx = context()

		drawLegend(new ChartBuilder(ctx, reader, 2, false, DEFAULT_TEXT), 0, entries, DEFAULT_TEXT, { x: 0, y: 0, ...size }, true)

		const drawn = labels(ctx.list)
		const rows = new Set(drawn.map(label => label.y)).size

		expect(drawn).toHaveLength(entries.length)
		expect(drawn.every(label => label.x + label.w <= size.w + 0.01)).toBe(true)
		expect(rows * (drawn[0]?.h ?? 0) + 8).toBeCloseTo(size.h)
	})
})

describe("side legend order", () => {
	const names = ["One", "Two", "Three"]
	const three = names.map((name, k) => series(k, name))
	const bar = (grouping: string, direction: string, side: string, extra: string = "", orientation: string = "minMax") =>
		entryOrder(
			convert(
				`<c:plotArea><c:layout/>${bars(grouping, direction, ...three)}${axes(direction === "bar", { orientation })}</c:plotArea>${legend(side, extra)}`
			),
			names
		)
	const area = (grouping: string, side: string) =>
		entryOrder(
			convert(
				`<c:plotArea><c:layout/><c:areaChart><c:grouping val="${grouping}"/>${three.join("")}<c:axId val="1"/><c:axId val="2"/></c:areaChart>${axes(false)}</c:plotArea>${legend(side)}`
			),
			names
		)
	const reversed = [...names].reverse()

	it("reads up a stack and up clustered horizontal bars", () => {
		for (const side of ["r", "l", "tr"]) {
			expect(bar("stacked", "col", side)).toEqual(reversed)
			expect(bar("clustered", "bar", side)).toEqual(reversed)
		}

		expect(bar("percentStacked", "col", "r")).toEqual(reversed)
		expect(area("stacked", "r")).toEqual(reversed)
		expect(area("percentStacked", "r")).toEqual(reversed)
	})

	it("keeps series order everywhere else", () => {
		expect(bar("clustered", "col", "r")).toEqual(names)
		expect(bar("standard", "col", "r")).toEqual(names)
		expect(bar("stacked", "bar", "r")).toEqual(names)
		expect(bar("percentStacked", "bar", "r")).toEqual(names)
		expect(bar("clustered", "bar", "r", "", "maxMin")).toEqual(names)
		expect(area("standard", "r")).toEqual(names)
		expect(bar("stacked", "col", "b")).toEqual(names)
		expect(bar("clustered", "bar", "t")).toEqual(names)
	})

	it("counts deleted entries in series order", () => {
		const first = '<c:legendEntry><c:idx val="0"/><c:delete val="1"/></c:legendEntry>'

		expect(bar("stacked", "col", "r", first)).toEqual(["Three", "Two"])
	})

	it("turns each plot's own entries only", () => {
		const line = `<c:lineChart><c:grouping val="standard"/>${series(3, "Total")}<c:axId val="1"/><c:axId val="2"/></c:lineChart>`
		const list = convert(`<c:plotArea><c:layout/>${bars("stacked", "col", ...three)}${line}${axes(false)}</c:plotArea>${legend("r")}`)

		expect(entryOrder(list, [...names, "Total"])).toEqual([...reversed, "Total"])
	})
})

describe("end labels of a horizontal value axis", () => {
	const values = [250000, 800000, 1190000]
	const chart = (options: AxisOptions = {}, valueOrientation: string = "minMax", extra: string = "", layout: string = "<c:layout/>") =>
		convert(
			`<c:plotArea>${layout}${bars("clustered", "bar", series(0, "One", values))}${axes(true, options, valueOrientation)}</c:plotArea>${extra}`
		)
	const centre = (label: Label) => label.x + label.w / 2
	const half = estimateWidth("1500000", 10) / 2

	it("stay inside the chart", () => {
		expect(centre(labelOf(chart(), "1500000")) + half).toBeLessThanOrEqual(W + 0.01)
		// The room a manual outer layout leaves to the chart's edge counts.
		const layout =
			'<c:layout><c:manualLayout><c:layoutTarget val="outer"/><c:x val="0.05"/><c:y val="0.05"/><c:w val="0.95"/><c:h val="0.9"/></c:manualLayout></c:layout>'

		expect(centre(labelOf(chart({}, "minMax", "", layout), "1500000")) + half).toBeLessThanOrEqual(W + 0.01)

		// Reversed, the last tick is at the left, past the category labels.
		const reversed = chart({ orientation: "minMax" }, "maxMin")

		expect(centre(labelOf(reversed, "1500000")) - half).toBeGreaterThanOrEqual(-0.01)
	})

	it("take no room where they are not drawn or already have it", () => {
		const edge = (list: DrawingList) => Math.max(...labels(list).map(centre))
		const width = (list: DrawingList) => {
			let right = 0

			for (let item = 1; item < list.itemCount; item++)
				if (list.kind(item) === ItemKind.PATH)
					right = Math.max(right, list.itemFloat(item, ItemFloat.X) + list.itemFloat(item, ItemFloat.WIDTH))

			return right
		}
		const pad = Math.min(W, H) * 0.03

		expect(width(chart({ labels: "none" }))).toBeCloseTo(W - pad)
		expect(edge(chart())).toBeLessThan(W - pad)

		// An inner layout is kept as written.
		const inner =
			'<c:layout><c:manualLayout><c:layoutTarget val="inner"/><c:x val="0.1"/><c:y val="0.05"/><c:w val="0.88"/><c:h val="0.8"/></c:manualLayout></c:layout>'

		expect(centre(labelOf(chart({}, "minMax", "", inner), "1500000"))).toBeCloseTo(0.98 * W)
	})

	it("turned, reach to their own side only", () => {
		const turned = (degrees: number) =>
			chart({ text: `<c:txPr><a:bodyPr rot="${degrees * 60000}"/><a:lstStyle/><a:p><a:endParaRPr/></a:p></c:txPr>` })
		const reach = (label: Label, degrees: number) => {
			const radians = (degrees * Math.PI) / 180

			return centre(label) + ((label.w - 4) / 2) * Math.cos(radians) + (label.h / 2) * Math.sin(radians)
		}

		// Ending at its tick, a label needs next to nothing beyond it; starting there, all its width.
		expect(centre(labelOf(turned(-45), "1500000"))).toBeGreaterThan(centre(labelOf(turned(45), "1500000")) - 45)
		expect(reach(labelOf(turned(45), "1500000"), 45)).toBeLessThanOrEqual(W + 3)
		expect(reach(labelOf(turned(-45), "1500000"), 45)).toBeLessThanOrEqual(W + 0.01)
	})
})
