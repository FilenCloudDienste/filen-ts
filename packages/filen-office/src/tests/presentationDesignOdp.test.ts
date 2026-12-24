import { describe, expect, it } from "vitest"
import { encodePng } from "../core/metafile/dib"
import { bytesSource } from "../core/opc/index"
import { openOdp } from "../core/odp/read/document"
import { backgroundOp } from "../core/presentation/edit/commands/design"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Background, Deck, ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { zipParts, type TemplatePart } from "../core/templates/zip"
import { designOdp } from "./presentationDesignFixtures"
import { driveSession } from "./odpWriteDrive"
import { entriesOf } from "./odpWriteFixtures"
import { text } from "./pptxWriteFixtures"

// Backgrounds that need a drawing resource (gradient, pattern, picture) and gallery themes on an ODP deck: written
// into styles.xml (resources, master pages) and content.xml (page styles, master references), read back by our
// reader as the session had them, undone, and saved again.

type Drive = Awaited<ReturnType<typeof driveSession>>

async function run(d: Drive, op: DeckOp): Promise<void> {
	const result = await d.command(op)

	if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`)
}

async function saved(d: Drive): Promise<Uint8Array> {
	const outcome = await d.save()

	if (outcome.result.kind !== "written" || outcome.bytes === undefined) throw new Error(`not written: ${JSON.stringify(outcome.result)}`)

	return outcome.bytes
}

async function reopen(bytes: Uint8Array): Promise<{ readonly deck: Deck; readonly slides: SlideNode[] }> {
	const opened = await openOdp(bytesSource(bytes))

	if (opened.kind !== "opened") throw new Error(JSON.stringify(opened))

	const slides: SlideNode[] = []

	for (const ref of opened.deck.slides) slides.push(await opened.parts.slide(ref))

	return { deck: opened.deck, slides }
}

function masterOf(deck: Deck, slide: SlideNode): SlideNode | undefined {
	const layout = slide.parent === undefined ? undefined : deck.nodes.get(slide.parent)
	const ref = layout?.kind === "master" ? layout.ref : layout?.parent

	return ref === undefined ? undefined : deck.nodes.get(ref)
}

function png(rgb: readonly [number, number, number], size = 4): Uint8Array {
	const pixels = new Uint8Array(size * size * 4)

	for (let k = 0; k < size * size; k++) pixels.set([...rgb, 255], k * 4)

	return encodePng(pixels, size, size)
}

// A deck whose pages show a fixed date, a footer and the slide number.
function footedOdp(): Promise<Uint8Array> {
	return designOdp(2, markup =>
		markup
			.replace(
				"</office:automatic-styles>",
				'<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties presentation:display-date-time="true" presentation:display-footer="true" presentation:display-page-number="true"/></style:style></office:automatic-styles>'
			)
			.replace(
				"<office:presentation>",
				'<office:presentation><presentation:footer-decl presentation:name="ftr1">Footer text</presentation:footer-decl>' +
					'<presentation:date-time-decl presentation:name="dtd1" presentation:source="fixed">1 May</presentation:date-time-decl>'
			)
			.replace(
				/<draw:page /gu,
				'<draw:page draw:style-name="dp1" presentation:use-footer-name="ftr1" presentation:use-date-time-name="dtd1" '
			)
	)
}

// The master's footers each slide shows, without what a reading numbers anew (sources, shape and field ids), their
// boxes to 0.01 cm (the file's lengths are rounded).
function shownFooters(slides: readonly (SlideNode | undefined)[]): unknown[] {
	return slides.map(slide =>
		(slide?.shapes ?? [])
			.filter(shape => shape.synthetic === true)
			.map(({ ph, xfrm, text }) => ({
				type: ph?.type,
				box: xfrm === undefined ? undefined : [xfrm.x, xfrm.y, xfrm.cx, xfrm.cy].map(length => Math.round(length / 3600)),
				levels: text?.lstStyle?.levels,
				paragraphs: text?.paragraphs.map(paragraph =>
					paragraph.runs.map(run => (run.kind === "fld" ? { ...run, id: undefined, text: undefined } : run))
				)
			}))
	)
}

function liveSlides(deck: Deck): (SlideNode | undefined)[] {
	return deck.slides.map(ref => deck.nodes.get(ref))
}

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

describe("a gradient, pattern or picture background on an ODP deck", () => {
	it("writes a gradient as a named draw:gradient of styles.xml that the page style names, and reads it back", async () => {
		const bytes = await designOdp(2)
		const d = await driveSession(bytes)
		const page = d.session.deck.slides[1]

		if (page === undefined) throw new Error("no page")

		await run(d, { family: "design", kind: "setBackground", slides: [page], background: GRADIENT })

		const out = await saved(d)
		const entries = await entriesOf(out)
		const styles = text(entries.get("styles.xml"))
		const content = text(entries.get("content.xml"))
		const name =
			/<draw:gradient draw:name="([^"]+)" draw:style="linear"[^>]*draw:start-color="#112233" draw:end-color="#aabbcc"/iu.exec(
				styles
			)?.[1]

		expect(name).toBeDefined()
		const properties = /<style:drawing-page-properties [^>]*>/u.exec(content)?.[0] ?? ""

		expect(properties).toContain('draw:fill="gradient"')
		expect(properties).toContain(`draw:fill-gradient-name="${name ?? ""}"`)

		const read = await reopen(out)
		const fill = read.slides[1]?.background?.kind === "fill" ? read.slides[1].background.fill : undefined

		expect(fill).toMatchObject({
			kind: "gradient",
			stops: [
				{ pos: 0, color: { kind: "srgb", rgb: "112233" } },
				{ pos: 100_000, color: { kind: "srgb", rgb: "AABBCC" } }
			],
			linear: { angle: 5_400_000 }
		})
		expect(read.slides[0]?.background).toBeUndefined()
	})

	it("stores a picture applied to every page once, in Pictures/ with its manifest entry, and every page shows it", async () => {
		const bytes = await designOdp(4)
		const d = await driveSession(bytes)
		const image = png([200, 30, 30])

		await run(d, {
			family: "design",
			kind: "setBackground",
			slides: "all",
			background: { kind: "fill", fill: { kind: "picture", stretch: { l: 0, t: 0, r: 0, b: 0 } } },
			image: { bytes: image, contentType: "image/png", width: 4, height: 4 }
		})

		const out = await saved(d)
		const entries = await entriesOf(out)
		const pictures = [...entries.keys()].filter(name => name.startsWith("Pictures/"))
		const stored = pictures.filter(name => {
			const entry = entries.get(name)

			return entry !== undefined && entry.length === image.length && entry.every((byte, k) => byte === image[k])
		})

		expect(stored).toHaveLength(1)
		expect(text(entries.get("META-INF/manifest.xml"))).toContain(`manifest:full-path="${stored[0] ?? ""}"`)
		expect(text(entries.get("styles.xml")).match(/<draw:fill-image /gu)).toHaveLength(1)

		const read = await reopen(out)

		for (const slide of read.slides)
			expect(slide.background).toEqual({ kind: "fill", fill: { kind: "picture", part: `/${stored[0] ?? ""}` } })
	})

	it("writes a pattern as LibreOffice's pattern fill, its tile repeated, and a second save keeps one tile", async () => {
		const bytes = await designOdp(3)
		const d = await driveSession(bytes)
		const pattern: Background = {
			kind: "fill",
			fill: { kind: "pattern", preset: "dkUpDiag", fg: { kind: "srgb", rgb: "000080" }, bg: { kind: "srgb", rgb: "FFFFFF" } }
		}

		await run(d, { family: "design", kind: "setBackground", slides: "all", background: pattern })

		const out = await saved(d)
		const entries = await entriesOf(out)
		const tiles = [...entries.keys()].filter(name => name.startsWith("Pictures/"))

		expect(tiles).toHaveLength(1)
		const properties = /<style:drawing-page-properties [^>]*>/u.exec(text(entries.get("content.xml")))?.[0] ?? ""

		expect(properties).toContain('draw:fill="bitmap"')
		expect(properties).toContain('style:repeat="repeat"')

		const read = await reopen(out)

		for (const slide of read.slides)
			expect(slide.background).toMatchObject({ kind: "fill", fill: { kind: "picture", part: `/${tiles[0] ?? ""}`, tile: {} } })

		// A change elsewhere: the backgrounds stay as written, nothing added.
		await run(d, { family: "design", kind: "setBackground", slides: [d.session.deck.slides[0] as never], background: GRADIENT })

		const again = await entriesOf(await saved(d))

		expect([...again.keys()].filter(name => name.startsWith("Pictures/"))).toEqual(tiles)
	})

	it("puts the page's own background back on undo, after a save", async () => {
		const bytes = await designOdp(2)
		const d = await driveSession(bytes)

		await run(d, { family: "design", kind: "setBackground", slides: "all", background: GRADIENT })
		await saved(d)

		const undone = await d.undo()

		expect(undone.ok).toBe(true)

		const read = await reopen(await saved(d))

		for (const slide of read.slides) expect(slide.background).toBeUndefined()
	})

	it("hides the background objects alone, the page's own gradient staying, and shows them again on undo", async () => {
		const first = await driveSession(await designOdp(2))

		await run(first, { family: "design", kind: "setBackground", slides: "all", background: GRADIENT })

		const bytes = await saved(first)
		const source = await reopen(bytes)
		const d = await driveSession(bytes)

		await run(d, backgroundOp(d.session.deck.slides, undefined, { hideGraphics: true, keepBackground: true }))

		const hidden = await reopen(await saved(d))

		expect(source.slides[0]?.background).toMatchObject({ kind: "fill", fill: { kind: "gradient" } })

		for (const [index, slide] of hidden.slides.entries()) {
			expect(slide.background).toEqual(source.slides[index]?.background)
			expect(slide.showMasterShapes).toBe(false)
		}

		expect((await d.undo()).ok).toBe(true)

		const back = await entriesOf(await saved(d))
		const before = await entriesOf(bytes)

		for (const name of ["content.xml", "styles.xml"]) expect(text(back.get(name)), name).toBe(text(before.get(name)))
	})

	it("refuses a gradient ODF holds only nearly (more than two stops), never writing it changed", async () => {
		const bytes = await designOdp(2)
		const d = await driveSession(bytes)
		const page = d.session.deck.slides[1]

		if (page === undefined) throw new Error("no page")

		await run(d, {
			family: "design",
			kind: "setBackground",
			slides: [page],
			background: {
				kind: "fill",
				fill: {
					kind: "gradient",
					stops: [
						{ pos: 0, color: { kind: "srgb", rgb: "000000" } },
						{ pos: 30_000, color: { kind: "srgb", rgb: "FF0000" } },
						{ pos: 100_000, color: { kind: "srgb", rgb: "FFFFFF" } }
					]
				}
			}
		})

		expect((await d.save()).result).toMatchObject({ kind: "refused", reason: "unsupported" })
	})
})

describe("a gallery theme on an ODP deck", () => {
	it("adds its master page with its styles, moves every page onto it, and the file reads back with it", async () => {
		const bytes = await designOdp(3)
		const d = await driveSession(bytes)
		const deck = d.session.deck

		await run(d, { family: "design", kind: "setTheme", theme: { kind: "gallery", id: "slate", variant: 1 }, slides: [...deck.slides] })

		expect(deck.masters).toHaveLength(3)

		const master = deck.nodes.get(deck.masters[2] as never)

		expect(master?.name).toBe("Filen slate 2")
		expect(master?.background).toBeDefined()
		expect(master?.shapes.length).toBeGreaterThan(0)

		for (const ref of deck.slides) expect(masterOf(deck, deck.nodes.get(ref) as SlideNode)?.ref).toBe(master?.ref)

		const out = await saved(d)
		const entries = await entriesOf(out)
		const styles = text(entries.get("styles.xml"))
		const pageName = /<style:master-page style:name="(Filen\d+)" style:display-name="Filen slate 2"/u.exec(styles)?.[1]

		expect(pageName).toBeDefined()
		expect(styles).toContain(`style:name="${pageName ?? ""}-title"`)
		expect(text(entries.get("content.xml")).match(new RegExp(`draw:master-page-name="${pageName ?? ""}"`, "gu"))).toHaveLength(3)

		const read = await reopen(out)

		expect(read.deck.masters.map(ref => read.deck.nodes.get(ref)?.name)).toEqual(deck.masters.map(ref => deck.nodes.get(ref)?.name))

		for (const slide of read.slides) expect(masterOf(read.deck, slide)?.name).toBe("Filen slate 2")

		const readMaster = read.deck.nodes.get(read.deck.masters[2] as never)

		expect(readMaster?.background).toEqual(master?.background)
	})

	it("keeps the date, footer text and slide number the pages show, from the new master's frames", async () => {
		const bytes = await footedOdp()
		const d = await driveSession(bytes)

		await run(d, {
			family: "design",
			kind: "setTheme",
			theme: { kind: "gallery", id: "slate", variant: 3 },
			slides: [...d.session.deck.slides]
		})

		const read = await reopen(await saved(d))

		expect(read.slides).toHaveLength(2)

		for (const slide of read.slides) {
			const footers = slide.shapes.filter(shape => shape.synthetic === true)
			const runs = footers.map(shape => shape.text?.paragraphs.flatMap(paragraph => paragraph.runs))

			expect(masterOf(read.deck, slide)?.name).toBe("Filen slate 4")
			expect(footers.map(shape => shape.ph?.type)).toEqual(["dt", "ftr", "sldNum"])
			expect(runs).toMatchObject([[{ text: "1 May" }], [{ kind: "r", text: "Footer text" }], [{ kind: "fld", type: "slidenum" }]])
		}
	})

	it("shows the new master's footers before a save as the saved file does, and the old ones again on undo", async () => {
		const d = await driveSession(await footedOdp())
		const deck = d.session.deck
		const theme = { kind: "gallery", id: "harbor", variant: 3 } as const

		await run(d, { family: "design", kind: "setTheme", theme: { kind: "gallery", id: "slate", variant: 0 }, slides: [...deck.slides] })

		const shapes = (): unknown[] => liveSlides(deck).map(slide => slide?.shapes.map(({ id, name }) => [id, name]))
		const before = [shapes(), shownFooters(liveSlides(deck))]

		await run(d, { family: "design", kind: "setTheme", theme, slides: [...deck.slides] })

		const after = [shapes(), shownFooters(liveSlides(deck))]

		// The dark variant's text colour, not the light one's.
		expect(JSON.stringify(before[1]).toLowerCase()).toContain("334155")
		expect(JSON.stringify(after[1]).toLowerCase()).not.toContain("334155")
		expect(JSON.stringify(after[1]).toLowerCase()).toContain("f4f8fb")

		expect(shownFooters(liveSlides(deck))).toEqual(shownFooters((await reopen(await saved(d))).slides))

		expect((await d.undo()).ok).toBe(true)
		expect([shapes(), shownFooters(liveSlides(deck))]).toEqual(before)
		expect(shownFooters(liveSlides(deck))).toEqual(shownFooters((await reopen(await saved(d))).slides))

		expect((await d.redo()).ok).toBe(true)
		expect([shapes(), shownFooters(liveSlides(deck))]).toEqual(after)
	})

	it.each(["none", "ensureFit"] as const)(
		"shows a file master's and a gallery master's footers at a new slide size (%s)",
		async scale => {
			const d = await driveSession(await footedOdp())
			const deck = d.session.deck
			const [first, second] = deck.slides
			const slate = deck.nodes.get(deck.masters[1] as SlideRef)

			if (first === undefined || second === undefined || slate === undefined) throw new Error("no slides")

			await run(d, { family: "design", kind: "setTheme", theme: { kind: "gallery", id: "harbor", variant: 3 }, slides: [first] })

			const before = shownFooters(liveSlides(deck))

			await run(d, { family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale })
			await run(d, {
				family: "design",
				kind: "setTheme",
				theme: { kind: "deck", part: `/styles.xml#${slate.name ?? ""}` },
				slides: [second]
			})

			const read = shownFooters((await reopen(await saved(d))).slides)

			expect(shownFooters(liveSlides(deck))).toEqual(read)

			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(shownFooters(liveSlides(deck))).toEqual(before)
		}
	)

	it.each(["none", "ensureFit", "maximize"] as const)(
		"keeps every shape at its place among a gallery master's footers through a slide size change and its undo (%s)",
		async scale => {
			const d = await driveSession(await footedOdp())
			const deck = d.session.deck
			const [slide] = deck.slides

			if (slide === undefined) throw new Error("no slide")

			// Without the sources, which a redo numbers anew.
			const shapes = (): ShapeNode[] =>
				JSON.parse(
					JSON.stringify(deck.nodes.get(slide)?.shapes ?? [], (key, value: unknown) => (key === "src" ? undefined : value))
				) as ShapeNode[]
			const names = (): string[] => shapes().map(shape => shape.name)

			await run(d, {
				family: "design",
				kind: "setTheme",
				theme: { kind: "gallery", id: "harbor", variant: 3 },
				slides: [...deck.slides]
			})

			for (const [at, name] of ["A", "B", "C"].entries())
				await run(d, {
					family: "shape",
					kind: "insert",
					slide,
					shape: {
						id: 50 + at,
						name,
						kind: "sp",
						hidden: false,
						props: { geometry: { kind: "preset", preset: "rect", guides: [] } },
						xfrm: { x: 1_000_000, y: 1_000_000, cx: 2_000_000, cy: 700_000, rot: 0, flipH: false, flipV: false },
						text: {
							bodyPr: {},
							paragraphs: [
								{
									pPr: {},
									runs: [
										{ kind: "r", text: "Large", rPr: { sz: 4000, b: true } },
										{ kind: "r", text: "small", rPr: { sz: 2000 } }
									]
								}
							]
						}
					}
				})

			const inserted = names()

			// The new shapes stand after the footers.
			expect(inserted.slice(-3)).toEqual(["A", "B", "C"])

			await run(d, { family: "shape", kind: "zOrder", slide, shapes: [51], to: "forward" })

			const before = shapes()

			await run(d, { family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale })

			const after = shapes()

			expect(after.map(shape => shape.name)).toEqual(before.map(shape => shape.name))

			expect(await d.undo()).toMatchObject({ ok: true })
			expect(shapes()).toEqual(before)
			expect(await d.redo()).toMatchObject({ ok: true })
			expect(shapes()).toEqual(after)
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(shapes()).toEqual(before)

			const read = await reopen(await saved(d))
			const sizes = read.slides[0]?.shapes
				.filter(shape => ["A", "B", "C"].includes(shape.name))
				.map(shape => [shape.name, shape.text?.paragraphs[0]?.runs.map(run => (run.kind === "opaque" ? undefined : run.rPr.sz))])

			expect(sizes).toEqual(["A", "C", "B"].map(name => [name, [4000, 2000]]))

			expect(await d.undo()).toMatchObject({ ok: true })
			expect(names()).toEqual(inserted)
		}
	)

	it.each([
		["back to the file's size", false],
		["after a save, its undo and another scale", true]
	] as const)("writes the file's masters where a second size change put them (%s)", async (_, undone) => {
		const d = await driveSession(await designOdp(2))
		const deck = d.session.deck
		const { cx, cy } = deck.size
		const masters = (of: Deck): unknown[] =>
			of.masters.map(ref =>
				of.nodes
					.get(ref)
					?.shapes.map(({ xfrm, text }) => [
						xfrm === undefined ? undefined : [xfrm.x, xfrm.y, xfrm.cx, xfrm.cy].map(length => Math.round(length / 3600)),
						text?.lstStyle?.levels[0]?.defRPr?.sz
					])
			)

		await run(d, { family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale: "ensureFit" })

		if (undone) {
			await saved(d)
			expect(await d.undo()).toMatchObject({ ok: true })
			await run(d, { family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale: "maximize" })
		} else await run(d, { family: "design", kind: "setSize", cx, cy, scale: "ensureFit" })

		expect(masters((await reopen(await saved(d))).deck)).toEqual(masters(deck))
	})

	it("shows a gallery master's footers on a page added to it, and on a page a layout of it moves there", async () => {
		const d = await driveSession(await footedOdp())
		const deck = d.session.deck
		const [first, second] = deck.slides

		if (first === undefined || second === undefined) throw new Error("no slides")

		await run(d, { family: "design", kind: "setTheme", theme: { kind: "gallery", id: "harbor", variant: 3 }, slides: [first] })

		const layout = deck.nodes.get(first)?.parent
		const before = structuredClone(deck.nodes.get(second)?.shapes)

		if (layout === undefined) throw new Error("no layout")

		await run(d, { family: "slide", kind: "setLayout", slide: second, layout })
		expect((await d.undo()).ok).toBe(true)
		expect(deck.nodes.get(second)?.shapes).toEqual(before)
		expect((await d.redo()).ok).toBe(true)
		await run(d, { family: "slide", kind: "add", layout, at: 1 })

		const live = shownFooters(liveSlides(deck))

		expect(live).toHaveLength(3)
		expect(live[0]).toHaveLength(3)
		expect(live[1]).toEqual(live[0])
		expect(live[2]).toEqual(live[0])
		expect(live).toEqual(shownFooters((await reopen(await saved(d))).slides))
	})

	it("undoes to the file's master and the next save takes the gallery master page out again", async () => {
		const bytes = await designOdp(2)
		const d = await driveSession(bytes)
		const deck = d.session.deck
		const original = text((await entriesOf(bytes)).get("styles.xml"))

		await run(d, { family: "design", kind: "setTheme", theme: { kind: "gallery", id: "slate", variant: 0 }, slides: [...deck.slides] })
		await saved(d)

		const undone = await d.undo()

		expect(undone.ok).toBe(true)
		expect(deck.masters).toHaveLength(2)

		const out = await saved(d)
		const styles = text((await entriesOf(out)).get("styles.xml"))

		expect(styles).not.toContain('style:display-name="Filen slate 1"')
		expect(styles.match(/<style:master-page /gu)?.length).toBe(original.match(/<style:master-page /gu)?.length)

		const read = await reopen(out)

		// Back on the file's own master page (shown by its display name, the template's theme and variant).
		for (const slide of read.slides) expect(masterOf(read.deck, slide)?.name).toBe("Filen filen 1")

		const redone = await d.redo()

		expect(redone.ok).toBe(true)

		const back = await reopen(await saved(d))

		for (const slide of back.slides) expect(masterOf(back.deck, slide)?.name).toBe("Filen slate 1")
	})

	it("applies a variant as another master page and writes the gallery master again at a new slide size", async () => {
		const bytes = await designOdp(2)
		const d = await driveSession(bytes)
		const deck = d.session.deck

		await run(d, { family: "design", kind: "setTheme", theme: { kind: "gallery", id: "slate", variant: 0 }, slides: [...deck.slides] })
		await saved(d)

		const gallery = deck.masters[2]

		if (gallery === undefined) throw new Error("no gallery master")

		await run(d, { family: "design", kind: "setVariant", master: gallery, variant: 2 })
		await run(d, { family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale: "none" })

		const out = await saved(d)
		const styles = text((await entriesOf(out)).get("styles.xml"))

		expect(styles).toContain('style:display-name="Filen slate 3"')
		expect(styles).not.toContain('style:display-name="Filen slate 1"')

		const read = await reopen(out)

		expect(read.deck.size).toEqual({ cx: 9_144_000, cy: 6_858_000 })

		for (const slide of read.slides) expect(masterOf(read.deck, slide)?.name).toBe("Filen slate 3")
	})
})

