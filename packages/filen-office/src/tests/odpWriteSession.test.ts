import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { MessageChannel } from "node:worker_threads"
import { describe, expect, it } from "vitest"
import { ZipArchive, bytesSource, memorySink, planZip, writeZip } from "../core/opc/index"
import { proveOdpSlide } from "../core/odp/write/proof"
import { odpSnapshot, writeOdpSnapshot } from "../core/odp/write/save"
import { odpWriteSource } from "../core/odp/write/source"
import { copiedPageDiffers } from "../core/odp/write/splice"
import type { PptxSaveOutcome } from "../core/pptx/write/types"
import { refused, type Deck, type ShapeNode, type SlideNode, type SlideRef } from "../core/presentation/model"
import { odpParts } from "../dom/presentation/engine/open/odp"
import { SAVE_DEPENDENCIES } from "../dom/presentation/engine/save"
import { saveHistoryOf, saveSession, type SaveDependencies } from "../dom/presentation/save"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { buildPptx, sp, xfrm } from "./pptxFixtures"
import { CORPUS_DIR } from "./corpusDir"
import { insertPictureOp, insertShapeOp, SHAPE_GALLERY } from "../core/presentation/edit/commands/insert"
import { odpBytes } from "./odpFixtures"
import { driveSession } from "./odpWriteDrive"
import { ODP_DECK, changes, entriesOf, odpDeck, openOdpDeck, shapeNamed, slideAt, text, touched } from "./odpWriteFixtures"

// The ODP writer through the engine's session: undo of saved shape deletes, pages that jump to other pages through
// gate 1 and gate 2, the scope of a refused save's revert, and random edit/undo/save chains.

type Session = Awaited<ReturnType<typeof driveSession>>

async function slide(session: Session, index: number): Promise<SlideNode> {
	const ref = session.session.deck.slides[index] as SlideRef

	return odpParts(session.session.deck)?.slide(ref) as Promise<SlideNode>
}

async function pageNames(bytes: Uint8Array): Promise<string[]> {
	return [...text((await entriesOf(bytes)).get("content.xml")).matchAll(/<draw:page [^>]*draw:name="([^"]*)"/gu)].map(m => m[1] ?? "")
}

// Per page of a deck, its shape names in order (groups with their members).
function shapeNames(deck: Deck, nodes: readonly (SlideNode | undefined)[]): string[][] {
	const names = (shapes: SlideNode["shapes"]): string[] =>
		shapes.filter(shape => shape.synthetic !== true).flatMap(shape => [shape.name, ...names(shape.children ?? [])])

	return deck.slides.map((_, k) => names(nodes[k]?.shapes ?? []))
}

describe("ODP saves of shape deletes and their undo", () => {
	for (const name of ["Box", "Title", "Group", "Line"])
		it(`saves the undo of a saved delete of ${name}, and every later save of the session`, async () => {
			const h = await driveSession(odpDeck())
			const intro = await slide(h, 0)
			const target = shapeNamed(intro, name)

			expect(await h.command({ family: "shape", kind: "delete", slide: intro.ref, shapes: [target.id] })).toMatchObject({ ok: true })
			expect((await h.save()).result.kind).toBe("written")
			expect(await h.undo()).toMatchObject({ ok: true })
			expect((await h.save()).result.kind).toBe("written")

			const end = await slide(h, 2)
			const title = shapeNamed(end, "Title3")

			await h.command({ family: "shape", kind: "setXfrm", target: { slide: end.ref, id: title.id }, xfrm: { ...title.xfrm!, x: 0 } })

			const restored = shapeNamed(h.session.deck.nodes.get(intro.ref)!, name)

			if (restored.xfrm !== undefined)
				await h.command({
					family: "shape",
					kind: "setXfrm",
					target: { slide: intro.ref, id: restored.id },
					xfrm: { ...restored.xfrm, x: restored.xfrm.x + 12700 }
				})

			const later = await h.save()

			expect(later.result.kind).toBe("written")

			const back = await openOdpDeck(later.bytes!)
			const moved = shapeNamed(slideAt(back, 0), name)

			if (restored.xfrm !== undefined) expect(Math.abs((moved.xfrm?.x ?? 0) - restored.xfrm.x)).toBeLessThanOrEqual(2)
		})

	it("saves a restored shape that a later edit on its page moved, without a save between", async () => {
		const h = await driveSession(odpDeck())
		const intro = await slide(h, 0)

		await h.command({ family: "shape", kind: "delete", slide: intro.ref, shapes: [shapeNamed(intro, "Box").id] })
		await h.undo()

		const title = shapeNamed(h.session.deck.nodes.get(intro.ref)!, "Title")

		await h.command({ family: "shape", kind: "setXfrm", target: { slide: intro.ref, id: title.id }, xfrm: { ...title.xfrm!, x: 0 } })

		expect((await h.save()).result.kind).toBe("written")
	})
})

describe("ODP duplicates of a shape whose markup the writer does not write again", () => {
	for (const first of [true, false])
		it(`copies its markup, ${first ? "before" : "after"} another edit of its page`, async () => {
			const skewed =
				'<draw:frame draw:name="Skewed" svg:width="4cm" svg:height="2cm" draw:transform="skewX (0.3) translate (2cm 2cm)"><draw:text-box><text:p>Skewed</text:p></draw:text-box></draw:frame>'
			const plain =
				'<draw:frame draw:name="Plain" svg:x="1cm" svg:y="8cm" svg:width="4cm" svg:height="2cm"><draw:text-box><text:p>Plain</text:p></draw:text-box></draw:frame>'
			const h = await driveSession(
				odpBytes({ body: `<draw:page draw:name="One" draw:master-page-name="M">${skewed}${plain}</draw:page>` })
			)
			const { ref } = await slide(h, 0)
			const duplicate = async (name: string): Promise<unknown> =>
				h.command({
					family: "shape",
					kind: "duplicate",
					slide: ref,
					shapes: [shapeNamed(await slide(h, 0), name).id],
					dx: 0,
					dy: 0
				})

			if (!first) expect(await duplicate("Plain")).toMatchObject({ ok: true })

			expect(await duplicate("Skewed")).toMatchObject({ ok: true })

			const { result, bytes } = await h.save()

			expect(result.kind).toBe("written")
			expect(text((await entriesOf(bytes as Uint8Array)).get("content.xml")).match(/skewX/gu)).toHaveLength(2)
		})
})

