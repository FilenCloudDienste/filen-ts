import { describe, expect, it } from "vitest"
import { openPptx } from "../core/pptx/package"
import { bytesSource } from "../core/opc/index"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Background, ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { customPathPreset, linePath, motionBehaviors, writeEditablePath } from "../core/anim/motionEdit"
import { addEffectsOp, slideEffects } from "../core/presentation/edit/commands/timing"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { authoringHarness } from "./animAuthoringFixtures"
import { odpBytes, page } from "./odpFixtures"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { editHarness, type EditHarness } from "./presentationEditFixtures"
import { danglingReferences, partsOf, rebaseSession, saveEdits, text } from "./pptxWriteFixtures"
import { designDeck, designOdp } from "./presentationDesignFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf, openOdpDeck, slideAt, type OpenedOdp } from "./odpWriteFixtures"
import { viewCapability } from "../dom/presentation/engine/view"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { applyDesign, designInfo } from "../core/presentation/edit/apply/design"
import { backgroundOp } from "../core/presentation/edit/commands/design"
import { sessionEdits } from "../dom/presentation/engine/edit"

// The design family on a pptx session: a gallery theme applied (a new master with its layouts, every slide moved by
// layout type, slide parts untouched but for their relationships), the file's own theme applied back, variants,
// slide size and backgrounds, each saved and undone.

