import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { openPptx } from "../core/pptx/package"
import { pasteShapesOp } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Deck, ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import type { CommandResult } from "../dom/presentation/protocol"
import { DEFAULT_SHOW_OPTIONS, ShowNavigator, type ShowPosition } from "../react/presentation/show/timeline"
import { importedSlideParts } from "../core/pptx/write/importSlide"
import { parseXml } from "../core/xml/index"
import { isRefused } from "../core/presentation/refusal"
import { review } from "../dom/presentation/engine/review"
import { presentationActions, type PresentationJump } from "../react/presentation/links"
import { driveSession } from "./odpWriteDrive"
import { modelVsFile } from "./modelVsFile"
import { editHarness } from "./presentationEditFixtures"
import { buildPptx, type FixtureOptions } from "./pptxFixtures"
import { partsOf, saveEdits, text } from "./pptxWriteFixtures"

// PowerPoint Zoom objects (slide, section and summary zoom): read from their Fallback pictures, their slide jumps
// given the zoom of the Choice, played by the show as a run that returns, moved and resized in every branch.

const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
const PSLZ = "http://schemas.microsoft.com/office/powerpoint/2016/slidezoom"
const PSEZ = "http://schemas.microsoft.com/office/powerpoint/2016/sectionzoom"
const PSUZ = "http://schemas.microsoft.com/office/powerpoint/2016/summaryzoom"
const P166 = "http://schemas.microsoft.com/office/powerpoint/2016/6/main"
const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
const SECTION_A = "{11111111-1111-1111-1111-111111111111}"
const SECTION_B = "{22222222-2222-2222-2222-222222222222}"

function zmPr(returnToParent: string | undefined, x: number, y: number, cx: number, cy: number): string {
	return (
		`<p166:zmPr xmlns:p166="${P166}" id="{33333333-3333-3333-3333-333333333333}"${returnToParent === undefined ? "" : ` returnToParent="${returnToParent}"`}>` +
		'<p166:blipFill><a:blip r:embed="rId40"/><a:stretch><a:fillRect/></a:stretch></p166:blipFill>' +
		`<p166:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p166:spPr></p166:zmPr>`
	)
}

function frame(id: number, uri: string, prefix: string, objects: string, cy = 1000000): string {
	return (
		`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:${prefix}="${uri}" Requires="${prefix}">` +
		`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Zoom ${id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
		`<p:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="2000000" cy="${cy}"/></p:xfrm>` +
		`<a:graphic><a:graphicData uri="${uri}">${objects}</a:graphicData></a:graphic></p:graphicFrame></mc:Choice>`
	)
}

function picture(id: number, rel: string | undefined, x = 1000000, y = 1000000, cx = 2000000, cy = 1000000): string {
	const link = rel === undefined ? "" : `<a:hlinkClick r:id="${rel}" action="ppaction://hlinksldjump"/>`

	return (
		`<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Zoom ${id}">${link}</p:cNvPr><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
		'<p:blipFill><a:blip r:embed="rId40"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
		`<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
	)
}

function group(id: number, members: string): string {
	return (
		`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${id}" name="Zoom ${id}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
		'<p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="2000000" cy="1000000"/><a:chOff x="1000000" y="1000000"/><a:chExt cx="2000000" cy="1000000"/></a:xfrm></p:grpSpPr>' +
		`${members}</p:grpSp>`
	)
}

const SLIDE_ZOOM = (returnToParent: string | undefined): string =>
	frame(
		4,
		PSLZ,
		"pslz",
		`<pslz:sldZm><pslz:sldZmObj sldId="258">${zmPr(returnToParent, 0, 0, 2000000, 1000000)}</pslz:sldZmObj></pslz:sldZm>`
	) + `<mc:Fallback>${picture(4, "rId31")}</mc:Fallback></mc:AlternateContent>`

const SECTION_ZOOM =
	frame(
		5,
		PSEZ,
		"psez",
		`<psez:sectionZm><psez:sectionZmObj sectionId="${SECTION_B}">${zmPr("0", 0, 0, 2000000, 1000000)}</psez:sectionZmObj></psez:sectionZm>`
	) + `<mc:Fallback>${picture(5, "rId32")}</mc:Fallback></mc:AlternateContent>`

