import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { freshSlice } from "../core/docx/edit/invariants/core"
import { sourceCopies } from "../core/docx/edit/session"
import { CAP_TEXT_RSID, dropCapOf, dropCapSize } from "../core/odt/dropCap"
import { odtBytes, partText, translated } from "./odtFixtures"
import { editOdt, paragraphAt, saveOdt, zipPartText } from "./odtWriteFixtures"

// style:drop-cap (ODF Part 3 §17.9) is read as WordprocessingML's drop cap: the letters in a framed paragraph of
// their own (w:framePr w:dropCap) before the rest of the text, and written back as the one paragraph it was.

const STYLE = (attributes: string): string =>
	`<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties><style:drop-cap ${attributes}/></style:paragraph-properties></style:style>`

const annotation = (name?: string): string =>
	`<office:annotation${name === undefined ? "" : ` office:name="${name}"`}><dc:creator>Ann Lee</dc:creator><dc:date>2024-03-01T10:00:00</dc:date><text:p>Note</text:p></office:annotation>`

const DOCUMENT = odtBytes({
	automatic: STYLE('style:lines="3" style:length="1" style:distance="0.1in"'),
	body: '<text:p text:style-name="P1">Once upon a time there was a story.</text:p><text:p>Next paragraph</text:p>'
})