describe("ODP pages that jump to other pages", () => {
	it("proves a shape linked to another page and a text link without locking them", async () => {
		const opened = await openOdpDeck(odpDeck())
		const middle = slideAt(opened, 1)
		const tally = proveOdpSlide({ deck: opened.deck, slide: middle, source: odpWriteSource(opened.parts) })

		expect(tally.failures).toEqual({})
		expect([shapeNamed(middle, "Jump").lock, shapeNamed(middle, "Title2").lock]).toEqual([undefined, undefined])
	})

	it("saves a duplicate of a page holding a jump, and a page whose jump target moved", async () => {
		const h = await driveSession(odpDeck())
		const middle = await slide(h, 1)

		await h.command({ family: "slide", kind: "duplicate", slide: middle.ref })

		const duplicated = await h.save()

		expect(duplicated.result.kind).toBe("written")
		expect(await pageNames(duplicated.bytes!)).toHaveLength(4)

		const intro = await slide(h, 0)

		await h.command({ family: "slide", kind: "delete", slides: [intro.ref] })

		const title = shapeNamed(h.session.deck.nodes.get(middle.ref)!, "Title2")

		await h.command({ family: "shape", kind: "setXfrm", target: { slide: middle.ref, id: title.id }, xfrm: { ...title.xfrm!, x: 0 } })

		const moved = await h.save()

		expect(moved.result.kind).toBe("written")
		expect(text((await entriesOf(moved.bytes!)).get("content.xml"))).toContain('xlink:href="#End"')
	})
})

describe("an ODP save refused on one page", () => {
	it("names the page's model part in the refusal", async () => {
		const opened = await openOdpDeck(odpDeck())
		const middle = touched(slideAt(opened, 1))
		const title = shapeNamed(middle, "Title2")

		title.xfrm = { ...title.xfrm!, x: title.xfrm!.x + 12700 }

		const snapshot = await odpSnapshot({ deck: opened.deck, source: { parts: opened.parts }, changes: changes(), revision: 1 })

		if ("reason" in snapshot) throw new Error(snapshot.detail)

		// The page as the snapshot holds it is not what was written (a writer that wrote another state).
		shapeNamed(snapshot.expected.get(middle.ref)?.node as SlideNode, "Jump").name = "Elsewhere"

		const outcome = (await writeOdpSnapshot(snapshot, memorySink())) as PptxSaveOutcome

		expect(outcome).toMatchObject({ kind: "refused", reason: "proofFailed" })
		expect(outcome.kind === "refused" ? outcome.detail : "").toContain(`(${middle.part})`)
	})

	it("an edit made after the snapshot is the next save's: the write is proved against the state the snapshot saw", async () => {
		const opened = await openOdpDeck(odpDeck())
		const middle = touched(slideAt(opened, 1))
		const title = shapeNamed(middle, "Title2")

		title.xfrm = { ...title.xfrm!, x: title.xfrm!.x + 12700 }

		const snapshot = await odpSnapshot({ deck: opened.deck, source: { parts: opened.parts }, changes: changes(), revision: 1 })

		if ("reason" in snapshot) throw new Error(snapshot.detail)

		shapeNamed(middle, "Jump").name = "Elsewhere"
		title.xfrm = { ...title.xfrm, x: title.xfrm.x + 12700 }

		expect(await writeOdpSnapshot(snapshot, memorySink())).toMatchObject({ kind: "written" })
	})

	it("reverts only the steps of the page a refused save names, keeping an edit on another page", async () => {
		const events: { type: string; notice?: { kind: string; ops: number } }[] = []
		const h = await driveSession(odpDeck(), "odp", events)
		const intro = await slide(h, 0)
		const middle = await slide(h, 1)
		const box = shapeNamed(intro, "Box")
		const jump = shapeNamed(middle, "Jump")

		await h.command({ family: "shape", kind: "setXfrm", target: { slide: intro.ref, id: box.id }, xfrm: { ...box.xfrm!, x: 0 } })
		await h.command({ family: "shape", kind: "setXfrm", target: { slide: middle.ref, id: jump.id }, xfrm: { ...jump.xfrm!, x: 0 } })

		// A writer whose check refuses the middle page, as gate 2 names a page.
		const odp = SAVE_DEPENDENCIES.savers.odp!
		const refusing: SaveDependencies = {
			...SAVE_DEPENDENCIES,
			savers: {
				...SAVE_DEPENDENCIES.savers,
				odp: {
					...odp,
					writer: {
						...odp.writer,
						write: () =>
							Promise.resolve(refused("proofFailed", `page 2 (${middle.part}) reads back differently: shape 1 (Jump) box`))
					}
				}
			}
		}
		const { port1 } = new MessageChannel()
		const result = await saveSession(h.context, { reason: "user", port: port1 as never }, refusing)

		port1.close()

		expect(result.kind).toBe("refused")
		expect(events.filter(event => event.notice?.kind === "saveReverted").map(event => event.notice?.ops)).toEqual([1])
		expect(shapeNamed(h.session.deck.nodes.get(intro.ref)!, "Box").xfrm?.x).toBe(0)
		expect(shapeNamed(h.session.deck.nodes.get(middle.ref)!, "Jump").xfrm?.x).toBe(jump.xfrm?.x)
	})
})

