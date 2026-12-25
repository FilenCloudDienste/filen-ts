import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { abstractNumbering, planNumbering } from "../core/docx/write/numbering"
import { styleDefinition } from "../core/docx/write/styles"
import { Names } from "../core/docx/write/markup"
import { bytesSource } from "@filen/office/core/opc"
import { layoutDocument, openDocxPackage } from "@filen/office/core/docx"
import { DocxEditorSession, openDocxEditContext } from "@filen/office/core/docx/edit"
import { DocumentEdits, PagedEditor } from "@filen/office/core/docx/paged"
import { HitTester } from "@filen/office/core/text"
import { NUMBERING_PART, STYLES_PART, nodeText, sessionOf } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { HmtxMeasurer, loadDocx } from "./layoutFixtures"

const STYLES = STYLES_PART(
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:after="160"/></w:pPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/></w:style>'
)

const NUMBERING = NUMBERING_PART(
	'<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>' +
		'<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
		'<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
)

const PARTS = {
	parts: [STYLES, NUMBERING],
	relationships: [
		{ id: "rIdS", type: "styles", target: "styles.xml" },
		{ id: "rIdN", type: "numbering", target: "numbering.xml" }
	]
}

function select(session: DocxEditorSession, from: number, to: number = from): void {
	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
}

// Types `text` at the caret one character at a time, as a view dispatches typing.
function type(session: DocxEditorSession, text: string): void {
	for (const character of text) session.dispatch(session.state.tr.insertText(character))
}

// [text, mark names] of each text node of a paragraph.
function runs(paragraph: Node): [string, string[]][] {
	const out: [string, string[]][] = []

	paragraph.forEach(child => {
		if (child.isText) out.push([child.text ?? "", child.marks.filter(mark => mark.type.name !== "run").map(mark => mark.type.name)])
	})

	return out
}

describe("docx character formatting at a caret inside a word", () => {
	it("formats the whole word and keeps the caret", async () => {
		const session = await sessionOf({ body: p("alpha beta gamma"), ...PARTS })

		// "be|ta"
		select(session, 9)
		session.execute({ type: "format.bold" })
		expect(runs(session.state.doc.child(0))).toEqual([
			["alpha ", []],
			["beta", ["bold"]],
			[" gamma", []]
		])
		expect(session.state.selection.empty).toBe(true)
		expect(session.state.selection.from).toBe(9)
		expect(session.snapshot().formats.bold).toBe("on")

		// Again: the word goes back.
		session.execute({ type: "format.bold" })
		expect(runs(session.state.doc.child(0))).toEqual([["alpha beta gamma", []]])

		// A run command (font size) and Ctrl+Space take the word too.
		session.execute({ type: "font.size", halfPoints: 40 })
		expect(runs(session.state.doc.child(0))).toEqual([
			["alpha ", []],
			["beta", ["size"]],
			[" gamma", []]
		])
		session.execute({ type: "format.clear" })
		expect(runs(session.state.doc.child(0))[1]).toEqual(["beta", ["plain"]])
		expect(session.state.selection.from).toBe(9)
	})

	it("sets what is typed next at a word's edge", async () => {
		const session = await sessionOf({ body: p("alpha beta"), ...PARTS })

		// "alpha |beta": the start of a word is not inside it.
		select(session, 7)
		session.execute({ type: "format.bold" })
		expect(runs(session.state.doc.child(0))).toEqual([["alpha beta", []]])
		expect(session.state.storedMarks?.map(mark => mark.type.name)).toContain("bold")

		// "alpha| beta": nor is its end.
		select(session, 6)
		session.execute({ type: "font.size", halfPoints: 40 })
		expect(runs(session.state.doc.child(0))).toEqual([["alpha beta", []]])
		expect(session.state.storedMarks?.map(mark => mark.type.name)).toContain("size")
	})
})

