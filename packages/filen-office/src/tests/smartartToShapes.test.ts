import { describe, expect, it } from "vitest"
import { smartArtTextBody, smartArtTextsOf, smartArtToShapesOp, smartArtToTextOp, textToSmartArtOp } from "../core/presentation"
import type { TextBody } from "../core/presentation/model"
import { diagramShapesMarkup, type DiagramShapesOptions } from "../core/smartart/toShapes"
import { encodeUtf8, parseXml, type XmlDocument } from "../core/xml/index"

// Convert to Shapes (a diagram's drawing as one group of PresentationML shapes), Convert to Text and Convert to
// SmartArt (the ops each makes).

const DSP = "http://schemas.microsoft.com/office/drawing/2008/diagram"
const A = "http://schemas.openxmlformats.org/drawingml/2006/main"
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

function drawing(shapes: string): XmlDocument {
	return parseXml(
		encodeUtf8(
			`<dsp:drawing xmlns:dsp="${DSP}" xmlns:a="${A}" xmlns:r="${R}"><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>${shapes}</dsp:spTree></dsp:drawing>`
		)
	)
}

function shape(options: { box: string; geometry?: string; fill?: string; text?: string; txXfrm?: string }): string {
	return (
		`<dsp:sp modelId="{1}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr><dsp:spPr>${options.box}` +
		`${options.geometry ?? '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'}${options.fill ?? '<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>'}</dsp:spPr>` +
		'<dsp:style><a:lnRef idx="2"><a:scrgbClr r="0" g="0" b="0"/></a:lnRef><a:fillRef idx="1"><a:scrgbClr r="0" g="0" b="0"/></a:fillRef><a:effectRef idx="0"><a:scrgbClr r="0" g="0" b="0"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></dsp:style>' +
		(options.text === undefined
			? ""
			: `<dsp:txBody><a:bodyPr spcFirstLastPara="0" lIns="0" tIns="0" rIns="0" bIns="0" anchor="ctr"/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>${options.text}</a:t></a:r></a:p></dsp:txBody>`) +
		(options.txXfrm ?? "") +
		"</dsp:sp>"
	)
}

const box = (x: number, y: number, cx: number, cy: number, rot = 0): string =>
	`<a:xfrm${rot === 0 ? "" : ` rot="${String(rot)}"`}><a:off x="${String(x)}" y="${String(y)}"/><a:ext cx="${String(cx)}" cy="${String(cy)}"/></a:xfrm>`
const txXfrm = (x: number, y: number, cx: number, cy: number, rot = 0): string =>
	`<dsp:txXfrm${rot === 0 ? "" : ` rot="${String(rot)}"`}><a:off x="${String(x)}" y="${String(y)}"/><a:ext cx="${String(cx)}" cy="${String(cy)}"/></dsp:txXfrm>`

const OPTIONS: DiagramShapesOptions = {
	frame: { x: 100_000, y: 900_000, cx: 6_000_000, cy: 3_000_000 },
	groupName: "Group 7",
	shapeName: n => `Shape ${String(n)}`,
	relationship: id => (id === "rId1" ? "rIdShape1" : undefined)
}

function group(markup: string | undefined): { document: XmlDocument; xml: string } {
	if (markup === undefined) throw new Error("no group")

	return { document: parseXml(encodeUtf8(markup)), xml: markup }
}

