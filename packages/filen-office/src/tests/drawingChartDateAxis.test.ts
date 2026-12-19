import { describe, expect, it } from "vitest"
import { convertChart } from "../core/drawingml/chart/index"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemInt, ItemKind, rgba, type DrawingText } from "../core/drawingml/displayList"
import type { PaintContext } from "../core/drawingml/fill"
import { parseXml } from "../core/xml/index"
import { budget, cpuMs } from "./timing"

// Date axes (c:dateAx): points spaced by date in the base time unit, labels stepped by the major unit.

const SCHEME: Readonly<Record<string, string>> = { tx1: "000000", bg1: "FFFFFF", accent1: "4472C4", accent2: "ED7D31" }
const EMU = 9525
const BLUE = rgba("4472C4")

// 2024-01-01 (a Monday) in the 1900 date system.
const JAN_1_2024 = 45292

function convert(plotArea: string): DrawingList {
	const context: PaintContext = {
		list: new DrawingList(),
		theme: drawingTheme(undefined, name => SCHEME[name]),
		images: () => undefined,
		effects: false
	}
	const part = new TextEncoder().encode(
		`<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:roundedCorners val="0"/><c:chart><c:plotArea><c:layout/>${plotArea}</c:plotArea></c:chart></c:chartSpace>`
	)

	return convertChart(context, parseXml(part), 480 * EMU, 320 * EMU).list
}

function cache(values: readonly number[], format: string): string {
	return `<c:numRef><c:f>S!A1</c:f><c:numCache><c:formatCode>${format}</c:formatCode><c:ptCount val="${values.length}"/>${values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("")}</c:numCache></c:numRef>`
}

function textCache(values: readonly string[]): string {
	return `<c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="${values.length}"/>${values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("")}</c:strCache></c:strRef>`
}

function series(values: readonly number[], categories: string): string {
	return `<c:ser><c:idx val="0"/><c:order val="0"/><c:cat>${categories}</c:cat><c:val>${cache(values, "General")}</c:val></c:ser>`
}

function dateAxis(extra: string = ""): string {
	return `<c:dateAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/><c:crosses val="autoZero"/>${extra}</c:dateAx><c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="1"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`
}

function line(values: readonly number[], categories: string, axis: string = ""): string {
	return `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series(values, categories)}<c:marker val="1"/><c:axId val="1"/><c:axId val="2"/></c:lineChart>${dateAxis(axis)}`
}

function bars(values: readonly number[], categories: string, axis: string = ""): string {
	return `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series(values, categories)}<c:gapWidth val="0"/><c:axId val="1"/><c:axId val="2"/></c:barChart>${dateAxis(axis)}`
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

// The x of each vertex of the series line (the stroke-only path in the series colour).
function lineXs(list: DrawingList): number[] {
	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.PATH || list.itemInt(item, ItemInt.FILL) >= 0) continue

		const stroke = list.strokes[list.itemInt(item, ItemInt.STROKE)]
		const paint = stroke === undefined ? undefined : list.paints[stroke.paint]

		if (paint?.kind !== "solid" || paint.color !== BLUE) continue

		const first = list.itemInt(item, ItemInt.FIRST_COORD)
		const vertices = list.itemInt(item, ItemInt.COMMAND_COUNT)

		return Array.from({ length: vertices }, (_, k) => list.coords[first + k * 2] ?? Number.NaN)
	}

	return []
}

function area(values: readonly number[], categories: string): string {
	return `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${series(values, categories)}<c:axId val="1"/><c:axId val="2"/></c:areaChart>${dateAxis()}`
}

// The vertices of the first path in the series colour: stroked only (the line) or filled (the area).
function seriesPath(list: DrawingList, filled: boolean): { xs: number[]; ys: number[] } {
	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.PATH) continue

		const fill = list.itemInt(item, ItemInt.FILL)
		const stroke = filled ? undefined : list.strokes[list.itemInt(item, ItemInt.STROKE)]
		const paint = filled ? list.paints[fill] : fill >= 0 || stroke === undefined ? undefined : list.paints[stroke.paint]

		if (paint?.kind !== "solid" || paint.color !== BLUE) continue

		const first = list.itemInt(item, ItemInt.FIRST_COORD)
		const vertices = list.itemInt(item, ItemInt.COMMAND_COUNT)

		return {
			xs: Array.from({ length: vertices }, (_, k) => list.coords[first + k * 2] ?? Number.NaN),
			ys: Array.from({ length: vertices }, (_, k) => list.coords[first + k * 2 + 1] ?? Number.NaN)
		}
	}

	return { xs: [], ys: [] }
}

