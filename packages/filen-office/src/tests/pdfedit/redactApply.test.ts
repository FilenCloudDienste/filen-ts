import { readFileSync } from "node:fs"
import { inflateSync } from "node:zlib"
import * as mupdf from "mupdf"
import { describe, expect, it, vi } from "vitest"
import { matchPdfFont } from "../../core/pdfedit/fontMatch"
import { hiddenTerms, REDACTION_SAVE_OPTIONS, type RedactionVerdict } from "../../core/pdfedit/redactVerify"
import { PDF_UNSIGNED } from "../../core/pdfedit/signaturePolicy"
import { layoutTextOverlay } from "../../core/pdfedit/textLayout"
import { CROP_COMMANDS } from "../../dom/pdfedit/commands/crop"
import { pdfCommand } from "../../dom/pdfedit/commands/index"
import type { PdfCommandContext } from "../../dom/pdfedit/commands/types"
import {
	applyAllRedactions,
	markArea,
	markText,
	sanitizeForRedaction,
	scrubTermsForRedaction,
	verifyRedactedPdf
} from "../../dom/pdfedit/redact"
import { splitGlyphs } from "../../dom/pdfedit/redact/singleGlyphs"
import { stripPageStructText } from "../../dom/pdfedit/redact/structure"
import { applyAddText } from "../../dom/pdfedit/textEdit"
import { nodeFontAssets } from "../sheetPdfFixtures"
import { budget } from "../timing"

// What applying a mark takes out of a file, and what it leaves: read from the saved bytes, not through MuPDF.

const TIMEOUT = budget(30_000)

// A file of the objects given, by number (1 is the catalog).
function pdf(objects: Readonly<Record<number, string>>): Uint8Array {
	const count = Math.max(...Object.keys(objects).map(Number)) + 1
	const offsets: number[] = []
	let out = "%PDF-1.7\n"

	for (let number = 1; number < count; number++) {
		offsets.push(out.length)
		out += `${String(number)} 0 obj\n${objects[number] ?? "null"}\nendobj\n`
	}

	const rows = offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")

	return new TextEncoder().encode(
		`${out}xref\n0 ${String(count)}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${String(count)} /Root 1 0 R >>\nstartxref\n${String(out.length)}\n%%EOF`
	)
}

const stream = (entries: string, content: string): string =>
	`<< ${entries} /Length ${String(content.length)} >>\nstream\n${content}\nendstream`

const FONTS = "/Font << /F << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>"
const show = (text: string, x: number, y: number): string => `BT /F 12 Tf ${String(x)} ${String(y)} Td (${text}) Tj ET`
// Page space (y down) of a 300 × 300 page.
const box = (x0: number, y0: number, x1: number, y1: number): [number, number, number, number] => [x0, 300 - y1, x1, 300 - y0]
const form = (content: string, entries = "", resources = FONTS): string =>
	stream(`/Type /XObject /Subtype /Form /BBox [0 0 300 300] /Resources << ${resources} >> ${entries}`, content)

const open = (bytes: Uint8Array): mupdf.PDFDocument => new mupdf.PDFDocument(bytes)

const save = (document: mupdf.PDFDocument): Uint8Array => document.saveToBuffer(REDACTION_SAVE_OPTIONS).asUint8Array().slice()

// Everything a file holds: its bytes, and each stream in them inflated.
function contents(bytes: Uint8Array): string {
	const raw = Buffer.from(bytes)
	const text = raw.toString("latin1")
	let out = text

	for (let at = text.indexOf("stream\n"); at >= 0; at = text.indexOf("stream\n", at + 1)) {
		if (text.slice(at - 3, at) === "end") continue

		try {
			out += inflateSync(raw.subarray(at + 7), { finishFlush: 2 }).toString("latin1")
		} catch {
			// Not a deflated stream: its bytes are in `text`.
		}
	}

	return out
}

// The first page, in gray, as wide as its box.
function pixels(document: mupdf.PDFDocument): Uint8Array {
	const loaded = document.loadPage(0)
	const pixmap = loaded.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray)
	const out = new Uint8Array(pixmap.getPixels())

	pixmap.destroy()
	loaded.destroy()

	return out
}

interface Applied {
	readonly bytes: Uint8Array
	readonly text: string
	readonly hidden: readonly string[]
	readonly verdict: RedactionVerdict
	readonly pages: readonly number[]
}

interface Marks {
	readonly areas?: readonly [number, number, number, number][]
	readonly texts?: readonly [number, number, number, number][]
	readonly sanitize?: boolean
	readonly removeAnnotations?: boolean
}

// Marks the first page, applies, saves and verifies.
function redact(document: mupdf.PDFDocument, { areas = [], texts = [], sanitize = false, removeAnnotations = true }: Marks): Applied {
	const page = document.loadPage(0)

	for (const area of areas) markArea(page, area)
	for (const [x0, y0, x1, y1] of texts) markText(page, [[x0, y0, x1, y0, x0, y1, x1, y1]])

	page.destroy()

	const applied = applyAllRedactions(mupdf, document, { removeAnnotations })

	if (sanitize) sanitizeForRedaction(document)

	const bytes = save(document)
	const check = open(bytes)
	const verdict = verifyRedactedPdf(mupdf, check, {
		regions: applied.regions,
		terms: [],
		hidden: hiddenTerms(applied.hidden),
		sanitized: sanitize,
		annotationsRemoved: removeAnnotations
	})

	check.destroy()

	return { bytes, text: contents(bytes), hidden: applied.hidden, verdict, pages: applied.pages }
}

describe("the value of a redacted field", () => {
	const SSN: [number, number, number, number] = [40, 195, 210, 225]

	// Two pages of fields under the named parent "form1": "ssn" (a nameless node, then a widget on each page), a text
	// field, a check box whose on state is "Married" and an unsigned signature. `extra`: entries of the parent.
	function nested(extra = "", ssn = "/V (SECRET)", name = "/V (Alice)"): mupdf.PDFDocument {
		const widget = (parent: string, y: number, page: number, entries: string, appearance = "<< /N 20 0 R >>"): string =>
			`<< /Type /Annot /Subtype /Widget /F 4 /P ${String(page)} 0 R /Parent ${parent} /Rect [50 ${String(y)} 200 ${String(y + 20)}] /AP ${appearance} ${entries} >>`

		return open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /DA (/F 12 Tf 0 g) >> >>",
				2: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
				3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << ${FONTS} >> /Annots [8 0 R 10 0 R] >>`,
				4: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << ${FONTS} >> /Annots [9 0 R 11 0 R 12 0 R] >>`,
				5: `<< /T (form1) /Kids [6 0 R 10 0 R 11 0 R 12 0 R] ${extra} >>`,
				6: `<< /T (ssn) /FT /Tx /Parent 5 0 R /Kids [7 0 R 9 0 R] ${ssn} >>`,
				7: "<< /Parent 6 0 R /Kids [8 0 R] >>",
				8: widget("7 0 R", 200, 3, ""),
				9: widget("6 0 R", 200, 4, ""),
				10: widget("5 0 R", 100, 3, `/T (name) /FT /Tx ${name}`),
				11: widget("5 0 R", 100, 4, "/T (status) /FT /Btn /V /Married /AS /Married", "<< /N << /Married 20 0 R /Off 20 0 R >> >>"),
				12: widget("5 0 R", 50, 4, "/T (sig) /FT /Sig"),
				20: form("0 1 0 rg 0 0 150 20 re f")
			})
		)
	}
	const drawn = (document: mupdf.PDFDocument, number: number): boolean => !document.newIndirect(number).get("AP").isNull()

	it("leaves the other fields of a named parent drawn, whether a mark or a searched term clears it", () => {
		const marked = nested()

		expect(redact(marked, { areas: [box(...SSN)] }).pages).toEqual([0, 1])

		const scrubbed = nested()

		expect(scrubTermsForRedaction(mupdf, scrubbed, [{ text: "SECRET", matchCase: true, wholeWord: true }])).toEqual([0, 1])

		for (const document of [marked, scrubbed]) {
			expect([9, 10, 11, 12].map(number => drawn(document, number))).toEqual([false, true, true, true])
			expect(document.newIndirect(11).get("AP", "N", "Married").isNull()).toBe(false)
			expect(document.newIndirect(6).get("V").isNull()).toBe(true)
			expect(document.newIndirect(10).get("V").asString()).toBe("Alice")
		}
	})

	it("clears the fields that inherited a value, not those with their own", () => {
		const document = nested("/V (SECRET)", "", "")

		redact(document, { areas: [box(...SSN)] })
		expect(document.newIndirect(5).get("V").isNull()).toBe(true)
		expect([9, 10, 11].map(number => drawn(document, number))).toEqual([false, false, true])
	})

	it("clears every field of the redacted field's name, as a duplicated page leaves them", () => {
		const widget = (page: number): string =>
			`<< /Type /Annot /Subtype /Widget /F 4 /FT /Tx /T (ssn) /V (SECRET) /P ${String(page)} 0 R /Rect [50 200 200 220] /AP << /N 20 0 R >> >>`
		const document = open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R 6 0 R] >> >>",
				2: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
				3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [5 0 R] >>",
				4: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [6 0 R] >>",
				5: widget(3),
				6: widget(4),
				20: form(show("SECRET", 2, 5))
			})
		)
		const { text, pages } = redact(document, { areas: [box(...SSN)] })

		expect(pages).toEqual([0, 1])
		expect(text).not.toContain("SECRET")
	})

	it.each(["two widgets of one field", "fields of one name"])("switches a check box off wherever it shows: %s", kind => {
		const kids = kind === "two widgets of one field"
		const button = "/FT /Btn /T (hiv) /V /Yes"
		const widget = (page: number): string =>
			`<< /Type /Annot /Subtype /Widget /F 4 ${kids ? "/Parent 7 0 R" : button} /AS /Yes /P ${String(page)} 0 R /Rect [50 200 70 220] /AP << /N << /Yes 20 0 R /Off 21 0 R >> >> >>`
		const document = open(
			pdf({
				1: `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [${kids ? "7 0 R" : "5 0 R 6 0 R"}] >> >>`,
				2: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
				3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [5 0 R] >>",
				4: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [6 0 R] >>",
				5: widget(3),
				6: widget(4),
				...(kids ? { 7: `<< ${button} /Kids [5 0 R 6 0 R] >>` } : {}),
				20: form("0 0 20 20 re f"),
				21: form("")
			})
		)
		const { bytes, pages } = redact(document, { areas: [box(...SSN)], sanitize: true })
		const other = open(bytes).loadPage(1)

		expect(pages).toEqual([0, 1])
		expect(other.getWidgets()[0]?.getObject().get("AS").asName()).toBe("Off")
		expect(
			other
				.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray)
				.getPixels()
				.every(value => value === 255)
		).toBe(true)
	})

	it("drops the rich text and the selected indices of a field that keeps another widget", () => {
		const document = nested("", "/V (SECRET) /RV (<body>SECRET</body>) /I [1] /Opt [(one) (two)]")

		expect(redact(document, { areas: [box(...SSN)], sanitize: true }).text).not.toContain("SECRET")
		expect(document.newIndirect(6).get("I").isNull()).toBe(true)
		expect(document.newIndirect(6).get("Kids").length).toBe(1)
	})

	it.each([false, true])("drops the XFA packet of a hybrid form, sanitized: %s", sanitize => {
		const document = open(new Uint8Array(readFileSync(new URL("../fixtures/pdfforms/hybrid-xfa.pdf", import.meta.url))))
		const [x0, y0, x1, y1] = document.loadPage(0).getWidgets()[0]?.getBounds() ?? [0, 0, 0, 0]

		expect(document.getTrailer().get("Root", "AcroForm", "XFA").isNull()).toBe(false)
		expect(redact(document, { areas: [[x0, y0, x1, y1]], sanitize }).text).not.toContain("xdp")
		expect(document.getTrailer().get("Root", "AcroForm", "XFA").isNull()).toBe(true)
	})
})

