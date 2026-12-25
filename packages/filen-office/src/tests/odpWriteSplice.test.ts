import { describe, expect, it, vi } from "vitest"
import { effectPreset } from "../core/anim/presets/effects/index"
import { insertShapeOp } from "../core/presentation/edit/commands/insert"
import { addEffectsOp } from "../core/presentation/edit/commands/timing"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { review } from "../dom/presentation/engine/review"
import { odpBytes, plainText } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { changes, entriesOf, ODP_DECK, odpDeck, openOdpDeck, saveDeck, shapeNamed, slideAt, text, touched } from "./odpWriteFixtures"
import { DEFAULTS, savedOdpShow } from "./showSettingsFixtures"

const EMU_PER_CM = 360_000

// Every stream the content prologue is read from.
const prologues = vi.hoisted(() => ({ read: [] as Uint8Array[] }))

vi.mock(import("../core/odf/index"), async importOriginal => {
	const actual = await importOriginal()

	return {
		...actual,
		readContentPrologue: bytes => {
			prologues.read.push(bytes)

			return actual.readContentPrologue(bytes)
		}
	}
})

describe("ODP splice writer", () => {
	it("answers unchanged for a deck opened and saved with nothing edited", async () => {
		const opened = await openOdpDeck(odpDeck())

		expect((await saveDeck(opened, { empty: true, parts: new Map(), presentation: new Set() })).outcome.kind).toBe("unchanged")
		// A history that went somewhere and came back touches no slide.
		expect((await saveDeck(opened)).outcome.kind).toBe("unchanged")
	})

	it("answers unchanged for an edit undone (the slide was touched, nothing differs from its source)", async () => {
		const opened = await openOdpDeck(odpDeck())
		const slide = touched(slideAt(opened, 0))
		const title = shapeNamed(slide, "Title")
		const before = title.xfrm

		if (before === undefined) throw new Error("no box")

		title.xfrm = { ...before, x: before.x + 1000 }
		title.xfrm = before

		expect((await saveDeck(opened)).outcome.kind).toBe("unchanged")
	})

	it("moves a frame by its svg:x and svg:y alone and copies every other entry and page", async () => {
		const opened = await openOdpDeck(odpDeck())
		const slide = touched(slideAt(opened, 0))
		const title = shapeNamed(slide, "Title")

		title.xfrm = { ...(title.xfrm as NonNullable<ShapeNode["xfrm"]>), x: 3 * EMU_PER_CM, y: 2 * EMU_PER_CM }

		const saved = await saveDeck(opened)

		expect(saved.outcome.kind).toBe("written")

		const before = await entriesOf(opened.bytes)
		const after = await entriesOf(saved.bytes)

		for (const [name, bytes] of before) if (name !== "content.xml") expect(after.get(name), name).toEqual(bytes)

		const content = text(after.get("content.xml"))
		const source = text(before.get("content.xml"))

		expect(content).toContain('svg:x="3cm" svg:y="2cm"')
		// Only the title's start tag changed (and it says it was placed by the user).
		expect(content.replace(/<draw:frame draw:name="Title"[^>]*>/u, "")).toBe(source.replace(/<draw:frame draw:name="Title"[^>]*>/u, ""))

		const reopened = await openOdpDeck(saved.bytes)

		expect(shapeNamed(slideAt(reopened, 0), "Title").xfrm).toMatchObject({ x: 3 * EMU_PER_CM, y: 2 * EMU_PER_CM })
		expect((await saveDeck(reopened)).outcome.kind).toBe("unchanged")
	})

	it("turns a shape with draw:transform and reads it back at the same box and angle", async () => {
		const opened = await openOdpDeck(odpDeck())
		const slide = touched(slideAt(opened, 0))
		const box = shapeNamed(slide, "Box")
		const xfrm = box.xfrm as NonNullable<ShapeNode["xfrm"]>

		box.xfrm = { ...xfrm, rot: 30 * 60_000 }

		const saved = await saveDeck(opened)

		expect(saved.outcome.kind).toBe("written")

		const read = shapeNamed(slideAt(await openOdpDeck(saved.bytes), 0), "Box").xfrm

		expect(read?.rot).toBe(30 * 60_000)
		expect(Math.abs((read?.x ?? 0) - xfrm.x)).toBeLessThanOrEqual(2)
		expect(Math.abs((read?.cy ?? 0) - xfrm.cy)).toBeLessThanOrEqual(2)
	})

	it("moves a group by writing its members where the group puts them", async () => {
		const opened = await openOdpDeck(odpDeck())
		const slide = touched(slideAt(opened, 0))
		const group = shapeNamed(slide, "Group")
		const xfrm = group.xfrm as NonNullable<ShapeNode["xfrm"]>

		group.xfrm = { ...xfrm, x: xfrm.x + EMU_PER_CM, y: xfrm.y - EMU_PER_CM }

		const saved = await saveDeck(opened)

		expect(saved.outcome.kind).toBe("written")

		const reopened = shapeNamed(slideAt(await openOdpDeck(saved.bytes), 0), "Group")

		expect(reopened.children?.map(child => child.xfrm?.x)).toEqual([11 * EMU_PER_CM, 14 * EMU_PER_CM])
		expect(reopened.children?.map(child => child.xfrm?.y)).toEqual([14 * EMU_PER_CM, 14 * EMU_PER_CM])
	})

	it("writes edited text with its paragraph and span styles, keeping the shape's other children", async () => {
		const opened = await openOdpDeck(odpDeck())
		const slide = touched(slideAt(opened, 0))
		const box = shapeNamed(slide, "Box")
		const paragraph = box.text?.paragraphs[0]

		if (box.text === undefined || paragraph === undefined) throw new Error("no text")

		box.text = {
			...box.text,
			paragraphs: [
				{
					...paragraph,
					runs: [
						{ kind: "r", text: "Typed  text ", rPr: {} },
						{ kind: "r", text: "italic", rPr: { i: true, sz: 1800 } }
					]
				}
			]
		}

		const saved = await saveDeck(opened)

		expect(saved.outcome.kind).toBe("written")

		const content = text((await entriesOf(saved.bytes)).get("content.xml"))

		expect(content).toContain("<svg:title>A box</svg:title>")
		expect(content).toContain("draw:enhanced-path")
		expect(content).toMatch(/Typed <text:s\/>text <text:span text:style-name="T\d+">italic<\/text:span>/u)

		const read = shapeNamed(slideAt(await openOdpDeck(saved.bytes), 0), "Box")

		expect(plainText(read)).toBe("Typed  text italic")
		expect(read.text?.paragraphs[0]?.runs[1]).toMatchObject({ text: "italic", rPr: { i: true, sz: 1800 } })
	})

	it("changes a fill through a patched copy of the shape's own style", async () => {
		const opened = await openOdpDeck(odpDeck())
		const slide = touched(slideAt(opened, 0))
		const box = shapeNamed(slide, "Box")

		box.props = { ...box.props, fill: { kind: "solid", color: { kind: "srgb", rgb: "00FF00" } } }

		const saved = await saveDeck(opened)

		expect(saved.outcome.kind).toBe("written")

		const content = text((await entriesOf(saved.bytes)).get("content.xml"))
		const style = /<style:style style:family="graphic" style:name="(gr\d+)"|<style:style style:name="(gr\d+)" style:family="graphic"/u

		expect(content).toMatch(style)
		// The copy keeps what the source style said beside the fill (its line).
		expect(content).toMatch(/draw:fill-color="#00ff00"[^>]*draw:stroke="none"|draw:stroke="none"[^>]*draw:fill-color="#00ff00"/u)
		// The rectangle and ellipse still name the source style, which stays.
		expect(content).toContain('draw:style-name="gr1"')
		expect(shapeNamed(slideAt(await openOdpDeck(saved.bytes), 0), "Box").props?.fill).toEqual({
			kind: "solid",
			color: { kind: "srgb", rgb: "00FF00" }
		})
	})

	it("parses the source content.xml's prologue once per save", async () => {
		const opened = await openOdpDeck(odpDeck())

		touched(slideAt(opened, 0))
		shapeNamed(slideAt(opened, 0), "Title").name = "Renamed"
		opened.deck.show = { ...DEFAULTS, loop: true }
		prologues.read.length = 0

		const saved = await saveDeck(opened, changes("show"))

		expect(saved.outcome.kind).toBe("written")
		expect(prologues.read.filter(bytes => bytes === opened.parts.content.bytes)).toHaveLength(1)
	})

	it("keeps the pages it did not touch byte for byte", async () => {
		const opened = await openOdpDeck(odpDeck())
		const slide = touched(slideAt(opened, 2))

		shapeNamed(slide, "Title3").name = "Renamed"

		const saved = await saveDeck(opened)
		const before = text((await entriesOf(opened.bytes)).get("content.xml"))
		const after = text((await entriesOf(saved.bytes)).get("content.xml"))
		const pageOf = (content: string, name: string): string =>
			new RegExp(`<draw:page draw:name="${name}".*?</draw:page>`, "su").exec(content)?.[0] ?? ""

		expect(pageOf(after, "Intro")).toBe(pageOf(before, "Intro"))
		expect(pageOf(after, "Middle")).toBe(pageOf(before, "Middle"))
		expect(pageOf(after, "End")).toContain('draw:name="Renamed"')
	})

	it("refuses a page background an ODP source save cannot hold instead of dropping it", async () => {
		const opened = await openOdpDeck(odpDeck())
		const slide = touched(slideAt(opened, 0))

		slide.background = {
			kind: "fill",
			fill: { kind: "gradient", stops: [], angle: 0 }
		} as unknown as NonNullable<typeof slide.background>

		const saved = await saveDeck(opened)

		expect(saved.outcome).toMatchObject({ kind: "refused", reason: "unsupported" })
	})

	it("writes new settings before office:presentation ends when the last 4 KiB start inside a character", async () => {
		const bare = ODP_DECK.body.replace(/<presentation:settings.*<\/presentation:settings>/u, "")
		let cases = 0

		for (const [character, width] of [
			["é", 2],
			["中", 3],
			["😀", 4]
		] as const) {
			for (let pad = 0; pad < width; pad++) {
				const fixture = { ...ODP_DECK, body: bare.replace("The end", `The end ${character.repeat(2000)}${"x".repeat(pad)}`) }
				const bytes = odpBytes(fixture)
				const content = (await entriesOf(bytes)).get("content.xml") ?? new Uint8Array(0)
				const window = content[content.length - 4096] ?? 0

				// Only a window that starts on a continuation byte.
				if ((window & 0xc0) !== 0x80) continue

				cases++

				const saved = await savedOdpShow(bytes, { ...DEFAULTS, loop: true })

				expect(saved.show.loop).toBe(true)
				expect(text((await entriesOf(saved.bytes)).get("content.xml"))).toMatch(
					/<presentation:settings presentation:endless="true"><\/presentation:settings><\/office:presentation><\/office:body><\/office:document-content>$/u
				)
			}
		}

		// Every continuation byte of each width: one for é, two for 中, three for 😀.
		expect(cases).toBe(6)
	})

	it("refuses a view-only deck", async () => {
		const opened = await openOdpDeck(odpDeck())

		opened.deck.gate.push("signed")

		expect((await saveDeck(opened, changes())).outcome).toMatchObject({ kind: "refused", reason: "viewOnly" })
	})
})

