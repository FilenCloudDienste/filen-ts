import { describe, expect, it, vi } from "vitest"
import { prepareOdpPictureOp } from "../core/odp/write/emit/picture"
import { emitPptx } from "../core/pptx/write/emit"
import {
	aspectRatioOp,
	croppedFrame,
	fillCrop,
	fillOp,
	fitOp,
	imageBox,
	pictureFrameOp,
	ratioBox
} from "../core/presentation/edit/commands/picture"
import { pictureFillOf } from "../core/presentation/edit/apply/picture"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { EdgeFractions, Effect, ShapeNode, ShapePropsEdit, SlideRef, Xfrm } from "../core/presentation/model"
import type { SlideRender } from "../core/presentation/output"
import { pictureFormat } from "../dom/presentation/engine/picture"
import { ShapeDrag, handleAt } from "../react/presentation/edit/handles"
import { createShapeSelection } from "../react/presentation/edit/selection"
import { odpBytes } from "./odpFixtures"
import { changes, entriesOf, odpApplier, openOdpDeck, saveDeck, slideAt, text as odpText } from "./odpWriteFixtures"
import { image, pictureDeck, png } from "./presentationObjectsFixtures"
import { driveSession } from "./odpWriteDrive"
import { editHarness, shapeById } from "./presentationEditFixtures"
import { openDeck, partsOf, saveEdits, slideNode, text } from "./pptxWriteFixtures"

// Picture tools: a crop handle's drag (the image keeps its place while the box's edge moves over it), Fill, Fit and an
// aspect-ratio crop as one step of crop and box, and a picture's border, effects, outline and recolour saved.

const EDIT = { emit: emitPptx } as never

function box(over: Partial<Xfrm> = {}): Xfrm {
	return { x: 1000, y: 2000, cx: 4000, cy: 2000, rot: 0, flipH: false, flipV: false, ...over }
}

