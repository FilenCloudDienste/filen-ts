import { describe, expect, it } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { protectionAvailable, setDocumentProtection, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import { currentNoteOptions, noteNumberFormatsOf, notePositionsOf, noteRestartsOf, noteSectionScopeOf } from "@filen/office/core/docx/paged"
import { translateOdt } from "../core/odt/index"
import { OdtWriteRefusal } from "../core/odt/write/writer"
import { parseXml } from "../core/xml/index"
import { bodyOf } from "../core/odt/write/edited"
import { BLANK_STORY, Meaning } from "../core/odt/write/meaning"
import { odtBytes } from "./odtFixtures"
import { editOdt, saveOdt, zipPartText } from "./odtWriteFixtures"

// Document settings the docx editor changes (ODT save): mirror margins and different even and odd headers are written
// to styles.xml; a note position or editing restriction ODF has no form for is refused by name.

const LAYOUT = (usage: string): string =>
	`<style:page-layout style:name="pm1"${usage}><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2.5cm"/><style:header-style><style:header-footer-properties fo:min-height="0cm" fo:margin-bottom="0.5cm"/></style:header-style></style:page-layout>`

async function settingsOf(bytes: Uint8Array): Promise<string> {
	const read = await translateOdt(bytesSource(bytes))

	if (!read.ok) throw new Error(read.message)

	return decodeUtf8(read.translation.parts.get("word/settings.xml") as Uint8Array)
}

describe("ODT writer settings", () => {
	it("mirrors the page layouts' margins when the edit sets mirror margins", async () => {
		const bytes = odtBytes({ body: "<text:p>One</text:p>", stylesAutomatic: LAYOUT("") })

		expect(await settingsOf(bytes)).not.toContain("<w:mirrorMargins/>")

		const editing = await editOdt(bytes)

		expect(await editing.editor.execute({ type: "page.setup", mirrorMargins: true } as DocxEditorCommand)).toBe(true)

		const written = (await saveOdt(editing)).bytes

		expect(await zipPartText(written, "styles.xml")).toContain('<style:page-layout style:name="pm1" style:page-usage="mirrored">')
		expect(await zipPartText(written, "content.xml")).toBe(await zipPartText(bytes, "content.xml"))
		expect(await settingsOf(written)).toContain("<w:mirrorMargins/>")
	})

	it("reads mirrored pages as mirror margins, and writes them switched off", async () => {
		const bytes = odtBytes({ body: "<text:p>One</text:p>", stylesAutomatic: LAYOUT(' style:page-usage="mirrored"') })

		expect(await settingsOf(bytes)).toContain("<w:mirrorMargins/>")

		const editing = await editOdt(bytes)

		expect(await editing.editor.execute({ type: "page.setup", mirrorMargins: false } as DocxEditorCommand)).toBe(true)

		const written = (await saveOdt(editing)).bytes

		expect(await zipPartText(written, "styles.xml")).toContain('<style:page-layout style:name="pm1">')
		expect(await settingsOf(written)).not.toContain("<w:mirrorMargins/>")
	})

	it("mirrors a page layout the edit also sets up anew", async () => {
		const bytes = odtBytes({ body: "<text:p>One</text:p>", stylesAutomatic: LAYOUT("") })
		const editing = await editOdt(bytes)

		expect(
			await editing.editor.execute({ type: "page.setup", mirrorMargins: true, orientation: "landscape" } as DocxEditorCommand)
		).toBe(true)

		const styles = await zipPartText((await saveOdt(editing)).bytes, "styles.xml")

		expect(styles).toContain('<style:page-layout style:name="pm1" style:page-usage="mirrored">')
		expect(styles).toContain('style:print-orientation="landscape"')
	})

	it("gives left pages an empty header of their own when the edit sets different even and odd headers", async () => {
		const bytes = odtBytes({
			body: "<text:p>One</text:p>",
			stylesAutomatic: LAYOUT(""),
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header><text:p>Head</text:p></style:header><style:footer><text:p>Foot</text:p></style:footer></style:master-page>'
		})
		const editing = await editOdt(bytes)

		expect(await editing.editor.execute({ type: "header.differentOddEven" } as DocxEditorCommand)).toBe(true)

		const written = (await saveOdt(editing)).bytes

		expect(await zipPartText(written, "styles.xml")).toContain(
			// With a paragraph: LibreOffice shows the odd pages' for one without.
			"<style:header><text:p>Head</text:p></style:header><style:header-left><text:p/></style:header-left><style:footer><text:p>Foot</text:p></style:footer><style:footer-left><text:p/></style:footer-left>"
		)
		expect(await settingsOf(written)).toContain("<w:evenAndOddHeaders/>")
	})

	it("shares the header with left pages again when the edit switches different even and odd headers off", async () => {
		const bytes = odtBytes({
			body: "<text:p>One</text:p>",
			stylesAutomatic: LAYOUT(""),
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header><text:p>Odd</text:p></style:header><style:header-left><text:p>Even</text:p></style:header-left></style:master-page>'
		})

		expect(await settingsOf(bytes)).toContain("<w:evenAndOddHeaders/>")

		const editing = await editOdt(bytes)

		expect(await editing.editor.execute({ type: "header.differentOddEven" } as DocxEditorCommand)).toBe(true)

		const written = (await saveOdt(editing)).bytes

		// Taken out: LibreOffice shows one with style:display="false" all the same.
		expect(await zipPartText(written, "styles.xml")).toContain("<style:header><text:p>Odd</text:p></style:header></style:master-page>")
		expect(await settingsOf(written)).not.toContain("<w:evenAndOddHeaders/>")
	})

	it("offers no note position or editing restriction ODF has no form for", async () => {
		const editing = await editOdt(odtBytes({ body: "<text:p>One</text:p>" }))
		const context = editing.opened.context

		expect(notePositionsOf(editing.editor, "footnote")).toEqual(["pageBottom"])
		expect(notePositionsOf(editing.editor, "endnote")).toEqual(["docEnd"])
		expect(currentNoteOptions(editing.editor, "footnote").position).toBe("pageBottom")
		expect(protectionAvailable(context)).toBe(false)

		for (const [kind, position] of [
			["footnote", "beneathText"],
			["endnote", "sectEnd"]
		] as const) {
			expect(await editing.editor.execute({ type: "note.options", kind, scope: "document", position } as DocxEditorCommand)).toBe(
				false
			)
		}

		expect(setDocumentProtection(context, editing.editor.sessions, { edit: "readOnly", formatting: false })).toBe(false)
		expect(context.protectionChange).toBeUndefined()

		// Nothing refused reached the document: it saves.
		await expect(saveOdt(editing)).resolves.toBeDefined()
	})

	it("refuses by name a note position ODF has no form for", async () => {
		const editing = await editOdt(odtBytes({ body: "<text:p>One</text:p>" }), { format: "docx" })

		expect(
			await editing.editor.execute({
				type: "note.options",
				kind: "footnote",
				scope: "document",
				position: "beneathText"
			} as DocxEditorCommand)
		).toBe(true)

		const saved = saveOdt(editing)

		await expect(saved).rejects.toThrow(OdtWriteRefusal)
		await expect(saved).rejects.toThrow("footnotes placed at beneathText have no form in an OpenDocument text")
	})

	it("refuses by name an editing restriction", async () => {
		const editing = await editOdt(odtBytes({ body: "<text:p>One</text:p>" }), { format: "docx" })

		editing.opened.context.protectionChange = { edit: "readOnly", formatting: false }

		await expect(saveOdt(editing)).rejects.toThrow("an editing restriction has no form in an OpenDocument text")
	})

	it("keeps a source's mirrored default page layout on a page set up anew without master pages", async () => {
		const bytes = odtBytes({
			body: "<text:p>One</text:p>",
			styles: '<style:default-page-layout style:page-usage="mirrored"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-left="2cm" fo:margin-right="3cm"/></style:default-page-layout>',
			stylesAutomatic: "",
			masters: ""
		})

		expect(await settingsOf(bytes)).toContain("<w:mirrorMargins/>")

		const editing = await editOdt(bytes)

		expect(await editing.editor.execute({ type: "page.setup", orientation: "landscape" } as DocxEditorCommand)).toBe(true)

		const written = (await saveOdt(editing)).bytes

		expect(await zipPartText(written, "styles.xml")).toMatch(/<style:page-layout[^>]* style:page-usage="mirrored">/u)
		expect(await settingsOf(written)).toContain("<w:mirrorMargins/>")
	})

	it("switches a source's default page layout's mirrored pages, without master pages", async () => {
		for (const [usage, on] of [
			["all", true],
			["mirrored", false]
		] as const) {
			const bytes = odtBytes({
				body: "<text:p>One</text:p>",
				styles: `<style:default-page-layout style:page-usage="${usage}"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-left="2cm" fo:margin-right="3cm"/></style:default-page-layout>`,
				stylesAutomatic: "",
				masters: ""
			})
			const editing = await editOdt(bytes)

			expect(await editing.editor.execute({ type: "page.setup", mirrorMargins: on } as DocxEditorCommand)).toBe(true)

			const written = (await saveOdt(editing)).bytes
			const styles = await zipPartText(written, "styles.xml")

			expect(styles).toContain(on ? '<style:default-page-layout style:page-usage="mirrored">' : "<style:default-page-layout>")
			expect(await settingsOf(written)).toContain(on ? "<w:mirrorMargins/>" : "<w:defaultTabStop")
			if (!on) expect(await settingsOf(written)).not.toContain("<w:mirrorMargins/>")
		}
	})

	it("writes note numbering the edit set as the notes configuration", async () => {
		const bytes = odtBytes({ body: "<text:p>One</text:p>" })

		for (const [kind, options, configuration, read] of [
			[
				"footnote",
				{ format: "lowerRoman", start: 3, restart: "eachPage" },
				'<text:notes-configuration text:note-class="footnote" style:num-format="i" text:start-value="2" text:start-numbering-at="page"/>',
				'<w:footnotePr><w:numFmt w:val="lowerRoman"/><w:numStart w:val="3"/><w:numRestart w:val="eachPage"/></w:footnotePr>'
			],
			[
				"endnote",
				{ format: "upperLetter", start: 2 },
				'<text:notes-configuration text:note-class="endnote" style:num-format="A" text:start-value="1"/>',
				'<w:endnotePr><w:numFmt w:val="upperLetter"/><w:numStart w:val="2"/></w:endnotePr>'
			]
		] as const) {
			const editing = await editOdt(bytes)

			expect(await editing.editor.execute({ type: "note.options", kind, scope: "section", ...options } as DocxEditorCommand)).toBe(
				true
			)

			const written = (await saveOdt(editing)).bytes

			expect(await zipPartText(written, "styles.xml")).toContain(configuration)
			expect(await zipPartText(written, "content.xml")).toBe(await zipPartText(bytes, "content.xml"))
			expect(await settingsOf(written)).toContain(read)
		}
	})

	it("rewrites the source's notes configuration, dropping what the defaults are", async () => {
		const bytes = odtBytes({
			body: "<text:p>One</text:p>",
			styles: '<text:notes-configuration text:note-class="footnote" style:num-format="a" text:start-value="4" text:start-numbering-at="chapter" text:footnotes-position="page"/>'
		})
		const editing = await editOdt(bytes)

		expect(currentNoteOptions(editing.editor, "footnote")).toMatchObject({ format: "lowerLetter", start: 5, restart: "eachSect" })
		expect(
			await editing.editor.execute({
				type: "note.options",
				kind: "footnote",
				scope: "document",
				format: "decimal",
				start: 1,
				restart: "continuous"
			} as DocxEditorCommand)
		).toBe(true)

		const written = (await saveOdt(editing)).bytes

		expect(await zipPartText(written, "styles.xml")).toContain(
			'<text:notes-configuration text:note-class="footnote" text:footnotes-position="page" style:num-format="1" text:start-numbering-at="document"/>'
		)
	})

	it("leaves the other kind's notes configuration as the source has it when one kind is renumbered", async () => {
		const endnotes = '<text:notes-configuration text:note-class="endnote" style:num-format="一, 二, 三, ..." text:start-value="2"/>'
		const footnotes =
			'<text:notes-configuration text:note-class="footnote" style:num-format="*, †, ‡, §, ..." text:start-numbering-at="document"/>'

		for (const [kind, kept] of [
			["footnote", endnotes],
			["endnote", footnotes]
		] as const) {
			const bytes = odtBytes({ body: "<text:p>One</text:p>", styles: endnotes + footnotes })
			const editing = await editOdt(bytes)

			expect(
				await editing.editor.execute({
					type: "note.options",
					kind,
					scope: "document",
					format: "lowerRoman",
					start: 1,
					restart: "continuous"
				} as DocxEditorCommand)
			).toBe(true)

			const styles = await zipPartText((await saveOdt(editing)).bytes, "styles.xml")

			expect(styles).toContain(kept)
			expect(styles).toMatch(new RegExp(`<text:notes-configuration text:note-class="${kind}"[^>]*style:num-format="i"`, "u"))
		}
	})

	it("rewrites only the numbering fields the edit changed, keeping a format the translation could not show", async () => {
		const endnotes = '<text:notes-configuration text:note-class="endnote" style:num-format="一, 二, 三, ..." text:start-value="2"/>'
		const footnotes =
			'<text:notes-configuration text:note-class="footnote" style:num-format="*, †, ‡, §, ..." text:start-numbering-at="document"/>'

		for (const [kind, options, expected] of [
			[
				"endnote",
				{ start: 7 },
				'<text:notes-configuration text:note-class="endnote" style:num-format="一, 二, 三, ..." text:start-value="6"/>'
			],
			[
				"footnote",
				{ restart: "eachPage" },
				'<text:notes-configuration text:note-class="footnote" style:num-format="*, †, ‡, §, ..." text:start-numbering-at="page"/>'
			],
			[
				"footnote",
				{ start: 4 },
				'<text:notes-configuration text:note-class="footnote" style:num-format="*, †, ‡, §, ..." text:start-numbering-at="document" text:start-value="3"/>'
			]
		] as const) {
			const bytes = odtBytes({ body: "<text:p>One</text:p>", styles: endnotes + footnotes })
			const editing = await editOdt(bytes)

			expect(await editing.editor.execute({ type: "note.options", kind, scope: "document", ...options } as DocxEditorCommand)).toBe(
				true
			)

			const styles = await zipPartText((await saveOdt(editing)).bytes, "styles.xml")

			expect(styles).toContain(expected)
			expect(styles).toContain(kind === "footnote" ? endnotes : footnotes)
		}
	})

	it("keeps a source's chapter restart of footnotes while other numbering changes", async () => {
		const bytes = odtBytes({
			body: "<text:p>One</text:p>",
			styles: '<text:notes-configuration text:note-class="footnote" style:num-format="1" text:start-numbering-at="chapter"/>'
		})
		const editing = await editOdt(bytes)

		expect(noteRestartsOf(editing.editor, "footnote")).toEqual(["continuous", "eachSect", "eachPage"])
		expect(
			await editing.editor.execute({
				type: "note.options",
				kind: "footnote",
				scope: "document",
				format: "upperRoman",
				restart: "eachSect"
			} as DocxEditorCommand)
		).toBe(true)

		expect(await zipPartText((await saveOdt(editing)).bytes, "styles.xml")).toContain(
			'<text:notes-configuration text:note-class="footnote" text:start-numbering-at="chapter" style:num-format="I"/>'
		)
	})

	it("numbers notes through every section of an OpenDocument text alike", async () => {
		const bytes = odtBytes({
			body: '<text:p>One</text:p><text:p text:style-name="P1">Two</text:p>',
			automatic: '<style:style style:name="P1" style:family="paragraph" style:master-page-name="Second"/>',
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Second" style:page-layout-name="pm1"/>'
		})
		const editing = await editOdt(bytes)

		expect(noteSectionScopeOf(editing.editor)).toBe(false)
		expect(
			await editing.editor.execute({ type: "note.options", kind: "footnote", scope: "section", start: 5 } as DocxEditorCommand)
		).toBe(true)

		const written = (await saveOdt(editing)).bytes

		expect(await zipPartText(written, "styles.xml")).toContain('text:start-value="4"')
		expect(await settingsOf(written)).toContain('<w:numStart w:val="5"/>')
	})

	it("offers no note numbering ODF has no form for", async () => {
		const editing = await editOdt(odtBytes({ body: "<text:p>One</text:p>" }))

		expect(noteNumberFormatsOf(editing.editor)).toEqual(["decimal", "upperRoman", "lowerRoman", "upperLetter", "lowerLetter"])
		expect(noteRestartsOf(editing.editor, "footnote")).toEqual(["continuous", "eachPage"])
		expect(noteRestartsOf(editing.editor, "endnote")).toEqual(["continuous"])

		for (const options of [
			{ kind: "footnote", format: "chicago" },
			{ kind: "footnote", restart: "eachSect" },
			{ kind: "endnote", format: "decimalEnclosedCircle" },
			{ kind: "endnote", restart: "eachSect" }
		]) {
			expect(await editing.editor.execute({ type: "note.options", scope: "document", ...options } as DocxEditorCommand)).toBe(false)
		}

		await expect(saveOdt(editing)).resolves.toBeDefined()
	})

	it("refuses by name note numbering ODF has no form for", async () => {
		for (const [options, message] of [
			[{ kind: "footnote", format: "chicago" }, "footnotes numbered chicago have no form in an OpenDocument text"],
			[{ kind: "endnote", restart: "eachSect" }, "endnotes restarting eachSect have no form in an OpenDocument text"],
			[{ kind: "footnote", restart: "eachSect" }, "footnotes restarting eachSect have no form in an OpenDocument text"]
		] as const) {
			const editing = await editOdt(odtBytes({ body: "<text:p>One</text:p>" }), { format: "docx" })

			expect(await editing.editor.execute({ type: "note.options", scope: "document", ...options } as DocxEditorCommand)).toBe(true)
			await expect(saveOdt(editing)).rejects.toThrow(message)
		}
	})

	it("writes mirrored pages under the prefix styles.xml binds the style namespace to there", async () => {
		const STYLE = "urn:oasis:names:tc:opendocument:xmlns:style:1.0"
		const bytes = odtBytes({
			body: "<text:p>One</text:p>",
			stylesAutomatic: `<s:page-layout xmlns:s="${STYLE}" xmlns:style="urn:example:other" s:name="pm1"><s:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-left="2cm" fo:margin-right="2.5cm"/></s:page-layout>`
		})
		const editing = await editOdt(bytes)

		expect(await editing.editor.execute({ type: "page.setup", mirrorMargins: true } as DocxEditorCommand)).toBe(true)

		const written = (await saveOdt(editing)).bytes

		expect(await zipPartText(written, "styles.xml")).toContain(
			`<s:page-layout xmlns:s="${STYLE}" xmlns:style="urn:example:other" s:name="pm1" s:page-usage="mirrored">`
		)
		expect(await settingsOf(written)).toContain("<w:mirrorMargins/>")
	})

	it("reads only an even pages' blank header as none, an odd pages' by its content", async () => {
		const W =
			'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
		const body = parseXml(
			new TextEncoder().encode(
				`<w:document ${W}><w:body><w:p/><w:sectPr><w:headerReference w:type="default" r:id="rId1"/><w:headerReference w:type="even" r:id="rId2"/></w:sectPr></w:body></w:document>`
			)
		)
		const meaning = new Meaning({
			styles: undefined,
			numbering: undefined,
			footnotes: undefined,
			endnotes: undefined,
			comments: undefined,
			target: id => id,
			evenAndOdd: true,
			story: id => `story ${id}`,
			blank: () => true
		})
		const read = await meaning.bodyIn(body, bodyOf(body), undefined)
		const sections = read.sections.join("")

		expect(sections).toContain("headerReference:default:story rId1")
		expect(sections).toContain(`headerReference:even:${BLANK_STORY}`)
	})

	it("reads a list level's number format from the markup compatibility branch it understands", async () => {
		const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
		const xml = (text: string): ReturnType<typeof parseXml> => parseXml(new TextEncoder().encode(text))
		const custom = '<w:numFmt w:val="custom" w:format="001, 002, 003, ..."/>'
		const decimal = '<w:numFmt w:val="decimal"/>'
		const formats = [
			`<mc:AlternateContent><mc:Choice Requires="w14">${custom}</mc:Choice><mc:Fallback>${decimal}</mc:Fallback></mc:AlternateContent>`,
			custom,
			decimal
		]
		const abstracts = formats.map(
			(numFmt, id) =>
				`<w:abstractNum w:abstractNumId="${id}"><w:lvl w:ilvl="0"><w:start w:val="1"/>${numFmt}<w:lvlText w:val="%1."/></w:lvl></w:abstractNum>`
		)
		const nums = formats.map((_, id) => `<w:num w:numId="${id + 1}"><w:abstractNumId w:val="${id}"/></w:num>`)
		const items = formats.map((_, id) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id + 1}"/></w:numPr></w:pPr></w:p>`)
		const body = xml(`<w:document ${W}><w:body>${items.join("")}</w:body></w:document>`)
		const meaning = new Meaning({
			styles: undefined,
			numbering: xml(
				`<w:numbering ${W} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">${abstracts.join("")}${nums.join("")}</w:numbering>`
			),
			footnotes: undefined,
			endnotes: undefined,
			comments: undefined,
			target: id => id
		})
		const [wrapped, bare, plain] = (await meaning.bodyIn(body, bodyOf(body), undefined)).blocks

		expect(wrapped).toBe(bare)
		expect(wrapped).not.toBe(plain)
	})
})
