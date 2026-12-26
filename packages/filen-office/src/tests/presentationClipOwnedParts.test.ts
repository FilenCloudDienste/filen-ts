import { readFileSync } from "node:fs"
import { join } from "node:path"
import { strFromU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { newDiagramData, withDrawingReference } from "../core/smartart/edit"
import { encodeUtf8, parseXml } from "../core/xml/index"
import { clipPartNames, importSlidesOp, pasteShapesOp, type ShapeClip } from "../core/presentation/edit/clip"
import { insertChartOp, sampleChartCells } from "../core/presentation/edit/commands/chart"
import { groupOp } from "../core/presentation/edit/commands/group"
import { actionOp, duplicateOp } from "../core/presentation/edit/commands/shape"
import type { DeckOp } from "../core/presentation/edit/ops"
import type { Action, ShapeNode, SlideNode, SlideRef } from "../core/presentation/model"
import { clip, clipParts, clipSlides } from "../dom/presentation/engine/clip"
import { review } from "../dom/presentation/engine/review"
import { smartartCapability } from "../dom/presentation/engine/smartart"
import { transferablesOf, type FromPresentationWorker } from "../dom/presentation/protocol"
import { driveSession } from "./odpWriteDrive"
import { body, buildPptx, para, sp, xfrm } from "./pptxFixtures"
import { danglingReferences } from "./pptxWriteFixtures"

// Copies of objects that own parts: what a clip hands over stays the session's, a link of a diagram to a slide brings
// no slide along, and a group's members no save wrote yet go with it.

type Drive = Awaited<ReturnType<typeof driveSession>>

const asset = (file: string): string => readFileSync(join(import.meta.dirname, "fixtures", "smartart", file), "utf8")
const DIAGRAM = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
const DSP = "http://schemas.microsoft.com/office/drawing/2008/diagram"
const A = "http://schemas.openxmlformats.org/drawingml/2006/main"
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const TYPE = "application/vnd.openxmlformats-officedocument.drawingml.diagram"
const CELLS = sampleChartCells({ categories: ["A", "B"], series: ["North", "South"] })
const NEXT = "ppaction://hlinkshowjump?jump=nextslide"
const relationships = (...entries: readonly (readonly [id: string, kind: string, target: string])[]): string =>
	`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries
		.map(([id, kind, target]) => `<Relationship Id="${id}" Type="${R}/${kind}" Target="${target}"/>`)
		.join("")}</Relationships>`
const jump = (id: string): string => `<a:hlinkClick xmlns:a="${A}" xmlns:r="${R}" r:id="${id}" action="ppaction://hlinksldjump"/>`
const textBox = (text: string): string => sp(2, "TextBox 1", undefined, xfrm(100_000, 100_000, 3_000_000, 500_000), body(para(text)))

// Three slides, the first with a diagram whose first node links to the second slide, in its data and in its drawing; the
// data relates the third slide too, which nothing in it names.
function linkedDiagram(): Uint8Array {
	const data = newDiagramData(["One", "Two"], { layout: { uniqueId: "urn:filen:smartart:layout:row", category: "list" } }).replace(
		/<a:r>(?:<a:rPr[^>]*\/>)?<a:t>One/u,
		`<a:r><a:rPr lang="en-US">${jump("rId2")}</a:rPr><a:t>One`
	)

	if (!data.includes("hlinkClick")) throw new Error("no link")

	const drawing =
		`<dsp:drawing xmlns:dsp="${DSP}" xmlns:a="${A}"><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>` +
		`<dsp:sp modelId="{00000000-0000-0000-0000-000000000001}"><dsp:nvSpPr><dsp:cNvPr id="0" name="">${jump("rId1")}</dsp:cNvPr><dsp:cNvSpPr/></dsp:nvSpPr>` +
		`<dsp:spPr>${xfrm(0, 0, 1_000_000, 500_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></dsp:spPr></dsp:sp></dsp:spTree></dsp:drawing>`
	const frame =
		'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Diagram 3"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
		'<p:xfrm><a:off x="100000" y="900000"/><a:ext cx="6000000" cy="3000000"/></p:xfrm>' +
		`<a:graphic><a:graphicData uri="${DIAGRAM}"><dgm:relIds xmlns:dgm="${DIAGRAM}" r:dm="rId11" r:lo="rId12" r:qs="rId13" r:cs="rId14"/></a:graphicData></a:graphic></p:graphicFrame>`

	return buildPptx({
		slides: [
			{
				shapes: textBox("One") + frame,
				rels: [
					["rId11", "diagramData", "../diagrams/data1.xml"],
					["rId12", "diagramLayout", "../diagrams/layout1.xml"],
					["rId13", "diagramQuickStyle", "../diagrams/quickStyle1.xml"],
					["rId14", "diagramColors", "../diagrams/colors1.xml"],
					["rId15", "http://schemas.microsoft.com/office/2007/relationships/diagramDrawing", "../diagrams/drawing1.xml"]
				]
			},
			{ shapes: textBox("Secret two") },
			{ shapes: textBox("Secret three") }
		],
		parts: {
			"ppt/diagrams/data1.xml": {
				data: strFromU8(withDrawingReference(parseXml(encodeUtf8(data)), "rId15")),
				type: `${TYPE}Data+xml`
			},
			"ppt/diagrams/_rels/data1.xml.rels": {
				data: relationships(["rId2", "slide", "../slides/slide2.xml"], ["rId3", "slide", "../slides/slide3.xml"])
			},
			"ppt/diagrams/layout1.xml": { data: asset("test-row.xml"), type: `${TYPE}Layout+xml` },
			"ppt/diagrams/quickStyle1.xml": { data: asset("test-style-flat.xml"), type: `${TYPE}Style+xml` },
			"ppt/diagrams/colors1.xml": { data: asset("test-colors-accent.xml"), type: `${TYPE}Colors+xml` },
			"ppt/diagrams/drawing1.xml": { data: drawing, type: "application/vnd.ms-office.drawingml.diagramDrawing+xml" },
			"ppt/diagrams/_rels/drawing1.xml.rels": { data: relationships(["rId1", "slide", "../slides/slide2.xml"]) }
		}
	})
}

function blank(...texts: readonly string[]): Uint8Array {
	return buildPptx({ slides: texts.map(text => ({ shapes: textBox(text) })) })
}

async function open(bytes: Uint8Array): Promise<Drive> {
	const d = await driveSession(bytes, "pptx")

	for (const slide of d.session.deck.slides) await review(d.context, slide)

	return d
}

function nodeOf(d: Drive, slide: SlideRef): SlideNode {
	return d.session.deck.nodes.get(slide) as SlideNode
}

function flat(shapes: readonly ShapeNode[]): ShapeNode[] {
	return shapes.flatMap(shape => [shape, ...flat(shape.children ?? [])])
}

async function run(d: Drive, op: DeckOp | string | null | undefined): Promise<void> {
	if (op === undefined || op === null || typeof op === "string") throw new Error(`no op: ${String(op)}`)

	expect(await d.command(op)).toMatchObject({ ok: true })
}

async function copied(d: Drive, slide: SlideRef, ids: readonly number[]): Promise<ShapeClip> {
	const value = await clip(d.context, { kind: "shapes", slide, shapes: ids })

	if (!value.ok || value.clip.kind !== "shapes") throw new Error(`clip: ${JSON.stringify(value)}`)

	// Handed to the page as the worker answers.
	const message = { t: "result", s: 1, id: 1, method: "clip", value } as unknown as FromPresentationWorker
	const got = structuredClone(message, { transfer: transferablesOf(message) as ArrayBuffer[] }) as unknown as {
		readonly value: { readonly clip: ShapeClip }
	}

	return got.value.clip
}

async function paste(d: Drive, made: ShapeClip, slide: SlideRef, from?: Drive): Promise<void> {
	const parts = from === undefined ? undefined : await clipParts(from.context, clipPartNames(made))

	if (parts !== undefined && !parts.ok) throw new Error(parts.refusal)

	await run(
		d,
		pasteShapesOp(made, {
			slide,
			boxes: nodeOf(d, slide).shapes.flatMap(shape => (shape.xfrm === undefined ? [] : [shape.xfrm])),
			sameDeck: from === undefined,
			format: "pptx",
			...(parts === undefined ? {} : { parts: new Map(parts.parts.map(part => [part.name, part] as const)) })
		})
	)
}

type Files = Record<string, Uint8Array>

async function saved(d: Drive): Promise<Files> {
	const out = await d.save()

	if (out.result.kind !== "written" || out.bytes === undefined) throw new Error(`save: ${JSON.stringify(out.result)}`)

	expect(await danglingReferences(out.bytes)).toEqual([])

	return unzipSync(out.bytes)
}

function count(zip: Files, pattern: RegExp): number {
	return Object.keys(zip).filter(name => pattern.test(name)).length
}

// Per diagram data and drawing part: the slides it links to by an id its markup names, and "next" for each link to the
// next slide. Every id it names is one it relates.
function jumps(zip: Files, kind: "data" | "drawing"): string[] {
	return Object.keys(zip)
		.filter(name => new RegExp(`^ppt/diagrams/${kind}\\d*\\.xml$`, "u").test(name))
		.sort()
		.map(name => {
			const rels = strFromU8(zip[name.replace("diagrams/", "diagrams/_rels/") + ".rels"] ?? new Uint8Array(0))

			return [...strFromU8(zip[name] as Uint8Array).matchAll(/<a:hlinkClick [^>]*>/gu)]
				.map(([link]) => {
					const id = /r:id="([^"]*)"/u.exec(link)?.[1] ?? ""

					if (id === "") return link.includes(NEXT) ? "next" : "dead"

					const relationship = rels
						.match(/<Relationship [^>]*>/gu)
						?.find(each => each.includes(`Id="${id}"`) && each.includes(`"${R}/slide"`))

					return /slides\/(slide\d+)\.xml"/u.exec(relationship ?? "")?.[1] ?? "lost"
				})
				.join()
		})
}

