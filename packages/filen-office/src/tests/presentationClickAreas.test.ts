import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { clickLayers, type SlideRender } from "../core/presentation/output"
import { installPresentationRealm } from "../dom/presentation/services"
import { openPdf } from "./docxPdfFixtures"
import { deckPdf, exportSlide, installTestRealm, openDeck } from "./presentationExportFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"

// Where a click on a group's shapes lands: each linked member over its own box, however deep and however its groups turn
// and scale it, the group's own link under them over the whole group; the exported PDF's links are the same.

const EMU = 9525
const TARGETS = [1, 2, 3].map(target => `https://example.com/${String(target)}`)
const RELS = TARGETS.map((url, index): [string, string, string, string] => [`rId2${String(index + 1)}`, "hyperlink", url, "External"])
const OFFICE_RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const LAYOUT_RELS =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
	`<Relationship Id="rId1" Type="${OFFICE_RELS}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
	RELS.map(([id, type, url]) => `<Relationship Id="${id}" Type="${OFFICE_RELS}/${type}" Target="${url}" TargetMode="External"/>`).join(
		""
	) +
	"</Relationships>"
const FILL = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="4472C4"/></a:solidFill>'

interface Member {
	readonly id: number
	readonly x: number
	readonly y?: number
	// The link it opens (TARGETS, from 1).
	readonly to?: number
	readonly textless?: boolean
	readonly rot?: number
}

function linkTo(to: number | undefined): string {
	return to === undefined ? "" : `<a:hlinkClick r:id="rId2${String(to)}"/>`
}

// A 100 x 40 px button at (x, y), y 100 by default; a picture where it has no text.
function button({ id, x, y = 100, to, textless = false, rot }: Member): string {
	const box = xfrm(x * EMU, y * EMU, 100 * EMU, 40 * EMU)
	const properties = `${rot === undefined ? box : box.replace("<a:xfrm>", `<a:xfrm rot="${String(rot * 60_000)}">`)}${FILL}`
	const name = `Button ${String(id)}`

	if (textless)
		return (
			`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="${name}">${linkTo(to)}</p:cNvPr><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
			`<p:blipFill><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${properties}</p:spPr></p:pic>`
		)

	return sp(id, name, undefined, properties, body(para(`B${String(id)}`))).replace(
		`name="${name}"/>`,
		`name="${name}">${linkTo(to)}</p:cNvPr>`
	)
}

