import { describe, expect, it } from "vitest"
import type { ApplyContext, Inverse } from "../core/presentation/edit/apply"
import { applyShape } from "../core/presentation/edit/apply/shape"
import { duplicateOp, xfrmsOp } from "../core/presentation/edit/commands/shape"
import type { DeckOp, ShapeOp } from "../core/presentation/edit/ops"
import {
	childFromParent,
	childInParent,
	fittedGroupXfrm,
	holdingGroups,
	ownDelta,
	ownThrough,
	shownThrough,
	toParent
} from "../core/presentation/groupSpace"
import {
	slideRef,
	type Deck,
	type FillProps,
	type ShapeNode,
	type ShapeStyleRefs,
	type SlideNode,
	type SlideRef,
	type Xfrm
} from "../core/presentation/model"
import { renderSlide } from "../core/presentation/render/slide"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { review } from "../dom/presentation/engine/review"
import { SLIDE, THEME, THEME_PART, deckOf as deckOfRender, renderServices } from "./fixtures/presentation/renderDeck"
import { odpBytes, page } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { editDeck, shapeById } from "./presentationEditFixtures"
import { buildPptx, sp, xfrm as boxXml } from "./pptxFixtures"

// Editing a group's members in place: their boxes between the slide and the group's child space, and a pptx group
// fitted to its members (PowerPoint keeps a group's box at its members' bounds) without anything moving on the slide.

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

const CONTEXT = { newShapeId: () => 100 } as unknown as ApplyContext

function close(a: Xfrm, b: Xfrm, slack = 2): void {
	expect(Math.abs(a.x - b.x)).toBeLessThanOrEqual(slack)
	expect(Math.abs(a.y - b.y)).toBeLessThanOrEqual(slack)
	expect(Math.abs(a.cx - b.cx)).toBeLessThanOrEqual(slack)
	expect(Math.abs(a.cy - b.cy)).toBeLessThanOrEqual(slack)
	expect(a.rot).toBe(b.rot)
	expect(a.flipH).toBe(b.flipH)
	expect(a.flipV).toBe(b.flipV)
}

describe("a member's box between the slide and its group's child space", () => {
	const groups: readonly Xfrm[] = [
		xfrm(1000, 2000, 4000, 2000, { chX: 0, chY: 0, chCx: 2000, chCy: 1000 }),
		xfrm(1000, 2000, 4000, 2000, { rot: 5_400_000, chX: 500, chY: 500, chCx: 4000, chCy: 4000 }),
		xfrm(1000, 2000, 4000, 2000, { flipH: true, rot: 1_800_000, chX: 0, chY: 0, chCx: 8000, chCy: 4000 }),
		xfrm(1000, 2000, 4000, 2000)
	]
	const child = xfrm(200, 300, 600, 400, { rot: 600_000, flipV: true })

	it("goes back to the member's own box exactly for scaled, turned and mirrored groups", () => {
		for (const group of groups) close(childFromParent(group, childInParent(group, child)), child)
	})

	it("through nested groups, outermost first", () => {
		const outer = groups[1] as Xfrm
		const inner = xfrm(100, 100, 1000, 800, { chX: 0, chY: 0, chCx: 2000, chCy: 1600, flipH: true })
		const shown = shownThrough([outer, inner], child)

		expect(shown).toEqual(childInParent(outer, childInParent(inner, child)))
		close(ownThrough([outer, inner], shown), child)
	})

	it("takes a move on the slide into the group's scale and turn", () => {
		// Scaled 2×: 100 EMU on the slide is 50 in the child space.
		expect(ownDelta([groups[0] as Xfrm], 100, 0)).toEqual({ dx: 50, dy: 0 })
		// Turned a quarter clockwise: a move right on the slide is a move up in the child space.
		const turned = ownDelta([xfrm(0, 0, 1000, 1000, { rot: 5_400_000 })], 100, 0)

		expect(turned.dx).toBe(0)
		expect(turned.dy).toBe(-100)
	})
})

