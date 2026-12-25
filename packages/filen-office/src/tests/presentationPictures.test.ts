import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import { viewCapability } from "../dom/presentation/engine/view"
import { readBlipFill } from "../core/pptx/read/drawing"
import { G, partReader } from "../core/pptx/read/xml"
import { applyPicture, insertedImage, pictureFillOf, type PictureReading } from "../core/presentation/edit/apply/picture"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import { pictureFormat } from "../dom/presentation/engine/picture"
import { image, pictureDeck, png } from "./presentationObjectsFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { editHarness, shapeById } from "./presentationEditFixtures"
import { danglingReferences, differingParts, openDeck, partsOf, saveEdits, slideNode, text } from "./pptxWriteFixtures"
import { clip } from "../dom/presentation/engine/clip"
import { driveSession } from "./odpWriteDrive"

// Picture edits end to end: an inserted image lives in the deck's registry until a save stores it as a new image part
// related from its slide; crop, adjustments and Change Picture write the picture's p:blipFill from its typed fill,
// keeping what the model does not hold of the source a:blip; undo puts the source fill back.

const EDIT = { emit: emitPptx } as never

function picShape(id = 0): ShapeNode {
	return {
		id,
		name: "Picture",
		hidden: false,
		kind: "pic",
		alt: { descr: "Inserted" },
		xfrm: { x: 500, y: 600, cx: 2000, cy: 1000, rot: 0, flipH: false, flipV: false }
	}
}