// The fixture with page backgrounds and a transition on the pages that use dp1 (what a restored page's fields compare).
function dressedDeck(): Uint8Array {
	return odpBytes({
		...ODP_DECK,
		automatic: (ODP_DECK.automatic ?? "").replace(
			'<style:drawing-page-properties presentation:background-visible="true"/>',
			'<style:drawing-page-properties presentation:background-visible="true" draw:fill="solid" draw:fill-color="#336699" smil:type="fade" smil:subtype="crossfade" presentation:transition-speed="medium"/>'
		),
		body: ODP_DECK.body.replace('<draw:page draw:name="Middle"', '<draw:page draw:name="Middle" draw:style-name="dp1"')
	})
}

// A deck whose last page and last shape are the only users of their automatic styles (a delete's save retires them).
function ownStyles(): Uint8Array {
	return odpBytes({
		...ODP_DECK,
		automatic: `${ODP_DECK.automatic ?? ""}<style:style style:name="dpEnd" style:family="drawing-page"><style:drawing-page-properties presentation:background-visible="true" draw:fill="solid" draw:fill-color="#112233" presentation:transition-type="automatic" presentation:duration="PT00H00M05S" presentation:display-footer="true"/></style:style><style:style style:name="grOwn" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#ff0000" draw:stroke="solid" svg:stroke-color="#00ff00" draw:shadow="visible" draw:shadow-offset-x="0.3cm" draw:shadow-offset-y="0.3cm"/></style:style>`,
		body: ODP_DECK.body.replace(
			'<draw:page draw:name="End" draw:master-page-name="M">',
			'<draw:page draw:name="End" draw:style-name="dpEnd" draw:master-page-name="M"><draw:rect draw:name="Own" draw:style-name="grOwn" svg:x="1cm" svg:y="8cm" svg:width="4cm" svg:height="2cm"/>'
		)
	})
}