const SLIDES = /^ppt\/slides\/slide\d+\.xml$/u
const DESIGN = /^ppt\/(?:slideMasters|slideLayouts|theme)\/[^/]*\.xml$/u

describe("a diagram that links to slides of its deck, copied", () => {
	const design = count(unzipSync(linkedDiagram()), DESIGN)

	for (const way of ["paste", "duplicate"] as const)
		it(`${way}: links to the same slides in its deck, no slide copied, undone and redone across saves`, async () => {
			const d = await open(linkedDiagram())
			const first = d.session.deck.slides[0] as SlideRef

			if (way === "paste") await paste(d, await copied(d, first, [4]), first)
			else await run(d, duplicateOp(first, [4]))

			const written = (zip: Files, copies: number): void => {
				expect(count(zip, SLIDES)).toBe(3)
				expect(count(zip, DESIGN)).toBe(design)
				expect(jumps(zip, "data")).toEqual(Array.from({ length: copies }, () => "slide2"))
				expect(jumps(zip, "drawing")).toEqual(Array.from({ length: copies }, () => "slide2"))
			}

			written(await saved(d), 2)
			expect(await d.undo()).toMatchObject({ ok: true })
			written(await saved(d), 1)
			expect(await d.redo()).toMatchObject({ ok: true })
			written(await saved(d), 2)
		})

	it("links to the slide in a copy of its copy, before any save", async () => {
		const d = await open(linkedDiagram())
		const [first, , third] = d.session.deck.slides as [SlideRef, SlideRef, SlideRef]

		await paste(d, await copied(d, first, [4]), third)

		const id = nodeOf(d, third).shapes.find(shape => shape.frame?.kind === "smartart")?.id ?? 0

		await paste(d, await copied(d, third, [id]), third)
		await run(d, { family: "slide", kind: "duplicate", slide: third })

		const zip = await saved(d)

		expect(count(zip, SLIDES)).toBe(4)
		expect(count(zip, DESIGN)).toBe(design)
		expect(jumps(zip, "data")).toEqual(["slide2", "slide2", "slide2", "slide2", "slide2"])
	})

	it("links to the slide after an edit of its text", async () => {
		const d = await open(linkedDiagram())
		const first = d.session.deck.slides[0] as SlideRef
		const target = { slide: first, id: 4 }
		const node = (await smartartCapability.info(d.session, target)).nodes.find(each => each.text === "Two")?.id ?? ""

		await run(d, { family: "smartart", kind: "setNodeText", target, node, text: "Zwei" })
		await paste(d, await copied(d, first, [4]), first)

		const zip = await saved(d)

		expect(count(zip, SLIDES)).toBe(3)
		expect(count(zip, DESIGN)).toBe(design)
		expect(jumps(zip, "data")).toEqual(["slide2", "slide2"])
	})

	for (const when of ["before the paste", "before the paste, saved", "after the paste", "after the paste, saved"])
		it(`goes to the next slide where the slide was deleted ${when}, and undoes`, async () => {
			const d = await open(linkedDiagram())
			const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]
			const made = await copied(d, first, [4])
			const remove = (): Promise<void> => run(d, { family: "slide", kind: "delete", slides: [second] })

			if (when.startsWith("before")) await remove()
			if (when === "before the paste, saved") await saved(d)
			await paste(d, made, first)
			if (when === "after the paste, saved") await saved(d)
			if (when.startsWith("after")) await remove()

			const zip = await saved(d)

			expect(count(zip, SLIDES)).toBe(2)
			expect(count(zip, DESIGN)).toBe(design)
			expect(jumps(zip, "data")).toEqual(["next", "next"])
			expect(jumps(zip, "drawing")).toEqual(["next", "next"])

			for (let k = 0; k < 2; k++) {
				expect(await d.undo()).toMatchObject({ ok: true })

				const back = await saved(d)

				expect(count(back, DESIGN)).toBe(design)
				expect(jumps(back, "data").some(each => each === "lost" || each === "dead")).toBe(false)
			}
			for (let k = 0; k < 2; k++) expect(await d.redo()).toMatchObject({ ok: true })

			const again = await saved(d)

			expect(count(again, SLIDES)).toBe(2)
			expect(count(again, DESIGN)).toBe(design)
			expect(jumps(again, "data").filter(each => each !== "next")).toEqual([])
		})

	it("goes to the next slide on a slide deleted with the one it links to and brought back alone", async () => {
		const d = await open(linkedDiagram())
		const [first, second, third] = d.session.deck.slides as [SlideRef, SlideRef, SlideRef]

		await paste(d, await copied(d, first, [4]), third)
		await run(d, { family: "slide", kind: "delete", slides: [second] })
		await run(d, { family: "slide", kind: "delete", slides: [third] })
		await saved(d)
		expect(await d.undo()).toMatchObject({ ok: true })

		const zip = await saved(d)

		expect(count(zip, SLIDES)).toBe(2)
		expect(jumps(zip, "data")).toEqual(["next", "next"])
		expect(jumps(zip, "drawing")).toEqual(["next", "next"])
	})

	it("links to the slide deleted with its own before any save, once both are back", async () => {
		const d = await open(linkedDiagram())
		const [first, second, third] = d.session.deck.slides as [SlideRef, SlideRef, SlideRef]

		await paste(d, await copied(d, first, [4]), third)
		await run(d, { family: "slide", kind: "delete", slides: [second, third] })
		await saved(d)
		expect(await d.undo()).toMatchObject({ ok: true })

		const zip = await saved(d)

		expect(count(zip, SLIDES)).toBe(3)
		// (The first slide's own went to the next slide with the save before.)
		expect(jumps(zip, "data").toSorted()).toEqual(["next", "slide2"])
		expect(jumps(zip, "drawing").toSorted()).toEqual(["next", "slide2"])
	})

	it("goes to the next slide in another deck, which gets none of its deck's slides", async () => {
		const from = await open(linkedDiagram())
		const first = from.session.deck.slides[0] as SlideRef
		const to = await open(blank("a", "b"))
		const target = to.session.deck.slides[0] as SlideRef
		const own = count(unzipSync(blank("a", "b")), DESIGN)

		await paste(to, await copied(from, first, [4]), target, from)

		for (let k = 0; k < 2; k++) {
			const zip = await saved(to)

			expect(count(zip, SLIDES)).toBe(2)
			expect(count(zip, DESIGN)).toBe(own)
			expect(jumps(zip, "data")).toEqual(["next"])
			expect(jumps(zip, "drawing")).toEqual(["next"])
			expect(Object.values(zip).some(part => strFromU8(part).includes("Secret"))).toBe(false)
			expect(await to.undo()).toMatchObject({ ok: true })
			await saved(to)
			expect(await to.redo()).toMatchObject({ ok: true })
		}
	})

	for (const copy of [false, true])
		it(`goes to the next slide when its slide${copy ? "'s copy, no save wrote yet," : ""} is pasted into another deck`, async () => {
			const from = await open(linkedDiagram())
			const to = await open(blank("a", "b"))
			const first = from.session.deck.slides[0] as SlideRef

			if (copy) {
				await run(from, duplicateOp(first, [4]))
				await run(from, { family: "slide", kind: "duplicate", slide: first })
			}

			const made = await clipSlides(from.context, [from.session.deck.slides[copy ? 1 : 0] as SlideRef])

			if (!made.ok) throw new Error(made.refusal)

			await run(to, importSlidesOp(made.slides, to.session.deck.slides, 1))

			const zip = await saved(to)

			expect(count(zip, SLIDES)).toBe(3)
			expect(jumps(zip, "data")).toEqual(copy ? ["next", "next"] : ["next"])
			expect(jumps(zip, "drawing")).toEqual(copy ? ["next", "next"] : ["next"])
		})
})

