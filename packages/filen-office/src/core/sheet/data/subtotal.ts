import { cellName } from "../refs/cellRef"
import { callArguments, sameSheet, singleReference } from "../refs/formulaRefs"
import type { SheetAxisSpan, SheetRange, SheetRefusal } from "../protocol"
import { inGrid } from "./tools"

// Excel's Data > Subtotal and Calc's Data > Subtotals: below each run of rows sharing a value in one column, a row of
// SUBTOTAL formulas over chosen columns, the run's value with a label beside them, and a grand total row under the
// last, the rows grouped as an outline (the grand total outside it, each run a level deeper). SUBTOTAL skips the
// SUBTOTAL formulas it reads, so the grand total reads the whole list. Remove All takes out the subtotal rows (see
// subtotalAt) and the outline over the list.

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
		// The subtotal rows of `range` deleted and the outline over its rows taken off.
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

// The runs of the list's data rows (after its header) sharing a key: their first and last rows. A row `skip` names
// (a subtotal row already there) is in no run and ends the one before it.
export function subtotalRuns(
	first: number,
	last: number,
	key: (row: number) => string,
	skip?: (row: number) => boolean
): { start: number; end: number }[] {
	const runs: { start: number; end: number }[] = []
	let current: string | null = null

	for (let row = first; row <= last; row++) {
		if (skip?.(row) === true) {
			current = null

			continue
		}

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
	// The first data row and the row before the grand total: what the grand total reads and the outline's outer group.
	readonly first: number
	readonly last: number
}

// Where the rows go: one after each run, the grand total after the list's last row (`end`, absent: the last run's),
// so right after the last subtotal when no row follows its run.
export function subtotalPlan(runs: readonly { readonly start: number; readonly end: number }[], end?: number): SubtotalPlan | null {
	const count = runs.length
	const lastRun = runs[count - 1]
	const firstRun = runs[0]

	if (lastRun === undefined || firstRun === undefined) return null

	const listEnd = end ?? lastRun.end
	const inserts = runs.map((run, g) => ({ at: run.end + 1, count: g === count - 1 && listEnd === run.end ? 2 : 1 }))
	const groups = runs.map((run, g) => ({ start: run.start + g, end: run.end + g, total: run.end + g + 1 }))

	if (listEnd > lastRun.end) inserts.push({ at: listEnd + 1, count: 1 })

	return { inserts, groups, grand: listEnd + count + 1, first: firstRun.start, last: listEnd + count }
}

// Spans of rows before the plan's insertion, ascending and apart, as they are after it: a run's subtotal row goes with
// its last row.
export function subtotalSpans(
	spans: readonly { readonly start: number; readonly end: number }[],
	runs: readonly { readonly end: number }[]
): { start: number; end: number }[] {
	let above = 0
	let through = 0

	return spans.map(({ start, end }) => {
		while ((runs[above]?.end ?? Number.POSITIVE_INFINITY) < start) above++
		while ((runs[through]?.end ?? Number.POSITIVE_INFINITY) <= end) through++

		return { start: start + above, end: end + through }
	})
}

export function subtotalFormula(fn: number, col: number, start: number, end: number): string {
	return `=SUBTOTAL(${String(fn)},${cellName(start, col)}:${cellName(end, col)})`
}

const SUBTOTAL_CALL = /(^|[^A-Za-z0-9_.])SUBTOTAL\s*\(/i
const SUBTOTAL_CALLS = new RegExp(SUBTOTAL_CALL, "gi")
// An argument naming cells of its own row in a table ([@Col], Table1[@Col], Table1[[#This Row],[Col]]), or ones worked
// out: no application writes a subtotal so, but a row's own "is it visible" is.
const OWN_CELLS = /^(?:[\p{L}\p{N}_.\\]*\[(?:@.*|\[#This Row\].*)\]|(?:OFFSET|INDIRECT)\s*\(.*\))$/isu

// A formula's text calls SUBTOTAL.
export function callsSubtotal(formula: string): boolean {
	return SUBTOTAL_CALL.test(formula)
}

// Whether the formula in a cell of the sheet named `own` makes its row a subtotal row: a SUBTOTAL reading rows of the
// cell's own column, as Subtotal writes it here, in Excel and in Calc. One reading other columns, another sheet or its
// own row only numbers or totals a data row (=SUBTOTAL(3,B$2:B5) in A5), and so does one of OWN_CELLS. One without a plain
// reference else (a table column, a name, #REF!) counts as a subtotal.
export function subtotalAt(formula: string, row: number, col: number, own: string): boolean {
	if (!callsSubtotal(formula)) return false

	for (const call of formula.matchAll(SUBTOTAL_CALLS)) {
		const args = callArguments(formula, call.index + call[0].length - 1)?.args.slice(1) ?? []
		let plain = false

		for (const arg of args) {
			if (OWN_CELLS.test(arg.trim())) {
				plain = true

				continue
			}

			const ref = singleReference(arg.trim())

			if (ref === null || ref.area === null) continue

			plain = true

			if (ref.external || ref.lastSheet !== null || (ref.sheet !== null && !sameSheet(ref.sheet, own))) continue

			const { kind, startRow, endRow, startCol, endCol } = ref.area
			const ownCol = kind === "rows" || (col >= startCol && col <= endCol)
			const ownRow = kind === "cols" || (row >= startRow && row <= endRow)

			if (ownCol && !ownRow) return true
		}

		if (!plain) return true
	}

	return false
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
