import { describe, expect, it } from "vitest"
import { bytesSource, memorySink, ZipArchive } from "@filen/office/core/opc"
import { convertPresentation, type ConversionSource } from "../core/convert/presentation/index"
import { openPptx } from "../core/pptx/package"
import { importSlidesOp } from "../core/presentation/edit/clip"
import type { ImportedSlide } from "../core/presentation/edit/ops"
import { portableSlide } from "../core/presentation/edit/portable"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { decodeUtf8 } from "../core/xml/index"
import { clip, clipSlides } from "../dom/presentation/engine/clip"
import { driveSession } from "./odpWriteDrive"
import { odpBytes, plainText } from "./odpFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { ODP_DECK, entriesOf, odpDeck, openOdpDeck, shapeNamed, slideAt } from "./odpWriteFixtures"

// Pages of one ODP deck pasted into another (Impress's Insert ▸ Page from File, a paste of copied pages): each goes as
// the model reads it onto the deck's matching layout, its pictures carried as images of its own, and undo, redo and
// the saves between keep the package whole.

type Drive = Awaited<ReturnType<typeof driveSession>>

const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77,
	0x53, 0xde, 0, 0, 0, 12, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0, 0, 3, 1, 1, 0, 0x18, 0xdd, 0x8d, 0xb0, 0, 0, 0,
	0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
])

// The fixture deck with a picture on its last page.
function withPicture(): Uint8Array {
	const picture =
		'<draw:frame draw:name="Photo" svg:x="5cm" svg:y="6cm" svg:width="4cm" svg:height="4cm"><draw:image xlink:href="Pictures/photo.png" xlink:type="simple"/></draw:frame>'

	return odpBytes({
		...ODP_DECK,
		body: ODP_DECK.body.replace(
			"<text:p>The end</text:p></draw:text-box></draw:frame>",
			`<text:p>The end</text:p></draw:text-box></draw:frame>${picture}`
		),
		extra: [{ name: "Pictures/photo.png", data: PNG, mediaType: "image/png" }]
	})
}

// A page with a transition and an effect a click on its shape starts; `sound` the transition's.
function timedPage(sound = ""): string {
	return (
		'<draw:page draw:name="Timed" draw:master-page-name="M" xml:id="pid1" draw:id="pid1">' +
		'<draw:custom-shape draw:name="Trigger" draw:style-name="gr1" svg:x="3cm" svg:y="6cm" svg:width="4cm" svg:height="2cm" xml:id="id2" draw:id="id2"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="ellipse"/></draw:custom-shape>' +
		'<anim:par presentation:node-type="timing-root">' +
		`<anim:par smil:begin="pid1.begin"><anim:transitionFilter smil:dur="1.6s" smil:type="fade" smil:subtype="crossfade"/>${sound}</anim:par>` +
		'<anim:seq presentation:node-type="interactive-sequence"><anim:par smil:begin="id2.click"><anim:par smil:begin="0s">' +
		'<anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="exit" presentation:preset-id="ooo-exit-dissolve">' +
		'<anim:set smil:begin="0.499s" smil:dur="0.001s" smil:fill="hold" smil:targetElement="id2" smil:attributeName="visibility" smil:to="hidden"/>' +
		"</anim:par></anim:par></anim:par></anim:seq></anim:par>" +
		"</draw:page>"
	)
}

function timedDeck(sound = ""): Uint8Array {
	const settings = ODP_DECK.body.indexOf("<presentation:settings")

	return odpBytes({
		...ODP_DECK,
		body: ODP_DECK.body.slice(0, settings) + timedPage(sound) + ODP_DECK.body.slice(settings),
		extra: [{ name: "Media/chime.wav", data: new Uint8Array([82, 73, 70, 70, 1, 2, 3]), mediaType: "audio/wav" }]
	})
}

// The shapes a click on a shape starts an effect of, by id.
function clickShapes(value: unknown, out: number[] = []): number[] {
	if (Array.isArray(value)) for (const each of value) clickShapes(each, out)
	else if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>
		const target = record["tgtEl"] as { kind?: string; shape?: number } | undefined

		if (record["evt"] === "onClick" && target?.kind === "shape" && target.shape !== undefined) out.push(target.shape)

		for (const each of Object.values(record)) clickShapes(each, out)
	}

	return out
}

