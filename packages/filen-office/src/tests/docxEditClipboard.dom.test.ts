// @vitest-environment happy-dom
import { strFromU8, unzipSync } from "fflate"
import { NodeSelection, TextSelection } from "prosemirror-state"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { docxSchema, freshSlice } from "@filen/office/core/docx/edit"
import { saveDocx } from "@filen/office/core/docx/write"
import { sourceCopies } from "../core/docx/edit/session"
import { releaseUnusedMedia } from "../core/docx/objects/edit"
import { docxComments } from "../core/docx/review/comments"
import { EditSink } from "@filen/office/react/docx/editor"
import { safeClipboardHtml } from "../react/docx/edit/sink"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settle } from "./pagedDomFixtures"
import { png } from "./presentationObjectsFixtures"

const DOC = buildDocx({ body: p("Alpha beta gamma") + p("Second paragraph") })
const cell = (text: string): string => `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${p(text)}</w:tc>`
const TABLE_DOC = buildDocx({
	body:
		p("Intro text") +
		'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>' +
		`<w:tr>${cell("One")}${cell("Two")}</w:tr><w:tr>${cell("Three")}${cell("Four")}</w:tr></w:tbl>` +
		p("Outro text")
})

// The top-level paragraphs' text, tabs and breaks as characters.
function paragraphs(editor: PagedEditor): string[] {
	const out: string[] = []

	editor.state.doc.forEach(node => {
		if (node.type.name !== "paragraph") return

		out.push(
			node.textBetween(0, node.content.size, undefined, leaf =>
				leaf.type.name === "tab" ? "\t" : leaf.type.name === "break" ? "\n" : ""
			)
		)
	})

	return out
}

// The top-level tables' cells' text, by row.
function tables(editor: PagedEditor): string[][][] {
	const out: string[][][] = []

	editor.state.doc.forEach(node => {
		if (node.type.name !== "table") return

		const rows: string[][] = []

		node.forEach(row => {
			const cells: string[] = []

			row.forEach(cell => cells.push(cell.textContent))
			rows.push(cells)
		})
		out.push(rows)
	})

	return out
}

function paragraphStart(editor: PagedEditor, index: number): number {
	let found = -1

	editor.state.doc.forEach((_node, offset, k) => {
		if (k === index) found = offset + 1
	})

	return found
}

function select(sink: EditSink, from: number, to: number): void {
	sink.view.dispatch(sink.view.state.tr.setSelection(TextSelection.create(sink.view.state.doc, from, to)))
}

// Every node and mark type in a document, by name.
function typesOf(editor: PagedEditor): Set<string> {
	const out = new Set<string>()

	editor.state.doc.descendants(node => {
		out.add(node.type.name)

		for (const mark of node.marks) out.add(`mark:${mark.type.name}`)
	})

	return out
}

