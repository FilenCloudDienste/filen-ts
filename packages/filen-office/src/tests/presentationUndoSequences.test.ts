import { unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { effectPreset } from "../core/anim/presets/effects/index"
import { importSlidesOp, pasteShapesOp, pasteSlidesOps, type ShapeClip } from "../core/presentation/edit/clip"
import { addEffectsOp, slideEffects, type EffectRow } from "../core/presentation/edit/commands/timing"
import type { DeckOp } from "../core/presentation/edit/ops"
import { slideRef, type ShapeNode, type SlideRef } from "../core/presentation/model"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import { clip, clipSlides } from "../dom/presentation/engine/clip"
import { sessionEdits } from "../dom/presentation/engine/edit"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { review } from "../dom/presentation/engine/review"
import { deckSummary, modelVsFile, reopened } from "./modelVsFile"
import {
	CHART,
	chartFrame,
	diagramData,
	diagramFrame,
	DML,
	DRAWING,
	MS_2007,
	objects,
	OFFICE,
	pic,
	PLAIN_CHART,
	RELS
} from "./presentationPartFixtures"
import { body, buildPptx, para, sp, xfrm, type FixtureSlide } from "./pptxFixtures"
import { danglingReferences } from "./pptxWriteFixtures"
import { png } from "./presentationObjectsFixtures"

// Whole sessions over slides that share pictures, charts and diagram parts: deletes, copies, edits and undos, with saves
// between them and while they upload. Every save is written, holds what the session shows and names no part it lacks;
// undoing everything shows the deck as it was, and that deck saves again (nothing but the undone steps' own bytes can
// bring back a part the saves let go of).

type Drive = Awaited<ReturnType<typeof reopened>>
type Step =
	| DeckOp
	| "undo"
	| "redo"
	| "save"
	| ((d: Drive) => DeckOp)
	// Shapes copied now, pasted wherever a later step pastes.
	| { readonly copy: SlideRef; readonly shapes: readonly number[] }
	| { readonly pasteOn: SlideRef }
	// Steps taken while a save uploads. `landing`: the save lands while they run, not after the last one.
	| { readonly during: readonly Step[]; readonly landing?: boolean }

// The slides of the decks below, in order, and the first copy a session makes.
const [FIRST, SECOND, THIRD, FOURTH] = [1, 2, 3, 4].map(slideRef) as [SlideRef, SlideRef, SlideRef, SlideRef]
const COPY = slideRef(0x4000_0000)
const SECOND_COPY = slideRef(0x4000_0001)

const deleteSlide = (slide: SlideRef): DeckOp => ({ family: "slide", kind: "delete", slides: [slide] })
const copySlide = (slide: SlideRef): DeckOp => ({ family: "slide", kind: "duplicate", slide })
const deleteShape = (slide: SlideRef, id: number): DeckOp => ({ family: "shape", kind: "delete", slide, shapes: [id] })
const copyShape = (slide: SlideRef, id: number): DeckOp => ({ family: "shape", kind: "duplicate", slide, shapes: [id], dx: 1000, dy: 777 })
const group = (slide: SlideRef, ...shapes: number[]): DeckOp => ({ family: "shape", kind: "group", slide, shapes })
const toBack = (slide: SlideRef, id: number): DeckOp => ({ family: "shape", kind: "zOrder", slide, shapes: [id], to: "back" })
const toFront = (slide: SlideRef, id: number): DeckOp => ({ family: "shape", kind: "zOrder", slide, shapes: [id], to: "front" })
const rename = (slide: SlideRef, id: number): DeckOp => ({ family: "shape", kind: "setName", target: { slide, id }, name: "Renamed" })
const retitle = (slide: SlideRef, id: number, text: string): DeckOp => ({
	family: "chart",
	kind: "edit",
	target: { slide, id },
	edit: { kind: "title", text }
})
const nodeText = (slide: SlideRef, id: number, text: string, node = "{2}"): DeckOp => ({
	family: "smartart",
	kind: "setNodeText",
	target: { slide, id },
	node,
	text
})
const layOut = (slide: SlideRef, id: number): DeckOp => ({
	family: "smartart",
	kind: "setLayout",
	target: { slide, id },
	def: { uniqueId: "urn:filen:smartart:layout:cycle-basic", source: "gallery" }
})
const setNotes = (slide: SlideRef, words: string): DeckOp => ({
	family: "notes",
	kind: "setNotes",
	slide,
	body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: words, rPr: {} }] }] }
})
const jumpTo = (slide: SlideRef, id: number, to: SlideRef): DeckOp => ({
	family: "shape",
	kind: "setAction",
	target: { slide, id },
	trigger: "click",
	action: { kind: "slide", slide: to }
})
// A shape's text one run linked to a slide.
const textJump = (slide: SlideRef, id: number, to: SlideRef): DeckOp => ({
	family: "text",
	kind: "setText",
	target: { slide, id },
	body: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "there", rPr: { hlinkClick: { kind: "slide", slide: to } } }] }] }
})
const linkTo = (slide: SlideRef, id: number, href: string): DeckOp => ({
	family: "shape",
	kind: "setAction",
	target: { slide, id },
	trigger: "click",
	action: { kind: "url", href }
})
const addSlide = ({ session: { deck } }: Drive): DeckOp => ({ family: "slide", kind: "add", at: 1, layout: deck.layouts[0] as SlideRef })
const insertDiagram = (slide: SlideRef): DeckOp => ({
	family: "smartart",
	kind: "insert",
	slide,
	shape: {
		id: 0,
		name: "Diagram",
		hidden: false,
		kind: "frame",
		xfrm: { x: 100_000, y: 100_000, cx: 4_000_000, cy: 2_000_000, rot: 0, flipH: false, flipV: false }
	},
	layout: { uniqueId: "urn:filen:smartart:layout:process-basic", source: "gallery" },
	texts: ["Alpha", "Beta"]
})
const applyTheme: DeckOp = { family: "design", kind: "setTheme", theme: { kind: "gallery", id: "ember", variant: 0 } }
const insertPicture = (slide: SlideRef): DeckOp => ({
	family: "picture",
	kind: "insert",
	slide,
	shape: {
		id: 0,
		name: "New",
		hidden: false,
		kind: "pic",
		xfrm: { x: 100_000, y: 100_000, cx: 900_000, cy: 900_000, rot: 0, flipH: false, flipV: false }
	},
	image: { bytes: png(9, 9), contentType: "image/png", width: 9, height: 9 }
})
const smaller: DeckOp = { family: "design", kind: "setSize", scale: "ensureFit", cx: 9_144_000, cy: 6_858_000 }
const newPicture = (slide: SlideRef, id: number): DeckOp => ({
	family: "picture",
	kind: "replace",
	target: { slide, id },
	image: { bytes: png(5, 4), contentType: "image/png", width: 5, height: 4 }
})

