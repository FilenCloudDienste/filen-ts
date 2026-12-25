import { describe, expect, it } from "vitest"
import { computeScale, convertChart, formatNumber, scaleTicks, type ChartText } from "../core/drawingml/chart/index"
import { paintDrawingCanvas } from "../core/drawingml/canvas"
import { drawingTheme } from "../core/drawingml/color"
import { drawingDataOf } from "../core/drawingml/data"
import { DrawingList, IDENTITY, ItemFloat, ItemInt, ItemKind, rgba, type DrawingText } from "../core/drawingml/displayList"
import type { PaintContext } from "../core/drawingml/fill"
import { seriesColor } from "../core/drawingml/chart/palette"
import { formatValue } from "../core/sheet/numfmt/index"
import { parseXml } from "../core/xml/index"
import { RecordingCanvas } from "./presentationCanvasRecorder"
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

function chartPart(plotArea: string, extra: string = ""): Uint8Array {
	return new TextEncoder().encode(
		`<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:roundedCorners val="0"/><c:chart>${extra}<c:plotArea><c:layout/>${plotArea}</c:plotArea></c:chart></c:chartSpace>`
	)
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

function convert(plotArea: string, extra: string = "", width: number = 480, height: number = 320) {
	const ctx = context()
	const result = convertChart(ctx, parseXml(chartPart(plotArea, extra)), width * EMU, height * EMU)

	return { ...result, list: result.list }
}

function items(list: DrawingList, kind: number): number[] {
	const out: number[] = []

	for (let item = 0; item < list.itemCount; item++) if (list.kind(item) === kind) out.push(item)

	return out
}

function texts(list: DrawingList): string[] {
	return items(list, ItemKind.TEXT).map(item => {
		const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

		return text.kind === "body" ? text.paragraphs.map(p => p.runs.map(r => r.text).join("")).join("\n") : ""
	})
}

// Path items carrying `paint` as fill.
function filledWith(list: DrawingList, color: number): number[] {
	return items(list, ItemKind.PATH).filter(item => {
		const paint = list.paints[list.itemInt(item, ItemInt.FILL)]

		return paint?.kind === "solid" && paint.color === color
	})
}

describe("chart number formats", () => {
	it("formats the codes charts use", () => {
		expect(formatNumber(4.4000000000000004, "General", false)).toBe("4.4")
		expect(formatNumber(1234567.891, "#,##0", false)).toBe("1,234,568")
		expect(formatNumber(0.256, "0%", false)).toBe("26%")
		expect(formatNumber(0.256, "0.0%", false)).toBe("25.6%")
		expect(formatNumber(3, "0.00", false)).toBe("3.00")
		expect(formatNumber(-3.5, "0.0", false)).toBe("-3.5")
		expect(formatNumber(1500, '"$"#,##0.00', false)).toBe("$1,500.00")
		expect(formatNumber(12345, "0.00E+00", false)).toBe("1.23E+04")
		expect(formatNumber(45000, "mmm-yy", false)).toBe("Mar-23")
		expect(formatNumber(45000, "d/m/yyyy", false)).toBe("15/3/2023")
		expect(formatNumber(Number.NaN, "General", false)).toBe("")
		// E-notation has an uppercase E whether the mantissa ends in zeros or not.
		expect(formatNumber(123456789012, "General", false)).toBe("1.23457E+11")
		expect(formatNumber(1.23456789e-10, "General", false)).toBe("1.23457E-10")
		expect(formatNumber(1.5e12, "General", false)).toBe("1.5E+12")
		expect(formatNumber(1e12, "General", false)).toBe("1E+12")
	})

	it("scales by a thousand per comma after the last digit placeholder", () => {
		expect(formatNumber(1500000, "#,##0,", false)).toBe("1,500")
		expect(formatNumber(1500000, '0.0,,"M"', false)).toBe("1.5M")
		expect(formatNumber(1500000, "#,##0,,", false)).toBe("2")
		expect(formatNumber(1500000, '$#,##0,"K"', false)).toBe("$1,500K")
		expect(formatNumber(-1500000, "0,", false)).toBe("-1500")
		// A quoted or escaped comma is literal text, not scaling.
		expect(formatNumber(1500000, '0","', false)).toBe("1500000,")
		expect(formatNumber(1500000, "0\\,", false)).toBe("1500000,")
	})

	it("shows what the sheet's formatter shows for the same code", () => {
		const cases: readonly [number, string][] = [
			[1234567, "#,##0,"],
			[0.5625, "h:mm"],
			[45000.75, "m/d/yyyy h:mm AM/PM"],
			[150, "[>100]0.0;0"],
			[3, "[>100]0.0;0"],
			[1234.5, "#,##0.00_);(#,##0.00)"],
			[-1234.5, "#,##0.00_);(#,##0.00)"],
			[45000, "dddd mmmm d"],
			[0.25, "# ?/?"]
		]

		for (const [value, code] of cases) expect(formatNumber(value, code, false)).toBe(formatValue(value, code).text)

		expect(formatNumber(1234567, "#,##0,", false)).toBe("1,235")
		expect(formatNumber(0.5625, "h:mm", false)).toBe("13:30")
		expect(formatNumber(150, "[>100]0.0;0", false)).toBe("150.0")
		expect(formatNumber(3, "[>100]0.0;0", false)).toBe("3")
		expect(formatNumber(1, "mm:ss", false)).toBe("00:00")
		expect(formatNumber(0, "yyyy", true)).toBe("1904")
	})

	it("reads an oversized code as General and caps decimals", () => {
		const code = "[".repeat(20000)
		const start = performance.now()

		for (let k = 0; k < 3000; k++) expect(formatNumber(k, code, false)).toBe(String(k))

		expect(performance.now() - start).toBeLessThan(budget(1000))
		expect(() => formatNumber(1.5, `0.${"0".repeat(101)}`, false)).not.toThrow()
		expect(formatNumber(1.5, `0.${"0".repeat(101)}`, false)).toBe(`1.5${"0".repeat(100)}`)
	})

	it("formats each point in time linear in the code", () => {
		// The longest code Excel allows, built to make a backtracking bracket scan quadratic: each point costs at most
		// one pass over the code's tokens.
		const hostile = ["[".repeat(255), "[$".repeat(127), `0${"[".repeat(254)}`, `0${",".repeat(253)}0`]
		const points = 50000

		for (const code of hostile) expect(code.length).toBeLessThanOrEqual(255)

		const start = cpuMs()

		for (const code of hostile) {
			for (let k = 0; k < points; k++) formatNumber(k, code, false)
		}

		expect(cpuMs() - start).toBeLessThan(budget(1500))
		expect(formatNumber(7, "[".repeat(255), false)).toBe("[".repeat(255))
		expect(formatNumber(7, `0${"[".repeat(254)}`, false)).toBe(`7${"[".repeat(254)}`)
	})

	it("reads bracket tags", () => {
		expect(formatNumber(1500, "[$€-407]#,##0.00", false)).toBe("€1,500.00")
		expect(formatNumber(1500, "[$USD] 0", false)).toBe("USD 1500")
		expect(formatNumber(-3, "[Blue]0;[Red]-0", false)).toBe("-3")
		expect(formatNumber(3, "[>100]0.0;0", false)).toBe("3")
		expect(formatNumber(0, '0;-0;"none"', false)).toBe("none")
		expect(formatNumber(45000, "[$-409]mmm-yy", false)).toBe("Mar-23")
		// A colour and nothing else shows what a cell with that format shows.
		expect(formatNumber(2, "[Red]", false)).toBe(formatValue(2, "[Red]").text)
	})
})

describe("chart fallback texts", () => {
	const GERMAN: ChartText = { series: "Datenreihe{n}", chartTitle: "Diagrammtitel", axisTitle: "Achsentitel" }
	const labels =
		'<c:dLbls><c:showLegendKey val="0"/><c:showVal val="0"/><c:showCatName val="0"/><c:showSerName val="1"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>'
	const unnamed = (index: number): string =>
		`<c:ser><c:idx val="${index}"/><c:order val="${index}"/>${labels}<c:cat>${strings(CATS)}</c:cat><c:val>${numbers([1, 2, 3])}</c:val></c:ser>`
	const classic = (chartText?: ChartText): string[] => {
		const plot = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${unnamed(0)}${unnamed(1)}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES.replace('<c:axPos val="l"/>', '<c:axPos val="l"/><c:title><c:overlay val="0"/></c:title>')}`
		const part = parseXml(
			new TextEncoder().encode(
				`<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:title><c:overlay val="0"/></c:title><c:plotArea>${plot}</c:plotArea><c:legend><c:legendPos val="r"/></c:legend></c:chart></c:chartSpace>`
			)
		)

		return texts(convertChart(context(), part, 480 * EMU, 320 * EMU, undefined, undefined, chartText).list)
	}
	const chartex = (chartText?: ChartText): string[] => {
		const part = parseXml(
			new TextEncoder().encode(
				'<cx:chartSpace xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex"><cx:chartData><cx:data id="0"><cx:strDim type="cat"><cx:f>S!A1</cx:f><cx:lvl ptCount="2"><cx:pt idx="0">A</cx:pt><cx:pt idx="1">B</cx:pt></cx:lvl></cx:strDim><cx:numDim type="val"><cx:f>S!B1</cx:f><cx:lvl ptCount="2" formatCode="General"><cx:pt idx="0">3</cx:pt><cx:pt idx="1">2</cx:pt></cx:lvl></cx:numDim></cx:data></cx:chartData><cx:chart><cx:title/><cx:plotArea><cx:plotAreaRegion><cx:series layoutId="funnel"><cx:dataId val="0"/></cx:series></cx:plotAreaRegion><cx:axis id="0"><cx:catScaling gapWidth="0.5"/><cx:tickLabels/></cx:axis></cx:plotArea><cx:legend pos="t" align="ctr" overlay="0"/></cx:chart></cx:chartSpace>'
			)
		)

		return texts(convertChart(context(), part, 480 * EMU, 320 * EMU, undefined, undefined, chartText).list)
	}

	it("names unnamed series and automatic titles in English by default", () => {
		const shown = classic()

		expect(shown).toEqual(expect.arrayContaining(["Chart Title", "Axis Title", "Series1", "Series2"]))
		expect(shown.filter(text => text === "Series1").length).toBeGreaterThan(1)
		expect(chartex()).toEqual(expect.arrayContaining(["Chart Title", "Series1"]))
	})

	it("names them with the texts the host passes, in legend, titles and data labels", () => {
		const shown = classic(GERMAN)

		expect(shown).toEqual(expect.arrayContaining(["Diagrammtitel", "Achsentitel", "Datenreihe1", "Datenreihe2"]))
		// The legend entry and every data label of the first series.
		expect(shown.filter(text => text === "Datenreihe1")).toHaveLength(4)
		expect(shown.some(text => /Series\d|Chart Title|Axis Title/.test(text))).toBe(false)

		const shownChartex = chartex(GERMAN)

		expect(shownChartex).toEqual(expect.arrayContaining(["Diagrammtitel", "Datenreihe1"]))
		expect(shownChartex.some(text => /Series\d|Chart Title/.test(text))).toBe(false)
	})
})

describe("chart scales", () => {
	it("picks zero-based nice ranges with headroom", () => {
		const scale = computeScale({
			dataMin: 1.8,
			dataMax: 5,
			min: undefined,
			max: undefined,
			major: undefined,
			logBase: 0,
			maxIntervals: 8,
			percent: false
		})

		expect(scale.min).toBe(0)
		expect(scale.max).toBe(6)
		expect(scale.major).toBe(1)
		expect(scaleTicks(scale)).toEqual([0, 1, 2, 3, 4, 5, 6])
	})

	it("honours explicit bounds, negative data and percent ranges", () => {
		expect(
			computeScale({
				dataMin: -7,
				dataMax: 12,
				min: undefined,
				max: undefined,
				major: undefined,
				logBase: 0,
				maxIntervals: 6,
				percent: false
			})
		).toMatchObject({ min: -10, max: 15, major: 5 })
		expect(
			computeScale({
				dataMin: 0,
				dataMax: 1,
				min: undefined,
				max: undefined,
				major: undefined,
				logBase: 0,
				maxIntervals: 10,
				percent: true
			})
		).toMatchObject({ min: 0, max: 1, major: 0.1 })
		expect(
			computeScale({ dataMin: 3, dataMax: 40, min: 2, max: 50, major: 4, logBase: 0, maxIntervals: 6, percent: false })
		).toMatchObject({ min: 2, max: 50, major: 4 })
		expect(
			computeScale({
				dataMin: 3,
				dataMax: 4000,
				min: undefined,
				max: undefined,
				major: undefined,
				logBase: 10,
				maxIntervals: 6,
				percent: false
			})
		).toMatchObject({ min: 1, max: 10000, logBase: 10 })
	})
})

describe("bar charts", () => {
	const plot = (grouping: string, dir: string = "col"): string =>
		`<c:barChart><c:barDir val="${dir}"/><c:grouping val="${grouping}"/><c:varyColors val="0"/>${series(0, "One", [4.3, 2.5, 3.5], CATS)}${series(1, "Two", [2.4, 4.4, 1.8], CATS)}<c:gapWidth val="150"/>${grouping === "clustered" ? "" : '<c:overlap val="100"/>'}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}`

	it("draws one path per series with a rectangle per point", () => {
		const { list, supported, plots } = convert(plot("clustered"))

		expect(supported).toBe(true)
		expect(plots).toEqual(["barChart"])

		const first = filledWith(list, rgba("4472C4"))
		const second = filledWith(list, rgba("ED7D31"))

		expect(first).toHaveLength(1)
		expect(second).toHaveLength(1)
		// Three closed rectangles of five commands each.
		expect(list.itemInt(first[0] ?? 0, ItemInt.COMMAND_COUNT)).toBe(15)
		expect(texts(list)).toEqual(["A", "B", "C", "0", "1", "2", "3", "4", "5"])
	})

	it("reads the chart style as the chart panel does, an invalid one as the default", () => {
		const styled = (style: string) => {
			const part = new TextDecoder()
				.decode(chartPart(plot("clustered")))
				.replace('<c:roundedCorners val="0"/>', `<c:roundedCorners val="0"/>${style}`)

			return convertChart(context(), parseXml(new TextEncoder().encode(part)), 480 * EMU, 320 * EMU).list
		}

		// Style 48 is monochrome Accent 6, which never paints the Accent 1 default.
		expect(filledWith(styled('<c:style val="48"/>'), rgba("4472C4"))).toHaveLength(0)

		for (const invalid of ['<c:style val="49"/>', '<c:style val="0"/>', '<c:style val="3.5"/>']) {
			const list = styled(invalid)

			expect(filledWith(list, rgba("4472C4"))).toHaveLength(1)
			expect(filledWith(list, rgba("ED7D31"))).toHaveLength(1)
		}

		// A c:style nested deeper than the chart space's children is not the chart style.
		expect(filledWith(styled('<c:extLst><c:ext uri="x"><c:style val="48"/></c:ext></c:extLst>'), rgba("4472C4"))).toHaveLength(1)
	})

	it("keeps monochrome default colours in range for a c:idx past the series count", () => {
		const theme = context().theme

		// The ramp's lightest shade, neither white nor a hue of an overflowing grey.
		expect(seriesColor(theme, 1, 2, 2)).toBe(rgba("D0D0D0"))
		expect(seriesColor(theme, 1, 1, 2)).toBe(rgba("D0D0D0"))
		expect(seriesColor(theme, 3, 2, 2)).toBe(seriesColor(theme, 3, 1, 2))
		expect(seriesColor(theme, 3, 2, 2)).not.toBe(rgba("FFFFFF"))
		// The accent styles follow the index alone.
		expect(seriesColor(theme, 2, 2, 2)).toBe(rgba("A5A5A5"))
	})

	it("keeps the monochrome shades of series apart when their c:idx has gaps", () => {
		const fills = (...indices: number[]): number[] => {
			const plotArea = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${indices.map(index => series(index, `S${index}`, [1, 2, 3], CATS)).join("")}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}`
			const part = new TextDecoder()
				.decode(chartPart(plotArea))
				.replace('<c:roundedCorners val="0"/>', '<c:roundedCorners val="0"/><c:style val="3"/>')
			const { list } = convertChart(context(), parseXml(new TextEncoder().encode(part)), 480 * EMU, 320 * EMU)

			// Three bars of five commands each: the series' items.
			return items(list, ItemKind.PATH)
				.filter(item => list.itemInt(item, ItemInt.COMMAND_COUNT) === 15)
				.map(item => {
					const paint = list.paints[list.itemInt(item, ItemInt.FILL)]

					return paint?.kind === "solid" ? paint.color : -1
				})
		}
		const theme = context().theme
		const shade = (index: number, count: number): number => seriesColor(theme, 3, index, count)

		expect(fills(0, 1, 2)).toEqual([shade(0, 3), shade(1, 3), shade(2, 3)])
		// The first of three series deleted: the others keep their shades.
		expect(fills(1, 2)).toEqual([shade(1, 3), shade(2, 3)])
		// A lone series has the middle shade whatever its index.
		expect(fills(2)).toEqual([shade(0, 1)])
		// A huge index does not darken the others without bound.
		expect(fills(0, 100, 4000000000)).toEqual([shade(0, 256), shade(100, 256), shade(255, 256)])
	})

	it("places bars from the value axis crossing to the value", () => {
		const { list } = convert(plot("clustered"))
		const item = filledWith(list, rgba("4472C4"))[0] ?? 0
		const coords = list.coords.subarray(list.itemInt(item, ItemInt.FIRST_COORD))
		// First rectangle: top edge at 4.3 of a 0..5 axis (5 = 4.3 headroom rule keeps max at 5).
		const bottom = coords[5] ?? 0
		const top = coords[1] ?? 0

		expect(bottom).toBeGreaterThan(top)
		expect(list.itemBounds[item * 4 + 3]).toBeCloseTo(bottom, 3)
	})

	it("stacks and normalises percent-stacked bars", () => {
		const stacked = convert(plot("stacked")).list
		const percent = convert(plot("percentStacked")).list

		expect(texts(stacked)).toContain("8")
		expect(texts(percent)).toEqual(expect.arrayContaining(["0%", "100%"]))
	})

	it("draws horizontal bars with the category axis on the left", () => {
		const { list } = convert(plot("clustered", "bar"))
		const item = filledWith(list, rgba("4472C4"))[0] ?? 0
		const coords = list.coords.subarray(list.itemInt(item, ItemInt.FIRST_COORD))

		// The first rectangle is wider than tall (its length runs along x).
		expect(Math.abs((coords[2] ?? 0) - (coords[0] ?? 0))).toBeGreaterThan(Math.abs((coords[5] ?? 0) - (coords[1] ?? 0)))
	})

	it("paints the overridden points of 3D bars separately, each with its depth faces", () => {
		const plotArea = `<c:bar3DChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series(0, "One", [1, 2, 3], CATS, '<c:spPr><a:solidFill><a:srgbClr val="112233"/></a:solidFill></c:spPr><c:dPt><c:idx val="1"/><c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr></c:dPt>')}<c:axId val="1"/><c:axId val="2"/><c:axId val="3"/></c:bar3DChart>${AXES}`
		const { list } = convert(plotArea)

		// Top faces, side faces and fronts.
		expect(filledWith(list, rgba("112233"))).toHaveLength(3)
		expect(filledWith(list, rgba("FF0000"))).toHaveLength(3)
	})

	it("varies colours per point for a single series", () => {
		const plotArea = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="1"/>${series(0, "One", [1, 2, 3], CATS)}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}<c:legend/>`
		const { list } = convert(plotArea, "")

		expect(filledWith(list, rgba("4472C4")).length).toBeGreaterThan(0)
		expect(filledWith(list, rgba("ED7D31")).length).toBeGreaterThan(0)
		expect(filledWith(list, rgba("A5A5A5")).length).toBeGreaterThan(0)
	})

	it("decodes the _xHHHH_ escapes of cached text", () => {
		// "_x005F_x0041_" is the literal text "_x0041_"; "_x0042_" is "B".
		const cached = (text: string) =>
			`<c:tx><c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${text}</c:v></c:pt></c:strCache></c:strRef></c:tx>`
		const axes = AXES.replace(
			'<c:axPos val="l"/>',
			`<c:axPos val="l"/><c:title>${cached("_x005F_x0041_ axis")}<c:overlay val="0"/></c:title>`
		)
		const plotArea = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${series(0, "_x005F_x0041_ series", [1, 2, 3], ["_x005F_x0041_", "_x0042_", "C"])}<c:axId val="1"/><c:axId val="2"/></c:barChart>${axes}`
		const extra = `<c:title>${cached("_x005F_x0041_ title")}<c:overlay val="0"/></c:title><c:legend><c:legendPos val="b"/></c:legend>`
		const all = texts(convert(plotArea, extra).list)

		expect(all).toEqual(expect.arrayContaining(["_x0041_ title", "_x0041_ axis", "_x0041_ series", "_x0041_", "B", "C"]))
		expect(all.some(text => text.includes("_x005F_"))).toBe(false)
	})

	it("adds data labels, legend and title", () => {
		const plotArea = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series(0, "One", [1, 2, 3], CATS)}<c:dLbls><c:showVal val="1"/></c:dLbls><c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}`
		const title =
			'<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:rPr sz="1400"/><a:t>Sales</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>'
		const ctx = context()
		const part = new TextEncoder().encode(
			`<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart>${title}<c:plotArea>${plotArea}</c:plotArea><c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>`
		)
		const { list } = convertChart(ctx, parseXml(part), 400 * EMU, 300 * EMU)
		const all = texts(list)

		expect(all).toEqual(expect.arrayContaining(["Sales", "One", "1", "2", "3"]))

		// The title sits above the plot; the legend below it.
		const titleItem = items(list, ItemKind.TEXT).find((_, index) => all[index] === "Sales") ?? 0

		expect(list.itemFloat(titleItem, ItemFloat.Y)).toBeLessThan(40)
	})
})

describe("line, area and scatter charts", () => {
	it("draws lines with markers, gaps and smoothing", () => {
		const plotArea = `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series(0, "One", [1, null, 3, 4], ["a", "b", "c", "d"], '<c:marker><c:symbol val="circle"/><c:size val="6"/></c:marker>')}${series(1, "Two", [2, 3, 1, 2], ["a", "b", "c", "d"], '<c:marker><c:symbol val="none"/></c:marker><c:smooth val="1"/>')}<c:marker val="1"/><c:axId val="1"/><c:axId val="2"/></c:lineChart>${AXES}`
		const { list } = convert(plotArea, '<c:dispBlanksAs val="gap"/>')
		const strokes = items(list, ItemKind.PATH).filter(
			item => list.itemInt(item, ItemInt.FILL) < 0 && list.itemInt(item, ItemInt.STROKE) >= 0
		)
		const commands = (item: number): number[] =>
			Array.from(
				list.commands.subarray(
					list.itemInt(item, ItemInt.FIRST_COMMAND),
					list.itemInt(item, ItemInt.FIRST_COMMAND) + list.itemInt(item, ItemInt.COMMAND_COUNT)
				)
			)
		const lineOne = strokes.find(item => commands(item).filter(command => command === 0).length === 2)
		const lineTwo = strokes.find(item => commands(item).includes(2) && commands(item).length === 4)

		// The gap splits the first line into two subpaths; the second is smoothed into cubics.
		expect(lineOne).toBeDefined()
		expect(lineTwo).toBeDefined()
		// Markers: three circles of the first series.
		expect(filledWith(list, rgba("4472C4"))).toHaveLength(1)
	})

	it("stacks areas onto the previous series", () => {
		const plotArea = `<c:areaChart><c:grouping val="stacked"/>${series(0, "One", [1, 2, 3], CATS)}${series(1, "Two", [1, 1, 1], CATS)}<c:axId val="1"/><c:axId val="2"/></c:areaChart>${AXES}`
		const { list } = convert(plotArea)

		expect(filledWith(list, rgba("4472C4"))).toHaveLength(1)
		expect(filledWith(list, rgba("ED7D31"))).toHaveLength(1)
		expect(texts(list)).toContain("4")
	})

	it("plots scatter series on two value axes", () => {
		const scatter = `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:ser><c:idx val="0"/><c:order val="0"/><c:xVal>${numbers([1, 2, 4])}</c:xVal><c:yVal>${numbers([10, 20, 15])}</c:yVal></c:ser><c:axId val="5"/><c:axId val="6"/></c:scatterChart><c:valAx><c:axId val="5"/><c:scaling/><c:axPos val="b"/><c:crossAx val="6"/></c:valAx><c:valAx><c:axId val="6"/><c:scaling/><c:axPos val="l"/><c:crossAx val="5"/></c:valAx>`
		const { list, supported } = convert(scatter)

		expect(supported).toBe(true)
		expect(texts(list)).toEqual(expect.arrayContaining(["0", "4", "25"]))
	})

	it("draws scatter lines whatever the scatter style unless the series has a line without fill", () => {
		const lines = (style: string, properties: string): number => {
			const plotArea = `<c:scatterChart>${style}<c:ser><c:idx val="0"/><c:order val="0"/>${properties}<c:marker><c:symbol val="none"/></c:marker><c:xVal>${numbers([1, 2, 4])}</c:xVal><c:yVal>${numbers([10, 20, 15])}</c:yVal></c:ser><c:axId val="5"/><c:axId val="6"/></c:scatterChart><c:valAx><c:axId val="5"/><c:scaling/><c:axPos val="b"/><c:crossAx val="6"/></c:valAx><c:valAx><c:axId val="6"/><c:scaling/><c:axPos val="l"/><c:crossAx val="5"/></c:valAx>`
			const { list } = convert(plotArea)

			return items(list, ItemKind.PATH).filter(item => {
				const stroke = list.strokes[list.itemInt(item, ItemInt.STROKE)]
				const paint = stroke === undefined ? undefined : list.paints[stroke.paint]

				return paint?.kind === "solid" && paint.color === rgba("4472C4")
			}).length
		}
		const dashOnly = '<c:spPr><a:ln><a:prstDash val="solid"/></a:ln></c:spPr>'

		for (const name of ["", "none", "line", "lineMarker", "marker", "smooth", "smoothMarker"]) {
			const style = name === "" ? "" : `<c:scatterStyle val="${name}"/>`

			expect(lines(style, "")).toBe(1)
			expect(lines(style, dashOnly)).toBe(1)
			expect(lines(style, "<c:spPr><a:ln><a:noFill/></a:ln></c:spPr>")).toBe(0)
		}
	})
})

describe("bubble charts", () => {
	const bubble = (scale: string = "", sizes: readonly (number | null)[] = [10, 4, 8], extra: string = "") =>
		`<c:bubbleChart><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/><c:tx>${strings(["Y-Value 1"])}</c:tx><c:xVal>${numbers([0.7, 1.8, 2.6])}</c:xVal><c:yVal>${numbers([2.7, 3.2, 0.8])}</c:yVal><c:bubbleSize>${numbers(sizes)}</c:bubbleSize></c:ser>${scale}${extra}<c:axId val="5"/><c:axId val="6"/></c:bubbleChart><c:valAx><c:axId val="5"/><c:scaling/><c:axPos val="b"/><c:crossAx val="6"/></c:valAx><c:valAx><c:axId val="6"/><c:scaling/><c:axPos val="l"/><c:crossAx val="5"/></c:valAx>`
	// The circles' diameters, px, largest first.
	const diameters = (list: DrawingList): number[] => {
		const out: number[] = []

		for (const item of filledWith(list, rgba("4472C4"))) {
			const first = list.itemInt(item, ItemInt.FIRST_COORD)
			let end = list.coordCount
			let min = Infinity
			let max = -Infinity

			// The item's coordinates run to the next item's first (a circle's control points stay within its box).
			for (let other = 0; other < list.itemCount; other++) {
				const start = list.itemInt(other, ItemInt.FIRST_COORD)

				if (start > first && start < end) end = start
			}

			for (let k = first; k + 1 < end; k += 2) {
				min = Math.min(min, list.coords[k] ?? Infinity)
				max = Math.max(max, list.coords[k] ?? -Infinity)
			}

			out.push(max - min)
		}

		return out.sort((a, b) => b - a)
	}

	it("draws a circle per point, its area proportional to the bubble size, the largest a quarter of the plot's shorter side", () => {
		const result = convert(bubble())

		expect(result).toMatchObject({ supported: true, plots: ["bubbleChart"], unsupported: [] })

		const [large = 0, middle = 0, small = 0] = diameters(result.list)

		expect(diameters(result.list)).toHaveLength(3)
		expect(middle / large).toBeCloseTo(Math.sqrt(8 / 10), 2)
		expect(small / large).toBeCloseTo(Math.sqrt(4 / 10), 2)
		expect(large).toBeGreaterThan(40)
		expect(large).toBeLessThan(100)
	})

	it("scales bubbles by c:bubbleScale and by width when c:sizeRepresents says so", () => {
		const [full = 0] = diameters(convert(bubble()).list)
		const [scaled = 0] = diameters(convert(bubble('<c:bubbleScale val="50"/>')).list)
		const widths = diameters(convert(bubble("", [10, 4, 8], '<c:sizeRepresents val="w"/>')).list)

		expect(scaled / full).toBeCloseTo(0.5, 2)
		expect((widths[2] ?? 0) / (widths[0] ?? 1)).toBeCloseTo(0.4, 2)
	})

	it("leaves out bubbles of no size or a negative one unless c:showNegBubbles", () => {
		const hidden = convert(bubble("", [10, 0, -8])).list
		const shown = convert(bubble("", [10, 0, -8], '<c:showNegBubbles val="1"/>')).list

		expect(diameters(hidden)).toHaveLength(1)
		// The negative bubble is drawn hollow.
		expect(diameters(shown)).toHaveLength(1)
		expect(items(shown, ItemKind.PATH).length).toBe(items(hidden, ItemKind.PATH).length + 1)
	})
})

describe("surface charts", () => {
	const SURFACE_AXES =
		'<c:catAx><c:axId val="1"/><c:scaling/><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="30"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorUnit val="10"/><c:crossAx val="1"/></c:valAx><c:serAx><c:axId val="3"/><c:scaling/><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:serAx>'
	const surface = (element: string = "surfaceChart", extra: string = "") =>
		`<c:${element}>${extra}${series(0, "Front", [0, 10, 20], CATS)}${series(1, "Back", [10, 20, 30], CATS)}<c:axId val="1"/><c:axId val="2"/><c:axId val="3"/></c:${element}>${SURFACE_AXES}`
	const legend = '<c:legend><c:legendPos val="r"/></c:legend>'

	it("fills each value band of the grid with its colour, names the bands in the legend and the series up the side", () => {
		const result = convert(surface(), legend)
		const list = result.list

		expect(result).toMatchObject({ supported: true, plots: ["surfaceChart"], unsupported: [] })
		// Three bands of 10 from the axis's ticks, each one path in the series colours.
		expect(filledWith(list, rgba("4472C4"))).toHaveLength(2)
		expect(filledWith(list, rgba("ED7D31"))).toHaveLength(2)
		expect(filledWith(list, rgba("A5A5A5"))).toHaveLength(2)
		expect(texts(list)).toEqual(expect.arrayContaining(["0-10", "10-20", "20-30", "Front", "Back", "A", "C"]))
		// The value axis is the bands: its tick labels are not drawn.
		expect(texts(list)).not.toContain("30")
	})

	it("names the bands in the value axis's display unit", () => {
		const scaled = surface()
			.replace('<c:max val="30"/>', '<c:max val="30000"/>')
			.replace('<c:majorUnit val="10"/>', '<c:majorUnit val="10000"/><c:dispUnits><c:builtInUnit val="thousands"/></c:dispUnits>')
		const list = convert(scaled, legend).list

		expect(texts(list)).toEqual(expect.arrayContaining(["0-10", "10-20", "20-30"]))
		expect(texts(list)).not.toContain("0-10000")
	})

	it("draws a wireframe's band edges as lines instead", () => {
		const list = convert(surface("surfaceChart", '<c:wireframe val="1"/>')).list

		expect(filledWith(list, rgba("ED7D31"))).toHaveLength(0)

		const stroked = items(list, ItemKind.PATH).filter(item => {
			const stroke = list.strokes[list.itemInt(item, ItemInt.STROKE)]
			const paint = stroke === undefined ? undefined : list.paints[stroke.paint]

			return paint?.kind === "solid" && paint.color === rgba("ED7D31")
		})

		expect(stroked).toHaveLength(1)
	})

	it("draws a 3D surface from above and reports it as approximated", () => {
		const result = convert(surface("surface3DChart"))

		expect(result).toMatchObject({ supported: true, unsupported: ["surface3DChart"] })
		expect(filledWith(result.list, rgba("ED7D31"))).toHaveLength(1)
	})
})

describe("pie, doughnut and radar charts", () => {
	it("draws one slice per point with varied colours and percent labels", () => {
		const plotArea = `<c:pieChart><c:varyColors val="1"/>${series(0, "Share", [1, 1, 2], CATS)}<c:dLbls><c:showPercent val="1"/></c:dLbls><c:firstSliceAng val="0"/></c:pieChart>`
		const { list } = convert(plotArea)

		expect(filledWith(list, rgba("4472C4"))).toHaveLength(1)
		expect(filledWith(list, rgba("ED7D31"))).toHaveLength(1)
		expect(filledWith(list, rgba("A5A5A5"))).toHaveLength(1)
		expect(texts(list)).toEqual(expect.arrayContaining(["25%", "50%"]))
	})

	it("draws doughnut rings with a hole", () => {
		const plotArea = `<c:doughnutChart><c:varyColors val="1"/>${series(0, "Share", [3, 1], ["x", "y"])}<c:holeSize val="50"/></c:doughnutChart>`
		const { list } = convert(plotArea, "", 300, 300)
		const slice = filledWith(list, rgba("4472C4"))[0] ?? 0
		const first = list.itemInt(slice, ItemInt.FIRST_COORD)

		// The slice starts on the outer ring (not at the centre).
		expect(Math.hypot((list.coords[first] ?? 0) - 150, (list.coords[first + 1] ?? 0) - 150)).toBeGreaterThan(50)
	})

	it("draws radar webs and series polygons", () => {
		const plotArea = `<c:radarChart><c:radarStyle val="filled"/>${series(0, "One", [1, 2, 3, 2, 1], ["a", "b", "c", "d", "e"])}<c:axId val="1"/><c:axId val="2"/></c:radarChart>${AXES}`
		const { list } = convert(plotArea, "", 400, 400)

		expect(filledWith(list, rgba("4472C4"))).toHaveLength(1)
		expect(texts(list)).toEqual(expect.arrayContaining(["a", "e", "3"]))
	})
})

describe("unsupported and hostile charts", () => {
	it("allocates only the points written and bounds the chart's work", () => {
		let sers = ""

		for (let k = 0; k < 400; k++) {
			sers += `<c:ser><c:idx val="${k}"/><c:order val="${k}"/><c:val><c:numLit><c:ptCount val="262144"/><c:pt idx="0"><c:v>1</c:v></c:pt></c:numLit></c:val></c:ser>`
		}

		const start = performance.now()
		const { list, supported } = convert(`<c:lineChart>${sers}<c:axId val="1"/><c:axId val="2"/></c:lineChart>${AXES}`)

		expect(supported).toBe(true)
		// 255 series at most, one point each.
		expect(list.itemCount).toBeLessThan(2000)
		expect(performance.now() - start).toBeLessThan(budget(2000))
	})

	it("caps per-point data labels", () => {
		const values = Array.from({ length: 6000 }, (_, k) => k)
		const plotArea = `<c:lineChart><c:ser><c:idx val="0"/><c:order val="0"/><c:dLbls><c:showVal val="1"/></c:dLbls><c:val>${numbers(values)}</c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:lineChart>${AXES}`
		const { list } = convert(plotArea)

		// 4096 data labels plus the axis labels.
		expect(list.texts.length).toBeLessThan(4096 + 400)
		expect(list.compact().texts.length).toBe(list.texts.length)
	})

	it("reports charts with nothing drawable", () => {
		expect(convert(`<c:unknownChart>${series(0, "s", [1], ["a"])}</c:unknownChart>`)).toMatchObject({
			supported: false,
			unsupported: ["empty"]
		})

		const missing = convertChart(
			context(),
			parseXml(new TextEncoder().encode('<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>')),
			EMU,
			EMU
		)

		expect(missing).toMatchObject({ supported: false, unsupported: ["chart"] })
	})

	it("draws the supported plots of a combination chart", () => {
		const plotArea = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${series(0, "One", [1, 2, 3], CATS)}<c:axId val="1"/><c:axId val="2"/></c:barChart><c:surfaceChart>${series(1, "Two", [1, 2, 3], CATS)}<c:axId val="1"/><c:axId val="2"/></c:surfaceChart>${AXES}`

		expect(convert(plotArea)).toMatchObject({ supported: true, plots: ["barChart", "surfaceChart"], unsupported: [] })
	})

	it("caps point counts and survives junk values", () => {
		const plotArea = `<c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:val><c:numRef><c:numCache><c:ptCount val="2000000000"/><c:pt idx="0"><c:v>x</c:v></c:pt><c:pt idx="3"><c:v>2</c:v></c:pt><c:pt idx="-4"><c:v>1</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}`
		const { list, supported } = convert(plotArea)

		expect(supported).toBe(true)
		expect(list.coordCount).toBeLessThan(1 << 22)

		expect(list.coords.subarray(0, list.coordCount).every(Number.isFinite)).toBe(true)
	})
})

