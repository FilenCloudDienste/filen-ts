import type { Node as ProseMirrorNode } from "prosemirror-model"
import { NodeSelection, TextSelection } from "prosemirror-state"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { bytesSource, OpcPackage } from "@filen/office/core/opc"
import {
	DEFAULT_EDIT_STRINGS,
	crossReferenceRefusal,
	docxSchema,
	parseDocxEditorCommand,
	type DocxEditContext
} from "@filen/office/core/docx/edit"
import { prepareDocxSave, saveDocx } from "@filen/office/core/docx/write"
import type { DocxPackage } from "@filen/office/core/docx"
import { docxReferenceTargets, type PagedEditor } from "@filen/office/core/docx/paged"
import { sessionBookmarks } from "../core/docx/fields/bookmarks"
import { captionsOf } from "../core/docx/fields/captions"
import { parseFieldCode } from "../core/docx/fields/code"
import { SELF_REFERENCE } from "../core/docx/fields/evaluate"
import { indexResult, NO_INDEX_ENTRIES } from "../core/docx/fields/indexes"
import { RevisionView } from "../core/docx/model/index"
import { NUMBERING_PART, STYLES_PART } from "./docxEditFixtures"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

const decoder = new TextDecoder()
const nodes = docxSchema.nodes

beforeEach(() => {
	vi.stubEnv("TZ", "UTC")
})

interface Opened {
	readonly editor: PagedEditor
	readonly pkg: DocxPackage
	readonly context: DocxEditContext
}

async function open(source: SyntheticDocx | Uint8Array): Promise<Opened> {
	const opened = await pagedEditor(source instanceof Uint8Array ? source : buildDocx(source))

	opened.context.identity.now = () => Date.UTC(2026, 9, 12, 14, 5, 9)
	await settleAll(opened.editor)

	return opened
}

async function save(opened: Opened): Promise<Uint8Array> {
	await prepareDocxSave({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

	return (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })).bytes as Uint8Array
}

async function read(bytes: Uint8Array, name = "word/document.xml"): Promise<string> {
	const pkg = await OpcPackage.open(bytesSource(bytes))

	return decoder.decode(await pkg.read(name))
}

function select(editor: PagedEditor, from: number, to: number = from): void {
	const session = editor.session

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
}

function find(doc: ProseMirrorNode, text: string): number {
	let found = -1

	doc.descendants((node, pos) => {
		if (found >= 0) return false
		if (node.isText && (node.text ?? "").includes(text)) found = pos + (node.text ?? "").indexOf(text)

		return true
	})

	return found
}

// A paragraph as text, a field as {TYPE=result}.
function paragraphText(node: ProseMirrorNode): string {
	let text = ""

	node.forEach(child => {
		if (child.type === nodes.field) text += `{${child.attrs["type"] as string}=${child.attrs["result"] as string}}`
		else if (child.isText) text += child.text ?? ""
	})

	return text
}

function paragraphs(doc: ProseMirrorNode): string[] {
	const out: string[] = []

	doc.descendants(node => {
		if (node.type !== nodes.paragraph) return true

		out.push(paragraphText(node))

		return false
	})

	return out
}

function fieldCodes(doc: ProseMirrorNode): string[] {
	const out: string[] = []

	doc.descendants(node => {
		if (node.type === nodes.field) out.push((node.attrs["instruction"] as string).trim())

		return true
	})

	return out
}

function paragraphAt(doc: ProseMirrorNode, text: string): number {
	return doc.resolve(find(doc, text)).before()
}

const caption = { position: "below", format: "ARABIC", excludeLabel: false, text: ": Results" } as const

