import { describe, expect, it } from "vitest"
import { DEFAULT_PAGE_SETUP } from "../core/sheet/print/setup"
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
