import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { splitParagraph } from "@filen/office/core/docx/paged"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { convertText } from "../core/convert/text/index"
import { translateOdt } from "../core/odt/index"
import { buildDocx } from "./docxSynthetic"
import { odtBytes, type OdtParts } from "./odtFixtures"
import { editOdt, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Paragraph formatting changed over what a style or the paragraph's own automatic style gives: the ODF written says
// what the editor shows, and what the edit left alone stays as the source has it.

const DEFAULTS =
	'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style><style:style style:name="Standard" style:family="paragraph"/>'
const paragraphStyle = (name: string, attributes: string, children = "", parent = "Standard"): string =>
	`<style:style style:name="${name}" style:family="paragraph" style:parent-style-name="${parent}"><style:paragraph-properties ${attributes}${children === "" ? "/>" : `>${children}</style:paragraph-properties>`}</style:style>`
const common = (attributes: string, children = ""): Partial<OdtParts> => ({
	styles: DEFAULTS + paragraphStyle("Fancy", attributes, children),
	body: '<text:p text:style-name="Fancy">Hello marked words</text:p><text:p>Next</text:p>'
})
const automatic = (attributes: string, children = ""): Partial<OdtParts> => ({
	automatic: paragraphStyle("P1", attributes, children),
	body: '<text:p text:style-name="P1">Hello marked words</text:p><text:p>Next</text:p>'
})
const PLAIN: Partial<OdtParts> = { body: "<text:p>Hello marked words</text:p><text:p>Next</text:p>" }
const settings = (relative: boolean): string =>
	`<config:config-item config:name="TabsRelativeToIndent" config:type="boolean">${String(relative)}</config:config-item>`

interface Saved {
	// The style:paragraph-properties of the first paragraph's style, "" where it has none.
	readonly properties: string
	readonly content: string
	readonly bytes: Uint8Array
}

async function opened(parts: Partial<OdtParts>): Promise<OdtEditing> {
	const editing = await editOdt(odtBytes({ styles: DEFAULTS, ...parts } as OdtParts))

	expect(editing.locked).toBe(0)

	return editing
}

// The document saved after `commands` on `from` to `to` of its first paragraph's text.
async function edited(parts: Partial<OdtParts>, commands: readonly DocxEditorCommand[], from = 6, to = 12): Promise<Saved> {
	const editing = await opened(parts)

	for (const command of commands) {
		const at = paragraphAt(editing, 0) + 1

		editing.session.dispatch(editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, at + from, at + to)))
		expect(await editing.editor.execute(command)).toBe(true)
	}

	return saved(editing)
}

// The document saved with its first paragraph split in two and the second half centred.
async function split(parts: Partial<OdtParts>): Promise<Saved> {
	const editing = await opened(parts)
	const at = paragraphAt(editing, 0) + 1

	editing.session.dispatch(editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, at + 6)))

	const halves = splitParagraph(editing.session.state, editing.session.formats)

	if (halves === null) throw new Error("not split")

	editing.session.dispatch(halves)
	expect(await editing.editor.execute({ type: "align.center" })).toBe(true)

	return saved(editing)
}

async function saved(editing: OdtEditing): Promise<Saved> {
	const { bytes } = await saveOdt(editing)
	const content = await zipPartText(bytes)
	const name = /<text:(?:p|h) text:style-name="([^"]*)"/u.exec(content)?.[1] ?? ""

	return {
		bytes,
		content,
		properties:
			new RegExp(
				`<style:style style:name="${name}"(?:(?!</style:style>).)*?(<style:paragraph-properties(?:[^>]*/>|.*?</style:paragraph-properties>))`,
				"u"
			).exec(content)?.[1] ?? ""
	}
}

// A part of a saved document's translation.
async function document(bytes: Uint8Array, part = "word/document.xml"): Promise<string> {
	const read = await translateOdt(bytesSource(bytes))

	if (!read.ok) throw new Error(read.message)

	return decodeUtf8(read.translation.parts.get(part) as Uint8Array)
}

const LINE = { style: "single", size: 4, space: 1, color: "auto" } as const

describe("text highlighted over a background", () => {
	const highlighted = (background: string): Partial<OdtParts> => ({
		automatic: `<style:style style:name="T1" style:family="text"><style:text-properties fo:background-color="${background}"/></style:style>`,
		body: '<text:p>Hello <text:span text:style-name="T1">marked words</text:span> end</text:p>'
	})

	it.each(["#ffff00", "transparent"])("writes the highlight over %s", async background => {
		const { content } = await edited(highlighted(background), [{ type: "color.highlight", name: "green" }], 6, 18)

		expect(content).toMatch(/<style:text-properties fo:background-color="#00ff00"\/>/u)
		expect(content).toMatch(/Hello <text:span text:style-name="T2">marked words<\/text:span> end/u)
	})

	it("keeps the background of the text left out", async () => {
		const { content, bytes } = await edited(highlighted("#ffff00"), [{ type: "color.highlight", name: "green" }], 6, 12)

		expect(content).toContain('<text:span text:style-name="T2">marked</text:span><text:span text:style-name="T1"> words</text:span>')

		// Highlighted again in the file saved.
		const again = await editOdt(bytes)
		const at = paragraphAt(again, 0) + 1

		again.session.dispatch(again.session.state.tr.setSelection(TextSelection.create(again.session.state.doc, at + 6, at + 12)))
		expect(await again.editor.execute({ type: "color.highlight", name: "cyan" })).toBe(true)
		expect((await saved(again)).content).toContain('fo:background-color="#00ffff"')
	})
})

