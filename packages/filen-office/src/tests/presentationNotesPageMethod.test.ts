import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PresentationError } from "../core/presentation/model"
import { defaultNotesSlideBox } from "../core/presentation/pages"
import { METHOD_HANDLERS, PRESENTATION_LANES, type EngineSession } from "../dom/presentation/engine"
import { installPresentationRealm } from "../dom/presentation/services"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { installTestRealm, openDeck } from "./presentationExportFixtures"

// The session's notesPage: a print reads a slide's notes page from the open session as the PDF job reads it over its
// port (the notes slide rendered at the deck's notes size, where the slide shows), answered in the background lane.

const EMU = 9525

function deck(): Uint8Array {
	return buildPptx({
		sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
		slides: [
			{
				shapes: sp(2, "Title 1", 'type="title"', xfrm(100 * EMU, 40 * EMU, 760 * EMU, 80 * EMU), body(para("Agenda"))),
				notes: para("Speak slowly")
			},
			{ shapes: sp(2, "Title 1", 'type="title"', xfrm(100 * EMU, 40 * EMU, 760 * EMU, 80 * EMU), body(para("Plain"))) }
		]
	})
}

beforeAll(() => {
	installTestRealm()
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("the session's notes pages", () => {
	it("answers a slide's notes page at the deck's notes size in the background lane", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())
		const slides = context.session.deck.slides
		const [first, second] = slides

		if (first === undefined || second === undefined) throw new Error("fixture deck")

		const width = context.session.deck.notesSize.cx / EMU
		const height = context.session.deck.notesSize.cy / EMU
		const notes = await METHOD_HANDLERS.notesPage(context, first)

		expect(PRESENTATION_LANES.notesPage).toBe("background")
		expect(notes.width).toBeCloseTo(width)
		expect(notes.height).toBeCloseTo(height)
		expect(notes.page.render.layers.length).toBeGreaterThan(0)
		expect(notes.slideBox).toBeDefined()
		expect(notes.slideAfter).toBeGreaterThanOrEqual(0)
		expect(notes.slideAfter).toBeLessThanOrEqual(notes.page.render.layers.length)

		// A slide without notes still gets its page: the slide in the default master's box when nothing else places it.
		const plain = await METHOD_HANDLERS.notesPage(context, second)

		expect(plain.width).toBeCloseTo(width)
		expect(plain.slideBox ?? defaultNotesSlideBox(plain)).toBeDefined()
	})

	it("refuses a slide the deck does not hold, and a session without a deck as notImplemented", { timeout: 60_000 }, async () => {
		const context = await openDeck(deck())
		const missing: unknown = await METHOD_HANDLERS.notesPage(context, 9999 as never).then(
			() => undefined,
			(error: unknown) => error
		)

		expect(missing).toBeInstanceOf(PresentationError)
		expect((missing as PresentationError).reason).toBe("notFound")

		const empty = { ...context, session: { s: 2 } as unknown as EngineSession }
		const refused: unknown = await METHOD_HANDLERS.notesPage(empty, 1 as never).then(
			() => undefined,
			(error: unknown) => error
		)

		expect(refused).toBeInstanceOf(PresentationError)
		expect((refused as PresentationError).reason).toBe("notImplemented")
	})
})
