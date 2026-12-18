// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { DrawingList, IDENTITY, ItemKind, rgba } from "../core/drawingml/displayList"
import { paintDrawing } from "../react/docx/paint/drawing"
import { paintDrawingEffects } from "../react/docx/paint/effects"

const SVG_NS = "http://www.w3.org/2000/svg"

function drawing(): SVGSVGElement {
	const svg = document.createElementNS(SVG_NS, "svg")

	svg.appendChild(document.createElementNS(SVG_NS, "defs"))
	svg.appendChild(document.createElementNS(SVG_NS, "rect"))
	svg.appendChild(document.createElementNS(SVG_NS, "path"))

	return svg
}

describe("effects around a drawing", () => {
	it("filters the drawing through its glow, shadow and soft edge, the shadow under the glow", () => {
		const svg = drawing()

		paintDrawingEffects(
			svg,
			[
				{ kind: "glow", color: rgba("FF0000"), radius: 6 },
				{ kind: "outerShadow", color: rgba("000000"), blur: 4, dx: 3, dy: 3, sx: 1, sy: 1 },
				{ kind: "softEdge", radius: 2 }
			],
			100,
			50,
			"t-"
		)

		const content = svg.querySelector("#t-fx-content")
		const filter = svg.querySelector("filter#t-fx")

		expect(content?.getAttribute("filter")).toBe("url(#t-fx)")
		// The painter's items moved into the filtered group; its defs stay at the root.
		expect(content?.children).toHaveLength(2)
		expect(svg.querySelector(":scope > defs")).not.toBeNull()
		// The glow as CSS drop-shadow(0 0 6px) draws it, as slides draw theirs.
		expect(filter?.querySelector("feGaussianBlur[result='g0b']")?.getAttribute("stdDeviation")).toBe("3")
		expect(filter?.querySelector("feMorphology[operator='dilate']")).toBeNull()
		expect(filter?.querySelector("feMorphology[operator='erode']")).not.toBeNull()

		const merged = [...(filter?.querySelectorAll("feMerge[result='all'] > feMergeNode") ?? [])].map(node => node.getAttribute("in"))

		expect(merged).toEqual(["o1", "g0", "soft"])
	})

	it("mirrors the drawing below itself for a reflection, faded from its start alpha", () => {
		const svg = drawing()

		paintDrawingEffects(
			svg,
			[{ kind: "reflection", blur: 0, startAlpha: 0.5, endAlpha: 0, endPos: 0.5, distance: 4, direction: 90 }],
			100,
			50,
			"r-"
		)

		const use = svg.querySelector("use")

		expect(use?.getAttribute("href")).toBe("#r-fx-content")
		expect(use?.getAttribute("transform")).toBe("translate(0 104) scale(1 -1)")
		expect(svg.querySelector("#r-fx-content")?.hasAttribute("filter")).toBe(false)
		expect(svg.querySelector("#r-rx-fade stop")?.getAttribute("stop-opacity")).toBe("0.5")
	})

	it("skips values that are not finite or out of range", () => {
		const svg = drawing()

		paintDrawingEffects(
			svg,
			[
				{ kind: "glow", color: rgba("FF0000"), radius: Number.NaN },
				{ kind: "blur", radius: 1e9 }
			],
			100,
			50,
			"x-"
		)

		expect(svg.querySelector("filter")).toBeNull()
		expect(svg.querySelector("#x-fx-content")).toBeNull()
		expect(svg.children).toHaveLength(3)
	})

	it("blurs as CSS blur() does", () => {
		const svg = drawing()

		paintDrawingEffects(svg, [{ kind: "blur", radius: 4 }], 100, 50, "b-")

		expect(svg.querySelector("feGaussianBlur[result='blurred']")?.getAttribute("stdDeviation")).toBe("4")
	})

	it("clamps the drawing's frame as the painter does", () => {
		const effects = [{ kind: "glow", color: rgba("FF0000"), radius: 6 }] as const
		const infinite = drawing()

		paintDrawingEffects(infinite, effects, Number.POSITIVE_INFINITY, 50, "i-")

		expect(infinite.querySelector("filter")).toBeNull()

		const huge = drawing()

		paintDrawingEffects(huge, effects, 1e300, 50, "h-")

		expect(huge.querySelector("filter")?.getAttribute("width")).toBe(String(2 ** 31 + 32))
	})

	it("draws a bounded number of glows and shadows however many a list holds", () => {
		const svg = drawing()
		const many = Array.from({ length: 10000 }, (_, k) =>
			k % 2 === 0
				? ({ kind: "glow", color: rgba("FF0000"), radius: 6 } as const)
				: ({ kind: "outerShadow", color: rgba("000000"), blur: 4, dx: 3, dy: 3, sx: 1, sy: 1 } as const)
		)

		paintDrawingEffects(svg, many, 100, 50, "m-")

		const merged = svg.querySelectorAll("filter#m-fx > feMerge > feMergeNode")

		// Eight layers and the drawing itself.
		expect(merged).toHaveLength(9)
		expect(svg.querySelector("filter#m-fx")?.children.length).toBeLessThan(64)
	})
})

