import { TextSelection } from "prosemirror-state"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ZipArchive, bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { parseFieldCode } from "../core/docx/fields/code"
import { splitParagraph } from "../core/docx/paged/index"
import { translateOdt } from "../core/odt/index"
import { StyleMapper } from "../core/odt/styles"
import { documentXml, odtBytes, partText, translated } from "./odtFixtures"
import { editOdt, enterStory, paragraphAt, saveOdt, zipPartText } from "./odtWriteFixtures"
import { PNG } from "./rtfWriteFixtures"

// Cross-references, dates, comment ranges, tracked paragraph changes, conditional sections and tab origins as
// LibreOffice shows them, and as Word reads their WordprocessingML.

function instructions(xml: string): string[] {
	return [...xml.matchAll(/<w:fldSimple w:instr="([^"]*)"/gu)].map(match =>
		(match[1] ?? "").replaceAll("&quot;", '"').replaceAll("&amp;", "&")
	)
}

const CHANGES =
	'<text:tracked-changes><text:changed-region text:id="i1"><text:insertion><office:change-info><dc:creator>Ann</dc:creator><dc:date>2024-01-01T00:00:00</dc:date></office:change-info></text:insertion></text:changed-region>' +
	'<text:changed-region text:id="d1"><text:deletion><office:change-info><dc:creator>Bob</dc:creator><dc:date>2024-01-02T00:00:00</dc:date></office:change-info><text:p>gone</text:p></text:deletion></text:changed-region></text:tracked-changes>'

describe("ODT cross-references", () => {
	it("names the bookmark as the bookmark itself is named, quoted where it has a space", async () => {
		const xml = await documentXml({
			body: '<text:p><text:bookmark text:name="Bookmark 1"/>x <text:bookmark-ref text:reference-format="text" text:ref-name="Bookmark 1">x</text:bookmark-ref> <text:bookmark-ref text:ref-name="plain">p</text:bookmark-ref></text:p>'
		})
		const name = /<w:bookmarkStart w:id="\d+" w:name="([^"]*)"/u.exec(xml)?.[1]
		const [quoted, plain] = instructions(xml)

		expect(name).toBe("Bookmark 1")
		expect(quoted).toBe(' REF "Bookmark 1" \\h ')
		expect(parseFieldCode(quoted ?? "").args).toEqual(["Bookmark 1"])
		expect(plain).toBe(" REF plain \\h ")
	})

	it("writes what text:reference-format shows: a page number, above or below, list numbers", async () => {
		const reference = (format: string): string =>
			`<text:bookmark-ref text:reference-format="${format}" text:ref-name="b">r</text:bookmark-ref>`
		const translation = await translated({
			body: `<text:p><text:bookmark text:name="b"/>${["page", "direction", "number", "number-no-superior", "number-all-superior", "chapter"].map(reference).join("")}</text:p>`
		})
		const xml = partText(translation, "word/document.xml")

		expect(instructions(xml)).toEqual([
			" PAGEREF b \\h ",
			" REF b \\p \\h ",
			" REF b \\r \\h ",
			" REF b \\n \\h ",
			" REF b \\w \\h ",
			" REF b \\h "
		])
		// A chapter has no field: its result stays.
		expect(xml).toMatch(/<w:fldSimple w:instr=" REF b \\h " w:fldLock="1">/u)
		expect(xml.match(/w:fldLock/gu)).toHaveLength(1)
		expect(translation.lossy.get("fieldAsText")).toBe(1)
	})

	it("locks references to a sequence or a note, which name no bookmark", async () => {
		const translation = await translated({
			body: '<text:p><text:sequence text:name="Figure" text:ref-name="refFigure0">1</text:sequence> <text:sequence-ref text:reference-format="value" text:ref-name="refFigure0">1</text:sequence-ref> <text:note-ref text:note-class="footnote" text:reference-format="text" text:ref-name="ftn0">1</text:note-ref></text:p>'
		})
		const xml = partText(translation, "word/document.xml")

		expect(xml).toContain('<w:fldSimple w:instr=" REF refFigure0 \\h " w:fldLock="1">')
		expect(xml).toContain('<w:fldSimple w:instr=" NOTEREF ftn0 \\h " w:fldLock="1">')
	})
})

