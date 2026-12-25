// @vitest-environment happy-dom
import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { EditSink } from "@filen/office/react/docx/editor"
import { saveDocx } from "@filen/office/core/docx/write"
import { cssColor, cssFont, cssSize, safeClipboardHtml, type RichPaste } from "../react/docx/edit/clipboard"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor } from "./pagedDomFixtures"

const DOC = buildDocx({ body: p("Alpha beta gamma") + p("Second paragraph", '<w:jc w:val="right"/>') })
const EMPTY_LINE = buildDocx({ body: p("Alpha beta gamma") + "<w:p/>" + p("Last") })
const SECTION_END = buildDocx({ body: p("Alpha") + p("", '<w:sectPr><w:type w:val="nextPage"/></w:sectPr>') + p("After") })
const RICH: RichPaste = { direct: true, links: true, headings: true, lists: true, tables: true }

const FOREIGN =
	'<h2 style="text-align:center">Title</h2>' +
	"<ul><li>one</li><li>two<ul><li>deep</li></ul></li></ul><ol><li>first</li></ol>" +
	'<p><a href="https://example.com/x">link</a> <a href="javascript:alert(1)">bad</a> ' +
	'<span style="color:#ff0000;font-size:14pt;font-family:Arial,sans-serif">red</span></p>' +
	'<table><tr><td rowspan="2">A</td><td colspan="2">B</td></tr><tr><td>C</td><td>D</td></tr></table><p>BBB</p>'

function select(sink: EditSink, from: number, to: number): void {
	sink.view.dispatch(sink.view.state.tr.setSelection(TextSelection.create(sink.view.state.doc, from, to)))
}

function paragraphStart(editor: PagedEditor, index: number): number {
	let found = -1

	editor.state.doc.forEach((_node, offset, k) => {
		if (k === index) found = offset + 1
	})

	return found
}

// The top-level paragraph whose text is `text`.
function paragraph(editor: PagedEditor, text: string): Node {
	let found: Node | undefined

	editor.state.doc.forEach(node => {
		if (node.type.name === "paragraph" && node.textContent === text) found = node
	})

	if (found === undefined) throw new Error(`no paragraph "${text}"`)

	return found
}

// The marks of the text `text`, by name, with their attributes.
function marksOf(editor: PagedEditor, text: string): Record<string, Record<string, unknown>> {
	let out: Record<string, Record<string, unknown>> | undefined

	editor.state.doc.descendants(node => {
		if (node.isText && node.text === text) out = Object.fromEntries(node.marks.map(mark => [mark.type.name, mark.attrs]))

		return true
	})

	if (out === undefined) throw new Error(`no text "${text}"`)

	return out
}

function onlyTable(editor: PagedEditor): Node {
	let found: Node | undefined

	editor.state.doc.forEach(node => {
		if (node.type.name === "table") found = node
	})

	if (found === undefined) throw new Error("no table")

	return found
}