describe("docx AutoFormat As You Type", () => {
	it("starts a bulleted list from '* ' and undoes to the typed text", async () => {
		const session = await sessionOf({ body: p(""), ...PARTS })

		select(session, 1)
		type(session, "* ")
		expect(nodeText(session.state.doc.child(0))).toBe("")
		expect(session.state.doc.child(0).attrs).toMatchObject({ numId: 1, ilvl: 0, styleId: "ListParagraph" })
		expect(session.snapshot().paragraph.list).toBe("bullet")

		// Typing goes on in the item; undo takes the typing back, then the AutoFormat alone.
		type(session, "x")
		session.execute({ type: "history.undo" })
		expect(nodeText(session.state.doc.child(0))).toBe("")
		expect(session.state.doc.child(0).attrs["numId"]).toBe(1)
		session.execute({ type: "history.undo" })
		expect(nodeText(session.state.doc.child(0))).toBe("* ")
		expect(session.state.doc.child(0).attrs).toMatchObject({ numId: null, styleId: null })
	})

	it("starts a numbered list at the typed number and format", async () => {
		const cases: [string, { format: string; suffix: string; start: number }][] = [
			["1. ", { format: "decimal", suffix: ".", start: 1 }],
			["3) ", { format: "decimal", suffix: ")", start: 3 }],
			["b. ", { format: "lowerLetter", suffix: ".", start: 2 }],
			["A) ", { format: "upperLetter", suffix: ")", start: 1 }],
			["i. ", { format: "lowerRoman", suffix: ".", start: 1 }],
			["IV. ", { format: "upperRoman", suffix: ".", start: 4 }]
		]

		for (const [typed, first] of cases) {
			const session = await sessionOf({ body: p(""), ...PARTS })

			select(session, 1)
			type(session, typed)

			const paragraph = session.state.doc.child(0)

			expect(nodeText(paragraph), typed).toBe("")
			expect(paragraph.attrs["numId"], typed).toBe(-1)
			expect([...session.newLists], typed).toEqual([[-1, { kind: "numbered", basedOn: null, first }]])
		}
	})

	it("leaves other text, list items, content after the start and a disabled setting alone", async () => {
		// Capitals left as typed: AutoCorrect would start the sentence with one.
		for (const typed of ["1.5 ", "ab. ", "iiii. ", "x1. ", "** "]) {
			const session = await sessionOf({ body: p(""), ...PARTS }, { autoFormat: { lists: true, quotes: true, capitalize: false } })

			select(session, 1)
			type(session, typed)
			expect(nodeText(session.state.doc.child(0)), typed).toBe(typed)
			expect(session.state.doc.child(0).attrs["numId"], typed).toBeNull()
		}

		// Not at the start of the paragraph.
		const later = await sessionOf({ body: p("Text"), ...PARTS })

		select(later, 5)
		type(later, " 1. ")
		expect(nodeText(later.state.doc.child(0))).toBe("Text 1. ")

		const off = await sessionOf({ body: p(""), ...PARTS }, { autoFormat: { lists: false, quotes: false } })

		select(off, 1)
		type(off, '1. "a"')
		expect(nodeText(off.state.doc.child(0))).toBe('1. "a"')
	})

	it("makes typed quotes curly, each undoable on its own", async () => {
		const session = await sessionOf({ body: p(""), ...PARTS })

		select(session, 1)
		type(session, "\"It's ('a') 'b' —\"c\"")
		expect(nodeText(session.state.doc.child(0))).toBe("“It’s (‘a’) ‘b’ —“c”")

		// Undo right after a quote gives back the straight one.
		session.execute({ type: "history.undo" })
		expect(nodeText(session.state.doc.child(0)).endsWith('c"')).toBe(true)
	})

	it("types the quotes of the run's language, the apostrophe in a word in every language", async () => {
		const cases: [string, string][] = [
			["en-US", "“Er sagt’s ‘x’”"],
			["de-DE", "„Er sagt’s ‚x’“"],
			["fr-FR", "«\u00a0Er sagt’s ‘x’\u00a0»"],
			["pl-PL", "„Er sagt’s ‚x’”"],
			["sv-SE", "”Er sagt’s ’x’”"],
			["ja-JP", "“Er sagt’s ‘x’”"]
		]

		for (const [language, typed] of cases) {
			const session = await sessionOf({
				body: `<w:p><w:r><w:rPr><w:lang w:val="${language}"/></w:rPr><w:t>a</w:t></w:r></w:p>`,
				...PARTS
			})

			select(session, 1)
			type(session, "\"Er sagt's 'x'\"")
			expect(nodeText(session.state.doc.child(0)), language).toBe(`${typed}a`)
		}
	})

	it("types the quotes of the document's default language where the run names none", async () => {
		const styles = STYLES_PART(
			'<w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="de-DE"/></w:rPr></w:rPrDefault></w:docDefaults>' +
				'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
		)
		const session = await sessionOf({
			body: p(""),
			parts: [styles],
			relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
		})

		select(session, 1)
		type(session, '"ja"')
		expect(nodeText(session.state.doc.child(0))).toBe("„ja“")
	})

	it("passes the host's AutoFormat setting through the paged editor to every story's session", async () => {
		const bytes = buildDocx({ body: p(""), ...PARTS })
		const loaded = await loadDocx(bytes)
		const opened = await openDocxPackage(bytesSource(bytes))

		if (!opened.ok) throw new Error(opened.message)

		const context = await openDocxEditContext(opened.package, loaded.model, { store: loaded.store, resolver: loaded.resolver })
		const edits = new DocumentEdits(loaded.model)
		const layout = layoutDocument(edits.model, loaded.resolver, loaded.fonts, new HmtxMeasurer(), {
			store: loaded.store,
			sliceMs: Infinity,
			edits
		})

		await layout.done

		const options = { autoFormat: { lists: false, quotes: false } }
		const editor = new PagedEditor({
			session: new DocxEditorSession(context, options),
			edits,
			layout,
			tester: new HitTester(layout.styles),
			sessionOptions: options
		})
		const note = editor.addStory("footnote")

		if (note === undefined) throw new Error("no note")

		for (const session of [editor.body.session, note]) {
			select(session, 1)
			type(session, '1. "a"')
			expect(nodeText(session.state.doc.child(0))).toBe('1. "a"')
			expect(session.state.doc.child(0).attrs["numId"]).toBeNull()
		}

		editor.dispose()
	})
})

