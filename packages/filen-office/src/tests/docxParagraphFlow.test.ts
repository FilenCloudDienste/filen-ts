import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource, OpcPackage } from "@filen/office/core/opc"
import { DocxEditorSession, parseDocxEditorCommand } from "@filen/office/core/docx/edit"
import { saveDocx, writerProof } from "@filen/office/core/docx/write"
import { paragraphChange } from "../core/docx/review/track"
import { paragraphChangeFormat } from "../core/docx/review/formatChanges"
import { STYLES_PART, openBytes, type Opened } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// Paragraph flow (w:keepNext, w:keepLines, w:pageBreakBefore, w:widowControl, w:contextualSpacing, w:outlineLvl),
// borders (w:pBdr) and shading (w:shd), ECMA-376 Part 1 §17.3.1: set against what the styles give, resolved for
// layout, reported, painted, cleared with all formatting, tracked, undone and saved.

const decoder = new TextDecoder()

const STYLES = STYLES_PART(
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:widowControl/></w:pPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>' +
		'<w:pPr><w:keepNext/><w:outlineLvl w:val="0"/></w:pPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Boxed"><w:name w:val="Boxed"/><w:basedOn w:val="Normal"/>' +
		'<w:pPr><w:pBdr><w:top w:val="single" w:sz="4" w:space="1" w:color="auto"/></w:pBdr>' +
		'<w:shd w:val="clear" w:color="auto" w:fill="EEEEEE"/></w:pPr></w:style>'
)

interface Doc extends Opened {
	readonly session: DocxEditorSession
}

async function open(body: string, tracking = false): Promise<Doc> {
	const opened = await openBytes(
		buildDocx({ body, parts: [STYLES], relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }] })
	)

	if (tracking) {
		opened.context.identity.author = "Ann"
		opened.context.review.tracking = true
	}

	return { ...opened, session: new DocxEditorSession(opened.context, { proof: writerProof(opened.context) }) }
}

async function saved(doc: Doc): Promise<string> {
	const result = await saveDocx({ pkg: doc.pkg, context: doc.context, sessions: [doc.session] })

	if (result.bytes === undefined) throw new Error("No bytes")

	const xml = decoder.decode(await (await OpcPackage.open(bytesSource(result.bytes))).read("word/document.xml"))

	return xml.slice(xml.indexOf("<w:body>") + 8, xml.lastIndexOf("</w:body>"))
}

function select(session: DocxEditorSession, from: number, to: number = from): void {
	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
}

function run(session: DocxEditorSession, command: object): boolean {
	const parsed = parseDocxEditorCommand(command)

	if (parsed === undefined) throw new Error(`Invalid ${JSON.stringify(command)}`)

	return session.execute(parsed)
}

function attr(session: DocxEditorSession, index: number, name: string): unknown {
	return session.state.doc.child(index).attrs[name]
}

function props(session: DocxEditorSession, index: number) {
	return session.formats.paragraph(session.state.doc.child(index)).props
}

const BOTTOM = { style: "double", size: 12, color: "FF0000", space: 2 } as const