function ascending(values: readonly number[]): boolean {
	return values.every((value, k) => k === 0 || value > (values[k - 1] ?? Infinity))
}

// The left edge of each bar of the series (one closed rectangle per point: five commands, four corners).
function barLefts(list: DrawingList): number[] {
	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.PATH) continue

		const paint = list.paints[list.itemInt(item, ItemInt.FILL)]

		if (paint?.kind !== "solid" || paint.color !== BLUE) continue

		const first = list.itemInt(item, ItemInt.FIRST_COORD)
		const rectangles = list.itemInt(item, ItemInt.COMMAND_COUNT) / 5

		return Array.from({ length: rectangles }, (_, k) => list.coords[first + k * 8] ?? Number.NaN)
	}

	return []
}

describe("chart date axes", () => {
	// Monday to Friday, then the next Monday: the weekend is missing from the data.
	const weekdays = [0, 1, 2, 3, 4, 7].map(day => JAN_1_2024 + day)

	it("spaces points by their dates, leaving the days the data skips", () => {
		const xs = lineXs(convert(line([1, 2, 3, 4, 5, 6], cache(weekdays, "d-mmm"))))
		const day = (xs[1] ?? 0) - (xs[0] ?? 0)

		expect(xs).toHaveLength(6)
		expect(day).toBeGreaterThan(0)
		expect((xs[4] ?? 0) - (xs[3] ?? 0)).toBeCloseTo(day, 3)
		// Friday to Monday spans three days.
		expect((xs[5] ?? 0) - (xs[4] ?? 0)).toBeCloseTo(day * 3, 3)
	})

	it("keeps text categories evenly spaced, as Office does on a date axis over text", () => {
		const xs = lineXs(convert(line([1, 2, 3], textCache(["a", "b", "c"]))))

		expect((xs[2] ?? 0) - (xs[1] ?? 0)).toBeCloseTo((xs[1] ?? 0) - (xs[0] ?? 0), 3)
	})

	it("steps labels by c:majorUnit in c:majorTimeUnit, formatted as dates", () => {
		const axis =
			'<c:numFmt formatCode="d-mmm" sourceLinked="0"/><c:baseTimeUnit val="days"/><c:majorUnit val="7"/><c:majorTimeUnit val="days"/>'
		const dates = [0, 3, 9, 14, 20].map(day => JAN_1_2024 + day)
		const labels = texts(convert(line([1, 2, 3, 4, 5], cache(dates, "General"), axis)))

		expect(labels).toEqual(expect.arrayContaining(["1-Jan", "8-Jan", "15-Jan"]))
		expect(labels).not.toContain("4-Jan")
		expect(labels).not.toContain("22-Jan")
	})

	it("spaces month-start dates by month, with an empty slot for a month the data skips", () => {
		// January, February and April 2024: March is missing.
		const dates = [JAN_1_2024, JAN_1_2024 + 31, JAN_1_2024 + 91]
		const list = convert(bars([3, 4, 5], cache(dates, "mmm-yy")))
		const lefts = barLefts(list)
		const month = (lefts[1] ?? 0) - (lefts[0] ?? 0)

		expect(lefts).toHaveLength(3)
		expect(month).toBeGreaterThan(0)
		expect((lefts[2] ?? 0) - (lefts[1] ?? 0)).toBeCloseTo(month * 2, 3)
		expect(texts(list)).toEqual(expect.arrayContaining(["Jan-24", "Feb-24", "Mar-24", "Apr-24"]))
	})

	it("spaces month-end dates by month when the base unit is automatic", () => {
		// 31 January, 29 February, 31 March 2024.
		const dates = [JAN_1_2024 + 30, JAN_1_2024 + 59, JAN_1_2024 + 90]
		const lefts = barLefts(convert(bars([3, 4, 5], cache(dates, "mmm-yy"))))

		expect((lefts[2] ?? 0) - (lefts[1] ?? 0)).toBeCloseTo((lefts[1] ?? 0) - (lefts[0] ?? 0), 3)
	})

	it("honours c:baseTimeUnit over the automatic unit", () => {
		const dates = [JAN_1_2024, JAN_1_2024 + 31, JAN_1_2024 + 91]
		const lefts = barLefts(convert(bars([3, 4, 5], cache(dates, "mmm-yy"), '<c:baseTimeUnit val="days"/>')))

		// 31 days, then 60.
		expect(((lefts[2] ?? 0) - (lefts[1] ?? 0)) / ((lefts[1] ?? 0) - (lefts[0] ?? 0))).toBeCloseTo(60 / 31, 3)
	})

	it("bounds the axis by c:min and c:max, leaving out points beyond them", () => {
		const scaling = `<c:scaling><c:orientation val="minMax"/><c:max val="${JAN_1_2024 + 3}"/><c:min val="${JAN_1_2024 - 2}"/></c:scaling>`
		const plotArea = line([1, 2, 3, 4, 5, 6], cache(weekdays, "d-mmm")).replace(
			'<c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>',
			`${scaling}<c:delete val="0"/><c:axPos val="b"/>`
		)
		const xs = lineXs(convert(plotArea))

		// The four points up to Thursday; the first sits two days in.
		expect(xs).toHaveLength(4)
		expect(xs[0] ?? 0).toBeGreaterThan(80)
	})

	it("joins a line's points in date order when the dates are out of order", () => {
		// 3 Jan, 1 Jan, 2 Jan, 5 Jan, 4 Jan with values rising by date.
		const dates = [2, 0, 1, 4, 3].map(day => JAN_1_2024 + day)
		const { xs, ys } = seriesPath(convert(line([3, 1, 2, 5, 4], cache(dates, "d-mmm"))), false)

		expect(xs).toHaveLength(5)
		expect(ascending(xs)).toBe(true)
		// Higher values sit higher up: y falls along the line.
		expect(ascending(ys.map(y => -y))).toBe(true)
	})

	it("outlines an area in date order when the dates are out of order", () => {
		const dates = [2, 0, 1, 4, 3].map(day => JAN_1_2024 + day)
		const { xs, ys } = seriesPath(convert(area([3, 1, 2, 5, 4], cache(dates, "d-mmm"))), true)
		// Base start, five data points, five base points back.
		const top = xs.slice(1, 6)

		expect(xs.length).toBeGreaterThanOrEqual(11)
		expect(ascending(top)).toBe(true)
		expect(ascending(ys.slice(1, 6).map(y => -y))).toBe(true)
		expect(ascending(xs.slice(6, 11).reverse())).toBe(true)
	})

	it("draws a moving-average trendline in date order when the dates are out of order", () => {
		const dates = [2, 0, 1, 4, 3].map(day => JAN_1_2024 + day)
		const trendline =
			'<c:trendline><c:spPr><a:ln w="12700"><a:solidFill><a:srgbClr val="ED7D31"/></a:solidFill></a:ln></c:spPr><c:trendlineType val="movingAvg"/><c:period val="2"/></c:trendline>'
		const withTrend = (plotArea: string): string => plotArea.replace("<c:cat>", `${trendline}<c:cat>`)
		const trendPath = (list: DrawingList): { xs: number[]; ys: number[] } => {
			for (let item = 0; item < list.itemCount; item++) {
				if (list.kind(item) !== ItemKind.PATH || list.itemInt(item, ItemInt.FILL) >= 0) continue

				const stroke = list.strokes[list.itemInt(item, ItemInt.STROKE)]
				const paint = stroke === undefined ? undefined : list.paints[stroke.paint]

				if (paint?.kind !== "solid" || paint.color !== rgba("ED7D31")) continue

				const first = list.itemInt(item, ItemInt.FIRST_COORD)
				const vertices = list.itemInt(item, ItemInt.COMMAND_COUNT)

				return {
					xs: Array.from({ length: vertices }, (_, k) => list.coords[first + k * 2] ?? Number.NaN),
					ys: Array.from({ length: vertices }, (_, k) => list.coords[first + k * 2 + 1] ?? Number.NaN)
				}
			}

			return { xs: [], ys: [] }
		}

		for (const plotArea of [line, bars, area].map(make => make([3, 1, 2, 5, 4], cache(dates, "d-mmm")))) {
			const { xs, ys } = trendPath(convert(withTrend(plotArea)))

			// Period 2 over five dates: four averages.
			expect(xs).toHaveLength(4)
			expect(ascending(xs)).toBe(true)

			// Values 1..5 by date average to 1.5, 2.5, 3.5, 4.5: rising by equal steps (index order would give 2, 1.5, 3.5, 4.5).
			const rises = ys.slice(1).map((y, k) => (ys[k] ?? Number.NaN) - y)

			expect(rises.every(rise => rise > 0)).toBe(true)
			for (const rise of rises) expect(rise).toBeCloseTo(rises[0] ?? Number.NaN, 3)
		}
	})

	it("stays bounded on a crafted span of every date Excel has", () => {
		const start = cpuMs()
		const list = convert(
			line([1, 2], cache([1, 2958465], "yyyy"), '<c:baseTimeUnit val="days"/><c:majorUnit val="1"/><c:majorTimeUnit val="days"/>')
		)

		expect(texts(list).length).toBeLessThanOrEqual(1100)
		expect(cpuMs() - start).toBeLessThan(budget(500))
	})
})
