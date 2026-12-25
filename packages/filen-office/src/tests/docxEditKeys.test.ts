import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { RevisionFlag } from "@filen/office/core/docx"
import { DocxEditorSession, markerKey, openDocxEditContext, type MarkerList } from "@filen/office/core/docx/edit"
import { joinBackward, joinForward, splitParagraph, type KeyLike } from "../core/docx/paged/keys"
import { resolveChanges, storyReviewIndex } from "../core/docx/review/accept"
import { commandForKey } from "./docxKeyHelpers"
import { NUMBERING_PART, STYLES_PART, markerKeys, openSpec, sessionOf } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// Enter, Backspace and shortcuts as Word's.

const STYLES = STYLES_PART(
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:next w:val="Quote"/></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Bulleted"><w:name w:val="Bulleted"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>'
)

const NUMBERING = NUMBERING_PART(
	'<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>' +
		'<w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/><w:lvlText w:val="o"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>' +
		'<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
)

const PARTS = {
	parts: [STYLES, NUMBERING],
	relationships: [
		{ id: "rIdS", type: "styles", target: "styles.xml" },
		{ id: "rIdN", type: "numbering", target: "numbering.xml" }
	]
}

const NUM = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'

function caret(session: DocxEditorSession, pos: number): void {
	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, pos)))
}

function enter(session: DocxEditorSession): void {
	const tr = splitParagraph(session.state, session.formats)

	expect(tr).not.toBeNull()
	expect(tr !== null && session.dispatch(tr)).toBe(true)
}

function type(session: DocxEditorSession, text: string): void {
	session.dispatch(session.state.tr.insertText(text))
}

function markNames(paragraph: Node): string[] {
	const names: string[] = []

	paragraph.forEach(child => {
		for (const mark of child.marks)
			names.push(mark.attrs["value"] === undefined ? mark.type.name : `${mark.type.name}=${String(mark.attrs["value"])}`)
	})

	return names.filter(name => name !== "run").sort()
}

function key(key: string, code: string, modifiers: Partial<KeyLike> = {}): KeyLike {
	return { key, code, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...modifiers }
}

describe("docx Enter", () => {
	it("keeps the caret's run formatting for text typed in the new paragraph", async () => {
		const session = await sessionOf({
			body: '<w:p><w:r><w:rPr><w:b/><w:sz w:val="40"/></w:rPr><w:t>Bold big</w:t></w:r></w:p>',
			...PARTS
		})

		caret(session, 9)
		enter(session)
		type(session, "x")

		expect(session.state.doc.childCount).toBe(2)
		expect(session.state.doc.child(1).textContent).toBe("x")
		expect(markNames(session.state.doc.child(1))).toEqual(markNames(session.state.doc.child(0)))
		expect(markNames(session.state.doc.child(1))).toContain("size=40")
	})

	it("keeps a formatting toggled at the caret", async () => {
		const session = await sessionOf({ body: p("plain"), ...PARTS })

		caret(session, 6)
		expect(session.execute({ type: "format.bold" })).toBe(true)
		enter(session)
		type(session, "x")

		expect(markNames(session.state.doc.child(1))).toEqual(["bold=true"])
	})

	it("does not carry a link into the new paragraph", async () => {
		const session = await sessionOf({
			body: '<w:p><w:hyperlink w:anchor="top"><w:r><w:rPr><w:i/></w:rPr><w:t>link</w:t></w:r></w:hyperlink></w:p>',
			...PARTS
		})

		caret(session, 5)
		enter(session)
		type(session, "x")

		const names = markNames(session.state.doc.child(1))

		expect(names).toContain("italic=true")
		expect(names).not.toContain("link")
	})

	it("gives the new paragraph the style's following style at the paragraph's end only", async () => {
		const session = await sessionOf({
			body: p("Title", '<w:pStyle w:val="Heading1"/>') + p("Said", '<w:pStyle w:val="Quote"/>'),
			...PARTS
		})

		caret(session, 6)
		enter(session)
		expect(session.state.doc.child(0).attrs["styleId"]).toBe("Heading1")
		// Normal is the default paragraph style: no style id.
		expect(session.state.doc.child(1).attrs["styleId"]).toBeNull()

		// A style following itself keeps it.
		const quote = session.state.doc.child(0).nodeSize + session.state.doc.child(1).nodeSize

		caret(session, quote + 5)
		enter(session)
		expect(session.state.doc.child(3).attrs["styleId"]).toBe("Quote")

		// Mid-paragraph: both halves keep the heading.
		caret(session, 3)
		enter(session)
		expect(session.state.doc.child(0).attrs["styleId"]).toBe("Heading1")
		expect(session.state.doc.child(1).attrs["styleId"]).toBe("Heading1")
	})

	it("ends the list in an empty item instead of adding another", async () => {
		const session = await sessionOf({
			body: p("one", NUM) + `<w:p><w:pPr>${NUM}</w:pPr></w:p>` + p("styled", '<w:pStyle w:val="Bulleted"/>'),
			...PARTS
		})
		const second = session.state.doc.child(0).nodeSize + 1

		caret(session, second)
		enter(session)
		expect(session.state.doc.childCount).toBe(3)
		expect(session.formats.listOf(session.state.doc.child(1))).toBeUndefined()
		expect(session.state.doc.child(1).attrs["numId"]).toBeNull()

		// Text in a list item: Enter at its end adds an item.
		caret(session, second - 2)
		enter(session)
		expect(session.state.doc.childCount).toBe(4)
		expect(session.formats.listOf(session.state.doc.child(1))).toBeDefined()
	})

	it("ends the list in an item holding only Word's rendered page break", async () => {
		const session = await sessionOf({
			body: `<w:p><w:pPr>${NUM}</w:pPr><w:r><w:lastRenderedPageBreak/></w:r></w:p>`,
			...PARTS
		})

		caret(session, 2)
		enter(session)
		expect(session.state.doc.childCount).toBe(1)
		expect(session.formats.listOf(session.state.doc.child(0))).toBeUndefined()
	})

	it("switches off numbering a style gives in an empty item", async () => {
		const session = await sessionOf({ body: p("one", '<w:pStyle w:val="Bulleted"/>'), ...PARTS })

		caret(session, 4)
		enter(session)
		expect(session.formats.listOf(session.state.doc.child(1))).toBeDefined()
		enter(session)
		expect(session.state.doc.childCount).toBe(2)
		expect(session.state.doc.child(1).attrs["numId"]).toBe(0)
		expect(session.formats.listOf(session.state.doc.child(1))).toBeUndefined()
	})
})