async function run(h: EditHarness, op: DeckOp): Promise<number> {
	const result = await h.command(op)

	if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`)

	return result.revision
}

function layoutOf(h: EditHarness, slide: SlideNode): SlideNode | undefined {
	return slide.parent === undefined ? undefined : h.session.deck.nodes.get(slide.parent)
}

function masterName(h: EditHarness, slide: SlideNode): string | undefined {
	const layout = layoutOf(h, slide)

	return layout?.parent === undefined ? undefined : h.session.deck.nodes.get(layout.parent)?.name
}

const SLIDE_PART = /^ppt\/slides\/slide\d+\.xml$/u

const GRADIENT: Background = {
	kind: "fill",
	fill: {
		kind: "gradient",
		stops: [
			{ pos: 0, color: { kind: "srgb", rgb: "112233" } },
			{ pos: 100_000, color: { kind: "srgb", rgb: "AABBCC" } }
		],
		linear: { angle: 5_400_000, scaled: false }
	}
}

describe("a gallery theme on a pptx deck", () => {
	it("adds its master and eleven layouts, moves each slide onto the layout of its type and keeps the file's own master", async () => {
		const bytes = await designDeck(["title", "obj", "blank", "twoObj", "secHead"])
		const h = await editHarness(bytes)
		const deck = h.session.deck
		const types = await Promise.all(deck.slides.map(async (_, index) => layoutOf(h, await h.slide(index))?.layoutType))

		await run(h, {
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id: "slate", variant: 1 },
			slides: [...deck.slides]
		})

		expect(deck.masters).toHaveLength(2)
		expect(deck.layouts).toHaveLength(22)

		for (const [index] of deck.slides.entries()) {
			const slide = await h.slide(index)

			expect(layoutOf(h, slide)?.layoutType).toBe(types[index])
			expect(masterName(h, slide)).toBe("Filen slate 2")
		}

		h.close()
	})

	it("tells the page the new themes, layouts and colours with the change", async () => {
		const h = await editHarness(await designDeck(["title", "obj"]))
		const before = designInfo(h.session.deck, part => pptxParts(h.session.deck)?.theme(part))

		expect(before.themes).toEqual([
			expect.objectContaining({
				gallery: { id: "filen", variant: 0 },
				colors: {
					background: "FFFFFF",
					text: "000000",
					accents: expect.any(Array) as unknown
				}
			})
		])

		await run(h, {
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id: "ember", variant: 3 },
			slides: [...h.session.deck.slides]
		})

		const event = h.events.findLast(each => each.type === "changed")
		const info = event?.type === "changed" ? event.info : undefined

		expect(info?.layouts).toHaveLength(22)
		expect(info?.design?.themes.map(theme => theme.gallery)).toEqual([
			{ id: "filen", variant: 0 },
			{ id: "ember", variant: 3 }
		])
		expect(info?.design?.themes[1]?.colors?.background).toBe("120D0A")
		expect(info?.design?.themes[1]?.fonts).toEqual({
			major: "Cambria",
			minor: "Calibri"
		})
		h.close()
	})

	it("draws the slides on the new theme: its background colour and its master's decoration", async () => {
		const h = await editHarness(await designDeck(["title", "obj"]))
		const slide = h.session.deck.slides[1]

		if (slide === undefined) throw new Error("no slide")

		const [before] = await viewCapability.render(h.context, [slide])

		await run(h, {
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id: "slate", variant: 3 },
			slides: [...h.session.deck.slides]
		})

		const [after] = await viewCapability.render(h.context, [slide])
		// slate's dark variant: dk1 #0B1120 is the background (bg1 → dk1), an RGBA paint.
		const dark = { kind: "solid", color: 0x0b1120ff }

		expect(before?.background.paints).toEqual([{ kind: "solid", color: 0xffffffff }])
		expect(after?.background.paints).toEqual([dark])
		expect(after?.layout).toBe((await h.slide(1)).parent)
		h.close()
	})

	it("saves with every slide part byte-identical, only their layout relationships changed, and no dangling reference", async () => {
		const bytes = await designDeck(["title", "obj", "blank"])
		const h = await editHarness(bytes)
		const revision = await run(h, {
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id: "harbor", variant: 0 },
			slides: [...h.session.deck.slides]
		})
		const saved = await saveEdits(h, revision)
		const before = await partsOf(bytes)
		const after = await partsOf(saved)

		for (const [name, data] of before) if (SLIDE_PART.test(name)) expect(after.get(name), name).toEqual(data)

		const changed = [...after].filter(([name, data]) => before.has(name) && text(before.get(name)) !== text(data)).map(([name]) => name)

		expect(changed.sort()).toEqual(
			[
				"[Content_Types].xml",
				"ppt/_rels/presentation.xml.rels",
				"ppt/presentation.xml",
				...[1, 2, 3].map(n => `ppt/slides/_rels/slide${String(n)}.xml.rels`)
			].sort()
		)
		expect(after.has("ppt/slideMasters/slideMaster2.xml")).toBe(true)
		expect(after.has("ppt/theme/theme2.xml")).toBe(true)
		expect(text(after.get("ppt/slides/_rels/slide2.xml.rels"))).toContain("slideLayout13.xml")
		expect(await danglingReferences(saved)).toEqual([])

		const reopened = await openPptx(bytesSource(saved))

		if (reopened.kind !== "opened") throw new Error("reopen")

		await reopened.parts.parseAll()
		expect(reopened.deck.masters).toHaveLength(2)

		const slide = reopened.deck.nodes.get(reopened.deck.slides[1] ?? (0 as never))
		const layout = slide?.parent === undefined ? undefined : reopened.deck.nodes.get(slide.parent)

		expect(layout?.layoutType).toBe("obj")
		expect(layout?.parent === undefined ? undefined : reopened.deck.nodes.get(layout.parent)?.name).toBe("Filen harbor 1")
		h.close()
	})

	it("drops a gallery master the session made once no slide uses it, and makes it again on undo after a save", async () => {
		const bytes = await designDeck(["title", "obj"])
		const h = await editHarness(bytes)
		const slides = [...h.session.deck.slides]

		const first = await saveEdits(
			h,
			await run(h, {
				family: "design",
				kind: "setTheme",
				theme: { kind: "gallery", id: "slate", variant: 0 },
				slides
			})
		)

		await rebaseSession(h, bytes, first)

		const second = await saveEdits(
			h,
			await run(h, {
				family: "design",
				kind: "setTheme",
				theme: { kind: "gallery", id: "ember", variant: 2 },
				slides
			})
		)
		const secondParts = await partsOf(second)

		expect(h.session.deck.masters).toHaveLength(2)
		expect(masterName(h, await h.slide(1))).toBe("Filen ember 3")
		// The slate master the first save wrote is gone with its layouts and theme; the file's own master stays.
		expect([...secondParts.keys()].filter(name => /^ppt\/slideMasters\/[^/]+\.xml$/u.test(name)).sort()).toEqual([
			"ppt/slideMasters/slideMaster1.xml",
			"ppt/slideMasters/slideMaster3.xml"
		])
		expect([...secondParts.keys()].filter(name => /^ppt\/slideLayouts\/[^/]+\.xml$/u.test(name))).toHaveLength(22)
		expect(await danglingReferences(second)).toEqual([])

		await rebaseSession(h, first, second)

		const undone = await h.undo()

		if (!undone.ok) throw new Error("undo")

		expect(h.session.deck.masters).toHaveLength(2)
		expect(masterName(h, await h.slide(1))).toBe("Filen slate 1")

		const third = await partsOf(await saveEdits(h, undone.revision))

		// Made again as the first save wrote it, but for the layout ids (chosen free in the package each save writes).
		const withoutIds = (bytes: Uint8Array | undefined): string => text(bytes).replace(/<p:sldLayoutId id="\d+"/gu, "<p:sldLayoutId")

		expect(withoutIds(third.get("ppt/slideMasters/slideMaster2.xml"))).toBe(
			withoutIds((await partsOf(first)).get("ppt/slideMasters/slideMaster2.xml"))
		)
		expect(third.has("ppt/slideMasters/slideMaster3.xml")).toBe(false)
		h.close()
	})

	it("puts the file's own master back with the deck theme, and an undo restores the gallery one", async () => {
		const bytes = await designDeck(["title", "obj", "blank"])
		const h = await editHarness(bytes)
		const deck = h.session.deck
		const slides = [...deck.slides]
		const own = deck.nodes.get(deck.masters[0] ?? (0 as never))

		await run(h, {
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id: "meadow", variant: 3 },
			slides
		})
		await run(h, {
			family: "design",
			kind: "setTheme",
			theme: { kind: "deck", part: own?.part ?? "" },
			slides
		})

		expect(deck.masters).toHaveLength(1)
		expect(masterName(h, await h.slide(1))).toBe("Filen filen 1")
		expect(layoutOf(h, await h.slide(2))?.layoutType).toBe("blank")

		await h.undo()

		expect(masterName(h, await h.slide(1))).toBe("Filen meadow 4")
		await h.undo()
		expect(deck.masters).toHaveLength(1)
		expect(h.events.at(-1)).toMatchObject({ type: "changed", dirty: false })
		h.close()
	})

	it("switches a gallery master's variant for the slides on it", async () => {
		const bytes = await designDeck(["title", "obj"])
		const h = await editHarness(bytes)
		const master = h.session.deck.masters[0]

		if (master === undefined) throw new Error("no master")

		await run(h, { family: "design", kind: "setVariant", master, variant: 3 })
		expect(masterName(h, await h.slide(0))).toBe("Filen filen 4")

		const saved = await saveEdits(h, h.session.deck.revision)

		expect(text((await partsOf(saved)).get("ppt/slideMasters/slideMaster2.xml"))).toContain('bg1="dk1" tx1="lt1"')
		h.close()
	})

	it("writes the edits made on the gallery master and its layouts before the save that adds them", async () => {
		const bytes = await designDeck(["title", "obj"])
		const h = await editHarness(bytes)
		const deck = h.session.deck

		await run(h, { family: "design", kind: "setTheme", theme: { kind: "gallery", id: "slate", variant: 0 }, slides: [...deck.slides] })

		const master = deck.masters[1]
		const layout = deck.layouts.find(ref => deck.nodes.get(ref)?.parent === master)
		const moved = async (ref: typeof master, at: number): Promise<number> => {
			const shape = ref === undefined ? undefined : deck.nodes.get(ref)?.shapes.find(each => each.kind === "sp")

			if (ref === undefined || shape === undefined) throw new Error("no gallery shape")

			const xfrm: Xfrm = { x: at, y: at, cx: 100000, cy: 100000, rot: 0, flipH: false, flipV: false }

			return run(h, { family: "shape", kind: "setXfrm", target: { slide: ref, id: shape.id }, xfrm })
		}

		await moved(master, 4242)

		const saved = await saveEdits(h, await moved(layout, 5353))
		const written = [...(await partsOf(saved))].map(([name, data]) => [name, new TextDecoder().decode(data)] as const)
		const holding = (offset: number): string[] =>
			written.filter(([, markup]) => markup.includes(`<a:off x="${String(offset)}" y="${String(offset)}"/>`)).map(([name]) => name)

		expect(holding(4242)).toEqual([expect.stringMatching(/^ppt\/slideMasters\/slideMaster\d+\.xml$/u)])
		expect(holding(5353)).toEqual([expect.stringMatching(/^ppt\/slideLayouts\/slideLayout\d+\.xml$/u)])
		expect(await danglingReferences(saved)).toEqual([])

		const back = await openPptx(bytesSource(saved))

		if (back.kind !== "opened") throw new Error("reopen")

		expect(back.deck.masters).toHaveLength(2)
		h.close()
	})

	// The existing slides are changed (their layout), never added: the save keeps each slide part, its name and bytes.
	const designChanges: readonly (readonly [string, (h: EditHarness) => DeckOp])[] = [
		["a variant", h => ({ family: "design", kind: "setVariant", master: h.session.deck.masters[0] as never, variant: 3 })],
		[
			"a gallery theme on some of the slides",
			h => ({
				family: "design",
				kind: "setTheme",
				theme: { kind: "gallery", id: "slate", variant: 1 },
				slides: [h.session.deck.slides[0] as never]
			})
		]
	]

	for (const [name, op] of designChanges) {
		it(`reports ${name} as a change of the existing slides and saves them in place`, async () => {
			const bytes = await designDeck(["title", "obj", "blank"])
			const h = await editHarness(bytes)
			const revision = await run(h, op(h))
			const changes = sessionEdits(h.session).changes()

			for (const ref of h.session.deck.slides) {
				const part = h.session.deck.nodes.get(ref)?.part

				expect(part === undefined ? undefined : changes.parts.get(part)?.change, part).not.toBe("added")
			}

			const saved = await saveEdits(h, revision)
			const before = await partsOf(bytes)
			const after = await partsOf(saved)

			for (const [part, data] of before) if (SLIDE_PART.test(part)) expect(after.get(part), part).toEqual(data)
			h.close()
		})
	}
})

describe("slide size and backgrounds on a pptx deck", () => {
	it("writes p:sldSz and scales the master's shapes to fit", async () => {
		const bytes = await designDeck(["title", "obj"])
		const h = await editHarness(bytes)
		const revision = await run(h, {
			family: "design",
			kind: "setSize",
			cx: 9_144_000,
			cy: 6_858_000,
			type: "screen4x3",
			scale: "ensureFit"
		})
		const saved = await saveEdits(h, revision)
		const parts = await partsOf(saved)

		expect(text(parts.get("ppt/presentation.xml"))).toContain('<p:sldSz cx="9144000" cy="6858000" type="screen4x3"/>')
		// The master title (838200, 364846) × 0.75, centred vertically: + (6858000 − 6858000 × 0.75) / 2 = 857250.
		expect(text(parts.get("ppt/slideMasters/slideMaster1.xml"))).toContain('<a:off x="628650" y="1130885"/>')
		expect(parts.get("ppt/slides/slide1.xml")).toEqual((await partsOf(bytes)).get("ppt/slides/slide1.xml"))
		h.close()
	})

	it("sets a slide's background, saves it as p:bg and puts the slide back byte for byte on undo", async () => {
		const bytes = await designDeck(["title", "obj"])
		const h = await editHarness(bytes)
		const slide = h.session.deck.slides[1]

		if (slide === undefined) throw new Error("no slide")

		const revision = await run(h, {
			family: "design",
			kind: "setBackground",
			slides: [slide],
			background: {
				kind: "fill",
				fill: { kind: "solid", color: { kind: "srgb", rgb: "112233" } }
			},
			hideGraphics: true
		})
		const saved = await saveEdits(h, revision)
		const markup = text((await partsOf(saved)).get("ppt/slides/slide2.xml"))

		await rebaseSession(h, bytes, saved)

		expect(markup).toContain('<p:bg><p:bgPr><a:solidFill><a:srgbClr val="112233"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>')
		expect(markup).toContain('showMasterSp="0"')

		const undone = await h.undo()

		if (!undone.ok) throw new Error("undo")

		const back = await saveEdits(h, undone.revision)

		expect((await partsOf(back)).get("ppt/slides/slide2.xml")).toEqual((await partsOf(bytes)).get("ppt/slides/slide2.xml"))
		h.close()
	})

	it("saves a background set together with a shape copied, moved to the back or deleted on the slide", async () => {
		const solid = (rgb: string): Background => ({ kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb } } })
		const d = await driveSession(await designDeck(["title", "obj"]), "pptx")
		const slide = d.session.deck.slides[1] as SlideRef

		await viewCapability.render(d.context, [slide])

		const shapes = (): readonly ShapeNode[] => (d.session.deck.nodes.get(slide) as SlideNode).shapes
		const first = shapes()[0]?.id ?? 0
		const edits: readonly (() => Promise<void>)[] = [
			async () => void (await d.command({ family: "shape", kind: "duplicate", slide, shapes: [first], dx: 1000, dy: 0 })),
			async () => void (await d.command({ family: "shape", kind: "zOrder", slide, shapes: [first], to: "front" })),
			async () => void (await d.command({ family: "shape", kind: "delete", slide, shapes: [first] }))
		]

		// The first save adds the slide's p:bg, the later ones replace it.
		for (const [k, edit] of edits.entries()) {
			const rgb = `11223${String(k)}`

			expect((await d.command({ family: "design", kind: "setBackground", slides: [slide], background: solid(rgb) })).ok).toBe(true)
			await edit()

			const saved = await d.save()
			const markup = text((await partsOf(saved.bytes ?? new Uint8Array())).get("ppt/slides/slide2.xml"))

			expect(saved.result).toMatchObject({ kind: "written" })
			expect([...markup.matchAll(/<p:bg>.*?<\/p:bg>/gu)].map(match => match[0])).toEqual([
				`<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${rgb}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
			])
			expect(markup.match(/<p:sp>/gu)).toHaveLength(shapes().length)
		}
	})

	it("hides the background graphics alone, each slide's own background staying as it is through undo and redo", async () => {
		const first = await editHarness(await designDeck(["title", "obj"]))
		const revision = await run(first, { family: "design", kind: "setBackground", slides: "all", background: GRADIENT })
		const bytes = await saveEdits(first, revision)

		first.close()

		const source = await partsOf(bytes)
		const own = [1, 2].map(n => /<p:bg>.*<\/p:bg>/u.exec(text(source.get(`ppt/slides/slide${String(n)}.xml`)))?.[0] ?? "")
		const h = await editHarness(bytes)
		const slides = [...h.session.deck.slides]
		const backgrounds = [(await h.slide(0)).background, (await h.slide(1)).background]
		const same = async (hidden: boolean): Promise<void> => {
			for (const [index, background] of backgrounds.entries()) {
				const slide = await h.slide(index)

				expect(slide.background).toBe(background)
				expect(slide.showMasterShapes).toBe(!hidden)
			}
		}
		const op = backgroundOp(slides, undefined, { hideGraphics: true, keepBackground: true })

		expect(own[0]).toContain("<a:gradFill")
		expect(applyDesign.touches(op)).toEqual(
			slides.map(slide => ({ kind: "slide", slide, dirt: { kind: "slidePart", part: "attributes" } }))
		)

		await run(h, op)
		await same(true)
		expect((await h.undo()).ok).toBe(true)
		await same(false)

		const redone = await h.redo()

		if (!redone.ok) throw new Error("redo")

		await same(true)

		const saved = await saveEdits(h, redone.revision)
		const hidden = await partsOf(saved)

		for (const [index, markup] of own.entries()) {
			const part = text(hidden.get(`ppt/slides/slide${String(index + 1)}.xml`))

			expect(part).toContain('showMasterSp="0"')
			expect(part).toContain(markup)
		}

		await rebaseSession(h, bytes, saved)

		const undone = await h.undo()

		if (!undone.ok) throw new Error("undo")

		const back = await partsOf(await saveEdits(h, undone.revision))

		for (const name of ["ppt/slides/slide1.xml", "ppt/slides/slide2.xml"]) expect(back.get(name), name).toEqual(source.get(name))

		h.close()
	})
})

