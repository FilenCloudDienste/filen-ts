import { readFileSync } from "node:fs"
import { NodeSelection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { DocxEditorSession, docxSchema } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { DocxVerifyError, prepareDocxSave, saveDocx, serializeDocx, type CheckInput } from "@filen/office/core/docx/write"
import { joinBytes } from "@filen/office/core/opc"
import { parseXml } from "@filen/office/core/xml"
import { textboxChecks } from "../core/docx/write/checks/textbox"
import { textboxCopies } from "../core/docx/write/nested"
import { drawingsSelection } from "../core/docx/objects/group"
import { openBytes } from "./docxEditFixtures"
import { pngHeader } from "./fuzz/ops/drawings"
import { buildDocx, p } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

const decoder = new TextDecoder()
const nodes = docxSchema.nodes
const FIXTURES = new URL("./fixtures/", import.meta.url).pathname

// ---- documents -------------------------------------------------------------------------------------------

function content(text: string, paraId?: string): string {
	return `<w:txbxContent><w:p${paraId === undefined ? "" : ` w14:paraId="${paraId}"`}><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent>`
}

// A text box as Word 16 writes one: a wps shape in mc:Choice, the same content in the VML of mc:Fallback.
function textbox(
	text: string,
	options: { fallbackText?: string; linkedId?: string; fallback?: boolean; paraId?: string | undefined } = {}
): string {
	const choice =
		'<w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>' +
		'<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		'<wp:extent cx="2743200" cy="914400"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapSquare wrapText="bothSides"/>' +
		'<wp:docPr id="3" name="Text Box 3"/><wp:cNvGraphicFramePr/>' +
		'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>' +
		'<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2743200" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>' +
		`<wps:txbx${options.linkedId === undefined ? "" : ` id="${options.linkedId}"`}>${content(text, options.paraId)}</wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>`

	if (options.fallback === false) return `<w:r>${choice}</w:r>`

	const fallback =
		'<w:pict><v:shape id="Text Box 3" o:spid="_x0000_s1026" type="#_x0000_t202" style="position:absolute;margin-left:0;margin-top:0;width:216pt;height:72pt;z-index:251659264">' +
		`<v:textbox>${content(options.fallbackText ?? text, options.paraId)}</v:textbox><w10:wrap type="square"/></v:shape></w:pict>`

	return `<w:r><mc:AlternateContent><mc:Choice Requires="wps">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent></w:r>`
}

const NS =
	'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
	'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
	'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
	'xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w10="urn:schemas-microsoft-com:office:word" ' +
	'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" mc:Ignorable="w14"'

// `first`: sections before the last one, which then refers to no header of its own.
function docx(body: string, header?: string, first?: string): Uint8Array {
	const sectPr = `<w:sectPr>${header === undefined || first !== undefined ? "" : '<w:headerReference w:type="default" r:id="rIdH"/>'}<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`

	return buildDocx({
		document: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${first ?? ""}${body}${sectPr}</w:body></w:document>`,
		...(header === undefined
			? {}
			: {
					relationships: [{ id: "rIdH", type: "header", target: "header1.xml" }],
					parts: [
						{
							name: "word/header1.xml",
							contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml",
							data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr ${NS}>${header}</w:hdr>`
						}
					]
				})
	})
}

const BOXED = docx(`<w:p>${textbox("Inside the box")}<w:r><w:t>Body text holding the box.</w:t></w:r></w:p>${p("After")}`)

// ---- helpers ---------------------------------------------------------------------------------------------

function textboxStory(editor: PagedEditor, index = 0): number {
	const story = editor.edits.model.stories.filter(entry => entry?.kind === "textbox")[index]

	if (story === undefined) throw new Error("no text box")

	return story.index
}

function enterBox(editor: PagedEditor, index = 0): void {
	expect(editor.enterStory(textboxStory(editor, index), 0)).toBe(true)
	expect(editor.session.readOnly).toBe(false)
}

async function save(editor: PagedEditor, pkg: Parameters<typeof saveDocx>[0]["pkg"]): Promise<Uint8Array> {
	await settleAll(editor)

	const result = await saveDocx({ pkg, context: editor.body.session.context, sessions: editor.sessions })

	return result.bytes as Uint8Array
}

async function documentXml(bytes: Uint8Array, name = "word/document.xml"): Promise<string> {
	const opened = await openBytes(bytes)

	return decoder.decode(await opened.pkg.opc.read(name))
}

function boxes(xml: string): string[] {
	return [...xml.matchAll(/<w:txbxContent>.*?<\/w:txbxContent>/g)].map(match => match[0])
}

