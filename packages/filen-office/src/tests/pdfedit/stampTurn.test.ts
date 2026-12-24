import * as mupdf from "mupdf"
import { describe, expect, it } from "vitest"
import type { PdfRect } from "../../core/pdfedit/annotations"
import { parseXfdf, writeXfdf } from "../../core/pdfedit/xfdf"
import {
	addImageStamp,
	addPresetStamp,
	importXfdf,
	moveAnnotation,
	readXfdfPage,
	resizeAnnotation,
	setAnnotationStyle,
	setAnnotationText,
	withPageScope
} from "../../dom/pdfedit/annotations"
import { placeVisualSignature } from "../../dom/pdfedit/fillSign"

// Stamps on pages with /Rotate: upright as the reader sees the page when placed, and turned as they were after every
// later change (MuPDF draws a stamp anew unturned, and a named stamp in a box fitted to it unturned).

const NOW = new Date(Date.UTC(2026, 0, 2, 3, 4, 5))
const LATER = new Date(Date.UTC(2026, 0, 3, 3, 4, 5))
const AUTHOR = "Ann Lee"
const ROTATIONS = [0, 90, 180, 270] as const
const BOX: PdfRect = [100, 200, 280, 260]

const COLORS: Readonly<Record<string, readonly [number, number, number]>> = {
	red: [255, 0, 0],
	green: [0, 255, 0],
	blue: [0, 0, 255],
	black: [0, 0, 0]
}
const UPRIGHT = ["red", "green", "blue", "black"]

// 90 x 30, a colour per quarter: red, green over blue, black.
function picture(): Uint8Array {
	const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 90, 30], false)
	const pixels = pixmap.getPixels()

	for (let y = 0; y < 30; y++)
		for (let x = 0; x < 90; x++)
			pixels.set(COLORS[UPRIGHT[(y < 15 ? 0 : 2) + (x < 45 ? 0 : 1)] ?? ""] ?? [], y * pixmap.getStride() + x * 3)

	const png = pixmap.asPNG().slice()

	pixmap.destroy()

	return png
}

const PNG = picture()

function open(bytes: Uint8Array): mupdf.PDFDocument {
	const document = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

	if (document === null) throw new Error("not a PDF")

	return document
}

function pdf(rotation: (typeof ROTATIONS)[number]): mupdf.PDFDocument {
	const document = new mupdf.PDFDocument()

	document.insertPage(-1, document.addPage([0, 0, 595, 842], rotation, document.newDictionary(), ""))

	return document
}

function save(document: mupdf.PDFDocument): Uint8Array {
	return document.saveToBuffer("garbage=compact,compress").asUint8Array().slice()
}

function only(document: mupdf.PDFDocument): mupdf.PDFAnnotation {
	const [annotation] = document.loadPage(0).getAnnotations()

	if (annotation === undefined) throw new Error("no annotation")

	return annotation
}

function refOf(document: mupdf.PDFDocument): { page: number; id: number } {
	return { page: 0, id: only(document).getObject().asIndirect() }
}

function nameOfPixel([r = 0, g = 0, b = 0]: readonly number[]): string {
	for (const [name, color] of Object.entries(COLORS))
		if (color.every((value, index) => Math.abs(value - ([r, g, b][index] ?? 0)) < 40)) return name

	return [r, g, b].join("/")
}

// The colours in the quarters of `box` as the reader sees the page: top left, top right, bottom left, bottom right.
function quarters(bytes: Uint8Array, box: PdfRect): string[] {
	const document = open(bytes)
	const pixmap = document.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true)
	const pixels = pixmap.getPixels()
	const [x0, y0, x1, y1] = box
	const out = [
		[0.1, 0.15],
		[0.9, 0.15],
		[0.1, 0.85],
		[0.9, 0.85]
	].map(([fx = 0, fy = 0]) => {
		const x = Math.floor(x0 + fx * (x1 - x0)) - pixmap.getX()
		const y = Math.floor(y0 + fy * (y1 - y0)) - pixmap.getY()
		const at = y * pixmap.getStride() + x * pixmap.getNumberOfComponents()

		return nameOfPixel([...pixels.subarray(at, at + 3)])
	})

	pixmap.destroy()
	document.destroy()

	return out
}

