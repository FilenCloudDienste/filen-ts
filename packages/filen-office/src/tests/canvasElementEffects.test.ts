import { describe, expect, it } from "vitest"
import { paintDrawingCanvas } from "../core/drawingml/canvas"
import {
	elementEffectCounts,
	elementEffectRuns,
	elementEffectSplits,
	elementEffectsBounds,
	elementEffectsSpan
} from "../core/drawingml/canvasEffects"
import { DocxDrawings } from "../core/docx/drawing"
import { drawingDataOf, type DrawingData } from "../core/drawingml/data"
import { DrawingList, IDENTITY, ItemKind, rgba, type ElementEffects } from "../core/drawingml/index"
import type { SlideLayer } from "../core/presentation/output"
import type { RealmCanvas } from "../dom/presentation/services"
import { outerEffectsBox, paintSlideCanvas, rasterizeLayerEffects } from "../dom/presentation/thumbs"
import { modelOf } from "./docxSynthetic"
import { RecordingCanvas, type Recorded, type RecordedImage } from "./presentationCanvasRecorder"

// The outer effects of an element nested in a drawing (a grouped shape, picture or group) on a canvas, as the SVG
// painter draws them around the element's items: shadows and glows cast by far-off copies, a reflection as a mirrored
// copy below the element's frame.

const NO_IMAGES = { image: (): RecordedImage | undefined => undefined }
const NONE = "rgba(0, 0, 0, 0)"

type Effects = ElementEffects["effects"]

// Filled rectangles [x, y, width, height]; each drawn in the element effects at its index in `scopes` (-1: none).
function drawing(
	rects: readonly (readonly [number, number, number, number])[],
	entries: readonly ElementEffects[],
	scopes: readonly number[]
): DrawingList {
	const list = new DrawingList()

	list.width = 200
	list.height = 100

	for (const entry of entries) list.addElementEffects(entry)

	const fill = list.paint({ kind: "solid", color: rgba("336699") })

	rects.forEach(([x, y, width, height], k) => {
		const command = list.commandCount
		const coord = list.coordCount

		list.moveTo(x, y)
		list.lineTo(x + width, y)
		list.lineTo(x + width, y + height)
		list.lineTo(x, y + height)
		list.close()
		list.effectScope = scopes[k] ?? -1
		list.addItem(ItemKind.PATH, IDENTITY, x, y, width, height, command, coord, fill, -1, -1, -1, 0, 0)
	})

	list.effectScope = -1

	return list
}

function painted(data: DrawingData, options?: Parameters<typeof paintDrawingCanvas>[4], alpha = 1): Recorded[] {
	const ctx = new RecordingCanvas(400, 200)

	ctx.globalAlpha = alpha
	paintDrawingCanvas(ctx, data, [2, 0, 0, 2, 0, 0], NO_IMAGES, options)

	return ctx.ops("fill")
}

const GLOW: Effects = [{ kind: "glow", color: rgba("FF0000"), radius: 4 }]
const SHADOW: Effects = [{ kind: "outerShadow", color: rgba("000000"), blur: 2, dx: 3, dy: 1, sx: 1, sy: 1 }]
const REFLECTION: Effects = [{ kind: "reflection", blur: 0, startAlpha: 0.5, endAlpha: 0, endPos: 0.5, distance: 2, direction: 90 }]

