import { describe, expect, it } from "vitest"
import { axisSides, axisState, crossingPosition, fitCategoryLabels, proportionalWidth, type AxisState } from "../core/drawingml/chart/axes"
import { PX_PER_PT, estimateHeight } from "../core/drawingml/chart/builder"
import { convertChart } from "../core/drawingml/chart/index"
import type { Axis } from "../core/drawingml/chart/model"
import { drawingTheme } from "../core/drawingml/color"
import { DrawingList, ItemFloat, ItemInt, ItemKind, type DrawingText } from "../core/drawingml/displayList"
import type { PaintContext } from "../core/drawingml/fill"
import { DEFAULT_TEXT } from "../core/drawingml/text"
import { parseXml } from "../core/xml/index"

// Where a chart's axes put their lines, tick labels and titles, and the room they are given.

const EMU = 9525
const WIDTH = 480
const HEIGHT = 320
const NS =
	'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
// Fills the plot area, so its item is the plot rectangle.
const PLOT_FILL = '<c:spPr><a:solidFill><a:srgbClr val="123456"/></a:solidFill></c:spPr>'

interface Box {
	readonly text: string
	readonly x: number
	readonly y: number
	readonly w: number
	readonly h: number
	readonly rotation: number
}

interface AxisOptions {
	readonly side?: string
	readonly reversed?: boolean
	readonly crosses?: string
	readonly labels?: string
	readonly rotation?: number
	readonly extra?: string
}

function axis(kind: "cat" | "val", id: number, cross: number, options: AxisOptions): string {
	const { side, reversed = false, crosses = '<c:crosses val="autoZero"/>', labels = "nextTo", rotation, extra = "" } = options
	const txPr =
		rotation === undefined
			? ""
			: `<c:txPr><a:bodyPr rot="${String(rotation * 60000)}"/><a:lstStyle/><a:p><a:endParaRPr/></a:p></c:txPr>`

	return `<c:${kind}Ax><c:axId val="${String(id)}"/><c:scaling><c:orientation val="${reversed ? "maxMin" : "minMax"}"/></c:scaling><c:delete val="0"/><c:axPos val="${side ?? (kind === "cat" ? "b" : "l")}"/>${extra}<c:majorTickMark val="out"/><c:tickLblPos val="${labels}"/>${txPr}<c:crossAx val="${String(cross)}"/>${crosses}</c:${kind}Ax>`
}

function strings(values: readonly string[]): string {
	return `<c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="${String(values.length)}"/>${values.map((value, k) => `<c:pt idx="${String(k)}"><c:v>${value}</c:v></c:pt>`).join("")}</c:strCache></c:strRef>`
}

function plot(
	names: readonly string[],
	values: readonly number[],
	direction: "col" | "bar",
	ids: readonly [number, number] = [1, 2]
): string {
	const points = values.map((value, k) => `<c:pt idx="${String(k)}"><c:v>${String(value)}</c:v></c:pt>`).join("")

	return `<c:barChart><c:barDir val="${direction}"/><c:grouping val="clustered"/><c:ser><c:idx val="${String(ids[0])}"/><c:order val="${String(ids[0])}"/><c:cat>${strings(names)}</c:cat><c:val><c:numRef><c:f>S!B1</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${String(values.length)}"/>${points}</c:numCache></c:numRef></c:val></c:ser><c:axId val="${String(ids[0])}"/><c:axId val="${String(ids[1])}"/></c:barChart>`
}

// The plot rectangle and every text box of a chart.
function layout(plotArea: string): { plot: Box; boxes: Box[] } {
	const context: PaintContext = {
		list: new DrawingList(),
		theme: drawingTheme(undefined, () => "000000"),
		images: () => undefined,
		effects: false
	}
	const part = `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${NS}><c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:layout/>${plotArea}${PLOT_FILL}</c:plotArea></c:chart></c:chartSpace>`
	const list = convertChart(context, parseXml(new TextEncoder().encode(part)), WIDTH * EMU, HEIGHT * EMU).list
	const boxes: Box[] = []
	let filled: Box | undefined

	for (let item = 0; item < list.itemCount; item++) {
		const box = {
			x: list.itemFloat(item, ItemFloat.X),
			y: list.itemFloat(item, ItemFloat.Y),
			w: list.itemFloat(item, ItemFloat.WIDTH),
			h: list.itemFloat(item, ItemFloat.HEIGHT)
		}

		if (list.kind(item) === ItemKind.TEXT) {
			const text = list.texts[list.itemInt(item, ItemInt.REF)] as DrawingText

			if (text.kind === "body")
				boxes.push({
					...box,
					text: text.paragraphs.map(p => p.runs.map(r => r.text).join("")).join("\n"),
					rotation: text.body.rotation
				})
		} else {
			const paint = list.paints[list.itemInt(item, ItemInt.FILL)]

			if (paint?.kind === "solid" && paint.color === 0x123456ff) filled = { ...box, text: "", rotation: 0 }
		}
	}

	if (filled === undefined) throw new Error("no plot area")

	return { plot: filled, boxes }
}

