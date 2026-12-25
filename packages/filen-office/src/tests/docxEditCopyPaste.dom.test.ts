// @vitest-environment happy-dom
import { NodeSelection, TextSelection } from "prosemirror-state"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { EditSink } from "@filen/office/react/docx/editor"
import { saveDocx } from "@filen/office/core/docx/write"
import { RevisionView } from "../core/docx/model/kinds"
import { docxComments } from "../core/docx/review/comments"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor } from "./pagedDomFixtures"

const cell = (text: string): string => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${p(text)}</w:tc>`
const DOC = buildDocx({
	body:
		'<w:p><w:r><w:t xml:space="preserve">Plain </w:t></w:r><w:r><w:rPr><w:color w:val="FF0000"/><w:sz w:val="36"/></w:rPr><w:t>red</w:t></w:r>' +
		'<w:r><w:t xml:space="preserve"> and </w:t></w:r><m:oMath><m:r><m:t>πr</m:t></m:r></m:oMath></w:p>' +
		'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>' +
		`<w:tr>${cell("One")}${cell("Two")}</w:tr></w:tbl>` +
		p("Outro text")
})
const SECTION_END = buildDocx({
	body:
		p("Alpha") +
		'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>' +
		`<w:tr>${cell("One")}${cell("Two")}</w:tr></w:tbl>` +
		p("Mid") +
		p("", '<w:sectPr><w:type w:val="nextPage"/></w:sectPr>') +
		p("After")
})
const COMMENTED = buildDocx({
	body:
		'<w:p><w:r><w:t xml:space="preserve">Alpha </w:t></w:r><w:commentRangeStart w:id="0"/><w:r><w:t>beta</w:t></w:r>' +
		'<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>' +
		p("Second paragraph"),
	comments: '<w:comment w:id="0" w:author="Bo"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'
})

const ANCHORED_MATH = buildDocx({
	body:
		'<w:p><w:r><w:t xml:space="preserve">Sum </w:t></w:r><m:oMath><m:r><m:t>a</m:t></m:r><w:commentRangeStart w:id="0"/>' +
		'<w:bookmarkStart w:id="5" w:name="bm"/><m:r><m:t>b</m:t></m:r><w:bookmarkEnd w:id="5"/><w:commentRangeEnd w:id="0"/></m:oMath>' +
		'<w:r><w:commentReference w:id="0"/></w:r></w:p>' +
		p("Outro text"),
	comments: '<w:comment w:id="0" w:author="Bo"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'
})
const TRACKED_MATH = buildDocx({
	body:
		'<w:p><w:r><w:t xml:space="preserve">Sum </w:t></w:r><m:oMath><m:r><m:t>a</m:t></m:r>' +
		'<w:ins w:id="31" w:author="Ada" w:date="2026-01-01T10:00:00Z"><m:r><m:t>+b</m:t></m:r></w:ins></m:oMath></w:p>' +
		p("Outro text")
})

const FORMAT_TRACKED_MATH = buildDocx({
	body:
		'<w:p><w:r><w:t xml:space="preserve">Sum </w:t></w:r><m:oMath><m:r><w:rPr><w:b/>' +
		'<w:rPrChange w:id="41" w:author="Ada" w:date="2026-01-01T10:00:00Z"><w:rPr><w:i/></w:rPr></w:rPrChange></w:rPr>' +
		'<m:t>x</m:t></m:r><w:sdt><w:sdtPr><w:id w:val="77"/></w:sdtPr><w:sdtContent><m:r><m:t>y</m:t></m:r></w:sdtContent></w:sdt></m:oMath></w:p>' +
		p("Outro text")
})

// The XML of the math nodes that are new content (pasted copies).
function pastedEquations(editor: PagedEditor): string[] {
	const out: string[] = []

	editor.state.doc.descendants(node => {
		if (node.type.name === "math" && typeof node.attrs["omml"] === "string") out.push(node.attrs["omml"] as string)

		return true
	})

	return out
}

// Copies the first paragraph whole.
function copyFirst(editor: PagedEditor, sink: EditSink): { readonly html: string; readonly text: string } {
	select(sink, 1, editor.state.doc.child(0).nodeSize - 1)

	const content = sink.clipboardContent()

	if (content === undefined) throw new Error("nothing copied")

	return content
}

function select(sink: EditSink, from: number, to: number): void {
	sink.view.dispatch(sink.view.state.tr.setSelection(TextSelection.create(sink.view.state.doc, from, to)))
}

function count(editor: PagedEditor, name: string): number {
	let found = 0

	editor.state.doc.descendants(node => {
		if (node.type.name === name) found++

		return true
	})

	return found
}

// Text nodes holding `mark`, by their text.
function marked(editor: PagedEditor, mark: string): string[] {
	const out: string[] = []

	editor.state.doc.descendants(node => {
		if (node.isText && node.marks.some(m => m.type.name === mark)) out.push(node.text ?? "")

		return true
	})

	return out
}

// The position at the end of the last paragraph's text.
function lastEnd(editor: PagedEditor): number {
	return editor.state.doc.content.size - 1
}

// Copies the first paragraph and the table after it.
function copyAll(editor: PagedEditor, sink: EditSink): { readonly html: string; readonly text: string } {
	let tableEnd = -1

	editor.state.doc.forEach((node, offset) => {
		if (node.type.name === "table") tableEnd = offset + node.nodeSize
	})
	select(sink, 1, tableEnd - 4)

	const content = sink.clipboardContent()

	if (content === undefined) throw new Error("nothing copied")

	return content
}

describe("EditSink: copy and paste inside the document", () => {
	let host: HTMLDivElement

	beforeEach(() => {
		host = document.createElement("div")
		document.body.appendChild(host)
	})

	afterEach(() => host.remove())

	it("pastes its own copy back whole: table, run formatting and equation, and saves", async () => {
		const { editor, pkg, context } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const content = copyAll(editor, sink)

		expect(content.html).toContain("data-fo-copy=")

		const end = lastEnd(editor)

		select(sink, end, end)
		expect(sink.paste(content)).toBe(true)
		expect(count(editor, "table")).toBe(2)
		expect(count(editor, "math")).toBe(2)
		expect(marked(editor, "color")).toEqual(["red", "red"])
		expect(marked(editor, "size")).toEqual(["red", "red"])

		// Pasted again: another copy.
		expect(editor.state.doc.lastChild?.type.name).toBe("paragraph")
		select(sink, lastEnd(editor), lastEnd(editor))
		expect(sink.paste(content)).toBe(true)
		expect(count(editor, "table")).toBe(3)

		const saved = await saveDocx({ pkg, context, sessions: editor.sessions })

		expect(saved.bytes).toBeDefined()
		sink.destroy()
	})

	it("pastes the text alone when asked to keep text only", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const content = copyAll(editor, sink)
		const end = lastEnd(editor)

		select(sink, end, end)
		expect(sink.paste({ text: content.text, textOnly: true })).toBe(true)
		expect(count(editor, "table")).toBe(1)
		expect(marked(editor, "color")).toEqual(["red"])
		sink.destroy()
	})

	it("pastes HTML that is not its own copy as that HTML, even with the same text", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const content = copyAll(editor, sink)
		const end = lastEnd(editor)

		select(sink, end, end)
		expect(sink.paste({ html: content.html.replace(/ data-fo-copy="[^"]*"/, ""), text: content.text })).toBe(true)
		// HTML holds the table and the colour, never the equation.
		expect(count(editor, "table")).toBe(2)
		expect(count(editor, "math")).toBe(1)
		expect(marked(editor, "color")).toEqual(["red", "red"])
		sink.destroy()
	})

	it("pastes a different clipboard as usual", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const content = copyAll(editor, sink)
		const end = lastEnd(editor)

		select(sink, end, end)
		expect(sink.paste({ html: content.html, text: "Something else" })).toBe(true)
		expect(count(editor, "table")).toBe(2)
		expect(count(editor, "math")).toBe(1)
		sink.destroy()
	})

	it("moves a cut's comments on its first paste and copies without them after", async () => {
		const { editor } = await pagedEditor(COMMENTED)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const store = docxComments(editor)
		const first = editor.state.doc.child(0)

		select(sink, 1, 1 + first.content.size)

		const content = sink.clipboardContent()

		expect(sink.deleteSelection()).toBe(true)
		expect(store.threads()).toEqual([])

		const end = lastEnd(editor)

		select(sink, end, end)
		expect(sink.paste(content ?? {})).toBe(true)
		expect(store.threads().map(thread => thread.id)).toEqual(["0"])
		expect(sink.paste(content ?? {})).toBe(true)
		expect(count(editor, "comment_ref")).toBe(1)
		expect(editor.state.doc.lastChild?.textContent).toBe("Second paragraphAlpha betaAlpha beta")
		sink.destroy()
	})

	it("pastes a copied equation without the range markers it holds, and saves", async () => {
		const { editor, pkg, context } = await pagedEditor(ANCHORED_MATH)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const content = copyFirst(editor, sink)
		const end = lastEnd(editor)

		select(sink, end, end)
		expect(sink.paste(content)).toBe(true)
		expect(count(editor, "math")).toBe(2)

		const [omml] = pastedEquations(editor)

		expect(omml).toContain("<m:t>b</m:t>")
		expect(omml).not.toMatch(/bookmark|comment/)

		const saved = await saveDocx({ pkg, context, sessions: editor.sessions })

		expect(saved.bytes).toBeDefined()
		sink.destroy()
	})

	it("keeps a page break before a paragraph only before its first part when a copy splits it", async () => {
		for (const tracked of [false, true]) {
			const { editor, context } = await pagedEditor(buildDocx({ body: p("OneTwo", "<w:pageBreakBefore/>") + p("Alpha") + p("Beta") }))
			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

			context.identity.author = "T"
			context.review.tracking = tracked
			select(sink, 9, 20)

			const { html, text } = sink.clipboardContent() ?? { html: "", text: "" }

			expect(text).toBe("Alpha\nBeta")
			select(sink, 4, 4)
			expect(sink.paste({ html, text })).toBe(true)

			const breaks: [string, unknown][] = []

			editor.state.doc.forEach(node => breaks.push([node.textContent, node.attrs["pageBreakBefore"]]))
			expect(breaks).toEqual([
				["OneAlpha", true],
				["BetaTwo", null],
				["Alpha", null],
				["Beta", null]
			])
			sink.destroy()
			editor.dispose()
		}
	})

	it("pastes an equation copied in Original view with its tracked changes rejected", async () => {
		const { editor } = await pagedEditor(TRACKED_MATH)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		editor.setView(RevisionView.Original)

		const content = copyFirst(editor, sink)

		editor.setView(RevisionView.Final)

		const end = lastEnd(editor)

		select(sink, end, end)
		expect(sink.paste(content)).toBe(true)

		const [omml] = pastedEquations(editor)

		expect(omml).toContain("<m:t>a</m:t>")
		expect(omml).not.toContain("+b")
		sink.destroy()
	})

	it("pastes an equation copied in Final view with its tracked changes accepted", async () => {
		const { editor } = await pagedEditor(TRACKED_MATH)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const content = copyFirst(editor, sink)
		const end = lastEnd(editor)

		select(sink, end, end)
		expect(sink.paste(content)).toBe(true)

		const [omml] = pastedEquations(editor)

		expect(omml).toContain("+b")
		expect(omml).not.toContain("w:ins")
		sink.destroy()
	})

	it("pastes an equation's formatting change accepted and its content control unwrapped, and saves", async () => {
		const { editor, pkg, context } = await pagedEditor(FORMAT_TRACKED_MATH)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const content = copyFirst(editor, sink)
		const end = lastEnd(editor)

		select(sink, end, end)
		expect(sink.paste(content)).toBe(true)

		const [omml] = pastedEquations(editor)

		expect(omml).toContain("<w:b/>")
		expect(omml).toContain("<m:t>y</m:t>")
		expect(omml).not.toMatch(/rPrChange|w:i\/|w:sdt/)

		const saved = await saveDocx({ pkg, context, sessions: editor.sessions })

		expect(saved.bytes).toBeDefined()
		sink.destroy()
	})

	it("pastes an equation's formatting change rejected when copied in Original view, and saves", async () => {
		const { editor, pkg, context } = await pagedEditor(FORMAT_TRACKED_MATH)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		editor.setView(RevisionView.Original)

		const content = copyFirst(editor, sink)

		editor.setView(RevisionView.Final)

		const end = lastEnd(editor)

		select(sink, end, end)
		expect(sink.paste(content)).toBe(true)

		const [omml] = pastedEquations(editor)

		expect(omml).toContain("<w:i/>")
		expect(omml).not.toMatch(/rPrChange|w:b\/|w:sdt/)

		const saved = await saveDocx({ pkg, context, sessions: editor.sessions })

		expect(saved.bytes).toBeDefined()
		sink.destroy()
	})

	it("pastes the text alone on a paste as plain text (Shift held), its own copy included", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const content = copyAll(editor, sink)
		const view = sink.view
		const paste = (): boolean => {
			const event = {
				clipboardData: { getData: (type: string) => (type === "text/plain" ? content.text : "") }
			} as unknown as ClipboardEvent

			return view.someProp("handlePaste", handle => handle(view, event, view.state.selection.content())) === true
		}
		const end = lastEnd(editor)

		select(sink, end, end)
		view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true }))
		expect(paste()).toBe(false)
		expect(count(editor, "table")).toBe(1)

		view.dom.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", bubbles: true }))
		expect(paste()).toBe(true)
		expect(count(editor, "table")).toBe(2)
		sink.destroy()
	})

	it("pastes its own copy holding a table into a paragraph that ends a section, the break on a paragraph after it", async () => {
		// [what is copied, top-level blocks from the section's last paragraph up to "After"]
		for (const [copy, blocks] of [
			["table", ["table", "|"]],
			["paragraph and table", ["Alpha", "table", "|"]]
		] as const) {
			const { editor } = await pagedEditor(SECTION_END)
			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
			const reasons: string[] = []

			editor.onRefused(reason => reasons.push(reason))

			const tableAt = editor.state.doc.child(0).nodeSize
			const empty = tableAt + editor.state.doc.child(1).nodeSize + editor.state.doc.child(2).nodeSize
			const sectPr: unknown = editor.state.doc.child(3).attrs["sectPr"]

			if (copy === "table") sink.view.dispatch(sink.view.state.tr.setSelection(NodeSelection.create(sink.view.state.doc, tableAt)))
			else select(sink, 1, tableAt + editor.state.doc.child(1).nodeSize - 4)

			const content = sink.clipboardContent()

			if (content === undefined) throw new Error("nothing copied")

			select(sink, empty + 1, empty + 1)
			expect(sink.paste(content)).toBe(true)
			expect(reasons).toEqual([])

			const out: string[] = []

			editor.state.doc.forEach((node, _offset, index) => {
				if (index < 3 || index === editor.state.doc.childCount - 1) return

				out.push(node.type.name === "table" ? "table" : node.textContent + (node.attrs["sectPr"] === sectPr ? "|" : ""))
			})
			expect(out).toEqual(blocks)
			sink.destroy()
			editor.dispose()
		}
	})

	it("pastes part of a cell's or a content control's text as text, not as a table or content control", async () => {
		const CONTROL = buildDocx({
			body:
				p("Alpha") +
				`<w:sdt><w:sdtPr><w:id w:val="9"/></w:sdtPr><w:sdtContent>${p("One")}</w:sdtContent></w:sdt>` +
				p("Mid") +
				p("", '<w:sectPr><w:type w:val="nextPage"/></w:sectPr>') +
				p("After")
		})

		// [document, caret: "Mid" or the section's last paragraph, offset, top-level blocks from "Mid" up to "After"]
		for (const [doc, wrapper] of [
			[SECTION_END, "table"],
			[CONTROL, "sdt"]
		] as const)
			for (const [at, offset, blocks] of [
				[2, 1, ["MOnid", "|"]],
				[2, 0, ["OnMid", "|"]],
				[3, 0, ["Mid", "On|"]]
			] as const) {
				const { editor } = await pagedEditor(doc)
				const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
				const reasons: string[] = []

				editor.onRefused(reason => reasons.push(reason))

				const sectPr: unknown = editor.state.doc.child(3).attrs["sectPr"]
				let text = -1
				let target = 0

				editor.state.doc.child(1).descendants((node, pos) => {
					if (node.isText && text < 0) text = editor.state.doc.child(0).nodeSize + 1 + pos

					return true
				})
				for (let i = 0; i < at; i++) target += editor.state.doc.child(i).nodeSize

				select(sink, text, text + 2)

				const content = sink.clipboardContent()

				if (content === undefined) throw new Error("nothing copied")

				select(sink, target + 1 + offset, target + 1 + offset)
				expect(sink.paste(content)).toBe(true)
				expect(reasons).toEqual([])
				expect(count(editor, wrapper)).toBe(1)

				const out: string[] = []

				editor.state.doc.forEach((node, _offset, index) => {
					if (index < 2 || index === editor.state.doc.childCount - 1) return

					out.push(
						node.type.name === "paragraph" ? node.textContent + (node.attrs["sectPr"] === sectPr ? "|" : "") : node.type.name
					)
				})
				expect(out).toEqual(blocks)
				sink.destroy()
				editor.dispose()
			}
	})

	it("pastes several paragraphs of one cell as paragraphs, from this editor or as HTML, and a copy across cells as a table", async () => {
		const TWO_IN_CELL = buildDocx({
			body:
				p("Alpha") +
				'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>' +
				`<w:tr><w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${p("One")}${p("Two")}</w:tc>${cell("Three")}</w:tr></w:tbl>` +
				p("Mid") +
				p("", '<w:sectPr><w:type w:val="nextPage"/></w:sectPr>') +
				p("After")
		})

		// [selection: within the first cell or across both, pasted whole or as its HTML alone, tables after, blocks from "Mid"]
		for (const [across, html, tables, blocks] of [
			[false, false, 1, ["Mne", "Twid", "|"]],
			[false, true, 1, ["Mne", "Twid", "|"]],
			[true, false, 2, null],
			[true, true, 2, null]
		] as const) {
			const { editor } = await pagedEditor(TWO_IN_CELL)
			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
			const reasons: string[] = []

			editor.onRefused(reason => reasons.push(reason))

			const sectPr: unknown = editor.state.doc.child(3).attrs["sectPr"]
			const texts = new Map<string, number>()

			editor.state.doc.child(1).descendants((node, pos) => {
				if (node.isText && node.text !== undefined) texts.set(node.text, editor.state.doc.child(0).nodeSize + 1 + pos)

				return true
			})

			const start = (texts.get("One") ?? 0) + 1
			const end = across ? (texts.get("Three") ?? 0) + 2 : (texts.get("Two") ?? 0) + 2
			const mid = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize

			select(sink, start, end)

			const content = sink.clipboardContent()

			if (content === undefined) throw new Error("nothing copied")

			if (!across) expect(content.html).not.toContain("<td")

			select(sink, mid + 2, mid + 2)
			expect(sink.paste(html ? { html: content.html } : content)).toBe(true)
			expect(reasons).toEqual([])
			expect(count(editor, "table")).toBe(tables)

			if (blocks !== null) {
				const out: string[] = []

				editor.state.doc.forEach((node, _offset, index) => {
					if (index < 2 || index === editor.state.doc.childCount - 1) return

					out.push(
						node.type.name === "paragraph" ? node.textContent + (node.attrs["sectPr"] === sectPr ? "|" : "") : node.type.name
					)
				})
				expect(out).toEqual(blocks)
			}

			sink.destroy()
			editor.dispose()
		}
	})
})
