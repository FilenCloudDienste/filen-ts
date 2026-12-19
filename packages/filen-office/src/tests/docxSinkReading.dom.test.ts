// @vitest-environment happy-dom
import { TextSelection } from "prosemirror-state"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { DOCX_READING_LABELS, EditSink } from "@filen/office/react/docx/editor"
import { ReflowView } from "../react/docx/reflow/view"
import { NUMBERING_PART } from "./docxEditFixtures"
import { emptyDocxDocument } from "./docxDocumentStubs.dom"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor } from "./pagedDomFixtures"

// The paged editor's input view is what assistive technology reads (the pages are hidden from it): headings are
// headings of their outline level, list items read their marker, note and comment references are named, and
// tracked changes are insertions and deletions (WCAG 1.3.1).

const STYLES =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
	'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>' +
	'<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/></w:style>' +
	"</w:styles>"
const NUMBERING =
	'<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
	'<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
const NUMBERED = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>'
const SEPARATORS =
	'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
	'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
const NOTE = '<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> Note</w:t></w:r></w:p></w:footnote>'
const COMMENT = '<w:comment w:id="3" w:author="A"><w:p><w:r><w:t>Remark</w:t></w:r></w:p></w:comment>'

const BODY =
	p("Title", '<w:pStyle w:val="Heading1"/>') +
	p("Part", '<w:pStyle w:val="Heading2"/>') +
	p("Deep", '<w:outlineLvl w:val="2"/>') +
	p("Body") +
	p("First", NUMBERED) +
	p("Second", NUMBERED) +
	'<w:p><w:r><w:t>Noted</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r>' +
	'<w:commentRangeStart w:id="3"/><w:r><w:t>said</w:t></w:r><w:commentRangeEnd w:id="3"/><w:r><w:commentReference w:id="3"/></w:r></w:p>' +
	'<w:p><w:ins w:id="10" w:author="A"><w:r><w:t>added</w:t></w:r></w:ins><w:del w:id="11" w:author="A"><w:r><w:delText>removed</w:delText></w:r></w:del></w:p>'

async function open() {
	return pagedEditor(
		buildDocx({
			body: BODY,
			footnotes: SEPARATORS + NOTE,
			comments: COMMENT,
			parts: [
				{
					name: "word/styles.xml",
					contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
					data: STYLES
				},
				NUMBERING_PART(NUMBERING)
			],
			relationships: [
				{ id: "rIdS", type: "styles", target: "styles.xml" },
				{ id: "rIdN", type: "numbering", target: "numbering.xml" }
			]
		})
	)
}

