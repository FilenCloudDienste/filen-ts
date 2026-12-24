import { describe, expect, it, onTestFinished, vi } from "vitest"
import { canConvertText, convertText, type TextTargetFormat } from "../core/convert/text/index"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { OpcPackage } from "../core/opc/package"
import { readRtf } from "../core/rtf/index"
import { decodeUtf8 } from "../core/xml/index"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { budget, cpuMs } from "./timing"

const WML = "application/vnd.openxmlformats-officedocument.wordprocessingml"
// A 1×1 PNG.
const PNG = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
	char => char.charCodeAt(0)
)

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/><w:lang w:val="en-GB"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr></w:style>
</w:styles>`

const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="(%1)"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>`

const LIST = '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>'
const PICTURE =
	'<w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="476250"/><wp:docPr id="1" name="Picture 1" descr="A dot"/>' +
	'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>'
const BEGIN = '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
const SEPARATE = '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
const END = '<w:r><w:fldChar w:fldCharType="end"/></w:r>'

const BODY =
	'<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title &lt;one&gt;</w:t></w:r></w:p>' +
	'<w:p><w:r><w:t xml:space="preserve">Plain </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r><w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden</w:t></w:r><w:del w:id="1" w:author="A"><w:r><w:delText>gone</w:delText></w:r></w:del><w:r><w:t xml:space="preserve"> café</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p>' +
	`<w:p>${LIST}<w:r><w:t>First</w:t></w:r></w:p>` +
	`<w:p>${LIST}<w:r><w:t>Second</w:t></w:r></w:p>` +
	`<w:p><w:hyperlink r:id="rIdLink"><w:r><w:t>site</w:t></w:r></w:hyperlink><w:r><w:t xml:space="preserve"> </w:t></w:r><w:hyperlink r:id="rIdBad"><w:r><w:t>bad</w:t></w:r></w:hyperlink><w:r><w:t xml:space="preserve"> </w:t></w:r>${BEGIN}<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>${SEPARATE}<w:r><w:t>7</w:t></w:r>${END}</w:p>` +
	'<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="3000"/></w:tblGrid>' +
	`<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>${p("Wide")}</w:tc></w:tr>` +
	`<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>${p("Tall")}</w:tc><w:tc>${p("B2")}</w:tc></w:tr>` +
	`<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc>${p("B3")}</w:tc></w:tr></w:tbl>` +
	`<w:p>${PICTURE}</w:p>`

function spec(body: string, extra: Partial<SyntheticDocx> = {}): SyntheticDocx {
	return {
		body,
		footnotes:
			'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
			'<w:footnote w:id="2"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> A note.</w:t></w:r></w:p></w:footnote>',
		parts: [
			{ name: "word/styles.xml", contentType: `${WML}.styles+xml`, data: STYLES },
			{ name: "word/numbering.xml", contentType: `${WML}.numbering+xml`, data: NUMBERING },
			{ name: "word/media/image1.png", data: PNG }
		],
		relationships: [
			{ id: "rIdS", type: "styles", target: "styles.xml" },
			{ id: "rIdN", type: "numbering", target: "numbering.xml" },
			{ id: "rIdImg", type: "image", target: "media/image1.png" },
			{ id: "rIdLink", type: "hyperlink", target: "https://filen.io/", external: true },
			{ id: "rIdBad", type: "hyperlink", target: "javascript:alert(1)", external: true }
		],
		...extra
	}
}

async function exported(
	source: SyntheticDocx,
	to: TextTargetFormat
): Promise<{ text: string; bytes: Uint8Array; features: readonly { kind: string; count: number }[] }> {
	const result = await convertText(buildDocx(source), "docx", to)

	if (!result.ok) throw new Error(result.refusal.message)

	expect(result.lossy.to).toBe(to)

	return { text: decodeUtf8(result.bytes), bytes: result.bytes, features: result.lossy.features }
}