describe("picture edits", () => {
	it("inserts an image that a save stores as a new part related from its slide", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never
		const result = await h.command({ family: "picture", kind: "insert", slide, shape: picShape(), image: image() })

		expect(result.ok).toBe(true)

		const shapes = (await h.slide(0)).shapes
		const inserted = shapes[shapes.length - 1] as ShapeNode
		const fill = pictureFillOf(inserted)

		expect(fill?.inserted).toBeGreaterThan(0)
		expect(insertedImage(h.session.deck, fill?.inserted ?? 0)?.contentType).toBe("image/png")

		const saved = await saveEdits(h, (result as { revision: number }).revision)
		const parts = await partsOf(saved)
		const media = [...parts.keys()].filter(name => name.startsWith("ppt/media/"))

		expect(media.length).toBe(2)
		expect(text(parts.get("ppt/slides/_rels/slide1.xml.rels"))).toMatch(/Target="\.\.\/media\/image2\.png"/u)
		expect(text(parts.get("ppt/slides/slide1.xml"))).toContain('descr="Inserted"')
		expect(text(parts.get("[Content_Types].xml"))).toContain("png")

		const reopened = await openDeck(saved)
		const pic = slideNode(reopened, 0).shapes.find(shape => shape.name === "Picture")

		expect(pic?.kind).toBe("pic")
		expect(pic?.xfrm).toMatchObject({ x: 500, y: 600, cx: 2000, cy: 1000 })
	})

	it("crops and adjusts an inserted picture, and undoes back to the plain insert", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never
		const inserted = await h.command({ family: "picture", kind: "insert", slide, shape: picShape(), image: image() })
		const shapes = (await h.slide(0)).shapes
		const id = (shapes[shapes.length - 1] as ShapeNode).id
		const target = { slide, id }

		expect(inserted.ok).toBe(true)
		expect((await h.command({ family: "picture", kind: "crop", target, crop: { l: 10_000, t: 0, r: 5_000, b: 0 } })).ok).toBe(true)

		const adjusted = await h.command({ family: "picture", kind: "adjust", target, adjust: { brightness: 20_000, grayscale: true } })
		const saved = await saveEdits(h, (adjusted as { revision: number }).revision)
		const slideXml = text((await partsOf(saved)).get("ppt/slides/slide1.xml"))

		expect(slideXml).toContain('<a:grayscl/><a:lum bright="20000"/></a:blip><a:srcRect l="10000" t="0" r="5000" b="0"/>')

		await h.undo()
		await h.undo()
		expect(pictureFillOf(shapeById((await h.slide(0)).shapes, id) as ShapeNode)?.crop).toBeUndefined()
	})

	it("crops a source picture from its source fill, keeping the blip's extension list", async () => {
		const opened = await openDeck(pictureDeck())
		const node = slideNode(opened, 0)
		const document = opened.parts.document(node.part)

		if (document === undefined) throw new Error("no document")

		const relationships = await opened.parts.opc.relationships(node.part.slice(1))
		const context: PictureReading = {
			sourceBytes: () => new Uint8Array(0),
			newShapeId: () => 99,
			newSlideRef: () => 0 as never,
			pictureFill: (_slide, shape) => {
				const r = partReader(document)

				return readBlipFill(
					{ reader: r, part: node.part, epoch: 0, relationships, tally: opened.parts.tally, action: () => undefined },
					r.child(shape.src?.node ?? -1, G.P, "blipFill")
				) as never
			}
		}
		const result = applyPicture.apply(
			opened.deck,
			{ family: "picture", kind: "crop", target: { slide: node.ref, id: 4 }, crop: { l: 0, t: 25_000, r: 0, b: 25_000 } },
			context
		)

		expect(result.kind).toBe("applied")

		const fill = pictureFillOf(shapeById(node.shapes, 4) as ShapeNode)

		expect(fill).toMatchObject({ part: "/ppt/media/image1.png", crop: { t: 25_000, b: 25_000 } })
	})

	it("refuses an image type the deck cannot hold, an empty image and a crop past the picture", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never

		expect(
			await h.command({
				family: "picture",
				kind: "insert",
				slide,
				shape: picShape(),
				image: { ...image(), contentType: "image/x-icon" }
			})
		).toMatchObject({ ok: false, refusal: "unsupported" })
		expect(
			await h.command({ family: "picture", kind: "insert", slide, shape: picShape(), image: { ...image(), width: 0 } })
		).toMatchObject({
			ok: false,
			refusal: "malformed"
		})
		expect(
			await h.command({ family: "picture", kind: "crop", target: { slide, id: 4 }, crop: { l: 60_000, t: 0, r: 50_000, b: 0 } })
		).toMatchObject({ ok: false, refusal: "malformed" })
	})

	it("saves a moved source picture without touching its image", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never
		const moved = await h.command({
			family: "shape",
			kind: "setXfrm",
			target: { slide, id: 4 },
			xfrm: { x: 900, y: 100, cx: 2000, cy: 1000, rot: 0, flipH: false, flipV: false }
		})
		const saved = await saveEdits(h, (moved as { revision: number }).revision)

		expect(await differingParts(pictureDeck(), saved)).toEqual(["ppt/slides/slide1.xml"])
	})

	it("crops a source picture through the session, keeping its image and the blip's extension list", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never
		const cropped = await h.command({
			family: "picture",
			kind: "crop",
			target: { slide, id: 4 },
			crop: { l: 0, t: 25_000, r: 0, b: 25_000 }
		})

		expect(cropped.ok).toBe(true)

		const saved = await saveEdits(h, (cropped as { revision: number }).revision)
		const slideXml = text((await partsOf(saved)).get("ppt/slides/slide1.xml"))

		expect(await differingParts(pictureDeck(), saved)).toEqual(["ppt/slides/slide1.xml"])
		expect(slideXml).toContain('<a:blip r:embed="rId9"><a:extLst>')
		expect(slideXml).toContain('<a:srcRect l="0" t="25000" r="0" b="25000"/><a:stretch><a:fillRect/></a:stretch>')

		expect((await h.undo()).ok).toBe(true)
		expect(pictureFillOf(shapeById((await h.slide(0)).shapes, 4) as ShapeNode)).toBeUndefined()
	})

	it("serves an inserted image to the painter before any save", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never
		const inserted = image()

		expect((await h.command({ family: "picture", kind: "insert", slide, shape: picShape(), image: inserted })).ok).toBe(true)

		const shapes = (await h.slide(0)).shapes
		const id = pictureFillOf(shapes[shapes.length - 1] as ShapeNode)?.inserted ?? 0
		const served = await viewCapability.image(h.context, `inserted:${String(id)}`)

		expect(served?.type).toBe("image/png")
		expect([...(served?.bytes ?? [])]).toEqual([...inserted.bytes])
		// A copy: the answer's bytes are transferred, the registry keeps its own.
		expect(served?.bytes).not.toBe(insertedImage(h.session.deck, id)?.bytes)
	})

	it("draws an inserted picture as its image before any save, never as a missing one", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never
		const result = await h.command({ family: "picture", kind: "insert", slide, shape: picShape(), image: image() })

		expect(result.ok).toBe(true)

		const [render] = await viewCapability.render(h.context, [slide])
		const drawn = render?.layers.flatMap(layer => layer.drawing.images).find(each => each.partName?.startsWith("inserted:") === true)

		expect(drawn?.format).toBe("png")
	})

	it("draws an adjusted picture with its adjustments", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never
		const result = await h.command({
			family: "picture",
			kind: "adjust",
			target: { slide, id: 4 },
			adjust: { grayscale: true, brightness: 30_000 }
		})

		expect(result.ok).toBe(true)

		const [render] = await viewCapability.render(h.context, [slide])
		const drawn = render?.layers.flatMap(layer => layer.drawing.images).find(each => each.partName === "/ppt/media/image1.png")

		expect(drawn?.grayscale).toBe(true)
		expect(drawn?.brightness).toBeCloseTo(0.3, 3)
	})
})

