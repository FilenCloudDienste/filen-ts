import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import { newDiagramData, withDrawingReference } from "../core/smartart/edit"
import { encodeUtf8, parseXml } from "../core/xml/index"
import {
	copyLayoutName,
	hasFooters,
	hasTitle,
	insertPlaceholderOp,
	layoutPlaceholders,
	newLayoutName,
	toggleFootersOps,
	toggleTitleOp
} from "../core/presentation/edit/commands/master"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideNode, SlideRef } from "../core/presentation/model"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { editDeck, editDeckOptions, editHarness, shapeById, type EditHarness } from "./presentationEditFixtures"
import { buildPptx, DEFAULT_LAYOUTS, sp } from "./pptxFixtures"
import { image } from "./presentationObjectsFixtures"
import { danglingReferences, openDeck, partsOf, rebaseSession, saveEdits, text } from "./pptxWriteFixtures"

// The Slide Master view's edits: shapes and text of layouts and masters, and the layout commands (add, copy, rename,
// delete), applied, undone and saved, the masters' layout lists written and read back.

const EDIT = { emit: emitPptx } as never

function node(h: EditHarness, ref: SlideRef | undefined): SlideNode {
	const found = ref === undefined ? undefined : h.session.deck.nodes.get(ref)

	if (found === undefined) throw new Error(`no node ${String(ref)}`)

	return found
}

async function save(h: EditHarness): Promise<Uint8Array> {
	return saveEdits(h, sessionEdits(h.session).history.revision)
}

