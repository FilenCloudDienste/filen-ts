import { describe, expect, it } from "vitest"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { emitPptx } from "../core/pptx/write/emit"
import { resolveShape } from "../core/presentation/inherit"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { driveSession } from "./odpWriteDrive"
import { editHarness, shapeById, type EditHarness } from "./presentationEditFixtures"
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
