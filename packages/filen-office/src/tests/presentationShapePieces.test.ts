import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Action, ShapeNode } from "../core/presentation/model"
import { clickLayers, type SlideLayer, type SlideRender } from "../core/presentation/output"
import { renderSlide } from "../core/presentation/render/slide"
import type { Slicing } from "../core/slicing"
import { installPresentationRealm } from "../dom/presentation/services"
import { slideShapes } from "../react/presentation/edit/selection"
import { openPdf } from "./docxPdfFixtures"
import { NS, SLIDE, THEME, THEME_PART, body, deckOf, renderServices, xfrm } from "./fixtures/presentation/renderDeck"
import { deckPdf, exportSlide, installTestRealm, openDeck } from "./presentationExportFixtures"
import { NS as PPTX_NS, buildPptx, xfrm as xfrmXml } from "./pptxFixtures"

// A shape drawn on several layers (a SmartArt cut at its nodes' texts, a group cut at its members', a table's cells) is
// described and clicked once, and a frame in a group by its own description and link.

const EMU = 9525
const SLICING: Slicing = { pause: () => Promise.resolve(), sliceMs: 8, now: () => 0 }
const DRAWING_PART = "/ppt/diagrams/drawing1.xml"

// Nodes of 40 px side by side; one per text, "" for a node without a text body.
function diagram(texts: readonly string[], ns: string): string {
	const nodes = texts.map((text, k) => {
		const txBody = text === "" ? "" : `<dsp:txBody><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></dsp:txBody>`

		return (
			`<dsp:sp modelId="{${String(k)}}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr><dsp:spPr>` +
			`<a:xfrm><a:off x="${String(k * 50 * EMU)}" y="0"/><a:ext cx="${String(40 * EMU)}" cy="${String(40 * EMU)}"/></a:xfrm>` +
			`<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="4472C4"/></a:solidFill></dsp:spPr>${txBody}</dsp:sp>`
		)
	})

	return (
		`<dsp:drawing ${ns}><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>` +
		`${nodes.join("")}</dsp:spTree></dsp:drawing>`
	)
}

function link(to: string): { readonly click: Action } {
	return { click: { kind: "url", href: `https://${to}` } }
}

function smartart(id: number, extra: Partial<ShapeNode> = {}): ShapeNode {
	return {
		id,
		name: "Diagram",
		hidden: false,
		kind: "frame",
		xfrm: xfrm(0, 0, 200 * EMU, 40 * EMU),
		frame: { kind: "smartart", data: "/d", layout: "", style: "", colors: "", drawing: DRAWING_PART },
		...extra
	} as ShapeNode
}

function table(id: number, extra: Partial<ShapeNode> = {}): ShapeNode {
	return {
		id,
		name: "Table",
		hidden: false,
		kind: "frame",
		xfrm: xfrm(0, 0, 100 * EMU, 20 * EMU),
		frame: {
			kind: "table",
			table: {
				grid: [50 * EMU, 50 * EMU],
				rows: [{ h: 20 * EMU, cells: [{ text: body("a") }, { text: body("b") }] }],
				flags: { firstRow: false, lastRow: false, firstCol: false, lastCol: false, bandRow: false, bandCol: false }
			}
		},
		...extra
	}
}

function member(id: number, text?: string): ShapeNode {
	return {
		id,
		name: `Member ${String(id)}`,
		hidden: false,
		kind: "sp",
		xfrm: xfrm(100 * EMU, 0, 50 * EMU, 20 * EMU),
		props: { fill: { kind: "solid", color: { kind: "srgb", rgb: "336699" } } },
		...(text === undefined ? {} : { text: body(text) })
	}
}

// A shape without a text box, which draws on its group's layer.
function picture(id: number): ShapeNode {
	return { ...member(id), kind: "pic" }
}

function group(children: ShapeNode[], extra: Partial<ShapeNode> = {}): ShapeNode {
	return {
		id: 2,
		name: "Group",
		hidden: false,
		kind: "grpSp",
		xfrm: xfrm(0, 0, 200 * EMU, 40 * EMU, { chX: 0, chY: 0, chCx: 200 * EMU, chCy: 40 * EMU }),
		children,
		...extra
	}
}

async function rendered(shape: ShapeNode, texts: readonly string[] = ["A", "B", "C"]): Promise<SlideRender> {
	const { services } = renderServices({ parts: { [THEME_PART]: THEME, [DRAWING_PART]: diagram(texts, NS) } })

	return renderSlide(deckOf([], [], [shape]), SLIDE, services, SLICING)
}

function linkOf(layer: SlideLayer): string | undefined {
	return layer.actions?.click?.kind === "url" ? layer.actions.click.href : undefined
}

// Per layer: its shape, its description, its link.
function said(render: SlideRender): (string | number | undefined)[][] {
	return render.layers.map(layer => [layer.shape.id, layer.alt, linkOf(layer)])
}

// The targets a click finds, as the viewer, the show and the export place them.
function targets(render: SlideRender): (string | number | undefined)[][] {
	return render.layers
		.flatMap(clickLayers)
		.flatMap(layer => (layer.actions?.click === undefined ? [] : [[layer.shape.id, layer.alt, linkOf(layer)]]))
}

beforeAll(() => {
	installTestRealm()
})

afterAll(() => {
	installPresentationRealm(undefined)
})

