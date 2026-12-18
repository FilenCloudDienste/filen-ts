import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import type { SlideRef } from "../core/presentation/model"
import { renumberedSlides } from "../core/presentation/slideNumbers"
import { editHarness, type EditHarness } from "./presentationEditFixtures"
import { body, buildPptx, DEFAULT_LAYOUTS, para, sp, xfrm } from "./pptxFixtures"

// A slide-number field shows its slide's place in the deck: a move, add, duplicate or delete changes it on slides the
// op never touched. renumberedSlides names the slides whose render that leaves stale: moved in the list and painting
// a slide number (their own field, or one their layout's art paints), never every slide.

const EDIT = { emit: emitPptx } as never
const NUMBER = '<a:p><a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum"><a:rPr lang="en-GB"/><a:t>‹#›</a:t></a:fld></a:p>'
const NUMBERED = sp(9, "Slide Number", 'type="sldNum" sz="quarter" idx="12"', xfrm(2100, 3000, 900, 100), body(NUMBER))

function deck(): Uint8Array {
	return buildPptx({
		layouts: [
			...DEFAULT_LAYOUTS,
			// A layout whose own art (a text box, no placeholder) shows the number on every slide of it.
			{ name: "Numbered", type: "blank", shapes: sp(5, "Page", undefined, xfrm(0, 0, 500, 100), body(NUMBER)) }
		],
		slides: [
			{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("One"))) + NUMBERED },
			{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Two"))) },
			{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Three"))) + NUMBERED },
			{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Four"))), layout: 3 }
		]
	})
}

async function parsed(h: EditHarness): Promise<SlideRef[]> {
	const refs: SlideRef[] = []

	for (let index = 0; index < h.session.deck.slides.length; index++) refs.push((await h.slide(index)).ref)

	return refs
}

describe("slides renumbered by a list change", () => {
	it("a move names the moved slides that paint a number, through their layout's art too", async () => {
		const h = await editHarness(deck(), EDIT)
		const [one, two, three, four] = (await parsed(h)) as [SlideRef, SlideRef, SlideRef, SlideRef]
		const before = [...h.session.deck.slides]

		// One to the end: two, three, four move up one; one moves down three.
		expect(await h.command({ family: "slide", kind: "move", slides: [one], to: 3 })).toMatchObject({ ok: true })
		expect(h.session.deck.slides).toEqual([two, three, four, one])
		expect(renumberedSlides(h.session.deck, before)).toEqual([three, four, one])

		// Undone: the same slides change back.
		const moved = [...h.session.deck.slides]

		expect(await h.undo()).toMatchObject({ ok: true })
		expect(renumberedSlides(h.session.deck, moved)).toEqual([one, three, four])
		h.close()
	})

	it("the changed event names the renumbered slides, on the step and on its undo and redo", async () => {
		const h = await editHarness(deck(), EDIT)
		const [one, , three, four] = (await parsed(h)) as [SlideRef, SlideRef, SlideRef, SlideRef]
		const lastChanged = (): readonly SlideRef[] => {
			const event = h.events.findLast(each => each.type === "changed")

			if (event?.type !== "changed") throw new Error("no changed event")

			return event.slides
		}

		expect(await h.command({ family: "slide", kind: "move", slides: [one], to: 3 })).toMatchObject({ ok: true })
		expect(new Set(lastChanged())).toEqual(new Set([three, four, one]))
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(new Set(lastChanged())).toEqual(new Set([one, three, four]))
		expect(await h.redo()).toMatchObject({ ok: true })
		expect(new Set(lastChanged())).toEqual(new Set([three, four, one]))

		// A step that leaves the list alone names only what it touched.
		expect(await h.command({ family: "slide", kind: "hide", slides: [three], hidden: true })).toMatchObject({ ok: true })
		expect(lastChanged()).toEqual([three])
		h.close()
	})

	it("a delete names the slides after it; slides that keep their place or show no number are left alone", async () => {
		const h = await editHarness(deck(), EDIT)
		const [, two, three, four] = (await parsed(h)) as [SlideRef, SlideRef, SlideRef, SlideRef]
		const before = [...h.session.deck.slides]

		expect(await h.command({ family: "slide", kind: "delete", slides: [two] })).toMatchObject({ ok: true })
		expect(renumberedSlides(h.session.deck, before)).toEqual([three, four])

		const after = [...h.session.deck.slides]

		// The same list: nothing renumbered.
		expect(renumberedSlides(h.session.deck, after)).toEqual([])
		h.close()
	})

	it("a slide that hides its layout's art shows none of its number", async () => {
		const h = await editHarness(deck(), EDIT)
		const [one, , three, four] = (await parsed(h)) as [SlideRef, SlideRef, SlideRef, SlideRef]
		const node = h.session.deck.nodes.get(four)

		if (node === undefined) throw new Error("slide four is not parsed")

		node.showMasterShapes = false

		const before = [...h.session.deck.slides]

		// Four to the front: one, two and three move down one; four paints nothing.
		expect(await h.command({ family: "slide", kind: "move", slides: [four], to: 0 })).toMatchObject({ ok: true })
		expect(renumberedSlides(h.session.deck, before)).toEqual([one, three])
		h.close()
	})

	it("a number inside a hidden group paints nothing", async () => {
		const h = await editHarness(deck(), EDIT)
		const [one, , three, four] = (await parsed(h)) as [SlideRef, SlideRef, SlideRef, SlideRef]
		const node = h.session.deck.nodes.get(three)
		const numbered = node?.shapes.find(shape => shape.id === 9)

		if (node === undefined || numbered === undefined) throw new Error("slide three's number is not parsed")

		// Its number box moved into a hidden group: the group hides it with it.
		node.shapes = [
			...node.shapes.filter(shape => shape !== numbered),
			{ id: 20, name: "Group", hidden: true, kind: "grpSp", children: [{ ...numbered, hidden: false }] }
		]

		const before = [...h.session.deck.slides]

		expect(await h.command({ family: "slide", kind: "move", slides: [one], to: 3 })).toMatchObject({ ok: true })
		// Two, three and four move up one: three paints no number now, four does through its layout's art.
		expect(renumberedSlides(h.session.deck, before)).toEqual([four, one])
		h.close()
	})

	it("a moved slide not parsed (let go of after render) is named: its cached thumbnail may show the old number", async () => {
		const h = await editHarness(deck(), EDIT)
		const [one, two, three, four] = (await parsed(h)) as [SlideRef, SlideRef, SlideRef, SlideRef]

		// Two let go of, as residency does past its budget: nothing tells whether it paints a number.
		h.session.deck.nodes.delete(two)

		const before = [...h.session.deck.slides]

		expect(await h.command({ family: "slide", kind: "move", slides: [one], to: 3 })).toMatchObject({ ok: true })
		expect(h.session.deck.slides).toEqual([two, three, four, one])
		expect(renumberedSlides(h.session.deck, before)).toEqual([two, three, four, one])
		h.close()
	})
})
