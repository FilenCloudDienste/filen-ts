import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { RevisionView } from "@filen/office/core/docx"
import { readRtf, type RtfReadResult } from "../core/rtf/index"
import { RtfTokenizer, Token } from "../core/rtf/tokenizer"
import { UNDERLINES } from "../core/rtf/props"
import { layOut, pageLines } from "./layoutFixtures"
import { budget } from "./timing"
import { latin1 } from "./rtfLatin1"

async function read(rtf: string | Uint8Array): Promise<RtfReadResult> {
	const result = await readRtf(typeof rtf === "string" ? latin1(rtf) : rtf)

	if (!result.ok) throw new Error(result.reason)

	return result
}

async function parts(rtf: string | Uint8Array): Promise<Record<string, string>> {
	const files = unzipSync((await read(rtf)).docx)
	const out: Record<string, string> = {}

	for (const [name, data] of Object.entries(files)) out[name] = name.startsWith("word/media/") ? `${data.length}` : strFromU8(data)

	return out
}

async function body(rtf: string): Promise<string> {
	return (await parts(rtf))["word/document.xml"] ?? ""
}

// The text a run shows, in order, from w:t elements.
function texts(xml: string): string {
	return [...xml.matchAll(/<w:(?:t|delText)(?: [^>]*)?>([^<]*)<\/w:(?:t|delText)>/gu)].map(match => match[1]).join("")
}

describe("RTF tokenizer", () => {
	it("reads control words with signed parameters and the delimiting space as part of the word", () => {
		const tokens = new RtfTokenizer(latin1("\\fs-24 x\\b0y\\par\r\nz"))

		expect(tokens.next()).toBe(Token.Word)
		expect([tokens.name, tokens.param, tokens.hasParam, tokens.start, tokens.end]).toEqual(["fs", -24, true, 0, 7])
		expect(tokens.next()).toBe(Token.Text)
		expect([tokens.textStart, tokens.textEnd]).toEqual([7, 8])
		expect(tokens.next()).toBe(Token.Word)
		expect([tokens.name, tokens.param]).toEqual(["b", 0])
		expect(tokens.next()).toBe(Token.Text)
		expect(tokens.next()).toBe(Token.Word)
		expect([tokens.name, tokens.hasParam]).toEqual(["par", false])
		// CR and LF are not text.
		expect(tokens.next()).toBe(Token.Text)
		expect([tokens.textStart, tokens.textEnd]).toEqual([18, 19])
		expect(tokens.next()).toBe(Token.End)
	})

	it("jumps over \\bin data, braces in it included, and clamps a length past the end", () => {
		const tokens = new RtfTokenizer(latin1("{\\bin3 {}}x}{\\bin99 ab"))

		expect(tokens.next()).toBe(Token.GroupStart)
		expect(tokens.next()).toBe(Token.Bin)
		expect([tokens.dataStart, tokens.dataEnd, tokens.clamped]).toEqual([7, 10, false])
		expect(tokens.next()).toBe(Token.Text)
		expect(tokens.next()).toBe(Token.GroupEnd)
		expect(tokens.next()).toBe(Token.GroupStart)
		expect(tokens.next()).toBe(Token.Bin)
		expect([tokens.dataStart, tokens.dataEnd, tokens.clamped]).toEqual([20, 22, true])
		expect(tokens.next()).toBe(Token.End)
	})

	it("reads \\'hh as one byte and a broken escape as nothing", () => {
		const tokens = new RtfTokenizer(latin1("\\'e9\\'zq\\{"))

		expect(tokens.next()).toBe(Token.Hex)
		expect(tokens.value).toBe(0xe9)
		expect(tokens.next()).toBe(Token.Hex)
		expect(tokens.value).toBe(-1)
		expect(tokens.next()).toBe(Token.Text)
		expect(tokens.next()).toBe(Token.Symbol)
		expect(tokens.symbol).toBe(0x7b)
	})

	it("skips a group in one pass whatever its depth", () => {
		const nested = "{".repeat(50_000) + "}".repeat(50_000)
		const tokens = new RtfTokenizer(latin1(`${nested}x`))

		tokens.next()
		tokens.skipGroup()

		expect(tokens.position).toBe(100_000)
	})
})

