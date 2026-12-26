import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { emitPptx } from "../core/pptx/write/emit"
import type { Deck, SlideRef } from "../core/presentation/model"
import { findInDeck, outlineOfSlides } from "../dom/presentation/engine/find"
import { pptxParts } from "../dom/presentation/engine/open/pptx"
import { holdSlide, RESIDENT_SLIDES } from "../dom/presentation/engine/residency"
import { smartartCapability } from "../dom/presentation/engine/smartart"
import { renderSlideFor } from "../dom/presentation/engine/view"
import type { CallContext } from "../dom/presentation/engine"
import { installPresentationRealm, presentationRealm, type RasterCanvas } from "../dom/presentation/services"
import { PRESENTATION_FIND_INTS } from "../dom/presentation/protocol"
import { body, buildPptx, DEFAULT_LAYOUTS, para, sp, xfrm } from "./pptxFixtures"
import { editHarness, shapeById } from "./presentationEditFixtures"
import { RecordingCanvas } from "./presentationCanvasRecorder"
import { installTestRealm, openDeck } from "./presentationExportFixtures"

// A session keeps at most RESIDENT_SLIDES parsed slides that its edits never named: a find over the whole deck or a
// scroll through every slide lets go of the least recently used (node, notes, XML) and parses them again when asked.

const COUNT = RESIDENT_SLIDES + 34

function bigDeck(): Uint8Array {
	return buildPptx({
		slides: Array.from({ length: COUNT }, (_, index) => ({
			shapes: sp(2, "Title 1", 'type="title"', "", body(para(`Slide ${String(index + 1)} apple`))),
			notes: para(`apple notes ${String(index + 1)}`)
		}))
	})
}

const LAYOUT_PICTURE = "/ppt/media/logo.png"

// The same deck with a picture on its first layout: every slide's render draws it through the layout's relationships.
function pictureLayoutDeck(): Uint8Array {
	const [first, ...rest] = DEFAULT_LAYOUTS

	if (first === undefined) throw new Error("no layout")

	const picture =
		'<p:pic><p:nvPicPr><p:cNvPr id="9" name="Logo"/><p:cNvPicPr/><p:nvPr userDrawn="1"/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdLogo"/>' +
		`<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(100_000, 100_000, 500_000, 500_000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
	const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

	return buildPptx({
		slides: Array.from({ length: COUNT }, (_, index) => ({
			shapes: sp(2, "Title 1", 'type="title"', "", body(para(`Slide ${String(index + 1)} apple`))),
			notes: para(`apple notes ${String(index + 1)}`)
		})),
		layouts: [{ ...first, shapes: first.shapes + picture }, ...rest],
		parts: {
			"ppt/slideLayouts/_rels/slideLayout1.xml.rels": {
				data:
					'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
					'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
					`<Relationship Id="rId1" Type="${R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
					`<Relationship Id="rIdLogo" Type="${R}/image" Target="../media/logo.png"/></Relationships>`
			},
			"ppt/media/logo.png": { data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), type: "image/png" }
		}
	})
}

function layoutPictures(render: Awaited<ReturnType<typeof renderSlideFor>>): number {
	return render.layers.flatMap(layer => layer.drawing.images).filter(image => image.partName === LAYOUT_PICTURE).length
}

function refAt(deck: Deck, index: number): SlideRef {
	const ref = deck.slides[index]

	if (ref === undefined) throw new Error(`no slide ${String(index)}`)

	return ref
}

function parsedSlides(deck: Deck): number {
	let count = 0

	for (const node of deck.nodes.values()) if (node.kind === "slide") count++

	return count
}

function parsedNotes(deck: Deck): number {
	let count = 0

	for (const node of deck.nodes.values()) if (node.kind === "notes") count++

	return count
}

