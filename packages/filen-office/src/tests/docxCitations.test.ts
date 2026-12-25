import type { Node as ProseMirrorNode } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { undoDepth } from "prosemirror-history"
import { strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it, vi } from "vitest"
import { bytesSource, OpcPackage } from "@filen/office/core/opc"
import { docxSchema, parseDocxEditorCommand, type DocxEditContext } from "@filen/office/core/docx/edit"
import { saveDocx } from "@filen/office/core/docx/write"
import type { DocxPackage } from "@filen/office/core/docx"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import {
	bibliographyResult,
	citationResult,
	documentSources,
	loadedSources,
	NO_SOURCES,
	sourceTag,
	type BibliographySources,
	type DocxSource
} from "../core/docx/fields/bibliography"
import { parseFieldCode } from "../core/docx/fields/code"
import { insertableMergeField, mergeFieldCode, parseRecipients } from "../core/docx/fields/merge"
import { updated } from "../core/docx/edit/handlers/fields"
import { markInternal } from "../core/docx/edit/invariants/index"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

const decoder = new TextDecoder()
const STAMP = { author: "Ann", date: "2026-01-01T00:00:00Z" }
const nodes = docxSchema.nodes
const B = "http://schemas.openxmlformats.org/officeDocument/2006/bibliography"

interface Opened {
	readonly editor: PagedEditor
	readonly pkg: DocxPackage
	readonly context: DocxEditContext
}

async function open(source: SyntheticDocx | Uint8Array): Promise<Opened> {
	const opened = await pagedEditor(source instanceof Uint8Array ? source : buildDocx(source))

	await settleAll(opened.editor)

	return opened
}

async function save(opened: Opened): Promise<Uint8Array> {
	return (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })).bytes as Uint8Array
}

async function read(bytes: Uint8Array, name: string): Promise<string | undefined> {
	const pkg = await OpcPackage.open(bytesSource(bytes))

	return pkg.has(name) ? decoder.decode(await pkg.read(name)) : undefined
}

function caretAtEnd(editor: PagedEditor): void {
	const session = editor.session
	const doc = session.state.doc

	session.dispatch(session.state.tr.setSelection(TextSelection.create(doc, doc.content.size - 1)))
}

function fields(doc: ProseMirrorNode): { code: string; result: string }[] {
	const out: { code: string; result: string }[] = []

	doc.descendants(node => {
		if (node.type === nodes.field)
			out.push({ code: (node.attrs["instruction"] as string).trim(), result: node.attrs["result"] as string })

		return true
	})

	return out
}

function complexField(code: string, result: string): string {
	return `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>${result}</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`
}

const SOURCES =
	`<b:Sources SelectedStyle="\\APASixthEditionOfficeOnline.xsl" StyleName="APA" Version="6" xmlns:b="${B}" xmlns="${B}">` +
	"<b:Source><b:Tag>Smi20</b:Tag><b:SourceType>Book</b:SourceType>" +
	"<b:Author><b:Author><b:NameList><b:Person><b:Last>Smith</b:Last><b:First>John</b:First><b:Middle>Paul</b:Middle></b:Person>" +
	"<b:Person><b:Last>Jones</b:Last><b:First>Ann</b:First></b:Person></b:NameList></b:Author></b:Author>" +
	"<b:Title>Gardens</b:Title><b:Year>2020</b:Year><b:City>London</b:City><b:Publisher>Green Press</b:Publisher></b:Source>" +
	"<b:Source><b:Tag>Acm19</b:Tag><b:SourceType>JournalArticle</b:SourceType>" +
	"<b:Author><b:Author><b:Corporate>Acme Institute</b:Corporate></b:Author></b:Author>" +
	"<b:Title>Soil</b:Title><b:JournalName>Earth</b:JournalName><b:Year>2019</b:Year><b:Volume>4</b:Volume><b:Issue>2</b:Issue><b:Pages>10-20</b:Pages></b:Source>" +
	"</b:Sources>"

