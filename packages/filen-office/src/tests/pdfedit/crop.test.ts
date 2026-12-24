import { describe, expect, it, vi } from "vitest"
import * as mupdf from "mupdf"
import { contentBounds, cropPages, cropPagesToContent, outsideCropRects } from "../../dom/pdfedit/pages"
import { openPdf } from "../docxPdfFixtures"
import { makeMarginsPdf } from "./pageFixtures"

// The visible box of a page in view space.
function pageBounds(doc: mupdf.PDFDocument, page: number): [number, number, number, number] {
	const loaded = doc.loadPage(page)

	try {
		const [x0, y0, x1, y1] = loaded.getBounds()

		return [x0, y0, x1, y1]
	} finally {
		loaded.destroy()
	}
}

// Crop on a live document: /CropBox through setPageBox in view space (rotation applied), the content bounds behind
// "Remove white margins", and the outside regions handed to redaction; saved files reopened in MuPDF and pdf.js.

function open(bytes: Uint8Array): mupdf.PDFDocument {
	const doc = mupdf.Document.openDocument(bytes, "application/pdf").asPDF()

	if (doc === null) throw new Error("not a PDF")

	doc.enableJournal()

	return doc
}

function op<T>(doc: mupdf.PDFDocument, run: () => T): T {
	doc.beginOperation("Crop")

	const result = run()

	doc.endOperation()

	return result
}

// A 600 × 800 pt page drawing `content` with the resources given.
function drawnPage(content: string, resources: (doc: mupdf.PDFDocument) => Record<string, unknown>): mupdf.PDFDocument {
	const doc = new mupdf.PDFDocument()

	doc.insertPage(-1, doc.addPage([0, 0, 600, 800], 0, doc.addObject(resources(doc)), content))

	return open(doc.saveToBuffer("").asUint8Array().slice())
}

function roundedContent(doc: mupdf.PDFDocument): readonly number[] | null {
	const page = doc.loadPage(0)

	try {
		return contentBounds(mupdf, page)?.map(Math.round) ?? null
	} finally {
		page.destroy()
	}
}

// A page with the tiling pattern P1 (its cell drawn by `cell`, inside `box`) and the pattern P2 whose cell paints with
// P1.
function patternPage(content: string, cell: string, box: readonly number[], extra: Record<string, unknown> = {}): mupdf.PDFDocument {
	return drawnPage(content, doc => {
		const tiling = {
			Type: "Pattern",
			PatternType: 1,
			PaintType: 1,
			TilingType: 1
		}
		const P1 = doc.addStream(cell, { ...tiling, BBox: box, XStep: box[2], YStep: box[3], Resources: {}, ...extra })
		const P2 = doc.addStream("/Pattern cs /P1 scn 0 0 40 40 re f", {
			...tiling,
			BBox: [0, 0, 50, 50],
			XStep: 50,
			YStep: 50,
			Resources: { Pattern: { P1 } }
		})

		return { Pattern: { P1, P2 } }
	})
}

async function pdfjsView(bytes: Uint8Array, page: number): Promise<readonly number[]> {
	const pdf = await openPdf(bytes)
	const view = (await pdf.getPage(page)).view

	await pdf.loadingTask.destroy()

	return view
}