function matrixOf(document: mupdf.PDFDocument): string {
	return only(document).getObject().get("AP", "N", "Matrix").toString()
}

function near(a: readonly number[], b: readonly number[]): void {
	expect(a).toHaveLength(b.length)
	a.forEach((value, index) => {
		expect(value).toBeCloseTo(b[index] ?? Number.NaN, 1)
	})
}

// `box` less what a 190 x 50 stamp leaves free in it, as the reader sees it.
function presetBox([x0, y0, x1, y1]: PdfRect): PdfRect {
	const scale = Math.min((x1 - x0) / 190, (y1 - y0) / 50)
	const [w, h] = [190 * scale, 50 * scale]
	const [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2]

	return [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2]
}

function shifted([x0, y0, x1, y1]: PdfRect, dx: number, dy: number): PdfRect {
	return [x0 + dx, y0 + dy, x1 + dx, y1 + dy]
}

const PLACE = {
	"an image stamp": (document: mupdf.PDFDocument) => {
		addImageStamp(mupdf, document, { page: 0, author: AUTHOR, now: NOW, rect: BOX, image: PNG })
	},
	"a picture signature": (document: mupdf.PDFDocument) => {
		placeVisualSignature(
			mupdf,
			document.loadPage(0),
			{ kind: "image", png: PNG, width: 90, height: 30 },
			{ box: BOX, role: "signature", author: AUTHOR, date: NOW }
		)
	}
}

describe.each(ROTATIONS)("stamps on a page turned by %i", rotation => {
	it.each(Object.entries(PLACE))("%s is upright when placed, and stays so when changed", (_, place) => {
		const document = pdf(rotation)

		withPageScope(document, () => {
			place(document)
		})

		expect(quarters(save(document), BOX)).toEqual(UPRIGHT)

		const ref = refOf(document)
		const moved = shifted(BOX, 30, 40)
		const resized: PdfRect = [60, 300, 330, 390]

		withPageScope(document, () => moveAnnotation(document, ref, 30, 40, LATER))
		near(only(document).getRect(), moved)
		expect(quarters(save(document), moved)).toEqual(UPRIGHT)

		withPageScope(document, () => resizeAnnotation(document, ref, resized, LATER))
		near(only(document).getRect(), resized)
		expect(quarters(save(document), resized)).toEqual(UPRIGHT)

		withPageScope(document, () => setAnnotationText(document, ref, "A note", LATER))
		expect(quarters(save(document), resized)).toEqual(UPRIGHT)

		withPageScope(document, () => setAnnotationStyle(document, ref, { opacity: 0.99 }, LATER))
		expect(quarters(save(document), resized)).toEqual(UPRIGHT)

		// In a file opened again too.
		const reopened = open(save(document))

		withPageScope(reopened, () => moveAnnotation(reopened, refOf(reopened), -30, 0, LATER))
		expect(quarters(save(reopened), shifted(resized, -30, 0))).toEqual(UPRIGHT)
	})

	it("a named stamp fills its box upright, and keeps its size when changed", () => {
		const document = pdf(rotation)
		const flat = pdf(0)
		const ink = (bytes: Uint8Array, box: PdfRect): number[] => {
			const opened = open(bytes)
			const [x0, y0, x1, y1] = box
			const page = opened.loadPage(0)
			const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true)
			const pixels = pixmap.getPixels()
			const cells = Array.from({ length: 24 }, () => 0)

			// How much ink each cell of a 12 x 2 grid over the box holds.
			for (let y = Math.ceil(y0); y < Math.floor(y1); y++)
				for (let x = Math.ceil(x0); x < Math.floor(x1); x++) {
					const cell = Math.floor(((y - y0) / (y1 - y0)) * 2) * 12 + Math.floor(((x - x0) / (x1 - x0)) * 12)

					cells[cell] = (cells[cell] ?? 0) + 255 - (pixels[y * pixmap.getStride() + x * 3 + 1] ?? 0)
				}

			pixmap.destroy()
			opened.destroy()

			return cells
		}
		const same = (a: readonly number[], b: readonly number[]): void => {
			const total = b.reduce((sum, value) => sum + value, 0)

			expect(total).toBeGreaterThan(10_000)
			expect(a.reduce((sum, value, index) => sum + Math.abs(value - (b[index] ?? 0)), 0) / total).toBeLessThan(0.1)
		}
		const step = (change: (pdf: mupdf.PDFDocument) => void, box: PdfRect): void => {
			for (const target of [document, flat])
				withPageScope(target, () => {
					change(target)
				})

			near(only(document).getRect(), box)
			same(ink(save(document), box), ink(save(flat), box))
		}

		step(target => {
			addPresetStamp(target, { page: 0, author: AUTHOR, now: NOW, rect: BOX, name: "Approved" })
		}, presetBox(BOX))

		const moved = shifted(presetBox(BOX), 30, 40)
		const resized: PdfRect = [60, 300, 330, 390]

		step(target => moveAnnotation(target, refOf(target), 30, 40, LATER), moved)
		step(target => setAnnotationText(target, refOf(target), "A note", LATER), moved)
		step(target => setAnnotationStyle(target, refOf(target), { opacity: 0.99 }, LATER), moved)
		step(target => resizeAnnotation(target, refOf(target), resized, LATER), presetBox(resized))
	})

	it("stamps come out of an XFDF round trip as they went in", () => {
		const source = pdf(rotation)
		const preset: PdfRect = [100, 400, 290, 450]

		withPageScope(source, () => {
			PLACE["an image stamp"](source)
			addPresetStamp(source, { page: 0, author: AUTHOR, now: NOW, rect: preset, name: "Approved" })
		})

		const target = pdf(rotation)
		const xfdf = writeXfdf(
			withPageScope(source, () => readXfdfPage(source, 0)),
			null
		)

		expect(withPageScope(target, () => importXfdf(target, parseXfdf(xfdf), NOW))).toEqual([0])
		expect(quarters(save(target), BOX)).toEqual(UPRIGHT)

		const [image, named] = target.loadPage(0).getAnnotations()
		const [, original] = source.loadPage(0).getAnnotations()

		near(image?.getRect() ?? [], BOX)
		near(named?.getRect() ?? [], preset)
		expect(named?.getObject().get("AP", "N", "Matrix").toString()).toBe(original?.getObject().get("AP", "N", "Matrix").toString())
	})
})

