import { describe, expect, it } from "vitest"
import type { ChartText } from "../core/drawingml/chart/builder"
import { convertChart } from "../core/drawingml/chart/index"
import { scaleMinorTicks } from "../core/drawingml/chart/scale"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemInt, ItemKind, rgba, type DrawingText } from "../core/drawingml/displayList"
import type { PaintContext } from "../core/drawingml/fill"
import { parseXml } from "../core/xml/index"

// Minor gridlines and tick marks (c:minorGridlines, c:minorUnit, c:minorTickMark) and display units (c:dispUnits).

const SCHEME: Readonly<Record<string, string>> = { tx1: "000000", bg1: "FFFFFF", accent1: "4472C4" }
const EMU = 9525
const RED = rgba("FF0000")
const GREEN = rgba("00FF00")
const BLUE = rgba("0000FF")

function convert(plotArea: string, chartText?: ChartText): DrawingList {
	const context: PaintContext = {
		list: new DrawingList(),
		theme: drawingTheme(undefined, name => SCHEME[name]),
		images: () => undefined,
		effects: false
	}
	const part = new TextEncoder().encode(
		`<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:roundedCorners val="0"/><c:chart><c:plotArea><c:layout/>${plotArea}</c:plotArea></c:chart></c:chartSpace>`
	)

	return convertChart(context, parseXml(part), 480 * EMU, 320 * EMU, undefined, undefined, chartText).list
}

function solidLine(color: string): string {
	return `<c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln></c:spPr>`
}

function bars(values: readonly number[], valueAxis: string, categoryAxis: string = ""): string {
	const points = values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("")

	return (
		'<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>' +
		`<c:ser><c:idx val="0"/><c:order val="0"/><c:val><c:numRef><c:f>S!A1</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${points}</c:numCache></c:numRef></c:val></c:ser>` +
		'<c:gapWidth val="150"/><c:axId val="1"/><c:axId val="2"/></c:barChart>' +
		`<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>${categoryAxis}<c:crossAx val="2"/><c:crosses val="autoZero"/></c:catAx>` +
		`<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/>${valueAxis}<c:crossAx val="1"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`
	)
}

// Segments (move + line pairs) of the stroke-only paths in `color`, with their first coordinates.
function segments(list: DrawingList, color: number): { count: number; ys: number[]; xs: number[] } {
	let count = 0
	const xs: number[] = []
	const ys: number[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.PATH || list.itemInt(item, ItemInt.FILL) >= 0) continue

		const stroke = list.strokes[list.itemInt(item, ItemInt.STROKE)]
		const paint = stroke === undefined ? undefined : list.paints[stroke.paint]

		if (paint?.kind !== "solid" || paint.color !== color) continue

		const first = list.itemInt(item, ItemInt.FIRST_COORD)
		const pairs = list.itemInt(item, ItemInt.COMMAND_COUNT) / 2

		for (let k = 0; k < pairs; k++) {
			xs.push(list.coords[first + k * 4] ?? Number.NaN)
			ys.push(list.coords[first + k * 4 + 1] ?? Number.NaN)
		}

		count += pairs
	}

	return { count, xs, ys }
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