const SUMMARY_ZOOM =
	frame(
		6,
		PSUZ,
		"psuz",
		"<psuz:summaryZm>" +
			`<psuz:summaryZmObj sectionId="${SECTION_A}">${zmPr(undefined, 0, 0, 1000000, 1000000)}</psuz:summaryZmObj>` +
			`<psuz:summaryZmObj sectionId="${SECTION_B}">${zmPr(undefined, 1000000, 0, 1000000, 1000000)}</psuz:summaryZmObj>` +
			"</psuz:summaryZm>"
	) +
	'<mc:Fallback><p:grpSp><p:nvGrpSpPr><p:cNvPr id="6" name="Zoom 6"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
	'<p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="2000000" cy="1000000"/><a:chOff x="1000000" y="1000000"/><a:chExt cx="2000000" cy="1000000"/></a:xfrm></p:grpSpPr>' +
	`${picture(7, "rId30", 1000000, 1000000, 1000000, 1000000)}${picture(8, "rId32", 2000000, 1000000, 1000000, 1000000)}</p:grpSp></mc:Fallback></mc:AlternateContent>`

// A summary zoom of two rows: the second thumbnail's frame-space box lies inside the frame's slide-space box.
const SUMMARY_ZOOM_ROWS =
	frame(
		6,
		PSUZ,
		"psuz",
		"<psuz:summaryZm>" +
			`<psuz:summaryZmObj sectionId="${SECTION_A}">${zmPr(undefined, 0, 0, 1000000, 1000000)}</psuz:summaryZmObj>` +
			`<psuz:summaryZmObj sectionId="${SECTION_B}">${zmPr(undefined, 1000000, 1000000, 1000000, 1000000)}</psuz:summaryZmObj>` +
			"</psuz:summaryZm>",
		2000000
	) +
	'<mc:Fallback><p:grpSp><p:nvGrpSpPr><p:cNvPr id="6" name="Zoom 6"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
	'<p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="2000000" cy="2000000"/><a:chOff x="1000000" y="1000000"/><a:chExt cx="2000000" cy="2000000"/></a:xfrm></p:grpSpPr>' +
	`${picture(7, "rId30", 1000000, 1000000, 1000000, 1000000)}${picture(8, "rId32", 2000000, 2000000, 1000000, 1000000)}</p:grpSp></mc:Fallback></mc:AlternateContent>`

// Five slides; sections A (slides 1-2) and B (slides 3-5, the fourth hidden).
const SECTIONS =
	`<p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst xmlns:p14="${P14}">` +
	`<p14:section name="A" id="${SECTION_A}"><p14:sldIdLst><p14:sldId id="256"/><p14:sldId id="257"/></p14:sldIdLst></p14:section>` +
	`<p14:section name="B" id="${SECTION_B}"><p14:sldIdLst><p14:sldId id="258"/><p14:sldId id="259"/><p14:sldId id="260"/></p14:sldIdLst></p14:section>` +
	"</p14:sectionLst></p:ext></p:extLst>"

function options(shapes: string): FixtureOptions {
	return {
		slides: [
			{
				shapes,
				rels: [
					["rId30", "slide", "slide1.xml"],
					["rId31", "slide", "slide3.xml"],
					["rId32", "slide", "slide3.xml"],
					["rId40", "image", "../media/image1.png"]
				]
			},
			{ shapes: "" },
			{ shapes: "" },
			{ shapes: "", attributes: ' show="0"' },
			{ shapes: "" }
		],
		presentation: SECTIONS,
		parts: { "ppt/media/image1.png": { data: new Uint8Array([137, 80, 78, 71]), type: "image/png" } }
	}
}

async function open(shapes: string): Promise<{ deck: Deck; slide: SlideNode }> {
	const result = await openPptx(bytesSource(buildPptx(options(shapes))))

	if (result.kind !== "opened") throw new Error(`${result.reason}: ${result.detail ?? ""}`)

	await result.parts.parseAll()

	const ref = result.deck.slides[0]
	const slide = ref === undefined ? undefined : result.deck.nodes.get(ref)

	if (slide === undefined) throw new Error("no slide")

	return { deck: result.deck, slide }
}