describe("convertText docx → txt, html, rtf", () => {
	it("lists the new targets for every text source but RTF to RTF", () => {
		for (const to of ["txt", "html", "rtf"] as const) {
			expect(canConvertText("docx", to)).toBe(true)
			expect(canConvertText("odt", to)).toBe(true)
			expect(canConvertText("doc", to)).toBe(true)
		}

		expect(canConvertText("rtf", "txt")).toBe(true)
		expect(canConvertText("rtf", "html")).toBe(true)
		expect(canConvertText("rtf", "rtf")).toBe(false)
	})

	it("saves plain text: the text as it shows, list labels, tables as tab-separated rows, notes after the body", async () => {
		const { text, features } = await exported(spec(BODY, { headers: { rIdH: p("Header") } }), "txt")

		expect(text.split("\r\n")).toEqual([
			"Title <one>",
			"Plain bold café[1]",
			"(a)\tFirst",
			"(b)\tSecond",
			"site bad 7",
			"Wide",
			"Tall\tB2",
			"\tB3",
			"",
			"",
			"[1]  A note.",
			""
		])
		expect(features).toEqual([
			{ kind: "headerFooter", count: 1 },
			{ kind: "picture", count: 1 },
			{ kind: "trackedChange", count: 1 }
		])
	})

	it("saves a web page: headings, formatting, safe links, merged cells, the picture inline and notes as a section", async () => {
		const { text, features } = await exported(spec(BODY), "html")

		expect(text).toMatch(/^<!DOCTYPE html>\n<html lang="en-GB">/u)
		expect(text).toContain("<title>Title &lt;one&gt;</title>")
		expect(text).toMatch(/<h1><span style="[^"]*font-size:16pt;"><b>Title &lt;one&gt;<\/b><\/span><\/h1>/u)
		expect(text).toContain("<b>bold</b>")
		expect(text).not.toContain("hidden")
		expect(text).not.toContain("gone")
		expect(text).toContain("font-family:&apos;Calibri&apos;;")
		expect(text).toMatch(/<a href="https:\/\/filen\.io\/"><span[^>]*>site<\/span><\/a>/u)
		expect(text).not.toContain("javascript")
		expect(text).toMatch(/<span[^>]*>\(a\)\t<\/span>/u)
		expect(text).toContain('<td colspan="2" style="border:0.5pt solid #000;">')
		expect(text).toContain('<td rowspan="2" style="border:0.5pt solid #000;">')
		expect(text).toContain(`<img src="data:image/png;base64,${btoa(String.fromCharCode(...PNG))}" alt="A dot" width="100" height="50">`)
		expect(text).toContain('<sup><a href="#fn1" id="fn1ref">1</a></sup>')
		expect(text).toMatch(/<section class="notes">\n<p><sup><a href="#fn1ref" id="fn1">1<\/a><\/sup> <span[^>]*> A note\.<\/span><\/p>/u)
		expect(features).toEqual([
			{ kind: "linkTarget", count: 1 },
			{ kind: "trackedChange", count: 1 }
		])
	})

	it("saves a style's line-based paragraph spacing, which a direct 0 leaves in force", async () => {
		const styled = STYLES.replace(
			"</w:styles>",
			'<w:style w:type="paragraph" w:styleId="Spaced"><w:name w:val="Spaced"/><w:pPr><w:spacing w:before="156" w:beforeLines="50" w:after="156" w:afterLines="100"/></w:pPr></w:style></w:styles>'
		)
		const base = spec('<w:p><w:pPr><w:pStyle w:val="Spaced"/><w:spacing w:before="0"/></w:pPr><w:r><w:t>Text</w:t></w:r></w:p>')
		const source = {
			...base,
			parts: (base.parts ?? []).map(part => (part.name === "word/styles.xml" ? { ...part, data: styled } : part))
		}

		expect((await exported(source, "rtf")).text).toContain("\\sb120\\sa240")
		expect((await exported(source, "html")).text).toContain("margin-top:6pt;margin-bottom:12pt;")
	})

	it("keeps a font name that would end its CSS declaration out of the page", async () => {
		const { text } = await exported(
			spec('<w:p><w:r><w:rPr><w:rFonts w:ascii="x\';background:url(https://e.test/)" /></w:rPr><w:t>t</w:t></w:r></w:p>'),
			"html"
		)

		expect(text).not.toContain("url(")
	})

	it("saves RTF that reads back as the document: formatting, list labels, the link field, the table, the note and the picture", async () => {
		const { bytes, text, features } = await exported(spec(BODY), "rtf")

		expect(
			text.startsWith(
				"{\\rtf1\\ansi\\ansicpg1252\\uc1\\deff0{\\fonttbl{\\f0\\fnil\\fcharset0 Times New Roman;}{\\f1\\fnil\\fcharset0 Calibri;}}"
			)
		).toBe(true)
		expect(text).toContain("\\outlinelevel0")
		expect(text).toContain("caf\\u233?")
		expect(text).toContain('{\\field{\\*\\fldinst{HYPERLINK "https://filen.io/"}}{\\fldrslt{')
		expect(text).toContain("\\clvmgf")
		expect(text).toContain("\\clvmrg")
		expect(text).toContain("\\cellx5000")
		expect(text).toContain("{\\footnote")
		expect(text).toContain("{\\pict\\pngblip\\picw100\\pich50\\picwgoal1500\\pichgoal750\n")
		// Links stay as the document has them: Word follows no script link.
		expect(features).toEqual([{ kind: "trackedChange", count: 1 }])

		const read = await readRtf(bytes)

		if (!read.ok) throw new Error(read.reason)

		const archive = await ZipArchive.open(bytesSource(read.docx))
		const document = decodeUtf8(
			await archive.read(archive.entries.find(entry => entry.name === "word/document.xml") ?? archive.entries[0]!)
		)
		const paragraphs = [...document.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gu)].map(match =>
			[...(match[1] ?? "").matchAll(/<w:t\b[^>]*>([^<]*)<\/w:t>/gu)].map(run => run[1]).join("")
		)

		expect(paragraphs).toEqual(
			expect.arrayContaining(["Title &lt;one&gt;", "Plain bold café", "(a)First", "(b)Second", "Wide", "Tall", "B2", "B3"])
		)
		expect(document).toContain("<w:b/>")
		expect(document).toContain("<w:tbl>")
		expect(document).toMatch(/<w:footnoteReference /u)
	})

	it("writes a picture in a text box once, from the box's own paragraph", async () => {
		const box =
			'<w:r><w:drawing><wp:anchor><wp:extent cx="1905000" cy="952500"/><wp:docPr id="2" name="Box"/>' +
			'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:txbx><w:txbxContent>' +
			`<w:p>${PICTURE}</w:p>` +
			"</w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>"
		const { text } = await exported(spec(`<w:p>${box}</w:p>`), "html")

		expect(text.match(/<img /gu)).toHaveLength(1)
		expect(text).toContain('width="100" height="50"')

		const vml = await exported(
			spec(
				'<w:p><w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml" style="width:150pt;height:75pt"><v:textbox><w:txbxContent><w:p><w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml" style="width:75pt;height:37.5pt"><v:imagedata r:id="rIdImg"/></v:shape></w:pict></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p>'
			),
			"html"
		)

		expect(vml.text.match(/<img /gu)).toHaveLength(1)
	})

	it("reads VML lengths with spaces around their unit, and a hostile one in linear time", async () => {
		const shape = (style: string): string =>
			`<w:p><w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml" style="${style}"><v:imagedata r:id="rIdImg"/></v:shape></w:pict></w:r></w:p>`
		const spaced = await exported(spec(shape("width: 75 pt ;height:37.5pt ")), "html")

		expect(spaced.text).toContain('width="100" height="50"')

		const started = performance.now()
		const hostile = await exported(spec(shape(`width:1${" ".repeat(200_000)}x;height:37.5pt`)), "html")

		expect(performance.now() - started).toBeLessThan(5000)
		expect(hostile.text.match(/<img /gu)).toHaveLength(1)
	})

	it("keeps a link whole around a bookmark in it", async () => {
		const { text } = await exported(
			spec(
				'<w:p><w:hyperlink r:id="rIdLink"><w:r><w:t>aa</w:t></w:r><w:bookmarkStart w:id="9" w:name="_Hlk1"/><w:bookmarkEnd w:id="9"/><w:r><w:t>bb</w:t></w:r></w:hyperlink></w:p>'
			),
			"html"
		)

		expect(text).toMatch(/<a href="https:\/\/filen\.io\/"><span[^>]*>aa<\/span><span id="_Hlk1"><\/span><span[^>]*>bb<\/span><\/a>/u)
	})

	it("marks an RTF note whose first block is a table, and writes a picture used twice from one read", async () => {
		const read = vi.spyOn(OpcPackage.prototype, "read")

		onTestFinished(() => read.mockRestore())

		const pictureReads = (): number => read.mock.calls.filter(([part]) => part === "word/media/image1.png").length
		const { text } = await exported(
			spec(`<w:p><w:r><w:t>x</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p><w:p>${PICTURE}${PICTURE}</w:p>`, {
				footnotes:
					'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
					`<w:footnote w:id="2"><w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc>${p("In table")}</w:tc></w:tr></w:tbl>${p("After")}</w:footnote>`
			}),
			"rtf"
		)
		const note = text.slice(text.indexOf("{\\footnote"))

		expect(note).toMatch(/^\{\\footnote\{\\pard\\plain\\ql \{[^}]*\\super\\chftn\} \{[^}]* In table\}/u)
		expect(text.match(/\\chftn/gu)).toHaveLength(2)
		expect(text.match(/\{\\pict\\pngblip/gu)).toHaveLength(2)
		expect(pictureReads()).toBe(1)

		read.mockClear()

		const html = await exported(spec(`<w:p>${PICTURE}${PICTURE}</w:p>`), "html")

		expect(html.text.match(/<img src="data:image\/png;base64,/gu)).toHaveLength(2)
		expect(pictureReads()).toBe(1)
	})

	it("writes the page size, margins and column edges as whole twips, universal measures converted", async () => {
		const { text } = await exported(
			spec(
				'<w:tbl><w:tblGrid><w:gridCol w:w="2000.5"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
					'<w:sectPr><w:pgSz w:w="21cm" w:h="15840.4"/><w:pgMar w:top="1in" w:right="1440" w:bottom="1440.6" w:left="1440.5"/></w:sectPr>'
			),
			"rtf"
		)

		expect(text).toContain("\\cellx2001")
		expect(text).toContain("\\paperw11906\\paperh15840\\margt1440\\margr1440\\margb1441\\margl1441")
		expect(text).not.toMatch(/\\(?:paper[wh]|marg[trbl]|cellx)-?\d+\./u)
	})

	it("cuts a row's skipped columns and spans at the column bound, its text kept and the cut counted", async () => {
		const table = (row: string): string =>
			`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr>${row}</w:tr></w:tbl>${p("After")}`
		const wide = (text: string): string => `<w:tc><w:tcPr><w:gridSpan w:val="1000"/></w:tcPr>${p(text)}</w:tc>`
		const skipped = await exported(
			spec(table(`<w:trPr><w:gridBefore w:val="2147483647"/></w:trPr><w:tc>${p("Lone")}</w:tc><w:tc>${p("Next")}</w:tc>`)),
			"rtf"
		)
		const spans = await exported(spec(table(wide("One") + wide("Two") + wide("Three"))), "rtf")

		for (const { text, features } of [skipped, spans]) {
			expect(text.match(/\\cellx/gu)?.length ?? 0).toBeLessThanOrEqual(1024)
			expect(features).toContainEqual(expect.objectContaining({ kind: "tableLayout" }))
			expect(text).toContain("After")
		}

		expect(skipped.text).toContain("Lone")
		expect(skipped.text).toContain("Next")
		expect(spans.text).toContain("Three")
	})

	it("joins a row's cells past the column bound onto a merge's first cell when no cell shows its own", async () => {
		const table = (rows: string): string => `<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid>${rows}</w:tbl>`
		const row = (cells: string): string => `<w:tr><w:trPr><w:gridBefore w:val="1023"/></w:trPr>${cells}</w:tr>`
		const merged = await exported(
			spec(
				table(
					row(`<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>${p("Top")}</w:tc>`) +
						row(`<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc>${p("Secret")}</w:tc>`)
				)
			),
			"txt"
		)

		expect(merged.text).toContain("Top")
		expect(merged.text).toContain("Secret")
	})

	it("joins a row's cells past the column bound in linear time", { timeout: 60_000 }, async () => {
		// The export's own CPU time (the source is built first), least of three runs: four times the cells may cost
		// about four times the time, never the sixteen a quadratic join takes.
		const wide = (count: number): Uint8Array =>
			buildDocx(
				spec(
					`<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:trPr><w:gridBefore w:val="1023"/></w:trPr>${Array.from({ length: count }, (_, at) => `<w:tc>${p(`c${at}`)}</w:tc>`).join("")}</w:tr></w:tbl>`
				)
			)
		const cost = async (count: number): Promise<number> => {
			const source = wide(count)
			let least = Infinity

			for (let run = 0; run < 3; run++) {
				const started = cpuMs()
				const converted = await convertText(source, "docx", "txt")

				least = Math.min(least, cpuMs() - started)

				if (!converted.ok) throw new Error(converted.refusal.message)

				expect(decodeUtf8(converted.bytes)).toContain(`c${count - 1}`)
			}

			return least
		}
		const small = await cost(20_000)
		const large = await cost(80_000)

		expect(large).toBeLessThan(Math.max(small, 25) * 8)
		expect(large).toBeLessThan(budget(2000))
	})

	it("saves another source through its .docx, both steps' losses counted", async () => {
		const odt = await convertText(buildDocx(spec(p("From ODF"))), "docx", "odt")

		if (!odt.ok) throw new Error(odt.refusal.message)

		const text = await convertText(odt.bytes, "odt", "txt")

		if (!text.ok) throw new Error(text.refusal.message)

		expect(decodeUtf8(text.bytes)).toContain("From ODF\r\n")
		expect(text.lossy.from).toBe("odt")
	})

	it("refuses what is not a document, and an aborted job", async () => {
		expect(await convertText(new Uint8Array([1, 2, 3]), "docx", "html")).toMatchObject({ ok: false, refusal: { reason: "notSource" } })
		expect(
			await convertText(buildDocx(spec(BODY)), "docx", "rtf", {
				turns: { signal: { aborted: true }, slicing: { pause: () => Promise.resolve(), sliceMs: 0, now: () => 0 } }
			})
		).toMatchObject({ ok: false, refusal: { reason: "aborted" } })
	})
})
