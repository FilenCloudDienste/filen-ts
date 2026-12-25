import { describe, expect, it } from "vitest"
import { backgroundOp } from "../core/presentation/edit/commands/design"
import { insertShapeOp } from "../core/presentation/edit/commands/insert"
import { visibilityAllOp } from "../core/presentation/edit/commands/selectionPane"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef, Xfrm } from "../core/presentation/model"
import type { OutlineShape } from "../core/presentation/outline"
import { review } from "../dom/presentation/engine/review"
import { modelVsFile, reopened } from "./modelVsFile"
import { ALTERNATE_BOX, alternateDeck, groupOf, ink, plainBox } from "./presentationAlternateFixtures"
import { editDeck, editDeckOptions, shapeById } from "./presentationEditFixtures"
import { image, png } from "./presentationObjectsFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { danglingReferences, partsOf, text } from "./pptxWriteFixtures"

// Edits of one slide that would each rewrite the same source bytes (a shape and the slide's background, a group and a
// shape inside it) made before one save: written once, both in the file.

type Drive = Awaited<ReturnType<typeof reopened>>

async function opened(bytes: Uint8Array): Promise<{ d: Drive; slide: SlideRef }> {
	const d = await reopened(bytes, "pptx")

	for (const ref of d.session.deck.slides) await review(d.context, ref)

	return { d, slide: d.session.deck.slides[0] as SlideRef }
}

async function run(d: Drive, ...ops: readonly DeckOp[]): Promise<void> {
	for (const op of ops) {
		const result = await d.command(op)

		if (!result.ok) throw new Error(`${op.family}: ${JSON.stringify(result)}`)
	}
}

// Saves, checks that the file reads as the session's model and gives the first slide's markup.
async function saved(d: Drive): Promise<string> {
	const { result, bytes } = await d.save()

	if (result.kind !== "written" || bytes === undefined) throw new Error(`save: ${JSON.stringify(result)}`)

	expect(await modelVsFile(d, bytes, "pptx")).toBe("")
	expect(await danglingReferences(bytes)).toEqual([])

	return text((await partsOf(bytes)).get("ppt/slides/slide1.xml"))
}

const solid = (rgb: string) => ({ kind: "solid", color: { kind: "srgb", rgb } }) as const
const box = (x: number, y: number, cx: number, cy: number): Xfrm => ({ x, y, cx, cy, rot: 0, flipH: false, flipV: false })
const backgrounds = (markup: string): number => markup.split("<p:bg>").length - 1

