import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { ZipChanges } from "../core/opc/index"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { emitPptx } from "../core/pptx/write/emit"
import { spliceSnapshot } from "../core/pptx/write/splice"
import { FinalPackage, verifyFinal } from "../core/pptx/write/verify"
import type { Paragraph, SlideRef, Xfrm } from "../core/presentation/model"
import { reopened } from "./modelVsFile"
import { NS, R, buildPptx, body, para, sp, tree, xfrm } from "./pptxFixtures"
import {
	Changes,
	differingParts,
	danglingReferences,
	openDeck,
	partsOf,
	rebaseSession,
	saveEdits,
	slideNode as slideNodeAt,
	text
} from "./pptxWriteFixtures"
import { driveSession } from "./odpWriteDrive"
import { P14, SECTION_EXT, editDeck, editHarness } from "./presentationEditFixtures"
import { image } from "./presentationObjectsFixtures"

// Referential integrity of the splice writer across slide copies, removals and rebases: what a removal takes is
// judged against every part that stays (copies included), gate 2 refuses a package where a relationship or a markup
// relationship id names nothing, and a save's rebase indexes the slides the save added.

const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77,
	0x53, 0xde, 0, 0, 0, 12, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0, 0, 3, 1, 1, 0, 0x18, 0xdd, 0x8d, 0xb0, 0, 0, 0,
	0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
])
const PIC =
	'<p:pic><p:nvPicPr><p:cNvPr id="4" name="Picture 3"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId5"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="10" y="10"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'

function pictureDeck(): Uint8Array {
	return buildPptx({
		slides: [
			{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("One"))) },
			{
				shapes: sp(2, "Title 1", 'type="title"', "", body(para("Two"))) + PIC,
				rels: [["rId5", "image", "../media/image1.png"]],
				notes: para("Notes two")
			}
		],
		defaults: '<Default Extension="png" ContentType="image/png"/>',
		parts: { "ppt/media/image1.png": { data: PNG } }
	})
}

const EDIT = { emit: emitPptx } as never

