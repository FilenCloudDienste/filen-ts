import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { docxSchema } from "@filen/office/core/docx/edit"
import { docxRulerOf, sameDocxRuler, type PagedEditor } from "@filen/office/core/docx/paged"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// What the rulers show of the caret's page: the margins (with which page.setup margin each boundary sets), the
// section's columns, and the area the caret's paragraph is laid out in, which its indents and tab stops are
// measured from. Page px are twips / 15.

const nodes = docxSchema.nodes

const section = (margins: string, extra = ""): string =>
	`<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar ${margins} w:header="720" w:footer="720"/>${extra}</w:sectPr>`
const plain = section('w:top="1440" w:right="1800" w:bottom="1440" w:left="1440" w:gutter="0"')

function caretAt(editor: PagedEditor, text: string): void {
	let found = -1

	editor.state.doc.descendants((node, pos) => {
		if (found >= 0) return false
		if (node.type === nodes.paragraph && node.textContent.startsWith(text)) found = pos + 1

		return true
	})

	if (found < 0) throw new Error(`no paragraph ${text}`)

	const session = editor.session

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, found)))
}

async function ruler(body: string, settings?: string, text = "Body") {
	const { editor } = await pagedEditor(buildDocx(settings === undefined ? { body } : { body, settings }))

	await settleAll(editor)
	caretAt(editor, text)

	const found = docxRulerOf(editor)

	if (found === undefined) throw new Error("no ruler")

	return { editor, ruler: found }
}

describe("docx ruler geometry", () => {
	it("gives the margins, the one column and the paragraph's area", async () => {
		const { ruler: found } = await ruler(p("Body text") + plain)

		expect(found).toMatchObject({
			page: 0,
			width: 816,
			height: 1056,
			left: { at: 96, margin: "left", extra: 0, negative: false },
			right: { at: 696, margin: "right", extra: 0 },
			top: { at: 96, margin: "top", extra: 0 },
			bottom: { at: 960, margin: "bottom" },
			columns: [{ left: 96, right: 696 }],
			area: { left: 96, right: 696 }
		})
	})

	it("counts a gutter between the left margin and the text, and keeps a negative top margin negative", async () => {
		const { ruler: found } = await ruler(
			p("Body text") + section('w:top="-1440" w:right="1440" w:bottom="1440" w:left="1440" w:gutter="360"')
		)

		expect(found.left).toEqual({ at: 120, margin: "left", extra: 24, negative: false })
		expect(found.top).toMatchObject({ at: 96, negative: true })
		expect(found.area?.left).toBeCloseTo(120, 3)
	})

	it("sets the outside margin on the left of an even page with mirrored margins", async () => {
		const long = Array.from({ length: 80 }, (_value, k) => p(`Filler ${String(k)} with words enough to fill a line`)).join("")
		const { ruler: found } = await ruler(
			long + p("Body on the second page") + section('w:top="1440" w:right="1440" w:bottom="1440" w:left="1800" w:gutter="0"'),
			"<w:mirrorMargins/>"
		)

		expect(found.page).toBe(1)
		expect(found.left).toMatchObject({ at: 96, margin: "right" })
		expect(found.right).toMatchObject({ at: 816 - 120, margin: "left" })
	})

	it("lists the section's columns", async () => {
		const { ruler: found } = await ruler(
			p("Body text") +
				section('w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:gutter="0"', '<w:cols w:num="2" w:space="720"/>')
		)

		expect(found.columns).toHaveLength(2)
		expect(found.columns[0]?.left).toBeCloseTo(96, 3)
		expect(found.columns[1]?.right).toBeCloseTo(720, 3)
		expect(found.area).toEqual(found.columns[0])
	})

	it("measures a table cell's paragraph from the cell", async () => {
		const table =
			'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblInd w:w="1440" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="2880"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Body in a cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
		const { ruler: found } = await ruler(p("Before") + table + p("After") + plain)
		const area = found.area

		expect(area).toBeDefined()
		expect(area?.left).toBeGreaterThan(96 + 48)
		expect((area?.right ?? 0) - (area?.left ?? 0)).toBeLessThan(2880 / 15)
	})

	it("follows a margin set through page.setup, and tells rulers apart", async () => {
		const { editor, ruler: before } = await ruler(p("Body text") + plain)

		expect(await editor.execute({ type: "page.setup", margins: { left: 2160 } })).toBe(true)
		await settleAll(editor)

		const after = docxRulerOf(editor)

		expect(after?.left.at).toBe(144)
		expect(sameDocxRuler(before, after)).toBe(false)
		expect(sameDocxRuler(after, docxRulerOf(editor))).toBe(true)

		// Typing keeps the edited section as it is; a second margin change is followed.
		const session = editor.session

		session.dispatch(session.state.tr.insertText("x"))
		await settleAll(editor)
		expect(sameDocxRuler(after, docxRulerOf(editor))).toBe(true)
		expect(await editor.execute({ type: "page.setup", margins: { left: 2880 } })).toBe(true)
		await settleAll(editor)
		expect(docxRulerOf(editor)?.left.at).toBe(192)
	})
})
