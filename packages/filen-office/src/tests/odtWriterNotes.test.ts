import { describe, expect, it } from "vitest"
import { TextSelection } from "prosemirror-state"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8, encodeUtf8 } from "@filen/office/core/xml"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { splitParagraph } from "../core/docx/paged/index"
import { translateOdt } from "../core/odt/index"
import { writeOdt } from "../core/odt/write/writer"
import { odtBytes, partText, type OdtParts } from "./odtFixtures"
import { editOdt, enterStory, odtEditsOf, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Notes an edit makes in an ODF text document: written as text:note (Part 3 §6.3) holding the note's own text, without
// the number or mark and the space the editor and the translation begin a note with.

const TWO = "<text:p>Alpha beta</text:p><text:p>Second</text:p>"
const INSERTS = [
	["footnote", "note.insertFootnote"],
	["endnote", "note.insertEndnote"]
] as const

function note(kind: string, body: string, label = ""): string {
	return `<text:note text:id="n1" text:note-class="${kind}"><text:note-citation${label === "" ? "" : ` text:label="${label}"`}>${label === "" ? "1" : label}</text:note-citation><text:note-body><text:p>${body}</text:p></text:note-body></text:note>`
}

function document(body: string, extra: Partial<OdtParts> = {}): Uint8Array {
	return odtBytes({ styles: '<style:style style:name="Standard" style:family="paragraph"/>', body, ...extra })
}

async function open(body: string, at = 5, extra: Partial<OdtParts> = {}): Promise<OdtEditing> {
	const editing = await editOdt(document(body, extra))
	const { session } = editing

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, paragraphAt(editing, 0) + 1 + at)))

	return editing
}

async function run(editing: OdtEditing, command: DocxEditorCommand, text = ""): Promise<void> {
	expect(await editing.editor.execute(command)).toBe(true)

	const { session } = editing.editor

	if (text !== "") expect(session.dispatch(session.state.tr.insertText(text))).toBe(true)
}

// The caret (or a selection) at `from` of the story being edited, then text typed there.
function typeAt(editing: OdtEditing, from: number, to: number, text: string): void {
	const { session } = editing.editor

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
	expect(session.dispatch(session.state.tr.insertText(text))).toBe(true)
}

// The end of the first paragraph of the story being edited.
function endOfFirst(editing: OdtEditing): number {
	return (editing.editor.session.state.doc.firstChild?.nodeSize ?? 0) - 1
}

// Saves: the notes in content.xml, and each note's text as the translation reads it back.
async function saved(editing: OdtEditing): Promise<{ readonly content: string; readonly notes: string[]; readonly texts: string[] }> {
	const { bytes } = await saveOdt(editing)
	const content = await zipPartText(bytes)
	const read = await translateOdt(bytesSource(bytes))

	if (!read.ok) throw new Error(read.message)

	const texts = ["footnote", "endnote"].flatMap(kind => {
		const part = read.translation.parts.get(`word/${kind}s.xml`)
		const xml = part === undefined ? "" : decodeUtf8(part as Uint8Array)

		return [...xml.matchAll(new RegExp(`<w:${kind} w:id="\\d+">([\\s\\S]*?)</w:${kind}>`, "gu"))].map(match =>
			[...(match[1] ?? "").matchAll(/<w:(?:foot|end)noteRef\/>|<w:t(?: [^>]*)?>([^<]*)<\/w:t>/gu)]
				.map(part => part[1] ?? "#")
				.join("")
		)
	})

	return { content, notes: content.match(/<text:note [\s\S]*?<\/text:note>/gu) ?? [], texts }
}

function bodies(notes: readonly string[]): string[] {
	return notes.map(item =>
		(/<text:note-body>([\s\S]*)<\/text:note-body>/u.exec(item)?.[1] ?? "").replace(/<text:p( [^>]*?)?(\/?)>/u, "<text:p$2>")
	)
}

