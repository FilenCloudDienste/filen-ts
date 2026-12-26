import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { canConvertText, convertOdtEditToDocx, convertText, withoutOrigins } from "../core/convert/text/index"
import { translationPackage } from "../core/odt/write/source"
import { standaloneParts } from "../core/convert/text/odtPackage"
import { LossyCounts } from "../core/convert/text/report"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { METHOD_DEFLATE, METHOD_STORED } from "../core/opc/zipReader"
import { translateOdt } from "../core/odt/index"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import { odtBytes } from "./odtFixtures"
import { XsdOracle, xsdOracleMissing } from "./oracles/xsd"
import { DocxDocBuilder } from "@filen/office/core/docx/edit"
import { openBytes } from "./docxEditFixtures"

async function entries(bytes: Uint8Array): Promise<Map<string, string>> {
	const archive = await ZipArchive.open(bytesSource(bytes))
	const out = new Map<string, string>()

	for (const entry of archive.entries) if (/\.(?:xml|rels)$/u.test(entry.name)) out.set(entry.name, decodeUtf8(await archive.read(entry)))

	return out
}

// Any revision-session attribute (§17.3.2.27 w:rsidR and its kin) or w:compatSetting this engine invented.
function leaks(parts: ReadonlyMap<string, string>): string[] {
	const found: string[] = []

	for (const [name, xml] of parts) {
		for (const match of xml.matchAll(/\sw:rsid[A-Za-z]*="[^"]*"/gu)) found.push(`${name}: ${match[0]}`)
		for (const match of xml.matchAll(
			/<w:compatSetting w:name="(?!compatibilityMode|overrideTableStyleFontSizeAndJustification|enableOpenTypeFeatures|doNotFlipMirrorIndents|differentiateMultirowTableHeaders|useWord2013TrackBottomHyphenation|allowHyphenationAtTrackBottom|allowTextAfterFloatingTableBreak)[^"]*"/gu
		))
			found.push(`${name}: ${match[0]}`)
	}

	return found
}

const W =
	'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'

const OVERLINE = {
	automatic:
		'<style:style style:name="T1" style:family="text"><style:text-properties style:text-overline-style="solid" style:text-overline-width="auto" style:text-overline-color="font-color"/></style:style>',
	body: '<text:p>Plain <text:span text:style-name="T1">over</text:span> text<text:note text:id="n1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>In <text:span text:style-name="T1">note</text:span></text:p></text:note-body></text:note></text:p>'
}

let oracle: XsdOracle | undefined

beforeAll(() => {
	oracle = xsdOracleMissing() === undefined ? new XsdOracle() : undefined
})

afterAll(() => {
	oracle?.dispose()
})

// What the schemas refuse in a part (nothing where they are not installed).
function invalid(xml: string): string[] {
	return [...(oracle?.validate([encodeUtf8(xml)])[0]?.keys() ?? [])]
}

// What the editor locks in a .docx's body, and the fields it holds as atoms.
async function edited(bytes: Uint8Array): Promise<{ readonly locked: string[]; readonly fields: string[] }> {
	const { context, model } = await openBytes(bytes)
	const locked: string[] = []
	const fields: string[] = []

	if (model.body === undefined) throw new Error("no body")

	new DocxDocBuilder(context).build(model.body).doc.descendants(node => {
		if (node.type.name === "locked_block") locked.push(String(node.attrs["reason"]))
		if (node.type.name === "field") fields.push(String(node.attrs["instruction"]).trim())
	})

	return { locked, fields }
}

