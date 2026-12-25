import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import { ITEM_FLOATS, ItemFloat, multiply } from "../core/drawingml/displayList"
import { insertChartOp, sampleChartCells } from "../core/presentation/edit/commands/chart"
import { canFlip, flipOp } from "../core/presentation/edit/commands/shape"
import type { SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import type { SlideRender } from "../core/presentation/output"
import { renderSlideFor } from "../dom/presentation/engine/view"
import { slideShapes } from "../react/presentation/edit/selection"
import { buildPptx, body, para, sp, xfrm } from "./pptxFixtures"
import { driveSession } from "./odpWriteDrive"
import { editHarness, shapeById } from "./presentationEditFixtures"
import { tableFrame } from "./presentationObjectsFixtures"

// A group holding a table (or another graphic frame) cannot be flipped either: the flip would mirror the table, which
// has no flip PowerPoint draws (ECMA-376 §19.3.1.21). The Rotate menu does not offer it, and the command refuses it.

const GROUP = 9

function groupDeck(): Uint8Array {
	const box = '<a:off x="0" y="0"/><a:ext cx="4000000" cy="2000000"/><a:chOff x="0" y="0"/><a:chExt cx="4000000" cy="2000000"/>'

	return buildPptx({
		slides: [
			{
				shapes:
					sp(2, "Title 1", 'type="title"', "", body(para("Group"))) +
					`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(GROUP)}" name="Group 9"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm>${box}</a:xfrm></p:grpSpPr>` +
					tableFrame(3, [
						["A1", "B1"],
						["A2", "B2"]
					]) +
					sp(4, "Box", undefined, `${xfrm(3000000, 0, 1000000, 1000000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`) +
					"</p:grpSp>"
			}
		]
	})
}

describe("flipping a group that holds a table", () => {
	it("is not offered, and is refused as the command, the group kept as it was", async () => {
		const h = await editHarness(groupDeck(), { emit: emitPptx } as never)
		const slide = h.session.deck.slides[0] as SlideRef
		const render = await renderSlideFor(h.context, slide)
		const group = slideShapes(render).find(shape => shape.id === GROUP)

		expect(group).toBeDefined()
		expect(canFlip(group as NonNullable<typeof group>)).toBe(false)

		const before = shapeById((await h.slide(0)).shapes, GROUP)?.xfrm as Xfrm
		const result = await h.command({ family: "shape", kind: "setXfrm", target: { slide, id: GROUP }, xfrm: { ...before, flipH: true } })

		expect(result).toMatchObject({ ok: false, refusal: "unsupported" })
		expect(shapeById((await h.slide(0)).shapes, GROUP)?.xfrm?.flipH).toBe(false)
		expect(
			await h.command({ family: "shape", kind: "setXfrms", slide, xfrms: [{ id: GROUP, xfrm: { ...before, flipV: true } }] })
		).toMatchObject({ ok: false, refusal: "unsupported" })
	})
})

describe("flipping a group that holds a chart", () => {
	for (const nested of [false, true])
		it(`is not offered, and is refused as the command${nested ? ", the chart a group deeper" : ""}`, async () => {
			const d = await driveSession(
				buildPptx({
					slides: [
						{
							shapes:
								sp(
									2,
									"Box 2",
									undefined,
									`${xfrm(0, 3000000, 1000000, 1000000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
								) +
								sp(
									3,
									"Box 3",
									undefined,
									`${xfrm(2000000, 3000000, 1000000, 1000000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
								)
						}
					]
				}),
				"pptx"
			)
			const slide = d.session.deck.slides[0] as SlideRef
			const cells = sampleChartCells({ categories: ["A", "B"], series: ["North"] })

			expect((await d.command(insertChartOp(d.session.deck, slide, 0, "column", cells))).ok).toBe(true)

			const chart = (d.session.deck.nodes.get(slide) as SlideNode).shapes.find(shape => shape.frame?.kind === "chart")?.id ?? 0

			expect((await d.command({ family: "shape", kind: "group", slide, shapes: [chart, 2], id: 50 })).ok).toBe(true)
			if (nested) expect((await d.command({ family: "shape", kind: "group", slide, shapes: [50, 3], id: 60 })).ok).toBe(true)

			const id = nested ? 60 : 50
			const group = slideShapes(await renderSlideFor(d.context, slide)).find(shape => shape.id === id)

			expect(group).toBeDefined()
			expect(canFlip(group as NonNullable<typeof group>)).toBe(false)

			const before = (d.session.deck.nodes.get(slide) as SlideNode).shapes.find(shape => shape.id === id)?.xfrm as Xfrm

			expect(
				await d.command({ family: "shape", kind: "setXfrm", target: { slide, id }, xfrm: { ...before, flipH: true } })
			).toMatchObject({ ok: false, refusal: "unsupported" })
		})
})

describe("flipping a group that holds text", () => {
	const deck = (): Uint8Array =>
		buildPptx({
			slides: [
				{
					shapes:
						`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(GROUP)}" name="Group 9"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="4000000" cy="2000000"/><a:chOff x="1000000" y="1000000"/><a:chExt cx="4000000" cy="2000000"/></a:xfrm></p:grpSpPr>` +
						sp(
							3,
							"Text",
							undefined,
							'<a:xfrm rot="1200000"><a:off x="1000000" y="1000000"/><a:ext cx="2000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rtTriangle"><a:avLst/></a:prstGeom>',
							body(para("Text"))
						) +
						sp(
							4,
							"Box",
							undefined,
							`${xfrm(3000000, 2000000, 2000000, 1000000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
						) +
						"</p:grpSp>"
				}
			]
		})

	for (const axis of ["horizontal", "vertical"] as const)
		it(`leaves the text readable, where the ungrouped shape shows it: ${axis}`, async () => {
			const h = await editHarness(deck(), { emit: emitPptx } as never)
			const slide = h.session.deck.slides[0] as SlideRef
			const textMatrix = async (): Promise<readonly number[]> => {
				const layer = (await renderSlideFor(h.context, slide)).layers.find(each => each.textMatrix !== undefined)

				if (layer?.textMatrix === undefined) throw new Error("no text layer")

				return layer.textMatrix
			}
			const group = slideShapes(await renderSlideFor(h.context, slide)).find(shape => shape.id === GROUP)

			expect((await h.command(flipOp(slide, [group as NonNullable<typeof group>], axis) as never)).ok).toBe(true)

			const grouped = await textMatrix()
			const [a = 0, b = 0, c = 0, d = 0] = grouped

			expect(a * d - b * c).toBeCloseTo(1, 6)
			expect((await h.command({ family: "shape", kind: "ungroup", slide, group: GROUP })).ok).toBe(true)

			const alone = await textMatrix()

			for (let k = 0; k < 6; k++) expect(grouped[k]).toBeCloseTo(alone[k] ?? NaN, 2)
		})
})

describe("grouping lines on one line", () => {
	// Where each drawn item's box starts and ends on the slide, px.
	const drawn = (render: SlideRender): number[][] =>
		render.layers.flatMap(layer =>
			Array.from({ length: layer.drawing.itemCount }, (_, item) => {
				const f = (field: number): number => layer.drawing.itemFloats[item * ITEM_FLOATS + field] ?? NaN
				const [a = 0, b = 0, c = 0, d = 0, e = 0, g = 0] = multiply(
					layer.matrix,
					[ItemFloat.A, ItemFloat.B, ItemFloat.C, ItemFloat.D, ItemFloat.E, ItemFloat.F].map(f)
				)
				const w = f(ItemFloat.WIDTH)
				const h = f(ItemFloat.HEIGHT)

				return [e, g, a * w + c * h + e, b * w + d * h + g].map(value => Math.round(value))
			})
		)
	const line = (id: number, box: string): string =>
		`<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${String(id)}" name="Line ${String(id)}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${box}<a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></p:spPr></p:cxnSp>`

	for (const [name, shapes, places] of [
		[
			"across",
			line(3, xfrm(952500, 952500, 762000, 0)) + line(4, xfrm(2095500, 952500, 762000, 0)),
			[
				[100, 100, 180, 100],
				[220, 100, 300, 100]
			]
		],
		[
			"down",
			line(3, xfrm(952500, 952500, 0, 762000)) + line(4, xfrm(952500, 2095500, 0, 762000)),
			[
				[100, 100, 100, 180],
				[100, 220, 100, 300]
			]
		]
	] as const)
		it(`keeps them where they are: ${name}`, async () => {
			const h = await editHarness(buildPptx({ slides: [{ shapes }] }), { emit: emitPptx } as never)
			const slide = h.session.deck.slides[0] as SlideRef

			expect(drawn(await renderSlideFor(h.context, slide))).toEqual(places)
			expect((await h.command({ family: "shape", kind: "group", slide, shapes: [3, 4], id: 50 })).ok).toBe(true)
			expect(drawn(await renderSlideFor(h.context, slide))).toEqual(places)

			// Moved off its child space.
			const before = shapeById((await h.slide(0)).shapes, 50)?.xfrm as Xfrm

			expect(
				(
					await h.command({
						family: "shape",
						kind: "setXfrm",
						target: { slide, id: 50 },
						xfrm: { ...before, x: before.x + 1905000, y: before.y + 952500 }
					})
				).ok
			).toBe(true)
			expect(drawn(await renderSlideFor(h.context, slide))).toEqual(
				places.map(([x, y, right, bottom]) => [x + 200, y + 100, right + 200, bottom + 100])
			)
		})
})
