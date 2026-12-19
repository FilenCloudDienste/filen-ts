import { describe, expect, it } from "vitest"
import { bytesSource, ZipArchive } from "@filen/office/core/opc"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile, reopened } from "./modelVsFile"
import { odpBytes, page } from "./odpFixtures"
import { buildPptx, sp, THEME, xfrm } from "./pptxFixtures"

// Shape Effects > Bevel: a top bevel set on a shape's a:sp3d (the rest of it kept), with a default scene where the
// shape's own spPr has none, taken off with No Bevel, undone, and refused where ODF or a group cannot hold it.

const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const SCENE = '<a:scene3d><a:camera prst="isometricLeftDown"/><a:lightRig rig="balanced" dir="tl"/></a:scene3d>'
const SOLID = '<a:sp3d extrusionH="38100" prstMaterial="plastic"><a:bevelB w="12700" h="12700" prst="angle"/></a:sp3d>'

type Drive = Awaited<ReturnType<typeof reopened>>

async function text(bytes: Uint8Array, name: string): Promise<string> {
	const zip = await ZipArchive.open(bytesSource(bytes))
	const entry = zip.get(name)

	if (entry === undefined) throw new Error(`no ${name}`)

	return new TextDecoder().decode(await zip.read(entry))
}

async function shapeOf(d: Drive, name: string): Promise<{ readonly slide: SlideRef; readonly shape: ShapeNode }> {
	if (d.session.deck.format === "odp") await odpParts(d.session.deck)?.parseAll()

	const slide = d.session.deck.slides[0] as SlideRef

	await review(d.context, slide)

	const shape = d.session.deck.nodes.get(slide)?.shapes.find(each => each.name === name)

	if (shape === undefined) throw new Error(`no ${name}`)

	return { slide, shape }
}

async function command(d: Drive, op: DeckOp): Promise<void> {
	expect(await d.command(op)).toMatchObject({ ok: true })
}

async function savedSlide(d: Drive): Promise<string> {
	const result = await d.save()

	expect(result.result.kind).toBe("written")

	const bytes = result.bytes as Uint8Array

	expect(await modelVsFile(d, bytes, "pptx")).toBe("")

	return text(bytes, "ppt/slides/slide1.xml")
}

// One shape's element of a slide's markup, by name.
function element(markup: string, name: string): string {
	return markup.split("<p:sp>").find(part => part.includes(`name="${name}"`)) ?? ""
}

