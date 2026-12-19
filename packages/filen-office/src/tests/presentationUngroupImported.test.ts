import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import type { EmitFunction } from "../core/presentation/edit/proof"
import { ungroupOps } from "../core/presentation/edit/commands/group"
import { shownThrough } from "../core/presentation/groupSpace"
import type { ShapeNode, SlideRef, Xfrm } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, text } from "./odpWriteFixtures"
import { SOURCE_EMITTER, editHarness, shapeById } from "./presentationEditFixtures"
import { buildPptx, body, para, sp, xfrm } from "./pptxFixtures"

// Groups read from a file come apart as groups made in the editor do: each child keeps the box it showed on the slide
// (the group's offset, scale, turn and flips composed into its own), a child taking the group's fill (a:grpFill) takes
// that fill as its own, the step undoes whole, and the saved file reads back as the slide showed.

const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const BLUE = '<a:solidFill><a:srgbClr val="00ADDA"/></a:solidFill>'

function grpSp(id: number, inner: string, properties: string): string {
	return `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Group ${String(id)}"/><p:cNvGrpSpPr><a:grpSpLocks/></p:cNvGrpSpPr><p:nvPr/></p:nvGrpSpPr><p:grpSpPr bwMode="auto">${properties}</p:grpSpPr>${inner}</p:grpSp>`
}

function groupXfrm(attributes: string): string {
	return `<a:xfrm${attributes}><a:off x="5000" y="5000"/><a:ext cx="2000" cy="1000"/><a:chOff x="100" y="100"/><a:chExt cx="1000" cy="500"/></a:xfrm>`
}

const boxOf = (xfrm: Xfrm | undefined) =>
	xfrm === undefined ? undefined : { x: xfrm.x, y: xfrm.y, cx: xfrm.cx, cy: xfrm.cy, rot: xfrm.rot, flipH: xfrm.flipH, flipV: xfrm.flipV }

const treeOf = (shapes: readonly ShapeNode[]): string =>
	JSON.stringify(shapes.map(shape => [shape.id, shape.children?.map(child => child.id)]))