const text = (id: number, words: string): string =>
	sp(
		id,
		`Box ${String(id)}`,
		undefined,
		`${xfrm(100_000, id * 200_000, 1_000_000, 400_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
		body(para(words))
	)

// Two slides: each a picture, a chart and a diagram; they share the picture, the first chart and the diagrams' layout,
// style and colours. The first slide's second chart is in a group.
function twoSlides(): Uint8Array {
	const grouped =
		'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="22" name="Group 22"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="5000000"/><a:chOff x="0" y="0"/><a:chExt cx="5000000" cy="5000000"/></a:xfrm></p:grpSpPr>' +
		`${pic(24, "rId70")}${chartFrame(25, "rId71")}</p:grpSp>`

	return objects({
		shapes: pic(20, "rId70") + text(21, "alpha") + grouped,
		rels: [
			["rId70", "image", "../media/image1.png"],
			["rId71", "chart", "../charts/chart2.xml"]
		],
		parts: {
			...PLAIN_CHART,
			"ppt/media/image1.png": { data: png(6, 4) },
			"ppt/charts/chart2.xml": { data: CHART, type: `${DML}.chart+xml` },
			"ppt/charts/_rels/chart2.xml.rels": RELS(["rId1", `${OFFICE}/package`, "../embeddings/Microsoft_Excel_Worksheet1.xlsx"]),
			"ppt/diagrams/data2.xml": { data: diagramData("Other", "rId54"), type: `${DML}.diagramData+xml` },
			"ppt/diagrams/_rels/data2.xml.rels": RELS(["rId1", `${OFFICE}/image`, "../media/image5.png"]),
			"ppt/diagrams/drawing2.xml": { data: DRAWING, type: "application/vnd.ms-office.drawingml.diagramDrawing+xml" }
		},
		second: {
			shapes: diagramFrame(9, 50) + pic(10, "rId60") + text(11, "beta") + chartFrame(12, "rId61"),
			rels: [
				["rId50", "diagramData", "../diagrams/data2.xml"],
				["rId51", "diagramLayout", "../diagrams/layout1.xml"],
				["rId52", "diagramQuickStyle", "../diagrams/quickStyle1.xml"],
				["rId53", "diagramColors", "../diagrams/colors1.xml"],
				["rId54", `${MS_2007}/diagramDrawing`, "../diagrams/drawing2.xml"],
				["rId60", "image", "../media/image1.png"],
				["rId61", "chart", "../charts/chart1.xml"]
			]
		}
	})
}

// Four slides showing one picture (4), every second one the same chart (5) too, whose workbook the file lacks.
function fourSlides(): Uint8Array {
	const slide = (chart: boolean) => ({
		shapes: text(2, "Pictures") + pic(4, "rId9") + (chart ? chartFrame(5, "rId10") : ""),
		rels: [["rId9", "image", "../media/image1.png"] as const, ...(chart ? [["rId10", "chart", "../charts/chart1.xml"] as const] : [])]
	})

	return buildPptx({
		slides: [slide(false), slide(true), slide(false), slide(true)],
		parts: {
			"ppt/media/image1.png": { data: png(3, 2), type: "image/png" },
			"ppt/charts/chart1.xml": { data: CHART, type: `${DML}.chart+xml` },
			...PLAIN_CHART
		}
	})
}

// A box kept whole in mc:AlternateContent, linked to a slide.
const wrapped = (id: number, rId: string): string => {
	const box = text(id, "wrapped").replace("/>", `><a:hlinkClick r:id="${rId}" action="ppaction://hlinksldjump"/></p:cNvPr>`)

	return `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" Requires="p14">${box}</mc:Choice><mc:Fallback>${box}</mc:Fallback></mc:AlternateContent>`
}

// Three slides without notes, the first showing two pictures of its own.
function threeSlides(last: FixtureSlide = { shapes: text(2, "Third") }): Uint8Array {
	return buildPptx({
		layouts: ["titleOnly", "blank"].map(type => ({ name: type, type, shapes: sp(2, "Title 1", 'type="title"', "", body(para(""))) })),
		slides: [
			{
				shapes: text(2, "Pictures") + pic(4, "rId9") + pic(5, "rId10"),
				rels: [
					["rId9", "image", "../media/image1.png"],
					["rId10", "image", "../media/image2.png"]
				]
			},
			{ shapes: text(2, "Second") + text(3, "Other") },
			last
		],
		parts: {
			"ppt/media/image1.png": { data: png(3, 2), type: "image/png" },
			"ppt/media/image2.png": { data: png(4, 2), type: "image/png" }
		}
	})
}

async function open(deck: Uint8Array): Promise<Drive> {
	const d = await reopened(deck, "pptx")

	for (const slide of d.session.deck.slides) await review(d.context, slide)

	return d
}

async function checked(save: Awaited<ReturnType<Drive["begin"]>> | Awaited<ReturnType<Drive["save"]>>): Promise<void> {
	expect(save.result.kind).not.toBe("refused")

	if (save.bytes === undefined) return

	const lacking = await danglingReferences(save.bytes)

	// (The workbook the four slides' chart never had.)
	expect(lacking.filter(each => !each.endsWith("Microsoft_Excel_Worksheet1.xlsx"))).toEqual([])

	// Diagram data as the session holds it notes the drawing an edit left; no file does.
	for (const [name, bytes] of Object.entries(unzipSync(save.bytes, { filter: ({ name }) => name.startsWith("ppt/diagrams/data") })))
		expect(`${name} ${decodeUtf8(bytes)}`).not.toContain("filenSmartArt")
}

// The drawing each diagram is drawn from, slide by slide: a cached one's markup, "" for one laid out from its data.
async function drawings(d: Drive): Promise<string[]> {
	const parts = pptxParts(d.session.deck)
	const out: string[] = []

	for (const ref of d.session.deck.slides) {
		const walk = async (shapes: readonly ShapeNode[]): Promise<void> => {
			for (const { frame, children } of shapes) {
				if (frame?.kind === "smartart") {
					const { drawing } = frame
					const bytes =
						drawing === undefined ? undefined : (parts?.document(drawing)?.bytes ?? (await parts?.opc.read(drawing.slice(1))))

					out.push(`${String(ref)}: ${bytes === undefined ? "" : decodeUtf8(bytes)}`)
				}

				await walk(children ?? [])
			}
		}

		await review(d.context, ref)
		await walk(d.session.deck.nodes.get(ref)?.shapes ?? [])
	}

	return out.map(each => each.slice(each.indexOf(":")))
}

it("a copied diagram edited, both undone after a save, shows the original's text when it is made again", async () => {
	const d = await open(twoSlides())

	await take(d, [copyShape(SECOND, 9)])

	const copied = await deckSummary(d, "pptx")

	await take(d, [nodeText(SECOND, 13, "Edited"), "save", "undo", "undo", "redo"])
	expect(await deckSummary(d, "pptx")).toEqual(copied)
	await take(d, ["save", "redo", "save", "undo", "save"])
	expect(await deckSummary(d, "pptx")).toEqual(copied)
})

const clipboards = new WeakMap<Drive, ShapeClip>()

async function copyTo(d: Drive, slide: SlideRef, shapes: readonly number[]): Promise<void> {
	const copied = await clip(d.context, { kind: "shapes", slide, shapes })

	if (!copied.ok || copied.clip.kind !== "shapes") throw new Error(JSON.stringify(copied))

	clipboards.set(d, copied.clip)
}

function pasteOf(d: Drive, slide: SlideRef): DeckOp {
	const op = pasteShapesOp(clipboards.get(d) as ShapeClip, { slide, boxes: [], sameDeck: true, format: "pptx" })

	if (typeof op === "string") throw new Error(op)

	return op
}

