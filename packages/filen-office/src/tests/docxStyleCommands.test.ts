import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { OpcPackage, bytesSource } from "@filen/office/core/opc"
import { docxSchema, parseDocxEditorCommand, type DocxEditContext } from "@filen/office/core/docx/edit"
import {
	docxDefaultStyleId,
	docxStyleDescendants,
	docxStyleList,
	docxStyleNameFree,
	docxStyleValues,
	docxUnstyledValues,
	type PagedEditor
} from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import type { DocxPackage } from "@filen/office/core/docx"
import { buildDocx, p } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

const decoder = new TextDecoder()
const marks = docxSchema.marks

const STYLES_XML =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
	'<w:latentStyles w:defLockedState="0" w:defUIPriority="99" w:count="2"><w:lsdException w:name="heading 1" w:uiPriority="9" w:qFormat="1"/><w:lsdException w:name="Strong" w:uiPriority="22" w:qFormat="1"/></w:latentStyles>' +
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi" w:cs="Arial"/><w:sz w:val="22"/></w:rPr></w:style>' +
	'<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/><w:unhideWhenUsed/></w:style>' +
	'<w:style w:type="paragraph" w:customStyle="1" w:styleId="BodyCopy"><w:name w:val="Body Copy"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="5"/><w:qFormat/><w:pPr><w:jc w:val="center"/></w:pPr><w:rPr><w:i/></w:rPr></w:style>' +
	'<w:style w:type="character" w:customStyle="1" w:styleId="Accent"><w:name w:val="Accent"/><w:uiPriority w:val="6"/><w:qFormat/><w:rPr><w:b/><w:color w:val="C00000"/></w:rPr></w:style>' +
	'<w:style w:type="paragraph" w:customStyle="1" w:styleId="Lead"><w:name w:val="Lead"/><w:basedOn w:val="Normal"/><w:link w:val="LeadChar"/><w:qFormat/><w:rPr><w:sz w:val="28"/></w:rPr></w:style>' +
	'<w:style w:type="character" w:customStyle="1" w:styleId="LeadChar"><w:name w:val="Lead Char"/><w:link w:val="Lead"/><w:rPr><w:sz w:val="28"/></w:rPr></w:style>' +
	'<w:style w:type="paragraph" w:styleId="Hidden"><w:name w:val="Hidden Style"/><w:hidden/></w:style>' +
	"</w:styles>"

const SETTINGS_RESTRICTED = '<w:documentProtection w:formatting="1" w:enforcement="1"/>'

function docx(body: string, settings?: string, styles: string = STYLES_XML): Uint8Array {
	return buildDocx({
		body,
		parts: [
			{
				name: "word/styles.xml",
				contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
				data: styles
			}
		],
		relationships: [{ id: "rIdStyles", type: "styles", target: "styles.xml" }],
		...(settings === undefined ? {} : { settings })
	})
}

interface Opened {
	readonly editor: PagedEditor
	readonly pkg: DocxPackage
	readonly context: DocxEditContext
}

async function open(body: string = p("First paragraph") + p("Second paragraph"), settings?: string, styles?: string): Promise<Opened> {
	return pagedEditor(docx(body, settings, styles))
}

function select(editor: PagedEditor, from: number, to: number = from): void {
	editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)))
}

async function run(editor: PagedEditor, command: object): Promise<boolean> {
	const parsed = parseDocxEditorCommand(command)

	if (parsed === undefined) throw new Error(`Not a command: ${JSON.stringify(command)}`)

	return await editor.execute(parsed)
}

async function saved(opened: Opened): Promise<Uint8Array> {
	await settleAll(opened.editor)

	const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

	if (result.bytes === undefined) throw new Error("No bytes")

	return result.bytes
}

async function part(bytes: Uint8Array, name: string): Promise<string> {
	return decoder.decode(await (await OpcPackage.open(bytesSource(bytes))).read(name))
}

function styleXml(styles: string, id: string): string | undefined {
	return new RegExp(`<w:style [^>]*w:styleId="${id}"[^>]*>.*?</w:style>`).exec(styles)?.[0]
}

