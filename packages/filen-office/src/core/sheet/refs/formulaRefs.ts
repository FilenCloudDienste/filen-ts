import { functionPrefix, functionSupport, functionVolatility, sheetFunction } from "../functions/catalogue"
import { columnIndex, columnName } from "./cellRef"
import { CELL, COLUMN, ROW, isSpace, isWordChar, readWord, skipQuoted } from "./scan"
import type { AxisEdit } from "../model/edits"
import { builtInName } from "../definedNames"
import { MAX_COLUMNS, MAX_ROWS, type CellRange } from "../model/model"
import {
	ANCHOR_FUNCTION,
	CALL_FUNCTION,
	CRITERION_FUNCTION,
	DAYS_IN_MONTH_FUNCTION,
	DAYS_IN_YEAR_FUNCTION,
	EASTER_SUNDAY_FUNCTION,
	INDEX_REFERENCE_FUNCTION,
	INTERSECT_FUNCTION,
	IS_LEAP_YEAR_FUNCTION,
	MONTHS_FUNCTION,
	MULTIPLE_OPERATIONS_FUNCTION,
	NULL_FUNCTION,
	OFFSET_FUNCTION,
	RANGE_FUNCTION,
	ROT13_FUNCTION,
	SPILL_FUNCTION,
	STYLE_FUNCTION,
	WEEKS_FUNCTION,
	WEEKS_IN_YEAR_FUNCTION,
	YEARS_FUNCTION
} from "../functions/engineNames"

// Cell references inside Excel formula text, found and rewritten without evaluating anything: filling a
// shared formula down, moving references for inserted or deleted rows and columns, renaming a sheet. The
// text is Excel's own (as stored in the file, without the "="). String literals, structured table
// references and function names that look like cells (LOG10) are never taken for references, and a
// reference into another workbook is never touched.

export interface RefArea {
	// "cell": A1 or A1:B2; "cols": A:C; "rows": 1:3. Indices are 0-based; the axis a whole-row or
	// whole-column range does not name is 0.
	kind: "cell" | "cols" | "rows"
	range: boolean
	startRow: number
	startCol: number
	endRow: number
	endCol: number
	startRowAbs: boolean
	startColAbs: boolean
	endRowAbs: boolean
	endColAbs: boolean
}

// The cells a reference names: whole columns reach every row, whole rows every column.
export function areaCells(area: RefArea): CellRange {
	return {
		startRow: area.kind === "cols" ? 0 : Math.min(area.startRow, area.endRow),
		startCol: area.kind === "rows" ? 0 : Math.min(area.startCol, area.endCol),
		endRow: area.kind === "cols" ? MAX_ROWS - 1 : Math.max(area.startRow, area.endRow),
		endCol: area.kind === "rows" ? MAX_COLUMNS - 1 : Math.max(area.startCol, area.endCol)
	}
}

// A reference's area moved; the axis a whole-row or whole-column one does not name stays 0.
export function movedArea(area: RefArea, rows: number, cols: number): RefArea {
	const down = area.kind === "cols" ? 0 : rows
	const right = area.kind === "rows" ? 0 : cols

	return {
		...area,
		startRow: area.startRow + down,
		endRow: area.endRow + down,
		startCol: area.startCol + right,
		endCol: area.endCol + right
	}
}

export interface FormulaRef {
	// The sheet the reference names, null when it names none (the formula's own sheet). A 3D reference
	// (Jan:Mar!A1) names a first and a last one.
	sheet: string | null
	lastSheet: string | null
	// Into another workbook ([1]Sheet1!A1).
	external: boolean
	// null when the sheet prefix is followed by something else: a sheet-scoped name, #REF!.
	area: RefArea | null
}

interface RefPart {
	ref: FormulaRef
	prefix: string
	areaText: string
}

type Part = string | RefPart

const QUOTE = 34
const APOSTROPHE = 39
const HASH = 35
const BRACKET_OPEN = 91
const BRACKET_CLOSE = 93

// Past a bracketed run, nested brackets included; inside a structured reference "'" escapes the next
// character.
function skipBracket(text: string, start: number): number {
	let depth = 0
	let index = start

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if (code === APOSTROPHE) {
			index += 2

			continue
		}

		if (code === BRACKET_OPEN) depth++

		if (code === BRACKET_CLOSE) {
			depth--

			if (depth === 0) {
				return index + 1
			}
		}

		index++
	}

	return text.length
}

function pastSpace(text: string, start: number): number {
	let index = start

	while (isSpace(text.charCodeAt(index))) index++

	return index
}

// Whether an error literal starts at an index, not the "#" of a spill range reference (A1#).
function startsError(text: string, index: number): boolean {
	return text.charCodeAt(index) === HASH && /[A-Za-z]/.test(text.charAt(index + 1))
}

// Past an error literal (#REF!, #N/A), or past the "#" alone where no letter follows it (A1#/2).
function skipError(text: string, start: number): number {
	let index = start + 1

	if (!startsError(text, start)) return index

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95 || code === 47) {
			index++
		} else {
			break
		}
	}

	const last = text.charCodeAt(index)

	return last === 33 || last === 63 ? index + 1 : index
}

interface Point {
	kind: "cell" | "cols" | "rows"
	row: number
	col: number
	rowAbs: boolean
	colAbs: boolean
}

function point(word: string): Point | null {
	const cell = CELL.exec(word)

	if (cell !== null) {
		const [, colAbs = "", letters = "", rowAbs = "", digits = ""] = cell
		const col = columnIndex(letters)
		const row = Number(digits) - 1

		return col < MAX_COLUMNS && row >= 0 && row < MAX_ROWS
			? { kind: "cell", row, col, rowAbs: rowAbs === "$", colAbs: colAbs === "$" }
			: null
	}

	const column = COLUMN.exec(word)

	if (column !== null) {
		const [, colAbs = "", letters = ""] = column
		const col = columnIndex(letters)

		return col < MAX_COLUMNS ? { kind: "cols", row: 0, col, rowAbs: false, colAbs: colAbs === "$" } : null
	}

	const row = ROW.exec(word)

	if (row !== null) {
		const [, rowAbs = "", digits = ""] = row
		const index = Number(digits) - 1

		return index >= 0 && index < MAX_ROWS ? { kind: "rows", row: index, col: 0, rowAbs: rowAbs === "$", colAbs: false } : null
	}

	return null
}

// What a reference cannot be followed by: a call, a table's brackets, a sheet's "!".
function endsReference(text: string, end: number): boolean {
	const code = text.charCodeAt(end)

	return code !== 40 && code !== BRACKET_OPEN && code !== 33
}

function parseArea(text: string, start: number): { area: RefArea; end: number } | null {
	const firstEnd = readWord(text, start)
	const first = point(text.slice(start, firstEnd))

	if (first === null) {
		return null
	}

	if (text.charCodeAt(firstEnd) === 58) {
		const secondEnd = readWord(text, firstEnd + 1)
		const second = secondEnd > firstEnd + 1 ? point(text.slice(firstEnd + 1, secondEnd)) : null

		if (second?.kind === first.kind && endsReference(text, secondEnd)) {
			return {
				area: {
					kind: first.kind,
					range: true,
					startRow: first.row,
					startCol: first.col,
					endRow: second.row,
					endCol: second.col,
					startRowAbs: first.rowAbs,
					startColAbs: first.colAbs,
					endRowAbs: second.rowAbs,
					endColAbs: second.colAbs
				},
				end: secondEnd
			}
		}
	}

	if (first.kind !== "cell" || !endsReference(text, firstEnd)) {
		return null
	}

	return {
		area: {
			kind: "cell",
			range: false,
			startRow: first.row,
			startCol: first.col,
			endRow: first.row,
			endCol: first.col,
			startRowAbs: first.rowAbs,
			startColAbs: first.colAbs,
			endRowAbs: first.rowAbs,
			endColAbs: first.colAbs
		},
		end: firstEnd
	}
}

// The functions taking a LAMBDA, where a function's name alone stands for one (BYROW(A1:B3,SUM)), which a file
// stores as _xleta.SUM.
const ETA_PREFIX = "_xleta."
export const LAMBDA_HELPERS: readonly string[] = ["MAP", "REDUCE", "SCAN", "BYROW", "BYCOL", "MAKEARRAY", "GROUPBY", "PIVOTBY"]
const HELPERS: ReadonlySet<string> = new Set(LAMBDA_HELPERS)
const HELPER_CALL = callPattern(LAMBDA_HELPERS)

// Function names as one alternative of a pattern, the "." in a name (MODE.MULT) matched as itself.
function namesPattern(names: Iterable<string>): string {
	return [...names].map(name => name.replaceAll(".", "\\.")).join("|")
}

// A call to one of `names`, in any case, with or without the prefixes a file stores (_xlfn._xlws.FILTER(), and not the end
// of a longer name (MyFilter()).
export function callPattern(names: Iterable<string>): RegExp {
	return new RegExp(`(?<![\\w.])(?:_xlfn\\.)?(?:_xlws\\.)?(?:${namesPattern(names)})\\(`, "i")
}

// Where GROUPBY and PIVOTBY take their function; the other helpers take it last.
const FUNCTION_ARGUMENT: ReadonlyMap<string, number> = new Map([
	["GROUPBY", 2],
	["PIVOTBY", 3]
])

// The index of a helper's function among its `count` arguments: the last where fewer are given than it takes.
function functionArgument(helper: string, count: number): number {
	return Math.min(FUNCTION_ARGUMENT.get(helper) ?? count, count - 1)
}

// The functions giving one of their arguments, and whether the argument at `index` of `count` is such a value.
const CHOSEN_ARGUMENT: ReadonlyMap<string, (index: number, count: number) => boolean> = new Map([
	["IF", (index: number) => index > 0],
	["IFS", (index: number) => index % 2 === 1],
	// The results, and the default after the last pair.
	["SWITCH", (index: number, count: number) => index > 1 && (index % 2 === 0 || index === count - 1)],
	["CHOOSE", (index: number) => index > 0]
])
const LET_CALL = callPattern(["LET"])

// Whether a text is a worksheet function's name alone.
function functionName(name: string): boolean {
	return /^[A-Za-z][A-Za-z0-9.]*$/.test(name) && sheetFunction(name) !== undefined
}

function etaName(text: string): string {
	const name = text.trim()

	return text.replace(name, `${ETA_PREFIX}${name.toUpperCase()}`)
}

// The call a text is, white space around it aside: its function's name (upper case, without prefixes), its arguments, and
// the text before and after them; null for anything else.
function soleCall(
	text: string
): { readonly name: string; readonly args: readonly string[]; readonly head: string; readonly tail: string } | null {
	const start = text.length - text.trimStart().length
	const open = readWord(text, start)
	const call = open > start && text.charCodeAt(open) === 40 ? callArguments(text, open) : null

	return call === null || text.slice(call.end).trim() !== ""
		? null
		: {
				name: bareFunctionName(text.slice(start, open)).toUpperCase(),
				args: call.args,
				head: text.slice(0, open + 1),
				tail: text.slice(call.end - 1)
			}
}

// An argument read as a function, as a file stores it: a function's name typed whole, the values IF, IFS, SWITCH and
// CHOOSE choose from, and (`stacks`: GROUPBY's and PIVOTBY's) the items of one HSTACK or VSTACK. A condition, or any other
// argument, is no function's name: a defined name may be spelled like one (Year).
function etaValue(text: string, stacks: boolean): string {
	if (functionName(text.trim())) return etaName(text)

	const call = soleCall(text)
	const stacked = call !== null && stacks && (call.name === "HSTACK" || call.name === "VSTACK")
	const chosen = call === null ? undefined : CHOSEN_ARGUMENT.get(call.name)

	if (call === null || (!stacked && chosen === undefined)) return storedEta(text)

	const args = call.args.map((arg, index) =>
		stacked ? etaValue(arg, false) : chosen?.(index, call.args.length) === true ? etaValue(arg, stacks) : storedEta(arg)
	)

	return `${call.head}${args.join(",")}${call.tail}`
}

// Whether a LET name (as prefixParameters writes it) is used as a function in `text`: called, or given to a LAMBDA
// helper as its function.
function usedAsFunction(name: string, text: string): boolean {
	const key = name.toLowerCase()
	const given = (value: string): boolean => {
		if (value.trim().toLowerCase() === key) return true

		const call = soleCall(value)
		const chosen = call === null ? undefined : CHOSEN_ARGUMENT.get(call.name)
		const stacked = call?.name === "HSTACK" || call?.name === "VSTACK"

		return call !== null && call.args.some((arg, index) => (stacked || chosen?.(index, call.args.length) === true) && given(arg))
	}
	let index = 0

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) index = skipQuoted(text, index, code)
		else if (code === BRACKET_OPEN) index = skipBracket(text, index)
		else if (isWordChar(code)) {
			const end = readWord(text, index)

			if (text.charCodeAt(end) === 40) {
				const word = text.slice(index, end)

				if (word.toLowerCase() === key) return true

				const helper = bareFunctionName(word).toUpperCase()
				const args = HELPERS.has(helper) ? callArguments(text, end)?.args : undefined

				if (args !== undefined && given(args[functionArgument(helper, args.length)] ?? "")) return true
			}

			index = end
		} else index++
	}

	return false
}

// A function's name standing for a function, as a file stores it (_xleta.SUM): the function argument of a LAMBDA helper,
// or among what that chooses from or stacks (etaValue), or the value of a LET name used as a function.
function storedEta(formula: string): string {
	let text = ""
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE || code === BRACKET_OPEN) {
			const end = code === BRACKET_OPEN ? skipBracket(formula, index) : skipQuoted(formula, index, code)

			text += formula.slice(index, end)
			index = end

			continue
		}

		if (isWordChar(code)) {
			const end = readWord(formula, index)
			const word = formula.slice(index, end)
			const name = formula.charCodeAt(end) === 40 ? bareFunctionName(word).toUpperCase() : ""
			const call = name === "LET" || HELPERS.has(name) ? callArguments(formula, end) : null

			if (call === null) {
				text += word
				index = end

				continue
			}

			const given = functionArgument(name, call.args.length)
			const args = call.args.map((arg, at) => {
				if (name === "LET") {
					if (at % 2 === 0 || at === call.args.length - 1) return storedEta(arg)

					return usedAsFunction((call.args[at - 1] ?? "").trim(), call.args.slice(at + 1).join(","))
						? etaValue(arg, true)
						: storedEta(arg)
				}

				return at === given ? etaValue(arg, FUNCTION_ARGUMENT.has(name)) : storedEta(arg)
			})

			text += `${word}(${args.join(",")})`
			index = call.end

			continue
		}

		text += formula[index] ?? ""
		index++
	}

	return text
}

const SINGLE_CALL = "_xlfn.SINGLE("

// Calls nest 64 deep in a cell; each "@" is one. More of them, as a pasted text may hold, are no operand.
const MAX_SINGLES = 64

// The end of the operand starting at `start`, or `start` for none: a reference, a name (with the workbook and sheet
// before it, Sheet1!MyName, and a table's brackets after it, Table1[Amount]), a call with its arguments (called in turn,
// LAMBDA(x,x)(1)), a group in parentheses, an error (#REF!, what a lost reference becomes) or another "@" with its own.
function operandEnd(formula: string, start: number, singles = 0): number {
	if (formula.charCodeAt(start) === 40) return callArguments(formula, start)?.end ?? start
	if (startsError(formula, start)) return errorEnd(formula, start)

	if (formula.charCodeAt(start) === 64) {
		if (singles === MAX_SINGLES) return start

		const inner = pastSpace(formula, start + 1)
		const end = operandEnd(formula, inner, singles + 1)

		return end > inner ? end : start
	}

	const first = formulaParts(formula.slice(start))[0]

	if (first !== undefined && typeof first !== "string" && first.ref.area !== null)
		return start + first.prefix.length + first.areaText.length

	const end = nameEnd(formula, start)

	if (end < 0) return start

	let stop = end

	while (formula.charCodeAt(stop) === 40) {
		const call = callArguments(formula, stop)

		if (call === null) break

		stop = call.end
	}

	return stop
}

// The implicit intersection operator as typed (@A1:A9, @INDEX(...), @(A1:A9)) as a file stores it: _xlfn.SINGLE(A1:A9).
// `keep` false: its operand alone.
function storedIntersections(formula: string, keep = true): string {
	let text = ""
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) {
			const end = skipQuoted(formula, index, code)

			// A quoted sheet name starts a reference: kept whole with what follows by operandEnd.
			if (code === APOSTROPHE && formula.charCodeAt(end) === 33) {
				const after = operandEnd(formula, index)

				text += formula.slice(index, after)
				index = Math.max(after, end)
			} else {
				text += formula.slice(index, end)
				index = end
			}

			continue
		}

		// Inside a structured reference "@" is its own ([@Amount], Table1[@Amount]).
		if (code === BRACKET_OPEN) {
			const end = skipBracket(formula, index)

			text += formula.slice(index, end)
			index = end

			continue
		}

		if (code === 64) {
			const start = pastSpace(formula, index + 1)
			const end = operandEnd(formula, start)

			if (end > start) {
				const operand = storedIntersections(formula.slice(start, end), keep)

				text += keep ? `${SINGLE_CALL}${operand})` : operand
				index = end

				continue
			}
		}

		text += formula[index] ?? ""
		index++
	}

	return text
}

// A typed formula without its implicit intersection operators.
export function withoutIntersections(formula: string): string {
	return storedIntersections(formula, false)
}

// _xlfn.SINGLE(x) of one operand as Excel shows it: @x.
function shownIntersections(formula: string): string {
	let text = ""
	let index = 0
	const lower = formula.toLowerCase()
	const call = SINGLE_CALL.toLowerCase()

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) {
			const end = skipQuoted(formula, index, code)

			text += formula.slice(index, end)
			index = end

			continue
		}

		if (code === BRACKET_OPEN) {
			const end = skipBracket(formula, index)

			text += formula.slice(index, end)
			index = end

			continue
		}

		if (lower.startsWith(call, index) && (index === 0 || !isWordChar(formula.charCodeAt(index - 1)))) {
			const open = index + call.length - 1
			const args = callArguments(formula, open)
			const inner = args?.args.length === 1 ? (args.args[0] ?? "") : null

			if (args !== null && inner !== null && operandEnd(inner, 0) === inner.length && inner.length > 0) {
				text += `@${shownIntersections(inner)}`
				index = args.end

				continue
			}
		}

		text += formula[index] ?? ""
		index++
	}

	return text
}

const ANCHOR_CALL = "_xlfn.ANCHORARRAY("

// Whether a reference is one cell of this workbook (a spill range reference's anchor).
function oneCell(part: RefPart): boolean {
	const area = part.ref.area

	return !part.ref.external && part.ref.lastSheet === null && area !== null && area.kind === "cell" && !area.range
}

// Whether a word may name a spill range by a defined name (MyName#): a name's first character is a letter, "_" or "\\".
function spillName(word: string): boolean {
	const code = word.charCodeAt(0)

	return word !== "" && (code < 48 || code > 57) && code !== 46 && code !== 36 && code !== 63
}

// Whether a reference's sheet prefix is followed by a name a spill range reference may take (Sheet2!MyName#).
function scopedName(part: RefPart): boolean {
	return part.ref.area === null && !part.ref.external && part.ref.lastSheet === null
}

// What follows "#" after a reference or a name when it is a spill range operator rather than an error literal (#REF!).
function spillsAt(text: string, at: number): boolean {
	return text.charCodeAt(at) === HASH && !/[A-Z]/i.test(text.charAt(at + 1))
}

// The names before "#" in a run of formula text outside any reference (SUM(MyName#)), as a file stores them:
// _xlfn.ANCHORARRAY(MyName).
function storedNameSpills(text: string): string {
	let out = ""
	let index = 0

	while (index < text.length) {
		const code = text.charCodeAt(index)
		let end = index + 1

		if (code === QUOTE || code === APOSTROPHE) end = skipQuoted(text, index, code)
		else if (code === BRACKET_OPEN) end = skipBracket(text, index)
		else if (code === HASH) end = skipError(text, index)
		else if (isWordChar(code)) {
			end = readWord(text, index)

			const word = text.slice(index, end)

			if (spillName(word) && spillsAt(text, end)) {
				out += `${ANCHOR_CALL}${word})`
				index = end + 1

				continue
			}
		}

		out += text.slice(index, end)
		index = end
	}

	return out
}

