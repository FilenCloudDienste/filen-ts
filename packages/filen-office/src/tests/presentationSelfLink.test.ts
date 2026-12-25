import { describe, expect, it } from "vitest"
import type { SlideNode, SlideRef } from "../core/presentation/model"
import { review } from "../dom/presentation/engine/review"
import { driveSession } from "./odpWriteDrive"
import { danglingReferences, partsOf } from "./pptxWriteFixtures"
import { editDeck } from "./presentationEditFixtures"

// A shape that links to the slide it is on (a navigation bar repeated on every slide): the slide's part relates itself.
// Each save writes the link the session holds, whatever part the slide or a copy of it is written into.

type Drive = Awaited<ReturnType<typeof driveSession>>

// Per slide, the positions of the slides its shapes' clicks jump to.
function links(d: Drive): number[][] {
	const { slides, nodes } = d.session.deck

	return slides.map(ref =>
		((nodes.get(ref) as SlideNode | undefined)?.shapes ?? []).flatMap(({ actions }) =>
			actions?.click?.kind === "slide" ? [slides.indexOf(actions.click.slide)] : []
		)
	)
}

async function parsed(d: Drive): Promise<void> {
	for (const slide of d.session.deck.slides) await review(d.context, slide)
}

async function linked(): Promise<{ d: Drive; slide: SlideRef }> {
	const d = await driveSession(editDeck(), "pptx")
	const slide = d.session.deck.slides[0] as SlideRef

	await parsed(d)
	expect(
		await d.command({
			family: "shape",
			kind: "setAction",
			target: { slide, id: 3 },
			trigger: "click",
			action: { kind: "slide", slide }
		})
	).toMatchObject({ ok: true })

	return { d, slide }
}

async function describeShape(d: Drive, slide: SlideRef, descr: string): Promise<void> {
	expect(await d.command({ family: "shape", kind: "setAlt", target: { slide, id: 4 }, alt: { descr } })).toMatchObject({ ok: true })
}

// Saves, and reads the links back from the file as the session has them.
async function saved(d: Drive, expected: number[][]): Promise<Uint8Array> {
	expect(links(d)).toEqual(expected)

	const done = await d.save()

	expect(done.result).toMatchObject({ kind: "written" })
	expect(await danglingReferences(done.bytes as Uint8Array)).toEqual([])

	const back = await driveSession(done.bytes as Uint8Array, "pptx")

	await parsed(back)
	expect(links(back)).toEqual(expected)
	expect(links(d)).toEqual(expected)

	return done.bytes as Uint8Array
}

describe("a shape linking to its own slide", () => {
	it("keeps the link of a copy on the slide it was copied from, undone and redone after a save", async () => {
		const { d, slide } = await linked()

		expect(await d.command({ family: "slide", kind: "duplicate", slide })).toMatchObject({ ok: true })
		await saved(d, [[0, 3], [0, 3], [], [], []])
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.redo()).toMatchObject({ ok: true })
		await describeShape(d, d.session.deck.slides[1] as SlideRef, "One")
		await saved(d, [[0, 3], [0, 3], [], [], []])
		await describeShape(d, d.session.deck.slides[1] as SlideRef, "Two")
		await saved(d, [[0, 3], [0, 3], [], [], []])
	})

	it("is copied with its slide after it was saved", async () => {
		const { d, slide } = await linked()

		await saved(d, [[0, 2], [], [], []])
		expect(await d.command({ family: "slide", kind: "duplicate", slide })).toMatchObject({ ok: true })
		await saved(d, [[0, 3], [0, 3], [], [], []])
		await describeShape(d, d.session.deck.slides[1] as SlideRef, "One")
		await saved(d, [[0, 3], [0, 3], [], [], []])
	})

	for (const between of [false, true])
		it(`is saved again after its slide was deleted and brought back${between ? ", with a save in between" : ""}`, async () => {
			const { d, slide } = await linked()

			await saved(d, [[0, 2], [], [], []])
			expect(await d.command({ family: "slide", kind: "delete", slides: [slide] })).toMatchObject({ ok: true })
			if (between) await saved(d, [[], [], []])
			expect(await d.undo()).toMatchObject({ ok: true })
			await describeShape(d, slide, "One")
			await saved(d, [[0, 2], [], [], []])
			await describeShape(d, slide, "Two")
			await saved(d, [[0, 2], [], [], []])
		})

	it("is gone when it was taken back after its slide was deleted, saved and brought back", async () => {
		const { d, slide } = await linked()

		await saved(d, [[0, 2], [], [], []])
		expect(await d.command({ family: "slide", kind: "delete", slides: [slide] })).toMatchObject({ ok: true })
		await saved(d, [[], [], []])
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })
		await saved(d, [[2], [], [], []])
		expect(await d.redo()).toMatchObject({ ok: true })
		await saved(d, [[0, 2], [], [], []])
	})

	for (const taken of [false, true])
		it(`beside one to another slide deleted with it: ${taken ? "both taken back" : "both kept"} once the slides are back`, async () => {
			const { d, slide } = await linked()
			const other = d.session.deck.slides[1] as SlideRef

			expect(
				await d.command({
					family: "shape",
					kind: "setAction",
					target: { slide, id: 4 },
					trigger: "click",
					action: { kind: "slide", slide: other }
				})
			).toMatchObject({ ok: true })
			await saved(d, [[0, 1, 2], [], [], []])
			expect(await d.command({ family: "slide", kind: "delete", slides: [slide, other] })).toMatchObject({ ok: true })
			await saved(d, [[], []])
			for (let step = taken ? 3 : 1; step > 0; step--) expect(await d.undo()).toMatchObject({ ok: true })
			await saved(d, [taken ? [2] : [0, 1, 2], [], [], []])
		})

	it("leaves no relationship id behind once taken back with a text edit made after its slide was deleted", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const [target, slide] = d.session.deck.slides as SlideRef[]

		await parsed(d)
		expect(
			await d.command({
				family: "shape",
				kind: "setAction",
				target: { slide: slide as SlideRef, id: 3 },
				trigger: "click",
				action: { kind: "slide", slide: target as SlideRef }
			})
		).toMatchObject({ ok: true })
		await saved(d, [[2], [0], [], []])
		expect(await d.command({ family: "slide", kind: "delete", slides: [target as SlideRef] })).toMatchObject({ ok: true })

		const text = (d.session.deck.nodes.get(slide as SlideRef) as SlideNode).shapes.find(shape => shape.id === 3)?.text

		expect(
			await d.command({
				family: "text",
				kind: "setText",
				target: { slide: slide as SlideRef, id: 3 },
				body: { bodyPr: {}, ...text, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Edited", rPr: {} }] }] }
			})
		).toMatchObject({ ok: true })
		expect((await d.save()).result.kind).toBe("written")
		for (let step = 0; step < 3; step++) expect(await d.undo()).toMatchObject({ ok: true })
		await saved(d, [[2], [], [], []])
	})

	it("does not write a second copy of a slide deleted and brought back with one that links to it", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const [first, , third] = d.session.deck.slides as SlideRef[]

		await parsed(d)
		expect(await d.command({ family: "slide", kind: "delete", slides: [first as SlideRef, third as SlideRef] })).toMatchObject({
			ok: true
		})
		await saved(d, [[], []])
		expect(await d.undo()).toMatchObject({ ok: true })

		const parts = await partsOf(await saved(d, [[2], [], [], []]))

		expect([...parts.keys()].filter(name => /^ppt\/slides\/[^/]+$/u.test(name))).toHaveLength(4)
	})
})