describe("ODP saves of restored markup whose automatic style a save retired", () => {
	const hide = async (h: Session, ref: SlideRef, hidden: boolean) =>
		expect(await h.command({ family: "slide", kind: "hide", slides: [ref], hidden })).toMatchObject({ ok: true })
	const save = async (h: Session): Promise<Uint8Array> => {
		const saved = await h.save()

		expect(saved.result).toMatchObject({ kind: "written" })

		return saved.bytes as Uint8Array
	}

	for (const [name, before] of [
		["hidden before its delete", true],
		["hidden after the undo of its delete", false]
	] as const)
		it(`keeps the background, transition and footer flag of a slide ${name}`, async () => {
			const h = await driveSession(ownStyles())
			const end = await slide(h, 2)
			const { background, transition } = end

			expect([background, transition]).not.toContain(undefined)
			if (before) await hide(h, end.ref, true)
			expect(await h.command({ family: "slide", kind: "delete", slides: [end.ref] })).toMatchObject({ ok: true })
			await save(h)
			expect(await h.undo()).toMatchObject({ ok: true })
			if (!before) await hide(h, end.ref, true)

			const bytes = await save(h)
			const back = slideAt(await openOdpDeck(bytes), 2)

			expect(back.hidden).toBe(true)
			expect(back.background).toEqual(background)
			expect(back.transition).toEqual(transition)
			expect(text((await entriesOf(bytes)).get("content.xml"))).toContain('presentation:display-footer="true"')
		})

	it("keeps the line and shadow of a restored shape given another fill", async () => {
		const h = await driveSession(ownStyles())
		const end = await slide(h, 2)
		const own = shapeNamed(end, "Own")

		expect(await h.command({ family: "shape", kind: "delete", slide: end.ref, shapes: [own.id] })).toMatchObject({ ok: true })
		await save(h)
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(
			await h.command({
				family: "shape",
				kind: "setProps",
				target: { slide: end.ref, id: own.id },
				props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "0000FF" } } }
			})
		).toMatchObject({ ok: true })

		const back = shapeNamed(slideAt(await openOdpDeck(await save(h)), 2), "Own")

		expect(back.props?.fill).toMatchObject({ kind: "solid", color: { rgb: "0000FF" } })
		expect(back.props?.ln).toEqual(own.props?.ln)
		expect(back.props?.effects).toEqual(own.props?.effects)
	})

	it("lets a shape on a copy of a restored slide be edited", async () => {
		const own =
			'<style:style style:name="grText" style:family="graphic"><style:graphic-properties draw:fill="none" draw:textarea-vertical-align="middle" fo:padding-left="1cm"/></style:style><style:style style:name="pOwn" style:family="paragraph"><style:paragraph-properties fo:text-align="end"/></style:style>'
		const h = await driveSession(
			odpBytes({
				automatic: own,
				body:
					'<draw:page draw:name="One" draw:master-page-name="M"><draw:custom-shape draw:name="Own" draw:style-name="grText" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"><text:p text:style-name="pOwn">Text</text:p><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape></draw:page>' +
					'<draw:page draw:name="Two" draw:master-page-name="M"/>'
			})
		)
		const first = await slide(h, 0)
		const { text: body } = shapeNamed(first, "Own")

		expect(await h.command({ family: "slide", kind: "delete", slides: [first.ref] })).toMatchObject({ ok: true })
		await save(h)
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(await h.command({ family: "slide", kind: "duplicate", slide: first.ref })).toMatchObject({ ok: true })

		const copy = await slide(h, 1)

		expect(
			await h.command({
				family: "shape",
				kind: "setProps",
				target: { slide: copy.ref, id: shapeNamed(copy, "Own").id },
				props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "0000FF" } } }
			})
		).toMatchObject({ ok: true })

		const back = shapeNamed(slideAt(await openOdpDeck(await save(h)), 1), "Own")

		expect(back.props?.fill).toMatchObject({ kind: "solid", color: { rgb: "0000FF" } })
		expect(body?.bodyPr).toMatchObject({ anchor: "ctr" })
		expect(back.text?.bodyPr).toEqual(body?.bodyPr)
		expect(back.text?.paragraphs[0]?.pPr.algn).toBe("r")
	})

	it("keeps what only the file says of a shape copied on a slide deleted, saved and restored", async () => {
		const h = await driveSession(
			odpBytes({
				body:
					'<draw:page draw:name="One" draw:master-page-name="M"><draw:rect draw:name="A" draw:layer="controls" svg:x="1cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"/></draw:page>' +
					'<draw:page draw:name="Two" draw:master-page-name="M"/>'
			})
		)
		const first = await slide(h, 0)
		const shapes = [shapeNamed(first, "A").id]

		expect(await h.command({ family: "shape", kind: "duplicate", slide: first.ref, shapes, dx: 1_800_000, dy: 0 })).toMatchObject({
			ok: true
		})
		expect(await h.command({ family: "slide", kind: "delete", slides: [first.ref] })).toMatchObject({ ok: true })
		await save(h)
		expect(await h.undo()).toMatchObject({ ok: true })

		const bytes = await save(h)
		const content = text((await entriesOf(bytes)).get("content.xml"))

		expect(content.match(/draw:layer="controls"/gu)).toHaveLength(2)
		expect(slideAt(await openOdpDeck(bytes), 0).shapes).toHaveLength(2)
	})

	it("gives a new style no name restored markup has though no style has it", async () => {
		const box = (name: string, x: number): string =>
			`<draw:rect draw:name="${name}" draw:style-name="gr1" svg:x="${String(x)}cm" svg:y="1cm" svg:width="2cm" svg:height="2cm"/>`
		const page = (name: string, shapes: string): string =>
			`<draw:page draw:name="${name}" draw:master-page-name="M">${shapes}</draw:page>`
		const h = await driveSession(odpBytes({ body: page("One", box("A", 1) + box("B", 5)) + page("Two", "") }))
		const first = await slide(h, 0)

		expect(await h.command({ family: "slide", kind: "delete", slides: [first.ref] })).toMatchObject({ ok: true })
		await save(h)
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(
			await h.command({
				family: "shape",
				kind: "setProps",
				target: { slide: first.ref, id: shapeNamed(first, "B").id },
				props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } } }
			})
		).toMatchObject({ ok: true })

		const back = slideAt(await openOdpDeck(await save(h)), 0)

		expect(shapeNamed(back, "A").props?.fill).toBeUndefined()
		expect(shapeNamed(back, "B").props?.fill).toMatchObject({ kind: "solid" })
	})

	it("writes a page edited after the undo of a saved slide size change against the styles that undo put back", async () => {
		const source = ownStyles()
		const h = await driveSession(source)
		const end = await slide(h, 2)

		for (let index = 0; index < 2; index++) await slide(h, index)

		expect(await h.command({ family: "design", kind: "setSize", cx: 9_144_000, cy: 6_858_000, scale: "ensureFit" })).toMatchObject({
			ok: true
		})
		await save(h)
		expect(await h.undo()).toMatchObject({ ok: true })
		await hide(h, end.ref, true)

		const bytes = await save(h)
		const styles = async (each: Uint8Array): Promise<string> => text((await entriesOf(each)).get("styles.xml"))
		const back = slideAt(await openOdpDeck(bytes), 2)
		const was = slideAt(await openOdpDeck(source), 2)

		expect(await styles(bytes)).toBe(await styles(source))
		expect(back.hidden).toBe(true)
		expect(back.background).toEqual(was.background)
		expect(back.transition).toEqual(was.transition)
		expect(shapeNamed(back, "Own").xfrm).toEqual(shapeNamed(was, "Own").xfrm)
		expect(shapeNamed(back, "Own").props).toEqual(shapeNamed(was, "Own").props)
	})
})

