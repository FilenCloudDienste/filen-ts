import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { importSlidesOp } from "../core/presentation/edit/clip"
import type { ImportedDesign, ImportedSlide } from "../core/presentation/edit/ops"
import type { SlideNode, SlideRef } from "../core/presentation/model"
import { clip, clipSlides } from "../dom/presentation/engine/clip"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { danglingReferences, openDeck } from "./pptxWriteFixtures"

// Slides pasted into another deck with their source formatting (PowerPoint's "Keep Source Formatting"): their master,
// its layouts and theme come with them as the deck's own, a second paste of the same master takes the one the first
// brought, and undo, redo and the saves between keep the package whole.

type Drive = Awaited<ReturnType<typeof driveSession>>

const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77,
	0x53, 0xde, 0, 0, 0, 12, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0, 0, 3, 1, 1, 0, 0x18, 0xdd, 0x8d, 0xb0, 0, 0, 0,
	0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
])
const LOGO =
	'<p:pic><p:nvPicPr><p:cNvPr id="40" name="Logo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId50"/>' +
	'<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100000" cy="100000"/></a:xfrm>' +
	'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'

// A deck whose master shows a picture of its own and is named "Source Theme", its second slide on its first layout.
function source(): Uint8Array {
	const files = unzipSync(
		buildPptx({
			slides: [
				{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("First"))) },
				{
					shapes:
						sp(2, "Title 1", 'type="title"', "", body(para("Kept"))) +
						sp(3, "Content Placeholder 2", 'idx="1"', "", body(para("Point")))
				}
			],
			defaults: '<Default Extension="png" ContentType="image/png"/>'
		})
	)
	const master = strFromU8(files["ppt/slideMasters/slideMaster1.xml"] as Uint8Array)
	const rels = strFromU8(files["ppt/slideMasters/_rels/slideMaster1.xml.rels"] as Uint8Array)

	files["ppt/slideMasters/slideMaster1.xml"] = strToU8(
		master.replace('name="Office Theme"', 'name="Source Theme"').replace("</p:spTree>", `${LOGO}</p:spTree>`)
	)
	files["ppt/slideMasters/_rels/slideMaster1.xml.rels"] = strToU8(
		rels.replace(
			"</Relationships>",
			'<Relationship Id="rId50" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo1.png"/></Relationships>'
		)
	)
	files["ppt/media/logo1.png"] = PNG

	return zipSync(files)
}