describe("RTF reader", () => {
	it("refuses input that is not RTF", async () => {
		expect(await readRtf(latin1("PK\u0003\u0004"))).toEqual({ ok: false, reason: "notRtf" })
		expect((await readRtf(latin1(" \r\n{\\rtf1 x}"))).ok).toBe(true)
	})

	it("decodes text in each font's code page over the document's", async () => {
		const xml = await body(
			"{\\rtf1\\ansi\\ansicpg1250{\\fonttbl{\\f0\\fcharset0 Arial;}{\\f1\\fcharset204 Arial Cyr;}{\\f2 Plain;}}" +
				"\\f0 \\'e9\\f1 \\'c0\\'e1\\f2 \\'9a\\par}"
		)

		// f0 is Windows-1252, f1 Windows-1251, f2 (no charset) the document's Windows-1250.
		expect(texts(xml)).toBe("\u00e9\u0410\u0431\u0161")
	})

	it("decodes two-byte characters written as \\'hh pairs", async () => {
		const xml = await body("{\\rtf1\\ansi\\ansicpg932{\\fonttbl{\\f0\\fcharset128 MS Mincho;}}\\f0 \\'82\\'a0\\'93\\'fa\\par}")

		expect(texts(xml)).toBe("\u3042\u65e5")
	})

	it("skips \\ucN fallback characters after \\uN, never past a group end", async () => {
		const xml = await body("{\\rtf1 a\\u8364?b{\\uc2\\u8212--c}\\u945 {d}e\\uc0\\u-4064 f\\par}")

		// The fallback after \u945 ends at the group: "d" is shown. U+F020 is \u-4064.
		expect(texts(xml)).toBe("a\u20acb\u2014c\u03b1de\uf020f")
	})

	it("keeps symbol-font codes where Word keeps them and names the font in the document's code page", async () => {
		const files = await parts("{\\rtf1{\\fonttbl{\\f1\\fcharset2 Symbol;}}\\f1 \\'b7\\par}")

		expect(texts(files["word/document.xml"] ?? "")).toBe("\uf0b7")
		expect(files["word/document.xml"]).toContain('w:ascii="Symbol"')
	})

	it("skips unknown \\* destinations and reports their source range", async () => {
		const rtf = "{\\rtf1 a{\\*\\unknownthing hidden {nested}}b\\par}"
		const result = await read(rtf)
		const range = result.preserved.find(entry => entry.name === "unknownthing")

		expect(texts(strFromU8(unzipSync(result.docx)["word/document.xml"] ?? new Uint8Array()))).toBe("ab")
		expect(range).toBeDefined()
		expect(rtf.slice(range?.start, range?.end)).toBe("{\\*\\unknownthing hidden {nested}}")
	})

	it("scopes character properties to groups and resets them with \\plain", async () => {
		const xml = await body("{\\rtf1 \\b a{\\i b}c\\plain d\\par}")
		const runs = [...xml.matchAll(/<w:r>(.*?)<\/w:r>/gu)].map(match => match[1] ?? "")

		expect(runs[0]).toContain("<w:b/>")
		expect(runs[1]).toContain("<w:i/>")
		expect(runs[2]).not.toContain("<w:i/>")
		expect(runs[2]).toContain("<w:b/>")
		expect(runs[3]).not.toContain("<w:b/>")
	})

	it("builds tables from \\cellx with merged, nested and missing cells", async () => {
		const xml = await body(
			"{\\rtf1 \\trowd\\trgaph108\\trleft-108\\clmgf\\cellx1000\\clmrg\\cellx2000\\cellx3000" +
				"\\pard\\intbl A\\cell \\cell B\\par" +
				"\\pard\\intbl\\itap2 N1\\nestcell{\\*\\nesttableprops\\trowd\\cellx500\\nestrow}" +
				"\\pard\\intbl after nested\\cell \\row" +
				"\\trowd\\trleft-108\\cellx3000\\cellx4000\\pard\\intbl only\\cell \\row\\pard after\\par}"
		)
		const outer = xml.slice(xml.indexOf("<w:tbl>"), xml.lastIndexOf("</w:tbl>") + 8)

		// Edges -108, 1000, 2000, 3000, 4000: the merged pair spans two grid columns.
		expect(outer.match(/<w:tblGrid>.*?<\/w:tblGrid>/u)?.[0].match(/<w:gridCol /gu)?.length).toBe(4)
		expect(outer).toContain('<w:gridSpan w:val="2"/>')
		// The nested table sits in the second cell, which then goes on.
		expect(outer.indexOf("N1")).toBeGreaterThan(outer.indexOf("B"))
		expect(outer.indexOf("after nested")).toBeGreaterThan(outer.indexOf("N1"))
		expect(outer.match(/<w:tbl>/gu)?.length).toBe(2)
		// The second row has one cell for two definitions: the rest of the grid is w:gridAfter.
		expect(outer).toContain('<w:gridAfter w:val="1"/>')
		expect(texts(xml.slice(xml.lastIndexOf("</w:tbl>")))).toBe("after")
		// The text of the first cell's text lines up with the margin before Word 2013 (indent = left + margin).
		expect(outer).toContain('<w:tblInd w:w="0" w:type="dxa"/>')
	})

	it("writes fields as instructions and results, and computes an empty SYMBOL result", async () => {
		const xml = await body(
			'{\\rtf1 {\\field{\\*\\fldinst {HYPERLINK "https://filen.io"}}{\\fldrslt {link}}} ' +
				'{\\field{\\*\\fldinst SYMBOL 252 \\\\f "Wingdings" \\\\s 12}{\\fldrslt }}\\par}'
		)

		expect(xml).toContain('<w:fldChar w:fldCharType="begin"/>')
		expect(xml).toContain('<w:instrText>HYPERLINK "https://filen.io"</w:instrText>')
		expect(xml).toContain('<w:fldChar w:fldCharType="separate"/>')
		expect(texts(xml)).toContain("link")
		expect(xml).toContain('<w:sym w:font="Wingdings" w:char="F0FC"/>')
		expect(xml.match(/w:fldCharType="end"/gu)?.length).toBe(2)
	})

	it("reads footnotes and endnotes with their reference marks", async () => {
		const files = await parts(
			"{\\rtf1 a{\\super\\chftn}{\\footnote \\pard{\\super\\chftn} note one\\par}b{\\super\\chftn}{\\footnote\\ftnalt \\pard\\chftn  end note\\par}\\par}"
		)
		const document = files["word/document.xml"] ?? ""

		expect(document).toContain('<w:footnoteReference w:id="1"/>')
		expect(document).toContain('<w:endnoteReference w:id="1"/>')
		expect(files["word/footnotes.xml"]).toContain("<w:footnoteRef/>")
		expect(texts(files["word/footnotes.xml"] ?? "")).toContain("note one")
		expect(texts(files["word/endnotes.xml"] ?? "")).toContain("end note")
	})

	it("gives each section its page setup and headers, the next section inheriting them", async () => {
		const files = await parts(
			"{\\rtf1\\paperw11906\\paperh16838\\sectd\\titlepg{\\header \\pard Running head\\par}{\\headerf \\pard First head\\par}" +
				"one\\sect \\sectd\\lndscpsxn\\pgwsxn16838\\pghsxn11906\\sbknone two\\par}"
		)
		const document = files["word/document.xml"] ?? ""
		const first = document.slice(0, document.indexOf("</w:p>"))
		const last = document.slice(document.lastIndexOf("<w:sectPr>"))

		expect(first).toContain('<w:headerReference w:type="default"')
		expect(first).toContain('<w:headerReference w:type="first"')
		expect(first).toContain("<w:titlePg/>")
		expect(first).toContain('<w:pgSz w:w="11906" w:h="16838"/>')
		expect(last).toContain('<w:type w:val="continuous"/>')
		expect(last).toContain('w:orient="landscape"')
		expect(last).not.toContain("headerReference")
		expect(texts(files["word/header1.xml"] ?? "")).toBe("Running head")
	})

	it("keeps a section's headers past a \\sectd within it, and its page setup past one inside its footer, as Word writes after a field", async () => {
		const files = await parts(
			"{\\rtf1\\paperw11906\\paperh16838\\sectd\\pgwsxn12240\\pghsxn15840{\\headerr \\pard Running head\\par}" +
				"{\\footerl \\pard {\\field{\\*\\fldinst PAGE}{\\fldrslt }}\\sectd \\ltrsect\\linex0 \\par}{\\footerr \\pard Foot\\par}" +
				"\\pard one {\\field{\\*\\fldinst PAGE}{\\fldrslt 1}}\\sectd \\linex0\\pgwsxn12240\\pghsxn15840 two\\par}"
		)
		const section = /<w:sectPr>.*<\/w:sectPr>/su.exec(files["word/document.xml"] ?? "")?.[0] ?? ""

		expect(section).toContain('<w:headerReference w:type="default"')
		expect(section).toContain('<w:footerReference w:type="default"')
		expect(section).toContain('<w:footerReference w:type="even"')
		expect(section).toContain('<w:pgSz w:w="12240" w:h="15840"/>')
		expect(texts(files["word/header1.xml"] ?? "")).toBe("Running head")
	})

	it("turns HTML paragraph auto spacing off unless the document turns it on (\\htmautsp)", async () => {
		const off = (await parts("{\\rtf1\\pard one\\par}"))["word/settings.xml"] ?? ""
		const on = (await parts("{\\rtf1\\htmautsp\\pard one\\par}"))["word/settings.xml"] ?? ""

		expect(off).toContain("<w:compat><w:doNotUseHTMLParagraphAutoSpacing/></w:compat></w:settings>")
		expect(on).not.toContain("doNotUseHTMLParagraphAutoSpacing")
	})

	it("numbers only paragraphs that name a list, showing \\listtext where none applies", async () => {
		const files = await parts(
			"{\\rtf1{\\*\\listtable{\\list\\listtemplateid1{\\listlevel\\levelnfc4\\levelstartat1{\\leveltext\\'02\\'00);}{\\levelnumbers\\'01;}\\fi-360\\li720}\\listid7}}" +
				"{\\*\\listoverridetable{\\listoverride\\listid7\\listoverridecount0\\ls1}}" +
				"{\\stylesheet{\\s0 Normal;}{\\s2\\ls1 Listed;}}" +
				"{\\listtext a)\\tab}\\pard\\ls1\\ilvl0 first\\par" +
				"\\pard\\s2 styled only\\par" +
				"{\\pntext 9.\\tab}\\pard old style\\par}"
		)
		const document = files["word/document.xml"] ?? ""

		expect(files["word/numbering.xml"]).toContain('<w:lvlText w:val="%1)"/>')
		expect(files["word/numbering.xml"]).toContain('<w:numFmt w:val="lowerLetter"/>')
		expect(document).toContain('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>')
		expect(files["word/styles.xml"]).not.toContain("<w:numPr>")
		// The numbered paragraph drops its \listtext; the old-style one shows it.
		expect(texts(document)).toBe("firststyled only9.old style")
	})

	it("reads PNG pictures in hex and in \\bin, sized by the goal size and scale", async () => {
		// A 1×1 PNG.
		const png = Uint8Array.from(
			atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
			character => character.charCodeAt(0)
		)
		const hex = [...png].map(byte => byte.toString(16).padStart(2, "0")).join("")
		const head = latin1(
			`{\\rtf1 {\\pict\\pngblip\\picw1\\pich1\\picwgoal1440\\pichgoal720\\picscalex50\\picscaley100 ${hex}}{\\pict\\pngblip\\bin${png.length} `
		)
		const tail = latin1("}\\par}")
		const rtf = new Uint8Array(head.length + png.length + tail.length)

		rtf.set(head)
		rtf.set(png, head.length)
		rtf.set(tail, head.length + png.length)

		const files = await parts(rtf)
		const document = files["word/document.xml"] ?? ""

		expect(files["word/media/image1.png"]).toBe(`${png.length}`)
		expect(files["word/media/image2.png"]).toBe(`${png.length}`)
		// 1440 twips at 50 % wide, 720 tall: 457200 × 457200 EMU.
		expect(document).toContain('<wp:extent cx="457200" cy="457200"/>')
		expect(files["[Content_Types].xml"]).toContain('Extension="png"')
		expect(files["word/_rels/document.xml.rels"]).toContain('Target="media/image1.png"')
	})

	it("gives a Windows metafile the placeable header RTF leaves out", async () => {
		// META_HEADER, SETWINDOWORG(0,0), SETWINDOWEXT(100,200), EOF.
		const words = [1, 9, 0x300, 0, 0, 0, 0, 0, 0, 5, 0, 0x20b, 0, 0, 5, 0, 0x20c, 200, 100, 3, 0, 0]
		const hex = words
			.map(word => (word & 0xff).toString(16).padStart(2, "0") + ((word >> 8) & 0xff).toString(16).padStart(2, "0"))
			.join("")
		const result = await read(`{\\rtf1 {\\pict\\wmetafile8\\picw1000\\pich2000\\picwgoal1440\\pichgoal2880 ${hex}}\\par}`)
		const media = unzipSync(result.docx)["word/media/image1.wmf"]

		expect(media).toBeDefined()

		const view = new DataView((media as Uint8Array).buffer, (media as Uint8Array).byteOffset)

		expect(view.getUint32(0, true)).toBe(0x9ac6cdd7)
		expect([view.getInt16(10, true), view.getInt16(12, true)]).toEqual([100, 200])
		// 100 logical units over 1440 twips: 100 units per inch.
		expect(view.getUint16(14, true)).toBe(100)
	})

	it("anchors a shape's picture where the shape is and keeps the shape in the source", async () => {
		const png =
			"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fccf00010f00048501808a98c8210000000049454e44ae426082"
		const result = await read(
			`{\\rtf1 x{\\shp{\\*\\shpinst\\shpleft100\\shptop200\\shpright1540\\shpbottom920\\shpbxpage\\shpbypage\\shpwr3{\\sp{\\sn pib}{\\sv {\\pict\\pngblip ${png}}}}}{\\shprslt {\\pict\\pngblip ${png}}}}y\\par}`
		)
		const document = strFromU8(unzipSync(result.docx)["word/document.xml"] ?? new Uint8Array())

		expect(document).toContain('<wp:positionH relativeFrom="page"><wp:posOffset>63500</wp:posOffset>')
		expect(document).toContain('<wp:extent cx="914400" cy="457200"/>')
		expect(document).toContain("<wp:wrapNone/>")
		// The fallback picture is not shown a second time.
		expect(document.match(/<w:drawing>/gu)?.length).toBe(1)
		expect(result.preserved.some(entry => entry.kind === "shape")).toBe(true)
	})

	it("marks inserted and deleted text with the revision table's authors and dates", async () => {
		const xml = await body(
			"{\\rtf1{\\*\\revtbl{Unknown;}{Ada;}}a{\\revised\\revauth1\\revdttm1767639360 b}{\\deleted\\revauthdel1 c}\\par}"
		)

		expect(xml).toMatch(/<w:ins w:id="\d+" w:author="Ada" w:date="\d{4}-\d\d-\d\dT\d\d:\d\d:00Z"><w:r><w:t>b<\/w:t><\/w:r><\/w:ins>/u)
		expect(xml).toMatch(/<w:del w:id="\d+" w:author="Ada"><w:r><w:delText>c<\/w:delText><\/w:r><\/w:del>/u)
	})

	it("reads comments with their ranges, author and initials", async () => {
		const files = await parts(
			"{\\rtf1 {\\*\\atrfstart 7}said{\\*\\atrfend 7}{\\*\\atnid JS}{\\*\\atnauthor Jane Smith}\\chatn{\\*\\annotation{\\*\\atnref 7}\\pard\\chatn Why?\\par}\\par}"
		)
		const document = files["word/document.xml"] ?? ""

		expect(document).toContain('<w:commentRangeStart w:id="0"/>')
		expect(document).toContain('<w:commentRangeEnd w:id="0"/>')
		expect(document).toContain('<w:commentReference w:id="0"/>')
		expect(files["word/comments.xml"]).toContain('w:author="Jane Smith" w:initials="JS"')
		expect(texts(files["word/comments.xml"] ?? "")).toBe("Why?")
	})

	it("reads document information into core properties", async () => {
		const files = await parts("{\\rtf1{\\info{\\title Report}{\\author Ada}{\\creatim\\yr2024\\mo2\\dy3\\hr4\\min5}}x\\par}")

		expect(files["docProps/core.xml"]).toContain("<dc:title>Report</dc:title>")
		expect(files["docProps/core.xml"]).toContain("<dc:creator>Ada</dc:creator>")
		expect(files["docProps/core.xml"]).toContain(">2024-02-03T04:05:00Z<")
	})

	it("leaves out an information date that is none", async () => {
		const core = async (created: string): Promise<string | undefined> =>
			(await parts(`{\\rtf1{\\info{\\title T}{\\creatim${created}}}x\\par}`))["docProps/core.xml"]

		for (const none of [
			"\\yr0\\mo0\\dy0\\hr0\\min0",
			"\\yr2020\\mo13\\dy1",
			"\\yr2023\\mo2\\dy29",
			"\\yr2020\\mo4\\dy31",
			"\\yr2020\\hr25",
			"\\yr12020",
			"\\yr-5"
		])
			expect(await core(none), none).not.toContain("dcterms:created")

		expect(await core("\\yr2020")).toContain(">2020-01-01T00:00:00Z<")
		expect(await core("\\yr2024\\mo2\\dy29")).toContain(">2024-02-29T00:00:00Z<")
		expect((await parts("{\\rtf1{\\info{\\revtim\\yr0\\mo0\\dy0}}x\\par}"))["docProps/core.xml"]).toBeUndefined()
	})

	it("positions framed paragraphs and a Word 95 text box", async () => {
		const xml = await body(
			"{\\rtf1 \\pard\\phpg\\pvpg\\posx720\\posy1440\\absw2880\\wraparound framed\\par" +
				"\\pard{\\*\\do\\dobxpage\\dobypage\\dptxbx{\\dptxbxtext\\pard boxed\\par}\\dpx100\\dpy200\\dpxsize3000\\dpysize400}text\\par}"
		)

		expect(xml).toContain('<w:framePr w:w="2880" w:wrap="around" w:hAnchor="page" w:vAnchor="page" w:x="720" w:y="1440"/>')
		expect(xml).toContain(
			'<w:framePr w:w="3000" w:h="400" w:hRule="atLeast" w:wrap="around" w:hAnchor="page" w:vAnchor="page" w:x="100" w:y="200"/>'
		)
		expect(texts(xml)).toBe("framedboxedtext")
	})

	it("keeps the authors and default font names holding $ as written", async () => {
		const files = await parts(
			"{\\rtf1\\deff0{\\fonttbl{\\f0 A$&B $$ C;}}{\\*\\defchp\\b}{\\*\\revtbl{Unknown;}{R$&D;}{Big $$ Inc;}{Q$`T;}}" +
				"\\pard\\revised\\revauth1\\b one\\par\\revauth2 two\\par\\revauth3 three\\par}"
		)
		const document = files["word/document.xml"] ?? ""
		const styles = files["word/styles.xml"] ?? ""

		expect(document).toMatch(/<w:rPr><w:ins w:id="\d+" w:author="R\$&amp;D"/u)
		expect(document).toMatch(/<w:rPr><w:ins w:id="\d+" w:author="Big \$\$ Inc"/u)
		expect(document).toMatch(/<w:rPr><w:ins w:id="\d+" w:author="Q\$`T"/u)
		expect(document).not.toMatch(/w:author="[^"]*</u)
		expect(styles).toContain('<w:rFonts w:ascii="A$&amp;B $$ C" w:hAnsi="A$&amp;B $$ C"')
	})

	it("ignores a \\do repeated in its group, keeping the text box read under the first", async () => {
		const started = performance.now()
		const xml = await body(
			`{\\rtf1 \\pard{\\*\\do\\dptxbx{\\dptxbxtext\\pard first\\par}${"\\do ".repeat(100_000)}{\\dptxbxtext\\pard second\\par}}text\\par}`
		)

		expect(performance.now() - started).toBeLessThan(budget(2_000))
		expect(texts(xml)).toBe("firstsecondtext")
	})

	it("reads a Word 95 text box nested in another's text", async () => {
		const xml = await body(
			"{\\rtf1 \\pard{\\*\\do\\dptxbx{\\dptxbxtext\\pard outer{\\*\\do\\dptxbx{\\dptxbxtext\\pard inner\\par}}\\par}}text\\par}"
		)

		// The inner box's paragraph ends first, and comes first.
		expect(texts(xml)).toBe("inneroutertext")
	})

	it("ignores bytes after the document's closing brace and reports them", async () => {
		const result = await read("{\\rtf1 kept\\par}\r\n\u00ef\u00bf garbage{\\b more}")

		expect(texts(strFromU8(unzipSync(result.docx)["word/document.xml"] ?? new Uint8Array()))).toBe("kept")
		expect(result.preserved.map(entry => entry.kind)).toContain("trailing")
	})

	it("records each paragraph's source range", async () => {
		const rtf = "{\\rtf1 one\\par two\\par{\\header \\pard head\\par}}"
		const result = await read(rtf)
		const ranges = result.paragraphs.map(entry => [entry.story, rtf.slice(entry.start, entry.end)])

		expect(ranges).toEqual([
			["body", "one\\par "],
			["body", "two\\par"],
			["header", "head\\par"]
		])
	})

	it("shows a MACROBUTTON's nested hyperlink text where the field stores no result", async () => {
		const result = await read(
			'{\\rtf1 {\\field{\\*\\fldinst {MACROBUTTON FollowHLink }{\\field{\\*\\fldinst {HYPERLINK "https://filen.io"}}{\\fldrslt {\\ul guidance}}}}}\\par}'
		)
		const layout = await layOut(result.docx)

		expect(pageLines(layout, 0).map(line => line.text)).toEqual(["guidance"])
	})

	it("opens in the docx engine and lays out with headers and notes", async () => {
		const result = await read(
			"{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}\\paperw12240\\paperh15840" +
				"{\\header \\pard\\qc Head\\par}Body text{\\super\\chftn}{\\footnote \\pard{\\super\\chftn} Note\\par}\\page Second page\\par}"
		)
		const layout = await layOut(result.docx, { view: RevisionView.Markup })

		expect(layout.pages.length).toBe(2)
		expect(pageLines(layout, 0).map(line => line.text.trim())).toEqual(expect.arrayContaining(["Head", "1 Note"]))
		expect(pageLines(layout, 1).some(line => line.text.includes("Second page"))).toBe(true)
	})
})