describe("element effects as data", () => {
	it("carry from the list into the drawing", () => {
		const data = drawingDataOf(
			drawing(
				[
					[0, 0, 10, 10],
					[20, 0, 10, 10]
				],
				[{ effects: GLOW, parent: -1, x: 0, y: 0, width: 10, height: 10 }],
				[0, -1]
			)
		)

		expect(data.elementEffects?.map(entry => entry.effects)).toEqual([GLOW])
		expect([...(data.itemEffects ?? [])]).toEqual([0, -1])
		expect(drawingDataOf(drawing([[0, 0, 10, 10]], [], [-1])).itemEffects).toBeUndefined()
	})

	it("are counted and bounded for the painters that draw them apart", () => {
		const data = drawingDataOf(
			drawing(
				[[10, 10, 20, 20]],
				[{ effects: [...GLOW, { kind: "softEdge", radius: 2 }, ...REFLECTION], parent: -1, x: 10, y: 10, width: 20, height: 20 }],
				[0]
			)
		)

		expect(elementEffectCounts(data)).toEqual({ outer: 2, other: 1 })

		const box = elementEffectsBounds(data)

		// The glow reaches 1.5 radii past the frame (and its stroke slack); the reflection lands below it.
		expect(box?.x).toBe(0)
		expect(box?.y).toBe(0)
		expect((box?.y ?? 0) + (box?.height ?? 0)).toBe(56)
	})

	it("split where a later element's effects open, so a PDF keeps them over what precedes them", () => {
		// A panel, then a member whose shadow falls on it, then a member with only a soft edge.
		const data = drawingDataOf(
			drawing(
				[
					[0, 0, 100, 50],
					[10, 10, 20, 20],
					[40, 10, 20, 20]
				],
				[
					{ effects: SHADOW, parent: -1, x: 10, y: 10, width: 20, height: 20 },
					{ effects: [{ kind: "softEdge", radius: 2 }], parent: -1, x: 40, y: 10, width: 20, height: 20 }
				],
				[-1, 0, 1]
			)
		)

		expect(elementEffectRuns(data)).toEqual([
			{ entry: 0, start: 1, end: 2 },
			{ entry: 1, start: 2, end: 3 }
		])
		// The soft edge casts nothing under its items: no split for it.
		expect(elementEffectSplits(data)).toEqual([1])
		expect(elementEffectCounts(data, { start: 0, end: 1 })).toEqual({ outer: 0, other: 0 })
		expect(elementEffectCounts(data, { start: 1, end: 3 })).toEqual({ outer: 1, other: 1 })
		expect(elementEffectsBounds(data, { start: 0, end: 1 })).toBeUndefined()
		expect(elementEffectsBounds(data, { start: 1, end: 3 })).toEqual(elementEffectsBounds(data))
		// What the split's raster copies: the member and the soft-edged one after it.
		expect(elementEffectsSpan(data, { start: 1, end: 3 })).toEqual({ start: 1, end: 3 })
		expect(elementEffectsSpan(data, { start: 0, end: 1 })).toBeUndefined()
	})

	it("keep one raster for members whose effects fall on nothing drawn before them", () => {
		// Three members side by side, each with a shadow that falls clear of the others.
		const apart = drawingDataOf(
			drawing(
				[
					[0, 0, 20, 20],
					[60, 0, 20, 20],
					[120, 0, 20, 20]
				],
				[0, 60, 120].map(x => ({ effects: SHADOW, parent: -1, x, y: 0, width: 20, height: 20 })),
				[0, 1, 2]
			)
		)

		expect(elementEffectSplits(apart)).toEqual([])
		// Made once for the drawing, however often asked.
		expect(elementEffectSplits(apart)).toBe(elementEffectSplits(apart))

		// The third's shadow falls on the second: split there, the second merged into the first raster.
		const touching = drawingDataOf(
			drawing(
				[
					[0, 0, 20, 20],
					[60, 0, 20, 20],
					[78, 0, 20, 20]
				],
				[0, 60, 78].map(x => ({ effects: SHADOW, parent: -1, x, y: 0, width: 20, height: 20 })),
				[0, 1, 2]
			)
		)

		expect(elementEffectSplits(touching)).toEqual([2])
	})

	it("leave out an element no item is drawn in (an empty group), as its painter does", () => {
		const data = drawingDataOf(
			drawing(
				[[10, 10, 20, 20]],
				[
					{ effects: [...GLOW, { kind: "softEdge", radius: 2 }], parent: -1, x: 100, y: 50, width: 40, height: 40 },
					{ effects: SHADOW, parent: -1, x: 10, y: 10, width: 20, height: 20 }
				],
				[1]
			)
		)

		expect(elementEffectCounts(data)).toEqual({ outer: 1, other: 0 })
		expect(elementEffectsBounds(data)).toEqual(elementEffectsBounds(data, { start: 0, end: 1 }))
		expect((elementEffectsBounds(data)?.x ?? 0) + (elementEffectsBounds(data)?.width ?? 0)).toBeLessThan(100)
	})
})

