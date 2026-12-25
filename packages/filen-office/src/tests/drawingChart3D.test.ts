import { describe, expect, it } from "vitest"
import { convertChart } from "../core/drawingml/chart/index"
import { readView3D } from "../core/drawingml/chart/view3d"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemInt, ItemKind, rgba } from "../core/drawingml/displayList"
import { drawingReader, D } from "../core/drawingml/reader"
import { parseXml } from "../core/xml/index"

const SCHEME: Readonly<Record<string, string>> = { tx1: "000000", bg1: "FFFFFF", accent1: "4472C4", accent2: "ED7D31", accent3: "A5A5A5" }
const EMU = 9525
const CATS = ["A", "B", "C"]
const AXES =
	'<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/><c:crosses val="autoZero"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="1"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>'

function chartPart(plotArea: string, extra: string): Uint8Array {
	return new TextEncoder().encode(
		`<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart>${extra}<c:plotArea><c:layout/>${plotArea}</c:plotArea></c:chart></c:chartSpace>`
	)
}

function numbers(values: readonly number[]): string {
	return `<c:numRef><c:f>S!A1</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("")}</c:numCache></c:numRef>`
}

function strings(values: readonly string[]): string {
	return `<c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="${values.length}"/>${values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("")}</c:strCache></c:strRef>`
}