// A group shown at `box`, its child space `child` (x, y, width, height px).
function group(
	id: number,
	box: readonly [number, number, number, number],
	members: string,
	options: { readonly child?: readonly [number, number, number, number]; readonly to?: number; readonly turn?: string } = {}
): string {
	const child = options.child ?? box
	const [x, y, w, h] = box.map(value => String(value * EMU))
	const [cx, cy, cw, ch] = child.map(value => String(value * EMU))

	return (
		`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Nav">${linkTo(options.to)}</p:cNvPr><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
		`<p:grpSpPr><a:xfrm ${options.turn ?? ""}><a:off x="${x ?? ""}" y="${y ?? ""}"/><a:ext cx="${w ?? ""}" cy="${h ?? ""}"/>` +
		`<a:chOff x="${cx ?? ""}" y="${cy ?? ""}"/><a:chExt cx="${cw ?? ""}" cy="${ch ?? ""}"/></a:xfrm></p:grpSpPr>${members}</p:grpSp>`
	)
}

// Three buttons side by side, gaps between them.
const NAV: readonly [number, number, number, number] = [100, 100, 400, 40]
const THREE = button({ id: 11, x: 100, to: 1 }) + button({ id: 12, x: 250, to: 2 }) + button({ id: 13, x: 400, to: 3 })

// An area as its shape, the link it opens and its corners' bounds on the slide (px): x, y, width, height.
type Area = readonly [shape: number, link: number, x: number, y: number, width: number, height: number]

function boundsOf(matrix: readonly number[], width: number, height: number): [number, number, number, number] {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = matrix
	const xs = [e, a * width + e, c * height + e, a * width + c * height + e]
	const ys = [f, b * width + f, d * height + f, b * width + d * height + f]
	const x = Math.min(...xs)
	const y = Math.min(...ys)

	return [Math.round(x), Math.round(y), Math.round(Math.max(...xs) - x), Math.round(Math.max(...ys) - y)]
}

// The areas a click lands on, back to front, and the links of the exported page, in their order.
async function shown(
	shapes: string,
	layout = false
): Promise<{ readonly render: SlideRender; readonly areas: Area[]; readonly links: Area[] }> {
	const deck = await openDeck(
		buildPptx({
			...(layout
				? {
						layouts: [{ name: "Layout", shapes }],
						parts: { "ppt/slideLayouts/_rels/slideLayout1.xml.rels": { data: LAYOUT_RELS } }
					}
				: {}),
			slides: [layout ? { shapes: "" } : { shapes, rels: RELS }]
		})
	)
	const ref = deck.session.deck.slides[0]

	if (ref === undefined) throw new Error("fixture")

	const { render } = await exportSlide(deck, ref)
	const areas = render.layers.flatMap(clickLayers).flatMap((layer): Area[] => {
		const click = layer.actions?.click

		return click?.kind === "url"
			? [[layer.shape.id, TARGETS.indexOf(click.href) + 1, ...boundsOf(layer.matrix, layer.drawing.width, layer.drawing.height)]]
			: []
	})
	const pdf = await openPdf((await deckPdf(deck)).bytes)
	const page = await pdf.getPage(1)
	const height = page.view[3] ?? 0
	const links = (await page.getAnnotations()) as { readonly url: string; readonly rect: readonly [number, number, number, number] }[]

	return {
		render,
		areas,
		links: links.map(({ url, rect: [x0, y0, x1, y1] }, index) => [
			areas[index]?.[0] ?? -1,
			TARGETS.indexOf(url) + 1,
			Math.round(x0 / 0.75),
			Math.round((height - y1) / 0.75),
			Math.round((x1 - x0) / 0.75),
			Math.round((y1 - y0) / 0.75)
		])
	}
}

async function expectAreas(shapes: string, expected: readonly Area[], layout = false): Promise<SlideRender> {
	const { render, areas, links } = await shown(shapes, layout)

	expect(areas).toEqual(expected)
	expect(links).toEqual(expected)

	return render
}

beforeAll(() => {
	installTestRealm()
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("click areas of grouped shapes", () => {
	it("are each member's own box, as they are ungrouped", { timeout: 60_000 }, async () => {
		const areas: Area[] = [
			[11, 1, 100, 100, 100, 40],
			[12, 2, 250, 100, 100, 40],
			[13, 3, 400, 100, 100, 40]
		]

		await expectAreas(THREE, areas)
		await expectAreas(group(10, NAV, THREE), areas)
	})

	it("follow the group's scale, turn and flip, and a member's own turn", { timeout: 60_000 }, async () => {
		await expectAreas(group(10, [100, 200, 800, 80], THREE, { child: NAV }), [
			[11, 1, 100, 200, 200, 80],
			[12, 2, 400, 200, 200, 80],
			[13, 3, 700, 200, 200, 80]
		])
		// A quarter turn about the group's centre (300, 320): the row runs down.
		await expectAreas(group(10, [100, 300, 400, 40], THREE, { child: NAV, turn: 'rot="5400000"' }), [
			[11, 1, 280, 120, 40, 100],
			[12, 2, 280, 270, 40, 100],
			[13, 3, 280, 420, 40, 100]
		])
		await expectAreas(group(10, NAV, THREE, { turn: 'flipH="1"' }), [
			[11, 1, 400, 100, 100, 40],
			[12, 2, 250, 100, 100, 40],
			[13, 3, 100, 100, 100, 40]
		])
		await expectAreas(group(10, NAV, button({ id: 11, x: 100, to: 1, rot: 90 }) + button({ id: 12, x: 250 })), [
			[11, 1, 130, 70, 40, 100]
		])
	})

	it("turn with a group's camera as its drawing does", async () => {
		const camera =
			'<a:scene3d><a:camera prst="orthographicFront"><a:rot lat="0" lon="3600000" rev="0"/></a:camera><a:lightRig rig="threePt" dir="t"/></a:scene3d>'
		const { render, areas } = await shown(
			group(10, NAV, button({ id: 11, x: 100, to: 1 }) + button({ id: 12, x: 400, to: 2 })).replace(
				"</p:grpSpPr>",
				`${camera}</p:grpSpPr>`
			)
		)
		const layer = render.layers.find(each => each.clicks !== undefined)

		if (layer === undefined) throw new Error("no areas")

		// Turned by 60 degrees about its middle: half as wide, each member's box as wide as it is drawn.
		expect(boundsOf(layer.matrix, layer.drawing.width, layer.drawing.height)).toEqual([200, 100, 200, 40])
		expect(areas).toEqual([
			[11, 1, 200, 100, 50, 40],
			[12, 2, 350, 100, 50, 40]
		])
	})

	it("reach a member of a nested group, whose own link lies over its box", { timeout: 60_000 }, async () => {
		// The inner group shows at half its child space's size, the outer one at double its own.
		const inner = group(20, [100, 100, 200, 20], THREE, { child: NAV, to: 1 })

		await expectAreas(group(10, [100, 100, 400, 40], inner, { child: [100, 100, 200, 20] }), [
			[20, 1, 100, 100, 400, 40],
			[11, 1, 100, 100, 100, 40],
			[12, 2, 250, 100, 100, 40],
			[13, 3, 400, 100, 100, 40]
		])
	})

	it("hold for a group on the layout", { timeout: 60_000 }, async () => {
		const render = await expectAreas(
			group(10, NAV, THREE),
			[
				[11, 1, 100, 100, 100, 40],
				[12, 2, 250, 100, 100, 40],
				[13, 3, 400, 100, 100, 40]
			],
			true
		)

		expect(render.layers.filter(layer => layer.clicks !== undefined).map(layer => layer.role)).toEqual(["layout", "layout", "layout"])
	})

	it("keep a linked group clickable over its gaps and textless members, under its members' own links", { timeout: 60_000 }, async () => {
		const members = button({ id: 11, x: 100, to: 1 }) + button({ id: 12, x: 250 }) + button({ id: 13, x: 400, textless: true })

		await expectAreas(group(10, NAV, members, { to: 3 }), [
			[10, 3, 100, 100, 400, 40],
			[11, 1, 100, 100, 100, 40]
		])
	})

	it("take in a linked member without text, in the members' order", { timeout: 60_000 }, async () => {
		const members =
			button({ id: 11, x: 100, to: 1, textless: true }) +
			button({ id: 12, x: 150, to: 2 }) +
			button({ id: 13, x: 200, to: 3, textless: true })

		await expectAreas(group(10, NAV, members), [
			[11, 1, 100, 100, 100, 40],
			[12, 2, 150, 100, 100, 40],
			[13, 3, 200, 100, 100, 40]
		])
		await expectAreas(group(10, NAV, button({ id: 11, x: 100, to: 1, textless: true })), [[11, 1, 100, 100, 100, 40]])
	})

	it("show nothing of a member drawn with its siblings, so its visibility is never judged by theirs", async () => {
		const members = button({ id: 11, x: 100, to: 1, textless: true }) + button({ id: 12, x: 250, to: 2 })
		const { render } = await shown(group(10, NAV, members, { to: 3 }))
		const drawn = render.layers
			.filter(layer => layer.clicks !== undefined)
			.flatMap(clickLayers)
			.map(layer => [layer.shape.id, layer.drawing.itemCount > 0, layer.text !== undefined])

		expect(drawn).toEqual([
			[10, true, true],
			[11, false, false],
			[12, true, true]
		])
	})

	it("show for the group all its layers draw, past a first member that shows nothing", async () => {
		const empty = sp(11, "Hit area", undefined, xfrm(100 * EMU, 100 * EMU, 100 * EMU, 40 * EMU), body(para("")))
		const { render } = await shown(group(10, NAV, empty + button({ id: 12, x: 250 }) + button({ id: 13, x: 400, to: 1 }), { to: 3 }))
		const own = render.layers.filter(layer => layer.clicks !== undefined)
		const [whole, member, ...rest] = own.flatMap(clickLayers)

		expect(own.map(layer => layer.text !== undefined)).toEqual([false, true, true])
		expect([whole?.shape.id, member?.shape.id, rest.length]).toEqual([10, 13, 0])
		expect(whole?.parts).toHaveLength(own.length)
		own.forEach((layer, index) => {
			expect(whole?.parts?.[index]?.drawing).toBe(layer.drawing)
			expect(whole?.parts?.[index]?.text).toBe(layer.text)
		})
		expect(member?.parts).toBeUndefined()
	})
})

describe("the areas of a group's animation triggers", () => {
	const timing = (shape: number): string =>
		'<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>' +
		`<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" restart="whenNotActive" fill="hold" evtFilter="cancelBubble" nodeType="interactiveSeq"><p:stCondLst><p:cond evt="onClick" delay="0"><p:tgtEl><p:spTgt spid="${String(shape)}"/></p:tgtEl></p:cond></p:stCondLst><p:childTnLst/></p:cTn></p:seq>` +
		"</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>"
	const plain = button({ id: 11, x: 100 }) + button({ id: 12, x: 250 }) + button({ id: 13, x: 400, textless: true })

	it("lie over the member they name, and over the whole group for the group's", async () => {
		const areas = async (shape: number): Promise<number[][]> => {
			const deck = await openDeck(buildPptx({ slides: [{ shapes: group(10, NAV, plain), rels: RELS, after: timing(shape) }] }))
			const ref = deck.session.deck.slides[0]

			if (ref === undefined) throw new Error("fixture")

			return (await exportSlide(deck, ref)).render.layers
				.filter(layer => layer.shape.slide === ref)
				.flatMap(clickLayers)
				.map(layer => [layer.shape.id, ...boundsOf(layer.matrix, layer.drawing.width, layer.drawing.height)])
		}

		expect(await areas(12)).toEqual([[12, 250, 100, 100, 40]])
		expect(await areas(13)).toEqual([[13, 400, 100, 100, 40]])
		expect(await areas(10)).toEqual([[10, 100, 100, 400, 40]])
	})
})

