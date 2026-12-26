import { describe, expect, it } from "vitest"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { TextSelection, type Transaction } from "prosemirror-state"
import { docxSchema, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import { joinBackward, splitParagraph } from "@filen/office/core/docx/paged"
import { decodeUtf8, parseXml } from "../core/xml/index"
import { Meaning } from "../core/odt/write/meaning"
import { documentXml, odtBytes } from "./odtFixtures"
import { editOdt, enterStory, odtEditsOf, paragraphAt, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"
import { paragraphs, PNG } from "./rtfWriteFixtures"

// Paragraphs holding tracked changes (ODF 1.3 Part 3 §5.5: text:change-start/-end around an insertion, text:change
// where a deletion was, each recorded in text:tracked-changes) stay editable: a rewrite records their changes anew
// and leaves out the records it replaced.

async function content(bytes: Uint8Array): Promise<string> {
	const archive = await ZipArchive.open(bytesSource(bytes))
	const found = archive.get("content.xml")

	if (found === undefined) throw new Error("no content.xml")

	return decodeUtf8(await archive.read(found))
}

function first(editing: OdtEditing, inTables = false): number {
	const paragraph = paragraphs(editing.session.state.doc, inTables)[0]

	if (paragraph === undefined) throw new Error("no paragraph")

	return paragraph.pos
}

// Where `text` starts in the edited document.
function find(editing: OdtEditing, text: string): number {
	let found = -1

	editing.session.state.doc.descendants((node, pos) => {
		const at = node.isText ? (node.text ?? "").indexOf(text) : -1

		if (found < 0 && at >= 0) found = pos + at
	})

	if (found < 0) throw new Error(`no ${text}`)

	return found
}

// Ann inserts "new " after "One " and deletes "three", tracked.
async function tracked(bytes: Uint8Array): Promise<Uint8Array> {
	const editing = await editOdt(bytes)
	const at = first(editing)

	editing.opened.context.identity.author = "Ann"
	editing.opened.context.review.tracking = true
	editing.session.dispatch(editing.session.state.tr.insertText("new ", at + 5))
	editing.session.dispatch(editing.session.state.tr.delete(at + 13, at + 18))

	return (await saveOdt(editing)).bytes
}

const records = (xml: string): string[] => [...xml.matchAll(/<text:changed-region [^>]*text:id="([^"]+)"/gu)].map(match => match[1] ?? "")
const marks = (xml: string): string[] => [...xml.matchAll(/text:change-id="([^"]+)"/gu)].map(match => match[1] ?? "")

describe("an ODT paragraph with tracked changes", () => {
	it("reopens editable after a save that tracked an insertion and a deletion", async () => {
		const saved = await tracked(odtBytes({ body: "<text:p>One two three</text:p><text:p>Last</text:p>" }))
		const reopened = await editOdt(saved)

		expect(reopened.locked).toBe(0)
		expect(reopened.session.state.doc.textContent).toContain("One new two three")
	})

	it("saves the deletion of a paragraph's mark alone, the paragraph after it as it was", async () => {
		const editing = await editOdt(odtBytes({ body: "<text:p>One</text:p><text:p>Two</text:p><text:p>Last</text:p>" }))

		editing.opened.context.identity.author = "Ann"
		editing.opened.context.review.tracking = true
		expect(editing.session.dispatch(editing.session.state.tr.join(first(editing) + 5))).toBe(true)

		const { bytes } = await saveOdt(editing)

		for (const [type, texts] of [
			["review.acceptAll", ["OneTwo", "Last"]],
			["review.rejectAll", ["One", "Two", "Last"]]
		] as const) {
			const reopened = await editOdt(bytes)

			expect(await reopened.editor.execute({ type })).toBe(true)
			expect(paragraphs(reopened.session.state.doc).map(({ node }) => node.textContent)).toEqual(texts)
		}
	})

	it("saves again after an edit beside its changes, recording each change once", async () => {
		const saved = await tracked(odtBytes({ body: "<text:p>One two three</text:p><text:p>Last</text:p>" }))
		const editing = await editOdt(saved)

		editing.session.dispatch(editing.session.state.tr.insertText("Z", first(editing) + 1))

		const again = (await saveOdt(editing)).bytes
		const xml = await content(again)

		expect(xml).toMatch(
			/<text:p>ZOne <text:change-start text:change-id="([^"]+)"\/>new <text:change-end text:change-id="\1"\/>two<text:s\/><text:change text:change-id="[^"]+"\/><\/text:p>/u
		)
		expect(records(xml)).toHaveLength(2)
		expect(new Set(marks(xml))).toEqual(new Set(records(xml)))
		expect(xml).toMatch(
			/<text:deletion><office:change-info><dc:creator>Ann<\/dc:creator><dc:date>[^<]+<\/dc:date><\/office:change-info><text:p>three<\/text:p><\/text:deletion>/u
		)
		expect((await editOdt(again)).locked).toBe(0)
	})

	it("records the switch before a paragraph written ahead of the body's first table", async () => {
		const cell = "<table:table-cell><text:p>Cell</text:p></table:table-cell>"
		const editing = await editOdt(
			odtBytes({
				body: `<table:table table:name="T"><table:table-column/><table:table-row>${cell}</table:table-row></table:table><text:p>Last</text:p>`
			})
		)

		const { session } = editing

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, first(editing, true) + 1)))
		expect(await editing.editor.execute({ type: "table.split" })).toBe(true)
		editing.opened.context.review.tracking = true

		expect(await content((await saveOdt(editing)).bytes)).toMatch(
			/<office:text><text:tracked-changes text:track-changes="true"><\/text:tracked-changes><text:p[^>]*\/><table:table /u
		)
	})

	it("records a new change where text:tracked-changes runs past 4 MiB", { timeout: 60_000 }, async () => {
		const deleted = `<text:p>${"removed ".repeat(64)}</text:p>`.repeat(10_000)
		const saved = await tracked(
			odtBytes({
				body: `<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:deletion><office:change-info><dc:creator>Bob</dc:creator><dc:date>2020-01-01T00:00:00</dc:date></office:change-info>${deleted}</text:deletion></text:changed-region></text:tracked-changes><text:p>One two three</text:p><text:p>Last<text:change text:change-id="c1"/></text:p>`
			})
		)
		const xml = await content(saved)

		expect(deleted.length).toBeGreaterThan(4 * 1024 * 1024)
		expect(xml.match(/<text:tracked-changes[ >]/gu)).toHaveLength(1)
		expect(records(xml)).toHaveLength(3)
		expect(xml).toContain(`${deleted}</text:deletion></text:changed-region>`)
		expect(new Set(marks(xml))).toEqual(new Set(records(xml)))
	})

	it("keeps one text:tracked-changes after office:forms past 4 MiB", { timeout: 60_000 }, async () => {
		const forms = `<office:forms xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0"><form:form form:name="F"><!--${"x".repeat(5 * 1024 * 1024)}--></form:form></office:forms>`
		const saved = await tracked(
			odtBytes({
				body: `${forms}<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:deletion><office:change-info><dc:creator>Bob</dc:creator><dc:date>2020-01-01T00:00:00</dc:date></office:change-info><text:p>gone</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>One two three</text:p><text:p>Last<text:change text:change-id="c1"/></text:p>`
			})
		)
		const xml = await content(saved)

		expect(xml.match(/<text:tracked-changes[ >]/gu)).toHaveLength(1)
		expect(xml).toContain(`${forms}<text:tracked-changes text:track-changes="true"><text:changed-region xml:id="c1" text:id="c1">`)
		expect(records(xml)).toHaveLength(3)
	})

	it.each([
		[
			"an insertion over two paragraphs",
			'<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:insertion><office:change-info><dc:creator>Ann</dc:creator><dc:date>2020-01-01T00:00:00</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes><text:p>One <text:change-start text:change-id="c1"/>two</text:p><text:p>three<text:change-end text:change-id="c1"/> four</text:p>'
		],
		[
			"a change whose record holds a comment",
			'<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:insertion><office:change-info><dc:creator>Ann</dc:creator><dc:date>2020-01-01T00:00:00</dc:date><text:p>Why</text:p></office:change-info></text:insertion></text:changed-region></text:tracked-changes><text:p>One <text:change-start text:change-id="c1"/>two<text:change-end text:change-id="c1"/></text:p><text:p>Last</text:p>'
		],
		["a mark with no record", '<text:p>One <text:change text:change-id="c9"/>two</text:p><text:p>Last</text:p>'],
		[
			"an insertion of nothing",
			'<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:insertion><office:change-info><dc:creator>Ann</dc:creator><dc:date>2020-01-01T00:00:00</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes><text:p>One <text:change-start text:change-id="c1"/><text:change-end text:change-id="c1"/>two</text:p><text:p>Last</text:p>'
		],
		[
			"a deletion of nothing",
			'<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:deletion><office:change-info><dc:creator>Ann</dc:creator><dc:date>2020-01-01T00:00:00</dc:date></office:change-info><text:p><text:bookmark text:name="b"/></text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>One <text:change text:change-id="c1"/>two</text:p><text:p>Last</text:p>'
		]
	])("stays as the source has it with %s", async (_, body) => {
		const editing = await editOdt(odtBytes({ body }))

		expect(editing.locked).toBeGreaterThan(0)
	})
})

// Formatting changes (Part 3 §5.5.6, which record no formatting they replaced) and deletions across paragraph marks
// (§5.5.8: a deletion holding more than one paragraph) stay editable and can be accepted or rejected.

const info = (author: string): string =>
	`<office:change-info><dc:creator>${author}</dc:creator><dc:date>2024-01-01T00:00:00</dc:date></office:change-info>`
