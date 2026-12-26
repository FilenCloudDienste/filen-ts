import { unzipSync } from "fflate"
import { NodeSelection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { joinBytes } from "@filen/office/core/opc"
import { encodeUtf8 } from "@filen/office/core/xml"
import { freshSlice } from "@filen/office/core/docx/edit"
import { saveDocx, serializeDocx, verifyDocxParts, type DocxChanges } from "@filen/office/core/docx/write"
import { sourceCopies } from "../core/docx/edit/session"
import { docxNotes } from "../core/docx/stories/notes"
import { buildDocx, p, type ExtraPart } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// A copied header or note gets a copy of the chart it holds: a relationship of the chart to a part the package
// never held (a workbook taken out of it) is no fault of the save writing the copy.

const decoder = new TextDecoder()
const TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const RELS = "word/charts/_rels/chart2.xml.rels"
const CHART =
	'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="1828800" cy="914400"/><wp:docPr id="6" name="Chart 1"/>' +
	'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic>' +
	"</wp:inline></w:drawing></w:r>"
const relationship = (id: string, type: string, target: string): string =>
	`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="${id}" Type="${TYPE}/${type}" Target="${target}"/></Relationships>`

// The chart of story part `story`, its workbook at `workbook` (the package holds kept.xlsx alone).
function parts(story: string, workbook: string): readonly ExtraPart[] {
	return [
		{ name: `word/_rels/${story}.xml.rels`, data: relationship("rIdChart", "chart", "charts/chart1.xml") },
		{
			name: "word/charts/chart1.xml",
			contentType: "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
			data:
				`<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${TYPE}">` +
				'<c:chart><c:plotArea><c:layout/></c:plotArea></c:chart><c:externalData r:id="rIdData"/></c:chartSpace>'
		},
		{ name: "word/charts/_rels/chart1.xml.rels", data: relationship("rIdData", "package", `../embeddings/${workbook}`) },
		{
			name: "word/embeddings/kept.xlsx",
			contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			data: new Uint8Array([0x50, 0x4b, 5, 6])
		}
	]
}

type Opened = Awaited<ReturnType<typeof pagedEditor>>

// The second section's header made a copy of the first's.
async function copiedHeader(workbook: string): Promise<Opened> {
	const section = (references: string): string => `<w:sectPr>${references}<w:pgSz w:w="12240" w:h="15840"/></w:sectPr>`
	const opened = await pagedEditor(
		buildDocx({
			body:
				`<w:p><w:pPr>${section('<w:headerReference w:type="default" r:id="rIdH"/>')}</w:pPr><w:r><w:t>First</w:t></w:r></w:p>` +
				p("Second") +
				section(""),
			headers: { rIdH: `<w:p>${CHART}</w:p>` },
			parts: parts("header1", workbook)
		})
	)
	const { editor } = opened
	const { state } = editor.session

	editor.session.dispatch(state.tr.setSelection(TextSelection.create(state.doc, state.doc.content.size - 1)))
	expect(await editor.execute({ type: "header.edit" })).toBe(true)
	expect(await editor.execute({ type: "header.linkToPrevious" })).toBe(true)
	await settleAll(editor)

	return opened
}

// A footnote made a copy of another by pasting its reference.
async function copiedNote(workbook: string): Promise<Opened> {
	const opened = await pagedEditor(
		buildDocx({
			body: `<w:p><w:r><w:t>One</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>${p("Two")}<w:sectPr/>`,
			footnotes: `<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r>${CHART}</w:p></w:footnote>`,
			parts: parts("footnotes", workbook)
		})
	)
	const { editor, context } = opened
	const body = editor.body.session
	const { doc, tr } = body.state
	const at = doc.content.size - 1
	const index = body.story.part.index

	tr.replaceRange(at, at, freshSlice(doc.slice(1, doc.child(0).nodeSize - 1), sourceCopies(context), index, index, true))
	expect(docxNotes(editor).pasted(tr.setMeta("uiEvent", "paste"))).toBe(true)
	expect(body.dispatch(tr)).toBe(true)
	await settleAll(editor)

	return opened
}

describe("docx: a copied chart's missing workbook", () => {
	it.each([
		["header", copiedHeader],
		["footnote", copiedNote]
	])("saves a copy of a %s holding the chart", async (_story, copied) => {
		const { editor, pkg, context } = await copied("gone.xlsx")
		const { bytes } = await saveDocx({ pkg, context, sessions: editor.sessions })
		const files = unzipSync(bytes ?? new Uint8Array())

		expect(files["word/charts/chart2.xml"]).toEqual(files["word/charts/chart1.xml"])
		expect(decoder.decode(files[RELS])).toContain('Id="rIdData"')
		expect(decoder.decode(files[RELS])).toContain('Target="../embeddings/gone.xlsx"')
		editor.dispose()
	})

	// Gate 2 alone on the save of a copied header, `alter` applied to what it adds.
	async function checked(workbook: string, alter: (name: string, text: string) => string): Promise<void> {
		const { editor, pkg, context } = await copiedHeader(workbook)
		const changes: DocxChanges = await serializeDocx({ pkg, context, sessions: editor.sessions })
		const add = await Promise.all(
			changes.add.map(async change => {
				if (!change.name.startsWith("word/charts/")) return change

				return { ...change, bytes: encodeUtf8(alter(change.name, decoder.decode(await joinBytes(change.bytes)))) }
			})
		)

		editor.dispose()
		await verifyDocxParts({ original: pkg, context, changes: { ...changes, add }, checks: [] })
	}

	it("refuses one to another missing part, under another id, or of a changed chart", async () => {
		const refused = { reason: "relationship", message: `${RELS}: rIdData points at a missing part` }
		const rels =
			(from: string, to: string) =>
			(name: string, text: string): string =>
				name === RELS ? text.replace(from, to) : text

		await expect(checked("gone.xlsx", (_name, text) => text)).resolves.toBeUndefined()
		await expect(checked("gone.xlsx", rels("gone.xlsx", "other.xlsx"))).rejects.toMatchObject(refused)
		await expect(checked("gone.xlsx", rels("rIdData", "rIdOther"))).rejects.toMatchObject({
			...refused,
			message: `${RELS}: rIdOther points at a missing part`
		})
		await expect(
			checked("gone.xlsx", (name, text) => (name === RELS ? text : text.replace("<c:layout/>", "<c:LAYOUT/>")))
		).rejects.toMatchObject(refused)
	})
})

// A note converted takes its picture along: the relationship to it goes into the other notes part, under an id of
// that part's own.
describe("docx: a converted note's missing picture", () => {
	const PICTURE =
		'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="914400" cy="914400"/><wp:docPr id="6" name="Picture 1"/>' +
		'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>' +
		'<pic:nvPicPr><pic:cNvPr id="6" name="Picture 1"/><pic:cNvPicPr/></pic:nvPicPr>' +
		'<pic:blipFill><a:blip r:embed="rIdImage"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
		'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
		"</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"
	const MISSING = relationship("rIdImage", "image", "media/gone.png")

	// The file's footnote and its picture made an endnote, `other` the note of the endnotes part it may have.
	async function converted(other: boolean): Promise<Opened> {
		const opened = await pagedEditor(
			buildDocx({
				body:
					'<w:p><w:r><w:t>One</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
					`<w:p><w:r><w:t>Two</w:t></w:r>${other ? '<w:r><w:endnoteReference w:id="1"/></w:r>' : ""}</w:p><w:sectPr/>`,
				footnotes: `<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r>${PICTURE}</w:p></w:footnote>`,
				...(other
					? { endnotes: '<w:endnote w:id="1"><w:p><w:r><w:endnoteRef/></w:r><w:r><w:t>End</w:t></w:r></w:p></w:endnote>' }
					: {}),
				parts: [{ name: "word/_rels/footnotes.xml.rels", data: MISSING }]
			})
		)

		expect(await opened.editor.execute({ type: "note.convertAll", to: "endnote" })).toBe(true)
		await settleAll(opened.editor)

		return opened
	}

	it.each([
		["with an endnotes part", true],
		["without one", false]
	])("saves the note in a file %s", async (_file, other) => {
		const { editor, pkg, context } = await converted(other)
		const { bytes } = await saveDocx({ pkg, context, sessions: editor.sessions })
		const files = unzipSync(bytes ?? new Uint8Array())
		const id = /Id="([^"]+)"[^>]*Target="media\/gone\.png"/.exec(decoder.decode(files["word/_rels/endnotes.xml.rels"]))?.[1]

		expect(id).toBeDefined()
		expect(decoder.decode(files["word/endnotes.xml"])).toContain(`r:embed="${id ?? ""}"`)
		editor.dispose()
	})

	// The new part starts without the relationships of the one the note came from, whose ids its own need not pass.
	it.each(["note.convert", "note.convertAll"] as const)("saves a note with a link made an endnote of a new part (%s)", async type => {
		const link = '<w:hyperlink r:id="rId100"><w:r><w:t>link</w:t></w:r></w:hyperlink>'
		const { editor, pkg, context } = await pagedEditor(
			buildDocx({
				body: '<w:p><w:r><w:t>One</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p><w:sectPr/>',
				footnotes: `<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r>${link}</w:p></w:footnote>`,
				parts: [
					{
						name: "word/_rels/footnotes.xml.rels",
						data: relationship("rId100", "hyperlink", "https://example.com/").replace("/></", ' TargetMode="External"/></')
					}
				]
			})
		)

		editor.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 4)))
		expect(await editor.execute(type === "note.convert" ? { type } : { type, to: "endnote" })).toBe(true)
		await settleAll(editor)

		const { bytes } = await saveDocx({ pkg, context, sessions: editor.sessions })
		const files = unzipSync(bytes ?? new Uint8Array())
		const id = /Id="([^"]+)"[^>]*Target="https:\/\/example\.com\/"/u.exec(decoder.decode(files["word/_rels/endnotes.xml.rels"]))?.[1]

		expect(id).toBeDefined()
		expect(decoder.decode(files["word/endnotes.xml"])).toContain(`<w:hyperlink r:id="${id ?? ""}"`)
		editor.dispose()
	})

	it.each([
		["with an endnotes part", true],
		["without one", false]
	])("refuses one to another missing part or of another type in a file %s", async (_file, other) => {
		const { editor, pkg, context } = await converted(other)
		const changes = await serializeDocx({ pkg, context, sessions: editor.sessions })
		const checked = async (from: string, to: string): Promise<void> => {
			const altered = async (list: DocxChanges["add"]): Promise<DocxChanges["add"]> =>
				Promise.all(
					list.map(async change =>
						change.name === "word/_rels/endnotes.xml.rels"
							? { ...change, bytes: encodeUtf8(decoder.decode(await joinBytes(change.bytes)).replace(from, to)) }
							: change
					)
				)

			await verifyDocxParts({
				original: pkg,
				context,
				changes: { ...changes, replace: await altered(changes.replace), add: await altered(changes.add) },
				checks: []
			})
		}
		const refused = { reason: "relationship", message: expect.stringContaining("points at a missing part") as unknown }

		await expect(checked("", "")).resolves.toBeUndefined()
		await expect(checked("gone.png", "other.png")).rejects.toMatchObject(refused)
		await expect(checked("/image", "/audio")).rejects.toMatchObject(refused)
		editor.dispose()
	})
})