describe("docx style commands: parsing", () => {
	it("takes style ids, names and definitions only as they can be written", () => {
		expect(parseDocxEditorCommand({ type: "style.apply", styleId: "BodyCopy" })).toEqual({ type: "style.apply", styleId: "BodyCopy" })
		expect(parseDocxEditorCommand({ type: "style.apply", styleId: "" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "style.apply", styleId: "a\u0001b" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "style.create", kind: "paragraph", name: "A, B", definition: {} })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "style.create", kind: "table", name: "Grid", definition: {} })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "style.modify", styleId: "Normal", definition: { size: 1 } })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "style.modify", styleId: "Normal", definition: { color: "red" } })).toBeUndefined()
		expect(
			parseDocxEditorCommand({ type: "style.modify", styleId: "Normal", definition: { lineSpacing: { rule: "auto", value: 0 } } })
		).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "style.modify", styleId: "Normal", definition: { bold: null, color: "c00000" } })).toEqual({
			type: "style.modify",
			styleId: "Normal",
			definition: { bold: null, color: "C00000" }
		})
		expect(parseDocxEditorCommand({ type: "style.modify", styleId: "Normal", definition: { color: "auto" } })).toEqual({
			type: "style.modify",
			styleId: "Normal",
			definition: { color: "auto" }
		})
		expect(parseDocxEditorCommand({ type: "style.modify", styleId: "Normal", definition: { color: null } })).toEqual({
			type: "style.modify",
			styleId: "Normal",
			definition: { color: null }
		})
	})
})

describe("docx style commands: applying the document's styles", () => {
	it("applies any paragraph style the document defines, and shows its id", async () => {
		const { editor } = await open()

		select(editor, 3)
		expect(await run(editor, { type: "style.apply", styleId: "BodyCopy" })).toBe(true)
		expect(editor.state.doc.child(0).attrs["styleId"]).toBe("BodyCopy")
		expect(editor.snapshot().paragraph.styleId).toBe("BodyCopy")
		expect(editor.snapshot().paragraph.styleName).toBe("Body Copy")

		// The default paragraph style is no w:pStyle.
		expect(await run(editor, { type: "style.apply", styleId: "Normal" })).toBe(true)
		expect(editor.state.doc.child(0).attrs["styleId"]).toBeNull()
		expect(editor.snapshot().paragraph.styleId).toBe("Normal")

		// No such style, or one no picker applies (none here): refused.
		expect(await run(editor, { type: "style.apply", styleId: "Missing" })).toBe(false)
		editor.dispose()
	})

	it("applies a character style to the selection and takes it off with the default one", async () => {
		const { editor } = await open()

		select(editor, 1, 6)
		expect(await run(editor, { type: "style.apply", styleId: "Accent" })).toBe(true)

		const first = editor.state.doc.child(0).child(0)

		expect(marks.char_style.isInSet(first.marks)?.attrs["styleId"]).toBe("Accent")
		expect(editor.snapshot().paragraph.characterStyleId).toBe("Accent")
		expect(editor.snapshot().formats.bold).toBe("on")

		expect(await run(editor, { type: "style.apply", styleId: "DefaultParagraphFont" })).toBe(true)
		expect(marks.char_style.isInSet(editor.state.doc.child(0).child(0).marks)).toBeUndefined()
		editor.dispose()
	})

	it("applies a linked style to part of a paragraph as its character style, to a caret as the paragraph's", async () => {
		const { editor } = await open()

		select(editor, 1, 6)
		expect(await run(editor, { type: "style.apply", styleId: "Lead" })).toBe(true)
		expect(marks.char_style.isInSet(editor.state.doc.child(0).child(0).marks)?.attrs["styleId"]).toBe("LeadChar")
		expect(editor.state.doc.child(0).attrs["styleId"]).toBeNull()

		select(editor, 20)
		expect(await run(editor, { type: "style.apply", styleId: "Lead" })).toBe(true)
		expect(editor.state.doc.child(1).attrs["styleId"]).toBe("Lead")
		editor.dispose()
	})

	it("lists the document's shown styles with the built-in ones it lacks, in recommended order", async () => {
		const { editor } = await open()
		const entries = docxStyleList(editor).entries
		const ids = entries.map(entry => entry.id ?? entry.builtIn)

		expect(ids).toContain("BodyCopy")
		expect(ids).toContain("Accent")
		expect(ids).toContain("heading1")
		// Hidden and semi-hidden styles are not offered.
		expect(ids).not.toContain("Hidden")
		expect(ids).not.toContain("DefaultParagraphFont")
		expect(ids.indexOf("BodyCopy")).toBeLessThan(ids.indexOf("Accent"))
		expect(entries.find(entry => entry.id === "Lead")?.linked).toBe(true)
		expect(entries.find(entry => entry.id === "Accent")?.preview).toMatchObject({ bold: true, color: "C00000" })
		// A built-in style the file lacks looks as the definition style.set adds (Heading 1: 20pt, accent colour).
		expect(entries.find(entry => entry.builtIn === "heading1")?.preview).toMatchObject({ size: 40, color: "0F4761" })
		expect(entries.find(entry => entry.builtIn === "quote")?.preview).toMatchObject({ italic: true, color: "404040" })
		expect(entries.find(entry => entry.builtIn === "title")?.preview.size).toBe(56)
		expect(entries.every(entry => !entry.kept)).toBe(true)
		// The same list while the definitions are.
		expect(docxStyleList(editor)).toBe(docxStyleList(editor))
		editor.dispose()
	})

	it("lists built-in styles a file hides until used, as Word writes headings", async () => {
		const styles = STYLES_XML.replace(
			"</w:styles>",
			'<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="9"/><w:semiHidden/><w:unhideWhenUsed/><w:qFormat/></w:style>' +
				'<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:semiHidden/><w:qFormat/></w:style>' +
				'<w:style w:type="paragraph" w:customStyle="1" w:styleId="Draft"><w:name w:val="Draft"/><w:semiHidden/><w:unhideWhenUsed/></w:style>' +
				"</w:styles>"
		)
		const { editor } = await open(undefined, undefined, styles)
		const entries = docxStyleList(editor).entries
		const ids = entries.map(entry => entry.id ?? entry.builtIn)

		expect(ids).toContain("Heading3")
		expect(ids).toContain("Quote")
		// Defined, so no built-in entry stands in for them.
		expect(ids).not.toContain("heading3")
		expect(ids).not.toContain("quote")
		expect(ids).not.toContain("Draft")
		expect(ids).not.toContain("DefaultParagraphFont")
		editor.dispose()
	})
})

