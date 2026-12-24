import { describe, expect, it } from "vitest"
import { paintTextPageCanvas } from "../core/drawingml/canvas"
import { rgba } from "../core/drawingml/index"
import type { DocxPdfDocument, DocxPdfStyle } from "../core/docx/pdf/types"
import { layoutBody } from "../core/presentation/text/body"
import { toDocxPdfPage } from "../core/presentation/text/page"
import { resolveBody } from "../core/presentation/text/resolve"
import { MeasureCache } from "../core/text/index"
import { FIXTURE_ADVANCE, FIXTURE_ASCENT } from "./fixtures/presentation/textPage"
import { uprightPage } from "./fixtures/presentation/uprightPage"
import { pdfOf } from "./docxPdfFixtures"
import { RecordingCanvas } from "./presentationCanvasRecorder"
import { FakeMeasurer, testFont } from "./textFixtures"

// East Asian characters of sideways (eaVert) text: a fragment flagged UPRIGHT is turned back upright about its cell.

describe("painters: upright clusters of sideways text", () => {
	it("canvas: turns an upright fragment 90° counter-clockwise about its cell's centre, and nothing else", () => {
		const ctx = new RecordingCanvas()

		paintTextPageCanvas(ctx, uprightPage(), [1, 0, 0, 1, 0, 0])

		const [upright, plain] = ctx.ops("fillText")
		// The cell's centre: half the 9 px advance along the line, (18 − 6) / 2 above the baseline at 18.
		const cx = FIXTURE_ADVANCE / 2
		const cy = FIXTURE_ASCENT - (18 - 6) / 2

		expect(upright?.args).toEqual(["日", 0, 18])
		expect(upright?.transform).toEqual([0, -1, 1, 0, cx - cy, cy + cx])
		expect(plain?.transform).toEqual([1, 0, 0, 1, 0, 0])
	})

	it("canvas: keeps the characters of distributed eaVert text in one column, evenly apart", () => {
		const run = { kind: "r" as const, text: "\u6f22\u5b57\u6f22\u5b57", rPr: { sz: 1200 } }
		const { page } = layoutBody(
			resolveBody(
				{ bodyPr: { vertical: "eaVert" }, paragraphs: [{ pPr: { algn: "dist" }, runs: [run] }] },
				{ listStyles: [], bodyPr: [], fonts: { color: () => rgba("000000"), typeface: typeface => typeface } }
			),
			{ width: 208, height: 400 },
			{ fonts: { resolve: () => testFont() }, cache: new MeasureCache(new FakeMeasurer()) }
		)
		const ctx = new RecordingCanvas()

		paintTextPageCanvas(ctx, page, [1, 0, 0, 1, 0, 0])

		// Each 16 px glyph's middle on its baseline, through the turn it is drawn with.
		const middles = ctx.ops("fillText").map(({ args, transform: [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] }) => {
			const [x, y] = [Number(args[1]) + 8, Number(args[2])]

			return [a * x + c * y + e, b * x + d * y + f]
		})
		const [first = [0, 0]] = middles

		expect(middles.map(([along = 0, across = 0]) => [along - (first[0] ?? 0), across - (first[1] ?? 0)])).toEqual(
			[0, 64, 128, 192].map(along => [expect.closeTo(along, 3), expect.closeTo(0, 3)])
		)
	})

	it("PDF: draws an upright fragment with a text matrix turned 90° counter-clockwise, and a plain one as before", async () => {
		const style: DocxPdfStyle = {
			face: 0,
			bold: false,
			italic: false,
			slot: "ascii",
			language: "en-GB",
			size: 20,
			color: 0x1f2937ff,
			letterSpacing: 0,
			scaleX: 1,
			shift: 0,
			fit: "spread"
		}
		const text = uprightPage()
		const document: DocxPdfDocument = {
			pages: [toDocxPdfPage(text)],
			styles: [style],
			faces: [{ kind: "bundled", family: "carlito", weight: 400, italic: false }],
			decorations: [],
			links: [],
			objects: new Map(),
			media: new Map(),
			destinations: new Map(),
			outline: [],
			lang: "en-GB",
			title: "Deck",
			paints: text.paints,
			strokes: text.strokes
		}
		const content = new TextDecoder("latin1").decode((await pdfOf(document, { deflate: null })).bytes)
		const matrices = [...content.matchAll(/\n(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) Tm\n/g)].map(match =>
			match.slice(1, 5).map(Number)
		)

		// Text space is y-up: the page's [0 −1 1 0] turn is written 0 −1 −1 0; the plain line keeps 1 0 0 −1.
		expect(matrices).toEqual([
			[0, -1, -1, 0],
			[1, 0, 0, -1]
		])
	})
})
