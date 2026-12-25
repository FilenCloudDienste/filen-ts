import { describe, expect, it } from "vitest"
import { zipParts, type TemplatePart } from "../core/templates/zip"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile, reopened } from "./modelVsFile"
import { ALTERNATE_BOX, alternateDeck, equation, groupOf, ink, plainBox, slideZoom, summaryZoom } from "./presentationAlternateFixtures"
import { designDeckParts } from "./presentationDesignFixtures"
import { shapeById } from "./presentationEditFixtures"
import { buildPptx } from "./pptxFixtures"
import { danglingReferences, partsOf, text } from "./pptxWriteFixtures"

// Objects PowerPoint writes in an mc:AlternateContent (ink, Zooms) put back by an undo after a save: every branch is in
// the file again, and a move after that is written in each of them.

const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"

type Drive = Awaited<ReturnType<typeof reopened>>

async function opened(deck: string | Uint8Array): Promise<{ d: Drive; slide: SlideRef }> {
	const d = await reopened(typeof deck === "string" ? alternateDeck(deck) : deck, "pptx")

	for (const ref of d.session.deck.slides) await review(d.context, ref)

	return { d, slide: d.session.deck.slides[0] as SlideRef }
}

async function run(d: Drive, op: DeckOp): Promise<void> {
	const result = await d.command(op)

	if (!result.ok) throw new Error(`${op.family}: ${JSON.stringify(result)}`)
}

async function savedParts(d: Drive): ReturnType<typeof partsOf> {
	const { result, bytes } = await d.save()

	if (result.kind !== "written" || bytes === undefined) throw new Error(`save: ${JSON.stringify(result)}`)

	expect(await modelVsFile(d, bytes, "pptx")).toBe("")
	expect(await danglingReferences(bytes)).toEqual([])

	return partsOf(bytes)
}

async function saved(d: Drive): Promise<string> {
	return text((await savedParts(d)).get("ppt/slides/slide1.xml"))
}

const shapeOf = (d: Drive, slide: SlideRef, id: number): ShapeNode => {
	const shape = shapeById(d.session.deck.nodes.get(slide)?.shapes ?? [], id)

	if (shape === undefined) throw new Error(`no shape ${String(id)}`)

	return shape
}
it("a group that holds an equation duplicated as the first edit of its slide", async () => {
	const d = await reopened(alternateDeck(plainBox(11) + groupOf(20, plainBox(21) + equation(22, 500_000))), "pptx")
	const slide = d.session.deck.slides[0] as SlideRef
	const duplicate: DeckOp = { family: "shape", kind: "duplicate", slide, shapes: [20], dx: 1, dy: 1 }

	await run(d, duplicate)
	expect(count(await saved(d), "<a14:m")).toBe(2)
	await d.undo()
	expect(count(await saved(d), "<a14:m")).toBe(1)
	await d.redo()
	expect(count(await saved(d), "<a14:m")).toBe(2)
})

const count = (markup: string, part: string): number => markup.split(part).length - 1
const remove = (slide: SlideRef, ...shapes: readonly number[]): DeckOp => ({ family: "shape", kind: "delete", slide, shapes })
const moveTo = (d: Drive, slide: SlideRef, id: number, x: number): DeckOp => ({
	family: "shape",
	kind: "setXfrm",
	target: { slide, id },
	xfrm: { ...ALTERNATE_BOX, ...shapeOf(d, slide, id).xfrm, x }
})

const OBJECTS = [
	["ink", ink],
	["a slide zoom", slideZoom],
	["a summary zoom", summaryZoom]
] as const