describe("docx style commands: modifying definitions", () => {
	it("changes a style for the whole document, laid out and saved as Word reads it", async () => {
		const opened = await open()
		const { editor } = opened

		select(editor, 3)
		expect(
			await run(editor, {
				type: "style.modify",
				styleId: "Normal",
				definition: {
					font: "Arial",
					size: 28,
					bold: true,
					align: "justify",
					spaceAfter: 240,
					lineSpacing: { rule: "auto", value: 360 }
				}
			})
		).toBe(true)

		// The session resolves with the new definition at once.
		expect(editor.snapshot().formats.bold).toBe("on")
		expect(editor.snapshot().values.size).toBe(28)
		expect(docxStyleValues(editor, "Normal")).toMatchObject({ font: "Arial", size: 28, bold: true, align: "justify", spaceAfter: 240 })

		const bytes = await saved(opened)
		const normal = styleXml(await part(bytes, "word/styles.xml"), "Normal") ?? ""

		// Only what changed is rewritten: the complex script font and the other attributes stay.
		expect(normal).toContain('<w:rFonts w:cs="Arial" w:ascii="Arial" w:hAnsi="Arial"/>')
		expect(normal).toContain("<w:b/><w:bCs/>")
		expect(normal).toContain('<w:sz w:val="28"/><w:szCs w:val="28"/>')
		expect(normal).toContain('<w:spacing w:after="240" w:line="360" w:lineRule="auto"/><w:jc w:val="both"/>')
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(bytes))
		editor.dispose()
	})

	it("turns off lines a base style spaces with when a style sets its space in twips", async () => {
		const spaced = (id: string, basedOn: string, pPr: string): string =>
			`<w:style w:type="paragraph" w:customStyle="1" w:styleId="${id}"><w:name w:val="${id}"/><w:basedOn w:val="${basedOn}"/><w:qFormat/>${pPr}</w:style>`
		const styles = STYLES_XML.replace(
			"</w:styles>",
			spaced("Lined", "Normal", '<w:pPr><w:spacing w:before="156" w:beforeLines="50" w:after="156" w:afterLines="50"/></w:pPr>') +
				spaced("Middle", "Lined", "") +
				spaced("Leaf", "Middle", '<w:pPr><w:spacing w:beforeLines="100"/></w:pPr>') +
				"</w:styles>"
		)
		const opened = await open(p("One", '<w:pStyle w:val="Leaf"/>'), undefined, styles)
		const { editor } = opened
		const spacing = async (id: string): Promise<string | undefined> =>
			/<w:spacing [^>]*>/u.exec(styleXml(await part(await saved(opened), "word/styles.xml"), id) ?? "")?.[0]
		const modify = (styleId: string, definition: object) => run(editor, { type: "style.modify", styleId, definition })

		expect(docxStyleValues(editor, "Leaf")).toMatchObject({ spaceBefore: 240, spaceAfter: 120 })
		expect(await modify("Leaf", { spaceBefore: 0 })).toBe(true)
		expect(docxStyleValues(editor, "Leaf")).toMatchObject({ spaceBefore: 0, spaceAfter: 120 })
		expect(await spacing("Leaf")).toBe('<w:spacing w:before="0" w:beforeLines="0"/>')
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(await saved(opened)))

		// The style that has the lines loses them, nothing to turn off above it.
		expect(await modify("Lined", { spaceAfter: 40 })).toBe(true)
		expect(await spacing("Lined")).toBe('<w:spacing w:before="156" w:beforeLines="50" w:after="40"/>')
		expect(docxStyleValues(editor, "Leaf")).toMatchObject({ spaceBefore: 0, spaceAfter: 40 })
		expect(await modify("Leaf", { spaceAfter: 80 })).toBe(true)
		expect(await spacing("Leaf")).toBe('<w:spacing w:before="0" w:beforeLines="0" w:after="80"/>')

		// A base style changed since counts as changed.
		expect(await modify("Leaf", { basedOn: "Normal" })).toBe(true)
		expect(await spacing("Leaf")).toBe('<w:spacing w:before="0" w:after="80"/>')

		// A new style based on it.
		expect(
			await run(editor, {
				type: "style.create",
				kind: "paragraph",
				name: "Fresh",
				definition: { basedOn: "Middle", spaceBefore: 60 }
			})
		).toBe(true)
		expect(await spacing("Fresh")).toBe('<w:spacing w:before="60" w:beforeLines="0"/>')
		expect(docxStyleValues(editor, "Fresh")).toMatchObject({ spaceBefore: 60, spaceAfter: 40 })
		editor.dispose()
	})

	it("turns off lines a table style spaces with when a style sets its space in twips", async () => {
		const styles = STYLES_XML.replace(
			"</w:styles>",
			'<w:style w:type="table" w:styleId="Grid"><w:name w:val="Grid"/><w:pPr><w:spacing w:before="156" w:beforeLines="50"/></w:pPr></w:style></w:styles>'
		)
		const opened = await open(p("One"), undefined, styles)

		expect(
			await run(opened.editor, { type: "style.modify", styleId: "Normal", definition: { spaceBefore: 960, spaceAfter: 40 } })
		).toBe(true)
		expect(styleXml(await part(await saved(opened), "word/styles.xml"), "Normal")).toContain(
			' w:before="960" w:beforeLines="0" w:after="40"/>'
		)
		opened.editor.dispose()
	})

	it("turns off automatic spacing a base style gives when a style sets its space in twips", async () => {
		const styles = STYLES_XML.replace(
			"</w:styles>",
			'<w:style w:type="paragraph" w:styleId="Web"><w:name w:val="Normal (Web)"/><w:basedOn w:val="Normal"/>' +
				'<w:pPr><w:spacing w:before="100" w:beforeAutospacing="1" w:after="100" w:afterAutospacing="1"/></w:pPr></w:style>' +
				'<w:style w:type="paragraph" w:customStyle="1" w:styleId="Leaf"><w:name w:val="Leaf"/><w:basedOn w:val="Web"/></w:style></w:styles>'
		)
		const opened = await open(p("One") + p("Two", '<w:pStyle w:val="Leaf"/>'), undefined, styles)
		const { editor } = opened
		const spacing = async (id: string): Promise<string | undefined> =>
			/<w:spacing [^>]*>/u.exec(styleXml(await part(await saved(opened), "word/styles.xml"), id) ?? "")?.[0]
		const modify = (styleId: string, definition: object) => run(editor, { type: "style.modify", styleId, definition })
		const before = pageDigest(editor.layout)

		expect(await modify("Leaf", { spaceBefore: 480 })).toBe(true)
		expect(await spacing("Leaf")).toBe('<w:spacing w:before="480" w:beforeAutospacing="0"/>')
		expect(pageDigest(editor.layout)).not.toEqual(before)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(await saved(opened)))

		// Nothing above the style that has it, and nothing to turn off below it then.
		expect(await modify("Web", { spaceAfter: 40 })).toBe(true)
		expect(await spacing("Web")).toBe('<w:spacing w:before="100" w:beforeAutospacing="1" w:after="40"/>')
		expect(await modify("Leaf", { spaceAfter: 80 })).toBe(true)
		expect(await spacing("Leaf")).toBe('<w:spacing w:before="480" w:beforeAutospacing="0" w:after="80"/>')
		editor.dispose()
	})

	it("undoes a definition change as one edit, and saves the file's definition then", async () => {
		const opened = await open()
		const { editor } = opened

		select(editor, 3)
		expect(
			await run(editor, { type: "style.modify", styleId: "BodyCopy", definition: { italic: false, name: "Body Text Copy" } })
		).toBe(true)
		expect(await run(editor, { type: "history.undo" })).toBe(true)

		const styles = await part(await saved(opened), "word/styles.xml")

		expect(styles).toBe(STYLES_XML)
		expect(editor.snapshot().dirty).toBe(false)

		expect(await run(editor, { type: "history.redo" })).toBe(true)

		const redone = styleXml(await part(await saved(opened), "word/styles.xml"), "BodyCopy") ?? ""

		expect(redone).toContain('<w:name w:val="Body Text Copy"/>')
		expect(redone).toContain('<w:i w:val="0"/><w:iCs w:val="0"/>')
		editor.dispose()
	})

	it("refuses what Word refuses: renaming a built-in style, a taken name, a basedOn cycle, a style of another type", async () => {
		const { editor } = await open()

		select(editor, 3)
		expect(await run(editor, { type: "style.modify", styleId: "Normal", definition: { name: "Plain" } })).toBe(false)
		expect(await run(editor, { type: "style.modify", styleId: "BodyCopy", definition: { name: "Lead" } })).toBe(false)
		expect(await run(editor, { type: "style.modify", styleId: "Normal", definition: { basedOn: "BodyCopy" } })).toBe(false)
		expect(await run(editor, { type: "style.modify", styleId: "BodyCopy", definition: { basedOn: "Accent" } })).toBe(false)
		expect(await run(editor, { type: "style.modify", styleId: "Accent", definition: { next: "Normal" } })).toBe(false)
		expect(await run(editor, { type: "style.modify", styleId: "BodyCopy", definition: {} })).toBe(false)
		// Nothing that changes the style: its own name, its own base, paragraph properties of a character style.
		expect(await run(editor, { type: "style.modify", styleId: "BodyCopy", definition: { name: "Body Copy", basedOn: "Normal" } })).toBe(
			false
		)
		expect(await run(editor, { type: "style.modify", styleId: "Accent", definition: { align: "center", spaceAfter: 120 } })).toBe(false)
		expect(editor.snapshot().dirty).toBe(false)
		expect(await run(editor, { type: "style.modify", styleId: "Accent", definition: { italic: true } })).toBe(true)
		expect(await run(editor, { type: "style.modify", styleId: "Accent", definition: { italic: true } })).toBe(false)
		editor.dispose()
	})

	it("sets a style's colour to automatic over a coloured base, and takes it out so the base's shows", async () => {
		const styles = STYLES_XML.replace(
			"</w:styles>",
			'<w:style w:type="paragraph" w:customStyle="1" w:styleId="Blue"><w:name w:val="Blue"/><w:basedOn w:val="Normal"/><w:rPr><w:color w:val="2F5496" w:themeColor="accent1" w:themeShade="BF"/></w:rPr></w:style>' +
				'<w:style w:type="paragraph" w:customStyle="1" w:styleId="BlueSub"><w:name w:val="Blue Sub"/><w:basedOn w:val="Blue"/></w:style>' +
				"</w:styles>"
		)
		const opened = await open(undefined, undefined, styles)
		const { editor } = opened

		select(editor, 3)
		expect(await run(editor, { type: "style.apply", styleId: "BlueSub" })).toBe(true)
		expect(docxStyleValues(editor, "BlueSub")?.color).toBe("2F5496")
		expect(await run(editor, { type: "style.modify", styleId: "BlueSub", definition: { color: "auto" } })).toBe(true)
		expect(docxStyleValues(editor, "BlueSub")?.color).toBeNull()
		expect(editor.snapshot().values.colorRgb).toBe("auto")
		expect(await run(editor, { type: "style.modify", styleId: "BlueSub", definition: { color: "auto" } })).toBe(false)

		// Over the style's own theme colour too.
		expect(await run(editor, { type: "style.modify", styleId: "Blue", definition: { color: "auto" } })).toBe(true)
		expect(docxStyleValues(editor, "Blue")?.color).toBeNull()
		expect(await run(editor, { type: "history.undo" })).toBe(true)

		select(editor, 20)
		expect(
			await run(editor, {
				type: "style.create",
				kind: "paragraph",
				name: "Plain Sub",
				definition: { basedOn: "Blue", color: "auto" }
			})
		).toBe(true)
		expect(docxStyleValues(editor, "PlainSub")?.color).toBeNull()

		const bytes = await saved(opened)
		const written = await part(bytes, "word/styles.xml")

		expect(styleXml(written, "BlueSub")).toContain('<w:color w:val="auto"/>')
		expect(styleXml(written, "PlainSub")).toContain('<w:color w:val="auto"/>')
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(bytes))

		expect(await run(editor, { type: "style.modify", styleId: "BlueSub", definition: { color: null } })).toBe(true)
		expect(docxStyleValues(editor, "BlueSub")?.color).toBe("2F5496")
		editor.dispose()
	})

	it("makes a style based on none automatic over a colour in the document's defaults", async () => {
		const opened = await open(
			undefined,
			undefined,
			STYLES_XML.replace(
				"<w:latentStyles",
				'<w:docDefaults><w:rPrDefault><w:rPr><w:color w:val="595959"/></w:rPr></w:rPrDefault></w:docDefaults><w:latentStyles'
			)
		)
		const { editor } = opened

		for (const [name, color] of [
			["Inherits", undefined],
			["Automatic", "auto"]
		] as const) {
			expect(await run(editor, { type: "style.create", kind: "paragraph", name, definition: { basedOn: null, color } })).toBe(true)
		}

		expect(docxStyleValues(editor, "Inherits")?.color).toBe("595959")
		expect(docxStyleValues(editor, "Automatic")?.color).toBeNull()
		expect(styleXml(await part(await saved(opened), "word/styles.xml"), "Automatic")).toContain('<w:color w:val="auto"/>')
		editor.dispose()
	})

	it("gives a style based on none the values text in no style has, whatever defaults the document lacks", async () => {
		const defaults =
			'<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"/><w:sz w:val="26"/></w:rPr></w:rPrDefault></w:docDefaults>'
		const lacking = STYLES_XML.replace("<w:latentStyles", `${defaults}<w:latentStyles`).replace(
			/<w:style w:type="character" w:default="1".*?<\/w:style>/,
			""
		)
		const paragraphOnly = await open(undefined, undefined, lacking)
		const normal = docxStyleValues(paragraphOnly.editor, "Normal")

		expect(docxDefaultStyleId(paragraphOnly.editor, "character")).toBeNull()
		expect(docxUnstyledValues(paragraphOnly.editor)).toEqual({ ...normal, id: "", name: "" })
		expect(docxUnstyledValues(paragraphOnly.editor)).toMatchObject({ size: 22, spaceAfter: 160 })
		paragraphOnly.editor.dispose()

		const none = await open(undefined, undefined, lacking.replace(' w:default="1"', ""))

		expect(docxDefaultStyleId(none.editor, "paragraph")).toBeNull()
		expect(docxUnstyledValues(none.editor)).toMatchObject({ font: "Georgia", size: 26, bold: false, color: null, basedOn: null })
		none.editor.dispose()

		// The default character style of a document with both resolves to the same.
		const both = await open()
		const { font, size, bold, color } = docxUnstyledValues(both.editor)

		expect(docxStyleValues(both.editor, "DefaultParagraphFont")).toMatchObject({ font, size, bold, color })
		both.editor.dispose()
	})

	it("tells a dialog which names are free and which bases make no cycle", async () => {
		const { editor } = await open()

		expect(docxStyleNameFree(editor, "Body Copy")).toBe(false)
		expect(docxStyleNameFree(editor, "body copy", "BodyCopy")).toBe(true)
		expect(docxStyleNameFree(editor, "Heading 2")).toBe(false)
		expect(docxStyleNameFree(editor, "Style1")).toBe(true)
		expect(docxStyleNameFree(editor, "  ")).toBe(false)
		expect([...docxStyleDescendants(editor, "Normal")].sort()).toEqual(["BodyCopy", "Lead"])
		expect(docxStyleValues(editor, "Accent")?.basedOn).toBeNull()
		editor.dispose()
	})

	it("changes a built-in style a command added before the save defines it", async () => {
		const opened = await open()
		const { editor } = opened

		select(editor, 3)
		expect(await run(editor, { type: "style.set", style: "heading1" })).toBe(true)

		const id = editor.state.doc.child(0).attrs["styleId"] as string

		expect(await run(editor, { type: "style.modify", styleId: id, definition: { size: 48, color: "112233" } })).toBe(true)

		const bytes = await saved(opened)
		const heading = styleXml(await part(bytes, "word/styles.xml"), id) ?? ""

		expect(heading).toContain('<w:name w:val="heading 1"/>')
		expect(heading).toContain('<w:color w:val="112233"/>')
		expect(heading).toContain('<w:sz w:val="48"/><w:szCs w:val="48"/>')
		expect(heading).toContain('<w:outlineLvl w:val="0"/>')
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(bytes))
		editor.dispose()
	})
})