describe("ODT dates and times", () => {
	it("shows a date that is not fixed as DATE in its data style's form, a fixed one as saved", async () => {
		const xml = await documentXml({
			automatic:
				'<number:date-style xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" style:name="N1"><number:day/><number:text>. </number:text><number:month number:textual="true" number:style="long"/><number:text> </number:text><number:year number:style="long"/></number:date-style>' +
				'<number:time-style xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" style:name="N2"><number:hours/><number:text>:</number:text><number:minutes number:style="long"/><number:text> </number:text><number:am-pm/></number:time-style>',
			body: '<text:p><text:date style:data-style-name="N1" text:date-value="2026-10-23">23. October 2026</text:date>|<text:time style:data-style-name="N2">3:04 PM</text:time>|<text:date text:fixed="true">fixed</text:date>|<text:date text:date-adjust="P1D">tomorrow</text:date>|<text:date>plain</text:date></text:p>'
		})

		expect(instructions(xml)).toEqual([
			' DATE \\@ "d. MMMM yyyy" ',
			' TIME \\@ "h:mm AM/PM" ',
			" DOCPROPERTY text_date ",
			" DOCPROPERTY text_date ",
			" DATE "
		])
	})

	it("saves a date an update changed as the source's element with the new result", async () => {
		const bytes = odtBytes({
			automatic:
				'<number:date-style xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" style:name="N1"><number:year number:style="long"/></number:date-style>',
			body: '<text:p>Year <text:date style:data-style-name="N1" text:date-value="1999-01-01">1999</text:date></text:p>'
		})
		const editing = await editOdt(bytes)

		await editing.editor.execute({ type: "field.updateAll" })

		const archive = await ZipArchive.open(bytesSource((await saveOdt(editing)).bytes))
		const entry = archive.get("content.xml")

		if (entry === undefined) throw new Error("no content.xml")

		const content = decodeUtf8(await archive.read(entry))

		expect(content).toContain(
			`<text:date style:data-style-name="N1" text:date-value="1999-01-01">${new Date().getFullYear()}</text:date>`
		)
	})
})

describe("ODT comment ranges", () => {
	it("ends a range at its office:annotation-end in a later paragraph", async () => {
		const xml = await documentXml({
			body: '<text:p>one<office:annotation office:name="n"><dc:creator>A</dc:creator><text:p>c</text:p></office:annotation>a</text:p><text:p>two<office:annotation-end office:name="n"/>after</text:p>'
		})
		const second = xml.slice(xml.indexOf(">two<"))

		expect(xml.slice(0, xml.indexOf(">two<"))).not.toContain("commentRangeEnd")
		expect(second).toMatch(/two<\/w:t><\/w:r><w:commentRangeEnd w:id="0"\/><w:r><w:commentReference w:id="0"\/><\/w:r>.*after/u)
	})

	it("ends a range at the end of its story where its end is in another", async () => {
		const xml = await documentXml({
			body:
				'<table:table><table:table-column/><table:table-row><table:table-cell><text:p>a<office:annotation office:name="cell"><text:p>c</text:p></office:annotation>b</text:p><text:p>c2</text:p></table:table-cell></table:table-row></table:table>' +
				'<text:p>x<office:annotation-end office:name="cell"/>y</text:p>'
		})

		expect(xml).toMatch(/c2<\/w:t><\/w:r><w:commentRangeEnd w:id="0"\/>.*<\/w:tc>/u)
	})

	it("reads a named comment with no end as a point, as LibreOffice writes one", async () => {
		const xml = await documentXml({
			body:
				'<table:table><table:table-column/><table:table-row><table:table-cell><text:p>a<office:annotation office:name="cell"><text:p>c</text:p></office:annotation>b</text:p><text:p>c2</text:p></table:table-cell></table:table-row></table:table>' +
				'<text:p>x<office:annotation office:name="body"><text:p>d</text:p></office:annotation>y</text:p><text:p>last</text:p>'
		})

		expect(xml).toMatch(/>a<\/w:t><\/w:r><w:commentRangeStart w:id="0"\/><w:commentRangeEnd w:id="0"\/>/u)
		expect(xml).toMatch(/>x<\/w:t><\/w:r><w:commentRangeStart w:id="1"\/><w:commentRangeEnd w:id="1"\/>/u)
	})
})