function withSources(body: string, sources = SOURCES): SyntheticDocx {
	return {
		body,
		relationships: [{ id: "rIdB", type: "customXml", target: "../customXml/item1.xml" }],
		parts: [
			{ name: "customXml/item1.xml", data: sources },
			{
				name: "customXml/itemProps1.xml",
				contentType: "application/vnd.openxmlformats-officedocument.customXmlProperties+xml",
				data: '<?xml version="1.0" encoding="UTF-8" standalone="no"?><ds:datastoreItem ds:itemID="{11111111-2222-3333-4444-555555555555}" xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml"><ds:schemaRefs><ds:schemaRef ds:uri="http://schemas.openxmlformats.org/officeDocument/2006/bibliography"/></ds:schemaRefs></ds:datastoreItem>'
			},
			{
				name: "customXml/_rels/item1.xml.rels",
				data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXmlProps" Target="itemProps1.xml"/></Relationships>'
			}
		]
	}
}

const BOOK: DocxSource = {
	tag: "Smi20",
	type: "Book",
	authors: [{ last: "Smith", first: "John", middle: "Paul" }],
	title: "Gardens",
	year: "2020",
	city: "London",
	publisher: "Green Press"
}

function list(...sources: DocxSource[]): BibliographySources {
	return { apa: true, list: sources }
}

describe("citation results", () => {
	it("cites authors, year, volume and pages as APA does, several citations in one field", () => {
		const two: DocxSource = { ...BOOK, tag: "Two", authors: [{ last: "Smith" }, { last: "Jones" }] }
		const three: DocxSource = { ...BOOK, tag: "Three", authors: [{ last: "A" }, { last: "B" }, { last: "C" }] }
		const six: DocxSource = { ...BOOK, tag: "Six", authors: ["A", "B", "C", "D", "E", "F"].map(last => ({ last })) }
		const anonymous: DocxSource = { tag: "Anon", type: "Misc", authors: [], title: "Untitled" }
		const sources = list(BOOK, two, three, six, anonymous)

		expect(citationResult(" CITATION Smi20 \\l 1033 ", sources)).toBe("(Smith, 2020)")
		expect(citationResult(" CITATION smi20 \\p 12 \\v 2 ", sources)).toBe("(Smith, 2020, Vol. 2, p. 12)")
		expect(citationResult(' CITATION Smi20 \\p "12-14" \\f see ', sources)).toBe("(see Smith, 2020, pp. 12-14)")
		expect(citationResult(" CITATION Two \\n ", sources)).toBe("(2020)")
		expect(citationResult(" CITATION Two \\y ", sources)).toBe("(Smith & Jones)")
		expect(citationResult(" CITATION Three ", sources)).toBe("(A, B, & C, 2020)")
		expect(citationResult(" CITATION Six ", sources)).toBe("(A et al., 2020)")
		expect(citationResult(" CITATION Anon ", sources)).toBe("(Untitled, n.d.)")
		expect(citationResult(" CITATION Smi20 \\p 3 \\l 1033 \\m Two \\p 5 ", sources)).toBe(
			"(Smith, 2020, p. 3; Smith & Jones, 2020, p. 5)"
		)
		// A tag not in the list, or a list in another style: the result kept.
		expect(citationResult(" CITATION Missing ", sources)).toBeUndefined()
		expect(citationResult(" CITATION Smi20 ", { apa: false, list: [BOOK] })).toBeUndefined()
	})

	it("lists every source as an APA reference, sorted by author", () => {
		const article: DocxSource = {
			tag: "Acm19",
			type: "JournalArticle",
			authors: [],
			corporate: "Acme Institute",
			title: "Soil",
			container: "Earth",
			year: "2019",
			volume: "4",
			issue: "2",
			pages: "10-20"
		}
		const site: DocxSource = {
			tag: "Web",
			type: "InternetSite",
			authors: [{ last: "Brown", first: "Bo" }],
			title: "Roots",
			url: "https://example.com/roots"
		}

		expect(bibliographyResult(list(BOOK, article, site), "en")).toBe(
			[
				"Acme Institute. (2019). Soil. Earth, 4(2), 10-20.",
				"Brown, B. (n.d.). Roots. Retrieved from https://example.com/roots",
				"Smith, J. P. (2020). Gardens. London: Green Press."
			].join("\n")
		)
		expect(bibliographyResult(list(), "en")).toBe(NO_SOURCES)
		expect(bibliographyResult(list(), "de", "Keine Quellen.")).toBe("Keine Quellen.")
		expect(bibliographyResult({ apa: false, list: [BOOK] }, "en")).toBeUndefined()
	})

	it("makes Word's tags for new sources", () => {
		expect(sourceTag({ type: "Book", authors: [{ last: "Smith" }], year: "2020" }, [BOOK])).toBe("Smi20a")
		expect(sourceTag({ type: "Book", authors: [], title: "Ö-zone" }, [])).toBe("Özo")
	})
})