// The box a quarter-turned (or level) text covers once turned about its centre.
function drawn(box: Box): Box {
	return Math.abs(box.rotation) === 90
		? { ...box, x: box.x + (box.w - box.h) / 2, y: box.y + (box.h - box.w) / 2, w: box.h, h: box.w }
		: box
}

const NAMES = ["Ada", "Bob", "Cat"]
const VALUES = [100000, 200000, 250000]
const isValue = (box: Box): boolean => /^\d+$/.test(box.text)
const isName = (box: Box): boolean => NAMES.includes(box.text)

function title(lines: readonly string[], size: number, rotation?: number): string {
	return `<c:title><c:tx><c:rich><a:bodyPr${rotation === undefined ? "" : ` rot="${String(rotation * 60000)}"`}/><a:lstStyle/>${lines.map(line => `<a:p><a:r><a:rPr sz="${String(size * 100)}"/><a:t>${line}</a:t></a:r></a:p>`).join("")}</c:rich></c:tx><c:overlay val="0"/></c:title>`
}

function chart(category: AxisOptions, value: AxisOptions, direction: "col" | "bar" = "col"): { plot: Box; boxes: Box[] } {
	return layout(plot(NAMES, VALUES, direction) + axis("cat", 1, 2, category) + axis("val", 2, 1, value))
}

const LEFT_OF = (box: Box, area: Box): boolean => box.x >= 0 && box.x + box.w <= area.x
const RIGHT_OF = (box: Box, area: Box): boolean => box.x >= area.x + area.w && box.x + box.w <= WIDTH
const ABOVE = (box: Box, area: Box): boolean => box.y >= 0 && box.y + box.h <= area.y
const BELOW = (box: Box, area: Box): boolean => box.y >= area.y + area.h && box.y + box.h <= HEIGHT

function state(horizontal: boolean, options: Partial<Axis>): AxisState {
	const out = axisState(
		{
			side: horizontal ? "b" : "l",
			reversed: false,
			crosses: "autoZero",
			crossesAt: undefined,
			labelPosition: "nextTo",
			...options
		} as Axis,
		DEFAULT_TEXT,
		0
	)

	out.horizontal = horizontal

	return out
}

describe("the side of an axis", () => {
	const sides = (horizontal: boolean, options: Partial<Axis>, reversed: boolean = false): [string, string] => {
		const own = state(horizontal, options)

		own.crossed = state(!horizontal, { reversed })

		const { line, labels } = axisSides(own)

		return [line, labels]
	}

	it("follows the crossing, whatever c:axPos says", () => {
		expect(sides(true, { side: "l" })).toEqual(["b", "b"])
		expect(sides(false, { side: "l", crosses: "max" })).toEqual(["r", "r"])
		expect(sides(false, { side: "r", crosses: "max" })).toEqual(["r", "r"])
		expect(sides(true, { side: "t", crosses: "max" })).toEqual(["t", "t"])
	})

	it("is the far end of a reversed axis crossed at its start, and the near end crossed at its maximum", () => {
		expect(sides(false, { side: "r" }, true)).toEqual(["r", "r"])
		expect(sides(true, { side: "b", crosses: "min" }, true)).toEqual(["t", "t"])
		expect(sides(false, { side: "l", crosses: "max" }, true)).toEqual(["l", "l"])
	})

	it("keeps c:axPos for a crossing at a value where it agrees with the axis's direction", () => {
		expect(sides(false, { side: "r", crossesAt: 3 })).toEqual(["r", "r"])
		expect(sides(true, { side: "l", crossesAt: 3 })).toEqual(["b", "b"])
	})

	it("puts low and high labels at that end of the crossed axis, leaving the line's side", () => {
		expect(sides(false, { labelPosition: "high" })).toEqual(["l", "r"])
		expect(sides(false, { side: "r", crosses: "max", labelPosition: "low" })).toEqual(["r", "l"])
		expect(sides(true, { side: "t", labelPosition: "high" }, true)).toEqual(["t", "b"])
		expect(sides(true, { side: "t", labelPosition: "low" }, true)).toEqual(["t", "t"])
	})

	it("is the bottom for a data table, and the bottom or left for an axis that crosses none", () => {
		const own = state(true, { crosses: "max", labelPosition: "high" })

		expect(axisSides(state(true, { side: "t" })).line).toBe("b")
		expect(axisSides(state(false, { side: "b" })).line).toBe("l")

		own.crossed = state(false, {})
		own.table = 40

		expect(axisSides(own)).toEqual({ line: "t", labels: "b" })
	})
})

