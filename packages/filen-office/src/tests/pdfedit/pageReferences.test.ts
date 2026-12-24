import { describe, expect, it, vi } from "vitest"
import * as mupdf from "mupdf"
import { PDF_FULL_SAVE_OPTIONS } from "../../core/pdfedit/savePlan"
import { deletePages, extractDocument, insertPagesFrom, reorderPages } from "../../dom/pdfedit/pages"

// What refers to a page from elsewhere in the document: destination names nothing defines, and everything that would
// keep a deleted page's content in the saved file. The fixtures are written object by object, as raw PDF.

const CONTENT = "TOPSECRET"

function rawPdf(objects: Readonly<Record<number, string>>): Uint8Array {
	const size = Math.max(...Object.keys(objects).map(Number)) + 1
	const offsets: string[] = []
	let out = "%PDF-1.7\n"

	for (let num = 1; num < size; num++) {
		offsets.push(`${String(out.length).padStart(10, "0")} 00000 n \n`)
		out += `${String(num)} 0 obj\n${objects[num] ?? "null"}\nendobj\n`
	}

	const start = out.length

	out += `xref\n0 ${String(size)}\n0000000000 65535 f \n${offsets.join("")}`
	out += `trailer\n<< /Size ${String(size)} /Root 1 0 R >>\nstartxref\n${String(start)}\n%%EOF`

	return new TextEncoder().encode(out)
}

function stream(entries: string, data: string): string {
	return `<< ${entries} /Length ${String(data.length)} >>\nstream\n${data}\nendstream`
}

const FONTS = "/Font << /F << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>"

function show(text: string): string {
	return `BT /F 12 Tf 60 200 Td (${text}) Tj ET`
}

interface TwoPages {
	readonly catalog?: string
	readonly first?: string
	readonly second?: string
	readonly resources?: string
	readonly secondContent?: string
}

// Two pages (objects 3 and 4) reading "public" and "TOPSECRET", with entries added to the catalog and the pages;
// `extra` holds objects from 7 on.
function twoPages(entries: TwoPages, extra: Readonly<Record<number, string>> = {}): Uint8Array {
	const page = "/Type /Page /Parent 2 0 R /MediaBox [0 0 300 300]"

	return rawPdf({
		1: `<< /Type /Catalog /Pages 2 0 R ${entries.catalog ?? ""} >>`,
		2: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
		3: `<< ${page} /Contents 5 0 R /Resources << ${FONTS} >> ${entries.first ?? ""} >>`,
		4: `<< ${page} /Contents 6 0 R /Resources << ${FONTS} ${entries.resources ?? ""} >> ${entries.second ?? ""} >>`,
		5: stream("", show("public")),
		6: stream("", entries.secondContent ?? show(CONTENT)),
		...extra
	})
}

function open(bytes: Uint8Array): mupdf.PDFDocument {
	const doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

	if (doc === null) throw new Error("not a PDF")

	doc.enableJournal()

	return doc
}

function root(doc: mupdf.PDFDocument): mupdf.PDFObject {
	return doc.getTrailer().get("Root")
}

function pageTexts(doc: mupdf.PDFDocument): string[] {
	return Array.from({ length: doc.countPages() }, (_, index) => doc.loadPage(index).toStructuredText("").asText().trim())
}

function operation(doc: mupdf.PDFDocument, run: () => void): void {
	doc.beginOperation("Pages")

	try {
		run()
		doc.endOperation()
	} catch (error) {
		doc.abandonOperation()
		throw error
	}
}

function remove(doc: mupdf.PDFDocument, pages: readonly number[]): void {
	operation(doc, () => {
		deletePages(doc, pages)
	})
}

// Every object of the document as the editor saves it, streams decompressed.
function savedObjects(doc: mupdf.PDFDocument): string {
	const saved = open(doc.saveToBuffer(PDF_FULL_SAVE_OPTIONS).asUint8Array().slice())

	return new TextDecoder("latin1").decode(saved.saveToBuffer("decompress,ascii").asUint8Array())
}

