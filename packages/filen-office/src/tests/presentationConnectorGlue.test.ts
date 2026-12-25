import { strFromU8, strToU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import { presetSites } from "../core/presentation/connectionSites"
import { PRESET_CONNECTION_SITES } from "../core/presentation/connectionSites.generated"
import { presetProgram } from "../core/drawingml/geometry/evaluate"
import { followBox, sitePoint } from "../core/presentation/connectors"
import { glueOp, lineEnds, type PlacedShape } from "../core/presentation/edit/commands/shape"
import { SHAPE_GALLERY, insertShapeOp } from "../core/presentation/edit/commands/insert"
import { findShape } from "../core/presentation/edit/changes"
import type { DeckOp } from "../core/presentation/edit/ops"
import { holdingGroups, shownThrough } from "../core/presentation/groupSpace"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import type { PlaceholderPrompts } from "../core/presentation/render/prompts"
import { renderSlide } from "../core/presentation/render/slide"
import type { Slicing } from "../core/slicing"
import { ShapeDrag } from "../react/presentation/edit/handles"
import { openRenderDeck } from "./fixtures/presentation/renderDeck"
import { fixtureTextPage } from "./fixtures/presentation/textPage"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { openDeck, saveEdits, slideNode } from "./pptxWriteFixtures"
import { editHarness } from "./presentationEditFixtures"

// Glued connectors (ECMA-376 Part 1 §20.1.2.2 a:stCxn, a:endCxn): read, kept and written; carried along when the shapes
// they are glued to move; unglued when those shapes go or the connector is dragged off; glued by dragging an end onto
// a connection site (a:cxnLst).

const EDIT = { emit: emitPptx } as never
const SLICING: Slicing = { pause: () => Promise.resolve(), sliceMs: 1e9, now: () => 0 }
const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'

function never(): never {
	throw new Error("unexpected undefined")
}

function box(id: number, x: number, y: number, cx: number, cy: number): string {
	return `<p:sp><p:nvSpPr><p:cNvPr id="${String(id)}" name="Box ${String(id)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(x, y, cx, cy)}${RECT}</p:spPr></p:sp>`
}

function connector(id: number, glue: string, x: number, y: number, cx: number, cy: number, prst = "straightConnector1"): string {
	return (
		`<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${String(id)}" name="Connector ${String(id)}"/><p:cNvCxnSpPr>${glue}</p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr>` +
		`<p:spPr>${xfrm(x, y, cx, cy)}<a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom></p:spPr></p:cxnSp>`
	)
}

// Box 2 at the left, box 3 at the right; connector 4 from box 2's right site (idx 3) to box 3's left site (idx 1).
const GLUED = '<a:stCxn id="2" idx="3"/><a:endCxn id="3" idx="1"/>'

function deck(glue = GLUED): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes:
					box(2, 0, 0, 1000, 1000) +
					box(3, 3000, 0, 1000, 1000) +
					connector(4, `<a:cxnSpLocks/>${glue}`, 1000, 500, 2000, 0) +
					connector(5, "", 0, 3000, 1000, 0)
			}
		]
	})
}

function shapeIn(node: SlideNode, id: number): ShapeNode {
	return findShape(node.shapes, id)?.shape ?? never()
}

function boxOf(node: SlideNode, id: number): Xfrm {
	return shapeIn(node, id).xfrm ?? never()
}

function slideXml(bytes: Uint8Array): string {
	return strFromU8(unzipSync(bytes)["ppt/slides/slide1.xml"] ?? never())
}

function moved(ref: SlideRef, id: number, to: Xfrm): DeckOp {
	return { family: "shape", kind: "setXfrm", target: { slide: ref, id }, xfrm: to }
}