describe("EditSink clipboard commands", () => {
	let host: HTMLDivElement

	beforeEach(() => {
		host = document.createElement("div")
		document.body.appendChild(host)
	})

	afterEach(() => host.remove())

	it("gives the selection as a copy writes it, and nothing for an empty one", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 0)

		expect(sink.clipboardContent()).toBeUndefined()
		select(sink, start, start + 5)

		const content = sink.clipboardContent()

		expect(content?.text).toBe("Alpha")
		expect(content?.html).toContain("Alpha")
		sink.destroy()
	})

	it("cuts and pastes through the editor's parsers, and refuses both read-only", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 0)

		select(sink, start, start + 6)

		const content = sink.clipboardContent()

		expect(sink.deleteSelection()).toBe(true)
		expect(editor.state.doc.child(0).textContent).toBe("beta gamma")
		expect(sink.paste({ text: content?.text ?? "" })).toBe(true)
		expect(editor.state.doc.child(0).textContent).toBe("Alpha beta gamma")

		sink.setReadOnly(true)
		select(sink, start, start + 5)
		expect(sink.deleteSelection()).toBe(false)
		expect(sink.paste({ text: "nope" })).toBe(false)
		expect(editor.state.doc.child(0).textContent).toBe("Alpha beta gamma")
		sink.destroy()
	})

	it("pastes foreign HTML as paragraphs with basic formatting only", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 1)
		const before = typesOf(editor)

		select(sink, start, start)
		expect(
			sink.paste({
				html:
					'<style>@import url("https://example.com/x.css"); p { color: red }</style>' +
					'<p>Safe <b>bold</b> <a href="javascript:alert(1)">link</a><img src="https://example.com/x.png" onerror="alert(1)"></p>' +
					"<script>alert(1)</script><p>End</p>"
			})
		).toBe(true)

		const text = editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n")

		expect(text).toContain("Safe bold link")
		expect(text).toContain("End")
		expect(text).not.toContain("alert")

		// Nothing new but paragraphs, text and basic formatting; no node carries a URL.
		const added = [...typesOf(editor)].filter(type => !before.has(type))

		expect(added.every(type => ["mark:bold", "mark:italic", "mark:underline", "mark:strike", "break"].includes(type))).toBe(true)
		editor.state.doc.descendants(node => {
			expect(JSON.stringify(node.attrs)).not.toMatch(/https?:|javascript:/)

			for (const mark of node.marks) expect(JSON.stringify(mark.attrs)).not.toMatch(/https?:|javascript:/)
		})
		expect(document.querySelector("img, iframe, script[src]")).toBeNull()
		sink.destroy()
	})

	it("keeps only the elements the parser reads, without attributes", () => {
		expect(
			safeClipboardHtml(
				'<meta charset="utf-8"><div data-pm-slice=\'1 1 ["table",{"src":3}]\' style="x"><p class="a" style="background:url(https://e.x/a)">A &amp; <span>b</span>' +
					'<a href="https://e.x">c</a><img src="https://e.x/i.png"><script>x()</script></p><table><tr><td>d</td></tr></table></div>'
			)
		).toBe("<p>A &amp; bc</p><p>d</p>")
		expect(safeClipboardHtml("<b>x</b><br><svg><text>no</text></svg>&lt;tag&gt;")).toBe("<p><b>x</b><br>&lt;tag&gt;</p>")
	})

	it("flattens tables to a paragraph per row, never leaving a cell for the clipboard reader to wrap", () => {
		expect(safeClipboardHtml("<p>A</p><table><tr><td>B</td><td><p>C</p><p>D</p></td></tr><tr><th>E</th></tr></table><p>F</p>")).toBe(
			"<p>A</p><p>B<span data-fo-tab></span>C<br>D</p><p>E</p><p>F</p>"
		)
		// A leading cell (ProseMirror's reader would wrap the whole paste in a table and keep only the row).
		expect(safeClipboardHtml("<td>X</td><p>Y</p>")).toBe("<p>X</p><p>Y</p>")
		expect(safeClipboardHtml("<table><tr><td><table><tr><td>in</td><td>ner</td></tr></table></td><td>out</td></tr></table>")).toBe(
			"<p>in<span data-fo-tab></span>ner<span data-fo-tab></span>out</p>"
		)
		expect(safeClipboardHtml("<p>x</p>\n\n<p>&nbsp;</p><div><br></div><p>y<br></p>")).toBe("<p>x</p><p></p><p></p><p>y</p>")
	})

	it("keeps formatting by element and by inline style, and Word's tabs", () => {
		expect(
			safeClipboardHtml(
				'<b style="font-weight:normal"><span style="font-weight:700">B</span><span style="font-style:italic;text-decoration:underline line-through">I</span></b>'
			)
		).toBe("<p><b>B</b><i><u><s>I</s></u></i></p>")
		expect(safeClipboardHtml("<p>a<span style='mso-tab-count:2'>&nbsp; </span>b</p>")).toBe(
			"<p>a<span data-fo-tab></span><span data-fo-tab></span>b</p>"
		)
		expect(safeClipboardHtml("<pre>a  b</pre>")).toBe("<pre>a  b</pre>")
		expect(safeClipboardHtml("<pre>line1\nline2\n\tindented\n</pre>")).toBe(
			"<pre>line1</pre><pre>line2</pre><pre><span data-fo-tab></span>indented</pre>"
		)
	})

	it("keeps the spaces and lines of white-space: pre-wrap, inherited and reset by element", () => {
		expect(safeClipboardHtml('<div style="white-space:pre-wrap">line one\nline  two\n\nline\tthree</div>')).toBe(
			"<p>line one</p><p data-fo-space>line  two</p><p></p><p>line<span data-fo-tab></span>three</p>"
		)
		// What browsers write: the style on an inline element.
		expect(safeClipboardHtml('<p><span style="color: red; white-space: pre-wrap;">  a <b>b </b></span></p>\n<p>c   d</p>')).toBe(
			"<p data-fo-space>  a <b>b </b></p><p>c   d</p>"
		)
		expect(safeClipboardHtml('<span style="white-space-collapse: preserve; text-wrap: nowrap">a  b</span>')).toBe(
			"<p data-fo-space>a  b</p>"
		)
		expect(safeClipboardHtml('<span style="white-space: preserve nowrap">a\nb</span>')).toBe("<p>a</p><p>b</p>")
		expect(safeClipboardHtml('<div style="white-space:break-spaces"><p style="white-space:normal">a  b\nc</p></div>')).toBe(
			"<p>a  b\nc</p>"
		)
		expect(safeClipboardHtml('<div style="white-space:pre-wrap"><p style="white-space:nowrap">a\nb</p></div>')).toBe("<p>a\nb</p>")
		expect(safeClipboardHtml('<pre style="white-space:pre-wrap">a  b\nc</pre>')).toBe("<pre>a  b</pre><pre>c</pre>")
		expect(safeClipboardHtml('<pre style="white-space:normal">a  b\nc</pre>')).toBe("<p>a  b\nc</p>")
	})

	it("keeps the lines of white-space: pre-line, not its spaces", () => {
		expect(safeClipboardHtml('<div style="white-space:pre-line">a  b\n  c\n\nd</div>')).toBe("<p>a  b</p><p>  c</p><p></p><p>d</p>")
	})

	it("makes no paragraph of white space between the blocks of a white-space: pre-wrap container", () => {
		expect(safeClipboardHtml('<div style="white-space:pre-wrap">\n  <p>a</p>\n  <!-- c -->\n<p>b</p>\n</div>')).toBe("<p>a</p><p>b</p>")
		expect(safeClipboardHtml('<div style="white-space:pre-wrap"><b>a</b>\n<i>b\n</i>\n<b>c</b></div>')).toBe(
			"<p><b>a</b></p><p><i>b</i></p><p></p><p><b>c</b></p>"
		)
	})

	it("collapses the ordinary white space beside kept spaces in one paragraph", () => {
		expect(safeClipboardHtml('<p>\n  a\n  b <span style="white-space:pre">c  d</span>\n  <i> e\n</i>\n</p>')).toBe(
			"<p data-fo-space>a b c  d <i>e</i></p>"
		)
	})

	it("collapses the source indentation beside a paragraph another editor's copy left its mark on", () => {
		const copied = '<p data-pm-slice="1 1 []">a  b </p>'

		expect(safeClipboardHtml(`<h2>\n        Title\n      </h2>${copied}`)).toBe("<p>Title</p><p data-fo-space>a  b </p>")
		expect(safeClipboardHtml(`${copied}<p>\n  one\n  <b>two\n  </b>\n  three<br>\n  four\n</p>`)).toBe(
			"<p data-fo-space>a  b </p><p>one <b>two </b>three<br>four</p>"
		)
		expect(safeClipboardHtml(`${copied}<p>one<i>\n  two</i></p>`)).toBe("<p data-fo-space>a  b </p><p>one<i> two</i></p>")
	})

	it("collapses white-space: normal content of a pre element", () => {
		expect(safeClipboardHtml('<pre>a\n<span style="white-space:normal">x\n  y</span></pre>')).toBe("<pre>a</pre><pre>x y</pre>")
		expect(
			safeClipboardHtml('<pre>a  <span style="white-space:normal">\n x\n </span>\n<b style="white-space:normal"> y </b></pre>')
		).toBe("<pre>a   x</pre><pre><b>y</b></pre>")
	})

	it("keeps the spaces of a pre element in a table pasted as text, whatever its other cells hold", () => {
		const cells = (other: string): string => `<table><tr><td><pre>a  b</pre></td><td>${other}</td></tr></table>`

		expect(safeClipboardHtml(cells('<span style="white-space:pre-wrap">x  y</span>'))).toBe(
			"<p data-fo-space>a  b<span data-fo-tab></span>x  y</p>"
		)
		expect(safeClipboardHtml(cells("\n x\n  y "))).toBe("<p data-fo-space>a  b<span data-fo-tab></span>x y</p>")
	})

	it("keeps headings, list items and table cells of white-space: pre-wrap content", () => {
		const rich = { direct: true, links: true, headings: true, lists: true, tables: true }

		expect(
			safeClipboardHtml(
				'<div style="white-space:pre-wrap"><h2>a  b</h2><ul><li>c  d</li></ul><table><tr><td>e  f\ng</td></tr></table></div>',
				rich
			)
		).toBe(
			'<p data-fo-space data-fo-h="2">a  b</p><p data-fo-space data-fo-list="bullet" data-fo-level="0" data-fo-group="l1">c  d</p>' +
				'<table data-fo-cols="1"><tr><td><p data-fo-space>e  f</p><p>g</p></td></tr></table>'
		)
		expect(
			safeClipboardHtml(
				'<table><tr style="white-space:pre-wrap"><td>e  f\ng</td><td style="white-space:normal">\n h\n </td></tr></table>'
			)
		).toBe("<p data-fo-space>e  f<br>g<span data-fo-tab></span>h</p>")
	})

	it("reads the no-break spaces WebKit writes for ordinary ones as spaces, others as they are", () => {
		const space = '<span class="Apple-converted-space">\u00a0</span>'

		expect(safeClipboardHtml(`<span>See the${space}</span><a href="https://e.com">guide</a><u>${space}for</u> 10&nbsp;km`)).toBe(
			"<p>See the guide<u> </u><u>for</u> 10\u00a0km</p>"
		)
		expect(safeClipboardHtml('a<span class="Apple-converted-space">\u00a0\u00a0</span>b')).toBe("<p>a\u00a0\u00a0b</p>")
		expect(safeClipboardHtml(`<p>${space}</p><p>a</p>`)).toBe("<p></p><p>a</p>")
	})

	it("pastes its own copy into another document with its spaces, tabs and lines", async () => {
		const source = await pagedEditor(
			buildDocx({
				body:
					p("One.  Two   three") +
					p("    indented code") +
					'<w:p><w:r><w:t>a</w:t><w:tab/><w:t xml:space="preserve">b </w:t></w:r></w:p>' +
					p("end")
			})
		)
		const sink = new EditSink(source.editor, host, { label: "Document", caretClientRect: () => undefined })

		sink.selectAll()

		const html = sink.clipboardContent()?.html ?? ""

		sink.destroy()

		// Copies by drag hold ProseMirror's mark alone.
		for (const copied of [
			html,
			html.replace(/ data-fo-copy="[^"]*"/, ""),
			`<html>\n<body>\n<!--StartFragment-->${html}<!--EndFragment-->\n</body></html>`
		]) {
			const { editor } = await pagedEditor(DOC)
			const other = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

			select(other, paragraphStart(editor, 1), paragraphStart(editor, 1))
			expect(other.paste({ html: copied })).toBe(true)
			expect(paragraphs(editor)).toEqual([
				"Alpha beta gamma",
				"One.  Two   three",
				"    indented code",
				"a\tb ",
				"endSecond paragraph"
			])
			other.destroy()
			editor.dispose()
		}

		source.editor.dispose()
	})

	it("copies text whose underline is turned off without one", async () => {
		const run = (style: string, text: string): string => `<w:r><w:rPr><w:u w:val="${style}"/></w:rPr><w:t>${text}</w:t></w:r>`
		const { editor } = await pagedEditor(buildDocx({ body: `<w:p>${run("none", "off")}${run("single", "on")}</w:p>` }))
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		sink.selectAll()

		const shown = document.createElement("div")

		shown.innerHTML = sink.clipboardContent()?.html ?? ""
		expect([...shown.querySelectorAll("u")].map(node => node.textContent)).toEqual(["on"])
		sink.destroy()
		editor.dispose()
	})

	it("gives the middle lines of pasted text the properties of the paragraph at the caret", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body: p("OneTwo", '<w:pStyle w:val="Quote"/><w:pageBreakBefore/><w:ind w:left="720"/><w:jc w:val="center"/>') + p("Next")
			})
		)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		select(sink, 4, 4)
		expect(sink.paste({ text: "1\n2\n3\n4", textOnly: true })).toBe(true)
		expect(paragraphs(editor)).toEqual(["One1", "2", "3", "4Two", "Next"])

		for (const index of [0, 1, 2, 3]) {
			const { styleId, align, indent } = editor.state.doc.child(index).attrs

			expect({ styleId, align, indent }).toEqual({
				styleId: "Quote",
				align: "center",
				indent: editor.state.doc.child(0).attrs["indent"]
			})
		}

		expect([0, 1, 2, 3].map(index => editor.state.doc.child(index).attrs["pageBreakBefore"])).toEqual([true, null, null, null])
		sink.destroy()
		editor.dispose()
	})

	it("keeps a page break before a paragraph only before its first part when a paste splits it", async () => {
		const breaks = (editor: PagedEditor): [string, unknown][] => {
			const out: [string, unknown][] = []

			editor.state.doc.forEach(node => out.push([node.textContent, node.attrs["pageBreakBefore"] ?? null]))

			return out
		}
		const paste = async (from: number, to: number, content: { text?: string; html?: string }, tracked = false, value = "") => {
			const { editor, context } = await pagedEditor(
				buildDocx({ body: p("OneTwo", `<w:pageBreakBefore${value}/>`) + p("Next", "<w:pageBreakBefore/>") })
			)
			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

			context.identity.author = "T"
			context.review.tracking = tracked
			select(sink, from, to)
			expect(sink.paste(content)).toBe(true)

			const out = breaks(editor)

			sink.destroy()
			editor.dispose()

			return out
		}
		const lines = { html: "<p>1</p><p>2</p>" }
		const next = ["Next", true]

		expect(await paste(4, 4, lines)).toEqual([["One1", true], ["2Two", null], next])
		expect(await paste(4, 4, lines, true)).toEqual([["One1", true], ["2Two", null], next])
		expect(await paste(1, 1, lines)).toEqual([["1", true], ["2OneTwo", null], next])
		expect(await paste(4, 4, { html: "<h1>1</h1><h1>2</h1>" })).toEqual([["One1", true], ["2", null], ["Two", null], next])
		expect(await paste(4, 4, { html: "<p>1</p><table><tr><td>A</td></tr></table>" })).toEqual([
			["One1", true],
			["A", null],
			["Two", null],
			next
		])
		// The text after the selection is of another paragraph, or the paste stands whole before it: its break stays.
		expect(await paste(4, 10, lines)).toEqual([
			["One1", true],
			["2ext", true]
		])
		expect(await paste(1, 1, { html: "<h1>1</h1><h1>2</h1>" })).toEqual([["1", null], ["2", null], ["OneTwo", true], next])
		// One turned off stays off, whatever the style says.
		expect(await paste(4, 4, { text: "1\n2\n3" }, false, ' w:val="0"')).toEqual([["One1", false], ["2", false], ["3Two", false], next])
	})

	it("pastes lines into a range open to edits that ends in a paragraph with a page break before it", async () => {
		for (const content of [{ html: "<p>1</p><p>2</p>" }, { text: "1\n2" }]) {
			const { editor } = await pagedEditor(
				buildDocx({
					body: '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:permStart w:id="1" w:edGrp="everyone"/><w:r><w:t>OneTwo</w:t></w:r><w:permEnd w:id="1"/></w:p>',
					settings: '<w:documentProtection w:edit="readOnly" w:enforcement="1"/>'
				})
			)
			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
			let caret = 0

			editor.state.doc.descendants((node, pos) => {
				if (node.isText) caret = pos + 3
			})
			select(sink, caret, caret)
			expect(sink.paste(content)).toBe(true)
			expect(paragraphs(editor)).toEqual(["One1", "2Two"])
			sink.destroy()
			editor.dispose()
		}
	})

	// A paste opens into the paragraph at the caret: its last paragraph ends with the text after the caret.
	it("pastes paragraphs around a table, the table as a table", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 1)

		select(sink, start, start)
		expect(sink.paste({ html: "<p>AAA</p><table><tbody><tr><td>CCC</td><td>DDD</td></tr></tbody></table><p>BBB</p>" })).toBe(true)
		expect(paragraphs(editor)).toEqual(["Alpha beta gamma", "AAA", "BBBSecond paragraph"])
		expect(tables(editor)).toEqual([[["CCC", "DDD"]]])
		sink.destroy()
	})

	it("pastes preformatted text line by line, keeping its spaces and tabs", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		select(sink, paragraphStart(editor, 1), paragraphStart(editor, 1))
		expect(sink.paste({ html: "<pre>line1\nline2  two\n\tindented\n</pre>" })).toBe(true)
		expect(paragraphs(editor)).toEqual(["Alpha beta gamma", "line1", "line2  two", "\tindentedSecond paragraph"])
		sink.destroy()
	})

	it("pastes Word's HTML", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 1)

		select(sink, start, start)
		expect(
			sink.paste({
				html:
					'<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><meta charset=utf-8><style>p.MsoNormal{margin:0}</style></head>' +
					"<body lang=EN-US><!--StartFragment--><div class=WordSection1><p class=MsoNormal><span>AAA <b>intro</b></span></p>\n" +
					"<table class=MsoTableGrid border=1><tr><td><p class=MsoNormal><span>CCC cell</span></p></td>\n<td><p class=MsoNormal><b>DDD cell</b></p></td></tr></table>\n" +
					"<p class=MsoNormal><o:p>&nbsp;</o:p></p><p class=MsoNormal>BBB<span style='mso-tab-count:1'>&nbsp;&nbsp; </span>after</p></div><!--EndFragment--></body></html>"
			})
		).toBe(true)
		expect(paragraphs(editor)).toEqual(["Alpha beta gamma", "AAA intro", "", "BBB\tafterSecond paragraph"])
		expect(tables(editor)).toEqual([[["CCC cell", "DDD cell"]]])

		let bold = ""

		editor.state.doc.descendants(node => {
			if (node.isText && node.marks.some(mark => mark.type.name === "bold")) bold += `${node.text ?? ""}|`
		})
		expect(bold).toBe("intro|DDD cell|")
		sink.destroy()
	})

	it("pastes Google Docs' HTML without making everything bold", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 1)

		select(sink, start, start)
		expect(
			sink.paste({
				html:
					'<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><p dir="ltr"><span style="font-weight:400">AAA intro</span></p>' +
					'<div dir="ltr"><table><colgroup><col width="100"></colgroup><tbody><tr><td><p dir="ltr"><span style="font-weight:700">CCC</span></p></td>' +
					'<td><p dir="ltr"><span style="font-style:italic">DDD</span></p></td></tr></tbody></table></div><p dir="ltr"><span>BBB after</span></p></b>'
			})
		).toBe(true)
		expect(paragraphs(editor)).toEqual(["Alpha beta gamma", "AAA intro", "BBB afterSecond paragraph"])
		expect(tables(editor)).toEqual([[["CCC", "DDD"]]])

		const marked: string[] = []

		editor.state.doc.descendants(node => {
			const names = node.marks.map(mark => mark.type.name).filter(name => name !== "run")

			if (node.isText && names.length > 0) marked.push(`${node.text ?? ""}:${names.join(",")}`)
		})
		expect(marked).toEqual(["CCC:bold", "DDD:italic"])
		sink.destroy()
	})

	it("copies a paragraph and a table and pastes the HTML back as a paragraph and a table", async () => {
		const { editor } = await pagedEditor(TABLE_DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const doc = editor.state.doc
		const intro = paragraphStart(editor, 0)
		let lastCellEnd = -1

		doc.descendants((node, pos) => {
			if (node.type.name === "paragraph" && node.textContent === "Four") lastCellEnd = pos + 1 + node.content.size
		})
		select(sink, intro + 6, lastCellEnd)

		const content = sink.clipboardContent()

		expect(content?.text).toBe("text\nOne\tTwo\nThree\tFour")

		const outro = paragraphStart(editor, 2)

		select(sink, outro, outro)
		expect(sink.paste({ html: content?.html ?? "" })).toBe(true)
		expect(paragraphs(editor)).toEqual(["Intro text", "text", "Outro text"])
		expect(tables(editor)).toEqual([
			[
				["One", "Two"],
				["Three", "Four"]
			],
			[
				["One", "Two"],
				["Three", "Four"]
			]
		])
		sink.destroy()
	})

	it("selects all", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		expect(sink.selectAll()).toBe(true)
		expect(editor.selection().from).toBe(0)
		expect(editor.selection().to).toBe(editor.state.doc.content.size)
		sink.destroy()
	})
})

