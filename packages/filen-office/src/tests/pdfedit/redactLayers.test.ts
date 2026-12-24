import { deflateSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import * as mupdf from "mupdf"
import { contentStrings, parseContent, writeOperation } from "../../core/pdfedit/contentStream"
import { REDACTION_SAVE_OPTIONS } from "../../core/pdfedit/redactVerify"
import { applyAllRedactions, markArea, sanitizeForRedaction } from "../../dom/pdfedit/redact"

type Pdf = mupdf.PDFDocument
type PdfObject = mupdf.PDFObject

interface Layers {
	readonly document: Pdf
	readonly font: PdfObject
	readonly off: PdfObject
	readonly on: PdfObject
}

const SIZE = 300

// A document with a hidden layer /Off and a shown one /On.
function layered(): Layers {
	const document = new mupdf.PDFDocument()
	const group = (name: string): PdfObject => document.addObject({ Type: "OCG", Name: document.newString(name) })
	const off = group("Off")
	const on = group("On")

	document
		.getTrailer()
		.get("Root")
		.put("OCProperties", { OCGs: [off, on], D: { Order: [off, on], OFF: [off] } })

	return { document, font: document.addSimpleFont(new mupdf.Font("Helvetica")), off, on }
}

function addPage(layers: Layers, content: string | Uint8Array, resources: Record<string, unknown> = {}): PdfObject {
	const { document, font, off, on } = layers
	const page = document.addPage(
		[0, 0, SIZE, SIZE],
		0,
		document.addObject({ Font: { F1: font }, Properties: { Off: off, On: on }, ...resources }),
		content
	)

	document.insertPage(-1, page)

	return page
}

const form = (document: Pdf, content: string, extra: Record<string, unknown> = {}): PdfObject =>
	document.addStream(content, { Type: "XObject", Subtype: "Form", BBox: [0, 0, SIZE, SIZE], ...extra })

function image(document: Pdf, bytes: string, extra: Record<string, unknown> = {}): PdfObject {
	return document.addStream(bytes, {
		Type: "XObject",
		Subtype: "Image",
		Width: bytes.length,
		Height: 1,
		ColorSpace: "DeviceGray",
		BitsPerComponent: 8,
		...extra
	})
}

function pixels(document: Pdf, index = 0): Uint8Array {
	const page = document.loadPage(index)
	const pixmap = page.toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true)
	const out = pixmap.getPixels().slice()

	pixmap.destroy()
	page.destroy()

	return new Uint8Array(out)
}

// Applies a mark over an empty corner: MuPDF rewrites the page's content and copies its resources.
function redactCorner(document: Pdf, index: number): void {
	const page = document.loadPage(index)

	markArea(page, [250, 250, 290, 290])
	page.destroy()
	applyAllRedactions(mupdf, document, { removeAnnotations: true })
}

const ink = (data: Uint8Array): number => data.reduce((sum, value) => sum + (value < 255 ? 1 : 0), 0)

function changedPixels(before: Uint8Array, after: Uint8Array): number {
	let count = 0

	for (let index = 0; index < before.length; index++) if (Math.abs((before[index] ?? 0) - (after[index] ?? 0)) > 8) count++

	return count
}

// Everything the file's objects hold, stream data decoded.
function everything(document: Pdf): string {
	let out = ""

	for (let number = 1; number < document.countObjects(); number++) {
		const object = document.newIndirect(number)

		out += `${String(number)} ${object.resolve().toString(true, true)}\n`

		if (object.isStream()) out += `${object.readStream().asString()}\n`
	}

	return out
}

function saved(document: Pdf): Pdf {
	const out = new mupdf.PDFDocument(document.saveToBuffer(REDACTION_SAVE_OPTIONS).asUint8Array().slice())

	document.destroy()

	return out
}

const contentOf = (document: Pdf, index = 0): string => document.findPage(index).get("Contents").readStream().asString()

// Sanitizes a page with this content; its visible drawing must stay, and be there in the first place.
function sanitizeContent(content: string, resources: Record<string, unknown> = {}): string {
	const layers = layered()

	addPage(layers, content, resources)

	const before = pixels(layers.document)

	sanitizeForRedaction(layers.document)

	const document = saved(layers.document)

	expect(ink(before)).toBeGreaterThan(0)
	expect(changedPixels(before, pixels(document))).toBe(0)

	const out = contentOf(document)

	document.destroy()

	return out
}

describe("names of content streams", () => {
	it("reads UTF-8 as MuPDF does and writes back the same bytes, whatever they are", () => {
		const encode = (text: string): Uint8Array => Uint8Array.from(text, char => char.charCodeAt(0))
		const nameOf = (bytes: Uint8Array): string => {
			const operand = parseContent(bytes)[0]?.operands[0]

			return operand?.kind === "name" ? operand.value : ""
		}

		expect(nameOf(encode("/Bild#C3#A4 Do"))).toBe("Bild\u00e4")
		expect(nameOf(encode("/\u00f0\u009f\u0092\u0080 Do"))).toBe("\u{1f480}")

		for (const name of ["Bild#c3#a4", "Bild#e4", "#e4#c3#a4", "#ed#a0#80", "#f0#9f#92#80", "#ef#bb#bfx", "a#20b#23"]) {
			const source = encode(`/${name} Do`)
			const operands = parseContent(source)[0]?.operands ?? []

			expect(writeOperation("Do", operands)).toEqual(source)
		}

		expect(contentStrings(encode("/Bild#C3#A4 /Bild#E4"))).toEqual([encode("Bild\u00c3\u00a4"), encode("Bild\u00e4")])
	})
})