// The deck size, the first master's title placeholder box and the first page's first shape box of an opened ODP deck.
function boxesOf(opened: OpenedOdp): {
	readonly size: { readonly cx: number; readonly cy: number }
	readonly master: Xfrm
	readonly page: Xfrm
} {
	const ref = opened.deck.masters[0]
	const master = (ref === undefined ? undefined : opened.deck.nodes.get(ref))?.shapes.find(shape => shape.ph?.type === "title")?.xfrm
	const page = slideAt(opened, 0).shapes.find(shape => shape.xfrm !== undefined)?.xfrm

	if (master === undefined || page === undefined) throw new Error("no boxes")

	return { size: opened.deck.size, master, page }
}

describe("the file's own theme on an ODP deck", () => {
	it("reassigns the pages' master page, touching nothing in content.xml but the master references", async () => {
		const bytes = await designOdp(3)
		const d = await driveSession(bytes)
		const deck = d.session.deck
		const slate = deck.masters.map(ref => deck.nodes.get(ref)).find(node => node?.name === "Slate")

		if (slate === undefined) throw new Error("no Slate master")

		const result = await d.command({
			family: "design",
			kind: "setTheme",
			theme: { kind: "deck", part: "/styles.xml#Slate" },
			slides: [...deck.slides]
		})

		expect(result.ok).toBe(true)

		const saved = await d.save()
		const before = await entriesOf(bytes)
		const after = await entriesOf(saved.bytes ?? new Uint8Array())

		expect(text(after.get("styles.xml"))).toBe(text(before.get("styles.xml")))
		expect(text(after.get("content.xml"))).toBe(
			text(before.get("content.xml")).replaceAll('draw:master-page-name="Filen"', 'draw:master-page-name="Slate"')
		)
	})

	it("writes a page's solid background into its drawing-page style", async () => {
		const bytes = await designOdp(2)
		const d = await driveSession(bytes)
		const page = d.session.deck.slides[1]

		if (page === undefined) throw new Error("no page")

		const solid = await d.command({
			family: "design",
			kind: "setBackground",
			slides: [page],
			background: {
				kind: "fill",
				fill: { kind: "solid", color: { kind: "srgb", rgb: "336699" } }
			}
		})

		expect(solid.ok).toBe(true)

		const saved = await d.save()
		const content = text((await entriesOf(saved.bytes ?? new Uint8Array())).get("content.xml"))
		const style = /<draw:page draw:name="page2"[^>]* draw:style-name="([^"]+)"/u.exec(content)?.[1]

		expect(style).toBeDefined()
		expect(content).toMatch(
			new RegExp(
				`<style:style [^>]*style:name="${style ?? ""}" style:family="drawing-page"><style:drawing-page-properties[^>]*draw:fill="solid" draw:fill-color="#336699"`,
				"u"
			)
		)
		expect(/<draw:page draw:name="page1"[^>]*>/u.exec(content)?.[0]).not.toContain("draw:style-name")
	})

	it("writes a size change into styles.xml's page layout and moves the master's shapes and the pages' to fit", async () => {
		const bytes = await designOdp(2)
		const before = boxesOf(await openOdpDeck(bytes))
		const d = await driveSession(bytes)
		const result = await d.command({
			family: "design",
			kind: "setSize",
			cx: 9_144_000,
			cy: 6_858_000,
			scale: "ensureFit"
		})

		expect(result.ok).toBe(true)

		const saved = await d.save()

		expect(saved.result.kind).toBe("written")

		const entries = await entriesOf(saved.bytes ?? new Uint8Array())
		const styles = text(entries.get("styles.xml"))

		expect(styles).toContain('fo:page-width="25.4cm" fo:page-height="19.05cm"')
		expect(d.session.deck.size).toEqual({ cx: 9_144_000, cy: 6_858_000 })

		const after = boxesOf(await openOdpDeck(saved.bytes ?? new Uint8Array()))
		const s = Math.min(9_144_000 / before.size.cx, 6_858_000 / before.size.cy)

		expect(s).toBeCloseTo(0.75, 2)
		expect(after.size).toEqual({ cx: 9_144_000, cy: 6_858_000 })

		// Scaled about the origin, then centred on the new page.
		for (const [box, was] of [
			[after.master, before.master],
			[after.page, before.page]
		] as const) {
			expect(Math.abs(box.cx - was.cx * s)).toBeLessThan(400)
			expect(Math.abs(box.cy - was.cy * s)).toBeLessThan(400)
			expect(Math.abs(box.x - (was.x * s + (9_144_000 - before.size.cx * s) / 2))).toBeLessThan(400)
			expect(Math.abs(box.y - (was.y * s + (6_858_000 - before.size.cy * s) / 2))).toBeLessThan(400)
		}

		const reopened = await driveSession(saved.bytes ?? new Uint8Array())

		expect(reopened.session.deck.size).toEqual({
			cx: 9_144_000,
			cy: 6_858_000
		})
	})
})

