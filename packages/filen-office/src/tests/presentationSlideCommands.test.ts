import { describe, expect, it } from "vitest"
import {
	addSectionOp,
	addSlideOp,
	deleteSlidesOp,
	duplicateSlideOps,
	moveSlidesOp,
	newSlideLayout,
	nudgeSlidesOp,
	removeSectionOp,
	renameSectionOp,
	resetSlideOps,
	setLayoutOps,
	slideListRows,
	toggleHiddenOp,
	type SlideLayoutChoice
} from "../core/presentation/edit/commands/slide"
import { digestOf } from "../core/presentation/edit/changes"
import { resolveShape } from "../core/presentation/inherit"
import { slideRef, type Section, type ShapeNode, type SlideNode, type SlideRef } from "../core/presentation/model"
import { blankPptx } from "../core/templates/pptx"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { emitPptx } from "../core/pptx/write/emit"
import { driveSession } from "./odpWriteDrive"
import { editDeck, editHarness, shapeById, type EditHarness } from "./presentationEditFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { partsOf, saveEdits } from "./pptxWriteFixtures"
import { budget, cpuMs } from "./timing"

const refs = (...values: number[]): SlideRef[] => values.map(value => slideRef(value))
const order = refs(1, 2, 3, 4, 5)

describe("slide commands", () => {
	it("a new slide follows the current slide's layout, and after a title slide takes its master's Title and Content", () => {
		const layouts: SlideLayoutChoice[] = [
			{ ref: slideRef(10), master: slideRef(9), type: "title", name: "Title Slide" },
			{ ref: slideRef(11), master: slideRef(9), type: "obj", name: "Title and Content" },
			{ ref: slideRef(12), master: slideRef(9), type: "twoObj" },
			{ ref: slideRef(21), master: slideRef(20), type: "title" },
			{ ref: slideRef(22), master: slideRef(20), type: "blank" }
		]

		expect(newSlideLayout(layouts, slideRef(12))).toBe(slideRef(12))
		expect(newSlideLayout(layouts, slideRef(10))).toBe(slideRef(11))
		// A master without Title and Content: its first layout that is not a title slide.
		expect(newSlideLayout(layouts, slideRef(21))).toBe(slideRef(22))
		// No slide to follow: the first master's.
		expect(newSlideLayout(layouts, undefined)).toBe(slideRef(11))
		expect(newSlideLayout([], undefined)).toBeUndefined()
	})

	it("duplicates the selection in deck order right after its last slide, as one step", () => {
		expect(duplicateSlideOps(order, refs(4, 2))).toEqual([
			{
				family: "batch",
				kind: "batch",
				ops: [
					{ family: "slide", kind: "duplicate", slide: slideRef(2), at: 4 },
					{ family: "slide", kind: "duplicate", slide: slideRef(4), at: 5 }
				]
			}
		])
		expect(duplicateSlideOps(order, refs(3))).toEqual([{ family: "slide", kind: "duplicate", slide: slideRef(3), at: 3 }])
		expect(duplicateSlideOps(order, [])).toEqual([])
	})

	it("moves a selection to stand before a drop index counted in the current list", () => {
		// Drop 2 and 3 before slide 5 (index 4).
		expect(moveSlidesOp(order, refs(2, 3), 4)).toEqual({ family: "slide", kind: "move", slides: refs(2, 3), to: 2 })
		// Dropped where they already are: nothing to do.
		expect(moveSlidesOp(order, refs(2, 3), 1)).toBeUndefined()
		expect(moveSlidesOp(order, refs(2, 3), 3)).toBeUndefined()
		expect(moveSlidesOp(order, refs(1), 5)).toEqual({ family: "slide", kind: "move", slides: refs(1), to: 4 })
	})

	it("nudges a block one place past its neighbour, or to either end", () => {
		expect(nudgeSlidesOp(order, refs(3, 4), -1)).toEqual({ family: "slide", kind: "move", slides: refs(3, 4), to: 1 })
		expect(nudgeSlidesOp(order, refs(3, 4), 1)).toEqual({ family: "slide", kind: "move", slides: refs(3, 4), to: 3 })
		expect(nudgeSlidesOp(order, refs(1), -1)).toBeUndefined()
		expect(nudgeSlidesOp(order, refs(5), 1)).toBeUndefined()
		expect(nudgeSlidesOp(order, refs(4), "first")).toEqual({ family: "slide", kind: "move", slides: refs(4), to: 0 })
		expect(nudgeSlidesOp(order, refs(2), "last")).toEqual({ family: "slide", kind: "move", slides: refs(2), to: 4 })
	})

	it("hides a selection while any of it is shown, and shows it when all is hidden", () => {
		const slides = [
			{ ref: slideRef(1), hidden: true },
			{ ref: slideRef(2), hidden: false },
			{ ref: slideRef(3), hidden: true }
		]

		expect(toggleHiddenOp(slides, refs(1, 2))).toEqual({ family: "slide", kind: "hide", slides: refs(1, 2), hidden: true })
		expect(toggleHiddenOp(slides, refs(1, 3))).toEqual({ family: "slide", kind: "hide", slides: refs(1, 3), hidden: false })
		expect(toggleHiddenOp(slides, [])).toBeUndefined()
	})

	it("adds a section at a slide, splitting the section it was in, and names a first section when there was none", () => {
		const id = { id: "{N}", name: "New" }

		expect(addSectionOp(order, [], 2, id, "Default Section", "{D}")).toEqual({
			family: "slide",
			kind: "setSections",
			sections: [
				{ id: "{D}", name: "Default Section", slides: refs(1, 2) },
				{ id: "{N}", name: "New", slides: refs(3, 4, 5) }
			]
		})

		const sections: Section[] = [
			{ id: "a", name: "A", slides: refs(1, 2, 3) },
			{ id: "b", name: "B", slides: refs(4, 5) }
		]

		expect(addSectionOp(order, sections, 1, id, "", "")).toMatchObject({
			sections: [
				{ id: "a", slides: refs(1) },
				{ id: "{N}", slides: refs(2, 3) },
				{ id: "b", slides: refs(4, 5) }
			]
		})
		// At a section's first slide: the new section takes its whole run, and the old one stays, empty.
		expect(addSectionOp(order, sections, 3, id, "", "")).toMatchObject({
			sections: [
				{ id: "a", slides: refs(1, 2, 3) },
				{ id: "b", name: "B", slides: [] },
				{ id: "{N}", slides: refs(4, 5) }
			]
		})
		// At the first slide of a deck without sections: no empty default section before it.
		expect(addSectionOp(order, [], 0, id, "Default Section", "{D}")).toEqual({
			family: "slide",
			kind: "setSections",
			sections: [{ id: "{N}", name: "New", slides: refs(1, 2, 3, 4, 5) }]
		})
	})

	it("renames and removes sections, the removed one's slides joining the section before it", () => {
		const sections: Section[] = [
			{ id: "a", name: "A", slides: refs(1, 2) },
			{ id: "b", name: "B", slides: refs(3) },
			{ id: "c", name: "C", slides: refs(4, 5) }
		]

		expect(renameSectionOp(sections, "b", "  Middle ")).toMatchObject({ sections: [{ name: "A" }, { name: "Middle" }, { name: "C" }] })
		expect(renameSectionOp(sections, "b", "B")).toBeUndefined()
		expect(renameSectionOp(sections, "b", " ")).toBeUndefined()
		expect(removeSectionOp(order, sections, "b")).toMatchObject({
			sections: [
				{ id: "a", slides: refs(1, 2, 3) },
				{ id: "c", slides: refs(4, 5) }
			]
		})
		expect(removeSectionOp(order, sections, "a")).toMatchObject({
			sections: [
				{ id: "b", slides: refs(1, 2, 3) },
				{ id: "c", slides: refs(4, 5) }
			]
		})
		expect(removeSectionOp(refs(1), [{ id: "a", name: "A", slides: refs(1) }], "a")).toEqual({
			family: "slide",
			kind: "setSections",
			sections: []
		})
	})

	it("lists a section header before each section's slides, slides before the first section joining it", () => {
		expect(slideListRows(refs(1, 2), [])).toEqual([
			{ kind: "slide", index: 0 },
			{ kind: "slide", index: 1 }
		])
		expect(
			slideListRows(order, [
				{ id: "a", name: "A", slides: refs(2) },
				{ id: "e", name: "Empty", slides: [] },
				{ id: "b", name: "B", slides: refs(3, 4, 5) }
			])
		).toEqual([
			{ kind: "section", section: 0, first: 0, count: 2 },
			{ kind: "slide", index: 0 },
			{ kind: "slide", index: 1 },
			{ kind: "section", section: 1, first: 2, count: 0 },
			{ kind: "section", section: 2, first: 2, count: 3 },
			{ kind: "slide", index: 2 },
			{ kind: "slide", index: 3 },
			{ kind: "slide", index: 4 }
		])
	})

	it("lists 10,000 slides in 100 sections in linear time", () => {
		const many = Array.from({ length: 10_000 }, (_, index) => slideRef(index + 1))
		const sections = Array.from({ length: 100 }, (_, index) => ({
			id: String(index),
			name: String(index),
			slides: many.slice(index * 100, index * 100 + 100)
		}))
		let least = Number.POSITIVE_INFINITY

		for (let run = 0; run < 3; run++) {
			const started = cpuMs()

			expect(slideListRows(many, sections)).toHaveLength(10_100)
			least = Math.min(least, cpuMs() - started)
		}

		// A quadratic walk takes seconds here.
		expect(least).toBeLessThan(budget(30))
	})
})