async function sameLayout(editor: PagedEditor, bytes: Uint8Array): Promise<void> {
	await settleAll(editor)
	expect(pageDigest(editor.layout)).toEqual(await savedDigest(bytes))
}

// ---- tests -----------------------------------------------------------------------------------------------

describe("docx text box editing", () => {
	it("opens text boxes editable, except linked ones and those whose copies do not match up", async () => {
		const opened = await openBytes(
			docx(
				`<w:p>${textbox("one")}${textbox("two", { fallback: false })}${textbox("three", { linkedId: "1" })}</w:p>` +
					'<w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="9" name="Next"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:spPr/><wps:linkedTxbx id="1" seq="1"/><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
			)
		)
		const reasons = opened.model.stories
			.filter(story => story.kind === "textbox")
			.map(story => new DocxEditorSession(opened.context, { story }).snapshot().readOnlyReasons)

		expect(reasons).toEqual([[], [], ["linkedTextbox"]])

		const part = opened.model.parts[0]

		if (part === undefined) throw new Error("no part")

		// A Fallback with more text boxes than its Choice cannot be matched up.
		const mismatched = await openBytes(
			docx(
				`<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:inline><wp:extent cx="1" cy="1"/><wp:docPr id="2" name="B"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:spPr/><wps:txbx>${content("x")}</wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice><mc:Fallback><w:pict><v:rect><v:textbox>${content("x")}</v:textbox></v:rect><v:rect><v:textbox>${content("y")}</v:textbox></v:rect></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>`
			)
		)
		const box = mismatched.model.stories.find(story => story.kind === "textbox")

		if (box === undefined) throw new Error("no text box")

		expect(new DocxEditorSession(mismatched.context, { story: box }).snapshot().readOnlyReasons).toEqual(["textboxFallback"])
		expect(textboxCopies(part, part.node(opened.model.stories.find(story => story.kind === "textbox")?.item ?? -1))).toHaveLength(1)
	})

	it("writes an edited text box into its mc:Choice and its VML fallback alike", async () => {
		const { editor, pkg } = await pagedEditor(BOXED)

		enterBox(editor)
		editor.dispatch(editor.session.state.tr.insertText("Edited: ", 1))

		const bytes = await save(editor, pkg)
		const xml = await documentXml(bytes)
		const written = boxes(xml)

		expect(written).toHaveLength(2)
		expect(written[0]).toContain("Edited: Inside the box")
		expect(written[1]).toBe(written[0])
		expect(xml).toContain("<mc:Fallback>")
		expect(xml).toContain("Body text holding the box.")

		const reopened = await openBytes(bytes)
		const story = reopened.model.stories.find(entry => entry.kind === "textbox")

		if (story === undefined) throw new Error("no text box")

		expect(new DocxEditorSession(reopened.context, { story }).state.doc.textContent).toBe("Edited: Inside the box")
		await sameLayout(editor, bytes)

		// Undone, the document is its source again.
		expect(await editor.execute({ type: "history.undo" })).toBe(true)
		expect(await documentXml(await save(editor, pkg))).toBe(await documentXml(BOXED))
	})

	it("writes the same fallback copy at every save of a session", async () => {
		const { editor, pkg } = await pagedEditor(BOXED)

		enterBox(editor)
		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, 1)))
		// A picture in the box: its drawing id is renumbered in the copy.
		expect(await editor.execute({ type: "image.insert", media: editor.addMedia(pngHeader(96, 48)) as number })).toBe(true)
		editor.exitStory()

		const first = await documentXml(await save(editor, pkg))

		expect(boxes(first)).toHaveLength(2)
		expect(await documentXml(await save(editor, pkg))).toBe(first)
	})

	// The fallback copy's revisions are renumbered from the save's own count, which the other revisions it writes
	// take theirs from too: never one id twice.
	it("numbers tracked changes in a text box's fallback apart from the save's others", async () => {
		const { editor, pkg } = await pagedEditor(BOXED)

		editor.body.session.context.identity.author = "Author"
		expect(await editor.execute({ type: "review.track", on: true })).toBe(true)
		// One deletion across two paragraphs: one change, two w:del.
		editor.dispatch(editor.state.tr.delete(4, editor.state.doc.content.size - 3))
		enterBox(editor)
		editor.dispatch(editor.session.state.tr.insertText("Boxed ", 1))
		editor.exitStory()

		const xml = await documentXml(await save(editor, pkg))
		const ids = [...xml.matchAll(/<w:(?:ins|del) w:id="(\d+)"/g)].map(match => match[1])

		expect(ids.length).toBeGreaterThanOrEqual(3)
		expect(new Set(ids).size).toBe(ids.length)
	})

	it("saves what is numbered after a save gave a text box's fallback the highest ids", async () => {
		// At the start of the text box entered, else at the end of the body.
		const place = (editor: PagedEditor): number => (editor.session === editor.body.session ? editor.state.doc.content.size - 1 : 1)
		const tracked = async (editor: PagedEditor): Promise<void> => {
			editor.body.session.context.identity.author = "Author"
			expect(await editor.execute({ type: "review.track", on: true })).toBe(true)
			editor.dispatch(editor.session.state.tr.insertText("New ", place(editor)))
		}
		const picture = async (editor: PagedEditor): Promise<void> => {
			const { doc, tr } = editor.session.state

			editor.dispatch(tr.setSelection(TextSelection.create(doc, place(editor))))
			expect(await editor.execute({ type: "image.insert", media: editor.addMedia(pngHeader(96, 48)) as number })).toBe(true)
		}

		for (const edit of [tracked, picture]) {
			const first = await pagedEditor(BOXED)

			enterBox(first.editor)
			await edit(first.editor)

			const again = await pagedEditor(await save(first.editor, first.pkg))

			await edit(again.editor)

			const xml = await documentXml(await save(again.editor, again.pkg))

			for (const ids of [/<w:ins w:id="(\d+)"/g, /<wp:docPr id="(\d+)"/g]) {
				const found = [...xml.matchAll(ids)].map(match => match[1])

				expect(new Set(found).size).toBe(found.length)
			}

			expect(xml.match(edit === tracked ? /<w:ins / : /<pic:pic/g)?.length).toBeGreaterThan(0)
		}
	})

	it("saves a bookmark added beside a text box whose fallback holds the highest bookmark id", async () => {
		const marked = (id: number) =>
			`<w:txbxContent><w:p><w:bookmarkStart w:id="${id}" w:name="Boxed"/><w:r><w:t>Text</w:t></w:r><w:bookmarkEnd w:id="${id}"/></w:p></w:txbxContent>`
		let id = 5
		const { editor, pkg } = await pagedEditor(
			docx(p("Body") + `<w:p>${textbox("Text").replace(/<w:txbxContent>.*?<\/w:txbxContent>/g, () => marked(id++))}</w:p>`)
		)

		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 3)))
		expect(await editor.execute({ type: "bookmark.add", name: "Mine" })).toBe(true)
		expect(await documentXml(await save(editor, pkg))).toContain('<w:bookmarkStart w:id="7" w:name="Mine"/>')
	})

	it("writes a text box edited together with the paragraph holding it, and with the shape resized", async () => {
		const { editor, pkg } = await pagedEditor(BOXED)

		enterBox(editor)
		editor.dispatch(editor.session.state.tr.insertText("Boxed ", 1))
		await settleAll(editor)
		editor.exitStory()

		const doc = editor.session.state.doc
		let drawing = -1

		doc.descendants((node, pos) => {
			if (node.type === nodes.drawing) drawing = pos

			return drawing < 0
		})

		editor.dispatch(editor.session.state.tr.insertText("More ", drawing + 1))
		editor.dispatch(editor.session.state.tr.setSelection(NodeSelection.create(editor.session.state.doc, drawing)))
		expect(await editor.execute({ type: "drawing.resize", cx: 3657600, cy: 1828800 })).toBe(true)
		await settleAll(editor)

		const bytes = await save(editor, pkg)
		const xml = await documentXml(bytes)
		const written = boxes(xml)

		expect(written).toHaveLength(2)
		expect(written[0]).toContain("Boxed Inside the box")
		expect(written[1]).toBe(written[0])
		expect(xml).toContain('<w:t xml:space="preserve">More </w:t></w:r><w:r><w:t>Body text')
		expect(xml).toContain("width:288pt;height:144pt")
		await sameLayout(editor, bytes)

		// Typing in the box again after the paragraph was rewritten.
		enterBox(editor)
		editor.dispatch(editor.session.state.tr.insertText("!", editor.session.state.doc.content.size - 1))

		const again = await save(editor, pkg)

		expect(boxes(await documentXml(again))[1]).toContain("Boxed Inside the box!")
		await sameLayout(editor, again)
	})

	it("saves an edited text box inside a field's result, whose text is not the box's", async () => {
		const run = (content: string): string => `<w:r>${content}</w:r>`
		const { editor, pkg } = await pagedEditor(
			docx(
				`<w:p>${run('<w:fldChar w:fldCharType="begin"/>')}${run("<w:instrText> REF x </w:instrText>")}${run('<w:fldChar w:fldCharType="separate"/>')}` +
					`${run("<w:t>Result</w:t>")}${textbox("Inside the box")}${run('<w:fldChar w:fldCharType="end"/>')}</w:p>`
			)
		)

		expect(editor.state.doc.child(0).firstChild?.attrs["result"]).toBe("Result")
		enterBox(editor)
		editor.dispatch(editor.state.tr.insertText("New: ", 1))

		const bytes = await save(editor, pkg)

		expect(boxes(await documentXml(bytes)).map(box => box.replace(/<[^>]*>/g, ""))).toEqual([
			"New: Inside the box",
			"New: Inside the box"
		])
		await sameLayout(editor, bytes)
	})

	it("edits a text box in a header written with its header", async () => {
		const bytes = docx(p("Body"), `<w:p>${textbox("Header box")}<w:r><w:t>Header</w:t></w:r></w:p>`)
		const { editor, pkg } = await pagedEditor(bytes)

		enterBox(editor)
		editor.dispatch(editor.session.state.tr.insertText("New ", 1))

		const saved = await save(editor, pkg)
		const xml = await documentXml(saved, "word/header1.xml")

		expect(boxes(xml)).toEqual([boxes(xml)[0], boxes(xml)[0]])
		expect(xml).toContain("New Header box")
		await sameLayout(editor, saved)
	})

	it("edits the text boxes of a Word 16 fixture with their fallbacks", async () => {
		const { editor, pkg } = await pagedEditor(new Uint8Array(readFileSync(`${FIXTURES}06-textbox-shape.docx`)))
		const story = textboxStory(editor)

		expect(editor.enterStory(story, -1)).toBe(true)

		expect(editor.session.readOnly).toBe(false)

		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.atEnd(editor.session.state.doc)))
		editor.dispatch(editor.session.state.tr.insertText(" (edited)"))

		const saved = await save(editor, pkg)

		await sameLayout(editor, saved)
	})
})

