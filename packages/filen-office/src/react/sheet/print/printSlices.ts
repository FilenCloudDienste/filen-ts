import type { PrintPage } from "../../../core/sheet/print/paginate"
import type { SheetPrintSpan } from "../../../core/sheet/print/setup"
import {
	SHEET_MAX_COLS,
	TILE_COLS,
	TILE_ROWS,
	tileColOf,
	tilePositionCol,
	tilePositionRow,
	tileRowOf,
	type SheetRange,
	type SheetTile
} from "../../../core/sheet/protocol"
import { shownIndex, shownIndices } from "../axis"
import { MARGIN_COLS, shownIn, spanTileCols, spanTileRows, spanTiles, tileSpans, type AxisView, type GridView } from "../view"
import { pageView, type PrintedSheet } from "./printPage"

// The tiles a printed page draws from. As the grid's (frameTiles): those holding a shown row and column of the page (a
// filtered sheet's hidden runs are never fetched), those of the columns beside it whose text may run on into it, and
// the tile of the first cell of every merged block that shows on it, where its text and look are.
//
// A page with many cells is drawn in slices: bands of its rows, each from the tiles around it only, one after another
// with a turn between them (the print's SVG on the page's thread) and a cancellation check. A band's working memory
// (its tiles, its page model, the texts it keeps for the tagged PDF) is the band's, never the page's. Bands are cut
// between rows no merged cell crosses, so every block is drawn whole by one band.
//
// Before a slice is drawn the page's cells are counted (tiles fetched a few at a time and let go): a page past
// MAX_PAGE_CELLS is refused without drawing anything.

// Tiles a page draws from at once, unsliced (the columns beside it and merged blocks' first cells aside), and asked for
// in one request: 32,768 cells at most.
export const SLICE_TILES = 16

const SHEET_TILE_COLS = SHEET_MAX_COLS / TILE_COLS

function tileNumber(tileRow: number, tileCol: number): number {
	return tileRow * SHEET_TILE_COLS + tileCol
}

function overlaps(view: AxisView, first: number, last: number): boolean {
	return (first <= view.last && last >= view.first) || (first < view.frozenEnd && last >= view.frozenFirst)
}

// Whether a merged block reaches into the view's rows (hidden ones included): the painter then draws its first cell.
export function meetsRows(view: GridView, merge: SheetRange): boolean {
	return overlaps(view.rows, merge.startRow, merge.endRow)
}

// The merged blocks (`merges`: start row, start column, end row, end column) reaching into a page's rows and columns,
// hidden ones included.
export function pageMerges(view: GridView, merges: Uint32Array): SheetRange[] {
	const out: SheetRange[] = []

	for (let k = 0; k + 3 < merges.length; k += 4) {
		const startRow = merges[k] ?? 0
		const startCol = merges[k + 1] ?? 0
		const endRow = merges[k + 2] ?? 0
		const endCol = merges[k + 3] ?? 0

		if (overlaps(view.rows, startRow, endRow) && overlaps(view.cols, startCol, endCol)) out.push({ startRow, startCol, endRow, endCol })
	}

	return out
}

// A page's tiles, each once, in requests of SLICE_TILES: tile row and column pairs. Null when its own are too many to
// draw at once (it is drawn in slices). `merges`: pageMerges.
export function pageRequests(view: GridView, merges: readonly SheetRange[]): number[][] | null {
	const rows = tileSpans(view.rows, 0)
	const own = spanTileRows(view.rows.axis, rows).size * spanTileCols(view.cols.axis, tileSpans(view.cols, 0)).size

	if (own > SLICE_TILES) return null

	const coordinates = spanTiles(view, rows, tileSpans(view.cols, MARGIN_COLS), merges)
	const seen = new Set<number>()
	const requests: number[][] = []
	let request: number[] = []

	for (let k = 0; k + 1 < coordinates.length; k += 2) {
		const tileRow = coordinates[k] ?? 0
		const tileCol = coordinates[k + 1] ?? 0
		const tile = tileNumber(tileRow, tileCol)

		if (seen.has(tile)) continue

		seen.add(tile)

		if (request.length === 0) requests.push(request)

		request.push(tileRow, tileCol)

		if (request.length >= 2 * SLICE_TILES) request = []
	}

	return requests
}

// Which of a tile's `size` indices from `start` are shown in the view.
export function shownOffsets(view: AxisView, start: number, size: number): boolean[] {
	const out: boolean[] = new Array<boolean>(size).fill(false)

	for (const [first, last] of tileSpans(view, 0))
		for (const index of shownIndices(view.axis, Math.max(first, start), Math.min(last, start + size - 1))) out[index - start] = true

	return out
}

// What a page holds: its cells (the title rows and columns repeated on it included), per row of its own, and the
// columns of every entry of the tiles read (where any text drawn on the page belongs) and of the merged blocks' first
// cells. Hidden cells are not counted.
export interface PageSurvey {
	readonly cells: number
	// By row of the page's own, from its first.
	readonly rowCells: Uint32Array
	readonly columns: ReadonlySet<number>
}