const FORMATTED = `<text:tracked-changes><text:changed-region xml:id="f1" text:id="f1"><text:format-change>${info("Ann")}</text:format-change></text:changed-region></text:tracked-changes><text:p>One <text:change-start text:change-id="f1"/><text:span text:style-name="T1">two</text:span><text:change-end text:change-id="f1"/> three</text:p><text:p>Last</text:p>`
const BOLD = '<style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>'
const ACROSS = `<text:tracked-changes><text:changed-region xml:id="d1" text:id="d1"><text:deletion>${info("Bob")}<text:p>world</text:p><text:p>Foo</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>Hello <text:change text:change-id="d1"/>bar</text:p><text:p>Last</text:p>`
// As LibreOffice writes a deleted paragraph: the mark in the paragraph before, the record ending in an empty paragraph.
const WHOLE = `<text:tracked-changes><text:changed-region xml:id="d1" text:id="d1"><text:deletion>${info("Bob")}<text:p/><text:p>gone</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>Kept.<text:change text:change-id="d1"/></text:p><text:p>Last</text:p>`

const LIST =
	'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.635cm" fo:margin-left="1.27cm"/></style:list-level-properties></text:list-level-style-number></text:list-style>'

const officeText = (xml: string): string => xml.slice(xml.indexOf("<office:text"), xml.indexOf("</office:text>"))

describe("an ODT paragraph with a formatting change or a deletion across paragraph marks", () => {
	it.each([
		["a formatting change", FORMATTED],
		["a deletion across paragraph marks", ACROSS],
		["a deleted paragraph", WHOLE]
	])("opens editable with %s", async (_, body) => {
		expect((await editOdt(odtBytes({ automatic: BOLD, body }))).locked).toBe(0)
	})

	it.each([
		["review.acceptAll", ACROSS, "<text:p>Hello bar</text:p><text:p>Last</text:p>"],
		["review.rejectAll", ACROSS, "<text:p>Hello world</text:p><text:p>Foobar</text:p><text:p>Last</text:p>"],
		["review.acceptAll", WHOLE, "<text:p>Kept.</text:p><text:p>Last</text:p>"],
		["review.rejectAll", WHOLE, "<text:p>Kept.</text:p><text:p>gone</text:p><text:p>Last</text:p>"]
	] as const)("%s resolves a deletion across paragraph marks", async (command, body, expected) => {
		const editing = await editOdt(odtBytes({ body }))

		expect(await editing.editor.execute({ type: command })).toBe(true)

		const saved = (await saveOdt(editing)).bytes
		const xml = await content(saved)

		expect(officeText(xml)).toContain(expected)
		expect(records(xml)).toHaveLength(0)
		expect(marks(xml)).toHaveLength(0)
		expect((await editOdt(saved)).locked).toBe(0)
	})

	it.each(["review.acceptAll", "review.rejectAll"] as const)("%s resolves a formatting change, the formatting kept", async command => {
		const editing = await editOdt(odtBytes({ automatic: BOLD, body: FORMATTED }))

		expect(await editing.editor.execute({ type: command })).toBe(true)

		const xml = await content((await saveOdt(editing)).bytes)

		expect(officeText(xml)).toMatch(/<text:p>One <text:span text:style-name="[^"]+">two<\/text:span> three<\/text:p>/u)
		expect(records(xml)).toHaveLength(0)
		expect(marks(xml)).toHaveLength(0)
	})

	it("saves again after an edit beside a formatting change, recording it once", async () => {
		const editing = await editOdt(odtBytes({ automatic: BOLD, body: FORMATTED }))

		editing.session.dispatch(editing.session.state.tr.insertText("Z", first(editing) + 1))

		const saved = (await saveOdt(editing)).bytes
		const xml = await content(saved)

		expect(xml).toMatch(
			/<text:p>ZOne <text:change-start text:change-id="([^"]+)"\/><text:span text:style-name="[^"]+">two<\/text:span><text:change-end text:change-id="\1"\/> three<\/text:p>/u
		)
		expect(xml).toMatch(
			/<text:format-change><office:change-info><dc:creator>Ann<\/dc:creator><dc:date>2024-01-01T00:00:00<\/dc:date><\/office:change-info><\/text:format-change>/u
		)
		expect(records(xml)).toHaveLength(1)
		expect(new Set(marks(xml))).toEqual(new Set(records(xml)))
		expect((await editOdt(saved)).locked).toBe(0)
	})

	it("saves again after an edit beside a deletion across paragraph marks, recording its paragraphs", async () => {
		const editing = await editOdt(odtBytes({ body: ACROSS }))

		editing.session.dispatch(editing.session.state.tr.insertText("Z", first(editing) + 1))

		const saved = (await saveOdt(editing)).bytes
		const xml = await content(saved)

		expect(xml).toMatch(/<text:p>ZHello <text:change text:change-id="[^"]+"\/>bar<\/text:p><text:p>Last<\/text:p>/u)
		expect(xml).toMatch(
			/<text:deletion><office:change-info><dc:creator>Bob<\/dc:creator><dc:date>2024-01-01T00:00:00<\/dc:date><\/office:change-info><text:p>world<\/text:p><text:p>Foo<\/text:p><\/text:deletion>/u
		)
		expect(records(xml)).toHaveLength(1)
		expect(new Set(marks(xml))).toEqual(new Set(records(xml)))

		const reopened = await editOdt(saved)

		expect(reopened.locked).toBe(0)
		expect(reopened.session.state.doc.textContent).toBe("ZHello worldFoobarLast")
	})

	it("records a tracked deletion across a paragraph mark as one change holding both paragraphs", async () => {
		const editing = await editOdt(odtBytes({ body: "<text:p>One two</text:p><text:p>three four</text:p><text:p>Last</text:p>" }))
		const at = first(editing)

		editing.opened.context.identity.author = "Ann"
		editing.opened.context.review.tracking = true
		editing.session.dispatch(editing.session.state.tr.delete(at + 5, at + 15))

		const saved = (await saveOdt(editing)).bytes
		const xml = await content(saved)

		expect(xml).toMatch(/<text:p>One <text:change text:change-id="[^"]+"\/><text:s\/>four<\/text:p><text:p>Last<\/text:p>/u)
		expect(xml).toMatch(
			/<dc:creator>Ann<\/dc:creator>(?:(?!<\/text:deletion>).)*<text:p>two<\/text:p><text:p>three<\/text:p><\/text:deletion>/u
		)
		expect(records(xml)).toHaveLength(1)

		const reopened = await editOdt(saved)

		expect(reopened.locked).toBe(0)
		expect(reopened.session.state.doc.textContent).toBe("One twothree fourLast")
	})

	it.each([
		["the first paragraph", 'On<text:bookmark text:name="b"/>e two', "three four", 'On<text:bookmark text:name="b"/>e @<text:s/>four'],
		[
			"the first paragraph's start",
			'<text:bookmark text:name="b"/>One two',
			"three four",
			'<text:bookmark text:name="b"/>One @<text:s/>four'
		],
		["the second paragraph", "One two", 'three fo<text:bookmark text:name="b"/>ur', 'One @<text:s/>fo<text:bookmark text:name="b"/>ur'],
		[
			"the second paragraph's end",
			"One two",
			'three four<text:bookmark text:name="b"/>',
			'One @<text:s/>four<text:bookmark text:name="b"/>'
		],
		[
			"the first paragraph, as a reference mark",
			'On<text:reference-mark text:name="b"/>e two',
			"three four",
			'On<text:reference-mark text:name="b"/>e @<text:s/>four'
		]
	])("saves a tracked deletion across a paragraph mark with a point bookmark in %s", async (_, one, two, expected) => {
		const editing = await editOdt(odtBytes({ body: `<text:p>${one}</text:p><text:p>${two}</text:p><text:p>Last</text:p>` }))
		const { doc } = editing.session.state
		const find = (text: string): number => {
			let found = -1

			doc.descendants((node, pos) => {
				const at = node.isText ? (node.text ?? "").indexOf(text) : -1

				if (found < 0 && at >= 0) found = pos + at
			})

			return found
		}

		editing.opened.context.identity.author = "Ann"
		editing.opened.context.review.tracking = true
		editing.session.dispatch(editing.session.state.tr.delete(find("two"), find("three") + 5))

		const saved = (await saveOdt(editing)).bytes
		const xml = await content(saved)

		expect(officeText(xml).replace(/<text:change text:change-id="[^"]+"\/>/gu, "@")).toContain(
			`<text:p>${expected}</text:p><text:p>Last</text:p>`
		)
		expect(xml).toContain("<text:p>two</text:p><text:p>three</text:p></text:deletion>")
		expect((await editOdt(saved)).locked).toBe(0)
	})

	it("opens a deletion across paragraph marks beside a point bookmark editable", async () => {
		const body = ACROSS.replace("Hello ", 'He<text:bookmark text:name="b"/>llo ')

		expect((await editOdt(odtBytes({ body }))).locked).toBe(0)
	})

	it.each([
		[
			"review.acceptAll",
			"<text:list-item><text:p>Hello bar</text:p></text:list-item><text:list-item><text:p>Two</text:p></text:list-item>"
		],
		[
			"review.rejectAll",
			"<text:list-item><text:p>Hello world</text:p></text:list-item><text:list-item><text:p>Foobar</text:p></text:list-item><text:list-item><text:p>Two</text:p></text:list-item>"
		]
	] as const)("%s keeps a list item a deletion across paragraph marks is in", async (command, expected) => {
		const editing = await editOdt(
			odtBytes({
				automatic: LIST,
				body: ACROSS.replace(
					'<text:p>Hello <text:change text:change-id="d1"/>bar</text:p>',
					'<text:list text:style-name="L1"><text:list-item><text:p>Hello <text:change text:change-id="d1"/>bar</text:p></text:list-item><text:list-item><text:p>Two</text:p></text:list-item></text:list>'
				)
			})
		)

		expect(editing.locked).toBe(0)
		expect(await editing.editor.execute({ type: command })).toBe(true)
		expect(officeText(await content((await saveOdt(editing)).bytes))).toContain(
			`<text:list text:style-name="L1">${expected}</text:list>`
		)
	})

	it("brings back a note a rejected deletion held", async () => {
		const editing = await editOdt(
			odtBytes({
				body: `<text:tracked-changes><text:changed-region xml:id="d1" text:id="d1"><text:deletion>${info("Bob")}<text:p>o<text:note text:id="n1" text:note-class="footnote"><text:note-citation/><text:note-body><text:p>def</text:p></text:note-body></text:note>x</text:p><text:p>y</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>Hello <text:change text:change-id="d1"/>bar</text:p><text:p>Last</text:p>`
			})
		)

		expect(editing.locked).toBe(0)
		expect(await editing.editor.execute({ type: "review.rejectAll" })).toBe(true)

		const xml = await content((await saveOdt(editing)).bytes)

		expect(xml).toMatch(
			/<text:p>Hello o<text:note [^>]*>(?:(?!<\/text:note>).)*<text:p>def<\/text:p>(?:(?!<\/text:note>).)*<\/text:note>x<\/text:p><text:p>ybar<\/text:p>/u
		)
	})
})