describe("docx text box content controls", () => {
	// Word repeats a box's controls, ids included, in the VML of mc:Fallback (the corpus's
	// oxpt__HC031-Complicated-Document.docx): the id stays unique per part outside the fallback.
	it("saves a content control inserted into a text box with a VML fallback, its id in both copies", async () => {
		const { editor, pkg } = await pagedEditor(BOXED)

		enterBox(editor)
		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, 3)))
		expect(await editor.execute({ type: "control.insert", kind: "richText" })).toBe(true)

		const written = boxes(await documentXml(await save(editor, pkg)))
		const ids = written.map(box => /<w:sdt><w:sdtPr>.*?<w:id w:val="(-?\d+)"\/>/.exec(box)?.[1])

		expect(written).toHaveLength(2)
		expect(ids[0]).toBeDefined()
		expect(ids[1]).toBe(ids[0])
	})
})

// The text of the only paragraph of the text box `index` replaced ("" empties it).
function setBox(editor: PagedEditor, index: number, text: string): void {
	enterBox(editor, index)

	const { tr, doc } = editor.session.state

	editor.dispatch(text === "" ? tr.delete(1, doc.content.size - 1) : tr.insertText(text, 1, doc.content.size - 1))
	editor.exitStory()
}

describe("docx text boxes that read alike", () => {
	const PARA_IDS = ["1A2B3C01", "1A2B3C02"]
	const cases = [true, false].flatMap(ids => [true, false].map(together => ({ ids, together })))
	const twoBoxes = (ids: boolean, together: boolean): Uint8Array => {
		const [one, two] = PARA_IDS.map((paraId, index) => textbox(`Box ${index}`, { paraId: ids ? paraId : undefined }))

		return docx(
			together
				? `<w:p>${one ?? ""}${two ?? ""}<w:r><w:t>Body</w:t></w:r></w:p>`
				: `<w:p>${one ?? ""}<w:r><w:t>Body</w:t></w:r></w:p><w:p>${two ?? ""}<w:r><w:t>Body</w:t></w:r></w:p>`
		)
	}
	const texts = (xml: string): string[] => boxes(xml).map(box => box.replace(/<[^>]*>/g, ""))

	for (const { ids, together } of cases) {
		const where = `${ids ? "with" : "without"} paragraph ids, in ${together ? "one paragraph" : "two paragraphs"}`

		for (const text of ["Yes", ""]) {
			it(`saves two boxes ${text === "" ? "emptied" : "given one text"}, ${where}`, async () => {
				const { editor, pkg } = await pagedEditor(twoBoxes(ids, together))

				setBox(editor, 0, text)
				setBox(editor, 1, text)
				expect(texts(await documentXml(await save(editor, pkg)))).toEqual([text, text, text, text])
				editor.dispose()
			})
		}

		it(`saves a box made to read like one an earlier save wrote, ${where}`, async () => {
			const first = await pagedEditor(twoBoxes(ids, together))

			setBox(first.editor, 0, "Yes")

			const saved = await save(first.editor, first.pkg)

			first.editor.dispose()

			const { editor, pkg } = await pagedEditor(saved)

			setBox(editor, 1, "Yes")
			expect(texts(await documentXml(await save(editor, pkg)))).toEqual(["Yes", "Yes", "Yes", "Yes"])
			editor.dispose()
		})
	}

	it("tells a box whose branches are alike from one that only its fallback reads like", async () => {
		// The second box has a paragraph id, the first none: the first's branches are both the second's fallback.
		const { editor, pkg } = await pagedEditor(docx(`<w:p>${textbox("Box 0", { paraId: "1A2B3C01" })}${textbox("Box 1")}</w:p>`))

		setBox(editor, 0, "Yes")
		setBox(editor, 1, "Yes")
		expect(texts(await documentXml(await save(editor, pkg)))).toEqual(["Yes", "Yes", "Yes", "Yes"])
		editor.dispose()
	})

	for (const text of ["Yes", ""]) {
		it(`saves a box ${text === "" ? "emptied" : "given text"} that one branch of an untouched box already holds`, async () => {
			// As a program leaves a box it filled in one branch only.
			for (const branches of [
				[text, "{{answer}}"],
				["{{answer}}", text]
			] as const) {
				const untouched = textbox(branches[0], { fallbackText: branches[1] }).replace("<w:r><w:t></w:t></w:r>", "")
				const { editor, pkg } = await pagedEditor(docx(`<w:p>${untouched}${textbox("Box 1")}<w:r><w:t>Body</w:t></w:r></w:p>`))

				setBox(editor, 1, text)

				const saved = await documentXml(await save(editor, pkg))

				expect(saved).toContain(untouched)
				expect(texts(saved).slice(2)).toEqual([text, text])
				editor.dispose()
			}
		})
	}
})

