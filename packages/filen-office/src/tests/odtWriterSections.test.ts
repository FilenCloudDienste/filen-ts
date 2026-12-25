import { describe, expect, it } from "vitest"
import { TextSelection } from "prosemirror-state"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { splitParagraph } from "../core/docx/paged/index"
import { translateOdt } from "../core/odt/index"
import { writeOdt } from "../core/odt/write/writer"
import { paragraphAttributes } from "../core/odt/write/inverse"
import { documentXml, odtBytes, type OdtParts } from "./odtFixtures"
import { editOdt, odtEditsOf, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"

// Saves of page styles, section breaks and lists the writer once refused or wrote wrongly, each read back by the
// writer's proof (a save that reads otherwise than its edit is refused).

const STYLES =
	'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style><style:style style:name="Standard" style:family="paragraph"/>'
const LAYOUT = (name: string, top: string, header = ""): string =>
	`<style:page-layout style:name="${name}"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="${top}" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/>${header}</style:page-layout>`
const HEADER_STYLE =
	'<style:header-style><style:header-footer-properties fo:min-height="0.5cm" fo:margin-bottom="0.5cm"/></style:header-style>'
// A first page with a header of its own on a layout of its own, the rest without one (as LibreOffice converts Word's
// title pages).
const TITLED: OdtParts = {
	styles: STYLES,
	stylesAutomatic: `${LAYOUT("pm1", "2cm")}${LAYOUT("pm2", "1.5cm", HEADER_STYLE)}`,
	masters:
		'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="First_20_Page" style:display-name="First Page" style:page-layout-name="pm2" style:next-style-name="Standard"><style:header><text:p>Title header</text:p></style:header></style:master-page>',
	automatic:
		'<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="First_20_Page"/>',
	body: `<text:p text:style-name="P1">Opening</text:p>${["Two", "Three", "Four", "Five"].map(text => `<text:p>${text}</text:p>`).join("")}`
}

type Edit = (e: OdtEditing) => Promise<void> | void

const caret =
	(index: number, command: DocxEditorCommand): Edit =>
	async e => {
		const at = paragraphAt(e, index) + 2

		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))
		await e.editor.execute(command)
	}

async function save(parts: OdtParts, ...edits: Edit[]): Promise<{ content: string; styles: string }> {
	const e = await editOdt(odtBytes(parts))

	for (const edit of edits) await edit(e)

	const bytes = (await writeOdt(e.source, await odtEditsOf(e))).bytes

	return { content: await zipPartText(bytes), styles: await zipPartText(bytes, "styles.xml") }
}

