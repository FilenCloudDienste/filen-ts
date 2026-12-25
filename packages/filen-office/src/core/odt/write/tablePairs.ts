import type { XmlDocument } from "../../xml/index"
import { cellColumns, cellsOf, cellText, showsText } from "./cells"
import type { StatedLine } from "./inverse"
import { childNamed } from "./meaning"
import type { UnitTree } from "./plan"

// A source table and the edited one written in its place: which of its cells an edited cell is, and not merely one in
// the place of a cell that went.

export interface PairedCell {
	readonly tc: number
	// The grid column it starts in.
	readonly column: number
	// What it shows (cellText), "" for nothing.
	readonly text: string
	// Whether it is of a vertical merge, and whether one above stands for it.
	readonly merged: boolean
	readonly covered: boolean
}

// A border a source cell states, and where.
export interface PlacedLine extends StatedLine {
	readonly row: number
	readonly column: number
	readonly side: string
}

export class TablePair {
	readonly tree: UnitTree
	// Each source row's element, and the edited row it became (-1: none).
	readonly elements: readonly number[]
	readonly rows: ArrayLike<number>
	private readonly tDoc: XmlDocument
	private readonly tRows: readonly number[]
	private readonly eDoc: XmlDocument
	private readonly eRows: readonly number[]
	// Where each grid column went (-1: nowhere; undefined: all are where they were).
	private readonly columns: readonly number[] | undefined
	private readonly sources = new Map<number, readonly PairedCell[]>()
	private readonly edited = new Map<number, readonly PairedCell[]>()
	// Each edited row's source row (-1: none).
	private origins: Int32Array | undefined = undefined
	private readonly standing = new Map<number, boolean>()
	private readonly upright = new Map<number, boolean>()
	private readonly eRowAt: ReadonlyMap<number, number>
	// The double lines of its cells in their rows' order, by what they read as and by that and their side (sideOf).
	lines: ReadonlyMap<string, readonly PlacedLine[]> | undefined = undefined

	constructor(
		tree: UnitTree,
		elements: readonly number[],
		before: { readonly document: XmlDocument; readonly rows: readonly number[] },
		after: { readonly document: XmlDocument; readonly rows: readonly number[] },
		rows: ArrayLike<number>,
		columns?: readonly number[]
	) {
		this.tree = tree
		this.elements = elements
		this.tDoc = before.document
		this.tRows = before.rows
		this.eDoc = after.document
		this.eRows = after.rows
		this.eRowAt = new Map(after.rows.map((tr, row) => [tr, row]))
		this.rows = rows
		this.columns = columns
	}

	tRowAt(row: number): number {
		return this.tRows[row] ?? -1
	}

	sourceCells(row: number): readonly PairedCell[] {
		return known(this.sources, row, () => pairedCells(this.tDoc, this.tRows[row] ?? -1))
	}

	editedCells(row: number): readonly PairedCell[] {
		return known(this.edited, row, () => pairedCells(this.eDoc, this.eRows[row] ?? -1))
	}

	// The edited cell where a source cell went: by its column, else the one of its row that alone shows what it alone did.
	placeOf(row: number, cell: PairedCell): PairedCell | undefined {
		const at = this.rows[row] ?? -1

		if (at < 0) return undefined

		const column = this.columns === undefined ? cell.column : (this.columns[cell.column] ?? -1)
		const placed = this.editedCells(at).find(item => item.column === column)

		if (cell.text === "" || (placed !== undefined && holds(placed, cell)) || !alone(this.sourceCells(row), cell)) return placed

		const moved = this.editedCells(at).find(item => item.text === cell.text)

		return moved !== undefined && alone(this.editedCells(at), moved) ? moved : placed
	}

	// Whether `now`, in the place of a source cell, is that cell: it shows the same, its row and its column stayed, or the
	// table has no other.
	isSame(row: number, cell: PairedCell, now: PairedCell): boolean {
		if (cell.text !== "" && holds(now, cell)) return true
		if (now.text !== "" && this.sourceCells(row).some(item => item.text === now.text)) return false

		return (this.rowStays(row) && this.columnStays(cell.column)) || this.isSole()
	}

	private isSole(): boolean {
		return this.tRows.length === 1 && this.eRows.length === 1 && this.sourceCells(0).length === 1 && this.editedCells(0).length === 1
	}

	// The source row an edited one stands at: the one paired with it, else with the nearest above it. `staying`: only one
	// that is still the same.
	sourceRow(row: number, staying = false): number {
		if (this.origins === undefined) {
			this.origins = new Int32Array(this.eRows.length).fill(-1)

			for (let k = 0; k < this.rows.length; k++) {
				const to = this.rows[k] ?? -1

				if (to >= 0) this.origins[to] = k
			}
		}

		for (let above = row; above >= 0; above--) {
			const at = this.origins[above] ?? -1

			if (at >= 0 && (!staying || this.rowStays(at))) return at
		}

		return 0
	}