// A spill range reference as typed (A1#, Sheet2!B3#, MyName#, Sheet2!MyName#) as a file stores it:
// _xlfn.ANCHORARRAY(A1) ([MS-XLSX] 2.2.2). After a range it is its last cell's (A1:B2# is A1:_xlfn.ANCHORARRAY(B2)), on
// the range's sheet.
function storedSpillReferences(formula: string): string {
	const parts = formulaParts(formula)
	let text = ""

	for (let index = 0; index < parts.length; index++) {
		const part = parts[index]

		if (part === undefined) continue

		if (typeof part === "string") {
			text += storedNameSpills(part)

			continue
		}

		const after = parts[index + 1]
		const written = `${part.prefix}${part.areaText}`

		if (typeof after !== "string") {
			text += written

			continue
		}

		if (oneCell(part) && spillsAt(after, 0)) {
			text += `${ANCHOR_CALL}${written})${storedNameSpills(after.slice(1))}`
			index++

			continue
		}

		if (part.ref.area?.kind === "cell" && !part.ref.external && part.ref.lastSheet === null && spillsAt(after, 0)) {
			const colon = part.areaText.indexOf(":")
			const last = `${part.prefix}${part.areaText.slice(colon + 1)}`

			text += `${part.prefix}${part.areaText.slice(0, colon + 1)}${ANCHOR_CALL}${last})${storedNameSpills(after.slice(1))}`
			index++

			continue
		}

		// After a sheet prefix the name is the reference's own: wrapped with it, never alone.
		const nameStop = part.ref.area === null ? readWord(after, 0) : 0
		const name = after.slice(0, nameStop)

		text +=
			scopedName(part) && spillName(name) && spillsAt(after, nameStop)
				? `${ANCHOR_CALL}${written}${name})${storedNameSpills(after.slice(nameStop + 1))}`
				: `${written}${name}${storedNameSpills(after.slice(nameStop))}`
		index++
	}

	return text
}

// Whether the text is what a spill range reference stores in ANCHORARRAY: one cell of this workbook, or a defined name
// with or without its sheet. The exact inverse of storedSpillReferences.
function spillOperand(text: string): boolean {
	const parts = formulaParts(text)
	const [first, second] = parts

	if (first === undefined) return false
	if (typeof first === "string") return parts.length === 1 && readWord(first, 0) === first.length && spillName(first)
	if (parts.length === 1) return oneCell(first) && `${first.prefix}${first.areaText}` === text

	return (
		parts.length === 2 && typeof second === "string" && scopedName(first) && readWord(second, 0) === second.length && spillName(second)
	)
}

// _xlfn.ANCHORARRAY(A1) as it is typed and shown: A1#. A call of anything else is left as it is.
function shownSpillReferences(formula: string): string {
	const call = ANCHOR_CALL.slice(0, -1).toLowerCase()
	let text = ""
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)
		let end = index + 1

		if (code === QUOTE || code === APOSTROPHE) end = skipQuoted(formula, index, code)
		else if (code === BRACKET_OPEN) end = skipBracket(formula, index)
		else if (isWordChar(code)) {
			end = readWord(formula, index)

			const args =
				formula.charCodeAt(end) === 40 && formula.slice(index, end).toLowerCase() === call ? callArguments(formula, end) : null
			const inner = args?.args.length === 1 ? (args.args[0] ?? "") : null

			if (args !== null && inner !== null && spillOperand(inner)) {
				text += `${inner}#`
				index = args.end

				continue
			}
		}

		text += formula.slice(index, end)
		index = end
	}

	return text
}

// The one A1 reference a text is and nothing else ("Sheet 2"!B3, A:A, $A$1:B9), as INDIRECT reads one; null for any
// other text. `area` null: the sheet prefix is followed by a name or nothing that is a reference (Sheet1!Name).
export function singleReference(text: string): (FormulaRef & { readonly areaText: string }) | null {
	const parts = formulaParts(text)
	const part = parts[0]

	if (parts.length !== 1 || part === undefined || typeof part === "string") return null

	return { ...part.ref, areaText: part.areaText }
}

// The formula as text and the references in it, in order.
function formulaParts(text: string): Part[] {
	const parts: Part[] = []
	let pending = 0
	let index = 0

	const emit = (
		prefixStart: number,
		areaStart: number,
		sheet: string | null,
		lastSheet: string | null,
		external: boolean,
		parsed = parseArea(text, areaStart)
	): number => {
		const end = parsed?.end ?? areaStart

		if (prefixStart > pending) {
			parts.push(text.slice(pending, prefixStart))
		}

		parts.push({
			ref: { sheet, lastSheet, external, area: parsed?.area ?? null },
			prefix: text.slice(prefixStart, areaStart),
			areaText: text.slice(areaStart, end)
		})
		pending = end

		return end
	}

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if (code === QUOTE) {
			index = skipQuoted(text, index, QUOTE)
		} else if (code === APOSTROPHE) {
			const end = skipQuoted(text, index, APOSTROPHE)

			if (text.charCodeAt(end) !== 33) {
				index = end

				continue
			}

			const name = text.slice(index + 1, end - 1).replaceAll("''", "'")
			// Sheet names cannot hold ":", so one here spans sheets.
			const colon = name.indexOf(":")

			index = emit(
				index,
				end + 1,
				colon < 0 ? name : name.slice(0, colon),
				colon < 0 ? null : name.slice(colon + 1),
				name.startsWith("[")
			)
		} else if (code === BRACKET_OPEN) {
			const end = skipBracket(text, index)
			const wordEnd = readWord(text, end)

			// [1]Sheet1!A1: a sheet of another workbook.
			index =
				wordEnd > end && text.charCodeAt(wordEnd) === 33 ? emit(index, wordEnd + 1, text.slice(index, wordEnd), null, true) : end
		} else if (code === HASH) {
			index = skipError(text, index)
		} else if (isWordChar(code)) {
			const end = readWord(text, index)
			const next = text.charCodeAt(end)

			if (next === 33) {
				index = emit(index, end + 1, text.slice(index, end), null, false)
			} else if (next === 40) {
				index = end
			} else if (next === BRACKET_OPEN) {
				index = skipBracket(text, end)
			} else {
				// A sheet named like a cell is always quoted, so an unquoted cell before ":" is a range's end
				// (Jan!A1:B2:C3:Dec!D4), never a 3-D span's first sheet; nor is a LET name (_xlpm.x:Dec!D4).
				const word = next === 58 ? text.slice(index, end) : ""
				const lastEnd = next === 58 && point(word)?.kind !== "cell" && !isParameter(word) ? readWord(text, end + 1) : end

				if (lastEnd > end + 1 && text.charCodeAt(lastEnd) === 33) {
					index = emit(index, lastEnd + 1, text.slice(index, end), text.slice(end + 1, lastEnd), false)
				} else {
					const parsed = parseArea(text, index)

					index = parsed === null ? end : emit(index, index, null, null, false, parsed)
				}
			}
		} else {
			index++
		}
	}

	if (pending < text.length) {
		parts.push(text.slice(pending))
	}

	return parts
}

function cellText(row: number, col: number, rowAbs: boolean, colAbs: boolean): string {
	return `${colAbs ? "$" : ""}${columnName(col)}${rowAbs ? "$" : ""}${String(row + 1)}`
}

function areaText(area: RefArea): string {
	switch (area.kind) {
		case "cols":
			return `${area.startColAbs ? "$" : ""}${columnName(area.startCol)}:${area.endColAbs ? "$" : ""}${columnName(area.endCol)}`
		case "rows":
			return `${area.startRowAbs ? "$" : ""}${String(area.startRow + 1)}:${area.endRowAbs ? "$" : ""}${String(area.endRow + 1)}`
		case "cell": {
			const start = cellText(area.startRow, area.startCol, area.startRowAbs, area.startColAbs)

			return area.range ? `${start}:${cellText(area.endRow, area.endCol, area.endRowAbs, area.endColAbs)}` : start
		}
	}
}

const PLAIN_NAME = /^[\p{L}_][\p{L}\p{N}_.]*$/u
const R1C1 = /^[Rr][0-9]*[Cc][0-9]*$/

function needsQuotes(name: string): boolean {
	return !PLAIN_NAME.test(name) || point(name) !== null || R1C1.test(name) || /^(TRUE|FALSE)$/i.test(name)
}

// A sheet named in a formula: Data!, 'Bob''s Data'!, Jan:Mar!, a 3-D span quoted whole where either name needs it.
export function sheetPrefix(sheet: string, lastSheet: string | null = null): string {
	const name = lastSheet === null ? sheet : `${sheet}:${lastSheet}`

	return needsQuotes(sheet) || (lastSheet !== null && needsQuotes(lastSheet)) ? `'${name.replaceAll("'", "''")}'!` : `${name}!`
}

// The formula with each reference `visit` returns something for replaced: a changed reference, or null
// for #REF!, a spill range reference (A1#) then as a file stores it (_xlfn.ANCHORARRAY(#REF!)): "#REF!#" is none.
// undefined keeps the reference as written.
function render(parts: readonly Part[], visit: (ref: FormulaRef, prefix: string) => FormulaRef | null | undefined): string {
	let text = ""
	let skip = 0

	for (const [index, part] of parts.entries()) {
		if (typeof part === "string") {
			text += part.slice(skip)
			skip = 0

			continue
		}

		const next = visit(part.ref, part.prefix)

		if (next === undefined) {
			text += part.prefix + part.areaText
		} else if (next === null) {
			const after = parts[index + 1]
			const spills = typeof after === "string" && spillsAt(after, 0)

			text += spills ? `${ANCHOR_CALL}${part.prefix}#REF!)` : `${part.prefix}#REF!`
			skip = spills ? 1 : 0
		} else {
			const prefix =
				next.sheet === part.ref.sheet && next.lastSheet === part.ref.lastSheet
					? part.prefix
					: next.sheet === null
						? ""
						: sheetPrefix(next.sheet, next.lastSheet)

			text += prefix + (next.area === part.ref.area || next.area === null ? part.areaText : areaText(next.area))
		}
	}

	return text
}

export function rewriteFormula(formula: string, visit: (ref: FormulaRef, prefix: string) => FormulaRef | null | undefined): string {
	return render(formulaParts(formula), visit)
}

// The first character past spaces from `index` on (back: before it), or -1.
function significant(text: string, index: number, back: boolean): number {
	for (let at = index; back ? at >= 0 : at < text.length; at += back ? -1 : 1) {
		const code = text.charCodeAt(at)

		if (code !== 32 && code !== 10 && code !== 13 && code !== 9) return code
	}

	return -1
}

// The formula with each 3-D reference (Jan:Mar!A1) spelled as the references to every sheet it spans, `sheets` in
// workbook order (Jan!A1,Feb!A1,Mar!A1), its ends in either order. Only an argument of its own to one of `functions`
// (upper case) is spelled so: Excel takes 3-D references in those alone ("Create a reference to the same cell range on
// multiple worksheets"). The formula unchanged when it has none; null when one stands elsewhere, names a sheet
// `sheets` lacks or another workbook.
export function spannedReferences(formula: string, sheets: readonly string[], functions: ReadonlySet<string>): string | null {
	const parts = formulaParts(formula)

	if (!parts.some(part => typeof part !== "string" && part.ref.lastSheet !== null)) return formula

	// The function each open parenthesis belongs to (null: none), and the text so far.
	const calls: (string | null)[] = []
	let text = ""

	for (let index = 0; index < parts.length; index++) {
		const part = parts[index] as Part

		if (typeof part === "string") {
			let word = ""

			for (let at = 0; at < part.length; at++) {
				const code = part.charCodeAt(at)

				if (code === QUOTE) {
					at = skipQuoted(part, at, QUOTE) - 1
					word = ""
				} else if (code === 40) {
					calls.push(word === "" ? null : word.toUpperCase().replace(/^_XLFN\./, ""))
					word = ""
				} else if (code === 41) {
					calls.pop()
					word = ""
				} else if (isWordChar(code)) word += part.charAt(at)
				else word = ""
			}

			text += part

			continue
		}

		const { ref } = part

		if (ref.lastSheet === null) {
			text += part.prefix + part.areaText

			continue
		}

		const before = significant(text, text.length - 1, true)
		const next = parts[index + 1]
		const after = typeof next === "string" ? significant(next, 0, false) : -1
		const call = calls.at(-1)
		const first = sheets.findIndex(name => sameSheet(name, ref.sheet ?? ""))
		const last = sheets.findIndex(name => sameSheet(name, ref.lastSheet ?? ""))

		if (
			ref.external ||
			ref.area === null ||
			call === null ||
			call === undefined ||
			!functions.has(call) ||
			(before !== 40 && before !== 44) ||
			(after !== 41 && after !== 44) ||
			first < 0 ||
			last < 0
		)
			return null

		const spanned: string[] = []

		for (let at = Math.min(first, last); at <= Math.max(first, last); at++) spanned.push(sheetPrefix(sheets[at] ?? "") + part.areaText)

		text += spanned.join(",")
	}

	return text
}

// Whether a sheet's name is quoted where a formula names it ('2024'!A1, 'Q1 Data'!A1).
export function sheetNameNeedsQuotes(name: string): boolean {
	return needsQuotes(name)
}

// The formula with every sheet it names spelled as Excel's grammar needs: quoted where the name needs it. HyperFormula
// writes such a name back bare (2024!A1), which it cannot read again.
export function quoteSheetNames(formula: string): string {
	let text = ""

	for (const part of formulaParts(formula)) {
		if (typeof part === "string") text += part
		else text += (part.ref.sheet === null ? part.prefix : sheetPrefix(part.ref.sheet, part.ref.lastSheet)) + part.areaText
	}

	return text
}

// F4 while a formula is typed: the reference the caret is in or just after (in `formula`, without the "=") made
// absolute, then absolute in its row alone, then in its column alone, then relative again, as Excel cycles it; both
// ends of a range take the state that follows the first's. A whole-column or whole-row range turns absolute and
// back. The formula and where the reference now ends, or null when the caret is at none.
export function cycleReference(formula: string, caret: number): { readonly formula: string; readonly end: number } | null {
	let offset = 0

	for (const part of formulaParts(formula)) {
		if (typeof part === "string") {
			offset += part.length

			continue
		}

		const start = offset
		const areaStart = start + part.prefix.length
		const end = areaStart + part.areaText.length

		offset = end

		const area = part.ref.area

		if (caret < start || caret > end || area === null || part.ref.external) continue

		let rowAbs: boolean
		let colAbs: boolean

		if (area.kind === "cell") {
			// Relative → $A$1 → A$1 → $A1 → relative.
			const state = (area.startColAbs ? 1 : 0) + (area.startRowAbs ? 2 : 0)
			const next = state === 0 ? 3 : state === 3 ? 2 : state === 2 ? 1 : 0

			colAbs = (next & 1) !== 0
			rowAbs = (next & 2) !== 0
		} else {
			colAbs = area.kind === "cols" && !area.startColAbs
			rowAbs = area.kind === "rows" && !area.startRowAbs
		}

		const text = areaText({ ...area, startRowAbs: rowAbs, endRowAbs: rowAbs, startColAbs: colAbs, endColAbs: colAbs })

		return { formula: formula.slice(0, areaStart) + text + formula.slice(end), end: areaStart + text.length }
	}

	return null
}

// A reference in formula text as typed: where it is (start and end, its sheet prefix included) and what it names.
export interface ReferenceSpan {
	readonly start: number
	readonly end: number
	// The sheet it names, null for the formula's own.
	readonly sheet: string | null
	readonly area: RefArea
}

// The references of a formula (without its "="), in order: what a formula being typed highlights. References into
// other workbooks, 3-D spans and names are left out.
export function referenceSpans(formula: string): ReferenceSpan[] {
	return spansOf(formula, false)
}

// A reference with the last sheet of a 3-D span (Jan:Mar!A1), null for one naming a single sheet or none.
export interface SheetSpanReference extends ReferenceSpan {
	readonly lastSheet: string | null
}

// The references of a formula (without its "="), in order, 3-D spans among them; references into other workbooks and
// names are left out.
export function sheetSpanReferences(formula: string): SheetSpanReference[] {
	return spansOf(formula, true)
}

// Every sheet of this workbook a formula (without its "=") names, each end of a 3-D span (Jan:Dec!A1) on its own,
// whatever follows the prefix (a cell, a sheet-scoped name, #REF!); string literals and other workbooks left out.
export function formulaSheets(formula: string): string[] {
	const sheets: string[] = []

	for (const part of formulaParts(formula)) {
		if (typeof part === "string" || part.ref.external || part.ref.sheet === null) continue

		sheets.push(part.ref.sheet)

		if (part.ref.lastSheet !== null) sheets.push(part.ref.lastSheet)
	}

	return sheets
}

// Every word of a formula (without its "=") that may name a defined name of this workbook, upper case, with the sheet
// qualifying it (Sheet!Name; null for none): those replaceNameWords gives, a called one where no worksheet function
// has its name (a name holding a LAMBDA).
export function formulaNames(formula: string): { readonly name: string; readonly sheet: string | null }[] {
	const names: { readonly name: string; readonly sheet: string | null }[] = []

	replaceNameWords(formula, false, (word, sheet, called) => {
		const name = word.toUpperCase()

		if (!called || sheetFunction(name) === undefined) names.push({ name, sheet })

		return undefined
	})

	return names
}

function spansOf(formula: string, spanning: boolean): SheetSpanReference[] {
	const spans: SheetSpanReference[] = []
	let offset = 0

	for (const part of formulaParts(formula)) {
		if (typeof part === "string") {
			offset += part.length

			continue
		}

		const start = offset
		const end = start + part.prefix.length + part.areaText.length

		offset = end

		if (part.ref.area !== null && !part.ref.external && (spanning || part.ref.lastSheet === null))
			spans.push({ start, end, sheet: part.ref.sheet, lastSheet: part.ref.lastSheet, area: part.ref.area })
	}

	return spans
}

// A reference into another workbook in formula text: where it is (its "[n]" prefix included) and what it names. The
// book is what the brackets hold (the externalReference's 1-based position in a file); `sheet` is null for a name of
// the workbook ([1]!Rate), `area` null where the prefix is followed by something else ([1]Sheet1!Name, #REF!).
export interface ExternalSpan {
	readonly start: number
	readonly end: number
	readonly book: string
	readonly sheet: string | null
	readonly lastSheet: string | null
	readonly area: RefArea | null
	readonly name: string | null
}

const EXTERNAL_PREFIX = /^\[([^\]]*)\]([\s\S]*)$/

// The references into other workbooks of a formula (without its "="), in order.
export function externalReferenceSpans(formula: string): ExternalSpan[] {
	if (!formula.includes("[")) return []

	const spans: ExternalSpan[] = []
	let offset = 0

	for (const part of formulaParts(formula)) {
		if (typeof part === "string") {
			externalNames(part, offset, spans)
			offset += part.length

			continue
		}

		const start = offset
		const end = start + part.prefix.length + part.areaText.length

		offset = end

		if (!part.ref.external || part.ref.sheet === null) continue

		const prefix = EXTERNAL_PREFIX.exec(part.ref.sheet)

		if (prefix === null) continue

		spans.push({
			start,
			end,
			book: prefix[1] ?? "",
			sheet: prefix[2] ?? "",
			lastSheet: part.ref.lastSheet,
			area: part.ref.area,
			name: null
		})
	}

	return spans
}

// The names of other workbooks ([1]!Rate) in a run of formula text holding no reference, at `offset` in the formula.
function externalNames(text: string, offset: number, into: ExternalSpan[]): void {
	let index = 0

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) index = skipQuoted(text, index, code)
		else if (code === BRACKET_OPEN) {
			const end = skipBracket(text, index)
			const before = index > 0 ? text.charCodeAt(index - 1) : 0
			const nameEnd = text.charCodeAt(end) === 33 ? readWord(text, end + 1) : end + 1

			if (nameEnd > end + 1 && !isWordChar(before) && before !== BRACKET_CLOSE)
				into.push({
					start: offset + index,
					end: offset + nameEnd,
					book: text.slice(index + 1, end - 1),
					sheet: null,
					lastSheet: null,
					area: null,
					name: text.slice(end + 1, nameEnd)
				})

			index = Math.max(end, index + 1)
		} else if (isWordChar(code)) index = readWord(text, index)
		else index++
	}
}

// A reference's text: the cell or range, behind a sheet prefix (quoted where the name needs it) when `sheet` is given,
// a 3-D span's (Jan:Mar!) when `lastSheet` is too.
export function referenceText(area: RefArea, sheet: string | null = null, lastSheet: string | null = null): string {
	return `${sheet === null ? "" : sheetPrefix(sheet, lastSheet)}${areaText(area)}`
}

// A shared formula's text for a cell `rows` down and `cols` right of the one that stores it: relative
// references move, absolute ones stay, and one pushed off the sheet becomes #REF!. Parses once for many
// cells.
export function formulaTranslator(formula: string): (rows: number, cols: number) => string {
	const parts = formulaParts(formula)

	return (rows, cols) =>
		render(parts, ref => {
			const area = ref.area

			if (area === null || (rows === 0 && cols === 0)) {
				return undefined
			}

			const moveRows = area.kind !== "cols"
			const moveCols = area.kind !== "rows"
			const next: RefArea = {
				...area,
				startRow: moveRows && !area.startRowAbs ? area.startRow + rows : area.startRow,
				endRow: moveRows && !area.endRowAbs ? area.endRow + rows : area.endRow,
				startCol: moveCols && !area.startColAbs ? area.startCol + cols : area.startCol,
				endCol: moveCols && !area.endColAbs ? area.endCol + cols : area.endCol
			}

			if (
				Math.min(next.startRow, next.endRow, next.startCol, next.endCol) < 0 ||
				Math.max(next.startRow, next.endRow) >= MAX_ROWS ||
				Math.max(next.startCol, next.endCol) >= MAX_COLUMNS
			) {
				return null
			}

			return { ...ref, area: next }
		})
}