// Paragraphs a deletion split take their properties from where they were: the first from its element, each later
// one from the deleted paragraph it begins with.
const STYLES =
	'<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:text-align="center"/></style:style><style:style style:name="P2" style:family="paragraph"><style:paragraph-properties fo:text-align="end"/></style:style>'
const across = (host: string, world: string, foo: string, element = "text:p"): string =>
	`<text:tracked-changes><text:changed-region xml:id="d1" text:id="d1"><text:deletion>${info("Bob")}<text:p${world}>world</text:p><text:p${foo}>Foo</text:p></text:deletion></text:changed-region></text:tracked-changes><${element}${host}>Hello <text:change text:change-id="d1"/>bar</${element}><text:p>Last</text:p>`
const P1 = ' text:style-name="P1"'
const MIXED = [
	["its element and first deleted paragraph styled", across(P1, P1, "")],
	["its element alone styled", across(P1, "", "")],
	["its last deleted paragraph alone styled", across("", "", ' text:style-name="P2"')],
	["a heading", across(' text:outline-level="1"', "", "", "text:h")]
] as const

describe("an ODT paragraph a deletion across paragraph marks split, its paragraphs styled apart", () => {
	it.each(MIXED)("accepts and saves with %s", async (_, body) => {
		const editing = await editOdt(odtBytes({ automatic: STYLES, body }))

		expect(editing.locked).toBe(0)
		expect(await editing.editor.execute({ type: "review.acceptAll" })).toBe(true)

		const saved = (await saveOdt(editing)).bytes
		const xml = await content(saved)

		expect(officeText(xml)).toMatch(/<text:p(?: text:style-name="[^"]+")?>Hello bar<\/text:p><text:p>Last<\/text:p>/u)
		expect(records(xml)).toHaveLength(0)
		expect((await editOdt(saved)).locked).toBe(0)
	})

	it.each(MIXED)("rejects and saves with %s", async (_, body) => {
		const editing = await editOdt(odtBytes({ automatic: STYLES, body }))

		expect(await editing.editor.execute({ type: "review.rejectAll" })).toBe(true)

		const saved = (await saveOdt(editing)).bytes
		const xml = await content(saved)

		expect(officeText(xml)).toMatch(
			/<text:[ph](?: text:style-name="[^"]+")?(?: text:outline-level="1")?>Hello world<\/text:[ph]><text:p(?: text:style-name="[^"]+")?>Foobar<\/text:p><text:p>Last<\/text:p>/u
		)
		expect(records(xml)).toHaveLength(0)
		expect((await editOdt(saved)).locked).toBe(0)
	})

	it.each(MIXED)("saves again after an edit beside it with %s", async (_, body) => {
		const editing = await editOdt(odtBytes({ automatic: STYLES, body }))

		editing.session.dispatch(editing.session.state.tr.insertText("Z", first(editing) + 1))

		const saved = (await saveOdt(editing)).bytes
		const xml = await content(saved)

		expect(records(xml)).toHaveLength(1)
		expect(officeText(xml)).toMatch(/>ZHello <text:change text:change-id="[^"]+"\/>bar<\/text:[ph]>/u)
		expect((await editOdt(saved)).session.state.doc.textContent).toBe("ZHello worldFoobarLast")
	})

	it("keeps the element's style on the paragraph a rejection brings back first, the last deleted one's on the next", async () => {
		const editing = await editOdt(odtBytes({ automatic: STYLES, body: across(P1, "", ' text:style-name="P2"') }))

		expect(await editing.editor.execute({ type: "review.rejectAll" })).toBe(true)

		const xml = officeText(await content((await saveOdt(editing)).bytes))
		const foobar = /<text:p text:style-name="([^"]+)">Foobar<\/text:p>/u.exec(xml)?.[1]

		expect(xml).toContain('<text:p text:style-name="P1">Hello world</text:p>')
		expect(foobar).toBeDefined()
		expect(foobar).not.toBe("P1")
	})

	it("brings a heading back as a heading, the paragraph after it as body text", async () => {
		const editing = await editOdt(odtBytes({ body: across(' text:outline-level="1"', "", "", "text:h") }))

		expect(await editing.editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(officeText(await content((await saveOdt(editing)).bytes))).toMatch(
			/<text:h text:outline-level="1">Hello world<\/text:h><text:p(?: text:style-name="[^"]+")?>Foobar<\/text:p>/u
		)
	})
})

describe("a tracked deletion across paragraphs with drop caps", () => {
	it.each([
		["before them", 'fo:break-before="page"'],
		["after them", 'fo:break-after="page"'],
		["nowhere", ""]
	])("keeps the letters it took, the paragraphs starting a page %s", async (_, breaks) => {
		const styles = `<style:style style:name="Standard" style:family="paragraph"/><style:style style:name="Cap" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties ${breaks}><style:drop-cap style:lines="2" style:length="1"/></style:paragraph-properties></style:style>`
		const cap = (text: string): string => `<text:p text:style-name="Cap">${text}</text:p>`
		const editing = await editOdt(
			odtBytes({ styles, body: `<text:p>First words</text:p>${cap("Drop one")}${cap("Down two")}<text:p>Last</text:p>` })
		)
		// First words, D, rop one, D, own two, Last.
		editing.opened.context.review.tracking = true
		editing.session.dispatch(editing.session.state.tr.delete(paragraphAt(editing, 0) + 7, paragraphAt(editing, 4) + 4))

		const { bytes } = await saveOdt(editing)

		expect(await content(bytes)).toMatch(
			/<text:p[^>]*>words<\/text:p><text:p text:style-name="Cap">Drop one<\/text:p><text:p text:style-name="[^"]*">Down<\/text:p><\/text:deletion>/u
		)

		const again = await editOdt(bytes)

		expect(await again.editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(paragraphs(again.session.state.doc).map(({ node }) => node.textContent)).toEqual([
			"First words",
			"Drop one",
			"Down two",
			"Last"
		])
	})
})

const SECTION = `<text:tracked-changes><text:changed-region xml:id="d1" text:id="d1"><text:deletion>${info("Bob")}<text:p>world</text:p><text:p>Foo</text:p></text:deletion></text:changed-region></text:tracked-changes><text:section text:name="S1"><text:p>Hello <text:change text:change-id="d1"/>bar</text:p><text:p>Other</text:p></text:section><text:p>Last</text:p>`

describe("a section holding a paragraph a deletion across paragraph marks split", () => {
	it("saves typing in another of its paragraphs, the deletion kept", async () => {
		const editing = await editOdt(odtBytes({ body: SECTION }))
		let at = -1

		editing.session.state.doc.descendants((node, pos) => {
			if (node.isText && node.text === "Other") at = pos

			return at < 0
		})
		editing.session.dispatch(editing.session.state.tr.insertText("Z", at))

		const saved = (await saveOdt(editing)).bytes
		const xml = await content(saved)

		expect(officeText(xml)).toContain(
			'<text:section text:name="S1"><text:p>Hello <text:change text:change-id="d1"/>bar</text:p><text:p>ZOther</text:p></text:section>'
		)
		expect(records(xml)).toEqual(["d1"])
		expect((await editOdt(saved)).locked).toBe(0)
	})

	it("saves typing in the split paragraph, the deletion recorded again", async () => {
		const editing = await editOdt(odtBytes({ body: SECTION }))

		editing.session.dispatch(editing.session.state.tr.insertText("Z", first(editing) + 1))

		const xml = await content((await saveOdt(editing)).bytes)

		expect(officeText(xml)).toMatch(
			/<text:section text:name="S1"><text:p>ZHello <text:change text:change-id="[^"]+"\/>bar<\/text:p><text:p>Other<\/text:p><\/text:section>/u
		)
		expect(records(xml)).toHaveLength(1)
	})

	it.each([
		["review.acceptAll", "<text:p>Hello bar</text:p><text:p>Other</text:p>"],
		["review.rejectAll", "<text:p>Hello world</text:p><text:p>Foobar</text:p><text:p>Other</text:p>"]
	] as const)("%s saves inside it", async (command, expected) => {
		const editing = await editOdt(odtBytes({ body: SECTION }))

		expect(await editing.editor.execute({ type: command })).toBe(true)

		const xml = await content((await saveOdt(editing)).bytes)

		expect(officeText(xml)).toContain(`<text:section text:name="S1">${expected}</text:section><text:p>Last</text:p>`)
		expect(records(xml)).toHaveLength(0)
	})

	const listed = (item: string): string =>
		SECTION.replace(
			'<text:p>Hello <text:change text:change-id="d1"/>bar</text:p><text:p>Other</text:p>',
			`<text:list text:style-name="L1"><text:list-item>${item}</text:list-item><text:list-item><text:p>Two</text:p></text:list-item></text:list>`
		)

	it("rejects inside a list item of it, each paragraph brought back an item", async () => {
		const editing = await editOdt(
			odtBytes({ automatic: LIST, body: listed('<text:p>Hello <text:change text:change-id="d1"/>bar</text:p>') })
		)

		expect(editing.locked).toBe(0)
		expect(await editing.editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(officeText(await content((await saveOdt(editing)).bytes))).toContain(
			'<text:list text:style-name="L1"><text:list-item><text:p>Hello world</text:p></text:list-item><text:list-item><text:p>Foobar</text:p></text:list-item><text:list-item><text:p>Two</text:p></text:list-item></text:list></text:section>'
		)
	})

	it("stays locked where the split paragraph shares its list item", async () => {
		const editing = await editOdt(
			odtBytes({ automatic: LIST, body: listed('<text:p>Hello <text:change text:change-id="d1"/>bar</text:p><text:p>More</text:p>') })
		)

		expect(editing.locked).toBeGreaterThan(0)
	})
})

