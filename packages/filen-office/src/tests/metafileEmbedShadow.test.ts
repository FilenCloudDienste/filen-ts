import { describe, expect, it } from "vitest"
import { DrawingList, IDENTITY, ItemInt, ItemKind, type DrawingImage } from "../core/drawingml/displayList"
import { expandMetafiles, type MetafileConversion } from "../core/metafile/index"
import { paintDrawingCanvas } from "../core/drawingml/canvas"
import { drawingDataOf, type DrawingData } from "../core/drawingml/data"
import { RenderReport } from "../core/presentation/render/effects"
import { renderSlide } from "../core/presentation/render/slide"
import type { Slicing } from "../core/slicing"
import type { XmlDocument } from "../core/xml/index"
import {
	SLIDE,
	SLIDE_PART,
	THEME,
	THEME_PART,
	deckOf,
	elementById,
	part,
	renderServices,
	src,
	xfrm
} from "./fixtures/presentation/renderDeck"
import { brush, converted, emf, rectangle } from "./metafileFixtures"
import { RecordingCanvas, recordingSurfaces } from "./presentationCanvasRecorder"

// The outer shadow of an EMF or WMF picture, which its image item carries until the picture is expanded.

const PICTURE = rectangle(rectangle(brush(emf(), 1, 0xff0000), 100, 100, 300, 300), 600, 600, 900, 900).build()

function image(): DrawingImage {
	return {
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
	}
}

const convert = (): Promise<MetafileConversion> => Promise.resolve(converted(PICTURE))
const SHADOW = { color: 0x00000066, blur: 4, dx: 3, dy: 5, sx: 1, sy: 1 }
const CAST = { kind: "outerShadow", ...SHADOW }

function effects(list: DrawingList): number[] {
	return Array.from({ length: list.itemCount }, (_, item) => list.itemEffect(item))
}

