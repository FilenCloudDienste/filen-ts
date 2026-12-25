import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it, vi } from "vitest"
import { classifyAction, macroActionTrigger } from "../core/presentation/actions"
import { emitPptx } from "../core/pptx/write/emit"
import type { Action, ShapeRef, SlideRef } from "../core/presentation/model"
import { macroBodyText, macroCapability } from "../dom/presentation/engine/macro"
import type { SlideLayer } from "../dom/presentation/protocol"
import { presentationActions, type ActionTrigger, type PresentationActionPolicy } from "../react/presentation/links"
import { inspectMacros } from "../dom/macros/inspect"
import { openInfo } from "../dom/presentation/engine"
import { macroCryptoDeps } from "./macros/fixtures/signature"
import { macroPptm } from "./macros/fixtures/pptm"
import { driveSession } from "./odpWriteDrive"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { openDeck, partsOf, rebaseSession, saveEdits, text } from "./pptxWriteFixtures"
import { editDeck, editDeckOptions, editHarness, shapeById } from "./presentationEditFixtures"

// What a macro run reads of the deck (slides, their own shapes with boxes and text, a shape's body), and how a click
// action that names a macro reaches the host: only a click, only where the host takes macros.

describe("the deck as a macro reads it", () => {
	it("lists every slide's own shapes with names, kinds, boxes, visibility and text", async () => {
		const h = await editHarness(editDeck())
		const slides = await macroCapability.macroDeck(h.context)

		expect(slides.map(slide => slide.ref)).toEqual(h.session.deck.slides)

		const first = slides[0]?.shapes ?? []
		const byName = new Map(first.map(shape => [shape.name, shape]))

		expect(byName.get("Box A")).toMatchObject({
			id: 3,
			kind: "shape",
			hidden: false,
			text: "",
			xfrm: { x: 100, y: 100, cx: 1000, cy: 500 }
		})
		expect(byName.get("Box B")).toMatchObject({ id: 4, text: "B" })
		// A group is listed once, with no text frame; its members are not top-level shapes.
		expect(byName.get("Group 5")).toMatchObject({ id: 6, kind: "group", text: undefined })
		expect(byName.has("Inner 1")).toBe(false)
		// A new shape's id is past every id the slide holds, its groups' members' too.
		expect(slides[0]?.ids).toEqual(expect.arrayContaining([3, 4, 6, 7, 8]))
		// A title placeholder without a box of its own reads its layout's.
		expect(byName.get("Title 1")).toMatchObject({ kind: "placeholder", text: "Title" })
		expect(byName.get("Title 1")?.xfrm).toBeDefined()
	})

	it("answers slides still at the revision the caller knows as unchanged", async () => {
		const h = await editHarness(editDeck())
		const read = await macroCapability.macroDeck(h.context)
		const known = new Map<SlideRef, number>(read.map(slide => [slide.ref, slide.revision]))
		const again = await macroCapability.macroDeck(h.context, known)

		expect(again.every(slide => slide.unchanged === true && slide.shapes === undefined)).toBe(true)
	})

	it("gives each slide the presentation's id, one of its own until a save when it has none, which the save writes", async () => {
		const bytes = editDeck()
		const h = await editHarness(bytes, { emit: emitPptx })
		const deck = h.session.deck
		const ids = async (known?: ReadonlyMap<SlideRef, number>): Promise<(number | undefined)[]> =>
			(await macroCapability.macroDeck(h.context, known)).map(slide => slide.slideId)
		const add = async (at: number): Promise<void> => {
			expect(await h.command({ family: "slide", kind: "add", at, layout: deck.layouts[0] ?? (0 as SlideRef) })).toMatchObject({
				ok: true
			})
		}

		expect(await ids()).toEqual([256, 257, 258, 259])

		await add(4)
		expect(await ids()).toEqual([256, 257, 258, 259, 260])

		// A slide added before it does not take its id, and an unchanged slide still answers with one.
		await add(0)

		const read = await macroCapability.macroDeck(h.context)

		expect(await ids(new Map(read.map(slide => [slide.ref, slide.revision])))).toEqual([261, 256, 257, 258, 259, 260])

		// A deleted slide's id is not given again.
		expect(await h.command({ family: "slide", kind: "delete", slides: [deck.slides[5] ?? (0 as SlideRef)] })).toMatchObject({
			ok: true
		})
		await add(5)
		expect(await ids()).toEqual([261, 256, 257, 258, 259, 262])

		// A slide no macro read takes none of those.
		await add(6)

		const saved = await saveEdits(h, 1)
		const list = text((await partsOf(saved)).get("ppt/presentation.xml"))

		expect([...list.matchAll(/<p:sldId id="(\d+)"/gu)].map(match => Number(match[1]))).toEqual([261, 256, 257, 258, 259, 262, 263])

		await rebaseSession(h, bytes, saved)
		expect(await ids()).toEqual([261, 256, 257, 258, 259, 262, 263])
		expect((await openDeck(saved)).deck.slides).toHaveLength(7)
	})

	it("gives a slide another id when a save that was already running lists its id for another slide", async () => {
		const bytes = editDeck()
		const h = await editHarness(bytes, { emit: emitPptx })
		const deck = h.session.deck
		const ids = async (): Promise<(number | undefined)[]> => (await macroCapability.macroDeck(h.context)).map(slide => slide.slideId)
		const add = async (at: number): Promise<void> => {
			expect(await h.command({ family: "slide", kind: "add", at, layout: deck.layouts[0] ?? (0 as SlideRef) })).toMatchObject({
				ok: true
			})
		}

		await add(4)

		const saved = await saveEdits(h, 1)

		await add(0)
		expect(await ids()).toEqual([260, 256, 257, 258, 259, 261])

		await rebaseSession(h, bytes, saved)
		expect(await ids()).toEqual([262, 256, 257, 258, 259, 260])

		const list = text((await partsOf(await saveEdits(h, 2))).get("ppt/presentation.xml"))

		expect([...list.matchAll(/<p:sldId id="(\d+)"/gu)].map(match => Number(match[1]))).toEqual([262, 256, 257, 258, 259, 260])
	})

	for (const when of ["after", "during"] as const)
		it(`writes the id a duplicated slide says after it was undone and redone ${when} a save`, async () => {
			const d = await driveSession(editDeck(), "pptx")
			const deck = d.session.deck
			const ids = async (): Promise<(number | undefined)[]> =>
				(await macroCapability.macroDeck(d.context)).map(slide => slide.slideId)
			const listed = async (bytes: Uint8Array | undefined): Promise<number[]> =>
				[...text((await partsOf(bytes ?? new Uint8Array())).get("ppt/presentation.xml")).matchAll(/<p:sldId id="(\d+)"/gu)].map(
					match => Number(match[1])
				)

			await macroCapability.macroDeck(d.context)
			expect(await d.command({ family: "slide", kind: "duplicate", slide: deck.slides[0] as SlideRef })).toMatchObject({ ok: true })

			const again = async (): Promise<void> => {
				expect(await d.undo()).toMatchObject({ ok: true })
				expect(await d.redo()).toMatchObject({ ok: true })
			}
			const release = d.drive.hold()
			const begun = d.begin()

			if (when === "during") await again()

			release()

			const first = await begun

			await first.commit()

			if (when === "after") await again()

			expect(await listed(first.bytes)).toEqual([256, 260, 257, 258, 259])

			const said = await ids()
			const copy = deck.slides[1] as SlideRef

			expect(said).toEqual([256, 260, 257, 258, 259])
			expect(
				await d.command({
					family: "shape",
					kind: "setXfrm",
					target: { slide: copy, id: 3 },
					xfrm: { x: 5, y: 6, cx: 1000, cy: 500, rot: 0, flipH: false, flipV: false }
				})
			).toMatchObject({ ok: true })

			const second = await d.save()

			expect(await listed(second.bytes)).toEqual(said)
			expect(await ids()).toEqual(said)
		})

	it("keeps the id a save wrote for a new slide deleted while that save landed, once it is back", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const ids = async (): Promise<(number | undefined)[]> => (await macroCapability.macroDeck(d.context)).map(slide => slide.slideId)
		const listed = async (bytes: Uint8Array | undefined): Promise<number[]> =>
			[...text((await partsOf(bytes ?? new Uint8Array())).get("ppt/presentation.xml")).matchAll(/<p:sldId id="(\d+)"/gu)].map(match =>
				Number(match[1])
			)
		const layout = deck.layouts[0] as SlideRef

		expect(await d.command({ family: "slide", kind: "add", at: 1, layout })).toMatchObject({ ok: true })

		const added = deck.slides[1] as SlideRef
		const release = d.drive.hold()
		const begun = d.begin()

		expect(await d.command({ family: "slide", kind: "delete", slides: [added] })).toMatchObject({ ok: true })
		// Another new slide given an id while the save that lists the first one lands.
		expect(await d.command({ family: "slide", kind: "add", at: 4, layout })).toMatchObject({ ok: true })
		await ids()
		release()

		const first = await begun

		await first.commit()
		expect(await listed(first.bytes)).toEqual([256, 260, 257, 258, 259])

		for (let step = 0; step < 2; step++) expect(await d.undo()).toMatchObject({ ok: true })
		expect(await ids()).toEqual([256, 260, 257, 258, 259])
		for (let round = 0; round < 3; round++) {
			expect(await d.command({ family: "slide", kind: "hide", slides: [added], hidden: round % 2 === 0 })).toMatchObject({ ok: true })
			expect(await listed((await d.save()).bytes)).toEqual([256, 260, 257, 258, 259])
			expect(await ids()).toEqual([256, 260, 257, 258, 259])
		}
	})

	it("gives a slide listed without a valid id one no other slide has", async () => {
		const parts = unzipSync(editDeck())
		const list = strFromU8(parts["ppt/presentation.xml"] ?? new Uint8Array())
		const h = await editHarness(
			zipSync({ ...parts, "ppt/presentation.xml": strToU8(list.replace('<p:sldId id="257"', '<p:sldId id="7"')) })
		)

		expect((await macroCapability.macroDeck(h.context)).map(slide => slide.slideId)).toEqual([256, 260, 258, 259])
	})

	it("says which shapes keep their aspect", async () => {
		const locked = sp(3, "Box A", undefined, `${xfrm(100, 100, 1000, 500)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`).replace(
			"<p:cNvSpPr/>",
			'<p:cNvSpPr><a:spLocks noChangeAspect="1"/></p:cNvSpPr>'
		)
		const h = await editHarness(buildPptx({ ...editDeckOptions(), slides: [{ shapes: locked + sp(4, "Box B", undefined, "") }] }))
		const shapes = (await macroCapability.macroDeck(h.context))[0]?.shapes ?? []

		expect(shapes.map(shape => shape.lockAspect)).toEqual([true, undefined])
		expect(shapes[1]).not.toHaveProperty("lockAspect")
	})

	it("reads just the one slide asked for, and none the deck does not have", async () => {
		const h = await editHarness(editDeck())
		const slide = h.session.deck.slides[0] as SlideRef
		const one = await macroCapability.macroDeck(h.context, undefined, slide)

		expect(one.map(each => each.ref)).toEqual([slide])
		expect(one[0]?.shapes?.length).toBeGreaterThan(0)

		const known = new Map<SlideRef, number>([[slide, one[0]?.revision ?? -1]])

		expect(await macroCapability.macroDeck(h.context, known, slide)).toEqual([
			{ ref: slide, revision: one[0]?.revision, unchanged: true }
		])
		expect(await macroCapability.macroDeck(h.context, undefined, 999_999 as SlideRef)).toEqual([])
	})

	it("gives a shape's body, an empty one for a plain shape, and none for a group", async () => {
		const h = await editHarness(editDeck())
		const slide = h.session.deck.slides[0] as SlideRef
		const shape = (id: number): ShapeRef => ({ slide, id })

		expect(macroBodyText((await macroCapability.macroText(h.context, shape(4))) ?? { bodyPr: {}, paragraphs: [] })).toBe("B")
		expect(await macroCapability.macroText(h.context, shape(3))).toEqual({ bodyPr: {}, paragraphs: [] })
		expect(await macroCapability.macroText(h.context, shape(6))).toBeNull()
		expect(await macroCapability.macroText(h.context, shape(99))).toBeNull()
	})

	it("reads paragraphs as CR-separated and line breaks as vertical tabs", () => {
		expect(
			macroBodyText({
				bodyPr: {},
				paragraphs: [
					{
						pPr: {},
						runs: [
							{ kind: "r", text: "One", rPr: {} },
							{ kind: "br", rPr: {} },
							{ kind: "r", text: "two", rPr: {} }
						]
					},
					{ pPr: {}, runs: [{ kind: "fld", type: "slidenum", id: "{A}", text: "3", rPr: {} }] }
				]
			})
		).toBe("One\vtwo\r3")
	})
})