describe("ungrouping a group read from a pptx", () => {
	const turned = grpSp(
		10,
		sp(12, "Left", undefined, `${xfrm(100, 100, 500, 500)}${RECT}`) +
			sp(
				13,
				"Right",
				undefined,
				`<a:xfrm rot="1800000" flipV="1"><a:off x="600" y="100"/><a:ext cx="500" cy="250"/></a:xfrm>${RECT}`
			),
		groupXfrm(' rot="5400000" flipH="1"')
	)

	it("keeps each child's box on the slide through the group's offset, scale, turn and flip, and undoes whole", async () => {
		const h = await editHarness(buildPptx({ slides: [{ shapes: turned }] }), { emit: emitPptx })
		const node = await h.slide(0)
		const group = shapeById(node.shapes, 10) as ShapeNode
		const shown = (group.children ?? []).map(child => boxOf(shownThrough([group.xfrm as Xfrm], child.xfrm as Xfrm)))
		const tree = treeOf(node.shapes)

		for (const op of ungroupOps(node.ref, [{ id: 10, role: "group" }])) expect(await h.command(op)).toMatchObject({ ok: true })

		expect(node.shapes.map(shape => shape.id)).toEqual([12, 13])
		expect([12, 13].map(id => boxOf(shapeById(node.shapes, id)?.xfrm))).toEqual(shown)
		// The group's turn and flip land on each child: a quarter turn, mirrored across.
		expect(shapeById(node.shapes, 12)?.xfrm).toMatchObject({ x: 5500, y: 5500, cx: 1000, cy: 1000, rot: 5_400_000, flipH: true })

		expect(await h.undo()).toMatchObject({ ok: true, dirty: false })
		expect(treeOf(node.shapes)).toBe(tree)
		h.close()
	})

	it("saves the children where they showed, the group gone", async () => {
		const d = await driveSession(buildPptx({ slides: [{ shapes: turned }] }), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef
		const before = await pptxParts(d.session.deck)?.slide(slide)
		const group = shapeById(before?.shapes ?? [], 10) as ShapeNode
		const shown = (group.children ?? []).map(child => boxOf(shownThrough([group.xfrm as Xfrm], child.xfrm as Xfrm)))

		expect((await d.command({ family: "shape", kind: "ungroup", slide, group: 10 })).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const reopened = await driveSession(saved.bytes as Uint8Array, "pptx")
		const node = await pptxParts(reopened.session.deck)?.slide(reopened.session.deck.slides[0] as SlideRef)

		expect(node?.shapes.map(shape => [shape.id, shape.kind])).toEqual([
			[12, "sp"],
			[13, "sp"]
		])
		expect(node?.shapes.map(shape => boxOf(shape.xfrm))).toEqual(shown)
	})

	it("comes apart when the group's own markup fails the proof, its box reading back", async () => {
		const failing: EmitFunction = (family, request, ...rest) =>
			request.shape?.kind === "grpSp"
				? { kind: "markup", pieces: ['<p:grpSp xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>'] }
				: SOURCE_EMITTER(family, request, ...rest)
		const h = await editHarness(buildPptx({ slides: [{ shapes: turned }] }), { emit: failing })
		const node = await h.slide(0)
		const group = shapeById(node.shapes, 10) as ShapeNode

		expect(await h.command({ family: "shape", kind: "ungroup", slide: node.ref, group: 10 })).toMatchObject({ ok: true })
		// The proof ran before the op and locked the group.
		expect(group.lock).toBe("proofFailed")
		expect(node.shapes.map(shape => shape.id)).toEqual([12, 13])
		h.close()
	})

	it("comes apart after a save that wrote it, and undoes across the next save", async () => {
		const shapes =
			sp(12, "A", undefined, `${xfrm(100, 100, 500, 500)}${RECT}`) + sp(13, "B", undefined, `${xfrm(900, 100, 500, 500)}${RECT}`)
		const d = await driveSession(buildPptx({ slides: [{ shapes }] }), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		expect(await d.command({ family: "shape", kind: "group", slide, shapes: [12, 13], id: 20 })).toMatchObject({ ok: true })
		expect((await d.save()).result.kind).toBe("written")
		// The saved members, now inside the group, still read from the file written.
		expect(await d.command({ family: "shape", kind: "ungroup", slide, group: 20 })).toMatchObject({ ok: true })
		expect((await d.save()).result.kind).toBe("written")
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(d.session.deck.nodes.get(slide)?.shapes.map(shape => shape.id)).toEqual([12, 13])
	})
})

describe("ungrouping a pptx group whose children take its fill (a:grpFill)", () => {
	const lineFill = `${xfrm(100, 100, 500, 500)}${RECT}${BLUE}<a:ln w="9525"><a:grpFill/></a:ln>`
	const nested = grpSp(14, sp(15, "Inner", undefined, `${xfrm(700, 100, 200, 200)}${RECT}<a:grpFill/>`), `${xfrm(700, 100, 200, 200)}`)
	const filled = grpSp(
		10,
		sp(12, "Filled", undefined, `${xfrm(100, 100, 500, 500)}${RECT}<a:grpFill/>`) + sp(13, "Outlined", undefined, lineFill) + nested,
		`${groupXfrm("")}${BLUE}`
	)

	it("gives each the group's fill as its own, saves it in place of a:grpFill, and undoes to the source", async () => {
		const d = await driveSession(buildPptx({ slides: [{ shapes: filled }] }), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef
		const node = await pptxParts(d.session.deck)?.slide(slide)
		const blue = { kind: "solid", color: { kind: "srgb", rgb: "00ADDA" } }

		expect((await d.command({ family: "shape", kind: "ungroup", slide, group: 10 })).ok).toBe(true)
		expect(shapeById(node?.shapes ?? [], 12)?.props?.fill).toMatchObject(blue)
		expect(shapeById(node?.shapes ?? [], 13)?.props).toMatchObject({ ln: { w: 9525, fill: blue } })
		expect(shapeById(node?.shapes ?? [], 13)?.props?.fill).toBeUndefined()
		// The member group holds the fill its own member takes.
		expect(shapeById(node?.shapes ?? [], 14)?.props?.fill).toMatchObject(blue)
		expect(shapeById(node?.shapes ?? [], 15)?.props).toBeUndefined()

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const markup = text((await entriesOf(saved.bytes as Uint8Array)).get("ppt/slides/slide1.xml"))

		expect(markup).not.toContain('<p:cNvPr id="10"')
		expect(markup.match(/<a:grpFill\/>/gu)?.length).toBe(1)
		expect(markup).toMatch(/<p:cNvPr id="12"[\s\S]*?<a:solidFill><a:srgbClr val="00ADDA"\/><\/a:solidFill>[\s\S]*?<\/p:sp>/u)
		expect(markup).toMatch(/<p:cNvPr id="13"[\s\S]*?<a:ln w="9525"><a:solidFill><a:srgbClr val="00ADDA"\/><\/a:solidFill><\/a:ln>/u)

		expect(await d.undo()).toMatchObject({ ok: true })

		const undone = await d.save()
		const source = text((await entriesOf(buildPptx({ slides: [{ shapes: filled }] }))).get("ppt/slides/slide1.xml"))

		expect(text((await entriesOf(undone.bytes as Uint8Array)).get("ppt/slides/slide1.xml"))).toBe(source)
	})

	it("leaves a:grpFill as it is where the group has no fill of its own", async () => {
		const plain = grpSp(10, sp(12, "Filled", undefined, `${xfrm(100, 100, 500, 500)}${RECT}<a:grpFill/>`), groupXfrm(""))
		const h = await editHarness(buildPptx({ slides: [{ shapes: plain }] }), { emit: emitPptx })
		const node = await h.slide(0)

		expect(await h.command({ family: "shape", kind: "ungroup", slide: node.ref, group: 10 })).toMatchObject({ ok: true })
		expect(shapeById(node.shapes, 12)?.props).toBeUndefined()
		h.close()
	})

	it("refuses, leaving the group whole, where a child's text takes the group's fill", async () => {
		const textFill = sp(
			12,
			"Text",
			undefined,
			`${xfrm(100, 100, 500, 500)}${RECT}`,
			body(para("Hi", "", "").replace("/>", "><a:grpFill/></a:rPr>"))
		)
		const h = await editHarness(buildPptx({ slides: [{ shapes: grpSp(10, textFill, `${groupXfrm("")}${BLUE}`) }] }), { emit: emitPptx })
		const node = await h.slide(0)
		const tree = treeOf(node.shapes)

		expect(await h.command({ family: "shape", kind: "ungroup", slide: node.ref, group: 10 })).toMatchObject({ ok: false })
		expect(treeOf(node.shapes)).toBe(tree)
		h.close()
	})

	it("refuses, leaving the group whole, where a child inside mc:AlternateContent takes the group's fill", async () => {
		const inner = sp(12, "Filled", undefined, `${xfrm(100, 100, 500, 500)}${RECT}<a:grpFill/>`)
		const alternate = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" Requires="p14">${inner}</mc:Choice><mc:Fallback>${inner}</mc:Fallback></mc:AlternateContent>`
		const h = await editHarness(buildPptx({ slides: [{ shapes: grpSp(10, alternate, `${groupXfrm("")}${BLUE}`) }] }), {
			emit: emitPptx
		})
		const node = await h.slide(0)
		const tree = treeOf(node.shapes)

		expect(shapeById(node.shapes, 12)?.lock).toBe("alternateContent")
		expect(await h.command({ family: "shape", kind: "ungroup", slide: node.ref, group: 10 })).toMatchObject({
			ok: false,
			refusal: "locked"
		})
		expect(treeOf(node.shapes)).toBe(tree)
		expect(shapeById(node.shapes, 12)?.props).toBeUndefined()
		h.close()
	})

	it("refuses, leaving the group whole, where a child the proof could not write again takes the group's fill", async () => {
		// The group fails too, or its proof would cover the child.
		const failing: EmitFunction = (family, request, ...rest) =>
			request.shape?.kind === "sp" || request.shape?.kind === "grpSp"
				? {
						kind: "markup",
						pieces: [`<p:${request.shape.kind} xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`]
					}
				: SOURCE_EMITTER(family, request, ...rest)
		const deck = (spPr: string): Uint8Array =>
			buildPptx({
				slides: [
					{
						shapes: grpSp(
							10,
							sp(12, "Filled", undefined, `${xfrm(100, 100, 500, 500)}${RECT}${spPr}`),
							`${groupXfrm("")}${BLUE}`
						)
					}
				]
			})
		// Without a:grpFill the same locked child moves out of the group.
		const plain = await editHarness(deck(""), { emit: failing })
		const moved = await plain.slide(0)

		expect(await plain.command({ family: "shape", kind: "ungroup", slide: moved.ref, group: 10 })).toMatchObject({ ok: true })
		expect(shapeById(moved.shapes, 12)?.lock).toBe("proofFailed")
		plain.close()

		const h = await editHarness(deck("<a:grpFill/>"), { emit: failing })
		const node = await h.slide(0)
		const tree = treeOf(node.shapes)

		expect(await h.command({ family: "shape", kind: "ungroup", slide: node.ref, group: 10 })).toMatchObject({
			ok: false,
			refusal: "locked"
		})
		expect(shapeById(node.shapes, 12)?.lock).toBe("proofFailed")
		expect(treeOf(node.shapes)).toBe(tree)
		expect(shapeById(node.shapes, 12)?.props).toBeUndefined()
		h.close()
	})
})

describe("ungrouping a group read from an odp", () => {
	const STYLE =
		'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#3366cc"/></style:style>'
	const GROUP =
		'<draw:g draw:name="grp"><draw:custom-shape draw:name="a" draw:style-name="gr1" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>' +
		'<draw:rect draw:name="b" draw:style-name="gr1" svg:width="2cm" svg:height="2cm" draw:transform="rotate (0.5235987756) translate (8cm 8cm)"/></draw:g>'
	const SOURCE = odpBytes({ automatic: STYLE, body: `<draw:page draw:name="One" draw:master-page-name="M">${GROUP}</draw:page>` })

	it("keeps each member where it was, saves them on the page and undoes to the source", async () => {
		const d = await driveSession(SOURCE)
		const slide = d.session.deck.slides[0] as SlideRef
		const shapes = async (): Promise<readonly ShapeNode[]> => (await odpParts(d.session.deck)?.slide(slide))?.shapes ?? []
		const group = (await shapes())[0] as ShapeNode
		const shown = (group.children ?? []).map(child => boxOf(shownThrough([group.xfrm as Xfrm], child.xfrm as Xfrm)))

		expect(group.kind).toBe("grpSp")
		expect((await d.command({ family: "shape", kind: "ungroup", slide, group: group.id })).ok).toBe(true)
		expect((await shapes()).map(shape => boxOf(shape.xfrm))).toEqual(shown)

		const saved = await d.save()
		const content = text((await entriesOf(saved.bytes as Uint8Array)).get("content.xml"))

		expect(saved.result.kind).toBe("written")
		expect(content).not.toContain("<draw:g")
		expect(content).toContain('draw:transform="rotate (0.5235987756) translate (8cm 8cm)"')

		expect((await d.undo()).ok).toBe(true)
		expect(text((await entriesOf((await d.save()).bytes as Uint8Array)).get("content.xml"))).toBe(
			text((await entriesOf(SOURCE)).get("content.xml"))
		)
	})
})

describe("ungrouping a pptx group whose pictures and connectors take its fill", () => {
	const PNG = new Uint8Array([
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90,
		0x77, 0x53, 0xde, 0, 0, 0, 12, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0, 0, 3, 1, 1, 0, 0x18, 0xdd, 0x8d, 0xb0,
		0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
	])
	const blip = (rId: string): string => `<a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch>`
	const GROUP_PICTURE = `<a:blipFill>${blip("rId8")}</a:blipFill>`
	const pic = (id: number, spPr: string): string =>
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="Picture ${String(id)}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill>${blip("rId9")}</p:blipFill><p:spPr>${xfrm(100, 100, 500, 500)}${RECT}${spPr}</p:spPr></p:pic>`
	const cxnSp = (id: number, spPr: string): string =>
		`<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${String(id)}" name="Connector ${String(id)}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrm(700, 100, 300, 0)}<a:prstGeom prst="line"><a:avLst/></a:prstGeom>${spPr}</p:spPr></p:cxnSp>`
	const deck = (shapes: string): Uint8Array =>
		buildPptx({
			slides: [
				{
					shapes,
					rels: [
						["rId8", "image", "../media/image1.png"],
						["rId9", "image", "../media/image2.png"]
					]
				}
			],
			parts: { "ppt/media/image1.png": { data: PNG }, "ppt/media/image2.png": { data: PNG } }
		})
	const slideXml = async (bytes: Uint8Array): Promise<string> => text((await entriesOf(bytes)).get("ppt/slides/slide1.xml"))
	const shapeXml = (markup: string, tag: string, id: number): string =>
		markup.match(new RegExp(`<p:${tag}>(?:(?!</p:${tag}>)[\\s\\S])*?<p:cNvPr id="${String(id)}"[\\s\\S]*?</p:${tag}>`, "u"))?.[0] ?? ""

	it("gives a shape the group's picture fill as its own, its image related from the slide", async () => {
		const shapes = grpSp(
			10,
			sp(12, "Filled", undefined, `${xfrm(100, 100, 500, 500)}${RECT}<a:grpFill/>`),
			`${groupXfrm("")}${GROUP_PICTURE}`
		)
		const d = await driveSession(deck(shapes), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		expect((await d.command({ family: "shape", kind: "ungroup", slide, group: 10 })).ok).toBe(true)
		expect(shapeById(d.session.deck.nodes.get(slide)?.shapes ?? [], 12)?.props?.fill).toMatchObject({ kind: "picture" })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const markup = await slideXml(saved.bytes as Uint8Array)
		const filled = shapeXml(markup, "sp", 12)

		expect(markup).not.toContain("<a:grpFill/>")
		expect(filled).toMatch(/<p:spPr>[\s\S]*<a:blipFill[^>]*><a:blip r:embed="rId\d+"/u)

		const rId = /<a:blipFill[^>]*><a:blip r:embed="(rId\d+)"/u.exec(filled)?.[1] ?? ""
		const rels = text((await entriesOf(saved.bytes as Uint8Array)).get("ppt/slides/_rels/slide1.xml.rels"))

		expect(rels).toMatch(new RegExp(`Id="${rId}"[^>]*Target="../media/image1.png"`, "u"))
	})

	it("refuses, leaving the group and the picture's own image, where a picture's background takes the group's fill", async () => {
		for (const groupFill of [GROUP_PICTURE, BLUE]) {
			const shapes = grpSp(10, pic(12, "<a:grpFill/>"), `${groupXfrm("")}${groupFill}`)
			const h = await editHarness(deck(shapes), { emit: emitPptx })
			const node = await h.slide(0)
			const tree = treeOf(node.shapes)

			expect(await h.command({ family: "shape", kind: "ungroup", slide: node.ref, group: 10 })).toMatchObject({ ok: false })
			expect(treeOf(node.shapes)).toBe(tree)
			expect(shapeById(node.shapes, 12)?.props).toBeUndefined()
			h.close()
		}
	})

	it("gives a picture's outline the group's fill, keeping its own image", async () => {
		const shapes = grpSp(10, pic(12, '<a:ln w="9525"><a:grpFill/></a:ln>'), `${groupXfrm("")}${BLUE}`)
		const d = await driveSession(deck(shapes), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		expect((await d.command({ family: "shape", kind: "ungroup", slide, group: 10 })).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const picture = shapeXml(await slideXml(saved.bytes as Uint8Array), "pic", 12)

		expect(picture).toContain('<p:blipFill><a:blip r:embed="rId9"/>')
		expect(picture).toContain('<a:ln w="9525"><a:solidFill><a:srgbClr val="00ADDA"/></a:solidFill></a:ln>')
		expect(picture).not.toContain("grpFill")
	})

	it("refuses a picture's outline taking the group's picture fill", async () => {
		const shapes = grpSp(10, pic(12, '<a:ln w="9525"><a:grpFill/></a:ln>'), `${groupXfrm("")}${GROUP_PICTURE}`)
		const h = await editHarness(deck(shapes), { emit: emitPptx })
		const node = await h.slide(0)

		expect(await h.command({ family: "shape", kind: "ungroup", slide: node.ref, group: 10 })).toMatchObject({ ok: false })
		expect(node.shapes.map(shape => shape.id)).toEqual([10])
		h.close()
	})

	it("gives a connector's fill and outline the group's fill, saved in place of a:grpFill", async () => {
		const shapes = grpSp(10, cxnSp(12, '<a:grpFill/><a:ln w="12700"><a:grpFill/></a:ln>'), `${groupXfrm("")}${BLUE}`)
		const d = await driveSession(deck(shapes), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef
		const blue = { kind: "solid", color: { kind: "srgb", rgb: "00ADDA" } }

		expect((await d.command({ family: "shape", kind: "ungroup", slide, group: 10 })).ok).toBe(true)
		expect(shapeById(d.session.deck.nodes.get(slide)?.shapes ?? [], 12)?.props).toMatchObject({
			fill: blue,
			ln: { w: 12700, fill: blue }
		})

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const connector = shapeXml(await slideXml(saved.bytes as Uint8Array), "cxnSp", 12)

		expect(connector).not.toContain("grpFill")
		expect(connector).toContain('<a:ln w="12700"><a:solidFill><a:srgbClr val="00ADDA"/></a:solidFill></a:ln>')
		expect(connector.match(/<a:solidFill><a:srgbClr val="00ADDA"\/><\/a:solidFill>/gu)?.length).toBe(2)
	})
})

describe("ungrouping an odp group the proof could not write again", () => {
	it("refuses, its members never proved on their own", async () => {
		const group =
			'<draw:g draw:name="grp"><draw:rect draw:name="a" svg:width="2cm" svg:height="2cm" draw:transform="skewX (0.3) rotate (0.5) translate (2cm 2cm)"/>' +
			'<draw:rect draw:name="b" svg:x="6cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"/></draw:g>'
		const d = await driveSession(odpBytes({ body: `<draw:page draw:name="One" draw:master-page-name="M">${group}</draw:page>` }))
		const slide = d.session.deck.slides[0] as SlideRef
		const shapes = (await odpParts(d.session.deck)?.slide(slide))?.shapes ?? []
		const tree = treeOf(shapes)
		const id = (shapes[0] as ShapeNode).id

		expect(await d.command({ family: "shape", kind: "ungroup", slide, group: id })).toMatchObject({ ok: false })
		expect(d.session.deck.nodes.get(slide)?.shapes[0]?.lock).toBe("proofFailed")
		expect(treeOf(d.session.deck.nodes.get(slide)?.shapes ?? [])).toBe(tree)
	})
})
