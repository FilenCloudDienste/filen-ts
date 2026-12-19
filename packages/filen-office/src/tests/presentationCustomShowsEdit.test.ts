import { describe, expect, it } from "vitest"
import { applyOp, opTouches } from "../core/presentation/edit/apply"
import { sameDigest } from "../core/presentation/edit/changes"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type CustomShow, type ShowSettings, type SlideRef } from "../core/presentation/model"
import { body, buildPptx, para, sp } from "./pptxFixtures"
import { openDeck, partsOf, saveEdits, text } from "./pptxWriteFixtures"
import { changes as odpChanges, entriesOf, ODP_DECK, odpApplier, openOdpDeck, saveDeck, text as odpText } from "./odpWriteFixtures"
import { odpBytes } from "./odpFixtures"
import { editHarness } from "./presentationEditFixtures"
import { context, DEFAULTS, pptxBytes, SOURCE_SHOW_PR } from "./showSettingsFixtures"

// Custom shows defined, renamed, reordered and removed through the setCustomShows op: its checks, its undo, a show
// range naming a removed show, the page told, and the shows written by the pptx and ODP saves.

function setShows(shows: readonly CustomShow[]): DeckOp {
	return { family: "presentation", kind: "setCustomShows", shows }
}

describe("custom shows op", () => {
	it("replaces the custom shows, touches them and the show settings, and its inverse puts them back", async () => {
		const { deck } = await openDeck(pptxBytes(undefined))
		const before = structuredClone(deck.customShows)
		const [one, two, three, four] = deck.slides
		const next: CustomShow[] = [
			{ name: "Brief", id: 0, slides: [four, one].filter(ref => ref !== undefined) },
			{ name: "Middle", id: 1, slides: [two, three, two].filter(ref => ref !== undefined) }
		]
		const result = applyOp(deck, setShows(next), context)

		if (result.kind !== "applied") throw new Error(`refused: ${result.reason}`)

		expect(deck.customShows).toEqual(next)
		expect(opTouches(setShows(next))).toEqual([
			{ kind: "presentation", what: "customShows" },
			{ kind: "presentation", what: "show" }
		])

		for (const back of result.inverse.ops) expect(applyOp(deck, back, context)).toMatchObject({ kind: "applied" })

		expect(deck.customShows).toEqual(before)
	})

	it("refuses shows the deck cannot hold with a typed reason, leaving its shows as they were", async () => {
		const { deck } = await openDeck(pptxBytes(undefined))
		const before = structuredClone(deck.customShows)
		const slides = deck.slides.slice(0, 2)
		const cases: [CustomShow[], string][] = [
			[[{ name: " ", id: 1, slides }], "malformed"],
			[[{ name: "A", id: -1, slides }], "malformed"],
			[[{ name: "A", id: 1.5, slides }], "malformed"],
			[[{ name: "A", id: 4_294_967_296, slides }], "malformed"],
			[
				[
					{ name: "A", id: 1, slides },
					{ name: "B", id: 1, slides }
				],
				"malformed"
			],
			[[{ name: "A", id: 1, slides: [...slides, slideRef(999)] }], "notFound"]
		]

		for (const [shows, reason] of cases) {
			expect(applyOp(deck, setShows(shows), context), JSON.stringify(shows)).toMatchObject({ kind: "refused", reason })
			expect(deck.customShows).toEqual(before)
		}
	})

	it("refuses two shows by one name in an ODP deck, which finds a show by its name", async () => {
		const { deck } = await openOdpDeck(odpBytes(ODP_DECK))
		const slides = deck.slides.slice(0, 1)

		expect(
			applyOp(
				deck,
				setShows([
					{ name: "Same", id: 0, slides },
					{ name: "Same", id: 1, slides }
				]),
				context
			)
		).toMatchObject({ kind: "refused", reason: "malformed" })
	})

	it("plays every slide when the show range names a show that is removed, and the undo brings both back", async () => {
		const { deck } = await openDeck(pptxBytes(undefined))
		const ranged: ShowSettings = { ...DEFAULTS, range: { kind: "customShow", id: 0 } }

		expect(applyOp(deck, { family: "presentation", kind: "setShow", show: ranged }, context)).toMatchObject({ kind: "applied" })

		const shows = structuredClone(deck.customShows)
		const result = applyOp(deck, setShows([]), context)

		if (result.kind !== "applied") throw new Error(`refused: ${result.reason}`)

		expect(deck.customShows).toEqual([])
		expect(deck.show.range).toEqual({ kind: "all" })

		for (const back of result.inverse.ops) expect(applyOp(deck, back, context)).toMatchObject({ kind: "applied" })

		expect(deck.customShows).toEqual(shows)
		expect(deck.show).toEqual(ranged)
	})

	it("sends the shows to the page with the change and with its undo", async () => {
		const harness = await editHarness(pptxBytes(SOURCE_SHOW_PR))
		const slides = harness.session.deck.slides
		const next: CustomShow[] = [{ name: "Only two", id: 3, slides: slides.slice(1, 2) }]

		expect(await harness.command(setShows(next))).toMatchObject({ ok: true })
		expect(harness.events.at(-1)).toMatchObject({ type: "changed", info: { customShows: next } })

		await harness.undo()

		expect(harness.events.at(-1)).toMatchObject({ type: "changed", info: { customShows: [{ name: "Short", id: 0 }] } })
		harness.close()
	})

	it("tells the page the shows a slide deletion changed", async () => {
		const harness = await editHarness(pptxBytes(undefined))
		const second = harness.session.deck.slides[1]

		if (second === undefined) throw new Error("no second slide")

		expect(await harness.command({ family: "slide", kind: "delete", slides: [second] })).toMatchObject({ ok: true })
		expect(harness.events.at(-1)).toMatchObject({ type: "changed", info: { customShows: [{ name: "Short", id: 0 }] } })

		const info = (harness.events.at(-1) as { info?: { customShows?: readonly CustomShow[] } }).info

		expect(info?.customShows?.[0]?.slides).not.toContain(second)
		harness.close()
	})
})