describe("paragraph.flow", () => {
	it("sets keep with next, keep lines together and page break before, resolves and saves them", async () => {
		const doc = await open(p("Title") + p("Other"))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().enabled["paragraph.flow"]).toBe(true)
		expect(session.snapshot().values.flow).toEqual({
			keepNext: false,
			keepLines: false,
			pageBreakBefore: false,
			widowControl: true,
			contextualSpacing: false,
			outlineLevel: 9
		})
		expect(run(session, { type: "paragraph.flow", keepNext: true, keepLines: true, pageBreakBefore: true })).toBe(true)
		expect(attr(session, 0, "keepNext")).toBe(true)
		expect(attr(session, 1, "keepNext")).toBeNull()
		expect(props(session, 0)).toMatchObject({ keepNext: true, keepLines: true, pageBreakBefore: true })
		expect(session.snapshot().values.flow).toMatchObject({ keepNext: true, keepLines: true, pageBreakBefore: true })
		expect(await saved(doc)).toContain("<w:pPr><w:keepNext/><w:keepLines/><w:pageBreakBefore/></w:pPr>")

		// Setting what is already there changes nothing; switching off what the styles do not give removes it.
		expect(run(session, { type: "paragraph.flow", keepNext: true })).toBe(false)
		run(session, { type: "paragraph.flow", keepNext: false, keepLines: false, pageBreakBefore: false })
		expect(attr(session, 0, "keepNext")).toBeNull()
		expect(await saved(doc)).not.toContain("keepNext")
	})

	it("switches off what the style gives explicitly, and leaves to the style what it gives", async () => {
		const doc = await open(p("Heading", '<w:pStyle w:val="Heading1"/>'))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().values.flow).toMatchObject({ keepNext: true, widowControl: true, outlineLevel: 0 })

		run(session, { type: "paragraph.flow", keepNext: false, widowControl: false, outlineLevel: 9 })
		expect(attr(session, 0, "keepNext")).toBe(false)
		expect(attr(session, 0, "widowControl")).toBe(false)
		expect(attr(session, 0, "outlineLevel")).toBe(9)
		expect(props(session, 0)).toMatchObject({ keepNext: false, widowControl: false, outlineLevel: undefined })
		expect(await saved(doc)).toContain(
			'<w:pPr><w:pStyle w:val="Heading1"/><w:keepNext w:val="0"/><w:widowControl w:val="0"/><w:outlineLvl w:val="9"/></w:pPr>'
		)

		run(session, { type: "paragraph.flow", keepNext: true, widowControl: true, outlineLevel: 0 })
		expect(attr(session, 0, "keepNext")).toBeNull()
		expect(attr(session, 0, "outlineLevel")).toBeNull()
		expect(await saved(doc)).toContain('<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>')
	})

	it("reports differing paragraphs as mixed", async () => {
		const doc = await open(p("A", "<w:keepNext/>") + p("B"))
		const session = doc.session

		select(session, 2, 5)
		expect(session.snapshot().values.flow).toMatchObject({ keepNext: "mixed", keepLines: false })

		run(session, { type: "paragraph.flow", keepNext: true })
		expect(session.snapshot().values.flow).toMatchObject({ keepNext: true })
	})

	it("keeps the file's own properties as the file's while it says the same", async () => {
		const doc = await open(p("Kept", '<w:keepNext/><w:contextualSpacing/><w:outlineLvl w:val="2"/>'))
		const session = doc.session

		expect(attr(session, 0, "contextualSpacing")).toBe(true)
		expect(attr(session, 0, "outlineLevel")).toBe(2)

		select(session, 2)
		expect(run(session, { type: "paragraph.flow", keepNext: true, outlineLevel: 2 })).toBe(false)
		run(session, { type: "paragraph.flow", contextualSpacing: false })
		expect(attr(session, 0, "contextualSpacing")).toBeNull()
		expect(await saved(doc)).toContain('<w:pPr><w:keepNext/><w:outlineLvl w:val="2"/></w:pPr>')
	})

	it("records a change as w:pPrChange while tracking, described as Word does", async () => {
		const doc = await open(p("Tracked"), true)
		const session = doc.session

		select(session, 2)
		run(session, { type: "paragraph.flow", keepNext: true, widowControl: false })
		expect(paragraphChange(session.state.doc.child(0))?.props?.before.keepNext).toBeNull()
		expect(paragraphChangeFormat(doc.context, session.story.part, session.state.doc.child(0))).toEqual([
			{ kind: "keepNext", on: true },
			{ kind: "widowControl", on: false }
		])
		expect(await saved(doc)).toMatch(
			/<w:pPr><w:keepNext\/><w:widowControl w:val="0"\/><w:pPrChange [^>]*><w:pPr\/><\/w:pPrChange><\/w:pPr>/
		)
	})

	it("is rejected back to the file's properties, from the session and from the saved w:pPrChange", async () => {
		const opened = await pagedEditor(buildDocx({ body: p("Tracked", '<w:outlineLvl w:val="1"/>') + p("Next") }))
		const session = opened.editor.body.session

		opened.context.identity.author = "Ann"
		opened.context.review.tracking = true
		select(session, 2)
		run(session, { type: "paragraph.flow", keepNext: true, outlineLevel: 4 })
		run(session, { type: "paragraph.shading", fill: "00FF00" })
		await settleAll(opened.editor)

		const bytes = (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })).bytes as Uint8Array

		expect(await opened.editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(attr(session, 0, "keepNext")).toBeNull()
		expect(attr(session, 0, "outlineLevel")).toBe(1)
		expect(attr(session, 0, "shading")).toBeNull()
		await settleAll(opened.editor)
		opened.editor.dispose()

		const again = await pagedEditor(bytes)
		const reopened = again.editor.body.session

		expect(attr(reopened, 0, "keepNext")).toBe(true)
		expect(await again.editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(attr(reopened, 0, "keepNext")).toBeNull()
		expect(attr(reopened, 0, "outlineLevel")).toBe(1)
		expect(attr(reopened, 0, "shading")).toBeNull()
		await settleAll(again.editor)
		again.editor.dispose()
	})

	it("is undone in one step", async () => {
		const doc = await open(p("Undo"))
		const session = doc.session

		select(session, 2)
		run(session, { type: "paragraph.flow", pageBreakBefore: true, outlineLevel: 3 })
		run(session, { type: "history.undo" })
		expect(attr(session, 0, "pageBreakBefore")).toBeNull()
		expect(attr(session, 0, "outlineLevel")).toBeNull()
	})
})

