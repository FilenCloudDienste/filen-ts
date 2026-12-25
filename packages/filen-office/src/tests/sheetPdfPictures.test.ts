import { inflateSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { DrawingList, IDENTITY, ItemKind } from "../core/drawingml/displayList"
import { DEFAULT_PAGE_SETUP } from "../core/sheet/print/setup"
import type { SheetHeaderImage } from "../core/sheet/print/xlsx"
import type { SheetSessionApi } from "../core/sheet/protocol"
import { exportSheetPdf, type SheetPdfRequest } from "../react/sheet/print/pdfExport"
import { encodePng, inflatedStreams, latin1, ScalingDecoder } from "./pdfWriteFixtures"
import { DRAWINGS, openDrawings, withMedia, wsDr } from "./sheetDrawingsFixtures"
import { nodeFontAssets, pdfBytes } from "./sheetPdfFixtures"
import { buildFixture } from "./xlsxWriteFixtures"

// A sheet's pictures in its PDF: written again when drawn much larger than first, a refused one counted once however
// often it is drawn, and each part's bytes held from the first page that draws it to the last.

const VALUES = { date: "1/2/2026", time: "10:00", file: "book.xlsx", path: "" }

// The picture part image1.png between two cells (columns and rows, 0-based).
function picture(id: number, fromCol: number, fromRow: number, toCol: number, toRow: number): string {
	const marker = (name: string, col: number, row: number): string =>
		`<xdr:${name}><xdr:col>${String(col)}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${String(row)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:${name}>`

	return (
		`<xdr:twoCellAnchor>${marker("from", fromCol, fromRow)}${marker("to", toCol, toRow)}` +
		`<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${String(id)}" name="Picture ${String(id)}"/><xdr:cNvPicPr/></xdr:nvPicPr>` +
		'<xdr:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>' +
		'<xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>' +
		"<xdr:clientData/></xdr:twoCellAnchor>"
	)
}

async function workbook(media: Uint8Array, ...objects: string[]): Promise<SheetSessionApi> {
	const drawing = DRAWINGS.parts?.["xl/drawings/drawing1.xml"]

	if (drawing === undefined) throw new Error("no drawing part")

	const bytes = withMedia(
		buildFixture({ ...DRAWINGS, parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { ...drawing, text: wsDr(...objects) } } }),
		{ "xl/media/image1.png": media }
	)

	return (await openDrawings(bytes)).session
}

// The session with its drawing.media queries counted.
function counting(session: SheetSessionApi): { session: SheetSessionApi; media: () => number } {
	let media = 0
	const counted = new Proxy(session, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target)

			if (property === "query") {
				return (...args: Parameters<SheetSessionApi["query"]>) => {
					if (args[0] === "drawing.media") media++

					return target.query(...args)
				}
			}

			return typeof value === "function" ? value.bind(target) : value
		}
	})

	return { session: counted, media: () => media }
}

function request(endRow: number, endCol: number): SheetPdfRequest {
	const range = { startRow: 0, startCol: 0, endRow, endCol }

	return {
		sheets: [{ sheet: 0, name: "One", setup: DEFAULT_PAGE_SETUP, ranges: [range], used: range }],
		values: VALUES,
		title: "book.xlsx",
		lang: "en",
		kind: "xlsx",
		summaries: [],
		date1904: false,
		showFormulas: false
	}
}

// The first pixel of each RGB image of an uncompressed PDF, passed-through PNG rows inflated.
function imagePixels(bytes: Uint8Array): number[][] {
	const text = latin1(bytes)

	return Array.from(text.matchAll(/<<[^>]*\/Subtype \/Image\b[\s\S]*?>>\nstream\n/g), match => {
		const start = match.index + match[0].length
		const data = bytes.subarray(start, text.indexOf("endstream", start))

		return Array.from(match[0].includes("/FlateDecode") ? inflateSync(data).subarray(1, 4) : data.subarray(0, 3))
	})
}

const LARGE = encodePng({ width: 1200, height: 900, colorType: 2, pixel: (x, y) => [x & 255, y & 255, 9] })

