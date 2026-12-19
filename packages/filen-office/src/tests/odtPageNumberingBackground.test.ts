import { describe, expect, it } from "vitest"
import { TextSelection } from "prosemirror-state"
import { bytesSource } from "@filen/office/core/opc"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { translateOdt } from "../core/odt/index"
import { OdtWriteRefusal, writeOdt } from "../core/odt/write/writer"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import { pageLines } from "./layoutFixtures"
import { odtBytes, odtLayout, partText, translated, type OdtParts } from "./odtFixtures"
import { editOdt, odtEditsOf, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"
import { paragraphs } from "./rtfWriteFixtures"

// Line numbering (text:linenumbering-configuration, text:number-lines) and page style backgrounds and sides
// (draw:fill, fo:background-color, style:page-usage) as the translation shows them.

const LAYOUT_PROPERTIES =
	'fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"'

function pageLayout(name: string, extra = "", usage?: string, children = ""): string {
	return `<style:page-layout style:name="${name}"${usage === undefined ? "" : ` style:page-usage="${usage}"`}><style:page-layout-properties ${LAYOUT_PROPERTIES} ${extra}>${children}</style:page-layout-properties></style:page-layout>`
}

function numbered(configuration: string, body: string, automatic = ""): OdtParts {
	return { styles: `<text:linenumbering-configuration ${configuration}/>`, body, automatic }
}

const LINES = Array.from({ length: 12 }, (_, k) => `<text:p>Line ${k + 1}</text:p>`).join("")

describe("ODT line numbering", () => {
	it("numbers every section's lines as the configuration says", async () => {
		const translation = await translated({
			...numbered(
				'text:number-lines="true" text:increment="2" text:offset="0.5in" text:restart-on-page="true" style:num-format="1" text:number-position="left"',
				'<text:p>One</text:p><text:p text:style-name="P1">Two</text:p>',
				'<style:style style:name="P1" style:family="paragraph" style:master-page-name="Other"/>'
			),
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Other" style:page-layout-name="pm1"/>'
		})
		const document = partText(translation, "word/document.xml")
		const numbering = '<w:lnNumType w:countBy="2" w:distance="720" w:restart="newPage"/>'

		expect(document.split(numbering)).toHaveLength(3)
		// CT_SectPr order: after the page borders, before the page numbering.
		expect(document).toMatch(/<w:pgMar [^>]*\/><w:lnNumType /u)
		expect(translation.lossy.has("lineNumbering")).toBe(false)
	})

	it("takes LibreOffice's increment and offset where the configuration leaves them out, counting through the document", async () => {
		expect(await documentOf(numbered('text:number-lines="true"', "<text:p>One</text:p>"))).toContain(
			'<w:lnNumType w:countBy="5" w:distance="283" w:restart="continuous"/>'
		)
	})

	it("numbers nothing when the configuration turns numbering off or is absent", async () => {
		expect(await documentOf(numbered('text:number-lines="false" text:increment="1"', "<text:p>One</text:p>"))).not.toContain(
			"lnNumType"
		)
		expect(await documentOf({ body: "<text:p>One</text:p>" })).not.toContain("lnNumType")
	})

	it("keeps a paragraph that opts out uncounted", async () => {
		const parts = numbered(
			'text:number-lines="true" text:increment="1"',
			'<text:p>Counted</text:p><text:p text:style-name="P1">Skipped</text:p><text:p>Counted again</text:p>',
			'<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties text:number-lines="false"/></style:style>'
		)

		expect(await documentOf(parts)).toContain("<w:suppressLineNumbers/>")

		const { layout } = await odtLayout(odtBytes(parts))
		const labels = pageLines(layout, 0)
			.filter(line => /^\d+$/u.test(line.text))
			.map(line => line.text)

		expect(labels).toEqual(["1", "2"])
	})

	it("draws the numbers left of the text every increment lines", async () => {
		const { layout } = await odtLayout(odtBytes(numbered('text:number-lines="true" text:increment="5"', LINES)))
		const lines = pageLines(layout, 0)
		const labels = lines.filter(line => /^\d+$/u.test(line.text))
		const text = lines.find(line => line.text === "Line 5")

		expect(labels.map(line => line.text)).toEqual(["5", "10"])
		expect(labels[0]?.top).toBeCloseTo(text?.top ?? -1, 1)
		expect((labels[0]?.x ?? 0) + (labels[0]?.width ?? 0)).toBeLessThan(text?.x ?? 0)
	})

	it.each([
		["numbers right of the text", 'text:number-position="right"'],
		["a roman number format", 'style:num-format="i"'],
		["empty lines left uncounted", 'text:count-empty-lines="false"'],
		["text boxes counted", 'text:count-in-text-boxes="true"']
	])("flags %s as approximated", async (_, attribute) => {
		const translation = await translated(numbered(`text:number-lines="true" ${attribute}`, "<text:p>One</text:p>"))

		expect(translation.lossy.has("lineNumbering")).toBe(true)
	})

	it("flags a separator between the numbers as approximated", async () => {
		const translation = await translated({
			styles: '<text:linenumbering-configuration text:number-lines="true"><text:linenumbering-separator text:increment="3">-</text:linenumbering-separator></text:linenumbering-configuration>',
			body: "<text:p>One</text:p>"
		})

		expect(translation.lossy.has("lineNumbering")).toBe(true)
	})

	it("flags the paragraph that restarts the count, and only while lines are numbered", async () => {
		const restart =
			'<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties text:line-number="10"/></style:style>'
		const body = '<text:p>One</text:p><text:p text:style-name="P1">Two</text:p>'
		const on = await translated(numbered('text:number-lines="true"', body, restart))
		const off = await translated(numbered('text:number-lines="false"', body, restart))

		expect(on.origins.map(origin => origin.lossy.includes("lineNumbering"))).toEqual([false, true])
		expect(off.lossy.has("lineNumbering")).toBe(false)
	})

	it("keeps the numbering and a paragraph's opt-out through an edit and save", async () => {
		const bytes = odtBytes(
			numbered(
				'text:number-lines="true" text:increment="1"',
				'<text:p>One</text:p><text:p text:style-name="P1">Two</text:p>',
				'<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties text:number-lines="false"/></style:style>'
			)
		)
		const editing = await editOdt(bytes)
		const second = paragraphs(editing.session.state.doc)[1]

		if (second === undefined) throw new Error("no paragraph")

		editing.session.dispatch(editing.session.state.tr.insertText("Filen ", second.pos + 1))

		const written = await saveOdt(editing)
		const reopened = await translateOdt(bytesSource(written.bytes))

		if (!reopened.ok) throw new Error(reopened.message)

		const document = partText(reopened.translation, "word/document.xml")

		expect(await zipPartText(written.bytes, "content.xml")).toContain("Filen Two")
		expect(document).toContain('<w:lnNumType w:countBy="1"')
		expect(document).toMatch(/<w:suppressLineNumbers\/>(?:(?!<\/w:p>).)*Filen Two/u)
	})

	it("refuses a page setup that drops the numbering of a page without a master page", async () => {
		const e = await editOdt(odtBytes({ ...numbered('text:number-lines="true"', "<text:p>One</text:p>"), masters: "" }))

		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, 1)))
		await e.editor.execute({ type: "page.setup", orientation: "landscape" } as DocxEditorCommand)

		const edits = await odtEditsOf(e)
		const document = decodeUtf8(edits.parts.get("word/document.xml") ?? new Uint8Array())

		expect(document).toContain("<w:lnNumType ")
		expect(await zipPartText((await writeOdt(e.source, edits)).bytes, "styles.xml")).toContain('style:print-orientation="landscape"')

		const parts = new Map(edits.parts).set("word/document.xml", encodeUtf8(document.replace(/<w:lnNumType [^>]*\/>/u, "")))

		await expect(writeOdt(e.source, { parts })).rejects.toThrow(new OdtWriteRefusal("sections", "the section property lnNumType"))
	})
})