describe("ODT writer notes", () => {
	it.each(INSERTS)("saves a new %s with its text alone, one space after its number", async (kind, type) => {
		for (const [text, body] of [
			["", "<text:p/>"],
			["Note text", "<text:p>Note text</text:p>"],
			// A space of the note's own is kept.
			[" indented", "<text:p><text:s/>indented</text:p>"]
		] as const) {
			const editing = await open(TWO)

			await run(editing, { type }, text)

			const { content, notes, texts } = await saved(editing)

			expect(notes).toHaveLength(1)
			expect(notes[0]).toContain(`text:note-class="${kind}"`)
			expect(bodies(notes)).toEqual([body])
			expect(texts).toEqual([`# ${text}`])
			expect(content).toMatch(/Alpha<text:note [\s\S]*<\/text:note> beta/u)
		}
	})

	it("saves a note beside one the document has, that one as it is", async () => {
		const editing = await open(`<text:p>Alpha beta${note("footnote", "old")}</text:p>`)

		await run(editing, { type: "note.insertFootnote" }, "new")

		const { content, texts } = await saved(editing)

		expect(content).toContain(note("footnote", "old"))
		expect(texts).toEqual(["# new", "# old"])
	})

	it("saves a note whose number and space the edit took out: the text is what a file holds", async () => {
		for (const from of [0, 1]) {
			const editing = await open(`<text:p>Alpha${note("footnote", "old")} beta</text:p>`)

			await run(editing, { type: "note.goto" })

			const { session } = editing.editor

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1 + from, 1 + "# old".length)))
			session.dispatch(session.state.tr.insertText("new"))

			expect((await saved(editing)).texts).toEqual(["# new"])
		}
	})

	it.each(INSERTS)("saves a new %s with a custom mark", async (_kind, type) => {
		const editing = await open(TWO)

		await run(editing, { type, mark: "*" }, "Note text")

		const { notes, texts } = await saved(editing)

		expect(notes[0]).toContain('<text:note-citation text:label="*">*</text:note-citation>')
		expect(bodies(notes)).toEqual(["<text:p>Note text</text:p>"])
		expect(texts).toEqual(["* Note text"])
	})

	it("saves text typed right after a new note's reference and in its custom mark", async () => {
		for (const mark of [undefined, "*"]) {
			const editing = await open(TWO)

			await run(editing, { type: "note.insertFootnote", ...(mark === undefined ? {} : { mark }) }, "Note text")
			await run(editing, { type: "note.goto" })

			const { session } = editing

			session.dispatch(session.state.tr.insertText("typed"))

			const { content, notes, texts } = await saved(editing)

			expect(content).toMatch(/<\/text:note>(?:<text:span [^>]*>)?typed| text:label="[*]?typed[*]?"/u)
			expect(bodies(notes)).toEqual(["<text:p>Note text</text:p>"])
			expect(texts).toEqual([mark === undefined ? "# Note text" : "typed* Note text"])
		}
	})

	it("saves a custom mark changed in the text, the note without its old one", async () => {
		for (const edited of [false, true]) {
			for (const [from, to, typed, label] of [
				[8, 8, "typed", "*typed"],
				[7, 8, "†", "†"]
			] as const) {
				const editing = await open(`<text:p>Alpha${note("footnote", "old", "*")} beta</text:p>`)

				if (edited) {
					await run(editing, { type: "note.goto" })
					typeAt(editing, endOfFirst(editing), endOfFirst(editing), "Q")
					editing.editor.exitStory()
				}

				typeAt(editing, from, to, typed)

				const { notes, texts } = await saved(editing)

				expect(notes[0]).toContain(`text:label="${label}"`)
				expect(texts).toEqual([`${label} old${edited ? "Q" : ""}`])
			}
		}
	})

	it("saves a note's custom mark formatted in parts once", async () => {
		const inserted = await open(TWO)

		await run(inserted, { type: "note.insertFootnote", mark: "§§" }, "Note text")

		const { session } = inserted.editor

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, 2)))
		await run(inserted, { type: "format.italic" })
		expect((await saved(inserted)).texts).toEqual(["§§ Note text"])

		// And its reference's mark changed too.
		const changed = await open(`<text:p>Alpha${note("footnote", "old", "§§")} beta</text:p>`)

		await run(changed, { type: "note.goto" })

		const story = changed.editor.session

		story.dispatch(story.state.tr.setSelection(TextSelection.create(story.state.doc, 2, 3)))
		await run(changed, { type: "format.italic" })
		changed.editor.exitStory()
		typeAt(changed, 7, 9, "†")
		expect((await saved(changed)).texts).toEqual(["† old"])
	})

	it("refuses a custom mark deleted in the text: the text after it is no mark", async () => {
		const editing = await open(`<text:p>Alpha${note("footnote", "old", "*")} beta</text:p>`)
		const { session } = editing

		session.dispatch(session.state.tr.delete(7, 8))
		await expect(saveOdt(editing)).rejects.toThrow("reads back differently")
	})

	it.each(["", "*"])("saves what is typed beside a note's own mark (mark %j)", async mark => {
		for (const at of [1, 2]) {
			const editing = await open(`<text:p>Alpha${note("footnote", "old", mark)} beta</text:p>`)

			await run(editing, { type: "note.goto" })
			typeAt(editing, at, at, "See page 4")
			expect((await saved(editing)).texts).toEqual([`${mark === "" ? "#" : mark} See page 4 old`])
		}

		const editing = await open(`<text:p>Alpha${note("footnote", "old", mark)} beta</text:p>`)

		editing.session.context.review.tracking = true
		await run(editing, { type: "note.goto" })
		typeAt(editing, 1, 1, "x")

		expect((await saved(editing)).texts).toEqual([`${mark === "" ? "#" : mark} x old`])
	})

	it("keeps text a letter of which is the note's custom mark", async () => {
		const editing = await open(`<text:p>Alpha${note("footnote", "old", "a")} beta</text:p>`)

		await run(editing, { type: "note.goto" })
		typeAt(editing, 1, endOfFirst(editing), "apple")
		expect((await saved(editing)).texts).toEqual(["a apple"])
	})

	it.each(["", "*"])("saves a paragraph begun before a note's mark (mark %j)", async mark => {
		const editing = await open(`<text:p>Alpha${note("footnote", "old", mark)} beta</text:p>`)

		await run(editing, { type: "note.goto" })

		const { session } = editing.editor

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1)))

		const split = splitParagraph(session.state, session.formats)

		expect(split !== null && session.dispatch(split)).toBe(true)

		const { notes, texts } = await saved(editing)

		expect(bodies(notes)).toEqual(["<text:p/><text:p>old</text:p>"])
		expect(texts).toEqual([`${mark === "" ? "#" : mark} old`])
	})

	it("never leaves out what is typed over a note's mark and text, its reference's mark as it was", async () => {
		for (const typed of ["Q", "5", "†"]) {
			const editing = await open(`<text:p>Alpha${note("footnote", "a b", "€")} beta</text:p>`)

			await run(editing, { type: "note.goto" })
			typeAt(editing, 1, 1 + "€ a".length, typed)

			expect((await saved(editing)).texts).toEqual([`€ ${typed} b`])
		}
	})

	it.each([
		["typing", async (editing: OdtEditing) => typeAt(editing, 3, 3, "x")],
		[
			"bold",
			async (editing: OdtEditing) => {
				const { session } = editing

				session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, 9)))
				await run(editing, { type: "format.bold" })
			}
		]
	] as const)("saves %s in a paragraph whose note has a blank mark", async (_name, edit) => {
		const editing = await open(`<text:p>Alpha${note("footnote", "old", " ")} beta</text:p>`)

		expect(editing.session.state.doc.firstChild?.type.name).toBe("paragraph")
		await edit(editing)

		const { notes, texts } = await saved(editing)

		expect(notes[0]).toContain('text:label=" "')
		expect(texts).toEqual(["  old"])
	})

	it("saves a custom mark in one run with the note's text once", async () => {
		const cleared = await open(TWO)

		await run(cleared, { type: "note.insertFootnote", mark: "*" }, "Note")

		const { session } = cleared.editor

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 1, endOfFirst(cleared))))
		await run(cleared, { type: "format.clear" })
		expect((await saved(cleared)).texts).toEqual(["* Note"])

		const replaced = await open(`<text:p>Alpha${note("footnote", "old", "*")} beta</text:p>`)

		await run(replaced, { type: "note.goto" })
		typeAt(replaced, 1, endOfFirst(replaced), "* fresh")
		expect((await saved(replaced)).texts).toEqual(["* fresh"])
	})

	it.each(["", "*"])("saves an edit of a note that begins with a table (mark %j)", async mark => {
		const table =
			'<table:table table:name="t"><table:table-column/><table:table-row><table:table-cell><text:p>cell</text:p></table:table-cell></table:table-row></table:table>'
		const editing = await open(
			`<text:p>Alpha${note("footnote", "old", mark).replace("<text:note-body>", `<text:note-body>${table}`)} beta</text:p>`
		)

		await run(editing, { type: "note.goto" })

		const end = editing.editor.session.state.doc.content.size - 1

		typeAt(editing, end, end, "Q")

		const { notes, texts } = await saved(editing)

		expect(notes[0]).toMatch(/<\/table:table><text:p>oldQ<\/text:p>/u)
		expect(texts).toEqual([`cell${mark === "" ? "#" : mark} oldQ`])
	})

	it.each(["", "*"])("saves a tracked deletion over a note, in the style of its paragraph (mark %j)", async mark => {
		for (const isNew of [false, true]) {
			const editing = await open(isNew ? TWO : `<text:p>Alpha${note("footnote", "old", mark)} beta</text:p>`)

			if (isNew) {
				await run(editing, { type: "note.insertFootnote", ...(mark === "" ? {} : { mark }) }, "old")
				editing.editor.exitStory()
			}

			editing.session.context.review.tracking = true
			editing.session.dispatch(editing.session.state.tr.delete(3, 9))

			const { content, texts } = await saved(editing)

			expect(content).toMatch(/<text:deletion>[\s\S]*?<\/office:change-info><text:p>pha<text:note /u)
			expect(texts).toEqual([`${mark === "" ? "#" : mark} old`])
		}
	})

	it.each(["", "*"])("saves the text of a note deleted while tracking changes, without its mark (mark %j)", async mark => {
		const editing = await open(`<text:p>Alpha${note("footnote", "old", mark)} beta</text:p>`)

		await run(editing, { type: "note.goto" })
		editing.session.context.review.tracking = true

		const { session } = editing.editor

		session.dispatch(session.state.tr.delete(1, endOfFirst(editing)))
		expect((await saved(editing)).content).toMatch(/<text:deletion>[\s\S]*?<\/office:change-info><text:p>old<\/text:p>/u)
	})

	it.each(["", "*"])("saves typing in a paragraph with a tracked deletion of a note (mark %j)", async mark => {
		const editing = await open(
			`<text:tracked-changes><text:changed-region text:id="d1"><text:deletion><office:change-info><dc:creator>Ann</dc:creator><dc:date>2024-01-01T00:00:00</dc:date></office:change-info><text:p>x${note("footnote", "old", mark)}y</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>Alpha<text:change text:change-id="d1"/> beta</text:p>`,
			2
		)

		expect(editing.locked).toBe(0)
		editing.session.dispatch(editing.session.state.tr.insertText("Z"))

		const { content, texts } = await saved(editing)

		expect(content).toContain('AlZpha<text:change text:change-id="')
		expect(texts).toEqual([`${mark === "" ? "#" : mark} old`])
	})

	it.each(["", "*"])("saves a converted note (mark %j)", async mark => {
		for (const command of [{ type: "note.convert" }, { type: "note.convertAll", to: "endnote" }] as const) {
			const editing = await open(`<text:p>Alpha${note("footnote", "old", mark)} beta</text:p>`)

			await run(editing, command)

			const { notes, texts } = await saved(editing)

			expect(notes).toHaveLength(1)
			expect(notes[0]).toContain('text:note-class="endnote"')
			expect(bodies(notes)).toEqual(["<text:p>old</text:p>"])
			expect(texts).toEqual([mark === "" ? "# old" : `${mark} old`])
		}
	})

	it.each([undefined, "*"])("saves a note inserted while tracking changes (mark %j)", async mark => {
		for (const text of ["", "Note text"]) {
			const editing = await open(TWO)

			editing.session.context.review.tracking = true
			await run(editing, { type: "note.insertFootnote", ...(mark === undefined ? {} : { mark }) }, text)

			const { content, notes, texts } = await saved(editing)

			expect(content).toMatch(/Alpha<text:change-start [^>]*\/><text:note [\s\S]*<\/text:note><text:change-end [^>]*\/> beta/u)
			// The note's own text is an insertion too; what ODF keeps with the note leaves no empty one.
			expect(notes[0]?.match(/<text:change-start /gu) ?? []).toHaveLength(text === "" ? 0 : 1)
			expect(content.match(/<text:changed-region/gu)).toHaveLength(text === "" ? 1 : 2)
			expect(texts).toEqual([`${mark ?? "#"} ${text}`])
		}
	})

	it("saves typing in a paragraph whose note with a custom mark is an insertion", async () => {
		const editing = await open(
			`<text:tracked-changes><text:changed-region text:id="i1"><text:insertion><office:change-info><dc:creator>Ann</dc:creator><dc:date>2024-01-01T00:00:00</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes><text:p>Alpha<text:change-start text:change-id="i1"/>${note("footnote", "old", "*")}<text:change-end text:change-id="i1"/> beta</text:p>`,
			2
		)

		expect(editing.locked).toBe(0)
		editing.session.dispatch(editing.session.state.tr.insertText("Z"))

		const { content } = await saved(editing)

		expect(content).toContain("AlZpha<text:change-start")
		expect(content).toContain(note("footnote", "old", "*"))
	})

	it("reads an insertion around a note as going on after it, and the note's own as its own", async () => {
		const region = (id: string, author: string): string =>
			`<text:changed-region text:id="${id}"><text:insertion><office:change-info><dc:creator>${author}</dc:creator><dc:date>2024-01-01T00:00:00</dc:date></office:change-info></text:insertion></text:changed-region>`
		const mark = (kind: string, id: string): string => `<text:change-${kind} text:change-id="${id}"/>`
		const read = await translateOdt(
			bytesSource(
				document(
					`<text:tracked-changes>${region("i1", "Ann")}${region("i2", "Bob")}</text:tracked-changes><text:p>a${mark("start", "i1")}b${note("footnote", `c${mark("start", "i2")}d${mark("end", "i2")}`)}e${mark("end", "i1")}f</text:p>`
				)
			)
		)

		if (!read.ok) throw new Error(read.message)

		const inserted = (name: string): string[] =>
			[
				...decodeUtf8(read.translation.parts.get(name) as Uint8Array).matchAll(
					/<w:ins [^>]*w:author="([^"]*)"[^>]*><w:r>(?:<w:rPr>[\s\S]*?<\/w:rPr>)?(?:<w:t[^>]*>([^<]*)<\/w:t>|<w:footnoteReference [^>]*\/>)<\/w:r><\/w:ins>/gu
				)
			].map(match => `${match[1] ?? ""}:${match[2] ?? "note"}`)

		expect(inserted("word/document.xml")).toEqual(["Ann:b", "Ann:note", "Ann:e"])
		expect(inserted("word/footnotes.xml")).toEqual(["Bob:d"])
	})

	const LOOKS =
		'<style:style style:name="P1" style:family="paragraph"><style:text-properties fo:font-weight="bold"/></style:style>' +
		'<style:style style:name="T1" style:family="text"><style:text-properties fo:font-style="italic" style:text-overline-style="solid"/></style:style>'

	it("keeps a note in the span it is in as the text around it is typed in", async () => {
		const spanned = `<text:span text:style-name="T1">${note("footnote", "old")}</text:span>`
		const editing = await open(`<text:p>Alpha${spanned} beta</text:p>`, 2, { automatic: LOOKS })

		expect(editing.locked).toBe(0)
		editing.session.dispatch(editing.session.state.tr.insertText("Z"))
		expect((await saved(editing)).content).toContain(`<text:p>AlZpha${spanned} beta</text:p>`)
	})

	it("saves a new note in a paragraph whose style formats its text", async () => {
		const editing = await open('<text:p text:style-name="P1">Alpha beta</text:p>', 5, { automatic: LOOKS })

		await run(editing, { type: "note.insertFootnote" }, "Note text")
		expect((await saved(editing)).texts).toEqual(["# Note text"])
	})

	it.each(["format.bold", "format.clear"] as const)("saves %s over text with a note in it", async type => {
		for (const mark of ["", "*"]) {
			const editing = await open(`<text:p>Alpha${note("footnote", "old", mark)} beta</text:p>`)
			const { session } = editing
			const at = paragraphAt(editing, 0) + 1

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at, at + 9)))
			await run(editing, { type })

			expect((await saved(editing)).content).toContain(note("footnote", "old", mark))
		}
	})
})