describe("a group fitted to its members", () => {
	it("keeps every member where it shows on the slide, turned and scaled", () => {
		const group: ShapeNode = {
			id: 2,
			name: "Group",
			hidden: false,
			kind: "grpSp",
			xfrm: xfrm(1000, 1000, 2000, 2000, { rot: 1_800_000, chX: 0, chY: 0, chCx: 1000, chCy: 1000 }),
			children: [
				{ id: 3, name: "a", hidden: false, kind: "sp", xfrm: xfrm(0, 0, 400, 400) },
				{ id: 4, name: "b", hidden: false, kind: "sp", xfrm: xfrm(900, 700, 600, 500) }
			]
		}
		const before = (group.children ?? []).map(member => shownThrough([group.xfrm as Xfrm], member.xfrm as Xfrm))
		const fitted = fittedGroupXfrm(group) as Xfrm

		expect(fitted).toMatchObject({ chX: 0, chY: 0, chCx: 1500, chCy: 1200, rot: 1_800_000 })
		expect(fitted.cx).toBe(3000)
		;(group.children ?? []).forEach((member, k) => {
			close(shownThrough([fitted], member.xfrm as Xfrm), before[k] as Xfrm)
		})
	})

	it("leaves a group that already fits", () => {
		const group: ShapeNode = {
			id: 2,
			name: "Group",
			hidden: false,
			kind: "grpSp",
			xfrm: xfrm(0, 0, 100, 100, { chX: 0, chY: 0, chCx: 100, chCy: 100 }),
			children: [{ id: 3, name: "a", hidden: false, kind: "sp", xfrm: xfrm(0, 0, 100, 100) }]
		}

		expect(fittedGroupXfrm(group)).toBeUndefined()
	})

	it("lists the groups holding a shape innermost first", () => {
		const inner: ShapeNode = {
			id: 3,
			name: "",
			hidden: false,
			kind: "grpSp",
			children: [{ id: 4, name: "", hidden: false, kind: "sp" }]
		}
		const outer: ShapeNode = { id: 2, name: "", hidden: false, kind: "grpSp", children: [inner] }

		expect(holdingGroups([outer], new Set([4])).map(group => group.id)).toEqual([3, 2])
	})
})

function deckOf(format: "pptx" | "odp", turn = 0): { readonly deck: Deck; readonly node: SlideNode; readonly group: ShapeNode } {
	const ref = slideRef(256)
	const group: ShapeNode = {
		id: 2,
		name: "Group",
		hidden: false,
		kind: "grpSp",
		xfrm: xfrm(1000, 1000, 2000, 1000, { rot: turn, chX: 0, chY: 0, chCx: 1000, chCy: 500 }),
		children: [
			{ id: 3, name: "a", hidden: false, kind: "sp", xfrm: xfrm(0, 0, 400, 200) },
			{ id: 4, name: "b", hidden: false, kind: "sp", xfrm: xfrm(600, 300, 400, 200) }
		]
	}
	const node = {
		ref,
		kind: "slide",
		part: "/ppt/slides/slide1.xml",
		shapes: [group],
		comments: [],
		revision: 0,
		showMasterShapes: true,
		hidden: false
	} as unknown as SlideNode
	const deck = { gate: [], format, size: { cx: 12_192_000, cy: 6_858_000 }, nodes: new Map([[ref, node]]) } as unknown as Deck

	return { deck, node, group }
}

function apply(deck: Deck, op: DeckOp): Inverse {
	const result = applyShape.apply(deck, op as ShapeOp, CONTEXT)

	if (result.kind !== "applied") throw new Error(`refused: ${result.reason}`)

	return result.inverse
}

function undo(deck: Deck, inverse: Inverse): void {
	for (const op of inverse.ops) apply(deck, op)
}

