import { describe, expect, it } from "vitest"
import { insertShapeOp } from "../core/presentation/edit/commands/insert"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ColorModel, SchemeSlot, ShapeNode, SlideRef } from "../core/presentation/model"
import { deckAccessibility } from "../dom/presentation/engine/accessibility"
import { review } from "../dom/presentation/engine/review"
import { reopened } from "./modelVsFile"
import { odpBytes, page } from "./odpFixtures"
import { body, buildPptx, COLOR_MAP, para, sp, xfrm } from "./pptxFixtures"

// The text colour a Shape Styles pick gives a shape with its fill (setStyleColor): the p:style's font colour in pptx,
// the runs that hold a style's colour in ODP; read back, and undone with the fill.

type Drive = Awaited<ReturnType<typeof reopened>>

const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
const STYLE =
	'<p:style><a:lnRef idx="2"><a:schemeClr val="accent2"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent2"/></a:fillRef>' +
	'<a:effectRef idx="0"><a:schemeClr val="accent2"/></a:effectRef><a:fontRef idx="major"><a:schemeClr val="lt1"/></a:fontRef></p:style>'

const scheme = (slot: SchemeSlot): ColorModel => ({ kind: "scheme", slot })
const srgb = (rgb: string): ColorModel => ({ kind: "srgb", rgb })

function deck(inverted = false): Uint8Array {
	const text = body(para("Step 1"))

	return buildPptx({
		slides: [
			{
				shapes:
					sp(2, "Styled", undefined, `${xfrm(0, 0, 2_000_000, 900_000)}${RECT}`, text).replace("</p:spPr>", `</p:spPr>${STYLE}`) +
					sp(3, "Box", undefined, `${xfrm(0, 2_000_000, 2_000_000, 900_000)}${RECT}`, text) +
					sp(4, "Title", 'type="title"', "", text),
				...(inverted
					? {
							after: `<p:clrMapOvr><a:overrideClrMapping ${COLOR_MAP.replace('bg1="lt1" tx1="dk1"', 'bg1="dk1" tx1="lt1"')}/></p:clrMapOvr>`
						}
					: {})
			}
		]
	})
}

async function shapeOf(d: Drive, name: string): Promise<{ readonly slide: SlideRef; readonly shape: ShapeNode }> {
	const slide = d.session.deck.slides[0] as SlideRef

	await review(d.context, slide)

	const shape = d.session.deck.nodes.get(slide)?.shapes.find(each => each.name === name)

	if (shape === undefined) throw new Error(`no ${name}`)

	return { slide, shape }
}

function styled(target: { readonly slide: SlideRef; readonly id: number }, fill: ColorModel, color: ColorModel): DeckOp {
	return {
		family: "batch",
		kind: "batch",
		ops: [
			{ family: "shape", kind: "setProps", target, props: { fill: { kind: "solid", color: fill } } },
			{ family: "text", kind: "setStyleColor", target, color, replaces: ["FFFFFF", "000000"] }
		]
	}
}

// The contrast of the text of shape `name`, when it is too low to read.
async function lowContrast(d: Drive, name: string): Promise<number | undefined> {
	return (await deckAccessibility(d.context)).issues.find(issue => issue.kind === "lowContrast" && issue.object?.name === name)?.ratio
}

