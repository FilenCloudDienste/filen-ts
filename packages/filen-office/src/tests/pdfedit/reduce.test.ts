import { afterEach, describe, expect, it, vi } from "vitest"
import * as mupdf from "mupdf"
import { PDF_DESKTOP_MEMORY, PDF_MOBILE_MEMORY } from "../../core/pdfedit/budget"
import { pageImageScale, PDF_PAGE_IMAGE_BYTES_PER_PIXEL } from "../../core/pdfedit/pageImage"
import { PDF_REDUCE_THRESHOLD, reducedImageSize } from "../../core/pdfedit/reduce"
import { extractDocument } from "../../dom/pdfedit/pages/extract"
import { reduceImages } from "../../dom/pdfedit/pages/reduce"
import { budget } from "../timing"
import { startEngine, stopEngines, upload, verifier } from "./harness"
import { makeOrganisedPdf } from "./pageFixtures"

// Smaller copies (images downsampled, streams compressed) and pages drawn as image files, on MuPDF documents and
// through a real engine.

afterEach(stopEngines)

const TIMEOUT = budget(60_000)

// A photograph-like RGB picture: red rising left to right, blue top to bottom, with grain (lossless compression
// gains little on it).
function rgbPixels(width: number, height: number): Uint8Array {
	const out = new Uint8Array(width * height * 3)
	let seed = 1

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const at = (y * width + x) * 3

			seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff

			const grain = (seed >> 16) % 7

			out[at] = Math.floor((x / width) * 240) + grain
			out[at + 1] = 80 + grain
			out[at + 2] = Math.floor((y / height) * 240) + grain
		}
	}

	return out
}

function rawImage(doc: mupdf.PDFDocument, width: number, height: number, extra: Record<string, unknown> = {}): mupdf.PDFObject {
	const components = extra["ColorSpace"] === "DeviceCMYK" ? 4 : extra["ColorSpace"] === "DeviceGray" ? 1 : 3
	const pixels = components === 3 ? rgbPixels(width, height) : new Uint8Array(width * height * components).fill(90)

	return doc.addRawStream(pixels, {
		Type: "XObject",
		Subtype: "Image",
		Width: width,
		Height: height,
		ColorSpace: "DeviceRGB",
		BitsPerComponent: 8,
		...extra
	})
}

interface Fixture {
	readonly bytes: Uint8Array
}

// One 200 × 100 pt page drawing: a large RGB picture (Im0), a small one (Im1), a large CMYK one (Im2), an image mask
// (Im3), a large picture with a soft mask (Im4), a large picture inside a Form XObject (Fm0); and a large picture no page
// draws (only in the catalog).
function makeImagesPdf(): Fixture {
	const doc = new mupdf.PDFDocument()
	const large = rawImage(doc, 1200, 600)
	const small = rawImage(doc, 100, 50)
	const cmyk = rawImage(doc, 1200, 600, { ColorSpace: "DeviceCMYK" })
	const mask = doc.addRawStream(new Uint8Array(150 * 600).fill(0xaa), {
		Type: "XObject",
		Subtype: "Image",
		Width: 1200,
		Height: 600,
		ImageMask: true,
		BitsPerComponent: 1
	})
	const softMask = rawImage(doc, 1200, 600, { ColorSpace: "DeviceGray" })
	const masked = rawImage(doc, 1200, 600, { SMask: softMask })
	const inner = rawImage(doc, 1200, 600)
	const form = doc.addStream("q 200 0 0 100 0 0 cm /Im5 Do Q", {
		Type: "XObject",
		Subtype: "Form",
		BBox: [0, 0, 200, 100],
		Resources: { XObject: { Im5: inner } }
	})
	const orphan = rawImage(doc, 1200, 600)
	const resources = doc.addObject({ XObject: { Im0: large, Im1: small, Im2: cmyk, Im3: mask, Im4: masked, Fm0: form } })
	const page = doc.addPage(
		[0, 0, 200, 100],
		0,
		resources,
		"q 200 0 0 100 0 0 cm /Im0 Do Q q 20 0 0 10 0 0 cm /Im1 Do Q q 20 0 0 10 0 0 cm /Im2 Do Q 0 g q 20 0 0 10 0 0 cm /Im3 Do Q q 20 0 0 10 0 0 cm /Im4 Do Q /Fm0 Do"
	)

	doc.insertPage(-1, page)
	doc.getTrailer().get("Root").put("Orphan", orphan)

	const bytes = doc.saveToBuffer("compress").asUint8Array().slice()

	doc.destroy()

	return { bytes }
}