describe("numbers and inline images of content streams", () => {
	const encode = (text: string): Uint8Array => Uint8Array.from(text, char => char.charCodeAt(0))

	it("reads the malformed numbers MuPDF reads, as it does", () => {
		for (const [word, value] of [
			["-20", -20],
			["+.5", 0.5],
			["20.", 20],
			["--20", -20],
			["+-20", 0],
			["20.0-5", 20],
			["-20-5", -20],
			["-", 0]
		] as const) {
			expect(parseContent(encode(`${word} w`))).toEqual([
				{ operator: "w", operands: [{ kind: "number", value }], start: 0, end: word.length + 2 }
			])
		}

		for (const word of ["20.0.0", "1.5-.5", "2e1", "-+20", "20+5"])
			expect(parseContent(encode(`${word} w`)).map(({ operator }) => operator)).toEqual([word, "w"])
	})

	it("finds the end of an inline image", () => {
		for (const [image, unsure] of [
			["/W 4 /H 1 /CS /G /BPC 8 ID abcd\nEI", false],
			["/W 4 /H 1 /CS /G /BPC 8 ID abcdEI", false],
			["/W 6 /H 1 /CS /G /BPC 8 ID \nEI (\x01\nEI", false],
			["/Width 9 /Height 2 /ImageMask true ID\r\n EI EI", false],
			["/W 4 /H 1 /CS /G /BPC 8 /F /A85 ID !<N?+~>EI", false],
			["/W 4 /H 1 /CS /G /BPC 8 /F [/AHx] ID 01 02 03 04>EI", false],
			// Neither the size nor an end mark says.
			["/W 4 /H 1 /CS /Named /BPC 8 ID a EI (\nEI", false],
			["/W 4 /H 1 /CS /G /BPC 8 /F /Fl ID x\x9cEI \x80 EI q\x01 EI", false],
			// Less data than the size says.
			["/W 40 /H 1 /CS /G /BPC 8 ID abcd EI", true]
		] as const) {
			const source = encode(`q BI ${image} Q /Fx Do 100 100 50 50 re f`)
			const operations = parseContent(source)

			expect(operations.map(({ operator }) => operator)).toEqual(["q", "BI", "Q", "Do", "re", "f"])
			expect(operations[1]?.end).toBe(5 + image.length)
			expect(operations[1]?.unsure === true).toBe(unsure)
			expect(contentStrings(source)).toEqual([encode("Fx")])
		}

		// What follows is not known for content.
		expect(parseContent(encode("BI /W 4 /F /Fl ID abcd EI foo Q"))[0]).toMatchObject({ end: 25, unsure: true })
		expect(parseContent(encode("BI /W 4 /F /Fl ID abcd"))).toMatchObject([{ operator: "BI", end: 22, unsure: true }])
	})

	// What a page draws between two compressed images, and whether the first one's end is a guess.
	it.each([
		["a long transform", "1.000000000 0.000000000 0.000000000 1.000000000 0.000000000 0.000000000 cm", false],
		[
			"a long list of properties",
			"/Artifact <</Type /Pagination /Subtype /Header /Attached [/Top] /BBox [10.5 20.5 100.5 40.5]>> BDC EMC",
			false
		],
		["a long alternative", `/Span <</Lang (en) /ActualText (${"\xfe\xff\x00\x01".repeat(40)})>> BDC EMC`, false],
		["a long comment", `% ${"x".repeat(200)}\n`, false],
		["a compatibility section", "BX foo EX", false],
		["an unknown operator", "foo", true],
		["a number with an exponent", "q 1 0 0 1 0 2e-5 cm Q", true]
	])("reads what follows a compressed image: %s", (_, between, unsure) => {
		const data = String.fromCharCode(...deflateSync(Uint8Array.from({ length: 64 }, (__, index) => (index * 37) & 0xff)))
		const inline = (x: number): string => `q 50 0 0 50 ${String(x)} 10 cm BI /W 8 /H 8 /BPC 8 /CS /G /F /Fl ID ${data}\nEI Q`
		const content = `/OC /Off BDC /Secret Do EMC ${inline(10).slice(0, -1)}${between} Q q 90 0 0 90 100 100 cm /Shown Do Q /OC /Off BDC BT /F1 9 Tf (HIDDENSECRET) Tj ET EMC ${inline(200)}`
		const operations = parseContent(encode(content))
		const layers = layered()

		expect(operations.filter(({ operator }) => ["BI", "Do", "Tj"].includes(operator)).map(({ operator }) => operator)).toEqual([
			"Do",
			"BI",
			"Do",
			"Tj",
			"BI"
		])
		expect(operations.find(({ operator }) => operator === "BI")?.unsure === true).toBe(unsure)

		addPage(layers, encode(content), {
			XObject: { Shown: image(layers.document, "SHOWNIMG"), Secret: image(layers.document, "SECRETIM", { OC: layers.off }) }
		})

		const before = pixels(layers.document)

		sanitizeForRedaction(layers.document)

		const document = saved(layers.document)

		expect(changedPixels(before, pixels(document))).toBe(0)
		expect(everything(document)).not.toMatch(/HIDDENSECRET|SECRETIM/)
	})
})