// A PresentationML deck's OpenDocument copy, as the page makes one for its slides to go into an ODP deck.
async function odpCopy(bytes: Uint8Array): Promise<Uint8Array> {
	const open = await openPptx(bytesSource(bytes))

	if (open.kind !== "opened") throw new Error(open.reason)

	const input = {
		format: "pptx",
		parts: open.parts,
		source: { archive: await ZipArchive.open(bytesSource(bytes)), package: open.parts.opc }
	} as ConversionSource
	const sink = memorySink()
	const converted = await convertPresentation(open.deck, input, "odp", sink)

	if ("kind" in converted) throw new Error(`${converted.reason} ${converted.detail ?? ""}`)

	return sink.bytes()
}

async function saved(d: Drive): Promise<Uint8Array> {
	const out = await d.save()

	if (out.result.kind !== "written" || out.bytes === undefined) throw new Error(`save: ${JSON.stringify(out.result)}`)

	return out.bytes
}

async function copied(from: Drive, slides: readonly SlideRef[]): Promise<readonly ImportedSlide[]> {
	const result = await clipSlides(from.context, slides)

	if (!result.ok) throw new Error(`clipSlides: ${result.refusal}`)

	return result.slides
}

async function pasted(to: Drive, slides: readonly ImportedSlide[], after: number): Promise<void> {
	const op = importSlidesOp(slides, to.session.deck.slides, after)

	if (typeof op === "string") throw new Error(op)

	expect(await to.command(op)).toMatchObject({ ok: true })
}