describe("RTF reader: a last paragraph without its \\\\par", () => {
	const LISTS =
		"{\\*\\listtable{\\list{\\listlevel\\levelnfc0{\\leveltext\\'02\\'00.;}{\\levelnumbers\\'01;}\\fi-360\\li720}\\listid7}}" +
		"{\\*\\listoverridetable{\\listoverride\\listid7\\listoverridecount0\\ls1}}{\\stylesheet{\\s0 Normal;}{\\s15 footnote text;}}"

	// The properties of the paragraph showing `text`.
	const pPrOf = (xml: string | undefined, text: string): string =>
		(xml ?? "")
			.split("<w:p>")
			.find(paragraph => texts(paragraph).includes(text))
			?.match(/<w:pPr>.*?<\/w:pPr>/u)?.[0] ?? ""

	it("has the properties in force where the document ends", async () => {
		const xml = await body("{\\rtf1\\pard\\li720\\qc\\fs28 Hello world}")

		expect(pPrOf(xml, "Hello")).toBe('<w:pPr><w:ind w:left="720"/><w:jc w:val="center"/><w:rPr><w:sz w:val="28"/></w:rPr></w:pPr>')
		expect(pPrOf(await body("{\\rtf1\\pard\\rtlpar One\\par Two}"), "Two")).toContain("<w:bidi/>")
		// The document group ending inside a destination skipped to its end, after a group of other properties.
		expect(pPrOf(await body("{\\rtf1\\pard\\qc Hello {\\ql\\li500 x} \\*\\foo bar}"), "Hello")).toBe(
			'<w:pPr><w:jc w:val="center"/></w:pPr>'
		)
	})

	it("stays in its list, without its \\\\listtext", async () => {
		const xml = await body(`{\\rtf1${LISTS}\\pard\\ls1\\ilvl0\\li720{\\listtext 1.\\tab}One\\par{\\listtext 2.\\tab}Two}`)

		expect(pPrOf(xml, "Two")).toBe(pPrOf(xml, "One"))
		expect(pPrOf(xml, "Two")).toContain("<w:numPr>")
		expect(texts(xml)).toBe("OneTwo")
	})

	it("has its own properties in a note, a comment and a header", async () => {
		const files = await parts(
			`{\\rtf1${LISTS}{\\header\\pard\\qr Head}\\pard\\qc x{\\footnote\\pard\\plain\\s15\\qj\\li400 Note}` +
				"{\\*\\atnid A}{\\*\\atnauthor Ada}\\chatn{\\*\\annotation\\pard\\ri300 Why?}\\par}"
		)

		expect(pPrOf(files["word/header1.xml"], "Head")).toBe('<w:pPr><w:jc w:val="right"/></w:pPr>')
		expect(pPrOf(files["word/footnotes.xml"], "Note")).toBe(
			'<w:pPr><w:pStyle w:val="footnotetext"/><w:ind w:left="400"/><w:jc w:val="both"/></w:pPr>'
		)
		expect(pPrOf(files["word/comments.xml"], "Why?")).toBe('<w:pPr><w:ind w:right="300"/></w:pPr>')
	})

	it("is positioned as the text box it is in, with its own properties", async () => {
		const shape = await body(
			"{\\rtf1\\pard\\qr{\\shp{\\*\\shpinst\\shpleft100\\shptop200\\shpright1100\\shpbottom700{\\shptxt\\pard\\qc box}}}text\\par}"
		)
		const drawing = await body(
			"{\\rtf1\\pard\\qr{\\*\\do\\dobxpage\\dobypage\\dptxbx{\\dptxbxtext\\pard\\qc box}\\dpx100\\dpy200\\dpxsize1000\\dpysize500}text\\par}"
		)

		for (const xml of [shape, drawing]) {
			expect(pPrOf(xml, "box")).toMatch(/<w:framePr w:w="1000" w:h="500" [^>]*w:x="100" w:y="200"\/><w:jc w:val="center"\/>/u)
			expect(pPrOf(xml, "text")).toBe('<w:pPr><w:jc w:val="right"/></w:pPr>')
		}
	})

	it("has the innermost open group's properties in a file cut off, not those of a note cut off", async () => {
		expect(pPrOf(await body("{\\rtf1\\pard\\qc One {\\b two"), "two")).toContain('<w:jc w:val="center"/>')
		expect(pPrOf(await body("{\\rtf1\\pard\\qc One{\\footnote\\pard\\qr note"), "One")).toBe('<w:pPr><w:jc w:val="center"/></w:pPr>')
	})
})