describe("Change Picture undone and redone", () => {
	// The images the deck's registry holds (ids are numbered from 1).
	const held = (deck: Parameters<typeof insertedImage>[0]): number =>
		Array.from({ length: 64 }, (_, k) => insertedImage(deck, k + 1)).filter(each => each !== undefined).length

	it("holds its image once, however often it is undone and redone", async () => {
		const d = await driveSession(pictureDeck(), "pptx")
		const slide = d.session.deck.slides[0] as never

		expect(await d.command({ family: "picture", kind: "replace", target: { slide, id: 4 }, image: image(4, 2) })).toMatchObject({
			ok: true
		})

		for (let k = 0; k < 4; k++) {
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await d.redo()).toMatchObject({ ok: true })
		}

		expect(held(d.session.deck)).toBe(1)
	})

	it("redone after a save names the part the save wrote, so the next save writes no second copy", async () => {
		const d = await driveSession(pictureDeck(), "pptx")
		const slide = d.session.deck.slides[0] as never

		expect(await d.command({ family: "picture", kind: "replace", target: { slide, id: 4 }, image: image(4, 2) })).toMatchObject({
			ok: true
		})
		expect((await d.save()).result.kind).toBe("written")
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.redo()).toMatchObject({ ok: true })
		expect(
			await d.command({
				family: "shape",
				kind: "setXfrm",
				target: { slide, id: 4 },
				xfrm: { x: 300, y: 100, cx: 2000, cy: 1000, rot: 0, flipH: false, flipV: false }
			})
		).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const media = [...(await partsOf(saved.bytes as Uint8Array)).keys()].filter(name => name.startsWith("ppt/media/"))

		// The replaced source image is no longer named; the inserted one is stored once.
		expect(media).toEqual(["ppt/media/image2.png"])
	})
})

// A picture cropped 20 % on the left and drawn in grayscale in its source.
function formattedPictureDeck(): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes:
					sp(2, "Title 1", 'type="title"', "", body(para("Pictures"))) +
					'<p:pic><p:nvPicPr><p:cNvPr id="4" name="Picture 3"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>' +
					'<p:blipFill><a:blip r:embed="rId9"><a:grayscl/></a:blip><a:srcRect l="20000"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
					'<p:spPr><a:xfrm><a:off x="100" y="100"/><a:ext cx="2000" cy="1000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>',
				rels: [["rId9", "image", "../media/image1.png"]]
			}
		],
		parts: { "ppt/media/image1.png": { data: png(), type: "image/png" } }
	})
}