	rowOf(tr: number): number {
		return this.eRowAt.get(tr) ?? -1
	}

	// The line that reads as `reading` nearest to `side` of a cell in source row `row` and grid column `column`: one of
	// that side, else any; of two as near, the one above, then on the left.
	lineAt(reading: string, side: string, row: number, column: number): PlacedLine | undefined {
		const lines = this.lines?.get(sideOf(reading, side)) ?? this.lines?.get(reading) ?? []
		let below = 0

		for (let end = lines.length; below < end;) {
			const middle = (below + end) >> 1

			if ((lines[middle]?.row ?? 0) < row) below = middle + 1
			else end = middle
		}

		let best: PlacedLine | undefined
		let least = Infinity

		for (let k = below - 1; k >= 0; k--) {
			const line = lines[k]

			if (line === undefined || row - line.row > least) break

			const away = row - line.row + Math.abs(line.column - column)

			if (away <= least) [best, least] = [line, away]
		}

		for (let k = below; k < lines.length; k++) {
			const line = lines[k]

			if (line === undefined || line.row - row > least) break

			const away = line.row - row + Math.abs(line.column - column)

			if (away < least) [best, least] = [line, away]
		}

		return best
	}

	// Whether half of what a row shows is as it was.
	private rowStays(row: number): boolean {
		return known(this.standing, row, () => {
			const cells = this.sourceCells(row).flatMap(cell => {
				const now = this.placeOf(row, cell)

				return now === undefined ? [] : [{ cell, now }]
			})

			return half(cells) ?? this.tRows.length === this.eRows.length
		})
	}

	private columnStays(column: number): boolean {
		return known(this.upright, column, () => {
			const cells: { cell: PairedCell; now: PairedCell }[] = []

			for (let row = 0; row < this.rows.length; row++) {
				if ((this.rows[row] ?? -1) < 0 || !this.rowStays(row)) continue

				const cell = this.sourceCells(row).find(item => item.column === column)
				const now = cell === undefined ? undefined : this.placeOf(row, cell)

				if (cell !== undefined && now !== undefined) cells.push({ cell, now })
			}

			return half(cells) ?? this.columns === undefined
		})
	}
}

// The key of the lines of `side` that read as `reading`.
export function sideOf(reading: string, side: string): string {
	return `${side} ${reading}`
}

// Whether half of the pairs that show anything show the same (undefined: none shows anything). Merged cells only count
// where there are no others: a merge shows its text in whatever row is its first now.
function half(pairs: readonly { readonly cell: PairedCell; readonly now: PairedCell }[]): boolean | undefined {
	const shown = pairs.filter(({ cell, now }) => cell.text !== "" || now.text !== "")
	const unmerged = shown.filter(({ cell, now }) => !cell.merged && !now.merged)
	const told = unmerged.length > 0 ? unmerged : shown

	return told.length === 0 ? undefined : told.filter(({ cell, now }) => holds(now, cell)).length * 2 >= told.length
}

// Whether an edited cell shows what a source one did, and nothing or further paragraphs after it (a cell joined with it).
function holds(now: PairedCell, cell: PairedCell): boolean {
	return now.text === cell.text || (cell.text !== "" && now.text.startsWith(`${cell.text}\n`))
}

// Whether no other cell shows what `cell` shows.
function alone(cells: readonly PairedCell[], cell: PairedCell): boolean {
	return cells.every(item => item === cell || item.text !== cell.text)
}

function known<T>(from: Map<number, T>, key: number, make: () => T): T {
	const found = from.get(key)

	if (found !== undefined) return found

	const made = make()

	from.set(key, made)

	return made
}

function pairedCells(document: XmlDocument, row: number): PairedCell[] {
	const cells = row < 0 ? [] : cellsOf(document, row)
	const columns = cellColumns(document, cells)

	return cells.map((tc, k) => {
		const merge = mergeOf(document, tc)
		const text = cellText(document, tc)

		return {
			tc,
			column: columns[k] ?? 0,
			text: showsText(text) ? text : "",
			merged: merge !== undefined,
			covered: merge === "continue"
		}
	})
}

// A cell's vertical merge (w:vMerge): the one it starts, or goes on with.
export function mergeOf(document: XmlDocument, tc: number): "restart" | "continue" | undefined {
	const tcPr = childNamed(document, tc, "tcPr")
	const merge = tcPr < 0 ? -1 : childNamed(document, tcPr, "vMerge")

	return merge < 0 ? undefined : document.attribute(merge, "w:val") === "restart" ? "restart" : "continue"
}
