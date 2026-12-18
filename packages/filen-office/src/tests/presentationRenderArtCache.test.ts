import { describe, expect, it, vi } from "vitest"
import { DEFAULT_PRESENTATION_BUDGETS } from "../core/presentation/budget"
import { PresentationError, type Deck, type SlideNode, type SlideRef } from "../core/presentation/model"
import { RenderReport } from "../core/presentation/render/effects"
import { renderSlide } from "../core/presentation/render/slide"
import type { RenderServices } from "../core/presentation/render/services"
import type { Slicing } from "../core/slicing"
import { openRenderDeck } from "./fixtures/presentation/renderDeck"
import { buildPptx, sp, xfrm } from "./pptxFixtures"

// The scratch documents parsed while recording that hold a marker colour.
const parsed = vi.hoisted(() => ({ recording: false, markups: [] as string[] }))

vi.mock("../core/xml/index", async importOriginal => {
	const original = await importOriginal<typeof import("../core/xml/index")>()

	return {
		...original,
		parseXml: (...args: Parameters<typeof original.parseXml>) => {
			if (parsed.recording && args[0] instanceof Uint8Array) parsed.markups.push(new TextDecoder().decode(args[0]))

			return original.parseXml(...args)
		}
	}
})

const SLICING: Slicing = { pause: () => Promise.resolve(), sliceMs: 1e9, now: () => 0 }
const LAYOUT_ART = "ABCDEF"
const SLIDE_ART = "123456"

function filled(id: number, name: string, color: string, extra = ""): string {
	return sp(
		id,
		name,
		undefined,
		`${xfrm(0, 0, 100, 100)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${extra}<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`
	)
}

function never(): never {
	throw new Error("missing")
}

async function open(slides: number, layoutShapes: string): Promise<{ deck: Deck; services: RenderServices; refs: SlideRef[] }> {
	const opened = await openRenderDeck(
		buildPptx({
			slides: Array.from({ length: slides }, () => ({ shapes: filled(9, "Own", SLIDE_ART) })),
			layouts: [{ name: "Art", type: "blank", shapes: layoutShapes }]
		})
	)

	if (opened === undefined) throw new Error("not opened")

	return { deck: opened.deck, services: opened.services, refs: [...opened.deck.slides] }
}

function node(deck: Deck, ref: SlideRef | undefined): SlideNode {
	return deck.nodes.get(ref ?? never()) ?? never()
}

function builtWith(color: string): number {
	return parsed.markups.filter(markup => markup.includes(color)).length
}

describe("layout and master art in the render scratch", () => {
	it("builds a layout's art once for every slide on it and keeps it across edits to those slides", async () => {
		const { deck, services, refs } = await open(3, filled(5, "Layout Art", LAYOUT_ART))

		parsed.markups = []
		parsed.recording = true

		try {
			const renders = []

			for (const ref of refs) renders.push(await renderSlide(deck, ref, services, SLICING, new RenderReport()))

			// An edit to a slide rebuilds that slide's own shapes only.
			node(deck, refs[0]).revision++
			renders.push(await renderSlide(deck, refs[0] ?? never(), services, SLICING, new RenderReport()))

			expect(builtWith(LAYOUT_ART)).toBe(1)
			expect(builtWith(SLIDE_ART)).toBe(4)

			for (const render of renders) {
				const art = render.layers.find(layer => layer.role === "layout" && layer.shape.id === 5)

				expect(art?.drawing.itemCount).toBeGreaterThan(0)
				expect(art?.box).toBeUndefined()
				// Back to front: the master's art, the layout's, then the slide's own shape.
				expect(render.layers.map(layer => layer.role)).toEqual(["master", "layout", "shape"])
				expect(render.layers.at(-1)?.box?.id).toBe(9)
			}

			// An edit to the layout rebuilds its art.
			const layout = node(deck, node(deck, refs[1]).parent)

			layout.revision++
			await renderSlide(deck, refs[1] ?? never(), services, SLICING, new RenderReport())

			expect(builtWith(LAYOUT_ART)).toBe(2)
		} finally {
			parsed.recording = false
		}
	})

	it("counts inherited art against the slide's shape and path-command budgets", async () => {
		const path = `<a:custGeom><a:pathLst><a:path w="10" h="10"><a:moveTo><a:pt x="0" y="0"/></a:moveTo>${'<a:lnTo><a:pt x="10" y="10"/></a:lnTo>'.repeat(29)}</a:path></a:pathLst></a:custGeom>`
		const { deck, services, refs } = await open(1, sp(5, "Layout Curve", undefined, `${xfrm(0, 0, 100, 100)}${path}`))
		const ref = refs[0] ?? never()
		const refusal = async (overrides: Partial<typeof DEFAULT_PRESENTATION_BUDGETS>): Promise<string> => {
			try {
				await renderSlide(deck, ref, { ...services, budgets: { ...DEFAULT_PRESENTATION_BUDGETS, ...overrides } }, SLICING)
			} catch (error) {
				if (error instanceof PresentationError) return `${error.reason}: ${error.message}`

				throw error
			}

			return "rendered"
		}

		// Master logo, layout curve and the slide's own shape.
		expect(await refusal({ shapesPerSlide: 3 })).toBe("rendered")
		expect(await refusal({ shapesPerSlide: 2 })).toBe("tooLarge: shapes per slide")
		expect(await refusal({ pathCommandsPerSlide: 100 })).toBe("rendered")
		expect(await refusal({ pathCommandsPerSlide: 20 })).toBe("tooLarge: path commands on a slide")
	})
})
