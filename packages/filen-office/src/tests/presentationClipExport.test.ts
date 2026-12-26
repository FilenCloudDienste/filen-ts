import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { OpcPackage } from "../core/opc/index"
import { PackageWriter } from "../core/pptx/write/parts"
import { importSlidesOp, pasteSlidesOps } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideNode, SlideRef } from "../core/presentation/model"
import { clip, clipSlides, CLIP_PARTS_BYTES } from "../dom/presentation/engine/clip"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { readImage, viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { png } from "./presentationObjectsFixtures"
import { danglingReferences } from "./pptxWriteFixtures"

// What a slide copy reads of its deck's pictures and media, and how often a paste of slides showing the same ones
// writes them.

type Drive = Awaited<ReturnType<typeof driveSession>>

const BOX = xfrm(100_000, 100_000, 1_000_000, 1_000_000)

function pic(id: number, embed: string): string {
	return (
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="Picture ${String(id)}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${embed}"/>` +
		`<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${BOX}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
	)
}

// Slides each showing the pictures named, by media part.
function pictures(slides: readonly (readonly string[])[], media: Readonly<Record<string, Uint8Array>>): Uint8Array {
	return buildPptx({
		slides: slides.map((names, k) => ({
			shapes:
				sp(2, "TextBox 1", undefined, xfrm(100_000, 2_000_000, 3_000_000, 500_000), body(para(`Slide ${String(k + 1)}`))) +
				names.map((_name, at) => pic(10 + at, `rId${String(20 + at)}`)).join(""),
			rels: names.map((name, at) => [`rId${String(20 + at)}`, "image", `../media/${name}`] as const)
		})),
		defaults: '<Default Extension="png" ContentType="image/png"/>',
		parts: Object.fromEntries(Object.entries(media).map(([name, data]) => [`ppt/media/${name}`, { data }]))
	})
}

function opcOf(d: Drive): OpcPackage {
	const opc = pptxParts(d.session.deck)?.opc

	if (opc === undefined) throw new Error("no package")

	return opc
}

// The media parts the session reads whole from now on; those `named` (all when not given) said to be `size` bytes.
function mediaReads(d: Drive, size?: number, named = "media/"): string[] {
	const opc = opcOf(d)
	const reads: string[] = []
	const read = opc.read.bind(opc)
	const entry = opc.entry.bind(opc)

	opc.read = (name, ...rest) => {
		if (name.includes("media/")) reads.push(name)

		return read(name, ...rest)
	}

	if (size !== undefined)
		opc.entry = name => {
			const found = entry(name)

			return found !== undefined && found.name.includes(named) ? { ...found, uncompressedSize: size } : found
		}

	return reads
}

async function saved(d: Drive): Promise<Uint8Array> {
	const out = await d.save()

	if (out.result.kind !== "written" || out.bytes === undefined) throw new Error(`save: ${JSON.stringify(out.result)}`)

	expect(await danglingReferences(out.bytes)).toEqual([])

	return out.bytes
}

function media(bytes: Uint8Array): string[] {
	return Object.keys(unzipSync(bytes))
		.filter(name => name.startsWith("ppt/media/"))
		.sort()
}

// The bytes of the pictures the deck's slides show, slide by slide.
function shown(bytes: Uint8Array): Uint8Array[][] {
	const zip = unzipSync(bytes)
	const order = [...strFromU8(zip["ppt/presentation.xml"] as Uint8Array).matchAll(/<p:sldId [^>]*r:id="([^"]*)"/gu)].map(
		match => match[1]
	)
	const rels = strFromU8(zip["ppt/_rels/presentation.xml.rels"] as Uint8Array)

	return order.map(id => {
		const part = /Target="\/?(?:ppt\/)?slides\/([^"]*)"/u.exec(
			rels.match(/<Relationship [^>]*>/gu)?.find(each => each.includes(`Id="${id ?? ""}"`)) ?? ""
		)?.[1]
		const own = strFromU8(zip[`ppt/slides/_rels/${part ?? ""}.rels`] as Uint8Array)

		return [...strFromU8(zip[`ppt/slides/${part ?? ""}`] as Uint8Array).matchAll(/r:embed="([^"]*)"/gu)].map(match => {
			const target = /Target="[^"]*media\/([^"]*)"/u.exec(
				own.match(/<Relationship [^>]*>/gu)?.find(each => each.includes(`Id="${match[1] ?? ""}"`)) ?? ""
			)?.[1]

			return zip[`ppt/media/${target ?? ""}`] ?? new Uint8Array(0)
		})
	})
}

