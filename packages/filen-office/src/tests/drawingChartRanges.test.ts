import { describe, expect, it } from "vitest"
import { convertChart } from "../core/drawingml/chart/index"
import type { SeriesData } from "../core/drawingml/chart/data"
import { computeScale, scaleBandEdges, scaleFraction, scaleTicks, type ScaleRequest } from "../core/drawingml/chart/scale"
import {
	emptyRange,
	plotBlanks,
	radarPoints,
	rangeBlanks,
	widenErrorBars,
	widenRange,
	widenSeries,
	widenStacked,
	type ValueRange
} from "../core/drawingml/chart/valueRange"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemFloat, ItemInt, ItemKind } from "../core/drawingml/displayList"
import { parseXml } from "../core/xml/index"

// Value axes: the range of the drawn values, the scale picked for it and its ticks.

const EMU = 9525
const HEIGHT = 320

function request(fields: Partial<ScaleRequest>): ScaleRequest {
	return {
		dataMin: 0,
		dataMax: 1,
		min: undefined,
		max: undefined,
		major: undefined,
		logBase: 0,
		maxIntervals: 10,
		percent: false,
		...fields
	}
}

function numCache(values: readonly (number | null)[]): string {
	const points = values.map((value, index) => (value === null ? "" : `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`)).join("")

	return `<c:numRef><c:f>S!A1</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${points}</c:numCache></c:numRef>`
}

function sers(rows: readonly (readonly (number | null)[])[]): string {
	return rows
		.map((values, index) => `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:val>${numCache(values)}</c:val></c:ser>`)
		.join("")
}

function axes(scaling: string = "", valueAxis: string = "", category: string = "catAx"): string {
	return (
		`<c:${category}><c:axId val="1"/><c:scaling/><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="none"/><c:crossAx val="2"/></c:${category}>` +
		`<c:valAx><c:axId val="2"/><c:scaling>${scaling}</c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/>${valueAxis}<c:crossAx val="1"/><c:crossBetween val="between"/></c:valAx>`
	)
}

const IDS = '<c:axId val="1"/><c:axId val="2"/>'

function columns(rows: readonly (readonly (number | null)[])[], grouping: string = "clustered"): string {
	return `<c:barChart><c:barDir val="col"/><c:grouping val="${grouping}"/>${sers(rows)}<c:overlap val="${grouping === "clustered" ? 0 : 100}"/>${IDS}</c:barChart>`
}

function convert(plotArea: string, extra: string = ""): DrawingList {
	const part = new TextEncoder().encode(
		`<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:roundedCorners val="0"/><c:chart><c:plotArea><c:layout/>${plotArea}</c:plotArea>${extra}</c:chart></c:chartSpace>`
	)

	return convertChart(
		{ list: new DrawingList(), theme: drawingTheme(undefined, () => undefined), images: () => undefined, effects: false },
		parseXml(part),
		480 * EMU,
		HEIGHT * EMU
	).list
}

function texts(list: DrawingList): string[] {
	const out: string[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.TEXT) continue

		const text = list.texts[list.itemInt(item, ItemInt.REF)]

		if (text?.kind === "body") out.push(text.paragraphs.map(p => p.runs.map(r => r.text).join("")).join("\n"))
	}

	return out
}

// The labels of the value axis, lowest first.
function labels(plotArea: string, extra?: string): string[] {
	return texts(convert(plotArea, extra))
}

// The y coordinates of each series' bars over three categories, four to a bar.
function barYs(list: DrawingList): number[][] {
	const out: number[][] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.PATH || list.itemInt(item, ItemInt.COMMAND_COUNT) !== 15) continue

		const first = list.itemInt(item, ItemInt.FIRST_COORD)

		out.push(Array.from(list.coords.subarray(first, first + 24)).filter((_, index) => index % 2 === 1))
	}

	return out
}

function row(values: readonly (number | null)[]): SeriesData {
	return {
		node: 0,
		index: 0,
		order: 0,
		name: "",
		categories: { count: 0, numbers: null, strings: null, formatCode: "General" },
		values: {
			count: values.length,
			numbers: Float64Array.from(values, value => value ?? Number.NaN),
			strings: null,
			formatCode: "General"
		},
		spPr: -1,
		errorBars: [],
		trendlines: []
	}
}

