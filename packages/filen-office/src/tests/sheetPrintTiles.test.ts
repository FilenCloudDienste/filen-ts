import { describe, expect, it } from "vitest"
import type { PrintPage } from "../core/sheet/print/paginate"
import { DEFAULT_PAGE_SETUP, type SheetPrintSpan } from "../core/sheet/print/setup"
import { AxisFlag, type SheetAxisLayout, type SheetLayout, type SheetTile } from "../core/sheet/protocol"
import { pageView, printSheet } from "../react/sheet/print/printPage"
import { pageMerges, pageRequests, SLICE_TILES, slicePage, SliceTiles, sliceView, surveyPage } from "../react/sheet/print/printSlices"

// The tiles a printed page and its slices ask for, and what the count of a page's cells takes in.

const none = (): Promise<void> => Promise.resolve()

// Every index hidden but those in `shown`, up to `count`.
function only(shown: readonly number[], count: number, defaultSize: number): SheetAxisLayout {
	const indices: number[] = []
	const counts: number[] = []
	let from = 0

	for (const index of [...shown, count]) {
		if (index > from) {
			indices.push(from)
			counts.push(index - from)
		}

		from = index + 1
	}

	return {
		defaultSize,
		indices: Uint32Array.from(indices),
		counts: Uint32Array.from(counts),
		sizes: new Float32Array(indices.length),
		styles: new Uint32Array(indices.length),
		flags: Uint16Array.from(indices, () => AxisFlag.HIDDEN)
	}
}

function printed(rows: number, cols: number, layout: Partial<SheetLayout> = {}) {
	const range = { startRow: 0, startCol: 0, endRow: rows - 1, endCol: cols - 1 }

	return printSheet(
		0,
		"S",
		{
			sheet: 0,
			version: 0,
			rowCount: rows,
			colCount: cols,
			rows: only([], 0, 20),
			cols: only([], 0, 64),
			merges: new Uint32Array(0),
			pane: null,
			zoom: 100,
			gridLines: true,
			headings: false,
			rightToLeft: false,
			protection: null,
			...layout
		},
		DEFAULT_PAGE_SETUP,
		[range]
	)
}

function page(rows: SheetPrintSpan, cols: SheetPrintSpan, titleRows: SheetPrintSpan | null = null): PrintPage {
	return { range: 0, rows, cols, titleRows, titleCols: null }
}

// A tile with a cell at every position.
function full(tileRow: number, tileCol: number): SheetTile {
	const positions = Uint16Array.from({ length: 2048 }, (_, k) => k)

	return {
		sheet: 0,
		tileRow,
		tileCol,
		count: positions.length,
		positions,
		styles: new Uint32Array(positions.length),
		flags: new Uint16Array(positions.length),
		texts: new Int32Array(positions.length).fill(-1),
		inputs: new Int32Array(positions.length).fill(-1),
		strings: []
	} as unknown as SheetTile
}

function asking(): { asked: string[][]; fetch: (coordinates: Uint32Array) => Promise<SheetTile[]> } {
	const asked: string[][] = []

	return {
		asked,
		fetch: coordinates => {
			const tiles: SheetTile[] = []

			for (let k = 0; k + 1 < coordinates.length; k += 2) tiles.push(full(coordinates[k] ?? 0, coordinates[k + 1] ?? 0))

			asked.push(tiles.map(name))

			return Promise.resolve(tiles)
		}
	}
}

function name(tile: SheetTile): string {
	return `${String(tile.tileRow)},${String(tile.tileCol)}`
}

function pairs(requests: readonly (readonly number[])[] | null): string[] {
	return (requests ?? []).flatMap(request =>
		request.flatMap((value, k) => (k % 2 === 0 ? [`${String(value)},${String(request[k + 1])}`] : []))
	)
}

describe("the tiles of a printed page", () => {
	it("leaves out the hidden rows between shown ones", () => {
		const shown = [10, 70_000, 214_999]
		const sheet = printed(215_000, 10, { rows: only(shown, 215_000, 20) })
		const [first] = sheet.pagination.pages

		expect(sheet.pagination.pages).toHaveLength(1)

		const view = pageView(sheet, first as PrintPage)

		expect(pairs(pageRequests(view, []))).toEqual(["0,0", "1093,0", "3359,0"])
	})

	it("adds the tile beside the page only where its nearest columns lie in another, and none past the last printed", () => {
		const sheet = printed(10, 40)
		const at = (cols: SheetPrintSpan): string[] => pairs(pageRequests(pageView(sheet, page({ first: 0, last: 9 }, cols)), []))

		expect(at({ first: 0, last: 9 })).toEqual(["0,0"])
		expect(at({ first: 32, last: 39 })).toEqual(["0,1", "0,0"].toSorted())
		expect(at({ first: 0, last: 31 })).toEqual(["0,0", "0,1"])

		const whole = printed(10, 32)

		expect(pairs(pageRequests(pageView(whole, page({ first: 0, last: 9 }, { first: 0, last: 31 })), []))).toEqual(["0,0"])
	})

	it("adds the first cells' tiles of the blocks that show, each once, in requests of a slice's tiles", () => {
		// A block across from column A in each of 1,024 rows (16 tile rows), and one that shows nowhere on the page.
		const merges = Uint32Array.from([
			...Array.from({ length: 1024 }, (_, row) => [row, 0, row, 200]).flat(),
			...[0, 100, 5, 110],
			...[2000, 100, 2001, 180]
		])
		const sheet = printed(3000, 201, { merges })
		const view = pageView(sheet, page({ first: 0, last: 1023 }, { first: 170, last: 180 }))
		const reaching = pageMerges(view, merges)

		expect(reaching).toHaveLength(1024)

		const requests = pageRequests(view, reaching)
		const tiles = pairs(requests)

		// The page's own 16 tiles are drawn at once whatever its blocks add.
		expect(requests?.map(request => request.length / 2)).toEqual([SLICE_TILES, SLICE_TILES])
		expect(new Set(tiles).size).toBe(32)
		expect(tiles).toContain("15,0")
		expect(pageRequests(pageView(sheet, page({ first: 0, last: 1024 }, { first: 170, last: 180 })), [])).toBeNull()
	})
})