describe("a sheet's pictures in its PDF", () => {
	it("are written again at the larger size when drawn much larger than first", async () => {
		// The second drawn three times as wide as the first.
		const session = await workbook(LARGE, picture(2, 1, 1, 3, 5), picture(3, 1, 7, 7, 19))
		const decoder = new ScalingDecoder()
		const result = await exportSheetPdf(request(20, 8), { session, assets: nodeFontAssets, deterministic: true, decoder })

		if (!result.ok) throw new Error(result.reason)

		expect(result.pages).toBe(1)
		expect(result.missingImages).toBe(0)
		// Written first for the small drawing, then again for the large one with more pixels (all of them here).
		expect(decoder.targets[0]?.width ?? 1200).toBeLessThan(600)

		const bytes = pdfBytes(result.output.parts)
		const widths = Array.from(
			`${latin1(bytes)}\n${inflatedStreams(bytes)}`.matchAll(
				/\/Subtype\s*\/Image\b[^>]*?\/Width (\d+)|\/Width (\d+)[^>]*?\/Subtype\s*\/Image\b/g
			),
			match => Number(match[1] ?? match[2])
		)
		const unique = [...new Set(widths)].sort((a, b) => a - b)

		expect(unique).toHaveLength(2)
		expect(unique[1] ?? 0).toBeGreaterThan((unique[0] ?? 0) * 2)
		session.close()
	})

	it("count a refused picture once however many pages draw it", async () => {
		const opened = await workbook(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), picture(2, 1, 30, 3, 60), picture(3, 1, 62, 3, 64))
		const { session, media } = counting(opened)
		const result = await exportSheetPdf(request(70, 4), { session, assets: nodeFontAssets, deterministic: true })

		if (!result.ok) throw new Error(result.reason)

		expect(result.pages).toBe(2)
		expect(result.missingImages).toBe(1)
		expect(media()).toBe(1)
		opened.close()
	})

	it("are grey on a sheet printed in black and white, and coloured on another of the same export", async () => {
		const red = encodePng({ width: 4, height: 4, colorType: 2, pixel: () => [255, 0, 0] })
		const duotone = picture(3, 4, 1, 6, 5).replace(
			'<a:blip r:embed="rId1"/>',
			'<a:blip r:embed="rId1"><a:duotone><a:srgbClr val="0000FF"/><a:srgbClr val="FFFF00"/></a:duotone></a:blip>'
		)
		const session = await workbook(red, picture(2, 1, 1, 3, 5), duotone)
		const once = request(20, 8)
		const [sheet] = once.sheets

		if (sheet === undefined) throw new Error("no sheet")

		const result = await exportSheetPdf(
			{ ...once, sheets: [{ ...sheet, setup: { ...sheet.setup, blackAndWhite: true } }, sheet] },
			{ session, assets: nodeFontAssets, deterministic: true, decoder: new ScalingDecoder(), deflate: null }
		)

		if (!result.ok) throw new Error(result.reason)

		expect(result.missingImages).toBe(0)

		const pixels = imagePixels(pdfBytes(result.output.parts))

		expect(pixels).toHaveLength(4)
		// The plain picture's red, then the duotone's blue-yellow blend, each as its grey; both in colour after.
		expect(pixels[0]).toEqual([54, 54, 54])
		expect(new Set(pixels[1]).size).toBe(1)
		expect(pixels[2]).toEqual([255, 0, 0])
		expect(new Set(pixels[3]).size).toBeGreaterThan(1)
		session.close()
	})

	it("carried as bytes by a header are written once, grey, for every page printed in black and white", async () => {
		const red = encodePng({ width: 4, height: 4, colorType: 2, pixel: () => [255, 0, 0] })
		const opened = await workbook(red)
		const list = new DrawingList()

		list.width = 20
		list.height = 20

		const carried = list.image({
			format: "png",
			handling: "native",
			svgPartName: undefined,
			crop: { left: 0, top: 0, right: 0, bottom: 0 },
			alpha: 1,
			grayscale: false,
			biLevel: -1,
			duotone: null,
			brightness: 0,
			contrast: 0,
			colorChange: null,
			partName: undefined,
			bytes: red
		})

		list.addItem(ItemKind.IMAGE, IDENTITY, 0, 0, 20, 20, 0, 0, -1, -1, carried, -1, 0, 0)

		const { width, height, commands, coords, itemCount, itemFloats, itemInts, paints, strokes, images, texts, shadows } = list.compact()
		const drawing = { width, height, commands, coords, itemCount, itemFloats, itemInts, paints, strokes, images, texts, shadows }
		const headerImages: SheetHeaderImage[] = [
			{ position: "LH", width: 20, height: 20, image: { kind: "drawing", drawing } },
			{ position: "RH", width: 20, height: 20, image: { kind: "media", partName: "/xl/media/image1.png" } }
		]
		const session = new Proxy(opened, {
			get(target, property) {
				const value: unknown = Reflect.get(target, property, target)

				if (property === "query")
					return (...args: Parameters<SheetSessionApi["query"]>) =>
						args[0] === "print.headerImages" ? Promise.resolve(headerImages) : target.query(...args)

				return typeof value === "function" ? value.bind(target) : value
			}
		})
		const plain = request(120, 4)
		const [sheet] = plain.sheets

		if (sheet === undefined) throw new Error("no sheet")

		const { headerFooter } = sheet.setup
		const result = await exportSheetPdf(
			{
				...plain,
				sheets: [
					{
						...sheet,
						setup: {
							...sheet.setup,
							blackAndWhite: true,
							headerFooter: { ...headerFooter, odd: { ...headerFooter.odd, header: "&L&G&R&G" } }
						}
					}
				]
			},
			{ session, assets: nodeFontAssets, deterministic: true, decoder: new ScalingDecoder(), deflate: null }
		)

		if (!result.ok) throw new Error(result.reason)

		expect(result.pages).toBeGreaterThanOrEqual(2)
		expect(result.missingImages).toBe(0)
		expect(imagePixels(pdfBytes(result.output.parts))).toEqual([
			[54, 54, 54],
			[54, 54, 54]
		])
		opened.close()
	})

	it("hold a part's bytes until the last page that draws it", async () => {
		// One picture across the first page break, the same part again on the third page.
		const opened = await workbook(LARGE, picture(2, 1, 40, 3, 50), picture(3, 1, 120, 3, 125))
		const { session, media } = counting(opened)
		const result = await exportSheetPdf(request(139, 4), { session, assets: nodeFontAssets, deterministic: true })

		if (!result.ok) throw new Error(result.reason)

		expect(result.pages).toBeGreaterThanOrEqual(3)
		expect(result.missingImages).toBe(0)
		// Read once for the first two pages, let go after the second, read again for the third.
		expect(media()).toBe(2)
		opened.close()
	})
})