// Every "#name" link of a saved deck that names no page of it, with the pages' names.
async function links(bytes: Uint8Array): Promise<{ readonly pages: string[]; readonly dead: string[] }> {
	const content = text((await entriesOf(bytes)).get("content.xml"))
	const pages = await pageNames(bytes)

	return { pages, dead: [...content.matchAll(/xlink:href="#([^"]*)"/gu)].map(m => m[1] ?? "").filter(name => !pages.includes(name)) }
}

describe("ODP pages named by links, duplicated and deleted", () => {
	const remove = (h: Session, ref: SlideRef) => h.command({ family: "slide", kind: "delete", slides: [ref] })

	async function linked(textOnly = true): Promise<{ h: Session; end: SlideRef }> {
		const h = await driveSession(odpDeck())

		for (let index = 0; index < 3; index++) await slide(h, index)

		// Only the text links to the last page: the linking page has nothing else to write.
		if (textOnly) {
			const middle = await slide(h, 1)

			await h.command({ family: "shape", kind: "delete", slide: middle.ref, shapes: [shapeNamed(middle, "Jump").id] })
			expect((await h.save()).result.kind).toBe("written")
		}

		return { h, end: h.session.deck.slides[2] as SlideRef }
	}

	for (const between of [true, false])
		it(`saves a copy kept without its original, ${between ? "saved in between" : "before any save"}`, async () => {
			const { h, end } = await linked()

			expect(await h.command({ family: "slide", kind: "duplicate", slide: end })).toMatchObject({ ok: true })
			if (between) expect((await h.save()).result.kind).toBe("written")
			expect(await remove(h, end)).toMatchObject({ ok: true })

			const saved = await h.save()

			expect(saved.result).toMatchObject({ kind: "written" })
			expect(await links(saved.bytes!)).toEqual({ pages: ["Intro", "Middle", "End (2)"], dead: [] })
			expect((await h.save()).result.kind).toBe("unchanged")
		})

	it("keeps a link to a copy alive when its original is deleted after a save", async () => {
		const { h, end } = await linked(false)

		await h.command({ family: "slide", kind: "duplicate", slide: end })

		const copy = h.session.deck.slides[3] as SlideRef
		const intro = await slide(h, 0)

		expect(
			await h.command({
				family: "shape",
				kind: "setAction",
				target: { slide: intro.ref, id: shapeNamed(intro, "Box").id },
				trigger: "click",
				action: { kind: "slide", slide: copy }
			} as never)
		).toMatchObject({ ok: true })
		expect((await h.save()).result.kind).toBe("written")
		expect(await remove(h, end)).toMatchObject({ ok: true })

		const saved = await h.save()

		expect(saved.result).toMatchObject({ kind: "written" })
		expect((await links(saved.bytes!)).dead).toEqual([])
	})

	it("keeps the links alive when the delete is undone and the copy deleted, a save after each", async () => {
		const { h, end } = await linked()

		await h.command({ family: "slide", kind: "duplicate", slide: end })

		const copy = h.session.deck.slides[3] as SlideRef

		expect((await h.save()).result.kind).toBe("written")
		await remove(h, end)
		expect((await h.save()).result.kind).toBe("written")
		expect(await h.undo()).toMatchObject({ ok: true })
		expect((await h.save()).result.kind).toBe("written")
		await remove(h, copy)

		const saved = await h.save()

		expect(saved.result).toMatchObject({ kind: "written" })
		expect((await links(saved.bytes!)).dead).toEqual([])
	})
})

describe("ODP pages that share a name or have none", () => {
	const paged = (names: readonly (string | undefined)[]): Uint8Array =>
		odpBytes({
			body: names
				.map(
					(name, k) =>
						`<draw:page${name === undefined ? "" : ` draw:name="${name}"`} draw:master-page-name="M"><draw:rect draw:name="S${String(k)}" svg:x="1cm" svg:y="8cm" svg:width="4cm" svg:height="2cm"/></draw:page>`
				)
				.join("")
		})
	const shapesOf = async (bytes: Uint8Array): Promise<(string | undefined)[]> =>
		(await openOdpDeck(bytes)).deck.slides.length === 0
			? []
			: await openOdpDeck(bytes).then(opened => opened.deck.slides.map((_, at) => slideAt(opened, at).shapes[0]?.name))

	for (const [what, names] of [
		["the name of an earlier one", ["page", "page"]],
		["an empty name", ["a", ""]]
	] as const)
		it(`saves an edit of the first page while a later page with ${what} is not read`, async () => {
			const h = await driveSession(paged(names))
			const [first, second] = h.session.deck.slides as [SlideRef, SlideRef]

			expect(await h.command({ family: "slide", kind: "hide", slides: [first], hidden: true })).toMatchObject({ ok: true })
			expect(h.session.deck.nodes.has(second)).toBe(false)

			const saved = await h.save()

			expect(saved.result).toMatchObject({ kind: "written" })
			expect(new Set(await pageNames(saved.bytes!)).size).toBe(2)
			expect(await shapesOf(saved.bytes!)).toEqual(["S0", "S1"])
			expect((await h.save()).result.kind).toBe("unchanged")
		})

	for (const read of [false, true])
		it(`saves pages without names moved by a delete, ${read ? "each read" : "none read"}`, async () => {
			const h = await driveSession(paged([undefined, undefined, undefined]))

			if (read) for (let index = 0; index < 3; index++) await slide(h, index)

			expect(await h.command({ family: "slide", kind: "delete", slides: [h.session.deck.slides[0] as SlideRef] })).toMatchObject({
				ok: true
			})

			const saved = await h.save()

			expect(saved.result).toMatchObject({ kind: "written" })
			expect(await pageNames(saved.bytes!)).toEqual(["page2", "page3"])
			expect(await shapesOf(saved.bytes!)).toEqual(["S1", "S2"])
		})
})

describe("ODP edit chains", () => {
	it("saves the undo of a saved slide delete, page background and transition included, and every save after", async () => {
		const h = await driveSession(dressedDeck())
		const deck = h.session.deck

		for (const index of [0, 1]) {
			const page = await slide(h, index)

			expect(page.background).toBeDefined()
			expect(await h.command({ family: "slide", kind: "delete", slides: [page.ref] })).toMatchObject({ ok: true })
			expect((await h.save()).result.kind).toBe("written")
			expect(await h.undo()).toMatchObject({ ok: true })

			const back = await h.save()

			expect(back.result.kind).toBe("written")
			expect(deck.slides).toHaveLength(3)
			expect(text((await entriesOf(back.bytes!)).get("content.xml"))).toContain(`draw:name="${page.name ?? ""}"`)
		}

		const box = shapeNamed(await slide(h, 0), "Box")

		await h.command({ family: "shape", kind: "setXfrm", target: { slide: deck.slides[0]!, id: box.id }, xfrm: { ...box.xfrm!, x: 0 } })
		expect((await h.save()).result.kind).toBe("written")
	})

	it("saves the undo of a saved delete of a page whose own style a save retired, every page parsed as the editor shows them", async () => {
		// Middle's drawing-page style is its own: the delete's save takes it out of content.xml.
		const bytes = odpBytes({
			...ODP_DECK,
			automatic: `${ODP_DECK.automatic ?? ""}<style:style style:name="dp9" style:family="drawing-page"><style:drawing-page-properties presentation:background-visible="true" draw:fill="solid" draw:fill-color="#993366"/></style:style>`,
			body: ODP_DECK.body.replace('<draw:page draw:name="Middle"', '<draw:page draw:name="Middle" draw:style-name="dp9"')
		})
		const h = await driveSession(bytes)
		const deck = h.session.deck

		for (let index = 0; index < deck.slides.length; index++) await slide(h, index)

		const middle = await slide(h, 1)

		expect(middle.background).toBeDefined()
		expect(await h.command({ family: "slide", kind: "delete", slides: [middle.ref] })).toMatchObject({ ok: true })

		const deleted = await h.save()

		expect(deleted.result.kind).toBe("written")
		expect(text((await entriesOf(deleted.bytes!)).get("content.xml"))).not.toContain('style:name="dp9"')
		expect(await h.undo()).toMatchObject({ ok: true })

		const back = await h.save()

		expect(back.result.kind).toBe("written")
		expect(text((await entriesOf(back.bytes!)).get("content.xml"))).toContain('style:name="dp9"')
		expect(slideAt(await openOdpDeck(back.bytes!), 1).background).toEqual(middle.background)
	})

	it("keeps a page's notes when slides deleted before a save come back by undo after it", async () => {
		const h = await driveSession(odpDeck())
		const deck = h.session.deck
		const middle = await slide(h, 1)
		const end = await slide(h, 2)

		await h.command({ family: "slide", kind: "delete", slides: [middle.ref, end.ref] })
		expect((await h.save()).result.kind).toBe("written")

		// Parsed only now, from the saved file: its notes get a ref of the new reading.
		const intro = await slide(h, 0)

		expect(await h.undo()).toMatchObject({ ok: true })
		expect(deck.slides).toHaveLength(3)
		expect(intro.notes === undefined ? undefined : deck.nodes.get(intro.notes)?.kind).toBe("notes")

		const box = shapeNamed(intro, "Box")

		await h.command({ family: "shape", kind: "setXfrm", target: { slide: intro.ref, id: box.id }, xfrm: { ...box.xfrm!, x: 0 } })
		expect((await h.save()).result.kind).toBe("written")
	})

	it("saves random delete/duplicate/move/undo/redo chains whole, page for page", { timeout: 300_000 }, async () => {
		let written = 0
		const failures: string[] = []

		for (let seed = 1; seed <= 30; seed++) {
			let state = seed * 2_654_435_761
			const next = (): number => {
				state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0

				return state / 4_294_967_296
			}
			// Half the seeds on pages with backgrounds and transitions (restored pages compare their page fields too).
			const h = await driveSession(seed % 2 === 0 ? dressedDeck() : odpBytes(ODP_DECK))
			const deck = h.session.deck
			const pick = async (): Promise<SlideNode> => slide(h, Math.floor(next() * deck.slides.length))
			let saves = 0

			for (let step = 0; step < 40 && failures.length === 0; step++) {
				const roll = next()

				if (roll < 0.12 && deck.slides.length > 1)
					await h.command({ family: "slide", kind: "delete", slides: [(await pick()).ref] })
				else if (roll < 0.22) await h.command({ family: "slide", kind: "duplicate", slide: (await pick()).ref })
				else if (roll < 0.32)
					await h.command({
						family: "slide",
						kind: "move",
						slides: [(await pick()).ref],
						to: Math.floor(next() * deck.slides.length)
					})
				else if (roll < 0.47) {
					const node = await pick()
					const shape = node.shapes[Math.floor(next() * node.shapes.length)]

					if (shape !== undefined && shape.synthetic !== true)
						await h.command({ family: "shape", kind: "delete", slide: node.ref, shapes: [shape.id] })
				} else if (roll < 0.6) {
					const node = await pick()
					const shape = node.shapes.find(candidate => candidate.xfrm !== undefined && candidate.lock === undefined)

					if (shape?.xfrm !== undefined)
						await h.command({
							family: "shape",
							kind: "setXfrm",
							target: { slide: node.ref, id: shape.id },
							xfrm: { ...shape.xfrm, x: shape.xfrm.x + 12700 }
						})
				} else if (roll < 0.72) await h.undo()
				else if (roll < 0.8) await h.redo()
				else {
					const saved = await h.save()

					if (saved.result.kind === "refused")
						failures.push(`seed ${String(seed)} step ${String(step)}: refused ${saved.result.reason}`)
					if (saved.result.kind !== "written") continue

					saves++
					written++

					// Every page and every shape the session holds is in the file, in order: nothing dropped.
					const back = await openOdpDeck(saved.bytes!)
					const now = await Promise.all(deck.slides.map(ref => odpParts(deck)!.slide(ref)))
					const read = back.deck.slides.map(ref => back.deck.nodes.get(ref))

					expect(shapeNames(back.deck, read)).toEqual(shapeNames(deck, now))
					expect(back.deck.slides).toHaveLength(deck.slides.length)
				}
			}

			if (saves < 3 && failures.length === 0) {
				const saved = await h.save()

				if (saved.result.kind === "refused") failures.push(`seed ${String(seed)} final: refused ${saved.result.reason}`)
			}
		}

		expect(failures).toEqual([])
		expect(written).toBeGreaterThanOrEqual(60)
	})
})

const WORKSHOP = join(CORPUS_DIR, "odp", "govuk__Workshop_in_a_box_slides_ODP.odp")
const LIFECYCLE = join(CORPUS_DIR, "odp", "govuk__bbfa-11-business-lifecycle.odp")

describe.skipIf(!existsSync(WORKSHOP) || !existsSync(LIFECYCLE))("ODP layouts and groups on corpus decks", () => {
	it("saves a new slide given another layout, its placeholders placed by the layout's master", async () => {
		const h = await driveSession(new Uint8Array(readFileSync(WORKSHOP)))
		const deck = h.session.deck
		const third = await slide(h, 2)
		const other = deck.layouts.find(ref => ref !== third.parent)

		expect(other).toBeDefined()
		expect(await h.command({ family: "slide", kind: "add", at: 3, layout: third.parent! })).toMatchObject({ ok: true })
		expect(await h.command({ family: "slide", kind: "setLayout", slide: deck.slides[3]!, layout: other! })).toMatchObject({ ok: true })
		expect((await h.save()).result.kind).toBe("written")
	})

	it("saves a slide given its own layout again, and one whose master is not parsed", async () => {
		const h = await driveSession(new Uint8Array(readFileSync(LIFECYCLE)))
		const deck = h.session.deck
		const first = await slide(h, 0)
		const layout = deck.nodes.get(first.parent!)

		// The layout's master unparsed: the writer names it from styles.xml's order.
		if (layout?.parent !== undefined) deck.nodes.delete(layout.parent)

		expect(await h.command({ family: "slide", kind: "add", at: 1, layout: first.parent! })).toMatchObject({ ok: true })
		expect((await h.save()).result.kind).toBe("written")
	})

	it("groups ODP presentation objects and custom shapes, each moved start tag with its xml:id", async () => {
		for (const [path, index] of [
			[WORKSHOP, 3],
			[LIFECYCLE, 2]
		] as const) {
			const h = await driveSession(new Uint8Array(readFileSync(path)))
			const page = await slide(h, index)
			const members = page.shapes.slice(0, 2)

			expect(
				await h.command({ family: "shape", kind: "group", slide: page.ref, shapes: members.map(shape => shape.id) }),
				path
			).toMatchObject({
				ok: true
			})

			const saved = await h.save()

			expect(saved.result.kind, path).toBe("written")

			const content = text((await entriesOf(saved.bytes!)).get("content.xml"))
			const group = /<draw:g\b[\s\S]*?<\/draw:g>/u.exec(content)?.[0] ?? ""
			let checked = 0

			expect(group, path).not.toBe("")

			for (const tag of group.match(/<draw:(?:frame|custom-shape)\b[^>]*>/gu) ?? []) {
				const drawId = /\sdraw:id="([^"]*)"/u.exec(tag)?.[1]

				if (drawId === undefined) continue

				expect(tag, path).toContain(`xml:id="${drawId}"`)
				checked++
			}

			expect(checked, path).toBeGreaterThan(0)
		}
	})
})

