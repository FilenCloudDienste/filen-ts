import { afterEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_PAGE_SETUP, type SheetPageSetup } from "../core/sheet/print/setup"
import type { SheetRange, SheetSessionApi, SheetWorkbookInfo } from "../core/sheet/protocol"
import { PdfPage } from "../core/pdfwrite/page"
import { PdfCanvas } from "../react/sheet/print/pdfCanvas"
import { exportSheetPdf, type SheetPdfRequest } from "../react/sheet/print/pdfExport"
import type { PrintLabels } from "../react/sheet/print/printLayout"
import { nodeFontAssets } from "./sheetPdfFixtures"
import { openFixture } from "./sheetSessionFixtures"
import { pivotBook, tableSlicerBook } from "./sheetSlicerFixtures"
import { buildFixture } from "./xlsxWriteFixtures"

// What a sheet's PDF draws of merged blocks, of texts parts of which take another fallback than the whole, of
// hyperlinks, and of slicers and timelines: the calls its pages get.

const GREEN = 0x00ff00ff
// Letter with normal margins, px: what the pages print inside.
const AREA = { left: 0.7 * 96, top: 0.75 * 96, right: 7.8 * 96, bottom: 10.25 * 96 }

const STYLES =
	'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
	'<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF00FF00"/></patternFill></fill></fills>' +
	'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
	'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
	'<cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>' +
	// 1 green, 2 wrapped, 3 stacked, 4 "*★0", 5 centred, 6 right-aligned.
	'<xf numFmtId="0" fontId="0" fillId="2" borderId="0" applyFill="1"/>' +
	'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" applyAlignment="1"><alignment wrapText="1"/></xf>' +
	'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" applyAlignment="1"><alignment textRotation="255"/></xf>' +
	'<xf numFmtId="164" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/>' +
	'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" applyAlignment="1"><alignment horizontal="center"/></xf>' +
	'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" applyAlignment="1"><alignment horizontal="right"/></xf></cellXfs>'

const LINK =
	'<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://filen.io/" TargetMode="External"/>'

function text(ref: string, value: string, style = 0): string {
	return `<c r="${ref}" s="${String(style)}" t="inlineStr"><is><t xml:space="preserve">${value}</t></is></c>`
}

interface Drawn {
	readonly page: number
	readonly text: string
	readonly x: number
	readonly y: number
}

interface Printed {
	readonly pages: number
	// Per page: whether something was filled green.
	readonly green: boolean[]
	readonly texts: Drawn[]
	readonly links: { readonly page: number; readonly box: readonly number[] }[]
}

function requestOf(info: SheetWorkbookInfo, range: SheetRange, setup: Partial<SheetPageSetup> = {}): SheetPdfRequest {
	return {
		sheets: [{ sheet: 0, name: "Data", setup: { ...DEFAULT_PAGE_SETUP, ...setup }, ranges: [range], used: range }],
		values: { date: "1/2/2026", time: "10:00", file: "book.xlsx", path: "" },
		title: "book",
		lang: "en",
		kind: info.kind,
		summaries: info.sheets,
		date1904: info.date1904,
		showFormulas: false
	}
}

async function opened(bytes: Uint8Array): Promise<{ session: SheetSessionApi; info: SheetWorkbookInfo }> {
	const { session, info } = await openFixture(bytes)

	await session.layout(0)
	for (let k = 0; k < 30; k++) await new Promise(resolve => setTimeout(resolve, 0))

	return { session, info }
}

async function exported(session: SheetSessionApi, request: SheetPdfRequest): Promise<Printed> {
	const texts = vi.spyOn(PdfPage.prototype, "text")
	const fills = vi.spyOn(PdfPage.prototype, "fillColor")
	const links = vi.spyOn(PdfPage.prototype, "link")
	const result = await exportSheetPdf(request, { session, assets: nodeFontAssets, deterministic: true })

	if (!result.ok) throw new Error(result.reason)

	expect(result.missingGlyphs).toBe(0)
	expect(result.missingObjects).toBe(0)

	const pageOf = (context: unknown): number => (context as PdfPage).index

	return {
		pages: result.pages,
		green: Array.from({ length: result.pages }, (_, page) =>
			fills.mock.calls.some(([color], k) => color === GREEN && pageOf(fills.mock.contexts[k]) === page)
		),
		texts: texts.mock.calls.map(([, options], k) => ({
			page: pageOf(texts.mock.contexts[k]),
			text: options.text ?? "",
			x: options.x,
			y: options.y
		})),
		links: links.mock.calls.map(([box], k) => ({ page: pageOf(links.mock.contexts[k]), box }))
	}
}

