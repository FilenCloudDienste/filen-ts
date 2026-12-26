import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { Selection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand, DocxEditorCommandType } from "@filen/office/core/docx/edit"
import { layOut, pageLines } from "./layoutFixtures"
import { odtBytes, type OdtParts } from "./odtFixtures"
import { editOdt, enterStory, odtEditsOf, odtSource, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"
import { PNG } from "./rtfWriteFixtures"

// Headers and footers the editor adds, removes, links and gives first and even pages of an OpenDocument text: written as
// regions of its master pages, each save read back by the writer's proof and laid out page by page here.

const layout = (name: string, regions = "", width = "10cm"): string =>
	`<style:page-layout style:name="${name}"><style:page-layout-properties fo:page-width="${width}" fo:page-height="10cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/>${regions}</style:page-layout>`
// As LibreOffice writes one with a header and footer: the spacing is part of the minimum height.
const SPACED =
	'<style:header-style><style:header-footer-properties fo:min-height="0cm" fo:margin-bottom="0.5cm"/></style:header-style><style:footer-style><style:header-footer-properties fo:min-height="0cm" fo:margin-top="0.5cm"/></style:footer-style>'
const region = (element: string, text: string): string => `<style:${element}><text:p>${text}</text:p></style:${element}>`
const master = (name: string, regions = "", more = "", page = "plain"): string =>
	`<style:master-page style:name="${name}" style:page-layout-name="${page}"${more}>${regions}</style:master-page>`
const HEADED = region("header", "Head") + region("footer", "Foot")
const AUTOMATIC = `<style:style style:name="Break" style:family="paragraph"><style:paragraph-properties fo:break-before="page"/></style:style>${[
	"Standard",
	"Second",
	"Third",
	"First"
]
	.map(
		name =>
			`<style:style style:name="to${name}" style:family="paragraph" style:master-page-name="${name}"/><style:style style:name="anew${name}" style:family="paragraph" style:master-page-name="${name}"><style:paragraph-properties style:page-number="1"/></style:style>`
	)
	.join(
		""
	)}<style:style style:name="Columns" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="1cm"/></style:section-properties></style:style>`
// Two pages of a section, `start` the style of its first paragraph.
const part = (name: string, start?: string): string =>
	`<text:p${start === undefined ? "" : ` text:style-name="${start}"`}>${name}1</text:p><text:p text:style-name="Break">${name}2</text:p>`

const document = (masters: string, body = part("a"), more: Partial<OdtParts> = {}): Uint8Array =>
	odtBytes({
		automatic: AUTOMATIC,
		stylesAutomatic: layout("plain") + layout("spaced", SPACED) + layout("wide", "", "14cm"),
		masters,
		body,
		...more
	})

// The body's caret into the paragraph of `text`.
function at(e: OdtEditing, text: string): void {
	let pos = -1

	e.editor.exitStory()
	e.session.state.doc.descendants((node, k) => {
		if (node.isText && node.text?.includes(text) === true) pos = k
	})
	expect(pos).toBeGreaterThan(0)
	e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, pos)))
}

async function run(e: OdtEditing, ...commands: readonly (DocxEditorCommandType | DocxEditorCommand)[]): Promise<void> {
	for (const command of commands) {
		const full = typeof command === "string" ? ({ type: command } as DocxEditorCommand) : command

		expect([full.type, await e.editor.execute(full)]).toEqual([full.type, true])
	}
}

const type = (e: OdtEditing, text: string): void => {
	expect(e.editor.dispatch(e.editor.state.tr.insertText(text))).toBe(true)
}

const headerOf = (e: OdtEditing) => e.editor.snapshot().context.story.header

interface Saved {
	readonly bytes: Uint8Array
	readonly styles: string
	readonly content: string
	// The lines of each page, top to bottom.
	readonly pages: readonly string[]
}

async function pagesOf(bytes: Uint8Array): Promise<string[]> {
	const laid = await layOut((await odtSource(bytes)).docx)

	return laid.pages.map((_page, k) =>
		pageLines(laid, k)
			.sort((a, b) => a.top - b.top || a.x - b.x)
			.map(line => line.text.trim())
			.filter(text => text !== "")
			.join(" ")
	)
}

async function saved(e: OdtEditing): Promise<Saved> {
	const { bytes } = await saveOdt(e)

	return {
		bytes,
		styles: await zipPartText(bytes, "styles.xml"),
		content: await zipPartText(bytes),
		pages: await pagesOf(bytes)
	}
}

// The document as edited.
async function editedDocx(e: OdtEditing): Promise<Uint8Array> {
	const entries = unzipSync(e.source.docx)
	const { parts, removed } = await odtEditsOf(e)

	for (const [name, part] of parts) entries[name] = part.slice()
	for (const name of removed ?? []) delete entries[name]

	return zipSync(entries, { level: 0 })
}

// Where the body's text starts on each page.
async function topsOf(docx: Uint8Array): Promise<(number | undefined)[]> {
	const laid = await layOut(docx)

	return laid.pages.map((_page, k) => {
		const top = pageLines(laid, k).find(line => /^[a-d][12]$/u.test(line.text.trim()))?.top

		return top === undefined ? undefined : Math.round(top)
	})
}

const mastersOf = (styles: string): string =>
	styles.slice(styles.indexOf("<office:master-styles>") + "<office:master-styles>".length, styles.indexOf("</office:master-styles>"))
