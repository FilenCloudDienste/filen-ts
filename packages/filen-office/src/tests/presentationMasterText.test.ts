import { strToU8, unzipSync, zipSync } from "fflate"
import { EditorState, TextSelection, type Transaction } from "prosemirror-state"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import {
	hasFooters,
	hasText,
	hasTitle,
	layoutPlaceholders,
	toggleFootersOps,
	toggleTextOp,
	toggleTitleOp
} from "../core/presentation/edit/commands/master"
import { carryMovedRuns, changeLevel, deleteAtEnd, type TextCommand, type TextDefaults } from "../core/presentation/edit/commands/text"
import { levelSeed, withLevelStyles } from "../core/presentation/edit/levelStyle"
import type { DeckOp } from "../core/presentation/edit/ops"
import { resolveShape } from "../core/presentation/inherit"
import type { Deck, ShapeNode, SlideRef, TextBody, Xfrm } from "../core/presentation/model"
import { bodyToDoc, docToBody, presentationTextSchema } from "../core/presentation/text/schema"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { textCapability } from "../dom/presentation/engine/text"
import { presentationTextServices, viewCapability } from "../dom/presentation/engine/view"
import { installPresentationRealm } from "../dom/presentation/services"
import { HmtxMeasurer, nodeFontAssets, nodeFontHost } from "./layoutFixtures"
import { driveSession } from "./odpWriteDrive"
import { editDeck, editHarness, shapeById } from "./presentationEditFixtures"
import { partsOf, saveEdits, text } from "./pptxWriteFixtures"

// Text of a layout's or master's placeholder in the Slide Master view: formatting given to a whole level goes to the
// placeholder's list style (what slides inherit), and a master's Title, Text and Footers are put back with boxes.

const EDIT = { emit: emitPptx } as never

beforeAll(() => {
	installPresentationRealm({
		text: {
			fontHost: nodeFontHost,
			replayFonts: true,
			fontAssets: nodeFontAssets,
			measurer: new HmtxMeasurer(),
			yield: () => Promise.resolve()
		},
		canvas: {
			canvas: () => undefined,
			decode: () => Promise.resolve(undefined),
			copy: () => Promise.resolve(undefined),
			fontsReady: () => Promise.resolve()
		}
	})
})

afterAll(() => {
	installPresentationRealm(undefined)
})

function runProps(body: TextBody | undefined, paragraph = 0): unknown[] {
	return (body?.paragraphs[paragraph]?.runs ?? []).map(run => (run.kind === "opaque" ? undefined : run.rPr))
}

function shapeOf(shapes: readonly ShapeNode[], id: number): ShapeNode {
	const found = shapeById(shapes, id)

	if (found === undefined) throw new Error(`no shape ${String(id)}`)

	return found
}

