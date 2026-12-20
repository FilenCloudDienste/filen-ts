import { describe, expect, it } from "vitest"
import type { DrawingData } from "../core/drawingml/data"
import { ItemInt, ItemKind, rgbaHex } from "../core/drawingml/displayList"
import { DEFAULT_PRESENTATION_BUDGETS, type PresentationBudgets } from "../core/presentation/budget"
import { parseInkml, strokesInBox, type InkDrawing } from "../core/presentation/inkml"
import { renderSlide } from "../core/presentation/render/slide"
import type { Slicing } from "../core/slicing"
import { parseXml } from "../core/xml/index"
import { openRenderDeck } from "./fixtures/presentation/renderDeck"
import { buildPptx } from "./pptxFixtures"

const SLICING: Slicing = { pause: () => Promise.resolve(), sliceMs: 8, now: () => 0 }
const EMU_PER_PX = 9525
const INKML = "http://www.w3.org/2003/InkML"
const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"

function never(): never {
	throw new Error("unexpected")
}

function ink(body: string, definitions: string = ""): InkDrawing | undefined {
	return parseInkml(
		parseXml(
			new TextEncoder().encode(
				`<inkml:ink xmlns:inkml="${INKML}"><inkml:definitions>${definitions}</inkml:definitions>${body}</inkml:ink>`
			)
		),
		1_000_000,
		20_000
	)
}

function pointsOf(drawing: InkDrawing | undefined, trace: number = 0): number[] {
	return [...(drawing?.traces[trace]?.points ?? [])]
}

const CONTEXT =
	'<inkml:context xml:id="ctx0"><inkml:inkSource xml:id="inkSrc0"><inkml:traceFormat>' +
	'<inkml:channel name="X" type="integer" units="cm"/><inkml:channel name="Y" type="integer" units="cm"/><inkml:channel name="T" type="integer" units="dev"/>' +
	"</inkml:traceFormat></inkml:inkSource></inkml:context>"

