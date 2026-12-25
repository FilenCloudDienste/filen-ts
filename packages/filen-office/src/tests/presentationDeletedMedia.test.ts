import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { DEFLATE_HELD } from "../core/opc/mediaPolicy"
import { pasteShapesOp } from "../core/presentation/edit/clip"
import type { DeckOp } from "../core/presentation/edit/ops"
import { DECK_HISTORY_LIMITS } from "../core/presentation/edit/history"
import { releasedMediaBytes } from "../core/pptx/write/parts"
import type { Run, ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { smartArtLayoutDef } from "../core/smartart/gallery/defs"
import { clip } from "../dom/presentation/engine/clip"
import { convertCapability } from "../dom/presentation/engine/convert"
import { embeddedCapability } from "../dom/presentation/engine/embedded"
import { findInDeck } from "../dom/presentation/engine/find"
import { pictureFormat } from "../dom/presentation/engine/picture"
import { review } from "../dom/presentation/engine/review"
import { viewCapability, readImage } from "../dom/presentation/engine/view"
import { CORPUS_DIR } from "./corpusDir"
import { modelVsFile, reopened } from "./modelVsFile"
import { odpBytes } from "./odpFixtures"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import {
	ADDRESS,
	chartFrame,
	CX,
	diagramData,
	diagramFrame,
	DML,
	DRAWING,
	entries,
	graphicFrame,
	IMAGE,
	MS_2007,
	MS_2014,
	objects,
	OFFICE,
	pic,
	PLAIN_CHART,
	RELS,
	WORKBOOK
} from "./presentationPartFixtures"
import { danglingReferences } from "./pptxWriteFixtures"
import { png } from "./presentationObjectsFixtures"
import { savePortReader, type SavePortEnd } from "@filen/shared/savePort"

// A picture of the source deck deleted: its image leaves the file with the save once nothing in the deck relates it
// (its relationship and content-type override with it; the manifest entry in ODP), and an undo after that save puts
// the picture back with its bytes. An image another slide still shows stays.

type Format = "pptx" | "odp"

function pptx(shared: boolean): Uint8Array {
	const slide = (picture: boolean) => ({
		shapes: sp(2, "Title 1", 'type="title"', "", body(para("Pictures"))) + (picture ? pic(4, "rId9") : ""),
		rels: picture ? ([["rId9", "image", "../media/image1.png"]] as const) : []
	})

	return buildPptx({
		slides: [slide(true), slide(shared)],
		parts: { "ppt/media/image1.png": { data: IMAGE, type: "image/png" } }
	})
}

function odp(shared: boolean): Uint8Array {
	const frame =
		'<draw:frame draw:name="Picture" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="2cm"><draw:image xlink:href="Pictures/image1.png" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>'
	const page = (name: string, picture: boolean): string =>
		`<draw:page draw:name="${name}" draw:master-page-name="M">${picture ? frame : ""}<draw:frame draw:name="T" svg:x="1cm" svg:y="4cm" svg:width="5cm" svg:height="2cm"><draw:text-box><text:p>${name}</text:p></draw:text-box></draw:frame></draw:page>`

	return odpBytes({
		body: page("One", true) + page("Two", shared),
		extra: [{ name: "Pictures/image1.png", data: IMAGE, mediaType: "image/png" }]
	})
}

const text = (files: Map<string, Uint8Array>, name: string): string => new TextDecoder().decode(files.get(name) ?? new Uint8Array(0))
const IMAGE_NAME: Readonly<Record<Format, string>> = { pptx: "ppt/media/image1.png", odp: "Pictures/image1.png" }

const pictureOf = (node: SlideNode | undefined): ShapeNode | undefined => node?.shapes.find(shape => shape.kind === "pic")

describe("a source picture deleted", () => {
	for (const format of ["pptx", "odp"] as const) {
		it(`${format}: its image leaves the file with the save; an undo after it brings the picture back`, async () => {
			const d = await reopened(format === "pptx" ? pptx(false) : odp(false), format)
			const slide = d.session.deck.slides[0] as SlideRef

			await review(d.context, slide)

			const picture = pictureOf(d.session.deck.nodes.get(slide)) as ShapeNode

			expect((await d.command({ family: "shape", kind: "delete", slide, shapes: [picture.id] })).ok).toBe(true)

			const deleted = await d.save()

			expect(deleted.result.kind).toBe("written")

			const files = await entries(deleted.bytes as Uint8Array)

			expect(files.has(IMAGE_NAME[format])).toBe(false)

			if (format === "pptx") {
				expect(text(files, "ppt/slides/_rels/slide1.xml.rels")).not.toContain("image1.png")
				expect(text(files, "[Content_Types].xml")).not.toContain("image1.png")
				expect(await danglingReferences(deleted.bytes as Uint8Array)).toEqual([])
			} else expect(text(files, "META-INF/manifest.xml")).not.toContain("Pictures/image1.png")

			expect(await modelVsFile(d, deleted.bytes as Uint8Array, format)).toBe("")
			expect((await d.undo()).ok).toBe(true)

			// Shown again before any save: its bytes are the session's.
			// (A pptx picture is drawn from its markup, its blip's relationship resolved by the renderer; an ODP one names
			// its entry.)
			const fill = pictureOf(d.session.deck.nodes.get(slide))?.props?.fill
			const part =
				fill !== undefined && fill !== "none" && fill.kind === "picture" && fill.part !== undefined
					? fill.part
					: `/${IMAGE_NAME[format]}`

			expect(pictureOf(d.session.deck.nodes.get(slide))).toBeDefined()
			expect((await readImage(d.session, part))?.bytes).toEqual(IMAGE)

			const undone = await d.save()

			expect(undone.result.kind).toBe("written")

			const back = await entries(undone.bytes as Uint8Array)
			const image = [...back].find(([name]) => /(?:ppt\/media|Pictures)\//u.test(name))

			expect(image?.[1]).toEqual(IMAGE)
			if (format === "pptx") expect(await danglingReferences(undone.bytes as Uint8Array)).toEqual([])
			expect(await modelVsFile(d, undone.bytes as Uint8Array, format)).toBe("")

			// Redone: it leaves the file again.
			expect((await d.redo()).ok).toBe(true)

			const redone = await d.save()

			expect(redone.result.kind).toBe("written")
			expect([...(await entries(redone.bytes as Uint8Array)).keys()].filter(name => /(?:ppt\/media|Pictures)\//u.test(name))).toEqual(
				[]
			)
			expect((await d.undo()).ok).toBe(true)
			expect((await d.save()).result.kind).toBe("written")

			const again = await reopened(undone.bytes as Uint8Array, format)
			const ref = again.session.deck.slides[0] as SlideRef

			await review(again.context, ref)
			expect(pictureOf(again.session.deck.nodes.get(ref))).toBeDefined()
			expect((await again.save()).result.kind).toBe("unchanged")
		})

		it(`${format}: an image another slide still shows stays`, async () => {
			const d = await reopened(format === "pptx" ? pptx(true) : odp(true), format)
			const slide = d.session.deck.slides[0] as SlideRef

			await review(d.context, slide)

			const picture = pictureOf(d.session.deck.nodes.get(slide)) as ShapeNode

			expect((await d.command({ family: "shape", kind: "delete", slide, shapes: [picture.id] })).ok).toBe(true)

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")
			expect((await entries(saved.bytes as Uint8Array)).get(IMAGE_NAME[format])).toEqual(IMAGE)
			expect(await modelVsFile(d, saved.bytes as Uint8Array, format)).toBe("")
		})

		it(`${format}: a save with no picture deleted is unchanged, and an edit leaves the image as it was`, async () => {
			const d = await reopened(format === "pptx" ? pptx(false) : odp(false), format)

			expect((await d.save()).result.kind).toBe("unchanged")

			const slide = d.session.deck.slides[1] as SlideRef

			expect((await d.command({ family: "slide", kind: "hide", slides: [slide], hidden: true })).ok).toBe(true)

			const saved = await d.save()

			expect(saved.result.kind).toBe("written")
			expect((await entries(saved.bytes as Uint8Array)).get(IMAGE_NAME[format])).toEqual(IMAGE)
		})
	}
})

// An embedded object of an ODP deck (a chart, an OLE object) deleted: its whole Object N/ folder and its
// ObjectReplacements image leave the file with their manifest entries, and an undo after that save puts every entry
// back byte for byte.
const ODP_THUMBNAIL = "Thumbnails/thumbnail.png"

describe("a source embedded object deleted (ODP)", () => {
	for (const name of ["odftk__Presentation1_INVALID.odp", "lo__BarChartVeryLongLabel.odp"]) {
		const path = join(CORPUS_DIR, "odp", name)

		it.skipIf(!existsSync(path))(`${name}: its folder and replacement image leave the file; an undo brings them back`, async () => {
			const source = new Uint8Array(readFileSync(path))
			const before = await entries(source)
			const d = await reopened(source, "odp")
			let target: { slide: SlideRef; id: number } | undefined

			for (const slide of d.session.deck.slides) {
				await review(d.context, slide)

				const frame = d.session.deck.nodes.get(slide)?.shapes.find(shape => shape.kind === "frame" && shape.frame?.kind !== "table")

				if (frame !== undefined) {
					target = { slide, id: frame.id }
					break
				}
			}

			expect(target).toBeDefined()

			const { slide, id } = target as { slide: SlideRef; id: number }

			expect((await d.command({ family: "shape", kind: "delete", slide, shapes: [id] })).ok).toBe(true)

			const deleted = await d.save()

			expect(deleted.result.kind).toBe("written")

			const after = await entries(deleted.bytes as Uint8Array)
			// The first page's preview is stale once content.xml is rewritten, so the save drops it (ODF 1.3 Part 2 §3.8)
			// and nothing brings it back.
			const gone = [...before.keys()].filter(entry => !after.has(entry) && entry !== ODP_THUMBNAIL)

			expect(after.has(ODP_THUMBNAIL)).toBe(false)
			const folder = gone.find(entry => /^Object [^/]+\/$|^Object [^/]+\/content\.xml$/u.test(entry))?.split("/")[0] ?? ""

			expect(folder).not.toBe("")
			if (before.has(`ObjectReplacements/${folder}`)) expect(gone).toContain(`ObjectReplacements/${folder}`)
			expect([...after.keys()].filter(entry => entry.startsWith(`${folder}/`))).toEqual([])
			expect(text(after, "META-INF/manifest.xml")).not.toContain(`"${folder}/`)
			expect(text(after, "META-INF/manifest.xml")).not.toContain(`"ObjectReplacements/${folder}"`)
			expect(await modelVsFile(d, deleted.bytes as Uint8Array, "odp")).toBe("")
			expect((await d.undo()).ok).toBe(true)

			const undone = await d.save()

			expect(undone.result.kind).toBe("written")

			const back = await entries(undone.bytes as Uint8Array)

			for (const entry of gone) expect(back.get(entry), entry).toEqual(before.get(entry))
			expect(await modelVsFile(d, undone.bytes as Uint8Array, "odp")).toBe("")
		})
	}
})

// A chart, a diagram, ink and a linked shape of a pptx slide deleted: every part only they used, their relationships and
// the link's address leave the file, and an undo after that save puts all of it back byte for byte.

// A second diagram on the first slide (shape 9), sharing the first one's layout, style, colours and picture.
function twoDiagrams(): Uint8Array {
	return objects({
		shapes: diagramFrame(9, 50),
		rels: [
			["rId50", "diagramData", "../diagrams/data2.xml"],
			["rId51", "diagramLayout", "../diagrams/layout1.xml"],
			["rId52", "diagramQuickStyle", "../diagrams/quickStyle1.xml"],
			["rId53", "diagramColors", "../diagrams/colors1.xml"],
			["rId54", `${MS_2007}/diagramDrawing`, "../diagrams/drawing2.xml"]
		],
		parts: {
			"ppt/diagrams/data2.xml": { data: diagramData("Other", "rId54"), type: `${DML}.diagramData+xml` },
			"ppt/diagrams/_rels/data2.xml.rels": RELS(["rId1", `${OFFICE}/image`, "../media/image5.png"]),
			"ppt/diagrams/drawing2.xml": { data: DRAWING, type: "application/vnd.ms-office.drawingml.diagramDrawing+xml" }
		}
	})
}

const RELATED = /^ppt\/(?:charts|diagrams|embeddings|media|ink)\//u
const SLIDE_RELS = "ppt/slides/_rels/slide1.xml.rels"
const CHART_PARTS = [
	"ppt/charts/_rels/chart1.xml.rels",
	"ppt/charts/chart1.xml",
	"ppt/charts/style1.xml",
	"ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx"
]
const DIAGRAM_PARTS = [
	"ppt/diagrams/_rels/data1.xml.rels",
	"ppt/diagrams/colors1.xml",
	"ppt/diagrams/data1.xml",
	"ppt/diagrams/drawing1.xml",
	"ppt/diagrams/layout1.xml",
	"ppt/diagrams/quickStyle1.xml",
	"ppt/media/image5.png"
]

type Drive = Awaited<ReturnType<typeof reopened>>

function relationshipsIn(rels: string): string[] {
	return [...rels.matchAll(/<Relationship ([^>]*)\/>/gu)].map(match => (match[1] ?? "").split(" ").sort().join(" ")).sort()
}

async function deleting(d: Drive, shapes: readonly number[], at = 0): Promise<Map<string, Uint8Array>> {
	const slide = d.session.deck.slides[at] as SlideRef

	await review(d.context, slide)
	expect((await d.command({ family: "shape", kind: "delete", slide, shapes })).ok).toBe(true)

	return written(d)
}

async function written(d: Drive): Promise<Map<string, Uint8Array>> {
	const saved = await d.save()

	expect(saved.result).toMatchObject({ kind: "written" })

	const files = await entries(saved.bytes as Uint8Array)

	// The source's chart relates a part the deck never had.
	expect((await danglingReferences(saved.bytes as Uint8Array)).filter(each => !each.endsWith("gone.xml"))).toEqual([])
	expect(await modelVsFile(d, saved.bytes as Uint8Array, "pptx")).toBe("")

	return files
}

const drawn = async (d: Drive, at = 0): Promise<string> =>
	JSON.stringify((await viewCapability.render(d.context, [d.session.deck.slides[at] as SlideRef]))[0]?.layers).replaceAll(/raw:\d+/gu, "")

const IMAGE_B = png(5, 4)

// The bytes of every chart, diagram, workbook, medium and ink part, whatever their names.
function contents(files: Map<string, Uint8Array>): string[] {
	return [...files]
		.filter(([name]) => RELATED.test(name) && !name.endsWith(".rels"))
		.map(([, bytes]) => Buffer.from(bytes).toString("base64"))
		.sort()
}

// The deck as its OpenDocument copy has it now.
async function converted(d: Drive): Promise<{ readonly files: Map<string, Uint8Array>; readonly losses: unknown }> {
	const { port1, port2 } = new MessageChannel()
	const reader = savePortReader(port2 as unknown as SavePortEnd)
	const chunks: Uint8Array[] = []
	const report = convertCapability.freshParts(d.context, "odp", port1 as never)

	for (let chunk = await reader.read(); chunk !== undefined; chunk = await reader.read()) chunks.push(chunk)

	reader.settled(true)

	const { losses } = await report

	port1.close()

	return { files: await entries(new Uint8Array(Buffer.concat(chunks))), losses }
}

type LinkedRun = Extract<Run, { readonly kind: "r" }>

// The first run of the linked shape's text as `change` makes it.
async function retyped(d: Drive, slide: SlideRef, change: (run: LinkedRun) => LinkedRun): Promise<{ readonly ok: boolean }> {
	const text = d.session.deck.nodes.get(slide)?.shapes.find(shape => shape.id === 7)?.text
	const [paragraph, ...paragraphs] = text?.paragraphs ?? []
	const [run, ...runs] = paragraph?.runs ?? []

	if (text === undefined || paragraph === undefined || run?.kind !== "r") throw new Error("no linked run")

	return d.command({
		family: "text",
		kind: "setText",
		target: { slide, id: 7 },
		body: { ...text, paragraphs: [{ ...paragraph, runs: [change(run), ...runs] }, ...paragraphs] }
	})
}

describe("source objects that own parts deleted (pptx)", () => {
	it("a picture put back by an undo after the save is drawn before the next one", async () => {
		const d = await reopened(pptx(false), "pptx")
		const shown = await drawn(d)

		await deleting(d, [4])
		expect((await d.undo()).ok).toBe(true)
		expect(shown).toContain("image1.png")
		expect(await drawn(d)).toBe(shown)
	})

	const cases: readonly (readonly [string, number, readonly string[], readonly string[]])[] = [
		["a chart", 4, CHART_PARTS, ["rId10"]],
		["a diagram", 5, DIAGRAM_PARTS, ["rId20", "rId21", "rId22", "rId23", "rId24"]],
		["a linked shape", 7, [], ["rId30", "rId31"]],
		["ink", 8, ["ppt/ink/ink1.xml"], ["rId40"]]
	]

	for (const [name, id, parts, ids] of cases)
		it(`${name}: its parts and relationships leave the file; undone and redone across saves`, async () => {
			const source = objects()
			const before = await entries(source)
			const d = await reopened(source, "pptx")
			const shown = await drawn(d)
			const after = await deleting(d, [id])
			const left = [...before.keys()].filter(entry => !after.has(entry))

			expect(left.sort()).toEqual([...parts].sort())

			for (const each of ids) expect(text(after, SLIDE_RELS)).not.toContain(`"${each}"`)
			for (const part of parts) expect(text(after, "[Content_Types].xml")).not.toContain(`"/${part}"`)

			expect(relationshipsIn(text(after, SLIDE_RELS))).toHaveLength(relationshipsIn(text(before, SLIDE_RELS)).length - ids.length)
			expect((await d.undo()).ok).toBe(true)
			expect(await drawn(d)).toBe(shown)

			const back = await written(d)

			for (const [entry, bytes] of before)
				if (RELATED.test(entry) && !entry.endsWith(".rels")) expect(back.get(entry), entry).toEqual(bytes)

			// A link's relationships are written anew (its shape is), under ids of their own.
			const listed = (files: Map<string, Uint8Array>, entry: string): string[] =>
				relationshipsIn(name === "a linked shape" ? text(files, entry).replaceAll(/Id="[^"]*"/gu, "") : text(files, entry))

			for (const entry of [SLIDE_RELS, ...parts.filter(part => part.endsWith(".rels"))])
				expect(listed(back, entry), entry).toEqual(listed(before, entry))

			expect((await d.redo()).ok).toBe(true)

			const redone = await written(d)

			expect([...redone.keys()].sort()).toEqual([...after.keys()].sort())
			expect((await d.undo()).ok).toBe(true)
			expect([...(await written(d)).keys()].sort()).toEqual([...back.keys()].sort())
		})

	it("the objects stay held for an undo through saves of other edits", async () => {
		const source = objects()
		const before = await entries(source)
		const d = await reopened(source, "pptx")
		const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

		await deleting(d, [4, 5, 7, 8])

		for (const hidden of [true, false]) {
			expect((await d.command({ family: "slide", kind: "hide", slides: [second], hidden })).ok).toBe(true)
			expect([...(await written(d)).keys()].filter(entry => RELATED.test(entry))).toEqual([])
		}

		for (let k = 0; k < 3; k++) expect((await d.undo()).ok).toBe(true)

		const back = await written(d)

		for (const [entry, bytes] of before)
			if (RELATED.test(entry) && !entry.endsWith(".rels")) expect(back.get(entry), entry).toEqual(bytes)

		expect(d.session.deck.nodes.get(first)?.shapes).toHaveLength(5)
	})

	it("an extended chart named in an mc:AlternateContent goes with its workbook", async () => {
		const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
		const extended = graphicFrame(9, "Waterfall", CX, `<cx:chart xmlns:cx="${CX}" r:id="rId50"/>`)
		const shapes =
			`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:cx1="http://schemas.microsoft.com/office/drawing/2015/9/8/chartex" Requires="cx1">${extended}</mc:Choice>` +
			`<mc:Fallback>${sp(9, "Waterfall", undefined, xfrm(0, 0, 100, 100))}</mc:Fallback></mc:AlternateContent>`
		const source = objects({
			shapes,
			rels: [["rId50", `${MS_2014}/chartEx`, "../charts/chartEx1.xml"]],
			parts: {
				"ppt/charts/chartEx1.xml": {
					data: `<cx:chartSpace xmlns:cx="${CX}"><cx:chartData/></cx:chartSpace>`,
					type: "application/vnd.ms-office.chartex+xml"
				},
				"ppt/charts/_rels/chartEx1.xml.rels": RELS(["rId1", `${OFFICE}/package`, "../embeddings/book2.xlsx"]),
				"ppt/embeddings/book2.xlsx": { data: WORKBOOK }
			}
		})
		const before = await entries(source)
		const d = await reopened(source, "pptx")
		const after = await deleting(d, [9])

		expect([...before.keys()].filter(entry => !after.has(entry)).sort()).toEqual([
			"ppt/charts/_rels/chartEx1.xml.rels",
			"ppt/charts/chartEx1.xml",
			"ppt/embeddings/book2.xlsx"
		])
		expect((await d.undo()).ok).toBe(true)

		const back = await written(d)

		for (const entry of ["ppt/charts/chartEx1.xml", "ppt/embeddings/book2.xlsx"]) expect(back.get(entry)).toEqual(before.get(entry))
	})

	it("a chart another slide relates stays, and goes with the last frame showing it", async () => {
		const source = objects({ second: { shapes: chartFrame(4, "rId10"), rels: [["rId10", "chart", "../charts/chart1.xml"]] } })
		const before = await entries(source)
		const d = await reopened(source, "pptx")
		const one = await deleting(d, [4])

		for (const part of CHART_PARTS) expect(one.get(part), part).toEqual(before.get(part))

		expect(text(one, SLIDE_RELS)).not.toContain("chart1.xml")

		const both = await deleting(d, [4], 1)

		expect(CHART_PARTS.filter(part => both.has(part))).toEqual([])
		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)

		const back = await written(d)

		for (const part of CHART_PARTS) if (!part.endsWith(".rels")) expect(back.get(part), part).toEqual(before.get(part))
		for (const slide of [1, 2]) expect(text(back, `ppt/slides/_rels/slide${String(slide)}.xml.rels`)).toContain("charts/chart1.xml")
	})

	it("one of two diagrams deleted takes its own drawing only", async () => {
		const source = twoDiagrams()
		const before = await entries(source)
		const after = await deleting(await reopened(source, "pptx"), [5])

		expect([...before.keys()].filter(entry => !after.has(entry)).sort()).toEqual([
			"ppt/diagrams/_rels/data1.xml.rels",
			"ppt/diagrams/data1.xml",
			"ppt/diagrams/drawing1.xml"
		])
	})

	it("a diagram deleted with another one edited comes back with its drawing", async () => {
		const source = twoDiagrams()
		const before = await entries(source)
		const d = await reopened(source, "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		expect(
			await d.command({ family: "smartart", kind: "setNodeText", target: { slide, id: 9 }, node: "{2}", text: "Edited" })
		).toMatchObject({ ok: true })

		const after = await deleting(d, [5])

		expect(after.has("ppt/diagrams/drawing1.xml")).toBe(false)
		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)

		const back = await written(d)

		for (const part of ["ppt/diagrams/data1.xml", "ppt/diagrams/drawing1.xml"]) expect(back.get(part), part).toEqual(before.get(part))
	})

	it("a group made in the session holding a diagram comes back with an undo after the save", async () => {
		const source = objects()
		const before = await entries(source)
		const d = await reopened(source, "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)

		expect((await d.command({ family: "shape", kind: "group", slide, shapes: [5, 7] })).ok).toBe(true)

		await written(d)

		const group = d.session.deck.nodes.get(slide)?.shapes.find(shape => shape.kind === "grpSp")?.id ?? 0

		expect(DIAGRAM_PARTS.filter(part => !before.has(part))).toEqual([])

		const after = await deleting(d, [group])

		expect(DIAGRAM_PARTS.filter(part => after.has(part))).toEqual([])
		expect((await d.undo()).ok).toBe(true)

		const back = await written(d)

		for (const part of DIAGRAM_PARTS) if (!part.endsWith(".rels")) expect(back.get(part), part).toEqual(before.get(part))
	})

	it("a slide duplicated after an undo that follows the save is duplicated again by a redo", async () => {
		for (const id of [4, 8, 9]) {
			const d = await reopened(
				objects({
					shapes: pic(9, "rId60"),
					rels: [["rId60", "image", "../media/image1.png"]],
					parts: { "ppt/media/image1.png": { data: IMAGE_B } }
				}),
				"pptx"
			)

			await deleting(d, [id])
			expect((await d.undo()).ok).toBe(true)
			expect((await d.command({ family: "slide", kind: "duplicate", slide: d.session.deck.slides[0] as SlideRef })).ok).toBe(true)

			const made = await written(d)

			for (let k = 0; k < 2; k++) {
				expect((await d.undo()).ok).toBe(true)
				await written(d)
				expect((await d.redo()).ok).toBe(true)

				const again = await written(d)

				expect(contents(again)).toEqual(contents(made))
				expect(relationshipsIn(text(again, "ppt/slides/_rels/slide3.xml.rels"))).toHaveLength(
					relationshipsIn(text(made, "ppt/slides/_rels/slide3.xml.rels")).length
				)
			}
		}
	})

	it("a chart cut to another slide keeps its parts, before a save and after one", async () => {
		for (const between of [false, true]) {
			const source = objects({
				parts: {
					"ppt/charts/_rels/chart1.xml.rels": RELS(["rId1", `${OFFICE}/package`, "../embeddings/Microsoft_Excel_Worksheet1.xlsx"])
				}
			})
			const before = await entries(source)
			const d = await reopened(source, "pptx")
			const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

			await review(d.context, first)
			await review(d.context, second)

			const made = await clip(d.context, { kind: "shapes", slide: first, shapes: [4] })

			if (!made.ok || made.clip.kind !== "shapes") throw new Error("no clip")

			expect((await d.command({ family: "shape", kind: "delete", slide: first, shapes: [4] })).ok).toBe(true)

			if (between) await written(d)

			const op = pasteShapesOp(made.clip, { slide: second, boxes: [], sameDeck: true, format: "pptx" })

			if (typeof op === "string") throw new Error(op)

			expect(await d.command(op)).toMatchObject({ ok: true })

			const files = await written(d)
			const holding = (bytes: Uint8Array): string[] =>
				[...files]
					.filter(([, each]) => each.length === bytes.length && each.every((byte, at) => byte === bytes[at]))
					.map(([name]) => name)

			expect(holding(WORKBOOK)).toHaveLength(1)
			expect(holding(before.get("ppt/charts/chart1.xml") as Uint8Array)).toHaveLength(1)
			expect(text(files, SLIDE_RELS)).not.toContain("charts/")
			expect(text(files, "ppt/slides/_rels/slide2.xml.rels")).toContain("charts/")
			expect((await d.undo()).ok).toBe(true)
			expect((await d.undo()).ok).toBe(true)
			expect(relationshipsIn(text(await written(d), SLIDE_RELS))).toEqual(relationshipsIn(text(before, SLIDE_RELS)))
		}
	})

	it("objects deleted from a duplicate before its first save: the copies leave no parts, an undo relates them again", async () => {
		const source = objects()
		const before = await entries(source)
		const d = await reopened(source, "pptx")

		await review(d.context, d.session.deck.slides[0] as SlideRef)
		expect((await d.command({ family: "slide", kind: "duplicate", slide: d.session.deck.slides[0] as SlideRef })).ok).toBe(true)

		const after = await deleting(d, [4, 5, 7, 8], 1)
		const rels = "ppt/slides/_rels/slide3.xml.rels"

		expect([...after.keys()].filter(entry => RELATED.test(entry)).sort()).toEqual(
			[...before.keys()].filter(entry => RELATED.test(entry)).sort()
		)
		expect(relationshipsIn(text(after, rels))).toHaveLength(1)
		expect((await d.undo()).ok).toBe(true)
		expect(text(await written(d), rels)).toContain("diagrams/data")
	})

	it("a workbook too large to hold stays while an undo may name its chart, and no longer", async () => {
		const workbook = new Uint8Array(DEFLATE_HELD + 1)
		const d = await reopened(objects({ workbook }), "pptx")
		const second = d.session.deck.slides[1] as SlideRef
		const hide = async (hidden: boolean): Promise<void> => {
			expect((await d.command({ family: "slide", kind: "hide", slides: [second], hidden })).ok).toBe(true)
		}
		const lacking = (files: Map<string, Uint8Array>): string[] => CHART_PARTS.filter(part => !files.has(part))
		const after = await deleting(d, [4])

		expect(text(after, SLIDE_RELS)).not.toContain("chart1.xml")
		expect(lacking(after)).toEqual([])

		await hide(true)

		expect(lacking(await written(d))).toEqual([])
		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)

		const back = await written(d)

		expect(back.get("ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx")?.length).toBe(workbook.length)
		expect(text(back, SLIDE_RELS)).toContain("chart1.xml")

		await deleting(d, [4])

		// The history lets go of the delete.
		for (let k = DECK_HISTORY_LIMITS.maxSteps; k >= 0; k--) await hide(k % 2 === 0)

		await written(d)
		await hide(false)

		expect(lacking(await written(d))).toEqual(CHART_PARTS)
	})

	it("a picture too large to hold that two slides showed stays while an undo may name it, and no longer", async () => {
		const image = new Uint8Array(DEFLATE_HELD + 1)

		image.set(IMAGE)

		const slide = { shapes: sp(2, "Title 1", 'type="title"', "", body(para("Large"))) + pic(4, "rId9") }
		const rels = [["rId9", "image", "../media/image1.png"]] as const
		const d = await reopened(
			buildPptx({
				slides: [{ ...slide, rels }, { ...slide, rels }, { shapes: slide.shapes.replace(pic(4, "rId9"), "") }],
				parts: { "ppt/media/image1.png": { data: image, type: "image/png" } }
			}),
			"pptx"
		)
		const [, second, third] = d.session.deck.slides as [SlideRef, SlideRef, SlideRef]
		const has = async (): Promise<boolean> => (await written(d)).has("ppt/media/image1.png")

		await deleting(d, [4])
		expect(await d.command({ family: "slide", kind: "delete", slides: [second] })).toMatchObject({ ok: true })
		expect(await has()).toBe(true)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })

		const back = await written(d)

		expect(back.get("ppt/media/image1.png")?.length).toBe(image.length)
		for (const at of [1, 2]) expect(text(back, `ppt/slides/_rels/slide${String(at)}.xml.rels`)).toContain("image1.png")

		await deleting(d, [4])
		expect(await d.command({ family: "slide", kind: "delete", slides: [second] })).toMatchObject({ ok: true })
		await written(d)

		// The history lets go of the deletes.
		for (let k = DECK_HISTORY_LIMITS.maxSteps; k >= 0; k--)
			expect(await d.command({ family: "slide", kind: "hide", slides: [third], hidden: k % 2 === 0 })).toMatchObject({ ok: true })

		await written(d)
		expect(await d.command({ family: "slide", kind: "hide", slides: [third], hidden: false })).toMatchObject({ ok: true })
		expect(await has()).toBe(false)
	})

	it("a picture put back that only a deleted slide holds is written once the history lets go of the delete", async () => {
		const d = await reopened(pptx(true), "pptx")
		const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

		await deleting(d, [4])
		expect(await d.command({ family: "slide", kind: "delete", slides: [second] })).toMatchObject({ ok: true })
		await written(d)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.command({ family: "slide", kind: "delete", slides: [second] })).toMatchObject({ ok: true })

		for (let k = DECK_HISTORY_LIMITS.maxSteps; k >= 0; k--)
			expect(await d.command({ family: "slide", kind: "hide", slides: [first], hidden: k % 2 === 1 })).toMatchObject({ ok: true })

		const files = await written(d)

		expect(files.get("ppt/media/image1.png")).toEqual(IMAGE)
		expect(text(files, SLIDE_RELS)).toContain("image1.png")
	})

	it("a diagram put back by an undo after the save is found before the next one", async () => {
		const d = await reopened(objects(), "pptx")
		const found = await findInDeck(d.context, "Secret")

		await deleting(d, [5])
		expect(await findInDeck(d.context, "Secret")).toHaveLength(0)
		expect((await d.undo()).ok).toBe(true)
		expect(found.length).toBeGreaterThan(0)
		expect(await findInDeck(d.context, "Secret")).toEqual(found)
	})

	it("a picture and an embedded file put back by an undo after the save are read before the next one", async () => {
		const file = "ppt/embeddings/file1.bin"
		const d = await reopened(
			objects({
				shapes:
					pic(9, "rId60") +
					graphicFrame(
						10,
						"Object",
						"http://schemas.openxmlformats.org/presentationml/2006/ole",
						'<p:oleObj name="Document" r:id="rId61" imgW="100" imgH="100" progId="Word.Document.12"><p:embed/></p:oleObj>'
					),
				rels: [
					["rId60", "image", "../media/image1.png"],
					["rId61", "package", "../embeddings/file1.bin"]
				],
				parts: { "ppt/media/image1.png": { data: IMAGE_B }, [file]: { data: WORKBOOK, type: "application/octet-stream" } }
			}),
			"pptx"
		)
		const slide = d.session.deck.slides[0] as SlideRef
		const embedded = await embeddedCapability.embeddedFile(d.context, file)

		await review(d.context, slide)

		const { size } = await pictureFormat(d.context, { slide, id: 9 })

		expect((await deleting(d, [9, 10])).has(file)).toBe(false)
		expect((await d.undo()).ok).toBe(true)
		expect(size).toBeDefined()
		expect(embedded).not.toBeNull()
		expect((await pictureFormat(d.context, { slide, id: 9 })).size).toEqual(size)
		expect(await embeddedCapability.embeddedFile(d.context, file)).toEqual(embedded)
	})

	it("objects put back by an undo after the save are converted to OpenDocument before the next one", async () => {
		// The second slide's diagram is one without a drawing: laid out from its parts.
		const d = await reopened(
			objects({
				shapes: pic(9, "rId60"),
				rels: [["rId60", "image", "../media/image1.png"]],
				second: {
					shapes: diagramFrame(10, 70),
					rels: [
						["rId70", "diagramData", "../diagrams/data3.xml"],
						["rId71", "diagramLayout", "../diagrams/layout3.xml"],
						["rId72", "diagramQuickStyle", "../diagrams/quickStyle1.xml"],
						["rId73", "diagramColors", "../diagrams/colors1.xml"]
					]
				},
				parts: {
					"ppt/media/image1.png": { data: IMAGE },
					"ppt/diagrams/data3.xml": {
						data: diagramData("Laid out", "").replace(/<dgm:extLst>.*<\/dgm:extLst>/u, ""),
						type: `${DML}.diagramData+xml`
					},
					"ppt/diagrams/_rels/data3.xml.rels": RELS(["rId1", `${OFFICE}/image`, "../media/image5.png"]),
					"ppt/diagrams/layout3.xml": {
						data: smartArtLayoutDef("urn:filen:smartart:layout:venn") ?? "",
						type: `${DML}.diagramLayout+xml`
					}
				}
			}),
			"pptx"
		)
		const before = await converted(d)

		await deleting(d, [4, 5, 9])
		await deleting(d, [10], 1)

		const without = await converted(d)

		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)

		const after = await converted(d)

		expect(before.files.has("Object 1/content.xml")).toBe(true)
		expect(text(before.files, "content.xml")).toContain("Laid out")
		expect(without.files.has("Object 1/content.xml")).toBe(false)
		expect([...after.files.keys()].sort()).toEqual([...before.files.keys()].sort())
		expect(text(after.files, "content.xml")).toBe(text(before.files, "content.xml"))
		expect(after.losses).toEqual(before.losses)
	})

	const copied: readonly (readonly [string, number])[] = [
		["a picture", 9],
		["ink", 8],
		["a chart", 4],
		["a diagram", 5]
	]

	for (const [name, id] of copied)
		it(`${name} deleted from a duplicate whose original goes with the same save comes back with an undo`, async () => {
			const source = objects({
				shapes: pic(9, "rId60"),
				rels: [["rId60", "image", "../media/image1.png"]],
				parts: { "ppt/media/image1.png": { data: IMAGE_B } }
			})
			const before = await entries(source)
			const d = await reopened(source, "pptx")
			const [first] = d.session.deck.slides as [SlideRef]

			await review(d.context, first)
			expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)
			expect((await d.command({ family: "slide", kind: "delete", slides: [first] })).ok).toBe(true)

			const shown = await drawn(d)

			await deleting(d, [id])
			expect((await d.undo()).ok).toBe(true)
			expect(await drawn(d)).toBe(shown)

			expect(contents(await written(d))).toEqual(contents(before))
		})

	it("an object deleted beside the slide it is shared with comes back with an undo of its own", async () => {
		for (const [id, workbook] of [[4], [9], [4, new Uint8Array(DEFLATE_HELD + 1)]] as const) {
			const shared = [
				["rId10", "chart", "../charts/chart1.xml"],
				["rId60", "image", "../media/image1.png"]
			] as const
			const source = objects({
				...(workbook === undefined ? {} : { workbook }),
				shapes: pic(9, "rId60"),
				rels: [["rId60", "image", "../media/image1.png"]],
				parts: { "ppt/media/image1.png": { data: IMAGE_B } },
				second: { shapes: chartFrame(4, "rId10") + pic(9, "rId60"), rels: shared }
			})
			const before = await entries(source)
			const d = await reopened(source, "pptx")
			const second = d.session.deck.slides[1] as SlideRef

			expect((await d.command({ family: "slide", kind: "delete", slides: [second] })).ok).toBe(true)
			await deleting(d, [id])
			expect((await d.undo()).ok).toBe(true)
			expect(contents(await written(d))).toEqual(contents(before))
			// The slide put back has a chart of its own.
			expect((await d.undo()).ok).toBe(true)
			expect([...new Set(contents(await written(d)))]).toEqual([...new Set(contents(before))])
		}
	})

	it("a diagram whose delete is undone while its save uploads is saved with its drawing", async () => {
		const source = objects()
		const before = await entries(source)
		const d = await reopened(source, "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await review(d.context, slide)
		expect((await d.command({ family: "shape", kind: "delete", slide, shapes: [5] })).ok).toBe(true)

		const release = d.drive.hold()
		const saving = d.save()

		await new Promise(resolve => setTimeout(resolve, 50))
		expect((await d.undo()).ok).toBe(true)
		release()
		expect((await saving).result).toMatchObject({ kind: "written" })

		const back = await written(d)

		for (const part of DIAGRAM_PARTS) if (!part.endsWith(".rels")) expect(back.get(part), part).toEqual(before.get(part))
		expect(text(back, SLIDE_RELS)).toContain("diagrams/drawing1.xml")
	})

	it("a workbook too large to hold, its chart deleted from a duplicate whose original goes with the save, stays", async () => {
		const workbook = new Uint8Array(DEFLATE_HELD + 1)
		const d = await reopened(objects({ workbook }), "pptx")
		const [first] = d.session.deck.slides as [SlideRef]

		await review(d.context, first)
		expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)
		expect((await d.command({ family: "slide", kind: "delete", slides: [first] })).ok).toBe(true)
		await deleting(d, [4])

		expect(releasedMediaBytes(d.session.deck, "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx")).toBeUndefined()
		expect((await d.undo()).ok).toBe(true)
		expect([...(await written(d)).values()].filter(bytes => bytes.length === workbook.length)).toHaveLength(1)
	})

	it("a picture too large to hold that a diagram's data and drawing both relate is not held", async () => {
		const large = new Uint8Array(DEFLATE_HELD + 1)

		large.set(IMAGE)

		const source = objects({
			parts: {
				"ppt/media/image5.png": { data: large },
				"ppt/diagrams/_rels/drawing1.xml.rels": RELS(["rId1", `${OFFICE}/image`, "../media/image5.png"])
			}
		})
		const before = await entries(source)
		const d = await reopened(source, "pptx")
		const after = await deleting(d, [5])

		expect(text(after, SLIDE_RELS)).not.toContain("diagrams/")
		expect(after.get("ppt/media/image5.png")?.length).toBe(large.length)
		expect(releasedMediaBytes(d.session.deck, "ppt/media/image5.png")).toBeUndefined()
		expect((await d.undo()).ok).toBe(true)

		const back = await written(d)

		for (const part of DIAGRAM_PARTS) if (!part.endsWith(".rels")) expect(back.get(part), part).toEqual(before.get(part))
	})

	const unlinks: readonly (readonly [string, string, (d: Drive, slide: SlideRef) => Promise<{ readonly ok: boolean }>])[] = [
		[
			"the link of its text removed",
			`${ADDRESS}/text`,
			(d, slide) =>
				retyped(d, slide, run => {
					const { hlinkClick: _link, ...rPr } = run.rPr

					return { ...run, rPr }
				})
		],
		[
			"the link of its text removed and the text changed",
			`${ADDRESS}/text`,
			(d, slide) =>
				retyped(d, slide, run => {
					const { hlinkClick: _link, ...rPr } = run.rPr

					return { ...run, text: "Typed", rPr }
				})
		],
		[
			"its click action removed",
			ADDRESS,
			(d, slide) => d.command({ family: "shape", kind: "setAction", target: { slide, id: 7 }, trigger: "click", action: undefined })
		]
	]

	for (const [name, address, unlink] of unlinks)
		it(`a linked shape put back by an undo after the save, ${name}, is saved without it`, async () => {
			for (const first of [true, false]) {
				const d = await reopened(objects(), "pptx")
				const slide = d.session.deck.slides[0] as SlideRef

				await review(d.context, slide)

				if (first) expect((await unlink(d, slide)).ok).toBe(true)

				await deleting(d, [7])
				expect((await d.undo()).ok).toBe(true)

				if (!first) expect((await unlink(d, slide)).ok).toBe(true)

				const rels = text(await written(d), SLIDE_RELS)

				expect(rels).not.toContain(`"${address}"`)
				expect(rels).toContain(`"${address === ADDRESS ? `${ADDRESS}/text` : ADDRESS}"`)
			}
		})

	it("a diagram put back by an undo after the save is edited, and its slide duplicated, before anything reads it", async () => {
		for (const edit of ["text", "duplicate"]) {
			const d = await reopened(objects(), "pptx")
			const slide = d.session.deck.slides[0] as SlideRef

			await deleting(d, [5])
			expect((await d.undo()).ok).toBe(true)
			expect(
				await d.command(
					edit === "text"
						? { family: "smartart", kind: "setNodeText", target: { slide, id: 5 }, node: "{2}", text: "Edited" }
						: { family: "slide", kind: "duplicate", slide }
				)
			).toMatchObject({ ok: true })

			await written(d)
		}
	})

	it("an object put back by an undo after the save is duplicated with parts of its own, as before it", async () => {
		for (const id of [4, 5, 8]) {
			const made: string[][] = []

			for (const undone of [false, true]) {
				const d = await reopened(objects({ parts: PLAIN_CHART }), "pptx")
				const slide = d.session.deck.slides[0] as SlideRef

				await review(d.context, slide)

				if (undone) {
					await deleting(d, [id])
					expect((await d.undo()).ok).toBe(true)
				}

				expect(await d.command({ family: "shape", kind: "duplicate", slide, shapes: [id], dx: 1000, dy: 1000 })).toMatchObject({
					ok: true
				})

				const files = await written(d)

				made.push(contents(files))
				expect((await d.undo()).ok).toBe(true)
				await written(d)
				expect((await d.redo()).ok).toBe(true)

				const again = await written(d)

				expect([...again.keys()].sort()).toEqual([...files.keys()].sort())
			}

			expect(made[1], String(id)).toEqual(made[0])
		}
	})

	it("a chart of another deck pasted beside one held for an undo leaves the held one as it was", async () => {
		const other = new Uint8Array([...WORKBOOK, 9])
		const from = await reopened(objects({ workbook: other, parts: PLAIN_CHART }), "pptx")

		await review(from.context, from.session.deck.slides[0] as SlideRef)

		const made = await clip(from.context, { kind: "shapes", slide: from.session.deck.slides[0] as SlideRef, shapes: [4] })

		if (!made.ok || made.clip.kind !== "shapes") throw new Error("no clip")

		const source = objects({ parts: PLAIN_CHART })
		const before = await entries(source)
		const d = await reopened(source, "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await deleting(d, [4])

		const op = pasteShapesOp(made.clip, { slide, boxes: [], sameDeck: false, format: "pptx" })

		if (typeof op === "string") throw new Error(op)

		expect(await d.command(op)).toMatchObject({ ok: true })
		expect(contents(await written(d))).toContain(Buffer.from(other).toString("base64"))
		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)

		const back = await written(d)

		for (const part of CHART_PARTS.filter(each => before.has(each) && !each.endsWith(".rels")))
			expect(back.get(part), part).toEqual(before.get(part))
	})
})

