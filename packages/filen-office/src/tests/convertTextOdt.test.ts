import { describe, expect, it } from "vitest"
import { convertText } from "../core/convert/text/index"
import { LOWERED_NAMESPACES, LoweredIds, Lowering } from "../core/convert/text/lower"
import { standaloneParts } from "../core/convert/text/odtPackage"
import { LossyCounts } from "../core/convert/text/report"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { translateOdt } from "../core/odt/index"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { docxConvertServer } from "../dom/docx/convert"
import { buildDoc, plc, prl } from "./docFixtures"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { layOut, pageLines } from "./layoutFixtures"
import { odtLayout } from "./odtFixtures"

const WML = "application/vnd.openxmlformats-officedocument.wordprocessingml"
// A 1×1 PNG.
const PNG = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
	char => char.charCodeAt(0)
)

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:basedOn w:val="Normal"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
<w:style w:type="character" w:styleId="Strong"><w:name w:val="Strong"/><w:rPr><w:b/></w:rPr></w:style>
</w:styles>`

const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="\uF0B7"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr><w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/></w:rPr></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="(%1)"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`

function spec(body: string, extra: Partial<SyntheticDocx> = {}): SyntheticDocx {
	return {
		body,
		parts: [
			{ name: "word/styles.xml", contentType: `${WML}.styles+xml`, data: STYLES },
			{ name: "word/numbering.xml", contentType: `${WML}.numbering+xml`, data: NUMBERING },
			{ name: "word/media/image1.png", data: PNG },
			...(extra.parts ?? [])
		],
		relationships: [
			{ id: "rIdS", type: "styles", target: "styles.xml" },
			{ id: "rIdN", type: "numbering", target: "numbering.xml" },
			{ id: "rIdImg", type: "image", target: "media/image1.png" },
			{ id: "rIdLink", type: "hyperlink", target: "https://filen.io/", external: true },
			...(extra.relationships ?? [])
		],
		...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== "parts" && key !== "relationships"))
	}
}

async function odtParts(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
	const archive = await ZipArchive.open(bytesSource(bytes))
	const out = new Map<string, Uint8Array>()

	for (const entry of archive.entries) out.set(entry.name, await archive.read(entry))

	return out
}

// The text of each body paragraph as the ODT translator reads the written file back.
async function readBack(bytes: Uint8Array): Promise<string[]> {
	const translated = await translateOdt(bytesSource(bytes), { strict: true })

	if (!translated.ok) throw new Error(`${translated.reason}: ${translated.message}`)

	const document = translated.translation.parts.get("word/document.xml")
	const xml = document instanceof Uint8Array ? decodeUtf8(document) : ""

	return [...xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gu)].map(match =>
		[...(match[1] ?? "").matchAll(/<w:(t|delText)\b[^>]*>([^<]*)<\/w:\1>|<w:tab\/>/gu)]
			.map(run => (run[0] === "<w:tab/>" ? "\t" : (run[2] ?? "")))
			.join("")
	)
}

const PICTURE =
	'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="914400" cy="457200"/><wp:docPr id="1" name="Picture 1" descr="A dot"/>' +
	'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="dot.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
	'<pic:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'

describe("convertText docx → odt", () => {
	it("writes an ODF 1.3 text whose text reads back as the source's", async () => {
		const body =
			p("Title", '<w:pStyle w:val="Heading1"/>') +
			'<w:p><w:r><w:t xml:space="preserve">Plain </w:t></w:r><w:r><w:rPr><w:rStyle w:val="Strong"/></w:rPr><w:t>bold</w:t></w:r><w:r><w:t xml:space="preserve"> and </w:t></w:r><w:hyperlink r:id="rIdLink"><w:r><w:t>a link</w:t></w:r></w:hyperlink><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
			p("Bullet one", '<w:pStyle w:val="ListBullet"/>') +
			p("Bullet two", '<w:pStyle w:val="ListBullet"/>') +
			p("Letter", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>') +
			'<w:p><w:r><w:t>Before</w:t><w:br w:type="page"/><w:t>after</w:t></w:r></w:p>' +
			`<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/><w:gridSpan w:val="2"/></w:tcPr>${p("Wide")}</w:tc></w:tr><w:tr><w:tc>${p("A")}</w:tc><w:tc>${p("B")}</w:tc></w:tr></w:tbl>` +
			`<w:p>${PICTURE}<w:ins w:id="5" w:author="Ann" w:date="2024-01-02T03:04:05Z"><w:r><w:t>inserted</w:t></w:r></w:ins></w:p>` +
			`<w:sdt><w:sdtPr><w:alias w:val="Box"/></w:sdtPr><w:sdtContent>${p("In a control")}</w:sdtContent></w:sdt>` +
			'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>'
		const source = buildDocx(
			spec(body, {
				headers: {
					rIdH: '<w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
				},
				footnotes:
					'<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> A note.</w:t></w:r></w:p></w:footnote>'
			})
		)
		const converted = await convertText(source, "docx", "odt")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const parts = await odtParts(converted.bytes)
		const content = decodeUtf8(parts.get("content.xml") ?? new Uint8Array())
		const styles = decodeUtf8(parts.get("styles.xml") ?? new Uint8Array())
		const manifest = decodeUtf8(parts.get("META-INF/manifest.xml") ?? new Uint8Array())

		expect([...parts.keys()][0]).toBe("mimetype")
		expect(decodeUtf8(parts.get("mimetype") ?? new Uint8Array())).toBe("application/vnd.oasis.opendocument.text")
		expect(content).toContain('office:version="1.3"')
		// No internal placeholders or WordprocessingML reach the ODF streams.
		expect(content.includes("\u0002") || content.includes("\u0003")).toBe(false)
		expect(styles.includes("\u0002") || styles.includes("\u0003")).toBe(false)
		expect(content).not.toMatch(/<w:|w:val/u)
		expect(styles).not.toMatch(/<w:/u)
		// The heading's style, the bullet list (the Symbol bullet as Unicode) and the letter list (aa, bb...).
		expect(styles).toMatch(
			/<style:style style:name="Heading1" style:display-name="heading 1" style:family="paragraph" style:parent-style-name="Standard" style:next-style-name="Standard" style:default-outline-level="1">/u
		)
		expect(styles).toContain('text:bullet-char="•"')
		expect(styles).not.toContain('style:font-name="Symbol"')
		expect(styles).toContain('style:num-format="a" style:num-letter-sync="true" style:num-prefix="(" style:num-suffix=")"')
		expect(content).toMatch(
			/<text:list text:style-name="WWNum0"[^>]*><text:list-item><text:p[^>]*>Bullet one<\/text:p><\/text:list-item><text:list-item><text:p[^>]*>Bullet two/u
		)
		// The page break starts a paragraph of its own on a new page.
		expect(content).toMatch(/>Before<\/text:p><text:p text:style-name="(P\d+)">after<\/text:p>/u)
		expect(content).toContain('<text:note text:note-class="footnote" text:id="filen-footnote-1">')
		expect(content).toMatch(
			/<text:tracked-changes text:track-changes="false"><text:changed-region [^>]*><text:insertion><office:change-info><dc:creator>Ann<\/dc:creator><dc:date>2024-01-02T03:04:05<\/dc:date>/u
		)
		expect(content).toMatch(
			/<draw:frame [^>]*text:anchor-type="as-char" svg:width="2.54cm" svg:height="1.27cm"><draw:image xlink:href="Pictures\/1.png"[^>]*\/><svg:desc>A dot<\/svg:desc><\/draw:frame>/u
		)
		expect(manifest).toContain('manifest:full-path="Pictures/1.png" manifest:media-type="image/png"')
		expect(parts.get("Pictures/1.png")).toEqual(PNG)
		expect(styles).toMatch(
			/<style:header><text:p[^>]*>Page <text:page-number text:select-page="current">1<\/text:page-number><\/text:p><\/style:header>/u
		)
		expect(content).toContain('<text:a xlink:type="simple" xlink:href="https://filen.io/">a link</text:a>')

		expect(await readBack(converted.bytes)).toEqual([
			"Title",
			"Plain bold and a link",
			"Bullet one",
			"Bullet two",
			"Letter",
			"Before",
			"after",
			"Wide",
			"A",
			"B",
			"inserted",
			"In a control"
		])
		expect(converted.lossy.features).toEqual([{ kind: "contentControl", count: 1 }])
	})

	it("copies pictures as their compressed entries, never inflated and deflated again", async () => {
		// A picture that deflates well, so the source holds it compressed.
		const bitmap = new Uint8Array(64 * 1024).map((_, at) => at % 5)
		const source = buildDocx(
			spec(`<w:p>${PICTURE}</w:p><w:p>${PICTURE.replace("rIdImg", "rIdBmp")}</w:p>`, {
				parts: [{ name: "word/media/image2.bmp", data: bitmap }],
				relationships: [{ id: "rIdBmp", type: "image", target: "media/image2.bmp" }]
			})
		)
		const converted = await convertText(source, "docx", "odt")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const before = await ZipArchive.open(bytesSource(source))
		const after = await ZipArchive.open(bytesSource(converted.bytes))
		const raw = async (archive: ZipArchive, name: string): Promise<Uint8Array> => {
			const found = archive.get(name)

			if (found === undefined) throw new Error(`no ${name}`)

			return archive.raw(found)
		}
		const bmp = after.get("Pictures/2.bmp")

		expect(bmp?.compressedSize).toBeLessThan(bitmap.length)
		expect(await raw(after, "Pictures/2.bmp")).toEqual(await raw(before, "word/media/image2.bmp"))
		expect(await raw(after, "Pictures/1.png")).toEqual(await raw(before, "word/media/image1.png"))
		expect(bmp === undefined ? undefined : await after.read(bmp)).toEqual(bitmap)
		expect(decodeUtf8((await odtParts(converted.bytes)).get("META-INF/manifest.xml") ?? new Uint8Array())).toContain(
			'manifest:full-path="Pictures/2.bmp" manifest:media-type="image/bmp"'
		)
	})

	it("refuses a picture whose compressed entry does not match its CRC, never copying it raw", async () => {
		const bitmap = new Uint8Array(64 * 1024).map((_, at) => at % 5)
		const source = buildDocx(
			spec(`<w:p>${PICTURE.replace("rIdImg", "rIdBmp")}</w:p>`, {
				parts: [{ name: "word/media/image2.bmp", data: bitmap }],
				relationships: [{ id: "rIdBmp", type: "image", target: "media/image2.bmp" }]
			})
		)
		const archive = await ZipArchive.open(bytesSource(source))
		const picture = archive.get("word/media/image2.bmp")

		if (picture === undefined) throw new Error("no picture")

		const { dataOffset } = await archive.layout(picture)
		const damaged = source.slice()
		const at = dataOffset + Math.floor(picture.compressedSize / 2)

		damaged[at] = (damaged[at] ?? 0) ^ 0xff

		const converted = await convertText(damaged, "docx", "odt")

		expect(converted.ok).toBe(false)

		if (!converted.ok) expect(converted.refusal.reason).toBe("corrupt")
	})

	it("adds no empty paragraph for a page break at the start or end of a paragraph (as LibreOffice reads it)", async () => {
		const body =
			p("A") +
			'<w:p><w:r><w:br w:type="page"/></w:r><w:r><w:t>B</w:t></w:r></w:p>' +
			'<w:p><w:r><w:t>C</w:t></w:r><w:r><w:br w:type="page"/></w:r></w:p>' +
			p("D") +
			'<w:p><w:r><w:t>E</w:t><w:br w:type="page"/><w:t>F</w:t></w:r></w:p>'
		const converted = await convertText(buildDocx(spec(body)), "docx", "odt")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const content = decodeUtf8((await odtParts(converted.bytes)).get("content.xml") ?? new Uint8Array())
		const breaks = new Set(
			[...content.matchAll(/<style:style style:name="([^"]+)"[^>]*><style:paragraph-properties fo:break-before="page"\/>/gu)].map(
				match => match[1]
			)
		)
		const paragraphs = [...content.matchAll(/<text:p(?: text:style-name="([^"]*)")?(?:\/>|>([^<]*)<\/text:p>)/gu)].map(
			match => `${breaks.has(match[1]) ? "|" : ""}${match[2] ?? ""}`
		)

		expect(paragraphs).toEqual(["A", "|B", "C", "|D", "E", "|F"])
	})

	it("keeps a block's text where the emitter cannot write it, and counts it", async () => {
		const cells = Array.from({ length: 64 }, (_, k) => `<w:tc>${p(`c${String(k)}`)}</w:tc>`).join("")
		const grid = '<w:gridCol w:w="100"/>'.repeat(64)
		const converted = await convertText(
			buildDocx(spec(`<w:tbl><w:tblGrid>${grid}</w:tblGrid><w:tr>${cells}</w:tr></w:tbl>`)),
			"docx",
			"odt"
		)

		if (!converted.ok) throw new Error(converted.refusal.message)

		expect(converted.lossy.features).toContainEqual({ kind: "blockFormat", count: 1 })

		const content = decodeUtf8((await odtParts(converted.bytes)).get("content.xml") ?? new Uint8Array())

		// Every cell's text (the ODT reader shows 63 columns at most, so the written file is read directly).
		expect([...content.matchAll(/<text:p>(c\d+)<\/text:p>/gu)].map(match => match[1])).toEqual(
			Array.from({ length: 64 }, (_, k) => `c${String(k)}`)
		)
	})

	it("counts what it leaves out: macros, run properties, drawings (their text kept); a date field stays a field", async () => {
		const body =
			'<w:p><w:r><w:rPr><w:kern w:val="28"/></w:rPr><w:t>kerned</w:t></w:r></w:p>' +
			'<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> DATE \\@ "d MMMM yyyy" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>2 January 2024</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>' +
			`<w:p><w:r><w:pict><v:shape style="width:100pt;height:50pt"><v:textbox><w:txbxContent>${p("Boxed text")}</w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p>`
		const converted = await convertText(
			buildDocx(spec(body, { mainContentType: "application/vnd.ms-word.document.macroEnabled.main+xml" })),
			"docx",
			"odt"
		)

		if (!converted.ok) throw new Error(converted.refusal.message)

		expect(converted.lossy.features).toEqual([
			{ kind: "drawing", count: 1 },
			{ kind: "macros", count: 1 },
			{ kind: "runFormat", count: 1 }
		])
		expect(await readBack(converted.bytes)).toEqual(["kerned", "2 January 2024", "", "Boxed text"])
	})

	it("refuses what is not a .docx, and an aborted job", async () => {
		expect(await convertText(encodeUtf8("not a zip"), "docx", "odt")).toMatchObject({ ok: false, refusal: { reason: "notSource" } })
		expect(
			await convertText(buildDocx(spec(p("x"))), "docx", "odt", {
				turns: { signal: { aborted: true }, slicing: { pause: () => Promise.resolve(), sliceMs: 0, now: () => 0 } }
			})
		).toMatchObject({ ok: false, refusal: { reason: "aborted" } })
	})
})