function open(bytes: Uint8Array): mupdf.PDFDocument {
	const doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

	if (doc === null) throw new Error("not a PDF")

	return doc
}

function xobject(doc: mupdf.PDFDocument, name: string): mupdf.PDFObject {
	return doc.findPage(0).get("Resources").get("XObject").get(name).resolve()
}

describe("reducedImageSize", () => {
	it("bounds an image by its page at the level's resolution, past the threshold only", () => {
		// A Letter page (792 pt) at 150 ppi: 1650 px on the longer side.
		expect(reducedImageSize(4000, 3000, 792, "balanced")).toEqual({ width: 1650, height: 1238 })
		expect(reducedImageSize(3000, 4000, 792, "small")).toEqual({ width: 792, height: 1056 })
		// Within the threshold of its target: kept.
		expect(reducedImageSize(Math.floor(1650 * PDF_REDUCE_THRESHOLD), 100, 792, "balanced")).toBeNull()
		expect(reducedImageSize(3300, 100, 792, "high")).toBeNull()
		expect(reducedImageSize(0, 100, 792, "balanced")).toBeNull()
		expect(reducedImageSize(4000, 3000, 0, "balanced")).toBeNull()
		// Never below one pixel.
		expect(reducedImageSize(100_000, 1, 72, "small")).toEqual({ width: 96, height: 1 })
	})
})

describe("pageImageScale", () => {
	it("draws at the resolution asked, lowered to the pixel budget", () => {
		expect(pageImageScale(612, 792, 144, 10_000_000)).toBe(2)
		// A poster (A0) at 300 ppi would hold 139 MP.
		const scale = pageImageScale(2384, 3370, 300, 20_000_000)

		expect(2384 * scale * 3370 * scale).toBeCloseTo(20_000_000, -3)
		expect(scale).toBeLessThan(300 / 72)
	})
})