describe("stock charts and crowded category axes", () => {
	const RED = rgba("98002E")
	const stock = (extra: string = "") =>
		`<c:stockChart>${series(0, "High", [5, 7, 6], CATS, '<c:spPr><a:ln><a:noFill/></a:ln></c:spPr><c:marker><c:symbol val="dash"/><c:size val="5"/></c:marker>')}` +
		`${series(1, "Low", [1, 2, 3], CATS, '<c:spPr><a:ln><a:noFill/></a:ln></c:spPr><c:marker><c:symbol val="dash"/><c:size val="5"/></c:marker>')}` +
		`${series(2, "Close", [3, 4, 5], CATS)}` +
		`<c:hiLowLines><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="98002E"/></a:solidFill></a:ln></c:spPr></c:hiLowLines>${extra}<c:axId val="1"/><c:axId val="2"/></c:stockChart>${AXES}`

	it("draws a high-low-close chart's high-low lines and its series' own markers, with no default line", () => {
		const result = convert(stock())
		const list = result.list
		const strokedWith = (color: number) =>
			items(list, ItemKind.PATH).filter(item => {
				const stroke = list.strokes[list.itemInt(item, ItemInt.STROKE)]
				const paint = stroke === undefined ? undefined : list.paints[stroke.paint]

				return paint?.kind === "solid" && paint.color === color
			})
		const highLow = strokedWith(RED)

		expect(result).toMatchObject({ supported: true, unsupported: [] })
		// One path: a segment per category.
		expect(highLow).toHaveLength(1)
		expect(list.itemInt(highLow[0] ?? -1, ItemInt.COMMAND_COUNT)).toBe(6)
		// High and low draw only their own dash markers: one path of three dashes each, in their series colours.
		for (const accent of [SCHEME["accent1"], SCHEME["accent2"]]) {
			const markers = strokedWith(rgba(accent ?? ""))

			expect(markers).toHaveLength(1)
			expect(list.itemInt(markers[0] ?? -1, ItemInt.COMMAND_COUNT)).toBe(15)
		}

		// The close series has neither a written line nor a marker, so nothing is drawn in its default colour.
		const close = rgba(SCHEME["accent3"] ?? "")

		expect(strokedWith(close)).toHaveLength(0)
		expect(filledWith(list, close)).toHaveLength(0)
	})

	it("draws up-down bars without reporting them as not drawn", () => {
		const result = convert(stock('<c:upDownBars><c:gapWidth val="150"/></c:upDownBars>'))

		expect(result.unsupported).toEqual([])
		// High (first) above Close (last) in every category: one path of down bars, in the default dark fill.
		expect(filledWith(result.list, rgba("595959"))).toHaveLength(1)
	})

	it("shows the automatic title only for a chart of one series, counting plots it does not draw", () => {
		const one = `<c:barChart><c:barDir val="col"/>${series(0, "Cases", [1, 2, 3], CATS)}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}`
		const withSurface = one.replace(
			AXES,
			`<c:surfaceChart>${series(1, "Rate", [1, 2, 3], CATS)}<c:axId val="1"/><c:axId val="2"/></c:surfaceChart>${AXES}`
		)
		const auto = '<c:autoTitleDeleted val="0"/>'

		expect(texts(convert(one, auto).list)).toContain("Cases")
		expect(texts(convert(withSurface, auto).list)).not.toContain("Cases")
	})

	it("turns crowded category labels 45° instead of dropping them, unless the file sets their rotation", () => {
		const names = Array.from({ length: 12 }, (_, k) => `Region number ${String(k + 1)}`)
		const plot = (txPr: string) =>
			`<c:barChart><c:barDir val="col"/>${series(
				0,
				"S",
				names.map((_, k) => k + 1),
				names
			)}<c:axId val="1"/><c:axId val="2"/></c:barChart>` + AXES.replace('<c:crossAx val="2"/>', `${txPr}<c:crossAx val="2"/>`)
		const labelsOf = (list: DrawingList) =>
			items(list, ItemKind.TEXT).flatMap(item => {
				const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

				return text.kind === "body" && /^Region/.test(text.paragraphs[0]?.runs[0]?.text ?? "") ? [text.body.rotation] : []
			})

		expect(labelsOf(convert(plot("")).list)).toEqual(Array.from({ length: 12 }, () => -45))
		// Written level: kept level, so thinned.
		const level = labelsOf(convert(plot('<c:txPr><a:bodyPr rot="0"/><a:lstStyle/><a:p><a:endParaRPr/></a:p></c:txPr>')).list)

		expect(level.every(rotation => rotation === 0)).toBe(true)
		expect(level.length).toBeLessThan(12)
	})

	it("breaks crowded category labels into lines at spaces when every word fits its band", () => {
		const names = ["Hypertensive", "and GP diagnosed with it", "and on BP medication", "and with controlled BP"]
		const plot = `<c:barChart><c:barDir val="col"/>${series(0, "S", [4, 3, 2, 1], names)}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}`
		const list = convert(plot, "", 480, 320).list
		const labels = items(list, ItemKind.TEXT).flatMap(item => {
			const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

			return text.kind === "body" && /^(Hyper|and)/.test(text.paragraphs[0]?.runs[0]?.text ?? "")
				? [{ rotation: text.body.rotation, lines: text.paragraphs.map(p => p.runs.map(r => r.text).join("")) }]
				: []
		})

		expect(labels).toHaveLength(4)
		expect(labels.every(label => label.rotation === 0)).toBe(true)
		expect(labels[2]?.lines.length).toBeGreaterThan(1)
		expect(labels[2]?.lines.join(" ")).toBe("and on BP medication")
	})

	it('treats Excel\'s rot="-60000000" on category labels as automatic rotation', () => {
		const names = Array.from({ length: 12 }, (_, k) => `Region number ${String(k + 1)}`)
		const plot =
			`<c:barChart><c:barDir val="col"/>${series(
				0,
				"S",
				names.map((_, k) => k + 1),
				names
			)}<c:axId val="1"/><c:axId val="2"/></c:barChart>` +
			AXES.replace(
				'<c:crossAx val="2"/>',
				'<c:txPr><a:bodyPr rot="-60000000" vert="horz"/><a:lstStyle/><a:p><a:endParaRPr/></a:p></c:txPr><c:crossAx val="2"/>'
			)
		const list = convert(plot).list
		const rotations = items(list, ItemKind.TEXT).flatMap(item => {
			const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

			return text.kind === "body" && /^Region/.test(text.paragraphs[0]?.runs[0]?.text ?? "") ? [text.body.rotation] : []
		})

		expect(rotations).toEqual(Array.from({ length: 12 }, () => -45))
	})

	it("paints a turned chart title turned once", () => {
		const title =
			'<c:title><c:tx><c:rich><a:bodyPr rot="-2700000"/><a:lstStyle/><a:p><a:r><a:t>Year</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>'
		const plot = `<c:barChart><c:barDir val="col"/>${series(0, "S", [1, 2, 3], CATS)}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}`
		const canvas = new RecordingCanvas()

		paintDrawingCanvas(canvas, drawingDataOf(convert(plot, title).list), IDENTITY, { image: () => undefined })

		const [a = 0, b = 0] = canvas.ops("fillText").find(call => call.args[0] === "Year")?.transform ?? []

		expect((Math.atan2(b, a) * 180) / Math.PI).toBeCloseTo(-45, 3)
	})

	it("centres an axis title with no alignment written along its axis", () => {
		const title =
			'<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr/></a:pPr><a:r><a:t>Year</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>'
		const left =
			'<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="l"><a:defRPr/></a:pPr><a:r><a:t>Year</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>'
		const alignOf = (axisTitle: string) => {
			const plot = `<c:barChart><c:barDir val="col"/>${series(0, "S", [1, 2, 3], CATS)}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES.replace('<c:axPos val="b"/>', `<c:axPos val="b"/>${axisTitle}`)}`
			const list = convert(plot).list

			return items(list, ItemKind.TEXT).flatMap(item => {
				const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

				return text.kind === "body" && text.paragraphs[0]?.runs[0]?.text === "Year" ? [text.paragraphs[0].align] : []
			})
		}

		expect(alignOf(title)).toEqual(["ctr"])
		expect(alignOf(left)).toEqual(["l"])
	})

	it("keeps category labels level when they fit", () => {
		const plot = `<c:barChart><c:barDir val="col"/>${series(0, "S", [1, 2, 3], CATS)}<c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}`
		const list = convert(plot).list
		const rotations = items(list, ItemKind.TEXT).flatMap(item => {
			const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

			return text.kind === "body" && CATS.includes(text.paragraphs[0]?.runs[0]?.text ?? "") ? [text.body.rotation] : []
		})

		expect(rotations).toEqual([0, 0, 0])
	})
})

