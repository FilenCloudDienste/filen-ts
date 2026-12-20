import { describe, expect, it } from "vitest"
import type { Node } from "prosemirror-model"
import { macroButtonHidden, macroButtonTextShown } from "../core/docx/layout/fields"
import { docxSchema } from "../core/docx/edit"
import { NAMESPACES, buildDocx } from "./docxSynthetic"
import { docxTextBackdrop } from "../core/docx/objects/macroDrawings"
import { placedObjects } from "../core/docx/objects/hits"
import { pagedEditor, settleAll } from "./pagedFixtures"

// A MACROBUTTON's hidden or invisible check reads the field's effective run properties: hidden or coloured text from a
// character or paragraph style counts as much as direct formatting.

const STYLES_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"
const STYLES =
	`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${NAMESPACES}>` +
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
	'<w:style w:type="character" w:styleId="Hidden"><w:name w:val="Hidden"/><w:rPr><w:vanish/></w:rPr></w:style>' +
	'<w:style w:type="character" w:styleId="White"><w:name w:val="White"/><w:rPr><w:color w:val="FFFFFF"/></w:rPr></w:style>' +
	'<w:style w:type="paragraph" w:styleId="Gone"><w:name w:val="Gone"/><w:rPr><w:vanish/></w:rPr></w:style>' +
	'<w:style w:type="paragraph" w:styleId="Dark"><w:name w:val="Dark"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="000000"/></w:pPr></w:style>' +
	"</w:styles>"

function button(rPr: string, pPr = ""): string {
	const r = (inner: string): string => `<w:r>${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}${inner}</w:r>`

	return (
		`<w:p>${pPr === "" ? "" : `<w:pPr>${pPr}</w:pPr>`}` +
		r('<w:fldChar w:fldCharType="begin"/>') +
		r('<w:instrText xml:space="preserve"> MACROBUTTON Hello Click </w:instrText>') +
		r('<w:fldChar w:fldCharType="separate"/>') +
		r("<w:t>Click</w:t>") +
		r('<w:fldChar w:fldCharType="end"/>') +
		"</w:p>"
	)
}

const CASES = [
	{ name: "plain", rPr: "", pPr: "", hidden: false, shown: true },
	{ name: "direct vanish", rPr: "<w:vanish/>", pPr: "", hidden: true, shown: true },
	{ name: "character style vanish", rPr: '<w:rStyle w:val="Hidden"/>', pPr: "", hidden: true, shown: true },
	{ name: "paragraph style vanish", rPr: "", pPr: '<w:pStyle w:val="Gone"/>', hidden: true, shown: true },
	{ name: "direct white", rPr: '<w:color w:val="FFFFFF"/>', pPr: "", hidden: false, shown: false },
	{ name: "character style white", rPr: '<w:rStyle w:val="White"/>', pPr: "", hidden: false, shown: false },
	{
		name: "black on a dark paragraph style",
		rPr: '<w:color w:val="000000"/>',
		pPr: '<w:pStyle w:val="Dark"/>',
		hidden: false,
		shown: false
	},
	{
		name: "white on a dark paragraph style",
		rPr: '<w:color w:val="FFFFFF"/>',
		pPr: '<w:pStyle w:val="Dark"/>',
		hidden: false,
		shown: true
	}
] as const

describe("MACROBUTTON visibility", () => {
	it("judges the field by its styles and direct formatting together", async () => {
		const bytes = buildDocx({
			// An empty paragraph after each: one whose mark is hidden runs on into the next.
			body: CASES.map(c => button(c.rPr, c.pPr) + "<w:p/>").join(""),
			parts: [{ name: "word/styles.xml", contentType: STYLES_TYPE, data: STYLES }],
			relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
		})
		const { editor } = await pagedEditor(bytes)

		await settleAll(editor)

		const fields: { field: Node; paragraph: Node; pos: number }[] = []

		editor.state.doc.descendants((node, pos, parent) => {
			if (node.type === docxSchema.nodes.field && parent !== null) fields.push({ field: node, paragraph: parent, pos })
		})

		expect(fields).toHaveLength(CASES.length)

		const formats = editor.session.formats
		const story = editor.body.session.story.story.index

		CASES.forEach((c, index) => {
			const at = fields[index]

			if (at === undefined) throw new Error(`no field for ${c.name}`)

			const format = formats.paragraph(at.paragraph)
			const run = formats.resolvedRun(format, at.field.marks)
			const box = editor.geometry.locate(at.pos + 1)

			if (box === undefined) throw new Error(`${c.name} not laid out`)

			// The paragraph's shading reaches the check as the page paints it.
			const backdrop = docxTextBackdrop(editor, box.page, box.x - 2, box.top + box.height / 2, story)

			expect({ name: c.name, hidden: macroButtonHidden(run) }).toEqual({ name: c.name, hidden: c.hidden })
			expect({ name: c.name, shown: macroButtonTextShown(run, backdrop, 0.1) }).toEqual({
				name: c.name,
				shown: c.shown
			})
		})

		editor.dispose()
	})
})

