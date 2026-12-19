import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { memorySink } from "@filen/office/core/opc"
import { ELLIPSIS, UNCLIPPED } from "../core/drawingml/paintShared"
import type { TextBodyProps } from "../core/drawingml/displayList"
import type { TextBody } from "../core/presentation/model"
import type { SlideLayer, TextPage } from "../core/presentation/output"
import { resolveBodyPr } from "../core/presentation/inherit"
import { bodyPrXml } from "../core/presentation/render/markup"
import { layoutBody } from "../core/presentation/text/body"
import { resolveBody, type BodyContext } from "../core/presentation/text/resolve"
import { freshPptx } from "../core/pptx/write/fresh"
import {
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FragmentFloat,
	FragmentInt,
	LINE_FLOATS,
	LINE_INTS,
	LineFloat,
	LineInt,
	MeasureCache
} from "../core/text/index"
import { rgba } from "../core/drawingml/index"
import { renderSlideFor } from "../dom/presentation/engine/view"
import { installPresentationRealm } from "../dom/presentation/services"
import { deckPdf, installTestRealm, openDeck as openSession } from "./presentationExportFixtures"
import { openPdf, pageText } from "./docxPdfFixtures"
import { inflatedStreams } from "./pdfWriteFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { openDeck, partsOf, shapeOf, slideNode, text } from "./pptxWriteFixtures"
import { FakeMeasurer, testFont } from "./textFixtures"

// a:bodyPr vertOverflow and horzOverflow on slide text: read and inherited, written back, laid out (an ellipsis ends
// the last line that fits) and carried to the painters as the layer's text clip.

const CONTEXT: BodyContext = { listStyles: [], bodyPr: [], fonts: { color: () => rgba("000000"), typeface: typeface => typeface } }
const ENV = { fonts: { resolve: () => testFont() }, cache: new MeasureCache(new FakeMeasurer()) }
const NO_INSETS = { left: 0, top: 0, right: 0, bottom: 0 }

// 10 pt runs: 0.5 em (6.67 px) a letter in the fake measurer.
function textBody(paragraphs: readonly string[], bodyPr: Partial<TextBodyProps> = {}, rPr: Record<string, unknown> = {}): TextBody {
	return {
		bodyPr: { insets: NO_INSETS, ...bodyPr },
		paragraphs: paragraphs.map(words => ({ pPr: {}, runs: [{ kind: "r", text: words, rPr: { sz: 1000, ...rPr } }] }))
	}
}

// Each line's text as drawn: its fragments' text in visual order.
function lines(page: TextPage): string[] {
	const data = page.page
	const out: string[] = []

	for (let line = 0; line < data.lineCount; line++) {
		const source = data.sourceTexts[data.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? 0] ?? ""
		const first = data.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
		const count = data.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0
		let shown = ""

		for (let k = first; k < first + count; k++)
			shown += source.slice(
				data.fragmentInts[k * FRAGMENT_INTS + FragmentInt.TEXT_START],
				data.fragmentInts[k * FRAGMENT_INTS + FragmentInt.TEXT_END]
			)

		out.push(shown)
	}

	return out
}

// The right edge of a line's last fragment.
function lineEnd(page: TextPage, line: number): number {
	const data = page.page
	const first = data.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
	const last = first + (data.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0) - 1

	return (
		(data.fragmentFloats[last * FRAGMENT_FLOATS + FragmentFloat.X] ?? 0) +
		(data.fragmentFloats[last * FRAGMENT_FLOATS + FragmentFloat.WIDTH] ?? 0)
	)
}

function lineBottom(page: TextPage, line: number): number {
	const data = page.page

	return (data.lineFloats[line * LINE_FLOATS + LineFloat.TOP] ?? 0) + (data.lineFloats[line * LINE_FLOATS + LineFloat.HEIGHT] ?? 0)
}

// Four paragraphs, the second as wide as the box (15 letters, 100 px): with an ellipsis it loses a letter.
const PARAGRAPHS = ["aaaa", "bbbbbbbbbbbbbbb", "cccc", "dddd"]
const WIDTH = 101

function layout(bodyPr: Partial<TextBodyProps>, height: number, paragraphs: readonly string[] = PARAGRAPHS) {
	return layoutBody(resolveBody(textBody(paragraphs, bodyPr), CONTEXT), { width: WIDTH, height }, ENV)
}

// A box two lines tall.
function twoLines(): number {
	return lineBottom(layout({}, 1000).page, 1) + 1
}

