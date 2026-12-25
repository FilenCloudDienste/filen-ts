import { describe, expect, it } from "vitest"
import { convertText } from "../core/convert/text/index"
import { dataStyleMarkup, odfFieldKept, odfToc } from "../core/convert/text/odtFields"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { buildDocx, p } from "./docxSynthetic"

const WML = "application/vnd.openxmlformats-officedocument.wordprocessingml"
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="TOC1"><w:name w:val="toc 1"/><w:basedOn w:val="Normal"/></w:style>
</w:styles>`

const BEGIN = '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
const SEPARATE = '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
const END = '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
const instruction = (code: string): string => `<w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r>`
const field = (code: string, result: string): string =>
	`${BEGIN}${instruction(code)}${SEPARATE}<w:r><w:t xml:space="preserve">${result}</w:t></w:r>${END}`

async function converted(
	body: string,
	core?: string
): Promise<{ content: string; styles: string; meta: string; features: readonly { kind: string; count: number }[] }> {
	const result = await convertText(
		buildDocx({
			body,
			parts: [
				{ name: "word/styles.xml", contentType: `${WML}.styles+xml`, data: STYLES },
				...(core === undefined
					? []
					: [
							{
								name: "docProps/core.xml",
								contentType: "application/vnd.openxmlformats-package.core-properties+xml",
								data:
									'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
									`${core}</cp:coreProperties>`
							}
						])
			],
			relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
		}),
		"docx",
		"odt"
	)

	if (!result.ok) throw new Error(result.refusal.message)

	const archive = await ZipArchive.open(bytesSource(result.bytes))
	const read = async (name: string): Promise<string> => {
		const entry = archive.entries.find(item => item.name === name)

		return entry === undefined ? "" : decodeUtf8(await archive.read(entry))
	}
	const content = await read("content.xml")
	const styles = await read("styles.xml")
	const meta = await read("meta.xml")

	expect(() => parseXml(encodeUtf8(content))).not.toThrow()
	expect(() => parseXml(encodeUtf8(styles))).not.toThrow()

	return { content, styles, meta, features: result.lossy.features }
}

describe("convertText docx → odt: fields kept as ODF fields", () => {
	it("keeps a caption's sequence whose name holds combining marks", async () => {
		const { content } = await converted(`<w:p>${field("SEQ รูปที่ \\* ARABIC", "1")}</w:p>`)

		expect(content).toContain('<text:sequence text:name="รูปที่" text:formula="ooow:รูปที่+1" style:num-format="1">1</text:sequence>')
	})

	it("writes captions, cross-references, dates, statistics and properties as their ODF fields, results kept", async () => {
		const { content, styles, features } = await converted(
			`<w:p><w:bookmarkStart w:id="1" w:name="_Ref1"/><w:r><w:t xml:space="preserve">Figure </w:t></w:r>${field("SEQ Figure \\* ARABIC", "1")}<w:bookmarkEnd w:id="1"/></w:p>` +
				`<w:p><w:r><w:t xml:space="preserve">See </w:t></w:r>${field("REF _Ref1 \\h", "Figure 1")}<w:r><w:t xml:space="preserve"> on page </w:t></w:r>${field("PAGEREF _Ref1 \\h", "2")}</w:p>` +
				`<w:p>${field('DATE \\@ "d MMMM yyyy"', "2 January 2024")}<w:fldSimple w:instr=" TIME \\@ &quot;HH:mm&quot; "><w:r><w:t>09:30</w:t></w:r></w:fldSimple></w:p>` +
				`<w:p>${field("NUMWORDS", "12")}${field("AUTHOR", "Ann")}${field("TITLE \\* MERGEFORMAT", "Report")}${field("FILENAME \\p", "C:\\a.docx")}</w:p>` +
				'<w:p><w:fldSimple w:instr=" SEQ Table \\* ROMAN "><w:r><w:t>II</w:t></w:r></w:fldSimple></w:p>'
		)

		expect(content).toContain('<text:sequence text:name="Figure" text:formula="ooow:Figure+1" style:num-format="1">1</text:sequence>')
		expect(content).toContain('<text:sequence text:name="Table" text:formula="ooow:Table+1" style:num-format="I">II</text:sequence>')
		expect(content).toMatch(
			/<text:sequence-decls><text:sequence-decl text:name="Figure" text:display-outline-level="0"\/><text:sequence-decl text:name="Table" text:display-outline-level="0"\/><\/text:sequence-decls>/u
		)
		expect(content).toContain('<text:bookmark-ref text:reference-format="text" text:ref-name="_Ref1">Figure 1</text:bookmark-ref>')
		expect(content).toContain('<text:bookmark-ref text:reference-format="page" text:ref-name="_Ref1">2</text:bookmark-ref>')
		expect(content).toMatch(/<text:date style:data-style-name="([^"]+)">2 January 2024<\/text:date>/u)
		expect(content).toMatch(/<text:time style:data-style-name="([^"]+)">09:30<\/text:time>/u)
		expect(content).toContain('<text:word-count style:num-format="1">12</text:word-count>')
		expect(content).toContain('<text:initial-creator text:fixed="true">Ann</text:initial-creator>')
		expect(content).toContain('<text:title text:fixed="true">Report</text:title>')
		expect(content).toContain('<text:file-name text:display="full">C:\\a.docx</text:file-name>')

		const dateStyle = /<text:date style:data-style-name="([^"]+)">/u.exec(content)?.[1] ?? ""

		expect(styles).toContain(
			`<number:date-style style:name="${dateStyle}"><number:day/><number:text> </number:text><number:month number:textual="true" number:style="long"/><number:text> </number:text><number:year number:style="long"/></number:date-style>`
		)
		expect(styles).toMatch(
			/<number:time-style style:name="[^"]+"><number:hours number:style="long"\/><number:text>:<\/number:text><number:minutes number:style="long"\/><\/number:time-style>/u
		)
		expect(features).toEqual([])
	})

	it("keeps metadata fields live where meta.xml holds their property, fixed to Word's result where it does not", async () => {
		const { content, meta, features } = await converted(
			`<w:p>${field("AUTHOR", "Ann")}${field("LASTSAVEDBY", "Bob")}${field("CREATEDATE", "1 May")}${field("SAVEDATE", "2 May")}${field("PRINTDATE", "3 May")}${field("TITLE", "Report")}${field("USERNAME", "Me")}</w:p>` +
				`<w:p>${field("DOCPROPERTY LastSavedBy", "Bob")}</w:p>`,
			"<dc:creator>Ann</dc:creator><cp:lastModifiedBy>Bob</cp:lastModifiedBy>" +
				'<dcterms:created xsi:type="dcterms:W3CDTF">2024-05-01T10:00:00Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">soon</dcterms:modified>'
		)

		expect(meta).toContain("<meta:initial-creator>Ann</meta:initial-creator>")
		expect(meta).toContain("<dc:creator>Bob</dc:creator>")
		expect(meta).toContain("<meta:creation-date>2024-05-01T10:00:00</meta:creation-date>")
		expect(meta).not.toContain("<dc:date>")
		expect(content).toContain("<text:initial-creator>Ann</text:initial-creator>")
		// Who last saved shows only beside when.
		expect(content).toContain('<text:creator text:fixed="true">Bob</text:creator>')
		expect(content.match(/<text:creator text:fixed="true">Bob<\/text:creator>/gu)).toHaveLength(2)
		expect(content).toContain("<text:creation-date>1 May</text:creation-date>")
		expect(content).toContain('<text:modification-date text:fixed="true">2 May</text:modification-date>')
		expect(content).toContain('<text:print-date text:fixed="true">3 May</text:print-date>')
		expect(content).toContain('<text:title text:fixed="true">Report</text:title>')
		expect(content).toContain('<text:author-name text:fixed="true">Me</text:author-name>')
		expect(features).toEqual([])
	})

	it("keeps who last saved live beside when", async () => {
		const { content, meta } = await converted(
			`<w:p>${field("LASTSAVEDBY", "Bob")}${field("SAVEDATE", "2 May")}</w:p>`,
			'<cp:lastModifiedBy>Bob</cp:lastModifiedBy><dcterms:modified xsi:type="dcterms:W3CDTF">2024-05-02T08:30:00Z</dcterms:modified>'
		)

		expect(meta).toContain("<dc:creator>Bob</dc:creator><dc:date>2024-05-02T08:30:00</dc:date>")
		expect(content).toContain("<text:creator>Bob</text:creator>")
		expect(content).toContain("<text:modification-date>2 May</text:modification-date>")
	})

	it("keeps TEMPLATE and NUMCHARS as their shown text, counted", async () => {
		const { content, features } = await converted(`<w:p>${field("TEMPLATE", "Normal.dotm")}${field("NUMCHARS", "101")}</w:p>`)

		expect(content).not.toContain("text:template-name")
		expect(content).not.toContain("text:character-count")
		expect(content).toContain(">Normal.dotm101<")
		expect(features).toEqual([{ kind: "field", count: 2 }])
	})

	it("ends a table of contents whose field ends in a table cell after that table", async () => {
		const { content } = await converted(
			`<w:p>${BEGIN}${instruction('TOC \\o "1-2"')}${SEPARATE}<w:r><w:t>Entry</w:t></w:r></w:p>` +
				`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r>${END}</w:p></w:tc></w:tr></w:tbl>` +
				p("After")
		)

		expect(content).toMatch(
			/<text:index-body>.*Entry.*<table:table\b.*Cell.*<\/table:table><\/text:index-body><\/text:table-of-content>.*After/su
		)
	})

	it("keeps a table of contents after a long table whole when an earlier one ended inside that table", async () => {
		const rows = Array.from({ length: 300 }, (_, row) => `<w:tr><w:tc>${p(`R${String(row)}`)}</w:tc></w:tr>`).join("")
		const { content } = await converted(
			`<w:p>${BEGIN}${instruction('TOC \\o "1-2"')}${SEPARATE}<w:r><w:t>Entry</w:t></w:r></w:p>` +
				`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r>${END}</w:p></w:tc></w:tr>${rows}</w:tbl>` +
				`<w:p>${BEGIN}${instruction('TOC \\o "1-2"')}${SEPARATE}<w:r><w:t>Second</w:t></w:r></w:p>` +
				`<w:p><w:r><w:t>Third</w:t></w:r>${END}</w:p>` +
				p("After")
		)
		const second = content.lastIndexOf("<text:table-of-content ")

		expect(content.match(/<text:table-of-content /gu)).toHaveLength(2)
		expect(content.slice(second)).toMatch(/<text:index-body>.*Second.*Third.*<\/text:index-body><\/text:table-of-content>.*After/su)
	})

	it("keeps a field whose switches ODF has no form for as its shown text, counted", async () => {
		const { content, features } = await converted(
			`<w:p>${field("SEQ Figure \\r 5", "5")}${field("REF _Ref1 \\f", "x")}${field("TITLE \\* Upper", "REPORT")}${field('DATE \\@ "dd" \\h', "01")}</w:p>`
		)

		expect(content).not.toContain("<text:sequence ")
		expect(content).not.toContain("<text:bookmark-ref")
		expect(content).not.toContain("<text:title>")
		expect(content).not.toContain("<text:date")
		expect(content).toMatch(/5.*x.*REPORT.*01/su)
		expect(features).toEqual([{ kind: "field", count: 4 }])
	})

	it("writes a table of contents as a text:table-of-content around its entries", async () => {
		const { content, features } = await converted(
			p("Contents") +
				`<w:p><w:pPr><w:pStyle w:val="TOC1"/></w:pPr>${BEGIN}${instruction('TOC \\o "1-3" \\h \\z \\u')}${SEPARATE}<w:r><w:t>Intro</w:t></w:r><w:r><w:tab/></w:r>${field("PAGEREF _Toc1 \\h", "1")}</w:p>` +
				`<w:p><w:pPr><w:pStyle w:val="TOC1"/></w:pPr><w:r><w:t>Body</w:t></w:r><w:r><w:tab/></w:r>${field("PAGEREF _Toc2 \\h", "2")}</w:p>` +
				`<w:p>${END}</w:p>` +
				'<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:bookmarkStart w:id="1" w:name="_Toc1"/><w:r><w:t>Intro</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>'
		)
		const start = content.indexOf("<text:table-of-content ")
		const body = content.indexOf("<text:index-body>")
		const end = content.indexOf("</text:table-of-content>")

		expect(start).toBeGreaterThan(content.indexOf(">Contents<"))
		expect(content.slice(start, body)).toContain(
			'<text:table-of-content-source text:outline-level="3" text:use-outline-level="true" text:use-index-marks="false">'
		)
		expect(content.slice(start, body)).toContain("<text:index-entry-link-start/>")
		expect(content.slice(start, body).match(/<text:table-of-content-entry-template /gu)).toHaveLength(3)

		const entries = content.slice(body, end)

		expect(entries).toContain(">Intro<")
		expect(entries).toContain(">Body<")
		expect(entries).toContain('<text:bookmark-ref text:reference-format="page" text:ref-name="_Toc2">2</text:bookmark-ref>')
		// The heading after the table is not in it.
		expect(content.slice(end)).toContain(">Intro<")
		expect(features).toEqual([])
	})

	it("ends a table of contents left open at the body's end, and keeps one built from styles as its paragraphs", async () => {
		const open = await converted(
			`<w:p>${BEGIN}${instruction('TOC \\o "1-2"')}${SEPARATE}<w:r><w:t>Entry</w:t></w:r></w:p>${p("After")}`
		)

		expect(open.content).toMatch(/<text:index-body>.*Entry.*After.*<\/text:index-body><\/text:table-of-content><\/office:text>/su)

		const styled = await converted(`<w:p>${BEGIN}${instruction('TOC \\t "Title,1"')}${SEPARATE}<w:r><w:t>Entry</w:t></w:r>${END}</w:p>`)

		expect(styled.content).not.toContain("text:table-of-content")
		expect(styled.content).toContain(">Entry<")
		expect(styled.features).toEqual([{ kind: "field", count: 1 }])
	})
})

describe("odtFields", () => {
	it("reads which fields ODF keeps", () => {
		expect(odfFieldKept(" SEQ Figure \\c ")).toBe(true)
		expect(odfFieldKept(" SEQ Figure \\s 1 ")).toBe(false)
		// The number of the caption at a bookmark, not one more.
		expect(odfFieldKept(" SEQ Figure _Ref1 ")).toBe(false)
		expect(odfFieldKept(" REF _Ref1 \\n \\h ")).toBe(true)
		expect(odfFieldKept(" REF _Ref1 \\n \\p ")).toBe(false)
		expect(odfFieldKept(' DATE \\@ "ggg" ')).toBe(false)
		expect(odfFieldKept(' TIME \\@ "d" ')).toBe(false)
		expect(odfFieldKept(" DOCPROPERTY Title ")).toBe(true)
		expect(odfFieldKept(" DOCPROPERTY Custom ")).toBe(false)
		expect(odfFieldKept(" STYLEREF Heading1 ")).toBe(false)
	})

	it("reads a TOC's levels", () => {
		expect(odfToc(' TOC \\o "1-3" \\h \\z \\u ')).toEqual({ levels: 3, hyperlinks: true, omit: undefined })
		expect(odfToc(" TOC \\u ")).toEqual({ levels: 9, hyperlinks: false, omit: undefined })
		expect(odfToc(' TOC \\o "2-3" ')).toBeUndefined()
		expect(odfToc(' TOC \\c "Figure" ')).toBeUndefined()
		expect(odfToc(' TOC \\o "1-2" \\n "2-2" ')).toEqual({ levels: 2, hyperlinks: false, omit: [2, 2] })
	})

	it("writes a 12-hour picture with its AM/PM", () => {
		expect(dataStyleMarkup("T", "h:mm am/pm", "time")).toBe(
			'<number:time-style style:name="T"><number:hours/><number:text>:</number:text><number:minutes number:style="long"/><number:text> </number:text><number:am-pm/></number:time-style>'
		)
		expect(dataStyleMarkup("T", "h:mm", "time")).toBeUndefined()
	})

	it("joins a picture's adjacent literals into one number:text, as a data style holds no two in a row", () => {
		expect(dataStyleMarkup("D", "dddd, MMMM d, yyyy", "date")).toBe(
			'<number:date-style style:name="D"><number:day-of-week number:style="long"/><number:text>, </number:text><number:month number:textual="true" number:style="long"/><number:text> </number:text><number:day/><number:text>, </number:text><number:year number:style="long"/></number:date-style>'
		)
		expect(dataStyleMarkup("D", "'Day' d'.' '('M')'", "date")).toBe(
			'<number:date-style style:name="D"><number:text>Day </number:text><number:day/><number:text>. (</number:text><number:month/><number:text>)</number:text></number:date-style>'
		)
		expect(dataStyleMarkup("D", "'today'", "date")).toBeUndefined()
		expect(odfFieldKept(" DATE \\@ \"'today'\" ")).toBe(false)
	})

	it("reads a picture's day, year and second items in either case, as Word does", () => {
		expect(dataStyleMarkup("D", "DDDD DD/MM/YYYY", "date")).toBe(dataStyleMarkup("D", "dddd dd/MM/yyyy", "date"))
		expect(dataStyleMarkup("T", "HH:mm:SS", "time")).toBe(dataStyleMarkup("T", "HH:mm:ss", "time"))
		expect(dataStyleMarkup("T", "HH:mm:SS", "time")).toContain('<number:seconds number:style="long"/>')
		expect(odfFieldKept(' DATE \\@ "DD" ')).toBe(true)
		expect(odfFieldKept(' TIME \\@ "DD HH:mm" ')).toBe(false)
	})
})