describe("overlapping writes of an edited text box", () => {
	for (const typed of [false, true]) {
		it(`writes both${typed ? ", with typing in the box between their starts" : ""}`, async () => {
			const written = async (prepared: ReturnType<typeof prepareDocxSave>): Promise<string[]> => {
				const part = (await prepared).replace.find(change => change.name === "word/document.xml")

				return part === undefined ? [] : boxes(decoder.decode(await joinBytes(part.bytes))).map(box => box.replace(/<[^>]*>/g, ""))
			}

			// The second write runs whole in the first's first pause, then in its second, and so on.
			for (let at = 1; ; at++) {
				const { editor, pkg } = await pagedEditor(BOXED)
				let second: ReturnType<typeof prepareDocxSave> | undefined
				let pauses = 0

				setBox(editor, 0, "One")
				await settleAll(editor)

				const input = { pkg, context: editor.body.session.context, sessions: editor.sessions }
				const pause = async (): Promise<void> => {
					if (++pauses !== at) return
					if (typed) setBox(editor, 0, "Two")

					second = prepareDocxSave(input)
					await second.catch(() => undefined)
				}

				expect(await written(prepareDocxSave(input, { slicing: { now: () => 0, sliceMs: 0, pause } }))).toEqual(["One", "One"])

				if (second !== undefined) expect(await written(second)).toEqual(typed ? ["Two", "Two"] : ["One", "One"])

				editor.dispose()

				if (second === undefined) {
					expect(at).toBeGreaterThan(2)

					break
				}
			}
		})
	}
})

