import { TextSelection } from "prosemirror-state"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { describe, expect, it } from "vitest"
import { documentXml, odtBytes, translated, partText, type OdtParts } from "./odtFixtures"
import { editOdt, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Text properties stated as off: they undo what a style below gives, read and written.

const STANDARD =
	'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style><style:style style:name="Standard" style:family="paragraph"/>'

const runs = (xml: string): string[] =>
	[...xml.matchAll(/<w:r>(?:<w:rPr>(.*?)<\/w:rPr>)?<w:t/gu)].map(match => (match[1] ?? "").replace(/<w:rStyle [^>]*>/u, ""))

async function read(attributes: string): Promise<string> {
	const xml = await documentXml({
		styles: `${STANDARD}<style:style style:name="C" style:family="text"/>`,
		automatic: `<style:style style:name="T1" style:family="text" style:parent-style-name="C"><style:text-properties ${attributes}/></style:style>`,
		body: '<text:p><text:span text:style-name="T1">x</text:span></text:p>'
	})

	return runs(xml)[0] ?? ""
}

describe("ODT text properties stated as off", () => {
	it.each([
		['style:text-position="0% 100%"', '<w:position w:val="0"/><w:vertAlign w:val="baseline"/>'],
		['style:text-position="super 58%"', '<w:position w:val="0"/><w:vertAlign w:val="superscript"/>'],
		['style:text-position="25% 100%"', '<w:position w:val="6"/><w:vertAlign w:val="baseline"/>'],
		['style:text-line-through-style="none"', '<w:strike w:val="0"/><w:dstrike w:val="0"/>'],
		['style:text-line-through-style="solid"', '<w:strike/><w:dstrike w:val="0"/>'],
		['style:text-line-through-style="solid" style:text-line-through-type="double"', '<w:strike w:val="0"/><w:dstrike/>'],
		['style:font-relief="none"', '<w:emboss w:val="0"/><w:imprint w:val="0"/>'],
		['style:font-relief="embossed"', '<w:emboss/><w:imprint w:val="0"/>'],
		['style:font-relief="engraved"', '<w:emboss w:val="0"/><w:imprint/>'],
		['style:text-scale="100%"', '<w:w w:val="100"/>'],
		['style:text-emphasize="none"', '<w:em w:val="none"/>'],
		['text:display="true"', '<w:vanish w:val="0"/>'],
		['text:display="condition"', ""]
	])("%s", async (attributes, expected) => {
		expect(await read(attributes)).toBe(expected)
	})

	it("in the order rPr has them, the position of a style without a size of its own included", async () => {
		const translation = await translated({
			styles: `${STANDARD}<style:style style:name="C" style:family="text"><style:text-properties style:text-position="0% 100%" style:text-scale="100%" style:font-relief="none" style:text-emphasize="none" text:display="true" style:text-line-through-style="none" fo:background-color="transparent"/></style:style>`,
			body: "<text:p>x</text:p>"
		})

		expect(partText(translation, "word/styles.xml")).toContain(
			'<w:rPr><w:strike w:val="0"/><w:dstrike w:val="0"/><w:emboss w:val="0"/><w:imprint w:val="0"/><w:vanish w:val="0"/><w:w w:val="100"/><w:position w:val="0"/><w:shd w:val="clear" w:color="auto" w:fill="auto"/><w:vertAlign w:val="baseline"/><w:em w:val="none"/></w:rPr>'
		)
	})
})

// The words' span style after the command, saved (the writer's proof reads the save back as the edit).
const save = async (parts: OdtParts, command: DocxEditorCommand): Promise<string> => {
	const editing = await editOdt(odtBytes({ ...parts, styles: `${STANDARD}${parts.styles ?? ""}` }))
	const { session, editor } = editing
	const at = paragraphAt(editing, 0) + 1

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at, at + 5)))
	expect(await editor.execute(command)).toBe(true)

	const content = await zipPartText((await saveOdt(editing)).bytes)
	const name = /<text:span text:style-name="([^"]+)">Words/u.exec(content)?.[1] ?? ""

	return new RegExp(`<style:style [^>]*style:name="${name}".*?</style:style>`, "u").exec(content)?.[0] ?? ""
}