describe("crop", () => {
	it("crops by margins in view space and undoes", async () => {
		const doc = open(makeMarginsPdf())
		const result = op(doc, () => cropPages(doc, [0, 1], { left: 10, top: 20, right: 30, bottom: 40 }))

		expect([...result.touched]).toEqual([0, 1])
		expect(pageBounds(doc, 0)).toEqual([0, 0, 555, 782])
		// The crop box in PDF space: y up, so the top margin comes off y1.
		expect(doc.findPage(0).get("CropBox").toString()).toBe("[10 40 565 822]")

		doc.undo()
		expect(pageBounds(doc, 0)).toEqual([0, 0, 595, 842])
		doc.redo()
		expect(await pdfjsView(doc.saveToBuffer("garbage=compact").asUint8Array().slice(), 1)).toEqual([10, 40, 565, 822])
	})

	it("takes the margins as the page shows them on a rotated page", () => {
		const doc = open(makeMarginsPdf())

		op(doc, () => {
			doc.findPage(0).put("Rotate", 90)
		})
		op(doc, () => cropPages(doc, [0], { left: 10, top: 0, right: 0, bottom: 0 }))

		// Rotated 90° clockwise, the shown left edge is the PDF's bottom edge (y0).
		expect(doc.findPage(0).get("CropBox").toString()).toBe("[0 10 595 842]")
		expect(pageBounds(doc, 0)).toEqual([0, 0, 832, 595])
	})

	it("leaves pages alone when the margins would leave too little", () => {
		const doc = open(makeMarginsPdf())
		const result = op(doc, () => cropPages(doc, [0], { left: 300, top: 0, right: 290, bottom: 0 }))

		expect(result.touched).toEqual([])
		expect(doc.findPage(0).get("CropBox").isNull()).toBe(true)
	})

	it("finds the content bounds without the white background, and crops to them", () => {
		const doc = open(makeMarginsPdf())

		expect(contentBounds(mupdf, doc.loadPage(0))).toEqual([200, 300, 400, 500])
		expect(contentBounds(mupdf, doc.loadPage(1))).toBeNull()

		const result = op(doc, () => cropPagesToContent(mupdf, doc, [0, 1], 4))

		// The blank page keeps its box.
		expect([...result.touched]).toEqual([0])
		expect(pageBounds(doc, 0)).toEqual([0, 0, 208, 208])
	})

	it("detaches the shadings MuPDF lends, so collecting their wrappers releases nothing", () => {
		const doc = drawnPage("q 100 200 300 400 re W n /S0 sh Q", () => ({
			Shading: {
				S0: {
					ShadingType: 2,
					ColorSpace: "DeviceRGB",
					Coords: [100, 0, 400, 0],
					Extend: [true, true],
					Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 }
				}
			}
		}))
		// Every MuPDF wrapper registers itself with its class's finalizer.
		const register = vi.spyOn(FinalizationRegistry.prototype, "register")
		const unregister = vi.spyOn(FinalizationRegistry.prototype, "unregister")

		try {
			expect(contentBounds(mupdf, doc.loadPage(0))).toEqual([100, 200, 400, 600])

			const lent = register.mock.calls.map(([target]) => target).filter(target => target instanceof mupdf.Shade)

			expect(lent.map(shade => shade.pointer)).toEqual([0])
			expect(unregister.mock.calls.filter(([token]) => token === lent[0])).toHaveLength(1)
		} finally {
			register.mockRestore()
			unregister.mockRestore()
		}
	})

	it("counts spot inks at full tint and skips them at none", () => {
		const spot = (doc: mupdf.PDFDocument): Record<string, unknown> => {
			const tint = (inks: number): mupdf.PDFObject =>
				doc.addStream(inks === 1 ? "{ 0 0 0 }" : "{ 0 0 }", {
					FunctionType: 4,
					Domain: Array.from({ length: inks * 2 }, (_, at) => at % 2),
					Range: [0, 1, 0, 1, 0, 1, 0, 1]
				})

			return {
				ColorSpace: {
					One: [doc.newName("Separation"), doc.newName("Spot"), doc.newName("DeviceCMYK"), tint(1)],
					Two: [doc.newName("DeviceN"), [doc.newName("SpotA"), doc.newName("SpotB")], doc.newName("DeviceCMYK"), tint(2)]
				}
			}
		}
		const box = "0 g 200 300 100 100 re f "

		expect(roundedContent(drawnPage(`${box}/One cs 1 scn 50 700 500 20 re f`, spot))).toEqual([50, 80, 550, 500])
		expect(roundedContent(drawnPage(`${box}/Two cs 1 1 scn 50 700 500 20 re f`, spot))).toEqual([50, 80, 550, 500])
		expect(roundedContent(drawnPage(`${box}/One cs 0 scn 0 0 600 800 re f`, spot))).toEqual([200, 400, 300, 500])
		expect(roundedContent(drawnPage(`${box}/Two cs 0 0 scn 0 0 600 800 re f`, spot))).toEqual([200, 400, 300, 500])
	})

	it("bounds a pattern fill by the shape it fills, whatever the pattern's matrix", () => {
		const hatch = "0 0 1 RG 0 0 m 8 8 l S"
		const cell = [0, 0, 8, 8]
		const fill = "/Pattern cs /P1 scn 50 500 500 200 re f "
		const text = "0 g 200 300 100 100 re f "

		expect(roundedContent(patternPage(fill + text, hatch, cell))).toEqual([50, 100, 550, 500])
		expect(roundedContent(patternPage(fill + text, hatch, cell, { Matrix: [0.75, 0, 0, -0.75, 50, 700] }))).toEqual([50, 100, 550, 500])
		expect(roundedContent(patternPage(fill + text, hatch, cell, { Matrix: [0.8, 0.6, -0.6, 0.8, 0, 0] }))).toEqual([50, 100, 550, 500])
		// A cell painted by a pattern of its own, and one painted by a shading.
		expect(roundedContent(patternPage("/Pattern cs /P2 scn 50 500 500 200 re f", hatch, cell))).toEqual([50, 100, 550, 300])
		expect(
			roundedContent(
				patternPage(fill, "/S0 sh", cell, {
					Resources: {
						Shading: {
							S0: {
								ShadingType: 2,
								ColorSpace: "DeviceGray",
								Coords: [0, 0, 8, 0],
								Function: { FunctionType: 2, Domain: [0, 1], C0: [0], C1: [1], N: 1 }
							}
						}
					}
				})
			)
		).toEqual([50, 100, 550, 300])
	})

	it("reads Lab and Indexed colours by their own components", () => {
		const spaces = (doc: mupdf.PDFDocument): Record<string, unknown> => ({
			ColorSpace: {
				Lab: [doc.newName("Lab"), { WhitePoint: [0.9642, 1, 0.8249], Range: [-128, 127, -128, 127] }],
				// 256 palette entries, all black.
				Palette: [doc.newName("Indexed"), doc.newName("DeviceGray"), 255, doc.addStream(new Uint8Array(256), {})]
			}
		})
		const box = "0 g 200 300 100 100 re f "

		expect(roundedContent(drawnPage(`${box}/Lab cs 50 60 60 scn 50 700 500 20 re f`, spaces))).toEqual([50, 80, 550, 500])
		expect(roundedContent(drawnPage(`${box}/Lab cs 100 0 0 scn 0 0 600 800 re f`, spaces))).toEqual([200, 400, 300, 500])
		expect(roundedContent(drawnPage(`${box}/Palette cs 255 scn 50 700 500 20 re f`, spaces))).toEqual([50, 80, 550, 500])
	})

	it("bounds a pattern whose one cell covers the shape by what the cell paints", () => {
		// At this scale rounding makes the shape a hair wider than the cell, so MuPDF tiles it.
		const cell = [0, 0, 2500, 3334]
		const matrix = { Matrix: [0.24, 0, 0, -0.24, 0, 800] }
		const drawing = "400 500 400 400 re f"
		const fill = "/Pattern cs /P1 scn 0 0 600 800 re f"

		expect(roundedContent(patternPage(fill, drawing, cell, matrix))).toEqual([96, 120, 192, 216])
		// A shape past the page, or past the clip around it, reaches cells that never show.
		for (const content of [
			"/Pattern cs /P1 scn -1 -1 602 802 re f",
			"/Pattern cs /P1 scn -10 -10 620 820 re f",
			"0 0 600 800 re W n /Pattern cs /P1 scn -700 -900 2000 2600 re f"
		]) {
			expect(roundedContent(patternPage(content, "100 300 200 200 re f", [0, 0, 600, 800]))).toEqual([100, 300, 300, 500])
		}

		// The cell beside the origin's shows as well, whether the shape or the clip stops there.
		expect(
			roundedContent(
				patternPage("0 0 450 800 re W n /Pattern cs /P1 scn -1 -1 602 802 re f", "100 300 100 200 re f", [0, 0, 300, 800])
			)
		).toEqual([0, 0, 450, 800])
		// Turned by 90 degrees, a page-sized cell is still the only one.
		expect(
			roundedContent(
				patternPage("/Pattern cs /P1 scn -1 -1 602 802 re f", "300 100 200 200 re f", [0, 0, 800, 600], {
					Matrix: [0, 1, -1, 0, 600, 0]
				})
			)
		).toEqual([300, 300, 500, 500])
		// Cells closer together than they are wide overlap: the next one shows too.
		expect(roundedContent(patternPage(fill, drawing, cell, { ...matrix, XStep: 1200 }))).toEqual([0, 0, 600, 800])
		// Inside the cell of a repeating pattern it only marks that pattern as painted.
		expect(roundedContent(patternPage("/Pattern cs /P2 scn 50 500 500 200 re f", "5 5 10 10 re f", [0, 0, 39.99, 39.99]))).toEqual([
			50, 100, 550, 300
		])
	})

	it("ignores a pattern that paints only white", () => {
		const background = "/Pattern cs /P1 scn 0 0 600 800 re f "

		expect(roundedContent(patternPage(background, "1 g 0 0 8 8 re f", [0, 0, 8, 8]))).toBeNull()
		expect(roundedContent(patternPage(`${background}0 g 200 300 100 100 re f`, "1 g 0 0 8 8 re f", [0, 0, 8, 8]))).toEqual([
			200, 400, 300, 500
		])
	})

	it("keeps the clip around a soft-masked object for what follows it", () => {
		const masked = (content: string): mupdf.PDFDocument =>
			drawnPage(content, doc => {
				const state = (body: string, resources: Record<string, unknown>): Record<string, unknown> => ({
					Type: "ExtGState",
					SMask: {
						Type: "Mask",
						S: "Luminosity",
						G: doc.addStream(body, {
							Type: "XObject",
							Subtype: "Form",
							BBox: [0, 0, 600, 800],
							Group: { S: "Transparency", CS: "DeviceGray" },
							Resources: resources
						})
					}
				})
				const plain = state("0.5 g 0 0 600 800 re f", {})

				return {
					ExtGState: { Plain: plain, Nested: state("/Inner gs 0.5 g 0 0 600 800 re f", { ExtGState: { Inner: plain } }) }
				}
			})

		for (const name of ["Plain", "Nested"]) {
			// A masked fill, then one larger than the frame they are clipped to.
			expect(
				roundedContent(masked(`q 200 300 100 100 re W n q /${name} gs 200 300 100 100 re f Q 1 0 0 rg 0 0 600 800 re f Q`))
			).toEqual([200, 400, 300, 500])
			expect(roundedContent(masked(`q 200 300 100 100 re W n /${name} gs 0 0 600 800 re f 0 0 600 800 re f Q`))).toEqual([
				200, 400, 300, 500
			])
		}
	})

	it("returns the media box outside the crop for redaction, crop box included", () => {
		const doc = open(makeMarginsPdf())

		op(doc, () => cropPages(doc, [0], { left: 95, top: 0, right: 0, bottom: 0 }))

		const rects = outsideCropRects(doc, [0], { left: 0, top: 42, right: 0, bottom: 0 })

		// In view space of the cropped page: the media box starts 95 pt left of it.
		expect(rects.get(0)).toEqual([
			[-95, 0, 500, 42],
			[-95, 0 + 42, 0, 842]
		])
	})
})
