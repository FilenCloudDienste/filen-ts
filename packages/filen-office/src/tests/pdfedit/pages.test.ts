import { crc32 } from "node:zlib"
import { describe, expect, it, vi } from "vitest"
import * as mupdf from "mupdf"
import {
	deletePages,
	duplicatePages,
	extractDocument,
	extractSaveOptions,
	insertBlankPages,
	insertImagePage,
	insertPagesFrom,
	isTaggedPdf,
	PageOpError,
	reorderPages,
	rotatePages,
	topLevelBookmarkPages,
	type PageOpResult
} from "../../dom/pdfedit/pages"
import { appendPageContent, destPageNum, freeXObjectName, namedDests, pageIndexByNum, targetDest } from "../../dom/pdfedit/pages/objects"
import { moveBeforeOrder } from "../../core/pdfedit/pageOrder"
import { setAnnotationStyle, setAnnotationText } from "../../dom/pdfedit/annotations"
import { collectFields } from "../../dom/pdfedit/fields"
import { deleteFormField } from "../../dom/pdfedit/formDesign"
import { readPageFields, setFieldValue } from "../../dom/pdfedit/fillSign/fields"
import { hasFormScripts } from "../../dom/pdfedit/fillSign/forms"
import { recalculateForm } from "../../dom/pdfedit/fillSign/formScripts"
import { openPdf } from "../docxPdfFixtures"
import { makeOrganisedPdf, makeOtherPdf } from "./pageFixtures"
import { pdfjsTexts } from "./pdfjsFixtures"

// Page organisation on a live journaled MuPDF document: every operation, its undo, and the saved file reopened in
// MuPDF and pdf.js.

function open(bytes: Uint8Array, password?: string): mupdf.PDFDocument {
	const doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

	if (doc === null) throw new Error("not a PDF")
	if (password !== undefined) doc.authenticatePassword(password)

	doc.enableJournal()

	return doc
}

function op<T>(doc: mupdf.PDFDocument, label: string, run: () => T): T {
	doc.beginOperation(label)

	try {
		const result = run()

		doc.endOperation()

		return result
	} catch (error) {
		doc.abandonOperation()
		throw error
	}
}

const UNENCRYPTED = { garbage: "compact", compress: "yes", objstms: "yes", encrypt: "none" }

function save(
	doc: mupdf.PDFDocument,
	options: string | Readonly<Record<string, string | number>> = "garbage=compact,compress"
): Uint8Array {
	return doc.saveToBuffer(options).asUint8Array().slice()
}

function texts(doc: mupdf.Document): string[] {
	return Array.from({ length: doc.countPages() }, (_, index) => {
		const text = doc.loadPage(index).toStructuredText("").asText().trim()

		return text.split("\n")[0] ?? ""
	})
}

function labels(doc: mupdf.Document): string[] {
	return Array.from({ length: doc.countPages() }, (_, index) => doc.loadPage(index).getLabel())
}

function root(doc: mupdf.PDFDocument): mupdf.PDFObject {
	return doc.getTrailer().get("Root")
}

// Fully qualified field names of the form, depth first.
function fieldNames(doc: mupdf.PDFDocument): string[] {
	const out: string[] = []
	const walk = (field: mupdf.PDFObject, prefix: string): void => {
		const name = field.get("T")
		const full = name.isNull() ? prefix : prefix === "" ? name.asString() : `${prefix}.${name.asString()}`
		const kids = field.get("Kids")
		let terminal = true

		if (!kids.isNull()) {
			kids.forEach(kid => {
				if (!kid.get("T").isNull()) {
					terminal = false
					walk(kid, full)
				}
			})
		}

		if (terminal) out.push(full)
	}
	const fields = root(doc).get("AcroForm")

	if (fields.isNull()) return out

	fields.get("Fields").forEach(field => {
		walk(field, "")
	})

	return out
}

function outlineTitles(doc: mupdf.Document): string[] {
	const out: string[] = []
	const walk = (items: readonly { title?: string | undefined; page?: number; down?: unknown[] }[], depth: number): void => {
		for (const item of items) {
			out.push(`${"-".repeat(depth)}${item.title ?? ""}@${item.page === undefined ? "none" : String(item.page + 1)}`)

			if (Array.isArray(item.down)) walk(item.down as typeof items, depth + 1)
		}
	}

	walk(doc.loadOutline() ?? [], 0)

	return out
}

// Page number (1-based) or URI of each link annotation. Named destinations are resolved through both the /Dests
// dictionary and the /Names tree (MuPDF's resolveLink misses names-tree strings in GoTo actions).
function linkTargets(doc: mupdf.PDFDocument, page: number): (number | string)[] {
	const named = namedDests(doc)
	const pages = pageIndexByNum(doc)
	const out: (number | string)[] = []

	doc.findPage(page)
		.get("Annots")
		.forEach(annot => {
			if (annot.get("Subtype").asName() !== "Link") return

			const uri = annot.get("A").isNull() ? null : annot.get("A").get("URI")

			if (uri !== null && !uri.isNull()) {
				out.push(uri.asString())

				return
			}

			const target = targetDest(annot)
			const num = target === null ? null : destPageNum(target, named)

			out.push(num === null ? -1 : (pages.get(num) ?? -2) + 1)
		})

	return out
}

// Raw bytes with no object streams and no compression, to look for what the file must not contain.
function rawText(doc: mupdf.PDFDocument): string {
	return new TextDecoder("latin1").decode(save(doc, "garbage=compact,decompress"))
}

function expectFrom(result: PageOpResult, from: number[]): void {
	expect([...result.from]).toEqual(from)
}

describe("reorder", () => {
	it("moves pages with their links, outline, fields and tags; labels stay with positions; undo restores", async () => {
		const doc = open(makeOrganisedPdf())
		const order = moveBeforeOrder(6, [4, 5], 1)

		expect(order).toEqual([0, 4, 5, 1, 2, 3])

		const result = op(doc, "Move pages", () => reorderPages(doc, order))

		expectFrom(result, order)
		expect(result.tagged).toBe(true)
		expect(texts(doc)).toEqual(["Page 1", "Page 5", "Page 6", "Page 2", "Page 3", "Page 4"])
		expect(labels(doc)).toEqual(["i", "ii", "1", "2", "3", "4"])
		// Page 1's links still go to "Page 3", "Page 4", "Page 5", now at positions 5, 6, 2.
		expect(linkTargets(doc, 0)).toEqual([5, 6, 2, "https://example.com/"])
		expect(outlineTitles(doc)).toEqual([
			"Chapter 1@1",
			"Chapter 2@4",
			"-Section 2.1@5",
			"Chapter 3@5",
			"Chapter 4@6",
			"Chapter 5@2",
			"Chapter 6@3"
		])
		expect(fieldNames(doc)).toEqual(["name", "city", "choice", "approval"])
		expect(isTaggedPdf(doc)).toBe(true)

		// (Undo first: MuPDF's journal no longer reverts operations made before a save.)
		doc.undo()
		expect(texts(doc)).toEqual(["Page 1", "Page 2", "Page 3", "Page 4", "Page 5", "Page 6"])
		expect(labels(doc)).toEqual(["i", "ii", "1", "2", "3", "4"])
		doc.redo()
		expect(texts(doc)[1]).toBe("Page 5")

		const bytes = save(doc)

		expect(await pdfjsTexts(bytes)).toEqual(["Page 1", "Page 5", "Page 6", "Page 2", "Page 3", "Page 4"])
		expect(texts(open(bytes))).toEqual(["Page 1", "Page 5", "Page 6", "Page 2", "Page 3", "Page 4"])
	})

	it("refuses an order that is not a permutation", () => {
		const doc = open(makeOrganisedPdf())

		expect(() => reorderPages(doc, [0, 0, 1, 2, 3, 4])).toThrow(PageOpError)
		expect(() => reorderPages(doc, [0, 1])).toThrow(PageOpError)
	})
})

