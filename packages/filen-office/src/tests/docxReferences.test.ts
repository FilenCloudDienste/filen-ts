import type { Node as ProseMirrorNode } from "prosemirror-model"
import { NodeSelection, TextSelection } from "prosemirror-state"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { bytesSource, OpcPackage } from "@filen/office/core/opc"
import { crossReferenceRefusal, docxSchema, parseDocxEditorCommand, type DocxEditContext } from "@filen/office/core/docx/edit"
import { prepareDocxSave, saveDocx } from "@filen/office/core/docx/write"
import type { DocxPackage } from "@filen/office/core/docx"
import { docxReferenceTargets, type PagedEditor } from "@filen/office/core/docx/paged"
import { sessionBookmarks } from "../core/docx/fields/bookmarks"
import { parseFieldCode } from "../core/docx/fields/code"
import { SELF_REFERENCE } from "../core/docx/fields/evaluate"
import { indexResult, NO_INDEX_ENTRIES } from "../core/docx/fields/indexes"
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
})

describe("insert cross-reference", () => {
	it("refuses targets that do not hold together", () => {
		const base = { type: "crossref.insert", hyperlink: true, position: false }

		expect(parseDocxEditorCommand({ ...base, target: { kind: "note", pos: 3 }, show: "number" })).toBeUndefined()
		expect(parseDocxEditorCommand({ ...base, target: { kind: "caption", pos: 3, part: "all" }, show: "text" })).toBeUndefined()
		expect(parseDocxEditorCommand({ ...base, target: { kind: "bookmark", name: "a b" }, show: "text" })).toBeUndefined()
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
		expect(targets.notes.map(note => [note.kind, note.index])).toEqual([["footnote", 1]])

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
})
