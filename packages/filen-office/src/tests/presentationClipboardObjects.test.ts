import { readFileSync } from "node:fs"
import { join } from "node:path"
import { strFromU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { newDiagramData, withDrawingReference } from "../core/smartart/edit"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { smartartCapability } from "../dom/presentation/engine/smartart"
import { chartData } from "../dom/presentation/engine/chart"
import { clipPartNames, importSlidesOp, pasteShapesOp, type ShapeClip } from "../core/presentation/edit/clip"
import { insertChartOp, sampleChartCells } from "../core/presentation/edit/commands/chart"
import { groupOp } from "../core/presentation/edit/commands/group"
import { DUPLICATE_OFFSET_PX, duplicateOp } from "../core/presentation/edit/commands/shape"
import type { DeckOp, ImportedSlide, RawPart } from "../core/presentation/edit/ops"
import { importedSlideParts } from "../core/pptx/write/importSlide"
import type { ShapeNode, SlideNode, SlideRef, Xfrm } from "../core/presentation/model"
import { clip, clipParts, clipSlides } from "../dom/presentation/engine/clip"
import { viewCapability } from "../dom/presentation/engine/view"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { danglingReferences, openDeck } from "./pptxWriteFixtures"

// Cut, Copy and Paste of the objects that own parts (charts with their workbooks, SmartArt, embedded objects, ink):
// the paste gives the slide copies of its own, within a deck and into another, and the saves that follow pass the
// writer's proof gates with every part and relationship in place.

type Drive = Awaited<ReturnType<typeof driveSession>>

const CELLS = sampleChartCells({ categories: ["A", "B"], series: ["North", "South"] })
const ASSETS = join(import.meta.dirname, "fixtures", "smartart")
const asset = (file: string): string => readFileSync(join(ASSETS, file), "utf8")
const DIAGRAM_URI = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
const DSP = "http://schemas.microsoft.com/office/drawing/2008/diagram"
const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77,
	0x53, 0xde, 0, 0, 0, 12, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0, 0, 3, 1, 1, 0, 0x18, 0xdd, 0x8d, 0xb0, 0, 0, 0,
	0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
])
const RELS = (entries: string): string =>
	`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries}</Relationships>`

function pic(id: number, name: string, embed: string, box: string): string {
	return (
		`<p:pic><p:nvPicPr><p:cNvPr id="${String(id)}" name="${name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${embed}"/>` +
		`<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${box}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
	)
}

// A slide holding a diagram (id 4, a picture in its data, with its drawing cache), an embedded object (id 7, its
// preview picture), ink (id 8, PowerPoint's mc:AlternateContent with its picture fallback) and ink as a bare content
// part (id 9).
function objectsDeck(): Uint8Array {
	const data = newDiagramData(["One", "Two"], { layout: { uniqueId: "urn:filen:smartart:layout:row", category: "list" } }).replace(
		"<dgm:spPr/>",
		'<dgm:spPr><a:blipFill xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><a:blip r:embed="rId1"/></a:blipFill></dgm:spPr>'
	)
	const withCache = new TextDecoder().decode(withDrawingReference(parseXml(encodeUtf8(data)), "rId15"))
	const drawing = `<dsp:drawing xmlns:dsp="${DSP}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/></dsp:spTree></dsp:drawing>`
	const diagram =
		'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Diagram 3"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
		'<p:xfrm><a:off x="100000" y="900000"/><a:ext cx="6000000" cy="3000000"/></p:xfrm>' +
		`<a:graphic><a:graphicData uri="${DIAGRAM_URI}"><dgm:relIds xmlns:dgm="${DIAGRAM_URI}" r:dm="rId11" r:lo="rId12" r:qs="rId13" r:cs="rId14"/></a:graphicData></a:graphic></p:graphicFrame>`
	const box = xfrm(200000, 200000, 1000000, 800000)
	const ole =
		'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="7" name="Object 6"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
		'<p:xfrm><a:off x="200000" y="200000"/><a:ext cx="1000000" cy="800000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/presentationml/2006/ole">' +
		`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:v="urn:schemas-microsoft-com:vml" Requires="v"><p:oleObj name="Packager Shell Object" r:id="rId21" imgW="1000" imgH="800" progId="Package"><p:embed/></p:oleObj></mc:Choice>` +
		`<mc:Fallback><p:oleObj name="Packager Shell Object" r:id="rId21" imgW="1000" imgH="800" progId="Package"><p:embed/>${pic(0, "", "rId22", box)}</p:oleObj></mc:Fallback></mc:AlternateContent>` +
		"</a:graphicData></a:graphic></p:graphicFrame>"
	const ink =
		`<mc:AlternateContent xmlns:mc="${MC}" xmlns:p14="${P14}"><mc:Choice Requires="p14"><p:contentPart p14:bwMode="auto" r:id="rId31"><p14:nvContentPartPr><p14:cNvPr id="8" name="Ink 7"/><p14:cNvContentPartPr/><p14:nvPr/></p14:nvContentPartPr>` +
		`<p14:xfrm><a:off x="300000" y="300000"/><a:ext cx="500000" cy="500000"/></p14:xfrm></p:contentPart></mc:Choice><mc:Fallback>${pic(8, "Ink 7", "rId32", xfrm(300000, 300000, 500000, 500000))}</mc:Fallback></mc:AlternateContent>`
	const bareInk =
		`<p:contentPart xmlns:p14="${P14}" p14:bwMode="auto" r:id="rId33"><p14:nvContentPartPr><p14:cNvPr id="9" name="Ink 8"/><p14:cNvContentPartPr/><p14:nvPr/></p14:nvContentPartPr>` +
		'<p14:xfrm><a:off x="900000" y="300000"/><a:ext cx="500000" cy="500000"/></p14:xfrm></p:contentPart>'
	const inkml = '<inkml:ink xmlns:inkml="http://www.w3.org/2003/InkML"><inkml:trace>0 0, 10 10</inkml:trace></inkml:ink>'

	return buildPptx({
		slides: [
			{
				shapes:
					sp(2, "TextBox 1", undefined, xfrm(100000, 100000, 3000000, 500000), body(para("One"))) + diagram + ole + ink + bareInk,
				rels: [
					["rId11", "diagramData", "../diagrams/data1.xml"],
					["rId12", "diagramLayout", "../diagrams/layout1.xml"],
					["rId13", "diagramQuickStyle", "../diagrams/quickStyle1.xml"],
					["rId14", "diagramColors", "../diagrams/colors1.xml"],
					["rId15", "http://schemas.microsoft.com/office/2007/relationships/diagramDrawing", "../diagrams/drawing1.xml"],
					["rId21", "oleObject", "../embeddings/oleObject1.bin"],
					["rId22", "image", "../media/image2.png"],
					["rId31", "customXml", "../ink/ink1.xml"],
					["rId32", "image", "../media/image3.png"],
					["rId33", "customXml", "../ink/ink2.xml"]
				]
			},
			{ shapes: sp(2, "TextBox 1", undefined, xfrm(100000, 100000, 3000000, 500000), body(para("Two"))) }
		],
		defaults:
			'<Default Extension="png" ContentType="image/png"/><Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/>',
		parts: {
			"ppt/diagrams/data1.xml": { data: withCache, type: "application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml" },
			"ppt/diagrams/_rels/data1.xml.rels": {
				data: RELS(
					'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>'
				)
			},
			"ppt/diagrams/layout1.xml": {
				data: asset("test-row.xml"),
				type: "application/vnd.openxmlformats-officedocument.drawingml.diagramLayout+xml"
			},
			"ppt/diagrams/quickStyle1.xml": {
				data: asset("test-style-flat.xml"),
				type: "application/vnd.openxmlformats-officedocument.drawingml.diagramStyle+xml"
			},
			"ppt/diagrams/colors1.xml": {
				data: asset("test-colors-accent.xml"),
				type: "application/vnd.openxmlformats-officedocument.drawingml.diagramColors+xml"
			},
			"ppt/diagrams/drawing1.xml": { data: drawing, type: "application/vnd.ms-office.drawingml.diagramDrawing+xml" },
			"ppt/media/image1.png": { data: PNG },
			"ppt/media/image2.png": { data: PNG },
			"ppt/media/image3.png": { data: PNG },
			"ppt/embeddings/oleObject1.bin": { data: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]) },
			"ppt/ink/ink1.xml": { data: inkml, type: "application/inkml+xml" },
			"ppt/ink/ink2.xml": { data: inkml, type: "application/inkml+xml" }
		}
	})
}