type StackedKind = "bar" | "line" | "area"

function stacked(kind: StackedKind, rows: readonly (readonly (number | null)[])[], percent: boolean = false): ValueRange {
	const range = emptyRange()

	widenStacked(
		range,
		{ kind, grouping: percent ? "percentStacked" : "stacked", series: rows.map(row) },
		rows.reduce((count, values) => Math.max(count, values.length), 0)
	)

	return range
}

describe("scales of very small numbers", () => {
	it.each([1e-21, 1e-22, 1e-34, 1e-97, 1e-150])("keeps the bounds and ticks at a step of %s", unit => {
		const scale = computeScale(request({ dataMin: unit, dataMax: 6 * unit }))
		const ticks = scaleTicks(scale)

		expect(scale.min).toBe(0)
		expect(scale.max / unit).toBeCloseTo(7, 9)
		expect(ticks).toHaveLength(8)
		ticks.forEach((tick, k) => expect(tick / unit).toBeCloseTo(k, 9))
		expect(scaleFraction(scale, 3 * unit)).toBeCloseTo(3 / 7, 9)
	})

	it("draws the same bars as the values in larger units", () => {
		// The heights only: the wider labels of small numbers narrow the plot.
		const coords = (unit: number): number[] => barYs(convert(columns([[unit, 3 * unit, 6 * unit]]) + axes())).at(-1) ?? []
		const expected = coords(1)
		const actual = coords(1e-22)

		expect(new Set(expected).size).toBe(4)
		expect(actual).toHaveLength(expected.length)
		actual.forEach((y, index) => expect(y).toBeCloseTo(expected[index] ?? Number.NaN, 2))
	})

	it("keeps the bounds beside an absurdly small explicit unit", () => {
		expect(computeScale(request({ dataMin: 1, dataMax: 5, min: 0, max: 5, major: 1e-320 }))).toMatchObject({ min: 0, max: 5 })
	})
})

describe("major ticks", () => {
	it("stop at the last step within the maximum", () => {
		expect(scaleTicks({ min: 0, max: 95, major: 20, logBase: 0 })).toEqual([0, 20, 40, 60, 80])
		expect(scaleTicks({ min: 5, max: 100, major: 20, logBase: 0 })).toEqual([5, 25, 45, 65, 85])
		expect(scaleTicks({ min: 90, max: 260, major: 20, logBase: 0 }).at(-1)).toBe(250)
		expect(scaleTicks({ min: 0, max: 5, major: 10, logBase: 0 })).toEqual([0])
	})

	it("keep the top one of a whole number of steps", () => {
		expect(scaleTicks({ min: 0, max: 1, major: 0.1, logBase: 0 })).toEqual([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1])
		expect(scaleTicks({ min: 0, max: 0.3, major: 0.1, logBase: 0 })).toEqual([0, 0.1, 0.2, 0.3])

		// Hours of a day: the bounds are rounded, so the range is slightly under a whole number of steps.
		for (let hours = 1; hours <= 24; hours++)
			for (let from = 0; from < hours; from++)
				expect(
					scaleTicks(computeScale(request({ dataMax: 1, min: from / 24, max: hours / 24, major: 1 / 24 }))),
					`${from} to ${hours}`
				).toHaveLength(hours - from + 1)
	})

	it("draw no gridline or label above the plot", () => {
		const list = convert(columns([[30, 60, 90]]) + axes('<c:max val="95"/>'))

		expect(texts(list)).toEqual(["0", "20", "40", "60", "80"])

		for (let item = 0; item < list.itemCount; item++) {
			if (list.kind(item) === ItemKind.TEXT) expect(list.itemFloat(item, ItemFloat.Y)).toBeGreaterThanOrEqual(0)
		}
	})
})