describe("citations and bibliography in a document", () => {
	it("cites a source of the file's list and lists the sources, updated with the fields", async () => {
		const opened = await open(withSources(p("Text")))
		const editor = opened.editor

		caretAtEnd(editor)
		expect(await editor.execute({ type: "citation.insert", tag: "smi20", pages: "4" })).toBe(true)
		expect(await editor.execute({ type: "citation.insert", tag: "Nope" })).toBe(false)
		expect(await editor.execute({ type: "bibliography.insert" })).toBe(true)
		expect(fields(editor.session.state.doc)).toEqual([
			{ code: "CITATION Smi20 \\p 4 \\l 1033", result: "(Smith & Jones, 2020, p. 4)" },
			{
				code: "BIBLIOGRAPHY \\l 1033",
				result: "Acme Institute. (2019). Soil. Earth, 4(2), 10-20.\nSmith, J. P., & Jones, A. (2020). Gardens. London: Green Press."
			}
		])

		const xml = await read(await save(opened), "word/document.xml")

		expect(xml).toContain("CITATION Smi20")
		expect(xml).toContain("(Smith &amp; Jones, 2020, p. 4)")
	})

	it("updates cached results of a file's fields, and keeps those of a list in another style", async () => {
		const field = (code: string, result: string): string =>
			`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>${result}</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`
		const body = `<w:p>${field("CITATION Acm19 \\l 1033", "(old)")}</w:p>`
		const apa = await open(withSources(body))

		expect(await apa.editor.execute({ type: "field.updateAll" })).toBe(true)
		expect(fields(apa.editor.session.state.doc)[0]?.result).toBe("(Acme Institute, 2019)")

		const mla = await open(
			withSources(
				body,
				SOURCES.replace('StyleName="APA"', 'StyleName="MLA"').replace(
					"APASixthEditionOfficeOnline",
					"MLASeventhEditionOfficeOnline"
				)
			)
		)

		expect(await mla.editor.execute({ type: "field.updateAll" })).toBe(true)
		expect(fields(mla.editor.session.state.doc)[0]?.result).toBe("(old)")
	})

	it("formats fields inserted into a document whose list names another style in APA", async () => {
		const opened = await open(
			withSources(
				p("Text"),
				SOURCES.replace('StyleName="APA"', 'StyleName="MLA"').replace(
					"APASixthEditionOfficeOnline",
					"MLASeventhEditionOfficeOnline"
				)
			)
		)
		const editor = opened.editor

		expect((await documentSources(opened.context)).apa).toBe(false)
		caretAtEnd(editor)
		expect(await editor.execute({ type: "citation.insert", tag: "Acm19" })).toBe(true)
		expect(
			await editor.execute({ type: "citation.insert", source: { type: "Book", authors: [{ last: "Brown" }], year: "2001" } })
		).toBe(true)
		expect(await editor.execute({ type: "bibliography.insert" })).toBe(true)
		expect(fields(editor.session.state.doc).map(field => field.result)).toEqual([
			"(Acme Institute, 2019)",
			"(Brown, 2001)",
			"Acme Institute. (2019). Soil. Earth, 4(2), 10-20.\nBrown. (2001).\nSmith, J. P., & Jones, A. (2020). Gardens. London: Green Press."
		])
	})

	it("updates fields inserted into a document whose list names another style as they were inserted", async () => {
		const opened = await open(
			withSources(
				`<w:p>${complexField("CITATION Acm19 \\l 1033", "(old)")}</w:p>${p("Text")}`,
				SOURCES.replace('StyleName="APA"', 'StyleName="MLA"').replace(
					"APASixthEditionOfficeOnline",
					"MLASeventhEditionOfficeOnline"
				)
			)
		)
		const editor = opened.editor

		caretAtEnd(editor)
		expect(await editor.execute({ type: "bibliography.insert" })).toBe(true)
		expect(
			await editor.execute({ type: "citation.insert", source: { type: "Book", authors: [{ last: "Brown" }], year: "2001" } })
		).toBe(true)
		expect(await editor.execute({ type: "field.updateAll" })).toBe(true)

		const results = fields(editor.session.state.doc).map(field => field.result)

		// The file's own field keeps its result; the bibliography lists the source added after it.
		expect(results[0]).toBe("(old)")
		expect(results).toContain(
			"Acme Institute. (2019). Soil. Earth, 4(2), 10-20.\nBrown. (2001).\nSmith, J. P., & Jones, A. (2020). Gardens. London: Green Press."
		)
	})

	it("keeps no new source whose citation could not be inserted", async () => {
		const opened = await open(withSources(p("Text")))
		const editor = opened.editor

		caretAtEnd(editor)

		const refused = vi.spyOn(editor.session, "dispatch").mockReturnValueOnce(false)

		expect(
			await editor.execute({ type: "citation.insert", source: { type: "Book", authors: [{ last: "Brown" }], year: "2001" } })
		).toBe(false)
		refused.mockRestore()
		expect(loadedSources(opened.context)?.list.map(entry => entry.tag)).toEqual(["Smi20", "Acm19"])
		expect(fields(editor.session.state.doc)).toEqual([])
	})

	it("adds a new source to the file's list, kept by every save", async () => {
		const opened = await open(withSources(p("Text")))
		const editor = opened.editor
		const source = { type: "Book", authors: [{ last: "Smith", first: "Eve" }], title: "Trees & Leaves", year: "2020" } as const

		expect(parseDocxEditorCommand({ type: "citation.insert", source })).toBeDefined()
		caretAtEnd(editor)
		expect(await editor.execute({ type: "citation.insert", source })).toBe(true)
		expect(fields(editor.session.state.doc)).toEqual([{ code: "CITATION Smi20a \\l 1033", result: "(Smith, 2020)" }])

		const bytes = await save(opened)
		const item = await read(bytes, "customXml/item1.xml")

		expect(item).toContain("<b:Tag>Smi20</b:Tag>")
		expect(item).toContain(
			"<b:Source><b:Tag>Smi20a</b:Tag><b:SourceType>Book</b:SourceType><b:Author><b:Author><b:NameList><b:Person><b:Last>Smith</b:Last><b:First>Eve</b:First></b:Person></b:NameList></b:Author></b:Author><b:Title>Trees &amp; Leaves</b:Title><b:Year>2020</b:Year></b:Source></b:Sources>"
		)

		const reopened = await open(bytes)

		expect((await documentSources(reopened.context)).list.map(entry => entry.tag)).toEqual(["Smi20", "Acm19", "Smi20a"])
	})

	it("creates the list for a file without one", async () => {
		const opened = await open({ body: p("Text") })
		const editor = opened.editor

		caretAtEnd(editor)
		expect(
			await editor.execute({ type: "citation.insert", source: { type: "Report", authors: [], corporate: "Acme", year: "2021" } })
		).toBe(true)
		expect(fields(editor.session.state.doc)[0]?.result).toBe("(Acme, 2021)")

		const bytes = await save(opened)
		const reopened = await open(bytes)
		const sources = await documentSources(reopened.context)

		expect(sources.apa).toBe(true)
		expect(sources.list).toEqual([{ tag: "Acm21", type: "Report", authors: [], corporate: "Acme", year: "2021" }])
		expect(await read(bytes, "[Content_Types].xml")).toContain("customXmlProperties+xml")
	})

	it("relates a new list to a main part outside word/ by a target worked out from its folder", async () => {
		const files = unzipSync(buildDocx({ body: p("Text") }))
		const moved: Record<string, Uint8Array> = {}

		for (const [name, data] of Object.entries(files)) {
			const text = decoder.decode(data)

			if (name === "word/document.xml") moved["word/main/document.xml"] = data
			else if (name === "word/_rels/document.xml.rels") moved["word/main/_rels/document.xml.rels"] = data
			else if (name === "_rels/.rels")
				moved[name] = strToU8(text.replace('Target="word/document.xml"', 'Target="word/main/document.xml"'))
			else if (name === "[Content_Types].xml")
				moved[name] = strToU8(text.replace('PartName="/word/document.xml"', 'PartName="/word/main/document.xml"'))
			else moved[name] = data
		}

		const opened = await open(zipSync(moved))

		caretAtEnd(opened.editor)
		expect(
			await opened.editor.execute({
				type: "citation.insert",
				source: { type: "Report", authors: [], corporate: "Acme", year: "2021" }
			})
		).toBe(true)

		const bytes = await save(opened)
		const pkg = await OpcPackage.open(bytesSource(bytes))
		const related = (await pkg.relationships("word/main/document.xml")).byType(
			"http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXml"
		)

		expect(related.map(relationship => relationship.partName)).toEqual(["customXml/item1.xml"])
		expect(pkg.has("customXml/item1.xml")).toBe(true)
		expect((await documentSources((await open(bytes)).context)).list.map(entry => entry.tag)).toEqual(["Acm21"])
	})
})

