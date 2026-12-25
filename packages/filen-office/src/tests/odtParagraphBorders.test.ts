import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { DOCX_PARAGRAPH_BORDER_SIDES, type DocxEditorCommand, type DocxParagraphBorder } from "@filen/office/core/docx/edit"
import { paragraphBorderSidesOf } from "@filen/office/core/docx/paged"
import { odtBytes } from "./odtFixtures"
import { editOdt, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

const LINE: DocxParagraphBorder = { style: "single", size: 4, color: "000000", space: 1 }
const ALL: DocxEditorCommand = { type: "paragraph.borders", top: LINE, start: LINE, bottom: LINE, end: LINE, between: LINE }
const NONE: DocxEditorCommand = { type: "paragraph.borders", top: null, start: null, bottom: null, end: null, between: null }
const PLAIN = "<text:p>One</text:p><text:p>Two</text:p><text:p>Three</text:p>"
const CELL =
	"<table:table><table:table-column/><table:table-row><table:table-cell><text:p>One</text:p></table:table-cell></table:table-row></table:table><text:p>Two</text:p>"

// The document with paragraphs 0 to `last` selected.
async function selected(body: string, last: number, format?: "docx"): Promise<OdtEditing> {
	const editing = await editOdt(odtBytes({ body }), format === undefined ? {} : { format })
	const { session } = editing

	session.dispatch(
		session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 0) + 1, paragraphAt(editing, last) + 3))
	)

	return editing
}

function bordersAt(editing: OdtEditing, index: number): Record<string, unknown> | null {
	return editing.session.state.doc.nodeAt(paragraphAt(editing, index))?.attrs["borders"] as Record<string, unknown> | null
}

async function contentOf(editing: OdtEditing): Promise<string> {
	return zipPartText((await saveOdt(editing)).bytes)
}

describe("paragraph borders in an OpenDocument text", () => {
	it("offers the sides the document's format holds", async () => {
		expect(paragraphBorderSidesOf((await editOdt(odtBytes({ body: PLAIN }))).editor)).toEqual(["top", "start", "bottom", "end"])
		expect(paragraphBorderSidesOf((await editOdt(odtBytes({ body: PLAIN }), { format: "docx" })).editor)).toEqual(
			DOCX_PARAGRAPH_BORDER_SIDES
		)
	})

	it.each([
		["body paragraphs", PLAIN, 1],
		["a paragraph of a table cell", CELL, 0]
	])("saves every side on %s without the line between", async (_name, body, last) => {
		const editing = await selected(body, last)

		expect(editing.editor.execute(ALL)).toBe(true)
		expect(Object.keys(bordersAt(editing, 0) ?? {}).sort()).toEqual(["bottom", "end", "start", "top"])

		const content = await contentOf(editing)

		for (const side of ["top", "left", "bottom", "right"]) expect(content).toContain(`fo:border-${side}="`)
	})

	it("saves no borders on a paragraph of a table cell", async () => {
		const editing = await selected(CELL, 0)

		expect(editing.editor.execute(NONE)).toBe(true)
		expect(bordersAt(editing, 0)).not.toHaveProperty("between")
		expect(await contentOf(editing)).toContain("One")
	})

	it("sets no line between alone, and takes away one the paragraphs hold", async () => {
		const editing = await selected(PLAIN, 1)
		const { session } = editing

		expect(editing.editor.execute({ type: "paragraph.borders", between: LINE })).toBe(false)
		expect(bordersAt(editing, 0)).toBeNull()

		// As pasted from a WordprocessingML document.
		session.dispatch(session.state.tr.setNodeAttribute(paragraphAt(editing, 0), "borders", { between: { style: "single", size: 4 } }))
		expect(editing.editor.execute({ type: "paragraph.borders", between: null })).toBe(true)
		expect(bordersAt(editing, 0)).toBeNull()
	})

	it("keeps the line between, and its nil in a table cell, in a WordprocessingML document", async () => {
		const body = await selected(PLAIN, 1, "docx")

		expect(body.editor.execute(ALL)).toBe(true)
		expect(bordersAt(body, 0)).toMatchObject({ between: { style: "single" } })

		const cell = await selected(CELL, 0, "docx")

		expect(cell.editor.execute(NONE)).toBe(true)
		expect(bordersAt(cell, 0)).toMatchObject({ between: { style: "nil" } })
	})
})