describe("ODP pages pasted into another ODP deck", () => {
	it("names the paragraphs their effects play one by one", async () => {
		const target = 'smil:targetElement="words" anim:sub-item="text"'
		const from = await driveSession(
			odpBytes({
				body:
					'<draw:page draw:name="Words" draw:master-page-name="M">' +
					'<draw:frame draw:name="Words" svg:x="3cm" svg:y="6cm" svg:width="9cm" svg:height="4cm"><draw:text-box><text:p>One</text:p><text:p xml:id="words">Two</text:p></draw:text-box></draw:frame>' +
					'<anim:par presentation:node-type="timing-root"><anim:seq presentation:node-type="main-sequence"><anim:par smil:begin="next"><anim:par smil:begin="0s">' +
					'<anim:par smil:begin="0s" smil:fill="hold" presentation:node-type="on-click" presentation:preset-class="entrance" presentation:preset-id="ooo-entrance-appear">' +
					`<anim:set smil:begin="0s" smil:dur="0.001s" smil:fill="hold" ${target} smil:attributeName="visibility" smil:to="visible"/>` +
					"</anim:par></anim:par></anim:par></anim:seq></anim:par></draw:page>"
			}),
			"odp"
		)
		const to = await driveSession(odpDeck(), "odp")

		await pasted(to, await copied(from, from.session.deck.slides), 0)

		const content = decodeUtf8((await entriesOf(await saved(to))).get("content.xml") ?? new Uint8Array())
		const id = /<text:p[^>]* xml:id="([^"]*)"[^>]*>(?:<text:span[^>]*>)?Two/u.exec(content)?.[1]

		expect(id).toBeDefined()
		expect(content).toContain(`smil:targetElement="${id ?? ""}"`)
	})

	it("brings their text, formatting, notes and pictures, through undo, redo and saves", async () => {
		const from = await driveSession(withPicture(), "odp")
		const to = await driveSession(odpDeck(), "odp")
		const [first, , last] = from.session.deck.slides as [SlideRef, SlideRef, SlideRef]
		const slides = await copied(from, [first, last])

		expect(slides.map(slide => slide.parts)).toEqual([[], []])
		expect(slides[0]?.notes).toBeDefined()
		expect(slides[1]?.portable?.images).toHaveLength(1)

		await pasted(to, slides, 0)

		const deck = to.session.deck

		expect(deck.slides).toHaveLength(5)

		const bytes = await saved(to)
		const back = await openOdpDeck(bytes)
		const intro = slideAt(back, 1)
		const end = slideAt(back, 2)

		expect(back.deck.slides).toHaveLength(5)
		expect(plainText(shapeNamed(intro, "Title"))).toBe("Hello bold world")
		expect(shapeNamed(intro, "Box").props?.fill).toEqual({ kind: "solid", color: { kind: "srgb", rgb: "FF0000" } })
		expect(plainText(shapeNamed(end, "Title3"))).toBe("The end")

		const photo = shapeNamed(end, "Photo")
		const fill = photo.props?.fill
		const part = fill !== undefined && fill !== "none" && fill.kind === "picture" ? fill.part : undefined
		const entries = await entriesOf(bytes)

		expect(part).toBeDefined()
		expect(entries.get((part ?? "").replace(/^\//u, ""))).toEqual(PNG)
		expect(plainText(back.deck.nodes.get(intro.notes as SlideRef)?.shapes.find(shape => shape.ph?.type === "body"))).toBe("Notes one")

		// Undone: the pages go, from the deck and from the next save.
		expect(await to.undo()).toMatchObject({ ok: true })
		expect(deck.slides).toHaveLength(3)

		const undone = await saved(to)

		expect((await openOdpDeck(undone)).deck.slides).toHaveLength(3)

		// Redone after that save: the pages and their picture again.
		expect(await to.redo()).toMatchObject({ ok: true })
		expect(deck.slides).toHaveLength(5)

		const redone = await saved(to)
		const again = await openOdpDeck(redone)
		const redoneFill = shapeNamed(slideAt(again, 2), "Photo").props?.fill
		const redonePart = redoneFill !== undefined && redoneFill !== "none" && redoneFill.kind === "picture" ? redoneFill.part : undefined

		expect((await entriesOf(redone)).get((redonePart ?? "").replace(/^\//u, ""))).toEqual(PNG)
	})

	it("saves a pasted page whose shape has a gradient with a border", async () => {
		const deck = odpBytes({
			...ODP_DECK,
			automatic: (ODP_DECK.automatic ?? "").replace(
				'draw:fill="solid" draw:fill-color="#ff0000"',
				'draw:fill="gradient" draw:fill-gradient-name="Bordered"'
			),
			styles: `${ODP_DECK.styles ?? ""}<draw:gradient draw:name="Bordered" draw:style="linear" draw:angle="0deg" draw:border="10%" draw:start-color="#ff0000" draw:end-color="#0000ff" draw:start-intensity="100%" draw:end-intensity="100%"/>`
		})
		const from = await driveSession(deck, "odp")
		const to = await driveSession(odpDeck(), "odp")

		await pasted(to, await copied(from, [from.session.deck.slides[0] as SlideRef]), 0)

		const back = await openOdpDeck(await saved(to))

		expect(shapeNamed(slideAt(back, 1), "Box").props?.fill).toMatchObject({
			kind: "gradient",
			stops: [
				{ pos: 0, color: { kind: "srgb", rgb: "FF0000" } },
				{ pos: 10_000, color: { kind: "srgb", rgb: "FF0000" } },
				{ pos: 100_000, color: { kind: "srgb", rgb: "0000FF" } }
			]
		})
	})

	it("hands a cut's pages over as they were cut", async () => {
		const from = await driveSession(odpDeck(), "odp")
		const to = await driveSession(odpDeck(), "odp")
		const last = from.session.deck.slides[2] as SlideRef
		const result = await clip(from.context, { kind: "slides", slides: [last], cut: true })

		if (!result.ok || result.clip.kind !== "slides") throw new Error("clip")

		expect(result.clip.foreign?.[0]?.portable).toBeDefined()

		await pasted(to, result.clip.foreign ?? [], 2)

		const back = await openOdpDeck(await saved(to))

		expect(plainText(shapeNamed(slideAt(back, 3), "Title3"))).toBe("The end")
	})

	it("takes a PresentationML deck's slides through its OpenDocument copy", async () => {
		const pptx = buildPptx({
			slides: [
				{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("From PowerPoint"))) + sp(3, "Note", "", "", body(para("Aside"))) }
			]
		})
		const from = await driveSession(await odpCopy(pptx), "odp")
		const to = await driveSession(odpDeck(), "odp")

		await pasted(to, await copied(from, [from.session.deck.slides[0] as SlideRef]), 2)

		const back = await openOdpDeck(await saved(to))
		const texts = slideAt(back, 3).shapes.map(shape => plainText(shape))

		expect(texts).toEqual(expect.arrayContaining(["From PowerPoint", "Aside"]))
	})

	it("refuses their masters, and a PresentationML deck refuses them", async () => {
		const from = await driveSession(odpDeck(), "odp")

		expect(await clipSlides(from.context, [from.session.deck.slides[0] as SlideRef], true)).toEqual({
			ok: false,
			refusal: "unsupported"
		})

		const slides = await copied(from, [from.session.deck.slides[0] as SlideRef])
		const op = importSlidesOp(slides, [], 0)

		if (typeof op === "string") throw new Error(op)

		const pptx = await driveSession(buildPptx({ slides: [{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("A"))) }] }), "pptx")

		expect(await pptx.command(op)).toMatchObject({ ok: false })
	})

	it("brings their animations, on the shapes they came with", async () => {
		const from = await driveSession(timedDeck(), "odp")
		const to = await driveSession(odpDeck(), "odp")
		const timed = from.session.deck.slides[3] as SlideRef
		const slides = await copied(from, [timed])

		expect(slides[0]?.portable?.timing).toBeDefined()

		await pasted(to, slides, 1)

		const back = await openOdpDeck(await saved(to))
		const page = slideAt(back, 2)

		expect(page.transition?.durationMs).toBe(1600)
		expect(clickShapes(page.timing)).toEqual([shapeNamed(page, "Trigger").id])
	})

	it("keeps a page's master shapes hidden", async () => {
		const hiding = odpBytes({
			...ODP_DECK,
			automatic: (ODP_DECK.automatic ?? "").replace(
				'presentation:background-visible="true"',
				'presentation:background-visible="true" presentation:background-objects-visible="false"'
			)
		})
		const from = await driveSession(hiding, "odp")
		const to = await driveSession(odpDeck(), "odp")
		const [intro, middle] = from.session.deck.slides as [SlideRef, SlideRef]
		const slides = await copied(from, [intro, middle])

		expect(slides.map(slide => slide.portable?.showMasterShapes)).toEqual([false, undefined])

		await pasted(to, slides, 0)

		const back = await openOdpDeck(await saved(to))

		expect([0, 1, 2, 3, 4].map(index => slideAt(back, index).showMasterShapes)).toEqual([true, false, true, true, true])
	})

	it("refuses a page whose transition plays a sound of its package", async () => {
		const from = await driveSession(timedDeck('<anim:audio xlink:href="Media/chime.wav"/>'), "odp")

		expect(await clipSlides(from.context, [from.session.deck.slides[3] as SlideRef])).toEqual({ ok: false, refusal: "unsupported" })
	})

	it("points a jump to a page pasted with it at that page's copy, any other at the next page", async () => {
		const from = await driveSession(odpDeck(), "odp")
		const [, middle, end] = from.session.deck.slides as [SlideRef, SlideRef, SlideRef]

		// Alone: the page it jumps to is not in this deck.
		const alone = await driveSession(odpDeck(), "odp")

		await pasted(alone, await copied(from, [middle]), 0)

		const lone = slideAt(await openOdpDeck(await saved(alone)), 1)

		expect(shapeNamed(lone, "Jump").actions?.click).toEqual({ kind: "internal", jump: "next" })

		// With it: the jump lands on its copy, in the shape's action and the text's link.
		const both = await driveSession(odpDeck(), "odp")

		await pasted(both, await copied(from, [middle, end]), 0)

		const pasted0 = both.session.deck.slides[1] as SlideRef
		const pasted1 = both.session.deck.slides[2] as SlideRef
		const node = both.session.deck.nodes.get(pasted0) as SlideNode
		const runs = (shapeNamed(node, "Title2").text?.paragraphs ?? []).flatMap(paragraph => paragraph.runs)

		expect(shapeNamed(node, "Jump").actions?.click).toEqual({ kind: "slide", slide: pasted1 })
		expect(runs.flatMap(run => (run.kind === "r" && run.rPr.hlinkClick !== undefined ? [run.rPr.hlinkClick] : []))).toEqual([
			{ kind: "slide", slide: pasted1 }
		])

		const back = await openOdpDeck(await saved(both))
		const page = slideAt(back, 1)

		expect(shapeNamed(page, "Jump").actions?.click).toEqual({ kind: "slide", slide: back.deck.slides[2] })
		expect(plainText(shapeNamed(slideAt(back, 2), "Title3"))).toBe("The end")
	})

	it("refuses a page past the depth it walks rather than keep its source references", () => {
		let shape = { kind: "sp", id: 2, name: "Leaf", src: { format: "odp" } } as unknown as ShapeNode

		for (let k = 0; k < 600; k++) shape = { kind: "grpSp", id: 3 + k, name: "Group", children: [shape] } as unknown as ShapeNode

		const node = { ref: 1, kind: "slide", shapes: [shape], hidden: false } as unknown as SlideNode

		expect(portableSlide(node, new Map(), [])).toMatchObject({ kind: "refused", reason: "tooDeep" })
	})
})