describe("a gallery style's text colour in pptx", () => {
	for (const inverted of [false, true])
		it(`reads on the background's fill ${inverted ? "with the colour map inverted" : "of the theme"}, in one step`, async () => {
			const d = await reopened(deck(inverted), "pptx")
			const { slide, shape } = await shapeOf(d, "Styled")
			const target = { slide, id: shape.id }
			const before = structuredClone(shape.style)
			const lost = inverted ? "tx1" : "bg1"

			// The fill with the text in its own colour, as the check sees it.
			expect(await d.command(styled(target, scheme(lost), scheme("lt1")))).toMatchObject({ ok: true })
			expect(await lowContrast(d, "Styled")).toBe(1)
			expect(await d.undo()).toMatchObject({ ok: true })

			expect(await d.command(styled(target, scheme("bg1"), scheme("tx1")))).toMatchObject({ ok: true })
			// The shape's other references and its heading font stay.
			expect((await shapeOf(d, "Styled")).shape.style).toEqual({ ...before, font: { idx: "major", color: scheme("tx1") } })
			expect(await lowContrast(d, "Styled")).toBeUndefined()

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")

			const read = (await shapeOf(await reopened(saved.bytes as Uint8Array, "pptx"), "Styled")).shape

			expect(read.style?.font).toEqual({ idx: "major", color: scheme("tx1") })
			expect(read.style?.ln.idx).toBe(2)
			expect(await d.undo()).toMatchObject({ ok: true })

			const undone = (await shapeOf(d, "Styled")).shape

			expect(undone.style).toEqual(before)
			expect(undone.props?.fill).toBeUndefined()
		})

	it("gives a shape without a style one that names only the text colour, and refuses a placeholder", async () => {
		const d = await reopened(deck(), "pptx")
		const { slide, shape } = await shapeOf(d, "Box")

		expect(await d.command(styled({ slide, id: shape.id }, scheme("accent1"), scheme("lt1")))).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect((await shapeOf(await reopened(saved.bytes as Uint8Array, "pptx"), "Box")).shape.style).toEqual({
			ln: { idx: 0 },
			fill: { idx: 0 },
			effect: { idx: 0 },
			font: { idx: "none", color: scheme("lt1") }
		})

		const title = (await shapeOf(d, "Title")).shape

		expect(await d.command(styled({ slide, id: title.id }, scheme("bg1"), scheme("tx1")))).toMatchObject({ ok: false })
		expect((await shapeOf(d, "Title")).shape.props?.fill).toBeUndefined()
	})
})

describe("a gallery style's text colour in ODP", () => {
	const TEXT =
		'<style:style style:name="T1" style:family="text"><style:text-properties fo:color="#ffffff"/></style:style>' +
		'<style:style style:name="T2" style:family="text"><style:text-properties fo:color="#ff0000"/></style:style>'
	const spans = '<text:p><text:span text:style-name="T1">White</text:span><text:span text:style-name="T2">Red</text:span></text:p>'
	const fills = (shape: ShapeNode): (string | undefined)[] =>
		(shape.text?.paragraphs ?? []).flatMap(paragraph =>
			paragraph.runs.map(run => {
				const fill = run.kind === "opaque" ? undefined : run.rPr.fill

				return fill === undefined || fill === "none" || fill.kind !== "solid" || fill.color.kind !== "srgb"
					? undefined
					: fill.color.rgb
			})
		)

	it("recolours the runs holding a style's colour and keeps the others, saved, undone and picked again", async () => {
		const d = await reopened(
			odpBytes({
				automatic: TEXT,
				body: page(
					`<draw:custom-shape draw:name="Box" svg:x="3cm" svg:y="6cm" svg:width="4cm" svg:height="2cm">${spans}<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
				)
			}),
			"odp"
		)
		const { slide, shape } = await shapeOf(d, "Box")
		const target = { slide, id: shape.id }

		expect(fills(shape)).toEqual(["FFFFFF", "FF0000"])
		expect(await d.command(styled(target, srgb("FFFFFF"), srgb("000000")))).toMatchObject({ ok: true })
		expect(fills((await shapeOf(d, "Box")).shape)).toEqual(["000000", "FF0000"])

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")
		expect(fills((await shapeOf(await reopened(saved.bytes as Uint8Array, "odp"), "Box")).shape)).toEqual(["000000", "FF0000"])
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(fills((await shapeOf(d, "Box")).shape)).toEqual(["FFFFFF", "FF0000"])
		expect(await d.redo()).toMatchObject({ ok: true })
		expect(await d.command(styled(target, srgb("4472C4"), srgb("FFFFFF")))).toMatchObject({ ok: true })
		expect(fills((await shapeOf(d, "Box")).shape)).toEqual(["FFFFFF", "FF0000"])
	})

	it("recolours the mark of a new shape, which what is typed takes its colour from", async () => {
		const d = await reopened(odpBytes({ body: page("") }), "odp")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)
		expect(await d.command(insertShapeOp(d.session.deck, slide, "rect", 0))).toMatchObject({ ok: true })

		const made = d.session.deck.nodes.get(slide)?.shapes.at(-1) as ShapeNode

		expect(await d.command(styled({ slide, id: made.id }, srgb("FFFFFF"), srgb("000000")))).toMatchObject({ ok: true })
		expect(d.session.deck.nodes.get(slide)?.shapes.at(-1)?.text?.paragraphs.at(-1)?.endRPr?.fill).toEqual({
			kind: "solid",
			color: srgb("000000")
		})
	})
})