const insertDiagram = (slide: SlideRef): DeckOp => ({
	family: "smartart",
	kind: "insert",
	slide,
	shape: {
		id: 0,
		name: "Diagram",
		hidden: false,
		kind: "frame",
		xfrm: { x: 500_000, y: 500_000, cx: 5_000_000, cy: 3_000_000, rot: 0, flipH: false, flipV: false }
	},
	layout: { uniqueId: "urn:filen:smartart:layout:list-basic", source: "gallery" },
	texts: ["Alpha", "Beta"]
})

describe("objects on a slide of another deck pasted before any save, copied", () => {
	for (const kind of ["smartart", "chart"] as const)
		it(`a ${kind}: within the deck, by a duplicate and into another deck`, async () => {
			const from = await open(kind === "chart" ? blank("a") : linkedDiagram())
			const first = from.session.deck.slides[0] as SlideRef

			if (kind === "chart") await run(from, insertChartOp(from.session.deck, first, 0, "column", CELLS))

			const to = await open(blank("a", "b"))
			const slides = await clipSlides(from.context, [first])

			if (!slides.ok) throw new Error(slides.refusal)

			await run(to, importSlidesOp(slides.slides, to.session.deck.slides, 1))

			const slide = to.session.deck.slides[2] as SlideRef
			const id = nodeOf(to, slide).shapes.find(shape => shape.frame?.kind === kind)?.id ?? 0
			const made = await copied(to, slide, [id])

			await paste(to, made, to.session.deck.slides[0] as SlideRef)
			await run(to, duplicateOp(slide, [id]))

			const other = await open(blank("x"))

			await paste(other, made, other.session.deck.slides[0] as SlideRef, to)

			for (const [d, copies] of [
				[to, 3],
				[other, 1]
			] as const) {
				const zip = await saved(d)

				expect(count(zip, kind === "chart" ? /^ppt\/charts\/chart\d*\.xml$/u : /^ppt\/diagrams\/data\d*\.xml$/u)).toBe(copies)
				if (kind === "chart") expect(count(zip, /^ppt\/embeddings\/.*\.xlsx$/u)).toBe(copies)
				else expect(jumps(zip, "data")).toEqual(Array.from({ length: copies }, () => "next"))
			}
		})
})

