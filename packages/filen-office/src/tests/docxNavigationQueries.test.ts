import { closeHistory } from "prosemirror-history"
import { NodeSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { freshSlice } from "@filen/office/core/docx/edit"
import { saveDocx } from "@filen/office/core/docx/write"
import { RevisionView } from "../core/docx/model/index"
import { drawingsSelection, type DrawingsSelection } from "../core/docx/objects/group"
import { sourceCopies } from "../core/docx/edit/session"
import {
	canMoveOutlineEntry,
	countRange,
	countSession,
	docxLineCount,
	docxOutline,
	docxRangeLayout,
	docxWordCount,
	type DocxWordCount,
	goToOutlineEntry,
	moveOutlineEntry,
	outlineEntryAt,
	outlineSectionEnd
} from "../core/docx/paged/queries"
import type { PagedEditor } from "../core/docx/paged/editor"
import { NUMBERING_PART, STYLES_PART } from "./docxEditFixtures"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

const STYLES = STYLES_PART(
	'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>'
)

function spec(body: string): SyntheticDocx {
	return { body, parts: [STYLES], relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }] }
}

const h1 = (text: string): string => p(text, '<w:pStyle w:val="Heading1"/>')
const h2 = (text: string): string => p(text, '<w:pStyle w:val="Heading2"/>')

function paragraphs(editor: PagedEditor): string[] {
	const out: string[] = []

	editor.body.session.state.doc.forEach(node => {
		out.push(node.textContent)
	})

	return out
}

async function opened(body: string): Promise<PagedEditor> {
	const { editor } = await pagedEditor(buildDocx(spec(body)))

	await settleAll(editor)

	return editor
}

describe("selection counts", () => {
	it("counts the words and characters of a range, a word cut in two counting once", async () => {
		const editor = await opened(p("Hello brave new world") + p("Second line here"))
		const session = editor.body.session
		// "brave new" and "Sec" (positions: paragraph 1 opens at 0, text from 1).
		const first = 1 + "Hello ".length
		const secondStart = session.state.doc.child(0).nodeSize + 1

		expect(countRange(session, first, first + "brave new".length)).toMatchObject({
			words: 2,
			characters: 9,
			charactersNoSpaces: 8,
			paragraphs: 1
		})
		expect(countRange(session, first, secondStart + 3)).toMatchObject({ words: 4, paragraphs: 2 })
		expect(countRange(session, 5, 5)).toMatchObject({ words: 0, characters: 0, paragraphs: 0 })
		expect(countRange(session, 0, session.state.doc.content.size)).toEqual(await countSession(session))
		editor.dispose()
	})
})

const NOTE_REFERENCE = '<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="1"/></w:r>'
const NOTE_SEPARATORS =
	'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
	'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
const NOTE =
	'<w:footnote w:id="1"><w:p><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> a note of six words</w:t></w:r></w:p></w:footnote>'
const TEXTBOX =
	'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
	'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>' +
	'<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
	'<wp:extent cx="2743200" cy="914400"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapSquare wrapText="bothSides"/>' +
	'<wp:docPr id="3" name="Text Box 3"/><wp:cNvGraphicFramePr/>' +
	'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>' +
	'<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2743200" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>' +
	"<wps:txbx><w:txbxContent><w:p><w:r><w:t>Boxed words here</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>"
const NOTED = buildDocx({
	body: `<w:p><w:r><w:t>Noted</w:t></w:r>${NOTE_REFERENCE}</w:p><w:p>${TEXTBOX}<w:r><w:t>Holds the box</w:t></w:r></w:p>${p("After")}`,
	footnotes: NOTE_SEPARATORS + NOTE
})

const change = (tag: "ins" | "del", content: string): string =>
	`<w:${tag} w:id="9" w:author="A" w:date="2024-01-01T00:00:00Z">${content}</w:${tag}>`
const field = (result: string): string =>
	`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> REF x </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${result}<w:r><w:fldChar w:fldCharType="end"/></w:r>`

// The counts of a fresh open of what `editor` saves.
async function savedCount({ editor, pkg, context }: Awaited<ReturnType<typeof pagedEditor>>): Promise<DocxWordCount> {
	await settleAll(editor)

	const result = await saveDocx({ pkg, context, sessions: editor.sessions })

	if (result.bytes === undefined) throw new Error("No bytes")

	const fresh = (await pagedEditor(result.bytes)).editor

	await settleAll(fresh)

	const count = await docxWordCount(fresh, { notesAndTextBoxes: true })

	fresh.dispose()

	return count
}

// The words and paragraphs counted now, the same in a fresh open of what is saved.
function countedAsSaved(edited: Awaited<ReturnType<typeof pagedEditor>>): () => Promise<[number, number]> {
	return async () => {
		await settleAll(edited.editor)

		const { words, paragraphs } = await docxWordCount(edited.editor, { notesAndTextBoxes: true })

		expect(await savedCount(edited)).toMatchObject({ words, paragraphs })

		return [words, paragraphs]
	}
}