describe("docx style commands: added built-in styles", () => {
	it("saves a built-in style a new style is based on after no paragraph uses it", async () => {
		const opened = await open()
		const { editor } = opened

		select(editor, 3)
		expect(await run(editor, { type: "style.set", style: "heading4" })).toBe(true)

		const heading = editor.state.doc.child(0).attrs["styleId"] as string

		// New Style from the paragraph: based on its style, and applied to it in its place.
		expect(
			await run(editor, {
				type: "style.create",
				kind: "paragraph",
				name: "Section",
				definition: { basedOn: heading, color: "112233" }
			})
		).toBe(true)
		expect(editor.state.doc.child(0).attrs["styleId"]).toBe("Section")

		const bytes = await saved(opened)
		const styles = await part(bytes, "word/styles.xml")

		expect(styleXml(styles, "Section")).toContain(`<w:basedOn w:val="${heading}"/>`)
		expect(styleXml(styles, heading)).toContain('<w:name w:val="heading 4"/>')
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(bytes))
		editor.dispose()
	})

	it("saves a changed added built-in style no paragraph uses, with the added ones it names as next", async () => {
		const opened = await open()
		const { editor } = opened

		select(editor, 3)
		expect(await run(editor, { type: "style.set", style: "heading5" })).toBe(true)

		const next = editor.state.doc.child(0).attrs["styleId"] as string

		expect(await run(editor, { type: "style.set", style: "heading2" })).toBe(true)

		const heading = editor.state.doc.child(0).attrs["styleId"] as string

		expect(await run(editor, { type: "style.modify", styleId: heading, definition: { size: 40, next } })).toBe(true)
		expect(await run(editor, { type: "style.apply", styleId: "Normal" })).toBe(true)

		const bytes = await saved(opened)
		const styles = await part(bytes, "word/styles.xml")
		const changed = styleXml(styles, heading) ?? ""

		expect(changed).toContain(`<w:next w:val="${next}"/>`)
		expect(changed).toContain('<w:sz w:val="40"/>')
		expect(styleXml(styles, next)).toContain('<w:name w:val="heading 5"/>')
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(bytes))
		editor.dispose()
	})

	it("keeps the planned styles when an edit only adds a list", async () => {
		const { editor } = await open()

		select(editor, 3)
		expect(await run(editor, { type: "style.set", style: "heading1" })).toBe(true)
		expect(await run(editor, { type: "style.modify", styleId: "BodyCopy", definition: { bold: true } })).toBe(true)

		const list = docxStyleList(editor)

		expect(await run(editor, { type: "list.bullet" })).toBe(true)
		expect(docxStyleList(editor)).toBe(list)
		editor.dispose()
	})
})

