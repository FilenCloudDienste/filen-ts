import { describe, expect, it } from "vitest"
import type { Node } from "prosemirror-model"
import { macroButtonHidden, macroButtonTextShown } from "../core/docx/layout/fields"
import { docxSchema } from "../core/docx/edit"
import { NAMESPACES, buildDocx } from "./docxSynthetic"
import { pagedEditor } from "./pagedFixtures"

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
			body: CASES.map(c => button(c.rPr, c.pPr)).join(""),
			parts: [{ name: "word/styles.xml", contentType: STYLES_TYPE, data: STYLES }],
			relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
		})
		const { editor } = await pagedEditor(bytes)
		const fields: { field: Node; paragraph: Node }[] = []

		editor.state.doc.descendants((node, _pos, parent) => {
			if (node.type === docxSchema.nodes.field && parent !== null) fields.push({ field: node, paragraph: parent })
		})

		expect(fields).toHaveLength(CASES.length)

		const formats = editor.session.formats
		const page = editor.layout.pageColor()

		CASES.forEach((c, index) => {
			const at = fields[index]

			if (at === undefined) throw new Error(`no field for ${c.name}`)

			const format = formats.paragraph(at.paragraph)
			const run = formats.resolvedRun(format, at.field.marks)

			expect({ name: c.name, hidden: macroButtonHidden(run) }).toEqual({ name: c.name, hidden: c.hidden })
			expect({ name: c.name, shown: macroButtonTextShown(run, format.props.shading, page, 0.1) }).toEqual({
				name: c.name,
				shown: c.shown
			})
		})

		editor.dispose()
	})
})