function drawingsIn(editor: PagedEditor): number[] {
	const out: number[] = []

	editor.state.doc.descendants((node, pos) => {
		if (node.type.name === "drawing") out.push(pos)
	})

	return out
}

describe("word counts with notes and text boxes", () => {
	it("counts an edited footnote and a text box whose paragraph was edited once", async () => {
		const edited = await pagedEditor(NOTED)
		const { editor } = edited
		const before = await docxWordCount(editor, { notesAndTextBoxes: true })

		expect(before).toMatchObject({ words: 1 + 3 + 1 + 5 + 3, paragraphs: 5 })

		const footnote = editor.edits.model.stories.find(story => story?.kind === "footnote" && story.id === "1")

		if (footnote === undefined) throw new Error("no footnote")

		expect(editor.enterStory(footnote.index, 0)).toBe(true)
		editor.session.dispatch(editor.session.state.tr.insertText(" more", editor.session.state.doc.content.size - 1))
		editor.exitStory()
		// The paragraph holding the text box, a keystroke at a time.
		for (const char of "Still ") {
			editor.dispatch(editor.state.tr.insertText(char, editor.state.doc.child(0).nodeSize + 1 + "Still ".indexOf(char)))
			await settleAll(editor)
		}

		const count = await docxWordCount(editor, { notesAndTextBoxes: true })

		expect(count).toMatchObject({ words: before.words + 2, paragraphs: 5 })
		expect(count).toEqual(await savedCount(edited))
		editor.dispose()
	})

	it("counts the text box of a copied paragraph as the save keeps it", async () => {
		const edited = await pagedEditor(NOTED)
		const { editor } = edited
		const body = editor.body.session
		const doc = body.state.doc
		const start = doc.child(0).nodeSize
		const end = start + doc.child(1).nodeSize
		const part = body.story.part.index
		const slice = freshSlice(doc.slice(start, end), sourceCopies(edited.context), part, part)

		expect(body.dispatch(body.state.tr.replaceRange(end, end, slice).setMeta("uiEvent", "paste"))).toBe(true)
		await settleAll(editor)

		const count = await docxWordCount(editor, { notesAndTextBoxes: true })

		// A copy keeps no drawing that only the source's bytes hold: the box is the source's alone.
		expect(count).toMatchObject({ words: 1 + 3 + 3 + 1 + 5 + 3, paragraphs: 6 })
		expect(count).toEqual(await savedCount(edited))
		editor.dispose()
	})

	it("tells a text box only an overlay part holds from one laid out as its source story", async () => {
		const { editor } = await pagedEditor(NOTED)
		const edits = editor.edits
		const body = editor.body.session.story
		const xml = (marker: string): Uint8Array =>
			new TextEncoder().encode(
				`<w:p>${TEXTBOX.replace("<w:txbxContent>", `<w:txbxContent${marker}>`)}<w:r><w:t>Holds the box</w:t></w:r></w:p>`
			)
		const source = edits.model.stories.find(story => story?.kind === "textbox")

		if (source === undefined) throw new Error("no text box")

		const textboxOf = (bytes: Uint8Array): number => {
			const added = edits.addPart(body.part, body.story.item, bytes, true)
			const story = edits.model.stories.find(entry => entry?.kind === "textbox" && entry.part === added?.part.index)

			if (story === undefined) throw new Error("no overlay text box")

			return story.index
		}

		expect(edits.overlayTextbox(source.index)).toBe(false)
		expect(edits.overlayTextbox(textboxOf(xml(` data-filen-story="${String(source.index)}"`)))).toBe(false)
		expect(edits.overlayTextbox(textboxOf(xml("")))).toBe(true)
		editor.dispose()
	})

	it("leaves out a note whose reference was deleted, one its reference comes back to counted again", async () => {
		const edited = await pagedEditor(NOTED)
		const { editor } = edited
		const before = await docxWordCount(editor, { notesAndTextBoxes: true })
		const reference = 1 + "Noted".length

		editor.dispatch(editor.state.tr.delete(reference, reference + 1))
		await settleAll(editor)

		const count = await docxWordCount(editor, { notesAndTextBoxes: true })

		expect(count).toMatchObject({ words: before.words - 5, paragraphs: before.paragraphs - 1 })
		expect(count).toEqual(await savedCount(edited))
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		await settleAll(editor)
		expect(await docxWordCount(editor, { notesAndTextBoxes: true })).toEqual(before)
		editor.dispose()
	})

	it("leaves out a text box whose drawing was deleted, with its paragraph or alone, and opened before", async () => {
		const edited = await pagedEditor(NOTED)
		const { editor } = edited
		const session = editor.body.session
		const before = await docxWordCount(editor, { notesAndTextBoxes: true })
		const start = session.state.doc.child(0).nodeSize
		const box = editor.edits.model.stories.find(story => story?.kind === "textbox")

		expect(editor.enterStory(box?.index ?? -1, 0)).toBe(true)
		editor.exitStory()

		for (const [from, to, words, paragraphs] of [
			[start, start + session.state.doc.child(1).nodeSize, 6, 2],
			[start + 1, start + 2, 3, 1]
		] as const) {
			editor.dispatch(editor.state.tr.delete(from, to))
			await settleAll(editor)

			const count = await docxWordCount(editor, { notesAndTextBoxes: true })

			expect(count).toMatchObject({ words: before.words - words, paragraphs: before.paragraphs - paragraphs })
			expect(count).toEqual(await savedCount(edited))
			expect(await editor.execute({ type: "history.undo" })).toBe(true)
			await settleAll(editor)
			expect(await docxWordCount(editor, { notesAndTextBoxes: true })).toEqual(before)
		}

		editor.dispose()
	})

	it("leaves out a note only a text box refers to once the box is gone or hidden, opened before or not", async () => {
		const box = TEXTBOX.replace("Boxed words here</w:t></w:r>", `Boxed</w:t></w:r>${NOTE_REFERENCE}`)
		const footnotes = NOTE_SEPARATORS + NOTE

		for (const opened of [false, true]) {
			const edited = await pagedEditor(buildDocx({ body: `<w:p>${box}<w:r><w:t>Host</w:t></w:r></w:p>`, footnotes }))
			const { editor } = edited
			const story = editor.edits.model.stories.find(entry => entry?.kind === "textbox")
			const words = async (): Promise<number> => (await docxWordCount(editor, { notesAndTextBoxes: true })).words

			expect(await words()).toBe(1 + 1 + 5)

			if (opened) {
				expect(editor.enterStory(story?.index ?? -1, 0)).toBe(true)
				editor.exitStory()
			}

			editor.dispatch(editor.state.tr.delete(1, 2))
			await settleAll(editor)
			expect(await words()).toBe(1)
			expect(await savedCount(edited)).toMatchObject({ words: 1 })
			expect(await editor.execute({ type: "history.undo" })).toBe(true)
			await settleAll(editor)
			expect(await words()).toBe(1 + 1 + 5)
			editor.dispose()
		}

		const { editor } = await pagedEditor(buildDocx({ body: `<w:p>${change("del", box)}<w:r><w:t>Host</w:t></w:r></w:p>`, footnotes }))
		const story = editor.edits.model.stories.find(entry => entry?.kind === "textbox")

		editor.setView(RevisionView.Final)

		const before = await docxWordCount(editor, { notesAndTextBoxes: true })

		expect(before.words).toBe(1)
		editor.enterStory(story?.index ?? -1, 0)
		editor.exitStory()
		expect((await docxWordCount(editor, { notesAndTextBoxes: true })).words).toBe(1)
		editor.dispose()
	})

	it("counts nothing once all is deleted, a text box inside a note included", async () => {
		const edited = await pagedEditor(
			buildDocx({
				body: `<w:p><w:r><w:t>Noted</w:t></w:r>${NOTE_REFERENCE}</w:p><w:p>${TEXTBOX}<w:r><w:t>Host</w:t></w:r></w:p>`,
				footnotes: `${NOTE_SEPARATORS}<w:footnote w:id="1"><w:p><w:r><w:t>In the note</w:t></w:r>${TEXTBOX}</w:p></w:footnote>`
			})
		)
		const { editor } = edited

		expect(await docxWordCount(editor, { notesAndTextBoxes: true })).toMatchObject({ words: 1 + 1 + 3 + 3 + 3, paragraphs: 5 })
		editor.dispatch(editor.state.tr.delete(0, editor.state.doc.content.size))
		await settleAll(editor)

		const count = await docxWordCount(editor, { notesAndTextBoxes: true })

		expect(count).toMatchObject({ words: 0, characters: 0, paragraphs: 0 })
		expect(count).toEqual(await savedCount(edited))
		editor.dispose()
	})

	it("counts a note or text box the editor made while its reference or drawing stands", async () => {
		const edited = await pagedEditor(buildDocx({ body: p("Alpha") + p("Beta") }))
		const { editor } = edited
		const session = editor.body.session
		const counted = async (): Promise<number> => {
			await settleAll(editor)

			return (await docxWordCount(editor, { notesAndTextBoxes: true })).words
		}

		editor.select({ pos: 6, affinity: 1, page: 0, line: 0, atom: false })
		expect(await editor.execute({ type: "note.insertFootnote" })).toBe(true)
		editor.session.dispatch(editor.session.state.tr.insertText("two words", editor.session.state.doc.content.size - 1))
		editor.exitStory()
		expect(await counted()).toBe(4)
		editor.dispatch(closeHistory(editor.state.tr.delete(6, 7)))
		expect(await counted()).toBe(2)
		expect((await savedCount(edited)).words).toBe(2)
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		expect(await counted()).toBe(4)
		editor.dispatch(editor.state.tr.delete(6, 7))

		editor.select({ pos: 2, affinity: 1, page: 0, line: 0, atom: false })
		expect(await editor.execute({ type: "textBox.insert", text: "In a box" })).toBe(true)
		expect(await counted()).toBe(5)
		editor.dispatch(editor.state.tr.delete(0, session.state.doc.child(0).nodeSize))
		expect(await counted()).toBe(1)
		expect((await savedCount(edited)).words).toBe(1)
		editor.dispose()
	})

	it("counts a note made an endnote once, with a text box in it", async () => {
		const edited = await pagedEditor(
			buildDocx({
				body: `<w:p><w:r><w:t>Noted</w:t></w:r>${NOTE_REFERENCE}</w:p>${p("After")}`,
				footnotes: NOTE_SEPARATORS + NOTE.replace("</w:p>", `${TEXTBOX}</w:p>`)
			})
		)
		const { editor } = edited
		const before = await docxWordCount(editor, { notesAndTextBoxes: true })

		editor.select({ pos: 7, affinity: 1, page: 0, line: 0, atom: false })
		expect(await editor.execute({ type: "note.convert" })).toBe(true)
		await settleAll(editor)

		const count = await docxWordCount(editor, { notesAndTextBoxes: true })

		expect(before.words).toBe(1 + 1 + 5 + 3)
		expect(count).toMatchObject({ words: before.words, paragraphs: before.paragraphs })
		expect(count).toEqual(await savedCount(edited))
		editor.dispose()
	})

	it("counts the text box of a copied header once after its paragraph was edited, and one inserted in it", async () => {
		const page = '<w:pgSz w:w="12240" w:h="15840"/>'
		const edited = await pagedEditor(
			buildDocx({
				body:
					`${p("First")}<w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="rIdH"/>${page}</w:sectPr></w:pPr></w:p>` +
					`${p("Second")}<w:sectPr>${page}</w:sectPr>`,
				headers: { rIdH: `<w:p>${TEXTBOX}<w:r><w:t>Host</w:t></w:r></w:p>` }
			})
		)
		const { editor } = edited
		const words = async (): Promise<number> => {
			await settleAll(editor)

			return (await docxWordCount(editor, { notesAndTextBoxes: true })).words
		}

		editor.select({ pos: editor.state.doc.content.size - 1, affinity: 1, page: 1, line: 0, atom: false })
		expect(await editor.execute({ type: "header.edit" })).toBe(true)
		expect(await editor.execute({ type: "header.linkToPrevious" })).toBe(true)
		expect(await words()).toBe(2 + 3 + 3)
		editor.session.dispatch(editor.session.state.tr.insertText("typed ", editor.session.state.doc.content.size - 1))
		expect(await words()).toBe(2 + 3 + 3)
		expect((await savedCount(edited)).words).toBe(2 + 3 + 3)
		expect(await editor.execute({ type: "textBox.insert", text: "In a box" })).toBe(true)
		expect(await words()).toBe(2 + 3 + 3 + 3)
		expect((await savedCount(edited)).words).toBe(2 + 3 + 3 + 3)
		editor.dispose()
	})

	it("counts the text boxes of a header while a section refers to it", async () => {
		const page = '<w:pgSz w:w="12240" w:h="15840"/>'
		const section = (id: string): string =>
			`<w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="${id}"/>${page}</w:sectPr></w:pPr></w:p>`
		const headers = {
			rIdA: `<w:p>${TEXTBOX}</w:p>`,
			rIdB: `<w:p>${TEXTBOX.replace("Boxed words here", "two words")}</w:p>`
		}
		const edited = await pagedEditor(
			buildDocx({
				body: `${p("First")}${section("rIdA")}${p("Second")}<w:sectPr><w:headerReference w:type="default" r:id="rIdB"/>${page}</w:sectPr>`,
				headers
			})
		)
		const { editor } = edited
		const counted = countedAsSaved(edited)

		expect(await counted()).toEqual([2 + 3 + 2, 4])
		const enter = async (): Promise<void> => {
			editor.exitStory()
			editor.select({ pos: editor.state.doc.content.size - 1, affinity: 1, page: 1, line: 0, atom: false })
			expect(await editor.execute({ type: "header.edit" })).toBe(true)
		}

		await enter()

		// The file's own header left for the previous section's, a copy of that one, and back.
		expect(await editor.execute({ type: "header.linkToPrevious" })).toBe(true)
		expect(await counted()).toEqual([2 + 3, 3])
		expect(await editor.execute({ type: "header.linkToPrevious" })).toBe(true)
		expect(await counted()).toEqual([2 + 3 + 3, 4])
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		expect(await counted()).toEqual([2 + 3, 3])
		expect(await editor.execute({ type: "history.redo" })).toBe(true)
		expect(await counted()).toEqual([2 + 3 + 3, 4])
		await enter()
		expect(await editor.execute({ type: "header.linkToPrevious" })).toBe(true)
		expect(await counted()).toEqual([2 + 3, 3])
		editor.dispose()

		// Breaks in the bytes of a locked block, which stands for the last of them.
		const locked = await pagedEditor(
			buildDocx({
				body: change("ins", p("First") + section("rIdA") + p("Second") + section("rIdB")) + p("Third"),
				headers
			})
		)

		expect(locked.editor.state.doc.child(0).type.name).toBe("locked_block")
		expect(await countedAsSaved(locked)()).toEqual([3 + 3 + 2, 5])
		locked.editor.dispose()
	})

	it("counts the file's text boxes once they are grouped, and no more when the group is deleted", async () => {
		const box = (id: number, x: number, text: string): string =>
			TEXTBOX.replaceAll('cx="2743200"', 'cx="914400"')
				.replace("<wp:posOffset>0<", `<wp:posOffset>${String(x)}<`)
				.replace('id="3"', `id="${String(id)}"`)
				.replace("Boxed words here", text)
		const edited = await pagedEditor(
			buildDocx({
				body: `<w:p>${box(3, 0, "one two")}${box(4, 1828800, "three four five")}<w:r><w:t>Text</w:t></w:r></w:p>${p("After")}`
			})
		)
		const { editor } = edited
		const counted = countedAsSaved(edited)
		const group = async (): Promise<void> => {
			await settleAll(editor)
			editor.dispatch(editor.state.tr.setSelection(drawingsSelection(editor.state.doc, drawingsIn(editor)) as DrawingsSelection))
			expect(await editor.execute({ type: "drawing.group" })).toBe(true)
			expect(drawingsIn(editor)).toHaveLength(1)
		}

		expect(await counted()).toEqual([7, 4])
		await group()
		expect(await counted()).toEqual([7, 4])

		// The group beside a new text box, in a group of their own.
		editor.select({ pos: 2, affinity: 1, page: 0, line: 0, atom: false })
		expect(await editor.execute({ type: "textBox.insert", text: "new" })).toBe(true)
		expect(await counted()).toEqual([8, 5])
		await group()
		expect(await counted()).toEqual([8, 5])

		const [at = -1] = drawingsIn(editor)

		editor.dispatch(closeHistory(editor.state.tr.delete(at, at + 1)))
		expect(await counted()).toEqual([2, 2])
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		expect(await counted()).toEqual([8, 5])
		editor.dispose()
	})

	it("counts the text boxes of the file's group once it is ungrouped, each while its drawing stands", async () => {
		const xfrm = (x: number, cx: number, space = ""): string =>
			`<a:xfrm><a:off x="${String(x)}" y="0"/><a:ext cx="${String(cx)}" cy="457200"/>${space}</a:xfrm>`
		const children = (cx: number): string => `<a:chOff x="0" y="0"/><a:chExt cx="${String(cx)}" cy="457200"/>`
		const member = (id: number, x: number, text: string): string =>
			`<wps:wsp><wps:cNvPr id="${String(id)}" name="Box ${String(id)}"/><wps:cNvSpPr/><wps:spPr>${xfrm(x, 914400)}` +
			`<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:txbx><w:txbxContent>${p(text)}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>`
		const inner =
			`<wpg:grpSp><wpg:cNvPr id="13" name="Inner"/><wpg:cNvGrpSpPr/><wpg:grpSpPr>${xfrm(1828800, 1828800, children(1828800))}</wpg:grpSpPr>` +
			`${member(14, 0, "six")}${member(15, 914400, "seven eight")}</wpg:grpSp>`
		const wgp =
			`<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr>${xfrm(0, 3657600, children(3657600))}</wpg:grpSpPr>` +
			`${member(11, 0, "one two")}${member(12, 914400, "three four five")}${inner}</wpg:wgp>`
		const group = TEXTBOX.replaceAll('cx="2743200"', 'cx="3657600"')
			.replace("2010/wordprocessingShape", "2010/wordprocessingGroup")
			.replace(/<wps:wsp>.*<\/wps:wsp>/, wgp)
		const edited = await pagedEditor(buildDocx({ body: `<w:p>${group}<w:r><w:t>Text</w:t></w:r></w:p>${p("After")}` }))
		const { editor } = edited
		const counted = countedAsSaved(edited)
		const ungroup = async (at: number): Promise<void> => {
			await settleAll(editor)
			editor.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, drawingsIn(editor)[at] ?? -1)))
			expect(await editor.execute({ type: "drawing.ungroup" })).toBe(true)
		}

		expect(await counted()).toEqual([10, 6])
		await ungroup(0)
		expect(drawingsIn(editor)).toHaveLength(3)
		expect(await counted()).toEqual([10, 6])
		await ungroup(2)
		expect(drawingsIn(editor)).toHaveLength(4)
		expect(await counted()).toEqual([10, 6])

		// One of them deleted, the rest grouped again.
		const second = drawingsIn(editor)[1] ?? -1

		editor.dispatch(editor.state.tr.delete(second, second + 1))
		expect(await counted()).toEqual([7, 5])
		editor.dispatch(editor.state.tr.setSelection(drawingsSelection(editor.state.doc, drawingsIn(editor)) as DrawingsSelection))
		expect(await editor.execute({ type: "drawing.group" })).toBe(true)
		expect(await counted()).toEqual([7, 5])
		editor.dispose()
	})

	it("counts notes and text boxes a tracked change deleted or inserted as the view shows them", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					`<w:p><w:r><w:t>Kept</w:t></w:r>${change("del", NOTE_REFERENCE + TEXTBOX)}</w:p>` +
					`<w:p><w:r><w:t>Added</w:t></w:r>${change("ins", NOTE_REFERENCE.replace('w:id="1"', 'w:id="2"'))}</w:p>` +
					// A field keeps its reference in its bytes.
					`<w:p>${field(`<w:r><w:t>Field</w:t></w:r>${NOTE_REFERENCE.replace('w:id="1"', 'w:id="3"')}`)}</w:p>`,
				footnotes:
					NOTE_SEPARATORS +
					NOTE +
					'<w:footnote w:id="2"><w:p><w:r><w:t>two words</w:t></w:r></w:p></w:footnote><w:footnote w:id="3"><w:p><w:r><w:t>held</w:t></w:r></w:p></w:footnote>'
			})
		)

		for (const [view, words] of [
			[RevisionView.Final, 3 + 2 + 1],
			[RevisionView.Markup, 3 + 2 + 1],
			[RevisionView.Original, 3 + 5 + 3 + 1]
		] as const) {
			editor.setView(view)
			await settleAll(editor)
			expect((await docxWordCount(editor, { notesAndTextBoxes: true })).words).toBe(words)
		}

		editor.dispose()
	})
})

