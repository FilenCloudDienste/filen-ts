import {
	AxisFlag,
	TILE_COLS,
	TILE_ROWS,
	tileKey,
	tileKeyCol,
	tileKeyRow,
	tileKeySheet,
	tileRowOf,
	type SheetAxisLayout,
	type SheetChange,
	type SheetId,
	type SheetRange
} from "../../core/sheet/protocol"
// The axis.fit command's type (erased: no core code comes with it).
import type {} from "../../core/xlsx/edit/formatFeature"
import type { SheetGridModel } from "./model"
import { wrapsText, type TextMeasurer } from "./paint/text"
import { wrappedCellHeight } from "./rowHeight"
import { settled } from "./settled"
import { entryText, regionHoldsTile, type GridTile } from "./tiles"

// Rows without a height of their own fit their wrapped text, as Excel fits them when wrapped text changes (wrap
// turned on or off, an entry, a column's width): the core measures no text, so the grid measures the wrapped cells
// of the rows an edit touched, as it draws them, and sends their heights (axis.fit), one step a user can undo. Only
// rows whose tiles the grid holds (on screen or about to be) are measured, never the sheet at open: a file's
// saved heights show as they are. So a column shown again, or one with a new width, refits the held rows alone.

export interface TextMeasure {
	// Null while the grid draws nothing (no canvas yet).
	measurer(): TextMeasurer | null
	// The theme's font stack, for a family the file names but the platform lacks.
	font(): string
}

// The cells of each row in one tile that has wrapped text, as a string (column, style and text of each): a row is
// fitted when this changed, or when it is there on one side of an edit only. Rows without wrapped text build none.
function rowLooks(model: SheetGridModel, tile: GridTile): Map<number, string> {
	const looks = new Map<number, string>()
	let start = 0

	// Positions ascend row by row, so each row's entries are one run.
	while (start < tile.count) {
		const local = Math.floor((tile.positions[start] ?? 0) / TILE_COLS)
		let end = start
		let wraps = false

		for (; end < tile.count && Math.floor((tile.positions[end] ?? 0) / TILE_COLS) === local; end++)
			if (!wraps && wrapsText(model.style(tile.styles[end] ?? 0)) && entryText(tile, end) !== "") wraps = true

		if (wraps) {
			let look = ""

			for (let i = start; i < end; i++)
				look += `${String((tile.positions[i] ?? 0) % TILE_COLS)}\u0000${String(tile.styles[i] ?? 0)}\u0000${entryText(tile, i)}\u0000`

			looks.set(tile.tileRow * TILE_ROWS + local, look)
		}

		start = end
	}

	return looks
}

// The first entry of a tile at or after a position.
function entryAt(tile: GridTile, position: number): number {
	let low = 0
	let high = tile.count

	while (low < high) {
		const mid = (low + high) >>> 1

		if ((tile.positions[mid] ?? 0) < position) low = mid + 1
		else high = mid
	}

	return low
}

// The merges over each of the rows, for those rows only; null when the sheet has none.
function mergesByRow(merges: readonly SheetRange[], rows: ReadonlySet<number>): Map<number, SheetRange[]> | null {
	if (merges.length === 0) return null

	const sorted = Uint32Array.from(rows).sort()
	const byRow = new Map<number, SheetRange[]>()

	for (const merge of merges) {
		let low = 0
		let high = sorted.length

		while (low < high) {
			const mid = (low + high) >>> 1

			if ((sorted[mid] ?? 0) < merge.startRow) low = mid + 1
			else high = mid
		}

		for (let k = low; k < sorted.length && (sorted[k] ?? 0) <= merge.endRow; k++) {
			const row = sorted[k] ?? 0
			const known = byRow.get(row)

			if (known === undefined) byRow.set(row, [merge])
			else known.push(merge)
		}
	}

	return byRow
}

// The width a column's entry is drawn at, 100 %: none while it is hidden.
function drawnWidth(cols: SheetAxisLayout, k: number): number {
	return ((cols.flags[k] ?? 0) & AxisFlag.HIDDEN) !== 0 ? 0 : (cols.sizes[k] ?? cols.defaultSize)
}