describe("rotate", () => {
	it("adds to the current rotation, including an inherited one, and undoes", () => {
		const doc = open(makeOrganisedPdf())

		doc.beginOperation("setup")
		root(doc).get("Pages").put("Rotate", 90)
		doc.findPage(0).delete("Rotate")
		doc.findPage(2).delete("Rotate")
		doc.endOperation()

		const result = op(doc, "Rotate", () => rotatePages(doc, [0, 2], 90))

		expect([...result.touched]).toEqual([0, 2])
		expect(doc.findPage(0).get("Rotate").asNumber()).toBe(180)
		expect(doc.findPage(2).get("Rotate").asNumber()).toBe(180)

		op(doc, "Rotate back", () => rotatePages(doc, [0], -270))
		expect(doc.findPage(0).get("Rotate").asNumber()).toBe(270)
		doc.undo()
		doc.undo()
		expect(doc.findPage(0).getInheritable("Rotate").asNumber()).toBe(90)
	})
})

describe("delete", () => {
	it("removes the pages and everything pointing at them; undo brings all of it back", async () => {
		const doc = open(makeOrganisedPdf())
		const result = op(doc, "Delete pages", () => deletePages(doc, [2, 3]))

		expectFrom(result, [0, 1, 4, 5])
		expect(texts(doc)).toEqual(["Page 1", "Page 2", "Page 5", "Page 6"])
		// Chapter 2 keeps its place and destination; its section (page 3) is gone; chapters 3 and 4 too.
		expect(outlineTitles(doc)).toEqual(["Chapter 1@1", "Chapter 2@2", "Chapter 5@3", "Chapter 6@4"])
		expect(root(doc).get("Outlines").get("Count").asNumber()).toBe(4)
		// Links to pages 3 and 4 dropped; the named one to page 5 stays.
		expect(linkTargets(doc, 0)).toEqual([3, "https://example.com/"])
		expect(root(doc).get("Dests").get("toFour").isNull()).toBe(true)
		expect(root(doc).get("OpenAction").isNull()).toBe(true)
		// "city" (page 3) and the signature (page 4) leave the form; the radio keeps its page-2 widget.
		expect(fieldNames(doc)).toEqual(["name", "choice"])
		expect(root(doc).get("AcroForm").get("Fields").get(1).get("Kids").length).toBe(1)
		// Structure elements and ParentTree entries of pages 3 and 4 dropped.
		expect(root(doc).get("StructTreeRoot").get("K").length).toBe(4)
		expect(root(doc).get("StructTreeRoot").get("ParentTree").get("Nums").length).toBe(8)
		expect(labels(doc)).toEqual(["i", "ii", "1", "2"])
		expect(result.tagged).toBe(true)

		doc.undo()
		expect(texts(doc)).toEqual(["Page 1", "Page 2", "Page 3", "Page 4", "Page 5", "Page 6"])
		expect(fieldNames(doc)).toEqual(["name", "city", "choice", "approval"])
		expect(outlineTitles(doc)).toHaveLength(7)
		expect(linkTargets(doc, 0)).toEqual([3, 4, 5, "https://example.com/"])
		expect(root(doc).get("StructTreeRoot").get("K").length).toBe(6)
		doc.redo()

		const bytes = save(doc)
		const reopened = open(bytes)

		expect(reopened.countPages()).toBe(4)
		expect(await pdfjsTexts(bytes)).toEqual(["Page 1", "Page 2", "Page 5", "Page 6"])
		// The deleted pages' content is not in the saved file.
		expect(rawText(reopened)).not.toContain("Page 3")
	})

	it("never deletes every page", () => {
		const doc = open(makeOrganisedPdf())

		expect(() => op(doc, "Delete", () => deletePages(doc, [0, 1, 2, 3, 4, 5]))).toThrow(PageOpError)
		expect(doc.countPages()).toBe(6)
	})
})

describe("duplicate", () => {
	it("puts each copy after its original; copied widgets join their fields", async () => {
		const doc = open(makeOrganisedPdf())
		const result = op(doc, "Duplicate", () => duplicatePages(doc, [0, 1]))

		expectFrom(result, [0, -1, 1, -1, 2, 3, 4, 5])
		expect([...result.touched]).toEqual([1, 3])
		expect(texts(doc).slice(0, 4)).toEqual(["Page 1", "Page 1", "Page 2", "Page 2"])
		// "name" was a merged field/widget: now a field with two widgets; "choice" gained a third.
		const fields = root(doc).get("AcroForm").get("Fields")

		expect(fields.get(0).get("Kids").length).toBe(2)
		expect(fields.get(0).get("T").asString()).toBe("name")
		expect(fields.get(2).get("Kids").length).toBe(3)
		expect(doc.loadPage(1).getWidgets()).toHaveLength(1)
		expect(doc.findPage(1).get("StructParents").isNull()).toBe(true)

		const bytes = save(doc)
		const pdf = await openPdf(bytes)
		const objects = await pdf.getFieldObjects()

		expect(objects?.get("name")?.filter(field => "page" in field && field.page !== -1)).toHaveLength(2)
		expect(await pdfjsTexts(bytes)).toHaveLength(8)
		await pdf.loadingTask.destroy()
	})
})

const QUADRANTS: Readonly<Record<string, readonly number[]>> = {
	red: [255, 0, 0],
	green: [0, 255, 0],
	blue: [0, 0, 255],
	white: [255, 255, 255]
}

// 400 × 200 as stored: red, green over blue, white.
function quadrantPixmap(): mupdf.Pixmap {
	const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 400, 200], false)
	const pixels = pixmap.getPixels()
	const stored = ["red", "green", "blue", "white"]

	for (let y = 0; y < 200; y++) {
		for (let x = 0; x < 400; x++) {
			pixels.set(QUADRANTS[stored[(y < 100 ? 0 : 2) + (x < 200 ? 0 : 1)] ?? ""] ?? [], y * pixmap.getStride() + x * 3)
		}
	}

	return pixmap
}

// A big-endian TIFF header with one IFD entry, Orientation (0x0112).
function orientationTiff(orientation: number): number[] {
	return [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]
}

// The picture as a JPEG with an EXIF APP1 segment after SOI.
function turnedJpeg(orientation: number): Uint8Array {
	const file = quadrantPixmap().asJPEG(95, false)
	const payload = [0x45, 0x78, 0x69, 0x66, 0, 0, ...orientationTiff(orientation)]

	return Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, payload.length + 2, ...payload, ...file.subarray(2)])
}

// The picture as a PNG with an eXIf chunk after IHDR.
function turnedPng(orientation: number): Uint8Array {
	const file = quadrantPixmap().asPNG()
	const body = Uint8Array.from([0x65, 0x58, 0x49, 0x66, ...orientationTiff(orientation)])
	const chunk = Buffer.alloc(body.length + 8)

	chunk.writeUInt32BE(body.length - 4, 0)
	chunk.set(body, 4)
	chunk.writeUInt32BE(crc32(body), body.length + 4)

	return Uint8Array.from([...file.subarray(0, 33), ...chunk, ...file.subarray(33)])
}

// The colours in the middle of each quadrant of a width × height picture centred on the page.
function quadrants(page: mupdf.PDFPage, width: number, height: number): string {
	const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false)
	const pixels = pixmap.getPixels()
	const at = (dx: number, dy: number): string => {
		const x = Math.round(pixmap.getWidth() / 2 + dx * width)
		const y = Math.round(pixmap.getHeight() / 2 + dy * height)
		const offset = y * pixmap.getStride() + x * 3
		const near = Object.entries(QUADRANTS).find(([, rgb]) =>
			rgb.every((value, index) => Math.abs(value - (pixels[offset + index] ?? 0)) < 16)
		)

		return near?.[0] ?? "none"
	}

	return [at(-0.25, -0.25), at(0.25, -0.25), at(-0.25, 0.25), at(0.25, 0.25)].join(" ")
}