describe("element effects on a canvas", () => {
	it("cast a grouped shape's glow from a far-off copy of its items alone, under them", () => {
		const fills = painted(
			drawingDataOf(
				drawing(
					[
						[10, 10, 20, 20],
						[50, 10, 20, 20]
					],
					[{ effects: GLOW, parent: -1, x: 10, y: 10, width: 20, height: 20 }],
					[0, -1]
				)
			)
		)

		expect(fills).toHaveLength(3)

		const [copy, own, other] = fills as [Recorded, Recorded, Recorded]

		// Left of the canvas (device x 20..60), its shadow carried back onto the shape: 4 px radius at scale 2.
		expect(copy.transform[4]).toBeLessThan(-60)
		expect(copy.shadow).toEqual(["#ff0000ff", 8, -(copy.transform[4] ?? 0), 0])
		expect(own.transform).toEqual([2, 0, 0, 2, 0, 0])
		expect(own.shadow[0]).toBe(NONE)
		expect(other.shadow[0]).toBe(NONE)
	})

	it("offset a shadow in drawing space and mirror a reflection below the element's frame", () => {
		const fills = painted(
			drawingDataOf(
				drawing([[10, 10, 20, 20]], [{ effects: [...SHADOW, ...REFLECTION], parent: -1, x: 10, y: 10, width: 20, height: 20 }], [0])
			),
			undefined,
			0.8
		)
		const [shadow, mirrored, own] = fills as [Recorded, Recorded, Recorded]

		expect(shadow.shadow).toEqual(["#000000ff", 4, 6 - (shadow.transform[4] ?? 0), 2])
		// About y = 30, 2 px below it, at the mean of its opacities, within the context's own.
		expect(mirrored.transform).toEqual([2, 0, 0, -2, 0, 124])
		expect(mirrored.alpha).toBeCloseTo(0.2)
		expect(mirrored.shadow[0]).toBe(NONE)
		expect(own.alpha).toBeCloseTo(0.8)
	})

	it("draw an enclosing group's effects before a member's, each once", () => {
		const fills = painted(
			drawingDataOf(
				drawing(
					[
						[10, 10, 20, 20],
						[40, 10, 20, 20]
					],
					[
						{ effects: SHADOW, parent: -1, x: 10, y: 10, width: 50, height: 20 },
						{ effects: GLOW, parent: 0, x: 10, y: 10, width: 20, height: 20 }
					],
					[1, 0]
				)
			)
		)

		expect(fills.map(fill => fill.shadow[0])).toEqual(["#000000ff", "#000000ff", "#ff0000ff", NONE, NONE])
	})

	it("draw the effects alone for a PDF's raster", () => {
		const fills = painted(
			drawingDataOf(
				drawing(
					[
						[10, 10, 20, 20],
						[50, 10, 20, 20]
					],
					[{ effects: [...GLOW, ...REFLECTION], parent: -1, x: 10, y: 10, width: 20, height: 20 }],
					[0, -1]
				)
			),
			{ elementEffectsOnly: true }
		)

		expect(fills.map(fill => [fill.shadow[0], fill.transform[3]])).toEqual([
			["#ff0000ff", 2],
			[NONE, -2]
		])
	})

	it("cast each run of an element's items once, a sibling's after the first ends", () => {
		const fills = painted(
			drawingDataOf(
				drawing(
					[
						[10, 10, 20, 20],
						[10, 40, 20, 20],
						[40, 10, 20, 20],
						[70, 10, 20, 20]
					],
					[
						{ effects: GLOW, parent: -1, x: 10, y: 10, width: 20, height: 50 },
						{ effects: SHADOW, parent: -1, x: 40, y: 10, width: 20, height: 20 }
					],
					[0, 0, 1, -1]
				)
			)
		)

		// Two glow copies (both items of the first element), its two items, one shadow copy, then the rest.
		expect(fills.map(fill => fill.shadow[0])).toEqual(["#ff0000ff", "#ff0000ff", NONE, NONE, "#000000ff", NONE, NONE])
	})

	it("draw alone only the effects that open in the items asked for", () => {
		const data = drawingDataOf(
			drawing(
				[
					[10, 10, 20, 20],
					[50, 10, 20, 20]
				],
				[
					{ effects: GLOW, parent: -1, x: 10, y: 10, width: 20, height: 20 },
					{ effects: SHADOW, parent: -1, x: 50, y: 10, width: 20, height: 20 }
				],
				[0, 1]
			)
		)

		expect(painted(data, { elementEffectsOnly: true, elementEffectsItems: { start: 0, end: 1 } }).map(fill => fill.shadow[0])).toEqual([
			"#ff0000ff"
		])
		expect(painted(data, { elementEffectsOnly: true, elementEffectsItems: { start: 1, end: 2 } }).map(fill => fill.shadow[0])).toEqual([
			"#000000ff"
		])
	})

	it("leave the drawing's background out when drawing the effects alone", () => {
		const list = drawing([[10, 10, 20, 20]], [{ effects: GLOW, parent: -1, x: 10, y: 10, width: 20, height: 20 }], [0])

		list.background = 0xffffffff

		const ctx = new RecordingCanvas(400, 200)

		paintDrawingCanvas(ctx, drawingDataOf(list), [2, 0, 0, 2, 0, 0], NO_IMAGES, { elementEffectsOnly: true })

		expect(ctx.ops("fillRect")).toHaveLength(0)
		expect(ctx.ops("fill").map(fill => fill.shadow[0])).toEqual(["#ff0000ff"])
	})

	it("cast nothing and copy nothing for an element without shadow or glow", () => {
		const data = drawingDataOf(
			drawing(
				[[10, 10, 20, 20]],
				[{ effects: [{ kind: "softEdge", radius: 2 }], parent: -1, x: 10, y: 10, width: 20, height: 20 }],
				[0]
			)
		)

		expect(painted(data).map(fill => fill.shadow[0])).toEqual([NONE])
		expect(
			painted(drawingDataOf(drawing([[10, 10, 20, 20]], [{ effects: [], parent: -1, x: 10, y: 10, width: 20, height: 20 }], [0])))
		).toHaveLength(1)
	})

	it("skip a malformed chain of entries rather than loop", () => {
		const data = drawingDataOf(drawing([[10, 10, 20, 20]], [{ effects: GLOW, parent: 0, x: 10, y: 10, width: 20, height: 20 }], [0]))

		expect(painted(data).map(fill => fill.shadow[0])).toEqual([NONE])
	})
})

