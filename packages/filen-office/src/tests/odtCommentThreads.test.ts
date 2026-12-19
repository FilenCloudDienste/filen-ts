import { describe, expect, it } from "vitest"
import { ZipArchive, bytesSource } from "@filen/office/core/opc"
import { decodeUtf8, encodeUtf8 } from "@filen/office/core/xml"
import { docxComments } from "../core/docx/review/comments"
import { OdtWriteRefusal } from "../core/odt/write/emit"
import { odtBytes, partText, translated } from "./odtFixtures"
import { editOdt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"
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
