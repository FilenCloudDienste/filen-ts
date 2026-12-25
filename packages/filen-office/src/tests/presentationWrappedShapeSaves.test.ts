import { describe, expect, it } from "vitest"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import type { DeckOp } from "../core/presentation/edit/ops"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { review } from "../dom/presentation/engine/review"
import { rebindSources } from "../dom/presentation/save"
import { modelVsFile } from "./modelVsFile"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { openDeck, partsOf, text } from "./pptxWriteFixtures"
import { png } from "./presentationObjectsFixtures"

// Shapes inside mc:AlternateContent (equations, and shapes kept whole) that were grouped, reordered or whose sibling
// was deleted keep their source across the saves after it: each save is written, the wrappers as they were.

type Drive = Awaited<ReturnType<typeof driveSession>>

const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
const A14 = "http://schemas.microsoft.com/office/drawing/2010/main"
const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
const MATH = "http://schemas.openxmlformats.org/officeDocument/2006/math"

const box = (id: number, paragraph: string): string =>
	sp(id, `Box ${String(id)}`, undefined, xfrm(100_000, id * 500_000, 3_000_000, 400_000), body(paragraph))

const wrapper = (prefix: string, uri: string, choice: string, fallback: string): string =>
	`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:${prefix}="${uri}" Requires="${prefix}">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent>`

const equation = (id: number): string =>
	wrapper(
		"a14",
		A14,
		box(id, `<a:p><a14:m><m:oMath xmlns:m="${MATH}"><m:r><m:t>x${String(id)}</m:t></m:r></m:oMath></a14:m></a:p>`),
		box(id, para(`fallback ${String(id)}`))
	)

const kept = (id: number): string => wrapper("p14", P14, box(id, para(`choice ${String(id)}`)), box(id, para(`fallback ${String(id)}`)))

const group = (id: number, members: string): string =>
	`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="100000" y="2000000"/><a:ext cx="3000000" cy="1900000"/><a:chOff x="100000" y="2000000"/><a:chExt cx="3000000" cy="1900000"/></a:xfrm></p:grpSpPr>${members}</p:grpSp>`

const picture = (id: number): string =>
	`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="Picture"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(100_000, 1_500_000, 900_000, 600_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`

const count = (markup: string, part: string): number => markup.split(part).length - 1

async function opened(shapes: string): Promise<{ d: Drive; slide: SlideRef }> {
	const d = await driveSession(
		buildPptx({
			slides: [{ shapes: box(2, para("Title")) + shapes, rels: [["rId9", "image", "../media/image1.png"]] }],
			parts: { "ppt/media/image1.png": { data: png(3, 2), type: "image/png" } }
		}),
		"pptx"
	)
	const slide = d.session.deck.slides[0] as SlideRef

	await review(d.context, slide)

	return { d, slide }
}

function shapesOf(d: Drive, slide: SlideRef): ShapeNode[] {
	const all = (shapes: readonly ShapeNode[]): ShapeNode[] => shapes.flatMap(shape => [shape, ...all(shape.children ?? [])])

	return all((d.session.deck.nodes.get(slide) as SlideNode).shapes)
}

// `change` saved, then three more saves of an edit of the title each: what every save wrote.
async function savedOnwards(d: Drive, slide: SlideRef, change: DeckOp): Promise<string[]> {
	const out: string[] = []

	for (let k = 0; k < 4; k++) {
		const op: DeckOp = k === 0 ? change : { family: "shape", kind: "setName", target: { slide, id: 2 }, name: `T${String(k)}` }

		expect((await d.command(op)).ok).toBe(true)

		const saved = await d.save()

		expect(saved.result).toEqual(expect.objectContaining({ kind: "written" }))

		const markup = text((await partsOf(saved.bytes as Uint8Array)).get("ppt/slides/slide1.xml"))

		if (k > 0) expect(markup).toContain(`name="T${String(k)}"`)

		const epoch = pptxParts(d.session.deck)?.epoch

		expect(epoch).toBe(k + 1)

		// The group a change made has no source; every shape of the file has one, of the file just saved.
		for (const shape of shapesOf(d, slide)) if (shape.kind !== "grpSp") expect([shape.id, shape.src?.epoch]).toEqual([shape.id, epoch])

		out.push(markup)
	}

	return out
}

// The last step undone once a save took its snapshot, before that save lands: its file lacks `gone`.
async function undoneWhileSaving(d: Drive, gone: string, part = "ppt/slides/slide1.xml"): Promise<void> {
	const release = d.drive.hold()
	const saving = d.save()

	expect((await d.undo()).ok).toBe(true)
	release()

	const { result, bytes } = await saving

	expect(result).toEqual(expect.objectContaining({ kind: "written" }))
	expect(text((await partsOf(bytes as Uint8Array)).get(part))).not.toContain(gone)
}