const BREAK = { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand
const LANDSCAPE = { type: "page.setup", orientation: "landscape", scope: "section" } as DocxEditorCommand

describe("headers and footers of an OpenDocument text", () => {
	it("are added to its page style, the body as it was", async () => {
		const e = await editOdt(document(master("Standard")))

		at(e, "a1")
		await run(e, "header.edit")
		type(e, "New head")
		at(e, "a2")
		await run(e, "footer.edit")
		type(e, "New foot")

		const { styles, content, pages } = await saved(e)

		expect(pages).toEqual(["New head a1 New foot", "New head a2 New foot"])
		expect(mastersOf(styles)).toMatch(
			/^<style:master-page style:name="Standard" style:page-layout-name="plain"><style:header><text:p[^>]*>New head<\/text:p><\/style:header><style:footer><text:p[^>]*>New foot<\/text:p><\/style:footer><\/style:master-page>$/u
		)
		// No space LibreOffice would put beside them where the layout says none.
		expect(styles).toContain(
			'<style:header-style><style:header-footer-properties fo:min-height="0pt" fo:margin-bottom="0pt"/></style:header-style>'
		)
		expect(content).toContain(part("a"))
	})

	it("are added where the file has no page style at all", async () => {
		const e = await editOdt(document("", part("a"), { stylesAutomatic: "" }))

		at(e, "a1")
		await run(e, "footer.edit")
		type(e, "New foot")

		const { styles, pages } = await saved(e)

		expect(pages[0]).toBe("a1 New foot")
		expect(mastersOf(styles)).toMatch(/^<style:master-page style:name="Standard" style:page-layout-name="[^"]+"><style:footer>/u)
	})

	it.each([
		["no common styles", (styles: string) => styles.replace(/<office:styles>.*<\/office:styles>/su, "")],
		["an empty element for them", (styles: string) => styles.replace(/<office:styles>.*<\/office:styles>/su, "<office:styles/>")],
		["no styles.xml", undefined],
		["no styles.xml, which its manifest lists all the same", undefined]
	])("are added where the file has %s", async (what, changed) => {
		const entries = unzipSync(document(master("Standard"), part("a")))

		if (changed === undefined) {
			delete entries["styles.xml"]

			if (what === "no styles.xml")
				entries["META-INF/manifest.xml"] = strToU8(
					strFromU8(entries["META-INF/manifest.xml"] ?? new Uint8Array()).replace(
						/<manifest:file-entry manifest:full-path="styles\.xml"[^>]*>/u,
						""
					)
				)
		} else entries["styles.xml"] = strToU8(changed(strFromU8(entries["styles.xml"] ?? new Uint8Array())))

		const e = await editOdt(zipSync(entries, { level: 0 }))

		at(e, "a1")
		await run(e, "header.edit")
		type(e, "New head")
		at(e, "a1")
		await run(e, "header.differentFirst", "header.edit")
		type(e, "First head")

		const { bytes, styles, pages } = await saved(e)

		expect(pages).toEqual(["First head a1", "New head a2"])
		expect(styles).toMatch(/<office:styles[^>]*><style:style [^>]*style:name="Header"/u)
		expect((await zipPartText(bytes, "META-INF/manifest.xml")).match(/manifest:full-path="styles\.xml"/gu)).toHaveLength(1)
	})

	it("are added on a layout of its own where another page style has the same one", async () => {
		const e = await editOdt(document(master("Standard", HEADED) + master("Second"), part("a") + part("b", "toSecond")))

		at(e, "b1")
		await run(e, "header.edit")
		type(e, "Mine")

		const { styles, pages } = await saved(e)

		expect(pages).toEqual(["Head a1 Foot", "Head a2 Foot", "Mine b1", "Mine b2"])
		expect(mastersOf(styles)).toContain(master("Standard", HEADED))
		expect(mastersOf(styles)).toContain('<style:master-page style:name="Second" style:page-layout-name="plain_1"><style:header>')
	})

	it("are removed, the text staying where it is", async () => {
		const e = await editOdt(document(master("Standard", HEADED, "", "spaced")))

		at(e, "a1")
		await run(e, "header.remove")
		expect(e.editor.snapshot().enabled["header.remove"]).toBe(false)

		const { styles, pages } = await saved(e)

		expect(pages).toEqual(["a1 Foot", "a2 Foot"])
		expect(mastersOf(styles)).not.toContain("<style:header")
		// 2 cm of margin and the header's half one.
		expect(styles).toMatch(/style:name="spaced"><style:page-layout-properties[^>]* fo:margin-top="70\.85pt"/u)
	})

	it("leave one the file hides hidden", async () => {
		const hidden = '<style:header style:display="false"><text:p>Hidden</text:p></style:header>'
		const e = await editOdt(document(master("Standard", hidden)))

		at(e, "a1")
		await run(e, "footer.edit")
		type(e, "New foot")

		const { styles, pages } = await saved(e)

		expect(pages).toEqual(["a1 New foot", "a2 New foot"])
		expect(mastersOf(styles)).toContain(`${hidden}<style:footer>`)
	})

	it("leave no page style with a removed one, sections of either kind on it", async () => {
		const e = await editOdt(
			document(
				master("Standard", HEADED) + master("First", region("header", "Letterhead"), ' style:next-style-name="Standard"'),
				part("a", "toFirst") + part("b", "toStandard")
			)
		)

		at(e, "a1")
		await run(e, "header.remove")
		at(e, "a2")
		await run(e, "header.remove", "footer.remove")
		at(e, "b1")
		await run(e, LANDSCAPE)

		const { styles, pages } = await saved(e)

		expect(pages).toEqual(["a1", "a2", "b1", "b2"])
		expect(mastersOf(styles)).not.toMatch(/Head|Foot|Letterhead/u)
		// Its own: only the other's is a copy.
		expect(mastersOf(styles).match(/<style:master-page /gu)).toHaveLength(3)
	})

	it("are removed from every page of the sections showing them, one after others' keeping none", async () => {
		const e = await editOdt(
			document(master("Standard", HEADED) + master("Second", region("header", "Other")), part("a") + part("b", "toSecond"))
		)

		at(e, "b1")
		await run(e, "header.remove")

		const { pages } = await saved(e)

		expect(pages).toEqual(["Head a1 Foot", "Head a2 Foot", "b1", "b2"])
	})

	describe("of a first page of their own", () => {
		it("are its page style's, both the header and the footer with it", async () => {
			const e = await editOdt(document(master("Standard", HEADED)))

			at(e, "a1")
			await run(e, "header.edit", "header.differentFirst")
			expect(headerOf(e)).toMatchObject({ type: "first", differentFirst: true })
			type(e, "Letterhead")

			const { styles, content, pages } = await saved(e)

			expect(pages).toEqual(["Letterhead a1", "Head a2 Foot"])
			// LibreOffice shows an empty footer for none only where it holds a paragraph.
			expect(mastersOf(styles)).toMatch(
				/<style:header-first><text:p[^>]*>Letterhead<\/text:p><\/style:header-first><style:footer><text:p>Foot<\/text:p><\/style:footer><style:footer-first><text:p\/><\/style:footer-first>/u
			)
			expect(content).toContain(part("a"))
		})

		it.each([
			["the others have none", document(master("Standard"))],
			["the file is older than style:header-first", older(document(master("Standard", HEADED)))],
			[
				"a text:section has columns",
				document(
					master("Standard", HEADED),
					`${part("a")}<text:section text:style-name="Columns" text:name="S">${part("c")}</text:section>`
				)
			],
			[
				"its pages are for one side of the paper",
				document(master("Standard", HEADED), part("a"), {
					stylesAutomatic: layout("plain").replace("<style:page-layout ", '<style:page-layout style:page-usage="right" ')
				})
			]
		])("are a page style's that leads to the others' where %s", async (_name, bytes) => {
			const e = await editOdt(bytes)
			const was = await pagesOf(bytes)

			at(e, "a1")
			await run(e, "header.differentFirst", "header.edit")
			type(e, "Letterhead")

			const { styles, content, pages } = await saved(e)

			expect(pages).toEqual(["Letterhead a1", ...was.slice(1)])
			expect(mastersOf(styles)).not.toContain("header-first")
			// The page style the text names starts the section still.
			expect(mastersOf(styles)).toMatch(/^<style:master-page [^>]*style:name="Standard"[^>]* style:next-style-name="Standard_1"/u)
			expect(content).toContain('<text:p>a1</text:p><text:p text:style-name="Break">a2</text:p>')
		})

		it.each([
			["style:header-first", document(master("Standard", HEADED + region("header-first", "One") + region("footer-first", "Two")))],
			[
				"style:next-style-name",
				document(
					master("Standard", HEADED) + master("First", region("header", "One"), ' style:next-style-name="Standard"'),
					part("a", "toFirst")
				)
			]
		])("go when the first page is like the others again (%s)", async (_name, bytes) => {
			const e = await editOdt(bytes)

			at(e, "a1")
			await run(e, "header.differentFirst")

			const { styles, pages } = await saved(e)

			expect(pages).toEqual(["Head a1 Foot", "Head a2 Foot"])
			// LibreOffice shows one with style:display="false" all the same.
			expect(styles).not.toContain("header-first")
		})

		describe.each([
			["leading to one for all pages", "right", "all", "First"],
			["leading to one for the other side", "right", "left", "First"],
			["for left pages", "left", "all", "First"]
		])("and page style for one side of the paper, %s", (_name, first, others, start) => {
			const usage = (name: string, side: string): string =>
				layout(name, SPACED).replace("<style:page-layout ", `<style:page-layout style:page-usage="${side}" `)
			const book = (regions = HEADED, opening = region("header", "One")): Uint8Array =>
				document(
					master("Standard", regions, "", "others") + master("First", opening, ' style:next-style-name="Standard"', "first"),
					part("a", `to${start}`) + part("b", "toFirst"),
					{ stylesAutomatic: usage("others", others) + usage("first", first) }
				)
			const shown = (pages: readonly string[]): string[] => pages.filter(page => page !== "")

			it("start on that side still when they go, and come back", async () => {
				const e = await editOdt(book())

				at(e, "a1")
				await run(e, "header.differentFirst")

				const { bytes, pages } = await saved(e)

				expect(shown(pages)).toEqual(["Head a1 Foot", "Head a2 Foot", "One b1", "Head b2 Foot"])
				expect(pages.length).toBe((await pagesOf(book())).length)

				await run(e, "header.differentFirst")
				expect(shown((await saved(e)).pages)).toEqual(["One a1", "Head a2 Foot", "One b1", "Head b2 Foot"])

				const again = await editOdt(bytes)

				at(again, "b1")
				await run(again, "header.differentFirst", "header.edit")
				type(again, "My ")
				expect(shown((await saved(again)).pages)).toEqual(["Head a1 Foot", "My Head a2 Foot", "My Head b1 Foot", "My Head b2 Foot"])
			})

			it("go together with other changes of them", async () => {
				const e = await editOdt(book())

				at(e, "a1")
				await run(e, "header.differentFirst", "header.edit")
				type(e, "My ")
				at(e, "b1")
				await run(e, "header.differentFirst", "footer.remove")
				expect(shown((await saved(e)).pages)).toEqual(["My Head a1", "My Head a2", "My Head b1", "My Head b2"])
			})

			it("go where none has any", async () => {
				const e = await editOdt(book("", ""))

				at(e, "b1")
				await run(e, "header.differentFirst")
				expect(shown((await saved(e)).pages)).toEqual(["a1", "a2", "b1", "b2"])
			})
		})

		describe("without text", () => {
			const room = "<text:p/>".repeat(6)
			const letterhead = (opening: string, regions = region("footer", "Foot")): Uint8Array =>
				document(
					master("Standard", regions) + master("First", opening, ' style:next-style-name="Standard"') + master("Second"),
					part("a", "toFirst") + part("b", "toSecond"),
					{
						stylesAutomatic: `${layout("plain")}<style:style style:name="Low" style:family="paragraph"><style:paragraph-properties fo:margin-top="3cm"/></style:style>`
					}
				)
			const spaced = '<style:header><text:p text:style-name="Low"/></style:header>'

			it.each([
				["another page's footer removed", `<style:header>${room}</style:header>${region("footer", "One")}`, "a2", "footer.remove"],
				["its footer removed", `<style:header>${room}</style:header>${region("footer", "One")}`, "a1", "footer.remove"],
				["a footer added to it", `<style:header>${room}</style:header>`, "a1", "footer.edit"],
				["a footer added to another section", spaced, "b1", "footer.edit"],
				["another page's footer removed, one paragraph spaced", spaced, "a2", "footer.remove"],
				["another page's footer removed, one paragraph", "<style:header><text:p/></style:header>", "a2", "footer.remove"]
			] as const)("keep the room they take: %s", async (_name, opening, text, command) => {
				const e = await editOdt(letterhead(opening))
				const [was = 0] = await topsOf(e.source.docx)

				at(e, text)
				await run(e, command)
				if (command === "footer.edit") type(e, "New")

				const tops = await topsOf((await odtSource((await saved(e)).bytes)).docx)

				expect(tops[0]).toBe(was)
				expect(was - (tops[1] ?? 0)).toBeGreaterThan(15)
				expect(tops).toEqual(await topsOf(await editedDocx(e)))
			})

			it.each([
				["first", "a1", "header.differentFirst"],
				["even", "a2", "header.differentOddEven"]
			] as const)("keep the room blank lines typed in a new %s one take", async (_type, text, command) => {
				const e = await editOdt(document(master("Standard")))

				at(e, text)
				await run(e, command, "header.edit")
				for (let k = 0; k < 6; k++) e.editor.dispatch(e.editor.state.tr.split(1))

				const page = text === "a1" ? 0 : 1
				const [tops, want] = [await topsOf((await odtSource((await saved(e)).bytes)).docx), await topsOf(await editedDocx(e))]

				expect(tops[page]).toBe(want[page])
				expect((want[page] ?? 0) - (want[1 - page] ?? 0)).toBeGreaterThan(80)
			})
		})

		it("stay beside a header the other pages get", async () => {
			const e = await editOdt(
				document(
					master("Standard") + master("First", region("header", "One"), ' style:next-style-name="Standard"'),
					part("a", "toFirst")
				)
			)

			at(e, "a2")
			await run(e, "header.edit")
			type(e, "New")
			expect((await saved(e)).pages).toEqual(["One a1", "New a2"])
		})
	})

	describe("of even pages of their own", () => {
		it("are written beside those of the others", async () => {
			const e = await editOdt(document(master("Standard", HEADED)))

			at(e, "a2")
			await run(e, "header.edit", "header.differentOddEven")
			expect(headerOf(e)).toMatchObject({ type: "even", differentOddEven: true })
			type(e, "Even")

			const { styles, pages } = await saved(e)

			expect(pages).toEqual(["Head a1 Foot", "Even a2"])
			expect(mastersOf(styles)).toContain("<style:footer-left><text:p/></style:footer-left>")
		})

		it("are written where the others have none", async () => {
			const e = await editOdt(document(master("Standard")))

			at(e, "a2")
			await run(e, "header.differentOddEven", "header.edit")
			type(e, "Even")

			const { styles, pages } = await saved(e)

			expect(pages).toEqual(["a1", "Even a2"])
			// LibreOffice takes no style:header-left without a style:header.
			expect(mastersOf(styles)).toContain("<style:header><text:p/></style:header><style:header-left>")
		})
	})

	it("with a list are removed beside a list made in another, even pages no longer their own", async () => {
		const list =
			'<style:header><text:list text:style-name="Numbers"><text:list-item><text:p>One</text:p></text:list-item></text:list></style:header>'
		const e = await editOdt(
			document(
				master("Standard", list + region("footer", "Foot") + region("footer-left", "Left")) +
					master("Second", region("header", "Other")),
				part("a") + part("b", "toSecond"),
				{
					styles: '<text:list-style style:name="Numbers"><text:list-level-style-number text:level="1" style:num-suffix="." style:num-format="1"/></text:list-style>'
				}
			)
		)

		at(e, "a1")
		await run(e, "header.differentOddEven", "header.remove")
		at(e, "b1")
		await run(e, "header.edit", "list.bullet")

		const { pages } = await saved(e)

		expect(pages.slice(0, 2)).toEqual(["a1 Foot", "a2 Foot"])
		expect(pages[2]).toMatch(/^\S\s+Other b1$/u)
	})

	describe("of sections on one page style", () => {
		const shared = (): Uint8Array =>
			document(master("Standard", HEADED, "", "spaced"), part("a") + part("b", "anewStandard") + part("c", "anewStandard"))

		it("are linked, and unlinked with those after it on a copy of the page style", async () => {
			const e = await editOdt(shared())

			at(e, "b1")
			await run(e, "header.edit")
			expect(headerOf(e)).toMatchObject({ linkedToPrevious: true, canLink: true })
			await run(e, "header.linkToPrevious")
			expect(headerOf(e)?.linkedToPrevious).toBe(false)
			type(e, "My ")

			const { bytes, styles, pages } = await saved(e)

			expect(pages).toEqual([
				"Head a1 Foot",
				"Head a2 Foot",
				"My Head b1 Foot",
				"My Head b2 Foot",
				"My Head c1 Foot",
				"My Head c2 Foot"
			])
			// The space below the header stays its page layout's.
			expect(mastersOf(styles)).toContain("<style:header><text:p>My Head</text:p></style:header>")
			expect(mastersOf(styles).match(/<style:master-page /gu)).toHaveLength(2)

			// Opened again, the third is linked to the second still.
			const again = await editOdt(bytes)

			at(again, "c1")
			await run(again, "header.edit")
			expect(headerOf(again)?.linkedToPrevious).toBe(true)
			at(again, "b1")
			await run(again, "header.edit")
			expect(headerOf(again)?.linkedToPrevious).toBe(false)
			await run(again, "header.linkToPrevious")
			expect((await saved(again)).pages).toEqual(["a1", "a2", "b1", "b2", "c1", "c2"].map(text => `Head ${text} Foot`))
		})

		it("stay unlinked where the copy was left as it was", async () => {
			const e = await editOdt(shared())

			at(e, "b1")
			await run(e, "header.edit", "header.linkToPrevious")

			const again = await editOdt((await saved(e)).bytes)

			at(again, "a1")
			await run(again, "header.edit")
			type(again, "Old ")
			expect((await saved(again)).pages.map(page => page.split(" ")[0])).toEqual(["Old", "Old", "Head", "Head", "Head", "Head"])
		})

		it("are all the same on every section once one was typed in", async () => {
			const e = await editOdt(shared())

			at(e, "c2")
			await run(e, "header.edit")
			type(e, "New ")

			const { styles, pages } = await saved(e)

			expect(pages.every(page => page.startsWith("New Head"))).toBe(true)
			expect(mastersOf(styles).match(/<style:master-page /gu)).toHaveLength(1)
		})
	})

	it("of the section before are taken over, a table in them as wide as it was", async () => {
		const table =
			'<style:header><table:table table:name="T"><table:table-column table:number-columns-repeated="2"/><table:table-row><table:table-cell office:value-type="string"><text:p>Left</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>Right</text:p></table:table-cell></table:table-row></table:table><text:p>Below</text:p></style:header>'
		const e = await editOdt(
			document(master("Standard", table) + master("Second", region("header", "Own"), "", "wide"), part("a") + part("b", "toSecond"))
		)

		at(e, "b1")
		await run(e, "header.edit", "header.linkToPrevious")
		expect(headerOf(e)?.linkedToPrevious).toBe(true)

		const { styles, pages } = await saved(e)

		expect(pages).toEqual(["a1", "a2", "b1", "b2"].map(text => `Left Right Below ${text}`))
		expect(mastersOf(styles)).not.toContain("Own")
		expect(styles).toMatch(/style:family="table"[^>]*><style:table-properties [^>]*style:width="/u)
	})

	it("are made in a section whose page style has none after one with some", async () => {
		const e = await editOdt(
			document(
				master("Standard", HEADED) + master("Second") + master("Third"),
				part("a") + part("b", "toSecond") + part("c", "toThird") + part("d", "toStandard")
			)
		)

		at(e, "c1")
		expect(e.editor.snapshot().enabled["header.edit"]).toBe(true)
		await run(e, "header.edit")
		type(e, "New")
		expect((await saved(e)).pages.map(page => page.split(" ")[0])).toEqual(["Head", "Head", "New", "New", "New", "New", "Head", "Head"])
	})

	it("of the pages a text:section stands on are the page's", async () => {
		const e = await editOdt(
			document(
				master("Standard", HEADED),
				`${part("a")}${part("b", "anewStandard")}<text:section text:style-name="Columns" text:name="S">${part("c")}</text:section>${part("d")}`
			)
		)

		// A page whose top is in the columns.
		at(e, "c2")
		await run(e, "header.edit", "header.linkToPrevious")
		type(e, "My ")
		at(e, "c2")
		await run(e, "footer.edit", "header.differentFirst")

		const { pages } = await saved(e)

		expect(pages).toEqual(["Head a1 Foot", "Head a2 Foot", "b1", "My Head b2 c1 Foot", "My Head c2 d1 Foot", "My Head d2 Foot"])
	})

	// The translation ends such a section in a paragraph of its own, of no element: the section is locked.
	describe("beside a section of columns that ends in a table", () => {
		const TABLE =
			'<table:table table:name="T"><table:table-column/><table:table-row><table:table-cell><text:p>cell</text:p></table:table-cell></table:table-row></table:table>'
		const columns = (held: string): string => `<text:section text:style-name="Columns" text:name="S">${held}${TABLE}</text:section>`
		const anew = columns('<text:p text:style-name="toStandard">b1</text:p>')
		const spaced = anew.replace('table:name="T"', 'table:name="T" table:style-name="Apart"')
		const named = anew.replace('table:name="T"', 'table:name="T" table:style-name="Named"')
		const APART =
			'<style:style style:name="Named" style:family="table" style:master-page-name="Standard"><style:table-properties fo:margin-top="0.5cm"/></style:style>' +
			'<style:style style:name="Apart" style:family="table"><style:table-properties fo:margin-top="0.5cm" fo:margin-bottom="0.5cm"/></style:style>'

		it.each([
			["a page style again, text after it", `<text:p>a1</text:p>${anew}<text:p>c1</text:p>`, ["a1", "c1"]],
			["a page style again, nothing after it", `<text:p>a1</text:p>${anew}`, ["a1"]],
			["a page style again, the table naming one too", `<text:p>a1</text:p>${named}<text:p>c1</text:p>`, ["a1", "c1"]],
			["a page style again, a table with space around", `<text:p>a1</text:p>${spaced}<text:p>c1</text:p>`, ["a1", "c1"]],
			["the page before it", `<text:p>a1</text:p>${columns("<text:p>b1</text:p>")}<text:p>c1</text:p>`, ["a1", "c1"]]
		])("are made and typed in: %s", async (_, body, carets) => {
			for (const caret of carets)
				for (const kind of ["header", "footer"] as const) {
					const e = await editOdt(document(master("Standard"), body, { automatic: AUTOMATIC + APART }))

					at(e, caret)
					await run(e, `${kind}.edit`)
					type(e, "New")

					const { pages, content } = await saved(e)

					expect(pages.filter(page => !page.includes("New"))).toEqual([])
					expect(pages).toHaveLength(body.includes("Named") ? 3 : body.includes("toStandard") ? 2 : 1)
					expect(content).toContain(TABLE.slice(TABLE.indexOf("<table:table-column/>")))
				}
		})

		it("cannot be removed from the pages of a section that cannot be changed, only from others", async () => {
			const e = await editOdt(document(master("Standard", HEADED), `${part("a")}${columns(part("b", "toStandard"))}${part("c")}`))
			const removable = (text: string): boolean => {
				at(e, text)

				return e.editor.canExecute("header.remove")
			}

			expect(removable("c1")).toBe(false)
			expect(removable("a1")).toBe(true)
			await run(e, "header.remove")
			expect((await saved(e)).pages[0]).not.toContain("Head")
		})

		it("of a first page of their own go before one whose table names its page style", async () => {
			const e = await editOdt(
				document(master("Standard"), `<text:p>a1</text:p>${named}<text:p>c1</text:p>`, { automatic: AUTOMATIC + APART })
			)

			at(e, "a1")
			await run(e, "header.edit")
			type(e, "New")
			await run(e, "header.differentFirst")
			type(e, "First")
			expect((await saved(e)).pages[0]).toBe("First a1")
		})

		it.each([
			["a page style again", `<text:p>a1</text:p>${anew}<text:p>c1</text:p>`],
			["the start of the text", `${columns("<text:p>b1</text:p>")}<text:p>c1</text:p>`],
			["the start of the text, only the table in it", `${columns("")}<text:p>c1</text:p>`]
		])("of a first page of their own are not offered where it starts the page: %s", async (_, body) => {
			const e = await editOdt(document(master("Standard"), body))

			at(e, "c1")

			for (const command of ["header.differentFirst", "header.edit", "footer.edit"] as const) {
				const works = command !== "header.differentFirst" && body.includes("toStandard")

				expect([command, e.editor.canExecute(command)]).toEqual([command, works])
				if (!works) expect(await e.editor.execute({ type: command })).toBe(false)
			}

			type(e, "Q")
			expect((await saved(e)).content).toContain("Qc1")
		})
	})

	describe("beside other changes of the sections in one save", () => {
		const two = (): Uint8Array =>
			document(
				master("Standard", HEADED, "", "spaced") + master("Second", region("header", "Other")),
				part("a") + part("b", "toSecond")
			)

		it("a new section break", async () => {
			const e = await editOdt(two())

			at(e, "a2")
			await run(e, BREAK, "header.edit", "header.linkToPrevious")
			type(e, "My ")
			at(e, "b1")
			await run(e, "footer.edit")
			type(e, "New foot")

			const { pages } = await saved(e)

			expect(pages.filter(page => page !== "Head Foot")).toEqual([
				"Head a1 Foot",
				"My Head a2 Foot",
				"Other b1 New foot",
				"Other b2 New foot"
			])
		})

		it("a new one, a first page left with a footer the other pages have none of", async () => {
			const e = await editOdt(
				document(
					master("Standard") +
						master("First", region("header", "One") + region("footer", "Two"), ' style:next-style-name="Standard"'),
					part("a") + part("b", "toFirst") + part("c", "toStandard")
				)
			)

			at(e, "b1")
			await run(e, "header.remove")
			at(e, "c2")
			await run(e, BREAK)

			const { styles, pages } = await saved(e)

			expect(pages.filter(page => page !== "")).toEqual(["a1", "a2", "b1 Two", "b2", "c1", "c2"])
			// LibreOffice shows no style:footer-first without a style:footer.
			expect(mastersOf(styles)).not.toContain("footer-first")
		})

		it("a deleted one", async () => {
			const e = await editOdt(two())

			at(e, "a1")
			await run(e, "section.deleteBreak", "header.edit", "header.differentFirst")
			type(e, "Letterhead")
			expect((await saved(e)).pages.map(page => page.split(" ")[0])).toEqual(["Letterhead", "Other"])
		})

		it("a deleted and a new one, the page style of the one gone as it was", async () => {
			const letterhead = master("Third", region("header", "Letterhead") + region("footer", "Address"))
			const e = await editOdt(
				document(
					master("Standard", HEADED) + master("Second", region("header", "Other")) + letterhead,
					part("a") + part("b", "toThird") + part("c", "toSecond")
				)
			)

			at(e, "b1")
			await run(e, "section.deleteBreak")
			at(e, "a2")
			await run(e, BREAK, "footer.edit", "header.linkToPrevious")
			type(e, "New ")
			expect(mastersOf((await saved(e)).styles)).toContain(letterhead)
		})

		it.each([
			["b1", 1, ["My Other a1 a2b", "My Other 1", "My Other b2"]],
			["b2", 0, ["My Other a1 a2b1", "My Other", "My Other b2"]]
		] as const)("one moved into %s, the page style of the section it ended as it was", async (text, offset, want) => {
			const e = await editOdt(two())

			at(e, text)

			const { doc, selection, tr } = e.session.state

			e.session.dispatch(tr.setSelection(TextSelection.create(doc, selection.from + offset)))
			await run(e, BREAK)
			at(e, "a1")
			await run(e, "section.deleteBreak", "header.edit")
			type(e, "My ")

			const { styles, pages } = await saved(e)

			expect(pages).toEqual(want)
			expect(mastersOf(styles)).toContain(HEADED)
		})

		it.each([
			["left", "all"],
			["all", "left"]
		])("a deleted one between page styles for %s and %s pages, a header added", async (first, second) => {
			const usage = (name: string, side: string): string =>
				layout(name).replace("<style:page-layout ", `<style:page-layout style:page-usage="${side}" `)
			const e = await editOdt(
				document(
					master("Standard", "", "", "one") + master("Second", "", "", "two"),
					part("a") + part("b", "toStandard") + part("c", "toSecond"),
					{ stylesAutomatic: usage("one", first) + usage("two", second) }
				)
			)

			at(e, "b1")
			await run(e, "section.deleteBreak")
			at(e, "c1")
			await run(e, "header.edit")
			type(e, "New")
			expect((await saved(e)).pages.filter(page => page !== "")).toEqual(["New a1", "New a2", "New b1 b2c1", "New c2"])
		})

		it.each(["header.remove", "header.differentFirst", LANDSCAPE])(
			"a section after it that starts with a table whose text has a page break of its own: %s",
			async command => {
				const text =
					'<text:p>a1</text:p><text:p text:style-name="Break">a2</text:p><table:table table:name="T" table:style-name="toSecondTable"><table:table-column/><table:table-row><table:table-cell office:value-type="string"><text:p text:style-name="Break">b1</text:p></table:table-cell></table:table-row></table:table><text:p>b2</text:p>'
				const e = await editOdt(
					document(master("Standard", HEADED) + master("Second"), text, {
						automatic: `${AUTOMATIC}<style:style style:name="toSecondTable" style:family="table" style:master-page-name="Second"/>`
					})
				)

				at(e, "a1")
				await run(e, command as DocxEditorCommandType | DocxEditorCommand)
				expect((await saved(e)).pages.map(page => page.replace(/Head |Foot| Foot/gu, "").trim())).toEqual(["a1", "a2", "b1 b2"])
			}
		)

		it("new ones before columns and in them, the pages given a first one of their own", async () => {
			const body =
				'<text:p>a1</text:p><text:p>Split here</text:p><text:p>a2</text:p><text:section text:style-name="Columns" text:name="S"><text:p>b1</text:p><text:p text:style-name="toSecond">Break there</text:p></text:section><text:p text:style-name="toSecond">c1</text:p>'
			const e = await editOdt(document(master("Standard") + master("Second"), body))
			const breakAt = async (text: string): Promise<void> => {
				at(e, text)
				e.session.dispatch(
					e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, e.session.state.selection.from + 6))
				)
				await run(e, BREAK)
			}

			await breakAt("Break")
			at(e, "a2")
			await run(e, "header.differentFirst")
			await breakAt("Split")

			const { content, pages } = await saved(e)

			expect(pages).toHaveLength(5)
			expect(content).toMatch(/a2<\/text:p><text:section [^>]*><text:p[^>]*>b1/u)
		})

		it("the text of a footnote in the paragraph that starts the page style", async () => {
			const note =
				'<text:note text:id="n" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>note</text:p></text:note-body></text:note>'
			const e = await editOdt(
				document(master("Standard", HEADED) + master("Second"), `<text:p>a1${note}</text:p>${part("b", "toSecond")}`)
			)

			enterStory(e, "footnote")
			type(e, "my ")
			at(e, "a1")
			await run(e, "header.differentFirst")

			const { content, pages } = await saved(e)

			expect(content.replace(/<text:s\/>/gu, " ").replace(/<[^>]*>/gu, "")).toMatch(/a1.*my.*note/u)
			expect(pages[0]).toContain("a1")
		})

		it("the pages set up", async () => {
			const e = await editOdt(two())

			at(e, "a1")
			await run(e, "header.remove", LANDSCAPE)
			at(e, "b1")
			await run(e, "footer.edit")
			type(e, "New foot")
			await run(e, { type: "page.setup", margins: { top: 800, left: 900 }, scope: "section" } as DocxEditorCommand)

			const { pages } = await saved(e)

			expect(pages).toEqual(["a1 Foot", "a2 Foot", "Other b1 New foot", "Other b2 New foot"])
		})
	})

	it("are saved again and again", async () => {
		let e = await editOdt(document(master("Standard"), part("a") + part("b", "anewStandard")))

		for (const [text, commands] of [
			["One ", ["header.edit"]],
			["Two ", ["header.edit", "header.linkToPrevious"]],
			["Three ", ["footer.edit", "header.differentFirst"]],
			["Four ", ["header.edit"]]
		] as const) {
			at(e, "b1")
			await run(e, ...commands)
			type(e, text)
			e = await editOdt((await saved(e)).bytes)
		}

		expect(await pagesOf(e.source.bytes)).toEqual(["One a1", "One a2", "Four b1 Three", "Two One b2"])
	})

	it("are taken back and made again", async () => {
		const bytes = document(master("Standard", HEADED, "", "spaced"), part("a") + part("b", "anewStandard"))

		for (const commands of [
			["footer.remove"],
			["header.differentFirst"],
			["header.differentOddEven"],
			["header.edit", "header.linkToPrevious"],
			["header.edit", "header.linkToPrevious", "header.remove"]
		] as const) {
			const e = await editOdt(bytes)

			at(e, "b1")
			await run(e, ...commands)

			const { pages } = await saved(e)
			let steps = 0

			while (await e.editor.execute({ type: "history.undo" })) steps++

			expect(steps).toBeGreaterThan(0)
			expect((await odtEditsOf(e)).parts.size).toBe(0)

			while (steps-- > 0) await run(e, "history.redo")

			expect([commands, (await saved(e)).pages]).toEqual([commands, pages])
		}
	})

	it("are changed unrecorded while changes are tracked, their text recorded", async () => {
		const e = await editOdt(document(master("Standard", HEADED), part("a") + part("b", "anewStandard")))

		e.opened.context.review.tracking = true
		at(e, "b1")
		await run(e, "header.edit", "header.linkToPrevious", "header.differentFirst")
		type(e, "Letterhead")
		at(e, "b2")
		await run(e, "footer.remove", "header.edit")
		type(e, "My ")

		const { styles, content, pages } = await saved(e)

		expect(pages).toEqual(["Head a1", "Head a2", "Letterhead b1", "My Head b2"])
		expect(mastersOf(styles).match(/<text:insertion>/gu)).toHaveLength(2)
		expect(content).not.toContain("<text:changed-region")
	})

	it("hold what is put into a new one: a link, a picture, a list", async () => {
		const e = await editOdt(document(master("Standard")))
		const select = (from: number, to = from): void => {
			e.editor.dispatch(e.editor.state.tr.setSelection(TextSelection.create(e.editor.state.doc, from, to)))
		}

		at(e, "a1")
		await run(e, "header.edit")
		type(e, "Words")
		select(1, 5)
		await run(e, { type: "link.set", target: "https://example.org/" } as DocxEditorCommand)
		select(6)
		await run(e, { type: "image.insert", media: e.opened.context.media.add(PNG), altText: "dots" } as DocxEditorCommand, "list.bullet")

		const { styles } = await saved(e)

		expect(mastersOf(styles)).toContain('xlink:href="https://example.org/"')
		expect(mastersOf(styles)).toMatch(/<draw:image [^>]*xlink:href="Pictures\//u)
		expect(mastersOf(styles)).toContain("<text:list ")
	})

	describe("beside one with a span the editor does not show whole", () => {
		const spans =
			'<style:style style:name="Mixed" style:family="text"><style:text-properties fo:font-size="14pt" style:font-size-asian="12.25pt"/></style:style>'
		const headed = (text = '<text:span text:style-name="Mixed">Acme Inc.</text:span> Annual report'): Uint8Array =>
			document(master("Standard", region("header", text)), part("a") + part("b", "anewStandard"), {
				stylesAutomatic: layout("plain") + spans
			})

		it.each(["Acme Inc. 2024", "At", "Acme Inc. Annual report"])("save a new footer and first header of like words: %s", async text => {
			const e = await editOdt(headed())

			at(e, "a1")
			await run(e, "footer.edit")
			type(e, text)
			await run(e, "header.edit", "header.differentFirst")
			type(e, text)

			const { styles, pages } = await saved(e)

			expect(pages.slice(0, 2)).toEqual([`${text} a1`, `Acme Inc. Annual report a2 ${text}`])
			expect(mastersOf(styles)).toContain(
				'<style:header><text:p><text:span text:style-name="Mixed">Acme Inc.</text:span> Annual report'
			)
		})

		it("refuse a changed copy of that one, and no other", async () => {
			const e = await editOdt(headed())

			at(e, "b1")
			await run(e, "header.edit", "header.linkToPrevious")
			type(e, "My ")
			await expect(saveOdt(e)).rejects.toThrow("a span with text properties the editor does not show")

			// All of it replaced.
			e.editor.dispatch(e.editor.state.tr.delete(1, e.editor.state.doc.firstChild?.nodeSize ?? 1).insertText("Other words", 1))
			expect((await saved(e)).pages[2]).toBe("Other words b1")
		})
	})

	it("copied keep what the editor does not show, left as they were", async () => {
		const header =
			"<style:header><text:p>Head <text:ruby><text:ruby-base>base</text:ruby-base><text:ruby-text>above</text:ruby-text></text:ruby></text:p></style:header>"
		const e = await editOdt(document(master("Standard", header), part("a") + part("b", "anewStandard")))

		at(e, "b1")
		await run(e, "header.edit", "header.linkToPrevious")
		expect(mastersOf((await saved(e)).styles).match(/<text:ruby-text>above/gu)).toHaveLength(2)
	})

	it("copied keep a change tracked in a text box", async () => {
		const box =
			'<draw:frame draw:name="b" text:anchor-type="as-char" svg:width="3cm" svg:height="1cm"><draw:text-box><text:p>fra<text:change-start text:change-id="c1"/>med<text:change-end text:change-id="c1"/></text:p></draw:text-box></draw:frame>'
		const header = `<style:header><text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:insertion><office:change-info><dc:creator>Bob</dc:creator><dc:date>2020-01-01T00:00:00</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes><text:p>Head ${box}</text:p></style:header>`

		for (const typed of ["", "My "]) {
			const e = await editOdt(document(master("Standard", header), part("a") + part("b", "anewStandard")))

			at(e, "b1")
			await run(e, "header.edit", "header.linkToPrevious")
			if (typed !== "") type(e, typed)

			const { styles, bytes } = await saved(e)

			expect(mastersOf(styles).match(/<text:insertion>/gu)).toHaveLength(2)
			await saveOdt(await editOdt(bytes))
		}
	})

	it("take text typed right after a footer opens, and in the paragraph that stands for the space above it", async () => {
		const e = await editOdt(document(master("Standard", HEADED, "", "spaced")))

		at(e, "a1")
		await run(e, "footer.edit")
		type(e, "New ")
		expect((await saved(e)).pages[0]).toBe("Head a1 New Foot")

		e.editor.dispatch(e.editor.state.tr.setSelection(Selection.atStart(e.editor.state.doc)))
		type(e, "Above")

		const { styles, pages } = await saved(e)

		expect(pages[1]).toBe("Head a2 Above New Foot")
		expect(mastersOf(styles)).toMatch(
			/<style:footer><text:p[^>]*><text:span[^>]*>Above<\/text:span><\/text:p><text:p>New Foot<\/text:p><\/style:footer>/u
		)
	})
})

// The same document as LibreOffice wrote it before ODF 1.3.
function older(bytes: Uint8Array): Uint8Array {
	const entries = unzipSync(bytes)

	for (const name of ["content.xml", "styles.xml", "META-INF/manifest.xml"])
		entries[name] = strToU8(strFromU8(entries[name] ?? new Uint8Array()).replaceAll('version="1.3"', 'version="1.2"'))

	return zipSync(entries, { level: 0 })
}
