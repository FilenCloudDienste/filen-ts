import type { Node as ProseMirrorNode } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { bytesSource, OpcPackage } from "@filen/office/core/opc"
import { canDeleteBookmark, canRenameBookmark, sessionBookmarks, type DocxEditContext } from "@filen/office/core/docx/edit"
import { saveDocx } from "@filen/office/core/docx/write"
import { docxBookmarks, type PagedEditor } from "@filen/office/core/docx/paged"
import type { DocxPackage } from "@filen/office/core/docx"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// Bookmarks whose markers stand between blocks (as Word writes them around whole paragraphs), inside bytes kept as
// they are, or in another story than the one being edited.

const decoder = new TextDecoder()

interface Opened {
	readonly editor: PagedEditor
	readonly pkg: DocxPackage
	readonly context: DocxEditContext
}

async function open(spec: SyntheticDocx): Promise<Opened> {
	const opened = await pagedEditor(buildDocx(spec))

	await settleAll(opened.editor)

	return opened
}

async function saved(opened: Opened, name = "word/document.xml"): Promise<string> {
	const { bytes } = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

	if (bytes === undefined) throw new Error("not saved")

	return decoder.decode(await (await OpcPackage.open(bytesSource(bytes))).read(name))
}

const start = (name: string, id = "4"): string => `<w:bookmarkStart w:id="${id}" w:name="${name}"/>`
const end = (id = "4"): string => `<w:bookmarkEnd w:id="${id}"/>`
const paragraph = (before: string, text: string, after = ""): string => `<w:p>${before}<w:r><w:t>${text}</w:t></w:r>${after}</w:p>`
const table = (inner: string, after = ""): string =>
	`<w:tbl><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>${inner}</w:tc></w:tr>${after}</w:tbl>`

function names(editor: PagedEditor): string[] {
	return docxBookmarks(editor).map(bookmark => bookmark.name)
}

describe("bookmarks with markers between blocks", () => {
	it("deletes them with both markers, saved and undone in one step, other markers of the same place kept", async () => {
		const cases: readonly (readonly [string, string])[] = [
			["end between paragraphs", `${paragraph(start("Whole"), "One")}${end()}${p("Two")}`],
			["start between paragraphs", `${p("One")}${start("Whole")}${paragraph("", "Two", end())}`],
			["both between paragraphs", `${p("Zero")}${start("Whole")}${p("One")}${end()}${p("Two")}`],
			["end after the last block", `${start("Whole")}${p("One")}${end()}`],
			["in a cell", table(`${start("Whole")}${p("One")}${end()}${p("Two")}`) + p("Three")],
			["end at a table's end", table(paragraph(start("Whole"), "One"), end()) + p("Two")],
			[
				"next to others",
				`${start("Other", "5")}${start("Whole")}<w:commentRangeStart w:id="4"/>${p("One")}${end()}${end("5")}<w:commentRangeEnd w:id="4"/>${p("Two")}`
			]
		]

		for (const [label, body] of cases) {
			const opened = await open({ body })
			const { editor } = opened
			const text = editor.session.state.doc.textContent
			const others = names(editor).filter(name => name !== "Whole")

			expect(names(editor), label).toContain("Whole")
			expect(
				names(editor).every(name => canDeleteBookmark(editor, name)),
				label
			).toBe(true)
			expect(editor.execute({ type: "bookmark.delete", name: "Whole" }), label).toBe(true)
			expect(names(editor), label).toEqual(others)
			expect(editor.session.state.doc.textContent, label).toBe(text)

			const xml = await saved(opened)

			expect(xml, label).not.toContain("Whole")
			expect(xml.match(/<w:bookmarkStart /gu)?.length ?? 0, label).toBe(others.length)
			expect(xml.match(/<w:bookmarkEnd /gu)?.length ?? 0, label).toBe(others.length)
			expect(xml.includes("<w:commentRangeStart"), label).toBe(body.includes("<w:commentRangeStart"))
			expect(xml.includes("<w:commentRangeEnd"), label).toBe(body.includes("<w:commentRangeEnd"))
			expect(editor.execute({ type: "history.undo" }), label).toBe(true)
			expect(names(editor), label).toContain("Whole")
			expect((await saved(opened)).match(/<w:bookmarkEnd /gu)?.length, label).toBe(others.length + 1)
		}
	})

	it("moves one with Add, and renames one whose start is in a paragraph only", async () => {
		const opened = await open({
			body: `${paragraph(start("Whole"), "One")}${end()}${start("Later", "5")}${p("Two")}${end("5")}${p("Three")}`
		})
		const { editor } = opened
		const session = editor.session

		expect(names(editor).map(name => canRenameBookmark(editor, name))).toEqual([true, false])
		expect(editor.execute({ type: "bookmark.rename", name: "Whole", to: "Part" })).toBe(true)
		expect(editor.execute({ type: "bookmark.rename", name: "Later", to: "Sooner" })).toBe(false)

		const three = session.state.doc.content.size - 6

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, three, three + 5)))
		expect(editor.execute({ type: "bookmark.add", name: "Later" })).toBe(true)
		expect(
			sessionBookmarks(session).list.map(bookmark => `${bookmark.name}:${session.state.doc.textBetween(bookmark.from, bookmark.to)}`)
		).toEqual(["Part:One", "Later:Three"])

		const xml = await saved(opened)

		expect(xml.match(/<w:bookmarkStart /gu)).toHaveLength(2)
		expect(xml.match(/<w:bookmarkEnd /gu)).toHaveLength(2)
	})

	it("neither deletes nor renames one with a marker in content kept as bytes", async () => {
		// A block the editor keeps as it is, the start inside it.
		const locked = `<w:customXml w:element="x">${paragraph(start("Kept"), "Locked")}</w:customXml>`
		const opened = await open({ body: `${locked}${paragraph("", "Two", end())}` })
		const { editor } = opened
		let holds: ProseMirrorNode | undefined

		editor.session.state.doc.descendants(node => {
			if (node.type.name === "locked_block") holds = node
		})

		expect(holds).toBeDefined()
		expect(names(editor)).toEqual(["Kept"])
		expect(canDeleteBookmark(editor, "Kept")).toBe(false)
		expect(canRenameBookmark(editor, "Kept")).toBe(false)
		expect(editor.execute({ type: "bookmark.delete", name: "Kept" })).toBe(false)
		expect(editor.execute({ type: "bookmark.rename", name: "Kept", to: "Other" })).toBe(false)
	})
})

