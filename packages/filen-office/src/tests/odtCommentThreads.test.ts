import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { ZipArchive, bytesSource } from "@filen/office/core/opc"
import { decodeUtf8, encodeUtf8 } from "@filen/office/core/xml"
import { splitParagraph } from "../core/docx/paged/index"
import { docxComments } from "../core/docx/review/comments"
import { OdtWriteRefusal } from "../core/odt/write/emit"
import { odtBytes, partText, translated } from "./odtFixtures"
import { editOdt, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"
import { buildZip } from "./zipBuilder"

// LibreOffice threads replies with loext:parent-name (the office:name of the annotation answered) and records a
// resolved comment with loext:resolved. Both are read into commentsExtended, and written back from it.

const annotation = (name: string, text: string, extra = ""): string =>
	`<office:annotation office:name="${name}"${extra}><dc:creator>Ann Lee</dc:creator><dc:date>2024-03-01T10:00:00</dc:date><text:p>${text}</text:p></office:annotation>`

// A thread on "commented" (a question and its answer), a resolved comment on "done", and a plain comment.
const THREADED = odtBytes({
	body:
		`<text:p>Some ${annotation("__Annotation__1", "Question")}${annotation("__Annotation__2", "Answer", ' loext:parent-name="__Annotation__1" loext:resolved="false"')}commented<office:annotation-end office:name="__Annotation__1"/><office:annotation-end office:name="__Annotation__2"/> words</text:p>` +
		`<text:p>Text ${annotation("__Annotation__3", "Settled", ' loext:resolved="true"')}done<office:annotation-end office:name="__Annotation__3"/> here</text:p>` +
		"<text:p>More <office:annotation><dc:creator>Bo</dc:creator><text:p>Plain</text:p></office:annotation>text</text:p>" +
		"<text:p>Last paragraph</text:p>"
})

const PLAIN = odtBytes({
	body:
		`<text:p>Some ${annotation("__Annotation__1", "Question")}commented<office:annotation-end office:name="__Annotation__1"/> words</text:p>` +
		"<text:p>More <office:annotation><dc:creator>Bo</dc:creator><text:p>Point</text:p></office:annotation>text</text:p>" +
		"<text:p>Last paragraph</text:p>"
})

interface Read {
	readonly text: string
	readonly parent: string | undefined
	readonly done: boolean
}

function threads(editing: OdtEditing): Read[] {
	const store = docxComments(editing.editor)
	const texts = new Map(
		store
			.threads()
			.flatMap(thread => [thread.comment, ...thread.replies])
			.map(comment => [comment.id, comment.text])
	)

	return editing.opened.context.model.comments.map(comment => ({
		text: texts.get(comment.id) ?? "",
		parent: comment.parentId === undefined ? undefined : texts.get(comment.parentId),
		done: comment.done
	}))
}

function idOf(editing: OdtEditing, text: string): string {
	const found = docxComments(editing.editor)
		.threads()
		.flatMap(thread => [thread.comment, ...thread.replies])
		.find(comment => comment.text === text)

	if (found === undefined) throw new Error(`no comment ${text}`)

	return found.id
}

async function reopened(bytes: Uint8Array): Promise<Read[]> {
	return threads(await editOdt(bytes))
}

describe("ODT comment threads and resolved comments", () => {
	it("reads LibreOffice's replies and resolved state into commentsExtended", async () => {
		const translation = await translated({
			body:
				`<text:p>Some ${annotation("a1", "Question")}${annotation("a2", "Answer", ' loext:parent-name="a1"')}${annotation("a3", "Again", ' loext:parent-name="a2"')}x<office:annotation-end office:name="a1"/></text:p>` +
				`<text:p>${annotation("a4", "Settled", ' loext:resolved="true"')}y<office:annotation-end office:name="a4"/>${annotation("a5", "Orphan", ' loext:parent-name="missing"')}</text:p>`
		})
		const extended = partText(translation, "word/commentsExtended.xml")

		// A reply to a reply answers the thread's first comment, as Word threads them.
		expect(extended).toContain('<w15:commentEx w15:paraId="00000002" w15:paraIdParent="00000001" w15:done="0"/>')
		expect(extended).toContain('<w15:commentEx w15:paraId="00000003" w15:paraIdParent="00000001" w15:done="0"/>')
		expect(extended).toContain('<w15:commentEx w15:paraId="00000004" w15:done="1"/>')
		expect(extended).toContain('<w15:commentEx w15:paraId="00000005" w15:done="0"/>')
		expect(partText(translation, "word/comments.xml")).toContain('<w:p w14:paraId="00000001">')
		expect(partText(translation, "[Content_Types].xml")).toContain("/word/commentsExtended.xml")
		expect(partText(translation, "word/_rels/document.xml.rels")).toContain('Target="commentsExtended.xml"')
	})

	it("adds no commentsExtended where nothing is threaded or resolved", async () => {
		const translation = await translated({
			body: `<text:p>${annotation("a1", "Note")}x<office:annotation-end office:name="a1"/></text:p>`
		})

		expect(translation.parts.has("word/commentsExtended.xml")).toBe(false)
	})

	it("opens a thread and a resolved comment as such", async () => {
		expect(await reopened(THREADED)).toEqual([
			{ text: "Question", parent: undefined, done: false },
			{ text: "Answer", parent: "Question", done: false },
			{ text: "Settled", parent: undefined, done: true },
			{ text: "Plain", parent: undefined, done: false }
		])
	})

	it("keeps threads and states through a save that edits other text", async () => {
		const editing = await editOdt(THREADED)
		const session = editing.session

		session.dispatch(session.state.tr.insertText("New ", session.state.doc.content.size - 10))

		const written = await saveOdt(editing)

		expect(await reopened(written.bytes)).toEqual(await reopened(THREADED))
		expect(await zipPartText(written.bytes)).toContain('loext:parent-name="__Annotation__1"')
	})

	it("writes a reply to a named comment, answering it by name", async () => {
		const editing = await editOdt(PLAIN)

		expect(await editing.editor.execute({ type: "comment.reply", id: idOf(editing, "Question"), text: "An answer" })).toBe(true)

		const written = await saveOdt(editing)
		const content = await zipPartText(written.bytes)

		expect(content).toMatch(/<office:annotation [^>]*loext:parent-name="__Annotation__1"/u)
		expect(await reopened(written.bytes)).toEqual([
			{ text: "Question", parent: undefined, done: false },
			{ text: "An answer", parent: "Question", done: false },
			{ text: "Point", parent: undefined, done: false }
		])
		expect((await editOdt(written.bytes)).locked).toBe(0)
	})

	it("names a point comment a reply answers, its end right after it", async () => {
		const editing = await editOdt(PLAIN)

		expect(await editing.editor.execute({ type: "comment.reply", id: idOf(editing, "Point"), text: "To the point" })).toBe(true)

		const written = await saveOdt(editing)
		const content = await zipPartText(written.bytes)
		const name = /<office:annotation office:name="([^"]+)"><dc:creator>Bo<\/dc:creator>/u.exec(content)?.[1]

		expect(name).toBeDefined()
		expect(content).toContain(`</office:annotation><office:annotation-end office:name="${name ?? ""}"/>`)
		expect(content).toContain(`loext:parent-name="${name ?? ""}"`)
		expect(await reopened(written.bytes)).toEqual([
			{ text: "Question", parent: undefined, done: false },
			{ text: "Point", parent: undefined, done: false },
			{ text: "To the point", parent: "Point", done: false }
		])
	})

	it("writes resolving and reopening a comment", async () => {
		const editing = await editOdt(PLAIN)

		expect(await editing.editor.execute({ type: "comment.resolve", id: idOf(editing, "Question") })).toBe(true)

		const resolved = await saveOdt(editing)

		expect(await zipPartText(resolved.bytes)).toMatch(/<office:annotation office:name="__Annotation__1" loext:resolved="true"/u)
		expect((await reopened(resolved.bytes))[0]).toEqual({ text: "Question", parent: undefined, done: true })

		const again = await editOdt(resolved.bytes)

		expect(await again.editor.execute({ type: "comment.reopen", id: idOf(again, "Question") })).toBe(true)

		const reopenedBytes = (await saveOdt(again)).bytes

		expect(await zipPartText(reopenedBytes)).not.toContain("loext:resolved")
		expect((await reopened(reopenedBytes))[0]).toEqual({ text: "Question", parent: undefined, done: false })
	})

	it("keeps a reply's thread when the comment it answers is written anew", async () => {
		const editing = await editOdt(THREADED)

		expect(await editing.editor.execute({ type: "comment.edit", id: idOf(editing, "Question"), text: "Question, reworded" })).toBe(true)

		const written = await saveOdt(editing)

		expect((await reopened(written.bytes)).slice(0, 2)).toEqual([
			{ text: "Question, reworded", parent: undefined, done: false },
			{ text: "Answer", parent: "Question, reworded", done: false }
		])
	})

	describe("a named comment with no end, which marks a point", () => {
		const ODT = {
			automatic: '<style:style style:name="Last" style:family="table"><style:table-properties fo:break-after="page"/></style:style>',
			body:
				`<text:p>First</text:p><text:p>b${annotation("__Annotation__7", "Point")} bbb</text:p>` +
				'<table:table table:style-name="Last"><table:table-column/><table:table-row><table:table-cell><text:p>Cell</text:p></table:table-cell></table:table-row></table:table>'
		}
		const at = (e: OdtEditing, from: number, to = from): void => {
			const start = paragraphAt(e, 1) + 1

			e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, start + from, start + to)))
		}

		it("is read as one", async () => {
			expect(partText(await translated(ODT), "word/document.xml")).toMatch(
				/>b<\/w:t><\/w:r><w:commentRangeStart w:id="0"\/><w:commentRangeEnd w:id="0"\/><w:r><w:commentReference w:id="0"\/>/u
			)
		})

		it.each([
			["typing in another paragraph", (e: OdtEditing) => e.session.dispatch(e.session.state.tr.insertText("X", 3)), 1],
			["typing", (e: OdtEditing) => e.session.dispatch(e.session.state.tr.insertText("X", paragraphAt(e, 1) + 7)), 1],
			[
				"bold",
				(e: OdtEditing) => {
					at(e, 0, 7)

					return e.editor.execute({ type: "format.bold" })
				},
				1
			],
			[
				"an alignment",
				(e: OdtEditing) => {
					at(e, 0)

					return e.editor.execute({ type: "align.center" })
				},
				1
			],
			[
				"a split",
				(e: OdtEditing) => {
					at(e, 6)

					const split = splitParagraph(e.session.state, e.session.formats)

					return split !== null && e.session.dispatch(split)
				},
				1
			],
			["a join", (e: OdtEditing) => e.session.dispatch(e.session.state.tr.join(paragraphAt(e, 1))), 1],
			[
				"its paragraph gone",
				(e: OdtEditing) => {
					const pos = paragraphAt(e, 1)

					return e.session.dispatch(e.session.state.tr.delete(pos, pos + (e.session.state.doc.nodeAt(pos)?.nodeSize ?? 0)))
				},
				0
			]
		])("saves %s", async (_name, edit, comments) => {
			const editing = await editOdt(odtBytes(ODT))

			expect(await edit(editing)).toBe(true)

			const { bytes } = await saveOdt(editing)

			expect((await reopened(bytes)).map(comment => comment.text)).toEqual(comments === 0 ? [] : ["Point"])
		})

		it("is answered by its name", async () => {
			const editing = await editOdt(odtBytes(ODT))

			expect(await editing.editor.execute({ type: "comment.reply", id: idOf(editing, "Point"), text: "Answer" })).toBe(true)

			const { bytes } = await saveOdt(editing)

			expect(await zipPartText(bytes)).toContain('loext:parent-name="__Annotation__7"')
			expect(await reopened(bytes)).toEqual([
				{ text: "Point", parent: undefined, done: false },
				{ text: "Answer", parent: "Point", done: false }
			])
		})
	})

	// A reply to a reply reads as one to the thread's first, so no reply names the comment between them.
	it("keeps the name of a comment written anew that a reply elsewhere answers", async () => {
		const editing = await editOdt(
			odtBytes({
				body:
					`<text:p>a${annotation("n1", "First")} aaa</text:p>` +
					`<text:p>b${annotation("n2", "Second", ' loext:parent-name="n1"')} bbb</text:p>` +
					`<text:p>c${annotation("n3", "Third", ' loext:parent-name="n2"')} ccc</text:p>`
			})
		)

		expect(await editing.editor.execute({ type: "comment.edit", id: idOf(editing, "Second"), text: "Changed" })).toBe(true)

		const { bytes } = await saveOdt(editing)
		const content = await zipPartText(bytes)

		expect(content).toContain('office:name="n3" loext:parent-name="n2"')
		expect([...content.matchAll(/<office:annotation office:name="([^"]*)"/gu)].map(match => match[1])).toEqual(["n1", "n2", "n3"])
		expect(await reopened(bytes)).toEqual([
			{ text: "First", parent: undefined, done: false },
			{ text: "Changed", parent: "First", done: false },
			{ text: "Third", parent: "First", done: false }
		])
	})

	it("ends ranges far from their start, past what is read at once, and none without an end", async () => {
		const filler = `<text:p>${"words and more ".repeat(60)}</text:p>`
		// Each end at another place among the chunks the content is read in.
		const ends = Array.from(
			{ length: 400 },
			(_unused, k) => `<text:p>${"x".repeat(k)}<office:annotation-end office:name='n&amp;${String(k)}'/></text:p>`
		)
		const translation = await translated({
			body:
				Array.from({ length: 400 }, (_unused, k) => `<text:p>${annotation(`n&amp;${String(k)}`, "Range")}s</text:p>`).join("") +
				`<text:p>${annotation("none", "Point")}p</text:p>` +
				filler.repeat(700) +
				ends.join(filler)
		})
		const xml = partText(translation, "word/document.xml")

		expect(xml.length).toBeGreaterThan(1_000_000)
		expect(xml.match(/<w:commentRangeEnd /gu)).toHaveLength(401)
		expect([...xml.matchAll(/<w:commentRangeStart w:id="(\d+)"\/><w:commentRangeEnd /gu)].map(match => match[1])).toEqual(["400"])
		expect(xml.indexOf('<w:commentRangeEnd w:id="0"/>')).toBeGreaterThan(xml.indexOf("words and more"))
	})

	it("refuses a reply in an ODF 1.1 document, whose annotations have no names", async () => {
		const bytes = odtBytes({
			body: "<text:p>More <office:annotation><dc:creator>Bo</dc:creator><text:p>Point</text:p></office:annotation>text</text:p><text:p>Last</text:p>"
		})
		const archive = await ZipArchive.open(bytesSource(bytes))
		const entries = []

		for (const entry of archive.entries) {
			const data = await archive.read(entry)

			entries.push({
				name: entry.name,
				data: entry.name.endsWith(".xml")
					? encodeUtf8(decodeUtf8(data).replace(/ (office|manifest):version="1\.3"/gu, ' $1:version="1.1"'))
					: data,
				method: entry.method === 0 ? (0 as const) : (8 as const)
			})
		}

		const editing = await editOdt(buildZip(entries))

		expect(await editing.editor.execute({ type: "comment.reply", id: idOf(editing, "Point"), text: "Answer" })).toBe(true)

		const refusal = await saveOdt(editing).catch((error: unknown) => error)

		expect(refusal).toBeInstanceOf(OdtWriteRefusal)
		expect((refusal as OdtWriteRefusal).message).toContain("ODF 1.0 and 1.1 annotations have no names")
	})
})