describe("formatting a whole level of a master's or layout's placeholder", () => {
	it("moves what every paragraph and character of a level shares to the list style, and keeps the rest on the runs", () => {
		const body: TextBody = {
			bodyPr: {},
			lstStyle: { levels: [{ marL: 10 }] },
			paragraphs: [
				{
					pPr: { algn: "ctr" },
					runs: [
						{ kind: "r", text: "Click to ", rPr: { b: true, lang: "en-GB", sz: 3200 } },
						{ kind: "r", text: "edit", rPr: { b: true, lang: "en-GB", i: true } }
					],
					endRPr: { b: true, lang: "en-GB" }
				},
				{ pPr: { lvl: 1, algn: "r" }, runs: [{ kind: "r", text: "Second", rPr: { lang: "en-GB" } }] }
			]
		}
		const out = withLevelStyles(body)

		expect(out.lstStyle?.levels[0]).toEqual({ marL: 10, algn: "ctr", defRPr: { b: true } })
		expect(out.lstStyle?.levels[1]).toEqual({ algn: "r" })
		expect(out.paragraphs[0]?.pPr).toEqual({})
		expect(out.paragraphs[0]?.runs.map(run => (run.kind === "opaque" ? undefined : run.rPr))).toEqual([
			{ lang: "en-GB", sz: 3200 },
			{ lang: "en-GB", i: true }
		])
		expect(out.paragraphs[0]?.endRPr).toEqual({ lang: "en-GB" })
		expect(out.paragraphs[1]?.pPr).toEqual({ lvl: 1 })
		// Nothing a whole level shares: the body as it is.
		const plain: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "x", rPr: { lang: "en-GB" } }] }] }

		expect(withLevelStyles(plain)).toBe(plain)
	})

	it("a master title made bold and centred passes that to the slides' titles, saved into its list style; undo puts the body back as it was", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef
		const masterNode = deck.nodes.get(master)

		if (masterNode === undefined) throw new Error("no master")

		const before = structuredClone(shapeOf(masterNode.shapes, 2).text)

		expect(
			await h.command({
				family: "text",
				kind: "setText",
				target: { slide: master, id: 2 },
				body: {
					bodyPr: {},
					paragraphs: [
						{
							pPr: { algn: "r" },
							runs: [{ kind: "r", text: "Click to edit Master title style", rPr: { lang: "en-GB", b: true } }]
						}
					]
				}
			})
		).toMatchObject({ ok: true })

		const title = shapeOf(masterNode.shapes, 2)

		expect(title.text?.lstStyle?.levels[0]).toEqual({ algn: "r", defRPr: { b: true } })
		expect(title.text?.paragraphs[0]?.runs[0]).toMatchObject({ rPr: { lang: "en-GB" } })
		expect(title.text?.paragraphs[0]?.runs[0]).not.toMatchObject({ rPr: { b: true } })

		// A slide's title inherits the master title's list style.
		const slideNode = await h.slide(1)
		const inherited = resolveShape(deck, slideNode.ref, shapeOf(slideNode.shapes, 2)).listStyles

		expect(inherited.some(style => style.levels[0]?.defRPr?.b === true && style.levels[0].algn === "r")).toBe(true)

		const xml = text(
			(await partsOf(await saveEdits(h, sessionEdits(h.session).history.revision))).get("ppt/slideMasters/slideMaster1.xml")
		)

		expect(xml).toMatch(/<a:lstStyle><a:lvl1pPr algn="r"><a:defRPr b="1"\/><\/a:lvl1pPr><\/a:lstStyle>/)

		expect(await h.undo()).toMatchObject({ ok: true })
		expect(shapeOf(masterNode.shapes, 2).text).toEqual(before)
		h.close()
	})

	it("a slide's placeholder keeps its formatting on its runs", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const slide = (await h.slide(0)).ref

		await h.command({
			family: "text",
			kind: "setText",
			target: { slide, id: 2 },
			body: { bodyPr: {}, paragraphs: [{ pPr: { algn: "r" }, runs: [{ kind: "r", text: "Title", rPr: { b: true } }] }] }
		})

		const title = shapeOf((await h.slide(0)).shapes, 2)

		expect(title.text?.lstStyle?.levels[0]?.defRPr?.b).toBeUndefined()
		expect(title.text?.paragraphs[0]).toMatchObject({ pPr: { algn: "r" }, runs: [{ rPr: { b: true } }] })
		h.close()
	})
})

