import { minOf } from "../../arrays"
import type { DateBase } from "../numfmt/date"
import type { SheetId } from "../protocol"
import { FormulaEvaluator, ruleTruth, type FormulaHost, type FormulaPosition } from "../cf/formula/evaluate"
import { storedFormula } from "../refs/formulaRefs"
import {
	FormulaError,
	Unsupported,
	arrayAt,
	compareNumbers,
	isArray,
	isRef,
	storedCols,
	storedRows,
	textNumber,
	toText,
	type FormulaArray,
	type FormulaRef,
	type FormulaValue,
	type Scalar
} from "../cf/formula/values"
import type { DvOperator, DvRule } from "./rules"

// Whether a value meets a cell's data validation, as Excel checks what is typed into the cell
// (support.microsoft.com, "Apply data validation to cells"): its type, the operator against the rule's formulas
// (written for the rule's first cell, moved to the cell), a list's items, a custom formula with the new value in
// the cell. A value the rule cannot judge here (a formula not calculated here) is let through.

export interface DvListItem {
	// As the list shows it.
	readonly text: string
	// What choosing it enters into the cell.
	readonly input: string
}

// Excel shows at most this many items in a validation's list.
export const MAX_LIST_ITEMS = 32_767

// A host that reads one cell as holding `value` (the entry under check).
class EntryHost implements FormulaHost {
	readonly numberOfText: FormulaHost["numberOfText"]
	private readonly base: FormulaHost
	private readonly sheet: SheetId
	private readonly row: number
	private readonly col: number
	private readonly entry: Scalar

	constructor(base: FormulaHost, sheet: SheetId, row: number, col: number, entry: Scalar) {
		this.base = base
		this.sheet = sheet
		this.row = row
		this.col = col
		this.entry = entry
		this.numberOfText = base.numberOfText === undefined ? undefined : text => base.numberOfText?.(text) ?? null
	}

	get date1904(): DateBase {
		return this.base.date1904
	}

	get openDocument(): boolean {
		return this.base.openDocument === true
	}

	// What numbers are written as text in: numberOfText reads them back.
	get numFmtLocale(): FormulaHost["numFmtLocale"] {
		return this.base.numFmtLocale
	}

	private here(sheet: SheetId, row: number, col: number): boolean {
		return sheet === this.sheet && row === this.row && col === this.col
	}

	value(sheet: SheetId, row: number, col: number): Scalar {
		return this.here(sheet, row, col) ? this.entry : this.base.value(sheet, row, col)
	}

	// Cells in no particular order (every reader places them by position).
	forEach(ref: FormulaRef, visit: (row: number, col: number, value: Scalar) => void): void {
		const inside =
			ref.sheet === this.sheet &&
			this.row >= ref.startRow &&
			this.row <= ref.endRow &&
			this.col >= ref.startCol &&
			this.col <= ref.endCol

		this.base.forEach(ref, (row, col, value) => {
			if (!inside || row !== this.row || col !== this.col) visit(row, col, value)
		})

		if (inside && this.entry !== null) visit(this.row, this.col, this.entry)
	}

	extent(sheet: SheetId): { readonly rows: number; readonly cols: number } {
		const extent = this.base.extent(sheet)

		return sheet === this.sheet ? { rows: Math.max(extent.rows, this.row + 1), cols: Math.max(extent.cols, this.col + 1) } : extent
	}

	spill(sheet: SheetId, row: number, col: number): { readonly rows: number; readonly cols: number } | null {
		return this.base.spill(sheet, row, col)
	}

	sheetByName(name: string): SheetId | null {
		return this.base.sheetByName(name)
	}

	definedName(name: string, sheet: SheetId): string | null {
		return this.base.definedName(name, sheet)
	}

	today(): number {
		return this.base.today()
	}

	now(): number {
		return this.base.now()
	}

	// The engine reads the cell as it is: the entry is spelled into the formula in its place.
	calculate(formula: string, position: FormulaPosition): FormulaValue | undefined {
		return this.base.calculate?.(formula, position, { sheet: this.sheet, row: this.row, col: this.col, value: this.entry })
	}
}

export interface DvCell {
	readonly sheet: SheetId
	readonly row: number
	readonly col: number
}

// A rule's formulas are written for the top-left cell of the rectangle around its ranges (as conditional formats'
// are: every multi-range validation of the corpus whose formulas say so, 14 of 14).
function position(rule: DvRule, cell: DvCell): { sheet: SheetId; anchorRow: number; anchorCol: number; row: number; col: number } {
	let anchorRow = cell.row
	let anchorCol = cell.col

	if (rule.ranges.length > 0) {
		anchorRow = minOf(rule.ranges.map(range => range.startRow))
		anchorCol = minOf(rule.ranges.map(range => range.startCol))
	}

	return { sheet: cell.sheet, anchorRow, anchorCol, row: cell.row, col: cell.col }
}