describe("tab stops", () => {
	const none = (position: number): DocxEditorCommand => ({
		type: "paragraph.tabs",
		set: [{ position, alignment: "left", leader: "none" }]
	})

	// The indent is written in whole twips, the style's own a fraction off.
	it.each<[string, DocxEditorCommand]>([
		["its end", { type: "paragraph.indent", end: 300 }],
		["its first line", { type: "paragraph.indent", firstLine: 300 }],
		["its hanging first line", { type: "paragraph.indent", hanging: 300 }],
		["a bullet", { type: "list.bullet" }]
	])("stay with %s changed over a style's indent and stops in centimetres", async (_name, command) => {
		for (const left of ["1cm", "1.27cm", "2cm", "0.5in", "2.54cm"])
			for (const position of ["2cm", "3cm", "5cm", "7cm", "7.5cm", "11.11cm", "4.5cm", "1in"]) {
				const { bytes } = await edited(
					common(
						`fo:margin-left="${left}"`,
						`<style:tab-stops><style:tab-stop style:position="${position}"/><style:tab-stop style:position="13cm" style:type="right"/></style:tab-stops>`
					),
					[command]
				)

				if (command.type !== "list.bullet") expect(await document(bytes)).not.toContain("<w:tabs>")
			}
	})

	it("saves a stop without a leader", async () => {
		expect((await edited(PLAIN, [none(1440)])).properties).toContain('<style:tab-stop style:position="72pt"/>')
	})

	it("saves a stop beside one the paragraph has, which keeps its character and leader", async () => {
		const own =
			'<style:tab-stops><style:tab-stop style:position="8cm" style:type="char" style:char="," style:leader-style="dotted" style:leader-text="."/></style:tab-stops>'
		const { properties } = await edited(automatic('fo:text-align="start"', own), [none(1440)])

		expect(properties).toContain('<style:tab-stop style:position="72pt"/>')
		expect(properties).toMatch(
			/<style:tab-stop style:char="," style:leader-style="dotted" style:leader-text="\." style:position="8cm" style:type="char"\/>/u
		)
	})

	it("writes the stops of the style with one added, as the paragraph's own replace them", async () => {
		const own =
			'<style:tab-stops><style:tab-stop style:position="72pt"/><style:tab-stop style:position="144pt" style:type="char" style:char=","/></style:tab-stops>'
		const { properties } = await edited(common('fo:margin-left="0pt"', own), [none(2000)])

		expect([...properties.matchAll(/style:position="([^"]*)"/gu)].map(match => match[1])).toEqual(["72pt", "100pt", "144pt"])
		expect(properties).toContain('style:char=","')
	})

	it.each([
		["indented", { type: "paragraph.indent", start: 720 }, ["204pt"]],
		["in a list", { type: "list.bullet" }, ["204pt"]],
		["with one added", none(3000), ["150pt", "240pt"]]
	] as const)("leave out those the style's own replace in the style it is based on: %s", async (_name, command, positions) => {
		const stop = (position: string): string => `<style:tab-stops><style:tab-stop style:position="${position}"/></style:tab-stops>`
		const { content } = await edited(
			{
				styles:
					DEFAULTS +
					paragraphStyle("Base", 'fo:margin-left="0pt"', stop("100pt")) +
					paragraphStyle("Fancy", 'fo:margin-left="0pt"', stop("240pt"), "Base"),
				body: '<text:p text:style-name="Fancy">Hello marked words</text:p>'
			},
			[command]
		)

		expect([...content.matchAll(/<style:tab-stop [^>]*style:position="([^"]*)"/gu)].map(match => match[1])).toEqual(positions)
	})

	it("of a converted document leave out a style's without a form in ODF, with every other of its styles", async () => {
		const style = (id: string, based: string, stops: string): string =>
			`<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id}"/><w:basedOn w:val="${based}"/><w:pPr><w:tabs>${stops}</w:tabs></w:pPr></w:style>`
		const styles = `<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${style("Base", "Normal", '<w:tab w:val="right" w:pos="9000"/>')}${style("Listed", "Base", '<w:tab w:val="num" w:pos="360"/><w:tab w:val="bar" w:pos="700"/><w:tab w:val="left" w:pos="2000"/>')}</w:styles>`
		const result = await convertText(
			buildDocx({
				body: '<w:p><w:pPr><w:pStyle w:val="Listed"/><w:tabs><w:tab w:val="left" w:pos="1440"/></w:tabs><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>One</w:t></w:r><w:r><w:t> two</w:t></w:r></w:p>',
				parts: [
					{
						name: "word/styles.xml",
						contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
						data: styles
					}
				],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			}),
			"docx",
			"odt"
		)

		if (!result.ok) throw new Error("not converted")

		const content = await zipPartText(result.bytes)

		expect(content).toContain('fo:text-align="center"')
		expect(content).toMatch(/<text:span text:style-name="[^"]*">One<\/text:span> two/u)
		expect([...content.matchAll(/<style:tab-stop [^>]*style:position="([^"]*)"/gu)].map(match => match[1])).toEqual([
			"72pt",
			"100pt",
			"450pt"
		])
	})

	it("of a converted document's styles hold those of the style each is based on, which ODF's replace", async () => {
		const style = (id: string, based: string, stops: string): string =>
			`<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id}"/><w:basedOn w:val="${based}"/><w:pPr><w:tabs>${stops}</w:tabs></w:pPr></w:style>`
		const result = await convertText(
			buildDocx({
				body: ["More", "None"].map(id => `<w:p><w:pPr><w:pStyle w:val="${id}"/></w:pPr><w:r><w:t>One</w:t></w:r></w:p>`).join(""),
				parts: [
					{
						name: "word/styles.xml",
						contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
						data: `<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${style("Base", "Normal", '<w:tab w:val="num" w:pos="360"/><w:tab w:val="right" w:pos="9000"/>')}${style("More", "Base", '<w:tab w:val="left" w:pos="2000"/>')}${style("None", "Base", '<w:tab w:val="clear" w:pos="360"/><w:tab w:val="clear" w:pos="9000"/>')}</w:styles>`
					}
				],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			}),
			"docx",
			"odt"
		)

		if (!result.ok) throw new Error("not converted")

		const styles = await zipPartText(result.bytes, "styles.xml")
		const stopsOf = (name: string): (string | undefined)[] =>
			[
				...(new RegExp(`style:name="${name}".*?</style:style>`, "u").exec(styles)?.[0] ?? "").matchAll(
					/<style:tab-stops|style:position="([^"]*)"/gu
				)
			].map(match => match[1])

		expect(stopsOf("More")).toEqual([undefined, "100pt", "450pt"])
		expect(stopsOf("None")).toEqual([undefined])
	})

	const COMMA =
		'<style:tab-stops><style:tab-stop style:position="8cm" style:type="char" style:char="," style:leader-style="dotted" style:leader-text="."/></style:tab-stops>'

	it.each([
		["alignment", { type: "align.center" }],
		["line spacing", { type: "paragraph.lineSpacing", rule: "auto", value: 360 }]
	] as const)("stay as they were where the %s changes", async (_name, command) => {
		const { properties } = await edited(automatic('fo:margin-left="1cm"', COMMA), [command])

		expect(properties).toMatch(
			/<style:tab-stop style:char="," style:leader-style="dotted" style:leader-text="\." style:position="8cm" style:type="char"\/>/u
		)
	})

	it.each([true, false])("keep their place and character where the indent changes (relative to it: %s)", async relative => {
		const { properties } = await edited({ ...automatic('fo:text-align="start"', COMMA), settings: settings(relative) }, [
			{ type: "paragraph.indent", start: 720 }
		])

		expect(properties).toContain('fo:margin-left="36pt"')
		expect(properties).toMatch(
			relative
				? /<style:tab-stop style:char="," style:leader-style="dotted" style:leader-text="\." style:position="190\.75pt" style:type="char"\/>/u
				: /<style:tab-stop style:char="," style:leader-style="dotted" style:leader-text="\." style:position="8cm" style:type="char"\/>/u
		)
	})

	it("keep their place where the paragraph is put in a list", async () => {
		const stops = automatic('fo:text-align="start"', '<style:tab-stops><style:tab-stop style:position="240pt"/></style:tab-stops>')

		expect((await edited(stops, [{ type: "list.bullet" }, { type: "align.center" }])).content).toContain('style:position="204pt"')
	})

	it("keep their character where the paragraph is put in a list, and beside one added there", async () => {
		const comma = automatic(
			'fo:margin-left="1cm"',
			'<style:tab-stops><style:tab-stop style:position="100pt" style:type="char" style:char=","/></style:tab-stops>'
		)

		for (const commands of [[{ type: "list.bullet" }], [{ type: "list.bullet" }, none(4000)]] as const) {
			const { content } = await edited(comma, commands)

			expect(content).toContain("<text:list")
			expect(content).toMatch(/<style:tab-stop style:char="," style:position="100pt" style:type="char"\/>/u)
			expect(content).not.toContain('style:char="."')
		}
	})

	it("keep their character in the second half of a paragraph split", async () => {
		const { content } = await split(automatic('fo:text-align="start"', COMMA))

		expect(content).toMatch(
			/fo:text-align="center"><style:tab-stops><style:tab-stop style:char="," style:leader-style="dotted" style:leader-text="\." style:position="8cm" style:type="char"\/>/u
		)
	})

	const HEADER = paragraphStyle(
		"Header",
		"",
		'<style:tab-stops><style:tab-stop style:position="8.5cm" style:type="center"/><style:tab-stop style:position="17cm" style:type="right"/></style:tab-stops>'
	).replace("style:paragraph-properties ", "style:paragraph-properties")
	const NAMED = {
		styles: DEFAULTS + HEADER,
		automatic: paragraphStyle(
			"P1",
			'fo:margin-left="0cm"',
			'<style:tab-stops><style:tab-stop style:position="12cm"/></style:tab-stops>',
			"Header"
		),
		body: '<text:p text:style-name="P1">Name:<text:tab/>Smith and more</text:p>'
	}
	const positions = (content: string): string[][] =>
		[...content.matchAll(/<style:tab-stops>(.*?)<\/style:tab-stops>/gu)].map(([, stops = ""]) =>
			[...stops.matchAll(/style:position="([^"]*)"/gu)].map(([, position = ""]) => position)
		)

	it("stay the paragraph's own instead of its style's, put in a list and in the second half of a paragraph split", async () => {
		const listed = positions((await edited(NAMED, [{ type: "list.bullet" }])).content)
		const halves = positions((await split(NAMED)).content)

		expect(listed.length).toBeGreaterThan(0)
		for (const stops of [...listed, ...halves]) expect(stops).toHaveLength(1)
	})

	describe("of its style, the paragraph counting them from another indent", () => {
		const LEVEL =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-18pt" fo:margin-left="36pt"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
		const styled = (own: string, listed: boolean): Partial<OdtParts> => {
			const item = '<text:p text:style-name="P1">Hello marked words</text:p>'

			return {
				styles: DEFAULTS + HEADER,
				automatic: LEVEL + paragraphStyle("P1", own, "", "Header"),
				body: `${listed ? `<text:list text:style-name="L1"><text:list-item>${item}</text:list-item></text:list>` : item}<text:p>Next</text:p>`
			}
		}

		it.each<[string, string, boolean]>([
			["in a list", 'fo:text-align="end"', true],
			["in a list, with a space above of its own", 'fo:margin-top="6pt"', true],
			["indented", 'fo:margin-left="36pt"', false]
		])("save with the paragraph split, copied or put in a list: %s", async (_name, own, listed) => {
			const parts = styled(own, listed)
			// 8.5cm and 17cm from the indent.
			const stops = [["240.95pt", "481.9pt"]]

			for (const { content } of [await split(parts), await edited(parts, [{ type: "list.bullet" }])])
				for (const written of positions(content.slice(content.indexOf("<office:automatic-styles"))))
					expect([...stops, ["276.95pt", "517.9pt"], ["8.5cm", "17cm"]]).toContainEqual(written)

			const copied = await opened(parts)
			const { state } = copied.session
			const paragraph = state.doc.nodeAt(paragraphAt(copied, 0))

			if (paragraph === null) throw new Error("no paragraph")

			copied.session.dispatch(state.tr.insert(paragraphAt(copied, 0), paragraph))
			expect((await saved(copied)).content.match(/Hello marked words/gu)).toHaveLength(2)
		})

		it("save with the style applied to a list item", async () => {
			const parts = styled('fo:text-align="end"', true)
			const { content } = await edited({ ...parts, automatic: (parts.automatic ?? "").replace('"Header"', '"Standard"') }, [
				{ type: "style.apply", styleId: "Header" }
			])

			expect(content).toContain('style:parent-style-name="Header"')
		})
	})

	it("read in the place of its style's, not beside them", async () => {
		const read = async (stops: string): Promise<string | undefined> => {
			const translation = await translateOdt(
				bytesSource(
					odtBytes({
						styles: DEFAULTS + HEADER,
						automatic: paragraphStyle("P1", 'fo:text-align="end"', stops, "Header"),
						body: '<text:p text:style-name="P1">Hello</text:p>'
					})
				)
			)

			if (!translation.ok) throw new Error(translation.message)

			return /<w:tabs>.*?<\/w:tabs>/u.exec(decodeUtf8(translation.translation.parts.get("word/document.xml") as Uint8Array))?.[0]
		}
		const cleared = '<w:tab w:val="clear" w:pos="4819"/><w:tab w:val="clear" w:pos="9638"/>'

		expect(await read('<style:tab-stops><style:tab-stop style:position="72pt"/></style:tab-stops>')).toBe(
			`<w:tabs>${cleared}<w:tab w:val="left" w:pos="1440"/></w:tabs>`
		)
		expect(await read("<style:tab-stops/>")).toBe(`<w:tabs>${cleared}</w:tabs>`)
		expect(await read("")).toBeUndefined()
	})

	const EMPTY = "<style:tab-stops/>"

	it.each<[string, string, DocxEditorCommand, boolean]>([
		["go with another style", "Standard", { type: "style.apply", styleId: "Header" }, false],
		["go with the formatting cleared", "Standard", { type: "format.clearAll" }, false],
		["go with the formatting cleared over a style's", "Header", { type: "format.clearAll" }, false],
		["stay over a style's with other formatting changed", "Header", { type: "align.center" }, true]
	])("stated as none %s", async (_name, parent, command, kept) => {
		const { properties } = await edited(
			{
				styles: DEFAULTS + HEADER,
				automatic: paragraphStyle("P2", 'fo:margin-left="0cm"', EMPTY, parent),
				body: '<text:p text:style-name="P2">Hello marked words</text:p>'
			},
			[command]
		)

		expect(properties.includes(EMPTY)).toBe(kept)
	})

	it("show once where the style has two at one place", async () => {
		const twice = common(
			'fo:margin-left="0pt"',
			'<style:tab-stops><style:tab-stop style:position="100pt"/><style:tab-stop style:position="100pt"/></style:tab-stops>'
		)

		expect((await edited(twice, [{ type: "paragraph.indent", start: 720 }])).properties).toContain('style:position="64pt"')
		expect((await edited(twice, [{ type: "list.bullet" }])).content).toContain('style:position="64pt"')

		// The last one, of another kind.
		const kinds = common(
			'fo:margin-left="0pt"',
			'<style:tab-stops><style:tab-stop style:position="100pt" style:type="right"/><style:tab-stop style:position="100pt" style:type="center"/></style:tab-stops>'
		)

		expect((await edited(kinds, [{ type: "paragraph.indent", start: 720 }])).properties).toMatch(
			/style:position="64pt" style:type="center"/u
		)
	})

	it("stay none where the paragraph has none of its style's", async () => {
		const styled = common('fo:margin-left="0pt"', '<style:tab-stops><style:tab-stop style:position="50pt"/></style:tab-stops>')
		const cleared = {
			...styled,
			automatic: paragraphStyle("P1", 'fo:text-align="start"', "<style:tab-stops/>", "Fancy"),
			body: '<text:p text:style-name="P1">Hello marked words</text:p>'
		}

		expect((await edited(cleared, [{ type: "align.center" }])).properties).toContain("<style:tab-stops/>")
	})

	it("stay its style's where they count from the paragraph's own indent", async () => {
		const styled = common('fo:margin-left="0pt"', '<style:tab-stops><style:tab-stop style:position="240pt"/></style:tab-stops>')
		const moved = {
			...styled,
			automatic: paragraphStyle("P1", 'fo:margin-left="1cm"', "", "Fancy"),
			body: '<text:p text:style-name="P1">Hello marked words</text:p>'
		}

		expect((await edited(moved, [{ type: "align.center" }])).properties).toMatch(/^<style:paragraph-properties [^>]*\/>$/u)
	})
})