describe("convertText", () => {
	it("offers exactly the four conversions", () => {
		expect(canConvertText("docx", "odt")).toBe(true)
		expect(canConvertText("odt", "docx")).toBe(true)
		expect(canConvertText("rtf", "docx")).toBe(true)
		expect(canConvertText("doc", "docx")).toBe(true)
		expect(canConvertText("docx", "docx")).toBe(false)
		expect(canConvertText("rtf", "odt")).toBe(false)
	})

	it("refuses a conversion that does not exist, and bytes that are not the source format", async () => {
		expect(await convertText(new Uint8Array(4), "rtf", "odt")).toMatchObject({ ok: false, refusal: { reason: "unsupported" } })
		expect(await convertText(encodeUtf8("hello"), "odt", "docx")).toMatchObject({ ok: false, refusal: { reason: "notSource" } })
		expect(await convertText(encodeUtf8("hello"), "rtf", "docx")).toMatchObject({ ok: false, refusal: { reason: "notSource" } })
		expect(await convertText(encodeUtf8("hello"), "doc", "docx")).toMatchObject({ ok: false, refusal: { reason: "notSource" } })
	})

	it("never writes the ODT translator's origin offsets into a .docx", async () => {
		const source = odtBytes(OVERLINE)
		const translated = await translateOdt(bytesSource(source))

		if (!translated.ok) throw new Error(translated.message)

		const parts = translated.translation.parts
		const marked = [...parts].filter(([, part]) => part instanceof Uint8Array && /<w:r w:rsidR="/u.test(decodeUtf8(part)))

		// The translation marks the overlined spans (body and note): what the conversion must leave out.
		expect(marked.map(([name]) => name).sort()).toEqual(["word/document.xml", "word/footnotes.xml"])

		const converted = await convertText(source, "odt", "docx")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const written = await entries(converted.bytes)

		expect(leaks(written)).toEqual([])
		expect(written.get("word/document.xml")).toContain('<w:t xml:space="preserve">over</w:t>')
		expect(converted.lossy.features).toContainEqual({ kind: "untranslatedText", count: 1 })
	})

	it("writes the editor's edited copy of an ODT (its translation package) as a standalone .docx", async () => {
		const translated = await translateOdt(bytesSource(odtBytes(OVERLINE)))

		if (!translated.ok) throw new Error(translated.message)

		const edited = await translationPackage(translated.translation)
		const converted = await convertOdtEditToDocx(edited)

		if (!converted.ok) throw new Error(converted.refusal.message)

		const written = await entries(converted.bytes)

		expect(leaks(written)).toEqual([])
		expect(written.get("word/document.xml")).toContain('<w:t xml:space="preserve">over</w:t>')
		expect(await convertOdtEditToDocx(encodeUtf8("x"))).toMatchObject({ ok: false, refusal: { reason: "notSource" } })
	})

	it("leaves text that reads like a marker alone", () => {
		const run = '<w:r w:rsidR="0000001A"><w:t>&lt;w:r w:rsidR="0000001A"&gt;</w:t></w:r>'
		const stripped = decodeUtf8(withoutOrigins(encodeUtf8(`<w:p>${run}<w:r w:rsidR="00000xyz"><w:t/></w:r></w:p>`)))

		expect(stripped).toBe('<w:p><w:r><w:t>&lt;w:r w:rsidR="0000001A"&gt;</w:t></w:r><w:r w:rsidR="00000xyz"><w:t/></w:r></w:p>')

		const none = encodeUtf8("<w:p><w:r><w:t>a</w:t></w:r></w:p>")

		expect(withoutOrigins(none)).toBe(none)
	})

	it("drops the translator's flow-with-text setting and counts it where floats are anchored", async () => {
		const converted = await convertText(odtBytes({ body: "<text:p>a</text:p>" }), "odt", "docx")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const written = await entries(converted.bytes)

		expect(written.get("word/settings.xml")).not.toContain("flow-with-text")
		expect(converted.lossy.features.map(feature => feature.kind)).not.toContain("floatsOnAnchorPage")

		// A paragraph-anchored frame: the translation asks for it to stay on its anchor's page and writes a wp:anchor.
		const floating = await convertText(
			odtBytes({
				automatic:
					'<style:style style:name="fr" style:family="graphic"><style:graphic-properties style:wrap="parallel" style:vertical-pos="from-top" style:vertical-rel="paragraph" style:horizontal-pos="left" style:horizontal-rel="paragraph"/></style:style>',
				body: '<text:p>Anchor<draw:frame draw:style-name="fr" text:anchor-type="paragraph" svg:y="0.5cm" svg:width="5cm" svg:height="2cm"><draw:text-box><text:p/></draw:text-box></draw:frame></text:p>'
			}),
			"odt",
			"docx"
		)

		if (!floating.ok) throw new Error(floating.refusal.message)

		const floated = await entries(floating.bytes)

		expect(floated.get("word/document.xml")).toContain("<wp:anchor")
		expect(floated.get("word/settings.xml")).not.toContain("flow-with-text")
		expect(floating.lossy.features).toContainEqual({ kind: "floatsOnAnchorPage", count: 1 })
	})

	it("writes a standalone package: revision ids, long bookmarks and their fields, header relationships", async () => {
		const longName = "attribute-xlink:href_element-text:section-source-and-more"
		const source = odtBytes({
			automatic:
				'<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:break-before="page"/></style:style>',
			body:
				'<text:tracked-changes><text:changed-region text:id="c1"><text:insertion><office:change-info><dc:creator>A</dc:creator><dc:date>2024-01-01T00:00:00</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes>' +
				`<text:p text:style-name="Standard"><text:bookmark text:name="${longName}"/>x<text:change-start text:change-id="c1"/>one</text:p><text:p>two<text:change-end text:change-id="c1"/><text:bookmark-ref text:reference-format="text" text:ref-name="${longName}">x</text:bookmark-ref></text:p>`,
			masters:
				'<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header><text:p><text:a xlink:type="simple" xlink:href="https://filen.io/">link</text:a></text:p></style:header></style:master-page>'
		})
		const converted = await convertText(source, "odt", "docx")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const written = await entries(converted.bytes)
		const body = written.get("word/document.xml") ?? ""

		const ids = [...body.matchAll(/<w:ins w:id="(\d+)"/gu)].map(match => match[1])

		// The two inserted runs and the paragraph mark the insertion runs over (§17.13.5.16).
		expect(ids.length).toBe(3)
		expect(new Set(ids).size).toBe(3)

		const names = [...body.matchAll(/<w:bookmarkStart w:id="\d+" w:name="([^"]*)"/gu)].map(match => match[1] ?? "")

		expect(names.every(name => name.length <= 40)).toBe(true)
		expect(body).not.toContain(longName)
		expect(body).toContain(`REF ${names[0] ?? ""} `)

		const header = [...written.keys()].find(name => /^word\/header\d+\.xml$/u.test(name))

		expect(header).toBeDefined()

		const headerXml = written.get(header ?? "") ?? ""
		const linkId = /<w:hyperlink r:id="([^"]+)"/u.exec(headerXml)?.[1]
		const rels = written.get(`word/_rels/${(header ?? "").slice("word/".length)}.rels`) ?? ""

		expect(linkId).toBeDefined()
		expect(rels).toContain(`Id="${linkId ?? ""}"`)
		expect(rels).toContain('Target="https://filen.io/"')
	})

	it("puts property children in schema order, the last of a repeated one kept, and font lists as their first family", () => {
		const parts = new Map([
			[
				"word/document.xml",
				encodeUtf8(
					`<w:document ${W}><w:body><w:p><w:pPr><w:pStyle w:val="A"/><w:pageBreakBefore/><w:keepNext/><w:pageBreakBefore w:val="0"/><w:rPr><w:vertAlign w:val="subscript"/><w:b/></w:rPr></w:pPr><w:r><w:rPr><w:sz w:val="20"/><w:rFonts w:ascii="'Liberation Serif', 'Times New Roman'"/><w:vertAlign w:val="superscript"/><w:vertAlign w:val="superscript"/></w:rPr><w:t>a</w:t></w:r></w:p></w:body></w:document>`
				)
			]
		])
		const lossy = new LossyCounts()

		standaloneParts(parts, lossy)

		expect(decodeUtf8(parts.get("word/document.xml") ?? new Uint8Array())).toBe(
			`<w:document ${W}><w:body><w:p><w:pPr><w:pStyle w:val="A"/><w:keepNext/><w:pageBreakBefore w:val="0"/><w:rPr><w:b/><w:vertAlign w:val="subscript"/></w:rPr></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Liberation Serif"/><w:sz w:val="20"/><w:vertAlign w:val="superscript"/></w:rPr><w:t>a</w:t></w:r></w:p></w:body></w:document>`
		)
	})

	it("puts a tracked change inside a hyperlink, and moves comment marks out of comments", () => {
		const parts = new Map([
			[
				"word/document.xml",
				encodeUtf8(
					`<w:document ${W}><w:body><w:p><w:commentRangeStart w:id="0"/><w:r><w:t>a</w:t></w:r><w:del w:id="9" w:author="X"><w:r><w:delText>b</w:delText></w:r><w:hyperlink r:id="rId1"><w:r><w:delText>c</w:delText></w:r></w:hyperlink></w:del></w:p></w:body></w:document>`
				)
			],
			[
				"word/comments.xml",
				encodeUtf8(
					`<w:comments ${W}><w:comment w:id="0"><w:p><w:r><w:t>x</w:t></w:r></w:p></w:comment><w:comment w:id="1"><w:p><w:r><w:t>y</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p></w:comment></w:comments>`
				)
			]
		])
		const lossy = new LossyCounts()

		standaloneParts(parts, lossy)

		const body = decodeUtf8(parts.get("word/document.xml") ?? new Uint8Array())

		expect(body).toContain(
			'<w:del w:id="1" w:author="X"><w:r><w:delText>b</w:delText></w:r></w:del><w:hyperlink r:id="rId1"><w:del w:id="2" w:author="X"><w:r><w:delText>c</w:delText></w:r></w:del></w:hyperlink>'
		)
		expect(body).toContain('<w:commentRangeStart w:id="0"/><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>')
		expect(decodeUtf8(parts.get("word/comments.xml") ?? new Uint8Array())).not.toMatch(/commentRange|commentReference/u)
		expect(lossy.report("odt", "docx").features).toEqual([{ kind: "commentRange", count: 2 }])
	})

	it("writes a field in a tracked deletion as a complex field inside it, also in a link", async () => {
		const converted = await convertText(
			odtBytes({
				automatic: '<style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>',
				body:
					'<text:tracked-changes><text:changed-region text:id="c1"><text:deletion><office:change-info><dc:creator>A</dc:creator><dc:date>2024-01-01T00:00:00</dc:date></office:change-info>' +
					'<text:p>page <text:span text:style-name="T1"><text:page-number>3</text:page-number></text:span> on <text:date>1 May</text:date>' +
					' see <text:bookmark-ref text:reference-format="text" text:ref-name="has space">h &amp; i</text:bookmark-ref>' +
					'<text:a xlink:type="simple" xlink:href="https://filen.io/">link <text:page-number>4</text:page-number></text:a></text:p>' +
					"</text:deletion></text:changed-region></text:tracked-changes>" +
					'<text:p><text:bookmark text:name="has space"/>a<text:change text:change-id="c1"/>b <text:page-number>5</text:page-number></text:p>'
			}),
			"odt",
			"docx"
		)

		if (!converted.ok) throw new Error(converted.refusal.message)

		const body = (await entries(converted.bytes)).get("word/document.xml") ?? ""
		const deletions = [...body.matchAll(/<w:del [^>]*>(.*?)<\/w:del>/gsu)].map(match => match[1] ?? "")
		const char = (type: string, rPr = ""): string => `<w:r>${rPr}<w:fldChar w:fldCharType="${type}"/></w:r>`
		const code = (instruction: string, rPr = ""): string =>
			`${char("begin", rPr)}<w:r>${rPr}<w:delInstrText xml:space="preserve"> ${instruction} </w:delInstrText></w:r>${char("separate", rPr)}`
		const bold = "<w:rPr><w:b/></w:rPr>"
		// A link that names no style looks as LibreOffice's do.
		const link = '<w:rPr><w:color w:val="000080"/><w:u w:val="single"/></w:rPr>'

		expect(deletions).toHaveLength(2)
		expect(deletions[0]).toContain(`${code("PAGE", bold)}<w:r>${bold}<w:delText>3</w:delText></w:r>${char("end", bold)}`)
		expect(deletions[0]).toContain(`${code("DATE")}<w:r><w:delText xml:space="preserve">1 May</w:delText></w:r>${char("end")}`)
		expect(deletions[0]).toContain(
			`${code("REF has_space \\h")}<w:r><w:delText xml:space="preserve">h &amp; i</w:delText></w:r>${char("end")}`
		)
		expect(deletions[1]).toContain(`${code("PAGE", link)}<w:r>${link}<w:delText>4</w:delText></w:r>${char("end", link)}`)
		expect(body).toMatch(/<w:hyperlink [^>]*><w:del /u)
		// Only the page number the document still holds.
		expect(body.match(/<w:fldSimple/gu)).toHaveLength(1)
		expect(body).toContain('<w:fldSimple w:instr=" PAGE "><w:r><w:t>5</w:t></w:r></w:fldSimple>')
		expect(invalid(body)).toEqual([])
		expect(await edited(converted.bytes)).toEqual({ locked: [], fields: ["PAGE", "DATE", "REF has_space \\h", "PAGE", "PAGE"] })

		const back = await convertText(converted.bytes, "docx", "odt")

		if (!back.ok) throw new Error(back.refusal.message)

		const content = (await entries(back.bytes)).get("content.xml") ?? ""

		expect(content.match(/<text:page-number\b/gu)).toHaveLength(3)
		expect(content.match(/<text:date\b/gu)).toHaveLength(1)
	})

	it("writes a field in a revision as one whatever its lock, content and depth, up to the paragraph", () => {
		const parts = new Map([
			[
				"word/document.xml",
				encodeUtf8(
					`<w:document ${W}><w:body><w:p><w:ins w:id="4" w:author="X"><w:fldSimple w:instr=" REF a &amp; b " w:fldLock="1"/></w:ins>` +
						'<w:del w:id="4" w:author="X"><w:fldSimple w:instr=" SEQ x "><w:r><w:t>1</w:t></w:r><w:hyperlink r:id="rId1"><w:r><w:t>c</w:t></w:r></w:hyperlink></w:fldSimple>' +
						'<w:r><w:pict><w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>2</w:t></w:r></w:fldSimple></w:p></w:pict></w:r></w:del>' +
						'<w:del w:id="4" w:author="X"><w:r><w:delInstrText> REF "b c" </w:delInstrText></w:r></w:del></w:p>' +
						'<w:p><w:bookmarkStart w:id="0" w:name="a"/><w:bookmarkStart w:id="1" w:name="b c"/></w:p></w:body></w:document>'
				)
			]
		])

		standaloneParts(parts, new LossyCounts())

		const body = decodeUtf8(parts.get("word/document.xml") ?? new Uint8Array())
		const char = (type: string): string => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`

		expect(body).toContain(
			'<w:ins w:id="1" w:author="X"><w:r><w:fldChar w:fldCharType="begin" w:fldLock="1"/></w:r>' +
				`<w:r><w:instrText xml:space="preserve"> REF a &amp; b </w:instrText></w:r>${char("separate")}${char("end")}</w:ins>`
		)
		expect(body).toContain(
			`<w:del w:id="2" w:author="X">${char("begin")}<w:r><w:delInstrText xml:space="preserve"> SEQ x </w:delInstrText></w:r>${char("separate")}` +
				'<w:r><w:delText>1</w:delText></w:r></w:del><w:hyperlink r:id="rId1"><w:del w:id="3" w:author="X"><w:r><w:delText>c</w:delText></w:r></w:del></w:hyperlink>' +
				`<w:del w:id="4" w:author="X">${char("end")}<w:r><w:pict><w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>2</w:t></w:r></w:fldSimple></w:p></w:pict></w:r></w:del>`
		)
		expect(body).toContain("<w:delInstrText> REF b_c </w:delInstrText>")
	})

	it("writes a field in a tracked insertion as a complex field inside it, also in a link", async () => {
		const converted = await convertText(
			odtBytes({
				automatic: '<style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>',
				body:
					'<text:tracked-changes><text:changed-region text:id="c1"><text:insertion><office:change-info><dc:creator>A</dc:creator><dc:date>2024-01-01T00:00:00</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes>' +
					'<text:p>a<text:change-start text:change-id="c1"/>new <text:span text:style-name="T1"><text:page-number>3</text:page-number></text:span>' +
					'<text:a xlink:type="simple" xlink:href="https://filen.io/">link <text:date>1 May</text:date></text:a>' +
					'<text:change-end text:change-id="c1"/>b <text:page-number>5</text:page-number></text:p>'
			}),
			"odt",
			"docx"
		)

		if (!converted.ok) throw new Error(converted.refusal.message)

		const body = (await entries(converted.bytes)).get("word/document.xml") ?? ""
		const inserted = (markup: string): string => `<w:ins w:id="#" w:author="A" w:date="2024-01-01T00:00:00">${markup}</w:ins>`
		const field = (instruction: string, result: string, rPr = ""): string =>
			inserted(
				`<w:r>${rPr}<w:fldChar w:fldCharType="begin"/></w:r><w:r>${rPr}<w:instrText xml:space="preserve"> ${instruction} </w:instrText></w:r>` +
					`<w:r>${rPr}<w:fldChar w:fldCharType="separate"/></w:r><w:r>${rPr}${result}</w:r><w:r>${rPr}<w:fldChar w:fldCharType="end"/></w:r>`
			)
		// A link that names no style looks as LibreOffice's do.
		const link = '<w:rPr><w:color w:val="000080"/><w:u w:val="single"/></w:rPr>'
		const ids = [...body.matchAll(/<w:ins w:id="(\d+)"/gu)].map(match => match[1])
		const plain = body.replace(/<w:ins w:id="\d+"/gu, '<w:ins w:id="#"')

		expect(plain).toContain(field("PAGE", "<w:t>3</w:t>", "<w:rPr><w:b/></w:rPr>"))
		expect(plain).toMatch(/<w:hyperlink [^>]*><w:ins /u)
		expect(plain).toContain(`${field("DATE", '<w:t xml:space="preserve">1 May</w:t>', link)}</w:hyperlink>`)
		expect(new Set(ids).size).toBe(ids.length)
		// Only the page number after the insertion.
		expect(body.match(/<w:fldSimple/gu)).toHaveLength(1)
		expect(invalid(body)).toEqual([])
		expect(await edited(converted.bytes)).toEqual({ locked: [], fields: ["PAGE", "DATE", "PAGE"] })

		const back = await convertText(converted.bytes, "docx", "odt")

		if (!back.ok) throw new Error(back.refusal.message)

		const content = (await entries(back.bytes)).get("content.xml") ?? ""

		expect(content.match(/<text:page-number\b/gu)).toHaveLength(2)
		expect(content.match(/<text:date\b/gu)).toHaveLength(1)
	})

	it("writes a field of several inserted runs in one insertion", () => {
		const run = (id: number, text: string): string =>
			`<w:ins w:id="${String(id)}" w:author="X" w:date="D"><w:r><w:t>${text}</w:t></w:r></w:ins>`
		const parts = new Map([
			[
				"word/document.xml",
				encodeUtf8(
					`<w:document ${W}><w:body><w:p><w:fldSimple w:instr=" PAGE " w:fldLock="1">${run(7, "1")}${run(8, "2")}</w:fldSimple></w:p></w:body></w:document>`
				)
			]
		])

		standaloneParts(parts, new LossyCounts())

		expect(decodeUtf8(parts.get("word/document.xml") ?? new Uint8Array())).toContain(
			'<w:p><w:ins w:id="1" w:author="X" w:date="D"><w:r><w:fldChar w:fldCharType="begin" w:fldLock="1"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>' +
				'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:t>2</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:ins></w:p>'
		)
	})

	it("keeps a field that is not one insertion of runs, or has no run, as it is", () => {
		const inserted = (id: number, author: string, content: string): string =>
			`<w:ins w:id="${String(id)}" w:author="${author}">${content}</w:ins>`
		const run = "<w:r><w:t>1</w:t></w:r>"
		const link = '<w:hyperlink w:anchor="a">'
		const field = (content: string): string => `<w:fldSimple w:instr=" PAGE ">${content}</w:fldSimple>`
		const fields =
			field(`${inserted(1, "X", run)}${run}`) +
			field(`${inserted(2, "X", run)}${inserted(3, "Y", run)}`) +
			field(`${link}${inserted(4, "X", run)}</w:hyperlink>`) +
			'<w:fldSimple w:instr=" PAGE "/>'
		const parts = new Map([["word/document.xml", encodeUtf8(`<w:document ${W}><w:body><w:p>${fields}</w:p></w:body></w:document>`)]])

		standaloneParts(parts, new LossyCounts())

		expect(decodeUtf8(parts.get("word/document.xml") ?? new Uint8Array())).toContain(fields)
	})

	it("deflates pictures of uncompressed formats, and stores those compressed already", async () => {
		const frame = (name: string): string =>
			`<text:p><draw:frame text:anchor-type="as-char" svg:width="2cm" svg:height="2cm"><draw:image xlink:href="Pictures/${name}"/></draw:frame></text:p>`
		const bmp = new Uint8Array(30_054)

		bmp.set([0x42, 0x4d, 0x66, 0x75, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, 40, 0, 0, 0, 100, 0, 0, 0, 100, 0, 0, 0, 1, 0, 24, 0])

		const png = new Uint8Array(1_000)

		png.set([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0
		])

		const source = odtBytes({
			body: frame("a.bmp") + frame("b.png"),
			extra: [
				{ name: "Pictures/a.bmp", data: bmp },
				{ name: "Pictures/b.png", data: png }
			]
		})
		const translated = await translateOdt(bytesSource(source))

		if (!translated.ok) throw new Error(translated.message)

		for (const converted of [
			await convertText(source, "odt", "docx"),
			await convertOdtEditToDocx(await translationPackage(translated.translation))
		]) {
			if (!converted.ok) throw new Error(converted.refusal.message)

			const archive = await ZipArchive.open(bytesSource(converted.bytes))
			const picture = archive.entries.find(entry => entry.name.endsWith(".bmp"))
			const compressed = archive.entries.find(entry => entry.name.endsWith(".png"))

			if (picture === undefined || compressed === undefined) throw new Error("a picture is missing")

			expect(picture.method).toBe(METHOD_DEFLATE)
			expect(picture.compressedSize).toBeLessThan(bmp.length / 10)
			expect(await archive.read(picture)).toEqual(bmp)
			expect(compressed.method).toBe(METHOD_STORED)
		}
	})

	it("writes the translator's field codes that would not update as their results", async () => {
		const source = odtBytes({
			body:
				'<text:p><text:bookmark text:name="has space"/>a<text:drop-down><text:label text:value="One"/>Pick</text:drop-down>' +
				'<text:variable-get text:name="v">7</text:variable-get><text:bookmark-ref text:reference-format="text" text:ref-name="missing">m</text:bookmark-ref>' +
				'<text:bookmark-ref text:reference-format="text" text:ref-name="has space">h</text:bookmark-ref></text:p>'
		})
		const converted = await convertText(source, "odt", "docx")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const body = (await entries(converted.bytes)).get("word/document.xml") ?? ""
		const instructions = [...body.matchAll(/w:instr="([^"]*)"/gu)].map(match => match[1]?.trim())

		expect(instructions).toEqual(["REF has_space \\h"])
		expect(body).toContain('<w:bookmarkStart w:id="1" w:name="has_space"/>')
		expect(body).toMatch(/Pick.*7.*m.*h/su)
		expect(converted.lossy.features).toContainEqual({ kind: "fieldAsText", count: 3 })
	})

	it("converts an RTF file to its .docx translation", async () => {
		const converted = await convertText(encodeUtf8("{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}\\f0 Hello {\\b world}\\par}"), "rtf", "docx")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const written = await entries(converted.bytes)

		expect(written.get("word/document.xml")).toMatch(/Hello.*world/su)
		expect(leaks(written)).toEqual([])
		expect(converted.lossy).toEqual({ from: "rtf", to: "docx", features: [] })
	})

	it("converts RTF saved under .doc as RTF", async () => {
		const converted = await convertText(encodeUtf8("{\\rtf1\\ansi Hi\\par}"), "doc", "docx")

		expect(converted.ok).toBe(true)
	})
})