describe("Convert to Shapes", () => {
	it("makes one group in the frame's place whose child space is the frame's extent", () => {
		const { document, xml } = group(diagramShapesMarkup(drawing(shape({ box: box(0, 0, 1_000_000, 500_000), text: "One" })), OPTIONS))
		const root = document.documentElement()

		expect(document.localName(root)).toBe("grpSp")
		expect(xml).toContain('<p:cNvPr id="1" name="Group 7"/>')
		expect(xml).toContain(
			'<a:xfrm><a:off x="100000" y="900000"/><a:ext cx="6000000" cy="3000000"/><a:chOff x="0" y="0"/><a:chExt cx="6000000" cy="3000000"/></a:xfrm>'
		)
		// The shape keeps its box, geometry, fill, style and text; no dsp markup is left.
		expect(xml).toContain('<p:sp><p:nvSpPr><p:cNvPr id="2" name="Shape 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>')
		expect(xml).toContain('<a:off x="0" y="0"/><a:ext cx="1000000" cy="500000"/>')
		expect(xml).toContain('<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>')
		expect(xml).toContain('<p:style><a:lnRef idx="2">')
		expect(xml).toContain("<a:t>One</a:t>")
		expect(xml).not.toContain("dsp")
	})

	it("keeps text whose box lies in the shape's text rectangle, taking the difference into its insets", () => {
		const { xml } = group(
			diagramShapesMarkup(
				drawing(shape({ box: box(0, 0, 1_000_000, 500_000), text: "One", txXfrm: txXfrm(10_000, 20_000, 980_000, 460_000) })),
				OPTIONS
			)
		)

		expect(xml.match(/<p:sp>/gu)).toHaveLength(1)
		expect(xml).toMatch(/<a:bodyPr spcFirstLastPara="0" anchor="ctr" lIns="10000" tIns="20000" rIns="10000" bIns="20000"\/>/u)
	})

	it("puts text drawn outside its shape into a text box of its own, turned as it is drawn", () => {
		const { xml } = group(
			diagramShapesMarkup(
				drawing(
					shape({
						box: box(0, 0, 1_000_000, 500_000, 5_400_000),
						text: "Below",
						txXfrm: txXfrm(0, 600_000, 1_000_000, 300_000, -5_400_000)
					})
				),
				OPTIONS
			)
		)

		expect(xml.match(/<p:sp>/gu)).toHaveLength(2)
		// The shape first, without text; then the text box (no turn left: the text is upright).
		expect(xml.indexOf("<p:txBody>")).toBeGreaterThan(xml.indexOf('name="Shape 2"'))
		expect(xml).toContain('<p:cNvPr id="3" name="Shape 2"/><p:cNvSpPr txBox="1"/>')
		expect(xml).toContain(
			'<a:xfrm><a:off x="0" y="600000"/><a:ext cx="1000000" cy="300000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln><a:effectLst/>'
		)
	})

	it("keeps a body without content on its shape, whatever box it is drawn in", () => {
		const convert = (paragraph: string): string =>
			group(
				diagramShapesMarkup(
					drawing(
						shape({
							box: box(0, 0, 1_000_000, 500_000, 5_400_000),
							text: "",
							txXfrm: txXfrm(0, 600_000, 1_000_000, 300_000, -5_400_000)
						}).replace(/<a:p>.*<\/a:p>/u, paragraph) + shape({ box: box(0, 0, 100, 100), text: "Next" })
					),
					OPTIONS
				)
			).xml
		const empty = '<a:p><a:pPr algn="ctr"/><a:endParaRPr lang="en-US" sz="1400"/></a:p>'
		const xml = convert(empty)

		expect(xml.match(/<p:sp>/gu)).toHaveLength(2)
		expect(xml).not.toContain("txBox")
		expect(xml).toContain(`<a:lstStyle/>${empty}</p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Shape 2"/>`)

		// Content that is no run keeps its own box.
		for (const content of ["<a:br/>", '<a:fld id="{1}" type="slidenum"/>', "<a14:m/>", "<mc:AlternateContent/>"])
			expect(
				convert(
					`${empty}<a:p xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">${content}</a:p>`
				).match(/ txBox="1"/gu)
			).toHaveLength(1)
	})

	it("maps a picture fill's relationship and leaves out one that maps to nothing", () => {
		const { xml } = group(
			diagramShapesMarkup(
				drawing(
					shape({
						box: box(0, 0, 100, 100),
						fill: '<a:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>'
					}) + shape({ box: box(200, 0, 100, 100), fill: '<a:blipFill><a:blip r:embed="rId9"/></a:blipFill>' })
				),
				OPTIONS
			)
		)

		expect(xml).toContain('<a:blip r:embed="rIdShape1"/>')
		expect(xml).not.toContain("rId9")
		expect(xml).toContain("<a:blip/>")
	})

	it("puts the diagram's background and outline first, a rectangle over the frame, its picture mapped as the data part's", () => {
		const data = (bg: string, whole: string): XmlDocument =>
			parseXml(
				encodeUtf8(
					`<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="${A}" xmlns:r="${R}"><dgm:ptLst/><dgm:cxnLst/><dgm:bg>${bg}</dgm:bg><dgm:whole>${whole}</dgm:whole></dgm:dataModel>`
				)
			)
		const options = (document: XmlDocument): DiagramShapesOptions => ({
			...OPTIONS,
			backdrop: { data: document, relationship: id => (id === "rId1" ? "rIdShape2" : undefined) }
		})
		const one = drawing(shape({ box: box(0, 0, 100, 100), text: "One" }))
		const { xml } = group(
			diagramShapesMarkup(
				one,
				options(
					data(
						'<a:blipFill><a:blip r:embed="rId1"/></a:blipFill>',
						'<a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>'
					)
				)
			)
		)

		expect(xml).toContain(
			'<p:sp><p:nvSpPr><p:cNvPr id="2" name="Shape 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6000000" cy="3000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
				'<a:blipFill><a:blip r:embed="rIdShape2"/></a:blipFill><a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln></p:spPr></p:sp>'
		)
		// The diagram's own shapes follow, numbered after it.
		expect(xml.indexOf('name="Shape 2"')).toBeGreaterThan(xml.indexOf('name="Shape 1"'))
		expect(xml).toContain('<p:cNvPr id="3" name="Shape 2"/>')

		const plain = group(diagramShapesMarkup(one, options(data("<a:noFill/>", "")))).xml

		expect(plain.match(/<p:sp>/gu)).toHaveLength(1)
		expect(plain).toContain('<p:cNvPr id="2" name="Shape 1"/>')

		const filled = group(diagramShapesMarkup(one, options(data('<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>', "")))).xml

		expect(filled).toContain('<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr>')
	})

	it("makes nothing of a drawing without shapes", () => {
		expect(diagramShapesMarkup(drawing(""), OPTIONS)).toBeUndefined()
		expect(diagramShapesMarkup(parseXml(encodeUtf8(`<a:theme xmlns:a="${A}"/>`)), OPTIONS)).toBeUndefined()
	})
})

