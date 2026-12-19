import { refItem, refPart } from "./edits"

// The geometry tables were last laid out with, by row (a ref): the grid column widths of the row's table and the
// row's height (px), for edits that keep what is shown (fixed column widths, rows made equally tall), and the keys
// of the cells whose boxes the pages hold (for pointing at a cell's edge). Kept only in layouts for editing; a
// page laid out again overwrites what it laid out before, and the rows and cells of overlay parts the edits dropped
// go (release).

export interface LaidRow {
	readonly grid: readonly number[]
	readonly height: number
}

interface Entry {
	grid: readonly number[]
	// The heights of the row's parts, one per page it runs on in turn.
	parts: number[]
}

export class LaidTables {
	// By part index, then item.
	private readonly parts = new Map<number, Map<number, Entry>>()
	// The keys of the cells whose boxes the pages hold (PageGraphic.CELL), by part index then item, and the cell (a
	// ref) of each key. Keys start at 1.
	private readonly cellKeys = new Map<number, Map<number, number>>()
	private readonly cells = new Map<number, number>()
	private nextKey = 1

	// Part `part` (0: the first) of row `row` drawn `height` tall in a table of grid `grid`; `last`: the row ends
	// there. A layout restarting at a page never starts in a split row (layout/table snapshot), and one meeting an
	// earlier layout again keeps the parts after it as recorded.
	record(row: number, grid: readonly number[], height: number, part: number, last: boolean): void {
		const partIndex = refPart(row)
		const item = refItem(row)
		let items = this.parts.get(partIndex)

		if (items === undefined) {
			items = new Map()
			this.parts.set(partIndex, items)
		}

		let entry = items.get(item)

		if (entry === undefined) {
			entry = { grid, parts: [] }
			items.set(item, entry)
		}

		entry.grid = grid
		entry.parts[part] = height

		if (last) entry.parts.length = part + 1
	}

	row(row: number): LaidRow | undefined {
		const entry = this.parts.get(refPart(row))?.get(refItem(row))

		if (entry === undefined) return undefined

		let height = 0

		for (const part of entry.parts) height += part ?? 0

		return { grid: entry.grid, height }
	}

	// The key of cell `cell` (a ref) for its boxes on the pages.
	cellKey(cell: number): number {
		const partIndex = refPart(cell)
		const item = refItem(cell)
		let items = this.cellKeys.get(partIndex)

		if (items === undefined) {
			items = new Map()
			this.cellKeys.set(partIndex, items)
		}

		let key = items.get(item)

		if (key === undefined) {
			key = this.nextKey++
			items.set(item, key)
			this.cells.set(key, cell)
		}

		return key
	}

	// The cell (a ref) of a cell box's key.
	cellOf(key: number): number | undefined {
		return this.cells.get(key)
	}

	// Forgets the rows and cells of the parts `gone` tells.
	release(gone: (part: number) => boolean): void {
		for (const part of this.parts.keys()) if (gone(part)) this.parts.delete(part)

		for (const [part, items] of this.cellKeys) {
			if (!gone(part)) continue

			for (const key of items.values()) this.cells.delete(key)

			this.cellKeys.delete(part)
		}
	}
}
