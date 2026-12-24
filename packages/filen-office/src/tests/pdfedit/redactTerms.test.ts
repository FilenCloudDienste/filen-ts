import * as mupdf from "mupdf"
import { describe, expect, it } from "vitest"
import {
	hiddenTerms,
	REDACTION_SAVE_OPTIONS,
	type RedactionManifest,
	type RedactionTerm,
	type RedactionVerdict
} from "../../core/pdfedit/redactVerify"
import { applyAllRedactions, findRedactions, markFindings, scrubTermsForRedaction, verifyRedactedPdf } from "../../dom/pdfedit/redact"

const loose = (text: string): RedactionTerm => ({ text, matchCase: false, wholeWord: false })
const word = (text: string): RedactionTerm => ({ text, matchCase: false, wholeWord: true })
const hexOf = (text: string, unit = 2): string => Array.from(text, char => char.charCodeAt(0).toString(16).padStart(unit, "0")).join("")
const save = (document: mupdf.PDFDocument): Uint8Array => document.saveToBuffer(REDACTION_SAVE_OPTIONS).asUint8Array().slice()

function verify(bytes: Uint8Array, manifest: Partial<RedactionManifest>): RedactionVerdict {
	const document = new mupdf.PDFDocument(bytes)
	const verdict = verifyRedactedPdf(mupdf, document, { regions: [], terms: [], sanitized: false, annotationsRemoved: true, ...manifest })

	document.destroy()

	return verdict
}

const found = (term: string, place: string, page?: number) => ({
	ok: false,
	failure: { code: "term", term, place, ...(page === undefined ? {} : { page }) }
})

const TIMES = new mupdf.Font("Times-Roman")
const glyphs = (text: string): string => Array.from(text, char => (char.charCodeAt(0) - 29).toString(16).padStart(4, "0")).join("")
const PLACES = [
	["Stamp", "annotation"],
	["Widget", "field"]
] as const

// A composite font whose codes are ASCII less 29, as its character map says.
function glyphFont(document: mupdf.PDFDocument, shift = 29): mupdf.PDFObject {
	const hex = (code: number): string => code.toString(16).padStart(4, "0")
	const range = `<${hex(32 - shift)}> <${hex(126 - shift)}> <0020>`

	return document.addObject({
		Type: "Font",
		Subtype: "Type0",
		BaseFont: "Times-Roman",
		Encoding: "Identity-H",
		DescendantFonts: document.addFont(TIMES).get("DescendantFonts"),
		ToUnicode: document.addStream(
			`begincmap 1 begincodespacerange <0000> <ffff> endcodespacerange 1 beginbfrange ${range} endbfrange endcmap`,
			{}
		)
	})
}

// An annotation with one appearance, which can use Helvetica as /F1, glyphFont as /F2 and its unshifted form as /F3.
function annotation(document: mupdf.PDFDocument, subtype: "Stamp" | "Widget", content: string, entries: object = {}): mupdf.PDFObject {
	return document.addObject({
		Type: "Annot",
		Subtype: subtype,
		Rect: [200, 200, 300, 220],
		...(subtype === "Widget" ? { FT: "Tx", T: document.newString("total") } : {}),
		AP: { N: appearance(document, content) },
		...entries
	})
}

function appearance(document: mupdf.PDFDocument, content: string): mupdf.PDFObject {
	return document.addStream(content, {
		Subtype: "Form",
		BBox: [0, 0, 100, 20],
		Resources: {
			Font: { F1: document.addSimpleFont(new mupdf.Font("Helvetica")), F2: glyphFont(document), F3: glyphFont(document, 0) }
		}
	})
}

interface Fixture {
	readonly document: mupdf.PDFDocument
	readonly page: mupdf.PDFObject
	readonly fonts: mupdf.PDFObject
}

// One page with Helvetica as /F1 and the content given, changed further by the test.
function fixture(content: string): Fixture {
	const document = new mupdf.PDFDocument()
	const fonts = document.addObject({ F1: document.addSimpleFont(new mupdf.Font("Helvetica")) })

	document.insertPage(-1, document.addPage([0, 0, 595, 842], 0, document.addObject({ Font: fonts }), content))

	return { document, page: document.findPage(0), fonts }
}

// Marks every hit of the terms, applies the marks and scrubs. Returns the saved file and its verdict.
function redact(
	{ document }: Fixture,
	terms: readonly RedactionTerm[]
): { readonly bytes: Uint8Array; readonly verdict: RedactionVerdict } {
	markFindings(document, findRedactions(document, { terms, presets: [] }))

	const applied = applyAllRedactions(mupdf, document, { removeAnnotations: false })

	scrubTermsForRedaction(mupdf, document, terms)

	const bytes = save(document)

	return { bytes, verdict: verify(bytes, { regions: applied.regions, terms }) }
}