describe("connection sites", () => {
	it("evaluates a preset's a:cxnLst in its order: a rectangle's top, left, bottom and right middles", () => {
		expect(Array.from(presetSites("rect", 100, 50) ?? never())).toEqual([50, 0, 0, 25, 50, 50, 100, 25])
	})

	it("evaluates sites that hang on guides: an ellipse's diagonal sites lie on its outline", () => {
		const sites = presetSites("ellipse", 200, 100) ?? never()

		expect(sites.length).toBe(16)

		const x = (sites[2] ?? 0) - 100
		const y = (sites[3] ?? 0) - 50

		expect((x / 100) ** 2 + (y / 50) ** 2).toBeCloseTo(1, 6)
	})

	it("follows a shape's adjust values (a triangle's apex)", () => {
		const apex = (adjust?: number): number =>
			(
				presetSites("triangle", 1000, 1000, adjust === undefined ? undefined : name => (name === "adj" ? adjust : undefined)) ??
				never()
			)[0] ?? never()

		expect(apex()).toBe(500)
		expect(apex(25_000)).toBe(250)
	})

	it("names, for every preset with sites, slots its geometry program has", () => {
		for (const [name, encoded] of Object.entries(PRESET_CONNECTION_SITES)) {
			const program = presetProgram(name) ?? never()

			for (const token of encoded.split(/[ ,]/)) if (!token.startsWith("=")) expect(Number(token)).toBeLessThan(program.slotCount)
		}
	})

	it("turns downArrow's sites upside down for upArrow: its tip on top, in the same list order", () => {
		const sites = presetSites("upArrow", 100, 200) ?? never()

		expect([sites[0], sites[1], sites[4], sites[5]]).toEqual([50, 0, 50, 200])
		expect(sites[3]).toBe(sites[7])
		expect(sites[2]).toBe(0)
		expect(sites[6]).toBe(100)
	})

	it("has none for a preset without a list", () => {
		expect(presetSites("straightConnector1", 100, 100)).toBeUndefined()
		expect(presetSites("notAPreset", 100, 100)).toBeUndefined()
	})

	it("places a site through the box's flips and turn", () => {
		const turned: Xfrm = { x: 0, y: 0, cx: 200, cy: 100, rot: 90 * 60_000, flipH: true, flipV: false }
		const point = sitePoint(turned, 0, 50)

		// The left middle, mirrored to the right, then turned a quarter clockwise about the centre (100, 50): below it.
		expect(point.x).toBeCloseTo(100, 6)
		expect(point.y).toBeCloseTo(150, 6)
	})

	it("keeps a glued point on the same place of a box that moves, grows and flips", () => {
		const from: Xfrm = { x: 0, y: 0, cx: 100, cy: 100, rot: 0, flipH: false, flipV: false }
		const to: Xfrm = { x: 500, y: 0, cx: 200, cy: 100, rot: 0, flipH: true, flipV: false }

		expect(followBox({ x: 100, y: 50 }, from, to)).toEqual({ x: 500, y: 50 })
	})
})