describe("bookmarks while another story is edited", () => {
	it("deletes and renames the body's, and the header's own when the body has none of the name", async () => {
		const opened = await open({
			body: `${paragraph(start("First"), "One", end())}${paragraph(start("Second", "5"), "Two", end("5"))}<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>`,
			headers: { rIdH: paragraph(start("InHeader", "9"), "Head", end("9")) }
		})
		const { editor } = opened

		expect(await editor.execute({ type: "header.edit" })).toBe(true)
		await settleAll(editor)

		const header = editor.session

		expect(header).not.toBe(editor.body.session)

		for (const name of ["first", "Second", "InHeader"]) {
			expect(canDeleteBookmark(editor, name), name).toBe(true)
			expect(canRenameBookmark(editor, name), name).toBe(true)
		}

		expect(editor.execute({ type: "bookmark.delete", name: "first" })).toBe(true)
		expect(editor.execute({ type: "bookmark.rename", name: "Second", to: "Renamed" })).toBe(true)
		expect(names(editor)).toEqual(["Renamed"])
		expect(editor.session).toBe(header)
		expect(sessionBookmarks(header).list.map(bookmark => bookmark.name)).toEqual(["InHeader"])
		expect(editor.execute({ type: "bookmark.delete", name: "InHeader" })).toBe(true)
		expect(sessionBookmarks(header).list).toEqual([])

		const xml = await saved(opened)

		expect(xml).toContain('w:name="Renamed"')
		expect(xml).not.toContain("First")
	})

	it("deletes and renames a text box's own only while the text box is edited", async () => {
		const box = `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="2743200" cy="914400"/><wp:docPr id="3" name="Text Box 3"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2743200" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:txbx><w:txbxContent>${paragraph(start("Mark"), "one", end())}${paragraph(start("Second", "5"), "two", end("5"))}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
		const opened = await open({ body: box + p("after") })
		const { editor } = opened

		// The body lists them, inside the drawing's bytes.
		expect(names(editor)).toEqual(["Mark", "Second"])
		expect(canDeleteBookmark(editor, "Mark")).toBe(false)
		expect(canRenameBookmark(editor, "Mark")).toBe(false)
		expect(editor.execute({ type: "bookmark.delete", name: "Mark" })).toBe(false)

		const story = editor.edits.model.stories.find(candidate => candidate.kind === "textbox")

		expect(editor.enterStory(story?.index ?? -1, 0)).toBe(true)
		expect(canDeleteBookmark(editor, "mark")).toBe(true)
		expect(canRenameBookmark(editor, "Second")).toBe(true)
		expect(canDeleteBookmark(editor, "None")).toBe(false)
		expect(editor.execute({ type: "bookmark.delete", name: "Mark" })).toBe(true)
		expect(editor.execute({ type: "bookmark.rename", name: "Second", to: "Renamed" })).toBe(true)
		expect(sessionBookmarks(editor.session).list.map(bookmark => bookmark.name)).toEqual(["Renamed"])
		expect(canDeleteBookmark(editor, "Mark")).toBe(false)
		expect(canRenameBookmark(editor, "Second")).toBe(false)

		const xml = await saved(opened)

		expect(xml).toContain('w:name="Renamed"')
		expect(xml).not.toContain("Mark")
	})
})