describe("a note a text:note-ref names", () => {
	const named = (kind: string, id: string): string => note(kind, `see ${id}`).replace('text:id="n1"', `text:id="${id}"`)
	const reference = (kind: string, id: string): string =>
		`<text:note-ref text:note-class="${kind}" text:reference-format="text" text:ref-name="${id}">1</text:note-ref>`

	it.each(["footnote", "endnote"])("keeps its text:id when its text is edited: %s", async kind => {
		const editing = await open(`<text:p>Alpha${named(kind, "ftn1")} beta</text:p><text:p>As in ${reference(kind, "ftn1")}.</text:p>`)

		enterStory(editing, kind)

		const { state } = editing.editor.session

		expect(editing.editor.session.dispatch(state.tr.insertText("Z", endOfFirst(editing)))).toBe(true)

		const { content, texts } = await saved(editing)

		expect(texts[0]).toContain("see ftn1Z")
		expect(content.match(/text:id="ftn1"/gu)).toHaveLength(1)
		expect(content).toMatch(new RegExp(`<text:note text:note-class="${kind}" text:id="ftn1">`, "u"))
		expect(content).toContain(reference(kind, "ftn1"))
	})

	it("is the one a further reference to the same note does not name again", async () => {
		const editing = await open(`<text:p>Alpha${named("footnote", "ftn1")} beta</text:p><text:p>Second</text:p>`)

		enterStory(editing, "footnote")
		editing.editor.session.dispatch(editing.editor.session.state.tr.insertText("Z", endOfFirst(editing)))

		const edits = await odtEditsOf(editing)
		const body = partText(editing.source.translation, "word/document.xml")
		const run = /<w:r\b[^>]*>(?:(?!<\/w:r>).)*<w:footnoteReference\b[^>]*\/>.*?<\/w:r>/u.exec(body)?.[0] ?? ""

		expect(run).not.toBe("")

		const twice = body.replace(/Second(<\/w:t><\/w:r>)/u, `Second$1${run}`)
		const { bytes } = await writeOdt(editing.source, {
			...edits,
			parts: new Map([...edits.parts, ["word/document.xml", encodeUtf8(twice)]])
		})
		const content = await zipPartText(bytes)

		expect(content.match(/<text:note /gu)).toHaveLength(2)
		expect(content.match(/text:id="ftn1"/gu)).toHaveLength(1)
	})
})
