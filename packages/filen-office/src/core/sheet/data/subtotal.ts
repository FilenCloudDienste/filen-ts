import { cellName } from "../refs/cellRef"
import type { SheetAxisSpan, SheetRange, SheetRefusal } from "../protocol"
import { inGrid } from "./tools"

// Excel's Data > Subtotal and Calc's Data > Subtotals: below each run of rows sharing a value in one column, a row of
// SUBTOTAL formulas over chosen columns, the run's value with a label beside them, and a grand total row under the
// last, the rows grouped as an outline (the grand total outside it, each run a level deeper). SUBTOTAL skips the
// SUBTOTAL formulas it reads, so the grand total reads the whole list. Remove All takes out the rows holding a
// SUBTOTAL formula and the outline over the list.

declare module "../protocol" {
	interface SheetCommandMap {
		// `range` is the list, its first row the headers. `fn` is SUBTOTAL's function_num (1 to 11); `labels.group`
		// writes a run's label with "{value}" taking its value, `labels.grand` the grand total's. `replace` removes the
		// list's subtotals first.
		"data.subtotal": {
			readonly sheet: SheetId
			readonly range: SheetRange
			readonly groupBy: number
			readonly fn: number
			readonly columns: readonly number[]
			readonly replace: boolean
			readonly labels: { readonly group: string; readonly grand: string }
		}
		// The rows of `range` holding a SUBTOTAL formula deleted and the outline over its rows taken off.
		"data.removeSubtotals": { readonly sheet: SheetId; readonly range: SheetRange }
	}
}

// SUBTOTAL's function numbers the dialog offers, in its order: Sum, Count (COUNTA), Average, Max, Min, Product,
// Count Numbers, StdDev, StdDevp, Var, Varp.
export const SUBTOTAL_FUNCTIONS = [9, 3, 1, 4, 5, 6, 2, 7, 8, 10, 11] as const

export function subtotalRefusal(range: SheetRange, groupBy: number, fn: number, columns: readonly number[]): SheetRefusal | null {
	if (!inGrid(range)) return { reason: "tooLarge" }

	const inside = (col: number): boolean => Number.isInteger(col) && col >= range.startCol && col <= range.endCol

	if (range.endRow <= range.startRow || !inside(groupBy) || columns.length === 0 || !columns.every(inside))
		return { reason: "unsupported", detail: "subtotalRange" }
	if (!Number.isInteger(fn) || fn < 1 || fn > 11) return { reason: "unsupported", detail: "subtotalFunction" }

	return null
}

// The runs of the list's data rows (after its header) sharing a key: their first and last rows.
export function subtotalRuns(first: number, last: number, key: (row: number) => string): { start: number; end: number }[] {
	const runs: { start: number; end: number }[] = []
	let current: string | null = null

	for (let row = first; row <= last; row++) {
		const value = key(row)
		const run = runs[runs.length - 1]

		if (run !== undefined && value === current) run.end = row
		else runs.push({ start: row, end: row })

		current = value
	}

	return runs
}

export interface SubtotalPlan {
	// Rows inserted, as axis.insert spans before the insertion.
	readonly inserts: readonly SheetAxisSpan[]
	// After the insertion: each run's data rows and its subtotal row.
	readonly groups: readonly { readonly start: number; readonly end: number; readonly total: number }[]
	readonly grand: number
	// The first data row and the last subtotal row: what the grand total reads and the outline's outer group.
	readonly first: number
	readonly last: number
}

// Where the rows go: one after each run, two after the last (its subtotal and the grand total).
export function subtotalPlan(runs: readonly { readonly start: number; readonly end: number }[]): SubtotalPlan | null {
	const count = runs.length
	const lastRun = runs[count - 1]
	const firstRun = runs[0]

	if (lastRun === undefined || firstRun === undefined) return null

	const inserts = runs.map((run, g) => ({ at: run.end + 1, count: g === count - 1 ? 2 : 1 }))
	const groups = runs.map((run, g) => ({ start: run.start + g, end: run.end + g, total: run.end + g + 1 }))

	return { inserts, groups, grand: lastRun.end + count + 1, first: firstRun.start, last: lastRun.end + count }
}

export function subtotalFormula(fn: number, col: number, start: number, end: number): string {
	return `=SUBTOTAL(${String(fn)},${cellName(start, col)}:${cellName(end, col)})`
}

const SUBTOTAL_CALL = /(^|[^A-Za-z0-9_.])SUBTOTAL\s*\(/i

// A formula's text calls SUBTOTAL.
export function callsSubtotal(formula: string): boolean {
	return SUBTOTAL_CALL.test(formula)
}

// Rows as spans of consecutive rows, ascending.
export function rowSpans(rows: readonly number[]): SheetAxisSpan[] {
	const sorted = [...rows].sort((a, b) => a - b)
	const spans: SheetAxisSpan[] = []

	for (const row of sorted) {
		const last = spans[spans.length - 1]

		if (last !== undefined && last.at + last.count === row) spans[spans.length - 1] = { at: last.at, count: last.count + 1 }
		else if (last === undefined || last.at + last.count - 1 < row) spans.push({ at: row, count: 1 })
	}

	return spans
}
