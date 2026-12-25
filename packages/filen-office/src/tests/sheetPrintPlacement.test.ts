import { describe, expect, it } from "vitest"
import { parseHeaderFooter } from "../core/sheet/print/headerFooter"
import { DEFAULT_PAGE_SETUP, type SheetHeaderFooter, type SheetPageSetup } from "../core/sheet/print/setup"
import { AxisFlag, type SheetAxisLayout, type SheetLayout } from "../core/sheet/protocol"
import type { SheetDrawingObject } from "../core/xlsx/drawings/feature"
import { SheetGridModel } from "../react/sheet/model"
import { overPlacement } from "../react/sheet/print/printLayout"
import {
	bandLayout,
	bandPictureSlot,
	bandVariant,
	framePage,
	pagePlacement,
	pageView,
	printSheet,
	type BandPicture
} from "../react/sheet/print/printPage"
import { printRanges } from "../react/sheet/print/printRanges"
import { openFixture } from "./sheetSessionFixtures"

// The placement and band rules the SVG print and the PDF export share: where objects and notes go on a page and its
// clip, which header and footer a page prints, where a page's content stands on the paper.

function axis(size: number): SheetAxisLayout {
	return {
		defaultSize: size,
		indices: new Uint32Array(0),
		sizes: new Float32Array(0),
		styles: new Uint32Array(0),
		flags: new Uint16Array(0)
	}
}

function layout(rightToLeft: boolean): SheetLayout {
	return {
		sheet: 0,
		version: 0,
		rowCount: 10,
		colCount: 3,
		rows: axis(20),
		cols: axis(64),
		merges: new Uint32Array(0),
		pane: null,
		zoom: 100,
		gridLines: true,
		headings: false,
		rightToLeft,
		protection: null
	}
}

function printed(rightToLeft: boolean, setup: SheetPageSetup = DEFAULT_PAGE_SETUP): ReturnType<typeof printSheet> {
	return printSheet(0, "Data", layout(rightToLeft), setup, [{ startRow: 0, startCol: 0, endRow: 9, endCol: 2 }])
}

describe("what a page draws over its cells", () => {
	it("places a box by the page's own rows and columns and clips at them, left to right", () => {
		const sheet = printed(false, { ...DEFAULT_PAGE_SETUP, headings: true })
		const first = sheet.pagination.pages[0]

		if (first === undefined) throw new Error("no page")

		// The page from column B on: its own cells start after the row numbers' band.
		const page = { ...first, cols: { first: 1, last: 2 } }
		const view = pageView(sheet, page)
		const header = view.cols.header
		const over = overPlacement(sheet, page, view)

		expect(header).toBeGreaterThan(0)
		expect(over.place({ x: 96, y: 20, width: 32, height: 10 })).toEqual({
			x: header + 32,
			y: view.rows.header + 20,
			width: 32,
			height: 10
		})
		expect(over.clip).toEqual({ x: header, y: view.rows.header, width: 128, height: 200 })
		expect(over.meets({ x: 96, y: 20, width: 32, height: 10 })).toBe(true)
		expect(over.meets({ x: 0, y: 20, width: 64, height: 10 })).toBe(false)
		expect(over.meets({ x: 300, y: 20, width: 10, height: 10 })).toBe(false)
	})

	it("mirrors the box and the clip on a right-to-left sheet", () => {
		const sheet = printed(true, { ...DEFAULT_PAGE_SETUP, headings: true })
		const first = sheet.pagination.pages[0]

		if (first === undefined) throw new Error("no page")

		const page = { ...first, cols: { first: 1, last: 2 } }
		const view = pageView(sheet, page)
		const over = overPlacement(sheet, page, view)

		// Column B is the rightmost of the page's own cells, left of the row numbers on the right.
		expect(over.place({ x: 64, y: 0, width: 64, height: 20 })).toEqual({
			x: view.width - view.cols.header - 64,
			y: view.rows.header,
			width: 64,
			height: 20
		})
		expect(over.clip).toEqual({ x: 0, y: view.rows.header, width: 128, height: 200 })
	})
})

