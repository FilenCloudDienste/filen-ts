import { SHEET_MAX_EDIT_CELLS, type SheetRange, type SheetRefusal } from "../protocol"
import { inGrid } from "./tools"

// Excel's Data > Consolidate and Calc's Data > Consolidate: several ranges summarized into one, cell by cell by
// position, or by the labels in their top row and left column (labels compared case aside, in the order they first
// appear). Each result is a value (Excel's links to the sources aside).

export type ConsolidateFunction =
	| "sum"
	| "count"
	| "average"
	| "max"
	| "min"
	| "product"
	| "countNums"
	| "stdDev"
	| "stdDevP"
	| "var"
	| "varP"

export const CONSOLIDATE_FUNCTIONS: readonly ConsolidateFunction[] = [
	"sum",
	"count",
	"average",
	"max",
	"min",
	"product",
	"countNums",
	"stdDev",
	"stdDevP",
	"var",
	"varP"
]

declare module "../protocol" {
	interface SheetCommandMap {
		// The sources summarized from `to` on. Writing over cells that hold data is refused (occupied) unless `replace`;
		// a source the result would overlap is refused.
		"data.consolidate": {
			readonly sheet: SheetId
			readonly to: { readonly row: number; readonly col: number }
			readonly sources: readonly { readonly sheet: SheetId; readonly range: SheetRange }[]
			readonly fn: ConsolidateFunction
			readonly topRow: boolean
			readonly leftColumn: boolean
			readonly replace?: boolean
		}
	}
}

// A source's cell: a number, other content as its text (counted by Count), or null for an empty cell.
export type ConsolidateValue = number | string | null

export interface ConsolidateSource {
	readonly rows: number
	readonly cols: number
	value(row: number, col: number): ConsolidateValue
	// What the cell shows, for a label.
	label(row: number, col: number): string
}

// The most source cells one consolidation reads.
export const MAX_CONSOLIDATE_CELLS = 4 * SHEET_MAX_EDIT_CELLS

export function consolidateRefusal(command: {
	readonly to: { readonly row: number; readonly col: number }
	readonly sources: readonly { readonly range: SheetRange }[]
	readonly fn: string
}): SheetRefusal | null {
	const { to, sources } = command

	if (!inGrid({ startRow: to.row, endRow: to.row, startCol: to.col, endCol: to.col })) return { reason: "tooLarge" }
	if (sources.length === 0 || !CONSOLIDATE_FUNCTIONS.includes(command.fn as ConsolidateFunction))
		return { reason: "unsupported", detail: "consolidate" }

	let cells = 0

	for (const { range } of sources) {
		if (!inGrid(range)) return { reason: "tooLarge" }

		cells += (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1)
	}

	return cells > MAX_CONSOLIDATE_CELLS ? { reason: "tooLarge" } : null
}

class Cell {
	count = 0
	numbers = 0
	sum = 0
	// Welford's running mean and sum of squared deviations.
	mean = 0
	deviations = 0
	product = 1
	min = Infinity
	max = -Infinity

	add(value: ConsolidateValue): void {
		if (value === null) return

		this.count++

		if (typeof value !== "number") return

		this.numbers++
		this.sum += value

		const delta = value - this.mean

		this.mean += delta / this.numbers
		this.deviations += delta * (value - this.mean)
		this.product *= value
		this.min = Math.min(this.min, value)
		this.max = Math.max(this.max, value)
	}

	result(fn: ConsolidateFunction): number | null {
		const n = this.numbers

		switch (fn) {
			case "count":
				return this.count === 0 ? null : this.count
			case "countNums":
				return this.count === 0 ? null : n
			default:
				break
		}

		if (n === 0) return null

		const mean = this.sum / n
		const deviations = this.deviations

		switch (fn) {
			case "sum":
				return this.sum
			case "average":
				return mean
			case "max":
				return this.max
			case "min":
				return this.min
			case "product":
				return this.product
			case "var":
				return n < 2 ? null : deviations / (n - 1)
			case "varP":
				return deviations / n
			case "stdDev":
				return n < 2 ? null : Math.sqrt(deviations / (n - 1))
			case "stdDevP":
				return Math.sqrt(deviations / n)
		}
	}
}

// The keys of one axis across the sources: by label (first appearance, case aside, blank labels skipped) or by
// position.
class Keys {
	private readonly index = new Map<string, number>()
	readonly labels: string[] = []
	size = 0

	at(label: string | null, position: number): number | null {
		if (label === null) {
			this.size = Math.max(this.size, position + 1)

			return position
		}

		if (label.trim() === "") return null

		const key = label.toLowerCase()
		let found = this.index.get(key)

		if (found === undefined) {
			found = this.labels.length
			this.index.set(key, found)
			this.labels.push(label)
			this.size = this.labels.length
		}

		return found
	}
}

// The consolidated block: its rows of values (labels as text), null for an empty cell.
export function consolidate(
	sources: readonly ConsolidateSource[],
	fn: ConsolidateFunction,
	topRow: boolean,
	leftColumn: boolean
): (number | string | null)[][] {
	const rowKeys = new Keys()
	const colKeys = new Keys()
	const cells = new Map<number, Cell>()
	const dataRow = topRow ? 1 : 0
	const dataCol = leftColumn ? 1 : 0
	let width = 0

	for (const source of sources) {
		const cols: (number | null)[] = []

		for (let col = dataCol; col < source.cols; col++) cols.push(colKeys.at(topRow ? source.label(0, col) : null, col - dataCol))

		for (let row = dataRow; row < source.rows; row++) {
			const rowKey = rowKeys.at(leftColumn ? source.label(row, 0) : null, row - dataRow)

			if (rowKey === null) continue

			for (let col = dataCol; col < source.cols; col++) {
				const colKey = cols[col - dataCol] ?? null

				if (colKey === null) continue

				const value = source.value(row, col)

				if (value === null) continue

				const key = rowKey * 65536 + colKey
				let cell = cells.get(key)

				if (cell === undefined) {
					cell = new Cell()
					cells.set(key, cell)
				}

				cell.add(value)
				width = Math.max(width, colKey + 1)
			}
		}
	}

	const colCount = topRow ? colKeys.size : width
	const out: (number | string | null)[][] = []

	if (topRow) out.push([...(leftColumn ? [null] : []), ...colKeys.labels])

	for (let row = 0; row < rowKeys.size; row++) {
		const line: (number | string | null)[] = leftColumn ? [rowKeys.labels[row] ?? null] : []

		for (let col = 0; col < colCount; col++) line.push(cells.get(row * 65536 + col)?.result(fn) ?? null)

		out.push(line)
	}

	return out
}