// An area with its relative coordinates moved `rows` down and `cols` right, wrapping past the grid's last row or
// column to its first (and back).
function wrappedArea(area: RefArea, rows: number, cols: number): RefArea {
	const wrap = (at: number, by: number, limit: number): number => (((at + by) % limit) + limit) % limit
	const moveRows = area.kind !== "cols"
	const moveCols = area.kind !== "rows"

	return {
		...area,
		startRow: moveRows && !area.startRowAbs ? wrap(area.startRow, rows, MAX_ROWS) : area.startRow,
		endRow: moveRows && !area.endRowAbs ? wrap(area.endRow, rows, MAX_ROWS) : area.endRow,
		startCol: moveCols && !area.startColAbs ? wrap(area.startCol, cols, MAX_COLUMNS) : area.startCol,
		endCol: moveCols && !area.endColAbs ? wrap(area.endCol, cols, MAX_COLUMNS) : area.endCol
	}
}

// A reference of a rule's formula (a conditional format's, a validation's) written for one cell, as written for the
// cell `rows` down and `cols` right: relative coordinates wrap round the grid, as such formulas are read (Excel's
// B1>=B1048576 over B1:B10 reads B9 in B10). References into other workbooks move too.
export function ruleReferenceAt(ref: FormulaRef, rows: number, cols: number): FormulaRef | undefined {
	return ref.area === null ? undefined : { ...ref, area: wrappedArea(ref.area, rows, cols) }
}

// A rule's formula written for the cell `rows` down and `cols` right of the one it is written for (ruleReferenceAt).
export function ruleFormulaAt(formula: string, rows: number, cols: number): string {
	return rows === 0 && cols === 0 ? formula : rewriteFormula(formula, ref => ruleReferenceAt(ref, rows, cols))
}

export function sameSheet(a: string, b: string): boolean {
	return a === b || a.toUpperCase() === b.toUpperCase()
}

// One axis of an area moved for an insert or delete: null when the deletion takes all of it.
export function shiftSpan(start: number, end: number, edit: AxisEdit, limit: number, range: boolean): [number, number] | null {
	if (edit.type === "insert") {
		const nextStart = start >= edit.at ? start + edit.count : start
		let nextEnd = end >= edit.at ? end + edit.count : end

		if (nextEnd >= limit) {
			// Pushed off the sheet: a range keeps what is left of it, a cell is lost.
			if (!range || nextStart >= limit) {
				return null
			}

			nextEnd = limit - 1
		}

		return [nextStart, nextEnd]
	}

	const removedBefore = (index: number) => Math.max(0, Math.min(index, edit.at + edit.count) - edit.at)

	if (start >= edit.at && end < edit.at + edit.count) {
		return null
	}

	return [start - removedBefore(start), end - removedBefore(end + 1)]
}

// A reference's area after rows or columns of the sheet it points into were inserted or deleted: the
// same object when nothing moved, null when it was deleted.
function shiftArea(area: RefArea, edit: AxisEdit): RefArea | null {
	const rowsAxis = edit.axis === "rows"

	if ((rowsAxis && area.kind === "cols") || (!rowsAxis && area.kind === "rows")) {
		return area
	}

	const start = rowsAxis ? area.startRow : area.startCol
	const end = rowsAxis ? area.endRow : area.endCol
	const moved = shiftSpan(Math.min(start, end), Math.max(start, end), edit, rowsAxis ? MAX_ROWS : MAX_COLUMNS, area.range)

	if (moved === null) {
		return null
	}

	const [nextStart, nextEnd] = start <= end ? moved : [moved[1], moved[0]]

	if (nextStart === start && nextEnd === end) {
		return area
	}

	return rowsAxis ? { ...area, startRow: nextStart, endRow: nextEnd } : { ...area, startCol: nextStart, endCol: nextEnd }
}

// Whether a deletion cuts into the area: an end of it lies in the deleted run, so inserting the run again
// does not bring the area back as it was.
// `absoluteOnly`: only its absolute ends count (a defined name's range with a relative end, heldEnd).
function cut(area: RefArea, edit: AxisEdit, absoluteOnly = false): boolean {
	const rowsAxis = edit.axis === "rows"

	if (edit.type === "insert" || (rowsAxis && area.kind === "cols") || (!rowsAxis && area.kind === "rows")) {
		return false
	}

	const inRun = (index: number, absolute: boolean) => (absolute || !absoluteOnly) && index >= edit.at && index < edit.at + edit.count

	return rowsAxis
		? inRun(area.startRow, area.startRowAbs) || inRun(area.endRow, area.endRowAbs)
		: inRun(area.startCol, area.startColAbs) || inRun(area.endCol, area.endColAbs)
}

// Whether a reference in a formula on the edited sheet (`own`) or another one points into sheet `target` alone. A 3-D
// reference does only when it spans `target` and no other: Excel moves one for rows or columns inserted or deleted on
// every sheet it spans at once (grouped sheets), never for an edit on one of them, as a single area cannot point
// differently into each.
export function pointsInto(ref: FormulaRef, own: boolean, target: string): boolean {
	if (ref.external || ref.area === null) return false
	if (ref.sheet === null) return own

	return sameSheet(ref.sheet, target) && (ref.lastSheet === null || sameSheet(ref.lastSheet, target))
}

// A formula on `ownSheet` after rows or columns of `target` were inserted or deleted, and whether the
// deletion cut into one of its references. References into other workbooks, and 3-D references spanning sheets
// besides `target` (pointsInto), are left as written. `offsets`: the formula is a defined name's, whose relative
// coordinates are offsets from the cell of each formula reading it: they stay as written (heldOffsets).
export function shiftFormula(
	formula: string,
	ownSheet: string,
	target: string,
	edit: AxisEdit,
	offsets = false
): { formula: string; cut: boolean } {
	const own = sameSheet(ownSheet, target)
	let wasCut = false

	if (!own && !formula.includes("!")) {
		return { formula, cut: false }
	}

	const shifted = rewriteFormula(formula, ref => {
		if (ref.area === null || !pointsInto(ref, own, target) || (offsets && relativeEnds(ref.area, edit.axis))) {
			return undefined
		}

		if (offsets && heldEnd(ref.area, edit.axis)) {
			wasCut ||= cut(ref.area, edit, true)

			const area = shiftHeldEnd(ref.area, edit, edit.axis === "rows" ? MAX_ROWS : MAX_COLUMNS)

			return area === ref.area ? undefined : { ...ref, area }
		}

		wasCut ||= cut(ref.area, edit)

		const moved = shiftArea(ref.area, edit)

		if (moved === null) {
			return null
		}

		const area = offsets ? heldOffsets(ref.area, moved) : moved

		return area === ref.area ? undefined : { ...ref, area }
	})

	return { formula: shifted, cut: wasCut }
}

// A formula with every reference to sheet `from` naming `to` instead.
export function renameSheetInFormula(formula: string, from: string, to: string): string {
	if (!formula.includes("!")) {
		return formula
	}

	// A name holding ":" (an OpenDocument sheet's: SpreadsheetML has none) reads as a span of two sheets: the whole
	// quoted name is that sheet's.
	const spanned = from.includes(":")

	return rewriteFormula(formula, (ref, prefix) => {
		// Quoted: one sheet's name; unquoted (a:b!A1), a span of two sheets.
		if (
			spanned &&
			prefix.startsWith("'") &&
			!ref.external &&
			ref.sheet !== null &&
			ref.lastSheet !== null &&
			sameSheet(`${ref.sheet}:${ref.lastSheet}`, from)
		) {
			return { ...ref, sheet: to, lastSheet: null }
		}

		const first = ref.sheet !== null && sameSheet(ref.sheet, from)
		const last = ref.lastSheet !== null && sameSheet(ref.lastSheet, from)

		if (ref.external || (!first && !last)) {
			return undefined
		}

		return { ...ref, sheet: first ? to : ref.sheet, lastSheet: last ? to : ref.lastSheet }
	})
}

// A defined name renamed, as a formula on sheet `own` (null: one of no sheet, such as a workbook name's) refers to
// it: `scope` is the sheet a local name belongs to (null: a workbook name). A name without a sheet resolves to
// `own`'s local name first, then to the workbook's; "Sheet!Name" to that sheet's.
export interface NameRename {
	readonly from: string
	readonly to: string
	readonly scope: string | null
	// For a workbook name: whether a sheet holds a local name of the same name, which hides it there.
	readonly hidden: (sheet: string) => boolean
}

// A word qualified by a reference into another workbook ([1]Sheet!Name, [1]!Name): never this workbook's name.
const EXTERNAL_QUALIFIER = "\u0000"

// The formula with every reference to the renamed name written with its new name, a call of it too (a name holding a
// LAMBDA); the same string when none. Strings, quoted sheet names, structured references, errors, worksheet function
// calls, table names and names of other workbooks are left as they are.
export function renameNameInFormula(formula: string, own: string | null, rename: NameRename): string {
	const upper = rename.from.toUpperCase()

	if (!formula.toUpperCase().includes(upper)) return formula

	// A call of the name ("MyFn(2)") is one of it when no worksheet function has its name: a name holding a LAMBDA.
	const called = sheetFunction(upper) === undefined

	return replaceNameWords(formula, false, (word, qualifier, call) => {
		if (word.toUpperCase() !== upper || (call && !called)) return undefined

		const sheet = qualifier ?? own

		if (rename.scope !== null) return sheet !== null && sameSheet(sheet, rename.scope) ? rename.to : undefined

		return sheet === null || !rename.hidden(sheet) ? rename.to : undefined
	})
}

// The formula with each word that may name a defined name replaced by what `replace` gives for it (undefined keeps
// it), told the sheet qualifying it (Sheet!Name; null for none) and whether it is called. `qualified`: the replacement
// stands for the qualifier too. Strings, quoted sheet names, structured references, errors, table names and names of
// other workbooks are left as they are; the same string when nothing is replaced.
function replaceNameWords(
	formula: string,
	qualified: boolean,
	replace: (word: string, qualifier: string | null, called: boolean) => string | undefined
): string {
	let out = ""
	let pending = 0
	let index = 0
	// The sheet named before the "!" just passed (EXTERNAL_QUALIFIER for another workbook's), null for none, and where
	// its text starts.
	let qualifier: string | null = null
	let qualifierStart = -1
	// A bracketed workbook index just passed: what follows up to "!" is another workbook's.
	let external = false

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE) {
			index = skipQuoted(formula, index, code)
			qualifier = null
			external = false
		} else if (code === APOSTROPHE) {
			const end = skipQuoted(formula, index, code)

			if (formula.charCodeAt(end) === 33) {
				const sheet = formula.slice(index + 1, end - 1).replaceAll("''", "'")

				qualifier = sheet.startsWith("[") ? EXTERNAL_QUALIFIER : sheet
				qualifierStart = index
				external = false
				index = end + 1

				continue
			}

			index = end
			qualifier = null
		} else if (code === BRACKET_OPEN) {
			const end = skipBracket(formula, index)
			const next = formula.charCodeAt(end)

			external = next === 33 || isWordChar(next)
			qualifier = null
			index = end
		} else if (code === HASH) {
			index = skipError(formula, index)
			qualifier = null
			external = false
		} else if (code === 33) {
			// "[1]!Name": a name of another workbook.
			qualifier = external ? EXTERNAL_QUALIFIER : null
			external = false
			index++

			continue
		} else if (isWordChar(code)) {
			const end = readWord(formula, index)
			const next = formula.charCodeAt(end)

			if (next === 33) {
				qualifier = external ? EXTERNAL_QUALIFIER : formula.slice(index, end)
				qualifierStart = index
				external = false
				index = end + 1

				continue
			}

			const text =
				next === BRACKET_OPEN || external || qualifier === EXTERNAL_QUALIFIER
					? undefined
					: replace(formula.slice(index, end), qualifier, next === 40)

			if (text !== undefined) {
				const from = qualified && qualifier !== null ? qualifierStart : index

				out += `${formula.slice(pending, from)}${text}`
				pending = end
			}

			qualifier = null
			external = false
			index = end
		} else {
			qualifier = null
			external = false
			index++
		}
	}

	return pending === 0 ? formula : `${out}${formula.slice(pending)}`
}

// Whether a reference's rows (its columns) are relative where it names them: Sheet1!A1 and Sheet1!$A1:$A9 in rows,
// A:A in columns.
export function relativeAxis(area: RefArea, axis: "rows" | "cols"): boolean {
	return axis === "rows"
		? area.kind !== "cols" && (!area.startRowAbs || (area.range && !area.endRowAbs))
		: area.kind !== "rows" && (!area.startColAbs || (area.range && !area.endColAbs))
}

// Whether every end a reference names on `axis` is relative: Sheet1!A1 and Sheet1!A$1:B9 in columns, not
// Sheet1!$A1:B1.
export function relativeEnds(area: RefArea, axis: "rows" | "cols"): boolean {
	return axis === "rows"
		? area.kind !== "cols" && !area.startRowAbs && (!area.range || !area.endRowAbs)
		: area.kind !== "rows" && !area.startColAbs && (!area.range || !area.endColAbs)
}

// Whether a range names one end absolute and the other relative on `axis`: Sheet1!$A1:C1 in columns. In a defined
// name the relative end is an offset from each reading cell, so the area as written does not tell what an edit takes.
export function heldEnd(area: RefArea, axis: "rows" | "cols"): boolean {
	if (!area.range) return false

	return axis === "rows"
		? area.kind !== "cols" && area.startRowAbs !== area.endRowAbs
		: area.kind !== "rows" && area.startColAbs !== area.endColAbs
}

// A heldEnd range after rows or columns were inserted or deleted (edit.axis): its absolute end moves alone, the
// relative one stays as written. Deleted, the absolute end lands on what follows the run, so the range keeps what
// is left of it (Sheet1!$A1:A1 with column A deleted: Sheet1!$A1:A1); pushed off the sheet, on its last row or
// column. The same object when nothing moved.
export function shiftHeldEnd(area: RefArea, edit: AxisEdit, limit: number): RefArea {
	const move = (index: number, absolute: boolean): number => {
		if (!absolute || index < edit.at) return index
		if (edit.type === "insert") return Math.min(index + edit.count, limit - 1)

		return index < edit.at + edit.count ? edit.at : index - edit.count
	}

	if (edit.axis === "rows") {
		const startRow = move(area.startRow, area.startRowAbs)
		const endRow = move(area.endRow, area.endRowAbs)

		return startRow === area.startRow && endRow === area.endRow ? area : { ...area, startRow, endRow }
	}

	const startCol = move(area.startCol, area.startColAbs)
	const endCol = move(area.endCol, area.endColAbs)

	return startCol === area.startCol && endCol === area.endCol ? area : { ...area, startCol, endCol }
}

// A defined name's area as an edit moved it (`moved`), with its relative coordinates as written: they are offsets
// from the cell of each formula reading the name, which moves with that formula (Sheet1!$A1:B1 with a column
// inserted before A: Sheet1!$B1:B1). The same object when nothing changed.
export function heldOffsets(area: RefArea, moved: RefArea): RefArea {
	if (moved === area) return area

	const next: RefArea = {
		...moved,
		startRow: area.startRowAbs ? moved.startRow : area.startRow,
		endRow: area.endRowAbs ? moved.endRow : area.endRow,
		startCol: area.startColAbs ? moved.startCol : area.startCol,
		endCol: area.endColAbs ? moved.endCol : area.endCol
	}

	return next.startRow === area.startRow && next.endRow === area.endRow && next.startCol === area.startCol && next.endCol === area.endCol
		? area
		: next
}

// Whether one of a reference's axes it names is relative (Sheet1!A1, Sheet1!$A1:$A9, A:A).
function relativeArea(area: RefArea): boolean {
	return relativeAxis(area, "rows") || relativeAxis(area, "cols")
}

// Whether a defined name's formula holds a relative reference into this workbook: Excel and LibreOffice read such a
// name against the cell of each formula using it (relativeNameAt).
export function holdsRelativeReference(formula: string): boolean {
	return formulaParts(formula).some(
		part => typeof part !== "string" && !part.ref.external && part.ref.area !== null && relativeArea(part.ref.area)
	)
}

// Whether a defined name's formula holds a 3-D reference (Jan:Mar!$A$1) into this workbook.
export function holdsSheetSpan(formula: string): boolean {
	return formulaParts(formula).some(part => typeof part !== "string" && !part.ref.external && part.ref.lastSheet !== null)
}

// Whether a formula names a cell of `sheet`: on its own, within a 3-D span (`sheets`: the workbook's, in order), or
// without saying which sheet.
export function readsSheet(formula: string, sheet: string, sheets: readonly string[]): boolean {
	const at = (name: string): number => sheets.findIndex(entry => sameSheet(entry, name))
	const place = at(sheet)

	return formulaParts(formula).some(part => {
		if (typeof part === "string" || part.ref.external) return false

		const { sheet: first, lastSheet: last } = part.ref

		if (first === null || sameSheet(first, sheet)) return true
		if (last === null) return false

		const ends = [at(first), at(last)]

		return Math.min(...ends) <= place && place <= Math.max(...ends)
	})
}

// A defined name's formula with its relative references moved `rows` down and `cols` right, wrapping past the grid's
// last row or column to its first (and back): SpreadsheetML stores a relative name as read from A1, so used in the
// cell `rows`, `cols` it reads this.
export function relativeNameAt(formula: string, rows: number, cols: number): string {
	if (rows === 0 && cols === 0) return formula

	return render(formulaParts(formula), ref =>
		ref.external || ref.area === null || !relativeArea(ref.area) ? undefined : { ...ref, area: wrappedArea(ref.area, rows, cols) }
	)
}

// A defined name's formula as the cell `rows`, `cols` reads it. What reads a built-in name (a print area, print titles,
// a filter's criteria) does so from no cell: its references are where they say.
export function definedNameAt(name: { readonly name: string; readonly formula: string }, rows: number, cols: number): string {
	return builtInName(name.name) ? name.formula : relativeNameAt(name.formula, rows, cols)
}

// The formula with each reference into this workbook absolute.
export function absoluteReferences(formula: string): string {
	return render(formulaParts(formula), ref =>
		ref.external || ref.area === null || !relativeArea(ref.area)
			? undefined
			: { ...ref, area: { ...ref.area, startRowAbs: true, startColAbs: true, endRowAbs: true, endColAbs: true } }
	)
}

// Whether a defined name, read from A1, starts at a cell above the sheet's first row or left of its first column:
// relativeNameAt keeps such an offset as a row or column counted back from the grid's end (its far half).
export function readsBeforeFirstCell(formula: string): boolean {
	const before = (start: number, startAbs: boolean, end: number, endAbs: boolean, limit: number): boolean =>
		startAbs ? !endAbs && end >= limit / 2 : start >= limit / 2

	return formulaParts(formula).some(part => {
		if (typeof part === "string" || part.ref.external || part.ref.area === null) return false

		const area = part.ref.area

		return (
			(area.kind !== "cols" && before(area.startRow, area.startRowAbs, area.endRow, area.endRowAbs, MAX_ROWS)) ||
			(area.kind !== "rows" && before(area.startCol, area.startColAbs, area.endCol, area.endColAbs, MAX_COLUMNS))
		)
	})
}

// The formula with each reference that names no sheet given one, as Excel completes what is typed for a defined name.
// One after "!" stays: !A1 is a cell of the sheet the name is used on, #REF!A1 one of a deleted sheet.
export function qualifyReferences(formula: string, sheet: string): string {
	let text = ""

	for (const part of formulaParts(formula)) {
		if (typeof part === "string") {
			text += part

			continue
		}

		const { ref } = part
		const bare = !ref.external && ref.sheet === null && ref.area !== null && !text.endsWith("!")

		text += (bare ? sheetPrefix(sheet) : part.prefix) + part.areaText
	}

	return text
}

// Past this many names read through one another, a name is taken to read itself.
const NAME_DEPTH = 32
// The most text names spelled in place may add to one formula: a name read twice by each of a chain of names doubles
// with each, which no formula is given.
const NAME_TEXT_BUDGET = 1 << 18

// A formula at the cell `row`, `col` of sheet `own` with each defined name read against its cell (one holding a
// relative reference or a 3-D one, or reading one) spelled as what it reads there (relativeNameAt): the engine takes no
// such name.
// `definition` gives a name's formula (upper case) as the formula on sheet `sheet` (its own, or the one qualifying the
// name) finds it, undefined for none or one read as a name; `scope` the sheet a name's formula is written on (null: a
// workbook name's). Null when names read one another without end, or spell more text than NAME_TEXT_BUDGET.
export function positionedNames(
	formula: string,
	own: string,
	row: number,
	col: number,
	definition: (upper: string, sheet: string) => { readonly formula: string; readonly scope: string | null } | undefined,
	depth = 0,
	budget = { left: NAME_TEXT_BUDGET }
): string | null {
	if (depth > NAME_DEPTH) return null

	let circular = false
	const text = replaceNameWords(formula, true, (word, qualifier, called) => {
		const found = called ? undefined : definition(word.toUpperCase(), qualifier ?? own)

		if (found === undefined || circular) return undefined

		const read = positionedNames(relativeNameAt(found.formula, row, col), found.scope ?? own, row, col, definition, depth + 1, budget)

		if (read !== null) budget.left -= read.length

		if (read === null || budget.left < 0) {
			circular = true

			return undefined
		}

		const single = singleReference(read.trim())

		return single !== null && single.area !== null ? read.trim() : `(${read})`
	})

	return circular ? null : text
}