describe("insert caption", () => {
	it("parses only labels a SEQ identifier can name, and the offered positions and formats", () => {
		expect(parseDocxEditorCommand({ type: "caption.insert", label: "Figure", ...caption })).toEqual({
			type: "caption.insert",
			label: "Figure",
			...caption
		})
		expect(parseDocxEditorCommand({ type: "caption.insert", label: "My Chart", ...caption })).toBeDefined()
		expect(parseDocxEditorCommand({ type: "caption.insert", label: "Fig\\x", ...caption })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "caption.insert", label: "Figure", ...caption, position: "left" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "caption.insert", label: "Figure", ...caption, format: "CardText" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "caption.insert", label: "Figure", ...caption, text: "a\u0007" })).toBeUndefined()
	})

	it("adds a Caption paragraph below the paragraph and renumbers the label's later captions in one undo step", async () => {
		const opened = await open({
			body:
				p("Chart one") +
				p("Chart two") +
				'<w:p><w:r><w:t xml:space="preserve">Figure </w:t></w:r><w:fldSimple w:instr=" SEQ Figure \\* ARABIC "><w:r><w:t>1</w:t></w:r></w:fldSimple><w:r><w:t>: Old</w:t></w:r></w:p>'
		})
		const editor = opened.editor
		const session = editor.session

		select(editor, find(session.state.doc, "Chart one") + 2)
		expect(editor.execute({ type: "caption.insert", label: "Figure", ...caption })).toBe(true)
		expect(paragraphs(session.state.doc)).toEqual(["Chart one", "Figure {SEQ=1}: Results", "Chart two", "Figure {SEQ=2}: Old"])

		const styleId = session.state.doc.child(1).attrs["styleId"] as string

		expect(opened.context.newStyles.get(styleId)).toBe("caption")

		// One undo takes the caption and the renumbering.
		expect(editor.execute({ type: "history.undo" })).toBe(true)
		expect(paragraphs(session.state.doc)).toEqual(["Chart one", "Chart two", "Figure {SEQ=1}: Old"])
		expect(editor.execute({ type: "history.redo" })).toBe(true)

		const xml = await read(await save(opened))
		const styles = await read(await save(opened), "word/styles.xml")

		expect(xml).toContain(`<w:pStyle w:val="${styleId}"/>`)
		expect(xml).toContain("SEQ Figure \\* ARABIC")
		expect(styles).toContain('<w:name w:val="caption"/>')
	})

	it("shows the number of a bookmarked caption for SEQ with a bookmark, which numbers nothing itself", async () => {
		const seq = (code: string, stored: string): string =>
			`<w:fldSimple w:instr=" SEQ ${code} "><w:r><w:t>${stored}</w:t></w:r></w:fldSimple>`
		const figure = (stored: string): string => `<w:p><w:r><w:t xml:space="preserve">Figure </w:t></w:r>${seq("Figure", stored)}</w:p>`
		const marked = (id: number, name: string, stored: string): string =>
			`<w:p><w:bookmarkStart w:id="${String(id)}" w:name="${name}"/>${seq("Figure", stored)}<w:bookmarkEnd w:id="${String(id)}"/></w:p>`
		const opened = await open({
			body:
				marked(1, "F1", "1") +
				figure("2") +
				`<w:p>${seq("Figure f1", "9")}${seq("Figure F3", "9")}${seq("Figure Missing", "9")}${seq("Table F1", "9")}${seq("Figure F1 \\r 7", "9")}${seq("Figure Near", "9")}</w:p>` +
				marked(2, "F3", "3") +
				'<w:p><w:bookmarkStart w:id="3" w:name="Near"/><w:r><w:t>Below it</w:t></w:r><w:bookmarkEnd w:id="3"/></w:p>'
		})
		const session = opened.editor.session

		expect(await opened.editor.execute({ type: "field.updateAll" })).toBe(true)
		expect(paragraphs(session.state.doc)).toEqual([
			"{SEQ=1}",
			"Figure {SEQ=2}",
			"{SEQ=1}{SEQ=3}{SEQ=9}{SEQ=9}{SEQ=1}{SEQ=3}",
			"{SEQ=3}",
			"Below it"
		])

		// A caption inserted before the second bookmark moves the numbers after it, and is the only one added.
		select(opened.editor, find(session.state.doc, "Figure") + 2)
		expect(
			opened.editor.execute({
				type: "caption.insert",
				label: "Figure",
				position: "above",
				format: "ARABIC",
				excludeLabel: true,
				text: ""
			})
		).toBe(true)
		expect(paragraphs(session.state.doc)).toEqual([
			"{SEQ=1}",
			"{SEQ=2}",
			"Figure {SEQ=3}",
			"{SEQ=1}{SEQ=4}{SEQ=9}{SEQ=9}{SEQ=1}{SEQ=4}",
			"{SEQ=4}",
			"Below it"
		])
		expect(captionsOf(session.state.doc).map(entry => entry.text)).toEqual(["1", "2", "Figure 3", "4"])
	})

	it("goes above the table the caret is in, numbered without the label when asked", async () => {
		const opened = await open({
			body: `${p("Intro")}<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${p("Cell")}</w:tc></w:tr></w:tbl>${p("After")}`
		})
		const editor = opened.editor
		const session = editor.session

		select(editor, find(session.state.doc, "Cell") + 1)
		expect(
			editor.execute({ type: "caption.insert", label: "Table", position: "above", format: "ROMAN", excludeLabel: true, text: "" })
		).toBe(true)

		const doc = session.state.doc

		expect(doc.child(1).type).toBe(nodes.paragraph)
		expect(paragraphs(doc)[1]).toBe("{SEQ=I}")
		expect(doc.child(2).type).toBe(nodes.table)
		expect(fieldCodes(doc)).toEqual(["SEQ Table \\* ROMAN"])
	})

	it("keeps a section break on the paragraph ending the section when the caption goes below it", async () => {
		const opened = await open({
			body: `${p("First", '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>')}${p("Second")}`
		})
		const editor = opened.editor
		const session = editor.session

		select(editor, find(session.state.doc, "First") + 1)
		expect(editor.execute({ type: "caption.insert", label: "Figure", ...caption })).toBe(true)

		const doc = session.state.doc
		const breaks: string[] = []

		doc.forEach(node => {
			if (node.type === nodes.paragraph && (node.attrs["sectPr"] as number) >= 0) breaks.push(paragraphText(node))
		})
		expect(paragraphs(doc)).toEqual(["First", "Figure {SEQ=1}: Results", "Second"])
		expect(breaks).toEqual(["Figure {SEQ=1}: Results"])
		await save(opened)
	})
})

describe("insert table of figures", () => {
	it("lists the captions of a label as a table of contents with \\c", async () => {
		const opened = await open({ body: p("Start") + p("Chart") + p("More") })
		const editor = opened.editor
		const session = editor.session

		select(editor, find(session.state.doc, "Chart") + 1)
		expect(editor.execute({ type: "caption.insert", label: "Figure", ...caption })).toBe(true)
		await settleAll(editor)
		select(editor, 1)
		expect(await editor.execute({ type: "toc.insertFigures", label: "Figure", hyperlinks: true })).toBe(true)
		await settleAll(editor)

		const doc = session.state.doc
		let code = ""

		doc.descendants(node => {
			if (node.type === nodes.field_char && node.attrs["kind"] === "begin") code = node.attrs["instruction"] as string
			if (node.type === nodes.field && node.attrs["type"] === "TOC") code = node.attrs["instruction"] as string

			return true
		})
		expect(code.trim()).toBe('TOC \\h \\z \\c "Figure"')
		expect(doc.textContent).toContain("Figure 1: Results")
		await save(opened)
	})

	it.each([
		["Thai", "รูปที่", "ผลลัพธ์"],
		["Hindi", "चित्र", "परिणाम"],
		["Bengali", "তালিকা", "ফলাফল"]
	])("labels, lists and bookmarks in %s, whose words hold combining marks", async (_, label, name) => {
		const opened = await open({ body: p("Start") + p("Chart") + p("More") })
		const editor = opened.editor
		const session = editor.session
		const run = async (value: object): Promise<unknown> => {
			const command = parseDocxEditorCommand(value)
			const ran = command === undefined ? "refused" : await editor.execute(command)

			await settleAll(editor)

			return ran
		}

		select(editor, find(session.state.doc, "Chart") + 1)
		expect(await run({ type: "caption.insert", label, ...caption })).toBe(true)

		const more = find(session.state.doc, "More")

		select(editor, more, more + 4)
		expect(await run({ type: "bookmark.add", name })).toBe(true)
		select(editor, 1)
		expect(await run({ type: "toc.insertFigures", label, hyperlinks: true })).toBe(true)
		expect(session.state.doc.textContent).toContain(`${label} 1: Results`)

		const saved = await save(opened)
		const xml = await read(saved)

		expect(xml).toContain(` SEQ ${label} \\* ARABIC `)
		expect(xml).toContain(` TOC \\h \\z \\c "${label}" `)
		expect(xml).toContain(`w:name="${name}"`)

		const reopened = docxReferenceTargets((await open(saved)).editor)

		expect(reopened.labels).toContain(label)
		expect(reopened.bookmarks.map(bookmark => bookmark.name)).toEqual([name])
	})
})

