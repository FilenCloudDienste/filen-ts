import { strFromU8, unzipSync } from "fflate"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { decodeUtf8 } from "@filen/office/core/xml"
import { parseDocxEditorCommand } from "@filen/office/core/docx/edit"
import { docxStyleList, docxStyleValues, type PagedEditor } from "@filen/office/core/docx/paged"
import { translateOdt } from "../core/odt/index"
import { bytesSource } from "@filen/office/core/opc"
import { readRtf } from "../core/rtf/index"
import { RtfWriteRefusal } from "../core/rtf/write/out"
import { odtBytes } from "./odtFixtures"
import { editOdt, saveOdt } from "./odtWriteFixtures"
import { editRtf, latin1, saveRtf } from "./rtfWriteFixtures"

// Style definitions edited in files saved in their own format: an RTF file keeps its own styles (its body states
// their formatting at every use) and takes new ones; an ODT file takes changes to its styles.

const RTF = latin1(
	"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}" +
		"{\\stylesheet{\\s0\\f0\\fs24 Normal;}{\\s1\\sbasedon0\\f0\\fs24\\i Lead;}}" +
		"\\pard\\plain\\s1\\f0\\fs24\\i First paragraph\\par\n\\pard\\plain\\f0\\fs24 Second paragraph\\par\n}"
)

async function run(editor: PagedEditor, command: object): Promise<boolean> {
	const parsed = parseDocxEditorCommand(command)

	if (parsed === undefined) throw new Error(`Not a command: ${JSON.stringify(command)}`)

	return await editor.execute(parsed)
}

function idOf(editor: PagedEditor, name: string): string {
	const id = docxStyleList(editor).entries.find(entry => entry.name === name)?.id

	if (id === undefined || id === null) throw new Error(`no style ${name}`)

	return id
}

function selectFirst(editor: PagedEditor): void {
	editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2, 4)))
}

describe("style definitions in RTF", () => {
	it("keeps the file's own styles: Modify refused, listed as kept", async () => {
		const editing = await editRtf(RTF)
		const lead = idOf(editing.editor, "Lead")

		expect(docxStyleList(editing.editor).entries.find(entry => entry.id === lead)?.kept).toBe(true)
		expect(await run(editing.editor, { type: "style.modify", styleId: lead, definition: { bold: true } })).toBe(false)
		// Nothing changed: the file is saved as it was.
		expect((await saveRtf(editing)).bytes).toEqual(RTF)
	})

	it("saves a new style and a change to it, and reads them back", async () => {
		const editing = await editRtf(RTF)

		selectFirst(editing.editor)
		expect(
			await run(editing.editor, { type: "style.create", kind: "paragraph", name: "Callout", definition: { align: "center" } })
		).toBe(true)

		const callout = idOf(editing.editor, "Callout")

		expect(docxStyleList(editing.editor).entries.find(entry => entry.id === callout)?.kept).toBe(false)
		expect(await run(editing.editor, { type: "style.modify", styleId: callout, definition: { bold: true } })).toBe(true)

		const written = await saveRtf(editing)
		const text = strFromU8(written.bytes, true)

		expect(text).toMatch(/\{\\s2[^}]*\\b[^}]*Callout;\}/u)
		expect(text).toContain("{\\s1\\sbasedon0\\f0\\fs24\\i Lead;}")

		const read = await readRtf(written.bytes)

		if (!read.ok) throw new Error(read.reason)

		const files = unzipSync(read.docx)
		const styles = strFromU8(files["word/styles.xml"] ?? new Uint8Array())
		const body = strFromU8(files["word/document.xml"] ?? new Uint8Array())
		const style =
			/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>(?:(?!<\/w:style>).)*?<w:name w:val="Callout"\/>(?:(?!<\/w:style>).)*<\/w:style>/su.exec(
				styles
			)

		if (style === null) throw new Error("no Callout style read back")

		expect(style[0]).toMatch(/<w:jc w:val="center"\/>/u)
		expect(style[0]).toMatch(/<w:b\/>/u)
		// The first paragraph uses it.
		expect(body.indexOf(`<w:pStyle w:val="${style[1]}"/>`)).toBeGreaterThan(-1)
		expect(body.indexOf(`<w:pStyle w:val="${style[1]}"/>`)).toBeLessThan(body.indexOf("First paragraph"))
	})

	it("saves a new style's automatic colour over a coloured base", async () => {
		const editing = await editRtf(
			latin1(
				"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}{\\colortbl;\\red47\\green84\\blue150;}" +
					"{\\stylesheet{\\s0\\f0\\fs24 Normal;}{\\s1\\sbasedon0\\f0\\fs24\\cf1 Lead;}}" +
					"\\pard\\plain\\s1\\f0\\fs24\\cf1 First paragraph\\par\n\\pard\\plain\\f0\\fs24 Second paragraph\\par\n}"
			)
		)
		const lead = idOf(editing.editor, "Lead")

		selectFirst(editing.editor)
		expect(
			await run(editing.editor, {
				type: "style.create",
				kind: "paragraph",
				name: "Callout",
				definition: { basedOn: lead, color: "auto" }
			})
		).toBe(true)
		expect(docxStyleValues(editing.editor, lead)?.color).toBe("2F5496")
		expect(docxStyleValues(editing.editor, idOf(editing.editor, "Callout"))?.color).toBeNull()

		const reopened = await editRtf((await saveRtf(editing)).bytes)

		expect(docxStyleValues(reopened.editor, idOf(reopened.editor, "Lead"))?.color).toBe("2F5496")
		expect(docxStyleValues(reopened.editor, idOf(reopened.editor, "Callout"))?.color).toBeNull()
	})

	it("refuses a changed definition of the file's own style with its own reason", async () => {
		// As a WordprocessingML document's editor would: the change reaches the RTF writer.
		const editing = await editRtf(RTF, { format: "docx" })
		const lead = idOf(editing.editor, "Lead")

		expect(await run(editing.editor, { type: "style.modify", styleId: lead, definition: { bold: true } })).toBe(true)

		const refusal = await saveRtf(editing).then(
			() => undefined,
			(error: unknown) => error
		)

		expect(refusal).toBeInstanceOf(RtfWriteRefusal)
		expect((refusal as RtfWriteRefusal).reason).toBe("styleDefinition")
	})
})