describe("counts of what tracked changes hide", () => {
	const counted = async (editor: PagedEditor, view: RevisionView): Promise<number> => {
		editor.setView(view)
		await settleAll(editor)

		return (await docxWordCount(editor, { notesAndTextBoxes: true })).words
	}

	it("leaves a deleted block kept as its bytes out but of the original", async () => {
		const editor = await opened(p("Before") + change("del", p("Removed block")) + p("After"))

		expect(editor.body.session.state.doc.child(1).type.name).toBe("locked_block")
		expect(await counted(editor, RevisionView.Final)).toBe(2)
		expect(await counted(editor, RevisionView.Markup)).toBe(2)
		expect(await counted(editor, RevisionView.Original)).toBe(4)
		editor.dispose()
	})

	it("counts a note the same before and after it is entered", async () => {
		const row = (text: string, properties: string = ""): string => `<w:tr>${properties}<w:tc>${p(text)}</w:tc></w:tr>`
		const { editor } = await pagedEditor(
			buildDocx({
				body: `<w:p><w:r><w:t>Noted</w:t></w:r>${NOTE_REFERENCE}</w:p>`,
				footnotes:
					`${NOTE_SEPARATORS}<w:footnote w:id="1"><w:p><w:r><w:t>note</w:t></w:r>${change("del", '<w:r><w:delText xml:space="preserve"> three gone words</w:delText></w:r>')}</w:p>` +
					`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid>${row("kept")}${row("removed row", `<w:trPr>${change("del", "")}</w:trPr>`)}</w:tbl>${p("end")}</w:footnote>`
			})
		)
		const expected = [
			[RevisionView.Markup, 4],
			[RevisionView.Final, 4],
			[RevisionView.Original, 9]
		] as const

		for (const [view, words] of expected) expect(await counted(editor, view)).toBe(words)

		const footnote = editor.edits.model.stories.find(story => story?.kind === "footnote" && story.id === "1")

		expect(editor.enterStory(footnote?.index ?? -1, 0)).toBe(true)
		editor.exitStory()

		for (const [view, words] of expected) expect(await counted(editor, view)).toBe(words)

		const session = editor.sessions.find(candidate => candidate.story.story === footnote)

		if (session === undefined) throw new Error("the footnote was not entered")

		// A range cut inside the table.
		const end = session.state.doc.content.size - 7

		expect(countRange(session, 0, end, RevisionView.Final).words).toBe(2)
		expect(countRange(session, 0, end, RevisionView.Original).words).toBe(7)
		editor.dispose()
	})
})