async function printed(
	body: string,
	range: SheetRange,
	setup: Partial<SheetPageSetup> = {},
	more: Partial<SheetPdfRequest> = {}
): Promise<Printed> {
	const { session, info } = await opened(
		buildFixture({
			sheets: [{ name: "Data", body, rels: LINK }],
			styles: STYLES,
			...(body.includes('s="4"') && {
				styles: `<numFmts count="1"><numFmt numFmtId="164" formatCode="*★0"/></numFmts>${STYLES}`
			})
		})
	)

	try {
		return await exported(session, { ...requestOf(info, range, setup), ...more })
	} finally {
		session.close()
	}
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe("merged blocks and running text across the pages of a PDF", () => {
	it("draws a block's fill and text on every page it reaches, wherever its first cell is", async () => {
		const down = await printed(
			`<sheetData><row r="10">${text("A10", "Category", 1)}</row></sheetData><mergeCells count="1"><mergeCell ref="A10:A100"/></mergeCells>`,
			{ startRow: 0, startCol: 0, endRow: 99, endCol: 1 }
		)

		expect(down.green).toEqual([true, true, true])
		expect(down.texts.map(drawn => [drawn.page, drawn.text])).toEqual([
			[0, "Category"],
			[1, "Category"],
			[2, "Category"]
		])

		vi.restoreAllMocks()

		const across = await printed(
			`<sheetData><row r="1">${text("A1", "Title", 1)}</row></sheetData><mergeCells count="1"><mergeCell ref="A1:AZ1"/></mergeCells>`,
			{ startRow: 0, startCol: 0, endRow: 0, endCol: 51 }
		)

		expect(across.pages).toBeGreaterThan(4)
		expect(across.green.every(Boolean)).toBe(true)
	})

	it("draws text running on from the last column of the tile before the page", async () => {
		const run = await printed(
			`<sheetData><row r="1">${text("AF1", "a long text running on across the page break")}</row></sheetData>`,
			{ startRow: 0, startCol: 0, endRow: 0, endCol: 40 },
			{ colBreaks: [32] }
		)
		const pages = run.texts.map(drawn => drawn.page)

		expect(pages).toHaveLength(2)
		expect(pages[1]).toBe((pages[0] ?? 0) + 1)
	})

	it("places a text beside a pane by the pane's own columns, where a print title column is apart from the page", async () => {
		const over = "a long text running on over the next columns"
		const { pages, texts } = await printed(
			`<sheetData><row r="1">${text("A1", "Name")}${text("B1", "beside")}</row><row r="2">${text("B2", over, 6)}</row><row r="3">${text("A3", over)}</row></sheetData>`,
			{ startRow: 0, startCol: 0, endRow: 2, endCol: 3 },
			{ titleCols: { first: 0, last: 0 }, colBreaks: [2] }
		)
		const second = texts.filter(drawn => drawn.page === 1)
		const [run, ...rest] = second.filter(drawn => drawn.text === over)

		expect(pages).toBe(2)
		// Not in the title column: only by C, where it is cut off.
		expect(second.filter(drawn => drawn.text === "beside")).toHaveLength(1)
		// B2's runs back over A2 as on the first page; A3's goes on in C3 past what B3 has of it.
		expect(run?.x).toBeCloseTo(texts.find(drawn => drawn.page === 0 && drawn.text === over)?.x ?? 0, 2)
		expect(rest).toHaveLength(2)
		expect((rest[0]?.x ?? 0) - (rest[1]?.x ?? 0)).toBeCloseTo(64, 2)
	})
})

describe("texts whose parts take another fallback than the whole", () => {
	// Kana only: with a kanji on the first page the face the parts take would already be loaded.
	const page = async (
		cell: string,
		more: Partial<SheetPdfRequest> = {},
		cols = '<cols><col min="1" max="1" width="6" customWidth="1"/></cols>'
	) =>
		await printed(
			`${cols}<sheetData><row r="1">${text("A1", "カタカナ")}</row><row r="60">${cell}</row></sheetData>`,
			{ startRow: 0, startCol: 0, endRow: 59, endCol: 0 },
			{},
			more
		)

	it("draws the lines of a wrapped text", async () => {
		const wrapped = await page(text("A60", "コンピューター", 2))

		expect(
			wrapped.texts
				.filter(drawn => drawn.page === 1)
				.map(drawn => drawn.text)
				.join("")
		).toBe("コンピューター")
	})

	it("draws the characters of a stacked text", async () => {
		const stacked = await page(text("A60", "ルール", 3))

		expect(stacked.texts.filter(drawn => drawn.page === 1).map(drawn => drawn.text)).toEqual(["ル", "ー", "ル"])
	})

	it("draws the character a number format repeats", async () => {
		const repeated = await page('<c r="A60" s="4"><v>5</v></c>')

		expect(repeated.texts.find(drawn => drawn.page === 1)?.text).toMatch(/^★+5$/u)
	})

	it("draws a value that is no formula as its text while formulas show", async () => {
		const shown = await page('<c r="A60" s="4"><v>5</v></c>', { showFormulas: true })

		expect(shown.texts.find(drawn => drawn.page === 1)?.text).toMatch(/^★+5$/u)
	})

	it("draws a text running back over an error the sheet prints as blank", async () => {
		const { pages, texts } = await printed(
			`<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="60"><c r="J60" t="e"><v>#N/A</v></c>${text("K60", "日本語", 6)}</row></sheetData>`,
			{ startRow: 0, startCol: 0, endRow: 59, endCol: 11 },
			{ errors: "blank", colBreaks: [9] }
		)

		expect(pages).toBe(4)
		// The page of A to I, then the text's own.
		expect(texts.filter(drawn => drawn.text === "日本語").map(drawn => drawn.page)).toEqual([1, 3])
		expect(texts.some(drawn => drawn.text === "#N/A")).toBe(false)
	})

	it("prints an error in the active cell as the sheet says while formulas show", async () => {
		const { session, info } = await opened(
			buildFixture({
				sheets: [
					{
						name: "Data",
						body: `<sheetData><row r="1"><c r="A1" t="e"><v>#N/A</v></c>${text("B1", "カタカナ")}</row></sheetData>`
					}
				],
				styles: STYLES
			})
		)
		const read = vi.spyOn(session, "tiles")
		const request = requestOf(info, { startRow: 0, startCol: 0, endRow: 0, endCol: 1 }, { errors: "dash" })
		const { texts } = await exported(session, { ...request, showFormulas: true })

		session.close()

		expect(texts.map(drawn => drawn.text)).toEqual(["--", "カタカナ"])
		// The pages' models hold what they draw: nothing read for the grid's active cell may land over it.
		expect(read).not.toHaveBeenCalled()
	})

	it("measures a page before drawing it only where a text leaves its own face", async () => {
		const drawn = vi.spyOn(PdfCanvas.prototype, "fillText")
		const passes = (value: string): number => drawn.mock.calls.filter(([shown]) => shown === value).length

		await printed(`<sheetData><row r="1">${text("A1", "plain")}</row><row r="60">${text("A60", "plain too")}</row></sheetData>`, {
			startRow: 0,
			startCol: 0,
			endRow: 59,
			endCol: 0
		})

		expect(passes("plain too")).toBe(1)

		await page(text("A60", "ルール"))

		expect(passes("ルール")).toBe(2)
	})
})

describe("the link of a hyperlinked merged block", () => {
	const linked = (ref: string, style: number): string =>
		`<sheetData><row r="1">${text(ref.split(":")[0] ?? "", "Filen", style)}</row></sheetData>` +
		`<mergeCells count="1"><mergeCell ref="${ref}"/></mergeCells><hyperlinks><hyperlink ref="${ref.split(":")[0] ?? ""}" r:id="rId9"/></hyperlinks>`

	it("covers the whole block, where its centred text is", async () => {
		const { links, texts } = await printed(linked("A1:F1", 5), { startRow: 0, startCol: 0, endRow: 0, endCol: 5 })
		const [x = 0, , width = 0] = links[0]?.box ?? []

		expect(links).toHaveLength(1)
		expect(x).toBeCloseTo(AREA.left, 1)
		expect(width).toBe(6 * 64)
		expect(texts[0]?.x).toBeGreaterThan(x + width / 3)
		expect(texts[0]?.x).toBeLessThan(x + width)
	})

	it("is mirrored on a right-to-left sheet with the block's width", async () => {
		const { links } = await printed(`<sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews>${linked("A1:C1", 5)}`, {
			startRow: 0,
			startCol: 0,
			endRow: 0,
			endCol: 5
		})

		expect(links[0]?.box[0]).toBeCloseTo(AREA.left + 3 * 64, 1)
		expect(links[0]?.box[2]).toBe(3 * 64)
	})

	it("is cut to each page the block is on", async () => {
		const { links, pages } = await printed(linked("A1:R1", 5), { startRow: 0, startCol: 0, endRow: 0, endCol: 17 })

		expect(pages).toBe(2)
		expect(links.map(link => link.page)).toEqual([0, 1])

		for (const { box } of links) {
			const [x = 0, , width = 0] = box

			expect(x).toBeCloseTo(AREA.left, 1)
			expect(width).toBeGreaterThan(64)
			expect(x + width).toBeLessThanOrEqual(AREA.right + 1)
		}

		// The two parts are the whole block.
		expect((links[0]?.box[2] ?? 0) + (links[1]?.box[2] ?? 0)).toBe(18 * 64)
	})

	it("covers a block reaching from the print title columns into the page", async () => {
		const { links, pages } = await printed(
			linked("A1:AD1", 0),
			{ startRow: 0, startCol: 0, endRow: 0, endCol: 29 },
			{ titleCols: { first: 0, last: 0 } }
		)

		expect(pages).toBeGreaterThan(2)
		expect(links.map(link => link.page)).toEqual(Array.from({ length: pages }, (_, page) => page))

		for (const { box } of links.slice(0, -1)) {
			expect(box[0]).toBeCloseTo(AREA.left, 1)
			expect(box[2]).toBeGreaterThan(8 * 64)
			expect((box[0] ?? 0) + (box[2] ?? 0)).toBeLessThanOrEqual(AREA.right + 1)
		}
	})

	it("covers what the print title rows show of a block starting above them", async () => {
		const { links, texts } = await printed(
			linked("A1:C2", 0),
			{ startRow: 0, startCol: 0, endRow: 119, endCol: 2 },
			{ titleRows: { first: 1, last: 1 } }
		)

		expect(texts.map(drawn => drawn.page)).toEqual([0, 1, 2])
		expect(links.map(link => link.page)).toEqual([0, 1, 2])
		expect(links[0]?.box.slice(2)).toEqual([3 * 64, 2 * 20])

		for (const { box } of links.slice(1)) {
			expect(box[1]).toBeCloseTo(AREA.top, 1)
			expect(box.slice(2)).toEqual([3 * 64, 20])
		}
	})

	it("is left off where only the cell's text runs onto the page", async () => {
		const { links, texts } = await printed(
			`<sheetData><row r="1">${text("B1", "a linked text running on over the break")}</row></sheetData><hyperlinks><hyperlink ref="B1" r:id="rId9"/></hyperlinks>`,
			{ startRow: 0, startCol: 0, endRow: 0, endCol: 4 },
			{ colBreaks: [2] }
		)

		expect(texts.map(drawn => drawn.page)).toEqual([0, 1])
		expect(links.map(link => link.page)).toEqual([0])
	})
})

describe("slicers and timelines in a PDF", () => {
	const RANGE = { startRow: 0, startCol: 0, endRow: 24, endCol: 12 }
	const FIT = { fitToPage: true, fitToWidth: 1, fitToHeight: 1 }

	async function controls(bytes: Uint8Array, labels?: PrintLabels, setup: Partial<SheetPageSetup> = {}): Promise<string[]> {
		const { session, info } = await opened(bytes)
		const request = requestOf(info, RANGE, { ...FIT, ...setup })
		const [sheet] = request.sheets

		if (sheet === undefined) throw new Error("no sheet")

		const { texts } = await exported(session, { ...request, sheets: [{ ...sheet, ...(labels !== undefined && { labels }) }] })

		session.close()

		return texts.map(drawn => drawn.text)
	}

	it("draws a slicer's caption and items, not the shape other applications show in its place", async () => {
		const texts = await controls(tableSlicerBook())

		// The table's own cells are drawn first.
		expect(texts.slice(-4)).toEqual(["Region", "East", "North", "West"])
		expect(texts.join(" ")).not.toContain("represents")
	})

	it("draws a timeline's periods in the words it is given", async () => {
		const labels = {
			cell: "{cell}",
			note: "{note}",
			chart: "",
			picture: "",
			chartSheet: "{name}",
			quarter: "T{quarter}",
			language: "fr"
		}
		const quarters = await controls(pivotBook(1), labels)
		const months = await controls(pivotBook(2), labels)

		expect(quarters.join(" ")).not.toContain("represents")
		expect(quarters.slice(-4)).toEqual(["T1", "T2", "T3", "T4"])
		expect(months.join(" ")).toContain("janv.")
	})

	it("prints them grey on a sheet printed in black and white", async () => {
		const fills = vi.spyOn(PdfPage.prototype, "fillColor")

		await controls(tableSlicerBook(), undefined, { blackAndWhite: true })

		for (const [color] of fills.mock.calls) {
			expect((color >>> 24) & 255).toBe((color >>> 16) & 255)
			expect((color >>> 16) & 255).toBe((color >>> 8) & 255)
		}
	})
})