describe("moving a group's member (pptx)", () => {
	it("fits the group to its members in the same step, and the undo puts both boxes back exactly", () => {
		const { deck, node, group } = deckOf("pptx")
		const priorGroup = structuredClone(group.xfrm)
		const member = group.children?.[1] as ShapeNode
		const inverse = apply(deck, {
			family: "shape",
			kind: "setXfrm",
			target: { slide: node.ref, id: 4 },
			xfrm: xfrm(1400, 300, 400, 200)
		})

		// The member reaches past the old child extent: the group grows to hold it, scale kept.
		expect(group.xfrm).toMatchObject({ x: 1000, y: 1000, cx: 3600, cy: 1000, chX: 0, chY: 0, chCx: 1800, chCy: 500 })
		expect(inverse.ops.at(-1)).toMatchObject({ kind: "setXfrms", exact: true, xfrms: [{ id: 2, xfrm: priorGroup }] })

		undo(deck, inverse)

		expect(member.xfrm).toEqual(xfrm(600, 300, 400, 200))
		expect(group.xfrm).toEqual(priorGroup)
	})

	it("keeps an ODP group to its own refit (members' bounds through a straight mapping)", () => {
		const { deck, node, group } = deckOf("odp")
		const inverse = apply(deck, {
			family: "shape",
			kind: "setXfrm",
			target: { slide: node.ref, id: 4 },
			xfrm: xfrm(1400, 300, 400, 200)
		})

		expect(inverse.ops.some(op => op.family === "shape" && op.kind === "setXfrms" && op.exact === true)).toBe(false)
		expect(group.xfrm?.cx).toBe(3600)
	})

	it("an exact setXfrms fits nothing", () => {
		const { deck, node, group } = deckOf("pptx")
		const prior = structuredClone(group.xfrm)

		apply(deck, {
			family: "shape",
			kind: "setXfrms",
			slide: node.ref,
			exact: true,
			xfrms: [{ id: 4, xfrm: xfrm(1400, 300, 400, 200) }]
		})

		expect(group.xfrm).toEqual(prior)
	})

	it("fits the group after a member is deleted or duplicated, and the undo restores it", () => {
		const { deck, node, group } = deckOf("pptx")
		const prior = structuredClone(group.xfrm)
		const removed = apply(deck, { family: "shape", kind: "delete", slide: node.ref, shapes: [4] })

		expect(group.xfrm).toMatchObject({ cx: 800, cy: 400, chCx: 400, chCy: 200 })

		expect(removed.ops.at(-1)).toMatchObject({ kind: "setXfrms", exact: true })

		undo(deck, removed)

		expect(group.xfrm).toEqual(prior)
		expect(group.children?.map(member => member.id)).toEqual([3, 4])

		const copied = apply(deck, { family: "shape", kind: "duplicate", slide: node.ref, shapes: [4], dx: 400, dy: 0 })

		expect(group.xfrm).toMatchObject({ cx: 2800, chCx: 1400 })

		undo(deck, copied)

		expect(group.xfrm).toEqual(prior)
	})

	it("a group moved together with its member goes back to the box it had", () => {
		const { deck, node, group } = deckOf("pptx")
		const prior = structuredClone(group.xfrm) as Xfrm
		const inverse = apply(deck, {
			family: "shape",
			kind: "setXfrms",
			slide: node.ref,
			xfrms: [
				{ id: 2, xfrm: { ...prior, x: 5000 } },
				{ id: 4, xfrm: xfrm(1400, 300, 400, 200) }
			]
		})

		undo(deck, inverse)

		expect(group.xfrm).toEqual(prior)
	})

	it("the editor's ops write a member's slide box in the group's child space", () => {
		const { node, group } = deckOf("pptx", 0)
		const space = [group.xfrm as Xfrm]
		const own = (group.children?.[0] as ShapeNode).xfrm as Xfrm
		const shown = shownThrough(space, own)
		const moved = { ...shown, x: shown.x + 200 }
		const op = xfrmsOp(node.ref, [{ id: 3, xfrm: shown, space }], [{ id: 3, xfrm: moved }])

		// Scaled 2× along x: 200 EMU on the slide is 100 in the group.
		expect(op).toMatchObject({ kind: "setXfrm", target: { id: 3 }, xfrm: { x: 100, y: 0, cx: 400, cy: 200 } })
		expect(duplicateOp(node.ref, [3], 200, 100, space)).toMatchObject({ dx: 100, dy: 50 })
		expect(toParent(space[0] as Xfrm, 0, 0)).toEqual({ x: 1000, y: 1000 })
	})
})

type Drive = Awaited<ReturnType<typeof driveSession>>

async function firstSlide(d: Drive): Promise<SlideNode> {
	const node = await pptxParts(d.session.deck)?.slide(d.session.deck.slides[0] as SlideRef)

	if (node === undefined) throw new Error("no slide")

	return node
}

const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const GREEN: FillProps = { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } }

function groupXml(id: number, box: string, members: string): string {
	return `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Group ${String(id)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>${box}</p:grpSpPr>${members}</p:grpSp>`
}

