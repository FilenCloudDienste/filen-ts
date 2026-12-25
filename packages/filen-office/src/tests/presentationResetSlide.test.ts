import { describe, expect, it } from "vitest"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { emitPptx } from "../core/pptx/write/emit"
import { resolveShape } from "../core/presentation/inherit"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, Xfrm } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import type { TextBodyProps } from "../core/drawingml/index"
import { DEFAULT_MASTER, DEFAULT_STYLES_AUTOMATIC, odpBytes, page, type OdpFixture } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, openOdpDeck, slideAt, text } from "./odpWriteFixtures"
import { editHarness, shapeById, type EditHarness } from "./presentationEditFixtures"
import { png } from "./presentationObjectsFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// Reset Slide on a pptx slide puts each placeholder back to its layout's position, size and formatting, as PowerPoint
// does: the geometry, fill, line and effects its own p:spPr holds and the box attributes of its a:bodyPr go too (its
// text and its fit stay); undo brings them back; a save writes the placeholder without them.

const EDIT = { emit: emitPptx } as never
const OWN_SPPR =
	`${xfrm(500, 600, 2000, 700)}<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>` +
	'<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:ln w="38100"><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></a:ln>'
const OWN_BODY_PR = '<a:bodyPr anchor="b" lIns="0"><a:normAutofit fontScale="90000"/></a:bodyPr>'

function deck(): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes:
					sp(2, "Title 1", 'type="title"', OWN_SPPR, body(para("Formatted"), OWN_BODY_PR)) +
					sp(3, "Content", 'idx="1"', "", body(para("Plain"))) +
					sp(4, "Box", undefined, `${xfrm(10, 10, 100, 100)}<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>`)
			}
		]
	})
}

async function shape(h: EditHarness, id: number): Promise<ShapeNode> {
	const found = shapeById((await h.slide(0)).shapes, id)

	if (found === undefined) throw new Error(`no shape ${String(id)}`)

	return found
}

function fillFrom(h: EditHarness, slide: SlideRef, node: ShapeNode): SlideRef | undefined {
	const parts = pptxParts(h.session.deck)

	return resolveShape(h.session.deck, slide, node, { document: part => parts?.document(part) }).fill?.from
}

async function slideXml(bytes: Uint8Array): Promise<string> {
	const archive = await ZipArchive.open(bytesSource(bytes))
	const entry = archive.entries.find(each => each.name === "ppt/slides/slide1.xml")

	if (entry === undefined) throw new Error("no slide1.xml")

	return new TextDecoder().decode(await archive.read(entry))
}