describe("crop geometry", () => {
	it("moves the box's left edge in over the image and crops the image's left edge by as much", () => {
		const next = croppedFrame(box(), undefined, "w", 1000, 0)

		expect(next.xfrm).toMatchObject({ x: 2000, y: 2000, cx: 3000, cy: 2000 })
		expect(next.crop).toEqual({ l: 25_000, r: 0, t: 0, b: 0 })
		// The image stays where it was.
		expect(imageBox(next.xfrm, next.crop)).toMatchObject({ x: 1000, y: 2000, cx: 4000, cy: 2000 })
	})

	it("crops the image's right edge from the box's left one when the picture is flipped", () => {
		const next = croppedFrame(box({ flipH: true }), undefined, "w", 1000, 0)

		expect(next.crop).toEqual({ l: 0, r: 25_000, t: 0, b: 0 })
	})

	it("uncrops no further than the image's own edge, and leaves some of it shown", () => {
		const cropped = { l: 25_000, r: 0, t: 10_000, b: 0 }
		const start = box({ x: 2000, cx: 3000 })
		const out = croppedFrame(start, cropped, "nw", -5000, -5000)

		expect(out.crop).toBeUndefined()
		expect(out.xfrm).toMatchObject({ x: 1000, cx: 4000 })

		const most = croppedFrame(start, cropped, "e", -10_000, 0)

		expect(most.xfrm.cx).toBeGreaterThan(0)
		expect((most.crop?.l ?? 0) + (most.crop?.r ?? 0)).toBeLessThan(100_000)
	})

	it("keeps a negative crop on the edges not dragged, and the image in place", () => {
		const start = box({ x: 0, cx: 100_000 })
		const padded = { l: -25_000, r: 0, t: 0, b: 0 }
		const next = croppedFrame(start, padded, "e", -10_000, 0)

		expect(next.crop).toEqual({ l: -25_000, r: 12_500, t: 0, b: 0 })
		expect(next.xfrm).toMatchObject({ x: 0, cx: 90_000 })
		expect(imageBox(next.xfrm, next.crop)).toMatchObject(imageBox(start, padded))
	})

	it("moves an edge out past the image from where it is, never jumping in to the image's edge", () => {
		const start = box({ x: 0, cx: 100_000 })
		const padded = { l: -25_000, r: 0, t: 0, b: 0 }
		const inward = croppedFrame(start, padded, "w", 1000, 0)

		expect(inward.xfrm).toMatchObject({ x: 1000, cx: 99_000 })
		expect(inward.crop).toEqual({ l: -23_750, r: 0, t: 0, b: 0 })
		expect(imageBox(inward.xfrm, inward.crop)).toMatchObject(imageBox(start, padded))

		// Outward stops at the box's own edge: the padding is not grown by a drag.
		const outward = croppedFrame(start, padded, "w", -5000, 0)

		expect(outward.xfrm).toMatchObject({ x: 0, cx: 100_000 })
		expect(outward.crop).toEqual(padded)
	})

	it("reads the drag along a turned box's own axes", () => {
		// Turned 90°: the box's own x axis points down the slide.
		const next = croppedFrame(box({ rot: 90 * 60_000 }), undefined, "e", 0, -1000)

		expect(next.crop?.r).toBe(25_000)
		expect(next.xfrm.cx).toBe(3000)
	})

	it("fills a box with the image at its own proportions, and fits the box to the image", () => {
		// A 2:1 image in a 1:1 box: half its width cut, a quarter from each side.
		expect(fillCrop(box({ cx: 2000, cy: 2000 }), { width: 2, height: 1 })).toEqual({ l: 25_000, r: 25_000, t: 0, b: 0 })
		expect(fillCrop(box(), { width: 2, height: 1 })).toBeUndefined()
		expect(ratioBox(box(), 1, 1)).toMatchObject({ x: 2000, y: 2000, cx: 2000, cy: 2000 })
	})

	it("makes one step of the crop and the box, and nothing when neither changes", () => {
		const slide = 1 as never
		const shape = { id: 7, xfrm: box() }
		const fill = fillOp(slide, shape, undefined, { width: 1, height: 1 })

		expect(fill).toMatchObject({ family: "picture", kind: "crop", crop: { l: 0, r: 0, t: 25_000, b: 25_000 } })
		expect(fitOp(slide, shape, undefined, { width: 2, height: 1 })).toBeUndefined()
		expect(fitOp(slide, shape, undefined, { width: 1, height: 1 })).toMatchObject({
			family: "shape",
			kind: "setXfrm",
			xfrm: { x: 2000, cx: 2000, cy: 2000 }
		})

		const square = aspectRatioOp(slide, shape, undefined, { width: 2, height: 1 }, 1, 1) as DeckOp & { ops: DeckOp[] }

		expect(square.family).toBe("batch")
		expect(square.ops.map(op => `${op.family}:${op.kind}`)).toEqual(["picture:crop", "shape:setXfrm"])
		expect(pictureFrameOp(slide, shape, undefined, { xfrm: box(), crop: undefined })).toBeUndefined()
	})
})

