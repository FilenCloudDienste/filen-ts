import { unzipSync } from "fflate"
import { closeHistory } from "prosemirror-history"
import type { Node } from "prosemirror-model"
import { NodeSelection, TextSelection, type Selection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxPackage } from "@filen/office/core/docx"
import { docxSchema, type DocxEditContext, type DocxEditorCommand, type DocxEditorSession } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { drawingsSelection } from "../core/docx/objects/group"
import { RESOLVE_BULK } from "../core/docx/review/accept"
import { docxComments } from "../core/docx/review/comments"
import { docxNotes } from "../core/docx/stories/notes"
import { clipboardMemory } from "../react/docx/edit/clipboard"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"
import { png } from "./presentationObjectsFixtures"

// What the last copy or cut brings back, in its story and in others: content controls whole, drawings while nothing
// else stands for them.

const nodes = docxSchema.nodes
const SEPARATORS =
	'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
	'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
const PICTURE =
	'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="457200" cy="228600"/><wp:docPr id="7" name="Picture 7"/>' +
	'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="a.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
	'<pic:blipFill><a:blip r:embed="rIdPic"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="457200" cy="228600"/></a:xfrm>' +
	'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
// A text box holding `inner` in a paragraph.
const boxed = (inner: string): string =>
	'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
	'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>' +
	'<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
	'<wp:extent cx="2743200" cy="914400"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapSquare wrapText="bothSides"/>' +
	'<wp:docPr id="3" name="Text Box 3"/><wp:cNvGraphicFramePr/>' +
	'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>' +
	'<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2743200" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>' +
	`<wps:txbx><w:txbxContent><w:p>${inner}</w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`
const BOX = boxed("<w:r><w:t>Boxed</w:t></w:r>")
const MEDIA = {
	relationships: [{ id: "rIdPic", type: "image", target: "media/a.png" }],
	parts: [
		{ name: "word/media/a.png", data: png(48, 24) },
		{
			name: "word/_rels/footnotes.xml.rels",
			data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdPic" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/a.png"/></Relationships>'
		}
	]
}
const NOTED: SyntheticDocx = {
	...MEDIA,
	footnotes: `${SEPARATORS}<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> Note text</w:t></w:r></w:p></w:footnote>`
}

async function run(editor: PagedEditor, command: DocxEditorCommand): Promise<boolean> {
	const result = await editor.execute(command)

	await settleAll(editor)

	return result
}

function drawings(doc: Node): { pos: number; node: Node }[] {
	const out: { pos: number; node: Node }[] = []

	doc.descendants((node, pos) => {
		if (node.type === nodes.drawing) out.push({ pos, node })

		return !node.isLeaf
	})

	return out
}

async function savedParts(opened: { editor: PagedEditor; pkg: DocxPackage; context: DocxEditContext }): Promise<(name: string) => string> {
	await settleAll(opened.editor)

	const bytes = (await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })).bytes as Uint8Array
	const files = unzipSync(bytes)

	expect(pageDigest(opened.editor.layout)).toEqual(await savedDigest(bytes))

	return name => (files[name] === undefined ? "" : new TextDecoder().decode(files[name]))
}

