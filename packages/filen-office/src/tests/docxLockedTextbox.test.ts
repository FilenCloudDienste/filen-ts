import { describe, expect, it } from "vitest"
import { bytesSource, joinBytes, OpcPackage } from "@filen/office/core/opc"
import { encodeUtf8 } from "@filen/office/core/xml"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx, serializeDocx, verifyDocxParts } from "@filen/office/core/docx/write"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// A text box edited in a container that also holds a locked block: the container is written as its source bytes
// with the text box spliced in, the locked block among them byte for byte.

const decoder = new TextDecoder()

const run = (inner: string): string => `<w:r>${inner}</w:r>`
const content = (text: string): string => `<w:txbxContent>${p(text)}</w:txbxContent>`
const BOX =
	'<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:inline><wp:extent cx="2743200" cy="914400"/>' +
	'<wp:docPr id="3" name="Text Box 3"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
	'<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2743200" cy="914400"/></a:xfrm>' +
	`<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:txbx>${content("Inside")}</wps:txbx><wps:bodyPr/></wps:wsp>` +
	"</a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice><mc:Fallback><w:pict>" +
	`<v:shape id="Text Box 3" style="width:216pt;height:72pt"><v:textbox>${content("Inside")}</v:textbox></v:shape></w:pict>` +
	"</mc:Fallback></mc:AlternateContent></w:r></w:p>"

const control = (lock: string, inner: string): string => `<w:sdt><w:sdtPr>${lock}</w:sdtPr><w:sdtContent>${inner}</w:sdtContent></w:sdt>`
const LOCKED = control('<w:id w:val="5"/><w:lock w:val="sdtContentLocked"/>', p("Locked one") + p("Locked two"))
const FIELD =
	`<w:p>${run('<w:fldChar w:fldCharType="begin"/>')}${run('<w:instrText xml:space="preserve"> IF 1 = 1 </w:instrText>')}` +
	`${run('<w:fldChar w:fldCharType="separate"/>')}${run("<w:t>Locked one</w:t>")}</w:p>` +
	`<w:p>${run("<w:t>Locked two</w:t>")}${run('<w:fldChar w:fldCharType="end"/>')}</w:p>`
const alternate = (choice: string): string =>
	`<mc:AlternateContent><mc:Choice Requires="${choice}">${p("Locked one")}</mc:Choice>` +
	`<mc:Fallback>${p("Locked two")}${p("Locked three")}</mc:Fallback></mc:AlternateContent>`
const CUSTOM = `<w:customXml w:element="a">${p("Locked one")}</w:customXml>`

const TABLE = (first: string, second: string): string =>
	'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid>' +
	`<w:tr><w:tc><w:tcPr/>${first}</w:tc><w:tc><w:tcPr/>${second}</w:tc></w:tr></w:tbl>`
const CONTAINERS: Readonly<Record<string, (locked: string) => string>> = {
	table: locked => TABLE(BOX, locked + p("Free")),
	"table, the locked block first": locked => TABLE(locked + p("Free"), BOX),
	"content control": locked => control('<w:id w:val="7"/>', BOX + locked + p("Free"))
}
const BLOCKS: Readonly<Record<string, string>> = {
	"a content-locked control": LOCKED,
	"a field spanning paragraphs": FIELD,
	"alternate content read from its choice": alternate("wps"),
	"alternate content read from its fallback": alternate("unknown"),
	"a custom XML wrapper": CUSTOM,
	"two locked blocks": alternate("wps") + LOCKED
}

async function open(body: string): Promise<Awaited<ReturnType<typeof pagedEditor>>> {
	const opened = await pagedEditor(buildDocx({ body: body + p("After") }))
	const box = opened.editor.edits.model.stories.find(story => story?.kind === "textbox")

	expect(opened.editor.enterStory(box?.index ?? -1, 0)).toBe(true)
	expect(opened.editor.session.readOnly).toBe(false)
	opened.editor.dispatch(opened.editor.session.state.tr.insertText("Edited: ", 1))
	await settleAll(opened.editor)

	return opened
}

const lockedBlocks = (editor: PagedEditor): number => {
	let count = 0

	editor.body.session.state.doc.descendants(node => {
		if (node.type.name === "locked_block") count++
	})

	return count
}

describe("docx text box beside a locked block", () => {
	it.each(Object.keys(CONTAINERS).flatMap(container => Object.keys(BLOCKS).map(block => [block, container] as const)))(
		"saves the text box, %s in the same %s kept",
		async (block, container) => {
			const body = (CONTAINERS[container] as (locked: string) => string)(BLOCKS[block] ?? "")
			const { editor, pkg } = await open(body)

			expect(lockedBlocks(editor)).toBeGreaterThan(0)

			const result = await saveDocx({ pkg, context: editor.body.session.context, sessions: editor.sessions })
			const xml = decoder.decode(await (await OpcPackage.open(bytesSource(result.bytes as Uint8Array))).read("word/document.xml"))

			expect(xml).toContain(
				body.replaceAll(content("Inside"), "<w:txbxContent><w:p><w:r><w:t>Edited: Inside</w:t></w:r></w:p></w:txbxContent>")
			)
			editor.dispose()
		}
	)

	it.each([
		["its text", "Locked two", "Locked 2nd"],
		["its properties", '<w:id w:val="5"/>', '<w:id w:val="6"/>'],
		["a paragraph taken out of it", p("Locked two"), ""],
		["a paragraph added to it", p("Locked two"), p("Locked two") + p("Locked two")]
	])("refuses a locked block written with %s changed", async (_name, from, to) => {
		const { editor, pkg } = await open(TABLE(BOX, LOCKED + p("Free")))
		const context = editor.body.session.context
		const changes = await serializeDocx({ pkg, context, sessions: editor.sessions })
		const changed = async (bytes: Parameters<typeof joinBytes>[0]): Promise<Uint8Array> => {
			const xml = decoder.decode(await joinBytes(bytes))

			expect(xml.split(from)).toHaveLength(2)

			return encodeUtf8(xml.replace(from, to))
		}

		await expect(verifyDocxParts({ original: pkg, context, changes })).resolves.toBeUndefined()
		await expect(
			verifyDocxParts({
				original: pkg,
				context,
				changes: {
					...changes,
					replace: await Promise.all(
						changes.replace.map(async part =>
							part.name === "word/document.xml" ? { ...part, bytes: await changed(part.bytes) } : part
						)
					),
					stories: await Promise.all(
						changes.stories.map(async story => ({
							...story,
							output: { ...story.output, bytes: await changed(story.output.bytes) }
						}))
					)
				},
				checks: []
			})
		).rejects.toMatchObject({ reason: "content" })
		editor.dispose()
	})
})