describe("vertOverflow ellipsis in slide text layout", () => {
	it("ends the text at the last line that fits, its trailing letters dropped for the ellipsis", () => {
		const height = twoLines()
		const full = layout({}, height)
		const cut = layout({ verticalOverflow: "ellipsis" }, height)

		expect(lines(full.page)).toEqual(PARAGRAPHS)
		expect(lines(cut.page)).toEqual(["aaaa", `bbbbbbbbbbbbbb${ELLIPSIS}`])
		expect(lineEnd(cut.page, 1)).toBeLessThanOrEqual(WIDTH + 0.01)
		// Hit testing keeps every line; the height the text needs and its overflow are the whole text's.
		expect(cut.layout.lineCount).toBe(4)
		expect(cut.height).toBe(full.height)
		expect(cut.overflow).toBe(true)
		// The ellipsis is appended to its paragraph's text, so no offset of the paragraph moves.
		expect(cut.page.page.sourceTexts[1]).toBe(`${PARAGRAPHS[1] ?? ""}${ELLIPSIS}`)
	})

	it("appends the ellipsis to a line that has room for it, and drops trailing spaces before it", () => {
		const height = twoLines()

		expect(lines(layout({ verticalOverflow: "ellipsis" }, height, ["aaaa", "bb ", "cccc"]).page)).toEqual(["aaaa", `bb${ELLIPSIS}`])
	})

	it("always shows the first line, and leaves a body that fits as it is", () => {
		expect(lines(layout({ verticalOverflow: "ellipsis" }, 1).page)).toEqual([`aaaa${ELLIPSIS}`])
		expect(lines(layout({ verticalOverflow: "ellipsis" }, 1000).page)).toEqual(PARAGRAPHS)
	})

	it("anchors the lines shown, not the whole text", () => {
		const height = twoLines() + 5
		const bottom = layout({ verticalOverflow: "ellipsis", anchor: "b" }, height).page

		expect(bottom.page.lineCount).toBe(2)
		expect(lineBottom(bottom, 1)).toBeCloseTo(height, 3)

		const middle = layout({ verticalOverflow: "ellipsis", anchor: "ctr" }, height).page

		expect(middle.page.lineFloats[LineFloat.TOP]).toBeCloseTo((height - lineBottom(layout({}, 1000).page, 1)) / 2, 3)
	})

	it("cuts the underline of the letters it drops", () => {
		const height = twoLines()
		const cut = layoutBody(
			resolveBody(textBody(PARAGRAPHS, { verticalOverflow: "ellipsis" }, { u: "sng" }), CONTEXT),
			{ width: WIDTH, height },
			ENV
		)
		const data = cut.page.page
		const last = data.lineInts[LINE_INTS + LineInt.FIRST_DECORATION] ?? 0

		for (let d = last; d < data.decorationCount; d++) {
			const x = data.decorationFloats[d * 4] ?? 0
			const width = data.decorationFloats[d * 4 + 2] ?? 0

			expect(x + width).toBeLessThanOrEqual(lineEnd(cut.page, 1) + 0.01)
		}
	})

	it("lays every line out with the ellipsis turned off", () => {
		const whole = layoutBody(
			resolveBody(textBody(PARAGRAPHS, { verticalOverflow: "ellipsis" }), CONTEXT),
			{ width: WIDTH, height: twoLines() },
			ENV,
			{
				ellipsis: false
			}
		)

		expect(lines(whole.page)).toEqual(PARAGRAPHS)
	})

	it("clip keeps every line (the painters clip them)", () => {
		expect(lines(layout({ verticalOverflow: "clip" }, twoLines()).page)).toEqual(PARAGRAPHS)
	})
})

describe("vertOverflow and horzOverflow in the slide model", () => {
	it("inherit attribute by attribute and come back as the scratch marker's a:bodyPr", () => {
		const resolved = resolveBodyPr([{ horizontalOverflow: "clip" }, { verticalOverflow: "ellipsis", horizontalOverflow: "overflow" }])

		expect(resolved).toMatchObject({ verticalOverflow: "ellipsis", horizontalOverflow: "clip" })
		expect(resolveBodyPr([{}]).verticalOverflow).toBeUndefined()
		expect(bodyPrXml(resolved)).toContain('vertOverflow="ellipsis" horzOverflow="clip">')
		expect(bodyPrXml(resolveBodyPr([{ verticalOverflow: "overflow" }]))).not.toContain("Overflow=")
	})

	it("are written once with the shape's edited a:bodyPr", async () => {
		const opened = await openDeck(
			buildPptx({
				slides: [
					{
						layout: 2,
						shapes: sp(
							10,
							"Box",
							undefined,
							xfrm(0, 0, 952500, 476250),
							body(para("x"), '<a:bodyPr vertOverflow="clip" horzOverflow="clip"/>')
						)
					}
				]
			})
		)
		const shape = shapeOf(slideNode(opened, 0), 10)

		expect(shape.text?.bodyPr).toMatchObject({ verticalOverflow: "clip", horizontalOverflow: "clip" })

		shape.props = { bodyPr: { anchor: "b" } }

		const sink = memorySink()
		const outcome = await freshPptx(opened.deck, opened.source, sink, {})

		if (outcome.kind !== "written") throw new Error(outcome.kind)

		const slide = text((await partsOf(sink.bytes())).get("ppt/slides/slide1.xml"))

		expect(slide).toContain('anchor="b"')
		expect(slide.match(/vertOverflow="clip"/gu)).toHaveLength(1)
		expect(slide.match(/horzOverflow="clip"/gu)).toHaveLength(1)
	})
})