function byId(shapes: readonly ShapeNode[], id: number): ShapeNode | undefined {
	for (const shape of shapes) {
		if (shape.id === id) return shape

		const inner = byId(shape.children ?? [], id)

		if (inner !== undefined) return inner
	}

	return undefined
}

describe("pptx zoom objects", () => {
	it("gives a slide zoom's Fallback jump its zoom, returning by default", async () => {
		const { deck, slide } = await open(SLIDE_ZOOM(undefined) + SECTION_ZOOM)

		expect(byId(slide.shapes, 4)).toMatchObject({
			kind: "pic",
			lock: "alternateContent",
			actions: { click: { kind: "slide", slide: deck.slides[2], zoom: { returnAfter: true } } }
		})
		expect(byId(slide.shapes, 4)?.actions?.click).not.toHaveProperty("zoom.section")
		expect(byId(slide.shapes, 5)?.actions?.click).toEqual({
			kind: "slide",
			slide: deck.slides[2],
			zoom: { section: SECTION_B, returnAfter: false }
		})
	})

	it("reads returnToParent off", async () => {
		const { slide } = await open(SLIDE_ZOOM("0"))

		expect(byId(slide.shapes, 4)?.actions?.click).toMatchObject({ zoom: { returnAfter: false } })
	})

	it("gives each picture of a summary zoom's Fallback group its section, in order", async () => {
		const { deck, slide } = await open(SUMMARY_ZOOM)

		expect(byId(slide.shapes, 7)?.actions?.click).toEqual({
			kind: "slide",
			slide: deck.slides[0],
			zoom: { section: SECTION_A, returnAfter: true }
		})
		expect(byId(slide.shapes, 8)?.actions?.click).toEqual({
			kind: "slide",
			slide: deck.slides[2],
			zoom: { section: SECTION_B, returnAfter: true }
		})
	})

	it("leaves a Fallback whose jumps do not pair with the zoom objects as plain jumps", async () => {
		const unpaired =
			frame(4, PSLZ, "pslz", `<pslz:sldZm><pslz:sldZmObj sldId="258">${zmPr("1", 0, 0, 1, 1)}</pslz:sldZmObj></pslz:sldZm>`) +
			`<mc:Fallback>${picture(4, "rId31")}${picture(9, "rId30")}</mc:Fallback></mc:AlternateContent>`
		const { slide } = await open(unpaired)

		expect(byId(slide.shapes, 4)?.actions?.click).toEqual({ kind: "slide", slide: expect.anything() })
		expect(byId(slide.shapes, 4)?.actions?.click).not.toHaveProperty("zoom")
	})

	it("hands the zoom to the show with the slide jump", async () => {
		const { deck, slide } = await open(SLIDE_ZOOM(undefined))
		const jumps: PresentationJump[] = []
		const activator = presentationActions({
			link: { allow: () => false, open: () => undefined },
			navigate: jump => jumps.push(jump)
		})
		const click = byId(slide.shapes, 4)?.actions?.click

		if (click === undefined) throw new Error("no action")

		activator.action(click, { via: "click", mode: "show", modifier: false, shape: { slide: slide.ref, id: 4 } })

		expect(jumps).toEqual([{ kind: "slide", slide: deck.slides[2], zoom: { returnAfter: true } }])
	})
})