async function converted(
	source: SyntheticDocx
): Promise<{ parts: Map<string, string>; features: readonly { kind: string; count: number }[] }> {
	const result = await convertText(buildDocx(source), "docx", "odt")

	if (!result.ok) throw new Error(result.refusal.message)

	const parts = new Map<string, string>()

	for (const [name, bytes] of await odtParts(result.bytes)) if (name.endsWith(".xml")) parts.set(name, decodeUtf8(bytes))

	return { parts, features: result.lossy.features }
}

const WPS = 'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"'
const LETTER = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>'
const TEXT_BOX = `<w:drawing><wp:anchor ${WPS} distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:extent cx="3000000" cy="1000000"/><wp:wrapNone/><wp:docPr id="1" name="TB"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:txbx><w:txbxContent>${p("item a", LETTER)}${p("item b", LETTER)}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>`

describe("convertText docx → odt: tracked changes, notes, protection and links", () => {
	it("writes a tracked deletion of a text box holding a list as well-formed content, its list named", async () => {
		const { parts } = await converted(
			spec(
				`<w:p><w:r><w:t>Before</w:t></w:r><w:del w:id="5" w:author="A" w:date="2020-01-01T00:00:00Z"><w:r>${TEXT_BOX}</w:r></w:del><w:r><w:t>After</w:t></w:r></w:p>${p("Later", LETTER)}`
			)
		)
		const content = parts.get("content.xml") ?? ""

		expect(content.includes("\u0002") || content.includes("\u0003")).toBe(false)
		expect(() => parseXml(encodeUtf8(content))).not.toThrow()
		expect(content).toMatch(
			/<text:tracked-changes text:track-changes="false"><text:changed-region [^>]*><text:deletion>[\s\S]*<text:list [^>]*xml:id="[^"]+"/u
		)
	})

	it("records a header's tracked changes in the header, each master page's copy under ids of its own", async () => {
		const section =
			'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>'
		const change = (kind: string, id: number, run: string): string =>
			`<w:${kind} w:id="${id}" w:author="Ann" w:date="2024-01-02T03:04:05Z"><w:r>${run}</w:r></w:${kind}>`
		const source = buildDocx(
			spec(
				`<w:p><w:pPr>${section}</w:pPr>${change("ins", 5, "<w:t>typed</w:t>")}</w:p>${p("Second")}${section.replace("11906", "12240")}`,
				{
					headers: {
						rIdH: `<w:p><w:r><w:t>Head</w:t></w:r>${change("ins", 6, "<w:t>added</w:t>")}${change("del", 7, '<w:rPr><w:color w:val="00FF00"/></w:rPr><w:delText>gone</w:delText>')}</w:p>`
					}
				}
			)
		)
		const converted = await convertText(source, "docx", "odt")

		if (!converted.ok) throw new Error(converted.refusal.message)

		const parts = await odtParts(converted.bytes)
		const content = decodeUtf8(parts.get("content.xml") ?? new Uint8Array())
		const styles = decodeUtf8(parts.get("styles.xml") ?? new Uint8Array())
		const headers = [...styles.matchAll(/<style:header>(.*?)<\/style:header>/gu)].map(match => match[1] ?? "")
		const ids = [...`${content}${styles}`.matchAll(/<text:changed-region xml:id="([^"]+)"/gu)].map(match => match[1])

		expect(headers).toHaveLength(2)

		for (const header of headers) {
			expect(header).toMatch(
				/^<text:tracked-changes><text:changed-region [^>]*><text:insertion>.*<text:deletion>.*gone.*<\/text:tracked-changes><text:p/u
			)

			const style = /<text:span text:style-name="([^"]+)">gone/u.exec(header)?.[1]

			expect(styles).toContain(`style:name="${style}"`)
		}

		expect(content.match(/<text:changed-region/gu)).toHaveLength(1)
		expect(new Set(ids).size).toBe(5)
		expect(await readBack(converted.bytes)).toContain("typed")
	})

	it("keeps an automatic style only a tracked deletion names, and none no markup names", async () => {
		const { parts } = await converted(
			spec(
				'<w:p><w:r><w:t>Before</w:t></w:r><w:del w:id="5" w:author="A" w:date="2020-01-01T00:00:00Z"><w:r><w:rPr><w:color w:val="00FF00"/></w:rPr><w:delText>gone</w:delText></w:r></w:del><w:r><w:t>After</w:t></w:r></w:p>'
			)
		)
		const content = parts.get("content.xml") ?? ""
		const automatic = /<office:automatic-styles>([\s\S]*?)<\/office:automatic-styles>/u.exec(content)?.[1] ?? ""
		const deleted = /<text:deletion>[\s\S]*?<\/text:deletion>/u.exec(content)?.[0] ?? ""
		const named = /<text:span text:style-name="([^"]+)">gone<\/text:span>/u.exec(deleted)?.[1]
		const defined = [...automatic.matchAll(/<style:style style:name="([^"]+)"/gu)].map(match => match[1])

		expect(named).toBeDefined()
		expect(automatic).toMatch(new RegExp(`<style:style style:name="${named ?? ""}" style:family="text">.*fo:color="#00ff00"`, "iu"))
		expect(defined.every(name => content.slice(content.indexOf("</office:automatic-styles>")).includes(`="${name ?? ""}"`))).toBe(true)
	})

	it("writes Word's footnote and endnote numbering as notes configurations, counting what has no form", async () => {
		const notes = (kind: "footnote" | "endnote"): string =>
			`<w:${kind} w:id="1"><w:p><w:r><w:${kind}Ref/></w:r><w:r><w:t xml:space="preserve"> a note</w:t></w:r></w:p></w:${kind}>`
		const body = (sectPr: string): string =>
			`<w:p><w:r><w:t>Text</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p><w:sectPr>${sectPr}</w:sectPr>`
		const configurations = (styles: string): string[] =>
			[...styles.matchAll(/<text:notes-configuration [^>]*\/>/gu)].map(match => match[0])
		const exact = await converted(
			spec(body('<w:footnotePr><w:numFmt w:val="lowerLetter"/><w:numRestart w:val="eachPage"/></w:footnotePr>'), {
				footnotes: notes("footnote"),
				endnotes: notes("endnote"),
				settings:
					'<w:footnotePr><w:numFmt w:val="decimal"/></w:footnotePr><w:endnotePr><w:numFmt w:val="upperRoman"/><w:numStart w:val="5"/></w:endnotePr>'
			})
		)

		// The section's settings win over the document's; a start other than 1 is counted from 0, as LibreOffice reads it.
		expect(configurations(exact.parts.get("styles.xml") ?? "")).toEqual([
			'<text:notes-configuration text:note-class="footnote" style:num-format="a" style:num-letter-sync="true" text:footnotes-position="page" text:start-numbering-at="page"/>',
			'<text:notes-configuration text:note-class="endnote" style:num-format="I" text:start-value="4"/>'
		])
		expect(exact.features).toEqual([])

		const approximated = await converted(
			spec(
				body(
					'<w:footnotePr><w:pos w:val="beneathText"/><w:numFmt w:val="chicago"/><w:numRestart w:val="eachSect"/></w:footnotePr><w:endnotePr><w:pos w:val="sectEnd"/></w:endnotePr>'
				),
				{ footnotes: notes("footnote"), endnotes: notes("endnote") }
			)
		)

		expect(configurations(approximated.parts.get("styles.xml") ?? "")).toEqual([
			'<text:notes-configuration text:note-class="footnote" style:num-format="1" text:footnotes-position="text" text:start-numbering-at="chapter"/>',
			'<text:notes-configuration text:note-class="endnote" style:num-format="i"/>'
		])
		expect(approximated.features).toEqual([{ kind: "noteSettings", count: 3 }])

		const atEnd = await converted(
			spec(body('<w:footnotePr><w:pos w:val="docEnd"/></w:footnotePr>'), { footnotes: notes("footnote"), endnotes: notes("endnote") })
		)

		expect(configurations(atEnd.parts.get("styles.xml") ?? "")[0]).toContain('text:footnotes-position="document"')
		expect(atEnd.features).toEqual([])
	})

	it("writes highlighting over a shading as the one background", async () => {
		const run = (highlight: string): string =>
			`<w:p><w:r><w:rPr><w:highlight w:val="${highlight}"/><w:shd w:val="clear" w:color="auto" w:fill="FF0000"/></w:rPr><w:t>x</w:t></w:r></w:p>`
		const background = async (highlight: string): Promise<string | undefined> =>
			/fo:background-color="([^"]*)"/u.exec((await converted(spec(run(highlight)))).parts.get("content.xml") ?? "")?.[1]

		expect(await background("yellow")).toBe("#ffff00")
		expect(await background("none")).toBe("#ff0000")
	})

	it("keeps read-only protection, forms protection and Track Changes as LibreOffice does, counting what has no form", async () => {
		const settings = (xml: string): string =>
			xml.match(/<config:config-item-set config:name="ooo:configuration-settings">[\s\S]*?<\/config:config-item-set>/u)?.[0] ?? ""
		const readOnly = await converted(
			spec(p("Locked"), { settings: '<w:documentProtection w:edit="readOnly" w:enforcement="1"/><w:trackRevisions/>' })
		)

		expect(settings(readOnly.parts.get("settings.xml") ?? "")).toContain(
			'<config:config-item config:name="LoadReadonly" config:type="boolean">true</config:config-item>'
		)
		// LibreOffice reads the set's name as a qualified name.
		expect(readOnly.parts.get("settings.xml")).toContain('xmlns:ooo="http://openoffice.org/2004/office"')
		expect(readOnly.parts.get("content.xml")).toContain('<text:tracked-changes text:track-changes="true"/>')
		expect(readOnly.features).toEqual([])

		// Forms protection: ProtectForm, and each section Word protects (all but those with w:formProt off) a protected section.
		const forms = await converted(
			spec(
				`<w:p><w:pPr><w:sectPr><w:formProt w:val="0"/></w:sectPr></w:pPr><w:r><w:t>Free</w:t></w:r></w:p>${p("Locked")}<w:sectPr/>`,
				{
					settings: '<w:documentProtection w:edit="forms" w:enforcement="1"/>'
				}
			)
		)
		const content = forms.parts.get("content.xml") ?? ""

		expect(settings(forms.parts.get("settings.xml") ?? "")).toContain(
			'<config:config-item config:name="ProtectForm" config:type="boolean">true</config:config-item>'
		)
		expect(content).toMatch(
			/<text:p[^>]*>Free<\/text:p><text:section text:name="[^"]+" text:protected="true"><text:p[^>]*>Locked<\/text:p><\/text:section>/u
		)
		expect(() => parseXml(encodeUtf8(content))).not.toThrow()
		expect(forms.features).toEqual([])

		// What ODF holds no form for: comments-only editing, a password, an editable range; unenforced protection is none.
		const comments = await converted(spec(p("Locked"), { settings: '<w:documentProtection w:edit="comments" w:enforcement="1"/>' }))
		const password = await converted(
			spec(
				'<w:p><w:r><w:t>Locked</w:t></w:r><w:permStart w:id="1" w:edGrp="everyone"/><w:r><w:t>free</w:t></w:r><w:permEnd w:id="1"/></w:p>',
				{
					settings:
						'<w:documentProtection w:edit="readOnly" w:enforcement="1" w:cryptProviderType="rsaAES" w:cryptAlgorithmClass="hash" w:cryptAlgorithmType="typeAny" w:cryptAlgorithmSid="14" w:cryptSpinCount="100000" w:hash="oYUhnRSm+XHtRUzWvE6CO+f+b6Poo1K+Lvfb9bCIkIwxtmabNieIN7lxTaRfbYFaLurTi/W1d+fsH55dIt7VSg==" w:salt="l35GbpzSqi3r6QltK5QyFw=="/>'
				}
			)
		)
		const unenforced = await converted(spec(p("Open"), { settings: '<w:documentProtection w:edit="readOnly" w:enforcement="0"/>' }))

		expect(comments.features).toEqual([{ kind: "documentProtection", count: 1 }])
		expect(password.features).toEqual([{ kind: "documentProtection", count: 2 }])
		expect(settings(password.parts.get("settings.xml") ?? "")).toContain('"LoadReadonly" config:type="boolean">true<')
		expect(unenforced.parts.get("settings.xml")).not.toContain("LoadReadonly")
		expect(unenforced.features).toEqual([])
	})

	it("writes the layout compatibility settings LibreOffice's Word import sets, so a reader fills in none of an old document's", async () => {
		const MODE = '<w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/>'
		const items = async (settings?: string): Promise<Map<string | undefined, string>> =>
			new Map(
				[
					...(
						(await converted(spec(p("Text"), settings === undefined ? {} : { settings }))).parts.get("settings.xml") ?? ""
					).matchAll(/<config:config-item config:name="([^"]+)" config:type="([^"]+)">([^<]*)</gu)
				].map(match => [match[1], `${match[2] ?? ""} ${match[3] ?? ""}`])
			)
		const word2013 = await items(`<w:compat>${MODE}</w:compat>`)

		// A set missing these reads as a document from before them: no external leading, the former line spacing,
		// printer metrics.
		expect(word2013.get("AddExternalLeading")).toBe("boolean true")
		expect(word2013.get("UseFormerLineSpacing")).toBe("boolean false")
		expect(word2013.get("UseFormerObjectPositioning")).toBe("boolean false")
		expect(word2013.get("UseFormerTextWrapping")).toBe("boolean false")
		expect(word2013.get("AddParaTableSpacingAtStart")).toBe("boolean true")
		expect(word2013.get("PrinterIndependentLayout")).toBe("string high-resolution")
		expect(word2013.get("UseOldPrinterMetrics")).toBe("boolean false")
		// Word's layout: tab stops from the margin, its table and wrapping rules.
		expect(word2013.get("TabsRelativeToIndent")).toBe("boolean false")
		expect(word2013.get("TableRowKeep")).toBe("boolean true")
		expect(word2013.get("TabOverMargin")).toBe("boolean false")
		expect(word2013.size).toBe(57)
		// What is no layout: the printer, the session, protection unless set.
		expect(word2013.has("PrinterName")).toBe(false)
		expect(word2013.has("Rsid")).toBe(false)
		expect(word2013.has("LoadReadonly")).toBe(false)

		// Before Word 2013's layout (an earlier compatibility mode, or none), and each compatibility option LibreOffice
		// keeps; an option set off is none.
		const changed = (from: Map<string | undefined, string>): Record<string, string> =>
			Object.fromEntries([...from].filter(([name, value]) => word2013.get(name) !== value))
		const earlier = { AddFrameOffsets: "boolean true", MsWordCompMinLineHeightByFly: "boolean true", TabOverMargin: "boolean true" }

		expect(changed(await items(""))).toEqual(earlier)
		// Without a settings part LibreOffice keeps fixed paragraph spacing for HTML auto spacing too.
		expect(changed(await items())).toEqual({ ...earlier, AddParaTableSpacing: "boolean true" })
		expect(changed(await items(`<w:compat>${MODE.replace('"15"', '"14"')}</w:compat>`))).toEqual(earlier)
		expect(
			changed(
				await items(
					`<w:gutterAtTop/><w:compat><w:noLeading/><w:usePrinterMetrics/><w:doNotExpandShiftReturn/><w:doNotUseHTMLParagraphAutoSpacing/><w:spaceForUL/>${MODE}</w:compat>`
				)
			)
		).toEqual({
			AddExternalLeading: "boolean false",
			PrinterIndependentLayout: "string disabled",
			DoNotJustifyLinesWithManualBreak: "boolean true",
			AddParaTableSpacing: "boolean true",
			GutterAtTop: "boolean true"
		})
		expect(
			changed(await items(`<w:compat><w:noLeading w:val="0"/><w:doNotExpandShiftReturn w:val="false"/>${MODE}</w:compat>`))
		).toEqual({})
	})

	it("joins a Word 97–2003 document's protection report with what the OpenDocument text keeps", async () => {
		const server = docxConvertServer({ pause: () => Promise.resolve(), sliceMs: 1_000_000, now: () => 0 })
		const doc = async (setup: (dop: Uint8Array) => void): Promise<Uint8Array> => {
			const dop = new Uint8Array(616)

			setup(dop)

			return buildDoc({ pieces: [{ text: "x\r" }], structures: { dop }, nFib: 0x10d })
		}
		// Forms protection (Dop2003's iDocProtCur 2, enforced) with a password: kept, its password not.
		const forms = await server.convert(
			1,
			await doc(dop => {
				new DataView(dop.buffer).setUint32(78, 0x1234_5678, true)
				dop[598] = 0x08 | (2 << 4)
			}),
			"doc",
			"odt"
		)
		// Comments-only editing: the .docx keeps it, the OpenDocument text does not.
		const comments = await server.convert(1, await doc(dop => (dop[598] = 0x08 | (1 << 4))), "doc", "odt")

		if (!forms.ok || !comments.ok) throw new Error("refused")

		expect(forms.lossy.features).toEqual([{ kind: "passwordProtection", count: 1 }])
		expect(decodeUtf8((await odtParts(forms.bytes)).get("settings.xml") ?? new Uint8Array())).toContain(
			'"ProtectForm" config:type="boolean">true<'
		)
		expect(comments.lossy.features).toEqual([{ kind: "documentProtection", count: 1 }])
	})

	it("numbers a list from 0 as Word does, counting a deeper level that restarts at 1 (ODF level styles start at 1)", async () => {
		const level = (ilvl: number): string =>
			`<w:lvl w:ilvl="${String(ilvl)}"><w:start w:val="0"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%${String(ilvl + 1)}."/></w:lvl>`
		const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0">${level(0)}${level(1)}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`
		const { parts, features } = await converted({
			body: p("Zero", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'),
			parts: [{ name: "word/numbering.xml", contentType: `${WML}.numbering+xml`, data: numbering }],
			relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
		})

		expect(parts.get("styles.xml")).toMatch(/<text:list-level-style-number text:level="1" style:num-format="1"/u)
		expect(parts.get("styles.xml")).not.toMatch(/text:start-value="0"/u)
		expect(parts.get("content.xml")).toMatch(/<text:list-item text:start-value="0"><text:p[^>]*>Zero</u)
		expect(features).toEqual([{ kind: "listFormat", count: 1 }])
	})

	it("writes Word's alphabet formats as the LibreOffice sequences closest to Word's labels", async () => {
		const formats: readonly (readonly [string, string])[] = [
			["arabicAlpha", "أ, ب, ت, ..."],
			["arabicAbjad", "ا, ب, ج, ..."],
			["thaiLetters", "ก, ข, ค, ..."],
			["hebrew2", "א, ב, ג, ..."],
			["russianLower", "а, б, .., аа, бб, ... (ru)"],
			["russianUpper", "А, Б, .., Аа, Бб, ... (ru)"],
			["hindiNumbers", "१, २, ३, ..."],
			["chosung", "ㄱ, ㄴ, ㄷ, ..."],
			["ganada", "가, 나, 다, ..."],
			["aiueo", "ｱ, ｲ, ｳ, ..."],
			["aiueoFullWidth", "ア, イ, ウ, ..."],
			["iroha", "ｲ, ﾛ, ﾊ, ..."],
			["irohaFullWidth", "イ, ロ, ハ, ..."],
			["koreanCounting", "일, 이, 삼, ..."],
			["koreanDigital", "일, 이, 삼, ... (ko-x-digital)"],
			["koreanDigital2", "一, 二, 三, ... (ko)"],
			["japaneseCounting", "一, 二, 三, ..."],
			["chineseCounting", "一, 二, 三, ..."],
			["taiwaneseCounting", "一, 二, 三, ..."],
			["taiwaneseCountingThousand", "一, 二, 三, ..."],
			["chineseCountingThousand", "一, 二, 三, ..."],
			["decimalFullWidth", "1, 2, 3, ..."],
			["decimalFullWidth2", "1, 2, 3, ..."]
		]

		for (const [word, odf] of formats) {
			const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${word}"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`
			const { parts, features } = await converted({
				body: p("Item", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'),
				parts: [{ name: "word/numbering.xml", contentType: `${WML}.numbering+xml`, data: numbering }],
				relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
			})

			expect(parts.get("styles.xml"), word).toContain(`text:level="1" style:num-format="${odf}" style:num-suffix="."`)
			expect(features, word).toEqual([])
		}
	})

	it("writes Word's letters with style:num-letter-sync, LibreOffice's Latin sequences without", async () => {
		const formats: readonly (readonly [string, string | undefined, string])[] = [
			["lowerLetter", undefined, 'style:num-format="a" style:num-letter-sync="true"'],
			["upperLetter", undefined, 'style:num-format="A" style:num-letter-sync="true"'],
			["lowerLetter", "a, b, .., aa, ab, ...", 'style:num-format="a" style:num-suffix'],
			["upperLetter", "A, B, .., AA, AB, ...", 'style:num-format="A" style:num-suffix']
		]

		for (const [word, sequence, expected] of formats) {
			const numFmt = `<w:numFmt w:val="${word}"${sequence === undefined ? "" : ` w:format="${sequence}"`}/>`
			const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/>${numFmt}<w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`
			const { parts } = await converted({
				body: p("Item", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'),
				parts: [{ name: "word/numbering.xml", contentType: `${WML}.numbering+xml`, data: numbering }],
				relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
			})

			expect(parts.get("styles.xml"), `${word} ${sequence ?? ""}`).toContain(`text:level="1" ${expected}`)
		}
	})

	it("writes a custom number format, wrapped in markup compatibility or not, and counts one with no counterpart, in decimal with its label", async () => {
		const custom = (pattern: string): string => `<w:numFmt w:val="custom" w:format="${pattern}"/>`
		const wrapped = (pattern: string): string =>
			`<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><mc:Choice Requires="w14">${custom(pattern)}</mc:Choice><mc:Fallback><w:numFmt w:val="decimal"/></mc:Fallback></mc:AlternateContent>`
		const lost = [{ kind: "listFormat", count: 1 }]

		for (const [numFmt, expected, counted] of [
			// ODF's own names, which are none of Word's.
			[custom("1, 2, 3, ..."), "1", lost],
			[custom("1st"), "1", lost],
			[wrapped("0001, 0002, 0003, ..."), "0001, 0002, 0003, ...", []],
			[custom("0001, 0002, 0003, ..."), "0001, 0002, 0003, ...", []],
			[wrapped("01, 02, 03, ..."), "01, 02, 03, ...", []],
			[custom("01, 02, 03, ..."), "01, 02, 03, ...", []],
			[custom("\uff11, \uff12, \uff13, ..."), "1, 2, 3, ...", []],
			[custom("1st, 2nd, 3rd, ..."), "1st", []],
			[custom("*, †, ‡, ..."), "*, †, ‡, §, **, ††, ...", []],
			[wrapped("α, β, γ, ..."), "1", lost],
			[custom("A, Ç, Ğ, ..."), "1", lost],
			['<w:numFmt w:val="decimalEnclosedParen"/>', "1", lost]
		] as const) {
			const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/>${numFmt}<w:lvlText w:val="[%1]"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`
			const { parts, features } = await converted({
				body: p("Item", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'),
				parts: [{ name: "word/numbering.xml", contentType: `${WML}.numbering+xml`, data: numbering }],
				relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
			})

			expect(parts.get("styles.xml"), numFmt).toContain(
				`text:level="1" style:num-format="${expected}" style:num-prefix="[" style:num-suffix="]"`
			)
			expect(parts.get("styles.xml"), numFmt).toContain('fo:margin-left="36pt" fo:text-indent="-18pt"')
			expect(features, numFmt).toEqual(counted)
		}
	})

	it("puts a list item's text where its paragraph does when that clears its level's tab stop", async () => {
		const numbering =
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:pPr><w:tabs><w:tab w:val="num" w:pos="1440"/></w:tabs><w:ind w:left="1440" w:hanging="720"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>'
		const item = (indent: string): string =>
			p(
				"Item",
				`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:tabs><w:tab w:val="clear" w:pos="1440"/></w:tabs><w:ind ${indent}/>`
			)
		const bytes = buildDocx({
			body: item('w:left="0" w:firstLine="0"') + item('w:left="2160" w:hanging="1440"'),
			parts: [{ name: "word/numbering.xml", contentType: `${WML}.numbering+xml`, data: numbering }],
			relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
		})
		const result = await convertText(bytes, "docx", "odt")

		if (!result.ok) throw new Error(result.refusal.message)

		const [docx, odt] = [await layOut(bytes), (await odtLayout(result.bytes)).layout].map(layout =>
			pageLines(layout, 0).map(line => [Math.round(line.x), Math.round(line.width)])
		)

		expect(odt).toHaveLength(2)
		expect(odt).toEqual(docx)
	})

	it("writes a letter level whose label shows no number with an empty style:num-format and no letter sync", async () => {
		const numbering =
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="Note:"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>'
		const { parts, features } = await converted({
			body: p("Item", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'),
			parts: [{ name: "word/numbering.xml", contentType: `${WML}.numbering+xml`, data: numbering }],
			relationships: [{ id: "rIdN", type: "numbering", target: "numbering.xml" }]
		})
		const styles = parts.get("styles.xml") ?? ""

		expect(styles).toContain('text:level="1" style:num-format="" style:num-prefix="Note:"')
		expect(styles).not.toContain("num-letter-sync")
		expect(features).toEqual([])
	})

	it("writes link targets as URIs (RFC 3986), keeping a link that cannot be one as its text, counted", async () => {
		const link = (id: string, text: string): string => `<w:hyperlink r:id="${id}"><w:r><w:t>${text}</w:t></w:r></w:hyperlink>`
		const targets = [
			"&quot;http://example.com/",
			"http://example.com/a b/ü?q=[1]",
			"#A#B",
			"G:\\dir\\f.xls#R",
			"mailto:",
			"https://[::1]:80/x",
			"https://example.com/page.htm"
		]
		const { parts, features } = await converted(
			spec(
				`<w:p>${targets.map((_, k) => link(`rIdT${String(k)}`, `t${String(k)}`)).join("")}` +
					// An external link that also names a place in its target, and a HYPERLINK field naming both.
					'<w:hyperlink r:id="rIdT6" w:anchor="a b#1%"><w:r><w:t>t7</w:t></w:r></w:hyperlink>' +
					'<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> HYPERLINK "https://example.com/f.htm" \\l "p 2" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>t8</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>' +
					// A field's quoted text holds a backslash or quotation mark escaped by a backslash; a fragment's escapes stay.
					'<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> HYPERLINK "file:///C:\\\\d\\\\a\\&quot;b.xls" \\l "S!A1#%20" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>t9</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>',
				{
					relationships: targets.map((target, k) => ({ id: `rIdT${String(k)}`, type: "hyperlink", target, external: true }))
				}
			)
		)
		const hrefs = [...(parts.get("content.xml") ?? "").matchAll(/<text:a [^>]*xlink:href="([^"]*)">(t\d)</gu)].map(match => [
			match[2],
			match[1]
		])

		expect(hrefs).toEqual([
			["t0", "./%22http://example.com/"],
			["t1", "http://example.com/a%20b/%C3%BC?q=%5B1%5D"],
			["t2", "#A%23B"],
			["t3", "file:///G:/dir/f.xls#R"],
			["t5", "https://[::1]:80/x"],
			["t6", "https://example.com/page.htm"],
			["t7", "https://example.com/page.htm#a%20b%231%25"],
			["t8", "https://example.com/f.htm#p%202"],
			["t9", "file:///C:%5Cd%5Ca%22b.xls#S!A1%23%20"]
		])
		expect(parts.get("content.xml")).toMatch(/>t4</u)
		expect(features).toEqual([{ kind: "linkTarget", count: 1 }])
	})
})