describe("InkML traces", () => {
	it("decodes explicit values, first and second differences, and values written without separators", () => {
		// PowerPoint's encoding: an explicit first point, then a first difference, then second differences that hold
		// for the points after them.
		const drawing = ink('<inkml:trace contextRef="#ctx0">100 200 0,\'10\'-5\'7,"2"0"1,1-3 0,0 0 0</inkml:trace>', CONTEXT)

		// x: 100, +10, +12, +15, +18; y: 200, -5, -10, -18, -26.
		expect(pointsOf(drawing)).toEqual([100, 200, 110, 195, 122, 190, 135, 182, 148, 174])
	})

	it("reads X and Y wherever the trace format puts them and ignores the other channels", () => {
		const context =
			'<inkml:context xml:id="c"><inkml:traceFormat><inkml:channel name="F"/><inkml:channel name="Y"/><inkml:channel name="X"/></inkml:traceFormat></inkml:context>'
		const drawing = ink('<inkml:trace contextRef="#c">7 20 10, 8 21 11 9 9</inkml:trace>', context)

		expect(pointsOf(drawing)).toEqual([10, 20, 11, 21])
	})

	it("reads X Y pairs where no trace format is given, decimals and an explicit value after differences", () => {
		const drawing = ink("<inkml:trace>1.5 2, '1'-.5, !10!10</inkml:trace>")

		expect(pointsOf(drawing)).toEqual([1.5, 2, 2.5, 1.5, 10, 10])
	})

	it("takes each trace's brush from its brushRef, its context or its trace group", () => {
		const definitions =
			CONTEXT +
			'<inkml:brush xml:id="pen"><inkml:brushProperty name="width" value="0.1" units="cm"/><inkml:brushProperty name="color" value="#E71224"/></inkml:brush>' +
			'<inkml:brush xml:id="marker"><inkml:brushProperty name="width" value="2" units="mm"/><inkml:brushProperty name="color" value="#FFFF00"/>' +
			'<inkml:brushProperty name="transparency" value="51"/><inkml:brushProperty name="rasterOp" value="maskPen"/></inkml:brush>'
		const drawing = ink(
			'<inkml:trace contextRef="#ctx0" brushRef="#pen">0 0 0, 10 10 1</inkml:trace>' +
				'<inkml:traceGroup brushRef="#marker"><inkml:annotationXML><inkml:context xml:id="ctx0"/></inkml:annotationXML>' +
				'<inkml:trace contextRef="#ctx0">0 5 0, 20 5 1</inkml:trace></inkml:traceGroup>' +
				"<inkml:trace>3 3, 4 4</inkml:trace>",
			definitions
		)

		expect(drawing?.traces.map(trace => trace.brush)).toEqual([
			{ width: 36_000, color: "E71224", opacity: 1, highlighter: false },
			{ width: 72_000, color: "FFFF00", opacity: 0.8, highlighter: true },
			{ width: 19_080, color: "000000", opacity: 1, highlighter: false }
		])
		expect(pointsOf(drawing, 1)).toEqual([0, 5, 20, 5])
		expect(drawing).toMatchObject({ minX: 0, minY: 0, maxX: 20, maxY: 10 })
	})

	it("reads nothing from a part with no traces, one that is no InkML, or one over the point budget", () => {
		expect(ink("", CONTEXT)).toBeUndefined()
		expect(parseInkml(parseXml(new TextEncoder().encode("<root><trace>1 2</trace></root>")), 10, 10)).toBeUndefined()
		expect(
			parseInkml(
				parseXml(
					new TextEncoder().encode(`<inkml:ink xmlns:inkml="${INKML}"><inkml:trace>0 0, 1 1, 2 2</inkml:trace></inkml:ink>`)
				),
				2,
				10
			)
		).toBeUndefined()
	})

	it("reads nothing from a part of more traces than allowed, empty traces counted", () => {
		const parse = (body: string, traces: number): InkDrawing | undefined =>
			parseInkml(parseXml(new TextEncoder().encode(`<inkml:ink xmlns:inkml="${INKML}">${body}</inkml:ink>`)), 1_000, traces)

		expect(parse("<inkml:trace>1 2</inkml:trace>".repeat(3), 3)?.traces).toHaveLength(3)
		expect(parse("<inkml:trace>1 2</inkml:trace>".repeat(4), 3)).toBeUndefined()
		expect(parse("<inkml:trace/>".repeat(4) + "<inkml:trace>1 2</inkml:trace>", 3)).toBeUndefined()
	})

	it("reads X and Y as the default pair where a trace format names them past its first channels", () => {
		const context = `<inkml:context xml:id="c"><inkml:traceFormat>${'<inkml:channel name="Z"/>'.repeat(200)}<inkml:channel name="X"/><inkml:channel name="Y"/></inkml:traceFormat></inkml:context>`
		const drawing = ink('<inkml:traceGroup contextRef="#c"><inkml:trace>1 2, 3 4</inkml:trace></inkml:traceGroup>', context)

		expect(pointsOf(drawing)).toEqual([1, 2, 3, 4])
	})

	it("applies a stream context's own brush and ink source trace format to the traces after it", () => {
		const drawing = ink(
			'<inkml:context><inkml:brush><inkml:brushProperty name="color" value="#FF0000"/></inkml:brush>' +
				'<inkml:inkSource><inkml:traceFormat><inkml:channel name="Y"/><inkml:channel name="X"/></inkml:traceFormat></inkml:inkSource></inkml:context>' +
				"<inkml:trace>1 2, 3 4</inkml:trace>"
		)

		expect(drawing?.traces[0]?.brush.color).toBe("FF0000")
		expect(pointsOf(drawing)).toEqual([2, 1, 4, 3])
	})

	it("keeps a referenced context's format under a stream context that only sets a brush", () => {
		const context =
			'<inkml:context xml:id="c"><inkml:traceFormat><inkml:channel name="Y"/><inkml:channel name="X"/></inkml:traceFormat></inkml:context>' +
			'<inkml:brush xml:id="b"><inkml:brushProperty name="color" value="#00FF00"/></inkml:brush>'
		const drawing = ink('<inkml:context contextRef="#c" brushRef="#b"/><inkml:trace>1 2</inkml:trace>', context)

		expect(drawing?.traces[0]?.brush.color).toBe("00FF00")
		expect(pointsOf(drawing)).toEqual([2, 1])
	})

	it("stretches the points' bounds to the content part's box, centring an axis they do not extend along", () => {
		const drawing = ink("<inkml:trace>10 10, 30 20</inkml:trace><inkml:trace>10 15, 30 15</inkml:trace>") ?? never()
		const placed = strokesInBox(drawing, 1000, 500)

		expect([...(placed[0]?.points ?? [])]).toEqual([0, 0, 1000, 500])
		expect([...(placed[1]?.points ?? [])]).toEqual([0, 250, 1000, 250])

		const flat = strokesInBox(ink("<inkml:trace>0 5, 10 5</inkml:trace>") ?? never(), 1000, 0)

		expect([...(flat[0]?.points ?? [])]).toEqual([0, 0, 1000, 0])
	})
})