describe("RTF reader: words that turn off, borders and scale", () => {
	const runOf = (xml: string, text: string): string =>
		[...xml.matchAll(/<w:r>(.*?)<\/w:r>/gu)].map(match => match[1] ?? "").find(run => texts(run) === text) ?? ""

	it("turns every underline and emphasis word off by its 0 form", async () => {
		for (const [word, style] of UNDERLINES) {
			const xml = await body(`{\\rtf1 \\${word} on\\${word}0 off\\par}`)

			if (style !== "none") expect(runOf(xml, "on"), word).toContain(`<w:u w:val="${style}"/>`)
			expect(xml, word).toMatch(/<w:u w:val="none"\/><\/w:rPr><w:t>(?:on)?off</u)
		}

		for (const word of ["accdot", "acccomma", "acccircle", "accunderdot"])
			expect(runOf(await body(`{\\rtf1 \\${word} on\\${word}0 off\\par}`), "off"), word).toContain('<w:em w:val="none"/>')
	})

	it("reads the borders the document does not hold as none of its others", async () => {
		const own = (xml: string | undefined, from: string): string =>
			new RegExp(`${from}.*?<w:pBdr>(.*?)</w:pBdr>`, "su").exec(xml ?? "")?.[1] ?? ""
		const files = await parts(
			"{\\rtf1{\\colortbl;\\red255\\green0\\blue0;}{\\stylesheet{\\s15\\brdrb\\brdrs\\brdrw8\\brsp80 Title;}" +
				"{\\*\\ts11\\tsrowd\\tsbrdrt\\brdrdb\\brdrw60\\tsbrdrdgl\\brdrdot Table;}}" +
				"\\sectd\\pgbrdropt32\\pgbrdrt\\brdrdb\\brdrw60\\brsp480\\brdrcf1\\pgbrdrr\\brdrdot\\pard\\s15 x\\par}"
		)

		expect(own(files["word/styles.xml"], 'w:val="Title"')).toBe('<w:bottom w:val="single" w:sz="3" w:space="4" w:color="auto"/>')

		const cell = await body(
			"{\\rtf1{\\colortbl;\\red255\\green0\\blue0;}\\trowd\\clbrdrr\\brdrs\\brdrw10\\cldglu\\brdrdb\\brdrw30\\brdrcf1\\cldgll\\brdrdot\\cellx3000\\pard\\intbl x\\cell\\row\\pard y\\par}"
		)

		expect(cell).toContain('<w:tcBorders><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders>')
	})

	it("reads \\\\brdrsh as a border's shadow beside its line style", async () => {
		const xml = await body(
			"{\\rtf1\\pard\\brdrt\\brdrdb\\brdrsh\\brdrw10\\brdrb\\brdrsh\\brdrs\\brdrw10\\brdrl\\brdrnone\\brdrsh {\\chbrdr\\brdrsh\\brdrdot x}\\par}"
		)

		expect(xml).toContain('<w:top w:val="double" w:sz="4" w:space="0" w:color="auto" w:shadow="1"/>')
		expect(xml).toContain('<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto" w:shadow="1"/>')
		expect(xml).toContain('<w:left w:val="none"/>')
		expect(xml).toContain('<w:bdr w:val="dotted" w:sz="2" w:space="0" w:color="auto" w:shadow="1"/>')
	})

	it("reads a character scale below 1 percent as the text's own width", async () => {
		const files = await parts(
			"{\\rtf1{\\*\\listtable{\\list{\\listlevel\\levelnfc23{\\leveltext\\'01-;}{\\levelnumbers;}\\charscalex0\\fi-360\\li720}\\listid7}}" +
				"{\\*\\listoverridetable{\\listoverride\\listid7\\listoverridecount0\\ls1}}" +
				"\\pard\\ls1 {\\charscalex0 a}{\\charscalex-5 b}{\\charscalex80 c}{\\charscalex700 d}\\par}"
		)

		expect([...(files["word/document.xml"] ?? "").matchAll(/<w:w w:val="(\d+)"\/>/gu)].map(match => match[1])).toEqual([
			"100",
			"80",
			"600"
		])
		expect(files["word/numbering.xml"]).toContain('<w:w w:val="100"/>')
	})

	it("leaves a column without a width in an autofit row to its content", async () => {
		const grid = async (row: string): Promise<(string | undefined)[]> =>
			[...(await body(`{\\rtf1 ${row}\\pard\\intbl a\\cell b\\cell\\row\\pard x\\par}`)).matchAll(/<w:gridCol w:w="(\d+)"/gu)].map(
				match => match[1]
			)

		expect(await grid("\\trowd\\trautofit1\\clftsWidth1\\cellx0\\clftsWidth1\\cellx0")).toEqual(["0", "0"])
		expect(await grid("\\trowd\\trautofit1\\clftsWidth1\\cellx1\\clftsWidth1\\cellx3000")).toEqual(["0", "2999"])
		expect(await grid("\\trowd\\trautofit1\\clmgf\\clftsWidth1\\cellx1\\clmrg\\cellx2")).toEqual(["0", "0"])
		expect(await grid("\\trowd\\trautofit1\\clftsWidth3\\clwWidth900\\cellx0\\clftsWidth3\\clwWidth900\\cellx0")).toEqual(["0", "0"])
		// A fixed table, a column with a width, and cells whose edges alone state one.
		expect(await grid("\\trowd\\clftsWidth1\\cellx0\\clftsWidth1\\cellx0")).toEqual(["1", "1"])
		expect(await grid("\\trowd\\trautofit1\\clftsWidth1\\cellx2\\clftsWidth3\\clwWidth900\\cellx900")).toEqual(["2", "898"])
		expect(await grid("\\trowd\\trautofit1\\cellx0\\cellx0")).toEqual(["1", "1"])
	})
})