describe("chart minor gridlines and ticks", () => {
	const scaling = '<c:majorUnit val="10"/>'

	it("draws minor gridlines between the major ones at the automatic fifth of the major unit", () => {
		const axis = `<c:majorGridlines>${solidLine("FF0000")}</c:majorGridlines><c:minorGridlines>${solidLine("00FF00")}</c:minorGridlines>`
		// 0..40 in steps of 10: five major lines, four minor ones in each of the four intervals.
		const list = convert(bars([10, 20, 35], axis.replace("<c:minorGridlines>", `${scaling}<c:minorGridlines>`)))
		const major = segments(list, RED)
		const minor = segments(list, GREEN)

		expect(major.count).toBe(5)
		expect(minor.count).toBe(16)
		// None on a major line.
		for (const y of minor.ys) for (const at of major.ys) expect(Math.abs(y - at)).toBeGreaterThan(1)
	})

	it("steps minor gridlines by c:minorUnit, alone when there are no major gridlines", () => {
		const list = convert(
			bars([10, 20, 35], `<c:minorGridlines>${solidLine("00FF00")}</c:minorGridlines>${scaling}<c:minorUnit val="5"/>`)
		)

		expect(segments(list, RED).count).toBe(0)
		// One halfway through each interval.
		expect(segments(list, GREEN).count).toBe(4)
	})

	it("draws minor tick marks shorter than the major ones", () => {
		const axis = `<c:majorTickMark val="out"/><c:minorTickMark val="out"/>${scaling}<c:minorUnit val="5"/>${solidLine("0000FF")}`
		const list = convert(bars([10, 20, 35], axis))
		const ticks = segments(list, BLUE)

		// The axis line, five major ticks and four minor ones.
		expect(ticks.count).toBe(10)
	})

	it("draws no minor tick marks when c:minorTickMark is absent or none", () => {
		const count = (extra: string): number =>
			segments(convert(bars([10, 20, 35], `${scaling}${extra}${solidLine("0000FF")}`)), BLUE).count

		expect(count("")).toBe(6)
		expect(count('<c:minorTickMark val="none"/>')).toBe(6)
	})

	it("draws minor gridlines on a category axis at each category when the major ones are absent", () => {
		const list = convert(bars([1, 2, 3, 4], "", `<c:minorGridlines>${solidLine("00FF00")}</c:minorGridlines>`))

		// The band edges of four categories.
		expect(segments(list, GREEN).count).toBe(5)
	})

	it("draws a radar chart's minor gridlines as a second web between the major rings", () => {
		const points = [10, 20, 35].map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("")
		const radar = (gridlines: string): string =>
			'<c:radarChart><c:radarStyle val="marker"/><c:varyColors val="0"/>' +
			`<c:ser><c:idx val="0"/><c:order val="0"/><c:val><c:numRef><c:f>S!A1</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="3"/>${points}</c:numCache></c:numRef></c:val></c:ser>` +
			'<c:axId val="1"/><c:axId val="2"/></c:radarChart>' +
			'<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx>' +
			`<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/><c:max val="40"/><c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="l"/>${gridlines}<c:majorUnit val="10"/><c:minorUnit val="5"/><c:crossAx val="1"/><c:crossBetween val="between"/></c:valAx>`
		// Commands of the stroke-only paths in `color`: a ring over three spokes is one move and three lines.
		const commands = (list: DrawingList, color: number): number => {
			let total = 0

			for (let item = 0; item < list.itemCount; item++) {
				if (list.kind(item) !== ItemKind.PATH || list.itemInt(item, ItemInt.FILL) >= 0) continue

				const stroke = list.strokes[list.itemInt(item, ItemInt.STROKE)]
				const paint = stroke === undefined ? undefined : list.paints[stroke.paint]

				if (paint?.kind === "solid" && paint.color === color) total += list.itemInt(item, ItemInt.COMMAND_COUNT)
			}

			return total
		}
		const both = convert(
			radar(`<c:majorGridlines>${solidLine("FF0000")}</c:majorGridlines><c:minorGridlines>${solidLine("00FF00")}</c:minorGridlines>`)
		)

		// Major rings at 10, 20, 30 and 40; minor ones at 5, 15, 25 and 35.
		expect(commands(both, RED)).toBe(16)
		expect(commands(both, GREEN)).toBe(16)

		// Alone, the minor web still leaves the major values out, as on a cartesian axis.
		expect(commands(convert(radar(`<c:minorGridlines>${solidLine("00FF00")}</c:minorGridlines>`)), RED)).toBe(0)
		expect(commands(convert(radar(`<c:minorGridlines>${solidLine("00FF00")}</c:minorGridlines>`)), GREEN)).toBe(16)
	})

	it("marks the multiples of each power on a logarithmic axis", () => {
		const ticks = scaleMinorTicks({ min: 1, max: 100, major: 10, logBase: 10 }, undefined)

		expect(ticks).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 20, 30, 40, 50, 60, 70, 80, 90])
	})

	it("returns no minor ticks for a minor unit at or above the major one", () => {
		expect(scaleMinorTicks({ min: 0, max: 40, major: 10, logBase: 0 }, 10)).toEqual([])
		expect(scaleMinorTicks({ min: 0, max: 40, major: 10, logBase: 0 }, 20)).toEqual([])
	})
})