describe("macro click actions", () => {
	const action = classifyAction({ action: "ppaction://macro?name=Module1.Go" }, { slideOf: () => undefined }) as Action
	const shape: ShapeRef = { slide: 256 as SlideRef, id: 7 }
	const layer = { shape } as unknown as SlideLayer
	const link = { allow: () => true, open: () => undefined }
	const trigger = (via: ActionTrigger["via"], mode: ActionTrigger["mode"], modifier = false): ActionTrigger => ({
		via,
		mode,
		modifier,
		shape,
		layer
	})

	it("hands a click in the show, or a Mod+click in the editor, to the host with the layer clicked", () => {
		const macro = vi.fn()
		const refused = vi.fn()
		const actions = presentationActions({ link, macro, refused } satisfies PresentationActionPolicy)

		expect(actions.action(action, trigger("click", "show"))).toBe("macro")
		expect(actions.action(action, trigger("click", "edit", true))).toBe("macro")
		expect(macro).toHaveBeenCalledTimes(2)
		expect(macro).toHaveBeenLastCalledWith({ trigger: { kind: "trigger", module: "Module1", procedure: "Go" }, shape, layer })
		// The slide show's animated opacity goes along.
		expect(actions.action(action, { ...trigger("click", "show"), opacity: 0.25 })).toBe("macro")
		expect(macro).toHaveBeenLastCalledWith({
			trigger: { kind: "trigger", module: "Module1", procedure: "Go" },
			shape,
			layer,
			opacity: 0.25
		})
		expect(refused).not.toHaveBeenCalled()
	})

	it("never runs a hover action, nor a plain click in the editor", () => {
		const macro = vi.fn()
		const actions = presentationActions({ link, macro })

		expect(actions.action(action, trigger("hover", "show"))).toBe("inert")
		expect(actions.action(action, trigger("click", "edit"))).toBe("ignored")
		expect(macro).not.toHaveBeenCalled()
	})

	it("stays a refused action where the host takes no macros", () => {
		const refused = vi.fn()
		const actions = presentationActions({ link, refused })

		expect(actions.action(action, trigger("click", "show"))).toBe("refused")
		expect(refused).toHaveBeenCalledWith({ kind: "refusedAction", shape, what: "macro" })
	})
})