function blank(text = "x"): Uint8Array {
	return buildPptx({
		slides: [
			{ shapes: sp(2, "TextBox 1", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(para(text))) },
			{ shapes: sp(2, "TextBox 1", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(para("two"))) }
		]
	})
}

function nodeOf(d: Drive, slide: SlideRef): SlideNode {
	return d.session.deck.nodes.get(slide) ?? ({ shapes: [] } as unknown as SlideNode)
}

function frames(d: Drive, slide: SlideRef, kind: string): ShapeNode[] {
	return nodeOf(d, slide).shapes.filter(shape => shape.frame?.kind === kind || (kind === "ink" && shape.kind === "ink"))
}

// The slide's first chart frame, never a stand-in id when it has none.
function chartId(d: Drive, slide: SlideRef): number {
	const id = frames(d, slide, "chart")[0]?.id

	if (id === undefined) throw new Error(`no chart frame on slide ${String(slide)}`)

	return id
}

// The ids of the slide's own shapes a render drew as layers (a layout's or master's shapes name their own node).
async function drawnIds(d: Drive, slide: SlideRef): Promise<number[]> {
	const [render] = await viewCapability.render(d.context, [slide])

	return (render?.layers ?? []).flatMap(layer => (layer.shape.slide === slide ? [layer.shape.id] : []))
}

async function copied(d: Drive, slide: SlideRef, ids: readonly number[]): Promise<ShapeClip> {
	const result = await clip(d.context, { kind: "shapes", slide, shapes: ids })

	if (!result.ok || result.clip.kind !== "shapes") throw new Error(`clip: ${JSON.stringify(result)}`)

	return result.clip
}

function boxes(d: Drive, slide: SlideRef): Xfrm[] {
	return nodeOf(d, slide).shapes.flatMap(shape => (shape.xfrm === undefined ? [] : [shape.xfrm]))
}

// A paste into another deck brings the bytes of the pictures the clip names from the deck it came from.
async function pasted(d: Drive, made: ShapeClip, slide: SlideRef, from?: Drive): Promise<DeckOp> {
	const parts = from === undefined ? undefined : await clipParts(from.context, clipPartNames(made))

	if (parts !== undefined && !parts.ok) throw new Error(`parts: ${parts.refusal}`)

	const op = pasteShapesOp(made, {
		slide,
		boxes: boxes(d, slide),
		sameDeck: from === undefined,
		format: "pptx",
		...(parts === undefined ? {} : { parts: new Map(parts.parts.map(part => [part.name, part] as const)) })
	})

	if (typeof op === "string") throw new Error(`paste: ${op}`)

	return op
}

async function saved(d: Drive): Promise<Uint8Array> {
	const out = await d.save()

	if (out.result.kind !== "written" || out.bytes === undefined) throw new Error(`save: ${JSON.stringify(out.result)}`)

	return out.bytes
}

function files(bytes: Uint8Array): Record<string, Uint8Array> {
	return unzipSync(bytes)
}

function named(bytes: Uint8Array, pattern: RegExp): string[] {
	return Object.keys(files(bytes))
		.filter(name => pattern.test(name))
		.sort()
}

async function withChart(): Promise<{ readonly d: Drive; readonly slide: SlideRef; readonly id: number }> {
	const d = await driveSession(blank(), "pptx")
	const slide = d.session.deck.slides[0] as SlideRef

	expect(await d.command(insertChartOp(d.session.deck, slide, 0, "column", CELLS))).toMatchObject({ ok: true })

	return { d, slide, id: chartId(d, slide) }
}

