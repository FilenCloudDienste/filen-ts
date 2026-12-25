import { describe, expect, it } from "vitest"
import { boxStats, chartexDrawable, histogramBins, quantile, squarify } from "../core/drawingml/chart/chartex"
import { convertChart } from "../core/drawingml/chart/index"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemFloat, ItemInt, ItemKind, rgba, type DrawingText } from "../core/drawingml/displayList"
import type { PaintContext } from "../core/drawingml/fill"
import { parseXml, type XmlDocument } from "../core/xml/index"
import { budget, cpuMs } from "./timing"

const SCHEME: Readonly<Record<string, string>> = {
	tx1: "000000",
	bg1: "FFFFFF",
	accent1: "4472C4",
	accent2: "ED7D31",
	accent3: "A5A5A5",
	accent4: "FFC000",
	accent5: "5B9BD5",
	accent6: "70AD47"
}

const EMU = 9525

function context(): PaintContext {
	return { list: new DrawingList(), theme: drawingTheme(undefined, name => SCHEME[name]), images: () => undefined, effects: false }
}

function level(values: readonly (string | number)[], format: string = ""): string {
	const points = values.map((value, index) => (value === "" ? "" : `<cx:pt idx="${index}">${value}</cx:pt>`)).join("")

	return `<cx:lvl ptCount="${values.length}"${format === "" ? "" : ` formatCode="${format}"`}>${points}</cx:lvl>`
}

// One cx:data: category levels (leaf first) and values.
function data(id: number, levels: readonly (readonly string[])[], values: readonly number[], type: string = "val"): string {
	const categories =
		levels.length === 0 ? "" : `<cx:strDim type="cat"><cx:f>S!A1</cx:f>${levels.map(names => level(names)).join("")}</cx:strDim>`

	return `<cx:data id="${id}">${categories}<cx:numDim type="${type}"><cx:f>S!B1</cx:f>${level(values, "General")}</cx:numDim></cx:data>`
}

function seriesXml(layout: string, id: number, name: string, inner: string = "", attrs: string = ""): string {
	return `<cx:series layoutId="${layout}"${attrs}><cx:tx><cx:txData><cx:f>S!B1</cx:f><cx:v>${name}</cx:v></cx:txData></cx:tx>${inner}<cx:dataId val="${id}"/></cx:series>`
}

const AXES =
	'<cx:axis id="0"><cx:catScaling gapWidth="0.5"/><cx:tickLabels/></cx:axis><cx:axis id="1"><cx:valScaling/><cx:majorGridlines/><cx:tickLabels/></cx:axis>'

function part(chartData: string, series: string, extra: string = "", axes: string = AXES): XmlDocument {
	return parseXml(
		new TextEncoder().encode(
			`<?xml version="1.0" encoding="UTF-8"?><cx:chartSpace xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex"><cx:chartData>${chartData}</cx:chartData><cx:chart>${extra}<cx:plotArea><cx:plotAreaRegion>${series}</cx:plotAreaRegion>${axes}</cx:plotArea></cx:chart></cx:chartSpace>`
		)
	)
}

function convert(chartData: string, series: string, extra: string = "", axes: string = AXES) {
	const ctx = context()
	const document = part(chartData, series, extra, axes)

	return convertChart(ctx, document, 480 * EMU, 320 * EMU)
}

function texts(list: DrawingList): string[] {
	const out: string[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.TEXT) continue

		const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

		if (text.kind === "body") out.push(text.paragraphs.map(p => p.runs.map(r => r.text).join("")).join("\n"))
	}

	return out
}

interface Label extends Box {
	readonly text: string
	readonly rotation: number
	readonly anchor: string
	readonly lines: number
}

// The text bodies drawn, with their boxes.
function labels(list: DrawingList): Label[] {
	const out: Label[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.TEXT) continue

		const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

		if (text.kind !== "body") continue

		out.push({
			text: text.paragraphs.map(p => p.runs.map(r => r.text).join("")).join(" "),
			rotation: text.body.rotation,
			anchor: text.body.anchor,
			lines: text.paragraphs.length,
			x: list.itemFloat(item, ItemFloat.X),
			y: list.itemFloat(item, ItemFloat.Y),
			w: list.itemFloat(item, ItemFloat.WIDTH),
			h: list.itemFloat(item, ItemFloat.HEIGHT)
		})
	}

	return out
}

// The extent of a label's box as turned about its centre.
function turned(label: Label): Box {
	const angle = (label.rotation * Math.PI) / 180
	const w = Math.abs(Math.cos(angle)) * label.w + Math.abs(Math.sin(angle)) * label.h
	const h = Math.abs(Math.sin(angle)) * label.w + Math.abs(Math.cos(angle)) * label.h

	return { x: label.x + (label.w - w) / 2, y: label.y + (label.h - h) / 2, w, h }
}

// The smallest and largest y of every path point after the chart area's.
function pathRange(list: DrawingList): { top: number; bottom: number } {
	let top = Infinity
	let bottom = -Infinity

	for (let k = list.itemInt(1, ItemInt.FIRST_COORD) + 1; k < list.coordCount; k += 2) {
		top = Math.min(top, list.coords[k] ?? 0)
		bottom = Math.max(bottom, list.coords[k] ?? 0)
	}

	return { top, bottom }
}