describe("destination names nothing defines", () => {
	const OUTLINE = {
		8: "<< /Type /Outlines /First 9 0 R /Last 9 0 R /Count 1 >>",
		9: "<< /Title (Lost) /Parent 8 0 R /Dest (lost) >>"
	}
	const link = (target: string): string => `<< /Type /Annot /Subtype /Link /Rect [10 10 50 30] ${target} >>`
	const FILES: Readonly<Record<string, Uint8Array>> = {
		"a link by string": twoPages({ first: "/Annots [7 0 R]" }, { 7: link("/Dest (lost)") }),
		"a link by name": twoPages({ first: "/Annots [7 0 R]" }, { 7: link("/Dest /lost") }),
		"a link action": twoPages({ first: "/Annots [7 0 R]" }, { 7: link("/A << /S /GoTo /D (lost) >>") }),
		"a bookmark": twoPages({ catalog: "/Outlines 8 0 R" }, OUTLINE),
		"an old /Dests dictionary without the name": twoPages(
			{ catalog: "/Outlines 8 0 R /Dests << /other [3 0 R /Fit] >>", first: "/Annots [7 0 R]" },
			{ 7: link("/Dest /lost"), ...OUTLINE }
		),
		"a name every JavaScript object has": twoPages(
			{ catalog: "/Names << /Dests << /Names [] >> >>", first: "/Annots [7 0 R]" },
			{ 7: link("/Dest (constructor)") }
		)
	}

	for (const [title, bytes] of Object.entries(FILES)) {
		it(`${title}: pages are deleted, extracted and inserted`, () => {
			const doc = open(bytes)

			remove(doc, [1])
			expect(pageTexts(doc)).toEqual(["public"])

			const source = open(bytes)

			expect(pageTexts(extractDocument(mupdf, source, [0]).document)).toEqual(["public"])

			const target = open(twoPages({}))

			operation(target, () => {
				insertPagesFrom(target, source, [0], 2)
			})
			expect(pageTexts(target)).toEqual(["public", CONTENT, "public"])
		})
	}
})