describe("a pasted content control in a line", () => {
	const text = (value: string): string => `<w:r><w:t>${value}</w:t></w:r>`
	const control = (inner: string): string =>
		`<w:p><w:r><w:t xml:space="preserve">Hi </w:t></w:r><w:sdt><w:sdtPr><w:alias w:val="N"/><w:id w:val="77"/></w:sdtPr><w:sdtContent>${inner}</w:sdtContent></w:sdt></w:p>`
	const controls = (xml: string): string[] => xml.match(/<w:sdt>.*?<\/w:sdt>/gs) ?? []
	// Copies (or cuts) the first paragraph's content.
	const copyFirst = (editor: PagedEditor, cut: boolean): void => {
		const body = editor.body.session
		const memory = clipboardMemory(editor)

		body.dispatch(body.state.tr.setSelection(TextSelection.create(body.state.doc, 1, body.state.doc.child(0).nodeSize - 1)))

		if (cut) {
			memory.cutting(body, () => "T")
			body.dispatch(body.state.tr.deleteSelection())
		} else memory.remember(body, body.state.selection.content(), "T", undefined)
	}
	// Pastes it at the end of the story being edited.
	const pasteLast = (editor: PagedEditor): void => {
		const session = editor.session

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, session.state.doc.content.size - 1)))

		const taken = clipboardMemory(editor).take(editor, session, { text: "T" })

		if (taken?.tr === undefined) throw new Error("nothing pasted")

		expect(docxNotes(editor).pasted(taken.tr)).toBe(true)
		expect(session.dispatch(taken.tr)).toBe(true)
	}

	it("stays one control around its note reference", async () => {
		for (const cut of [false, true]) {
			for (const inner of [
				`${text("one")}<w:r><w:footnoteReference w:id="1"/></w:r>${text("two")}`,
				`${text("one")}<w:r><w:footnoteReference w:id="1"/></w:r>`
			]) {
				const opened = await pagedEditor(buildDocx({ ...NOTED, body: control(inner) + p("Outro") }))
				const { editor } = opened

				copyFirst(editor, cut)
				pasteLast(editor)

				const found = controls((await savedParts(opened))("word/document.xml"))

				expect(found).toHaveLength(cut ? 1 : 2)
				for (const one of found) expect(one.match(/<w:footnoteReference /g)).toHaveLength(1)

				editor.dispose()
			}
		}
	})

	it("stays one control around the anchors of a comment a cut moves into a header", async () => {
		const opened = await pagedEditor(
			buildDocx({
				body:
					control(
						`${text("one")}<w:commentRangeStart w:id="0"/>${text("mid")}<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>${text("two")}`
					) +
					p("Outro") +
					'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
				headers: { rIdH: p("Head") },
				comments: '<w:comment w:id="0" w:author="Bo"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'
			})
		)
		const { editor, context } = opened
		const story = context.model.stories.find(entry => entry.kind === "header")

		copyFirst(editor, true)
		expect(editor.enterStory(story?.index ?? -1, -1)).toBe(true)
		pasteLast(editor)

		const found = controls((await savedParts(opened))("word/header1.xml"))

		expect(found).toHaveLength(1)
		for (const anchor of ["commentRangeStart", "commentRangeEnd", "commentReference"]) expect(found[0]).toContain(`<w:${anchor} `)

		editor.dispose()
	})
})