const BEGIN = '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
const SEPARATE = '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
const END = '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
const instruction = (code: string): string => `<w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r>`
const inserted = (markup: string, id: number): string =>
	`<w:ins w:id="${String(id)}" w:author="A" w:date="2024-01-01T00:00:00Z">${markup}</w:ins>`

describe("convertText docx → odt: fields across inline elements", () => {
	it("keeps the result of a field whose separator and end sit in different changes as text, counted", async () => {
		for (const code of ["PAGE", 'HYPERLINK "https://filen.io/"']) {
			const { parts, features } = await converted(
				spec(
					`<w:p>${inserted(BEGIN, 1)}${inserted(instruction(code), 2)}${inserted(SEPARATE, 3)}${inserted("<w:r><w:t>1</w:t></w:r>", 4)}${inserted(END, 5)}</w:p>`
				)
			)
			const content = parts.get("content.xml") ?? ""

			expect(() => parseXml(encodeUtf8(content))).not.toThrow()
			expect(content).toMatch(/>1</u)
			expect(content).not.toContain("text:page-number")
			expect(content).not.toContain("<text:a ")
			expect(features).toEqual([{ kind: "field", count: 1 }])
		}
	})

	it("keeps the result of a field that starts inside a hyperlink and ends outside it as text", async () => {
		const { parts, features } = await converted(
			spec(
				`<w:p><w:hyperlink r:id="rIdLink">${BEGIN}${instruction("PAGE")}${SEPARATE}<w:r><w:t>2</w:t></w:r></w:hyperlink>${END}</w:p>`
			)
		)
		const content = parts.get("content.xml") ?? ""

		expect(() => parseXml(encodeUtf8(content))).not.toThrow()
		expect(content).toContain('<text:a xlink:type="simple" xlink:href="https://filen.io/">2</text:a>')
		expect(features).toEqual([{ kind: "field", count: 1 }])
	})

	it("still writes a field wholly inside one change as a field", async () => {
		const { parts, features } = await converted(
			spec(`<w:p>${inserted(`${BEGIN}${instruction("PAGE")}${SEPARATE}<w:r><w:t>3</w:t></w:r>${END}`, 1)}</w:p>`)
		)

		expect(parts.get("content.xml")).toMatch(/<text:page-number text:select-page="current">3<\/text:page-number>/u)
		expect(features).toEqual([])
	})

	it("converts a Word 97–2003 document's tracked inserted PAGE field (each field character its own w:ins)", async () => {
		const insert = prl.toggle(0x0801, 1)
		const special = [...prl.toggle(0x0855, 1), ...insert]
		const doc = await buildDoc({
			pieces: [{ text: "\u0013 PAGE \u00141\u0015\r" }],
			runs: [
				{ start: 0, end: 1, grpprl: special },
				{ start: 1, end: 7, grpprl: insert },
				{ start: 7, end: 8, grpprl: special },
				{ start: 8, end: 9, grpprl: insert },
				{ start: 9, end: 10, grpprl: special }
			],
			structures: {
				plcfFldMom: plc(
					[0, 7, 9, 11],
					[
						[0x13, 33],
						[0x14, 0],
						[0x15, 0x80]
					]
				)
			}
		})
		const docx = await convertText(doc, "doc", "docx")

		if (!docx.ok) throw new Error(docx.refusal.message)

		expect(decodeUtf8((await odtParts(docx.bytes)).get("word/document.xml") ?? new Uint8Array())).toMatch(
			/<w:ins [^>]*><w:r>(?:<w:rPr>.*?<\/w:rPr>)?<w:fldChar w:fldCharType="separate"\/>/u
		)

		const odt = await convertText(docx.bytes, "docx", "odt")

		if (!odt.ok) throw new Error(odt.refusal.message)

		const content = decodeUtf8((await odtParts(odt.bytes)).get("content.xml") ?? new Uint8Array())

		expect(() => parseXml(encodeUtf8(content))).not.toThrow()
		expect(content).toMatch(/>1</u)
		expect(odt.lossy.features).toContainEqual({ kind: "field", count: 1 })
	})

	it("keeps the result of a PAGE field that a page break splits as text, counted", async () => {
		const { parts, features } = await converted(
			spec(`<w:p>${BEGIN}${instruction("PAGE")}${SEPARATE}<w:r><w:t>1</w:t><w:br w:type="page"/><w:t>2</w:t></w:r>${END}</w:p>`)
		)
		const content = parts.get("content.xml") ?? ""

		expect(() => parseXml(encodeUtf8(content))).not.toThrow()
		expect(content).toMatch(/>1</u)
		expect(content).toMatch(/>2</u)
		expect(content).not.toContain("text:page-number")
		expect(features).toEqual([{ kind: "field", count: 1 }])
	})

	it("lowers a story with many unclosed fields in time linear in its size", () => {
		const pair = '<w:r><w:fldChar w:fldCharType="begin"/><w:fldChar w:fldCharType="separate"/></w:r>'
		const document = parseXml(
			encodeUtf8(
				`<w:document ${LOWERED_NAMESPACES}><w:body><w:p>${pair.repeat(100_000)}${"<w:r><w:t>x</w:t></w:r>".repeat(10_000)}</w:p></w:body></w:document>`
			)
		)
		const lowering = new Lowering(new LossyCounts(), new LoweredIds(), undefined)
		const { blocks } = lowering.openBody(document, { relationship: () => undefined })
		const started = performance.now()
		const { xml } = lowering.lowerBlocks(blocks, true)

		expect(performance.now() - started).toBeLessThan(2000)
		expect(xml.split("<w:t ").length - 1).toBe(10_000)
	})
})