describe("paragraph.borders", () => {
	it("sets and removes sides, reports them and saves w:pBdr", async () => {
		const doc = await open(p("Boxed") + p("Plain"))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().values.borders).toEqual({ top: false, start: false, bottom: false, end: false, between: false })
		expect(run(session, { type: "paragraph.borders", bottom: BOTTOM, top: BOTTOM })).toBe(true)
		expect(attr(session, 0, "borders")).toEqual({
			top: { style: "double", size: 12, space: 2, val: "FF0000" },
			bottom: { style: "double", size: 12, space: 2, val: "FF0000" }
		})
		expect(session.snapshot().values.borders).toMatchObject({ top: true, bottom: true, start: false })
		expect(props(session, 0).borders?.bottom).toMatchObject({ style: "double", size: 12, color: "FF0000" })
		expect(await saved(doc)).toContain(
			'<w:pBdr><w:top w:val="double" w:sz="12" w:space="2" w:color="FF0000"/><w:bottom w:val="double" w:sz="12" w:space="2" w:color="FF0000"/></w:pBdr>'
		)

		run(session, { type: "paragraph.borders", top: null })
		expect(attr(session, 0, "borders")).toEqual({ bottom: { style: "double", size: 12, space: 2, val: "FF0000" } })
		run(session, { type: "paragraph.borders", bottom: null })
		expect(attr(session, 0, "borders")).toBeNull()
		expect(await saved(doc)).not.toContain("pBdr")
	})

	it("takes away a side the style gives with a nil border", async () => {
		const doc = await open(p("Styled", '<w:pStyle w:val="Boxed"/>'))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().values.borders).toMatchObject({ top: true })
		run(session, { type: "paragraph.borders", top: null })
		expect(attr(session, 0, "borders")).toEqual({ top: { style: "nil" } })
		expect(props(session, 0).borders?.top).toBeUndefined()
		expect(await saved(doc)).toContain('<w:pBdr><w:top w:val="nil"/></w:pBdr>')
	})

	it("is carried by the format painter and cleared by Clear All Formatting", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					p(
						"Source",
						'<w:keepNext/><w:pBdr><w:left w:val="single" w:sz="4" w:space="4" w:color="auto"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="FFFF00"/>'
					) + p("Target")
			})
		)
		const session = editor.session

		select(session, 2)
		expect(await editor.execute({ type: "format.copy" })).toBe(true)
		select(session, 9, 9 + session.state.doc.child(1).content.size)
		expect(await editor.execute({ type: "format.paste" })).toBe(true)
		expect(attr(session, 1, "keepNext")).toBe(true)
		expect(attr(session, 1, "borders")).toEqual(attr(session, 0, "borders"))
		expect(attr(session, 1, "shading")).toEqual(attr(session, 0, "shading"))

		select(session, 2)
		run(session, { type: "format.clearAll" })
		expect(attr(session, 0, "keepNext")).toBeNull()
		expect(attr(session, 0, "borders")).toBeNull()
		expect(attr(session, 0, "shading")).toBeNull()
		await settleAll(editor)
		editor.dispose()
	})
})

describe("paragraph.shading", () => {
	it("sets an RGB fill, reports and saves it, and takes it away", async () => {
		const doc = await open(p("Shaded"))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().values.paragraphShading).toBe("none")
		expect(run(session, { type: "paragraph.shading", fill: "ffcc00" })).toBe(true)
		expect(props(session, 0).shading).toMatchObject({ pattern: "clear", fill: "FFCC00" })
		expect(session.snapshot().values.paragraphShading).toBe("FFCC00")
		expect(await saved(doc)).toContain('<w:pPr><w:shd w:val="clear" w:color="auto" w:fill="FFCC00"/></w:pPr>')
		expect(run(session, { type: "paragraph.shading", fill: "FFCC00" })).toBe(false)

		run(session, { type: "paragraph.shading", fill: null })
		expect(attr(session, 0, "shading")).toBeNull()
		expect(await saved(doc)).not.toContain("w:shd")
	})

	it("writes a theme colour as its reference with the colour it gives", async () => {
		const doc = await open(p("Theme"))
		const session = doc.session

		select(session, 2)
		run(session, { type: "paragraph.shading", fill: "4472C4", theme: "accent1", tint: 51 })
		expect(await saved(doc)).toMatch(
			/<w:shd w:val="clear" w:color="auto" w:fill="[0-9A-F]{6}" w:themeFill="accent1" w:themeFillTint="33"\/>/
		)
	})

	it("clears a fill the style gives with no colour", async () => {
		const doc = await open(p("Styled", '<w:pStyle w:val="Boxed"/>'))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().values.paragraphShading).toBe("EEEEEE")
		run(session, { type: "paragraph.shading", fill: null })
		expect(props(session, 0).shading).toBeUndefined()
		expect(session.snapshot().values.paragraphShading).toBe("none")
		expect(await saved(doc)).toContain('<w:shd w:val="clear" w:color="auto" w:fill="auto"/>')
	})

	it("is described as a pattern change while tracking", async () => {
		const doc = await open(p("Tracked"), true)
		const session = doc.session

		select(session, 2)
		run(session, { type: "paragraph.shading", fill: "00FF00" })
		expect(paragraphChangeFormat(doc.context, session.story.part, session.state.doc.child(0))).toEqual([
			{ kind: "shading", color: { kind: "rgb", rgb: "00FF00" } }
		])
	})
})