describe("a picture's format for the Picture tab", () => {
	it("reads a source picture's crop and adjustments before any edit, and the typed ones after", async () => {
		const h = await editHarness(formattedPictureDeck(), EDIT)
		const target = { slide: h.session.deck.slides[0] as never, id: 4 }

		expect(await pictureFormat(h.context, target)).toMatchObject({
			crop: { l: 20_000, t: 0, r: 0, b: 0 },
			adjust: { grayscale: true }
		})
		expect((await h.command({ family: "picture", kind: "crop", target, crop: { l: 20_000, t: 10_000, r: 0, b: 0 } })).ok).toBe(true)
		const format = await pictureFormat(h.context, target)

		expect(format).toMatchObject({ crop: { l: 20_000, t: 10_000, r: 0, b: 0 }, adjust: { grayscale: true } })

		const adjusted = await h.command({ family: "picture", kind: "adjust", target, adjust: { ...format.adjust, contrast: 30_000 } })

		expect(adjusted.ok).toBe(true)

		const saved = await saveEdits(h, (adjusted as { revision: number }).revision)
		const slideXml = text((await partsOf(saved)).get("ppt/slides/slide1.xml"))

		// The source's grayscale written once, from the model, with the new contrast and both crops.
		expect(slideXml.split("<a:grayscl/>").length).toBe(2)
		expect(slideXml).toContain('<a:grayscl/><a:lum contrast="30000"/></a:blip><a:srcRect l="20000" t="10000" r="0" b="0"/>')
	})

	it("answers nothing for a plain picture and refuses a shape that is not one", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never

		// No crop or adjustments: only its image's own size (png(2, 1) at 96 per inch, in points).
		expect(await pictureFormat(h.context, { slide, id: 4 })).toEqual({ size: { width: 1.5, height: 0.75 } })
		await expect(pictureFormat(h.context, { slide, id: 2 })).rejects.toMatchObject({ reason: "unsupported" })
	})
})

type Target = { readonly slide: SlideRef; readonly id: number }

const CROP = (target: Target): DeckOp => ({ family: "picture", kind: "crop", target, crop: { l: 0, t: 25_000, r: 0, b: 25_000 } })
const ADJUST = (target: Target): DeckOp => ({ family: "picture", kind: "adjust", target, adjust: { grayscale: true } })
const REPLACE = (target: Target): DeckOp => ({ family: "picture", kind: "replace", target, image: image(4, 2) })