function scaledBox(x: number, y: number, cx: number, cy: number, chX: number, chY: number, chCx: number, chCy: number): string {
	return (
		`<a:xfrm><a:off x="${String(x)}" y="${String(y)}"/><a:ext cx="${String(cx)}" cy="${String(cy)}"/>` +
		`<a:chOff x="${String(chX)}" y="${String(chY)}"/><a:chExt cx="${String(chCx)}" cy="${String(chCy)}"/></a:xfrm>`
	)
}

describe("undoing an edit that replaced a group's member (pptx)", () => {
	const style: ShapeStyleRefs = { ln: { idx: 1 }, fill: { idx: 1 }, effect: { idx: 0 }, font: { idx: "minor" } }
	const edits: readonly (readonly [string, (slide: SlideRef) => DeckOp])[] = [
		["a fill", slide => ({ family: "shape", kind: "setProps", target: { slide, id: 7 }, props: { fill: GREEN } })],
		["an outline", slide => ({ family: "shape", kind: "patchLine", target: { slide, id: 7 }, line: { w: 12_700 } })],
		[
			"an effect",
			slide => ({
				family: "shape",
				kind: "patchEffects",
				target: { slide, id: 7 },
				kinds: ["softEdge"],
				effects: [{ kind: "softEdge", rad: 12_700 }]
			})
		],
		["a style", slide => ({ family: "shape", kind: "setStyle", target: { slide, id: 7 }, style })],
		["a z-order", slide => ({ family: "shape", kind: "zOrder", slide, shapes: [7], to: "front" })]
	]

	it.each(edits)("%s: the group keeps its box, and a later edit of the slide saves", async (_name, op) => {
		const d = await driveSession(editDeck(), "pptx")
		const node = await firstSlide(d)
		const prior = structuredClone(shapeById(node.shapes, 6)?.xfrm)

		expect(await d.command(op(node.ref))).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true, dirty: false })
		expect(shapeById(node.shapes, 6)?.xfrm).toEqual(prior)

		expect(
			await d.command({ family: "shape", kind: "setProps", target: { slide: node.ref, id: 3 }, props: { fill: GREEN } })
		).toMatchObject({ ok: true })
		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})

	it("an ungrouping or a grouping inside another group leaves that group's box", async () => {
		const inner = groupXml(
			10,
			scaledBox(0, 0, 1000, 1000, 0, 0, 1000, 1000),
			sp(11, "a", undefined, boxXml(0, 0, 400, 400) + RECT) + sp(12, "b", undefined, boxXml(600, 600, 400, 400) + RECT)
		)
		const outer = groupXml(
			20,
			scaledBox(5000, 5000, 6000, 2000, 0, 0, 3000, 1000),
			inner + sp(13, "c", undefined, boxXml(1500, 0, 400, 400) + RECT) + sp(14, "d", undefined, boxXml(2600, 0, 400, 400) + RECT)
		)
		const d = await driveSession(
			buildPptx({ slides: [{ shapes: outer + sp(3, "Other", undefined, boxXml(0, 0, 500, 500) + RECT) }] }),
			"pptx"
		)
		const node = await firstSlide(d)
		const prior = structuredClone(shapeById(node.shapes, 20)?.xfrm)

		for (const op of [
			{ family: "shape", kind: "ungroup", slide: node.ref, group: 10 },
			{ family: "shape", kind: "group", slide: node.ref, shapes: [13, 14] }
		] as const) {
			expect(await d.command(op)).toMatchObject({ ok: true })
			expect(await d.undo()).toMatchObject({ ok: true, dirty: false })
			expect(shapeById(node.shapes, 20)?.xfrm).toEqual(prior)
		}

		await d.command({ family: "shape", kind: "setProps", target: { slide: node.ref, id: 3 }, props: { fill: GREEN } })
		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})
})