describe("hidden sections", () => {
	it("keeps the colour, line width, dash and transform a hidden section sets", () => {
		const out = sanitizeContent(
			"/OC /Off BDC 1 0 0 rg 0 0 1 RG 12 w [20 5] 0 d 1 0 0 1 60 40 cm 11 22 33 44 re f 55 66 m 77 88 l S EMC " +
				"100 100 50 50 re f 20 20 m 180 20 l S"
		)

		expect(out).toContain("1 0 0 rg")
		expect(out).toContain("1 0 0 1 60 40 cm")
		expect(out).not.toMatch(/11 22 33 44|55 66|77 88|BDC|EMC/)
	})

	it("cuts a section that leaks no state whole", () => {
		const out = sanitizeContent(
			"0 0 1 rg /OC /Off BDC q 1 0 0 rg 0 0 9 9 re W n BT /F1 9 Tf 1 1 Td (Secret) Tj ET Q 1 2 3 4 re f EMC 100 100 50 50 re f"
		)

		expect(out.trim().split(/\s+/).join(" ")).toBe("0 0 1 rg 100 100 50 50 re f")
	})

	it("keeps a q or Q the section leaves open", () => {
		sanitizeContent("/OC /Off BDC q 1 0 0 1 100 0 cm 0 0 9 9 re f EMC 50 50 40 40 re f /OC /Off BDC Q 1 0 0 rg EMC 50 150 40 40 re f")
		sanitizeContent("q 1 0 0 1 100 0 cm 50 50 40 40 re f /OC /Off BDC 0 0 9 9 re f Q EMC 50 50 40 40 re f")
	})

	it("keeps the font a hidden text object sets, and nothing of its text or positions", () => {
		const out = sanitizeContent("/OC /Off BDC BT /F1 24 Tf 3 Tc 71 72 Td (Secret) Tj ET EMC BT 40 100 Td (Visible) Tj ET")

		expect(out).toContain("/F1 24 Tf")
		expect(out).not.toMatch(/Secret|71 72/)
	})

	it("keeps where text goes on after a hidden string", () => {
		for (const hidden of [
			"(Secret) Tj",
			"[(Sec) -400 (ret)] TJ",
			"(Secret) Tj ( words) Tj",
			"14 TL (Secret) '",
			'14 TL 4 2 (Sec ret) "',
			"30 -20 TD (Secret) Tj T* (More) Tj",
			"q /F1 30 Tf (Secret) Tj Q",
			"[-2000] TJ"
		]) {
			const out = sanitizeContent(`BT /F1 18 Tf 1 Tc 90 Tz 20 200 Td (A) Tj /OC /Off BDC ${hidden} EMC (Visible) Tj T* (Next) Tj ET`)

			expect(out).not.toMatch(/Sec|More|words/)
		}
	})

	it("measures the hidden string of a composite font", () => {
		const layers = layered()

		addPage(layers, "BT /F2 18 Tf 20 200 Td /OC /Off BDC <00240025> Tj EMC <0026> Tj ET", {
			Font: { F2: layers.document.addFont(new mupdf.Font("Helvetica")) }
		})

		const before = pixels(layers.document)

		sanitizeForRedaction(layers.document)

		const document = saved(layers.document)

		expect(ink(before)).toBeGreaterThan(0)
		expect(changedPixels(before, pixels(document))).toBe(0)
		expect(everything(document)).not.toContain("00240025")
	})

	it("undoes and redoes as one step, measuring included", () => {
		const layers = layered()
		const { document } = layers

		addPage(layers, "BT /F1 18 Tf 20 200 Td /OC /Off BDC (Secret) Tj EMC (Visible) Tj ET")

		const content = contentOf(document)
		const before = pixels(document)

		document.enableJournal()
		document.beginOperation("sanitize")
		sanitizeForRedaction(document)
		document.endOperation()

		const after = contentOf(document)

		expect(after).not.toContain("Secret")
		document.undo()
		expect(contentOf(document)).toBe(content)
		expect(changedPixels(before, pixels(document))).toBe(0)
		document.redo()
		expect(contentOf(document)).toBe(after)
		expect(changedPixels(before, pixels(document))).toBe(0)
		document.destroy()
	})

	it("gives no advance where the next text sets its position", () => {
		const out = sanitizeContent("BT /F1 18 Tf 20 200 Td /OC /Off BDC (Secret) Tj EMC 0 -30 Td (Visible) Tj ET")

		expect(out).not.toContain("TJ")
	})

	it("keeps a path only where it clips", () => {
		const out = sanitizeContent(
			"/OC /Off BDC 40 40 60 60 re W f 11 22 33 44 re B 12 13 m 14 15 l 16 17 18 19 20 21 c h f* EMC 0 0 300 300 re f"
		)

		expect(out).toMatch(/40 40 60 60 re\s+W\s+n/)
		expect(out).not.toMatch(/11 22|12 13|14 15|16 17/)
	})

	it("drops shadings, images, marks and nested marked content with what they say", () => {
		const layers = layered()
		const { document } = layers
		const named = document.addObject({ MCID: 4, ActualText: document.newString("NAMEDSECRET") })

		addPage(
			layers,
			"/OC /Off BDC 1 0 0 rg /Span <</ActualText (INLINESECRET)>> BDC (a) Tj EMC /P /Named BDC EMC /Tag <</Alt (MARKSECRET)>> DP /Point MP " +
				"/Sh sh BI /W 8 /H 1 /CS /G /BPC 8 ID RAWIMAGE EI (JUNKSECRET) Xx EMC 100 100 50 50 re f",
			{
				Properties: { Off: layers.off, Named: named },
				Shading: {
					Sh: {
						ShadingType: 2,
						ColorSpace: "DeviceGray",
						Coords: [0, 0, 9, 9],
						Function: { FunctionType: 2, N: 1, Domain: [0, 1] }
					}
				}
			}
		)

		const before = pixels(document)

		sanitizeForRedaction(document)

		const out = saved(document)

		expect(changedPixels(before, pixels(out))).toBe(0)
		expect(everything(out)).not.toMatch(/SECRET|RAWIMAGE/)
		expect(contentOf(out).trim().split(/\s+/).join(" ")).toBe("1 0 0 rg 100 100 50 50 re f")
	})

	it("keeps a transform with malformed numbers, and none that lacks some", () => {
		for (const number of ["--20", "+-20", "20.0-5"]) sanitizeContent(`/OC /Off BDC 1 0 0 1 ${number} 0 cm EMC 100 100 50 50 re f`)

		const layers = layered()

		addPage(layers, "/OC /Off BDC 1 0 0 1 2e1 0 cm 1 0 0 rg EMC 100 100 50 50 re f")
		sanitizeForRedaction(layers.document)

		expect(contentOf(layers.document)).toMatch(/^\s*1 0 0 rg\s+100 100 50 50 re f$/)
	})

	it("treats a section that is never closed the same", () => {
		const out = sanitizeContent("q 100 100 50 50 re f /OC /Off BDC (Secret) Tj 11 22 33 44 re f Q")

		expect(out).toMatch(/Q\s*$/)
		expect(out).not.toMatch(/Secret|11 22/)
	})

	it("strips the alternatives of the tags whose content was hidden", () => {
		const layers = layered()
		const { document } = layers
		const page = addPage(layers, "/OC /Off BDC /P <</MCID 0>> BDC (x) Tj EMC EMC /P <</MCID 1>> BDC 9 9 50 50 re f EMC")
		const element = (alt: string): PdfObject => document.addObject({ Type: "StructElem", S: "P", Alt: document.newString(alt) })
		const elements = [element("HIDDENALT"), element("SHOWNALT")]

		page.put("StructParents", 0)
		document
			.getTrailer()
			.get("Root")
			.put("StructTreeRoot", { Type: "StructTreeRoot", K: elements, ParentTree: { Nums: [0, elements] } })
		sanitizeForRedaction(document)

		const out = everything(saved(document))

		expect(out).not.toContain("HIDDENALT")
		expect(out).toContain("SHOWNALT")
	})

	it("strips the alternatives of the tags around hidden content", () => {
		const layers = layered()
		const { document, off } = layers
		const text = (value: string): PdfObject => document.newString(value)
		const named = document.addObject({ MCID: 2, ActualText: text("NAMEDSECRET") })
		const hidden = "/OC /Off BDC (x) Tj EMC"
		const page = addPage(
			layers,
			`/Figure <</MCID 0 /Alt (INLINESECRET)>> BDC /Hidden Do EMC /P <</MCID 1>> BDC /Span BMC ${hidden} EMC EMC ` +
				"/Span /Named BDC /Partly Do EMC /P <</MCID 3 /ActualText (INLINESHOWN)>> BDC 9 9 50 50 re f /OC /Off BDC EMC EMC",
			{
				Properties: { Off: off, Named: named },
				XObject: {
					Hidden: form(document, "0 0 9 9 re f", { OC: off }),
					Partly: form(document, `100 100 50 50 re f ${hidden}`, { StructParent: 1 })
				}
			}
		)
		const element = (alt: string): PdfObject => document.addObject({ Type: "StructElem", S: "P", Alt: text(alt) })
		const elements = ["ALTSECRET", "ALTSECRET", "ALTSECRET", "ALTSHOWN"].map(element)
		const whole = element("WHOLESECRET")

		page.put("StructParents", 0)
		document
			.getTrailer()
			.get("Root")
			.put("StructTreeRoot", {
				Type: "StructTreeRoot",
				K: [...elements, whole],
				ParentTree: { Nums: [0, elements, 1, whole] }
			})
		sanitizeForRedaction(document)

		const out = everything(saved(document))

		expect(out).not.toMatch(/SECRET/)
		expect(out).toContain("INLINESHOWN")
		expect(out).toContain("ALTSHOWN")
	})

	it("keeps state that MuPDF's redaction moved into a hidden section", () => {
		const layers = layered()

		addPage(layers, "q .1 0 0 .1 0 0 cm 1 0 0 rg /OC /Off BDC 0 0 500 500 re f EMC /OC /On BDC 1000 1000 500 500 re f EMC Q")
		redactCorner(layers.document, 0)

		const before = pixels(layers.document)

		sanitizeForRedaction(layers.document)

		expect(changedPixels(before, pixels(saved(layers.document)))).toBe(0)
	})
})

