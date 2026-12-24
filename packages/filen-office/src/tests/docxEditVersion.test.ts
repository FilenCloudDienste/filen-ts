import { readFileSync } from "node:fs"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { setDocumentProtection } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor } from "./pagedFixtures"

// PagedEditor.editVersion: what an app keys an idle save on. It moves with every change a save writes, whichever
// story it is in, and with nothing else.

async function open(settings?: string): Promise<PagedEditor> {
	const { editor, context } = await pagedEditor(buildDocx({ body: p("Some text"), ...(settings === undefined ? {} : { settings }) }))

	context.identity.author = "Ann"

	return editor
}

// Whether `run` moved the version.
async function moved(editor: PagedEditor, run: () => unknown): Promise<boolean> {
	const before = editor.editVersion

	await run()

	const after = editor.editVersion

	expect(after).toBeGreaterThanOrEqual(before)
	// Reading it changes nothing.
	expect(editor.editVersion).toBe(after)

	return after !== before
}

function type(editor: PagedEditor, text: string): void {
	editor.dispatch(editor.state.tr.insertText(text, 1))
}

describe("PagedEditor.editVersion", () => {
	it("moves with an edit of any story, its undo and its redo", async () => {
		const editor = await open()

		expect(await moved(editor, () => type(editor, "A"))).toBe(true)
		expect(await moved(editor, () => editor.execute({ type: "history.undo" }))).toBe(true)
		expect(await moved(editor, () => editor.execute({ type: "history.redo" }))).toBe(true)
		expect(await editor.execute({ type: "header.edit" })).toBe(true)
		expect(editor.snapshot().context.story.kind).toBe("header")
		expect(await moved(editor, () => type(editor, "Title"))).toBe(true)

		const header = editor.session

		editor.exitStory()
		// A story that is not the one being edited.
		expect(await moved(editor, () => header.dispatch(header.state.tr.insertText("My ", 1)))).toBe(true)
	})

	it("moves with the track switch and the protection", async () => {
		const editor = await open()

		expect(await moved(editor, () => editor.execute({ type: "review.track", on: true }))).toBe(true)
		expect(await moved(editor, () => editor.execute({ type: "review.track", on: true }))).toBe(false)
		expect(await moved(editor, () => editor.execute({ type: "review.track", on: false }))).toBe(true)

		const context = editor.body.session.context

		expect(await moved(editor, () => setDocumentProtection(context, editor.sessions, { edit: "comments", formatting: false }))).toBe(
			true
		)
		expect(await moved(editor, () => setDocumentProtection(context, editor.sessions, undefined))).toBe(true)
	})

	it("stays with the selection, the story being edited, a save and what only redraws", async () => {
		const editor = await open()

		expect(await editor.execute({ type: "header.edit" })).toBe(true)
		type(editor, "Title")

		const header = editor.activeStory

		editor.exitStory()
		expect(await moved(editor, () => editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 4))))).toBe(
			false
		)
		expect(await moved(editor, () => editor.enterStory(header, -1))).toBe(false)
		expect(await moved(editor, () => editor.exitStory())).toBe(false)
		expect(
			await moved(editor, () => {
				for (const session of editor.sessions) session.markSaved()
			})
		).toBe(false)
		expect(await moved(editor, () => editor.session.invalidate())).toBe(false)
		expect(await moved(editor, () => editor.setFormattingMarks(true))).toBe(false)
	})

	it("stays when a story is first entered", async () => {
		const { editor } = await pagedEditor(
			new Uint8Array(readFileSync(new URL("fixtures/03-header-footer-footnotes.docx", import.meta.url)))
		)
		const header = editor.edits.model.stories.find(story => story.kind === "header")?.index ?? -1
		const sessions = editor.sessions.length

		expect(await moved(editor, () => editor.enterStory(header, 0))).toBe(false)
		expect(editor.activeStory).toBe(header)
		expect(editor.sessions).toHaveLength(sessions + 1)
	})

	it("stays while merge fields show another record, which a save does not write", async () => {
		const editor = await open()

		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)))
		expect(editor.execute({ type: "merge.insertField", name: "Name" })).toBe(true)
		expect(editor.execute({ type: "merge.recipients", text: "Name\nAda\nAlan" })).toBe(true)

		const before = editor.state.doc

		expect(await moved(editor, () => editor.execute({ type: "merge.preview", record: 0 }))).toBe(false)
		expect(editor.state.doc).not.toBe(before)
	})
})