describe("glued connectors in the model and the file", () => {
	it("reads a:stCxn and a:endCxn onto the connector, and an unglued connector has none", async () => {
		const opened = await openDeck(deck())
		const node = slideNode(opened, 0)

		expect(shapeIn(node, 4).connection).toEqual({ start: { id: 2, idx: 3 }, end: { id: 3, idx: 1 } })
		expect(shapeIn(node, 5).connection).toBeUndefined()
	})

	it("carries a glued end along when its shape moves, in one step that undoes exactly", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)
		const ref = node.ref

		expect(await h.command(moved(ref, 3, { ...boxOf(node, 3), y: 2000 }))).toMatchObject({ ok: true })
		expect(lineEnds(boxOf(node, 4))).toEqual({ start: { x: 1000, y: 500 }, end: { x: 3000, y: 2500 } })
		expect(shapeIn(node, 4).connection).toEqual({ start: { id: 2, idx: 3 }, end: { id: 3, idx: 1 } })

		expect(await h.undo()).toMatchObject({ ok: true })
		expect(boxOf(node, 4)).toEqual({ x: 1000, y: 500, cx: 2000, cy: 0, rot: 0, flipH: false, flipV: false })

		expect(await h.redo()).toMatchObject({ ok: true })
		expect(lineEnds(boxOf(node, 4)).end).toEqual({ x: 3000, y: 2500 })
	})

	it("re-routes when the shape grows, turns or flips, the end staying on its site", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)

		// Box 3 doubled to the right and flipped: its left middle (the end's site) is now at its right middle.
		expect(await h.command(moved(node.ref, 3, { x: 3000, y: 0, cx: 2000, cy: 2000, rot: 0, flipH: true, flipV: false }))).toMatchObject(
			{ ok: true }
		)
		expect(lineEnds(boxOf(node, 4)).end).toEqual({ x: 5000, y: 1000 })
	})

	it("re-routes when the shape grows to its text (an autofit's height)", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)

		expect(
			await h.command({ family: "text", kind: "setAutofitResult", target: { slide: node.ref, id: 3 }, height: 2000 })
		).toMatchObject({
			ok: true
		})
		expect(lineEnds(boxOf(node, 4)).end).toEqual({ x: 3000, y: 1000 })
	})

	it("re-routes an end glued to a member of a group that moves", async () => {
		const grouped = buildPptx({
			slides: [
				{
					shapes:
						box(2, 0, 0, 1000, 1000) +
						'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="6" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
						'<p:grpSpPr><a:xfrm><a:off x="3000" y="0"/><a:ext cx="1000" cy="1000"/><a:chOff x="3000" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>' +
						box(3, 3000, 0, 1000, 1000) +
						"</p:grpSp>" +
						connector(4, GLUED, 1000, 500, 2000, 0)
				}
			]
		})
		const h = await editHarness(grouped, EDIT)
		const node = await h.slide(0)

		await h.command(moved(node.ref, 6, { ...boxOf(node, 6), y: 1500 }))
		expect(lineEnds(boxOf(node, 4)).end).toEqual({ x: 3000, y: 2000 })
	})

	// Boxes 2 and 3 and their connector in group 6 (its box `cx` by `cy` over a child space of 4000 × 3000 thousand),
	// with box 7 in a group of its own beside them, all in group 9 enlarged by `scale` when given.
	function scaledGroup(cx: number, cy: number, scale?: number): Uint8Array {
		const group = (id: number, box: string, members: string): string =>
			`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Group ${String(id)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>${box}</p:grpSpPr>${members}</p:grpSp>`
		const inner = group(
			6,
			`<a:xfrm><a:off x="100000" y="100000"/><a:ext cx="${String(cx)}" cy="${String(cy)}"/><a:chOff x="0" y="0"/><a:chExt cx="4000000" cy="3000000"/></a:xfrm>`,
			box(2, 0, 0, 1_000_000, 1_000_000) +
				box(3, 3_000_000, 2_000_000, 1_000_000, 1_000_000) +
				connector(4, GLUED, 1_000_000, 500_000, 2_000_000, 2_000_000)
		)
		const beside = group(
			8,
			'<a:xfrm><a:off x="7000000" y="0"/><a:ext cx="1111111" cy="777777"/><a:chOff x="0" y="0"/><a:chExt cx="1000000" cy="1000000"/></a:xfrm>',
			box(7, 0, 0, 1_000_000, 1_000_000)
		)
		const outer = `<a:xfrm><a:off x="0" y="0"/><a:ext cx="${String(Math.round(8_111_111 * (scale ?? 1)))}" cy="${String(Math.round(3_000_000 * (scale ?? 1)))}"/><a:chOff x="0" y="0"/><a:chExt cx="8111111" cy="3000000"/></a:xfrm>`

		return buildPptx({ slides: [{ shapes: scale === undefined ? inner : group(9, outer, inner + beside) }] })
	}

	// Where a shape of the slide shows, through the groups holding it.
	function shownBox(node: SlideNode, id: number): Xfrm {
		const chain = holdingGroups(node.shapes, new Set([id]))
			.map(group => group.xfrm ?? never())
			.reverse()

		return shownThrough(chain, boxOf(node, id))
	}

	it.each([undefined, 4.37])(
		"carries the glued end along in a resized group whatever its scale, undone exactly (outer scale %s)",
		async scale => {
			for (let size = 1_900_000; size < 7_000_000; size += 337_511) {
				const h = await editHarness(scaledGroup(size, Math.round(size * 0.71), scale), EDIT)
				const node = await h.slide(0)
				const before = structuredClone(node.shapes)

				for (const [x, y] of [
					[3_000_000 - 285_750, 2_000_000],
					[3_000_000 + 9525, 2_000_000 + 9525]
				] as const) {
					const from = { box: shownBox(node, 3), end: lineEnds(shownBox(node, 4)).end }

					expect(await h.command(moved(node.ref, 3, { ...boxOf(node, 3), x, y }))).toMatchObject({ ok: true })

					const to = { box: shownBox(node, 3), end: lineEnds(shownBox(node, 4)).end }
					// A box or a connector's end rounds in each group it is in.
					const slack = 4 * (scale ?? 1)

					expect(Math.abs(to.end.x - from.end.x - (to.box.x - from.box.x))).toBeLessThanOrEqual(slack)
					expect(Math.abs(to.end.y - from.end.y - (to.box.y - from.box.y))).toBeLessThanOrEqual(slack)
					expect(shapeIn(node, 4).connection).toEqual({ start: { id: 2, idx: 3 }, end: { id: 3, idx: 1 } })
					expect(await h.undo()).toMatchObject({ ok: true, dirty: false })
					expect(node.shapes).toEqual(before)
				}

				h.close()
			}
		}
	)

	it("align carries the end along in a resized group, a move of a group beside it leaves the connector, each undone exactly", async () => {
		const h = await editHarness(scaledGroup(2_028_825, 1_524_000, 4.37), EDIT)
		const node = await h.slide(0)
		const before = structuredClone(node.shapes)
		const end = lineEnds(boxOf(node, 4)).end

		await h.command({ family: "shape", kind: "align", slide: node.ref, shapes: [2, 3], edge: "top", relativeTo: "selection" })
		expect(lineEnds(boxOf(node, 4)).end.y).toBeCloseTo(end.y - 2_000_000, -1)
		expect(await h.undo()).toMatchObject({ ok: true, dirty: false })
		expect(node.shapes).toEqual(before)

		await h.command(moved(node.ref, 7, { ...boxOf(node, 7), x: 123_457 }))
		expect(boxOf(node, 4)).toEqual(boxOf({ ...node, shapes: before }, 4))
		expect(await h.undo()).toMatchObject({ ok: true, dirty: false })
		expect(node.shapes).toEqual(before)
		h.close()
	})

	it("a connector dragged off its shapes in a resized group comes unglued", async () => {
		const h = await editHarness(scaledGroup(2_028_825, 1_524_000), EDIT)
		const node = await h.slide(0)

		await h.command(moved(node.ref, 4, { ...boxOf(node, 4), y: 5_000_000 }))
		expect(shapeIn(node, 4).connection).toBeUndefined()
		h.close()
	})

	it("writes the re-routed box and keeps the glue and the connector's locks", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)

		await h.command(moved(node.ref, 3, { ...boxOf(node, 3), y: 2000 }))

		const bytes = await saveEdits(h, 1)
		const back = slideNode(await openDeck(bytes), 0)

		expect(boxOf(back, 4)).toMatchObject({ x: 1000, y: 500, cx: 2000, cy: 2000 })
		expect(shapeIn(back, 4).connection).toEqual({ start: { id: 2, idx: 3 }, end: { id: 3, idx: 1 } })
		expect(slideXml(bytes)).toContain(`<p:cNvCxnSpPr><a:cxnSpLocks/>${GLUED}</p:cNvCxnSpPr>`)
	})

	it("moves both ends when both shapes move, and a connector moved with them keeps the box it was given", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)
		const shift = (id: number): { id: number; xfrm: Xfrm } => ({ id, xfrm: { ...boxOf(node, id), y: boxOf(node, id).y + 700 } })

		await h.command({ family: "shape", kind: "setXfrms", slide: node.ref, xfrms: [shift(2), shift(3)] })
		expect(lineEnds(boxOf(node, 4))).toEqual({ start: { x: 1000, y: 1200 }, end: { x: 3000, y: 1200 } })

		await h.command({ family: "shape", kind: "setXfrms", slide: node.ref, xfrms: [shift(2), shift(3), shift(4)] })
		expect(lineEnds(boxOf(node, 4))).toEqual({ start: { x: 1000, y: 1900 }, end: { x: 3000, y: 1900 } })
		expect(shapeIn(node, 4).connection).toEqual({ start: { id: 2, idx: 3 }, end: { id: 3, idx: 1 } })
	})

	it("unglues the ends of a connector dragged away from shapes that stay", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)

		await h.command(moved(node.ref, 4, { ...boxOf(node, 4), y: 4000 }))
		expect(shapeIn(node, 4).connection).toBeUndefined()

		// Box 3 moving now leaves it be.
		await h.command(moved(node.ref, 3, { ...boxOf(node, 3), y: 2000 }))
		expect(boxOf(node, 4)).toMatchObject({ y: 4000, cy: 0 })

		await h.undo()
		await h.undo()
		expect(shapeIn(node, 4).connection).toEqual({ start: { id: 2, idx: 3 }, end: { id: 3, idx: 1 } })
		expect(boxOf(node, 4)).toMatchObject({ y: 500 })
	})

	it("unglues the end on a deleted shape and writes the connector without it; an undo glues it again", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)

		await h.command({ family: "shape", kind: "delete", slide: node.ref, shapes: [3] })
		expect(shapeIn(node, 4).connection).toEqual({ start: { id: 2, idx: 3 } })

		const bytes = await saveEdits(h, 1)
		const xml = slideXml(bytes)

		expect(xml).toContain('<p:cNvCxnSpPr><a:cxnSpLocks/><a:stCxn id="2" idx="3"/></p:cNvCxnSpPr>')
		expect(xml).not.toContain("endCxn")

		await h.undo()
		expect(shapeIn(node, 4).connection).toEqual({ start: { id: 2, idx: 3 }, end: { id: 3, idx: 1 } })
	})

	it("glues an end with setConnection and writes it; an end on no shape of the slide is not glued", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)
		const target = { slide: node.ref, id: 5 }

		expect(
			await h.command({
				family: "shape",
				kind: "setConnection",
				target,
				connection: { start: { id: 2, idx: 2 }, end: { id: 99, idx: 0 } }
			})
		).toMatchObject({ ok: true })
		expect(shapeIn(node, 5).connection).toEqual({ start: { id: 2, idx: 2 } })

		const xml = slideXml(await saveEdits(h, 1))

		expect(xml).toContain('<p:cNvCxnSpPr><a:stCxn id="2" idx="2"/></p:cNvCxnSpPr>')
		expect(
			await h.command({ family: "shape", kind: "setConnection", target: { slide: node.ref, id: 2 }, connection: {} })
		).toMatchObject({
			ok: false
		})
	})

	it("a duplicate keeps the glue between the shapes copied together and drops it to the rest", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)

		await h.command({ family: "shape", kind: "duplicate", slide: node.ref, shapes: [2, 3, 4], dx: 0, dy: 5000 })

		const copies = node.shapes.slice(-3)
		const [left, right, link] = copies.map(shape => shape.id)

		expect(shapeIn(node, link ?? never()).connection).toEqual({ start: { id: left, idx: 3 }, end: { id: right, idx: 1 } })

		await h.command({ family: "shape", kind: "duplicate", slide: node.ref, shapes: [4], dx: 0, dy: 6000 })
		expect(node.shapes[node.shapes.length - 1]?.connection).toBeUndefined()

		const xml = slideXml(await saveEdits(h, 1))

		expect(xml).toContain(`<a:stCxn id="${String(left)}" idx="3"/><a:endCxn id="${String(right)}" idx="1"/>`)
	})

	it("a paste keeps the glue between the shapes pasted together under the ids they are given, and writes it", async () => {
		const h = await editHarness(deck(), EDIT)
		const node = await h.slide(0)
		const markup = (xml: string) => ({ raw: strToU8(xml) })

		// The clip's markup names its own ids (2, 3, 4), all taken on the slide.
		expect(
			await h.command({
				family: "shape",
				kind: "paste",
				slide: node.ref,
				shapes: [
					markup(box(2, 0, 0, 1000, 1000)),
					markup(box(3, 3000, 0, 1000, 1000)),
					markup(connector(4, GLUED, 1000, 500, 2000, 0))
				],
				dx: 0,
				dy: 5000
			})
		).toMatchObject({ ok: true })

		const [left, right, link] = node.shapes.slice(-3).map(shape => shape.id)

		expect([left, right, link].some(id => id === 2 || id === 3 || id === 4)).toBe(false)
		expect(shapeIn(node, link ?? never()).connection).toEqual({ start: { id: left, idx: 3 }, end: { id: right, idx: 1 } })

		// Without the shape its start was on, that end comes off; the other follows its copy.
		await h.command({
			family: "shape",
			kind: "paste",
			slide: node.ref,
			shapes: [markup(box(3, 3000, 0, 1000, 1000)), markup(connector(4, GLUED, 1000, 500, 2000, 0))],
			dx: 0,
			dy: 7000
		})

		const [lone, half] = node.shapes.slice(-2).map(shape => shape.id)

		expect(shapeIn(node, half ?? never()).connection).toEqual({ end: { id: lone, idx: 1 } })

		const xml = slideXml(await saveEdits(h, 1))
		const written = (id: number | undefined): string =>
			new RegExp(`<p:cNvPr id="${String(id)}"[^>]*/><p:cNvCxnSpPr>(.*?)</p:cNvCxnSpPr>`).exec(xml)?.[1] ?? never()

		expect(written(link)).toBe(`<a:stCxn id="${String(left)}" idx="3"/><a:endCxn id="${String(right)}" idx="1"/>`)
		expect(written(half)).toBe(`<a:endCxn id="${String(lone)}" idx="1"/>`)
		// The original keeps its own.
		expect(written(4)).toBe(`<a:cxnSpLocks/>${GLUED}`)
	})

	it("re-routes an end glued to a placeholder Reset Slide puts back in its layout's box; an undo puts both back", async () => {
		const bytes = buildPptx({
			slides: [
				{
					shapes:
						sp(2, "Title 1", 'type="title"', xfrm(500, 600, 2000, 700) + RECT, body(para("Title"))) +
						connector(4, '<a:stCxn id="2" idx="3"/>', 2500, 950, 2500, 0)
				}
			]
		})
		const h = await editHarness(bytes, EDIT)
		const node = await h.slide(0)
		const before = { ...boxOf(node, 4) }

		expect(await h.command({ family: "slide", kind: "reset", slide: node.ref })).toMatchObject({ ok: true })
		// The master's title box (100, 200, 3000, 400): its right middle.
		expect(lineEnds(boxOf(node, 4))).toEqual({ start: { x: 3100, y: 400 }, end: { x: 5000, y: 950 } })

		expect(await h.undo()).toMatchObject({ ok: true })
		expect(boxOf(node, 4)).toEqual(before)
		expect(shapeIn(node, 4).connection).toEqual({ start: { id: 2, idx: 3 } })

		expect(await h.redo()).toMatchObject({ ok: true })
		expect(lineEnds(boxOf(node, 4)).start).toEqual({ x: 3100, y: 400 })
	})

	it("re-routes an end glued to a placeholder whose inherited box a layout change moves", async () => {
		const bytes = buildPptx({
			slides: [
				{
					shapes:
						sp(3, "Content", 'idx="1"', "", body(para("Body"))) + connector(4, '<a:stCxn id="3" idx="3"/>', 3050, 1700, 1000, 0)
				}
			]
		})
		const h = await editHarness(bytes, EDIT)
		const node = await h.slide(0)
		const blank = h.session.deck.layouts[1] ?? never()

		expect(await h.command({ family: "slide", kind: "setLayout", slide: node.ref, layout: blank })).toMatchObject({ ok: true })
		// From the layout's body box (150, 750, 2900, 1900) to the master's (100, 700, 3000, 2000).
		expect(lineEnds(boxOf(node, 4)).start).toEqual({ x: 3100, y: 1700 })

		expect(await h.undo()).toMatchObject({ ok: true })
		expect(boxOf(node, 4)).toMatchObject({ x: 3050, y: 1700, cx: 1000, cy: 0 })
	})

	it("writes a new connector's glue", async () => {
		const h = await editHarness(deck(""), EDIT)
		const node = await h.slide(0)
		const insert = insertShapeOp({ size: { cx: 9_144_000, cy: 6_858_000 }, format: "pptx" }, node.ref, "bentConnector3", 0, {
			x: 1000,
			y: 500,
			cx: 2000,
			cy: 0,
			rot: 0,
			flipH: false,
			flipV: false
		})
		const result = await h.command(insert)

		expect(result).toMatchObject({ ok: true })

		const made = node.shapes[node.shapes.length - 1] ?? never()

		expect(made.kind).toBe("cxnSp")
		await h.command({
			family: "shape",
			kind: "setConnection",
			target: { slide: node.ref, id: made.id },
			connection: { start: { id: 2, idx: 3 }, end: { id: 3, idx: 1 } }
		})

		const xml = slideXml(await saveEdits(h, 1))

		expect(xml).toContain('<p:cNvCxnSpPr><a:stCxn id="2" idx="3"/><a:endCxn id="3" idx="1"/></p:cNvCxnSpPr>')
		expect(xml).toContain('prst="bentConnector3"')
	})
})

