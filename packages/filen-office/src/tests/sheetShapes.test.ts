import { describe, expect, it } from "vitest"
import type { SheetSessionApi } from "../core/sheet/protocol"
import type { SheetDrawingObject, SheetDrawings } from "../core/xlsx/drawings/feature"
import { MAX_SHAPE_TEXT, SHEET_SHAPE_GALLERY, SHEET_WORDART_STYLES } from "../core/xlsx/drawings/shapes"
import { savedBytes } from "./sheetSessionFixtures"
import { changeOf, entries, refusalOf, settle } from "./sheetNotesFixtures"
import { DRAWINGS, PNG, openDrawings, withMedia } from "./sheetDrawingsFixtures"
import { buildFixture } from "./xlsxWriteFixtures"
import { FILEN_THEME } from "../core/templates/themes/model"
import { CONTENT_TYPE, themeXml } from "../core/templates/themes/pptx"

// Shapes, lines and text boxes inserted from the gallery: written as Excel writes them, drawn, their text read and set,
// saved and read back.

async function drawingsOf(session: SheetSessionApi, sheet: number): Promise<SheetDrawings | undefined> {
	await session.layout(sheet)
	await settle()

	return (await session.layout(sheet)).extensions?.drawings
}

function last(drawings: SheetDrawings | undefined): SheetDrawingObject {
	const found = drawings?.objects.at(-1)

	if (found === undefined) throw new Error("no object")

	return found
}

// The drawings fixture with a theme, which a shape's style references draw from.
const THEMED = withMedia(
	buildFixture({
		...DRAWINGS,
		parts: { ...DRAWINGS.parts, "xl/theme/theme1.xml": { text: themeXml(FILEN_THEME, 0), type: CONTENT_TYPE.theme } },
		workbookRelationships:
			'<Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>'
	}),
	{ "xl/media/image1.png": PNG }
)

const AT = { from: { row: 1, col: 1, rowOff: 0, colOff: 0 } }