// A table of one cell holding `content`, the cell shaded `cell` and the table `table` (w:fill values, "" for none).
function table(content: string, cell: string, tableFill = ""): string {
	const shd = (fill: string): string => (fill === "" ? "" : `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>`)

	return (
		`<w:tbl><w:tblPr><w:tblW w:w="4000" w:type="dxa"/>${shd(tableFill)}</w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>` +
		`<w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/>${shd(cell)}</w:tcPr>${content}</w:tc></w:tr></w:tbl><w:p/>`
	)
}

// A floating text box filled with `fill` (inside wps:spPr) holding `content`, anchored in a paragraph shaded `shading`
// ("" for none) that runs on with `after`. Placed at the column and paragraph with wrapping above and below it, or with
// no wrapping at the page's top left corner (`from` "page").
function textbox(content: string, fill: string, shading = "", after = "", from: "column" | "page" = "column"): string {
	const pPr = shading === "" ? "" : `<w:pPr><w:shd w:val="clear" w:color="auto" w:fill="${shading}"/></w:pPr>`
	const h = from === "page" ? "page" : "column"
	const v = from === "page" ? "page" : "paragraph"
	const wrap = from === "page" || shading !== "" ? "<wp:wrapNone/>" : "<wp:wrapTopAndBottom/>"

	return (
		`<w:p>${pPr}<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="2" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
		`<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="${h}"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="${v}"><wp:posOffset>0</wp:posOffset></wp:positionV>` +
		`<wp:extent cx="2880000" cy="1440000"/><wp:effectExtent l="0" t="0" r="0" b="0"/>${wrap}<wp:docPr id="5" name="Box"/>` +
		'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>' +
		`<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2880000" cy="1440000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}</wps:spPr>` +
		`<wps:txbx><w:txbxContent>${content}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>` +
		`${after === "" ? "" : `<w:t>x</w:t>${after}<w:t>x</w:t>`}</w:r></w:p>`
	)
}

// A full-page drawing placed behind the text (behindDoc, no wrapping) of `graphic` (inside a:graphicData of `uri`).
function behindText(graphic: string, uri = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape"): string {
	return (
		'<w:p><w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1">' +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		'<wp:extent cx="7560000" cy="10692000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="7" name="Back"/>' +
		`<a:graphic><a:graphicData uri="${uri}">${graphic}</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>`
	)
}

function behindShape(fill: string): string {
	return behindText(
		'<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="7560000" cy="10692000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
			`${fill}<a:ln><a:noFill/></a:ln></wps:spPr><wps:bodyPr/></wps:wsp>`
	)
}

describe("MACROBUTTON backdrop", () => {
	const black = '<w:color w:val="000000"/>'
	const white = '<w:color w:val="FFFFFF"/>'

	// What lies behind the first field of `body`, and whether that field's text is shown over it.
	async function cellBackdrop(body: string): Promise<{ backdrop: string | undefined; shown: boolean }> {
		const { editor } = await pagedEditor(buildDocx({ body }))

		await settleAll(editor)

		let at: { field: Node; paragraph: Node; pos: number } | undefined

		editor.state.doc.descendants((node, pos, parent) => {
			if (node.type === docxSchema.nodes.field && parent !== null) at ??= { field: node, paragraph: parent, pos }
		})

		const box = at === undefined ? undefined : editor.geometry.locate(at.pos + 1)

		if (at === undefined || box === undefined) throw new Error("not laid out")

		const backdrop = docxTextBackdrop(editor, box.page, box.x - 2, box.top + box.height / 2, editor.body.session.story.story.index)
		const format = editor.session.formats.paragraph(at.paragraph)
		const shown = macroButtonTextShown(editor.session.formats.resolvedRun(format, at.field.marks), backdrop, 0.1)

		editor.dispose()

		return { backdrop, shown }
	}

	it("takes a table cell's, else its table's, shading as what lies behind the field", async () => {
		const inCell = await cellBackdrop(table(button(black), "000000"))

		expect(inCell.backdrop?.toUpperCase()).toBe("000000")
		expect(inCell.shown).toBe(false)
		expect((await cellBackdrop(table(button(white), "000000"))).shown).toBe(true)

		const inTable = await cellBackdrop(table(button(black), "", "000000"))

		expect(inTable.backdrop?.toUpperCase()).toBe("000000")
		expect(inTable.shown).toBe(false)

		const onPage = await cellBackdrop(button(black))

		expect(onPage.backdrop?.toUpperCase()).toBe("FFFFFF")
		expect(onPage.shown).toBe(true)
	})

	it("takes a drawing behind the text, drawn over the shading, as what lies behind the field", async () => {
		const blackPage = await cellBackdrop(behindShape('<a:solidFill><a:srgbClr val="000000"/></a:solidFill>') + button(black))

		expect(blackPage.backdrop?.toUpperCase()).toBe("000000")
		expect(blackPage.shown).toBe(false)
		expect((await cellBackdrop(behindShape('<a:solidFill><a:srgbClr val="000000"/></a:solidFill>') + button(white))).shown).toBe(true)
		// The page draws its shading below the drawings behind the text.
		expect(
			(
				await cellBackdrop(behindShape('<a:solidFill><a:srgbClr val="000000"/></a:solidFill>') + table(button(black), "FFFFFF"))
			).backdrop?.toUpperCase()
		).toBe("000000")
		// A white drawing behind the text is painted over the paragraph's own shading: white text in a black paragraph
		// over it is white on white.
		const overShading = await cellBackdrop(
			behindShape('<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>') +
				button(white, '<w:shd w:val="clear" w:color="auto" w:fill="000000"/>')
		)

		expect(overShading.backdrop?.toUpperCase()).toBe("FFFFFF")
		expect(overShading.shown).toBe(false)
		// A drawing that paints no fill shows what lies behind it.
		expect((await cellBackdrop(behindShape("<a:noFill/>") + table(button(black), "000000"))).backdrop?.toUpperCase()).toBe("000000")
		expect(
			(await cellBackdrop(behindShape("<a:noFill/>") + button(white, '<w:shd w:val="clear" w:color="auto" w:fill="000000"/>'))).shown
		).toBe(true)
		expect((await cellBackdrop(behindShape("<a:noFill/>") + button(black))).shown).toBe(true)
		// Not one flat colour.
		const gradient =
			'<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="000000"/></a:gs><a:gs pos="100000"><a:srgbClr val="FFFFFF"/></a:gs></a:gsLst></a:gradFill>'
		const overGradient = await cellBackdrop(behindShape(gradient) + button(black))

		expect(overGradient.backdrop).toBeUndefined()
		expect(overGradient.shown).toBe(false)
	})

	it("takes the shading painted last under the field, not the innermost one", async () => {
		// A text box with no fill anchored in a white paragraph: the paragraph's shading is painted after the black cell
		// laid out in the box, so white text in that cell is white on white.
		const { editor } = await pagedEditor(
			buildDocx({ body: textbox(table(button(white), "000000"), "<a:noFill/>", "FFFFFF", "<w:br/>".repeat(12)) + "<w:p/>" })
		)

		await settleAll(editor)

		const story = editor.edits.model.stories.findIndex(entry => entry.kind === "textbox")
		const page = editor.page(0)
		const placed = page === undefined ? [] : placedObjects(page, editor.layout.objects)
		const holder = placed.find(entry => (editor.layout.objects.textboxes[entry.id]?.length ?? 0) > 0)

		if (holder === undefined || story < 0) throw new Error("not laid out")

		const inBox = docxTextBackdrop(editor, 0, holder.box.x + holder.box.width / 2, holder.box.y + 12, story)

		editor.dispose()

		expect(inBox?.toUpperCase()).toBe("FFFFFF")

		// Body text in a black cell under a later text box with no fill whose own white cell is painted over it.
		const cover = textbox(table("<w:p/>".repeat(8), "FFFFFF"), "<a:noFill/>", "", "", "page")
		const body = await cellBackdrop(table(button(white), "000000") + cover)

		expect(body.backdrop?.toUpperCase()).toBe("FFFFFF")
		expect(body.shown).toBe(false)
	})

	it("takes a text box's fill as what lies behind text in it, and refuses one that is not one colour", async () => {
		const backdropOf = async (fill: string, content = button(black)): Promise<string | undefined> => {
			const { editor } = await pagedEditor(buildDocx({ body: textbox(content, fill) + "<w:p/>" }))

			await settleAll(editor)

			const story = editor.edits.model.stories.findIndex(entry => entry.kind === "textbox")
			const page = editor.page(0)

			if (page === undefined || story < 0) throw new Error("not laid out")

			const placed = placedObjects(page, editor.layout.objects).find(entry => editor.layout.objects.textboxes[entry.id] !== undefined)

			if (placed === undefined) throw new Error("no text box")

			const backdrop = docxTextBackdrop(editor, 0, placed.box.x + placed.box.width / 2, placed.box.y + 12, story)

			editor.dispose()

			return backdrop
		}

		expect((await backdropOf('<a:solidFill><a:srgbClr val="000000"/></a:solidFill>'))?.toUpperCase()).toBe("000000")
		expect((await backdropOf("<a:noFill/>"))?.toUpperCase()).toBe("FFFFFF")
		expect(
			await backdropOf(
				'<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="000000"/></a:gs><a:gs pos="100000"><a:srgbClr val="FFFFFF"/></a:gs></a:gsLst></a:gradFill>'
			)
		).toBeUndefined()
		expect(await backdropOf('<a:solidFill><a:srgbClr val="000000"><a:alpha val="50000"/></a:srgbClr></a:solidFill>')).toBeUndefined()
		// A table cell inside a text box with no fill shows its shading.
		expect((await backdropOf("<a:noFill/>", table(button(black), "FF0000")))?.toUpperCase()).toBe("FF0000")
		// A filled text box is painted over the shading laid out inside it: white text on a black cell in a white box is
		// white on white.
		const whiteFill = '<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>'

		expect((await backdropOf(whiteFill, table(button(white), "000000")))?.toUpperCase()).toBe("FFFFFF")
		const shadedParagraph = await textboxField(whiteFill, button(white, '<w:shd w:val="clear" w:color="auto" w:fill="000000"/>'))

		expect(shadedParagraph.backdrop?.toUpperCase()).toBe("FFFFFF")
		expect(shadedParagraph.shown).toBe(false)
		// With no fill, the paragraph's shading shows behind it.
		expect((await textboxField("<a:noFill/>", button(white, '<w:shd w:val="clear" w:color="auto" w:fill="000000"/>'))).shown).toBe(true)
		// A see-through fill shows the shading below it.
		expect(
			(
				await backdropOf(
					'<a:solidFill><a:srgbClr val="FFFFFF"><a:alpha val="0"/></a:srgbClr></a:solidFill>',
					table(button(black), "FF0000")
				)
			)?.toUpperCase()
		).toBe("FF0000")
	})

	it("takes a shape drawn below a text box in front of the text as what lies behind text in it", async () => {
		const backdropOf = async (body: string): Promise<string | undefined> => {
			const { editor } = await pagedEditor(buildDocx({ body: body + "<w:p/>" }))

			await settleAll(editor)

			const story = editor.edits.model.stories.findIndex(entry => entry.kind === "textbox")
			const page = editor.page(0)
			const placed = page === undefined ? [] : placedObjects(page, editor.layout.objects)
			const holder = placed.find(entry => (editor.layout.objects.textboxes[entry.id]?.length ?? 0) > 0)

			if (holder === undefined || story < 0) throw new Error("not laid out")

			const backdrop = docxTextBackdrop(editor, 0, holder.box.x + holder.box.width / 2, holder.box.y + 12, story)

			editor.dispose()

			return backdrop
		}
		const blackFill = '<a:solidFill><a:srgbClr val="000000"/></a:solidFill>'
		const shape = (fill: string): string =>
			`<wps:wsp><wps:cNvSpPr/><wps:spPr>${FLOATING_XFRM}${fill}<a:ln><a:noFill/></a:ln></wps:spPr><wps:bodyPr/></wps:wsp>`
		const box = (fill: string, content = button(black)): string =>
			`<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr>${FLOATING_XFRM}${fill}</wps:spPr><wps:txbx><w:txbxContent>${content}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>`

		expect((await backdropOf(floating(2, shape(blackFill)) + floating(3, box("<a:noFill/>"))))?.toUpperCase()).toBe("000000")
		expect((await backdropOf(floating(2, shape("<a:noFill/>")) + floating(3, box("<a:noFill/>"))))?.toUpperCase()).toBe("FFFFFF")
		// The text box's own fill is drawn over the shape below it.
		expect(
			(
				await backdropOf(floating(2, shape(blackFill)) + floating(3, box('<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>')))
			)?.toUpperCase()
		).toBe("FF0000")
		// A shape drawn in front of the text box is not behind its text.
		expect((await backdropOf(floating(3, shape(blackFill)) + floating(2, box("<a:noFill/>"))))?.toUpperCase()).toBe("FFFFFF")
		// The page paints the shading laid out inside a text box with no fill below every object: white text on a black
		// cell over a white shape drawn before the box, or a white drawing behind the text, is white on white.
		const whiteFill = '<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>'
		const shaded = box("<a:noFill/>", table(button(white), "000000"))

		expect((await backdropOf(floating(2, shape(whiteFill)) + floating(3, shaded)))?.toUpperCase()).toBe("FFFFFF")
		expect((await backdropOf(behindShape(whiteFill) + floating(3, shaded)))?.toUpperCase()).toBe("FFFFFF")
		// With nothing filled under it, the cell's shading shows.
		expect((await backdropOf(floating(2, shape("<a:noFill/>")) + floating(3, shaded)))?.toUpperCase()).toBe("000000")
	})
})

// What lies behind the first field of a text box filled with `fill` holding `content`, at that field's first character,
// and whether the field's text is shown over it.
async function textboxField(fill: string, content: string): Promise<{ backdrop: string | undefined; shown: boolean }> {
	const { editor } = await pagedEditor(buildDocx({ body: textbox(content, fill) + "<w:p/>" }))

	await settleAll(editor)

	const story = editor.edits.model.stories.findIndex(entry => entry.kind === "textbox")
	const onPages = story < 0 ? undefined : editor.storyOnPages(story)

	if (onPages === undefined) throw new Error("no text box")

	let at: { field: Node; paragraph: Node; pos: number } | undefined

	onPages.session.state.doc.descendants((node, pos, parent) => {
		if (node.type === docxSchema.nodes.field && parent !== null) at ??= { field: node, paragraph: parent, pos }
	})

	const box = at === undefined ? undefined : onPages.geometry.locate(at.pos + 1)

	if (at === undefined || box === undefined) throw new Error("not laid out")

	const backdrop = docxTextBackdrop(editor, box.page, box.x - 2, box.top + box.height / 2, story)
	const formats = onPages.session.formats
	const shown = macroButtonTextShown(formats.resolvedRun(formats.paragraph(at.paragraph), at.field.marks), backdrop, 0.1)

	editor.dispose()

	return { backdrop, shown }
}

const FLOATING_XFRM =
	'<a:xfrm><a:off x="0" y="0"/><a:ext cx="2880000" cy="1440000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'

// A drawing in front of the text with no wrapping at the page's top left corner, stacked at `height`, of `graphic`.
function floating(height: number, graphic: string): string {
	return (
		`<w:p><w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${String(height)}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		`<wp:extent cx="2880000" cy="1440000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="${String(10 + height)}" name="Stacked"/>` +
		`<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">${graphic}</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>`
	)
}
