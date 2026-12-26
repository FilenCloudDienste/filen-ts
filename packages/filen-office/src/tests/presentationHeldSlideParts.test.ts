import { describe, expect, it } from "vitest"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { SlideRef, TextBody } from "../core/presentation/model"
import { clip } from "../dom/presentation/engine/clip"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { liveHeap } from "./liveHeap"
import { modelVsFile } from "./modelVsFile"
import { driveSession } from "./odpWriteDrive"
import { editDeckOptions } from "./presentationEditFixtures"
import { objects, OFFICE, pic, PLAIN_CHART, RELS } from "./presentationPartFixtures"
import { buildPptx, type FixtureOptions } from "./pptxFixtures"
import { danglingReferences } from "./pptxWriteFixtures"

// What the undo of a slide's delete needs once a save has taken the slide out of the file: parts only the slide's own
// parts relate (a control's data, a drawing's picture), and parts another slide shared with it that left since.

type Drive = Awaited<ReturnType<typeof driveSession>>
type Rel = readonly [string, string, string]
type Parts = NonNullable<FixtureOptions["parts"]>

const image = (rId: string, target: string): Rel => [rId, `${OFFICE}/image`, target]
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

// The edit deck with `slides`' relationships (by index) and shapes, and `parts`.
function deckWith(slides: Readonly<Record<number, { readonly rels: readonly Rel[]; readonly shapes?: string }>>, parts: Parts): Uint8Array {
	const options = editDeckOptions()

	return buildPptx({
		...options,
		slides: options.slides.map((slide, index) => {
			const more = slides[index]

			return more === undefined
				? slide
				: { ...slide, shapes: slide.shapes + (more.shapes ?? ""), rels: [...(slide.rels ?? []), ...more.rels] }
		}),
		parts: { ...options.parts, ...parts }
	})
}

const CONTROL: Rel = ["rId70", "control", "../activeX/activeX1.xml"]
const CONTROL_PARTS: Parts = {
	"ppt/activeX/activeX1.xml": {
		data: `<ax:ocx xmlns:ax="http://schemas.microsoft.com/office/2006/activeX" xmlns:r="${OFFICE}" ax:classid="{8BD21D40-EC42-11CE-9E0D-00AA006002F3}" ax:persistence="persistStreamInit" r:id="rId1"/>`,
		type: "application/vnd.ms-office.activeX+xml"
	},
	"ppt/activeX/_rels/activeX1.xml.rels": RELS([
		"rId1",
		"http://schemas.microsoft.com/office/2006/relationships/activeXControlBinary",
		"activeX1.bin"
	]),
	"ppt/activeX/activeX1.bin": { data: bytes("control"), type: "application/vnd.ms-office.activeX" }
}
const DRAWING = (n: number): Rel => ["rId71", "vmlDrawing", `../drawings/vmlDrawing${String(n)}.vml`]
const drawingParts = (n: number, target: string): Parts => ({
	[`ppt/drawings/vmlDrawing${String(n)}.vml`]: {
		data: '<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"><v:shape id="_x0000_s1026"><v:imagedata o:relid="rId1"/></v:shape></xml>',
		type: "application/vnd.openxmlformats-officedocument.vmlDrawing"
	},
	[`ppt/drawings/_rels/vmlDrawing${String(n)}.vml.rels`]: RELS(image("rId1", target))
})
const PREVIEW: Parts = { "ppt/media/image9.wmf": { data: bytes("preview"), type: "image/x-wmf" } }

async function ok(result: Promise<{ readonly ok: boolean }>): Promise<void> {
	expect(await result).toMatchObject({ ok: true })
}

const remove = (...slides: SlideRef[]): DeckOp => ({ family: "slide", kind: "delete", slides })

// Saves, and holds the file to the model; its dangling references, but those the source had (`had`).
async function saved(d: Drive, had: readonly string[] = []): Promise<void> {
	const { result, bytes: file } = await d.save()

	expect(result).toMatchObject({ kind: "written" })
	expect(await modelVsFile(d, file as Uint8Array, "pptx")).toBe("")
	expect((await danglingReferences(file as Uint8Array)).filter(each => !had.includes(each))).toEqual([])
}

const has = (d: Drive, ...names: string[]): boolean[] => names.map(name => pptxParts(d.session.deck)?.opc.has(name) === true)