describe("convertText docx → odt: spacing, escaping", () => {
	it("writes a style's automatic spacing as a paragraph's (14 pt before and after), its line spacing kept, counted", async () => {
		const spacing =
			'<w:spacing w:before="100" w:beforeAutospacing="1" w:after="100" w:afterAutospacing="1" w:line="360" w:lineRule="auto"/>'
		const styles = STYLES.replace(
			"</w:styles>",
			`<w:style w:type="paragraph" w:styleId="NormalWeb"><w:name w:val="Normal (Web)"/><w:basedOn w:val="Normal"/><w:pPr>${spacing}</w:pPr></w:style></w:styles>`
		)
		const { parts, features } = await converted({
			body:
				p("Web", '<w:pStyle w:val="NormalWeb"/>') +
				p("Direct", spacing) +
				'<w:p><w:r><w:rPr><w:spacing w:val="20"/></w:rPr><w:t>Spaced</w:t></w:r></w:p>',
			parts: [{ name: "word/styles.xml", contentType: `${WML}.styles+xml`, data: styles }],
			relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
		})
		const style = /<style:style style:name="NormalWeb"[^>]*>(.*?)<\/style:style>/u.exec(parts.get("styles.xml") ?? "")?.[1] ?? ""
		const content = parts.get("content.xml") ?? ""

		expect(style).toContain('fo:margin-top="14pt"')
		expect(style).toContain('fo:margin-bottom="14pt"')
		expect(style).toContain('fo:line-height="150%"')
		expect(content).toContain('<style:paragraph-properties fo:line-height="150%" fo:margin-bottom="14pt" fo:margin-top="14pt"/>')
		expect(content).toContain('fo:letter-spacing="1pt"')
		expect(features).toEqual([{ kind: "paragraphFormat", count: 4 }])
	})

	it("keeps line breaks and tabs in a picture's description", async () => {
		const { parts } = await converted(spec(`<w:p>${PICTURE.replace('descr="A dot"', 'descr="Line one&#10;Line two&#9;end"')}</w:p>`))

		expect(parts.get("content.xml")).toContain("<svg:desc>Line one\nLine two\tend</svg:desc>")
	})

	it("converts a paragraph split by a page break whose properties hold a value with '/>'", async () => {
		const { parts } = await converted(
			spec('<w:p><w:pPr><w:keepNext w:val="a/&gt;b"/></w:pPr><w:r><w:t>x</w:t><w:br w:type="page"/><w:t>y</w:t></w:r></w:p>')
		)
		const content = parts.get("content.xml") ?? ""

		expect(() => parseXml(encodeUtf8(content))).not.toThrow()
		expect(content).toMatch(/>x</u)
		expect(content).toMatch(/>y</u)
	})

	it("writes a symbol run's own font when its run fonts hold a value with '/>'", async () => {
		const { parts } = await converted(
			spec(
				'<w:p><w:r><w:rPr><w:rStyle w:val="s/&gt;t"/><w:rFonts w:ascii="A/&gt;B"/></w:rPr><w:sym w:font="Odd/&gt;Font" w:char="0041"/></w:r></w:p>'
			)
		)
		const content = parts.get("content.xml") ?? ""

		expect(() => parseXml(encodeUtf8(content))).not.toThrow()
		expect(content).toMatch(/>A</u)
		expect(content).toContain('style:font-name="Odd/>Font"')
	})
})

