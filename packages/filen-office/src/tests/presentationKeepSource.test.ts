import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { importSlidesOp } from "../core/presentation/edit/clip"
import type { DeckOp, ImportedDesign, ImportedSlide } from "../core/presentation/edit/ops"
import type { SlideNode, SlideRef } from "../core/presentation/model"
import { clip, clipSlides } from "../dom/presentation/engine/clip"
import { viewCapability } from "../dom/presentation/engine/view"
import { modelVsFile } from "./modelVsFile"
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
	const op = importSlidesOp(made.slides, to.session.deck.slides, after, made.designs.length === 0 ? undefined : made.designs)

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

	// A save adds the pasted master; a second paste of the same slide takes it, so what is changed on it is a change of a
	// part the package has.
	const BOX = { x: 4242, y: 4343, cx: 100_000, cy: 100_000, rot: 0, flipH: false, flipV: false }
	const EDITS: readonly (readonly [string, (to: Drive, master: SlideRef) => DeckOp, RegExp | string])[] = [
		[
			"the master",
			(to, master) => ({
				family: "shape",
				kind: "setXfrm",
				target: { slide: master, id: to.session.deck.nodes.get(master)?.shapes.find(shape => shape.name === "Logo")?.id ?? -1 },
				xfrm: BOX
			}),
			/^ppt\/slideMasters\/slideMaster2\.xml$/u
		],
		[
			"one of its layouts",
			(to, master) => {
				const layout = to.session.deck.layouts.map(ref => to.session.deck.nodes.get(ref)).find(node => node?.parent === master)

				return {
					family: "shape",
					kind: "setXfrm",
					target: { slide: layout?.ref as SlideRef, id: layout?.shapes[0]?.id ?? -1 },
					xfrm: BOX
				}
			},
			/^ppt\/slideLayouts\/slideLayout\d+\.xml$/u
		],
		["its layout list", (_, master) => ({ family: "slide", kind: "addLayout", master, name: "Added" }), "Added"],
		[
			"the deck's own master's layout list",
			to => ({ family: "slide", kind: "addLayout", master: to.session.deck.masters[0] as SlideRef, name: "Added" }),
			"Added"
		]
	]

	for (const [name, edit, where] of EDITS)
		for (const first of [false, true])
			it(`writes a change of ${name} made ${first ? "before" : "after"} a second paste of a saved master, undone and redone`, async () => {
				const from = await driveSession(source(), "pptx")
				const to = await driveSession(destination(), "pptx")
				const [, second] = from.session.deck.slides as [SlideRef, SlideRef]

				await viewCapability.render(from.context, [second])

				const made = await copied(from, [second])

				await pasted(to, made, 0)
				await saved(to)

				const master = to.session.deck.masters[1] as SlideRef
				const holds = async (): Promise<boolean> => {
					const bytes = await saved(to)
					const files = unzipSync(bytes)

					expect(await danglingReferences(bytes)).toEqual([])

					const back = await openDeck(bytes)

					expect(back.deck.slides).toHaveLength(to.session.deck.slides.length)
					expect(back.deck.masters).toHaveLength(2)

					return typeof where === "string"
						? back.deck.layouts.some(ref => back.deck.nodes.get(ref)?.name === where)
						: named(bytes, where).some(part => strFromU8(files[part] as Uint8Array).includes('<a:off x="4242" y="4343"/>'))
				}
				const change = async (): Promise<void> => {
					expect(await to.command(edit(to, master))).toMatchObject({ ok: true })
				}

				if (first) await change()

				await pasted(to, made, 1)

				if (!first) await change()

				expect(to.session.deck.masters).toHaveLength(2)
				expect(await holds()).toBe(true)
				expect(await to.undo()).toMatchObject({ ok: true })
				expect(await holds()).toBe(first)
				expect(await to.undo()).toMatchObject({ ok: true })
				expect(await holds()).toBe(false)
				expect(await to.redo()).toMatchObject({ ok: true })
				expect(await to.redo()).toMatchObject({ ok: true })
				expect(await holds()).toBe(true)
			})

	for (const [name, on] of [
		["the pasted master", (_, master) => master],
		[
			"one of its layouts",
			(to, master) => {
				const deck = to.session.deck

				return deck.layouts.find(ref => deck.nodes.get(ref)?.parent === master) as SlideRef
			}
		]
	] as readonly (readonly [string, (to: Drive, master: SlideRef) => SlideRef])[])
		for (const first of [false, true])
			it(`saves after a redo of a paste undone past a placeholder deleted from ${name}, ${first ? "saved" : "unsaved"} before`, async () => {
				const from = await driveSession(source(), "pptx")
				const to = await driveSession(destination(), "pptx")
				const [, second] = from.session.deck.slides as [SlideRef, SlideRef]

				await viewCapability.render(from.context, [second])
				await pasted(to, await copied(from, [second]), 0)

				if (first) await saved(to)

				const deck = to.session.deck
				const slide = on(to, deck.masters[1] as SlideRef)
				const names = (): (string | undefined)[] => deck.nodes.get(slide)?.shapes.map(shape => shape.name) ?? []
				const all = names()
				// The file the save makes has the node's shapes as the model does.
				const holds = async (shapes: readonly (string | undefined)[]): Promise<void> => {
					const bytes = await saved(to)
					const back = await openDeck(bytes)
					const at = (of: typeof deck): readonly SlideRef[] => [...of.masters, ...of.layouts]
					const written = back.deck.nodes.get(at(back.deck)[at(deck).indexOf(slide)] as SlideRef)

					expect(names()).toEqual(shapes)
					expect(written?.shapes.map(shape => shape.name)).toEqual(shapes)
					expect(await danglingReferences(bytes)).toEqual([])
				}

				expect(
					await to.command({ family: "shape", kind: "delete", slide, shapes: [deck.nodes.get(slide)?.shapes[0]?.id ?? -1] })
				).toMatchObject({ ok: true })
				await holds(all.slice(1))
				expect(await to.undo()).toMatchObject({ ok: true })
				expect(await to.undo()).toMatchObject({ ok: true })
				expect(await to.redo()).toMatchObject({ ok: true })
				await holds(all)
				expect(await to.redo()).toMatchObject({ ok: true })
				await holds(all.slice(1))

				// With the master's removal saved in between, it is held again from the pasted parts.
				expect(await to.undo()).toMatchObject({ ok: true })
				expect(await to.undo()).toMatchObject({ ok: true })
				await saved(to)
				expect(await to.redo()).toMatchObject({ ok: true })
				expect(await to.redo()).toMatchObject({ ok: true })
				await holds(all.slice(1))
			})

	it("writes the copy of a pasted master's layout deleted before any save, with the picture only that layout shows", async () => {
		const files = unzipSync(source())
		const named = Object.keys(files).filter(name => /^ppt\/slideLayouts\/[^/]+\.xml$/u.test(name))

		for (const name of named) {
			const rels = name.replace("slideLayouts/", "slideLayouts/_rels/") + ".rels"
			const image = name.replace(/^.*\/slideLayout(\d+)\.xml$/u, "layout$1.png")

			files[name] = strToU8(strFromU8(files[name] as Uint8Array).replace("</p:spTree>", `${LOGO}</p:spTree>`))
			files[rels] = strToU8(
				strFromU8(files[rels] as Uint8Array).replace(
					"</Relationships>",
					`<Relationship Id="rId50" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${image}"/></Relationships>`
				)
			)
			files[`ppt/media/${image}`] = PNG
		}

		const from = await driveSession(zipSync(files), "pptx")
		const to = await driveSession(destination(), "pptx")
		const [, second] = from.session.deck.slides as [SlideRef, SlideRef]

		await viewCapability.render(from.context, [second])
		await pasted(to, await copied(from, [second]), 0)

		const deck = to.session.deck
		const used = new Set(deck.slides.map(ref => deck.nodes.get(ref)?.parent))
		const layout = deck.layouts.find(ref => deck.nodes.get(ref)?.parent === deck.masters[1] && !used.has(ref)) as SlideRef

		expect(await to.command({ family: "slide", kind: "duplicateLayout", layout, name: "Copy" })).toMatchObject({ ok: true })
		expect(await to.command({ family: "slide", kind: "deleteLayout", layout })).toMatchObject({ ok: true })

		const bytes = await saved(to)
		const back = await openDeck(bytes)
		const copy = back.deck.layouts.map(ref => back.deck.nodes.get(ref)).find(node => node?.name === "Copy")

		expect(await danglingReferences(bytes)).toEqual([])
		expect(back.deck.layouts).toHaveLength(3)
		expect(copy?.shapes.at(-1)?.name).toBe("Logo")
		// The pictures of the master, of the layout the slide is on and of the copy.
		expect(Object.keys(unzipSync(bytes)).filter(name => name.startsWith("ppt/media/"))).toHaveLength(3)
	})

	it("refuses a paste whose slide's master the designs lack", () => {
		const slide: ImportedSlide = { parts: [], layout: {} }

		expect(importSlidesOp([slide], [], 0, [])).toBe("notFound")
	})

	for (const keep of [true, false])
		it(`writes the edits of a slide a redo pasted again after a save${keep ? "" : ", on the deck's own master"}`, async () => {
			const from = await driveSession(source(), "pptx")
			const [, second] = from.session.deck.slides as [SlideRef, SlideRef]

			await viewCapability.render(from.context, [second])

			for (const edited of ["after the redo", "before the undo"]) {
				const to = await driveSession(destination(), "pptx")
				const plain = await clipSlides(from.context, [second], false)

				if (!plain.ok) throw new Error(`clipSlides: ${plain.refusal}`)

				const made = keep ? await copied(from, [second]) : { slides: plain.slides, designs: [] }
				const deck = to.session.deck
				const rename = (name: string): Promise<{ readonly ok: boolean }> =>
					to.command({ family: "shape", kind: "setName", target: { slide: deck.slides[1] as SlideRef, id: 2 }, name })
				const holds = async (name: string): Promise<void> => {
					const { result, bytes } = await to.save()

					expect(result, edited).toMatchObject({ kind: "written" })
					expect(await modelVsFile(to, bytes as Uint8Array, "pptx")).toBe("")
					expect(await danglingReferences(bytes as Uint8Array)).toEqual([])
					expect(named(bytes as Uint8Array, /^ppt\/slides\/[^/]+\.xml$/u)).toHaveLength(2)
					expect(deck.nodes.get(deck.slides[1] as SlideRef)?.shapes[0]?.name, edited).toBe(name)
				}

				await pasted(to, made, 0)

				if (edited === "before the undo") expect((await rename("Edited")).ok).toBe(true)

				await saved(to)

				for (let step = 0; step < (edited === "before the undo" ? 2 : 1); step++) expect((await to.undo()).ok).toBe(true)

				expect((await to.redo()).ok).toBe(true)

				if (edited === "before the undo") await holds("Title 1")

				expect((await rename("Again")).ok).toBe(true)
				await holds("Again")
				expect((await rename("Once more")).ok).toBe(true)
				await holds("Once more")
			}
		})
})
