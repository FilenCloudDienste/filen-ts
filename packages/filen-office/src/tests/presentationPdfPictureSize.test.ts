import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { openPdf } from "./docxPdfFixtures"
import { ByteWriter, wmf } from "./metafileFixtures"
import { encodePng, latin1, ScalingDecoder } from "./pdfWriteFixtures"
import { body, buildPptx, sp, xfrm } from "./pptxFixtures"
import { deckPdf, installTestRealm, openDeck } from "./presentationExportFixtures"
import { installPresentationRealm } from "../dom/presentation/services"

// A slide's picture is written with the pixels its drawn size needs at the writer's resolution, not every pixel of
// its source; drawn larger on a later slide, it is written again for that size. Its bytes are read from the package
// again only for such a rewrite, never held for the whole export.

const EMU = 9525
// 1200 × 900 opaque RGB.
const LARGE = encodePng({ width: 1200, height: 900, colorType: 2, pixel: (x, y) => [x & 255, y & 255, 9] })

function pic(id: number, width: number, height: number): string {
	return (
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="Picture ${String(id)}" descr="Photo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
		'<p:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
		`<p:spPr>${xfrm(100 * EMU, 100 * EMU, width * EMU, height * EMU)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
	)
}

function deck(sizes: readonly (readonly [number, number])[], picture: Uint8Array = LARGE): Uint8Array {
	return buildPptx({
		sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
		slides: sizes.map(([width, height]) => ({ shapes: pic(5, width, height), rels: [["rId9", "image", "../media/image1.png"]] })),
		parts: { "ppt/media/image1.png": { data: picture, type: "image/png" } }
	})
}

function imageWidths(bytes: Uint8Array): number[] {
	return [...latin1(bytes).matchAll(/\/Subtype \/Image[^>]*?\/Width (\d+)/gu)].map(match => Number(match[1]))
}

// The size (pt) each image of the first page is drawn at, from the transforms in force where it is painted.
async function drawnImageSizes(bytes: Uint8Array): Promise<(readonly [number, number])[]> {
	const pdf = await openPdf(bytes)
	const operators = await (await pdf.getPage(1)).getOperatorList()
	const sizes: (readonly [number, number])[] = []
	const stack: number[][] = []
	let matrix = [1, 0, 0, 1, 0, 0]

	operators.fnArray.forEach((fn, k) => {
		if (fn === pdfjs.OPS.save) stack.push(matrix)
		else if (fn === pdfjs.OPS.restore) matrix = stack.pop() ?? matrix
		else if (fn === pdfjs.OPS.transform) {
			const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = operators.argsArray[k] as number[]
			const [m0 = 1, m1 = 0, m2 = 0, m3 = 1, m4 = 0, m5 = 0] = matrix

			matrix = [a * m0 + b * m2, a * m1 + b * m3, c * m0 + d * m2, c * m1 + d * m3, e * m0 + f * m2 + m4, e * m1 + f * m3 + m5]
		} else if (fn === pdfjs.OPS.paintImageXObject) {
			const [m0 = 1, m1 = 0, m2 = 0, m3 = 1] = matrix

			sizes.push([Math.hypot(m0, m1), Math.hypot(m2, m3)])
		}
	})

	return sizes
}

// The pixels the writer was asked to keep for a picture drawn at `points` (pt): those of its 300 ppi, within the
// rounding of the drawn size read back from the page.
function expectPixelsFor(target: { readonly width: number; readonly height: number } | undefined, points: readonly [number, number]): void {
	expect(Math.abs((target?.width ?? 0) - (points[0] * 300) / 72)).toBeLessThan(1.01)
	expect(Math.abs((target?.height ?? 0) - (points[1] * 300) / 72)).toBeLessThan(1.01)
}

beforeAll(() => {
	installTestRealm()
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("presentation PDF picture size", () => {
	it("writes a large picture drawn small on two slides once, with the pixels its drawn size needs", { timeout: 60_000 }, async () => {
		const decoder = new ScalingDecoder()
		const reads: string[] = []
		// 96 × 72 px drawn at 300 ppi: 300 × 225 pixels.
		const { bytes, outcome } = await deckPdf(
			await openDeck(
				deck([
					[96, 72],
					[96, 72]
				])
			),
			{ decoder, onImage: part => reads.push(part) }
		)

		expect(outcome.pdf?.refused ?? []).toEqual([])
		expect(decoder.targets).toEqual([{ width: 300, height: 225 }])
		expect(imageWidths(bytes)).toEqual([300])
		expect(reads).toEqual(["/ppt/media/image1.png"])
	})

	it("writes the picture again with every pixel where a later slide draws it larger", { timeout: 60_000 }, async () => {
		const decoder = new ScalingDecoder()
		const reads: string[] = []
		const { bytes } = await deckPdf(
			await openDeck(
				deck([
					[96, 72],
					[480, 360]
				])
			),
			{ decoder, onImage: part => reads.push(part) }
		)

		expect(decoder.targets[0]).toEqual({ width: 300, height: 225 })
		expect(imageWidths(bytes).sort((a, b) => a - b)).toEqual([300, 1200])
		// Once for the first slide, again for the rewrite.
		expect(reads).toEqual(["/ppt/media/image1.png", "/ppt/media/image1.png"])
	})

	it("reads a picture once where it is first drawn with every pixel", { timeout: 60_000 }, async () => {
		const reads: string[] = []
		const { bytes } = await deckPdf(
			await openDeck(
				deck([
					[480, 360],
					[96, 72],
					[480, 360]
				])
			),
			{ decoder: new ScalingDecoder(), onImage: part => reads.push(part) }
		)

		expect(imageWidths(bytes)).toEqual([1200])
		expect(reads).toEqual(["/ppt/media/image1.png"])
	})

	it("counts a picture the writer refuses once across slides, and reads it once", { timeout: 60_000 }, async () => {
		const reads: string[] = []
		const { bytes, outcome } = await deckPdf(
			await openDeck(
				deck(
					[
						[96, 72],
						[480, 360],
						[96, 72]
					],
					new TextEncoder().encode("not a picture")
				)
			),
			{ decoder: new ScalingDecoder(), onImage: part => reads.push(part) }
		)

		expect(imageWidths(bytes)).toEqual([])
		expect(outcome.pdf?.refused).toEqual([["image", 1]])
		expect(reads).toEqual(["/ppt/media/image1.png"])
	})

	it("writes a picture bullet with the pixels its drawn size needs", { timeout: 60_000 }, async () => {
		const decoder = new ScalingDecoder()
		const bullet =
			'<a:p><a:pPr marL="342900" indent="-342900"><a:buBlip><a:blip r:embed="rId9"/></a:buBlip></a:pPr><a:r><a:rPr lang="en-GB" sz="2400"/><a:t>Pictured</a:t></a:r></a:p>'
		const { bytes } = await deckPdf(
			await openDeck(
				buildPptx({
					sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
					slides: [
						{
							shapes: sp(3, "Content 2", 'idx="1"', xfrm(100 * EMU, 150 * EMU, 450 * EMU, 300 * EMU), body(bullet)),
							rels: [["rId9", "image", "../media/image1.png"]]
						}
					],
					parts: { "ppt/media/image1.png": { data: LARGE, type: "image/png" } }
				})
			),
			{ decoder }
		)
		const drawn = await drawnImageSizes(bytes)

		expect(drawn).toHaveLength(1)
		expect(decoder.targets).toHaveLength(1)
		expectPixelsFor(decoder.targets[0], drawn[0] ?? [0, 0])
		// Scaled down, never below the target (the picture keeps its aspect).
		expect(imageWidths(bytes)[0]).toBeGreaterThanOrEqual(decoder.targets[0]?.width ?? 0)
		expect(imageWidths(bytes)[0]).toBeLessThan(1200)
	})

	it("writes a metafile's embedded bitmap with the pixels its drawn size needs", { timeout: 60_000 }, async () => {
		const decoder = new ScalingDecoder()
		// A 1200 × 600 32-bit DIB (embedded as a PNG), stretched onto the metafile's 1 × 0.5 inch frame.
		const info = new ByteWriter().u32(40).i32(1200).i32(600).u16(1).u16(32).u32(0).u32(0).u32(0).u32(0).u32(0).u32(0).done()
		const bits = new Uint8Array(1200 * 600 * 4).fill(0x80)
		const blit = new ByteWriter()
			.u32(0x00cc0020)
			.i16(600)
			.i16(1200)
			.i16(0)
			.i16(0)
			.i16(720)
			.i16(1440)
			.i16(0)
			.i16(0)
			.raw(new ByteWriter().raw(info).raw(bits).done())
			.done()
		const metafile = wmf().record(0x12d, [0]).recordBytes(0xb41, blit).build([0, 0, 1440, 720])
		const { bytes } = await deckPdf(
			await openDeck(
				buildPptx({
					sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
					slides: [{ shapes: pic(5, 96, 48), rels: [["rId9", "image", "../media/image1.wmf"]] }],
					parts: { "ppt/media/image1.wmf": { data: metafile, type: "image/x-wmf" } }
				})
			),
			{ decoder }
		)
		const drawn = await drawnImageSizes(bytes)

		expect(drawn).toHaveLength(1)
		expect(decoder.targets).toHaveLength(1)
		expectPixelsFor(decoder.targets[0], drawn[0] ?? [0, 0])
		// Scaled down, never below the target (the picture keeps its aspect).
		expect(imageWidths(bytes)[0]).toBeGreaterThanOrEqual(decoder.targets[0]?.width ?? 0)
		expect(imageWidths(bytes)[0]).toBeLessThan(1200)
	})
})
