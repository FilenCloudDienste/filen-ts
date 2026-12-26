import { describe, expect, it } from "vitest"
import { slideRef, type Deck, type Geometry, type ShapeNode, type SlideRef, type Xfrm } from "../core/presentation/model"
import type { SlideLayer, SlideRender } from "../core/presentation/output"
import type { PlaceholderPrompts } from "../core/presentation/render/prompts"
import { renderSlide } from "../core/presentation/render/slide"
import type { Slicing } from "../core/slicing"
import { clickTarget, onLine, shapeAt, shapeOf, slideShapes } from "../react/presentation/edit/selection"
import { SLIDE, THEME, THEME_PART, deckOf, openRenderDeck, renderServices } from "./fixtures/presentation/renderDeck"
import { fixtureTextPage } from "./fixtures/presentation/textPage"
import { buildPptx, xfrm } from "./pptxFixtures"

// A line or connector is hit near its stroke, not across its box (PowerPoint lets a click beside a diagonal line
// reach the shapes beneath it).

const ref = slideRef(256)
const DEG = 60000
const box = (x: number, y: number, cx: number, cy: number, rot = 0, flipH = false, flipV = false): Xfrm => ({
	x,
	y,
	cx,
	cy,
	rot,
	flipH,
	flipV
})
const PROMPTS: PlaceholderPrompts = {
	title: "",
	subtitle: "",
	text: "",
	picture: "",
	chart: "",
	table: "",
	smartart: "",
	media: "",
	clipArt: ""
}
const SLICING: Slicing = { pause: () => Promise.resolve(), sliceMs: 1e9, now: () => 0 }

function never(): never {
	throw new Error("unexpected undefined")
}

function layer(id: number, at: Xfrm, line?: { readonly path?: readonly number[] }): SlideLayer {
	return {
		shape: { slide: ref, id },
		role: "shape",
		drawing: { width: 1, height: 1 },
		matrix: [1, 0, 0, 1, 0, 0],
		box: { id, xfrm: at, ...(line === undefined ? {} : { line: true, ...(line.path === undefined ? {} : { path: line.path }) }) }
	} as unknown as SlideLayer
}

function renderOf(layers: readonly SlideLayer[]): SlideRender {
	return { ref, index: 0, revision: 1, hidden: false, background: {}, layers, notesText: "", animated: false } as unknown as SlideRender
}