describe("objects a redaction removes", () => {
	const AREA = box(40, 40, 260, 260)

	// A field, a comment with a popup and a reply, a free text box and a link, all under AREA and all named by the
	// structure tree; a note apart from it.
	function annotated(tagged: boolean): mupdf.PDFDocument {
		const annotation = (subtype: string, y: number, key: number, entries: string): string =>
			`<< /Type /Annot /Subtype /${subtype} /P 3 0 R /StructParent ${String(key)} /Rect [50 ${String(y)} 200 ${String(y + 15)}] ${entries} >>`
		const element = (target: number, kid: string): string =>
			`<< /Type /StructElem /S /Annot /P 31 0 R /Pg 3 0 R /K ${kid.replace("#", `<< /Type /OBJR /Obj ${String(target)} 0 R >>`)} >>`

		return open(
			pdf({
				1: `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [9 0 R] /CO [9 0 R 10 0 R] >> ${tagged ? "/StructTreeRoot 30 0 R" : ""} >>`,
				2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
				3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /StructParents 0 /Annots [10 0 R 11 0 R 12 0 R 13 0 R 14 0 R 15 0 R 16 0 R] /Resources << ${FONTS} >> >>`,
				9: "<< /T (SECRET-T) /TU (SECRET-TU) /FT /Tx /V (SECRET-V) /Kids [10 0 R] >>",
				10: annotation("Widget", 200, 1, "/Parent 9 0 R /F 4 /AP << /N 20 0 R >>"),
				11: annotation("Text", 180, 2, "/Contents (SECRET-C) /Popup 12 0 R"),
				12: "<< /Type /Annot /Subtype /Popup /Parent 11 0 R /Rect [210 180 250 200] /Contents (SECRET-P) >>",
				13: annotation("Text", 5, 3, "/Contents (SECRET-R) /IRT 11 0 R"),
				14: annotation("FreeText", 150, 4, "/Contents (SECRET-F) /DA (/Helv 12 Tf 0 g)"),
				15: annotation("Link", 100, 5, "/Contents (SECRET-L) /A << /S /URI /URI (http://SECRET-U) >>"),
				16: annotation("Text", 280, 6, "/Contents (Apart)"),
				20: form(show("SECRET-AP", 2, 5)),
				30: "<< /Type /StructTreeRoot /K 31 0 R /ParentTree << /Nums [1 32 0 R 2 33 0 R 3 34 0 R 4 35 0 R 5 36 0 R 6 37 0 R] >> >>",
				31: "<< /Type /StructElem /S /Document /P 30 0 R /K [32 0 R 33 0 R 34 0 R 35 0 R 36 0 R 37 0 R] >>",
				32: element(10, "#"),
				33: element(11, "[#]"),
				34: element(13, "40 0 R"),
				35: element(14, "[7 #]"),
				36: element(15, "# /Alt (SECRET-ALT)"),
				37: element(16, "# /Alt (Kept)"),
				40: "<< /Type /OBJR /Obj 13 0 R >>"
			})
		)
	}

	it.each([
		[true, true],
		[true, false],
		[false, false]
	])("leaves nothing of them in the file (tagged: %s, sanitized: %s)", (tagged, sanitize) => {
		const document = annotated(tagged)
		const { text, verdict } = redact(document, { areas: [AREA], sanitize })

		expect(text.match(/SECRET[-\w]*/g)).toBeNull()
		expect(text).toContain("Apart")
		expect(verdict).toEqual({ ok: true })
		expect(document.getTrailer().get("Root", "AcroForm", "CO").length).toBe(0)
		expect(document.findPage(0).get("Annots").length).toBe(1)

		if (!tagged) return

		// The tree names none of them, and keeps what it says of the note.
		expect([32, 33, 34, 35, 36].map(number => document.newIndirect(number).get("K").toString())).toEqual([
			"null",
			"[]",
			"null",
			"[7]",
			"null"
		])
		expect(document.newIndirect(37).get("K", "Obj").asIndirect()).toBe(16)
		expect(document.newIndirect(37).get("Alt").asString()).toBe("Kept")
	})

	it("comes back with an undo", () => {
		const document = annotated(true)

		document.enableJournal()

		const page = document.loadPage(0)

		markArea(page, AREA)
		page.destroy()

		const state = (): string => Array.from({ length: 41 }, (_, index) => document.newIndirect(index).resolve().toString()).join("\n")
		const before = state()

		document.beginOperation("Apply")
		applyAllRedactions(mupdf, document, { removeAnnotations: true })
		document.endOperation()
		expect(state()).not.toContain("SECRET")
		document.undo()
		expect(state()).toBe(before)
	})

	it("goes with what a crop deletes", () => {
		const document = annotated(true)
		const args = { pages: [0], margins: { left: 0, top: 0, right: 0, bottom: 270 } }

		CROP_COMMANDS["crop.removeOutside"].run({ mupdf, document } as PdfCommandContext, args)

		const text = contents(save(document))

		expect(text.match(/SECRET[-\w]*/g)).toBeNull()
		expect(text).toContain("Apart")
	})

	it("keeps a link another page lists too", () => {
		const document = open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R >>",
				2: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
				3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [10 0 R] >>",
				4: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [10 0 R] >>",
				10: "<< /Type /Annot /Subtype /Link /Rect [50 200 200 220] /A << /S /URI /URI (http://example.com) >> >>"
			})
		)

		redact(document, { areas: [AREA] })
		expect(document.findPage(0).get("Annots").length).toBe(0)
		expect(
			document
				.loadPage(1)
				.getLinks()
				.map(link => link.getURI())
		).toEqual(["http://example.com"])
	})

	it.each([
		["by its owner", "/StmOwn 10 0 R"],
		["by the stream alone", ""]
	])("lets go of a comment's appearance the structure tree names %s", (_, owner) => {
		const kid = (entries: string): string => `<< /Type /MCR /Pg 3 0 R /MCID 0 ${entries} >>`
		const document = open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 30 0 R >>",
				2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
				3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [10 0 R 11 0 R] >>",
				10: "<< /Type /Annot /Subtype /Stamp /P 3 0 R /StructParent 0 /Rect [50 200 200 220] /AP << /N 20 0 R >> >>",
				11: "<< /Type /Annot /Subtype /Stamp /P 3 0 R /Rect [50 50 200 70] /AP << /N 21 0 R >> >>",
				20: form(`/P << /MCID 0 >> BDC ${show("SECRET", 2, 5)} EMC`, "/StructParents 1"),
				21: form(`/P << /MCID 0 >> BDC ${show("Other", 2, 5)} EMC`, "/StructParents 2"),
				30: "<< /Type /StructTreeRoot /K [31 0 R 32 0 R] /ParentTree << /Nums [0 31 0 R 1 [32 0 R] 2 [31 0 R]] >> >>",
				31: `<< /Type /StructElem /S /Annot /P 30 0 R /Pg 3 0 R /K [<< /Type /OBJR /Obj 10 0 R >> ${kid("/Stm 21 0 R")}] >>`,
				32: `<< /Type /StructElem /S /P /P 30 0 R /Pg 3 0 R /Alt (SECRET) /K [${kid(`/Stm 20 0 R ${owner}`)}] >>`
			})
		)
		const { text, verdict } = redact(document, { areas: [box(40, 190, 210, 230)], sanitize: true })

		expect(text).not.toContain("SECRET")
		expect(verdict).toEqual({ ok: true })
		expect(document.newIndirect(32).get("K").length).toBe(0)
		expect(document.newIndirect(31).get("K", 0, "Stm").asIndirect()).toBe(21)
	})

	// A field shown on two pages, each widget and its appearance named by an element of its page; `second`: the second
	// widget's appearance. A stamp on the second page shows object 21 as well.
	function taggedField(second: number): mupdf.PDFDocument {
		const widget = (page: number, appearance: number): string =>
			`<< /Type /Annot /Subtype /Widget /F 4 /Parent 7 0 R /P ${String(page)} 0 R /StructParent ${String(page)} /Rect [50 200 200 220] /AP << /N ${String(appearance)} 0 R >> >>`
		const element = (page: number, kid: string): string =>
			`<< /Type /StructElem /S /Form /P 30 0 R /Pg ${String(page)} 0 R /ActualText (SECRET) /K [<< ${kid} >>] >>`
		const drawn = (text: string, key: number): string =>
			form(`/P << /MCID 0 >> BDC ${show(text, 2, 5)} EMC`, `/StructParents ${String(key)}`)

		return open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [7 0 R] >> /StructTreeRoot 30 0 R >>",
				2: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
				3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 9 0 R /Resources << ${FONTS} >> /Annots [5 0 R] >>`,
				4: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [6 0 R 8 0 R] >>",
				5: widget(3, 20),
				6: widget(4, second),
				7: "<< /T (ssn) /FT /Tx /V (SECRET) /Kids [5 0 R 6 0 R] >>",
				8: "<< /Type /Annot /Subtype /Stamp /P 4 0 R /Rect [50 50 200 70] /AP << /N 21 0 R >> >>",
				9: stream("", show("SECRET", 60, 205)),
				20: drawn("SECRET", 0),
				21: drawn("Shared", 1),
				22: drawn("SECRET", 2),
				30: "<< /Type /StructTreeRoot /K [31 0 R 32 0 R 33 0 R 34 0 R 35 0 R] /ParentTree << /Nums [0 [31 0 R] 1 [32 0 R] 2 [33 0 R] 3 34 0 R 4 35 0 R] >> >>",
				31: element(3, "/Type /MCR /Stm 20 0 R /MCID 0"),
				32: element(4, "/Type /MCR /Stm 21 0 R /MCID 0").replace("SECRET", "Kept"),
				33: element(4, "/Type /MCR /Stm 22 0 R /MCID 0"),
				34: element(3, "/Type /OBJR /Obj 5 0 R"),
				35: element(4, "/Type /OBJR /Obj 6 0 R")
			})
		)
	}

	it("lets go of the appearance of the field's widget on another page too", () => {
		const document = taggedField(22)
		const { text, verdict } = redact(document, { areas: [box(40, 190, 210, 230)], sanitize: true })
		const kids = (element: number): number => document.newIndirect(element).get("K").length

		expect(text).not.toContain("SECRET")
		expect(verdict).toEqual({ ok: true })
		expect([31, 32, 33, 34, 35].map(kids)).toEqual([0, 1, 0, 0, 1])
	})

	it("lets go of every appearance of a field a searched term clears", () => {
		const document = taggedField(22)

		document.newIndirect(3).delete("Contents")

		for (const element of [31, 33, 34, 35]) document.newIndirect(element).delete("ActualText")

		expect(scrubTermsForRedaction(mupdf, document, [{ text: "SECRET", matchCase: false, wholeWord: false }])).toEqual([0, 1])

		const text = contents(save(document))

		expect(text).not.toContain("SECRET")
		expect(text).toContain("Shared")
	})

	it("keeps the tags of an appearance another annotation of that page shows", () => {
		const document = taggedField(21)
		const { text } = redact(document, { areas: [box(40, 190, 210, 230)] })

		expect(text).toContain("Shared")
		expect(document.newIndirect(32).get("K", 0, "Stm").asIndirect()).toBe(21)
		expect(document.newIndirect(32).get("ActualText").asString()).toBe("Kept")
	})

	it("looks for a covered word the tags of the field's other widget still spell out", () => {
		const document = taggedField(22)

		// Nothing leads from the widget to its element.
		document.newIndirect(6).delete("StructParent")

		expect(redact(document, { areas: [box(40, 190, 210, 230)] }).verdict).toEqual({
			ok: false,
			failure: { code: "term", term: "SECRET", place: "tags" }
		})
	})

	it("keeps an annotation's appearance another one shares", () => {
		const note = (y: number): string =>
			`<< /Type /Annot /Subtype /Stamp /P 3 0 R /Rect [50 ${String(y)} 200 ${String(y + 20)}] /AP << /N 20 0 R >> >>`
		const document = open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R >>",
				2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
				3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Annots [10 0 R 11 0 R] >>",
				10: note(200),
				11: note(50),
				20: form(show("SHARED", 2, 5))
			})
		)

		expect(redact(document, { areas: [box(40, 190, 210, 230)] }).text).toContain("SHARED")
		expect(document.newIndirect(11).get("AP", "N").asIndirect()).toBe(20)
	})
})