describe("crop handles", () => {
	it("crop mode follows the one selected picture and ends with any change of the selection", () => {
		const selection = createShapeSelection()

		selection.show(1 as never)
		selection.set([4, 5])
		selection.crop(4, undefined)
		expect(selection.getSnapshot().cropping).toBeUndefined()

		selection.set([4])
		selection.crop(4, { l: 1, t: 0, r: 0, b: 0 })
		expect(selection.getSnapshot().cropping).toEqual({ id: 4, crop: { l: 1, t: 0, r: 0, b: 0 } })

		selection.set([4])
		expect(selection.getSnapshot().cropping?.id).toBe(4)

		selection.endCrop()
		expect(selection.getSnapshot().cropping).toBeUndefined()

		selection.crop(4, undefined)
		selection.set([5])
		expect(selection.getSnapshot().cropping).toBeUndefined()
	})

	it("reads the crop again on a later render (an undo, Fill, Reset), and ends cropping when it cannot", async () => {
		const selection = createShapeSelection()
		const renderOf = (): SlideRender =>
			({ ref: 1, layers: [{ shape: { id: 4 }, role: "picture", box: { id: 4, xfrm: box() } }] }) as unknown as SlideRender
		const first = renderOf()
		let deckCrop: EdgeFractions | undefined = { l: 25_000, t: 0, r: 0, b: 0 }
		const read = vi.fn(() => Promise.resolve(deckCrop))

		selection.show(1 as never)
		selection.reconcile(first)
		selection.set([4])
		selection.crop(4, deckCrop, read)
		// The render cropping started from asks nothing.
		selection.reconcile(first)
		expect(read).not.toHaveBeenCalled()

		// An undo takes the crop back: the next render reads it, and a drag waits until it is in.
		deckCrop = undefined
		selection.reconcile(renderOf())
		expect(selection.getSnapshot().cropping).toEqual({ id: 4, crop: { l: 25_000, t: 0, r: 0, b: 0 }, reading: true })
		await vi.waitFor(() => {
			expect(selection.getSnapshot().cropping).toEqual({ id: 4, crop: undefined })
		})

		// A crop given meanwhile (a handle's drop) wins over a read still running.
		let answer: (crop: EdgeFractions | undefined) => void = () => undefined
		read.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)))
		selection.reconcile(renderOf())
		selection.crop(4, { l: 1, t: 0, r: 0, b: 0 })
		answer(undefined)
		await Promise.resolve()
		expect(selection.getSnapshot().cropping).toEqual({ id: 4, crop: { l: 1, t: 0, r: 0, b: 0 } })

		// No longer a picture it can read: cropping ends, the picture still selected.
		read.mockImplementationOnce(() => Promise.reject(new Error("unsupported")))
		selection.reconcile(renderOf())
		await vi.waitFor(() => {
			expect(selection.getSnapshot().cropping).toBeUndefined()
		})
		expect(selection.getSnapshot().ids).toEqual([4])
	})

	it("takes a press on a cropping picture's handle as a crop, and ends the drag in one crop and box step", () => {
		const shape = { id: 4, xfrm: box() }
		const corner = { x: 1000, y: 2000 }

		expect(handleAt([shape], corner, 10, 50, 1)).toMatchObject({ kind: "resize", handle: "nw" })
		expect(handleAt([shape], corner, 10, 50, 1, 4)).toEqual({ kind: "crop", id: 4, handle: "nw" })
		// No rotate handle while it crops.
		expect(handleAt([shape], { x: 3000, y: 1950 }, 10, 50, 1, 4)).toBeUndefined()

		const drag = new ShapeDrag({ kind: "crop", slide: 1 as never, shapes: [shape], id: 4, handle: "w", start: corner, threshold: 0 })
		const frame = drag.move({ x: 2000, y: 2000 }, { shift: false, ctrl: false, alt: false })

		expect(frame.shapes[0]?.xfrm).toMatchObject({ x: 2000, cx: 3000 })
		expect(drag.crop).toEqual({ l: 25_000, r: 0, t: 0, b: 0 })

		const op = drag.end() as DeckOp & { ops: DeckOp[] }

		expect(op.family).toBe("batch")
		expect(op.ops[0]).toMatchObject({ family: "picture", kind: "crop", target: { id: 4 }, crop: { l: 25_000 } })
		expect(op.ops[1]).toMatchObject({ family: "shape", kind: "setXfrm", xfrm: { x: 2000, cx: 3000 } })
	})
})