describe("a background and a shape added or taken off before one save", () => {
	const background = (slide: SlideRef, rgb = "112233"): DeckOp => backgroundOp([slide], solid(rgb))
	const insert = (d: Drive, slide: SlideRef): DeckOp => insertShapeOp({ size: d.session.deck.size, format: "pptx" }, slide, "rect", 40)
	const remove = (slide: SlideRef): DeckOp => ({ family: "shape", kind: "delete", slide, shapes: [3] })

	for (const [what, change] of [
		["added", insert],
		["deleted", (_d: Drive, slide: SlideRef) => remove(slide)],
		["reordered", (_d: Drive, slide: SlideRef): DeckOp => ({ family: "shape", kind: "zOrder", slide, shapes: [3], to: "front" })]
	] as const)
		for (const first of ["background", "shape"] as const)
			it(`writes both, the ${first} first, the shape ${what}`, async () => {
				const { d, slide } = await opened(editDeck())
				const ops = [background(slide), change(d, slide)]

				await run(d, ...(first === "background" ? ops : ops.reverse()))

				const markup = await saved(d)

				expect(backgrounds(markup)).toBe(1)
				expect(markup).toContain("112233")

				// Undone after the save, both are gone from the next one.
				await d.undo()
				await d.undo()

				const back = await saved(d)

				expect(backgrounds(back)).toBe(0)
				expect(back).toContain('name="Box A"')
			})

	it("writes a picture background with its image", async () => {
		const { d, slide } = await opened(editDeck())

		await run(d, insert(d, slide), backgroundOp([slide], { kind: "picture", mode: "stretch" } as never, { image: image(5, 5) }))

		const { bytes } = await d.save()
		const files = await partsOf(bytes as Uint8Array)

		expect(backgrounds(text(files.get("ppt/slides/slide1.xml")))).toBe(1)
		expect([...files].filter(([name]) => name.startsWith("ppt/media/")).map(([, data]) => data)).toEqual([png(5, 5)])
		expect(await danglingReferences(bytes as Uint8Array)).toEqual([])
	})

	it("changes and resets a background the file has", async () => {
		const options = editDeckOptions()
		const [first, ...rest] = options.slides
		const bg = '<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="ABCDEF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>'
		const tree =
			'<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
			`${first?.shapes ?? ""}</p:spTree></p:cSld>`
		const bytes = buildPptx({ ...options, slides: [{ ...first, shapes: bg + tree }, ...rest] })

		for (const fill of [solid("112233"), undefined]) {
			const { d, slide } = await opened(bytes)

			await run(d, backgroundOp([slide], fill), insert(d, slide))

			const markup = await saved(d)

			expect(markup).not.toContain("ABCDEF")
			expect(backgrounds(markup)).toBe(fill === undefined ? 0 : 1)
			await d.undo()
			await d.undo()
			expect(await saved(d)).toContain("ABCDEF")
		}
	})

	it("writes a background changed again on a slide whose added shape an earlier save wrote", async () => {
		const { d, slide } = await opened(editDeck())

		await run(d, insert(d, slide))
		await saved(d)
		await run(d, background(slide))
		await saved(d)
		await run(d, remove(slide), background(slide, "445566"))

		const markup = await saved(d)

		expect(markup).toContain("445566")
		expect(backgrounds(markup)).toBe(1)
	})
})