describe("text deleted in a link while changes are tracked", () => {
	const LINK_STYLES =
		'<style:default-style style:family="paragraph"><style:text-properties fo:font-size="12pt"/></style:default-style><style:style style:name="Standard" style:family="paragraph"/>' +
		'<style:style style:name="Internet_20_link" style:family="text"><style:text-properties fo:color="#0000ee" style:text-underline-style="solid"/></style:style>' +
		'<style:style style:name="Strong" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>'
	const NAMED = ' text:style-name="Internet_20_link"'
	const link = (inner: string, style = ""): string => `<text:a xlink:type="simple" xlink:href="https://e.com/"${style}>${inner}</text:a>`
	const strong = '<text:span text:style-name="Strong">linked</text:span>'

	it.each([
		["without a style", link("linked")],
		["with the link style", link("linked", NAMED)],
		["with a character style in it", link(strong)],
		["with the link style and a character style in it", link(strong, NAMED)]
	])("is saved and reads back, the link %s", async (_name, markup) => {
		// "after linked x": all of the link, some of it, across either end, the whole paragraph.
		for (const [from, to] of [
			[6, 12],
			[8, 10],
			[9, 14],
			[3, 8],
			[0, 14]
		] as const) {
			for (const text of ["", "QQ"]) {
				const editing = await editOdt(
					odtBytes({ styles: LINK_STYLES, body: `<text:p>after ${markup} x</text:p><text:p>End</text:p>` })
				)

				expect(editing.locked).toBe(0)
				editing.opened.context.review.tracking = true

				const { session } = editing
				const at = first(editing) + 1

				session.dispatch(session.state.tr.insertText(text, at + from, at + to))

				const again = await editOdt((await saveOdt(editing)).bytes)

				expect(again.locked).toBe(0)
				expect(again.session.state.doc.textContent).toBe(session.state.doc.textContent)
			}
		}
	})

	it.each([
		["as saved beside the link's style", '<text:span text:style-name="T1">nk</text:span>'],
		["in the link's style", '<text:span text:style-name="Internet_20_link">nk</text:span>']
	])("recorded %s keeps its paragraph editable", async (_name, record) => {
		const editing = await editOdt(
			odtBytes({
				styles: LINK_STYLES,
				automatic: '<style:style style:name="T1" style:family="text" style:parent-style-name="Internet_20_link"/>',
				body: `<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:deletion><office:change-info><dc:creator>A</dc:creator><dc:date>2026-12-24T21:17:00</dc:date></office:change-info><text:p>${record}</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>after ${link('li<text:change text:change-id="c1"/>ed', NAMED)} x</text:p>`
			})
		)

		expect(editing.locked).toBe(0)
		editing.session.dispatch(editing.session.state.tr.insertText("Z", first(editing) + 1))
		await saveOdt(editing)
	})
})

describe("a run in a tracked formatting change, formatted again", () => {
	it.each([false, true])("saves with tracking %s, the change's marks around the formatting the run has", async tracking => {
		const editing = await editOdt(odtBytes({ automatic: BOLD, body: FORMATTED }))
		const at = first(editing)

		editing.opened.context.review.tracking = tracking
		editing.session.dispatch(editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, at + 5, at + 8)))

		expect(await editing.editor.execute({ type: "format.bold" })).toBe(true)

		const saved = (await saveOdt(editing)).bytes
		const xml = await content(saved)

		expect(officeText(xml)).toMatch(
			/<text:p>One <text:change-start text:change-id="([^"]+)"\/>two<text:change-end text:change-id="\1"\/> three<\/text:p>/u
		)
		expect(new Set(marks(xml))).toEqual(new Set(records(xml)))
		expect(xml).toContain("<text:format-change>")

		const reopened = await editOdt(saved)

		expect(reopened.locked).toBe(0)
		expect(reopened.session.state.doc.textContent).toBe("One two threeLast")
	})
})

describe("the meaning of a tracked change", () => {
	const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
	const meaningOf = (del: string): string => {
		const document = parseXml(
			new TextEncoder().encode(
				`<w:document ${W}><w:body><w:p><w:pPr><w:rPr>${del}</w:rPr></w:pPr><w:r><w:t>x</w:t></w:r></w:p></w:body></w:document>`
			)
		)
		const meaning = new Meaning({
			styles: undefined,
			numbering: undefined,
			footnotes: undefined,
			endnotes: undefined,
			comments: undefined,
			target: id => id,
			evenAndOdd: false,
			story: id => id,
			blank: () => true
		})
		const body = document.firstChildElement(document.documentElement())

		return meaning.paragraph(document, document.firstChildElement(body))
	}
	const base = meaningOf('<w:del w:id="1" w:author="Bob" w:date="2024-01-01T10:00:00"/>')

	it("leaves out its id, a zone designator and fractions of a second", () => {
		expect(meaningOf('<w:del w:id="9" w:author="Bob" w:date="2024-01-01T10:00:00.250Z"/>')).toBe(base)
	})

	it("holds its date and author", () => {
		expect(meaningOf('<w:del w:id="1" w:author="Bob" w:date="2024-01-02T10:00:00"/>')).not.toBe(base)
		expect(meaningOf('<w:del w:id="1" w:author="Bob"/>')).not.toBe(base)
		expect(meaningOf('<w:del w:id="1" w:author="Ann" w:date="2024-01-01T10:00:00"/>')).not.toBe(base)
	})
})

