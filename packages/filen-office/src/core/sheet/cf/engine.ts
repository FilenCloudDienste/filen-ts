import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetId } from "../protocol"
import type { CalculatedValue, CalculatedValues } from "../formula/formulaEngine"
import {
	engineArrayFormula,
	engineLacks,
	formulaInputs,
	holdsBracket,
	referenceSpans,
	rewriteFormula,
	sameSheet,
	spansInOpenDocumentCalls,
	type RefArea
} from "../refs/formulaRefs"
import { MAX_NAME_DEPTH, type FormulaPosition } from "./formula/evaluate"
import { FormulaError, type FormulaValue, type Scalar } from "./formula/values"

// A conditional format's or a data validation's formula calculated by the workbook's own engine (HyperFormula with the
// session's functions), where the rules' evaluator cannot calculate it (a function it lacks, syntax it does not read):
// Excel and LibreOffice calculate these formulas with their full calculation engine. Written for the rule's anchor, the
// formula is moved to the cell (relative parts wrapping round the sheet's edges, as the rules' evaluator moves them)
// and given to the engine, which reads its references from A1.

// What calculates a formula on a sheet: the workbook's engine (FormulaEngine.calculate).
export interface FormulaCalculator {
	calculate(sheet: number, formula: string): CalculatedValues | "busy" | null
}

// The cell a data validation checks, holding the entry under check.
export interface EntryCell {
	readonly sheet: SheetId
	readonly row: number
	readonly col: number
	readonly value: Scalar
}

// A defined name's formula as the entry's sheet reads it (its own scope first), null for no such name.
export type NameFormula = (name: string) => string | null

// Errors the engine gives as Excel does. #NAME? is not among them: it is what the engine gives for a name or a function
// it lacks (a defined name it reads under an alias), never judged on.
const ERRORS = new Set(["#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NUM!", "#N/A", "#CALC!"])