describe("insert", () => {
	it("inserts blank pages sized like the page before them", () => {
		const doc = open(makeOrganisedPdf())
		const result = op(doc, "Insert blank", () => insertBlankPages(doc, 1, 2))

		expectFrom(result, [0, -1, -1, 1, 2, 3, 4, 5])
		expect(doc.loadPage(1).getBounds()).toEqual([0, 0, 595, 842])
		expect(doc.countPages()).toBe(8)
	})

	it("inserts an image as a page fitted to its neighbour's size, turned to the image's orientation", () => {
		const doc = open(makeOrganisedPdf())
		const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 400, 200], false)

		pixmap.clear(128)

		const png = pixmap.asPNG().slice()
		const result = op(doc, "Insert image", () => insertImagePage(mupdf, doc, png, 1))

		expectFrom(result, [0, -1, 1, 2, 3, 4, 5])

		const [, , width, height] = doc.loadPage(1).getBounds()

		expect(width).toBe(842)
		expect(height).toBe(595)
		expect(() => insertImagePage(mupdf, doc, new Uint8Array([1, 2, 3]), 0)).toThrow(PageOpError)
	})

	// The quadrants' colours, read left to right and top to bottom, of a 400 × 200 picture stored red, green / blue, white.
	it.each([
		[1, "red green blue white"],
		[2, "green red white blue"],
		[3, "white blue green red"],
		[4, "blue white red green"],
		[5, "red blue green white"],
		[6, "blue red white green"],
		[7, "white green blue red"],
		[8, "green white red blue"]
	])("draws a photo with EXIF orientation %i upright, its file as it is", (orientation, upright) => {
		for (const file of [turnedJpeg(orientation), turnedPng(orientation)]) {
			const doc = open(makeOrganisedPdf())

			op(doc, "Insert image", () => insertImagePage(mupdf, doc, file, 1))

			const page = doc.loadPage(1)
			const portrait = orientation >= 5

			expect(page.getBounds()).toEqual(portrait ? [0, 0, 595, 842] : [0, 0, 842, 595])
			expect(quadrants(page, portrait ? 421 : 842, portrait ? 842 : 421)).toBe(upright)

			const image = page.getObject().get("Resources").get("XObject").get("Im1")

			if (file[0] === 0xff) expect(image.readRawStream().asUint8Array()).toEqual(file)
		}
	})

	it("inserts pages of another document without its scripts, keeping links between inserted pages", async () => {
		const doc = open(makeOrganisedPdf())
		const other = open(makeOtherPdf())
		const result = op(doc, "Insert from file", () => insertPagesFrom(doc, other, [0, 1], 1))

		expectFrom(result, [0, -1, -1, 1, 2, 3, 4, 5])
		expect(texts(doc).slice(0, 4)).toEqual(["Page 1", "Other 1", "Other 2", "Page 2"])
		// The link to "Other 3" (not inserted) is dropped; the one to "Other 2" goes to its copy.
		expect(linkTargets(doc, 1)).toEqual([3])
		// The inserted "name" is renamed beside this document's own.
		expect(fieldNames(doc)).toContain("name_2")
		expect(doc.findPage(1).get("AA").isNull()).toBe(true)

		doc.undo()
		expect(doc.countPages()).toBe(6)
		expect(fieldNames(doc)).not.toContain("name_2")
		doc.redo()

		const raw = rawText(doc)

		expect(raw).not.toContain("app.alert(3)")
		expect(raw).not.toContain("event.rc")
		expect(raw).not.toContain("Other 3")
		expect((await pdfjsTexts(save(doc))).slice(0, 4)).toEqual(["Page 1", "Other 1", "Other 2", "Page 2"])
	})
})

describe("extract", () => {
	it("makes a new document of the pages with their fields, outline and links; signatures drawn, not carried", async () => {
		const source = open(makeOrganisedPdf())
		const extracted = extractDocument(mupdf, source, [1, 2, 3])
		const doc = extracted.document

		expect(extracted.flattenedSignatures).toBe(1)
		expect(extracted.droppedTags).toBe(true)
		expect(texts(doc)).toEqual(["Page 2", "Page 3", "Page 4"])
		expect(fieldNames(doc)).toEqual(["choice", "city"])
		expect(root(doc).get("AcroForm").get("SigFlags").isNull()).toBe(true)
		expect(outlineTitles(doc)).toEqual(["Chapter 2@1", "-Section 2.1@2", "Chapter 3@2", "Chapter 4@3"])

		const raw = rawText(doc)

		// The signature's appearance is page content now; no signature dictionary travels; nothing of pages 1, 5, 6.
		expect(raw).toContain("FlSig1 Do")
		expect(raw).not.toContain("/Sig")
		expect(raw).not.toContain("Page 1)")
		expect(raw).not.toContain("Page 5")
		expect(raw).not.toContain("example.com")

		const saved = extractSaveOptions(source, null, true, true)

		expect(saved).toEqual({ ok: true, options: UNENCRYPTED, encrypted: false })

		const bytes = save(doc, saved.ok ? saved.options : "")
		const unlocked = mupdf.Document.openDocument(bytes, "application/pdf")

		expect(unlocked.needsPassword()).toBe(false)
		expect(unlocked.getMetaData("encryption")).toBe("None")
		const pdf = await openPdf(bytes)
		const objects = await pdf.getFieldObjects()

		expect([...(objects?.keys() ?? [])].sort()).toEqual(["choice", "city"])
		expect(await pdfjsTexts(bytes)).toEqual(["Page 2", "Page 3", "Page 4"])
		await pdf.loadingTask.destroy()

		// The source is untouched.
		expect(source.countPages()).toBe(6)
		expect(source.canUndo()).toBe(false)
		doc.destroy()
	})

	it("carries the source's encryption as AES-256 with its permissions, and can leave it off", async () => {
		const source = open(makeOrganisedPdf({ userPassword: "pässword" }), "pässword")
		const extracted = extractDocument(mupdf, source, [1])
		const saved = extractSaveOptions(source, { user: "pässword" }, true, true)

		if (!saved.ok) throw new Error("refused")

		expect(saved.encrypted).toBe(true)

		const bytes = save(extracted.document, saved.options)
		const reopened = mupdf.Document.openDocument(bytes, "application/pdf")

		expect(reopened.needsPassword()).toBe(true)
		expect(reopened.authenticatePassword("pässword")).toBeGreaterThan(0)
		expect(await pdfjsTexts(bytes, "pässword")).toEqual(["Page 2"])
		expect(extractSaveOptions(source, { user: "pässword" }, false, true)).toEqual({ ok: true, options: UNENCRYPTED, encrypted: false })

		// A separator in a password is a password character, never another option.
		const comma = extractSaveOptions(source, { user: "a,encrypt=none" }, true, true)

		if (!comma.ok) throw new Error("refused")

		const commaDoc = mupdf.Document.openDocument(save(extracted.document, comma.options), "application/pdf")

		expect(commaDoc.needsPassword()).toBe(true)
		expect(commaDoc.authenticatePassword("a,encrypt=none")).toBeGreaterThan(0)
		// A control character cannot pass the option parser unchanged: such a password cannot be carried.
		expect(extractSaveOptions(source, { user: "a\u0007b" }, true, true)).toEqual({ ok: false, reason: "unsupportedPassword" })
		expect(extractSaveOptions(source, { user: "a\tb" }, true, true)).toEqual({ ok: false, reason: "unsupportedPassword" })
		extracted.document.destroy()
	})

	it("keeps a new file's encryption and restrictions without owner access, under an owner password nobody knows", () => {
		const permissionsOf = (document: mupdf.PDFDocument): number => document.getTrailer().get("Encrypt").get("P").asNumber()
		const reopen = (source: mupdf.PDFDocument, options: Readonly<Record<string, string | number>>): mupdf.PDFDocument => {
			const extracted = extractDocument(mupdf, source, [0])
			const reopened = mupdf.Document.openDocument(save(extracted.document, options), "application/pdf").asPDF()

			extracted.document.destroy()

			if (reopened === null) throw new Error("not a PDF")

			return reopened
		}

		// Opened with the user password: the new files open with it, which never becomes their owner password, and the
		// switch that would leave the protection off does nothing.
		const locked = open(makeOrganisedPdf({ userPassword: "pässword", permissions: -3904 }), "pässword")

		for (const protect of [true, false]) {
			const saved = extractSaveOptions(locked, { user: "pässword" }, protect, false)

			if (!saved.ok) throw new Error("refused")

			expect(saved.encrypted).toBe(true)

			const reopened = reopen(locked, saved.options)

			expect(reopened.needsPassword()).toBe(true)
			expect(reopened.authenticatePassword("pässword")).toBe(2)
			expect(permissionsOf(reopened)).toBe(permissionsOf(locked))
			reopened.destroy()
		}

		// Restrictions only: still none to open, the restrictions kept.
		const restricted = open(makeOrganisedPdf({ ownerPassword: "owner", permissions: -3904 }))
		const saved = extractSaveOptions(restricted, null, false, false)

		if (!saved.ok) throw new Error("refused")

		expect(saved.encrypted).toBe(true)

		const reopened = reopen(restricted, saved.options)

		expect(reopened.needsPassword()).toBe(false)
		expect(reopened.authenticatePassword("owner") & 4).toBe(0)
		expect(permissionsOf(reopened)).toBe(permissionsOf(restricted))
		reopened.destroy()
	})

	it.each(["a,encrypt=none", 'x","encrypt":"none', 'o\\"wn,er=1}{', "🔑,=密码"])(
		"carries a password with separators %j intact, never as options",
		async password => {
			const source = open(makeOrganisedPdf({ userPassword: "pässword" }), "pässword")
			const extracted = extractDocument(mupdf, source, [0])
			const saved = extractSaveOptions(source, { user: password, owner: `${password}!` }, true, true)

			if (!saved.ok) throw new Error("refused")

			const bytes = save(extracted.document, saved.options)
			const reopened = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

			expect(reopened?.getMetaData("encryption")).toBe("Standard V5 R6 256-bit AES")
			expect(reopened?.needsPassword()).toBe(true)
			expect(reopened?.authenticatePassword(password)).toBe(2)
			expect(reopened?.authenticatePassword(`${password}!`)).toBe(4)
			expect(await pdfjsTexts(bytes, password)).toEqual(["Page 1"])
			extracted.document.destroy()
		}
	)

	it("lists the top-level bookmarks' pages for a split", () => {
		expect(topLevelBookmarkPages(open(makeOrganisedPdf()))).toEqual([0, 1, 2, 3, 4, 5])
	})
})