// A Wingdings check mark (F0FC, U+2713 as shown) inserted with Insert > Symbol, and a Wingdings pencil (F021, U+1F589,
// a surrogate pair) under a comment.
const SYMBOL_DOC = buildDocx({
	body:
		'<w:p><w:r><w:t xml:space="preserve">Done </w:t></w:r><w:r><w:sym w:font="Wingdings" w:char="F0FC"/></w:r>' +
		'<w:r><w:t xml:space="preserve"> end</w:t></w:r></w:p>' +
		'<w:p><w:r><w:t xml:space="preserve">Write </w:t></w:r><w:commentRangeStart w:id="0"/><w:r><w:sym w:font="Wingdings" w:char="F021"/></w:r>' +
		'<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r><w:r><w:t xml:space="preserve"> here</w:t></w:r></w:p>' +
		p("Third paragraph"),
	comments: '<w:comment w:id="0" w:author="Bo"><w:p><w:r><w:t>Pencil</w:t></w:r></w:p></w:comment>'
})

function symbols(editor: PagedEditor): { char: unknown; font: unknown }[] {
	const out: { char: unknown; font: unknown }[] = []

	editor.state.doc.descendants(node => {
		if (node.type.name === "symbol") out.push({ char: node.attrs["char"], font: node.attrs["font"] })

		return true
	})

	return out
}