describe("tick labels beside the plot", () => {
	const all = (boxes: readonly Box[], area: Box, where: (box: Box, area: Box) => boolean): boolean =>
		boxes.length > 0 && boxes.every(box => where(box, area))

	it("draws a column chart with c:axPos l on both axes as one with b and l", () => {
		expect(chart({ side: "l" }, {})).toEqual(chart({}, {}))
	})

	it("draws a bar chart with c:axPos l on both axes with its values under the plot", () => {
		const { plot: area, boxes } = chart({ side: "l" }, { side: "l" }, "bar")

		expect(all(boxes.filter(isValue), area, BELOW)).toBe(true)
		expect(all(boxes.filter(isName), area, LEFT_OF)).toBe(true)
	})

	it("gives an axis crossing at the maximum room on the right", () => {
		const right = chart({}, { side: "r", crosses: '<c:crosses val="max"/>' })

		expect(chart({}, { side: "l", crosses: '<c:crosses val="max"/>' })).toEqual(right)
		expect(all(right.boxes.filter(isValue), right.plot, RIGHT_OF)).toBe(true)
		expect(right.plot.x).toBeLessThan(20)
	})

	it("keeps high labels in the chart beyond the plot's far edge", () => {
		for (const value of [{ labels: "high" }, { labels: "high", side: "r", crosses: '<c:crosses val="max"/>' }]) {
			const { plot: area, boxes } = chart({}, { ...value, extra: title(["Total"], 10) })

			expect(all(boxes.filter(isValue), area, RIGHT_OF)).toBe(true)
			expect(RIGHT_OF(drawn(boxes.find(box => box.text === "Total") as Box), area)).toBe(true)
		}

		const { plot: area, boxes } = chart({ labels: "high" }, {})

		expect(all(boxes.filter(isName), area, ABOVE)).toBe(true)
	})

	it("keeps low labels of an axis on the right in the chart, left of the plot", () => {
		const { plot: area, boxes } = chart({}, { side: "r", crosses: '<c:crosses val="max"/>', labels: "low" })

		expect(all(boxes.filter(isValue), area, LEFT_OF)).toBe(true)
	})

	it("swaps low and high where the crossed axis is reversed", () => {
		const high = chart({ reversed: true }, { side: "t", labels: "high" }, "bar")
		const low = chart({ reversed: true }, { side: "t", labels: "low" }, "bar")
		const next = chart({ reversed: true }, { side: "t" }, "bar")

		expect(all(high.boxes.filter(isValue), high.plot, BELOW)).toBe(true)
		expect(all(low.boxes.filter(isValue), low.plot, ABOVE)).toBe(true)
		expect(all(next.boxes.filter(isValue), next.plot, ABOVE)).toBe(true)
	})

	it("keeps a surface's labels under and left of the plot whatever its axes cross", () => {
		const surface = plot(NAMES, VALUES, "col")
			.replaceAll("barChart", "surfaceChart")
			.replace("</c:surfaceChart>", '<c:axId val="3"/></c:surfaceChart>')
		const { plot: area, boxes } = layout(
			surface +
				axis("cat", 1, 2, { side: "t" }) +
				axis("val", 2, 1, { reversed: true }) +
				axis("cat", 3, 1, { side: "r", crosses: '<c:crosses val="max"/>' }).replaceAll("catAx", "serAx")
		)

		expect(all(boxes.filter(isName), area, BELOW)).toBe(true)
		expect(
			all(
				boxes.filter(box => /^Series/.test(box.text)),
				area,
				LEFT_OF
			)
		).toBe(true)
	})
})