describe("docx lists and the List Paragraph style", () => {
	it("gives a Normal paragraph List Paragraph and takes it away with the list", async () => {
		const session = await sessionOf({ body: p("one") + p("two", '<w:pStyle w:val="Quote"/>'), ...PARTS })

		select(session, 2, session.state.doc.content.size - 2)
		session.execute({ type: "list.bullet" })
		expect(session.state.doc.child(0).attrs).toMatchObject({ numId: 1, styleId: "ListParagraph" })
		// Another style stays.
		expect(session.state.doc.child(1).attrs).toMatchObject({ numId: 1, styleId: "Quote" })
		expect([...session.missingStyles]).toEqual([["ListParagraph", "List Paragraph"]])
		select(session, 2)
		expect(session.snapshot().paragraph).toMatchObject({ style: "custom", styleName: "List Paragraph", list: "bullet" })
		select(session, 2, session.state.doc.content.size - 2)

		session.execute({ type: "list.bullet" })
		expect(session.state.doc.child(0).attrs).toMatchObject({ numId: null, styleId: null })
		expect(session.state.doc.child(1).attrs).toMatchObject({ numId: null, styleId: "Quote" })
		expect([...session.missingStyles]).toEqual([])
	})

	it("uses the document's own List Paragraph", async () => {
		const styles = STYLES_PART(
			'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
				'<w:style w:type="paragraph" w:styleId="Listenabsatz"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/></w:style>'
		)
		const session = await sessionOf({ body: p("one"), ...PARTS, parts: [styles, NUMBERING] })

		select(session, 2)
		session.execute({ type: "list.numbered" })
		expect(session.state.doc.child(0).attrs["styleId"]).toBe("Listenabsatz")
		session.execute({ type: "list.numbered" })
		expect(session.state.doc.child(0).attrs["styleId"]).toBeNull()
	})

	it("writes Word's List Paragraph definition", () => {
		const xml = styleDefinition(new Names("w", ""), "ListParagraph", "List Paragraph", { paragraph: "Normal", character: undefined })

		expect(xml).toBe(
			'<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/>' +
				'<w:uiPriority w:val="34"/><w:qFormat/><w:pPr><w:ind w:left="720"/><w:contextualSpacing/></w:pPr><w:rPr></w:rPr></w:style>'
		)
	})

	it("reads past Word's rendered page break as past other marks without text", async () => {
		// Without a mark, then a proofing mark, a bookmark and a rendered page break before the text typed.
		const leading = [
			"",
			'<w:proofErr w:type="spellStart"/>',
			'<w:bookmarkStart w:id="0" w:name="b"/><w:bookmarkEnd w:id="0"/>',
			"<w:r><w:lastRenderedPageBreak/></w:r>"
		]

		for (const mark of leading) {
			const open = async (): Promise<DocxEditorSession> => {
				const session = await sessionOf({ body: `<w:p>${mark}<w:r><w:t>x</w:t></w:r></w:p>`, ...PARTS })
				const end = session.state.doc.child(0).nodeSize - 1

				// The caret behind the mark, as a Backspace of the text leaves it.
				select(session, end)
				session.dispatch(session.state.tr.delete(end - 1, end))

				return session
			}
			const numbered = await open()

			type(numbered, "1. ")
			expect(numbered.snapshot().paragraph.list, mark).toBe("numbered")
			expect(numbered.state.doc.child(0).textContent, mark).toBe("")
			// The mark stays.
			expect(numbered.state.doc.child(0).childCount > 0, mark).toBe(mark !== "")

			const quoted = await open()

			type(quoted, '"')
			expect(quoted.state.doc.child(0).textContent, mark).toBe("\u201c")
		}

		const middle = await sessionOf({
			body: '<w:p><w:r><w:t xml:space="preserve">It ended. </w:t></w:r><w:r><w:lastRenderedPageBreak/></w:r></w:p>',
			...PARTS
		})

		select(middle, middle.state.doc.child(0).nodeSize - 1)
		type(middle, '"')
		expect(middle.state.doc.child(0).textContent).toBe("It ended. \u201c")
	})

	it("types with the paragraph mark's formatting behind a rendered page break in an empty paragraph", async () => {
		const session = await sessionOf({
			body: "<w:p><w:pPr><w:rPr><w:b/></w:rPr></w:pPr><w:r><w:lastRenderedPageBreak/></w:r></w:p>",
			...PARTS
		})

		select(session, session.state.doc.child(0).nodeSize - 1)
		expect(session.snapshot().formats.bold).toBe("on")
	})

	it("makes no list where the document's protection allows only styles", async () => {
		const autoFormat = { lists: true, quotes: true, replace: false, capitalize: false }
		const settings = (protection: string): string => `<w:documentProtection ${protection} w:enforcement="1"/>`

		for (const text of ["1. ", "* "]) {
			const limited = await sessionOf({ body: p(""), ...PARTS, settings: settings('w:formatting="1"') }, { autoFormat })

			select(limited, 1)
			type(limited, text)
			expect(limited.state.doc.child(0).textContent).toBe(text)
			expect(limited.state.doc.child(0).attrs["numId"]).toBeNull()

			// Tracked changes protection leaves formatting free.
			const tracked = await sessionOf({ body: p(""), ...PARTS, settings: settings('w:edit="trackedChanges"') }, { autoFormat })

			tracked.context.identity.author = "Ada"
			select(tracked, 1)
			type(tracked, text)
			expect(tracked.state.doc.child(0).attrs["numId"]).not.toBeNull()
		}
	})

	it("writes an AutoFormat list's first level from its typed number", () => {
		const xml = abstractNumbering(new Names("w", ""), 7, { kind: "numbered", first: { format: "upperRoman", suffix: ")", start: 4 } })

		expect(xml).toContain(
			'<w:lvl w:ilvl="0"><w:start w:val="4"/><w:numFmt w:val="upperRoman"/><w:lvlText w:val="%1)"/><w:lvlJc w:val="right"/>'
		)
		expect(xml).toContain('<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2."/>')

		const planned = planNumbering(
			undefined,
			undefined,
			new Map([[-1, { kind: "numbered", basedOn: null, first: { format: "decimal", suffix: ".", start: 3 } }]])
		)

		expect(new TextDecoder().decode(planned.bytes() ?? new Uint8Array())).toContain('<w:start w:val="3"/>')
	})
})