describe("ODT tracked paragraph changes", () => {
	it("marks the paragraph marks an insertion runs over as inserted, each revision with its own id", async () => {
		const xml = await documentXml({
			body: `${CHANGES}<text:p>a<text:change-start text:change-id="i1"/>b</text:p><text:p>c<text:change-end text:change-id="i1"/>d</text:p>`
		})
		const [first, second] = xml.match(/<w:p>.*?<\/w:p>/gu) ?? []
		const ids = [...xml.matchAll(/<w:ins w:id="(\d+)"/gu)].map(match => match[1])

		expect(first).toMatch(/<w:pPr>(?:(?!<\/w:pPr>).)*<w:rPr><w:ins w:id="\d+" w:author="Ann" w:date="2024-01-01T00:00:00"\/>/u)
		expect(second).not.toMatch(/<w:rPr><w:ins /u)
		expect(ids).toHaveLength(3)
		expect(new Set(ids).size).toBe(3)
	})

	it("shows a paragraph deleted between blocks as a deleted paragraph", async () => {
		const translation = await translated({
			body: `${CHANGES}<text:p>before</text:p><text:change text:change-id="d1"/><text:p>after</text:p>`
		})
		const xml = partText(translation, "word/document.xml")

		expect(xml).toMatch(
			/<w:p><w:pPr><w:rPr><w:del w:id="\d+" w:author="Bob" w:date="2024-01-02T00:00:00"\/><\/w:rPr><\/w:pPr><w:del w:id="\d+" w:author="Bob" w:date="2024-01-02T00:00:00"><w:r><w:delText xml:space="preserve">gone<\/w:delText><\/w:r><\/w:del><\/w:p>/u
		)
		expect(translation.lossy.has("trackedChange")).toBe(false)
	})

	it("shows a formatting change as a w:rPrChange holding the formatting the runs have", async () => {
		const translation = await translated({
			automatic: '<style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>',
			body: '<text:tracked-changes><text:changed-region text:id="f1"><text:format-change><office:change-info><dc:creator>Ann</dc:creator><dc:date>2024-01-03T00:00:00</dc:date></office:change-info></text:format-change></text:changed-region></text:tracked-changes><text:p>One <text:change-start text:change-id="f1"/><text:span text:style-name="T1">two</text:span><text:change-end text:change-id="f1"/> three</text:p>'
		})
		const xml = partText(translation, "word/document.xml")

		expect(xml).toMatch(
			/<w:r><w:rPr>(<w:b\/>(?:<w:bCs\/>)?)<w:rPrChange w:id="\d+" w:author="Ann" w:date="2024-01-03T00:00:00"><w:rPr>\1<\/w:rPr><\/w:rPrChange><\/w:rPr><w:t xml:space="preserve">two<\/w:t><\/w:r>/u
		)
		expect(xml.match(/<w:rPrChange /gu)).toHaveLength(1)
		expect(translation.lossy.has("trackedChange")).toBe(false)
	})

	it("ends the paragraph at each paragraph mark a deletion took, the deleted paragraphs with their styles", async () => {
		const translation = await translated({
			automatic:
				'<style:style style:name="P9" style:family="paragraph"><style:paragraph-properties fo:text-align="center"/></style:style>',
			body: '<text:tracked-changes><text:changed-region text:id="d2"><text:deletion><office:change-info><dc:creator>Bob</dc:creator><dc:date>2024-01-02T00:00:00</dc:date></office:change-info><text:p>world</text:p><text:p text:style-name="P9">middle</text:p><text:p text:style-name="P9">Foo</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>Hello <text:change text:change-id="d2"/>bar</text:p>'
		})
		const xml = partText(translation, "word/document.xml")
		const blocks = xml.match(/<w:p>.*?<\/w:p>/gu) ?? []
		const deletedMark = /<w:pPr>(?:(?!<\/w:pPr>).)*<w:rPr><w:del w:id="\d+" w:author="Bob" w:date="2024-01-02T00:00:00"\/>/u

		expect(blocks).toHaveLength(3)
		expect(blocks[0]).toMatch(deletedMark)
		expect(blocks[0]).toMatch(
			/Hello <\/w:t><\/w:r><w:del [^>]*><w:r><w:delText xml:space="preserve">world<\/w:delText><\/w:r><\/w:del><\/w:p>$/u
		)
		expect(blocks[1]).toMatch(deletedMark)
		expect(blocks[1]).toMatch(/<w:jc w:val="center"\/>.*<w:delText xml:space="preserve">middle<\/w:delText>/u)
		expect(blocks[2]).not.toMatch(/<w:rPr><w:del /u)
		expect(blocks[2]).toMatch(
			/<w:jc w:val="center"\/>.*<w:delText xml:space="preserve">Foo<\/w:delText><\/w:r><\/w:del><w:r><w:t xml:space="preserve">bar<\/w:t>/u
		)
		expect(translation.lossy.has("trackedChange")).toBe(false)
	})

	it("shows each paragraph of a deletion between blocks deleted", async () => {
		const translation = await translated({
			body: '<text:tracked-changes><text:changed-region text:id="d3"><text:deletion><office:change-info><dc:creator>Bob</dc:creator><dc:date>2024-01-02T00:00:00</dc:date></office:change-info><text:p>gone one</text:p><text:p>gone two</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>before</text:p><text:change text:change-id="d3"/><text:p>after</text:p>'
		})
		const xml = partText(translation, "word/document.xml")

		expect(xml.match(/<w:p><w:pPr>(?:(?!<\/w:pPr>).)*<w:rPr><w:del /gu)).toHaveLength(2)
		expect(xml).toContain('<w:delText xml:space="preserve">gone one</w:delText>')
		expect(xml).toContain('<w:delText xml:space="preserve">gone two</w:delText>')
		expect(translation.lossy.has("trackedChange")).toBe(false)
	})

	it("keeps a deletion's state out of the text of a note it deleted", async () => {
		const translation = await translated({
			body: '<text:tracked-changes><text:changed-region text:id="d4"><text:deletion><office:change-info><dc:creator>Bob</dc:creator><dc:date>2024-01-02T00:00:00</dc:date></office:change-info><text:p>o<text:note text:id="n1" text:note-class="footnote"><text:note-citation/><text:note-body><text:p>def</text:p></text:note-body></text:note>x</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>Hello <text:change text:change-id="d4"/>bar</text:p>'
		})
		const notes = partText(translation, "word/footnotes.xml")

		expect(notes).toContain("def</w:t>")
		expect(notes).not.toContain("<w:delText")
	})
})

