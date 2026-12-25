import { describe, expect, it } from "vitest"
import { convertChart } from "../core/drawingml/chart/index"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemFloat, ItemInt, ItemKind, PATH_COMMAND_COORDS, PathCommand, rgba } from "../core/drawingml/displayList"
import type { PaintContext } from "../core/drawingml/fill"
import { parseXml } from "../core/xml/index"

// Where a plot draws its points: scatter and bubble points beyond a fixed axis, labels of x values and of bars without
// a length, radar rings with missing values.

const SCHEME: Readonly<Record<string, string>> = { tx1: "000000", bg1: "FFFFFF", accent1: "4472C4", accent2: "ED7D31" }
const EMU = 9525
const RED = rgba("FF0000")
const GREEN = rgba("00FF00")

function convert(plotArea: string, chart: string = "", matrix?: readonly number[], width: number = 480, height: number = 320): DrawingList {
	const context: PaintContext = {
		list: new DrawingList(),
		theme: drawingTheme(undefined, name => SCHEME[name]),
		images: () => undefined,
		effects: false
	}
	const part = `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:layout/>${plotArea}</c:plotArea>${chart}</c:chart></c:chartSpace>`

	return convertChart(context, parseXml(new TextEncoder().encode(part)), width * EMU, height * EMU, undefined, matrix).list
}

function numbers(values: readonly (number | null)[], format: string = "General"): string {
	const points = values.map((value, index) => (value === null ? "" : `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`)).join("")

	return `<c:numRef><c:f>S!A1</c:f><c:numCache><c:formatCode>${format}</c:formatCode><c:ptCount val="${values.length}"/>${points}</c:numCache></c:numRef>`
}

function strings(values: readonly string[]): string {
	return `<c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="${values.length}"/>${values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("")}</c:strCache></c:strRef>`
}

const line = (color: string): string => `<c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln></c:spPr>`

interface Range {
	readonly min?: number
	readonly max?: number
	readonly reversed?: boolean
	readonly extra?: string
}

function axis(kind: "catAx" | "valAx", id: number, cross: number, side: string, range: Range = {}): string {
	const bounds = `${range.max === undefined ? "" : `<c:max val="${range.max}"/>`}${range.min === undefined ? "" : `<c:min val="${range.min}"/>`}`

	return `<c:${kind}><c:axId val="${id}"/><c:scaling><c:orientation val="${range.reversed === true ? "maxMin" : "minMax"}"/>${bounds}</c:scaling><c:delete val="0"/><c:axPos val="${side}"/>${range.extra ?? ""}<c:crossAx val="${cross}"/><c:crosses val="autoZero"/></c:${kind}>`
}

// The path items filled or stroked with a solid `color`.
function painted(list: DrawingList, color: number, use: "fill" | "stroke"): number[] {
	const out: number[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.PATH) continue

		const paint =
			list.paints[use === "fill" ? list.itemInt(item, ItemInt.FILL) : (list.strokes[list.itemInt(item, ItemInt.STROKE)]?.paint ?? -1)]

		if (paint?.kind === "solid" && paint.color === color) out.push(item)
	}

	return out
}

interface Subpath {
	readonly points: number[]
	closed: boolean
}

// Each subpath of a path item with the points its commands end at.
function subpaths(list: DrawingList, item: number): Subpath[] {
	const first = list.itemInt(item, ItemInt.FIRST_COMMAND)
	const count = list.itemInt(item, ItemInt.COMMAND_COUNT)
	const out: Subpath[] = []
	let coord = list.itemInt(item, ItemInt.FIRST_COORD)

	for (let k = first; k < first + count; k++) {
		const command = list.commands[k] ?? 0
		const used = PATH_COMMAND_COORDS[command] ?? 0
		const last = out.at(-1)

		if (command === PathCommand.MOVE) out.push({ points: [list.coords[coord] ?? 0, list.coords[coord + 1] ?? 0], closed: false })
		else if (command === PathCommand.CLOSE) {
			if (last !== undefined) last.closed = true
		} else last?.points.push(list.coords[coord + used - 2] ?? 0, list.coords[coord + used - 1] ?? 0)

		coord += used
	}

	return out
}

interface Label {
	readonly text: string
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

