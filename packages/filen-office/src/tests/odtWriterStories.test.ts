import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { buildDocxModel } from "../core/docx/index"
import { openOdtAsDocx, translateOdt } from "../core/odt/index"
import { odtBytes, partText, translated, type OdtParts } from "./odtFixtures"
import { editOdt, enterStory, firstText, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"
import { PNG } from "./rtfWriteFixtures"

// Edits in the stories besides the body: headers and footers (styles.xml, with its own styles, lists and tracked
// changes) and notes. Each save is read back by the writer's proof.

const STYLES = '<style:style style:name="Standard" style:family="paragraph"/>'
const LAYOUT =
	'<style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/><style:header-style><style:header-footer-properties fo:min-height="0cm" fo:margin-bottom="0.5cm"/></style:header-style><style:footer-style><style:header-footer-properties fo:min-height="0cm" fo:margin-top="0.5cm"/></style:footer-style></style:page-layout>'
const note = (kind: string): string =>
	`<text:note text:id="${kind}" text:note-class="${kind}"><text:note-citation>1</text:note-citation><text:note-body><text:p>Note of some words</text:p></text:note-body></text:note>`

interface Story {
	readonly header?: string
	readonly footer?: string
}

const pages = ({ header = "<text:p>Head of some words</text:p>", footer = "<text:p>Foot of some words</text:p>" }: Story): string =>
	`<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header>${header}</style:header><style:footer>${footer}</style:footer></style:master-page>`

function document(story: Story = {}, extra: Partial<OdtParts> = {}): Uint8Array {
	return odtBytes({
		styles: STYLES,
		stylesAutomatic: LAYOUT,
		masters: pages(story),
		body: `<text:p>Body of some words${note("footnote")}</text:p><text:p>More words${note("endnote")}</text:p><text:p>The end</text:p>`,
		...extra
	})
}

// Selects `length` characters from `from` in the story being edited (from its first text).
function select(e: OdtEditing, from: number, length = 0): void {
	const at = firstText(e.editor.state.doc) + from

	e.editor.dispatch(e.editor.state.tr.setSelection(TextSelection.create(e.editor.state.doc, at, at + length)))
}

async function execute(e: OdtEditing, command: DocxEditorCommand): Promise<void> {
	expect(await e.editor.execute(command)).toBe(true)
}

interface Written {
	readonly bytes: Uint8Array
	readonly content: string
	readonly styles: string
}

async function written(e: OdtEditing): Promise<Written> {
	const { bytes } = await saveOdt(e)

	return { bytes, content: await zipPartText(bytes), styles: await zipPartText(bytes, "styles.xml") }
}

const link = async (e: OdtEditing, target: string): Promise<void> => {
	select(e, 0, 4)
	await execute(e, { type: "link.set", target } as DocxEditorCommand)
}
const picture = async (e: OdtEditing): Promise<void> => {
	select(e, 2)
	await execute(e, { type: "image.insert", media: e.session.context.media.add(PNG), altText: "dots" } as DocxEditorCommand)
}

describe("links and pictures in headers, footers and notes", () => {
	it.each(["header", "footer", "footnote", "endnote"])("a new link and a new picture in a %s", async kind => {
		const e = await editOdt(document())

		enterStory(e, kind)
		await link(e, "https://filen.example/")
		await picture(e)

		const { content, styles } = await written(e)
		const own = kind === "header" || kind === "footer" ? styles : content

		expect(own).toContain('xlink:href="https://filen.example/"')
		expect(own).toMatch(/<draw:image [^>]*xlink:href="Pictures\//u)
	})

	it("a new link beside a link and a picture the header has", async () => {
		const e = await editOdt(
			document(
				{
					header: '<text:p>Head of <text:a xlink:type="simple" xlink:href="https://old.example/">old words</text:a> <draw:frame draw:name="Logo" text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/logo.png"/></draw:frame></text:p>'
				},
				{ extra: [{ name: "Pictures/logo.png", data: PNG }] }
			)
		)

		enterStory(e, "header")
		await link(e, "https://filen.example/")

		const { styles } = await written(e)

		expect(styles).toContain('xlink:href="https://filen.example/"')
		expect(styles).toContain('xlink:href="https://old.example/"')
		expect(styles).toContain('xlink:href="Pictures/logo.png"')
	})

	it("a link in the body and one in the header, each where it was made", async () => {
		const e = await editOdt(document())

		await link(e, "https://body.example/")
		enterStory(e, "header")
		await link(e, "https://header.example/")

		const { content, styles } = await written(e)

		expect(content).toContain("https://body.example/")
		expect(content).not.toContain("https://header.example/")
		expect(styles).toContain("https://header.example/")
		expect(styles).not.toContain("https://body.example/")
	})
})

describe("the links and pictures headers, footers, notes and comments have", () => {
	const LOGO =
		'<draw:frame draw:name="Logo" text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/logo.png"/></draw:frame>'
	const linked = (target: string, words = "old words"): string =>
		`<text:a xlink:type="simple" xlink:href="https://${target}.example/">${words}</text:a>`
	const noted = (kind: string): string => note(kind).replace("Note of some words", `Note ${linked(kind)} ${LOGO}`)
	const COMMENT = `<office:annotation><dc:creator>Ann</dc:creator><text:p>${linked("comment")}</text:p></office:annotation>`
	const RICH: OdtParts = {
		styles: STYLES,
		stylesAutomatic: LAYOUT,
		masters: `${pages({ header: `<text:p>Head ${linked("header")} ${LOGO}</text:p>`, footer: `<text:p>Foot ${linked("footer")}</text:p>` })}<style:master-page style:name="Plain" style:page-layout-name="pm1"/>`,
		automatic: '<style:style style:name="P2" style:family="paragraph" style:master-page-name="Plain"/>',
		// The first section's header is translated in the middle of the body, before the link of the paragraph that ends it.
		body: `<text:p>Body ${LOGO}${noted("footnote")}${linked("body")}</text:p><text:p text:style-name="P2">Later ${linked("later")}${noted("endnote")}${COMMENT}${linked("last")}</text:p>`,
		extra: [{ name: "Pictures/logo.png", data: PNG }]
	}

	it("resolve in their own parts, with the document's own left in its", async () => {
		const opened = await openOdtAsDocx(bytesSource(odtBytes(RICH)))

		if (!opened.ok) throw new Error(opened.message)

		const model = await buildDocxModel(opened.package)
		const named = await Promise.all(
			model.parts.map(async (part, index) => {
				const markup = decodeUtf8(await opened.package.opc.read(part.name))
				const relationships = await opened.package.relationships(part.name)
				const target = (id: string): string | undefined => relationships.all.find(item => item.id === id)?.target

				return {
					name: part.name,
					links: [...markup.matchAll(/<w:hyperlink r:id="([^"]*)"/gu)].map(match => target(match[1] ?? "")),
					pictures: [...markup.matchAll(/r:embed="([^"]*)"/gu)].map(match => model.mediaRef(index, match[1] ?? "")?.partName)
				}
			})
		)
		const parts = new Map(named.map(part => [part.name.replace(/^.*\//u, ""), part]))
		const media = "word/media/image1.png"

		expect(parts.get("document.xml")).toMatchObject({
			links: ["https://body.example/", "https://later.example/", "https://last.example/"],
			pictures: [media]
		})
		expect(parts.get("header1.xml")).toMatchObject({ links: ["https://header.example/"], pictures: [media] })
		expect(parts.get("footer2.xml")).toMatchObject({ links: ["https://footer.example/"], pictures: [] })
		expect(parts.get("footnotes.xml")).toMatchObject({ links: ["https://footnote.example/"], pictures: [media] })
		expect(parts.get("endnotes.xml")).toMatchObject({ links: ["https://endnote.example/"], pictures: [media] })
		expect(parts.get("comments.xml")).toMatchObject({ links: ["https://comment.example/"] })

		// Each part's own hold only what it names; the document's hold every part's, and the parts themselves.
		const translation = await translated(RICH)
		const ids = (name: string): string[] => [...partText(translation, name).matchAll(/ Id="(rId\d+)"/gu)].map(match => match[1] ?? "")
		const own = ["header1", "footer2", "footnotes", "endnotes", "comments"].flatMap(name => ids(`word/_rels/${name}.xml.rels`))

		expect(new Set(own).size).toBe(own.length)
		expect(own).toHaveLength(8)
		expect(ids("word/_rels/document.xml.rels")).toEqual(expect.arrayContaining(own))
		expect(partText(translation, "word/_rels/header1.xml.rels")).not.toContain("header1.xml")
	})

	it.each(["header", "footer", "footnote", "endnote"])("stay as they are in a %s typed in", async kind => {
		const e = await editOdt(odtBytes(RICH))

		enterStory(e, kind)
		select(e, 0)
		e.editor.dispatch(e.editor.state.tr.insertText("New "))

		const { content, styles } = await written(e)

		for (const target of ["header", "footer"]) expect(styles).toContain(linked(target))
		for (const target of ["body", "later", "last", "footnote", "endnote", "comment"]) expect(content).toContain(linked(target))

		expect(styles).toContain(LOGO)
		expect(content.split('xlink:href="Pictures/logo.png"')).toHaveLength(4)
		expect(kind === "header" || kind === "footer" ? styles : content).toContain("New ")
	})

	it("are taken out of a header with their text, its picture's entry kept for the body's", async () => {
		const e = await editOdt(odtBytes(RICH))

		enterStory(e, "header")

		const doc = e.editor.state.doc

		e.editor.dispatch(e.editor.state.tr.delete(firstText(doc) + 2, (doc.firstChild?.nodeSize ?? 0) - 1))

		const { bytes, styles, content } = await written(e)
		const reopened = await translateOdt(bytesSource(bytes))

		if (!reopened.ok) throw new Error(reopened.message)

		expect(styles).not.toContain("https://header.example/")
		expect(styles).not.toContain("Pictures/logo.png")
		expect(styles).toContain(linked("footer"))
		expect(content).toContain(LOGO)
		expect([...reopened.translation.media.values()]).toEqual(["Pictures/logo.png"])
		expect(reopened.translation.parts.has("word/_rels/header1.xml.rels")).toBe(false)
	})
})

describe("a page style without a header after one with it", () => {
	const PLAIN: Partial<OdtParts> = {
		masters: `${pages({})}<style:master-page style:name="Plain" style:page-layout-name="pm1"/>`,
		automatic: '<style:style style:name="P2" style:family="paragraph" style:master-page-name="Plain"/>',
		body: '<text:p>Body of some words</text:p><text:p text:style-name="P2">More words</text:p><text:p>The end</text:p>'
	}

	it("stays without one through edits of the body and of the first one's header", async () => {
		const e = await editOdt(document({}, PLAIN))

		select(e, 0)
		e.editor.dispatch(e.editor.state.tr.insertText("New "))
		enterStory(e, "header")
		select(e, 0)
		e.editor.dispatch(e.editor.state.tr.insertText("Other "))

		const { content, styles } = await written(e)

		expect(content).toContain("New Body of some words")
		expect(styles).toContain("Other Head of some words")
		expect(styles).toContain('<style:master-page style:name="Plain" style:page-layout-name="pm1"/>')
	})

	it("gets text typed in the empty one as its own", async () => {
		const e = await editOdt(document({}, PLAIN))
		const { editor } = e
		const blank = editor.edits.model.stories.findIndex(
			(story, index) => story.kind === "header" && editor.enterStory(index, -1) && editor.state.doc.textContent === ""
		)

		expect(blank).toBeGreaterThanOrEqual(0)
		editor.dispatch(editor.state.tr.insertText("Typed", 1))

		const { styles } = await written(e)

		expect(styles).toMatch(/style:name="Plain"[^>]*><style:header><text:p[^>]*>(?:<text:span[^>]*>)?Typed/u)
		expect(styles).toContain("<style:header><text:p>Head of some words</text:p></style:header>")
	})

	// The body's paragraph at `index` with the caret in it.
	const caretIn = (e: OdtEditing, index: number): void => {
		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, paragraphAt(e, index) + 1)))
	}

	it.each([
		["last", PLAIN.body ?? ""],
		["between two with it", `${PLAIN.body ?? ""}<text:p text:style-name="P1">Last words</text:p>`]
	])("stays without one on even pages when those get their own (%s)", async (_name, body) => {
		const e = await editOdt(
			document(
				{},
				{
					...PLAIN,
					automatic: `${PLAIN.automatic ?? ""}<style:style style:name="P1" style:family="paragraph" style:master-page-name="Standard"/>`,
					body
				}
			)
		)

		caretIn(e, 0)
		expect(await e.editor.execute({ type: "header.differentOddEven" })).toBe(true)

		const { styles } = await written(e)

		expect(styles).toContain("<style:header-left")
		expect(styles).toContain('<style:master-page style:name="Plain" style:page-layout-name="pm1"/>')
	})

	it.each(["header.edit", "footer.edit"] as const)("is saved with an empty one of an even page alone, as %s adds it", async type => {
		const even = type === "header.edit" ? "footer" : "header"
		const e = await editOdt(
			document(
				{},
				{
					masters:
						'<style:master-page style:name="Standard" style:page-layout-name="pm1"/>' +
						'<style:master-page style:name="First" style:page-layout-name="pm1" style:next-style-name="Standard"/>' +
						`<style:master-page style:name="Sided" style:page-layout-name="pm1"><style:${even}><text:p>Right</text:p></style:${even}><style:${even}-left><text:p>Left</text:p></style:${even}-left></style:master-page>`,
					automatic:
						'<style:style style:name="P1" style:family="paragraph" style:master-page-name="First"/>' +
						'<style:style style:name="P2" style:family="paragraph" style:master-page-name="Sided"/>' +
						'<style:style style:name="P3" style:family="paragraph"><style:paragraph-properties fo:break-before="page"/></style:style>',
					body: '<text:p text:style-name="P1">One</text:p><text:p text:style-name="P3">Two</text:p><text:p text:style-name="P2">Last</text:p>'
				}
			),
			{ format: "docx" }
		)

		caretIn(e, 1)
		expect(await e.editor.execute({ type })).toBe(true)
		expect(e.editor.state.doc.textContent).toBe("")
		e.session.dispatch(e.session.state.tr.insertText("New ", paragraphAt(e, 1) + 1))

		expect((await written(e)).content).toContain(">New Two</text:p>")
	})

	it("loses the break between them where even pages have their own", async () => {
		const e = await editOdt(
			document(
				{},
				{
					...PLAIN,
					masters: (PLAIN.masters ?? "").replace(
						"</style:header>",
						"$&<style:header-left><text:p>Even</text:p></style:header-left>"
					)
				}
			)
		)

		caretIn(e, 0)
		expect(await e.editor.execute({ type: "section.deleteBreak" })).toBe(true)

		const { bytes } = await written(e)
		const reopened = await translateOdt(bytesSource(bytes))

		if (!reopened.ok) throw new Error(reopened.message)

		expect(partText(reopened.translation, "word/document.xml").match(/<w:sectPr/gu)).toHaveLength(1)
		expect([...reopened.translation.parts.keys()].filter(name => /^word\/(?:header|footer)\d/u.test(name))).toEqual([])
	})
})

describe("text typed in", () => {
	const type = async (parts: Partial<OdtParts>, words: string): Promise<Written & { readonly locked: number }> => {
		const e = await editOdt(document({}, parts))
		let at = -1

		e.editor.state.doc.descendants((node, pos) => {
			if (node.isText && node.text === words) at = pos
		})
		e.editor.dispatch(e.editor.state.tr.insertText("New ", at))

		return { ...(await written(e)), locked: e.locked }
	}

	it.each(["One", "Two", "Last"])("a chapter starting a first page anew is saved (%s)", async words => {
		const { bytes, content, locked } = await type(
			{
				masters: `${pages({})}<style:master-page style:name="First" style:page-layout-name="pm1" style:next-style-name="Standard"/>`,
				automatic: '<style:style style:name="P1" style:family="paragraph" style:master-page-name="First"/>',
				body: '<text:p text:style-name="P1">One</text:p><text:p text:style-name="P1">Two</text:p><text:p>Last</text:p>'
			},
			words
		)

		expect(locked).toBe(0)
		expect(content).toContain(`New ${words}`)

		const reopened = await translateOdt(bytesSource(bytes))

		if (!reopened.ok) throw new Error(reopened.message)

		expect(partText(reopened.translation, "word/document.xml").match(/<w:titlePg\/>/gu)).toHaveLength(2)
	})

	it.each(["Alpha", "Beta", "After"])("a columned section the document starts with, or one after it, is saved (%s)", async words => {
		const { content, locked } = await type(
			{
				automatic:
					'<style:style style:name="Sect1" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="1cm"/></style:section-properties></style:style>',
				body: '<text:section text:style-name="Sect1" text:name="s1"><text:p>Alpha</text:p></text:section><text:section text:style-name="Sect1" text:name="s2"><text:p>Beta</text:p></text:section><text:p>After</text:p>'
			},
			words
		)

		expect(locked).toBe(0)
		expect(content).toContain(`<text:p>New ${words}</text:p>`)
		expect(content.match(/<text:section /gu)).toHaveLength(2)
	})
})

describe("lists in headers and footers", () => {
	const LIST =
		'<text:list-style style:name="L1"><text:list-level-style-bullet text:level="1" text:bullet-char="•"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="1.27cm"/></style:list-level-properties></text:list-level-style-bullet></text:list-style>'
	const BODY =
		'<text:list text:style-name="L1"><text:list-item><text:p>One</text:p></text:list-item></text:list><text:p>Two words</text:p>'
	const listed = (styles: string, region: string): string | undefined => {
		const name = new RegExp(`<style:${region}><text:list [^>]*text:style-name="([^"]+)"`, "u").exec(styles)?.[1]

		return name !== undefined && new RegExp(`<text:list-style [^>]*style:name="${name}"`, "u").test(styles) ? name : undefined
	}

	it.each([
		["header", "list.bullet", {}],
		["header", "list.numbered", {}],
		["footer", "list.bullet", {}],
		["footer", "list.numbered", {}],
		["header", "list.bullet", { automatic: LIST, body: BODY }],
		["footer", "list.numbered", { automatic: LIST, body: BODY }]
	] as const)("a %s paragraph made one by %s is numbered by a list style of styles.xml", async (kind, type, extra) => {
		const e = await editOdt(document({}, extra))

		enterStory(e, kind)
		await execute(e, { type })
		expect(listed((await written(e)).styles, kind)).toBeDefined()
	})

	it("the body and the header made lists alike in one edit", async () => {
		const e = await editOdt(document())

		await execute(e, { type: "list.bullet" })
		enterStory(e, "header")
		await execute(e, { type: "list.bullet" })

		const { content, styles } = await written(e)

		expect(listed(styles, "header")).toBeDefined()
		expect(content).toMatch(/<text:list-style /u)
	})

	it("a header paragraph in a body list's numbering takes a copy of its style, whatever the header's own L1 is", async () => {
		const e = await editOdt(
			document(
				{
					header: '<text:list text:style-name="L1"><text:list-item><text:p>Head</text:p></text:list-item></text:list><text:p>Plain</text:p>'
				},
				{ stylesAutomatic: LAYOUT + LIST.replace('"•"', '"–"'), automatic: LIST, body: BODY }
			)
		)

		enterStory(e, "header")
		select(e, 8)
		await execute(e, { type: "list.bullet" })
		expect((await written(e)).styles).toMatch(/<text:list text:style-name="L1"/u)
	})
})

describe("tracked changes in headers and footers", () => {
	const INFO = "<office:change-info><dc:creator>Ann</dc:creator><dc:date>2020-01-01T00:00:00</dc:date></office:change-info>"
	const RECORD = `<text:changed-region xml:id="c1" text:id="c1"><text:deletion>${INFO}<text:p>Gone </text:p></text:deletion></text:changed-region>`
	const RECORDED = `<text:tracked-changes>${RECORD}</text:tracked-changes><text:p>Kept <text:change text:change-id="c1"/>words here</text:p>`
	const track = async (e: OdtEditing, edit: () => void): Promise<void> => {
		e.session.context.review.tracking = true
		edit()
		e.session.context.review.tracking = false
	}
	const typed = (e: OdtEditing, text: string): void => {
		e.editor.dispatch(e.editor.state.tr.insertText(text))
	}
	const region = (styles: string, kind: string): string =>
		(new RegExp(`<style:${kind}>(.*?)</style:${kind}>`, "u").exec(styles)?.[1] ?? "").replace(/ xmlns:\w+="[^"]*"/gu, "")
	const recordIds = (xml: string): string[] =>
		[...xml.matchAll(/<text:changed-region [^>]*text:id="([^"]+)"/gu)].map(match => match[1] ?? "")
	const markIds = (xml: string): string[] => [...xml.matchAll(/text:change-id="([^"]+)"/gu)].map(match => match[1] ?? "")
	const changesOf = async (bytes: Uint8Array): Promise<string[]> => {
		const read = await translateOdt(bytesSource(bytes))

		if (!read.ok) throw new Error(read.message)

		return [...read.translation.parts]
			.filter(([name]) => /^word\/(header|footer)\d+\.xml$/u.test(name))
			.flatMap(([, part]) => [...decodeUtf8(part as Uint8Array).matchAll(/<w:(ins|del) [^>]*>.*?<\/w:\1>/gu)])
			.map(match => `${match[1] ?? ""}:${[...match[0].matchAll(/<w:(?:t|delText)[^>]*>([^<]*)/gu)].map(text => text[1]).join("")}`)
	}

	it.each(["header", "footer"])("are recorded at the start of the %s they are in", async kind => {
		const e = await editOdt(document())

		enterStory(e, kind)
		await track(e, () => {
			typed(e, "New ")
			select(e, 12, 5)
			e.editor.dispatch(e.editor.state.tr.deleteSelection())
		})

		const { bytes, content, styles } = await written(e)
		const own = region(styles, kind)

		expect(own).toMatch(/^<text:tracked-changes><text:changed-region /u)
		expect(recordIds(own)).toHaveLength(2)
		expect(new Set(markIds(own))).toEqual(new Set(recordIds(own)))
		expect(content).not.toContain("changed-region")
		expect((await changesOf(bytes)).sort()).toEqual(["del:some ", "ins:New "])
	})

	it("stay there with those the header has when it is typed in", async () => {
		const e = await editOdt(document({ header: RECORDED }))

		enterStory(e, "header")
		typed(e, "Well ")

		const { bytes, content, styles } = await written(e)

		expect(region(styles, "header")).toMatch(/^<text:tracked-changes><text:changed-region [^>]*><text:deletion>.*Gone/u)
		expect(content).not.toContain("changed-region")
		expect(await changesOf(bytes)).toEqual(["del:Gone "])
	})

	it("come before the spacing paragraph a page set up anew puts in a footer, rewritten or not", async () => {
		for (const rewritten of [true, false]) {
			const e = await editOdt(document({ footer: RECORDED }))

			if (rewritten) {
				enterStory(e, "footer")
				typed(e, "Well ")
				e.editor.exitStory()
			}

			await execute(e, { type: "page.setup", margins: { footer: 1000, bottom: 1100 } } as DocxEditorCommand)

			const footer = region((await written(e)).styles, "footer")

			expect(footer).toMatch(/^<text:tracked-changes>.*?<\/text:tracked-changes><text:p[^>]*\/><text:p/u)
			expect(footer.match(/<text:tracked-changes/gu)).toHaveLength(1)
		}
	})

	it("of a master page copied take ids of their own", async () => {
		for (const rewritten of [true, false]) {
			const e = await editOdt(document({ header: RECORDED }))

			if (rewritten) {
				enterStory(e, "header")
				typed(e, "Well ")
				e.editor.exitStory()
			}

			e.session.dispatch(e.session.state.tr.setSelection(TextSelection.atEnd(e.session.state.doc)))
			await execute(e, { type: "insert.sectionBreak", kind: "nextPage" } as DocxEditorCommand)

			const { styles } = await written(e)
			const ids = recordIds(styles)

			expect(styles.match(/<style:header>/gu)?.length).toBeGreaterThan(1)
			expect(ids.length).toBe(styles.match(/<style:header>/gu)?.length)
			expect(new Set(ids).size).toBe(ids.length)
			expect(markIds(styles).sort()).toEqual(ids.sort())
		}
	})

	it("of the header, made after the body's in a later edit, take ids the body's do not have", async () => {
		const first = await editOdt(document())

		await track(first, () => typed(first, "Body "))

		const again = await editOdt((await written(first)).bytes)

		enterStory(again, "header")
		await track(again, () => typed(again, "Head "))

		const once = await written(again)
		const last = await editOdt(once.bytes)

		last.session.dispatch(last.session.state.tr.setSelection(TextSelection.atEnd(last.session.state.doc)))
		await track(last, () => typed(last, "End "))

		const { content, styles } = await written(last)
		const ids = [...recordIds(content), ...recordIds(styles)]

		expect(recordIds(styles)).toHaveLength(1)
		expect(ids).toHaveLength(3)
		expect(new Set(ids).size).toBe(3)
	})

	it("recorded in content.xml, as earlier saves left them, still open and move to the header with an edit of it", async () => {
		const header = '<text:p>Kept <text:change text:change-id="c1"/>words here</text:p>'
		const bytes = document({ header }, { body: `<text:tracked-changes>${RECORD}</text:tracked-changes><text:p>Body</text:p>` })

		expect(await changesOf(bytes)).toEqual(["del:Gone "])

		const untouched = await editOdt(bytes)

		typed(untouched, "More ")
		expect(await changesOf((await written(untouched)).bytes)).toEqual(["del:Gone "])

		const e = await editOdt(bytes)

		enterStory(e, "header")
		typed(e, "Well ")

		const saved = await written(e)

		expect(region(saved.styles, "header")).toMatch(/^<text:tracked-changes>/u)
		expect(await changesOf(saved.bytes)).toEqual(["del:Gone "])
	})

	it("switched on with a change in the header only: the switch is the body's", async () => {
		const e = await editOdt(document())

		await execute(e, { type: "review.track", on: true } as DocxEditorCommand)
		enterStory(e, "header")
		typed(e, "New ")

		const { content, styles } = await written(e)

		expect(content).toMatch(/<text:tracked-changes [^>]*text:track-changes="true"[^>]*><\/text:tracked-changes>/u)
		expect(region(styles, "header")).toMatch(/^<text:tracked-changes><text:changed-region/u)
	})
})

describe("a first page's header and footer LibreOffice wrote as loext", () => {
	const FIRST =
		'<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header><text:p>Running head</text:p></style:header><loext:header-first><text:p>Letterhead</text:p></loext:header-first><style:footer><text:p>Running foot</text:p></style:footer><loext:footer-first><text:p/></loext:footer-first></style:master-page>'
	const enter = (e: OdtEditing, words: string): void => {
		for (let nth = 0; ; nth++) {
			enterStory(e, "header", nth)
			if (e.editor.state.doc.textContent === words) return
			e.editor.exitStory()
		}
	}

	it("keeps its element's name through an edit", async () => {
		const e = await editOdt(document({}, { masters: FIRST }))

		enter(e, "Letterhead")
		select(e, 0)
		e.editor.dispatch(e.editor.state.tr.insertText("New "))
		e.editor.exitStory()

		const { styles } = await written(e)

		expect(styles).toMatch(/<loext:header-first><text:p[^>]*>New Letterhead<\/text:p><\/loext:header-first>/u)
		expect(styles).toContain("<style:header><text:p>Running head</text:p></style:header>")
		expect(styles).not.toContain("<style:header-first")
	})

	it("takes the spacing paragraph a page set up anew puts in each header and footer", async () => {
		const e = await editOdt(document({}, { masters: FIRST }))

		await execute(e, { type: "page.setup", margins: { top: 1134, footer: 1000, bottom: 1100 } } as DocxEditorCommand)

		const { styles } = await written(e)

		expect(styles).toMatch(/<style:header><text:p>Running head<\/text:p><text:p text:style-name="P\d+"\/><\/style:header>/u)
		expect(styles).toMatch(/<loext:header-first><text:p>Letterhead<\/text:p><text:p text:style-name="P\d+"\/><\/loext:header-first>/u)
		expect(styles).toMatch(/<style:footer><text:p text:style-name="P\d+"\/><text:p>Running foot<\/text:p><\/style:footer>/u)
		expect(styles).toMatch(/<loext:footer-first><text:p text:style-name="P\d+"\/><text:p\/><\/loext:footer-first>/u)
	})
})