describe("a zoom in the show", () => {
	const refs = [1, 2, 3, 4, 5].map(n => n as unknown as SlideNode["ref"])
	const slides = refs.map((ref, index) => ({ ref, hidden: index === 3 }))
	const enter = (nav: ShowNavigator, position: ShowPosition | undefined): void => {
		if (position === undefined) throw new Error("no run")

		nav.go(position)
	}

	it("plays the zoom's slides, then returns to the zoom's slide", () => {
		const nav = new ShowNavigator(slides, [], DEFAULT_SHOW_OPTIONS)

		nav.go(nav.at(0))
		enter(nav, nav.enterZoom([refs[2], refs[4]].flatMap(ref => (ref === undefined ? [] : [ref]))))
		expect(nav.position.index).toBe(2)

		const next = nav.following(1)

		expect(next).toMatchObject({ kind: "slide", position: { index: 4 } })
		if (next.kind === "slide") nav.go(next.position)

		const back = nav.following(1)

		expect(back).toMatchObject({ kind: "slide", position: { index: 0, step: 0 } })
		if (back.kind === "slide") nav.go(back.position)

		// Back in the deck's run: on to slide 2.
		expect(nav.following(1)).toMatchObject({ kind: "slide", position: { index: 1 } })
	})

	it("returns into the custom show a zoom was entered from", () => {
		const custom = { name: "C", id: 7, slides: [refs[4], refs[0]].flatMap(ref => (ref === undefined ? [] : [ref])) }
		const nav = new ShowNavigator(slides, [custom], DEFAULT_SHOW_OPTIONS)

		enter(nav, nav.enterCustom(7, false))
		expect(nav.position.index).toBe(4)
		enter(nav, nav.enterZoom(refs.slice(1, 2)))
		expect(nav.position.index).toBe(1)

		const back = nav.following(1)

		if (back.kind === "slide") nav.go(back.position)

		expect(nav.position.index).toBe(4)
		// The custom show goes on: its second slide.
		expect(nav.following(1)).toMatchObject({ kind: "slide", position: { index: 0 } })
	})

	it("refuses a zoom with no slide in the deck", () => {
		const nav = new ShowNavigator(slides, [], DEFAULT_SHOW_OPTIONS)

		expect(nav.enterZoom([])).toBeUndefined()
		expect(nav.position.index).toBe(0)
	})
})

describe("a zoom moved and resized", () => {
	it("is movable, and its box changes in the Choice's frame and its pictures as well as the Fallback", async () => {
		const h = await editHarness(buildPptx(options(SLIDE_ZOOM("1"))))
		const slide = await h.slide(0)
		const result = await h.command({
			family: "shape",
			kind: "setXfrm",
			target: { slide: slide.ref, id: 4 },
			xfrm: { x: 3000000, y: 2000000, cx: 4000000, cy: 2000000, rot: 0, flipH: false, flipV: false }
		})

		if (!result.ok) throw new Error(JSON.stringify(result))

		const markup = text((await partsOf(await saveEdits(h, result.revision))).get("ppt/slides/slide1.xml"))
		const boxes = [...markup.matchAll(/<(?:p|a):xfrm><a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/gu)].map(match =>
			match.slice(1).map(Number)
		)

		expect(boxes).toEqual([
			// The Choice's frame, its picture (in the frame's space, scaled), the Fallback picture.
			[3000000, 2000000, 4000000, 2000000],
			[0, 0, 4000000, 2000000],
			[3000000, 2000000, 4000000, 2000000]
		])
		expect(markup).toContain('sldId="258"')
		h.close()
	})

	it("moves a summary zoom's frame with its Fallback group", async () => {
		const h = await editHarness(buildPptx(options(SUMMARY_ZOOM)))
		const slide = await h.slide(0)
		const result = await h.command({
			family: "shape",
			kind: "setXfrm",
			target: { slide: slide.ref, id: 6 },
			xfrm: {
				x: 1500000,
				y: 1000000,
				cx: 2000000,
				cy: 1000000,
				rot: 0,
				flipH: false,
				flipV: false,
				chX: 1000000,
				chY: 1000000,
				chCx: 2000000,
				chCy: 1000000
			}
		})

		if (!result.ok) throw new Error(JSON.stringify(result))

		const markup = text((await partsOf(await saveEdits(h, result.revision))).get("ppt/slides/slide1.xml"))

		expect(markup).toContain('<p:xfrm><a:off x="1500000" y="1000000"/><a:ext cx="2000000" cy="1000000"/></p:xfrm>')
		expect(markup).toContain(
			'<a:xfrm><a:off x="1500000" y="1000000"/><a:ext cx="2000000" cy="1000000"/><a:chOff x="1000000" y="1000000"/><a:chExt cx="2000000" cy="1000000"/></a:xfrm>'
		)
		// The summary objects' own boxes are in the frame's space and keep their size.
		expect(markup).toContain('<a:off x="1000000" y="0"/><a:ext cx="1000000" cy="1000000"/>')
		h.close()
	})

	// The Choice's zoom object boxes (p166:spPr), in document order.
	async function summaryBoxes(x: number, cx: number, cy: number): Promise<number[][]> {
		const h = await editHarness(buildPptx(options(SUMMARY_ZOOM_ROWS)))
		const slide = await h.slide(0)
		const result = await h.command({
			family: "shape",
			kind: "setXfrm",
			target: { slide: slide.ref, id: 6 },
			xfrm: {
				x,
				y: 1000000,
				cx,
				cy,
				rot: 0,
				flipH: false,
				flipV: false,
				chX: 1000000,
				chY: 1000000,
				chCx: 2000000,
				chCy: 2000000
			}
		})

		if (!result.ok) throw new Error(JSON.stringify(result))

		const markup = text((await partsOf(await saveEdits(h, result.revision))).get("ppt/slides/slide1.xml"))

		h.close()

		expect(markup).toContain(`<p:xfrm><a:off x="${x}" y="1000000"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm>`)

		return [...markup.matchAll(/<p166:spPr><a:xfrm><a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/gu)].map(match =>
			match.slice(1).map(Number)
		)
	}

	it("keeps a two-row summary zoom's thumbnails in place when the frame moves", async () => {
		expect(await summaryBoxes(1500000, 2000000, 2000000)).toEqual([
			[0, 0, 1000000, 1000000],
			[1000000, 1000000, 1000000, 1000000]
		])
	})

	it("scales a two-row summary zoom's thumbnails with the frame", async () => {
		expect(await summaryBoxes(1500000, 4000000, 3000000)).toEqual([
			[0, 0, 2000000, 1500000],
			[2000000, 1500000, 2000000, 1500000]
		])
	})
})