describe("ODT tracked deletions as LibreOffice records them", () => {
	const info = (author: string): string =>
		`<office:change-info><dc:creator>${author}</dc:creator><dc:date>2024-01-02T00:00:00</dc:date></office:change-info>`
	const changes = (inner: string): string =>
		`<text:tracked-changes><text:changed-region text:id="d1">${inner}</text:changed-region></text:tracked-changes>`
	const deletion = (held: string): string => `<text:deletion>${info("Bob")}${held}</text:deletion>`
	const inserted = `<text:insertion>${info("Ann")}</text:insertion>`
	const MARK = '<text:change text:change-id="d1"/>'
	const LIST =
		'<text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/></text:list-style>'
	const item = (inner: string): string => `<text:list-item>${inner}</text:list-item>`
	const listOf = (...items: string[]): string => `<text:list text:style-name="L1">${items.map(item).join("")}</text:list>`
	// Each paragraph of the body: "#" when numbered, its text, deleted text in braces, and "¶" for a deleted mark.
	const shown = (xml: string): string[] =>
		(xml.match(/<w:p>.*?<\/w:p>|<w:p\/>/gu) ?? []).map(paragraph => {
			const mark = /<w:rPr><w:del [^>]*w:author="Bob"/u.test(/<w:pPr>.*?<\/w:pPr>/u.exec(paragraph)?.[0] ?? "")
			const runs = [...paragraph.matchAll(/<w:(t|delText)[^>]*>([^<]*)</gu)].map(run =>
				run[1] === "t" ? run[2] : `{${run[2] ?? ""}}`
			)

			return `${paragraph.includes("<w:numPr>") ? "#" : ""}${runs.join("")}${mark ? "¶" : ""}`
		})

	it.each([
		["in a paragraph", "<text:p>gone </text:p>", `<text:p>kept ${MARK}end</text:p>`, ["kept {gone }end"]],
		[
			"across a paragraph mark",
			"<text:p>one</text:p><text:p>two</text:p>",
			`<text:p>kept ${MARK}end</text:p>`,
			["kept {one}¶", "{two}end"]
		],
		["between blocks", "<text:p>gone</text:p>", `<text:p>kept</text:p>${MARK}<text:p>end</text:p>`, ["kept", "{gone}¶", "end"]]
	])("shows the deletion of text another author had inserted: %s", async (_name, held, body, paragraphs) => {
		const parts = { body: `${changes(`${deletion(held)}${inserted}`)}${body}<text:p>other</text:p>` }
		const translation = await translated(parts)
		const editing = await editOdt(odtBytes(parts))

		expect(shown(partText(translation, "word/document.xml"))).toEqual([...paragraphs, "other"])

		const at = editing.session.state.doc.content.size - 2

		editing.session.dispatch(editing.session.state.tr.insertText("X", at))

		// Both changes stay as recorded: a rewrite would record the deletion alone.
		const content = await zipPartText((await saveOdt(editing)).bytes)

		expect(content).toContain(parts.body.slice(0, parts.body.indexOf("other")))
		expect(content).toContain("otheXr")
	})

	const ITEMS = listOf("<text:p>two</text:p>", "<text:p>three</text:p>", "<text:p/>")

	it.each([
		["whole items", ITEMS, listOf("<text:p>one</text:p>", `<text:p>${MARK}four</text:p>`), ["#one", "#{two}¶", "#{three}¶", "#four"]],
		["an item's text", listOf("<text:p>two</text:p>"), listOf("<text:p>one</text:p>", `<text:p>${MARK}</text:p>`), ["#one", "#{two}"]],
		[
			"from an item into the next",
			listOf("<text:p>end</text:p>", "<text:p>begin</text:p>"),
			listOf(`<text:p>one ${MARK}rest</text:p>`),
			["#one {end}¶", "#{begin}rest"]
		],
		[
			"nested items and headers",
			`<text:list><text:list-header><text:p>head</text:p></text:list-header>${item(`<text:p>two</text:p><text:list>${item("<text:h>deep</text:h>")}</text:list>`)}</text:list><text:p/>`,
			listOf(`<text:p>${MARK}four</text:p>`),
			["#{head}¶", "#{two}¶", "#{deep}¶", "#four"]
		],
		["a whole list", `${listOf("<text:p>one</text:p>")}<text:p/>`, `<text:p>${MARK}after</text:p>`, ["{one}¶", "after"]]
	])("shows the list items a deletion took: %s", async (_name, held, body, paragraphs) => {
		const parts = { automatic: LIST, body: `${changes(deletion(held))}${body}<text:p>other</text:p>` }
		const translation = await translated(parts)
		const editing = await editOdt(odtBytes(parts))

		expect(shown(partText(translation, "word/document.xml"))).toEqual([...paragraphs, "other"])
		expect(translation.lossy.has("trackedChange")).toBe(false)
		// A rewrite would record the paragraphs without their list.
		expect(editing.locked).toBeGreaterThan(0)

		editing.session.dispatch(editing.session.state.tr.insertText("X", editing.session.state.doc.content.size - 2))

		const content = await zipPartText((await saveOdt(editing)).bytes)

		expect(content).toContain(parts.body.slice(0, parts.body.indexOf("other")))
	})

	it("flags a table a deleted list item holds, showing the rest", async () => {
		const held = listOf(
			"<text:p>two</text:p><table:table><table:table-column/><table:table-row><table:table-cell><text:p>cell</text:p></table:table-cell></table:table-row></table:table>",
			"<text:p/>"
		)
		const translation = await translated({
			automatic: LIST,
			body: `${changes(deletion(held))}${listOf(`<text:p>${MARK}four</text:p>`)}`
		})

		expect(shown(partText(translation, "word/document.xml"))).toEqual(["#{two}¶", "#four"])
		expect(translation.lossy.has("trackedChange")).toBe(true)
	})
})