describe("ODP splice writer: a page the source closes on its own start tag", () => {
	const OTHER = '<draw:page draw:name="Other" draw:master-page-name="M"/>'
	const body = `<draw:page draw:name="Blank" draw:master-page-name="M"/>${OTHER}`

	async function edited(ops: readonly ((slide: SlideNode, d: Awaited<ReturnType<typeof driveSession>>) => DeckOp | undefined)[]) {
		const d = await driveSession(odpBytes({ body }))
		const ref = d.session.deck.slides[0] as SlideRef

		await review(d.context, ref)

		for (const op of ops) {
			const made = op(d.session.deck.nodes.get(ref) as SlideNode, d)

			if (made === undefined) throw new Error("no op")

			expect(await d.command(made)).toMatchObject({ ok: true })
		}

		const saved = await d.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		const content = text((await entriesOf(saved.bytes as Uint8Array)).get("content.xml"))
		const reopened = await driveSession(saved.bytes as Uint8Array)
		const again = reopened.session.deck.slides[0] as SlideRef
		const { comments } = await review(reopened.context, again)

		expect(content).toContain(OTHER)

		return { d, content, comments, node: reopened.session.deck.nodes.get(again) as SlideNode, deck: reopened.session.deck }
	}

	const comment = (slide: SlideNode): DeckOp => ({
		family: "comment",
		kind: "add",
		slide: slide.ref,
		comment: { id: "odf:new", author: "", text: "Look", created: "2026-10-28T08:00:00.000Z" },
		authorName: "Eve"
	})
	const hide = (slide: SlideNode): DeckOp => ({ family: "slide", kind: "hide", slides: [slide.ref], hidden: true })
	const shape = (slide: SlideNode, d: Awaited<ReturnType<typeof driveSession>>): DeckOp | undefined =>
		insertShapeOp(d.session.deck, slide.ref, "ellipse", 900)
	const own = (node: SlideNode): ShapeNode[] => node.shapes.filter(each => each.synthetic !== true)

	it("writes a comment added to it, with and without a change of the page's attributes", async () => {
		expect((await edited([comment])).comments.map(each => each.text)).toEqual(["Look"])

		const both = await edited([hide, comment])

		expect(both.comments.map(each => each.text)).toEqual(["Look"])
		expect(both.node.hidden).toBe(true)
	})

	it("writes a shape inserted into it, its effect and its notes, and the undo of them", async () => {
		const { d, node, deck } = await edited([
			shape,
			slide =>
				addEffectsOp(slide.ref, [], [{ id: own(slide)[0]?.id ?? 0 }], { preset: effectPreset("entr", 10) as never, aspect: 4 / 3 }),
			slide => ({
				family: "notes",
				kind: "setNotes",
				slide: slide.ref,
				body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Said", rPr: {} }] }] } as never
			})
		])

		expect(own(node)).toHaveLength(1)
		expect(node.timing).toBeDefined()
		expect(node.notes === undefined ? [] : deck.nodes.get(node.notes)?.shapes.map(plainText)).toContain("Said")

		for (let k = 0; k < 3; k++) expect(await d.undo()).toMatchObject({ ok: true })

		const undone = await d.save()

		expect(undone.result).toMatchObject({ kind: "written" })
		expect(own(slideAt(await openOdpDeck(undone.bytes as Uint8Array), 0))).toEqual([])
	})

	it("writes a copy of it holding a new shape", async () => {
		const { deck, node } = await edited([shape, slide => ({ family: "slide", kind: "duplicate", slide: slide.ref })])

		expect(deck.slides).toHaveLength(3)
		expect(own(node)).toHaveLength(1)
	})

	it("keeps it closed on its start tag when only its attributes change", async () => {
		expect((await edited([hide])).content).toMatch(/<draw:page draw:name="Blank"[^>]*\/><draw:page draw:name="Other"/u)
	})
})