describe("terms and the syntax of drawing streams", () => {
	it.each([
		["500", "BT /F1 12 Tf 72 500 Td (Total: 500 EUR) Tj ET", word("500")],
		["500", "BT /F1 12 Tf 72 500 Td (Total: 500 EUR) Tj ET", loose("500")],
		["72", "BT /F1 11 Tf 72 400 Td (Age: 72 years) Tj ET", word("72")],
		["1", "BT /F1 11 Tf 100 410 Td (Baker Street, flat 1) Tj ET 1 0 0 RG 10 10 m 11 11 l S", loose("1")],
		["TJ", "BT /F1 11 Tf 50 400 Td (Initials TJ here) Tj ET", loose("TJ")],
		["Span", "/Span <</MCID 0>> BDC BT /F1 11 Tf 50 400 Td (Span of control) Tj ET EMC", loose("Span")],
		["header", "/Artifact <</Type /Pagination /Subtype /Header>> BDC BT /F1 11 Tf 50 400 Td (The header) Tj ET EMC", loose("header")],
		["layout", "/Artifact <</O /Layout >>BDC BT /F1 11 Tf 50 400 Td (Edit this layout) Tj ET EMC", loose("layout")],
		["Edit", "/TouchUp_TextEdit MP BT /F1 11 Tf 50 400 Td (Edit this layout) Tj ET", loose("Edit")]
	])("saves a redaction of %s, which the page's operators and numbers hold too: %s", (_, content, term) => {
		expect(redact(fixture(content), [term]).verdict).toEqual({ ok: true })
	})

	it("reads no text in forms, patterns, Type 3 glyphs, appearances and a font's character maps", () => {
		const content = "BT /F1 11 Tf 50 400 Td (Rooms 100 and 12 of Adobe) Tj ET /Fm Do"
		const file = fixture(content)
		const { document, page, fonts } = file
		const drawing = "100 12 100 12 re f"
		const resources = page.get("Resources")

		resources.put("XObject", { Fm: document.addStream(drawing, { Subtype: "Form", BBox: [0, 0, 600, 800] }) })
		resources.put("Pattern", {
			P1: document.addStream(drawing, { PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 9, 9], XStep: 9, YStep: 9 })
		})
		fonts.put(
			"T3",
			document.addObject({
				Type: "Font",
				Subtype: "Type3",
				FontBBox: [0, 0, 100, 100],
				FontMatrix: [0.01, 0, 0, 0.01, 0, 0],
				FirstChar: 65,
				LastChar: 65,
				Widths: [100],
				Encoding: { Differences: [65, document.newName("a")] },
				CharProcs: document.addObject({ a: document.addStream(`100 0 0 0 100 12 d1 ${drawing}`, {}) })
			})
		)
		// MuPDF writes its /ToUnicode with "12 dict begin" and "/Registry (Adobe)".
		fonts.put("F2", document.addFont(new mupdf.Font("Times-Roman")))
		page.put("Annots", [
			document.addObject({
				Type: "Annot",
				Subtype: "Square",
				Rect: [200, 200, 300, 300],
				AP: { N: document.addStream(drawing, { BBox: [0, 0, 100, 100] }) }
			})
		])

		const cmap = fonts.get("F2", "ToUnicode").readStream().asString()

		expect(cmap).toMatch(/\b12 dict begin/)
		expect(cmap).toContain("Adobe")
		expect(redact(file, [loose("100"), loose("12"), loose("Adobe")]).verdict).toEqual({ ok: true })
	})

	it("matches no term in two-byte glyph codes, whose bytes are not the text they draw", () => {
		const shown = (hex: string): Uint8Array => {
			const { document, fonts } = fixture(`BT /F2 11 Tf 50 400 Td [<${hex}> 5 <0135>] TJ ET`)

			fonts.put("F2", document.addFont(new mupdf.Font("Times-Roman")))

			return save(document)
		}

		expect(verify(shown("00350036"), { terms: [word("5"), loose("5"), loose("56")] })).toEqual({ ok: true })
		expect(verify(shown(hexOf("Kowalski", 4)), { terms: [loose("Kowalski")] })).toEqual({ ok: true })
	})

	// Fonts embedded with their own glyph numbers write ASCII shifted by 29: "policy" holds the codes of "ROLF".
	it.each([
		["Rolf", "Client: Rolf Meier", "See our privacy policy"],
		["Judy", "Judy was here", "The gravity of it"],
		["3267", "Room 3267", "POST OFFICE"]
	])("saves a redaction of %s beside glyph codes that spell it, and keeps the comments that draw them", (term, text, other) => {
		const file = fixture(`BT /F2 11 Tf 50 400 Td <${glyphs(text)}> Tj 0 -50 Td <${glyphs(other)}> Tj ET`)
		const { document, page, fonts } = file

		fonts.put("F2", glyphFont(document))
		page.put("Annots", [annotation(document, "Stamp", `BT /F2 9 Tf 2 5 Td <${glyphs(other)}> Tj ET`)])

		const { bytes, verdict } = redact(file, [loose(term)])

		expect(verdict).toEqual({ ok: true })
		expect(new mupdf.PDFDocument(bytes).loadPage(0).getAnnotations()).toHaveLength(1)
	})

	// Producers kern inside a word and place its pieces one by one, so where a string ends no word needs to.
	it.each([
		["20", "BT /F1 11 Tf 50 400 Td (Room 20, bui) Tj [4(lt in 20)-3(15)] TJ ET", "Room , built in 2015"],
		["15", "BT /F1 11 Tf 50 400 Td (Flat 15, bui) Tj [4(lt in 20)-3()2(15)] TJ ET", "Flat , built in 2015"],
		["ill", "BT /F1 11 Tf 50 400 Td (Is he ill? ) Tj [(W)80(ill he come?)] TJ ET", "Is he ? Will he come?"],
		["The", "BT /F1 11 Tf 50 400 Td (The end. The)Tj 0.2 Tc 65.4 0 TD (se) Tj ET", " end. These"],
		["20", "BT /F1 11 Tf 50 400 Td (20 in 20) Tj ET BT /F1 11 Tf 1 0 0 1 89.14 400 Tm (15) Tj ET", " in 2015"]
	])("saves a redaction of the whole word %s beside a word drawn in pieces: %s", (term, content, left) => {
		const { bytes, verdict } = redact(fixture(content), [word(term)])
		const page = new mupdf.PDFDocument(bytes).loadPage(0)

		expect(page.toStructuredText("").asText().trim().replace(/\s+/g, " ")).toBe(left.trim())
		expect(verdict).toEqual({ ok: true })
	})

	it("keeps comments that draw a whole-word term only as a piece of a word", () => {
		const file = fixture("BT /F1 11 Tf 50 400 Td (Flat 15) Tj ET")
		const { document, page } = file

		page.put("Annots", [
			annotation(document, "Stamp", "BT /F1 9 Tf 2 5 Td [(since 20)-3(15)] TJ ET"),
			annotation(document, "Stamp", "BT /F1 9 Tf 2 5 Td [(since)-300(15)] TJ ET")
		])

		const { bytes, verdict } = redact(file, [word("15")])

		expect(verdict).toEqual({ ok: true })
		expect(new mupdf.PDFDocument(bytes).loadPage(0).getAnnotations()).toHaveLength(1)
	})

	it("finds a whole word in a form no page draws, unless a neighbour carries it on", () => {
		const check = (content: string): RedactionVerdict => {
			const { document, page, fonts } = fixture("")

			page.get("Resources").put("XObject", {
				Fm: document.addStream(content, { Subtype: "Form", BBox: [0, 0, 600, 800], Resources: { Font: fonts } })
			})

			return verify(save(document), { terms: [word("Kai")] })
		}

		// "Kai" is 15.9 wide.
		expect(check("BT /F1 11 Tf (Kai)Tj 15.9 0 Td (ro) Tj ET")).toEqual({ ok: true })
		expect(check("BT /F1 11 Tf (Mc) Tj (Kai)Tj ET")).toEqual({ ok: true })

		for (const content of [
			"(Kai) Tj",
			"(See Kai today) Tj",
			"(See) Tj ( Kai) Tj",
			"(Kai) Tj (, today) Tj",
			"[(See)-333(Kai)-333(today)] TJ",
			"(See) Tj T* (Kai) Tj T* (today) Tj",
			"(See) ' (Kai) ' (today) '",
			"[(K) (Kai)-300] TJ (today) Tj",
			// A column, table rows and lines placed on their own.
			"(Kai) Tj 0 -14 Td (Smith) Tj",
			"(Kai) Tj 200 0 Td (Smith) Tj",
			"(Kai) Tj 19 0 Td (Smith) Tj",
			"(Kai) Tj 6 0 Td (Smith) Tj",
			"50 Tz (Kai) Tj 10 0 Td (Smith) Tj",
			"(Kai) Tj -90 0 Td (Smith) Tj",
			"1 0 0 1 50 400 Tm (Kai) Tj 1 0 0 1 50 386 Tm (Smith) Tj",
			"50 400 Td (Kai) Tj ET BT 50 386 Td (Smith) Tj",
			"50 400 Td (Kai) Tj ET 1 0 0 1 0 -14 cm BT /F1 11 Tf 59 400 Td (Smith) Tj",
			"(Kai) Tj (Smith) '",
			// The spacing of the characters is part of the gap, and wide letters make it wider.
			"1.1 Tc [(Kai)-100(Smith)] TJ",
			"1.1 Tc (Kai) Tj 20.2 0 Td (Smith) Tj",
			"[(Kai)-80] TJ [-80(Smith)] TJ",
			"150 Tz [(Kai)-130(Smith)] TJ",
			"[(Kai)2000(Smith)] TJ",
			// The gap goes by the size of the string after it.
			"/F1 22 Tf (Kai) Tj /F1 11 Tf 34.9 0 Td (Smith) Tj",
			"22 0 0 22 50 400 Tm /F1 1 Tf (Kai) Tj 11 0 0 11 84.9 400 Tm (Smith) Tj",
			"/F1 22 Tf [(Kai) -100] TJ /F1 11 Tf (Smith) Tj",
			// A column as far from its line's start as the line before and the first column are wide together.
			"14 TL (Smith) Tj T* (Kai) Tj 43 0 Td (1200) Tj",
			"14 TL (Smith) Tj (Kai) ' 43 0 Td (1200) Tj",
			"50 400 Td (Smith) Tj 0 -14 TD (Smith) Tj T* (Kai) Tj 43 0 Td (1200) Tj",
			// Turned, and raised to another line.
			"1 0 0 1 50 400 Tm (Kai) Tj 0 1 -1 0 65.9 400 Tm (Smith) Tj",
			"(Kai) Tj 14 Ts (Smith) Tj",
			"60 Tz (Kai) Tj 7 Ts (Smith) Tj",
			// Drawn over the end of smaller text.
			"/F1 5 Tf (Kai) Tj /F1 22 Tf 5.2 0 Td (Smith) Tj"
		])
			expect(check(`BT /F1 11 Tf ${content} ET`), content).toEqual(content.startsWith("[(K)") ? { ok: true } : found("Kai", "file"))

		// One word all the same.
		for (const content of [
			"11 0 0 11 50 400 Tm /F1 1 Tf (Kai) Tj 11 0 0 11 67 400 Tm (ro) Tj",
			"q 1 0 0 1 50 400 cm (Kai) Tj Q ET q 1 0 0 1 67 400.2 cm BT /F1 11 Tf (ro) Tj",
			"50 Tz (Kai) Tj 8 0 Td (ro) Tj",
			"1.1 Tc (Kai) Tj 19.2 0 Td (ro) Tj",
			"1.1 Tc [(Kai)-30(ro)] TJ",
			"-1.1 Tc [(Kai)-200(ro)] TJ",
			"50 Tz [(Kai)-180(ro)] TJ",
			"[(Kai) 500] TJ 10.4 0 Td (ro) Tj",
			"(Kai) Tj /F1 22 Tf 18.4 0 Td (ro) Tj",
			"(Kai) Tj 4 Ts /F1 8 Tf (ro) Tj",
			"(Kai) Tj 7 Ts (ro) Tj",
			"14 TL (Smith) Tj T* (Kai) Tj 15.9 0 Td (ro) Tj"
		])
			expect(check(`BT /F1 11 Tf ${content} ET`), content).toEqual({ ok: true })
	})

	it("finds a whole word among others placed one by one, outside a page's crop box", () => {
		const font = new mupdf.Font("Helvetica")
		const advance = (char: string): number => font.advanceGlyph(font.encodeCharacter(char))
		const widthOf = (text: string): number => Array.from(text).reduce((sum, char) => sum + advance(char), 0) * 11
		const words = "Contract for John Kowalski of Berlin".split(" ")
		const starts = words.map(
			(_, index) =>
				50 +
				widthOf(
					words
						.slice(0, index)
						.map(text => `${text} `)
						.join("")
				)
		)
		const byMatrix = words.map((text, index) => `1 0 0 1 ${(starts[index] ?? 0).toFixed(2)} 700 Tm (${text}) Tj`)
		const byMove = words.map((text, index) => `${((starts[index] ?? 0) - (starts[index - 1] ?? 0)).toFixed(2)} 0 Td (${text}) Tj`)
		const pieces = `50 700 Td (Kowalski) Tj ${widthOf("Kowalski").toFixed(2)} 0 Td (s) Tj`
		// A subset's widths are in the file; without them and a name MuPDF knows, nobody can tell.
		const embedded = (document: mupdf.PDFDocument): mupdf.PDFObject =>
			document.addObject({
				Type: "Font",
				Subtype: "TrueType",
				BaseFont: "ABCDEF+Arial",
				FirstChar: 32,
				LastChar: 126,
				Widths: Array.from({ length: 95 }, (_, index) => advance(String.fromCharCode(32 + index)) * 1000)
			})
		const unknown = (document: mupdf.PDFDocument): mupdf.PDFObject =>
			document.addObject({ Type: "Font", Subtype: "TrueType", BaseFont: "ABCDEF+Arial" })
		const check = (content: string, makeFont?: (document: mupdf.PDFDocument) => mupdf.PDFObject): RedactionVerdict => {
			const file = fixture(`BT /F1 11 Tf 50 400 Td (Signed by Kowalski here) Tj ET BT /F1 11 Tf ${content} ET`)

			file.page.put("CropBox", [0, 0, 595, 600])

			if (makeFont !== undefined) file.fonts.put("F1", makeFont(file.document))

			return redact(file, [word("Kowalski")]).verdict
		}

		for (const makeFont of [undefined, embedded, unknown]) {
			for (const content of [
				byMatrix.join(" "),
				`0 700 Td ${byMove.join(" ")}`,
				"50 700 Td (Kowalski) Tj 70 0 Td (1200) Tj 70 0 Td (EUR) Tj",
				"1.1 Tc 50 700 Td [(Account)-120(Kowalski)-120(euro)] TJ",
				"0.9 Tc 50 700 Td [(Room)-100(Kowalski)] TJ"
			])
				expect(check(content, makeFont), content).toEqual(found("Kowalski", "page", 1))

			expect(check(pieces, makeFont)).toEqual(makeFont === unknown ? found("Kowalski", "page", 1) : { ok: true })
		}

		font.destroy()
	})

	it("finds a whole word in a column a page's crop box or clip hides", () => {
		const column = "BT /F1 11 Tf 50 400 Td (Kai) Tj 0 -14 Td (Smith) Tj ET"
		const cropped = fixture(column)

		cropped.page.put("CropBox", [0, 500, 595, 842])
		expect(verify(save(cropped.document), { terms: [word("Kai")] })).toEqual(found("Kai", "page", 1))
		expect(verify(save(fixture(`q 0 0 5 5 re W n ${column} Q`).document), { terms: [word("Kai")] })).toEqual(found("Kai", "page", 1))

		const stamped = fixture("")

		stamped.page.put("Annots", [annotation(stamped.document, "Stamp", "BT /F1 9 Tf 2 500 Td (Kai) Tj 0 -14 Td (Smith) Tj ET")])

		const { bytes, verdict } = redact(stamped, [word("Kai")])

		expect(verdict).toEqual({ ok: true })
		expect(new mupdf.PDFDocument(bytes).loadPage(0).getAnnotations()).toEqual([])
	})

	it("matches no short term in the strings of a font that shows glyph codes, however few codes they hold", () => {
		const codes = "[<01>3<02>-2<37>] TJ"

		const check = (content: string, term: RedactionTerm): RedactionVerdict => {
			const { document, page } = fixture("")

			page.get("Resources").put("XObject", { Fm: document.addStream(content, { Subtype: "Form", BBox: [0, 0, 600, 800] }) })

			return verify(save(document), { terms: [term] })
		}

		for (const term of [word("7"), loose("7")]) {
			expect(check(`BT /F1 8 Tf ${codes} ET`, term)).toEqual({ ok: true })
			expect(check(`BT /F1 8 Tf (7) Tj ${codes} ET`, term)).toEqual({ ok: true })
			// Another font's are characters.
			expect(check(`BT q /F1 8 Tf ${codes} Q /F2 8 Tf (7) Tj ET`, term)).toEqual(found("7", "file"))
		}
	})

	it("finds a term between inline images, and after one that never ends", () => {
		const between = `/Span <</ActualText (Kai ${"x".repeat(80)})>> BDC EMC`

		for (const content of [
			`q BI /W 4 /H 1 /BPC 8 /CS /G /F /Fl ID xxxxx EI ${between} Q q BI /W 4 /H 1 /BPC 8 /CS /G /F /Fl ID xxxxx EI Q`,
			`q BI /W 4 /H 1 /BPC 8 /CS /G /F /Fl ID xxxxx ${between} Q`,
			"q BI /W 4 /H 1 /BPC 8 /CS /G /F /Fl ID xxxxx /Span <</ActualText <4b6169>>> BDC EMC Q"
		])
			expect(verify(save(fixture(content).document), { terms: [loose("Kai")] }), content).toEqual(found("Kai", "page", 1))
	})

	it.each([
		["Chinese", "FEFF616E5E325E31", loose("an")],
		["Cyrillic", "FEFF043504320433", word("5")]
	])("reads %s text with a byte order mark only as its mark says", (_, hex, term) => {
		const bytes = save(fixture(`/Span <</ActualText <${hex}>>> BDC EMC`).document)

		expect(verify(bytes, { terms: [term] })).toEqual({ ok: true })
		expect(verify(bytes, { terms: [loose(String.fromCharCode(Number.parseInt(hex.slice(4, 8), 16)))] }).ok).toBe(false)
	})

	it.each([
		["UTF-16 without a byte order mark", `/Span <</MCID 0 /ActualText <${hexOf("Kai", 4)}>>> BDC EMC`],
		["UTF-8 without one, in a name", "/Span <</Owner /K#61i>> BDC EMC"],
		["a custom tag", "/KaiNote BMC EMC"],
		["a nested list", "/Span <</Who [<</Name (Kai)>>]>> DP"],
		["a repeated entry", "/Span <</Alt (Kai) /Alt (None)>> BDC EMC"],
		["a comment", "q % checked by Kai\nQ"],
		["operands without an operator", "q Q [(Kai)]"]
	])("finds a term in %s", (_, content) => {
		expect(verify(save(fixture(content).document), { terms: [loose("Kai")] })).toEqual(found("Kai", "page", 1))
	})

	it("finds a term in a stream nothing tells the use of, and in one a font wrongly names as its character map", () => {
		const unknown = fixture("")

		unknown.document.getTrailer().get("Root").put("Extra", unknown.document.addStream("q 500 0 Td Kai Q", {}))

		const posing = fixture("")

		posing.fonts.get("F1").put("ToUnicode", posing.document.addStream("Kai", {}))
		expect(verify(save(unknown.document), { terms: [loose("Kai")] })).toEqual(found("Kai", "file"))
		expect(verify(save(posing.document), { terms: [loose("Kai")] })).toEqual(found("Kai", "file"))
	})

	it("keeps comments and form values whose appearances only draw at such a coordinate, and removes those that show the term", () => {
		const file = fixture("BT /F1 11 Tf 50 400 Td (Total 100) Tj ET")
		const { document, page } = file
		const appearance = (content: string) => ({ N: document.addStream(content, { Subtype: "Form", BBox: [0, 0, 100, 100] }) })
		const annotation = (contents: string, content: string): mupdf.PDFObject =>
			document.addObject({
				Type: "Annot",
				Subtype: "Square",
				Rect: [200, 200, 300, 300],
				Contents: document.newString(contents),
				AP: appearance(content)
			})
		const field = (name: string, content: string): mupdf.PDFObject =>
			document.addObject({
				Type: "Annot",
				Subtype: "Widget",
				FT: "Tx",
				Rect: [50, 50, 150, 70],
				T: document.newString(name),
				V: document.newString("Alice"),
				DA: document.newString("/Helv 100 Tf 0 g"),
				AP: appearance(content)
			})
		const fields = [
			field("kept", "/Tx BMC BT /Helv 100 Tf 2 100 Td (Alice) Tj ET EMC"),
			field("lost", "/Tx BMC BT /Helv 9 Tf (Alice 100) Tj ET EMC")
		]

		page.put("Annots", [annotation("Kept", "100 100 m 5 5 l S"), annotation("Lost", "BT (is 100) Tj ET"), ...fields])
		document
			.getTrailer()
			.get("Root")
			.put("AcroForm", { Fields: fields, DA: document.newString("/Helv 100 Tf") })

		const { bytes, verdict } = redact(file, [word("100")])
		const saved = new mupdf.PDFDocument(bytes)
		const annots = saved.findPage(0).get("Annots")

		expect(verdict).toEqual({ ok: true })
		expect(annots.length).toBe(3)
		expect(annots.get(0, "Contents").asString()).toBe("Kept")
		expect(annots.get(1, "V").asString()).toBe("Alice")
		expect(annots.get(1, "DA").asString()).toBe("/Helv 100 Tf 0 g")
		expect(annots.get(2, "V").isNull()).toBe(true)
		expect(saved.getTrailer().get("Root", "AcroForm", "DA").asString()).toBe("/Helv 100 Tf")
	})
})