function deck(theme: string = THEME, style: string = ""): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes:
					sp(2, "Plain", undefined, `${xfrm(100, 100, 1000, 500)}${RECT}`) +
					sp(3, "Solid", undefined, `${xfrm(2000, 100, 1000, 500)}${RECT}${SCENE}${SOLID}`) +
					sp(4, "Styled", undefined, `${xfrm(4000, 100, 1000, 500)}${RECT}`).replace("</p:spPr>", `</p:spPr>${style}`)
			}
		],
		parts: { "ppt/theme/theme1.xml": { data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${theme}` } }
	})
}

function bevelOf(slide: SlideRef, id: number, prst: "circle" | "coolSlant" | "none"): DeckOp {
	return {
		family: "shape",
		kind: "setProps",
		target: { slide, id },
		props: { bevel: prst === "none" ? "none" : { prst, w: 76_200, h: 50_800.4 } }
	}
}

describe("Shape Effects > Bevel", () => {
	it("pptx: a bevel on a shape with no 3D brings a default scene; undo takes both off", async () => {
		const d = await reopened(deck(), "pptx")
		const { slide, shape } = await shapeOf(d, "Plain")

		await command(d, bevelOf(slide, shape.id, "circle"))

		expect((await shapeOf(d, "Plain")).shape.props?.bevel).toEqual({ prst: "circle", w: 76_200, h: 50_800 })
		expect(await savedSlide(d)).toContain(
			'<a:scene3d><a:camera prst="orthographicFront"/><a:lightRig rig="threePt" dir="t"/></a:scene3d>' +
				'<a:sp3d><a:bevelT w="76200" h="50800" prst="circle"/></a:sp3d></p:spPr>'
		)

		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await shapeOf(d, "Plain")).shape.props?.bevel).toBeUndefined()
		expect(element(await savedSlide(d), "Plain")).not.toContain("a:sp3d")
	})

	it("pptx: a bevel keeps the shape's scene and the rest of its a:sp3d; No Bevel leaves the a:sp3d without one", async () => {
		const d = await reopened(deck(), "pptx")
		const { slide, shape } = await shapeOf(d, "Solid")

		await command(d, bevelOf(slide, shape.id, "coolSlant"))

		expect((await shapeOf(d, "Solid")).shape.props?.bevel).toEqual({ prst: "coolSlant", w: 76_200, h: 50_800 })

		const set = await savedSlide(d)

		expect(set).toContain(
			`${SCENE}<a:sp3d extrusionH="38100" prstMaterial="plastic"><a:bevelT w="76200" h="50800" prst="coolSlant"/>` +
				'<a:bevelB w="12700" h="12700" prst="angle"/></a:sp3d>'
		)
		expect(set.match(/<a:scene3d>/gu)).toHaveLength(1)

		await command(d, bevelOf(slide, shape.id, "none"))

		expect(await savedSlide(d)).toContain(`${SCENE}${SOLID}`)
	})

	it("pptx: a shape lit by its theme effect style gets a scene of its own, which a theme without one leaves lit", async () => {
		const theme = THEME.replace(
			"<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>",
			`<a:effectStyle><a:effectLst/>${SCENE}<a:sp3d><a:bevelT w="63500" h="25400"/></a:sp3d></a:effectStyle></a:effectStyleLst>`
		)
		const style =
			'<p:style><a:lnRef idx="0"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>' +
			'<a:effectRef idx="3"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"/></p:style>'
		const d = await reopened(deck(theme, style), "pptx")
		const { slide, shape } = await shapeOf(d, "Styled")
		const lit =
			'<a:scene3d><a:camera prst="orthographicFront"/><a:lightRig rig="threePt" dir="t"/></a:scene3d>' +
			'<a:sp3d><a:bevelT w="76200" h="50800" prst="circle"/></a:sp3d></p:spPr>'

		await command(d, bevelOf(slide, shape.id, "circle"))

		expect((await shapeOf(d, "Styled")).shape.props?.bevel).toEqual({ prst: "circle", w: 76_200, h: 50_800 })

		// A gallery theme's effect styles hold no a:scene3d.
		await command(d, {
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id: "slate", variant: 0 },
			slides: [...d.session.deck.slides]
		})

		expect(element(await savedSlide(d), "Styled")).toContain(lit)
	})

	it("pptx: a bevel on a group is refused (its properties hold no a:sp3d)", async () => {
		const group =
			'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="5" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
			'<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="500"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="500"/></a:xfrm></p:grpSpPr>' +
			sp(6, "Inner", undefined, `${xfrm(0, 0, 1000, 500)}${RECT}`) +
			"</p:grpSp>"
		const d = await reopened(buildPptx({ slides: [{ shapes: group }] }), "pptx")
		const { slide, shape } = await shapeOf(d, "Group")

		expect(shape.kind).toBe("grpSp")
		expect(await d.command(bevelOf(slide, shape.id, "circle"))).toMatchObject({ ok: false })
		expect(await d.command(bevelOf(slide, shape.id, "none"))).toMatchObject({ ok: false })
	})

	it("refuses a preset ST_BevelPresetType does not name, or a size out of range", async () => {
		const d = await reopened(deck(), "pptx")
		const { slide, shape } = await shapeOf(d, "Plain")
		const target = { slide, id: shape.id }
		const set = (bevel: unknown): DeckOp => ({ family: "shape", kind: "setProps", target, props: { bevel } }) as DeckOp

		expect(await d.command(set({ prst: "bubble", w: 1, h: 1 }))).toMatchObject({ ok: false })
		expect(await d.command(set({ prst: "circle", w: -1, h: 1 }))).toMatchObject({ ok: false })
		expect(await d.command(set({ prst: "circle", w: 1, h: Number.NaN }))).toMatchObject({ ok: false })
	})

	it("odp: a bevel is refused (ODF draws 3D only in a dr3d:scene)", async () => {
		const d = await reopened(
			odpBytes({
				automatic:
					'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#729fcf"/></style:style>',
				body: page(
					'<draw:custom-shape draw:name="Box" draw:style-name="gr1" svg:x="3cm" svg:y="6cm" svg:width="4cm" svg:height="2cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>'
				)
			}),
			"odp"
		)
		const { slide, shape } = await shapeOf(d, "Box")

		expect(await d.command(bevelOf(slide, shape.id, "circle"))).toMatchObject({ ok: false })
	})
})