describe("an object in an mc:AlternateContent undone after a save", () => {
	for (const [what, object] of OBJECTS) {
		const markup = object(12, 1_000_000)

		it(`${what}, deleted: every branch comes back, across redo and undo`, async () => {
			const { d, slide } = await opened(plainBox(11) + markup)

			await run(d, remove(slide, 12))

			for (let round = 0; round < 2; round++) {
				expect(await saved(d)).not.toContain("AlternateContent")
				expect((await d.undo()).ok).toBe(true)
				expect(await saved(d)).toContain(markup)
				expect((await d.redo()).ok).toBe(true)
			}
		})

		it(`${what}, deleted, then its slide before a save wrote it back: every branch comes back`, async () => {
			const { d, slide } = await opened(plainBox(11) + markup)

			await run(d, { family: "slide", kind: "duplicate", slide })
			await run(d, remove(slide, 12))
			await saved(d)
			await d.undo()
			await run(d, { family: "slide", kind: "delete", slides: [slide] })
			await d.save()
			expect((await d.undo()).ok).toBe(true)
			expect(await saved(d)).toContain(markup)
			await run(d, moveTo(d, slide, 12, 1_600_000))
			expect(await saved(d)).toContain('<a:off x="1600000" y="100"/>')
		})

		it(`${what}, deleted: a move after the undo is written in every branch`, async () => {
			const { d, slide } = await opened(plainBox(11) + markup)
			const boxes = count(markup, '<a:off x="1000000" y="100"/>')

			await run(d, remove(slide, 12))
			await saved(d)
			await d.undo()

			for (const x of [1_600_000, 1_750_000]) {
				await run(d, moveTo(d, slide, 12, x))
				expect(count(await saved(d), `<a:off x="${String(x)}" y="100"/>`)).toBe(what === "a summary zoom" ? boxes - 1 : boxes)
			}

			await d.undo()
			await d.undo()
			expect(await saved(d)).toContain(markup)
		})

		it(`${what}, grouped: ungrouped again and moved in every branch`, async () => {
			const { d, slide } = await opened(plainBox(11) + markup)

			await run(d, { family: "shape", kind: "group", slide, shapes: [11, 12] })
			expect(count(await saved(d), "<mc:AlternateContent")).toBe(1)
			await d.undo()
			await run(d, moveTo(d, slide, 12, 1_500_000))

			const moved = await saved(d)

			expect(count(moved, "<mc:Choice")).toBe(1)
			expect(count(moved, '<a:off x="1500000" y="100"/>')).toBeGreaterThanOrEqual(2)
			expect(moved).not.toContain('<p:grpSp><p:nvGrpSpPr><p:cNvPr id="13"')
		})
	}

	for (const [what, object] of OBJECTS)
		it(`${what} inside a group copied on its slide: every branch takes the copy's id`, async () => {
			const { d, slide } = await opened(groupOf(10, plainBox(11) + object(12, 1_000_000)))
			const result = await clip(d.context, { kind: "shapes", slide, shapes: [10] })

			if (!result.ok || result.clip.kind !== "shapes") throw new Error(JSON.stringify(result))

			const { shapes, relationships } = result.clip

			await run(d, { family: "shape", kind: "duplicate", slide, shapes: [10], dx: 100, dy: 100, carried: { shapes, relationships } })
			await run(d, { family: "shape", kind: "paste", slide, dx: 0, dy: 0, shapes, relationships })

			const copies = (d.session.deck.nodes.get(slide)?.shapes ?? []).map(shape => shape.children?.[1]?.id ?? 0)
			const named = (markup: string, id: number): number =>
				count(markup, `cNvPr id="${String(id)}" name="${what === "ink" ? "Ink" : "Zoom"} 12"`)

			expect(new Set(copies).size).toBe(3)

			const markup = await saved(d)

			for (const id of copies) expect(named(markup, id)).toBe(2)

			await run(d, moveTo(d, slide, copies[1] as number, 1_600_000))
			expect(count(await saved(d), '<a:off x="1600000" y="100"/>')).toBeGreaterThanOrEqual(2)
			for (let step = 0; step < 3; step++) await d.undo()
			expect(count(await saved(d), "<mc:AlternateContent")).toBe(1)
			for (let step = 0; step < 3; step++) await d.redo()

			const again = await saved(d)

			for (const id of copies) expect(named(again, id)).toBe(2)
		})

	for (const uploads of [false, true])
		it.each<readonly [string, (d: Drive, slide: SlideRef) => Promise<DeckOp>]>([
			["deleted", async (_, slide) => remove(slide, 12)],
			["put behind", async (_, slide) => ({ family: "shape", kind: "zOrder", slide, shapes: [12], to: "back" })],
			["grouped", async (_, slide) => ({ family: "shape", kind: "group", slide, shapes: [11, 12] })],
			[
				"cut",
				async (d, slide) => {
					expect(await clip(d.context, { kind: "shapes", slide, shapes: [12] })).toMatchObject({ ok: true })

					return remove(slide, 12)
				}
			],
			[
				"given a shadow",
				async (_, slide) => ({
					family: "shape",
					kind: "patchEffects",
					target: { slide, id: 12 },
					kinds: ["outerShdw"],
					effects: [{ kind: "outerShdw", blurRad: 0, dist: 36_000, dir: 2_700_000, color: { kind: "srgb", rgb: "000000" } }]
				})
			]
		])(
			`an equation %s, that undone ${uploads ? "while it uploads" : "after a save"}: its picture comes back`,
			async (_name, change) => {
				const markup = equation(12, 1_000_000)
				const { d, slide } = await opened(plainBox(11) + markup + groupOf(20, plainBox(21)))
				const before = text(
					(await partsOf(alternateDeck(plainBox(11) + markup + groupOf(20, plainBox(21))))).get("ppt/slides/slide1.xml")
				)

				for (let round = 0; round < 2; round++) {
					if (round === 0) await run(d, await change(d, slide))
					else expect((await d.redo()).ok).toBe(true)

					if (uploads) {
						const release = d.drive.hold()
						const saving = d.begin()

						while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

						expect((await d.undo()).ok).toBe(true)
						release()
						await (await saving).commit()
					} else {
						await saved(d)
						expect((await d.undo()).ok).toBe(true)
					}

					expect(await saved(d)).toBe(before)
				}

				// (An edited one is written anew: its picture would show what it was.)
				await run(d, moveTo(d, slide, 12, 1_700_000))

				const moved = await saved(d)

				expect(count(moved, '<a:off x="1700000" y="100"/>')).toBe(2)
				expect(count(moved, "<mc:AlternateContent")).toBe(1)
				expect(moved).not.toContain("rId12")
			}
		)

	const target = (slide: SlideRef) => ({ slide, id: 12 })

	for (const [edit, change] of [
		["renamed", (slide: SlideRef): DeckOp => ({ family: "shape", kind: "setName", target: target(slide), name: "Other" })],
		[
			"given alt text",
			(slide: SlideRef): DeckOp => ({ family: "shape", kind: "setAlt", target: target(slide), alt: { descr: "Two" } })
		],
		["hidden", (slide: SlideRef): DeckOp => ({ family: "shape", kind: "setHidden", slide, shapes: [12], hidden: true })]
	] as const)
		describe(`an equation ${edit}, that undone while it uploads`, () => {
			const markup = equation(12, 1_000_000)
			const undoneWithin = async (then: (d: Drive, slide: SlideRef) => Promise<void>): Promise<{ d: Drive; slide: SlideRef }> => {
				const { d, slide } = await opened(plainBox(11) + markup)

				await run(d, change(slide))

				const release = d.drive.hold()
				const saving = d.begin()

				while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

				expect((await d.undo()).ok).toBe(true)
				await then(d, slide)
				release()

				await (await saving).commit()

				return { d, slide }
			}

			it("and its slide duplicated: the copy has its picture", async () => {
				const { d } = await undoneWithin((d, slide) => run(d, { family: "slide", kind: "duplicate", slide }))

				const parts = await savedParts(d)
				const copy = d.session.deck.nodes.get(d.session.deck.slides[1] as SlideRef)?.part ?? ""

				expect(text(parts.get(copy.slice(1)))).toContain(markup)
				expect(parts.has("ppt/media/image2.png")).toBe(true)
			})

			it.each<readonly [string, (slide: SlideRef) => DeckOp]>([
				["deleted", slide => remove(slide, 12)],
				[
					"typed over",
					slide => ({
						family: "text",
						kind: "setText",
						target: target(slide),
						body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "New", rPr: {} }] }] }
					})
				]
			])("and %s: its picture comes back with it", async (_name, then) => {
				const { d } = await undoneWithin((d, slide) => run(d, then(slide)))

				await saved(d)
				await d.undo()
				expect(await saved(d)).toContain(markup)
			})
		})

	it("an equation of a group, another member of which was deleted before", async () => {
		const own = equation(12, 1_000_000)
		const { d, slide } = await opened(groupOf(10, plainBox(11) + own + plainBox(13, 2_000_000)))

		await run(d, { family: "shape", kind: "ungroup", slide, group: 10 })
		await run(d, remove(slide, 11))
		expect(await saved(d)).toContain(own)
		await d.undo()
		await d.undo()
		expect(await saved(d)).toContain(own)
	})

	it("ink inside a deleted group", async () => {
		const own = ink(12, 1_000_000)
		const { d, slide } = await opened(groupOf(10, plainBox(11) + own))

		await run(d, remove(slide, 10))
		await saved(d)
		await d.undo()
		expect(await saved(d)).toContain(own)
		await run(d, moveTo(d, slide, 12, 1_500_000))

		const moved = await saved(d)

		expect(count(moved, '<a:off x="1500000" y="100"/>')).toBe(2)
		expect(count(moved, "<mc:AlternateContent")).toBe(1)
	})

	it("ink deleted from inside a group", async () => {
		const own = ink(12, 1_000_000)
		const { d, slide } = await opened(groupOf(10, plainBox(11) + own + plainBox(13, 2_000_000)))

		await run(d, remove(slide, 12))
		expect(await saved(d)).not.toContain("AlternateContent")
		await d.undo()
		expect(await saved(d)).toContain(own)
	})

	it("two shapes of one branch are written once each, and still move", async () => {
		const pair = (inner: string): string =>
			`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:p14="${P14}" Requires="p14">${inner}</mc:Choice><mc:Fallback>${inner}</mc:Fallback></mc:AlternateContent>`
		const { d, slide } = await opened(plainBox(11) + pair(plainBox(12, 600_000) + plainBox(13, 700_000)))

		await run(d, remove(slide, 12, 13))
		await saved(d)
		await d.undo()

		const back = await saved(d)

		for (const id of [12, 13]) expect(count(back, `<p:cNvPr id="${String(id)}"`)).toBe(1)

		await run(d, moveTo(d, slide, 13, 1_500_000))
		expect(count(await saved(d), '<a:off x="1500000" y="100"/>')).toBe(1)
	})

	it("scales the text of every branch with the slide after an undo", async () => {
		const shape = plainBox(12, 600_000).replace('<a:rPr lang="en-GB"/>', '<a:rPr lang="en-GB" sz="2000"/>')
		const unit = `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:p14="${P14}" Requires="p14">${shape}</mc:Choice><mc:Fallback>${shape}</mc:Fallback></mc:AlternateContent>`
		const parts = designDeckParts(["title"]).map((part): TemplatePart => {
			const [name, markup] = part

			return name === "ppt/slides/slide1.xml" ? [name, markup.replace("</p:spTree>", `${unit}</p:spTree>`)] : part
		})
		const { d, slide } = await opened(await zipParts(parts))

		await run(d, remove(slide, 12))
		await saved(d)
		await d.undo()
		await run(d, { family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, type: "screen4x3", scale: "ensureFit" })

		const scaled = await saved(d)

		expect(count(scaled, 'sz="1500"')).toBe(2)
		expect(count(scaled, "<mc:AlternateContent")).toBe(1)
	})

	it("an Office 2016 chart moves in both branches, before and after an undo", async () => {
		const CX = "http://schemas.microsoft.com/office/drawing/2014/chartex"
		const frame =
			'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="12" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
			`<p:xfrm><a:off x="600000" y="100"/><a:ext cx="500000" cy="500000"/></p:xfrm><a:graphic><a:graphicData uri="${CX}"><cx:chart xmlns:cx="${CX}" r:id="rId12"/></a:graphicData></a:graphic></p:graphicFrame>`
		const unit =
			`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:cx1="http://schemas.microsoft.com/office/drawing/2015/9/8/chartex" Requires="cx1">${frame}</mc:Choice>` +
			`<mc:Fallback>${plainBox(12, 600_000)}</mc:Fallback></mc:AlternateContent>`
		const chart =
			`<cx:chartSpace xmlns:cx="${CX}"><cx:chartData><cx:data id="0"><cx:numDim type="val"><cx:lvl ptCount="1"><cx:pt idx="0">4</cx:pt></cx:lvl></cx:numDim></cx:data></cx:chartData>` +
			'<cx:chart><cx:plotArea><cx:plotAreaRegion><cx:series layoutId="waterfall"><cx:dataId val="0"/></cx:series></cx:plotAreaRegion></cx:plotArea></cx:chart></cx:chartSpace>'
		const { d, slide } = await opened(
			buildPptx({
				slides: [
					{
						shapes: plainBox(11) + unit,
						rels: [["rId12", "http://schemas.microsoft.com/office/2014/relationships/chartEx", "../charts/chartEx1.xml"]]
					}
				],
				parts: { "ppt/charts/chartEx1.xml": { data: chart, type: "application/vnd.ms-office.chartex+xml" } }
			})
		)

		expect(shapeOf(d, slide, 12).frame?.kind).toBe("chart")
		await run(d, moveTo(d, slide, 12, 1_500_000))
		expect(count(await saved(d), '<a:off x="1500000" y="100"/>')).toBe(2)
		await run(d, remove(slide, 12))
		await saved(d)
		await d.undo()
		await run(d, moveTo(d, slide, 12, 1_750_000))
		expect(count(await saved(d), '<a:off x="1750000" y="100"/>')).toBe(2)
	})
})