describe("ODT page number fields", () => {
	const page = (attributes: string, saved: string): string => `<text:page-number${attributes}>${saved}</text:page-number>`

	it("have their own number format, or their page style's without one", async () => {
		const field = (format: string | undefined): string =>
			`${page(format === undefined ? "" : ` style:num-format="${format}"`, "1")}<text:page-count${format === undefined ? "" : ` style:num-format="${format}"`}>1</text:page-count>`
		const translation = await translated({ body: `<text:p>${["i", "I", "a", "A", "1", undefined].map(field).join("")}</text:p>` })
		const formats = [" \\* roman", " \\* ROMAN", " \\* alphabetic", " \\* ALPHABETIC", " \\* Arabic", ""]

		expect(instructions(partText(translation, "word/document.xml"))).toEqual(
			formats.flatMap(format => [` PAGE${format} `, ` NUMPAGES${format} `])
		)
		expect(translation.lossy.has("fieldAsText")).toBe(false)
	})

	const OTHERS = [' text:select-page="next"', ' text:select-page="previous"', ' text:select-page="current" text:page-adjust="5"']

	it("of another page than the current one keep the number saved, in the body", async () => {
		const translation = await translated({
			body: `<text:p>${OTHERS.map((attributes, k) => `${page(attributes, String(k + 7))} `).join("")}${page(' text:page-adjust="0"', "1")}</text:p>`
		})
		const xml = partText(translation, "word/document.xml")

		expect(instructions(xml)).toEqual([" PAGE "])
		expect(xml).toContain("7 8 9 </w:t>")
		expect(translation.lossy.get("fieldAsText")).toBe(1)
	})

	it("keep their number format where their paragraph is written anew", async () => {
		const field = page(' text:select-page="current" style:num-format="i"', "i")
		const editing = await editOdt(
			odtBytes({
				masters: `<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:footer><text:p>Page ${field}</text:p></style:footer></style:master-page>`,
				body: "<text:p>x</text:p>"
			})
		)

		enterStory(editing, "footer")

		const { session } = editing.editor

		expect(session.dispatch(session.state.tr.insertText("Z", session.state.selection.from))).toBe(true)
		expect(await zipPartText((await saveOdt(editing)).bytes, "styles.xml")).toContain(`<text:p>ZPage ${field}</text:p>`)
	})

	it("of another page show the current page's in a footer, whose one saved number would stand on every page", async () => {
		const translation = await translated({
			masters: `<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:footer><text:p>${page(' text:select-page="next" style:num-format="i"', "iii")}</text:p></style:footer></style:master-page>`,
			body: "<text:p>x</text:p>"
		})

		expect(instructions(partText(translation, "word/footer1.xml"))).toEqual([" PAGE \\* roman \\* MErgeformat "])
		expect(translation.lossy.get("fieldAsText")).toBe(1)
	})

	const footerOf = (body: string): string =>
		`<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:footer>${body}</style:footer></style:master-page>`
	const OFFSET = page(' text:select-page="current" text:page-adjust="3"', "4")
	const CURRENT = page(' text:select-page="current"', "1")

	it.each([
		["an offset", `Page ${OFFSET}`],
		["the next page's", `Page ${page(' text:select-page="next" style:num-format="i"', "ii")}`],
		["several, saved as one number", `Page ${OTHERS.map(other => page(other, "2")).join(", ")}`],
		["one between the current page's", `Page ${CURRENT}, on ${OFFSET}, ${CURRENT}`],
		[
			"one in a table",
			`Page ${CURRENT}</text:p><table:table><table:table-column/><table:table-row><table:table-cell office:value-type="string"><text:p>${OFFSET}</text:p></table:table-cell></table:table-row></table:table><text:p>`
		]
	])("of another page stay as they are in a footer written anew: %s", async (_name, inner) => {
		const editing = await editOdt(odtBytes({ masters: footerOf(`<text:p>${inner}</text:p>`), body: "<text:p>x</text:p>" }))

		enterStory(editing, "footer")

		const { session } = editing.editor

		expect(session.dispatch(session.state.tr.insertText("Z", session.state.selection.from))).toBe(true)

		const styles = await zipPartText((await saveOdt(editing)).bytes, "styles.xml")

		expect(styles.match(/<text:page-number.*?<\/text:page-number>/gu)).toEqual(
			inner.match(/<text:page-number.*?<\/text:page-number>/gu)
		)
	})

	it.each([
		["the previous page's", 0, ' text:select-page="next"', ' text:select-page="previous"'],
		["the next page's", 1, ' text:select-page="next"', ' text:select-page="previous"'],
		["one offset", 0, ' text:select-page="current" text:page-adjust="-1"', ' text:select-page="current" text:page-adjust="1"']
	])("of another page stay the page they are of where one beside them goes: %s", async (_name, gone, ...others) => {
		const fields = others.map(other => page(other, "2"))
		const editing = await editOdt(
			odtBytes({ masters: footerOf(`<text:p>P ${fields.join(" | ")} e</text:p>`), body: "<text:p>x</text:p>" })
		)

		enterStory(editing, "footer")

		const { session } = editing.editor
		const at: { from: number; to: number }[] = []

		session.state.doc.descendants((node, pos) => {
			if (node.type.name.includes("field")) at.push({ from: pos, to: pos + node.nodeSize })

			return at.length === 0 || at.at(-1)?.from !== pos
		})
		expect(at).toHaveLength(2)
		expect(session.dispatch(session.state.tr.delete(at[gone]?.from ?? 0, at[gone]?.to ?? 0))).toBe(true)

		const styles = await zipPartText((await saveOdt(editing)).bytes, "styles.xml")

		expect(styles.match(/<text:page-number.*?<\/text:page-number>/gu)).toEqual([fields[1 - gone]])
	})

	it("of another page are the current page's in a copy in the text", async () => {
		const editing = await editOdt(odtBytes({ masters: footerOf(`<text:p>Page ${OFFSET}</text:p>`), body: "<text:p>x</text:p>" }))

		enterStory(editing, "footer")

		const { content } = editing.editor.session.state.doc.child(0)
		const { session } = editing

		expect(session.dispatch(session.state.tr.insert(1, content))).toBe(true)
		expect(await zipPartText((await saveOdt(editing)).bytes)).toMatch(
			/Page <text:page-number text:select-page="current">\d+<\/text:page-number>x/u
		)
	})

	it("of another page stay so in a copy of their paragraph", async () => {
		const editing = await editOdt(odtBytes({ masters: footerOf(`<text:p>Page ${OFFSET}</text:p>`), body: "<text:p>x</text:p>" }))

		enterStory(editing, "footer")

		const { session } = editing.editor
		const paragraph = session.state.doc.child(0)

		expect(session.dispatch(session.state.tr.insert(paragraph.nodeSize, paragraph.copy(paragraph.content)))).toBe(true)

		const styles = await zipPartText((await saveOdt(editing)).bytes, "styles.xml")

		expect((styles.match(/<text:page-number[^>]*>/gu) ?? []).map(tag => tag.includes("text:page-adjust"))).toEqual([true, true])
	})
})