describe("a diagram edited after a slide it links to was deleted, saved and undone", () => {
	for (const both of [false, true])
		it(both ? "links to the slide, back again" : "goes to the next slide", async () => {
			const d = await open(linkedDiagram())
			const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]
			const target = { slide: first, id: 4 }
			const node = (await smartartCapability.info(d.session, target)).nodes.find(each => each.text === "Two")?.id ?? ""

			await run(d, { family: "slide", kind: "delete", slides: [second] })
			await run(d, { family: "smartart", kind: "setNodeText", target, node, text: "Zwei" })
			expect(jumps(await saved(d), "data")).toEqual(["next"])

			for (let k = 0; k < (both ? 2 : 1); k++) expect(await d.undo()).toMatchObject({ ok: true })

			expect(jumps(await saved(d), "data")).toEqual([both ? "slide2" : "next"])
		})
})

describe("a slide whose diagram links to a slide gone from the deck", () => {
	it("is copied again after it was pasted from another deck", async () => {
		const from = await open(linkedDiagram())
		const to = await open(blank("a", "b"))
		const made = await clipSlides(from.context, [from.session.deck.slides[0] as SlideRef])

		if (!made.ok) throw new Error(made.refusal)

		await run(to, importSlidesOp(made.slides, to.session.deck.slides, 1))
		await run(to, { family: "slide", kind: "duplicate", slide: to.session.deck.slides[2] as SlideRef })

		const zip = await saved(to)

		expect(count(zip, SLIDES)).toBe(4)
		expect(jumps(zip, "data")).toEqual(["next", "next"])
	})

	for (const change of ["as it was", "copied", "edited"])
		it(`is saved ${change} once an undo brings it back`, async () => {
			const d = await open(linkedDiagram())
			const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

			await run(d, { family: "slide", kind: "duplicate", slide: first })

			const copy = d.session.deck.slides[1] as SlideRef

			await run(d, { family: "slide", kind: "delete", slides: [second] })
			await run(d, { family: "slide", kind: "delete", slides: [copy] })
			await saved(d)
			expect(await d.undo()).toMatchObject({ ok: true })

			if (change === "copied") await run(d, { family: "slide", kind: "duplicate", slide: copy })
			if (change === "edited") {
				const target = { slide: copy, id: nodeOf(d, copy).shapes.find(shape => shape.frame !== undefined)?.id ?? 0 }
				const node = (await smartartCapability.info(d.session, target)).nodes[1]?.id ?? ""

				await run(d, { family: "smartart", kind: "setNodeText", target, node, text: "Zwei" })
			}

			const zip = await saved(d)

			expect(count(zip, SLIDES)).toBe(change === "copied" ? 4 : 3)
			expect(jumps(zip, "data").filter(each => each !== "next")).toEqual([])
			expect(jumps(zip, "drawing").filter(each => each !== "next" && each !== "")).toEqual([])
			expect(Object.values(zip).some(part => strFromU8(part).includes("Secret two"))).toBe(false)
		})
})

describe("a slide holding a pasted diagram no save wrote, pasted into another deck", () => {
	it("sends its link to a slide deleted since to the next slide", async () => {
		const from = await open(linkedDiagram())
		const [first, second, third] = from.session.deck.slides as [SlideRef, SlideRef, SlideRef]
		const made = await copied(from, first, [4])

		await run(from, { family: "slide", kind: "duplicate", slide: third })
		await paste(from, made, third)
		await run(from, { family: "slide", kind: "delete", slides: [third] })
		await run(from, { family: "slide", kind: "delete", slides: [second] })
		await saved(from)
		expect(await from.undo()).toMatchObject({ ok: true })
		await run(from, { family: "slide", kind: "delete", slides: [second] })
		expect(await from.undo()).toMatchObject({ ok: true })
		expect(await from.undo()).toMatchObject({ ok: true })

		const to = await open(blank("a", "b"))
		const slides = await clipSlides(from.context, [third])

		if (!slides.ok) throw new Error(slides.refusal)

		await run(to, importSlidesOp(slides.slides, to.session.deck.slides, 1))

		const zip = await saved(to)

		expect(count(zip, SLIDES)).toBe(3)
		expect(jumps(zip, "data")).toEqual(["next"])
		expect(jumps(zip, "drawing")).toEqual(["next"])
	})

	for (const change of ["scaled", "pasted on"])
		it(`relates its drawing with its source's formatting, ${change} before the first save`, async () => {
			const from = await open(linkedDiagram())
			const to = await open(blank("a", "b"))
			const slides = await clipSlides(from.context, [from.session.deck.slides[0] as SlideRef], true)

			if (!slides.ok) throw new Error(slides.refusal)

			await run(to, importSlidesOp(slides.slides, to.session.deck.slides, 1, slides.designs))

			const slide = to.session.deck.slides[2] as SlideRef
			const { cx, cy } = to.session.deck.size

			if (change === "scaled") await run(to, { family: "design", kind: "setSize", scale: "ensureFit", cx: cx * 0.75, cy: cy * 0.75 })
			else await paste(to, await copied(to, slide, [2]), slide)

			const zip = await saved(to)

			expect(count(zip, /^ppt\/diagrams\/drawing\d*\.xml$/u)).toBe(1)

			const own = Object.keys(zip).find(name => SLIDES.test(name) && strFromU8(zip[name] as Uint8Array).includes("relIds")) ?? ""
			const data = Object.keys(zip).find(name => /^ppt\/diagrams\/data\d*\.xml$/u.test(name)) ?? ""
			const id = /relId="([^"]*)"/u.exec(strFromU8(zip[data] as Uint8Array))?.[1]

			expect(id).toBeDefined()
			expect(strFromU8(zip[own.replace("slides/", "slides/_rels/") + ".rels"] as Uint8Array)).toMatch(
				new RegExp(`<Relationship [^>]*Id="${id ?? ""}"[^>]*diagrams/drawing\\d*\\.xml"`, "u")
			)
		})
})