describe("ODT page backgrounds", () => {
	it("shows a page layout's colour as the page colour", async () => {
		const translation = await translated({
			body: "<text:p>One</text:p>",
			stylesAutomatic: pageLayout("pm1", 'fo:background-color="#ffeeaa"')
		})

		expect(partText(translation, "word/document.xml")).toContain('<w:background w:color="FFEEAA"/><w:body>')
		expect(partText(translation, "word/settings.xml")).toContain("<w:displayBackgroundShape/>")
		expect(translation.lossy.has("pageBackground")).toBe(false)

		const { layout } = await odtLayout(
			odtBytes({ body: "<text:p>One</text:p>", stylesAutomatic: pageLayout("pm1", 'fo:background-color="#ffeeaa"') })
		)

		expect(layout.pageColor()).toBe("FFEEAA")
	})

	it("reads the fill of the master page's drawing-page style over the layout's", async () => {
		const document = await documentOf({
			body: "<text:p>One</text:p>",
			stylesAutomatic: `${pageLayout("pm1", 'fo:background-color="#ffffff"')}<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties draw:background-size="full" draw:fill="solid" draw:fill-color="#729fcf"/></style:style>`,
			masters: '<style:master-page style:name="Standard" style:page-layout-name="pm1" draw:style-name="dp1"/>'
		})

		expect(document).toContain('<w:background w:color="729FCF"/>')
	})

	it("reads a page layout's draw:fill", async () => {
		expect(
			await documentOf({
				body: "<text:p>One</text:p>",
				stylesAutomatic: pageLayout("pm1", 'draw:fill="solid" draw:fill-color="#00ff00"')
			})
		).toContain('<w:background w:color="00FF00"/>')
	})

	it("writes no page colour for a page without a fill", async () => {
		const translation = await translated({
			body: "<text:p>One</text:p>",
			stylesAutomatic: pageLayout("pm1", 'fo:background-color="transparent"')
		})

		expect(partText(translation, "word/document.xml")).not.toContain("w:background")
		expect(partText(translation, "word/settings.xml")).not.toContain("displayBackgroundShape")
	})

	it.each([
		["a bitmap fill", pageLayout("pm1", 'draw:fill="bitmap" draw:fill-image-name="Image1"')],
		["a gradient", pageLayout("pm1", 'draw:fill="gradient" draw:fill-gradient-name="G1"')],
		[
			"a background image",
			pageLayout(
				"pm1",
				"",
				undefined,
				'<style:background-image xlink:href="Pictures/a.png" xlink:type="simple" xlink:actuate="onLoad"/>'
			)
		]
	])("flags %s as approximated", async (_, layout) => {
		const translation = await translated({ body: "<text:p>One</text:p>", stylesAutomatic: layout })

		expect(translation.lossy.has("pageBackground")).toBe(true)
		expect(partText(translation, "word/document.xml")).not.toContain("w:background")
	})

	it("flags page styles of another colour than the first's as approximated, on no block", async () => {
		const translation = await translated({
			automatic: '<style:style style:name="P1" style:family="paragraph" style:master-page-name="Other"/>',
			body: '<text:p>One</text:p><text:p text:style-name="P1">Two</text:p>',
			stylesAutomatic: pageLayout("pm1", 'fo:background-color="#ffeeaa"') + pageLayout("pm2", 'fo:background-color="#aaeeff"'),
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Other" style:page-layout-name="pm2"/>'
		})

		expect(partText(translation, "word/document.xml")).toContain('<w:background w:color="FFEEAA"/>')
		expect(translation.lossy.has("pageBackground")).toBe(true)
		expect(translation.origins.every(origin => !origin.lossy.includes("pageBackground"))).toBe(true)
	})

	it("takes the page colour of the page style the first page is on", async () => {
		const parts: OdtParts = {
			automatic: '<style:style style:name="P1" style:family="paragraph" style:master-page-name="Side"/>',
			body: '<text:p text:style-name="P1">One</text:p><text:p>Two</text:p>',
			stylesAutomatic: pageLayout("pm1") + pageLayout("pm2", 'fo:background-color="#aaeeff"'),
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Side" style:page-layout-name="pm2"/>'
		}
		const translation = await translated(parts)
		const document = partText(translation, "word/document.xml")

		expect(document).toContain('<w:background w:color="AAEEFF"/><w:body>')
		expect(document.split("<w:body>")).toHaveLength(2)
		expect(partText(translation, "word/settings.xml")).toContain("<w:displayBackgroundShape/>")
		expect(translation.lossy.has("pageBackground")).toBe(false)
	})

	it("keeps the page colour through an edit and save", async () => {
		const bytes = odtBytes({ body: "<text:p>One</text:p>", stylesAutomatic: pageLayout("pm1", 'fo:background-color="#ffeeaa"') })
		const editing = await editOdt(bytes)

		editing.session.dispatch(editing.session.state.tr.insertText("Filen ", 1))

		const written = await saveOdt(editing)

		expect(await zipPartText(written.bytes, "content.xml")).toContain("Filen One")
		expect(await zipPartText(written.bytes, "styles.xml")).toContain('fo:background-color="#ffeeaa"')
	})
})

