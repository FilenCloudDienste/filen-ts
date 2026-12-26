import { describe, expect, it } from "vitest"
import { rgba } from "../core/drawingml/index"
import { emitPptx } from "../core/pptx/write/emit"
import { shownThrough } from "../core/presentation/groupSpace"
import type { Paragraph, Xfrm } from "../core/presentation/model"
import type { TextServices } from "../dom/presentation/engine/text"
import { MeasureCache } from "../core/text/index"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { editHarness, shapeById } from "./presentationEditFixtures"
import { FakeMeasurer, testFont } from "./textFixtures"

// A spAutoFit shape in flipped groups: the groups' flips never mirror its text, so the box grows on the slide as the
// same shape does outside of them.

const SHAPE = 3

const SERVICES: { text: TextServices } = {
	text: {
		shapeText: () =>
			Promise.resolve({
				kind: "shapeText",
				context: { listStyles: [], bodyPr: [], fonts: { color: () => rgba("000000"), typeface: typeface => typeface } },
				box: { width: 400, height: 100 },
				environment: { fonts: { resolve: () => testFont() }, cache: new MeasureCache(new FakeMeasurer()) },
				prepare: () => Promise.resolve(),
				options: {},
				refit: true,
				revision: 1
			})
	}
}

function xfrmXml(box: Xfrm): string {
	const child =
		box.chCx === undefined
			? ""
			: `<a:chOff x="${String(box.chX)}" y="${String(box.chY)}"/><a:chExt cx="${String(box.chCx)}" cy="${String(box.chCy)}"/>`

	return (
		`<a:xfrm rot="${String(box.rot)}" flipH="${String(box.flipH)}" flipV="${String(box.flipV)}">` +
		`<a:off x="${String(box.x)}" y="${String(box.y)}"/><a:ext cx="${String(box.cx)}" cy="${String(box.cy)}"/>${child}</a:xfrm>`
	)
}

// The shape's own box once eight lines are typed into it, inside `groups` (outermost first).
async function typedBox(groups: readonly Xfrm[], own: Xfrm, bodyPr: string): Promise<Xfrm> {
	const shape = sp(
		SHAPE,
		"Box",
		undefined,
		`${xfrmXml(own)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
		body(para("x"), `<a:bodyPr ${bodyPr}><a:spAutoFit/></a:bodyPr>`)
	)
	const shapes = groups.reduceRight(
		(inner, group, k) =>
			`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(20 + k)}" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
			`<p:grpSpPr>${xfrmXml(group)}</p:grpSpPr>${inner}</p:grpSp>`,
		shape
	)
	const h = await editHarness(buildPptx({ slides: [{ shapes }] }), { emit: emitPptx } as never, SERVICES)
	const slide = await h.slide(0)
	const paragraphs = Array.from({ length: 8 }, (): Paragraph => ({ pPr: {}, runs: [{ kind: "r", text: "line", rPr: { sz: 1200 } }] }))
	const result = await h.command({
		family: "text",
		kind: "setText",
		target: { slide: slide.ref, id: SHAPE },
		body: { bodyPr: shapeById(slide.shapes, SHAPE)?.text?.bodyPr ?? {}, paragraphs }
	})

	expect(result.ok).toBe(true)

	return { ...(shapeById((await h.slide(0)).shapes, SHAPE)?.xfrm as Xfrm) }
}

function box(turn: number, flipH: boolean, flipV: boolean): Xfrm {
	return { x: 2_000_000, y: 1_400_000, cx: 2_000_000, cy: 1_000_000, rot: turn * 60_000, flipH, flipV }
}

function group(turn: number, flipH: boolean, flipV: boolean): Xfrm {
	return {
		x: 500_000,
		y: 300_000,
		cx: 4_000_000,
		cy: 2_000_000,
		rot: turn * 60_000,
		flipH,
		flipV,
		chX: 1_000_000,
		chY: 1_000_000,
		chCx: 8_000_000,
		chCy: 4_000_000
	}
}

describe("a shape on its side sized to its text in groups scaled unevenly", () => {
	it.each(["horz", "vert"])("grows as it does outside of them (%s)", async vertical => {
		const wide = { ...group(0, false, false), cy: 4_000_000 }

		for (const turn of [0, 90, 270])
			for (const groups of [[wide], [wide, group(90, false, false)]]) {
				const bodyPr = `vert="${vertical}"`
				const own = box(turn, false, false)
				const grouped = shownThrough(groups, await typedBox(groups, own, bodyPr))
				const before = shownThrough(groups, own)
				const alone = await typedBox([], before, bodyPr)

				expect(alone.cx + alone.cy).toBeGreaterThan(before.cx + before.cy + 100_000)

				for (const key of ["x", "y", "cx", "cy"] as const) expect(Math.abs(grouped[key] - alone[key])).toBeLessThanOrEqual(3)
			}
	})
})

describe("a shape sized to its text in flipped groups", () => {
	const flips = [
		[false, false],
		[true, false],
		[false, true],
		[true, true]
	] as const

	for (const vertical of ["horz", "vert", "vert270", "eaVert", "mongolianVert"])
		for (const anchor of ["t", "ctr", "b"])
			it(`keeps the edge its text is anchored to (${vertical}, ${anchor})`, async () => {
				for (const [groupH, groupV] of flips)
					for (const own of [box(0, false, false), box(30, true, false), box(0, false, true)])
						for (const groups of [[group(0, groupH, groupV)], [group(0, true, false), group(20, groupH, groupV)]]) {
							const bodyPr = `vert="${vertical}" anchor="${anchor}"`
							const grouped = shownThrough(groups, await typedBox(groups, own, bodyPr))
							const before = shownThrough(groups, own)
							const alone = await typedBox([], before, bodyPr)

							expect(alone.cx + alone.cy).toBeGreaterThan(before.cx + before.cy + 100_000)

							// Within the rounding of the group's scale.
							for (const key of ["x", "y", "cx", "cy"] as const)
								expect(Math.abs(grouped[key] - alone[key])).toBeLessThanOrEqual(3)
						}
			})
})