describe("a slide layer's reflection on a canvas", () => {
	it("draws the mirrored drawing at the reflection's opacity, the layer itself opaque", () => {
		const background = drawingDataOf(drawing([], [], []))
		const layer = {
			drawing: drawingDataOf(drawing([[10, 10, 20, 20]], [], [-1])),
			matrix: [1, 0, 0, 1, 0, 0],
			effects: [{ kind: "reflection", blur: 0, startAlpha: 0.5, endAlpha: 0, endPos: 0.5, distance: 0, direction: 90 }]
		} as unknown as SlideLayer
		const ctx = new RecordingCanvas(400, 400)

		paintSlideCanvas(ctx as never, { background, layers: [layer] } as never, 1, { image: () => undefined })

		const [mirrored, own] = ctx.ops("fill") as [Recorded, Recorded]

		expect(mirrored.transform[3]).toBe(-1)
		expect(mirrored.alpha).toBeCloseTo(0.25)
		expect(own.alpha).toBe(1)
	})
})

describe("a slide layer's effects box", () => {
	it("grows the layer's own glow around a grouped shape's effects past the drawing", () => {
		const glow = [{ kind: "glow", color: rgba("FF0000"), radius: 10 }] as const
		const data = drawingDataOf(drawing([[10, 85, 10, 10]], [{ effects: glow, parent: -1, x: 10, y: 85, width: 10, height: 10 }], [0]))
		const layer = { drawing: data, matrix: [1, 0, 0, 1, 100, 100], effects: glow } as unknown as SlideLayer
		const box = outerEffectsBox(layer, { width: 1000, height: 1000 })

		// The member's glow reaches y 214 on the slide, the layer's glow 15 px past it.
		expect((box?.y ?? 0) + (box?.height ?? 0)).toBe(229)
	})

	it("reaches a grouped shape's effects", () => {
		const data = drawingDataOf(drawing([[10, 10, 20, 20]], [{ effects: GLOW, parent: -1, x: 10, y: 10, width: 20, height: 20 }], [0]))
		const layer = { drawing: data, matrix: [1, 0, 0, 1, 100, 100] } as unknown as SlideLayer

		expect(outerEffectsBox(layer, { width: 1000, height: 1000 })).toEqual({ x: 100, y: 100, width: 40, height: 40 })
		expect(
			outerEffectsBox({ ...layer, drawing: drawingDataOf(drawing([[10, 10, 20, 20]], [], [-1])) }, { width: 1000, height: 1000 })
		).toBeUndefined()
	})
})