describe("reduceImages", () => {
	it("downsamples the pictures pages draw and keeps what it must not touch", () => {
		const { bytes } = makeImagesPdf()
		const doc = open(bytes)
		const before = doc.loadPage(0).toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true)
		const smask = xobject(doc, "Im4").get("SMask").asIndirect()

		// Im0, Im4 (its soft mask kept) and the Form's Im5.
		expect(reduceImages(mupdf, doc, "balanced", Number.MAX_SAFE_INTEGER)).toBe(3)

		for (const name of ["Im0", "Im4"]) {
			const image = xobject(doc, name)

			expect(image.get("Width").asNumber()).toBe(417)
			expect(image.get("Height").asNumber()).toBe(208)
			expect(image.get("Filter").asName()).toBe("DCTDecode")
			expect(image.get("ColorSpace").asName()).toBe("DeviceRGB")
		}

		expect(xobject(doc, "Im4").get("SMask").asIndirect()).toBe(smask)
		expect(xobject(doc, "Fm0").get("Resources").get("XObject").get("Im5").resolve().get("Width").asNumber()).toBe(417)
		// Kept: the small picture, CMYK, the image mask, a picture no page draws.
		expect(xobject(doc, "Im1").get("Width").asNumber()).toBe(100)
		expect(xobject(doc, "Im2").get("Width").asNumber()).toBe(1200)
		expect(xobject(doc, "Im3").get("Width").asNumber()).toBe(1200)
		expect(doc.getTrailer().get("Root").get("Orphan").resolve().get("Width").asNumber()).toBe(1200)

		// The page looks the same: the picture's colours where nothing else is drawn.
		const reduced = open(doc.saveToBuffer("garbage=deduplicate,compress,compress-images,objstms").asUint8Array().slice())
		const after = reduced.loadPage(0).toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true)
		const sample = (pixmap: mupdf.Pixmap, x: number, y: number): number[] => {
			const at = (y * pixmap.getWidth() + x) * 3

			return [...pixmap.getPixels().slice(at, at + 3)]
		}

		for (const [x, y] of [
			[150, 30],
			[190, 90],
			[120, 70]
		] as const) {
			const was = sample(before, x, y)
			const now = sample(after, x, y)

			now.forEach((value, channel) => {
				expect(Math.abs(value - (was[channel] ?? 0))).toBeLessThanOrEqual(12)
			})
		}

		reduced.destroy()
		doc.destroy()
	})

	it("keeps an image whose soft mask has /Matte", () => {
		const doc = new mupdf.PDFDocument()
		const softMask = rawImage(doc, 1200, 600, { ColorSpace: "DeviceGray", Matte: [0, 0, 0] })
		const image = rawImage(doc, 1200, 600, { SMask: softMask })
		const page = doc.addPage([0, 0, 200, 100], 0, doc.addObject({ XObject: { Im0: image } }), "q 200 0 0 100 0 0 cm /Im0 Do Q")

		doc.insertPage(-1, page)

		expect(reduceImages(mupdf, doc, "small", Number.MAX_SAFE_INTEGER)).toBe(0)
		expect(xobject(doc, "Im0").get("Width").asNumber()).toBe(1200)
		doc.destroy()
	})

	it("bounds an image by the largest page when many pages share one large resource dictionary", () => {
		const doc = new mupdf.PDFDocument()
		const tiny = rawImage(doc, 1, 1)
		const entries: Record<string, unknown> = { Big: rawImage(doc, 1200, 600) }

		for (let index = 0; index < 1000; index++) entries[`T${String(index)}`] = tiny

		const resources = doc.addObject({ XObject: entries })

		// 1000 small pages, then one large: walked once per page, the dictionary's entries would pass the node cap
		// before the large page.
		for (let index = 0; index < 1000; index++)
			doc.insertPage(-1, doc.addPage([0, 0, 72, 36], 0, resources, "q 72 0 0 36 0 0 cm /Big Do Q"))

		doc.insertPage(-1, doc.addPage([0, 0, 200, 100], 0, resources, "q 200 0 0 100 0 0 cm /Big Do Q"))

		expect(reduceImages(mupdf, doc, "small", Number.MAX_SAFE_INTEGER)).toBe(1)
		expect(xobject(doc, "Big").get("Width").asNumber()).toBe(267)
		doc.destroy()
	})

	it("reduces nothing when the walk stops at the node cap before every page", () => {
		const make = (): mupdf.PDFDocument => {
			const doc = new mupdf.PDFDocument()
			const big = rawImage(doc, 1200, 600)
			const tiny = rawImage(doc, 1, 1)
			const resources = (): mupdf.PDFObject => {
				const entries: Record<string, unknown> = { Big: big }

				for (let index = 0; index < 10; index++) entries[`T${String(index)}`] = tiny

				return doc.addObject({ XObject: entries })
			}

			// A small page, then a large one drawing the same picture, each with its own resources.
			doc.insertPage(-1, doc.addPage([0, 0, 72, 36], 0, resources(), "q 72 0 0 36 0 0 cm /Big Do Q"))
			doc.insertPage(-1, doc.addPage([0, 0, 1200, 600], 0, resources(), "q 1200 0 0 600 0 0 cm /Big Do Q"))

			return doc
		}
		const capped = make()

		// The small page's 11 entries fit, the large page's do not: the picture is not sized for the small page alone.
		expect(reduceImages(mupdf, capped, "small", Number.MAX_SAFE_INTEGER, 15)).toBe(0)
		expect(xobject(capped, "Big").get("Width").asNumber()).toBe(1200)
		capped.destroy()

		const whole = make()

		// Bounded by the large page (1200 pt at 96 ppi): kept.
		expect(reduceImages(mupdf, whole, "small", Number.MAX_SAFE_INTEGER)).toBe(0)
		whole.destroy()

		const small = make()

		small.deletePage(1)
		expect(reduceImages(mupdf, small, "small", Number.MAX_SAFE_INTEGER)).toBe(1)
		small.destroy()
	})

	it("keeps an image that does not load, and reduces the others", () => {
		const broken: readonly (readonly [string, Record<string, unknown>])[] = [
			["an unknown colour space", { ColorSpace: "NoSuchSpace" }],
			["an unreadable JPEG 2000 header", { Filter: "JPXDecode" }]
		]

		for (const [name, extra] of broken) {
			const doc = new mupdf.PDFDocument()
			const softMask = rawImage(doc, 1200, 600, { ColorSpace: "DeviceGray" })
			const bad = rawImage(doc, 1200, 600, { SMask: softMask, ...extra })
			const good = rawImage(doc, 1200, 600)
			const page = doc.addPage(
				[0, 0, 200, 100],
				0,
				doc.addObject({ XObject: { Bad: bad, Good: good } }),
				"q 200 0 0 100 0 0 cm /Bad Do /Good Do Q"
			)

			doc.insertPage(-1, page)

			const entries = (): string[] => {
				const out: string[] = []

				xobject(doc, "Bad").forEach((value, key) => out.push(`${key} ${value.toString()}`))

				return out.sort()
			}
			const before = entries()
			const stream = bad.readRawStream().asUint8Array().slice()

			expect([name, reduceImages(mupdf, doc, "small", Number.MAX_SAFE_INTEGER)]).toEqual([name, 1])
			expect(xobject(doc, "Good").get("Filter").asName()).toBe("DCTDecode")
			expect(entries()).toEqual(before)
			expect(Buffer.compare(bad.readRawStream().asUint8Array(), stream)).toBe(0)
			doc.destroy()
		}
	})

	it("passes on a failed read and a broken heap instead of keeping the image", () => {
		for (const error of ["TRYLATER", "ABORT"]) {
			const doc = open(makeImagesPdf().bytes)

			// MuPDF throws both as bare strings.
			vi.spyOn(doc, "loadImage").mockImplementation(() => {
				throw error as unknown as Error
			})
			expect(() => reduceImages(mupdf, doc, "small", Number.MAX_SAFE_INTEGER)).toThrow(error)
			doc.destroy()
		}
	})

	it("keeps images whose decoding would pass the memory budget", () => {
		const doc = open(makeImagesPdf().bytes)

		expect(reduceImages(mupdf, doc, "small", 1200 * 600 - 1)).toBe(0)
		expect(xobject(doc, "Im0").get("Width").asNumber()).toBe(1200)
		doc.destroy()
	})
})