describe("text alternatives inside the forms a page draws", () => {
	const SECRET = box(50, 195, 250, 215)
	const tagged = (properties: string, text: string, y: number): string => `/Span ${properties} BDC ${show(text, 60, y)} EMC`
	const content = (first: string): string => `${tagged(first, "SECRET", 200)} ${tagged("<< /ActualText (Kept) >>", "Other", 100)}`
	const INLINE = "<< /ActualText (SECRET) /Alt (SECRET) /E (SECRET) >>"

	const RESOURCES = `/Resources << ${FONTS} /XObject << /X 10 0 R >> >>`

	// Two pages, the first drawing the form 10.
	function drawing(objects: Readonly<Record<number, string>>, page = "q /X Do Q"): mupdf.PDFDocument {
		return open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R >>",
				2: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
				3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 5 0 R ${RESOURCES} >>`,
				4: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 6 0 R >>",
				5: stream("", page),
				6: stream("", ""),
				...objects
			})
		)
	}

	const cases: readonly (readonly [string, Readonly<Record<number, string>>, string?])[] = [
		["inline", { 10: form(content(INLINE)) }],
		["among the properties", { 10: form(content("/P0"), "", `${FONTS} /Properties << /P0 11 0 R >>`), 11: INLINE }],
		["in a nested form", { 10: form("q /Y Do Q", "", "/XObject << /Y 11 0 R >>"), 11: form(content(INLINE)) }],
		[
			"in a nested form without resources",
			{
				10: form("q /Y Do Q", "", `${FONTS} /XObject << /Y 11 0 R >> /Properties << /P0 12 0 R >>`),
				11: stream("/Type /XObject /Subtype /Form /BBox [0 0 300 300]", content("/P0")),
				12: INLINE
			}
		],
		["in a form of a marked section", { 10: form(content(INLINE)) }, "/Figure << /MCID 0 >> BDC /X Do EMC"]
	]

	for (const [name, objects, page] of cases) {
		it.each(["areas", "texts"] as const)(`go with the redacted text and stay with the rest, ${name}, marked by %s`, kind => {
			const { text, verdict } = redact(drawing(objects, page), { [kind]: [SECRET] })

			expect(text).not.toContain("SECRET")
			expect(text).toContain("/ActualText(Kept)")
			expect(verdict).toEqual({ ok: true })
		})
	}

	it("go from a run with a part of it left, so an extraction does not return the rest", () => {
		const document = drawing({ 10: form(`/Span << /ActualText (Name: SECRET) >> BDC ${show("Name: SECRET", 60, 200)} EMC`) })
		const { bytes } = redact(document, { texts: [box(97, 195, 250, 215)] })
		const text = open(bytes).loadPage(0).toStructuredText("").asText()

		expect(text).toContain("Name")
		expect(text).not.toContain("SECRET")
	})

	it("go only from the draw a mark covers", () => {
		const document = drawing({ 10: form(content(INLINE)) }, "q /X Do Q q 1 0 0 1 0 -150 cm /X Do Q")
		const { text } = redact(document, { areas: [SECRET] })

		expect(text.match(/\/ActualText\(SECRET\)/g)).toHaveLength(1)
	})

	it("stay on another page that draws the form", () => {
		const document = drawing({
			4: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 6 0 R ${RESOURCES} >>`,
			6: stream("", "/X Do"),
			10: form(content("/P0"), "", `${FONTS} /Properties << /P0 11 0 R >>`),
			11: INLINE
		})

		redact(document, { areas: [SECRET] })
		expect(document.newIndirect(11).get("ActualText").asString()).toBe("SECRET")
		expect(document.findPage(1).get("Resources", "XObject", "X").asIndirect()).toBe(10)
		expect(document.loadPage(1).toStructuredText("").asText()).toContain("SECRET")
	})

	describe("in a form whose original other resources list", () => {
		const page = (contents: number, entries = ""): string =>
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents ${String(contents)} 0 R ${entries} >>`
		const nodes = (entries: string, kids = "3 0 R 4 0 R"): string =>
			`<< /Type /Pages /Kids [${kids}] /Count ${String(kids.split(" R").length - 1)} ${entries} >>`
		const nested = { 10: form("q /Y Do Q", "", "/XObject << /Y 11 0 R >>"), 11: form(content(INLINE)) }
		const SHARED = `<< ${FONTS} /XObject << /X 10 0 R >> >>`
		// Two forms with one resource dictionary, of which only the first draws the form with the text.
		const within = {
			7: `<< ${FONTS} /XObject << /Y 11 0 R >> >>`,
			10: stream("/Type /XObject /Subtype /Form /BBox [0 0 300 300] /Resources 7 0 R", "/Y Do"),
			11: form(content(INLINE)),
			12: stream("/Type /XObject /Subtype /Form /BBox [0 0 300 300] /Resources 7 0 R", show("Another", 50, 80))
		}

		it.each([
			["inherited, one page", { 2: nodes(RESOURCES, "3 0 R"), 3: page(5), ...nested }],
			["inherited, a page that does not draw it", { 2: nodes(RESOURCES), 3: page(5), 4: page(6), ...nested }],
			["shared", { 3: page(5, "/Resources 7 0 R"), 4: page(6, "/Resources 7 0 R"), 7: SHARED, ...nested }],
			["listed again", { 4: page(6, RESOURCES), ...nested }],
			[
				"beside an annotation drawing another form",
				{
					2: nodes(RESOURCES),
					3: page(5),
					4: page(6, "/Annots [12 0 R]"),
					...nested,
					12: "<< /Type /Annot /Subtype /Stamp /Rect [0 0 9 9] /AP << /N 13 0 R >> >>",
					13: form(show("Stamped", 9, 9))
				}
			],
			[
				"forms that share their resources",
				{
					3: page(5, "/Resources << /XObject << /X 10 0 R >> >>"),
					4: page(6, `/Resources << ${FONTS} /XObject << /Z 12 0 R >> >>`),
					6: stream("", `${show("Other", 50, 50)} /Z Do`),
					...within
				}
			],
			[
				"a page lists what a form draws",
				{ 3: page(5, "/Resources << /XObject << /X 10 0 R >> >>"), 4: page(6, "/Resources 7 0 R"), ...within }
			],
			[
				"shared with its annotation's appearance",
				{
					3: page(5, "/Resources 7 0 R /Annots [14 0 R]"),
					4: page(6),
					...within,
					10: form("", "", "/XObject << /Y 11 0 R >>"),
					5: stream("", "/Y Do"),
					14: "<< /Type /Annot /Subtype /Stamp /Rect [0 0 9 9] /AP << /N 12 0 R >> >>"
				}
			],
			[
				"the document's form lists it",
				{
					1: "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [] /DR 7 0 R >> >>",
					3: page(5, "/Resources 7 0 R"),
					4: page(6),
					...within,
					5: stream("", "/Y Do")
				}
			],
			[
				"a field no page shows has it",
				{
					1: "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [14 0 R] >> >>",
					3: page(5, "/Resources << /XObject << /X 11 0 R >> >>"),
					4: page(6),
					...within,
					14: "<< /Type /Annot /Subtype /Widget /FT /Tx /T (field) /Rect [0 0 9 9] /AP << /N 11 0 R >> >>"
				}
			],
			[
				"the form that lists it is drawn elsewhere",
				{
					3: page(5, "/Resources << /XObject << /X 11 0 R /Z 12 0 R >> >>"),
					4: page(6, `/Resources << ${FONTS} /XObject << /Z 12 0 R >> >>`),
					5: stream("", "/X Do /Z Do"),
					6: stream("", `${show("Other", 50, 50)} /Z Do`),
					...within
				}
			]
		])("go with it: %s", (_, objects) => {
			for (const sanitize of [false, true]) {
				const { text, verdict } = redact(drawing(objects), { areas: [SECRET], sanitize })

				expect(text).not.toContain("SECRET")
				expect(text).toContain("(Other)")
				expect(verdict).toEqual({ ok: true })
			}
		})

		// MuPDF decodes no Brotli, and no predictor of so many colours.
		it.each([
			["compression", "/Filter /BrotliDecode"],
			["predictor", "/Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 99 >>"]
		])("go though a stream with an unknown %s is in the file, and stay where that may draw them", (_, filter) => {
			const unread = stream(`/Type /XObject /Subtype /Form /BBox [0 0 9 9] ${filter}`, "unreadable")
			const stamped = {
				12: "<< /Type /Annot /Subtype /Stamp /Rect [0 0 9 9] /AP << /N 13 0 R >> >>",
				13: unread
			}
			const lists = `/Resources << ${FONTS} /XObject << /X 10 0 R /Z 13 0 R >> >>`
			const listsNot = `/Resources << ${FONTS} /XObject << /Z 13 0 R >> >>`

			for (const [name, stays, objects] of [
				["the page's annotation", false, { 3: page(5, "/Annots [12 0 R]"), 4: page(6), ...stamped }],
				["another page's annotation", false, { 3: page(5), 4: page(6, `/Annots [12 0 R] ${listsNot}`), ...stamped }],
				["another page's form", false, { 3: page(5), 4: page(6, listsNot), 6: stream("", "/Z Do"), 13: unread }],
				["another page's annotation beside it", true, { 3: page(5), 4: page(6, "/Annots [12 0 R]"), ...stamped }],
				["another page's form beside it", true, { 3: page(5), 4: page(6, lists), 6: stream("", "/Z Do"), 13: unread }],
				["another page", true, { 3: page(5), 4: page(6), 6: unread }]
			] as const) {
				const document = drawing({ 2: nodes(RESOURCES), ...objects, 10: form(content(INLINE)) })
				const { text } = redact(document, { areas: [SECRET], removeAnnotations: false })

				expect(document.loadPage(0).toStructuredText("").asText(), name).not.toContain("SECRET")
				expect(text.includes("SECRET"), name).toBe(stays)
			}
		})

		it("go with a pattern's cell and a picture, where nothing else draws them", () => {
			const patterns = `/Resources << ${FONTS} /Pattern << /P0 11 0 R >> /XObject << /Im 12 0 R >> >>`
			const document = drawing(
				{
					2: nodes(patterns),
					3: page(5),
					4: page(6),
					11: stream(
						`/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 300 300] /XStep 300 /YStep 300 /Resources << ${FONTS} >>`,
						show("SECRET", 60, 200)
					),
					12: stream("/Type /XObject /Subtype /Image /Width 7 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray", "PICTURE")
				},
				"/Pattern cs /P0 scn 50 190 200 30 re f q 150 0 0 10 60 200 cm /Im Do Q"
			)
			const { text, verdict } = redact(document, { areas: [SECRET] })

			expect(text).not.toMatch(/SECRET|PICTURE/)
			expect(verdict).toEqual({ ok: true })
		})

		it.each([
			["another page draws it", { 4: page(6), 6: stream("", "/X Do") }],
			[
				"another page's annotation shows it",
				{ 4: page(6, "/Annots [12 0 R]"), 12: "<< /Type /Annot /Subtype /Stamp /Rect [0 0 300 300] /AP << /N 10 0 R >> >>" }
			]
		])("stay where %s", (_, objects) => {
			const document = drawing({ 2: nodes(RESOURCES), 3: page(5), ...objects, 10: form(content(INLINE)) })
			const { bytes } = redact(document, { areas: [SECRET] })

			expect(open(bytes).loadPage(0).toStructuredText("").asText()).not.toContain("SECRET")

			const other = open(bytes).loadPage(1)
			const shown = [other, ...other.getAnnotations().map(annotation => annotation.toDisplayList())]

			expect(shown.map(drawn => drawn.toStructuredText("").asText()).join("")).toContain("SECRET")

			// Until that page is redacted too.
			const second = document.loadPage(1)

			markArea(second, SECRET)
			second.destroy()
			applyAllRedactions(mupdf, document, { removeAnnotations: true })
			expect(contents(save(document))).not.toContain("SECRET")
		})
	})

	it("go with a pattern nothing paints with any more, and stay with one still painted", () => {
		const cell = (text: string, y: number): string =>
			stream(
				`/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 300 300] /XStep 300 /YStep 300 /Resources << ${FONTS} >>`,
				`/Span << /ActualText (${text}) >> BDC ${show(text, 60, y)} EMC`
			)
		const patterns = "/Pattern << /P0 11 0 R /P1 12 0 R >>"
		const paint = "/Pattern cs /P0 scn 50 190 200 30 re f /P1 scn 50 20 50 50 re f"

		for (const objects of [
			{ 10: form(paint, "", patterns), 11: cell("SECRET", 200), 12: cell("Kept", 30) },
			{
				3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 5 0 R /Resources << ${patterns} >> >>`,
				5: stream("", paint),
				11: cell("SECRET", 200),
				12: cell("Kept", 30)
			}
		]) {
			const { text, bytes, verdict } = redact(drawing(objects), { areas: [SECRET] })

			expect(text).not.toContain("SECRET")
			expect(text).toContain("/ActualText (Kept)")
			expect(verdict).toEqual({ ok: true })

			// The pattern left is still painted.
			const page = open(bytes).loadPage(0)

			expect(page.toStructuredText("").asText()).toContain("Kept")
		}
	})

	it.each([
		["what the form's own marked content belongs to", "/MCR", "/StructParents 7"],
		["what the form is as a whole", "/OBJR", "/StructParent 7"]
	])("go from the structure tree by %s, which then names the redacted copy", (_, type, key) => {
		const reference = type === "/MCR" ? "/Stm 10 0 R /MCID 0" : "/Obj 10 0 R"
		const inside = type === "/MCR" ? `/P << /MCID 0 >> BDC ${show("SECRET", 60, 200)} EMC` : show("SECRET", 60, 200)
		const document = drawing({
			1: "<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 30 0 R >>",
			10: form(inside, key),
			30: `<< /Type /StructTreeRoot /K 31 0 R /ParentTree << /Nums [7 ${type === "/MCR" ? "[31 0 R]" : "31 0 R"}] >> >>`,
			31: `<< /Type /StructElem /S /P /P 30 0 R /Pg 3 0 R /Alt (SECRET) /K [<< /Type ${type} ${reference} >>] >>`
		})
		const { text, verdict } = redact(document, { areas: [SECRET] })
		const copy = document.findPage(0).get("Resources", "XObject").toString()

		expect(text).not.toContain("SECRET")
		expect(verdict).toEqual({ ok: true })
		expect(copy).toContain(
			` ${String(
				document
					.newIndirect(31)
					.get("K", 0, type === "/MCR" ? "Stm" : "Obj")
					.asIndirect()
			)} 0 R`
		)
	})

	it("go from a form's tags, not from the page's marked content of the same number", () => {
		const document = drawing(
			{
				1: "<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 30 0 R >>",
				3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /StructParents 0 /Contents 5 0 R /Resources << ${FONTS} /XObject << /X 10 0 R >> >> >>`,
				10: form(`/P << /MCID 0 >> BDC ${show("SECRET", 60, 200)} EMC`, "/StructParents 1"),
				30: "<< /Type /StructTreeRoot /K [31 0 R 32 0 R] /ParentTree << /Nums [0 [31 0 R] 1 [32 0 R]] >> >>",
				31: "<< /Type /StructElem /S /P /P 30 0 R /Pg 3 0 R /Alt (Heading) /K 0 >>",
				32: "<< /Type /StructElem /S /P /P 30 0 R /Pg 3 0 R /Alt (SECRET) /K << /Type /MCR /Stm 10 0 R /MCID 0 >> >>"
			},
			`/P << /MCID 0 >> BDC ${show("Heading", 60, 100)} EMC /X Do`
		)

		redact(document, { areas: [SECRET] })
		expect(document.newIndirect(31).get("Alt").asString()).toBe("Heading")
		expect(document.newIndirect(32).get("Alt").isNull()).toBe(true)
	})

	it.each([
		["whole", 400],
		["in part", 90]
	])("go with Arabic text this editor added, covered %s", { timeout: TIMEOUT }, async (_, right) => {
		const document = new mupdf.PDFDocument()

		document.insertPage(-1, document.addPage([0, 0, 595, 842], 0, document.addObject({}), ""))

		const overlay = await layoutTextOverlay({
			pageWidth: 595,
			pageHeight: 842,
			frame: { origin: [72, 120], direction: [1, 0], width: null, lineHeight: 14 },
			style: { font: matchPdfFont({ name: "Arimo", bold: false, italic: false, serif: false, mono: false }), size: 12, color: 0 },
			text: "محمد علي",
			assets: nodeFontAssets
		})

		applyAddText(mupdf, document, 0, overlay.bytes)
		expect(contents(save(document))).toContain("/ActualText")

		const { text, bytes } = redact(document, { areas: [[60, 90, right, 140]] })
		const left = open(bytes).loadPage(0).toStructuredText("").asText()

		expect(text).not.toMatch(/\/ActualText\s*(?:<[^>]+>|\([^)]+\))/)
		expect(left).not.toContain("محمد علي")
	})
})

describe("the covered words the check looks for in the tags", () => {
	const LINE = box(50, 195, 290, 215)

	// A paragraph (MCID 0) in a section, and a figure (MCID 1) beside it.
	function figures(sectionAlt: string, figureAlt: string): mupdf.PDFDocument {
		return open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 30 0 R >>",
				2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
				3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /StructParents 0 /Contents 5 0 R /Resources << ${FONTS} >> >>`,
				5: stream(
					"",
					`/P << /MCID 0 >> BDC ${show("Send this contract with invoice", 60, 200)} EMC /Figure << /MCID 1 >> BDC 60 20 50 50 re f EMC`
				),
				30: "<< /Type /StructTreeRoot /K 31 0 R /ParentTree << /Nums [0 [33 0 R 34 0 R]] >> >>",
				31: "<< /Type /StructElem /S /Document /P 30 0 R /K [32 0 R 34 0 R] >>",
				32: `<< /Type /StructElem /S /Sect /P 31 0 R /Alt (${sectionAlt}) /K 33 0 R >>`,
				33: "<< /Type /StructElem /S /P /P 32 0 R /Pg 3 0 R /K 0 >>",
				34: `<< /Type /StructElem /S /Figure /P 31 0 R /Pg 3 0 R /Alt (${figureAlt}) /K [1] >>`
			})
		)
	}

	it("leave out one the text alternative of an untouched figure uses", () => {
		const { hidden, verdict, text } = redact(figures("About a contract", "A chart with sales"), { areas: [LINE] })

		expect([...hidden].sort()).toEqual(["Send", "contract", "invoice", "this"])
		expect(text).toContain("A chart with sales")
		expect(verdict).toEqual({ ok: true })
	})

	it("keep one an ancestor the stripping missed still spells out", () => {
		const document = figures("About a contract", "A chart with sales")

		// The paragraph names the figure as its parent: the way up misses the section.
		document.newIndirect(33).put("P", document.newIndirect(31))

		const { hidden, verdict } = redact(document, { areas: [LINE] })

		expect(hidden).toContain("contract")
		expect(verdict).toEqual({ ok: false, failure: { code: "term", term: "contract", place: "tags" } })
		expect(stripPageStructText(document, document.findPage(0), "all")).toBe(true)
	})

	it("read the tags once, however many words were covered", () => {
		const words = Array.from({ length: 100 }, (_, index) => `word${String(index).padStart(4, "0")}`)
		const numbers = words.map((_, index) => index)
		const document = open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 30 0 R >>",
				// The tags are read with the first page's marks, before the second page's are stripped.
				2: "<< /Type /Pages /Kids [4 0 R 3 0 R] /Count 2 >>",
				3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /StructParents 0 /Contents 5 0 R /Resources << ${FONTS} >> >>`,
				4: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 6 0 R /Resources << ${FONTS} >> >>`,
				6: stream("", show("First", 60, 200)),
				5: stream(
					"",
					words
						.map(
							(word, index) =>
								`/Span << /MCID ${String(index)} >> BDC ${show(word, 10 + (index % 4) * 70, 290 - Math.floor(index / 4) * 11)} EMC`
						)
						.join(" ")
				),
				30: `<< /Type /StructTreeRoot /K [${numbers.map(index => `${String(100 + index)} 0 R`).join(" ")} 31 0 R] /ParentTree << /Nums [0 [${numbers.map(index => `${String(100 + index)} 0 R`).join(" ")}]] >> >>`,
				31: "<< /Type /StructElem /S /Figure /P 30 0 R /Alt (word0007 and word00071) >>",
				...Object.fromEntries(
					words.map((word, index) => [
						100 + index,
						`<< /Type /StructElem /S /Span /P 30 0 R /Pg 3 0 R /ActualText (${word}) /K ${String(index)} >>`
					])
				)
			})
		)
		let normalised = 0
		const normalize = vi.spyOn(String.prototype, "normalize").mockImplementation(function (this: string) {
			normalised += this.length

			return this
		})

		for (const index of [0, 1]) {
			const page = document.loadPage(index)

			markArea(page, [0, 0, 300, 300])
			page.destroy()
		}

		const { hidden } = applyAllRedactions(mupdf, document, { removeAnnotations: true })

		normalize.mockRestore()

		expect([...hidden].sort()).toEqual(["First", ...words.filter(word => word !== "word0007")])
		// The tags' text, the words, and little else.
		expect(normalised).toBeLessThan(5 * words.join(" ").length)
	})
})