describe("ODT tracked changes named more often than a document would", () => {
	const region = (id: string, kind: string, inner: string, author = "Bob"): string =>
		`<text:changed-region text:id="${id}"><text:${kind}><office:change-info><dc:creator>${author}</dc:creator><dc:date>2024-01-02T00:00:00</dc:date></office:change-info>${inner}</text:${kind}></text:changed-region>`
	const changes = (...regions: string[]): string => `<text:tracked-changes>${regions.join("")}</text:tracked-changes>`
	const change = '<text:change text:change-id="d1"/>'
	const long = `<text:p>${"x".repeat(1000)}</text:p>`.repeat(100)
	// Each level's text names the level before twice.
	const nested = (levels: number): string =>
		changes(
			region("n0", "deletion", `<text:p>${"x".repeat(100)}</text:p>`),
			...Array.from({ length: levels }, (_unused, k) =>
				region(`n${k + 1}`, "deletion", `<text:p>${`<text:change text:change-id="n${k}"/>`.repeat(2)}</text:p>`)
			)
		)
	// Each level's text names the level before once, in a text box after `before`.
	const chain = (levels: number, length: number, before: string): string =>
		changes(
			region("n0", "deletion", `<text:p>${"x".repeat(length)}</text:p>`),
			...Array.from({ length: levels }, (_unused, k) =>
				region(
					`n${k + 1}`,
					"deletion",
					`<text:p><draw:frame text:anchor-type="as-char" svg:width="2cm" svg:height="1cm"><draw:text-box>${before}<text:p><text:change text:change-id="n${k}"/></text:p></draw:text-box></draw:frame></text:p>`
				)
			)
		)
	const outcome = async (body: string): Promise<string> => {
		const read = await translateOdt(bytesSource(odtBytes({ body })))

		return read.ok ? "ok" : read.reason
	}

	it.each([
		["in paragraphs", `${changes(region("d1", "deletion", long))}${`<text:p>${change}</text:p>`.repeat(20_000)}`],
		["between blocks", `${changes(region("d1", "deletion", long))}${change.repeat(20_000)}`],
		[
			"of empty paragraphs",
			`${changes(region("d1", "deletion", `<text:p>x</text:p>${"<text:p/>".repeat(1000)}`))}${change.repeat(20_000)}`
		],
		["within deletions, 22 levels", `${nested(22)}<text:p><text:change text:change-id="n22"/></text:p>`],
		["within deletions, 40 levels", `${nested(40)}<text:p><text:change text:change-id="n40"/></text:p>`],
		["within deletions, each once", `${chain(200, 1_000_000, "")}<text:p><text:change text:change-id="n200"/></text:p>`],
		[
			"within deletions, each once, after changes of their own",
			`${chain(200, 1_000_000, changes(region("own", "deletion", "<text:p>y</text:p>")))}<text:p><text:change text:change-id="n200"/></text:p>`
		]
	])("refuses deletions named again and again as malformed: %s", async (_name, body) => {
		expect(await outcome(body)).toBe("malformed")
	})

	it("keeps a tracked change's author to a length every run can name", async () => {
		const author = "A".repeat(100_000)
		const xml = await documentXml({
			body: `${changes(region("d1", "deletion", "<text:p>gone</text:p>".repeat(1000), author), region("i1", "insertion", "", author), region("f1", "format-change", "", author))}${change}<text:p><text:change-start text:change-id="i1"/>new<text:change-end text:change-id="i1"/><text:change-start text:change-id="f1"/>same<text:change-end text:change-id="f1"/></text:p>`
		})
		const authors = [...xml.matchAll(/w:author="([^"]*)"/gu)].map(match => match[1])

		expect(authors).toHaveLength(2002)
		expect(new Set(authors)).toEqual(new Set(["A".repeat(255)]))
	})

	it("charges what a change says at every paragraph it covers", async () => {
		const body = `${changes(region("i1", "insertion", "", "&amp;".repeat(255)))}<text:p><text:change-start text:change-id="i1"/>a</text:p>${"<text:p/>".repeat(100_000)}`

		expect(await outcome(body)).toBe("malformed")
	})

	it("reads deletions that name each other a few levels deep", async () => {
		const xml = await documentXml({
			body: `${chain(10, 100, "")}<text:p>a<text:change text:change-id="n10"/></text:p>`
		})

		expect(xml.match(/x{100}/gu)).toHaveLength(1)
	})

	it("reads deletions each named once as ever, however many", async () => {
		const count = 2000
		const xml = await documentXml({
			body: `${changes(...Array.from({ length: count }, (_unused, k) => region(`d${k}`, "deletion", `<text:p>${"x".repeat(1000)}</text:p>`)))}${Array.from({ length: count }, (_unused, k) => `<text:p>a<text:change text:change-id="d${k}"/></text:p>`).join("")}`
		})

		expect(xml.match(/<w:delText /gu)).toHaveLength(count)
	})
})

