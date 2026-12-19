import { FilterTest, filterNumber, type FilterCell, type SheetFilterCondition, type SheetFilterOperator } from "../filter/criteria"
import type { SheetRange, SheetRefusal } from "../protocol"
import { inGrid } from "./tools"

// Excel's Data > Advanced and Calc's Data > More Filters > Advanced Filter: a list's rows judged by a criteria range,
// its first row the list's column labels and each row below one alternative (its filled cells all met, case aside),
// any row meeting one passing. A criterion is a value or a comparison (=, <>, <, >, <=, >=, then a value); text
// alone matches what begins with it, "=text" the whole text, with * and ? wildcards (~ escapes); "=" alone matches
// blank cells and "<>" alone filled ones. Formula criteria (a computed condition) are not read. The rows that pass
// are shown (the others hidden) or copied, values only, with the labels, to another place; Unique records only
// drops a row repeating an earlier one.

declare module "../protocol" {
	interface SheetCommandMap {
		// `range` is the list, its first row the labels; `criteria` its criteria range. With `copyTo` the passing rows
		// are written from there on (on the list's sheet), else the list's other rows are hidden.
		"filter.advanced": {
			readonly sheet: SheetId
			readonly range: SheetRange
			readonly criteria: { readonly sheet: SheetId; readonly range: SheetRange } | null
			readonly unique: boolean
			readonly copyTo?: { readonly row: number; readonly col: number }
			readonly replace?: boolean
		}
	}

	interface SheetRefusalReasons {
		// A criteria label names no column of the list, or a criterion does not read (detail: which).
		criteriaRange: true
	}
}

const OPERATORS: readonly (readonly [string, SheetFilterOperator])[] = [
	["<=", "lessThanOrEqual"],
	[">=", "greaterThanOrEqual"],
	["<>", "notEqual"],
	["=", "equal"],
	["<", "lessThan"],
	[">", "greaterThan"]
]

// Reads a comparison's value as a cell reads it typed (a date, a percentage, a number in the session's locale) to
// its number, or null when it is text.
export type CriterionNumber = (value: string) => number | null

// One criteria cell as a filter condition: `number` set when the cell holds a number. The value after a comparison
// is a number when it reads as one typed (`typed`), so ">=1/1/2020" compares dates by serial; the condition holds it
// in en-US form, as the autofilter's custom conditions store it (filterNumber).
export function criterionCondition(text: string, number: number | null, typed?: CriterionNumber): SheetFilterCondition {
	if (number !== null) return { operator: "equal", value: String(number) }

	for (const [prefix, operator] of OPERATORS)
		if (text.startsWith(prefix)) {
			const value = text.slice(prefix.length)

			// "<>" alone: any filled cell; Excel writes "Non blanks" so.
			if (operator === "notEqual" && value === "") return { operator, value: " " }
			if (value === "" || /[*?~]/.test(value) || !Number.isNaN(filterNumber(value))) return { operator, value }

			const serial = typed?.(value) ?? null

			return { operator, value: serial === null ? value : String(serial) }
		}

	return { operator: "equal", value: `${text}*` }
}

export interface AdvancedCriteria {
	// Per alternative, the list column and test of each filled cell.
	readonly alternatives: readonly (readonly { readonly col: number; readonly test: FilterTest }[])[]
}

const NO_CONTEXT = { threshold: Number.NaN, average: Number.NaN, from: Number.NaN, to: Number.NaN }

// The criteria read: `labels` the list's labels by column, `cell(row, col)` a criteria cell (row 0 its labels) as
// its text and number, `typed` a comparison's value as a number (criterionCondition). A criteria range without a
// filled criterion lets every row through.
export function advancedCriteria(
	labels: ReadonlyMap<string, number>,
	rows: number,
	cols: number,
	cell: (row: number, col: number) => { readonly text: string; readonly number: number | null; readonly formula: boolean },
	typed?: CriterionNumber
): AdvancedCriteria | SheetRefusal {
	const columns: (number | null)[] = []

	for (let col = 0; col < cols; col++) {
		const label = cell(0, col).text.trim().toLowerCase()

		if (label === "") {
			columns.push(null)

			continue
		}

		const found = labels.get(label)

		if (found === undefined) return { reason: "criteriaRange", detail: "label" }

		columns.push(found)
	}

	const alternatives: { col: number; test: FilterTest }[][] = []

	for (let row = 1; row < rows; row++) {
		const tests: { col: number; test: FilterTest }[] = []

		for (let col = 0; col < cols; col++) {
			const target = columns[col]
			const criterion = cell(row, col)

			if (criterion.text === "" && criterion.number === null) continue
			if (criterion.formula) return { reason: "criteriaRange", detail: "formula" }
			if (target === null || target === undefined) return { reason: "criteriaRange", detail: "label" }

			const condition = criterionCondition(criterion.text, criterion.number, typed)

			tests.push({
				col: target,
				test: new FilterTest({ kind: "custom", and: true, conditions: [condition] }, NO_CONTEXT, () => null)
			})
		}

		if (tests.length > 0) alternatives.push(tests)
	}

	return { alternatives }
}

export function passesCriteria(criteria: AdvancedCriteria, cell: (col: number) => FilterCell): boolean {
	if (criteria.alternatives.length === 0) return true

	return criteria.alternatives.some(tests => tests.every(({ col, test }) => test.passes(cell(col))))
}

export function advancedFilterRefusal(command: {
	readonly range: SheetRange
	readonly criteria: { readonly range: SheetRange } | null
	readonly copyTo?: { readonly row: number; readonly col: number }
}): SheetRefusal | null {
	const { range, criteria, copyTo } = command

	if (!inGrid(range) || (criteria !== null && !inGrid(criteria.range))) return { reason: "tooLarge" }
	if (range.endRow <= range.startRow) return { reason: "unsupported", detail: "advancedFilterRange" }
	if (copyTo !== undefined && !inGrid({ startRow: copyTo.row, endRow: copyTo.row, startCol: copyTo.col, endCol: copyTo.col }))
		return { reason: "tooLarge" }

	return null
}