describe("a macro-enabled deck", () => {
	const deck = (): Promise<Uint8Array> =>
		macroPptm({
			modules: [{ name: "Module1", kind: "standard", source: 'Attribute VB_Name = "Module1"\r\nSub Go()\r\nEnd Sub\r\n' }],
			shapes: [
				{
					id: 2,
					name: "Button",
					box: { x: 100, y: 100, width: 2000, height: 600 },
					text: "Go",
					fill: { rgb: "4472C4" },
					click: "Module1.Go"
				},
				{ id: 3, name: "Cover", box: { x: 0, y: 0, width: 12_192_000, height: 6_858_000 }, click: "Go" },
				{ id: 4, name: "Hover", box: { x: 100, y: 1000, width: 2000, height: 600 }, fill: { rgb: "FF0000" }, hover: "Go" }
			]
		})

	it("carries its project, inspected without running it", async () => {
		const inspection = await inspectMacros(await deck(), { deps: macroCryptoDeps })

		expect(inspection.kind).toBe("project")
		expect(
			inspection.kind === "project" && inspection.project.readable ? inspection.project.modules.map(module => module.name) : []
		).toEqual(["Module1"])
	})

	it("says it carries macros in its open info, where a deck without a project does not", async () => {
		const macro = await editHarness(await deck())
		const plain = await editHarness(editDeck())

		expect(openInfo(macro.session.deck, macro.session.package).macros).toBe(true)
		expect(openInfo(plain.session.deck, plain.session.package).macros).toBeUndefined()
	})

	it("reads its click actions as triggers and its hover action as never running", async () => {
		const h = await editHarness(await deck())
		const slide = h.session.deck.slides[0] as SlideRef
		// The slide parsed, as a run's first read of the deck parses it.
		const read = await macroCapability.macroDeck(h.context)

		expect(read[0]?.shapes?.map(shape => shape.name)).toEqual(["Button", "Cover", "Hover"])

		const node = h.session.deck.nodes.get(slide)
		const shapes = node?.shapes ?? []

		expect(macroActionTrigger(shapeById(shapes, 2)?.actions?.click, "click")).toEqual({
			kind: "trigger",
			module: "Module1",
			procedure: "Go"
		})
		expect(macroActionTrigger(shapeById(shapes, 3)?.actions?.click, "click")).toEqual({ kind: "trigger", procedure: "Go" })
		expect(macroActionTrigger(shapeById(shapes, 4)?.actions?.hover, "hover")).toEqual({ kind: "refused", reason: "hover" })
		expect(shapeById(shapes, 4)?.actions?.click).toBeUndefined()
	})
})