const PAGE = caret(1, { type: "page.setup", orientation: "landscape", margins: { left: 1080 } } as DocxEditorCommand)
const BREAK = caret(3, { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand)

describe("ODT writer: page styles and sections", () => {
	it("reads a header only the first page shows where the first page's layout puts it", async () => {
		const xml = await documentXml(TITLED)

		// pm2's top margin (1.5 cm), not pm1's: the header the title page shows starts there.
		expect(xml).toMatch(/<w:pgMar [^>]*w:header="850"/u)
	})

	it("sets up a section with a first page of its own on both its layouts", async () => {
		const { styles } = await save(TITLED, PAGE)

		expect(styles).toMatch(
			/<style:page-layout style:name="pm1"><style:page-layout-properties [^>]*style:print-orientation="landscape"/u
		)
		expect(styles).toMatch(
			/<style:page-layout style:name="pm2"><style:page-layout-properties [^>]*style:print-orientation="landscape"/u
		)
	})

	it("sets up a section split off by a new break apart from the rest, on copies of its pages", async () => {
		const { content, styles } = await save(TITLED, BREAK, PAGE)

		const opening = /<text:p text:style-name="([^"]+)">Opening/u.exec(content)?.[1]
		const master = new RegExp(`<style:style style:name="${opening}"[^>]*style:master-page-name="([^"]+)"`, "u").exec(content)?.[1]
		const layout = new RegExp(`<style:master-page style:name="${master}" style:page-layout-name="([^"]+)"`, "u").exec(styles)?.[1]

		// The part before the break on copies set up landscape; the rest still on the source's pages.
		expect(master).not.toBe("First_20_Page")
		expect(styles).toMatch(
			new RegExp(
				`<style:page-layout style:name="${layout}"><style:page-layout-properties [^>]*style:print-orientation="landscape"`,
				"u"
			)
		)
		expect(styles).toMatch(/<style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm"/u)
	})

	it("keeps a paragraph's page style when a list takes it in", async () => {
		const { content } = await save(
			{
				...TITLED,
				automatic: `${TITLED.automatic ?? ""}<style:style style:name="P2" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="Standard"/>`,
				body: '<text:p text:style-name="P1">Opening</text:p><text:p>Two</text:p><text:p text:style-name="P2">Turns the page</text:p>'
			},
			caret(2, { type: "list.bullet" } as DocxEditorCommand)
		)
		const style = /<text:p text:style-name="([^"]+)">Turns the page/u.exec(content)?.[1]

		expect(content).toMatch(new RegExp(`<style:style style:name="${style}"[^>]*style:master-page-name="Standard"`, "u"))
	})

	it("writes a style name holding a replacement pattern ($1) literally into the start tag it restyles", async () => {
		// The opening paragraph moves to a copy of its page; the source already has a style for that copy, named "P$1".
		const { content } = await save(
			{
				...TITLED,
				automatic: `${TITLED.automatic ?? ""}<style:style style:name="P$1" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="First_20_Page_2"/>`
			},
			BREAK,
			PAGE
		)

		expect(/<text:p text:style-name="([^"]+)">Opening/u.exec(content)?.[1]).toBe("P$1")
	})

	it("never gives a paragraph the start tag of one whose style breaks the page", async () => {
		const { content } = await save(
			{
				styles: STYLES,
				automatic:
					'<style:style style:name="Brk" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:break-before="page"/></style:style>',
				body: '<text:p text:style-name="Brk">First</text:p><text:p>Second</text:p>'
			},
			caret(1, { type: "list.bullet" } as DocxEditorCommand)
		)

		expect(content).not.toMatch(/<text:p text:style-name="Brk">Second/u)
	})

	it("reads a space after a picture anchored as a character (Part 3 §6.1.2)", async () => {
		const xml = await documentXml({
			styles: STYLES,
			body: '<text:p>a<draw:frame text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/x.png"/></draw:frame> b</text:p>'
		})

		expect(xml).toContain('<w:t xml:space="preserve"> b</w:t>')
	})

	it("writes left and right alignment as they are, whatever the paragraph's direction", () => {
		const left = paragraphAttributes(
			"jc",
			{ attributes: new Map([["val", "left"]]), children: "" },
			{ tabsRelativeToIndent: true, marginLeft: 0 }
		)

		expect(left?.attributes).toEqual([["fo:text-align", "left"]])
	})

	it("reads a change's date given alone as that day's midnight (a WordprocessingML date and time)", async () => {
		const xml = await documentXml({
			styles: STYLES,
			body: '<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:insertion><office:change-info><dc:creator>Ann</dc:creator><dc:date>1970-01-01</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes><text:p><text:change-start text:change-id="c1"/>new<text:change-end text:change-id="c1"/></text:p>'
		})

		expect(xml).toContain('w:date="1970-01-01T00:00:00"')
	})

	it("keeps a header table that follows the page at the widths it shows when the page is set up anew", async () => {
		const { styles } = await save(
			{
				styles: STYLES,
				stylesAutomatic: `${LAYOUT("pm1", "2cm", HEADER_STYLE)}<style:style style:name="HT" style:family="table"><style:table-properties style:width="17cm" table:align="margins"/></style:style><style:style style:name="HT.A" style:family="table-column"><style:table-column-properties style:rel-column-width="1*"/></style:style>`,
				masters:
					'<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header><table:table table:name="Head" table:style-name="HT"><table:table-column table:style-name="HT.A" table:number-columns-repeated="2"/><table:table-row><table:table-cell office:value-type="string"><text:p>Left</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>Right</text:p></table:table-cell></table:table-row></table:table></style:header></style:master-page>',
				body: ["One", "Two", "Three"].map(text => `<text:p>${text}</text:p>`).join("")
			},
			PAGE
		)
		const style = /<table:table table:name="Head" table:style-name="([^"]+)"/u.exec(styles)?.[1]

		expect(style).not.toBe("HT")
		expect(styles).toMatch(
			new RegExp(
				`<style:style style:name="${style}"[^>]*><style:table-properties [^>]*style:width="[\\d.]+pt" table:align="left"`,
				"u"
			)
		)
	})

	it("writes a section break before a right-to-left list item aligned as it was", async () => {
		const LS =
			'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="1.27cm"/></style:list-level-properties></text:list-level-style-number></text:list-style>'
		const { content } = await save(
			{
				styles: STYLES,
				automatic: `${LS}<style:style style:name="R" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="left" style:writing-mode="rl-tb"/></style:style>`,
				body: `<text:list text:style-name="L1">${["אחד", "שתיים", "שלוש", "ארבע"].map(text => `<text:list-item><text:p text:style-name="R">${text}</text:p></text:list-item>`).join("")}</text:list>`
			},
			BREAK
		)

		// The item after the break takes a style of its own (its page style): aligned left, not to its start (right).
		expect(content).toMatch(
			/<style:style [^>]*style:master-page-name="[^"]+"[^>]*><style:paragraph-properties [^>]*fo:text-align="left"/u
		)
		expect(content).not.toContain('fo:text-align="start"')
	})

	it("starts a section's page style at the paragraph a new break before its first one leaves first", async () => {
		const { content } = await save(
			{
				styles: STYLES,
				masters:
					'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Second" style:page-layout-name="pm1"/>',
				automatic:
					'<style:style style:name="S2" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="Second"/>',
				body: '<text:p>One</text:p><text:p/><text:p text:style-name="S2">Three</text:p><text:p>Four</text:p>'
			},
			async e => {
				const at = paragraphAt(e, 1) + 1

				e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))
				await e.editor.execute({ type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand)
			}
		)
		const masters = [...content.matchAll(/style:master-page-name="([^"]+)"/gu)].map(match => match[1])

		expect(new Set(masters).size).toBeGreaterThanOrEqual(2)
	})

	describe("a block put before the first one of a page style", () => {
		const PAGE_STYLES: OdtParts = {
			styles: `${STYLES}<style:style style:name="Cover" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="Wide"/>`,
			stylesAutomatic: `${LAYOUT("pm1", "2cm")}${LAYOUT("pm2", "2cm").replace('"21cm" fo:page-height="29.7cm"', '"29.7cm" fo:page-height="21cm"')}`,
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Wide" style:page-layout-name="pm2"/>',
			automatic: [
				["Same", 'style:master-page-name="Standard"', ""],
				["Wide1", 'style:master-page-name="Wide"', ""],
				["Fifth", 'style:master-page-name="Wide"', '<style:paragraph-properties style:page-number="5"/>']
			]
				.map(
					([name, master, properties]) =>
						`<style:style style:name="${name}" style:family="paragraph" style:parent-style-name="Standard" ${master}>${properties}</style:style>`
				)
				.join(""),
			body: ""
		}
		const first = (style: string): string => `<text:p text:style-name="${style}">Zero</text:p><text:p>One</text:p>`
		// Enter at the start of paragraph `index`, then a title typed before it.
		const title =
			(index: number): Edit =>
			e => {
				const at = paragraphAt(e, index) + 1

				e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))

				const split = splitParagraph(e.session.state, e.session.formats)

				if (split === null) throw new Error("no split")

				e.session.dispatch(split)
				e.session.dispatch(e.session.state.tr.insertText("Title", at))
			}
		// Each section's page width and page number, and each paragraph's text, those with a page break marked.
		const shown = (xml: string): string =>
			[...xml.matchAll(/<w:p>.*?<\/w:p>|<w:p\/>|<w:sectPr>.*?<\/w:sectPr>/gu)]
				.map(([part]) => {
					const text = [...part.matchAll(/<w:t(?: [^>]*)?>([^<]*)/gu)].map(run => run[1]).join("")
					const number = /<w:pgNumType [^>]*w:start="(\d+)"/u.exec(part)?.[1]
					const width = /<w:pgSz [^>]*w:w="(\d+)"/u.exec(part)?.[1]

					return `${text}${part.includes("<w:pageBreakBefore") ? "^" : ""}${width === undefined ? "" : `[${width}${number === undefined ? "" : ` from ${number}`}]`}`
				})
				.join("|")

		it.each<[string, string, Edit, string]>([
			["a paragraph, a page style of its own", first("Wide1"), title(0), "Title|Zero|One|[16838]"],
			["a paragraph, the default page style by name", first("Same"), title(0), "Title|Zero|One|[11906]"],
			["a paragraph, a page style its common style names", first("Cover"), title(0), "Title|Zero|One|[16838]"],
			["a paragraph, page numbers starting anew", first("Fifth"), title(0), "Title|Zero|One|[16838 from 5]"],
			[
				"a table",
				first("Wide1"),
				async e => {
					e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, paragraphAt(e, 0) + 1)))
					await e.editor.execute({ type: "table.insert", rows: 1, cols: 1 } as DocxEditorCommand)
				},
				"|Zero|One|[16838]"
			],
			["a paragraph, further on", `<text:p>Before</text:p>${first("Wide1")}`, title(1), "Before[11906]|Title|Zero|One|[16838]"],
			[
				"a paragraph, the pages set up too",
				first("Wide1"),
				async e => {
					await title(0)(e)
					await PAGE(e)
				},
				"Title|Zero|One|[16838]"
			],
			[
				"a paragraph, a section break after it",
				first("Fifth"),
				async e => {
					await title(0)(e)
					await caret(1, { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand)(e)
				},
				"Title|Z[16838 from 5]|ero|One|[16838]"
			]
		])("stays on its pages: %s", async (_name, body, edit, expected) => {
			const e = await editOdt(odtBytes({ ...PAGE_STYLES, body }))

			await edit(e)

			const read = await translateOdt(bytesSource((await writeOdt(e.source, await odtEditsOf(e))).bytes))

			if (!read.ok) throw new Error(read.message)

			expect(shown(decodeUtf8(read.translation.parts.get("word/document.xml") as Uint8Array))).toBe(expected)
		})
	})

	it("keeps a removed first paragraph's bookmark and page style at the paragraph after it", async () => {
		const { content } = await save(
			{
				...TITLED,
				body: '<text:p text:style-name="P1"><text:bookmark-start text:name="Top"/>Opening</text:p><text:p>Two</text:p><text:p>Th<text:bookmark-end text:name="Top"/>ree</text:p>'
			},
			e => {
				const at = paragraphAt(e, 0)

				e.session.dispatch(e.session.state.tr.delete(at, at + (e.session.state.doc.nodeAt(at)?.nodeSize ?? 0)))
			}
		)

		const style = /<text:p text:style-name="([^"]+)"><text:bookmark-start text:name="Top"\/>Two/u.exec(content)?.[1]

		expect(content).toMatch(new RegExp(`<style:style style:name="${style}"[^>]*style:master-page-name="First_20_Page"`, "u"))
	})

	describe("a columned section the document starts with", () => {
		const COLUMNED: OdtParts = {
			styles: STYLES,
			stylesAutomatic: LAYOUT("pm1", "2cm"),
			automatic:
				'<style:style style:name="Sect1" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="18pt"/></style:section-properties></style:style>',
			body: '<text:section text:name="S" text:style-name="Sect1"><text:p>In one</text:p><text:p>In two</text:p></text:section><text:p>After</text:p>'
		}

		it("takes new columns in its section style", async () => {
			const { content, styles } = await save(
				COLUMNED,
				caret(0, { type: "page.setup", columns: { count: 3, space: 720, separator: false } } as DocxEditorCommand)
			)
			const name = /<text:section text:name="S" text:style-name="([^"]+)">/u.exec(content)?.[1]

			expect(content).toMatch(
				new RegExp(
					`<style:style style:name="${name}" style:family="section"><style:section-properties><style:columns fo:column-count="3"`,
					"u"
				)
			)
			expect(styles).not.toContain("<style:columns")
		})

		it("takes new columns and a page setup at once", async () => {
			const setups: Record<string, unknown>[] = [{ margins: { left: 1080 } }, { columns: { count: 3, space: 720, separator: false } }]

			for (const order of [setups, [...setups].reverse(), [Object.assign({}, ...setups) as Record<string, unknown>]]) {
				const { content, styles } = await save(
					COLUMNED,
					...order.map(setup => caret(0, { type: "page.setup", ...setup } as DocxEditorCommand))
				)
				const name = /<text:section text:name="S" text:style-name="([^"]+)">/u.exec(content)?.[1]

				expect(content).toMatch(
					new RegExp(
						`<style:style style:name="${name}" style:family="section"><style:section-properties><style:columns fo:column-count="3"`,
						"u"
					)
				)
				expect(styles).toContain('fo:margin-left="54pt"')
				expect(styles).not.toContain("<style:columns")
			}
		})

		it("has its page set up, its columns kept", async () => {
			const { content, styles } = await save(COLUMNED, caret(0, { type: "page.setup", margins: { left: 1080 } } as DocxEditorCommand))

			expect(styles).toContain('fo:margin-left="54pt"')
			expect(styles).not.toContain("<style:columns")
			expect(content).toContain('<text:section text:name="S" text:style-name="Sect1">')
		})
	})

	describe("a columned section that opens its page", () => {
		const OPENING: OdtParts = {
			styles: STYLES,
			stylesAutomatic: LAYOUT("pm1", "2cm"),
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Rest" style:page-layout-name="pm1"/>',
			automatic:
				'<style:style style:name="Sect1" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="18pt"/></style:section-properties></style:style>' +
				'<style:style style:name="P1" style:family="paragraph" style:master-page-name="Rest"/>',
			body: '<text:p>Zero</text:p><text:p>More</text:p><text:section text:name="S" text:style-name="Sect1"><text:p text:style-name="P1">In one</text:p><text:p>In two</text:p></text:section><text:p>After</text:p>'
		}
		const split =
			(index: number): Edit =>
			e => {
				const at = paragraphAt(e, index) + 3

				e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))

				const tr = splitParagraph(e.session.state, e.session.formats)

				if (tr === null) throw new Error("no split")

				e.session.dispatch(tr)
			}

		it.each([
			["its page turned", [caret(2, { type: "page.setup", orientation: "landscape" } as DocxEditorCommand), split(2)]],
			[
				"its page turned, a section break before it",
				[
					caret(2, { type: "page.setup", orientation: "landscape" } as DocxEditorCommand),
					split(2),
					caret(1, { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand)
				]
			]
		])("keeps every paragraph when one is split: %s", async (_name, edits) => {
			const { content } = await save(OPENING, ...edits)
			const inside = /<text:section .*?<\/text:section>/su.exec(content)?.[0] ?? ""

			expect(inside.match(/<text:p[ >]/gu)).toHaveLength(3)
			expect(inside).toContain("In two")
			expect(inside).not.toContain("After")
		})

		it("is not joined with the pages before it, whose text would go into its columns", async () => {
			const e = await editOdt(odtBytes(OPENING))

			e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, paragraphAt(e, 1) + 1)))
			expect(await e.editor.execute({ type: "section.deleteBreak" })).toBe(false)
		})
	})

	describe("a columned section keeps its content in its element", () => {
		const columned = (body: string): OdtParts => ({
			styles: STYLES,
			stylesAutomatic: LAYOUT("pm1", "2cm"),
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"/><style:master-page style:name="Rest" style:page-layout-name="pm1"/>',
			automatic:
				'<style:style style:name="Sect1" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="18pt"/></style:section-properties></style:style>' +
				'<style:style style:name="P1" style:family="paragraph" style:master-page-name="Rest"/>',
			body
		})
		const section = (style = ""): string =>
			`<text:section text:name="S" text:style-name="Sect1"><text:p${style}>In one</text:p><text:p>In two</text:p></text:section><text:p>After</text:p><text:p>End</text:p>`
		// The document starts with it, it opens a later page, or it is on a page with text before it.
		const FIRST = columned(section())
		const LATER = columned(`<text:p>First</text:p><text:p>Second</text:p>${section(' text:style-name="P1"')}`)
		const AMONG = columned(`<text:p>First</text:p><text:p>Second</text:p><text:p>Third</text:p>${section()}`)
		const inside = async (parts: OdtParts, edits: readonly Edit[]): Promise<string> => {
			const { content } = await save(parts, ...edits)

			return (/<text:section .*?<\/text:section>/su.exec(content)?.[0] ?? "").replace(/ text:style-name="[^"]*"|<text:s\/>/gu, "")
		}
		// Runs `command` in the paragraph starting with `text`, `offset` in; whether it must run.
		const run =
			(text: string, command: DocxEditorCommand, offset: number, runs: boolean): Edit =>
			async e => {
				let pos = -1

				e.session.state.doc.descendants((node, at) => {
					if (pos < 0 && node.isTextblock && node.textContent.startsWith(text)) pos = at

					return pos < 0
				})
				expect(pos).toBeGreaterThanOrEqual(0)
				e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, pos + 1 + offset)))
				expect(await e.editor.execute(command)).toBe(runs)
			}
		const at = (text: string, command: DocxEditorCommand): Edit => run(text, command, 2, true)
		const startOf = (text: string, command: DocxEditorCommand, runs: boolean): Edit => run(text, command, 0, runs)
		const type =
			(text: string): Edit =>
			e => {
				let pos = -1

				e.session.state.doc.descendants((node, at) => {
					if (node.text?.startsWith(text) === true) pos = at
				})
				e.session.dispatch(e.session.state.tr.insertText("New ", pos))
			}
		const MARGINS = { type: "page.setup", margins: { left: 1080 } } as DocxEditorCommand
		const TABLE = { type: "table.insert", rows: 2, cols: 2 } as DocxEditorCommand
		const NEXT_PAGE = { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand

		it("a table made in it, its page set up or its text edited in the same save", async () => {
			for (const [name, parts, edits] of [
				["page before", AMONG, [at("First", MARGINS), at("In one", TABLE)]],
				["page after", AMONG, [at("In one", TABLE), at("First", MARGINS)]],
				["page from it", FIRST, [at("In two", MARGINS), at("In one", TABLE)]],
				["text", AMONG, [at("In one", TABLE), type("In two")]]
			] as const) {
				const markup = await inside(parts, edits)

				expect([name, markup.match(/<table:table /gu)?.length]).toEqual([name, 1])
				expect(markup.indexOf("In one")).toBeLessThan(markup.indexOf("<table:table "))
				expect(markup.indexOf("In two")).toBeGreaterThan(markup.indexOf("</table:table>"))
				expect(markup).not.toContain("After")
			}
		})

		it("its columns, set for all the parts breaks in it make of it", async () => {
			const columns = (count: number, more = {}): DocxEditorCommand =>
				({ type: "page.setup", columns: { count, space: 720 }, ...more }) as DocxEditorCommand

			for (const parts of [FIRST, LATER])
				for (const [broken, first, later] of [
					["In one", "In", " one"],
					["In two", "In one", " two"]
				] as const)
					for (const text of [first, later])
						for (const count of [2, 3]) {
							const e = await editOdt(odtBytes(parts))

							for (const edit of [at(broken, NEXT_PAGE), startOf(text, columns(count), true), type("After")]) await edit(e)

							const { bytes } = await saveOdt(e)
							const content = await zipPartText(bytes)

							expect(content).toContain(`fo:column-count="${String(count)}" fo:column-gap="36pt"`)
							expect(/<text:section .*?<\/text:section>/su.exec(content)?.[0].match(/<text:p[ >]/gu)).toHaveLength(3)
							expect((await editOdt(bytes)).locked).toBe(0)
						}

			// One column would take in the text after it, on its page.
			for (const text of ["In one", " two"])
				expect((await inside(FIRST, [at("In two", NEXT_PAGE), startOf(text, columns(1), false)])).match(/<text:p>/gu)).toHaveLength(
					3
				)

			// The margins asked for with them stay the caret's page's.
			const { content, styles } = await save(
				FIRST,
				at("In two", NEXT_PAGE),
				startOf("In one", columns(3, { margins: { left: 1080 } }), true)
			)

			expect(styles.match(/fo:margin-left="54pt"/gu)).toHaveLength(1)
			expect(styles).toContain('fo:margin-left="2cm"')
			expect(content).toContain('fo:column-count="3"')
		})

		it("breaks made in it, the text around it edited in the same save", async () => {
			const split = "<text:p>In</text:p><text:p>one</text:p><text:p>In two</text:p>"

			for (const [name, parts, edits, texts] of [
				["first", FIRST, [at("In one", NEXT_PAGE), type("After")], split],
				[
					"first, its last paragraph",
					FIRST,
					[at("In two", NEXT_PAGE), type("After")],
					"<text:p>In one</text:p><text:p>In</text:p><text:p>two</text:p>"
				],
				["later", LATER, [at("In one", NEXT_PAGE), type("After"), type("Second")], split],
				["later, one before it too", LATER, [at("In one", NEXT_PAGE), at("First", NEXT_PAGE), type("After")], split]
			] as const) {
				const markup = await inside(parts, edits)

				expect([name, markup.match(/<text:p>/gu)?.length]).toEqual([name, 3])
				expect(markup).toContain(texts)
				expect(markup).not.toContain("After")
			}
		})
	})

	it("a page setup of every section on one page layout keeps the spacing of its header, once", async () => {
		const e = await editOdt(
			odtBytes({
				styles: STYLES,
				stylesAutomatic: LAYOUT(
					"pm1",
					"2cm",
					'<style:header-style><style:header-footer-properties fo:min-height="1cm" fo:margin-bottom="0.5cm"/></style:header-style>'
				),
				masters:
					'<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header><text:p>Running</text:p></style:header></style:master-page>' +
					'<style:master-page style:name="First" style:page-layout-name="pm1" style:next-style-name="Standard"/>',
				automatic: '<style:style style:name="P1" style:family="paragraph" style:master-page-name="First"/>',
				body: '<text:p text:style-name="P1">One</text:p><text:p>Text</text:p><text:p text:style-name="P1">Two</text:p><text:p>End</text:p>'
			})
		)

		for (const index of [0, 2]) await caret(index, { type: "page.setup", orientation: "landscape" } as DocxEditorCommand)(e)

		const styles = await zipPartText((await writeOdt(e.source, await odtEditsOf(e))).bytes, "styles.xml")

		expect(styles).toContain('style:print-orientation="landscape"')
		expect(/<style:header>.*?<\/style:header>/su.exec(styles)?.[0].match(/<text:p[ >]/gu)).toHaveLength(2)
	})

	it.each([
		["the paragraph after it starts", 0, "After", ["1080", "1080", "1134"]],
		["the paragraph after it starts, set up from there", 2, "After", ["1134", "1134", "1080"]],
		["its first paragraph starts", 0, "In", ["1080", "1134", "1134"]]
	])("a page setup where a columned section shares its page layout with the pages %s", async (_name, index, named, margins) => {
		const start = (words: string): string => `<text:p${words === named ? ' text:style-name="P1"' : ""}>${words}</text:p>`
		const e = await editOdt(
			odtBytes({
				styles: STYLES,
				stylesAutomatic: LAYOUT("pm1", "2cm"),
				masters: '<style:master-page style:name="Standard" style:page-layout-name="pm1"/>',
				automatic:
					'<style:style style:name="S1" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="1cm"/></style:section-properties></style:style>' +
					'<style:style style:name="P1" style:family="paragraph" style:master-page-name="Standard"/>',
				body: `<text:p>One</text:p><text:section text:style-name="S1" text:name="s1">${start("In")}</text:section>${start("After")}<text:p>End</text:p>`
			})
		)

		await caret(index, { type: "page.setup", margins: { left: 1080 } } as DocxEditorCommand)(e)

		const read = await translateOdt(bytesSource((await writeOdt(e.source, await odtEditsOf(e))).bytes))

		if (!read.ok) throw new Error(read.message)

		const xml = decodeUtf8(read.translation.parts.get("word/document.xml") as Uint8Array)

		expect([...xml.matchAll(/<w:pgMar [^>]*w:left="(\d+)"/gu)].map(match => match[1])).toEqual(margins)
		expect(xml.match(/<w:cols w:num="2"/gu)).toHaveLength(1)
	})

	it.each([{ margins: { left: 1080 } }, { orientation: "landscape" }])(
		"a page setup of a document that opens with a section in columns of its own spacing: %o",
		async setup => {
			const column = (share: number, start: string, end: string): string =>
				`<style:column style:rel-width="${share}*" fo:start-indent="${start}" fo:end-indent="${end}"/>`
			const columns = `<style:columns fo:column-count="2">${column(32767, "0cm", "0.5cm")}${column(32768, "0.5cm", "0cm")}</style:columns>`
			const { styles, content } = await save(
				{
					styles: STYLES,
					stylesAutomatic: LAYOUT("pm1", "2cm"),
					masters: '<style:master-page style:name="Standard" style:page-layout-name="pm1"/>',
					automatic: `<style:style style:name="S1" style:family="section"><style:section-properties>${columns}</style:section-properties></style:style>`,
					body: '<text:section text:style-name="S1" text:name="s1"><text:p>One</text:p><text:p>Two</text:p></text:section>'
				},
				caret(0, { type: "page.setup", ...setup } as DocxEditorCommand)
			)

			expect(content).toContain(columns)
			expect(styles).toContain("margins" in setup ? 'fo:margin-left="54pt"' : 'style:print-orientation="landscape"')
		}
	)

	describe("page columns a page setup leaves alone", () => {
		const columned = (columns: string): OdtParts => ({
			styles: STYLES,
			stylesAutomatic: `<style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm">${columns}</style:page-layout-properties></style:page-layout>`,
			body: "<text:p>One</text:p><text:p>Two</text:p><text:p>Three</text:p>"
		})
		const setup = (margins: Record<string, number>): Edit => caret(0, { type: "page.setup", margins } as DocxEditorCommand)
		const LINED =
			'<style:columns fo:column-count="2" fo:column-gap="0.5cm"><style:column-sep style:width="0.1cm" style:color="#ff0000" style:height="50%" style:vertical-align="middle"/></style:columns>'
		const UNEQUAL =
			'<style:columns fo:column-count="2"><style:column style:rel-width="3000*" fo:start-indent="0cm" fo:end-indent="0.25cm"/><style:column style:rel-width="6000*" fo:start-indent="0.25cm" fo:end-indent="0cm"/></style:columns>'

		it.each([{ left: 1080 }, { top: 1440 }])("keep the look of their line: %o", async margins => {
			expect((await save(columned(LINED), setup(margins))).styles).toContain(LINED)
		})
		it.each([{ left: 1080 }, { top: 1440 }])("of unequal widths keep their shares: %o", async margins => {
			expect((await save(columned(UNEQUAL), setup(margins))).styles).toContain(UNEQUAL)
		})
		it("keep the look of their line on the pages of a section split off", async () => {
			const { styles } = await save(
				columned(LINED),
				caret(1, { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand),
				setup({ left: 1080 })
			)

			expect(styles.split(LINED)).toHaveLength(3)
		})
	})

	describe("a section break deleted", () => {
		const PAGES = (same: boolean): OdtParts => ({
			styles: STYLES,
			stylesAutomatic: [
				["pm1", "21cm", "29.7cm"],
				["pm2", "29.7cm", "21cm"],
				["pm3", "14.8cm", "21cm"]
			]
				.map(
					([name, width, height]) =>
						`<style:page-layout style:name="${name}"><style:page-layout-properties fo:page-width="${same ? "21cm" : width}" fo:page-height="${same ? "29.7cm" : height}" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/></style:page-layout>`
				)
				.join(""),
			masters: ["Standard", "Second", "Third"]
				.map((name, k) => `<style:master-page style:name="${name}" style:page-layout-name="pm${k + 1}"/>`)
				.join(""),
			automatic:
				'<style:style style:name="S2" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="Second"/>' +
				'<style:style style:name="S3" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="Third"/>' +
				'<style:style style:name="S2h" style:family="paragraph" style:parent-style-name="Heading" style:master-page-name="Second"/>' +
				'<style:style style:name="T2" style:family="table" style:master-page-name="Second"><style:table-properties style:width="10cm" table:align="left"/></style:style>',
			body: ""
		})
		const table = (style: string, text: string): string =>
			`<table:table table:name="${text}"${style}><table:table-column/><table:table-row><table:table-cell office:value-type="string"><text:p>${text}</text:p></table:table-cell></table:table-row></table:table>`
		const second = (text: string): string => `<text:p text:style-name="S2">${text}</text:p>`
		const p = (text: string): string => (text === "" ? "<text:p/>" : `<text:p>${text}</text:p>`)
		const deleteBreak =
			(index: number): Edit =>
			async e => {
				const at = paragraphAt(e, index) + 1

				e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))
				expect(await e.editor.execute({ type: "section.deleteBreak" } as DocxEditorCommand)).toBe(true)
			}
		const enter =
			(index: number, offset: number): Edit =>
			e => {
				const at = paragraphAt(e, index) + 1 + offset

				e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))

				const split = splitParagraph(e.session.state, e.session.formats)

				if (split === null) throw new Error("no split")

				e.session.dispatch(split)
			}
		// The page sizes of the saved file's sections, and its text.
		const saved = async (same: boolean, body: string, edits: Edit[]): Promise<{ widths: string[]; text: string }> => {
			const e = await editOdt(
				odtBytes({ ...PAGES(same), styles: `${STYLES}<style:style style:name="Heading" style:family="paragraph"/>`, body })
			)

			for (const edit of edits) await edit(e)

			const read = await translateOdt(bytesSource((await writeOdt(e.source, await odtEditsOf(e))).bytes))

			if (!read.ok) throw new Error(read.message)

			const xml = decodeUtf8(read.translation.parts.get("word/document.xml") as Uint8Array)

			return {
				widths: [...xml.matchAll(/<w:pgSz [^>]*w:w="(\d+)"/gu)].map(match => match[1] ?? ""),
				text: [...xml.matchAll(/<w:p>.*?<\/w:p>|<w:p\/>/gu)]
					.map(paragraph => [...paragraph[0].matchAll(/<w:t(?: [^>]*)?>([^<]*)/gu)].map(run => run[1]).join(""))
					.join("|")
			}
		}
		const A4 = "11906"
		const WIDE = "16838"
		const SMALL = "8391"
		const cases: readonly [string, string, Edit[], string[], string][] = [
			["text | text", p("One") + p("Two") + second("Three") + p("Four"), [deleteBreak(0)], [WIDE], "One|TwoThree|Four"],
			["one paragraph | text", p("Two") + second("Three") + p("Four"), [deleteBreak(0)], [WIDE], "TwoThree|Four"],
			["empty | text", p("One") + p("") + second("Three") + p("Four"), [deleteBreak(0)], [WIDE], "One|Three|Four"],
			[
				"text | heading",
				p("One") + p("Two") + '<text:p text:style-name="S2h">Three</text:p>' + p("Four"),
				[deleteBreak(0)],
				[WIDE],
				"One|TwoThree|Four"
			],
			[
				"empty | empty, another empty one before",
				p("One") + p("") + p("Two") + p("") + second("") + p("Five"),
				[deleteBreak(0)],
				[WIDE],
				"One||Two||Five"
			],
			[
				"text | table",
				p("One") + p("Two") + table(' table:style-name="T2"', "Cell") + p("Four"),
				[deleteBreak(0)],
				[WIDE],
				"One|Two|Cell|Four"
			],
			[
				"table first | text",
				table("", "Cell") + p("Two") + second("Three") + p("Four"),
				[deleteBreak(1)],
				[WIDE],
				"Cell|TwoThree|Four"
			],
			[
				"one paragraph between two breaks, the later deleted",
				p("One") + p("Two") + second("Three") + '<text:p text:style-name="S3">Four</text:p>' + p("Five"),
				[deleteBreak(2)],
				[A4, SMALL],
				"One|Two|ThreeFour|Five"
			],
			[
				"both of two breaks",
				p("One") + p("Two") + second("Three") + p("Four") + '<text:p text:style-name="S3">Five</text:p>' + p("Six"),
				[deleteBreak(0), deleteBreak(0)],
				[SMALL],
				"One|TwoThree|FourFive|Six"
			],
			[
				"the first of two breaks",
				p("One") + p("Two") + second("Three") + p("Four") + '<text:p text:style-name="S3">Five</text:p>' + p("Six"),
				[deleteBreak(0)],
				[WIDE, SMALL],
				"One|TwoThree|Four|Five|Six"
			],
			[
				"text | text, a paragraph split before it",
				p("One two") + p("Two") + second("Three") + p("Four"),
				[enter(0, 3), deleteBreak(0)],
				[WIDE],
				"One| two|TwoThree|Four"
			]
		]

		it.each(cases)("%s, the pages set up apart", async (_name, body, edits, widths, text) => {
			expect(await saved(false, body, edits)).toEqual({ widths, text })
		})
		it.each(cases)("%s, the pages set up alike", async (_name, body, edits, widths, text) => {
			expect(await saved(true, body, edits)).toEqual({ widths: widths.map(() => A4), text })
		})
		describe("on page styles of their own", () => {
			const layout = (name: string, width: string, spacing = ""): string =>
				`<style:page-layout style:name="${name}"><style:page-layout-properties fo:page-width="${width}" fo:page-height="25cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/>${spacing}</style:page-layout>`
			const head = (kind: string, text: string): string =>
				text === "" ? "" : `<style:${kind}><text:p>${text}</text:p></style:${kind}>`
			// The header and footer texts of the first and the second page style.
			const styled = (first: string, later: string, footer = "", spacing = "", number = ""): OdtParts => ({
				...PAGES(false),
				stylesAutomatic: `${layout("pm1", "21cm", spacing)}${layout("pm2", "15cm")}`,
				masters:
					`<style:master-page style:name="Standard" style:page-layout-name="pm1">${head("header", first)}${head("footer", footer)}</style:master-page>` +
					`<style:master-page style:name="Second" style:page-layout-name="pm2">${head("header", later)}</style:master-page>`,
				automatic: `<style:style style:name="S2" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="Second">${number}</style:style>`,
				body: p("Title") + p("By me") + second("Chapter") + p("Text")
			})
			const SPACED =
				'<style:header-style><style:header-footer-properties fo:min-height="0.6cm" fo:margin-bottom="0.5cm"/></style:header-style>'
			const joined = async (parts: OdtParts, ...more: Edit[]): Promise<{ document: string; stories: string; content: string }> => {
				const e = await editOdt(odtBytes(parts))

				await deleteBreak(0)(e)
				for (const edit of more) await edit(e)

				const { bytes } = await writeOdt(e.source, await odtEditsOf(e))
				const read = await translateOdt(bytesSource(bytes))

				if (!read.ok) throw new Error(read.message)

				const part = (name: string): string => decodeUtf8(read.translation.parts.get(name) as Uint8Array)

				return {
					document: part("word/document.xml"),
					stories: [...read.translation.parts.keys()]
						.filter(name => /^word\/(?:header|footer)\d+\.xml$/u.test(name))
						.map(name => part(name).replace(/<[^>]*>/gu, ""))
						.join("|"),
					content: await zipPartText(bytes)
				}
			}

			// The later page style's are what the joined pages show, none where it has none.
			it.each([
				["the same header", "Head", "Head", "", "Head"],
				["headers of their own", "First", "Then", "", "Then"],
				["a header on the later only", "", "Then", "", "Then"],
				["a header on the first only", "First", "", "", ""],
				["a header and a footer on the first only", "First", "", "Foot", ""],
				["a footer on the first, a header on the later", "", "Then", "Foot", "Then"]
			])("%s", async (_name, first, second, footer, stories) => {
				for (const spacing of ["", SPACED]) {
					const saved = await joined(styled(first, second, footer, spacing))

					expect(saved.document.match(/<w:pgSz [^>]*>/gu)).toEqual([expect.stringContaining('w:w="8504"')])
					expect(saved.stories).toBe(stories)
				}
			})
			// The break taken out and put after another paragraph: before or after it, in either order.
			it.each([
				["no headers", "", ""],
				["the same header", "Head", "Head"],
				["headers of their own", "First", "Then"],
				["a header on the later only", "", "Then"],
				["a header on the first only", "First", ""]
			])("moved, with %s", async (_name, first, second) => {
				const parts = styled(first, second)
				const insert =
					(index: number, place: "start" | "inside" | "end"): Edit =>
					async e => {
						const from = paragraphAt(e, index) + 1
						const size = e.session.state.doc.nodeAt(from - 1)?.content.size ?? 0
						const at = from + (place === "start" ? 0 : place === "inside" ? 2 : size)

						e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, at)))
						expect(
							await e.editor.execute({ type: "insert.sectionBreak", kind: "nextPage" } as unknown as DocxEditorCommand)
						).toBe(true)
					}

				for (const place of ["start", "inside", "end"] as const)
					for (const [name, edits] of [
						["deleted, then put before", [deleteBreak(0), insert(0, place)]],
						["deleted, then put after", [deleteBreak(0), insert(2, place)]],
						["put before, then deleted", [insert(0, place), deleteBreak(1)]],
						["put after, then deleted", [insert(3, place), deleteBreak(0)]]
					] as const) {
						const e = await editOdt(odtBytes(parts))

						for (const edit of edits) await edit(e)

						const edited = await odtEditsOf(e)
						const written = await writeOdt(e.source, edited).catch((error: unknown) => {
							throw new Error(`${name} at the ${place}: ${String(error)}`)
						})
						const read = await translateOdt(bytesSource(written.bytes))

						if (!read.ok) throw new Error(read.message)

						const pages = (bytes: Uint8Array | undefined): string[] =>
							decodeUtf8(bytes ?? new Uint8Array())
								.split("</w:sectPr>")
								.map(part =>
									[...part.matchAll(/<w:t(?: [^>]*)?>([^<]*)|<w:pgSz [^>]*w:w="(\d+)"/gu)]
										.map(match => match[1] ?? match[2])
										.join("")
								)

						expect(pages(read.translation.parts.get("word/document.xml") as Uint8Array), `${name} at the ${place}`).toEqual(
							pages(edited.parts.get("word/document.xml"))
						)
					}
			})
			it("with the pages set up anew in the same edit", async () => {
				for (const [first, second] of [
					["First", "Then"],
					["First", ""]
				] as const) {
					const saved = await joined(
						styled(first, second),
						caret(0, { type: "page.setup", margins: { left: 1080 } } as DocxEditorCommand)
					)

					expect(saved.document).toContain('w:left="1080"')
					expect(saved.stories).toBe(second)
				}
			})
			it("the later one's page numbers starting anew", async () => {
				const saved = await joined(styled("First", "Then", "", "", '<style:paragraph-properties style:page-number="3"/>'))

				expect(saved.document.match(/<w:pgNumType [^>]*>/gu)).toEqual(['<w:pgNumType w:start="3"/>'])
				expect(saved.content).toContain('style:page-number="3"')
			})
			it("the first one's page numbers starting anew", async () => {
				const parts = styled("", "")
				const saved = await joined({
					...parts,
					automatic: `${parts.automatic ?? ""}<style:style style:name="S1" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="Standard"><style:paragraph-properties style:page-number="7"/></style:style>`,
					body: parts.body.replace("<text:p>Title", '<text:p text:style-name="S1">Title')
				})

				expect(saved.document).not.toContain("w:pgNumType")
			})
			it("a title page chain before a page style without a title page", async () => {
				for (const second of ["Then", ""]) {
					const parts = styled("Every", second)
					const saved = await joined({
						...parts,
						masters: `${parts.masters ?? ""}<style:master-page style:name="First" style:page-layout-name="pm1" style:next-style-name="Standard">${head("header", "Title head")}</style:master-page>`,
						automatic: `${parts.automatic ?? ""}<style:style style:name="S1" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="First"/>`,
						body: parts.body.replace("<text:p>Title", '<text:p text:style-name="S1">Title')
					})

					expect(saved.document).not.toContain("w:titlePg")
					expect(saved.stories).toBe(second)
				}
			})
			it("one put into the last paragraph before it", async () => {
				for (const second of ["Then", ""]) {
					const { content } = await save(
						styled("First", second),
						caret(1, { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand)
					)

					expect(content).toContain(">Chapter</text:p>")
				}
			})
			it.each([
				["", ""],
				["", "Then"],
				["First", ""]
			])("the later of two, back on the page style of the first (headers %j and %j)", async (first, second) => {
				const parts = styled(first, second)
				const back = (number: string): OdtParts => ({
					...parts,
					automatic: `${parts.automatic ?? ""}<style:style style:name="S1" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="Standard">${number}</style:style>`,
					body: `${parts.body}<text:p text:style-name="S1">Back</text:p><text:p>End</text:p>`
				})

				for (const [number, starts] of [
					["", null],
					['<style:paragraph-properties style:page-number="5"/>', ['<w:pgNumType w:start="5"/>']]
				] as const) {
					const e = await editOdt(odtBytes(back(number)))

					await deleteBreak(2)(e)

					const read = await translateOdt(bytesSource((await writeOdt(e.source, await odtEditsOf(e))).bytes))

					if (!read.ok) throw new Error(read.message)

					const xml = decodeUtf8(read.translation.parts.get("word/document.xml") as Uint8Array)

					expect(xml.replace(/<[^>]*>/gu, "")).toContain("TextBack")
					expect(xml.match(/<w:sectPr/gu)).toHaveLength(2)
					expect(xml.match(/<w:pgNumType [^>]*>/gu)).toEqual(starts)
				}
			})
			it("the second of three, and two of them", async () => {
				const parts = styled("First", "Then")
				const three = {
					...parts,
					masters: `${parts.masters ?? ""}<style:master-page style:name="Third" style:page-layout-name="pm1">${head("header", "Last")}</style:master-page>`,
					automatic: `${parts.automatic ?? ""}<style:style style:name="S3" style:family="paragraph" style:parent-style-name="Standard" style:master-page-name="Third"/>`,
					body: `${parts.body}<text:p text:style-name="S3">End</text:p><text:p>Fin</text:p>`
				}
				const e = await editOdt(odtBytes(three))

				await deleteBreak(2)(e)
				await expect(odtEditsOf(e).then(edits => writeOdt(e.source, edits))).resolves.toBeDefined()
				expect((await joined(three, deleteBreak(0))).stories).toBe("Last")
			})
		})
		it("the editor made, once it is saved and opened again", async () => {
			const e = await editOdt(odtBytes({ ...PAGES(false), body: p("One") + p("Two") + p("Three") }))

			await caret(1, { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand)(e)

			const again = await editOdt((await writeOdt(e.source, await odtEditsOf(e))).bytes)

			await deleteBreak(0)(again)

			const content = await zipPartText((await writeOdt(again.source, await odtEditsOf(again))).bytes)

			expect(content).toContain("Three")
			expect(content.match(/<text:p[ >]/gu)).toHaveLength(3)
		})
	})
})