// What a file stores before a function's name (Excel reads the bare name of a newer function as unknown,
// #NAME?), as the function catalogue gives it. _xlfn.SINGLE is how a file stores the implicit intersection
// operator (@), which the catalogue does not list.
function prefixOf(name: string): string | null {
	const upper = name.toUpperCase()
	const prefix = upper === "SINGLE" ? "_xlfn." : functionPrefix(upper)

	return prefix === undefined || prefix === "" ? null : prefix
}

// A function name without the _xlfn./_xlws. prefixes files store for newer functions.
function bareFunctionName(name: string): string {
	return name.replace(/^(?:_xlfn\.|_xlws\.)+/i, "")
}

// Rewrites each word in a formula (outside strings, quoted sheet names and brackets), told whether it
// calls a function and where it stands.
function mapWords(formula: string, map: (word: string, called: boolean, at: number) => string): string {
	let text = ""
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) {
			const end = skipQuoted(formula, index, code)

			text += formula.slice(index, end)
			index = end
		} else if (code === BRACKET_OPEN) {
			const end = skipBracket(formula, index)

			text += formula.slice(index, end)
			index = end
		} else if (isWordChar(code)) {
			const end = readWord(formula, index)
			const word = formula.slice(index, end)

			text += map(word, formula.charCodeAt(end) === 40, index)
			index = end
		} else {
			text += formula[index] ?? ""
			index++
		}
	}

	return text
}

// Whether a formula calls a function the formula engine does not calculate (one the function catalogue does not
// mark "hyperformula" or "plugin", or no worksheet function at all: an add-in's, a LAMBDA's), or names one that
// `unknownName` (given the name in upper case) says the engine lacks. Such a formula keeps the result its file
// stored: under an error trap (IFERROR, ISERROR) the engine's #NAME? for the call would read as a value. An
// OpenDocument spreadsheet's (`openDocument`) also calculates the calls of its own grammar (OPENDOCUMENT_SPELLED).
export function engineLacks(
	formula: string,
	unknownName?: (name: string) => boolean,
	lambdas?: ReadonlySet<string>,
	openDocument = false
): boolean {
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) {
			index = skipQuoted(formula, index, code)
		} else if (code === BRACKET_OPEN) {
			index = skipBracket(formula, index)
		} else if (code === HASH) {
			index = skipError(formula, index)
		} else if (isWordChar(code)) {
			const end = readWord(formula, index)
			const next = formula.charCodeAt(end)

			if (next === 40) {
				const word = formula.slice(index, end)
				const bare = bareFunctionName(word).toUpperCase()
				const support =
					isParameter(word) ||
					ENGINE_SPELLED.has(bare) ||
					(openDocument && OPENDOCUMENT_SPELLED.has(bare)) ||
					lambdas?.has(word.toUpperCase()) === true ||
					TRIM_FUNCTION.test(bare)
						? "plugin"
						: functionSupport(bare)

				if (support !== "hyperformula" && support !== "plugin") return true
			} else if (unknownName !== undefined && next !== 33 && unknownName(formula.slice(index, end).toUpperCase())) {
				return true
			}

			index = end
		} else {
			index++
		}
	}

	return false
}

// Whether a formula calls a name `known` does not know: neither a function a file stores with a prefix (_xlfn.) nor a
// name its LET or LAMBDA binds.
export function callsUnknown(formula: string, known: (name: string) => boolean): boolean {
	let unknown = false

	mapWords(prefixParameters(formula), (word, called) => {
		if (called && !/^_xl/i.test(word) && !known(word)) unknown = true

		return word
	})

	return unknown
}

// The functions a formula calls, as written but for _xlfn./_xlws. (a LAMBDA parameter's call left out).
export function calledFunctions(formula: string): string[] {
	const out: string[] = []
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) {
			index = skipQuoted(formula, index, code)
		} else if (code === BRACKET_OPEN) {
			index = skipBracket(formula, index)
		} else if (code === HASH) {
			index = skipError(formula, index)
		} else if (isWordChar(code)) {
			const end = readWord(formula, index)
			const word = formula.slice(index, end)

			if (formula.charCodeAt(end) === 40 && !isParameter(word)) out.push(bareFunctionName(word))

			index = end
		} else {
			index++
		}
	}

	return out
}

// A whole argument of a function call: the function (upper-case, without _xlfn./_xlws.) and the argument's index. The
// call is "" for a span alone in parentheses, which reads as the reference it holds wherever it stands.
export interface CallArgument {
	readonly call: string
	readonly index: number
}

const ARGUMENT_OPEN = 1
const ARGUMENT_SEPARATOR = 2

// What a reference operator may follow or precede: an operator, a separator, an opening group or a closing one.
// After a reference and a space anything else is the intersection operator's other operand.
const BEFORE_OPERAND = new Set([40, 44, 59, 123, 43, 45, 42, 47, 94, 38, 61, 60, 62, 64])
const AFTER_OPERAND = new Set([41, 44, 59, 125, 43, 45, 42, 47, 94, 38, 61, 60, 62, 37])

// The positions of the parentheses (not a call's) holding a "," or ";" of their own: a union of references.
function unionGroups(formula: string): Set<number> {
	const unions = new Set<number>()
	// Open groups: a parenthesis by its position, -1 for a call or an array constant.
	const stack: number[] = []
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) index = skipQuoted(formula, index, code)
		else if (code === BRACKET_OPEN) index = skipBracket(formula, index)
		else if (code === HASH) index = skipError(formula, index)
		else if (isWordChar(code)) {
			const end = readWord(formula, index)

			if (formula.charCodeAt(end) === 40) {
				stack.push(-1)
				index = end + 1
			} else index = end
		} else {
			if (code === 40) stack.push(index)
			else if (code === 123) stack.push(-1)
			else if (code === 41 || code === 125) stack.pop()
			else if (code === 44 || code === 59) {
				const top = stack.at(-1)

				if (top !== undefined && top >= 0) unions.add(top)
			}

			index++
		}
	}

	return unions
}

// Where a span stands: the call it is a whole argument of; "operand" where it is an operand of a reference operator
// (range ":", intersection " ", union ","), so it names cells together with another reference; null for any other.
export type SpanContext = CallArgument | "operand" | null

// For each span (in order, not overlapping) where it stands. A whole argument has the call's "(" or a "," between its
// arguments before it, and a "," or the call's ")" after it, spaces aside.
export function spanCallArguments(formula: string, spans: readonly { readonly start: number; readonly end: number }[]): SpanContext[] {
	const out: SpanContext[] = []
	// Open groups: a call by its name, or null for parentheses and array constants; `open` the position of a
	// parenthesis' "(", -1 for the others.
	const stack: { name: string | null; index: number; open: number }[] = []
	let unions: Set<number> | null = null
	let last = 0
	let index = 0

	for (const span of spans) {
		while (index < span.start) {
			const code = formula.charCodeAt(index)

			if (code === QUOTE || code === APOSTROPHE) {
				index = skipQuoted(formula, index, code)
				last = 0
			} else if (code === BRACKET_OPEN) {
				index = skipBracket(formula, index)
				last = 0
			} else if (code === HASH) {
				index = skipError(formula, index)
				last = 0
			} else if (isWordChar(code)) {
				const end = readWord(formula, index)

				if (formula.charCodeAt(end) === 40) {
					stack.push({ name: bareFunctionName(formula.slice(index, end)).toUpperCase(), index: 0, open: -1 })
					index = end + 1
					last = ARGUMENT_OPEN
				} else {
					index = end
					last = 0
				}
			} else {
				if (code === 40 || code === 123) {
					stack.push({ name: null, index: 0, open: code === 40 ? index : -1 })
					last = ARGUMENT_OPEN
				} else if (code === 41 || code === 125) {
					stack.pop()
					last = 0
				} else if (code === 44 || code === 59) {
					const top = stack.at(-1)

					if (top !== undefined) top.index++

					last = ARGUMENT_SEPARATOR
				} else if (!isSpace(code)) last = 0

				index++
			}
		}

		const top = stack.at(-1)
		let before = span.start
		let after = span.end

		while (before > 0 && isSpace(formula.charCodeAt(before - 1))) before--
		while (after < formula.length && isSpace(formula.charCodeAt(after))) after++

		const previous = before > 0 ? formula.charCodeAt(before - 1) : -1
		const next = after < formula.length ? formula.charCodeAt(after) : -1
		let operand = previous === 58 || next === 58 || next === HASH

		// A space between the span and something that is no operator: the intersection operator.
		if (!operand && before < span.start && previous !== -1 && !BEFORE_OPERAND.has(previous)) operand = true
		if (!operand && after > span.end && next !== -1 && !AFTER_OPERAND.has(next)) operand = true

		// Inside parentheses holding a union, up to the nearest call.
		for (let level = stack.length - 1; !operand && level >= 0; level--) {
			const group = stack[level]

			if (group === undefined || group.name !== null) break
			if (group.open < 0) continue

			unions ??= unionGroups(formula)

			if (unions.has(group.open)) operand = true
		}

		let context: SpanContext = operand ? "operand" : null

		if (!operand && index === span.start && last !== 0 && top !== undefined) {
			if (top.name !== null && (next === 44 || next === 41)) context = { call: top.name, index: top.index }
			else if (top.name === null && last === ARGUMENT_OPEN && next === 41) context = { call: "", index: 0 }
		}

		out.push(context)

		index = Math.max(index, span.end)
		last = 0
	}

	return out
}

// For each span (in order, not overlapping) whether it stands within the arguments of an OpenDocument spreadsheet's
// MULTIPLE.OPERATIONS, which reads its arguments as references, never values, at any depth.
export function spansInOpenDocumentCalls(formula: string, spans: readonly { readonly start: number; readonly end: number }[]): boolean[] {
	const out: boolean[] = []
	// Open groups: whether each is such a call.
	const stack: boolean[] = []
	let open = 0
	let index = 0

	for (const span of spans) {
		while (index < span.start) {
			const code = formula.charCodeAt(index)

			if (code === QUOTE || code === APOSTROPHE) index = skipQuoted(formula, index, code)
			else if (code === BRACKET_OPEN) index = skipBracket(formula, index)
			else if (code === HASH) index = skipError(formula, index)
			else if (isWordChar(code)) {
				const end = readWord(formula, index)

				if (formula.charCodeAt(end) === 40) {
					const own = bareFunctionName(formula.slice(index, end)).toUpperCase() === "MULTIPLE.OPERATIONS"

					stack.push(own)

					if (own) open++

					index = end + 1
				} else index = end
			} else {
				if (code === 40 || code === 123) stack.push(false)
				else if (code === 41 || code === 125) {
					if (stack.pop() === true) open--
				}

				index++
			}
		}

		out.push(open > 0)
		index = Math.max(index, span.end)
	}

	return out
}

// A defined name's formula when it is one absolute cell of a sheet of this workbook ('Data'!$A$1, or the range
// 'Data'!$A$1:$A$1), as the engine reads it; null for anything else. Such a name stands for its cell wherever it is used.
export function absoluteCell(formula: string): string | null {
	const parts = formulaParts(formula.trim())
	const part = parts[0]

	if (parts.length !== 1 || part === undefined || typeof part === "string") return null

	const { ref } = part
	const area = ref.area

	if (ref.external || ref.sheet === null || ref.lastSheet !== null || area === null || area.kind !== "cell") return null

	// A range of one cell ($A$1:$A$1) is that cell.
	if (area.range && (area.startRow !== area.endRow || area.startCol !== area.endCol || !area.endRowAbs || !area.endColAbs)) return null

	return area.startRowAbs && area.startColAbs
		? engineFormula(`${part.prefix}${cellText(area.startRow, area.startCol, true, true)}`)
		: null
}

export interface FormulaInputs {
	// Its references into this workbook (sheet null: the formula's own; lastSheet set: a 3D span).
	readonly refs: readonly { readonly sheet: string | null; readonly lastSheet: string | null; readonly area: RefArea }[]
	// The words that may name defined names, upper case.
	readonly names: readonly string[]
	// The tables its structured references name, upper case ("" for the formula's own: [@Amount]).
	readonly tables: readonly string[]
	// It calls a volatile function that computes the references it reads (OFFSET, INDIRECT): what it reads is not
	// known. (NOW, TODAY and RAND read no cell.)
	readonly dynamic: boolean
}

// What a formula reads, without evaluating anything.
export function formulaInputs(formula: string): FormulaInputs {
	const refs: { sheet: string | null; lastSheet: string | null; area: RefArea }[] = []
	const names: string[] = []
	const tables: string[] = []
	let dynamic = false

	for (const part of formulaParts(formula)) {
		if (typeof part !== "string") {
			if (!part.ref.external && part.ref.area !== null)
				refs.push({ sheet: part.ref.sheet, lastSheet: part.ref.lastSheet, area: part.ref.area })

			continue
		}

		let index = 0
		let word = ""

		while (index < part.length) {
			const code = part.charCodeAt(index)

			if (code === QUOTE || code === APOSTROPHE) {
				index = skipQuoted(part, index, code)
				word = ""
			} else if (code === BRACKET_OPEN) {
				tables.push(word.toUpperCase())
				index = skipBracket(part, index)
				word = ""
			} else if (code === HASH) {
				index = skipError(part, index)
				word = ""
			} else if (isWordChar(code)) {
				const end = readWord(part, index)
				const next = part.charCodeAt(end)

				word = part.slice(index, end)

				if (next === 40) {
					const name = bareFunctionName(word).toUpperCase()

					if (
						functionVolatility(name) === "always" &&
						sheetFunction(name)?.args.some(arg => arg.id === "reference" || arg.id === "ref_text") === true
					)
						dynamic = true
				} else if (next !== 33 && next !== BRACKET_OPEN && /^[A-Za-z_\\\u0080-\uffff]/.test(word)) {
					names.push(word.toUpperCase())
				}

				index = end
			} else {
				index++
				word = ""
			}
		}
	}

	return { refs, names, tables, dynamic }
}

const PARAMETER = "_xlpm."
// What a file stores before an optional LAMBDA parameter's name where it is declared ([y]); its uses are _xlpm.y ([MS-XLSX]
// 2.2.2 lambda-parameter-name).
const OPTIONAL_PARAMETER = "_xlop."
const SCOPES = /\b(?:LET|LAMBDA)\(/i

// Calls a file stores that are no worksheet function of the catalogue's, and the engine-only functions they reach it
// as: the spill range reference A1# (_xlfn.ANCHORARRAY(A1)) and the implicit intersection operator @ (_xlfn.SINGLE).
const ENGINE_SPELLED: ReadonlyMap<string, string> = new Map([
	["ANCHORARRAY", ANCHOR_FUNCTION],
	["SINGLE", INTERSECT_FUNCTION]
])

// Calls an OpenDocument spreadsheet's formulas hold that Excel has no function for, by the names LibreOffice writes them
// under, and the engine-only functions they reach it as: what-if analysis's multiple operations (OpenFormula
// MULTIPLE.OPERATIONS) and LibreOffice's own functions (ORG.OPENOFFICE.EASTERSUNDAY is an older spelling of
// EASTERSUNDAY). A SpreadsheetML workbook's call of one is no function (engineLacks).
const OPENDOCUMENT_SPELLED: ReadonlyMap<string, string> = new Map([
	["MULTIPLE.OPERATIONS", MULTIPLE_OPERATIONS_FUNCTION],
	["EASTERSUNDAY", EASTER_SUNDAY_FUNCTION],
	["ORG.OPENOFFICE.EASTERSUNDAY", EASTER_SUNDAY_FUNCTION],
	["ORG.OPENOFFICE.DAYSINMONTH", DAYS_IN_MONTH_FUNCTION],
	["ORG.OPENOFFICE.DAYSINYEAR", DAYS_IN_YEAR_FUNCTION],
	["ORG.OPENOFFICE.WEEKSINYEAR", WEEKS_IN_YEAR_FUNCTION],
	["ORG.OPENOFFICE.ISLEAPYEAR", IS_LEAP_YEAR_FUNCTION],
	["ORG.OPENOFFICE.WEEKS", WEEKS_FUNCTION],
	["ORG.OPENOFFICE.MONTHS", MONTHS_FUNCTION],
	["ORG.OPENOFFICE.YEARS", YEARS_FUNCTION],
	["ORG.OPENOFFICE.ROT13", ROT13_FUNCTION],
	["ORG.OPENOFFICE.STYLE", STYLE_FUNCTION]
])

// Whether a function is one of an OpenDocument spreadsheet's own (OPENDOCUMENT_SPELLED), which only the engine
// calculates, and in such a workbook alone.
export function isOpenDocumentCall(name: string): boolean {
	return OPENDOCUMENT_SPELLED.has(name.toUpperCase())
}

// The engine-only function a stored call reaches the engine as (ANCHORARRAY, SINGLE), upper case; undefined for others.
export function engineSpelledName(name: string): string | undefined {
	return ENGINE_SPELLED.get(name.toUpperCase())
}

// Whether a word is a LET or LAMBDA name as a file stores it (_xlpm.x).
function isParameter(word: string): boolean {
	return word.length > PARAMETER.length && word.slice(0, PARAMETER.length).toLowerCase() === PARAMETER
}

// A LET or LAMBDA name as written in a formula (x), the file's _xlpm. prefix left out.
export function withoutPrefix(name: string): string {
	return name.length > PARAMETER.length && name.slice(0, PARAMETER.length).toLowerCase() === PARAMETER
		? name.slice(PARAMETER.length)
		: name
}

function nextCode(text: string, from: number): number {
	let index = from

	while (isSpace(text.charCodeAt(index))) index++

	return text.charCodeAt(index)
}

// The name of an optional LAMBDA parameter as a file declares it (y of _xlop.y), or null for any other word.
export function optionalParameter(word: string): string | null {
	return word.length > OPTIONAL_PARAMETER.length && word.slice(0, OPTIONAL_PARAMETER.length).toLowerCase() === OPTIONAL_PARAMETER
		? word.slice(OPTIONAL_PARAMETER.length)
		: null
}

// Whether a reference may go on past the ":" after `end` (spaces aside) to the word there; its start, -1 for none.
function afterColon(text: string, end: number): number {
	let index = end

	while (isSpace(text.charCodeAt(index))) index++

	if (text.charCodeAt(index) !== 58) return -1

	index++

	while (isSpace(text.charCodeAt(index))) index++

	return index
}

// Whether the word at `start` reads as a whole column (A of A:A); `bare`: without its _xlpm. prefix.
function columnAt(text: string, start: number, bare = false): boolean {
	const end = readWord(text, start)
	const word = text.slice(start, end)

	return end > start && point(bare ? withoutPrefix(word) : word)?.kind === "cols" && endsReference(text, end)
}

// Whether the word before the ":" before `index` (spaces aside) reads as a whole column.
function columnBefore(text: string, index: number, bare = false): boolean {
	let end = index - 1

	while (isSpace(text.charCodeAt(end))) end--

	end--

	while (isSpace(text.charCodeAt(end))) end--

	let start = end + 1

	while (start > 0 && isWordChar(text.charCodeAt(start - 1))) start--

	return columnAt(text, start, bare)
}

// Whether the word from `start` to `end` is an end of a range of two whole columns (A:A), as columnAt reads them.
function columnEnd(text: string, start: number, end: number, bare = false): boolean {
	if (!columnAt(text, start, bare)) return false

	const past = afterColon(text, end)

	return (past >= 0 && columnAt(text, past, bare)) || (significant(text, start - 1, true) === 58 && columnBefore(text, start, bare))
}

interface Scope {
	binds: "LET" | "LAMBDA" | null
	argument: number
	// Whether a word here would be a whole argument so far.
	fresh: boolean
	// The names in scope, each with whether it holds a LAMBDA (and may be called).
	names: Map<string, boolean>
	// A LET name whose value is being read: in scope once the value ends.
	pending: string | null
	callable: boolean
}

// The names LET and LAMBDA bind, where declared and where used within their call, with the prefix a file
// stores them with (Excel reads the bare name as a defined name). A name already prefixed stays as it is.
// A word before "(" is a function, unless the name is bound and names no function. One beside ":" is a name in scope as
// any other (first:last), but where both ends read as whole columns (A:A), it reads as a cell, or it is an unquoted 3-D
// reference's first sheet (Jan:Mar!A1). A LAMBDA's [y] declares y as optional: _xlop.y.
export function prefixParameters(formula: string): string {
	if (!SCOPES.test(formula)) return formula

	// One scope per open parenthesis or array constant.
	const frames: Scope[] = []
	const lookup = (name: string): boolean | undefined => {
		for (let depth = frames.length - 1; depth >= 0; depth--) {
			const callable = frames[depth]?.names.get(name)

			if (callable !== undefined) return callable
		}

		return undefined
	}
	let binds: "LET" | "LAMBDA" | null = null
	let text = ""
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)
		const frame = frames.at(-1)

		if (code === QUOTE || code === APOSTROPHE || code === BRACKET_OPEN) {
			const end = code === BRACKET_OPEN ? skipBracket(formula, index) : skipQuoted(formula, index, code)
			const optional =
				code === BRACKET_OPEN && frame?.binds === "LAMBDA" && frame.fresh && nextCode(formula, end) === 44
					? formula.slice(index + 1, end - 1).trim()
					: ""

			// A structured reference ([Amount]) is an argument LAMBDA takes last alone.
			if (PLAIN_NAME.test(optional)) {
				frame?.names.set(optional.toLowerCase(), false)
				text += `${OPTIONAL_PARAMETER}${optional}`
			} else text += formula.slice(index, end)

			index = end

			if (frame !== undefined) frame.fresh = false

			continue
		}

		if (isWordChar(code)) {
			const end = readWord(formula, index)
			const word = formula.slice(index, end)
			const name = withoutPrefix(word)
			const key = name.toLowerCase()
			const after = formula.charCodeAt(end)
			const before = formula.charCodeAt(index - 1)
			const called = after === 40
			const reference =
				after === 33 ||
				before === 33 ||
				(after === 58 && (formula.charCodeAt(readWord(formula, end + 1)) === 33 || point(word)?.kind === "cell")) ||
				(before === 58 && point(word)?.kind === "cell") ||
				columnEnd(formula, index, end)
			const bare = bareFunctionName(name).toUpperCase()
			let bound = false

			binds = called && (bare === "LET" || bare === "LAMBDA") ? bare : null

			if (frame !== undefined && !reference) {
				const ends = nextCode(formula, end)

				// The first word of a LET value: a LAMBDA, or a name holding one, makes the name callable.
				if (frame.pending !== null && frame.fresh) {
					frame.callable = binds === "LAMBDA" || (lookup(key) === true && (ends === 44 || ends === 41))
				}

				// A whole argument in a name's place: every one but LAMBDA's last, every other one of LET's.
				if (
					frame.binds !== null &&
					frame.fresh &&
					!called &&
					ends === 44 &&
					(frame.binds === "LAMBDA" || frame.argument % 2 === 0)
				) {
					const optional = frame.binds === "LAMBDA" ? optionalParameter(word) : null

					if (frame.binds === "LAMBDA") frame.names.set(optional?.toLowerCase() ?? key, false)
					else frame.pending = key

					bound = optional === null
				} else {
					const callable = lookup(key)

					// Called, a name in scope is one holding a LAMBDA, or a name whose value cannot be known before it
					// calculates (a LAMBDA's parameter given a LAMBDA) unless it names a function.
					bound = called
						? callable === true || (callable === false && functionPrefix(bare) === undefined)
						: callable !== undefined
				}
			}

			text += bound ? `${PARAMETER}${name}` : word
			index = end

			if (frame !== undefined) frame.fresh = false

			continue
		}

		if (code === 40 || code === 123) {
			frames.push({ binds: code === 40 ? binds : null, argument: 0, fresh: true, names: new Map(), pending: null, callable: false })
		} else if (code === 41 || code === 125) {
			frames.pop()
		} else if (code === 44 && frame !== undefined) {
			// A LET value ends: its name is in scope from the next argument on.
			if (frame.pending !== null && frame.argument % 2 === 1) {
				frame.names.set(frame.pending, frame.callable)
				frame.pending = null
			}

			frame.argument++
			frame.fresh = true
		} else if (!isSpace(code) && frame !== undefined) {
			frame.fresh = false
		}

		binds = null
		text += formula[index] ?? ""
		index++
	}

	return text
}

