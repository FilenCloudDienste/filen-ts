import { describe, expect, it } from "vitest"
import { convertChart } from "../core/drawingml/chart/index"
import { secondPlotPoints } from "../core/drawingml/chart/ofPie"
import { trendFit, trendLabel } from "../core/drawingml/chart/trend"
import { drawingTheme } from "../core/drawingml/color"
import {
	DrawingList,
	ItemFloat,
	ItemInt,
	ItemKind,
	PathCommand,
	rgba,
	type DrawingText,
	type TextParagraph
} from "../core/drawingml/displayList"
import type { PaintContext } from "../core/drawingml/fill"
import { drawingReader } from "../core/drawingml/reader"
import { DEFAULT_TEXT } from "../core/drawingml/text"
import { parseXml } from "../core/xml/index"

// Up-down bars (c:upDownBars), trendline equation and R² labels, bar-of-pie and pie-of-pie (c:ofPieChart) and the
// data table under the plot (c:dTable).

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
const NS =
	'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'

function convert(plotArea: string, width: number = 480) {
	const context: PaintContext = {
		list: new DrawingList(),
		theme: drawingTheme(undefined, name => SCHEME[name]),
		images: () => undefined,
		effects: false
	}
	const part = `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${NS}><c:chart><c:plotArea><c:layout/>${plotArea}</c:plotArea></c:chart></c:chartSpace>`

	return convertChart(context, parseXml(new TextEncoder().encode(part)), width * EMU, 320 * EMU)
}

function numbers(values: readonly (number | null)[]): string {
	const points = values.map((value, index) => (value === null ? "" : `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`)).join("")

	return `<c:numRef><c:f>S!A1</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${points}</c:numCache></c:numRef>`
}

function strings(values: readonly string[]): string {
	return `<c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="${values.length}"/>${values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("")}</c:strCache></c:strRef>`
}