describe("a shape drawn on several layers", () => {
	it("a SmartArt is described and linked on one, the first without a node's text when it has one", async () => {
		const shape = smartart(4, { alt: { descr: "Org chart" }, actions: link("chart") })
		const render = await rendered(shape)

		expect(said(render)).toEqual([
			[4, "Org chart", "https://chart"],
			[4, undefined, undefined],
			[4, undefined, undefined]
		])
		// The whole frame, so the click lands anywhere on it.
		expect([render.layers[0]?.drawing.width, render.layers[0]?.drawing.height]).toEqual([200, 40])

		const trailing = await rendered(shape, ["A", "B", ""])

		// A text alternative and the export tell a description where there is no text.
		expect(trailing.layers.map(layer => layer.text === undefined)).toEqual([false, false, true])
		expect(said(trailing).map(([, alt, to]) => [alt, to])).toEqual([
			[undefined, undefined],
			[undefined, undefined],
			["Org chart", "https://chart"]
		])
		// The editor finds its link on whichever layer has it.
		expect(slideShapes(trailing)[0]?.actions).toEqual(link("chart"))
	})

	it("a table's cells repeat neither its description nor its link", async () => {
		expect(said(await rendered(table(5, { alt: { descr: "Sales" }, actions: link("sales") })))).toEqual([
			[5, "Sales", "https://sales"],
			[5, undefined, undefined],
			[5, undefined, undefined]
		])
	})

	it("a group keeps its description and link past a first layer that is a member's or a frame's", async () => {
		const own = { alt: { descr: "Group" }, actions: link("group") }

		const text = await rendered(group([member(3, "One"), picture(4)], own))

		expect(said(text).map(([id, alt]) => [id, alt])).toEqual([
			[3, undefined],
			[2, "Group"]
		])
		expect(slideShapes(text)[0]?.actions).toEqual(link("group"))

		const framed = await rendered(group([table(3, { alt: { descr: "Sales" } }), picture(4)], own))

		expect(said(framed).map(([id, alt]) => [id, alt])).toEqual([
			[3, "Sales"],
			[3, undefined],
			[3, undefined],
			[2, "Group"]
		])

		// Its own drawing before and after a frame.
		const around = await rendered(group([picture(4), table(3, { alt: { descr: "Sales" } }), picture(5)], own))

		expect(said(around).filter(([, alt]) => alt === "Group")).toHaveLength(1)
	})
})

describe("a frame in a group", () => {
	const frames = [
		["smartart", smartart],
		["table", table]
	] as const

	it.each(frames)("%s: has its own description, link and lock on its layers", async (role, frame) => {
		const render = await rendered(
			group([frame(4, { alt: { descr: "Own" }, actions: link("own"), lock: "alternateContent" }), member(6, "Caption")], {
				alt: { descr: "Group" }
			})
		)
		const layers = render.layers.filter(layer => layer.shape.id === 4)

		expect(new Set(layers.map(layer => layer.role))).toEqual(new Set([role]))
		expect(layers.filter(layer => layer.alt !== undefined).map(layer => layer.alt)).toEqual(["Own"])
		expect(layers.every(layer => layer.lock === "alternateContent")).toBe(true)
		expect(targets(render)).toEqual([[4, "Own", "https://own"]])
	})

	it.each(frames)("%s: takes its group's description without one, but not when it is decorative", async (_role, frame) => {
		const alts = async (extra: Partial<ShapeNode>): Promise<(string | undefined)[]> =>
			(await rendered(group([frame(4, extra)], { alt: { descr: "Group" } }))).layers.flatMap(layer =>
				layer.alt === undefined ? [] : [layer.alt]
			)

		expect(await alts({})).toEqual(["Group"])
		expect(await alts({ alt: { decorative: true } })).toEqual([])
	})
})

describe("the export of a linked SmartArt", () => {
	it("has one link over it, named by its description", async () => {
		const frame =
			'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Diagram" descr="Org chart"><a:hlinkClick r:id="rIdLink"/></p:cNvPr><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
			`${xfrmXml(100 * EMU, 100 * EMU, 200 * EMU, 40 * EMU).replaceAll("a:xfrm", "p:xfrm")}<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram">` +
			'<dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="rIdData" r:lo="rIdData" r:qs="rIdData" r:cs="rIdData"/></a:graphicData></a:graphic></p:graphicFrame>'
		const deck = await openDeck(
			buildPptx({
				slides: [
					{
						shapes: frame,
						rels: [
							["rIdLink", "hyperlink", "https://example.com/", "External"],
							["rIdData", "diagramData", "../diagrams/data1.xml"],
							[
								"rIdDrawing",
								"http://schemas.microsoft.com/office/2007/relationships/diagramDrawing",
								"../diagrams/drawing1.xml"
							]
						]
					}
				],
				parts: {
					"ppt/diagrams/data1.xml": {
						data:
							'<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><dgm:ptLst/><dgm:cxnLst/><dgm:extLst>' +
							'<a:ext uri="http://schemas.microsoft.com/office/drawing/2008/diagram"><dsp:dataModelExt xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" relId="rIdDrawing" minVer="http://schemas.openxmlformats.org/drawingml/2006/diagram"/></a:ext></dgm:extLst></dgm:dataModel>',
						type: "application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml"
					},
					"ppt/diagrams/drawing1.xml": {
						data: diagram(
							["Alpha", "Beta", "Gamma"],
							`${PPTX_NS} xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram"`
						),
						type: "application/vnd.ms-office.drawingml.diagramDrawing+xml"
					}
				}
			})
		)
		const ref = deck.session.deck.slides[0]

		if (ref === undefined) throw new Error("fixture")

		// Drawn as three pieces, so three links would lie on each other.
		expect((await exportSlide(deck, ref)).render.layers.filter(layer => layer.role === "smartart")).toHaveLength(3)

		const pdf = await openPdf((await deckPdf(deck)).bytes)
		const links = (await (await pdf.getPage(1)).getAnnotations()) as {
			readonly url?: string
			readonly contentsObj?: { readonly str: string }
		}[]

		expect(links.map(({ url, contentsObj }) => [url, contentsObj?.str])).toEqual([["https://example.com/", "Org chart"]])
	})
})
