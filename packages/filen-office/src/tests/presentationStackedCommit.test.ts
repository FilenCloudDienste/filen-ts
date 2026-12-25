import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import type { TextBody } from "../core/presentation/model"
import type { TextPage } from "../core/presentation/output"
import { LINE_FLOATS, LINE_INTS, LineFloat, LineInt } from "../core/text/index"
import { layoutShapeText } from "../dom/presentation/engine/text"
import { presentationTextServices, renderSlideFor } from "../dom/presentation/engine/view"
import { installPresentationRealm } from "../dom/presentation/services"
import { HmtxMeasurer, nodeFontAssets, nodeFontHost } from "./layoutFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { editHarness, shapeById } from "./presentationEditFixtures"

// Stacked text typed into a shape sized to it, with the fonts, the edit step and the slide render of the app: the slide
// shows the columns the editor showed, though the file rounds the shape's box to whole EMU and the display list to floats.

const SHAPE = 3

beforeAll(() => {
	installPresentationRealm({
		text: {
			fontHost: nodeFontHost,
			replayFonts: true,
			fontAssets: nodeFontAssets,
			measurer: new HmtxMeasurer(),
			yield: () => Promise.resolve()
		},
		canvas: {
			canvas: () => undefined,
			decode: () => Promise.reject(new Error("no pictures")),
			copy: () => Promise.reject(new Error("no pictures")),
			fontsReady: () => Promise.resolve()
		}
	})
})

afterAll(() => {
	installPresentationRealm(undefined)
})

function columnsOf({ page }: TextPage): string[] {
	const out: { readonly centre: number; text: string }[] = []

	for (let line = 0; line < page.lineCount; line++) {
		const float = (at: number): number => page.lineFloats[line * LINE_FLOATS + at] ?? 0
		const int = (at: number): number => page.lineInts[line * LINE_INTS + at] ?? 0
		const centre = float(LineFloat.X) + float(LineFloat.WIDTH) / 2
		const text = (page.sourceTexts[int(LineInt.SOURCE)] ?? "").slice(int(LineInt.TEXT_START), int(LineInt.TEXT_END))
		const last = out.at(-1)

		if (last !== undefined && Math.abs(last.centre - centre) < 1) last.text += text
		else out.push({ centre, text })
	}

	return out.map(column => column.text)
}

// A stacked text box a line high in a group whose child space is `scale` times the slide's.
function deck(scale: number): Uint8Array {
	const child = (emu: number): string => String(Math.round(emu * scale))
	const box = sp(
		SHAPE,
		"Box",
		undefined,
		`<a:xfrm><a:off x="0" y="0"/><a:ext cx="${child(4_000_000)}" cy="${child(369_332)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
		body(para(""), '<a:bodyPr vert="wordArtVert" wrap="square"><a:spAutoFit/></a:bodyPr>')
	)

	return buildPptx({
		slides: [
			{
				shapes:
					'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="20" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm>' +
					`<a:off x="500000" y="500000"/><a:ext cx="4000000" cy="4000000"/><a:chOff x="0" y="0"/><a:chExt cx="${child(4_000_000)}" cy="${child(4_000_000)}"/>` +
					`</a:xfrm></p:grpSpPr>${box}</p:grpSp>`
			}
		]
	})
}

describe("stacked text committed from the editor", () => {
	it.each([1, 0.73, 1.234567])("shows on the slide in the columns it was typed in, group scale %d", async scale => {
		const h = await editHarness(deck(scale), { emit: emitPptx } as never, { text: presentationTextServices })
		const slide = await h.slide(0)
		const target = { slide: slide.ref, id: SHAPE }

		// Aptos and Tahoma are drawn by substitutes at another size.
		for (const typeface of ["Arial", "Aptos", "Tahoma"])
			for (const sz of [1000, 1200, 1400, 1800, 2400])
				for (const text of ["A b", "A b c", "Go to it", "日本", "日本語", "日本語日"]) {
					const typed = (value: string): TextBody => ({
						bodyPr: { ...shapeById(slide.shapes, SHAPE)?.text?.bodyPr },
						paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: value, rPr: { sz, latin: { typeface }, ea: { typeface } } }] }]
					})
					const xfrm = shapeById(slide.shapes, SHAPE)?.xfrm

					// A line high again, and empty.
					if (xfrm === undefined) throw new Error("no box")

					await h.command({ family: "text", kind: "setText", target, body: typed("") })
					await h.command({
						family: "shape",
						kind: "setXfrm",
						target,
						xfrm: { ...xfrm, cy: Math.round(((1.2 * sz) / 75 + 9.6) * 9525 * scale) }
					})

					const live = columnsOf((await layoutShapeText(h.session, target, typed(text), h.context.slicing)).page)

					expect((await h.command({ family: "text", kind: "setText", target, body: typed(text) })).ok).toBe(true)

					const layer = (await renderSlideFor(h.context, slide.ref)).layers.find(
						at => at.shape.id === SHAPE && at.text !== undefined
					)

					if (layer?.text === undefined) throw new Error("no text")

					expect([typeface, sz, columnsOf(layer.text)]).toEqual([typeface, sz, [text]])
					expect([typeface, sz, live]).toEqual([typeface, sz, [text]])
				}

		h.close()
	})
})