describe("a metafile picture's shadow", () => {
	it("is cast by everything the picture draws, as one group", async () => {
		const host = new DrawingList()
		const ref = host.image(image())

		// Turned a quarter: 100 x 50 about its origin, then placed.
		host.addItem(ItemKind.IMAGE, [0, 1, -1, 0, 60, 10], 0, 0, 100, 50, 0, 0, -1, -1, ref, host.shadow(SHADOW), 0, 0)
		host.addItem(ItemKind.IMAGE, IDENTITY, 0, 0, 100, 50, 0, 0, -1, -1, ref, -1, 0, 0)

		const out = await expandMetafiles(host, convert)

		expect(out.elementEffects).toEqual([{ effects: [CAST], parent: -1, x: 10, y: 10, width: 50, height: 100 }])
		expect(effects(out)).toEqual([0, 0, -1, -1])
		expect(Array.from({ length: 4 }, (_, item) => out.itemInt(item, ItemInt.SHADOW))).toEqual([-1, -1, -1, -1])
		expect(out.effectScope).toBe(-1)
	})

	it("is cast on a canvas from one layer its clip does not cut", async () => {
		const host = new DrawingList()

		host.width = 200
		host.height = 100
		host.addItem(ItemKind.IMAGE, IDENTITY, 20, 10, 100, 50, 0, 0, -1, -1, host.image(image()), host.shadow(SHADOW), 0, 0)

		const data = drawingDataOf(await expandMetafiles(host, convert))
		const ctx = new RecordingCanvas(400, 200)
		const surfaces = recordingSurfaces()

		ctx.globalAlpha = 0.5
		paintDrawingCanvas(ctx, data, [2, 0, 0, 2, 0, 0], { image: () => undefined, surface: surfaces.surface })

		const [cast, ...others] = ctx.calls.filter(call => call.shadow[0] === "#00000066")
		const [, , , , , left = NaN, top = NaN, width = NaN, height = NaN] = (cast?.args ?? []).map(Number)

		expect(others).toEqual([])
		expect(cast).toMatchObject({ op: "drawImage", clips: 0, alpha: 0.5, transform: IDENTITY })
		// Wholly left of the canvas, its shadow where the picture is and the shadow's offset past it.
		expect(left + width).toBeLessThanOrEqual(0)
		expect(cast?.shadow.slice(1)).toEqual([8, expect.any(Number), 10])
		expect([left + (cast?.shadow[2] ?? 0) - 6, top, width, height]).toEqual([32, 12, 216, 116])
		// The picture's two rectangles, clipped to it, once on the layer and once on the canvas.
		expect(surfaces.made).toHaveLength(1)
		expect(surfaces.made[0]?.ops("fill").map(call => [call.clips > 0, call.alpha, call.shadow[1]])).toEqual([
			[true, 1, 0],
			[true, 1, 0]
		])
		expect(ctx.ops("fill").map(call => call.clips > 0)).toEqual([true, true])
	})

	it("stays inside the effects of the element that holds the picture", async () => {
		const host = new DrawingList()
		const glow = { effects: [{ kind: "glow", color: 0xff0000ff, radius: 4 }], parent: -1, x: 0, y: 0, width: 100, height: 50 } as const

		host.effectScope = host.addElementEffects(glow)
		// The first picture has no size: nothing of it, its shadow included, is drawn.
		host.addItem(ItemKind.IMAGE, IDENTITY, 0, 0, 0, 0, 0, 0, -1, -1, host.image(image()), host.shadow(SHADOW), 0, 0)
		host.addItem(ItemKind.IMAGE, IDENTITY, 0, 0, 100, 50, 0, 0, -1, -1, host.image(image()), host.shadow(SHADOW), 0, 0)
		host.addItem(ItemKind.IMAGE, IDENTITY, 0, 0, 100, 50, 0, 0, -1, -1, host.image(image()), -1, 0, 0)

		const out = await expandMetafiles(host, convert)

		expect(out.elementEffects).toEqual([glow, { effects: [CAST], parent: 0, x: 0, y: 0, width: 100, height: 50 }])
		expect(effects(out)).toEqual([1, 1, 0, 0])
	})

	it("is cast by an extruded picture's sides with it", async () => {
		const drawing = async (sp3d: string, fill = ""): Promise<DrawingData> => {
			const markup =
				'<p:pic><p:nvPicPr><p:cNvPr id="9" name="Chart"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
				'<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
				fill +
				`<a:effectLst><a:outerShdw blurRad="38100" dist="38100" dir="0"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>${sp3d}</p:spPr></p:pic>`
			const fixture = renderServices({
				parts: { [THEME_PART]: THEME, [SLIDE_PART]: part(markup) },
				rels: { [SLIDE_PART]: { rId1: "/ppt/media/image1.emf" } },
				types: { "/ppt/media/image1.emf": "image/x-emf" }
			})
			const slicing: Slicing = { pause: () => Promise.resolve(), sliceMs: 8, now: () => 0 }
			const node = elementById(fixture.documents.get(SLIDE_PART) as XmlDocument, 9)
			const deck = deckOf(
				[],
				[],
				[
					{
						id: 9,
						name: "Chart",
						hidden: false,
						kind: "pic",
						xfrm: xfrm(0, 0, 914400, 914400),
						src: src(fixture, SLIDE_PART, node)
					}
				]
			)
			const services = { ...fixture.services, bytes: () => Promise.resolve(PICTURE) }
			const rendered = await renderSlide(deck, SLIDE, services, slicing, new RenderReport())

			return rendered.layers[0]?.drawing as DrawingData
		}
		const flat = await drawing("")
		const extruded =
			'<a:scene3d><a:camera prst="obliqueTopRight"/><a:lightRig rig="threePt" dir="t"/></a:scene3d><a:sp3d extrusionH="254000"/>'
		const solid = await drawing(extruded)
		const filled = await drawing(extruded, '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>')

		expect(Array.from(flat.itemEffects ?? [])).toEqual([0, 0])
		expect(flat.elementEffects?.[0]?.effects).toMatchObject([{ kind: "outerShadow", blur: 4, dx: 4, dy: 0 }])
		expect(solid.itemCount).toBeGreaterThan(2)
		expect(Array.from(solid.itemEffects ?? [])).toEqual(new Array<number>(solid.itemCount).fill(0))
		// A fill under the picture is drawn over the sides, so it is in the group too.
		expect(filled.itemCount).toBeGreaterThan(solid.itemCount)
		expect(Array.from(filled.itemEffects ?? [])).toEqual(new Array<number>(filled.itemCount).fill(0))
	})
})