describe("docx text box checks", () => {
	it("lets a part the save creates keep what the markup it was copied from lacks, and no more", async () => {
		const bare = '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:t>x</w:t></mc:Choice></mc:AlternateContent></w:r></w:p>'
		const source = await openBytes(docx(bare))
		const part = source.model.parts[0]

		if (part === undefined) throw new Error("no part")

		const check = async (body: string): Promise<void> => {
			await textboxChecks[0]?.part?.({ original: source.pkg, context: source.context, changes: {} } as unknown as CheckInput, {
				name: "word/header9.xml",
				part,
				document: parseXml(new TextEncoder().encode(`<w:document ${NS}><w:body>${body}</w:body></w:document>`)),
				skeleton: false
			})
		}

		await expect(check(bare)).resolves.toBeUndefined()
		await expect(check(bare + bare)).rejects.toThrow(/lost its mc:Fallback/)
	})

	it("refuses a rewritten text box that reads differently in its fallback, or is missing from a branch", async () => {
		const { editor, pkg } = await pagedEditor(BOXED)

		setBox(editor, 0, "Yes")
		await settleAll(editor)

		const context = editor.body.session.context
		const changes = await serializeDocx({ pkg, context, sessions: editor.sessions })
		const change = changes.replace.find(entry => entry.name === "word/document.xml")
		const part = context.model.parts[0]

		if (change === undefined || part === undefined) throw new Error("no document")

		const xml = decoder.decode(await joinBytes(change.bytes))
		const check = async (text: string): Promise<void> => {
			await textboxChecks[0]?.part?.({ original: pkg, context, changes } as unknown as CheckInput, {
				name: part.name,
				part,
				document: parseXml(new TextEncoder().encode(text)),
				skeleton: false
			})
		}
		const inFallback = (from: string, to: string): string => {
			const at = xml.lastIndexOf(from)

			return xml.slice(0, at) + to + xml.slice(at + from.length)
		}

		await expect(check(xml)).resolves.toBeUndefined()
		await expect(check(inFallback("<w:t>Yes</w:t>", "<w:t>No</w:t>"))).rejects.toThrow(/reads differently in its mc:Fallback/)
		await expect(check(inFallback("<w:p><w:r><w:t>Yes", '<w:p w:rsidR="00AB12CD"><w:r><w:t>Yes'))).rejects.toThrow(
			/missing from a branch/
		)
		await expect(check(xml.replace(/<mc:AlternateContent>.*<\/mc:AlternateContent>/, ""))).rejects.toThrow(/missing from a branch/)
		editor.dispose()
	})

	it("refuses a rewritten mc:AlternateContent that lost its fallback", async () => {
		const source = await openBytes(BOXED)
		const part = source.model.parts[0]

		if (part === undefined) throw new Error("no part")

		const without = new TextEncoder().encode(
			`<w:document ${NS}><w:body><w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:t>x</w:t></mc:Choice></mc:AlternateContent></w:r></w:p></w:body></w:document>`
		)
		const check = textboxChecks[0]
		const input = { original: source.pkg, context: source.context } as unknown as CheckInput

		await expect(
			(async () => {
				await check?.part?.(input, { name: part.name, part, document: parseXml(without), skeleton: false })
			})()
		).rejects.toBeInstanceOf(DocxVerifyError)
	})
})