const LIST =
	'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-18pt" fo:margin-left="36pt"/></style:list-level-properties></text:list-level-style-number></text:list-style>'

describe("styles made and changed by the edit", () => {
	const STOPS =
		'<style:tab-stops><style:tab-stop style:position="3cm"/><style:tab-stop style:position="7cm" style:type="right"/></style:tab-stops>'
	const OTHER_STOPS = '<style:tab-stops><style:tab-stop style:position="5cm" style:type="center"/></style:tab-stops>'
	const stops = (...positions: readonly string[]): string =>
		`<style:tab-stops>${positions.map(position => `<style:tab-stop style:position="${position}"/>`).join("")}</style:tab-stops>`
	const list = (item: string): string => `<text:list text:style-name="L1"><text:list-item>${item}</text:list-item></text:list>`
	const LIST =
		'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.25in" fo:margin-left="0.5in"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
	const paragraph = '<text:p text:style-name="P1">Hello marked words</text:p>'
	it.each([
		["", paragraph],
		[" in a list", list(paragraph)]
	])("make a style of a paragraph without its style's tab stops%s", async (_name, body) => {
		const { bytes, properties, content } = await edited(
			{
				styles: DEFAULTS + paragraphStyle("Tabbed", "", stops("5cm", "10cm")),
				automatic: LIST + paragraphStyle("P1", "", "<style:tab-stops/>", "Tabbed"),
				body
			},
			[{ type: "style.create", kind: "paragraph", name: "Mine", definition: { basedOn: "Tabbed", bold: true } }]
		)

		expect(content).toContain('style:parent-style-name="Mine"')
		expect(properties).not.toContain("style:position")
		expect((await document(bytes)).match(/<w:tab w:val="clear"/gu)).toHaveLength(2)
	})

	it("make a style from one with a drop cap for a paragraph without", async () => {
		const editing = await opened({
			styles: DEFAULTS + paragraphStyle("Drop", "", '<style:drop-cap style:lines="2" style:length="1"/>'),
			body: '<text:p>Hello marked words</text:p><text:p text:style-name="Drop">Next</text:p>'
		})

		editing.session.dispatch(editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, 2)))
		expect(
			await editing.editor.execute({
				type: "style.create",
				kind: "paragraph",
				name: "Mine",
				definition: { basedOn: "Drop", bold: true }
			})
		).toBe(true)
		expect((await document((await saveOdt(editing)).bytes)).match(/w:dropCap=/gu)).toHaveLength(1)
	})

	// A style based on another, the paragraphs in it showing the stops and the letters they did.
	it.each([
		["Indented", "Standard", "", ""],
		["Standard", "Indented", "", ""],
		["Tabbed", "Indented", 'fo:margin-left="0.5cm"', ""],
		["Standard", "Tabbed", "", stops("2cm")],
		["Standard", "Drop", "", ""],
		["Drop", "Standard", "", stops("2cm")]
	])("base a style of %s on %s", async (from, to, attributes, children) => {
		const editing = await opened({
			styles:
				DEFAULTS +
				paragraphStyle("Tabbed", "", stops("5cm", "10cm")) +
				paragraphStyle("Indented", 'fo:margin-left="1cm"', "", "Tabbed") +
				paragraphStyle("Drop", "", '<style:drop-cap style:lines="2" style:length="1"/>') +
				paragraphStyle("Mine", attributes, children, from),
			automatic: paragraphStyle("P1", 'fo:text-align="center"', "", "Mine"),
			body: '<text:p text:style-name="Mine">Hello marked words</text:p><text:p text:style-name="P1">Next</text:p>'
		})

		expect(await editing.editor.execute({ type: "style.modify", styleId: "Mine", definition: { basedOn: to } })).toBe(true)

		// The save reads back as the edit shows it, or is refused.
		const styles = await zipPartText((await saveOdt(editing)).bytes, "styles.xml")

		expect(styles).toMatch(new RegExp(`style:name="Mine"[^>]*style:parent-style-name="${to}"`, "u"))
	})

	// What a style leaves out of its indents, borders or widows is that of the one it is based on: stated where another
	// gives it, as is what the styles based on it show. `styles`: name, attributes, parent, children.
	it.each<[string, readonly (readonly [string, string, string?, string?])[], string]>([
		[
			"no right indent",
			[
				["Base", ""],
				["Was", 'fo:margin-right="1cm"'],
				["Mine", 'fo:margin-left="1cm"', "Was"]
			],
			"Mine"
		],
		[
			"a right indent",
			[
				["Base", 'fo:margin-right="1cm"'],
				["Mine", 'fo:margin-left="1cm"']
			],
			"Mine"
		],
		[
			"a first line",
			[
				["Base", 'fo:text-indent="1cm"'],
				["Mine", 'fo:margin-left="1cm"']
			],
			"Mine"
		],
		[
			"a hanging first line",
			[
				["Base", 'fo:text-indent="-1cm"'],
				["Mine", 'fo:margin-left="1cm"']
			],
			"Mine"
		],
		[
			"a hanging first line to its child too",
			[
				["Base", 'fo:text-indent="-1cm"'],
				["Mine", 'fo:margin-left="1cm"'],
				["Child", 'fo:margin-right="1cm"', "Mine"]
			],
			"Child"
		],
		[
			"a left indent to its grandchild",
			[
				["Base", 'fo:margin-left="2cm"'],
				["Mine", ""],
				["Mid", "", "Mine"],
				["Child", 'fo:margin-right="1cm"', "Mid"]
			],
			"Child"
		],
		[
			"no border",
			[
				["Base", ""],
				["Was", 'fo:border-top="1pt solid #ff0000"'],
				["Mine", 'fo:border-bottom="1pt solid #0000ff"', "Was"]
			],
			"Mine"
		],
		[
			"a padding under its double border",
			[
				["Base", 'fo:border-top="1pt solid #ff0000" fo:padding-top="2pt"'],
				["Mine", 'fo:border-top="1.5pt double #000000" style:border-line-width-top="0.5pt 0.5pt 0.5pt"']
			],
			"Mine"
		],
		[
			"no orphans",
			[
				["Base", ""],
				["Was", 'fo:orphans="2"'],
				["Mine", 'fo:widows="0"', "Was"]
			],
			"Mine"
		],
		[
			"tab stops its child counts from another indent",
			[
				["Base", "", "Standard", STOPS],
				["Mine", ""],
				["Child", 'fo:margin-left="1cm"', "Mine"]
			],
			"Child"
		],
		[
			"tab stops its child has others for",
			[
				["Base", "", "Standard", STOPS],
				["Mine", ""],
				["Child", "", "Mine", OTHER_STOPS]
			],
			"Child"
		],
		[
			"no indent its child counts tab stops from",
			[
				["Base", ""],
				["Was", 'fo:margin-left="1cm"'],
				["Mine", "", "Was"],
				["Child", "", "Mine", STOPS]
			],
			"Child"
		],
		[
			"a page break where it asks for one after it",
			[
				["Base", 'fo:break-before="page"'],
				["Mine", 'fo:break-after="page"']
			],
			"Mine"
		],
		[
			"a page break as its former did",
			[
				["Base", 'fo:break-before="page"'],
				["Was", 'fo:break-before="page"'],
				["Mine", 'fo:break-after="page"', "Was"]
			],
			"Mine"
		],
		[
			"a page break where its child asks for one after it",
			[
				["Base", 'fo:break-before="page"'],
				["Mine", ""],
				["Child", 'fo:break-after="page"', "Mine"]
			],
			"Child"
		]
	])("base one on another that gives %s", async (_name, styles, used) => {
		const text = (name: string): string => `<text:p text:style-name="${name}">Hello marked words</text:p>`
		// A list item's paragraphs count their style's tab stops from the list's indent.
		const list = `<text:list text:style-name="L1"><text:list-item>${text(used)}${text(used)}</text:list-item><text:list-item>${text("P1")}</text:list-item></text:list>`
		const parts = {
			styles:
				DEFAULTS +
				styles.map(([name, attributes, parent, children]) => paragraphStyle(name, attributes, children, parent)).join(""),
			automatic:
				paragraphStyle("P1", 'fo:text-align="center"', "", used) + paragraphStyle("P2", 'fo:margin-left="2cm"', "", used) + LIST,
			body: ["Mine", used, "P1", "P2", "Standard"].map(text).join("") + list
		}

		// The save reads back as the edit shows it, or is refused.
		for (const definition of [{ basedOn: "Base" }, { basedOn: "Base", bold: true }]) {
			const { bytes } = await edited(parts, [{ type: "style.modify", styleId: "Mine", definition }])

			expect(await zipPartText(bytes, "styles.xml")).toMatch(/style:name="Mine"[^>]*style:parent-style-name="Base"/u)
		}
	})

	it("show those a style takes from its new base where a paragraph or style has an empty list", async () => {
		const empty = "<style:tab-stops/>"
		const cell = (inner: string): string =>
			`<table:table table:name="T"><table:table-column/><table:table-row><table:table-cell office:value-type="string">${inner}</table:table-cell></table:table-row></table:table>`

		for (const [base, indent] of [
			["Tabbed", ""],
			["Tabbed", 'fo:margin-left="1.27cm"'],
			["Indented", ""],
			["Indented", 'fo:margin-left="1.27cm"']
		] as const)
			for (const own of ["", empty])
				for (const direct of ["", 'fo:margin-left="0cm"', 'fo:margin-left="2cm"']) {
					const text = '<text:p text:style-name="P1">Hello marked words</text:p>'
					const parts = {
						styles:
							DEFAULTS +
							paragraphStyle("Tabbed", "", stops("5cm", "10cm")) +
							paragraphStyle("Indented", 'fo:margin-left="1cm"', stops("4cm")) +
							paragraphStyle("Mine", indent, own),
						automatic: paragraphStyle("P1", `fo:text-align="center" ${direct}`, empty, "Mine") + LIST,
						body: `${text}${cell(text)}<text:list text:style-name="L1"><text:list-item>${text}</text:list-item></text:list>`
					}
					// The save reads back as the edit shows it, or is refused.
					const { content } = await edited(parts, [{ type: "style.modify", styleId: "Mine", definition: { basedOn: base } }])

					expect(content).not.toContain(empty)
				}
	})

	it("of a style based on another stay beside the paragraph's own, whatever else the edit does", async () => {
		const first = '<text:p text:style-name="P1">Hello marked words</text:p>'
		const listed =
			'<text:list text:style-name="L1"><text:list-item><text:p>Item</text:p><text:p text:style-name="P1">More</text:p></text:list-item></text:list>'
		const named = (page: string): string => ` style:master-page-name="${page}"`
		const base: DocxEditorCommand = { type: "style.modify", styleId: "Mine", definition: { basedOn: "Tabbed" } }
		const enter = (editing: OdtEditing): void => {
			editing.session.dispatch(
				editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, paragraphAt(editing, 0) + 7))
			)

			const halves = splitParagraph(editing.session.state, editing.session.formats)

			if (halves === null) throw new Error("not split")

			editing.session.dispatch(halves)
		}
		const copy = (editing: OdtEditing): void => {
			const at = paragraphAt(editing, 0)
			const node = editing.session.state.doc.nodeAt(at)

			if (node === null) throw new Error("no paragraph")

			editing.session.dispatch(editing.session.state.tr.insert(at + node.nodeSize, node))
		}
		const letter = (editing: OdtEditing): void =>
			void editing.session.dispatch(editing.session.state.tr.insertText("x", paragraphAt(editing, 1) + 1))
		const bullet = async (editing: OdtEditing): Promise<void> => {
			editing.session.dispatch(
				editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, paragraphAt(editing, 1) + 1))
			)
			expect(await editing.editor.execute({ type: "list.numbered" })).toBe(true)
		}
		const item = `<text:list text:style-name="L1"><text:list-item>${first}</text:list-item></text:list>`

		for (const [body, page, indent, edit] of [
			[first, "", "", enter],
			[first, "", "", copy],
			[first + item, "", "", bullet],
			[first + listed, "", 'fo:text-indent="0.7cm"', undefined],
			[first, named("Standard"), "", undefined],
			[first + first.replace("P1", "P2"), named("Standard"), "", undefined],
			[first + first.replace("P1", "P2"), named("Standard"), "", letter]
		] as const)
			for (const before of [true, false]) {
				const editing = await opened({
					styles: DEFAULTS + paragraphStyle("Tabbed", "", stops("4cm")) + paragraphStyle("Mine", ""),
					automatic:
						paragraphStyle("P1", indent, stops("3cm"), "Mine").replace(' style:family="paragraph"', `$&${page}`) +
						paragraphStyle("P2", indent, stops("3cm"), "Mine") +
						LIST,
					masters: '<style:master-page style:name="Standard" style:page-layout-name="pm1"/>',
					body: `${body}<text:p>Last</text:p>`
				})

				if (before) await edit?.(editing)

				expect(await editing.editor.execute(base)).toBe(true)

				if (!before) await edit?.(editing)

				// The save reads back as the edit shows it, or is refused.
				const { properties } = await saved(editing)

				expect(properties).toMatch(/style:position="(?:3cm|85\.0\d*pt)".*style:position="(?:4cm|113\.4pt)"/u)
			}
	})

	it("keep their place where the style takes an indent from its new base and the paragraph has its own", async () => {
		const text = (name: string): string => `<text:p text:style-name="${name}">Hello marked words</text:p>`

		for (const own of ['fo:text-indent="-0.3cm"', 'fo:margin-left="1cm"', 'fo:margin-left="2.54cm"', 'fo:text-align="center"']) {
			const { bytes } = await edited(
				{
					styles:
						DEFAULTS +
						paragraphStyle("Tabbed", "", stops("2cm")) +
						paragraphStyle("Far", 'fo:margin-left="2.54cm"', "", "Tabbed") +
						paragraphStyle("Mine", "", "", "Tabbed"),
					automatic: paragraphStyle("P1", own, "", "Mine") + LIST,
					body: text("P1") + text("Mine") + list(text("P1"))
				},
				[{ type: "style.modify", styleId: "Mine", definition: { basedOn: "Far" } }]
			)

			// The save reads back as the edit shows it, or is refused.
			expect(await zipPartText(bytes, "styles.xml")).toMatch(/style:name="Mine"[^>]*style:parent-style-name="Far"/u)
		}
	})

	it("go where the style's new base gives none, whatever indent the paragraph counts them from", async () => {
		const text = (name: string): string => `<text:p text:style-name="${name}">Hello marked words</text:p>`

		for (const base of ["None", "Standard"])
			for (const own of ['fo:margin-right="0.5cm"', 'fo:margin-left="2cm"', 'fo:text-align="center"']) {
				const { bytes } = await edited(
					{
						styles:
							DEFAULTS +
							paragraphStyle("Tabbed", "", stops("4cm", "8cm")) +
							paragraphStyle("None", "", "<style:tab-stops/>", "Tabbed") +
							paragraphStyle("Mine", 'fo:margin-left="1cm"', "", "Tabbed"),
						automatic: paragraphStyle("P1", own, "", "Mine") + LIST,
						body: text("P1") + text("Mine") + list(text("Mine"))
					},
					[{ type: "style.modify", styleId: "Mine", definition: { basedOn: base } }]
				)

				// The save reads back as the edit shows it, or is refused.
				expect(await zipPartText(bytes, "styles.xml")).toMatch(
					new RegExp(`style:name="Mine"[^>]*style:parent-style-name="${base}"`, "u")
				)
			}
	})

	it("stay where a style takes others, a locked block in it left as it is", async () => {
		const locked = '<text:p text:style-name="P2">Locked<office:unknown/></text:p>'
		const editing = await editOdt(
			odtBytes({
				styles: DEFAULTS + paragraphStyle("Tabbed", "", stops("5cm", "10cm")) + paragraphStyle("Mine", ""),
				automatic:
					paragraphStyle("P1", 'fo:margin-left="1cm"', "", "Mine") + paragraphStyle("P2", 'fo:margin-left="0cm"', "", "Mine"),
				body: `<text:p text:style-name="P1">Hello marked words</text:p>${locked}`
			})
		)

		expect(editing.locked).toBe(1)
		expect(await editing.editor.execute({ type: "style.modify", styleId: "Mine", definition: { basedOn: "Tabbed" } })).toBe(true)
		expect((await saved(editing)).content).toContain(locked)
	})

	it("read a style's own tab stops in the place of those of the one it is based on", async () => {
		const parts = {
			styles:
				DEFAULTS +
				paragraphStyle("Tabbed", "", stops("5cm", "10cm")) +
				paragraphStyle("Over", "", stops("3cm", "5cm"), "Tabbed") +
				paragraphStyle("None", "", "<style:tab-stops/>", "Tabbed"),
			body: '<text:p text:style-name="Over">Hello marked words</text:p><text:p text:style-name="None">Next</text:p>'
		}
		const styles = await document(odtBytes(parts), "word/styles.xml")
		const tabs = (name: string): string | undefined =>
			new RegExp(`w:styleId="${name}">.*?<w:tabs>(.*?)</w:tabs>`, "u").exec(styles)?.[1]

		expect(tabs("Over")).toBe('<w:tab w:val="clear" w:pos="5669"/><w:tab w:val="left" w:pos="1701"/><w:tab w:val="left" w:pos="2835"/>')
		expect(tabs("None")).toBe('<w:tab w:val="clear" w:pos="2835"/><w:tab w:val="clear" w:pos="5669"/>')
		expect((await edited(parts, [{ type: "paragraph.tabs", clearAll: true }])).properties).toContain("<style:tab-stops/>")
	})
})