describe("the Slide Master view's edits", () => {
	it("moves a master's shape and a layout's, saved into their parts", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef
		const layout = deck.layouts[0] as SlideRef

		expect(
			await h.command({
				family: "shape",
				kind: "setXfrm",
				target: { slide: master, id: 7 },
				xfrm: { x: 555, y: 666, cx: 50, cy: 50, rot: 0, flipH: false, flipV: false }
			})
		).toMatchObject({ ok: true, dirty: true })
		expect(
			await h.command({
				family: "shape",
				kind: "setXfrm",
				target: { slide: layout, id: 4 },
				xfrm: { x: 777, y: 888, cx: 50, cy: 5, rot: 0, flipH: false, flipV: false }
			})
		).toMatchObject({ ok: true })

		const parts = await partsOf(await save(h))

		expect(text(parts.get("ppt/slideMasters/slideMaster1.xml"))).toContain('<a:off x="555" y="666"/>')
		expect(text(parts.get("ppt/slideLayouts/slideLayout1.xml"))).toContain('<a:off x="777" y="888"/>')
		h.close()
	})

	it("adds a layout with the master's title and footers, saved into the master's list and read back", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef
		const before = [...deck.layouts]

		const result = await h.command({ family: "slide", kind: "addLayout", master, name: "Custom Layout" })

		expect(result).toMatchObject({ ok: true, dirty: true })
		expect(deck.layouts).toHaveLength(before.length + 1)

		const added = node(h, deck.layouts.at(-1))

		expect(added.kind).toBe("layout")
		expect(added.parent).toBe(master)
		expect(added.name).toBe("Custom Layout")
		expect(added.shapes.map(shape => [shape.ph?.type, shape.ph?.idx])).toEqual([
			["title", 0],
			["dt", 10],
			["ftr", 11],
			["sldNum", 12]
		])

		// A placeholder put on it, as Insert Placeholder does.
		expect(
			await h.command({
				family: "shape",
				kind: "insert",
				slide: added.ref,
				shape: {
					id: 6,
					name: "Picture Placeholder 5",
					hidden: false,
					kind: "sp",
					ph: { type: "pic", idx: 13, idxWritten: true },
					xfrm: { x: 1000, y: 1000, cx: 2000, cy: 1000, rot: 0, flipH: false, flipV: false }
				}
			})
		).toMatchObject({ ok: true })

		const saved = await save(h)
		const parts = await partsOf(saved)
		const masterXml = text(parts.get("ppt/slideMasters/slideMaster1.xml"))
		const partName = added.part.slice(1)

		expect(parts.has(partName)).toBe(true)
		expect(text(parts.get(partName))).toContain('<p:cSld name="Custom Layout">')
		expect(text(parts.get(partName))).toContain('<p:ph type="pic" idx="13"/>')
		expect(text(parts.get(partName.replace("slideLayouts/", "slideLayouts/_rels/") + ".rels"))).toContain("slideMaster1.xml")
		expect(masterXml.match(/<p:sldLayoutId /gu)).toHaveLength(3)
		expect(await danglingReferences(saved)).toEqual([])

		const back = await openDeck(saved)
		const names = back.deck.layouts.map(ref => back.deck.nodes.get(ref)?.name)

		expect(names).toEqual(["Title and Content", "Blank", "Custom Layout"])

		const ids = [...masterXml.matchAll(/<p:sldLayoutId id="(\d+)"/gu)].map(match => match[1])

		expect(new Set(ids).size).toBe(ids.length)
		h.close()
	})

	it("undoing an add leaves nothing to save, and redo makes the same layout again", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef
		const before = [...deck.layouts]

		await h.command({ family: "slide", kind: "addLayout", master, name: "Mine" })

		const ref = deck.layouts.at(-1) as SlideRef
		const part = node(h, ref).part

		expect(await h.undo()).toMatchObject({ ok: true, dirty: false })
		expect(deck.layouts).toEqual(before)
		expect(deck.nodes.has(ref)).toBe(false)
		expect(sessionEdits(h.session).changes().empty).toBe(true)
		expect(await h.redo()).toMatchObject({ ok: true, dirty: true })
		expect(deck.layouts.at(-1)).toBe(ref)
		expect(node(h, ref).part).toBe(part)
		h.close()
	})

	it("undoes and redoes an add on a master that had no layouts", async () => {
		const h = await editHarness(buildPptx({ slides: [], layouts: [] }), EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef

		expect(deck.layouts).toEqual([])
		expect(await h.command({ family: "slide", kind: "addLayout", master, name: "Mine" })).toMatchObject({ ok: true })

		const ref = deck.layouts[0] as SlideRef

		expect(await h.undo()).toMatchObject({ ok: true })
		expect(deck.layouts).toEqual([])
		expect(await h.redo()).toMatchObject({ ok: true })
		expect(deck.layouts).toEqual([ref])
		expect(await h.command({ family: "slide", kind: "deleteLayout", layout: ref })).toMatchObject({ ok: false, refusal: "locked" })
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(deck.layouts).toEqual([])
		h.close()
	})

	it("adds a layout after the one named, and copies a layout right after its source with its shapes", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef
		const [first, second] = deck.layouts as [SlideRef, SlideRef]

		await h.command({ family: "slide", kind: "addLayout", master, name: "Between", after: first })
		expect(deck.layouts[1]).not.toBe(second)
		expect(node(h, deck.layouts[1]).name).toBe("Between")

		await h.command({ family: "slide", kind: "duplicateLayout", layout: first, name: "Title and Content Copy" })

		const copy = node(h, deck.layouts[1])

		expect(copy.name).toBe("Title and Content Copy")
		expect(copy.shapes.map(shape => shape.name)).toEqual(node(h, first).shapes.map(shape => shape.name))

		// The copy's own edit stays its own.
		await h.command({
			family: "shape",
			kind: "setXfrm",
			target: { slide: copy.ref, id: 4 },
			xfrm: { x: 4242, y: 10, cx: 50, cy: 5, rot: 0, flipH: false, flipV: false }
		})
		expect(shapeById(node(h, first).shapes, 4)?.xfrm?.x).toBe(0)

		const saved = await save(h)
		const parts = await partsOf(saved)

		expect(text(parts.get(copy.part.slice(1)))).toContain('<p:cSld name="Title and Content Copy">')
		expect(text(parts.get(copy.part.slice(1)))).toContain('<a:off x="4242" y="10"/>')
		expect(text(parts.get("ppt/slideLayouts/slideLayout1.xml"))).not.toContain("4242")
		expect(await danglingReferences(saved)).toEqual([])

		const back = await openDeck(saved)

		expect(back.deck.layouts.map(ref => back.deck.nodes.get(ref)?.name)).toEqual([
			"Title and Content",
			"Title and Content Copy",
			"Between",
			"Blank"
		])
		h.close()
	})

	it("renames a layout and a master, undone back to their names", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef
		const layout = deck.layouts[1] as SlideRef

		expect(await h.command({ family: "slide", kind: "renameLayout", node: layout, name: "  Empty  " })).toMatchObject({ ok: true })
		expect(await h.command({ family: "slide", kind: "renameLayout", node: master, name: "Company" })).toMatchObject({ ok: true })
		expect(node(h, layout).name).toBe("Empty")

		const parts = await partsOf(await save(h))

		expect(text(parts.get("ppt/slideLayouts/slideLayout2.xml"))).toContain('<p:cSld name="Empty">')
		expect(text(parts.get("ppt/slideMasters/slideMaster1.xml"))).toContain('<p:cSld name="Company">')

		await h.undo()
		await h.undo()
		expect(node(h, layout).name).toBe("Blank")
		expect(node(h, master).name).toBe("Office Theme")
		h.close()
	})

	it("a layout's or master's rename re-sends the layouts, not the slide list; hiding a slide still does", async () => {
		const events: unknown[] = []
		const d = await driveSession(editDeck(), "pptx", events)
		const deck = d.session.deck
		type Info = { readonly slides?: unknown; readonly sections?: unknown; readonly layouts?: readonly { readonly name?: string }[] }
		const lastInfo = (): Info | undefined =>
			events.findLast(
				(event): event is { readonly type: "changed"; readonly info?: Info } =>
					(event as { readonly type?: unknown }).type === "changed"
			)?.info

		expect(await d.command({ family: "slide", kind: "renameLayout", node: deck.layouts[1] as SlideRef, name: "Empty" })).toMatchObject({
			ok: true
		})
		expect(lastInfo()?.slides).toBeUndefined()
		expect(lastInfo()?.sections).toBeUndefined()
		expect(lastInfo()?.layouts?.map(layout => layout.name)).toEqual(["Title and Content", "Empty"])
		expect(await d.command({ family: "slide", kind: "renameLayout", node: deck.masters[0] as SlideRef, name: "Mine" })).toMatchObject({
			ok: true
		})
		expect(lastInfo()?.slides).toBeUndefined()
		expect(await d.command({ family: "slide", kind: "hide", slides: [deck.slides[1] as SlideRef], hidden: true })).toMatchObject({
			ok: true
		})
		expect(lastInfo()?.slides).toHaveLength(deck.slides.length)
	})

	it("refuses to delete a layout slides use, or a master's last layout", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const [used, blank] = deck.layouts as [SlideRef, SlideRef]

		// The fourth slide is on the blank layout.
		expect(await h.command({ family: "slide", kind: "deleteLayout", layout: blank })).toMatchObject({ ok: false, refusal: "locked" })
		expect(await h.command({ family: "slide", kind: "deleteLayout", layout: used })).toMatchObject({ ok: false, refusal: "locked" })
		expect(deck.layouts).toEqual([used, blank])
		h.close()
	})

	it("deletes an unused layout, its part and list entry gone on save; undo before the save brings it back", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const blank = deck.layouts[1] as SlideRef
		const first = deck.layouts[0] as SlideRef
		const fourth = deck.slides[3] as SlideRef

		await h.slide(3)
		await h.command({ family: "slide", kind: "setLayout", slide: fourth, layout: first })
		expect(await h.command({ family: "slide", kind: "deleteLayout", layout: blank })).toMatchObject({ ok: true })
		expect(deck.layouts).toEqual([first])

		expect(await h.undo()).toMatchObject({ ok: true })
		expect(deck.layouts).toEqual([first, blank])
		expect(node(h, blank).name).toBe("Blank")

		await h.redo()

		const before = (await partsOf(editDeck())).size
		const saved = await save(h)
		const parts = await partsOf(saved)

		expect(parts.has("ppt/slideLayouts/slideLayout2.xml")).toBe(false)
		expect(parts.size).toBeLessThan(before)
		expect(text(parts.get("ppt/slideMasters/slideMaster1.xml")).match(/<p:sldLayoutId /gu)).toHaveLength(1)
		expect(text(parts.get("ppt/slideMasters/_rels/slideMaster1.xml.rels"))).not.toContain("slideLayout2.xml")
		expect(await danglingReferences(saved)).toEqual([])
		expect((await openDeck(saved)).deck.layouts).toHaveLength(1)
		h.close()
	})

	it("a layout no master lists (a slide's) is listed on a layout-list save, its part kept as it was", async () => {
		const options = editDeckOptions()
		const bytes = buildPptx({
			...options,
			slides: options.slides.map((slide, k) => (k === 2 ? { ...slide, layout: 3 } : slide)),
			unlistedLayouts: [{ name: "Orphan", shapes: sp(2, "Title 1", 'type="title"') }]
		})
		const h = await editHarness(bytes, EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef

		expect(deck.layouts).toHaveLength(3)
		expect(await h.command({ family: "slide", kind: "addLayout", master, name: "Added" })).toMatchObject({ ok: true })

		const saved = await save(h)
		const before = await partsOf(bytes)
		const parts = await partsOf(saved)
		const masterXml = text(parts.get("ppt/slideMasters/slideMaster1.xml"))

		expect(text(parts.get("ppt/slideLayouts/slideLayout3.xml"))).toBe(text(before.get("ppt/slideLayouts/slideLayout3.xml")))
		expect(masterXml.match(/<p:sldLayoutId /gu)).toHaveLength(4)
		expect(text(parts.get("ppt/slideMasters/_rels/slideMaster1.xml.rels"))).toContain("slideLayout3.xml")
		expect(await danglingReferences(saved)).toEqual([])

		const back = await openDeck(saved)

		expect(new Set(back.deck.layouts.map(ref => back.deck.nodes.get(ref)?.name))).toEqual(
			new Set(["Title and Content", "Blank", "Orphan", "Added"])
		)
		h.close()
	})

	it("a layout a master lists twice keeps its part and both entries on a layout-list save", async () => {
		const bytes = buildPptx({
			...editDeckOptions(),
			layoutIdList:
				'<p:sldLayoutId id="2147483649" r:id="rId1"/><p:sldLayoutId id="2147483650" r:id="rId2"/><p:sldLayoutId id="2147483651" r:id="rId1"/>'
		})
		const h = await editHarness(bytes, EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef

		expect(deck.layouts).toHaveLength(2)
		expect(await h.command({ family: "slide", kind: "addLayout", master, name: "Added" })).toMatchObject({ ok: true })

		const saved = await save(h)
		const parts = await partsOf(saved)
		const masterXml = text(parts.get("ppt/slideMasters/slideMaster1.xml"))

		expect(parts.has("ppt/slideLayouts/slideLayout1.xml")).toBe(true)
		expect(masterXml).toContain('<p:sldLayoutId id="2147483649" r:id="rId1"/>')
		expect(masterXml).toContain('<p:sldLayoutId id="2147483651" r:id="rId1"/>')
		expect(masterXml.match(/<p:sldLayoutId /gu)).toHaveLength(4)
		expect(await danglingReferences(saved)).toEqual([])
		expect((await openDeck(saved)).deck.layouts).toHaveLength(3)
		h.close()
	})

	it("an added layout saved is bound to its part after the save, and edits on it save again", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef
		const original = editDeck()

		await h.command({ family: "slide", kind: "addLayout", master, name: "Kept" })

		const ref = deck.layouts.at(-1) as SlideRef
		const saved = await save(h)

		await rebaseSession(h, original, saved)

		const title = node(h, ref).shapes[0]

		expect(
			await h.command({
				family: "shape",
				kind: "setXfrm",
				target: { slide: ref, id: title?.id ?? 0 },
				xfrm: { x: 31, y: 32, cx: 3000, cy: 400, rot: 0, flipH: false, flipV: false }
			})
		).toMatchObject({ ok: true })

		const again = await partsOf(await save(h))
		const masterXml = text(again.get("ppt/slideMasters/slideMaster1.xml"))

		expect(text(again.get(node(h, ref).part.slice(1)))).toContain('<a:off x="31" y="32"/>')
		expect(masterXml.match(/<p:sldLayoutId /gu)).toHaveLength(3)
		h.close()
	})

	it("refuses the layout commands on a node that is not a layout or master of the deck", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const slide = deck.slides[0] as SlideRef

		await h.slide(0)
		expect(await h.command({ family: "slide", kind: "addLayout", master: slide, name: "x" })).toMatchObject({
			ok: false,
			refusal: "notFound"
		})
		expect(await h.command({ family: "slide", kind: "duplicateLayout", layout: slide, name: "x" })).toMatchObject({
			ok: false,
			refusal: "notFound"
		})
		expect(await h.command({ family: "slide", kind: "renameLayout", node: slide, name: "x" })).toMatchObject({
			ok: false,
			refusal: "notFound"
		})
		expect(await h.command({ family: "slide", kind: "addLayout", master: deck.masters[0] as SlideRef, name: "   " })).toMatchObject({
			ok: false,
			refusal: "invalidValue"
		})
		h.close()
	})

	it("renders a layout and a master on their own, their shapes carrying the editor's boxes", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const [layout] = await viewCapability.render(d.context, [deck.layouts[0] as SlideRef])
		const [master] = await viewCapability.render(d.context, [deck.masters[0] as SlideRef])
		const boxed = (render: typeof layout): number[] =>
			[...new Set((render?.layers ?? []).flatMap(layer => (layer.box === undefined ? [] : [layer.box.id])))].sort((a, b) => a - b)

		expect(layout?.ref).toBe(deck.layouts[0])
		expect(boxed(layout)).toEqual([2, 3, 4])
		expect(boxed(master)).toEqual([2, 3, 4, 5, 6, 7])
		// Its own shapes take their own roles (selectable, editable), not the art role they have under a slide.
		const roleOf = (id: number): string | undefined => layout?.layers.find(layer => layer.box?.id === id)?.role

		expect([roleOf(2), roleOf(4)]).toEqual(["placeholder", "shape"])
		expect(layout?.layers.find(layer => layer.box?.id === 2)?.box?.placeholder).toEqual({ type: "title", idx: 0 })

		const [slide] = await viewCapability.render(d.context, [deck.slides[1] as SlideRef])

		expect(slide?.layers.filter(layer => layer.shape.slide === deck.layouts[0]).map(layer => layer.role)).toEqual(["layout"])
	})

	it("a master's edit reports the master, its layouts and every slide drawn on it as changed", async () => {
		const events: unknown[] = []
		const d = await driveSession(editDeck(), "pptx", events)
		const deck = d.session.deck
		const master = deck.masters[0] as SlideRef

		await d.command({
			family: "shape",
			kind: "setXfrm",
			target: { slide: master, id: 7 },
			xfrm: { x: 1, y: 1, cx: 50, cy: 50, rot: 0, flipH: false, flipV: false }
		})

		const changed = events.findLast(
			(event): event is { readonly type: "changed"; readonly slides: readonly SlideRef[] } =>
				(event as { readonly type?: unknown }).type === "changed"
		)

		expect(new Set(changed?.slides)).toEqual(new Set([master, ...deck.layouts, ...deck.slides]))
	})

	it("an added layout saves through the session's save and rebase, edits after it save again, and the layout menu hears of it", async () => {
		const events: unknown[] = []
		const d = await driveSession(editDeck(), "pptx", events)
		const deck = d.session.deck
		const master = deck.masters[0] as SlideRef

		expect(await d.command({ family: "slide", kind: "addLayout", master, name: "Quote" })).toMatchObject({ ok: true })

		const info = events.findLast(
			(event): event is { readonly type: "changed"; readonly info?: { readonly layouts?: readonly { readonly name?: string }[] } } =>
				(event as { readonly type?: unknown }).type === "changed"
		)?.info

		expect(info?.layouts?.map(layout => layout.name)).toEqual(["Title and Content", "Blank", "Quote"])

		const ref = deck.layouts.at(-1) as SlideRef

		expect((await d.save()).result).toMatchObject({ kind: "written" })
		expect(
			await d.command({
				family: "shape",
				kind: "setXfrm",
				target: { slide: ref, id: 2 },
				xfrm: { x: 71, y: 72, cx: 3000, cy: 400, rot: 0, flipH: false, flipV: false }
			})
		).toMatchObject({ ok: true })

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		const parts = await partsOf(saved.bytes as Uint8Array)

		expect(text(parts.get(deck.nodes.get(ref)?.part.slice(1) ?? ""))).toContain('<a:off x="71" y="72"/>')
		expect(await danglingReferences(saved.bytes as Uint8Array)).toEqual([])
	})

	it("an undone delete after the save that dropped the layout's part reads it back from what the delete held, saved again", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const [first, blank] = deck.layouts as [SlideRef, SlideRef]

		await d.command({ family: "slide", kind: "setLayout", slide: deck.slides[3] as SlideRef, layout: first })
		expect(await d.command({ family: "slide", kind: "deleteLayout", layout: blank })).toMatchObject({ ok: true })

		const dropped = await d.save()

		expect(dropped.result).toMatchObject({ kind: "written" })
		expect((await partsOf(dropped.bytes as Uint8Array)).has("ppt/slideLayouts/slideLayout2.xml")).toBe(false)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(deck.layouts).toEqual([first, blank])
		expect(deck.nodes.get(blank)?.name).toBe("Blank")

		// Edited after its restore: the edit lands on the held markup, written with it.
		const shape = deck.nodes.get(blank)?.shapes[0]

		expect(
			await d.command({
				family: "shape",
				kind: "setXfrm",
				target: { slide: blank, id: shape?.id ?? 0 },
				xfrm: { x: 41, y: 42, cx: 3000, cy: 400, rot: 0, flipH: false, flipV: false }
			})
		).toMatchObject({ ok: true })

		const back = await d.save()

		expect(back.result).toMatchObject({ kind: "written" })

		const bytes = back.bytes as Uint8Array
		const parts = await partsOf(bytes)
		const part = deck.nodes.get(blank)?.part.slice(1) ?? ""

		expect(text(parts.get(part))).toContain('<p:cSld name="Blank">')
		expect(text(parts.get(part))).toContain('<a:off x="41" y="42"/>')
		expect(text(parts.get("ppt/slideMasters/slideMaster1.xml")).match(/<p:sldLayoutId /gu)).toHaveLength(2)
		expect(await danglingReferences(bytes)).toEqual([])
		expect((await openDeck(bytes)).deck.layouts).toHaveLength(2)

		// Deleted again after that save, and undone: its part is the package's once more.
		expect(await d.command({ family: "slide", kind: "deleteLayout", layout: blank })).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(deck.layouts).toEqual([first, blank])
	})

	it("an undone delete after the save that dropped the layout's own picture puts the picture back with it", async () => {
		const logo =
			'<p:pic><p:nvPicPr><p:cNvPr id="3" name="Logo 2"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
			'<p:spPr><a:xfrm><a:off x="100" y="100"/><a:ext cx="2000" cy="1000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
		const options = editDeckOptions()
		const layouts = (options.layouts ?? DEFAULT_LAYOUTS).map((layout, index) =>
			index === 1 ? { ...layout, shapes: layout.shapes + logo } : layout
		)
		const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
		const d = await driveSession(
			buildPptx({
				...options,
				layouts,
				defaults: `${options.defaults ?? ""}<Default Extension="png" ContentType="image/png"/>`,
				parts: {
					...options.parts,
					"ppt/slideLayouts/_rels/slideLayout2.xml.rels": {
						data:
							'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
							`<Relationship Id="rId1" Type="${R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
							`<Relationship Id="rId2" Type="${R}/image" Target="../media/logo.png"/></Relationships>`
					},
					"ppt/media/logo.png": { data: image().bytes }
				}
			}),
			"pptx"
		)
		const deck = d.session.deck
		const [first, blank] = deck.layouts as [SlideRef, SlideRef]

		await d.command({ family: "slide", kind: "setLayout", slide: deck.slides[3] as SlideRef, layout: first })
		expect(await d.command({ family: "slide", kind: "deleteLayout", layout: blank })).toMatchObject({ ok: true })

		const dropped = await d.save()
		const droppedParts = await partsOf(dropped.bytes as Uint8Array)

		expect(dropped.result).toMatchObject({ kind: "written" })
		expect(droppedParts.has("ppt/slideLayouts/slideLayout2.xml")).toBe(false)
		expect(droppedParts.has("ppt/media/logo.png")).toBe(false)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(deck.layouts).toEqual([first, blank])

		const back = await d.save()

		expect(back.result).toMatchObject({ kind: "written" })

		const bytes = back.bytes as Uint8Array
		const parts = await partsOf(bytes)
		const part = deck.nodes.get(blank)?.part.slice(1) ?? ""

		expect(text(parts.get(part))).toContain('name="Logo 2"')
		expect(parts.get("ppt/media/logo.png")).toEqual(image().bytes)
		expect(await danglingReferences(bytes)).toEqual([])
		expect((await openDeck(bytes)).deck.layouts).toHaveLength(2)
	})

	it("an undone delete after the save that dropped a layout's diagram and chart puts their pictures back with it, the chart's shapes' too", async () => {
		const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
		const DIAGRAM = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
		const DSP = "http://schemas.microsoft.com/office/drawing/2008/diagram"
		const asset = (file: string): string => readFileSync(join(import.meta.dirname, "fixtures", "smartart", file), "utf8")
		const rels = (entries: string): string =>
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries}</Relationships>`
		// The data fills one point with a picture only it relates, another with the layout's own logo.
		const data = newDiagramData(["One", "Two"], { layout: { uniqueId: "urn:filen:smartart:layout:row", category: "list" } })
			.replace("<dgm:spPr/>", `<dgm:spPr><a:blipFill xmlns:r="${R}"><a:blip r:embed="rId1"/></a:blipFill></dgm:spPr>`)
			.replace("<dgm:spPr/>", `<dgm:spPr><a:blipFill xmlns:r="${R}"><a:blip r:embed="rId2"/></a:blipFill></dgm:spPr>`)
		const withCache = new TextDecoder().decode(withDrawingReference(parseXml(encodeUtf8(data)), "rId15"))
		const drawing = `<dsp:drawing xmlns:dsp="${DSP}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/></dsp:spTree></dsp:drawing>`
		const frame =
			'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Diagram 3"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
			'<p:xfrm><a:off x="100000" y="900000"/><a:ext cx="6000000" cy="3000000"/></p:xfrm>' +
			`<a:graphic><a:graphicData uri="${DIAGRAM}"><dgm:relIds xmlns:dgm="${DIAGRAM}" r:dm="rId11" r:lo="rId12" r:qs="rId13" r:cs="rId14"/></a:graphicData></a:graphic></p:graphicFrame>`
		const logo =
			'<p:pic><p:nvPicPr><p:cNvPr id="3" name="Logo 2"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
			'<p:spPr><a:xfrm><a:off x="100" y="100"/><a:ext cx="2000" cy="1000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
		// A chart whose plot area is filled with a picture only the chart part relates.
		const C = "http://schemas.openxmlformats.org/drawingml/2006/chart"
		const chart =
			'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="Chart 4"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
			'<p:xfrm><a:off x="100000" y="4000000"/><a:ext cx="3000000" cy="2000000"/></p:xfrm>' +
			`<a:graphic><a:graphicData uri="${C}"><c:chart xmlns:c="${C}" r:id="rId16"/></a:graphicData></a:graphic></p:graphicFrame>`
		const chartPart =
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="${C}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${R}">` +
			'<c:chart><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
			'<c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>1</c:v></c:pt></c:numLit></c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart>' +
			'<c:spPr><a:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></c:spPr></c:plotArea></c:chart><c:userShapes r:id="rId2"/></c:chartSpace>'
		// The chart's drawn-on shapes, one a picture only the shapes part relates.
		const userShapes =
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:userShapes xmlns:c="${C}" xmlns:cdr="http://schemas.openxmlformats.org/drawingml/2006/chartDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${R}">` +
			"<cdr:relSizeAnchor><cdr:from><cdr:x>0.1</cdr:x><cdr:y>0.1</cdr:y></cdr:from><cdr:to><cdr:x>0.3</cdr:x><cdr:y>0.3</cdr:y></cdr:to>" +
			'<cdr:pic><cdr:nvPicPr><cdr:cNvPr id="2" name="Stamp 1"/><cdr:cNvPicPr/></cdr:nvPicPr><cdr:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></cdr:blipFill>' +
			'<cdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></cdr:spPr></cdr:pic></cdr:relSizeAnchor></c:userShapes>'
		const options = editDeckOptions()
		const layouts = (options.layouts ?? DEFAULT_LAYOUTS).map((layout, index) =>
			index === 1 ? { ...layout, shapes: layout.shapes + logo + frame + chart } : layout
		)
		const fill = new Uint8Array([...image().bytes, 1])
		const plot = new Uint8Array([...image().bytes, 2])
		const stamp = new Uint8Array([...image().bytes, 3])
		const d = await driveSession(
			buildPptx({
				...options,
				layouts,
				defaults: `${options.defaults ?? ""}<Default Extension="png" ContentType="image/png"/>`,
				parts: {
					...options.parts,
					"ppt/slideLayouts/_rels/slideLayout2.xml.rels": {
						data: rels(
							`<Relationship Id="rId1" Type="${R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
								`<Relationship Id="rId2" Type="${R}/image" Target="../media/logo.png"/>` +
								`<Relationship Id="rId11" Type="${R}/diagramData" Target="../diagrams/data1.xml"/>` +
								`<Relationship Id="rId12" Type="${R}/diagramLayout" Target="../diagrams/layout1.xml"/>` +
								`<Relationship Id="rId13" Type="${R}/diagramQuickStyle" Target="../diagrams/quickStyle1.xml"/>` +
								`<Relationship Id="rId14" Type="${R}/diagramColors" Target="../diagrams/colors1.xml"/>` +
								'<Relationship Id="rId15" Type="http://schemas.microsoft.com/office/2007/relationships/diagramDrawing" Target="../diagrams/drawing1.xml"/>' +
								`<Relationship Id="rId16" Type="${R}/chart" Target="../charts/chart1.xml"/>`
						)
					},
					"ppt/diagrams/data1.xml": {
						data: withCache,
						type: "application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml"
					},
					"ppt/diagrams/_rels/data1.xml.rels": {
						data: rels(
							`<Relationship Id="rId1" Type="${R}/image" Target="../media/fill.png"/>` +
								`<Relationship Id="rId2" Type="${R}/image" Target="../media/logo.png"/>`
						)
					},
					"ppt/diagrams/layout1.xml": {
						data: asset("test-row.xml"),
						type: "application/vnd.openxmlformats-officedocument.drawingml.diagramLayout+xml"
					},
					"ppt/diagrams/quickStyle1.xml": {
						data: asset("test-style-flat.xml"),
						type: "application/vnd.openxmlformats-officedocument.drawingml.diagramStyle+xml"
					},
					"ppt/diagrams/colors1.xml": {
						data: asset("test-colors-accent.xml"),
						type: "application/vnd.openxmlformats-officedocument.drawingml.diagramColors+xml"
					},
					"ppt/diagrams/drawing1.xml": { data: drawing, type: "application/vnd.ms-office.drawingml.diagramDrawing+xml" },
					"ppt/media/logo.png": { data: image().bytes },
					"ppt/charts/chart1.xml": { data: chartPart, type: "application/vnd.openxmlformats-officedocument.drawingml.chart+xml" },
					"ppt/charts/_rels/chart1.xml.rels": {
						data: rels(
							`<Relationship Id="rId1" Type="${R}/image" Target="../media/plot.png"/>` +
								`<Relationship Id="rId2" Type="${R}/chartUserShapes" Target="../drawings/drawing1.xml"/>`
						)
					},
					"ppt/drawings/drawing1.xml": {
						data: userShapes,
						type: "application/vnd.openxmlformats-officedocument.drawingml.chartshapes+xml"
					},
					"ppt/drawings/_rels/drawing1.xml.rels": {
						data: rels(`<Relationship Id="rId1" Type="${R}/image" Target="../media/stamp.png"/>`)
					},
					"ppt/media/fill.png": { data: fill },
					"ppt/media/plot.png": { data: plot },
					"ppt/media/stamp.png": { data: stamp }
				}
			}),
			"pptx"
		)
		const deck = d.session.deck
		const [first, blank] = deck.layouts as [SlideRef, SlideRef]

		await d.command({ family: "slide", kind: "setLayout", slide: deck.slides[3] as SlideRef, layout: first })
		expect(await d.command({ family: "slide", kind: "deleteLayout", layout: blank })).toMatchObject({ ok: true })

		const dropped = await d.save()
		const droppedParts = await partsOf(dropped.bytes as Uint8Array)

		expect(dropped.result).toMatchObject({ kind: "written" })

		for (const gone of [
			"ppt/slideLayouts/slideLayout2.xml",
			"ppt/diagrams/data1.xml",
			"ppt/charts/chart1.xml",
			"ppt/drawings/drawing1.xml",
			"ppt/media/plot.png",
			"ppt/media/stamp.png"
		])
			expect(droppedParts.has(gone)).toBe(false)

		expect(await d.undo()).toMatchObject({ ok: true })
		expect(deck.layouts).toEqual([first, blank])

		const back = await d.save()

		expect(back.result).toMatchObject({ kind: "written" })

		const bytes = back.bytes as Uint8Array
		const parts = await partsOf(bytes)

		expect(text(parts.get(deck.nodes.get(blank)?.part.slice(1) ?? ""))).toContain('name="Diagram 3"')
		expect(parts.get("ppt/media/fill.png")).toEqual(fill)
		expect(parts.get("ppt/media/plot.png")).toEqual(plot)
		expect(parts.get("ppt/media/stamp.png")).toEqual(stamp)
		expect(parts.get("ppt/media/logo.png")).toEqual(image().bytes)
		expect(await danglingReferences(bytes)).toEqual([])
		expect((await openDeck(bytes)).deck.layouts).toHaveLength(2)
	})

	it("an undone delete of a layout an op made restores it from its typed state", async () => {
		const h = await editHarness(editDeck(), EDIT)
		const deck = h.session.deck
		const master = deck.masters[0] as SlideRef

		await h.command({ family: "slide", kind: "addLayout", master, name: "Made" })

		const ref = deck.layouts.at(-1) as SlideRef

		expect(await h.command({ family: "slide", kind: "deleteLayout", layout: ref })).toMatchObject({ ok: true })
		expect(deck.nodes.has(ref)).toBe(false)
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(node(h, ref).name).toBe("Made")
		expect(deck.layouts.at(-1)).toBe(ref)
		h.close()
	})

	it("Insert Placeholder, Title and Footers on a layout, from its render, saved and read back", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const layout = deck.layouts[1] as SlideRef
		const render = async () =>
			(await viewCapability.render(d.context, [layout]))[0] as NonNullable<Awaited<ReturnType<typeof viewCapability.render>>[0]>
		let id = 0
		const fieldId = (): string => `{00000000-0000-0000-0000-00000000000${String(++id)}}`

		// The blank layout: a date placeholder only.
		expect(layoutPlaceholders(await render()).map(placeholder => [placeholder.type, placeholder.idx])).toEqual([["dt", 10]])
		expect(hasTitle(await render())).toBe(false)
		expect(hasFooters(await render())).toBe(true)

		expect(await d.command(insertPlaceholderOp(deck, await render(), "picture"))).toMatchObject({ ok: true })
		expect(await d.command(toggleTitleOp(await render()))).toMatchObject({ ok: true })
		// Footers off (the date goes), then on: all three, at indices no placeholder has.
		for (const op of toggleFootersOps(await render(), fieldId)) expect(await d.command(op)).toMatchObject({ ok: true })
		expect(hasFooters(await render())).toBe(false)
		for (const op of toggleFootersOps(await render(), fieldId)) expect(await d.command(op as DeckOp)).toMatchObject({ ok: true })

		const placeholders = layoutPlaceholders(await render())

		expect(placeholders.map(placeholder => placeholder.type).sort()).toEqual(["dt", "ftr", "pic", "sldNum", "title"])
		expect(new Set(placeholders.map(placeholder => placeholder.idx)).size).toBe(placeholders.length)

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		const xml = text((await partsOf(saved.bytes as Uint8Array)).get("ppt/slideLayouts/slideLayout2.xml"))

		expect(xml).toContain('<p:ph type="pic" idx="13"/>')
		expect(xml).toContain('<p:ph type="title"/>')
		expect(xml).toContain('type="slidenum"')
		expect(await danglingReferences(saved.bytes as Uint8Array)).toEqual([])
	})

	it("Title, Footers and Insert Placeholder on a layout whose placeholders are hidden show them again, never adding a second", async () => {
		const d = await driveSession(editDeck(), "pptx")
		const deck = d.session.deck
		const layout = deck.layouts[1] as SlideRef
		const render = async () =>
			(await viewCapability.render(d.context, [layout]))[0] as NonNullable<Awaited<ReturnType<typeof viewCapability.render>>[0]>
		let id = 0
		const fieldId = (): string => `{00000000-0000-0000-0000-00000000000${String(++id)}}`

		// The blank layout's date placeholder (idx 10) and a title, both hidden in the Selection Pane.
		expect(await d.command(toggleTitleOp(await render()))).toMatchObject({ ok: true })

		const ids = layoutPlaceholders(await render()).map(placeholder => placeholder.id)

		expect(await d.command({ family: "shape", kind: "setHidden", slide: layout, shapes: ids, hidden: true })).toMatchObject({
			ok: true
		})
		expect(hasTitle(await render())).toBe(false)
		expect(hasFooters(await render())).toBe(false)
		expect(layoutPlaceholders(await render()).every(placeholder => placeholder.hidden === true)).toBe(true)

		// Checked: the hidden ones shown again; the footer and slide number made at indices the hidden date does not hold.
		expect(toggleTitleOp(await render())).toMatchObject({ kind: "setHidden", hidden: false })
		expect(await d.command(toggleTitleOp(await render()))).toMatchObject({ ok: true })

		for (const op of toggleFootersOps(await render(), fieldId)) expect(await d.command(op as DeckOp)).toMatchObject({ ok: true })

		const placeholders = layoutPlaceholders(await render())

		expect(placeholders.map(placeholder => placeholder.type).sort()).toEqual(["dt", "ftr", "sldNum", "title"])
		expect(placeholders.some(placeholder => placeholder.hidden === true)).toBe(false)
		expect(new Set(placeholders.map(placeholder => placeholder.idx)).size).toBe(placeholders.length)

		// A hidden placeholder above every shown index: the inserted one takes the next index after it.
		const top = placeholders.reduce((most, placeholder) => (placeholder.idx > most.idx ? placeholder : most))

		expect(await d.command({ family: "shape", kind: "setHidden", slide: layout, shapes: [top.id], hidden: true })).toMatchObject({
			ok: true
		})
		expect(await d.command(insertPlaceholderOp(deck, await render(), "picture"))).toMatchObject({ ok: true })
		expect(layoutPlaceholders(await render()).find(placeholder => placeholder.type === "pic")?.idx).toBe(top.idx + 1)

		// Unchecked: the hidden footer goes with the shown ones.
		for (const op of toggleFootersOps(await render(), fieldId)) expect(await d.command(op as DeckOp)).toMatchObject({ ok: true })
		expect(
			layoutPlaceholders(await render())
				.map(placeholder => placeholder.type)
				.sort()
		).toEqual(["pic", "title"])
	})

	describe("on a layout whose master lacks the placeholders", () => {
		const drive = async (kept: readonly string[]) => {
			const d = await driveSession(editDeck(), "pptx")
			const deck = d.session.deck
			const master = deck.masters[0] as SlideRef
			const layout = deck.layouts[1] as SlideRef
			const run = async (ops: readonly DeckOp[]): Promise<void> => {
				for (const op of ops) expect(await d.command(op)).toMatchObject({ ok: true })
			}
			const render = async (ref: SlideRef = layout) =>
				(await viewCapability.render(d.context, [ref]))[0] as NonNullable<Awaited<ReturnType<typeof viewCapability.render>>[0]>
			const boxes = async (ref: SlideRef = layout) =>
				Object.fromEntries(
					(await render(ref)).layers.flatMap(layer =>
						layer.box?.placeholder === undefined ? [] : [[layer.box.placeholder.type, layer.box.xfrm]]
					)
				)
			const strip = async (): Promise<void> =>
				run([
					{
						family: "shape",
						kind: "delete",
						slide: master,
						shapes: (deck.nodes.get(master)?.shapes ?? []).flatMap(shape =>
							shape.ph === undefined || kept.includes(shape.ph.type) ? [] : [shape.id]
						)
					}
				])

			// The blank layout without its date.
			await run([{ family: "shape", kind: "delete", slide: layout, shapes: layoutPlaceholders(await render()).map(each => each.id) }])

			let id = 0

			return {
				d,
				deck,
				master,
				layout,
				run,
				render,
				boxes,
				strip,
				fieldId: () => `{00000000-0000-0000-0000-00000000000${String(++id)}}`
			}
		}
		const scaled = (size: { cx: number; cy: number }, x: number, y: number, cx: number, cy: number) => ({
			x: Math.round((x * size.cx) / 12_192_000),
			y: Math.round((y * size.cy) / 6_858_000),
			cx: Math.round((cx * size.cx) / 12_192_000),
			cy: Math.round((cy * size.cy) / 6_858_000)
		})

		it("Title and Footers take the default master's boxes and look, at the layout's own indices", async () => {
			const { d, deck, layout, run, render, boxes, strip, fieldId } = await drive([])

			await strip()
			await run([toggleTitleOp(await render(), undefined, deck)])
			await run(toggleFootersOps(await render(), fieldId, undefined, deck))

			expect(await boxes()).toMatchObject({
				title: scaled(deck.size, 838_200, 365_125, 10_515_600, 1_325_563),
				dt: scaled(deck.size, 838_200, 6_356_350, 2_743_200, 365_125),
				ftr: scaled(deck.size, 4_038_600, 6_356_350, 4_114_800, 365_125),
				sldNum: scaled(deck.size, 8_610_600, 6_356_350, 2_743_200, 365_125)
			})
			expect(layoutPlaceholders(await render()).map(each => [each.type, each.idx])).toEqual([
				["title", 0],
				["dt", 10],
				["ftr", 11],
				["sldNum", 12]
			])

			const footer = node(d as never, layout).shapes.find(shape => shape.ph?.type === "ftr")

			expect(footer?.text?.bodyPr.anchor).toBe("ctr")
			expect(footer?.text?.lstStyle?.levels[0]).toEqual({ algn: "ctr", defRPr: { sz: 1200 } })

			// A slide on the layout shows the footer Header & Footer gives it there.
			const slide = deck.slides[3] as SlideRef

			expect(
				await d.command({ family: "slide", kind: "setHeaderFooter", slides: [slide], settings: { footer: "Foot" } })
			).toMatchObject({
				ok: true
			})
			expect((await boxes(slide))["ftr"]).toMatchObject(scaled(deck.size, 4_038_600, 6_356_350, 4_114_800, 365_125))

			const saved = await d.save()
			const xml = text((await partsOf(saved.bytes as Uint8Array)).get("ppt/slideLayouts/slideLayout2.xml"))

			expect(xml.match(/<a:xfrm>/gu)).toHaveLength(4)
		})

		it("only a type the master gives no box gets its own, a hidden master placeholder still giving its", async () => {
			const { d, deck, master, layout, run, render, boxes, strip, fieldId } = await drive(["title", "sldNum"])

			await strip()

			const kept = node(d as never, master).shapes.filter(shape => shape.ph !== undefined)

			await run([{ family: "shape", kind: "setHidden", slide: master, shapes: kept.map(shape => shape.id), hidden: true }])
			await run([toggleTitleOp(await render(), undefined, deck)])
			await run(toggleFootersOps(await render(), fieldId, undefined, deck))

			const own = new Map(node(d as never, layout).shapes.map(shape => [shape.ph?.type, shape]))

			expect([...own].map(([type, shape]) => [type, shape.xfrm !== undefined])).toEqual([
				["title", false],
				["dt", true],
				["ftr", true],
				["sldNum", false]
			])
			expect(own.get("sldNum")?.text?.lstStyle).toBeUndefined()

			const shown = await boxes()

			expect(shown["title"]).toEqual(kept.find(shape => shape.ph?.type === "title")?.xfrm)
			expect(shown["sldNum"]).toEqual(kept.find(shape => shape.ph?.type === "sldNum")?.xfrm)
		})

		it("a hidden placeholder that lost its master's box is shown again in the default one, in one step", async () => {
			const { d, deck, layout, run, render, boxes, strip, fieldId } = await drive([])

			await run([toggleTitleOp(await render(), undefined, deck)])
			await run(toggleFootersOps(await render(), fieldId, undefined, deck))
			expect(node(d as never, layout).shapes.every(shape => shape.xfrm === undefined)).toBe(true)

			const ids = layoutPlaceholders(await render()).map(each => each.id)

			await run([{ family: "shape", kind: "setHidden", slide: layout, shapes: ids, hidden: true }])
			await strip()
			// The delete left the placeholders the boxes they had: as a file has them that lost those.
			await run([{ family: "shape", kind: "setXfrms", slide: layout, xfrms: ids.map(id => ({ id, xfrm: undefined })), exact: true }])

			const footers = toggleFootersOps(await render(), fieldId, undefined, deck)

			expect(footers).toHaveLength(1)
			await run([toggleTitleOp(await render(), undefined, deck)])
			await run(footers)
			expect(await boxes()).toMatchObject({
				title: scaled(deck.size, 838_200, 365_125, 10_515_600, 1_325_563),
				dt: scaled(deck.size, 838_200, 6_356_350, 2_743_200, 365_125),
				ftr: scaled(deck.size, 4_038_600, 6_356_350, 4_114_800, 365_125),
				sldNum: scaled(deck.size, 8_610_600, 6_356_350, 2_743_200, 365_125)
			})
		})
	})

	it("names a copy and a new layout as PowerPoint does", () => {
		expect(copyLayoutName("Title Slide", ["Title Slide", "1_Title Slide"])).toBe("2_Title Slide")
		expect(newLayoutName("Custom Layout", ["Blank"])).toBe("Custom Layout")
		expect(newLayoutName("Custom Layout", ["Custom Layout"])).toBe("1_Custom Layout")
	})
})