// Shapes that only move: one whose text body the file has in the wrong order, one of those in a group, a group with its
// properties in the wrong order, and a frame of no known kind.
function invalidShapes(): Uint8Array {
	const broken = (id: number, x: number): string =>
		`<p:sp><p:nvSpPr><p:cNvPr id="${String(id)}" name="Broken ${String(id)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
		`<p:spPr>${xfrm(x, 300_000, 500_000, 400_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
		"<p:txBody><a:bodyPr/><a:p><a:r><a:t>First</a:t></a:r></a:p><a:lstStyle/><a:p><a:r><a:t>Second</a:t></a:r></a:p></p:txBody></p:sp>"
	const group = (id: number, x: number, extra: string, member: string): string =>
		`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Group ${String(id)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="${String(x)}" y="200000"/>` +
		`<a:ext cx="2000000" cy="2000000"/><a:chOff x="${String(x)}" y="200000"/><a:chExt cx="2000000" cy="2000000"/></a:xfrm>${extra}</p:grpSpPr>${member}</p:grpSp>`

	return buildPptx({
		slides: [
			{
				shapes:
					textBox("One") +
					broken(4, 300_000) +
					group(6, 3_000_000, "", broken(7, 3_100_000)) +
					group(8, 6_000_000, '<a:effectLst/><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>', broken(9, 6_100_000)) +
					'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="10" name="Frame 10"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
					'<p:xfrm><a:off x="400000" y="3000000"/><a:ext cx="600000" cy="500000"/></p:xfrm><a:graphic><a:graphicData uri="urn:other"/></a:graphic></p:graphicFrame>'
			}
		]
	})
}

describe("a shape that only moves, copied", () => {
	for (const [what, copy, moves] of [
		["on its own", 4, 4],
		["in a group", 6, 7],
		["a group", 8, 8],
		["a frame of no known kind", 10, 10]
	] as const)
		for (const way of ["paste", "duplicate"] as const)
			it(`${what}, ${way}: has the box the deck shows, a move no save wrote or one undone since`, async () => {
				const d = await open(invalidShapes())
				const slide = d.session.deck.slides[0] as SlideRef
				const at = (id: number): ShapeNode => {
					const found = flat(nodeOf(d, slide).shapes).find(shape => shape.id === id)

					if (found?.xfrm === undefined) throw new Error(`no shape ${String(id)}`)

					return found
				}
				// The box of the copy's shape that was moved in its source.
				const box = (): ShapeNode["xfrm"] => {
					const last = nodeOf(d, slide).shapes.at(-1)

					return flat(last === undefined ? [] : [last]).find(shape => shape.name === at(moves).name)?.xfrm
				}
				const make = async (): Promise<void> => {
					const before = nodeOf(d, slide).shapes.length

					if (way === "paste") await paste(d, await copied(d, slide, [copy]), slide)
					else await run(d, duplicateOp(slide, [copy]))

					expect(nodeOf(d, slide).shapes).toHaveLength(before + 1)
				}

				const from = at(moves).xfrm
				const to = { ...at(moves).xfrm, x: 7_770_000 } as NonNullable<ShapeNode["xfrm"]>

				await run(d, { family: "shape", kind: "setXfrms", slide, xfrms: [{ id: moves, xfrm: to }] })
				expect(at(moves).lock).toBe(moves === 10 ? "unknownFrame" : "proofFailed")
				await make()
				expect(box()?.x).toBeGreaterThan(7_000_000)
				expect(await d.undo()).toMatchObject({ ok: true })
				expect(strFromU8((await saved(d))["ppt/slides/slide1.xml"] as Uint8Array)).toContain('x="7770000"')
				expect(await d.undo()).toMatchObject({ ok: true })
				expect(at(moves).xfrm).toEqual(from)
				await make()
				expect(box()?.x).toBeLessThan(7_000_000)

				expect(strFromU8((await saved(d))["ppt/slides/slide1.xml"] as Uint8Array)).not.toMatch(/ x="7[78]\d{5}"/u)
			})
})

describe("a change undone after its save", () => {
	const linkOf = (zip: Files): number =>
		Object.keys(zip)
			.filter(name => SLIDES.test(name))
			.reduce((sum, name) => sum + [...strFromU8(zip[name] as Uint8Array).matchAll(/<a:hlinkClick /gu)].length, 0)

	for (const way of ["paste", "duplicate"] as const)
		it(`${way}: a diagram's link is not in its copy`, async () => {
			const d = await open(linkedDiagram())
			const slide = d.session.deck.slides[0] as SlideRef

			await run(d, {
				family: "shape",
				kind: "setAction",
				target: { slide, id: 4 },
				trigger: "click",
				action: { kind: "url", href: "https://example.com/" }
			})
			expect(linkOf(await saved(d))).toBe(1)
			expect(await d.undo()).toMatchObject({ ok: true })

			if (way === "paste") await paste(d, await copied(d, slide, [4]), slide)
			else await run(d, duplicateOp(slide, [4]))

			expect(nodeOf(d, slide).shapes.map(shape => shape.actions?.click)).toEqual([undefined, undefined, undefined])
			expect(linkOf(await saved(d))).toBe(0)
		})

	it("a move of ink in a group is not in the group's copy", async () => {
		const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
		const P14 = "http://schemas.microsoft.com/office/powerpoint/2010/main"
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
		const box = xfrm(300_000, 300_000, 500_000, 500_000)
		const ink =
			`<mc:AlternateContent xmlns:mc="${MC}" xmlns:p14="${P14}"><mc:Choice Requires="p14"><p:contentPart p14:bwMode="auto" r:id="rId31"><p14:nvContentPartPr><p14:cNvPr id="8" name="Ink 7"/><p14:cNvContentPartPr/><p14:nvPr/></p14:nvContentPartPr>` +
			'<p14:xfrm><a:off x="300000" y="300000"/><a:ext cx="500000" cy="500000"/></p14:xfrm></p:contentPart></mc:Choice><mc:Fallback><p:pic><p:nvPicPr><p:cNvPr id="8" name="Ink 7"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>' +
			`<p:blipFill><a:blip r:embed="rId32"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${box}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic></mc:Fallback></mc:AlternateContent>`
		const group =
			'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="6" name="Group 5"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="200000" y="200000"/><a:ext cx="2000000" cy="2000000"/>' +
			`<a:chOff x="200000" y="200000"/><a:chExt cx="2000000" cy="2000000"/></a:xfrm></p:grpSpPr>${sp(7, "Box 6", undefined, xfrm(200_000, 200_000, 900_000, 900_000))}${ink}</p:grpSp>`
		const d = await open(
			buildPptx({
				slides: [
					{
						shapes: textBox("One") + group,
						rels: [
							["rId31", "customXml", "../ink/ink1.xml"],
							["rId32", "image", "../media/image1.png"]
						]
					}
				],
				defaults: '<Default Extension="png" ContentType="image/png"/>',
				parts: {
					"ppt/ink/ink1.xml": {
						data: '<inkml:ink xmlns:inkml="http://www.w3.org/2003/InkML"><inkml:trace>0 0, 10 10</inkml:trace></inkml:ink>',
						type: "application/inkml+xml"
					},
					"ppt/media/image1.png": { data: new Uint8Array(Buffer.from(png, "base64")) }
				}
			})
		)
		const slide = d.session.deck.slides[0] as SlideRef
		const inkOf = (id: number): ShapeNode["xfrm"] =>
			flat(nodeOf(d, slide).shapes.filter(shape => shape.id === id)).find(shape => shape.name === "Ink 7")?.xfrm
		const before = inkOf(6)

		if (before === undefined) throw new Error("no ink")

		await run(d, { family: "shape", kind: "setXfrms", slide, xfrms: [{ id: 8, xfrm: { ...before, x: 777_000 } }] })
		await saved(d)
		expect(await d.undo()).toMatchObject({ ok: true })

		await paste(d, await copied(d, slide, [6]), slide)

		const copy = nodeOf(d, slide).shapes.at(-1)?.id ?? 0

		expect(copy).not.toBe(6)
		expect(inkOf(copy)).toEqual(before)

		const text = strFromU8((await saved(d))["ppt/slides/slide1.xml"] as Uint8Array)

		expect(text).not.toContain("777000")
		expect([...text.matchAll(/<p14:off x="300000"|<a:off x="300000"/gu)]).toHaveLength(4)
	})
})

describe("a group kept inside mc:AlternateContent, copied", () => {
	const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
	const EQUATION =
		'<a:p><a14:m><m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></m:oMathPara></a14:m></a:p>'
	const members = (equation: boolean): string =>
		sp(7, "Member", undefined, xfrm(200_000, 200_000, 900_000, 900_000), body(para("Member"))) +
		sp(8, "Other", undefined, xfrm(600_000, 600_000, 900_000, 900_000), body(equation ? EQUATION : para("Other")))
	const group = (equation: boolean): string =>
		'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="6" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="200000" y="200000"/><a:ext cx="1300000" cy="1300000"/>' +
		`<a:chOff x="200000" y="200000"/><a:chExt cx="1300000" cy="1300000"/></a:xfrm></p:grpSpPr>${members(equation)}</p:grpSp>`
	// The child space of each group in the file and the boxes of its members.
	const spaces = (zip: Files): string[] =>
		[...strFromU8(zip["ppt/slides/slide1.xml"] as Uint8Array).matchAll(/<p:grpSp[ >][\s\S]*?<\/p:grpSp>/gu)].map(([markup]) =>
			[...markup.matchAll(/<a:(?:chOff|chExt)[^>]*>|<a:xfrm><a:off[^>]*><a:ext [^>]*>(?!<a:chOff)/gu)].map(([box]) => box).join("")
		)

	const links = (zip: Files): number => strFromU8(zip["ppt/slides/slide1.xml"] as Uint8Array).split("<a:hlinkClick ").length - 1

	for (const [requires, uri] of [
		["p14", "http://schemas.microsoft.com/office/powerpoint/2010/main"],
		["a14", "http://schemas.microsoft.com/office/drawing/2010/main"]
	] as const)
		for (const way of ["paste", "duplicate"] as const) {
			const make = async (d: Drive, slide: SlideRef): Promise<void> => {
				if (way === "paste") await paste(d, await copied(d, slide, [6]), slide)
				else await run(d, duplicateOp(slide, [6]))
			}
			const opened = async () => {
				const d = await open(
					buildPptx({
						slides: [
							{
								shapes:
									textBox("One") +
									`<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:${requires}="${uri}" Requires="${requires}">${group(requires === "a14")}</mc:Choice><mc:Fallback>${group(false)}</mc:Fallback></mc:AlternateContent>`
							}
						]
					})
				)
				const slide = d.session.deck.slides[0] as SlideRef

				expect(nodeOf(d, slide).shapes.find(({ id }) => id === 6)?.lock).toBe("alternateContent")

				return { d, slide }
			}

			it(`${requires}, ${way}: its members have the boxes the deck shows, a move no save wrote or one undone since`, async () => {
				const { d, slide } = await opened()
				const member = flat(nodeOf(d, slide).shapes).find(({ id }) => id === 7)?.xfrm as NonNullable<ShapeNode["xfrm"]>
				const move: DeckOp = { family: "shape", kind: "setXfrms", slide, xfrms: [{ id: 7, xfrm: { ...member, x: 777_000 } }] }
				const boxOf = (shape: ShapeNode | undefined) => shape?.children?.map(({ xfrm: box }) => box)

				await run(d, move)
				await make(d, slide)
				expect(boxOf(nodeOf(d, slide).shapes.at(-1))).toEqual(boxOf(nodeOf(d, slide).shapes.find(({ id }) => id === 6)))

				const moved = spaces(await saved(d))

				// The source's two branches, then the copy.
				expect(moved).toHaveLength(3)
				expect(moved[0]).toContain('x="777000"')
				expect(moved[2]).toBe(moved[0])

				expect(await d.undo()).toMatchObject({ ok: true })
				expect(await d.undo()).toMatchObject({ ok: true })
				await make(d, slide)

				const back = spaces(await saved(d))

				expect(back).toHaveLength(3)
				expect(new Set(back).size).toBe(1)
				expect(back[0]).not.toContain("777000")
			})

			it(`${requires}, ${way}: its members have no link undone since its save`, async () => {
				const { d, slide } = await opened()

				await run(d, {
					family: "shape",
					kind: "setAction",
					target: { slide, id: 7 },
					trigger: "click",
					action: { kind: "url", href: "https://example.com/" }
				})
				expect(links(await saved(d))).toBeGreaterThan(0)
				expect(await d.undo()).toMatchObject({ ok: true })
				await make(d, slide)
				expect(links(await saved(d))).toBe(0)
			})

			const target = (slide: SlideRef, id = 7) => ({ slide, id })
			const edits: Readonly<Record<string, (d: Drive, slide: SlideRef) => DeckOp>> = {
				text: (d, slide) => {
					const text = flat(nodeOf(d, slide).shapes).find(({ id }) => id === 7)?.text as NonNullable<ShapeNode["text"]>

					return {
						family: "text",
						kind: "setText",
						target: target(slide),
						body: {
							...text,
							paragraphs: text.paragraphs.map(({ src: _src, ...paragraph }) => ({
								...paragraph,
								runs: [{ kind: "r" as const, text: "Changed", rPr: { b: true } }]
							}))
						}
					}
				},
				fill: (_d, slide) => ({
					family: "shape",
					kind: "setProps",
					target: target(slide),
					props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "010203" } } }
				}),
				name: (_d, slide) => ({ family: "shape", kind: "setName", target: target(slide), name: "Changed" }),
				"alt text": (_d, slide) => ({ family: "shape", kind: "setAlt", target: target(slide), alt: { descr: "Changed" } }),
				"alt text of the other member": (_d, slide) => ({
					family: "shape",
					kind: "setAlt",
					target: target(slide, 8),
					alt: { descr: "Changed" }
				})
			}

			for (const [what, edit] of Object.entries(edits))
				it(`${requires}, ${way}: its members have the ${what} the deck shows, unsaved or undone since its save`, async () => {
					const { d, slide } = await opened()
					// The members of the group and of its copy, but for their ids and where they were read (a fill is an edit over it).
					const same = (): void => {
						const shown = (shape: ShapeNode | undefined): unknown =>
							JSON.parse(
								JSON.stringify(shape?.children, (key, value: unknown) =>
									["src", "id", "sourceId", "revision", "lock", "props"].includes(key) ? undefined : value
								)
							)
						const { shapes } = nodeOf(d, slide)

						expect(shown(shapes.at(-1))).toEqual(shown(shapes.find(({ id }) => id === 6)))
					}
					const changed = (zip: Files): number =>
						strFromU8(zip["ppt/slides/slide1.xml"] as Uint8Array).split(what === "fill" ? "010203" : "Changed").length - 1

					await run(d, edit(d, slide))
					await make(d, slide)
					same()

					// The source's branch, then the copy.
					const both = changed(await saved(d))

					expect(await d.undo()).toMatchObject({ ok: true })

					const own = changed(await saved(d))

					expect(own).toBeGreaterThan(0)
					expect(both).toBeGreaterThan(own)

					expect(await d.undo()).toMatchObject({ ok: true })
					await make(d, slide)
					same()
					expect(changed(await saved(d))).toBe(0)
				})
		}
})