describe("a slide layer's effects raster", () => {
	it("draws a grouped shape's effects, not its items, for the PDF to place under the vectors", async () => {
		const made: RecordingCanvas[] = []
		const canvas: RealmCanvas = {
			canvas: (width, height) => {
				const context = new RecordingCanvas(width, height)

				made.push(context)

				return {
					width,
					height,
					close: () => undefined,
					getContext: () => context,
					transferToImageBitmap: () => ({ width, height, close: () => undefined })
				} as never
			},
			decode: () => Promise.resolve(undefined),
			copy: () => Promise.resolve(undefined),
			fontsReady: () => Promise.resolve()
		}
		const data = drawingDataOf(
			drawing(
				[
					[10, 10, 20, 20],
					[50, 10, 20, 20]
				],
				[{ effects: GLOW, parent: -1, x: 10, y: 10, width: 20, height: 20 }],
				[0, -1]
			)
		)
		const layer = { drawing: data, matrix: [1, 0, 0, 1, 100, 100] } as unknown as SlideLayer
		const raster = await rasterizeLayerEffects(layer, { width: 1000, height: 1000 }, 2, { canvas, read: () => Promise.resolve(null) })

		expect(raster?.box).toEqual({ x: 100, y: 100, width: 40, height: 40 })
		expect(made[0]?.ops("fill").map(fill => fill.shadow[0])).toEqual(["#ff0000ff"])
	})
})

describe("a parsed grouped shape's effects", () => {
	it("reach the canvas from the document through the drawing's data", async () => {
		const member = (effects: string, x: number): string =>
			`<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="${String(x)}" y="0"/><a:ext cx="476250" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>${effects}</wps:spPr><wps:bodyPr/></wps:wsp>`
		const glow = '<a:effectLst><a:glow rad="63500"><a:srgbClr val="FF0000"/></a:glow></a:effectLst>'
		const group = "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"
		const model = await modelOf({
			body: `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="476250"/><wp:docPr id="1" name="d"/><a:graphic><a:graphicData uri="${group}"><wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="476250"/></a:xfrm></wpg:grpSpPr>${member(glow, 0)}${member("", 476250)}</wpg:wgp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
		})
		const info = model.drawings[0]

		if (info === undefined) throw new Error("the group is read")

		const result = await (await DocxDrawings.open(model)).drawing(info)

		if (result.kind !== "drawing") throw new Error("the group converts")

		const fills = painted(drawingDataOf(result.list))

		// The glowing member's far-off copy, then both members.
		expect(fills.map(fill => fill.shadow[0])).toEqual(["#ff0000ff", NONE, NONE])
		expect(fills[0]?.shadow[1]).toBeCloseTo(6.666666666666667 * 2)
	})
})
