import { describe, expect, it } from "vitest"
import { applyOp, opTouches } from "../core/presentation/edit/apply"
import { GUIDE_POS_EMU, MAX_SLIDE_GUIDES } from "../core/presentation/edit/apply/presentation"
import type { DeckOp } from "../core/presentation/edit/ops"
import { DEFAULT_SLIDE_GRID, slideViewAids, type SlideViewAids } from "../core/presentation/model"
import { memorySink } from "../core/opc/index"
import { freshPptx } from "../core/pptx/write/fresh"
import { SnapTargets, centredGuide, draggedGuides, gridStepPx, guidePosition } from "../react/presentation/edit/guides"
import { odpBytes } from "./odpFixtures"
import { ODP_DECK, openOdpDeck } from "./odpWriteFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { openDeck, partsOf, saveEdits, text } from "./pptxWriteFixtures"
import { editHarness } from "./presentationEditFixtures"
import { context } from "./showSettingsFixtures"

// The slide view's grid and drawing guides: read from viewProps.xml (p:guide@pos in eighths of a point, orient vert
// by default), replaced by
// the setViewAids op (checked, undone, sent to the page), written back by the splice save with the smallest edit, a
// viewProps part made for a deck without one, and the guides drags snap to.

const VIEW_PROPS_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"
const VIEW_PR_OPEN =
	'<p:viewPr xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" lastView="sldView">'
const NORMAL_VIEW = '<p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr>'
const SLIDE_VIEW =
	'<p:slideViewPr><p:cSldViewPr snapToGrid="0" showGuides="1"><p:cViewPr varScale="1"><p:scale><a:sx n="110" d="100"/><a:sy n="110" d="100"/></p:scale><p:origin x="72" y="48"/></p:cViewPr><p:guideLst><p:guide orient="horz" pos="2160"/><p:guide pos="2880"/></p:guideLst></p:cSldViewPr></p:slideViewPr>'

function deckBytes(viewPr: string | undefined): Uint8Array {
	return buildPptx({
		slides: [1, 2].map(n => ({ shapes: sp(2, "Title 1", 'type="title"', "", body(para(`Slide ${String(n)}`))) })),
		...(viewPr === undefined
			? {}
			: {
					presentationRels: [["rId71", "viewProps", "viewProps.xml"]] as const,
					parts: { "ppt/viewProps.xml": { data: viewPr, type: VIEW_PROPS_TYPE } }
				})
	})
}

function setAids(aids: SlideViewAids): DeckOp {
	return { family: "presentation", kind: "setViewAids", aids }
}

const SOURCE = `${VIEW_PR_OPEN}${NORMAL_VIEW}${SLIDE_VIEW}<p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`

describe("drawing guides read", () => {
	it("reads p:guideLst in eighths of a point, orient vert by default, and showGuides", async () => {
		const { deck } = await openDeck(deckBytes(SOURCE))

		expect(deck.guides).toEqual([
			{ axis: "y", at: 2160 * GUIDE_POS_EMU },
			{ axis: "x", at: 2880 * GUIDE_POS_EMU }
		])
		expect(deck.showGuides).toBe(true)
		expect(deck.grid).toEqual({ cx: 76_200, cy: 76_200, snap: false })
		// A centred guide on the default 10 × 7.5 in slide.
		expect(deck.guides?.[0]?.at).toBe(deck.size.cy / 2)
	})

	it("is no guides, hidden, with the default grid in a deck without viewProps", async () => {
		const { deck } = await openDeck(deckBytes(undefined))

		expect(slideViewAids(deck)).toEqual({ grid: DEFAULT_SLIDE_GRID, guides: [], showGuides: false })
	})
})