describe("the members of a summary zoom's Fallback group", () => {
	const BOX: Xfrm = { x: 1200000, y: 1000000, cx: 1000000, cy: 1000000, rot: 0, flipH: false, flipV: false }
	const OPS: Readonly<Record<string, (slide: SlideRef) => DeckOp>> = {
		setProps: slide => ({
			family: "shape",
			kind: "setProps",
			target: { slide, id: 7 },
			props: { ln: { fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } } }
		}),
		setName: slide => ({ family: "shape", kind: "setName", target: { slide, id: 7 }, name: "Renamed" }),
		setHidden: slide => ({ family: "shape", kind: "setHidden", slide, shapes: [7], hidden: true }),
		delete: slide => ({ family: "shape", kind: "delete", slide, shapes: [7] }),
		zOrder: slide => ({ family: "shape", kind: "zOrder", slide, shapes: [7], to: "front" }),
		setXfrm: slide => ({ family: "shape", kind: "setXfrm", target: { slide, id: 7 }, xfrm: BOX }),
		setXfrms: slide => ({ family: "shape", kind: "setXfrms", slide, xfrms: [{ id: 7, xfrm: BOX }] }),
		align: slide => ({ family: "shape", kind: "align", slide, shapes: [7, 8], edge: "left", relativeTo: "selection" }),
		distribute: slide => ({ family: "shape", kind: "distribute", slide, shapes: [7, 8], axis: "horizontal", relativeTo: "slide" }),
		group: slide => ({ family: "shape", kind: "group", slide, shapes: [7, 8] }),
		duplicate: slide => ({ family: "shape", kind: "duplicate", slide, shapes: [7], dx: 0, dy: 0 }),
		insert: slide => ({
			family: "shape",
			kind: "insert",
			slide,
			parent: 6,
			shape: { id: 0, name: "New", hidden: false, kind: "sp", xfrm: BOX }
		})
	}

	it("are locked with it", async () => {
		const { slide } = await open(SUMMARY_ZOOM)

		for (const id of [6, 7, 8]) expect(byId(slide.shapes, id)?.lock).toBe("alternateContent")
	})

	it.each(Object.keys(OPS))("refuse %s, whose change the zoom's frame could not show", async name => {
		const h = await editHarness(buildPptx(options(SUMMARY_ZOOM)))
		const slide = await h.slide(0)
		const op = OPS[name]

		if (op === undefined) throw new Error(name)

		expect(await h.command(op(slide.ref))).toMatchObject({ ok: false, refusal: "locked" })
		h.close()
	})

	it("refuse a move in a group nested in it too", async () => {
		const h = await editHarness(
			buildPptx(
				options(
					frame(6, PSUZ, "psuz", "<psuz:summaryZm/>") +
						`<mc:Fallback>${group(6, group(9, picture(7, undefined)))}</mc:Fallback></mc:AlternateContent>`
				)
			)
		)
		const slide = await h.slide(0)

		for (const id of [7, 9])
			expect(await h.command({ family: "shape", kind: "setXfrm", target: { slide: slide.ref, id }, xfrm: BOX })).toMatchObject({
				ok: false,
				refusal: "locked"
			})

		h.close()
	})

	it("are copied out of it as shapes of their own, with the box the slide shows them in", async () => {
		// The group at twice its members' scale.
		const zoom = SUMMARY_ZOOM.replace(
			'<a:off x="1000000" y="1000000"/><a:ext cx="2000000" cy="1000000"/><a:chOff',
			'<a:off x="0" y="0"/><a:ext cx="4000000" cy="2000000"/><a:chOff'
		)
		const d = await driveSession(buildPptx(options(zoom)), "pptx")
		const [slide, target] = d.session.deck.slides

		if (slide === undefined || target === undefined) throw new Error("no slides")

		const copied = await clip(d.context, { kind: "shapes", slide, shapes: [8] })

		if (!copied.ok || copied.clip.kind !== "shapes") throw new Error(JSON.stringify(copied))

		const paste = pasteShapesOp(copied.clip, { slide: target, boxes: [], sameDeck: true, format: "pptx" })

		if (typeof paste === "string") throw new Error(paste)

		expect((await d.command(paste)).ok).toBe(true)

		const parts = await partsOf((await d.save()).bytes ?? new Uint8Array())
		const pasted = text(parts.get("ppt/slides/slide2.xml"))

		expect(pasted).toContain('name="Zoom 8"')
		expect(pasted).toContain('<a:off x="2000000" y="0"/><a:ext cx="2000000" cy="2000000"/>')
		expect(pasted).not.toContain("AlternateContent")
		expect(text(parts.get("ppt/slides/slide1.xml"))).toContain(zoom)
	})

	it("in mc:AlternateContent of their own are not copied out alone", async () => {
		const h = await editHarness(
			buildPptx(
				options(
					frame(6, PSUZ, "psuz", "<psuz:summaryZm/>") +
						`<mc:Fallback>${group(6, SLIDE_ZOOM("1") + picture(7, undefined))}</mc:Fallback></mc:AlternateContent>`
				)
			)
		)
		const slide = (await h.slide(0)).ref

		expect(await clip(h.context, { kind: "shapes", slide, shapes: [4] })).toEqual({ ok: false, refusal: "locked" })
		expect(await clip(h.context, { kind: "shapes", slide, shapes: [7] })).toMatchObject({ ok: true })
		h.close()
	})

	async function slideAfter(shapes: string, run: (slide: SlideRef) => DeckOp): Promise<string> {
		const h = await editHarness(buildPptx(options(shapes)))
		const slide = await h.slide(0)
		const result: CommandResult = await h.command(run(slide.ref))

		if (!result.ok) throw new Error(JSON.stringify(result))

		const markup = text((await partsOf(await saveEdits(h, result.revision))).get("ppt/slides/slide1.xml"))

		h.close()

		return markup
	}

	it("go with the whole zoom, deleted or sent to the back", async () => {
		// A member named beside its zoom goes with it.
		expect(await slideAfter(SUMMARY_ZOOM, slide => ({ family: "shape", kind: "delete", slide, shapes: [6, 7] }))).not.toContain("Zoom")

		const moved = await slideAfter(picture(4, undefined) + SUMMARY_ZOOM, slide => ({
			family: "shape",
			kind: "zOrder",
			slide,
			shapes: [6],
			to: "back"
		}))

		expect(moved.indexOf('name="Zoom 6"')).toBeLessThan(moved.indexOf('name="Zoom 4"'))
		expect(moved).toContain("<psuz:summaryZm>")
	})

	it("leave a zoom inside an ordinary group movable and deletable", async () => {
		const shapes = group(10, SLIDE_ZOOM("1") + picture(11, undefined, 3000000))
		const moved = await slideAfter(shapes, slide => ({
			family: "shape",
			kind: "setXfrm",
			target: { slide, id: 4 },
			xfrm: { ...BOX, cx: 2000000 }
		}))

		expect(moved.match(/<a:off x="1200000" y="1000000"\/><a:ext cx="2000000" cy="1000000"\/>/gu)).toHaveLength(2)

		const deleted = await slideAfter(shapes, slide => ({ family: "shape", kind: "delete", slide, shapes: [4] }))

		expect(deleted).not.toContain("AlternateContent")
		expect(deleted).toContain('name="Zoom 11"')
	})

	// A connector in the Fallback group glued to shape 20 of the slide.
	const CONNECTED =
		frame(6, PSUZ, "psuz", "<psuz:summaryZm/>") +
		`<mc:Fallback>${group(
			6,
			picture(7, undefined) +
				'<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="9" name="Line 9"/><p:cNvCxnSpPr><a:endCxn id="20" idx="0"/></p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr>' +
				'<p:spPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="2000000" cy="1000000"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom></p:spPr></p:cxnSp>'
		)}</mc:Fallback></mc:AlternateContent>${picture(20, undefined, 3000000, 2000000)}`

	it.each<[string, (slide: SlideRef) => DeckOp]>([
		[
			"moved",
			slide => ({
				family: "shape",
				kind: "setXfrm",
				target: { slide, id: 20 },
				xfrm: { x: 5000000, y: 3000000, cx: 2000000, cy: 1000000, rot: 0, flipH: false, flipV: false }
			})
		],
		["deleted", slide => ({ family: "shape", kind: "delete", slide, shapes: [20] })],
		[
			"left behind as the group moves",
			slide => ({
				family: "shape",
				kind: "setXfrm",
				target: { slide, id: 6 },
				xfrm: {
					x: 0,
					y: 0,
					cx: 2000000,
					cy: 1000000,
					rot: 0,
					flipH: false,
					flipV: false,
					chX: 1000000,
					chY: 1000000,
					chCx: 2000000,
					chCy: 1000000
				}
			})
		]
	])("keep a connector's box and glue as written when the shape it is glued to is %s", async (_name, op) => {
		const connector = /<p:cxnSp>.*<\/p:cxnSp>/su

		expect(connector.exec(await slideAfter(CONNECTED, op))?.[0]).toBe(connector.exec(CONNECTED)?.[0])
	})
})