// Every preset the gallery offers; ODP writes them all.
const PRESETS = Object.values(SHAPE_GALLERY).flat()

describe("inserting preset shapes on ODP", () => {
	const decks: (readonly [string, () => Uint8Array])[] = [
		["fixture", odpDeck],
		...(existsSync(WORKSHOP) ? [["Workshop", () => new Uint8Array(readFileSync(WORKSHOP))] as const] : [])
	]

	for (const [label, bytes] of decks)
		it(`saves every gallery preset inserted through the command, and reads each back (${label})`, { timeout: 120_000 }, async () => {
			const h = await driveSession(bytes())
			const deck = h.session.deck

			for (let index = 0; index < deck.slides.length; index++) await slide(h, index)

			const page = await slide(h, 1)
			const ids: number[] = []

			for (const [k, preset] of PRESETS.entries()) {
				const id = 1000 + k
				const result = await h.command(insertShapeOp(deck, page.ref, preset, id))

				expect(result, preset).toMatchObject({ ok: true })
				ids.push(id)
			}

			const saved = await h.save()

			expect(saved.result.kind).toBe("written")

			if (process.env["FILEN_OFFICE_ODP_WRITE_OUT"] !== undefined)
				writeFileSync(join(process.env["FILEN_OFFICE_ODP_WRITE_OUT"], `presets-${label}.odp`), saved.bytes!)

			const back = slideAt(await openOdpDeck(saved.bytes!), 1)
			const names = new Set(back.shapes.map(shape => shape.name))

			const inserted = (deck.nodes.get(page.ref)?.shapes ?? []).filter(shape => ids.includes(shape.id)).map(shape => shape.name)

			expect(inserted).toHaveLength(PRESETS.length)
			expect(inserted.filter(name => !names.has(name))).toEqual([])
		})
})