describe("indents of a list item", () => {
	const item = (text: string): string =>
		`<text:list text:style-name="L1"><text:list-item><text:p>Hello marked words</text:p>${text}</text:list-item></text:list><text:p>End</text:p>`

	it.each<[string, DocxEditorCommand, string]>([
		[
			"its first line",
			{ type: "paragraph.indent", firstLine: 300 },
			'fo:margin-left="36pt" fo:margin-right="0pt" fo:text-indent="15pt"'
		],
		["its start", { type: "paragraph.indent", start: 560 }, 'fo:margin-left="28pt" fo:margin-right="0pt" fo:text-indent="-18pt"']
	])("keep the list's other side with %s changed", async (_name, command, properties) => {
		expect((await edited({ automatic: LIST, body: item("") }, [command])).properties).toContain(properties)
	})

	it("keep the list's other sides in a converted document", async () => {
		const w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
		const result = await convertText(
			buildDocx({
				body: '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:ind w:right="200"/></w:pPr><w:r><w:t>One</w:t></w:r></w:p>',
				parts: [
					{
						name: "word/numbering.xml",
						contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml",
						data: `<?xml version="1.0"?><w:numbering ${w}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`
					}
				],
				relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
			}),
			"docx",
			"odt"
		)

		if (!result.ok) throw new Error("not converted")

		expect(await zipPartText(result.bytes)).toContain('fo:margin-left="36pt" fo:margin-right="10pt" fo:text-indent="-18pt"')
	})

	it.each<[string, DocxEditorCommand, string]>([
		["given a label", { type: "list.bullet" }, 'fo:margin-left="36pt" fo:margin-right="0pt" fo:text-indent="0pt"'],
		["cleared of its formatting", { type: "format.clearAll" }, 'fo:margin-left="0pt" fo:margin-right="0pt" fo:text-indent="0pt"']
	])("are stated for the item's second paragraph %s", async (_name, command, properties) => {
		const editing = await opened({ automatic: LIST, body: item("<text:p>Second</text:p>") })
		const at = paragraphAt(editing, 1) + 1

		editing.session.dispatch(editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, at, at + 6)))
		expect(await editing.editor.execute(command)).toBe(true)
		expect(await zipPartText((await saveOdt(editing)).bytes)).toContain(`<style:paragraph-properties ${properties}`)
	})
})