// Functions that read where a reference points, not the value there: an entry's own cell stays a reference in them.
const READS_POSITION =
	/(?:^|[^\w.])(?:_xlfn\.)?(?:ROW|COLUMN|ROWS|COLUMNS|ISREF|ISFORMULA|FORMULATEXT|OFFSET|AREAS|SHEET|SHEETS)\s*\(\s*$/iu

// ROW() and COLUMN() without arguments read the formula's own cell, which the engine takes for A1.
const OWN_POSITION = /\b(ROW|COLUMN)\s*\(\s*\)/iu
const OWN_POSITIONS = new RegExp(OWN_POSITION.source, "giu")

function wrap(value: number, size: number): number {
	const moved = value % size

	return moved < 0 ? moved + size : moved
}

// The area moved by rows and columns, relative parts wrapping round the sheet's edges.
function movedArea(area: RefArea, rows: number, cols: number): RefArea {
	const moveRows = area.kind !== "cols"
	const moveCols = area.kind !== "rows"
	let startRow = moveRows && !area.startRowAbs ? wrap(area.startRow + rows, SHEET_MAX_ROWS) : area.startRow
	let endRow = moveRows && !area.endRowAbs ? wrap(area.endRow + rows, SHEET_MAX_ROWS) : area.endRow
	let startCol = moveCols && !area.startColAbs ? wrap(area.startCol + cols, SHEET_MAX_COLS) : area.startCol
	let endCol = moveCols && !area.endColAbs ? wrap(area.endCol + cols, SHEET_MAX_COLS) : area.endCol
	let { startRowAbs, endRowAbs, startColAbs, endColAbs } = area

	if (startRow > endRow) {
		;[startRow, endRow] = [endRow, startRow]
		;[startRowAbs, endRowAbs] = [endRowAbs, startRowAbs]
	}

	if (startCol > endCol) {
		;[startCol, endCol] = [endCol, startCol]
		;[startColAbs, endColAbs] = [endColAbs, startColAbs]
	}

	return { ...area, startRow, endRow, startCol, endCol, startRowAbs, endRowAbs, startColAbs, endColAbs }
}

// The text outside string literals and quoted sheet names, each part rewritten by `rewrite`.
function outsideQuotes(formula: string, rewrite: (part: string) => string): string {
	let text = ""
	let start = 0
	let index = 0

	while (index < formula.length) {
		const quote = formula[index]

		if (quote !== '"' && quote !== "'") {
			index++

			continue
		}

		text += rewrite(formula.slice(start, index))

		let end = index + 1

		for (;;) {
			const close = formula.indexOf(quote, end)

			if (close < 0) {
				end = formula.length

				break
			}

			end = close + 1

			// A doubled quote stands for one inside.
			if (formula[end] !== quote) break

			end++
		}

		text += formula.slice(index, end)
		start = end
		index = end
	}

	return text + rewrite(formula.slice(start))
}

// An entry as a literal in formula text, or null for one that has none here.
function literal(value: Scalar): string | null {
	if (typeof value === "number") return Number.isFinite(value) ? `(${String(value)})` : null
	if (typeof value === "string") return `"${value.replaceAll('"', '""')}"`
	if (typeof value === "boolean") return value ? "(1=1)" : "(1=0)"
	if (value === FormulaError.NA) return "NA()"

	return null
}

function contains(area: RefArea, row: number, col: number): boolean {
	return (
		(area.kind === "cols" || (row >= area.startRow && row <= area.endRow)) &&
		(area.kind === "rows" || (col >= area.startCol && col <= area.endCol))
	)
}

// Every part of the area's position given absolute: it names the same cells wherever it is read from.
function fixed(area: RefArea): boolean {
	if (area.kind === "cols") return area.startColAbs && area.endColAbs
	if (area.kind === "rows") return area.startRowAbs && area.endRowAbs

	return area.startRowAbs && area.startColAbs && (!area.range || (area.endRowAbs && area.endColAbs))
}

// Whether the formula may read the entry's cell where withEntry cannot spell the entry in its place (the engine would
// read the cell as it is): through what INDIRECT or OFFSET computes, a 3D reference over it, or a defined name reaching
// it (a reference in one read from elsewhere: relative to where it is read), names in names followed. `clear`: names
// already found not to reach it, each followed once (names layered on names would otherwise be walked by every path).
function readsEntryUnseen(
	formula: string,
	ownSheet: string,
	entry: EntryCell,
	names: NameFormula,
	depth: number,
	clear: Set<string>
): boolean {
	const inputs = formulaInputs(formula)

	if (inputs.dynamic) return true

	for (const ref of inputs.refs) {
		if (ref.lastSheet !== null) {
			if (contains(ref.area, entry.row, entry.col)) return true
		} else if (
			depth > 0 &&
			(ref.sheet === null || sameSheet(ref.sheet, ownSheet)) &&
			(!fixed(ref.area) || contains(ref.area, entry.row, entry.col))
		)
			return true
	}

	for (const name of inputs.names) {
		if (clear.has(name)) continue

		const text = names(name)

		if (text !== null && (depth >= MAX_NAME_DEPTH || readsEntryUnseen(text, ownSheet, entry, names, depth + 1, clear))) return true

		clear.add(name)
	}

	return false
}

// The formula with the entry's cell read as the entry: each reference to that cell alone spelled as its value (but where
// a function reads the reference's position); null when a range holds the cell (the engine would read the cell as it
// is), an OpenDocument spreadsheet's MULTIPLE.OPERATIONS takes it as an argument (a reference, never a value), or the
// entry has no literal.
function withEntry(formula: string, ownSheet: string, entry: EntryCell, openDocument: boolean): string | null {
	const spans = referenceSpans(formula)
	let inCalls: boolean[] | null = null
	let text = ""
	let at = 0

	for (const [k, span] of spans.entries()) {
		if (span.sheet !== null && !sameSheet(span.sheet, ownSheet)) continue
		if (!contains(span.area, entry.row, entry.col)) continue
		if (span.area.range || span.area.kind !== "cell") return null

		if (openDocument) {
			inCalls ??= spansInOpenDocumentCalls(formula, spans)

			if (inCalls[k] === true) return null
		}

		if (READS_POSITION.test(formula.slice(0, span.start))) continue

		const value = literal(entry.value)

		if (value === null) return null

		text += formula.slice(at, span.start) + value
		at = span.end
	}

	return text + formula.slice(at)
}

function scalarOf(value: CalculatedValue): Scalar | undefined {
	if (value === null || typeof value !== "object") return value

	return ERRORS.has(value.error) ? FormulaError.of(value.error) : undefined
}

// The formula's value for a cell as the engine calculates it; undefined when the engine cannot (it is busy, lacks a
// function or a name the formula reads, or the formula may read the entry under check other than as a reference to its
// cell alone: a range holding it, a name, INDIRECT, OFFSET, a MULTIPLE.OPERATIONS argument). `ownSheet`: the name of the position's sheet; `index`: its
// index among the engine's sheets; `names`: the defined names the entry's sheet reads; `openDocument`: whether the
// workbook is an OpenDocument spreadsheet, whose own calls the engine also calculates (engineLacks).
export function engineValue(
	engine: FormulaCalculator,
	index: number,
	ownSheet: string,
	formula: string,
	position: FormulaPosition,
	entry?: { readonly cell: EntryCell; readonly names: NameFormula },
	openDocument = false
): FormulaValue | undefined {
	if (holdsBracket(formula) || engineLacks(formula, undefined, undefined, openDocument)) return undefined

	const rows = position.row - position.anchorRow
	const cols = position.col - position.anchorCol
	let text =
		rows === 0 && cols === 0
			? formula
			: rewriteFormula(formula, ref =>
					ref.area === null || ref.external ? undefined : { ...ref, area: movedArea(ref.area, rows, cols) }
				)

	if (OWN_POSITION.test(text))
		text = outsideQuotes(text, part =>
			part.replace(OWN_POSITIONS, (_, name: string) => String(name.toUpperCase() === "ROW" ? position.row + 1 : position.col + 1))
		)

	if (entry !== undefined && entry.cell.sheet === position.sheet) {
		if (readsEntryUnseen(text, ownSheet, entry.cell, entry.names, 0, new Set())) return undefined

		const entered = withEntry(text, ownSheet, entry.cell, openDocument)

		if (entered === null) return undefined

		text = entered
	}

	const written = engineArrayFormula(text)

	if (written === null) return undefined

	const result = engine.calculate(index, written)

	if (result === null || result === "busy" || result.rows < 1 || result.cols < 1) return undefined

	if (result.rows === 1 && result.cols === 1) return scalarOf(result.values[0] ?? null)

	const values: Scalar[] = new Array<Scalar>(result.values.length)

	for (let i = 0; i < result.values.length; i++) {
		const value = scalarOf(result.values[i] ?? null)

		if (value === undefined) return undefined

		values[i] = value
	}

	return { kind: "array", rows: result.rows, cols: result.cols, values }
}