describe("presentation line hit testing", () => {
	it("a diagonal line on top takes clicks near its stroke only; the rest reach the shape beneath", () => {
		const shapes = slideShapes(renderOf([layer(3, box(0, 0, 4000, 3000)), layer(4, box(0, 0, 4000, 3000), {})]))

		// On the stroke, and within the slack of it.
		expect(shapeAt(shapes, { x: 2000, y: 1500 }, 50)?.id).toBe(4)
		expect(shapeAt(shapes, { x: 2030, y: 1470 }, 50)?.id).toBe(4)
		// Inside the line's box, away from the stroke: the rectangle beneath.
		expect(shapeAt(shapes, { x: 3500, y: 500 }, 50)?.id).toBe(3)
		expect(shapeAt(shapes, { x: 500, y: 2500 }, 50)?.id).toBe(3)
	})

	it("a flipped or turned line is hit along the stroke as it shows", () => {
		// flipH: from the top-right corner to the bottom-left.
		const flipped = box(0, 0, 4000, 3000, 0, true)

		expect(onLine(flipped, undefined, 4000, 0, 10)).toBe(true)
		expect(onLine(flipped, undefined, 1000, 2250, 10)).toBe(true)
		expect(onLine(flipped, undefined, 1000, 750, 10)).toBe(false)

		// A horizontal line turned a quarter stands upright about its centre.
		const turned = box(0, 1000, 2000, 0, 90 * DEG)

		expect(onLine(turned, undefined, 1000, 300, 10)).toBe(true)
		expect(onLine(turned, undefined, 300, 1000, 10)).toBe(false)
	})

	it("an elbow connector is hit along its legs, not across its box", () => {
		// bentConnector3 at its default 50%: right along the top, down the middle, right along the bottom.
		const path = [0, 0, 2000, 0, 2000, 3000, 4000, 3000]
		const at = box(0, 0, 4000, 3000)

		expect(onLine(at, path, 1000, 0, 10)).toBe(true)
		expect(onLine(at, path, 2000, 1500, 10)).toBe(true)
		expect(onLine(at, path, 3000, 3000, 10)).toBe(true)
		// On the box's diagonal, where a straight segment would run.
		expect(onLine(at, path, 1000, 750, 10)).toBe(false)
		// A NaN pair splits subpaths: no stroke across the gap.
		expect(onLine(at, [0, 0, 1000, 0, Number.NaN, Number.NaN, 3000, 0, 4000, 0], 2000, 0, 10)).toBe(false)
	})

	it("a leg outside the connector's box is hit where it shows", () => {
		const at = box(0, 0, 4000, 3000)
		// Out past the right edge and back, and out past the left edge.
		const right = [0, 0, 6000, 0, 6000, 3000, 4000, 3000]
		const left = [0, 0, -2000, 0, -2000, 3000, 4000, 3000]

		expect(onLine(at, right, 6000, 1500, 50)).toBe(true)
		expect(onLine(at, right, 5000, 3000, 50)).toBe(true)
		expect(onLine(at, right, 5000, 1500, 50)).toBe(false)
		expect(onLine(at, right, 6100, 1500, 50)).toBe(false)
		expect(onLine(at, left, -2000, 1500, 50)).toBe(true)
		expect(onLine(at, left, -1000, 1500, 50)).toBe(false)

		// Flipped, the leg past the right edge shows past the left one.
		const flipped = box(0, 0, 4000, 3000, 0, true)

		expect(onLine(flipped, right, -2000, 1500, 50)).toBe(true)
		expect(onLine(flipped, right, 6000, 1500, 50)).toBe(false)
		// Turned a quarter clockwise about its centre (2000, 1500), it shows below the box.
		expect(onLine(box(0, 0, 4000, 3000, 90 * DEG), right, 2000, 5500, 50)).toBe(true)

		const shapes = slideShapes(renderOf([layer(3, box(5000, 1000, 3000, 1000)), layer(4, at, { path: right })]))

		expect(shapeAt(shapes, { x: 6000, y: 1500 }, 50)?.id).toBe(4)
		expect(shapeAt(shapes, { x: 6500, y: 1500 }, 50)?.id).toBe(3)
	})

	it("the render carries an elbow's and a curve's stroke on its box, a straight connector's none", async () => {
		const connector = (id: number, prst: string, adj = ""): string =>
			`<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${String(id)}" name="C${String(id)}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>` +
			`<p:spPr>${xfrm(0, 0, 4000, 3000)}<a:prstGeom prst="${prst}"><a:avLst>${adj}</a:avLst></a:prstGeom></p:spPr></p:cxnSp>`
		const shapes =
			connector(2, "straightConnector1") +
			connector(3, "bentConnector3", '<a:gd name="adj1" fmla="val 25000"/>') +
			connector(4, "curvedConnector3")
		const opened = (await openRenderDeck(buildPptx({ slides: [{ shapes }] }))) ?? never()
		const slide: SlideRef = opened.deck.slides[0] ?? never()
		const services = { ...opened.services, layoutText: () => ({ page: fixtureTextPage(["x"], { width: 10 }), height: 10 }) }
		const render = await renderSlide(opened.deck, slide, services, SLICING)
		const boxOf = (id: number) => render.layers.find(candidate => candidate.box?.id === id)?.box ?? never()

		expect(boxOf(2).line).toBe(true)
		expect(boxOf(2).path).toBeUndefined()

		const elbow = boxOf(3)

		expect(elbow.line).toBe(true)
		expect([...(elbow.path ?? [])].map(value => Math.round(value))).toEqual([0, 0, 1000, 0, 1000, 3000, 4000, 3000])

		const curve = boxOf(4).path ?? never()

		// The curve passes through the box's centre (its midpoint) and ends at the bottom-right corner.
		expect(onLine(elbow.xfrm, curve, 2000, 1500, 20)).toBe(true)
		expect(onLine(elbow.xfrm, curve, 4000, 3000, 20)).toBe(true)
		expect(onLine(elbow.xfrm, curve, 3500, 500, 20)).toBe(false)

		// Through slideShapes, a click on the elbow's empty corner misses it.
		const hit = slideShapes(render)

		expect(shapeAt(hit, { x: 3000, y: 1000 }, 20)?.id).toBeUndefined()
		expect(shapeAt(hit, { x: 1000, y: 1500 }, 20)?.id).toBe(3)
	})

	it("a grouped elbow is hit along its legs as its group shows it, not along its box's diagonal", async () => {
		const elbow = (id: number, geometry: string, flip = "", y = 0): string =>
			`<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${String(id)}" name="C${String(id)}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>` +
			`<p:spPr>${xfrm(0, y, 4000, 3000).replace("<a:xfrm>", `<a:xfrm${flip}>`)}${geometry}</p:spPr></p:cxnSp>`
		const preset = (name: string, adj = ""): string => `<a:prstGeom prst="${name}"><a:avLst>${adj}</a:avLst></a:prstGeom>`
		// Down first, then right.
		const custom =
			'<a:custGeom><a:pathLst><a:path w="40" h="30"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="0" y="30"/></a:lnTo><a:lnTo><a:pt x="40" y="30"/></a:lnTo></a:path></a:pathLst></a:custGeom>'
		// At (10000, 0), twice its child space's width.
		const group = (members: string): string =>
			'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="10000" y="0"/><a:ext cx="8000" cy="3000"/><a:chOff x="0" y="0"/><a:chExt cx="4000" cy="3000"/></a:xfrm></p:grpSpPr>' +
			`${members}</p:grpSp>`
		const render = async (members: string, prompts = true): Promise<SlideRender> => {
			const opened = (await openRenderDeck(buildPptx({ slides: [{ shapes: group(members) }] }))) ?? never()

			return renderSlide(
				opened.deck,
				opened.deck.slides[0] ?? never(),
				opened.services,
				SLICING,
				undefined,
				prompts ? { prompts: PROMPTS } : {}
			)
		}
		const hits = (slide: SlideRender, x: number, y: number): number | undefined => clickTarget(slide, [2], { x, y }, 20)?.into?.id
		const outside = (slide: SlideRender, x: number, y: number): number | undefined => clickTarget(slide, [], { x, y }, 20)?.shape.id
		const bent = await render(elbow(3, preset("bentConnector3", '<a:gd name="adj1" fmla="val 25000"/>')))

		// Its vertical leg, a quarter along the doubled width.
		expect(hits(bent, 12_000, 1500)).toBe(3)
		expect(outside(bent, 12_000, 1500)).toBe(2)
		expect(outside(bent, 14_000, 1500)).toBeUndefined()

		// A preset without adjust handles, and one mirrored by its flip: down the right side, then along the bottom.
		const corner = await render(elbow(3, preset("bentConnector2"), ' flipH="1"'))

		expect(outside(corner, 10_000, 1500)).toBe(2)
		expect(outside(corner, 14_000, 0)).toBe(2)
		expect(outside(corner, 14_000, 1500)).toBeUndefined()

		const free = await render(elbow(3, custom))

		expect(outside(free, 10_000, 1500)).toBe(2)
		expect(outside(free, 14_000, 3000)).toBe(2)
		expect(outside(free, 14_000, 1500)).toBeUndefined()

		// A straight one is its segment, and the viewer's renders carry no stroke.
		const straight = await render(elbow(3, preset("straightConnector1")))

		expect(shapeOf(straight, 3)).toMatchObject({ line: true })
		expect(shapeOf(straight, 3)?.path).toBeUndefined()
		expect(outside(straight, 14_000, 1500)).toBe(2)
		expect(shapeOf(await render(elbow(3, preset("bentConnector2")), false), 3)?.path).toBeUndefined()
	})

	it("a grouped connector's stroke follows its edited geometry and its group's size, its outline read once", async () => {
		const { services } = renderServices({ parts: { [THEME_PART]: THEME } })
		let reads = 0
		// A route of its own (down, then right), and a preset whose guides say when its outline is read.
		const route: Geometry = {
			kind: "custom",
			guides: [],
			paths: [
				{
					w: 40,
					h: 30,
					fill: "none",
					stroke: true,
					extrusionOk: true,
					commands: new Uint8Array([0, 1, 1]),
					coords: new Float64Array([0, 0, 0, 30, 40, 30])
				}
			]
		}
		const elbow = (adjust: number): Geometry => ({
			kind: "preset",
			preset: "bentConnector3",
			get guides() {
				reads++

				return [{ name: "adj1", formula: `val ${String(adjust)}` }]
			}
		})
		const connector = (id: number, geometry: Geometry): ShapeNode => ({
			id,
			name: "C",
			hidden: false,
			kind: "cxnSp",
			xfrm: box(0, 0, 4000, 3000),
			props: { geometry }
		})
		const group: ShapeNode = {
			id: 2,
			name: "G",
			hidden: false,
			kind: "grpSp",
			xfrm: { ...box(0, 0, 4000, 3000), chX: 0, chY: 0, chCx: 4000, chCy: 3000 },
			children: [connector(3, route), connector(4, elbow(25_000))]
		}
		const deck: Deck = { ...deckOf([], [], [group]), format: "odp" }
		const strokes = async (): Promise<(number[] | undefined)[]> => {
			const render = await renderSlide(deck, SLIDE, services, SLICING, undefined, { prompts: PROMPTS })

			return [3, 4].map(id => shapeOf(render, id)?.path?.map(value => Math.round(value)))
		}
		const changed = (): void => {
			const node = deck.nodes.get(SLIDE) ?? never()

			node.revision++
			deck.revision++
		}
		const plain = [
			[0, 0, 0, 3000, 4000, 3000],
			[0, 0, 1000, 0, 1000, 3000, 4000, 3000]
		]

		expect(await strokes()).toEqual(plain)

		const read = reads

		expect(await strokes()).toEqual(plain)
		expect(reads).toBe(read)

		// Twice as wide, then the elbow at half its width.
		group.xfrm = { ...(group.xfrm ?? never()), cx: 8000 }
		changed()
		expect(await strokes()).toEqual([
			[0, 0, 0, 3000, 8000, 3000],
			[0, 0, 2000, 0, 2000, 3000, 8000, 3000]
		])

		group.children = [connector(3, route), connector(4, elbow(50_000))]
		changed()
		expect((await strokes())[1]).toEqual([0, 0, 4000, 0, 4000, 3000, 8000, 3000])
	})
})