describe("a picture cut and pasted into another story", () => {
	const note = (id: number, content: string): string =>
		`<w:footnote w:id="${String(id)}"><w:p><w:r><w:footnoteRef/></w:r>${content}<w:r><w:t>Note ${String(id)}</w:t></w:r></w:p></w:footnote>`
	const reference = (id: number): string => `<w:r><w:footnoteReference w:id="${String(id)}"/></w:r>`

	// Cuts the first drawing of `from`, pastes it at the end of `into` and tells whether it went in.
	const movePicture = (editor: PagedEditor, from: DocxEditorSession, into: DocxEditorSession): boolean => {
		const memory = clipboardMemory(editor)
		let at = -1

		from.state.doc.descendants((node, pos) => {
			if (node.type === docxSchema.nodes.drawing && at < 0) at = pos
		})
		from.dispatch(from.state.tr.setSelection(NodeSelection.create(from.state.doc, at)))
		memory.cutting(from, () => "T")
		from.dispatch(from.state.tr.deleteSelection())
		into.dispatch(into.state.tr.setSelection(TextSelection.atEnd(into.state.doc)))

		const taken = memory.take(editor, into, { text: "T" })

		expect(taken?.leftOut).toBe(taken?.tr === undefined)

		return taken?.tr !== undefined && into.dispatch(taken.tr)
	}

	it("goes into another note or a text box of its part", async () => {
		const noted = await pagedEditor(
			buildDocx({
				...NOTED,
				body: `<w:p><w:r><w:t>One</w:t></w:r>${reference(1)}${reference(2)}</w:p>`,
				footnotes: SEPARATORS + note(1, PICTURE) + note(2, "")
			})
		)
		const [first, second] = noted.editor.edits.model.stories
			.filter(story => story.kind === "footnote" && story.noteType === "normal")
			.map(story => noted.editor.storySession(story.index))

		if (first === undefined || second === undefined) throw new Error("no notes")

		expect(movePicture(noted.editor, first, second)).toBe(true)

		const notes = (await savedParts(noted))("word/footnotes.xml")

		expect(notes.match(/<w:drawing>/g)).toHaveLength(1)
		expect(notes.indexOf("<w:drawing>")).toBeGreaterThan(notes.indexOf("Note 2"))
		noted.editor.dispose()

		const shaped = await pagedEditor(
			buildDocx({
				body: `<w:p>${PICTURE}<w:r><w:t>One</w:t></w:r></w:p><w:p>${BOX}<w:r><w:t>Two</w:t></w:r></w:p>`,
				relationships: [{ id: "rIdPic", type: "image", target: "media/a.png" }],
				parts: [{ name: "word/media/a.png", data: png(48, 24) }]
			})
		)
		const box = shaped.editor.storySession(shaped.editor.edits.model.stories.find(story => story.kind === "textbox")?.index ?? -1)

		if (box === undefined) throw new Error("no text box")

		expect(movePicture(shaped.editor, shaped.editor.body.session, box)).toBe(true)

		const read = await savedParts(shaped)
		const body = read("word/document.xml")

		expect(body.match(/<w:drawing>/g)).toHaveLength(2)
		expect(body).toMatch(/<w:txbxContent>.*Boxed.*<w:drawing>.*<\/w:txbxContent>/)
		expect(read("word/media/a.png")).not.toBe("")
		shaped.editor.dispose()
	})

	it("goes out of a text box into the text around it or another one", async () => {
		for (const target of ["same paragraph", "body", "text box"] as const)
			for (const whole of [false, true]) {
				const inner = `<w:r><w:t>Boxed</w:t></w:r>${PICTURE}<w:r><w:t>end</w:t></w:r>`
				const opened = await pagedEditor(
					buildDocx({
						body: `<w:p>${boxed(inner)}<w:r><w:t>One</w:t></w:r></w:p>${p("Two")}<w:p>${BOX}<w:r><w:t>Three</w:t></w:r></w:p>`,
						relationships: [{ id: "rIdPic", type: "image", target: "media/a.png" }],
						parts: [{ name: "word/media/a.png", data: png(48, 24) }]
					})
				)
				const { editor } = opened
				const boxes = editor.edits.model.stories
					.filter(story => story.kind === "textbox")
					.map(story => editor.storySession(story.index))
				const [from, other] = boxes
				const into = target === "text box" ? other : editor.body.session

				if (from === undefined || into === undefined) throw new Error("no text box")

				const memory = clipboardMemory(editor)
				const at = drawings(from.state.doc)[0]?.pos ?? -1

				// Alone, or with text beside it.
				from.dispatch(
					from.state.tr.setSelection(
						whole ? TextSelection.create(from.state.doc, at - 2, at + 1) : NodeSelection.create(from.state.doc, at)
					)
				)
				memory.cutting(from, () => "T")
				from.dispatch(from.state.tr.deleteSelection())
				into.dispatch(
					into.state.tr.setSelection(
						target === "same paragraph"
							? TextSelection.create(into.state.doc, into.state.doc.child(0).nodeSize - 1)
							: TextSelection.atEnd(into.state.doc)
					)
				)

				const taken = memory.take(editor, into, { text: "T" })

				expect(taken?.leftOut).toBe(false)
				expect(taken?.tr !== undefined && into.dispatch(taken.tr)).toBe(true)
				expect((await savedParts(opened))("word/document.xml").match(/<w:drawing>/g)).toHaveLength(3)
				editor.dispose()
			}
	})

	it("leaves a floating drawing out of a text box", async () => {
		const opened = await pagedEditor(
			buildDocx({ body: `<w:p>${BOX}<w:r><w:t>One</w:t></w:r></w:p><w:p>${BOX}<w:r><w:t>Two</w:t></w:r></w:p>` })
		)
		const box = opened.editor.storySession(opened.editor.edits.model.stories.findLast(story => story.kind === "textbox")?.index ?? -1)

		if (box === undefined) throw new Error("no text box")

		expect(movePicture(opened.editor, opened.editor.body.session, box)).toBe(false)
		opened.editor.dispose()
	})
})

