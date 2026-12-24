import { NodeSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { placedObjects } from "../core/docx/objects/hits"
import { docxMacroDrawing, type DocxMacroDrawing } from "../core/docx/objects/macroDrawings"
import type { PagedEditor } from "../core/docx/paged/editor"
import type { ObjectHit } from "../core/docx/paged/objects"
import { buildDocx, type SyntheticDocx } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"
import { png } from "./presentationObjectsFixtures"

// What a bound drawing's trigger checks read of it is what the shared DrawingML painter draws: alpha and its modulations,
// gradient stops, pattern colours, a picture's own alpha, theme style references and outlines too thin to see.

const ACTION = "vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document"
const THEME =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="T"><a:themeElements>' +
	'<a:clrScheme name="T"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>' +
	'<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>' +
	'<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>' +
	'<a:fontScheme name="T"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
	'<a:fmtScheme name="T"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:noFill/></a:fillStyleLst>' +
	'<a:lnStyleLst><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
	'<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
	"</a:themeElements></a:theme>"

function anchor(graphic: string, uri: string): string {
	return (
		'<w:p><w:r><w:t xml:space="preserve">One </w:t></w:r><w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="2" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>360000</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		'<wp:extent cx="1440000" cy="720000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapTopAndBottom/>' +
		`<wp:docPr id="2" name="Bound"><a:hlinkClick r:id="" action="${ACTION}"/></wp:docPr>` +
		`<a:graphic><a:graphicData uri="${uri}">${graphic}</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>`
	)
}

const XFRM = '<a:xfrm><a:off x="0" y="0"/><a:ext cx="1440000" cy="720000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'

// A bound shape of `properties` (inside wps:spPr after its geometry) and `style` (wps:style's inner XML).
function shape(properties: string, style = "", text = ""): string {
	return anchor(
		`<wps:wsp><wps:cNvPr id="1" name="Bound"/><wps:cNvSpPr/><wps:spPr>${XFRM}${properties}</wps:spPr>${style === "" ? "" : `<wps:style>${style}</wps:style>`}` +
			`${text === "" ? "" : `<wps:txbx><w:txbxContent>${text}</w:txbxContent></wps:txbx>`}<wps:bodyPr/></wps:wsp>`,
		"http://schemas.microsoft.com/office/word/2010/wordprocessingShape"
	)
}

// The run holding the drawing of `body` (anchor's).
function anchorRun(body: string): string {
	return body.slice(body.lastIndexOf("<w:r>"), body.lastIndexOf("</w:p>"))
}

function picture(blipEffects: string): string {
	return anchor(
		`<pic:pic><pic:nvPicPr><pic:cNvPr id="3" name="Bound"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg">${blipEffects}</a:blip><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
			`<pic:spPr>${XFRM}</pic:spPr></pic:pic>`,
		"http://schemas.openxmlformats.org/drawingml/2006/picture"
	)
}

function spec(body: string): SyntheticDocx {
	return {
		body,
		relationships: [
			{ id: "rIdTheme", type: "theme", target: "theme/theme1.xml" },
			{ id: "rIdImg", type: "image", target: "media/image1.png" }
		],
		parts: [
			{ name: "word/theme/theme1.xml", contentType: "application/vnd.openxmlformats-officedocument.theme+xml", data: THEME },
			{ name: "word/media/image1.png", data: png() }
		]
	}
}

function never(): never {
	throw new Error("not laid out")
}

// The bound drawing as its trigger checks read it, pressed in its middle.
function pressed(editor: PagedEditor): DocxMacroDrawing | undefined {
	for (let y = 0; y < 1100; y += 4)
		for (let x = 0; x < 800; x += 8) {
			const hit = editor.hitObject(0, x, y, 1, kind => kind === "macroDrawing")

			if (hit !== undefined) return docxMacroDrawing(editor, hit, 0.1)
		}

	return undefined
}

async function bound(body: string): Promise<DocxMacroDrawing | undefined> {
	const { editor } = await pagedEditor(buildDocx(spec(body)))

	await settleAll(editor)

	return pressed(editor)
}

describe("a press on a bound drawing", () => {
	it("is taken where a turned one is drawn", async () => {
		const body = shape('<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>')
		const { editor } = await pagedEditor(buildDocx(spec(`<w:p/><w:p/><w:p/><w:p/>${body}`)))
		const press = (x: number, y: number): ObjectHit | undefined => editor.hitObject(0, x, y, 1, kind => kind === "macroDrawing")
		const hit = (x: number, y: number): string | undefined => press(x, y)?.kind
		const placed = placedObjects(editor.page(0) ?? never(), editor.layout.objects)[0]?.box ?? never()
		const x = placed.x + placed.width / 2
		const y = placed.y + placed.height / 2
		const end = placed.width / 2 - 4

		expect([hit(x - end, y), hit(x, y - end), hit(x, y + end)]).toEqual(["macroDrawing", undefined, undefined])

		let pos = -1

		editor.session.state.doc.descendants((node, at) => {
			if (node.type.name === "drawing") pos = at
		})
		editor.dispatch(editor.session.state.tr.setSelection(NodeSelection.create(editor.session.state.doc, pos)))
		expect(await editor.execute({ type: "drawing.rotate", by: 90 })).toBe(true)
		await settleAll(editor)
		expect([hit(x - end, y), hit(x, y - end), hit(x, y + end)]).toEqual([undefined, "macroDrawing", "macroDrawing"])
		expect(press(x, y)?.box?.width).toBeCloseTo(placed.height, 3)
		expect(press(x, y)?.box?.height).toBeCloseTo(placed.width, 3)
	})

	it("is not taken in the empty corners of a turned one's bounds, nor held back by another's", async () => {
		// 151 x 76 px, turned by 45 degrees.
		const fill = '<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>'
		const turned = (body: string): string => body.replace("<a:xfrm>", '<a:xfrm rot="2700000">')
		const at = async (body: string): Promise<(along: number, across: number) => string | undefined> => {
			const { editor } = await pagedEditor(buildDocx(spec(`<w:p/><w:p/><w:p/><w:p/>${body}`)))

			await settleAll(editor)

			const placed = placedObjects(editor.page(0) ?? never(), editor.layout.objects)[0]?.box ?? never()

			return (along, across) =>
				editor.hitObject(
					0,
					placed.x + placed.width / 2 + (along - across) * Math.SQRT1_2,
					placed.y + placed.height / 2 + (along + across) * Math.SQRT1_2,
					1,
					kind => kind === "macroDrawing"
				)?.kind
		}
		const alone = await at(turned(shape(fill)))

		expect([alone(-70, 0), alone(70, 0), alone(0, 30)]).toEqual(["macroDrawing", "macroDrawing", "macroDrawing"])
		expect([alone(0, 50), alone(0, -50)]).toEqual([undefined, undefined])

		// The same shape without a binding, turned, in front of the bound one, which is not turned.
		const front = turned(anchorRun(shape(fill)))
			.replace(/<a:hlinkClick [^>]*\/>/, "")
			.replace('relativeHeight="2"', 'relativeHeight="3"')
		const covered = await at(
			shape(fill)
				.replace(/<\/w:p>$/, `${front}</w:p>`)
				.replaceAll("<wp:wrapTopAndBottom/>", "<wp:wrapNone/>")
		)

		expect(covered(0, 0)).toBeUndefined()
		expect(covered(30, -48)).toBe("macroDrawing")
	})
})

describe("a bound drawing's fill, outline and picture as drawn", () => {
	it("takes alpha modulations, gradient stops and pattern colours as the painter does", async () => {
		expect(await bound(shape('<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>'))).toMatchObject({ fillAlpha: 1 })
		expect(
			await bound(
				shape('<a:solidFill><a:srgbClr val="FFFFFF"><a:alphaMod val="0"/></a:srgbClr></a:solidFill><a:ln><a:noFill/></a:ln>')
			)
		).toMatchObject({ fillAlpha: 0, lineAlpha: undefined, picture: false })
		expect(
			await bound(
				shape('<a:solidFill><a:srgbClr val="FFFFFF"><a:alpha val="100000"/><a:alphaOff val="-100000"/></a:srgbClr></a:solidFill>')
			)
		).toMatchObject({ fillAlpha: 0 })
		expect(
			await bound(
				shape(
					'<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"><a:alpha val="0"/></a:srgbClr></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"><a:alpha val="0"/></a:srgbClr></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill>'
				)
			)
		).toMatchObject({ fillAlpha: 0 })
		expect(
			(
				await bound(
					shape(
						'<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"><a:alpha val="0"/></a:srgbClr></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill>'
					)
				)
			)?.fillAlpha
		).toBe(1)
		expect(
			await bound(
				shape(
					'<a:pattFill prst="pct50"><a:fgClr><a:srgbClr val="000000"><a:alpha val="0"/></a:srgbClr></a:fgClr><a:bgClr><a:srgbClr val="FFFFFF"><a:alpha val="0"/></a:srgbClr></a:bgClr></a:pattFill>'
				)
			)
		).toMatchObject({ fillAlpha: 0 })
	})

	it("takes no outline thinner than half a pixel, and a theme reference's own colour and entry", async () => {
		expect(await bound(shape('<a:noFill/><a:ln w="1"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>'))).toMatchObject({
			fillAlpha: undefined,
			lineAlpha: undefined
		})
		expect(await bound(shape('<a:noFill/><a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>'))).toMatchObject({
			fillAlpha: undefined,
			lineAlpha: 1
		})

		const refs = (fill: string, line: string): string =>
			`<a:lnRef idx="1">${line}</a:lnRef><a:fillRef idx="1">${fill}</a:fillRef><a:effectRef idx="0"><a:srgbClr val="000000"/></a:effectRef><a:fontRef idx="minor"><a:srgbClr val="000000"/></a:fontRef>`
		const clear = '<a:srgbClr val="4472C4"><a:alpha val="0"/></a:srgbClr>'
		const solid = '<a:srgbClr val="4472C4"/>'

		expect(await bound(shape("", refs(clear, clear)))).toMatchObject({ fillAlpha: 0, lineAlpha: 0 })
		expect(await bound(shape("", refs(solid, solid)))).toMatchObject({ fillAlpha: 1, lineAlpha: 1 })
		// The theme's second fill style is no fill.
		expect(await bound(shape("", refs(solid, solid).replace('<a:fillRef idx="1">', '<a:fillRef idx="2">')))).toMatchObject({
			fillAlpha: undefined
		})
	})

	it("resolves scheme colours as the document's drawings do when its theme part cannot be read", async () => {
		const accent = '<a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln><a:noFill/></a:ln>'
		const unreadable = (body: string): SyntheticDocx => {
			const base = spec(body)

			return {
				...base,
				parts: (base.parts ?? []).map(part => (part.name === "word/theme/theme1.xml" ? { ...part, data: "<a:theme" } : part))
			}
		}
		const open = async (docx: SyntheticDocx): Promise<DocxMacroDrawing | undefined> => {
			const { editor } = await pagedEditor(buildDocx(docx))

			await settleAll(editor)

			const found = pressed(editor)

			editor.dispose()

			return found
		}

		expect(await open(spec(shape(accent)))).toMatchObject({ fillAlpha: 1 })
		// The painter draws a scheme colour of an unreadable theme as none.
		expect(await open(unreadable(shape(accent)))).toMatchObject({ fillAlpha: undefined })
		// Without a theme part the default Office theme's colours are drawn.
		expect(await open({ body: shape(accent) })).toMatchObject({ fillAlpha: 1 })
	})

	it("takes a picture drawn at no opacity as none", async () => {
		expect(await bound(picture(""))).toMatchObject({ picture: true })
		expect(await bound(picture('<a:alphaModFix amt="0"/>'))).toMatchObject({ picture: false })
	})

	it("takes text in a table inside the shape, whose cells may paint behind it, as no text", async () => {
		const run = '<w:p><w:r><w:rPr><w:color w:val="000000"/></w:rPr><w:t>Run</w:t></w:r></w:p>'
		const cell =
			'<w:tbl><w:tblPr><w:tblW w:w="1500" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="1500"/></w:tblGrid><w:tr><w:tc>' +
			`<w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="000000"/></w:tcPr>${run}</w:tc></w:tr></w:tbl><w:p/>`

		expect(await bound(shape("<a:noFill/><a:ln><a:noFill/></a:ln>", "", run))).toMatchObject({ visibleText: true })
		expect(await bound(shape("<a:noFill/><a:ln><a:noFill/></a:ln>", "", cell))).toMatchObject({ visibleText: false })
	})

	it("judges the text against what is drawn under the shape, not only the page", async () => {
		const text = (color: string): string => `<w:p><w:r><w:rPr><w:color w:val="${color}"/></w:rPr><w:t>Click me</w:t></w:r></w:p>`
		const clear = "<a:noFill/><a:ln><a:noFill/></a:ln>"
		const black = '<a:solidFill><a:srgbClr val="000000"/></a:solidFill>'

		expect(await bound(behindPage(black) + shape(clear, "", text("000000")))).toMatchObject({
			fillAlpha: undefined,
			lineAlpha: undefined,
			visibleText: false,
			picture: false
		})
		expect(await bound(behindPage(black) + shape(clear, "", text("FFFFFF")))).toMatchObject({ visibleText: true })
		expect(await bound(behindPage("<a:noFill/>") + shape(clear, "", text("000000")))).toMatchObject({ visibleText: true })
		// The shape's own fill is what its text is drawn over.
		expect(
			await bound(behindPage(black) + shape('<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>', "", text("000000")))
		).toMatchObject({
			visibleText: true
		})
	})
})

// A full-page shape placed behind the text (behindDoc, no wrapping) filled with `fill`.
function behindPage(fill: string): string {
	return (
		'<w:p><w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1">' +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		'<wp:extent cx="7560000" cy="10692000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="7" name="Back"/>' +
		'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr/>' +
		`<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="7560000" cy="10692000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}<a:ln><a:noFill/></a:ln></wps:spPr>` +
		"<wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>"
	)
}