describe("append page content", () => {
	// A page whose fonts and images come from the /Pages node: text, a red square (inherited Im1), then the appended
	// blue square drawn under a name that does not collide with the inherited one.
	function inheritedResourcesPdf(): mupdf.PDFDocument {
		const doc = new mupdf.PDFDocument()
		const square = (color: string): mupdf.PDFObject =>
			doc.addStream(`${color} rg 0 0 50 50 re f`, { Type: "XObject", Subtype: "Form", BBox: [0, 0, 50, 50] })
		const resources = doc.addObject({ Font: { F1: doc.addSimpleFont(new mupdf.Font("Helvetica")) }, XObject: { Im1: square("1 0 0") } })

		doc.insertPage(
			-1,
			doc.addPage([0, 0, 200, 200], 0, doc.newDictionary(), "BT /F1 24 Tf 20 150 Td (Hello) Tj ET q 1 0 0 1 20 20 cm /Im1 Do Q")
		)

		const page = doc.findPage(0)

		page.delete("Resources")
		page.get("Parent").put("Resources", resources)
		doc.enableJournal()

		return doc
	}

	function pixel(doc: mupdf.PDFDocument, x: number, y: number): number[] {
		const pixmap = doc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false)
		const offset = (y * pixmap.getWidth() + x) * pixmap.getNumberOfComponents()
		const samples = pixmap.getPixels()

		return [samples[offset] ?? -1, samples[offset + 1] ?? -1, samples[offset + 2] ?? -1]
	}

	it("keeps the inherited fonts and images resolving and draws the appended content over the original", () => {
		const doc = inheritedResourcesPdf()
		const page = doc.findPage(0)
		const key = freeXObjectName(page, "Im", new Set())

		expect(key).toBe("Im2")

		op(doc, "append", () => {
			appendPageContent(
				doc,
				page,
				`q 1 0 0 1 120 20 cm /${key} Do Q\n`,
				new Map([[key, doc.addStream("0 0 1 rg 0 0 50 50 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 50, 50] })]])
			)
		})

		const reopened = open(save(doc))

		expect(reopened.loadPage(0).toStructuredText("").asText().trim()).toBe("Hello")
		// Image space: y grows downwards on the 200pt page.
		expect(pixel(reopened, 45, 155)).toEqual([255, 0, 0])
		expect(pixel(reopened, 145, 155)).toEqual([0, 0, 255])
		// The /Pages node's resources are untouched.
		expect(reopened.findPage(0).get("Parent").get("Resources").get("XObject").get("Im2").isNull()).toBe(true)
	})
})

interface TreeNode {
	readonly attributes: Record<string, unknown>
	readonly pages: readonly string[]
}

// A page tree of several /Pages nodes with attributes of their own; the pages hold only their content.
function nodesPdf(nodes: readonly TreeNode[], shared: Record<string, unknown> = {}): Uint8Array {
	const doc = new mupdf.PDFDocument()
	const top = doc.addObject({ Type: "Pages", Count: nodes.reduce((sum, node) => sum + node.pages.length, 0), ...shared })
	const kids = doc.newArray()

	for (const { attributes, pages } of nodes) {
		const node = doc.addObject({ Type: "Pages", Parent: top, Count: pages.length, ...attributes })
		const list = doc.newArray()

		for (const content of pages) list.push(doc.addObject({ Type: "Page", Parent: node, Contents: doc.addStream(content, {}) }))

		node.put("Kids", list)
		kids.push(node)
	}

	top.put("Kids", kids)
	root(doc).put("Pages", top)

	return save(doc)
}

const HELVETICA = { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" }

function line(font: string, label: string): string {
	return `BT /${font} 20 Tf 40 60 Td (${label}) Tj ET 1 0 0 rg 40 100 30 10 re f`
}

// Two sections: small upright pages, and large turned ones with a crop. Each page's size, text and drawing depend on
// its own section.
function sectionsPdf(): Uint8Array {
	return nodesPdf([
		{ attributes: { MediaBox: [0, 0, 200, 300], Resources: { Font: { F1: HELVETICA } } }, pages: [line("F1", "P1"), line("F1", "P2")] },
		{
			attributes: { MediaBox: [0, 0, 600, 800], CropBox: [0, 0, 500, 400], Rotate: 90, Resources: { Font: { G1: HELVETICA } } },
			pages: [line("G1", "P3"), line("G1", "P4")]
		}
	])
}

function drawn(page: mupdf.Page): string {
	const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true)

	return `${pixmap.getWidth().toString()}x${pixmap.getHeight().toString()} ${crc32(pixmap.getPixels()).toString(16)}`
}

function looks(doc: mupdf.Document): string[] {
	return Array.from({ length: doc.countPages() }, (_, index) => drawn(doc.loadPage(index)))
}

describe("page trees with inherited attributes", () => {
	it.each([[[1, 2, 3, 0]], [[3, 0, 1, 2]], [[2, 0, 3, 1]]])("keeps every page as it was when the order becomes %j", order => {
		const doc = open(sectionsPdf())
		const before = looks(doc)

		op(doc, "Move pages", () => reorderPages(doc, order))

		expect(looks(doc)).toEqual(order.map(page => before[page]))
		expect(texts(doc)).toEqual(order.map(page => `P${String(page + 1)}`))

		const bytes = save(doc)

		expect(looks(open(bytes))).toEqual(order.map(page => before[page]))
	})

	it("undoes a move across the sections", () => {
		const doc = open(sectionsPdf())
		const before = looks(doc)

		op(doc, "Move pages", () => reorderPages(doc, [1, 2, 3, 0]))
		doc.undo()
		expect(looks(doc)).toEqual(before)
	})

	it("duplicates the last page of a section as it is", () => {
		const doc = open(sectionsPdf())
		const before = looks(doc)

		op(doc, "Duplicate", () => duplicatePages(doc, [1, 3]))

		expect(looks(doc)).toEqual([0, 1, 1, 2, 3, 3].map(page => before[page]))
		expect(looks(open(save(doc)))).toEqual([0, 1, 1, 2, 3, 3].map(page => before[page]))
	})

	it("does not give new pages the rotation or crop of the section they join", () => {
		const doc = open(sectionsPdf())
		const other = open(nodesPdf([{ attributes: { MediaBox: [0, 0, 200, 300], Resources: {} }, pages: ["1 0 0 rg 40 100 30 10 re f"] }]))
		const [expected] = looks(other)

		op(doc, "Insert from file", () => insertPagesFrom(doc, other, [0], 4))
		expect(looks(doc)[4]).toBe(expected)

		// Joins the turned section with the size of the inserted page before it.
		op(doc, "Insert blank", () => insertBlankPages(doc, 5, 1))
		expect(doc.loadPage(5).getBounds()).toEqual([0, 0, 200, 300])
	})

	it("writes nothing on pages that keep the node their attributes come from", () => {
		const doc = open(
			nodesPdf(
				[
					{ attributes: {}, pages: [line("F1", "P1"), line("F1", "P2")] },
					{ attributes: {}, pages: [line("F1", "P3"), line("F1", "P4")] }
				],
				{ MediaBox: [0, 0, 200, 300], Resources: { Font: { F1: HELVETICA } } }
			)
		)

		op(doc, "Move pages", () => reorderPages(doc, [1, 2, 3, 0]))
		op(doc, "Duplicate", () => duplicatePages(doc, [0]))

		for (let index = 0; index < doc.countPages(); index++) {
			for (const key of ["MediaBox", "CropBox", "Rotate", "Resources"]) expect(doc.findPage(index).get(key).isNull()).toBe(true)
		}
	})
})

describe("reorder cost", () => {
	function numberedPdf(count: number): mupdf.PDFDocument {
		const doc = open(
			nodesPdf(
				Array.from({ length: Math.ceil(count / 10) }, (_, node) => ({
					attributes: {},
					pages: Array.from({ length: Math.min(10, count - node * 10) }, (__, page) => line("F1", `N${String(node * 10 + page)}`))
				})),
				{ MediaBox: [0, 0, 200, 300], Resources: { Font: { F1: HELVETICA } } }
			)
		)

		doc.setPageLabels(0, "r")
		doc.setPageLabels(3, "D", "", 1)

		return doc
	}

	it("moves one page with one delete and reads only that page", () => {
		const doc = numberedPdf(60)
		const deleted: number[] = []
		const found: number[] = []
		const deletePage = doc.deletePage.bind(doc)
		const findPage = doc.findPage.bind(doc)

		doc.deletePage = index => {
			deleted.push(index)
			deletePage(index)
		}
		doc.findPage = index => {
			found.push(index)

			return findPage(index)
		}

		op(doc, "Move pages", () => reorderPages(doc, moveBeforeOrder(60, [0], 60)))

		expect(deleted).toEqual([0])
		expect(found).toEqual([0])
		expect(texts(doc)).toEqual([...Array.from({ length: 59 }, (_, index) => `N${String(index + 1)}`), "N0"])
	})

	it("reaches any order, labels staying with positions, and undoes it", () => {
		let seed = 7
		const random = (below: number): number => {
			seed = (seed * 48_271) % 2_147_483_647

			return seed % below
		}

		for (let round = 0; round < 20; round++) {
			const count = 2 + random(24)
			const doc = numberedPdf(count)
			const names = labels(doc)
			const order = Array.from({ length: count }, (_, index) => index)

			for (let index = count - 1; index > 0; index--) {
				const other = random(index + 1)
				const held = order[index] ?? 0

				order[index] = order[other] ?? 0
				order[other] = held
			}

			op(doc, "Move pages", () => reorderPages(doc, order))

			expect(texts(doc)).toEqual(order.map(page => `N${String(page)}`))
			expect(labels(doc)).toEqual(names)

			if (order.some((page, index) => page !== index)) doc.undo()

			expect(texts(doc)).toEqual(order.map((_, index) => `N${String(index)}`))
			doc.destroy()
		}
	})
})

const FORM_DEFAULTS = "/Helv 10 Tf 0 g"

// A document of `count` pages with a form: `fill` adds its fields.
function formPdf(
	count: number,
	fill: (
		doc: mupdf.PDFDocument,
		widget: (page: number, row: number, entries: Record<string, unknown>) => mupdf.PDFObject,
		form: mupdf.PDFObject
	) => void
): mupdf.PDFDocument {
	const doc = new mupdf.PDFDocument()

	for (let index = 0; index < count; index++) {
		doc.insertPage(-1, doc.addPage([0, 0, 400, 600], 0, doc.newDictionary(), ""))
		doc.findPage(index).put("Annots", doc.newArray())
	}

	const form = doc.addObject({
		Fields: [],
		DA: doc.newString(FORM_DEFAULTS),
		DR: { Font: { Helv: doc.addSimpleFont(new mupdf.Font("Helvetica")) } }
	})

	root(doc).put("AcroForm", form)
	fill(
		doc,
		(page, row, entries) => {
			const made = doc.addObject({
				Type: "Annot",
				Subtype: "Widget",
				Rect: [50, 50 + row * 30, 200, 70 + row * 30],
				F: 4,
				P: doc.findPage(page),
				...entries
			})

			doc.findPage(page).get("Annots").push(made)

			return made
		},
		form
	)

	return open(save(doc, ""))
}

// Name and value of every widget, page by page.
function values(doc: mupdf.PDFDocument): string[][] {
	return Array.from({ length: doc.countPages() }, (_, index) =>
		readPageFields(doc.loadPage(index), index).map(field => `${field.name}=${field.value}`)
	)
}

function enter(doc: mupdf.PDFDocument, pageIndex: number, field: string, text: string): void {
	const page = doc.loadPage(pageIndex)
	const found = readPageFields(page, pageIndex).find(entry => entry.name === field)

	if (found === undefined) throw new Error(`no field ${field}`)

	setFieldValue(doc, page, pageIndex, found.widget, { kind: "text", text })
	recalculateForm(doc)
}

function sum(doc: mupdf.PDFDocument, fields: readonly string[]): Record<string, unknown> {
	const script = `AFSimple_Calculate("SUM", new Array(${fields.map(name => `"${name}"`).join(", ")}));`

	return { C: { S: "JavaScript", JS: doc.newString(script) } }
}

describe("fields of a duplicated page", () => {
	const text = (doc: mupdf.PDFDocument, name: string, value: string): Record<string, unknown> => ({
		FT: "Tx",
		T: doc.newString(name),
		V: doc.newString(value),
		DA: doc.newString(FORM_DEFAULTS)
	})

	it("joins a named field below another one, in its place, and shows one value on both pages", () => {
		const doc = formPdf(1, (made, widget, form) => {
			const parent = made.addObject({ T: made.newString("form1") })
			const kids = [
				widget(0, 0, { ...text(made, "name", "Bob"), Parent: parent }),
				widget(0, 1, { ...text(made, "city", "Bonn"), Parent: parent })
			]

			parent.put("Kids", kids)
			form.get("Fields").push(parent)
		})

		op(doc, "Duplicate", () => duplicatePages(doc, [0]))

		expect(collectFields(doc).fields.map(field => [field.name, field.widgets.length])).toEqual([
			["form1.name", 2],
			["form1.city", 2]
		])

		enter(doc, 1, "form1.name", "Alice")
		expect(values(doc)).toEqual([
			["form1.name=Alice", "form1.city=Bonn"],
			["form1.name=Alice", "form1.city=Bonn"]
		])

		// The copy of a copy is a third widget of the same field.
		op(doc, "Duplicate", () => duplicatePages(doc, [1]))
		expect(collectFields(doc).fields.map(field => [field.name, field.widgets.length])).toEqual([
			["form1.name", 3],
			["form1.city", 3]
		])
	})

	it("draws list boxes and aligned text on both pages as before", () => {
		const build = (): mupdf.PDFDocument =>
			formPdf(1, (made, widget, form) => {
				const list = (name: string): Record<string, unknown> => ({
					FT: "Ch",
					T: made.newString(name),
					DA: made.newString(FORM_DEFAULTS),
					Opt: ["AAA", "BBB"].map(option => made.newString(option))
				})
				const parent = made.addObject({ T: made.newString("form1") })
				const kids = [
					widget(0, 0, { ...list("list"), Parent: parent }),
					widget(0, 1, { ...text(made, "price", "1"), Q: 2, Parent: parent })
				]

				parent.put("Kids", kids)
				form.get("Fields").push(parent)
				form.get("Fields").push(widget(0, 2, list("list")))
			})
		const fill = (doc: mupdf.PDFDocument): string[] => {
			const page = doc.loadPage(0)

			for (const widget of page.getWidgets()) {
				const value = widget.isChoice() ? { kind: "choice" as const, values: ["BBB"] } : { kind: "text" as const, text: "12.50" }

				op(doc, "Fill", () => setFieldValue(doc, page, 0, widget.getObject().asIndirect(), value))
			}

			page.destroy()

			return Array.from({ length: doc.countPages() }, (_, index) => {
				const annots = doc.findPage(index).get("Annots")

				return Array.from({ length: annots.length }, (__, at) => annots.get(at).get("AP", "N").readStream().asString()).join("\n")
			})
		}
		const [expected = ""] = fill(build())
		const doc = build()

		op(doc, "Duplicate", () => duplicatePages(doc, [0]))
		expect(expected.match(/\((?:AAA|BBB)\) Tj/gu)).toHaveLength(4)
		expect(fill(doc)).toEqual([expected, expected])
	})

	it("keeps a calculated field calculating", () => {
		const doc = formPdf(1, (made, widget, form) => {
			const inputs = [widget(0, 0, text(made, "a", "1")), widget(0, 1, text(made, "b", "2"))]
			// Two fields share one dictionary of actions.
			const actions = made.addObject({ ...sum(made, ["a", "b"]), Fo: { S: "ResetForm" } })
			const totals = ["total", "again"].map((name, index) => widget(0, 2 + index, { ...text(made, name, "3"), AA: actions }))

			for (const field of [...inputs, ...totals]) form.get("Fields").push(field)

			form.put("CO", totals)
		})

		op(doc, "Duplicate", () => duplicatePages(doc, [0]))
		enter(doc, 1, "a", "5")

		expect(values(doc)).toEqual([
			["a=5", "b=2", "total=7", "again=7"],
			["a=5", "b=2", "total=7", "again=7"]
		])
		// The widget's own trigger stays with it.
		expect(doc.findPage(0).get("Annots").get(2).get("AA", "Fo").isDictionary()).toBe(true)
		expect(doc.findPage(0).get("Annots").get(2).get("AA", "C").isNull()).toBe(true)
	})

	it("duplicates a page whose named widget the form does not list", () => {
		const doc = formPdf(1, (made, widget) => {
			widget(0, 0, { ...text(made, "stray", "x"), Parent: made.addObject({ T: made.newString("gone"), Kids: [] }) })
			widget(0, 1, text(made, "lost", "y"))
		})

		op(doc, "Duplicate", () => duplicatePages(doc, [0]))
		expect(doc.loadPage(1).getWidgets()).toHaveLength(2)
	})
})

// A radio group exporting Yes, No and Maybe through /Opt, its on states the places in /Kids. `pages`: each button's
// page; `tabs`: the order the pages list the buttons in; `inherit`: /Opt stands on a field above the group.
function optionsPdf(pages: readonly number[], tabs: readonly number[] = [0, 1, 2], inherit = false): mupdf.PDFDocument {
	return formPdf(Math.max(...pages) + 1, (doc, widget, form) => {
		const options = { Opt: ["Yes", "No", "Maybe"].map(option => doc.newString(option)) }
		const group = doc.addObject({
			FT: "Btn",
			Ff: 49_152,
			T: doc.newString("pick"),
			V: doc.newName("0"),
			DV: doc.newName("2"),
			...(inherit ? {} : options)
		})
		const buttons: mupdf.PDFObject[] = []

		for (const place of tabs) {
			const states = { [String(place)]: appearance(doc, "1 0 0 rg 0 0 5 5 re f"), Off: appearance(doc, "") }

			buttons[place] = widget(pages[place] ?? 0, place, {
				Parent: group,
				AS: doc.newName(place === 0 ? "0" : "Off"),
				AP: { N: states }
			})
		}

		group.put("Kids", buttons)

		if (inherit) {
			const outer = doc.addObject({ T: doc.newString("outer"), Kids: [group], ...options })

			group.put("Parent", outer)
			form.get("Fields").push(outer)
		} else form.get("Fields").push(group)
	})
}

function appearance(doc: mupdf.PDFDocument, content: string): mupdf.PDFObject {
	return doc.addStream(content, { Type: "XObject", Subtype: "Form", BBox: [0, 0, 10, 10] })
}

// Each button by its row: on state and export value.
function exported(doc: mupdf.PDFDocument, page: number): string[] {
	return readPageFields(doc.loadPage(page), page)
		.sort((a, b) => b.rect[1] - a.rect[1])
		.map(field => `${field.onState ?? ""}:${field.exportValue ?? ""}`)
}

function groupValue(doc: mupdf.PDFDocument, key: "V" | "DV"): string | undefined {
	return collectFields(doc).fields[0]?.dict.get(key).asName()
}

describe("button groups with export values", () => {
	it("keeps each button's export value when the page lists them in another order", () => {
		const source = optionsPdf([0, 0, 0], [2, 1, 0])
		const { document } = extractDocument(mupdf, source, [0])

		expect(exported(source, 0)).toEqual(["0:Yes", "1:No", "2:Maybe"])
		expect(exported(document, 0)).toEqual(["0:Yes", "1:No", "2:Maybe"])
		expect(groupValue(document, "V")).toBe("0")
	})

	it.each([false, true])("keeps the export values of the buttons copied without their siblings (/Opt inherited: %j)", inherit => {
		const source = optionsPdf([0, 1, 1], [0, 1, 2], inherit)
		const { document } = extractDocument(mupdf, source, [1])
		const target = open(makeOtherPdf())

		op(target, "Insert from file", () => insertPagesFrom(target, source, [1], 0))

		for (const doc of [document, target, open(save(document))]) expect(exported(doc, 0)).toEqual(["0:No", "1:Maybe"])

		// The chosen button stayed behind; the default one is copied.
		expect(groupValue(document, "V")).toBe("Off")
		expect(groupValue(document, "DV")).toBe("1")
	})

	it("keeps the export values of a page copied twice", () => {
		const { document } = extractDocument(mupdf, optionsPdf([0, 1, 1]), [1, 1])

		expect(exported(document, 0)).toEqual(["0:No", "1:Maybe"])
		expect(exported(document, 1)).toEqual(["0:No", "1:Maybe"])
	})

	it("keeps the export values of the buttons left when a page is deleted", () => {
		const doc = optionsPdf([0, 1, 1])

		op(doc, "Delete pages", () => deletePages(doc, [0]))
		expect(exported(doc, 0)).toEqual(["0:No", "1:Maybe"])
		expect(groupValue(doc, "V")).toBe("Off")
		expect(groupValue(doc, "DV")).toBe("1")
		doc.undo()
		expect(exported(doc, 0)).toEqual(["0:Yes"])
		expect(exported(doc, 1)).toEqual(["1:No", "2:Maybe"])
	})

	it("gives duplicated buttons the export values of their originals", () => {
		const doc = optionsPdf([0, 1, 1])

		op(doc, "Duplicate", () => duplicatePages(doc, [1]))
		expect(exported(doc, 1)).toEqual(["1:No", "2:Maybe"])
		expect(exported(doc, 2)).toEqual(["1:No", "2:Maybe"])
	})

	// The export value of the button each page shows as chosen.
	function chosen(doc: mupdf.PDFDocument): (string | null)[] {
		return Array.from({ length: doc.countPages() }, (_, index) => {
			const fields = readPageFields(doc.loadPage(index), index)

			return fields.find(({ widget }) => doc.newIndirect(widget).get("AS").asName() !== "Off")?.exportValue ?? null
		})
	}

	function choose(doc: mupdf.PDFDocument, pageIndex: number, option: string): void {
		const page = doc.loadPage(pageIndex)
		const found = readPageFields(page, pageIndex).find(entry => entry.exportValue === option)

		if (found === undefined) throw new Error(`no button ${option}`)

		setFieldValue(doc, page, pageIndex, found.widget, { kind: "radio" })
	}

	// Page 1 holds Yes, page 2 No and Maybe, page 3 a copy of page 2: the copies have their originals' on states.
	function repeatedPdf(): mupdf.PDFDocument {
		const doc = optionsPdf([0, 1, 1])

		op(doc, "Duplicate", () => duplicatePages(doc, [1]))
		op(doc, "Choose", () => choose(doc, 1, "Maybe"))

		return doc
	}

	function expectTogether(doc: mupdf.PDFDocument): void {
		expect(exported(doc, 0)).toEqual(["0:No", "1:Maybe"])
		expect(exported(doc, 1)).toEqual(["0:No", "1:Maybe"])
		expect(chosen(doc)).toEqual(["Maybe", "Maybe"])

		for (const option of ["No", "Maybe"]) {
			choose(doc, 0, option)
			expect(chosen(doc)).toEqual([option, option])
			expect(chosen(open(save(doc)))).toEqual([option, option])
		}
	}

	it("keeps buttons chosen in unison together when a page of their group is deleted", () => {
		const doc = repeatedPdf()

		op(doc, "Delete pages", () => deletePages(doc, [0]))
		expectTogether(doc)
	})

	it("keeps buttons chosen in unison together when some pages of their group are copied", () => {
		expectTogether(extractDocument(mupdf, repeatedPdf(), [1, 2]).document)
	})

	it("keeps an on state another button still has the new name of", () => {
		const doc = optionsPdf([0, 1, 1])

		op(doc, "Duplicate", () => duplicatePages(doc, [0]))
		op(doc, "Choose", () => choose(doc, 0, "Yes"))
		// The copy of Yes stays, last in the group, with the state "0".
		op(doc, "Delete pages", () => deletePages(doc, [0]))
		expect(chosen(doc)).toEqual(["Yes", null])
		expect(exported(doc, 1)).toEqual(["1:No", "2:Maybe"])
		choose(doc, 1, "No")
		expect(chosen(doc)).toEqual([null, "No"])
	})

	it("keeps buttons chosen in unison together when one button is deleted", () => {
		const doc = repeatedPdf()
		const page = doc.loadPage(0)

		op(doc, "Delete field", () => deleteFormField(doc, page, page.getWidgets()[0]?.getObject().asIndirect() ?? 0))
		op(doc, "Delete pages", () => deletePages(doc, [0]))
		expectTogether(doc)
	})
})

describe("calculations in extracted forms", () => {
	// "a" and "b" on page 1, "order.total" (their sum) and "note" on page 2, "double" (the total twice) on page 2.
	function calculatedPdf(): mupdf.PDFDocument {
		return formPdf(3, (doc, widget, form) => {
			const field = (page: number, row: number, name: string, value: string, extra: Record<string, unknown> = {}) =>
				widget(page, row, { FT: "Tx", T: doc.newString(name), V: doc.newString(value), DA: doc.newString(FORM_DEFAULTS), ...extra })
			const order = doc.addObject({ T: doc.newString("order") })
			const total = field(1, 0, "total", "10", { AA: sum(doc, ["a", "b"]), Parent: order })
			const note = field(1, 1, "note", "")
			const double = field(1, 2, "double", "20", { AA: sum(doc, ["order.total", "order"]) })
			const last = field(2, 0, "last", "20", { AA: sum(doc, ["double"]) })

			order.put("Kids", [total])

			for (const root of [field(0, 0, "a", "4"), field(0, 1, "b", "6"), order, note, double, last]) form.get("Fields").push(root)

			form.put("CO", [total, double, last])
		})
	}

	it("recalculates in the source's order after a save", () => {
		const doc = open(save(extractDocument(mupdf, calculatedPdf(), [0, 1]).document))

		expect(root(doc).get("AcroForm", "CO").length).toBe(2)
		expect(hasFormScripts(doc)).toBe(false)
		enter(doc, 0, "a", "14")
		expect(values(doc)).toEqual([
			["a=14", "b=6"],
			["order.total=20", "note=", "double=40"]
		])
		expect(doc.countPages()).toBe(2)
	})

	it("leaves a total whose fields stayed behind as it is", () => {
		const { document } = extractDocument(mupdf, calculatedPdf(), [1])

		expect(root(document).get("AcroForm", "CO").length).toBe(1)
		enter(document, 0, "note", "x")
		expect(values(document)).toEqual([["order.total=10", "note=x", "double=20"]])
		expect(
			root(extractDocument(mupdf, calculatedPdf(), [0]).document)
				.get("AcroForm", "CO")
				.isNull()
		).toBe(true)
	})

	it("reads the form once for the files of a split, and again once it changed", () => {
		// The total of a page adds up its own two fields; page 1 also shows one over the fields of page 2.
		const count = 20
		const doc = formPdf(count, (made, widget, form) => {
			const order: mupdf.PDFObject[] = []

			for (let page = 0; page < count; page++) {
				const names = ["a", "b"].map(name => `${name}${String(page)}`)
				const total = (row: number, name: string, of: readonly string[]): mupdf.PDFObject =>
					widget(page, row, { FT: "Tx", T: made.newString(name), DA: made.newString(FORM_DEFAULTS), AA: sum(made, of) })
				const inputs = names.map((name, row) => widget(page, row, { FT: "Tx", T: made.newString(name) }))
				const totals = [total(2, `total${String(page)}`, names), ...(page === 0 ? [total(3, "far", ["a1"])] : [])]

				for (const field of [...inputs, ...totals]) form.get("Fields").push(field)

				order.push(...totals)
			}

			form.put("CO", order)
		})
		const reads = vi.spyOn(mupdf.PDFObject.prototype, "get")
		const extract = (page: number, revision: number): { readonly calculated: number; readonly reads: number } => {
			reads.mockClear()

			const { document } = extractDocument(mupdf, doc, [page], revision)
			const read = reads.mock.calls.length

			return { calculated: root(document).get("AcroForm", "CO").length, reads: read }
		}

		try {
			const first = extract(1, 1)
			const second = extract(2, 1)

			expect(first.calculated).toBe(1)
			expect(second.calculated).toBe(1)
			// The first reads all 61 fields, the second only those it copies.
			expect(first.reads - second.reads).toBeGreaterThan(61)
			expect(extract(0, 1).calculated).toBe(1)

			// Without the field page 2 had, nothing the far total adds up is left behind.
			op(doc, "Delete pages", () => deletePages(doc, [1]))
			expect(extract(0, 2).calculated).toBe(2)
		} finally {
			reads.mockRestore()
		}
	})

	it("adds no calculation order for pages of another file", () => {
		const doc = open(makeOrganisedPdf())

		op(doc, "Insert from file", () => insertPagesFrom(doc, calculatedPdf(), [0, 1], 0))
		expect(root(doc).get("AcroForm", "CO").isNull()).toBe(true)
	})
})

describe("annotations of a duplicated page", () => {
	const NOW = new Date(Date.UTC(2020, 0, 1))

	function annotated(): mupdf.PDFDocument {
		const doc = new mupdf.PDFDocument()

		doc.insertPage(-1, doc.addPage([0, 0, 300, 300], 0, doc.newDictionary(), ""))

		const page = doc.loadPage(0)
		const square = page.createAnnotation("Square")
		const box = page.createAnnotation("FreeText")

		square.setRect([20, 20, 120, 80])
		square.setColor([0, 0, 1])
		square.setBorderWidth(2)
		square.update()
		box.setRect([20, 150, 200, 200])
		box.setDefaultAppearance("Helv", 18, [0])
		box.setContents("Original")
		box.update()
		page.destroy()

		return doc
	}

	const live = (): mupdf.PDFDocument => {
		const doc = annotated()

		doc.enableJournal()

		return doc
	}

	// Each edited on one of the two pages; the other keeps its look, dictionaries included.
	it.each([
		["made here", 1, live],
		["read from a file", 1, () => open(save(annotated()))],
		["read from a file", 0, () => open(save(annotated()))]
	] as const)("changes only the page edited (%s, page %i)", (_origin, edited, make) => {
		const doc = make()

		op(doc, "Duplicate", () => duplicatePages(doc, [0]))

		const other = 1 - edited
		const before = drawn(doc.loadPage(other))
		const ids = doc
			.loadPage(edited)
			.getAnnotations()
			.map(annotation => annotation.getObject().asIndirect())

		expect(drawn(doc.loadPage(edited))).toBe(before)

		op(doc, "Style", () => {
			setAnnotationStyle(doc, { page: edited, id: ids[0] ?? 0 }, { color: [1, 0, 0], width: 9 }, NOW)
		})
		op(doc, "Text", () => {
			setAnnotationText(doc, { page: edited, id: ids[1] ?? 0 }, "Changed", NOW)
		})

		expect(drawn(doc.loadPage(edited))).not.toBe(before)
		expect(drawn(doc.loadPage(other))).toBe(before)
		expect(doc.findPage(other).get("Annots").get(0).get("BS", "W").asNumber()).toBe(2)

		const pages = looks(doc)

		doc.undo()
		doc.undo()
		expect(looks(doc)).toEqual([before, before])
		doc.redo()
		doc.redo()
		expect(looks(open(save(doc)))).toEqual(pages)
	})
})

describe("look of copied pages", () => {
	it("keeps the transparency group a page blends in", () => {
		const doc = new mupdf.PDFDocument()
		const page = doc.addPage(
			[0, 0, 20, 20],
			0,
			doc.addObject({ ExtGState: { G: { BM: "Multiply", ca: 0.5 } } }),
			"1 1 0 rg 0 0 20 20 re f /G gs 0 0.5 1 rg 0 0 20 20 re f"
		)

		page.put("Group", { S: "Transparency", CS: "DeviceCMYK" })
		doc.insertPage(-1, page)

		const source = open(save(doc))
		const target = open(makeOtherPdf())
		const [expected] = looks(source)

		page.delete("Group")
		expect(drawn(doc.loadPage(0))).not.toBe(expected)
		op(target, "Insert from file", () => insertPagesFrom(target, source, [0], 0))

		expect(looks(extractDocument(mupdf, source, [0]).document)).toEqual([expected])
		expect(looks(target)[0]).toBe(expected)
	})

	// Its left half drawn in a hidden layer, its right half in a shown one.
	function layered(names: readonly [string, string], baseOff: boolean): mupdf.PDFDocument {
		const doc = new mupdf.PDFDocument()
		const [hidden, shown] = names.map(name => doc.addObject({ Type: "OCG", Name: doc.newString(name) }))

		doc.insertPage(
			-1,
			doc.addPage(
				[0, 0, 20, 10],
				0,
				doc.addObject({ Properties: { H: hidden, S: shown } }),
				"/OC /H BDC 1 0 0 rg 0 0 10 10 re f EMC /OC /S BDC 0 0 1 rg 10 0 10 10 re f EMC"
			)
		)
		root(doc).put("OCProperties", { OCGs: [hidden, shown], D: baseOff ? { BaseState: "OFF", ON: [shown] } : { OFF: [hidden] } })

		return open(save(doc))
	}

	function halves(doc: mupdf.PDFDocument, page: number): number[][] {
		const pixmap = doc.loadPage(page).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true)
		const samples = pixmap.getPixels()
		const pixel = (x: number): number[] => [...samples.slice(5 * pixmap.getStride() + x * 3, 5 * pixmap.getStride() + x * 3 + 3)]

		return [pixel(5), pixel(15)]
	}

	const HALVES = [
		[255, 255, 255],
		[0, 0, 255]
	]

	it.each([
		["without layers", false, () => open(makeOtherPdf()), 0],
		["with layers", true, () => layered(["Own hidden", "Own shown"], false), 2],
		["with layers off by default", false, () => layered(["Own hidden", "Own shown"], true), 2]
	] as const)("keeps an inserted page's layers hidden and shown in a document %s", (_target, baseOff, make, own) => {
		const doc = make()
		const source = layered(["Answers", "Questions"], baseOff)

		op(doc, "Insert from file", () => insertPagesFrom(doc, source, [0], 1))
		doc.undo()
		expect(own === 0 ? root(doc).get("OCProperties").isNull() : root(doc).get("OCProperties", "OCGs").length === own).toBe(true)
		doc.redo()

		const reopened = open(save(doc))
		const properties = root(reopened).get("OCProperties")

		expect(halves(reopened, 1)).toEqual(HALVES)

		if (own > 0) expect(halves(reopened, 0)).toEqual(HALVES)

		expect(properties.get("OCGs").length).toBe(own + 2)
		expect(properties.get("D", "Order").length).toBe(own + 2)
	})
})