describe("Enter in a paragraph starting a page", () => {
	const flags = (session: DocxEditorSession): unknown[] =>
		Array.from({ length: session.state.doc.childCount }, (_, k) => session.state.doc.child(k).attrs["pageBreakBefore"])
	const open = async (body: string, format: "docx" | "odt" | "rtf"): Promise<DocxEditorSession> => {
		const { pkg, model } = await openSpec({ body, ...PARTS })

		return new DocxEditorSession(await openDocxEditContext(pkg, model, { format }))
	}
	const BROKEN = p("before") + p("text", "<w:pageBreakBefore/>")
	// The caret at `offset` in the second paragraph.
	const at = (session: DocxEditorSession, offset: number): void => caret(session, session.state.doc.child(0).nodeSize + 1 + offset)

	it("starts no page again with the new paragraph of an OpenDocument text", async () => {
		for (const offset of [0, 2, 4]) {
			const session = await open(BROKEN, "odt")

			at(session, offset)
			enter(session)
			expect(flags(session), String(offset)).toEqual([null, true, null])
			expect(session.state.selection.from, String(offset)).toBe(session.state.doc.content.size - 1 - (4 - offset))
		}

		// Text typed at its end still takes the caret's formatting.
		const bold = await open(
			p("before") + "<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>text</w:t></w:r></w:p>",
			"odt"
		)

		at(bold, 4)
		enter(bold)
		type(bold, "x")
		expect(markNames(bold.state.doc.child(2))).toEqual(["bold=true"])
	})

	it("keeps the paragraph's own setting on both halves in other formats", async () => {
		for (const format of ["docx", "rtf"] as const) {
			const session = await open(BROKEN, format)

			at(session, 2)
			enter(session)
			expect(flags(session)).toEqual([null, true, true])
		}
	})
})