describe("objects of hidden layers", () => {
	const SECRETS = /SECRET/

	// Sanitizes, saves and reopens; the drawing of every page must stay.
	function sanitized(document: Pdf): Pdf {
		const before = Array.from({ length: document.countPages() }, (_, index) => pixels(document, index))

		sanitizeForRedaction(document)

		const out = saved(document)

		before.forEach((data, index) => {
			expect(changedPixels(data, pixels(out, index))).toBe(0)
		})

		return out
	}

	it("removes a hidden form and image, drawn or only listed, on every page", () => {
		for (const marked of [null, 0, 1]) {
			const layers = layered()
			const { document, off, font } = layers
			const nested = image(document, "NESTEDSECRET")
			const secretForm = form(document, "BT /F1 9 Tf (FORMSECRET) Tj ET /Im Do", {
				OC: off,
				Resources: { Font: { F1: font }, XObject: { Im: nested } }
			})
			const secretImage = image(document, "IMAGESECRET", { OC: off })
			const objects = { XObject: { Fx: secretForm, Im: secretImage, Nested: nested } }

			addPage(layers, "100 100 50 50 re f /Fx Do q 50 0 0 50 0 0 cm /Im Do Q", objects)
			addPage(layers, "20 20 50 50 re f", objects)

			if (marked !== null) redactCorner(document, marked)

			const out = sanitized(document)

			expect(everything(out)).not.toMatch(SECRETS)
			expect(out.findPage(1).get("Resources", "XObject").toString()).not.toMatch(/\d R/)
		}
	})

	it("removes what only a hidden section drew, and keeps what something else draws", () => {
		for (const marked of [null, 0, 1]) {
			const layers = layered()
			const { document } = layers
			const objects = {
				XObject: {
					Secret: form(document, "BT /F1 9 Tf (FORMSECRET) Tj ET"),
					Im: image(document, "IMAGESECRET"),
					Shared: image(document, "SHAREDIMAGE"),
					// No resources of its own: it draws with the page's.
					Plain: form(document, "q 30 0 0 30 200 20 cm /ByForm Do Q"),
					ByForm: image(document, "BYFORMIMAGE")
				}
			}

			addPage(layers, "/OC /Off BDC /Secret Do q 9 0 0 9 0 0 cm /Im Do /Shared Do /ByForm Do Q EMC 100 100 50 50 re f", objects)
			addPage(layers, "q 50 0 0 50 20 20 cm /Shared Do Q /Plain Do", objects)

			if (marked !== null) redactCorner(document, marked)

			const out = everything(sanitized(document))

			expect(out).not.toMatch(SECRETS)
			expect(out).toContain("SHAREDIMAGE")

			// MuPDF's redaction of the page itself loses what a form without resources draws.
			if (marked !== 1) expect(out).toContain("BYFORMIMAGE")
		}
	})

	it("keeps what annotations, patterns, soft masks and Type 3 glyphs draw", () => {
		const layers = layered()
		const { document } = layers
		const names = ["ANNOT", "PATTERN", "MASK", "GLYPH"]
		const images = Object.fromEntries(names.map(name => [name, image(document, `${name}IMAGE`)]))
		const draws = (name: string): string => `q 40 0 0 40 0 0 cm /${name} Do Q`
		const resources = (name: string): Record<string, unknown> => ({ XObject: { [name]: images[name] } })
		const page = addPage(
			layers,
			`/OC /Off BDC ${names.map(draws).join(" ")} EMC /Pattern cs /P1 scn 20 20 100 100 re f BT /T3 1 Tf 200 200 Td (a) Tj ET q /G1 gs 200 20 50 50 re f Q`,
			{
				XObject: images,
				Pattern: {
					P1: document.addStream(draws("PATTERN"), {
						PatternType: 1,
						PaintType: 1,
						TilingType: 1,
						BBox: [0, 0, 40, 40],
						XStep: 50,
						YStep: 50,
						Resources: resources("PATTERN")
					})
				},
				ExtGState: {
					G1: {
						SMask: {
							S: "Luminosity",
							G: form(document, `1 g 200 20 50 50 re f ${draws("MASK")}`, {
								Group: { S: "Transparency", CS: "DeviceGray" },
								Resources: resources("MASK")
							})
						}
					}
				},
				Font: {
					T3: document.addObject({
						Type: "Font",
						Subtype: "Type3",
						FontBBox: [0, 0, 40, 40],
						FontMatrix: [1, 0, 0, 1, 0, 0],
						FirstChar: 97,
						LastChar: 97,
						Widths: [40],
						Encoding: { Type: "Encoding", Differences: [97, "a"] },
						CharProcs: { a: document.addStream(`40 0 d0 ${draws("GLYPH")}`, {}) },
						Resources: resources("GLYPH")
					})
				}
			}
		)

		page.put("Annots", [
			document.addObject({
				Type: "Annot",
				Subtype: "Stamp",
				Rect: [240, 240, 280, 280],
				F: 4,
				AP: { N: form(document, draws("ANNOT"), { BBox: [0, 0, 40, 40], Resources: resources("ANNOT") }) }
			})
		])

		const out = everything(sanitized(document))

		for (const name of names) expect(out).toContain(`${name}IMAGE`)
	})

	const tile = (document: Pdf, content: string, resources?: Record<string, unknown>): PdfObject =>
		document.addStream(content, {
			PatternType: 1,
			PaintType: 1,
			TilingType: 1,
			BBox: [0, 0, 40, 40],
			XStep: 50,
			YStep: 50,
			...(resources === undefined ? {} : { Resources: resources })
		})
	const stamp = (document: Pdf, appearance: PdfObject): PdfObject =>
		document.addObject({ Type: "Annot", Subtype: "Stamp", Rect: [200, 200, 280, 280], F: 4, AP: { N: appearance } })

	it("keeps what draws under a name beyond ASCII, and removes what is hidden under one", () => {
		for (const [shown, hidden, layer] of [
			["Bild#C3#A4", "Geheim", "Off"],
			["Bild#C3#A4", "Geheim#C3#A4", "Ebene#C3#A4"],
			["#CD#BC1", "#CD#BC2", "#CD#BC3"],
			// Not UTF-8.
			["Bild#E4", "Geheim#E4", "Ebene#E4"],
			// Two names MuPDF reports alike.
			["Bild#E4", "Bild#F6", "Off"],
			["Bild#00", "Geheim#00", "Off"]
		] as const) {
			const objects = [
				"<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [4 0 R] /D << /OFF [4 0 R] >> >> >>",
				"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
				"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 7 0 R /Resources 8 0 R >>",
				"<< /Type /OCG /Name (Off) >>",
				...["SHOWNIMG", "SECRETIM"].map(
					data =>
						`<< /Type /XObject /Subtype /Image /Width 8 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Length 8 >>\nstream\n${data}\nendstream`
				)
			]
			const content = `q 90 0 0 90 50 50 cm /${shown} Do Q /OC /${layer} BDC q 50 0 0 50 200 200 cm /${hidden} Do Q EMC`

			objects.push(
				`<< /Length ${String(content.length)} >>\nstream\n${content}\nendstream`,
				`<< /XObject << /${shown} 5 0 R /${hidden} 6 0 R >> /Properties << /${layer} 4 0 R >> >>`
			)

			const file = `%PDF-1.7\n${objects.map((body, index) => `${String(index + 1)} 0 obj\n${body}\nendobj\n`).join("")}trailer\n<< /Root 1 0 R >>\n`
			const document = new mupdf.PDFDocument(new TextEncoder().encode(file))

			expect(ink(pixels(document))).toBeGreaterThan(0)

			const out = everything(sanitized(document))

			expect(out).toContain("SHOWNIMG")

			// Which of two entries read alike is hidden cannot be told: both stay.
			if (hidden !== "Bild#F6") expect(out).not.toMatch(SECRETS)
		}
	})

	it("keeps what draws with the resources around it", () => {
		const layers = layered()
		const { document } = layers
		const names = ["STAMP", "LACKING", "NESTED"]
		const objects = {
			XObject: {
				...Object.fromEntries(names.map(name => [name, image(document, `${name}IMAGE`)])),
				Secret: image(document, "SECRETIMAGE"),
				Lacking: form(document, "q 40 0 0 40 20 100 cm /LACKING Do Q", { Resources: { XObject: {} } }),
				Outer: form(document, "/Inner Do", {
					Resources: { XObject: { Inner: form(document, "q 40 0 0 40 20 200 cm /NESTED Do Q") } }
				})
			}
		}
		const draws = names.map(name => `/${name} Do`).join(" ")
		const page = addPage(layers, `/OC /Off BDC q 9 0 0 9 0 0 cm ${draws} /Secret Do Q EMC /Lacking Do /Outer Do`, objects)

		page.put("Annots", [stamp(document, form(document, "q 300 0 0 300 0 0 cm /STAMP Do Q"))])

		const out = everything(sanitized(document))

		for (const name of names) expect(out).toContain(`${name}IMAGE`)

		expect(out).not.toMatch(SECRETS)
	})

	it("hides what the resources around a form or appearance say is hidden", () => {
		const layers = layered()
		const { document } = layers
		const hidden = "/OC /Off BDC (SECRET) Tj EMC 9 9 50 50 re f"

		addPage(layers, "/Fx Do", { XObject: { Fx: form(document, hidden, { Resources: {} }) } }).put("Annots", [
			stamp(document, form(document, hidden))
		])

		expect(everything(sanitized(document))).not.toMatch(SECRETS)
	})

	it("removes what only a hidden form without resources of its own draws", () => {
		const layers = layered()
		const { document, off } = layers

		addPage(layers, "/Fx Do 100 100 50 50 re f", {
			XObject: { Fx: form(document, "q 9 0 0 9 0 0 cm /Im Do Q", { OC: off }), Im: image(document, "IMAGESECRET") }
		})

		const out = sanitized(document)

		expect(everything(out)).not.toMatch(SECRETS)
		expect(out.findPage(0).get("Resources", "XObject").toString()).not.toMatch(/\d R/)
	})

	it("keeps what draws after an inline image, wherever that ends", () => {
		for (const inline of [
			"/F /Fl ID x\x9c EI (\x01\x02 EI",
			"/CS /G ID abcdefghEI",
			"/CS /G ID ab\nEI (gh\nEI",
			"/CS /G /F /A85 ID !<N?+!<N?+~>EI",
			"/CS /G /F /AHx ID 0102030405060708>EI",
			// Its end cannot be told, and the "(" after it runs on.
			"/F /Fl ID abcdefgh EI foo ("
		]) {
			const layers = layered()
			const { document } = layers
			const content = `/OC /Off BDC /Secret Do EMC q 50 0 0 50 10 10 cm BI /W 8 /H 1 /BPC 8 ${inline} Q q 90 0 0 90 100 100 cm /Shown Do Q`

			addPage(
				layers,
				Uint8Array.from(content, char => char.charCodeAt(0)),
				{
					XObject: { Shown: image(document, "SHOWNIMG"), Secret: image(document, "SECRETIM", { OC: layers.off }) }
				}
			)

			const out = everything(sanitized(document))

			expect(out).toContain("SHOWNIMG")
			expect(out).not.toMatch(SECRETS)
		}
	})

	it("cleans a form that is listed but not drawn", () => {
		const hidden = "/OC /Off BDC BT /F1 18 Tf 20 200 Td (LAYERSECRET) Tj ET EMC 20 20 90 90 re f"

		for (const [shared, own, marked] of [
			[true, true, true],
			[false, true, true],
			[true, true, false],
			// Not marked: MuPDF's redaction drops the resources such a form is drawn with.
			[false, false, false],
			[true, false, false]
		] as const) {
			const layers = layered()
			const { document, font, off } = layers
			const resources = own ? { Resources: { Font: { F1: font }, Properties: { Off: off } } } : {}
			const inner = form(document, hidden, resources)
			const objects = { XObject: { Fx: inner, Outer: form(document, "/Inner Do", { Resources: { XObject: { Inner: inner } } }) } }
			const first = addPage(layers, marked ? "/Fx Do" : "20 20 90 90 re f", objects)
			const second = addPage(layers, "20 20 90 90 re f", objects)

			if (shared) second.put("Resources", first.get("Resources"))
			if (marked) redactCorner(document, 0)

			expect(everything(sanitized(document))).not.toMatch(SECRETS)
		}
	})

	it("reads the layers of a form from what draws it, not from what lists it", () => {
		const layers = layered()
		const { document, off, on } = layers
		const objects = { XObject: { Fx: form(document, "/OC /Layer BDC 20 20 90 90 re f %SHOWN\nEMC") } }

		addPage(layers, "100 100 50 50 re f", { ...objects, Properties: { Layer: off } })
		addPage(layers, "/Fx Do", { ...objects, Properties: { Layer: on } })

		expect(everything(sanitized(document))).toContain("SHOWN")
	})

	it("removes patterns and shadings only hidden content paints with", () => {
		for (const marked of [false, true]) {
			for (const content of [
				"q /OC /Off BDC /Pattern cs /P1 scn 0 0 90 90 re f /Mesh sh EMC Q 0 g 100 100 50 50 re f",
				// Selected outside the section, or left selected by it.
				"/Pattern cs /P1 scn /OC /Off BDC 0 0 90 90 re f /Mesh sh EMC 0 g 100 100 50 50 re f",
				"/OC /Off BDC /Pattern CS /P1 SCN 0 0 90 90 re S /Mesh sh EMC 100 100 50 50 re f",
				"/Fx Do 100 100 50 50 re f"
			]) {
				const layers = layered()
				const { document, font } = layers
				const secret = image(document, "IMAGESECRET")
				const objects = {
					XObject: { Im: secret, Fx: form(document, "/OC /Off BDC /Pattern cs /P1 scn 0 0 90 90 re f /Mesh sh EMC") },
					Pattern: {
						P1: tile(document, "BT /F1 9 Tf (PATTERNSECRET) Tj ET 30 0 0 30 0 0 cm /Im Do", {
							Font: { F1: font },
							XObject: { Im: secret }
						})
					},
					Shading: {
						Mesh: document.addStream("MESHSECRET", {
							ShadingType: 4,
							ColorSpace: "DeviceGray",
							BitsPerCoordinate: 8,
							BitsPerComponent: 8,
							BitsPerFlag: 8,
							Decode: [0, 1, 0, 1, 0, 1]
						})
					}
				}

				addPage(layers, content, objects)

				if (marked) redactCorner(document, 0)

				const out = sanitized(document)

				expect(everything(out)).not.toMatch(SECRETS)
				expect(contentOf(out)).not.toContain("/P1")
			}
		}
	})

	it("keeps a pattern visible content paints with too", () => {
		const layers = layered()
		const { document } = layers
		const select = "/Pattern cs /P1 scn"

		// The second page paints with it only through a form that takes over the colour.
		addPage(layers, `/OC /Off BDC ${select} 0 0 90 90 re f EMC 100 100 90 90 re f`, {
			Pattern: { P1: tile(document, "0 0 20 20 re f %FIRSTTILE") }
		})
		addPage(layers, `/OC /Off BDC ${select} 0 0 90 90 re f EMC /Fx Do`, {
			Pattern: { P1: tile(document, "0 0 20 20 re f %SECONDTILE") },
			XObject: { Fx: form(document, "100 100 90 90 re f") }
		})

		const out = everything(sanitized(document))

		expect(out).toContain("FIRSTTILE")
		expect(out).toContain("SECONDTILE")
	})

	it("removes hidden content of soft masks and Type 3 glyphs", () => {
		const layers = layered()
		const { document, off } = layers
		const hidden = "/OC /Off BDC (SECRET) Tj EMC"

		addPage(layers, "BT /T3 1 Tf 200 200 Td (a) Tj ET /G1 gs 20 20 50 50 re f", {
			ExtGState: {
				G1: {
					SMask: {
						S: "Luminosity",
						G: form(document, `1 g 0 0 300 300 re f ${hidden}`, {
							Group: { S: "Transparency", CS: "DeviceGray" },
							Resources: { Properties: { Off: off } }
						})
					}
				}
			},
			Font: {
				T3: document.addObject({
					Type: "Font",
					Subtype: "Type3",
					FontBBox: [0, 0, 40, 40],
					FontMatrix: [1, 0, 0, 1, 0, 0],
					FirstChar: 97,
					LastChar: 97,
					Widths: [40],
					Encoding: { Type: "Encoding", Differences: [97, "a"] },
					CharProcs: { a: document.addStream(`40 0 d0 0 0 40 40 re f ${hidden}`, {}) }
				})
			}
		})

		expect(everything(sanitized(document))).not.toMatch(SECRETS)
	})

	it("empties a hidden object the structure tree still refers to, and a hidden appearance", () => {
		const layers = layered()
		const { document, off, font } = layers
		const resources = { Font: { F1: font } }
		const direct = form(document, "BT /F1 9 Tf (FORMSECRET) Tj ET", { OC: off, StructParent: 0, Resources: resources })
		const section = form(document, "BT /F1 9 Tf (SECTIONSECRET) Tj ET", { Resources: resources })
		const page = addPage(layers, "/Fx Do /OC /Off BDC /Fy Do EMC 100 100 50 50 re f", { XObject: { Fx: direct, Fy: section } })
		const element = document.addObject({
			Type: "StructElem",
			S: "Figure",
			Alt: document.newString("ALTSECRET"),
			K: [
				{ Type: "OBJR", Obj: direct },
				{ Type: "MCR", Stm: section, MCID: 0 }
			]
		})

		document
			.getTrailer()
			.get("Root")
			.put("StructTreeRoot", { Type: "StructTreeRoot", K: element, ParentTree: { Nums: [0, element] } })
		page.put("Annots", [
			document.addObject({
				Type: "Annot",
				Subtype: "Stamp",
				Rect: [200, 200, 280, 280],
				F: 4,
				AP: { N: form(document, "0 0 300 300 re f BT /F1 9 Tf (STAMPSECRET) Tj ET", { OC: off, Resources: resources }) }
			})
		])

		// Not compared as drawn: MuPDF ignores the layer of an appearance stream.
		sanitizeForRedaction(document)

		const out = saved(document)

		expect(everything(out)).not.toMatch(SECRETS)
		expect(out.loadPage(0).getAnnotations()).toHaveLength(1)
	})

	it("empties the annotations and links it removes", () => {
		const layers = layered()
		const { document, off } = layers
		const page = addPage(layers, "100 100 50 50 re f")
		const string = (text: string): PdfObject => document.newString(text)
		const annotation = (entries: Record<string, unknown>): PdfObject =>
			document.addObject({ Type: "Annot", Rect: [200, 200, 220, 220], ...entries })
		const hidden = annotation({ Subtype: "Text", OC: off, Contents: string("NOTESECRET") })
		const removed = [
			hidden,
			annotation({ Subtype: "Link", OC: off, Dest: [page, "Fit"], Contents: string("INNERLINKSECRET") }),
			annotation({ Subtype: "Link", OC: off, A: { S: "URI", URI: string("https://example.com/HIDDENSECRET") } }),
			annotation({ Subtype: "Popup", OC: off, Contents: string("POPUPSECRET") }),
			annotation({ Subtype: "FileAttachment", Contents: string("FILESECRET") }),
			annotation({ Subtype: "Link", Contents: string("LINKSECRET"), A: { S: "URI", URI: string("https://example.com/URISECRET") } })
		]
		const kept = annotation({ Subtype: "Link", Dest: [page, "Fit"], Contents: string("KEPTLINK") })

		page.put("Annots", [...removed, kept])
		document
			.getTrailer()
			.get("Root")
			.put("StructTreeRoot", {
				Type: "StructTreeRoot",
				K: document.addObject({ Type: "StructElem", S: "Annot", K: removed.map(Obj => ({ Type: "OBJR", Obj })) })
			})
		sanitizeForRedaction(document)

		const out = saved(document)

		expect(everything(out)).not.toMatch(SECRETS)
		expect(everything(out)).toContain("KEPTLINK")
		expect(out.findPage(0).get("Annots").length).toBe(1)
	})

	it("removes a hidden form field with its value, and only its hidden widgets where others show", () => {
		const layers = layered()
		const { document, off } = layers
		const page = addPage(layers, "100 100 50 50 re f")
		const string = (text: string): PdfObject => document.newString(text)
		const widget = (entries: Record<string, unknown>): PdfObject =>
			document.addObject({ Type: "Annot", Subtype: "Widget", Rect: [200, 200, 220, 220], F: 4, ...entries })
		const field = (name: string, value: string, kids: PdfObject[]): PdfObject => {
			const object = document.addObject({ FT: "Tx", T: string(name), V: string(value), Kids: kids })

			for (const kid of kids) kid.put("Parent", object)

			return object
		}
		const merged = widget({ FT: "Tx", T: string("merged"), V: string("MERGEDSECRET"), OC: off })
		const kids = [widget({ OC: off, MK: { CA: string("CAPTIONSECRET") } }), widget({ OC: off }), widget({})]
		const fields = [merged, field("hidden", "FIELDSECRET", kids.slice(0, 1)), field("shared", "SHAREDVALUE", kids.slice(1))]
		const root = document.getTrailer().get("Root")

		page.put("Annots", [merged, ...kids])
		root.put("AcroForm", { Fields: fields, CO: fields })
		// Something that still refers to all of them.
		root.put("StructTreeRoot", { Type: "StructTreeRoot", K: [...fields, ...kids].map(Obj => ({ Type: "OBJR", Obj })) })

		const out = sanitized(document)
		const form = out.getTrailer().get("Root", "AcroForm")

		expect(everything(out)).not.toMatch(SECRETS)
		expect(form.get("Fields").length).toBe(1)
		expect(form.get("CO").length).toBe(1)
		expect(form.get("Fields", 0, "V").asString()).toBe("SHAREDVALUE")
		expect(form.get("Fields", 0, "Kids").length).toBe(1)
		expect(out.loadPage(0).getWidgets()).toHaveLength(1)
	})

	it("leaves a document without hidden content as it is", () => {
		const layers = layered()
		const objects = { XObject: { Listed: image(layers.document, "LISTEDIMAGE") } }
		const content = "/OC /On BDC 100 100 50 50 re f EMC"

		addPage(layers, content, objects)

		const out = sanitized(layers.document)

		expect(contentOf(out)).toBe(content)
		expect(everything(out)).toContain("LISTEDIMAGE")
	})
})