// What the editor records while changes are tracked and ODF has no form for is left out of the save, the edit itself
// staying (core/docx/review/heldChanges.ts): nothing of it holds the document's other edits back.
describe("edits made with changes tracked", () => {
	const HEADING = '<text:h text:outline-level="1">Head</text:h>'
	const cell = (text: string): string => `<table:table-cell office:value-type="string"><text:p>${text}</text:p></table:table-cell>`
	const BODY = `<text:p>hello</text:p><text:p>world</text:p><table:table table:name="T"><table:table-column table:number-columns-repeated="2"/>${["a", "b", "c"].map(row => `<table:table-row>${cell(`${row}1`)}${cell(`${row}2`)}</table:table-row>`).join("")}</table:table><text:p>after</text:p><text:p>end</text:p>`
	const open = async (body = BODY, bytes?: Uint8Array): Promise<OdtEditing> => {
		const editing = await editOdt(bytes ?? odtBytes({ body }))

		editing.opened.context.identity.author = "Ann"
		editing.opened.context.review.tracking = true

		return editing
	}
	// The position of `text`.
	const select = (editing: OdtEditing, from: number, to = from): void => {
		editing.session.dispatch(editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, from, to)))
	}
	const enter = (editing: OdtEditing, at: number): void => {
		select(editing, at)

		const tr = splitParagraph(editing.session.state, editing.session.formats)

		if (tr === null) throw new Error("no split")

		editing.session.dispatch(tr)
	}
	const texts = (editing: OdtEditing): string[] => {
		const out: string[] = []

		editing.session.state.doc.descendants(node => {
			if (node.isTextblock) out.push(node.textContent)

			return !node.isTextblock
		})

		return out
	}
	// The save opened again, nothing locked, as it reads, accepted and rejected.
	const saved = async (editing: OdtEditing): Promise<{ all: string[]; accepted: string[]; rejected: string[]; xml: string }> => {
		const { bytes } = await saveOdt(editing)
		const resolved = async (type: "review.acceptAll" | "review.rejectAll"): Promise<string[]> => {
			const back = await editOdt(bytes)

			await back.editor.execute({ type })

			return texts(back)
		}
		const back = await editOdt(bytes)

		expect(back.locked).toBe(0)

		return {
			all: texts(back),
			accepted: await resolved("review.acceptAll"),
			rejected: await resolved("review.rejectAll"),
			xml: officeText(await content(bytes))
		}
	}
	const TABLE = ["a1", "a2", "b1", "b2", "c1", "c2"]

	it.each([
		["in a paragraph", "hello", 2, ["he", "Newllo", "world", ...TABLE, "after", "end"]],
		["at its start", "hello", 0, ["", "Newhello", "world", ...TABLE, "after", "end"]],
		["at its end, before a table", "world", 5, ["hello", "world", "New", ...TABLE, "after", "end"]],
		["in a cell", "b1", 1, ["hello", "world", "a1", "a2", "b", "New1", "b2", "c1", "c2", "after", "end"]]
	] as const)("save: Enter %s, the text typed after it an insertion", async (_, text, offset, expected) => {
		const editing = await open()

		enter(editing, find(editing, text) + offset)
		editing.session.dispatch(editing.session.state.tr.insertText("New"))

		const { all, rejected, xml } = await saved(editing)

		expect(all).toEqual(expected)
		expect(rejected).toEqual(expected.map(line => line.replace("New", "")))
		expect(xml.match(/<text:change-start /gu)).toHaveLength(1)
	})

	it("save: Enter in a heading and in a list item", async () => {
		const editing = await open(`${HEADING}<text:p>item</text:p><text:p>end</text:p>`)

		select(editing, find(editing, "item"))
		expect(await editing.editor.execute({ type: "list.bullet" })).toBe(true)
		enter(editing, find(editing, "item") + 2)
		enter(editing, find(editing, "Head") + 2)

		const { all, xml } = await saved(editing)

		expect(all).toEqual(["He", "ad", "it", "em", "end"])
		expect(xml.match(/<text:list-item>/gu)).toHaveLength(2)
	})

	it("leaves nothing behind where Backspace takes an Enter back", async () => {
		const editing = await open()

		enter(editing, find(editing, "hello") + 2)

		const tr = joinBackward(editing.session.state, editing.session.formats)

		if (tr === null) throw new Error("no join")

		editing.session.dispatch(tr as Transaction)

		expect(records((await saved(editing)).xml)).toEqual([])
	})

	it.each<[string, DocxEditorCommand]>([
		["alignment", { type: "align.center" }],
		["a list", { type: "list.bullet" }],
		["spacing", { type: "paragraph.spacing", before: 400 }]
	])("save: %s of a paragraph", async (_, command) => {
		const editing = await open()

		select(editing, find(editing, "hello"))
		expect(await editing.editor.execute(command)).toBe(true)

		const format = (from: OdtEditing): unknown => {
			const { align, numId, spacing } = from.session.state.doc.child(0).attrs

			return [align, numId !== null, (spacing as { before?: number } | null)?.before]
		}
		const back = await editOdt((await saveOdt(editing)).bytes)

		expect(back.locked).toBe(0)
		expect(format(back)).toEqual(format(editing))
	})

	it.each<[string, DocxEditorCommand, RegExp]>([
		["shading", { type: "table.cell.shading", fill: "FF0000" }, /fo:background-color="#ff0000"/u],
		[
			"borders",
			{ type: "table.borders", preset: "all", border: { style: "single", size: 8, color: "FF0000" } },
			/fo:border[^=]*="[^"]*#ff0000"/u
		],
		["margins", { type: "table.cell.margins", margins: { top: 100, left: 100, bottom: 100, right: 100 } }, /fo:padding[^=]*="5pt"/u],
		["vertical alignment", { type: "table.cell.vAlign", align: "center" }, /style:vertical-align="middle"/u],
		["row height", { type: "table.row.height", twips: 800, rule: "atLeast" }, /style:min-row-height="40pt"/u],
		["header row", { type: "table.row.header" }, /<table:table-header-rows>/u]
	])("save: %s of a table", async (_, command, expected) => {
		const editing = await open()

		select(editing, find(editing, "a1"))
		expect(await editing.editor.execute(command)).toBe(true)

		const { bytes } = await saveOdt(editing)

		expect(await content(bytes)).toMatch(expected)
		expect((await editOdt(bytes)).locked).toBe(0)
	})

	it("save: a paragraph moved, as a deletion where it was and an insertion where it went", async () => {
		const editing = await open(`<text:p>One</text:p>${HEADING}<text:p>Two</text:p><text:p>Three</text:p>`)

		for (const text of ["One", "Three"]) {
			select(editing, find(editing, text))
			expect(await editing.editor.execute({ type: "paragraph.move", direction: text === "One" ? 1 : -1 })).toBe(true)
		}

		const { all, accepted, rejected } = await saved(editing)
		const shown = (lines: string[]): string[] => lines.filter(line => line !== "")

		expect(shown(all)).toEqual(["One", "Head", "One", "Three", "Two", "Three"])
		expect(shown(accepted)).toEqual(["Head", "One", "Three", "Two"])
		expect(shown(rejected)).toEqual(["One", "Head", "Two", "Three"])
	})

	it.each(["cut and pasted", "dragged"])("save: text %s", async how => {
		const editing = await open()
		const from = find(editing, "hello")
		const to = find(editing, "world") + 2
		const { state } = editing.session
		const slice = state.doc.slice(from, from + 3)

		if (how === "dragged") {
			editing.session.dispatch(
				state.tr
					.insert(to, slice.content)
					.delete(from, from + 3)
					.setMeta("uiEvent", "drop")
			)
		} else {
			editing.session.dispatch(state.tr.delete(from, from + 3).setMeta("uiEvent", "cut"))
			editing.session.dispatch(editing.session.state.tr.replace(to, to, slice).setMeta("uiEvent", "paste"))
		}

		const { accepted, rejected } = await saved(editing)

		expect(accepted.slice(0, 2)).toEqual(["lo", "wohelrld"])
		expect(rejected.slice(0, 2)).toEqual(["hello", "world"])
	})

	it.each([
		["from a paragraph into a table", "llo", "b2", ["he", "", "", "", "", "2", "c1", "c2", "after", "end"]],
		["over whole rows", "a2", "c2", ["hello", "world", "a1", "", "", "", "", "2", "after", "end"]]
	] as const)("save: a deletion %s", async (_, from, to, expected) => {
		for (const typed of ["", "Q"]) {
			const editing = await open()
			const start = find(editing, from)

			select(editing, start, find(editing, to) + (to === "b2" || to === "c2" ? 1 : 0))
			editing.session.dispatch(typed === "" ? editing.session.state.tr.deleteSelection() : editing.session.state.tr.insertText(typed))

			const { accepted, rejected } = await saved(editing)

			if (typed === "") expect(accepted.filter(line => line !== "")).toEqual(expected.filter(line => line !== ""))

			expect(accepted.join("")).toContain(typed)
			expect(rejected).toEqual(["hello", "world", ...TABLE, "after", "end"])
		}
	})

	it("save: a deletion from a paragraph into a heading, and one over what was deleted already", async () => {
		const editing = await open(`<text:p>One</text:p>${HEADING}<text:p>Two</text:p><text:p>Three</text:p><text:p>Four</text:p>`)

		for (const [from, to] of [
			["ne", "ead"],
			["hree", "our"],
			["wo", "ur"]
		] as const)
			editing.session.dispatch(editing.session.state.tr.delete(find(editing, from), find(editing, to)))

		const { accepted, rejected, xml } = await saved(editing)

		expect(accepted).toEqual(["O", "ead", "Tur"])
		expect(rejected).toEqual(["One", "Head", "Two", "Three", "Four"])
		expect(xml).toMatch(/<text:h [^>]*>/u)
	})

	it.each(["a paragraph with a tab moved", "a tab typed after Enter", "a tab typed inside a paragraph"])("save: %s", async how => {
		const editing = await open("<text:p>hel<text:tab/>lo</text:p><text:p>world</text:p><text:p>end</text:p>")

		if (how.endsWith("moved")) {
			select(editing, find(editing, "hel"))
			expect(await editing.editor.execute({ type: "paragraph.move", direction: 1 })).toBe(true)
		} else {
			if (how.endsWith("Enter")) enter(editing, find(editing, "world") + 5)
			else select(editing, find(editing, "world") + 5)

			editing.session.dispatch(editing.session.state.tr.insertText("1"))
			editing.session.dispatch(editing.session.state.tr.replaceSelectionWith(docxSchema.nodes.tab.create()))
			editing.session.dispatch(editing.session.state.tr.insertText("2"))
		}

		const { bytes } = await saveOdt(editing)
		const back = await editOdt(bytes)

		expect(back.locked).toBe(0)
		expect(await content(bytes)).toMatch(/<text:change-start [^>]*\/>(?:hel|1)<text:tab\/>(?:lo|2)<text:change-end /u)
		expect(await back.editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(back.session.state.doc.textContent).toBe("helloworldend")
	})

	// What takes no paragraph in and gives none away, with "one", "two" and "three" in it, or before "one".
	const INNER = "<text:p>one</text:p><text:p>two</text:p><text:p>three</text:p>"
	const BOX = (anchor: string): string =>
		`<draw:frame draw:name="F" text:anchor-type="${anchor}" svg:x="5cm" svg:y="5cm" svg:width="3cm" svg:height="1cm"><draw:text-box><text:p>framed</text:p></draw:text-box></draw:frame>`
	const APART: readonly (readonly [string, string, RegExp])[] = [
		[
			"a section",
			`<text:section text:name="S">${INNER}</text:section>`,
			/<text:section text:name="S">(?:<text:p.*?){3}<\/text:section>/u
		],
		[
			"a table of contents",
			`<text:table-of-content text:name="T"><text:table-of-content-source text:outline-level="2"><text:index-title-template/></text:table-of-content-source><text:index-body>${INNER}</text:index-body></text:table-of-content>`,
			/<text:table-of-content .*<text:index-body>(?:<text:p.*?){3}<\/text:index-body>/u
		],
		["a frame anchored to the page", `${BOX("page")}${INNER}`, /<draw:frame [^>]*text:anchor-type="page"/u]
	]

	describe.each(APART)("before, into and out of %s", (_, block, kept) => {
		const LINES = ["zero", "half", "one", "two", "three", "tail", "end"]
		const body = `<text:p>zero</text:p><text:p>half</text:p>${block}<text:p>tail</text:p><text:p>end</text:p>`
		const shown = (lines: string[]): string[] => lines.filter(line => line !== "")

		it.each(["half", "zero", "tail"])("save: paragraph %s moved", async text => {
			for (const direction of [-1, 1] as const) {
				const editing = await open(body)

				select(editing, find(editing, text))

				if (!(await editing.editor.execute({ type: "paragraph.move", direction }))) continue

				const { accepted, rejected, xml } = await saved(editing)
				const moved = LINES.filter(line => line !== text)

				moved.splice(LINES.indexOf(text) + direction, 0, text)
				expect(shown(accepted)).toEqual(moved)
				expect(shown(rejected)).toEqual(LINES)
				expect(xml).toMatch(kept)
			}
		})

		it.each([
			["half", "one"],
			["zero", "one"],
			["one", "two"],
			["three", "tail"],
			["half", "tail"]
		])("save: a deletion from %s to %s", async (from, to) => {
			const editing = await open(body)

			editing.session.dispatch(editing.session.state.tr.delete(find(editing, from) + 2, find(editing, to) + 2))

			const { all, rejected } = await saved(editing)

			expect(all).toEqual(LINES)
			expect(rejected).toEqual(LINES)
		})
	})

	const FIELDS = {
		"a sequence":
			'<text:sequence text:ref-name="refFigure0" text:name="Figure" text:formula="ooow:Figure+1" style:num-format="1">1</text:sequence>',
		"a page number": '<text:page-number text:select-page="current">1</text:page-number>',
		"a page count": "<text:page-count>1</text:page-count>",
		"a date": '<text:date text:date-value="2020-01-01">1</text:date>',
		"a reference": '<text:bookmark-ref text:reference-format="chapter" text:ref-name="mark">1</text:bookmark-ref>'
	}

	it.each(Object.entries(FIELDS))("save: %s deleted, typed over and moved with its paragraph", async (_, field) => {
		const lines = `<text:p>one</text:p><text:p>Fig ${field} end</text:p><text:p>three</text:p>`
		const mark = '<text:p><text:bookmark-start text:name="mark"/>zero<text:bookmark-end text:name="mark"/></text:p>'

		for (const place of [
			lines,
			`<table:table table:name="T"><table:table-column/><table:table-row><table:table-cell office:value-type="string">${lines}</table:table-cell></table:table-row></table:table>`
		])
			for (const how of ["deleted", "typed over", "moved"]) {
				const editing = await open(`${mark}${place}<text:p>last</text:p>`)
				const at = find(editing, "Fig ")
				const { tr } = editing.session.state

				if (how === "deleted") editing.session.dispatch(tr.delete(at + 2, at + 7))
				else if (how === "typed over") editing.session.dispatch(tr.insertText("New", at + 2, at + 7))
				else {
					select(editing, at)
					expect(await editing.editor.execute({ type: "paragraph.move", direction: 1 })).toBe(true)
				}

				const [records = "", text = ""] = (await content((await saveOdt(editing)).bytes)).split("</text:tracked-changes>")

				expect(records).toContain(field)
				// (A copy of a sequence has no name of its own to refer to.)
				expect(text.split(field.replace(/ text:ref-name="refFigure0"/u, ""))).toHaveLength(how === "moved" ? 2 : 1)
			}
	})

	it.each(Object.entries(FIELDS))("save: %s formatted with the text around it, and deleted or cleared then", async (_, field) => {
		const editing = await open(
			`<text:p><text:bookmark-start text:name="mark"/>zero<text:bookmark-end text:name="mark"/></text:p><text:p>Fig ${field} end</text:p>`
		)

		select(editing, find(editing, "Fig"), find(editing, " end") + 4)
		expect(await editing.editor.execute({ type: "format.bold" })).toBe(true)

		const { bytes } = await saveOdt(editing)
		const xml = await content(bytes)

		// One change of all of it.
		expect(xml.match(/<text:format-change>/gu)).toHaveLength(1)
		expect(xml).toMatch(/<text:p><text:change-start [^>]*\/><text:span [^>]*>Fig <text:.* end<\/text:span><text:change-end /u)

		for (const how of ["deleted", "cleared"]) {
			const back = await open("", bytes)

			expect(back.locked).toBe(0)
			select(back, find(back, "Fig") + 2, find(back, " end") + 2)

			if (how === "deleted") back.session.dispatch(back.session.state.tr.deleteSelection())
			else expect(await back.editor.execute({ type: "format.clearAll" })).toBe(true)

			await saveOdt(back)
		}
	})

	it.each([
		["a picture", "the body"],
		["a picture", "a header"],
		["a shape", "the body"],
		["a shape", "a header"]
	])("save: %s put into %s, recorded as inserted", async (what, place) => {
		const editing = await editOdt(
			odtBytes({
				body: "<text:p>alpha</text:p><text:p>end</text:p>",
				masters: '<style:master-page style:name="Standard"><style:header><text:p>alpha</text:p></style:header></style:master-page>'
			})
		)
		const enter = (of: OdtEditing): void => {
			if (place === "a header") enterStory(of, "header")
		}
		const drawings = (of: OdtEditing): number => {
			let count = 0

			enter(of)
			of.editor.state.doc.descendants(node => {
				if (node.type === docxSchema.nodes.drawing) count++
			})

			return count
		}

		editing.opened.context.review.tracking = true
		enter(editing)

		const { editor } = editing
		const media = editing.opened.context.media.add(PNG)

		if (media === undefined) throw new Error("no picture")

		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 3)))
		expect(
			await editor.execute(
				what === "a shape" ? { type: "shape.insert", preset: "rightArrow" } : { type: "image.insert", media, altText: "d" }
			)
		).toBe(true)

		const { bytes } = await saveOdt(editing)

		for (const type of ["review.acceptAll", "review.rejectAll"] as const) {
			const back = await editOdt(bytes)

			expect(back.locked).toBe(0)
			expect(drawings(back)).toBe(1)
			expect(await back.editor.execute({ type })).toBe(true)
			expect(drawings(back)).toBe(type === "review.acceptAll" ? 1 : 0)
			await saveOdt(back)
		}
	})

	it("reads a text box put in as inserted, not the text in it, and keeps its record", async () => {
		const change = `<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:insertion>${info("Bob")}</text:insertion></text:changed-region></text:tracked-changes>`
		const body = `${change}<text:p>a<text:change-start text:change-id="c1"/>${BOX("as-char")}<text:change-end text:change-id="c1"/>b</text:p>`
		const editing = await open(body)
		const xml = await documentXml({ body })

		expect(editing.locked).toBe(0)
		expect(xml).toMatch(/<w:ins [^>]*><w:r><w:drawing>.*framed.*<\/w:drawing><\/w:r><\/w:ins>/u)
		expect(xml.match(/<w:ins /gu)).toHaveLength(1)

		editing.session.dispatch(editing.session.state.tr.insertText("Q", find(editing, "b") + 1))
		expect(officeText(await content((await saveOdt(editing)).bytes))).toMatch(
			/<text:change-start [^>]*\/><draw:frame .*<\/draw:frame><text:change-end /u
		)
	})

	const CHANGE = (kind: "insertion" | "deletion", held = ""): string =>
		`<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:${kind}>${info("Bob")}${held}</text:${kind}></text:changed-region></text:tracked-changes>`
	// A file whose `place` holds `markup`.
	const holding = (place: string, markup: string): Uint8Array =>
		odtBytes({
			automatic: BOLD,
			extra: [{ name: "Pictures/a.png", data: PNG }],
			...(place === "body"
				? { body: `${markup}<text:p>end</text:p>` }
				: {
						body: "<text:p>body</text:p>",
						masters: `<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:${place}>${markup}<text:p>end</text:p></style:${place}></style:master-page>`
					})
		})
	const enterPlace = (editing: OdtEditing, place: string): void => {
		if (place !== "body") enterStory(editing, place)
	}
	const findIn = (editing: OdtEditing, text: string): number => {
		let found = -1

		editing.editor.state.doc.descendants((node, pos) => {
			if (found < 0 && node.isText && node.text?.includes(text) === true) found = pos + node.text.indexOf(text)
		})

		if (found < 0) throw new Error(`no ${text}`)

		return found
	}
	const partOf = (place: string, bytes: Uint8Array): Promise<string> =>
		zipPartText(bytes, place === "body" ? "content.xml" : "styles.xml")

	it.each(["body", "header", "footer"])(
		"save: a text box with a tracked insertion of its own deleted in the %s, that insertion kept",
		async place => {
			const box = BOX("as-char").replace(
				"framed",
				'fra<text:change-start text:change-id="c1"/>med<text:change-end text:change-id="c1"/>'
			)
			const editing = await open("", holding(place, `${CHANGE("insertion")}<text:p>one${box}two</text:p>`))

			expect(editing.locked).toBe(0)
			enterPlace(editing, place)
			editing.editor.dispatch(editing.editor.state.tr.delete(findIn(editing, "one"), findIn(editing, "two") + 3))

			const { bytes } = await saveOdt(editing)
			const xml = await partOf(place, bytes)

			expect(xml.match(/<text:changed-region [^>]*text:id="c1"/gu)).toHaveLength(1)
			expect(xml).toMatch(/<text:deletion>.*fra<text:change-start text:change-id="c1"\/>med.*<\/text:deletion>/u)
			await saveOdt(await open("", bytes))
		}
	)

	const PICTURE = (name: string, more = 'text:anchor-type="as-char"'): string =>
		`<draw:frame draw:name="${name}" ${more} svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.png"/></draw:frame>`

	it.each([
		["a picture", PICTURE("p")],
		["a picture beside its paragraph", PICTURE("p", 'text:anchor-type="paragraph" svg:x="1cm" svg:y="1cm"')],
		["a linked picture", `<draw:a xlink:type="simple" xlink:href="https://example.org/">${PICTURE("p")}</draw:a>`],
		["a shape", '<draw:rect draw:name="p" text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"/>'],
		["two pictures", PICTURE("p") + PICTURE("q")]
	])("save: %s another author inserted, deleted with the text around it, still editable and brought back", async (_, drawn) => {
		for (const how of ["deleted", "typed over"]) {
			const editing = await open(
				"",
				holding(
					"body",
					`${CHANGE("insertion")}<text:p>one two <text:change-start text:change-id="c1"/>${drawn}<text:change-end text:change-id="c1"/> three four</text:p>`
				)
			)
			const [before] = texts(editing)
			const { tr } = editing.session.state
			const [from, to] = [find(editing, "two"), find(editing, "three") + 5]

			editing.session.dispatch(how === "deleted" ? tr.delete(from, to) : tr.insertText("New", from, to))

			const { bytes } = await saveOdt(editing)
			const back = await open("", bytes)

			expect(back.locked).toBe(0)
			// What a later edit deletes again.
			back.session.dispatch(back.session.state.tr.delete(find(back, "one"), find(back, " four") + 3))
			await saveOdt(back)

			const rejected = await open("", bytes)

			expect(await rejected.editor.execute({ type: "review.rejectAll" })).toBe(true)
			expect(texts(rejected)[0]).toBe(before)
			await saveOdt(rejected)
		}
	})

	it("save: what a deletion holds of the file that the editor shows otherwise, as it was", async () => {
		const object =
			'<draw:frame draw:name="Chart" text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:object xlink:href="./Object 1"/></draw:frame>'
		const field = '<text:author-name text:fixed="true">Ann</text:author-name>'

		for (const held of [object, `gone ${object}`, `${field} gone`]) {
			const editing = await open(
				"",
				holding(
					"body",
					`${CHANGE("deletion", `<text:p>${held}</text:p>`)}<text:p>one <text:change text:change-id="c1"/> two</text:p>`
				)
			)

			expect(editing.locked).toBe(0)
			editing.session.dispatch(editing.session.state.tr.insertText("Q", find(editing, "one") + 1))
			expect(await content((await saveOdt(editing)).bytes)).toContain(`<text:p>${held}</text:p></text:deletion>`)
		}
	})

	it("stays locked where a deletion holds nothing the editor shows", async () => {
		for (const held of [
			'<draw:g draw:name="g" text:anchor-type="as-char"/>',
			'<draw:control text:anchor-type="as-char" draw:control="c"/>'
		]) {
			const editing = await open(
				"",
				holding(
					"body",
					`${CHANGE("deletion", `<text:p>${held}</text:p>`)}<text:p>one <text:change text:change-id="c1"/> two</text:p>`
				)
			)

			expect(editing.locked).toBe(1)
			editing.session.dispatch(editing.session.state.tr.insertText("Q", find(editing, "end") + 1))
			expect(await content((await saveOdt(editing)).bytes)).toContain(held)
		}
	})

	describe("in a header or footer that holds a deletion", () => {
		const SHAPE = '<draw:rect draw:name="d" text:anchor-type="as-char" svg:width="2cm" svg:height="1cm"/>'
		const AUTHOR = "<text:author-name>Ann</text:author-name>"
		const DATE = '<text:date text:date-value="2020-01-01" text:fixed="true">1.1.20</text:date>'

		it.each(
			["header", "footer"].flatMap(place => [
				[place, "a picture", "a shape", PICTURE("p"), SHAPE],
				[place, "a picture", "a text box", PICTURE("p"), BOX("as-char")],
				[place, "a shape", "a picture", SHAPE, PICTURE("p")],
				[place, "an author", "a date", AUTHOR, DATE],
				[place, "a date", "an author", DATE, AUTHOR]
			])
		)("save, and again: a %s with %s, %s deleted after it", async (place = "", _kept, _deleted, kept = "", deleted = "") => {
			const editing = await open("", holding(place, `<text:p>x${kept}y</text:p><text:p>one${deleted}two</text:p>`))

			enterPlace(editing, place)
			editing.editor.dispatch(editing.editor.state.tr.delete(findIn(editing, "one"), findIn(editing, "two") + 3))

			let { bytes } = await saveOdt(editing)

			for (const tracking of [true, false]) {
				const back = await open("", bytes)

				back.opened.context.review.tracking = tracking
				enterPlace(back, place)
				back.editor.dispatch(back.editor.state.tr.insertText("Q", findIn(back, "end") + 3))
				;({ bytes } = await saveOdt(back))

				const xml = await partOf(place, bytes)
				const [records = "", text = ""] = xml.slice(xml.indexOf("<text:deletion>")).split("</text:tracked-changes>")

				expect(records).toContain(deleted)
				expect(text).toContain(kept)
			}
		})
	})

	it("save: a deleted shape with text brought back beside one that looks the same", async () => {
		const shape = (name: string): string =>
			`<draw:rect draw:name="${name}" text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><text:p>${name}</text:p></draw:rect>`
		const change = `<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:deletion>${info("Bob")}<text:p>gone ${shape("one")}</text:p></text:deletion></text:changed-region></text:tracked-changes>`
		const editing = await open(`${change}<text:p>a<text:change text:change-id="c1"/>b</text:p><text:p>x${shape("two")}y</text:p>`)

		editing.opened.context.review.tracking = false
		expect(await editing.editor.execute({ type: "review.rejectAll" })).toBe(true)
		editing.session.dispatch(editing.session.state.tr.insertText("Q", find(editing, "y")))

		const xml = officeText(await content((await saveOdt(editing)).bytes))

		expect(xml).toMatch(/<text:p>agone <draw:[^>]*><text:p>one<\/text:p>.*b<\/text:p>/u)
		expect(xml).toMatch(/<text:p>x<draw:rect .*two<\/text:p>.*Qy<\/text:p>/u)
	})

	it("save: text deleted beside a comment in a formatting change, nothing recorded around the comment", async () => {
		const comment = (name: string): string =>
			`<office:annotation office:name="${name}"><dc:creator>Bob</dc:creator><dc:date>2020-01-01T00:00:00</dc:date><text:p>note</text:p></office:annotation>`
		const editing = await editOdt(
			odtBytes({
				automatic: BOLD,
				body: `<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:format-change>${info("Bob")}</text:format-change></text:changed-region></text:tracked-changes><text:p>One <text:change-start text:change-id="c1"/>two${comment("n")}three<office:annotation-end office:name="n"/>four<text:change-end text:change-id="c1"/> five</text:p>`
			})
		)
		const at = find(editing, "two")

		expect(editing.locked).toBe(0)
		editing.opened.context.review.tracking = true
		editing.session.dispatch(editing.session.state.tr.delete(at + 1, find(editing, "four") + 2))

		const { bytes } = await saveOdt(editing)

		expect(await content(bytes)).not.toMatch(/<text:change-start [^>]*\/><text:change-end /u)
		expect((await editOdt(bytes)).locked).toBe(0)
	})

	it.each(["header", "footer"])("save: the last paragraph of a %s moved up", async kind => {
		const lines = "<text:p>first</text:p><text:p>second</text:p>"
		const editing = await editOdt(
			odtBytes({
				stylesAutomatic:
					'<style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/><style:header-style><style:header-footer-properties fo:min-height="0cm" fo:margin-bottom="0.5cm"/></style:header-style><style:footer-style><style:header-footer-properties fo:min-height="0cm" fo:margin-top="0.5cm"/></style:footer-style></style:page-layout>',
				masters: `<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header>${lines}</style:header><style:footer>${lines}</style:footer></style:master-page>`,
				body: "<text:p>body</text:p>"
			})
		)
		const { editor } = editing

		editing.opened.context.review.tracking = true
		enterStory(editing, kind)

		let at = -1

		editor.state.doc.descendants((node, pos) => {
			if (node.isText && node.text === "second") at = pos
		})
		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)))
		expect(await editor.execute({ type: "paragraph.move", direction: -1 })).toBe(true)

		const back = await editOdt((await saveOdt(editing)).bytes)

		enterStory(back, kind)
		expect(await back.editor.execute({ type: "review.acceptAll" })).toBe(true)
		enterStory(back, kind)

		const shown: string[] = []

		back.editor.state.doc.forEach(node => shown.push(node.textContent))
		expect(shown.filter(text => text !== "")).toEqual(["second", "first"])
	})

	it("save: a paragraph's mark deleted elsewhere still, beside one before a section", async () => {
		const editing = await open(
			`<text:p>One</text:p><text:p>Two</text:p><text:p>half</text:p><text:section text:name="S">${INNER}</text:section>`
		)

		editing.session.dispatch(editing.session.state.tr.delete(find(editing, "half") + 2, find(editing, "one") + 2))
		editing.session.dispatch(editing.session.state.tr.delete(find(editing, "One") + 1, find(editing, "Two") + 1))

		expect((await saved(editing)).accepted).toEqual(["Owo", "ha", "e", "two", "three"])
	})

	it("save: a paragraph moved before one that is locked", async () => {
		const across = `<text:tracked-changes><text:changed-region xml:id="c1" text:id="c1"><text:insertion>${info("Bob")}</text:insertion></text:changed-region></text:tracked-changes>`
		const editing = await open(
			`${across}<text:p>zero</text:p><text:p>half</text:p><text:p>in<text:change-start text:change-id="c1"/>to</text:p><text:p>on<text:change-end text:change-id="c1"/></text:p>`
		)

		select(editing, find(editing, "half"))
		expect(await editing.editor.execute({ type: "paragraph.move", direction: -1 })).toBe(true)

		const { bytes } = await saveOdt(editing)

		expect(officeText(await content(bytes))).toContain('<text:p>in<text:change-start text:change-id="c1"/>to</text:p>')
		expect((await editOdt(bytes)).locked).toBe(editing.locked)
	})

	it("save: a paragraph moved before one with a drop cap", async () => {
		const editing = await editOdt(
			odtBytes({
				automatic:
					'<style:style style:name="Cap" style:family="paragraph"><style:paragraph-properties><style:drop-cap style:lines="2" style:length="1"/></style:paragraph-properties></style:style>',
				body: '<text:p>zero</text:p><text:p>half</text:p><text:p text:style-name="Cap">Drop</text:p>'
			})
		)

		editing.opened.context.review.tracking = true
		select(editing, find(editing, "half"))
		expect(await editing.editor.execute({ type: "paragraph.move", direction: -1 })).toBe(true)

		const { accepted, xml } = await saved(editing)

		expect(accepted).toEqual(["half", "zero", "", "D", "rop"])
		expect(xml).toContain('<text:p text:style-name="Cap">Drop</text:p>')
	})

	it("save: a text box deleted, its own text no deletion", async () => {
		const editing = await open(`<text:p>a${BOX("paragraph")}b</text:p><text:p>end</text:p>`)
		const { state } = editing.session

		editing.session.dispatch(state.tr.delete(1, state.doc.child(0).content.size + 1))

		const { bytes } = await saveOdt(editing)
		const back = await editOdt(bytes)

		expect(back.locked).toBe(0)
		expect(await back.editor.execute({ type: "review.rejectAll" })).toBe(true)
		expect(officeText(await content((await saveOdt(back)).bytes))).toMatch(
			/^.*<text:p>a<draw:frame .*<text:p>framed<\/text:p>.*b<\/text:p>/u
		)
	})

	it("save: another author's insertion deleted, as the deletion alone", async () => {
		const inserted = await open()

		inserted.session.dispatch(inserted.session.state.tr.insertText("new ", find(inserted, "hello") + 2))

		const editing = await open("", (await saveOdt(inserted)).bytes)

		editing.opened.context.identity.author = "Bob"

		const at = find(editing, "new ")

		editing.session.dispatch(editing.session.state.tr.delete(at + 1, at + 3))

		const { accepted, all } = await saved(editing)

		expect(all[0]).toBe("henew llo")
		expect(accepted[0]).toBe("hen llo")
	})

	it("save: formatted text deleted", async () => {
		const editing = await open()
		const at = find(editing, "hello")

		select(editing, at, at + 5)
		expect(await editing.editor.execute({ type: "format.bold" })).toBe(true)
		editing.session.dispatch(editing.session.state.tr.deleteSelection())

		const { accepted, rejected } = await saved(editing)

		expect(accepted[0]).toBe("")
		expect(rejected[0]).toBe("hello")
	})

	it("keep their records in the document's conversion to DOCX", async () => {
		const editing = await open()

		enter(editing, find(editing, "hello") + 2)
		select(editing, find(editing, "world"))
		expect(await editing.editor.execute({ type: "align.center" })).toBe(true)

		const edits = await odtEditsOf(editing)
		const before = decodeUtf8(edits.parts.get("word/document.xml") ?? new Uint8Array())

		await saveOdt(editing)

		expect(decodeUtf8(edits.parts.get("word/document.xml") ?? new Uint8Array())).toBe(before)
		expect(before).toContain("<w:pPrChange ")
		expect(before).toMatch(/<w:rPr><w:ins [^>]*\/>/u)
	})
})

