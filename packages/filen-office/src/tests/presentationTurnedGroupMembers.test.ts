import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import { ITEM_FLOATS, ITEM_INTS, ItemFloat, ItemKind, boxMatrix, multiply } from "../core/drawingml/displayList"
import {
	groupMapping,
	IDENTITY,
	isIdentity,
	compose,
	groupAffine,
	lineEnds as writtenEnds,
	placed,
	type Affine
} from "../core/odp/write/emit/shape"
import { connectorEnds } from "../core/presentation/connectors"
import { lineEnds } from "../core/presentation/edit/commands/shape"
import { refitGroups } from "../core/presentation/groupBounds"
import {
	childFromParent,
	childInParent,
	holdingGroups,
	ownDelta,
	ownThrough,
	pointThrough,
	shownThrough
} from "../core/presentation/groupSpace"
import type { FillProps, Geometry, ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { renderSlide } from "../core/presentation/render/slide"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { SLIDE, THEME, THEME_PART, deckOf, renderServices } from "./fixtures/presentation/renderDeck"
import { modelVsFile } from "./modelVsFile"
import { driveSession } from "./odpWriteDrive"
import { openOdpDeck, slideAt } from "./odpWriteFixtures"
import { freshFromPptx } from "./odpWriteFreshFixtures"
import { editHarness, shapeById } from "./presentationEditFixtures"
import { buildPptx, sp } from "./pptxFixtures"

// A member turned onto its side in a group scaled unevenly: Office scales its width by the group's scale down and its
// height by the scale across (its own turn in the group in 45°–135° or 225°–315°), and the painter, the editor's boxes,
// an ungrouping and an ODP save all place it so.

const EMU_PER_PX = 9525
const DEGREE = 60_000

const xfrm = (x: number, y: number, cx: number, cy: number, extra: Partial<Xfrm> = {}): Xfrm => ({
	x,
	y,
	cx,
	cy,
	rot: 0,
	flipH: false,
	flipV: false,
	...extra
})

const KEYS = ["x", "y", "cx", "cy"] as const

function close(got: Xfrm, want: Xfrm, slack: number, label = ""): void {
	for (const key of KEYS) expect(Math.abs(got[key] - want[key]), `${label} ${key}`).toBeLessThanOrEqual(slack)

	expect([got.flipH, got.flipV], `${label} flips`).toEqual([want.flipH, want.flipV])

	const turn = Math.abs(got.rot - want.rot)

	expect(Math.min(turn, 360 * DEGREE - turn), `${label} rot`).toBeLessThanOrEqual(slack > 2 ? 60 : 0)
}

// Twice as wide as its child space, as high.
const WIDE = xfrm(1_000_000, 1_000_000, 4_000_000, 1_000_000, { chX: 0, chY: 0, chCx: 2_000_000, chCy: 1_000_000 })
// On its side it is as high as the group's child space.
const UPRIGHT = xfrm(1_000_000, 300_000, 1_000_000, 400_000, { rot: 90 * DEGREE })

describe("a turned member's box in a group scaled unevenly", () => {
	it("scales along the group's axes about its centre, and goes back to the member's own box", () => {
		const shown = childInParent(WIDE, UPRIGHT)

		expect(shown).toEqual(xfrm(3_500_000, 1_100_000, 1_000_000, 800_000, { rot: 90 * DEGREE }))
		expect(childFromParent(WIDE, shown)).toEqual(UPRIGHT)
	})

	it("from 45° to 135° and from 225° to 315°, the upper ends left out", () => {
		for (const [turn, onSide] of [
			[0, false],
			[44.99, false],
			[45, true],
			[134.99, true],
			[135, false],
			[180, false],
			[224.99, false],
			[225, true],
			[314.99, true],
			[315, false]
		] as const) {
			const own = { ...UPRIGHT, rot: Math.round(turn * DEGREE) }
			const shown = childInParent(WIDE, own)

			expect([shown.cx, shown.cy], String(turn)).toEqual(onSide ? [1_000_000, 800_000] : [2_000_000, 400_000])
			expect(childFromParent(WIDE, shown), String(turn)).toEqual(own)
		}
	})

	it("by its own turn, however the group is turned and mirrored", () => {
		for (const turn of [0, 45, 90, 200])
			for (const [flipH, flipV] of [
				[false, false],
				[true, false],
				[false, true],
				[true, true]
			] as const)
				for (const own of [0, 45, 90, 135, 225, 270, 315]) {
					const group = { ...WIDE, rot: turn * DEGREE, flipH, flipV }
					const member = { ...UPRIGHT, rot: own * DEGREE }
					const shown = childInParent(group, member)
					const label = JSON.stringify({ turn, flipH, flipV, own })

					expect([shown.cx, shown.cy], label).toEqual(
						[45, 90, 225, 270].includes(own) ? [1_000_000, 800_000] : [2_000_000, 400_000]
					)
					close(childFromParent(group, shown), member, 1, label)
				}
	})
})

const RED: FillProps = { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } }
const RECT: Geometry = { kind: "preset", preset: "rect", guides: [] }

