import { describe, expect, it } from "vitest"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { TextSelection } from "prosemirror-state"
import { decodeUtf8, parseXml } from "../core/xml/index"
import { Meaning } from "../core/odt/write/meaning"
import { odtBytes } from "./odtFixtures"
import { editOdt, paragraphAt, saveOdt, type OdtEditing } from "./odtWriteFixtures"
import { paragraphs } from "./rtfWriteFixtures"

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