describe("a deleted page still referred to", () => {
	const widget = (page: number, entries: string): string =>
		`<< /Type /Annot /Subtype /Widget /P ${String(page)} 0 R /Rect [10 10 50 30] ${entries} >>`
	const RESET = widget(3, "/FT /Btn /Ff 65536 /T (reset) /A << /S /ResetForm /Fields [8 0 R] >>")
	const TAGGED = { catalog: "/MarkInfo << /Marked true >> /StructTreeRoot 7 0 R", first: "/StructParents 0", second: "/StructParents 1" }
	const structure = (element: string): Readonly<Record<number, string>> => ({
		7: "<< /Type /StructTreeRoot /K 8 0 R /ParentTree << /Nums [0 [9 0 R] 1 [] 2 [10 0 R] 3 10 0 R] >> >>",
		8: "<< /Type /StructElem /S /Document /P 7 0 R /K [9 0 R 10 0 R] >>",
		9: "<< /Type /StructElem /S /P /P 8 0 R /Pg 3 0 R /K 0 >>",
		10: `<< /Type /StructElem /S /P /P 8 0 R /Pg 4 0 R /K << /Type /MCR /Pg 4 0 R /Stm 11 0 R /MCID 0 >> ${element} >>`,
		11: stream(
			`/Type /XObject /Subtype /Form /BBox [0 0 300 300] /StructParents 2 /Resources << ${FONTS} >>`,
			`/P << /MCID 0 >> BDC ${show(CONTENT)} EMC`
		)
	})
	const FORM = { resources: "/XObject << /X 11 0 R >>", secondContent: "/X Do" }
	const FILES: Readonly<Record<string, Uint8Array>> = {
		"an article thread": twoPages(
			{ catalog: "/Threads [7 0 R]", first: "/B [8 0 R]", second: "/B [9 0 R]" },
			{
				7: "<< /Type /Thread /F 8 0 R >>",
				8: "<< /Type /Bead /T 7 0 R /N 9 0 R /V 9 0 R /P 3 0 R /R [0 0 100 100] >>",
				9: "<< /Type /Bead /T 7 0 R /N 8 0 R /V 8 0 R /P 4 0 R /R [0 0 100 100] >>"
			}
		),
		"a chained action": twoPages(
			{ first: "/Annots [7 0 R]", second: "/Annots [8 0 R 9 0 R]" },
			{
				7: "<< /Type /Annot /Subtype /Link /Rect [10 10 50 30] /A << /S /URI /URI (https://example.com) /Next << /S /GoTo /D [4 0 R /Fit] >> >> >>",
				8: `<< /Type /Annot /Subtype /Text /Rect [10 10 50 30] /Contents (${CONTENT}) /RC (${CONTENT}) /Popup 10 0 R >>`,
				9: `<< /Type /Annot /Subtype /FileAttachment /Rect [10 10 50 30] /FS << /F (${CONTENT}) >> >>`,
				10: `<< /Type /Annot /Subtype /Popup /Rect [10 10 50 30] /Parent 8 0 R /Contents (${CONTENT}) >>`
			}
		),
		"a reset button naming a field": twoPages(
			{ catalog: "/AcroForm << /Fields [7 0 R 8 0 R] >>", first: "/Annots [7 0 R]", second: "/Annots [8 0 R]" },
			{
				7: RESET,
				8: widget(4, `/FT /Tx /T (field) /V (${CONTENT}) /DV (${CONTENT}) /AP << /N 9 0 R >>`),
				9: stream("", show(CONTENT))
			}
		),
		"a reset button naming a field apart from its widget": twoPages(
			{ catalog: "/AcroForm << /Fields [7 0 R 8 0 R] >>", first: "/Annots [7 0 R]", second: "/Annots [9 0 R]" },
			{ 7: RESET, 8: `<< /FT /Ch /T (field) /V (${CONTENT}) /Opt [(${CONTENT})] /Kids [9 0 R] >>`, 9: widget(4, "/Parent 8 0 R") }
		),
		"a reset button naming a field the form does not list": twoPages(
			{ catalog: "/AcroForm << /Fields [7 0 R] >>", first: "/Annots [7 0 R]", second: "/Annots [10 0 R]" },
			{
				7: RESET,
				8: `<< /FT /Tx /T (field) /V (${CONTENT}) /Parent 9 0 R /Kids [10 0 R] >>`,
				9: `<< /T (group) /DV (${CONTENT}) /Kids [8 0 R] >>`,
				10: widget(4, "/Parent 8 0 R")
			}
		),
		"a reset button naming a field that does not list its widget": twoPages(
			{ catalog: "/AcroForm << /Fields [7 0 R 8 0 R] >>", first: "/Annots [7 0 R]", second: "/Annots [9 0 R]" },
			{ 7: RESET, 8: `<< /FT /Tx /T (field) /V (${CONTENT}) >>`, 9: widget(4, "/Parent 8 0 R") }
		),
		"a tagged form": twoPages({ ...TAGGED, ...FORM }, structure("")),
		"a tagged form with replacement text": twoPages(
			{ ...TAGGED, ...FORM },
			structure(`/ActualText (${CONTENT}) /Alt (${CONTENT}) /E (${CONTENT}) /T (${CONTENT})`)
		),
		"a tagged table with cells that hold nothing": twoPages(TAGGED, {
			7: "<< /Type /StructTreeRoot /K 8 0 R /ParentTree << /Nums [0 [9 0 R] 1 [12 0 R]] >> >>",
			8: "<< /Type /StructElem /S /Document /P 7 0 R /K [9 0 R 10 0 R] >>",
			9: "<< /Type /StructElem /S /P /P 8 0 R /Pg 3 0 R /K 0 >>",
			10: `<< /Type /StructElem /S /Table /P 8 0 R /Pg 4 0 R /Alt (${CONTENT}) /K [11 0 R] >>`,
			11: "<< /Type /StructElem /S /TR /P 10 0 R /K [12 0 R 13 0 R 14 0 R] >>",
			12: "<< /Type /StructElem /S /TD /P 11 0 R /Pg 4 0 R /K 0 >>",
			13: `<< /Type /StructElem /S /TD /P 11 0 R /ActualText (${CONTENT}) >>`,
			14: `<< /Type /StructElem /S /TD /P 11 0 R /K << /Type /StructElem /S /P /P 14 0 R /T (${CONTENT}) >> >>`
		}),
		"marks shared with a remaining element": twoPages(TAGGED, {
			...structure(`/Phoneme (${CONTENT}) /AF [12 0 R]`),
			7: "<< /Type /StructTreeRoot /K 8 0 R /ParentTree << /Nums [0 [9 0 R 10 0 R] 1 [10 0 R]] >> >>",
			12: "<< /Type /Filespec /F (formula.tex) /EF << /F 13 0 R >> >>",
			13: stream("/Type /EmbeddedFile", CONTENT)
		})
	}

	for (const [title, bytes] of Object.entries(FILES)) {
		it(`by ${title}: its content is not in the saved file; undo restores it`, () => {
			const doc = open(bytes)
			const before = savedObjects(open(bytes))

			expect(before).toContain(CONTENT)
			remove(doc, [1])
			doc.undo()
			expect(pageTexts(doc)).toEqual(["public", CONTENT])
			expect(savedObjects(doc)).toBe(before)

			const again = open(bytes)

			remove(again, [1])
			again.undo()
			again.redo()
			expect(pageTexts(again)).toEqual(["public"])
			expect(savedObjects(again)).not.toContain(CONTENT)
		})
	}

	it("drops the ParentTree entries of its elements and keeps the others", () => {
		const doc = open(twoPages({ ...TAGGED, ...FORM }, structure("")))

		remove(doc, [1])

		const nums = root(doc).get("StructTreeRoot").get("ParentTree").get("Nums")

		expect(nums.length).toBe(2)
		expect(nums.get(0).asNumber()).toBe(0)
	})

	it("keeps an empty element beside content that remains", () => {
		const doc = open(
			twoPages(TAGGED, {
				7: "<< /Type /StructTreeRoot /K [8 0 R 13 0 R] /ParentTree << /Nums [0 [10 0 R] 1 [11 0 R]] >> >>",
				8: "<< /Type /StructElem /S /Table /P 7 0 R /K [9 0 R] >>",
				9: "<< /Type /StructElem /S /TR /P 8 0 R /K [10 0 R 11 0 R 12 0 R] >>",
				10: "<< /Type /StructElem /S /TD /P 9 0 R /Pg 3 0 R /K 0 >>",
				11: "<< /Type /StructElem /S /TD /P 9 0 R /Pg 4 0 R /K 0 >>",
				12: "<< /Type /StructElem /S /TD /P 9 0 R >>",
				13: "<< /Type /StructElem /S /Figure /P 7 0 R /Alt (none) >>"
			})
		)

		remove(doc, [1])

		const tree = root(doc).get("StructTreeRoot").get("K")

		expect(String(tree.get(0).get("K").get(0).get("K"))).toBe("[10 0 R 12 0 R]")
		expect(tree.get(1).get("Alt").asString()).toBe("none")
	})

	it("keeps a filled widget of a remaining page that lists another widget as its kid", () => {
		const doc = open(
			twoPages(
				{ catalog: "/AcroForm << /Fields [8 0 R] >>", first: "/Annots [8 0 R]", second: "/Annots [9 0 R]" },
				{
					8: widget(3, "/FT /Tx /T (name) /V (Alice) /Kids [9 0 R] /AP << /N 10 0 R >>"),
					9: widget(4, "/Parent 8 0 R"),
					10: stream("/Type /XObject /Subtype /Form /BBox [0 0 40 20]", "0 0 40 20 re f")
				}
			)
		)

		remove(doc, [1])

		const field = root(doc).get("AcroForm").get("Fields").get(0)

		expect(field.asIndirect()).toBe(8)
		expect(field.get("V").asString()).toBe("Alice")
		expect(field.get("AP").get("N").isStream()).toBe(true)
		expect(field.get("Kids").isNull()).toBe(true)
	})

	it("keeps the value of a field that still has a widget", () => {
		const doc = open(
			twoPages(
				{ catalog: "/AcroForm << /Fields [8 0 R] >>", first: "/Annots [9 0 R]", second: "/Annots [10 0 R]" },
				{
					8: "<< /FT /Tx /T (field) /V (shared) /Kids [9 0 R 10 0 R] >>",
					9: widget(3, "/Parent 8 0 R"),
					10: widget(4, "/Parent 8 0 R")
				}
			)
		)

		remove(doc, [1])

		const field = root(doc).get("AcroForm").get("Fields").get(0)

		expect(field.get("V").asString()).toBe("shared")
		expect(field.get("Kids").length).toBe(1)
	})

	it("keeps a field a remaining widget names as its parent without being listed in it", () => {
		const doc = open(
			twoPages(
				{ catalog: "/AcroForm << /Fields [7 0 R] >>", first: "/Annots [9 0 R]", second: "/Annots [10 0 R]" },
				{
					7: "<< /FT /Tx /T (group) /V (outer) /Kids [8 0 R] >>",
					8: "<< /T (field) /V (inner) /Parent 7 0 R /Kids [10 0 R] >>",
					9: widget(3, "/Parent 8 0 R"),
					10: widget(4, "/Parent 8 0 R")
				}
			)
		)

		remove(doc, [1])

		const field = doc.findPage(0).get("Annots").get(0).get("Parent")

		expect(field.get("T").asString()).toBe("field")
		expect(field.get("V").asString()).toBe("inner")
		expect(field.get("Parent").get("FT").asName()).toBe("Tx")
		expect(field.get("Parent").get("V").asString()).toBe("outer")
	})

	it("keeps a field the form does not list while it lists a widget outside the removed pages", () => {
		const doc = open(
			twoPages(
				{ catalog: "/AcroForm << /Fields [] >>", first: "/Marker 8 0 R", second: "/Annots [10 0 R]" },
				{
					7: "<< /T (group) /V (outer) /Kids [8 0 R] >>",
					8: "<< /FT /Tx /T (field) /V (inner) /Parent 7 0 R /Kids [9 0 R 10 0 R] >>",
					9: widget(3, "/Parent 8 0 R"),
					10: widget(4, "/Parent 8 0 R")
				}
			)
		)

		remove(doc, [1])

		const field = doc.findPage(0).get("Marker")

		expect(field.get("V").asString()).toBe("inner")
		expect(field.get("Kids").length).toBe(1)
		expect(field.get("Parent").get("V").asString()).toBe("outer")
	})

	it("does not keep the resources of page tree nodes left without pages", () => {
		const page = (parent: number, contents: number, entries = ""): string =>
			`<< /Type /Page /Parent ${String(parent)} 0 R /MediaBox [0 0 300 300] /Contents ${String(contents)} 0 R ${entries} >>`
		const bytes = rawPdf({
			1: "<< /Type /Catalog /Pages 2 0 R >>",
			2: "<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>",
			3: page(2, 5, `/Resources << ${FONTS} >>`),
			4: page(8, 6),
			5: stream("", show("public")),
			6: stream("", "/X Do"),
			7: "<< /Type /Pages /Parent 2 0 R /Kids [8 0 R] /Count 1 /Resources << /XObject << /X 9 0 R >> >> >>",
			8: "<< /Type /Pages /Parent 7 0 R /Kids [4 0 R] /Count 1 >>",
			9: stream(`/Type /XObject /Subtype /Form /BBox [0 0 300 300] /Resources << ${FONTS} >>`, show(CONTENT))
		})
		const doc = open(bytes)

		remove(doc, [1])
		doc.undo()
		expect(pageTexts(doc)).toEqual(["public", CONTENT])
		doc.redo()
		expect(pageTexts(doc)).toEqual(["public"])
		expect(savedObjects(doc)).not.toContain(CONTENT)

		// A page moved out of its node first, then deleted.
		const moved = open(bytes)

		operation(moved, () => {
			reorderPages(moved, [1, 0])
		})
		remove(moved, [pageTexts(moved).indexOf(CONTENT)])
		expect(pageTexts(moved)).toEqual(["public"])
		expect(savedObjects(moved)).not.toContain(CONTENT)
	})

	// Each change costs a scan of the objects the operation already changed.
	it("does not change every link and element of a deleted page", () => {
		const count = 200
		const objects: Record<number, string> = { 7: "", 8: "" }
		const links: string[] = []
		const elements: string[] = []

		for (let index = 0; index < count; index++) {
			objects[20 + index] =
				"<< /Type /Annot /Subtype /Link /Rect [10 10 50 30] /Border [0 0 0] /F 4 /P 4 0 R /H /I /C [0 0 1] /Contents (link) /A << /S /URI /URI (https://example.com) >> >>"
			links.push(`${String(20 + index)} 0 R`)
			objects[20 + count + index] =
				`<< /Type /StructElem /S /Span /P 8 0 R /Pg 4 0 R /A << /O /Layout /Placement /Block >> /ID (e${String(index)}) >>`
			elements.push(`${String(20 + count + index)} 0 R`)
		}

		objects[7] = "<< /Type /StructTreeRoot /K 8 0 R >>"
		objects[8] = `<< /Type /StructElem /S /Document /P 7 0 R /K [${elements.join(" ")}] >>`

		const doc = open(twoPages({ ...TAGGED, second: `/Annots [${links.join(" ")}]` }, objects))
		const deletes = vi.spyOn(mupdf.PDFObject.prototype, "delete")

		try {
			remove(doc, [1])
			expect(deletes.mock.calls.length).toBeLessThan(count / 4)
		} finally {
			deletes.mockRestore()
		}

		expect(root(doc).get("StructTreeRoot").get("K").isNull()).toBe(true)
	})

	it("keeps annotations and fields a remaining page also lists, whatever page they name", () => {
		const doc = open(
			twoPages(
				{ catalog: "/AcroForm << /Fields [8 0 R] >>", first: "/Annots [7 0 R 8 0 R]", second: "/Annots [7 0 R]" },
				{
					7: "<< /Type /Annot /Subtype /Text /Rect [10 10 50 30] /Contents (note) >>",
					8: widget(4, "/FT /Tx /T (field) /V (value)")
				}
			)
		)

		remove(doc, [1])

		const annots = doc.findPage(0).get("Annots")

		expect(annots.get(0).get("Contents").asString()).toBe("note")
		expect(annots.get(1).get("V").asString()).toBe("value")
		expect(root(doc).get("AcroForm").get("Fields").length).toBe(1)
	})

	it("keeps a page listed twice when one listing goes", () => {
		const doc = open(
			rawPdf({
				1: "<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R >>",
				2: "<< /Type /Pages /Kids [3 0 R 3 0 R] /Count 2 >>",
				3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << ${FONTS} >> >>`,
				4: stream("", show("twice")),
				5: "<< /Type /Outlines /First 6 0 R /Last 6 0 R /Count 1 >>",
				6: "<< /Title (Kept) /Parent 5 0 R /Dest [3 0 R /Fit] >>"
			})
		)

		remove(doc, [1])

		expect(pageTexts(doc)).toEqual(["twice"])
		expect(root(doc).get("Outlines").get("First").get("Title").asString()).toBe("Kept")
	})
})
