import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DECK_HISTORY_LIMITS } from "../core/presentation/edit/history"
import { restoredParts } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { viewCapability } from "../dom/presentation/engine/view"
import { installPresentationRealm } from "../dom/presentation/services"
import { installTestRealm } from "./presentationExportFixtures"
import { liveHeap } from "./liveHeap"
import { odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { png, tableDeck } from "./presentationObjectsFixtures"
import { pic } from "./presentationPartFixtures"
import { expectCollected } from "./retained"

// What a session holds across saves: the reading an ODP save's rebase replaced is let go at once (not at the next
// render), and the faces the session measured with stay prepared, so the page is not sent them again after every save.

const DECKS = {
	pptx: () =>
		buildPptx({
			slides: [
				{
					shapes: sp(
						2,
						"Title",
						undefined,
						`${xfrm(914400, 914400, 4572000, 914400)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
						body(para("Text"))
					)
				}
			]
		}),
	odp: () =>
		odpBytes({
			body: page(
				'<draw:custom-shape draw:name="Box" svg:x="1cm" svg:y="1cm" svg:width="8cm" svg:height="2cm"><text:p>Text</text:p>' +
					'<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>'
			)
		})
} as const

function moved(
	shape: ShapeNode,
	by: number
): Extract<Parameters<Awaited<ReturnType<typeof driveSession>>["command"]>[0], { kind: "setXfrm" }> {
	const box = shape.xfrm

	if (box === undefined) throw new Error("no box")

	return { family: "shape", kind: "setXfrm", target: { slide: 0 as SlideRef, id: shape.id }, xfrm: { ...box, x: box.x + by } }
}

describe("a session across saves", () => {
	beforeAll(installTestRealm)
	afterAll(() => installPresentationRealm(undefined))

	for (const format of ["pptx", "odp"] as const) {
		it(`holds one ${format} reading across saves, and sends the page its faces once`, async () => {
			const events: { readonly type: string }[] = []
			const d = await driveSession(DECKS[format](), format, events)
			const [slide] = d.session.deck.slides
			const partsOf = (): object | undefined => (format === "pptx" ? pptxParts(d.session.deck) : odpParts(d.session.deck))

			if (slide === undefined) throw new Error("no slide")

			await viewCapability.render(d.context, [slide])

			const fonts = events.filter(event => event.type === "fonts").length
			const shape = d.session.deck.nodes.get(slide)?.shapes[0]

			if (shape === undefined) throw new Error("no shape")

			expect(fonts).toBeGreaterThan(0)

			const replaced = new WeakRef(partsOf() ?? {})

			for (let save = 1; save <= 2; save++) {
				expect(await d.command({ ...moved(shape, 12700 * save), target: { slide, id: shape.id } })).toMatchObject({ ok: true })
				expect((await d.save()).result.kind).toBe("written")
			}

			// A pptx rebase moves its reading onto the saved file in place; an ODP one reads the saved file anew.
			if (format === "pptx") expect(partsOf()).toBe(replaced.deref())
			else {
				expect(partsOf()).not.toBe(replaced.deref())
				await liveHeap()
				expectCollected(replaced)
			}

			await viewCapability.render(d.context, [slide])
			expect(events.filter(event => event.type === "fonts")).toHaveLength(fonts)
		})
	}
})

// Every "raw:" document the session holds (its names are numbered from 1), and how many of them the package adopted.
function heldRaw(d: Awaited<ReturnType<typeof driveSession>>): { readonly held: number; readonly adopted: number } {
	const edits = sessionEdits(d.session)
	const parts = pptxParts(d.session.deck)
	let held = 0
	let adopted = 0

	for (let k = 1; k <= 256; k++) {
		if (edits.rawDocument(`raw:${String(k)}`) !== undefined) held++
		if (parts?.document(`raw:${String(k)}`) !== undefined) adopted++
	}

	return { held, adopted }
}

describe("a source-backed table's ops", () => {
	beforeAll(installTestRealm)
	afterAll(() => installPresentationRealm(undefined))

	it("hold no reading of the frame they only compared, and still undo and redo across a save", async () => {
		const d = await driveSession(tableDeck(), "pptx")
		const [slide] = d.session.deck.slides

		if (slide === undefined) throw new Error("no slide")

		await viewCapability.render(d.context, [slide])

		const target = { slide, id: 3 }
		const before = heldRaw(d)
		const ops = 6

		for (let k = 0; k < ops; k++)
			expect(await d.command({ family: "table", kind: "insertRows", target, at: 1, count: 1 })).toMatchObject({ ok: true })

		expect(heldRaw(d)).toEqual(before)

		for (let k = 0; k < ops; k++) expect(await d.undo()).toMatchObject({ ok: true })
		for (let k = 0; k < ops; k++) expect(await d.redo()).toMatchObject({ ok: true })

		expect((await d.save()).result.kind).toBe("written")

		for (let k = 0; k < ops; k++) expect(await d.undo()).toMatchObject({ ok: true })
		for (let k = 0; k < ops; k++) expect(await d.redo()).toMatchObject({ ok: true })

		const frame = d.session.deck.nodes.get(slide)?.shapes.find(shape => shape.id === 3)?.frame

		expect(frame?.kind === "table" ? frame.table.rows.length : 0).toBe(2 + ops)
	})
})

// `count` slides, each with a text box and a picture of its own of `size` bytes.
function pictureDeck(count: number, size: number): Uint8Array {
	const picture = new Uint8Array(size)

	picture.set(png(3, 2))

	return buildPptx({
		slides: Array.from({ length: count }, (_, at) => ({
			shapes: sp(2, "Box", undefined, xfrm(0, 0, 900_000, 900_000), body(para(`Slide ${String(at)}`))) + pic(40, "rId60"),
			rels: [["rId60", "image", `../media/image${String(at + 1)}.png`] as const]
		})),
		defaults: '<Default Extension="png" ContentType="image/png"/>',
		parts: Object.fromEntries(Array.from({ length: count }, (_, at) => [`ppt/media/image${String(at + 1)}.png`, { data: picture }]))
	})
}

describe("a deleted slide's parts", () => {
	type Drive = Awaited<ReturnType<typeof driveSession>>

	const ok = async (result: Promise<{ readonly ok: boolean }>): Promise<void> => {
		expect(await result).toMatchObject({ ok: true })
	}
	const written = async (d: Drive): Promise<void> => {
		expect((await d.save()).result.kind).toBe("written")
	}
	// The picture the delete on top of the history holds.
	const heldPicture = (d: Drive): Uint8Array | undefined =>
		sessionEdits(d.session)
			.history.peekUndo()
			?.inverse.ops.flatMap(restoredParts)
			.find(({ name }) => name.endsWith(".png"))?.bytes

	it("are let go of with the step the history trimmed", async () => {
		// The history holds four of them.
		const size = DECK_HISTORY_LIMITS.maxBytes / 4 - 100_000
		const d = await driveSession(pictureDeck(7, size), "pptx")
		const held: WeakRef<Uint8Array>[] = []

		for (const slide of d.session.deck.slides.slice(0, 6)) {
			await ok(d.command({ family: "slide", kind: "delete", slides: [slide] }))
			held.push(new WeakRef(heldPicture(d) as Uint8Array))
		}

		await liveHeap()
		expectCollected(held[0] as WeakRef<Uint8Array>)
		expect(held.at(-1)?.deref()?.length).toBe(size)
		expect(sessionEdits(d.session).history.depth.undo).toBe(4)

		for (let undo = 0; undo < 4; undo++) await ok(d.undo())

		expect(d.session.deck.slides).toHaveLength(5)
	}, 60_000)

	it("are let go of once a save wrote the slide an undo put back, and it still edits, undoes and saves", async () => {
		const d = await driveSession(pictureDeck(4, 4096), "pptx")
		const { deck } = d.session
		const slides = [...deck.slides]

		// Another slide each time: the slide put back is written to a part of another name.
		for (let round = 0; round < 6; round++) {
			const slide = slides[round % 3] as SlideRef

			await ok(d.command({ family: "slide", kind: "delete", slides: [slide] }))
			await written(d)
			await ok(d.undo())
			expect(heldRaw(d).held).toBeGreaterThan(0)
			await written(d)
			// (The delete to redo holds none of it by name.)
			expect(heldRaw(d)).toEqual({ held: 0, adopted: 0 })
			await ok(d.command({ family: "shape", kind: "setAlt", target: { slide, id: 40 }, alt: { descr: String(round) } }))
			await ok(d.undo())
			await ok(d.redo())
			await written(d)
		}

		expect(deck.slides).toEqual(slides)
	})

	it("stay while a step names them: a shape deleted from the slide put back, undone after the save", async () => {
		const d = await driveSession(pictureDeck(3, 4096), "pptx")
		const slide = d.session.deck.slides[1] as SlideRef
		const shapes = (): (number | undefined)[] => (d.session.deck.nodes.get(slide)?.shapes ?? []).map(({ id }) => id)

		await ok(d.command({ family: "slide", kind: "delete", slides: [slide] }))
		await written(d)
		await ok(d.undo())
		await ok(d.command({ family: "shape", kind: "delete", slide, shapes: [40] }))
		await written(d)
		expect(heldRaw(d).held).toBeGreaterThan(0)
		await ok(d.undo())
		expect(shapes()).toEqual([2, 40])
		await written(d)
		await ok(d.redo())
		await written(d)
		expect(shapes()).toEqual([2])
		await ok(d.undo())
		await written(d)
		expect(shapes()).toEqual([2, 40])
	})
})