describe("effects of grouped elements", () => {
	function square(target: DrawingList, x: number): void {
		target.moveTo(x, 0)
		target.lineTo(x + 10, 0)
		target.lineTo(x + 10, 10)
		target.lineTo(x, 10)
		target.close()
		target.addItem(
			ItemKind.PATH,
			IDENTITY,
			x,
			0,
			10,
			10,
			target.commandCount - 5,
			target.coordCount - 8,
			target.paint({ kind: "solid", color: rgba("00FF00") }),
			-1,
			-1,
			-1,
			0,
			0
		)
	}

	function painted(target: DrawingList): SVGSVGElement {
		const compact = target.compact()

		return paintDrawing(
			{
				width: compact.width,
				height: compact.height,
				commands: compact.commands,
				coords: compact.coords,
				itemCount: compact.itemCount,
				itemFloats: compact.itemFloats,
				itemInts: compact.itemInts,
				paints: compact.paints,
				strokes: compact.strokes,
				images: compact.images,
				texts: compact.texts,
				shadows: compact.shadows,
				...(compact.itemEffects === null ? {} : { elementEffects: compact.elementEffects, itemEffects: compact.itemEffects })
			},
			{ document, idPrefix: "g", imageUrl: () => undefined }
		)
	}

	it("draws each element's effects around its own items, nested in its group's", () => {
		const target = new DrawingList()

		target.width = 100
		target.height = 50

		const group = target.addElementEffects({
			effects: [{ kind: "reflection", blur: 0, startAlpha: 0.5, endAlpha: 0, endPos: 0.5, distance: 0, direction: 90 }],
			parent: -1,
			x: 0,
			y: 0,
			width: 40,
			height: 10
		})

		target.effectScope = group
		square(target, 0)
		target.effectScope = target.addElementEffects({
			effects: [{ kind: "glow", color: rgba("FF0000"), radius: 4 }],
			parent: group,
			x: 20,
			y: 0,
			width: 10,
			height: 10
		})
		square(target, 20)
		target.effectScope = -1
		square(target, 60)

		const svg = painted(target)
		const filtered = svg.querySelector("g[filter]")
		const mirrored = svg.querySelector("use")
		const outer = svg.querySelector(`[id='${mirrored?.getAttribute("href")?.slice(1) ?? ""}']`)

		// The glow's group holds the second square only, inside the reflected group with the first.
		expect(filtered?.querySelectorAll("path")).toHaveLength(1)
		expect(filtered?.parentElement).toBe(outer)
		expect(outer?.querySelectorAll("path")).toHaveLength(2)
		expect(mirrored?.getAttribute("transform")).toBe("translate(0 20) scale(1 -1)")
		expect(svg.querySelector(`filter${filtered?.getAttribute("filter")?.slice(4, -1) ?? ""}`)?.getAttribute("x")).toBe("4")
		// The third square draws outside both.
		expect(svg.querySelectorAll(":scope > path")).toHaveLength(1)
	})

	it("draws items without effects whose chain is malformed", () => {
		const target = new DrawingList()

		target.width = 100
		target.height = 50
		target.effectScope = target.addElementEffects({
			effects: [{ kind: "glow", color: rgba("FF0000"), radius: 4 }],
			parent: 0,
			x: 0,
			y: 0,
			width: 10,
			height: 10
		})
		square(target, 0)

		const svg = painted(target)

		expect(svg.querySelector("[filter]")).toBeNull()
		expect(svg.querySelectorAll(":scope > path")).toHaveLength(1)
	})
})
