import { describe, expect, it } from "vitest"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text } from "./odpWriteFixtures"
import { body, buildPptx, para, R, sp, xfrm } from "./pptxFixtures"
import { danglingReferences } from "./pptxWriteFixtures"
import { review } from "../dom/presentation/engine/review"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"

// Speaker notes linking to a slide: the page holding them saves whatever slides were added, deleted, moved or
// duplicated since (a link is checked by the page it lands on), and a link to a deleted slide goes where a slide's
// own does.

type Drive = Awaited<ReturnType<typeof driveSession>>

const box = (name: string): string =>
	`<draw:frame draw:name="${name}" svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="2cm"><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame>`
const NOTES =
	'<presentation:notes><draw:page-thumbnail svg:x="2cm" svg:y="2cm" svg:width="10cm" svg:height="8cm" presentation:class="page"/>' +
	'<draw:frame presentation:class="notes" svg:x="2cm" svg:y="14cm" svg:width="17cm" svg:height="10cm"><draw:text-box>' +
	'<text:p>See <text:a xlink:type="simple" xlink:href="#End">the end</text:a></text:p></draw:text-box></draw:frame></presentation:notes>'
const page = (name: string, notes = ""): string =>
	`<draw:page draw:name="${name}" draw:master-page-name="M">${box(`${name}-box`)}${notes}</draw:page>`

// Pages A, B (its notes link to End), End and Last.
async function opened(events: unknown[] = []): Promise<Drive> {
	const d = await driveSession(odpBytes({ body: page("A") + page("B", NOTES) + page("End") + page("Last") }), "odp", events)

	for (const slide of d.session.deck.slides) await review(d.context, slide)

	return d
}

function slideNode(d: Drive, slide: SlideRef): SlideNode {
	return d.session.deck.nodes.get(slide) as SlideNode
}

function move(d: Drive, slide: SlideRef, by: number): DeckOp {
	const shape = slideNode(d, slide).shapes[0] as ShapeNode
	const xfrm = shape.xfrm as Xfrm

	return { family: "shape", kind: "setXfrm", target: { slide, id: shape.id }, xfrm: { ...xfrm, x: xfrm.x + by } }
}

async function run(d: Drive, op: DeckOp): Promise<void> {
	expect(await d.command(op)).toMatchObject({ ok: true })
}

// Each page's name with the href its notes link to, as the file has them.
async function notesLinks(bytes: Uint8Array | undefined): Promise<Record<string, string | undefined>> {
	const content = text((await entriesOf(bytes ?? new Uint8Array(0))).get("content.xml"))
	const out: Record<string, string | undefined> = {}

	for (const [markup] of content.matchAll(/<draw:page .*?<\/draw:page>/gu)) {
		const notes = /<presentation:notes.*<\/presentation:notes>/u.exec(markup)?.[0]

		if (notes !== undefined) out[/draw:name="([^"]*)"/u.exec(markup)?.[1] ?? ""] = /xlink:href="(#[^"]*)"/u.exec(notes)?.[1]
	}

	return out
}

