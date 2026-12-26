import { describe, expect, it } from "vitest"
import { outlineOfSlides, textOfSlides } from "../dom/presentation/engine/find"
import { buildPptx } from "./pptxFixtures"
import { BROKEN_SLIDE, damagedDeck, editDeck, editHarness } from "./presentationEditFixtures"

// The "text" request a reader (the assistant) makes: slides' shape text and speaker notes, read as find reads them,
// cut at the characters asked for.

describe("the slides' text", () => {
	it("reads each slide's shapes a paragraph a line, with its notes, from and to deck indices", async () => {
		const h = await editHarness(editDeck())

		expect(await textOfSlides(h.context, 0, 2, 1000)).toEqual({
			slides: [
				{ index: 0, text: "Title\nB", notes: "Notes one" },
				{ index: 1, text: "Second\nText", notes: "" },
				{ index: 2, text: "Third", notes: "" }
			],
			truncated: false
		})
		expect(await textOfSlides(h.context, 3, 99, 1000)).toEqual({ slides: [{ index: 3, text: "Fourth", notes: "" }], truncated: false })
		h.close()
	})

	it("stops at the characters asked for, saying so", async () => {
		const h = await editHarness(editDeck())

		expect(await textOfSlides(h.context, 0, 3, 9)).toEqual({ slides: [{ index: 0, text: "Title\nB", notes: "No" }], truncated: true })
		expect(await textOfSlides(h.context, 0, 3, 3)).toEqual({ slides: [{ index: 0, text: "Tit", notes: "" }], truncated: true })
		h.close()
	})

	it("marks a slide that cannot be read, and refuses when nothing asked for can be", async () => {
		const h = await editHarness(damagedDeck())

		expect(await textOfSlides(h.context, 0, 3, 1000)).toEqual({
			slides: [
				{ index: 0, text: "Apple\nFirst", notes: "" },
				{ index: 1, text: "", notes: "", unreadable: true },
				{ index: 2, text: "Apple\nLast", notes: "apple notes" },
				{ index: 3, text: "", notes: "", unreadable: true }
			],
			truncated: false
		})
		await expect(textOfSlides(h.context, 1, 1, 1000)).rejects.toMatchObject({ reason: "malformed" })
		await expect(textOfSlides(h.context, 3, 3, 1000)).rejects.toMatchObject({ reason: "tooDeep" })
		h.close()
	})
})

describe("the slides' outline", () => {
	it("marks the slides that cannot be read and answers the others", async () => {
		const h = await editHarness(damagedDeck())
		const [first, second, third, fourth] = h.session.deck.slides
		const read = await outlineOfSlides(h.context)

		expect(read.map(slide => [slide.index, slide.ref, slide.unreadable, slide.title?.id, slide.body?.id])).toEqual([
			[0, first, undefined, 2, 3],
			[1, second, true, undefined, undefined],
			[2, third, undefined, 2, 3],
			[3, fourth, true, undefined, undefined]
		])

		const known = new Map(read.filter(slide => slide.unreadable !== true).map(slide => [slide.ref, slide.revision]))

		expect((await outlineOfSlides(h.context, known)).map(slide => [slide.index, slide.unchanged, slide.unreadable])).toEqual([
			[0, true, undefined],
			[1, undefined, true],
			[2, true, undefined],
			[3, undefined, true]
		])
		h.close()
	})

	it("refuses a deck with no slide it can read", async () => {
		const h = await editHarness(buildPptx({ slides: [BROKEN_SLIDE, BROKEN_SLIDE] }))

		await expect(outlineOfSlides(h.context)).rejects.toMatchObject({ reason: "malformed" })
		h.close()
	})
})