describe("terms an annotation's or a form field's appearance draws", () => {
	const build = (subtype: "Stamp" | "Widget", content: string, entries?: (document: mupdf.PDFDocument) => object): Fixture => {
		const file = fixture("")

		file.page.put("Annots", [annotation(file.document, subtype, content, entries?.(file.document))])

		return file
	}

	const check = (subtype: "Stamp" | "Widget", place: string, term: RedactionTerm, make: () => Fixture): void => {
		expect(verify(save(make().document), { terms: [term] })).toEqual(found(term.text, place))

		const { bytes, verdict } = redact(make(), [term])
		const page = new mupdf.PDFDocument(bytes).loadPage(0)

		expect(verdict).toEqual({ ok: true })

		if (subtype === "Stamp") expect(page.getAnnotations()).toEqual([])
		else expect(page.getWidgets()[0]?.getObject().get("AP").isNull()).toBe(true)
	}

	it.each(PLACES)("are found and removed whatever their codes (%s)", (subtype, place) => {
		check(subtype, place, word("500"), () => build(subtype, "BT /F3 9 Tf 2 5 Td (\\0005\\0000\\0000) Tj ET"))
		check(subtype, place, loose("5"), () => build(subtype, "BT /F3 9 Tf 2 5 Td <0035> Tj ET"))
		check(subtype, place, loose("Kowalski"), () => build(subtype, `BT /F2 9 Tf 2 5 Td <${glyphs("Kowalski")}> Tj ET`))
	})

	it.each(PLACES)("are found and removed when hidden, in another state or in a nested form (%s)", (subtype, place) => {
		const content = `BT /F2 9 Tf 2 5 Td <${glyphs("Kai")}> Tj ET`
		const term = word("Kai")

		check(subtype, place, term, () => build(subtype, content, () => ({ F: 2 })))
		check(subtype, place, term, () =>
			build(subtype, content, document => {
				const layer = document.addObject({ Type: "OCG", Name: document.newString("Draft") })

				document
					.getTrailer()
					.get("Root")
					.put("OCProperties", { OCGs: [layer], D: { OFF: [layer] } })

				return { OC: layer }
			})
		)
		check(subtype, place, term, () =>
			build(subtype, "", document => ({
				AS: "Off",
				AP: { N: { Off: appearance(document, ""), On: appearance(document, "") }, D: { On: appearance(document, content) } }
			}))
		)
		check(subtype, place, term, () =>
			build(subtype, "", document => ({
				AP: {
					N: document.addStream("/Fm Do", {
						Subtype: "Form",
						BBox: [0, 0, 100, 20],
						Resources: { XObject: { Fm: appearance(document, content) } }
					})
				}
			}))
		)
	})

	it.each(PLACES)("are found and removed in a section of a hidden layer (%s)", (subtype, place) => {
		const section = `/OC /L BDC BT /F2 9 Tf 2 5 Td <${glyphs("Kowalski")}> Tj ET EMC`
		const layered = (membership: (document: mupdf.PDFDocument, layer: mupdf.PDFObject) => unknown): Fixture => {
			const file = build(subtype, section)
			const { document, page } = file
			const layer = document.addObject({ Type: "OCG", Name: document.newString("Draft") })
			const appearances = page.get("Annots", 0, "AP", "N")

			appearances.get("Resources").put("Properties", { L: membership(document, layer) })
			document
				.getTrailer()
				.get("Root")
				.put("OCProperties", { OCGs: [layer], D: { OFF: [layer] } })

			return file
		}

		check(subtype, place, loose("Kowalski"), () => layered((_, layer) => layer))
		check(subtype, place, loose("Kowalski"), () =>
			layered((document, layer) => ({ Type: "OCMD", VE: [document.newName("And"), layer] }))
		)
	})

	it("are looked for without changing the document's layers", () => {
		const file = fixture("")
		const { document, page } = file
		const layer = document.addObject({ Type: "OCG", Name: document.newString("Draft") })
		const properties = document.addObject({ L: { Type: "OCMD", OCGs: [layer] } })

		page.get("Resources").put("Properties", properties)
		document
			.getTrailer()
			.get("Root")
			.put("OCProperties", { OCGs: [layer], D: { OFF: [layer] } })

		const before = [layer, properties].map(object => object.resolve().toString())

		scrubTermsForRedaction(mupdf, document, [loose("Kai")])
		expect([layer, properties].map(object => object.resolve().toString())).toEqual(before)
		expect(document.isLayerVisible(0)).toBe(false)
	})

	it("are looked for without a step of the document's history, unless one is found", () => {
		const file = build("Stamp", "BT /F1 9 Tf 2 5 Td (Alice) Tj ET", () => ({ F: 2 }))
		const { document, page } = file
		const layer = document.addObject({ Type: "OCG", Name: document.newString("Draft") })
		const scrub = (term: string): number => {
			document.beginOperation("Scrub")
			scrubTermsForRedaction(mupdf, document, [loose(term)])
			document.endOperation()

			return document.getJournal().position
		}
		const box = annotation(document, "Widget", "", {
			FT: "Btn",
			AS: "Off",
			AP: { N: { Off: appearance(document, ""), On: appearance(document, "0 0 9 9 re f") } }
		})

		page.get("Annots").push(box)
		page.get("Annots", 0).put("OC", layer)
		document
			.getTrailer()
			.get("Root")
			.put("OCProperties", { OCGs: [layer], D: { OFF: [layer] } })
		document.enableJournal()

		expect(scrub("Kai")).toBe(0)
		expect(scrub("Alice")).toBe(1)
		expect(page.get("Annots").length).toBe(1)
		document.undo()
		expect(page.get("Annots").length).toBe(2)
		expect(page.get("Annots", 0, "F").asNumber()).toBe(2)
		expect(document.isLayerVisible(0)).toBe(false)
	})

	it("are looked for without changing the annotation", () => {
		const file = build("Stamp", "", document => ({
			F: 6,
			AS: "Off",
			AP: document.addObject({ N: { Off: appearance(document, ""), On: appearance(document, "BT /F1 9 Tf 2 5 Td (Alice) Tj ET") } })
		}))
		const stamp = file.page.get("Annots", 0)
		const before = stamp.resolve().toString()

		scrubTermsForRedaction(mupdf, file.document, [loose("Kai")])
		expect(stamp.resolve().toString()).toBe(before)
	})
})