describe("value bands", () => {
	it("cover the whole axis", () => {
		expect(scaleBandEdges({ min: 0, max: 40, major: 20, logBase: 0 })).toEqual([0, 20, 40])
		expect(scaleBandEdges({ min: 0, max: 95, major: 20, logBase: 0 })).toEqual([0, 20, 40, 60, 80, 100])
		expect(scaleBandEdges({ min: 0, max: 60, major: 100, logBase: 0 })).toEqual([0, 100])
		expect(scaleBandEdges({ min: 1, max: 1000, major: 10, logBase: 10 })).toEqual([1, 10, 100, 1000])
		expect(scaleBandEdges({ min: 1, max: 500, major: 10, logBase: 10 })).toEqual([1, 10, 100, 1000])
	})

	it("add none beyond a rounded maximum", () => {
		const scale = computeScale(request({ min: 0, max: 20 / 24, major: 1 / 24 }))

		expect(scaleBandEdges(scale)).toEqual(scaleTicks(scale))
	})
})

describe("logarithmic scales", () => {
	const log = (fields: Partial<ScaleRequest>) => computeScale(request({ logBase: 10, ...fields }))

	it("take in positive values below 1 when the data reaches zero or below", () => {
		expect(log({ dataMin: 0, dataMax: 0.1, dataPositiveMin: 0.01 })).toMatchObject({ min: 0.01, max: 0.1 })
		expect(log({ dataMin: -5, dataMax: 500, dataPositiveMin: 0.02 })).toMatchObject({ min: 0.01, max: 1000 })
		expect(log({ dataMin: 0, dataMax: 0, dataPositiveMin: Infinity })).toMatchObject({ min: 1, max: 10 })
		expect(log({ dataMin: 0, dataMax: 500, min: 10, dataPositiveMin: 0.02 })).toMatchObject({ min: 10, max: 1000 })
	})

	it("start at 1 when the data reaches zero or below and holds nothing between", () => {
		for (const dataMin of [0, -5])
			for (const dataPositiveMin of [1, 10, 12, 1000])
				expect(log({ dataMin, dataMax: 4000, dataPositiveMin })).toMatchObject({ min: 1, max: 10000 })
	})

	it("start at the smallest value when all are positive", () => {
		expect(log({ dataMin: 20, dataMax: 4000, dataPositiveMin: 20 })).toMatchObject({ min: 10, max: 10000 })
		expect(log({ dataMin: 0.02, dataMax: 40, dataPositiveMin: 0.02 })).toMatchObject({ min: 0.01, max: 100 })
	})

	it("scale without the smallest positive value", () => {
		expect(log({ dataMin: 3, dataMax: 4000 })).toMatchObject({ min: 1, max: 10000 })
		expect(log({ dataMin: 0, dataMax: 4000 })).toMatchObject({ min: 1, max: 10000 })
	})
})

describe("value ranges", () => {
	it("track the smallest value above zero", () => {
		const range = emptyRange()

		for (const value of [0, Number.NaN, 0.5, -3, 0.01, Infinity, 7]) widenRange(range, value)

		expect(range).toEqual({ min: -3, max: 7, positiveMin: 0.01, percent: false })
	})

	it("take in the ends of error bars", () => {
		const range = emptyRange()

		widenErrorBars(range, [-2, 3, Number.NaN, Number.NaN, -1, Number.NaN], [10, 50, 20], 3)

		expect(range).toMatchObject({ min: 8, max: 19 })
	})

	it("take in the zero of missing points where they are drawn as zero", () => {
		const of = (blanks: "gap" | "zero" | "span", places?: ArrayLike<number> | null): ValueRange => {
			const range = emptyRange()

			widenSeries(range, row([100, null, 105]), blanks, places)

			return range
		}

		expect(of("gap")).toMatchObject({ min: 100, max: 105 })
		expect(of("span")).toMatchObject({ min: 100, max: 105 })
		expect(of("zero")).toMatchObject({ min: 0, max: 105, positiveMin: 100 })
		expect(of("zero", null)).toMatchObject({ min: 0, max: 105 })
		expect(of("zero", [1, 2, 3])).toMatchObject({ min: 0, max: 105 })
		// A point without an x value or date is not drawn.
		expect(of("zero", [1, Number.NaN, 3])).toMatchObject({ min: 100, max: 105 })
		expect(of("zero", [1])).toMatchObject({ min: 100, max: 105 })
	})

	it("treat missing points as each kind of plot draws them", () => {
		for (const blanks of ["gap", "zero", "span"] as const) {
			for (const kind of ["bar", "line", "scatter"] as const) expect(plotBlanks({ kind, filled: false }, blanks)).toBe(blanks)

			expect(plotBlanks({ kind: "radar", filled: false }, blanks)).toBe(blanks)
			expect(plotBlanks({ kind: "radar", filled: true }, blanks)).toBe("zero")
			expect(plotBlanks({ kind: "area", filled: false }, blanks)).toBe("zero")
			expect(plotBlanks({ kind: "bubble", filled: false }, blanks)).toBe("gap")
			expect(plotBlanks({ kind: "surface", filled: false }, blanks)).toBe("gap")
		}
	})

	it("leave the zero of missing points out on a logarithmic axis", () => {
		expect(rangeBlanks({ kind: "area", filled: false }, "gap", 10)).toBe("gap")
		expect(rangeBlanks({ kind: "line", filled: false }, "zero", 2)).toBe("gap")
		expect(rangeBlanks({ kind: "area", filled: false }, "gap", 0)).toBe("zero")
		expect(rangeBlanks({ kind: "line", filled: false }, "span", 0)).toBe("span")
	})

	it("count the spokes a radar series is drawn on", () => {
		expect(radarPoints(row([1, 2]), 5, "zero")).toBe(5)
		expect(radarPoints(row([1, 2]), 5, "gap")).toBe(2)
		expect(radarPoints(row([1, 2, 3]), 2, "gap")).toBe(2)
		expect(radarPoints(row([]), 5, "zero")).toBe(0)
		expect(radarPoints(row([1, 2]), 1_000_000, "zero")).toBe(2)
	})
})