describe("docx Backspace", () => {
	it("removes the number at a list item's start, the text staying where it was", async () => {
		const session = await sessionOf({ body: p("one", NUM) + p("two", NUM), ...PARTS })

		for (const at of [session.state.doc.child(0).nodeSize + 1, 1]) {
			caret(session, at)

			const tr = joinBackward(session.state, session.formats)

			expect(tr).toBeTruthy()
			expect(tr !== null && tr !== false && session.dispatch(tr)).toBe(true)
		}

		expect(session.state.doc.childCount).toBe(2)

		for (let k = 0; k < 2; k++) {
			const paragraph = session.state.doc.child(k)

			expect(session.formats.listOf(paragraph)).toBeUndefined()
			expect(session.formats.paragraph(paragraph).props.indent).toMatchObject({ start: 720, firstLine: 0 })
		}

		// Without numbering, the next Backspace joins.
		caret(session, session.state.doc.child(0).nodeSize + 1)

		const join = joinBackward(session.state, session.formats)

		expect(join !== null && join !== false && session.dispatch(join)).toBe(true)
		expect(session.state.doc.childCount).toBe(1)
		expect(session.state.doc.child(0).textContent).toBe("onetwo")
	})
})

describe("docx joining at an empty paragraph", () => {
	const HEADING = '<w:pStyle w:val="Heading1"/><w:jc w:val="center"/>'
	const DIRECTIONS = ["Backspace", "Delete"] as const

	// The key at the edge between paragraph `index` and the next one.
	function join(session: DocxEditorSession, direction: (typeof DIRECTIONS)[number], index: number): boolean {
		let at = 0

		for (let k = 0; k <= index; k++) at += session.state.doc.child(k).nodeSize

		caret(session, direction === "Backspace" ? at + 1 : at - 1)

		const tr = direction === "Backspace" ? joinBackward(session.state, session.formats) : joinForward(session.state, session.formats)

		return tr !== null && tr !== false && session.dispatch(tr)
	}

	function shown(session: DocxEditorSession): unknown[] {
		const out: unknown[] = []

		session.state.doc.forEach(node => out.push([node.textContent, node.attrs["styleId"], node.attrs["align"]]))

		return out
	}

	it.each(DIRECTIONS)("gives an OpenDocument text's page break to the paragraph below through %s", async direction => {
		for (const format of ["docx", "odt"] as const) {
			const { pkg, model } = await openSpec({
				body: p("Intro") + "<w:p><w:pPr><w:pageBreakBefore/></w:pPr></w:p>" + p("Head", HEADING),
				...PARTS
			})
			const session = new DocxEditorSession(await openDocxEditContext(pkg, model, { format }))

			expect(join(session, direction, 1)).toBe(true)
			expect(shown(session)).toEqual([
				["Intro", null, null],
				["Head", "Heading1", "center"]
			])
			expect(session.state.doc.child(1).attrs["pageBreakBefore"], format).toBe(format === "odt" ? true : null)
			expect(session.state.selection.head).toBe(session.state.doc.child(0).nodeSize + 1)
		}
	})

	for (const direction of DIRECTIONS) {
		it(`keeps the formatting of the paragraph below through ${direction}`, async () => {
			const session = await sessionOf({ body: p("Intro") + "<w:p/>" + p("Head", HEADING) + p("End"), ...PARTS })
			const doc = session.state.doc

			expect(join(session, direction, 1)).toBe(true)
			expect(shown(session)).toEqual([
				["Intro", null, null],
				["Head", "Heading1", "center"],
				["End", null, null]
			])
			expect(session.state.selection.head).toBe(session.state.doc.child(0).nodeSize + 1)
			expect(session.execute({ type: "history.undo" })).toBe(true)
			expect(session.state.doc.eq(doc)).toBe(true)
		})

		it(`does not make body text below an empty heading a heading through ${direction}`, async () => {
			const session = await sessionOf({ body: `<w:p><w:pPr>${HEADING}</w:pPr></w:p>` + p("Body"), ...PARTS })

			expect(join(session, direction, 0)).toBe(true)
			expect(shown(session)).toEqual([["Body", null, null]])
		})

		it(`joins two empty paragraphs, and text to text, as the first one through ${direction}`, async () => {
			const empty = await sessionOf({ body: `<w:p><w:pPr>${HEADING}</w:pPr></w:p><w:p/>` + p("End"), ...PARTS })

			expect(join(empty, direction, 0)).toBe(true)
			expect(shown(empty)).toEqual([
				["", "Heading1", "center"],
				["End", null, null]
			])

			const text = await sessionOf({ body: p("Head", HEADING) + p("Body"), ...PARTS })

			expect(join(text, direction, 0)).toBe(true)
			expect(shown(text)).toEqual([["HeadBody", "Heading1", "center"]])
		})

		it(`keeps an empty paragraph that ends a section through ${direction}`, async () => {
			const session = await sessionOf({
				body: p("Intro") + '<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr></w:p>' + p("Head", HEADING),
				...PARTS
			})
			const doc = session.state.doc

			expect(join(session, direction, 1)).toBe(false)
			expect(session.state.doc.eq(doc)).toBe(true)
		})

		it(`keeps the range markers before the empty paragraph in their order through ${direction}`, async () => {
			const session = await sessionOf({
				body:
					'<w:p><w:bookmarkStart w:id="1" w:name="a"/><w:r><w:t>Intro</w:t></w:r></w:p>' +
					'<w:bookmarkEnd w:id="1"/><w:bookmarkStart w:id="3" w:name="c"/><w:bookmarkEnd w:id="3"/><w:bookmarkStart w:id="2" w:name="b"/><w:p/>' +
					'<w:bookmarkStart w:id="4" w:name="d"/>' +
					p("Head", HEADING) +
					'<w:bookmarkEnd w:id="2"/><w:bookmarkEnd w:id="4"/>' +
					p("End"),
				...PARTS
			})
			const keys = markerKeys(session.state.doc)

			expect(join(session, direction, 1)).toBe(true)
			expect(markerKeys(session.state.doc)).toEqual(keys)

			const head = session.state.doc.child(1)

			expect([head.textContent, head.attrs["styleId"]]).toEqual(["Head", "Heading1"])
			expect((head.attrs["before"] as MarkerList).map(markerKey)).toEqual([
				"bookmarkEnd:1",
				"bookmarkStart:3",
				"bookmarkEnd:3",
				"bookmarkStart:2",
				"bookmarkStart:4"
			])
		})

		it(`records the empty paragraph as deleted while changes are tracked through ${direction}`, async () => {
			for (const between of ["", '<w:bookmarkEnd w:id="1"/>']) {
				const session = await sessionOf({
					body:
						(between === ""
							? p("Intro")
							: '<w:p><w:bookmarkStart w:id="1" w:name="a"/><w:r><w:t>Intro</w:t></w:r></w:p>' + between) +
						"<w:p/>" +
						p("Head", HEADING),
					...PARTS
				})
				const { identity, review } = session.context

				identity.author = "Ann"
				review.tracking = true

				const keys = markerKeys(session.state.doc)

				expect(join(session, direction, 1)).toBe(true)
				expect(shown(session)).toEqual([
					["Intro", null, null],
					["", null, null],
					["Head", "Heading1", "center"]
				])
				expect(session.state.doc.child(1).attrs["revision"]).toBe(RevisionFlag.Deleted)
				expect(markerKeys(session.state.doc)).toEqual(keys)
				// Past the deleted line, as typing goes on.
				expect(session.state.selection.head).toBe(
					direction === "Backspace" ? session.state.doc.child(0).nodeSize + 1 : session.state.doc.child(0).nodeSize + 3
				)

				const accepted = resolveChanges(session, storyReviewIndex(session), { all: true }, true)

				expect(accepted.tr !== null && session.dispatch(accepted.tr)).toBe(true)
				expect(shown(session)).toEqual([
					["Intro", null, null],
					["Head", "Heading1", "center"]
				])
			}
		})
	}

	it("keeps the number of a list item below through Delete", async () => {
		const session = await sessionOf({ body: p("Intro") + "<w:p/>" + p("item", NUM), ...PARTS })

		expect(join(session, "Delete", 1)).toBe(true)
		expect(session.state.doc.childCount).toBe(2)
		expect(session.formats.listOf(session.state.doc.child(1))).toBeDefined()
	})
})