describe("presentation clipboard: objects that own parts", () => {
	it("pastes a saved chart on its slide as a chart of its own, with a workbook of its own", async () => {
		const { d, slide, id } = await withChart()

		await saved(d)

		const made = await copied(d, slide, [id])
		const chart = made.relationships.find(relationship => relationship.tree !== undefined)

		expect(chart?.tree?.map(part => part.contentType)).toContain("application/vnd.openxmlformats-officedocument.drawingml.chart+xml")
		expect(chart?.tree?.some(part => part.name.endsWith(".xlsx"))).toBe(true)
		expect(await d.command(await pasted(d, made, slide))).toMatchObject({ ok: true })

		const charts = frames(d, slide, "chart")

		expect(charts).toHaveLength(2)

		const parts = charts.map(shape => (shape.frame?.kind === "chart" ? shape.frame.part : ""))

		expect(new Set(parts).size).toBe(2)

		const bytes = await saved(d)

		expect(await danglingReferences(bytes)).toEqual([])
		expect(named(bytes, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(2)
		expect(named(bytes, /^ppt\/embeddings\/.*\.xlsx$/u)).toHaveLength(2)

		// Each chart names a workbook of its own.
		const zip = files(bytes)
		const workbooks = named(bytes, /^ppt\/charts\/_rels\/chart\d+\.xml\.rels$/u).map(
			name => /Target="([^"]+\.xlsx)"/u.exec(strFromU8(zip[name] as Uint8Array))?.[1]
		)

		expect(new Set(workbooks).size).toBe(2)

		const back = await openDeck(bytes)
		const read = await back.parts.slide(back.deck.slides[0] as SlideRef)

		expect(read.shapes.filter(shape => shape.frame?.kind === "chart")).toHaveLength(2)
	})

	it("pastes a chart no save stored yet, and a chart into another deck", async () => {
		const { d, slide, id } = await withChart()
		const second = d.session.deck.slides[1] as SlideRef
		const made = await copied(d, slide, [id])

		expect(await d.command(await pasted(d, made, second))).toMatchObject({ ok: true })
		expect(frames(d, second, "chart")).toHaveLength(1)

		const other = await driveSession(blank("other"), "pptx")
		const target = other.session.deck.slides[0] as SlideRef

		expect(await other.command(await pasted(other, made, target, d))).toMatchObject({ ok: true })

		// The pasted chart draws before any save.
		expect(await drawnIds(other, target)).toContain(chartId(other, target))

		const [own, theirs] = [await saved(d), await saved(other)] as const

		for (const bytes of [own, theirs]) expect(await danglingReferences(bytes)).toEqual([])

		expect(named(own, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(2)
		expect(named(own, /^ppt\/embeddings\/.*\.xlsx$/u)).toHaveLength(2)
		expect(named(theirs, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(1)
		expect(named(theirs, /^ppt\/embeddings\/.*\.xlsx$/u)).toHaveLength(1)
	})

	it("undoes and redoes a pasted chart across saves without parts or relationships left behind", async () => {
		const { d, slide, id } = await withChart()

		await saved(d)

		const made = await copied(d, slide, [id])

		expect(await d.command(await pasted(d, made, slide))).toMatchObject({ ok: true })

		const first = await saved(d)

		expect(named(first, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(2)
		expect(await d.undo()).toMatchObject({ ok: true })

		const undone = await saved(d)

		expect(await danglingReferences(undone)).toEqual([])
		expect(await d.redo()).toMatchObject({ ok: true })

		const redone = await saved(d)

		expect(await danglingReferences(redone)).toEqual([])
		expect(frames(d, slide, "chart")).toHaveLength(2)
		expect(named(redone, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(2)
	})

	it("pastes a diagram, an embedded object and ink within the deck and into another, each with parts of its own", async () => {
		const d = await driveSession(objectsDeck(), "pptx")
		const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

		await viewCapability.render(d.context, [first, second])

		const made = await copied(d, first, [4, 7, 8, 9])
		const trees = made.relationships.filter(relationship => relationship.tree !== undefined)

		// Data (with its picture), layout, style, colours, the drawing its data names, the object and both inks.
		expect(trees).toHaveLength(8)
		expect(made.relationships.find(relationship => relationship.id === "rId15")?.with).toBe("rId11")
		expect(await d.command(await pasted(d, made, second))).toMatchObject({ ok: true })
		expect(nodeOf(d, second).shapes.map(shape => shape.name)).toEqual(["TextBox 1", "Diagram 3", "Object 6", "Ink 7", "Ink 8"])

		const other = await driveSession(blank("other"), "pptx")
		const target = other.session.deck.slides[0] as SlideRef

		await viewCapability.render(other.context, [target])
		expect(await other.command(await pasted(other, made, target, d))).toMatchObject({ ok: true })

		const drawn = await drawnIds(other, target)
		const pastedIds = nodeOf(other, target)
			.shapes.filter(shape => ["Diagram 3", "Object 6", "Ink 7", "Ink 8"].includes(shape.name))
			.map(shape => shape.id)

		expect(pastedIds).toHaveLength(4)
		expect(drawn).toEqual(expect.arrayContaining(pastedIds))

		const own = await saved(d)
		const theirs = await saved(other)

		for (const bytes of [own, theirs]) expect(await danglingReferences(bytes)).toEqual([])

		expect(named(own, /^ppt\/diagrams\/data\d+\.xml$/u)).toHaveLength(2)
		expect(named(own, /^ppt\/diagrams\/drawing\d+\.xml$/u)).toHaveLength(2)
		expect(named(own, /^ppt\/embeddings\/oleObject\d+\.bin$/u)).toHaveLength(2)
		expect(named(own, /^ppt\/ink\/ink\d+\.xml$/u)).toHaveLength(4)
		expect(named(theirs, /^ppt\/diagrams\/(data|layout|quickStyle|colors|drawing)\d+\.xml$/u)).toHaveLength(5)
		expect(named(theirs, /^ppt\/embeddings\/oleObject\d+\.bin$/u)).toHaveLength(1)
		expect(named(theirs, /^ppt\/ink\/ink\d+\.xml$/u)).toHaveLength(2)

		// The copied data names the drawing the pasted slide relates, and its picture.
		const zip = files(theirs)
		const slideRels = strFromU8(zip["ppt/slides/_rels/slide1.xml.rels"] as Uint8Array)
		const dataName = /Target="\.\.\/diagrams\/(data\d+\.xml)"/u.exec(slideRels)?.[1] ?? ""
		const relId = /relId="([^"]+)"/u.exec(strFromU8(zip[`ppt/diagrams/${dataName}`] as Uint8Array))?.[1] ?? ""

		expect(slideRels).toMatch(new RegExp(`Id="${relId}"[^>]*diagramDrawing"`, "u"))
		expect(strFromU8(zip[`ppt/diagrams/_rels/${dataName}.rels`] as Uint8Array)).toContain("../media/")

		const back = await openDeck(theirs)
		const read = await back.parts.slide(back.deck.slides[0] as SlideRef)

		expect(read.shapes.map(shape => shape.name)).toEqual(["TextBox 1", "Diagram 3", "Object 6", "Ink 7", "Ink 8"])
	})

	// `ids`: the shapes on a copy of the first slide no save wrote yet, taken from it or from the slide it was copied from.
	it.each([
		["duplicated", "duplicate", false],
		["duplicated after an earlier paste and save", "duplicate", true],
		["pasted from the slide it was copied from", "original", false],
		["pasted from that slide after an earlier paste and save", "original", true],
		["pasted from the copy itself", "copy", false]
	] as const)("objects on a slide copied since the last save are saved when %s", async (_what, from, earlier) => {
		const d = await driveSession(objectsDeck(), "pptx")
		const [first] = d.session.deck.slides as [SlideRef]

		await viewCapability.render(d.context, [first])

		if (earlier) {
			expect(await d.command(await pasted(d, await copied(d, first, [4]), first))).toMatchObject({ ok: true })
			await saved(d)
		}

		expect(await d.command({ family: "slide", kind: "duplicate", slide: first })).toMatchObject({ ok: true })

		const copy = d.session.deck.slides[1] as SlideRef
		const ids = [4, 7, 8, 9]
		const count = nodeOf(d, copy).shapes.length
		const op: DeckOp =
			from === "duplicate"
				? { family: "shape", kind: "duplicate", slide: copy, shapes: ids, dx: 9000, dy: 9000 }
				: await pasted(d, await copied(d, from === "original" ? first : copy, ids), copy)

		expect(await d.command(op)).toMatchObject({ ok: true })
		expect(nodeOf(d, copy).shapes).toHaveLength(count + ids.length)

		const check = async (bytes: Uint8Array, diagrams: number): Promise<void> => {
			expect(await danglingReferences(bytes)).toEqual([])

			const zip = files(bytes)
			const name = nodeOf(d, copy).part.slice(1)
			const text = (part: string): string => strFromU8(zip[part] as Uint8Array)
			const rels = text(name.replace("slides/", "slides/_rels/") + ".rels")
			const target = (id: string | undefined): string | undefined =>
				new RegExp(`Id="${id ?? ""}"[^>]*Target="\\.\\./([^"]*)"`, "u").exec(rels)?.[1]
			const frames = [...text(name).matchAll(/r:dm="([^"]*)" r:lo="([^"]*)" r:qs="([^"]*)" r:cs="([^"]*)"/gu)].map(match =>
				match.slice(1).map(target)
			)

			expect(frames).toHaveLength(diagrams)
			// Each diagram's parts are related, and its own, as is the drawing its data names (a copied slide's names none).
			for (const [data] of frames) {
				const drawing = /relId="([^"]+)"/u.exec(text(`ppt/${data ?? ""}`))?.[1]

				if (drawing !== undefined) expect(target(drawing)).toMatch(/^diagrams\/drawing/u)
			}

			expect(new Set(frames.flat()).size).toBe(4 * diagrams)
			expect(frames.flat()).not.toContain(undefined)

			for (const [, id] of text(name).matchAll(/ r:(?:id|embed)="([^"]*)"/gu)) expect(zip[`ppt/${target(id) ?? ""}`]).toBeDefined()
		}
		const before = earlier ? 2 : 1

		await check(await saved(d), before + 1)
		expect(await d.undo()).toMatchObject({ ok: true })
		await check(await saved(d), before)
		expect(await d.redo()).toMatchObject({ ok: true })
		await check(await saved(d), before + 1)
	})

	it("saves a slide with a chart duplicated again after its save was undone", async () => {
		const { d, slide } = await withChart()

		await saved(d)
		expect(await d.command({ family: "slide", kind: "duplicate", slide })).toMatchObject({ ok: true })
		await saved(d)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(await d.redo()).toMatchObject({ ok: true })

		const copy = d.session.deck.slides[1] as SlideRef

		for (const hidden of [true, false]) {
			expect(await d.command({ family: "shape", kind: "setHidden", slide: copy, shapes: [2], hidden })).toMatchObject({ ok: true })

			const bytes = await saved(d)

			expect(await danglingReferences(bytes)).toEqual([])
			expect(named(bytes, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(2)
			expect(named(bytes, /^ppt\/slides\/slide\d+\.xml$/u)).toContain(nodeOf(d, copy).part.slice(1))
		}
	})

	// Every relationship id the slides name, as the attribute's kind of part.
	const expectRelated = async (bytes: Uint8Array): Promise<void> => {
		const zip = files(bytes)

		expect(await danglingReferences(bytes)).toEqual([])

		for (const name of named(bytes, /^ppt\/slides\/slide\d+\.xml$/u)) {
			const rels = strFromU8(zip[name.replace("slides/", "slides/_rels/") + ".rels"] as Uint8Array)
			const kinds = { embed: "image", dm: "diagramData", lo: "diagramLayout", qs: "diagramQuickStyle", cs: "diagramColors" }

			for (const [tag, element] of strFromU8(zip[name] as Uint8Array).matchAll(/<([\w:]+) [^>]*>/gu))
				for (const [, attribute, id] of tag.matchAll(/ r:(\w+)="([^"]*)"/gu)) {
					const kind = element === "c:chart" ? "chart" : kinds[attribute as keyof typeof kinds]
					const type = new RegExp(`Id="${id ?? ""}" Type="[^"]*/([^"/]*)"`, "u").exec(rels)?.[1]

					expect(type, `${name} ${element ?? ""} r:${attribute ?? ""}=${id ?? ""}`).toBeDefined()
					if (kind !== undefined) expect(type).toBe(kind)
				}
		}
	}
	const background = (slide: SlideRef): DeckOp => ({
		family: "design",
		kind: "setBackground",
		slides: [slide],
		background: { kind: "fill", fill: { kind: "picture", stretch: { l: 0, t: 0, r: 0, b: 0 } } },
		image: { bytes: PNG, contentType: "image/png", width: 1, height: 1 }
	})
	const picture = (slide: SlideRef): DeckOp => ({
		family: "picture",
		kind: "insert",
		slide,
		shape: {
			id: 0,
			name: "New",
			kind: "pic",
			hidden: false,
			xfrm: { x: 0, y: 0, cx: 9000, cy: 9000, rot: 0, flipH: false, flipV: false }
		},
		image: { bytes: PNG, contentType: "image/png", width: 1, height: 1 }
	})

	it.each(
		(
			[
				["a picture background", background],
				["an inserted picture", picture]
			] as const
		).flatMap(([what, add]) => (["diagram", "chart"] as const).map(kind => [what, kind, add] as const))
	)("saves a slide copied with %s and a duplicated %s no save wrote yet", async (_what, kind, add) => {
		const d = await driveSession(kind === "chart" ? await saved((await withChart()).d) : objectsDeck(), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef

		await viewCapability.render(d.context, [slide])

		const id = kind === "chart" ? chartId(d, slide) : 4

		for (const op of [
			add(slide),
			{ family: "shape", kind: "duplicate", slide, shapes: [id], dx: 9000, dy: 9000 },
			{ family: "slide", kind: "duplicate", slide }
		] satisfies DeckOp[])
			expect(await d.command(op)).toMatchObject({ ok: true })
		await expectRelated(await saved(d))

		// The copy's shapes written anew by a later save.
		expect(await d.command(picture(d.session.deck.slides[1] as SlideRef))).toMatchObject({ ok: true })
		await expectRelated(await saved(d))
		expect(await d.undo()).toMatchObject({ ok: true })
		await expectRelated(await saved(d))
		expect(await d.undo()).toMatchObject({ ok: true })
		await expectRelated(await saved(d))
	})

	it.each(
		(["diagram", "chart"] as const).flatMap(kind =>
			(["duplicated", "pasted"] as const).flatMap(how => [false, true].map(earlier => [kind, how, earlier] as const))
		)
	)("copies a group of a %s and its edited duplicate as each is, %s (the group saved: %s)", async (kind, how, earlier) => {
		const d = await driveSession(kind === "chart" ? await saved((await withChart()).d) : objectsDeck(), "pptx")
		const { deck } = d.session
		const slide = deck.slides[0] as SlideRef
		const run = async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true })
		const layout = [...deck.nodes.values()].find(node => node.kind === "layout")?.ref as SlideRef

		await viewCapability.render(d.context, [slide])
		await run({ family: "slide", kind: "add", at: 1, layout })

		const original = kind === "chart" ? chartId(d, slide) : 4
		const second = deck.slides[1] as SlideRef

		await run({ family: "shape", kind: "duplicate", slide, shapes: [original], dx: 9000, dy: 9000 })

		const double = nodeOf(d, slide).shapes.at(-1)?.id as number
		const target = { slide, id: double }

		if (kind === "chart") await run({ family: "chart", kind: "edit", target, edit: { kind: "title", text: "Edited" } })
		else {
			const node = (await smartartCapability.info(d.session, target)).nodes[0]?.id as string

			await run({ family: "smartart", kind: "setNodeText", target, node, text: "Edited" })
		}
		await run({ family: "shape", kind: "group", slide, shapes: [original, double] })

		// What a slide's groups show, member by member.
		const shown = async (of: Drive, on: SlideRef): Promise<string[][]> =>
			Promise.all(
				nodeOf(of, on)
					.shapes.filter(shape => shape.kind === "grpSp")
					.map(group =>
						Promise.all(
							(group.children ?? []).map(async member =>
								kind === "chart"
									? ((await chartData(of.context, { slide: on, id: member.id })).info?.title ?? "")
									: ((await smartartCapability.info(of.session, { slide: on, id: member.id })).nodes[0]?.text ?? "")
							)
						)
					)
			)
		const [members] = await shown(d, slide)
		const group = nodeOf(d, slide).shapes.find(shape => shape.kind === "grpSp")?.id as number

		expect(members?.[1]).toBe("Edited")
		expect(members?.[0]).not.toBe("Edited")
		if (earlier) await saved(d)

		if (how === "duplicated") await run({ family: "shape", kind: "duplicate", slide, shapes: [group], dx: 9000, dy: 9000 })
		else await run(await pasted(d, await copied(d, slide, [group]), second))

		const expected = how === "duplicated" ? [[members, members], []] : [[members], [members]]
		const check = async (): Promise<void> => {
			const bytes = await saved(d)
			const read = await driveSession(bytes, "pptx")

			await expectRelated(bytes)
			await viewCapability.render(read.context, read.session.deck.slides)
			expect([await shown(d, slide), await shown(d, second)]).toEqual(expected)
			expect(await Promise.all(read.session.deck.slides.slice(0, 2).map(ref => shown(read, ref)))).toEqual(expected)

			// No two frames share a part.
			const owned = [deck, read.session.deck].map(of =>
				of.slides.flatMap(ref =>
					(of.nodes.get(ref)?.shapes ?? []).flatMap(shape =>
						(shape.children ?? []).flatMap(({ frame }) =>
							frame?.kind === "chart" ? [frame.part] : frame?.kind === "smartart" ? [frame.data] : []
						)
					)
				)
			)

			for (const parts of owned) expect(new Set(parts).size).toBe(parts.length)
		}

		await check()
		await run({ family: "shape", kind: "setHidden", slide, shapes: [2], hidden: true })
		await check()
	})

	it("gives a group duplicated while a save uploads none of the ids that save gave", async () => {
		const d = await driveSession(objectsDeck(), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef
		const run = async (op: DeckOp): Promise<void> => expect(await d.command(op)).toMatchObject({ ok: true })

		await viewCapability.render(d.context, [slide])
		await run({ family: "shape", kind: "group", slide, shapes: [2, 4], name: "Both" })
		await run(background(slide))

		const release = d.drive.hold()
		const begun = d.begin()
		const group = nodeOf(d, slide).shapes.find(shape => shape.name === "Both")?.id as number

		await run({ family: "shape", kind: "duplicate", slide, shapes: [group], dx: 9000, dy: 9000 })
		release()

		const save = await begun

		expect(save.result).toMatchObject({ kind: "written" })
		await save.commit()
		await expectRelated(await saved(d))
	})

	it("gives a chart and a diagram duplicated on a copied slide while a save uploads parts of their own", async () => {
		// Applied during the upload, or queued until the file it writes is the session's.
		for (const wait of [0, 300])
			for (const kind of ["chart", "smartart"] as const) {
				const d = await driveSession(objectsDeck(), "pptx")
				const slide = d.session.deck.slides[0] as SlideRef

				await viewCapability.render(d.context, [slide])
				if (kind === "chart") {
					expect(await d.command(insertChartOp(d.session.deck, slide, 0, "column", CELLS))).toMatchObject({ ok: true })
					await saved(d)
				}
				expect(await d.command({ family: "slide", kind: "duplicate", slide })).toMatchObject({ ok: true })

				const copy = d.session.deck.slides[1] as SlideRef

				await viewCapability.render(d.context, [copy])

				const release = d.drive.hold()
				const begun = d.begin()
				const id = frames(d, copy, kind)[0]?.id as number

				await new Promise(resolve => setTimeout(resolve, wait))

				const duplicate = { family: "shape", kind: "duplicate", slide: copy, shapes: [id], dx: 9000, dy: 9000 } as const
				const doubled = d.command(duplicate)

				await new Promise(resolve => setTimeout(resolve, 50))
				release()

				const save = await begun

				await save.commit()

				// One queued past the landing may find its slide read again, and is refused with nothing changed.
				if (!(await doubled).ok)
					expect(await d.command({ ...duplicate, shapes: [frames(d, copy, kind)[0]?.id as number] })).toMatchObject({ ok: true })

				const bytes = await saved(d)

				await expectRelated(bytes)

				const targets = Object.entries(files(bytes)).flatMap(([name, content]) =>
					/^ppt\/slides\/_rels\//u.test(name)
						? [...strFromU8(content).matchAll(/Target="([^"]*)"/gu)].flatMap(([, to]) =>
								to?.includes(kind === "chart" ? "charts/chart" : "diagrams/data") === true ? [to] : []
							)
						: []
				)
				const markup = strFromU8(files(bytes)["ppt/slides/slide3.xml"] ?? new Uint8Array(0))
				const named = [...markup.matchAll(kind === "chart" ? /<c:chart [^>]*r:id="([^"]*)"/gu : / r:dm="([^"]*)"/gu)].map(
					([, to]) => to
				)

				expect(new Set(targets).size).toBe(targets.length)
				expect(new Set(named).size).toBe(named.length)
				expect(named.length).toBeGreaterThanOrEqual(2)
			}
	})

	it("copies a diagram as an edit left it, its data naming no stale drawing", async () => {
		const d = await driveSession(objectsDeck(), "pptx")
		const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

		await viewCapability.render(d.context, [first, second])
		await smartartCapability.info(d.session, { slide: first, id: 4 })

		const frame = nodeOf(d, first).shapes.find(shape => shape.id === 4)?.frame
		const data = frame?.kind === "smartart" ? frame.data : ""
		const parts = (await import("../dom/presentation/engine/open/pptx")).pptxParts(d.session.deck)
		const document = parts?.document(data)
		const one =
			/modelId="([^"]+)"[^>]*>(?:(?!<\/dgm:pt>).)*<a:t>One<\/a:t>/su.exec(new TextDecoder().decode(document?.bytes))?.[1] ?? ""

		expect(
			await d.command({ family: "smartart", kind: "setNodeText", target: { slide: first, id: 4 }, node: one, text: "Uno" })
		).toMatchObject({ ok: true })

		const made = await copied(d, first, [4])
		const copiedData = made.relationships.find(relationship => relationship.tree?.[0]?.contentType.endsWith("diagramData+xml"))

		expect(new TextDecoder().decode(copiedData?.bytes)).toContain("Uno")
		expect(new TextDecoder().decode(copiedData?.bytes)).not.toContain("relId=")
		expect(made.relationships.some(relationship => relationship.with !== undefined)).toBe(false)
		expect(await d.command(await pasted(d, made, second))).toMatchObject({ ok: true })

		const bytes = await saved(d)

		expect(await danglingReferences(bytes)).toEqual([])
		expect(named(bytes, /^ppt\/diagrams\/data\d+\.xml$/u).length).toBeGreaterThanOrEqual(2)
	})

	it("writes a diagram whose edit is undone after its save with none of the marks an edit leaves", async () => {
		// The drawing its data names is not in the file.
		const { "ppt/diagrams/drawing1.xml": _drawing, ...parts } = files(objectsDeck())
		const d = await driveSession(zipSync(parts), "pptx")
		const target = { slide: d.session.deck.slides[0] as SlideRef, id: 4 }

		await viewCapability.render(d.context, [target.slide])

		const node = (await smartartCapability.info(d.session, target)).nodes[0]?.id as string

		expect(await d.command({ family: "smartart", kind: "setNodeText", target, node, text: "Uno" })).toMatchObject({ ok: true })
		await saved(d)
		expect(await d.undo()).toMatchObject({ ok: true })

		const data = new TextDecoder().decode(files(await saved(d))["ppt/diagrams/data1.xml"])

		expect(data).toContain("One")
		expect(data).not.toMatch(/filen:office|relId=/u)
	})

	// Each diagram of a slide: its first node's text and whether its data names a drawing the slide relates.
	const diagrams = async (bytes: Uint8Array): Promise<(readonly [string | undefined, boolean])[]> => {
		await expectRelated(bytes)

		const zip = files(bytes)
		const rels = strFromU8(zip["ppt/slides/_rels/slide1.xml.rels"] as Uint8Array)
		const target = (id: string | undefined): string | undefined =>
			new RegExp(`Id="${id ?? ""}" Type="[^"]*" Target="(?:\\.\\./|/ppt/)([^"]*)"`, "u").exec(rels)?.[1]

		return [...strFromU8(zip["ppt/slides/slide1.xml"] as Uint8Array).matchAll(/ r:dm="([^"]*)"/gu)].map(([, id]) => {
			const data = strFromU8(zip[`ppt/${target(id) ?? ""}`] as Uint8Array)

			return [/<a:t>([^<]*)</u.exec(data)?.[1], target(/ relId="([^"]*)"/u.exec(data)?.[1])?.startsWith("diagrams/drawing") === true]
		})
	}

	it.each([
		["duplicated, the copy edited, the original deleted", "duplicate edit cut save undo save", ["One", "Edited"]],
		["cut, pasted and edited", "cut paste edit save undo undo undo save", ["One"]],
		[
			"cut and pasted twice beside an edited duplicate",
			"duplicate edit cut save paste cutLast paste save undo undo undo undo undo undo save",
			["One"]
		],
		["pasted, saved and cut again", "cut save paste save cut save undo save", ["One"]]
	])("saves a diagram put back after its delete was saved, with its drawing (%s)", async (_what, steps, texts) => {
		const d = await driveSession(objectsDeck(), "pptx")
		const slide = d.session.deck.slides[0] as SlideRef
		const all = (): number[] => frames(d, slide, "smartart").map(shape => shape.id)
		let held: ShapeClip | undefined
		let bytes = new Uint8Array(0)

		await viewCapability.render(d.context, [slide])

		for (const step of steps.split(" ")) {
			const id = (step === "edit" || step === "cutLast" ? all().at(-1) : all()[0]) ?? 0

			if (step === "save") bytes = (await saved(d)) as Uint8Array<ArrayBuffer>
			else if (step === "undo") expect(await d.undo()).toMatchObject({ ok: true })
			else if (step === "duplicate")
				expect(await d.command({ family: "shape", kind: "duplicate", slide, shapes: [id], dx: 9000, dy: 9000 })).toMatchObject({
					ok: true
				})
			else if (step === "paste") expect(await d.command(await pasted(d, held as ShapeClip, slide))).toMatchObject({ ok: true })
			else if (step === "edit") {
				const target = { slide, id }
				const node = (await smartartCapability.info(d.session, target)).nodes[0]?.id as string

				expect(await d.command({ family: "smartart", kind: "setNodeText", target, node, text: "Edited" })).toMatchObject({
					ok: true
				})
				await viewCapability.render(d.context, [slide])
			} else {
				held = await copied(d, slide, [id])
				expect(await d.command({ family: "shape", kind: "delete", slide, shapes: [id] })).toMatchObject({ ok: true })
			}
		}

		const written = await diagrams(bytes)

		expect(written.map(([text]) => text)).toEqual(texts)
		expect(written[0]?.[1]).toBe(true)
		// It is still one a copy can be made of.
		expect(await copied(d, slide, [all()[0] ?? 0])).toBeDefined()
	})

	it.each([
		["", []],
		[", the copy before it", ["move"]],
		[", the original deleted", ["delete"]],
		[", the copy of a slide whose chart was put back", ["put back"]],
		[", the duplicate on a copy copied in turn", ["copy"]]
	])("gives a slide copied with a chart duplicated on it charts of its own%s", async (_what, steps) => {
		const { d, slide } = await withChart()

		await saved(d)

		if (steps.includes("put back")) {
			expect(await d.command({ family: "shape", kind: "delete", slide, shapes: [chartId(d, slide)] })).toMatchObject({ ok: true })
			await saved(d)
			expect(await d.undo()).toMatchObject({ ok: true })
		}

		if (steps.includes("copy")) expect(await d.command({ family: "slide", kind: "duplicate", slide })).toMatchObject({ ok: true })

		const from = steps.includes("copy") ? (d.session.deck.slides[1] as SlideRef) : slide
		const duplicate = {
			family: "shape",
			kind: "duplicate",
			slide: from,
			shapes: [chartId(d, from)],
			dx: 9000,
			dy: 9000
		} as const

		expect(await d.command(duplicate)).toMatchObject({ ok: true })
		expect(await d.command({ family: "slide", kind: "duplicate", slide: from })).toMatchObject({ ok: true })

		if (steps.includes("copy")) {
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await d.redo()).toMatchObject({ ok: true })
		}

		const copy = d.session.deck.slides[1] as SlideRef

		if (steps.includes("move"))
			expect(await d.command({ family: "slide", kind: "move", slides: [copy], to: 0 })).toMatchObject({ ok: true })
		if (steps.includes("delete"))
			expect(await d.command({ family: "slide", kind: "delete", slides: [slide] })).toMatchObject({ ok: true })

		const charts = steps.includes("delete") ? 2 : steps.includes("copy") ? 5 : 4
		// Each chart part and workbook has one owner.
		const own = (bytes: Uint8Array): void => {
			for (const [target, count] of [
				["charts/chart", charts],
				["embeddings/", charts]
			] as const) {
				const targets = Object.entries(files(bytes)).flatMap(([name, content]) =>
					name.endsWith(".rels")
						? [...strFromU8(content).matchAll(/Target="([^"]*)"/gu)].flatMap(([, to]) =>
								to?.includes(target) === true ? [to] : []
							)
						: []
				)

				expect(targets).toHaveLength(count)
				expect(new Set(targets).size).toBe(count)
			}
		}
		const first = await saved(d)

		await expectRelated(first)
		own(first)

		// An edit of one is no other's, in the session and once the file is read again.
		for (const each of [d, await driveSession(first, "pptx")]) {
			const { deck } = each.session

			for (const ref of deck.slides) await viewCapability.render(each.context, [ref])

			const shapes = deck.slides.flatMap(ref => frames(each, ref, "chart").map(shape => ({ ref, shape })))
			const targets = shapes.map(({ ref, shape }) => ({ slide: ref, id: shape.id }))
			const target = targets[1] ?? { slide, id: 0 }

			expect(new Set(shapes.map(({ shape }) => (shape.frame?.kind === "chart" ? shape.frame.part : ""))).size).toBe(charts)
			expect(await each.command({ family: "chart", kind: "edit", target, edit: { kind: "title", text: "Edited" } })).toMatchObject({
				ok: true
			})

			const bytes = await saved(each)

			await expectRelated(bytes)
			expect(
				named(bytes, /^ppt\/charts\/chart\d+\.xml$/u).filter(name => strFromU8(files(bytes)[name] as Uint8Array).includes("Edited"))
			).toHaveLength(1)

			const titles: (string | null | undefined)[] = []

			for (const at of targets) titles.push((await chartData(each.context, at)).info?.title)

			expect(titles.filter(title => title === "Edited")).toHaveLength(1)
		}
	})

	it("copies two charts no save stored yet together, each with its own workbook", async () => {
		const { d, slide, id } = await withChart()

		expect(await d.command(insertChartOp(d.session.deck, slide, 0, "column", CELLS))).toMatchObject({ ok: true })

		const ids = frames(d, slide, "chart").map(shape => shape.id)

		expect(ids).toContain(id)

		const made = await copied(d, slide, ids)
		const roots = made.relationships.filter(relationship => relationship.tree !== undefined).map(relationship => relationship.target)

		expect(new Set(roots).size).toBe(2)

		const other = await driveSession(blank("other"), "pptx")
		const target = other.session.deck.slides[0] as SlideRef

		expect(await other.command(await pasted(other, made, target, d))).toMatchObject({ ok: true })

		const bytes = await saved(other)

		expect(await danglingReferences(bytes)).toEqual([])
		expect(named(bytes, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(2)
		expect(named(bytes, /^ppt\/embeddings\/.*\.xlsx$/u)).toHaveLength(2)
	})

	it("edits a pasted chart before any save, and saves it whole", async () => {
		const { d, slide, id } = await withChart()

		await saved(d)

		const made = await copied(d, slide, [id])
		const other = await driveSession(blank("other"), "pptx")
		const target = other.session.deck.slides[0] as SlideRef

		expect(await other.command(await pasted(other, made, target, d))).toMatchObject({ ok: true })

		const chart = chartId(other, target)

		expect(
			await other.command({
				family: "chart",
				kind: "edit",
				target: { slide: target, id: chart },
				edit: { kind: "title", text: "Edited" }
			})
		).toMatchObject({ ok: true })

		const bytes = await saved(other)

		expect(await danglingReferences(bytes)).toEqual([])
		expect(
			named(bytes, /^ppt\/charts\/chart\d+\.xml$/u).some(name => strFromU8(files(bytes)[name] as Uint8Array).includes("Edited"))
		).toBe(true)
		expect(named(bytes, /^ppt\/embeddings\/.*\.xlsx$/u).length).toBeGreaterThan(0)
	})

	it("edits a pasted diagram before any save, and saves it whole", async () => {
		const d = await driveSession(objectsDeck(), "pptx")
		const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

		await viewCapability.render(d.context, [first, second])

		const made = await copied(d, first, [4])

		expect(await d.command(await pasted(d, made, second))).toMatchObject({ ok: true })

		const id = nodeOf(d, second).shapes.find(shape => shape.name === "Diagram 3")?.id ?? 0
		const info = await smartartCapability.info(d.session, { slide: second, id })
		const node = info.nodes.find(each => each.text === "One")?.id ?? ""

		expect(node).not.toBe("")
		expect(
			await d.command({ family: "smartart", kind: "setNodeText", target: { slide: second, id }, node, text: "Uno" })
		).toMatchObject({
			ok: true
		})

		const bytes = await saved(d)

		expect(await danglingReferences(bytes)).toEqual([])
		expect(
			named(bytes, /^ppt\/diagrams\/data\d+\.xml$/u).some(name => strFromU8(files(bytes)[name] as Uint8Array).includes("Uno"))
		).toBe(true)
	})

	it("reads a pasted chart's data from the parts the paste carried, before any save", async () => {
		const { d, slide, id } = await withChart()
		const made = await copied(d, slide, [id])
		const other = await driveSession(blank("other"), "pptx")
		const target = other.session.deck.slides[0] as SlideRef

		expect(await other.command(await pasted(other, made, target, d))).toMatchObject({ ok: true })

		const data = await chartData(other.context, { slide: target, id: chartId(other, target) })

		// The chart part read from what the paste carried: its series are the copied chart's (the sample's third column
		// has no name).
		expect(data.info?.plots.flatMap(plot => plot.series.map(series => series.name))).toEqual(["North", "South", ""])
	})
})

