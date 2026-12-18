import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { SlideRender } from "../core/presentation/output"
import { presentationTextServices, renderSlideFor } from "../dom/presentation/engine/view"
import { installPresentationRealm } from "../dom/presentation/services"
import { HmtxMeasurer, nodeFontAssets } from "./layoutFixtures"
import { editHarness } from "./presentationEditFixtures"
import { tableDeck, tableFrame } from "./presentationObjectsFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"

// A table's cells laid out while their faces were still loading are never kept for the next render: once the faces
// are loaded every cell draws in them, the first cell to ask for a face as much as the ones after it. A cell's
// slide-number field shows its slide's place after a move, which leaves the cell's body and every revision as they were.

let loads = 0

// The face family each text style of a layer's text is drawn in (the font shorthand less its weight and size).
function families(render: SlideRender, role: string): string[] {
	return render.layers
		.filter(layer => layer.role === role && layer.text !== undefined)
		.flatMap(layer => (layer.text?.styles ?? []).map(style => style.font.replace(/^\S+ \S+ /, "")))
}

beforeAll(() => {
	installPresentationRealm({
		text: {
			fontHost: {
				addBytes: async () => {
					loads++
					await new Promise(resolve => setTimeout(resolve, 10))

					return true
				},
				addLocal: () => Promise.resolve(false),
				remove: () => undefined
			},
			replayFonts: true,
			fontAssets: nodeFontAssets,
			measurer: new HmtxMeasurer(),
			yield: () => Promise.resolve()
		},
		canvas: {
			canvas: () => undefined,
			decode: () => Promise.resolve(undefined),
			copy: () => Promise.resolve(undefined),
			fontsReady: () => Promise.resolve()
		}
	})
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("table cells and faces", () => {
	it("draws every cell in the loaded face, none in a layout made before the face loaded", async () => {
		const h = await editHarness(tableDeck(), undefined, { text: presentationTextServices })
		const ref = h.session.deck.slides[0]

		if (ref === undefined) throw new Error("no slide")

		const first = await renderSlideFor(h.context, ref)
		const second = await renderSlideFor(h.context, ref)
		// The title is laid out on every render: the face the deck's text resolves to once loaded.
		const [face] = families(first, "placeholder")

		expect(loads).toBeGreaterThan(0)
		expect(face).toMatch(/^"/)
		expect(families(first, "table")).toHaveLength(12)
		expect(new Set(families(first, "table"))).toEqual(new Set([face]))
		expect(families(second, "table")).toEqual(families(first, "table"))
		h.close()
	})
})

describe("table cells and slide numbers", () => {
	it("a cell's slide-number field shows the slide's new place after a move", async () => {
		const field =
			'<a:p><a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum"><a:rPr lang="en-GB"/><a:t>‹#›</a:t></a:fld></a:p>'
		const bytes = buildPptx({
			slides: [
				{
					shapes:
						sp(2, "Title 1", 'type="title"', "", body(para("Numbered"))) +
						tableFrame(3, [["NUMBER", "B1"]]).replace(para("NUMBER"), field)
				},
				{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Other"))) }
			]
		})
		const h = await editHarness(bytes, undefined, { text: presentationTextServices })
		const ref = h.session.deck.slides[0]

		if (ref === undefined) throw new Error("no slide")

		const texts = (render: SlideRender): string[] =>
			render.layers.filter(layer => layer.role === "table").flatMap(layer => layer.text?.page.sourceTexts ?? [])

		// Twice: the second render is served from the held cell layouts.
		await renderSlideFor(h.context, ref)
		expect(texts(await renderSlideFor(h.context, ref))).toContain("1")
		expect(await h.command({ family: "slide", kind: "move", slides: [ref], to: 1 })).toMatchObject({ ok: true })
		expect(texts(await renderSlideFor(h.context, ref))).toContain("2")
		h.close()
	})
})