function contentPart(relId: string): string {
	return (
		`<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:p14="${P14}" Requires="p14">` +
		`<p:contentPart p14:bwMode="auto" r:id="${relId}"><p14:nvContentPartPr><p14:cNvPr id="9" name="Ink 8"/><p14:cNvContentPartPr/><p14:nvPr/></p14:nvContentPartPr>` +
		'<p14:xfrm><a:off x="952500" y="476250"/><a:ext cx="1905000" cy="952500"/></p14:xfrm></p:contentPart></mc:Choice>' +
		'<mc:Fallback><p:pic><p:nvPicPr><p:cNvPr id="9" name="Ink 8"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdPicture"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
		'<p:spPr><a:xfrm><a:off x="923000" y="446000"/><a:ext cx="1964000" cy="1012000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic></mc:Fallback></mc:AlternateContent>'
	)
}

const INK_PART =
	`<?xml version="1.0" encoding="UTF-8"?><inkml:ink xmlns:inkml="${INKML}"><inkml:definitions>${CONTEXT}` +
	'<inkml:brush xml:id="br0"><inkml:brushProperty name="width" value="0.1" units="cm"/><inkml:brushProperty name="color" value="#0070C0"/></inkml:brush></inkml:definitions>' +
	'<inkml:trace contextRef="#ctx0" brushRef="#br0">0 0 0,\'50\'25\'1,"0"0"0</inkml:trace></inkml:ink>'

async function renderInkLayers(
	inkPart: string | undefined,
	count: number,
	budgets: Partial<PresentationBudgets> = {},
	after: string = ""
): Promise<DrawingData[]> {
	const bytes = buildPptx({
		slides: [
			{
				shapes: contentPart("rIdInk").repeat(count) + after,
				rels: [
					[
						"rIdInk",
						"http://schemas.microsoft.com/office/2011/relationships/ink",
						inkPart === undefined ? "../ink/missing.xml" : "../ink/ink1.xml"
					],
					["rIdPicture", "image", "../media/image1.png"]
				]
			}
		],
		parts: {
			...(inkPart === undefined ? {} : { "ppt/ink/ink1.xml": { data: inkPart, type: "application/inkml+xml" } }),
			"ppt/media/image1.png": { data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), type: "image/png" }
		}
	})
	const opened = (await openRenderDeck(bytes)) ?? never()
	const services = { ...opened.services, budgets: { ...DEFAULT_PRESENTATION_BUDGETS, ...budgets } }
	const render = await renderSlide(opened.deck, opened.deck.slides[0] ?? never(), services, SLICING)

	return render.layers.filter(candidate => candidate.role === "ink").map(layer => layer.drawing)
}

async function renderInk(inkPart: string | undefined): Promise<DrawingData> {
	return (await renderInkLayers(inkPart, 1))[0] ?? never()
}

function drawsPicture(drawing: DrawingData): boolean {
	return drawing.images.some(image => image.partName === "/ppt/media/image1.png")
}