describe("aligning and distributing a group without a child space (pptx)", () => {
	const bare = (id: number, x: number): string =>
		groupXml(id, boxXml(x, 1000, 2000, 1000), sp(id + 1, "m", undefined, boxXml(x, 1000, 2000, 1000) + RECT))
	const ops: readonly (readonly [string, (slide: SlideRef) => DeckOp, number])[] = [
		["align", slide => ({ family: "shape", kind: "align", slide, shapes: [10], edge: "left", relativeTo: "slide" }), 0],
		[
			"distribute",
			slide => ({ family: "shape", kind: "distribute", slide, shapes: [20, 10, 30], axis: "horizontal", relativeTo: "selection" }),
			9000
		]
	]

	it.each(ops)("%s carries the members along; the undo puts them back, and both states save", async (_name, op, x) => {
		const d = await driveSession(buildPptx({ slides: [{ shapes: bare(10, 5000) + bare(20, 1000) + bare(30, 17_000) }] }), "pptx")
		const node = await firstSlide(d)
		const shown = (): number => {
			const group = shapeById(node.shapes, 10)

			return shownThrough([group?.xfrm as Xfrm], group?.children?.[0]?.xfrm as Xfrm).x
		}

		expect(await d.command(op(node.ref))).toMatchObject({ ok: true })
		expect(shown()).toBe(x)
		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(shown()).toBe(5000)
		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})
})

describe("a pptx group's box after an undo", () => {
	const recolor = (slide: SlideRef, id: number): DeckOp => ({ family: "shape", kind: "setName", target: { slide, id }, name: "Other" })
	const box = (id: number, x: number, y: number, cx = 400_000, cy = 300_000): string =>
		sp(id, `Box ${String(id)}`, undefined, boxXml(x, y, cx, cy) + RECT)
	const scaled = (id: number, own: string, child: string, members: string): string =>
		`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Group ${String(id)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>` +
		`${own.replace("</a:xfrm>", `${child}</a:xfrm>`)}</p:grpSpPr>${members}</p:grpSp>`

	it("is the one it had, the outer of two scaled groups too, and the slide saves", async () => {
		const inner = scaled(
			10,
			boxXml(0, 0, 1_500_000, 1_500_000),
			'<a:chOff x="0" y="0"/><a:chExt cx="1000000" cy="1000000"/>',
			box(11, 0, 0) + box(12, 600_000, 700_000)
		)
		const outer = scaled(
			20,
			boxXml(500_000, 500_000, 6_000_000, 3_000_000),
			'<a:chOff x="0" y="0"/><a:chExt cx="3000000" cy="1500000"/>',
			inner + box(14, 1_800_000, 0) + box(15, 2_600_000, 1_200_000)
		)
		const d = await driveSession(buildPptx({ slides: [{ shapes: outer + box(4, 100, 100) }] }), "pptx")
		const node = await firstSlide(d)
		const before = structuredClone(node.shapes.map(shape => [shape.xfrm, shape.children?.map(child => child.xfrm)]))

		for (const [x, y] of [
			[215_450, 512_195],
			[611_111, 633_333],
			[123_457, 700_001]
		] as const) {
			expect(
				await d.command({
					family: "shape",
					kind: "setXfrm",
					target: { slide: node.ref, id: 12 },
					xfrm: xfrm(x, y, 400_000, 300_000)
				})
			).toMatchObject({ ok: true })
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(node.shapes.map(shape => [shape.xfrm, shape.children?.map(child => child.xfrm)])).toEqual(before)
		}

		expect(await d.command(recolor(node.ref, 4))).toMatchObject({ ok: true })
		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})

	it("has no child space again where the file states none", async () => {
		const d = await driveSession(
			buildPptx({
				slides: [
					{
						shapes:
							groupXml(
								10,
								boxXml(5_000_000, 5_000_000, 2_000_000, 1_000_000),
								box(11, 5_000_000, 5_000_000, 1_000_000, 700_000) + box(12, 6_000_000, 5_300_000, 1_000_000, 700_000)
							) + box(4, 100, 100)
					}
				]
			}),
			"pptx"
		)
		const node = await firstSlide(d)
		const before = structuredClone(shapeById(node.shapes, 10)?.xfrm)

		expect(await d.command({ family: "shape", kind: "delete", slide: node.ref, shapes: [11] })).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(shapeById(node.shapes, 10)?.xfrm).toEqual(before)
		expect(await d.command(recolor(node.ref, 4))).toMatchObject({ ok: true })
		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})
})