describe("extractDocument", () => {
	// Two pages, the first drawing a hidden optional content group, with document information, XMP metadata, page
	// labels, viewer settings and an open action going to the second page.
	function makeDocumentPdf(): mupdf.PDFDocument {
		const doc = new mupdf.PDFDocument()
		const hidden = doc.addObject({ Type: "OCG", Name: doc.newString("Draft") })

		doc.insertPage(
			-1,
			doc.addPage([0, 0, 200, 100], 0, doc.addObject({ Properties: { OC1: hidden } }), "/OC /OC1 BDC 0 0 200 100 re f EMC")
		)
		doc.insertPage(-1, doc.addPage([0, 0, 200, 100], 0, doc.addObject({}), ""))

		const root = doc.getTrailer().get("Root")

		root.put("OCProperties", doc.newDictionary())
		root.get("OCProperties").put("OCGs", doc.newArray())
		root.get("OCProperties").get("OCGs").push(hidden)
		root.get("OCProperties").put("D", doc.newDictionary())
		root.get("OCProperties").get("D").put("OFF", doc.newArray())
		root.get("OCProperties").get("D").get("OFF").push(hidden)
		root.put("Metadata", doc.addStream("<x:xmpmeta xmlns:x='adobe:ns:meta/'/>", { Type: "Metadata", Subtype: "XML" }))
		root.put("PageLabels", doc.newDictionary())
		root.get("PageLabels").put("Nums", doc.newArray())
		root.get("PageLabels").get("Nums").push(0)
		root.get("PageLabels").get("Nums").push(doc.newDictionary())
		root.get("PageLabels").get("Nums").get(1).put("S", doc.newName("r"))
		root.put("ViewerPreferences", doc.newDictionary())
		root.get("ViewerPreferences").put("DisplayDocTitle", true)
		root.put("PageMode", doc.newName("UseOutlines"))

		const open = doc.newArray()

		open.push(doc.findPage(1))
		open.push(doc.newName("Fit"))
		root.put("OpenAction", open)

		const info = doc.addObject(doc.newDictionary())

		info.put("Title", doc.newString("Quarterly report"))
		doc.getTrailer().put("Info", info)

		return doc
	}

	it("carries optional content, metadata, page labels, viewer settings and the open action", () => {
		const source = makeDocumentPdf()
		const { document } = extractDocument(mupdf, source, [0, 1])
		const root = document.getTrailer().get("Root")
		const drawn = document.findPage(0).get("Resources").get("Properties").get("OC1")

		// The hidden group is the one the page draws, still off.
		expect(root.get("OCProperties").get("D").get("OFF").get(0).asIndirect()).toBe(drawn.asIndirect())
		expect(root.get("OCProperties").get("OCGs").get(0).asIndirect()).toBe(drawn.asIndirect())
		expect(root.get("Metadata").resolve().get("Subtype").asName()).toBe("XML")
		expect(document.loadPage(1).getLabel()).toBe("ii")
		expect(root.get("ViewerPreferences").get("DisplayDocTitle").asBoolean()).toBe(true)
		expect(root.get("PageMode").asName()).toBe("UseOutlines")
		expect(root.get("OpenAction").get(0).asIndirect()).toBe(document.findPage(1).asIndirect())
		expect(document.getTrailer().get("Info").get("Title").asString()).toBe("Quarterly report")

		// The hidden content stays hidden: the page draws white.
		const pixmap = document.loadPage(0).toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true)

		expect([...pixmap.getPixels().slice(0, 3)]).toEqual([255, 255, 255])
		document.destroy()
		source.destroy()
	})

	it("drops page labels and an open action to a page left behind from a selection", () => {
		const source = makeDocumentPdf()
		const first = extractDocument(mupdf, source, [0]).document
		const firstRoot = first.getTrailer().get("Root")

		expect(firstRoot.get("PageLabels").isNull()).toBe(true)
		expect(firstRoot.get("OpenAction").isNull()).toBe(true)
		expect(firstRoot.get("OCProperties").isDictionary()).toBe(true)
		first.destroy()

		const second = extractDocument(mupdf, source, [1]).document

		expect(second.getTrailer().get("Root").get("OpenAction").get(0).asIndirect()).toBe(second.findPage(0).asIndirect())
		second.destroy()
		source.destroy()
	})

	it("does not carry an entry that reaches a page", () => {
		const source = makeDocumentPdf()

		source.getTrailer().get("Root").get("ViewerPreferences").put("Stray", source.findPage(1))

		const { document } = extractDocument(mupdf, source, [0])

		expect(document.getTrailer().get("Root").get("ViewerPreferences").isNull()).toBe(true)
		expect(document.countPages()).toBe(1)
		document.destroy()
		source.destroy()
	})

	it("drops metadata and information keys that claim a conformance level the copy may not meet", () => {
		const claims = [
			"<x:xmpmeta xmlns:x='adobe:ns:meta/'><rdf:Description xmlns:pdfaid='http://www.aiim.org/pdfa/ns/id/' pdfaid:part='1' pdfaid:conformance='B'/></x:xmpmeta>",
			"<x:xmpmeta xmlns:x='adobe:ns:meta/'><rdf:Description xmlns:pdfuaid='http://www.aiim.org/pdfua/ns/id/'><pdfuaid:part>1</pdfuaid:part></rdf:Description></x:xmpmeta>"
		]

		for (const xmp of claims) {
			const source = makeDocumentPdf()
			const root = source.getTrailer().get("Root")

			root.put("Metadata", source.addStream(xmp, { Type: "Metadata", Subtype: "XML" }))
			source.getTrailer().get("Info").put("GTS_PDFXVersion", source.newString("PDF/X-1:2001"))

			const { document } = extractDocument(mupdf, source, [0, 1])

			expect(document.getTrailer().get("Root").get("Metadata").isNull()).toBe(true)
			expect(document.getTrailer().get("Info").get("GTS_PDFXVersion").isNull()).toBe(true)
			expect(document.getTrailer().get("Info").get("Title").asString()).toBe("Quarterly report")
			document.destroy()
			source.destroy()
		}

		// A UTF-16 packet is read too.
		const source = makeDocumentPdf()
		const utf16 = new Uint8Array([
			0xfe,
			0xff,
			...[..."xmlns:pdfaid='http://www.aiim.org/pdfa/ns/id/'"].flatMap(char => [0, char.charCodeAt(0)])
		])

		source
			.getTrailer()
			.get("Root")
			.put("Metadata", source.addStream(utf16, { Type: "Metadata", Subtype: "XML" }))

		const { document } = extractDocument(mupdf, source, [0])

		expect(document.getTrailer().get("Root").get("Metadata").isNull()).toBe(true)
		document.destroy()
		source.destroy()
	})

	it("does not carry an open action that runs a script", () => {
		const source = makeDocumentPdf()
		const action = source.newDictionary()

		action.put("S", source.newName("JavaScript"))
		action.put("JS", source.newString("init()"))
		source.getTrailer().get("Root").put("OpenAction", action)

		const { document } = extractDocument(mupdf, source, [0, 1])

		expect(document.getTrailer().get("Root").get("OpenAction").isNull()).toBe(true)
		document.destroy()
		source.destroy()
	})
})