describe("category labels up a vertical axis", () => {
	const shown = (count: number, extra: string = "", suffix: string = ""): Box[] => {
		const names = Array.from({ length: count }, (_, k) => `Item ${String(k)}${suffix}`)

		return layout(
			plot(
				names,
				names.map((_, k) => k + 1),
				"bar"
			) +
				axis("cat", 1, 2, { side: "l" }).replace("</c:catAx>", `${extra}</c:catAx>`) +
				axis("val", 2, 1, { side: "b" })
		).boxes.filter(box => /^Item/.test(box.text))
	}

	it("are thinned until their lines no longer overlap", () => {
		// Charts' own text is 10pt.
		const em = 10 * PX_PER_PT

		for (const count of [40, 100, 1000]) {
			const boxes = shown(count)
			const steps = boxes.slice(1).map((box, k) => Math.abs(box.y - (boxes[k]?.y ?? 0)))

			expect(boxes.length).toBeGreaterThan(5)
			expect(boxes.length).toBeLessThan(count)
			expect(Math.min(...steps)).toBeGreaterThanOrEqual(em - 1e-3)
		}
	})

	it("are thinned by all their lines", () => {
		const em = 10 * PX_PER_PT

		for (const suffix of ["\nNorth", "\nNorth\nSales"]) {
			const boxes = shown(12, "", suffix)
			const lines = suffix.split("\n").length

			expect(boxes.length).toBeGreaterThan(3)
			expect(boxes.length).toBeLessThan(12)
			expect(Math.abs((boxes[1]?.y ?? 0) - (boxes[0]?.y ?? 0))).toBeGreaterThanOrEqual(em * lines - 1e-3)
		}

		expect(shown(5, "", "\nNorth\nSales")).toHaveLength(5)
	})

	it("all stay where they fit or the file sets the interval", () => {
		expect(shown(5)).toHaveLength(5)
		expect(shown(20)).toHaveLength(20)
		expect(shown(100, '<c:tickLblSkip val="1"/>')).toHaveLength(100)
		expect(shown(100, '<c:tickLblSkip val="5"/>')).toHaveLength(20)
	})
})

describe("an axis crossing at a category number", () => {
	const crossing = (crossesAt: number, between: boolean, reversed: boolean = false): number => {
		const cross = state(true, {})

		cross.count = 6
		cross.between = between
		cross.from = reversed ? 700 : 100
		cross.to = reversed ? 100 : 700

		return crossingPosition(cross, { crosses: "autoZero", crossesAt } as Axis)
	}

	it("runs along the edge between two categories, within the plot", () => {
		expect([0, 1, 3, 7, 99].map(at => crossing(at, true))).toEqual([100, 100, 300, 700, 700])
		expect([0, 1, 3, 99].map(at => crossing(at, true, true))).toEqual([700, 700, 500, 100])
	})

	it("runs through the category's point with points on the tick marks", () => {
		expect([0, 1, 3, 6, 99].map(at => crossing(at, false))).toEqual([100, 100, 340, 700, 700])
	})
})

describe("turned labels on a vertical axis", () => {
	it("stand beside the axis with the title beyond them", () => {
		for (const rotation of [-90, 90]) {
			const { plot: area, boxes } = chart({}, { rotation, extra: title(["Total"], 10) })
			const labels = boxes.filter(isValue).map(drawn)
			const heading = drawn(boxes.find(box => box.text === "Total") as Box)

			expect(labels.length).toBeGreaterThan(2)

			for (const label of labels) {
				expect(label.x + label.w).toBeCloseTo(area.x - 6, 3)
				expect(heading.x + heading.w).toBeLessThanOrEqual(label.x)
			}

			expect(heading.x).toBeGreaterThanOrEqual(0)
		}
	})

	it("keep a bar chart's category names in the chart", () => {
		const { plot: area, boxes } = chart({ side: "l", rotation: -90, extra: title(["Total"], 10) }, { side: "b" }, "bar")

		for (const box of boxes.filter(box => isName(box) || box.text === "Total")) expect(LEFT_OF(drawn(box), area)).toBe(true)
	})

	it("leave room for all the lines of a name", () => {
		const names = ["Ada\nNorth\nSales", "Bob", "Cat"]
		const { plot: area, boxes } = layout(
			plot(names, VALUES, "bar") +
				axis("cat", 1, 2, { side: "l", rotation: -90, extra: title(["Total"], 10) }) +
				axis("val", 2, 1, { side: "b" })
		)
		const label = drawn(boxes.find(box => box.text.startsWith("Ada")) as Box)
		const heading = drawn(boxes.find(box => box.text === "Total") as Box)

		expect(label.w).toBeCloseTo(estimateHeight(10, 3), 3)
		expect(label.x + label.w).toBeCloseTo(area.x - 6, 3)
		expect(heading.x + heading.w).toBeLessThanOrEqual(label.x)
		expect(heading.x).toBeGreaterThanOrEqual(0)
	})

	it("leave level labels where they were", () => {
		const { plot: area, boxes } = chart({}, {})

		for (const label of boxes.filter(isValue)) expect(label.x + label.w).toBeCloseTo(area.x - 6, 3)
	})
})