describe("how far a sheet prints", () => {
	it("grows the used range over a straight line, not over an object without height", () => {
		const used = { startRow: 0, startCol: 0, endRow: 5, endCol: 0 }
		// Rows 3 to 6 are hidden.
		const hidden: SheetLayout = {
			...layout(false),
			rows: {
				...axis(20),
				indices: Uint32Array.of(2, 3, 4, 5),
				sizes: Float32Array.of(20, 20, 20, 20),
				styles: new Uint32Array(4),
				flags: new Uint16Array(4).fill(AxisFlag.HIDDEN)
			}
		}
		const between = (fromRow: number, toRow: number, line = false): SheetDrawingObject =>
			({
				...(line ? { line } : {}),
				anchor: {
					mode: "twoCell",
					editAs: "twoCell",
					from: { row: fromRow, col: 1, rowOff: 0, colOff: 0 },
					to: { row: toRow, col: 3, rowOff: 0, colOff: 0 }
				}
			}) as unknown as SheetDrawingObject

		expect(printRanges([used], used, [between(2, 6)], [], hidden)).toEqual([used])
		expect(printRanges([used], used, [between(8, 8)], [], hidden)).toEqual([used])
		expect(printRanges([used], used, [between(8, 8, true)], [], hidden)).toEqual([{ ...used, endRow: 8, endCol: 2 }])
	})
})

const BANDS: SheetHeaderFooter = {
	...DEFAULT_PAGE_SETUP.headerFooter,
	odd: { header: "odd", footer: "odd footer" },
	even: { header: "even", footer: "even footer" },
	first: { header: "first", footer: "first footer" }
}

describe("a page's header and footer", () => {
	it("prints the first page's on the sheet's first page when the sheet has its own", () => {
		expect(bandVariant({ ...BANDS, differentFirst: true, differentOddEven: true }, 1, true)).toEqual({
			texts: BANDS.first,
			pictures: "FIRST"
		})
	})

	it("prints the even pages' on an even page number, the first page's too when its number is even", () => {
		const both = { ...BANDS, differentOddEven: true }

		expect(bandVariant(both, 4, false)).toEqual({ texts: BANDS.even, pictures: "EVEN" })
		expect(bandVariant(both, 2, true)).toEqual({ texts: BANDS.even, pictures: "EVEN" })
		expect(bandVariant(both, 3, false)).toEqual({ texts: BANDS.odd, pictures: "" })
	})

	it("prints the odd pages' everywhere when the sheet has no others", () => {
		expect(bandVariant(BANDS, 2, true)).toEqual({ texts: BANDS.odd, pictures: "" })
	})

	it("shows a picture in its section of its band when it is of the page's set", () => {
		expect(bandPictureSlot("LHEVEN", "EVEN")).toEqual({ header: true, side: "left" })
		expect(bandPictureSlot("CF", "")).toEqual({ header: false, side: "center" })
		expect(bandPictureSlot("RHFIRST", "FIRST")).toEqual({ header: true, side: "right" })
		expect(bandPictureSlot("RH", "FIRST")).toBeNull()
		expect(bandPictureSlot("LHFIRST", "")).toBeNull()
		expect(bandPictureSlot("XH", "")).toBeNull()
	})
})

const VALUES = { page: 1, pages: 1, date: "", time: "", file: "Book", sheet: "Data", path: "" }

// Each line's text and its distance from the band's edge (points): down in a header, up in a footer.
function steps(text: string, header: boolean, scale: number = 1, picture?: BandPicture): [string, number][] {
	const at = header ? 20 : 700
	const sections = bandLayout(
		parseHeaderFooter(text),
		VALUES,
		{ left: 0, right: 500 },
		at,
		header,
		scale,
		picture === undefined ? {} : { center: picture }
	)

	return (sections[1]?.lines ?? []).map(line => [
		line.pieces.map(piece => piece.text).join(""),
		Math.round(Math.abs(line.y - at) * 100) / 100
	])
}