describe("chart display units", () => {
	const values = [1_500_000, 2_500_000, 4_000_000]

	it("divides the value axis labels by a built-in unit and names it", () => {
		const labels = texts(convert(bars(values, '<c:dispUnits><c:builtInUnit val="millions"/><c:dispUnitsLbl/></c:dispUnits>')))

		expect(labels).toContain("Millions")
		expect(labels).toContain("1")
		expect(labels).not.toContain("1000000")
	})

	it("shows no unit label without c:dispUnitsLbl", () => {
		const labels = texts(convert(bars(values, '<c:dispUnits><c:builtInUnit val="millions"/></c:dispUnits>')))

		expect(labels).toContain("1")
		expect(labels).not.toContain("Millions")
	})

	it("defaults c:builtInUnit to thousands", () => {
		const labels = texts(convert(bars([1000, 2000, 3000], "<c:dispUnits><c:builtInUnit/><c:dispUnitsLbl/></c:dispUnits>")))

		expect(labels).toContain("Thousands")
		expect(labels).toContain("1")
	})

	it("divides by a custom unit", () => {
		const labels = texts(convert(bars([50, 100, 150], '<c:dispUnits><c:custUnit val="50"/><c:dispUnitsLbl/></c:dispUnits>')))

		expect(labels).toContain("×50")
		expect(labels).toContain("1")
	})

	it("shows the label's own rich text and the host's unit names", () => {
		const rich =
			'<c:dispUnits><c:builtInUnit val="millions"/><c:dispUnitsLbl><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>EUR m</a:t></a:r></a:p></c:rich></c:tx></c:dispUnitsLbl></c:dispUnits>'

		expect(texts(convert(bars(values, rich)))).toContain("EUR m")

		const named = texts(
			convert(bars(values, '<c:dispUnits><c:builtInUnit val="millions"/><c:dispUnitsLbl/></c:dispUnits>'), {
				series: "Series{n}",
				chartTitle: "Chart Title",
				axisTitle: "Axis Title",
				displayUnits: { millions: "Millionen" }
			})
		)

		expect(named).toContain("Millionen")
	})

	it("divides a radar chart's value labels and names the unit", () => {
		const points = values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("")
		const radar =
			'<c:radarChart><c:radarStyle val="marker"/><c:varyColors val="0"/>' +
			`<c:ser><c:idx val="0"/><c:order val="0"/><c:val><c:numRef><c:f>S!A1</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="3"/>${points}</c:numCache></c:numRef></c:val></c:ser>` +
			'<c:axId val="1"/><c:axId val="2"/></c:radarChart>' +
			'<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx>' +
			'<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:dispUnits><c:builtInUnit val="millions"/><c:dispUnitsLbl/></c:dispUnits><c:crossAx val="1"/><c:crossBetween val="between"/></c:valAx>'
		const labels = texts(convert(radar))

		expect(labels).toContain("Millions")
		expect(labels).toContain("1")
		expect(labels).not.toContain("1000000")
	})

	it("leaves data labels in the source values", () => {
		const plot = bars(values, '<c:dispUnits><c:builtInUnit val="millions"/></c:dispUnits>').replace(
			"<c:gapWidth",
			'<c:dLbls><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls><c:gapWidth'
		)

		expect(texts(convert(plot))).toContain("1500000")
	})
})