// A typed formula as a file stores it: newer functions with the prefix Excel requires, the names LET and LAMBDA bind
// with theirs, and trim references as Excel's _xlfn._TRO_ calls.
export function storedFormula(formula: string): string {
	const trims = formula.includes(".:") || formula.includes(":.") ? storedTrimReferences(formula) : formula
	// Spill references first, so an operand of "@" takes its "#" (@A1# is _xlfn.SINGLE(_xlfn.ANCHORARRAY(A1))).
	const spills = trims.includes("#") ? storedSpillReferences(trims) : trims
	const operators = spills.includes("@") ? storedIntersections(spills) : spills

	// After the LET and LAMBDA names are marked: a bound name in a helper's argument is no function's.
	const bound = prefixParameters(operators)

	return mapWords(HELPER_CALL.test(bound) || LET_CALL.test(bound) ? storedEta(bound) : bound, (name, called) => {
		if (!called || name.startsWith("_")) return name

		const prefix = prefixOf(name)

		return prefix === null ? name : `${prefix}${name.toUpperCase()}`
	})
}

// A stored formula as the user reads and edits it: known prefixes left out (storedFormula puts them back).
// A prefix on a function it does not know stays, so nothing is lost by editing, as do those of two LET names that would
// read as whole columns (_xlpm.s:_xlpm.e), and of one that would read as a 3-D reference's first sheet
// (_xlpm.start:Data!A9).
export function shownFormula(formula: string): string {
	if (!formula.includes("_xl")) return formula

	// One pass each: what neither can spell as "@" or "#" is left as a call (SINGLE(A1+B1), _xlfn.ANCHORARRAY(A1:B2)).
	const operators = /_xlfn\.SINGLE\(/i.test(formula) ? shownIntersections(formula) : formula
	const spills = /_xlfn\.ANCHORARRAY\(/i.test(operators) ? shownSpillReferences(operators) : operators
	const trims = /_xlfn\._TRO_/i.test(spills) ? shownTrimReferences(spills) : spills

	return mapWords(trims, (name, called, at) => {
		if (!called && name.length > ETA_PREFIX.length && name.slice(0, ETA_PREFIX.length).toLowerCase() === ETA_PREFIX)
			return name.slice(ETA_PREFIX.length)

		const unbound = withoutPrefix(name)
		const optional = called ? null : optionalParameter(unbound)

		if (optional !== null) return `[${optional}]`
		if (unbound !== name && !called) {
			const end = at + name.length

			return joinsSheets(trims, end) || columnEnd(trims, at, end, true) ? name : unbound
		}
		if (unbound !== name || !called) return unbound

		const bare = bareFunctionName(name)
		const prefix = prefixOf(bare)

		return prefix !== null && name.toLowerCase() === `${prefix}${bare}`.toLowerCase() ? bare : name
	})
}

// Trim references (support.microsoft.com "TRIMRANGE function": A1.:.E10 trims both ends, A1:.E10 the trailing empty
// rows and columns, A1.:E10 the leading). A file Excel wrote holds them as _xlfn._TRO_ALL(A1:E10), _TRO_TRAILING and
// _TRO_LEADING: typed ones are stored so (storedFormula), shown as operators again (shownFormula), and read by the
// engine as TRIMRANGE with its codes (1 leading, 2 trailing, 3 both).
const TRIM_KINDS = { ALL: 3, TRAILING: 2, LEADING: 1 } as const
const TRIM_CALL = /_xlfn\._TRO_(ALL|TRAILING|LEADING)\(/gi
const TRIM_FUNCTION = /^_TRO_(?:ALL|TRAILING|LEADING)$/
// A reference's end beside a trim operator: a cell, a column or a row, with a sheet before the first. One after a
// 3-D span's ":" (Sheet1:Sheet2!A1:.A9) or before a spill's "#" is left as typed (unstoredTrimReference).
const TRIM_END = String.raw`\$?[A-Za-z]{1,3}\$?\d+|\$?[A-Za-z]{1,3}|\$?\d+`
// A sheet's prefix as the grammar has it (sheetPrefix).
const TRIM_SHEET = String.raw`'(?:[^']|'')+'!|[\p{L}_][\p{L}\p{N}_.]*!`
const TRIM_OPERATOR = new RegExp(
	String.raw`(^|[^\p{L}\p{N}\p{M}_.$!:'\]])((?:${TRIM_SHEET})?(?:${TRIM_END}))(\.?):(\.?)(${TRIM_END})(?![\p{L}\p{N}\p{M}_.(!#])`,
	"gu"
)

// A stored trim call whose argument is a reference alone, shown as its operator: neither beside a range's ":", which
// would join the reference to another, nor before "#". A letter past ASCII may stand before the call: the text a sheet's
// name was once cut by (Ü_xlfn._TRO_TRAILING(bersicht!A1:A9)) is shown as it was typed.
const TRIM_STORED = new RegExp(
	String.raw`(^|[^\w.:$!'\]])_xlfn\._TRO_(ALL|TRAILING|LEADING)\(((?:${TRIM_SHEET})?(?:${TRIM_END})):(${TRIM_END})\)(?!\s*[:#])`,
	"giu"
)

// Typed trim references as a file stores them (_xlfn._TRO_ALL(A1:E10)).
function storedTrimReferences(formula: string): string {
	return outsideStrings(formula, text =>
		text.replace(TRIM_OPERATOR, (whole: string, before: string, first: string, leading: string, trailing: string, second: string) => {
			if (leading === "" && trailing === "") return whole

			const kind = leading === "" ? "TRAILING" : trailing === "" ? "LEADING" : "ALL"

			return `${before}_xlfn._TRO_${kind}(${first}:${second})`
		})
	)
}

// Stored trim calls of a reference alone as the operators typed (A1.:.E10).
function shownTrimReferences(formula: string): string {
	return outsideStrings(formula, text =>
		text.replace(TRIM_STORED, (_whole: string, before: string, kind: string, first: string, second: string) => {
			const upper = kind.toUpperCase()

			return `${before}${first}${upper === "TRAILING" ? "" : "."}:${upper === "LEADING" ? "" : "."}${second}`
		})
	)
}

// Each run of `formula` outside its strings, rewritten by `map`.
function outsideStrings(formula: string, map: (text: string) => string): string {
	let text = ""
	let from = 0
	let index = 0

	while (index < formula.length) {
		if (formula.charCodeAt(index) === QUOTE) {
			const end = skipQuoted(formula, index, QUOTE)

			text += map(formula.slice(from, index)) + formula.slice(index, end)
			index = end
			from = end
		} else index++
	}

	return text + map(formula.slice(from))
}

// Whether a formula holds a trim operator (A1:.A9, A1.:A9, A1.:.A9, A1:.INDEX(B:B,3)): a "." beside a ":" outside
// strings, quoted sheet names and structured references.
export function holdsTrimReference(formula: string): boolean {
	if (!formula.includes(".:") && !formula.includes(":.")) return false

	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) index = skipQuoted(formula, index, code)
		else if (code === BRACKET_OPEN) index = skipBracket(formula, index)
		else {
			// ":" with "." after it, or before it unless it joins two sheet names (Jan.:Mar!A1).
			if (
				code === 58 &&
				(formula.charCodeAt(index + 1) === 46 || (formula.charCodeAt(index - 1) === 46 && !joinsSheets(formula, index)))
			)
				return true

			index++
		}
	}

	return false
}

const NAME_CHAR = /[\p{L}\p{N}_.]/u
const SHEET_AFTER = /[\p{L}_][\p{L}\p{N}_.]*(?=!)/uy

// Whether a ":" at `colon` spans a 3-D reference's sheets, as the reference grammar reads it: an unquoted sheet name
// before it and one followed by "!" after it.
function joinsSheets(formula: string, colon: number): boolean {
	if (formula.charCodeAt(colon) !== 58) return false

	let start = colon

	while (start > 0 && NAME_CHAR.test(formula.charAt(start - 1))) start--

	SHEET_AFTER.lastIndex = colon + 1

	const last = SHEET_AFTER.exec(formula)

	return last !== null && PLAIN_NAME.test(formula.slice(start, colon))
}

// Whether a typed formula holds a trim operator storedFormula leaves as typed, which no file grammar holds: one whose
// operand is no plain reference (A1:.INDEX(B:B,3)), or beside another reference operator (Sheet1:Sheet2!A1:.A9, A1:.B2#).
export function unstoredTrimReference(formula: string): boolean {
	return holdsTrimReference(formula) && holdsTrimReference(storedTrimReferences(formula))
}

// Stored trim references as the engine reads them: TRIMRANGE.
function engineTrimReferences(formula: string): string {
	let text = ""
	let index = 0

	for (const match of formula.matchAll(TRIM_CALL)) {
		const at = match.index

		if (at < index) continue

		const open = at + match[0].length - 1
		const args = callArguments(formula, open)

		if (args === null || args.args.length !== 1) continue

		const code = String(TRIM_KINDS[(match[1] ?? "").toUpperCase() as keyof typeof TRIM_KINDS])

		text += `${formula.slice(index, at)}_xlfn.TRIMRANGE(${engineTrimReferences(args.args[0] ?? "")},${code},${code})`
		index = args.end
	}

	return text + formula.slice(index)
}

const REGEX_CALL = /(?<![\w.])(?:_xlfn\.)?REGEX(?:TEST|EXTRACT|REPLACE)\(/gi

// The patterns a formula's REGEXTEST, REGEXEXTRACT and REGEXREPLACE calls give as text written in the formula (their
// second argument a string alone), unquoted.
export function regexPatterns(formula: string): string[] {
	const patterns: string[] = []

	for (const match of formula.matchAll(REGEX_CALL)) {
		if (insideString(formula, match.index)) continue

		const args = callArguments(formula, match.index + match[0].length - 1)
		const pattern = args?.args[1]?.trim() ?? ""

		if (pattern.length >= 2 && pattern.startsWith('"') && skipQuoted(pattern, 0, QUOTE) === pattern.length)
			patterns.push(pattern.slice(1, -1).replaceAll('""', '"'))
	}

	return patterns
}

// Whether a position of a formula is inside a string.
function insideString(formula: string, at: number): boolean {
	let index = 0

	while (index < at) {
		if (formula.charCodeAt(index) === QUOTE) {
			const end = skipQuoted(formula, index, QUOTE)

			if (end > at) return true

			index = end
		} else index++
	}

	return false
}

// The functions that may give a multi-cell range or an array, which Excel shows with @ in a formula written before
// dynamic arrays (support.microsoft.com "Excel functions that return ranges or arrays": CELL, COLUMN, FILTERXML,
// FORMULATEXT, FREQUENCY, GROWTH, HYPERLINK, INDEX, INDIRECT, ISFORMULA, LINEST, LOGEST, MINVERSE, MMULT, MODE.MULT,
// MUNIT, OFFSET, ROW, TRANSPOSE, TREND and every user-defined function). INDEX, OFFSET and INDIRECT give a reference
// whatever their arguments ("Implicit intersection operator: @" shows =@INDEX(A1:A10,B1)); the others give an array
// from a range they are given, so they take @ when a reference to more than one cell is among their arguments (ROW(A1)
// gives one value, ROW(A1:A3) three).
const RANGE_CALLS = new Set(["INDEX", "OFFSET", "INDIRECT"])
const ARRAY_CALLS = new Set([
	"CELL",
	"COLUMN",
	"FILTERXML",
	"FORMULATEXT",
	"FREQUENCY",
	"GROWTH",
	"HYPERLINK",
	"ISFORMULA",
	"LINEST",
	"LOGEST",
	"MINVERSE",
	"MMULT",
	"MODE.MULT",
	"MUNIT",
	"ROW",
	"TRANSPOSE",
	"TREND"
])

// Whether a reference names more than one cell.
export function manyCells(ref: FormulaRef): boolean {
	const area = ref.area

	return area !== null && (area.kind !== "cell" || (area.range && (area.startRow !== area.endRow || area.startCol !== area.endCol)))
}

// A stored formula without dynamic-array metadata (Excel calculates it as it did before dynamic arrays) with the @
// Excel shows where it reads one value from a range (support.microsoft.com "Implicit intersection operator: @"):
// before a range or a call that may give one (RANGE_CALLS, or a function `known` does not know) that is the whole
// result, or in an argument that takes one value (`oneValue`), alone or in an operation (=@A1:A9*2, =LEN(@A1:A9)).
// A range a function reads whole (SUM) is left as it is, as is anything inside an argument not known to take one
// value and anything at any depth inside one calculated as an array (`array`: SUMPRODUCT's). Shown as typed again, the
// formula means what it did. A defined name `named` knows as such a range (told the sheet qualifying it, null for none)
// takes its @ as the range does.
export function legacyIntersections(
	formula: string,
	oneValue: (name: string, index: number) => boolean,
	known: (name: string) => boolean,
	named?: (name: string, sheet: string | null) => boolean,
	array: (name: string, index: number) => boolean = () => false
): string {
	if (named === undefined && !formula.includes(":") && !formula.includes("(")) return formula

	// One frame per open parenthesis: whether its current argument takes one value, whether the call stands inside an
	// argument calculated as an array, and the call it belongs to; for a call of ARRAY_CALLS read for one value, where its name is in `text` (its @ goes there once a reference to more
	// than one cell is among its arguments: `ranged`).
	interface Frame {
		one: boolean
		whole: boolean
		call: string | null
		argument: number
		at: number
		ranged: boolean
	}

	const frames: Frame[] = [{ one: true, whole: false, call: null, argument: 0, at: -1, ranged: false }]
	let text = ""
	let call: string | null = null
	// Where the last call's name was written, and whether it is one of ARRAY_CALLS read for one value.
	let callAt = -1
	const parts = formulaParts(formula)
	// Whether the word ending at `end` of `part` names a range: not a call, a table or a range's end (Price:A9).
	const ranges = (part: string, start: number, end: number, sheet: string | null): boolean => {
		const next = part.charCodeAt(end)

		return (
			end > start &&
			next !== 40 &&
			next !== BRACKET_OPEN &&
			next !== 58 &&
			part.charCodeAt(start - 1) !== 58 &&
			named?.(part.slice(start, end), sheet) === true
		)
	}

	for (const [at, part] of parts.entries()) {
		const frame = frames.at(-1) ?? { one: false, whole: false, call: null, argument: 0, at: -1, ranged: false }
		const before = parts[at - 1]

		if (typeof part !== "string") {
			const after = parts[at + 1]
			const many =
				!part.ref.external &&
				(part.ref.area === null
					? typeof after === "string" && part.ref.lastSheet === null && ranges(after, 0, readWord(after, 0), part.ref.sheet)
					: manyCells(part.ref))

			if (many) for (const open of frames) open.ranged = true

			text += `${frame.one && many ? "@" : ""}${part.prefix}${part.areaText}`
			call = null

			continue
		}

		let index = 0

		while (index < part.length) {
			const code = part.charCodeAt(index)
			const top = frames.at(-1) ?? { one: false, whole: false, call: null, argument: 0, at: -1, ranged: false }

			// A string, a quoted name or a structured reference's brackets (T[[#This Row],[x]]): whole, its commas no
			// argument's.
			if (code === QUOTE || code === APOSTROPHE || code === BRACKET_OPEN) {
				const end = code === BRACKET_OPEN ? skipBracket(part, index) : skipQuoted(part, index, code)

				text += part.slice(index, end)
				index = end
				call = null

				continue
			}

			if (isWordChar(code)) {
				const end = readWord(part, index)
				const word = part.slice(index, end)

				call = null

				if (part.charCodeAt(end) === 40) {
					const name = bareFunctionName(word).toUpperCase()

					call = name
					callAt = top.one && ARRAY_CALLS.has(name) ? text.length : -1
					text += top.one && (RANGE_CALLS.has(name) || !known(word)) ? `@${word}` : word
				} else if ((index > 0 || before === undefined || typeof before === "string") && ranges(part, index, end, null)) {
					for (const open of frames) open.ranged = true

					text += top.one ? `@${word}` : word
				} else text += word

				index = end

				continue
			}

			if (code === 40) {
				const whole = top.whole || (top.call !== null && array(top.call, top.argument))

				frames.push({
					one: call === null ? top.one : !whole && oneValue(call, 0),
					whole,
					call,
					argument: 0,
					at: call === null ? -1 : callAt,
					ranged: false
				})
			} else if (code === 123) frames.push({ one: false, whole: false, call: null, argument: 0, at: -1, ranged: false })
			else if ((code === 41 || code === 125) && frames.length > 1) {
				frames.pop()

				if (top.at >= 0 && top.ranged) text = `${text.slice(0, top.at)}@${text.slice(top.at)}`
			} else if (code === 44 && top.call !== null) {
				top.argument++
				top.one = !top.whole && oneValue(top.call, top.argument)
			}

			call = null
			text += part[index] ?? ""
			index++
		}
	}

	return text
}

// Past a quoted run ("…" or '…', the quote doubled inside), or -1 when it never closes.
function closedQuote(text: string, start: number, quote: number): number {
	let index = start + 1

	while (index < text.length) {
		if (text.charCodeAt(index) === quote) {
			if (text.charCodeAt(index + 1) !== quote) return index + 1

			index++
		}

		index++
	}

	return -1
}

// Past a bracketed run (a structured reference, an external workbook's number), nested brackets included
// ("'" escaping the next character), or -1 when it never closes.
function closedBracket(text: string, start: number): number {
	let depth = 0
	let index = start

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if (code === APOSTROPHE) {
			index += 2

			continue
		}

		if (code === BRACKET_OPEN) depth++
		else if (code === BRACKET_CLOSE && --depth === 0) return index + 1

		index++
	}

	return -1
}

// Past one operand that names something: a number, name, function name or reference, with what may
// prefix it (an external workbook, a sheet, quoted or not) and follow it (a structured reference); -1 when
// it does not read as one.
function nameEnd(text: string, start: number): number {
	let index = start

	if (text.charCodeAt(index) === BRACKET_OPEN) {
		index = closedBracket(text, index)

		if (index < 0) return -1
	}

	if (text.charCodeAt(index) === APOSTROPHE) {
		index = closedQuote(text, index, APOSTROPHE)

		// A quoted name is a sheet's: a reference follows.
		if (index < 0 || text.charCodeAt(index) !== 33) return -1
	} else {
		index = readWord(text, index)
	}

	if (text.charCodeAt(index) === 33) {
		index++

		if (text.charCodeAt(index) === HASH) {
			index = skipError(text, index)
		} else if (isWordChar(text.charCodeAt(index))) {
			index = readWord(text, index)
		} else {
			return -1
		}
	}

	while (text.charCodeAt(index) === BRACKET_OPEN) {
		index = closedBracket(text, index)

		if (index < 0) return -1
	}

	return index > start ? index : -1
}

// What may begin a reference right after a space, which between two operands intersects them, or after "@": a lost
// one (#REF!) and one of its own "@" too.
function startsOperand(text: string, index: number): boolean {
	const code = text.charCodeAt(index)

	return isWordChar(code) || code === APOSTROPHE || code === BRACKET_OPEN || code === 40 || code === 64 || startsError(text, index)
}

// Past an error an operand starts with: a reference into a deleted sheet (#REF!A1) goes on past it.
function errorEnd(text: string, start: number): number {
	const end = skipError(text, start)

	return text.charCodeAt(end - 1) === 33 && isWordChar(text.charCodeAt(end)) ? readWord(text, end) : end
}

// What a word an operand starts with may be: a number, which between ":" is a row's (3:3), or a truth value, neither a
// reference on its own; else a name or a reference.
type OperandKind = "number" | "value" | "reference"

function wordKind(word: string): OperandKind {
	const sheet = word.lastIndexOf("!") + 1

	// Beside a trim operator's "." too (1.:.3).
	if (point(word.slice(sheet).replace(/^\.|\.$/g, ""))?.kind === "rows") return "number"

	return sheet === 0 && (/^(?:TRUE|FALSE)$/i.test(word) || /^[$.]?\d/.test(word)) ? "value" : "reference"
}

const ARRAY_NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y

// Past an array constant ({1,2;"a",TRUE}), or -1 when it is not one: it holds constants only (numbers,
// a minus sign before one, strings, TRUE and FALSE, error values), between "," and ";".
function arrayEnd(text: string, start: number): number {
	let index = start + 1

	for (;;) {
		while (isSpace(text.charCodeAt(index))) index++

		if (text.charCodeAt(index) === 45) index++

		const code = text.charCodeAt(index)

		ARRAY_NUMBER.lastIndex = index

		if (code === QUOTE) {
			index = closedQuote(text, index, QUOTE)
		} else if (code === HASH) {
			const end = skipError(text, index)

			index = end === index + 1 ? -1 : end
		} else if (ARRAY_NUMBER.test(text)) {
			index = ARRAY_NUMBER.lastIndex
		} else {
			const end = readWord(text, index)
			const word = text.slice(index, end).toUpperCase()

			index = word === "TRUE" || word === "FALSE" ? end : -1
		}

		if (index < 0) return -1

		while (isSpace(text.charCodeAt(index))) index++

		const separator = text.charCodeAt(index++)

		if (separator === 125) return index
		if (separator !== 44 && separator !== 59) return -1
	}
}

// Whether a typed formula (without its "=") reads as one, as Excel's grammar has it: strings, quoted sheet
// names and brackets closed, parentheses paired, an operand on either side of every operator, array
// constants of constants only, a space between two references alone, "#" and "@" only where a file has a spelling for them
// (ANCHORARRAY, SINGLE), and ";" only between an array's rows (an argument separator elsewhere, as some locales type it, is
// not Excel's). Anything past the grammar (an unknown name, a wrong argument count) is a result for the formula to show,
// not a reason to refuse it.
export function wellFormedFormula(formula: string): boolean {
	// Each open parenthesis: a call's, whose arguments may be left empty, or a group's.
	const frames: {
		readonly kind: "call" | "group"
		readonly start: number
		readonly left: OperandKind | null
		readonly meets: boolean
	}[] = []
	// Whether an operand comes next, rather than an operator; and whether, right after a call's "(" or
	// ",", nothing may come instead (an argument left empty).
	let operand = true
	let empty = false
	let index = 0
	// The last operand read, a range as one: what it is, and where it starts.
	let last = "value" as OperandKind
	let start = 0
	// The first end of the range whose ":" was read; whether the operand coming is an intersection's second. Both only
	// until it is read.
	let left: OperandKind | null = null
	let meets = false

	const begins = (at: number): void => {
		if (left === null) start = at
	}
	const opens = (kind: "call" | "group"): void => {
		frames.push({ kind, start, left, meets })
		left = null
		meets = false
	}
	// An operand ends at `end`. False where a range has it that is of no references or rows (A1:5), or it meets another
	// and is no reference: a number may still be a row's (3:3).
	const ends = (kind: OperandKind, end: number): boolean => {
		// A row's number with its ":" to come, first or after a reference's ":" (A1:B2:3:4): a range of its own.
		const row = kind === "number" && (left === null || left === "reference") && nextCode(formula, end) === 58

		if (left !== null && !row && (kind === "value" || left !== kind)) return false

		last = left === null || row ? kind : "reference"
		left = null
		operand = false

		if (meets && last !== "reference") return row

		meets = false

		return true
	}

	while (index < formula.length) {
		const code = formula.charCodeAt(index)
		const frame = frames.at(-1)

		if (isSpace(code)) {
			while (isSpace(formula.charCodeAt(index))) index++

			// Between two references, a space is the intersection operator.
			if (!operand && startsOperand(formula, index)) {
				if (last !== "reference") return false

				operand = true
				meets = true
			}

			continue
		}

		const allowsEmpty = empty

		empty = false

		if (code === QUOTE || code === 123) {
			const end = code === QUOTE ? closedQuote(formula, index, QUOTE) : arrayEnd(formula, index)

			if (!operand || end < 0) return false

			begins(index)
			index = end

			if (!ends("value", index)) return false

			continue
		}

		if (isWordChar(code) || code === APOSTROPHE || code === BRACKET_OPEN) {
			let end = operand ? nameEnd(formula, index) : -1

			// A 3-D reference's first sheet (Jan:Mar!1:3): one operand with what follows its ":".
			if (end >= 0 && !formula.slice(index, end).includes("!") && joinsSheets(formula, end)) end = nameEnd(formula, end + 1)
			if (end < 0) return false

			const word = formula.slice(index, end)

			begins(index)
			index = end

			if (formula.charCodeAt(index) === 40) {
				opens("call")
				index++
				empty = true
			} else if (!ends(wordKind(word), index)) return false

			continue
		}

		index++

		switch (code) {
			case HASH:
				// An error value, or (after a reference) its spilled range.
				if (operand) {
					const end = skipError(formula, index - 1)

					if (end === index) return false

					begins(index - 1)
					index = errorEnd(formula, index - 1)

					if (!ends(index === end ? "reference" : wordKind(formula.slice(end - 1, index)), index)) return false
				} else if (
					last !== "reference" ||
					(storedSpillReferences(formula.slice(start, index)).endsWith("#") && !holdsTrimReference(formula.slice(start, index)))
				) {
					// Of one cell or a name alone: a file spells no other (one after a trim operator is unstoredTrimReference's to
					// tell).
					return false
				}

				break
			case 40:
				// A group, or a call on what a call returned (LAMBDA(x, x + 1)(2)).
				if (operand) {
					begins(index - 1)
					opens("group")
				} else if (formula.charCodeAt(index - 2) === 41) {
					opens("call")
					operand = true
					empty = true
				} else {
					return false
				}

				break
			case 41: {
				if ((operand && !(frame?.kind === "call" && allowsEmpty)) || frames.pop() === undefined || frame === undefined) return false

				start = frame.start
				left = frame.left
				meets = frame.meets

				if (!ends("reference", index)) return false

				break
			}
			case 44:
				// An argument may be left empty; anywhere else a comma joins two operands.
				if (operand && !(frame?.kind === "call" && allowsEmpty)) return false

				operand = true
				empty = frame?.kind === "call"

				break
			case 43:
			case 45:
				operand = true

				break
			case 64:
				// Implicit intersection, before what it applies to.
				if (!operand || !startsOperand(formula, pastSpace(formula, index))) return false

				break
			case 37:
				if (operand) return false

				last = "value"

				break
			case 42:
			case 47:
			case 94:
			case 38:
			case 61:
			case 58:
			case 60:
			case 62:
				if (operand) return false

				// <=, >=, <>
				if (
					(code === 60 || code === 62) &&
					(formula.charCodeAt(index) === 61 || (code === 60 && formula.charCodeAt(index) === 62))
				) {
					index++
				}

				operand = true

				if (code === 58) left = last

				break
			default:
				return false
		}
	}

	return !operand && frames.length === 0
}

// Parentheses past this depth overflow HyperFormula's recursive parser (Excel stops at 64 levels).
const MAX_DEPTH = 100

// Whether HyperFormula can be handed the formula at all: its parser recurses once per nesting level.
function engineCanParse(formula: string): boolean {
	let depth = 0
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) {
			index = skipQuoted(formula, index, code)

			continue
		}

		if (code === 40 && ++depth > MAX_DEPTH) return false
		if (code === 41) depth--

		index++
	}

	return true
}