describe("drawings with parts or stories of their own cut and pasted", () => {
	const MEMBER = (id: number, x: number): string =>
		`<wps:wsp><wps:cNvPr id="${String(id)}" name="Shape ${String(id)}"/><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="${String(x)}" y="0"/><a:ext cx="457200" cy="457200"/></a:xfrm>` +
		'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:bodyPr/></wps:wsp>'
	const GROUP =
		'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		'<wp:extent cx="1371600" cy="457200"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="9" name="Group 9"/><wp:cNvGraphicFramePr/>' +
		'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"><wpg:wgp><wpg:cNvGrpSpPr/>' +
		'<wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1371600" cy="457200"/><a:chOff x="0" y="0"/><a:chExt cx="1371600" cy="457200"/></a:xfrm></wpg:grpSpPr>' +
		`${MEMBER(10, 0)}${MEMBER(11, 914400)}</wpg:wgp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`

	it("go back once, while nothing written from the same source stands", async () => {
		const { editor, pkg, context } = await pagedEditor(buildDocx({ body: `<w:p>${GROUP}<w:r><w:t>One</w:t></w:r></w:p>${p("Two")}` }))
		const session = editor.body.session
		const memory = clipboardMemory(editor)
		const select = (from: number, to?: number): void => {
			const selection = drawingsSelection(
				session.state.doc,
				drawings(session.state.doc)
					.slice(from, to)
					.map(entry => entry.pos)
			)

			if (selection === undefined) throw new Error("no drawing")

			session.dispatch(session.state.tr.setSelection(selection))
		}
		const cut = (from: number, to?: number): void => {
			select(from, to)
			memory.cutting(session, () => "T")
			session.dispatch(session.state.tr.deleteSelection())
		}
		// Whether everything cut went in.
		const paste = (): boolean => {
			session.dispatch(session.state.tr.setSelection(TextSelection.atEnd(session.state.doc)))

			const taken = memory.take(editor, session, { text: "T" })

			return taken?.tr !== undefined && session.dispatch(taken.tr) && !taken.leftOut
		}
		// The document saves with `count` drawings.
		const holds = async (count: number): Promise<void> => {
			await settleAll(editor)
			expect(drawings(session.state.doc)).toHaveLength(count)
			await saveDocx({ pkg, context, sessions: editor.sessions })
		}

		cut(0)
		await holds(0)
		expect(paste()).toBe(true)
		await holds(1)
		expect(paste()).toBe(false)

		// Back where it was and come apart: the group stays out, a member moves.
		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(await run(editor, { type: "history.undo" })).toBe(true)

		const whole = session.state.doc

		select(0)
		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)
		expect(paste()).toBe(false)
		await holds(2)
		cut(0, 1)
		await holds(1)
		expect(paste()).toBe(true)
		await holds(2)

		// The group whole again: the member stays out.
		while (!session.state.doc.eq(whole)) expect(await run(editor, { type: "history.undo" })).toBe(true)

		await holds(1)
		expect(paste()).toBe(false)

		// A new text box.
		session.dispatch(session.state.tr.setSelection(TextSelection.atEnd(session.state.doc)))
		expect(await run(editor, { type: "textBox.insert", text: "Box" })).toBe(true)
		cut(1)
		expect(paste()).toBe(true)
		await holds(2)
		expect(paste()).toBe(false)
		await holds(2)
		editor.dispose()
	})
})