// A deck whose layouts differ from the fixture's: "Title Only" first, then "Title and Content" with its content
// placeholder at idx 7.
function destination(notes: boolean): Uint8Array {
	return buildPptx({
		slides: [
			{
				shapes: sp(2, "Title 1", 'type="title"', "", body(para("Destination"))),
				layout: 2,
				...(notes ? { notes: para("Existing notes") } : {})
			}
		],
		layouts: [
			{ name: "Title Only", type: "titleOnly", shapes: sp(2, "Title 1", 'type="title"') },
			{
				name: "Title and Content",
				type: "obj",
				shapes: sp(2, "Title 1", 'type="title"') + sp(3, "Content Placeholder 2", 'idx="7"', xfrm(150, 750, 2900, 1900))
			}
		]
	})
}

function source(): Uint8Array {
	const jump = sp(
		6,
		"Jump",
		undefined,
		xfrm(0, 0, 100, 100),
		body('<a:p><a:r><a:rPr lang="en-GB"><a:hlinkClick r:id="rId9" action="ppaction://hlinksldjump"/></a:rPr><a:t>Go</a:t></a:r></a:p>')
	)

	return buildPptx({
		slides: [
			{ shapes: sp(2, "Title 1", 'type="title"', "", body(para("First"))) },
			{
				shapes:
					sp(2, "Title 1", 'type="title"', "", body(para("Pasted"))) +
					sp(3, "Content Placeholder 2", 'idx="1"', "", body(para("Point"))) +
					pic(4, "Picture 3", "rId5", xfrm(10000, 10000, 100000, 100000)) +
					jump,
				rels: [
					["rId5", "image", "../media/image1.png"],
					["rId9", "slide", "slide1.xml"]
				],
				notes: para("Speaker notes")
			}
		],
		defaults: '<Default Extension="png" ContentType="image/png"/>',
		parts: { "ppt/media/image1.png": { data: PNG } }
	})
}