describe("custom shows saved", () => {
	it("writes a new, a renamed and a reordered show into p:custShowLst, read back as set", async () => {
		const harness = await editHarness(pptxBytes(undefined))
		const [one, two, three, four] = harness.session.deck.slides

		if (one === undefined || two === undefined || three === undefined || four === undefined) throw new Error("four slides")

		const next: CustomShow[] = [
			{ name: "Renamed", id: 0, slides: [three, one] },
			{ name: "Added", id: 1, slides: [four, two, four] }
		]

		expect(await harness.command(setShows(next))).toMatchObject({ ok: true })

		const saved = await saveEdits(harness, 1)
		const reopened = (await openDeck(saved)).deck
		const index = (refs: readonly SlideRef[]): number[] => refs.map(ref => harness.session.deck.slides.indexOf(ref))

		expect(
			reopened.customShows.map(show => ({
				name: show.name,
				id: show.id,
				slides: show.slides.map(ref => reopened.slides.indexOf(ref))
			}))
		).toEqual(next.map(show => ({ name: show.name, id: show.id, slides: index(show.slides) })))

		expect(await harness.command(setShows([]))).toMatchObject({ ok: true })

		const emptied = await saveEdits(harness, 2)

		expect((await openDeck(emptied)).deck.customShows).toEqual([])
		expect(text((await partsOf(emptied)).get("ppt/presentation.xml"))).not.toContain("<p:custShow ")
		harness.close()
	})

	it("creates p:custShowLst in the CT_Presentation order when the deck has none", async () => {
		const deck = (presentation: string): Uint8Array =>
			buildPptx({
				slides: [1, 2].map(n => ({ shapes: sp(2, "Title 1", 'type="title"', "", body(para(`Slide ${String(n)}`))) })),
				presentation
			})
		const created = async (bytes: Uint8Array): Promise<string> => {
			const harness = await editHarness(bytes)
			const [first] = harness.session.deck.slides

			if (first === undefined) throw new Error("a slide")

			expect(await harness.command(setShows([{ name: "First", id: 0, slides: [first] }]))).toMatchObject({ ok: true })

			const saved = await saveEdits(harness, 1)

			expect((await openDeck(saved)).deck.customShows.map(show => show.name)).toEqual(["First"])
			harness.close()

			return text((await partsOf(saved)).get("ppt/presentation.xml"))
		}
		const order = (xml: string, locals: readonly string[]): number[] => locals.map(local => xml.indexOf(`<p:${local}`))

		// Before custDataLst and the elements after it.
		const tagged = await created(deck("<p:custDataLst/><p:kinsoku/><p:defaultTextStyle/>"))
		const taggedOrder = order(tagged, ["notesSz", "custShowLst", "custDataLst", "kinsoku", "defaultTextStyle"])

		expect(taggedOrder.every(index => index >= 0)).toBe(true)
		expect(taggedOrder).toEqual([...taggedOrder].sort((a, b) => a - b))

		// After smartTags when nothing that follows custShowLst is there.
		const smart = await created(deck('<p:smartTags r:id="rId999"/>'))
		const smartOrder = order(smart, ["notesSz", "smartTags", "custShowLst"])

		expect(smartOrder.every(index => index >= 0)).toBe(true)
		expect(smartOrder).toEqual([...smartOrder].sort((a, b) => a - b))

		// After embeddedFontLst, before extLst.
		const fonts = await created(deck("<p:embeddedFontLst/><p:extLst/>"))
		const fontsOrder = order(fonts, ["embeddedFontLst", "custShowLst", "extLst"])

		expect(fontsOrder.every(index => index >= 0)).toBe(true)
		expect(fontsOrder).toEqual([...fontsOrder].sort((a, b) => a - b))
	})

	it("adds, renames and removes ODP presentation:show elements by name, read back as set", async () => {
		const opened = await openOdpDeck(odpBytes(ODP_DECK))
		const apply = odpApplier(opened)
		const [intro, middle, end] = opened.deck.slides

		if (intro === undefined || middle === undefined || end === undefined) throw new Error("three pages")

		expect(
			apply(
				setShows([
					{ name: "Brief", id: 0, slides: [middle, intro] },
					{ name: "Last & first", id: 1, slides: [end, intro] }
				])
			)
		).toBeUndefined()

		const saved = await saveDeck(opened, odpChanges("customShows", "show"))

		expect(saved.outcome).toMatchObject({ kind: "written" })

		const content = odpText((await entriesOf(saved.bytes)).get("content.xml"))

		expect(content).not.toContain('presentation:name="Short"')
		expect(content).toContain('<presentation:show presentation:name="Brief" presentation:pages="Middle,Intro"/>')
		expect(content).toContain('<presentation:show presentation:name="Last &amp; first" presentation:pages="End,Intro"/>')

		const read = await openOdpDeck(saved.bytes)

		expect(
			read.deck.customShows.map(show => ({ name: show.name, slides: show.slides.map(ref => read.deck.slides.indexOf(ref)) }))
		).toEqual([
			{ name: "Brief", slides: [1, 0] },
			{ name: "Last & first", slides: [2, 0] }
		])

		expect(odpApplier(read)(setShows([]))).toBeUndefined()

		const removed = await saveDeck(read, odpChanges("customShows", "show"))

		expect(odpText((await entriesOf(removed.bytes)).get("content.xml"))).not.toContain("<presentation:show ")
		expect((await openOdpDeck(removed.bytes)).deck.customShows).toEqual([])
	})

	it("renames the ODP show the slide show plays and points its settings at the new name", async () => {
		const playing = {
			...ODP_DECK,
			body: ODP_DECK.body.replace('presentation:start-page="Middle"', 'presentation:show="Short"')
		}
		const opened = await openOdpDeck(odpBytes(playing))
		const show = opened.deck.customShows[0]

		if (show === undefined) throw new Error("one show")

		expect(opened.deck.show.range).toEqual({ kind: "customShow", id: show.id })

		const settings = structuredClone(opened.deck.show)

		expect(odpApplier(opened)(setShows([{ ...show, name: "Renamed" }]))).toBeUndefined()
		// The range names the show by id: the show settings read the same, so only the custom shows are dirty.
		expect(sameDigest(opened.deck.show, settings)).toBe(true)

		const saved = await saveDeck(opened, odpChanges("customShows"))

		expect(saved.outcome).toMatchObject({ kind: "written" })

		const content = odpText((await entriesOf(saved.bytes)).get("content.xml"))

		expect(content).toContain('presentation:show="Renamed"')
		expect(content).not.toContain('"Short"')

		const read = await openOdpDeck(saved.bytes)
		const renamed = read.deck.customShows[0]

		expect(renamed?.name).toBe("Renamed")
		expect(read.deck.show.range).toEqual({ kind: "customShow", id: renamed?.id })
	})

	it("reads one ODP show for two of the same name, as the name finds only the first", async () => {
		const twice = {
			...ODP_DECK,
			body: ODP_DECK.body.replace(
				"</presentation:settings>",
				'<presentation:show presentation:name="Short" presentation:pages="Middle"/></presentation:settings>'
			)
		}
		const { deck } = await openOdpDeck(odpBytes(twice))

		expect(deck.customShows.map(show => show.name)).toEqual(["Short"])
		expect(deck.customShows[0]?.slides.map(ref => deck.slides.indexOf(ref))).toEqual([0, 2])
	})
})