		out.push({
			text: text?.kind === "body" ? text.paragraphs.map(p => p.runs.map(r => r.text).join("")).join("\n") : "",
			x: list.itemFloat(item, ItemFloat.X),
			y: list.itemFloat(item, ItemFloat.Y),
			w: list.itemFloat(item, ItemFloat.WIDTH),
			h: list.itemFloat(item, ItemFloat.HEIGHT)
		})
	}

	return out
}

// The plot rectangle, from the box of a series' path item.
function plotRect(list: DrawingList, item: number): { x0: number; y0: number; x1: number; y1: number } {
	const x0 = list.itemFloat(item, ItemFloat.X)
	const y0 = list.itemFloat(item, ItemFloat.Y)

	return { x0, y0, x1: x0 + list.itemFloat(item, ItemFloat.WIDTH), y1: y0 + list.itemFloat(item, ItemFloat.HEIGHT) }
}

const VALUE_LABELS = '<c:dLbls><c:numFmt formatCode="&quot;y&quot;0" sourceLinked="0"/><c:showVal val="1"/></c:dLbls>'
const X_LABELS = '<c:dLbls><c:showVal val="0"/><c:showCatName val="1"/></c:dLbls>'

describe("points beyond a fixed axis", () => {
	const RANGE = { x: { min: 0, max: 10 }, y: { min: 0, max: 100 } }
	const marker =
		'<c:marker><c:symbol val="square"/><c:size val="4"/><c:spPr><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:marker>'
	const errors = `<c:errBars><c:errDir val="y"/><c:errBarType val="both"/><c:errValType val="fixedVal"/><c:noEndCap val="1"/><c:val val="1"/>${line("0000FF")}</c:errBars>`
	const scatter = (
		xs: readonly number[],
		ys: readonly (number | null)[],
		extra: string = "",
		range: { readonly x: Range; readonly y: Range } = RANGE,
		smooth: string = ""
	): string =>
		`<c:scatterChart><c:scatterStyle val="lineMarker"/><c:ser><c:idx val="0"/><c:order val="0"/>${line("FF0000")}${marker}${extra}<c:xVal>${numbers(xs)}</c:xVal><c:yVal>${numbers(ys)}</c:yVal>${smooth}</c:ser><c:axId val="1"/><c:axId val="2"/></c:scatterChart>${axis("valAx", 1, 2, "b", range.x)}${axis("valAx", 2, 1, "l", range.y)}`

	it("cuts a scatter line at the plot's edge and leaves out the markers, labels and error bars beyond it", () => {
		const list = convert(scatter([1, 2, 3, 40], [10, 20, 500, 15], VALUE_LABELS + errors))
		const item = painted(list, RED, "stroke")[0] ?? -1
		const rect = plotRect(list, item)
		const parts = subpaths(list, item)

		// The segment between the two hidden points misses the plot.
		expect(parts.map(part => part.points.length)).toEqual([6])

		for (const { points } of parts)
			for (let k = 0; k < points.length; k += 2) {
				expect(points[k]).toBeGreaterThanOrEqual(rect.x0 - 0.51)
				expect(points[k]).toBeLessThanOrEqual(rect.x1 + 0.51)
				expect(points[k + 1]).toBeGreaterThanOrEqual(rect.y0 - 0.51)
				expect(points[k + 1]).toBeLessThanOrEqual(rect.y1 + 0.51)
			}

		// The line still leaves through the top on its way to the hidden point.
		expect(parts[0]?.points[5]).toBeCloseTo(rect.y0, -0.5)
		expect(subpaths(list, painted(list, GREEN, "fill")[0] ?? -1)).toHaveLength(2)
		expect(subpaths(list, painted(list, rgba("0000FF"), "stroke")[0] ?? -1)).toHaveLength(2)
		expect(
			labels(list)
				.map(label => label.text)
				.filter(text => text.startsWith("y"))
		).toEqual(["y10", "y20"])
	})

	it("keeps points exactly on the plot's edges, reversed axes too", () => {
		for (const reversed of [false, true]) {
			const list = convert(
				scatter([0, 5, 10, 20], [100, 0, 100, 100], VALUE_LABELS, {
					x: { min: 0, max: 10, reversed },
					y: { min: 0, max: 100, reversed }
				})
			)

			expect(subpaths(list, painted(list, GREEN, "fill")[0] ?? -1)).toHaveLength(3)

			// The segment along the plot's edge to the hidden point ends where the plot does.
			const parts = subpaths(list, painted(list, RED, "stroke")[0] ?? -1)
			const points = parts[0]?.points ?? []

			expect(parts).toHaveLength(1)
			expect(points).toHaveLength(8)
			expect(Math.abs((points[6] ?? 0) - (points[4] ?? 0))).toBeLessThanOrEqual(0.51)
		}
	})

	it("keeps points on bounds with more decimals than the scale has, at every size", () => {
		const sizes = [
			[480, 288],
			[960, 540],
			[1200, 700]
		] as const

		for (const [width, height] of sizes) {
			const end = { x: { min: 0, max: 5.044 }, y: { min: 0, max: 100 } }
			const times = { x: { min: 45000.25, max: 45364.45 }, y: { min: 1, max: 3.004 } }
			const shown = (plotArea: string): string[] => {
				const list = convert(plotArea, "", undefined, width, height)
				const names = labels(list)
					.map(label => label.text)
					.filter(text => text.startsWith("y"))

				expect(subpaths(list, painted(list, GREEN, "fill")[0] ?? -1)).toHaveLength(names.length)

				return names
			}

			expect(shown(scatter([1, 3, 5.044], [10, 20, 30], VALUE_LABELS, end))).toEqual(["y10", "y20", "y30"])
			expect(shown(scatter([45000.25, 45100, 45364.45], [1, 2, 3.004], VALUE_LABELS, times))).toEqual(["y1", "y2", "y3"])
			// Beyond the bound the file gives, by more than it was rounded.
			expect(shown(scatter([1, 3, 5.2], [10, 20, 30], VALUE_LABELS, end))).toEqual(["y10", "y20"])
		}
	})

	it("runs the line to a point on such a bound when another point is out of range", () => {
		const list = convert(
			scatter([1, 5.044, 9], [10, 20, 30], "", { x: { min: 0, max: 5.044 }, y: { min: 0, max: 100 } }),
			"",
			undefined,
			1200,
			700
		)
		const points = subpaths(list, painted(list, RED, "stroke")[0] ?? -1)[0]?.points ?? []
		const markers = subpaths(list, painted(list, GREEN, "fill")[0] ?? -1)
		const second = markers[1]?.points ?? []

		expect(markers).toHaveLength(2)
		expect(points[2]).toBeCloseTo((Math.min(second[0] ?? 0, second[2] ?? 0) + Math.max(second[0] ?? 0, second[2] ?? 0)) / 2, 3)
	})

	it("joins the points around a blank under c:dispBlanksAs span when a point is out of range", () => {
		const list = convert(scatter([1, 2, 3, 40], [10, null, 30, 30]), '<c:dispBlanksAs val="span"/>')
		const gap = convert(scatter([1, 2, 3, 40], [10, null, 30, 30]), '<c:dispBlanksAs val="gap"/>')

		expect(subpaths(list, painted(list, RED, "stroke")[0] ?? -1).map(part => part.points.length)).toEqual([6])
		expect(subpaths(gap, painted(gap, RED, "stroke")[0] ?? -1).map(part => part.points.length)).toEqual([4])
	})

	it("clips a smoothed scatter line to the plot, placed as the chart is", () => {
		const smooth = '<c:smooth val="1"/>'
		const matrix = [2, 0, 0, 2, 100, 50]
		const list = convert(scatter([1, 2, 3, 4], [10, 20, 500, 15], "", RANGE, smooth), "", matrix)
		const item = painted(list, RED, "stroke")[0] ?? -1
		const rect = plotRect(list, item)
		const clip = list.itemClip(item)

		expect(clip).toBeGreaterThanOrEqual(0)
		expect(list.clips[clip]?.matrix).toEqual(matrix)
		// The clip lies on the plot's edge, with room for the line's own width.
		expect(list.clipBounds[clip * 4 + 1]).toBeLessThanOrEqual(rect.y0 * 2 + 50)
		expect(list.clipBounds[clip * 4 + 1]).toBeGreaterThan(rect.y0 * 2 + 50 - 5)

		const inside = convert(scatter([1, 2, 3, 4], [10, 20, 50, 15], "", RANGE, smooth))

		expect(inside.clips).toHaveLength(0)
	})

	it("draws a scatter in range as one unbroken path", () => {
		const list = convert(scatter([0.1, 0.7, 1.3, 9.9], [3.3, 99.7, 0.1, 71.3]))

		expect(subpaths(list, painted(list, RED, "stroke")[0] ?? -1).map(part => part.points.length)).toEqual([8])
		expect(list.clips).toHaveLength(0)
	})

	const bubbles = (xs: readonly number[], ys: readonly number[], sizes: readonly number[]): string =>
		`<c:bubbleChart><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/><c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>${VALUE_LABELS}<c:xVal>${numbers(xs)}</c:xVal><c:yVal>${numbers(ys)}</c:yVal><c:bubbleSize>${numbers(sizes)}</c:bubbleSize></c:ser><c:axId val="1"/><c:axId val="2"/></c:bubbleChart>${axis("valAx", 1, 2, "b", RANGE.x)}${axis("valAx", 2, 1, "l", RANGE.y)}`

	it("leaves out bubbles centred beyond the plot and cuts those reaching past it", () => {
		const list = convert(bubbles([5, 5, 5, 40], [50, 99, 500, 50], [4, 4, 4, 4]))
		const drawn = painted(list, RED, "fill")

		expect(drawn).toHaveLength(2)
		expect(drawn.map(item => list.itemClip(item) >= 0)).toEqual([false, true])
		expect(
			labels(list)
				.map(label => label.text)
				.filter(text => text.startsWith("y"))
		).toEqual(["y50", "y99"])

		// Nothing hidden: nothing cut.
		expect(convert(bubbles([5, 5], [50, 99], [4, 4])).clips).toHaveLength(0)
	})
})