function series(index: number, color: string, values: readonly number[], extra: string = ""): string {
	return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx>${strings([`S${index}`])}</c:tx><c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></c:spPr>${extra}<c:cat>${strings(CATS)}</c:cat><c:val>${numbers(values)}</c:val></c:ser>`
}

function convert(plotArea: string, extra: string = "", width: number = 480, height: number = 320) {
	const context = {
		list: new DrawingList(),
		theme: drawingTheme(undefined, name => SCHEME[name]),
		images: () => undefined,
		effects: false
	}

	return convertChart(context, parseXml(chartPart(plotArea, extra)), width * EMU, height * EMU)
}

function filledWith(list: DrawingList, color: number): number[] {
	const out: number[] = []

	for (let item = 0; item < list.itemCount; item++) {
		const paint = list.paints[list.itemInt(item, ItemInt.FILL)]

		if (list.kind(item) === ItemKind.PATH && paint?.kind === "solid" && paint.color === color) out.push(item)
	}

	return out
}

function bounds(list: DrawingList, item: number): { minX: number; minY: number; maxX: number; maxY: number } {
	const b = item * 4

	return {
		minX: list.itemBounds[b] ?? 0,
		minY: list.itemBounds[b + 1] ?? 0,
		maxX: list.itemBounds[b + 2] ?? 0,
		maxY: list.itemBounds[b + 3] ?? 0
	}
}

function strokedWith(list: DrawingList, color: number): number[] {
	const out: number[] = []

	for (let item = 0; item < list.itemCount; item++) {
		const stroke = list.strokes[list.itemInt(item, ItemInt.STROKE)]
		const paint = stroke === undefined ? undefined : list.paints[stroke.paint]

		if (list.kind(item) === ItemKind.PATH && paint?.kind === "solid" && paint.color === color) out.push(item)
	}

	return out
}

const RED_LINE = '<c:spPr><a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln></c:spPr>'

function bars(element: string, grouping: string, body: string, rest: string = "", direction: string = "col"): string {
	return `<c:${element}><c:barDir val="${direction}"/><c:grouping val="${grouping}"/><c:varyColors val="0"/>${body}${rest}<c:axId val="1"/><c:axId val="2"/></c:${element}>${AXES}`
}

describe("3D chart view", () => {
	it("reads c:view3D, else Office's angles for the plot kind", () => {
		const document = parseXml(
			chartPart("", '<c:view3D><c:rotX val="40"/><c:rotY val="-30"/><c:depthPercent val="5000"/><c:rAngAx val="1"/></c:view3D>')
		)
		const reader = drawingReader(document)
		const chart = reader.child(document.documentElement(), D.C, "chart")

		expect(readView3D(reader, chart, "bar3DChart")).toEqual({ rotX: 40, rotY: 330, depthPercent: 2000, heightPercent: 100 })
		expect(readView3D(reader, chart, "barChart")).toBeUndefined()

		const bare = parseXml(chartPart("", ""))
		const bareReader = drawingReader(bare)
		const bareChart = bareReader.child(bare.documentElement(), D.C, "chart")

		expect(readView3D(bareReader, bareChart, "bar3DChart")).toMatchObject({ rotX: 15, rotY: 20 })
		expect(readView3D(bareReader, bareChart, "pie3DChart")).toMatchObject({ rotX: 30, rotY: 0 })
	})
})

describe("3D bars", () => {
	it("sweeps each bar back along the view's depth, its top and side faces darkened under nearer fronts", () => {
		const { list, unsupported } = convert(bars("bar3DChart", "clustered", series(0, "112233", [1, 2, 3])))
		const own = filledWith(list, rgba("112233"))

		// Top faces, side faces, then the fronts over them.
		expect(own).toHaveLength(3)
		expect(unsupported).toEqual([])

		const [top, side, front] = own.map(item => bounds(list, item))

		if (top === undefined || side === undefined || front === undefined) throw new Error("missing faces")
		// rotX 15° and rotY 20°: the depth recedes up and to the right.
		expect(top.minY).toBeLessThan(front.minY)
		expect(side.maxX).toBeGreaterThan(front.maxX)
		expect(filledWith(list, rgba("000000", 0.15)).length).toBeGreaterThan(0)
		expect(filledWith(list, rgba("000000", 0.35)).length).toBeGreaterThan(0)
	})

	it("draws no faces for bars without a fill, only the outline of outlined ones", () => {
		const bare = (spPr: string, extra: string = "") =>
			`<c:ser><c:idx val="0"/><c:order val="0"/><c:spPr>${spPr}</c:spPr>${extra}<c:cat>${strings(CATS)}</c:cat><c:val>${numbers([2, 2, 2])}</c:val></c:ser>`
		const outline = '<a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>'
		const stacked = (base: string) =>
			convert(bars("bar3DChart", "stacked", base + series(1, "445566", [1, 1, 1]), '<c:overlap val="100"/>')).list
		const alone = (base: string) => convert(bars("bar3DChart", "clustered", base)).list
		const shades = (list: DrawingList) => [...filledWith(list, rgba("000000", 0.15)), ...filledWith(list, rgba("000000", 0.35))].length

		// The visible segment's top and side only.
		expect(shades(stacked(bare("<a:noFill/><a:ln><a:noFill/></a:ln>")))).toBe(2)
		expect(shades(alone(bare("<a:noFill/>")))).toBe(0)
		expect(shades(alone(bare(`<a:noFill/>${outline}`)))).toBe(0)
		expect(strokedWith(alone(bare(`<a:noFill/>${outline}`)), rgba("FF0000"))).toHaveLength(3)

		// A point without a fill of its own.
		const point = '<c:dPt><c:idx val="1"/><c:spPr><a:noFill/></c:spPr></c:dPt>'
		const filled = '<a:solidFill><a:srgbClr val="112233"/></a:solidFill>'

		expect(shades(alone(bare(filled, point)))).toBe(2)
	})

	it("draws bars flat when the view shows them face on", () => {
		const { list } = convert(
			bars("bar3DChart", "clustered", series(0, "112233", [1, 2, 3])),
			'<c:view3D><c:rotX val="0"/><c:rotY val="0"/></c:view3D>'
		)

		expect(filledWith(list, rgba("112233"))).toHaveLength(1)
	})

	it("stands series of standard grouping in rows, the first in front and drawn last", () => {
		const { list } = convert(bars("bar3DChart", "standard", series(0, "112233", [1, 2, 3]) + series(1, "445566", [1, 2, 3])))
		const front = filledWith(list, rgba("112233")).at(-1) ?? -1
		const back = filledWith(list, rgba("445566")).at(-1) ?? -1
		const near = bounds(list, front)
		const far = bounds(list, back)

		expect(back).toBeLessThan(front)
		// One bar per category at full width, the back row shifted up and right.
		expect(far.maxX - far.minX).toBeCloseTo(near.maxX - near.minX, 0)
		expect(far.minX).toBeGreaterThan(near.minX)
		expect(far.maxY).toBeLessThan(near.maxY)
	})

	it("moves a back row's error bars and trendline with its bars", () => {
		const back = `<c:errBars><c:errDir val="y"/><c:errBarType val="both"/><c:errValType val="fixedVal"/><c:noEndCap val="1"/><c:val val="1"/>${RED_LINE}</c:errBars>`
		const trend =
			'<c:trendline><c:spPr><a:ln w="12700"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:ln></c:spPr><c:trendlineType val="linear"/></c:trendline>'
		const { list } = convert(
			bars("bar3DChart", "standard", series(0, "112233", [10, 10, 10]) + series(1, "445566", [4, 4, 4], trend + back))
		)
		const row = bounds(list, filledWith(list, rgba("445566")).at(-1) ?? -1)
		const front = bounds(list, filledWith(list, rgba("112233")).at(-1) ?? -1)
		const errors = bounds(list, strokedWith(list, rgba("FF0000"))[0] ?? -1)
		const line = bounds(list, strokedWith(list, rgba("00FF00"))[0] ?? -1)

		// The back row stands up and to the right of the front one.
		expect(row.minX).toBeGreaterThan(front.minX)
		// Centred on the tops of the back bars, not the front plane's value of 4.
		expect((errors.minY + errors.maxY) / 2).toBeCloseTo(row.minY, 0)
		expect((errors.minX + errors.maxX) / 2).toBeCloseTo((row.minX + row.maxX) / 2, 0)
		expect((line.minY + line.maxY) / 2).toBeCloseTo(row.minY, 0)
		expect((line.minX + line.maxX) / 2).toBeCloseTo((row.minX + row.maxX) / 2, 0)
	})

	it("clips a back row's trendline to the row's own plane, not the front one", () => {
		const trend =
			'<c:trendline><c:spPr><a:ln w="12700"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:ln></c:spPr><c:trendlineType val="linear"/><c:forward val="0.5"/></c:trendline>'
		const { list } = convert(bars("bar3DChart", "standard", series(0, "112233", [4, 4, 4]) + series(1, "445566", [10, 10, 10], trend)))
		const row = bounds(list, filledWith(list, rgba("445566")).at(-1) ?? -1)
		const front = bounds(list, filledWith(list, rgba("112233")).at(-1) ?? -1)
		const lines = strokedWith(list, rgba("00FF00"))
		const line = bounds(list, lines[0] ?? -1)

		// At the top of the scale the line runs along the back bars' tops, above the front plane's top.
		expect(lines).toHaveLength(1)
		expect((line.minY + line.maxY) / 2).toBeCloseTo(row.minY, 0)
		expect(line.maxY).toBeLessThan(front.minY)
		// The forward extension runs half a category past the last back bar's centre.
		expect(line.maxX).toBeGreaterThan(row.maxX)
	})

	it("hides the faces a stacked segment hides against the next, below the axis too", () => {
		const { list } = convert(
			bars("bar3DChart", "stacked", series(0, "112233", [-2, -2, -2]) + series(1, "445566", [-1, -1, -1]), '<c:overlap val="100"/>')
		)
		const upper = filledWith(list, rgba("112233"))
		const lower = filledWith(list, rgba("445566"))

		// The upper segment shows its top at the axis; the lower one's top lies under it: only its side and front.
		expect(upper).toHaveLength(3)
		expect(lower).toHaveLength(2)

		const fronts = [upper.at(-1) ?? -1, lower.at(-1) ?? -1]
		const faces = [...upper.slice(0, -1), ...lower.slice(0, -1)]

		// Every front over every face.
		expect(Math.max(...faces)).toBeLessThan(Math.min(...fronts))
		expect(bounds(list, lower[0] ?? -1).maxX).toBeGreaterThan(bounds(list, lower[1] ?? -1).maxX)
	})

	it("hides a stack's inner faces where the column has segments on both sides of the axis", () => {
		const { list } = convert(
			bars("bar3DChart", "stacked", series(0, "112233", [2, 2, 2]) + series(1, "445566", [-1, -1, -1]), '<c:overlap val="100"/>')
		)

		// The positive segment shows its top; the negative one's top lies under the positive one.
		expect(filledWith(list, rgba("112233"))).toHaveLength(3)
		expect(filledWith(list, rgba("445566"))).toHaveLength(2)
	})

	it("paints faces from the back when they reach the next category's bars", () => {
		const { list } = convert(
			bars("bar3DChart", "clustered", series(0, "112233", [3, 1, 3]) + series(1, "445566", [1, 3, 1]), '<c:gapWidth val="0"/>'),
			'<c:view3D><c:rotX val="15"/><c:rotY val="20"/><c:depthPercent val="400"/></c:view3D>'
		)
		const first = filledWith(list, rgba("112233"))
		const second = filledWith(list, rgba("445566"))
		const fronts = [first.at(-1) ?? -1, second.at(-1) ?? -1]
		const faces = [...first.slice(0, -1), ...second.slice(0, -1)]

		expect(Math.max(...faces)).toBeLessThan(Math.min(...fronts))
		// Bar by bar, left to right: the second series' faces at the first category before the first series' at the
		// second.
		expect(first).toHaveLength(1 + 3 * 2)
		expect(second[0]).toBeLessThan(first[2] ?? -1)
		expect(bounds(list, second[0] ?? -1).minX).toBeLessThan(bounds(list, first[2] ?? -1).minX)
	})

	it("sweeps horizontal bars back the same way, the side face at the value end", () => {
		const { list } = convert(bars("bar3DChart", "clustered", series(0, "112233", [1, 2, 3]), "", "bar"))
		const own = filledWith(list, rgba("112233"))
		const [top, side, front] = own.map(item => bounds(list, item))

		if (top === undefined || side === undefined || front === undefined) throw new Error("missing faces")

		expect(own).toHaveLength(3)
		expect(top.minY).toBeLessThan(front.minY)
		expect(side.maxX).toBeGreaterThan(front.maxX)
	})

	it("hides a horizontal stack's buried side face below the axis", () => {
		const { list } = convert(
			bars(
				"bar3DChart",
				"stacked",
				series(0, "112233", [-2, -2, -2]) + series(1, "445566", [-1, -1, -1]),
				'<c:overlap val="100"/>',
				"bar"
			)
		)

		// The depth recedes right: the face at the axis end shows on the inner segment only.
		expect(filledWith(list, rgba("112233"))).toHaveLength(3)
		expect(filledWith(list, rgba("445566"))).toHaveLength(2)
	})

	it("keeps flat bars as they were", () => {
		const { list } = convert(bars("barChart", "clustered", series(0, "112233", [1, 2, 3])))

		expect(filledWith(list, rgba("112233"))).toHaveLength(1)
	})

	it("reports what is still approximated: other bar shapes, 3D lines and areas", () => {
		expect(convert(bars("bar3DChart", "clustered", series(0, "112233", [1, 2, 3]), '<c:shape val="cylinder"/>')).unsupported).toEqual([
			"bar3DChart:shape"
		])
		expect(
			convert(
				`<c:line3DChart><c:grouping val="standard"/>${series(0, "112233", [1, 2, 3])}<c:axId val="1"/><c:axId val="2"/></c:line3DChart>${AXES}`
			).unsupported
		).toEqual(["line3DChart"])
	})
})

describe("3D pies", () => {
	const pie = (extra: string = "", explosion: string = "") =>
		convert(`<c:pie3DChart><c:varyColors val="0"/>${series(0, "112233", [1, 1, 2], explosion)}</c:pie3DChart>`, extra, 400, 400)

	it("tilts the disc by its elevation and shows the front of its rim", () => {
		const { list } = pie()
		const own = filledWith(list, rgba("112233"))
		const tops = own.slice(-3).map(item => bounds(list, item))
		const minX = Math.min(...tops.map(b => b.minX))
		const maxX = Math.max(...tops.map(b => b.maxX))
		const minY = Math.min(...tops.map(b => b.minY))
		const maxY = Math.max(...tops.map(b => b.maxY))

		// Three tops, plus a rim face for each slice reaching the front half.
		expect(own.length).toBeGreaterThan(3)
		// A 30° elevation squashes the disc to half its height.
		expect((maxY - minY) / (maxX - minX)).toBeCloseTo(0.5, 1)
		expect(filledWith(list, rgba("000000", 0.35)).length).toBeGreaterThan(0)
		// Not exploded: no cut faces.
		expect(filledWith(list, rgba("000000", 0.15))).toHaveLength(0)
	})

	it("turns the slices clockwise by rotY", () => {
		const point = '<c:dPt><c:idx val="0"/><c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr></c:dPt>'
		const firstTop = (extra: string) => {
			const { list } = pie(extra, point)

			return bounds(list, filledWith(list, rgba("FF0000")).at(-1) ?? -1)
		}
		const still = firstTop('<c:view3D><c:rotX val="30"/><c:rotY val="0"/></c:view3D>')
		const turned = firstTop('<c:view3D><c:rotX val="30"/><c:rotY val="90"/></c:view3D>')

		// The first quarter starts at twelve o'clock, then at three: from the top right to the bottom right.
		expect((turned.minY + turned.maxY) / 2).toBeGreaterThan((still.minY + still.maxY) / 2)
		expect(turned.minX).toBeCloseTo(still.minX, 0)
	})

	it("shows the cut faces of an exploded pie", () => {
		const { list } = pie("", '<c:explosion val="20"/>')

		expect(filledWith(list, rgba("000000", 0.15)).length).toBeGreaterThan(0)
	})

	it("draws no rim or cut faces for a slice without a fill", () => {
		const point = (k: number) => `<c:dPt><c:idx val="${k}"/><c:explosion val="20"/><c:spPr><a:noFill/></c:spPr></c:dPt>`
		const shades = (extra: string) => {
			const { list } = pie("", extra)

			return filledWith(list, rgba("000000", 0.15)).length + filledWith(list, rgba("000000", 0.35)).length
		}

		expect(shades(point(2))).toBeGreaterThan(0)
		expect(shades(point(0) + point(1) + point(2))).toBe(0)
	})

	it("draws a flat pie as before", () => {
		const { list } = convert(`<c:pieChart><c:varyColors val="0"/>${series(0, "112233", [1, 1, 2])}</c:pieChart>`, "", 400, 400)

		expect(filledWith(list, rgba("112233"))).toHaveLength(3)
	})
})