// Functions Excel evaluates over whole arrays even in an ordinary formula; the engine, calculating
// ordinary formulas as Excel does (a range in a single-value place meets the formula's row or column),
// is told so with ARRAYFORMULA.
export const ARRAY_ARGUMENTS: ReadonlySet<string> = new Set(["SUMPRODUCT", "SUMX2MY2", "SUMX2PY2", "SUMXMY2", "MDETERM"])

// Functions returning an array. Excel reads an ordinary formula holding one as taking the array's first
// value; the engine would spill it over the cells below and beside instead.
export const ARRAY_RESULTS: ReadonlySet<string> = new Set([
	"SEQUENCE",
	"MMULT",
	"TRANSPOSE",
	"SORT",
	"SORTBY",
	"UNIQUE",
	"FILTER",
	"VSTACK",
	"HSTACK",
	"ARRAY_CONSTRAIN",
	"MAXPOOL",
	"MEDIANPOOL",
	"MINVERSE",
	"RANDARRAY",
	"MUNIT",
	"FREQUENCY",
	"XLOOKUP",
	"TEXTSPLIT",
	"TAKE",
	"DROP",
	"CHOOSECOLS",
	"CHOOSEROWS",
	"MODE.MULT",
	"TREND",
	"MAP",
	"SCAN",
	"BYROW",
	"BYCOL",
	"MAKEARRAY",
	"REGEXEXTRACT",
	"TOCOL",
	"TOROW",
	"WRAPCOLS",
	"WRAPROWS",
	"EXPAND",
	"TRIMRANGE",
	"LINEST",
	"LOGEST",
	"GROWTH",
	"GROUPBY",
	"PIVOTBY",
	// A spill range reference (A1#) as the file stores it and as the engine reads it.
	"ANCHORARRAY",
	ANCHOR_FUNCTION
])

// A call to any of ARRAY_RESULTS, or to one of them but XLOOKUP, in any case: one test where each name would be one.
const CALLS_ARRAY_RESULT = callPattern(ARRAY_RESULTS)
const BUILDS_ARRAY = callPattern([...ARRAY_RESULTS].filter(name => name !== "XLOOKUP"))
// The array-returning functions whose size their arguments give (SEQUENCE(1000,1000)).
export const SIZED_FUNCTIONS: readonly string[] = ["SEQUENCE", "RANDARRAY", "MUNIT"]
const CALLS_SIZED = callPattern(SIZED_FUNCTIONS)
const SIZED_CALL = new RegExp(`(${namesPattern(SIZED_FUNCTIONS)})\\(\\s*(\\d+)\\s*(?:,\\s*(\\d+))?`, "g")
const SIZED = new RegExp(`^(?:${namesPattern(SIZED_FUNCTIONS)})$`, "i")

// The most cells an array a formula builds may hold: the engine keeps every value of it, a few hundred
// bytes each.
export const MAX_ARRAY_CELLS = 200_000

// The most cells one range of a formula may cover: the engine reads a block's every cell, past the cells its sheet
// holds too (a whole-column VLOOKUP over a sheet with a cell in its last row is twelve million).
export const MAX_RANGE_CELLS = 2_097_152

// Whether the formula calls an array-returning function over more cells than MAX_ARRAY_CELLS, going by
// its literal sizes (SEQUENCE(1000,1000)) and the largest block it names. A whole column or row counts for nothing
// here: the engine reads it only to the end of its sheet's cells (formula/wholeRanges.ts), past which a function
// over its empty rest gives Excel's result or none, and an array function refuses one read past MAX_ARRAY_CELLS
// when it calculates (functions/blankTails.ts).
function arrayTooLarge(formula: string): boolean {
	if (!BUILDS_ARRAY.test(formula)) {
		return false
	}

	const upper = formula.toUpperCase()

	for (const [, name, rows = "1", cols = "1"] of upper.matchAll(SIZED_CALL)) {
		const size = name === "MUNIT" ? Number(rows) ** 2 : Number(rows) * Number(cols)

		if (size > MAX_ARRAY_CELLS) return true
	}

	return formulaParts(formula).some(part => {
		if (typeof part === "string" || part.ref.area === null) return false

		const area = part.ref.area

		if (area.kind !== "cell") return false

		return (Math.abs(area.endRow - area.startRow) + 1) * (Math.abs(area.endCol - area.startCol) + 1) > MAX_ARRAY_CELLS
	})
}

// The end of the call whose "(" is at `open`, and its top-level argument texts.
export function callArguments(text: string, open: number): { end: number; args: string[] } | null {
	const args: string[] = []
	let depth = 0
	let start = open + 1
	let index = open

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) {
			index = skipQuoted(text, index, code)

			continue
		}

		// A structured reference's "," and parentheses are its own (Table1[[#This Row],[Amount]]).
		if (code === BRACKET_OPEN) {
			index = skipBracket(text, index)

			continue
		}

		if (code === 40 || code === 123) depth++

		if (code === 41 || code === 125) {
			depth--

			if (depth === 0) {
				args.push(text.slice(start, index))

				return { end: index + 1, args }
			}
		}

		if (code === 44 && depth === 1) {
			args.push(text.slice(start, index))
			start = index + 1
		}

		index++
	}

	return null
}

// Array sizes the engine could otherwise be asked for from cell values (SEQUENCE(B1,B1)): past
// MAX_ARRAY_CELLS the size becomes #N/A, before the engine builds anything.
function boundArraySizes(text: string): string {
	let out = ""
	let index = 0

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) {
			const end = skipQuoted(text, index, code)

			out += text.slice(index, end)
			index = end

			continue
		}

		if (isWordChar(code)) {
			const end = readWord(text, index)
			const word = text.slice(index, end)
			const call = SIZED.test(word) && text.charCodeAt(end) === 40 ? callArguments(text, end) : null

			if (call === null) {
				out += word
				index = end

				continue
			}

			const args = call.args.map(boundArraySizes)
			const rows = args[0]?.trim() === "" || args[0] === undefined ? "1" : args[0]
			const cols = args[1]?.trim() === "" || args[1] === undefined ? (word.toUpperCase() === "MUNIT" ? rows : "1") : args[1]
			const bounded = `IF((${rows})*(${cols})>${String(MAX_ARRAY_CELLS)},NA(),${rows})`

			out += `${word}(${[bounded, ...args.slice(1)].join(",")})`
			index = call.end

			continue
		}

		out += text[index] ?? ""
		index++
	}

	return out
}

// Whether a formula holds a bracket outside strings: a structured reference (Table1[Amount]) or one into another
// workbook ([1]Sheet1!A1, '[1]Sheet 1'!A1), which the engine has no syntax for. A bracket inside a quoted sheet
// name is a workbook's only at its start.
export function holdsBracket(formula: string): boolean {
	if (!formula.includes("[")) return false

	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === APOSTROPHE && formula.charCodeAt(index + 1) === BRACKET_OPEN) {
			const end = skipQuoted(formula, index, code)

			if (formula.charCodeAt(end) === 33) return true

			index = end
		} else if (code === QUOTE || code === APOSTROPHE) index = skipQuoted(formula, index, code)
		else if (code === BRACKET_OPEN) return true
		else index++
	}

	return false
}

// Whether a formula holds an array constant: a brace outside strings, quoted sheet names and brackets.
export function holdsArrayConstant(formula: string): boolean {
	if (!formula.includes("{")) return false

	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) index = skipQuoted(formula, index, code)
		else if (code === BRACKET_OPEN) index = skipBracket(formula, index)
		else if (code === 123) return true
		else index++
	}

	return false
}

// A cell's formula as HyperFormula takes it (with its "="), or null when it cannot be given to it: nested
// past its parser's depth, or building an array too large to hold. Evaluated as Excel reads an ordinary
// formula: an array result gives its first value (INDEX), and nothing spills.
export function engineCellFormula(written: string, aliases?: ReadonlyMap<string, string>, lambdas?: ReadonlySet<string>): string | null {
	const formula = sameSheetEnds(rangeSpacing(written))

	if (!engineCanParse(formula) || arrayTooLarge(formula)) {
		return null
	}

	const read = engineFormula(RESIZED_CALL.test(formula) ? resizedSumRanges(formula) : formula, aliases, lambdas)
	const text = CALLS_SIZED.test(read) ? boundArraySizes(read) : read

	if (CALLS_ARRAY_RESULT.test(text)) return `=INDEX((${text}),1,1)`

	// A formula that is a range alone (=B1:B9, =Sheet2!A1:C1) gives the cell of it in the formula's row or column, as
	// Excel reads an ordinary formula (implicit intersection).
	return rangeAlone(formula) ? `=${INTERSECT_FUNCTION}(${text})` : `=${text}`
}

// A formula's text evaluated as an array, without spilling (ARRAYFORMULA): what FormulaEngine.givesArray reads.
export function engineArrayFormula(written: string, aliases?: ReadonlyMap<string, string>, lambdas?: ReadonlySet<string>): string | null {
	const formula = sameSheetEnds(rangeSpacing(written))

	if (!engineCanParse(formula) || arrayTooLarge(formula)) return null

	const read = engineFormula(RESIZED_CALL.test(formula) ? resizedSumRanges(formula) : formula, aliases, lambdas)

	return `=ARRAYFORMULA(${CALLS_SIZED.test(read) ? boundArraySizes(read) : read})`
}

// A dynamic-array formula's text as the engine takes it (with its "="): evaluated as an array and spilled
// (SPILL_FUNCTION), or null when it cannot be given to it.
export function engineSpillFormula(written: string, aliases?: ReadonlyMap<string, string>, lambdas?: ReadonlySet<string>): string | null {
	const formula = sameSheetEnds(rangeSpacing(written))

	if (!engineCanParse(formula) || arrayTooLarge(formula)) return null

	const read = engineFormula(RESIZED_CALL.test(formula) ? resizedSumRanges(formula) : formula, aliases, lambdas)

	return `=${SPILL_FUNCTION}(${CALLS_SIZED.test(read) ? boundArraySizes(read) : read})`
}

// Operators that take one value from each side: a range beside one makes an array of the operation.
const OPERATORS = new Set(["+", "-", "*", "/", "^", "&", "=", "<", ">", "%"])

// Whether a formula may give an array as Excel's dynamic arrays calculate it: it calls a function returning one, is a
// range alone, or takes a range into an operation (A1:A9*2). A range given to a function's argument is read by the
// function (SUM) and gives no array.
export function mayReturnArray(formula: string): boolean {
	if (matchesOutsideStrings(formula, CALLS_ARRAY_RESULT) || rangeAlone(formula)) return true
	if (!formula.includes(":")) return false

	const parts = intersected(formulaParts(formula))

	return parts.some((part, index) => {
		if (typeof part === "string" || part.ref.external || part.ref.area === null) return false

		const area = part.ref.area

		if (!area.range && area.kind === "cell") return false

		const before = parts[index - 1]
		const after = parts[index + 1]
		const left = typeof before === "string" ? before.trimEnd().at(-1) : undefined
		const right = typeof after === "string" ? after.trimStart()[0] : undefined

		return (left !== undefined && OPERATORS.has(left)) || (right !== undefined && OPERATORS.has(right))
	})
}