describe("docx style commands: new styles", () => {
	it("creates a style from a definition and applies it to the selection", async () => {
		const opened = await open()
		const { editor } = opened

		select(editor, 3)
		expect(
			await run(editor, {
				type: "style.create",
				kind: "paragraph",
				name: "Pull Quote",
				definition: { basedOn: "BodyCopy", next: "Normal", size: 32, color: "1F4E79" }
			})
		).toBe(true)

		const id = editor.state.doc.child(0).attrs["styleId"] as string

		expect(id).toBe("PullQuote")
		expect(editor.snapshot().paragraph.styleName).toBe("Pull Quote")
		expect(docxStyleList(editor).entries.find(entry => entry.id === id)).toMatchObject({ custom: true, quick: true, kind: "paragraph" })

		// The name is taken now; a built-in style's name never was free.
		expect(await run(editor, { type: "style.create", kind: "paragraph", name: "pull quote", definition: {} })).toBe(false)
		expect(await run(editor, { type: "style.create", kind: "character", name: "Strong", definition: {} })).toBe(false)
		expect(await run(editor, { type: "style.create", kind: "paragraph", name: "Heading 2", definition: {} })).toBe(false)

		const bytes = await saved(opened)
		const created = styleXml(await part(bytes, "word/styles.xml"), id) ?? ""

		expect(created).toBe(
			'<w:style w:type="paragraph" w:customStyle="1" w:styleId="PullQuote"><w:name w:val="Pull Quote"/><w:basedOn w:val="BodyCopy"/><w:next w:val="Normal"/><w:qFormat/><w:rPr><w:color w:val="1F4E79"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>'
		)
		expect(await part(bytes, "word/document.xml")).toContain('<w:pStyle w:val="PullQuote"/>')
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(bytes))
		editor.dispose()
	})

	it("never hands out a created style's id again, so a redo brings it back as it was", async () => {
		const opened = await open()
		const { editor } = opened

		select(editor, 3)
		expect(await run(editor, { type: "style.create", kind: "character", name: "Mark", definition: { italic: true } })).toBe(true)
		// The definition and its application are one undo step.
		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(editor.snapshot().dirty).toBe(false)
		expect(docxStyleList(editor).entries.some(entry => entry.id === "Mark")).toBe(false)

		// A redo brings back the style and its application.
		expect(await run(editor, { type: "history.redo" })).toBe(true)
		expect(docxStyleList(editor).entries.find(entry => entry.id === "Mark")).toMatchObject({ kind: "character", custom: true })
		expect(marks.char_style.isInSet(editor.state.doc.child(0).child(0).marks)?.attrs["styleId"]).toBe("Mark")

		const redone = await saved(opened)

		expect(styleXml(await part(redone, "word/styles.xml"), "Mark")).toBe(
			'<w:style w:type="character" w:customStyle="1" w:styleId="Mark"><w:name w:val="Mark"/><w:basedOn w:val="DefaultParagraphFont"/><w:qFormat/><w:rPr><w:i/><w:iCs/></w:rPr></w:style>'
		)
		expect(await part(redone, "word/document.xml")).toContain('<w:rStyle w:val="Mark"/>')

		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(await run(editor, { type: "style.create", kind: "character", name: "Mark", definition: { bold: true } })).toBe(true)

		const styles = await part(await saved(opened), "word/styles.xml")

		expect(styleXml(styles, "Mark")).toBeUndefined()
		expect(styleXml(styles, "Mark1")).toContain("<w:b/><w:bCs/>")
		editor.dispose()
	})

	it("changes no definition under enforced formatting restrictions", async () => {
		const { editor } = await open(p("First") + p("Second"), SETTINGS_RESTRICTED)

		select(editor, 3)
		expect(editor.snapshot().readOnly).toBe(false)
		expect(editor.snapshot().enabled["style.create"]).toBe(false)
		expect(editor.snapshot().enabled["style.modify"]).toBe(false)
		expect(await run(editor, { type: "style.modify", styleId: "Normal", definition: { bold: true } })).toBe(false)
		// Styles still apply (the unlocked ones).
		expect(await run(editor, { type: "style.apply", styleId: "BodyCopy" })).toBe(true)
		editor.dispose()
	})

	it("changes no definition under enforced tracked-changes protection, untracked with tracking merely on", async () => {
		const protectedDoc = await open(p("First") + p("Second"), '<w:documentProtection w:edit="trackedChanges" w:enforcement="1"/>')

		select(protectedDoc.editor, 3)
		expect(protectedDoc.editor.snapshot().enabled["style.modify"]).toBe(false)
		expect(protectedDoc.editor.snapshot().enabled["style.create"]).toBe(false)
		expect(await run(protectedDoc.editor, { type: "style.modify", styleId: "Normal", definition: { color: "FFFFFF" } })).toBe(false)
		expect(await run(protectedDoc.editor, { type: "style.create", kind: "paragraph", name: "Quiet", definition: { size: 4 } })).toBe(
			false
		)
		protectedDoc.editor.dispose()

		const tracking = await open(p("First") + p("Second"), "<w:trackRevisions/>")

		select(tracking.editor, 3)
		expect(await run(tracking.editor, { type: "style.modify", styleId: "Normal", definition: { color: "112233" } })).toBe(true)
		tracking.editor.dispose()
	})
})