describe("level formatting of a master's or layout's placeholder in the editor", () => {
	const levelled: TextBody = {
		bodyPr: {},
		lstStyle: { levels: [{ algn: "ctr", defRPr: { b: true, sz: 1200, lang: "en-GB" } }, undefined, { marL: 5 }] },
		paragraphs: [
			{
				pPr: {},
				runs: [
					{ kind: "r", text: "Title", rPr: { lang: "en-GB" } },
					{ kind: "r", text: " big", rPr: { lang: "en-GB", sz: 1800 } }
				]
			}
		]
	}

	it("seeds each level's formatting on its own paragraphs and runs; unchanged, it moves back as it was", () => {
		const seeded = levelSeed(levelled).body

		// The language stays the level's; a level without paragraphs keeps all of its own.
		expect(seeded.lstStyle?.levels).toEqual([{ defRPr: { lang: "en-GB" } }, undefined, { marL: 5 }])
		expect(seeded.paragraphs[0]?.pPr).toEqual({ algn: "ctr" })
		expect(runProps(seeded)).toEqual([
			{ b: true, sz: 1200, lang: "en-GB" },
			{ b: true, sz: 1800, lang: "en-GB" }
		])

		const back = withLevelStyles(seeded, levelled.lstStyle)

		// sz: one run formatted otherwise keeps its own, the level keeps 1200 for the slides.
		expect(back.lstStyle?.levels).toEqual([{ algn: "ctr", defRPr: { lang: "en-GB", b: true, sz: 1200 } }, undefined, { marL: 5 }])
		expect(back.paragraphs[0]?.pPr).toEqual({})
		expect(runProps(back)).toEqual([{ lang: "en-GB" }, { lang: "en-GB", sz: 1800 }])
		// Nothing to move: the body itself.
		const plain: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "x", rPr: {} }] }] }

		expect(levelSeed(plain).body).toBe(plain)
	})

	it("formatting cleared from every run of a level leaves the level's list style", () => {
		const seeded = levelSeed(levelled).body
		const cleared: TextBody = {
			...seeded,
			paragraphs: seeded.paragraphs.map(paragraph => ({
				...paragraph,
				runs: paragraph.runs.map(run => (run.kind === "opaque" ? run : { ...run, rPr: { lang: "en-GB" } }))
			}))
		}
		const out = withLevelStyles(cleared, levelled.lstStyle)

		expect(out.lstStyle?.levels).toEqual([{ algn: "ctr", defRPr: { lang: "en-GB" } }, undefined, { marL: 5 }])
		expect(runProps(out)).toEqual([{ lang: "en-GB" }, { lang: "en-GB" }])
	})

	const twoLevels: TextBody = {
		bodyPr: {},
		lstStyle: {
			levels: [
				{ marL: 0, defRPr: { sz: 2800 } },
				{ marL: 457200, indent: -228600, defRPr: { sz: 2400 } }
			]
		},
		paragraphs: [
			{ pPr: {}, runs: [{ kind: "r", text: "First level", rPr: {} }] },
			{ pPr: { lvl: 1 }, runs: [{ kind: "r", text: "Second level", rPr: {} }] }
		]
	}

	it("a level whose paragraphs are deleted keeps its list style", () => {
		const seeded = levelSeed(twoLevels).body
		const out = withLevelStyles({ ...seeded, paragraphs: seeded.paragraphs.slice(0, 1) }, twoLevels.lstStyle)

		expect(out.lstStyle?.levels).toEqual(twoLevels.lstStyle?.levels)
		expect(out.paragraphs).toEqual(twoLevels.paragraphs.slice(0, 1))
	})

	// The seeded body edited as the editor does (its controller trades the formatting moved characters carry), then
	// committed. Positions in twoLevels: "First level" 1-12, "Second level" 14-26.
	type Edit = (state: EditorState, defaults: TextDefaults) => EditorState

	function step(make: (state: EditorState) => Transaction): Edit {
		return (state, defaults) => state.apply(carryMovedRuns(make(state), defaults))
	}

	function command(make: (defaults: TextDefaults) => TextCommand, at: number): Edit {
		return (state, defaults) => {
			const placed = state.apply(state.tr.setSelection(TextSelection.create(state.doc, at)))
			let next = placed

			expect(
				make(defaults)(placed, tr => {
					next = placed.apply(carryMovedRuns(tr, defaults))
				})
			).toBe(true)

			return next
		}
	}

	function committed(source: TextBody, ...edits: Edit[]): TextBody {
		const seed = levelSeed(source)
		const defaults: TextDefaults = { paragraph: () => ({}), ...(seed.levels === undefined ? {} : { carried: seed.levels }) }
		const { doc, origins } = bodyToDoc(seed.body)
		let state = EditorState.create({ doc, schema: presentationTextSchema })

		for (const edit of edits) state = edit(state, defaults)

		return withLevelStyles(docToBody(state.doc, seed.body, origins), source.lstStyle)
	}

	it("a paragraph moved a level down takes the new level's formatting and leaves both levels' list styles", () => {
		const out = committed(
			twoLevels,
			command(defaults => changeLevel(1, defaults), 1)
		)

		expect(out.lstStyle?.levels).toEqual(twoLevels.lstStyle?.levels)
		expect(out.paragraphs.map(paragraph => paragraph.pPr)).toEqual([{ lvl: 1 }, { lvl: 1 }])
		expect(runProps(out, 0)).toEqual([{}])
	})

	it("the only paragraph of a level moved up to a level left without paragraphs keeps both list styles", () => {
		const out = committed(
			twoLevels,
			step(state => state.tr.delete(0, 13)),
			command(defaults => changeLevel(-1, defaults), 1)
		)

		expect(out.lstStyle?.levels).toEqual(twoLevels.lstStyle?.levels)
		expect(out.paragraphs).toEqual([{ pPr: {}, runs: [{ kind: "r", text: "Second level", rPr: {} }] }])
	})

	it("a paragraph moved up to a level left without characters keeps both list styles", () => {
		const out = committed(
			twoLevels,
			step(state => state.tr.delete(1, 12)),
			command(defaults => changeLevel(-1, defaults), 3)
		)

		expect(out.lstStyle?.levels).toEqual(twoLevels.lstStyle?.levels)
		expect(out.paragraphs.map(paragraph => paragraph.pPr)).toEqual([{}, {}])
		expect(runProps(out, 1)).toEqual([{}])
	})

	it("characters joined to a paragraph of another level take its formatting and leave both list styles", () => {
		// Delete at the end of the emptied first paragraph: the second one's characters join it.
		const joined = committed(
			twoLevels,
			step(state => state.tr.delete(1, 12)),
			command(() => deleteAtEnd, 1)
		)

		expect(joined.lstStyle?.levels).toEqual(twoLevels.lstStyle?.levels)
		expect(joined.paragraphs).toEqual([{ pPr: {}, runs: [{ kind: "r", text: "Second level", rPr: {} }] }])

		// A selection from the first paragraph's start into the second deleted: the rest of the second joins the first.
		const deleted = committed(
			twoLevels,
			step(state => state.tr.delete(1, 21))
		)

		expect(deleted.lstStyle?.levels).toEqual(twoLevels.lstStyle?.levels)
		expect(deleted.paragraphs).toEqual([{ pPr: {}, runs: [{ kind: "r", text: "level", rPr: {} }] }])
	})

	it("a level whose characters are deleted keeps its run formatting", () => {
		const seeded = levelSeed(twoLevels).body
		const out = withLevelStyles(
			{
				...seeded,
				paragraphs: seeded.paragraphs.map((paragraph, index) =>
					index === 1 ? { ...paragraph, runs: [{ kind: "r", text: "", rPr: {} }] } : paragraph
				)
			},
			twoLevels.lstStyle
		)

		expect(out.lstStyle?.levels).toEqual(twoLevels.lstStyle?.levels)
		expect(out.paragraphs[1]?.pPr).toEqual({ lvl: 1 })
	})

	it("all the text replaced by a new prompt keeps every level's list style", () => {
		const seeded = levelSeed(twoLevels).body
		const first = seeded.paragraphs[0]

		if (first === undefined) throw new Error("no paragraphs")

		// Typed over a selection, the new text takes the formatting of where the selection started.
		const typed = { ...first, runs: first.runs.map(run => (run.kind === "r" ? { ...run, text: "New prompt" } : run)) }
		const out = withLevelStyles({ ...seeded, paragraphs: [typed] }, twoLevels.lstStyle)

		expect(out.lstStyle?.levels).toEqual(twoLevels.lstStyle?.levels)
		expect(out.paragraphs).toEqual([{ pPr: {}, runs: [{ kind: "r", text: "New prompt", rPr: {} }] }])
	})

	it("a master title made bold, reopened and cleared is no longer bold on the master or its slides", async () => {
		const h = await editHarness(editDeck(), EDIT, { text: presentationTextServices })
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef
		const masterNode = deck.nodes.get(master)

		if (masterNode === undefined) throw new Error("no master")

		const target = { slide: master, id: 2 }

		expect(
			await h.command({
				family: "text",
				kind: "setText",
				target,
				body: {
					bodyPr: {},
					paragraphs: [
						{ pPr: {}, runs: [{ kind: "r", text: "Click to edit Master title style", rPr: { lang: "en-GB", b: true } }] }
					]
				}
			})
		).toMatchObject({ ok: true })
		expect(shapeOf(masterNode.shapes, 2).text?.lstStyle?.levels[0]?.defRPr?.b).toBe(true)

		// The editor opened again: the bold shows as the text's own.
		const seed = await textCapability.textSeed(h.context, target)

		expect(runProps(seed.body)).toEqual([{ b: true, lang: "en-GB" }])
		expect(seed.body.lstStyle?.levels[0]?.defRPr?.b).toBeUndefined()
		// What a level change trades.
		expect(seed.levels?.[0]).toEqual({ pPr: {}, rPr: { b: true } })

		// Clear All Formatting: the runs keep their language only.
		expect(
			await h.command({
				family: "text",
				kind: "setText",
				target,
				body: {
					...seed.body,
					paragraphs: seed.body.paragraphs.map(paragraph => ({
						...paragraph,
						runs: paragraph.runs.map(run => (run.kind === "opaque" ? run : { ...run, rPr: { lang: "en-GB" } }))
					}))
				}
			})
		).toMatchObject({ ok: true })
		expect(shapeOf(masterNode.shapes, 2).text?.lstStyle?.levels[0]?.defRPr?.b).toBeUndefined()

		const slideNode = await h.slide(1)
		const inherited = resolveShape(deck, slideNode.ref, shapeOf(slideNode.shapes, 2)).listStyles

		expect(inherited.some(style => style.levels[0]?.defRPr?.b === true)).toBe(false)
		h.close()
	})
})