const STYLES =
	'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt" style:font-name="Liberation Serif"/></style:default-style>' +
	'<style:style style:name="Standard" style:family="paragraph" style:class="text"/>' +
	'<style:style style:name="Lead" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties fo:font-style="italic"/></style:style>'

describe("style definitions in ODT", () => {
	it("saves a change to the file's own style and a new style, and reads them back", async () => {
		const editing = await editOdt(
			odtBytes({ styles: STYLES, body: '<text:p text:style-name="Lead">First paragraph</text:p><text:p>Second paragraph</text:p>' })
		)
		const lead = idOf(editing.editor, "Lead")

		expect(docxStyleList(editing.editor).entries.find(entry => entry.id === lead)?.kept).toBe(false)
		expect(await run(editing.editor, { type: "style.modify", styleId: lead, definition: { bold: true } })).toBe(true)
		selectFirst(editing.editor)
		expect(
			await run(editing.editor, { type: "style.create", kind: "paragraph", name: "Callout", definition: { align: "center" } })
		).toBe(true)

		const written = await saveOdt(editing)
		const read = await translateOdt(bytesSource(written.bytes))

		if (!read.ok) throw new Error(read.message)

		const styles = decodeUtf8(read.translation.parts.get("word/styles.xml") as Uint8Array)
		const leadXml = /<w:style [^>]*w:styleId="Lead"[^>]*>.*?<\/w:style>/u.exec(styles)?.[0] ?? ""
		const calloutXml = /<w:style [^>]*>(?:(?!<\/w:style>).)*w:val="Callout"(?:(?!<\/w:style>).)*<\/w:style>/u.exec(styles)?.[0] ?? ""

		expect(leadXml).toContain("<w:b/>")
		expect(leadXml).toContain("<w:i/>")
		expect(calloutXml).toContain('<w:jc w:val="center"/>')
	})

	it("saves an automatic colour over a coloured base, in a changed style and a new one", async () => {
		const styles =
			STYLES.replace('<style:text-properties fo:font-style="italic"/>', '<style:text-properties fo:color="#2f5496"/>') +
			'<style:style style:name="Sub" style:family="paragraph" style:parent-style-name="Lead"/>'
		const editing = await editOdt(
			odtBytes({ styles, body: '<text:p text:style-name="Sub">First paragraph</text:p><text:p>Second paragraph</text:p>' })
		)
		const lead = idOf(editing.editor, "Lead")
		const sub = idOf(editing.editor, "Sub")

		expect(docxStyleValues(editing.editor, sub)?.color).toBe("2F5496")
		expect(await run(editing.editor, { type: "style.modify", styleId: sub, definition: { color: "auto" } })).toBe(true)
		selectFirst(editing.editor)
		expect(
			await run(editing.editor, {
				type: "style.create",
				kind: "paragraph",
				name: "Callout",
				definition: { basedOn: lead, color: "auto" }
			})
		).toBe(true)

		const reopened = await editOdt((await saveOdt(editing)).bytes)

		expect(docxStyleValues(reopened.editor, idOf(reopened.editor, "Lead"))?.color).toBe("2F5496")
		expect(docxStyleValues(reopened.editor, idOf(reopened.editor, "Sub"))?.color).toBeNull()
		expect(docxStyleValues(reopened.editor, idOf(reopened.editor, "Callout"))?.color).toBeNull()
	})
})
