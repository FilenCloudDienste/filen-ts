import { describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import {
	DATE_FIELD_TYPES,
	dateFieldFormat,
	dateFieldPreview,
	headerFooterOp,
	shownFooters
} from "../core/presentation/edit/commands/headerFooter"
import type { DeckOp, HeaderFooterSettings } from "../core/presentation/edit/ops"
import type { ShapeNode, SlideRef } from "../core/presentation/model"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { viewCapability } from "../dom/presentation/engine/view"
import { editHarness, type EditHarness } from "./presentationEditFixtures"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { openDeck, partsOf, saveEdits, text } from "./pptxWriteFixtures"

// Header and Footer: each slide's date, footer and slide number placeholders put on at its layout's, changed or taken
// off; Apply to All, Don't show on title slide; undone and redone as one step, saved and read back; a new slide shows
// what the slide it follows shows.

const EDIT = { emit: emitPptx } as never

const FOOTERS =
	sp(10, "Date Placeholder 9", 'type="dt" sz="half" idx="10"') +
	sp(11, "Footer Placeholder 10", 'type="ftr" sz="quarter" idx="11"') +
	sp(12, "Slide Number Placeholder 11", 'type="sldNum" sz="quarter" idx="12"')

// A date placeholder showing an a:fld of `type` (with `lang`), for the slide at index 2.
function dateField(type: string, lang: string): string {
	return sp(
		5,
		"Date Placeholder 4",
		'type="dt" sz="half" idx="10"',
		"",
		body(`<a:p><a:fld id="{00000000-0000-0000-0000-00000000000a}" type="${type}"><a:rPr lang="${lang}"/><a:t>x</a:t></a:fld></a:p>`)
	)
}

function deck(thirdDate = ""): Uint8Array {
	return buildPptx({
		layouts: [
			{ name: "Title Slide", type: "title", shapes: sp(2, "Title 1", 'type="ctrTitle"') + FOOTERS },
			{ name: "Title and Content", type: "obj", shapes: sp(2, "Title 1", 'type="title"') + sp(3, "Content 2", 'idx="1"') + FOOTERS },
			{ name: "Blank", type: "blank", shapes: sp(2, "Date Placeholder 1", 'type="dt" sz="half" idx="10"') }
		],
		slides: [
			{ shapes: sp(2, "Title 1", 'type="ctrTitle"', "", body(para("Cover"))), layout: 1 },
			{
				shapes:
					sp(2, "Title 1", 'type="title"', "", body(para("Second"))) +
					sp(4, "Footer Placeholder 3", 'type="ftr" sz="quarter" idx="11"', "", body(para("Old footer", ' b="1"'))),
				layout: 2
			},
			{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Third"))) + thirdDate, layout: 2 },
			{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("Fourth"))), layout: 3 }
		]
	})
}

const ALL: HeaderFooterSettings = {
	dateTime: { kind: "field", type: "datetime4", id: "{00000000-0000-0000-0000-000000000001}" },
	slideNumber: { id: "{00000000-0000-0000-0000-000000000002}" },
	footer: "Company",
	notOnTitle: true
}

function footersOf(h: EditHarness, ref: SlideRef): ShapeNode[] {
	return (h.session.deck.nodes.get(ref)?.shapes ?? []).filter(
		shape => shape.ph?.type === "dt" || shape.ph?.type === "ftr" || shape.ph?.type === "sldNum"
	)
}

function plain(shape: ShapeNode | undefined): string {
	return (shape?.text?.paragraphs ?? [])
		.map(paragraph => paragraph.runs.map(run => (run.kind === "br" ? "\n" : run.text)).join(""))
		.join("\n")
}

async function slides(h: EditHarness): Promise<SlideRef[]> {
	for (let index = 0; index < h.session.deck.slides.length; index++) await h.slide(index)

	return [...h.session.deck.slides]
}