describe("pptx writer referential integrity", () => {
	it("keeps a copy's picture and notes when its original is deleted in the same save", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const second = await h.slide(1)

		expect(await h.command({ family: "slide", kind: "duplicate", slide: second.ref })).toMatchObject({ ok: true })
		expect(await h.command({ family: "slide", kind: "delete", slides: [second.ref] })).toMatchObject({ ok: true })

		const bytes = await saveEdits(h, 1)
		const parts = await partsOf(bytes)
		const copy = h.session.deck.nodes.get(h.session.deck.slides[1] ?? (0 as SlideRef))

		expect(parts.has("ppt/media/image1.png")).toBe(true)
		expect(parts.has("ppt/slides/slide2.xml")).toBe(false)
		expect(await danglingReferences(bytes)).toEqual([])

		const copyPart = copy?.part.slice(1) ?? ""
		const rels = text(parts.get(copyPart.replace("slides/", "slides/_rels/") + ".rels"))

		expect(text(parts.get(copyPart))).toContain('r:embed="rId5"')
		expect(rels).toMatch(/Id="rId5"[^>]*Target="..\/media\/image1.png"/u)
		expect(rels).toContain("notesSlide")

		const back = await openDeck(bytes)

		await back.parts.parseAll()

		const notes = back.deck.nodes.get(back.deck.nodes.get(back.deck.slides[1] ?? (0 as SlideRef))?.notes ?? (0 as SlideRef))

		expect(JSON.stringify(notes?.shapes)).toContain("Notes two")
	})

	it("writes a duplicate's notes slide under the name the model gave it, with the notes' edits", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const second = await h.slide(1)

		expect(await h.command({ family: "slide", kind: "duplicate", slide: second.ref })).toMatchObject({ ok: true })

		const copyRef = h.session.deck.slides[2] ?? (0 as SlideRef)
		const copy = h.session.deck.nodes.get(copyRef)
		const notes = h.session.deck.nodes.get(copy?.notes ?? (0 as SlideRef))

		// The notes family has no ops yet: the copy's notes node edited as one would edit it.
		const paragraph = notes?.shapes.flatMap(shape => shape.text?.paragraphs ?? []).find(item => item.runs.some(run => run.kind === "r"))

		if (paragraph === undefined) throw new Error("no notes run")

		;(paragraph as { runs: Paragraph["runs"] }).runs = paragraph.runs.map(run =>
			run.kind === "r" ? { ...run, text: "Copy notes" } : run
		)

		const bytes = await saveEdits(h, 1)
		const parts = await partsOf(bytes)

		expect(notes).toBeDefined()
		expect(parts.has(notes?.part.slice(1) ?? "")).toBe(true)
		expect(text(parts.get(notes?.part.slice(1) ?? ""))).toContain("Copy notes")
		expect(text(parts.get(h.session.deck.nodes.get(second.notes ?? (0 as SlideRef))?.part.slice(1) ?? ""))).toContain("Notes two")
	})

	describe("gate 2", () => {
		async function snapshotOf(bytes: Uint8Array) {
			const opened = await openDeck(bytes)
			const node = await opened.parts.slide(opened.deck.slides[1] ?? (0 as SlideRef))
			const shape = node.shapes.find(candidate => candidate.xfrm !== undefined)

			if (shape?.xfrm === undefined) throw new Error("no shape")

			shape.xfrm = { ...shape.xfrm, x: shape.xfrm.x + 9525 }

			const snapshot = await spliceSnapshot({
				deck: opened.deck,
				source: opened.source,
				changes: new Changes().shape(node.part, shape.id, { kind: "xfrm" }).build(),
				revision: 1
			})

			if (snapshot.kind !== "snapshot") throw new Error(JSON.stringify(snapshot))

			return { opened, snapshot }
		}

		it("refuses a written part whose markup names a relationship it does not have", async () => {
			const { opened, snapshot } = await snapshotOf(pictureDeck())
			const rels = text((await partsOf(pictureDeck())).get("ppt/slides/_rels/slide2.xml.rels")).replace(
				/<Relationship Id="rId5"[^>]*\/>/u,
				""
			)
			const changes: ZipChanges = {
				...snapshot.changes,
				replace: [...(snapshot.changes.replace ?? []), { name: "ppt/slides/_rels/slide2.xml.rels", bytes: strToU8(rels) }]
			}

			expect(await verifyFinal(new FinalPackage(opened.source.package, snapshot.changes), snapshot.expectation)).toBeUndefined()
			expect(await verifyFinal(new FinalPackage(opened.source.package, changes), snapshot.expectation)).toMatchObject({
				kind: "refused",
				reason: "proofFailed",
				detail: expect.stringContaining("rId5") as unknown
			})
		})

		it("refuses a relationship of an unchanged part to a part the save removes", async () => {
			const { opened, snapshot } = await snapshotOf(pictureDeck())
			const changes: ZipChanges = { ...snapshot.changes, remove: [...(snapshot.changes.remove ?? []), "ppt/media/image1.png"] }

			expect(await verifyFinal(new FinalPackage(opened.source.package, changes), snapshot.expectation)).toMatchObject({
				kind: "refused",
				reason: "proofFailed",
				detail: expect.stringContaining("ppt/media/image1.png") as unknown
			})
		})

		it("accepts a link to a slide the package lacks, as the model has it", async () => {
			const linked = sp(3, "Linked", undefined, xfrm(0, 0, 9, 9), body(para("Gone"))).replace(
				'name="Linked"/>',
				'name="Linked"><a:hlinkClick r:id="rId13" action="ppaction://hlinksldjump"/></p:cNvPr>'
			)
			const { opened, snapshot } = await snapshotOf(
				buildPptx({
					slides: [
						{ shapes: sp(2, "One", undefined, xfrm(0, 0, 9, 9), body(para("One"))) },
						{
							shapes: sp(2, "Two", undefined, xfrm(0, 0, 9, 9), body(para("Two"))) + linked,
							rels: [["rId13", "slide", "slide9.xml"]]
						}
					]
				})
			)

			expect(slideNodeAt(opened, 1).shapes[1]?.actions?.click?.kind).not.toBe("slide")
			expect(await verifyFinal(new FinalPackage(opened.source.package, snapshot.changes), snapshot.expectation)).toBeUndefined()
		})

		it("refuses a diagram whose data the written slide names by an id it never had", async () => {
			const diagram =
				'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="Diagram"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="9" cy="9"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram"><dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="rId6" r:lo="rId6" r:qs="rId6" r:cs="rId6"/></a:graphicData></a:graphic></p:graphicFrame>'
			const { opened, snapshot } = await snapshotOf(
				buildPptx({
					slides: [
						{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("One"))) },
						{
							shapes: sp(2, "Title 1", 'type="title"', "", body(para("Two"))) + diagram,
							rels: [["rId6", "diagramData", "../diagrams/data1.xml"]]
						}
					],
					parts: {
						"ppt/diagrams/data1.xml": {
							data: strToU8('<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"/>')
						}
					}
				})
			)
			const name = "ppt/slides/slide2.xml"
			const written = new FinalPackage(opened.source.package, snapshot.changes)
			const markup = strFromU8(await written.read(name))
			const renamed = markup.replace('r:dm="rId6"', 'r:dm="rId99"')
			const changes: ZipChanges = { ...snapshot.changes, replace: [{ name, bytes: strToU8(renamed) }] }

			expect(renamed).not.toBe(markup)
			expect(await verifyFinal(written, snapshot.expectation)).toBeUndefined()
			expect(await verifyFinal(new FinalPackage(opened.source.package, changes), snapshot.expectation)).toMatchObject({
				kind: "refused",
				reason: "proofFailed",
				detail: expect.stringContaining("diagram") as unknown
			})
		})

		it("lets through a relationship id the source part already lacked", async () => {
			const files = unzipSync(pictureDeck())

			files["ppt/slides/slide2.xml"] = strToU8(
				strFromU8(files["ppt/slides/slide2.xml"] ?? new Uint8Array()).replace('r:embed="rId5"', 'r:embed="rId9"')
			)

			const { opened, snapshot } = await snapshotOf(zipSync(files))

			expect(await verifyFinal(new FinalPackage(opened.source.package, snapshot.changes), snapshot.expectation)).toBeUndefined()
		})
	})

	it("keeps the extension lists of the slide-list entries and sections a slide delete rewrites", async () => {
		const files = unzipSync(
			buildPptx({
				slides: [0, 1, 2].map(k => ({ shapes: sp(2, "T", 'type="title"', "", body(para(`S${String(k)}`))) })),
				presentation: `<p:extLst><p:ext uri="${SECTION_EXT}"><p14:sectionLst ${P14}><p14:section name="A" id="{11111111-1111-1111-1111-111111111111}"><p14:sldIdLst><p14:sldId id="256"/><p14:sldId id="257"/><p14:sldId id="258"/></p14:sldIdLst><p14:extLst><p14:ext uri="{SECTION-EXT}"/></p14:extLst></p14:section></p14:sectionLst></p:ext></p:extLst>`
			})
		)

		files["ppt/presentation.xml"] = strToU8(
			strFromU8(files["ppt/presentation.xml"] ?? new Uint8Array()).replace(
				'<p:sldId id="256" r:id="rId101"/>',
				'<p:sldId id="256" r:id="rId101"><p:extLst><p:ext uri="{SLDID-EXT}"/></p:extLst></p:sldId>'
			)
		)

		const h = await editHarness(zipSync(files), EDIT)

		await h.slide(2)
		expect(await h.command({ family: "slide", kind: "delete", slides: [h.session.deck.slides[2] ?? (0 as SlideRef)] })).toMatchObject({
			ok: true
		})

		const out = text((await partsOf(await saveEdits(h, 1))).get("ppt/presentation.xml"))

		expect(out).toContain("{SLDID-EXT}")
		expect(out).toContain("{SECTION-EXT}")
		expect(out).not.toContain('<p14:sldId id="258"/>')
	})

	for (const how of ["add", "duplicate"] as const) {
		it(`indexes a slide ${how === "add" ? "added" : "duplicated"} by a save, so an edit of it after the rebase saves`, async () => {
			const h = await editHarness(pictureDeck(), EDIT)
			const deck = h.session.deck
			const second = await h.slide(1)
			const op =
				how === "add"
					? ({ family: "slide", kind: "add", at: 2, layout: deck.layouts[0] ?? (0 as SlideRef) } as const)
					: ({ family: "slide", kind: "duplicate", slide: second.ref } as const)

			expect(await h.command(op)).toMatchObject({ ok: true })

			const ref = deck.slides[2] ?? (0 as SlideRef)
			const part = deck.nodes.get(ref)?.part ?? ""
			const first = await saveEdits(h, 1)
			const parts = pptxParts(deck)

			await rebaseSession(h, pictureDeck(), first)

			const savedList = text((await partsOf(first)).get("ppt/presentation.xml"))
			const id = Number(/<p:sldId id="(\d+)"[^>]*\/>\s*<\/p:sldIdLst>/u.exec(savedList)?.[1])

			expect(parts?.refOf(part)).toBe(ref)
			expect(parts?.partOf(ref)).toBe(part)
			expect(parts?.slideId(ref)).toBe(id)

			// A duplicate's refs move into its saved part (a later edit splices it).
			if (how === "duplicate") {
				const picture = deck.nodes.get(ref)?.shapes.find(shape => shape.kind === "pic")

				expect(picture?.src).toMatchObject({ part, epoch: 1 })
			}

			expect(await h.command({ family: "slide", kind: "hide", slides: [ref], hidden: true })).toMatchObject({ ok: true })

			const shape = deck.nodes.get(ref)?.shapes[0]
			const xfrm: Xfrm = { x: 5, y: 6, cx: 700000, cy: 800000, rot: 0, flipH: false, flipV: false }

			expect(await h.command({ family: "shape", kind: "setXfrm", target: { slide: ref, id: shape?.id ?? 0 }, xfrm })).toMatchObject({
				ok: true
			})

			const again = await saveEdits(h, 2)

			expect(await differingParts(first, again)).toEqual([part.slice(1)])

			const back = await openDeck(again)
			const node = await back.parts.slide(back.deck.slides[2] ?? (0 as SlideRef))

			expect(node.hidden).toBe(true)
			expect(node.shapes[0]?.xfrm).toMatchObject({ x: 5, y: 6 })
		})
	}

	it("binds a duplicate's shapes to their own elements when one is deleted from the original in the same save", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const first = deck.slides[0] ?? (0 as SlideRef)

		expect(await d.command({ family: "slide", kind: "duplicate", slide: first })).toMatchObject({ ok: true })

		const copy = deck.slides[1] ?? (0 as SlideRef)

		expect(await d.command({ family: "shape", kind: "delete", slide: first, shapes: [4] })).toMatchObject({ ok: true })
		expect((await d.save()).result.kind).toBe("written")

		const document = pptxParts(deck)?.document(deck.nodes.get(copy)?.part ?? "")

		for (const shape of deck.nodes.get(copy)?.shapes ?? []) {
			const src = shape.src

			if (src?.format !== "pptx" || document === undefined) throw new Error("no source")

			expect({ epoch: src.epoch, id: /<p:cNvPr id="(\d+)"/u.exec(text(document.raw(src.node)))?.[1] }).toEqual({
				epoch: 1,
				id: String(shape.id)
			})
		}

		expect(await d.command({ family: "slide", kind: "hide", slides: [copy], hidden: true })).toMatchObject({ ok: true })
		expect(await d.command({ family: "shape", kind: "delete", slide: copy, shapes: [4] })).toMatchObject({ ok: true })

		const next = await d.save()

		expect(next.result.kind).toBe("written")
		expect(deck.nodes.get(copy)?.hidden).toBe(true)

		const saved = text((await partsOf(next.bytes ?? new Uint8Array())).get(deck.nodes.get(copy)?.part.slice(1) ?? ""))

		expect(saved).toMatch(/name="Box C"(?:(?!<\/p:sp>).)*prst="rect"/su)
		expect(saved).not.toContain('name="Box B"')
	})

	it("restores a slide deleted by a save with its notes and the picture the save removed", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const second = await h.slide(1)

		expect(await h.command({ family: "slide", kind: "delete", slides: [second.ref] })).toMatchObject({ ok: true })

		const first = await saveEdits(h, 1)

		expect((await partsOf(first)).has("ppt/media/image1.png")).toBe(false)

		await rebaseSession(h, pictureDeck(), first)
		expect(await h.undo()).toMatchObject({ ok: true })

		const again = await saveEdits(h, 2)

		expect(await danglingReferences(again)).toEqual([])

		const back = await openDeck(again)
		const restored = slideNodeAt(back, 1)
		const notes = back.deck.nodes.get(restored.notes ?? (0 as SlideRef))

		expect(back.deck.slides).toHaveLength(2)
		expect(restored.shapes.find(shape => shape.kind === "pic")).toBeDefined()
		expect((await partsOf(again)).has("ppt/media/image1.png")).toBe(true)
		expect(JSON.stringify(notes?.shapes)).toContain("Notes two")
	})

	it("drops a removed slide from the index on rebase", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const second = await h.slide(1)
		const part = second.part

		expect(await h.command({ family: "slide", kind: "delete", slides: [second.ref] })).toMatchObject({ ok: true })

		const saved = await saveEdits(h, 1)

		await rebaseSession(h, pictureDeck(), saved)

		expect(pptxParts(h.session.deck)?.refOf(part)).toBeUndefined()
		expect(pptxParts(h.session.deck)?.slideId(second.ref)).toBeUndefined()
	})
})