function member(id: number, box: Xfrm): ShapeNode {
	return { id, name: `Member ${String(id)}`, hidden: false, kind: "sp", xfrm: box, props: { fill: RED, geometry: RECT } }
}

function line(id: number, box: Xfrm): ShapeNode {
	return {
		id,
		name: `Line ${String(id)}`,
		hidden: false,
		kind: "cxnSp",
		xfrm: box,
		props: { ln: { w: 12_700, fill: RED }, geometry: { kind: "preset", preset: "line", guides: [] } }
	}
}

// `own` in `groups` (outermost first).
function nested(groups: readonly Xfrm[], own: Xfrm, leaf = member(3, own)): ShapeNode {
	return groups.reduceRight<ShapeNode>(
		(child, box, k) => ({ id: 20 + k, name: "Group", hidden: false, kind: "grpSp", xfrm: box, children: [child] }),
		leaf
	)
}

const at = ([a = 0, b = 0, c = 0, d = 0, e = 0, f = 0]: readonly number[], x: number, y: number): number[] => [
	a * x + c * y + e,
	b * x + d * y + f
]

// The corners of the box the painter draws the first member of `shape` in, in px on the slide.
async function painted(shape: ShapeNode): Promise<number[][]> {
	const { layers } = await renderSlide(deckOf([], [], [shape]), SLIDE, renderServices({ parts: { [THEME_PART]: THEME } }).services, {
		pause: () => Promise.resolve(),
		sliceMs: 8,
		now: () => 0
	})

	for (const layer of layers) {
		const list = layer.drawing

		for (let item = 0; item < list.itemCount; item++) {
			if (list.itemInts[item * ITEM_INTS] !== ItemKind.PATH) continue

			const f = (field: number): number => list.itemFloats[item * ITEM_FLOATS + field] ?? Number.NaN
			const matrix = multiply(layer.matrix, [ItemFloat.A, ItemFloat.B, ItemFloat.C, ItemFloat.D, ItemFloat.E, ItemFloat.F].map(f))
			const [w, h] = [f(ItemFloat.WIDTH), f(ItemFloat.HEIGHT)]

			return [at(matrix, 0, 0), at(matrix, w, 0), at(matrix, w, h), at(matrix, 0, h)]
		}
	}

	throw new Error("nothing drawn")
}

function corners(box: Xfrm): number[][] {
	const [w, h] = [box.cx / EMU_PER_PX, box.cy / EMU_PER_PX]
	const matrix = boxMatrix(box.x / EMU_PER_PX, box.y / EMU_PER_PX, w, h, box.rot / DEGREE, box.flipH, box.flipV)

	return [at(matrix, 0, 0), at(matrix, w, 0), at(matrix, w, h), at(matrix, 0, h)]
}

const INNER = xfrm(400_000, 100_000, 1_200_000, 600_000, { chX: 0, chY: 0, chCx: 600_000, chCy: 900_000 })
const MEMBER = xfrm(100_000, 200_000, 400_000, 200_000)