describe("stacked value ranges", () => {
	const mixed = [
		[100, 100],
		[-50, -50]
	]

	it("stack bars of either sign apart", () => {
		expect(stacked("bar", mixed)).toMatchObject({ min: -50, max: 100 })
		expect(stacked("bar", mixed, true)).toMatchObject({ min: -1 / 3, max: 2 / 3, percent: true })
	})

	it.each(["line", "area"] as const)("stack %s plots on one running sum", kind => {
		expect(stacked(kind, mixed)).toMatchObject({ min: 0, max: 100 })
		expect(stacked(kind, mixed, true)).toMatchObject({ min: 0, max: 2 / 3, percent: true })
		// A sum below zero on the way counts, however the last one ends.
		expect(stacked(kind, [[-50], [150]])).toMatchObject({ min: -50, max: 100 })
		expect(stacked(kind, [[50], [-150], [100]], true)).toMatchObject({ min: -1 / 3, max: 1 / 6 })
	})

	it.each(["bar", "line", "area"] as const)("always take in the base of %s plots", kind => {
		expect(stacked(kind, [[100], [5]])).toMatchObject({ min: 0, max: 105 })
		expect(stacked(kind, [[-100], [-5]])).toMatchObject({ min: -105, max: 0 })
		expect(stacked(kind, [[null], [null]])).toMatchObject({ min: 0, max: 0 })
		expect(stacked(kind, [])).toEqual(emptyRange())
	})

	it("read values that cancel out as zero", () => {
		expect(0.3 - 0.1 - 0.2).toBeLessThan(0)
		expect(stacked("line", [[0.3], [-0.1], [-0.2]])).toMatchObject({ min: 0, max: 0.3 })
		expect(stacked("area", [[0.3], [-0.1], [-0.2]], true)).toMatchObject({ min: 0, max: 0.3 / (0.3 + 0.1 + 0.2) })
	})

	it("track the smallest segment, not the smallest total", () => {
		expect(stacked("bar", [[5], [500]]).positiveMin).toBe(5)
		expect(stacked("line", [[500], [5]]).positiveMin).toBe(5)
		expect(stacked("bar", [[10], [30]], true).positiveMin).toBe(0.25)
		expect(stacked("line", [[100], [-99.5]]).positiveMin).toBe(0.5)
	})
})