// Whether `pattern` (not global) matches in a run of `formula` outside its strings.
function matchesOutsideStrings(formula: string, pattern: RegExp): boolean {
	if (!pattern.test(formula)) return false

	let from = 0
	let quote = formula.indexOf('"')

	while (quote >= 0) {
		if (pattern.test(formula.slice(from, quote))) return true

		from = skipQuoted(formula, quote, QUOTE)
		quote = formula.indexOf('"', from)
	}

	return pattern.test(formula.slice(from))
}

// Whether the formula is one reference to more than one cell (an intersection of two too), and nothing else.
function rangeAlone(formula: string): boolean {
	if (!formula.includes(":")) return false

	const parts = intersected(formulaParts(formula))
	let ref: RefPart | null = null

	for (const part of parts) {
		if (typeof part === "string") {
			if (part.trim() !== "") return false
		} else if (ref === null) ref = part
		else return false
	}

	const area = ref?.ref.area

	return ref !== null && !ref.ref.external && area !== null && area !== undefined && (area.range || area.kind !== "cell")
}

// The functions whose sum_range or average_range Excel reads at the size of their range, and LOOKUP, whose result_vector
// it reads at the size of its lookup_vector.
export const RESIZED_FUNCTIONS: readonly string[] = ["SUMIF", "AVERAGEIF"]
const RESIZED_CALL = callPattern([...RESIZED_FUNCTIONS, "LOOKUP"])
const RESIZED = new RegExp(`^(?:_xlfn\\.)?(?:${namesPattern(RESIZED_FUNCTIONS)})$`, "i")

// The reference an argument is, alone, or null.
function soleReference(text: string): RefPart | null {
	const parts = formulaParts(text.trim())
	const part = parts[0]

	return parts.length === 1 && part !== undefined && typeof part !== "string" && !part.ref.external && part.ref.area !== null
		? part
		: null
}

// SUMIF and AVERAGEIF with a sum_range of another size than the range it is tested over: Excel reads the sum_range
// as starting at its top-left cell with the range's size ("The sum_range argument does not have to be the same
// size and shape as the range argument. The actual cells that are added are determined by using the upper
// leftmost cell in the sum_range argument as the beginning cell, and then including cells that correspond in
// size and shape to the range argument": support.microsoft.com "SUMIF function"); the engine wants one size.
// Rewritten so where both are plain references (the engine then follows the cells it reads); and LOOKUP's
// result_vector shorter than its lookup_vector likewise.
function resizedSumRanges(formula: string): string {
	let out = ""
	let index = 0

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE) {
			const end = skipQuoted(formula, index, code)

			out += formula.slice(index, end)
			index = end

			continue
		}

		if (code === BRACKET_OPEN) {
			const end = skipBracket(formula, index)

			out += formula.slice(index, end)
			index = end

			continue
		}

		if (!isWordChar(code)) {
			out += formula[index] ?? ""
			index++

			continue
		}

		const end = readWord(formula, index)
		const word = formula.slice(index, end)
		const call = formula.charCodeAt(end) === 40 ? callArguments(formula, end) : null

		if (call === null) {
			out += word
			index = end

			continue
		}

		const args = call.args.map(resizedSumRanges)
		const range = args.length === 3 && RESIZED.test(word) ? soleReference(args[0] ?? "") : null
		const sum = range === null ? null : soleReference(args[2] ?? "")
		const resized = range === null || sum === null ? null : resizedArea(range.ref.area as RefArea, sum.ref.area as RefArea)

		if (resized !== null && sum !== null) args[2] = `${sum.prefix}${areaText(resized)}`

		// LOOKUP's result_vector shorter than lookup_vector: read on from its first cell, along itself (one cell: along
		// lookup_vector), as Excel and LibreOffice read it.
		if (args.length === 3 && /^LOOKUP$/i.test(word)) {
			const vector = soleReference(args[1] ?? "")?.ref.area
			const result = soleReference(args[2] ?? "")
			const area = result?.ref.area

			if (vector !== undefined && vector !== null && result !== null && area?.kind === "cell" && vector.kind === "cell") {
				const length = Math.max(Math.abs(vector.endRow - vector.startRow), Math.abs(vector.endCol - vector.startCol)) + 1
				const rows = Math.abs(area.endRow - area.startRow) + 1
				const cols = Math.abs(area.endCol - area.startCol) + 1
				const down = area.range
					? cols === 1
					: Math.abs(vector.endRow - vector.startRow) >= Math.abs(vector.endCol - vector.startCol)
				const shape: RefArea = down
					? { ...vector, startRow: 0, startCol: 0, endRow: length - 1, endCol: 0 }
					: { ...vector, startRow: 0, startCol: 0, endRow: 0, endCol: length - 1 }

				if ((rows === 1 || cols === 1) && Math.max(rows, cols) < length) {
					const grown = resizedArea(shape, area)

					if (grown !== null) args[2] = `${result.prefix}${areaText(grown)}`
				}
			}
		}

		out += `${word}(${args.join(",")})`
		index = call.end
	}

	return out
}

// `sum` from its top-left cell with `range`'s size, or null when it already has it. Null too where either spans whole rows or
// columns: a block written for one would move with the rows inserted above it where the whole column does not, so SUMIF and
// AVERAGEIF read those at `range`'s size as they calculate (formula/functions/criteria.ts).
function resizedArea(range: RefArea, sum: RefArea): RefArea | null {
	if (range.kind !== "cell" || sum.kind !== "cell") return null

	const rows = Math.abs(range.endRow - range.startRow)
	const cols = Math.abs(range.endCol - range.startCol)
	const top = Math.min(sum.startRow, sum.endRow)
	const left = Math.min(sum.startCol, sum.endCol)

	if (Math.abs(sum.endRow - sum.startRow) === rows && Math.abs(sum.endCol - sum.startCol) === cols) return null
	if (top + rows >= MAX_ROWS || left + cols >= MAX_COLUMNS) return null

	const topAbs = sum.startRow <= sum.endRow ? sum.startRowAbs : sum.endRowAbs
	const leftAbs = sum.startCol <= sum.endCol ? sum.startColAbs : sum.endColAbs

	return {
		kind: "cell",
		range: rows > 0 || cols > 0,
		startRow: top,
		startCol: left,
		endRow: top + rows,
		endCol: left + cols,
		startRowAbs: topAbs,
		startColAbs: leftAbs,
		endRowAbs: topAbs,
		endColAbs: leftAbs
	}
}

// What an intersection of references that do not meet gives: Excel's #NULL!.
const NULL_CALL = `${NULL_FUNCTION}()`

// The text between the two operands of an intersection: spaces alone (support.microsoft.com "Calculation operators and
// precedence in Excel": "space" is the intersection operator).
const SPACES = /^ +$/

// An area's rows and columns, low to high: top, left, bottom, right.
function bounds(area: RefArea): readonly [number, number, number, number] {
	return [
		area.kind === "cols" ? 0 : Math.min(area.startRow, area.endRow),
		area.kind === "rows" ? 0 : Math.min(area.startCol, area.endCol),
		area.kind === "cols" ? MAX_ROWS - 1 : Math.max(area.startRow, area.endRow),
		area.kind === "rows" ? MAX_COLUMNS - 1 : Math.max(area.startCol, area.endCol)
	]
}

// The intersection of two references (A1:B3 B2:C4): the reference to the cells both hold, NULL_CALL where they hold
// none, or null where the text cannot tell (another workbook, several sheets, a name, two sheets that may differ). The
// engine reads the same cells whether a reference is absolute or not, so the one given is relative.
function meeting(a: RefPart, b: RefPart): RefPart | string | null {
	const first = a.ref
	const second = b.ref

	if (first.area === null || second.area === null || first.external || second.external) return null
	if (first.lastSheet !== null || second.lastSheet !== null) return null
	if (first.sheet === null ? second.sheet !== null : second.sheet === null || !sameSheet(first.sheet, second.sheet)) return null

	const [aTop, aLeft, aBottom, aRight] = bounds(first.area)
	const [bTop, bLeft, bBottom, bRight] = bounds(second.area)
	const top = Math.max(aTop, bTop)
	const left = Math.max(aLeft, bLeft)
	const bottom = Math.min(aBottom, bBottom)
	const right = Math.min(aRight, bRight)

	if (top > bottom || left > right) return NULL_CALL

	const kind = first.area.kind === second.area.kind ? first.area.kind : "cell"
	const area: RefArea = {
		kind,
		range: kind !== "cell" || top !== bottom || left !== right,
		startRow: top,
		startCol: left,
		endRow: bottom,
		endCol: right,
		startRowAbs: false,
		startColAbs: false,
		endRowAbs: false,
		endColAbs: false
	}

	return { ref: { ...first, area }, prefix: a.prefix, areaText: areaText(area) }
}

// Whether the text around an intersection's operands leaves them whole: a range or spill operator beside one binds
// first (INDEX(…):A1 B1), and @ is left as written.
function wholeOperands(before: Part | undefined, after: Part | undefined): boolean {
	const end = typeof before === "string" ? before.trimEnd().at(-1) : undefined
	const start = typeof after === "string" ? after.trimStart()[0] : undefined

	return end !== ":" && end !== "@" && start !== ":" && start !== "#"
}

// The parts with each intersection of two literal references on one sheet resolved: the reference both hold, or
// NULL_CALL. Others (a name, OFFSET) are left as written, which the engine cannot read.
function intersected(parts: readonly Part[]): readonly Part[] {
	// Copied only once an intersection is resolved.
	let out: Part[] | null = null

	for (let index = 0; index < parts.length; index++) {
		const part = parts[index] ?? ""
		const held = out ?? parts
		const length = out === null ? index : held.length
		const gap = held[length - 1]
		const left = held[length - 2]

		if (
			typeof part !== "string" &&
			typeof gap === "string" &&
			left !== undefined &&
			SPACES.test(gap) &&
			wholeOperands(held[length - 3], parts[index + 1])
		) {
			const met = left === NULL_CALL ? NULL_CALL : typeof left === "string" ? null : meeting(left, part)

			if (met !== null) {
				out ??= parts.slice(0, index)
				out.splice(-2, 2, met)

				continue
			}
		}

		out?.push(part)
	}

	return out ?? parts
}

// The functions whose reference arguments are read alike one by one, so a union given as one ((A1,B2:C3)) reads as its
// references given apart.
const UNION_CALLS: ReadonlySet<string> = new Set([
	"SUM",
	"COUNT",
	"COUNTA",
	"AVERAGE",
	"AVERAGEA",
	"MIN",
	"MAX",
	"MINA",
	"MAXA",
	"PRODUCT",
	"SUMSQ",
	"STDEV",
	"STDEV.S",
	"STDEV.P",
	"STDEVA",
	"STDEVP",
	"STDEVPA",
	"VAR",
	"VAR.S",
	"VAR.P",
	"VARA",
	"VARP",
	"VARPA",
	"MEDIAN"
])

function partText(part: Part): string {
	return typeof part === "string" ? part : part.prefix + part.areaText
}

// A union of references written whole as one argument, from its "(" at `open` in parts[at]: how many areas it has,
// whether an intersection in it met nowhere, and where its ")" is (parts[last] at `close`); null for anything else.
function unionAt(
	parts: readonly Part[],
	at: number,
	open: number
): { readonly count: number; readonly empty: boolean; readonly last: number; readonly close: number } | null {
	const head = parts[at]

	if (typeof head !== "string" || head.slice(open + 1).trim() !== "") return null

	let count = 0
	let empty = false

	for (let index = at + 1; ; index += 2) {
		const element = parts[index]
		const separator = parts[index + 1]

		if (element === undefined || typeof separator !== "string") return null

		if (typeof element === "string") {
			if (element !== NULL_CALL) return null

			empty = true
		} else if (element.ref.external || element.ref.area === null || element.ref.lastSheet !== null) return null

		count++

		const trimmed = separator.trimStart()

		if (trimmed.startsWith(",")) {
			if (trimmed.slice(1).trim() !== "") return null

			continue
		}

		if (!trimmed.startsWith(")") || count < 2) return null

		const close = separator.length - trimmed.length
		const rest = separator.slice(close + 1).trimStart()

		return rest.startsWith(",") || rest.startsWith(")") ? { count, empty, last: index + 1, close } : null
	}
}

// Unions of literal references given to a function of UNION_CALLS, as its references given apart (SUM((A1,B2)) is
// SUM(A1,B2)), and to AREAS, as their count. Others are left as written, which the engine cannot read.
function unions(parts: readonly Part[]): string {
	const frames: { readonly call: string | null; readonly at: number }[] = []
	let text = ""
	let call: { readonly name: string; readonly at: number } | null = null
	let at = 0
	let start = 0

	while (at < parts.length) {
		const part = parts[at] ?? ""

		if (typeof part !== "string") {
			text += partText(part)
			call = null
			at++

			continue
		}

		let index = start
		let resumed = false

		start = 0

		while (index < part.length) {
			const code = part.charCodeAt(index)

			if (code === QUOTE || code === APOSTROPHE || code === BRACKET_OPEN) {
				const end = code === BRACKET_OPEN ? skipBracket(part, index) : skipQuoted(part, index, code)

				text += part.slice(index, end)
				index = end
				call = null

				continue
			}

			if (isWordChar(code)) {
				const end = readWord(part, index)
				const word = part.slice(index, end)

				call = part.charCodeAt(end) === 40 ? { name: bareFunctionName(word).toUpperCase(), at: text.length } : null
				text += word
				index = end

				continue
			}

			if (code === 40) {
				const top = frames.at(-1)
				const lead = text.trimEnd().at(-1)
				const union =
					call === null &&
					top !== undefined &&
					top.call !== null &&
					(UNION_CALLS.has(top.call) || top.call === "AREAS") &&
					(lead === "(" || lead === ",")
						? unionAt(parts, at, index)
						: null

				if (top !== undefined && union !== null) {
					const closing = parts[union.last] ?? ""
					const after = partText(closing).slice(union.close + 1)

					if (top.call !== "AREAS") {
						text += part.slice(index + 1)

						for (let next = at + 1; next < union.last; next++) text += partText(parts[next] ?? "")

						at = union.last
						start = union.close + 1
						resumed = true

						break
					}

					const sole = /^\s*\)/.exec(after)

					if (lead === "(" && sole !== null) {
						text = text.slice(0, top.at) + (union.empty ? NULL_CALL : String(union.count))
						frames.pop()
						at = union.last
						start = union.close + 1 + sole[0].length
						resumed = true

						break
					}
				}

				frames.push({ call: call?.name ?? null, at: call?.at ?? -1 })
			} else if (code === 123) frames.push({ call: null, at: -1 })
			else if (code === 41 || code === 125) frames.pop()

			call = null
			text += part[index] ?? ""
			index++
		}

		if (!resumed) at++
	}

	return text
}

// Where a formula may hold what the engine cannot parse: OFFSET, which it resolves as it parses and so only with
// integer literals, or a range with a function or a LET name at an end (A1:INDEX(A:A,3), XLOOKUP(..):B9, A1:CHOOSE(..),
// _xlpm.x:B9), of which it reads OFFSET's alone, or a deleted reference with its sheet or at an end of a range (S!#REF!,
// #REF!:B9).
const DYNAMIC_REFERENCE =
	/[!:]#REF!|#REF!:|(?:OFFSET|INDEX|INDIRECT)\(|\)\s*:|:\s*[\p{L}_][\p{L}\p{N}_.]*\s*\(|:\s*_xlpm\.|_xlpm\.[^\s:(),]*\s*:/iu