describe("engine", () => {
	it(
		"makes a smaller copy of the whole document, held like a save's output",
		async () => {
			const { bytes } = makeImagesPdf()
			const engine = startEngine(bytes)

			await engine.open()

			const plain = await engine.client.call("extractBegin", {
				pages: [0],
				protect: true,
				inputBytes: bytes.length,
				memory: PDF_DESKTOP_MEMORY
			})

			if (plain.status !== "written") throw new Error("refused")

			expect(plain.reducedImages).toBe(0)
			await engine.client.call("saveEnd", { outcome: "failed", next: "continue" })

			const reduced = await engine.client.call("extractBegin", {
				pages: [0],
				protect: true,
				inputBytes: bytes.length,
				memory: PDF_DESKTOP_MEMORY,
				reduce: "small"
			})

			if (reduced.status !== "written") throw new Error("refused")

			expect(reduced).toMatchObject({ pageCount: 1, encryption: "None", reducedImages: 3 })
			expect(reduced.size).toBeLessThan(plain.size / 2)

			const verifying = await verifier(engine.client, reduced.size)

			expect(await verifying.call("checkSaved", { pageCount: 1, versions: 1, encryption: "None" })).toEqual({ ok: true })
			verifying.terminate()

			const { uploaded, bytes: written } = await upload(engine.client)

			expect(uploaded).toBe(true)
			await engine.client.call("saveEnd", { outcome: "copied", next: "continue" })
			expect(written.length).toBe(reduced.size)
			expect(xobject(open(written), "Im0").get("Width").asNumber()).toBe(267)

			// An unknown level is refused.
			await expect(
				engine.client.call("extractBegin", {
					pages: [0],
					protect: true,
					inputBytes: bytes.length,
					memory: PDF_DESKTOP_MEMORY,
					// @ts-expect-error: not a level
					reduce: "tiny"
				})
			).rejects.toMatchObject({ failure: "badRequest" })
		},
		TIMEOUT
	)

	it(
		"draws a page as a PNG or JPEG file at the resolution asked",
		async () => {
			const { bytes } = makeImagesPdf()
			const engine = startEngine(bytes)

			await engine.open()

			const png = await engine.client.call("pageImage", { page: 0, format: "png", dpi: 144, memory: PDF_DESKTOP_MEMORY })

			expect(png).toMatchObject({ width: 400, height: 200, dpi: 144 })
			expect([...png.bytes.slice(1, 4)]).toEqual([0x50, 0x4e, 0x47])

			const jpeg = await engine.client.call("pageImage", { page: 0, format: "jpeg", dpi: 72, memory: PDF_DESKTOP_MEMORY })

			expect(jpeg).toMatchObject({ width: 200, height: 100, dpi: 72 })
			expect([...jpeg.bytes.slice(0, 2)]).toEqual([0xff, 0xd8])

			const decoded = new mupdf.Image(jpeg.bytes)

			expect([decoded.getWidth(), decoded.getHeight()]).toEqual([200, 100])

			// A budget too small for the resolution lowers it.
			const tight = { ...PDF_MOBILE_MEMORY, heapBudget: 200 * 100 * PDF_PAGE_IMAGE_BYTES_PER_PIXEL }
			const lowered = await engine.client.call("pageImage", { page: 0, format: "png", dpi: 300, memory: tight })

			expect(lowered).toMatchObject({ width: 200, height: 100, dpi: 72 })

			for (const args of [
				{ page: 1, format: "png", dpi: 72 },
				{ page: 0, format: "gif", dpi: 72 },
				{ page: 0, format: "png", dpi: 10_000 }
			] as const) {
				await expect(
					// @ts-expect-error: refused arguments
					engine.client.call("pageImage", { ...args, memory: PDF_DESKTOP_MEMORY })
				).rejects.toMatchObject({ failure: "badRequest" })
			}
		},
		TIMEOUT
	)

	it(
		"fills pending redaction marks in page images and keeps them in the document",
		async () => {
			const source = new mupdf.PDFDocument()

			source.insertPage(-1, source.addPage([0, 0, 200, 100], 0, source.newDictionary(), "0 0 1 rg 0 0 200 100 re f"))
			// A visible box off the origin: the marks are placed in it, not in the media box.
			source.findPage(0).put("CropBox", [20, 10, 200, 100])

			const bytes = source.saveToBuffer("compress").asUint8Array().slice()

			source.destroy()

			const engine = startEngine(bytes)

			await engine.open()
			await engine.client.call("dispatch", { command: "redact.markArea", args: { page: 0, rect: [10, 10, 60, 30] } })
			await engine.client.call("dispatch", {
				command: "redact.markText",
				args: { page: 0, quads: [[100, 50, 160, 50, 100, 70, 160, 70]] }
			})

			const marks = await engine.client.call("redactMarks", {})
			const image = await engine.client.call("pageImage", { page: 0, format: "png", dpi: 144, memory: PDF_DESKTOP_MEMORY })
			const pixmap = new mupdf.Image(image.bytes).toPixmap()
			const colour = (x: number, y: number): number[] => {
				const at = y * 2 * pixmap.getStride() + (x * 2 * pixmap.getStride()) / pixmap.getWidth()

				return [...pixmap.getPixels().slice(at, at + 3)]
			}

			expect(marks).toHaveLength(2)
			expect(image).toMatchObject({ width: 360, height: 180 })
			expect([colour(12, 12), colour(35, 20), colour(58, 28)]).toEqual(Array.from({ length: 3 }, () => [0, 0, 0]))
			expect([colour(102, 52), colour(130, 60), colour(158, 68)]).toEqual(Array.from({ length: 3 }, () => [0, 0, 0]))
			expect([colour(5, 5), colour(80, 40), colour(170, 80)]).toEqual(Array.from({ length: 3 }, () => [0, 0, 255]))
			expect(await engine.client.call("redactMarks", {})).toEqual(marks)
		},
		TIMEOUT
	)

	it(
		"draws pages as images only with owner access",
		async () => {
			const bytes = makeOrganisedPdf({ userPassword: "user", permissions: -3904 })
			const restricted = startEngine(bytes)

			await restricted.open("user")
			await expect(
				restricted.client.call("pageImage", { page: 0, format: "png", dpi: 72, memory: PDF_DESKTOP_MEMORY })
			).rejects.toMatchObject({ failure: "notAllowed" })

			const owner = startEngine(bytes)

			await owner.open("owner-user")
			await expect(
				owner.client.call("pageImage", { page: 0, format: "png", dpi: 72, memory: PDF_DESKTOP_MEMORY })
			).resolves.toMatchObject({
				dpi: 72
			})
		},
		TIMEOUT
	)
})
