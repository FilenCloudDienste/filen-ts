import { describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import { applyTextEdit, hitTestText, narrowTarget, prepareTextEdit, type TextEditTarget } from "../../dom/pdfedit/textEdit"
import { findRedactions, pageText } from "../../dom/pdfedit/redact"
import { pageTextLines, structuredTextLines } from "../../dom/pdfedit/text"
import { nodeFontAssets } from "../sheetPdfFixtures"
import { budget } from "../timing"
import { pageChars, reopen, save } from "./textEditFixtures"

// Characters above U+FFFF, which take two UTF-16 units: the engine's text keeps them whole.

const TIMEOUT = budget(30_000)

const MATH_A = "\u{1D44E}"
const GRIN = "\u{1F600}"
const CJK_B = "\u{20BB7}"
const TEXT = `${MATH_A}b${GRIN}${CJK_B}`

const SIZE = 20
const LEFT = 50
const BASELINE = 200

const utf16 = (text: string): string =>
	Array.from({ length: text.length }, (_, index) => text.charCodeAt(index).toString(16).padStart(4, "0")).join("")

// One 20 pt Helvetica line, "ABCD", which the font's ToUnicode map reads as TEXT.
function makeAstral(): mupdf.PDFDocument {
	const document = new mupdf.PDFDocument()
	const map = [...TEXT].map((char, index) => `<${(0x41 + index).toString(16)}> <${utf16(char)}>`)
	const toUnicode = document.addStream(
		[
			"/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Astral def /CMapType 2 def",
			"1 begincodespacerange <00> <FF> endcodespacerange",
			`${String(map.length)} beginbfchar ${map.join(" ")} endbfchar`,
			"endcmap end end"
		].join("\n"),
		{}
	)
	const font = document.addSimpleFont(new mupdf.Font("Helvetica"))

	font.put("ToUnicode", toUnicode)

	const resources = document.addObject({ Font: { F1: font } })
	const content = `BT /F1 ${String(SIZE)} Tf ${String(LEFT)} ${String(300 - BASELINE)} Td (ABCD) Tj ET`

	document.insertPage(-1, document.addPage([0, 0, 300, 300], 0, resources, content))

	const bytes = save(document)

	document.destroy()

	return reopen(bytes)
}

function lineTarget(document: mupdf.PDFDocument): TextEditTarget {
	const page = document.loadPage(0)
	const hit = hitTestText(page, [LEFT + 5, BASELINE - 5], { unit: "line" })

	page.destroy()

	if (hit.kind !== "target") throw new Error(`No target: ${hit.kind}`)

	return hit.target
}

describe("text above U+FFFF", () => {
	it("is whole in the text layer's lines", () => {
		const document = makeAstral()
		const page = document.loadPage(0)

		expect(pageTextLines(page).map(line => line.str)).toEqual([TEXT])
		page.destroy()
		document.destroy()
	})

	it("is whole in a reflowable document's lines", () => {
		const html = new TextEncoder().encode(`<html><body><p>Hi ${GRIN} there</p></body></html>`)
		const document = mupdf.Document.openDocument(html, "text/html")
		const page = document.loadPage(0)
		const text = page.toStructuredText("preserve-whitespace")

		expect(structuredTextLines(text, page.getBounds()).map(line => line.str.trim())).toEqual([`Hi ${GRIN} there`])
		text.destroy()
		page.destroy()
		document.destroy()
	})

	it("is found for redaction, at its own glyph", () => {
		const document = makeAstral()
		const page = document.loadPage(0)
		const text = pageText(page)

		page.destroy()
		expect(text.text).toBe(TEXT)
		expect(text.quads).toHaveLength(TEXT.length)

		// Helvetica's advances of A, B, C and D, in thousandths of the size.
		const advances = [667, 667, 722, 722]
		const starts = advances.map((_, index) => LEFT + (advances.slice(0, index).reduce((sum, width) => sum + width, 0) * SIZE) / 1000)

		for (const [index, char] of [...TEXT].entries()) {
			const findings = findRedactions(document, { terms: [{ text: char, matchCase: true, wholeWord: false }], presets: [] })

			expect(findings.map(finding => finding.text)).toEqual([char])
			expect(findings[0]?.quads).toHaveLength(1)
			expect(findings[0]?.quads[0]?.[4]).toBeCloseTo(starts[index] ?? 0, 1)
			expect(findings[0]?.quads[0]?.[6]).toBeCloseTo((starts[index] ?? 0) + ((advances[index] ?? 0) * SIZE) / 1000, 1)
		}

		document.destroy()
	})

	it("is whole in the text editor, and replaced as one glyph", { timeout: TIMEOUT }, async () => {
		const document = makeAstral()
		const line = lineTarget(document)

		expect(line.text).toBe(TEXT)

		const glyph = narrowTarget(line, 0, MATH_A.length)

		if (glyph === null) throw new Error("No glyph for the character")

		expect(glyph.text).toBe(MATH_A)
		expect(glyph.chars).toHaveLength(1)

		const overlay = await prepareTextEdit(glyph, CJK_B, nodeFontAssets)

		if (overlay === null) throw new Error("No overlay")

		expect(applyTextEdit(mupdf, document, 0, glyph, overlay.bytes).status).toBe("applied")
		// The new character is wider than the one it replaces, so the order it reads in is left open.
		expect(
			pageChars(document, 0)
				.map(char => char.c)
				.sort()
		).toEqual([CJK_B, "b", GRIN, CJK_B].sort())
		document.destroy()
	})
})