describe("mail merge", () => {
	it("reads delimited recipient lists", () => {
		expect(parseRecipients('First Name;City\r\n"Ada ""A"" L";"London; UK"\r\nAlan;\r\n')).toEqual({
			fields: ["First_Name", "City"],
			records: [
				['Ada "A" L', "London; UK"],
				["Alan", ""]
			]
		})
		expect(parseRecipients("﻿Name\tAge\nBo\t3")).toEqual({ fields: ["Name", "Age"], records: [["Bo", "3"]] })
		expect(parseRecipients("")).toBeUndefined()
		expect(mergeFieldCode("First Name")).toBe(" MERGEFIELD First_Name ")
	})

	it("inserts merge fields and previews the recipients' records", async () => {
		const opened = await open({ body: p("Dear ") })
		const editor = opened.editor
		const doc = (): ProseMirrorNode => editor.session.state.doc

		caretAtEnd(editor)
		expect(editor.execute({ type: "merge.insertField", name: "First Name" })).toBe(true)
		expect(parseDocxEditorCommand({ type: "insert.field", instruction: "MERGEFIELD City" })).toBeUndefined()
		expect(fields(doc())).toEqual([{ code: "MERGEFIELD First_Name", result: "«First_Name»" }])
		expect(editor.canExecute("merge.preview")).toBe(false)

		expect(editor.execute({ type: "merge.recipients", text: "first name,City\nAda,London\nAlan," })).toBe(true)
		expect(editor.execute({ type: "merge.preview", record: 1 })).toBe(true)
		expect(fields(doc())[0]?.result).toBe("Alan")
		expect(editor.execute({ type: "merge.preview", record: 2 })).toBe(false)
		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)
		expect(fields(doc())[0]?.result).toBe("Ada")

		expect(editor.execute({ type: "merge.preview", record: -1 })).toBe(true)
		expect(fields(doc())[0]?.result).toBe("«First_Name»")
		expect(editor.execute({ type: "merge.recipients", text: "" })).toBe(true)
		expect(editor.canExecute("merge.preview")).toBe(false)
	})

	it("shows a file's merge field with its text around a value and its case", async () => {
		const opened = await open({
			body:
				'<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> MERGEFIELD Name \\b "Hi " \\f "!" \\* Upper </w:instrText></w:r>' +
				'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>«Name»</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
		})
		const editor = opened.editor

		expect(editor.execute({ type: "merge.recipients", text: 'Name\nAda\n""' })).toBe(true)
		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)
		expect(fields(editor.session.state.doc)[0]?.result).toBe("Hi ADA!")
		// An empty value shows nothing, its text around it neither.
		expect(editor.execute({ type: "merge.preview", record: 1 })).toBe(true)
		expect(fields(editor.session.state.doc)[0]?.result).toBe("")
		expect(await editor.execute({ type: "field.updateAll" })).toBe(true)
		expect(fields(editor.session.state.doc)[0]?.result).toBe("")
	})

	it("previews outside the undo history and the saved document", async () => {
		const opened = await open({
			body: `<w:p><w:r><w:t xml:space="preserve">Dear </w:t></w:r>${complexField("MERGEFIELD First_Name", "«First_Name»")}</w:p>`
		})
		const editor = opened.editor
		const session = editor.session

		expect(editor.execute({ type: "merge.recipients", text: "First Name\nAda\nAlan" })).toBe(true)
		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)
		expect(fields(session.state.doc)[0]?.result).toBe("Ada")
		expect(undoDepth(session.state)).toBe(0)
		expect(session.isDirty()).toBe(false)
		expect(editor.execute({ type: "merge.preview", record: 1 })).toBe(true)
		expect(undoDepth(session.state)).toBe(0)
		expect(session.isDirty()).toBe(false)

		caretAtEnd(editor)
		session.dispatch(session.state.tr.insertText("!"))
		expect(session.isDirty()).toBe(true)

		const xml = await read(await save(opened), "word/document.xml")

		expect(xml).toContain("«First_Name»")
		expect(xml).not.toContain("Alan")
		expect(xml).toContain("!")
		expect(fields(session.state.doc)[0]?.result).toBe("Alan")
	})

	it("saves a previewed merge field deleted while tracking with its name", async () => {
		const opened = await open({
			body: `<w:p><w:r><w:t xml:space="preserve">Dear </w:t></w:r>${complexField("MERGEFIELD First_Name", "«First_Name»")}</w:p>`
		})
		const editor = opened.editor
		const session = editor.session

		expect(editor.execute({ type: "merge.recipients", text: "First Name\nAda" })).toBe(true)
		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)

		let at = -1

		session.state.doc.descendants((node, pos) => {
			if (node.type === nodes.field) at = pos

			return at < 0
		})
		opened.context.review.tracking = true
		opened.context.identity.author = "Ann"
		session.dispatch(session.state.tr.delete(at, at + 1))

		const deleted = fields(session.state.doc)

		expect(deleted).toEqual([{ code: "MERGEFIELD First_Name", result: "Ada" }])

		const xml = await read(await save(opened), "word/document.xml")

		expect(xml).toContain("w:del ")
		expect(xml).toContain("«First_Name»")
		expect(xml).not.toContain("Ada")

		// Field names shown again: the deleted field's too.
		expect(editor.execute({ type: "merge.preview", record: -1 })).toBe(true)
		expect(fields(session.state.doc)[0]?.result).toBe("«First_Name»")
	})

	it("saves no record value as a tracked update's result before it", async () => {
		const opened = await open({
			body: `<w:p>${complexField("MERGEFIELD First_Name", "«First_Name»")}</w:p>`
		})
		const editor = opened.editor
		const session = editor.session

		expect(editor.execute({ type: "merge.recipients", text: "First Name\nAda\nAlan" })).toBe(true)
		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)

		let at = -1

		session.state.doc.descendants((node, pos) => {
			if (node.type === nodes.field) at = pos

			return at < 0
		})

		// A tracked update whose result before it is another record's value.
		const update = Object.freeze({ ...STAMP, result: "Alan", id: "90" })

		expect(session.dispatch(markInternal(session.state.tr.setNodeAttribute(at, "update", update)))).toBe(true)

		const xml = await read(await save(opened), "word/document.xml")

		expect(xml).not.toContain("Ada")
		expect(xml).not.toContain("Alan")
		expect(xml).toContain("«First_Name»")

		// A tracked update made while a record shows holds the field's name as its result before it.
		const field = session.state.doc.nodeAt(at)
		const made = field === null ? undefined : updated(session, field.type.create({ ...field.attrs, update: null }), "x", STAMP)

		expect(made?.["update"]).toMatchObject({ result: "«First_Name»" })
	})

	it.each([
		["field names shown again", { type: "merge.preview", record: -1 } as const],
		["the list detached", { type: "merge.recipients", text: "" } as const]
	])("saves no record value a field brought back by an undo holds, %s", async (_name, command) => {
		const opened = await open({
			body: `<w:p><w:r><w:t xml:space="preserve">Dear </w:t></w:r>${complexField("MERGEFIELD First_Name", "«First_Name»")}</w:p>`
		})
		const editor = opened.editor
		const session = editor.session

		expect(editor.execute({ type: "merge.recipients", text: "First Name\nAdaZ" })).toBe(true)
		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)

		let at = -1

		session.state.doc.descendants((node, pos) => {
			if (node.type === nodes.field) at = pos

			return at < 0
		})

		const field = session.state.doc.nodeAt(at)

		session.dispatch(session.state.tr.delete(at, at + 1))
		expect(fields(session.state.doc)).toEqual([])
		expect(editor.execute(command)).toBe(true)
		expect(editor.execute({ type: "history.undo" })).toBe(true)
		expect(fields(session.state.doc)).toEqual([{ code: "MERGEFIELD First_Name", result: "AdaZ" }])

		// A field pasted as it was copied while the record showed.
		caretAtEnd(editor)
		if (field !== null) session.dispatch(session.state.tr.replaceSelectionWith(field, false))
		expect(fields(session.state.doc).map(found => found.result)).toEqual(["AdaZ", "AdaZ"])

		const xml = await read(await save(opened), "word/document.xml")

		expect(xml).not.toContain("AdaZ")
		expect(xml?.split("«First_Name»").length).toBe(3)

		// A tracked update of such a field holds the field's name as its result before it.
		const back = session.state.doc.nodeAt(at)
		const made = back === null ? undefined : updated(session, back, "x", STAMP)

		expect(made?.["update"]).toMatchObject({ result: "«First_Name»" })
	})

	it("keeps a document saved while a preview is made during its save", async () => {
		const opened = await open({
			body: `<w:p>${complexField("MERGEFIELD First_Name", "«First_Name»")}</w:p>${p("Text")}`
		})
		const editor = opened.editor
		const session = editor.session

		expect(editor.execute({ type: "merge.recipients", text: "First Name\nAda\nAlan" })).toBe(true)
		caretAtEnd(editor)
		session.dispatch(session.state.tr.insertText("!"))
		expect(session.isDirty()).toBe(true)

		// The save reads the document, a preview is made while it is written, then the save commits.
		const written = session.state.doc

		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)
		expect(editor.execute({ type: "merge.preview", record: 1 })).toBe(true)
		session.markSaved(written)
		expect(session.isDirty()).toBe(false)

		// An edit after the preview stays unsaved.
		session.dispatch(session.state.tr.insertText("?"))

		const edited = session.state.doc

		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)
		session.markSaved(written)
		expect(session.isDirty()).toBe(true)
		session.markSaved(edited)
		expect(session.isDirty()).toBe(false)
	})

	it("previews the merge fields of stories not entered", async () => {
		const opened = await open({
			body: `${p("Body")}<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>`,
			headers: { rIdH: `<w:p>${complexField("MERGEFIELD City", "«City»")}</w:p>` }
		})
		const editor = opened.editor

		expect(editor.execute({ type: "merge.recipients", text: "City\nLondon" })).toBe(true)
		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)

		const header = editor.sessions.find(session => session.story.story.kind === "header")

		expect(header === undefined ? undefined : fields(header.state.doc)).toEqual([{ code: "MERGEFIELD City", result: "London" }])
		expect(header?.isDirty()).toBe(false)
	})

	it("previews the merge fields of text boxes not entered, in the body, a header and another box", async () => {
		const field = complexField("MERGEFIELD City", "«City»")
		const content = (inner: string): string => `<w:txbxContent>${inner}</w:txbxContent>`
		const shape = (id: number, inner: string): string =>
			'<w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
			'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
			`<wp:extent cx="2743200" cy="457200"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapSquare wrapText="bothSides"/><wp:docPr id="${String(id)}" name="Text Box"/><wp:cNvGraphicFramePr/>` +
			'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>' +
			'<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2743200" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>' +
			`<wps:txbx>${content(inner)}</wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>`
		const box = (id: number, inner: string): string =>
			`<w:r><mc:AlternateContent><mc:Choice Requires="wps">${shape(id, inner)}</mc:Choice><mc:Fallback><w:pict><v:shape id="tb${String(id)}" type="#_x0000_t202" style="position:absolute;width:216pt;height:36pt">` +
			`<v:textbox>${content(inner)}</v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>`
		const opened = await open({
			body:
				`<w:p>${box(7, `<w:p>${field}</w:p>`)}${box(8, p("No field"))}${field}</w:p>` +
				'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
			headers: { rIdH: `<w:p>${box(9, `<w:p>${field}</w:p>`)}</w:p>` }
		})
		const editor = opened.editor
		const shown = (): Record<string, string[]> => {
			const out: Record<string, string[]> = {}

			for (const session of editor.sessions) {
				const { kind, index } = session.story.story

				out[`${kind} ${String(index)}`] = fields(session.state.doc).map(({ result }) => result)
			}

			return out
		}
		const stories = opened.context.model.stories
		const boxes = stories.filter(story => story.kind === "textbox")
		const name = (story: { readonly kind: string; readonly index: number } | undefined): string =>
			`${story?.kind ?? ""} ${String(story?.index ?? -1)}`
		const all = (result: string): Record<string, string[]> => ({
			[name(stories.find(story => story.kind === "body"))]: [result],
			// Its box's session is made with its own.
			[name(stories.find(story => story.kind === "header"))]: [],
			[name(boxes[0])]: [result],
			[name(boxes[2])]: [result]
		})

		expect(boxes).toHaveLength(3)
		expect(editor.execute({ type: "merge.recipients", text: "City\nLondon" })).toBe(true)
		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)
		expect(shown()).toEqual(all("London"))
		expect(editor.sessions.some(session => session.isDirty())).toBe(false)

		await settleAll(editor)
		expect(editor.page(0)?.sourceTexts.filter(value => value.includes("City"))).toEqual([])

		const bytes = await save(opened)

		expect(await read(bytes, "word/document.xml")).not.toContain("London")

		expect(editor.execute({ type: "merge.preview", record: -1 })).toBe(true)
		expect(shown()).toEqual(all("«City»"))
	})

	it("takes a merge field name with combining marks, but not one starting with one", () => {
		for (const name of ["ชื่อ", "पहला नाम"]) expect(insertableMergeField(name, undefined), name).toBe(true)

		expect(insertableMergeField("\u0301name", undefined)).toBe(false)
	})

	it("inserts merge fields for headings outside Word's own names", async () => {
		const opened = await open({ body: p("To ") })
		const editor = opened.editor

		caretAtEnd(editor)
		expect(editor.execute({ type: "merge.insertField", name: "1st Name" })).toBe(false)
		expect(editor.execute({ type: "merge.recipients", text: "E-mail,1st Name\na@b.c,Ada" })).toBe(true)
		expect(editor.execute({ type: "merge.insertField", name: "E-mail" })).toBe(true)
		expect(editor.execute({ type: "merge.insertField", name: "1st_Name" })).toBe(true)
		expect(editor.execute({ type: "merge.preview", record: 0 })).toBe(true)
		expect(fields(editor.session.state.doc)).toEqual([
			{ code: "MERGEFIELD E-mail", result: "a@b.c" },
			{ code: "MERGEFIELD 1st_Name", result: "Ada" }
		])
	})

	it("parses MERGEFIELD switches that take text", () => {
		expect(parseFieldCode(' MERGEFIELD Name \\b "Dear " \\* MERGEFORMAT ').args).toEqual(["Name"])
	})
})
