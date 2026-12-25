// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { effectContents } from "../core/drawingml/canvasEffects"
import { drawingTheme } from "../core/drawingml/color"
import { drawingDataOf, type DrawingData } from "../core/drawingml/data"
import { DrawingList, IDENTITY, ItemKind, boxMatrix, rgba } from "../core/drawingml/displayList"
import type { ShapeEffect } from "../core/drawingml/fill"
import { drawingReader } from "../core/drawingml/reader"
import { convertGraphic, type ShapeContext } from "../core/drawingml/shape"
import { expandMetafiles } from "../core/metafile/embed"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { compact as compactSheetDrawing, type SheetDrawingData } from "../core/xlsx/drawings/render"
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

describe("effects past a drawing's frame", () => {
	const GLOW = { kind: "glow", color: rgba("FF0000"), radius: 8 } as const
	const SOFT = { kind: "softEdge", radius: 10 } as const
	const REFLECTION = { kind: "reflection", blur: 0, startAlpha: 0.5, endAlpha: 0, endPos: 1, distance: 0, direction: 90 } as const
	const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
	// A callout whose tail tip lies one and a half heights under its centre.
	const CALLOUT =
		'<a:prstGeom prst="wedgeRectCallout"><a:avLst><a:gd name="adj1" fmla="val 0"/><a:gd name="adj2" fmla="val 150000"/></a:avLst></a:prstGeom>'

	// `turned`: into the frame its anchor turns with it.
	function shapeList(width: number, height: number, rotation: number, geometry: string, turned = false): DrawingList {
		const document = parseXml(
			encodeUtf8(
				`<a:graphicData xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" uri="x"><wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm rot="${rotation * 60000}"><a:off x="0" y="0"/><a:ext cx="${width * 9525}" cy="${height * 9525}"/></a:xfrm>${geometry}<a:solidFill><a:srgbClr val="CC0000"/></a:solidFill></wps:spPr><wps:bodyPr/></wps:wsp></a:graphicData>`
			)
		)
		const context: ShapeContext = {
			list: new DrawingList(),
			theme: drawingTheme(undefined, () => undefined),
			images: () => undefined,
			effects: true
		}

		drawingReader(document)

		const [across, down] = turned ? [height, width] : [width, height]

		return convertGraphic(context, document, document.documentElement(), across * 9525, down * 9525, turned).list
	}

	function convertedShape(width: number, height: number, rotation: number, geometry: string): DrawingData {
		return drawingDataOf(shapeList(width, height, rotation, geometry))
	}

	function drawn(data: DrawingData, effects: readonly ShapeEffect[]): SVGSVGElement {
		const svg = paintDrawing(data, { document, idPrefix: "p", imageUrl: () => undefined })

		paintDrawingEffects(svg, effects, data.width, data.height, "p-", data)

		return svg
	}

	// A filter's or mask's region as [left, top, right, bottom].
	function region(element: Element | null): number[] {
		const [x = 0, y = 0, width = 0, height = 0] = ["x", "y", "width", "height"].map(name => Number(element?.getAttribute(name)))

		return [x, y, x + width, y + height]
	}

	it("keeps an unturned rectangle's region its frame and margin", () => {
		const data = convertedShape(400, 300, 0, RECT)

		expect(data.elementBounds).toBeUndefined()
		expect(region(drawn(data, [SOFT]).querySelector("filter#p-fx"))).toEqual([-16, -16, 416, 316])
	})

	it("covers a turned shape, and mirrors it below its visible bottom", () => {
		const data = convertedShape(400, 300, 90, RECT)
		const [left = 0, top = 0, right = 0, bottom = 0] = region(drawn(data, [SOFT]).querySelector("filter#p-fx"))

		// The shape spans x 50..350, y -50..350.
		expect(left).toBeLessThanOrEqual(34)
		expect(right).toBeGreaterThanOrEqual(366)
		expect(top).toBeCloseTo(-66)
		expect(bottom).toBeCloseTo(366)
		expect(drawn(data, [REFLECTION]).querySelector("use")?.getAttribute("transform")).toBe("translate(0 700) scale(1 -1)")
	})

	it("hands a turned sheet drawing's bounds to its painter", () => {
		const data: SheetDrawingData = compactSheetDrawing(shapeList(400, 300, 90, RECT), [REFLECTION])

		expect(data.elementBounds).toEqual({ x: 50, y: -50, width: 300, height: 400 })
		expect(drawn(data, [REFLECTION]).querySelector("use")?.getAttribute("transform")).toBe("translate(0 700) scale(1 -1)")
	})

	it("bounds a sheet drawing its anchor turns by that anchor's frame", () => {
		const { elementBounds } = shapeList(400, 300, 90, RECT, true)

		expect(elementBounds?.x).toBeCloseTo(0)
		expect(elementBounds?.y).toBeCloseTo(0)
		expect(elementBounds?.width).toBeCloseTo(300)
		expect(elementBounds?.height).toBeCloseTo(400)
	})

	it("covers a callout's tail without moving its mirror line", () => {
		const data = convertedShape(300, 200, 0, CALLOUT)
		const svg = drawn(data, [GLOW, { ...REFLECTION, blur: 2 }])

		// The tail's tip lies at y 400.
		expect(region(svg.querySelector("filter#p-fx"))).toEqual([-16, -16, 316, 416])
		expect(svg.querySelector("use")?.getAttribute("transform")).toBe("translate(0 400) scale(1 -1)")
		expect(svg.querySelector("#p-rx-fade")?.getAttribute("y1")).toBe("200")
	})

	it("blurs a reflection where its copy is, in the space its transform mirrors", () => {
		const svg = drawing()

		paintDrawingEffects(svg, [{ ...REFLECTION, blur: 2, distance: 4 }], 100, 50, "b-")

		const [, top = 0, , bottom = 0] = region(svg.querySelector("filter#b-rx-blur"))

		expect(top).toBeLessThanOrEqual(-6)
		expect(bottom).toBeGreaterThanOrEqual(56)
	})

	it("covers a turned text's rectangle and the shadow an item carries", () => {
		const target = new DrawingList()

		target.width = 200
		target.height = 20

		const text = target.text({ kind: "body" } as never)

		target.addItem(ItemKind.TEXT, boxMatrix(0, 0, 200, 20, 90, false, false), 0, 0, 200, 20, 0, 0, -1, -1, text, -1, 0, 0)
		target.moveTo(0, 0)
		target.lineTo(200, 0)
		target.lineTo(200, 20)
		target.close()

		const fill = target.paint({ kind: "solid", color: rgba("00FF00") })
		const shadow = target.shadow({ color: rgba("000000"), blur: 10, dx: 60, dy: 0, sx: 1, sy: 1 })

		target.addItem(ItemKind.PATH, IDENTITY, 0, 0, 200, 20, 0, 0, fill, -1, -1, shadow, 0, 0)

		const [, top = 0, right = 0, bottom = 0] = region(drawn(drawingDataOf(target), [GLOW]).querySelector("filter#p-fx"))

		// The text spans y -90..110, the shadow x 45..275.
		expect(top).toBeCloseTo(-106)
		expect(bottom).toBeCloseTo(126)
		expect(right).toBeCloseTo(291)
	})

	it("holds a metafile's items, however far they go, to the turned picture they are clipped by", async () => {
		const host = new DrawingList()

		host.width = 100
		host.height = 50
		host.addItem(
			ItemKind.IMAGE,
			boxMatrix(0, 0, 100, 50, 90, false, false),
			0,
			0,
			100,
			50,
			0,
			0,
			-1,
			-1,
			host.image({
				partName: "/word/media/image1.emf",
				format: "emf",
				handling: "metafile",
				svgPartName: undefined,
				crop: { left: 0, top: 0, right: 0, bottom: 0 },
				alpha: 1,
				grayscale: false,
				biLevel: -1,
				duotone: null,
				brightness: 0,
				contrast: 0,
				colorChange: null
			}),
			-1,
			0,
			0
		)

		const picture = new DrawingList()

		picture.moveTo(-1e6, -1e6)
		picture.lineTo(1e6, 0)
		picture.lineTo(0, 1e6)
		picture.close()
		picture.addItem(
			ItemKind.PATH,
			IDENTITY,
			0,
			0,
			10,
			10,
			0,
			0,
			picture.paint({ kind: "solid", color: rgba("00FF00") }),
			-1,
			-1,
			-1,
			0,
			0
		)

		const list = await expandMetafiles(host, () => Promise.resolve({ ok: true, list: picture, frame: [0, 0, 10, 10] } as never))

		// The picture spans x 25..75, y -25..75.
		expect(region(drawn(drawingDataOf(list), [GLOW]).querySelector("filter#p-fx"))).toEqual([-16, -41, 116, 91])
	})

	it("covers what a grouped element paints past its frame, and the effects nested in a group", () => {
		const target = new DrawingList()

		target.width = 100
		target.height = 50

		const group = target.addElementEffects({ effects: [SOFT], parent: -1, x: 0, y: 0, width: 40, height: 20 })

		target.effectScope = target.addElementEffects({
			effects: [{ kind: "glow", color: rgba("FF0000"), radius: 40 }],
			parent: group,
			x: 0,
			y: 0,
			width: 40,
			height: 20
		})
		target.moveTo(0, 0)
		target.lineTo(40, 0)
		target.lineTo(20, 90)
		target.close()
		target.addItem(
			ItemKind.PATH,
			IDENTITY,
			0,
			0,
			40,
			20,
			0,
			0,
			target.paint({ kind: "solid", color: rgba("00FF00") }),
			-1,
			-1,
			-1,
			0,
			0
		)
		target.effectScope = -1

		const svg = paintDrawing(drawingDataOf(target), { document, idPrefix: "p", imageUrl: () => undefined })
		const [outer, inner] = Array.from(svg.querySelectorAll("g[filter]")).map(element =>
			region(svg.querySelector(`filter${element.getAttribute("filter")?.slice(4, -1) ?? ""}`))
		)

		expect(inner).toEqual([-80, -80, 120, 170])
		// The glow, its blur three deviations out, within the group's region.
		expect(outer?.[1]).toBeLessThanOrEqual(-60)
		expect(outer?.[3]).toBeGreaterThanOrEqual(150)
	})

	it.each<[string, ShapeEffect, number]>([
		["a soft edge", SOFT, 0],
		["an offset shadow", { kind: "outerShadow", color: rgba("0000FF"), blur: 0, dx: 200, dy: 0, sx: 1, sy: 1 }, 0],
		// Three deviations out.
		["a blur", { kind: "blur", radius: 10 }, 30]
	])("covers a glow inside a group with %s, around the drawing too", (_, effect, past) => {
		const target = new DrawingList()

		target.width = 100
		target.height = 50

		const group = target.addElementEffects({ effects: [effect], parent: -1, x: 0, y: 0, width: 100, height: 50 })

		target.effectScope = target.addElementEffects({
			effects: [{ kind: "glow", color: rgba("FF0000"), radius: 40 }],
			parent: group,
			x: 0,
			y: 0,
			width: 100,
			height: 50
		})
		target.moveTo(0, 0)
		target.lineTo(100, 0)
		target.lineTo(100, 50)
		target.lineTo(0, 50)
		target.close()
		target.addItem(
			ItemKind.PATH,
			IDENTITY,
			0,
			0,
			100,
			50,
			0,
			0,
			target.paint({ kind: "solid", color: rgba("00FF00") }),
			-1,
			-1,
			-1,
			0,
			0
		)
		target.effectScope = -1

		const { drawing: whole, elements } = effectContents(drawingDataOf(target))
		const inside = elements.get(group) ?? { x: 0, y: 0, width: 0, height: 0 }

		expect(inside.x).toBeLessThanOrEqual(-60)
		expect(inside.y + inside.height).toBeGreaterThanOrEqual(110)
		expect(whole.x).toBeLessThanOrEqual(inside.x - past)
		expect(whole.y).toBeLessThanOrEqual(inside.y - past)
		expect(whole.x + whole.width).toBeGreaterThanOrEqual(inside.x + inside.width + past)
		expect(whole.y + whole.height).toBeGreaterThanOrEqual(inside.y + inside.height + past)
	})

	it("holds a crafted extent to the coordinates drawn", () => {
		const target = new DrawingList()

		target.width = 100
		target.height = 50
		target.moveTo(0, 0)
		target.lineTo(3e38, 3e38)
		target.addItem(
			ItemKind.PATH,
			IDENTITY,
			0,
			0,
			10,
			10,
			0,
			0,
			target.paint({ kind: "solid", color: rgba("00FF00") }),
			-1,
			-1,
			-1,
			0,
			0
		)

		expect(region(drawn(drawingDataOf(target), [GLOW]).querySelector("filter#p-fx"))[2]).toBeLessThanOrEqual(2 ** 31 + 16)
	})
})