describe("pasting HTML from other programs", () => {
	let host: HTMLDivElement

	beforeEach(() => {
		host = document.createElement("div")
		document.body.appendChild(host)
	})

	afterEach(() => host.remove())

	it("keeps headings, lists, links, formatting and tables, and saves them", async () => {
		const { editor, pkg, context } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 1)

		select(sink, start, start)
		expect(sink.paste({ html: FOREIGN })).toBe(true)

		const title = paragraph(editor, "Title")

		expect(title.attrs["styleId"]).toBe("Heading2")
		expect(title.attrs["align"]).toBe("center")

		const one = paragraph(editor, "one")
		const two = paragraph(editor, "two")
		const deep = paragraph(editor, "deep")
		const first = paragraph(editor, "first")

		expect([one.attrs["ilvl"], two.attrs["ilvl"], deep.attrs["ilvl"], first.attrs["ilvl"]]).toEqual([0, 0, 1, 0])
		expect(new Set([one.attrs["numId"], two.attrs["numId"], deep.attrs["numId"]]).size).toBe(1)
		expect(first.attrs["numId"]).not.toBe(one.attrs["numId"])
		expect(editor.session.formats.listOf(one)?.kind).toBe("bullet")
		expect(editor.session.formats.listOf(first)?.kind).toBe("numbered")

		expect(marksOf(editor, "link")["link"]?.["target"]).toBe("https://example.com/x")
		expect(marksOf(editor, "link")["char_style"]?.["styleId"]).toBe("Hyperlink")
		expect(marksOf(editor, " bad ")["link"]).toBeUndefined()

		const red = marksOf(editor, "red")

		expect(red["color"]?.["value"]).toBe("FF0000")
		expect(red["size"]?.["value"]).toBe(28)
		expect(red["font"]?.["ascii"]).toBe("Arial")

		const table = onlyTable(editor)
		const cells = (row: number): unknown[][] => {
			const out: unknown[][] = []

			table.child(row).forEach(cell => out.push([cell.textContent, cell.attrs["colspan"], cell.attrs["vMerge"]]))

			return out
		}

		expect(cells(0)).toEqual([
			["A", 1, "restart"],
			["B", 2, null]
		])
		expect(cells(1)).toEqual([
			["", 1, "continue"],
			["C", 1, null],
			["D", 1, null]
		])
		// The text after the caret keeps its own paragraph's alignment.
		expect(paragraph(editor, "BBBSecond paragraph").attrs["align"]).toBe("right")

		const saved = await saveDocx({ pkg, context, sessions: editor.sessions })
		if (saved.bytes === undefined) throw new Error("not saved")

		const reopened = (await pagedEditor(saved.bytes)).editor

		expect(paragraph(reopened, "Title").attrs["styleId"]).toBe("Heading2")
		expect(reopened.session.formats.listOf(paragraph(reopened, "deep"))).toMatchObject({ kind: "bullet", ilvl: 1 })
		expect(reopened.session.formats.listOf(paragraph(reopened, "first"))?.kind).toBe("numbered")
		expect(marksOf(reopened, "link")["link"]?.["target"]).toBe("https://example.com/x")
		expect(marksOf(reopened, "red")["color"]?.["value"]).toBe("FF0000")
		expect(onlyTable(reopened).childCount).toBe(2)
		sink.destroy()
		reopened.dispose()
		editor.dispose()
	})

	it("reads Word's list paragraphs as bulleted and numbered items, without their bullet text", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 1)
		const item = (list: string, marker: string, text: string): string =>
			`<p class=MsoListParagraph style='mso-list:${list} level1 lfo${list.slice(1)}'><![if !supportLists]><span style='font-family:Symbol'>` +
			`<span style='mso-list:Ignore'>${marker}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp; </span></span></span><![endif]>${text}</p>`

		select(sink, start, start)
		expect(
			sink.paste({
				html: `<body>${item("l0", "·", "Apple")}${item("l0", "·", "Pear")}${item("l1", "1.", "Step")}<p class=MsoNormal>After</p></body>`
			})
		).toBe(true)

		const formats = editor.session.formats

		expect(formats.listOf(paragraph(editor, "Apple"))?.kind).toBe("bullet")
		expect(formats.listOf(paragraph(editor, "Pear"))?.numId).toBe(formats.listOf(paragraph(editor, "Apple"))?.numId)
		expect(formats.listOf(paragraph(editor, "Step"))?.kind).toBe("numbered")
		expect(paragraph(editor, "AfterSecond paragraph").attrs["numId"]).toBeNull()
		sink.destroy()
		editor.dispose()
	})

	it("reads Word's outline numbers as one numbered list, bullet letters as bullets", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 1)
		const item = (list: number, level: number, marker: string, text: string): string =>
			`<p class=MsoListParagraph style='mso-list:l${String(list)} level${String(level)} lfo${String(list)}'>` +
			`<span style='mso-list:Ignore'>${marker}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp; </span></span>${text}</p>`

		select(sink, start, start)
		expect(
			sink.paste({
				html:
					`<body>${item(1, 1, "1.", "A1")}${item(1, 2, "1.1.", "A2")}${item(1, 2, "1.2", "A3")}${item(1, 3, "1.2.a)", "A4")}` +
					`${item(2, 1, "1", "B1")}${item(2, 2, "1.1", "B2")}${item(2, 3, "10.1.1", "B3")}` +
					`${item(3, 1, "o", "C1")}${item(3, 2, "§", "C2")}${item(3, 3, "v", "C3")}<p class=MsoNormal>After</p></body>`
			})
		).toBe(true)

		const lists = (names: string[]): unknown[] =>
			names.map(name => {
				const list = editor.session.formats.listOf(paragraph(editor, name))

				return [list?.kind, list?.ilvl]
			})
		const ids = (names: string[]): number => new Set(names.map(name => paragraph(editor, name).attrs["numId"])).size

		expect(lists(["A1", "A2", "A3", "A4"])).toEqual([
			["numbered", 0],
			["numbered", 1],
			["numbered", 1],
			["numbered", 2]
		])
		expect(ids(["A1", "A2", "A3", "A4"])).toBe(1)
		expect(lists(["B1", "B2", "B3"])).toEqual([
			["numbered", 0],
			["numbered", 1],
			["numbered", 2]
		])
		expect(ids(["B1", "B2", "B3"])).toBe(1)
		expect(lists(["C1", "C2", "C3"])).toEqual([
			["bullet", 0],
			["bullet", 1],
			["bullet", 2]
		])
		sink.destroy()
		editor.dispose()
	})

	it("makes an empty paragraph a pasted heading, and joins a heading's text to text around the caret", async () => {
		const { editor } = await pagedEditor(EMPTY_LINE)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const empty = paragraphStart(editor, 1)

		select(sink, empty, empty)
		expect(sink.paste({ html: "<h1>Heading</h1>" })).toBe(true)
		expect(paragraph(editor, "Heading").attrs["styleId"]).toBe("Heading1")

		const middle = paragraphStart(editor, 0) + 5

		select(sink, middle, middle)
		expect(sink.paste({ html: "<h1>Inner</h1>" })).toBe(true)
		expect(paragraph(editor, "AlphaInner beta gamma").attrs["styleId"]).toBeNull()
		sink.destroy()
		editor.dispose()
	})

	it("pastes a whole paragraph into an empty paragraph that ends a section, keeping the section break", async () => {
		for (const [html, check] of [
			["<h1>H</h1>", (node: Node) => expect(node.attrs["styleId"]).toBe("Heading1")],
			['<p style="text-align:center">H</p>', (node: Node) => expect(node.attrs["align"]).toBe("center")],
			["<ul><li>H</li></ul>", (node: Node) => expect(node.attrs["numId"]).not.toBeNull()]
		] as const) {
			const { editor } = await pagedEditor(SECTION_END)
			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
			const empty = paragraphStart(editor, 1)
			const sectPr: unknown = editor.state.doc.child(1).attrs["sectPr"]

			select(sink, empty, empty)
			expect(sink.paste({ html })).toBe(true)

			const pasted = paragraph(editor, "H")

			check(pasted)
			expect(pasted.attrs["sectPr"]).toBe(sectPr)
			expect(editor.state.doc.childCount).toBe(3)
			sink.destroy()
			editor.dispose()
		}
	})

	it("pastes whole paragraphs into an empty paragraph that ends a section, the last holding the section break", async () => {
		for (const [html, first, last, lastStyle] of [
			["<h1>H</h1><p>x</p>", "H", "x", null],
			["<h1>H</h1><h2>J</h2>", "H", "J", "Heading2"],
			["<p>a</p><h1>H</h1>", "a", "H", "Heading1"]
		] as const) {
			const { editor } = await pagedEditor(SECTION_END)
			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
			const empty = paragraphStart(editor, 1)
			const sectPr: unknown = editor.state.doc.child(1).attrs["sectPr"]

			const reasons: string[] = []

			editor.onRefused(reason => reasons.push(reason))
			select(sink, empty, empty)
			expect(sink.paste({ html })).toBe(true)
			expect(reasons).toEqual([])
			expect(paragraph(editor, first).attrs["styleId"]).toBe(first === "H" ? "Heading1" : null)
			expect(paragraph(editor, first).attrs["sectPr"]).not.toBe(sectPr)
			expect(paragraph(editor, last).attrs["styleId"]).toBe(lastStyle)
			expect(paragraph(editor, last).attrs["sectPr"]).toBe(sectPr)
			expect(editor.state.doc.childCount).toBe(4)
			expect(editor.state.selection.from).toBe(paragraphStart(editor, 2) + last.length)
			sink.destroy()
			editor.dispose()
		}
	})

	it("keeps the text after a selection that starts in an empty paragraph in its own paragraph", async () => {
		const { editor } = await pagedEditor(
			buildDocx({ body: p("Alpha beta gamma") + "<w:p/>" + p("Last para", '<w:jc w:val="right"/>') })
		)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		select(sink, paragraphStart(editor, 1), paragraphStart(editor, 2) + 4)
		expect(sink.paste({ html: "<h1>H</h1>" })).toBe(true)
		expect(paragraph(editor, "H").attrs["styleId"]).toBe("Heading1")
		expect(paragraph(editor, " para").attrs["align"]).toBe("right")
		sink.destroy()
		editor.dispose()
	})

	it("pastes whole paragraphs at the end of a paragraph that ends a section, without a refusal", async () => {
		const MIDDLE = buildDocx({
			body: p("Alpha") + p("Middle", '<w:jc w:val="center"/><w:sectPr><w:type w:val="nextPage"/></w:sectPr>') + p("After")
		})

		for (const [from, first, firstAlign, firstStyle] of [
			[6, "MiddleH", "center", null],
			[0, "H", null, "Heading1"]
		] as const) {
			const { editor } = await pagedEditor(MIDDLE)
			const reasons: string[] = []

			editor.onRefused(reason => reasons.push(reason))

			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
			const start = paragraphStart(editor, 1)
			const sectPr: unknown = editor.state.doc.child(1).attrs["sectPr"]

			select(sink, start + from, start + 6)
			expect(sink.paste({ html: "<h1>H</h1><h2>J</h2>" })).toBe(true)
			expect(reasons).toEqual([])
			expect(paragraph(editor, first).attrs["align"]).toBe(firstAlign)
			expect(paragraph(editor, first).attrs["styleId"]).toBe(firstStyle)
			expect(paragraph(editor, "J").attrs["styleId"]).toBe("Heading2")
			expect(paragraph(editor, "J").attrs["sectPr"]).toBe(sectPr)
			expect(editor.state.doc.childCount).toBe(4)
			sink.destroy()
			editor.dispose()
		}
	})

	it("pastes tables into a paragraph that ends a section, the section break staying on a paragraph after them", async () => {
		const TABLE = "<table><tr><td>T</td></tr></table>"
		const MIDDLE = buildDocx({
			body: p("Alpha") + p("Middle", '<w:jc w:val="center"/><w:sectPr><w:type w:val="nextPage"/></w:sectPr>') + p("After")
		})

		// [document, selection in the section's last paragraph, HTML, top-level blocks after "Alpha" up to "After"]
		for (const [doc, from, to, html, blocks] of [
			[SECTION_END, 0, 0, `<p>a</p>${TABLE}`, ["a", "table", "|"]],
			[SECTION_END, 0, 0, `${TABLE}<p>z</p>`, ["table", "z|"]],
			[SECTION_END, 0, 0, TABLE, ["table", "|"]],
			[SECTION_END, 0, 0, `${TABLE}<p>a</p>${TABLE}`, ["table", "a", "table", "|"]],
			[MIDDLE, 6, 6, `<p>a</p>${TABLE}`, ["Middlea", "table", "|"]],
			[MIDDLE, 6, 6, TABLE, ["Middle", "table", "|"]],
			[MIDDLE, 0, 6, `<p>a</p>${TABLE}`, ["a", "table", "|"]],
			[MIDDLE, 0, 6, `${TABLE}<p>z</p>`, ["table", "z|"]],
			[MIDDLE, 0, 6, TABLE, ["table", "|"]],
			[MIDDLE, 0, 0, TABLE, ["table", "Middle|"]],
			[MIDDLE, 3, 3, `${TABLE}<p>z</p>`, ["Mid", "table", "zdle|"]]
		] as const) {
			const { editor } = await pagedEditor(doc)
			const reasons: string[] = []

			editor.onRefused(reason => reasons.push(reason))

			const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
			const start = paragraphStart(editor, 1)
			const sectPr: unknown = editor.state.doc.child(1).attrs["sectPr"]
			const align: unknown = editor.state.doc.child(1).attrs["align"]

			select(sink, start + from, start + to)
			expect(sink.paste({ html })).toBe(true)
			expect(reasons).toEqual([])

			// Each block after "Alpha": a table, or a paragraph's text ("|": it holds the section break).
			const out: string[] = []
			let mark = -1

			editor.state.doc.forEach((node, _offset, index) => {
				if (index === 0 || index === editor.state.doc.childCount - 1) return
				if (node.attrs["sectPr"] === sectPr) mark = index

				out.push(node.type.name === "table" ? "table" : node.textContent + (node.attrs["sectPr"] === sectPr ? "|" : ""))
			})
			expect(out).toEqual(blocks)
			expect(paragraph(editor, "After").attrs["sectPr"]).not.toBe(sectPr)
			// The paragraph holding the mark keeps the properties of the paragraph pasted into.
			expect(editor.state.doc.child(mark).attrs["align"]).toBe(align)

			// A paste ending with a table leaves the caret at the start of the paragraph after it.
			if (html.endsWith("</table>")) {
				const { $head } = editor.state.selection

				expect(editor.state.doc.child($head.index(0) - 1).type.name).toBe("table")
				expect($head.parentOffset).toBe(0)
			}
			sink.destroy()
			editor.dispose()
		}
	})

	it("reports a paste the section break refuses once", async () => {
		const { editor } = await pagedEditor(SECTION_END)
		const reasons: string[] = []

		editor.onRefused(reason => reasons.push(reason))

		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

		select(sink, paragraphStart(editor, 0), paragraphStart(editor, 2) + 2)
		expect(sink.paste({ html: "<h1>x</h1><p>y</p>" })).toBe(true)
		expect(reasons).toEqual(["protected"])
		expect(paragraph(editor, "After").textContent).toBe("After")
		sink.destroy()
		editor.dispose()
	})

	it("reads CSS's initial alignment as none, so the last paragraph joins the text after the caret", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const middle = paragraphStart(editor, 0) + 5

		select(sink, middle, middle)
		expect(sink.paste({ html: '<div style="text-align:center"><div style="text-align: start"><p>one</p><p>two</p></div></div>' })).toBe(
			true
		)
		expect(paragraph(editor, "Alphaone").attrs["align"]).toBeNull()
		expect(paragraph(editor, "two beta gamma").attrs["align"]).toBeNull()
		sink.destroy()
		editor.dispose()
	})

	it("copies structure and formatting as HTML another document pastes back", async () => {
		const { editor } = await pagedEditor(DOC)
		const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })
		const start = paragraphStart(editor, 1)

		select(sink, start, start)
		sink.paste({ html: FOREIGN })
		select(sink, 1, editor.state.doc.content.size - 1)

		const html = sink.clipboardContent()?.html ?? ""

		expect(html).toContain("<h2")
		expect(html).toMatch(/text-align:\s*center/)
		expect(html).toContain('data-fo-list="bullet"')
		expect(html).toContain('href="https://example.com/x"')
		expect(html).toMatch(/color:\s*(#FF0000|rgb\(255, 0, 0\))/)
		expect(html).toMatch(/font-size:\s*14pt/)
		expect(html).toMatch(/font-family:\s*"?Arial/)
		expect(html).toContain('colspan="2"')
		sink.destroy()

		const other = (await pagedEditor(DOC)).editor
		const otherSink = new EditSink(other, host, { label: "Document", caretClientRect: () => undefined })
		const end = other.state.doc.content.size - 1

		select(otherSink, end, end)
		expect(otherSink.paste({ html })).toBe(true)
		expect(paragraph(other, "Title").attrs["styleId"]).toBe("Heading2")
		expect(other.session.formats.listOf(paragraph(other, "deep"))).toMatchObject({ kind: "bullet", ilvl: 1 })
		expect(marksOf(other, "link")["link"]?.["target"]).toBe("https://example.com/x")
		expect(marksOf(other, "red")["size"]?.["value"]).toBe(28)
		otherSink.destroy()
		other.dispose()
		editor.dispose()
	})
})