// The smallest and largest y of one path's points.
function pathExtent(list: DrawingList, item: number): { top: number; bottom: number } {
	const first = list.itemInt(item, ItemInt.FIRST_COORD)
	const next = item + 1 < list.itemCount ? list.itemInt(item + 1, ItemInt.FIRST_COORD) : list.coordCount
	const ys = Array.from({ length: (next - first) >> 1 }, (_, k) => list.coords[first + k * 2 + 1] ?? 0)

	return { top: Math.min(...ys), bottom: Math.max(...ys) }
}

function lastPath(list: DrawingList): number {
	let item = list.itemCount - 1

	while (list.kind(item) !== ItemKind.PATH) item--

	return item
}

function overlap(a: Box, b: Box): boolean {
	return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

interface Box {
	readonly x: number
	readonly y: number
	readonly w: number
	readonly h: number
}

// Boxes of the path items filled with `color`.
function filled(list: DrawingList, color: number): Box[] {
	const out: Box[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.PATH) continue

		const paint = list.paints[list.itemInt(item, ItemInt.FILL)]

		if (paint?.kind !== "solid" || paint.color !== color) continue

		out.push({
			x: list.itemFloat(item, ItemFloat.X),
			y: list.itemFloat(item, ItemFloat.Y),
			w: list.itemFloat(item, ItemFloat.WIDTH),
			h: list.itemFloat(item, ItemFloat.HEIGHT)
		})
	}

	return out
}

const BLUE = rgba("4472C4")
const ORANGE = rgba("ED7D31")
const GRAY = rgba("A5A5A5")

describe("chartexDrawable", () => {
	it("draws a visible series of a drawn layout, not region maps, hidden or Pareto-only series, or c:chartSpace", () => {
		const values = data(0, [["A", "B"]], [1, 2])

		expect(chartexDrawable(part(values, seriesXml("waterfall", 0, "S")))).toBe(true)
		expect(chartexDrawable(part(values, seriesXml("regionMap", 0, "S")))).toBe(false)
		expect(chartexDrawable(part(values, seriesXml("treemap", 0, "S", "", ' hidden="1"')))).toBe(false)
		expect(chartexDrawable(part(values, seriesXml("paretoLine", 0, "S")))).toBe(false)
		expect(chartexDrawable(part(values, ""))).toBe(false)
		expect(
			chartexDrawable(
				parseXml(new TextEncoder().encode('<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>'))
			)
		).toBe(false)
	})
})

describe("chartex statistics", () => {
	it("computes quartiles as QUARTILE.EXC and QUARTILE.INC", () => {
		const sorted = Float64Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9])

		expect(quantile(sorted, 0.25, true)).toBe(2.5)
		expect(quantile(sorted, 0.75, true)).toBe(7.5)
		expect(quantile(sorted, 0.25, false)).toBe(3)
		expect(quantile(sorted, 0.75, false)).toBe(7)
		expect(quantile(sorted, 0.5, true)).toBe(5)
	})

	it("separates outliers beyond 1.5 interquartile ranges", () => {
		const stats = boxStats(Float64Array.from([1, 2, 3, 4, 5, 6, 7, 8, 100]), true)

		expect(stats).toMatchObject({ low: 1, high: 8, median: 5, outliers: [100] })
	})

	it("bins like Excel's histogram", () => {
		const values = Float64Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

		expect(
			histogramBins(values, { size: 3, count: undefined, underflow: undefined, overflow: undefined, right: true }, "General")
		).toEqual([
			{ label: "[1, 4]", count: 4 },
			{ label: "(4, 7]", count: 3 },
			{ label: "(7, 10]", count: 3 }
		])
		// <=3, (3, 5.5], (5.5, 8], >8.
		expect(histogramBins(values, { size: undefined, count: 2, underflow: 3, overflow: 8, right: true }, "General")).toEqual([
			{ label: "≤3", count: 3 },
			{ label: "(3, 5.5]", count: 2 },
			{ label: "(5.5, 8]", count: 3 },
			{ label: ">8", count: 2 }
		])
	})

	it("squarifies areas in proportion to the sizes", () => {
		const rects = squarify([6, 6, 4, 3, 2, 2, 1], { x: 0, y: 0, w: 6, h: 4 })
		const areas = rects.map(rect => rect.w * rect.h)

		areas.forEach((area, index) => expect(area).toBeCloseTo([6, 6, 4, 3, 2, 2, 1][index] ?? 0, 6))

		for (const rect of rects) {
			expect(rect.x).toBeGreaterThanOrEqual(-1e-9)
			expect(rect.y).toBeGreaterThanOrEqual(-1e-9)
			expect(rect.x + rect.w).toBeLessThanOrEqual(6 + 1e-9)
			expect(rect.y + rect.h).toBeLessThanOrEqual(4 + 1e-9)
		}
	})
})