describe("setViewAids op", () => {
	it("replaces the aids, touches them, and its inverse puts them back", async () => {
		const { deck } = await openDeck(deckBytes(SOURCE))
		const before = slideViewAids(deck)
		const next: SlideViewAids = {
			grid: { cx: 91_440, cy: 91_440, snap: true },
			guides: [{ axis: "x", at: 1_000 * GUIDE_POS_EMU }],
			showGuides: false
		}
		const result = applyOp(deck, setAids(next), context)

		if (result.kind !== "applied") throw new Error(`refused: ${result.reason}`)

		expect(slideViewAids(deck)).toEqual(next)
		expect(opTouches(setAids(next))).toEqual([{ kind: "presentation", what: "viewAids" }])

		for (const back of result.inverse.ops) expect(applyOp(deck, back, context)).toMatchObject({ kind: "applied" })

		expect(slideViewAids(deck)).toEqual(before)
	})

	it("refuses aids the deck cannot hold, and any in an ODP deck", async () => {
		const { deck } = await openDeck(deckBytes(SOURCE))
		const before = slideViewAids(deck)
		const base: SlideViewAids = { grid: DEFAULT_SLIDE_GRID, guides: [], showGuides: true }
		const cases: [SlideViewAids, string][] = [
			[{ ...base, grid: { cx: 0, cy: 76_200, snap: true } }, "malformed"],
			[{ ...base, grid: { cx: 76_200.5, cy: 76_200, snap: true } }, "malformed"],
			[{ ...base, grid: { cx: 76_200, cy: 60_000_000, snap: true } }, "malformed"],
			[{ ...base, guides: [{ axis: "z" as "x", at: 0 }] }, "malformed"],
			[{ ...base, guides: [{ axis: "x", at: Number.NaN }] }, "malformed"],
			[{ ...base, guides: Array.from({ length: 300 }, () => ({ axis: "x" as const, at: 0 })) }, "tooLarge"]
		]

		for (const [aids, reason] of cases) {
			expect(applyOp(deck, setAids(aids), context)).toMatchObject({ kind: "refused", reason })
			expect(slideViewAids(deck)).toEqual(before)
		}

		const odp = (await openOdpDeck(odpBytes(ODP_DECK))).deck

		expect(applyOp(odp, setAids(base), context)).toMatchObject({ kind: "refused", reason: "unsupported" })
	})

	it("sends the page the new aids with the change", async () => {
		const harness = await editHarness(deckBytes(SOURCE))
		const next: SlideViewAids = { grid: { cx: 91_440, cy: 91_440, snap: true }, guides: [], showGuides: false }

		expect(await harness.command(setAids(next))).toMatchObject({ ok: true })

		const changed = harness.events.findLast(event => event.type === "changed")

		expect(changed).toMatchObject({ info: next })
		harness.close()
	})
})

describe("drawing guides saved", () => {
	it("edits only the grid, the flags and the guide list, keeping the zoom, panes and the rest", async () => {
		const harness = await editHarness(deckBytes(SOURCE))
		const next: SlideViewAids = {
			grid: { cx: 182_880, cy: 182_880, snap: true },
			guides: [
				{ axis: "x", at: 100 * GUIDE_POS_EMU },
				{ axis: "y", at: 200 * GUIDE_POS_EMU }
			],
			showGuides: false
		}

		expect(await harness.command(setAids(next))).toMatchObject({ ok: true })

		const saved = await saveEdits(harness, 1)
		const view = text((await partsOf(saved)).get("ppt/viewProps.xml"))

		expect(view).toContain(NORMAL_VIEW)
		expect(view).toContain(
			'<p:cViewPr varScale="1"><p:scale><a:sx n="110" d="100"/><a:sy n="110" d="100"/></p:scale><p:origin x="72" y="48"/></p:cViewPr>'
		)
		expect(view).toContain('<p:guideLst><p:guide pos="100"/><p:guide orient="horz" pos="200"/></p:guideLst>')
		expect(view).toContain('<p:gridSpacing cx="182880" cy="182880"/>')
		expect(view).toContain('snapToGrid="1"')
		expect(view).toContain('showGuides="0"')
		expect(slideViewAids((await openDeck(saved)).deck)).toEqual(next)
		harness.close()
	})

	it("removes the guide list when no guide is left", async () => {
		const harness = await editHarness(deckBytes(SOURCE))

		expect(
			await harness.command(setAids({ grid: { cx: 76_200, cy: 76_200, snap: false }, guides: [], showGuides: true }))
		).toMatchObject({
			ok: true
		})

		const view = text((await partsOf(await saveEdits(harness, 1))).get("ppt/viewProps.xml"))

		expect(view).not.toContain("guideLst")
		expect(view).toContain('<p:gridSpacing cx="76200" cy="76200"/>')
		harness.close()
	})

	it("makes a viewProps part for a deck without one, read back as set", async () => {
		const harness = await editHarness(deckBytes(undefined))
		const next: SlideViewAids = {
			grid: { cx: 91_440, cy: 91_440, snap: false },
			guides: [{ axis: "y", at: 2160 * GUIDE_POS_EMU }],
			showGuides: true
		}

		expect(await harness.command(setAids(next))).toMatchObject({ ok: true })

		const saved = await saveEdits(harness, 1)
		const parts = await partsOf(saved)

		expect(text(parts.get("ppt/_rels/presentation.xml.rels"))).toContain("viewProps.xml")
		expect(text(parts.get("[Content_Types].xml"))).toContain("presentationml.viewProps+xml")
		expect(slideViewAids((await openDeck(saved)).deck)).toEqual(next)
		harness.close()
	})

	it("leaves viewProps untouched when the aids are set back to what the file had", async () => {
		const harness = await editHarness(deckBytes(SOURCE))
		const before = slideViewAids(harness.session.deck)

		expect(await harness.command(setAids({ ...before, showGuides: false }))).toMatchObject({ ok: true })
		expect(await harness.command(setAids(before))).toMatchObject({ ok: true })

		// Nothing to write: the package is the source's.
		await expect(saveEdits(harness, 2)).rejects.toThrow("unchanged")
		harness.close()
	})
})