describe("safeClipboardHtml with structure", () => {
	it("writes only what the parser reads, as validated values", () => {
		expect(
			safeClipboardHtml(
				'<h3 onclick="x()"><a href=" https://a.example/p?q=1 " style="color:rgb(0, 128, 0)">go</a></h3>' +
					'<p style="font-size:2000pt;color:transparent;font-family:serif">plain</p>',
				RICH
			)
		).toBe('<p data-fo-h="3"><a data-fo-link="https://a.example/p?q=1"><span data-fo-color="008000">go</span></a></p><p>plain</p>')
	})

	it("keeps paragraphs with basic formatting only without it", () => {
		expect(safeClipboardHtml('<h1 style="color:red"><a href="https://a.example">t</a></h1><ul><li>i</li></ul>')).toBe(
			"<p>t</p><p>i</p>"
		)
	})

	it("flattens tables where none may be pasted, and tables inside a table's cell", () => {
		const html = "<table><tr><td>A</td><td><table><tr><td>x</td><td>y</td></tr></table></td></tr></table>"

		expect(safeClipboardHtml(html, { ...RICH, tables: false })).toBe("<p>A<span data-fo-tab></span>x<span data-fo-tab></span>y</p>")
		expect(safeClipboardHtml(html, RICH)).toBe(
			'<table data-fo-cols="2"><tr><td><p>A</p></td><td><p>x<span data-fo-tab></span>y</p></td></tr></table>'
		)
	})

	it("squares a ragged table off with empty cells", () => {
		expect(safeClipboardHtml("<table><tr><td>A</td></tr><tr><td>B</td><td>C</td></tr></table>", RICH)).toBe(
			'<table data-fo-cols="2"><tr><td><p>A</p></td><td><p></p></td></tr><tr><td><p>B</p></td><td><p>C</p></td></tr></table>'
		)
	})

	it("reads CSS colours, sizes and fonts", () => {
		expect([cssColor("#abc"), cssColor("rgba(255, 0, 0, 0)"), cssColor("rgb(255 128 0 / 50%)"), cssColor("windowtext")]).toEqual([
			"AABBCC",
			undefined,
			"FF8000",
			undefined
		])
		expect([cssColor("DarkRed"), cssColor("cyan")]).toEqual(["8B0000", "00FFFF"])
		expect([cssSize("11pt"), cssSize("16px"), cssSize("1.2em")]).toEqual([22, 24, undefined])
		expect([cssFont("'Times New Roman', serif"), cssFont("sans-serif"), cssFont('"a;b"')]).toEqual([
			"Times New Roman",
			undefined,
			undefined
		])
	})
})