describe("ODT writer: text properties that share an attribute, turned on and off", () => {
	const OFF: readonly (readonly [string, DocxEditorCommand, string])[] = [
		['style:text-position="super 58%"', { type: "format.superscript" } as DocxEditorCommand, 'style:text-position="0% 100%"'],
		[
			'fo:font-size="12pt" style:text-position="25% 100%"',
			{ type: "font.set", position: 0 } as DocxEditorCommand,
			'style:text-position="0% 100%"'
		],
		['text:display="none"', { type: "format.hidden" } as DocxEditorCommand, 'text:display="true"'],
		[
			'style:text-line-through-style="solid" style:text-line-through-type="double"',
			{ type: "font.set", doubleStrike: false } as DocxEditorCommand,
			'style:text-line-through-style="none"'
		],
		['style:font-relief="embossed"', { type: "font.set", emboss: false } as DocxEditorCommand, 'style:font-relief="none"'],
		['style:text-scale="150%"', { type: "font.set", scale: 100 } as DocxEditorCommand, 'style:text-scale="100%"']
	]

	it.each(OFF)("turns off what a character style gives: %s", async (attributes, command, written) => {
		expect(
			await save(
				{
					styles: `<style:style style:name="C" style:family="text"><style:text-properties ${attributes}/></style:style>`,
					body: '<text:p><text:span text:style-name="C">Words</text:span> here</text:p>'
				},
				command
			)
		).toContain(written)
	})

	it.each(OFF)("turns off what a paragraph style gives: %s", async (attributes, command, written) => {
		expect(
			await save(
				{
					styles: `<style:style style:name="P" style:family="paragraph"><style:text-properties ${attributes}/></style:style>`,
					body: '<text:p text:style-name="P">Words here</text:p>'
				},
				command
			)
		).toContain(written)
	})

	const STATED_OFF =
		'style:text-position="0% 100%" style:font-relief="none" style:text-line-through-style="none" style:text-scale="100%" style:text-emphasize="none" text:display="true"'
	const ON: readonly (readonly [DocxEditorCommand, string])[] = [
		[{ type: "format.superscript" } as DocxEditorCommand, 'style:text-position="super 58%"'],
		[{ type: "font.set", position: 6 } as DocxEditorCommand, 'style:text-position="25% 100%"'],
		[{ type: "font.set", emboss: true } as DocxEditorCommand, 'style:font-relief="embossed"'],
		[{ type: "font.set", imprint: true } as DocxEditorCommand, 'style:font-relief="engraved"'],
		[{ type: "format.strike" } as DocxEditorCommand, 'style:text-line-through-style="solid"'],
		[{ type: "font.set", doubleStrike: true } as DocxEditorCommand, 'style:text-line-through-type="double"']
	]

	it.each(ON)("turns %o on over a span that states them off", async (command, written) => {
		expect(
			await save(
				{
					automatic: `<style:style style:name="T1" style:family="text"><style:text-properties ${STATED_OFF}/></style:style>`,
					body: '<text:p><text:span text:style-name="T1">Words</text:span> here</text:p>'
				},
				command
			)
		).toContain(written)
	})

	it.each(ON)("turns %o on over a paragraph style that states them off", async (command, written) => {
		expect(
			await save(
				{
					automatic: `<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties ${STATED_OFF}/></style:style>`,
					body: '<text:p text:style-name="P1">Words here</text:p>'
				},
				command
			)
		).toContain(written)
	})

	// The one attribute states the property turned on, whatever the other one the style below has on.
	const OVER: readonly (readonly [string, DocxEditorCommand, string])[] = [
		['fo:font-size="12pt" style:text-position="25% 100%"', { type: "format.superscript" } as DocxEditorCommand, "super 58%"],
		['fo:font-size="12pt" style:text-position="25% 100%"', { type: "format.subscript" } as DocxEditorCommand, "sub 58%"],
		['style:text-position="super 58%"', { type: "font.set", position: 6 } as DocxEditorCommand, "25% 100%"],
		['style:font-relief="embossed"', { type: "font.set", imprint: true } as DocxEditorCommand, "engraved"],
		[
			'style:text-line-through-style="solid" style:text-line-through-type="double"',
			{ type: "format.strike" } as DocxEditorCommand,
			'style:text-line-through-type="single"'
		]
	]

	it.each(OVER)("over a paragraph style with the other on: %s", async (attributes, command, written) => {
		expect(
			await save(
				{
					styles: `<style:style style:name="P" style:family="paragraph"><style:text-properties ${attributes}/></style:style>`,
					body: '<text:p text:style-name="P">Words here</text:p>'
				},
				command
			)
		).toContain(written)
	})

	it.each(OVER)("over a character style with the other on: %s", async (attributes, command, written) => {
		expect(
			await save(
				{
					styles: `<style:style style:name="C" style:family="text"><style:text-properties ${attributes}/></style:style>`,
					body: '<text:p><text:span text:style-name="C">Words</text:span> here</text:p>'
				},
				command
			)
		).toContain(written)
	})

	it("over a style based on one with the other on", async () => {
		const saved = await save(
			{
				styles: '<style:style style:name="P" style:family="paragraph"><style:text-properties fo:font-size="12pt" style:text-position="25% 100%"/></style:style><style:style style:name="Q" style:family="paragraph" style:parent-style-name="P"><style:text-properties style:text-position="super 58%"/></style:style>',
				body: '<text:p text:style-name="Q">Words here</text:p>'
			},
			{ type: "format.bold" } as DocxEditorCommand
		)

		expect(saved).toContain('fo:font-weight="bold"')
		expect(saved).not.toContain("style:text-position")
	})

	const CLEARED: readonly (readonly [string, string])[] = [
		['style:text-position="super 58%"', 'style:text-position="0% 100%"'],
		['fo:font-size="12pt" style:text-position="25% 100%"', 'style:text-position="super 58%"'],
		['style:text-line-through-style="solid" style:text-line-through-type="double"', 'style:text-line-through-style="solid"'],
		['style:text-line-through-style="solid"', 'style:text-line-through-style="none"'],
		['style:font-relief="embossed"', 'style:font-relief="engraved"'],
		['style:text-scale="150%"', 'style:text-scale="80%"'],
		['style:text-emphasize="dot above"', 'style:text-emphasize="none"'],
		['text:display="none"', 'text:display="none"'],
		['fo:font-weight="bold"', 'fo:font-weight="bold"'],
		['fo:color="#ff0000"', 'fo:color="#0000ff"']
	]

	it.each(CLEARED)("cleared, show the paragraph style's again: %s over %s", async (attributes, own) => {
		const saved = await save(
			{
				styles: `<style:style style:name="P" style:family="paragraph"><style:text-properties ${attributes}/></style:style>`,
				automatic: `<style:style style:name="P1" style:family="paragraph" style:parent-style-name="P"><style:text-properties ${own}/></style:style>`,
				body: '<text:p text:style-name="P1">Words here</text:p>'
			},
			{ type: "format.clear" } as DocxEditorCommand
		)

		expect(saved).toContain(attributes.replace(/^fo:font-size="12pt" /u, ""))
	})
})