describe("the format's own strings", () => {
	const PALETTE = Uint8Array.from({ length: 768 }, (_, index) => Math.floor(index / 3))

	it("leaves palettes, default appearances, character collections and a signature's value alone", () => {
		const file = fixture("")
		const { document, page } = file
		// The grey 0x33 spells "333".
		const palette = (value: mupdf.PDFObject): mupdf.PDFObject =>
			document.addObject([document.newName("Indexed"), document.newName("DeviceRGB"), 255, value])
		const signature = document.addObject({
			Type: "Sig",
			ByteRange: [0, 1, 2, 3],
			Contents: document.newByteString(PALETTE),
			Reason: document.newString("Approved")
		})
		const widget = document.addObject({
			Type: "Annot",
			Subtype: "Widget",
			FT: "Sig",
			Rect: [50, 50, 150, 70],
			T: document.newString("sign"),
			V: signature
		})

		page.get("Resources").put("ColorSpace", {
			Direct: palette(document.newByteString(PALETTE)),
			Indirect: palette(document.addObject(document.newByteString(PALETTE))),
			Stream: palette(document.addStream(PALETTE, {}))
		})
		page.put("Annots", [widget])
		document
			.getTrailer()
			.get("Root")
			.put("AcroForm", { Fields: [widget], DA: document.addObject(document.newString("/Helv 12 Tf 0 g")) })
		document
			.getTrailer()
			.get("Root")
			.put("Extra", { Registry: document.newString("Adobe"), Ordering: document.newString("Adobe12"), Supplement: 0 })

		const { bytes, verdict } = redact(file, [loose("333"), loose("Adobe"), loose("12")])
		const saved = new mupdf.PDFDocument(bytes)
		const root = saved.getTrailer().get("Root")
		const spaces = saved.findPage(0).get("Resources", "ColorSpace")

		expect(verdict).toEqual({ ok: true })
		expect(spaces.get("Direct", 3).asByteString()).toEqual(PALETTE)
		expect(spaces.get("Indirect", 3).asByteString()).toEqual(PALETTE)
		expect(spaces.get("Stream", 3).readStream().asUint8Array()).toEqual(PALETTE)
		expect(root.get("AcroForm", "DA").asString()).toBe("/Helv 12 Tf 0 g")
		expect(root.get("AcroForm", "Fields", 0, "V", "Reason").asString()).toBe("Approved")
		expect(root.get("Extra", "Ordering").asString()).toBe("Adobe12")
		expect(root.get("AcroForm", "Fields", 0, "V", "Contents").asByteString()).toEqual(PALETTE)
	})

	it("still cuts and checks text under the same keys, and other text of the same objects", () => {
		const file = fixture("")
		const { document, fonts } = file
		const extra = (into: mupdf.PDFDocument): Record<string, mupdf.PDFObject> => ({
			ID: into.newString("Kai-1"),
			Registry: into.newString("Kai of the registry"),
			Contents: into.addObject(into.newString("Kai wrote this")),
			Panose: into.newString("Kai's choice"),
			List: into.addObject([into.newName("Names"), 1, 2, into.newString("Kai")])
		})

		// A font whose resource name is a key of the format.
		fonts.put("DA", document.addObject({ Type: "Font", Note: document.newString("Kai's font") }))

		for (const key of Object.keys(extra(document))) {
			const { document: single } = fixture("")

			single
				.getTrailer()
				.get("Root")
				.put("Extra", { [key]: extra(single)[key] })
			expect(verify(save(single), { terms: [loose("Kai")] }), key).toEqual(found("Kai", "file"))
		}

		document.getTrailer().get("Root").put("Extra", extra(document))

		const { bytes, verdict } = redact(file, [loose("Kai")])
		const saved = new mupdf.PDFDocument(bytes)
		const root = saved.getTrailer().get("Root")

		expect(verdict).toEqual({ ok: true })
		expect(root.get("Extra", "ID").asString()).toBe("-1")
		expect(root.get("Extra", "Contents").asString()).toBe(" wrote this")
		expect(root.get("Extra", "List", 3).asString()).toBe("")
		expect(saved.findPage(0).get("Resources", "Font", "DA", "Note").asString()).toBe("'s font")
	})
})

