import { inflateSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { DEFAULT_PAGE_SETUP, type SheetPageSetup } from "../core/sheet/print/setup"
import type { SheetSessionApi } from "../core/sheet/protocol"
import { exportSheetPdf, TAGGED_MAX_CELLS, type SheetPdfRequest } from "../react/sheet/print/pdfExport"
import { encodePng, ScalingDecoder } from "./pdfWriteFixtures"
import { DRAWINGS, PICTURE, openDrawings, withMedia, wsDr } from "./sheetDrawingsFixtures"
import { nodeFontAssets, pdfBytes } from "./sheetPdfFixtures"
import { openFixture } from "./sheetSessionFixtures"
import { buildFixture } from "./xlsxWriteFixtures"

// What a sheet's PDF holds beyond what it shows: structure only where it stays small next to the content, and
// pictures with the pixels their drawn size needs.

const VALUES = { date: "1/2/2026", time: "10:00", file: "book.xlsx", path: "" }

function request(range: { startRow: number; startCol: number; endRow: number; endCol: number }, setup: SheetPageSetup): SheetPdfRequest {
	return {
		sheets: [{ sheet: 0, name: "Data", setup, ranges: [range], used: range }],
		values: VALUES,
		title: "book.xlsx",
		lang: "en",
		kind: "xlsx",
		summaries: [],
		date1904: false,
		showFormulas: false
	}
}

// The PDF's bytes with every Flate stream inflated after it.
function readable(bytes: Uint8Array): string {
	const text = Buffer.from(bytes).toString("latin1")
	let out = text

	for (const match of text.matchAll(/stream\r?\n/g)) {
		const start = (match.index ?? 0) + match[0].length
		const end = text.indexOf("endstream", start)

		try {
			out += `\n${inflateSync(Buffer.from(bytes.subarray(start, end))).toString("latin1")}`
		} catch {
			// Not deflated.
		}
	}

	return out
}

async function linkedSheet(): Promise<SheetSessionApi> {
	const body =
		'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Filen</t></is></c></row></sheetData>' +
		'<hyperlinks><hyperlink ref="A1" r:id="rId9"/></hyperlinks>'
	const { session } = await openFixture(
		buildFixture({
			sheets: [
				{
					name: "Data",
					body,
					rels: '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://filen.io/" TargetMode="External"/>'
				}
			]
		})
	)

	for (let k = 0; k < 20; k++) await new Promise(resolve => setTimeout(resolve, 0))

	return session
}

describe("a sheet's PDF size", () => {
	it("is untagged when asked, with the same text and links", async () => {
		const session = await linkedSheet()
		const result = await exportSheetPdf(
			{ ...request({ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, DEFAULT_PAGE_SETUP), tagged: false },
			{ session, assets: nodeFontAssets, deterministic: true }
		)

		if (!result.ok) throw new Error(result.reason)

		const text = readable(pdfBytes(result.output.parts))

		expect(text).not.toContain("/StructTreeRoot")
		expect(text).not.toContain("/MarkInfo")
		expect(text).not.toMatch(/\/StructElem/)
		expect(text).not.toMatch(/\bBDC\b/)
		expect(text).toMatch(/\/Subtype \/Link/)
		expect(text).toContain("(https://filen.io/)")
		session.close()
	})

	it("is untagged by default when its pages span more cells than a structure tree stays small for", async () => {
		const session = await linkedSheet()
		// At 10 % a page spans hundreds of rows by dozens of columns: few pages, many cells.
		const setup: SheetPageSetup = { ...DEFAULT_PAGE_SETUP, scale: 10 }
		const rows = Math.ceil((TAGGED_MAX_CELLS + 1) / 40)
		const large = await exportSheetPdf(request({ startRow: 0, startCol: 0, endRow: rows - 1, endCol: 39 }, setup), {
			session,
			assets: nodeFontAssets,
			deterministic: true
		})
		const small = await exportSheetPdf(request({ startRow: 0, startCol: 0, endRow: 9, endCol: 3 }, setup), {
			session,
			assets: nodeFontAssets,
			deterministic: true
		})

		if (!large.ok) throw new Error(large.reason)
		if (!small.ok) throw new Error(small.reason)

		const largeText = readable(pdfBytes(large.output.parts))

		expect(largeText).not.toContain("/StructTreeRoot")
		expect(largeText).toMatch(/\/Subtype \/Link/)
		expect(readable(pdfBytes(small.output.parts))).toContain("/StructTreeRoot")
		session.close()
	}, 60_000)

	it("writes a large picture drawn small with the pixels its drawn size needs", async () => {
		const large = encodePng({ width: 1200, height: 900, colorType: 2, pixel: (x, y) => [x & 255, y & 255, 9] })
		const drawing = DRAWINGS.parts?.["xl/drawings/drawing1.xml"]

		if (drawing === undefined) throw new Error("no drawing part")

		const bytes = withMedia(
			buildFixture({ ...DRAWINGS, parts: { ...DRAWINGS.parts, "xl/drawings/drawing1.xml": { ...drawing, text: wsDr(PICTURE) } } }),
			{ "xl/media/image1.png": large }
		)
		const { session } = await openDrawings(bytes)
		const decoder = new ScalingDecoder()
		const range = { startRow: 0, startCol: 0, endRow: 8, endCol: 4 }
		const result = await exportSheetPdf(
			{
				...request(range, DEFAULT_PAGE_SETUP),
				sheets: [{ sheet: 0, name: "One", setup: DEFAULT_PAGE_SETUP, ranges: [range], used: range }]
			},
			{ session, assets: nodeFontAssets, deterministic: true, decoder }
		)

		if (!result.ok) throw new Error(result.reason)

		expect(result.missingImages).toBe(0)
		expect(decoder.targets).toHaveLength(1)

		const target = decoder.targets[0]

		expect(target).toBeDefined()
		expect(target?.width ?? 1200).toBeLessThan(600)

		const text = readable(pdfBytes(result.output.parts))

		expect(text).toMatch(/\/Subtype \/Image/)
		expect(text).not.toMatch(/\/Width 1200\b/)
		session.close()
	})
})