describe("docx tracked changes in text boxes not entered", () => {
	const change = (id: number, text: string): string =>
		`<w:ins w:id="${String(id)}" w:author="Bob" w:date="2026-01-01T00:00:00Z"><w:r><w:t>${text}</w:t></w:r></w:ins>`
	// A paragraph holding a text box whose text ends in an insertion.
	const changed = (id: number, options: Parameters<typeof textbox>[1] = {}): string =>
		`<w:p>${textbox(`Box </w:t></w:r>${change(id, "boxed")}<w:r><w:t>.`, options)}<w:r><w:t>Holder</w:t></w:r></w:p>`
	const NEXT_BOX =
		'<w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="9" name="Next"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:spPr/><wps:linkedTxbx id="1" seq="1"/><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
	const FAR = `${p("Intro")}<w:p><w:r><w:br w:type="page"/></w:r></w:p>`

	async function reviewed(body: string, header?: string): Promise<Awaited<ReturnType<typeof pagedEditor>>> {
		const opened = await pagedEditor(docx(body, header))

		opened.context.identity.author = "Ann"
		await settleAll(opened.editor)

		return opened
	}

	const enabled = (editor: PagedEditor): boolean[] =>
		(["review.acceptAll", "review.rejectAll", "review.next"] as const).map(type => editor.canExecute(type))

	// The top-level blocks from `from` up to `to` deleted.
	function deleteBlocks(editor: PagedEditor, from: number, to: number): void {
		const { doc, tr } = editor.body.session.state
		const at = (index: number): number => doc.children.slice(0, index).reduce((sum, n) => sum + n.nodeSize, 0)

		editor.dispatch(tr.delete(at(from), at(to)))
	}

	for (const accept of [true, false]) {
		const type = accept ? "review.acceptAll" : "review.rejectAll"

		for (const inBody of [true, false]) {
			it(`${accept ? "accepts" : "rejects"} them all, with changes ${inBody ? "in the body too" : "in no other story"}, as one undo step`, async () => {
				const { editor, pkg } = await reviewed(
					(inBody ? `<w:p>${change(10, "added")}<w:r><w:t>Body</w:t></w:r></w:p>` : "") + FAR + changed(11)
				)

				expect(enabled(editor)).toEqual([true, true, true])
				expect(await editor.execute({ type })).toBe(true)
				await settleAll(editor)
				expect(enabled(editor)).toEqual([false, false, false])

				const xml = await documentXml(await save(editor, pkg))

				expect(xml).not.toContain("<w:ins ")
				expect(boxes(xml)).toHaveLength(2)
				for (const box of boxes(xml)) expect(box.includes("boxed")).toBe(accept)
				expect(xml.includes("added")).toBe(inBody && accept)

				expect(await editor.execute({ type: "history.undo" })).toBe(true)
				expect(editor.canExecute("history.undo")).toBe(false)
				expect((await documentXml(await save(editor, pkg))).match(/<w:ins /g)).toHaveLength(inBody ? 3 : 2)
				editor.dispose()
			})
		}
	}

	it("moves to them", async () => {
		const { editor } = await reviewed(FAR + changed(11))

		expect(editor.execute({ type: "review.next" })).toBe(true)
		expect(editor.activeStory).toBe(textboxStory(editor))
		expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to)).toBe("boxed")
		editor.dispose()
	})

	it("resolves them in a header's text box", async () => {
		const { editor } = await reviewed(p("Body"), changed(11))

		expect(enabled(editor)).toEqual([true, true, true])
		expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
		expect(editor.storySession(textboxStory(editor))?.snapshot().review.revisionCount).toBe(0)
		await settleAll(editor)
		expect(enabled(editor)).toEqual([false, false, false])
		editor.dispose()
	})

	for (const opened of [false, true]) {
		it(`counts a text box ${opened ? "with" : "without"} a session only while the document holds it`, async () => {
			const { editor } = await reviewed(p("One") + changed(11) + p("Two"))

			if (opened) expect(editor.storySession(textboxStory(editor))?.readOnly).toBe(false)

			deleteBlocks(editor, 1, 2)
			expect(enabled(editor)).toEqual([false, false, false])
			expect(await editor.execute({ type: "review.next" })).toBe(false)
			expect(editor.activeStory).toBe(editor.body.session.story.story.index)
			// Typing elsewhere does not bring it back; undoing the deletion does.
			editor.dispatch(editor.state.tr.insertText("x", 1))
			expect(enabled(editor)).toEqual([false, false, false])
			expect(editor.execute({ type: "history.undo" })).toBe(true)
			expect(editor.execute({ type: "history.undo" })).toBe(true)
			expect(enabled(editor)).toEqual([true, true, true])
			editor.dispatch(editor.state.tr.insertText("x", 1))
			expect(enabled(editor)).toEqual([true, true, true])
			expect(editor.sessions).toHaveLength(opened ? 2 : 1)
			editor.dispose()
		})
	}

	it("leaves a deleted text box with a session out of a move and of accept all", async () => {
		const { editor } = await reviewed(`<w:p>${change(10, "added")}<w:r><w:t>Body</w:t></w:r></w:p>${changed(11)}${p("Two")}`)
		const box = editor.storySession(textboxStory(editor))
		const body = editor.activeStory

		deleteBlocks(editor, 1, 2)

		for (let k = 0; k < 2; k++) {
			expect(editor.execute({ type: "review.next" })).toBe(true)
			expect(editor.activeStory).toBe(body)
		}

		expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
		expect(enabled(editor)).toEqual([false, false, false])
		expect(box?.snapshot().review.revisionCount).toBe(1)
		editor.dispose()
	})

	it("counts a text box in a table and in a field's result", async () => {
		const table = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr/>${changed(11)}</w:tc></w:tr></w:tbl>`
		const char = (type: string): string => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`
		const field = `<w:p>${char("begin")}<w:r><w:instrText>QUOTE x</w:instrText></w:r>${char("separate")}${changed(11).slice(5, -6)}${char("end")}</w:p>`

		for (const body of [table, field]) {
			const { editor } = await reviewed(body + p("After"))

			expect(enabled(editor)).toEqual([true, true, true])
			deleteBlocks(editor, 0, 1)
			expect(enabled(editor)).toEqual([false, false, false])
			editor.dispose()
		}
	})

	it("counts a text box put into a group and taken out of one", async () => {
		const drawings = (editor: PagedEditor): number[] => {
			const out: number[] = []

			editor.state.doc.descendants((node, pos) => {
				if (node.type === nodes.drawing) out.push(pos)
			})

			return out
		}
		const command = async (editor: PagedEditor, type: "drawing.group" | "drawing.ungroup"): Promise<void> => {
			const selection = drawingsSelection(editor.state.doc, drawings(editor))

			if (selection === undefined) throw new Error("no drawings")

			editor.dispatch(editor.state.tr.setSelection(selection))
			expect(await editor.execute({ type })).toBe(true)
			await settleAll(editor)
			// Counted without a session of its own.
			expect(enabled(editor)).toEqual([true, true, true])
			expect(editor.sessions).toHaveLength(1)
		}
		const accepted = async (opened: Awaited<ReturnType<typeof reviewed>>): Promise<void> => {
			expect(await opened.editor.execute({ type: "review.acceptAll" })).toBe(true)

			const xml = await documentXml(await save(opened.editor, opened.pkg))

			expect(xml).not.toContain("<w:ins ")
			expect(xml.match(/boxed/g)).toHaveLength(2)
			opened.editor.dispose()
		}
		const body = changed(11, { fallback: false }) + changed(12, { fallback: false })
		const made = await reviewed(body)

		await command(made.editor, "drawing.group")

		const source = await pagedEditor(await save(made.editor, made.pkg))

		await accepted(made)
		source.context.identity.author = "Ann"
		await settleAll(source.editor)
		await command(source.editor, "drawing.ungroup")
		expect(drawings(source.editor)).toHaveLength(2)
		await accepted(source)
	})

	it("resolves them in the text box of a header copied while unlinking it", async () => {
		const reference = '<w:headerReference w:type="default" r:id="rIdH"/>'
		const shared = docx(
			p("Second"),
			changed(11),
			`<w:p><w:pPr><w:sectPr>${reference}</w:sectPr></w:pPr><w:r><w:t>First</w:t></w:r></w:p>`
		)
		const { editor, pkg, context } = await pagedEditor(shared)

		context.identity.author = "Ann"
		await settleAll(editor)
		editor.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)))
		expect(await editor.execute({ type: "header.edit" })).toBe(true)
		expect(await editor.execute({ type: "header.linkToPrevious" })).toBe(true)
		await settleAll(editor)
		expect(editor.edits.model.stories.filter(story => story?.kind === "textbox")).toHaveLength(2)
		expect(enabled(editor)).toEqual([true, true, true])
		expect(await editor.execute({ type: "review.acceptAll" })).toBe(true)
		expect(enabled(editor)).toEqual([false, false, false])

		const saved = await save(editor, pkg)

		for (const name of ["word/header1.xml", "word/header2.xml"]) {
			const xml = await documentXml(saved, name)

			expect(xml).not.toContain("<w:ins ")
			expect(xml.match(/boxed/g)).toHaveLength(2)
		}

		editor.dispose()
	})

	it("counts them for their text box, not for the header holding it", async () => {
		const own = p("Own").replace("</w:p>", `${change(12, "header")}</w:p>`)

		for (const inHeader of [false, true]) {
			const { editor } = await reviewed(p("Body"), changed(11, { linkedId: "1" }) + NEXT_BOX + (inHeader ? own : ""))

			// The text box is view-only.
			expect(enabled(editor)).toEqual([inHeader, inHeader, true])
			expect(await editor.execute({ type: "review.acceptAll" })).toBe(inHeader)
			expect(enabled(editor)).toEqual([false, false, true])
			editor.dispose()
		}
	})

	it("leaves view-only text boxes to next and previous", async () => {
		const linked = changed(11, { linkedId: "1" }) + NEXT_BOX
		const locked = `<w:sdt><w:sdtPr><w:lock w:val="contentLocked"/></w:sdtPr><w:sdtContent>${changed(11)}</w:sdtContent></w:sdt>${p("After")}`

		for (const body of [linked, locked]) {
			const { editor } = await reviewed(body)

			expect(enabled(editor)).toEqual([false, false, true])
			expect(await editor.execute({ type: "review.acceptAll" })).toBe(false)
			expect(editor.execute({ type: "review.next" })).toBe(true)
			expect(editor.activeStory).toBe(textboxStory(editor))
			expect(editor.session.readOnly).toBe(true)
			editor.exitStory()
			// Entered or not.
			expect(enabled(editor)).toEqual([false, false, true])
			editor.dispose()
		}

		// In a header no session has been made for.
		const { editor } = await pagedEditor(docx(p("Body"), locked))

		expect(editor.sessions).toHaveLength(1)
		expect(enabled(editor)).toEqual([false, false, true])
		expect(await editor.execute({ type: "review.acceptAll" })).toBe(false)
		editor.dispose()
	})
})