// The columns whose text rewraps between two layouts of a sheet's columns, their drawn widths differing (one hidden
// now shows none, so its rows stay as they are); null: every column (the default width).
function changedCols(before: SheetAxisLayout, after: SheetAxisLayout): Set<number> | null {
	if (before.defaultSize !== after.defaultSize) return null

	const widths = new Map<number, number>()
	const changed = new Set<number>()

	before.indices.forEach((col, k) => widths.set(col, drawnWidth(before, k)))
	after.indices.forEach((col, k) => {
		const width = drawnWidth(after, k)

		if (width !== 0 && width !== (widths.get(col) ?? before.defaultSize)) changed.add(col)

		widths.delete(col)
	})

	// Back at the default width.
	for (const [col, width] of widths) if (width !== after.defaultSize) changed.add(col)

	return changed
}

export class RowFitter {
	private readonly model: SheetGridModel
	private measure: TextMeasure | null = null
	// Tiles an edit changes, with their rows' looks before it; the rows a column's new width rewraps.
	private readonly before = new Map<number, Map<number, string>>()
	private readonly rewrapped = new Map<SheetId, Set<number>>()
	private scheduled = false
	private held = 0

	constructor(model: SheetGridModel) {
		this.model = model
	}

	// Measures with the grid's text measurer while attached; returns the detach.
	attach(measure: TextMeasure): () => void {
		this.measure = measure

		return () => {
			if (this.measure === measure) this.measure = null

			this.before.clear()
			this.rewrapped.clear()
		}
	}

	// What an edit changes, before it is folded in: the held tiles it patches or drops, kept as they look now; and
	// the rows with wrapped text in a column whose width changes.
	changed(change: SheetChange): void {
		if (this.measure === null) return

		const model = this.model
		const keep = (key: number): void => {
			const tile = model.tiles.peek(key)

			if (tile !== undefined && !this.before.has(key)) this.before.set(key, rowLooks(model, tile))
		}

		for (const patch of change.patches) keep(tileKey(patch.sheet, patch.tileRow, patch.tileCol))

		for (const region of change.invalidated)
			for (const key of model.tiles.keys())
				if (regionHoldsTile(region, tileKeySheet(key), tileKeyRow(key), tileKeyCol(key))) keep(key)

		for (const patch of change.layouts) {
			const cols = patch.layout.cols
			const held = model.layout(patch.sheet)?.cols

			if (cols === undefined || held === undefined) continue

			const changed = changedCols(held, cols)

			if (changed !== null && changed.size === 0) continue

			let rows = this.rewrapped.get(patch.sheet)

			for (const key of model.tiles.keys()) {
				const tile = model.tiles.peek(key)

				if (tile === undefined || tile.sheet !== patch.sheet) continue

				for (let i = 0; i < tile.count; i++) {
					const position = tile.positions[i] ?? 0

					if (changed !== null && !changed.has(tile.tileCol * TILE_COLS + (position % TILE_COLS))) continue
					if (!wrapsText(model.style(tile.styles[i] ?? 0))) continue

					if (rows === undefined) {
						rows = new Set()
						this.rewrapped.set(patch.sheet, rows)
					}

					rows.add(tile.tileRow * TILE_ROWS + Math.floor(position / TILE_COLS))
				}
			}
		}

		this.schedule()
	}

	// Tiles that came in: a dropped one an edit changed is compared now.
	arrived(keys: Iterable<number>): void {
		if (this.measure === null || this.before.size === 0) return

		for (const key of keys) {
			if (this.before.has(key)) {
				this.schedule()

				return
			}
		}
	}

	// An undo, a redo or a group's rollback goes out: a fit sent before its answer would be made after it, and end what
	// can be redone.
	hold(): void {
		this.held++
	}

	// `restored`: everything is as it was (a group rolled back), the heights with it.
	release(restored = false): void {
		this.held--

		if (restored) {
			this.before.clear()
			this.rewrapped.clear()
		}

		this.schedule()
	}

	private schedule(): void {
		if (this.scheduled || (this.before.size === 0 && this.rewrapped.size === 0)) return

		this.scheduled = true
		// After the change is folded in and drawn, so the widths and tiles measured are the new ones.
		setTimeout(() => {
			this.scheduled = false
			this.run()
		}, 0)
	}