describe("sheet shapes", () => {
	it("offers Excel's gallery without action buttons", () => {
		expect(Object.keys(SHEET_SHAPE_GALLERY)).not.toContain("actionButtons")
		expect(SHEET_SHAPE_GALLERY.rectangles).toContain("rect")
	})

	it("inserts a shape with text that moves and sizes with its cells, drawn with its theme look", async () => {
		const { session, sheets } = await openDrawings(THEMED)
		const sheet = sheets[1] ?? 0

		changeOf(await session.command({ type: "drawing.insertShape", sheet, placement: AT, preset: "roundRect", text: "Total\nQ1" }))

		const shape = last(await drawingsOf(session, sheet))

		expect([shape.kind, shape.name]).toEqual(["shape", "Shape 1"])
		expect(shape.anchor).toMatchObject({ mode: "twoCell", editAs: "twoCell", from: AT.from })

		const rendered = await session.query("drawing.render", { sheet, key: shape.key, stamp: shape.stamp })

		expect(rendered?.kind === "drawing" && rendered.drawing.paints.length).toBeGreaterThan(0)
		expect(rendered?.kind === "drawing" && rendered.drawing.texts.length).toBeGreaterThan(0)
		expect(await session.query("drawing.shapeText", { sheet, key: shape.key, stamp: shape.stamp })).toBe("Total\nQ1")

		const xml = entries(await savedBytes(session))["xl/drawings/drawing2.xml"] ?? ""

		expect(xml).toContain('<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>')
		expect(xml).toContain('<a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>')
		expect(xml).toContain("<a:t>Total</a:t></a:r>")
		expect(xml).toContain("<a:t>Q1</a:t></a:r>")
		expect(xml).not.toContain("editAs=")
		session.close()
	})

	it("inserts a text box and an arrow as Excel writes them", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0

		changeOf(await session.command({ type: "drawing.insertShape", sheet, placement: AT, preset: "textBox", text: "Note" }))
		changeOf(await session.command({ type: "drawing.insertShape", sheet, placement: AT, preset: "lineArrow", text: "" }))

		const objects = (await drawingsOf(session, sheet))?.objects ?? []

		expect(objects.slice(-2).map(object => [object.kind, object.name])).toEqual([
			["shape", "TextBox 5"],
			["connector", "Straight Arrow Connector 6"]
		])

		const xml = entries(await savedBytes(session))["xl/drawings/drawing1.xml"] ?? ""

		expect(xml).toContain('<xdr:cNvSpPr txBox="1"/>')
		expect(xml).toContain('<a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom><a:ln><a:tailEnd type="triangle"/></a:ln>')
		session.close()
	})

	it("inserts WordArt in each look, drawn from the theme, its look kept when its text is set", async () => {
		const { session, sheets } = await openDrawings(THEMED)
		const sheet = sheets[1] ?? 0

		for (const style of SHEET_WORDART_STYLES)
			changeOf(
				await session.command({ type: "drawing.insertShape", sheet, placement: AT, preset: `wordArt:${style}`, text: "Title" })
			)

		const art = last(await drawingsOf(session, sheet))

		expect(art.kind).toBe("shape")
		expect(art.name).toMatch(/^Rectangle \d+$/)

		const rendered = await session.query("drawing.render", { sheet, key: art.key, stamp: art.stamp })

		expect(rendered?.kind === "drawing" && rendered.drawing.texts.length).toBeGreaterThan(0)

		changeOf(await session.command({ type: "drawing.text", sheet, key: art.key, stamp: art.stamp, text: "Sales" }))

		const xml = entries(await savedBytes(session))["xl/drawings/drawing2.xml"] ?? ""

		expect(xml).toContain('<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></xdr:spPr>')
		expect(xml).toContain('<a:bodyPr wrap="none" lIns="91440" tIns="45720" rIns="91440" bIns="45720"><a:spAutoFit/></a:bodyPr>')
		expect(xml).toContain('<a:outerShdw blurRad="38100"')
		expect(xml).toContain('<a:ln w="12700"><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></a:ln>')
		expect(xml).toContain('<a:gs pos="100000"><a:schemeClr val="accent5"/></a:gs>')
		// The last one's text set in its own look.
		expect(xml).toContain(
			'<a:rPr lang="en-US" sz="5400" b="0" cap="none" spc="0"><a:ln w="12700"><a:solidFill><a:schemeClr val="accent5"/></a:solidFill></a:ln>' +
				'<a:solidFill><a:schemeClr val="bg1"/></a:solidFill></a:rPr><a:t>Sales</a:t>'
		)
		expect(
			refusalOf(
				await session.command({ type: "drawing.insertShape", sheet, placement: AT, preset: "wordArt:none" as "textBox", text: "" })
			)
		).toBe("unsupported")
		session.close()
	})

	it("sets a shape's text in its own run properties, and back on undo", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[1] ?? 0

		changeOf(await session.command({ type: "drawing.insertShape", sheet, placement: AT, preset: "ellipse", text: "One" }))

		const shape = last(await drawingsOf(session, sheet))

		changeOf(await session.command({ type: "drawing.text", sheet, key: shape.key, stamp: shape.stamp, text: "Two & <three>\n\nfour" }))

		const edited = last(await drawingsOf(session, sheet))

		expect(await session.query("drawing.shapeText", { sheet, key: edited.key, stamp: edited.stamp })).toBe("Two & <three>\n\nfour")

		const xml = entries(await savedBytes(session))["xl/drawings/drawing2.xml"] ?? ""

		expect(xml).toContain('<a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1100"/><a:t>Two &amp; &lt;three&gt;</a:t></a:r>')
		// An empty line keeps its paragraph.
		expect(xml).toContain('<a:p><a:pPr algn="ctr"/><a:endParaRPr lang="en-US" sz="1100"/></a:p>')

		changeOf(await session.undo())

		const undone = last(await drawingsOf(session, sheet))

		expect(await session.query("drawing.shapeText", { sheet, key: undone.key, stamp: undone.stamp })).toBe("One")
		session.close()
	})

	it("sets the text of a text box from the file", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0
		const box = (await drawingsOf(session, sheet))?.objects.find(object => object.name === "TextBox 2")

		if (box === undefined) throw new Error("no text box")

		changeOf(await session.command({ type: "drawing.text", sheet, key: box.key, stamp: box.stamp, text: "Changed" }))

		const edited = (await drawingsOf(session, sheet))?.objects.find(object => object.name === "TextBox 2")

		expect(
			edited === undefined ? null : await session.query("drawing.shapeText", { sheet, key: edited.key, stamp: edited.stamp })
		).toBe("Changed")
		session.close()
	})

	it("refuses a preset outside the gallery, text on a line, too long a text and text on a picture", async () => {
		const { session, sheets } = await openDrawings()
		const sheet = sheets[0] ?? 0
		const insert = (preset: string, text: string) =>
			session.command({ type: "drawing.insertShape", sheet, placement: AT, preset: preset as "rect", text })

		expect(refusalOf(await insert("actionButtonHome", ""))).toBe("unsupported")
		expect(refusalOf(await insert("line", "x"))).toBe("unsupported")
		expect(refusalOf(await insert("rect", "x".repeat(MAX_SHAPE_TEXT + 1)))).toBe("tooLarge")

		const picture = (await drawingsOf(session, sheet))?.objects.find(object => object.kind === "picture")

		if (picture === undefined) throw new Error("no picture")

		expect(refusalOf(await session.command({ type: "drawing.text", sheet, key: picture.key, stamp: picture.stamp, text: "x" }))).toBe(
			"unsupported"
		)
		expect(await session.query("drawing.shapeText", { sheet, key: picture.key, stamp: picture.stamp })).toBeNull()
		session.close()
	})
})