const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77,
	0x53, 0xde, 0, 0, 0, 12, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0, 0, 3, 1, 1, 0, 0x18, 0xdd, 0x8d, 0xb0, 0, 0, 0,
	0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
])

describe("the ODP package around a save", () => {
	it("keeps the manifest as the package has it (ODF 1.4) when a picture adds an entry", async () => {
		const source = odpBytes(ODP_DECK)
		const entries = await entriesOf(source)
		const manifest = text(entries.get("META-INF/manifest.xml")).replace('manifest:version="1.3"', 'manifest:version="1.4"')
		const archive = await ZipArchive.open(bytesSource(source))
		const sink = memorySink()

		await writeZip(
			planZip(
				{ entries: archive.entries, comment: archive.comment, zip64: archive.zip64 },
				{ replace: [{ name: "META-INF/manifest.xml", bytes: new TextEncoder().encode(manifest) }] }
			),
			archive,
			sink
		)

		const h = await driveSession(sink.bytes())
		const page = await slide(h, 0)

		expect(
			await h.command(insertPictureOp(h.session.deck, page.ref, { bytes: PNG, contentType: "image/png", width: 1, height: 1 }, 0))
		).toMatchObject({
			ok: true
		})

		const saved = await h.save()

		expect(saved.result.kind).toBe("written")

		const written = text((await entriesOf(saved.bytes!)).get("META-INF/manifest.xml"))

		expect(written.startsWith(manifest.slice(0, manifest.lastIndexOf("</manifest:manifest>")))).toBe(true)
		expect(written).toContain('manifest:media-type="image/png"')
	})

	for (const format of ["odp", "pptx"] as const)
		it(`marks a save saved when the writer finds nothing to write and the parts are the source's, and refuses it when they differ (${format})`, async () => {
			const part = format === "odp" ? "content.xml" : "ppt/slides/slide1.xml"

			for (const equal of [true, false]) {
				const source =
					format === "odp" ? odpDeck() : buildPptx({ slides: [{ shapes: sp(2, "Box", undefined, xfrm(0, 0, 100, 100)) }] })
				const original = (await entriesOf(source)).get(part)!
				const h = await driveSession(source, format)
				const deck = h.session.deck
				const node = (format === "odp" ? await slide(h, 0) : await pptxParts(deck)?.slide(deck.slides[0]!)) as SlideNode
				const shape = node.shapes.find(candidate => candidate.xfrm !== undefined)!

				await h.command({
					family: "shape",
					kind: "setXfrm",
					target: { slide: node.ref, id: shape.id },
					xfrm: { ...shape.xfrm!, x: shape.xfrm!.x + 12700 }
				})

				let writes = 0
				const saver = SAVE_DEPENDENCIES.savers[format]!
				// A writer that answers "unchanged" over a snapshot replacing the slide's part with these bytes.
				const bytes = equal ? original : new Uint8Array([...original, 0x20])
				const silent: SaveDependencies = {
					...SAVE_DEPENDENCIES,
					savers: {
						...SAVE_DEPENDENCIES.savers,
						[format]: {
							...saver,
							writer: {
								snapshot: async (input: never) => ({
									...(await saver.writer.snapshot(input)),
									changes: { replace: [{ name: part, bytes }] }
								}),
								write: () => {
									writes++

									return Promise.resolve({ kind: "unchanged" as const })
								}
							}
						}
					}
				}
				const save = async () => {
					const { port1 } = new MessageChannel()
					const result = await saveSession(h.context, { reason: "auto", port: port1 as never }, silent)

					port1.close()

					return result
				}

				if (equal) {
					expect(await save()).toMatchObject({ kind: "unchanged" })
					expect(saveHistoryOf(deck)?.dirty).toBe(false)
					// Clean: the next (auto)save writes nothing and never reaches the writer again.
					expect(await save()).toMatchObject({ kind: "unchanged" })
					expect(writes).toBe(1)
				} else {
					expect(await save()).toMatchObject({ kind: "refused", reason: "failed" })
					expect(saveHistoryOf(deck)?.dirty).toBe(true)
				}
			}
		})

	it("refuses to copy an edited page whose source does not read as the slide (nothing found to write)", async () => {
		const opened = await openOdpDeck(odpDeck())
		const middle = slideAt(opened, 1)
		const pristine = await odpWriteSource(opened.parts).pristine(middle.ref)

		expect(copiedPageDiffers(opened.deck, middle, pristine!, middle.name ?? "")).toBeUndefined()

		middle.hidden = true

		expect(copiedPageDiffers(opened.deck, middle, pristine!, middle.name ?? "")).toBe("hidden")
	})
})