describe("a cut whose comment was deleted after it was undone", () => {
	it("is pasted as a copy, without the comment and a drawing that stands again", async () => {
		const text = (value: string): string => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`

		for (const added of [false, true]) {
			for (const picture of [false, true]) {
				const inner = `${text("mid")}${picture ? PICTURE : ""}`
				const opened = await pagedEditor(
					buildDocx({
						...MEDIA,
						body: `<w:p>${text("Alpha")}${added ? inner : `<w:commentRangeStart w:id="0"/>${inner}<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>`}${text("beta")}</w:p>${p("Second")}`,
						...(added
							? {}
							: { comments: '<w:comment w:id="0" w:author="Bo"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>' })
					})
				)
				const { editor } = opened
				const session = editor.body.session
				const memory = clipboardMemory(editor)
				const select = (from: number, to: number): void => {
					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
				}

				opened.context.identity.author = "Ann Lee"

				if (added) {
					select(6, picture ? 10 : 9)
					expect(await run(editor, { type: "comment.add", text: "Mine" })).toBe(true)
				}

				const id = docxComments(editor).threads()[0]?.id ?? ""

				select(3, session.state.doc.child(0).nodeSize - 3)
				memory.cutting(session, () => "T")
				session.dispatch(closeHistory(session.state.tr.deleteSelection()))
				expect(await run(editor, { type: "history.undo" })).toBe(true)
				expect(await run(editor, { type: "comment.delete", id })).toBe(true)
				select(session.state.doc.content.size - 1, session.state.doc.content.size - 1)

				const taken = memory.take(editor, session, { text: "T" })

				if (taken?.tr === undefined) throw new Error("nothing pasted")

				expect(taken.leftOut).toBe(picture)
				expect(session.dispatch(taken.tr)).toBe(true)
				expect(session.state.doc.lastChild?.textContent).toBe("Secondphamidbe")
				expect(docxComments(editor).threads()).toEqual([])

				const xml = (await savedParts(opened))("word/document.xml")

				expect(xml.match(/<w:drawing>/g) ?? []).toHaveLength(picture ? 1 : 0)
				expect(xml).not.toContain("<w:comment")
				editor.dispose()
			}
		}
	})
})

describe("a text box holding range markers cut and pasted", () => {
	const text = (value: string): string => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`
	const MARKED = boxed(`<w:bookmarkStart w:id="5" w:name="here"/>${text("Boxed")}<w:bookmarkEnd w:id="5"/>`)
	const COMMENTS = '<w:comment w:id="0" w:author="Bo"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'
	const commented = (inner: string): string =>
		`<w:commentRangeStart w:id="0"/>${inner}<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>`

	// The saved body: its bookmark stands once, in `boxes` text boxes' content or outside them.
	const saved = async (opened: Awaited<ReturnType<typeof pagedEditor>>, boxes: number, inside: boolean): Promise<string> => {
		const xml = (await savedParts(opened))("word/document.xml")

		expect(xml.match(/<w:txbxContent>/g) ?? []).toHaveLength(boxes)
		for (const marker of ["bookmarkStart", "bookmarkEnd"]) expect(xml.match(new RegExp(`<w:${marker} `, "g"))).toHaveLength(1)
		expect(/<w:txbxContent>.*<w:bookmarkStart .*<\/w:txbxContent>/s.test(xml)).toBe(inside)

		return xml
	}
	const cut = (editor: PagedEditor, session: DocxEditorSession, selection: Selection): void => {
		session.dispatch(session.state.tr.setSelection(selection))
		clipboardMemory(editor).cutting(session, () => "T")
		session.dispatch(session.state.tr.deleteSelection())
	}
	const paste = (editor: PagedEditor, session: DocxEditorSession, pos: number): boolean => {
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, pos)))

		const taken = clipboardMemory(editor).take(editor, session, { text: "T" })

		return taken?.tr !== undefined && session.dispatch(taken.tr) && !taken.leftOut
	}

	it("takes them along and leaves none behind", async () => {
		for (const how of ["alone", "text", "paragraph"] as const) {
			for (const place of ["back", "last"] as const) {
				const opened = await pagedEditor(
					buildDocx({ body: `${p("Intro")}<w:p>${text("Alpha")}${MARKED}${text("beta")}</w:p>${p("Second")}` })
				)
				const { editor } = opened
				const session = editor.body.session
				const doc = session.state.doc
				const at = drawings(doc)[0]?.pos ?? -1
				const start = doc.child(0).nodeSize

				cut(
					editor,
					session,
					how === "alone"
						? NodeSelection.create(doc, at)
						: how === "text"
							? TextSelection.create(doc, at - 1, at + 2)
							: TextSelection.create(doc, 1, start + doc.child(1).nodeSize + 1)
				)
				await saved(opened, 0, false)

				const without = session.state.doc

				expect(paste(editor, session, place === "back" ? session.state.selection.from : without.content.size - 1)).toBe(true)
				await saved(opened, 1, true)

				const pasted = session.state.doc

				expect(await run(editor, { type: "history.undo" })).toBe(true)
				expect(session.state.doc.eq(without)).toBe(true)
				await saved(opened, 0, false)
				expect(await run(editor, { type: "history.redo" })).toBe(true)
				expect(session.state.doc.eq(pasted)).toBe(true)
				await saved(opened, 1, true)

				// Moved again.
				cut(editor, session, NodeSelection.create(session.state.doc, drawings(session.state.doc)[0]?.pos ?? -1))
				await saved(opened, 0, false)
				expect(paste(editor, session, 1)).toBe(true)
				await saved(opened, 1, true)
				editor.dispose()
			}
		}
	})

	it("leaves them in the text when it is deleted after its own text was edited", async () => {
		for (const how of ["delete", "paste"] as const) {
			const opened = await pagedEditor(buildDocx({ body: `<w:p>${text("Alpha")}${MARKED}${text("beta")}</w:p>${p("Second")}` }))
			const { editor } = opened
			const session = editor.body.session
			const box = editor.storySession(editor.edits.model.stories.find(story => story.kind === "textbox")?.index ?? -1)

			if (box === undefined) throw new Error("no text box")

			box.dispatch(box.state.tr.insertText("New ", 2))
			await saved(opened, 1, true)
			cut(editor, session, NodeSelection.create(session.state.doc, drawings(session.state.doc)[0]?.pos ?? -1))
			await saved(opened, 0, false)

			if (how === "paste") {
				expect(paste(editor, session, 1)).toBe(true)
				expect(await saved(opened, 1, true)).toContain("New ")
			}

			editor.dispose()
		}
	})

	it("takes a bookmark set anew since the cut back with it, and stays out where another one has its name now", async () => {
		for (const removed of [false, true])
			for (const tracked of [false, true]) {
				const opened = await pagedEditor(buildDocx({ body: `<w:p>${text("Alpha")}${MARKED}${text("beta")}</w:p>${p("Second")}` }))
				const { editor } = opened
				const session = editor.body.session

				opened.context.identity.author = "Ann"
				cut(editor, session, NodeSelection.create(session.state.doc, drawings(session.state.doc)[0]?.pos ?? -1))

				// Deleted first, the new one is another bookmark of the name.
				if (removed) expect(await run(editor, { type: "bookmark.delete", name: "here" })).toBe(true)

				session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, 2, 4)))
				expect(await run(editor, { type: "bookmark.add", name: "here" })).toBe(true)
				opened.context.review.tracking = tracked
				expect(paste(editor, session, session.state.doc.content.size - 1)).toBe(!removed)
				await saved(opened, removed ? 0 : 1, !removed)
				editor.dispose()
			}
	})

	it("goes back with a comment that moves", async () => {
		const opened = await pagedEditor(
			buildDocx({ body: `<w:p>${text("Alpha")}${commented(MARKED)}${text("beta")}</w:p>${p("Second")}`, comments: COMMENTS })
		)
		const { editor } = opened
		const session = editor.body.session

		cut(editor, session, TextSelection.create(session.state.doc, 3, session.state.doc.child(0).nodeSize - 3))
		await saved(opened, 0, false)
		expect(paste(editor, session, session.state.doc.content.size - 1)).toBe(true)
		expect((await saved(opened, 1, true)).match(/<w:commentReference /g)).toHaveLength(1)
		editor.dispose()
	})

	it("goes when its tracked paste is rejected or its tracked deletion accepted", async () => {
		for (const others of [0, RESOLVE_BULK + 2]) {
			const more = Array.from({ length: others }, (_, k) =>
				p(`More ${String(k)}`).replace(
					"</w:p>",
					`<w:ins w:id="${String(100 + k)}" w:author="Ada" w:date="2026-01-01T10:00:00Z">${text("new")}</w:ins></w:p>`
				)
			).join("")

			for (const how of ["paste", "deletion", "part"] as const) {
				// "part": the bookmark's end stands after the box.
				const box = how === "part" ? boxed(`<w:bookmarkStart w:id="5" w:name="here"/>${text("Boxed")}`) : MARKED
				const opened = await pagedEditor(
					buildDocx({
						body: `<w:p>${text("Alpha")}${box}${text("beta")}${how === "part" ? '<w:bookmarkEnd w:id="5"/>' : ""}</w:p>${p("Second")}${more}`
					})
				)
				const { editor, context } = opened
				const session = editor.body.session
				const at = drawings(session.state.doc)[0]?.pos ?? -1

				context.identity.author = "Ann Lee"

				if (how === "paste") cut(editor, session, NodeSelection.create(session.state.doc, at))

				expect(await run(editor, { type: "review.track", on: true })).toBe(true)

				if (how === "paste") expect(paste(editor, session, 8)).toBe(true)
				else session.dispatch(session.state.tr.delete(at, at + 1))

				expect(drawings(session.state.doc)).toHaveLength(1)
				expect(await run(editor, { type: how === "paste" ? "review.rejectAll" : "review.acceptAll" })).toBe(true)
				expect(drawings(session.state.doc)).toEqual([])
				expect(session.state.doc.child(0).textContent).toBe("Alphabeta")

				const xml = new TextDecoder().decode(
					unzipSync((await saveDocx({ pkg: opened.pkg, context, sessions: editor.sessions })).bytes as Uint8Array)[
						"word/document.xml"
					]
				)

				expect(xml).not.toContain("<w:txbxContent>")
				for (const marker of ["bookmarkStart", "bookmarkEnd"])
					expect(xml.match(new RegExp(`<w:${marker} `, "g")) ?? [], `${how} ${marker}`).toHaveLength(how === "part" ? 1 : 0)

				editor.dispose()
			}
		}
	})

	it("stays out of another text box, whose text and comment go in", async () => {
		const opened = await pagedEditor(
			buildDocx({
				body: `<w:p>${text("Alpha")}${commented(`${text("mid")}${MARKED}`)}${text("beta")}</w:p><w:p>${BOX}${text("Two")}</w:p>`,
				comments: COMMENTS
			})
		)
		const { editor } = opened
		const session = editor.body.session
		const box = editor.storySession(editor.edits.model.stories.findLast(story => story.kind === "textbox")?.index ?? -1)

		if (box === undefined) throw new Error("no text box")

		cut(editor, session, TextSelection.create(session.state.doc, 3, session.state.doc.child(0).nodeSize - 3))
		expect(paste(editor, box, box.state.doc.content.size - 1)).toBe(false)
		expect(box.state.doc.textContent).toBe("Boxedphamidbe")
		expect(await saved(opened, 1, false)).toMatch(/<w:txbxContent>.*<w:commentReference .*<\/w:txbxContent>/s)
		editor.dispose()
	})
})
