import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import { duplicateOp } from "../core/presentation/edit/commands/shape"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, odpDeck, text } from "./odpWriteFixtures"
import { editDeck, editHarness, shapeById } from "./presentationEditFixtures"
import { differingParts, saveEdits } from "./pptxWriteFixtures"

// Duplicate (Ctrl+D on selected objects): copies of the shapes, offset and on top, saved as elements of their own.

const EDIT = { emit: emitPptx } as never
const OFFSET = 10 * 9525

function ids(shapes: readonly ShapeNode[]): number[] {
	return shapes.map(shape => shape.id)
}

function allIds(shapes: readonly ShapeNode[], into: number[] = []): number[] {
	for (const shape of shapes) {
		into.push(shape.sourceId ?? shape.id)
		allIds(shape.children ?? [], into)
	}

	return into
}

describe("shape duplicate", () => {
	it("copies a shape and a group on top, offset, and saves them with ids of their own", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const slide = await h.slide(0)
		const before = ids(slide.shapes)
		const op = duplicateOp(slide.ref, [5, 6])

		if (op === undefined) throw new Error("no op")

		expect(await h.command(op)).toMatchObject({ ok: true })

		const copies = slide.shapes.slice(before.length)

		expect(ids(slide.shapes.slice(0, before.length))).toEqual(before)
		expect(copies.map(shape => shape.name)).toEqual(["Box C", "Group 5"])
		expect(copies.map(shape => shape.xfrm?.x)).toEqual([4000 + OFFSET, 5000 + OFFSET])

		const bytes = await saveEdits(h, sessionEdits(h.session).history.revision)

		expect((await differingParts(editDeck(), bytes)).filter(name => !name.startsWith("ppt/slides/slide1.xml"))).toEqual([])

		const reopened = await editHarness(bytes, EDIT)
		const back: SlideNode = await reopened.slide(0)
		const written = allIds(back.shapes)

		// Every cNvPr id on the slide is unique as written (none reassigned on read).
		expect(new Set(written).size).toBe(written.length)
		expect(back.shapes.map(shape => shape.name)).toEqual([...slide.shapes.map(shape => shape.name)])

		const [box, group] = back.shapes.slice(before.length)

		expect(box?.xfrm).toMatchObject({ x: 4000 + OFFSET, y: 600 + OFFSET, cx: 600, cy: 600 })
		expect(box?.actions?.click).toEqual(shapeById(back.shapes, 5)?.actions?.click)
		expect(group?.children?.map(child => child.name)).toEqual(["Inner 1", "Inner 2"])
		expect(group?.xfrm).toMatchObject({ x: 5000 + OFFSET, y: 5000 + OFFSET, chX: 0, chY: 0 })
		reopened.close()
		h.close()
	})

	it("undoes as one step and redoes with the same ids", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const slide = await h.slide(0)
		const before = ids(slide.shapes)

		expect(await h.command({ family: "shape", kind: "duplicate", slide: slide.ref, shapes: [3, 4], dx: 0, dy: 0 })).toMatchObject({
			ok: true
		})

		const after = ids(slide.shapes)

		expect(after.length).toBe(before.length + 2)
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(ids(slide.shapes)).toEqual(before)
		expect(await h.redo()).toMatchObject({ ok: true })
		expect(ids(slide.shapes)).toEqual(after)
		h.close()
	})

	it("copies a placeholder as a placeholder of the slide, in its layout's box offset", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const slide = await h.slide(0)
		const before = ids(slide.shapes)
		const op = duplicateOp(slide.ref, [2])

		if (op === undefined) throw new Error("no op")

		expect(await h.command(op)).toMatchObject({ ok: true })

		const [copy] = slide.shapes.slice(before.length)

		expect(copy?.ph?.type).toBe("title")
		expect(copy?.text?.paragraphs[0]?.runs[0]).toMatchObject({ text: "Title" })
		// The original stays in its layout's place; the copy holds that box, moved.
		expect(shapeById(slide.shapes, 2)?.xfrm).toBeUndefined()
		expect(copy?.xfrm).toBeDefined()

		const bytes = await saveEdits(h, sessionEdits(h.session).history.revision)
		const reopened = await editHarness(bytes, EDIT)
		const back = await reopened.slide(0)
		const titles = back.shapes.filter(shape => shape.ph?.type === "title")

		expect(titles).toHaveLength(2)
		expect(titles[1]?.xfrm).toMatchObject({ x: copy?.xfrm?.x, y: copy?.xfrm?.y })
		expect(duplicateOp(slide.ref, [])).toBeUndefined()
		reopened.close()
		h.close()
	})

	it("copies an ODP placeholder as a frame of its class, offset, and saves and reopens it", async () => {
		const d = await driveSession(odpDeck())
		const slide = d.session.deck.slides[0] as SlideRef
		const shapes = async (drive: typeof d, ref: SlideRef): Promise<readonly ShapeNode[]> =>
			(await odpParts(drive.session.deck)?.slide(ref))?.shapes ?? []
		const title = (await shapes(d, slide)).find(shape => shape.ph?.type === "title")

		if (title?.xfrm === undefined) throw new Error("no title")

		const op = duplicateOp(slide, [title.id])

		if (op === undefined) throw new Error("no op")

		expect(await d.command(op)).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const markup = text((await entriesOf(saved.bytes as Uint8Array)).get("content.xml"))
		const intro = markup.slice(markup.indexOf('draw:name="Intro"'), markup.indexOf('draw:name="Middle"'))

		expect(intro.match(/presentation:class="title"/gu)).toHaveLength(2)

		const reopened = await driveSession(saved.bytes as Uint8Array)
		const back = await shapes(reopened, reopened.session.deck.slides[0] as SlideRef)
		const titles = back.filter(shape => shape.ph?.type === "title")

		expect(titles).toHaveLength(2)
		expect(titles.map(shape => shape.text?.paragraphs[0]?.runs.map(run => ("text" in run ? run.text : "")).join(""))).toEqual([
			"Hello bold world",
			"Hello bold world"
		])
		expect(titles[0]?.xfrm).toMatchObject({ x: title.xfrm.x, y: title.xfrm.y })
		expect(titles[1]?.xfrm?.x).toBeCloseTo(title.xfrm.x + OFFSET, -3)
		expect(titles[1]?.xfrm?.y).toBeCloseTo(title.xfrm.y + OFFSET, -3)
		expect(titles[1]?.xfrm).toMatchObject({ cx: title.xfrm.cx, cy: title.xfrm.cy })
	})

	it("copies an ODP shape as an element of its own", async () => {
		const source = odpBytes({
			automatic:
				'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#3366cc"/></style:style>',
			body: '<draw:page draw:name="One" draw:master-page-name="M"><draw:custom-shape draw:name="hexagon" draw:style-name="gr1" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="hexagon" draw:modifiers="3000"/></draw:custom-shape></draw:page>'
		})
		const d = await driveSession(source)
		const slide = d.session.deck.slides[0] as SlideRef
		const shapes = async (): Promise<readonly ShapeNode[]> => (await odpParts(d.session.deck)?.slide(slide))?.shapes ?? []
		const [hexagon] = await shapes()

		if (hexagon === undefined) throw new Error("no shape")

		const op = duplicateOp(slide, [hexagon.id])

		if (op === undefined) throw new Error("no op")

		expect((await d.command(op)).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const markup = text((await entriesOf(saved.bytes as Uint8Array)).get("content.xml"))
		const copies = markup.match(/<draw:custom-shape draw:name="hexagon"[^>]*>/gu) ?? []

		expect(copies.length).toBe(2)
		expect(copies.every(copy => copy.includes('draw:style-name="gr1"'))).toBe(true)
		expect(markup.match(/draw:type="hexagon" draw:modifiers="3000"/gu)?.length).toBe(2)
	})
})