describe("a presentation object whose style derives from another master's class style", () => {
	// The deck's "Filen" title style without a colour and "Slate"'s red: page 1 moved onto Slate, its title's style
	// still deriving from Filen-title.
	async function variant(master: string): Promise<SlideNode> {
		const entries = await entriesOf(await designOdp(1))
		const parts: TemplatePart[] = []

		for (const [name, data] of entries) {
			if (name === "mimetype") {
				parts.push([name, text(data), "stored"])

				continue
			}

			let markup = text(data).replace(/^<\?xml[^>]*>\s*/u, "")

			if (name === "styles.xml")
				markup = markup
					.replace(/(<style:style style:name="Filen-title"[\s\S]*?<style:text-properties )fo:color="[^"]*" /u, "$1")
					.replace(
						/(<style:style style:name="Slate-title"[\s\S]*?<style:text-properties )fo:color="[^"]*"/u,
						'$1fo:color="#ff0000"'
					)
			if (name === "content.xml") markup = markup.replace('draw:master-page-name="Filen"', `draw:master-page-name="${master}"`)

			parts.push([name, markup])
		}

		const read = await reopen(await zipParts(parts))

		return read.slides[0] as SlideNode
	}

	it("reads it with that style alone, as LibreOffice does: the page's master adds nothing under it", async () => {
		const own = await variant("Filen")
		const moved = await variant("Slate")
		const title = (slide: SlideNode): unknown => {
			const shape = slide.shapes.find(each => each.ph?.type === "title")

			return { text: shape?.text, props: shape?.props }
		}

		expect(JSON.stringify(title(moved))).not.toContain("FF0000")
		expect(title(moved)).toEqual(title(own))
	})
})