// A literal list ("a,b,c" in quotes): its items as written, without the spaces before each ("Yes, No" offers and
// takes "No"), as Excel's list shows them and LibreOffice reads them (its import of " Yes , No" is "Yes " and "No ").
// The stored formula keeps them.
function literalItems(formula: string): string[] | null {
	const text = formula.trim()

	if (!text.startsWith('"') || !text.endsWith('"') || text.length < 2) return null

	return text
		.slice(1, -1)
		.replace(/""/gu, '"')
		.split(",")
		.map(item => item.replace(/^ +/u, ""))
}

// The values a list's source gives: a reference's cells row by row (blank ones too), an array's values.
function sourceValues(
	evaluator: FormulaEvaluator,
	value: FormulaValue,
	visit: (value: Scalar, row: number, col: number, sheet: SheetId) => void
): void {
	if (isRef(value)) {
		const array = evaluator.array(value)
		// Blank rows a reference holds past the used area count, up to what a list shows.
		const rows = Math.min(array.rows, Math.max(storedRows(array), MAX_LIST_ITEMS))

		for (let r = 0; r < rows; r++)
			for (let c = 0; c < array.cols; c++) visit(arrayAt(array, r, c), value.startRow + r, value.startCol + c, value.sheet)

		return
	}

	if (isArray(value)) {
		const rows = Math.min(value.rows, Math.max(storedRows(value), MAX_LIST_ITEMS))

		for (let r = 0; r < rows; r++) for (let c = 0; c < value.cols; c++) visit(arrayAt(value, r, c), -1, -1, -1)

		return
	}

	visit(value, -1, -1, -1)
}

// Whether one of the values a list's source gives passes `test`: up to the first that does, what lies past the cells it
// holds looked at once.
function someSource(array: FormulaArray, test: (value: Scalar) => boolean): boolean {
	const rows = storedRows(array)
	const cols = storedCols(array)

	for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (test(arrayAt(array, r, c))) return true

	return (rows < array.rows || cols < array.cols) && test(array.fill ?? null)
}

// The texts a list's source holds (upper case) and whether it holds nothing, kept with it within a pass: what a value
// that is no number is looked up in.
function sourceTexts(evaluator: FormulaEvaluator, source: FormulaArray): { texts: Set<string>; blank: boolean } | undefined {
	return evaluator.kept(source, "validation", () => {
		const texts = new Set<string>()
		let blank = true

		someSource(source, item => {
			if (item !== null) blank = false
			if (item !== null && !(item instanceof FormulaError)) texts.add((toText(item) as string).toUpperCase())

			return false
		})

		return { texts, blank }
	})
}

// What a list rule offers: each item as shown and as entered. `shown` gives a cell's text as the grid shows it and
// what typing it takes, for items read from cells. Null when the source cannot be read here.
export function listItems(
	rule: DvRule,
	cell: DvCell,
	host: FormulaHost,
	shown: (sheet: SheetId, row: number, col: number) => DvListItem
): DvListItem[] | null {
	if (rule.type !== "list" || rule.formula1 === null) return null

	const literal = literalItems(rule.formula1)

	if (literal !== null) return literal.slice(0, MAX_LIST_ITEMS).map(item => ({ text: item, input: item }))

	const evaluator = new FormulaEvaluator(host)
	const items: DvListItem[] = []

	try {
		const value = evaluator.calculate(rule.formula1, position(rule, cell))

		sourceValues(evaluator, value, (item, row, col, sheet) => {
			if (items.length >= MAX_LIST_ITEMS) return

			if (row >= 0 && item !== null && !(item instanceof FormulaError)) {
				items.push(shown(sheet, row, col))

				return
			}

			const text = toText(item)

			items.push({ text: text instanceof FormulaError ? text.code : text, input: text instanceof FormulaError ? text.code : text })
		})
	} catch (error) {
		if (error instanceof Unsupported) return null

		throw error
	}

	return items
}

function numberOf(value: Scalar): number | null {
	if (typeof value === "number") return value
	if (typeof value === "string") return textNumber(value)

	return null
}

function compare(operator: DvOperator, value: number, first: number, second: number): boolean {
	switch (operator) {
		case "between":
			return compareNumbers(value, Math.min(first, second)) >= 0 && compareNumbers(value, Math.max(first, second)) <= 0
		case "notBetween":
			return compareNumbers(value, Math.min(first, second)) < 0 || compareNumbers(value, Math.max(first, second)) > 0
		case "equal":
			return compareNumbers(value, first) === 0
		case "notEqual":
			return compareNumbers(value, first) !== 0
		case "lessThan":
			return compareNumbers(value, first) < 0
		case "lessThanOrEqual":
			return compareNumbers(value, first) <= 0
		case "greaterThan":
			return compareNumbers(value, first) > 0
		case "greaterThanOrEqual":
			return compareNumbers(value, first) >= 0
	}
}