export type TileFetch = (coordinates: Uint32Array) => Promise<readonly SheetTile[]>

function* tilePairs(tileRows: Iterable<number>, tileCols: ReadonlySet<number>): Generator<readonly [number, number]> {
	for (const tileRow of tileRows) for (const tileCol of tileCols) yield [tileRow, tileCol]
}

// Asks for tiles (tile row and column pairs), SLICE_TILES at a time, until `each` answers false.
async function fetchTiles(
	pairs: Iterable<readonly [number, number]>,
	fetch: TileFetch,
	between: () => Promise<void>,
	each: (tiles: readonly SheetTile[]) => boolean
): Promise<boolean> {
	const batch: number[] = []
	const flush = async (): Promise<boolean> => {
		if (batch.length === 0) return true

		const tiles = await fetch(Uint32Array.from(batch))

		batch.length = 0
		await between()

		return each(tiles)
	}

	for (const [tileRow, tileCol] of pairs) {
		batch.push(tileRow, tileCol)

		if (batch.length >= 2 * SLICE_TILES && !(await flush())) return false
	}

	return flush()
}

// The page's cells counted, or null past `limit`: its tiles asked for a few at a time and let go. `merges`: pageMerges.
export async function surveyPage(
	view: GridView,
	merges: readonly SheetRange[],
	fetch: TileFetch,
	limit: number,
	between: () => Promise<void>
): Promise<PageSurvey | null> {
	const { rows, cols } = view
	const rowCells = new Uint32Array(rows.last - rows.first + 1)
	const columns = new Set<number>()
	let cells = 0

	for (const merge of merges) columns.add(merge.startCol)

	const pairs = tilePairs(spanTileRows(rows.axis, tileSpans(rows, 0)), spanTileCols(cols.axis, tileSpans(cols, MARGIN_COLS)))
	const counted = await fetchTiles(pairs, fetch, between, tiles => {
		for (const tile of tiles) {
			const firstRow = tile.tileRow * TILE_ROWS
			const firstCol = tile.tileCol * TILE_COLS
			const rowShown = shownOffsets(rows, firstRow, TILE_ROWS)
			const colShown = shownOffsets(cols, firstCol, TILE_COLS)

			for (let entry = 0; entry < tile.count; entry++) {
				const position = tile.positions[entry] ?? 0
				const row = tilePositionRow(position)
				const col = tilePositionCol(position)

				if (rowShown[row] !== true) continue

				columns.add(firstCol + col)

				if (colShown[col] !== true) continue

				cells++

				const own = firstRow + row - rows.first

				if (own >= 0 && own < rowCells.length) rowCells[own] = (rowCells[own] ?? 0) + 1
			}
		}

		return cells <= limit
	})

	return counted ? { cells, rowCells, columns } : null
}

// The page's own rows in bands of about `size` cells, cut only between rows no merged cell over the page's columns
// crosses (`merges`: start row, start column, end row, end column).
export function planSlices(page: PrintPage, survey: PageSurvey, merges: Uint32Array, size: number): SheetPrintSpan[] {
	const { first, last } = page.rows
	// Per row, whether a block crosses from it to the next (a running sum of starts and ends).
	const crossing = new Int32Array(last - first + 2)

	for (let k = 0; k + 3 < merges.length; k += 4) {
		const top = merges[k] ?? 0
		const left = merges[k + 1] ?? 0
		const bottom = merges[k + 2] ?? 0
		const right = merges[k + 3] ?? 0
		const meets = (span: SheetPrintSpan | null): boolean => span !== null && left <= span.last && right >= span.first

		if (bottom <= top || bottom < first || top > last || !(meets(page.cols) || meets(page.titleCols))) continue

		const from = Math.max(top, first) - first
		const to = Math.min(bottom, last + 1) - first

		crossing[from] = (crossing[from] ?? 0) + 1
		crossing[to] = (crossing[to] ?? 0) - 1
	}

	const spans: SheetPrintSpan[] = []
	let start = first
	let cells = 0
	let open = 0

	for (let row = first; row <= last; row++) {
		open += crossing[row - first] ?? 0
		cells += survey.rowCells[row - first] ?? 0

		if (cells >= size && row < last && open === 0) {
			spans.push({ first: start, last: row })
			start = row + 1
			cells = 0
		}
	}

	spans.push({ first: start, last })

	return spans
}

// A slice of a page: its rows `span` (the title rows on the first only, above it as on the page).
export function slicePage(page: PrintPage, span: SheetPrintSpan, first: boolean): PrintPage {
	return { ...page, rows: span, titleRows: first ? page.titleRows : null }
}