describe("saves after a structural change around mc:AlternateContent", () => {
	const changes: readonly { readonly name: string; readonly op: (slide: SlideRef) => DeckOp; readonly left: readonly number[] }[] = [
		{ name: "one grouped with a plain box", op: slide => ({ family: "shape", kind: "group", slide, shapes: [2, 3] }), left: [3, 4, 5] },
		{ name: "two grouped", op: slide => ({ family: "shape", kind: "group", slide, shapes: [3, 4] }), left: [3, 4, 5] },
		{
			name: "one brought to the front",
			op: slide => ({ family: "shape", kind: "zOrder", slide, shapes: [3], to: "front" }),
			left: [3, 4, 5]
		},
		{ name: "a sibling deleted", op: slide => ({ family: "shape", kind: "delete", slide, shapes: [3] }), left: [4, 5] }
	]

	for (const [kind, wrapped] of [
		["equations", equation],
		["shapes kept whole", kept]
	] as const)
		for (const { name, op, left } of changes)
			it(`${kind}: ${name}`, async () => {
				const { d, slide } = await opened(wrapped(3) + wrapped(4) + wrapped(5))

				for (const markup of await savedOnwards(d, slide, op(slide))) {
					expect(count(markup, "<mc:AlternateContent")).toBe(left.length)

					// Each with the Fallback its file gave it.
					for (const id of left) expect(count(markup, `fallback ${String(id)}<`)).toBe(1)
				}
			})
})