// The slides of `from` pasted at the end of `to`, as the page sends them.
async function paste(from: Drive, to: Drive, designs = false): Promise<void> {
	const made = await clipSlides(from.context, from.session.deck.slides, designs)

	if (!made.ok) throw new Error(`clipSlides: ${made.refusal}`)

	const got = structuredClone(made)
	const op = importSlidesOp(got.slides, to.session.deck.slides, to.session.deck.slides.length - 1, got.designs)

	if (typeof op === "string") throw new Error(op)

	expect(await to.command(structuredClone(op))).toMatchObject({ ok: true })
}

const LOGO = png(4, 4)
const OTHER = png(9, 3)

// The bytes of every picture the deck's slides draw, slide by slide, as the page asks for them.
async function drawn(d: Drive): Promise<(Uint8Array | undefined)[][]> {
	const out: (Uint8Array | undefined)[][] = []

	for (const slide of d.session.deck.slides) {
		const [render] = await viewCapability.render(d.context, [slide])
		const images: (Uint8Array | undefined)[] = []

		for (const image of render?.layers.flatMap(layer => layer.drawing.images) ?? [])
			images.push((await readImage(d.session, image.partName ?? ""))?.bytes)

		out.push(images)
	}

	return out
}

describe("slides pasted into another deck that show the same picture", () => {
	for (const designs of [false, true])
		it(`write it once, beside one of the deck's own by its name${designs ? ", with their masters" : ""}`, async () => {
			const from = await driveSession(
				pictures([["image1.png"], ["image1.png", "image2.png"], ["image1.png"]], { "image1.png": LOGO, "image2.png": OTHER }),
				"pptx"
			)
			const own = png(7, 5)
			const to = await driveSession(pictures([["image1.png"]], { "image1.png": own }), "pptx")

			await paste(from, to, designs)

			const bytes = await saved(to)

			expect(media(bytes)).toHaveLength(3)
			expect(shown(bytes)).toEqual([[own], [LOGO], [LOGO, OTHER], [LOGO]])

			// The whole paste taken back and made again, saves between.
			expect(await to.undo()).toMatchObject({ ok: true })

			const undone = await saved(to)

			expect(media(undone)).toHaveLength(1)
			expect(shown(undone)).toEqual([[own]])
			expect(await to.redo()).toMatchObject({ ok: true })

			const again = await saved(to)

			expect(media(again)).toHaveLength(3)
			expect(shown(again)).toEqual([[own], [LOGO], [LOGO, OTHER], [LOGO]])

			// One of them deleted, the others keep it; back with an undo, it still shows it.
			expect(await to.command({ family: "slide", kind: "delete", slides: [to.session.deck.slides[1] as SlideRef] })).toMatchObject({
				ok: true
			})

			const less = await saved(to)

			expect(media(less)).toHaveLength(3)
			expect(shown(less)).toEqual([[own], [LOGO, OTHER], [LOGO]])
			expect(await to.undo()).toMatchObject({ ok: true })
			expect(shown(await saved(to))).toEqual([[own], [LOGO], [LOGO, OTHER], [LOGO]])
		})

	it("draw the picture on each of them before and after saves, undone and made again between", async () => {
		const from = await driveSession(
			pictures([["image1.png"], ["image1.png", "image2.png"], ["image1.png"]], { "image1.png": LOGO, "image2.png": OTHER }),
			"pptx"
		)
		const own = png(7, 5)
		const to = await driveSession(pictures([["image1.png"]], { "image1.png": own }), "pptx")
		const all = [[own], [LOGO], [LOGO, OTHER], [LOGO]]

		await paste(from, to)
		expect(await drawn(to)).toEqual(all)
		await saved(to)
		expect(await drawn(to)).toEqual(all)

		// Redone over the file that has them, then over one without.
		for (const between of [false, true]) {
			expect(await to.undo()).toMatchObject({ ok: true })

			if (between) await saved(to)

			expect(await drawn(to)).toEqual([[own]])
			expect(await to.redo()).toMatchObject({ ok: true })
			expect(await drawn(to)).toEqual(all)

			// (Nothing to write else.)
			if (!between) continue

			const bytes = await saved(to)

			expect(shown(bytes)).toEqual(all)
			expect(await drawn(to)).toEqual(all)
		}
	})

	for (const designs of [false, true])
		it(`keep an edit of the picture on any of them made before the save${designs ? ", with their masters" : ""}`, async () => {
			const from = await driveSession(pictures([["image1.png"], ["image1.png"], ["image1.png"]], { "image1.png": LOGO }), "pptx")
			const own = png(7, 5)
			const to = await driveSession(pictures([["image1.png"]], { "image1.png": own }), "pptx")
			const picture = (at: number): { readonly slide: SlideRef; readonly id: number } => {
				const slide = to.session.deck.slides[at] as SlideRef

				return { slide, id: to.session.deck.nodes.get(slide)?.shapes.find(shape => shape.kind === "pic")?.id ?? 0 }
			}
			const crop = (at: number): DeckOp => ({
				family: "picture",
				kind: "crop",
				target: picture(at),
				crop: { l: 10_000, t: 0, r: 20_000, b: 0 }
			})
			const all = [[own], [LOGO], [LOGO], [LOGO]]
			const edits = (bytes: Uint8Array): number[] =>
				Object.entries(unzipSync(bytes))
					.filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
					.map(([, data]) => [...strFromU8(data).matchAll(/<a:srcRect |<a:grayscl/gu)].length)
					.toSorted()

			await paste(from, to, designs)
			expect(await to.command(crop(2))).toMatchObject({ ok: true })
			expect(await to.command({ family: "picture", kind: "adjust", target: picture(3), adjust: { grayscale: true } })).toMatchObject({
				ok: true
			})

			const bytes = await saved(to)

			expect(shown(bytes)).toEqual(all)
			expect(edits(bytes)).toEqual([0, 0, 1, 1])

			// All of it taken back and made again, saves between.
			for (let k = 0; k < 3; k++) expect(await to.undo()).toMatchObject({ ok: true })

			expect(shown(await saved(to))).toEqual([[own]])

			for (let k = 0; k < 3; k++) expect(await to.redo()).toMatchObject({ ok: true })

			const again = await saved(to)

			expect(shown(again)).toEqual(all)
			expect(edits(again)).toEqual([0, 0, 1, 1])
			expect(await drawn(to)).toEqual(all)
		})

	it("keep the picture when it is deleted from the one it came with first, before the save", async () => {
		const from = await driveSession(pictures([["image1.png"], ["image1.png"]], { "image1.png": LOGO }), "pptx")
		const own = png(7, 5)
		const to = await driveSession(pictures([["image1.png"]], { "image1.png": own }), "pptx")

		await paste(from, to)

		const first = to.session.deck.nodes.get(to.session.deck.slides[1] as SlideRef) as SlideNode
		const shape = first.shapes.find(each => each.kind === "pic")?.id ?? 0

		expect(await to.command({ family: "shape", kind: "delete", slide: first.ref, shapes: [shape] })).toMatchObject({ ok: true })
		expect(shown(await saved(to))).toEqual([[own], [], [LOGO]])
		expect(await to.undo()).toMatchObject({ ok: true })
		expect(shown(await saved(to))).toEqual([[own], [LOGO], [LOGO]])
	})
})