describe("chartex charts", () => {
	it("draws a waterfall with increases, decreases and totals", () => {
		const series = seriesXml(
			"waterfall",
			0,
			"Cash",
			'<cx:dataLabels pos="outEnd"><cx:visibility seriesName="0" categoryName="0" value="1"/></cx:dataLabels><cx:layoutPr><cx:subtotals><cx:idx val="3"/></cx:subtotals></cx:layoutPr>'
		)
		const result = convert(
			data(0, [["Start", "Up", "Down", "End"]], [100, 50, -30, 120]),
			series,
			'<cx:legend pos="t" align="ctr" overlay="0"/>'
		)

		expect(result).toMatchObject({ supported: true, plots: ["waterfall"], unsupported: [] })

		const increases = filled(result.list, BLUE)
		const decreases = filled(result.list, ORANGE)
		const totals = filled(result.list, GRAY)

		// Two increases and the legend key; one decrease and its key; one total and its key.
		expect(increases).toHaveLength(3)
		expect(decreases).toHaveLength(2)
		expect(totals).toHaveLength(2)

		const [start, up] = increases
		const [down] = decreases
		const [end] = totals

		// "Up" floats on top of "Start", "Down" hangs from the running total, the total stands on zero.
		expect(up?.y ?? 0).toBeLessThan(start?.y ?? 0)
		expect((up?.y ?? 0) + (up?.h ?? 0)).toBeCloseTo(start?.y ?? 0, 2)
		expect(down?.y).toBeCloseTo(up?.y ?? 0, 2)
		expect((end?.y ?? 0) + (end?.h ?? 0)).toBeCloseTo((start?.y ?? 0) + (start?.h ?? 0), 2)
		expect(texts(result.list)).toEqual(expect.arrayContaining(["Start", "End", "100", "-30", "120", "Increase", "Decrease", "Total"]))
	})

	it("draws a funnel of centred bars", () => {
		const result = convert(
			data(0, [["Leads", "Calls", "Deals"]], [400, 200, 100]),
			seriesXml("funnel", 0, "Pipeline", '<cx:dataLabels pos="inEnd"><cx:visibility value="1"/></cx:dataLabels>'),
			"",
			'<cx:axis id="0"><cx:catScaling gapWidth="0.06"/><cx:tickLabels/></cx:axis>'
		)

		expect(result.supported).toBe(true)

		const bars = filled(result.list, BLUE)

		expect(bars).toHaveLength(3)

		const centres = bars.map(bar => bar.x + bar.w / 2)

		expect(centres[1]).toBeCloseTo(centres[0] ?? 0, 2)
		expect(centres[2]).toBeCloseTo(centres[0] ?? 0, 2)
		expect((bars[1]?.w ?? 0) / (bars[0]?.w ?? 1)).toBeCloseTo(0.5, 2)
		expect(texts(result.list)).toEqual(expect.arrayContaining(["Leads", "Deals", "400", "100"]))
	})

	it("draws a histogram from its binning", () => {
		const result = convert(
			data(0, [], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
			seriesXml(
				"clusteredColumn",
				0,
				"Ages",
				'<cx:layoutPr><cx:binning intervalClosed="r"><cx:binSize val="3"/></cx:binning></cx:layoutPr>'
			),
			"",
			'<cx:axis id="0"><cx:catScaling gapWidth="0"/><cx:tickLabels/></cx:axis><cx:axis id="1"><cx:valScaling/><cx:tickLabels/></cx:axis>'
		)

		expect(result.supported).toBe(true)

		const columns = filled(result.list, BLUE)

		expect(columns).toHaveLength(3)
		// Bins of 4, 3 and 3 values, touching (gap width 0).
		expect((columns[1]?.h ?? 0) / (columns[0]?.h ?? 1)).toBeCloseTo(0.75, 2)
		expect(columns[1]?.x).toBeCloseTo((columns[0]?.x ?? 0) + (columns[0]?.w ?? 0), 2)
		expect(texts(result.list)).toEqual(expect.arrayContaining(["[1, 4]", "(4, 7]", "(7, 10]"]))
	})

	it("draws a Pareto chart sorted largest first with its cumulative line", () => {
		const series =
			seriesXml("clusteredColumn", 0, "Count", "<cx:layoutPr><cx:aggregation/></cx:layoutPr>") +
			seriesXml("paretoLine", 0, "Cumulative", "", ' ownerIdx="0"')
		const axes = `${AXES}<cx:axis id="2"><cx:valScaling max="1" min="0"/><cx:units unit="percentage"/><cx:tickLabels/></cx:axis>`
		const result = convert(data(0, [["B", "A", "C", "A"]], [2, 5, 1, 3]), series, "", axes)

		expect(result).toMatchObject({ supported: true, plots: ["clusteredColumn", "paretoLine"], unsupported: [] })

		const columns = filled(result.list, BLUE)

		expect(columns).toHaveLength(3)
		// A (8), B (2), C (1).
		expect(columns[0]?.h).toBeGreaterThan(columns[1]?.h ?? 0)
		expect(columns[1]?.h).toBeGreaterThan(columns[2]?.h ?? 0)

		const labels = texts(result.list)

		expect(labels.indexOf("A")).toBeLessThan(labels.indexOf("B"))
		expect(labels.indexOf("B")).toBeLessThan(labels.indexOf("C"))
		expect(labels).toEqual(expect.arrayContaining(["0%", "100%"]))
	})

	it("draws a box per category and series", () => {
		const values = [1, 2, 3, 4, 5, 6, 7, 8, 100, 10, 20, 30]
		const names = ["X", "X", "X", "X", "X", "X", "X", "X", "X", "Y", "Y", "Y"]
		const result = convert(
			data(0, [names], values),
			seriesXml(
				"boxWhisker",
				0,
				"Scores",
				'<cx:layoutPr><cx:visibility meanMarker="1" outliers="1"/><cx:statistics quartileMethod="exclusive"/></cx:layoutPr>'
			)
		)

		expect(result.supported).toBe(true)
		expect(filled(result.list, BLUE).length).toBeGreaterThanOrEqual(2)
		expect(texts(result.list)).toEqual(expect.arrayContaining(["X", "Y"]))
	})

	it("draws a treemap whose areas follow the values, coloured by branch", () => {
		const leaves = ["a1", "a2", "b1"]
		const branches = ["A", "A", "B"]
		const result = convert(
			data(0, [leaves, branches], [3, 1, 4], "size"),
			seriesXml(
				"treemap",
				0,
				"Sizes",
				'<cx:dataLabels pos="inEnd"><cx:visibility categoryName="1"/></cx:dataLabels><cx:layoutPr><cx:parentLabelLayout val="overlapping"/></cx:layoutPr>'
			),
			"",
			""
		)

		expect(result.supported).toBe(true)

		const a = filled(result.list, BLUE)
		const b = filled(result.list, ORANGE)
		const area = (boxes: readonly Box[]): number => boxes.reduce((sum, box) => sum + box.w * box.h, 0)

		expect(a).toHaveLength(2)
		expect(b).toHaveLength(1)
		expect(area(a) / area(b)).toBeCloseTo(1, 4)
		expect(((a[0]?.w ?? 0) * (a[0]?.h ?? 0)) / ((a[1]?.w ?? 0) * (a[1]?.h ?? 1))).toBeCloseTo(3, 4)
		expect(texts(result.list)).toEqual(expect.arrayContaining(["a1", "b1", "A"]))
	})

	it("draws a sunburst of rings", () => {
		const result = convert(
			data(
				0,
				[
					["a1", "a2", "b1"],
					["A", "A", "B"]
				],
				[3, 1, 4],
				"size"
			),
			seriesXml("sunburst", 0, "Sizes"),
			"",
			""
		)

		expect(result.supported).toBe(true)
		// Two branches in the inner ring, three leaves in the outer.
		expect(filled(result.list, BLUE)).toHaveLength(3)
		expect(filled(result.list, ORANGE)).toHaveLength(2)
	})

	it("reports layouts it does not draw", () => {
		expect(convert(data(0, [["FR"]], [1]), seriesXml("regionMap", 0, "Map"), "", "")).toMatchObject({
			supported: false,
			plots: ["regionMap"],
			unsupported: ["chartex:regionMap"]
		})
	})

	const LEGEND = '<cx:legend pos="t" align="ctr" overlay="0"/>'
	const NAMES = '<cx:dataLabels pos="inEnd"><cx:visibility categoryName="1"/></cx:dataLabels>'

	// Only the legend's names are drawn.
	const UNNAMED = '<cx:layoutPr><cx:parentLabelLayout val="none"/></cx:layoutPr>'

	it.each(["treemap", "sunburst"])("draws a %s with a legend when an outer category cell is blank", layout => {
		const chartData = data(
			0,
			[
				["a1", "a2", "b1"],
				["", "", "B"]
			],
			[1, 2, 3],
			"size"
		)
		const result = convert(chartData, seriesXml(layout, 0, "Sizes", UNNAMED), LEGEND, "")

		expect(result.supported).toBe(true)
		expect(texts(result.list)).toEqual(["a1", "a2", "B"])
	})

	it.each(["waterfall", "funnel", "clusteredColumn"])("leaves a blank %s category blank, numbering those without any names", layout => {
		const blank = texts(convert(data(0, [["A", "", "C"]], [70, 80, 90]), seriesXml(layout, 0, "S"), "", AXES).list)
		const unnamed = texts(convert(data(0, [["", "", ""]], [70, 80, 90]), seriesXml(layout, 0, "S"), "", AXES).list)

		expect(blank).toEqual(expect.arrayContaining(["A", "C"]))
		expect(blank).not.toContain("2")
		expect(unnamed).toEqual(expect.arrayContaining(["1", "2", "3"]))
	})

	it.each(["treemap", "sunburst"])("reads a blank parent of a %s as the one above it", layout => {
		// Microsoft's sunburst example: each quarter and month is written on its first row only.
		const weeks = ["", "Week 1", "Week 2", "Week 3", "Week 4", "", "", "", ""]
		const months = ["Jan", "Feb", "", "", "", "Mar", "Apr", "May", "Jun"]
		const quarters = ["1st", "", "", "", "", "", "2nd", "", ""]
		const values = [3.5, 1.2, 0.8, 0.6, 0.5, 1.7, 1.1, 0.8, 0.3]
		const sparse = convert(data(0, [weeks, months, quarters], values, "size"), seriesXml(layout, 0, "Sales", NAMES), LEGEND, "")
		const full = convert(
			data(
				0,
				[
					weeks,
					["Jan", "Feb", "Feb", "Feb", "Feb", "Mar", "Apr", "May", "Jun"],
					["1st", "1st", "1st", "1st", "1st", "1st", "2nd", "2nd", "2nd"]
				],
				values,
				"size"
			),
			seriesXml(layout, 0, "Sales", NAMES),
			LEGEND,
			""
		)

		expect(labels(sparse.list)).toEqual(labels(full.list))
		expect(filled(sparse.list, BLUE)).toEqual(filled(full.list, BLUE))
		expect(filled(sparse.list, ORANGE)).toEqual(filled(full.list, ORANGE))
		expect(filled(sparse.list, GRAY)).toEqual([])
	})

	it("takes a parent from a row without a value, and none from another branch", () => {
		// A and B are header rows; c has no middle level of its own and must not take A's.
		const result = convert(
			data(
				0,
				[
					["", "a", "", "c"],
					["", "M", "", ""],
					["A", "", "B", ""]
				],
				[0, 1, 0, 1],
				"size"
			),
			seriesXml("sunburst", 0, "S"),
			LEGEND,
			""
		)

		expect(texts(result.list)).toEqual(["A", "B"])
		// A, M, a and A's key; B, c and B's key.
		expect(filled(result.list, BLUE)).toHaveLength(4)
		expect(filled(result.list, ORANGE)).toHaveLength(3)
	})

	it.each(["treemap", "sunburst"])("keeps a %s clear of a legend that names a row without a parent", layout => {
		const { list } = convert(
			data(
				0,
				[
					["A long orphan name", "b", "c"],
					["", "P", "Q"]
				],
				[1, 2, 3],
				"size"
			),
			seriesXml(layout, 0, "Sizes", UNNAMED),
			'<cx:legend pos="r" align="ctr" overlay="0"/>',
			""
		)
		const names = labels(list)
		const left = Math.min(...names.map(label => label.x))
		const cells = [BLUE, ORANGE, GRAY].flatMap(color => filled(list, color).filter(box => box.w > 20))

		expect(names.map(label => label.text)).toEqual(["A long orphan name", "P", "Q"])
		expect(cells.length).toBeGreaterThan(2)
		expect(Math.max(...cells.map(box => box.x + box.w))).toBeLessThan(left)
	})

	it.each(["treemap", "sunburst"])("leaves a %s with many branches about half the chart beside its legend", layout => {
		const names = Array.from({ length: 64 }, (_, k) => `Category ${k}`)
		const height = (legend: string): number => {
			const { list } = convert(
				data(
					0,
					[names],
					[...names.keys()].map(() => 1),
					"size"
				),
				seriesXml(layout, 0, "S"),
				legend,
				""
			)
			// The branches come before the legend, each a path of its own.
			const cells = Array.from({ length: names.length }, (_, k) => k + 1).map(item => pathExtent(list, item))

			return Math.max(...cells.map(cell => cell.bottom)) - Math.min(...cells.map(cell => cell.top))
		}
		const alone = height("")

		for (const side of ["t", "b"]) expect(height(`<cx:legend pos="${side}"/>`)).toBeGreaterThan(alone * 0.4)
	})

	it.each(["treemap", "sunburst"])("colours and lists a %s's branches in data order, whatever their size", layout => {
		const result = convert(
			data(
				0,
				[
					["coffee", "tea", "soup", "salad"],
					["Breakfast", "Breakfast", "Lunch", "Lunch"]
				],
				[20, 9, 16, 70],
				"size"
			),
			seriesXml(layout, 0, "Sizes", UNNAMED),
			LEGEND,
			""
		)
		const largest = (color: number): number => Math.max(...filled(result.list, color).map(box => box.w * box.h))

		expect(texts(result.list)).toEqual(["Breakfast", "Lunch"])

		if (layout === "treemap") expect(largest(ORANGE)).toBeGreaterThan(largest(BLUE))

		// The first key is the first branch's.
		expect(filled(result.list, BLUE).at(-1)?.x).toBeLessThan(filled(result.list, ORANGE).at(-1)?.x ?? 0)
	})

	it.each([
		["waterfall", 3],
		["funnel", 3],
		["clusteredColumn", 3],
		["treemap", 1],
		["sunburst", 1]
	])("leaves a point of a %s set to no fill unpainted", (layout, blue) => {
		const point = (fill: string): number => {
			const spPr = fill === "" ? "" : `<cx:dataPt idx="0"><cx:spPr>${fill}</cx:spPr></cx:dataPt>`

			return filled(convert(data(0, [["a", "b", "c"]], [3, 2, 1]), seriesXml(layout, 0, "S", spPr), "", AXES).list, BLUE).length
		}

		expect(point("")).toBe(blue)
		expect(point("<a:noFill/>")).toBe(blue - 1)
		expect(point('<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>')).toBe(blue - 1)
		expect(point('<a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>')).toBe(blue)
		// A fill that cannot be read keeps the series' paint.
		expect(point("<a:gradFill/>")).toBe(blue)
	})

	it("keeps leaf names clear of the branch names over them", () => {
		const leaves = Array.from({ length: 120 }, (_, k) => `leaf ${k}`)
		const groups = leaves.map((_, k) => (k % 3 === 0 ? `group ${k % 5}` : ""))
		const branches = leaves.map((_, k) => `Branch number ${Math.floor(k / 24)}`)
		const values = leaves.map((_, k) => 1 + ((k * 7) % 12))
		const draw = (layout: string): Label[] =>
			labels(
				convert(
					data(0, [leaves, groups, branches], values, "size"),
					seriesXml("treemap", 0, "S", `${NAMES}<cx:layoutPr><cx:parentLabelLayout val="${layout}"/></cx:layoutPr>`),
					"",
					""
				).list
			)
		const drawn = draw("overlapping")
		const names = drawn.filter(label => label.text.startsWith("Branch"))
		const cells = drawn.filter(label => label.text.startsWith("leaf"))

		expect(names).toHaveLength(5)
		expect(cells.length).toBeGreaterThan(20)
		expect(cells.every(label => label.anchor === "b")).toBe(true)

		for (const name of names) {
			const text: Box = { ...name, w: name.text.length * 14 * (96 / 72) * 0.6 }

			// Of its own branch: names may run past a narrow one.
			for (const cell of cells) if (cell.x >= name.x && cell.x < name.x + name.w) expect(overlap(cell, text)).toBe(false)
		}

		// Without branch names over them, no leaf name gives way.
		expect(draw("none").filter(label => label.text.startsWith("leaf")).length).toBeGreaterThan(cells.length)
	})

	it("draws the cumulative line of a Pareto chart after a hidden pair", () => {
		const series =
			seriesXml("clusteredColumn", 0, "First", "", ' hidden="1"') +
			seriesXml("paretoLine", 0, "First total", "", ' ownerIdx="0" hidden="1"') +
			seriesXml("clusteredColumn", 0, "Count") +
			seriesXml("paretoLine", 0, "Cumulative", "", ' ownerIdx="2"')
		const drawn = texts(convert(data(0, [["B", "A"]], [2, 8]), series).list)

		expect(drawn).toEqual(expect.arrayContaining(["0%", "100%"]))
		expect(drawn.indexOf("A")).toBeLessThan(drawn.indexOf("B"))
	})

	const bounded = (bounds: string): string =>
		`<cx:axis id="0"><cx:catScaling gapWidth="0.5"/><cx:tickLabels/></cx:axis><cx:axis id="1"><cx:valScaling ${bounds}/><cx:tickLabels/></cx:axis>`
	const VALUES = '<cx:dataLabels pos="outEnd"><cx:visibility value="1"/></cx:dataLabels>'

	it("cuts a waterfall's bars at the value axis bounds", () => {
		const chartData = data(0, [["Start", "Up", "Down", "Low", "Same", "End"]], [100, 50, -30, -110, 0, 120])
		const series = seriesXml(
			"waterfall",
			0,
			"Cash",
			`${VALUES}<cx:layoutPr><cx:subtotals><cx:idx val="5"/></cx:subtotals></cx:layoutPr>`
		)
		const { list } = convert(chartData, series, "", bounded('min="90"'))
		const { top, bottom } = pathRange(list)
		const [start, up] = filled(list, BLUE)

		expect(top).toBeGreaterThan(0)
		expect(bottom).toBeLessThan(300)
		expect((start?.y ?? 0) + (start?.h ?? 0)).toBeCloseTo(bottom, 2)
		expect((up?.y ?? 0) + (up?.h ?? 0)).toBeCloseTo(start?.y ?? 0, 2)
		// "Same" stands at 10, below the axis: neither bar nor label. A zero change on the axis keeps its sliver.
		expect(filled(list, BLUE)).toHaveLength(2)
		expect(texts(list)).toContain("-110")

		const named = (text: string): Box | undefined => labels(list).find(label => label.text === text)

		// The label of a bar cut at the axis stays off the category names.
		expect(overlap(named("-110")!, named("Low")!)).toBe(false)
		expect(texts(list)).not.toContain("0")
		expect(filled(convert(chartData, series, "", bounded("")).list, BLUE)).toHaveLength(3)
	})

	it("cuts columns at the value axis bounds and names no value past them", () => {
		const { list } = convert(
			data(0, [["A", "B", "C"]], [950, 20, 1200]),
			seriesXml("clusteredColumn", 0, "S", VALUES),
			"",
			bounded('min="900" max="1050" majorUnit="100"')
		)
		const { top, bottom } = pathRange(list)
		const columns = filled(list, BLUE)

		expect(columns).toHaveLength(2)
		expect(columns[1]?.y).toBeCloseTo(top, 2)
		expect((columns[1]?.y ?? 0) + (columns[1]?.h ?? 0)).toBeCloseTo(bottom, 2)
		expect(columns[1]?.h).toBeCloseTo((columns[0]?.h ?? 0) * 3, 1)
		expect(texts(list)).toEqual(["900", "1000", "A", "B", "C", "950", "1200"])
	})

	it("cuts boxes at the value axis bounds and leaves out marks past them", () => {
		const names = [..."XXXXXXXXXYYYYY"]
		const values = [1, 2, 3, 4, 5, 6, 7, 8, 100, 20, 21, 22, 23, 24]
		const series = seriesXml(
			"boxWhisker",
			0,
			"S",
			'<cx:layoutPr><cx:visibility meanLine="1" meanMarker="1" outliers="1"/><cx:statistics quartileMethod="exclusive"/></cx:layoutPr>'
		)
		const free = convert(data(0, [names], values), series).list
		const { list } = convert(data(0, [names], values), series, "", bounded('min="4" max="8"'))
		const { top, bottom } = pathRange(list)
		const boxes = filled(list, BLUE)

		// Quartiles 2.5 to 7.5 show from 4; the box over 20 to 24 is past the axis.
		expect(boxes).toHaveLength(1)
		expect(boxes[0]?.h).toBeCloseTo((bottom - top) * (3.5 / 4), 1)
		expect((boxes[0]?.y ?? 0) + (boxes[0]?.h ?? 0)).toBeCloseTo(bottom, 2)
		expect(filled(free, BLUE)).toHaveLength(2)
		// The means, 15.1 and 22, are both past it: no marker and no line.
		expect(list.itemCount).toBeLessThan(free.itemCount)
	})

	it("cuts the line through the means where it leaves the axis", () => {
		const names = [..."XXXYYYZZZ"]
		const values = [1, 2, 3, 11, 12, 13, 1, 2, 3]
		const { list } = convert(
			data(0, [names], values),
			seriesXml("boxWhisker", 0, "S", '<cx:layoutPr><cx:visibility meanLine="1" meanMarker="0"/></cx:layoutPr>'),
			"",
			bounded('min="0" max="7"')
		)
		// The last path: from the first mean up to halfway, and from halfway down to the last.
		const points = [...list.coords.subarray(list.itemInt(lastPath(list), ItemInt.FIRST_COORD), list.coordCount)]
		const [x0 = 0, y0 = 0, x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] = points
		const { top, bottom } = pathRange(list)

		expect(points).toHaveLength(8)
		expect(y0).toBeCloseTo(bottom - ((bottom - top) * 2) / 7, 1)
		expect(y3).toBeCloseTo(y0, 2)
		expect([y1, y2]).toEqual([expect.closeTo(top, 2), expect.closeTo(top, 2)])
		expect(x1).toBeCloseTo(x0 + (x3 - x0) / 4, 1)
		expect(x2).toBeCloseTo(x3 - (x3 - x0) / 4, 1)
	})

	// Labels at or below the plot's bottom: the category names.
	const below = (list: DrawingList): Label[] => labels(list).filter(label => label.anchor === "t" || label.rotation !== 0)
	const clear = (drawn: readonly Label[]): void => {
		for (const label of drawn) {
			const box = turned(label)

			expect(box.x).toBeGreaterThanOrEqual(0)
			expect(box.y + box.h).toBeLessThanOrEqual(320)
			expect(label.text).not.toBe("")
		}

		// Parallel, a line height apart across their direction.
		for (let k = 1; k < drawn.length; k++) {
			const a = turned(drawn[k - 1] ?? drawn[0]!)
			const b = turned(drawn[k] ?? drawn[0]!)

			expect(((b.x + b.w - a.x - a.w) * Math.SQRT1_2) / (drawn[k]?.h ?? 1)).toBeGreaterThan(0.99)
		}
	}

	it("turns and thins crowded category labels within the chart", () => {
		// Sums of uniform values: 28 automatic bins or so, named by long edges.
		let seed = 1
		const random = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647
		const values = Array.from({ length: 2000 }, () => 50 + 10 * (Array.from({ length: 12 }, random).reduce((a, b) => a + b, 0) - 6))
		const bins = seriesXml("clusteredColumn", 0, "S", "<cx:layoutPr><cx:binning/></cx:layoutPr>")
		const histogram = convert(data(0, [], values), bins).list
		const days = Array.from({ length: 40 }, (_, k) => `2026-01-${String(k + 1).padStart(2, "0")}`)
		const waterfall = convert(
			data(
				0,
				[days],
				days.map(() => 1)
			),
			seriesXml("waterfall", 0, "S")
		).list

		for (const list of [histogram, waterfall]) {
			const drawn = below(list)

			expect(drawn.length).toBeGreaterThan(5)
			expect(drawn.every(label => label.rotation === -45)).toBe(true)
			clear(drawn)
			// The plot keeps over half of the chart.
			expect(pathRange(list).bottom).toBeGreaterThan(160)
		}

		expect(below(histogram).length).toBeLessThan(filled(histogram, BLUE).length)
		// Not one name is cut.
		expect(below(waterfall).every(label => days.includes(label.text))).toBe(true)
		expect(below(histogram).every(label => label.text.endsWith("]"))).toBe(true)
	})

	it.each([
		["a histogram", 1000],
		["columns", 4000]
	])("keeps the labels of %s with more bands than pixels apart", (kind, count) => {
		const values = Array.from({ length: count }, (_, k) => k)
		const { list } =
			kind === "columns"
				? convert(data(0, [values.map(k => `Item ${k}`)], values), seriesXml("clusteredColumn", 0, "S"))
				: convert(
						data(0, [], values),
						seriesXml("clusteredColumn", 0, "S", '<cx:layoutPr><cx:binning><cx:binSize val="1"/></cx:binning></cx:layoutPr>')
					)
		const drawn = below(list)

		expect(filled(list, BLUE).length).toBeGreaterThan(900)
		expect(drawn.length).toBeGreaterThan(5)
		clear(drawn)
	})

	it("cuts long category labels short instead of leaving the chart", () => {
		const names = Array.from({ length: 12 }, (_, k) => `${"Extraordinarily".repeat(6)}${k}`)
		const drawn = below(
			convert(
				data(
					0,
					[names],
					names.map(() => 1)
				),
				seriesXml("waterfall", 0, "S")
			).list
		)

		expect(drawn).toHaveLength(12)
		expect(drawn.every(label => label.text.endsWith("…"))).toBe(true)
		clear(drawn)
	})

	it("breaks category labels at spaces while their words fit, in as many lines as reserved", () => {
		const names = ["Beginning balance", "Product sales", "Service fees", "Operating costs", "Ending balance"]
		const { list } = convert(data(0, [names], [1, 1, 1, 1, 1]), seriesXml("waterfall", 0, "S"))
		const drawn = below(list)

		expect(drawn.map(label => label.text)).toEqual(names)
		expect(drawn.map(label => label.lines)).toEqual([2, 1, 1, 2, 2])
		expect(drawn.every(label => label.rotation === 0 && label.y + label.h <= 320)).toBe(true)
	})

	it("fits category labels by the width of their typeface", () => {
		const drawn = (font: string, names: readonly string[]): Label[] =>
			below(
				convert(
					data(
						0,
						[names],
						names.map(() => 1)
					),
					seriesXml("waterfall", 0, "S"),
					"",
					AXES.replace(
						"<cx:tickLabels/>",
						`<cx:tickLabels/><cx:txPr><a:bodyPr/><a:p><a:pPr><a:defRPr sz="1000"><a:latin typeface="${font}"/></a:defRPr></a:pPr></a:p></cx:txPr>`
					)
				).list
			)
		const names = ["Net income 2024", "Net income 2025", "Net income 2026", "Net income 2027"]
		const verdana = drawn("Verdana", names)

		// About 117 px wide in bands of about 108 px, against 94 px.
		expect(verdana.map(label => label.lines)).toEqual([2, 2, 2, 2])
		expect(verdana.map(label => label.text)).toEqual(names)
		expect(drawn("Calibri", names).map(label => label.lines)).toEqual([1, 1, 1, 1])

		// Turned names are boxed, and kept inside the chart, by the same width.
		const crowded = Array.from({ length: 40 }, (_, k) => `Department ${k + 100}`)
		const wide = drawn("Verdana", crowded)

		expect(wide.every(label => label.rotation === -45 && crowded.includes(label.text))).toBe(true)
		expect((wide[0]?.w ?? 0) / (drawn("Calibri", crowded)[0]?.w ?? 1)).toBeGreaterThan(1.2)
		clear(wide)
	})

	it("writes a crowded category name with a line break in one line when turned", () => {
		const names = Array.from({ length: 30 }, (_, k) => `Region${k}\n2020`)
		const values = names.map(() => 1)
		const { list } = convert(data(0, [names], values), seriesXml("waterfall", 0, "S"))
		const paragraphs = list.texts.flatMap(text => (text.kind === "body" && text.body.rotation !== 0 ? text.paragraphs : []))
		const drawn = below(list)

		expect(drawn.length).toBeGreaterThan(5)
		expect(drawn.every(label => /^Region\d+ 2020$/.test(label.text))).toBe(true)
		expect(paragraphs.every(paragraph => paragraph.runs.every(run => !run.lineBreak))).toBe(true)
		clear(drawn)
	})

	it("cuts a category name of many short lines rather than the plot", () => {
		const tall = Array.from({ length: 21 }, (_, k) => `L${k}`).join("\n")
		const { list } = convert(data(0, [[tall, "B", "C"]], [1, 2, 3]), seriesXml("clusteredColumn", 0, "S"))
		const { top, bottom } = pathRange(list)
		const name = below(list).find(label => label.text.startsWith("L0"))

		expect(bottom - top).toBeGreaterThan(140)
		expect(name?.text).toMatch(/^L0 L1 .*…$/)
		expect((name?.y ?? 0) + (name?.h ?? 0)).toBeLessThanOrEqual(320)
	})

	it("bins a large histogram within budget", () => {
		const values = Array.from({ length: 200000 }, (_, k) => (k * 7919) % 1000)
		const document = part(data(0, [], values), seriesXml("clusteredColumn", 0, "Big", "<cx:layoutPr><cx:binning/></cx:layoutPr>"))
		const start = cpuMs()
		const result = convertChart(context(), document, 480 * EMU, 320 * EMU)

		expect(result.supported).toBe(true)
		expect(cpuMs() - start).toBeLessThan(budget(1500))
		expect(result.list.itemCount).toBeLessThan(2000)
	})

	it("allocates nothing for a declared ptCount without points and caps the categories drawn", () => {
		const empty =
			'<cx:data id="0"><cx:strDim type="cat"><cx:lvl ptCount="1048576"/></cx:strDim><cx:numDim type="val"><cx:lvl ptCount="1048576"/></cx:numDim></cx:data>'
		const blank = convert(empty, seriesXml("waterfall", 0, "Empty"))

		expect(blank.supported).toBe(true)
		expect(blank.list.itemCount).toBeLessThan(50)

		// One written point under a huge ptCount: the tail of blank categories is bounded, and so is the drawing.
		const sparse =
			'<cx:data id="0"><cx:strDim type="cat"><cx:lvl ptCount="1048576"><cx:pt idx="0">A</cx:pt></cx:lvl></cx:strDim><cx:numDim type="val"><cx:lvl ptCount="1048576"><cx:pt idx="0">1</cx:pt></cx:lvl></cx:numDim></cx:data>'
		const start = cpuMs()
		const drawn = convert(sparse, seriesXml("waterfall", 0, "Sparse"))

		expect(drawn.supported).toBe(true)
		expect(drawn.list.itemCount).toBeLessThan(3 * 4096 + 50)
		expect(cpuMs() - start).toBeLessThan(budget(1500))
	})

	it("reads only the cx:data a drawn series names", () => {
		let chartData = data(0, [["A", "B"]], [1, 2])

		for (let id = 1; id <= 500; id++)
			chartData += `<cx:data id="${id}"><cx:numDim type="val"><cx:lvl ptCount="1048576"><cx:pt idx="262143">1</cx:pt></cx:lvl></cx:numDim></cx:data>`

		const start = cpuMs()
		const result = convert(chartData, seriesXml("funnel", 0, "Used"))

		expect(result.supported).toBe(true)
		expect(texts(result.list)).toEqual(expect.arrayContaining(["A", "B"]))
		expect(cpuMs() - start).toBeLessThan(budget(1000))
	})
})