describe("odt → docx: the paragraph-padding setting", () => {
	const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
	const lossOf = (body: string): readonly string[] => {
		const parts = new Map([
			["word/document.xml", encodeUtf8(`<w:document ${W}><w:body>${body}</w:body></w:document>`)],
			["word/styles.xml", encodeUtf8(`<w:styles ${W}/>`)],
			[
				"word/settings.xml",
				encodeUtf8(
					`<w:settings ${W}><w:compat><w:compatSetting w:name="paragraph-padding" w:uri="urn:filen" w:val="borders"/></w:compat></w:settings>`
				)
			]
		])
		const lossy = new LossyCounts()

		standaloneParts(parts, lossy)

		expect(decodeUtf8(parts.get("word/settings.xml") ?? new Uint8Array())).not.toContain("paragraph-padding")

		return lossy.report("odt", "docx").features.map(feature => feature.kind)
	}

	it("counts a paragraph with a left or right border, and nothing for a document without paragraph borders", () => {
		expect(
			lossOf('<w:p><w:pPr><w:pBdr><w:left w:val="single" w:sz="4" w:space="1" w:color="000000"/></w:pBdr></w:pPr></w:p>')
		).toContain("paragraphPadding")
		expect(
			lossOf('<w:p><w:pPr><w:pBdr><w:top w:val="single" w:sz="4" w:space="1" w:color="000000"/></w:pBdr></w:pPr></w:p>')
		).not.toContain("paragraphPadding")
		expect(lossOf('<w:p><w:pPr><w:ind w:left="720"/></w:pPr><w:r><w:t>plain</w:t></w:r></w:p>')).not.toContain("paragraphPadding")
	})
})

describe("convertText docx → odt: what ODF states whole", () => {
	// `spec` with more styles, and w:num 7 of `levels`.
	const styled = (body: string, styles: string, levels = ""): SyntheticDocx => ({
		...spec(body),
		parts: [
			{ name: "word/styles.xml", contentType: `${WML}.styles+xml`, data: STYLES.replace("</w:styles>", `${styles}</w:styles>`) },
			{
				name: "word/numbering.xml",
				contentType: `${WML}.numbering+xml`,
				data: NUMBERING.replace('<w:num w:numId="1">', `<w:abstractNum w:abstractNumId="7">${levels}</w:abstractNum>$&`).replace(
					"</w:numbering>",
					'<w:num w:numId="7"><w:abstractNumId w:val="7"/></w:num>$&'
				)
			}
		]
	})
	const tabs = (...stops: readonly (readonly [string, number])[]): string =>
		`<w:tabs>${stops.map(([kind, at]) => `<w:tab w:val="${kind}" w:pos="${at}"/>`).join("")}</w:tabs>`
	const style = (id: string, basedOn: string, properties: string): string =>
		`<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id}"/><w:basedOn w:val="${basedOn}"/>${properties}</w:style>`
	const styleOf = (xml: string, name: string): string =>
		new RegExp(`<style:style [^>]*style:name="${name}".*?</style:style>`, "u").exec(xml)?.[0] ?? ""
	const stops = (markup: string): string[] | undefined => {
		const found = /<style:tab-stops\/>|<style:tab-stops>.*?<\/style:tab-stops>/u.exec(markup)?.[0]

		return found === undefined ? undefined : [...found.matchAll(/style:position="([^"]+)"/gu)].map(match => match[1] ?? "")
	}

	it("writes a style's and a paragraph's tab stops with those of the styles they are based on", async () => {
		const { parts } = await converted(
			styled(
				p("Own", `<w:pStyle w:val="A"/>${tabs(["left", 720])}`) + p("None", `<w:pStyle w:val="A"/>${tabs(["clear", 1440])}`),
				style("A", "Normal", `<w:pPr>${tabs(["center", 1440])}</w:pPr>`) +
					style("B", "A", `<w:pPr>${tabs(["left", 2880])}</w:pPr>`) +
					style("C", "A", `<w:pPr>${tabs(["clear", 1440])}</w:pPr>`)
			)
		)
		const content = parts.get("content.xml") ?? ""
		const styles = parts.get("styles.xml") ?? ""
		const shown = (text: string): string[] | undefined =>
			stops(styleOf(content, new RegExp(`<text:p text:style-name="([^"]+)">${text}`, "u").exec(content)?.[1] ?? ""))

		expect(["A", "B", "C"].map(name => stops(styleOf(styles, name)))).toEqual([["72pt"], ["72pt", "144pt"], []])
		expect([shown("Own"), shown("None")]).toEqual([["36pt", "72pt"], []])
	})

	// Where each line starts: in the DOCX, and in the ODT it is converted to.
	const starts = async (source: SyntheticDocx): Promise<[string[], string[]]> => {
		const bytes = buildDocx(source)
		const result = await convertText(bytes, "docx", "odt")

		if (!result.ok) throw new Error(result.refusal.message)

		const [docx, odt] = [await layOut(bytes), (await odtLayout(result.bytes)).layout].map(layout =>
			pageLines(layout, 0).map(line => `${line.text} ${String(Math.round(line.x))}`)
		)

		return [docx ?? [], odt ?? []]
	}
	const levels = (left: number, hanging: number): string =>
		`<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:pPr><w:ind w:left="${String(left)}" w:hanging="${String(hanging)}"/></w:pPr></w:lvl>`
	const listed = (numId: number): string => `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${String(numId)}"/></w:numPr>`

	it("gives paragraphs of one indent of their own each the rest of their own list's, or none", async () => {
		const own = '<w:ind w:left="1200"/>'
		const items = [p("plain", own), p("item", listed(2) + own), p("other", listed(7) + own)]

		for (const body of [items, [...items].reverse()]) {
			const [docx, odt] = await starts(styled(p("First") + body.join(""), "", levels(1440, 700)))

			expect(new Set(docx.slice(1).map(line => line.split(" ")[1])).size).toBe(3)
			expect(odt).toEqual(docx)
		}
	})

	it("keeps a style's indents over its list level's, whole or beside one of the paragraph's own", async () => {
		const numbered = `<w:pPr>${listed(7)}<w:ind w:left="851" w:hanging="851"/></w:pPr>`
		const styles =
			style("LB", "Normal", numbered) +
			style("Below", "LB", '<w:pPr><w:ind w:left="1300"/></w:pPr>') +
			style("Under", "Indented", `<w:pPr>${listed(7)}</w:pPr>`) +
			style("Indented", "Normal", '<w:pPr><w:ind w:left="300" w:right="600"/></w:pPr>')
		const body = ["LB", "Below", "Under"].flatMap(id =>
			["", '<w:ind w:right="400"/>', '<w:ind w:left="1200"/>', '<w:ind w:hanging="500"/>', '<w:ind w:firstLine="200"/>'].map(
				(own, k) => p(`${id}${String(k)}`, `<w:pStyle w:val="${id}"/>${own}`)
			)
		)
		const [docx, odt] = await starts(styled(p("First") + body.join(""), styles, levels(1440, 360)))

		expect(docx).toHaveLength(16)
		expect(odt).toEqual(docx)
	})

	it("keeps the sides a style's indents leave to the styles it is based on", async () => {
		const styles =
			style("Body", "Normal", '<w:pPr><w:ind w:left="1440" w:right="700" w:hanging="300"/></w:pPr>') +
			style("First", "Body", '<w:pPr><w:ind w:firstLine="210"/></w:pPr>') +
			style("Right", "First", '<w:pPr><w:ind w:right="500"/></w:pPr>') +
			style("Left", "Right", '<w:pPr><w:ind w:left="900"/></w:pPr>') +
			style("Numbered", "First", `<w:pPr>${listed(7)}</w:pPr>`)
		const ids = ["Body", "First", "Right", "Left", "Numbered"]
		const text = " more words to fill the line".repeat(6)
		const source = styled(
			ids.map(id => p(id, `<w:pStyle w:val="${id}"/>`) + p(`${id}${text}`, `<w:pStyle w:val="${id}"/>`)).join(""),
			styles,
			levels(1440, 360)
		)
		const [docx, odt] = await starts(source)

		expect(docx.length).toBeGreaterThan(ids.length * 2)
		expect(odt).toEqual(docx)

		const written = (await converted(source)).parts.get("styles.xml") ?? ""

		expect(
			["Body", "First", "Right", "Left"].map(id =>
				styleOf(written, id).match(/(?<=(?:margin-left|margin-right|text-indent)=")[^"]*/gu)
			)
		).toEqual([
			["72pt", "35pt", "-15pt"],
			["72pt", "35pt", "10.5pt"],
			["72pt", "25pt", "10.5pt"],
			["45pt", "25pt", "10.5pt"]
		])
	})

	it("writes an underline only where its kind is given", async () => {
		const source = styled(
			p("Plain") +
				'<w:p><w:r><w:rPr><w:u w:color="FF0000"/></w:rPr><w:t>Coloured</w:t></w:r></w:p>' +
				p("Styled", '<w:pStyle w:val="U"/>'),
			style("U", "Normal", '<w:rPr><w:u w:val="double" w:color="00FF00"/></w:rPr>')
		)
		const [styles] = source.parts ?? []

		if (styles === undefined) throw new Error("no styles part")

		const { parts, features } = await converted({
			...source,
			parts: [
				{ ...styles, data: String(styles.data).replace('<w:name w:val="Normal"/>', '$&<w:rPr><w:u w:color="000000"/></w:rPr>') },
				...(source.parts ?? []).slice(1)
			]
		})
		const written = parts.get("styles.xml") ?? ""

		expect(`${written}${parts.get("content.xml") ?? ""}`.match(/style:text-underline-[^=]+="[^"]*"/gu)).toEqual([
			'style:text-underline-color="#00ff00"',
			'style:text-underline-style="solid"',
			'style:text-underline-type="double"'
		])
		expect(styleOf(written, "U")).toContain('style:text-underline-type="double"')
		expect(features).toEqual([])
	})

	it("keeps what turns a property on beside one off that shares its attribute", async () => {
		const { parts } = await converted(
			styled(p("x"), style("S", "Normal", '<w:rPr><w:strike/><w:dstrike w:val="0"/><w:emboss/><w:imprint w:val="0"/></w:rPr>'))
		)
		const written = styleOf(parts.get("styles.xml") ?? "", "S")

		expect(written).toContain('style:text-line-through-style="solid"')
		expect(written).toContain('style:font-relief="embossed"')
	})

	it("keeps the separators and the levels a list label shows", async () => {
		const level = (ilvl: number, text: string): string =>
			`<w:lvl w:ilvl="${ilvl}"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="${text}"/></w:lvl>`
		const { parts } = await converted(
			styled(
				p("x", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr>'),
				"",
				level(0, "%1.") + level(1, "%1-%2)") + level(2, "%1.%3") + level(3, "%1.%2.%3.%4")
			)
		)
		const patterns = [
			...(parts.get("styles.xml") ?? "").matchAll(
				/<text:list-level-style-number text:level="(\d)"[^>]*loext:num-list-format="([^"]*)"/gu
			)
		]

		expect(patterns.map(([, at, pattern]) => [at, pattern])).toEqual([
			["2", "%1%-%2%)"],
			["3", "%1%.%3%"]
		])
	})
})

