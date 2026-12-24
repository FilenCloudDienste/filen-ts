import * as mupdf from "mupdf"
import { expect, it } from "vitest"
import type { RedactionTerm } from "../../core/pdfedit/redactVerify"
import { scrubTermsForRedaction, verifyRedactedPdf } from "../../dom/pdfedit/redact"
import { wasmHeapBytes } from "../../dom/pdfedit/render"

// A file of its own: the wasm heap never shrinks, so another test's growth would hide this one's.

const MIB = 1024 * 1024
const STREAMS = 24
const TERMS: RedactionTerm[] = [{ text: "Kowalski", matchCase: true, wholeWord: false }]

it("frees each stream's bytes once they are searched", () => {
	const document = new mupdf.PDFDocument()
	const page = document.addPage([0, 0, 595, 842], 0, {}, "")
	const annots = document.newArray()
	// White space decodes to a megabyte and lexes at once.
	const bytes = new Uint8Array(MIB).fill(32)

	document.insertPage(-1, page)

	for (let index = 0; index < STREAMS; index++) {
		annots.push(
			document.addObject({
				Type: "Annot",
				Subtype: "Square",
				Rect: [10, 10, 20, 20],
				AP: { N: document.addStream(bytes, { Subtype: "Form", BBox: [0, 0, 10, 10] }) }
			})
		)
	}

	document.findPage(0).put("Annots", annots)

	const saved = document.saveToBuffer("compress").asUint8Array().slice()

	document.destroy()

	const file = new mupdf.PDFDocument(saved)
	const before = wasmHeapBytes(mupdf)

	scrubTermsForRedaction(mupdf, file, TERMS)
	expect(wasmHeapBytes(mupdf) - before).toBeLessThan((STREAMS / 2) * MIB)
	expect(verifyRedactedPdf(mupdf, file, { regions: [], terms: TERMS, sanitized: false, annotationsRemoved: true })).toEqual({ ok: true })
	expect(wasmHeapBytes(mupdf) - before).toBeLessThan((STREAMS / 2) * MIB)
})