describe("picture format", () => {
	it("reads a source picture's and an inserted picture's own size", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never

		// png(2, 1) at 96 per inch, in points.
		expect(await pictureFormat(h.context, { slide, id: 4 })).toEqual({ size: { width: 1.5, height: 0.75 } })

		const inserted = await h.command({
			family: "picture",
			kind: "insert",
			slide,
			shape: { id: 0, name: "Picture", hidden: false, kind: "pic", xfrm: box() },
			image: image(30, 10)
		})

		expect(inserted.ok).toBe(true)

		const shapes = (await h.slide(0)).shapes
		const id = (shapes[shapes.length - 1] as ShapeNode).id

		expect((await pictureFormat(h.context, { slide, id })).size).toEqual({ width: 30, height: 10 })
	})
})

describe("picture border, effects, outline and colour", () => {
	it("saves a source picture's border, shadow, bevel, crop to shape and duotone", async () => {
		const h = await editHarness(pictureDeck(), EDIT)
		const slide = h.session.deck.slides[0] as never
		const target = { slide, id: 4 }
		const ops: DeckOp[] = [
			{
				family: "shape",
				kind: "patchLine",
				target,
				line: { w: 12_700, fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } }
			},
			{
				family: "shape",
				kind: "patchEffects",
				target,
				kinds: ["outerShdw"],
				effects: [
					{
						kind: "outerShdw",
						blurRad: 50_800,
						dist: 38_100,
						dir: 2_700_000,
						algn: "tl",
						rotWithShape: false,
						color: { kind: "srgb", rgb: "000000" }
					}
				]
			},
			{ family: "shape", kind: "setProps", target, props: { bevel: { prst: "circle", w: 76_200, h: 76_200 } } },
			{ family: "shape", kind: "setProps", target, props: { geometry: { kind: "preset", preset: "ellipse", guides: [] } } },
			{
				family: "picture",
				kind: "adjust",
				target,
				adjust: {
					duotone: [
						{ kind: "preset", name: "black" },
						{ kind: "scheme", slot: "accent1", mods: [{ name: "tint", value: 45_000 }] }
					]
				}
			}
		]
		let revision = 0

		for (const op of ops) {
			const result = await h.command(op)

			expect(result.ok).toBe(true)
			revision = (result as { revision: number }).revision
		}

		const slideXml = text((await partsOf(await saveEdits(h, revision))).get("ppt/slides/slide1.xml"))

		expect(slideXml).toContain(
			'<a:duotone><a:prstClr val="black"/><a:schemeClr val="accent1"><a:tint val="45000"/></a:schemeClr></a:duotone>'
		)
		expect(slideXml).toContain('<a:prstGeom prst="ellipse">')
		expect(slideXml).toContain('<a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>')
		expect(slideXml).toContain('<a:outerShdw blurRad="50800" dist="38100" dir="2700000" algn="tl" rotWithShape="0">')
		expect(slideXml).toContain('<a:bevelT w="76200" h="76200"')
		expect(pictureFillOf(shapeById((await h.slide(0)).shapes, 4) as ShapeNode)?.part).toBe("/ppt/media/image1.png")
	})

	const PICTURE =
		'<draw:frame draw:name="Cat" draw:style-name="gr1" svg:x="2cm" svg:y="4cm" svg:width="8cm" svg:height="4cm">' +
		'<draw:image xlink:href="Pictures/cat.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"><text:p/></draw:image></draw:frame>'

	async function odpPicture() {
		const opened = await openOdpDeck(
			odpBytes({
				automatic:
					'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none"/></style:style>',
				body: `<draw:page draw:name="One" draw:master-page-name="M">${PICTURE}</draw:page>`,
				extra: [{ name: "Pictures/cat.png", data: png(200, 100), mediaType: "image/png" }]
			})
		)
		const node = slideAt(opened, 0)
		const shape = node.shapes.find(each => each.kind === "pic")

		if (shape === undefined) throw new Error("no picture")

		return { opened, target: { slide: node.ref, id: shape.id }, shape }
	}

	it("gives an ODP picture a border and a shadow, and refuses it an outline its frame cannot have", async () => {
		const { opened, target } = await odpPicture()
		const apply = odpApplier(opened)

		expect(
			apply({ family: "shape", kind: "setProps", target, props: { geometry: { kind: "preset", preset: "ellipse", guides: [] } } })
		).toMatchObject({ reason: "unsupported" })
		expect(
			apply({
				family: "shape",
				kind: "patchLine",
				target,
				line: { w: 12_700, fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } }
			})
		).toBeUndefined()

		const { outcome, bytes } = await saveDeck(opened, changes())

		expect(outcome).toMatchObject({ kind: "written" })
		expect(odpText((await entriesOf(bytes ?? new Uint8Array())).get("content.xml"))).toContain('svg:stroke-color="#ff0000"')
	})

	it("crops an ODP picture to an aspect ratio in one step, its image's size read first", async () => {
		const { opened, target, shape } = await odpPicture()
		const xfrm = shape.xfrm

		if (xfrm === undefined) throw new Error("no box")

		const op = aspectRatioOp(target.slide, { id: target.id, xfrm }, undefined, { width: 2, height: 1 }, 1, 1)

		if (op === undefined) throw new Error("no op")

		await prepareOdpPictureOp(opened.deck, op, opened.parts.opc)
		expect(odpApplier(opened)(op)).toBeUndefined()

		const { outcome, bytes } = await saveDeck(opened, changes())

		expect(outcome).toMatchObject({ kind: "written" })

		const back = slideAt(await openOdpDeck(bytes ?? new Uint8Array()), 0).shapes.find(each => each.kind === "pic")

		expect(back?.xfrm?.cx).toBe(back?.xfrm?.cy)
		expect(pictureFillOf(back as ShapeNode)?.crop).toMatchObject({ l: 25_000, r: 25_000 })
	})
})