// Undos across saves that each let go of a part another held relationship names too.
describe("parts held for more than one undo (pptx)", () => {
	const withPicture = (): Uint8Array =>
		objects({
			shapes: pic(9, "rId60"),
			rels: [["rId60", "image", "../media/image1.png"]],
			parts: { "ppt/media/image1.png": { data: IMAGE_B } }
		})

	it("an object two slides share, let go of by each in a save of its own, comes back on both", async () => {
		for (const id of [8, 9]) {
			const source = withPicture()
			const d = await reopened(source, "pptx")
			const first = d.session.deck.slides[0] as SlideRef

			await review(d.context, first)
			expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)
			await written(d)

			const before = contents(await entries(source))

			await deleting(d, [id], 0)
			await deleting(d, [id], 1)

			for (let k = 0; k < 3; k++) expect((await d.undo()).ok).toBe(true)

			expect(contents(await written(d)), String(id)).toEqual(before)
		}
	})

	it("a slide comes back though the picture it shares went with another slide's shape", async () => {
		const d = await reopened(withPicture(), "pptx")
		const first = d.session.deck.slides[0] as SlideRef

		await review(d.context, first)
		expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)
		await written(d)
		expect((await d.command({ family: "slide", kind: "delete", slides: [first] })).ok).toBe(true)
		await deleting(d, [9])
		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)
		await written(d)
		await deleting(d, [9], 1)
		expect((await d.command({ family: "slide", kind: "delete", slides: [first] })).ok).toBe(true)
		await written(d)
		expect((await d.undo()).ok).toBe(true)
		expect((await d.undo()).ok).toBe(true)
		expect(contents(await written(d))).toContain(Buffer.from(IMAGE_B).toString("base64"))
	})

	for (const between of [false, true])
		it(`slides sharing a picture, deleted one by one, come back${between ? " after a save of each" : ""}`, async () => {
			const picture = (id: number): { readonly shapes: string; readonly rels: readonly (readonly [string, string, string])[] } => ({
				shapes: pic(id, "rId60"),
				rels: [["rId60", "image", "../media/image1.png"]]
			})

			for (const copied of [false, true]) {
				const d = await reopened(
					buildPptx({
						slides: [picture(4), copied ? { shapes: "" } : picture(5), { shapes: "" }],
						parts: { "ppt/media/image1.png": { data: IMAGE_B, type: "image/png" } }
					}),
					"pptx"
				)
				const first = d.session.deck.slides[0] as SlideRef

				await review(d.context, first)

				// An unsaved copy of the first slide, or the file's second one.
				if (copied) expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)

				for (const slide of d.session.deck.slides.slice(0, 2)) {
					await review(d.context, slide)
					expect((await d.command({ family: "slide", kind: "delete", slides: [slide] })).ok).toBe(true)
					if (between) await written(d)
				}

				expect([
					...(between ? await entries(d.drive.files.get(d.drive.current) as Uint8Array) : await written(d)).keys()
				]).not.toContain("ppt/media/image1.png")

				for (let k = 0; k < 2; k++) expect(await d.undo()).toMatchObject({ ok: true })

				// One part for both, as the file had it.
				expect(contents(await written(d))).toEqual([Buffer.from(IMAGE_B).toString("base64")])
				expect((await d.redo()).ok).toBe(true)
				await written(d)
			}
		})

	it("a layout and a slide sharing a picture, deleted one by one, come back", async () => {
		let d = await reopened(
			buildPptx({
				slides: [{ shapes: pic(4, "rId60"), rels: [["rId60", "image", "../media/image1.png"]] }, { shapes: "" }],
				parts: { "ppt/media/image1.png": { data: IMAGE_B, type: "image/png" } }
			}),
			"pptx"
		)
		const deck = d.session.deck
		const first = deck.slides[0] as SlideRef

		await review(d.context, first)

		const made = await clip(d.context, { kind: "shapes", slide: first, shapes: [4] })

		if (!made.ok || made.clip.kind !== "shapes") throw new Error("no clip")

		expect(
			(await d.command({ family: "slide", kind: "duplicateLayout", layout: deck.layouts[0] as SlideRef, name: "Pictured" })).ok
		).toBe(true)

		const layout = deck.layouts.find(ref => deck.nodes.get(ref)?.name === "Pictured") as SlideRef
		const op = pasteShapesOp(made.clip, { slide: layout, boxes: [], sameDeck: true, format: "pptx" })

		if (typeof op === "string") throw new Error(op)

		expect(await d.command(op)).toMatchObject({ ok: true })
		await written(d)

		const at = deck.layouts.indexOf(layout)

		const pictured = d.drive.files.get(d.drive.current) as Uint8Array

		for (const order of [0, 1]) {
			// Opened again: no other step names the picture.
			d = await reopened(pictured, "pptx")

			const layout = d.session.deck.layouts[at] as SlideRef
			const slide = d.session.deck.slides[0] as SlideRef
			const deletes: DeckOp[] = [
				{ family: "slide", kind: "deleteLayout", layout },
				{ family: "slide", kind: "delete", slides: [slide] }
			]

			for (const each of order === 0 ? deletes : deletes.reverse()) expect(await d.command(each)).toMatchObject({ ok: true })

			expect([...(await written(d)).keys()]).not.toContain("ppt/media/image1.png")

			for (let k = 0; k < 2; k++) expect(await d.undo()).toMatchObject({ ok: true })

			expect(contents(await written(d))).toEqual([Buffer.from(IMAGE_B).toString("base64")])
		}
	})

	// The first slide's relationship ids between single quotes, as XML allows.
	const quoted = (): Uint8Array => {
		const files = unzipSync(withPicture())

		files["ppt/slides/slide1.xml"] = strToU8(
			strFromU8(files["ppt/slides/slide1.xml"] ?? new Uint8Array()).replaceAll(/ (r:\w+)="([^"]*)"/gu, " $1='$2'")
		)

		return zipSync(files)
	}

	for (const on of ["the slide", "a new copy of it"])
		it(`objects of a slide that quotes its ids singly are deleted, put back and pasted on ${on}`, async () => {
			const d = await reopened(quoted(), "pptx")
			const first = d.session.deck.slides[0] as SlideRef

			await review(d.context, first)

			const made = await clip(d.context, { kind: "shapes", slide: first, shapes: [9] })

			if (!made.ok || made.clip.kind !== "shapes") throw new Error("no clip")
			if (on !== "the slide") expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)

			const at = on === "the slide" ? 0 : 1
			const slide = d.session.deck.slides[at] as SlideRef
			const before = contents(await entries(quoted()))
			const op = pasteShapesOp(made.clip, { slide, boxes: [], sameDeck: true, format: "pptx" })

			if (typeof op === "string") throw new Error(op)

			await deleting(d, [4, 5, 8, 9], at)
			expect((await d.undo()).ok).toBe(true)
			expect(contents(await written(d)).filter(each => before.includes(each)).length).toBeGreaterThanOrEqual(before.length)
			expect(await d.command(op)).toMatchObject({ ok: true })
			await written(d)
		})

	it("a diagram of an unsaved copy grouped, undone and redone across saves names the data each save wrote", async () => {
		const d = await reopened(objects(), "pptx")
		const first = d.session.deck.slides[0] as SlideRef

		await review(d.context, first)
		expect((await d.command({ family: "slide", kind: "duplicate", slide: first })).ok).toBe(true)

		const copy = d.session.deck.slides[1] as SlideRef

		expect((await d.command({ family: "shape", kind: "group", slide: copy, shapes: [5, 7] })).ok).toBe(true)
		await written(d)

		for (let k = 0; k < 2; k++) {
			expect((await d.undo()).ok).toBe(true)
			await written(d)
			expect((await d.redo()).ok).toBe(true)
			await written(d)
		}
	})

	it("an edited diagram, deleted, comes back in the parts it had", async () => {
		for (const saves of [false, true]) {
			const source = objects()
			const before = await entries(source)
			const d = await reopened(source, "pptx")
			const slide = d.session.deck.slides[0] as SlideRef

			await review(d.context, slide)
			expect(
				await d.command({ family: "smartart", kind: "setNodeText", target: { slide, id: 5 }, node: "{2}", text: "Edited" })
			).toMatchObject({ ok: true })

			if (saves) await written(d)

			await deleting(d, [5])

			expect((await d.undo()).ok).toBe(true)
			if (!saves) await written(d)
			expect((await d.undo()).ok).toBe(true)

			const last = await written(d)

			for (const part of DIAGRAM_PARTS) if (!part.endsWith(".rels")) expect(last.get(part), part).toEqual(before.get(part))

			expect([...last.keys()].filter(name => name.startsWith("ppt/diagrams/")).sort()).toEqual(
				[...before.keys()].filter(name => name.startsWith("ppt/diagrams/")).sort()
			)
		}
	})
})