describe("a shape with an extension list, copied", () => {
	const EXT =
		'<a:extLst><a:ext uri="{FF2B5EF4-FFF2-40B4-BE49-F238E27FC236}"><a16:creationId xmlns:a16="http://schemas.microsoft.com/office/drawing/2014/main" id="{00000000-0008-0000-0000-000002000000}"/></a:ext></a:extLst>'

	for (const way of ["paste", "duplicate"] as const)
		it(`${way}: is decorative as the deck has it, set but not saved or undone since its save`, async () => {
			const d = await open(
				buildPptx({ slides: [{ shapes: textBox("One").replace(/(<p:cNvPr id="2" name="[^"]*")\/>/u, `$1>${EXT}</p:cNvPr>`) }] })
			)
			const slide = d.session.deck.slides[0] as SlideRef
			const make = async (): Promise<boolean> => {
				if (way === "paste") await paste(d, await copied(d, slide, [2]), slide)
				else await run(d, duplicateOp(slide, [2]))

				return nodeOf(d, slide).shapes.at(-1)?.alt?.decorative === true
			}
			const marks = (zip: Files): number =>
				strFromU8(zip["ppt/slides/slide1.xml"] as Uint8Array).split("<adec:decorative ").length - 1

			await run(d, { family: "shape", kind: "setAlt", target: { slide, id: 2 }, alt: { decorative: true } })
			expect(await make()).toBe(true)
			expect(marks(await saved(d))).toBe(2)
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await d.undo()).toMatchObject({ ok: true })
			expect(await make()).toBe(false)
			expect(marks(await saved(d))).toBe(0)
		})
})

describe("a clip of a diagram no save stored yet", () => {
	it("leaves the session the diagram's data once the page has it", async () => {
		const d = await open(blank("a", "b"))
		const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

		await run(d, insertDiagram(first))

		const id = nodeOf(d, first).shapes.find(shape => shape.frame?.kind === "smartart")?.id ?? 0

		await copied(d, first, [id])

		const target = { slide: first, id }
		const info = await smartartCapability.info(d.session, target)

		expect(info.nodes.map(node => node.text)).toEqual(["Alpha", "Beta"])
		await run(d, { family: "smartart", kind: "setNodeText", target, node: info.nodes[0]?.id ?? "", text: "Gamma" })

		const made = await copied(d, first, [id])

		await paste(d, made, second)

		const zip = await saved(d)
		const data = Object.keys(zip).filter(name => /^ppt\/diagrams\/data\d*\.xml$/u.test(name))

		expect(data).toHaveLength(2)
		for (const name of data) expect(strFromU8(zip[name] as Uint8Array)).toContain("Gamma")
	})
})

describe("a group holding objects no save wrote yet, copied", () => {
	// The chart, workbook and diagram data parts of the file, and what the slides' frames name: each its own.
	const own = (zip: Files, charts: number, diagrams: number): void => {
		expect(count(zip, /^ppt\/charts\/chart\d*\.xml$/u)).toBe(charts)
		expect(count(zip, /^ppt\/embeddings\/.*\.xlsx$/u)).toBe(charts)
		expect(count(zip, /^ppt\/diagrams\/data\d*\.xml$/u)).toBe(diagrams)

		const targets: string[] = []

		for (const name of Object.keys(zip).filter(each => SLIDES.test(each))) {
			const text = strFromU8(zip[name] as Uint8Array)
			const rels = strFromU8(zip[name.replace("slides/", "slides/_rels/") + ".rels"] as Uint8Array)
			const ids = [...text.matchAll(/<c:chart [^>]*r:id="([^"]*)"|<dgm:relIds [^>]*r:dm="([^"]*)"/gu)].map(
				match => match[1] ?? match[2]
			)

			expect(new Set(ids).size).toBe(ids.length)

			for (const id of ids)
				targets.push(
					/Target="([^"]*)"/u.exec(
						rels.match(/<Relationship [^>]*>/gu)?.find(each => each.includes(`Id="${id ?? ""}"`)) ?? ""
					)?.[1] ?? "lost"
				)
		}

		expect(targets).toHaveLength(charts + diagrams)
		expect(new Set(targets).size).toBe(targets.length)
		expect(targets).not.toContain("lost")
	}

	for (const save of ["unsaved", "its objects saved", "saved"] as const)
		for (const nested of [false, true])
			it(`${save}${nested ? ", nested" : ""}: pastes and duplicates its chart and its diagram`, async () => {
				const d = await open(blank("a", "b"))
				const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

				await run(d, insertChartOp(d.session.deck, first, 0, "column", CELLS))
				await run(d, insertDiagram(first))
				if (save === "its objects saved") await saved(d)

				const ids = (kind: string): number[] =>
					nodeOf(d, first).shapes.flatMap(shape => (shape.frame?.kind === kind ? [shape.id] : []))
				const groups = (slide: SlideRef): number[] =>
					nodeOf(d, slide).shapes.flatMap(shape => (shape.kind === "grpSp" ? [shape.id] : []))

				await run(d, groupOp(first, [2, ...ids("chart"), ...(nested ? [] : ids("smartart"))]))
				if (nested) await run(d, groupOp(first, [...groups(first), ...ids("smartart")]))
				if (save === "saved") await saved(d)

				await paste(d, await copied(d, first, groups(first)), second)
				await run(d, duplicateOp(first, groups(first)))

				for (const [slide, objects] of [
					[first, 2],
					[second, 1]
				] as const) {
					const all = flat(nodeOf(d, slide).shapes)

					expect(all.filter(shape => shape.frame?.kind === "chart")).toHaveLength(objects)
					expect(all.filter(shape => shape.frame?.kind === "smartart")).toHaveLength(objects)
				}

				own(await saved(d), 3, 3)
				expect(await d.undo()).toMatchObject({ ok: true })
				expect(await d.undo()).toMatchObject({ ok: true })
				own(await saved(d), 1, 1)
				expect(await d.redo()).toMatchObject({ ok: true })
				expect(await d.redo()).toMatchObject({ ok: true })
				own(await saved(d), 3, 3)

				const other = await open(blank("x"))

				await paste(other, await copied(d, second, groups(second)), other.session.deck.slides[0] as SlideRef, d)
				own(await saved(other), 1, 1)
			})

	it("gives each of the duplicates of an unsaved duplicate a chart of its own, grouped or not", async () => {
		const d = await open(blank("a"))
		const slide = d.session.deck.slides[0] as SlideRef
		const last = (): number => nodeOf(d, slide).shapes.at(-1)?.id ?? 0

		await run(d, insertChartOp(d.session.deck, slide, 0, "column", CELLS))
		await run(d, duplicateOp(slide, [last()]))
		await run(d, duplicateOp(slide, [last()]))
		own(await saved(d), 3, 0)

		await run(d, duplicateOp(slide, [last()]))

		const charts = nodeOf(d, slide).shapes.flatMap(shape => (shape.frame?.kind === "chart" ? [shape.id] : []))

		await run(d, groupOp(slide, charts.slice(-2)))
		await run(d, duplicateOp(slide, [last()]))
		await run(d, duplicateOp(slide, [last()]))
		own(await saved(d), 8, 0)
	})

	for (const kind of ["chart", "smartart"] as const)
		for (const save of [false, true])
			for (const grouped of [false, true])
				it(`keeps the links of a ${kind}${grouped ? " in a group" : ""}${save ? ", saved before it had them" : ""}`, async () => {
					const d = await open(blank("a", "b", "c"))
					const [first, second, third] = d.session.deck.slides as [SlideRef, SlideRef, SlideRef]
					const url: Action = { kind: "url", href: "https://example.org/a?b=1&c=2" }
					const last = (): number => nodeOf(d, first).shapes.at(-1)?.id ?? 0
					// What the last shape's frame on the slide at `at` links to, a slide by its position.
					const links = (drive: Drive, at: number): unknown => {
						const deck = drive.session.deck
						const frame = flat([nodeOf(drive, deck.slides[at] as SlideRef).shapes.at(-1) as ShapeNode]).find(
							shape => shape.frame !== undefined
						)
						const place = (action: Action | undefined): unknown =>
							action?.kind === "slide" ? deck.slides.indexOf(action.slide) : action

						return { click: place(frame?.actions?.click), hover: place(frame?.actions?.hover) }
					}
					const both = async (drive: Drive, slides: readonly number[], wanted: unknown): Promise<void> => {
						for (const at of slides) expect(links(drive, at)).toEqual(wanted)

						const file = await open(zipSync(await saved(drive)))

						for (const at of slides) expect(links(file, at)).toEqual(wanted)
					}

					await run(d, kind === "chart" ? insertChartOp(d.session.deck, first, 0, "column", CELLS) : insertDiagram(first))
					if (save) await saved(d)

					const target = { slide: first, id: last() }

					await run(d, actionOp(target, "click", url))
					await run(d, actionOp(target, "hover", { kind: "slide", slide: third }))
					if (grouped) await run(d, groupOp(first, [2, target.id]))

					const made = await copied(d, first, [last()])

					await paste(d, made, second)

					const other = await open(blank("x", "y"))

					// (A diagram a save wrote is copied from its source, whose link to a slide no other deck takes.)
					if (kind === "chart" || !save) {
						await paste(other, made, other.session.deck.slides[0] as SlideRef, d)
						expect(await other.undo()).toMatchObject({ ok: true })
						expect(await other.redo()).toMatchObject({ ok: true })
						await both(other, [0], { click: url, hover: { kind: "internal", jump: "next" } })
					}

					await run(d, duplicateOp(first, [last()]))
					await both(d, [0, 1], { click: url, hover: 2 })
				})

	it("pastes and duplicates a chart that links to a slide no save wrote yet", async () => {
		const d = await open(blank("a", "b"))
		const [first, second] = d.session.deck.slides as [SlideRef, SlideRef]

		await run(d, insertChartOp(d.session.deck, first, 0, "column", CELLS))
		await run(d, { family: "slide", kind: "duplicate", slide: second })

		const target = { slide: first, id: nodeOf(d, first).shapes.at(-1)?.id ?? 0 }

		await run(d, actionOp(target, "click", { kind: "slide", slide: d.session.deck.slides[2] as SlideRef }))
		await run(d, actionOp(target, "hover", { kind: "url", href: "https://example.org/" }))
		await paste(d, await copied(d, first, [target.id]), second)
		await run(d, duplicateOp(first, [target.id]))

		for (const slide of [first, second])
			expect(nodeOf(d, slide).shapes.at(-1)?.actions).toEqual({ hover: { kind: "url", href: "https://example.org/" } })

		own(await saved(d), 3, 0)
	})
})