// Two slides, the first `slide`, its relationships `rels` and its own `parts`, duplicated and saved through a session.
type Rels = readonly (readonly [string, string, string])[]
const NOTES_TEXT = para("Notes one")
const relsPart = (rels: Rels): { readonly data: string } => ({
	data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels
		.map(([id, type, target]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`)
		.join("")}</Relationships>`
})
const deckOf = (shapes: string, rels: Rels, parts: Parameters<typeof buildPptx>[0]["parts"] = {}): Uint8Array =>
	buildPptx({
		slides: [
			{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("One"))) + shapes, rels, notes: NOTES_TEXT },
			{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Two"))) }
		],
		defaults: '<Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>',
		parts
	})
const targetsOf = (parts: Map<string, Uint8Array>, part: string): string[] =>
	[...text(parts.get(part.replace(/([^/]+)$/u, "_rels/$1.rels"))).matchAll(/ Id="([^"]*)"[^>]* Target="([^"]*)"/gu)]
		.map(match => `${match[1] ?? ""} ${match[2] ?? ""}`)
		.sort()

async function duplicated(bytes: Uint8Array, deleteOriginal = false) {
	const d = await reopened(bytes, "pptx")
	const slide = d.session.deck.slides[0] as SlideRef

	expect(await d.command({ family: "slide", kind: "duplicate", slide })).toMatchObject({ ok: true })

	const copy = d.session.deck.nodes.get(d.session.deck.slides[1] as SlideRef)

	if (deleteOriginal) expect(await d.command({ family: "slide", kind: "delete", slides: [slide] })).toMatchObject({ ok: true })

	const saved = await d.save()

	expect(saved.result).toMatchObject({ kind: "written" })

	return { d, copy: copy?.part.slice(1) ?? "", parts: await partsOf(saved.bytes as Uint8Array), bytes: saved.bytes as Uint8Array }
}

describe("a slide that links to itself duplicated", () => {
	const JUMP = '<a:hlinkClick r:id="rId7" action="ppaction://hlinksldjump"/>'
	const linked =
		`<p:sp><p:nvSpPr><p:cNvPr id="5" name="Tab">${JUMP}</p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/>` +
		`<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-GB">${JUMP}</a:rPr><a:t>One</a:t></a:r></a:p></p:txBody></p:sp>`
	const deck = (parts?: Parameters<typeof buildPptx>[0]["parts"]): Uint8Array => deckOf(linked, [["rId7", "slide", "slide1.xml"]], parts)
	const notesOf = (parts: Map<string, Uint8Array>, slide: string): string =>
		`ppt/notesSlides/${/notesSlides\/([^" ]+)/u.exec(targetsOf(parts, slide).join(" "))?.[1] ?? ""}`

	it("links to the original, its notes slide to the copy", async () => {
		const { copy, parts, bytes } = await duplicated(deck())

		expect(targetsOf(parts, copy)).toContain("rId7 slide1.xml")
		expect(targetsOf(parts, notesOf(parts, copy))).toContain(`rId2 ../slides/${copy.split("/").at(-1) ?? ""}`)
		expect(targetsOf(parts, "ppt/notesSlides/notesSlide1.xml")).toContain("rId2 ../slides/slide1.xml")
		expect(await danglingReferences(bytes)).toEqual([])

		const back = await openDeck(bytes)
		const again = slideNodeAt(back, 1)

		expect(again.shapes.at(-1)?.actions?.click).toEqual({
			kind: "slide",
			slide: back.deck.slides[0]
		})
	})

	it("saves with the original deleted in the same save", async () => {
		const { copy, parts, bytes } = await duplicated(deck(), true)

		expect(parts.has("ppt/slides/slide1.xml")).toBe(false)
		expect(targetsOf(parts, copy).join()).not.toContain("slide1.xml")
		expect(await danglingReferences(bytes)).toEqual([])
	})

	// PowerPoint gives a link of the notes to their own slide the relationship back to it.
	for (const id of ["rId2", "rId7"])
		it(`notes text that links to its slide by ${id} links to the original, the notes slide to the copy`, async () => {
			const notes = `<p:notes ${NS}>${tree(
				sp(
					3,
					"Notes Placeholder 2",
					'type="body" idx="1"',
					"",
					body(
						`<a:p><a:r><a:rPr lang="en-GB"><a:hlinkClick r:id="${id}" action="ppaction://hlinksldjump"/></a:rPr><a:t>Back</a:t></a:r></a:p>`
					)
				)
			)}</p:notes>`
			const parts = {
				"ppt/notesSlides/notesSlide1.xml": { data: notes },
				"ppt/notesSlides/_rels/notesSlide1.xml.rels": relsPart([
					["rId1", "notesMaster", "../notesMasters/notesMaster1.xml"],
					["rId2", "slide", "../slides/slide1.xml"],
					...(id === "rId2" ? [] : ([[id, "slide", "../slides/slide1.xml"]] as const))
				])
			}
			const made = await duplicated(deck(parts))
			const slides = targetsOf(made.parts, notesOf(made.parts, made.copy)).filter(each => each.includes("../slides/"))

			expect(slides).toHaveLength(2)
			expect(slides).toContain(`${id} ../slides/slide1.xml`)
			expect(slides.join()).toContain(made.copy.split("/").at(-1))
			expect(await danglingReferences(made.bytes)).toEqual([])
			expect(await danglingReferences((await duplicated(deck(parts), true)).bytes)).toEqual([])
		})
})

describe("a duplicated slide whose parts relate one another", () => {
	const VML = "ppt/drawings/vmlDrawing"
	const vml = (n: number, rels: Rels): Readonly<Record<string, { readonly data: string }>> => ({
		[`${VML}${String(n)}.vml`]: { data: "<xml/>" },
		[`ppt/drawings/_rels/vmlDrawing${String(n)}.vml.rels`]: relsPart(rels)
	})
	const drawings = (parts: Map<string, Uint8Array>): string[] => [...parts.keys()].filter(name => name.startsWith(VML)).sort()

	it("copies each part of a cycle once, the cycle kept", async () => {
		const own = await duplicated(
			deckOf("", [["rId7", "vmlDrawing", "../drawings/vmlDrawing1.vml"]], vml(1, [["rId1", "vmlDrawing", "vmlDrawing1.vml"]]))
		)

		expect(drawings(own.parts)).toEqual([`${VML}1.vml`, `${VML}2.vml`])
		expect(targetsOf(own.parts, `${VML}2.vml`)).toEqual(["rId1 vmlDrawing2.vml"])

		const pair = await duplicated(
			deckOf("", [["rId7", "vmlDrawing", "../drawings/vmlDrawing1.vml"]], {
				...vml(1, [["rId1", "vmlDrawing", "vmlDrawing2.vml"]]),
				...vml(2, [["rId1", "vmlDrawing", "vmlDrawing1.vml"]])
			})
		)

		expect(drawings(pair.parts)).toHaveLength(4)
		expect(targetsOf(pair.parts, `${VML}3.vml`)).toEqual(["rId1 vmlDrawing4.vml"])
		expect(targetsOf(pair.parts, `${VML}4.vml`)).toEqual(["rId1 vmlDrawing3.vml"])
	})

	it("copies a part several of one relationship's parts relate once, and one per relationship of the slide", async () => {
		const layers = 12
		const parts = Object.assign(
			{},
			...Array.from({ length: layers }, (_, k) =>
				vml(
					k + 1,
					k + 1 === layers
						? []
						: [
								["rId1", "vmlDrawing", `vmlDrawing${String(k + 2)}.vml`],
								["rId2", "vmlDrawing", `vmlDrawing${String(k + 2)}.vml`]
							]
				)
			)
		) as Readonly<Record<string, { readonly data: string }>>
		const { parts: written } = await duplicated(
			deckOf(
				"",
				[
					["rId7", "vmlDrawing", "../drawings/vmlDrawing1.vml"],
					["rId8", "vmlDrawing", "../drawings/vmlDrawing1.vml"]
				],
				parts
			)
		)

		expect(drawings(written)).toHaveLength(3 * layers)
	})

	it("leaves out a copied chart of a cycle when the copy's frame is gone", async () => {
		const C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
		const frame =
			'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="6" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="1" y="1"/><a:ext cx="9" cy="9"/></p:xfrm>' +
			`<a:graphic><a:graphicData uri="${C}"><c:chart xmlns:c="${C}" r:id="rId7"/></a:graphicData></a:graphic></p:graphicFrame>`
		const d = await reopened(
			deckOf(frame, [["rId7", "chart", "../charts/chart1.xml"]], {
				"ppt/charts/chart1.xml": {
					data: `<c:chartSpace xmlns:c="${C}"><c:chart><c:plotArea/></c:chart></c:chartSpace>`,
					type: "application/vnd.openxmlformats-officedocument.drawingml.chart+xml"
				},
				"ppt/charts/_rels/chart1.xml.rels": relsPart([["rId1", "chartUserShapes", "../drawings/drawing1.xml"]]),
				"ppt/drawings/drawing1.xml": { data: "<x/>", type: "application/xml" },
				"ppt/drawings/_rels/drawing1.xml.rels": relsPart([["rId1", "chart", "../charts/chart1.xml"]])
			}),
			"pptx"
		)

		expect(await d.command({ family: "slide", kind: "duplicate", slide: d.session.deck.slides[0] as SlideRef })).toMatchObject({
			ok: true
		})
		expect(
			await d.command({ family: "shape", kind: "delete", slide: d.session.deck.slides[1] as SlideRef, shapes: [6] })
		).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })
		expect(
			[...(await partsOf(saved.bytes as Uint8Array)).keys()].filter(name => /charts\/chart|drawings\/drawing/u.test(name)).sort()
		).toEqual(["ppt/charts/chart1.xml", "ppt/drawings/drawing1.xml"])
	})
})

// Bounded input only: a counter that never ends would hang the worker, so the ids are looked at one by one.
describe("relationship ids past the safe integers", () => {
	it("gives new pictures of the slide ids of their own", async () => {
		const huge: Rels = [
			["rId9007199254740992", "slide", "slide2.xml"],
			["rId99999999999999999999", "slide", "slide2.xml"]
		]
		const d = await reopened(deckOf("", huge), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		for (const [width, height] of [
			[2, 1],
			[3, 1]
		] as const) {
			const shape = {
				id: 0,
				kind: "pic",
				name: "Picture",
				hidden: false,
				xfrm: { x: 0, y: 0, cx: 100, cy: 100, rot: 0, flipH: false, flipV: false }
			} as const

			expect(await d.command({ family: "picture", kind: "insert", slide, shape, image: image(width, height) })).toMatchObject({
				ok: true
			})
		}

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		const ids = targetsOf(await partsOf(saved.bytes as Uint8Array), "ppt/slides/slide1.xml").map(each => each.split(" ")[0])

		expect(ids).toEqual(expect.arrayContaining(huge.map(([id]) => id)))
		expect(new Set(ids).size).toBe(6)
		expect(ids).toHaveLength(6)
	})
})