describe("marks applied page after page", () => {
	const PAGES = 12
	const PARAGRAPHS = 20
	const all = Array.from({ length: PAGES }, (_, index) => index)
	const LINE = box(50, 195, 290, 215)

	// Pages with a paragraph each under LINE and more below it, a field with a widget on every page and one of its own
	// each, and a link all pages list.
	function report(): mupdf.PDFDocument {
		const at = (page: number, part: number): number => 100 + page * 50 + part
		const objects: Record<number, string> = {
			1: `<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 5 0 R /AcroForm << /Fields [4 0 R ${all.map(page => `${String(at(page, 41))} 0 R`).join(" ")}] >> >>`,
			2: `<< /Type /Pages /Kids [${all.map(page => `${String(at(page, 0))} 0 R`).join(" ")}] /Count ${String(PAGES)} >>`,
			3: "<< /Type /Annot /Subtype /Link /Rect [50 200 200 220] /Contents (LINK) /A << /S /URI /URI (http://example.com) >> >>",
			4: `<< /T (all) /FT /Tx /V (SECRET) /Kids [${all.map(page => `${String(at(page, 40))} 0 R`).join(" ")}] >>`,
			5: `<< /Type /StructTreeRoot /K [${all.map(page => `${String(at(page, 2))} 0 R`).join(" ")}] /ParentTree 6 0 R >>`,
			6: `<< /Nums [${all.map(page => `${String(page)} [${Array.from({ length: PARAGRAPHS }, (_, index) => `${String(at(page, 3 + index))} 0 R`).join(" ")}]`).join(" ")}] >>`
		}

		for (const page of all) {
			const paragraphs = Array.from({ length: PARAGRAPHS }, (_, index) => index)
			const widget = (entries: string): string =>
				`<< /Type /Annot /Subtype /Widget /F 4 /P ${String(at(page, 0))} 0 R /Rect [50 200 200 220] ${entries} >>`

			objects[at(page, 0)] =
				`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /StructParents ${String(page)} /Contents ${String(at(page, 1))} 0 R /Resources << ${FONTS} >> /Annots [3 0 R ${String(at(page, 40))} 0 R ${String(at(page, 41))} 0 R] >>`
			objects[at(page, 1)] = stream(
				"",
				paragraphs
					.map(
						index =>
							`/P << /MCID ${String(index)} >> BDC ${show(index === 0 ? "SECRET contract" : "Text", 60, 200 - index * 9)} EMC`
					)
					.join(" ")
			)
			objects[at(page, 2)] =
				`<< /Type /StructElem /S /Sect /P 5 0 R /K [${paragraphs.map(index => `${String(at(page, 3 + index))} 0 R`).join(" ")}] >>`

			for (const index of paragraphs)
				objects[at(page, 3 + index)] =
					`<< /Type /StructElem /S /P /P ${String(at(page, 2))} 0 R /Pg ${String(at(page, 0))} 0 R /K ${String(index)} ${index === 0 ? "/ActualText (SECRET)" : index === 9 ? "/Alt (Our contract)" : ""} >>`

			objects[at(page, 40)] = widget("/Parent 4 0 R")
			objects[at(page, 41)] = widget(`/FT /Tx /T (own${String(page)}) /V (SECRET)`)
		}

		return open(pdf(objects))
	}

	// One step of the editor's history.
	function step(document: mupdf.PDFDocument, name: string, args: unknown): void {
		const context: PdfCommandContext = {
			mupdf,
			document,
			signatures: PDF_UNSIGNED,
			page: index => document.loadPage(index),
			pageOf: number => all.find(index => document.findPage(index).asIndirect() === number),
			now: () => new Date(0)
		}

		document.beginOperation(name)
		pdfCommand(name)?.run(context, args)
		document.endOperation()
	}

	const apply = (document: mupdf.PDFDocument, page: number): void => {
		step(document, "redact.apply", { page, removeAnnotations: true, terms: [], sanitize: false })
	}
	const mark = (document: mupdf.PDFDocument, pages: readonly number[]): void => {
		for (const page of pages) step(document, "redact.markArea", { page, rect: LINE })
	}
	it.each(["steps", "a batch", "a crop", "a scrub"])("reads the structure tree, the form and the pages' annotations once: %s", how => {
		const document = report()

		if (how === "a scrub") {
			// A comment on each page to remove.
			for (const page of all) {
				const note = document.addObject({
					Type: "Annot",
					Subtype: "Text",
					Rect: [10, 10, 30, 30],
					Contents: document.newString("LINK")
				})

				document.findPage(page).get("Annots").push(note)
			}
		}

		document.enableJournal()

		if (how === "steps" || how === "a batch") mark(document, all)

		const get = vi.spyOn(mupdf.PDFObject.prototype, "get")

		if (how === "steps") {
			for (const page of all) apply(document, page)
		} else if (how === "a batch") {
			document.beginOperation("Apply")
			applyAllRedactions(mupdf, document, { removeAnnotations: true })
			document.endOperation()
		} else if (how === "a scrub")
			step(document, "redact.scrub", {
				terms: [
					{ text: "SECRET", matchCase: true, wholeWord: true },
					{ text: "LINK", matchCase: true, wholeWord: true }
				]
			})
		else step(document, "crop.removeOutside", { pages: all, margins: { left: 0, top: 110, right: 0, bottom: 0 } })

		const reads = (key: string): number => get.mock.calls.filter(([first]) => first === key).length
		const counted = { tree: reads("K"), form: reads("TU") + reads("T"), annotations: reads("Annots") }

		get.mockRestore()

		// Once for all, then each page's own again.
		expect(counted.tree).toBeLessThan(3 * PAGES * (PARAGRAPHS + 1))
		expect(counted.form).toBeLessThan(20 * PAGES)
		expect(counted.annotations).toBeLessThan(40 * PAGES)
		// A scrub leaves what the pages draw to marks.
		expect(contents(save(document))).not.toMatch(how === "a scrub" ? /\(SECRET\)|LINK/ : /SECRET|LINK/)
	})

	it("reads them again after another change, an undo or a redo", () => {
		const document = report()
		const value = (): string => document.newIndirect(4).get("V").toString()
		const drawn = (page: number): boolean =>
			!document
				.newIndirect(140 + page * 50)
				.get("AP")
				.isNull()

		document.enableJournal()
		mark(document, [0, 1, 2])
		apply(document, 0)
		expect(value()).toBe("null")

		// The value is back after an undo, gone after a redo, and there once more when filled in.
		document.undo()
		expect(value()).toBe("(SECRET)")
		apply(document, 1)
		expect(value()).toBe("null")
		document.undo()
		document.redo()
		step(document, "forms.setField", { page: 5, widget: 390, value: { kind: "text", text: "SECRET" } })
		expect([value(), drawn(5)]).toEqual(["(SECRET)", true])
		apply(document, 2)
		expect([value(), drawn(5)]).toEqual(["null", false])
	})
})