function destination(): Uint8Array {
	return buildPptx({
		slides: [{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Destination"))) }],
		layouts: [{ name: "Title Only", type: "titleOnly", shapes: sp(2, "Title 1", 'type="title"') }]
	})
}

async function saved(d: Drive): Promise<Uint8Array> {
	const out = await d.save()

	if (out.result.kind !== "written" || out.bytes === undefined) throw new Error(`save: ${JSON.stringify(out)}`)

	return out.bytes
}

function named(bytes: Uint8Array, pattern: RegExp): string[] {
	return Object.keys(unzipSync(bytes))
		.filter(name => pattern.test(name))
		.sort()
}

function masterOf(d: Drive, slide: SlideRef): SlideNode | undefined {
	const deck = d.session.deck
	const layout = deck.nodes.get(deck.nodes.get(slide)?.parent as SlideRef)

	return layout?.parent === undefined ? undefined : deck.nodes.get(layout.parent)
}

async function copied(
	from: Drive,
	slides: readonly SlideRef[]
): Promise<{ readonly slides: readonly ImportedSlide[]; readonly designs: readonly ImportedDesign[] }> {
	const result = await clipSlides(from.context, slides, true)

	if (!result.ok) throw new Error(`clipSlides: ${result.refusal}`)

	return { slides: result.slides, designs: result.designs ?? [] }
}

async function pasted(to: Drive, made: Awaited<ReturnType<typeof copied>>, after: number): Promise<void> {
	const op = importSlidesOp(made.slides, to.session.deck.slides, after, made.designs)

	if (typeof op === "string") throw new Error(op)

	expect(await to.command(op)).toMatchObject({ ok: true })
}

describe("presentation clipboard: slides with their source formatting", () => {
	it("brings the slides' master, its layouts, theme and pictures, once, through undo, redo and saves", async () => {
		const from = await driveSession(source(), "pptx")
		const to = await driveSession(destination(), "pptx")
		const [, second] = from.session.deck.slides as [SlideRef, SlideRef]

		await viewCapability.render(from.context, [second])

		const made = await copied(from, [second])

		expect(made.designs).toHaveLength(1)
		expect(made.designs[0]?.layouts).toHaveLength(2)
		expect(made.slides[0]?.design?.master).toBe(made.designs[0]?.master)

		await pasted(to, made, 0)

		const deck = to.session.deck
		const pastedRef = deck.slides[1] as SlideRef
		const master = masterOf(to, pastedRef)

		expect(deck.masters).toHaveLength(2)
		expect(deck.layouts).toHaveLength(3)
		expect(master?.ref).toBe(deck.masters[1])
		expect(master?.name).toBe("Source Theme")
		expect(deck.nodes.get(deck.nodes.get(pastedRef)?.parent as SlideRef)?.name).toBe("Title and Content")
		expect(master?.shapes.some(shape => shape.name === "Logo")).toBe(true)
		// The destination's own slide stays on its master.
		expect(masterOf(to, deck.slides[0] as SlideRef)?.ref).toBe(deck.masters[0])

		await viewCapability.render(to.context, [pastedRef])

		// The same master again: the one the first paste brought.
		await pasted(to, made, 1)

		expect(deck.masters).toHaveLength(2)
		expect(masterOf(to, deck.slides[2] as SlideRef)?.ref).toBe(deck.masters[1])

		const bytes = await saved(to)
		const presentation = strFromU8(unzipSync(bytes)["ppt/presentation.xml"] as Uint8Array)
		const ids = [...presentation.matchAll(/<p:sldMasterId id="(\d+)"/gu)].map(match => match[1])

		expect(await danglingReferences(bytes)).toEqual([])
		expect(named(bytes, /^ppt\/slideMasters\/slideMaster\d+\.xml$/u)).toHaveLength(2)
		expect(named(bytes, /^ppt\/slideLayouts\/slideLayout\d+\.xml$/u)).toHaveLength(3)
		expect(named(bytes, /^ppt\/theme\/theme\d+\.xml$/u)).toHaveLength(2)
		expect(named(bytes, /^ppt\/media\/logo\d+\.png$/u)).toHaveLength(1)
		expect(new Set(ids).size).toBe(2)

		const back = await openDeck(bytes)

		expect(back.deck.slides).toHaveLength(3)
		expect(back.deck.masters).toHaveLength(2)

		// Both pastes undone: the master goes with them, from the deck and from the next save.
		expect(await to.undo()).toMatchObject({ ok: true })
		expect(deck.masters).toHaveLength(2)
		expect(await to.undo()).toMatchObject({ ok: true })
		expect(deck.slides).toHaveLength(1)
		expect(deck.masters).toHaveLength(1)
		expect(deck.layouts).toHaveLength(1)

		const undone = await saved(to)

		expect(await danglingReferences(undone)).toEqual([])
		expect(named(undone, /^ppt\/slideMasters\/slideMaster\d+\.xml$/u)).toHaveLength(1)
		expect((await openDeck(undone)).deck.masters).toHaveLength(1)

		// Redone after that save: the master held again under the names and refs it had.
		expect(await to.redo()).toMatchObject({ ok: true })
		expect(await to.redo()).toMatchObject({ ok: true })
		expect(deck.masters).toHaveLength(2)
		expect(masterOf(to, deck.slides[1] as SlideRef)?.ref).toBe(masterOf(to, deck.slides[2] as SlideRef)?.ref)

		const redone = await saved(to)

		expect(await danglingReferences(redone)).toEqual([])
		expect(named(redone, /^ppt\/slideMasters\/slideMaster\d+\.xml$/u)).toHaveLength(2)
		expect(named(redone, /^ppt\/media\/logo\d+\.png$/u)).toHaveLength(1)
		expect((await openDeck(redone)).deck.masters).toHaveLength(2)
	})

	it("keeps a cut's slides' master: asked of their deck by the master's ref", async () => {
		const from = await driveSession(source(), "pptx")
		const to = await driveSession(destination(), "pptx")
		const [, second] = from.session.deck.slides as [SlideRef, SlideRef]
		const result = await clip(from.context, { kind: "slides", slides: [second], cut: true })

		if (!result.ok || result.clip.kind !== "slides") throw new Error("clip")

		const foreign = result.clip.foreign ?? []
		const master = foreign[0]?.design?.master

		expect(master).toBeDefined()

		const designs = await clipSlides(from.context, [], [master as SlideRef])

		if (!designs.ok) throw new Error(designs.refusal)

		await pasted(to, { slides: foreign, designs: designs.designs ?? [] }, 0)

		expect(to.session.deck.masters).toHaveLength(2)

		// Undone and redone before any save.
		expect(await to.undo()).toMatchObject({ ok: true })
		expect(to.session.deck.masters).toHaveLength(1)
		expect(await to.redo()).toMatchObject({ ok: true })
		expect(to.session.deck.masters).toHaveLength(2)

		await viewCapability.render(to.context, [to.session.deck.slides[1] as SlideRef])

		const bytes = await saved(to)

		expect(await danglingReferences(bytes)).toEqual([])
		expect((await openDeck(bytes)).deck.masters).toHaveLength(2)
	})

	it("writes the edits made on the pasted master before the save that adds it", async () => {
		const from = await driveSession(source(), "pptx")
		const to = await driveSession(destination(), "pptx")
		const [, second] = from.session.deck.slides as [SlideRef, SlideRef]

		await viewCapability.render(from.context, [second])
		await pasted(to, await copied(from, [second]), 0)

		const master = to.session.deck.masters[1] as SlideRef
		const logo = to.session.deck.nodes.get(master)?.shapes.find(shape => shape.name === "Logo")
		const xfrm = { x: 4242, y: 4242, cx: 100000, cy: 100000, rot: 0, flipH: false, flipV: false }

		expect(await to.command({ family: "shape", kind: "setXfrm", target: { slide: master, id: logo?.id ?? -1 }, xfrm })).toMatchObject({
			ok: true
		})

		const bytes = await saved(to)
		const files = unzipSync(bytes)
		const written = named(bytes, /^ppt\/slideMasters\/slideMaster\d+\.xml$/u).map(name => strFromU8(files[name] as Uint8Array))

		expect(written.filter(markup => markup.includes('<a:off x="4242" y="4242"/>'))).toHaveLength(1)
		expect(await danglingReferences(bytes)).toEqual([])
	})

	it("writes the pasted master's layout list as the Slide Master view left it, in the save that adds it and after", async () => {
		const from = await driveSession(source(), "pptx")
		const to = await driveSession(destination(), "pptx")
		const [, second] = from.session.deck.slides as [SlideRef, SlideRef]

		await viewCapability.render(from.context, [second])
		await pasted(to, await copied(from, [second]), 0)

		const deck = to.session.deck
		const master = deck.masters[1] as SlideRef
		const used = new Set(deck.slides.map(ref => deck.nodes.get(ref)?.parent))
		const spare = deck.layouts.find(ref => deck.nodes.get(ref)?.parent === master && !used.has(ref))

		expect(spare).toBeDefined()
		expect(await to.command({ family: "slide", kind: "deleteLayout", layout: spare as SlideRef })).toMatchObject({ ok: true })
		expect(await to.command({ family: "slide", kind: "addLayout", master, name: "Added" })).toMatchObject({ ok: true })

		const uniqueIds = (bytes: Uint8Array): boolean => {
			const files = unzipSync(bytes)
			const all = Object.entries(files)
				.filter(([name]) => name === "ppt/presentation.xml" || /^ppt\/slideMasters\/[^/]+\.xml$/u.test(name))
				.flatMap(([, data]) => [...strFromU8(data).matchAll(/<p:sld(?:Master|Layout)Id id="(\d+)"/gu)].map(match => match[1]))

			return new Set(all).size === all.length
		}
		const layoutNames = async (bytes: Uint8Array): Promise<(string | undefined)[]> => {
			const back = await openDeck(bytes)

			return back.deck.layouts.map(ref => back.deck.nodes.get(ref)?.name)
		}
		const first = await saved(to)

		expect(await danglingReferences(first)).toEqual([])
		expect(named(first, /^ppt\/slideLayouts\/slideLayout\d+\.xml$/u)).toHaveLength(3)
		expect(await layoutNames(first)).toEqual(["Title Only", "Title and Content", "Added"])
		expect(uniqueIds(first)).toBe(true)

		expect(await to.command({ family: "slide", kind: "addLayout", master, name: "Later" })).toMatchObject({ ok: true })

		const again = await saved(to)

		expect(await danglingReferences(again)).toEqual([])
		expect(await layoutNames(again)).toEqual(["Title Only", "Title and Content", "Added", "Later"])
		expect(uniqueIds(again)).toBe(true)
	})

	it("refuses a paste whose slide's master the designs lack", () => {
		const slide: ImportedSlide = { parts: [], layout: {} }

		expect(importSlidesOp([slide], [], 0, [])).toBe("notFound")
	})
})