describe("paragraph borders", () => {
	it("saves borders in the automatic colour as black", async () => {
		const bottom = await edited(PLAIN, [{ type: "paragraph.borders", bottom: LINE }])

		expect(bottom.properties).toContain('fo:border-bottom="0.5pt solid #000000"')
		expect(bottom.properties).toContain('fo:padding-bottom="1pt"')

		const box = await edited(PLAIN, [{ type: "paragraph.borders", top: LINE, start: LINE, bottom: LINE, end: LINE }])

		for (const side of ["top", "left", "bottom", "right"]) expect(box.properties).toContain(`fo:border-${side}="0.5pt solid #000000"`)
	})

	it("saves a horizontal line", async () => {
		const editing = await opened(PLAIN)

		expect(await editing.editor.execute({ type: "insert.horizontalLine" })).toBe(true)
		expect((await saved(editing)).content).toContain('fo:border-bottom="0.75pt solid #000000"')
	})

	const RED = { style: "single", size: 8, space: 0, color: "FF0000" } as const

	it("writes every side in effect with one added over a style's", async () => {
		const { properties } = await edited(common('fo:border-bottom="1pt solid #0000ff" fo:padding-bottom="2pt"'), [
			{ type: "paragraph.borders", top: RED }
		])

		expect(properties).toContain('fo:border-top="1pt solid #ff0000"')
		expect(properties).toContain('fo:border-bottom="1pt solid #0000ff"')
		expect(properties).toContain('fo:padding-bottom="2pt"')
	})

	it("adds one over a style's that says none, and one two styles up", async () => {
		expect((await edited(common('fo:border="none"'), [{ type: "paragraph.borders", top: RED }])).properties).toContain(
			'fo:border-top="1pt solid #ff0000"'
		)

		const above = {
			styles:
				DEFAULTS +
				paragraphStyle("Boxed", 'fo:border-bottom="1pt solid #0000ff"') +
				paragraphStyle("Fancy", 'fo:text-align="end"', "", "Boxed"),
			body: '<text:p text:style-name="Fancy">Hello marked words</text:p>'
		}

		expect((await edited(above, [{ type: "paragraph.borders", top: RED }])).properties).toContain(
			'fo:border-bottom="1pt solid #0000ff"'
		)
	})

	it("switches a style's borders off, their padding with them", async () => {
		const box = common('fo:border="0.5pt solid #000000" fo:padding="2pt"')
		const none = await edited(box, [{ type: "paragraph.borders", top: null, start: null, bottom: null, end: null }])

		for (const side of ["top", "left", "bottom", "right"]) {
			expect(none.properties).toContain(`fo:border-${side}="none"`)
			expect(none.properties).toContain(`fo:padding-${side}="0pt"`)
		}

		const open = await edited(box, [{ type: "paragraph.borders", bottom: null }])

		expect(open.properties).toContain('fo:border-bottom="none"')
		expect(open.properties).toContain('fo:border-top="0.5pt solid #000000"')
	})

	const NO_SIDES = { type: "paragraph.borders", top: null, start: null, bottom: null, end: null } as const

	it("switches off or replaces the line of a style as LibreOffice's Horizontal Line, kept from its neighbours'", async () => {
		const attributes =
			'fo:padding="0cm" fo:border-left="none" fo:border-right="none" fo:border-top="none" fo:border-bottom="0.5pt solid #808080" style:join-border="false"'

		for (const line of [common(attributes), automatic(attributes)]) {
			expect((await edited(line, [{ type: "paragraph.borders", bottom: LINE }])).properties).toMatch(
				/fo:border-bottom="0\.5pt solid #000000".* style:join-border="true"/u
			)
			// Another side changed leaves it.
			expect((await edited(line, [{ type: "paragraph.borders", top: LINE }])).properties).not.toContain('style:join-border="true"')
		}

		for (const command of [NO_SIDES, { type: "paragraph.borders", bottom: null }] as const) {
			const { properties } = await edited(common(attributes), [command])

			expect(properties).toContain('fo:border-bottom="none"')
			expect(properties).toContain('style:join-border="true"')
		}
	})

	it("switches a style's borders off with their shadow", async () => {
		const { properties } = await edited(common('fo:border="0.5pt solid #000000" style:shadow="#808080 0.18cm 0.18cm"'), [NO_SIDES])

		expect(properties).toContain('fo:border-top="none"')
		expect(properties).toContain('style:shadow="none"')
	})

	it("takes a paragraph's own away with their shadow, and with what keeps them from its neighbours'", async () => {
		const own = automatic(
			'fo:text-align="center" fo:border="0.5pt solid #000000" style:join-border="false" style:shadow="#808080 0.18cm 0.18cm"'
		)

		expect((await edited(own, [NO_SIDES])).properties).toBe('<style:paragraph-properties fo:text-align="center"/>')
	})

	it("keeps hairlines beside a side changed", async () => {
		const hairlines = 'fo:border="0.06pt solid #000000" fo:padding="0.049cm"'

		for (const parts of [common(hairlines), automatic(hairlines)]) {
			const { properties } = await edited(parts, [{ type: "paragraph.borders", top: RED }])

			expect(properties).toContain('fo:border-top="1pt solid #ff0000"')

			for (const side of ["left", "bottom", "right"]) {
				expect(properties).toContain(`fo:border-${side}="0.06pt solid #000000"`)
				expect(properties).toContain(`fo:padding-${side}="1.4pt"`)
			}
		}
	})

	const DOUBLE = 'fo:border="1.5pt double #000000" style:border-line-width="0.5pt 0.5pt 0.5pt"'

	it("keeps a double border of the paragraph where another property or one side changes", async () => {
		for (const command of [{ type: "align.center" }, { type: "paragraph.spacing", before: 240 }] as const) {
			const { properties } = await edited(automatic(DOUBLE), [command])

			expect(properties).toContain('fo:border-left="1.5pt double #000000"')
			expect(properties).toContain('style:border-line-width-left="0.5pt 0.5pt 0.5pt"')
		}

		const { properties } = await edited(automatic(DOUBLE), [{ type: "paragraph.borders", top: RED }])

		expect(properties).toContain('fo:border-top="1pt solid #ff0000"')
		expect(properties).toContain('fo:border-left="1.5pt double #000000"')
	})

	it("keeps them in the second half of a paragraph split, and in a list", async () => {
		const { content } = await split(automatic(`${DOUBLE} style:join-border="false"`))
		const styles = [...content.matchAll(/<style:paragraph-properties [^>]*style:join-border="false"[^>]*>/gu)]

		expect(styles).toHaveLength(2)
		expect(styles[1]?.[0]).toContain('fo:border-left="1.5pt double #000000"')

		const listed = await edited(automatic(`fo:margin-left="1cm" ${DOUBLE}`), [{ type: "list.bullet" }])

		expect(listed.content).toContain("<text:list")
		expect(listed.content).toContain('fo:border-left="1.5pt double #000000"')
	})

	it("copies a style's double borders beside a side changed", async () => {
		const { properties } = await edited(common(DOUBLE), [{ type: "paragraph.borders", top: RED }])

		expect(properties).toContain('fo:border-top="1pt solid #ff0000"')
		expect(properties).toContain('fo:border-left="1.5pt double #000000"')
		expect(properties).toContain('style:border-line-width-left="0.5pt 0.5pt 0.5pt"')
	})

	it("keeps a line w:pBdr has no name for beside a side changed", async () => {
		const { properties } = await edited(automatic('fo:border="1.1pt double-thin #000000"'), [{ type: "paragraph.borders", top: RED }])

		expect(properties).toContain('fo:border-top="1pt solid #ff0000"')
		expect(properties).toContain('fo:border-bottom="1.1pt double-thin #000000"')
	})

	it("adds no side to a single border where another property changes", async () => {
		const { properties } = await edited(automatic('fo:border-bottom="1pt solid #0000ff"'), [{ type: "align.center" }])

		expect(properties).toContain('fo:border-bottom="1pt solid #0000ff"')
		expect(properties).not.toContain("fo:border-top")
	})

	it("keeps the paragraph's borders where its style changes", async () => {
		const parts = {
			styles:
				DEFAULTS +
				paragraphStyle("Fancy", 'fo:border="1pt solid #ff0000" fo:padding="3pt"') +
				paragraphStyle("Quote", 'fo:border="2pt solid #00ff00"'),
			automatic: paragraphStyle("P1", 'fo:border-bottom="1pt solid #0000ff"', "", "Fancy"),
			body: '<text:p text:style-name="P1">Hello marked words</text:p>'
		}
		const { properties } = await edited(parts, [{ type: "style.apply", styleId: "Quote" }])

		expect(properties).toContain('fo:border-bottom="1pt solid #0000ff"')
		expect(properties).toContain('fo:border-top="1pt solid #ff0000"')
	})
})