it("an inserted diagram edited, both undone after a save, shows its own text when it is made again", async () => {
	const d = await open(twoSlides())

	await take(d, [insertDiagram(SECOND)])

	const inserted = await deckSummary(d, "pptx")
	const { frame } = d.session.deck.nodes.get(SECOND)?.shapes.at(-1) ?? {}
	const data = frame?.kind === "smartart" ? pptxParts(d.session.deck)?.document(frame.data) : undefined
	const node = /<dgm:pt modelId="([^"]*)"(?![^>]* type=)/u.exec(decodeUtf8(data?.bytes ?? new Uint8Array()))?.[1]

	await take(d, [{ during: ["undo", "redo", nodeText(SECOND, 13, "Edited", node)] }, "save", "undo", "undo", "save", "redo"])
	expect(await deckSummary(d, "pptx")).toEqual(inserted)
	await take(d, ["save", "redo", "save", "undo", "undo", "redo"])
	expect(await deckSummary(d, "pptx")).toEqual(inserted)
	await take(d, ["save"])
})

it("an inserted diagram undone and made again while its save uploads is written once", async () => {
	const d = await open(twoSlides())

	await take(d, [insertDiagram(SECOND), { during: ["undo", "redo"] }, rename(SECOND, 11)])

	const { bytes } = await d.save()

	expect(Object.keys(unzipSync(bytes ?? new Uint8Array())).filter(name => /^ppt\/diagrams\/data\d+\.xml$/u.test(name))).toHaveLength(3)
})

it("a picture replaced and scaled in one save leaves the file", async () => {
	const d = await open(threeSlides())

	await take(d, [newPicture(FIRST, 4), smaller])

	const { bytes } = await d.save()

	expect(Object.keys(unzipSync(bytes ?? new Uint8Array()))).not.toContain("ppt/media/image1.png")
})

it("a pasted diagram edited and copied in a new group is pasted with its text", async () => {
	const d = await open(twoSlides())

	await take(d, [
		{ copy: SECOND, shapes: [9] },
		{ pasteOn: SECOND },
		nodeText(SECOND, 13, "Edited"),
		group(SECOND, 13, 11),
		{ copy: SECOND, shapes: [14] },
		{ pasteOn: FIRST },
		"save"
	])
	expect((await deckSummary(d, "pptx")).join("\n").match(/Edited/gu)).toHaveLength(2)
})