describe("stamps that turn with their page", () => {
	it("leaves the appearance of a stamp on an unturned page as MuPDF writes it", () => {
		const document = pdf(0)

		withPageScope(document, () => {
			PLACE["an image stamp"](document)
		})
		expect(matrixOf(document)).toBe("[1 0 0 1 0 0]")
	})

	it("keeps a stamp turned as it was when its page was turned after it was placed", () => {
		const document = pdf(0)

		withPageScope(document, () => {
			PLACE["an image stamp"](document)
			addPresetStamp(document, { page: 0, author: AUTHOR, now: NOW, rect: [100, 400, 290, 450], name: "Approved" })
		})
		document.findPage(0).put("Rotate", 90)

		const turned = open(save(document))
		const before = only(turned).getRect()
		// Turned clockwise with its page: the picture's left side is on top.
		const lying = ["blue", "red", "black", "green"]

		expect(quarters(save(turned), before)).toEqual(lying)

		withPageScope(turned, () => moveAnnotation(turned, refOf(turned), 20, 30, LATER))
		near(only(turned).getRect(), shifted(before, 20, 30))
		expect(quarters(save(turned), shifted(before, 20, 30))).toEqual(lying)

		// So does an XFDF import of both.
		const target = pdf(90)
		const entries = parseXfdf(
			writeXfdf(
				withPageScope(turned, () => readXfdfPage(turned, 0)),
				null
			)
		)

		withPageScope(target, () => importXfdf(target, entries, NOW))
		expect(quarters(save(target), only(target).getRect())).toEqual(lying)

		for (const [index, annotation] of target.loadPage(0).getAnnotations().entries())
			near(annotation.getRect(), turned.loadPage(0).getAnnotations()[index]?.getRect() ?? [])
	})

	it("draws a stamp a file names but does not draw upright, unless it lies across the page", () => {
		const target = pdf(90)
		// User space: the first stands on its side, upright as the reader sees the page; the second does not.
		const entries = parseXfdf(`<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<stamp page="0" rect="100,100,150,290" icon="Approved" name="a"/>
<stamp page="0" rect="300,100,490,150" icon="Approved" name="b"/>
</annots></xfdf>`)

		withPageScope(target, () => importXfdf(target, entries, NOW))
		expect(
			target
				.loadPage(0)
				.getAnnotations()
				.map(annotation => annotation.getObject().get("AP", "N", "Matrix").toString())
		).toEqual(["[0 1 -1 0 0 0]", "[1 0 0 1 0 0]"])
		expect(readXfdfPage(target, 0).map(entry => entry.rect.map(Math.round))).toEqual([
			[100, 100, 150, 290],
			[300, 100, 490, 150]
		])
	})

	it.each([0, 180] as const)("keeps the size of a named stamp whose page was turned from 90 to %i after it was placed", rotation => {
		const source = pdf(90)
		const target = pdf(rotation)

		withPageScope(source, () => {
			addPresetStamp(source, { page: 0, author: AUTHOR, now: NOW, rect: BOX, name: "Approved" })
		})
		source.findPage(0).put("Rotate", rotation)

		const turned = open(save(source))
		// The last does not have a named stamp's shape: it stays drawn as the page is.
		const entries = parseXfdf(
			writeXfdf(
				withPageScope(turned, () => readXfdfPage(turned, 0)),
				null
			).replace("</annots>", '<stamp page="0" rect="300,100,350,250" icon="Approved" name="b"/></annots>')
		)

		withPageScope(target, () => importXfdf(target, entries, NOW))

		const [stamp, tall] = target.loadPage(0).getAnnotations()

		near(stamp?.getRect() ?? [], only(turned).getRect())
		expect(stamp?.getObject().get("AP", "N", "Matrix").toString()).toBe(matrixOf(turned))
		expect(tall?.getObject().get("AP", "N", "Matrix").toString()).toBe(rotation === 0 ? "[1 0 0 1 0 0]" : "[-1 0 0 -1 0 0]")
	})

	it.each([90, 180, 270] as const)(
		"leaves a named stamp unturned that a viewer keeps upright itself, on a page turned by %i",
		rotation => {
			const target = pdf(rotation)
			const entries = parseXfdf(`<xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
<stamp page="0" rect="300,300,350,490" icon="Approved" flags="print,norotate" name="a"/>
<stamp page="0" rect="300,300,350,490" icon="Approved" flags="print" name="b"/>
</annots></xfdf>`)

			withPageScope(target, () => importXfdf(target, entries, NOW))

			const [kept, turned] = target
				.loadPage(0)
				.getAnnotations()
				.map(annotation => annotation.getObject().get("AP", "N", "Matrix").toString())

			expect(kept).toBe("[1 0 0 1 0 0]")
			expect(turned).not.toBe(kept)
		}
	)

	it("keeps another program's drawing and its box", () => {
		const document = pdf(90)
		const content = "1 0 0 rg 0 0 45 30 re f 0 0 1 rg 45 0 45 30 re f"
		const form = document.addStream(content, { Type: "XObject", Subtype: "Form", BBox: [0, 0, 90, 30], Matrix: [0, 1, -1, 0, 0, 0] })
		const stamp = document.addObject({ Type: "Annot", Subtype: "Stamp", F: 4, Rect: [300, 100, 330, 200], AP: { N: form } })

		document.findPage(0).put("Annots", [stamp])

		const opened = open(save(document))
		const before = only(opened).getRect()

		withPageScope(opened, () => moveAnnotation(opened, refOf(opened), 10, 20, LATER))
		near(only(opened).getRect(), shifted(before, 10, 20))
		expect(matrixOf(opened)).toBe("[0 1 -1 0 0 0]")
		expect(only(opened).getObject().get("AP", "N").readStream().asString()).toBe(content)
	})

	it("undoes and redoes a change of a turned stamp", () => {
		const document = pdf(90)
		const step = (label: string, change: () => void): void => {
			document.beginOperation(label)
			withPageScope(document, change)
			document.endOperation()
		}

		document.enableJournal()
		step("place", () => {
			PLACE["an image stamp"](document)
		})
		step("move", () => {
			moveAnnotation(document, refOf(document), 30, 40, LATER)
		})

		const moved = shifted(BOX, 30, 40)

		document.undo()
		expect(quarters(save(document), BOX)).toEqual(UPRIGHT)
		document.redo()
		expect(quarters(save(document), moved)).toEqual(UPRIGHT)
	})
})