describe("what copied slides read of their media", () => {
	const slides = [["image1.png"], ["image1.png"], ["image2.png"], ["image1.png", "image3.png"]]
	const deck = (): Uint8Array => pictures(slides, { "image1.png": LOGO, "image2.png": OTHER, "image3.png": png(3, 8) })

	it("reads a picture several slides and their master's copy show once, and hands it over as one", async () => {
		const d = await driveSession(deck(), "pptx")
		const reads = mediaReads(d)
		const made = await clipSlides(d.context, d.session.deck.slides, true)

		if (!made.ok) throw new Error(made.refusal)

		expect(reads.toSorted()).toEqual(["ppt/media/image1.png", "ppt/media/image2.png", "ppt/media/image3.png"])

		const first = made.slides.flatMap(slide => slide.parts.filter(part => part.name.endsWith("image1.png")))

		expect(first).toHaveLength(3)
		expect(new Set(first.map(part => part.bytes)).size).toBe(1)
	})

	it("refuses what is over the limit before it reads the part passing it", async () => {
		const d = await driveSession(deck(), "pptx")
		const reads = mediaReads(d, CLIP_PARTS_BYTES + 1, "image2.png")

		expect(await clipSlides(d.context, d.session.deck.slides)).toEqual({ ok: false, refusal: "tooLarge" })
		expect(reads).toEqual(["ppt/media/image1.png"])
	})

	it("counts a package part once, and takes one that just fits", async () => {
		const opc = opcOf(await driveSession(deck(), "pptx"))
		const writer = new PackageWriter(opc, await opc.contentTypes())
		const take = { left: LOGO.length + OTHER.length, read: new Map(), counted: new Set<Uint8Array>() }

		expect(await writer.exportPart("ppt/media/image1.png", take)).toMatchObject({ bytes: LOGO })
		expect(await writer.exportPart("ppt/media/image1.png", take)).toMatchObject({ bytes: LOGO })
		expect(await writer.exportPart("ppt/media/image2.png", take)).toMatchObject({ bytes: OTHER })
		expect(take.left).toBe(0)
		expect(await writer.exportPart("ppt/media/image3.png", take)).toMatchObject({ kind: "refused", reason: "tooLarge" })
		expect(await writer.exportPart("ppt/media/image1.png", take)).toMatchObject({ bytes: LOGO })
	})

	it("cuts slides past the limit all the same, for a paste into their own deck", async () => {
		const d = await driveSession(deck(), "pptx")
		const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]
		const reads = mediaReads(d, CLIP_PARTS_BYTES + 1)
		const made = await clip(d.context, { kind: "slides", slides: [first], cut: true })

		if (!made.ok || made.clip.kind !== "slides") throw new Error(JSON.stringify(made))

		expect(reads).toEqual([])
		expect(made.clip.held).toHaveLength(1)
		expect(made.clip.foreign).toBeUndefined()
		expect(await d.command({ family: "slide", kind: "delete", slides: [first] })).toMatchObject({ ok: true })

		const back = pasteSlidesOps(made.clip, d.session.deck.slides, 0, true)

		if (typeof back === "string") throw new Error(back)

		for (const op of back as DeckOp[]) expect(await d.command(op)).toMatchObject({ ok: true })

		expect(d.session.deck.slides.slice(0, 2)).toEqual([second, first])
		expect(shown(await saved(d))[1]).toEqual([LOGO])
		expect(pasteSlidesOps(made.clip, d.session.deck.slides, 0, false)).toBe("unsupported")
	})

	it("reads no picture for a copy that is no cut", async () => {
		const d = await driveSession(deck(), "pptx")
		const reads = mediaReads(d)
		const made = await clip(d.context, { kind: "slides", slides: d.session.deck.slides })

		expect(made).toMatchObject({ ok: true })
		expect(made.ok && made.clip.kind === "slides" ? made.clip.text.map(lines => lines[0]) : []).toEqual([
			"Slide 1",
			"Slide 2",
			"Slide 3",
			"Slide 4"
		])
		expect(reads).toEqual([])
	})
})