describe("odp notes that link to a slide", () => {
	const structural: Record<string, (a: SlideRef, b: SlideRef, d: Drive) => DeckOp> = {
		deleted: a => ({ family: "slide", kind: "delete", slides: [a] }),
		added: (_a, _b, d) => ({ family: "slide", kind: "add", at: 0, layout: d.session.deck.layouts[0] as SlideRef }),
		moved: a => ({ family: "slide", kind: "move", slides: [a], to: 3 }),
		duplicated: a => ({ family: "slide", kind: "duplicate", slide: a })
	}

	for (const [what, op] of Object.entries(structural))
		it(`save with an earlier slide ${what} and their page edited`, async () => {
			const events: unknown[] = []
			const d = await opened(events)
			const [a, b] = d.session.deck.slides as [SlideRef, SlideRef]

			await run(d, op(a, b, d))
			await run(d, move(d, b, 36_000))

			const x = slideNode(d, b).shapes[0]?.xfrm?.x
			const saved = await d.save()

			expect(saved.result.kind).toBe("written")
			expect(await notesLinks(saved.bytes)).toEqual({ B: "#End" })
			// The edit is kept: no refusal took it back.
			expect(slideNode(d, b).shapes[0]?.xfrm?.x).toBe(x)
			expect(JSON.stringify(events)).not.toContain("saveReverted")
		})

	it("save with their own page duplicated", async () => {
		const d = await opened()

		await run(d, { family: "slide", kind: "duplicate", slide: d.session.deck.slides[1] as SlideRef })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect(Object.values(await notesLinks(saved.bytes))).toEqual(["#End", "#End"])
	})

	it("go to the next slide once the linked one is deleted, and back with an undo", async () => {
		const d = await opened()
		const [, b, end] = d.session.deck.slides as [SlideRef, SlideRef, SlideRef]

		await run(d, { family: "slide", kind: "delete", slides: [end] })
		await run(d, move(d, b, 36_000))

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect(await notesLinks(saved.bytes)).toEqual({ B: "#Last" })

		// The page edited and put back where it was, another edited: nothing of the page to write.
		await run(d, move(d, b, 36_000))
		await run(d, move(d, b, -36_000))
		await run(d, move(d, d.session.deck.slides[0] as SlideRef, 36_000))
		expect((await d.save()).result.kind).toBe("written")

		for (let k = 0; k < 5; k++) expect((await d.undo()).ok).toBe(true)

		const back = await d.save()

		expect(back.result.kind).toBe("written")
		expect(await notesLinks(back.bytes)).toEqual({ B: "#End" })
	})

	it("link nowhere once the linked slide and every one after it are deleted", async () => {
		const d = await opened()
		const [, b, end, last] = d.session.deck.slides as [SlideRef, SlideRef, SlideRef, SlideRef]

		await run(d, { family: "slide", kind: "delete", slides: [end, last] })
		await run(d, move(d, b, 36_000))
		expect((await d.save()).result.kind).toBe("written")
	})
})

describe("pptx notes that link to a slide", () => {
	it("go to the next slide once the linked one is deleted, and back with an undo", async () => {
		const box = (name: string): string => sp(2, name, undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(para(name)))
		const link = '<a:hlinkClick r:id="rId7" action="ppaction://hlinksldjump"/>'
		const rels = (entries: readonly (readonly [string, string, string])[]): string =>
			`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`).join("")}</Relationships>`
		const d = await driveSession(
			buildPptx({
				slides: [
					{ shapes: box("A"), notes: `<a:p><a:r><a:rPr lang="en-US">${link}</a:rPr><a:t>the end</a:t></a:r></a:p>` },
					{ shapes: box("End") },
					{ shapes: box("Last") }
				],
				parts: {
					"ppt/notesSlides/_rels/notesSlide1.xml.rels": {
						data: rels([
							["rId1", "notesMaster", "../notesMasters/notesMaster1.xml"],
							["rId2", "slide", "../slides/slide1.xml"],
							["rId7", "slide", "../slides/slide2.xml"]
						])
					}
				}
			}),
			"pptx"
		)
		const [a, end] = d.session.deck.slides as [SlideRef, SlideRef]

		await review(d.context, a)

		const part = "ppt/notesSlides/notesSlide1.xml"
		const link0 = (): unknown => {
			const notes = d.session.deck.nodes.get(slideNode(d, a).notes as SlideRef)
			const run = notes?.shapes.find(shape => shape.ph?.type === "body")?.text?.paragraphs[0]?.runs[0]

			return run?.kind === "r" ? run.rPr.hlinkClick : undefined
		}

		expect(link0()).toMatchObject({ kind: "slide", slide: end })
		await run(d, { family: "slide", kind: "delete", slides: [end] })

		const saved = await d.save()
		const entries = await entriesOf(saved.bytes ?? new Uint8Array(0))

		expect(saved.result.kind).toBe("written")
		expect(text(entries.get(part))).toContain("jump=nextslide")
		expect(await danglingReferences(saved.bytes ?? new Uint8Array(0))).toEqual([])

		expect((await d.undo()).ok).toBe(true)
		expect(link0()).toMatchObject({ kind: "slide", slide: end })

		const back = await d.save()

		expect(back.result.kind).toBe("written")
		expect(text((await entriesOf(back.bytes ?? new Uint8Array(0))).get(part))).toContain("hlinksldjump")
		expect(await danglingReferences(back.bytes ?? new Uint8Array(0))).toEqual([])
	})
})
