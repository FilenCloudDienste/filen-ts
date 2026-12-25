import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { SlideNode, SlideRef } from "../core/presentation/model"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { partsOf, rebaseSession, text } from "./pptxWriteFixtures"
import { editHarness } from "./presentationEditFixtures"

// A slide's first parse whose reads of the file cross a save's commit: the slide is published on the file the session
// reads from by then, never with refs into the file before.

const DIAGRAM = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
const TYPE = "application/vnd.openxmlformats-officedocument.drawingml.diagram"
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const DATA = "ppt/diagrams/data1.xml"
const SCENE = '<a:scene3d><a:camera prst="perspectiveFront"/><a:lightRig rig="threePt" dir="t"/></a:scene3d>'
const FRAME = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Diagram 8"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="1" y="1"/><a:ext cx="3000000" cy="3000000"/></p:xfrm><a:graphic><a:graphicData uri="${DIAGRAM}"><dgm:relIds xmlns:dgm="${DIAGRAM}" r:dm="rId5" r:lo="rId6" r:qs="rId7" r:cs="rId8"/></a:graphicData></a:graphic></p:graphicFrame>`

const box = (id: number, content: string): string =>
	sp(id, `TextBox ${String(id)}`, undefined, xfrm(100_000, 100_000, 3_000_000, 500_000) + SCENE, body(para(content)))

function diagramDeck(): Uint8Array {
	return buildPptx({
		slides: [
			{ shapes: box(2, "one") },
			{
				// Two shapes of one id: the second is numbered anew on read.
				shapes: box(2, "two") + box(3, "three") + box(3, "four") + FRAME,
				rels: [
					["rId5", "diagramData", "../diagrams/data1.xml"],
					["rId6", "diagramLayout", "../diagrams/layout1.xml"],
					["rId7", "diagramQuickStyle", "../diagrams/quickStyle1.xml"],
					["rId8", "diagramColors", "../diagrams/colors1.xml"]
				]
			}
		],
		parts: {
			[DATA]: {
				data: `${XML}<dgm:dataModel xmlns:dgm="${DIAGRAM}"><dgm:ptLst><dgm:pt modelId="1" type="doc"/></dgm:ptLst><dgm:cxnLst/><dgm:bg/><dgm:whole/></dgm:dataModel>`,
				type: `${TYPE}Data+xml`
			},
			"ppt/diagrams/layout1.xml": { data: `${XML}<dgm:layoutDef xmlns:dgm="${DIAGRAM}"/>`, type: `${TYPE}Layout+xml` },
			"ppt/diagrams/quickStyle1.xml": { data: `${XML}<dgm:styleDef xmlns:dgm="${DIAGRAM}"/>`, type: `${TYPE}Style+xml` },
			"ppt/diagrams/colors1.xml": { data: `${XML}<dgm:colorsDef xmlns:dgm="${DIAGRAM}"/>`, type: `${TYPE}Colors+xml` }
		}
	})
}

// The first read of `offset` in `source` held until release(); `after`: held once its bytes were taken.
function parkRead(source: object, offset: number, after = false): { readonly reached: Promise<void>; readonly release: () => void } {
	const reads = source as { read: (offset: number, length: number) => Promise<Uint8Array> }
	const read = reads.read.bind(reads)
	const reached = Promise.withResolvers<void>()
	const released = Promise.withResolvers<void>()
	let first = true

	reads.read = async (at, length) => {
		if (!first || offset < at || offset >= at + length) return read(at, length)

		first = false

		const bytes = after ? await read(at, length) : undefined

		reached.resolve()
		await released.promise

		return bytes ?? read(at, length)
	}

	return { reached: reached.promise, release: released.resolve }
}

const epochs = (node: SlideNode | undefined): (number | undefined)[] =>
	[node, ...(node?.shapes ?? [])].map(each => (each?.src?.format === "pptx" ? each.src.epoch : undefined))