describe("charts of 1904 workbooks", () => {
	it("formats date-valued tick and data labels in the 1904 date system", () => {
		const plotArea = `<c:scatterChart><c:scatterStyle val="marker"/><c:ser><c:idx val="0"/><c:order val="0"/><c:dLbls><c:numFmt formatCode="yyyy-mm-dd" sourceLinked="0"/><c:showVal val="1"/></c:dLbls><c:xVal>${numbers([0, 10])}</c:xVal><c:yVal>${numbers([100, 200])}</c:yVal></c:ser><c:axId val="5"/><c:axId val="6"/></c:scatterChart><c:valAx><c:axId val="5"/><c:scaling/><c:delete val="0"/><c:numFmt formatCode="yyyy-mm-dd" sourceLinked="0"/><c:axPos val="b"/><c:crossAx val="6"/></c:valAx><c:valAx><c:axId val="6"/><c:scaling/><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="5"/></c:valAx>`
		const part = new TextDecoder().decode(chartPart(plotArea)).replace("<c:roundedCorners", '<c:date1904 val="1"/><c:roundedCorners')
		const { list } = convertChart(context(), parseXml(new TextEncoder().encode(part)), 480 * EMU, 320 * EMU)
		const shown = texts(list)

		// Serial 0 is 1904-01-01 on the x axis; the data labels of 100 and 200 are days after it.
		expect(shown).toEqual(expect.arrayContaining(["1904-01-01", "1904-04-10", "1904-07-19"]))
		expect(shown.some(text => text.startsWith("1899") || text.startsWith("1900"))).toBe(false)
	})
})

