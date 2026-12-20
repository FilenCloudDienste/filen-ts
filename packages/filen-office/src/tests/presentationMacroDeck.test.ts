import { describe, expect, it, vi } from "vitest"
import { classifyAction, macroActionTrigger } from "../core/presentation/actions"
import type { Action, ShapeRef, SlideRef } from "../core/presentation/model"
import { macroBodyText, macroCapability } from "../dom/presentation/engine/macro"
import type { SlideLayer } from "../dom/presentation/protocol"
import { presentationActions, type ActionTrigger, type PresentationActionPolicy } from "../react/presentation/links"
import { inspectMacros } from "../dom/macros/inspect"
import { openInfo } from "../dom/presentation/engine"
import { macroCryptoDeps } from "./macros/fixtures/signature"
import { macroPptm } from "./macros/fixtures/pptm"
import { editDeck, editHarness, shapeById } from "./presentationEditFixtures"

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
