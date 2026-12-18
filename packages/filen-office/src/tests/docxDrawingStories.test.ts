import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { docxSchema, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { SMARTART_LAYOUTS } from "@filen/office/core/smartart"
import { drawingsSelection } from "../core/docx/objects/group"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// What only the body, headers and footers hold (new shapes, text boxes, WordArt, SmartArt graphics and groups, as in
// Word) is left out of content pasted into a text box or a note.

const nodes = docxSchema.nodes
const LAYOUT = (SMARTART_LAYOUTS[0] as { uniqueId: string }).uniqueId
const NOTE_SEPARATORS =
	'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
	'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'

function noted(body: string): Uint8Array {
	return buildDocx({
		body: `<w:p><w:r><w:t>Body text</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>${body}`,
		footnotes: `${NOTE_SEPARATORS}<w:footnote w:id="1"><w:p><w:r><w:t>Note text</w:t></w:r></w:p></w:footnote>`
	})
}

async function run(editor: PagedEditor, command: DocxEditorCommand): Promise<boolean> {
	const result = await editor.execute(command)

	await settleAll(editor)

	return result
}

function caret(editor: PagedEditor, pos: number): void {
	editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, pos)))
}

function drawings(doc: Node): { pos: number; node: Node }[] {
	const out: { pos: number; node: Node }[] = []

	doc.descendants((node, pos) => {
		if (node.type === nodes.drawing) out.push({ pos, node })

		return !node.isLeaf
	})

	return out
}

// The new drawings of the body: a shape, a text box, WordArt and a SmartArt graphic, and a group of two shapes.
async function madeDrawings(): Promise<{ opened: Awaited<ReturnType<typeof pagedEditor>>; editor: PagedEditor; made: Node[] }> {
	const opened = await pagedEditor(noted(p("One") + p("Two")))
	const { editor } = opened

	caret(editor, 2)
	expect(await run(editor, { type: "shape.insert", preset: "rect" })).toBe(true)
	caret(editor, 2)
	expect(await run(editor, { type: "textBox.insert", text: "Box" })).toBe(true)
	caret(editor, 2)
	expect(await run(editor, { type: "textBox.insert", text: "Art", wordArt: true })).toBe(true)
	caret(editor, 2)
	expect(await run(editor, { type: "smartArt.insert", layout: LAYOUT, text: "A\nB" })).toBe(true)

	const made = drawings(editor.session.state.doc).map(entry => entry.node)

	// The rectangle and an ellipse as a group.
	caret(editor, 2)
	expect(await run(editor, { type: "shape.insert", preset: "ellipse" })).toBe(true)

	const shapes = drawings(editor.session.state.doc).filter(entry => {
		const shape = (entry.node.attrs["overrides"] as { shape?: unknown }).shape

		return shape === "rect" || shape === "ellipse"
	})
	const selection = drawingsSelection(
		editor.session.state.doc,
		shapes.map(entry => entry.pos)
	)

	editor.dispatch(editor.session.state.tr.setSelection(selection as NonNullable<typeof selection>))
	expect(await run(editor, { type: "drawing.group" })).toBe(true)

	const group = drawings(editor.session.state.doc).find(entry =>
		Array.isArray((entry.node.attrs["overrides"] as { group?: unknown }).group)
	)

	expect(group).toBeDefined()

	return { opened, editor, made: [...made, (group as { node: Node }).node] }
}

describe("docx drawings only the body, headers and footers hold", () => {
	it("leaves new shapes, text boxes, WordArt, SmartArt and groups out of content pasted into a text box", async () => {
		const first = await madeDrawings()
		const result = await saveDocx({ pkg: first.opened.pkg, context: first.opened.context, sessions: first.editor.sessions })
		const { editor } = await pagedEditor(result.bytes as Uint8Array)
		const box = editor.edits.model.stories.find(story => story?.kind === "textbox")

		expect(box).toBeDefined()
		expect(editor.enterStory(box?.index ?? -1, 0)).toBe(true)

		for (const node of first.made) {
			editor.dispatch(editor.session.state.tr.insert(1, node))
			await settleAll(editor)
			expect(drawings(editor.session.state.doc)).toHaveLength(0)
		}

		expect(editor.canExecute("shape.insert")).toBe(false)
		expect(editor.canExecute("smartArt.insert")).toBe(false)
	})

	it("leaves them out of content pasted into a note", async () => {
		const { editor, made } = await madeDrawings()
		const note = editor.edits.model.stories.find(story => story?.kind === "footnote" && story.id === "1")

		expect(note).toBeDefined()
		expect(editor.enterStory(note?.index ?? -1, 0)).toBe(true)

		for (const node of made) {
			editor.dispatch(editor.session.state.tr.insert(1, node))
			await settleAll(editor)
			expect(drawings(editor.session.state.doc)).toHaveLength(0)
		}

		expect(editor.canExecute("textBox.insert")).toBe(false)
		expect(editor.canExecute("smartArt.insert")).toBe(false)
	})
})