// Each command applied to a real deck through the edit capability, then undone.
describe("slide commands on a deck", () => {
	it("adds a slide after the current one on the layout it follows, and undo removes it", async () => {
		const harness = await editHarness(editDeck())
		const deck = harness.session.deck
		const before = [...deck.slides]
		const first = await harness.slide(0)
		const layouts = deck.layouts.map(ref => {
			const node = deck.nodes.get(ref)

			return { ref, master: node?.parent ?? ref, ...(node?.layoutType === undefined ? {} : { type: node.layoutType }) }
		})
		const layout = newSlideLayout(layouts, first.parent)

		expect(layout).toBe(first.parent)
		expect(await harness.command(addSlideOp(1, layout ?? first.ref))).toMatchObject({ ok: true, dirty: true })
		expect(deck.slides).toHaveLength(5)
		expect(deck.slides.slice(0, 1).concat(deck.slides.slice(2))).toEqual(before)

		const added = await harness.slide(1)

		expect(added.parent).toBe(first.parent)
		// Its placeholders are the layout's, empty.
		expect(added.shapes.map(shape => shape.ph?.type)).toEqual(["title", "obj"])
		// It joins the section of the slide before it.
		expect(deck.sections[0]?.slides).toEqual([before[0], added.ref, before[1]])
		expect(await harness.undo()).toMatchObject({ ok: true, dirty: false })
		expect(deck.slides).toEqual(before)
		harness.close()
	})

	it("duplicates two slides after the last of them, and one undo takes both back", async () => {
		const harness = await editHarness(editDeck())
		const deck = harness.session.deck
		const before = [...deck.slides]

		for (const op of duplicateSlideOps(
			deck.slides,
			[before[2], before[0]].filter(ref => ref !== undefined)
		)) {
			expect(await harness.command(op)).toMatchObject({ ok: true })
		}

		expect(deck.slides.slice(0, 3)).toEqual(before.slice(0, 3))
		expect(deck.slides.slice(5)).toEqual(before.slice(3))

		const copyOfFirst = await harness.slide(3)

		expect(shapeById(copyOfFirst.shapes, 2)?.text?.paragraphs[0]?.runs[0]).toMatchObject({ text: "Title" })
		await harness.undo()
		expect(deck.slides).toEqual(before)
		expect(await harness.redo()).toMatchObject({ ok: true })
		expect(deck.slides).toHaveLength(before.length + 2)
		await harness.undo()
		expect(deck.slides).toEqual(before)
		expect(sessionEdits(harness.session).history.dirty).toBe(false)
		harness.close()
	})

	it("deletes a selection, moves and hides slides, and undo restores each", async () => {
		const harness = await editHarness(editDeck())
		const deck = harness.session.deck
		const before = [...deck.slides]
		const [a, b, c, d] = before

		if (a === undefined || b === undefined || c === undefined || d === undefined) throw new Error("four slides")

		expect(await harness.command(deleteSlidesOp(deck.slides, [c, b]) ?? fail())).toMatchObject({ ok: true })
		expect(deck.slides).toEqual([a, d])
		await harness.undo()
		expect(deck.slides).toEqual(before)

		expect(await harness.command(moveSlidesOp(deck.slides, [a], 3) ?? fail())).toMatchObject({ ok: true })
		expect(deck.slides).toEqual([b, c, a, d])
		expect(await harness.command(nudgeSlidesOp(deck.slides, [a], "last") ?? fail())).toMatchObject({ ok: true })
		expect(deck.slides).toEqual([b, c, d, a])
		await harness.undo()
		await harness.undo()
		expect(deck.slides).toEqual(before)

		await harness.slide(1)
		expect(await harness.command(toggleHiddenOp([{ ref: b, hidden: false }], [b]) ?? fail())).toMatchObject({ ok: true })
		expect((await harness.slide(1)).hidden).toBe(true)
		await harness.undo()
		expect((await harness.slide(1)).hidden).toBe(false)
		harness.close()
	})

	it("changes a slide's layout and resets it, undo restoring both", async () => {
		const harness = await editHarness(editDeck())
		const deck = harness.session.deck
		const slide = await harness.slide(1)
		const original = slide.parent
		const other = deck.layouts.find(ref => ref !== original)

		if (other === undefined || original === undefined) throw new Error("two layouts")

		for (const op of setLayoutOps(deck.slides, [slide.ref], other)) expect(await harness.command(op)).toMatchObject({ ok: true })
		expect(deck.nodes.get(slide.ref)?.parent).toBe(other)

		for (const op of resetSlideOps(deck.slides, [slide.ref])) expect(await harness.command(op)).toMatchObject({ ok: true })
		await harness.undo()
		await harness.undo()
		expect(deck.nodes.get(slide.ref)?.parent).toBe(original)
		expect(sessionEdits(harness.session).history.dirty).toBe(false)
		harness.close()
	})

	it("puts back a placeholder the undo's layout renumbers to idx 0 that the change itself left alone", async () => {
		const harness = await editHarness(
			buildPptx({
				layouts: [
					{ name: "Body at 0", type: "obj", shapes: sp(2, "Body", 'type="body"') },
					{ name: "Body at 12", type: "obj", shapes: sp(2, "Body", 'type="body" idx="12"') }
				],
				slides: [{ shapes: sp(2, "Body 1", 'type="body" idx="12"', "", body(para("Text"))) }, { shapes: "", layout: 2 }]
			})
		)
		const deck = harness.session.deck
		const slide = await harness.slide(0)
		const original = slide.parent
		const other = deck.layouts.find(ref => ref !== original)

		if (other === undefined || original === undefined) throw new Error("two layouts")

		for (const op of setLayoutOps(deck.slides, [slide.ref], other)) expect(await harness.command(op)).toMatchObject({ ok: true })
		expect(deck.nodes.get(slide.ref)?.shapes[0]?.ph?.idx).toBe(12)
		expect(await harness.undo()).toMatchObject({ ok: true })
		expect(deck.nodes.get(slide.ref)?.parent).toBe(original)
		expect(deck.nodes.get(slide.ref)?.shapes[0]?.ph).toMatchObject({ type: "body", idx: 12 })
		expect(sessionEdits(harness.session).history.dirty).toBe(false)
		harness.close()
	})

	const LAYOUTS = [
		{ name: "Two", type: "twoObj", shapes: columns(1, 2) },
		{ name: "One", type: "obj", shapes: sp(2, "Content", 'idx="1"', xfrm(100, 200, 4000, 900)) },
		{ name: "Own columns", type: "cust", shapes: columns(13, 14) },
		{ name: "Title only", type: "titleOnly", shapes: sp(2, "Title", 'type="title"', xfrm(100, 10, 4000, 100)) }
	]

	function columns(left: number, right: number): string {
		return (
			sp(2, "Left", `sz="half" idx="${String(left)}"`, xfrm(100, 200, 1900, 900)) +
			sp(3, "Right", `sz="half" idx="${String(right)}"`, xfrm(2000, 200, 1900, 900))
		)
	}

	// A slide of `shapes` on the first layout; `to` puts it on another.
	async function columnDeck(shapes: string): Promise<{
		readonly harness: EditHarness
		readonly slide: SlideNode
		to(layout: number): Promise<void>
		places(): string[]
	}> {
		const harness = await editHarness(buildPptx({ layouts: LAYOUTS, slides: [{ shapes }] }), { emit: emitPptx } as never)
		const deck = harness.session.deck
		const slide = await harness.slide(0)

		return {
			harness,
			slide,
			to: async layout => {
				for (const op of setLayoutOps(deck.slides, [slide.ref], deck.layouts[layout] ?? fail()))
					expect(await harness.command(op)).toMatchObject({ ok: true })
			},
			places: () => (deck.nodes.get(slide.ref) ?? fail()).shapes.map(shape => placeOf(harness, slide.ref, shape.id))
		}
	}

	function placeOf(harness: EditHarness, slide: SlideRef, id: number): string {
		const shape = shapeById(harness.session.deck.nodes.get(slide)?.shapes ?? [], id) ?? fail()
		const box = resolveShape(harness.session.deck, slide, shape).xfrm

		return `${String(shape.ph?.idx)}@${String(box?.x)}+${String(box?.cx)}`
	}

	const TWO = sp(2, "Left", 'idx="1"', "", body(para("L"))) + sp(3, "Right", 'idx="2"', "", body(para("R")))

	it("keeps the placeholder a layout has no room for in its place and index, and a layout with room takes it back", async () => {
		const { harness, slide, to, places } = await columnDeck(TWO)
		const before = digestOf(harness.session.deck.nodes.get(slide.ref)?.shapes)

		await to(1)
		expect(places()).toEqual(["1@100+4000", "2@2000+1900"])

		const between = digestOf(harness.session.deck.nodes.get(slide.ref)?.shapes)

		await to(0)
		expect(places()).toEqual(["1@100+1900", "2@2000+1900"])
		expect(await harness.undo()).toMatchObject({ ok: true })
		expect(digestOf(harness.session.deck.nodes.get(slide.ref)?.shapes)).toBe(between)
		expect(await harness.undo()).toMatchObject({ ok: true })
		expect(digestOf(harness.session.deck.nodes.get(slide.ref)?.shapes)).toBe(before)
		expect(await harness.redo()).toMatchObject({ ok: true })
		expect(digestOf(harness.session.deck.nodes.get(slide.ref)?.shapes)).toBe(between)
		harness.close()
	})

	it("gives each placeholder one of its own on a layout with other indices, also after a save", async () => {
		const { harness, slide, to, places } = await columnDeck(TWO)
		const before = digestOf(harness.session.deck.nodes.get(slide.ref)?.shapes)

		await to(2)
		expect(places()).toEqual(["13@100+1900", "14@2000+1900"])

		const xml = new TextDecoder().decode((await partsOf(await saveEdits(harness, 1))).get("ppt/slides/slide1.xml"))

		expect([...xml.matchAll(/<p:ph [^>]*idx="(\d+)"/gu)].map(match => match[1])).toEqual(["13", "14"])
		expect(await harness.undo()).toMatchObject({ ok: true })
		expect(digestOf(harness.session.deck.nodes.get(slide.ref)?.shapes)).toBe(before)
		harness.close()
	})

	it("writes the place of a placeholder left without one, and an undo after the save takes it out again", async () => {
		const h = await driveSession(buildPptx({ layouts: LAYOUTS, slides: [{ shapes: TWO }] }), "pptx")
		const deck = h.session.deck
		const ref = deck.slides[0] ?? fail()

		await pptxParts(deck)?.slide(ref)

		const before = digestOf(deck.nodes.get(ref)?.shapes)

		for (const op of setLayoutOps(deck.slides, [ref], deck.layouts[1] ?? fail())) await h.command(op)

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")
		expect(new TextDecoder().decode((await partsOf(saved.bytes ?? fail())).get("ppt/slides/slide1.xml"))).toMatch(
			/idx="2"(?:(?!<\/p:sp>).)*<a:off x="2000" y="200"\/>/su
		)
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(digestOf(deck.nodes.get(ref)?.shapes)).toBe(before)
		expect((await h.save()).result.kind).toBe("written")
	})

	it("separates placeholders a file gives one index on the next layout with room", async () => {
		const { harness, to, places } = await columnDeck(
			sp(2, "Left", 'idx="1"', "", body(para("L"))) + sp(3, "Right", 'idx="1"', "", body(para("R")))
		)

		await to(2)
		expect(places()).toEqual(["13@100+1900", "14@2000+1900"])
		await to(0)
		expect(places()).toEqual(["1@100+1900", "2@2000+1900"])
		harness.close()
	})

	it("moves one placeholder to the master's box and leaves the other where it was on a layout without either", async () => {
		const { harness, slide, to, places } = await columnDeck(TWO)

		await to(3)

		const [left, right] = places()

		expect(right).toBe("2@2000+1900")
		expect(left?.startsWith("1@")).toBe(true)
		expect(left).not.toBe("1@100+1900")

		// Reset does not lay it on the other one either.
		for (const op of resetSlideOps(harness.session.deck.slides, [slide.ref])) await harness.command(op)

		expect(places()).toEqual([left, right])
		await harness.undo()
		harness.close()
	})

	function pageNumber(idx: number, x?: number): string {
		return sp(4, "Number", `type="sldNum" sz="quarter" idx="${String(idx)}"`, x === undefined ? "" : xfrm(x, 950, 200, 50))
	}

	it("gives a placeholder one of its class on a layout where another class has its index", async () => {
		const picture = sp(2, "Picture", 'type="pic" idx="12"', xfrm(700, 200, 4000, 900))
		const harness = await editHarness(
			buildPptx({
				layouts: [
					{
						name: "Own",
						type: "obj",
						shapes: sp(2, "Body", 'type="body" idx="2"', xfrm(100, 200, 4000, 900)) + pageNumber(12, 300)
					},
					{
						name: "Date at 2",
						type: "cust",
						shapes:
							sp(2, "Date", 'type="dt" sz="half" idx="2"', xfrm(10, 950, 200, 50)) +
							sp(3, "Body", 'type="body" idx="1"', xfrm(500, 200, 4000, 900))
					},
					{ name: "Picture at 12", type: "cust", shapes: picture + pageNumber(4, 900) },
					{ name: "Picture only", type: "cust", shapes: picture }
				],
				slides: [{ shapes: sp(2, "Body", 'type="body" idx="2"', "", body(para("Text"))) + pageNumber(12) }]
			}),
			{ emit: emitPptx } as never
		)
		const deck = harness.session.deck
		const slide = await harness.slide(0)
		const shapes = (): ShapeNode[] => deck.nodes.get(slide.ref)?.shapes ?? fail()
		const places = (): string[] => shapes().map(shape => placeOf(harness, slide.ref, shape.id))
		const before = digestOf(shapes())
		const to = async (layout: number): Promise<void> => {
			for (const op of setLayoutOps(deck.slides, [slide.ref], deck.layouts[layout] ?? fail()))
				expect(await harness.command(op)).toMatchObject({ ok: true })
		}
		const back = async (): Promise<void> => {
			expect(await harness.undo()).toMatchObject({ ok: true })
			expect(digestOf(shapes())).toBe(before)
		}

		await to(1)
		expect(places()[0]).toBe("1@500+4000")
		await back()

		await to(2)
		expect(places()).toEqual(["12@700+4000", "4@900+200"])
		await back()

		// None of its class there: an index of its own, not the picture's.
		await to(3)
		expect(places()[0]).toBe("12@700+4000")
		expect(places()[1]).toMatch(/^13@(?!700\+)/u)

		const xml = new TextDecoder().decode((await partsOf(await saveEdits(harness, 1))).get("ppt/slides/slide1.xml"))

		expect([...xml.matchAll(/<p:ph [^>]*idx="(\d+)"/gu)].map(match => match[1])).toEqual(["12", "13"])
		await back()
		harness.close()
	})

	// The kind and own xfrm of what each placeholder of a slide on the first of `layouts` shows, put on the second.
	async function relaid(layouts: readonly string[], shapes: string): Promise<{ places: string[]; own: boolean[]; saved: string[] }> {
		const harness = await editHarness(
			buildPptx({
				layouts: layouts.map((each, k) => ({ name: `Layout ${String(k)}`, type: "cust", shapes: each })),
				slides: [{ shapes }]
			}),
			{ emit: emitPptx } as never
		)
		const deck = harness.session.deck
		const slide = await harness.slide(0)
		const placed = (): ShapeNode[] => deck.nodes.get(slide.ref)?.shapes ?? fail()
		const before = digestOf(placed())

		for (const op of setLayoutOps(deck.slides, [slide.ref], deck.layouts[1] ?? fail()))
			expect(await harness.command(op)).toMatchObject({ ok: true })

		const places = placed().map(shape => placeOf(harness, slide.ref, shape.id))
		const own = placed().map(shape => shape.xfrm !== undefined)
		const xml = new TextDecoder().decode((await partsOf(await saveEdits(harness, 1))).get("ppt/slides/slide1.xml"))

		expect(await harness.undo()).toMatchObject({ ok: true })
		expect(digestOf(placed())).toBe(before)
		harness.close()

		return { places, own, saved: [...xml.matchAll(/<p:ph\b[^>]*>/gu)].map(match => match[0]) }
	}

	const TITLE = sp(2, "Title", 'type="title"', xfrm(100, 10, 4000, 100))
	const SLIDE_TITLE = sp(2, "Title", 'type="title"', "", body(para("T")))

	it("gives text the text placeholder of a layout, not the picture one before it", async () => {
		const picture = sp(3, "Picture", 'type="pic" idx="1"', xfrm(500, 200, 1900, 900))

		for (const [own, text] of [
			['idx="13"', 'type="body" sz="half" idx="2"'],
			['type="body" idx="13"', 'sz="half" idx="2"'],
			['type="subTitle" idx="13"', 'type="body" idx="2"']
		] as const) {
			const { places } = await relaid(
				[TITLE + sp(3, "Content", own, xfrm(100, 200, 4000, 900)), TITLE + picture + sp(4, "Text", text, xfrm(900, 200, 700, 900))],
				SLIDE_TITLE + sp(3, "Content", own, "", body(para("Text")))
			)

			expect(places).toEqual(["0@100+4000", "2@900+700"])
		}
	})

	it("leaves a layout placeholder to the one of its type before one of its class", async () => {
		const { places } = await relaid(
			[
				sp(2, "Table", 'type="tbl" idx="13"', xfrm(100, 200, 1900, 900)) + sp(3, "Content", 'idx="14"', xfrm(2000, 200, 1900, 900)),
				sp(2, "Content", 'idx="1"', xfrm(500, 200, 1900, 900)) + sp(3, "Picture", 'type="pic" idx="2"', xfrm(2500, 200, 700, 900))
			],
			sp(2, "Table", 'type="tbl" idx="13"', "", body(para("A"))) + sp(3, "Content", 'idx="14"', "", body(para("B")))
		)

		expect(places).toEqual(["2@2500+700", "1@500+1900"])
	})

	it("gives a body the layout's body, not its title, where neither has a written index", async () => {
		for (const own of ['idx="1"', 'type="body" idx="0"', 'type="subTitle" idx="1"']) {
			const {
				places,
				own: boxes,
				saved
			} = await relaid(
				[
					TITLE + sp(3, "Content", 'idx="1"', xfrm(100, 200, 4000, 900)),
					sp(2, "Title", 'type="title"', xfrm(7, 7, 70, 70)) + sp(3, "Body", 'type="body"', xfrm(500, 200, 2900, 900))
				],
				SLIDE_TITLE + sp(3, "Content", own, "", body(para("Text")))
			)

			expect(places).toEqual(["0@7+70", "0@500+2900"])
			expect(boxes).toEqual([false, false])
			expect(saved.join("")).not.toContain("idx=")
		}
	})

	it("never takes the layout placeholder a locked one has", async () => {
		const { harness, slide, to, places } = await columnDeck(TWO)
		const right = shapeById(harness.session.deck.nodes.get(slide.ref)?.shapes ?? [], 3) ?? fail()

		right.lock = "proofFailed"
		if (right.ph !== undefined) right.ph = { ...right.ph, idx: 13 }

		await to(2)
		expect(places()).toEqual(["14@2000+1900", "13@100+1900"])
		harness.close()
	})

	it("keeps the columns of the blank deck's Two Content and Comparison apart through each other and back", async () => {
		for (const [first, second] of [
			["twoObj", "obj"],
			["twoTxTwoObj", "twoObj"]
		] as const) {
			const harness = await editHarness(await blankPptx(), { emit: emitPptx } as never)
			const deck = harness.session.deck
			const layout = (type: string): SlideRef => deck.layouts.find(ref => deck.nodes.get(ref)?.layoutType === type) ?? fail()

			await harness.command(addSlideOp(1, layout(first)))

			const slide = await harness.slide(1)
			const places = (): string[] => (deck.nodes.get(slide.ref)?.shapes ?? []).map(shape => placeOf(harness, slide.ref, shape.id))
			const before = places()

			for (const op of setLayoutOps(deck.slides, [slide.ref], layout(second))) await harness.command(op)

			expect(new Set(places()).size).toBe(before.length)

			for (const op of setLayoutOps(deck.slides, [slide.ref], layout(first))) await harness.command(op)

			expect(places()).toEqual(before)
			harness.close()
		}
	})

	it("adds, renames and removes a section", async () => {
		const harness = await editHarness(editDeck())
		const deck = harness.session.deck
		const before = structuredClone(deck.sections)

		expect(
			await harness.command(addSectionOp(deck.slides, deck.sections, 3, { id: "{N}", name: "Last" }, "Default", "{D}") ?? fail())
		).toMatchObject({ ok: true, dirty: true })
		expect(deck.sections.map(section => [section.name, section.slides.length])).toEqual([
			["First", 2],
			["Rest", 1],
			["Last", 1]
		])
		expect(await harness.command(renameSectionOp(deck.sections, "{N}", "End") ?? fail())).toMatchObject({ ok: true })
		expect(await harness.command(removeSectionOp(deck.slides, deck.sections, "{N}") ?? fail())).toMatchObject({ ok: true })
		expect(deck.sections).toEqual(before)
		await harness.undo()
		await harness.undo()
		await harness.undo()
		expect(deck.sections).toEqual(before)
		expect(sessionEdits(harness.session).history.dirty).toBe(false)
		harness.close()
	})
})

describe("sections across a save", () => {
	it("a section left empty by Add Section at its first slide is saved with its name and read back", async () => {
		const harness = await editHarness(editDeck(), { emit: emitPptx } as never)
		const deck = harness.session.deck
		const at = deck.slides.indexOf(deck.sections[1]?.slides[0] ?? fail())

		expect(
			await harness.command(addSectionOp(deck.slides, deck.sections, at, { id: "{N}", name: "Added" }, "Default", "{D}") ?? fail())
		).toMatchObject({ ok: true })

		const saved = await saveEdits(harness, sessionEdits(harness.session).history.revision)

		harness.close()

		const reopened = await editHarness(saved)

		expect(reopened.session.deck.sections.map(section => [section.name, section.slides.length])).toEqual([
			["First", 2],
			["Rest", 0],
			["Added", 2]
		])
		reopened.close()
	})
})

function fail(): never {
	throw new Error("expected an op")
}