describe("ODT conditional sections", () => {
	it("shows a section whose constant condition is false, hides a true or unknown one, flagging the unknown", async () => {
		const section = (condition: string, text: string): string =>
			`<text:section text:name="${text}" text:display="condition" text:condition="${condition}"><text:p>${text}</text:p></text:section>`
		const translation = await translated({
			body: `${section("ooow:false", "shown")}${section("ooow:1", "hidden")}${section("ooow:Var == 2", "unknown")}`
		})
		const xml = partText(translation, "word/document.xml")

		expect(xml).toContain("shown")
		expect(xml).not.toContain("hidden")
		expect(xml).not.toContain("unknown")
		expect(translation.lossy.get("sectionProperties")).toBe(1)
	})
})

describe("ODT paragraphs beside what the edit took away", () => {
	it("take the bookmarks of a deleted one in a table's cell, and before a table", async () => {
		const mark = '<text:p><text:bookmark text:name="Here"/>gone</text:p>'
		const table = (cell: string): string =>
			`<table:table table:name="T"><table:table-column table:number-columns-repeated="2"/><table:table-row><table:table-cell>${cell}</table:table-cell><table:table-cell><text:p>next</text:p></table:table-cell></table:table-row></table:table>`

		for (const [body, index] of [
			[`<text:p>a</text:p>${table(`${mark}<text:p>rest</text:p>`)}<text:p>b</text:p>`, 1],
			[`<text:p>a</text:p>${table(mark)}<text:p>b</text:p>`, 1],
			[`<text:p>a</text:p>${mark}${table("<text:p>rest</text:p>")}<text:p>b</text:p>`, 1]
		] as const) {
			// With the paragraph before it changed too, the table is written with that one.
			for (const typed of [false, true]) {
				const e = await editOdt(odtBytes({ body }))
				const at = paragraphAt(e, index)

				e.session.dispatch(e.session.state.tr.delete(at, at + (e.session.state.doc.nodeAt(at)?.nodeSize ?? 0)))
				if (typed) e.session.dispatch(e.session.state.tr.insertText("X", 1))

				const content = await zipPartText((await saveOdt(e)).bytes)

				expect(content).not.toContain("gone")
				expect(content).toMatch(/text:name="Here"\/>/u)
			}
		}
	})

	it("keep a leading space after a picture anchored beside the text", async () => {
		const picture = (name: string, anchor: string): string =>
			`<draw:frame draw:name="${name}" text:anchor-type="${anchor}" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.png"/></draw:frame>`
		const e = await editOdt(
			odtBytes({
				body: `<text:p>${picture("One", "as-char")}${picture("Two", "paragraph")} after</text:p>`,
				extra: [{ name: "Pictures/a.png", data: PNG }]
			})
		)

		e.session.dispatch(e.session.state.tr.setSelection(TextSelection.create(e.session.state.doc, paragraphAt(e, 0) + 2)))

		const split = splitParagraph(e.session.state, e.session.formats)

		if (split === null) throw new Error("no split")

		e.session.dispatch(split)
		expect(await zipPartText((await saveOdt(e)).bytes)).toMatch(/draw:name="Two".*<\/draw:frame><text:s\/>after/u)
	})
})