// Groups in groups, the scales uneven at both levels: turns whose sum is on its side where neither is, mirrors, and a
// group and a member both on their sides.
const CHAINS: readonly (readonly [string, readonly Xfrm[], Xfrm])[] = [
	["40° in 40°", [WIDE, { ...INNER, rot: 40 * DEGREE }], { ...MEMBER, rot: 40 * DEGREE }],
	["90° in 90°", [WIDE, { ...INNER, rot: 90 * DEGREE }], { ...MEMBER, rot: 90 * DEGREE }],
	["level in 90°", [WIDE, { ...INNER, rot: 90 * DEGREE }], MEMBER],
	["270° in a level group", [WIDE, INNER], { ...MEMBER, rot: 270 * DEGREE }],
	[
		"45° in a mirrored 60° group in a turned one",
		[
			{ ...WIDE, rot: 30 * DEGREE },
			{ ...INNER, rot: 60 * DEGREE, flipH: true }
		],
		{ ...MEMBER, rot: 45 * DEGREE, flipV: true }
	],
	[
		"three levels",
		[
			WIDE,
			{ ...INNER, rot: 90 * DEGREE, flipV: true },
			xfrm(100_000, 100_000, 300_000, 700_000, { rot: 50 * DEGREE, chX: 0, chY: 0, chCx: 600_000, chCy: 500_000 })
		],
		{ ...MEMBER, rot: 300 * DEGREE }
	]
]

// Lines and connectors: level ones turned to an oblique angle, one of a height, and one in a turned group of no height.
const LINE = xfrm(500_000, 500_000, 1_000_000, 0)
const LINES: readonly (readonly [string, readonly Xfrm[], Xfrm])[] = [
	...[0, 30, 45, 60, 90, 120, 200, 300].map(turn => [`a line at ${String(turn)}°`, [WIDE], { ...LINE, rot: turn * DEGREE }] as const),
	["a mirrored slope at 30°", [{ ...WIDE, rot: 20 * DEGREE, flipH: true }], { ...MEMBER, rot: 30 * DEGREE, flipV: true }],
	...CHAINS.map(([name, groups, own]) => [`a slope, ${name}`, groups, own] as const),
	...[30, 60].map(
		turn =>
			[
				`a line in a group of no height at ${String(turn)}°`,
				[WIDE, xfrm(400_000, 500_000, 1_200_000, 0, { rot: turn * DEGREE, chX: 0, chY: 0, chCx: 600_000, chCy: 0 })],
				xfrm(100_000, 0, 400_000, 0)
			] as const
	)
]

const flatEnds = ({ start, end }: ReturnType<typeof lineEnds>): number[] => [start.x, start.y, end.x, end.y]

function farthest(got: readonly number[], want: readonly number[]): number {
	return Math.max(...want.map((value, k) => Math.abs((got[k] ?? Number.NaN) - value)))
}