describe("the tracked changes of an ODT file, with an edit elsewhere", () => {
	const region = (id: string, kind: "deletion" | "insertion", held = ""): string =>
		`<text:changed-region xml:id="${id}" text:id="${id}"><text:${kind}><office:change-info><dc:creator>Ann</dc:creator><dc:date>2020-01-01T00:00:00</dc:date></office:change-info>${held}</text:${kind}></text:changed-region>`
	const GONE = region("c1", "deletion", "<text:p>gone</text:p>")
	const CHANGE = '<text:change text:change-id="c1"/>'
	const table = (...cells: string[]): string =>
		`<table:table table:name="T"><table:table-column table:number-columns-repeated="${cells.length}"/><table:table-row>${cells.map(cell => `<table:table-cell office:value-type="string">${cell}</table:table-cell>`).join("")}</table:table-row></table:table>`
	const HEADING = '<text:h text:outline-level="1">Head</text:h>'
	const TWO =
		region("c2", "deletion", "<text:p>g1</text:p>") +
		region("c3", "deletion", "<text:p>g2</text:p><text:p/>") +
		region("c4", "insertion")
	const BESIDE = '<text:p>a<text:change text:change-id="c2"/><text:change text:change-id="c3"/>rest</text:p>'
	const LOCKED = '<text:p>in<text:change-start text:change-id="c4"/></text:p><text:p><text:change-end text:change-id="c4"/>out</text:p>'

	it.each([
		["a deletion before a heading", GONE, `${CHANGE}${HEADING}`],
		["a deletion before a table", GONE, `${CHANGE}${table("<text:p>cell</text:p>")}`],
		["a deletion at the end of a cell", GONE, table(`<text:p>cell</text:p>${CHANGE}`)],
		[
			"a deletion before a table in a section",
			GONE,
			`<text:section text:name="S"><text:p>s</text:p>${CHANGE}${table("<text:p>cell</text:p>")}</text:section>`
		],
		[
			"a deletion of a paragraph and a heading before a table",
			region("c1", "deletion", '<text:p>gone</text:p><text:h text:outline-level="1">too</text:h>'),
			`${CHANGE}${table("<text:p>cell</text:p>")}`
		],
		["two deletions of one time side by side, in a table beside a locked cell", TWO, table(LOCKED, BESIDE)],
		["two deletions of one time side by side, in a section", TWO, `<text:section text:name="S">${LOCKED}${BESIDE}</text:section>`]
	])("stay as they are: %s", async (_, regions, body) => {
		const changes = `<text:tracked-changes>${regions}</text:tracked-changes>`
		const source = odtBytes({ body: `${changes}<text:p>first</text:p>${body}<text:p>last</text:p>` })

		for (const text of ["first", "last"]) {
			const editing = await editOdt(source)

			editing.session.dispatch(editing.session.state.tr.insertText("X", find(editing, text) + 1))

			const expected = `${changes}<text:p>first</text:p>${body}<text:p>last</text:p>`.replace(
				`>${text}<`,
				`>${text[0] ?? ""}X${text.slice(1)}<`
			)

			expect(await content((await saveOdt(editing)).bytes)).toContain(expected)
		}
	})

	it("stay as they are: a deletion at the end of the body", async () => {
		const editing = await editOdt(
			odtBytes({ body: `<text:tracked-changes>${GONE}</text:tracked-changes><text:p>first</text:p><text:p>last</text:p>${CHANGE}` })
		)

		editing.session.dispatch(editing.session.state.tr.insertText("X", find(editing, "last") + 1))

		expect(await content((await saveOdt(editing)).bytes)).toContain(
			`${GONE}</text:tracked-changes><text:p>first</text:p><text:p>lXast</text:p>${CHANGE}</office:text>`
		)
	})
})

