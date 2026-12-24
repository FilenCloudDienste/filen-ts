import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor } from "./pagedFixtures"

// PagedEditor.groupHistory: several commands as one undo step, while a toolbar reads the snapshot as each change of
// the step is applied.

describe("PagedEditor.groupHistory", () => {
	it("undoes and redoes a step as one while listeners read the snapshot in between", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: p("Some text") }))

		editor.subscribe(() => {
			editor.snapshot()
		})

		const before = editor.state.doc

		editor.groupHistory(() => {
			expect(editor.execute({ type: "paragraph.indent", start: 720 })).toBe(true)
			expect(editor.execute({ type: "paragraph.spacing", before: 360 })).toBe(true)
			expect(editor.execute({ type: "paragraph.flow", keepNext: true })).toBe(true)

			return true
		})

		const after = editor.state.doc

		for (let round = 0; round < 2; round++) {
			expect(editor.execute({ type: "history.undo" })).toBe(true)
			expect(editor.state.doc.eq(before)).toBe(true)
			expect(editor.snapshot().canUndo).toBe(false)
			expect(editor.snapshot().canRedo).toBe(true)
			expect(editor.execute({ type: "history.redo" })).toBe(true)
			expect(editor.state.doc.eq(after)).toBe(true)
			expect(editor.snapshot().canUndo).toBe(true)
			expect(editor.snapshot().canRedo).toBe(false)
		}
	})

	it("enters the story a step changed, as a single command's undo does", async () => {
		const { editor } = await pagedEditor(new Uint8Array(readFileSync("src/tests/fixtures/03-header-footer-footnotes.docx")))
		const body = editor.activeStory
		const header = editor.edits.model.stories.find(story => story.kind === "header")?.index ?? -1

		expect(editor.enterStory(header, 0)).toBe(true)

		const before = editor.state.doc

		editor.groupHistory(() => {
			expect(editor.execute({ type: "paragraph.indent", start: 720 })).toBe(true)
			expect(editor.execute({ type: "paragraph.spacing", before: 360 })).toBe(true)

			return true
		})

		const after = editor.state.doc

		editor.exitStory()
		expect(editor.execute({ type: "history.undo" })).toBe(true)
		expect(editor.activeStory).toBe(header)
		expect(editor.state.doc.eq(before)).toBe(true)
		editor.exitStory()
		expect(editor.execute({ type: "history.redo" })).toBe(true)
		expect(editor.activeStory).toBe(header)
		expect(editor.state.doc.eq(after)).toBe(true)

		// A step of the body's, taken back from the header.
		editor.exitStory()
		editor.groupHistory(() => {
			expect(editor.execute({ type: "paragraph.indent", start: 720 })).toBe(true)
			expect(editor.execute({ type: "paragraph.spacing", before: 360 })).toBe(true)

			return true
		})
		expect(editor.enterStory(header, 0)).toBe(true)
		expect(editor.execute({ type: "history.undo" })).toBe(true)
		expect(editor.activeStory).toBe(body)
		expect(editor.snapshot().canRedo).toBe(true)
	})
})
