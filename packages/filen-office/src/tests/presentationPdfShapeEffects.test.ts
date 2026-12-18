import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { installPresentationRealm, type RealmCanvas } from "../dom/presentation/services"
import { openPdf } from "./docxPdfFixtures"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { RecordingCanvas } from "./presentationCanvasRecorder"
import { deckPdf, installTestRealm, openDeck } from "./presentationExportFixtures"

// Shape effects in the PDF: the outer ones (the shadow the drawing carries, glow, reflection) drawn under the shape from
// the realm's raster of them (the PDF has no blur), written once however many slides show the same; inner shadows,
// soft edges and outer effects without a raster counted as content the pages lack.

// Children of a:effectLst in schema order (§20.1.8.26): glow, innerShdw, outerShdw, softEdge.

const EMU = 9525
const SHADOW =
	'<a:outerShdw blurRad="50800" dist="38100" dir="2700000" algn="tl" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw>'
const GLOW = '<a:glow rad="63500"><a:srgbClr val="FFC000"/></a:glow>'
const INNER = '<a:innerShdw blurRad="63500" dist="50800" dir="13500000"><a:srgbClr val="000000"/></a:innerShdw>'
const SOFT = '<a:softEdge rad="31750"/>'

function shape(effects: string, x = 200): string {
	return sp(
		4,
		"Rectangle 3",
		undefined,
		`${xfrm(x * EMU, 150 * EMU, 300 * EMU, 200 * EMU)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
			`<a:solidFill><a:srgbClr val="4472C4"/></a:solidFill><a:effectLst>${effects}</a:effectLst>`
	)
}

function deck(effects: string, slides = 1, x = 200): Uint8Array {
	return buildPptx({
		sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
		slides: Array.from({ length: slides }, () => ({ shapes: shape(effects, x) }))
	})
}

// A realm canvas whose contexts record what is drawn and read back half-transparent grey.
function recordingRealm(): { readonly canvas: RealmCanvas; readonly made: RecordingCanvas[] } {
	const made: RecordingCanvas[] = []
	const canvas: RealmCanvas = {
		canvas: (width, height) => {
			const context = new RecordingCanvas(width, height)

			context.pixels.fill(128)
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

	return { canvas, made }
}

async function imagesOn(bytes: Uint8Array, page: number): Promise<number> {
	const operators = await (await (await openPdf(bytes)).getPage(page)).getOperatorList()

	return operators.fnArray.filter(fn => fn === pdfjs.OPS.paintImageXObject).length
}

beforeAll(() => {
	installTestRealm()
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("presentation PDF shape effects", () => {
	it("counts every shape effect as left out when the realm cannot draw them", { timeout: 60_000 }, async () => {
		const { bytes, outcome } = await deckPdf(await openDeck(deck(GLOW + INNER + SHADOW + SOFT)))

		expect(await imagesOn(bytes, 1)).toBe(0)
		expect(outcome.pdf?.refused).toEqual([["untranslated", 4]])
	})

	it("draws the outer shadow and glow from the realm's raster, under the shape", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()
		const { bytes, outcome } = await deckPdf(await openDeck(deck(GLOW + INNER + SHADOW + SOFT)), { canvas: realm.canvas })

		expect(await imagesOn(bytes, 1)).toBe(1)
		// The inner shadow and the soft edge are still left out.
		expect(outcome.pdf?.refused).toEqual([["untranslated", 2]])

		const raster = realm.made[0]

		// The shape's box (300 x 200 px) grown by the shadow and glow, 2 pixels per px.
		expect(raster?.width ?? 0).toBeGreaterThan(600)
		expect(raster?.height ?? 0).toBeGreaterThan(400)
		// Copies drawn off the raster cast the shadow and the glow onto it; the shape itself is not on it.
		const cast = raster?.calls.filter(call => call.op === "fill" && call.shadow[1] > 0) ?? []

		expect(cast.length).toBe(2)
		expect(raster?.calls.some(call => call.op === "getImageData")).toBe(true)
	})

	it("writes the same effects of many slides once", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()
		const { bytes } = await deckPdf(await openDeck(deck(SHADOW, 3)), { canvas: realm.canvas })

		// Drawn once for the export: the same art on every slide.
		expect(realm.made).toHaveLength(1)

		for (const page of [1, 2, 3]) expect(await imagesOn(bytes, page)).toBe(1)

		// One raster and its soft mask.
		expect(new TextDecoder("latin1").decode(bytes).match(/\/Subtype\s*\/Image/gu)).toHaveLength(2)
	})

	it("paints the glow under the drawing's own shadow, as the slide on screen does", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()

		await deckPdf(await openDeck(deck(GLOW + SHADOW)), { canvas: realm.canvas })

		const cast = realm.made[0]?.calls.filter(call => call.op === "fill" && call.shadow[1] > 0) ?? []
		const glow = cast.findIndex(call => !call.shadow[0].startsWith("#000000"))
		const shadow = cast.findIndex(call => call.shadow[0].startsWith("#000000"))

		expect(glow).toBeGreaterThanOrEqual(0)
		expect(shadow).toBeGreaterThan(glow)
	})

	it("draws nothing and counts nothing for effects wholly off the slide", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()
		const { bytes, outcome } = await deckPdf(await openDeck(deck(GLOW + SHADOW, 1, -2000)), { canvas: realm.canvas })

		expect(realm.made).toHaveLength(0)
		expect(await imagesOn(bytes, 1)).toBe(0)
		expect(outcome.pdf?.refused ?? []).toEqual([])
	})

	it("draws nothing and counts nothing for a shape without effects", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()
		const { bytes, outcome } = await deckPdf(await openDeck(deck("")), { canvas: realm.canvas })

		expect(realm.made).toHaveLength(0)
		expect(await imagesOn(bytes, 1)).toBe(0)
		expect(outcome.pdf?.refused ?? []).toEqual([])
	})
})