// A slice's view, and where it starts in the page's (px at 100 %): the column letters on the first only.
export function sliceView(printed: PrintedSheet, page: PrintPage, slice: PrintPage, first: boolean): { view: GridView; top: number } {
	const view = pageView(printed, slice)

	if (first) return { view, top: 0 }

	const whole = pageView(printed, page)
	const rows = { ...view.rows, header: 0, view: view.rows.view - view.rows.header }
	const axis = printed.rows

	return {
		view: { ...view, rows, height: rows.view },
		top: whole.rows.header + whole.rows.frozenSize + axis.offset(slice.rows.first) - axis.offset(page.rows.first)
	}
}

// The tiles slices draw from: by tile row over the page's columns, those of a slice's shown rows and of the shown rows
// beside them on the page (a border between two rows is the heavier of theirs), the first slice's title rows' too; and
// apart, the tiles of merged blocks' first cells that lie elsewhere, held until the last row a block needs them for.
export class SliceTiles {
	private readonly held = new Map<number, readonly SheetTile[]>()
	private readonly firsts = new Map<number, SheetTile>()
	private readonly firstsUntil = new Map<number, number>()
	private readonly tileCols: ReadonlySet<number>
	private readonly merges: readonly SheetRange[]
	private readonly rows: AxisView
	private readonly fetch: TileFetch
	private readonly between: () => Promise<void>

	// `merges`: pageMerges of the page's view.
	constructor(view: GridView, merges: readonly SheetRange[], fetch: TileFetch, between: () => Promise<void>) {
		const { axis } = view.cols
		const shown = tileSpans(view.cols, 0)

		this.rows = view.rows
		this.tileCols = spanTileCols(axis, tileSpans(view.cols, MARGIN_COLS))
		this.merges = merges.filter(merge => shownIn(axis, shown, merge.startCol, merge.endCol))
		this.fetch = fetch
		this.between = between

		for (const merge of this.merges) {
			const tile = tileNumber(tileRowOf(merge.startRow), tileColOf(merge.startCol))

			this.firstsUntil.set(tile, Math.max(this.firstsUntil.get(tile) ?? 0, merge.endRow))
		}
	}

	// The tiles a slice of the page draws from, by its view.
	async take(slice: GridView): Promise<SheetTile[]> {
		const { axis, first, last } = this.rows
		const own = tileSpans(slice.rows, 0)
		const before = shownIndex(axis, slice.rows.first - 1, -1)
		const after = slice.rows.last < last ? shownIndex(axis, slice.rows.last + 1, 1) : -1
		const spans = [...own]

		if (before >= first) spans.push([before, before])
		if (after >= 0 && after <= last) spans.push([after, after])

		const wanted = spanTileRows(axis, spans)
		const wantedFirsts = new Set<number>()

		for (const merge of this.merges) {
			const tileRow = tileRowOf(merge.startRow)
			const tileCol = tileColOf(merge.startCol)

			if (wanted.has(tileRow) && this.tileCols.has(tileCol)) continue
			if (shownIn(axis, own, merge.startRow, merge.endRow)) wantedFirsts.add(tileNumber(tileRow, tileCol))
		}

		const fetched = new Map<number, SheetTile[]>()

		for (const tileRow of wanted) if (!this.held.has(tileRow)) fetched.set(tileRow, [])

		const pairs = [...tilePairs(fetched.keys(), this.tileCols)]

		for (const tile of wantedFirsts)
			if (!this.firsts.has(tile)) pairs.push([Math.floor(tile / SHEET_TILE_COLS), tile % SHEET_TILE_COLS])

		await fetchTiles(pairs, this.fetch, this.between, tiles => {
			for (const tile of tiles) {
				const row = this.tileCols.has(tile.tileCol) ? fetched.get(tile.tileRow) : undefined

				if (row === undefined) this.firsts.set(tileNumber(tile.tileRow, tile.tileCol), tile)
				else row.push(tile)
			}

			return true
		})

		for (const [tileRow, tiles] of fetched) this.held.set(tileRow, tiles)

		const out: SheetTile[] = []

		for (const tileRow of wanted) for (const tile of this.held.get(tileRow) ?? []) out.push(tile)

		for (const wantedFirst of wantedFirsts) {
			const tile = this.firsts.get(wantedFirst)

			if (tile !== undefined) out.push(tile)
		}

		return out
	}

	// Lets go of the tiles above a slice's last shown row, the only one of its rows the next slice reads, and of the
	// merged blocks' first cells no later slice needs.
	drop(slice: GridView): void {
		const keep = tileRowOf(Math.max(0, shownIndex(this.rows.axis, slice.rows.last, -1)))

		for (const tileRow of [...this.held.keys()]) if (tileRow < keep) this.held.delete(tileRow)
		for (const tile of [...this.firsts.keys()]) if ((this.firstsUntil.get(tile) ?? 0) <= slice.rows.last) this.firsts.delete(tile)
	}
}