describe("gluing in the editor", () => {
	it("a render for the editor carries the sites of a shape and the glue of a connector", async () => {
		const opened = (await openRenderDeck(deck())) ?? never()
		const ref: SlideRef = opened.deck.slides[0] ?? never()
		const services = { ...opened.services, layoutText: () => ({ page: fixtureTextPage(["x"], { width: 10 }), height: 10 }) }
		const prompts = {} as PlaceholderPrompts
		const render = await renderSlide(opened.deck, ref, services, SLICING, undefined, { prompts })
		const boxOfLayer = (id: number) => render.layers.find(layer => layer.box?.id === id)?.box

		expect(boxOfLayer(2)?.sites).toEqual([500, 0, 0, 500, 500, 1000, 1000, 500])
		expect(boxOfLayer(4)?.connection).toEqual({ start: { id: 2, idx: 3 }, end: { id: 3, idx: 1 } })
		expect(boxOfLayer(5)?.connection).toEqual({})
		expect(boxOfLayer(4)?.sites).toBeUndefined()

		// A render for the show or a thumbnail carries neither.
		const plain = await renderSlide(opened.deck, ref, services, SLICING)

		expect(plain.layers.some(layer => layer.box?.sites !== undefined || layer.box?.connection !== undefined)).toBe(false)
	})

	const slide = 1 as SlideRef
	const line: PlacedShape = {
		id: 5,
		xfrm: { x: 0, y: 3000, cx: 1000, cy: 0, rot: 0, flipH: false, flipV: false },
		line: true,
		connection: {}
	}
	const target = {
		id: 3,
		xfrm: { x: 3000, y: 0, cx: 1000, cy: 1000, rot: 0, flipH: false, flipV: false },
		sites: [500, 0, 0, 500, 500, 1000, 1000, 500]
	}

	it("an end dropped near a site lands on it and glues there, in one step with the move", () => {
		const drag = new ShapeDrag({
			kind: "end",
			slide,
			shapes: [line],
			id: 5,
			end: "end",
			start: { x: 1000, y: 3000 },
			threshold: 100,
			glue: [target]
		})
		const frame = drag.move({ x: 3040, y: 470 }, { shift: false, ctrl: false, alt: false })

		expect(frame.glued).toEqual({ x: 3000, y: 500 })
		expect(frame.sites).toHaveLength(4)
		expect(lineEnds(frame.shapes[0]?.xfrm ?? never()).end).toEqual({ x: 3000, y: 500 })
		expect(drag.end()).toMatchObject({
			family: "batch",
			ops: [{ kind: "setXfrm" }, { kind: "setConnection", target: { slide, id: 5 }, connection: { end: { id: 3, idx: 1 } } }]
		})
	})

	it("an end dropped away from any site comes off the one it was on; Alt never glues", () => {
		const glued: PlacedShape = { ...line, connection: { start: { id: 2, idx: 3 }, end: { id: 3, idx: 1 } } }
		const off = new ShapeDrag({
			kind: "end",
			slide,
			shapes: [glued],
			id: 5,
			end: "end",
			start: { x: 1000, y: 3000 },
			threshold: 100,
			glue: [target]
		})

		off.move({ x: 2000, y: 5000 }, { shift: false, ctrl: false, alt: false })
		expect(off.end()).toMatchObject({ ops: [{ kind: "setXfrm" }, { kind: "setConnection", connection: { start: { id: 2, idx: 3 } } }] })

		const free = new ShapeDrag({
			kind: "end",
			slide,
			shapes: [line],
			id: 5,
			end: "end",
			start: { x: 1000, y: 3000 },
			threshold: 100,
			glue: [target]
		})

		expect(free.move({ x: 3000, y: 500 }, { shift: false, ctrl: false, alt: true }).glued).toBeUndefined()
		expect(free.end()).toMatchObject({ kind: "setXfrm" })
	})

	it("a click on a glued end's handle (no drag) keeps its glue, even to a shape that offers no sites", () => {
		const glued: PlacedShape = { ...line, connection: { end: { id: 9, idx: 0 } } }
		const drag = new ShapeDrag({
			kind: "end",
			slide,
			shapes: [glued],
			id: 5,
			end: "end",
			start: { x: 1000, y: 3000 },
			threshold: 100,
			glue: [target]
		})

		drag.move({ x: 1000, y: 3000 }, { shift: false, ctrl: false, alt: false })
		expect(drag.end()).toBeUndefined()
	})

	it("glueOp is nothing for a line that is no connector, or an end that stays where it was glued", () => {
		const { connection: _, ...plain } = line

		expect(glueOp(slide, plain, "start", { id: 2, idx: 0 }, undefined)).toBeUndefined()
		expect(glueOp(slide, { ...line, connection: { start: { id: 2, idx: 0 } } }, "start", { id: 2, idx: 0 }, undefined)).toBeUndefined()
	})
})

describe("the connectors gallery", () => {
	it("offers the elbow and curved connectors as connectors in a pptx deck and an ODP one", () => {
		expect(SHAPE_GALLERY.lines).toEqual([
			"line",
			"lineArrow",
			"lineDoubleArrow",
			"bentConnector3",
			"elbowArrow",
			"elbowDoubleArrow",
			"curvedConnector3",
			"curvedArrow",
			"curvedDoubleArrow"
		])

		const op = insertShapeOp({ size: { cx: 9_144_000, cy: 6_858_000 }, format: "pptx" }, 1 as SlideRef, "curvedConnector3", 7)

		expect(op).toMatchObject({
			shape: { kind: "cxnSp", name: "Connector: Curved 6", props: { geometry: { preset: "curvedConnector3" } } }
		})
	})
})