describe("docx shortcuts", () => {
	it("follow the physical key, whatever the layout gives", () => {
		// Dvorak: C is where QWERTY has I, X where it has B.
		expect(commandForKey(key("c", "KeyI", { ctrlKey: true }), false)).toEqual({ type: "format.italic" })
		expect(commandForKey(key("x", "KeyB", { ctrlKey: true }), false)).toEqual({ type: "format.bold" })
		expect(commandForKey(key("i", "KeyC", { ctrlKey: true }), false)).toBeUndefined()
		// Cyrillic: the physical key.
		expect(commandForKey(key("и", "KeyB", { ctrlKey: true }), false)).toEqual({ type: "format.bold" })
		// macOS Option+B composes a character: Cmd+Option+B is no key of Word's.
		expect(commandForKey(key("∫", "KeyB", { metaKey: true, altKey: true }), true)).toBeUndefined()
		expect(commandForKey(key("∫", "KeyB", { metaKey: true }), true)).toEqual({ type: "format.bold" })
		// AZERTY: the digit row gives "&" unshifted; the key is the digit's.
		expect(commandForKey(key("&", "Digit1", { metaKey: true, altKey: true }), true)).toEqual({ type: "style.set", style: "heading1" })
		expect(commandForKey(key("7", "Digit7", { ctrlKey: true, shiftKey: true }), false)).toEqual({ type: "list.numbered" })
		expect(commandForKey(key("1", "Digit1", { metaKey: true, altKey: true }), true)).toEqual({ type: "style.set", style: "heading1" })
	})

	it("leave characters AltGr gives to typing", () => {
		const altGr = { ctrlKey: true, altKey: true, getModifierState: (name: string) => name === "AltGraph" }

		expect(commandForKey(key("²", "Digit2", altGr), false)).toBeUndefined()
		expect(commandForKey(key("³", "Digit3", altGr), false)).toBeUndefined()
		expect(commandForKey(key("2", "Digit2", { ctrlKey: true, altKey: true }), false)).toEqual({ type: "style.set", style: "heading2" })
	})

	it("redo with Mod+Y on every platform", () => {
		expect(commandForKey(key("y", "KeyY", { metaKey: true }), true)).toEqual({ type: "history.redo" })
		expect(commandForKey(key("y", "KeyY", { ctrlKey: true }), false)).toEqual({ type: "history.redo" })
	})

	it("indent, outdent and line spacing as Word's", () => {
		expect(commandForKey(key("m", "KeyM", { ctrlKey: true }), false)).toEqual({ type: "list.indent" })
		expect(commandForKey(key("M", "KeyM", { ctrlKey: true, shiftKey: true }), false)).toEqual({ type: "list.outdent" })
		// Word for Mac: Control+Shift+M indents, Cmd+Shift+M outdents; Cmd+M is the window's.
		expect(commandForKey(key("M", "KeyM", { ctrlKey: true, shiftKey: true }), true)).toEqual({ type: "list.indent" })
		expect(commandForKey(key("M", "KeyM", { metaKey: true, shiftKey: true }), true)).toEqual({ type: "list.outdent" })
		expect(commandForKey(key("m", "KeyM", { metaKey: true }), true)).toBeUndefined()
		// Line spacing only where the browser does not own Ctrl+digit.
		expect(commandForKey(key("2", "Digit2", { ctrlKey: true }), false)).toBeUndefined()
		expect(commandForKey(key("2", "Digit2", { ctrlKey: true }), false, true)).toEqual({
			type: "paragraph.lineSpacing",
			rule: "auto",
			value: 480
		})
		expect(commandForKey(key("5", "Digit5", { metaKey: true }), true, true)).toEqual({
			type: "paragraph.lineSpacing",
			rule: "auto",
			value: 360
		})
		expect(commandForKey(key("1", "Digit1", { ctrlKey: true }), false, true)).toEqual({
			type: "paragraph.lineSpacing",
			rule: "auto",
			value: 240
		})
	})
})