function series(
	index: number,
	name: string,
	values: readonly (number | null)[],
	categories: readonly string[],
	extra: string = ""
): string {
	return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx>${strings([name])}</c:tx>${extra}<c:cat>${strings(categories)}</c:cat><c:val>${numbers(values)}</c:val></c:ser>`
}

const AXES =
	'<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/><c:crosses val="autoZero"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="1"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>'

const CATS = ["A", "B", "C"]

function solidFill(color: string): string {
	return `<c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></c:spPr>`
}

function paths(list: DrawingList): number[] {
	const out: number[] = []

	for (let item = 0; item < list.itemCount; item++) if (list.kind(item) === ItemKind.PATH) out.push(item)

	return out
}

function filledWith(list: DrawingList, color: number): number[] {
	return paths(list).filter(item => {
		const paint = list.paints[list.itemInt(item, ItemInt.FILL)]

		return paint?.kind === "solid" && paint.color === color
	})
}

function strokedWith(list: DrawingList, color: number): number[] {
	return paths(list).filter(item => {
		const stroke = list.strokes[list.itemInt(item, ItemInt.STROKE)]
		const paint = stroke === undefined ? undefined : list.paints[stroke.paint]

		return paint?.kind === "solid" && paint.color === color
	})
}

function bodies(list: DrawingList): (readonly TextParagraph[])[] {
	const out: (readonly TextParagraph[])[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.TEXT) continue

		const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

		if (text.kind === "body") out.push(text.paragraphs)
	}

	return out
}

function texts(list: DrawingList): string[] {
	return bodies(list).map(paragraphs => paragraphs.map(p => p.runs.map(r => r.text).join("")).join("\n"))
}

// The horizontal extent of each text item showing `label`.
function textSpans(list: DrawingList, label: string): [number, number][] {
	const out: [number, number][] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.TEXT) continue

		const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

		if (text.kind === "body" && text.paragraphs.map(p => p.runs.map(r => r.text).join("")).join("\n") === label) {
			const x = list.itemFloat(item, ItemFloat.X)

			out.push([x, x + list.itemFloat(item, ItemFloat.WIDTH)])
		}
	}

	return out
}

// The horizontal centre of each text item showing `label`.
function textCentres(list: DrawingList, label: string): number[] {
	return textSpans(list, label).map(([from, to]) => (from + to) / 2)
}

// The vertical extent of a path item's on-curve points (a curve's control points lie off it).
function yExtent(list: DrawingList, item: number): [number, number] {
	const first = list.itemInt(item, ItemInt.FIRST_COMMAND)
	let coord = list.itemInt(item, ItemInt.FIRST_COORD)
	let low = Infinity
	let high = -Infinity

	for (let k = first; k < first + list.itemInt(item, ItemInt.COMMAND_COUNT); k++) {
		const command = list.commands[k]
		const size = command === 0 || command === 1 ? 2 : command === 2 ? 6 : 0

		if (size > 0) {
			const y = list.coords[coord + size - 1] ?? 0

			low = Math.min(low, y)
			high = Math.max(high, y)
		}

		coord += size
	}

	return [low, high]
}

// The moveTo-started subpaths of a path item, as their first points.
function starts(list: DrawingList, item: number): number[][] {
	const first = list.itemInt(item, ItemInt.FIRST_COMMAND)
	const count = list.itemInt(item, ItemInt.COMMAND_COUNT)
	let coord = list.itemInt(item, ItemInt.FIRST_COORD)
	const out: number[][] = []

	for (let k = first; k < first + count; k++) {
		const command = list.commands[k]

		if (command === 0) out.push([list.coords[coord] ?? 0, list.coords[coord + 1] ?? 0])
		// moveTo and lineTo take one point, cubicTo three, close none.
		coord += command === 0 || command === 1 ? 2 : command === 2 ? 6 : 0
	}

	return out
}

describe("up-down bars", () => {
	const GREEN = "00B050"
	const RED = "C00000"
	const ohlc = (bars: string) =>
		`<c:stockChart>${series(0, "Open", [2, 5, 4], CATS)}${series(1, "High", [6, 7, 6], CATS)}${series(2, "Low", [1, 2, 3], CATS)}${series(3, "Close", [4, 3, 5], CATS)}` +
		`<c:hiLowLines><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="98002E"/></a:solidFill></a:ln></c:spPr></c:hiLowLines>${bars}<c:axId val="1"/><c:axId val="2"/></c:stockChart>${AXES}`

	it("draws a bar from the first series to the last per category, up and down bars in their own fills over the high-low lines", () => {
		const result = convert(
			ohlc(
				`<c:upDownBars><c:gapWidth val="150"/><c:upBars>${solidFill(GREEN)}</c:upBars><c:downBars>${solidFill(RED)}</c:downBars></c:upDownBars>`
			)
		)
		const up = filledWith(result.list, rgba(GREEN))
		const down = filledWith(result.list, rgba(RED))
		const highLow = strokedWith(result.list, rgba("98002E"))

		expect(result.unsupported).toEqual([])
		expect(up).toHaveLength(1)
		expect(down).toHaveLength(1)
		// A rectangle (moveTo, three lineTo, close) per rising category (A, C) and per falling one (B).
		expect(result.list.itemInt(up[0] ?? -1, ItemInt.COMMAND_COUNT)).toBe(10)
		expect(result.list.itemInt(down[0] ?? -1, ItemInt.COMMAND_COUNT)).toBe(5)
		expect(highLow[0] ?? Infinity).toBeLessThan(up[0] ?? -1)
	})

	it("stacks line series the same with and without up-down bars", () => {
		const stacked = (bars: string) =>
			convert(
				`<c:lineChart><c:grouping val="stacked"/>${series(0, "P", [1, 2, 3], CATS, solidFill("112233"))}${series(1, "Q", [3, 1, 2], CATS, solidFill("445566"))}${bars}<c:axId val="1"/><c:axId val="2"/></c:lineChart>${AXES}`
			)
		const line = (result: ReturnType<typeof convert>, color: string): number[][] =>
			strokedWith(result.list, rgba(color)).flatMap(item => starts(result.list, item))
		const plain = stacked("")
		const barred = stacked("<c:upDownBars/>")

		expect(line(barred, "445566")).toEqual(line(plain, "445566"))
		expect(line(barred, "112233")).toEqual(line(plain, "112233"))
		// Q stacks on P: every second-series bar spans P's value alone, all rising.
		expect(filledWith(barred.list, rgba("595959"))).toHaveLength(0)
	})

	it("draws Office's default up-down bars when unstyled", () => {
		const result = convert(ohlc("<c:upDownBars/>"))

		// Up bars in the background colour, past the chart area's fill; down bars dark.
		expect(filledWith(result.list, rgba("FFFFFF")).length).toBeGreaterThan(1)
		expect(filledWith(result.list, rgba("595959"))).toHaveLength(1)
		expect(result.unsupported).toEqual([])
	})
})

describe("trendline labels", () => {
	const line = (values: readonly number[], trend: string) =>
		`<c:lineChart><c:grouping val="standard"/>${series(
			0,
			"S",
			values,
			values.map((_, k) => `C${k}`),
			trend
		)}<c:marker val="1"/><c:axId val="1"/><c:axId val="2"/></c:lineChart>${AXES}`

	it("shows a linear trendline's equation and R²", () => {
		const result = convert(
			line(
				[3, 5, 7],
				'<c:trendline><c:trendlineType val="linear"/><c:dispRSqr val="1"/><c:dispEq val="1"/><c:trendlineLbl/></c:trendline>'
			)
		)

		expect(result.unsupported).toEqual([])
		expect(texts(result.list)).toContain("y = 2x + 1\nR² = 1")
	})

	it("shows only what c:dispEq and c:dispRSqr ask for", () => {
		const r2 = convert(
			line([1, 3, 2, 4], '<c:trendline><c:trendlineType val="linear"/><c:dispRSqr val="1"/><c:dispEq val="0"/></c:trendline>')
		)
		const none = convert(
			line([1, 3, 2, 4], '<c:trendline><c:trendlineType val="linear"/><c:dispRSqr val="0"/><c:dispEq val="0"/></c:trendline>')
		)

		expect(texts(r2.list)).toContain("R² = 0.64")
		expect(texts(none.list).some(text => text.includes("R²") || text.startsWith("y ="))).toBe(false)
	})

	it("draws the label's box over the trendline", () => {
		const result = convert(
			line(
				[9, 6, 3],
				'<c:trendline><c:spPr><a:ln w="19050"><a:solidFill><a:srgbClr val="00AA00"/></a:solidFill></a:ln></c:spPr><c:trendlineType val="linear"/><c:dispEq val="1"/><c:trendlineLbl><c:spPr><a:solidFill><a:srgbClr val="EEEEEE"/></a:solidFill></c:spPr></c:trendlineLbl></c:trendline>'
			)
		)
		const trend = strokedWith(result.list, rgba("00AA00"))
		const box = filledWith(result.list, rgba("EEEEEE"))

		expect(trend).toHaveLength(1)
		expect(box).toHaveLength(1)
		expect(box[0] ?? -1).toBeGreaterThan(trend[0] ?? Infinity)
	})

	it("writes exponents raised and applies the label's number format", () => {
		const result = convert(
			line(
				[2, 5, 10, 17],
				'<c:trendline><c:trendlineType val="poly"/><c:order val="2"/><c:dispRSqr val="0"/><c:dispEq val="1"/><c:trendlineLbl><c:numFmt formatCode="0.0" sourceLinked="0"/></c:trendlineLbl></c:trendline>'
			)
		)
		const label = bodies(result.list).find(paragraphs => paragraphs[0]?.runs[0]?.text.startsWith("y = ") === true)
		const runs = label?.[0]?.runs ?? []

		// y = x² + 1: the zero x term is left out.
		expect(runs.map(run => run.text).join("")).toBe("y = 1.0x2 + 1.0")
		expect(runs.find(run => run.text === "2")?.baseline).toBeGreaterThan(0)
	})

	it("fits the equation Office shows for each trendline type", () => {
		const xs = [1, 2, 3, 4, 5]
		const linear = trendFit(
			"linear",
			xs,
			xs.map(x => 3 * x - 2),
			Number.NaN,
			Number.NaN
		)
		const poly = trendFit(
			"poly",
			[1000, 1001, 1002, 1003],
			[1000, 1001, 1002, 1003].map(x => 0.5 * x * x - x + 4),
			2,
			Number.NaN
		)
		const exp = trendFit(
			"exp",
			xs,
			xs.map(x => 2 * Math.exp(0.5 * x)),
			Number.NaN,
			Number.NaN
		)
		const log = trendFit(
			"log",
			xs,
			xs.map(x => 4 * Math.log(x) + 1),
			Number.NaN,
			Number.NaN
		)
		const power = trendFit(
			"power",
			xs,
			xs.map(x => 3 * x ** 1.5),
			Number.NaN,
			Number.NaN
		)
		const fixed = trendFit("linear", xs, [2, 4, 6, 8, 10], Number.NaN, 0)

		expect(linear?.coefficients[0]).toBeCloseTo(-2, 9)
		expect(linear?.coefficients[1]).toBeCloseTo(3, 9)
		expect(linear?.rSquared).toBeCloseTo(1, 9)
		expect(poly?.coefficients[2]).toBeCloseTo(0.5, 6)
		expect(poly?.coefficients[1]).toBeCloseTo(-1, 3)
		expect(exp?.coefficients[0]).toBeCloseTo(2, 9)
		expect(exp?.coefficients[1]).toBeCloseTo(0.5, 9)
		expect(log?.coefficients[0]).toBeCloseTo(4, 9)
		expect(log?.coefficients[1]).toBeCloseTo(1, 9)
		expect(power?.coefficients[0]).toBeCloseTo(3, 9)
		expect(power?.coefficients[1]).toBeCloseTo(1.5, 9)
		expect(fixed?.coefficients).toEqual([0, expect.closeTo(2, 9)])
		expect(trendFit("exp", xs, [0, 1, 2, 3, 4], Number.NaN, Number.NaN)).toBeUndefined()
	})

	it("writes General E-notation with an uppercase E and a two-digit exponent, trailing mantissa digit or not", () => {
		const shown = (value: number): string =>
			trendLabel({ type: "linear", curve: x => x, coefficients: [], rSquared: value }, false, true, undefined, DEFAULT_TEXT, false)
				.flatMap(paragraph => paragraph.runs.map(run => run.text))
				.join("")

		expect(shown(1.2345e-5)).toBe("R² = 1.234E-05")
		expect(shown(1.2346e12)).toBe("R² = 1.235E+12")
		expect(shown(12345678901)).toBe("R² = 1.235E+10")
		expect(shown(0.00001)).toBe("R² = 1E-05")
		expect(shown(2.5e10)).toBe("R² = 2.5E+10")
		expect(shown(-1.2e-5)).toBe("R² = -1.2E-05")
		expect(shown(1.2345e-150)).toBe("R² = 1.234E-150")
	})
})

describe("bar-of-pie and pie-of-pie", () => {
	const VALUES = [30, 25, 20, 15, 10]
	const NAMES = ["P", "Q", "R", "S", "T"]
	const ofPie = (type: "pie" | "bar", extra: string = "") =>
		`<c:ofPieChart><c:ofPieType val="${type}"/><c:varyColors val="1"/>${series(0, "Share", VALUES, NAMES)}<c:dLbls><c:showLegendKey val="0"/><c:showVal val="0"/><c:showCatName val="1"/><c:showSerName val="0"/><c:showPercent val="0"/></c:dLbls><c:gapWidth val="100"/>${extra}<c:secondPieSize val="75"/><c:serLines/></c:ofPieChart>`

	it("splits the points c:splitType picks into a second pie joined to the pie's Other slice", () => {
		const result = convert(ofPie("pie", '<c:splitType val="pos"/><c:splitPos val="2"/>'))
		const list = result.list
		const lines = strokedWith(list, rgba("595959"))
		const slices = paths(list).filter(item => list.itemInt(item, ItemInt.FILL) >= 0)
		const centres = slices.map(item => starts(list, item)[0] ?? [0, 0])

		expect(result).toMatchObject({ supported: true, plots: ["ofPieChart"], unsupported: [] })
		// Chart area, three pie slices, the Other slice and two slices in the second pie.
		expect(slices).toHaveLength(1 + 3 + 1 + 2)
		// The second pie's slices start at its centre, right of the first pie's.
		expect(centres[5]?.[0] ?? 0).toBeGreaterThan((centres[1]?.[0] ?? 0) + 50)
		expect(texts(list)).toEqual(expect.arrayContaining(["P", "Q", "R", "Other", "S", "T"]))
		// Two connector lines.
		expect(lines).toHaveLength(1)
		expect(starts(list, lines[0] ?? -1)).toHaveLength(2)
	})

	it("stacks the second plot's points in a bar", () => {
		const result = convert(ofPie("bar", '<c:splitType val="val"/><c:splitPos val="16"/>'))
		const list = result.list
		const first = (item: number) => list.itemInt(item, ItemInt.FIRST_COMMAND)
		const rects = paths(list).filter(
			item =>
				list.itemInt(item, ItemInt.FILL) >= 0 &&
				list.itemInt(item, ItemInt.COMMAND_COUNT) === 5 &&
				!list.commands.subarray(first(item), first(item) + 5).includes(PathCommand.CUBIC)
		)

		// One rectangle per point below 16.
		expect(rects).toHaveLength(2)
	})

	it("keeps a second plot larger than the pie inside the plot area", () => {
		const big = (type: "pie" | "bar") =>
			convert(
				ofPie(type, '<c:splitType val="pos"/><c:splitPos val="2"/>').replace(
					'<c:secondPieSize val="75"/>',
					'<c:secondPieSize val="200"/>'
				),
				2000
			)

		for (const type of ["pie", "bar"] as const) {
			const list = big(type).list
			const filled = paths(list).filter(item => list.itemInt(item, ItemInt.FILL) >= 0)
			// A wide chart, so the height limits the pies: past the chart area's own fill, every slice and bar stays within
			// the 320px tall chart.
			const extents = filled.slice(1).map(item => yExtent(list, item))

			expect(Math.min(...extents.map(extent => extent[0]))).toBeGreaterThanOrEqual(0)
			expect(Math.max(...extents.map(extent => extent[1]))).toBeLessThanOrEqual(320)
		}
	})

	it("picks the second plot's points by position, value, percent and by list", () => {
		const reader = (body: string) => {
			const document = parseXml(new TextEncoder().encode(`<c:ofPieChart ${NS}>${body}</c:ofPieChart>`))

			return { reader: drawingReader(document), node: document.documentElement() }
		}
		const pick = (body: string): number[] => {
			const { reader: r, node } = reader(body)

			return [...secondPlotPoints(r, node, Float64Array.from(VALUES), VALUES.length)]
		}

		expect(pick('<c:splitType val="pos"/><c:splitPos val="3"/>')).toEqual([0, 0, 1, 1, 1])
		expect(pick('<c:splitType val="val"/><c:splitPos val="20"/>')).toEqual([0, 0, 0, 1, 1])
		expect(pick('<c:splitType val="percent"/><c:splitPos val="15"/>')).toEqual([0, 0, 0, 0, 1])
		expect(pick('<c:splitType val="cust"/><c:custSplit><c:secondPiePt val="0"/><c:secondPiePt val="4"/></c:custSplit>')).toEqual([
			1, 0, 0, 0, 1
		])
		// Automatic: the last third.
		expect(pick("")).toEqual([0, 0, 0, 1, 1])
	})
})

describe("data tables", () => {
	const table = (flags: string) =>
		`<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${series(0, "North", [1, 2, 3], CATS)}${series(1, "South", [4, 5, 6], CATS)}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}<c:dTable>${flags}</c:dTable>`

	it("draws the categories, series names and values under the plot in place of the category labels", () => {
		const plain = convert(table(""))
		const keyed = convert(
			table(
				'<c:showHorzBorder val="1"/><c:showVertBorder val="1"/><c:showOutline val="1"/><c:showKeys val="1"/><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="123456"/></a:solidFill></a:ln></c:spPr>'
			)
		)
		const shown = texts(keyed.list)

		expect(keyed.unsupported).toEqual([])
		// Each category once (the table's header, not also an axis label).
		expect(shown.filter(text => text === "A")).toHaveLength(1)
		expect(shown).toEqual(expect.arrayContaining(["North", "South", "1", "2", "3", "4", "5", "6"]))
		// Borders in the table's own line; keys in the series' colours.
		expect(strokedWith(keyed.list, rgba("123456"))).toHaveLength(1)
		expect(filledWith(keyed.list, rgba(SCHEME["accent1"] ?? "")).length).toBe(2)
		expect(filledWith(plain.list, rgba(SCHEME["accent1"] ?? "")).length).toBe(1)
	})

	it("places each column under its point on a reversed category axis and with points on the tick marks", () => {
		const centres = (result: ReturnType<typeof convert>) => CATS.map(name => textCentres(result.list, name)[0] ?? Number.NaN)
		const reversed = convert(
			table("").replace(
				'<c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>',
				'<c:orientation val="maxMin"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>'
			)
		)
		const forward = centres(convert(table("")))
		const backward = centres(reversed)

		expect(forward[0] ?? 0).toBeLessThan(forward[2] ?? 0)
		expect(backward[0] ?? 0).toBeGreaterThan(backward[2] ?? 0)
		// Values follow their category (the table draws after the value axis's labels).
		expect(textCentres(reversed.list, "1").at(-1)).toBeCloseTo(backward[0] ?? 0, 3)
		expect(textCentres(reversed.list, "6").at(-1)).toBeCloseTo(backward[2] ?? 0, 3)

		// A line chart on the tick marks (c:crossBetween midCat): the first and last points stand on the plot's edges,
		// so their columns reach only to the rules halfway to their neighbours and every cell stays inside the table.
		const midCat = convert(
			`<c:lineChart><c:grouping val="standard"/>${series(0, "North", [1, 2, 3], CATS)}<c:marker val="1"/><c:axId val="1"/><c:axId val="2"/></c:lineChart>${AXES.replace("between", "midCat")}<c:dTable><c:showVertBorder val="1"/><c:showOutline val="1"/><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="123456"/></a:solidFill></a:ln></c:spPr></c:dTable>`
		)
		const rules = [
			...new Set(strokedWith(midCat.list, rgba("123456")).flatMap(item => starts(midCat.list, item).map(point => point[0] ?? 0)))
		].sort((a, b) => a - b)
		// The series-name column's left, the data columns' left, the two rules between the points, the table's right.
		expect(rules).toHaveLength(5)

		const [, tableLeft = 0, firstRule = 0, secondRule = 0, tableRight = 0] = rules
		const onTicks = centres(midCat)

		// Values draw after the value axis's labels, which can show the same numbers.
		for (const label of [...CATS, "1", "2", "3"]) {
			const [from = 0, to = 0] = textSpans(midCat.list, label).at(-1) ?? []

			expect(from).toBeGreaterThanOrEqual(tableLeft - 1e-3)
			expect(to).toBeLessThanOrEqual(tableRight + 1e-3)
		}

		// Each header sits within its own column between the rules.
		expect(onTicks[0] ?? 0).toBeCloseTo((tableLeft + firstRule) / 2, 3)
		expect(onTicks[1] ?? 0).toBeCloseTo((firstRule + secondRule) / 2, 3)
		expect(onTicks[2] ?? 0).toBeCloseTo((secondRule + tableRight) / 2, 3)
		// The series name ends where the data columns begin.
		expect(Math.max(...textSpans(midCat.list, "North").map(span => span[1]))).toBeLessThanOrEqual(tableLeft + 1e-3)
	})

	it("leaves the plot less height for the table's rows", () => {
		const gridTop = (result: ReturnType<typeof convert>): number => {
			const grid = strokedWith(result.list, rgba("D9D9D9"))

			return Math.max(...grid.flatMap(item => starts(result.list, item).map(point => point[1] ?? 0)))
		}
		const without = convert(table("").replace(/<c:dTable>.*<\/c:dTable>/, ""))

		expect(gridTop(convert(table("")))).toBeLessThan(gridTop(without) - 20)
	})
})