// Whether `value` (what the cell would hold) meets the rule; null when it cannot be judged here.
export function meetsValidation(rule: DvRule, cell: DvCell, value: Scalar, base: FormulaHost): boolean | null {
	const evaluator = new FormulaEvaluator(new EntryHost(base, cell.sheet, cell.row, cell.col, value))
	const at = position(rule, cell)

	try {
		return meets(rule, value, evaluator, formula => evaluator.calculate(formula, at))
	} catch (error) {
		if (error instanceof Unsupported) return null

		throw error
	}
}

// meetsValidation for the value the cell holds (its host reads it as it is), with an evaluator one walk shares: within
// a pass of it, a range many cells' rules read is read once. What only the workbook's engine calculates is judged as an
// entry is.
export function holdsValidation(rule: DvRule, cell: DvCell, value: Scalar, shared: FormulaEvaluator): boolean | null {
	const at = position(rule, cell)

	try {
		return meets(rule, value, shared, formula => shared.evaluate(formula, at))
	} catch (error) {
		if (error instanceof Unsupported) return meetsValidation(rule, cell, value, shared.host)

		throw error
	}
}

function meets(rule: DvRule, value: Scalar, evaluator: FormulaEvaluator, calculate: (formula: string) => FormulaValue): boolean {
	const operand = (formula: string | null): Scalar | undefined => (formula === null ? undefined : evaluator.scalar(calculate(formula)))

	switch (rule.type) {
		case "none":
			return true
		case "custom": {
			if (rule.formula1 === null) return true

			const result = operand(rule.formula1) ?? null

			return result instanceof FormulaError ? false : ruleTruth(result)
		}
		case "list": {
			if (rule.formula1 === null) return true

			const literal = literalItems(rule.formula1)
			const text = toText(value)

			if (text instanceof FormulaError) return false

			const number = numberOf(value)
			const upper = text.toUpperCase()
			const matches = (item: Scalar): boolean => {
				if (item === null || item instanceof FormulaError) return false

				const itemNumber = number === null ? null : numberOf(item)

				if (number !== null && itemNumber !== null) return compareNumbers(number, itemNumber) === 0

				return (toText(item) as string).toUpperCase() === upper
			}

			if (literal !== null) return literal.some(item => matches(item))

			const source = evaluator.array(calculate(rule.formula1))
			const known = number === null ? sourceTexts(evaluator, source) : undefined

			// "Ignore blank" lets anything through while the list's source is empty.
			if (known !== undefined) return known.texts.has(upper) || (rule.allowBlank && known.blank)

			let blankSource = true
			const found = someSource(source, item => {
				if (item !== null) blankSource = false

				return matches(item)
			})

			return found || (rule.allowBlank && blankSource)
		}
		case "textLength":
		case "whole":
		case "decimal":
		case "date":
		case "time": {
			const first = operand(rule.formula1)
			const second = rule.operator === "between" || rule.operator === "notBetween" ? operand(rule.formula2) : undefined

			// "Ignore blank": a bound that reads a blank cell lets any value through.
			if (rule.allowBlank && (first === null || second === null)) return true

			const low = first === undefined ? Number.NaN : numberOf(first)
			const high = second === undefined ? (low ?? Number.NaN) : numberOf(second)

			if (low === null || high === null || Number.isNaN(low) || Number.isNaN(high)) return false

			if (rule.type === "textLength") {
				const text = value === null ? "" : toText(value)

				return !(text instanceof FormulaError) && compare(rule.operator, text.length, low, high)
			}

			const number = typeof value === "number" ? value : null

			if (number === null) return false
			if (rule.type === "whole" && !Number.isInteger(number)) return false

			return compare(rule.operator, number, low, high)
		}
	}
}

// The value an entry gives once typed (a formula's result, when it is calculated here or by the workbook's engine).
export function entryResult(formula: string, cell: DvCell, host: FormulaHost): Scalar | undefined {
	const evaluator = new FormulaEvaluator(host)
	const at = { sheet: cell.sheet, anchorRow: cell.row, anchorCol: cell.col, row: cell.row, col: cell.col }

	try {
		return evaluator.scalar(evaluator.evaluate(formula, at))
	} catch (error) {
		if (!(error instanceof Unsupported)) throw error
	}

	// As typed: the engine takes it as the file stores it.
	const value = host.calculate?.(storedFormula(formula), at)

	return value === undefined ? undefined : evaluator.scalar(value)
}