describe("a sheet's pictures in hidden or deleted rows in its PDF", () => {
	it("are not drawn, nor read", async () => {
		const opened = await workbook(LARGE, picture(2, 1, 2, 3, 6))
		const { session, media } = counting(opened)
		const draw = async (): Promise<string> => {
			const result = await exportSheetPdf(request(8, 4), { session, assets: nodeFontAssets, deterministic: true, deflate: null })

			if (!result.ok) throw new Error(result.reason)

			return latin1(pdfBytes(result.output.parts))
		}

		expect(await draw()).toContain("/Subtype /Image")

		const read = media()
		const hidden = await opened.command({ type: "axis.hide", sheet: 0, axis: "rows", spans: [{ start: 2, end: 5 }], hidden: true })

		expect(hidden.ok).toBe(true)

		const text = await draw()

		expect(text).not.toContain("/Subtype /Image")
		expect(text).not.toMatch(/\/S \/Figure/)
		expect(media()).toBe(read)
		opened.close()
	})

	it("are not drawn, nor read, once their rows are deleted", async () => {
		const opened = await workbook(LARGE, picture(2, 1, 2, 3, 6))
		const { session, media } = counting(opened)
		const deleted = await opened.command({ type: "axis.delete", sheet: 0, axis: "rows", at: 2, count: 4 })

		expect(deleted.ok).toBe(true)

		const result = await exportSheetPdf(request(8, 4), { session, assets: nodeFontAssets, deterministic: true, deflate: null })

		if (!result.ok) throw new Error(result.reason)

		const text = latin1(pdfBytes(result.output.parts))

		expect(text).not.toContain("/Subtype /Image")
		expect(text).not.toMatch(/\/S \/Figure/)
		expect(media()).toBe(0)
		opened.close()
	})
})

describe("a sheet's straight lines in its PDF", () => {
	it("are drawn at their length, one along the page's first row too", async () => {
		const marker = (name: string, col: number, row: number): string =>
			`<xdr:${name}><xdr:col>${String(col)}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${String(row)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:${name}>`
		const line =
			`<xdr:twoCellAnchor>${marker("from", 0, 0)}${marker("to", 2, 0)}<xdr:cxnSp macro=""><xdr:nvCxnSpPr><xdr:cNvPr id="2" name="Line"/><xdr:cNvCxnSpPr/></xdr:nvCxnSpPr>` +
			'<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1219200" cy="0"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="19050"><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></a:ln></xdr:spPr></xdr:cxnSp><xdr:clientData/></xdr:twoCellAnchor>'
		const session = await workbook(LARGE, line)
		const result = await exportSheetPdf(request(5, 4), { session, assets: nodeFontAssets, deterministic: true, deflate: null })

		if (!result.ok) throw new Error(result.reason)

		const text = latin1(pdfBytes(result.output.parts))

		expect(text).toContain("0 0 1 RG")
		expect(text).toMatch(/0 0 m\n128 0 l/)
		// The matrix over it keeps both axes.
		expect(text).not.toMatch(/\n1 0 0 0 [\d.-]+ [\d.-]+ cm/)
		session.close()
	})
})