	private run(): void {
		if (this.held > 0) return

		const measurer = this.measure?.measurer() ?? null
		const snapshot = this.model.getSnapshot()

		// While steps can be redone the changes came from the history, which holds the heights that go with them; a fit
		// would be a new step, and end the redo.
		if (
			measurer === null ||
			this.measure === null ||
			snapshot.readOnly ||
			snapshot.writability.state === "viewOnly" ||
			snapshot.state.canRedo
		) {
			this.before.clear()
			this.rewrapped.clear()

			return
		}

		const rows = new Map<SheetId, Set<number>>()
		const rowsOf = (sheet: SheetId): Set<number> => {
			let set = rows.get(sheet)

			if (set === undefined) {
				set = new Set()
				rows.set(sheet, set)
			}

			return set
		}
		// Rows that wrapped before an edit: sent even when nothing wraps now (wrap turned off).
		const wrappedBefore = new Set<number>()

		for (const [key, before] of this.before) {
			const tile = this.model.tiles.peek(key)

			// Dropped and not back yet: compared when it arrives.
			if (tile === undefined) continue

			this.before.delete(key)

			const after = rowLooks(this.model, tile)
			const sheet = tileKeySheet(key)

			for (const [row, was] of before) {
				if (after.get(row) === was) continue

				rowsOf(sheet).add(row)
				wrappedBefore.add(row)
			}

			for (const row of after.keys()) if (!before.has(row)) rowsOf(sheet).add(row)
		}

		for (const [sheet, set] of this.rewrapped) for (const row of set) rowsOf(sheet).add(row)

		this.rewrapped.clear()

		for (const [sheet, set] of rows) {
			const fitted = measureRows(this.model, sheet, set, measurer, this.measure.font(), wrappedBefore)

			if (fitted !== null)
				settled(
					this.model.command(
						{
							type: "axis.fit",
							sheet,
							rows: fitted.rows,
							heights: fitted.heights,
							tiles: fitted.tiles
						},
						false
					)
				)
		}
	}
}

interface MeasuredRows {
	readonly rows: Uint32Array
	readonly heights: Float32Array
	// The tiles held in the rows' bands, as (tile row, tile column) pairs.
	readonly tiles: Uint32Array
}

// Each row's tallest wrapped cell among the tiles held, at 100 % (NaN: no wrapped text there, for a row that held
// some before), and those tiles. A hidden column draws no text, so its cells fit no row. Null when no row has wrapped
// text to fit.
export function measureRows(
	model: SheetGridModel,
	sheet: SheetId,
	rows: ReadonlySet<number>,
	measurer: TextMeasurer,
	fallback: string,
	wrappedBefore: ReadonlySet<number>
): MeasuredRows | null {
	const layout = model.layout(sheet)
	const axes = model.axes(sheet)

	if (layout === null || axes === null) return null

	const merges = mergesByRow(model.merges(layout), rows)
	const base = model.style(0)
	const tiles = new Map<number, GridTile[]>()

	for (const key of model.tiles.keys()) {
		const tile = model.tiles.peek(key)

		if (tile === undefined || tile.sheet !== sheet) continue

		const band = tiles.get(tile.tileRow)

		if (band === undefined) tiles.set(tile.tileRow, [tile])
		else band.push(tile)
	}

	const heights = new Map<number, number>()

	for (const row of rows) {
		const band = tiles.get(Math.floor(row / TILE_ROWS))

		if (band === undefined) continue

		let tallest = Number.NaN
		const local = (row % TILE_ROWS) * TILE_COLS
		const rowMerges = merges?.get(row)

		for (const tile of band) {
			const end = entryAt(tile, local + TILE_COLS)

			for (let i = entryAt(tile, local); i < end; i++) {
				const col = tile.tileCol * TILE_COLS + ((tile.positions[i] ?? 0) % TILE_COLS)
				const style = model.style(tile.styles[i] ?? 0)

				// Excel fits no row to a merged cell's text.
				if (!wrapsText(style)) continue
				if (rowMerges?.some(merge => col >= merge.startCol && col <= merge.endCol) === true) continue

				if (entryText(tile, i) === "") continue

				const width = axes.cols.size(col)

				if (width === 0) continue

				const height = wrappedCellHeight(model, tile, i, style, width / axes.scale, measurer, base, fallback)

				tallest = Number.isNaN(tallest) ? height : Math.max(tallest, height)
			}
		}

		if (!Number.isNaN(tallest) || wrappedBefore.has(row)) heights.set(row, tallest)
	}

	if (heights.size === 0) return null

	const sorted = [...heights.keys()].sort((a, b) => a - b)
	const measured: number[] = []

	for (const tileRow of new Set(sorted.map(tileRowOf))) for (const tile of tiles.get(tileRow) ?? []) measured.push(tileRow, tile.tileCol)

	return {
		rows: Uint32Array.from(sorted),
		heights: Float32Array.from(sorted, row => heights.get(row) ?? Number.NaN),
		tiles: Uint32Array.from(measured)
	}
}