describe("a source picture's edits undone and redone across saves", () => {
	async function drive() {
		const d = await driveSession(pictureDeck(), "pptx")
		const target: Target = { slide: d.session.deck.slides[0] as SlideRef, id: 4 }
		const saved = async () => {
			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })
			expect(await danglingReferences(bytes as Uint8Array)).toEqual([])

			const parts = await partsOf(bytes as Uint8Array)

			return { slide: text(parts.get("ppt/slides/slide1.xml")), parts }
		}

		return { d, target, saved }
	}

	const original = async () => await partsOf(pictureDeck())

	it.each([
		["replace", REPLACE, /<a:blip r:embed="(?!rId9")rId\d+"/u],
		["crop", CROP, /<a:srcRect l="0" t="25000" r="0" b="25000"\/>/u],
		["adjust", ADJUST, /<a:grayscl\/>/u]
	] as const)("%s: each undo and redo reaches the file", async (_name, op, edited) => {
		const { d, target, saved } = await drive()
		const before = await original()

		expect(await d.command(op(target))).toMatchObject({ ok: true })
		expect((await saved()).slide).toMatch(edited)

		for (let k = 0; k < 2; k++) {
			expect(await d.undo()).toMatchObject({ ok: true })

			const undone = await saved()

			expect(undone.slide).toBe(text(before.get("ppt/slides/slide1.xml")))
			expect(undone.parts.get("ppt/media/image1.png")).toEqual(before.get("ppt/media/image1.png"))
			expect(await d.redo()).toMatchObject({ ok: true })
			expect((await saved()).slide).toMatch(edited)
		}
	})

	it("undoes each of two edits one save wrote together", async () => {
		const { d, target, saved } = await drive()

		expect(await d.command(CROP(target))).toMatchObject({ ok: true })
		expect(await d.command(ADJUST(target))).toMatchObject({ ok: true })
		expect((await saved()).slide).toContain("<a:grayscl/>")
		expect(await d.undo()).toMatchObject({ ok: true })

		const cropped = (await saved()).slide

		expect(cropped).not.toContain("<a:grayscl/>")
		expect(cropped).toContain('<a:srcRect l="0" t="25000" r="0" b="25000"/>')
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await saved()).slide).toBe(text((await original()).get("ppt/slides/slide1.xml")))
	})
	it.each([
		["replace", REPLACE],
		["crop", CROP],
		["adjust", ADJUST],
		[
			"line",
			(target: Target): DeckOp => ({
				family: "shape",
				kind: "setProps",
				target,
				props: { ln: { w: 25_400, fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } } }
			})
		]
	] as const)("%s: undone while its save uploads, the next save writes the undo", async (_name, op) => {
		const { d, target, saved } = await drive()
		const before = text((await original()).get("ppt/slides/slide1.xml"))

		expect(await d.command(op(target))).toMatchObject({ ok: true })

		const release = d.drive.hold()
		const saving = d.begin()

		while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

		expect(await d.undo()).toMatchObject({ ok: true })
		release()

		const begun = await saving

		expect(begun.result).toMatchObject({ kind: "written" })
		await begun.commit()
		// The picture is copied from the markup it reads from now.
		expect(await clip(d.context, { kind: "shapes", slide: target.slide, shapes: [target.id] })).toMatchObject({ ok: true })
		expect((await saved()).slide).toBe(before)
		expect(await clip(d.context, { kind: "shapes", slide: target.slide, shapes: [target.id] })).toMatchObject({ ok: true })

		expect(await d.redo()).toMatchObject({ ok: true })
		expect((await saved()).slide).not.toBe(before)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await saved()).slide).toBe(before)
	})

	it.each([
		["replace", REPLACE],
		["crop", CROP],
		["adjust", ADJUST]
	] as const)("%s: undone, its slide deleted before the next save and put back after it", async (_name, op) => {
		const { d, target, saved } = await drive()
		const before = text((await original()).get("ppt/slides/slide1.xml"))

		// A deck keeps one slide.
		expect(await d.command({ family: "slide", kind: "duplicate", slide: target.slide })).toMatchObject({ ok: true })
		expect(await d.command(op(target))).toMatchObject({ ok: true })
		expect((await saved()).slide).not.toBe(before)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.command({ family: "slide", kind: "delete", slides: [target.slide] })).toMatchObject({ ok: true })
		await d.save()
		expect(await d.undo()).toMatchObject({ ok: true })

		const { parts } = await saved()
		const part = d.session.deck.nodes.get(target.slide)?.part.slice(1) ?? ""

		expect(text(parts.get(part)) || text(parts.get("ppt/slides/slide1.xml"))).toBe(before)
	})
})

const SVG_EXT =
	'<a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"><asvg:svgBlip xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" r:embed="rId10"/></a:ext>'
const EFFECTS_EXT =
	'<a:ext uri="{BEBA8EAE-BF5A-486C-A8C5-ECC9F3942E4B}"><a14:imgProps xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main"/></a:ext>'
const DPI_EXT =
	'<a:ext uri="{28A0092B-C50C-407E-A947-70E740481C1C}"><a14:useLocalDpi xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" val="0"/></a:ext>'