describe("ODT drop caps", () => {
	it("reads the drop cap's lines, length and distance", () => {
		const element = (attributes: [string, string][]) => ({
			name: "style:drop-cap",
			attributes: new Map(attributes),
			children: [],
			text: ""
		})

		expect(
			dropCapOf([
				element([
					["style:lines", "3"],
					["style:length", "2"],
					["style:distance", "0.1in"]
				])
			])
		).toEqual({ lines: 3, length: 2, distance: 7.2 })
		expect(
			dropCapOf([
				element([
					["style:lines", "2"],
					["style:length", "word"]
				])
			])?.length
		).toBe("word")
		// One line, or no characters: LibreOffice shows no drop cap.
		expect(dropCapOf([element([["style:lines", "1"]])])).toBeUndefined()
		expect(
			dropCapOf([
				element([
					["style:lines", "3"],
					["style:length", "0"]
				])
			])
		).toBeUndefined()
	})

	it("translates the letters into a framed drop cap paragraph before the rest", async () => {
		const translation = await translated({
			automatic: STYLE('style:lines="3" style:length="1" style:distance="0.1in"'),
			body: '<text:p text:style-name="P1">Once upon a time.</text:p>'
		})
		const body = documentOf(translation)
		const { size, line } = dropCapSize(12, 3)

		expect(body).toMatch(
			new RegExp(
				`<w:p><w:pPr>(?:<w:pStyle w:val="[^"]+"/>)?<w:framePr w:dropCap="drop" w:lines="3" w:hSpace="144" w:wrap="around" w:vAnchor="text" w:hAnchor="text"/><w:spacing w:after="0" w:line="${line}" w:lineRule="exact"/><w:rPr><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:pPr><w:r><w:rPr><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr><w:t xml:space="preserve">O</w:t></w:r></w:p><w:p w:rsidR="${CAP_TEXT_RSID}">`,
				"u"
			)
		)
		expect(body).toContain(">nce upon a time.</w:t>")
		// One block of the body, as its ODF paragraph is.
		expect(translation.origins[0]?.count).toBe(1)
	})

	it("takes the first word where the length is a word", async () => {
		const body = documentOf(
			await translated({
				automatic: STYLE('style:lines="2" style:length="word"'),
				body: '<text:p text:style-name="P1">Chapter one begins.</text:p>'
			})
		)

		expect(body).toMatch(
			new RegExp(
				`w:dropCap="drop" w:lines="2"[\\s\\S]*?<w:t xml:space="preserve">Chapter</w:t></w:r></w:p><w:p w:rsidR="${CAP_TEXT_RSID}">`,
				"u"
			)
		)
		expect(body).toContain('<w:t xml:space="preserve"> one begins.</w:t>')
	})

	it("leaves a drop cap of a numbered paragraph out, and says so", async () => {
		const translation = await translated({
			automatic: STYLE('style:lines="3" style:length="1"'),
			styles: '<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.25in" fo:margin-left="0.5in"/></style:list-level-properties></text:list-level-style-number></text:list-style>',
			body: '<text:list text:style-name="L1"><text:list-item><text:p text:style-name="P1">Item</text:p></text:list-item></text:list>'
		})

		expect(documentOf(translation)).not.toContain("w:dropCap")
		expect(translation.lossy.get("textEffect")).toBe(1)
	})

	it("opens with the drop cap's paragraph editable", async () => {
		expect((await editOdt(DOCUMENT)).locked).toBe(0)
	})

	it("writes the paragraph back as one, its drop cap kept, when its text is edited", async () => {
		const editing = await editOdt(DOCUMENT)
		const session = editing.session
		// The second paragraph is the text after the drop cap's letter.
		const at = paragraphAt(editing, 1)

		session.dispatch(session.state.tr.insertText("Long ago: ", at + 1))

		const written = await saveOdt(editing)
		const content = await zipPartText(written.bytes)

		expect(content).toContain('<text:p text:style-name="P1">OLong ago: nce upon a time there was a story.</text:p>')
		expect(content).toContain("<text:p>Next paragraph</text:p>")
		expect(written.written).toBe(1)
	})

	it("writes a changed letter, and the letters' new count", async () => {
		const editing = await editOdt(DOCUMENT)
		const session = editing.session
		const at = paragraphAt(editing, 0)

		session.dispatch(session.state.tr.insertText("WH", at + 1, at + 2))

		const written = await saveOdt(editing)
		const content = await zipPartText(written.bytes)

		expect(content).toMatch(/<text:p text:style-name="([^"]+)">WHnce upon a time there was a story\.<\/text:p>/u)
		expect(content).toMatch(/<style:drop-cap style:lines="3" style:length="2" style:distance="7\.2pt"\/>/u)

		const reread = await editOdt(written.bytes)

		expect(reread.locked).toBe(0)
		expect(paragraphText(reread, 0)).toBe("WH")
	})

	it("writes the paragraph without a drop cap once its letter is deleted", async () => {
		const editing = await editOdt(DOCUMENT)
		const session = editing.session
		const at = paragraphAt(editing, 0)

		session.dispatch(session.state.tr.delete(at + 1, at + 2))

		const written = await saveOdt(editing)
		const content = await zipPartText(written.bytes)
		const name = /<text:p text:style-name="([^"]+)">nce upon a time there was a story\.<\/text:p>/u.exec(content)?.[1]

		expect(name).toBeDefined()
		expect(name).not.toBe("P1")
		expect(content).toContain('<style:drop-cap style:lines="1"/>')
		expect(documentOf((await editOdt(written.bytes)).source.translation)).not.toContain("w:dropCap")
	})

	it("keeps a drop cap after a table with space below it, and one in a table cell", async () => {
		const bytes = odtBytes({
			automatic:
				STYLE('style:lines="2" style:length="1"') +
				'<style:style style:name="Tab1" style:family="table"><style:table-properties style:width="6in" fo:margin-bottom="0.2in"/></style:style>',
			body:
				'<table:table table:style-name="Tab1"><table:table-column/><table:table-row><table:table-cell><text:p text:style-name="P1">Cell text</text:p></table:table-cell></table:table-row></table:table>' +
				'<text:p text:style-name="P1">After the table.</text:p><text:p>Last</text:p>'
		})
		const editing = await editOdt(bytes)

		expect(editing.locked).toBe(0)

		const session = editing.session

		session.dispatch(session.state.tr.insertText("Just ", paragraphAt(editing, 3) + 1))
		session.dispatch(session.state.tr.insertText("More ", paragraphAt(editing, 1) + 1))

		const content = await zipPartText((await saveOdt(editing)).bytes)

		expect(content).toContain('<text:p text:style-name="P1">CMore ell text</text:p>')
		expect(content).toContain('<text:p text:style-name="P1">AJust fter the table.</text:p>')
	})

	it("writes formatting applied over the letter and its text", async () => {
		const editing = await editOdt(DOCUMENT)
		const session = editing.session
		const from = paragraphAt(editing, 0) + 1
		const to = paragraphAt(editing, 1) + 4

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))

		expect(await editing.editor.execute({ type: "align.center" })).toBe(true)
		expect(await editing.editor.execute({ type: "format.bold" })).toBe(true)

		const content = await zipPartText((await saveOdt(editing)).bytes)
		const name = /<text:p text:style-name="([^"]+)"><text:span text:style-name="([^"]+)">Once<\/text:span> upon/u.exec(content)

		expect(name).not.toBeNull()
		expect(content).toMatch(
			new RegExp(
				`<style:style style:name="${name?.[1] ?? ""}"[^>]*>(?:(?!</style:style>).)*fo:text-align="center"(?:(?!</style:style>).)*<style:drop-cap [^>]*style:distance="0.1in"`,
				"u"
			)
		)
		expect(content).toMatch(
			new RegExp(`<style:style style:name="${name?.[2] ?? ""}"[^>]*><style:text-properties[^>]*fo:font-weight="bold"`, "u")
		)
	})

	it("keeps the drop cap through a save that edits another paragraph", async () => {
		const editing = await editOdt(DOCUMENT)
		const session = editing.session
		const at = paragraphAt(editing, 2)

		session.dispatch(session.state.tr.insertText("The ", at + 1))

		const content = await zipPartText((await saveOdt(editing)).bytes)

		expect(content).toContain('<text:p text:style-name="P1">Once upon a time there was a story.</text:p>')
		expect(content).toContain("<text:p>The Next paragraph</text:p>")
	})

	it.each([
		["a tab", "<text:tab/>", "<text:tab/>"],
		["a line break", "<text:line-break/>", "<text:line-break/>"],
		["a field", "<text:page-number>1</text:page-number>", '<text:page-number text:select-page="current">1</text:page-number>'],
		[
			"a link",
			'<text:a xlink:type="simple" xlink:href="https://example.com/">L</text:a>',
			'<text:a xlink:type="simple" xlink:href="https://example.com/">L</text:a>'
		]
	])("shows no drop cap where %s comes before the text, and keeps the order when it is edited", async (_, item, written) => {
		const bytes = odtBytes({
			automatic: STYLE('style:lines="3" style:length="1"'),
			body: `<text:p text:style-name="P1">${item}Once upon.</text:p><text:p>Next</text:p>`
		})
		const editing = await editOdt(bytes)

		expect(documentOf(editing.source.translation)).not.toContain("w:dropCap")

		const session = editing.session
		const at = paragraphAt(editing, 0)
		const end = at + (session.state.doc.nodeAt(at)?.nodeSize ?? 0) - 1

		session.dispatch(session.state.tr.insertText("Z", end))

		const content = await zipPartText((await saveOdt(editing)).bytes)

		expect(content).toContain(`<text:p text:style-name="P1">${written}Once upon.Z</text:p>`)
	})

	it("keeps a bookmark at the start of the paragraph before the drop cap's letters", async () => {
		const bytes = odtBytes({
			automatic: STYLE('style:lines="3" style:length="1"'),
			body: '<text:p text:style-name="P1"><text:bookmark text:name="bm"/>Once upon.</text:p><text:p>Next</text:p>'
		})
		const editing = await editOdt(bytes)

		expect(documentOf(editing.source.translation)).toMatch(
			/<w:framePr w:dropCap="drop"[\s\S]*?<w:bookmarkStart w:id="\d+" w:name="bm"\/><w:bookmarkEnd w:id="\d+"\/><w:r>/u
		)

		const session = editing.session

		session.dispatch(session.state.tr.insertText("X", paragraphAt(editing, 1) + 1))

		const content = await zipPartText((await saveOdt(editing)).bytes)

		expect(content).toContain('<text:p text:style-name="P1"><text:bookmark text:name="bm"/>OXnce upon.</text:p>')
	})

	it("keeps a comment over the drop cap's letters in its place", async () => {
		const bytes = odtBytes({
			automatic: STYLE('style:lines="3" style:length="1"'),
			body: `<text:p text:style-name="P1">${annotation("__Annotation__1")}Once<office:annotation-end office:name="__Annotation__1"/> upon.</text:p><text:p>Next</text:p>`
		})
		const editing = await editOdt(bytes)
		const session = editing.session

		session.dispatch(session.state.tr.insertText("Y", paragraphAt(editing, 2) + 1))

		const content = await zipPartText((await saveOdt(editing)).bytes)

		expect(content).toContain(
			`<text:p text:style-name="P1">${annotation("__Annotation__1")}Once<office:annotation-end office:name="__Annotation__1"/> upon.</text:p>`
		)
		expect(content).toContain("<text:p>YNext</text:p>")
	})

	it("shows no drop cap under a point comment at the start, and keeps its place when edited", async () => {
		const bytes = odtBytes({
			automatic: STYLE('style:lines="3" style:length="1"'),
			body: `<text:p text:style-name="P1">${annotation()}Once upon.</text:p><text:p>Next</text:p>`
		})
		const editing = await editOdt(bytes)

		expect(documentOf(editing.source.translation)).not.toContain("w:dropCap")

		const session = editing.session
		const at = paragraphAt(editing, 0)
		const end = at + (session.state.doc.nodeAt(at)?.nodeSize ?? 0) - 1

		session.dispatch(session.state.tr.insertText("Z", end))

		const content = await zipPartText((await saveOdt(editing)).bytes)

		expect(content).toContain(`<text:p text:style-name="P1">${annotation()}Once upon.Z</text:p>`)
	})

	it("saves a paragraph split off at the start of the drop cap's letters", async () => {
		const editing = await editOdt(DOCUMENT)
		const session = editing.session

		session.dispatch(session.state.tr.split(paragraphAt(editing, 0) + 1))

		const written = await saveOdt(editing)
		const content = await zipPartText(written.bytes)

		expect(content).toMatch(
			/<text:p text:style-name="[^"]+"\/><text:p text:style-name="P1">Once upon a time there was a story\.<\/text:p><text:p>Next paragraph<\/text:p>/u
		)

		const reread = await editOdt(written.bytes)

		expect(reread.locked).toBe(0)
		expect(documentOf(reread.source.translation).match(/w:dropCap/gu)?.length).toBe(1)
	})

	for (const [name, join] of [
		["a backspace at the start of its text", (editing: Awaited<ReturnType<typeof editOdt>>) => paragraphAt(editing, 1)],
		["a delete at the end of the letter", (editing: Awaited<ReturnType<typeof editOdt>>) => paragraphAt(editing, 0) + 3]
	] as const) {
		it(`saves the letter joined with its text by ${name} as a plain paragraph`, async () => {
			const bytes = odtBytes({
				automatic: STYLE('style:lines="3" style:length="1" style:distance="0.1in"'),
				body: '<text:p text:style-name="P1">Once upon a time there was a story.</text:p><text:p>Next paragraph</text:p><text:p>Third</text:p>'
			})
			const editing = await editOdt(bytes)
			const session = editing.session

			session.dispatch(session.state.tr.join(join(editing)))

			expect(paragraphText(editing, 0)).toBe("Once upon a time there was a story.")
			expect(paragraphText(editing, 1)).toBe("Next paragraph")

			const written = await saveOdt(editing)
			const content = await zipPartText(written.bytes)
			const plain =
				/<text:p text:style-name="([^"]+)">Once upon a time there was a story\.<\/text:p><text:p>Next paragraph<\/text:p><text:p>Third<\/text:p>/u.exec(
					content
				)

			expect(plain).not.toBeNull()
			expect(content).not.toContain('style:length="35"')
			expect(content).toMatch(
				new RegExp(`<style:style style:name="${plain?.[1] ?? ""}"(?:(?!</style:style>).)*<style:drop-cap style:lines="1"/>`, "u")
			)

			const reread = await editOdt(written.bytes)

			expect(documentOf(reread.source.translation)).not.toContain("w:dropCap")
			expect(paragraphText(reread, 0)).toBe("Once upon a time there was a story.")
			expect(paragraphText(reread, 1)).toBe("Next paragraph")
		})
	}

	it("keeps the drop cap through a new size on some of its letters", async () => {
		const bytes = odtBytes({
			automatic: STYLE('style:lines="2" style:length="2"'),
			body: '<text:p text:style-name="P1">Once upon.</text:p><text:p>Next</text:p>'
		})
		const editing = await editOdt(bytes)
		const session = editing.session
		const at = paragraphAt(editing, 0)

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at + 1, at + 2)))

		expect(await editing.editor.execute({ type: "font.size", halfPoints: 40 })).toBe(true)

		const written = await saveOdt(editing)
		const content = await zipPartText(written.bytes)
		const name =
			/<text:p text:style-name="([^"]+)">(?:<text:span[^>]*>O<\/text:span>|O)nce upon\.<\/text:p><text:p>Next<\/text:p>/u.exec(
				content
			)?.[1]

		expect(name).toBeDefined()
		expect(content).not.toContain('<style:drop-cap style:lines="1"/>')

		expect(content).toMatch(
			new RegExp(
				`<style:style style:name="${name ?? ""}"(?:(?!</style:style>).)*<style:drop-cap style:lines="2" style:length="2"`,
				"u"
			)
		)

		const reread = await editOdt(written.bytes)

		expect(documentOf(reread.source.translation).match(/w:dropCap/gu)?.length).toBe(1)
		expect(paragraphText(reread, 0)).toBe("On")
	})

	for (const length of [1, 2]) {
		it(`keeps a drop cap of ${length} letters through clearing its letters' formatting`, async () => {
			const bytes = odtBytes({
				automatic: STYLE(`style:lines="2" style:length="${length}"`),
				body: '<text:p text:style-name="P1">Once upon.</text:p><text:p>Next</text:p>'
			})
			const editing = await editOdt(bytes)
			const session = editing.session
			const at = paragraphAt(editing, 0)

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at + 1, at + 1 + length)))

			expect(await editing.editor.execute({ type: "format.clearAll" })).toBe(true)

			const written = await saveOdt(editing)
			const content = await zipPartText(written.bytes)
			const name = /<text:p text:style-name="([^"]+)">Once upon\.<\/text:p><text:p>Next<\/text:p>/u.exec(content)?.[1]

			expect(name).toBeDefined()
			expect(content).not.toContain('<style:drop-cap style:lines="1"/>')

			expect(content).toMatch(
				new RegExp(
					`<style:style style:name="${name ?? ""}"(?:(?!</style:style>).)*<style:drop-cap style:lines="2" style:length="${length}"`,
					"u"
				)
			)

			const reread = await editOdt(written.bytes)

			expect(documentOf(reread.source.translation).match(/w:dropCap/gu)?.length).toBe(1)
			expect(paragraphText(reread, 0)).toBe("Once".slice(0, length))
		})
	}

	for (const through of ["a copy", "the clipboard"]) {
		it(`keeps the drop cap of its paragraph pasted through ${through}`, async () => {
			const bytes = odtBytes({
				automatic: STYLE('style:lines="3" style:length="1"'),
				body: '<text:p text:style-name="P1">Once upon.</text:p><text:p>Next</text:p>'
			})
			const editing = await editOdt(bytes)
			const session = editing.session
			const slice = session.state.doc.slice(paragraphAt(editing, 0), paragraphAt(editing, 2))
			const part = session.story.part.index
			const copied = through === "a copy" ? slice : freshSlice(slice, sourceCopies(session.context), part, part)
			const next = paragraphAt(editing, 2)

			session.dispatch(session.state.tr.replace(next + (session.state.doc.nodeAt(next)?.nodeSize ?? 0), undefined, copied))

			// The editor shows the copy's letter as a drop cap too.
			const cap = session.state.doc.nodeAt(paragraphAt(editing, 3))

			expect(cap === null ? undefined : session.formats.paragraph(cap).props.frame?.dropCap).toBe("drop")

			const written = await saveOdt(editing)
			const content = await zipPartText(written.bytes)
			const copy = /<text:p>Next<\/text:p><text:p text:style-name="([^"]+)">Once upon\.<\/text:p><\/office:text>/u.exec(content)?.[1]

			expect(content).toContain('<text:p text:style-name="P1">Once upon.</text:p><text:p>Next</text:p>')
			expect(copy).toBeDefined()
			expect(content).toMatch(
				new RegExp(
					`<style:style style:name="${copy ?? ""}"(?:(?!</style:style>).)*<style:drop-cap style:lines="3" style:length="1"`,
					"u"
				)
			)

			const reread = await editOdt(written.bytes)

			expect(documentOf(reread.source.translation).match(/w:dropCap/gu)?.length).toBe(2)
			expect(paragraphText(reread, 3)).toBe("O")
			expect(paragraphText(reread, 4)).toBe("nce upon.")
		})
	}

	for (const order of [
		[0, 2],
		[2, 0]
	]) {
		it(`starts a page at the copy that starts one alone, copied ${order[0] === 0 ? "first" : "last"}`, async () => {
			const cap = '<style:drop-cap style:lines="3" style:length="1"/>'
			const editing = await editOdt(
				odtBytes({
					automatic: `<style:style style:name="A" style:family="paragraph"><style:paragraph-properties fo:break-before="page">${cap}</style:paragraph-properties></style:style><style:style style:name="B" style:family="paragraph"><style:paragraph-properties>${cap}</style:paragraph-properties></style:style>`,
					body: '<text:p text:style-name="A">Once upon.</text:p><text:p text:style-name="B">Then it.</text:p><text:p>Next</text:p>'
				})
			)
			const session = editing.session
			const part = session.story.part.index

			for (const from of order) {
				const { doc } = session.state
				const slice = doc.slice(paragraphAt(editing, from), paragraphAt(editing, from + 2))

				session.dispatch(
					session.state.tr.replace(doc.content.size, undefined, freshSlice(slice, sourceCopies(session.context), part, part))
				)
			}

			const document = documentOf((await editOdt((await saveOdt(editing)).bytes)).source.translation)
			const caps = [...document.matchAll(/<w:p(?: [^>]*)?>(?:(?!<\/w:p>).)*w:framePr(?:(?!<\/w:p>).)*<\/w:p>/gu)].map(
				([paragraph]) => `${paragraph.includes("<w:pageBreakBefore/>") ? "page " : ""}${paragraph.replace(/<[^>]+>/gu, "")}`
			)

			expect(caps).toEqual(["page O", "T", ...order.map(from => (from === 0 ? "page O" : "T"))])
		})
	}

	it("saves a drop cap's letters split apart, the first as a plain paragraph", async () => {
		const bytes = odtBytes({
			automatic: STYLE('style:lines="2" style:length="2"'),
			body: '<text:p text:style-name="P1">Once upon.</text:p><text:p>Next</text:p>'
		})
		const editing = await editOdt(bytes)
		const session = editing.session

		session.dispatch(session.state.tr.split(paragraphAt(editing, 0) + 2))

		const content = await zipPartText((await saveOdt(editing)).bytes)
		const plain = /<text:p text:style-name="([^"]+)">O<\/text:p><text:p text:style-name="([^"]+)">nce upon\.<\/text:p>/u.exec(content)

		expect(plain).not.toBeNull()
		expect(content).toMatch(
			new RegExp(`<style:style style:name="${plain?.[1] ?? ""}"(?:(?!</style:style>).)*<style:drop-cap style:lines="1"/>`, "u")
		)
		expect(content).toMatch(
			new RegExp(
				`<style:style style:name="${plain?.[2] ?? ""}"(?:(?!</style:style>).)*<style:drop-cap style:lines="2" style:length="1"`,
				"u"
			)
		)
	})

	it("locks the letters with the paragraph they are of", async () => {
		const editing = await editOdt(
			odtBytes({
				automatic: `${STYLE('style:lines="3" style:length="1"')}<style:style style:name="Columns" style:family="section"><style:section-properties><style:columns fo:column-count="2" fo:column-gap="1cm"/></style:section-properties></style:style>`,
				body: '<text:p>Before</text:p><text:section text:style-name="Columns" text:name="S"><text:p text:style-name="P1">Once upon a time</text:p><table:table table:name="T"><table:table-column/><table:table-row><table:table-cell><text:p>cell</text:p></table:table-cell></table:table-row></table:table></text:section>'
			})
		)
		const open: string[] = []

		editing.session.state.doc.forEach(node => {
			if (node.type.name === "paragraph") open.push(node.textContent)
		})
		expect(open).not.toContain("O")
	})
})

function paragraphText(editing: Awaited<ReturnType<typeof editOdt>>, index: number): string {
	const at = paragraphAt(editing, index)

	return editing.session.state.doc.nodeAt(at)?.textContent ?? ""
}

function documentOf(translation: Awaited<ReturnType<typeof translated>>): string {
	return partText(translation, "word/document.xml")
}