describe("the lines of a header or footer", () => {
	it("steps default text by 13.2 points, times the sheet's scale", () => {
		expect(steps("&CA\nB\n\nC", true)).toEqual([
			["A", 0],
			["B", 13.2],
			["C", 39.6]
		])
		expect(steps("&CA\nB", false, 0.5)).toEqual([
			["B", 0],
			["A", 6.6]
		])
	})

	it("steps each line by its own largest text", () => {
		expect(steps("&C&20Company\n&20Report\n&10small &24&A\n&8end", true)).toEqual([
			["Company", 0],
			["Report", 24],
			["small Data", 48],
			["end", 76.8]
		])
		expect(steps("&C&24Title\n&11Subtitle\n&30Last", false)).toEqual([
			["Last", 0],
			["Subtitle", 36],
			["Title", 49.2]
		])
	})

	it("counts raised and lowered text by the size it is set in", () => {
		expect(steps("&C&X&20up\n&Xplain", true)).toEqual([
			["up", 0],
			["plain", 24]
		])
	})

	it("keeps a blank line as high as the text that breaks it", () => {
		expect(steps("&C&20A\n\nB", true)).toEqual([
			["A", 0],
			["B", 48]
		])
		expect(steps("&C&20A\n\nB", false)).toEqual([
			["B", 0],
			["A", 48]
		])
		expect(steps("&C&20A\n&10\nB", true)).toEqual([
			["A", 0],
			["B", 36]
		])
	})

	it("keeps the default height for a line of a picture alone", () => {
		expect(steps("&C&24&G\n&24Title", true, 1, { markup: "", width: 40, height: 30 })).toEqual([["Title", 43.2]])
	})
})

// A page's markup with the header and footer texts given, its cells `<rect/>`.
async function framed(texts: { header: string; footer: string }, blackAndWhite: boolean, picture?: BandPicture): Promise<string> {
	const { session, info } = await openFixture({ sheets: [{ name: "Data", body: "<sheetData/>" }] })
	const setup = { ...DEFAULT_PAGE_SETUP, blackAndWhite, headerFooter: { ...BANDS, odd: texts } }

	return framePage(
		{
			model: new SheetGridModel({ source: session, edit: session, info }),
			printed: printed(false, setup),
			id: "p",
			number: 1,
			pages: 1,
			values: VALUES,
			first: true,
			...(picture !== undefined && { pictures: { header: { center: picture }, footer: {} } })
		},
		"<rect/>"
	)
}

describe("the markup of a header or footer", () => {
	it("stands a line's texts of every size on one baseline, by its largest", async () => {
		const page = await framed({ header: "&C&20Big &8small", footer: "&C&20Big &8small" }, false)
		const { margins } = DEFAULT_PAGE_SETUP
		const paper = printed(false).pagination.paper
		const texts = [...page.matchAll(/<text x="[^"]*" y="([^"]*)"[^>]*>/g)]

		expect(texts.map(match => Number(match[1]))).toEqual([
			expect.closeTo(margins.header * 72 + 16, 1),
			expect.closeTo(paper.height - margins.footer * 72 - 4, 1)
		])
		expect(page).not.toContain("dominant-baseline")
		expect(page.match(/font-size="8"/g)).toHaveLength(2)
	})

	it("prints a coloured header, footer and picture grey in black and white, the text without a filter", async () => {
		const texts = { header: "&C&G&KFF0000Draft", footer: "&C&K00FF00end" }
		const picture = { markup: "<image/>", width: 40, height: 30 }
		const gray = await framed(texts, true, picture)

		expect(gray).toMatch(/<g transform="[^"]*" filter="url\(#p-gray\)"><image\/><\/g><text/)
		expect(gray).toContain('fill="#363636">Draft<')
		expect(gray).toContain('fill="#b6b6b6">end<')
		expect(gray).not.toMatch(/#ff0000|#00ff00/)
		// A filter works in linear light unless told otherwise: the picture's grey would be lighter than the text's.
		expect(gray).toContain('<filter id="p-gray" color-interpolation-filters="sRGB">')

		const plain = await framed(texts, false, picture)

		expect(plain).toMatch(/<g transform="[^"]*"><image\/><\/g><text/)
		expect(plain).toContain('fill="#ff0000">Draft<')
		expect(plain).toContain('fill="#00ff00">end<')
		expect(plain).not.toContain("filter")
	})
})

describe("a page's place on the paper", () => {
	it("stands at the margins' corner, or centred inside them where the setup says", () => {
		const plain = printed(false)
		const centred = printed(false, { ...DEFAULT_PAGE_SETUP, horizontalCentered: true, verticalCentered: true })
		const page = plain.pagination.pages[0]

		if (page === undefined) throw new Error("no page")

		const view = pageView(plain, page)
		const { area, scale } = plain.pagination
		const k = 0.75 * scale

		expect(pagePlacement(plain, view)).toEqual({ x: area.x, y: area.y, k })
		expect(pagePlacement(centred, view)).toEqual({
			x: area.x + (area.width - view.width * k) / 2,
			y: area.y + (area.height - view.height * k) / 2,
			k
		})
	})
})
