// @vitest-environment happy-dom
import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { PagedEditor, PagedEditorEvent } from "@filen/office/core/docx/paged"
import { DOCX_READING_LABELS, EditSink } from "@filen/office/react/docx/editor"
import { RevisionView } from "../core/docx/model/kinds"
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

const OMML = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"'
const symbol = (text: string): string => `<m:r><m:t>${text}</m:t></m:r>`
const run = (text: string, rPr = ""): string =>
	`<w:r>${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`
const tracked = (tag: "ins" | "del", id: number, text: string): string =>
	`<w:${tag} w:id="${String(id)}" w:author="A">${tag === "ins" ? run(text) : `<w:r><w:delText xml:space="preserve">${text}</w:delText></w:r>`}</w:${tag}>`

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

	const nextTurn = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))
	const startOf = (doc: Node, text: string): number => {
		let found = -1

		doc.descendants((node, pos) => {
			if (found < 0 && node.isTextblock && node.textContent === text) found = pos + 1

			return found < 0
		})

		return found
	}
	// What assistive technology is given: the text outside aria-hidden elements.
	const readText = (root: Element): string => {
		const copy = root.cloneNode(true) as Element

		for (const hidden of copy.querySelectorAll("[aria-hidden='true']")) hidden.remove()

		return copy.textContent
	}
	const openSink = async (body: string, options: Partial<Parameters<typeof buildDocx>[0]> = {}): Promise<[PagedEditor, EditSink]> => {
		const { editor } = await pagedEditor(buildDocx({ ...options, body }))

		return [editor, new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })]
	}

	it("reads equations as MathML, in the revision view shown", async () => {
		const [editor, sink] = await openSink(
			`<w:p>${run("Energy is ")}<m:oMath ${OMML}>${symbol("E")}<w:ins w:id="1" w:author="A">${symbol("c")}</w:ins></m:oMath>${run(" here.")}</w:p>` +
				`<w:p><m:oMathPara ${OMML}><m:oMath>${symbol("x")}</m:oMath></m:oMathPara></w:p>`
		)
		const equations = (): string[] => [...sink.view.dom.querySelectorAll("math")].map(math => math.textContent)

		expect(equations()).toEqual(["Ec", "x"])
		expect(sink.view.dom.querySelectorAll("math")[1]?.getAttribute("display")).toBe("block")

		const kept = sink.view.dom.querySelectorAll("math")[1]

		// Another layout paints none again.
		editor.dispatch(editor.state.tr.insertText("!", 1))
		await editor.whenSettled()
		await nextTurn()
		expect(sink.view.dom.querySelectorAll("math")[1]).toBe(kept)

		editor.setView(RevisionView.Original)
		await editor.whenSettled()
		await nextTurn()
		expect(equations()).toEqual(["E", "x"])

		sink.destroy()
		editor.dispose()
	})

	it("keeps what the revision view hides from being read: text, rows and cells", async () => {
		const cell = (text: string, tcPr = ""): string => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/>${tcPr}</w:tcPr>${p(text)}</w:tc>`
		const [editor, sink] = await openSink(
			`<w:p>${run("costs ")}${tracked("del", 1, "100")}${tracked("ins", 2, "200")}</w:p>` +
				'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>' +
				`<w:tr>${cell("kept")}${cell("newcell", '<w:cellIns w:id="5" w:author="A"/>')}</w:tr>` +
				`<w:tr><w:trPr><w:del w:id="3" w:author="A"/></w:trPr>${cell("oldrow")}${cell("oldrow")}</w:tr>` +
				`<w:tr><w:trPr><w:ins w:id="4" w:author="A"/></w:trPr>${cell("newrow")}${cell("newrow")}</w:tr></w:tbl>${p("After")}`
		)
		const dom = sink.view.dom

		expect(editor.view).toBe(RevisionView.Final)
		expect(readText(dom)).toBe("costs 200keptnewcellnewrownewrowAfter")

		// The document's positions stay: all of it is in the view.
		expect(dom.textContent).toContain("costs 100200")

		editor.setView(RevisionView.Original)
		expect(readText(dom)).toBe("costs 100keptoldrowoldrowAfter")

		editor.setView(RevisionView.Markup)
		expect(readText(dom)).toBe("costs 100200keptnewcelloldrowoldrownewrownewrowAfter")
		expect(dom.querySelector("[aria-hidden]")).toBeNull()

		// Typed later, in the view shown then.
		editor.setView(RevisionView.Final)
		editor.dispatch(editor.state.tr.insertText("!", startOf(editor.state.doc, "After")))
		expect(readText(dom)).toBe("costs 200keptnewcellnewrownewrow!After")

		sink.destroy()
		editor.dispose()
	})

	it("reads hidden text only while formatting marks show it, by the run's resolved formatting", async () => {
		const styles =
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
			'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
			'<w:style w:type="character" w:styleId="Secret"><w:name w:val="Secret"/><w:rPr><w:vanish/></w:rPr></w:style></w:styles>'
		const [editor, sink] = await openSink(
			`<w:p>${run("a")}${run("B", "<w:vanish/>")}${run("C", '<w:rStyle w:val="Secret"/>')}${run("d", '<w:rStyle w:val="Secret"/><w:vanish w:val="0"/>')}</w:p>`,
			{
				parts: [
					{
						name: "word/styles.xml",
						contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
						data: styles
					}
				],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			}
		)
		const dom = sink.view.dom

		expect(readText(dom)).toBe("ad")

		editor.setFormattingMarks(true)
		expect(readText(dom)).toBe("aBCd")

		editor.setFormattingMarks(false)
		expect(readText(dom)).toBe("ad")

		sink.destroy()
		editor.dispose()
	})

	it("lays no page out again to read list markers while the pages scroll, and reads them after an edit", async () => {
		const items = Array.from({ length: 400 }, (_, k) => p(`Item ${String(k)} ${"word ".repeat(150)}`, NUMBERED)).join("")
		const [editor, sink] = await openSink(items, {
			parts: [NUMBERING_PART(NUMBERING)],
			relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
		})
		const events: PagedEditorEvent[] = []
		const restored: number[] = []
		const layout = editor.layout
		const restore = layout.restore.bind(layout)

		editor.setVisible(0, 1)
		await nextTurn()
		editor.subscribe(event => events.push(event))
		layout.restore = (first, last) => {
			restored.push(first)

			return restore(first, last)
		}

		for (let page = 20; page < 40; page++) {
			editor.setVisible(page, page + 1)
			await nextTurn()
		}

		expect(events.length).toBeGreaterThan(0)
		expect(events.every(event => event.type === "pages" && event.final && event.swapped === true && event.changed.length > 0)).toBe(
			true
		)
		// The pages around those in view only, never the caret's.
		expect(Math.min(...restored)).toBeGreaterThan(8)

		// The first item goes while its page is out of view: the items after it, unchanged, read their new numbers.
		expect(byText(sink, "Item 1 ")?.textContent.startsWith("2.\t")).toBe(true)
		events.length = 0
		editor.dispatch(editor.state.tr.delete(0, editor.state.doc.child(0).nodeSize))
		await editor.whenSettled()
		await nextTurn()
		expect(events.some(event => event.type === "pages" && event.swapped !== true)).toBe(true)
		expect(byText(sink, "Item 1 ")?.textContent.startsWith("1.\t")).toBe(true)

		sink.destroy()
		editor.dispose()
	})

	// The list items the view holds whose marker is not their number ("<n>." before "Item <n - 1>").
	const misread = (sink: EditSink): string[] =>
		paragraphs(sink)
			.map(paragraph => paragraph.textContent)
			.filter(text => text.includes("Item "))
			.filter(text => {
				const read = /^(\d+)\.\tItem (\d+) /.exec(text)

				return read === null || Number(read[1]) !== Number(read[2]) + 1
			})
	const caretTo = (editor: PagedEditor, pos: number): void => {
		editor.moveTo({ pos, affinity: 1, page: -1, line: -1, atom: false }, false, false)
	}
	const numberedOptions = {
		parts: [NUMBERING_PART(NUMBERING)],
		relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
	}

	it("reads the numbers of the items the caret moves among, before and after the pages follow it", async () => {
		const items = Array.from({ length: 400 }, (_, k) => p(`Item ${String(k)} ${"word ".repeat(150)}`, NUMBERED)).join("")
		const [editor, sink] = await openSink(items, numberedOptions)

		editor.setVisible(0, 1)
		await nextTurn()

		for (const item of [30, 200, 180, 399, 0]) {
			caretTo(editor, startOf(editor.state.doc, editor.state.doc.child(item).textContent))
			expect(byText(sink, `Item ${String(item)} `)).toBeDefined()
			expect(misread(sink)).toEqual([])

			const page = editor.caret()?.page ?? -1

			editor.setVisible(page, page + 1)
			await nextTurn()
			expect(misread(sink)).toEqual([])
		}

		sink.destroy()
		editor.dispose()
	})

	it("reads the numbers of a long table's rows and of items alike as the caret moves", async () => {
		const row = (text: string): string =>
			`<w:tr><w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${p(text, NUMBERED)}</w:tc></w:tr>`
		const [editor, sink] = await openSink(
			`<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid>${Array.from({ length: 120 }, (_, k) => row(`Item ${String(k)} `)).join("")}</w:tbl>` +
				Array.from({ length: 120 }, () => p("Same", NUMBERED)).join(""),
			numberedOptions
		)

		for (const item of [60, 61, 100]) {
			caretTo(editor, startOf(editor.state.doc, `Item ${String(item)} `))
			expect(misread(sink)).toEqual([])
		}

		// Items with the same text: the views are kept, their numbers are not.
		const block = 1 + 100
		let pos = 0

		for (let k = 0; k < block; k++) pos += editor.state.doc.child(k).nodeSize

		caretTo(editor, pos + 1)

		const shown = paragraphs(sink)
			.map(paragraph => paragraph.textContent)
			.filter(text => text.endsWith("Same"))

		expect(shown).toEqual(Array.from({ length: shown.length }, (_, k) => `${String(k + 201)}.\tSame`))

		sink.destroy()
		editor.dispose()
	})

	it("reads the equation of the header being edited, not of one built alike", async () => {
		const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
		const header = (name: string, text: string) => ({
			name: `word/${name}.xml`,
			contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml",
			data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="${w}"><w:p><m:oMath ${OMML}>${symbol(text)}</m:oMath></w:p></w:hdr>`
		})
		const [editor, sink] = await openSink(
			`${p("Body")}<w:sectPr xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
				'<w:headerReference w:type="default" r:id="rIdH1"/><w:headerReference w:type="first" r:id="rIdH2"/>' +
				'<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:titlePg/></w:sectPr>',
			{
				parts: [header("header1", "x"), header("header2", "y")],
				relationships: [
					{ id: "rIdH1", type: "header", target: "header1.xml" },
					{ id: "rIdH2", type: "header", target: "header2.xml" }
				]
			}
		)
		const equations = (): string[] => [...sink.view.dom.querySelectorAll("math")].map(math => math.textContent)
		const read: string[][] = []

		for (const story of editor.edits.model.stories)
			if (editor.enterStory(story.index, -1) && editor.activeStory !== editor.body.session.story.story.index) read.push(equations())

		expect(read).toEqual([["x"], ["y"]])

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