describe("line counts", () => {
	it("counts the body's laid out lines, a wrapped paragraph's each", async () => {
		const long = "word ".repeat(200).trim()
		const editor = await opened(p("One") + p("Two") + p(long))
		const lines = docxLineCount(editor)

		expect(lines).toBeGreaterThan(3)
		expect((await docxWordCount(editor)).lines).toBe(lines)
		expect(docxRangeLayout(editor, 1, 2)).toEqual({ pages: 1, lines: 1 })

		const doc = editor.body.session.state.doc

		expect(docxRangeLayout(editor, 1, doc.content.size - 1)).toEqual({ pages: editor.pageCount, lines })
		editor.dispose()
	})

	it("counts a row beside a wrapped object once wherever a range ends in it", async () => {
		// A box in the middle of the column: the rows beside it run on both its sides.
		const box = TEXTBOX.replace("<wp:posOffset>0<", "<wp:posOffset>2286000<").replaceAll('cx="2743200"', 'cx="914400"')
		const editor = await opened(`<w:p>${box}<w:r><w:t>${"word ".repeat(200)}</w:t></w:r></w:p>`)
		const { geometry } = editor.body
		const lineOf = (pos: number): number => geometry.locate(pos, -1)?.line ?? -1
		const first = lineOf(12)
		// The rows' segments: left and right of the box, then the next row's left one.
		let right = 12

		while (lineOf(right) === first) right++

		let next = right

		while (lineOf(next) === lineOf(right)) next++

		expect(docxRangeLayout(editor, 2, 12)).toEqual({ pages: 1, lines: 1 })
		expect(docxRangeLayout(editor, 2, right)).toEqual({ pages: 1, lines: 1 })
		expect(docxRangeLayout(editor, right + 1, right + 5)).toEqual({ pages: 1, lines: 1 })
		expect(docxRangeLayout(editor, 2, next)).toEqual({ pages: 1, lines: 2 })
		editor.dispose()
	})

	it("keeps a page's count until it is laid out again", async () => {
		const editor = await opened(p("One") + p("Two"))

		expect(docxLineCount(editor)).toBe(2)
		editor.dispatch(editor.state.tr.split(2))
		await settleAll(editor)
		expect(docxLineCount(editor)).toBe(3)
		editor.dispose()
	})
})