// The save's file lacks the shape its undo put back: the shape reads from the markup it had, not from an element of that
// file, and stays one that can be edited.
describe("a delete undone while its save uploads", () => {
	const plain = (id: number): string => box(id, para(`text ${String(id)}`))
	const all = [plain(3), plain(4), plain(5)]

	for (const { name, id, shapes, wrappers } of [
		{ name: "the first shape", id: 2, shapes: all, wrappers: 0 },
		{ name: "a middle shape", id: 4, shapes: all, wrappers: 0 },
		{ name: "the last shape", id: 5, shapes: all, wrappers: 0 },
		{ name: "an equation", id: 4, shapes: [plain(3), equation(4), plain(5)], wrappers: 1 },
		{ name: "a shape kept whole", id: 4, shapes: [plain(3), kept(4), plain(5)], wrappers: 1 },
		{ name: "a group of the file", id: 4, shapes: [plain(3), group(4, plain(6) + kept(7)), plain(5)], wrappers: 1 }
	])
		it(`${name}: later edits of it are taken and written`, async () => {
			const { d, slide } = await opened(shapes.join(""))
			const shape = (): ShapeNode => shapesOf(d, slide).find(each => each.id === id) as ShapeNode
			const saved = async (): Promise<string> => {
				const { result, bytes } = await d.save()

				expect(result).toEqual(expect.objectContaining({ kind: "written" }))
				expect(await modelVsFile(d, bytes as Uint8Array, "pptx")).toBe("")

				return text((await partsOf(bytes as Uint8Array)).get("ppt/slides/slide1.xml"))
			}
			const takes = async (op: DeckOp): Promise<void> => {
				expect(await d.command(op)).toEqual(expect.objectContaining({ ok: true }))
			}

			await takes({ family: "shape", kind: "delete", slide, shapes: [id] })

			await undoneWhileSaving(d, `<p:cNvPr id="${String(id)}"`)

			const locked = shape().lock !== undefined

			// Before any other save.
			if (!locked) await takes({ family: "shape", kind: "setName", target: { slide, id }, name: "Renamed" })

			let markup = await saved()

			expect(count(markup, "<mc:AlternateContent")).toBe(wrappers)
			expect(count(markup, "<mc:Fallback>")).toBe(wrappers)
			if (!locked) expect(markup).toContain('name="Renamed"')

			const held = shape().text

			if (held !== undefined && wrappers === 0) {
				const paragraphs = held.paragraphs.map(paragraph => ({
					...paragraph,
					runs: paragraph.runs.map(run => (run.kind === "r" ? { ...run, text: "typed after" } : run))
				}))

				await takes({ family: "text", kind: "setText", target: { slide, id }, body: { ...held, paragraphs } })
				markup = await saved()
				expect(markup).toContain(">typed after<")
			}

			await takes({ family: "shape", kind: "group", slide, shapes: [id, 3] })
			markup = await saved()
			expect(count(markup, "<mc:Fallback>")).toBe(wrappers)
			await takes({ family: "shape", kind: "delete", slide, shapes: [id] })
			markup = await saved()
			expect(count(markup, "<mc:AlternateContent")).toBe(0)
			expect(markup).not.toContain(`<p:cNvPr id="${String(id)}"`)
		})

	it("two shapes of one wrapper: the wrapper once, a box moved in every branch", async () => {
		const both = wrapper(
			"p14",
			P14,
			box(3, para("choice 3")) + box(4, para("choice 4")),
			box(3, para("fallback 3")) + box(4, para("fallback 4"))
		)
		const { d, slide } = await opened(both + box(5, para("text 5")))
		const run = async (op: DeckOp): Promise<string> => {
			expect(await d.command(op)).toEqual(expect.objectContaining({ ok: true }))

			const { result, bytes } = await d.save()

			expect(result).toEqual(expect.objectContaining({ kind: "written" }))
			expect(await modelVsFile(d, bytes as Uint8Array, "pptx")).toBe("")

			return text((await partsOf(bytes as Uint8Array)).get("ppt/slides/slide1.xml"))
		}

		expect((await d.command({ family: "shape", kind: "delete", slide, shapes: [3, 4] })).ok).toBe(true)
		await undoneWhileSaving(d, '<p:cNvPr id="3"')

		const moved = shapesOf(d, slide).find(shape => shape.id === 4) as ShapeNode

		for (const op of [
			{ family: "shape", kind: "setName", target: { slide, id: 5 }, name: "Once" },
			{ family: "shape", kind: "setXfrm", target: { slide, id: 4 }, xfrm: { ...(moved.xfrm as Xfrm), x: 777_000 } },
			{ family: "shape", kind: "setName", target: { slide, id: 5 }, name: "Twice" }
		] as const satisfies readonly DeckOp[]) {
			const markup = await run(op)

			expect(count(markup, "<mc:AlternateContent")).toBe(1)
			for (const id of [3, 4]) expect(count(markup, `<p:cNvPr id="${String(id)}"`)).toBe(2)
			expect(count(markup, 'x="777000"')).toBe(op.kind === "setName" && op.name === "Once" ? 0 : 2)
		}
	})

	it("an ungrouping of the file's group: the group and its members as they were", async () => {
		const { d, slide } = await opened(group(3, box(4, para("text 4")) + kept(5)))

		expect((await d.command({ family: "shape", kind: "ungroup", slide, group: 3 })).ok).toBe(true)

		await undoneWhileSaving(d, "<p:grpSp>")

		for (const name of ["Once", "Twice"]) {
			expect((await d.command({ family: "shape", kind: "setName", target: { slide, id: 4 }, name })).ok).toBe(true)

			const { result, bytes } = await d.save()

			expect(result).toEqual(expect.objectContaining({ kind: "written" }))

			const markup = text((await partsOf(bytes as Uint8Array)).get("ppt/slides/slide1.xml"))

			expect(markup).toContain(`name="${name}"`)
			expect(count(markup, "<p:grpSp>")).toBe(1)
			expect(count(markup, ">fallback 5<")).toBe(1)
		}
	})
})

// The save adds the copy's part, written from the slide it copies: the shape put back reads from that slide's markup.
describe("a delete on a duplicated slide's copy undone while the copy's first save uploads", () => {
	const part = "ppt/slides/slide2.xml"

	for (const { name, member, inside } of [
		{ name: "a picture", member: picture(3), inside: 'r:embed="rId9"' },
		{ name: "a shape kept whole", member: kept(3), inside: "<mc:Fallback>" },
		{ name: "an equation", member: equation(3), inside: "<mc:Fallback>" },
		{ name: "a plain shape", member: box(3, para("text 3")), inside: ">text 3<" },
		{ name: "a group", member: group(3, box(6, para("text 6")) + kept(7) + picture(8)), inside: "<mc:Fallback>" }
	])
		it(`${name}: the saves after it are written, the shape as it was`, async () => {
			const { d, slide } = await opened(member + box(4, para("text 4")))

			expect((await d.command({ family: "slide", kind: "duplicate", slide })).ok).toBe(true)

			const copy = d.session.deck.slides[1] as SlideRef

			expect((await d.command({ family: "shape", kind: "delete", slide: copy, shapes: [3] })).ok).toBe(true)
			await undoneWhileSaving(d, '<p:cNvPr id="3"', part)

			for (const next of ["Once", "Twice", "Thrice"]) {
				expect(await d.command({ family: "shape", kind: "setName", target: { slide: copy, id: 2 }, name: next })).toEqual(
					expect.objectContaining({ ok: true })
				)

				const { result, bytes } = await d.save()

				expect(result).toEqual(expect.objectContaining({ kind: "written" }))
				expect(await modelVsFile(d, bytes as Uint8Array, "pptx")).toBe("")

				const parts = await partsOf(bytes as Uint8Array)

				// The slide copied has the shape once too.
				for (const each of ["ppt/slides/slide1.xml", part]) expect(count(text(parts.get(each)), inside)).toBe(1)

				expect(text(parts.get(part))).toContain(`name="${next}"`)
			}

			expect((await d.command({ family: "shape", kind: "delete", slide: copy, shapes: [3] })).ok).toBe(true)

			const { result, bytes } = await d.save()

			expect(result).toEqual(expect.objectContaining({ kind: "written" }))
			expect(text((await partsOf(bytes as Uint8Array)).get(part))).not.toContain('<p:cNvPr id="3"')
		})
})