const SLIDE = 3 as never
const BOX = { x: 10, y: 20, cx: 300, cy: 200, rot: 5_400_000, flipH: true, flipV: false }

describe("Convert to Text and to SmartArt", () => {
	it("writes the outline as bulleted paragraphs, a level's indent its own", () => {
		const body = smartArtTextBody([
			{ level: 1, text: "One" },
			{ level: 2, text: "Two\nlines" }
		])

		expect(body.paragraphs.map(paragraph => paragraph.pPr.lvl)).toEqual([0, 1])
		expect(body.paragraphs[1]?.pPr).toMatchObject({ marL: 285_750 + 457_200, indent: -285_750, bullet: { kind: "char", char: "•" } })
		expect(body.paragraphs[1]?.runs.map(run => run.kind)).toEqual(["r", "br", "r"])
		expect(smartArtTextBody([]).paragraphs).toHaveLength(1)
	})

	it("replaces the diagram by a text box in its place, one step", () => {
		const op = smartArtToTextOp(SLIDE, 4, 1, BOX, [{ level: 1, text: "One" }], "TextBox 3")

		expect(op).toMatchObject({
			family: "batch",
			ops: [
				{ family: "shape", kind: "delete", shapes: [4] },
				{ family: "shape", kind: "insert", index: 1, shape: { id: 4, txBox: true, xfrm: { rot: 0, flipH: false, x: 10 } } }
			]
		})
	})

	it("replaces the diagram by the group pasted under its id, put back at its place", () => {
		const raw = new Uint8Array([1])
		const op = smartArtToShapesOp(SLIDE, 4, 1, { shape: { raw }, relationships: [] })

		expect(op).toEqual({
			family: "batch",
			kind: "batch",
			ops: [
				{ family: "shape", kind: "delete", slide: SLIDE, shapes: [4] },
				{ family: "shape", kind: "paste", slide: SLIDE, shapes: [{ raw }], dx: 0, dy: 0, ids: [4] },
				{ family: "shape", kind: "zOrder", slide: SLIDE, shapes: [4], to: 1 }
			]
		})
	})

	it("takes a text shape's paragraphs with text as nodes, a tab per list level", () => {
		const body: TextBody = {
			bodyPr: {},
			paragraphs: [
				{ pPr: {}, runs: [{ kind: "r", text: "Alpha", rPr: {} }] },
				{
					pPr: { lvl: 1 },
					runs: [
						{ kind: "r", text: "Beta", rPr: {} },
						{ kind: "br", rPr: {} },
						{ kind: "r", text: "more", rPr: {} }
					]
				},
				{ pPr: {}, runs: [] }
			]
		}

		expect(smartArtTextsOf(body)).toEqual(["Alpha", "\tBeta\nmore"])
		expect(smartArtTextsOf(undefined)).toEqual([""])

		const op = textToSmartArtOp(SLIDE, 2, 0, BOX, body, { uniqueId: "urn:x", source: "gallery" }, "Diagram")

		expect(op).toMatchObject({
			ops: [
				{ family: "shape", kind: "delete", shapes: [2] },
				{
					family: "smartart",
					kind: "insert",
					shape: { id: 2, kind: "frame", xfrm: { rot: 0, flipH: false } },
					texts: ["Alpha", "\tBeta\nmore"]
				},
				{ family: "shape", kind: "zOrder", shapes: [2], to: 0 }
			]
		})
	})
})