describe("outline navigation", () => {
	const body = h1("Alpha") + p("a1") + h2("Alpha sub") + p("a2") + h1("Beta") + p("b1") + h1("Gamma") + p("c1")

	it("finds the heading governing a position and a heading's subheadings", async () => {
		const editor = await opened(body)
		const outline = docxOutline(editor)

		expect(outline.entries.map(entry => entry.text)).toEqual(["Alpha", "Alpha sub", "Beta", "Gamma"])
		expect(outlineEntryAt(outline, 0)).toBe(0)
		expect(outlineEntryAt(outline, (outline.entries[1]?.pos ?? 0) + 3)).toBe(1)
		expect(outlineEntryAt(outline, (outline.entries[2]?.pos ?? 0) - 1)).toBe(1)
		expect(outlineEntryAt(outline, editor.state.doc.content.size)).toBe(3)
		expect(outlineSectionEnd(outline, 0)).toBe(2)
		expect(outlineSectionEnd(outline, 1)).toBe(2)
		expect(outlineSectionEnd(outline, 3)).toBe(4)
		editor.dispose()
	})

	it("moves a heading with its content, before another heading or to the end", async () => {
		const editor = await opened(body)

		expect(moveOutlineEntry(editor, docxOutline(editor), 2, 0)).toBe(true)
		expect(paragraphs(editor)).toEqual(["Beta", "b1", "Alpha", "a1", "Alpha sub", "a2", "Gamma", "c1"])
		expect(editor.state.selection.$from.parent.textContent).toBe("Beta")

		// Alpha (with Alpha sub) to the end.
		const outline = docxOutline(editor)

		expect(moveOutlineEntry(editor, outline, 1, outline.entries.length)).toBe(true)
		expect(paragraphs(editor)).toEqual(["Beta", "b1", "Gamma", "c1", "Alpha", "a1", "Alpha sub", "a2"])
		expect(editor.state.selection.$from.parent.textContent).toBe("Alpha")
		editor.dispose()
	})

	it("refuses a place within what moves, and an outline the document has left", async () => {
		const editor = await opened(body)
		const outline = docxOutline(editor)

		expect(moveOutlineEntry(editor, outline, 0, 1)).toBe(false)
		expect(moveOutlineEntry(editor, outline, 0, 2)).toBe(false)
		expect(canMoveOutlineEntry(outline, 0)).toBe(true)

		editor.dispatch(editor.state.tr.insertText("x", 1))
		expect(moveOutlineEntry(editor, outline, 2, 0)).toBe(false)
		expect(paragraphs(editor)[0]).toBe("xAlpha")
		editor.dispose()
	})

	it("lists a paragraph given a heading style the file does not define yet", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: p("Plain") + p("Text") }))

		editor.select({ pos: 1, affinity: 1, page: 0, line: 0, atom: false })
		expect(await editor.execute({ type: "style.set", style: "heading2" })).toBe(true)
		expect(docxOutline(editor).entries.map(entry => [entry.level, entry.text])).toEqual([[1, "Plain"]])
		editor.dispose()
	})

	it("gives a built-in heading style defined without an outline level, and one based on it, its level", async () => {
		const styles = STYLES_PART(
			'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
				'<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="Heading 3"/><w:basedOn w:val="Normal"/></w:style>' +
				'<w:style w:type="paragraph" w:styleId="Mine"><w:name w:val="Mine"/><w:basedOn w:val="Heading3"/></w:style>'
		)
		const { editor } = await pagedEditor(
			buildDocx({
				body: p("Three", '<w:pStyle w:val="Heading3"/>') + p("Derived", '<w:pStyle w:val="Mine"/>') + p("Plain"),
				parts: [styles],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			})
		)

		expect(docxOutline(editor).entries.map(entry => [entry.level, entry.text])).toEqual([
			[2, "Three"],
			[2, "Derived"]
		])
		editor.dispose()
	})

	it("takes a style that sets body text over a heading, and one based on it, for body text", async () => {
		const styles = STYLES_PART(
			'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
				'<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>' +
				'<w:style w:type="paragraph" w:styleId="TOCHeading"><w:name w:val="TOC Heading"/><w:basedOn w:val="Heading1"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr></w:style>' +
				'<w:style w:type="paragraph" w:styleId="Mine"><w:name w:val="Mine"/><w:basedOn w:val="TOCHeading"/></w:style>' +
				'<w:style w:type="paragraph" w:styleId="Listed"><w:name w:val="Listed"/><w:basedOn w:val="TOCHeading"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>' +
				'<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="TOCHeading"/></w:style>'
		)
		const numbering = NUMBERING_PART(
			'<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
		)
		const list = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					h1("One") +
					p("Contents", '<w:pStyle w:val="TOCHeading"/>') +
					p("Derived", '<w:pStyle w:val="Mine"/>') +
					p("Item", `<w:pStyle w:val="TOCHeading"/>${list}`) +
					p("Styled item", '<w:pStyle w:val="Listed"/>') +
					h2("Two"),
				parts: [styles, numbering],
				relationships: [
					{ id: "rIdS", type: "styles", target: "styles.xml" },
					{ id: "rIdN", type: "numbering", target: "numbering.xml" }
				]
			})
		)

		// A built-in heading keeps its own level whatever it is based on.
		expect(docxOutline(editor).entries.map(entry => [entry.level, entry.text])).toEqual([
			[0, "One"],
			[1, "Two"]
		])
		editor.dispose()
	})

	it("gives a style an edit added its heading level whatever the spacing and case of its name", async () => {
		const editor = await opened(p("Odd", '<w:pStyle w:val="Odd"/>') + p("Plain"))

		editor.body.session.context.newStyles.set("Odd", "  Heading   3 ")
		expect(docxOutline(editor).entries.map(entry => [entry.level, entry.text])).toEqual([[2, "Odd"]])
		editor.dispose()
	})

	it("lists a heading's text as shown: tabs as spaces, fields by their result, deleted content left out", async () => {
		const heading = (runs: string): string => `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${runs}</w:p>`
		const deleted = (runs: string): string => `<w:del w:id="9" w:author="A" w:date="2024-01-01T00:00:00Z">${runs}</w:del>`
		const editor = await opened(
			heading("<w:r><w:t>2.1</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>Scope</w:t></w:r>") +
				p("text") +
				heading('<w:fldSimple w:instr=" TITLE "><w:r><w:t>Report title</w:t></w:r></w:fldSimple>') +
				heading(
					"<w:r><w:t>Kept</w:t></w:r>" +
						deleted(
							'<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:delInstrText xml:space="preserve"> TITLE </w:delInstrText></w:r>' +
								'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:delText>Gone</w:delText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'
						) +
						deleted("<w:r><w:tab/></w:r>")
				)
		)
		const outline = docxOutline(editor)

		expect(outline.entries.map(entry => entry.text)).toEqual(["2.1 Scope", "Report title", "Kept"])

		const field = outline.entries[1]

		if (field === undefined) throw new Error("no field heading")

		expect(goToOutlineEntry(editor, outline, field)).toBe(true)
		expect(editor.state.selection.from).toBe(field.pos + 1)
		expect(await docxWordCount(editor)).toMatchObject({ words: 2 + 1 + 2 + 1, characters: 9 + 4 + 12 + 4 })
		editor.dispose()
	})

	it("does not move a heading inside a table", async () => {
		const table = `<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${h1("In table")}</w:tc></w:tr></w:tbl>`
		const editor = await opened(h1("Top") + table + p("after"))
		const outline = docxOutline(editor)

		expect(outline.entries.map(entry => entry.text)).toEqual(["Top", "In table"])
		expect(canMoveOutlineEntry(outline, 1)).toBe(false)
		expect(moveOutlineEntry(editor, outline, 1, 0)).toBe(false)
		editor.dispose()
	})
})