describe("insert cross-reference", () => {
	it("refuses targets that do not hold together", () => {
		const base = { type: "crossref.insert", hyperlink: true, position: false }

		expect(parseDocxEditorCommand({ ...base, target: { kind: "note", pos: 3 }, show: "number" })).toBeUndefined()
		expect(parseDocxEditorCommand({ ...base, target: { kind: "caption", pos: 3, part: "all" }, show: "text" })).toBeUndefined()
		// A bookmark's name is a word of the field code.
		for (const name of ["a b", "a\u00a0b", 'a"b', "a\\b", "a\u0000b", ""])
			expect(parseDocxEditorCommand({ ...base, target: { kind: "bookmark", name }, show: "text" }), name).toBeUndefined()
		expect(parseDocxEditorCommand({ ...base, target: { kind: "paragraph", pos: -1 }, show: "text" })).toBeUndefined()
		expect(parseDocxEditorCommand({ ...base, target: { kind: "paragraph", pos: 4 }, show: "numberFullContext" })).toEqual({
			...base,
			target: { kind: "paragraph", pos: 4 },
			show: "numberFullContext"
		})
	})

	it("references a heading's text and page through one hidden _Ref bookmark, reused", async () => {
		const opened = await open({ body: p("Methods", '<w:pStyle w:val="Heading1"/><w:outlineLvl w:val="0"/>') + p("See ") })
		const editor = opened.editor
		const session = editor.session
		const heading = paragraphAt(session.state.doc, "Methods")

		const targets = docxReferenceTargets(editor)

		expect(targets.headings.map(entry => [entry.pos, entry.text])).toEqual([[heading, "Methods"]])

		select(editor, session.state.doc.content.size - 1)
		expect(
			editor.execute({
				type: "crossref.insert",
				target: { kind: "paragraph", pos: heading },
				show: "text",
				hyperlink: true,
				position: false
			})
		).toBe(true)
		expect(
			editor.execute({
				type: "crossref.insert",
				target: { kind: "paragraph", pos: heading },
				show: "page",
				hyperlink: false,
				position: false
			})
		).toBe(true)

		const refs = sessionBookmarks(session).list.filter(bookmark => bookmark.name.startsWith("_Ref"))

		expect(refs).toHaveLength(1)

		const name = refs[0]?.name ?? ""

		expect(fieldCodes(session.state.doc)).toEqual([`REF ${name} \\h`, `PAGEREF ${name}`])
		expect(paragraphs(session.state.doc)[1]).toBe("See {REF=Methods}{PAGEREF=1}")
		// The heading's text is what the bookmark holds.
		expect(session.state.doc.textBetween(refs[0]?.from ?? 0, refs[0]?.to ?? 0)).toBe("Methods")

		const xml = await read(await save(opened))

		expect(xml).toContain("<w:bookmarkStart w:id=")
		expect(xml).toContain(`w:name="${name}"`)
		expect(xml).toContain(`PAGEREF ${name}`)
	})

	it("references a caption's label and number alone, its text alone, and above or below", async () => {
		const opened = await open({ body: p("Chart") + p("Body") })
		const editor = opened.editor
		const session = editor.session

		select(editor, find(session.state.doc, "Chart") + 1)
		expect(editor.execute({ type: "caption.insert", label: "Figure", ...caption })).toBe(true)

		const targets = docxReferenceTargets(editor)
		const figure = targets.captions[0]

		expect(targets.labels).toEqual(["Figure", "Table", "Equation"])
		expect(figure?.text).toBe("Figure 1: Results")

		select(editor, find(session.state.doc, "Body") + 4)

		const pos = figure?.pos ?? -1

		for (const [part, show] of [
			["label", "text"],
			["text", "text"],
			["whole", "position"]
		] as const)
			expect(
				editor.execute({ type: "crossref.insert", target: { kind: "caption", pos, part }, show, hyperlink: true, position: false })
			).toBe(true)

		expect(paragraphs(session.state.doc)[2]).toBe("Body{REF=Figure 1}{REF=Results}{REF=above}")
	})

	it("references a bookmark another producer named", async () => {
		for (const name of ["bookmark=id.30j0zll", "1", "my-heading", "a".repeat(300)]) {
			const opened = await open({
				body: `<w:p><w:bookmarkStart w:id="1" w:name="${name}"/><w:r><w:t>Results</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>${p("See ")}`
			})
			const editor = opened.editor
			const command = parseDocxEditorCommand({
				type: "crossref.insert",
				target: { kind: "bookmark", name },
				show: "text",
				hyperlink: true,
				position: false
			})

			if (command === undefined) throw new Error(`refused: ${name}`)

			select(editor, editor.session.state.doc.content.size - 1)
			expect(await editor.execute(command)).toBe(true)
			expect(paragraphText(editor.session.state.doc.child(1))).toBe("See {REF=Results}")
			expect(parseFieldCode(` REF ${name} \\h `).args).toEqual([name])
			expect(await read(await save(opened))).toContain(` REF ${name} \\h `)
		}
	})

	it("references a bookmark by name, and a footnote by its number", async () => {
		const opened = await open({
			body:
				'<w:p><w:bookmarkStart w:id="1" w:name="Total"/><w:r><w:t>42</w:t></w:r><w:bookmarkEnd w:id="1"/><w:r><w:t xml:space="preserve"> text</w:t></w:r><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="1"/></w:r></w:p>' +
				p("See "),
			footnotes:
				'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote><w:footnote w:id="1"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:footnote>'
		})
		const editor = opened.editor
		const session = editor.session
		const targets = docxReferenceTargets(editor)

		expect(targets.bookmarks.map(bookmark => bookmark.name)).toEqual(["Total"])
		expect(targets.notes.map(note => [note.kind, note.label])).toEqual([["footnote", "1"]])

		select(editor, session.state.doc.content.size - 1)
		expect(
			editor.execute({
				type: "crossref.insert",
				target: { kind: "bookmark", name: "total" },
				show: "text",
				hyperlink: true,
				position: false
			})
		).toBe(true)
		expect(
			editor.execute({
				type: "crossref.insert",
				target: { kind: "note", pos: targets.notes[0]?.pos ?? -1 },
				show: "note",
				hyperlink: true,
				position: false
			})
		).toBe(true)

		const codes = fieldCodes(session.state.doc)

		expect(codes[0]).toBe("REF Total \\h")
		expect(codes[1]).toMatch(/^NOTEREF _Ref\d{9} \\h$/)
		expect(paragraphs(session.state.doc)[1]).toBe("See {REF=42}{NOTEREF=1}")
		await save(opened)
	})

	it("refuses a target that is not a paragraph or note reference", async () => {
		const opened = await open({ body: p("Text") })
		const editor = opened.editor

		select(editor, 2)
		expect(
			editor.execute({ type: "crossref.insert", target: { kind: "note", pos: 1 }, show: "note", hyperlink: true, position: false })
		).toBe(false)
		expect(
			editor.execute({
				type: "crossref.insert",
				target: { kind: "paragraph", pos: 2 },
				show: "text",
				hyperlink: true,
				position: false
			})
		).toBe(false)
		expect(
			editor.execute({
				type: "crossref.insert",
				target: { kind: "bookmark", name: "None" },
				show: "text",
				hyperlink: true,
				position: false
			})
		).toBe(false)
	})
})

