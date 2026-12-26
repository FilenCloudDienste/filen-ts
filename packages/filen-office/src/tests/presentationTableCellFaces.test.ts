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

describe("table cells and what they inherit from", () => {
	const styles = (render: SlideRender): readonly { readonly family: string; readonly color: string }[] =>
		render.layers.flatMap(({ role, text }) =>
			role !== "table" || text === undefined
				? []
				: text.styles.map(({ font, color }) => ({ family: font.replace(/^\S+ \S+ /, ""), color }))
		)

	it("a cell is laid out in the fonts and colours of the master its slide moves to", async () => {
		const accent =
			'<a:p><a:r><a:rPr lang="en-GB"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:rPr><a:t>HEAD</a:t></a:r></a:p>'
		const h = await editHarness(
			buildPptx({
				slides: [
					{ shapes: tableFrame(3, [["HEAD", "B1"]]).replace(para("HEAD"), accent) },
					{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Other"))) }
				]
			}),
			undefined,
			{ text: presentationTextServices }
		)
		const [ref, other] = h.session.deck.slides

		if (ref === undefined || other === undefined) throw new Error("no slide")

		await h.slide(1)
		// The deck's second master, before the slide is drawn: another design bumps the deck's own revision.
		expect(
			await h.command({ family: "design", kind: "setTheme", theme: { kind: "gallery", id: "slate", variant: 0 }, slides: [other] })
		).toMatchObject({ ok: true })

		const before = styles(await renderSlideFor(h.context, ref))
		const layout = h.session.deck.nodes.get(other)?.parent

		if (layout === undefined) throw new Error("no layout")

		expect(await h.command({ family: "slide", kind: "setLayout", slide: ref, layout })).toMatchObject({ ok: true })

		const after = styles(await renderSlideFor(h.context, ref))

		h.session.deck.revision++

		const fresh = styles(await renderSlideFor(h.context, ref))

		expect(before.length).toBeGreaterThanOrEqual(2)
		expect(after).toEqual(fresh)
		expect(after[0]?.family).not.toBe(before[0]?.family)
		expect(after.map(({ color }) => color)).not.toEqual(before.map(({ color }) => color))
		h.close()
	})

	it("a cell turned from stacked East Asian text to rotated text is laid out again", async () => {
		const h = await editHarness(
			buildPptx({ slides: [{ shapes: tableFrame(3, [["\u6f22\u5b57ab", "B1"]]).replace("<a:tcPr", '<a:tcPr vert="eaVert"') }] }),
			undefined,
			{ text: presentationTextServices }
		)
		const ref = h.session.deck.slides[0]

		if (ref === undefined) throw new Error("no slide")

		const page = async (): Promise<string> =>
			JSON.stringify(
				(await renderSlideFor(h.context, ref)).layers.map(({ text }) => (text === undefined ? null : [...text.page.fragmentInts]))
			)
		const stacked = await page()

		expect(
			await h.command({
				family: "table",
				kind: "setCellProps",
				target: { slide: ref, id: 3 },
				range: { row: 0, col: 0, rows: 1, cols: 1 },
				props: { vert: "vert" }
			})
		).toMatchObject({ ok: true })

		const turned = await page()

		h.session.deck.revision++
		expect(turned).toBe(await page())
		expect(turned).not.toBe(stacked)
		h.close()
	})
})
