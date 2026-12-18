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

// Tab stops (w:tabs, ECMA-376 Part 1 §17.3.1.38): set, changed and cleared by paragraph.tabs against what the
// styles give, kept through edits, painted, cleared with all formatting, tracked, and saved.

const decoder = new TextDecoder()

const STYLES = STYLES_PART(
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Tabbed"><w:name w:val="Tabbed"/><w:basedOn w:val="Normal"/>' +
		'<w:pPr><w:tabs><w:tab w:val="center" w:pos="4680"/><w:tab w:val="right" w:pos="9360"/></w:tabs></w:pPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Listed"><w:name w:val="Listed"/><w:basedOn w:val="Normal"/>' +
		'<w:pPr><w:tabs><w:tab w:val="num" w:pos="360"/><w:tab w:val="left" w:pos="2000"/></w:tabs></w:pPr></w:style>'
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

function tabsOf(session: DocxEditorSession, index: number): unknown {
	return session.state.doc.child(index).attrs["tabs"]
}

const RIGHT_DOT = { position: 9000, alignment: "right", leader: "dot" } as const

describe("paragraph.tabs", () => {
	it("sets a stop, reports it and saves it as the paragraph's w:tabs", async () => {
		const doc = await open(p("Name") + p("Other"))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().enabled["paragraph.tabs"]).toBe(true)
		expect(session.snapshot().values.tabs).toEqual([])
		expect(run(session, { type: "paragraph.tabs", set: [RIGHT_DOT, { position: 720, alignment: "left", leader: "none" }] })).toBe(true)
		expect(tabsOf(session, 0)).toEqual([
			{ alignment: "left", position: 720, leader: "none" },
			{ alignment: "right", position: 9000, leader: "dot" }
		])
		expect(tabsOf(session, 1)).toBeNull()
		expect(session.snapshot().values.tabs).toEqual([{ position: 720, alignment: "left", leader: "none" }, RIGHT_DOT])
		expect(await saved(doc)).toContain(
			'<w:pPr><w:tabs><w:tab w:val="left" w:leader="none" w:pos="720"/><w:tab w:val="right" w:leader="dot" w:pos="9000"/></w:tabs></w:pPr>'
		)

		// Changing the stop at a position replaces it; clearing it leaves the other.
		run(session, { type: "paragraph.tabs", set: [{ position: 720, alignment: "decimal", leader: "hyphen" }], clear: [9000] })
		expect(tabsOf(session, 0)).toEqual([{ alignment: "decimal", position: 720, leader: "hyphen" }])

		// Clear All takes the paragraph's own stops away.
		run(session, { type: "paragraph.tabs", clearAll: true })
		expect(tabsOf(session, 0)).toBeNull()
		expect(await saved(doc)).not.toContain("<w:tabs>")

		// Setting what is already there changes nothing.
		run(session, { type: "paragraph.tabs", set: [RIGHT_DOT] })
		expect(run(session, { type: "paragraph.tabs", set: [RIGHT_DOT] })).toBe(false)
	})

	it("clears a stop the style gives with a clear entry, and leaves a stop the style gives to the style", async () => {
		const doc = await open(p("Heading", '<w:pStyle w:val="Tabbed"/>'))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().values.tabs).toEqual([
			{ position: 4680, alignment: "center", leader: "none" },
			{ position: 9360, alignment: "right", leader: "none" }
		])

		run(session, { type: "paragraph.tabs", clear: [4680] })
		expect(tabsOf(session, 0)).toEqual([{ alignment: "clear", position: 4680 }])
		expect(session.snapshot().values.tabs).toEqual([{ position: 9360, alignment: "right", leader: "none" }])
		expect(await saved(doc)).toContain('<w:tabs><w:tab w:val="clear" w:pos="4680"/></w:tabs>')

		// Setting the style's stop again needs no entry of the paragraph's own.
		run(session, { type: "paragraph.tabs", set: [{ position: 4680, alignment: "center", leader: "none" }] })
		expect(tabsOf(session, 0)).toBeNull()

		// A changed leader on the style's stop is the paragraph's own; Clear All clears the style's stops too.
		run(session, { type: "paragraph.tabs", set: [{ position: 9360, alignment: "right", leader: "dot" }] })
		expect(tabsOf(session, 0)).toEqual([{ alignment: "right", position: 9360, leader: "dot" }])
		run(session, { type: "paragraph.tabs", clearAll: true })
		expect(tabsOf(session, 0)).toEqual([
			{ alignment: "clear", position: 4680 },
			{ alignment: "clear", position: 9360 }
		])
		expect(session.snapshot().values.tabs).toEqual([])
	})

	it("leaves a list tab to its list on Clear and Clear All", async () => {
		const doc = await open(p("Item", '<w:pStyle w:val="Listed"/>'))
		const session = doc.session

		select(session, 2)
		expect(session.snapshot().values.tabs).toEqual([{ position: 2000, alignment: "left", leader: "none" }])

		expect(run(session, { type: "paragraph.tabs", clear: [360] })).toBe(false)
		run(session, { type: "paragraph.tabs", clearAll: true })
		expect(tabsOf(session, 0)).toEqual([{ alignment: "clear", position: 2000 }])
		expect(session.snapshot().values.tabs).toEqual([])
		expect(await saved(doc)).toContain('<w:tabs><w:tab w:val="clear" w:pos="2000"/></w:tabs>')
	})

	it("keeps the file's stops through edits, and on both halves of a split paragraph", async () => {
		const tabs = '<w:tabs><w:tab w:val="right" w:leader="dot" w:pos="8000"/></w:tabs>'
		const doc = await open(p("Price list", tabs) + p("Plain"))
		const session = doc.session
		const source = tabsOf(session, 0)

		expect(source).toEqual([{ alignment: "right", position: 8000, leader: "dot" }])

		select(session, 7)
		session.dispatch(session.state.tr.split(7))
		expect(tabsOf(session, 1)).toEqual(source)

		// An edit of another property leaves the stops as the file's object.
		select(session, 2)
		run(session, { type: "paragraph.spacing", before: 120 })
		expect(tabsOf(session, 0)).toBe(source)

		const xml = await saved(doc)

		expect(xml.match(/<w:tab w:val="right" w:leader="dot" w:pos="8000"\/>/g)).toHaveLength(2)
	})

	it("is carried by the format painter and cleared by Clear All Formatting", async () => {
		const { editor } = await pagedEditor(
			buildDocx({ body: p("Source", '<w:tabs><w:tab w:val="center" w:pos="3000"/></w:tabs>') + p("Target") })
		)
		const session = editor.session

		select(session, 2)
		expect(await editor.execute({ type: "format.copy" })).toBe(true)
		select(session, 9, 9 + session.state.doc.child(1).content.size)
		expect(await editor.execute({ type: "format.paste" })).toBe(true)
		expect(tabsOf(session, 1)).toEqual([{ alignment: "center", position: 3000 }])

		select(session, 2)
		run(session, { type: "format.clearAll" })
		expect(tabsOf(session, 0)).toBeNull()
		await settleAll(editor)
		editor.dispose()
	})

	it("refuses more stops than Word keeps on a paragraph", async () => {
		const doc = await open(p("Many"))
		const session = doc.session
		const set = Array.from({ length: 64 }, (_, k) => ({ position: (k + 1) * 100, alignment: "left", leader: "none" }))

		select(session, 2)
		expect(run(session, { type: "paragraph.tabs", set })).toBe(true)
		expect(run(session, { type: "paragraph.tabs", set: [{ position: 7000, alignment: "left", leader: "none" }] })).toBe(false)
	})

	it("is undone in one step", async () => {
		const doc = await open(p("Undo"))
		const session = doc.session

		select(session, 2)
		run(session, { type: "paragraph.tabs", set: [RIGHT_DOT] })
		run(session, { type: "history.undo" })
		expect(tabsOf(session, 0)).toBeNull()
	})

	it("records a change of stops as w:pPrChange while tracking, described by the stops", async () => {
		const doc = await open(p("Tracked", '<w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs>'), true)
		const session = doc.session

		select(session, 2)
		run(session, { type: "paragraph.tabs", set: [RIGHT_DOT], clear: [1440] })
		expect(paragraphChange(session.state.doc.child(0))?.props?.before.tabs).toEqual([{ alignment: "left", position: 1440 }])
		expect(paragraphChangeFormat(doc.context, session.story.part, session.state.doc.child(0))).toEqual([
			{ kind: "tabs", stops: [{ position: 9000, alignment: "right" }] }
		])
		expect(await saved(doc)).toMatch(
			/<w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9000"\/><\/w:tabs><w:pPrChange [^>]*><w:pPr><w:tabs><w:tab w:val="left" w:pos="1440"\/><\/w:tabs><\/w:pPr><\/w:pPrChange>/
		)
	})
})