// Edits made while a save uploads: the file it makes lacks what they name, or holds it otherwise.
describe("edits made while a save is on its way (pptx)", () => {
	const during = async (d: Drive, change: () => Promise<void>): Promise<void> => {
		const release = d.drive.hold()
		const saving = d.begin()

		while (d.drive.received === 0) await new Promise(resolve => setTimeout(resolve, 1))

		await change()
		release()

		const begun = await saving

		expect(begun.result).toMatchObject({ kind: "written" })
		await begun.commit()
	}
	const run = async (d: Drive, op: DeckOp): Promise<void> => {
		expect(await d.command(op)).toMatchObject({ ok: true })
	}
	const source = (): Uint8Array =>
		objects({
			shapes: pic(9, "rId60"),
			rels: [["rId60", "image", "../media/image1.png"]],
			parts: { "ppt/media/image1.png": { data: IMAGE_B }, ...PLAIN_CHART }
		})
	// An op and its undo: the package's parts it reads, which wait for the save once its upload ended, are held then.
	const readFor = async (d: Drive, op: DeckOp): Promise<void> => {
		await run(d, op)
		expect((await d.undo()).ok).toBe(true)
	}
	const rename = (slide: SlideRef, name: string): DeckOp => ({ family: "shape", kind: "setName", target: { slide, id: 2 }, name })

	for (const [name, id] of [
		["a picture", 9],
		["a chart", 4],
		["a diagram", 5],
		["ink", 8]
	] as const)
		for (const onto of ["a slide", "a new copy"])
			it(`${name} of a slide the save leaves out pasted onto ${onto} is written`, async () => {
				const bytes = source()
				const before = await entries(bytes)
				const d = await reopened(bytes, "pptx")
				const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

				await review(d.context, first)
				await review(d.context, second)

				const made = await clip(d.context, { kind: "shapes", slide: first, shapes: [id] })

				if (!made.ok || made.clip.kind !== "shapes") throw new Error("no clip")

				await run(d, { family: "slide", kind: "delete", slides: [first] })

				let slide = second

				await during(d, async () => {
					if (onto === "a new copy") {
						await run(d, { family: "slide", kind: "duplicate", slide: second })
						slide = d.session.deck.slides[1] as SlideRef
					}

					const op = pasteShapesOp(made.clip as never, { slide, boxes: [], sameDeck: true, format: "pptx" })

					if (typeof op === "string") throw new Error(op)

					await run(d, op)
				})

				const own = { 9: "ppt/media/image1.png", 4: "ppt/charts/chart1.xml", 5: "ppt/diagrams/layout1.xml", 8: "ppt/ink/ink1.xml" }[
					id
				]
				const held = Buffer.from(before.get(own) ?? new Uint8Array()).toString("base64")

				expect(contents(await written(d))).toContain(held)
				await run(d, rename(slide, "Again"))
				expect(contents(await written(d))).toContain(held)
			})

	it("a slide an undo restores, copied before the save lands, is written with its copy", async () => {
		const d = await reopened(source(), "pptx")
		const first = d.session.deck.slides[0] as SlideRef

		await review(d.context, first)
		await readFor(d, { family: "slide", kind: "duplicate", slide: first })
		await run(d, { family: "slide", kind: "delete", slides: [first] })
		await during(d, async () => {
			expect((await d.undo()).ok).toBe(true)
			await run(d, { family: "slide", kind: "duplicate", slide: first })
		})
		await written(d)

		for (const slide of d.session.deck.slides.slice(0, 2)) await run(d, rename(slide, "Again"))

		await written(d)
	})

	it("an object put back on an unsaved copy is written", async () => {
		for (const id of [4, 5, 8, 9]) {
			const d = await reopened(source(), "pptx")
			const first = d.session.deck.slides[0] as SlideRef

			await review(d.context, first)
			await run(d, { family: "slide", kind: "duplicate", slide: first })

			const copy = d.session.deck.slides[1] as SlideRef

			await run(d, { family: "shape", kind: "delete", slide: copy, shapes: [id] })
			await during(d, async () => {
				expect((await d.undo()).ok).toBe(true)
			})
			await written(d)
			await run(d, rename(copy, "Again"))
			await written(d)
		}
	})

	// The shapes' markup of the slide at `at`, with what the model does not hold.
	const tree = (files: Map<string, Uint8Array>, d: Drive, at: number): string => {
		const part = d.session.deck.nodes.get(d.session.deck.slides[at] as SlideRef)?.part.slice(1) ?? ""

		return /<p:spTree>.*<\/p:spTree>/su.exec(text(files, part))?.[0] ?? ""
	}
	const LOCKED =
		'<p:sp><p:nvSpPr><p:cNvPr id="20" name="Locked"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1"/></p:cNvSpPr><p:nvPr><p:extLst><p:ext uri="{1}"><x:own xmlns:x="urn:x"/></p:ext></p:extLst></p:nvPr></p:nvSpPr>' +
		`<p:spPr>${xfrm(100, 100, 900_000, 400_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
		'<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-GB"/><a:t>Own</a:t></a:r><a:endParaRPr lang="en-GB" dirty="0"><a:extLst><a:ext uri="{2}"/></a:extLst></a:endParaRPr></a:p></p:txBody></p:sp>'
	const zoomed = (slide: string): string =>
		'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:pslz="http://schemas.microsoft.com/office/powerpoint/2016/slidezoom" Requires="pslz">' +
		graphicFrame(
			21,
			"Zoom",
			"http://schemas.microsoft.com/office/powerpoint/2016/slidezoom",
			`<pslz:sldZm><pslz:sldZmObj sldId="${slide}"/></pslz:sldZm>`
		) +
		`</mc:Choice><mc:Fallback>${pic(21, "rId60").replace('name="Picture 21"/>', 'name="Zoom"><a:hlinkClick r:id="rId61" action="ppaction://hlinksldjump"/></p:cNvPr>')}</mc:Fallback></mc:AlternateContent>`

	it("a copy a redo makes again while the save without it lands keeps all its original's markup", async () => {
		for (const kept of [false, true]) {
			const d = await reopened(
				objects({
					shapes: LOCKED + zoomed("257"),
					rels: [
						["rId60", "image", "../media/image1.png"],
						["rId61", "slide", "slide2.xml"]
					],
					parts: { "ppt/media/image1.png": { data: IMAGE_B }, ...PLAIN_CHART }
				}),
				"pptx"
			)
			const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

			await review(d.context, first)
			await run(d, { family: "slide", kind: "duplicate", slide: first })
			await written(d)

			const steps = async (...all: ("undo" | "redo")[]): Promise<void> => {
				for (const step of all) expect(await d[step]()).toMatchObject({ ok: true })
			}

			// What they read of the package is held then.
			await steps("undo", "redo")

			// `kept`: the save on its way has the copy, taken out and made again while it uploads.
			if (kept) {
				await run(d, rename(second, "Edited"))
				await during(d, () => steps("undo", "undo", "redo"))
			} else {
				await steps("undo")
				await during(d, () => steps("redo"))
			}

			for (const name of ["Again", "Once more"]) {
				await run(d, { family: "slide", kind: "hide", slides: [second], hidden: name === "Again" })

				const files = await written(d)
				const markup = tree(files, d, 0)

				expect(markup).toContain('dirty="0"')
				expect(markup).toContain("urn:x")
				expect(tree(files, d, 1)).toBe(markup)
			}
		}
	})

	it("a copy of an unsaved copy whose original the save leaves out is written", async () => {
		const d = await reopened(source(), "pptx")
		const first = d.session.deck.slides[0] as SlideRef

		await review(d.context, first)
		await run(d, { family: "slide", kind: "duplicate", slide: first })
		await run(d, { family: "slide", kind: "delete", slides: [first] })

		const copy = d.session.deck.slides[0] as SlideRef

		await during(d, () => run(d, { family: "slide", kind: "duplicate", slide: copy }))
		await written(d)
		await run(d, rename(d.session.deck.slides[1] as SlideRef, "Again"))

		const files = await written(d)

		expect(tree(files, d, 1).replace('name="Again"', 'name="Title 1"')).toBe(tree(files, d, 0))
	})

	it("an edited slide deleted and restored is edited and written on", async () => {
		const d = await reopened(source(), "pptx")
		const first = d.session.deck.slides[0] as SlideRef

		await review(d.context, first)
		await readFor(d, { family: "slide", kind: "delete", slides: [first] })
		await run(d, {
			family: "text",
			kind: "setText",
			target: { slide: first, id: 2 },
			body: { bodyPr: {}, paragraphs: ["a", "b", "c"].map(text => ({ pPr: {}, runs: [{ kind: "r" as const, text, rPr: {} }] })) }
		})
		await during(d, async () => {
			await run(d, { family: "slide", kind: "delete", slides: [first] })
			expect((await d.undo()).ok).toBe(true)
		})

		for (const x of [200_000, 300_000]) {
			await run(d, {
				family: "shape",
				kind: "setXfrm",
				target: { slide: first, id: 9 },
				xfrm: { x, y: 100_000, cx: 2_000_000, cy: 1_000_000, rot: 0, flipH: false, flipV: false }
			})
			await written(d)
		}
	})
})