describe("the text beside a mark", () => {
	const page = (content: string, resources = FONTS, objects: Readonly<Record<number, string>> = {}): mupdf.PDFDocument =>
		open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R >>",
				2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
				3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << ${resources} >> /Contents 5 0 R >>`,
				5: stream("", content),
				...objects
			})
		)
	const chars = (document: mupdf.PDFDocument): { readonly c: string; readonly x: number; readonly quad: readonly number[] }[] => {
		const loaded = document.loadPage(0)
		const text = loaded.toStructuredText("preserve-whitespace,inhibit-spaces")
		const found: { c: string; x: number; quad: readonly number[] }[] = []

		text.walk({ onChar: (c, origin, _font, _size, quad) => found.push({ c, x: origin[0], quad: [...quad] }) })
		text.destroy()
		loaded.destroy()

		return found
	}
	// The box of a word, a little inside its glyphs.
	const boxOf = (document: mupdf.PDFDocument, word: string): [number, number, number, number] => {
		const all = chars(document)
		const at = all
			.map(char => char.c)
			.join("")
			.indexOf(word)
		const [first, last] = [all[at]?.quad ?? [], all[at + word.length - 1]?.quad ?? []]

		return [(first[0] ?? 0) + 0.6, (first[1] ?? 0) + 1, (last[2] ?? 0) - 0.6, (last[5] ?? 0) - 1]
	}
	const ROOM = "Room 5 is a 55 free room"
	const KERNED = "[(Ro) 12 (om 5 is) -20 ( a 5) 30.5 (5 fr) 8 (ee r) 15 (oom)] TJ"
	const hex = (text: string): string => [...text].map(char => char.charCodeAt(0).toString(16).padStart(4, "0")).join("")
	const composite = (encoding: string): string =>
		`/Font << /F << /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding ${encoding} /ToUnicode 8 0 R /DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Test /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 600 /FontDescriptor << /Type /FontDescriptor /FontName /Test /Flags 4 /FontBBox [0 -200 600 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >> >>] >> >>`
	const cmap = (body: string): string =>
		stream(
			"/Type /CMap /CMapName /Test /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >>",
			`/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Test def ${body} endcmap end end`
		)
	const UNICODE = {
		8: cmap("1 begincodespacerange <0000> <ffff> endcodespacerange 1 beginbfrange <0000> <00ff> <0000> endbfrange")
	}
	// One byte for ASCII up to "@", two for the letters.
	const MIXED = {
		7: cmap("2 begincodespacerange <00> <40> <8100> <81ff> endcodespacerange 2 begincidrange <00> <40> 0 <8100> <81ff> 0 endcidrange"),
		8: cmap(
			"2 begincodespacerange <00> <40> <8100> <81ff> endcodespacerange 2 beginbfrange <00> <40> <0000> <8100> <81ff> <0000> endbfrange"
		)
	}
	const mixed = [...ROOM].map(char => (char > "@" ? "81" : "") + char.charCodeAt(0).toString(16).padStart(2, "0")).join("")

	it.each([
		["a string", `(${ROOM}) Tj`, FONTS, {}],
		["an array", `[(${ROOM})] TJ`, FONTS, {}],
		["a kerned array", KERNED, FONTS, {}],
		["scaled text", `80 Tz ${KERNED}`, FONTS, {}],
		["a string on the next line", `(${ROOM}) '`, FONTS, {}],
		["a string that sets its spacing", `3 0.5 (${ROOM}) "`, FONTS, {}],
		["two-byte codes", `[<${hex(ROOM)}>] TJ`, composite("/Identity-H"), UNICODE],
		["codes of one and two bytes", `[<${mixed}>] TJ`, composite("7 0 R"), MIXED]
	])("stays where it was, in %s", (_name, show, fonts, objects) => {
		const content = `BT /F 12 Tf 14 TL 40 214 Td 0 0 Td ${show} ET`

		for (const word of ["55", "free", "5"]) {
			for (const kind of ["texts", "areas", "both"] as const) {
				const document = page(content, fonts, objects)
				const before = chars(document)
				const at = before
					.map(char => char.c)
					.join("")
					.indexOf(word)
				const mark = boxOf(document, word)
				const { bytes, verdict } = redact(
					document,
					kind === "both" ? { texts: [mark], areas: [box(250, 10, 260, 20)] } : { [kind]: [mark] }
				)
				const after = chars(open(bytes))
				const kept = before.filter((_, index) => index < at || index >= at + word.length)

				expect(verdict, `${word} ${kind}`).toEqual({ ok: true })
				expect(after.map(char => char.c)).toEqual(kept.map(char => char.c))
				for (const [index, char] of after.entries()) expect(char.x).toBeCloseTo(kept[index]?.x ?? NaN, 1)
			}
		}
	})

	it("goes out of the file, shown on the next line after a move", () => {
		const document = page("BT /F 12 Tf 40 250 Td 20 TL (First line) Tj 0 -60 Td (Secret here) ' ET")
		const { text, bytes, verdict } = redact(document, { texts: [boxOf(document, "Secret")] })

		expect(verdict).toEqual({ ok: true })
		expect(text).not.toMatch(/Secret|<536563726574/)
		expect(
			chars(open(bytes))
				.map(char => char.c)
				.join("")
		).toBe("First line here")
	})

	it("keeps an inline image and the other operators beside it as they are", () => {
		const image = "BI /W 4 /H 1 /BPC 8 /CS /G ID (Tj) EI"
		const document = page(`q 20 0 0 5 10 10 cm ${image} Q BT /F 12 Tf 40 200 Td [(${ROOM})] TJ ET`)
		const { bytes, verdict } = redact(document, { texts: [boxOf(document, "free")] })

		expect(verdict).toEqual({ ok: true })
		expect(open(bytes).findPage(0).get("Contents").readStream().asString()).toContain("28546a29>")
	})

	it.each([
		["the page", "", {}],
		[
			"a form",
			"/X Do ",
			{ 10: form("BT /F 12 Tf 40 250 Td 0 -14 TD (one) Tj T* (two) Tj (three) ' 3 0.5 (four) \" ET", "/Matrix [1 0 0 1 0 0]") }
		],
		[
			"a form in a form",
			"/Y Do q 1 0 0 1 90 0 cm /Y Do Q ",
			{
				10: form("BT /F 12 Tf 40 250 Td 0 -14 TD (one) Tj T* (two) Tj (three) ' 3 0.5 (four) \" ET"),
				11: form("/X Do", "", "/XObject << /X 10 0 R >>")
			}
		]
	])("stays on its line far from a mark, shown on the next line of %s", (_name, draw, objects) => {
		const lines = draw === "" ? "BT /F 12 Tf 40 250 Td 0 -14 TD (one) Tj T* (two) Tj (three) ' 3 0.5 (four) \" ET " : draw
		// So that the forms end above the mark.
		const boxed = Object.fromEntries(
			Object.entries(objects).map(([number, object]) => [number, object.replace("/BBox [0 0 300 300]", "/BBox [0 150 300 300]")])
		)
		const document = page(`${lines} BT /F 12 Tf 1 0 0 1 200 20 Tm (Secret) Tj ET`, `${FONTS} /XObject << /X 10 0 R /Y 11 0 R >>`, boxed)
		const before = chars(document)
		const { bytes, verdict } = redact(document, { texts: [boxOf(document, "Secret")] })
		// Those above the mark.
		const placed = (all: readonly { c: string; quad: readonly number[] }[]): string[] =>
			all
				.filter(({ quad }) => (quad[5] ?? 0) < 200)
				.map(({ c, quad }) => `${(quad[5] ?? 0).toFixed(1)} ${(quad[4] ?? 0).toFixed(1)} ${c}`)
				.sort()

		expect(verdict).toEqual({ ok: true })
		expect(placed(chars(open(bytes)))).toEqual(placed(before))
	})

	it("stays where it was in a form drawn with the spacing text before it set", () => {
		const document = page("BT /F 12 Tf 80 Tz 1 Tc 2 Tw 40 100 Td (Before) Tj ET /X Do", `${FONTS} /XObject << /X 10 0 R >>`, {
			10: form(`BT /F 12 Tf 40 200 Td ${KERNED} ET`)
		})
		const before = chars(document)
		const at = before
			.map(char => char.c)
			.join("")
			.indexOf("55")
		const { bytes, verdict } = redact(document, { texts: [boxOf(document, "55")] })
		const after = chars(open(bytes))
		const kept = before.filter((_, index) => index < at || index >= at + 2)

		expect(verdict).toEqual({ ok: true })
		expect(after.map(char => char.c)).toEqual(kept.map(char => char.c))
		for (const [index, char] of after.entries()) expect(char.x).toBeCloseTo(kept[index]?.x ?? NaN, 1)
	})

	const FIGURE = form("BT /F 12 Tf 40 100 Td (Text of a figure) Tj [-300 (kerned)] TJ ET 40 60 m 200 60 l S")
	const SECRET = "BT /F 12 Tf 40 200 Td (Secret line) Tj"

	it.each([
		["invisible text", `${SECRET} 3 Tr 0 50 Td (ocr) Tj 0 Tr ET /X Do`, {}],
		["invisible text, in a state of its own", `${SECRET} 3 Tr 0 50 Td (ocr) Tj 0 Tr ET q 1 0 0 1 5 5 cm /X Do Q`, {}],
		["spaced characters", `${SECRET} 1 Tc 0 50 Td (HEADING) Tj 0 Tc ET /X Do`, {}],
		["spaced words", `${SECRET} 3 Tw 0 50 Td (A justified line) Tj 0 Tw ET /X Do`, {}],
		["scaled text", `${SECRET} 60 Tz 0 50 Td (Narrow) Tj 100 Tz ET /X Do`, {}],
		["raised text", `${SECRET} 6 Ts 0 50 Td (Raised) Tj 0 Ts ET /X Do`, {}],
		[
			"spaced words, reset before the string removed",
			"BT /F 12 Tf 2 Tw 40 250 Td (A line) Tj 0 Tw 0 -50 Td (Secret) Tj ET q /X Do Q",
			{}
		],
		["text spaced as it is", `${SECRET} 2 Tc 0 50 Td (Heading) Tj ET /X Do`, {}],
		[
			"spacing it resets itself",
			`${SECRET} 2 Tc 3 Tr 0 50 Td (Heading) Tj ET /X Do`,
			{ 10: form("0 Tc 0 Tr BT /F 12 Tf 40 100 Td (Figure) Tj [-300 (one)] TJ ET") }
		],
		[
			"spacing, in a form",
			`${SECRET} 2 Tc 0 50 Td (Heading) Tj ET /Y Do 0 Tc /Y Do`,
			{
				11: form(
					"/X Do BT /F 12 Tf 40 70 Td 3 Tr (abc) Tj 0 Tr ET q 1 0 0 1 0 -60 cm /X Do Q",
					"",
					`${FONTS} /XObject << /X 10 0 R >>`
				)
			}
		],
		[
			"the leading its lines take",
			`${SECRET} 14 TL ET /X Do`,
			{ 10: form("BT /F 12 Tf 40 100 Td (Figure) Tj (one) ' T* (two) Tj ET") }
		],
		["a scale its kerned lines take", `${SECRET} 80 Tz ET /X Do`, {}],
		["the font it takes", `${SECRET} ET /X Do`, { 10: form("BT 40 100 Td (Figure) Tj ET") }],
		["dashed lines", `${SECRET} ET 5 w 1 J [4 3] 0 d 40 20 m 200 20 l S 1 w 0 J [] 0 d /X Do`, {}],
		["the lines it takes", `${SECRET} ET 5 w 1 J [4 3] 0 d /X Do`, {}],
		["a graphics state that sets its lines", `${SECRET} ET /G gs /X Do`, { 12: "<< /LW 5 /LC 1 /LJ 1 /ML 2 /D [[4 3] 1] >>" }],
		[
			"a graphics state that sets its lines back",
			`${SECRET} ET 8 w 1 J [6 6] 0 d 40 20 m 200 20 l S /G gs /X Do`,
			{ 12: "<< /LW 1 /LC 0 /D [[] 0] >>" }
		],
		["its lines set back after a graphics state", `${SECRET} ET /G gs 1 w /X Do 40 20 m 200 20 l S`, { 12: "<< /LW 8 >>" }],
		[
			"its lines set back in it",
			`${SECRET} ET /X Do`,
			{ 10: form("/G gs 1 w 40 100 m 200 100 l S", "", "/ExtGState << /G 12 0 R >>"), 12: "<< /LW 8 >>" }
		],
		[
			"lines a graphics state with a mask sets",
			`${SECRET} ET q /G gs 1 w 40 50 m 200 50 l S Q 40 20 m 200 20 l S`,
			{
				12: "<< /LW 8 /SMask << /Type /Mask /S /Luminosity /G 13 0 R >> >>",
				13: form("1 g 0 0 300 300 re f", "/Group << /S /Transparency /CS /DeviceGray >>")
			}
		]
	])("leaves a form drawn as it was after %s", (_name, content, objects) => {
		expectOnlyMarkChanged(content, { 10: FIGURE, ...objects })
	})

	const OUTLINED = "BT /F 40 Tf 1 Tr 40 100 Td (Outline) Tj ET"
	const LINES = { 12: "<< /LW 3 /LC 1 /LJ 1 /ML 2 /D [[5 3] 1] >>" }

	it.each([
		["set by a graphics state", `${SECRET} ET /G gs ${OUTLINED}`, LINES],
		["set by one before the string removed", `/G gs ${SECRET} ET ${OUTLINED}`, LINES],
		["set by one in the text object", `${SECRET} /F 40 Tf 2 Tr /G gs 0 -100 Td (Outline) Tj ET`, LINES],
		["thinner than a point", `${SECRET} ET q /G gs BT /F 40 Tf 2 Tr 40 100 Td (Bold) Tj ET Q`, { 12: "<< /LW 0.3 >>" }],
		[
			"set by one in a form",
			`${SECRET} ET /X Do`,
			{ ...LINES, 10: form(`/G gs ${OUTLINED}`, "", `${FONTS} /ExtGState << /G 12 0 R >>`) }
		],
		["set by one before a form", `${SECRET} ET /G gs /X Do`, { ...LINES, 10: form(OUTLINED) }],
		["set by operators", `${SECRET} ET 3 w 1 J 1 j [5 3] 1 d ${OUTLINED}`, {}],
		["set by operators before a form", `${SECRET} ET 3 w [5 3] 1 d /X Do`, { 10: form(OUTLINED) }],
		["set back by operators", `${SECRET} ET /G gs ${OUTLINED} 1 w [] 0 d 1 0 0 1 0 -80 cm ${OUTLINED} 40 90 m 200 90 l S`, LINES],
		["set back after a line", `${SECRET} ET 6 w 40 40 m 200 40 l S 1 w ${OUTLINED}`, {}],
		["set back after it", `${SECRET} ET 3 w ${OUTLINED} 1 w 40 40 m 200 40 l S`, {}],
		["set in a state left again", `${SECRET} ET q /G gs ${OUTLINED} Q 1 0 0 1 0 -80 cm ${OUTLINED}`, LINES],
		["left by a Q without a q", `${SECRET} ET 6 w Q ${OUTLINED} 3 w Q 40 40 m 200 40 l S`, {}],
		["set before a Q without a q in a form", `${SECRET} ET /X Do`, { 10: form(`3 w Q ${OUTLINED} 40 40 m 200 40 l S`) }]
	])("leaves outlined text as it was, its lines %s", (_name, content, objects) => {
		expectOnlyMarkChanged(content, objects)
	})

	it("leaves the glyphs of a Type 3 font drawn with the lines set", () => {
		const type3 =
			"/T << /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [.001 0 0 .001 0 0] /CharProcs << /a 13 0 R >> /Encoding << /Differences [97 /a] >> /FirstChar 97 /LastChar 97 /Widths [1000] >>"

		expectOnlyMarkChanged(
			`${SECRET} ET 90 w BT /T 60 Tf 40 100 Td (aa) Tj ET`,
			{ 13: stream("", "1000 0 0 0 1000 1000 d1 0 0 m 1000 1000 l S") },
			FONTS.replace(">> >>", `>> ${type3} >>`)
		)
	})

	it.each([
		["on the page", `${SECRET} ET /Nope gs 40 50 m 200 50 l S`, undefined, {}],
		["on a page without any", `${SECRET} ET /Nope gs 40 50 m 200 50 l S`, FONTS, {}],
		["in a form", `${SECRET} ET /X Do`, undefined, { 10: form("/Nope gs 40 50 m 200 50 l S") }],
		["that is null", `${SECRET} ET /G gs 40 50 m 200 50 l S`, undefined, { 12: "null" }]
	])("goes beside a graphics state that is not there, %s", (_name, content, resources, objects) => {
		expectOnlyMarkChanged(content, objects, resources)
	})

	it("reads a graphics state set again and again once", () => {
		const document = page(`${"q /G gs 40 50 m 200 50 l S Q ".repeat(500)}${SECRET} ET`, `${FONTS} /ExtGState << /G 12 0 R >>`, LINES)
		const loaded = document.loadPage(0)
		const get = vi.spyOn(mupdf.PDFObject.prototype, "get")

		try {
			splitGlyphs(document, loaded, [box(40, 195, 80, 215)], [])
			expect(get.mock.calls.filter(([entry]) => entry === "LW")).toHaveLength(1)
			expect(document.findPage(0).get("Resources", "ExtGState").toString()).not.toContain("Split")
		} finally {
			get.mockRestore()
			loaded.destroy()
		}
	})

	it.each([
		["a graphics state", "/G gs"],
		["outlined text", "BT 0.3 w /F 40 Tf 2 Tr 40 100 Td (Bold) Tj 0 Tr ET"],
		["both", "/G gs BT 0.3 w /F 40 Tf 2 Tr 40 100 Td (Bold) Tj 0 Tr ET"]
	])("sets no more graphics states for lines after %s with every redaction", (_name, first) => {
		const lines = [0.24, 0.48, 1.44, 0.24]
			.map((width, index) => `${String(width)} w [${String(width * 5)} 1.7] 0.3 d 40 ${String(20 + index * 10)} m 200 60 l S`)
			.join(" ")
		let document = page(`${first} ${lines} ${show("uvwxyz", 40, 200)}`, `${FONTS} /ExtGState << /G 12 0 R >>`, {
			12: "<< /LW 0.7 /ML 2.83 /D [[1.3 0.7] 0.4] >>"
		})
		const before = pixels(document).slice(150 * 300)
		const sets: { readonly operators: number; readonly states: number }[] = []

		for (const letter of ["u", "v", "w", "x"]) {
			const { bytes, verdict } = redact(document, { texts: [boxOf(document, letter)] })
			let states = 0

			expect(verdict).toEqual({ ok: true })

			document = open(bytes)
			document
				.findPage(0)
				.get("Resources", "ExtGState")
				.forEach(() => {
					states++
				})
			sets.push({ operators: contents(bytes).match(/ gs\b/g)?.length ?? 0, states })
		}

		expect(sets[0]?.operators).toBeGreaterThan(0)
		expect(sets).toEqual(sets.map(() => sets[0]))
		expect(pixels(document).slice(150 * 300)).toEqual(before)
	})

	// Redacts "Secret" and looks for changes beside it.
	function expectOnlyMarkChanged(
		content: string,
		objects: Readonly<Record<number, string>>,
		resources = `${FONTS} /XObject << /X 10 0 R /Y 11 0 R >> /ExtGState << /G 12 0 R >>`
	): void {
		for (const kind of ["texts", "areas"] as const) {
			const document = page(content, resources, objects)
			const before = pixels(document)
			const mark = boxOf(document, "Secret")
			const { bytes, verdict } = redact(document, { [kind]: [mark] })
			const after = pixels(open(bytes))
			const changed = [...before.keys()].filter(at => Math.abs((before[at] ?? 0) - (after[at] ?? 0)) > 8)

			expect(verdict, kind).toEqual({ ok: true })
			expect(changed.length, kind).toBeGreaterThan(0)
			expect(
				changed.filter(at => at % 300 < mark[0] - 3 || at % 300 > mark[2] + 3 || at / 300 < mark[1] - 4 || at / 300 > mark[3] + 5),
				kind
			).toEqual([])
		}
	}

	it("stays where it was far from a mark, kerned and scaled", () => {
		const document = page(
			"BT /F 12 Tf 40 50 Td (Secret) Tj ET BT 80 Tz /F 12 Tf 40 200 Td [(Kerned) -250 (line) -250 (far) -250 (away)] TJ ET"
		)
		const before = chars(document)
		const { bytes, verdict } = redact(document, { texts: [boxOf(document, "Secret")] })

		expect(verdict).toEqual({ ok: true })
		expect(chars(open(bytes)).map(({ c, x }) => `${c}${x.toFixed(1)}`)).toEqual(
			before.slice(6).map(({ c, x }) => `${c}${x.toFixed(1)}`)
		)
	})

	it("stays where a form's box or a clip hides it, and where a tag spells it otherwise", () => {
		const show = `BT /F 12 Tf 40 200 Td [(${ROOM})] TJ ET`
		const boxed = form("BT /F 12 Tf 10 200 Td [(A line that runs on hidden past the box of it)] TJ ET").replace(
			"/BBox [0 0 300 300]",
			"/BBox [0 0 100 300]"
		)
		const below = "BT /F 12 Tf 40 50 Td (Below) Tj ET"
		const mark = box(110, 190, 122, 215)

		for (const [content, marks] of [
			["/X Do BT /F 12 Tf 110 200 Td (Jane Doe 55 Main Street) Tj ET", { texts: [mark] }],
			[`q 0 0 10 10 re W n ${show} Q ${below}`, { areas: [mark] }],
			[`/Span << /ActualText (Room) >> BDC ${show} EMC ${below}`, { areas: [mark] }]
		] as const)
			expect(redact(page(content, `${FONTS} /XObject << /X 10 0 R >>`, { 10: boxed }), marks).verdict, content).toEqual({ ok: true })
	})

	it("stays where it was in a form that reads the page's resources", () => {
		const bare = (content: string): string => stream("/Type /XObject /Subtype /Form /BBox [0 0 300 300]", content)
		const text = "BT /F 12 Tf 40 200 Td (Secret line and the rest of it) Tj ET"

		for (const [content, objects] of [
			["/X Do", { 10: bare(text) }],
			["q 1 0 0 1 0 -100 cm /X Do Q /X Do", { 10: bare(text) }],
			["/Y Do", { 10: bare(text), 11: bare("q /X Do Q") }]
		] as const) {
			const document = page(content, `${FONTS} /XObject << /X 10 0 R /Y 11 0 R >>`, objects)
			const before = chars(document)
			const at = before.length - "Secret line and the rest of it".length
			const { bytes, verdict } = redact(document, { texts: [box(41, 199, 75, 209)] })
			const after = chars(open(bytes))
			const kept = before.filter((_, index) => index < at || index >= at + "Secret".length)

			expect(verdict, content).toEqual({ ok: true })
			expect(after.map(char => char.c).join(""), content).toBe(kept.map(char => char.c).join(""))
			for (const [index, char] of after.entries()) expect(char.x).toBeCloseTo(kept[index]?.x ?? NaN, 1)
		}
	})

	it("is not taken apart for marks no text is under", () => {
		const document = page(`BT /F 12 Tf 40 200 Td [(${ROOM})] TJ 0 -100 Td [(${ROOM})] TJ ET`)
		const { bytes, verdict } = redact(document, { areas: [box(0, 0, 20, 300), box(280, 0, 300, 300), box(30, 90, 60, 110)] })
		const content = open(bytes).findPage(0).get("Contents").readStream().asString()

		expect(verdict).toEqual({ ok: true })
		expect(content).toContain(`(${ROOM})`)
	})

	it("changes a form only in the draw a mark covers, and not on another page", () => {
		const document = open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R >>",
				2: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
				3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources 7 0 R /Contents 5 0 R >>",
				4: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources 7 0 R /Contents 6 0 R >>",
				5: stream("", "/X Do 1 0 0 1 0 -100 cm /X Do"),
				6: stream("", "/X Do"),
				7: "<< /XObject << /X 10 0 R >> >>",
				10: form(`BT /F 12 Tf 40 200 Td [(${ROOM})] TJ ET`)
			})
		)
		const { bytes, verdict } = redact(document, { texts: [boxOf(document, "55")] })
		const out = open(bytes)

		expect(verdict).toEqual({ ok: true })
		expect(
			chars(out)
				.map(char => char.c)
				.join("")
		).toBe(ROOM.replace("55", "") + ROOM)
		expect(out.findPage(1).get("Resources", "XObject", "X").readStream().asString()).toContain(`[(${ROOM})] TJ`)
	})

	it("stays with the text alternatives of the marked content a mark does not touch", () => {
		const document = page(
			"BT /F 12 Tf 40 200 Td /Span << /ActualText (first) >> BDC (Room 5) Tj EMC /Span << /ActualText (second) >> BDC ( is a 55 free room) Tj EMC ET"
		)
		const { text, verdict } = redact(document, { texts: [box(110, 199, 122, 209)] })

		expect(verdict).toEqual({ ok: true })
		expect(text).toContain("(first)")
		expect(text).not.toContain("(second)")
	})
})