describe("ODT tab stops relative to the indent", () => {
	const TABS =
		'<style:style style:name="Tabbed" style:family="paragraph"><style:paragraph-properties fo:margin-left="1cm"><style:tab-stops><style:tab-stop style:position="2cm"/></style:tab-stops></style:paragraph-properties></style:style>'
	const SETTINGS = '<config:config-item config:name="TabsRelativeToIndent" config:type="boolean">true</config:config-item>'
	const tabsOf = (xml: string): string[] => [...xml.matchAll(/<w:tabs>(.*?)<\/w:tabs>/gu)].map(match => match[1] ?? "")

	it("moves a style's stops for an automatic style with another margin, clearing where Word would put them", async () => {
		const translation = await translated({
			styles: TABS,
			settings: SETTINGS,
			automatic:
				'<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Tabbed"><style:paragraph-properties fo:margin-left="3cm"/></style:style>',
			body: '<text:p text:style-name="P1">a<text:tab/>b</text:p><text:p text:style-name="Tabbed">c<text:tab/>d</text:p>'
		})
		const twips = (cm: number): number => Math.round((cm / 2.54) * 1440)

		// The style's own at 1 cm + 2 cm; the first paragraph's at 3 cm + 2 cm, the style's cleared; the second takes
		// the style's.
		expect(tabsOf(partText(translation, "word/styles.xml"))).toEqual([`<w:tab w:val="left" w:pos="${twips(3)}"/>`])
		expect(tabsOf(partText(translation, "word/document.xml"))).toEqual([
			`<w:tab w:val="clear" w:pos="${twips(3)}"/><w:tab w:val="left" w:pos="${twips(5)}"/>`
		])
	})

	it("counts a list paragraph's stops from the list level's indent", async () => {
		const xml = await documentXml({
			styles: TABS,
			settings: SETTINGS,
			automatic:
				'<text:list-style style:name="L1"><text:list-level-style-bullet text:level="1" text:bullet-char="•"><style:list-level-properties text:list-level-position-and-space-mode="label-alignment"><style:list-level-label-alignment text:label-followed-by="listtab" fo:text-indent="-0.5cm" fo:margin-left="4cm"/></style:list-level-properties></text:list-level-style-bullet></text:list-style>',
			body: '<text:list text:style-name="L1"><text:list-item><text:p text:style-name="Tabbed">a<text:tab/>b</text:p></text:list-item></text:list>'
		})
		const twips = (cm: number): number => Math.round((cm / 2.54) * 1440)

		expect(tabsOf(xml)).toEqual([`<w:tab w:val="clear" w:pos="${twips(3)}"/><w:tab w:val="left" w:pos="${twips(6)}"/>`])
	})
})

describe("ODT run properties", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("builds a span's run properties once for all its text, spaces, tabs and breaks", async () => {
		const runProperties = vi.spyOn(StyleMapper.prototype, "runProperties")

		await documentXml({
			automatic: '<style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>',
			body: '<text:p><text:span text:style-name="T1">a<text:s/>b<text:tab/>c<text:line-break/>d<text:s text:c="2"/>e</text:span></text:p>'
		})

		// The span's, and the paragraph mark's.
		expect(runProperties).toHaveBeenCalledTimes(2)
	})
})
