import { afterEach, describe, expect, it, vi } from "vitest"
import { ZipArchive, bytesSource } from "@filen/office/core/opc"
import { decodeUtf8 } from "@filen/office/core/xml"
import { parseFieldCode } from "../core/docx/fields/code"
import { translateOdt } from "../core/odt/index"
import { StyleMapper } from "../core/odt/styles"
import { documentXml, odtBytes, partText, translated } from "./odtFixtures"
import { editOdt, saveOdt } from "./odtWriteFixtures"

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

	it("ends a range left open at the end of its story, and one of the body at the body's end", async () => {
		const xml = await documentXml({
			body:
				'<table:table><table:table-column/><table:table-row><table:table-cell><text:p>a<office:annotation office:name="cell"><text:p>c</text:p></office:annotation>b</text:p><text:p>c2</text:p></table:table-cell></table:table-row></table:table>' +
				'<text:p>x<office:annotation office:name="body"><text:p>d</text:p></office:annotation>y</text:p><text:p>last</text:p>'
		})

		expect(xml).toMatch(/c2<\/w:t><\/w:r><w:commentRangeEnd w:id="0"\/>.*<\/w:tc>/u)
		expect(xml).toMatch(/last<\/w:t><\/w:r><w:commentRangeEnd w:id="1"\/><w:r><w:commentReference w:id="1"\/><\/w:r><\/w:p>/u)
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