describe("vertOverflow and horzOverflow on a rendered slide", () => {
	beforeAll(installTestRealm)
	afterAll(() => installPresentationRealm(undefined))

	const WORDS = ["first line", "second line", "third line", "fourth line", "fifth line", "sixth line"].map(words => para(words)).join("")
	const shape = (id: number, attributes: string, children = ""): string =>
		sp(
			id,
			`Box ${String(id)}`,
			undefined,
			xfrm(0, 0, 952500, 476250),
			body(WORDS, `<a:bodyPr lIns="0" tIns="0" rIns="0" bIns="0" wrap="square"${attributes}>${children}</a:bodyPr>`)
		)

	const deck = (): Uint8Array =>
		buildPptx({
			slides: [
				{
					layout: 2,
					shapes:
						shape(10, ' vertOverflow="ellipsis" horzOverflow="clip"') +
						shape(11, ' vertOverflow="clip"') +
						shape(12, ' horzOverflow="clip"') +
						shape(13, "") +
						shape(14, ' vertOverflow="ellipsis"', '<a:prstTxWarp prst="textArchUp"><a:avLst/></a:prstTxWarp>')
				}
			]
		})

	async function layers(): Promise<Map<number, SlideLayer>> {
		const context = await openSession(deck())
		const ref = context.session.deck.slides[0]

		if (ref === undefined) throw new Error("no slide")

		const render = await renderSlideFor(context, ref)

		return new Map(render.layers.flatMap(layer => (layer.text === undefined ? [] : [[layer.shape.id, layer] as const])))
	}

	it("clips the text to its box on the axes they clip, and ends an ellipsis body at the last line that fits", async () => {
		const shown = await layers()
		const both = shown.get(10)
		const vertical = shown.get(11)
		const horizontal = shown.get(12)

		expect(both?.textClip?.map(value => Math.round(value * 1000) / 1000)).toEqual([0, 0, 100, 50])
		expect(vertical?.textClip?.map(value => Math.round(value * 1000) / 1000)).toEqual([-UNCLIPPED, 0, 100 + UNCLIPPED, 50])
		expect(horizontal?.textClip?.map(value => Math.round(value * 1000) / 1000)).toEqual([0, -UNCLIPPED, 100, 50 + UNCLIPPED])
		expect(shown.get(13)?.textClip).toBeUndefined()

		const cut = both?.text
		const whole = vertical?.text

		if (cut === undefined || whole === undefined) throw new Error("no text")

		const drawn = lines(cut)

		expect(drawn.length).toBeGreaterThan(0)
		expect(drawn.length).toBeLessThan(whole.page.lineCount)
		expect(drawn[drawn.length - 1]?.endsWith(ELLIPSIS)).toBe(true)
		expect(lineBottom(cut, drawn.length - 1)).toBeLessThanOrEqual(50.01)
	})

	it("lays a warped ellipsis body out whole and leaves it unclipped (the warp fits every line to the shape)", async () => {
		const warped = (await layers()).get(14)

		expect(warped?.textClip).toBeUndefined()
		expect(warped?.text === undefined ? "" : lines(warped.text).join(" ")).toBe(
			"first line second line third line fourth line fifth line sixth line"
		)
	})

	it("clips the exported text to the box and shows the ellipsis", { timeout: 60_000 }, async () => {
		const { bytes } = await deckPdf(await openSession(deck()))
		const content = inflatedStreams(bytes)

		// Box 10 both ways, then 11 and 12 one way each (UNCLIPPED past the box on the other).
		expect(content).toMatch(/\n0 0 100 50 re\nW n\n/u)
		expect(content).toMatch(/\n-100000 0 200100 50 re\nW n\n/u)
		expect(content).toMatch(/\n0 -100000 100 200050 re\nW n\n/u)
		expect(await pageText(await openPdf(bytes), 1)).toContain(ELLIPSIS)
	})
})