// The first sheet of an unquoted 3-D reference at the end of the text so far (Jan: of Jan:Mar!A1).
const SPAN_START = /(?:^|[^\p{L}\p{N}_.$'])([\p{L}_][\p{L}\p{N}_.]*):$/u

// An operand dynamicReferences reads: its text as the engine takes it, and for a function call its name (upper case)
// and arguments as the engine takes them.
interface Operand {
	readonly text: string
	readonly end: number
	readonly call: string | null
	readonly args: string
	// An OFFSET the engine resolves as it parses to one cell, which it reads at an end of a range too.
	readonly staticCell: boolean
	// The cells such an OFFSET gives, or a range written plain with one at an end spans; null otherwise.
	readonly block: Block | null
}

// A block of cells, 0-based and inclusive (the start may lie past the end: OFFSET(A5,0,0):A1).
interface Block {
	readonly startRow: number
	readonly startCol: number
	readonly endRow: number
	readonly endCol: number
}

// The cells OFFSET(base, rows, cols, height, width) gives, with literal arguments; null off the grid.
function offsetCells(args: readonly string[]): Block | null {
	const area = singleReference((args[0] ?? "").trim())?.area

	if (area === null || area === undefined) return null

	const startRow = area.startRow + Number((args[1] ?? "").trim())
	const startCol = area.startCol + Number((args[2] ?? "").trim())
	const endRow = startRow + Number((args[3] ?? "1").trim()) - 1
	const endCol = startCol + Number((args[4] ?? "1").trim()) - 1

	return startRow < 0 || startCol < 0 || endRow >= MAX_ROWS || endCol >= MAX_COLUMNS ? null : { startRow, startCol, endRow, endCol }
}

// The block an end of a range spans: what a static OFFSET gives, or a literal reference's cells.
function endBlock(operand: Operand): Block | null {
	if (operand.block !== null) return operand.block
	if (operand.call !== null) return null

	const ref = singleReference(operand.text.trim())

	return ref?.area?.kind === "cell" && !ref.external && ref.lastSheet === null ? ref.area : null
}

// The block from one end of a range to the other: null where it is past MAX_RANGE_CELLS (the engine reads a block it
// resolves every address of) or an end is not known.
function boundedSpan(left: Operand, right: Operand): Block | null {
	const a = endBlock(left)
	const b = endBlock(right)

	if (a === null || b === null) return null

	const startRow = Math.min(a.startRow, a.endRow, b.startRow, b.endRow)
	const endRow = Math.max(a.startRow, a.endRow, b.startRow, b.endRow)
	const startCol = Math.min(a.startCol, a.endCol, b.startCol, b.endCol)
	const endCol = Math.max(a.startCol, a.endCol, b.startCol, b.endCol)

	return (endRow - startRow + 1) * (endCol - startCol + 1) > MAX_RANGE_CELLS ? null : { startRow, startCol, endRow, endCol }
}

// Whether a text is one cell's reference (Sheet1!$A$1) and nothing else.
function oneCellReference(text: string): boolean {
	const ref = singleReference(text.trim())

	return ref?.area?.kind === "cell" && !ref.area.range && !ref.external && ref.lastSheet === null
}

// Whether the engine resolves OFFSET with these arguments as it parses (its handleOffsetHeuristic): a cell reference,
// integer rows and cols, and positive integer height and width, each a literal. One off the grid is no such: the engine
// keeps what it resolved for every formula alike but for its place (filled down), the error of the first with it.
function staticOffset(args: readonly string[]): boolean {
	const [base, rows, cols, height, width] = args.map(arg => arg.trim())

	return (
		args.length >= 3 &&
		args.length <= 5 &&
		base !== undefined &&
		oneCellReference(base) &&
		/^[+-]?\d+$/.test(rows ?? "") &&
		/^[+-]?\d+$/.test(cols ?? "") &&
		(height === undefined || (/^\d+$/.test(height) && Number(height) > 0)) &&
		(width === undefined || (/^\d+$/.test(width) && Number(width) > 0)) &&
		// The engine reads a block it resolves every address of: a larger one goes to OFFSET_FUNCTION, which refuses it.
		Number(height ?? 1) * Number(width ?? 1) <= MAX_RANGE_CELLS &&
		offsetCells(args) !== null
	)
}

// A reference Excel writes for cells that are gone, outside string literals and quoted sheet names: into a deleted
// sheet (#REF!$A$1, #REF!A1:B2, #REF!$A:$A), to a sheet's deleted cells (S!#REF!, 'My Sheet'!#REF!), or both
// (#REF!#REF!). The engine cannot read it, and Excel gives the error itself for it.
const DEAD_REFERENCE =
	/(?:'(?:[^']|'')*'|[A-Z_\u00C0-\uFFFF][\w.\u00C0-\uFFFF]*)!#REF!(?![\w.(!$:])|"(?:[^"]|"")*"|'(?:[^']|'')*'|#REF!(?:#REF!|\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?\d+:\$?\d+)(?![\w.(!$:])/gi
const DEAD_ERROR = /#REF!/i

// A formula with each reference to cells that are gone spelled as the bare #REF! the engine reads: it (what reads it, a
// defined name's) is calculated (#REF!, or what IFERROR makes of it), not held at a result the edit made stale.
export function deadReferences(formula: string): string {
	return DEAD_ERROR.test(formula)
		? formula.replace(DEAD_REFERENCE, match => (match.startsWith('"') || match.endsWith("'") ? match : "#REF!"))
		: formula
}

const REF = "#REF!"

// A deleted reference up to `end`, what it was of left out: the engine reads the error alone.
function deletedReference(end: number): Operand {
	return { text: REF, end, call: null, args: "", staticCell: false, block: null }
}

// Whether a deleted reference stands at `at`, and not a deleted sheet's (#REF!A1).
function deletedAt(text: string, at: number): boolean {
	return text.startsWith(REF, at) && !isWordChar(text.charCodeAt(at + REF.length))
}

// The operand at `start`: a reference ('My Sheet'!A1, an end of A1:B2) or another word, or a function call, its
// arguments read in turn; null where none starts.
function dynamicOperand(text: string, start: number): Operand | null {
	const code = text.charCodeAt(start)
	let end: number

	if (code === HASH) return deletedAt(text, start) ? deletedReference(start + REF.length) : null

	if (code === APOSTROPHE) {
		end = skipQuoted(text, start, APOSTROPHE)

		if (text.charCodeAt(end) !== 33) return null
		if (deletedAt(text, end + 1)) return deletedReference(end + 1 + REF.length)

		end = readWord(text, end + 1)
	} else if (isWordChar(code)) {
		end = readWord(text, start)

		if (text.charCodeAt(end) === 33) {
			if (deletedAt(text, end + 1)) return deletedReference(end + 1 + REF.length)

			end = readWord(text, end + 1)
		} else if (text.charCodeAt(end) === 40) {
			const call = callArguments(text, end)

			if (call !== null) {
				const name = text.slice(start, end).toUpperCase()
				const args = call.args.map(dynamicReferences).join(",")
				const offset = name === "OFFSET"
				const fixed = offset && staticOffset(call.args)

				const staticCell = fixed && call.args.length <= 3

				return {
					text: `${offset && !fixed ? OFFSET_FUNCTION : text.slice(start, end)}(${args})`,
					end: call.end,
					call: name,
					args,
					staticCell,
					block: staticCell ? offsetCells(call.args) : null
				}
			}
		}
	} else return null

	return { text: text.slice(start, end), end, call: null, args: "", staticCell: false, block: null }
}

// An operand as an end of a range given to RANGE_FUNCTION: INDEX as the reference it gives.
function rangeEnd(operand: Operand): string {
	return operand.call === "INDEX" ? `${INDEX_REFERENCE_FUNCTION}(${operand.args})` : operand.text
}

// A formula's text with each OFFSET the engine cannot resolve as it parses given to OFFSET_FUNCTION, and each range
// with a function or a LET name at an end (A1:INDEX(A:A,3), INDIRECT("A1"):B2, A1:OFFSET(A1,B1,0), _xlpm.x:B2) to
// RANGE_FUNCTION. A range of two references, or of a cell and an OFFSET the engine resolves to one, stays as written: the
// latter only within MAX_RANGE_CELLS (the engine resolves it as it parses, and no later bound sees it), past it to
// RANGE_FUNCTION, which refuses it.
function dynamicReferences(text: string): string {
	let out = ""
	let index = 0

	while (index < text.length) {
		const code = text.charCodeAt(index)
		let operand = code === QUOTE || code === BRACKET_OPEN ? null : dynamicOperand(text, index)

		if (operand === null) {
			const end =
				code === QUOTE || code === APOSTROPHE
					? skipQuoted(text, index, code)
					: code === BRACKET_OPEN
						? skipBracket(text, index)
						: code === HASH
							? skipError(text, index)
							: index + 1

			out += text.slice(index, end)
			index = end

			continue
		}

		while (text.charCodeAt(operand.end) === 58) {
			const left: Operand = operand
			const right = dynamicOperand(text, left.end + 1)

			if (right === null) break

			if (left.text === REF || right.text === REF) {
				operand = deletedReference(right.end)

				continue
			}

			const written =
				(left.call === null && right.call === null && !isParameter(left.text) && !isParameter(right.text)) ||
				(left.staticCell && (right.staticCell || (right.call === null && oneCellReference(right.text)))) ||
				(right.staticCell && left.call === null && oneCellReference(left.text))
			const offsetEnd = left.block !== null || right.block !== null
			const span = written && offsetEnd ? boundedSpan(left, right) : null
			const plain = written && (!offsetEnd || span !== null)

			operand = {
				text: plain ? `${left.text}:${right.text}` : `${RANGE_FUNCTION}(${rangeEnd(left)},${rangeEnd(right)})`,
				end: right.end,
				call: plain ? null : RANGE_FUNCTION,
				args: "",
				staticCell: false,
				block: plain ? span : null
			}
		}

		out += operand.text
		index = operand.end
	}

	return out
}

// An OFFSET the engine resolves as it parses, in a formula as the engine takes it (engineFormula): the others are
// OFFSET_FUNCTION's.
const FIXED_OFFSET = /(?<![\w.])OFFSET\(/i

// Whether a formula as the engine takes it holds an OFFSET the engine resolves as it parses.
export function holdsFixedOffset(formula: string): boolean {
	return FIXED_OFFSET.test(formula)
}

// The formula with each such OFFSET spelled as the reference the engine reads for it (A3 for OFFSET(A1,2,0)).
function fixedOffsets(formula: string): string {
	return outsideStrings(formula, text => {
		let out = ""
		let from = 0

		for (const match of text.matchAll(/(?<![\w.])OFFSET\(/gi)) {
			const call = callArguments(text, match.index + match[0].length - 1)
			const base = call === null || !staticOffset(call.args) ? null : singleReference((call.args[0] ?? "").trim())
			const cells = call === null || base === null ? null : offsetCells(call.args)

			if (call === null || base === null || base.area === null || cells === null) continue

			const area = areaText({ ...base.area, ...cells, range: call.args.length > 3 })

			out += `${text.slice(from, match.index)}${base.sheet === null ? "" : sheetPrefix(base.sheet)}${area}`
			from = call.end
		}

		return out + text.slice(from)
	})
}

// A formula as the engine takes it, on `ownSheet`, after rows or columns of `target` were inserted or deleted, where the
// engine has to be given it again: it moved the cells it had resolved an OFFSET to, but OFFSET counts from the cell it is
// given (OFFSET(A1,2,0) is A3 whatever was inserted between them). `shifted` is the formula as shiftFormula gives it. Null
// where the engine reads the same cells.
export function repositionedOffsets(formula: string, shifted: string, ownSheet: string, target: string, edit: AxisEdit): string | null {
	if (!FIXED_OFFSET.test(formula)) return null

	const moved = shiftFormula(fixedOffsets(formula), ownSheet, target, edit)

	// Of a range one end of which was deleted (S!A3:OFFSET(S!A6,-1,0)) the engine keeps the rest: given again.
	if (!moved.cut && moved.formula === fixedOffsets(shifted)) return null

	// One left without its cell (#REF!) or off the grid is OFFSET_FUNCTION's now.
	return dynamicReferences(shifted)
}

// White space the engine reads past that may hide a range from the size bounds: beside a ":" (L1 : AO100000), or
// between OFFSET and its "(", which the engine still resolves as it parses.
const LOOSE_RANGE = /\s:|:\s|OFFSET\s+\(/i

// White space the engine's lexer reads past (ignoreWhiteSpace "any": JavaScript's \s) that isSpace, kept to what
// Excel writes, does not know: U+000B, U+000C and the Unicode spaces (U+00A0, U+3000, U+FEFF and the rest).
const ENGINE_ONLY_SPACE = /[\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/

// The text with each such character written as a plain space, outside string literals, quoted sheet names and
// brackets, wherever it stands: the engine reads it the same, and the size bounds (formulaInputs, whose words run on
// over code points past 127) then end a reference there as the engine does.
function plainSpaces(text: string): string {
	let out = ""
	let index = 0

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE || code === BRACKET_OPEN) {
			const end = code === BRACKET_OPEN ? skipBracket(text, index) : skipQuoted(text, index, code)

			out += text.slice(index, end)
			index = end
		} else {
			const char = text[index] ?? ""

			out += ENGINE_ONLY_SPACE.test(char) ? " " : char
			index++
		}
	}

	return out
}

// A formula's text with the white space beside a range's ":" and before OFFSET's "(" taken out (and the engine's other
// white space made plain first), outside string literals, quoted sheet names and brackets: the engine reads it the
// same, and dynamicReferences and formulaInputs then see one range.
function rangeSpacing(written: string): string {
	const text = ENGINE_ONLY_SPACE.test(written) ? plainSpaces(written) : written

	if (!LOOSE_RANGE.test(text)) return text

	let out = ""
	let index = 0

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if (code === QUOTE || code === APOSTROPHE || code === BRACKET_OPEN) {
			const end = code === BRACKET_OPEN ? skipBracket(text, index) : skipQuoted(text, index, code)

			out += text.slice(index, end)
			index = end
		} else if (isSpace(code)) {
			let end = index

			while (isSpace(text.charCodeAt(end))) end++

			const before = text.charCodeAt(index - 1)
			const after = text.charCodeAt(end)

			if (!(after === 58 || before === 58 || (after === 40 && /(?:^|[^\w.$])OFFSET$/i.test(out)))) out += text.slice(index, end)

			index = end
		} else {
			out += text[index] ?? ""
			index++
		}
	}

	return out
}

// A range whose second end names its sheet again (S!L1:S!AO100000, 'S'!L1:'s'!AO100000): the engine reads it as one
// range of that sheet.
const SECOND_SHEET = /!\$?[A-Za-z]{1,3}\$?\d+:(?:'|[\p{L}_])/u
const SHEET_ENDS =
	/(?:'((?:[^']|'')*)'|([\p{L}_][\p{L}\p{N}_.]*))!(\$?[A-Za-z]{1,3}\$?\d+):(?:'((?:[^']|'')*)'|([\p{L}_][\p{L}\p{N}_.]*))!(?=\$?[A-Za-z]{1,3}\$?\d+(?![\w.$(!]))/uy

// The text with such a range written with the sheet at its first end alone, outside string literals and brackets, so
// the size bounds (formulaInputs) read it as one block.
function sameSheetEnds(text: string): string {
	if (!SECOND_SHEET.test(text)) return text

	let out = ""
	let index = 0

	while (index < text.length) {
		const code = text.charCodeAt(index)

		if (code === APOSTROPHE || (isWordChar(code) && !isWordChar(text.charCodeAt(index - 1)))) {
			SHEET_ENDS.lastIndex = index

			const match = SHEET_ENDS.exec(text)

			if (match !== null) {
				const first = match[1] === undefined ? (match[2] ?? "") : match[1].replaceAll("''", "'")
				const last = match[4] === undefined ? (match[5] ?? "") : match[4].replaceAll("''", "'")

				if (first.toUpperCase() === last.toUpperCase()) {
					const firstEnd = (match[1] === undefined ? (match[2] ?? "").length : match[1].length + 2) + (match[3] ?? "").length + 2

					out += text.slice(index, index + firstEnd)
					index = SHEET_ENDS.lastIndex

					continue
				}
			}
		}

		if (code === QUOTE || code === APOSTROPHE || code === BRACKET_OPEN) {
			const end = code === BRACKET_OPEN ? skipBracket(text, index) : skipQuoted(text, index, code)

			out += text.slice(index, end)
			index = end
		} else if (isWordChar(code)) {
			const end = readWord(text, index)

			out += text.slice(index, end)
			index = end
		} else {
			out += text[index] ?? ""
			index++
		}
	}

	return out
}

// A formula that may hold an intersection or a union of references.
const REFERENCE_OPERATOR = /[\w$] +[^\s,)&+\-*/^=<>%]|[(,]\s*\(/

// The reference operators the engine has none of, rewritten where the text tells what they give: an intersection of
// literal references as the reference to the cells both hold (#NULL! when none), a union given whole to a function
// reading its references alike (SUM, AREAS) as those references.
function referenceOperators(formula: string): string {
	return REFERENCE_OPERATOR.test(formula) ? unions(intersected(formulaParts(formula))) : formula
}

// A backslash HyperFormula's lexer would read as escaping what follows it, where that ends the literal (the quote) or
// cannot be escaped (a line's end): the last of an odd run.
const ESCAPING_BACKSLASH = /(?<!\\)(?:\\\\)*\\(?=$|[\n\r\u2028\u2029])/g

// A string literal as HyperFormula reads it: Excel escapes a quote by doubling it and nothing by a backslash, HyperFormula
// the other way round, so a doubled quote is spelled with CHAR(34) and an escaping backslash with CHAR(92).
function engineLiteral(literal: string): string {
	const inner = literal.slice(1, -1)
	const backslashes = inner.includes("\\")

	if (!backslashes && !inner.includes('""')) return literal

	const terms: string[] = []

	inner.split('""').forEach((piece, at) => {
		let from = 0

		if (at > 0) terms.push("CHAR(34)")

		if (backslashes) {
			for (const match of piece.matchAll(ESCAPING_BACKSLASH)) {
				const end = match.index + match[0].length - 1

				if (end > from) terms.push(`"${piece.slice(from, end)}"`)

				terms.push("CHAR(92)")
				from = end + 1
			}
		}

		if (from === 0 || from < piece.length) terms.push(`"${piece.slice(from)}"`)
	})

	return terms.length === 1 && terms[0] === literal ? literal : `(${terms.join("&")})`
}

// Excel formula text as HyperFormula reads it, where only the spelling differs: function names lose the
// _xlfn./_xlws. prefixes files store for newer functions, TRUE and FALSE become the functions HyperFormula
// has for them, exponents take a lower-case "e", a doubled quote or an escaping backslash in a string literal is spelled
// with CHAR (engineLiteral; inside an array constant, which holds no call, it is left to fail), and calls that evaluate
// arrays are wrapped in ARRAYFORMULA. Intersections and unions of references are rewritten where the text tells what they
// give (referenceOperators). What HyperFormula still cannot read (other intersections and unions, structured and external
// references) fails to parse there, and the caller keeps the file's own result. A defined name in `aliases` (upper case)
// is spelled as its alias: the engine reads some names Excel takes (CustomCost1, R2D2) as references.
export function engineFormula(written: string, aliases?: ReadonlyMap<string, string>, lambdas?: ReadonlySet<string>): string {
	const source = referenceOperators(rangeSpacing(written))
	const trimmed = /_xlfn\._TRO_/i.test(source) ? engineTrimReferences(source) : source
	const formula = DYNAMIC_REFERENCE.test(trimmed) ? dynamicReferences(trimmed) : trimmed
	let text = ""
	let braces = 0
	let index = 0
	// Per open parenthesis: whether it opened a call wrapped in ARRAYFORMULA, which closes with it, and for a call
	// taking criteria, which argument is being written and whether it is wrapped in CRITERION_FUNCTION.
	const opened: {
		wrap: boolean
		criteria: ((index: number) => boolean) | null
		arg: number
		braces: number
		criterion: boolean
		// Where a LAMBDA call's text starts, should it be called in place (LAMBDA(x,x)(1)).
		lambda: number
	}[] = []
	let wrapNext = false
	// The next "(" opens the values of a LAMBDA called through CALL_FUNCTION, which has opened already.
	let callNext = false
	let lambdaNext = -1
	let criteriaNext: ((index: number) => boolean) | null = null

	while (index < formula.length) {
		const code = formula.charCodeAt(index)

		if (code === QUOTE) {
			const end = skipQuoted(formula, index, QUOTE)
			const literal = formula.slice(index, end)

			text += braces === 0 && literal.length > 2 ? engineLiteral(literal) : literal
			index = end
		} else if (code === APOSTROPHE) {
			const end = skipQuoted(formula, index, APOSTROPHE)

			text += formula.slice(index, end)
			index = end
		} else if (code === BRACKET_OPEN) {
			const end = skipBracket(formula, index)

			text += formula.slice(index, end)
			index = end
		} else if (code === HASH) {
			const end = skipError(formula, index)

			text += formula.slice(index, end)
			index = end
		} else if (isWordChar(code)) {
			const end = readWord(formula, index)
			const word = formula.slice(index, end)
			const next = formula.charCodeAt(end)

			// A number starts with a digit or a point; only those are read for an exponent.
			const numeric = (code >= 48 && code <= 57) || code === 46

			if (next === 40 && (isParameter(word) || lambdas?.has(word.toUpperCase()) === true)) {
				// A call of a LET or LAMBDA name (_xlpm.f(1)) or of a defined name holding a LAMBDA (MyFn(1)), which the
				// engine reads as an unknown function.
				text += `${CALL_FUNCTION}(${isParameter(word) ? word : (aliases?.get(word.toUpperCase()) ?? word)}`
				callNext = true
			} else if (next === 40) {
				const bare = code === 95 ? bareFunctionName(word) : word
				const name = ENGINE_SPELLED.get(bare.toUpperCase()) ?? OPENDOCUMENT_SPELLED.get(bare.toUpperCase()) ?? bare

				wrapNext = ARRAY_ARGUMENTS.has(name.toUpperCase())
				criteriaNext = CRITERIA.get(name.toUpperCase()) ?? null
				lambdaNext = name.toUpperCase() === "LAMBDA" ? text.length : -1
				text += wrapNext ? `ARRAYFORMULA(${name}` : name
			} else if (numeric && (next === 43 || next === 45) && /^(\d+\.?\d*|\.\d+)E$/i.test(word)) {
				text += `${word.slice(0, -1)}e`
			} else if (numeric && /^(\d+\.?\d*|\.\d+)E\d+$/i.test(word)) {
				text += word.replace(/E/i, "e")
			} else if (next === 33) {
				// HyperFormula reads only plain ASCII sheet names unquoted (not 数据!A1, not Q1.2024!A1). A 3-D reference's
				// first sheet (Jan:Mar!A1) is quoted with the last ('Jan:Mar'!A1), as one prefix.
				const start = formula.charCodeAt(index - 1) === 58 ? SPAN_START.exec(text)?.[1] : undefined
				// A cell before the colon (A1:Mar!B2) is a range's start, which no sheet name unquoted can be.
				const first = start === undefined || /^[A-Za-z]{1,3}[0-9]+$/.test(start) ? undefined : start

				text =
					first === undefined
						? `${text}'${word.replaceAll("'", "''")}'`
						: `${text.slice(0, text.length - first.length - 1)}'${first}:${word}'`
			} else if (next !== 58 && (word.length === 4 || word.length === 5) && /^(TRUE|FALSE)$/i.test(word)) {
				text += `${word}()`
			} else {
				// A word on either side of ":" is a column of a range (AA:AA), never a name.
				const column = next === 58 || formula.charCodeAt(index - 1) === 58

				text += !numeric && !column && aliases !== undefined && aliases.size > 0 ? (aliases.get(word.toUpperCase()) ?? word) : word
			}

			index = end
		} else {
			if (code === 123) braces++
			if (code === 125) braces--

			const frame = opened.at(-1)

			// The end of a criteria argument.
			if ((code === 41 || (code === 44 && frame?.braces === braces)) && frame?.criterion === true) {
				text += ")"
				frame.criterion = false
			}

			// The values of a LAMBDA called follow the LAMBDA as CALL_FUNCTION's next arguments.
			if (code === 40 && callNext) text += nextCode(formula, index + 1) === 41 ? "" : ","
			else text += formula[index] ?? ""

			if (code === 40) {
				const criteria = criteriaNext
				const criterion = criteria?.(0) === true

				opened.push({ wrap: wrapNext, criteria, arg: 0, braces, criterion, lambda: callNext ? -1 : lambdaNext })
				callNext = false
				lambdaNext = -1

				if (criterion) text += `${CRITERION_FUNCTION}(`

				wrapNext = false
				criteriaNext = null
			} else if (code === 44 && frame !== undefined && frame.criteria !== null && frame.braces === braces) {
				frame.arg++
				frame.criterion = frame.criteria(frame.arg)

				if (frame.criterion) text += `${CRITERION_FUNCTION}(`
			} else if (code === 41) {
				const closed = opened.pop()

				if (closed?.wrap === true) text += ")"

				// A LAMBDA called in place: LAMBDA(x,x)(1) is CALL_FUNCTION(LAMBDA(x,x),1).
				if (closed !== undefined && closed.lambda >= 0 && nextCode(formula, index + 1) === 40) {
					text = `${text.slice(0, closed.lambda)}${CALL_FUNCTION}(${text.slice(closed.lambda)}`
					callNext = true
				}
			}

			index++
		}
	}

	return sameSheetEnds(text)
}

// The criteria arguments of the functions that take them, by position from 0. Each is given to the engine through
// CRITERION_FUNCTION, which reads an empty cell as 0 as Excel does.
const CRITERIA: ReadonlyMap<string, (index: number) => boolean> = new Map([
	["COUNTIF", (index: number) => index === 1],
	["SUMIF", (index: number) => index === 1],
	["AVERAGEIF", (index: number) => index === 1],
	["COUNTIFS", (index: number) => index % 2 === 1],
	["SUMIFS", (index: number) => index >= 2 && index % 2 === 0],
	["AVERAGEIFS", (index: number) => index >= 2 && index % 2 === 0],
	["MAXIFS", (index: number) => index >= 2 && index % 2 === 0],
	["MINIFS", (index: number) => index >= 2 && index % 2 === 0]
])