async function exported(d: Drive, slides: readonly SlideRef[]): Promise<readonly ImportedSlide[]> {
	const result = await clipSlides(d.context, slides)

	if (!result.ok) throw new Error(`clipSlides: ${result.refusal}`)

	return result.slides
}

// Duplicate (Ctrl+D, Ctrl+drag) of objects that own parts: each copy is given parts of its own, as a paste of it is.
describe("presentation duplicate: objects that own parts", () => {
	function duplicated(d: Drive, slide: SlideRef, ids: readonly number[], space?: readonly Xfrm[]): Promise<{ readonly ok: boolean }> {
		const op = duplicateOp(slide, ids, undefined, undefined, space)

		if (op === undefined) throw new Error("no op")

		return d.command(op)
	}

	it("duplicates a saved chart as a chart of its own, offset, and undoes and redoes it across saves", async () => {
		const { d, slide, id } = await withChart()

		await saved(d)

		const original = frames(d, slide, "chart")[0]?.xfrm

		expect(await duplicated(d, slide, [id])).toMatchObject({ ok: true })

		const charts = frames(d, slide, "chart")

		expect(charts).toHaveLength(2)
		expect(new Set(charts.map(shape => (shape.frame?.kind === "chart" ? shape.frame.part : ""))).size).toBe(2)
		expect(charts[1]?.xfrm?.x).toBe((original?.x ?? 0) + DUPLICATE_OFFSET_PX * 9525)

		const first = await saved(d)

		expect(await danglingReferences(first)).toEqual([])
		expect(named(first, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(2)
		expect(named(first, /^ppt\/embeddings\/.*\.xlsx$/u)).toHaveLength(2)
		expect(await d.undo()).toMatchObject({ ok: true })
		expect(frames(d, slide, "chart")).toHaveLength(1)
		expect(await danglingReferences(await saved(d))).toEqual([])
		expect(await d.redo()).toMatchObject({ ok: true })

		const redone = await saved(d)

		expect(await danglingReferences(redone)).toEqual([])
		expect(frames(d, slide, "chart")).toHaveLength(2)
		expect(named(redone, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(2)
	})

	it("takes a duplicate's copy in its own turn: an undo sent right after it undoes the duplicate", async () => {
		const { d, slide, id } = await withChart()

		await saved(d)

		const op = duplicateOp(slide, [id])

		if (op === undefined) throw new Error("no op")

		const order: string[] = []
		const duplicate = d.command(op).then(result => {
			order.push("duplicate")

			return result
		})
		const undo = d.undo().then(result => {
			order.push("undo")

			return result
		})

		expect(await duplicate).toMatchObject({ ok: true })
		expect(await undo).toMatchObject({ ok: true })
		expect(order).toEqual(["duplicate", "undo"])
		// The original chart stays; the copy is what the undo took.
		expect(frames(d, slide, "chart").map(shape => shape.id)).toEqual([id])
		expect(await d.redo()).toMatchObject({ ok: true })
		expect(frames(d, slide, "chart")).toHaveLength(2)
	})

	it("duplicates a chart no save stored yet", async () => {
		const { d, slide, id } = await withChart()

		expect(await duplicated(d, slide, [id])).toMatchObject({ ok: true })

		const bytes = await saved(d)

		expect(await danglingReferences(bytes)).toEqual([])
		expect(named(bytes, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(2)
		expect(named(bytes, /^ppt\/embeddings\/.*\.xlsx$/u)).toHaveLength(2)
	})

	it("duplicates a diagram, an embedded object and ink, each with parts of its own", async () => {
		const d = await driveSession(objectsDeck(), "pptx")
		const [first] = d.session.deck.slides as [SlideRef, SlideRef]

		await viewCapability.render(d.context, [first])
		expect(await duplicated(d, first, [4, 7, 8, 9])).toMatchObject({ ok: true })
		expect(nodeOf(d, first).shapes.map(shape => shape.name)).toEqual([
			"TextBox 1",
			"Diagram 3",
			"Object 6",
			"Ink 7",
			"Ink 8",
			"Diagram 3",
			"Object 6",
			"Ink 7",
			"Ink 8"
		])

		const copies = nodeOf(d, first).shapes.slice(5)

		expect(copies.map(shape => shape.xfrm?.x)).toEqual([100000, 200000, 300000, 900000].map(x => x + DUPLICATE_OFFSET_PX * 9525))
		expect(await drawnIds(d, first)).toEqual(expect.arrayContaining(copies.map(shape => shape.id)))

		const bytes = await saved(d)

		expect(await danglingReferences(bytes)).toEqual([])
		expect(named(bytes, /^ppt\/diagrams\/data\d+\.xml$/u)).toHaveLength(2)
		expect(named(bytes, /^ppt\/diagrams\/drawing\d+\.xml$/u)).toHaveLength(2)
		expect(named(bytes, /^ppt\/embeddings\/oleObject\d+\.bin$/u)).toHaveLength(2)
		expect(named(bytes, /^ppt\/ink\/ink\d+\.xml$/u)).toHaveLength(4)

		const back = await openDeck(bytes)
		const read = await back.parts.slide(back.deck.slides[0] as SlideRef)

		expect(read.shapes.map(shape => shape.name)).toHaveLength(9)
	})

	it("duplicates a chart inside a group into the group, in the group's space", async () => {
		const { d, slide, id } = await withChart()
		const box = nodeOf(d, slide).shapes.find(shape => shape.frame === undefined)?.id ?? 0
		const grouping = groupOp(slide, [box, id])

		if (grouping === undefined) throw new Error("no group op")

		expect(await d.command(grouping)).toMatchObject({ ok: true })

		const made = nodeOf(d, slide).shapes.find(shape => shape.kind === "grpSp")

		if (made?.xfrm === undefined) throw new Error("no group")

		// The group moved off its child space: a member's box in the group's space is no longer its slide box.
		expect(
			await d.command({
				family: "shape",
				kind: "setXfrm",
				target: { slide, id: made.id },
				xfrm: { ...made.xfrm, x: made.xfrm.x + 500000, y: made.xfrm.y + 300000 }
			})
		).toMatchObject({ ok: true })

		const group = nodeOf(d, slide).shapes.find(shape => shape.kind === "grpSp")
		const member = group?.children?.find(shape => shape.id === id)

		if (group?.xfrm === undefined || member?.xfrm === undefined) throw new Error("no group")

		expect(await duplicated(d, slide, [id], [group.xfrm])).toMatchObject({ ok: true })

		const members = nodeOf(d, slide).shapes.find(shape => shape.kind === "grpSp")?.children ?? []
		const copy = members.at(-1)
		const offset = DUPLICATE_OFFSET_PX * 9525

		expect(members.filter(shape => shape.frame?.kind === "chart")).toHaveLength(2)
		expect(copy?.frame?.kind).toBe("chart")
		expect(copy?.xfrm).toMatchObject({ x: member.xfrm.x + offset, y: member.xfrm.y + offset, cx: member.xfrm.cx, cy: member.xfrm.cy })
		expect(nodeOf(d, slide).shapes.filter(shape => shape.frame?.kind === "chart")).toHaveLength(0)

		const bytes = await saved(d)

		expect(await danglingReferences(bytes)).toEqual([])
		expect(named(bytes, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(2)
	})
})

describe("presentation clipboard: slides into another deck", () => {
	it("pastes slides with the destination's theme: its matching layout and placeholders, its pictures and chart, its jumps made next-slide ones", async () => {
		const from = await driveSession(source(), "pptx")
		const to = await driveSession(destination(true), "pptx")
		const [, second] = from.session.deck.slides as [SlideRef, SlideRef]

		await viewCapability.render(from.context, [second])

		// A chart no save stored yet comes with the slide.
		expect(await from.command(insertChartOp(from.session.deck, second, 0, "column", CELLS))).toMatchObject({ ok: true })

		const slides = await exported(from, [second])
		const op = importSlidesOp(slides, to.session.deck.slides, 0)

		if (typeof op === "string") throw new Error(op)

		expect(await to.command(op)).toMatchObject({ ok: true })

		const pasted = to.session.deck.slides[1] as SlideRef
		const node = nodeOf(to, pasted)
		const layout = to.session.deck.nodes.get(node.parent as SlideRef)

		expect(to.session.deck.slides).toHaveLength(2)
		expect(layout?.name).toBe("Title and Content")
		expect(node.shapes.find(shape => shape.name === "Content Placeholder 2")?.ph?.idx).toBe(7)
		expect(node.notes).toBeDefined()
		expect(await drawnIds(to, pasted)).toContain(chartId(to, pasted))

		const bytes = await saved(to)
		const zip = files(bytes)
		const slidePart =
			Object.keys(zip).find(
				name => /^ppt\/slides\/slide\d+\.xml$/u.test(name) && strFromU8(zip[name] as Uint8Array).includes("Pasted")
			) ?? ""
		const markup = strFromU8(zip[slidePart] as Uint8Array)
		const rels = strFromU8(zip[slidePart.replace("slides/", "slides/_rels/") + ".rels"] as Uint8Array)

		expect(await danglingReferences(bytes)).toEqual([])
		expect(rels).toContain("../slideLayouts/slideLayout2.xml")
		expect(rels).toMatch(/relationships\/image"/u)
		expect(rels).toMatch(/relationships\/chart"/u)
		expect(rels).not.toMatch(/relationships\/slide"/u)
		expect(markup).toContain('idx="7"')
		expect(markup).toContain("ppaction://hlinkshowjump?jump=nextslide")
		expect(named(bytes, /^ppt\/notesSlides\/notesSlide\d+\.xml$/u)).toHaveLength(2)
		expect(named(bytes, /^ppt\/notesMasters\/notesMaster\d+\.xml$/u)).toHaveLength(1)
		expect(named(bytes, /^ppt\/embeddings\/.*\.xlsx$/u)).toHaveLength(1)

		const back = await openDeck(bytes)

		expect(back.deck.slides).toHaveLength(2)

		// Undone and saved: nothing of it stays.
		expect(await to.undo()).toMatchObject({ ok: true })

		const undone = await saved(to)

		expect(await danglingReferences(undone)).toEqual([])
		expect(named(undone, /^ppt\/charts\/chart\d+\.xml$/u)).toHaveLength(0)
		expect(await to.redo()).toMatchObject({ ok: true })
		expect(to.session.deck.slides).toHaveLength(2)
		expect(await danglingReferences(await saved(to))).toEqual([])
	})

	it("brings a slide's notes into a deck without a notes master as notes the deck makes", async () => {
		const from = await driveSession(source(), "pptx")
		const to = await driveSession(destination(false), "pptx")
		const [, second] = from.session.deck.slides as [SlideRef, SlideRef]

		await viewCapability.render(from.context, [second])

		const op = importSlidesOp(await exported(from, [second]), to.session.deck.slides, 0)

		if (typeof op === "string") throw new Error(op)

		expect(await to.command(op)).toMatchObject({ ok: true })

		const pasted = to.session.deck.slides[1] as SlideRef
		const notes = nodeOf(to, pasted).notes

		expect(notes).toBeDefined()
		expect(JSON.stringify(to.session.deck.nodes.get(notes as SlideRef)?.shapes)).toContain("Speaker notes")

		const bytes = await saved(to)

		expect(await danglingReferences(bytes)).toEqual([])
		expect(named(bytes, /^ppt\/notesMasters\/notesMaster\d+\.xml$/u)).toHaveLength(1)
		expect(strFromU8(files(bytes)[named(bytes, /^ppt\/notesSlides\/notesSlide\d+\.xml$/u)[0] ?? ""] as Uint8Array)).toContain(
			"Speaker notes"
		)

		expect(await to.undo()).toMatchObject({ ok: true })
		expect(to.session.deck.notesMaster).toBeUndefined()
	})

	it("cuts slides with what a paste into another deck takes", async () => {
		const from = await driveSession(source(), "pptx")
		const [, second] = from.session.deck.slides as [SlideRef, SlideRef]
		const result = await clip(from.context, { kind: "slides", slides: [second], cut: true })

		if (!result.ok || result.clip.kind !== "slides") throw new Error("clip")

		expect(result.clip.foreign).toHaveLength(1)
		expect(result.clip.foreign?.[0]?.layout).toEqual({ type: "obj", name: "Title and Content" })
	})
})

describe("a pasted slide's placeholders on another deck's layout", () => {
	const SLIDE_NS =
		'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
	const slide = (shapes: string): RawPart => ({
		name: "/ppt/slides/slide9.xml",
		contentType: "application/vnd.openxmlformats-officedocument.presentationml.slide+xml",
		bytes: encodeUtf8(`<p:sld ${SLIDE_NS}><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`),
		rels: encodeUtf8(
			'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout4.xml"/></Relationships>'
		)
	})
	const markup = (parts: readonly RawPart[] | { readonly kind: "refused" }): string =>
		"kind" in parts ? "" : new TextDecoder().decode(parts[0]?.bytes)

	it("takes the layout's indices by type, keeps the title, and sends what the layout lacks to the master", () => {
		const parts = [
			slide(
				sp(2, "Title 1", 'type="title"') +
					sp(3, "Content 2", 'idx="1"') +
					sp(4, "Content 3", 'idx="2"') +
					sp(5, "Picture 4", 'type="pic" idx="9"')
			)
		]
		const out = importedSlideParts(parts, {
			layout: "/ppt/slideLayouts/slideLayout2.xml",
			placeholders: [
				{ type: "title", idx: 0 },
				{ type: "obj", idx: 7 },
				{ type: "dt", idx: 2 }
			]
		})
		const written = markup(out)

		expect(written).toContain('<p:ph type="title"/>')
		// The first content placeholder takes the layout's content index.
		expect(written).toMatch(/name="Content 2"(?:(?!<\/p:sp>).)*idx="7"/su)
		// The second has none to take, and the layout's date has its index: an index of its own, inheriting by type.
		expect(written).toMatch(/name="Content 3"(?:(?!<\/p:sp>).)*idx="10"/su)
		// One whose index the layout does not have keeps it.
		expect(written).toMatch(/name="Picture 4"(?:(?!<\/p:sp>).)*idx="9"/su)
		expect(new TextDecoder().decode("kind" in out ? undefined : out[0]?.rels)).toContain("../slideLayouts/slideLayout2.xml")
	})
})