describe("a slide cut and pasted after the slide it links to was deleted (pptx)", () => {
	it.each([false, true])("saves between: %s", async saves => {
		const d = await open(
			buildPptx({
				slides: [
					{ shapes: text(2, "First") },
					{
						shapes:
							wrapped(3, "rId9") +
							text(4, "jump").replace("/>", '><a:hlinkClick r:id="rId9" action="ppaction://hlinksldjump"/></p:cNvPr>') +
							text(5, "there").replace(
								/<a:rPr([^>]*)\/>/u,
								'<a:rPr$1><a:hlinkClick r:id="rId9" action="ppaction://hlinksldjump"/></a:rPr>'
							),
						rels: [["rId9", "slide", "slide1.xml"]]
					},
					{ shapes: text(2, "Third") }
				]
			})
		)
		const save: readonly Step[] = saves ? ["save"] : []
		const cut = await clip(d.context, { kind: "slides", slides: [SECOND], cut: true })

		if (!cut.ok || cut.clip.kind !== "slides") throw new Error(JSON.stringify(cut))

		await take(d, [deleteSlide(SECOND), ...save, deleteSlide(FIRST), ...save])

		const ops = pasteSlidesOps(cut.clip, d.session.deck.slides, -1, true)

		if (typeof ops === "string") throw new Error(ops)

		await take(d, [...ops, "save"])

		const links = async (): Promise<string[]> => {
			const { files, current } = d.drive
			const slides = unzipSync(files.get(current) ?? new Uint8Array(), {
				filter: ({ name }) => /^ppt\/slides\/slide\d+\.xml$/u.test(name)
			})

			return Object.values(slides).flatMap(slide => decodeUtf8(slide).match(/ppaction:[^"]*/gu) ?? [])
		}

		expect(await links()).toEqual(Array(4).fill("ppaction://hlinkshowjump?jump=nextslide"))
		await take(d, ["undo", ...save, "undo", ...save, "undo", "save"])
		expect(await links()).toEqual(Array(4).fill("ppaction://hlinksldjump"))
		await take(d, ["redo", ...save, "redo", ...save, "redo", "save"])
		expect(await links()).toEqual(Array(4).fill("ppaction://hlinkshowjump?jump=nextslide"))
	})
})

it("a shape linked to a pasted slide, pasted while that slide, deleted since, uploads, goes to the next one", async () => {
	const other = await open(twoSlides())
	const d = await open(twoSlides())
	const { slides } = d.session.deck
	const copied = await clipSlides(other.context, [SECOND])

	if (!copied.ok) throw new Error(JSON.stringify(copied))

	const op = importSlidesOp(copied.slides, slides, slides.length - 1, copied.designs)

	if (typeof op === "string") throw new Error(op)

	await take(d, [op])

	const pasted = d.session.deck.slides[2] as SlideRef

	await take(d, [jumpTo(FIRST, 21, pasted), { copy: FIRST, shapes: [21] }, { during: [deleteSlide(pasted), { pasteOn: FIRST }] }])
	// The model still names the slide where the save had landed by the paste: the file never does.
	expect([{ click: { kind: "internal", jump: "next" } }, { click: { kind: "slide", slide: pasted } }]).toContainEqual(
		d.session.deck.nodes.get(FIRST)?.shapes.at(-1)?.actions
	)
	await take(d, ["save"])

	const { files, current } = d.drive
	const saved = unzipSync(files.get(current) ?? new Uint8Array())["ppt/slides/slide1.xml"] ?? new Uint8Array()

	expect(
		decodeUtf8(saved)
			.match(/ppaction:[^"]*/gu)
			?.at(-1)
	).toBe("ppaction://hlinkshowjump?jump=nextslide")
	await take(d, ["undo", "save", "redo", "save", "undo", "undo", "undo", "undo", "save"])
})

it.each([[], ["save"]] as const)(
	"a slide cut and pasted in a deck with sections joins one, then an edit is saved (pptx)",
	async (...saves) => {
		for (const at of [-1, 0, 1]) {
			const d = await open(threeSlides())
			const [first, second, third] = d.session.deck.slides as [SlideRef, SlideRef, SlideRef]
			const section = (id: number, slides: SlideRef[]) => ({
				id: `{${String(id).repeat(8)}-2222-4333-8444-555555555555}`,
				name: `Part ${String(id)}`,
				slides
			})

			await take(d, [{ family: "slide", kind: "setSections", sections: [section(1, [first, second]), section(2, [third])] }, "save"])

			const cut = await clip(d.context, { kind: "slides", slides: [second], cut: true })

			if (!cut.ok || cut.clip.kind !== "slides") throw new Error(JSON.stringify(cut))

			await take(d, [deleteSlide(second), ...saves])

			const pasted = pasteSlidesOps(cut.clip, d.session.deck.slides, at, true)

			if (typeof pasted === "string") throw new Error(pasted)

			await take(d, [...pasted, "save", rename(first, 2), "save"])
			expect(d.session.deck.sections.flatMap(({ slides }) => slides)).toEqual(d.session.deck.slides)
			await take(d, ["undo", ...pasted.map(() => "undo" as const), "undo", "save"])
			expect(d.session.deck.sections.map(({ slides }) => slides)).toEqual([[first, second], [third]])
		}
	}
)

describe("two slides of another deck pasted before a save keep parts of their own (pptx)", () => {
	for (const [name, pasted] of [
		["one slide twice", [SECOND, SECOND]],
		["two slides", [FIRST, SECOND]]
	] as const)
		for (const keepSource of [false, true])
			it(`${name}${keepSource ? ", with their theme" : ""}`, async () => {
				for (const cut of [0, 1]) {
					const other = await open(twoSlides())
					const d = await open(twoSlides())

					for (const slide of pasted) {
						const { slides } = d.session.deck
						const copied = await clipSlides(other.context, [slide], keepSource)

						if (!copied.ok) throw new Error(JSON.stringify(copied))

						const op = importSlidesOp(copied.slides, slides, slides.length - 1, copied.designs)

						if (typeof op === "string") throw new Error(op)

						await take(d, [op])
					}

					const whole = await deckSummary(d, "pptx")
					const slide = d.session.deck.slides[2 + cut] as SlideRef
					const diagram = d.session.deck.nodes.get(slide)?.shapes.find(({ frame }) => frame?.kind === "smartart")

					expect(whole.slice(2).map(each => /diagram .*\|(.*)$/mu.exec(each)?.[1])).toEqual(
						pasted.map(each => (each === FIRST ? "Secret point" : "Other"))
					)

					await take(d, [deleteShape(slide, diagram?.id ?? 0), "save", "undo"])
					expect(await deckSummary(d, "pptx")).toEqual(whole)
					await take(d, ["save", "undo", "save", "redo", "redo", "save", "undo"])
					expect(await deckSummary(d, "pptx")).toEqual(whole)
					await take(d, ["save"])
				}
			})
})

it("a slide of another deck, its paste undone and made again as it uploads, keeps its diagram through a delete (pptx)", async () => {
	const other = await open(twoSlides())
	const d = await open(twoSlides())
	const { slides } = d.session.deck
	const copied = await clipSlides(other.context, [SECOND])

	if (!copied.ok) throw new Error(JSON.stringify(copied))

	const op = importSlidesOp(copied.slides, slides, slides.length - 1, copied.designs)

	if (typeof op === "string") throw new Error(op)

	await take(d, [op, { during: ["undo"] }, "redo"])

	const whole = await deckSummary(d, "pptx")

	await take(d, [deleteShape(d.session.deck.slides[2] as SlideRef, 9), "save", "undo"])
	expect(await deckSummary(d, "pptx")).toEqual(whole)
	await take(d, ["save", "undo", "save", "redo", "redo", "save"])
})

it("slides with notes pasted into a deck without a notes master, before and after its first notes are saved (pptx)", async () => {
	const noted = await open(threeSlides())

	await take(noted, [setNotes(SECOND, "Said"), "save"])

	const other = await open(noted.drive.files.get(noted.drive.current) as Uint8Array)
	const copied = await clipSlides(other.context, other.session.deck.slides.slice(1, 2))

	if (!copied.ok) throw new Error(JSON.stringify(copied))

	const paste = (d: Drive): DeckOp => {
		const { slides } = d.session.deck
		const op = importSlidesOp(structuredClone(copied.slides), slides, slides.length - 1, copied.designs)

		if (typeof op === "string") throw new Error(op)

		return op
	}
	const note = setNotes(FIRST, "Mine")

	for (const steps of [
		[paste, "save", paste, "save"],
		[note, "save", paste, "save"],
		[paste, "save", "undo", paste, "save"],
		[paste, "save", "undo", "save", paste, "save"],
		[paste, "save", "undo", note, "save"],
		[note, { during: ["undo"] }, paste, "save"]
	] as const satisfies readonly (readonly Step[])[]) {
		const d = await open(threeSlides())
		const original = await deckSummary(d, "pptx")

		await take(d, steps)
		await allUndone(d, original, true)
	}
})

it("a link set over an action no save writes is undone after a save (pptx)", async () => {
	const macro = text(2, "Run").replace("/>", '><a:hlinkClick r:id="" action="ppaction://macro?name=Run"/></p:cNvPr>')
	const d = await open(buildPptx({ slides: [{ shapes: macro }, { shapes: text(2, "Second") }] }))
	const link: DeckOp = {
		family: "shape",
		kind: "setAction",
		target: { slide: FIRST, id: 2 },
		trigger: "click",
		action: { kind: "slide", slide: SECOND }
	}

	expect(d.session.deck.nodes.get(FIRST)?.shapes[0]?.actions?.click?.kind).toBe("refused")
	await take(d, [link, "save", "undo", "save", "redo", "save", "undo", { during: ["redo"] }, "undo", "save"])
	expect(decodeUtf8(unzipSync(d.drive.files.get(d.drive.current) as Uint8Array)["ppt/slides/slide1.xml"] ?? new Uint8Array())).toContain(
		'action="ppaction://macro?name=Run"'
	)
})

// Effects a slide's timing holds.
const effects = (d: Drive, slide: SlideRef): EffectRow[] => {
	const rows = slideEffects(d.session.deck.nodes.get(slide)?.timing)

	return rows.kind === "effects" ? [...rows.rows] : []
}

describe("effects changed before a save, their shape's delete or the last change undone after it (pptx)", () => {
	const animate =
		(id: number): Step =>
		d => {
			const preset = effectPreset("entr", 10)

			if (preset === undefined) throw new Error("no preset")

			return addEffectsOp(FIRST, effects(d, FIRST), [{ id }], { preset, aspect: 4 / 3 }, "click") as DeckOp
		}
	const lasting =
		(durationMs: number): Step =>
		d => ({ family: "timing", kind: "setEffectTiming", slide: FIRST, node: effects(d, FIRST).at(-1)?.id ?? 0, timing: { durationMs } })
	const said = (d: Drive): unknown[] => effects(d, FIRST).map(({ shape, durationMs, step }) => [shape, durationMs, step])

	it.each([
		["added", mediaSlides, [animate(2)], deleteShape(FIRST, 2)],
		["lengthened", mediaSlides, [animate(2), "save", lasting(1100)], deleteShape(FIRST, 2)],
		["lengthened twice", mediaSlides, [animate(2), "save", lasting(1100)], lasting(2200)],
		["added to an empty main sequence", emptySequence, [animate(2)], deleteShape(FIRST, 2)]
	] as readonly (readonly [string, () => Uint8Array, readonly Step[], Step])[])("%s", async (_name, deck, edits, undone) => {
		const d = await open(deck())

		await take(d, edits)

		const before = said(d)

		await take(d, [undone, "save", "undo", "save"])
		expect(said(d)).toEqual(before)

		expect(said(await open(d.drive.files.get(d.drive.current) as Uint8Array))).toEqual(before)
	})

	it("one of the file, lengthened twice, keeps its own attributes", async () => {
		const made = await open(threeSlides())

		await take(made, [animate(2), "save"])

		const files = unzipSync(made.drive.files.get(made.drive.current) as Uint8Array)
		const slide = decodeUtf8(files["ppt/slides/slide1.xml"] ?? new Uint8Array()).replaceAll(
			' dur="500"',
			' dur="500" tmFilter="0,0; 1,1"'
		)
		const d = await open(zipSync({ ...files, "ppt/slides/slide1.xml": encodeUtf8(slide) }))

		await take(d, [lasting(1100)])

		const before = said(d)

		await take(d, [lasting(2200), "save", "undo", "save"])
		expect(said(await open(d.drive.files.get(d.drive.current) as Uint8Array))).toEqual(before)
		expect(
			decodeUtf8(unzipSync(d.drive.files.get(d.drive.current) as Uint8Array)["ppt/slides/slide1.xml"] ?? new Uint8Array())
		).toContain('tmFilter="0,0; 1,1"')
	})
})

async function take(d: Drive, steps: readonly Step[]): Promise<void> {
	for (const step of steps) {
		if (step === "undo" || step === "redo") expect(await d[step]()).toMatchObject({ ok: true })
		else if (step === "save") {
			const saved = await d.save()

			await checked(saved)

			if (saved.bytes !== undefined) {
				expect(await modelVsFile(d, saved.bytes, "pptx")).toBe("")
				expect(await drawings(d)).toEqual(await drawings(await reopened(saved.bytes, "pptx")))
			}
		} else if ("copy" in step) await copyTo(d, step.copy, step.shapes)
		else if ("during" in step) await uploading(d, step.during, step.landing === true)
		// (An op of its own per session: what applying it makes is noted for it.)
		else {
			const op = typeof step === "function" ? step(d) : "pasteOn" in step ? pasteOf(d, step.pasteOn) : step

			expect(await d.command(structuredClone(op))).toMatchObject({ ok: true })
		}
	}
}

async function uploading(d: Drive, steps: readonly Step[], landing: boolean): Promise<void> {
	const release = d.drive.hold()
	let ended = false
	const landed = d
		.begin()
		.then(async begun => {
			await begun.commit()

			return begun
		})
		.finally(() => {
			ended = true
		})

	while (d.drive.received === 0 && !ended) await new Promise(resolve => setTimeout(resolve, 1))

	// An edit whose reads wait for the commit ends once the save landed.
	const timer = setTimeout(release, landing ? 0 : 50)

	await take(d, steps)
	clearTimeout(timer)
	release()
	await checked(await landed)
}

// Undoes every step (each undo saved with `saves`), then everything again after a redo.
async function allUndone(d: Drive, original: readonly string[], saves: boolean): Promise<void> {
	const { history } = sessionEdits(d.session)

	for (const direction of ["undo", "redo", "undo"] as const) {
		while (direction === "undo" ? history.canUndo : history.canRedo) await take(d, saves ? [direction, "save"] : [direction])

		if (direction === "undo") expect(await deckSummary(d, "pptx")).toEqual(original)

		await take(d, ["save"])
	}
}

type Sequences = Readonly<Record<string, readonly Step[]>>

const SHARED: Sequences = {
	"a copy's picture deleted after its original": [
		copySlide(SECOND),
		deleteSlide(SECOND),
		deleteShape(COPY, 10),
		deleteSlide(FIRST),
		"save"
	],
	"the picture of a copy deleted before it, the originals after": [
		deleteShape(SECOND, 10),
		copySlide(SECOND),
		deleteSlide(FIRST),
		deleteSlide(SECOND),
		"save",
		rename(COPY, 12),
		"save"
	],
	"a slide put back and deleted again beside a picture put back": [
		deleteShape(SECOND, 10),
		"save",
		deleteSlide(FIRST),
		"save",
		"undo",
		"undo",
		deleteSlide(FIRST),
		"save"
	],
	"a chart two slides relate": [deleteShape(FIRST, 4), "save", copySlide(SECOND), deleteSlide(FIRST), deleteSlide(SECOND), "save"],
	"a chart two slides relate, edited on one and deleted from the other": [
		retitle(SECOND, 12, "Edited"),
		"save",
		deleteShape(FIRST, 4),
		"save"
	],
	"a chart two slides relate, edited on one, both then deleted": [
		retitle(SECOND, 12, "Edited"),
		"save",
		group(SECOND, 12, 11),
		deleteShape(SECOND, 13),
		"save",
		deleteShape(FIRST, 4),
		"save"
	],
	"a diagram whose layout two slides relate": [
		deleteShape(FIRST, 5),
		"save",
		copySlide(SECOND),
		deleteSlide(FIRST),
		deleteSlide(SECOND),
		"save"
	],
	"a diagram of a restored slide edited": [deleteSlide(SECOND), "save", "undo", nodeText(SECOND, 9, "Edited"), "save"],
	"a restored slide copied, its diagram grouped": [deleteSlide(FIRST), "save", "undo", copySlide(FIRST), group(FIRST, 5, 7), "save"],
	"an edited diagram deleted from a copy": [nodeText(SECOND, 9, "Edited"), copySlide(SECOND), deleteShape(COPY, 9), "save"],
	"an edited diagram copied, then deleted in a group": [
		nodeText(SECOND, 9, "Edited"),
		copyShape(SECOND, 9),
		"save",
		group(SECOND, 9, 11),
		deleteShape(SECOND, 14),
		"save"
	],
	"a diagram edited and deleted": [nodeText(SECOND, 9, "Edited"), deleteShape(SECOND, 9), "save", "undo", "save"],
	"an edited diagram deleted, put back and deleted again": [
		nodeText(SECOND, 9, "Edited"),
		deleteShape(SECOND, 9),
		"save",
		"undo",
		"save",
		deleteShape(SECOND, 9),
		"save",
		"undo",
		"save"
	],
	"a diagram put back, edited, the edit undone after a save": [
		deleteShape(SECOND, 9),
		"save",
		"undo",
		nodeText(SECOND, 9, "Edited"),
		"save",
		"undo",
		"save"
	],
	"a deleted diagram's edit undone after it was put back in a save": [
		nodeText(SECOND, 9, "Edited"),
		deleteShape(SECOND, 9),
		"save",
		"undo",
		"save",
		copySlide(FIRST),
		"save",
		"undo",
		"undo",
		"save"
	],
	"a copy of a diagram edited": [copyShape(SECOND, 9), nodeText(SECOND, 13, "Edited"), "save"],
	"a copied slide's diagram edited and deleted, the original's edited": [
		copySlide(FIRST),
		nodeText(COPY, 5, "Copy"),
		deleteShape(COPY, 5),
		nodeText(FIRST, 5, "Original"),
		"save",
		"undo",
		"undo",
		"save"
	],
	"a diagram put back, then edited": [deleteShape(SECOND, 9), "save", "undo", "save", nodeText(SECOND, 9, "Edited"), "save"],
	"a diagram edited beside an inserted one": [nodeText(SECOND, 9, "Edited"), insertDiagram(SECOND), "save"],
	"an inserted diagram deleted, another copied in its place and edited": [
		insertDiagram(SECOND),
		"save",
		deleteShape(SECOND, 13),
		copyShape(SECOND, 9),
		nodeText(SECOND, 9, "Edited"),
		"save"
	],
	"a second inserted diagram sent to the back, its slide deleted": [
		insertDiagram(SECOND),
		"save",
		insertDiagram(SECOND),
		toBack(SECOND, 14),
		deleteSlide(SECOND),
		"save"
	],
	"a diagram inserted beside another, made again, its slide copied": [
		insertDiagram(SECOND),
		"save",
		"undo",
		"redo",
		copySlide(SECOND),
		"save"
	],
	"a diagram brought to the front and edited, its slide deleted": [
		toFront(SECOND, 9),
		nodeText(SECOND, 9, "Edited"),
		deleteSlide(SECOND),
		"save"
	],
	"a diagram grouped and edited twice, its slide deleted": [
		group(SECOND, 9, 11),
		nodeText(SECOND, 9, "Edited"),
		nodeText(SECOND, 9, "Edited again"),
		deleteSlide(SECOND),
		"save"
	],
	"a diagram brought to the front and edited, then deleted": [
		toFront(SECOND, 9),
		nodeText(SECOND, 9, "Edited"),
		deleteShape(SECOND, 9),
		"save"
	],
	"a text link on a new copy": [copySlide(SECOND), textJump(COPY, 11, FIRST), "save", "undo", "undo", "save"],
	"a chart pasted on a copy and on its original, the first then edited": [
		deleteSlide(FIRST),
		copySlide(SECOND),
		insertPicture(COPY),
		{ copy: SECOND, shapes: [12] },
		{ pasteOn: COPY },
		{ pasteOn: SECOND },
		retitle(COPY, 14, "Edited"),
		"save"
	],
	"a restored slide's diagram deleted after the slide it shares parts with": [
		deleteSlide(FIRST),
		"save",
		"undo",
		deleteSlide(SECOND),
		deleteShape(FIRST, 5),
		"save"
	]
}

const UPLOADING: Sequences = {
	"a slide put back as its delete uploads, its diagram laid out as that uploads": [
		deleteSlide(SECOND),
		{ during: ["undo", deleteSlide(FIRST)] },
		{ during: [layOut(SECOND, 9)] },
		"undo",
		"save",
		"redo",
		"save"
	],
	"a slide put back as its delete uploads, its diagram laid out and that undone as that uploads": [
		deleteSlide(SECOND),
		{ during: ["undo", deleteSlide(FIRST)] },
		{ during: [layOut(SECOND, 9), "undo"] },
		"save",
		"redo",
		"save"
	],
	"a member of a group on a new copy renamed, the group renamed once it landed": [
		copySlide(FIRST),
		{ during: [rename(COPY, 24)] },
		rename(COPY, 22),
		"save"
	],
	"a diagram's edit undone": [nodeText(FIRST, 5, "Edited"), { during: ["undo"] }],
	"a diagram's edit undone and made again": [nodeText(FIRST, 5, "Edited"), { during: ["undo", "redo"] }, "save"],
	"a diagram's edit undone, the diagram deleted": [nodeText(FIRST, 5, "Edited"), { during: ["undo", deleteShape(FIRST, 5)] }, "save"],
	"a diagram's edit undone, its slide copied": [nodeText(FIRST, 5, "Edited"), { during: ["undo", copySlide(FIRST)] }, "save"],
	"a diagram's edit made and undone again in saves of their own": [
		nodeText(FIRST, 5, "Edited"),
		"save",
		"undo",
		{ during: ["redo"] },
		{ during: ["undo"] }
	],
	"a copied diagram undone, one inserted in its place": [
		copyShape(SECOND, 9),
		{ during: ["undo", insertDiagram(SECOND)] },
		"undo",
		"save",
		"redo",
		"save"
	],
	"a copied diagram undone, one inserted in its place made again": [
		copyShape(SECOND, 9),
		{ during: ["undo", insertDiagram(SECOND), "undo", "redo"] },
		"save",
		"undo",
		"redo",
		"save"
	],
	"an inserted diagram undone and made again": [
		insertDiagram(SECOND),
		{ during: ["undo", "redo"] },
		"save",
		"undo",
		"save",
		"redo",
		"save"
	],
	"a chart's edit undone, the chart deleted": [retitle(FIRST, 4, "Edited"), { during: ["undo", deleteShape(FIRST, 4)] }, "save"],
	"a new copy deleted as it lands": [copySlide(FIRST), { during: [deleteSlide(COPY)], landing: true }, "save"],
	"a new copy deleted, put back in the next upload": [copySlide(FIRST), { during: [deleteSlide(COPY)] }, { during: ["undo"] }],
	"ink put back, its slide deleted after the copy that shares it is undone": [
		copySlide(FIRST),
		deleteShape(FIRST, 8),
		{ during: ["undo", "undo"] },
		deleteSlide(FIRST),
		"save"
	],
	"an edited copy deleted while the delete of its original uploads, both put back": [
		copySlide(FIRST),
		nodeText(COPY, 5, "Edited"),
		deleteSlide(FIRST),
		{ during: [deleteSlide(COPY), "undo"] },
		"undo",
		"save",
		"undo",
		"save"
	],
	"a slide put back, the copy of it copied": [
		copySlide(FIRST),
		deleteSlide(FIRST),
		{ during: ["undo", copySlide(COPY)] },
		rename(SECOND_COPY, 21),
		"save"
	],
	"a chart put back into a group deleted then": [
		deleteShape(FIRST, 25),
		"save",
		"undo",
		{ during: [deleteShape(FIRST, 22)] },
		{ during: [copySlide(FIRST)] },
		"save"
	]
}

const LANDING: Sequences = {
	"a diagram's edit on a new copy undone and made again as it lands": [
		copySlide(SECOND),
		nodeText(COPY, 9, "Edited"),
		{ during: ["undo", "redo"], landing: true }
	],
	"an edited slide deleted after a copy made before the edit was put back and deleted again": [
		copySlide(SECOND),
		copySlide(COPY),
		nodeText(SECOND, 9, "Edited"),
		deleteSlide(SECOND_COPY),
		"save",
		{ during: ["undo", "redo"], landing: true },
		deleteSlide(SECOND)
	],
	"a chart ungrouped, grouped and ungrouped again, then edited": [
		rename(FIRST, 21),
		"save",
		"undo",
		{ during: [{ family: "shape", kind: "ungroup", slide: FIRST, group: 22 }], landing: true },
		{ during: ["undo", "redo"], landing: true },
		{ during: [retitle(FIRST, 25, "Edited")], landing: true }
	],
	"a diagram copied as a save that moves it in its slide lands": [
		{ during: [copySlide(SECOND), insertDiagram(COPY)] },
		{ during: [rename(COPY, 11)] },
		"undo",
		group(COPY, 10, 11),
		{ during: [copyShape(COPY, 13)] }
	],
	"a copied diagram on a copy that is copied and deleted": [
		copySlide(SECOND),
		"save",
		copyShape(COPY, 9),
		copyShape(COPY, 10),
		{ during: ["undo", copySlide(COPY)], landing: true },
		deleteSlide(COPY),
		"save"
	]
}

const PICTURES: Sequences = {
	"a replaced picture, its slide and the others deleted one by one": [
		newPicture(FIRST, 4),
		deleteShape(THIRD, 4),
		deleteSlide(FOURTH),
		"save",
		deleteSlide(FIRST),
		"save",
		deleteSlide(SECOND),
		"save"
	],
	"a shared chart edited after its slide was read again": [
		rename(SECOND, 2),
		{ during: [toBack(FOURTH, 5)] },
		"undo",
		{ during: ["redo", retitle(FOURTH, 5, "Edited")] },
		"save"
	],
	"a diagram inserted for a chart, its slide deleted": [
		deleteShape(SECOND, 5),
		insertDiagram(SECOND),
		deleteSlide(SECOND),
		"save",
		"undo",
		"save"
	],
	"a shared chart of a file without its workbook edited on both slides": [retitle(FOURTH, 5, "One"), retitle(SECOND, 5, "Two"), "save"]
}

const PLAIN: Sequences = {
	"a picture replaced and scaled in one save, on a slide put back before": [
		deleteSlide(FIRST),
		{ during: ["undo"] },
		"save",
		newPicture(FIRST, 4),
		smaller,
		{ during: [rename(FIRST, 2)] },
		"save"
	],
	"a linked shape pasted before and after the slide it links to is deleted": [
		jumpTo(SECOND, 2, FIRST),
		{ copy: SECOND, shapes: [2] },
		{ pasteOn: SECOND },
		deleteSlide(FIRST),
		"save",
		addSlide,
		{ pasteOn: COPY },
		"save"
	],
	"a linked shape pasted after the slide it links to is deleted": [
		jumpTo(SECOND, 2, FIRST),
		{ copy: SECOND, shapes: [2] },
		deleteSlide(FIRST),
		"save",
		{ pasteOn: THIRD },
		"save"
	],
	"a linked shape pasted as the slide it links to is deleted, that slide made and linked to while a save uploads": [
		rename(SECOND, 2),
		{ during: [addSlide, jumpTo(SECOND, 2, COPY), { copy: SECOND, shapes: [2] }, deleteSlide(COPY), { pasteOn: SECOND }] },
		"save"
	],
	"a linked shape pasted while the slide it links to, never saved, is deleted as it uploads": [
		addSlide,
		jumpTo(SECOND, 2, COPY),
		{ copy: SECOND, shapes: [2] },
		{ during: [deleteSlide(COPY), { pasteOn: SECOND }] },
		"save"
	],
	"a linked shape pasted after the new slide it links to is deleted, neither saved": [
		addSlide,
		jumpTo(SECOND, 2, COPY),
		{ copy: SECOND, shapes: [2] },
		deleteSlide(COPY),
		{ pasteOn: SECOND },
		"save"
	],
	"a picture of a slide put back pasted on another": [
		deleteSlide(FIRST),
		"save",
		"undo",
		{ copy: FIRST, shapes: [4] },
		{ pasteOn: SECOND },
		"save",
		deleteSlide(FIRST),
		"save"
	],
	"a new theme's layout deleted, both undone while they upload, the theme applied again": [
		{ family: "design", kind: "setTheme", theme: { kind: "gallery", id: "filen", variant: 0 }, slides: [FIRST] },
		({ session: { deck } }) => ({ family: "slide", kind: "deleteLayout", layout: deck.layouts.at(-1) as SlideRef }),
		{ during: ["undo", "undo"] },
		"redo",
		"save",
		"redo",
		"save"
	],
	"a slide put back after one of its pictures was deleted, the other renamed": [
		deleteShape(FIRST, 5),
		deleteSlide(FIRST),
		"save",
		"undo",
		rename(FIRST, 4),
		"save",
		"undo",
		"save",
		"undo",
		"save"
	],
	"a slide put back after one of its pictures was deleted, the other deleted too": [
		deleteShape(FIRST, 5),
		deleteSlide(FIRST),
		"save",
		"undo",
		deleteShape(FIRST, 4),
		"save",
		"undo",
		"save",
		"undo",
		"save"
	],
	"a linked shape grouped, the slide it links to deleted": [
		jumpTo(FIRST, 2, THIRD),
		"save",
		group(FIRST, 2, 4),
		deleteSlide(THIRD),
		"save",
		"undo",
		"undo",
		"undo",
		"save"
	],
	"a linked shape deleted after the slide it links to": [
		jumpTo(SECOND, 2, FIRST),
		{ during: [deleteSlide(FIRST)] },
		deleteShape(SECOND, 2),
		"save",
		"undo",
		"undo",
		"undo",
		"save"
	],
	"a shape's web address taken off, all of it made again": [
		linkTo(SECOND, 2, "https://example.com/a"),
		"save",
		group(SECOND, 2, 3),
		{ family: "shape", kind: "setAction", target: { slide: SECOND, id: 2 }, trigger: "click", action: undefined },
		"save"
	],
	"a slide linked to itself": [jumpTo(SECOND, 2, SECOND), "save", deleteSlide(SECOND), "save", "undo", "undo", "save"],
	"a copy of a slide linked to itself deleted while a save uploads": [
		jumpTo(SECOND, 2, SECOND),
		{ during: [rename(SECOND, 3)] },
		copySlide(SECOND),
		{ during: [deleteSlide(COPY)] },
		"save",
		"undo",
		"save"
	],
	"a new slide put back, its first notes landing beside another edit": [
		addSlide,
		{ during: [deleteSlide(COPY)] },
		"undo",
		setNotes(COPY, "Notes"),
		{ during: [deleteShape(FIRST, 5)] },
		"save"
	],
	"a new slide's diagram undone and made again": [
		addSlide,
		"save",
		insertDiagram(COPY),
		"save",
		"undo",
		"save",
		"undo",
		"save",
		"redo",
		"redo",
		"save"
	],
	"a new slide and its diagram undone and made again": [
		addSlide,
		insertDiagram(COPY),
		"save",
		"undo",
		"save",
		"undo",
		"save",
		"redo",
		"redo",
		"save"
	],
	"a new slide with a diagram deleted": [addSlide, insertDiagram(COPY), "save", deleteSlide(COPY), "save", "undo", "save"],
	"a new slide with a diagram deleted, put back as the delete uploads": [
		addSlide,
		insertDiagram(COPY),
		"save",
		deleteSlide(COPY),
		{ during: ["undo"] },
		"save"
	],
	"the first notes undone as they land, then made again and edited": [
		setNotes(SECOND, "Notes"),
		{ during: ["undo"] },
		"redo",
		setNotes(SECOND, "Edited"),
		"save"
	],
	"a theme undone as it lands, then applied again and scaled": [applyTheme, { during: ["undo"] }, "redo", smaller, "save"],
	"a theme and the first notes undone, made again across saves": [
		setNotes(SECOND, "Notes"),
		applyTheme,
		"undo",
		"undo",
		"redo",
		"save",
		"redo",
		"save"
	],
	"the first notes undone, their slide deleted": [setNotes(SECOND, "Notes"), "save", "undo", deleteSlide(SECOND), "save", "undo", "save"],
	"the first notes' slide deleted, notes on another undone": [
		setNotes(SECOND, "Notes"),
		"save",
		deleteSlide(SECOND),
		"save",
		setNotes(FIRST, "Other notes"),
		"save",
		"undo",
		"save",
		"undo",
		"save"
	],
	"a theme applied while the first notes upload": [setNotes(SECOND, "Notes"), { during: [applyTheme] }, "save"]
}

const linkedSlides = (): Uint8Array =>
	threeSlides({ shapes: text(2, "Third") + wrapped(3, "rId9"), rels: [["rId9", "slide", "slide1.xml"]] })
const LINKED: Sequences = {
	"a wrapped shape and the slide it links to put back in one save": [
		deleteSlide(THIRD),
		"save",
		deleteSlide(FIRST),
		"save",
		"undo",
		"undo",
		"save"
	],
	"a wrapped shape linked to a slide deleted after it": [
		deleteShape(THIRD, 3),
		deleteSlide(FIRST),
		"save",
		"undo",
		"save",
		"undo",
		"save"
	]
}

// The first slide's diagram, and a chart beside a shape the file links to that slide on the second.
const linkedChart = (): Uint8Array =>
	objects({
		parts: PLAIN_CHART,
		second: {
			shapes:
				chartFrame(12, "rId61") +
				text(13, "jump").replace("/>", '><a:hlinkClick r:id="rId62" action="ppaction://hlinksldjump"/></p:cNvPr>'),
			rels: [
				["rId61", "chart", "../charts/chart1.xml"],
				["rId62", "slide", "slide1.xml"]
			]
		}
	})
const LINKED_CHART: Sequences = {
	"a slide and the one linked to it deleted together beside a copy": [
		copySlide(SECOND),
		{ family: "slide", kind: "delete", slides: [FIRST, SECOND] },
		"save",
		"undo",
		"save"
	],
	"a chart and a link pasted, the diagram of the slide it names edited twice after that was put back": [
		{ copy: SECOND, shapes: [12, 13] },
		{ pasteOn: SECOND },
		deleteSlide(FIRST),
		"save",
		"undo",
		nodeText(FIRST, 5, "One"),
		nodeText(FIRST, 5, "Two"),
		"save",
		"undo",
		"undo",
		"save"
	]
}

// A slide related to a picture its markup does not name.
const unnamedPicture = (): Uint8Array =>
	buildPptx({
		slides: [
			{ shapes: text(2, "First") + text(3, "Other"), rels: [["rId9", "image", "../media/image1.png"]] },
			{ shapes: text(2, "Second") }
		],
		parts: { "ppt/media/image1.png": { data: png(3, 2), type: "image/png" } }
	})
const UNNAMED: Sequences = {
	"a slide with a picture its markup does not name copied and deleted, then its copy edited": [
		copySlide(FIRST),
		deleteSlide(FIRST),
		"save",
		deleteShape(COPY, 2),
		"save"
	]
}

const fill = (background: Extract<DeckOp, { family: "design"; kind: "setBackground" }>["background"], picture = false): DeckOp => ({
	family: "design",
	kind: "setBackground",
	slides: [FIRST],
	background,
	...(picture ? { image: { bytes: png(9, 9), contentType: "image/png", width: 9, height: 9 } } : {})
})
const BACKGROUNDS: Readonly<Record<string, DeckOp>> = {
	solid: fill({ kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb: "ABCDEF" } } }),
	gradient: fill({
		kind: "fill",
		fill: {
			kind: "gradient",
			stops: [
				{ pos: 0, color: { kind: "srgb", rgb: "FF0000" } },
				{ pos: 100_000, color: { kind: "srgb", rgb: "0000FF" } }
			],
			linear: { angle: 5_400_000, scaled: false }
		}
	}),
	picture: fill({ kind: "fill", fill: { kind: "picture", stretch: { l: 0, t: 0, r: 0, b: 0 } } }, true),
	none: fill(undefined),
	"every slide's": {
		family: "design",
		kind: "setBackground",
		slides: "all",
		background: { kind: "fill", fill: { kind: "solid", color: { kind: "srgb", rgb: "ABCDEF" } } }
	}
}
const noTransition: DeckOp = { family: "transition", kind: "set", slides: [FIRST], transition: undefined }
const noEffect: DeckOp = { family: "timing", kind: "removeEffect", slide: FIRST, node: 5 }

const ownBackground = (own: string, words: string): string =>
	`<p:cSld><p:bg bwMode="auto">${own}</p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${text(2, words)}</p:spTree></p:cSld>`

// A slide with a picture background, a transition with a sound and an effect with one; one with a plain background; one
// with a theme background.
const mediaSlides = (): Uint8Array =>
	buildPptx({
		slides: [
			{
				shapes: ownBackground(
					'<p:bgPr><a:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr>',
					"First"
				),
				after:
					'<p:transition><p:sndAc><p:stSnd><p:snd r:embed="rId10" name="ding.wav"/></p:stSnd></p:sndAc></p:transition>' +
					'<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst><p:par><p:cTn id="3" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="4" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="5" presetID="1" presetClass="entr" presetSubtype="0" fill="hold" nodeType="clickEffect"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst><p:set><p:cBhvr><p:cTn id="6" dur="1" fill="hold"/><p:tgtEl><p:spTgt spid="2"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set></p:childTnLst><p:subTnLst><p:audio><p:cMediaNode><p:cTn id="7" display="0" masterRel="sameClick"/><p:tgtEl><p:sndTgt r:embed="rId11" name="dong.wav"/></p:tgtEl></p:cMediaNode></p:audio></p:subTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:seq></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>',
				rels: [
					["rId9", "image", "../media/image1.png"],
					["rId10", "audio", "../media/audio1.wav"],
					["rId11", "audio", "../media/audio2.wav"]
				]
			},
			{ shapes: ownBackground('<p:bgPr><a:solidFill><a:srgbClr val="112233"/></a:solidFill><a:effectLst/></p:bgPr>', "Second") },
			{ shapes: ownBackground('<p:bgRef idx="1002"><a:schemeClr val="bg2"/></p:bgRef>', "Third") }
		],
		parts: {
			"ppt/media/image1.png": { data: png(3, 2), type: "image/png" },
			"ppt/media/audio1.wav": { data: new Uint8Array([82, 73, 70, 70, 1]), type: "audio/wav" },
			"ppt/media/audio2.wav": { data: new Uint8Array([82, 73, 70, 70, 2]), type: "audio/wav" }
		}
	})

// A slide whose timing has a main sequence without an effect.
const emptySequence = (): Uint8Array =>
	buildPptx({
		slides: [
			{
				shapes: text(2, "First"),
				after: '<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst><p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"/><p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst><p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst></p:seq></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>'
			}
		]
	})

// Each slide's background, transition and timing as its markup states them.
function pageMarkup(bytes: Uint8Array): string[] {
	return Object.entries(unzipSync(bytes, { filter: ({ name }) => /^ppt\/slides\/slide\d+\.xml$/u.test(name) }))
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([, slide]) => /<p:cSld>(.*?)<p:spTree>|<p:transition.*$/gsu[Symbol.match](decodeUtf8(slide))?.join("") ?? "")
}

describe("a background, a transition or a timing of the file is written again after an undo (pptx)", () => {
	for (const [name, steps] of [
		...Object.entries(BACKGROUNDS).map(([kind, op]) => [`another background (${kind})`, [op]] as const),
		["no transition", [noTransition]] as const,
		["no effect", [noEffect]] as const,
		["no shape", [deleteShape(FIRST, 2)]] as const,
		["none of them", [fill(undefined), noTransition, noEffect]] as const
	])
		it(name, async () => {
			const undo = steps.map(() => "undo" as const)
			const redo = steps.map(() => "redo" as const)

			for (const between of [
				[...steps, "save", ...undo],
				[...steps, "save", ...undo, "save", ...redo, "save", ...undo],
				[...steps, { during: undo }],
				[copySlide(FIRST), ...steps, "save", ...undo, "save", ...redo, "save", ...undo, "undo"],
				[...steps, "save", copySlide(FIRST), "save", "undo", ...undo],
				[...steps, copySlide(FIRST), "save", "undo", "save", ...undo],
				[...steps, "save", deleteSlide(FIRST), "save", "undo", ...undo],
				[...steps, "save", ...undo, deleteSlide(FIRST), "save", "undo"],
				[...steps, "save", ...undo, copySlide(FIRST), deleteSlide(FIRST), "save", "undo", "undo"],
				[...steps, "save", ...undo, rename(FIRST, 2)]
			] as const satisfies readonly (readonly Step[])[]) {
				const bytes = mediaSlides()
				const d = await open(bytes)

				await take(d, [...between, rename(SECOND, 2)])

				const saved = await d.save()

				await checked(saved)
				expect(pageMarkup(saved.bytes ?? new Uint8Array())).toEqual(pageMarkup(bytes))
			}
		})
})

describe("sessions over slides that share parts are undone and saved whole (pptx)", () => {
	for (const [deck, sequences] of [
		[twoSlides, SHARED],
		[twoSlides, UPLOADING],
		[twoSlides, LANDING],
		[fourSlides, PICTURES],
		[threeSlides, PLAIN],
		[linkedSlides, LINKED],
		[linkedChart, LINKED_CHART],
		[unnamedPicture, UNNAMED]
	] as const)
		for (const [name, steps] of Object.entries(sequences))
			it(sequences === UPLOADING || sequences === LANDING ? `while a save uploads: ${name}` : name, async () => {
				for (const saves of [false, true]) {
					const d = await open(deck())
					const original = await deckSummary(d, "pptx")

					await take(d, steps)
					await allUndone(d, original, saves)
				}
			})
})