describe("a placeholder flipped on a slide an ODP session added", () => {
	const LAYOUT =
		'<style:presentation-page-layout style:name="AL1T0"><presentation:placeholder presentation:object="title" svg:x="2cm" svg:y="1cm" svg:width="24cm" svg:height="3cm"/></style:presentation-page-layout>'

	for (const [axis, rot] of [
		["horizontal", 0],
		["vertical", 10_800_000]
	] as const)
		for (const saveFirst of [false, true])
			it(`saves (${axis}${saveFirst ? ", flipped after the slide's first save" : ""}) as the frame it is`, async () => {
				const h = await driveSession(odpBytes({ ...ODP_DECK, styles: `${ODP_DECK.styles ?? ""}${LAYOUT}` }))
				const deck = h.session.deck
				const layout = (await slide(h, 0)).parent as SlideRef

				expect(await h.command({ family: "slide", kind: "add", layout, at: 1 })).toMatchObject({ ok: true })

				const title = (): ShapeNode => {
					const found = deck.nodes.get(deck.slides[1] as SlideRef)?.shapes.find(shape => shape.ph?.type === "title")

					if (found === undefined) throw new Error("no title")

					return found
				}

				if (saveFirst) expect((await h.save()).result.kind).toBe("written")

				const shape = title()
				const box = shape.xfrm ?? { x: 720_000, y: 360_000, cx: 8_640_000, cy: 1_080_000, rot: 0, flipH: false, flipV: false }

				expect(
					await h.command({
						family: "shape",
						kind: "setXfrm",
						target: { slide: deck.slides[1] as SlideRef, id: shape.id },
						xfrm: { ...box, flipH: axis === "horizontal", flipV: axis === "vertical" }
					})
				).toMatchObject({ ok: true })

				const saved = await h.save()

				expect(saved.result).toMatchObject({ kind: "written" })

				const back = slideAt(await openOdpDeck(saved.bytes as Uint8Array), 1).shapes.find(each => each.ph?.type === "title")

				expect(back?.xfrm).toMatchObject({ x: box.x, y: box.y, cx: box.cx, cy: box.cy, rot, flipH: false, flipV: false })
			})
})