describe("tracked deletions that each mark another one twice", () => {
	// Deletion `k` marks the one before it twice: read where they are marked, they double with every level.
	const nested = (levels: number, innermost: string): string =>
		Array.from({ length: levels }, (_, k) => {
			const mark = `<text:change text:change-id="c${String(k - 1)}"/>`

			return `<text:changed-region xml:id="c${String(k)}" text:id="c${String(k)}"><text:deletion><office:change-info><dc:creator>Bob</dc:creator><dc:date>2020-01-01T00:00:00</dc:date></office:change-info><text:p>${k === 0 ? innermost : mark + mark}</text:p></text:deletion></text:changed-region>`
		}).join("")
	const text = (levels: number, innermost: string): string =>
		`<text:tracked-changes>${nested(levels, innermost)}</text:tracked-changes><text:p>hello<text:change text:change-id="c${String(levels - 1)}"/> there</text:p>`

	it.each([
		["nothing in them", "", [3, 40]],
		["a field in the innermost", '<text:page-number text:select-page="next">2</text:page-number>', [3, 9]]
	] as const)("open and save in the text and in a header: %s", { timeout: 30_000 }, async (_, innermost, depths) => {
		for (const levels of depths) {
			const inBody = await editOdt(odtBytes({ body: `${text(levels, innermost)}<text:p>tail</text:p>` }))

			inBody.session.dispatch(inBody.session.state.tr.insertText("Q", find(inBody, "tail") + 1))
			expect(await content((await saveOdt(inBody)).bytes)).toContain("tQail")

			const inHeader = await editOdt(
				odtBytes({
					body: "<text:p>body</text:p>",
					masters: `<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header>${text(levels, innermost)}<text:p>end</text:p></style:header></style:master-page>`
				})
			)

			enterStory(inHeader, "header")

			const { editor } = inHeader
			let end = -1

			editor.state.doc.descendants((node, pos) => {
				if (node.isText && node.text?.includes("end") === true) end = pos
			})
			editor.dispatch(editor.state.tr.insertText("Q", end + 1))
			expect(await zipPartText((await saveOdt(inHeader)).bytes, "styles.xml")).toContain("eQnd")
		}
	})
})
