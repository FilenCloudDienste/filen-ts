// @vitest-environment happy-dom
import { TextSelection, type EditorState } from "prosemirror-state"
import { afterEach, describe, expect, it } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { EditSink } from "@filen/office/react/docx/editor"
import { fillSmallGaps, sessionTransaction, windowedState } from "../react/docx/edit/window"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor } from "./pagedDomFixtures"

// A windowed view's positions are the document's: a gap has the size of the blocks or rows it stands for, down to a
// single locked block (size 1), which no gap paragraph can have.

const LOCKED = `<w:sdt><w:sdtPr><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent>${p("Locked")}</w:sdtContent></w:sdt>`
const paragraphs = (from: number, to: number): string =>
	Array.from({ length: to - from }, (_, k) => p(`Paragraph ${String(from + k)}`)).join("")

const cleanups: (() => void)[] = []

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup()
})

async function open(body: string): Promise<PagedEditor> {
	const { editor } = await pagedEditor(buildDocx({ body }))

	cleanups.push(() => editor.dispose())

	return editor
}

function texts(state: EditorState): string[] {
	const out: string[] = []

	state.doc.forEach(node => out.push(node.type.name === "locked_block" ? "<locked>" : node.textContent))

	return out
}

function blockStart(state: EditorState, index: number): number {
	let pos = 0

	for (let k = 0; k < index; k++) pos += state.doc.child(k).nodeSize

	return pos + 1
}

describe("windows over a story", () => {
	it.each([
		["first", LOCKED + paragraphs(1, 60), [1, 42], [0, 42]],
		["last", paragraphs(0, 59) + LOCKED, [20, 59], [20, 60]],
		["between two windows", paragraphs(0, 20) + LOCKED + paragraphs(21, 60), [0, 20, 21, 50], [0, 50]]
	])("hold a lone locked block %s", async (_name, body, windows, held) => {
		const editor = await open(body)
		const real = editor.state

		expect(real.doc.childCount).toBe(60)
		expect(fillSmallGaps(real.doc, windows)).toEqual(held)

		const { state } = windowedState(real, fillSmallGaps(real.doc, windows), undefined, [])

		expect(state.doc.content.size).toBe(real.doc.content.size)

		// Typed at a paragraph's start in the view, it goes to that paragraph's start in the document.
		const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, blockStart(real, 25))))
		const tr = sessionTransaction(selected.tr.insertText("X"), selected.doc, real)

		expect(tr?.doc.child(25).textContent).toBe("XParagraph 25")
	})

	it("stay as they are where every gap is larger, or there is none", async () => {
		const editor = await open(LOCKED + LOCKED + paragraphs(2, 60))
		const doc = editor.state.doc

		for (const windows of [
			[2, 42],
			[0, 60],
			[0, 20, 21, 60]
		])
			expect(fillSmallGaps(doc, windows)).toBe(windows)
	})

	it("hold a table row too small for a gap row", async () => {
		const row = (inner: string): string => `<w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${inner}</w:tc></w:tr>`
		const rows = Array.from({ length: 50 }, (_, k) => row(k === 0 ? LOCKED : p(`Row ${String(k)}`))).join("")
		const editor = await open(`<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>${rows}</w:tbl>${p("After")}`)
		const real = editor.state

		expect(real.doc.child(0).child(0).nodeSize).toBe(5)

		const { state } = windowedState(real, [0, 2], undefined, [], () => [1, 20])

		expect(state.doc.content.size).toBe(real.doc.content.size)
		expect(state.doc.child(0).childCount).toBe(21)
	})
})

describe("the input view behind a locked first block", () => {
	it("types at the start of a paragraph, and into a new one", async () => {
		const editor = await open(LOCKED + paragraphs(1, 60))
		const host = document.createElement("div")

		document.body.appendChild(host)

		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		cleanups.push(() => {
			sink.destroy()
			host.remove()
		})

		const caret = (pos: number): void => {
			editor.moveTo({ pos, affinity: 1, page: -1, line: -1, atom: false }, false, false)
		}
		const type = (text: string): void => {
			for (const character of text) sink.view.dispatch(sink.view.state.tr.insertText(character))
		}

		// A jump: the window starts right behind the locked block.
		caret(blockStart(editor.state, 21))
		expect(sink.view.state.doc.content.size).toBe(editor.state.doc.content.size)
		expect(sink.view.state.selection.$head.parentOffset).toBe(0)

		type("New ")
		expect(texts(editor.state)[21]).toBe("New Paragraph 21")

		caret(blockStart(editor.state, 22) - 2)
		sink.view.dispatch(sink.view.state.tr.split(sink.view.state.selection.head))
		type("ab")
		expect(texts(editor.state).slice(21, 24)).toEqual(["New Paragraph 21", "ab", "Paragraph 22"])
	})
})
