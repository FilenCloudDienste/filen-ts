import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { paintedEffectRuns } from "../core/drawingml/canvasEffects"
import { drawingDataOf } from "../core/drawingml/data"
import { DrawingList, IDENTITY, ItemKind, rgba, type ElementEffects } from "../core/drawingml/index"
import { installPresentationRealm, type RealmCanvas } from "../dom/presentation/services"
import { openPdf, paintOrder as pagePaintOrder, pdfAssets } from "./docxPdfFixtures"
import { COLOR_MAP, NS, body, buildPptx, para, sp, tree, xfrm } from "./pptxFixtures"
import { RecordingCanvas } from "./presentationCanvasRecorder"
import { deckPdf, exportSlide, installTestRealm, jobSession, openDeck } from "./presentationExportFixtures"
import { pdfJob } from "../dom/presentation/jobs/pdf"
import { installJobsRealm } from "../dom/presentation/raster"
import { paintSlideCanvas } from "../dom/presentation/thumbs"

// Shape effects in the PDF: the outer ones (the shadow the drawing carries, glow, reflection) drawn under the shape from
// the realm's raster of them (the PDF has no blur), written once however many slides show the same; inner shadows,
// soft edges and outer effects without a raster counted as content the pages lack.

// Children of a:effectLst in schema order (ECMA-376 Part 1 §20.1.8.26): glow, innerShdw, outerShdw, softEdge.

const EMU = 9525
const SHADOW =
	'<a:outerShdw blurRad="50800" dist="38100" dir="2700000" algn="tl" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw>'
const GLOW = '<a:glow rad="63500"><a:srgbClr val="FFC000"/></a:glow>'
const INNER = '<a:innerShdw blurRad="63500" dist="50800" dir="13500000"><a:srgbClr val="000000"/></a:innerShdw>'
const SOFT = '<a:softEdge rad="31750"/>'