describe("links inside the document", () => {
	it("deletes a link for its URI or its destination's name, not for the words of MuPDF's own URI", () => {
		const build = (): Fixture => {
			const file = fixture("")
			const { document, page } = file
			const link = (entries: Record<string, unknown>): mupdf.PDFObject =>
				document.addObject({ Type: "Annot", Subtype: "Link", Rect: [50, 50, 90, 70], ...entries })
			const fit = [page, document.newName("Fit")]

			document
				.getTrailer()
				.get("Root")
				.put("Names", {
					Dests: { Names: [document.newString("chapter page"), fit, document.newString("intro"), fit] }
				})
			page.put("Annots", [
				link({ Dest: [page, document.newName("XYZ"), 0, 12, 0] }),
				link({ Dest: document.newString("intro") }),
				link({ A: { S: document.newName("GoTo"), D: document.newString("chapter page") } }),
				link({ A: { S: document.newName("URI"), URI: document.newString("https://example.com/page") } })
			])

			return file
		}
		const kept = (term: RedactionTerm): string[] => {
			const { bytes, verdict } = redact(build(), [term])

			expect(verdict).toEqual({ ok: true })

			return new mupdf.PDFDocument(bytes)
				.loadPage(0)
				.getLinks()
				.map(link => link.getURI().replace(/[=&].*/, ""))
		}

		expect(kept(loose("page"))).toEqual(["#page", "#nameddest"])
		expect(kept(loose("zoom"))).toEqual(["#page", "#nameddest", "#nameddest", "https://example.com/page"])
		expect(kept(loose("name"))).toHaveLength(4)
	})
})