describe("axis titles", () => {
	it("take the room of all their lines at their own size", () => {
		for (const [lines, size] of [
			[["Year"], 20],
			[["Year", "of sale"], 14]
		] as const) {
			const text = lines.join("\n")
			const height = estimateHeight(size, lines.length)
			const horizontal = chart({ extra: title(lines, size) }, {})
			const under = horizontal.boxes.find(box => box.text === text) as Box
			const vertical = chart({}, { extra: title(lines, size) })
			const beside = drawn(vertical.boxes.find(box => box.text === text) as Box)

			expect(under.h).toBeCloseTo(height, 3)
			expect(BELOW(under, horizontal.plot)).toBe(true)
			expect(horizontal.boxes.filter(isName).every(box => box.y + box.h <= under.y)).toBe(true)
			expect(beside.w).toBeCloseTo(height, 3)
			expect(LEFT_OF(beside, vertical.plot)).toBe(true)
			expect(vertical.boxes.filter(isValue).every(box => box.x >= beside.x + beside.w)).toBe(true)
		}
	})

	it("written across their axis take the room of their width", () => {
		const level = chart({}, { extra: title(["Amount"], 10, 0) })
		const beside = level.boxes.find(box => box.text === "Amount") as Box

		expect(beside.rotation).toBe(0)
		expect(beside.w).toBeGreaterThan(proportionalWidth("Amount", 10))
		expect(LEFT_OF(beside, level.plot)).toBe(true)
		expect(level.boxes.filter(isValue).every(box => box.x >= beside.x + beside.w)).toBe(true)
		expect(beside.y + beside.h / 2).toBeCloseTo(level.plot.y + level.plot.h / 2, 3)

		const turned = chart({ extra: title(["Amount"], 10, -90) }, {})
		const under = drawn(turned.boxes.find(box => box.text === "Amount") as Box)

		expect(under.h).toBeGreaterThan(proportionalWidth("Amount", 10))
		expect(BELOW(under, turned.plot)).toBe(true)
		expect(turned.boxes.filter(isName).every(box => box.y + box.h <= under.y)).toBe(true)
	})

	it("wrap level beside a vertical axis rather than squeeze the plot", () => {
		const text = "Number of employees in all regions and countries, in thousands"
		const { plot: area, boxes } = chart({}, { extra: title([text], 10, 0) })
		const beside = boxes.find(box => box.text === text) as Box

		expect(beside.w).toBeCloseTo(WIDTH / 3, 3)
		expect(beside.h).toBeGreaterThan(estimateHeight(10, 2))
		expect(LEFT_OF(beside, area)).toBe(true)
		expect(boxes.filter(isValue).every(box => box.x >= beside.x + beside.w)).toBe(true)
		expect(area.w).toBeGreaterThan(WIDTH / 3)
	})

	it("run along their axis where their rotation is automatic", () => {
		const automatic = chart({}, { extra: title(["Amount"], 10, -1000) })

		expect(automatic).toEqual(chart({}, { extra: title(["Amount"], 10) }))
	})

	it("keep a level display unit label beside a vertical axis off its numbers", () => {
		const units =
			'<c:dispUnits><c:builtInUnit val="thousands"/><c:dispUnitsLbl><c:tx><c:rich><a:bodyPr rot="0"/><a:p><a:r><a:t>Thousands</a:t></a:r></a:p></c:rich></c:tx></c:dispUnitsLbl></c:dispUnits>'
		const { plot: area, boxes } = layout(
			plot(NAMES, VALUES, "col") + axis("cat", 1, 2, {}) + axis("val", 2, 1, {}).replace("</c:valAx>", `${units}</c:valAx>`)
		)
		const label = boxes.find(box => box.text === "Thousands") as Box

		expect(LEFT_OF(label, area)).toBe(true)
		expect(label.y).toBeCloseTo(area.y, 3)
		expect(boxes.filter(isValue).every(box => box.x >= label.x + label.w)).toBe(true)
	})

	it("stand where their own layout puts them", () => {
		const at =
			'<c:layout><c:manualLayout><c:xMode val="edge"/><c:yMode val="edge"/><c:x val="0.05"/><c:y val="0.25"/></c:manualLayout></c:layout>'
		const placed = (rotation: number | undefined, kind: "category" | "value"): Box => {
			const options = { extra: title(["Amount"], 10, rotation).replace("<c:overlay", `${at}<c:overlay`) }
			const { boxes } = kind === "value" ? chart({}, options) : chart(options, {})

			return drawn(boxes.find(box => box.text === "Amount") as Box)
		}

		for (const box of [placed(0, "value"), placed(undefined, "value"), placed(undefined, "category"), placed(-90, "category")]) {
			expect(box.x).toBeCloseTo(WIDTH * 0.05, 3)
			expect(box.y).toBeCloseTo(HEIGHT * 0.25, 3)
			expect(Math.max(box.w, box.h)).toBeLessThan(60)
		}
	})

	it("placed by hand keep no more room beside the axis than one along it", () => {
		const at =
			'<c:layout><c:manualLayout><c:xMode val="edge"/><c:yMode val="edge"/><c:x val="0.02"/><c:y val="0.02"/></c:manualLayout></c:layout>'
		const lines = ["Number of employees in thousands, seasonally adjusted"]
		const placed = (rotation?: number): string => title(lines, 10, rotation).replace("<c:overlay", `${at}<c:overlay`)

		expect(chart({}, { extra: placed(0) }).plot).toEqual(chart({}, { extra: title(lines, 10) }).plot)
		expect(chart({ extra: placed(-90) }, {}).plot).toEqual(chart({ extra: title(lines, 10) }, {}).plot)
	})

	it("size a display unit label by its own text", () => {
		const units = `<c:dispUnits><c:builtInUnit val="thousands"/><c:dispUnitsLbl>${title(["K", "euro"], 16).replace(/<\/?c:title>|<c:overlay val="0"\/>/g, "")}</c:dispUnitsLbl></c:dispUnits>`
		const { plot: area, boxes } = layout(
			plot(NAMES, VALUES, "col") + axis("cat", 1, 2, {}) + axis("val", 2, 1, {}).replace("</c:valAx>", `${units}</c:valAx>`)
		)
		const label = drawn(boxes.find(box => box.text === "K\neuro") as Box)

		expect(label.w).toBeCloseTo(estimateHeight(16, 2), 3)
		expect(label.h).toBeCloseTo(4 * 16 * PX_PER_PT * 0.6 + 4, 3)
		expect(LEFT_OF(label, area)).toBe(true)
		expect(boxes.filter(isValue).every(box => box.x >= label.x + label.w)).toBe(true)
	})
})

describe("fitting category labels to a band", () => {
	it("keeps them level, breaks them at spaces, or turns them", () => {
		const wide = proportionalWidth("North sales", 10)
		const word = proportionalWidth("sales", 10)

		expect(fitCategoryLabels(["North sales", "West"], 10, wide)).toEqual({ wrap: 0, rotation: 0, lines: 1 })
		expect(fitCategoryLabels(["North sales", "West"], 10, word)).toEqual({ wrap: word, rotation: 0, lines: 2 })
		expect(fitCategoryLabels(["North sales", "West"], 10, word - 1)).toEqual({ wrap: 0, rotation: -45, lines: 1 })
		expect(fitCategoryLabels(["North\nsales", "West"], 10, word)).toEqual({ wrap: 0, rotation: 0, lines: 2 })
		expect(fitCategoryLabels(["a b c d e"], 10, proportionalWidth("a", 10))).toEqual({ wrap: 0, rotation: -45, lines: 1 })
	})
})