describe("counting a printed page's cells", () => {
	it("counts none in hidden rows and columns, and names the first cells' columns", async () => {
		const shown = [10, 70_000, 214_999]
		const sheet = printed(215_000, 40, {
			rows: only(shown, 215_000, 20),
			cols: only([33, 35], 40, 64)
		})
		const view = pageView(sheet, page({ first: 0, last: 214_999 }, { first: 33, last: 39 }))
		const { asked, fetch } = asking()
		const survey = await surveyPage(view, [{ startRow: 5, startCol: 2, endRow: 12, endCol: 35 }], fetch, 1_000, none)

		expect(survey?.cells).toBe(6)
		expect([...(survey?.rowCells ?? [])].flatMap((cells, row) => (cells > 0 ? [[row, cells]] : []))).toEqual(shown.map(row => [row, 2]))
		expect(survey?.columns.has(2)).toBe(true)
		expect(new Set(asked.flat().map(tile => tile.split(",")[0]))).toEqual(new Set(["0", "1093", "3359"]))
	})

	it("still refuses a dense page", async () => {
		const sheet = printed(2_000, 40)
		const { asked, fetch } = asking()

		expect(
			await surveyPage(pageView(sheet, page({ first: 0, last: 1_999 }, { first: 0, last: 39 })), [], fetch, 50_000, none)
		).toBeNull()
		expect(asked.length).toBeLessThan(4)
	})
})

describe("the tiles of a page's slices", () => {
	it("hold the nearest shown rows beside a slice, however far", async () => {
		const shown = [0, 1, 2, 5_000, 5_001, 90_000]
		const sheet = printed(100_000, 5, { rows: only(shown, 100_000, 20) })
		const whole = page({ first: 0, last: 99_999 }, { first: 0, last: 4 })
		const { asked, fetch } = asking()
		const tiles = new SliceTiles(pageView(sheet, whole), [], fetch, none)
		const take = async (first: number, last: number, top: boolean): Promise<string[]> => {
			const { view } = sliceView(sheet, whole, slicePage(whole, { first, last }, top), top)
			const taken = (await tiles.take(view)).map(name)

			tiles.drop(view)

			return taken
		}

		expect(await take(0, 4_000, true)).toEqual(["0,0", "78,0"])
		// Rows 5,000 and 5,001, the shown row above them (row 2) and the one below.
		expect((await take(4_001, 6_000, false)).toSorted()).toEqual(["0,0", "1406,0", "78,0"])
		expect((await take(6_001, 99_999, false)).toSorted()).toEqual(["1406,0", "78,0"])
		// Each asked for once.
		expect(asked.flat().toSorted()).toEqual(["0,0", "1406,0", "78,0"])
	})

	it("hold the first cells of the blocks a slice shows until no later one does, never twice", async () => {
		// One block from above the page, one from beside it (its first cell's tile that of the first), and one in the second
		// slice only.
		const merges = Uint32Array.from([10, 0, 220, 101, 230, 0, 300, 100, 600, 0, 601, 100])
		const sheet = printed(1_000, 120, { merges })
		const whole = page({ first: 200, last: 999 }, { first: 100, last: 110 }, { first: 20, last: 20 })
		const view = pageView(sheet, whole)
		const { asked, fetch } = asking()
		const tiles = new SliceTiles(view, pageMerges(view, merges), fetch, none)
		const slices = [
			{ first: 200, last: 499 },
			{ first: 500, last: 999 }
		].map((span, k) => sliceView(sheet, whole, slicePage(whole, span, k === 0), k === 0).view)
		const taken: string[][] = []

		for (const slice of slices) {
			taken.push((await tiles.take(slice)).map(name))
			tiles.drop(slice)
		}

		expect(taken[0]).toContain("0,0")
		expect(taken[0]).toContain("3,0")
		expect(taken[0]).not.toContain("9,0")
		expect(taken[1]).toContain("9,0")
		expect(taken[1]).not.toContain("0,0")

		for (const list of taken) expect(new Set(list).size).toBe(list.length)

		expect(new Set(asked.flat()).size).toBe(asked.flat().length)
	})
})