describe("a zoom on a slide pasted into another deck", () => {
	// The slide's markup as pasted, its Zooms and jumps naming slides of the deck it was copied from.
	async function pasted(shapes: string): Promise<string> {
		const parts = await partsOf(buildPptx(options(shapes)))
		const out = importedSlideParts(
			[
				{
					name: "/ppt/slides/slide1.xml",
					contentType: "application/vnd.openxmlformats-officedocument.presentationml.slide+xml",
					bytes: parts.get("ppt/slides/slide1.xml") ?? new Uint8Array(0),
					rels: parts.get("ppt/slides/_rels/slide1.xml.rels") ?? new Uint8Array(0)
				}
			],
			{ layout: "/ppt/slideLayouts/slideLayout1.xml", placeholders: [] }
		)

		if (isRefused(out)) throw new Error(out.detail)

		const bytes = out[0]?.bytes ?? new Uint8Array(0)

		// Well formed, every prefix bound.
		parseXml(bytes)

		return new TextDecoder().decode(bytes)
	}

	it("becomes its Fallback's pictures with next slide jumps, whatever kind of zoom it is", async () => {
		const xml = await pasted(SLIDE_ZOOM(undefined) + SECTION_ZOOM + SUMMARY_ZOOM)

		expect(xml).not.toMatch(/ZmObj|AlternateContent|hlinksldjump/u)
		expect(xml.match(/<p:pic>|<p:pic /gu)).toHaveLength(4)
		expect(xml.match(/<p:grpSp[ >]/gu)).toHaveLength(1)
		expect(xml.match(/jump=nextslide/gu)).toHaveLength(4)
	})

	it("carries the declarations of the wrapper and its Fallback to the pictures", async () => {
		const zoom = SLIDE_ZOOM(undefined)
			.replace("<mc:AlternateContent ", '<mc:AlternateContent xmlns:q="urn:q" xmlns:w="urn:wrapper" ')
			.replace("<mc:Fallback>", '<mc:Fallback xmlns:w="urn:fallback">')
			.replace(
				'<mc:Fallback xmlns:w="urn:fallback"><p:pic>',
				'<mc:Fallback xmlns:w="urn:fallback"><p:pic xmlns:q="urn:own" q:a="1" w:b="2">'
			)
		const xml = await pasted(zoom)

		expect(xml).not.toContain("AlternateContent")
		expect(xml).toMatch(/<p:pic [^>]*xmlns:w="urn:fallback"[^>]*>/u)
		expect(xml.match(/xmlns:q=/gu)).toHaveLength(1)
		expect(xml).toContain('xmlns:q="urn:own"')
	})

	it("stays without a Fallback to show, and other alternate content stays as it is", async () => {
		const bare = SLIDE_ZOOM(undefined).replace(/<mc:Fallback>.*<\/mc:Fallback>/u, "<mc:Fallback/>")
		const other = SLIDE_ZOOM(undefined).replace(new RegExp(PSLZ, "gu"), "urn:other")

		expect(await pasted(bare)).toContain("sldZmObj")
		expect(await pasted(other)).toContain("AlternateContent")
	})
})