describe("reset slide on pptx", () => {
	it("drops a placeholder's own spPr formatting and bodyPr box attributes; undo and redo", async () => {
		const h = await editHarness(deck(), EDIT)
		const slide = (await h.slide(0)).ref

		expect(fillFrom(h, slide, await shape(h, 2))).toBe(slide)

		expect(await h.command({ family: "slide", kind: "reset", slide })).toMatchObject({ ok: true })

		const title = await shape(h, 2)

		expect(title.formatReset).toBe(true)
		expect(title.xfrm).toBeUndefined()
		expect(title.text?.bodyPr).toEqual({ autofit: "normal", fontScale: 0.9, lineSpacingReduction: 0 })
		expect(title.text?.paragraphs[0]?.runs[0]).toMatchObject({ text: "Formatted" })
		// The slide's own fill no longer applies: whatever the shape draws comes from its layout or master.
		expect(fillFrom(h, slide, title)).not.toBe(slide)
		// A placeholder with nothing of its own and a shape that is no placeholder are left alone.
		expect((await shape(h, 3)).formatReset).toBeUndefined()
		expect((await shape(h, 4)).formatReset).toBeUndefined()

		expect(await h.undo()).toMatchObject({ ok: true })

		const back = await shape(h, 2)

		expect(back.formatReset).toBeUndefined()
		expect(back.xfrm).toMatchObject({ x: 500, y: 600, cx: 2000, cy: 700 })
		expect(back.text?.bodyPr).toMatchObject({ anchor: "b", insets: { left: 0 } })
		expect(fillFrom(h, slide, back)).toBe(slide)

		expect(await h.redo()).toMatchObject({ ok: true })
		expect((await shape(h, 2)).formatReset).toBe(true)
		h.close()
	})

	it("a slide with nothing to reset pushes no step", async () => {
		const h = await editHarness(buildPptx({ slides: [{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Plain"))) }] }), EDIT)
		const slide = (await h.slide(0)).ref

		expect(await h.command({ family: "slide", kind: "reset", slide })).toMatchObject({ ok: true, dirty: false })
		h.close()
	})

	it("a save writes the placeholder without its own formatting, its text and fit kept", async () => {
		const d = await driveSession(deck(), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await pptxParts(d.session.deck)?.slide(slide)

		expect(await d.command({ family: "slide", kind: "reset", slide })).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const xml = await slideXml(saved.bytes as Uint8Array)
		const title = /<p:sp>(?:(?!<\/p:sp>).)*?name="Title 1".*?<\/p:sp>/su.exec(xml)?.[0] ?? ""
		const box = /<p:sp>(?:(?!<\/p:sp>).)*?name="Box".*?<\/p:sp>/su.exec(xml)?.[0] ?? ""

		expect(title).toContain("Formatted")
		expect(title).not.toContain("ellipse")
		expect(title).not.toContain("00FF00")
		expect(title).not.toContain("<a:ln")
		expect(title).not.toContain("<a:xfrm")
		expect(title).not.toContain('anchor="b"')
		expect(title).toContain('fontScale="90000"')
		expect(box).toContain("FF0000")
	})

	it("a placeholder whose only own formatting is a text warp or 3-D text in its bodyPr is reset; a save drops them", async () => {
		const WARPED =
			'<a:bodyPr horzOverflow="clip"><a:prstTxWarp prst="textArchUp"><a:avLst/></a:prstTxWarp><a:normAutofit/>' +
			'<a:scene3d><a:camera prst="orthographicFront"/><a:lightRig rig="threePt" dir="t"/></a:scene3d><a:sp3d extrusionH="57150"/></a:bodyPr>'
		const warped = (): Uint8Array =>
			buildPptx({ slides: [{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Arched"), WARPED)) }] })

		const h = await editHarness(warped(), EDIT)
		const slide = (await h.slide(0)).ref

		expect(await h.command({ family: "slide", kind: "reset", slide })).toMatchObject({ ok: true, dirty: true })
		expect((await shape(h, 2)).formatReset).toBe(true)
		h.close()

		const d = await driveSession(warped(), "pptx")
		const ref = d.session.deck.slides[0] as SlideRef

		await pptxParts(d.session.deck)?.slide(ref)

		expect(await d.command({ family: "slide", kind: "reset", slide: ref })).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const xml = await slideXml(saved.bytes as Uint8Array)

		expect(xml).toContain("Arched")
		expect(xml).toContain("<a:normAutofit/>")
		expect(xml).not.toContain("prstTxWarp")
		expect(xml).not.toContain("scene3d")
		expect(xml).not.toContain("sp3d")
		expect(xml).not.toContain("horzOverflow")
	})
})

// A setText of the shape's own text with `bodyPr` set over its box attributes, as the text area controls send it.
function withBody(slide: SlideRef, node: ShapeNode, bodyPr: Partial<TextBodyProps>): DeckOp {
	const text = node.text ?? never()

	return { family: "text", kind: "setText", target: { slide, id: node.id }, body: { ...text, bodyPr: { ...text.bodyPr, ...bodyPr } } }
}

describe("reset slide on a placeholder without source formatting", () => {
	it("drops the box attributes set after an earlier reset; undo and redo", async () => {
		const h = await editHarness(deck(), EDIT)
		const slide = (await h.slide(0)).ref

		await h.command({ family: "slide", kind: "reset", slide })
		await h.command(withBody(slide, await shape(h, 2), { anchor: "b" }))
		expect(await h.command({ family: "slide", kind: "reset", slide })).toMatchObject({ ok: true, dirty: true })
		expect((await shape(h, 2)).text?.bodyPr).toEqual({ autofit: "normal", fontScale: 0.9, lineSpacingReduction: 0 })
		// Nothing left to reset: no step, so the undo is the one before's.
		await h.command({ family: "slide", kind: "reset", slide })
		await h.undo()
		expect((await shape(h, 2)).text?.bodyPr).toMatchObject({ anchor: "b" })
		h.close()
	})

	it("drops them on a slide added in the session; an undo brings them back", async () => {
		const h = await editHarness(deck(), EDIT)
		const layout = h.session.deck.layouts[0] ?? never()

		await h.command({ family: "slide", kind: "add", at: 1, layout })

		const added = await h.slide(1)
		const title = (): ShapeNode => added.shapes.find(each => each.ph?.type === "title") ?? never()

		await h.command(withBody(added.ref, title(), { anchor: "b" }))
		expect(title().text?.bodyPr.anchor).toBe("b")
		expect(await h.command({ family: "slide", kind: "reset", slide: added.ref })).toMatchObject({ ok: true, dirty: true })
		expect(title().text?.bodyPr.anchor).toBeUndefined()
		await h.undo()
		expect(title().text?.bodyPr.anchor).toBe("b")
		h.close()
	})
})

describe("reset slide on odp", () => {
	const OWN =
		'draw:textarea-vertical-align="bottom" draw:textarea-horizontal-align="center" fo:padding-left="3cm" fo:padding-top="1cm" ' +
		'draw:auto-grow-width="true" style:writing-mode="tb-rl"'
	const odp = (own: string, children = "", type = "title", more: Partial<OdpFixture> = {}): Uint8Array =>
		odpBytes({
			...more,
			automatic: `<style:style style:name="pr1" style:family="presentation"><style:graphic-properties ${own}>${children}</style:graphic-properties></style:style>`,
			body: page(
				`<draw:frame draw:name="T" presentation:style-name="pr1" presentation:class="${type}" svg:x="2cm" svg:y="1cm" svg:width="24cm" svg:height="3cm"><draw:text-box><text:p>Hi</text:p></draw:text-box></draw:frame>`
			)
		})

	async function open(bytes: Uint8Array) {
		const h = await driveSession(bytes)
		const ref = h.session.deck.slides[0] ?? never()

		await odpParts(h.session.deck)?.slide(ref)

		const title = (): ShapeNode => h.session.deck.nodes.get(ref)?.shapes[0] ?? never()

		return { h, ref, title, shown: (): TextBodyProps => resolveShape(h.session.deck, ref, title()).bodyPr }
	}

	it("puts the text area back to the master's, on screen and in the file", async () => {
		const plain = (await open(odp(""))).shown()
		const { h, ref, title, shown } = await open(odp(OWN, '<style:columns fo:column-count="2" fo:column-gap="1cm"/>'))
		const before = structuredClone(title())

		expect(shown()).toMatchObject({ anchor: "b", anchorCenter: true, wrap: false, vertical: "vert", columns: 2 })
		expect(await h.command({ family: "slide", kind: "reset", slide: ref })).toMatchObject({ ok: true, dirty: true })
		expect(shown()).toEqual(plain)

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")
		expect((await open(saved.bytes ?? never())).shown()).toEqual(plain)

		// An undo after the save puts it all back, and the next save writes it.
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(title().text?.bodyPr).toEqual(before.text?.bodyPr)

		const again = await h.save()

		expect(again.result.kind).toBe("written")
		expect((await open(again.bytes ?? never())).shown()).toMatchObject({
			anchor: "b",
			anchorCenter: true,
			wrap: false,
			vertical: "vert",
			columns: 2,
			insets: before.text?.bodyPr.insets
		})
	})

	it("saves after an anchor set in the session was reset", async () => {
		const { h, ref, title, shown } = await open(odp('draw:fill="solid" draw:fill-color="#ff0000"'))
		const anchor = shown().anchor

		await h.command(withBody(ref, title(), { anchor: "b" }))
		await h.command({ family: "slide", kind: "reset", slide: ref })
		expect(shown().anchor).toBe(anchor)

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")
		expect((await open(saved.bytes ?? never())).shown().anchor).toBe(anchor)
	})

	it("states what the master's frame has of its own, which the named style does not give", async () => {
		const master = DEFAULT_MASTER.replace('presentation:class="title"', 'presentation:class="title" presentation:style-name="Mt"')
		const { h, ref, shown } = await open(
			odp('draw:textarea-vertical-align="top"', "", "title", {
				masters: master,
				stylesAutomatic: `${DEFAULT_STYLES_AUTOMATIC}<style:style style:name="Mt" style:family="presentation"><style:graphic-properties draw:textarea-vertical-align="bottom" fo:padding-left="0.25cm"/></style:style>`
			})
		)

		expect(shown()).toMatchObject({ anchor: "t", insets: { left: 0 } })
		await h.command({ family: "slide", kind: "reset", slide: ref })
		expect(shown()).toMatchObject({ anchor: "b", insets: { left: expect.closeTo(9.449, 3) as number } })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")
		expect((await open(saved.bytes ?? never())).shown()).toMatchObject({
			anchor: "b",
			insets: { left: expect.closeTo(9.449, 3) as number }
		})
	})

	it("leaves the text area of a placeholder the master has nothing for, on screen and in the file", async () => {
		const { h, ref, shown } = await open(odp(`${OWN} draw:fill="solid" draw:fill-color="#ff0000"`, "", "header"))
		const before = shown()

		await h.command({ family: "slide", kind: "reset", slide: ref })
		expect(shown()).toEqual(before)

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")
		expect((await open(saved.bytes ?? never())).shown()).toEqual(before)
	})

	it.each([
		["before a save", [], []],
		["undone after its save", ["save", "undo"], []],
		["saved, the copy too", ["save"], ["save"]]
	] as const)("a copy of the slide can be edited and saved, the reset %s", async (_name, between, after) => {
		const { h, ref } = await open(odp(OWN))
		const step = async (steps: readonly ("save" | "undo")[]): Promise<void> => {
			for (const each of steps)
				if (each === "save") expect((await h.save()).result.kind).toBe("written")
				else expect(await h.undo()).toMatchObject({ ok: true })
		}

		await h.command({ family: "slide", kind: "reset", slide: ref })
		await step(between)
		await h.command({ family: "slide", kind: "duplicate", slide: ref })
		await step(after)

		const copy = h.session.deck.slides[1] ?? never()
		const copied = (): ShapeNode => h.session.deck.nodes.get(copy)?.shapes[0] ?? never()
		const looks = resolveShape(h.session.deck, copy, copied()).bodyPr

		expect(
			await h.command({ family: "shape", kind: "setAlt", target: { slide: copy, id: copied().id }, alt: { descr: "A title" } })
		).toMatchObject({ ok: true })

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const file = await open(saved.bytes ?? never())
		const written = file.h.session.deck.slides[1] ?? never()

		await odpParts(file.h.session.deck)?.slide(written)

		const read = file.h.session.deck.nodes.get(written)?.shapes[0] ?? never()

		expect(read.alt?.descr).toBe("A title")
		expect(resolveShape(file.h.session.deck, written, read).bodyPr).toEqual(looks)
	})

	it("leaves a text area that is the master's as it reads", async () => {
		const { h, ref, title } = await open(odp('draw:fill="solid" draw:fill-color="#ff0000"'))
		const bodyPr = title().text?.bodyPr

		await h.command({ family: "slide", kind: "reset", slide: ref })
		expect(title().text?.bodyPr).toBe(bodyPr)
	})
})

// ODF has no inherited boxes: a reset ODP placeholder is put on its master page's frame, or on its page layout's box when
// that lies on the page, and the save writes it there without presentation:user-transformed.
describe("reset slide on an ODP", () => {
	const CM = 360_000
	// 28 × 15.75 cm (16:9), its master's frames on it; its page layout's boxes LibreOffice's 4:3 ones, off the page.
	const MASTER =
		'<style:master-page style:name="M" style:page-layout-name="PM1">' +
		'<draw:frame presentation:class="title" svg:x="2cm" svg:y="1cm" svg:width="24cm" svg:height="3cm"><draw:text-box/></draw:frame>' +
		'<draw:frame presentation:class="outline" svg:x="2cm" svg:y="4cm" svg:width="24cm" svg:height="10cm"><draw:text-box/></draw:frame></style:master-page>'
	const layout = (name: string, boxes: readonly (readonly [string, string])[]): string =>
		`<style:presentation-page-layout style:name="${name}">${boxes
			.map(([object, box]) => {
				const [x, y, width, height] = box.split(" ")

				return `<presentation:placeholder presentation:object="${object}" svg:x="${x}" svg:y="${y}" svg:width="${width}" svg:height="${height}"/>`
			})
			.join("")}</style:presentation-page-layout>`
	const STYLES =
		layout("AL1", [
			["title", "2.058cm 1.743cm 23.912cm 3.507cm"],
			["outline", "2.058cm 5.838cm 23.912cm 13.23cm"]
		]) +
		layout("AL2", [
			["title", "2cm 1cm 24cm 3cm"],
			["outline", "2cm 5cm 11cm 9cm"],
			["outline", "15cm 5cm 11cm 9cm"]
		]) +
		layout("AL3", [["outline", "2cm 5cm 11cm 30cm"]]) +
		// As LibreOffice writes them: content over content's second height is negative, as is the second width of two columns.
		layout("AL4", [
			["title", "2.058cm 1.743cm 23.912cm 3.507cm"],
			["outline", "2.058cm 5.838cm 11.669cm 9.23cm"],
			["outline", "14.311cm 5.838cm -0.585cm 9.23cm"]
		]) +
		layout("AL5", [
			["title", "2.058cm 1.743cm 23.912cm 3.507cm"],
			["outline", "2.058cm 5.838cm 23.912cm 6.311cm"],
			["outline", "2.058cm 12.748cm 23.912cm -0.601cm"]
		]) +
		layout("AL6", [
			["graphic", "2cm 5cm 11cm 9cm"],
			["outline", "15cm 5cm 11cm 9cm"]
		])
	const frame = (name: string, kind: string, box: string, more = ""): string =>
		`<draw:frame draw:name="${name}" presentation:class="${kind}" ${box}${more}><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame>`
	const AT = 'svg:x="1cm" svg:y="1cm" svg:width="5cm" svg:height="3cm"'
	const deckOf = (shapes: string, pageLayout = "AL1", masters = MASTER): Uint8Array =>
		odpBytes({
			automatic:
				'<style:style style:name="red" style:family="presentation"><style:graphic-properties draw:fill="solid" draw:fill-color="#ff0000"/></style:style>',
			styles: STYLES,
			stylesAutomatic:
				'<style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm"/></style:page-layout>',
			masters,
			extra: [{ name: "Pictures/cat.png", data: png(20, 10), mediaType: "image/png" }],
			body: `<draw:page draw:name="One" draw:master-page-name="M" presentation:presentation-page-layout-name="${pageLayout}">${shapes}</draw:page>`
		})
	const open = async (bytes: Uint8Array) => {
		const d = await driveSession(bytes)
		const slide = d.session.deck.slides[0] as SlideRef
		const named = async (name: string): Promise<ShapeNode> =>
			((await odpParts(d.session.deck)?.slide(slide))?.shapes ?? []).find(each => each.name === name) as ShapeNode
		const move = async (name: string, change: Partial<Xfrm>) => {
			const target = await named(name)

			expect(
				await d.command({
					family: "shape",
					kind: "setXfrm",
					target: { slide, id: target.id },
					xfrm: { ...(target.xfrm as Xfrm), ...change }
				})
			).toMatchObject({ ok: true })
		}
		const reset = async () => {
			await named("Title")

			return d.command({ family: "slide", kind: "reset", slide })
		}
		// A save's page: its markup, and the box each name reads back at.
		const saved = async () => {
			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })

			const shapes = slideAt(await openOdpDeck(bytes as Uint8Array), 0).shapes

			return {
				xml: text((await entriesOf(bytes as Uint8Array)).get("content.xml")),
				box: (name: string): Xfrm | undefined => shapes.find(each => each.name === name)?.xfrm
			}
		}

		return { d, named, move, reset, saved }
	}
	const emu = (cm: number): number => Math.round(cm * CM)
	const box = (x: number, y: number, cx: number, cy: number) => ({ x: emu(x), y: emu(y), cx: emu(cx), cy: emu(cy), rot: 0 })
	const contentOf = async (bytes: Uint8Array): Promise<string> => text((await entriesOf(bytes)).get("content.xml"))

	it("puts a moved title and outline back on the master's frames, on screen and in the file, whatever 4:3 layout it names", async () => {
		const h = await open(deckOf(frame("Title", "title", AT) + frame("Body", "outline", AT, ' presentation:user-transformed="true"')))

		await h.move("Title", { x: 10 * CM })
		expect((await h.saved()).xml.match(/presentation:user-transformed="true"/gu)).toHaveLength(2)
		expect(await h.reset()).toMatchObject({ ok: true, dirty: true })
		expect((await h.named("Title")).xfrm).toMatchObject(box(2, 1, 24, 3))

		// The box alone is reset: written, not "unchanged".
		const after = await h.saved()

		expect(after.box("Title")).toMatchObject(box(2, 1, 24, 3))
		expect(after.box("Body")).toMatchObject(box(2, 4, 24, 10))
		expect(after.xml).not.toContain("presentation:user-transformed")
	})

	it("undone after its save, writes the boxes and marks the file had", async () => {
		const source = deckOf(frame("Title", "title", AT) + frame("Body", "outline", AT, ' presentation:user-transformed="true"'))
		const h = await open(source)

		await h.move("Title", { x: 10 * CM })

		const moved = await h.saved()

		expect(await h.reset()).toMatchObject({ ok: true })
		await h.saved()
		expect(await h.d.undo()).toMatchObject({ ok: true })

		const back = await h.saved()

		expect(back.box("Title")).toEqual(moved.box("Title"))
		expect(back.xml.match(/presentation:user-transformed="true"/gu)).toHaveLength(2)
		expect(await h.d.undo()).toMatchObject({ ok: true })

		const first = await h.saved()

		expect(/<draw:frame draw:name="Title"[^>]*>/u.exec(first.xml)?.[0]).toBe(
			/<draw:frame draw:name="Title"[^>]*>/u.exec(await contentOf(source))?.[0]
		)
	})

	it("keeps the mark of a placeholder moved off its layout's box and back by an undo", async () => {
		const source = deckOf(
			frame("Title", "title", 'svg:x="2cm" svg:y="1cm" svg:width="24cm" svg:height="3cm"', ' presentation:user-transformed="true"')
		)
		const h = await open(source)

		await h.move("Title", { x: 10 * CM })
		await h.saved()
		expect(await h.d.undo()).toMatchObject({ ok: true })
		expect((await h.saved()).xml).toBe(await contentOf(source))
	})

	it("resets a placeholder's own fill and its turn with its box", async () => {
		const h = await open(
			deckOf(
				frame(
					"Title",
					"title",
					'svg:width="5cm" svg:height="3cm" draw:transform="rotate (0.5235987756) translate (5cm 8cm)"',
					' presentation:style-name="red"'
				)
			)
		)

		await h.named("Title")
		expect(await h.reset()).toMatchObject({ ok: true })

		const after = await h.saved()

		expect(after.box("Title")).toMatchObject(box(2, 1, 24, 3))
		expect(/<draw:frame draw:name="Title"[^>]*>/u.exec(after.xml)?.[0]).not.toContain("draw:transform")
	})

	it("keeps a picture placeholder's image, fitted into the box in its proportions", async () => {
		const h = await open(
			deckOf(
				frame("Title", "title", AT) +
					`<draw:frame draw:name="Cat" presentation:class="graphic" ${AT}><draw:image xlink:href="Pictures/cat.png" xlink:type="simple"/></draw:frame>`
			)
		)

		await h.named("Cat")
		expect(await h.reset()).toMatchObject({ ok: true })
		expect((await h.named("Cat")).props?.fill).toMatchObject({ kind: "picture", part: "/Pictures/cat.png" })
		// 5 × 3 cm in the outline's 24 × 10 cm.
		expect((await h.saved()).box("Cat")).toMatchObject({ y: 4 * CM, cx: 6_000_000, cy: 10 * CM, x: 2 * CM + (24 * CM - 6_000_000) / 2 })
	})

	it("gives each of several content placeholders at one place its page layout's box, in order", async () => {
		const h = await open(deckOf(frame("Title", "title", AT) + frame("Left", "outline", AT) + frame("Right", "outline", AT), "AL2"))

		expect(await h.reset()).toMatchObject({ ok: true })

		const after = await h.saved()

		expect(after.box("Left")).toMatchObject(box(2, 5, 11, 9))
		expect(after.box("Right")).toMatchObject(box(15, 5, 11, 9))
	})

	// A set with a box off the page or without a size is the generic one: taking part of it would misalign the others.
	for (const [label, pageLayout, first, second] of [
		["two columns", "AL4", 'svg:x="1.4cm" svg:y="4cm" svg:width="12cm"', 'svg:x="14.3cm" svg:y="4cm" svg:width="12cm"'],
		["content over content", "AL5", 'svg:x="1.4cm" svg:y="4cm" svg:width="25cm"', 'svg:x="1.4cm" svg:y="8.5cm" svg:width="25cm"']
	] as const)
		it(`keeps the boxes of ${label} whose page layout holds no usable box for one of them`, async () => {
			const h = await open(
				deckOf(
					frame("Title", "title", AT) +
						frame("First", "outline", `${first} svg:height="4cm"`) +
						frame("Second", "outline", `${second} svg:height="4cm"`),
					pageLayout
				)
			)
			const before = [(await h.named("First")).xfrm, (await h.named("Second")).xfrm]

			expect(await h.reset()).toMatchObject({ ok: true })

			const after = await h.saved()

			expect(after.box("Title")).toMatchObject(box(2, 1, 24, 3))
			expect([after.box("First"), after.box("Second")]).toEqual(before)
		})

	it("puts content of another kind and order than its page layout's into the box of its kind", async () => {
		const h = await open(
			deckOf(
				frame("Body", "outline", AT) +
					`<draw:frame draw:name="Cat" presentation:class="graphic" ${AT}><draw:image xlink:href="Pictures/cat.png" xlink:type="simple"/></draw:frame>`,
				"AL6"
			)
		)

		await h.named("Body")
		expect(await h.reset()).toMatchObject({ ok: true })

		const after = await h.saved()

		expect(after.box("Body")).toMatchObject(box(15, 5, 11, 9))
		// 5 × 3 cm in 11 × 9 cm.
		expect(after.box("Cat")).toMatchObject({ x: 2 * CM, cx: 11 * CM, cy: 6.6 * CM })
	})

	it("puts two outlines stacked in another order than their page layout's into the boxes they are nearest to", async () => {
		const h = await open(
			deckOf(
				frame("Right", "outline", 'svg:x="16cm" svg:y="5cm" svg:width="10cm" svg:height="8cm"') +
					frame("Left", "outline", 'svg:x="3cm" svg:y="5cm" svg:width="10cm" svg:height="8cm"'),
				"AL2"
			)
		)

		await h.named("Left")
		expect(await h.reset()).toMatchObject({ ok: true })

		const after = await h.saved()

		expect(after.box("Left")).toMatchObject(box(2, 5, 11, 9))
		expect(after.box("Right")).toMatchObject(box(15, 5, 11, 9))
		expect(after.xml).not.toContain("presentation:user-transformed")
	})

	it("keeps the one content placeholder left of two in its column", async () => {
		const RIGHT = 'svg:x="16cm" svg:y="4cm" svg:width="10cm" svg:height="8cm"'
		const usable = await open(deckOf(frame("Right", "outline", RIGHT), "AL2"))

		await usable.named("Right")
		expect(await usable.reset()).toMatchObject({ ok: true })
		expect((await usable.saved()).box("Right")).toMatchObject(box(15, 5, 11, 9))

		const generic = await open(deckOf(frame("Title", "title", AT) + frame("Right", "outline", RIGHT), "AL4"))
		const before = (await generic.named("Right")).xfrm

		expect(await generic.reset()).toMatchObject({ ok: true })
		expect((await generic.saved()).box("Right")).toEqual(before)
	})

	it("leaves a placeholder where it is when no layout box of its lies on the page", async () => {
		const h = await open(
			deckOf(
				frame("Title", "title", AT) + frame("Body", "outline", AT),
				"AL3",
				'<style:master-page style:name="M" style:page-layout-name="PM1"/>'
			)
		)
		const before = (await h.named("Body")).xfrm

		expect(await h.reset()).toMatchObject({ ok: true })
		expect((await h.named("Body")).xfrm).toEqual(before)
		expect((await h.named("Title")).xfrm).toMatchObject(box(1, 1, 5, 3))
	})

	it("writes the layout's box for a placeholder left without one of its own", async () => {
		const h = await open(deckOf(frame("Title", "title", AT), "AL2"))
		const title = await h.named("Title")
		const slide = h.d.session.deck.slides[0] as SlideRef

		expect(
			await h.d.command({ family: "shape", kind: "setXfrm", target: { slide, id: title.id }, xfrm: undefined } as DeckOp)
		).toMatchObject({ ok: true })
		expect((await h.saved()).box("Title")).toMatchObject(box(2, 1, 24, 3))
	})

	// A slide added this session, before its first save: its placeholders have no box of their own, drawn at the page
	// layout's.
	const added = async (pageLayout: string) => {
		const h = await open(deckOf(frame("Title", "title", AT), pageLayout))
		const { deck: model } = h.d.session
		const layoutRef = (await odpParts(model)?.slide(model.slides[0] as SlideRef))?.parent as SlideRef

		expect(await h.d.command({ family: "slide", kind: "add", at: 1, layout: layoutRef })).toMatchObject({ ok: true })

		const slide = model.slides[1] as SlideRef
		const shapes = () => model.nodes.get(slide)?.shapes ?? []
		const move = async (index: number, at: Omit<Xfrm, "flipH" | "flipV">) =>
			expect(
				await h.d.command({
					family: "shape",
					kind: "setXfrm",
					target: { slide, id: (shapes()[index] as ShapeNode).id },
					xfrm: { ...at, flipH: false, flipV: false }
				})
			).toMatchObject({ ok: true })
		const saved = async () => {
			const { result, bytes } = await h.d.save()

			expect(result).toMatchObject({ kind: "written" })

			return slideAt(await openOdpDeck(bytes as Uint8Array), 1).shapes.map(each => each.xfrm)
		}

		return { d: h.d, shapes, move, saved, reset: () => h.d.command({ family: "slide", kind: "reset", slide }) }
	}

	for (const moved of [false, true])
		it(`puts the placeholders of a slide just added on the master's frames${moved ? ", its title moved first" : ""}`, async () => {
			const h = await added("AL1")

			expect(h.shapes().map(each => each.xfrm)).toEqual([undefined, undefined])
			if (moved) await h.move(0, box(1, 1, 5, 3))

			const before = h.shapes().map(each => each.xfrm)

			expect(await h.reset()).toMatchObject({ ok: true, dirty: true })
			expect(h.shapes().map(each => each.xfrm)).toMatchObject([box(2, 1, 24, 3), box(2, 4, 24, 10)])
			expect(await h.saved()).toMatchObject([box(2, 1, 24, 3), box(2, 4, 24, 10)])
			expect(await h.d.undo()).toMatchObject({ ok: true })
			expect(h.shapes().map(each => each.xfrm)).toEqual(before)
			expect((await h.saved())[1]).toMatchObject(box(2.058, 5.838, 23.912, 13.23))
		})

	it("leaves the placeholders of a slide just added that are drawn at their boxes without one of their own", async () => {
		const h = await added("AL2")

		expect(await h.reset()).toMatchObject({ ok: true })
		expect(h.shapes().map(each => each.xfrm)).toEqual([undefined, undefined, undefined])
	})

	it("puts a column of a slide just added back beside the one still at its layout's box", async () => {
		const h = await added("AL2")

		// The first column, moved next to the second.
		await h.move(1, box(14, 5, 11, 9))
		expect(await h.reset()).toMatchObject({ ok: true })
		expect(await h.saved()).toMatchObject([box(2, 1, 24, 3), box(2, 5, 11, 9), box(15, 5, 11, 9)])
	})
})

function never(): never {
	throw new Error("unreachable")
}