// A freeform of three path commands.
const FREEFORM =
	'<p:sp><p:nvSpPr><p:cNvPr id="20" name="Freeform"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm>' +
	'<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="0" b="0"/><a:pathLst><a:path w="100" h="100">' +
	'<a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="100" y="0"/></a:lnTo><a:lnTo><a:pt x="100" y="100"/></a:lnTo></a:path></a:pathLst></a:custGeom></p:spPr></p:sp>'

describe("ink content parts on a slide", () => {
	it("draws the part's strokes in the content part's box with the brush's width and colour", async () => {
		const drawing = await renderInk(INK_PART)
		const paths: number[] = []

		for (let item = 0; item < drawing.itemCount; item++)
			if (drawing.itemInts[item * 10 + ItemInt.KIND] === ItemKind.PATH) paths.push(item)

		expect(drawing.images).toEqual([])
		expect(paths).toHaveLength(1)

		const stroke = drawing.strokes[drawing.itemInts[(paths[0] ?? 0) * 10 + ItemInt.STROKE] ?? -1] ?? never()
		const paint = drawing.paints[stroke.paint]

		expect(stroke.width).toBeCloseTo(36_000 / EMU_PER_PX, 6)
		expect(stroke.cap).toBe("round")
		expect(paint?.kind === "solid" ? rgbaHex(paint.color).slice(0, 6).toUpperCase() : undefined).toBe("0070C0")
		// The layer is the content part's box, not the slide.
		expect(drawing.width).toBeCloseTo(1_905_000 / EMU_PER_PX, 6)
		expect(drawing.height).toBeCloseTo(952_500 / EMU_PER_PX, 6)
	})

	it("draws the Fallback picture where the ink part is missing or holds no strokes", async () => {
		for (const part of [undefined, `<inkml:ink xmlns:inkml="${INKML}"/>`]) {
			const drawing = await renderInk(part)

			expect(drawing.images.map(image => image.partName)).toEqual(["/ppt/media/image1.png"])
		}
	})

	it("draws the ink past the slide's point budget from its fallback pictures, the part related again included", async () => {
		// Three points per content part, five allowed on the slide.
		const layers = await renderInkLayers(INK_PART, 3, { inkPointsPerSlide: 5 })

		expect(layers.map(drawsPicture)).toEqual([false, true, true])
	})

	it("draws the ink that would push the slide past its path-command budget from its fallback picture", async () => {
		// Forty-eight points of ink fit fifty commands alone, not with the freeform after it: the ink gives way, the slide still renders.
		const long = `<?xml version="1.0" encoding="UTF-8"?><inkml:ink xmlns:inkml="${INKML}"><inkml:trace>${Array.from({ length: 48 }, (_, index) => `${String(index)} ${String(index % 7)}`).join(", ")}</inkml:trace></inkml:ink>`
		const layers = await renderInkLayers(long, 1, { pathCommandsPerSlide: 50 }, FREEFORM)

		expect(layers.map(drawsPicture)).toEqual([true])

		const fits = await renderInkLayers(long, 1, { pathCommandsPerSlide: 200 }, FREEFORM)

		expect(fits.map(drawsPicture)).toEqual([false])
	})

	it("draws ink of more traces than the slide has shapes left from its fallback picture", async () => {
		// Each trace is written as a shape: six one-point traces per part, beside the slide's two content parts and the
		// master's logo and the layout's line.
		const dots = `<?xml version="1.0" encoding="UTF-8"?><inkml:ink xmlns:inkml="${INKML}">${"<inkml:trace>1 2</inkml:trace>".repeat(6)}</inkml:ink>`

		expect((await renderInkLayers(dots, 2, { shapesPerSlide: 16 })).map(drawsPicture)).toEqual([false, false])
		expect((await renderInkLayers(dots, 2, { shapesPerSlide: 15 })).map(drawsPicture)).toEqual([false, true])
		// A part of more traces than a slide may hold shapes is not read at all.
		expect((await renderInkLayers(dots, 1, { shapesPerSlide: 5 })).map(drawsPicture)).toEqual([true])
	})
})