describe("RTF reader: right-to-left runs", () => {
	const FONTS = "{\\fonttbl{\\f0 Latin;}{\\f1 Hebrew;}{\\f2 Other;}}"
	const rPrs = async (rtf: string): Promise<string[]> =>
		[...(await body(`{\\rtf1${FONTS}\\pard ${rtf}\\par}`)).matchAll(/<w:r>(?:<w:rPr>(.*?)<\/w:rPr>)?<w:t/gu)].map(
			match => match[1] ?? ""
		)
	const LATIN = '<w:rFonts w:ascii="Latin" w:hAnsi="Latin" w:cs="Hebrew"/>'

	it("reads \\\\rtlch ... \\\\ltrch as left-to-right, the associated words the complex scripts'", async () => {
		expect(await rPrs("{\\rtlch\\fcs1 \\ab\\af1\\afs32\\alang1037 \\ltrch\\fcs0 \\i\\f0\\fs20\\lang1033 a}")).toEqual([
			`${LATIN}<w:bCs/><w:i/><w:sz w:val="20"/><w:szCs w:val="32"/><w:lang w:val="en-US" w:bidi="he-IL"/>`
		])
	})

	it("reads \\\\ltrch ... \\\\rtlch as right-to-left, the plain words the complex scripts'", async () => {
		expect(await rPrs("{\\ltrch\\fcs1 \\ab\\af0\\afs32\\alang1033 \\rtlch\\fcs0 \\i\\f1\\fs20\\lang1037 a}")).toEqual([
			`${LATIN}<w:b/><w:iCs/><w:sz w:val="32"/><w:szCs w:val="20"/><w:rtl/><w:lang w:val="en-US" w:bidi="he-IL"/>`
		])
	})

	it("keeps what a right-to-left run inherits in the script it was stated for", async () => {
		const [inner, outer] = await rPrs("\\rtlch\\af1\\afs28\\ltrch\\f0\\fs20 {\\ltrch\\fcs1 \\ab \\rtlch\\fcs0 \\i a}b")

		expect(inner).toBe(`${LATIN}<w:b/><w:iCs/><w:sz w:val="20"/><w:szCs w:val="28"/><w:rtl/>`)
		expect(outer).toBe(`${LATIN}<w:sz w:val="20"/><w:szCs w:val="28"/>`)
	})

	it("reads \\\\rtlch alone as right-to-left, the plain words before and after it the run's", async () => {
		const [rtl, ltr, again] = await rPrs("\\f1\\b\\rtlch\\fs22 a\\f0\\b0\\ltrch b\\f1\\rtlch c")

		expect(rtl).toContain('w:cs="Hebrew"')
		expect(rtl).toContain('<w:bCs/><w:szCs w:val="22"/><w:rtl/>')
		expect(ltr).toContain('w:ascii="Latin"')
		expect(ltr).toContain('<w:b w:val="0"/>')
		expect(ltr).toContain('<w:sz w:val="22"/>')
		expect(ltr).not.toContain("<w:rtl")
		expect(again).toContain('w:cs="Hebrew"')
		expect(again).toContain("<w:rtl/>")
	})

	it("reads the associated words after a lone \\\\ltrch as the complex scripts', as earlier versions wrote them", async () => {
		expect(await rPrs("{\\plain\\f0\\ltrch\\af1\\ab\\fs20\\afs32\\lang1033\\alang1037 a}")).toEqual([
			`${LATIN}<w:bCs/><w:sz w:val="20"/><w:szCs w:val="32"/><w:lang w:val="en-US" w:bidi="he-IL"/>`
		])
	})

	it("decodes a right-to-left run in its own font's code page", async () => {
		const xml = await body(
			"{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0\\fcharset0 Latin;}{\\f1\\fcharset177 Hebrew;}}\\pard {\\ltrch\\af0\\rtlch\\f1 \\'f9}{\\rtlch\\af1\\ltrch\\f0 \\'e9}\\par}"
		)

		expect(texts(xml)).toBe("\u05e9\u00e9")
	})

	it("says a run is left-to-right only under a style that is not", async () => {
		const files = await parts(
			`{\\rtf1${FONTS}{\\stylesheet{\\s0 Normal;}{\\s1\\ltrch\\af0\\rtlch\\f1 Rtl;}{\\s2\\sbasedon1 Child;}}` +
				"\\pard\\s1 {\\rtlch\\f1 a}{\\ltrch b}\\par\\pard\\plain\\s2 c\\par\\pard\\plain\\s0{\\ltrch d}\\par}"
		)
		const xml = files["word/document.xml"] ?? ""
		const directionOf = (text: string): string | undefined =>
			new RegExp(`(<w:rtl[^>]*/>)?(?:</w:rPr>)?<w:t>${text}</w:t>`, "u").exec(xml)?.[1]

		expect(files["word/styles.xml"]).toContain("<w:rtl/>")
		expect(["a", "b", "c", "d"].map(directionOf)).toEqual(["<w:rtl/>", '<w:rtl w:val="0"/>', '<w:rtl w:val="0"/>', undefined])
	})

	it("says so too where the paragraph's style is the right-to-left default one, by no number or an undefined one", async () => {
		const run = "{\\rtlch\\af1\\afs40\\ltrch\\f0\\fs20 a}\\par"
		const ltr = `${LATIN}<w:sz w:val="20"/><w:szCs w:val="40"/><w:rtl w:val="0"/>`

		expect(
			await rPrs(
				`{\\stylesheet{\\ltrch\\af0\\afs20\\rtlch\\f1\\fs40 Normal;}{\\s1 Plain;}}\\plain${run}\\s0${run}\\s9${run}\\s1${run}`
			)
		).toEqual([ltr, ltr, ltr, ltr.replace('<w:rtl w:val="0"/>', "")])
	})

	it("says so of the properties before a tracked change too, of a run and of a paragraph mark", async () => {
		const LTR = "\\rtlch\\af1\\afs40\\ltrch\\f0\\fs20"
		const RTL = "\\ltrch\\af0\\afs20\\rtlch\\f1\\fs40"
		const old = (words: string): string => `{\\*\\oldcprops${words}\\crauth1\\crdate0}`
		const xml = await body(
			`{\\rtf1${FONTS}{\\stylesheet{${RTL} Normal;}{\\s1 Plain;}{\\*\\cs2${RTL} Hebrew;}}{\\*\\revtbl{Unknown;}{Ada;}}` +
				`\\pard\\plain{${LTR}\\b${old(`${LTR}\\b0`)}a\\u8364 ?b}{${RTL}${old(LTR)}c}{${LTR}${old(RTL)}d}` +
				`${LTR}\\b${old(`${LTR}\\b0`)}\\par` +
				`\\pard\\plain\\s1{${LTR}\\b${old(`${LTR}\\b0`)}e}{${LTR}${old(`\\cs2${LTR}`)}f}\\par}`
		)
		// The w:rtl of the properties now and before, of the run or mark matched by `end`.
		const directions = (end: string): (string | undefined)[] => {
			const match = new RegExp(
				`<w:rPr>((?:(?!</?w:rPr).)*)<w:rPrChange[^>]*><w:rPr>((?:(?!</?w:rPr).)*)</w:rPr></w:rPrChange></w:rPr>${end}`,
				"u"
			).exec(xml)

			expect(match, end).not.toBeNull()

			return [match?.[1], match?.[2]].map(properties => /<w:rtl[^>]*>/u.exec(properties ?? "")?.[0])
		}
		const off = '<w:rtl w:val="0"/>'

		expect(directions("<w:t>a\u20acb</w:t>")).toEqual([off, off])
		expect(directions("<w:t>c</w:t>")).toEqual(["<w:rtl/>", off])
		expect(directions("<w:t>d</w:t>")).toEqual([off, "<w:rtl/>"])
		expect(directions("</w:pPr>")).toEqual([off, off])
		expect(directions("<w:t>e</w:t>")).toEqual([undefined, undefined])
		expect(directions("<w:t>f</w:t>")).toEqual([undefined, off])
	})

	it("takes a style's direction from the first definition of its number", async () => {
		const run = "{\\ltrch\\f0 a}\\par"

		expect(
			await rPrs(
				`{\\stylesheet{\\s1\\ltrch\\rtlch\\f1 Rtl;}{\\s1\\f0 Dup;}{\\s2\\f0 Ltr;}{\\s2\\ltrch\\rtlch\\f1 Dup;}}\\s1${run}\\s2${run}`
			)
		).toEqual([expect.stringContaining('<w:rtl w:val="0"/>'), expect.not.stringContaining("<w:rtl")])
	})
})

