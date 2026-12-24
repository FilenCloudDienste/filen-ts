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
