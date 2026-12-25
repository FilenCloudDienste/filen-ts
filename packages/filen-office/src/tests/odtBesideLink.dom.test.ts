// @vitest-environment happy-dom
import { TextSelection } from "prosemirror-state"
import { afterEach, describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { EditSink } from "@filen/office/react/docx/editor"
import { ODF_LINE_GAP, ODF_STYLE_NS } from "../core/docx/layout/geometry"
import { buildDocx } from "./docxSynthetic"
import { pagedEditor } from "./pagedDomFixtures"

// What is put in beside a link of an OpenDocument text, and what is typed after it, has none of the look the link has
// from being one.

const cleanups: (() => void)[] = []

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup()
})

// As the translation writes them (odt/translator.ts): the link's look on its text, or the style its tag names.
const SETTINGS = `<w:compat><w:compatSetting w:name="${ODF_LINE_GAP}" w:uri="${ODF_STYLE_NS}" w:val="none"/></w:compat>`
const LOOK = '<w:color w:val="0000EE"/><w:u w:val="single"/>'
const stylesXml = (style: string): string =>
	`<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${style}</w:styles>`
const LINK_STYLE = `<w:style w:type="character" w:styleId="T_Internet_20_link"><w:name w:val="Internet link"/><w:rPr>${LOOK}</w:rPr></w:style>`
const run = (text: string, rPr = ""): string => `<w:r><w:rPr>${rPr}</w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`
const link = (rPr: string): string => `<w:hyperlink w:anchor="there">${run("a@b.c", rPr)}</w:hyperlink>`

interface Typing {
	readonly editor: PagedEditor
	readonly sink: EditSink
	readonly select: (from: number, to?: number) => void
	readonly type: (text: string) => void
	readonly press: (key: string, shiftKey?: boolean) => void
	readonly run: (command: DocxEditorCommand) => Promise<void>
	// The document's text and other inline nodes outside links, each with its formatting.
	readonly outside: () => string[]
}

async function open(style: string, content: string, format?: "odt"): Promise<Typing> {
	const { editor } = await pagedEditor(
		buildDocx({
			settings: SETTINGS,
			body: `<w:p>${content}</w:p>`,
			relationships: [{ id: "rId1", type: "styles", target: "styles.xml" }],
			parts: [
				{
					name: "word/styles.xml",
					contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
					data: stylesXml(style)
				}
			]
		}),
		false,
		format
	)
	const { session } = editor.body
	const host = document.createElement("div")

	document.body.appendChild(host)

	const sink = new EditSink(editor, host, { label: "Document", caretClientRect: () => undefined })

	cleanups.push(() => {
		sink.destroy()
		host.remove()
	})

	return {
		editor,
		sink,
		select: (from, to = from) =>
			void session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1 + from, 1 + to))),
		type: text => {
			const marks = session.typingMarks(session.state)
			const tr = session.state.tr

			session.dispatch((marks === undefined ? tr : tr.setStoredMarks(marks)).insertText(text))
		},
		press: (key, shiftKey = false) =>
			void sink.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true })),
		run: async command => {
			expect(await editor.execute(command)).toBe(true)
		},
		outside: () => {
			const out: string[] = []

			session.state.doc.descendants(node => {
				const marks = node.marks.map(mark => mark.type.name)

				if (node.isInline && !marks.includes("link"))
					out.push([node.isText ? node.text : node.type.name, ...marks.filter(name => name !== "run")].join("|"))
			})

			return out
		}
	}
}

describe.each([
	["LibreOffice's look", "", link(LOOK.replace("0000EE", "000080"))],
	["the document's own link style", LINK_STYLE, link(LOOK)],
	["a link that names its style", LINK_STYLE, link('<w:rStyle w:val="T_Internet_20_link"/>')]
])("Beside a link of an OpenDocument text: %s", (_name, style, linked) => {
	const content = run("mail ") + linked

	it.each<readonly [string, (t: Typing) => Promise<void> | void, readonly string[]]>([
		["Tab", t => t.press("Tab"), ["tab", "phone"]],
		["Shift+Enter", t => t.press("Enter", true), ["break", "phone"]],
		["Enter", t => t.press("Enter"), ["phone"]],
		["a paste of plain text", t => void t.sink.view.pasteText("x\ty "), ["x", "tab", "y phone"]],
		["a paste of plain lines", t => void t.sink.view.pasteText(" x\ny "), [" x", "y phone"]],
		["a line break from the menu", t => t.run({ type: "insert.lineBreak" }), ["break", "phone"]],
		["a page break", t => t.run({ type: "insert.pageBreak" }), ["break", "phone"]],
		["a date as text", t => t.run({ type: "insert.date", format: "'on'", field: false }), ["onphone"]],
		["a page number", t => t.run({ type: "insert.pageNumber" }), ["field", "phone"]]
	])("%s, then typing", async (_what, act, added) => {
		const typing = await open(style, content)

		typing.select(10)
		await act(typing)
		typing.type("phone")

		expect(typing.outside()).toEqual(["mail ", ...added])
	})

	// In a document saved as OpenDocument the break is the new paragraph's.
	it("a page break before a paragraph, then typing", async () => {
		const typing = await open(style, content, "odt")

		typing.select(10)
		await typing.run({ type: "insert.pageBreak" })
		typing.type("phone")

		const { doc } = typing.editor.body.session.state

		expect(typing.outside()).toEqual(["mail ", "phone"])
		expect(doc.child(1).textContent).toBe("phone")
		expect(doc.child(1).attrs["pageBreakBefore"]).toBe(true)
	})

	it("Enter over the text after it, then typing", async () => {
		const typing = await open(style, content + run(" gone"))

		typing.select(10, 15)
		typing.press("Enter")
		typing.type("phone")

		expect(typing.outside()).toEqual(["mail ", "phone"])
	})

	it("Tab before it", async () => {
		const typing = await open(style, linked)

		typing.select(0)
		typing.press("Tab")

		expect(typing.outside()).toEqual(["tab"])
	})

	it("keeps formatting turned on at the caret", async () => {
		const typing = await open(style, content)

		typing.select(10)
		await typing.run({ type: "format.bold" })
		typing.press("Tab")

		expect(typing.outside()).toEqual(["mail ", "tab|bold"])
	})
})