describe("a slide parsed across a save's commit", () => {
	it("is read on the saved file: its shapes edit and delete, and the next save keeps what the model does not hold", async () => {
		const d = await driveSession(diagramDeck(), "pptx")
		const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]
		const parts = pptxParts(d.session.deck)

		if (parts === undefined) throw new Error("no parts")

		const move = (slide: SlideRef, x: number) =>
			d.command({
				family: "shape",
				kind: "setXfrm",
				target: { slide, id: 2 },
				xfrm: { x, y: 100_000, cx: 3_000_000, cy: 500_000, rot: 0, flipH: false, flipV: false }
			})

		expect((await move(first, 200_000)).ok).toBe(true)

		const held = parkRead(d.session.package.source, parts.opc.entry(DATA)?.localHeaderOffset ?? -1)
		const parsing = parts.slide(second)

		await held.reached

		const begun = await d.begin()

		// The read goes on while the save holds the file: it waits for the commit.
		held.release()
		await begun.commit()

		const node = await parsing

		expect(parts.epoch).toBe(1)
		expect(d.session.deck.nodes.get(second)).toBe(node)
		expect(epochs(node)).toEqual([1, 1, 1, 1, 1])
		// Counted once, however often the part was read.
		expect(parts.reassignedIds).toBe(1)

		const counted = parts.tally.characters

		parts.tally.release(second)

		const without = parts.tally.characters
		const alone = await driveSession(begun.bytes as Uint8Array, "pptx")
		const fresh = pptxParts(alone.session.deck)
		const before = fresh?.tally.characters ?? 0

		await fresh?.slide(alone.session.deck.slides[1] as SlideRef)
		expect(counted - without).toBe((fresh?.tally.characters ?? 0) - before)

		expect((await move(second, 300_000)).ok).toBe(true)
		expect((await d.command({ family: "shape", kind: "delete", slide: second, shapes: [3] })).ok).toBe(true)

		const next = await d.save()

		expect(next.result.kind).toBe("written")

		const saved = text((await partsOf(next.bytes as Uint8Array)).get("ppt/slides/slide2.xml"))

		expect(saved.split(SCENE)).toHaveLength(3)
		expect(saved).toContain('<a:off x="300000" y="100000"/>')
	})

	it("is read from the saved part when the save rewrote it", async () => {
		const deck = diagramDeck()
		const h = await editHarness(deck)
		const second = h.session.deck.slides[1] as SlideRef
		const parts = pptxParts(h.session.deck)

		if (parts === undefined) throw new Error("no parts")

		const files = unzipSync(deck)

		files["ppt/slides/slide2.xml"] = strToU8(
			strFromU8(files["ppt/slides/slide2.xml"] ?? new Uint8Array()).replace("<p:sp>", `${box(12, "new")}<p:sp>`)
		)

		const entry = parts.opc.entry("ppt/slides/slide2.xml")
		// The part's data, past its local header: read whole before the rebase, parsed after it.
		const held = parkRead(h.session.package.source, (entry?.localHeaderOffset ?? 0) + 30 + "ppt/slides/slide2.xml".length, true)
		const parsing = parts.slide(second)

		await held.reached
		await rebaseSession(h, deck, zipSync(files))
		held.release()

		const node = await parsing
		const document = parts.document(node.part)

		expect(node.shapes[0]?.name).toBe("TextBox 12")
		expect(epochs(node)).toEqual([1, 1, 1, 1, 1, 1])
		expect(node.shapes.map(shape => (shape.src?.format === "pptx" ? document?.name(shape.src.node) : undefined))).toEqual([
			"p:sp",
			"p:sp",
			"p:sp",
			"p:sp",
			"p:graphicFrame"
		])
		expect(document?.textContent(document.documentElement())).toContain("new")
	})

	it("is not found when the save removed its part, and counts nothing", async () => {
		const deck = diagramDeck()
		const h = await editHarness(deck)
		const second = h.session.deck.slides[1] as SlideRef
		const parts = pptxParts(h.session.deck)

		if (parts === undefined) throw new Error("no parts")

		const files = unzipSync(deck)

		delete files["ppt/slides/slide2.xml"]

		const characters = parts.tally.characters
		const held = parkRead(h.session.package.source, parts.opc.entry(DATA)?.localHeaderOffset ?? -1)
		const parsing = parts.slide(second)

		await held.reached
		await rebaseSession(h, deck, zipSync(files))
		held.release()

		await expect(parsing).rejects.toMatchObject({ reason: "notFound" })
		expect(h.session.deck.nodes.has(second)).toBe(false)
		expect(parts.reassignedIds).toBe(0)
		expect(parts.tally.characters).toBe(characters)
	})
})