describe("the undo of a slide's delete after its save", () => {
	const cases: readonly (readonly [string, Uint8Array, readonly string[]])[] = [
		[
			"a control with its data",
			deckWith({ 1: { rels: [CONTROL] } }, CONTROL_PARTS),
			["ppt/activeX/activeX1.xml", "ppt/activeX/_rels/activeX1.xml.rels", "ppt/activeX/activeX1.bin"]
		],
		[
			"a control two slides share",
			deckWith({ 1: { rels: [CONTROL] }, 2: { rels: [CONTROL] } }, CONTROL_PARTS),
			["ppt/activeX/activeX1.xml", "ppt/activeX/activeX1.bin"]
		],
		[
			"a picture only a VML drawing relates",
			deckWith({ 1: { rels: [DRAWING(1)] } }, { ...drawingParts(1, "../media/image9.wmf"), ...PREVIEW }),
			["ppt/drawings/vmlDrawing1.vml", "ppt/drawings/_rels/vmlDrawing1.vml.rels", "ppt/media/image9.wmf"]
		],
		[
			"a picture the VML drawings of two slides relate",
			deckWith(
				{ 1: { rels: [DRAWING(1)] }, 2: { rels: [DRAWING(2)] } },
				{ ...drawingParts(1, "../media/image9.wmf"), ...drawingParts(2, "../media/image9.wmf"), ...PREVIEW }
			),
			["ppt/drawings/vmlDrawing1.vml", "ppt/drawings/vmlDrawing2.vml", "ppt/media/image9.wmf"]
		],
		[
			"the text of a legacy diagram, which only its VML drawing relates",
			deckWith(
				{ 1: { rels: [DRAWING(1)] } },
				{
					...drawingParts(1, "../media/image9.wmf"),
					...PREVIEW,
					"ppt/drawings/_rels/vmlDrawing1.vml.rels": RELS(image("rId1", "../media/image9.wmf"), [
						"rId2",
						"http://schemas.microsoft.com/office/2006/relationships/legacyDiagramText",
						"legacyDiagramText1.bin"
					]),
					"ppt/drawings/legacyDiagramText1.bin": { data: bytes("text"), type: "application/vnd.ms-office.legacyDiagramText" }
				}
			),
			["ppt/drawings/vmlDrawing1.vml", "ppt/drawings/legacyDiagramText1.bin", "ppt/media/image9.wmf"]
		],
		[
			"an add-in's snapshot",
			deckWith(
				{
					1: {
						rels: [
							[
								"rId72",
								"http://schemas.microsoft.com/office/2011/relationships/webextension",
								"../webextensions/webextension1.xml"
							]
						]
					}
				},
				{
					"ppt/webextensions/webextension1.xml": {
						data: `<we:webextension xmlns:we="http://schemas.microsoft.com/office/webextensions/webextension/2010/11" id="{A}"><we:snapshot xmlns:r="${OFFICE}" r:embed="rId1"/></we:webextension>`,
						type: "application/vnd.ms-office.webextension+xml"
					},
					"ppt/webextensions/_rels/webextension1.xml.rels": RELS(image("rId1", "../media/image9.wmf")),
					...PREVIEW
				}
			),
			["ppt/webextensions/webextension1.xml", "ppt/media/image9.wmf"]
		]
	]

	for (const [name, deck, parts] of cases)
		it(`puts back ${name}, and the steps before it`, async () => {
			const d = await driveSession(deck, "pptx")
			const slides = [...d.session.deck.slides]
			const [, first, second, last] = slides as [SlideRef, SlideRef, SlideRef, SlideRef]

			await ok(d.command(remove(last)))
			await ok(d.command(remove(first)))
			await saved(d)
			await ok(d.command(remove(second)))
			await saved(d)
			expect(has(d, ...parts)).toEqual(parts.map(() => false))

			for (let undo = 0; undo < 3; undo++) await ok(d.undo())

			expect(d.session.deck.slides).toEqual(slides)
			await saved(d)
			expect(has(d, ...parts)).toEqual(parts.map(() => true))
		})

	it("puts back a VML drawing whose picture the file never had", async () => {
		const deck = deckWith({ 1: { rels: [DRAWING(1)] } }, drawingParts(1, "../media/missing.wmf"))
		const had = await danglingReferences(deck)
		const d = await driveSession(deck, "pptx")
		const slides = [...d.session.deck.slides]

		expect(had).toHaveLength(1)
		await ok(d.command(remove(slides[1] as SlideRef)))
		await saved(d)
		await ok(d.undo())
		expect(d.session.deck.slides).toEqual(slides)
		await saved(d, had)
		expect(has(d, "ppt/drawings/vmlDrawing1.vml", "ppt/drawings/_rels/vmlDrawing1.vml.rels")).toEqual([true, true])
	})

	for (const between of [true, false])
		it(`puts back a picture another slide showed until its own was deleted (${between ? "a save between" : "one save"})`, async () => {
			const shown = { rels: [image("rId60", "../media/image9.wmf")], shapes: pic(40, "rId60") }
			const d = await driveSession(deckWith({ 1: shown, 2: shown }, PREVIEW), "pptx")
			const slides = [...d.session.deck.slides]

			await ok(d.command(remove(slides[1] as SlideRef)))
			if (between) await saved(d)
			await ok(d.command({ family: "shape", kind: "delete", slide: slides[2] as SlideRef, shapes: [40] }))
			await saved(d)
			expect(has(d, "ppt/media/image9.wmf")).toEqual([false])
			await ok(d.undo())
			await ok(d.undo())
			expect(d.session.deck.slides).toEqual(slides)
			await saved(d)
			expect(has(d, "ppt/media/image9.wmf")).toEqual([true])
		})

	it("puts back notes after the only others, made since, were undone and saved", async () => {
		const d = await driveSession(buildPptx({ slides: ["", "", ""].map(shapes => ({ shapes })) }), "pptx")
		const slides = [...d.session.deck.slides]
		const [first, second] = slides as [SlideRef, SlideRef]
		const body: TextBody = { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Said", rPr: {} }] }] }
		const notes = (slide: SlideRef): DeckOp => ({ family: "notes", kind: "setNotes", slide, body })

		await ok(d.command(notes(first)))
		await saved(d)
		await ok(d.command(remove(first)))
		await saved(d)
		await ok(d.command(notes(second)))
		await saved(d)
		await ok(d.undo())
		await saved(d)
		await ok(d.undo())
		expect(d.session.deck.slides).toEqual(slides)
		await saved(d)
		expect(d.session.package.archive?.entries.filter(({ name }) => /^ppt\/notes(?:Masters|Slides)\/[^/]+$/u.test(name))).toHaveLength(2)
		await ok(d.undo())
		await saved(d)
	})

	for (const uploading of [false, true])
		it(`puts back the cut one of a slide and its copy with a chart and a diagram${uploading ? ", cut while a save uploads" : ""}`, async () => {
			const d = await driveSession(objects({ parts: PLAIN_CHART }), "pptx")
			const [slide] = d.session.deck.slides as [SlideRef]

			await ok(d.command({ family: "slide", kind: "duplicate", slide }))

			const slides = [...d.session.deck.slides]
			const cut = async (): Promise<void> => {
				await ok(clip(d.context, { kind: "slides", slides: [slide], cut: true }))
				await ok(d.command(remove(slide)))
			}

			if (uploading) {
				const release = d.drive.hold()
				const begun = await Promise.all([d.begin(), cut().finally(release)])

				await begun[0].commit()
			} else await cut()

			await saved(d)
			await ok(d.undo())
			expect(d.session.deck.slides).toEqual(slides)
			await saved(d)
			await ok(d.redo())
			await saved(d)
		})
})

describe("the parts a slide's delete was read with", () => {
	it("an undo and a redo of it read none of them again", async () => {
		let reads = 0
		const shown = { rels: [image("rId60", "../media/image9.wmf")], shapes: pic(40, "rId60") }
		const deck = deckWith({ 1: shown }, PREVIEW)
		const d = await driveSession(deck, "pptx", [], { sample: () => reads++ })
		const slide = d.session.deck.slides[1] as SlideRef

		await ok(d.command(remove(slide)))
		await ok(d.undo())

		const before = reads

		await ok(d.redo())
		await ok(d.undo())
		expect(reads).toBe(before)
		expect(sessionEdits(d.session).history.dirty).toBe(false)
	})

	it("the delete of a cut reads none of what its clip read again, collected meanwhile or not", async () => {
		let reads = 0
		const shown = { rels: [image("rId60", "../media/image9.wmf")], shapes: pic(40, "rId60") }
		const d = await driveSession(deckWith({ 1: shown }, PREVIEW), "pptx", [], { sample: () => reads++ })
		const slide = d.session.deck.slides[1] as SlideRef

		await ok(clip(d.context, { kind: "slides", slides: [slide], cut: true }))
		await liveHeap()

		const before = reads

		await ok(d.command(remove(slide)))
		expect(reads).toBe(before)
	})
})