describe("convertText docx → odt: what Word states in more than one place", () => {
	const comments = (...ids: readonly number[]): Partial<SyntheticDocx> => ({
		parts: [
			{
				name: "word/comments.xml",
				contentType: `${WML}.comments+xml`,
				data: `<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${ids.map(id => `<w:comment w:id="${String(id)}" w:author="Ann">${p(`Remark ${String(id)}`, '<w:pStyle w:val="Heading1"/>')}</w:comment>`).join("")}</w:comments>`
			}
		],
		relationships: [{ id: "rIdC", type: "comments", target: "comments.xml" }]
	})
	const from = (id = 0): string => `<w:commentRangeStart w:id="${String(id)}"/>`
	const to = (id = 0): string => `<w:commentRangeEnd w:id="${String(id)}"/>`
	const reference = (id = 0): string => `<w:r><w:commentReference w:id="${String(id)}"/></w:r>`
	const bold = (text: string): string => `<w:r><w:rPr><w:b/></w:rPr><w:t>${text}</w:t></w:r>`
	const listed = (ilvl: number | undefined, numId: number | undefined): string =>
		`<w:numPr>${ilvl === undefined ? "" : `<w:ilvl w:val="${String(ilvl)}"/>`}${numId === undefined ? "" : `<w:numId w:val="${String(numId)}"/>`}</w:numPr>`
	const style = (id: string, basedOn: string, properties: string, name = id): string =>
		`<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="${basedOn}"/>${properties}</w:style>`
	const styled = (body: string, styles: string, extra: Partial<SyntheticDocx> = {}): SyntheticDocx => {
		const source = spec(body, extra)

		return {
			...source,
			parts: (source.parts ?? []).map(part =>
				part.name === "word/styles.xml"
					? { ...part, data: STYLES.replace("</w:styles>", `${styles}</w:styles>`) }
					: part.name === "word/numbering.xml"
						? {
								...part,
								data: NUMBERING.replace(
									'<w:num w:numId="1">',
									`<w:abstractNum w:abstractNumId="7">${[0, 1, 2].map(ilvl => `<w:lvl w:ilvl="${String(ilvl)}"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%${String(ilvl + 1)}."/></w:lvl>`).join("")}</w:abstractNum>$&`
								).replace("</w:numbering>", '<w:num w:numId="7"><w:abstractNumId w:val="7"/></w:num>$&')
							}
						: part
			)
		}
	}
	const body = (parts: Map<string, string>): string =>
		/<office:text>([\s\S]*)<\/office:text>/u.exec(parts.get("content.xml") ?? "")?.[1] ?? ""
	// The text of the body's paragraphs and headings, tags left out.
	const texts = (parts: Map<string, string>): string[] =>
		[...body(parts).matchAll(/<text:(p|h)\b[^>]*?(?:\/>|>([\s\S]*?)<\/text:\1>)/gu)].map(match =>
			(match[2] ?? "").replace(/<[^>]*>/gu, "")
		)
	const automatic = (parts: Map<string, string>, name: string): string =>
		new RegExp(`<style:style style:name="${name}"[^>]*(?:/>|>.*?</style:style>)`, "u").exec(parts.get("content.xml") ?? "")?.[0] ?? ""
	// The automatic style of the span or paragraph `text` starts, past a comment.
	const textStyle = (parts: Map<string, string>, text: string): string =>
		automatic(
			parts,
			new RegExp(
				`text:style-name="([^"]*)">(?:<office:annotation(?:-end)?\\b(?:[^>]*/>|.*?</office:annotation>))?${text}<`,
				"u"
			).exec(body(parts))?.[1] ?? "none"
		)

	it("keeps a comment range whose marks stand between blocks", async () => {
		const cell = (text: string): string => `<w:tc><w:p>${bold(text)}</w:p></w:tc>`
		const row = (...texts: readonly string[]): string => `<w:tr>${texts.map(cell).join("")}</w:tr>`
		const table = (content: string, columns = 1): string =>
			`<w:tbl><w:tblGrid>${'<w:gridCol w:w="2000"/>'.repeat(columns)}</w:tblGrid>${content}</w:tbl>`
		const annotated =
			/<office:annotation office:name="([^"]*)">.*?Remark (\d).*?<\/office:annotation>(.*?)<office:annotation-end office:name="\1"\/>/gu
		const cases: readonly (readonly [string, string])[] = [
			[`${from()}<w:p>${bold("one")}${to()}${reference()}</w:p>`, "one"],
			[`<w:p>${from()}${bold("one")}</w:p>${to()}<w:p>${reference()}<w:r><w:t>two</w:t></w:r></w:p>`, "one"],
			[`${from()}<w:p>${bold("one")}</w:p>${to()}<w:p>${reference()}<w:r><w:t>two</w:t></w:r></w:p>`, "one"],
			[
				`${from()}<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:p>${bold("one")}</w:p></w:tc></w:tr></w:tbl><w:p>${to()}${reference()}</w:p>`,
				"one"
			],
			// A table long enough to be written a few rows at a time.
			[
				`${from()}<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:p>${bold("one")}${to()}${reference()}</w:p></w:tc></w:tr>${`<w:tr><w:tc>${p("row")}</w:tc></w:tr>`.repeat(300)}</w:tbl>`,
				"one"
			],
			// Marks among a table's rows and cells, in an element holding rows too.
			[`${table(`${from()}${row("one", "two")}${to()}${row("three", "four")}`, 2)}<w:p>${reference()}</w:p>`, "onetwo"],
			[
				`${table(`${row("zero")}<w:customXml w:element="rows">${from()}${row("one")}</w:customXml>`)}${to()}<w:p>${reference()}</w:p>`,
				"one"
			],
			[`${table(`<w:tr>${cell("zero")}${from()}${cell("one")}${to()}${cell("two")}</w:tr>`, 3)}<w:p>${reference()}</w:p>`, "one"],
			// Marks between a text box's blocks.
			[
				`<w:p><w:r>${TEXT_BOX.replace("<w:txbxContent>", `$&${from()}<w:p>${bold("one")}</w:p>${to()}<w:p>${reference()}</w:p>`)}</w:r></w:p>`,
				"one"
			],
			// The last row of those written together, and the mark after it.
			[`${table(`${row("row").repeat(255)}${from()}${row("one")}${to()}${row("row").repeat(45)}`)}<w:p>${reference()}</w:p>`, "one"]
		]

		for (const [blocks, ranged] of cases) {
			const { parts, features } = await converted(spec(`${blocks}${p("After")}`, comments(0)))
			const found = [...body(parts).matchAll(annotated)]

			expect(found.map(match => [match[2], (match[3] ?? "").replace(/<[^>]*>/gu, "")])).toEqual([["0", ranged]])
			expect(textStyle(parts, "one")).toContain('fo:font-weight="bold"')
			expect(features).toEqual([])
		}
	})

	it("keeps a comment whose marks stand in or beside cells that continue a vertical merge", async () => {
		const bare = (content: string, merge?: string): string =>
			`<w:tc>${merge === undefined ? "" : `<w:tcPr><w:vMerge${merge}/></w:tcPr>`}<w:p>${content}</w:p></w:tc>`
		const table = (above: string, middle: string, below = ""): string =>
			`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid><w:tr>${bare(bold("m"), ' w:val="restart"')}${bare(above)}</w:tr>${middle}<w:tr>${bare(bold("y"))}${bare(below)}</w:tr></w:tbl>`
		const row = (inside: string, content: string, beside = ""): string => `<w:tr>${beside}${bare(inside, "")}${bare(content)}</w:tr>`
		const referred = `<w:p>${reference()}</w:p>`
		const cases: readonly (readonly [string, string])[] = [
			[table(bold("x"), `${from()}${row("", bold("one"))}${to()}`) + referred, "one"],
			[table(bold("x"), row("", bold("one"), from()) + to(), reference()), "one"],
			[table(bold("x"), row(from(), bold("one") + to() + reference())), "one"],
			[table(from() + bold("one"), row(to() + reference(), bold("x"))), "one"],
			[table(from() + bold("one"), to() + row("", bold("x"))) + referred, "one"]
		]

		for (const [blocks, ranged] of cases) {
			const { parts, features } = await converted(spec(`${blocks}${p("After")}`, comments(0)))
			const content = body(parts)

			expect(content).toMatch(
				new RegExp(
					`<office:annotation office:name="([^"]*)">(?:(?!</office:annotation>).)*Remark 0.*?</office:annotation>(?:<[^>]*>)*${ranged}(?:<[^>]*>)*<office:annotation-end office:name="\\1"/>`,
					"u"
				)
			)
			expect(content.match(/<office:annotation-end\b/gu)).toHaveLength(1)
			expect(content).toContain('table:number-rows-spanned="2"')
			expect(textStyle(parts, "one")).toContain('fo:font-weight="bold"')
			expect(features).toEqual([])
		}

		// A range within such a cell, nothing of which is written: a point at its reference.
		const { parts } = await converted(spec(`${table("", row(`${from()}${bold("z")}${to()}`, bold("one")))}${referred}`, comments(0)))

		expect(body(parts)).toContain("Remark 0")
		expect(body(parts)).not.toContain("annotation-end")
	})

	it("writes a comment range that is there twice as two comments, each ended once", async () => {
		const once = `<w:p>${from()}${bold("one")}${to()}${reference()}</w:p>`
		const between = `${from()}<w:p>${bold("one")}</w:p>${to()}`

		for (const [blocks, count] of [
			[once.repeat(2), 2],
			[between.repeat(2) + `<w:p>${reference()}</w:p>`, 2],
			// An end and a start more than there are ranges.
			[`<w:p>${from()}${from()}${bold("one")}${to()}${to()}${reference()}</w:p>`, 1]
		] as const) {
			const { parts, features } = await converted(spec(`${blocks}${p("After")}`, comments(0)))
			const names = (pattern: RegExp): (string | undefined)[] => [...body(parts).matchAll(pattern)].map(match => match[1])
			const started = names(/<office:annotation office:name="([^"]*)"/gu)

			expect(new Set(started).size).toBe(count)
			expect(names(/<office:annotation-end office:name="([^"]*)"/gu)).toEqual(started)
			expect(features).toEqual([])
		}
	})

	it("ends a comment's range once where the comment is there again with an empty range", async () => {
		const { parts } = await converted(
			spec(
				`<w:p>${from()}${bold("one")}${to()}${reference()}</w:p><w:p>${from()}${to()}${reference()}</w:p>${p("After")}`,
				comments(0)
			)
		)

		expect(body(parts).match(/<office:annotation[ >]/gu)).toHaveLength(2)
		expect(body(parts).match(/<office:annotation-end\b/gu)).toHaveLength(1)
	})

	it("ends a comment's range after the last paragraph of the body or a text box", async () => {
		const ranged = `<w:p>${from()}${bold("one")}</w:p><w:p>${reference()}<w:r><w:t>two</w:t></w:r></w:p>`
		const table = `<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid>${`<w:tr><w:tc>${p("row")}</w:tc></w:tr>`.repeat(300)}</w:tbl>`
		const boxed = `<w:p><w:r>${TEXT_BOX.replace("</w:txbxContent>", `${ranged}${to()}$&`)}</w:r></w:p>`
		// Paragraphs before the range that fill a run of the body's blocks: the end is no run of its own.
		const filled = "<w:p/>".repeat(62)
		const cases: readonly (readonly [blocks: string, paragraphs: number])[] = [
			[`${ranged}${to()}`, 2],
			[`${ranged}${to()}<w:bookmarkStart w:id="9" w:name="last"/><w:bookmarkEnd w:id="9"/>`, 2],
			[`${filled}${ranged}${to()}`, 64],
			[`${filled}${ranged}<w:bookmarkStart w:id="9" w:name="last"/><w:bookmarkEnd w:id="9"/>${to()}`, 64],
			// A table ends the body, written a few rows at a time.
			[`${ranged}${table}${to()}`, 303],
			[boxed, 5]
		]

		for (const [blocks, paragraphs] of cases) {
			const { parts, features } = await converted(spec(blocks, comments(0)))
			const content = body(parts)

			expect(content).toMatch(/<office:annotation office:name="([^"]*)">.*one.*two.*<office:annotation-end office:name="\1"\/>/u)
			expect(content.match(/<office:annotation-end\b/gu)).toHaveLength(1)
			expect(content.replace(/<office:annotation\b.*?<\/office:annotation>/gu, "").match(/<text:p\b/gu)).toHaveLength(paragraphs)
			expect(textStyle(parts, "one")).toContain('fo:font-weight="bold"')
			expect(features).toEqual([])
		}
	})

	it("ends a comment's range after the blocks of a text box written after its paragraph", async () => {
		const marked = '<w:p><w:bookmarkStart w:id="9" w:name="last"/><w:r><w:t>box</w:t></w:r></w:p><w:bookmarkEnd w:id="9"/>'
		const table = `<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${p("cell")}</w:tc></w:tr></w:tbl>`
		const vml = (content: string): string =>
			`<w:pict><v:shape style="width:100pt;height:50pt"><v:textbox><w:txbxContent>${content}</w:txbxContent></v:textbox></v:shape></w:pict>`
		const line = (content: string): string =>
			TEXT_BOX.replace('prst="rect"', 'prst="line"').replace(/(<w:txbxContent>).*(<\/w:txbxContent>)/u, `$1${content}$2`)

		for (const box of [vml, line])
			for (const [content, end] of [
				[marked, /box.*?<office:annotation-end\b[^>]*\/>.*?<\/text:p>/u],
				[`${p("box")}${table}`, /cell.*<\/table:table><text:p\b[^>]*><office:annotation-end\b[^>]*\/><\/text:p>/u]
			] as const) {
				const { parts } = await converted(
					spec(`<w:p>${from()}${bold("one")}${reference()}<w:r>${box(content)}</w:r></w:p>${to()}`, comments(0))
				)
				const written = body(parts)

				expect(written).toMatch(end)
				expect(written.match(/<office:annotation-end\b/gu)).toHaveLength(1)
				expect(textStyle(parts, "one")).toContain('fo:font-weight="bold"')
			}
	})

	it("keeps a comment's range whose ends are in the result of a field or a ruby's guide", async () => {
		const char = (type: string): string => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`
		const text = (value: string): string => `<w:r><w:t>${value}</w:t></w:r>`
		const field = (code: string, result: string): string =>
			`${char("begin")}<w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r>${char("separate")}${result}${char("end")}`
		const simple = (code: string, result: string): string => `<w:fldSimple w:instr=" ${code} ">${result}</w:fldSimple>`
		const deleted = (content: string): string =>
			`<w:del w:id="7" w:author="Ann" w:date="2025-01-01T00:00:00Z">${content.replaceAll("w:t>", "w:delText>").replaceAll("instrText", "delInstrText")}</w:del>`
		const ruby = (guide: string): string => `<w:r><w:ruby><w:rt>${guide}</w:rt><w:rubyBase>${text("base")}</w:rubyBase></w:ruby></w:r>`
		const result = `${text("x")}${from()}${text("y")}`
		const rest = `${deleted(text("gone"))}${bold("one")}`
		const START = '<office:annotation office:name="([^"]*)">(?:(?!</office:annotation>).)*Remark 0.*?</office:annotation>'
		const END = '<office:annotation-end office:name="\\1"/>'
		const cases: readonly (readonly [blocks: string, written: string])[] = [
			[`<w:p>${deleted(field("REF bm1", result))}${rest}${to()}${reference()}</w:p>`, `${START}<text:bookmark-ref\\b.*one.*${END}`],
			[`<w:p>${field("DATE", result)}${rest}${to()}${reference()}</w:p>`, `${START}(?:<[^>]*>)*<text:date\\b.*one.*${END}`],
			[`<w:p>${field("DATE", result)}${rest}${reference()}</w:p>${to()}`, `${START}(?:<[^>]*>)*<text:date\\b.*one.*${END}`],
			[`<w:p>${field("PAGE", result)}${rest}${reference()}</w:p>${to()}`, `${START}(?:<[^>]*>)*<text:page-number\\b.*one.*${END}`],
			[`<w:p>${simple("PAGE", result)}${rest}${reference()}</w:p>${to()}`, `${START}(?:<[^>]*>)*<text:page-number\\b.*one.*${END}`],
			[`<w:p>${simple("DATE", result)}${rest}${reference()}</w:p>${to()}`, `${START}(?:<[^>]*>)*<text:date\\b.*one.*${END}`],
			[`<w:p>${ruby(result)}${rest}${reference()}</w:p>${to()}`, `${START}(?:<[^>]*>)*<text:ruby\\b.*one.*${END}`],
			// The end in it, and both ends.
			[
				`<w:p>${from()}${rest}${field("DATE", `${text("x")}${to()}${text("y")}`)}${reference()}</w:p>`,
				`${START}.*one.*</text:date>(?:<[^>]*>)*${END}`
			],
			[
				`<w:p>${rest}${field("DATE", `${result}${to()}`)}${reference()}</w:p>`,
				`one.*${START}(?:<[^>]*>)*<text:date\\b.*</text:date>(?:<[^>]*>)*${END}`
			]
		]

		for (const [blocks, written] of cases) {
			const { parts } = await converted(spec(blocks, comments(0)))
			const content = body(parts)

			expect(content, blocks).toMatch(new RegExp(written, "u"))
			expect(content.match(/<office:annotation-end\b/gu)).toHaveLength(1)
			expect(content).toMatch(/<text:deletion>.*gone.*<\/text:deletion>/u)
			expect(textStyle(parts, "one")).toContain('fo:font-weight="bold"')
		}
	})

	it("keeps bookmarks and comment ranges marked beside each other between blocks, rows and cells", async () => {
		const start = '<w:bookmarkStart w:id="50" w:name="X"/>'
		const end = '<w:bookmarkEnd w:id="50"/>'
		const cell = (inner: string): string => `<w:tc><w:tcPr/>${inner}</w:tc>`
		const table = (rows: string): string =>
			`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>${rows}</w:tbl>`
		const row = (a: string, b: string): string => `<w:tr>${cell(a)}${cell(b)}</w:tr>`
		const one = `<w:p>${bold("one")}</w:p>`
		const two = `<w:p>${bold("two")}${reference()}</w:p>`
		const date = (result: string): string => `<w:fldSimple w:instr=" DATE ">${result}</w:fldSimple>`
		// [ ] a bookmark's marks, ( ) a comment's; | ends a paragraph.
		const marked = (xml: string): string =>
			xml
				.replace(/<office:annotation office:name="[^"]*">.*?<\/office:annotation>/gsu, "(")
				.replace(/<office:annotation-end [^>]*>/gu, ")")
				.replace(/<text:bookmark-start [^>]*>/gu, "[")
				.replace(/<text:bookmark-end [^>]*>/gu, "]")
				.replace(/<\/text:p>|<text:p(?: [^>]*)?\/>/gu, "|")
				.replace(/<[^>]*>/gu, "")

		for (const [blocks, written] of [
			[`${start}${from()}${one}${two}${to()}${end}`, "[(one|two])|"],
			[`${start}${from()}${one}${two}${end}${to()}`, "[(one|two])|"],
			[`${from()}${start}${one}${to()}${end}${two}`, "[(one]|)two|"],
			[`${start}${from()}${two}${table(row(one, one))}${to()}${end}`, "[(two|one|one|)]|"],
			[`${two.replace("<w:p>", `<w:p>${start}${from()}`)}${table(row(one, one))}${end}${to()}`, "[(two|one|one|)]|"],
			[table(`${row(one, two.replace("<w:p>", `<w:p>${start}${from()}`))}${to()}${end}${row(one, one)}`), "one|[(two]|)one|one|"],
			[table(`<w:tr>${cell(two.replace("<w:p>", `<w:p>${start}${from()}`))}${to()}${end}${cell(one)}</w:tr>`), "[(two]|)one|"],
			// At the end of the blocks written at once.
			[`${one.repeat(63)}${start}${from()}${two}${to()}${end}${one}`, `${"one|".repeat(63)}[(two]|)one|`],
			[`${one.repeat(63)}${start}${from()}${two}${to()}${end}`, `${"one|".repeat(63)}[(two])|`],
			// In a field written with its text alone.
			[`<w:p>${date(`${start}${from()}${bold("one")}`)}${bold("x")}</w:p>${two}${to()}${end}`, "[(onex|two])|"],
			[`${start}${from()}${two}<w:p>${date(`${bold("one")}${to()}${end}`)}${bold("x")}</w:p>`, "[(two|one)]x|"]
		] as const) {
			const { parts } = await converted(spec(blocks, comments(0)))

			expect(marked(body(parts)), blocks).toBe(written)
		}
	})

	it("marks a point for a comment range that holds no paragraph or never starts, its paragraph's formatting kept", async () => {
		for (const [before, inside] of [
			["", to()],
			[`${from()}${to()}`, ""],
			[to(), to()]
		] as const) {
			const { parts, features } = await converted(
				spec(`${before}<w:p>${bold("one")}${inside}${reference()}<w:r><w:t>two</w:t></w:r></w:p>`, comments(0))
			)

			expect(body(parts)).toMatch(/one<\/text:span><office:annotation\b.*?Remark 0.*?<\/office:annotation>/u)
			expect(textStyle(parts, "one")).toContain('fo:font-weight="bold"')
			expect(features).toEqual([])
		}
	})

	it("leaves out the marks of a comment the document does not hold, the formatting beside them kept", async () => {
		const table = `<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr>${from()}<w:tc><w:p>${bold("one")}</w:p></w:tc></w:tr></w:tbl>`
		const blocks = `${from()}${table}${to()}<w:p>${from()}${bold("two")}${to()}${reference()}</w:p>${from()}<w:p>${bold("three")}</w:p>`

		for (const extra of [{}, comments(1)]) {
			const { parts, features } = await converted(spec(blocks, extra))

			expect(texts(parts)).toEqual(["one", "two", "three"])
			expect(body(parts)).toMatch(/<table:table\b[^>]*table:style-name=/u)
			expect(body(parts)).not.toContain("annotation")

			for (const text of ["one", "two", "three"]) expect(textStyle(parts, text)).toContain('fo:font-weight="bold"')

			expect(features).toEqual([])
		}
	})

	it("holds many comment marks between blocks in time linear in their number", () => {
		const count = 50_000
		const ids = Array.from({ length: count }, (_, id) => id)
		const wrap = (root: string, content: string): ReturnType<typeof parseXml> =>
			parseXml(encodeUtf8(`<w:${root} ${LOWERED_NAMESPACES}>${content}</w:${root}>`))
		const links = { relationship: () => undefined }
		const lowering = new Lowering(new LossyCounts(), new LoweredIds(), undefined)

		lowering.notes(wrap("comments", ids.map(id => `<w:comment w:id="${String(id)}"/>`).join("")), links, "comments")

		const document = wrap("document", `<w:body>${ids.map(from).join("")}${ids.slice(1).map(to).join("")}${p("x")}</w:body>`)
		const { blocks } = lowering.openBody(document, links)
		const started = performance.now()
		const { xml } = lowering.lowerBlocks(blocks, true)

		expect(performance.now() - started).toBeLessThan(2000)
		expect(xml.match(/<w:commentRange[^>]*>/gu)).toEqual(['<w:commentRangeStart w:id="0"/>'])
	})

	it("reads Strict measures beside the East Asian ones given way", async () => {
		const { parts } = await converted(
			spec(
				p("first", '<w:ind w:firstLineChars="200" w:firstLine="24pt"/>') +
					p("hanging", '<w:ind w:startChars="150" w:start="36pt" w:hangingChars="100" w:hanging="18pt"/>') +
					p("lines", '<w:spacing w:beforeLines="50" w:before="6pt" w:after="6pt" w:line="18pt" w:lineRule="exact"/>')
			)
		)
		const styles = [...body(parts).matchAll(/<text:p text:style-name="([^"]*)">/gu)].map(match => automatic(parts, match[1] ?? ""))

		expect(styles).toHaveLength(3)
		expect(styles[0]).toContain('fo:text-indent="24pt"')
		expect(styles[1]).toContain('fo:margin-left="36pt"')
		expect(styles[1]).toContain('fo:text-indent="-18pt"')
		expect(styles[2]).toContain('fo:line-height="18pt"')
		expect(styles[2]).toContain('fo:margin-top="6pt"')
		expect(parts.get("content.xml")).not.toContain("NaN")
	})

	it("takes the list or the level a paragraph or style leaves out from the styles below", async () => {
		const styles =
			style("Top", "Normal", `<w:pPr>${listed(undefined, 7)}</w:pPr>`) +
			style("Sub", "Top", `<w:pPr>${listed(1, undefined)}</w:pPr>`) +
			style("Other", "Sub", `<w:pPr>${listed(undefined, 2)}</w:pPr>`) +
			style("Off", "Sub", `<w:pPr>${listed(undefined, 0)}</w:pPr>`) +
			style("Subtitle", "Normal", `<w:pPr>${listed(1, undefined)}</w:pPr>`)
		const of = (id: string, own = ""): string => p(id, `<w:pStyle w:val="${id}"/>${own}`)
		// How deep in lists each paragraph is.
		const depths = async (blocks: string): Promise<number[]> => {
			const { parts, features } = await converted(styled(blocks, styles))
			const out: number[] = []
			let depth = 0

			for (const [tag] of body(parts).matchAll(/<\/?text:list(?: [^>]*)?>|<text:p\b/gu)) {
				if (tag.startsWith("<text:p")) out.push(depth)
				else depth += tag.startsWith("</") ? -1 : 1
			}

			expect(features).toEqual([])

			return out
		}

		expect(await depths(of("Top") + of("Sub"))).toEqual([1, 2])
		expect(await depths(of("Top") + of("Top", listed(2, undefined)) + of("Top", listed(1, 0)))).toEqual([1, 3, 0])
		expect(await depths(of("Other") + of("Sub", listed(undefined, 7)) + of("Sub", listed(0, 7)))).toEqual([2, 2, 1])
		expect(await depths(of("Off") + of("Subtitle") + of("Subtitle", listed(undefined, 9)))).toEqual([0, 0, 0])
	})

	it("writes a paragraph as a heading of the outline level its styles give", async () => {
		const { parts, features } = await converted(
			styled(
				p("One", '<w:pStyle w:val="Heading1"/>') +
					p("Two", '<w:pStyle w:val="Heading2"/>') +
					p("Kept", '<w:pStyle w:val="Mine"/>') +
					p("Text", '<w:pStyle w:val="Heading1"/><w:outlineLvl w:val="9"/>') +
					'<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Split</w:t><w:br w:type="page"/><w:t>rest</w:t></w:r></w:p>' +
					p("Plain"),
				style("Heading2", "Heading1", '<w:pPr><w:outlineLvl w:val="1"/></w:pPr>', "heading 2") + style("Mine", "Heading2", "")
			)
		)

		expect(
			[...body(parts).matchAll(/<text:h\b[^>]*text:outline-level="(\d)"[^>]*>([^<]*)<\/text:h>/gu)].map(match => match.slice(1))
		).toEqual([
			["1", "One"],
			["2", "Two"],
			["2", "Kept"],
			// One heading, though a page break makes two paragraphs of it.
			["1", "Split"]
		])
		expect(texts(parts)).toEqual(["One", "Two", "Kept", "Text", "Split", "rest", "Plain"])
		expect(features).toEqual([])
	})

	it("keeps a heading its style numbers a list item, its level counted, and one in a comment a paragraph", async () => {
		const { parts, features } = await converted(
			styled(
				p("One", '<w:pStyle w:val="Numbered"/>') + `<w:p>${from()}<w:r><w:t>x</w:t></w:r>${to()}${reference()}</w:p>`,
				style("Numbered", "Heading1", `<w:pPr>${listed(0, 7)}</w:pPr>`),
				comments(0)
			)
		)

		expect(body(parts)).toMatch(/<text:list-item><text:p\b[^>]*>One<\/text:p>/u)
		expect(body(parts)).not.toContain("<text:h")
		expect(features).toEqual([{ kind: "paragraphFormat", count: 1 }])
	})

	it("shows highlighting over the shading beside it, of a run and of a style", async () => {
		const run = (text: string, properties: string): string => `<w:p><w:r><w:rPr>${properties}</w:rPr><w:t>${text}</w:t></w:r></w:p>`
		const shading = (fill: string, val = "clear"): string => `<w:shd w:val="${val}" w:color="auto" w:fill="${fill}"/>`
		const { parts, features } = await converted(
			styled(
				run("white", `<w:highlight w:val="yellow"/>${shading("FFFFFF")}`) +
					run("auto", `<w:highlight w:val="yellow"/>${shading("auto")}`) +
					run("pattern", `<w:highlight w:val="yellow"/>${shading("00FF00", "pct25")}`) +
					run("none", `<w:highlight w:val="none"/>${shading("FF0000")}`) +
					run("char", '<w:rStyle w:val="Marked"/>'),
				`<w:style w:type="character" w:styleId="Marked"><w:name w:val="Marked"/><w:rPr><w:highlight w:val="yellow"/>${shading("FFFFFF")}</w:rPr></w:style>`
			)
		)
		const background = (markup: string): (string | undefined)[] =>
			[...markup.matchAll(/fo:background-color="([^"]*)"/gu)].map(match => match[1])

		for (const text of ["white", "auto", "pattern"]) expect(background(textStyle(parts, text))).toEqual(["#ffff00"])

		expect(background(textStyle(parts, "none"))).toEqual(["#ff0000"])
		expect(background(/<style:style style:name="Marked".*?<\/style:style>/u.exec(parts.get("styles.xml") ?? "")?.[0] ?? "")).toEqual([
			"#ffff00"
		])
		expect(features).toEqual([])
	})

	it("ends a field nothing separates or ends with its paragraph, counted", async () => {
		const table = `<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${p("cell")}</w:tc></w:tr></w:tbl>`
		const open = `<w:p><w:r><w:t>Before</w:t></w:r>${BEGIN}${instruction("MERGEFIELD x")}</w:p>`
		const page = `<w:p>${BEGIN}${instruction("PAGE")}${SEPARATE}<w:r><w:t>4</w:t></w:r>${END}</w:p>`
		const { parts, features } = await converted(spec(`${open}${p("two")}${table}${page}${p("last")}`))

		expect(texts(parts)).toEqual(["Before", "two", "cell", "4", "last"])
		expect(body(parts)).toContain("<text:page-number")
		expect(features).toEqual([{ kind: "field", count: 1 }])

		// A field begun after it in its paragraph goes on: its code spans paragraphs, and stays hidden.
		const spanning = await converted(
			spec(
				`<w:p>${BEGIN}${instruction("x")}${BEGIN}${instruction("SEQ a")}</w:p>${p("CODE")}<w:p><w:r><w:t>CODE</w:t></w:r>${SEPARATE}<w:r><w:t>shown</w:t></w:r>${END}</w:p>${p("last")}`
			)
		)

		expect(texts(spanning.parts)).toEqual(["", "", "shown", "last"])
	})

	it("ends an unclosed field of a note or text box in it", async () => {
		const note = (id: number, content: string): string => `<w:footnote w:id="${String(id)}"><w:p>${content}</w:p></w:footnote>`
		const { parts } = await converted(
			spec(
				`<w:p><w:r><w:t>a</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p><w:p><w:r>${TEXT_BOX.replace("<w:txbxContent>", `$&<w:p>${BEGIN}${instruction("x")}</w:p>`)}</w:r></w:p>${p("last")}`,
				{
					footnotes:
						note(1, `<w:r><w:t>First</w:t></w:r>${BEGIN}${instruction("x")}`) + note(2, `<w:r><w:t>Second</w:t></w:r>${END}`)
				}
			)
		)
		const content = body(parts)

		for (const text of ["First", "Second", "item a", "item b", "last"]) expect(content).toContain(text)
	})

	it("releases many unclosed fields in time linear in their number", () => {
		const document = parseXml(
			encodeUtf8(
				`<w:document ${LOWERED_NAMESPACES}><w:body>${`<w:p>${'<w:r><w:fldChar w:fldCharType="begin"/></w:r>'.repeat(50)}</w:p>`.repeat(2000)}${p("x")}</w:body></w:document>`
			)
		)
		const lossy = new LossyCounts()
		const lowering = new Lowering(lossy, new LoweredIds(), undefined)
		const { blocks } = lowering.openBody(document, { relationship: () => undefined })
		const started = performance.now()
		const { xml } = lowering.lowerBlocks(blocks, true)

		expect(performance.now() - started).toBeLessThan(2000)
		expect(xml).toContain(">x</w:t>")
		expect(lossy.report("docx", "odt").features).toEqual([{ kind: "field", count: 100_000 }])
	})

	it("finds the unclosed fields of many alternatives and of deep nesting in time linear in their number", () => {
		const begin = '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
		const closed = `${begin}<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>x</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`

		for (const [content, count] of [
			[
				`<mc:AlternateContent>${`<mc:Choice Requires="x">${begin}</mc:Choice>`.repeat(10_000)}<mc:Fallback>${begin}</mc:Fallback></mc:AlternateContent>`,
				1
			],
			[`${"<w:smartTag>".repeat(1000)}${begin.repeat(50_000)}${"</w:smartTag>".repeat(1000)}`, 50_000]
		] as const) {
			const document = parseXml(
				encodeUtf8(
					`<w:document ${LOWERED_NAMESPACES} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body><w:p>${closed}${content}</w:p>${p("last")}</w:body></w:document>`
				)
			)
			const lossy = new LossyCounts()
			const lowering = new Lowering(lossy, new LoweredIds(), undefined)
			const { blocks } = lowering.openBody(document, { relationship: () => undefined })
			const started = performance.now()
			const { xml } = lowering.lowerBlocks(blocks, true)

			expect(performance.now() - started).toBeLessThan(2000)
			expect(xml).toContain(">last</w:t>")
			expect(lossy.report("docx", "odt").features).toEqual([{ kind: "field", count }])
		}
	}, 120_000)

	it("writes a picture and WordArt in a VML text box once, in the box", async () => {
		const shape = (content: string): string => `<w:pict><v:shape style="width:100pt;height:50pt">${content}</v:shape></w:pict>`
		const { parts } = await converted(
			spec(
				`<w:p><w:r><w:t>anchor</w:t></w:r><w:r>${shape(`<v:textbox><w:txbxContent><w:p><w:r>${shape('<v:imagedata r:id="rIdImg"/>')}</w:r></w:p><w:p><w:r>${shape('<v:textpath string="DRAFT"/>')}</w:r></w:p>${p("Caption")}</w:txbxContent></v:textbox>`)}</w:r></w:p>`
			)
		)
		const content = body(parts)

		expect(content.match(/<draw:image\b/gu)).toHaveLength(1)
		expect(content.match(/DRAFT/gu)).toHaveLength(1)
		expect(content.indexOf("<draw:image")).toBeGreaterThan(content.indexOf("anchor</text:p>"))
	})

	it("keeps ids and names that look like a measure, and reads Strict measures", async () => {
		const { parts } = await converted(
			styled(
				'<w:p><w:pPr><w:pStyle w:val="12pt"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:rStyle w:val="10in"/></w:rPr><w:t>char</w:t></w:r></w:p>',
				style("12pt", "Normal", '<w:pPr><w:jc w:val="center"/></w:pPr><w:rPr><w:sz w:val="14pt"/></w:rPr>') +
					style("Derived", "12pt", "") +
					'<w:style w:type="character" w:styleId="10in"><w:name w:val="10in"/><w:rPr><w:b/></w:rPr></w:style>'
			)
		)
		const styles = parts.get("styles.xml") ?? ""
		const named = /<style:style style:name="([^"]*)" style:display-name="12pt"/u.exec(styles)?.[1] ?? "none"
		const char = /<style:style style:name="([^"]*)" style:display-name="10in"/u.exec(styles)?.[1] ?? "none"

		expect(styles).toMatch(new RegExp(`style:name="Derived"[^>]*style:parent-style-name="${named}"`, "u"))
		expect(styles).toContain('fo:font-size="14pt"')
		expect(parts.get("content.xml")).toMatch(new RegExp(`style:family="paragraph"[^>]* style:parent-style-name="${named}"`, "u"))
		expect(textStyle(parts, "char")).toContain(`style:parent-style-name="${char}"`)
	})
})