describe("RTF reader on hostile input", () => {
	it("skips groups nested past the depth limit, reporting them, in linear time", async () => {
		const deep = `{\\rtf1 a${"{".repeat(200_000)}x${"}".repeat(200_000)}b\\par}`
		const started = performance.now()
		const result = await read(deep)

		expect(performance.now() - started).toBeLessThan(budget(2_000))
		expect(result.preserved.some(entry => entry.kind === "tooDeep")).toBe(true)
		expect(texts(strFromU8(unzipSync(result.docx)["word/document.xml"] ?? new Uint8Array()))).toBe("ab")
	})

	it("reads runs under a long chain of styles, one of them right-to-left, in linear time", async () => {
		const styles = Array.from({ length: 1_000 }, (_, k) => `{\\s${k + 1}\\sbasedon${k} S${k};}`).join("")
		const started = performance.now()
		const xml = await body(
			`{\\rtf1{\\stylesheet{\\ltrch\\rtlch\\f1 Normal;}${styles}}\\pard\\s1000 ${"{\\b a}{\\i b}".repeat(5_000)}\\par}`
		)

		expect(performance.now() - started).toBeLessThan(budget(2_000))
		expect(xml.match(/<w:rtl w:val="0"\/>/gu)?.length).toBeGreaterThanOrEqual(10_000)
	})

	it("reads many script words after a direction word in linear time", async () => {
		const started = performance.now()
		const xml = await body(`{\\rtf1\\pard\\rtlch${"\\ab".repeat(50_000)}${"{\\b}".repeat(50_000)}\\ab0\\ltrch a\\par}`)

		expect(performance.now() - started).toBeLessThan(budget(2_000))
		expect(texts(xml)).toBe("a")
	})

	it("reads many text groups of a drawing object without one copy of its text each", async () => {
		const started = performance.now()
		const xml = await body(`{\\rtf1\\pard x{\\*\\do\\dptxbx${"{\\dptxbxtext a}".repeat(60_000)}}\\par}`)

		expect(performance.now() - started).toBeLessThan(budget(1_500))
		expect(xml.match(/<w:t>a<\/w:t>/gu)).toHaveLength(60_000)
	})

	it("writes rows of many cell definitions without one cell per definition", async () => {
		const cells = Array.from({ length: 2_000 }, (_, k) => `\\cellx${(k + 1) * 10}`).join("")
		const result = await read(`{\\rtf1 \\trowd${cells}${"\\row".repeat(5_000)}\\pard x\\par}`)
		const document = unzipSync(result.docx)["word/document.xml"] ?? new Uint8Array()

		// 5,000 rows of one empty cell and a w:gridAfter each, not 10 million cells.
		expect(document.length).toBeLessThan(2_000_000)
	})

	it("reads \\uN outside the 16-bit range as U+FFFD", async () => {
		const result = await read("{\\rtf1\\uc0 a\\u-327689 b\\u99999999 c\\par}")

		expect(texts(strFromU8(unzipSync(result.docx)["word/document.xml"] ?? new Uint8Array()))).toBe("a\ufffdb\ufffdc")
	})

	it("reports a \\bin length past the end of the input", async () => {
		const result = await read("{\\rtf1 {\\pict\\pngblip\\bin1000000 abc}}")

		expect(result.truncatedBinary).toBe(true)
		expect(result.preserved.some(entry => entry.kind === "picture")).toBe(true)
	})

	it("finds an equation's first word once however much white space leads its group", async () => {
		const rtf = `{\\rtf1 \\pard{${"\n".repeat(1_000_000)}\\mmath${"\\i".repeat(50_000)}{\\*\\moMath{\\mr x}}}\\par}`
		const started = performance.now()
		const result = await read(rtf)

		expect(performance.now() - started).toBeLessThan(budget(3_000))
		expect(result.preserved.some(entry => entry.kind === "math")).toBe(true)
	})

	it("reads unclosed groups to the end and reports them", async () => {
		const result = await read("{\\rtf1 {\\b open {\\i deeper")

		expect(result.preserved.some(entry => entry.kind === "unclosedGroup")).toBe(true)
		expect(texts(strFromU8(unzipSync(result.docx)["word/document.xml"] ?? new Uint8Array()))).toBe("open deeper")
	})
})