describe("an ODP group's box after its members change", () => {
	const member = (name: string, x: number, y: number): string =>
		`<draw:custom-shape draw:name="${name}" svg:x="${String(x)}cm" svg:y="${String(y)}cm" svg:width="2cm" svg:height="2cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
	const bytes = (): Uint8Array =>
		odpBytes({ body: page(`<draw:g draw:name="Group">${member("A", 1, 1)}${member("B", 5, 3)}${member("C", 10, 6)}</draw:g>`) })
	const groupOf = async (d: Drive): Promise<ShapeNode> => {
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		return d.session.deck.nodes.get(slide)?.shapes.find(shape => shape.name === "Group") as ShapeNode
	}
	const cm = (value: number): number => value * 360_000
	const edits: readonly (readonly [string, Partial<Xfrm>, (slide: SlideRef, ids: readonly number[]) => DeckOp])[] = [
		[
			"aligned",
			{ x: cm(1), y: cm(1), cx: cm(2), cy: cm(7) },
			(slide, shapes) => ({ family: "shape", kind: "align", slide, shapes, edge: "left", relativeTo: "selection" })
		],
		[
			"distributed over the slide",
			{ x: 0, y: cm(1), cx: cm(28), cy: cm(7) },
			(slide, shapes) => ({ family: "shape", kind: "distribute", slide, shapes, axis: "horizontal", relativeTo: "slide" })
		],
		[
			"deleted",
			{ x: cm(1), y: cm(1), cx: cm(6), cy: cm(4) },
			(slide, shapes) => ({ family: "shape", kind: "delete", slide, shapes: shapes.slice(2) })
		]
	]

	it.each(edits)("members %s: their bounds; undone, the box it had", async (_name, box, op) => {
		const d = await driveSession(bytes(), "odp")
		const group = await groupOf(d)
		const prior = structuredClone(group.xfrm)
		const slide = d.session.deck.slides[0] as SlideRef

		expect(
			await d.command(
				op(
					slide,
					(group.children ?? []).map(child => child.id)
				)
			)
		).toMatchObject({ ok: true })
		expect(group.xfrm).toMatchObject(box)

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })
		expect((await groupOf(await driveSession(saved.bytes as Uint8Array, "odp"))).xfrm).toMatchObject(box)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await groupOf(d)).xfrm).toEqual(prior)
	})

	it("a member's copy undone gives the box back; a group left empty keeps its box for the undo", async () => {
		const d = await driveSession(bytes(), "odp")
		const group = await groupOf(d)
		const prior = structuredClone(group.xfrm)
		const slide = d.session.deck.slides[0] as SlideRef
		const ids = (group.children ?? []).map(child => child.id)

		expect(
			await d.command({ family: "shape", kind: "duplicate", slide, shapes: ids.slice(2), dx: 360_000, dy: 360_000 })
		).toMatchObject({ ok: true })
		expect(group.xfrm?.cx).toBe(cm(12))
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(group.xfrm).toEqual(prior)

		expect(await d.command({ family: "shape", kind: "delete", slide, shapes: ids })).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect((await groupOf(d)).xfrm).toEqual(prior)
	})

	const line = (name: string, y: number): string =>
		`<draw:line draw:name="${name}" svg:x1="1cm" svg:y1="${String(y)}cm" svg:x2="6cm" svg:y2="${String(y)}cm"/>`
	const flattening: readonly (readonly [string, (slide: SlideRef, lines: readonly ShapeNode[]) => DeckOp])[] = [
		[
			"aligned",
			(slide, lines) => ({
				family: "shape",
				kind: "align",
				slide,
				shapes: lines.map(each => each.id),
				edge: "top",
				relativeTo: "selection"
			})
		],
		[
			"moved",
			(slide, [first, second]) => ({
				family: "shape",
				kind: "setXfrm",
				target: { slide, id: second?.id ?? 0 },
				xfrm: { ...(second?.xfrm as Xfrm), y: first?.xfrm?.y ?? 0 }
			})
		]
	]

	it.each(flattening)("lines %s onto one height leave no extent to fit by; undone, each group has the box it had", async (_name, op) => {
		const lines = `<draw:g draw:name="Lines">${line("A", 1)}${line("B", 3)}</draw:g>`
		const d = await driveSession(odpBytes({ body: page(`<draw:g draw:name="Group">${lines}${member("C", 10, 0)}</draw:g>`) }), "odp")
		const outer = await groupOf(d)
		const inner = outer.children?.find(child => child.name === "Lines") as ShapeNode
		const prior = structuredClone([outer.xfrm, inner.xfrm])
		const slide = d.session.deck.slides[0] as SlideRef

		expect(prior).toMatchObject([
			{ y: 0, cy: cm(3) },
			{ y: cm(1), cy: cm(2) }
		])

		for (let round = 0; round < 2; round++) {
			expect(await (round === 0 ? d.command(op(slide, inner.children ?? [])) : d.redo())).toMatchObject({ ok: true })
			expect([outer.xfrm, inner.xfrm]).toMatchObject([
				{ y: 0, cy: cm(2) },
				{ y: cm(1), cy: 0 }
			])
			expect((await d.save()).result).toMatchObject({ kind: "written" })
			expect(await d.undo()).toMatchObject({ ok: true })
			expect([outer.xfrm, inner.xfrm]).toEqual(prior)
			expect((await d.save()).result).toMatchObject({ kind: "written" })
		}
	})
})

describe("aligning a group's members to the slide", () => {
	it("aligns them in the group's child space when the group is not turned", () => {
		const { deck, node, group } = deckOf("pptx")
		const member = group.children?.[0] as ShapeNode

		apply(deck, { family: "shape", kind: "align", slide: node.ref, shapes: [3], edge: "left", relativeTo: "slide" } as DeckOp)

		// The slide's left edge (x 0) is -500 in a child space that starts at x 1000 at scale 2.
		expect(member.xfrm?.x).toBe(-500)
		expect(shownThrough([group.xfrm as Xfrm], member.xfrm as Xfrm).x).toBe(0)
	})

	it("refuses inside a turned group", () => {
		const { deck, node } = deckOf("pptx", 1_800_000)
		const result = applyShape.apply(
			deck,
			{ family: "shape", kind: "align", slide: node.ref, shapes: [3], edge: "left", relativeTo: "slide" } as ShapeOp,
			CONTEXT
		)

		expect(result.kind).toBe("refused")
	})
})

describe("a group's members in the slide's render", () => {
	it("carry their own box and the box they show at, a member group's members nested, hidden ones left out", async () => {
		const fixture = renderServices({ parts: { [THEME_PART]: THEME } })
		const group = xfrm(0, 0, 2000, 1000, { chX: 0, chY: 0, chCx: 1000, chCy: 1000 })
		const inner = xfrm(500, 0, 500, 500, { chX: 0, chY: 0, chCx: 500, chCy: 500 })
		const deck = deckOfRender(
			[],
			[],
			[
				{
					id: 2,
					name: "Group",
					hidden: false,
					kind: "grpSp",
					xfrm: group,
					children: [
						{ id: 3, name: "a", hidden: false, kind: "sp", txBox: true, xfrm: xfrm(0, 0, 400, 400), locks: { noSelect: true } },
						{ id: 4, name: "line", hidden: false, kind: "cxnSp", xfrm: xfrm(0, 500, 400, 0) },
						{ id: 5, name: "hidden", hidden: true, kind: "sp", xfrm: xfrm(0, 0, 10, 10) },
						{
							id: 6,
							name: "inner",
							hidden: false,
							kind: "grpSp",
							xfrm: inner,
							children: [{ id: 7, name: "b", hidden: false, kind: "sp", xfrm: xfrm(0, 0, 250, 250) }]
						}
					]
				}
			]
		)
		const render = await renderSlide(deck, SLIDE, fixture.services, { pause: () => Promise.resolve(), sliceMs: 8, now: () => 0 })
		const members = render.layers.find(layer => layer.box?.id === 2)?.box?.members ?? []

		expect(members.map(each => each.id)).toEqual([3, 4, 6])
		expect(members[0]).toMatchObject({ role: "shape", body: "textBox", locks: { noSelect: true }, own: xfrm(0, 0, 400, 400) })
		expect(members[0]?.xfrm).toMatchObject({ x: 0, y: 0, cx: 800, cy: 400 })
		expect(members[1]).toMatchObject({ line: true })
		expect(members[2]?.members?.[0]?.xfrm).toMatchObject({ x: 1000, y: 0, cx: 500, cy: 250 })
		// The empty text box member has a text layer of its own for the editor to enter.
		expect(render.layers.some(layer => layer.shape.id === 3 && layer.textMatrix !== undefined)).toBe(true)
	})
})