describe("the painter, the editor's boxes and an ODP save", () => {
	it("draw a member on its side within the height of its group", async () => {
		const drawn = await painted(nested([WIDE], UPRIGHT))
		const ys = drawn.map(([, y = 0]) => y)

		expect(Math.min(...ys)).toBeGreaterThanOrEqual(WIDE.y / EMU_PER_PX - 0.01)
		expect(Math.max(...ys)).toBeLessThanOrEqual((WIDE.y + WIDE.cy) / EMU_PER_PX + 0.01)
	})

	it.each([["a single group", [WIDE], UPRIGHT] as const, ...CHAINS])("agree through %s", async (_name, groups, own) => {
		const shown = shownThrough(groups, own)
		const drawn = await painted(nested(groups, own))

		corners(shown).forEach((corner, k) => {
			expect(drawn[k]?.[0]).toBeCloseTo(corner[0] ?? Number.NaN, 2)
			expect(drawn[k]?.[1]).toBeCloseTo(corner[1] ?? Number.NaN, 2)
		})

		close(ownThrough(groups, shown), own, 2)

		// A point of it, and a move on the slide back into the innermost group.
		const centre = pointThrough(groups, own.x + own.cx / 2, own.y + own.cy / 2)

		expect(Math.abs(centre.x - (shown.x + shown.cx / 2))).toBeLessThanOrEqual(1)
		expect(Math.abs(centre.y - (shown.y + shown.cy / 2))).toBeLessThanOrEqual(1)

		const { dx, dy } = ownDelta(groups, 500_000, 300_000)
		const moved = shownThrough(groups, { ...own, x: own.x + dx, y: own.y + dy })

		expect(Math.abs(moved.x - shown.x - 500_000)).toBeLessThanOrEqual(8)
		expect(Math.abs(moved.y - shown.y - 300_000)).toBeLessThanOrEqual(8)

		let m: Affine = IDENTITY

		for (const group of groups) m = groupMapping(m, group) as Affine

		const written = placed(own, m)

		// One mirrored box reads as either flip with the turn half round.
		expect(
			corners(written)
				.flat()
				.map(value => Math.round(value))
		).toEqual(
			(written.flipH === shown.flipH
				? corners(shown)
				: corners({ ...shown, flipH: !shown.flipH, flipV: !shown.flipV, rot: shown.rot + 180 * DEGREE })
			)
				.flat()
				.map(value => Math.round(value))
		)
	})

	it.each(LINES)("agree on the ends of %s", async (_name, groups, own) => {
		const want = flatEnds(lineEnds(shownThrough(groups, own)))
		const drawn = await painted(nested(groups, own, line(3, own)))
		let m: Affine = IDENTITY

		for (const group of groups) m = groupMapping(m, group) as Affine

		expect(
			farthest(
				[...(drawn[0] ?? []), ...(drawn[2] ?? [])].map(px => px * EMU_PER_PX),
				want
			)
		).toBeLessThanOrEqual(100)
		expect(farthest(writtenEnds(own, m), want)).toBeLessThanOrEqual(3)
	})

	it("take a group that maps onto itself as no mapping", () => {
		const m = groupAffine({ ...WIDE, rot: 30 * DEGREE }) as Affine
		const self = xfrm(5, 6, 700, 800, { chX: 5, chY: 6, chCx: 700, chCy: 800 })

		expect(groupMapping(m, self)).toEqual(compose(m, groupAffine(self) as Affine))
		expect(groupMapping(m, self)).toEqual(m)
		expect(isIdentity(groupMapping(IDENTITY, self) as Affine)).toBe(true)
	})
})

function xfrmXml(box: Xfrm): string {
	const space =
		box.chCx === undefined
			? ""
			: `<a:chOff x="${String(box.chX)}" y="${String(box.chY)}"/><a:chExt cx="${String(box.chCx)}" cy="${String(box.chCy)}"/>`

	return (
		`<a:xfrm rot="${String(box.rot)}" flipH="${String(box.flipH)}" flipV="${String(box.flipV)}"><a:off x="${String(box.x)}" y="${String(box.y)}"/>` +
		`<a:ext cx="${String(box.cx)}" cy="${String(box.cy)}"/>${space}</a:xfrm>`
	)
}

function connector(preset: string, own: Xfrm): string {
	return (
		`<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="3" name="Connector"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrmXml(own)}` +
		`<a:prstGeom prst="${preset}"><a:avLst/></a:prstGeom><a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln></p:spPr></p:cxnSp>`
	)
}

function groupsXml(groups: readonly Xfrm[], members: string): string {
	return groups.reduceRight(
		(inner, box, k) =>
			`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(20 + k)}" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>${xfrmXml(box)}</p:grpSpPr>${inner}</p:grpSp>`,
		members
	)
}

function pptx(
	groups: readonly Xfrm[],
	own: Xfrm,
	shape = sp(3, "Member", undefined, `${xfrmXml(own)}<a:prstGeom prst="rightArrow"><a:avLst/></a:prstGeom>`)
): Uint8Array {
	return buildPptx({ slides: [{ shapes: groupsXml(groups, shape) }] })
}

function leafShape(shapes: readonly ShapeNode[]): ShapeNode {
	const [first] = shapes

	return first?.children === undefined ? (first as ShapeNode) : leafShape(first.children)
}

function leaf(shapes: readonly ShapeNode[]): Xfrm {
	return leafShape(shapes).xfrm as Xfrm
}

