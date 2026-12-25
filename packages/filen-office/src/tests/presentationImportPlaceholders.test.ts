import { describe, expect, it } from "vitest"
import { importSlidesOp } from "../core/presentation/edit/clip"
import { resolveShape } from "../core/presentation/inherit"
import { clip } from "../dom/presentation/engine/clip"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { partsOf } from "./pptxWriteFixtures"

function fail(): never {
	throw new Error("missing")
}

const TITLE = sp(2, "Title", 'type="title"', "", body(para("Title")))
const TITLE_BOX = sp(2, "Title", 'type="title"', xfrm(7, 7, 70, 70))

// A slide of a title and a body (`content`: its p:ph attributes) pasted into a deck whose only layout has `layout`:
// the x its body shows, and the p:ph of the saved slide.
async function pastedBody(content: string, layout: string): Promise<{ readonly x: number | undefined; readonly saved: string[] }> {
	const from = await driveSession(buildPptx({ slides: [{ shapes: TITLE + sp(3, "Content", content, "", body(para("Text"))) }] }), "pptx")
	const cut = await clip(from.context, { kind: "slides", slides: [from.session.deck.slides[0] ?? fail()], cut: true })

	if (!cut.ok || cut.clip.kind !== "slides") throw new Error("clip")

	const to = await driveSession(
		buildPptx({ layouts: [{ name: "Content", type: "obj", shapes: layout }], slides: [{ shapes: TITLE }] }),
		"pptx"
	)
	const deck = to.session.deck

	await pptxParts(deck)?.slide(deck.slides[0] ?? fail())

	const op = importSlidesOp(cut.clip.foreign ?? [], deck.slides, 0)

	if (typeof op === "string") throw new Error(op)

	expect(await to.command(op)).toMatchObject({ ok: true })

	const ref = deck.slides[1] ?? fail()
	const pasted = deck.nodes.get(ref)?.shapes.find(shape => shape.name === "Content") ?? fail()
	const saved = await to.save()

	expect(saved.result.kind).toBe("written")

	const slides = [...(await partsOf(saved.bytes ?? fail()))]
		.filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
		.map(([, bytes]) => new TextDecoder().decode(bytes))
	const markup = slides.find(each => each.includes('name="Content"')) ?? fail()

	return { x: resolveShape(deck, ref, pasted).xfrm?.x, saved: [...markup.matchAll(/<p:ph\b[^>]*>/gu)].map(match => match[0]) }
}

describe("the placeholders of a slide pasted into another deck", () => {
	it("takes the layout's body, not its title, where neither has a written index", async () => {
		const layout = TITLE_BOX + sp(3, "Body", 'type="body"', xfrm(500, 200, 2900, 900))

		expect(await pastedBody('idx="1"', layout)).toEqual({ x: 500, saved: ['<p:ph type="title"/>', "<p:ph/>"] })
		expect(await pastedBody('type="body" idx="0"', layout)).toEqual({ x: 500, saved: ['<p:ph type="title"/>', '<p:ph type="body"/>'] })
	})

	it("takes the layout's text placeholder, not the picture one before it", async () => {
		const layout =
			TITLE_BOX +
			sp(3, "Picture", 'type="pic" idx="1"', xfrm(500, 200, 1900, 900)) +
			sp(4, "Text", 'type="body" idx="2"', xfrm(900, 200, 700, 900))

		expect((await pastedBody('idx="13"', layout)).x).toBe(900)
	})
})