describe("EditSink clipboard of symbol-font characters", () => {
	let host: HTMLDivElement

	beforeEach(() => {
		host = document.createElement("div")
		document.body.appendChild(host)
	})

	afterEach(() => host.remove())

	it("copies a symbol as the character it shows, reads it so, and pastes the HTML back as the symbol", async () => {
		const { editor } = await pagedEditor(SYMBOL_DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 0)

		select(sink, start, start + "Done ✓ end".length)

		const content = sink.clipboardContent()
		const shown = document.createElement("div")

		shown.innerHTML = content?.html ?? ""
		expect(content?.text).toBe("Done \u2713 end")
		expect(shown.textContent).toContain("Done \u2713 end")
		expect(shown.textContent).not.toContain("\uf0fc")
		// What assistive technology reads in the sink.
		expect(sink.view.dom.textContent).toContain("Done \u2713 end")
		expect(sink.view.dom.textContent).not.toContain("\uf0fc")

		const third = paragraphStart(editor, 2)

		select(sink, third, third)
		expect(sink.paste({ html: content?.html ?? "" })).toBe(true)
		expect(symbols(editor)).toEqual([
			{ char: 0xf0fc, font: "Wingdings" },
			{ char: 0xf021, font: "Wingdings" },
			{ char: 0xf0fc, font: "Wingdings" }
		])
		expect(paragraphs(editor)[2]).toBe("Done  endThird paragraph")
		sink.destroy()
	})

	it("keeps a pasted symbol's code and font as attribute values only", () => {
		expect(safeClipboardHtml('<span data-fo-sym="61692" data-fo-sym-font="W&quot;><img src=x>">x</span>')).toBe(
			'<p><span data-fo-sym="61692" data-fo-sym-font="W&quot;&gt;&lt;img src=x&gt;"></span></p>'
		)
		expect(safeClipboardHtml('<span data-fo-sym="99999999">x</span>')).toBe("<p>x</p>")
	})

	it("moves a comment on a symbol a cut takes when its text is pasted back", async () => {
		const { editor } = await pagedEditor(SYMBOL_DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const store = docxComments(editor)
		const second = paragraphStart(editor, 1)
		const end = second + editor.state.doc.child(1).content.size

		select(sink, second, end)

		const content = sink.clipboardContent()

		expect(content?.text).toBe("Write \u{1f589} here")
		expect(sink.deleteSelection()).toBe(true)
		expect(store.threads()).toEqual([])

		const third = paragraphStart(editor, 2)

		select(sink, third, third)
		expect(sink.paste({ text: content?.text ?? "" })).toBe(true)
		expect(store.threads().map(thread => thread.id)).toEqual(["0"])
		sink.destroy()
	})
})

describe("EditSink paste of note references and Delete before a section break", () => {
	let host: HTMLDivElement

	beforeEach(() => {
		host = document.createElement("div")
		document.body.appendChild(host)
	})

	afterEach(() => host.remove())

	const SEPARATORS =
		'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
		'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
	const NOTE_BODY = '<w:p><w:r><w:t>One</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' + p("Two")
	const noteRefs = (editor: PagedEditor): number => {
		let count = 0

		editor.state.doc.descendants(node => {
			if (node.type === docxSchema.nodes.note_ref) count++

			return !node.isInline
		})

		return count
	}

	// The first paragraph (its note reference) pasted at the end, through the sink's view as a paste lands there.
	const pasteFirst = (editor: PagedEditor, sink: EditSink): void => {
		const doc = sink.view.state.doc
		const context = editor.body.session.context
		const part = editor.body.session.story.part.index
		const slice = freshSlice(doc.slice(1, doc.child(0).nodeSize - 1), sourceCopies(context), part, part, true)
		const at = doc.content.size - 1

		sink.view.dispatch(sink.view.state.tr.replaceRange(at, at, slice).setMeta("uiEvent", "paste"))
	}

	it("pastes a note reference as a copy of its note, and refuses one whose note cannot be copied whole", async () => {
		const whole =
			'<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> Note</w:t></w:r></w:p></w:footnote>'
		const locked =
			'<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> Note</w:t></w:r></w:p>' +
			'<w:sdt><w:sdtPr><w:id w:val="5"/><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>Locked</w:t></w:r></w:p></w:sdtContent></w:sdt></w:footnote>'

		for (const note of [whole, locked]) {
			const { editor } = await pagedEditor(buildDocx({ body: NOTE_BODY, footnotes: SEPARATORS + note }))
			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
			const before = editor.state.doc

			pasteFirst(editor, sink)

			if (note === whole) expect(noteRefs(editor)).toBe(2)
			else expect(editor.state.doc).toBe(before)

			sink.destroy()
			editor.dispose()
		}
	})

	it("deletes the section break with Delete at the end of the paragraph ending a section", async () => {
		const page =
			'<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'

		for (const tracked of [false, true]) {
			const { editor, context } = await pagedEditor(
				buildDocx({
					body:
						p("One") +
						`<w:p><w:pPr><w:sectPr>${page}</w:sectPr></w:pPr><w:r><w:t>Breaker</w:t></w:r></w:p>` +
						p("Two") +
						`<w:sectPr>${page}</w:sectPr>`
				})
			)
			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
			const end = paragraphStart(editor, 1) + "Breaker".length

			context.identity.author = "T"
			context.review.tracking = tracked
			select(sink, end, end)
			sink.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }))
			await editor.whenSettled()

			const breaks = (): number => {
				let count = 0

				editor.state.doc.forEach(node => {
					if (node.attrs["sectPr"] !== -1) count++
				})

				return count
			}

			// Untracked the paragraphs join and the break goes; tracked its paragraph mark is recorded as deleted.
			if (tracked) expect(editor.state.doc.child(1).attrs["revision"]).not.toBe(0)
			else {
				expect(breaks()).toBe(0)
				expect(paragraphs(editor)).toEqual(["One", "BreakerTwo"])
			}

			sink.destroy()
			editor.dispose()
		}
	})
	it("deletes the section break with Backspace at the start of the paragraph after it", async () => {
		const page =
			'<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'

		for (const tracked of [false, true]) {
			const { editor, context } = await pagedEditor(
				buildDocx({
					body:
						p("One") +
						`<w:p><w:pPr><w:sectPr>${page}</w:sectPr></w:pPr><w:r><w:t>Breaker</w:t></w:r></w:p>` +
						p("Two") +
						`<w:sectPr>${page}</w:sectPr>`
				})
			)
			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
			const end = paragraphStart(editor, 2)

			context.identity.author = "T"
			context.review.tracking = tracked
			select(sink, end, end)
			sink.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }))
			await editor.whenSettled()

			const breaks = (): number => {
				let count = 0

				editor.state.doc.forEach(node => {
					if (node.attrs["sectPr"] !== -1) count++
				})

				return count
			}

			// Untracked the paragraphs join and the break goes; tracked its paragraph mark is recorded as deleted.
			if (tracked) expect(editor.state.doc.child(1).attrs["revision"]).not.toBe(0)
			else {
				expect(breaks()).toBe(0)
				expect(paragraphs(editor)).toEqual(["One", "BreakerTwo"])
			}

			sink.destroy()
			editor.dispose()
		}
	})
})