describe("text in the soft mask of a graphics state", () => {
	const MARK = box(40, 195, 110, 215)
	const MASKED = "1 g 0 0 300 300 re f 0 g"
	const group = (content: string, entries = "", resources = FONTS): string =>
		form(content, `/Group << /S /Transparency /CS /DeviceGray >> ${entries}`, resources)
	const state = (number: number, subtype = "Luminosity"): string =>
		`<< /Type /ExtGState /SMask << /Type /Mask /S /${subtype} /G ${String(number)} 0 R >> >>`
	const RESOURCES = `/Resources << ${FONTS} /ExtGState << /G 8 0 R >> /XObject << /X 10 0 R >> >>`
	const page = (contents: number, entries = ""): string =>
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents ${String(contents)} 0 R ${entries} >>`
	const masked = (content: string, objects: Readonly<Record<number, string>> = {}): mupdf.PDFDocument =>
		open(
			pdf({
				1: "<< /Type /Catalog /Pages 2 0 R >>",
				2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
				3: page(5, RESOURCES),
				5: stream("", content),
				8: state(9),
				9: group(`${MASKED} ${show("SECRET", 50, 200)} ${show("KEPT", 50, 100)}`),
				...objects
			})
		)
	const unmarked = { 2: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>", 4: page(6, RESOURCES), 6: stream("", show("Other", 50, 50)) }

	it.each([
		["the content it masks goes", "q /G gs 0 0 1 rg 45 198 50 12 re f Q", {}],
		["the text it masks goes", `q /G gs ${show("Shown", 50, 200)} Q`, {}],
		["the state is set in a text object", "BT /F 12 Tf 50 200 Td /G gs (Shown) Tj ET", {}],
		["nothing drew with it", "q /G gs Q", {}],
		["content it masks stays", "q /G gs 0 0 1 rg 10 10 280 280 re f Q", {}],
		["the state is set moved", "q 1 0 0 1 30 -60 cm /G gs 0 0 280 280 re f Q", { 9: group(`${MASKED} ${show("SECRET", 20, 260)}`) }],
		["a form sets the state", "/X Do", { 10: form("q /G gs 10 10 280 280 re f Q", "", `${FONTS} /ExtGState << /G 8 0 R >>`) }],
		[
			"a form draws the text",
			"/G gs 10 10 280 280 re f",
			{ 9: group("/Y Do", "", "/XObject << /Y 11 0 R >>"), 11: form(show("SECRET", 50, 200)) }
		],
		[
			"the mask has a mask",
			"/G gs 10 10 280 280 re f",
			{ 9: group(`/N gs ${MASKED}`, "", "/ExtGState << /N 12 0 R >>"), 12: state(13, "Alpha"), 13: group(show("SECRET", 50, 200)) }
		],
		[
			"the mask has text alternatives",
			"/G gs 10 10 280 280 re f",
			{ 9: group(`/Span << /ActualText (SECRET) >> BDC ${show("SECRET", 50, 200)} EMC`) }
		]
	])("goes with a mark: %s", (_name, content, objects) => {
		for (const kind of ["texts", "areas"] as const) {
			const { text, verdict } = redact(masked(content, objects), { [kind]: [MARK] })

			expect(text, kind).not.toContain("SECRET")
			expect(verdict, kind).toEqual({ ok: true })
		}
	})

	it.each([
		["a picture", "q /G gs 150 0 0 30 45 190 cm /Im Do Q"],
		["a shading", "q /G gs 45 190 150 30 re W n /S sh Q"],
		["a form", "q /G gs /X Do Q"]
	])("lets a fade go with %s it no longer fades", (_name, content) => {
		const shading =
			"<< /ShadingType 2 /ColorSpace /DeviceGray /Coords [40 0 200 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [1] /N 1 >> >>"
		const document = masked(`${content} ${show("Beside", 50, 100)}`, {
			3: page(
				5,
				`/Resources << ${FONTS} /ExtGState << /G 8 0 R >> /XObject << /X 10 0 R /Im 12 0 R >> /Shading << /S ${shading} >> >>`
			),
			9: group("/S sh", "", `/Shading << /S ${shading} >>`),
			10: form("0 0 1 rg 50 195 100 20 re f"),
			12: stream("/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray", "P")
		})

		expect(redact(document, { areas: [box(40, 185, 200, 225)] }).verdict).toEqual({ ok: true })
	})

	it("leaves the rest of the mask, and what it does to the page", () => {
		const document = masked("q /G gs 0 0 1 rg 10 10 280 280 re f Q")
		const before = pixels(document)
		const { bytes, text } = redact(document, { texts: [MARK] })
		const after = pixels(open(bytes))
		const changed = [...before.keys()].filter(at => Math.abs((before[at] ?? 0) - (after[at] ?? 0)) > 8)

		expect(text).toContain("KEPT")
		expect(changed.every(at => at % 300 >= 39 && at % 300 <= 111 && at / 300 >= 84 && at / 300 <= 106)).toBe(true)
	})

	it.each([
		["a rectangle", "1 g 0 0 300 300 re f"],
		["a rectangle turned and scaled", "q 0 3 -3 0 300 0 cm 1 g 0 100 100 -100 re f* Q"],
		["a shading", "/S sh"],
		["a shading in a form", "q 5 5 290 290 re W n /X Do Q"],
		["a rectangle painted half", "/A gs 1 g 0 0 300 300 re f"],
		["a rectangle painted half, in a form", "/A gs q 0 3 -3 0 300 0 cm /Y Do Q"],
		["a shading painted half", "/A gs /S sh"],
		["a rectangle blended with one below", "1 g 0 0 300 300 re f /B gs 0.6 g 0 0 300 300 re f"],
		["a rectangle with a mask", "/M gs 1 g 0 0 300 300 re f"],
		["a rectangle filled with a shading, painted half", "/A gs q 2 0 0 2 -9 -9 cm /Pattern cs /P scn 0 0 300 300 re f Q"]
	])("leaves what a mask does beside the area marks on it, where it is %s", (_name, content) => {
		const shading =
			"/Shading << /S << /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 300 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [0.4] /C1 [1] /N 1 >> >> >>"
		const document = masked("q /G gs 0 0 1 rg 20 20 60 60 re f 120 120 150 150 re f Q", {
			9: group(
				content,
				"",
				`${shading} /XObject << /X 11 0 R /Y 12 0 R >> /Pattern << /P << /PatternType 2 ${shading.slice(0, -3).replace("/Shading << /S", "/Shading")} >> >> /ExtGState << /A << /ca 0.5 >> /B << /BM /Multiply >> /M 13 0 R >>`
			),
			11: form("/S sh", "", shading),
			12: form("1 g 0 0 100 100 re f"),
			13: state(14),
			14: group("0.5 g 0 0 300 300 re f")
		})
		const before = pixels(document)
		const areas = [box(85, 30, 110, 50), box(20, 200, 60, 280)]
		const { bytes, verdict } = redact(document, { areas })
		const after = pixels(open(bytes))
		const beside = [...before.keys()].filter(
			at => !areas.some(([x0, y0, x1, y1]) => at % 300 >= x0 - 1 && at % 300 <= x1 && at / 300 >= y0 - 1 && at / 300 <= y1 + 1)
		)

		expect(verdict).toEqual({ ok: true })
		expect(before[100 * 300 + 200]).toBeLessThan(200)
		expect(beside.filter(at => Math.abs((before[at] ?? 0) - (after[at] ?? 0)) > 2)).toEqual([])
	})

	it("goes whole with an area mark on it where it is filled with a tiling", () => {
		const document = masked("q /G gs 0 0 1 rg 20 20 60 60 re f Q", {
			9: group("/Pattern cs /P scn 0 0 300 300 re f", "", "/Pattern << /P 11 0 R >>"),
			11: stream(
				"/PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 40 40] /XStep 40 /YStep 40 /Resources << >>",
				"1 g 0 0 30 40 re f"
			)
		})

		expect(redact(document, { areas: [box(100, 120, 160, 250)] }).verdict).toEqual({ ok: true })
	})

	it("leaves what a mask in a mask does to the page", () => {
		const document = masked(`q /G gs 0 0 1 rg 50 50 200 100 re f Q ${show("SECRET", 50, 200)}`, {
			9: group("/N gs 1 g 50 50 200 100 re f", "", "/ExtGState << /N 12 0 R >>"),
			12: "<< /Type /ExtGState /ca 0.5 /SMask << /Type /Mask /S /Alpha /G 13 0 R >> >>",
			13: group(`${show("SECRET", 50, 200)} 100 50 100 100 re f`)
		})
		const before = pixels(document)
		const { bytes, text, verdict } = redact(document, { texts: [MARK] })
		const after = pixels(open(bytes))

		expect(verdict).toEqual({ ok: true })
		expect(text).not.toContain("SECRET")
		expect(before[200 * 300 + 150]).toBeLessThan(250)
		expect([...before.keys()].filter(at => at / 300 >= 107 && Math.abs((before[at] ?? 0) - (after[at] ?? 0)) > 2)).toEqual([])
	})

	it("makes one copy of a mask set again and again, and one more where it is set moved", () => {
		const drawn = "q /G gs 0 0 1 rg 10 10 280 280 re f Q "
		const document = masked(`${drawn.repeat(50)} q 1 0 0 1 0 -20 cm ${drawn} Q ${drawn}`)
		const before = pixels(document)
		const { bytes, text, verdict } = redact(document, { texts: [MARK] })
		const out = open(bytes)
		const after = pixels(out)
		const states = out.findPage(0).get("Resources", "ExtGState")
		const groups = new Set<number>()

		states.forEach(state => groups.add(state.get("SMask", "G").asIndirect()))

		expect(verdict).toEqual({ ok: true })
		expect(text).not.toContain("SECRET")
		expect(groups.size).toBe(2)
		expect([...before.keys()].filter(at => at / 300 >= 107 && Math.abs((before[at] ?? 0) - (after[at] ?? 0)) > 2)).toEqual([])
	})

	it("goes with a mark where the mask's own box hides it", () => {
		const document = masked("q /G gs 0 0 1 rg 10 10 280 280 re f Q", {
			9: group(`${MASKED} ${show("SECRET", 50, 200)}`).replace("/BBox [0 0 300 300]", "/BBox [0 0 300 100]")
		})
		const { text, verdict } = redact(document, { texts: [MARK] })

		expect(verdict).toEqual({ ok: true })
		expect(text).not.toContain("SECRET")
	})

	it.each([
		["goes from the original other resources list", unmarked, false],
		["stays where another page draws with it", { ...unmarked, 6: stream("", "/G gs 45 198 50 12 re f") }, true]
	])("%s", (_name, objects, stays) => {
		const document = masked("q /G gs 0 0 1 rg 10 10 280 280 re f Q", objects)
		const { text, verdict } = redact(document, { texts: [MARK] })

		expect(verdict).toEqual({ ok: true })
		expect(text.includes("SECRET")).toBe(stays)
		expect(document.findPage(1).get("Resources", "ExtGState", "G", "SMask", "G").asIndirect()).toBe(9)
	})

	it("draws with the spacing it sets, whatever that of the text it masks", () => {
		const document = masked("q BT /F 12 Tf 3 Tc 40 250 Td (Head) Tj ET /G gs 0 0 1 rg 10 10 280 280 re f Q", {
			9: group(`${MASKED} BT /F 12 Tf 0 Tc 50 200 Td (SECRET) Tj 0 -100 Td (KEPT here) Tj ET`)
		})
		const before = pixels(document)
		const { bytes, verdict } = redact(document, { texts: [MARK] })
		const after = pixels(open(bytes))

		expect(verdict).toEqual({ ok: true })
		expect([...before.keys()].filter(at => at / 300 >= 107 && Math.abs((before[at] ?? 0) - (after[at] ?? 0)) > 2)).toEqual([])
	})

	it.each([
		["no mask", "<< /Type /ExtGState /ca 1 >>"],
		["a mask", state(9)]
	])("does not keep the check from passing in content scaled down a lot, set with %s", (_name, set) => {
		// In EMU.
		const document = masked("q 0.0000787402 0 0 0.0000787402 cm /G gs 0 0 1 rg 100000 100000 1500000 1500000 re f Q", {
			8: set,
			9: group("1 g 0 0 3000000 3000000 re f").replace("/BBox [0 0 300 300]", "/BBox [0 0 3000000 3000000]")
		})

		expect(redact(document, { areas: [box(70, 70, 90, 90)] }).verdict).toEqual({ ok: true })
	})

	it("is found by the check where nothing is painted with the state", () => {
		for (const content of ["q /G gs Q", "BT /F 12 Tf 10 10 Td /G gs (a) Tj ET", "/X Do"]) {
			const document = masked(content, { 10: form("/G gs", "", "/ExtGState << /G 8 0 R >>") })
			const verdict = verifyRedactedPdf(mupdf, open(save(document)), {
				regions: [{ page: 0, kind: "text", rect: MARK }],
				terms: [],
				sanitized: false,
				annotationsRemoved: true
			})

			expect(verdict, content).toEqual({ ok: false, failure: { code: "text", page: 1 } })
		}
	})

	it("comes back with an undo", () => {
		const document = masked("q /G gs 0 0 1 rg 10 10 280 280 re f Q")

		document.enableJournal()

		const loaded = document.loadPage(0)

		markArea(loaded, MARK)
		loaded.destroy()

		const state = (): string => Array.from({ length: 12 }, (_, index) => document.newIndirect(index).resolve().toString()).join("\n")
		const before = state()

		document.beginOperation("Apply")
		applyAllRedactions(mupdf, document, { removeAnnotations: true })
		document.endOperation()
		expect(contents(save(document))).not.toContain("SECRET")
		document.undo()
		expect(state()).toBe(before)
		expect(document.newIndirect(9).readStream().asString()).toContain("SECRET")
	})
})
