import { describe, expect, it } from "vitest"
import { docxSpokenParagraphs } from "@filen/office/core/docx/paged"
import { docxSchema } from "../core/docx/edit/index"
import { RevisionView } from "../core/docx/model/index"
import type { PagedEditor } from "../core/docx/paged/editor"
import { STYLES_PART } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

const STYLES = STYLES_PART(
	'<w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault></w:docDefaults>' +
		'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
)

async function opened(body: string): Promise<PagedEditor> {
	const { editor } = await pagedEditor(
		buildDocx({ body, parts: [STYLES], relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }] })
	)

	await settleAll(editor)

	return editor
}

const run = (text: string, rPr = ""): string =>
	`<w:r>${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`

describe("read aloud text", () => {
	it("reads paragraph by paragraph, skipping hidden text, deletions and empty paragraphs", async () => {
		const editor = await opened(
			p("First paragraph") +
				'<w:p><w:r><w:t xml:space="preserve">Shown </w:t></w:r>' +
				run("secret ", "<w:vanish/>") +
				'<w:del w:id="1" w:author="A" w:date="2024-01-01T00:00:00Z"><w:r><w:delText xml:space="preserve">gone </w:delText></w:r></w:del>' +
				run("text") +
				"</w:p>" +
				p("   ") +
				"<w:p><w:r><w:t>Line</w:t></w:r><w:r><w:br/></w:r><w:r><w:tab/><w:t>two</w:t></w:r></w:p>"
		)
		const session = editor.body.session
		const read = [...docxSpokenParagraphs(session, 0, session.state.doc.content.size)]

		expect(read.map(paragraph => paragraph.text)).toEqual(["First paragraph", "Shown text", "Line two"])
		expect(read[0]?.language).toBe("en-US")
		expect([...docxSpokenParagraphs(session, 0, session.state.doc.content.size, RevisionView.Original)][1]?.text).toBe(
			"Shown gone text"
		)
		editor.dispose()
	})

	it("reads only the range asked for, from inside a paragraph", async () => {
		const editor = await opened(p("Hello brave new world") + p("Second line here") + p("Third"))
		const session = editor.body.session
		const from = 1 + "Hello ".length
		const secondStart = session.state.doc.child(0).nodeSize + 1
		const read = [...docxSpokenParagraphs(session, from, secondStart + "Second".length)]

		expect(read.map(paragraph => paragraph.text)).toEqual(["brave new world", "Second"])
		expect(read[0]?.from).toBe(from)
		editor.dispose()
	})

	it("takes the language of the paragraph's first word by its script slot and run language", async () => {
		const editor = await opened(p("مرحبا بالعالم") + `<w:p>${run("Bonjour", '<w:lang w:val="fr-FR"/>')}</w:p>`)
		const session = editor.body.session
		const read = [...docxSpokenParagraphs(session, 0, session.state.doc.content.size)]

		expect(read.map(paragraph => paragraph.language)).toEqual(["ar-SA", "fr-FR"])
		editor.dispose()
	})

	it("reads a field as its result and leaves out hidden atoms, tabs and specVanish text", async () => {
		const field = (result: string, rPr = ""): string =>
			run("", rPr).replace('<w:t xml:space="preserve"></w:t>', '<w:fldChar w:fldCharType="begin"/>') +
			run("", rPr).replace('<w:t xml:space="preserve"></w:t>', '<w:instrText xml:space="preserve"> DATE </w:instrText>') +
			run("", rPr).replace('<w:t xml:space="preserve"></w:t>', '<w:fldChar w:fldCharType="separate"/>') +
			run(result, rPr) +
			run("", rPr).replace('<w:t xml:space="preserve"></w:t>', '<w:fldChar w:fldCharType="end"/>')
		const editor = await opened(
			`<w:p>${run("Today is ")}${field("Monday")}</w:p>` +
				`<w:p>${run("Shown")}${field("Secret", "<w:vanish/>")}` +
				'<w:r><w:rPr><w:vanish/></w:rPr><w:sym w:font="Symbol" w:char="F061"/><w:tab/></w:r>' +
				`${run(" spec", "<w:specVanish/>")}${run(" end")}</w:p>`
		)
		const session = editor.body.session
		const doc = session.state.doc
		const read = [...docxSpokenParagraphs(session, 0, doc.content.size)]

		expect(read.map(paragraph => paragraph.text)).toEqual(["Today is Monday", "Shown end"])

		// A range ending before the field's atom leaves it out; one starting at it reads it.
		let fieldAt = -1

		doc.child(0).forEach((child, offset) => {
			if (!child.isText) fieldAt = 1 + offset
		})
		expect(fieldAt).toBeGreaterThan(0)
		expect([...docxSpokenParagraphs(session, 0, fieldAt)].map(paragraph => paragraph.text)).toEqual(["Today is"])
		expect([...docxSpokenParagraphs(session, fieldAt, fieldAt + 1)].map(paragraph => paragraph.text)).toEqual(["Monday"])

		// Hidden turned on while editing (a formatting mark over the source run) is not read either.
		session.dispatch(session.state.tr.addMark(1, 1 + "Today ".length, docxSchema.marks.vanish.create({ value: true })))
		expect([...docxSpokenParagraphs(session, 0, fieldAt + 1)].map(paragraph => paragraph.text)).toEqual(["is Monday"])
		editor.dispose()
	})

	it("reads a locked block's paragraphs without their hidden runs, in their run language", async () => {
		const locked = (inner: string): string =>
			`<w:sdt><w:sdtPr><w:lock w:val="sdtContentLocked"/></w:sdtPr><w:sdtContent>${inner}</w:sdtContent></w:sdt>`
		const editor = await opened(
			p("Before") +
				locked(
					`<w:p>${run("Bonjour ", '<w:lang w:val="fr-FR"/>')}${run("caché ", '<w:vanish/><w:lang w:val="fr-FR"/>')}${run("monde", '<w:lang w:val="fr-FR"/>')}</w:p>` +
						`<w:p>${run("Hidden", "<w:specVanish/>")}${run(" seen")}</w:p>`
				)
		)
		const session = editor.body.session
		const doc = session.state.doc

		expect(doc.child(1).type.name).toBe("locked_block")

		const read = [...docxSpokenParagraphs(session, 0, doc.content.size)]

		expect(read.map(paragraph => [paragraph.text, paragraph.language])).toEqual([
			["Before", "en-US"],
			["Bonjour monde", "fr-FR"],
			["seen", "en-US"]
		])
		editor.dispose()
	})

	it("leaves out a locked block's wrappers, rows and cells a tracked change hides, and cuts its range", async () => {
		const rev = 'w:author="A" w:date="2024-01-01T00:00:00Z"'
		const row = (text: string, trPr = ""): string =>
			`<w:tr>${trPr === "" ? "" : `<w:trPr>${trPr}</w:trPr>`}<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr>${p(text)}</w:tc></w:tr>`
		const editor = await opened(
			p("Before") +
				'<w:sdt><w:sdtPr><w:lock w:val="sdtContentLocked"/></w:sdtPr><w:sdtContent>' +
				'<w:tbl><w:tblPr><w:tblW w:w="2000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid>' +
				row("Kept row") +
				row("Deleted row", `<w:del w:id="1" ${rev}/>`) +
				row("Inserted row", `<w:ins w:id="2" ${rev}/>`) +
				"</w:tbl>" +
				p("Locked tail") +
				"</w:sdtContent></w:sdt>" +
				p("After")
		)
		const session = editor.body.session
		const doc = session.state.doc
		const block = doc.child(1)

		expect(block.type.name).toBe("locked_block")

		const text = (view: RevisionView): string[] =>
			[...docxSpokenParagraphs(session, 0, doc.content.size, view)].map(paragraph => paragraph.text)

		expect(text(RevisionView.Final)).toEqual(["Before", "Kept row", "Inserted row", "Locked tail", "After"])
		expect(text(RevisionView.Original)).toEqual(["Before", "Kept row", "Deleted row", "Locked tail", "After"])
		expect(text(RevisionView.Markup)).toEqual(["Before", "Kept row", "Deleted row", "Inserted row", "Locked tail", "After"])

		// The block is read whole; each of its paragraphs reports the block's range, inside the range asked for.
		const blockFrom = doc.child(0).nodeSize
		const blockTo = blockFrom + block.nodeSize
		const read = [...docxSpokenParagraphs(session, 2, blockTo)]

		expect(read.map(({ text, from, to }) => [text, from, to])).toEqual([
			["efore", 2, blockFrom],
			["Kept row", blockFrom, blockTo],
			["Inserted row", blockFrom, blockTo],
			["Locked tail", blockFrom, blockTo]
		])
		editor.dispose()
	})

	it("leaves out a locked block-level revision wrapper in the view that hides it", async () => {
		const editor = await opened(
			p("Before") +
				'<w:del w:id="1" w:author="A" w:date="2024-01-01T00:00:00Z">' +
				'<w:p><w:r><w:delText xml:space="preserve">Removed block</w:delText></w:r></w:p>' +
				"</w:del>" +
				p("After")
		)
		const session = editor.body.session
		const doc = session.state.doc
		const text = (view: RevisionView): string[] =>
			[...docxSpokenParagraphs(session, 0, doc.content.size, view)].map(paragraph => paragraph.text)

		expect(doc.child(1).type.name).toBe("locked_block")
		expect(text(RevisionView.Final)).toEqual(["Before", "After"])
		expect(text(RevisionView.Original)).toEqual(["Before", "Removed block", "After"])
		editor.dispose()
	})
})