describe("a group and a shape inside it changed before one save", () => {
	const target = (slide: SlideRef, id: number) => ({ slide, id })
	const name = (slide: SlideRef, id: number, to = "Renamed"): DeckOp => ({
		family: "shape",
		kind: "setName",
		target: target(slide, id),
		name: to
	})
	const alt = (slide: SlideRef, id: number): DeckOp => ({
		family: "shape",
		kind: "setAlt",
		target: target(slide, id),
		alt: { descr: "Alt" }
	})
	const fill = (slide: SlideRef, id: number, rgb = "123456"): DeckOp => ({
		family: "shape",
		kind: "setProps",
		target: target(slide, id),
		props: { fill: solid(rgb) }
	})
	const move = (slide: SlideRef, id: number, to = box(250, 0, 500, 500)): DeckOp => ({
		family: "shape",
		kind: "setXfrm",
		target: target(slide, id),
		xfrm: to
	})

	// What the Selection Pane lists (an object's role is not read here).
	const outline = (shapes: readonly ShapeNode[]): OutlineShape[] =>
		shapes.map(({ id, name: label, hidden, children }) => ({
			id,
			name: label,
			role: "shape",
			hidden,
			...(children === undefined ? {} : { children: outline(children) })
		}))

	it("hides and shows every object of a slide with a group", async () => {
		const { d, slide } = await opened(editDeck())

		for (const hidden of [true, false]) {
			const op = visibilityAllOp(slide, outline(d.session.deck.nodes.get(slide)?.shapes ?? []), hidden)

			await run(d, op as DeckOp)

			const markup = await saved(d)

			for (const id of [6, 7, 8]) expect(new RegExp(`<p:cNvPr id="${String(id)}"[^>]* hidden="1"`, "u").test(markup)).toBe(hidden)
		}
	})

	for (const [what, edits] of [
		["the group filled, a member moved", (slide: SlideRef) => [fill(slide, 6), move(slide, 7)]],
		["the group renamed, a member filled", (slide: SlideRef) => [name(slide, 6), fill(slide, 7)]],
		["the group renamed, a member moved", (slide: SlideRef) => [name(slide, 6), move(slide, 7)]],
		["both described", (slide: SlideRef) => [alt(slide, 6), alt(slide, 8)]]
	] as const)
		for (const order of ["group first", "member first"] as const)
			it(`${what}, ${order}`, async () => {
				const { d, slide } = await opened(editDeck())
				const ops = [...edits(slide)]

				await run(d, ...(order === "group first" ? ops : ops.reverse()))

				const markup = await saved(d)

				for (const op of ops) {
					if (op.family !== "shape") continue
					if (op.kind === "setProps") expect(markup).toContain("123456")
					if (op.kind === "setXfrm") expect(markup).toContain('<a:off x="250" y="0"/>')
					if (op.kind === "setName") expect(markup).toContain('name="Renamed"')
				}

				await d.undo()
				await d.undo()

				const back = await saved(d)

				for (const gone of ["123456", 'x="250"', "Renamed", "Alt"]) expect(back).not.toContain(gone)
			})

	it("moves a member of a group an earlier save filled", async () => {
		const { d, slide } = await opened(editDeck())

		await run(d, fill(slide, 6))
		await saved(d)
		await run(d, move(slide, 7))

		const markup = await saved(d)

		expect(markup).toContain('<a:off x="250" y="0"/>')
		expect(markup).toContain("123456")
	})

	it("writes a group moved by its attributes beside its member's edit", async () => {
		const { d, slide } = await opened(editDeck())

		await run(
			d,
			{
				family: "shape",
				kind: "setXfrms",
				slide,
				xfrms: [{ id: 6, xfrm: { ...box(7000, 5000, 2000, 1000), chX: 0, chY: 0, chCx: 1000, chCy: 500 } }]
			},
			fill(slide, 7)
		)

		const markup = await saved(d)

		expect(markup).toContain('<a:off x="7000" y="5000"/>')
		expect(markup).toContain("123456")
	})

	it("moves a member of a group whose box has no child space", async () => {
		const bare = text((await partsOf(editDeck())).get("ppt/slides/slide1.xml"))
		const options = editDeckOptions()
		const [first, ...rest] = options.slides
		const shapes = (first?.shapes ?? "").replace('<a:chOff x="0" y="0"/><a:chExt cx="1000" cy="500"/>', "")

		expect(bare).toContain("a:chOff")

		const { d, slide } = await opened(buildPptx({ ...options, slides: [{ ...first, shapes }, ...rest] }))

		await run(d, move(slide, 7, box(5100, 5000, 500, 500)))
		await saved(d)
	})

	it("writes groups in groups, edited at every level", async () => {
		const { d, slide } = await opened(
			alternateDeck(groupOf(20, groupOf(21, plainBox(22) + plainBox(23, 700_000)) + plainBox(24, 1_400_000)))
		)

		await run(d, fill(slide, 22), name(slide, 21, "Inner"), name(slide, 20, "Outer"), fill(slide, 24, "654321"))

		const markup = await saved(d)

		for (const each of ["123456", 'name="Inner"', 'name="Outer"', "654321"]) expect(markup).toContain(each)
	})

	it("moves ink inside a renamed group in both branches", async () => {
		const { d, slide } = await opened(alternateDeck(groupOf(20, plainBox(21) + ink(22, 1_000_000))))

		await run(d, name(slide, 20), move(slide, 22, { x: 1_500_000, ...ALTERNATE_BOX }))

		const markup = await saved(d)

		expect(markup).toContain('name="Renamed"')
		expect(markup.match(/<a:off x="1500000" y="100"\/>/gu)).toHaveLength(2)
		expect(shapeById(d.session.deck.nodes.get(slide)?.shapes ?? [], 22)?.lock).toBe("alternateContent")
	})
})

describe("a change inside a group undone after a save", () => {
	it("puts the member's own fill back in the file", async () => {
		const own = sp(
			7,
			"Own",
			undefined,
			'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="00AA00"/></a:solidFill>',
			body(para("x"))
		)
		const { d, slide } = await opened(
			alternateDeck(
				groupOf(6, plainBox(5) + own.replace("<p:spPr>", '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5" cy="5"/></a:xfrm>'))
			)
		)

		await run(d, { family: "shape", kind: "setProps", target: { slide, id: 7 }, props: { fill: solid("FF0000") } })
		expect(await saved(d)).toContain("FF0000")
		await d.undo()

		const markup = await saved(d)

		expect(markup).toContain("00AA00")
		expect(markup).not.toContain("FF0000")
	})
})