describe("drawing guides rewritten", () => {
	it("writes the deck's aids, not the source's, into a fresh package's viewProps", async () => {
		const opened = await openDeck(deckBytes(SOURCE))
		const next: SlideViewAids = {
			grid: { cx: 91_440, cy: 91_440, snap: true },
			guides: [{ axis: "y", at: 300 * GUIDE_POS_EMU }],
			showGuides: true
		}

		expect(applyOp(opened.deck, setAids(next), context)).toMatchObject({ kind: "applied" })

		const sink = memorySink()
		const outcome = await freshPptx(opened.deck, opened.source, sink, {})

		if (outcome.kind !== "written") throw new Error(`fresh: ${outcome.kind}`)

		const rewritten = sink.bytes()

		expect(text((await partsOf(rewritten)).get("ppt/viewProps.xml"))).toContain(NORMAL_VIEW)
		expect(slideViewAids((await openDeck(rewritten)).deck)).toEqual(next)
	})
})

describe("guides past the most a deck reads", () => {
	const count = MAX_SLIDE_GUIDES + 4
	const many = `${VIEW_PR_OPEN}<p:slideViewPr><p:cSldViewPr><p:cViewPr><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale><p:origin x="0" y="0"/></p:cViewPr><p:guideLst>${Array.from({ length: count }, (_, k) => `<p:guide pos="${String(k)}"/>`).join("")}</p:guideLst></p:cSldViewPr></p:slideViewPr></p:viewPr>`
	const positions = (view: string): number[] =>
		Array.from(view.matchAll(/<p:guide(?: orient="horz")? pos="(\d+)"\/>/gu), match => Number(match[1]))

	it("keeps them through a full rewrite that leaves the guides alone", async () => {
		const opened = await openDeck(deckBytes(many))

		expect(opened.deck.guides).toHaveLength(MAX_SLIDE_GUIDES)

		const sink = memorySink()
		const outcome = await freshPptx(opened.deck, opened.source, sink, {})

		if (outcome.kind !== "written") throw new Error(`fresh: ${outcome.kind}`)

		expect(positions(text((await partsOf(sink.bytes())).get("ppt/viewProps.xml")))).toEqual(Array.from({ length: count }, (_, k) => k))
	})

	it("keeps them after the deck's own when the guides read are edited", async () => {
		const harness = await editHarness(deckBytes(many))
		const before = slideViewAids(harness.session.deck)
		const guides = [...before.guides.slice(1), { axis: "y" as const, at: 999 * GUIDE_POS_EMU }]

		expect(await harness.command(setAids({ ...before, guides }))).toMatchObject({ ok: true })

		const view = text((await partsOf(await saveEdits(harness, 1))).get("ppt/viewProps.xml"))

		expect(positions(view)).toEqual([
			...Array.from({ length: MAX_SLIDE_GUIDES - 1 }, (_, k) => k + 1),
			999,
			...Array.from({ length: count - MAX_SLIDE_GUIDES }, (_, k) => MAX_SLIDE_GUIDES + k)
		])
		expect(view).toContain('<p:guide orient="horz" pos="999"/>')
		harness.close()
	})
})

describe("drawing guides on the canvas", () => {
	const size = { cx: 9_144_000, cy: 6_858_000 }

	it("snaps a dragged box to a guide shown, as to the slide's own lines", () => {
		const guide = 1_000_000
		const targets = new SnapTargets([], size, undefined, [{ axis: "x", at: guide }])
		const snap = targets.snapMove({ x: guide + 20_000, y: 2_000_000, r: guide + 520_000, b: 2_500_000 }, 50_000)

		expect(snap.dx).toBe(-20_000)
		expect(snap.guides).toContainEqual({ axis: "x", at: guide, from: 0, to: size.cy })
		expect(new SnapTargets([], size).snapMove({ x: guide + 20_000, y: 2_000_000, r: guide + 520_000, b: 2_500_000 }, 50_000).dx).toBe(0)
	})

	it("moves, copies and removes a dragged guide at what the file keeps", () => {
		const guides = [centredGuide(size, "x"), centredGuide(size, "y")]

		expect(guides).toEqual([
			{ axis: "x", at: size.cx / 2 },
			{ axis: "y", at: size.cy / 2 }
		])
		expect(draggedGuides(guides, 0, 1_000_000, false, size)).toEqual([{ axis: "x", at: guidePosition(1_000_000) }, guides[1]])
		expect(draggedGuides(guides, 0, 1_000_000, true, size)).toEqual([...guides, { axis: "x", at: guidePosition(1_000_000) }])
		expect(draggedGuides(guides, 1, -5, false, size)).toEqual([guides[0]])
		expect(draggedGuides(guides, 1, size.cy + 1, true, size)).toBe(guides)
		expect(guidePosition(1_000_000) % GUIDE_POS_EMU).toBe(0)
	})

	it("draws a fine grid at every nth line, never closer than a few screen px", () => {
		// 1/12 in is 8 slide px.
		expect(gridStepPx(76_200, 1)).toBe(8)
		expect(gridStepPx(76_200, 0.5)).toBe(8)
		expect(gridStepPx(76_200, 0.25)).toBe(6)
		expect(gridStepPx(76_200, 0)).toBe(0)
	})
})