describe("hostile chart caches and grids", () => {
	it("floors a fractional point index", () => {
		const categories = '<c:strRef><c:strCache><c:ptCount val="5"/><c:pt idx="1.5"><c:v>Half</c:v></c:pt></c:strCache></c:strRef>'
		const plotArea = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/><c:cat>${categories}</c:cat><c:val>${numbers([1, 2, 3])}</c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart>${AXES}`
		const result = convert(plotArea)

		expect(result.supported).toBe(true)
		expect(texts(result.list)).toContain("Half")
	})

	it("draws a large surface with many bands in bounded time", () => {
		const columns = 257
		let sers = ""

		for (let j = 0; j < 257; j++) {
			const values = Array.from({ length: columns }, (_, i) => i + j / 1000)

			sers += `<c:ser><c:idx val="${j}"/><c:order val="${j}"/><c:val>${numbers(values)}</c:val></c:ser>`
		}

		const axes =
			'<c:catAx><c:axId val="1"/><c:scaling/><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="999"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorUnit val="1"/><c:crossAx val="1"/></c:valAx><c:serAx><c:axId val="3"/><c:scaling/><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:serAx>'
		const plotArea = `<c:surfaceChart>${sers}<c:axId val="1"/><c:axId val="2"/><c:axId val="3"/></c:surfaceChart>${axes}`
		const start = cpuMs()
		const result = convert(plotArea)

		expect(result.supported).toBe(true)
		expect(cpuMs() - start).toBeLessThan(budget(1500))
	})
})