describe("a zoom's slide deleted by a save, the zoom's slide copied before it lands", () => {
	it("writes the copy, its jump the next slide as the save wrote it", async () => {
		const d = await driveSession(buildPptx(options(SUMMARY_ZOOM)), "pptx")
		const slides = [...d.session.deck.slides] as [SlideRef, SlideRef, SlideRef]
		const run = async (op: DeckOp): Promise<void> => {
			expect(await d.command(op)).toMatchObject({ ok: true })
		}

		for (const slide of slides) await review(d.context, slide)

		await run({ family: "slide", kind: "delete", slides: [slides[2]] })

		const release = d.drive.hold()
		const saving = d.save()

		while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

		// Its reads of the package may wait for the save.
		const copied = run({ family: "slide", kind: "duplicate", slide: slides[0] })

		await new Promise(resolve => setTimeout(resolve, 0))
		release()
		await copied
		expect((await saving).result).toMatchObject({ kind: "written" })

		for (const again of [false, true]) {
			if (again) await run({ family: "slide", kind: "hide", slides: [d.session.deck.slides[1] as SlideRef], hidden: true })

			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })
			expect(await modelVsFile(d, bytes as Uint8Array, "pptx")).toBe("")
		}
	})
})

describe("a slide a summary zoom's picture goes to, deleted", () => {
	it.each([true, false])("leaves that link on the next slide, and gives it back with an undo (saved before it: %s)", async saved => {
		const d = await driveSession(buildPptx(options(SUMMARY_ZOOM)), "pptx")
		const slides = [...d.session.deck.slides] as [SlideRef, SlideRef, SlideRef]
		// Where the two pictures of the Fallback go.
		const links = async (): Promise<(string | undefined)[]> => {
			const { result, bytes } = await d.save()

			expect(result).toMatchObject({ kind: "written" })
			expect(await modelVsFile(d, bytes as Uint8Array, "pptx")).toBe("")

			const parts = await partsOf(bytes as Uint8Array)
			const rels = text(parts.get("ppt/slides/_rels/slide1.xml.rels"))

			return [...text(parts.get("ppt/slides/slide1.xml")).matchAll(/<a:hlinkClick r:id="([^"]*)" action="([^"]*)"\/>/gu)].map(
				([, id, action]) =>
					id === ""
						? action
						: new RegExp(`<Relationship [^>]*Id="${id ?? ""}"[^>]*>`, "u").exec(rels)?.[0].match(/slide\d+\.xml/u)?.[0]
			)
		}

		for (const slide of slides) await review(d.context, slide)

		expect(await d.command({ family: "slide", kind: "delete", slides: [slides[2]] })).toMatchObject({ ok: true })
		if (saved) expect(await links()).toEqual(["slide1.xml", "ppaction://hlinkshowjump?jump=nextslide"])
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.command({ family: "slide", kind: "hide", slides: [slides[0]], hidden: true })).toMatchObject({ ok: true })
		expect(await links()).toEqual(["slide1.xml", expect.stringMatching(/^slide\d+\.xml$/u)])
	})
})