// A group the session made has no source, its members have: an undo that puts it back after a save reads them from the
// markup its inverse held.
describe("a group the session made, put back after a save", () => {
	const undone: readonly { readonly name: string; readonly op: (slide: SlideRef, made: number) => DeckOp }[] = [
		{ name: "its delete", op: (slide, made) => ({ family: "shape", kind: "delete", slide, shapes: [made] }) },
		{ name: "its ungrouping", op: (slide, made) => ({ family: "shape", kind: "ungroup", slide, group: made }) },
		{ name: "a group around it", op: (slide, made) => ({ family: "shape", kind: "group", slide, shapes: [made, 4] }) }
	]

	for (const { name, op } of undone)
		for (const [kind, member] of [
			["an equation", equation(3)],
			["a shape kept whole", kept(3)],
			["a picture", picture(3)]
		] as const)
			it(`${name} undone, with ${kind}: edited and saved on`, async () => {
				const { d, slide } = await opened(member + box(4, para("text 4")))
				const run = async (each: DeckOp): Promise<void> => {
					expect(await d.command(each)).toEqual(expect.objectContaining({ ok: true }))
				}
				const saved = async (): Promise<string> => {
					const { result, bytes } = await d.save()

					expect(result).toEqual(expect.objectContaining({ kind: "written" }))
					expect(await modelVsFile(d, bytes as Uint8Array, "pptx")).toBe("")

					return text((await partsOf(bytes as Uint8Array)).get("ppt/slides/slide1.xml"))
				}

				await run({ family: "shape", kind: "group", slide, shapes: [2, 3] })
				await saved()

				const made = shapesOf(d, slide).find(shape => shape.kind === "grpSp")?.id as number

				await run(op(slide, made))
				await saved()
				expect((await d.undo()).ok).toBe(true)

				// Edited before any save, and after it.
				for (const next of ["Once", "Twice"]) {
					await run({ family: "shape", kind: "setName", target: { slide, id: 2 }, name: next })

					const markup = await saved()

					expect(markup).toContain(`name="${next}"`)
					expect(count(markup, "<p:grpSp>")).toBe(1)
					expect(count(markup, "<mc:Fallback>")).toBe(kind === "a picture" ? 0 : 1)
				}

				await run({ family: "shape", kind: "ungroup", slide, group: made })
				expect(count(await saved(), "<p:grpSp>")).toBe(0)
			})
})

describe("rebinding sources", () => {
	it("leaves a source of an older epoch as it is, whether the save rewrote its part or not", async () => {
		const { deck, parts } = await openDeck(buildPptx({ slides: [{ shapes: box(2, para("A")) + box(3, para("B")) }] }))
		const slide = deck.nodes.get(deck.slides[0] as SlideRef) as SlideNode
		const [first, second] = slide.shapes as [ShapeNode, ShapeNode]
		const document = parts.document(slide.part)

		if (document === undefined || second.src?.format !== "pptx") throw new Error("no source")

		const node = second.src.node
		const held = { format: "pptx", part: "raw:1", node: 1, epoch: 0 } as const

		// Bound by the saves up to epoch 4, `second` left behind at 0.
		rebindSources(deck, 1, new Map())
		second.src = { ...second.src, epoch: 0 }

		for (const epoch of [2, 3, 4])
			rebindSources(deck, epoch, epoch === 3 ? new Map([["/ppt/slides/slide1.xml", { from: document, to: document }]]) : new Map())

		expect(first.src?.epoch).toBe(4)
		expect(second.src).toEqual({ format: "pptx", part: slide.part, node, epoch: 0 })

		// Markup the session holds is of no epoch.
		second.src = held
		rebindSources(deck, 5, new Map())
		expect(second.src).toEqual({ ...held, epoch: 5 })
	})
})