beforeAll(() => {
	installTestRealm()
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("presentation slide residency", () => {
	it("lets go of the least recently used slides a find parsed, and finds the same again", { timeout: 60_000 }, async () => {
		const h = await editHarness(bigDeck(), { emit: emitPptx } as never)
		const deck = h.session.deck
		const first = await findInDeck(h.context, "apple")

		expect(first.length / PRESENTATION_FIND_INTS).toBe(COUNT * 2)
		expect(parsedSlides(deck)).toBe(RESIDENT_SLIDES)
		expect(parsedNotes(deck)).toBe(RESIDENT_SLIDES)

		// The first slides went first, their XML with them.
		const parts = pptxParts(deck)
		expect(deck.nodes.has(refAt(deck, 0))).toBe(false)
		expect(parts?.document("/ppt/slides/slide1.xml")).toBeUndefined()
		expect(deck.nodes.has(refAt(deck, COUNT - 1))).toBe(true)

		expect([...(await findInDeck(h.context, "apple"))]).toEqual([...first])
		expect(parsedSlides(deck)).toBe(RESIDENT_SLIDES)
		h.close()
	})

	it("answers a slide let go of at the revision the caller knows unchanged, without parsing it again", { timeout: 60_000 }, async () => {
		const h = await editHarness(bigDeck(), { emit: emitPptx } as never)
		const deck = h.session.deck
		const first = await outlineOfSlides(h.context)

		expect(first).toHaveLength(COUNT)
		expect(parsedSlides(deck)).toBe(RESIDENT_SLIDES)
		expect(deck.nodes.has(refAt(deck, 0))).toBe(false)

		const resident = [...deck.nodes.keys()]
		const known = new Map(first.map(slide => [slide.ref, slide.revision]))
		const again = await outlineOfSlides(h.context, known)

		expect(again.map(slide => slide.unchanged)).toEqual(first.map(() => true))
		expect(again.map(slide => slide.revision)).toEqual(first.map(slide => slide.revision))
		// Nothing parsed again, nothing let go of.
		expect([...deck.nodes.keys()]).toEqual(resident)

		// A slide the caller has not read is read.
		known.delete(refAt(deck, 0))

		const partial = await outlineOfSlides(h.context, known)

		expect(partial[0]).toMatchObject({ index: 0, title: { id: 2 } })
		expect(partial[0]?.unchanged).toBeUndefined()
		expect(partial.slice(1).every(slide => slide.unchanged === true)).toBe(true)
		h.close()
	})

	it("keeps a slide an edit touched, with the edit, however many slides are read after it", { timeout: 60_000 }, async () => {
		const h = await editHarness(bigDeck(), { emit: emitPptx } as never)
		const deck = h.session.deck
		const slide = await h.slide(0)
		const result = await h.command({
			family: "text",
			kind: "replace",
			query: "apple",
			replacement: "pear",
			targets: [{ target: { slide: slide.ref, id: 2 } }]
		})

		expect(result).toMatchObject({ ok: true, dirty: true })

		await findInDeck(h.context, "apple")

		const held = deck.nodes.get(slide.ref)

		expect(held).toBe(slide)
		expect(JSON.stringify(shapeById(held?.shapes ?? [], 2)?.text)).toContain("Slide 1 pear")
		expect(await h.undo()).toMatchObject({ ok: true })
		expect(JSON.stringify(shapeById(slide.shapes, 2)?.text)).toContain("Slide 1 apple")
		h.close()
	})

	it("lets go of slides rendered long ago, and renders them again the same", { timeout: 120_000 }, async () => {
		const context = await openDeck(bigDeck())
		const deck = context.session.deck
		const firstRef = refAt(deck, 0)
		const before = await renderSlideFor(context, firstRef)

		for (const ref of deck.slides.slice(1)) await renderSlideFor(context, ref)

		expect(parsedSlides(deck)).toBe(RESIDENT_SLIDES)
		expect(deck.nodes.has(firstRef)).toBe(false)

		const again = await renderSlideFor(context, firstRef)

		expect(again.layers.length).toBe(before.layers.length)
		expect(again.layers[0]?.text?.page.sourceTexts).toEqual(before.layers[0]?.text?.page.sourceTexts)
		expect(deck.nodes.has(firstRef)).toBe(true)
	})

	it("never lets go of a slide a call still holds, and lets it go once released", { timeout: 60_000 }, async () => {
		const h = await editHarness(bigDeck(), { emit: emitPptx } as never)
		const deck = h.session.deck
		const firstRef = refAt(deck, 0)

		await h.slide(0)

		const notes = deck.nodes.get(firstRef)?.notes

		expect(notes).toBeDefined()

		// The way a render paused on its fonts holds its slide while find reads every other one.
		const release = holdSlide(h.session, firstRef)

		expect((await findInDeck(h.context, "apple")).length / PRESENTATION_FIND_INTS).toBe(COUNT * 2)
		expect(deck.nodes.has(firstRef)).toBe(true)
		expect(notes === undefined ? false : deck.nodes.has(notes)).toBe(true)

		release()
		// A second release does nothing (a later hold still counts).
		release()

		await findInDeck(h.context, "apple")

		expect(deck.nodes.has(firstRef)).toBe(false)
		expect(parsedSlides(deck)).toBe(RESIDENT_SLIDES)
		h.close()
	})

	it("finds every match while renders run beside it", { timeout: 120_000 }, async () => {
		const context = await openDeck(bigDeck())
		const deck = context.session.deck
		const renders = Promise.all(deck.slides.map(ref => renderSlideFor(context, ref)))
		const found = await findInDeck(context, "apple")
		const rendered = await renders

		expect(found.length / PRESENTATION_FIND_INTS).toBe(COUNT * 2)
		expect(rendered.map(render => render.layers.find(layer => layer.text !== undefined)?.text?.page.sourceTexts.join(""))).toEqual(
			Array.from({ length: COUNT }, (_, index) => expect.stringContaining(`Slide ${String(index + 1)} apple`) as unknown)
		)
		expect(parsedSlides(deck)).toBeLessThanOrEqual(RESIDENT_SLIDES + 1)
	})

	it(
		"keeps what a held render read ahead while its preparing waits and a find lets go of the slides sharing it",
		{ timeout: 120_000 },
		async () => {
			const context = await openDeck(pictureLayoutDeck())
			const deck = context.session.deck
			const parts = pptxParts(deck)

			if (parts === undefined) throw new Error("no parts")

			// The first slide's render reads the layout's relationships; it is then the only slide registered for them.
			expect(layoutPictures(await renderSlideFor(context, refAt(deck, 0)))).toBe(1)

			// The second slide's preparing finds the layout's relationships held and waits on its notes' relationships.
			const opc = parts.opc
			const read = opc.relationships.bind(opc)
			let open: () => void = () => undefined
			const gate = new Promise<void>(resolve => {
				open = resolve
			})
			let reached: () => void = () => undefined
			const waiting = new Promise<void>(resolve => {
				reached = resolve
			})

			opc.relationships = async (name: string) => {
				if (name === "ppt/notesslides/notesslide2.xml") {
					reached()
					await gate
				}

				return read(name)
			}

			const render = renderSlideFor(context, refAt(deck, 1))

			await waiting

			// A find meanwhile lets go of the first slide (and what was read ahead for it alone).
			await findInDeck(context, "apple")

			expect(deck.nodes.has(refAt(deck, 0))).toBe(false)

			opc.relationships = read
			open()

			expect(layoutPictures(await render)).toBe(1)
		}
	)
})

const smartArtAsset = (file: string): string => readFileSync(join(import.meta.dirname, "fixtures", "smartart", file), "utf8")
const DGM = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
const DSP = "http://schemas.microsoft.com/office/drawing/2008/diagram"
const A = "http://schemas.openxmlformats.org/drawingml/2006/main"
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const DIAGRAM_TYPE = "application/vnd.openxmlformats-officedocument.drawingml.diagram"
const GALLERY_LAYOUT = { source: "gallery", uniqueId: "urn:filen:smartart:layout:list-basic" } as const
const NAMES = { group: "Group", shape: "Shape" }

// A deck past the budget whose first slide holds a diagram (id 9) drawn from a saved drawing with a picture.
function diagramDeck(): Uint8Array {
	const frame =
		'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="Diagram 8"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
		'<p:xfrm><a:off x="0" y="0"/><a:ext cx="4572000" cy="3429000"/></p:xfrm>' +
		`<a:graphic><a:graphicData uri="${DGM}"><dgm:relIds xmlns:dgm="${DGM}" r:dm="rId11" r:lo="rId12" r:qs="rId13" r:cs="rId14"/></a:graphicData></a:graphic></p:graphicFrame>`

	return buildPptx({
		slides: Array.from({ length: COUNT }, (_, index) => ({
			shapes: sp(2, "Title 1", 'type="title"', "", body(para(`Slide ${String(index + 1)} apple`))) + (index === 0 ? frame : ""),
			...(index === 0
				? {
						rels: [
							["rId11", "diagramData", "../diagrams/data1.xml"],
							["rId12", "diagramLayout", "../diagrams/layout1.xml"],
							["rId13", "diagramQuickStyle", "../diagrams/quickStyle1.xml"],
							["rId14", "diagramColors", "../diagrams/colors1.xml"],
							["rId15", "http://schemas.microsoft.com/office/2007/relationships/diagramDrawing", "../diagrams/drawing1.xml"]
						] as const
					}
				: {})
		})),
		parts: {
			"ppt/diagrams/data1.xml": {
				data:
					`<dgm:dataModel xmlns:dgm="${DGM}" xmlns:a="${A}"><dgm:ptLst><dgm:pt modelId="0" type="doc"><dgm:prSet/><dgm:spPr/></dgm:pt>` +
					'<dgm:pt modelId="1"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Node</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst>' +
					'<dgm:cxnLst><dgm:cxn modelId="2" srcId="0" destId="1" srcOrd="0" destOrd="0"/></dgm:cxnLst><dgm:extLst>' +
					`<a:ext uri="${DSP}"><dsp:dataModelExt xmlns:dsp="${DSP}" relId="rId15" minVer="${DGM}"/></a:ext></dgm:extLst></dgm:dataModel>`,
				type: `${DIAGRAM_TYPE}Data+xml`
			},
			"ppt/diagrams/layout1.xml": { data: smartArtAsset("test-row.xml"), type: `${DIAGRAM_TYPE}Layout+xml` },
			"ppt/diagrams/quickStyle1.xml": { data: smartArtAsset("test-style-flat.xml"), type: `${DIAGRAM_TYPE}Style+xml` },
			"ppt/diagrams/colors1.xml": { data: smartArtAsset("test-colors-accent.xml"), type: `${DIAGRAM_TYPE}Colors+xml` },
			"ppt/diagrams/drawing1.xml": {
				data:
					`<dsp:drawing xmlns:dsp="${DSP}" xmlns:a="${A}" xmlns:r="${R}"><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>` +
					'<dsp:sp modelId="1"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr><dsp:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="900000" cy="900000"/></a:xfrm>' +
					'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></dsp:spPr></dsp:sp></dsp:spTree></dsp:drawing>',
				type: "application/vnd.ms-office.drawingml.diagramDrawing+xml"
			},
			"ppt/diagrams/_rels/drawing1.xml.rels": {
				data:
					'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
					`<Relationship Id="rId1" Type="${R}/image" Target="../media/image1.png"/></Relationships>`
			},
			"ppt/media/image1.png": { data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), type: "image/png" }
		}
	})
}

class PreviewCanvas extends RecordingCanvas {
	getContext(): this {
		return this
	}

	transferToImageBitmap(): { readonly width: number; readonly height: number; close(): void } {
		return { width: this.width, height: this.height, close: () => undefined }
	}
}

describe("SmartArt on a slide let go of", () => {
	beforeAll(() => {
		const realm = presentationRealm()

		if (realm === undefined) throw new Error("no realm")

		installPresentationRealm({
			...realm,
			canvas: { ...realm.canvas, canvas: (width, height) => new PreviewCanvas(width, height, "preview") as unknown as RasterCanvas }
		})
	})

	afterAll(() => {
		installTestRealm()
	})

	const scroll = async (context: CallContext): Promise<void> => {
		for (const ref of context.session.deck.slides) await renderSlideFor(context, ref)
	}
	const find = async (context: CallContext): Promise<void> => {
		await renderSlideFor(context, refAt(context.session.deck, 0))
		await findInDeck(context, "apple")
	}
	// The deck with its first slide rendered, then let go of.
	const released = async (leave: (context: CallContext) => Promise<void>): Promise<CallContext> => {
		const context = await openDeck(diagramDeck())

		await leave(context)

		expect(context.session.deck.nodes.has(refAt(context.session.deck, 0))).toBe(false)

		return context
	}
	const picture = [expect.objectContaining({ type: `${R}/image`, target: "ppt/media/image1.png" })]

	it.each([
		["a scroll through every slide", scroll],
		["a find", find]
	])("previews, outlines and converts after %s", { timeout: 120_000 }, async (_, leave) => {
		const previewed = await released(leave)
		const slide = refAt(previewed.session.deck, 0)

		await expect(smartartCapability.smartArtPreview(previewed, GALLERY_LAYOUT, { widthPx: 160 })).resolves.toMatchObject({ width: 160 })
		// Counted in the budget again.
		expect(previewed.session.deck.nodes.has(slide)).toBe(true)
		expect(parsedSlides(previewed.session.deck)).toBe(RESIDENT_SLIDES)
		await findInDeck(previewed, "apple")
		expect(previewed.session.deck.nodes.has(slide)).toBe(false)

		expect((await smartartCapability.smartArtInfo(previewed, { slide, id: 9 })).nodes.map(node => node.text)).toEqual(["Node"])
		await findInDeck(previewed, "apple")
		expect(previewed.session.deck.nodes.has(slide)).toBe(false)

		expect((await smartartCapability.smartArtShapes(previewed, { slide, id: 9 }, NAMES)).relationships).toEqual(picture)
	})

	it("converts with its pictures a diagram on a slide only parsed again", { timeout: 120_000 }, async () => {
		const context = await released(find)
		const slide = refAt(context.session.deck, 0)

		await pptxParts(context.session.deck)?.slide(slide)

		expect((await smartartCapability.smartArtShapes(context, { slide, id: 9 }, NAMES)).relationships).toEqual(picture)
	})

	it("keeps the diagram's slide and what was read for it while a find runs beside the conversion", { timeout: 120_000 }, async () => {
		const context = await released(find)
		const deck = context.session.deck
		const slide = refAt(deck, 0)
		const opc = pptxParts(deck)?.opc

		if (opc === undefined) throw new Error("no parts")

		const read = opc.xml.bind(opc)
		let searched = false

		// The conversion reads the drawing once its slide is prepared.
		opc.xml = async (name, slicing) => {
			if (deck.nodes.has(slide) && name.includes("drawing1") && !searched) {
				searched = true
				await findInDeck(context, "apple")
			}

			return read(name, slicing)
		}

		expect((await smartartCapability.smartArtShapes(context, { slide, id: 9 }, NAMES)).relationships).toEqual(picture)
		expect(searched).toBe(true)
	})

	it("refuses a diagram whose slide was deleted, without reading the slide back", { timeout: 60_000 }, async () => {
		const h = await editHarness(diagramDeck(), { emit: emitPptx } as never)
		const deck = h.session.deck
		const slide = refAt(deck, 0)

		await renderSlideFor(h.context, slide)
		expect(await h.command({ family: "slide", kind: "delete", slides: [slide] })).toMatchObject({ ok: true })

		await expect(smartartCapability.smartArtInfo(h.context, { slide, id: 9 })).rejects.toMatchObject({ reason: "notFound" })
		expect(deck.nodes.has(slide)).toBe(false)
		h.close()
	})

	it("previews a layout, style and colours embedded by the diagram", { timeout: 120_000 }, async () => {
		const context = await released(find)
		const deckDef = (uniqueId: string) => ({ source: "deck", uniqueId }) as const

		await expect(
			smartartCapability.smartArtPreview(context, deckDef("urn:filen:smartart:layout:row"), {
				widthPx: 160,
				style: deckDef("urn:filen:smartart:style:flat"),
				colors: deckDef("urn:filen:smartart:colors:accent")
			})
		).resolves.toMatchObject({ width: 160 })

		const parts = pptxParts(context.session.deck)

		expect(parts?.document("/ppt/diagrams/quickStyle1.xml")).toBeDefined()
		expect(parts?.document("/ppt/diagrams/colors1.xml")).toBeDefined()
		await expect(smartartCapability.smartArtPreview(context, deckDef("urn:x"), { widthPx: 160 })).rejects.toMatchObject({
			reason: "notFound"
		})
	})
})