describe("pictures cut or copied and pasted inside the document", () => {
	const PICTURE =
		'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="457200" cy="228600"/><wp:docPr id="7" name="Picture 7"/>' +
		'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="a.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
		'<pic:blipFill><a:blip r:embed="rIdPic"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="457200" cy="228600"/></a:xfrm>' +
		'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
	const BOX =
		'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>' +
		'<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		'<wp:extent cx="2743200" cy="914400"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapSquare wrapText="bothSides"/>' +
		'<wp:docPr id="3" name="Text Box 3"/><wp:cNvGraphicFramePr/>' +
		'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>' +
		'<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2743200" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>' +
		"<wps:txbx><w:txbxContent><w:p><w:r><w:t>Boxed</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>"
	const text = (value: string): string => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`
	const withPicture = (drawing = PICTURE): Uint8Array =>
		buildDocx({
			body:
				`<w:p>${text("Alpha ")}${drawing}${text(" beta")}</w:p>${p("Second")}` +
				'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
			headers: { rIdH: p("Head") },
			...(drawing === PICTURE
				? {
						relationships: [{ id: "rIdPic", type: "image", target: "media/a.png" }],
						parts: [{ name: "word/media/a.png", data: png(48, 24) }]
					}
				: {})
		})
	let host: HTMLDivElement

	beforeEach(() => {
		host = document.createElement("div")
		document.body.appendChild(host)
	})

	afterEach(() => host.remove())

	interface Opened {
		readonly sink: EditSink
		readonly editor: PagedEditor
		readonly refused: string[]
		// The saved document, header and media parts.
		saved(): Promise<{ readonly body: string; readonly header: string; readonly media: number }>
	}

	async function open(bytes: Uint8Array): Promise<Opened> {
		const { editor, pkg, context } = await pagedEditor(bytes)
		const refused: string[] = []

		editor.onRefused(reason => refused.push(reason))

		return {
			editor,
			sink: new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined }),
			refused,
			async saved() {
				await settle(editor)

				const files = unzipSync((await saveDocx({ pkg, context, sessions: editor.sessions })).bytes as Uint8Array)

				return {
					body: strFromU8(files["word/document.xml"] as Uint8Array),
					header: strFromU8(files["word/header1.xml"] as Uint8Array),
					media: Object.keys(files).filter(name => name.startsWith("word/media/")).length
				}
			}
		}
	}

	// A document with the picture inserted by the editor in place of the source's.
	async function openInserted(): Promise<Opened> {
		const opened = await open(withPicture(""))

		select(opened.sink, 7, 7)
		expect(await opened.editor.execute({ type: "image.insert", media: opened.editor.addMedia(png(48, 24)) as number })).toBe(true)

		return opened
	}

	function drawings(editor: PagedEditor): number[] {
		const out: number[] = []

		editor.state.doc.descendants((node, pos) => {
			if (node.type === docxSchema.nodes.drawing) out.push(pos)
		})

		return out
	}

	const drawingCount = (xml: string): number => (xml.match(/<w:drawing>/g) ?? []).length

	// Copies or cuts the picture alone, or the text around it too; what the clipboard holds then.
	function take(opened: Opened, whole: boolean, cut: boolean): { html: string; text: string } {
		const { sink, editor } = opened
		const at = drawings(editor)[0] ?? -1
		const doc = sink.view.state.doc

		sink.view.dispatch(
			sink.view.state.tr.setSelection(whole ? TextSelection.create(doc, at - 2, at + 3) : NodeSelection.create(doc, at))
		)

		const content = sink.clipboardContent()

		if (content === undefined) throw new Error("nothing copied")
		if (cut) expect(sink.deleteSelection()).toBe(true)

		return content
	}

	function pasteLast(opened: Opened, content: { html: string; text: string }): void {
		const end = opened.sink.view.state.doc.content.size - 1

		select(opened.sink, end, end)
		expect(opened.sink.paste(content)).toBe(true)
	}

	it("moves a picture of the file or an inserted one with a cut, alone or with the text around it", async () => {
		for (const inserted of [false, true]) {
			for (const whole of [false, true]) {
				const opened = await (inserted ? openInserted() : open(withPicture()))
				const content = take(opened, whole, true)

				expect(drawings(opened.editor)).toHaveLength(0)
				pasteLast(opened, content)
				expect(paragraphs(opened.editor)).toEqual(whole ? ["Alpheta", "Seconda  b"] : ["Alpha  beta", "Second"])
				expect(opened.refused).toEqual([])

				const { body, media } = await opened.saved()

				expect(drawingCount(body)).toBe(1)
				expect(body.indexOf("<w:drawing>")).toBeGreaterThan(body.indexOf("Second"))
				expect(media).toBe(1)
				opened.sink.destroy()
			}
		}
	})

	it("never pastes a second drawing of the file's picture, and says so", async () => {
		// Pasted twice, the cut undone, and a plain copy.
		for (const how of ["twice", "undone", "copy"] as const) {
			for (const whole of [false, true]) {
				const opened = await open(withPicture())
				const content = take(opened, whole, how !== "copy")

				if (how === "twice") pasteLast(opened, content)
				else if (how === "undone") expect(await opened.editor.execute({ type: "history.undo" })).toBe(true)

				expect(opened.refused).toEqual([])
				pasteLast(opened, content)
				expect(opened.refused).toEqual(["protected"])
				expect(opened.editor.state.doc.lastChild?.textContent).toBe(
					!whole ? "Second" : how === "twice" ? "Seconda  ba  b" : "Seconda  b"
				)

				const { body, media } = await opened.saved()

				expect(drawingCount(body)).toBe(1)
				expect(media).toBe(1)
				opened.sink.destroy()
			}
		}
	})

	it("keeps the file's picture pasted over itself", async () => {
		for (const whole of [false, true]) {
			const opened = await open(withPicture())
			const content = take(opened, whole, false)

			expect(opened.sink.paste(content)).toBe(true)
			expect(opened.refused).toEqual([])
			expect(paragraphs(opened.editor)).toEqual(["Alpha  beta", "Second"])

			const { body, media } = await opened.saved()

			expect([drawingCount(body), media]).toEqual([1, 1])
			opened.sink.destroy()
		}
	})

	it("pastes an inserted picture as often as asked, each with a drawing id of its own", async () => {
		const opened = await openInserted()
		const content = take(opened, false, false)

		pasteLast(opened, content)
		pasteLast(opened, content)
		expect(opened.refused).toEqual([])

		const { body, media } = await opened.saved()

		expect(drawingCount(body)).toBe(3)
		expect(new Set(body.match(/<wp:docPr id="\d+"/g)).size).toBe(3)
		expect(media).toBe(1)
		opened.sink.destroy()
	})

	it("keeps what a tracked cut leaves standing, and pastes an inserted picture as an insertion", async () => {
		for (const inserted of [false, true]) {
			const opened = await (inserted ? openInserted() : open(withPicture()))
			const context = opened.editor.body.session.context

			context.identity.author = "Ann"
			context.review.tracking = true
			pasteLast(opened, take(opened, true, true))
			expect(opened.refused).toEqual(inserted ? [] : ["protected"])
			expect(drawingCount((await opened.saved()).body)).toBe(inserted ? 2 : 1)
			expect(await opened.editor.execute({ type: "review.rejectAll" })).toBe(true)
			expect(paragraphs(opened.editor)).toEqual(["Alpha  beta", "Second"])

			const { body } = await opened.saved()

			expect(drawingCount(body)).toBe(1)
			expect(body.indexOf("<w:drawing>")).toBeLessThan(body.indexOf("Second"))
			opened.sink.destroy()
		}
	})

	it("goes back and forth with undo and redo of the cut and the paste", async () => {
		const opened = await open(withPicture())
		const { editor } = opened
		const before = editor.state.doc

		pasteLast(opened, take(opened, true, true))

		const after = editor.state.doc

		for (const type of ["history.undo", "history.undo"] as const) expect(await editor.execute({ type })).toBe(true)

		expect(editor.state.doc.eq(before)).toBe(true)

		for (const type of ["history.redo", "history.redo"] as const) expect(await editor.execute({ type })).toBe(true)

		expect(editor.state.doc.eq(after)).toBe(true)
		expect(drawingCount((await opened.saved()).body)).toBe(1)
		opened.sink.destroy()
	})

	it("moves a text box with a cut in its story, and never copies one", async () => {
		for (const cut of [true, false]) {
			const opened = await open(withPicture(BOX))

			pasteLast(opened, take(opened, false, cut))
			expect(opened.refused).toEqual(cut ? [] : ["protected"])

			const { body } = await opened.saved()

			expect(body.match(/Boxed/g)).toHaveLength(1)
			expect(body.indexOf("Boxed") > body.indexOf("Second")).toBe(cut)
			opened.sink.destroy()
		}
	})

	it("pastes an inserted picture into a header, not the file's (its relationship is the body's)", async () => {
		for (const inserted of [false, true]) {
			const opened = await (inserted ? openInserted() : open(withPicture()))
			const { editor } = opened
			const content = take(opened, true, true)
			const story = editor.edits.model.stories.find(entry => entry.kind === "header")

			expect(editor.enterStory(story?.index ?? -1, -1)).toBe(true)
			pasteLast(opened, content)
			expect(opened.refused).toEqual(inserted ? [] : ["protected"])
			expect(editor.session.state.doc.textContent).toBe("Heada  b")

			const { body, header } = await opened.saved()

			expect([drawingCount(body), drawingCount(header)]).toEqual([0, inserted ? 1 : 0])

			// Back in the body the cut still holds it.
			editor.exitStory()
			pasteLast(opened, content)
			expect(drawingCount((await opened.saved()).body)).toBe(1)
			opened.sink.destroy()
		}
	})

	it("keeps the media of a copied picture while the clipboard alone holds it", async () => {
		const opened = await openInserted()
		const { editor, sink } = opened
		const context = editor.body.session.context
		const release = (): void => {
			releaseUnusedMedia(
				context,
				editor.sessions.map(session => session.state)
			)
		}
		const content = take(opened, false, false)

		// The insertion undone, and forgotten by the next edit.
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		sink.view.dispatch(sink.view.state.tr.insertText("x", 1))
		release()
		pasteLast(opened, content)
		expect(opened.refused).toEqual([])

		const { body, media } = await opened.saved()

		expect([drawingCount(body), media]).toEqual([1, 1])

		// Another copy lets go of it.
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		sink.view.dispatch(sink.view.state.tr.insertText("y", 1))
		select(sink, 1, 2)
		sink.clipboardContent()
		release()
		expect(context.media.bytes(1)).toBeUndefined()
		sink.destroy()
	})
})