describe("the words the marks covered", () => {
	const tagged = (): Fixture => {
		const file = fixture("")
		const { document } = file
		const tree = document.addObject({ Type: "StructTreeRoot", RoleMap: { Slide: document.newName("P") } })
		const element = document.addObject({
			Type: "StructElem",
			S: document.newName("Slide"),
			P: tree,
			T: document.newString("Quarterly title"),
			A: { O: document.newName("Layout"), Note: document.newString("Hidden attribute") },
			K: [{ S: document.newName("Figure"), Alt: document.newString("Buried alternative") }]
		})

		tree.put("K", element)
		document.getTrailer().get("Root").put("StructTreeRoot", tree)

		return file
	}

	it("are searched in the tags' text alternatives only", () => {
		const bytes = save(tagged().document)

		for (const text of ["Slide", "Quarterly", "Hidden"]) {
			expect(verify(bytes, { hidden: hiddenTerms([text]) }), text).toEqual({ ok: true })
			expect(verify(bytes, { terms: [word(text)] }), text).toEqual(found(text, "tags"))
		}

		expect(verify(bytes, { hidden: hiddenTerms(["Buried"]) })).toEqual(found("Buried", "tags"))
	})

	it("are found in an alternative that is an object of its own", () => {
		const { document } = tagged()

		document
			.getTrailer()
			.get("Root", "StructTreeRoot", "K")
			.put("ActualText", document.addObject(document.newString("Spelled out")))

		expect(verify(save(document), { hidden: hiddenTerms(["Spelled"]) })).toEqual(found("Spelled", "tags"))
	})
})