// A connector glued to two boxes, behind both, between them or in front of both.
describe("a scaled slide size taken back", () => {
	const TO_4X3: DeckOp = { family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale: "ensureFit" }
	const E = 914_400
	const RECT = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
	const PPTX = {
		a: sp(2, "A", undefined, xfrm(E, E, E, E) + RECT),
		b: sp(3, "B", undefined, xfrm(4 * E, 3 * E, E, E) + RECT),
		c:
			'<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="4" name="C"/><p:cNvCxnSpPr><a:stCxn id="2" idx="3"/><a:endCxn id="3" idx="1"/></p:cNvCxnSpPr>' +
			`<p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrm(2 * E, 1.5 * E, 2 * E, 2 * E)}<a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom></p:spPr></p:cxnSp>`
	}
	const rect = (name: string, x: string, y: string): string =>
		`<draw:rect draw:name="${name}" xml:id="${name}" draw:id="${name}" svg:x="${x}" svg:y="${y}" svg:width="2cm" svg:height="2cm"/>`
	const ODP = {
		a: rect("A", "1cm", "1cm"),
		b: rect("B", "8cm", "5cm"),
		c:
			'<draw:connector draw:name="C" draw:type="standard" draw:start-shape="A" draw:start-glue-point="1" draw:end-shape="B" draw:end-glue-point="3" ' +
			'svg:x1="3cm" svg:y1="2cm" svg:x2="8cm" svg:y2="6cm" svg:d="M3000 2000h2500v4000h2500" svg:viewBox="0 0 5001 4001"><text:p/></draw:connector>'
	}

	for (const format of ["pptx", "odp"] as const)
		for (const order of ["cab", "acb", "abc"])
			it(`keeps the glue of a connector (${format}, ${order}), which then follows its box`, async () => {
				const of = format === "pptx" ? PPTX : ODP
				const shapes = [...order].map(key => of[key as keyof typeof of]).join("")
				const d = await driveSession(
					format === "pptx" ? buildPptx({ slides: [{ shapes }] }) : odpBytes({ body: page(shapes) }),
					format
				)
				const deck = d.session.deck
				const slide = deck.slides[0] as SlideRef
				const [node] = await (format === "pptx" ? pptxParts(deck) : odpParts(deck))!.parseAll().then(() => [deck.nodes.get(slide)])
				const state = (): unknown =>
					structuredClone(
						node?.shapes.map(({ name, connection, props, xfrm: box }) => ({ name, connection, geometry: props?.geometry, box }))
					)
				const before = state()

				expect(await d.command(TO_4X3)).toMatchObject({ ok: true })

				const sized = state()

				for (let round = 0; round < 2; round++) {
					expect(await d.undo()).toMatchObject({ ok: true, dirty: false })
					expect(state()).toEqual(before)
					expect(await d.redo()).toMatchObject({ ok: true })
					expect(state()).toEqual(sized)
				}

				await d.undo()

				const b = node?.shapes.find(shape => shape.name === "B")
				const line = (): Xfrm | undefined => node?.shapes.find(shape => shape.name === "C")?.xfrm
				const width = line()?.cx ?? 0

				expect(
					await d.command({
						family: "shape",
						kind: "setXfrm",
						target: { slide, id: b?.id ?? 0 },
						xfrm: { ...(b?.xfrm as Xfrm), x: (b?.xfrm?.x ?? 0) + 720_000 }
					})
				).toMatchObject({ ok: true })
				expect(line()?.cx).toBe(width + 720_000)
			})

	it("leaves a locked motion path where it is", async () => {
		const h = await authoringHarness()
		const slide = h.session.deck.slides[0] as SlideRef
		const motion = async () => motionBehaviors((await h.slide(0)).timing).at(-1)
		const preset = customPathPreset(writeEditablePath(linePath({ x: 0, y: 0 }, { x: 0.2, y: 0 })))

		const effects = slideEffects((await h.slide(0)).timing)

		if (effects.kind === "unsupported") throw new Error(effects.detail)

		const added = addEffectsOp(slide, effects.rows, [{ id: 4 }], { preset, aspect: 16 / 9 })

		if (added === undefined) throw new Error("no effect")

		await run(h, added)

		const made = await motion()

		if (made?.path === undefined) throw new Error("no path")

		await run(h, { family: "motionPath", kind: "setPath", slide, node: made.node, path: made.path, pathEditMode: "fixed" })

		const locked = await motion()

		await run(h, TO_4X3)
		expect(await motion()).toEqual(locked)
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(await motion()).toEqual(locked)
		h.close()
	})
})