// A graphic as PowerPoint stores an icon: a PNG with the SVG in the blip's extension list (`embed` "": the SVG alone).
function graphicDeck(extensions: string, embed = ' r:embed="rId9"'): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes:
					'<p:pic><p:nvPicPr><p:cNvPr id="4" name="Graphic 3"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>' +
					`<p:blipFill><a:blip${embed}><a:extLst>${extensions}</a:extLst></a:blip><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
					'<p:spPr><a:xfrm><a:off x="100" y="100"/><a:ext cx="2000" cy="1000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>',
				rels: [
					["rId9", "image", "../media/image1.png"],
					["rId10", "image", "../media/image2.svg"]
				]
			}
		],
		parts: {
			"ppt/media/image1.png": { data: png(), type: "image/png" },
			"ppt/media/image2.svg": {
				data: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="1"/>'),
				type: "image/svg+xml"
			}
		}
	})
}

describe("an SVG graphic's edits", () => {
	async function edited(source: Uint8Array, ...ops: readonly ((target: Target) => DeckOp)[]) {
		const d = await driveSession(source, "pptx")
		const target: Target = { slide: d.session.deck.slides[0] as SlideRef, id: 4 }

		for (const op of ops) expect(await d.command(op(target))).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		const parts = await partsOf(saved.bytes as Uint8Array)

		return { d, bytes: saved.bytes as Uint8Array, parts, slide: text(parts.get("ppt/slides/slide1.xml")) }
	}

	it("Change Picture drops the old image's SVG and effects, keeping the blip's other extensions", async () => {
		const { d, bytes, parts, slide } = await edited(graphicDeck(SVG_EXT + EFFECTS_EXT + DPI_EXT), ADJUST, REPLACE)

		expect(slide).not.toContain("svgBlip")
		expect(slide).not.toContain("imgProps")
		expect(slide).toContain(`<a:grayscl/><a:extLst>${DPI_EXT}</a:extLst></a:blip>`)
		expect(slide.split("<a:grayscl/>")).toHaveLength(2)
		expect(parts.has("ppt/media/image2.svg")).toBe(false)

		const fresh = await driveSession(bytes, "pptx")
		const [render] = await viewCapability.render(fresh.context, [fresh.session.deck.slides[0] as SlideRef])
		const drawn = render?.layers.flatMap(layer => layer.drawing.images) ?? []

		expect(drawn).toHaveLength(1)
		expect(drawn[0]?.svgPartName).toBeUndefined()
		expect(drawn[0]?.partName).toMatch(/\.png$/u)

		// Both undone after the save: the graphic is what it was, its SVG with it.
		await d.undo()
		await d.undo()

		const undone = await partsOf((await d.save()).bytes as Uint8Array)
		const before = await partsOf(graphicDeck(SVG_EXT + EFFECTS_EXT + DPI_EXT))

		expect(text(undone.get("ppt/slides/slide1.xml"))).toBe(text(before.get("ppt/slides/slide1.xml")))
		expect(undone.get("ppt/media/image2.svg")).toEqual(before.get("ppt/media/image2.svg"))
	})

	it("Change Picture leaves no empty extension list, and writes the adjustments once", async () => {
		const { slide } = await edited(graphicDeck(SVG_EXT), ADJUST, REPLACE)

		expect(slide).toMatch(/<a:blip r:embed="rId\d+"><a:grayscl\/><\/a:blip>/u)
	})

	it("a crop or adjustment keeps the SVG, of a graphic with a PNG and of one without", async () => {
		const both = await edited(graphicDeck(SVG_EXT + EFFECTS_EXT), CROP, ADJUST)

		expect(both.slide).toContain(`<a:blip r:embed="rId9"><a:grayscl/><a:extLst>${SVG_EXT}${EFFECTS_EXT}</a:extLst></a:blip>`)
		expect((await edited(graphicDeck(SVG_EXT, ""), CROP)).slide).toContain(SVG_EXT)
	})
})