function shape(effects: string, x = 200): string {
	return sp(
		4,
		"Rectangle 3",
		undefined,
		`${xfrm(x * EMU, 150 * EMU, 300 * EMU, 200 * EMU)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
			`<a:solidFill><a:srgbClr val="4472C4"/></a:solidFill><a:effectLst>${effects}</a:effectLst>`
	)
}

function deck(effects: string, slides = 1, x = 200): Uint8Array {
	return buildPptx({
		sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
		slides: Array.from({ length: slides }, () => ({ shapes: shape(effects, x) }))
	})
}

// A group (ECMA-376 Part 1 §19.3.1.22 grpSp): a panel, then a member with a glow that falls on it.
function groupDeck(): Uint8Array {
	const member = (id: number, x: number, y: number, cx: number, cy: number, color: string, effects: string): string =>
		sp(
			id,
			`Member ${String(id)}`,
			undefined,
			`${xfrm(x * EMU, y * EMU, cx * EMU, cy * EMU)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
				`<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>${effects === "" ? "" : `<a:effectLst>${effects}</a:effectLst>`}`
		)
	const group =
		'<p:grpSp><p:nvGrpSpPr><p:cNvPr id="10" name="Group 9"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm>' +
		`<a:off x="${String(100 * EMU)}" y="${String(100 * EMU)}"/><a:ext cx="${String(400 * EMU)}" cy="${String(250 * EMU)}"/>` +
		`<a:chOff x="${String(100 * EMU)}" y="${String(100 * EMU)}"/><a:chExt cx="${String(400 * EMU)}" cy="${String(250 * EMU)}"/>` +
		`</a:xfrm></p:grpSpPr>${member(11, 100, 100, 400, 250, "D9D9D9", "")}${member(12, 200, 150, 150, 100, "4472C4", GLOW)}</p:grpSp>`

	return buildPptx({ sldSz: '<p:sldSz cx="9144000" cy="5143500"/>', slides: [{ shapes: group }] })
}

const GROUP_XFRM =
	`<a:xfrm><a:off x="${String(100 * EMU)}" y="${String(100 * EMU)}"/><a:ext cx="${String(400 * EMU)}" cy="${String(250 * EMU)}"/>` +
	`<a:chOff x="${String(100 * EMU)}" y="${String(100 * EMU)}"/><a:chExt cx="${String(400 * EMU)}" cy="${String(250 * EMU)}"/></a:xfrm>`

function grpSp(id: number, effects: string, members: string): string {
	return (
		`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(id)}" name="Group ${String(id)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
		`<p:grpSpPr>${GROUP_XFRM}${effects === "" ? "" : `<a:effectLst>${effects}</a:effectLst>`}</p:grpSpPr>${members}</p:grpSp>`
	)
}

// A rectangle holding text: the slide's layers are cut after its text.
function textBox(id: number, x: number, color: string): string {
	return sp(
		id,
		`Box ${String(id)}`,
		undefined,
		`${xfrm(x * EMU, 150 * EMU, 100 * EMU, 100 * EMU)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
			`<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`,
		body(para(`Box ${String(id)}`))
	)
}

// Groups of text boxes: one with a glow of its own (`outer`), or a plain box then a member group with the glow.
function textGroupDeck(outer: boolean): Uint8Array {
	const shapes = outer
		? grpSp(10, GLOW, textBox(11, 120, "C00000") + textBox(12, 300, "00B050"))
		: grpSp(10, "", textBox(11, 120, "D9D9D9") + grpSp(13, GLOW, textBox(14, 250, "C00000") + textBox(15, 380, "00B050")))

	return buildPptx({ sldSz: '<p:sldSz cx="9144000" cy="5143500"/>', slides: [{ shapes }] })
}

// An empty slide under a handout or notes master that holds a glowing group of text boxes.
function masterGroupDeck(kind: "handout" | "notes"): Uint8Array {
	const part = `ppt/${kind}Masters/${kind}Master1.xml`
	const group = grpSp(10, GLOW, textBox(11, 120, "C00000") + textBox(12, 300, "00B050"))

	return buildPptx({
		slides: [{ shapes: "" }],
		presentationRels: [["rId4", `${kind}Master`, `${kind}Masters/${kind}Master1.xml`]],
		presentation: `<p:${kind}MasterIdLst><p:${kind}MasterId r:id="rId4"/></p:${kind}MasterIdLst>`,
		parts: {
			[part]: {
				data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:${kind}Master ${NS}>${tree(group)}<p:clrMap ${COLOR_MAP}/></p:${kind}Master>`,
				type: `application/vnd.openxmlformats-officedocument.presentationml.${kind}Master+xml`
			},
			[part.replace("Masters/", "Masters/_rels/").concat(".rels")]: {
				data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>'
			}
		}
	})
}

// The deck's notes pages as a PDF.
async function notesPdf(bytes: Uint8Array, canvas: RealmCanvas): Promise<Uint8Array> {
	const reader = jobSession(await openDeck(bytes))
	const chunks: Uint8Array[] = []

	installJobsRealm({ assets: pdfAssets, lang: "en-GB", canvas })

	try {
		const outcome = await pdfJob.run(
			{ layout: "notes", includeHidden: true, protect: false, deterministic: true },
			{
				session: reader.session,
				output: {
					write: chunk => {
						chunks.push(chunk)

						return Promise.resolve()
					},
					close: () => Promise.resolve()
				},
				signal: { aborted: false, onAbort: () => undefined },
				progress: () => undefined
			}
		)

		expect(outcome.kind).toBe("done")
	} finally {
		reader.close()
		installJobsRealm(undefined)
	}

	return new Uint8Array(Buffer.concat(chunks))
}

// A one-cell table (a graphic frame a group holds is drawn on layers of its own).
const TABLE =
	'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="20" name="Table 20"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
	`<p:xfrm><a:off x="${String(120 * EMU)}" y="${String(150 * EMU)}"/><a:ext cx="${String(200 * EMU)}" cy="${String(100 * EMU)}"/></p:xfrm>` +
	'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">' +
	`<a:tbl><a:tblGrid><a:gridCol w="${String(200 * EMU)}"/></a:tblGrid><a:tr h="${String(100 * EMU)}"><a:tc><a:txBody><a:bodyPr/><a:p/></a:txBody>` +
	'<a:tcPr><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill></a:tcPr></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>'

const BOX_FILLS = new Set(["#c00000ff", "#00b050ff", "#d9d9d9ff"])

// The boxes' fills a canvas paints, in order: "glow:<fill>" for a copy casting the glow, the fill for one painted plainly.
function fillOrder(ctx: RecordingCanvas): string[] {
	return ctx
		.ops("fill")
		.filter(call => BOX_FILLS.has(String(call.fill)))
		.map(call => (call.shadow[0].startsWith("#ffc000") && call.shadow[1] > 0 ? `glow:${String(call.fill)}` : String(call.fill)))
}

// The boxes' fills (as fillOrder) and their texts ("text", once per run of glyphs), in the order a canvas paints them.
function paintOrder(ctx: RecordingCanvas): string[] {
	const out: string[] = []

	for (const call of ctx.calls) {
		if (call.op === "fillText") {
			if (out[out.length - 1] !== "text") out.push("text")
		} else if (call.op === "fill" && BOX_FILLS.has(String(call.fill))) {
			out.push(call.shadow[0].startsWith("#ffc000") && call.shadow[1] > 0 ? `glow:${String(call.fill)}` : String(call.fill))
		}
	}

	return out
}

// Whether the PDF's first page draws a path after its first text: a text stacked under a later member.
async function textUnderLaterPath(bytes: Uint8Array): Promise<boolean> {
	const operators = await (await (await openPdf(bytes)).getPage(1)).getOperatorList()
	const text = operators.fnArray.indexOf(pdfjs.OPS.showText)

	return text >= 0 && operators.fnArray.lastIndexOf(pdfjs.OPS.constructPath) > text
}

// A realm canvas whose contexts record what is drawn and read back half-transparent grey.
function recordingRealm(): { readonly canvas: RealmCanvas; readonly made: RecordingCanvas[] } {
	const made: RecordingCanvas[] = []
	const canvas: RealmCanvas = {
		canvas: (width, height) => {
			const context = new RecordingCanvas(width, height)

			context.pixels.fill(128)
			made.push(context)

			return {
				width,
				height,
				close: () => undefined,
				getContext: () => context,
				transferToImageBitmap: () => ({ width, height, close: () => undefined })
			} as never
		},
		decode: () => Promise.resolve(undefined),
		copy: () => Promise.resolve(undefined),
		fontsReady: () => Promise.resolve()
	}

	return { canvas, made }
}

// The shape fills of a deck's first slide that cast a shadow on a canvas: its colour and x offset, where the shape is
// drawn (px from the left) and whether it is mirrored.
async function canvasCasts(bytes: Uint8Array): Promise<{ color: string; dx: number; at: number; mirrored: boolean }[]> {
	const context = await openDeck(bytes)
	const { render } = await exportSlide(context, context.session.deck.slides[0] ?? (0 as never))
	const ctx = new RecordingCanvas(960, 540)

	paintSlideCanvas(ctx as never, render, 1, { image: () => undefined })

	return ctx
		.ops("fill")
		.filter(call => call.fill === "#4472c4ff" && call.shadow[0] !== "rgba(0, 0, 0, 0)")
		.map(call => ({ color: call.shadow[0], dx: call.shadow[2], at: call.transform[4] ?? 0, mirrored: (call.transform[3] ?? 1) < 0 }))
}

async function imagesOn(bytes: Uint8Array, page: number): Promise<number> {
	const operators = await (await (await openPdf(bytes)).getPage(page)).getOperatorList()

	return operators.fnArray.filter(fn => fn === pdfjs.OPS.paintImageXObject).length
}

// A group as one drawing: a panel, then a member whose shadow falls on it.
function panelAndMember(): ReturnType<typeof drawingDataOf> {
	const list = new DrawingList()
	const shadow: ElementEffects = {
		effects: [{ kind: "outerShadow", color: rgba("000000"), blur: 4, dx: 6, dy: 6, sx: 1, sy: 1 }],
		parent: -1,
		x: 40,
		y: 40,
		width: 100,
		height: 60
	}

	list.width = 300
	list.height = 200
	list.addElementEffects(shadow)

	const fill = list.paint({ kind: "solid", color: rgba("336699") })

	for (const [x, y, width, height, scope] of [
		[0, 0, 300, 200, -1],
		[40, 40, 100, 60, 0]
	] as const) {
		const command = list.commandCount
		const coord = list.coordCount

		list.moveTo(x, y)
		list.lineTo(x + width, y)
		list.lineTo(x + width, y + height)
		list.lineTo(x, y + height)
		list.close()
		list.effectScope = scope
		list.addItem(ItemKind.PATH, IDENTITY, x, y, width, height, command, coord, fill, -1, -1, -1, 0, 0)
	}

	return drawingDataOf(list)
}

beforeAll(() => {
	installTestRealm()
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("presentation PDF shape effects", () => {
	it("counts every shape effect as left out when the realm cannot draw them", { timeout: 60_000 }, async () => {
		const { bytes, outcome } = await deckPdf(await openDeck(deck(GLOW + INNER + SHADOW + SOFT)))

		expect(await imagesOn(bytes, 1)).toBe(0)
		expect(outcome.pdf?.refused).toEqual([["untranslated", 4]])
	})

	it("draws the outer shadow and glow from the realm's raster, under the shape", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()
		const { bytes, outcome } = await deckPdf(await openDeck(deck(GLOW + INNER + SHADOW + SOFT)), { canvas: realm.canvas })

		expect(await imagesOn(bytes, 1)).toBe(1)
		// The inner shadow and the soft edge are still left out.
		expect(outcome.pdf?.refused).toEqual([["untranslated", 2]])

		const raster = realm.made[0]

		// The shape's box (300 x 200 px) grown by the shadow and glow, 2 pixels per px.
		expect(raster?.width ?? 0).toBeGreaterThan(600)
		expect(raster?.height ?? 0).toBeGreaterThan(400)
		// Copies drawn off the raster cast the shadow and the glow onto it; the shape itself is not on it.
		const cast = raster?.calls.filter(call => call.op === "fill" && call.shadow[1] > 0) ?? []

		expect(cast.length).toBe(2)
		expect(raster?.calls.some(call => call.op === "getImageData")).toBe(true)
	})

	it("writes the same effects of many slides once", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()
		const { bytes } = await deckPdf(await openDeck(deck(SHADOW, 3)), { canvas: realm.canvas })

		// Drawn once for the export: the same art on every slide.
		expect(realm.made).toHaveLength(1)

		for (const page of [1, 2, 3]) expect(await imagesOn(bytes, page)).toBe(1)

		// One raster and its soft mask.
		expect(new TextDecoder("latin1").decode(bytes).match(/\/Subtype\s*\/Image/gu)).toHaveLength(2)
	})

	it("paints the glow under the drawing's own shadow, as the slide on screen does", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()

		await deckPdf(await openDeck(deck(GLOW + SHADOW)), { canvas: realm.canvas })

		const cast = realm.made[0]?.calls.filter(call => call.op === "fill" && call.shadow[1] > 0) ?? []
		const glow = cast.findIndex(call => !call.shadow[0].startsWith("#000000"))
		const shadow = cast.findIndex(call => call.shadow[0].startsWith("#000000"))

		expect(glow).toBeGreaterThanOrEqual(0)
		expect(shadow).toBeGreaterThan(glow)
	})

	it("casts the glow under the drawing's own shadow on the canvas too", async () => {
		const casts = await canvasCasts(deck(GLOW + SHADOW))
		const [glow, own] = casts

		expect(casts).toHaveLength(2)
		// The glow from a copy far off to the left, its shadow offset back by as much; then the shape under its own shadow.
		expect(glow?.color).toBe("#ffc000ff")
		expect(glow?.at).toBeLessThan(-1000)
		expect((glow?.at ?? 0) + (glow?.dx ?? 0)).toBeCloseTo(own?.at ?? Number.NaN, 6)
		expect(own?.color).toBe("#00000066")
	})

	it("mirrors a reflected shape with its own shadow on the canvas, as on screen", async () => {
		const reflection = '<a:reflection stA="50000" endA="0" endPos="60000" dist="0" dir="5400000" sy="-100000"/>'
		const casts = await canvasCasts(deck(SHADOW + reflection))

		expect(casts.map(cast => [cast.color, cast.mirrored])).toEqual([
			["#00000066", true],
			["#00000066", false]
		])
	})

	it("casts a group's glow from a member that has a shadow of its own on the canvas", async () => {
		const member = shape(SHADOW)
		const casts = await canvasCasts(
			buildPptx({ sldSz: '<p:sldSz cx="9144000" cy="5143500"/>', slides: [{ shapes: grpSp(10, GLOW, member) }] })
		)
		const glow = casts.findIndex(cast => cast.color === "#ffc000ff")

		expect(glow).toBeGreaterThanOrEqual(0)
		expect(casts[glow]?.at).toBeLessThan(-1000)
		expect(casts.slice(glow + 1).some(cast => cast.color === "#00000066" && cast.at > 0)).toBe(true)
	})

	it("draws nothing and counts nothing for effects wholly off the slide", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()
		const { bytes, outcome } = await deckPdf(await openDeck(deck(GLOW + SHADOW, 1, -2000)), { canvas: realm.canvas })

		expect(realm.made).toHaveLength(0)
		expect(await imagesOn(bytes, 1)).toBe(0)
		expect(outcome.pdf?.refused ?? []).toEqual([])
	})

	it("places a grouped member's shadow over the panel drawn before it", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()
		const drawing = panelAndMember()
		const { bytes, outcome } = await deckPdf(await openDeck(deck("")), {
			canvas: realm.canvas,
			exported: slides =>
				slides.map(slide => ({
					...slide,
					render: {
						...slide.render,
						layers: slide.render.layers.map(layer =>
							layer.shape.slide === slide.render.ref && layer.shape.id === 4 ? { ...layer, drawing } : layer
						)
					}
				}))
		})
		const operators = await (await (await openPdf(bytes)).getPage(1)).getOperatorList()
		const image = operators.fnArray.indexOf(pdfjs.OPS.paintImageXObject)
		const paths = (from: number, to: number): number =>
			operators.fnArray.slice(from, to).filter(fn => fn === pdfjs.OPS.constructPath).length

		// One raster, of the member's shadow alone: nothing opens under the panel.
		expect(realm.made).toHaveLength(1)
		expect(image).toBeGreaterThanOrEqual(0)
		// The panel's vectors under it, the member's over it.
		expect(paths(0, image)).toBeGreaterThanOrEqual(1)
		expect(paths(image, operators.fnArray.length)).toBe(1)
		expect(outcome.pdf?.refused ?? []).toEqual([])
	})

	it.each(["handout", "notes"] as const)("draws a %s master's glowing group once, over its glow", { timeout: 60_000 }, async kind => {
		const { canvas } = recordingRealm()
		const deckBytes = masterGroupDeck(kind)
		const bytes =
			kind === "notes"
				? await notesPdf(deckBytes, canvas)
				: (await deckPdf(await openDeck(deckBytes), { layout: "handouts", perPage: 1, canvas })).bytes
		const marks = (await pagePaintOrder(await openPdf(bytes), 1)).filter(
			mark => mark === "image" || mark === "fill #c00000" || mark === "fill #00b050"
		)

		expect(marks).toEqual(["image", "fill #c00000", "fill #00b050"])
	})

	it("draws nothing and counts nothing for a shape without effects", { timeout: 60_000 }, async () => {
		const realm = recordingRealm()
		const { bytes, outcome } = await deckPdf(await openDeck(deck("")), { canvas: realm.canvas })

		expect(realm.made).toHaveLength(0)
		expect(await imagesOn(bytes, 1)).toBe(0)
		expect(outcome.pdf?.refused ?? []).toEqual([])
	})

	it(
		"draws a grouped member's glow from a .pptx on the canvas and in the PDF, over the panel before it",
		{ timeout: 60_000 },
		async () => {
			const context = await openDeck(groupDeck())
			const ref = context.session.deck.slides[0] ?? (0 as never)
			const { render } = await exportSlide(context, ref)
			const ctx = new RecordingCanvas(960, 540)

			paintSlideCanvas(ctx as never, render, 1, { image: () => undefined })

			const fills = ctx.ops("fill")
			const glow = fills.findIndex(call => call.shadow[0].startsWith("#ffc000") && call.shadow[1] > 0)

			// The glow is cast after the panel is drawn and before the member.
			expect(glow).toBeGreaterThan(0)
			expect(fills.slice(glow + 1).some(call => call.fill === "#4472c4ff")).toBe(true)
			expect(fills.slice(0, glow).some(call => call.fill === "#d9d9d9ff")).toBe(true)

			const realm = recordingRealm()
			const { bytes, outcome } = await deckPdf(context, { canvas: realm.canvas })
			const operators = await (await (await openPdf(bytes)).getPage(1)).getOperatorList()
			const image = operators.fnArray.indexOf(pdfjs.OPS.paintImageXObject)
			const paths = (from: number, to: number): number =>
				operators.fnArray.slice(from, to).filter(fn => fn === pdfjs.OPS.constructPath).length

			// One raster, of the member's glow: the panel's vectors under it, the member's over it.
			expect(realm.made).toHaveLength(1)
			expect(realm.made[0]?.calls.some(call => call.op === "fill" && call.shadow[0].startsWith("#ffc000"))).toBe(true)
			expect(paths(0, image)).toBeGreaterThanOrEqual(1)
			expect(paths(image, operators.fnArray.length)).toBeGreaterThanOrEqual(1)
			expect(outcome.pdf?.refused ?? []).toEqual([])
		}
	)

	it(
		"casts a group's glow once from all its text boxes under them, each text under the box after it, on the canvas and in the PDF",
		{ timeout: 60_000 },
		async () => {
			const context = await openDeck(textGroupDeck(true))
			const ref = context.session.deck.slides[0] ?? (0 as never)
			const { render } = await exportSlide(context, ref)
			const own = render.layers.filter(layer => layer.shape.slide === render.ref)
			const ctx = new RecordingCanvas(960, 540)

			// The glow on a layer of its own, cast from both boxes; each box's drawing and text in its own place after it.
			expect(
				own.map(layer => [layer.shape.id, layer.effectsOnly === true, layer.effects?.length ?? 0, layer.text === undefined])
			).toEqual([
				[10, true, 0, true],
				[11, false, 0, false],
				[12, false, 0, false]
			])
			expect(own[0]?.drawing.itemCount).toBe((own[1]?.drawing.itemCount ?? 0) + (own[2]?.drawing.itemCount ?? 0))
			paintSlideCanvas(ctx as never, render, 1, { image: () => undefined })
			expect(paintOrder(ctx)).toEqual(["glow:#c00000ff", "glow:#00b050ff", "#c00000ff", "text", "#00b050ff", "text"])

			const realm = recordingRealm()
			const { bytes, outcome } = await deckPdf(context, { canvas: realm.canvas })

			expect(realm.made).toHaveLength(1)
			expect(fillOrder(realm.made[0] ?? (0 as never))).toEqual(["glow:#c00000ff", "glow:#00b050ff"])
			expect(await imagesOn(bytes, 1)).toBe(1)
			expect(await textUnderLaterPath(bytes)).toBe(true)
			expect(outcome.pdf?.refused ?? []).toEqual([])
		}
	)

	it(
		"casts a member group's glow once from all its text boxes, over the box before it, each text in its place",
		{ timeout: 60_000 },
		async () => {
			const context = await openDeck(textGroupDeck(false))
			const ref = context.session.deck.slides[0] ?? (0 as never)
			const { render } = await exportSlide(context, ref)
			const own = render.layers.filter(layer => layer.shape.slide === render.ref)
			// Per layer, the runs whose element casts anything.
			const runs = own.map(layer =>
				paintedEffectRuns(layer.drawing)
					.filter(run => (layer.drawing.elementEffects?.[run.entry]?.effects.length ?? 0) > 0)
					.map(run => [run.start, run.end])
			)

			// The plain box's text, then the member group's glow on a layer of its own over both its boxes, then their texts.
			expect(own.map(layer => [layer.shape.id, layer.effectsOnly === true, layer.text === undefined])).toEqual([
				[11, false, false],
				[10, true, true],
				[14, false, false],
				[15, false, false]
			])
			expect(runs).toEqual([[], [[0, own[1]?.drawing.itemCount]], [], []])

			const ctx = new RecordingCanvas(960, 540)

			paintSlideCanvas(ctx as never, render, 1, { image: () => undefined })
			expect(paintOrder(ctx)).toEqual([
				"#d9d9d9ff",
				"text",
				"glow:#c00000ff",
				"glow:#00b050ff",
				"#c00000ff",
				"text",
				"#00b050ff",
				"text"
			])
		}
	)

	it("keeps a table in a glowing group under the member after it, the glow under all three", { timeout: 60_000 }, async () => {
		const over = sp(
			12,
			"Over",
			undefined,
			`${xfrm(200 * EMU, 180 * EMU, 100 * EMU, 60 * EMU)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="C00000"/></a:solidFill>`
		)
		const context = await openDeck(
			buildPptx({
				sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
				slides: [
					{
						shapes: grpSp(
							10,
							GLOW,
							sp(
								13,
								"First",
								undefined,
								`${xfrm(100 * EMU, 100 * EMU, 50 * EMU, 50 * EMU)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="00B050"/></a:solidFill>`
							) +
								TABLE +
								over
						)
					}
				]
			})
		)
		const ref = context.session.deck.slides[0] ?? (0 as never)
		const { render } = await exportSlide(context, ref)
		const own = render.layers.filter(layer => layer.shape.slide === render.ref)
		const cast = own.findIndex(layer => layer.effectsOnly === true)
		const frame = own.findIndex(layer => layer.role === "table")
		const after = own.findIndex(layer => layer.shape.id === 12)

		// The glow first, the first member, the table, then the member over it.
		expect(cast).toBe(0)
		expect(frame).toBeGreaterThan(cast)
		expect(after).toBeGreaterThan(frame)

		const ctx = new RecordingCanvas(960, 540)

		// The glow is cast from the table too, in its place among the members.
		paintSlideCanvas(ctx as never, render, 1, { image: () => undefined })
		expect(fillOrder(ctx)).toEqual(["glow:#00b050ff", "glow:#d9d9d9ff", "glow:#c00000ff", "#00b050ff", "#d9d9d9ff", "#c00000ff"])

		const realm = recordingRealm()
		const { outcome } = await deckPdf(context, { canvas: realm.canvas })

		expect(realm.made).toHaveLength(1)
		expect(fillOrder(realm.made[0] ?? (0 as never))).toEqual(["glow:#00b050ff", "glow:#d9d9d9ff", "glow:#c00000ff"])
		expect(outcome.pdf?.refused ?? []).toEqual([])
	})

	it("casts a member group's glow from the table it holds, under the table", { timeout: 60_000 }, async () => {
		const context = await openDeck(
			buildPptx({
				sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
				slides: [{ shapes: grpSp(10, "", textBox(13, 300, "C00000") + grpSp(14, GLOW, TABLE)) }]
			})
		)
		const ref = context.session.deck.slides[0] ?? (0 as never)
		const { render } = await exportSlide(context, ref)
		const own = render.layers.filter(layer => layer.shape.slide === render.ref)

		expect(own.map(layer => [layer.role, layer.effectsOnly === true])).toEqual([
			["shape", false],
			["group", true],
			["table", false]
		])

		const ctx = new RecordingCanvas(960, 540)

		paintSlideCanvas(ctx as never, render, 1, { image: () => undefined })
		expect(paintOrder(ctx)).toEqual(["#c00000ff", "text", "glow:#d9d9d9ff", "#d9d9d9ff"])
	})

	it("softens every member of a group whose only effect is a soft edge, a table among them", { timeout: 60_000 }, async () => {
		const context = await openDeck(
			buildPptx({
				sldSz: '<p:sldSz cx="9144000" cy="5143500"/>',
				slides: [{ shapes: grpSp(10, SOFT, textBox(11, 120, "C00000") + TABLE + textBox(12, 300, "00B050")) }]
			})
		)
		const ref = context.session.deck.slides[0] ?? (0 as never)
		const { render } = await exportSlide(context, ref)
		const own = render.layers.filter(layer => layer.shape.slide === render.ref && layer.drawing.itemCount > 0)

		// No cast (nothing outer), every piece softened: the text boxes' and the table's.
		expect(own.map(layer => [layer.role, layer.effectsOnly === true, layer.effects?.map(effect => effect.kind)])).toEqual([
			["shape", false, ["softEdge"]],
			["table", false, ["softEdge"]],
			["shape", false, ["softEdge"]]
		])
	})
})