const SHADOW: Effect = {
	kind: "outerShdw",
	blurRad: 50_800,
	dist: 38_100,
	dir: 2_700_000,
	algn: "tl",
	rotWithShape: false,
	color: { kind: "srgb", rgb: "000000", mods: [{ name: "alpha", value: 40_000 }] }
}
const FRAME = (rgb: string, points: number): ShapePropsEdit["ln"] => ({
	w: points * 12_700,
	fill: { kind: "solid", color: { kind: "srgb", rgb } },
	join: "miter"
})
const OUTLINE = (preset: string): ShapePropsEdit["geometry"] => ({ kind: "preset", preset, guides: [] })
const REFLECTION: Effect = {
	kind: "reflection",
	blurRad: 6350,
	stA: 50_000,
	endA: 300,
	endPos: 55_000,
	dist: 0,
	dir: 5_400_000,
	sy: -100_000
}

describe("a picture the session inserted", () => {
	const shape = (): ShapeNode => ({
		id: 0,
		name: "New",
		hidden: false,
		kind: "pic",
		xfrm: box({ x: 720_000, cx: 7_200_000, cy: 3_600_000 })
	})
	const picture = (shapes: readonly ShapeNode[] | undefined): ShapeNode => {
		const found = shapes?.find(each => each.name === "New")

		if (found === undefined) throw new Error("no picture")

		return found
	}

	async function inserted(source: Uint8Array, format: "pptx" | "odp") {
		const d = await driveSession(source, format)
		const slide = d.session.deck.slides[0] as SlideRef

		expect(await d.command({ family: "picture", kind: "insert", slide, shape: shape(), image: image(200, 100) })).toMatchObject({
			ok: true
		})

		return { d, target: { slide, id: picture(d.session.deck.nodes.get(slide)?.shapes).id } }
	}

	// What the gallery's styles and the picture tools set.
	const STYLES: readonly (readonly [string, ShapePropsEdit, readonly string[]])[] = [
		[
			"a white frame",
			{ ln: FRAME("FFFFFF", 7), effects: { effects: [] }, geometry: OUTLINE("rect") },
			['<a:ln w="88900">', "<a:effectLst"]
		],
		["a shadow, no line", { ln: "none", effects: { effects: [SHADOW] }, geometry: OUTLINE("rect") }, ["<a:noFill/>", "<a:outerShdw"]],
		["a soft edge", { ln: "none", effects: { effects: [{ kind: "softEdge", rad: 127_000 }] } }, ['<a:softEdge rad="127000"']],
		[
			"a reflection, rounded",
			{ ln: "none", effects: { effects: [REFLECTION] }, geometry: OUTLINE("roundRect") },
			["<a:reflection", '"roundRect"']
		],
		[
			"rounded corners",
			{ ln: FRAME("FFFFFF", 7), effects: { effects: [] }, geometry: OUTLINE("round2DiagRect") },
			['"round2DiagRect"']
		],
		[
			"an oval",
			{ ln: FRAME("FFFFFF", 3), effects: { effects: [SHADOW] }, geometry: OUTLINE("ellipse") },
			['"ellipse"', "<a:outerShdw"]
		],
		["a bevel", { bevel: { prst: "circle", w: 76_200, h: 76_200 } }, ["<a:scene3d>", '<a:bevelT w="76200" h="76200"']]
	]

	it.each(STYLES)("saves %s given to it before the first save and after one", async (_name, props, markup) => {
		for (const saveFirst of [false, true]) {
			const { d, target } = await inserted(pictureDeck(), "pptx")

			if (saveFirst) expect((await d.save()).result).toMatchObject({ kind: "written" })

			expect(await d.command({ family: "shape", kind: "setProps", target, props })).toMatchObject({ ok: true })

			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })

			const slide = text((await partsOf(bytes as Uint8Array)).get("ppt/slides/slide1.xml"))
			const spPr = /name="New".*?(<p:spPr>.*?<\/p:spPr>)/su.exec(slide)?.[1] ?? ""

			for (const each of markup) expect(spPr).toContain(each)

			// CT_ShapeProperties' order, one outline, and no fill of the picture's behind it.
			const order = ["<a:xfrm>", "<a:prstGeom", "<a:ln", "<a:effectLst", "<a:scene3d>", "<a:sp3d"]
				.map(each => spPr.indexOf(each))
				.filter(at => at >= 0)

			expect(order).toEqual([...order].sort((a, b) => a - b))
			expect(spPr.split("<a:prstGeom")).toHaveLength(2)
			expect(spPr).not.toContain("blipFill")
			expect(picture(slideNode(await openDeck(bytes as Uint8Array), 0).shapes).xfrm).toMatchObject({ x: 720_000, cx: 7_200_000 })
		}
	})

	const ODP = odpBytes({ body: '<draw:page draw:name="One" draw:master-page-name="M"></draw:page>' })

	it("saves its border, dashes and shadow in an ODP deck, before the first save and after one", async () => {
		for (const saveFirst of [false, true]) {
			const { d, target } = await inserted(ODP, "odp")

			if (saveFirst) expect((await d.save()).result).toMatchObject({ kind: "written" })

			expect(
				await d.command({
					family: "shape",
					kind: "setProps",
					target,
					props: {
						ln: { w: 25_400, fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } }, dash: "dash" },
						effects: { effects: [SHADOW] }
					}
				})
			).toMatchObject({ ok: true })

			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })

			const back = picture(slideAt(await openOdpDeck(bytes as Uint8Array), 0).shapes)

			expect(back.props?.ln).toMatchObject({ fill: { kind: "solid", color: { rgb: "FF0000" } } })
			expect((back.props?.ln as { custDash?: unknown }).custDash).toBeDefined()
			expect(back.props?.effects?.effects).toHaveLength(1)
		}
	})

	it("has no border in an ODP deck unless it was given one", async () => {
		const { d } = await inserted(ODP, "odp")
		const { bytes } = await d.save()

		expect(picture(slideAt(await openOdpDeck(bytes as Uint8Array), 0).shapes).props?.ln).toBe("none")
	})
})