describe("a presentation with members on their sides in groups scaled unevenly", () => {
	it.each([["a single group", [WIDE], UPRIGHT] as const, ...CHAINS])(
		"converts to ODP where the slide shows them: %s",
		async (_name, groups, own) => {
			const written = await freshFromPptx(pptx(groups, own))

			if ("kind" in written) throw new Error(written.reason)

			const got = corners(leaf(slideAt(await openOdpDeck(written.bytes), 0).shapes))
			const want = corners(shownThrough(groups, own))
			// Half round, for the other way to say a mirror.
			const turned = [2, 3, 0, 1].map(k => want[k] as number[])
			const off = (corner: readonly number[][]): number =>
				Math.max(...got.flat().map((value, k) => Math.abs(value - (corner.flat()[k] ?? Number.NaN))))
			const mirrored = [1, 0, 3, 2].map(k => want[k] as number[])

			// Within a rounded hundredth of a millimetre, plus the turn's.
			expect(Math.min(off(want), off(turned), off(mirrored))).toBeLessThanOrEqual(0.1)
		}
	)

	it.each(
		LINES.flatMap(([name, groups, own]) =>
			(own.cy === 0 ? ["straightConnector1"] : ["straightConnector1", "bentConnector3", "curvedConnector3"]).map(
				preset => [name, preset, groups, own] as const
			)
		)
	)("converts to ODP with the ends the slide shows: %s, %s", async (_name, preset, groups, own) => {
		const written = await freshFromPptx(pptx(groups, own, connector(preset, own)))

		if ("kind" in written) throw new Error(written.reason)

		const back = leafShape(slideAt(await openOdpDeck(written.bytes), 0).shapes)

		expect(back.kind).toBe("cxnSp")
		expect(
			farthest(flatEnds(connectorEnds(back, back.xfrm as Xfrm)), flatEnds(lineEnds(shownThrough(groups, own))))
		).toBeLessThanOrEqual(720)
	})

	it("ungroup into the boxes they showed", async () => {
		const groups = [WIDE, { ...INNER, rot: 90 * DEGREE }]
		const own = { ...MEMBER, rot: 90 * DEGREE }
		const h = await editHarness(pptx(groups, own), { emit: emitPptx })
		const node = await h.slide(0)
		const shown = shownThrough(groups, own)

		for (const group of [20, 21]) {
			expect(await h.command({ family: "shape", kind: "ungroup", slide: node.ref, group })).toMatchObject({ ok: true })
			close(
				shownThrough(group === 20 ? [shapeById(node.shapes, 21)?.xfrm as Xfrm] : [], shapeById(node.shapes, 3)?.xfrm as Xfrm),
				shown,
				1
			)
		}

		h.close()
	})

	const arrow = (id: number, own: Xfrm): string =>
		sp(id, "Member", undefined, `${xfrmXml(own)}<a:prstGeom prst="rightArrow"><a:avLst/></a:prstGeom>`)
	const TURNED_INNER = [30, 45, 60, 90, 200, 300].flatMap(turn =>
		[false, true].map(
			flipH =>
				[
					turn,
					flipH,
					[
						{ ...WIDE, rot: 20 * DEGREE },
						{ ...INNER, rot: turn * DEGREE, flipH }
					]
				] as const
		)
	)
	const [FIRST, SECOND] = [MEMBER, xfrm(200_000, 650_000, 300_000, 150_000, { rot: 80 * DEGREE })]
	const chainTo = (node: SlideNode, id: number): Xfrm[] =>
		holdingGroups(node.shapes, new Set([id]))
			.map(group => group.xfrm as Xfrm)
			.reverse()
	const shownIn = (node: SlideNode, id: number): Xfrm => shownThrough(chainTo(node, id), shapeById(node.shapes, id)?.xfrm as Xfrm)

	it.each(TURNED_INNER)("stay while another member of their turned group is dragged: %s°, mirrored %s", async (_turn, _flipH, groups) => {
		const h = await editHarness(pptx(groups, FIRST, arrow(3, FIRST) + arrow(4, SECOND)), { emit: emitPptx })
		const node = await h.slide(0)
		const before = structuredClone(node.shapes)
		const still = shownIn(node, 4)
		const own = shapeById(node.shapes, 3)?.xfrm as Xfrm
		const drop = shownIn(node, 3)
		const { dx, dy } = ownDelta(chainTo(node, 3), 500_000, -300_000)

		expect(
			await h.command({
				family: "shape",
				kind: "setXfrm",
				target: { slide: node.ref, id: 3 },
				xfrm: { ...own, x: own.x + dx, y: own.y + dy }
			})
		).toMatchObject({ ok: true })
		// The group was fitted, and shows both where they belong.
		expect(shapeById(node.shapes, 21)?.xfrm).not.toEqual(groups[1])
		close(shownIn(node, 4), still, 4)
		close(shownIn(node, 3), { ...drop, x: drop.x + 500_000, y: drop.y - 300_000 }, 4)
		await h.undo()
		expect(node.shapes).toEqual(before)
		h.close()
	})

	it("stay while a connector in their turned group follows a shape outside it", async () => {
		const groups = [WIDE, { ...INNER, rot: 30 * DEGREE }]
		const glued =
			'<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="3" name="Connector"/><p:cNvCxnSpPr><a:endCxn id="5" idx="1"/></p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr>' +
			`<p:spPr>${xfrmXml(FIRST)}<a:prstGeom prst="line"><a:avLst/></a:prstGeom></p:spPr></p:cxnSp>`
		const outside = xfrm(6_000_000, 3_000_000, 500_000, 500_000)
		const source = buildPptx({ slides: [{ shapes: groupsXml(groups, glued + arrow(4, SECOND)) + arrow(5, outside) }] })
		const h = await editHarness(source, { emit: emitPptx })
		const node = await h.slide(0)
		const still = shownIn(node, 4)

		await h.command({
			family: "shape",
			kind: "setXfrm",
			target: { slide: node.ref, id: 5 },
			xfrm: { ...outside, x: outside.x + 900_000, y: outside.y + 400_000 }
		})
		expect(shapeById(node.shapes, 21)?.xfrm).not.toEqual(groups[1])
		close(shownIn(node, 4), still, 4)
		h.close()
	})

	it.each(CHAINS)("ungroup from the inside out into the boxes they showed: %s", async (_name, groups, own) => {
		const h = await editHarness(pptx(groups, own), { emit: emitPptx })
		const node = await h.slide(0)
		const shown = shownThrough(groups, own)

		for (let k = groups.length - 1; k >= 0; k--) {
			expect(await h.command({ family: "shape", kind: "ungroup", slide: node.ref, group: 20 + k })).toMatchObject({ ok: true })
			close(shownIn(node, 3), shown, 4, String(k))
		}

		h.close()
	})

	it("stay where an ODP group stretched and then edited showed them, saved and read back", async () => {
		const plain = await freshFromPptx(pptx([{ ...WIDE, cx: 2_000_000 }], UPRIGHT))

		if ("kind" in plain) throw new Error(plain.reason)

		const d = await driveSession(plain.bytes)
		const slide = d.session.deck.slides[0] as SlideRef
		const group = async (): Promise<ShapeNode> => (await odpParts(d.session.deck)?.slide(slide))?.shapes[0] as ShapeNode
		const before = await group()
		const box = before.xfrm as Xfrm

		expect(
			await d.command({ family: "shape", kind: "setXfrm", target: { slide, id: before.id }, xfrm: { ...box, cx: box.cx * 2 } })
		).toMatchObject({ ok: true })

		const stretched = await group()
		const child = stretched.children?.[0] as ShapeNode
		const own = child.xfrm as Xfrm
		const shown = shownThrough([stretched.xfrm as Xfrm], own)

		// As high as before, twice as wide on the slide.
		expect(Math.abs(shown.cx - own.cx)).toBeLessThanOrEqual(1)
		expect(Math.abs(shown.cy - own.cy * 2)).toBeLessThanOrEqual(1)

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })
		expect(await modelVsFile(d, saved.bytes as Uint8Array, "odp")).toBe("")

		const back = leaf(slideAt(await openOdpDeck(saved.bytes as Uint8Array), 0).shapes)

		for (const key of KEYS) expect(Math.abs(back[key] - shown[key]), key).toBeLessThanOrEqual(400)
	})
})

describe("an ODP group fitted to a member on its side", () => {
	it("takes the bounds the writer places it in", () => {
		const group: ShapeNode = { ...nested([{ ...WIDE, x: 0, y: 0 }], UPRIGHT) }

		refitGroups([group], new Set([3]))

		// Its box on the slide: 800,000 wide and 1,000,000 high about (3,000,000, 500,000).
		expect(group.xfrm).toMatchObject({
			x: 2_600_000,
			y: 0,
			cx: 800_000,
			cy: 1_000_000,
			chX: 1_300_000,
			chY: 0,
			chCx: 400_000,
			chCy: 1_000_000
		})
	})
})