describe("ODT writer: highlighting text that has a background", () => {
	const highlight = (name: string) => ({ type: "color.highlight", name }) as DocxEditorCommand
	const DIRECT: OdtParts = {
		automatic:
			'<style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold" fo:background-color="#ffff00"/></style:style>',
		body: '<text:p><text:span text:style-name="T1">Words</text:span> here</text:p>'
	}
	const STYLED: readonly (readonly [string, OdtParts])[] = [
		[
			"character",
			{
				styles: '<style:style style:name="C" style:family="text"><style:text-properties fo:background-color="#ffff00"/></style:style>',
				body: '<text:p><text:span text:style-name="C">Words</text:span> here</text:p>'
			}
		],
		[
			"paragraph",
			{
				styles: '<style:style style:name="P" style:family="paragraph"><style:text-properties fo:background-color="#ffff00"/></style:style>',
				body: '<text:p text:style-name="P">Words here</text:p>'
			}
		]
	]

	it("removes the text's own background, nothing else", async () => {
		const saved = await save(DIRECT, highlight("none"))

		expect(saved).toContain('fo:font-weight="bold"')
		expect(saved).not.toContain("fo:background-color")
	})

	it("replaces the text's own background", async () => {
		expect(await save(DIRECT, highlight("green"))).toContain('fo:background-color="#00ff00"')
	})

	it.each(STYLED)("turns off and replaces what a %s style gives", async (_family, parts) => {
		expect(await save(parts, highlight("none"))).toContain('fo:background-color="transparent"')
		expect(await save(parts, highlight("green"))).toContain('fo:background-color="#00ff00"')
	})

	it("removes a highlight of this editor once saved and opened again", async () => {
		const editing = await editOdt(odtBytes({ styles: STANDARD, body: "<text:p>Words here</text:p>" }))
		const select = (of: OdtEditing): void => {
			const at = paragraphAt(of, 0) + 1

			of.session.dispatch(of.session.state.tr.setSelection(TextSelection.create(of.session.state.doc, at, at + 5)))
		}

		select(editing)
		await editing.editor.execute(highlight("yellow"))

		const reopened = await editOdt((await saveOdt(editing)).bytes)

		select(reopened)
		expect(await reopened.editor.execute(highlight("none"))).toBe(true)
		expect(await zipPartText((await saveOdt(reopened)).bytes)).toContain("<text:p>Words here</text:p>")
	})

	it.each([[[highlight("yellow"), highlight("none")]], [[{ type: "font.set", kern: 0, caps: true } as DocxEditorCommand]]])(
		"saves in a table cell what has no form in ODF: %j",
		async commands => {
			const editing = await editOdt(
				odtBytes({
					body: "<table:table><table:table-column/><table:table-row><table:table-cell><text:p>Words here</text:p></table:table-cell></table:table-row></table:table><text:p/>"
				})
			)
			const at = paragraphAt(editing, 0) + 1

			editing.session.dispatch(editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, at, at + 5)))

			for (const command of commands) expect(await editing.editor.execute(command)).toBe(true)

			expect(await zipPartText((await saveOdt(editing)).bytes)).toContain(" here</text:p>")
		}
	)

	it("leaves a WordprocessingML run's shading, which is not its highlight", async () => {
		const editing = await editOdt(odtBytes({ ...DIRECT, styles: STANDARD }), { format: "docx" })
		const at = paragraphAt(editing, 0) + 1

		editing.session.dispatch(editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, at, at + 5)))
		await editing.editor.execute(highlight("green"))

		expect(editing.session.state.doc.nodeAt(at)?.marks.map(mark => mark.type.name)).toEqual(
			expect.arrayContaining(["highlight", "shading"])
		)
	})
})