describe("space above and below a paragraph", () => {
	it.each([
		["above over none", "0cm", "0.247cm", { before: 240 }, "12pt", "7pt"],
		["above taken away", "12pt", "6pt", { before: 0 }, "0pt", "6pt"],
		["below taken away", "12pt", "6pt", { after: 0 }, "12pt", "0pt"],
		["below as the style's", "12pt", "6pt", { before: 0, after: 120 }, "0pt", "6pt"]
	] as const)("writes both sides with one changed: %s", async (_name, top, bottom, amounts, above, below) => {
		const { properties } = await edited(common(`fo:margin-top="${top}" fo:margin-bottom="${bottom}"`), [
			{ type: "paragraph.spacing", ...amounts }
		])

		expect(properties).toContain(`fo:margin-top="${above}"`)
		expect(properties).toContain(`fo:margin-bottom="${below}"`)
	})

	it("writes both sides of a style with one changed over the style it is based on, and of a new one", async () => {
		const styles =
			DEFAULTS +
			paragraphStyle("Body", 'fo:margin-top="0cm" fo:margin-bottom="0.247cm"') +
			paragraphStyle("Child", 'fo:text-align="end"', "", "Body")
		const styled = async (style: string, command: DocxEditorCommand): Promise<string> =>
			zipPartText(
				(await edited({ styles, body: `<text:p text:style-name="${style}">Hello marked words</text:p>` }, [command])).bytes,
				"styles.xml"
			)
		const both = (name: string): RegExp =>
			new RegExp(
				`style:name="${name}"[^>]*><style:paragraph-properties(?=[^>]*fo:margin-bottom="7pt")(?=[^>]*fo:margin-top="12pt")`,
				"u"
			)

		expect(await styled("Child", { type: "style.modify", styleId: "Child", definition: { spaceBefore: 240 } })).toMatch(both("Child"))
		expect(
			await styled("Body", {
				type: "style.create",
				kind: "paragraph",
				name: "Mine",
				definition: { basedOn: "Body", spaceBefore: 240 }
			})
		).toMatch(both("Mine"))
	})

	it("adds neither where only the line spacing changes", async () => {
		const { properties } = await edited(common('fo:margin-top="12pt" fo:margin-bottom="6pt"'), [
			{ type: "paragraph.lineSpacing", rule: "auto", value: 360 }
		])

		expect(properties).toContain('fo:line-height="150%"')
		expect(properties).not.toContain("fo:margin-")
	})

	it("keeps both in a converted document, in its paragraphs and its styles", async () => {
		const styles =
			'<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:pPrDefault><w:pPr><w:spacing w:after="80"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:after="160"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Above"><w:name w:val="Above"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="240"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Alone"><w:name w:val="Alone"/><w:pPr><w:spacing w:before="240"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Lines"><w:name w:val="Lines"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr></w:style></w:styles>'
		const result = await convertText(
			buildDocx({
				body: '<w:p><w:pPr><w:spacing w:before="240"/></w:pPr><w:r><w:t>One</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Above"/></w:pPr><w:r><w:t>Two</w:t></w:r></w:p>',
				parts: [
					{
						name: "word/styles.xml",
						contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
						data: styles
					}
				],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			}),
			"docx",
			"odt"
		)

		if (!result.ok) throw new Error("not converted")

		const properties = (xml: string, name: string): string =>
			new RegExp(`<style:style style:name="${name}"[^>]*><style:paragraph-properties([^>]*)>`, "u").exec(xml)?.[1] ?? ""
		const styled = await zipPartText(result.bytes, "styles.xml")

		expect(properties(await zipPartText(result.bytes), "P1")).toMatch(/fo:margin-bottom="8pt" fo:margin-top="12pt"/u)
		expect(properties(styled, "Above")).toMatch(/fo:margin-bottom="8pt" fo:margin-top="12pt"/u)
		expect(properties(styled, "Alone")).toMatch(/fo:margin-bottom="4pt" fo:margin-top="12pt"/u)
		expect(properties(styled, "Lines")).not.toContain("fo:margin-")

		const back = await translateOdt(bytesSource(result.bytes))

		if (!back.ok) throw new Error(back.message)

		expect(decodeUtf8(back.translation.parts.get("word/document.xml") as Uint8Array)).toContain(
			'<w:spacing w:before="240" w:after="160"/>'
		)
	})
})