describe("cross-reference targets", () => {
	const level = (ilvl: number, format: string, text: string): string =>
		`<w:lvl w:ilvl="${String(ilvl)}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/></w:lvl>`
	const style = (id: string, numPr: string): string =>
		`<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id}"/><w:pPr><w:numPr>${numPr}</w:numPr></w:pPr></w:style>`
	const styled = (text: string, id: string, pPr = ""): string => p(text, `<w:pStyle w:val="${id}"/>${pPr}`)
	const listed = (text: string, numId: number): string =>
		p(text, `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${String(numId)}"/></w:numPr>`)

	it("lists the paragraphs numbered by their style, themselves or a list made here, not bullets or headings", async () => {
		const opened = await open({
			body:
				styled("Styled", "Clause") +
				listed("Direct", 1) +
				listed("Bullet", 2) +
				styled("Styled bullet", "Dotted") +
				styled("Off", "Clause", '<w:numPr><w:numId w:val="0"/></w:numPr>') +
				styled("Article", "Article") +
				styled("Heading", "Clause", '<w:outlineLvl w:val="0"/>') +
				p("Fresh") +
				p("Plain"),
			parts: [
				STYLES_PART(
					'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
						style("Clause", '<w:numId w:val="1"/>') +
						style("Dotted", '<w:numId w:val="2"/>') +
						style("Article", '<w:ilvl w:val="1"/><w:numId w:val="3"/>')
				),
				NUMBERING_PART(
					`<w:abstractNum w:abstractNumId="0">${level(0, "decimal", "%1.")}</w:abstractNum>` +
						`<w:abstractNum w:abstractNumId="1">${level(0, "bullet", "•")}</w:abstractNum>` +
						`<w:abstractNum w:abstractNumId="2">${level(0, "decimal", "%1")}${level(1, "upperRoman", "Article %2")}</w:abstractNum>` +
						[1, 2, 3].map(id => `<w:num w:numId="${String(id)}"><w:abstractNumId w:val="${String(id - 1)}"/></w:num>`).join("")
				)
			],
			relationships: [
				{ id: "rIdStyles", type: "styles", target: "styles.xml" },
				{ id: "rIdNumbering", type: "numbering", target: "numbering.xml" }
			]
		})
		const editor = opened.editor
		const numbered = (): string[][] => docxReferenceTargets(editor).numbered.map(entry => [entry.number, entry.text])

		expect(numbered()).toEqual([
			["1", "Styled"],
			["2", "Direct"],
			["Article I", "Article"]
		])
		expect(docxReferenceTargets(editor).headings.map(entry => [entry.number, entry.text])).toEqual([["3", "Heading"]])

		// A list made here is in; a paragraph taken out of its style's list (numId 0) is out.
		select(editor, find(editor.session.state.doc, "Fresh") + 1)
		expect(editor.execute({ type: "list.numbered" })).toBe(true)
		select(editor, find(editor.session.state.doc, "Styled") + 1)
		expect(editor.execute({ type: "list.numbered" })).toBe(true)
		await settleAll(editor)
		expect(numbered().map(entry => entry[1])).toEqual(["Direct", "Article", "Fresh"])
	})

	const reference = (kind: "footnote" | "endnote", id: number, custom = ""): string =>
		`<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:${kind}Reference${custom === "" ? "" : ' w:customMarkFollows="1"'} w:id="${String(id)}"/>${custom}</w:r>`
	const changed = (name: "ins" | "del" | "moveFrom", content: string): string =>
		`<w:${name} w:id="90" w:author="A" w:date="2024-01-01T00:00:00Z">${content}</w:${name}>`
	const noted = (text: string, content: string): string => `<w:p><w:r><w:t>${text}</w:t></w:r>${content}</w:p>`
	const notes = (kind: "footnote" | "endnote", count: number): string =>
		`<w:${kind} w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:${kind}><w:${kind} w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:${kind}>` +
		Array.from({ length: count }, (_, k) => `<w:${kind} w:id="${String(k + 1)}">${p(`Note ${String(k + 1)}`)}</w:${kind}>`).join("")
	const labels = (editor: PagedEditor): string[] => docxReferenceTargets(editor).notes.map(note => note.label)
	// What a cross-reference to each note listed shows, inserted at the document's end.
	const inserted = (editor: PagedEditor, position = false): (string | undefined)[] =>
		docxReferenceTargets(editor).notes.map(note => {
			select(editor, editor.session.state.doc.content.size - 1)
			expect(
				editor.execute({
					type: "crossref.insert",
					target: { kind: "note", pos: note.pos },
					show: "note",
					hyperlink: true,
					position
				})
			).toBe(true)

			let result: string | undefined

			editor.session.state.doc.descendants(node => {
				if (node.type === nodes.field) result = node.attrs["result"] as string
			})
			expect(editor.execute({ type: "history.undo" })).toBe(true)

			return result
		})

	for (const change of ["del", "moveFrom"] as const)
		it(`leaves out a note reference in a tracked ${change} and labels the others as the view numbers them`, async () => {
			const { editor } = await open({
				body: noted("One", changed(change, reference("footnote", 1))) + noted("Two", reference("footnote", 2)) + p("See "),
				footnotes: notes("footnote", 2)
			})

			expect(editor.view).toBe(RevisionView.Final)
			expect(labels(editor)).toEqual(["1"])
			expect(inserted(editor)).toEqual(["1"])

			for (const view of [RevisionView.Markup, RevisionView.Original]) {
				editor.setView(view)
				await settleAll(editor)
				expect(labels(editor)).toEqual(["2"])
			}
		})

	const row = (cell: string, trPr = ""): string =>
		`<w:tr>${trPr === "" ? "" : `<w:trPr>${trPr}</w:trPr>`}<w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${cell}</w:tc></w:tr>`
	const table = (...rows: string[]): string => `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>${rows.join("")}</w:tbl>`
	const rowChange = (name: "ins" | "del"): string => `<w:${name} w:id="91" w:author="A" w:date="2024-01-01T00:00:00Z"/>`

	it("leaves out a note in a table row a tracked change deletes, by its row alone", async () => {
		const { editor } = await open({
			body:
				table(row(noted("Gone", reference("footnote", 1)), rowChange("del")), row(noted("Kept", reference("footnote", 2)))) +
				noted("Body", reference("footnote", 3)) +
				p("See "),
			footnotes: notes("footnote", 3)
		})

		expect(labels(editor)).toEqual(["1", "2"])
		expect(inserted(editor)).toEqual(["1", "2"])

		// Drawn there, the deleted row's note takes a number.
		for (const view of [RevisionView.Markup, RevisionView.Original]) {
			editor.setView(view)
			await settleAll(editor)
			expect(labels(editor)).toEqual(["2", "3"])
			expect(inserted(editor)).toEqual(["1", "2"])
		}
	})

	it("leaves out a note in a table row deleted here with changes tracked", async () => {
		const { editor } = await open({
			body: table(row(noted("Gone", reference("footnote", 1))), row(p("Kept"))) + noted("Body", reference("footnote", 2)) + p("See "),
			footnotes: notes("footnote", 2)
		})

		editor.session.context.identity.author = "A"
		editor.session.context.review.tracking = true
		select(editor, find(editor.session.state.doc, "Gone") + 1)
		expect(editor.execute({ type: "table.row.delete" })).toBe(true)
		editor.session.context.review.tracking = false
		await settleAll(editor)
		expect(labels(editor)).toEqual(["1"])
		expect(inserted(editor)).toEqual(["1"])
		editor.setView(RevisionView.Markup)
		await settleAll(editor)
		expect(labels(editor)).toEqual(["2"])
	})

	it("leaves out a note in an inserted table row where the view hides the row", async () => {
		const { editor } = await open({
			body:
				table(row(noted("New", reference("footnote", 1)), rowChange("ins")), row(p("Kept"))) +
				noted("Body", reference("footnote", 2)),
			footnotes: notes("footnote", 2)
		})

		expect(labels(editor)).toEqual(["1", "2"])
		editor.setView(RevisionView.Original)
		await settleAll(editor)
		expect(labels(editor)).toEqual(["1"])
	})

	it("leaves out an inserted note reference where the view hides it", async () => {
		const { editor } = await open({
			body: noted("One", changed("ins", reference("footnote", 1))) + noted("Two", reference("footnote", 2)) + p("See "),
			footnotes: notes("footnote", 2)
		})

		expect(labels(editor)).toEqual(["1", "2"])
		editor.setView(RevisionView.Original)
		await settleAll(editor)
		expect(labels(editor)).toEqual(["1"])
	})

	it("labels a custom mark with itself, numbering the other notes without it", async () => {
		const { editor } = await open({
			body:
				noted("One", `${reference("footnote", 1, "<w:t>†</w:t>")}<w:r><w:t>after</w:t></w:r>`) +
				noted("Two", reference("footnote", 2)) +
				noted("Three", reference("footnote", 3, '<w:sym w:font="Times New Roman" w:char="2021"/>')) +
				noted("Four", reference("footnote", 4, " ")) +
				noted("Five", reference("footnote", 5)) +
				p("See "),
			footnotes: notes("footnote", 5)
		})

		expect(labels(editor)).toEqual(["†", "1", "‡", "*", "2"])
		expect(inserted(editor)).toEqual(["†", "1", "‡", "*", "2"])

		// A bookmark a reference leaves around the note does not hide its mark.
		select(editor, editor.session.state.doc.content.size - 1)
		expect(
			editor.execute({
				type: "crossref.insert",
				target: { kind: "note", pos: docxReferenceTargets(editor).notes[0]?.pos ?? -1 },
				show: "page",
				hyperlink: true,
				position: false
			})
		).toBe(true)
		await settleAll(editor)
		expect(labels(editor)[0]).toBe("†")
	})

	it("labels notes with the number drawn: its format, start and restarts", async () => {
		const { editor } = await open({
			body:
				noted("One", reference("endnote", 1) + reference("footnote", 1)) +
				p("Break", "<w:sectPr/>") +
				noted("Two", reference("endnote", 2) + reference("footnote", 2)) +
				p("See "),
			footnotes: notes("footnote", 2),
			endnotes: notes("endnote", 2),
			settings: '<w:footnotePr><w:numStart w:val="5"/><w:numRestart w:val="eachSect"/></w:footnotePr>'
		})

		expect(docxReferenceTargets(editor).notes.map(note => [note.kind, note.label])).toEqual([
			["endnote", "i"],
			["footnote", "5"],
			["endnote", "ii"],
			["footnote", "5"]
		])
		// Numbers the pages alone tell: the field starts with the one drawn.
		expect(inserted(editor)).toEqual(["i", "5", "ii", "5"])
		expect(inserted(editor, true)).toEqual(["i above", "5 above", "ii above", "5 above"])
	})

	it("labels a note numbered with no text by its place among all of its kind", async () => {
		const { editor } = await open({
			body:
				noted("One", reference("footnote", 1) + reference("footnote", 2)) +
				p("Break", "<w:sectPr/>") +
				noted("Two", reference("footnote", 3)) +
				p("Break", '<w:sectPr><w:footnotePr><w:numFmt w:val="none"/></w:footnotePr></w:sectPr>') +
				p("End"),
			footnotes: notes("footnote", 3)
		})

		expect(labels(editor)).toEqual(["1", "2", "3"])
	})

	it("labels notes restarting on each page as the pages draw them, else counted on, as the view without pages shows them", async () => {
		const { editor } = await open({
			body:
				noted("One", reference("footnote", 1)) +
				`<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>Two</w:t></w:r>${reference("footnote", 2)}</w:p>` +
				p("See "),
			footnotes: notes("footnote", 2),
			settings: '<w:footnotePr><w:numRestart w:val="eachPage"/></w:footnotePr>'
		})

		expect(labels(editor)).toEqual(["1", "1"])
		expect(inserted(editor)).toEqual(["1", "1"])
		editor.suspend()
		expect(labels(editor)).toEqual(["1", "2"])
	})

	it("leaves out a note reference in hidden text, which takes no number unless formatting marks show it", async () => {
		const hidden = (id: number): string => `<w:r><w:rPr><w:vanish/></w:rPr><w:footnoteReference w:id="${String(id)}"/></w:r>`
		const { editor } = await open({
			body:
				noted("One", hidden(1) + reference("footnote", 2)) +
				noted("Two", '<w:r><w:rPr><w:vanish/></w:rPr><w:footnoteReference w:customMarkFollows="1" w:id="3"/><w:t>*</w:t></w:r>') +
				// Kept as its bytes.
				`<w:sdt><w:sdtPr><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent>${noted("Three", hidden(4) + reference("footnote", 5))}</w:sdtContent></w:sdt>` +
				noted("Four", reference("footnote", 6)) +
				p("See "),
			footnotes: notes("footnote", 6)
		})

		expect(labels(editor)).toEqual(["1", "3"])
		expect(inserted(editor)).toEqual(["1", "3"])
		editor.setFormattingMarks(true)
		await settleAll(editor)
		expect(labels(editor)).toEqual(["1", "2", "*", "5"])
	})

	it("labels notes and lists by the document while the pages are suspended", async () => {
		const { editor } = await open({
			body:
				p("First", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>') +
				noted("One", reference("footnote", 1)) +
				p("Break", "<w:sectPr/>") +
				noted("Two", reference("footnote", 2, '<w:sym w:font="Times New Roman" w:char="2021"/>')) +
				noted("Three", reference("footnote", 3)) +
				noted("Four", reference("endnote", 1)) +
				p("See "),
			footnotes: notes("footnote", 3),
			endnotes: notes("endnote", 1),
			settings: '<w:footnotePr><w:numRestart w:val="eachSect"/></w:footnotePr>',
			parts: [
				NUMBERING_PART(
					`<w:abstractNum w:abstractNumId="0">${level(0, "decimal", "%1.")}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`
				)
			],
			relationships: [{ id: "rIdNumbering", type: "numbering", target: "numbering.xml" }]
		})
		const numbered = (): string[][] => docxReferenceTargets(editor).numbered.map(entry => [entry.number, entry.text])

		editor.suspend()
		expect(labels(editor)).toEqual(["1", "‡", "1", "i"])

		// The pages are as before these edits.
		for (const text of ["One", "Two", "Three", "Four"])
			editor.session.dispatch(editor.session.state.tr.insertText("Hello ", find(editor.session.state.doc, text)))

		expect(labels(editor)).toEqual(["1", "‡", "1", "i"])
		expect(inserted(editor)).toEqual(["1", "‡", "1", "i"])

		select(editor, find(editor.session.state.doc, "Hello One"))
		expect(editor.execute({ type: "note.insertFootnote" })).toBe(true)
		editor.exitStory()
		select(editor, find(editor.session.state.doc, "First"))
		editor.session.dispatch(editor.session.state.tr.split(editor.session.state.selection.from))
		editor.session.dispatch(editor.session.state.tr.insertText("Zeroth", editor.session.state.selection.from - 2))
		expect(labels(editor)).toEqual(["1", "2", "‡", "1", "i"])
		expect(inserted(editor)).toEqual(["1", "2", "‡", "1", "i"])
		expect(numbered()).toEqual([
			["1", "Zeroth"],
			["2", "First"]
		])

		editor.resume()
		await settleAll(editor)
		expect(labels(editor)).toEqual(["1", "2", "‡", "1", "i"])
	})
})

describe("cross-reference placement", () => {
	const HEADING = p("Methods", '<w:pStyle w:val="Heading1"/><w:outlineLvl w:val="0"/>') + p("See ")
	const reference = (pos: number, show: "text" | "page" = "text", position = false) =>
		({ type: "crossref.insert", target: { kind: "paragraph", pos }, show, hyperlink: true, position }) as const

	it("refuses a reference inside, or across the edge of, the text it marks", async () => {
		const opened = await open({ body: HEADING })
		const editor = opened.editor
		const session = editor.session
		const heading = paragraphAt(session.state.doc, "Methods")
		const before = session.state.doc

		// The caret at the heading's start, inside it, and a selection running into it from the next paragraph.
		for (const [from, to] of [
			[heading + 1, heading + 1],
			[heading + 4, heading + 4],
			[heading + 3, heading + 12]
		] as const) {
			select(editor, from, to)
			expect(crossReferenceRefusal(editor, reference(heading).target)).toBe("self")
			expect(editor.execute(reference(heading))).toBe(false)
		}

		expect(session.state.doc.eq(before)).toBe(true)

		// At its end the field follows the bookmark.
		select(editor, heading + 8)
		expect(crossReferenceRefusal(editor, reference(heading).target)).toBeUndefined()
		expect(editor.execute(reference(heading))).toBe(true)
		expect(paragraphs(session.state.doc)[0]).toBe("Methods{REF=Methods}")
	})

	it("writes above or below for a page reference", async () => {
		const opened = await open({ body: HEADING })
		const editor = opened.editor
		const session = editor.session
		const heading = paragraphAt(session.state.doc, "Methods")

		select(editor, session.state.doc.content.size - 1)
		expect(editor.execute(reference(heading, "page", true))).toBe(true)

		const [code] = fieldCodes(session.state.doc)

		expect(code).toMatch(/^PAGEREF _Ref\d{9} \\p \\h$/)
		// Right away, from the pages as laid out before the insert.
		expect(paragraphs(session.state.doc)[1]).toBe("See {PAGEREF=above}")
		await settleAll(editor)
		select(editor, session.state.doc.content.size - 2, session.state.doc.content.size - 1)
		expect(await editor.execute({ type: "field.update" })).toBe(true)
		expect(paragraphs(session.state.doc)[1]).toBe("See {PAGEREF=above}")
	})

	it("refuses a reference between the markers of the _Ref bookmark it would reuse", async () => {
		const opened = await open({
			body:
				'<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:outlineLvl w:val="0"/></w:pPr><w:bookmarkStart w:id="7" w:name="_Ref123456789"/><w:r><w:t>Methods</w:t></w:r><w:bookmarkEnd w:id="7"/></w:p>' +
				p("See ")
		})
		const editor = opened.editor
		const session = editor.session
		const heading = paragraphAt(session.state.doc, "Methods")
		const text = find(session.state.doc, "Methods")
		const before = session.state.doc

		// At the text's end, before the end marker: the field would land inside the bookmark.
		expect(session.state.doc.nodeAt(text + 7)?.type).toBe(nodes.marker)

		for (const at of [text, text + 3, text + 7]) {
			select(editor, at)
			expect(crossReferenceRefusal(editor, reference(heading).target)).toBe("self")
			expect(editor.execute(reference(heading))).toBe(false)
		}

		expect(session.state.doc.eq(before)).toBe(true)

		// After the end marker it follows the bookmark, which it reuses.
		select(editor, text + 8)
		expect(crossReferenceRefusal(editor, reference(heading).target)).toBeUndefined()
		expect(editor.execute(reference(heading))).toBe(true)
		expect(fieldCodes(session.state.doc)).toEqual(["REF _Ref123456789 \\h"])
		expect(paragraphs(session.state.doc)[0]).toBe("Methods{REF=Methods}")
	})

	it("offers bookmarks alone outside the body", async () => {
		const opened = await open({
			body:
				'<w:p><w:bookmarkStart w:id="1" w:name="Total"/><w:r><w:t>42</w:t></w:r><w:bookmarkEnd w:id="1"/><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="1"/></w:r></w:p>' +
				p("Methods", '<w:pStyle w:val="Heading1"/><w:outlineLvl w:val="0"/>'),
			footnotes:
				'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote><w:footnote w:id="1"><w:p><w:r><w:t>Note </w:t></w:r></w:p></w:footnote>'
		})
		const editor = opened.editor
		const heading = paragraphAt(editor.body.session.state.doc, "Methods")
		const story = editor.edits.model.stories.find(entry => entry?.kind === "footnote" && entry.id === "1")

		if (story === undefined) throw new Error("no note")

		expect(editor.enterStory(story.index, 1)).toBe(true)

		const note = editor.session

		select(editor, note.state.doc.content.size - 1)
		expect(crossReferenceRefusal(editor, reference(heading).target)).toBe("body")
		expect(editor.execute(reference(heading))).toBe(false)
		expect(crossReferenceRefusal(editor, { kind: "bookmark", name: "Total" })).toBeUndefined()
		expect(
			editor.execute({
				type: "crossref.insert",
				target: { kind: "bookmark", name: "Total" },
				show: "text",
				hyperlink: false,
				position: false
			})
		).toBe(true)
		expect(fieldCodes(note.state.doc)).toEqual(["REF Total"])
	})

	it("shows Word's error for a reference to the text of a bookmark it is in", async () => {
		const opened = await open({
			body: '<w:p><w:bookmarkStart w:id="1" w:name="Loop"/><w:r><w:t xml:space="preserve">Text </w:t></w:r><w:fldSimple w:instr=" REF Loop "><w:r><w:t>old</w:t></w:r></w:fldSimple><w:bookmarkEnd w:id="1"/></w:p>'
		})
		const editor = opened.editor
		const session = editor.session

		select(editor, 1, session.state.doc.content.size - 1)
		expect(await editor.execute({ type: "field.update" })).toBe(true)
		expect(paragraphs(session.state.doc)[0]).toBe(`Text {REF=${SELF_REFERENCE}}`)
	})
})

describe("index", () => {
	it("marks entries with XE fields and lists them sorted with their pages in an INDEX field", async () => {
		const opened = await open({
			body: p("Pears are green.") + '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' + p("Apples are red.") + p("Index here")
		})
		const editor = opened.editor
		const session = editor.session
		const doc = (): ProseMirrorNode => session.state.doc

		select(editor, find(doc(), "Pears"), find(doc(), "Pears") + 5)
		expect(editor.execute({ type: "index.mark", entry: "Pear" })).toBe(true)
		select(editor, find(doc(), "Apples"), find(doc(), "Apples") + 6)
		expect(editor.execute({ type: "index.mark", entry: "Fruit", subentry: "Apple", bold: true })).toBe(true)
		expect(editor.execute({ type: "index.mark", entry: "Pome", see: "Apple" })).toBe(true)
		expect(fieldCodes(doc())).toEqual(['XE "Pear"', 'XE "Fruit:Apple" \\b', 'XE "Pome" \\t "See Apple"'])
		expect(parseDocxEditorCommand({ type: "index.mark", entry: 'a"b' })).toBeUndefined()

		// Inserted at once: the index waits for layout to catch up with the entries just marked.
		select(editor, find(doc(), "Index here") + 10)
		expect(await editor.execute({ type: "index.insert" })).toBe(true)

		const index = doc().lastChild?.lastChild

		expect(index?.attrs["instruction"]).toBe(' INDEX \\h "A" ')
		expect(index?.attrs["result"]).toBe("F\nFruit\n\tApple, 2\nP\nPear, 1\nPome, See Apple")

		// An entry added later shows once the index is updated.
		select(editor, find(doc(), "green"), find(doc(), "green") + 5)
		expect(editor.execute({ type: "index.mark", entry: "Green" })).toBe(true)
		await settleAll(editor)
		session.dispatch(session.state.tr.setSelection(NodeSelection.create(doc(), doc().content.size - 2)))
		expect(await editor.execute({ type: "field.update" })).toBe(true)
		expect(doc().lastChild?.lastChild?.attrs["result"]).toBe("F\nFruit\n\tApple, 2\nG\nGreen, 1\nP\nPear, 1\nPome, See Apple")

		const xml = await read(await save(opened))

		expect(xml).toContain('<w:instrText xml:space="preserve"> XE "Pear" </w:instrText>')
		expect(xml).toContain("<w:br/>")
	})

	it("formats an index from its switches", () => {
		const doc = docxSchema.nodes.doc.create(null, [
			nodes.paragraph.create(null, [
				nodes.field.create({ type: "XE", instruction: ' XE "beta" ' }),
				nodes.field.create({ type: "XE", instruction: ' XE "Alpha:two" ' }),
				nodes.field.create({ type: "XE", instruction: ' XE "Alpha:one" \\f "x" ' }),
				nodes.field.create({ type: "XE", instruction: ' XE "beta" ' })
			])
		])
		const pages = [3, 1, 2, 7]
		let k = 0
		const pageOf = (): { index: number; text: string } => {
			const page = pages[k++ % pages.length] ?? 0

			return { index: page, text: String(page) }
		}

		expect(indexResult(parseFieldCode(' INDEX \\e "\t" \\l "; " '), doc, pageOf, "en")).toBe("Alpha\n\tone\t2\n\ttwo\t1\nbeta\t3; 7")
		k = 0
		expect(indexResult(parseFieldCode(' INDEX \\f "x" '), doc, pageOf, "en")).toBe("Alpha\n\tone, 3")
		expect(indexResult(parseFieldCode(" INDEX "), docxSchema.nodes.doc.create(null, [nodes.paragraph.create()]), pageOf, "en")).toBe(
			NO_INDEX_ENTRIES
		)
		expect(indexResult(parseFieldCode(" INDEX "), doc, () => undefined, "en")).toBeUndefined()
	})

	it("gives each letter one heading, as the language tells letters apart", () => {
		const headings = (language: string, ...names: string[]): string[] => {
			const doc = docxSchema.nodes.doc.create(null, [
				nodes.paragraph.create(
					null,
					names.map(name => nodes.field.create({ type: "XE", instruction: ` XE "${name}" \\t "x" ` }))
				)
			])

			return (indexResult(parseFieldCode(' INDEX \\h "A" '), doc, () => undefined, language) ?? "")
				.split("\n")
				.filter(line => !line.endsWith(", x"))
		}

		expect(headings("de-DE", "Apfel", "Ähre", "Ärger", "Auto", "Zoo", "Übel", "Uhr", "Unter")).toEqual(["A", "U", "Z"])
		expect(headings("fr-FR", "Eau", "École", "Effet", "Été", "Odeur", "Œuvre", "Offre", "Æon", "Air")).toEqual(["A", "E", "O"])
		// Letters of their own, in either form of the text.
		expect(headings("sv-SE", "Apa", "Ärta", "A\u0308pple", "Öl", "Ål", "Zoo")).toEqual(["A", "Z", "Å", "Ä", "Ö"])
		expect(headings("da-DK", "Abe", "Ærø", "Ørn")).toEqual(["A", "Æ", "Ø"])
		// "Aa" is the letter Å in Danish and Norwegian, two letters elsewhere.
		expect(headings("da-DK", "Abe", "Zoo", "Åbo", "Aalborg", "Århus", "Aarhus")).toEqual(["A", "Z", "Å"])
		expect(headings("nb-NO", "Abel", "Aasen", "aase")).toEqual(["A", "Å"])
		expect(headings("en", "Aaron", "Abel")).toEqual(["A"])
		expect(headings("ko-KR", "가방", "나무")).toEqual(["가", "나"])
		expect(headings("en", "1984", "42", "Apple", "élan", "Echo")).toEqual(["#", "A", "E"])
		// A letter with a stroke has no decomposition.
		expect(headings("en", "Đakovo", "Durham", "Łódź", "London", "Lviv", "Ørsted", "Oslo", "Otter")).toEqual(["D", "L", "O"])
		expect(headings("pl-PL", "Lublin", "Łódź")).toEqual(["L", "Ł"])
	})

	it("writes the cross-reference and the empty index in the host's language", async () => {
		const opened = await open({ body: p("Pome") + p("Index here") })
		const editor = opened.editor
		const doc = (): ProseMirrorNode => editor.session.state.doc

		Object.assign(opened.context, {
			strings: {
				...DEFAULT_EDIT_STRINGS,
				indexSee: (term: string) => `"${term}\\" を参照`,
				noIndexEntries: "Keine Einträge.",
				noSources: "Keine Quellen."
			}
		})
		select(editor, find(doc(), "Index here") + 10)
		expect(await editor.execute({ type: "index.insert" })).toBe(true)
		expect(doc().lastChild?.lastChild?.attrs["result"]).toBe("Keine Einträge.")
		select(editor, 5)
		expect(editor.execute({ type: "index.mark", entry: "Pome", see: "$&" })).toBe(true)
		// Quotes and backslashes would end the field's argument.
		expect(fieldCodes(doc())[0]).toBe('XE "Pome" \\t "$& を参照"')
	})
})