describe("a master's Title, Text and Footers", () => {
	it("are removed and put back in the default master's boxes, scaled to the deck, saved and read back", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const master = deck.masters[0] as SlideRef
		const render = async () =>
			(await viewCapability.render(d.context, [master]))[0] as NonNullable<Awaited<ReturnType<typeof viewCapability.render>>[0]>
		let id = 0
		const fieldId = (): string => `{00000000-0000-0000-0000-00000000000${String(++id)}}`
		const run = async (ops: readonly DeckOp[]): Promise<void> => {
			for (const op of ops) expect(await d.command(op)).toMatchObject({ ok: true })
		}

		expect(hasTitle(await render())).toBe(true)
		expect(hasText(await render())).toBe(true)
		expect(hasFooters(await render())).toBe(true)

		// Off, then back on.
		await run([toggleTitleOp(await render(), deck)])
		await run([toggleTextOp(await render(), deck)])
		await run(toggleFootersOps(await render(), fieldId, deck))
		expect(hasTitle(await render())).toBe(false)
		expect(hasText(await render())).toBe(false)
		expect(hasFooters(await render())).toBe(false)
		await run([toggleTitleOp(await render(), deck)])
		await run([toggleTextOp(await render(), deck)])
		await run(toggleFootersOps(await render(), fieldId, deck))

		const placeholders = layoutPlaceholders(await render())

		expect(placeholders.map(placeholder => [placeholder.type, placeholder.idx]).sort()).toEqual([
			["body", 1],
			["dt", 2],
			["ftr", 3],
			["sldNum", 4],
			["title", 0]
		])

		const shapes = deck.nodes.get(master)?.shapes ?? []
		const sx = deck.size.cx / 12_192_000
		const sy = deck.size.cy / 6_858_000
		const title = shapes.find(shape => shape.ph?.type === "title")
		const number = shapes.find(shape => shape.ph?.type === "sldNum")

		expect(title?.xfrm).toMatchObject({ x: Math.round(838_200 * sx), y: Math.round(365_125 * sy), cx: Math.round(10_515_600 * sx) })
		expect(number?.text?.lstStyle?.levels[0]).toEqual({ algn: "r", defRPr: { sz: 1200 } })

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		const xml = text((await partsOf(saved.bytes as Uint8Array)).get("ppt/slideMasters/slideMaster1.xml"))

		expect(xml).toContain('<p:ph type="title"/>')
		expect(xml).toContain('<p:ph type="body" idx="1"/>')
		expect(xml).toContain('type="slidenum"')
	})

	// Where each placeholder of the slides read and the layouts shows.
	function placed(deck: Deck): Record<string, Xfrm | undefined> {
		const out: Record<string, Xfrm | undefined> = {}

		for (const node of deck.nodes.values()) {
			if (node.kind !== "slide" && node.kind !== "layout") continue

			for (const shape of node.shapes)
				if (shape.ph !== undefined) out[`${node.part} ${String(shape.id)}`] = resolveShape(deck, node.ref, shape).xfrm
		}

		return out
	}

	function ownBoxes(deck: Deck): string[] {
		return [...deck.nodes.values()].flatMap(node =>
			node.kind === "slide" || node.kind === "layout"
				? node.shapes
						.filter(shape => shape.ph !== undefined && shape.xfrm !== undefined)
						.map(shape => `${node.part} ${String(shape.id)}`)
				: []
		)
	}

	it("taken off, every layout and slide that took a box from them keeps it, saved, undone and redone", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const master = deck.masters[0] as SlideRef
		const render = async () =>
			(await viewCapability.render(d.context, [master]))[0] as NonNullable<Awaited<ReturnType<typeof viewCapability.render>>[0]>
		// Slide 1 follows a layout with a title; slide 4 one without, so its title matches the master's directly.
		for (const ref of deck.slides) await pptxParts(deck)?.slide(ref)

		const shown = placed(deck)
		const own = ownBoxes(deck)
		const titleY = async (index: number): Promise<number | undefined> =>
			(await viewCapability.render(d.context, [deck.slides[index] as SlideRef]))[0]?.layers.find(layer => layer.box?.id === 2)?.box
				?.xfrm.y
		const before = [await titleY(0), await titleY(3)]

		expect(shown["/ppt/slides/slide4.xml 2"]).toMatchObject({ x: 100, y: 200, cx: 3000, cy: 400 })

		for (const op of [toggleTitleOp(await render(), deck), toggleTextOp(await render(), deck)])
			expect(await d.command(op)).toMatchObject({ ok: true })
		for (const op of toggleFootersOps(await render(), () => "", deck)) expect(await d.command(op)).toMatchObject({ ok: true })

		expect(placed(deck)).toEqual(shown)
		expect([await titleY(0), await titleY(3)]).toEqual(before)
		// The slide on a layout with a title takes the box from there still.
		expect(ownBoxes(deck)).toContain("/ppt/slideLayouts/slideLayout1.xml 2")
		expect(ownBoxes(deck)).not.toContain("/ppt/slides/slide1.xml 2")
		expect(ownBoxes(deck)).toContain("/ppt/slides/slide4.xml 2")

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		const again = await driveSession(saved.bytes as Uint8Array, "pptx")

		for (const ref of again.session.deck.slides) await pptxParts(again.session.deck)?.slide(ref)
		expect(placed(again.session.deck)).toEqual(shown)

		for (;;) {
			const undone = await d.undo()

			expect(undone).toMatchObject({ ok: true })
			expect(placed(deck)).toEqual(shown)
			if (deck.nodes.get(master)?.shapes.some(shape => shape.ph?.type === "title")) break
		}

		expect(ownBoxes(deck)).toEqual(own)
		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(await d.redo()).toMatchObject({ ok: true })
		expect(placed(deck)).toEqual(shown)
		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})

	it("taken off, a slide not read yet that matches the master directly keeps its box too", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const slide = deck.slides[3] as SlideRef
		const master = (await viewCapability.render(d.context, [deck.masters[0] as SlideRef]))[0]

		if (master === undefined) throw new Error("no master")

		expect(deck.nodes.has(slide)).toBe(false)
		expect(await d.command(toggleTitleOp(master, deck))).toMatchObject({ ok: true })
		expect(ownBoxes(deck)).toContain("/ppt/slides/slide4.xml 2")

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		const again = await driveSession(saved.bytes as Uint8Array, "pptx")

		await pptxParts(again.session.deck)?.slide(again.session.deck.slides[3] as SlideRef)
		expect(placed(again.session.deck)["/ppt/slides/slide4.xml 2"]).toMatchObject({ x: 100, y: 200, cx: 3000, cy: 400 })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(ownBoxes(deck)).not.toContain("/ppt/slides/slide4.xml 2")
		expect(placed(deck)["/ppt/slides/slide4.xml 2"]).toMatchObject({ x: 100, y: 200, cx: 3000, cy: 400 })
		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})

	it("taken off beside a slide that does not read, the others keep their boxes", async () => {
		const files = unzipSync(editDeck())

		files["ppt/slides/slide2.xml"] = strToU8("<p:sld")

		const d = await driveSession(zipSync(files), "pptx")
		const deck = d.session.deck
		const master = (await viewCapability.render(d.context, [deck.masters[0] as SlideRef]))[0]

		if (master === undefined) throw new Error("no master")

		expect(await d.command(toggleTitleOp(master, deck))).toMatchObject({ ok: true })
		expect(ownBoxes(deck)).toContain("/ppt/slides/slide4.xml 2")
		expect((await d.save()).result).toMatchObject({ kind: "written" })
	})

	it("a slide not read yet stays unread when an undo takes the master's placeholder off or puts it back", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const slide = deck.masters[0] as SlideRef
		const title = deck.nodes.get(slide)?.shapes.find(shape => shape.ph?.type === "title") as ShapeNode
		const edits: readonly DeckOp[] = [
			{
				family: "shape",
				kind: "setProps",
				target: { slide, id: title.id },
				props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } } }
			},
			{ family: "shape", kind: "insert", slide, shape: { ...structuredClone(title), id: 40 } }
		]

		for (const op of edits) {
			expect(await d.command(op)).toMatchObject({ ok: true })
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(deck.slides.filter(ref => deck.nodes.has(ref))).toEqual([])
		}
	})

	it("one put on the master and taken back by an undo gives no layout or slide a box", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const master = deck.masters[0] as SlideRef
		// In front of the master's own title, so the placeholders take their box from it.
		const second: ShapeNode = {
			id: 40,
			name: "Second title",
			hidden: false,
			kind: "sp",
			ph: { type: "title", idx: 0 },
			xfrm: { x: 7, y: 7, cx: 700, cy: 70, rot: 0, flipH: false, flipV: false },
			text: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [] }] }
		}

		await pptxParts(deck)?.slide(deck.slides[3] as SlideRef)

		const own = ownBoxes(deck)

		expect(await d.command({ family: "shape", kind: "insert", slide: master, shape: second, index: 0 })).toMatchObject({ ok: true })
		expect(placed(deck)["/ppt/slides/slide4.xml 2"]).toMatchObject({ x: 7 })
		expect(await d.undo()).toMatchObject({ ok: true, dirty: false })
		expect(ownBoxes(deck)).toEqual(own)
		expect(placed(deck)["/ppt/slides/slide4.xml 2"]).toMatchObject({ x: 100 })
	})
})