describe("value axes of charts", () => {
	const LOG = '<c:logBase val="10"/>'
	const ZERO = '<c:dispBlanksAs val="zero"/>'
	const GAP = '<c:dispBlanksAs val="gap"/>'
	const LEGEND = '<c:legend><c:legendPos val="r"/></c:legend>'
	const plot = (element: string, rows: readonly (readonly (number | null)[])[], grouping: string = "standard"): string =>
		`<c:${element}><c:grouping val="${grouping}"/>${sers(rows)}${IDS}</c:${element}>`
	const webs = (style: string, rows: readonly (readonly (number | null)[])[]): string =>
		`<c:radarChart><c:radarStyle val="${style}"/>${sers(rows)}${IDS}</c:radarChart>`
	const scatter = (
		ys: readonly (number | null)[],
		xs: readonly (number | null)[],
		scaling: string = "",
		element: string = "scatterChart"
	): string => {
		const sizes = element === "bubbleChart" ? `<c:bubbleSize>${numCache(ys.map(() => 1))}</c:bubbleSize>` : ""

		return (
			`<c:${element}><c:ser><c:idx val="0"/><c:order val="0"/><c:xVal>${numCache(xs)}</c:xVal><c:yVal>${numCache(ys)}</c:yVal>${sizes}</c:ser>${IDS}</c:${element}>` +
			'<c:valAx><c:axId val="1"/><c:scaling/><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="none"/><c:crossAx val="2"/></c:valAx>' +
			`<c:valAx><c:axId val="2"/><c:scaling>${scaling}</c:scaling><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx>`
		)
	}
	const surface = (scaling: string, unit: number): string =>
		`<c:surfaceChart>${sers([
			[0, 10, 50],
			[10, 30, 58]
		])}${IDS}<c:axId val="3"/></c:surfaceChart>${axes(scaling, `<c:majorUnit val="${unit}"/>`)}`

	it("take in values below 1 on a logarithmic one", () => {
		expect(labels(scatter([0, 0.01, 0.1], [1, 2, 3], LOG))).toEqual(["0.01", "0.1"])
		expect(labels(columns([[0, 0.01, 0.5]]) + axes(LOG))).toEqual(["0.01", "0.1", "1"])
		// Stacked: no zero in the data, and a small segment under a large one stays on the axis.
		expect(labels(columns([[0.02, 0.1]], "stacked") + axes(LOG))).toEqual(["0.01", "0.1"])
		expect(labels(columns([[5], [500]], "stacked") + axes(LOG))).toEqual(["1", "10", "100", "1000"])
		expect(labels(columns([[20], [80]], "percentStacked") + axes(LOG))).toEqual(["10%", "100%"])
	})

	it("start a logarithmic one at 1 beside a zero or under a stack", () => {
		const heights = (plotArea: string): number[] =>
			barYs(convert(plotArea)).flatMap(ys =>
				[0, 4, 8].map(at => Math.max(...ys.slice(at, at + 4)) - Math.min(...ys.slice(at, at + 4)))
			)
		const mixed = columns([[0, 10, 1000]]) + axes(LOG)
		const below = columns([[-5, 100, 1000]]) + axes(LOG)
		const stack = columns(
			[
				[1000, 1000, 1000],
				[2000, 5000, 9000]
			],
			"stacked"
		)

		// A value on a power of the base keeps its bar.
		expect(labels(mixed)).toEqual(["1", "10", "100", "1000"])
		expect(heights(mixed)[1]).toBeGreaterThan(50)
		expect(labels(below)).toEqual(["1", "10", "100", "1000"])
		expect(heights(below)[1]).toBeGreaterThan(50)
		expect(labels(stack + axes(LOG))).toEqual(["1", "10", "100", "1000", "10000"])
		expect(
			heights(stack + axes(LOG))
				.slice(0, 3)
				.every(height => height > 50)
		).toBe(true)
	})

	it("cover the running sums of stacked lines and areas", () => {
		const rows = [
			[100, 100, 100],
			[-50, -50, -50]
		]

		for (const element of ["lineChart", "areaChart"]) {
			expect(labels(plot(element, rows, "stacked") + axes())).toEqual(["0", "20", "40", "60", "80", "100", "120"])
			expect(labels(plot(element, rows, "percentStacked") + axes())[0]).toBe("0%")
			expect(labels(plot(element, [...rows].reverse(), "stacked") + axes())[0]).toBe("-60")
			expect(labels(plot(element, [[100], [5]], "stacked") + axes())[0]).toBe("0")
		}

		expect(labels(columns(rows, "stacked") + axes())).toEqual(["-100", "-50", "0", "50", "100", "150"])
	})

	it("take in blanks drawn as zero", () => {
		const blank = [[100, null, 105]]
		const literal = labels(plot("lineChart", [[100, 0, 105]]) + axes())
		const narrow = labels(plot("lineChart", blank) + axes(), GAP)
		const radar = (style: string): string => webs(style, blank) + axes()

		expect(literal[0]).toBe("0")
		expect(narrow[0]).toBe("100")
		expect(labels(plot("lineChart", blank) + axes(), ZERO)).toEqual(literal)
		expect(labels(plot("areaChart", blank) + axes(), GAP)).toEqual(literal)
		expect(labels(columns(blank) + axes(), ZERO)).toEqual(literal)
		expect(labels(columns(blank) + axes(), GAP)).toEqual(narrow)
		expect(labels(radar("filled"), GAP)).toContain("0")
		expect(labels(radar("standard"), GAP)).not.toContain("0")
		expect(labels(scatter([100, null, 105], [1, 2, 3]), ZERO)[0]).toBe("0")
		expect(labels(scatter([100, null, 105], [1, null, 3]), ZERO)[0]).toBe("100")
		expect(labels(scatter([100, null, 105], [1, 2, 3], "", "bubbleChart"), ZERO)[0]).toBe("100")
		// An explicit minimum wins.
		expect(labels(plot("lineChart", blank) + axes('<c:min val="90"/>'), ZERO)[0]).toBe("90")
	})

	it("keep a logarithmic one at its values beside a blank drawn as zero", () => {
		const blank = [[1000, null, 5000]]

		expect(labels(plot("areaChart", blank) + axes(LOG), GAP)).toEqual(["1000", "10000"])
		expect(labels(plot("lineChart", blank) + axes(LOG), ZERO)).toEqual(["1000", "10000"])
		expect(labels(columns(blank) + axes(LOG), ZERO)).toEqual(["1000", "10000"])
		expect(labels(scatter([1000, null, 5000], [1, 2, 3], LOG), ZERO)).toEqual(["1000", "10000"])
		expect(labels(webs("filled", [[1000, 2000, 5000], [1000]]) + axes(LOG), GAP)).toEqual(["1000", "10000"])
		expect(labels(plot("lineChart", [[0.02, null, 0.5]]) + axes(LOG), ZERO)).toEqual(["0.01", "0.1", "1"])
	})

	it("take in the zero a short radar series goes on at", () => {
		const uneven = [
			[100, 102, 105],
			[101, 103]
		]

		expect(labels(webs("filled", uneven) + axes(), GAP)).toContain("0")
		expect(labels(webs("standard", uneven) + axes(), ZERO)).toContain("0")
		expect(labels(webs("standard", uneven) + axes(), GAP)).not.toContain("0")
		// Spokes added by a later plot on the same axes.
		expect(labels(webs("filled", [[101, 103]]) + webs("standard", [[100, 102, 105]]) + axes(), GAP)).toContain("0")
		// A series without values is not drawn.
		expect(labels(webs("filled", [[100, 102, 105], []]) + axes(), GAP)).not.toContain("0")
	})

	it("leave out blanks without a place on a date axis", () => {
		const dated = (dates: readonly (number | null)[]): string =>
			`<c:areaChart><c:grouping val="standard"/><c:ser><c:idx val="0"/><c:order val="0"/><c:cat>${numCache(dates)}</c:cat><c:val>${numCache([100, null, 105])}</c:val></c:ser>${IDS}</c:areaChart>${axes("", "", "dateAx")}`

		expect(labels(dated([45000, 45001, 45002]))).toContain("0")
		expect(labels(dated([45000, null, 45002]))).not.toContain("0")
	})

	it("give a surface a band up to a maximum between two steps", () => {
		expect(labels(surface('<c:max val="95"/>', 20), LEGEND)).toEqual(
			expect.arrayContaining(["0-20", "20-40", "40-60", "60-80", "80-100"])
		)

		// The whole axis within one step.
		const list = convert(surface('<c:max val="60"/>', 100), LEGEND)
		let filled = 0

		for (let item = 0; item < list.itemCount; item++)
			if (list.kind(item) === ItemKind.PATH && list.itemInt(item, ItemInt.FILL) >= 0) filled++

		expect(texts(list)).toContain("0-100")
		// The chart area, the band and its legend key.
		expect(filled).toBe(3)
	})
})