describe("EditSink reading", () => {
	let host: HTMLDivElement

	beforeEach(() => {
		host = document.createElement("div")
		document.body.appendChild(host)
	})

	afterEach(() => host.remove())

	const paragraphs = (sink: EditSink): HTMLParagraphElement[] => [...sink.view.dom.querySelectorAll("p")]
	const byText = (sink: EditSink, text: string): HTMLParagraphElement | undefined =>
		paragraphs(sink).find(paragraph => paragraph.textContent.includes(text))

	it("reads headings, list markers, note and comment references and tracked changes", async () => {
		const { editor } = await open()
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		// Outline levels from the style, a built-in heading style's name, and the paragraph's own w:outlineLvl.
		expect(byText(sink, "Title")?.getAttribute("role")).toBe("heading")
		expect(byText(sink, "Title")?.getAttribute("aria-level")).toBe("1")
		expect(byText(sink, "Part")?.getAttribute("aria-level")).toBe("2")
		expect(byText(sink, "Deep")?.getAttribute("aria-level")).toBe("3")
		expect(byText(sink, "Body")?.hasAttribute("role")).toBe(false)

		// List markers are read before the item's text, outside the editable content.
		expect(byText(sink, "First")?.textContent).toBe("1.\tFirst")
		expect(byText(sink, "Second")?.textContent).toBe("2.\tSecond")
		expect(byText(sink, "Body")?.textContent).toBe("Body")

		const noteRef = sink.view.dom.querySelector("[role='doc-noteref']")

		expect(noteRef?.getAttribute("aria-label")).toBe("Footnote 1")
		expect(noteRef?.textContent).toBe("1")
		expect(sink.view.dom.querySelector("[role='img'][aria-label='Comment']")).not.toBeNull()

		expect(sink.view.dom.querySelector("ins")?.textContent).toBe("added")
		expect(sink.view.dom.querySelector("del")?.textContent).toBe("removed")

		// The host's words, as its language changes.
		sink.setReadingLabels({ ...DOCX_READING_LABELS, footnote: "Fußnote", comment: "Kommentar" })
		expect(noteRef?.getAttribute("aria-label")).toBe("Fußnote 1")
		expect(sink.view.dom.querySelector("[role='img'][aria-label='Kommentar']")).not.toBeNull()

		sink.destroy()
		editor.dispose()
	})

	it("follows the layout and edits: a renumbered list, a restyled heading", async () => {
		const { editor } = await open()
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		let first = -1
		let body = -1

		editor.state.doc.forEach((node, offset) => {
			if (node.textContent === "First") first = offset
			if (node.textContent === "Body") body = offset
		})

		// The first item goes: the second's node is unchanged, its number is the layout's.
		const node = editor.state.doc.nodeAt(first)

		expect(node).not.toBeNull()
		editor.dispatch(editor.state.tr.delete(first, first + (node?.nodeSize ?? 0)))
		await editor.whenSettled()
		expect(byText(sink, "Second")?.textContent).toBe("1.\tSecond")

		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, body + 1)))
		expect(await editor.execute({ type: "style.apply", styleId: "Heading2" })).toBe(true)
		await editor.whenSettled()
		expect(byText(sink, "Body")?.getAttribute("aria-level")).toBe("2")

		// The renumbered marker stands outside the editable text.
		expect(byText(sink, "Second")?.querySelector("[contenteditable='false']")?.textContent).toBe("1.\t")

		sink.destroy()
		editor.dispose()
	})

	it("reads text typed into a list item from the DOM without its marker", async () => {
		const { editor } = await open()
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const second = byText(sink, "Second")
		const marker = second?.querySelector("[contenteditable='false']")
		const content = second?.lastElementChild
		const text = content === null || content === undefined ? null : document.createTreeWalker(content, NodeFilter.SHOW_TEXT).nextNode()

		expect(marker?.textContent).toBe("2.\t")
		expect(text?.nodeValue).toBe("Second")

		if (!(text instanceof Text)) throw new Error("no list item text")

		sink.focus()

		// What the browser does for a key typed at the end of the item: the text node changes, the caret follows.
		text.data = "Second!"
		document.getSelection()?.collapse(text, 7)
		await new Promise(resolve => setTimeout(resolve, 0))

		const items: string[] = []

		editor.state.doc.forEach(node => {
			if (node.attrs["numId"] !== null) items.push(node.textContent)
		})

		expect(items).toEqual(["First", "Second!"])
		expect(byText(sink, "Second!")?.querySelector("[contenteditable='false']")?.textContent).toBe("2.\t")
		expect(byText(sink, "Second!")?.textContent).toBe("2.\tSecond!")

		sink.destroy()
		editor.dispose()
	})

	it("gives the reflowed view's paragraphs the same heading levels and names its comment references", async () => {
		const { editor } = await open()
		const scroller = document.createElement("div")

		scroller.className = "fo-docx-reflow"
		host.appendChild(scroller)

		const options = {
			label: "Document",
			readOnly: false,
			apple: false,
			onFind: undefined,
			marks: [],
			interactions: undefined,
			document: emptyDocxDocument()
		}
		const reflow = new ReflowView(editor, scroller, options)
		const level = (text: string): string | null | undefined =>
			[...scroller.querySelectorAll<HTMLElement>(".fo-docx-reflow-p")]
				.find(paragraph => paragraph.textContent.includes(text))
				?.getAttribute("aria-level")

		try {
			expect([level("Title"), level("Part"), level("Deep"), level("Body")]).toEqual(["1", "2", "3", null])

			const comment = scroller.querySelector(".fo-docx-reflow-comment-ref")

			expect(comment?.getAttribute("role")).toBe("img")
			expect(comment?.getAttribute("aria-label")).toBe("Comment")

			reflow.update({ ...options, readingLabels: { ...DOCX_READING_LABELS, comment: "Kommentar" } })
			expect(scroller.querySelector(".fo-docx-reflow-comment-ref")?.getAttribute("aria-label")).toBe("Kommentar")

			// A restyled paragraph reads its new level.
			let body = -1

			editor.state.doc.forEach((node, offset) => {
				if (node.textContent === "Body") body = offset
			})
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, body + 1)))
			expect(await editor.execute({ type: "style.apply", styleId: "Heading1" })).toBe(true)
			await editor.whenSettled()
			expect(level("Body")).toBe("1")
		} finally {
			reflow.destroy()
			editor.dispose()
		}
	})
})