describe("Header and Footer", () => {
	it("Apply to All puts the date, footer and slide number on every slide its layout has them for, none on the title slide", async () => {
		const h = await editHarness(deck(), EDIT)
		const [cover, second, third, blank] = (await slides(h)) as [SlideRef, SlideRef, SlideRef, SlideRef]

		expect(await h.command(headerFooterOp([cover, second, third, blank], ALL) as DeckOp)).toMatchObject({ ok: true, dirty: true })

		expect(footersOf(h, cover)).toEqual([])

		const onThird = footersOf(h, third)

		expect(onThird.map(shape => [shape.ph?.type, shape.ph?.idx, shape.xfrm])).toEqual([
			["dt", 10, undefined],
			["ftr", 11, undefined],
			["sldNum", 12, undefined]
		])
		expect(onThird[0]?.text?.paragraphs[0]?.runs[0]).toMatchObject({ kind: "fld", type: "datetime4" })
		expect(plain(onThird[1])).toBe("Company")
		expect(onThird[2]?.text?.paragraphs[0]?.runs[0]).toMatchObject({ kind: "fld", type: "slidenum", text: "3" })

		// The slide's own footer keeps its place and formatting, given the new text.
		const onSecond = footersOf(h, second)
		const footer = onSecond.find(shape => shape.ph?.type === "ftr")

		expect(footer?.id).toBe(4)
		expect(plain(footer)).toBe("Company")
		expect(footer?.text?.paragraphs[0]?.runs[0]?.kind === "r" ? footer.text.paragraphs[0].runs[0].rPr.b : undefined).toBe(true)
		expect(onSecond).toHaveLength(3)

		// The blank layout has a date placeholder only.
		expect(footersOf(h, blank).map(shape => shape.ph?.type)).toEqual(["dt"])

		const render = (await viewCapability.render(h.context, [third]))[0]

		expect([...shownFooters(render)].sort()).toEqual(["dt", "ftr", "sldNum"])
		h.close()
	})

	it("is one step: undone back to the slides as they were, redone with the same ids", async () => {
		const h = await editHarness(deck(), EDIT)
		const refs = await slides(h)
		const second = refs[1] as SlideRef
		const third = refs[2] as SlideRef

		await h.command(headerFooterOp(refs, ALL) as DeckOp)

		const ids = footersOf(h, third).map(shape => shape.id)

		expect(await h.undo()).toMatchObject({ ok: true, dirty: false })
		expect(footersOf(h, third)).toEqual([])
		expect(footersOf(h, second).map(shape => plain(shape))).toEqual(["Old footer"])

		expect(await h.redo()).toMatchObject({ ok: true, dirty: true })
		expect(footersOf(h, third).map(shape => shape.id)).toEqual(ids)
		h.close()
	})

	it("Apply takes off what the settings leave out, on the chosen slides only", async () => {
		const h = await editHarness(deck(), EDIT)
		const [, second, third] = (await slides(h)) as [SlideRef, SlideRef, SlideRef]

		await h.command(headerFooterOp([second, third], ALL) as DeckOp)
		expect(
			await h.command(headerFooterOp([second], { slideNumber: { id: "{00000000-0000-0000-0000-000000000002}" } }) as DeckOp)
		).toMatchObject({ ok: true })

		expect(footersOf(h, second).map(shape => shape.ph?.type)).toEqual(["sldNum"])
		expect(footersOf(h, third).map(shape => shape.ph?.type)).toEqual(["dt", "ftr", "sldNum"])

		// Asking for what the slide already shows changes nothing.
		const revision = sessionEdits(h.session).history.revision

		await h.command(headerFooterOp([second], { slideNumber: { id: "{00000000-0000-0000-0000-000000000009}" } }) as DeckOp)
		expect(sessionEdits(h.session).history.revision).toBe(revision)
		h.close()
	})

	it("writes a fixed date as text, saved and read back", async () => {
		const h = await editHarness(deck(), EDIT)
		const refs = await slides(h)

		await h.command(headerFooterOp(refs, { ...ALL, dateTime: { kind: "fixed", text: "1 May 2026" }, notOnTitle: false }) as DeckOp)

		const saved = await saveEdits(h, sessionEdits(h.session).history.revision)
		const parts = await partsOf(saved)
		const cover = text(parts.get("ppt/slides/slide1.xml"))
		const third = text(parts.get("ppt/slides/slide3.xml"))

		expect(cover).toContain('<p:ph type="sldNum" sz="quarter" idx="12"/>')
		expect(third).toContain('<p:ph type="dt" sz="half" idx="10"/>')
		expect(third).toContain("1 May 2026")
		expect(third).toContain('type="slidenum"')
		expect(third).toContain("Company")

		const reopened = await openDeck(saved)
		const read = reopened.deck.nodes.get(reopened.deck.slides[2] as SlideRef)

		expect(read?.shapes.filter(shape => shape.ph !== undefined && shape.ph.type !== "title").map(shape => plain(shape))).toEqual([
			"1 May 2026",
			"Company",
			"3"
		])
		h.close()
	})

	it("a new slide shows the footers of the slide it follows", async () => {
		const h = await editHarness(deck(), EDIT)
		const refs = await slides(h)
		const layout = h.session.deck.layouts[1] as SlideRef

		await h.command(headerFooterOp(refs, ALL) as DeckOp)
		expect(await h.command({ family: "slide", kind: "add", at: 3, layout })).toMatchObject({ ok: true })

		const added = h.session.deck.slides[3] as SlideRef

		expect(footersOf(h, added).map(shape => [shape.ph?.type, plain(shape) === "" ? "" : "text"])).toEqual([
			["dt", "text"],
			["ftr", "text"],
			["sldNum", "text"]
		])
		h.close()
	})

	it("a new slide after a title slide left without footers shows a content slide's; a new title slide shows none", async () => {
		const h = await editHarness(deck(), EDIT)
		const refs = await slides(h)
		const [title, content] = h.session.deck.layouts as [SlideRef, SlideRef]

		await h.command(headerFooterOp(refs, ALL) as DeckOp)
		expect(await h.command({ family: "slide", kind: "add", at: 1, layout: content })).toMatchObject({ ok: true })
		expect(footersOf(h, h.session.deck.slides[1] as SlideRef).map(shape => shape.ph?.type)).toEqual(["dt", "ftr", "sldNum"])

		expect(await h.command({ family: "slide", kind: "add", at: 3, layout: title })).toMatchObject({ ok: true })
		expect(footersOf(h, h.session.deck.slides[3] as SlideRef)).toEqual([])
		h.close()
	})

	it("a new slide takes a content slide's footers whatever slides are in memory, the same on redo", async () => {
		const first = await editHarness(deck(), EDIT)

		await first.command(headerFooterOp(await slides(first), ALL) as DeckOp)

		const saved = await saveEdits(first, sessionEdits(first.session).history.revision)

		first.close()

		// Reopened with no slide read: the add reads the slides around its insert point and their layouts itself.
		const h = await editHarness(saved, EDIT)
		const content = h.session.deck.layouts[1] as SlideRef
		const parts = pptxParts(h.session.deck)

		expect(await h.command({ family: "slide", kind: "add", at: 1, layout: content })).toMatchObject({ ok: true })

		const added = h.session.deck.slides[1] as SlideRef
		const types = footersOf(h, added).map(shape => shape.ph?.type)

		expect(types).toEqual(["dt", "ftr", "sldNum"])

		// Undone, the slide after the cover let go of, redone: the same footers.
		await h.undo()
		parts?.release(h.session.deck.slides[1] as SlideRef)
		expect(await h.redo()).toMatchObject({ ok: true })
		expect(footersOf(h, h.session.deck.slides[1] as SlideRef).map(shape => shape.ph?.type)).toEqual(types)
		h.close()
	})

	it("shows a hidden footer placeholder again, hidden again on undo", async () => {
		const h = await editHarness(deck(), EDIT)
		const [, second] = (await slides(h)) as [SlideRef, SlideRef]

		await h.command({ family: "shape", kind: "setHidden", slide: second, shapes: [4], hidden: true })
		expect(await h.command(headerFooterOp([second], { footer: "Old footer" }) as DeckOp)).toMatchObject({ ok: true })

		const footer = footersOf(h, second).find(shape => shape.ph?.type === "ftr")

		expect([footer?.id, footer?.hidden, plain(footer)]).toEqual([4, false, "Old footer"])

		await h.undo()
		expect(footersOf(h, second).find(shape => shape.ph?.type === "ftr")?.hidden).toBe(true)
		h.close()
	})

	it("gives the date field the language its format was chosen in", async () => {
		const h = await editHarness(deck(), EDIT)
		const [, , third] = (await slides(h)) as [SlideRef, SlideRef, SlideRef]
		const settings: HeaderFooterSettings = { dateTime: { kind: "field", type: "datetime4", id: "{d}", lang: "de-DE" } }

		await h.command(headerFooterOp([third], settings) as DeckOp)

		const run = footersOf(h, third)[0]?.text?.paragraphs[0]?.runs[0]

		expect(run?.kind === "fld" ? [run.type, run.rPr.lang] : undefined).toEqual(["datetime4", "de-DE"])
		// Written in that language ("1. Mai 2026"), not in the browser's.
		expect(run?.kind === "fld" ? run.text : undefined).toBe(dateFieldPreview("datetime4", new Date(), "de-DE"))
		expect(run?.kind === "fld" ? run.text : undefined).toMatch(/^\d{1,2}\. \p{L}+ \d{4}$/u)
		expect(dateFieldPreview("datetime4", new Date(2026, 4, 1), "de-DE")).toBe("1. Mai 2026")

		// The same format in the same language again changes nothing; in another language the field is written again.
		const revision = sessionEdits(h.session).history.revision

		await h.command(headerFooterOp([third], settings) as DeckOp)
		expect(sessionEdits(h.session).history.revision).toBe(revision)

		await h.command(headerFooterOp([third], { dateTime: { kind: "field", type: "datetime4", id: "{d}", lang: "fr-FR" } }) as DeckOp)
		expect(sessionEdits(h.session).history.revision).not.toBe(revision)

		const again = footersOf(h, third)[0]?.text?.paragraphs[0]?.runs[0]

		expect(again?.kind === "fld" ? [again.rPr.lang, again.text] : undefined).toEqual([
			"fr-FR",
			dateFieldPreview("datetime4", new Date(), "fr-FR")
		])
		expect(dateFieldFormat("datetime")).toBe("datetime1")
		expect(dateFieldFormat("datetimeFigureOut")).toBe("datetime1")
		expect(dateFieldFormat("datetime13")).toBe("datetime13")
		expect(dateFieldFormat("slidenum")).toBeUndefined()
		h.close()
	})

	it.each(["datetime", "datetimeFigureOut"])("leaves a %s field as it is when asked for datetime1, the format it shows", async type => {
		const h = await editHarness(deck(dateField(type, "en-GB")), EDIT)
		const [, , third] = (await slides(h)) as [SlideRef, SlideRef, SlideRef]
		const revision = sessionEdits(h.session).history.revision

		await h.command(headerFooterOp([third], { dateTime: { kind: "field", type: "datetime1", id: "{d}" } }) as DeckOp)
		expect(sessionEdits(h.session).history.revision).toBe(revision)

		const run = footersOf(h, third)[0]?.text?.paragraphs[0]?.runs[0]

		expect(run?.kind === "fld" ? [run.type, run.text] : undefined).toEqual([type, "x"])
		h.close()
	})

	it("refuses a date field type the Date and Time list does not have, and a slide not in the deck", async () => {
		const h = await editHarness(deck(), EDIT)
		const refs = await slides(h)

		expect(
			await h.command(headerFooterOp(refs, { dateTime: { kind: "field", type: "datetime14", id: "{x}" } }) as DeckOp)
		).toMatchObject({
			ok: false
		})
		expect(await h.command(headerFooterOp([9999 as SlideRef], ALL) as DeckOp)).toMatchObject({ ok: false })
		h.close()
	})

	it("lists the thirteen date formats with previews", () => {
		const now = new Date(2026, 4, 1, 14, 5, 9)

		expect(DATE_FIELD_TYPES).toHaveLength(13)
		expect(dateFieldPreview("datetime1", now)).toBe("5/1/2026")
		expect(dateFieldPreview("datetime4", now)).toBe("May 1, 2026")
		expect(headerFooterOp([], ALL)).toBeUndefined()
	})
})
