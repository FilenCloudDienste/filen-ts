// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { strToU8, zipSync } from "fflate"
import { bytesSource } from "@filen/office/core/opc"
import { buildDocxModel, openDocxPackage } from "@filen/office/core/docx"
import { DocxEditorSession, openDocxEditContext, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import { docxStyleList, type PagedEditor } from "@filen/office/core/docx/paged"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { DocxStylesPane, StylePreviewLabel } from "@/features/preview/components/docxStyles"
import { CellStylesPane } from "@/features/spreadsheet/toolbar/cellStyles"
import { ribbonSnapshot } from "@/tests/docxRibbonHarness"
import { stubElementSize } from "@/tests/stubElementSize"

// The Styles pane and its dialog over a document's own style definitions (an editing session without pages: the pane
// reads definitions only), and the spreadsheet's pane where they share their rows' look.

const DEFAULT_PARAGRAPH = '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
const HEADING =
	'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="NoteBody"/><w:qFormat/><w:rPr><w:b/><w:color w:val="0F4761"/><w:sz w:val="40"/></w:rPr></w:style>'
// Hidden, as Word writes its footnote styles; ids that are not the names.
const HIDDEN =
	'<w:style w:type="paragraph" w:styleId="a3"><w:name w:val="footnote text"/><w:basedOn w:val="Normal"/><w:semiHidden/><w:unhideWhenUsed/></w:style>' +
	'<w:style w:type="paragraph" w:styleId="NoteBody"><w:name w:val="Note Body Text"/><w:basedOn w:val="Heading1"/><w:semiHidden/></w:style>'

async function editorOf(styles: string): Promise<PagedEditor> {
	const xml = (inner: string) => strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${inner}`)
	const relationships = (type: string, target: string) =>
		xml(
			`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="${target}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}"/></Relationships>`
		)
	const word = "application/vnd.openxmlformats-officedocument.wordprocessingml"
	const bytes = zipSync({
		"[Content_Types].xml": xml(
			`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="${word}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${word}.styles+xml"/></Types>`
		),
		"_rels/.rels": relationships("officeDocument", "word/document.xml"),
		"word/_rels/document.xml.rels": relationships("styles", "styles.xml"),
		"word/document.xml": xml(
			'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Text</w:t></w:r></w:p></w:body></w:document>'
		),
		"word/styles.xml": xml(`<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${styles}</w:styles>`)
	})
	const opened = await openDocxPackage(bytesSource(new Uint8Array(bytes)))

	if (!opened.ok) {
		throw new Error(opened.reason)
	}

	const session = new DocxEditorSession(await openDocxEditContext(opened.package, await buildDocxModel(opened.package)))

	return { body: { session }, session, subscribe: () => () => undefined } as unknown as PagedEditor
}

function openPane(editor: PagedEditor, styleId: string | null, readOnly = false) {
	const execute = vi.fn<(command: DocxEditorCommand) => void>()
	const plain = ribbonSnapshot()

	render(
		<DocxStylesPane
			editor={editor}
			snapshot={{ ...plain, paragraph: { ...plain.paragraph, styleId } }}
			readOnly={readOnly}
			fonts={[]}
			theme={[]}
			execute={execute}
			onClose={() => undefined}
			focusEditor={() => undefined}
		/>
	)

	return { execute }
}

const field = (name: string) => screen.getByRole("combobox", { name })

// What a choice field shows, without its arrow.
const shown = (name: string) => field(name).textContent.replace("▼", "")

function press(element: HTMLElement): void {
	fireEvent.pointerDown(element, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(element, { button: 0 })
	fireEvent.mouseUp(element, { button: 0 })
	fireEvent.click(element)
}

// Chooses `option` in a choice field; what the field offered.
async function choose(name: string, option: string): Promise<(string | null)[]> {
	press(field(name))

	const item = await screen.findByRole("option", { name: option })
	const offered = screen.getAllByRole("option").map(entry => entry.textContent)

	press(item)
	await waitFor(() => {
		expect(screen.queryByRole("option")).toBeNull()
	})

	return offered
}

async function modify(name: string): Promise<void> {
	fireEvent.click(screen.getByRole("button", { name: `Actions for ${name}` }))
	fireEvent.click(await screen.findByRole("menuitem", { name: "Modify…" }))
}

afterEach(cleanup)

describe("the Word styles pane", () => {
	it("names a hidden base style and keeps offering it once another is chosen", async () => {
		openPane(await editorOf(DEFAULT_PARAGRAPH + HEADING + HIDDEN), "a3")
		fireEvent.click(screen.getByRole("button", { name: /new style/i }))

		expect(shown("Based on")).toBe("footnote text")

		await choose("Based on", "Normal")
		expect(shown("Based on")).toBe("Normal")

		const offered = await choose("Based on", "footnote text")

		expect(offered.filter(option => option === "footnote text")).toHaveLength(1)
		expect(offered.filter(option => option === "Normal")).toHaveLength(1)
		expect(shown("Based on")).toBe("footnote text")
	})

	it("offers a character style no paragraph style as its base", async () => {
		openPane(await editorOf(DEFAULT_PARAGRAPH + HEADING + HIDDEN), "a3")
		fireEvent.click(screen.getByRole("button", { name: /new style/i }))
		await choose("Style type", "Character")

		expect(await choose("Based on", "Default Paragraph Font")).toEqual(["Default Paragraph Font"])
	})

	it("names a hidden style for the following paragraph, one based on the style itself too", async () => {
		openPane(await editorOf(DEFAULT_PARAGRAPH + HEADING + HIDDEN), null)
		await modify("heading 1")

		expect(shown("Style for following paragraph")).toBe("Note Body Text")
		// No style is offered as based on one that is based on it.
		expect(await choose("Based on", "Normal")).toEqual(["(no style)", "Normal"])
	})

	it.each([
		["no default character style", DEFAULT_PARAGRAPH + HEADING],
		["no default style at all", (DEFAULT_PARAGRAPH + HEADING).replace(' w:default="1"', "")]
	])("writes only what differs into a new character style: %s", async (_case, styles) => {
		const { execute } = openPane(await editorOf(styles), "Normal")

		fireEvent.click(screen.getByRole("button", { name: /new style/i }))
		await choose("Style type", "Character")

		// The selection's font and size, set back to the text's own.
		const dialog = within(screen.getByRole("dialog"))

		fireEvent.change(dialog.getByLabelText("Font"), { target: { value: "Times New Roman" } })
		fireEvent.change(dialog.getByLabelText(/size/i), { target: { value: "10" } })
		fireEvent.click(dialog.getByRole("button", { name: "Italic" }))
		fireEvent.click(dialog.getByRole("button", { name: "Create" }))

		expect(execute).toHaveBeenCalledExactlyOnceWith({
			type: "style.create",
			kind: "character",
			name: expect.any(String) as string,
			definition: { italic: true }
		})
	})

	it("makes a new style from a paragraph in no style of a document without a default one", async () => {
		openPane(await editorOf(HEADING), null)
		fireEvent.click(screen.getByRole("button", { name: /new style/i }))

		expect(screen.getByRole("dialog")).toBeTruthy()
		expect(shown("Based on")).toBe("(no style)")
	})

	it("shows a row's menu button where nothing hovers, a disabled one too", async () => {
		openPane(await editorOf(DEFAULT_PARAGRAPH + HEADING), null, true)

		const button = screen.getByRole("button", { name: "Actions for heading 1" })

		expect(button.hasAttribute("disabled")).toBe(true)
		expect(button.className).toContain("pointer-coarse:opacity-100")
	})

	it("shows a style's name in its colour only where the app's surface carries it", async () => {
		const entry = docxStyleList(await editorOf(DEFAULT_PARAGRAPH + HEADING)).entries.find(item => item.id === "Heading1")

		if (entry === undefined) {
			throw new Error("no heading")
		}

		const markup = (color: string | null) =>
			renderToStaticMarkup(
				<StylePreviewLabel
					entry={{ ...entry, preview: { ...entry.preview, color } }}
					label="Heading 1"
				/>
			)

		expect(entry.preview.color).toBe("0F4761")
		expect(markup("0F4761")).toContain("color:light-dark(#0F4761, var(--foreground))")
		expect(markup("467886")).toContain("color:#467886")
		expect(markup(null)).not.toMatch(/[";]color:/)
	})
})

describe("the spreadsheet styles pane", () => {
	it("shows a row's menu button where nothing hovers", async () => {
		const snapshot = { sheet: 0, selection: { active: { row: 0, col: 0 }, ranges: [] }, state: { version: 0 } }
		const styles = [{ name: "Mine", group: "custom", look: {}, numFmt: "General", defined: true }]
		const model = {
			getSnapshot: () => snapshot,
			subscribe: () => () => undefined,
			session: { query: () => Promise.resolve({ styles, current: null }) }
		} as unknown as SheetGridModel
		const restore = stubElementSize({ clientHeight: 400, clientWidth: 300 })

		render(
			<CellStylesPane
				model={model}
				canEdit
				onClose={() => undefined}
			/>
		)

		const button = await screen.findByRole("button", { name: "Mine actions" })

		restore()
		expect(button.className).toContain("pointer-coarse:opacity-100")
	})
})