describe("docx date and time keys", () => {
	// The code of the field Alt+Shift+D or T inserts at the start of a paragraph whose run has `rPr`.
	async function inserted(letter: "d" | "t", rPr: string): Promise<string | undefined> {
		const { editor } = await pagedEditor(buildDocx({ body: `<w:p><w:r>${rPr}<w:t>Text</w:t></w:r></w:p>` }))
		const command = commandForKey(key(letter.toUpperCase(), `Key${letter.toUpperCase()}`, { altKey: true, shiftKey: true }), false)
		let code: string | undefined

		await settleAll(editor)
		caret(editor.session, 2)
		expect(command === undefined ? false : await editor.execute(command)).toBe(true)
		editor.session.state.doc.descendants(node => {
			if (node.type.name === "field") code = node.attrs["instruction"] as string
		})

		return code
	}

	it("insert the caret language's short date and a 24-hour time", async () => {
		expect(await inserted("d", '<w:rPr><w:lang w:val="de-DE"/></w:rPr>')).toBe(' DATE \\@ "dd.MM.yyyy" ')
		expect(await inserted("t", '<w:rPr><w:lang w:val="de-DE"/></w:rPr>')).toBe(' TIME \\@ "HH:mm" ')
	})

	it("insert en-US Word's codes without a language", async () => {
		expect(await inserted("d", "")).toBe(' DATE \\@ "M/d/yyyy" ')
		expect(await inserted("t", "")).toBe(' TIME \\@ "h:mm am/pm" ')
	})
})