describe("ODT pages for one side only", () => {
	const parts = (usage: string): OdtParts => ({
		automatic: '<style:style style:name="P1" style:family="paragraph" style:master-page-name="Side"/>',
		body: '<text:p>One</text:p><text:p text:style-name="P1">Two</text:p>',
		stylesAutomatic: pageLayout("pm1") + pageLayout("pm2", "", usage),
		masters:
			'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Side" style:page-layout-name="pm2"/>'
	})

	it("starts a page style for right pages on an odd page", async () => {
		const translation = await translated(parts("right"))
		const document = partText(translation, "word/document.xml")

		expect(document).toContain('<w:type w:val="oddPage"/>')
		expect(translation.lossy.has("pageUsage")).toBe(true)

		const { layout } = await odtLayout(odtBytes(parts("right")))
		const pages = layout.pages.map((_, index) => pageLines(layout, index).map(line => line.text))

		// LibreOffice puts a blank page before it: "Two" on the third page.
		expect(pages).toHaveLength(3)
		expect(pages[2]).toContain("Two")
	})

	it("starts a page style for left pages on an even page", async () => {
		expect(await documentOf(parts("left"))).toContain('<w:type w:val="evenPage"/>')
	})

	const setUp = (index: number, command: DocxEditorCommand) => async (e: OdtEditing) => {
		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, paragraphAt(e, index) + 2)))
		await e.editor.execute(command)
	}
	const sides = (usage: string): OdtParts => ({
		...parts(usage),
		body: '<text:p>One</text:p><text:p text:style-name="P1">Two</text:p><text:p>Three</text:p><text:p>Four</text:p>'
	})

	it.each([
		["right", "oddPage"],
		["left", "evenPage"],
		["all", undefined]
	])("saves a section break inserted in a page style for %s pages", async (usage, type) => {
		const e = await editOdt(odtBytes(sides(usage)))

		await setUp(2, { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand)(e)

		const bytes = (await writeOdt(e.source, await odtEditsOf(e))).bytes
		const reopened = await translateOdt(bytesSource(bytes))

		if (!reopened.ok) throw new Error(reopened.message)

		const document = partText(reopened.translation, "word/document.xml")

		// Three sections now: the part split off starts on a copy of the page style, on the same side.
		expect(document.match(/<w:sectPr\b/gu)).toHaveLength(3)
		expect(document.match(/<w:type w:val="(?:odd|even)Page"\/>/gu)?.length ?? 0).toBe(type === undefined ? 0 : 2)
		if (type !== undefined) expect(document).toContain(`<w:type w:val="${type}"/>`)
	})

	// document.xml with the `index`th w:sectPr's start type `type` (nextPage where it has none).
	const retyped = (document: string, index: number, type: string): string => {
		let k = -1

		return document.replace(/<w:sectPr>(?:<w:type w:val="[^"]*"\/>)?/gu, match =>
			++k === index ? `<w:sectPr><w:type w:val="${type}"/>` : match
		)
	}

	it.each([
		["all", "oddPage"],
		["all", "evenPage"],
		["right", "evenPage"],
		["left", "oddPage"]
	])("refuses a section break in a page style for %s pages starting on an %s", async (usage, type) => {
		const e = await editOdt(odtBytes(sides(usage)))

		await setUp(2, { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand)(e)

		const edits = await odtEditsOf(e)
		const document = decodeUtf8(edits.parts.get("word/document.xml") ?? new Uint8Array())

		expect(document.match(/<w:sectPr\b/gu)).toHaveLength(3)
		await expect(writeOdt(e.source, edits)).resolves.toBeDefined()

		const parts = new Map(edits.parts).set("word/document.xml", encodeUtf8(retyped(document, 1, type)))

		await expect(writeOdt(e.source, { parts })).rejects.toThrow(
			new OdtWriteRefusal("sections", `a ${type} section break (a page style starts on a new page)`)
		)
	})

	it("refuses another start of a section the edit did not split", async () => {
		const e = await editOdt(odtBytes(sides("all")))

		e.session.dispatch(e.session.state.tr.insertText("Filen ", 1))

		const edits = await odtEditsOf(e)
		const document = decodeUtf8(edits.parts.get("word/document.xml") ?? new Uint8Array())
		const parts = new Map(edits.parts).set("word/document.xml", encodeUtf8(retyped(document, 0, "oddPage")))

		await expect(writeOdt(e.source, edits)).resolves.toBeDefined()
		await expect(writeOdt(e.source, { parts })).rejects.toBeInstanceOf(OdtWriteRefusal)
	})

	const defaultSide = (usage: string): Uint8Array =>
		odtBytes({
			body: "<text:p>One</text:p>",
			styles: `<style:default-page-layout style:page-usage="${usage}"><style:page-layout-properties ${LAYOUT_PROPERTIES}/></style:default-page-layout>`,
			stylesAutomatic: "",
			masters: ""
		})

	it.each([
		["right", "oddPage"],
		["left", "evenPage"]
	])("keeps the %s pages of a default page layout through a page setup", async (usage, type) => {
		const e = await editOdt(defaultSide(usage))

		await e.editor.execute({ type: "page.setup", orientation: "landscape" } as DocxEditorCommand)

		const edits = await odtEditsOf(e)
		const document = decodeUtf8(edits.parts.get("word/document.xml") ?? new Uint8Array())

		expect(document).toContain(`<w:type w:val="${type}"/>`)

		const written = (await writeOdt(e.source, edits)).bytes

		expect(await zipPartText(written, "styles.xml")).toMatch(
			new RegExp(`style:page-usage="${usage}"><style:page-layout-properties [^>]*style:print-orientation="landscape"`, "u")
		)

		const reopened = await translateOdt(bytesSource(written))

		if (!reopened.ok) throw new Error(reopened.message)

		expect(partText(reopened.translation, "word/document.xml")).toContain(`<w:type w:val="${type}"/>`)

		const other = type === "oddPage" ? "evenPage" : "oddPage"
		const parts = new Map(edits.parts).set("word/document.xml", encodeUtf8(retyped(document, 0, other)))

		await expect(writeOdt(e.source, { parts })).rejects.toThrow(new OdtWriteRefusal("sections", `a ${other} section start`))

		const next = new Map(edits.parts).set("word/document.xml", encodeUtf8(retyped(document, 0, "nextPage")))

		await expect(writeOdt(e.source, { parts: next })).rejects.toThrow(new OdtWriteRefusal("sections", "a nextPage section start"))

		const untyped = document.replace(`<w:type w:val="${type}"/>`, "")

		expect(untyped).not.toContain("<w:type ")

		const removed = new Map(edits.parts).set("word/document.xml", encodeUtf8(untyped))

		await expect(writeOdt(e.source, { parts: removed })).rejects.toThrow(new OdtWriteRefusal("sections", "a nextPage section start"))
	})

	it("saves a page setup of a page style for right pages", async () => {
		const e = await editOdt(odtBytes(sides("right")))

		await setUp(2, { type: "page.setup", orientation: "landscape" } as DocxEditorCommand)(e)

		const styles = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes, "styles.xml")

		expect(styles).toMatch(/style:page-usage="right"><style:page-layout-properties [^>]*style:print-orientation="landscape"/u)
	})

	it("leaves a page style for all pages starting on the next page", async () => {
		const translation = await translated(parts("all"))

		expect(partText(translation, "word/document.xml")).not.toMatch(/oddPage|evenPage/u)
		expect(translation.lossy.has("pageUsage")).toBe(false)
	})
})

async function documentOf(parts: OdtParts): Promise<string> {
	return partText(await translated(parts), "word/document.xml")
}