describe("the media of a group", () => {
	const VIDEO = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/video"
	const MEDIA = "http://schemas.microsoft.com/office/2007/relationships/media"
	// A 200 x 100 px film with PowerPoint's own click action on it.
	const film = (id: number, x: number, extra = ""): string =>
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="Film" descr="Film"${extra}><a:hlinkClick r:id="" action="ppaction://media"/></p:cNvPr><p:cNvPicPr/><p:nvPr><a:videoFile r:link="rId10"/>` +
		'<p:extLst><p:ext uri="{DAA4B4D4-6D71-4841-9C94-3DE7FCFB9230}"><p14:media xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" r:embed="rId11"/></p:ext></p:extLst></p:nvPr></p:nvPicPr>' +
		`<p:blipFill><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(x * EMU, 100 * EMU, 200 * EMU, 100 * EMU)}${FILL}</p:spPr></p:pic>`
	const mediaOf = async (shapes: string): Promise<{ readonly render: SlideRender; readonly media: unknown[] }> => {
		const deck = await openDeck(
			buildPptx({
				slides: [
					{
						shapes,
						rels: [...RELS, ["rId10", VIDEO, "../media/media1.mp4"], ["rId11", MEDIA, "../media/media1.mp4"]]
					}
				],
				parts: { "ppt/media/media1.mp4": { data: new Uint8Array(32), type: "video/mp4" } }
			})
		)
		const ref = deck.session.deck.slides[0]

		if (ref === undefined) throw new Error("fixture")

		const { render } = await exportSlide(deck, ref)

		return {
			render,
			media: render.layers
				.flatMap(clickLayers)
				.flatMap(layer =>
					layer.media === undefined
						? []
						: [
								[
									layer.shape.id,
									layer.alt,
									layer.media.part,
									layer.actions,
									...boundsOf(layer.matrix, layer.drawing.width, layer.drawing.height)
								]
							]
				)
		}
	}

	it("play each in its own box as its groups show it, and say nothing of the group's own layers", async () => {
		// Its child space twice the group's size; the film within an inner group.
		const inner = group(12, [100, 100, 400, 100], film(13, 100))
		const { render, media } = await mediaOf(
			group(10, [100, 100, 300, 50], inner + button({ id: 14, x: 500, to: 1 }), { child: [100, 100, 600, 100] })
		)

		expect(media).toEqual([[13, "Film", "/ppt/media/media1.mp4", undefined, 100, 100, 100, 50]])
		// What the editor's media tabs look for on a selected group.
		expect(render.layers.filter(layer => layer.box?.id === 10 && layer.media !== undefined)).toEqual([])
		// The button beside it keeps its link.
		expect(render.layers.flatMap(clickLayers).flatMap(layer => (layer.actions?.click === undefined ? [] : [layer.shape.id]))).toEqual([
			14
		])
	})

	it("leave out a hidden one, and a film in no group plays on its own layer", async () => {
		expect((await mediaOf(group(10, [100, 100, 600, 100], film(13, 100, ' hidden="1"') + button({ id: 14, x: 500 })))).media).toEqual(
			[]
		)

		const { render, media } = await mediaOf(film(13, 100))

		expect(media).toHaveLength(1)
		expect(render.layers.filter(layer => layer.media !== undefined && layer.clicks === undefined)).toHaveLength(1)
	})
})

describe("the click area of ink drawn from its fallback picture", () => {
	const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
	const box = '<a:off x="952500" y="952500"/><a:ext cx="1905000" cy="952500"/>'
	// Ink whose part is missing; `placed`: it has a box of its own.
	const ink = (link: string, turn = "", placed = true): string =>
		`<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:p14="${P14}" Requires="p14"><p:contentPart r:id="rId10">` +
		`<p14:nvContentPartPr><p14:cNvPr id="9" name="Ink">${link}</p14:cNvPr><p14:cNvContentPartPr/><p14:nvPr/></p14:nvContentPartPr>` +
		`${placed ? `<p14:xfrm${turn}>${box}</p14:xfrm>` : ""}</p:contentPart></mc:Choice><mc:Fallback><p:pic><p:nvPicPr><p:cNvPr id="9" name="Ink"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
		`<p:blipFill><a:blip r:embed="rId11"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm${turn}>${box}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic></mc:Fallback></mc:AlternateContent>`
	const open = (shapes: string, after?: string): Promise<Awaited<ReturnType<typeof openDeck>>> =>
		openDeck(
			buildPptx({
				slides: [
					{
						shapes,
						...(after === undefined ? {} : { after }),
						rels: [
							...RELS,
							["rId10", "http://schemas.microsoft.com/office/2011/relationships/ink", "../ink/missing.xml"],
							["rId11", "image", "../media/image1.png"]
						]
					}
				],
				parts: { "ppt/media/image1.png": { data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), type: "image/png" } }
			})
		)
	const renderOf = async (shapes: string, after?: string): Promise<SlideRender> => {
		const deck = await open(shapes, after)
		const ref = deck.session.deck.slides[0]

		if (ref === undefined) throw new Error("fixture")

		return (await exportSlide(deck, ref)).render
	}
	const targets = (render: SlideRender): unknown[] =>
		render.layers
			.flatMap(clickLayers)
			.filter(layer => layer.shape.id === 9)
			.map(layer => [layer.actions?.click?.kind, ...boundsOf(layer.matrix, layer.drawing.width, layer.drawing.height)])

	it("is the ink's own box, not the slide its picture is placed on, in the exported page too", { timeout: 60_000 }, async () => {
		expect(targets(await renderOf(ink(linkTo(1))))).toEqual([["url", 100, 100, 200, 100]])
		expect(targets(await renderOf(ink(linkTo(1), ' rot="5400000"')))).toEqual([["url", 150, 50, 100, 200]])

		const pdf = await openPdf((await deckPdf(await open(ink(linkTo(1))))).bytes)
		const page = await pdf.getPage(1)
		const height = page.view[3] ?? 0
		const links = (await page.getAnnotations()) as { readonly rect: readonly number[] }[]

		expect(links.map(({ rect: [x0 = 0, y0 = 0, x1 = 0, y1 = 0] }) => [x0, height - y1, x1, height - y0].map(Math.round))).toEqual([
			[75, 75, 225, 150]
		])
	})

	it("holds an animation trigger's click, and ink without a box takes none", async () => {
		const timing =
			'<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>' +
			'<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" restart="whenNotActive" fill="hold" evtFilter="cancelBubble" nodeType="interactiveSeq"><p:stCondLst><p:cond evt="onClick" delay="0"><p:tgtEl><p:spTgt spid="9"/></p:tgtEl></p:cond></p:stCondLst><p:childTnLst/></p:cTn></p:seq>' +
			"</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>"

		expect(targets(await renderOf(ink(""), timing))).toEqual([[undefined, 100, 100, 200, 100]])
		expect(targets(await renderOf(ink(linkTo(1), "", false)))).toEqual([])
		// Nothing acts on it: its layer is as it was.
		expect((await renderOf(ink(""))).layers.filter(layer => layer.clicks !== undefined)).toEqual([])
	})
})