describe("x value labels", () => {
	const xySeries = (index: number, xs: string, count: number, bubble: boolean): string => {
		const ys = Array.from({ length: count }, () => 1)

		return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/>${X_LABELS}${xs}<c:yVal>${numbers(ys)}</c:yVal>${bubble ? `<c:bubbleSize>${numbers(ys)}</c:bubbleSize>` : ""}</c:ser>`
	}
	const plot = (body: string, bubble: boolean, x: Range = {}): string =>
		`${bubble ? `<c:bubbleChart>${body}<c:axId val="1"/><c:axId val="2"/></c:bubbleChart>` : `<c:scatterChart><c:scatterStyle val="lineMarker"/>${body}<c:axId val="1"/><c:axId val="2"/></c:scatterChart>`}${axis("valAx", 1, 2, "b", x)}${axis("valAx", 2, 1, "l")}`
	const xVal = (values: string): string => `<c:xVal>${values}</c:xVal>`
	// The data labels follow the axes' tick labels.
	const lastLabels = (list: DrawingList, count: number): string[] =>
		labels(list)
			.slice(-count)
			.map(label => label.text)

	it("names each point by its own series' x value", () => {
		for (const bubble of [false, true]) {
			const body =
				xySeries(0, xVal(numbers([1, 2, 3])), 3, bubble) +
				xySeries(1, xVal(numbers([4, 5.5, 6, 7], "0.0")), 4, bubble) +
				xySeries(2, xVal(strings(["p", "q"])), 2, bubble)

			expect(lastLabels(convert(plot(body, bubble)), 9)).toEqual(["1", "2", "3", "4.0", "5.5", "6.0", "7.0", "p", "q"])
		}
	})

	it("uses the axis's own number format, and the point's number without x values", () => {
		const format = '<c:numFmt formatCode="0.00" sourceLinked="0"/>'
		const body = xySeries(0, "", 2, false) + xySeries(1, xVal(numbers([4, 5])), 2, false)

		expect(lastLabels(convert(plot(body, false, { extra: format })), 4)).toEqual(["1", "2", "4.00", "5.00"])
	})
})

describe("labels of bars without a length", () => {
	const bars = (
		values: readonly number[],
		position: string,
		value: Range & { readonly direction?: "bar" | "col" } = {},
		category: Range = {}
	): string => {
		const horizontal = value.direction === "bar"
		const own = `<c:dLbls><c:numFmt formatCode="&quot;v&quot;0;&quot;v&quot;-0" sourceLinked="0"/><c:dLblPos val="${position}"/><c:showVal val="1"/></c:dLbls>`

		return `<c:barChart><c:barDir val="${value.direction ?? "col"}"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/><c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>${own}<c:cat>${strings(["a", "b", "c"])}</c:cat><c:val>${numbers(values)}</c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart>${axis("catAx", 1, 2, horizontal ? "l" : "b", category)}${axis("valAx", 2, 1, horizontal ? "b" : "l", value)}`
	}
	const label = (list: DrawingList, text: string): Label => {
		const found = labels(list).find(entry => entry.text === text)

		if (found === undefined) throw new Error(`no label ${text}`)

		return found
	}
	const plotOf = (list: DrawingList) => plotRect(list, painted(list, RED, "fill")[0] ?? -1)
	const overlap = (a: Label, b: Label): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
	// Columns stacked to 100%, the second series' labels under their own format.
	const stackedBars = (first: readonly number[], second: readonly number[], third: readonly number[], position: string): string => {
		const series = [first, second, third].map(
			(values, index) =>
				`<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr><c:dLbls><c:numFmt formatCode="&quot;${"vwx"[index]}&quot;0" sourceLinked="0"/><c:dLblPos val="${position}"/><c:showVal val="1"/></c:dLbls><c:cat>${strings(["a", "b", "c"])}</c:cat><c:val>${numbers(values)}</c:val></c:ser>`
		)

		return `<c:barChart><c:barDir val="col"/><c:grouping val="percentStacked"/>${series.join("")}<c:overlap val="100"/><c:axId val="1"/><c:axId val="2"/></c:barChart>${axis("catAx", 1, 2, "b")}${axis("valAx", 2, 1, "l")}`
	}

	it("puts a zero column's label above the axis", () => {
		for (const position of ["outEnd", "inEnd", "inBase"]) {
			const list = convert(bars([5, 0, 3], position))
			const zero = label(list, "v0")

			expect(zero.y + zero.h, position).toBeLessThanOrEqual(plotOf(list).y1)
		}

		const centred = convert(bars([5, 0, 3], "ctr"))
		const zero = label(centred, "v0")

		expect(zero.y + zero.h / 2).toBeCloseTo(plotOf(centred).y1, 3)
	})

	it("puts it on the higher values' side of horizontal and reversed bars", () => {
		for (const position of ["outEnd", "inEnd", "inBase"]) {
			const across = convert(bars([5, 0, 3], position, { direction: "bar" }))

			expect(label(across, "v0").x, position).toBeGreaterThanOrEqual(plotOf(across).x0)

			const reversed = convert(bars([5, 0, 3], position, { direction: "bar", reversed: true }))
			const zero = label(reversed, "v0")

			expect(zero.x + zero.w, position).toBeLessThanOrEqual(plotOf(reversed).x1)

			const down = convert(bars([5, 0, 3], position, { reversed: true }))

			expect(label(down, "v0").y, position).toBeGreaterThanOrEqual(plotOf(down).y0)
		}
	})

	it("keeps the label of a negative value cut off at the axis's end on its side", () => {
		const list = convert(bars([5, -2, 3], "outEnd", { min: 0 }))

		expect(label(list, "v-2").y).toBeGreaterThanOrEqual(plotOf(list).y1)

		const inside = convert(bars([5, -2, 3], "inEnd", { min: 0 }))
		const cut = label(inside, "v-2")

		expect(cut.y + cut.h).toBeLessThanOrEqual(plotOf(inside).y1)
	})

	it("puts the label of a value below the axis's minimum above the axis", () => {
		for (const value of [0, 5])
			for (const position of ["outEnd", "inEnd", "inBase"]) {
				const list = convert(bars([50, value, 30], position, { min: 10 }))
				const low = label(list, `v${value}`)

				expect(low.y + low.h, `${position} ${value}`).toBeLessThanOrEqual(plotOf(list).y1)
				expect(overlap(low, label(list, "b"))).toBe(false)
			}
	})

	it("keeps a zero label off the category names where the axis ends at zero", () => {
		for (const position of ["outEnd", "inEnd", "inBase"]) {
			const columns = convert(bars([-5, 0, -3], position))
			const above = label(columns, "v0")

			// Moved down into the chart, which has no title to give it room.
			expect(above.y, position).toBe(0)
			expect(above.y + above.h, position).toBeLessThan(label(columns, "b").y + 1)

			const across = convert(bars([-5, 0, -3], position, { direction: "bar" }))
			const beside = label(across, "v0")

			expect(beside.x, position).toBeGreaterThanOrEqual(plotOf(across).x1)
			expect(overlap(beside, label(across, "b")), position).toBe(false)
		}
	})

	it("goes to the lower side where the category names stand on the higher one", () => {
		const high = '<c:tickLblPos val="high"/>'

		for (const direction of ["col", "bar"] as const) {
			const horizontal = direction === "bar"
			const list = convert(bars([-5, 0, -3], "outEnd", { direction }, { extra: high }))
			const zero = label(list, "v0")
			const rect = plotOf(list)

			if (horizontal) expect(zero.x + zero.w).toBeLessThanOrEqual(rect.x1)
			else expect(zero.y).toBeGreaterThanOrEqual(rect.y0)

			expect(overlap(zero, label(list, "b"))).toBe(false)
		}

		// The names at the other end of the plot are no reason to.
		const list = convert(bars([5, 0, 3], "outEnd", {}, { extra: high }))
		const zero = label(list, "v0")

		expect(zero.y + zero.h).toBeLessThanOrEqual(plotOf(list).y1)
	})

	it("keeps the label of an empty stacked segment off its neighbours'", () => {
		const last = convert(stackedBars([5, 4, 3], [5, 0, 3], [0, 0, 0], "inEnd"))
		const zero = labels(last).filter(entry => entry.text === "w0")[0]

		expect(zero?.y).toBeLessThan(label(last, "v4").y)

		const middle = convert(stackedBars([5, 4, 3], [5, 0, 3], [2, 7, 2], "inBase"))

		expect(overlap(label(middle, "w0"), label(middle, "x7"))).toBe(false)
		expect(overlap(label(middle, "w0"), label(middle, "v4"))).toBe(false)
	})
})

describe("radar rings with missing values", () => {
	const radar = (values: readonly (number | null)[], blanks: string, style: string = "marker"): Subpath[] => {
		const cats = strings(["a", "b", "c", "d", "e", "f"])
		const list = convert(
			`<c:radarChart><c:radarStyle val="${style}"/><c:ser><c:idx val="0"/><c:order val="0"/>${line("FF0000")}<c:cat>${cats}</c:cat><c:val>${numbers(values)}</c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:radarChart>${axis("catAx", 1, 2, "b")}${axis("valAx", 2, 1, "l")}`,
			`<c:dispBlanksAs val="${blanks}"/>`
		)

		return subpaths(list, painted(list, RED, "stroke")[0] ?? -1)
	}
	const full = radar([5, 5, 5, 5, 5, 5], "gap")
	const spoke = (k: number): number[] => (full[0]?.points ?? []).slice(k * 2, k * 2 + 2)

	it("leaves the ring open at a gap, joined through the first spoke", () => {
		expect(full).toEqual([{ points: [0, 1, 2, 3, 4, 5].flatMap(spoke), closed: true }])
		expect(radar([5, 5, null, 5, 5, 5], "gap")).toEqual([{ points: [3, 4, 5, 0, 1].flatMap(spoke), closed: false }])
		expect(radar([null, 5, 5, 5, 5, 5], "gap")).toEqual([{ points: [1, 2, 3, 4, 5].flatMap(spoke), closed: false }])
		expect(radar([5, 5, null, 5, 5, null], "gap")).toEqual([
			{ points: [3, 4].flatMap(spoke), closed: false },
			{ points: [0, 1].flatMap(spoke), closed: false }
		])
		// A series shorter than the web.
		expect(radar([5, 5, 5, 5], "gap")).toEqual([{ points: [0, 1, 2, 3].flatMap(spoke), closed: false }])
	})

	it("closes the ring over the gap when blanks are spanned", () => {
		expect(radar([5, 5, null, 5, 5, 5], "span")).toEqual([{ points: [0, 1, 3, 4, 5].flatMap(spoke), closed: true }])
	})

	it("closes the ring through the centre when blanks are zero or it is filled, past the last value too", () => {
		const centre = radar([5, 5, 0, 5, 5, 5], "gap")[0]?.points.slice(4, 6) ?? []

		for (const [blanks, style] of [
			["zero", "marker"],
			["gap", "filled"]
		] as const) {
			expect(radar([5, 5, null, 5, 5, 5], blanks, style)).toEqual([
				{ points: [spoke(0), spoke(1), centre, spoke(3), spoke(4), spoke(5)].flat(), closed: true }
			])
			expect(radar([5, 5, 5, 5, 5, null], blanks, style)).toEqual([
				{ points: [...[0, 1, 2, 3, 4].flatMap(spoke), ...centre], closed: true }
			])
			// A series shorter than the web.
			expect(radar([5, 5, 5, 5], blanks, style)).toEqual([
				{ points: [...[0, 1, 2, 3].flatMap(spoke), ...centre, ...centre], closed: true }
			])
			// Without any value there is nothing to draw.
			expect(radar([null, null, null, null, null, null], blanks, style)).toEqual([])
		}
	})
})
