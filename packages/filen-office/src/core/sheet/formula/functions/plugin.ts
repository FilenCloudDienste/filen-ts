import { ISO_1900, type DateBase } from "../../numfmt/date"
import { NUMFMT_EN_US, type NumFmtLocale } from "../../numfmt/locale"
import { textNumberParser } from "../../input/locale"
import type { SheetLocale } from "../../protocol"
import { parserLocale } from "../textDates"
import {
	ArraySize,
	CellError,
	EmptyValue,
	ErrorType,
	FunctionArgumentType,
	FunctionPlugin,
	HyperFormula,
	SimpleRangeValue,
	type ConfigParams,
	type FunctionArgument,
	type SimpleCellAddress
} from "hyperformula"
import { wildcardMatcher } from "../../find/match"
import { CALL_FUNCTION, INDEX_REFERENCE_FUNCTION } from "../../functions/engineNames"
import { MAX_COLUMNS, MAX_ROWS } from "../../model/model"
import { foldSigma } from "../../../text/unitFold"
import type { IndirectRead } from "./indirect"
import { ARRAY_RESULTS, MAX_ARRAY_CELLS, MAX_RANGE_CELLS } from "../../refs/formulaRefs"

// The engine's plugin types, read from the plugin class (HyperFormula does not export them by name).
type RunFunction = FunctionPlugin["runFunction"]
export type PluginAst = Parameters<RunFunction>[0][number]
export type PluginState = Parameters<RunFunction>[1]
export type PluginValue = ReturnType<FunctionPlugin["evaluateAst"]>
export type PluginScalar = Exclude<PluginValue, SimpleRangeValue>
export type PluginRange = NonNullable<SimpleRangeValue["range"]>
type Helper = FunctionPlugin["arithmeticHelper"]
type Interpreter = ConstructorParameters<typeof FunctionPlugin>[0]

// A function call as the engine hands it to a plugin method.
export interface PluginCall {
	readonly args: PluginAst[]
	readonly procedureName: string
}

// Whether a row of a sheet (the engine's sheet id) is shown, hidden, or hidden by a filter, as the engine running now
// says (formulaEngine.ts sets it around every calculation).
export const ROW_SHOWN = 0
export const ROW_HIDDEN = 1
export const ROW_FILTERED = 2

export type RowState = (sheet: number, row: number) => number

let rowState: RowState | null = null

// Tells one calculation from the next: what a function keeps of the cells it read holds for one alone, whose cells are
// each calculated before what reads them, once. Another begins with every run of an engine's work and every
// recalculation in it (iteration.ts), and where cells take other values within one (a circle's, a data table's).
let calculation = 0

export function newCalculation(): void {
	calculation++
}

export function currentCalculation(): number {
	return calculation
}

export function withRowState<T>(state: RowState | null, work: () => T): T {
	const previous = rowState

	rowState = state
	newCalculation()

	try {
		return work()
	} finally {
		rowState = previous
		newCalculation()
	}
}

export function rowStateOf(sheet: number, row: number): number {
	return rowState === null ? ROW_SHOWN : rowState(sheet, row)
}

// The metadata of a function whose arguments are read as arrays, the function called once on them whole.
export const ARRAY_ARGUMENTS = { enableArrayArithmeticForArguments: true, vectorizationForbidden: true } as const

// An argument's syntax inside any parentheses around it.
export function unwrap(ast: PluginAst): PluginAst {
	let node = ast

	while (node.type === ("PARENTHESES" as PluginAst["type"]) && "expression" in node) node = node.expression

	return node
}

export { MAX_RANGE_CELLS } from "../../refs/formulaRefs"

// The longest text a cell holds ("Excel specifications and limits"): longer results are #VALUE!.
export const MAX_TEXT = 32767

// The session's locale an engine reads text in (formula/textDates.ts parserLocale), from its config.
export function engineLocale(config: { readonly parseDateTime: ConfigParams["parseDateTime"] }): SheetLocale {
	return parserLocale(config.parseDateTime)
}

const shownLocales = new WeakMap<SheetLocale, NumFmtLocale>()

// What numbers and dates show in under `locale`, as the cells show them (xlsx/edit/document.ts formatOptions): its
// NumFmtLocale, else en-US's with its separators.
export function shownLocaleOf(locale: SheetLocale): NumFmtLocale {
	if (locale.numFmt !== undefined) return locale.numFmt

	let shown = shownLocales.get(locale)

	if (shown === undefined) {
		shown =
			locale.decimal === NUMFMT_EN_US.decimal && locale.group === NUMFMT_EN_US.group
				? NUMFMT_EN_US
				: { ...NUMFMT_EN_US, decimal: locale.decimal, group: locale.group }
		shownLocales.set(locale, shown)
	}

	return shown
}

// A number as text in a formula (""&A1): at most 15 significant digits, exponential from 1E+15 and below 1E-9, with
// the session locale's decimal separator (`decimal`), as Excel writes it and the locale's text reading reads it back.
export function numberText(value: number, decimal = "."): string {
	const text = generalText(value)

	return decimal === "." ? text : text.replace(".", decimal)
}

function generalText(value: number): string {
	if (value === 0 || !Number.isFinite(value)) return "0"

	const rounded = Number(value.toPrecision(15))
	// The decimal exponent from the number's own text: Math.log10 rounds 999999999999999 up to 15.
	const [mantissa = "0", power = "0"] = rounded.toExponential().split("e")
	const exponent = Number(power)

	if (exponent >= 15 || exponent < -9) {
		return `${mantissa}E${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`
	}

	return String(rounded).includes("e")
		? rounded.toFixed(Math.min(100, Math.max(0, 14 - exponent))).replace(/\.?0+$/, "")
		: String(rounded)
}

// A value as text, as & and the text functions read it: a number with the locale's decimal separator (numberText).
export function textOf(value: PluginScalar, decimal = "."): string | CellError {
	if (value instanceof CellError) return value
	if (value === EmptyValue) return ""
	if (typeof value === "string") return value
	if (typeof value === "boolean") return value ? "TRUE" : "FALSE"

	return numberText(rawNumber(value) ?? 0, decimal)
}

// The engine's helpers adjusted to Excel, once per engine (they are shared by every plugin of one engine).
const adjusted = new WeakSet<object>()

type Compared = PluginScalar
type ExcelHelper = {
	readonly config: {
		readonly parseDateTime: ConfigParams["parseDateTime"]
		readonly useWildcards: boolean
		readonly useRegularExpressions: boolean
		readonly matchWholeCell: boolean
	}
	compare(left: Compared, right: Compared): number
	stringCmp(left: string, right: string): number
	buildRegex(pattern: string, matchWholeCell?: boolean): EnginePattern
	normalizeString(text: string): string
}
// What the engine reads of the pattern buildRegex gives (its criteria matchers' test, SEARCH's exec index): a RegExp, or
// a wildcard walk in its place.
interface EnginePattern {
	test(text: string): boolean
	exec(text: string): { readonly index: number } | null
}
type ExcelInterpreter = { concatOp: (left: PluginScalar, right: PluginScalar) => PluginScalar }

// Where the engine's own coercion differs from Excel's, for every function and operator of one engine:
// - text that is empty ("" from a formula) is not a number, so ""*2 and ""+1 are #VALUE! (the engine read it as 0).
//   An empty cell still is 0;
// - text reads as a number as Excel reads it, in the session's locale (input/locale.ts textNumber): "1,000"*1 is 1000
//   in en-US and "1.000,5"*1 1000.5 in de-DE (the engine took only plain digits with "." and "$"). Dates and times
//   still read after it, through the engine's parseDateTime (formula/textDates.ts);
// - text compares as text: never equal to a number, after every number and before every logical value, even text
//   that reads as a date ("1/1/2020"=DATE(2020,1,1) is FALSE; the engine compared the date). =, <, SORT, UNIQUE and
//   the others compare through compare;
// - text is matched without regard to case with final sigma as sigma ("ΠΑΣ*" matches ΠΑΣΧΑ), which lower-casing alone
//   writes by the letters around it;
// - a wildcard ? is exactly one character (the engine's matched none too) and every other character of a pattern is
//   itself ("a|c" was an alternation): COUNTIF and the other criteria, SEARCH, XLOOKUP's match_mode 2. Matched by a
//   linear walk (find/match.ts wildcardMatcher), not the engine's regular expression, whose backtracking a pattern of
//   a few stars over a long text never finishes;
// - & turns a number into its General text (numberText, with the locale's decimal separator; the engine's gave all 17
//   digits) and gives #VALUE! past MAX_TEXT characters.
function adjustToExcel(interpreter: Interpreter, helper: Helper): void {
	if (adjusted.has(helper)) return

	adjusted.add(helper)

	const coerce = helper.coerceNonDateScalarToMaybeNumber.bind(helper)
	const excel = helper as unknown as ExcelHelper
	const config = excel.config
	const locale = engineLocale(config)
	const read = textNumberParser(locale)

	helper.coerceNonDateScalarToMaybeNumber = arg => (typeof arg === "string" ? (arg === "" ? undefined : read(arg)) : coerce(arg))

	const compare = excel.compare.bind(excel)
	const text = excel.stringCmp.bind(excel)

	excel.compare = (left, right) => {
		if (typeof left === "string") {
			if (typeof right === "string") return text(left, right)

			return right === EmptyValue ? text(left, "") : typeof right === "boolean" ? -1 : 1
		}

		if (typeof right === "string") return left === EmptyValue ? text("", right) : typeof left === "boolean" ? 1 : -1

		return compare(left, right)
	}

	const normalize = excel.normalizeString.bind(excel)

	excel.normalizeString = text => foldSigma(normalize(text))

	const buildRegex = excel.buildRegex.bind(excel)

	excel.buildRegex = (pattern, matchWholeCell = true) => {
		if (config.useRegularExpressions || !config.useWildcards) return buildRegex(pattern, matchWholeCell)

		// The text the engine tests is normalized as the pattern is (or lower-cased and folded alone, SEARCH's): compared as
		// it stands.
		const matcher = wildcardMatcher(excel.normalizeString(pattern), true)
		const whole = config.matchWholeCell && matchWholeCell

		return {
			test: text => matcher.test(text, whole),
			exec: text => {
				const index = whole ? (matcher.test(text, true) ? 0 : -1) : matcher.search(text, 0)

				return index < 0 ? null : { index }
			}
		}
	}

	;(interpreter as unknown as ExcelInterpreter).concatOp = (left, right) => {
		const first = textOf(left, locale.decimal)

		if (first instanceof CellError) return first

		const second = textOf(right, locale.decimal)

		if (second instanceof CellError) return second

		return first.length + second.length > MAX_TEXT ? valueError() : first + second
	}
}

// A range given for one value, blank where the formula's own cell of it lies past where the engine ends reading a whole
// column or row: the engine takes the value there from what it read, and fails.
function ownCell(value: unknown, state: PluginState): unknown {
	if (!(value instanceof SimpleRangeValue) || value.range === undefined || value.range.sheet !== state.formulaAddress.sheet) return value

	const { start, end } = value.range
	const { row, col } = state.formulaAddress
	const past =
		start.col === end.col
			? row <= end.row && row - start.row >= value.height()
			: start.row === end.row && col <= end.col && col - start.col >= value.width()

	return past ? EmptyValue : value
}

let textInstalled = false

// The engine's own text functions as Excel's, once: a number argument read as its General text (numberText, in the
// engine's locale; the engine's gave all 17 digits), REPT past MAX_TEXT characters #VALUE! before it builds the text,
// SEARCH with final sigma as sigma (adjustToExcel).
function installExcelText(): void {
	if (textInstalled) return

	textInstalled = true

	const SCALAR: FunctionArgument = { argumentType: FunctionArgumentType.SCALAR }
	type Coerce = (this: FunctionPlugin, arg: unknown, type: FunctionArgument, state: PluginState) => unknown
	const plugin = FunctionPlugin.prototype as unknown as { coerceToType: Coerce }
	const single = plugin.coerceToType
	const coerce: Coerce = function (arg, type, state) {
		const whole = type.argumentType === FunctionArgumentType.RANGE || type.argumentType === FunctionArgumentType.ANY

		return single.call(this, whole ? arg : ownCell(arg, state), type, state)
	}

	plugin.coerceToType = function (arg, type, state) {
		if (type.argumentType !== FunctionArgumentType.STRING) return coerce.call(this, arg, type, state)

		const value = arg instanceof SimpleRangeValue ? coerce.call(this, arg, SCALAR, state) : arg

		return value === undefined ? undefined : textOf(value as PluginScalar, engineLocale(this.config).decimal)
	}

	const text = HyperFormula.getFunctionPlugin("REPT")?.prototype as unknown as
		| {
				flattenArgToStrings?: (this: FunctionPlugin, arg: PluginValue) => string[] | CellError
				rept?: (this: FunctionPlugin, ast: PluginCall, state: PluginState) => unknown
				search?: (this: FunctionPlugin, ast: PluginCall, state: PluginState) => unknown
		  }
		| undefined

	if (text === undefined) throw new Error("No REPT")

	// TEXTJOIN's delimiters and texts.
	text.flattenArgToStrings = function (arg) {
		const decimal = engineLocale(this.config).decimal
		const out: string[] = []

		for (const value of arg instanceof SimpleRangeValue ? arg.valuesFromTopLeftCorner() : [arg]) {
			// The engine types the empty value as any symbol.
			const item = textOf(value as PluginScalar, decimal)

			if (item instanceof CellError) return item

			out.push(item)
		}

		return out
	}

	text.rept = function (ast, state) {
		return this.runFunction(ast.args, state, this.metadata("REPT"), (repeated: string, count: number) => {
			if (count < 0) return valueError()

			const times = Math.trunc(count)

			// NaN (0 × an infinite count) is out of range too.
			return repeated.length * times <= MAX_TEXT ? repeated.repeat(times) : valueError()
		})
	}

	text.search = function (ast, state) {
		return this.runFunction(ast.args, state, this.metadata("SEARCH"), (pattern: string, searched: string, from: number) => {
			if (from < 1 || from > searched.length) return valueError()

			const helper = this.arithmeticHelper
			const needle = foldSigma(pattern.toLowerCase())
			const folded = foldSigma(searched.substring(from - 1).toLowerCase())
			const index = helper.requiresRegex(needle) ? helper.searchString(needle, folded) : folded.indexOf(needle)

			return index < 0 ? valueError() : index + from
		})
	}

	// Every result the engine's functions give through runFunction, one cell of a lifted call each.
	type Wrap = (this: FunctionPlugin, value: unknown, ...rest: unknown[]) => unknown
	const result = FunctionPlugin.prototype as unknown as { returnNumberWrapper: Wrap }
	const wrapNumber = result.returnNumberWrapper

	result.returnNumberWrapper = function (value, ...rest) {
		return typeof value === "string" && value.length > MAX_TEXT ? valueError() : wrapNumber.call(this, value, ...rest)
	}
}

let sequenceInstalled = false

// The engine's SEQUENCE refusing more than MAX_ARRAY_CELLS cells (#VALUE!) before it builds any, once. A cell formula's
// sizes are bounded in its text (refs/formulaRefs.ts boundArraySizes), but a defined name's expression reaches the
// engine as written, so SEQUENCE(3000,3000) behind a name would build all nine million. Otherwise as the engine's:
// sizes truncated, below 1 or past the sheet #VALUE!, row by row from start in steps of step.
function installSequenceCap(): void {
	if (sequenceInstalled) return

	sequenceInstalled = true

	const sequence = HyperFormula.getFunctionPlugin("SEQUENCE")?.prototype as unknown as
		| { sequence?: (this: FunctionPlugin, ast: PluginCall, state: PluginState) => unknown }
		| undefined

	if (sequence === undefined) throw new Error("No SEQUENCE")

	sequence.sequence = function (ast, state) {
		return this.runFunction(ast.args, state, this.metadata("SEQUENCE"), (rows: number, cols: number, start: number, step: number) => {
			const height = Math.trunc(rows)
			const width = Math.trunc(cols)

			// NaN fails the first test; an infinite size the cell count.
			if (!(height >= 1 && width >= 1) || height * width > MAX_ARRAY_CELLS) return valueError()
			if (height > this.config.maxRows || width > this.config.maxColumns) return valueError()

			return SimpleRangeValue.onlyNumbers(
				Array.from({ length: height }, (_, row) => Array.from({ length: width }, (_, col) => start + (row * width + col) * step))
			)
		})
	}
}

// Every plugin of the app's own: the engine it runs in coerces as Excel does (adjustToExcel).
export abstract class SheetFunctionPlugin extends FunctionPlugin {
	constructor(interpreter: Interpreter) {
		super(interpreter)
		adjustToExcel(interpreter, this.arithmeticHelper)
	}

	// A number from a value as the engine coerces one (#VALUE! for text that reads as none).
	protected numberOf(value: PluginScalar): number | CellError {
		const number = this.coerceScalarToNumberOrError(value)

		return number instanceof CellError ? number : typeof number === "number" ? number : number.val
	}

	// The formula text of a cell, or undefined for a cell without one.
	protected formulaAt(address: SimpleCellAddress): string | undefined {
		return this.serialization.getCellFormula(address)
	}

	// The area an argument refers to (referenceArea).
	protected referenceArea(ast: PluginAst, state: PluginState): IndirectRead | CellError | null {
		return referenceArea(this, ast, state)
	}
}

// The engine's plugin members following a reference reads (protected on the class), on any plugin's instance.
interface ReferencePlugin {
	evaluateAst(ast: PluginAst, state: PluginState): PluginValue
	readonly interpreter: unknown
	readonly arithmeticHelper: Helper
}

// A name defined in terms of another, followed this far at most (a circle of names ends here).
const MAX_NAME_DEPTH = 16

// The parts of the engine's plugin instance a defined name is looked up with (protected on the class).
export interface NameHost {
	readonly interpreter: {
		readonly namedExpressions: {
			nearestNamedExpression(name: string, sheet: number): { readonly address: SimpleCellAddress } | undefined
		}
	}
	readonly dependencyGraph: {
		readonly addressMapping: { getCell(address: SimpleCellAddress): object | undefined }
		readonly lazilyTransformingAstService: unknown
		readonly graph: {
			hasNode(node: object): boolean
			addEdge(from: object, to: object): void
		}
	}
}

// The expression of the defined name `ast` is (in parentheses or not), as the engine holds it now (moved with the rows
// and columns inserted and removed), names it is defined by followed, and the vertex of the name it is the expression
// of; null for anything else. A name holds absolute references alone (the engine refuses others), which read the same
// from any cell.
export function nameExpression(host: NameHost, ast: PluginAst, sheet: number): { expression: PluginAst; vertex: object } | null {
	let node = unwrap(ast) as PluginAst & { readonly expressionName?: string }
	let vertex: object | undefined

	for (let depth = 0; depth < MAX_NAME_DEPTH && node.type === ("NAMED_EXPRESSION" as PluginAst["type"]); depth++) {
		const found =
			node.expressionName === undefined
				? undefined
				: host.interpreter.namedExpressions.nearestNamedExpression(node.expressionName, sheet)
		const formula =
			found === undefined
				? undefined
				: (host.dependencyGraph.addressMapping.getCell(found.address) as { getFormula?: unknown } | undefined)

		if (formula === undefined || typeof formula.getFormula !== "function") return null

		vertex = formula
		node = unwrap(
			(formula.getFormula as (service: unknown) => PluginAst).call(formula, host.dependencyGraph.lazilyTransformingAstService)
		)
	}

	return vertex === undefined || node.type === ("NAMED_EXPRESSION" as PluginAst["type"]) ? null : { expression: node, vertex }
}

// The area an argument refers to: a cell's read from its syntax (its value is not what is wanted), a function that
// gives a reference (support.microsoft.com "Using references in formulas": IF, IFS, SWITCH, CHOOSE, XLOOKUP and INDEX
// give one of their reference arguments, or a part of one) followed to it, a defined name to its expression where its
// value is one cell's (the engine keeps no more of it), anything else evaluated; an error it
// gives as it is, null for no reference. A whole column (row) ends at the grid's last row (column). The value calculated
// where it is no reference is left in `seen`. Any plugin's instance reads it (its members are the engine's own).
export function referenceArea(
	plugin: object,
	ast: PluginAst,
	state: PluginState,
	seen?: { value?: PluginValue },
	depth = 0
): IndirectRead | CellError | null {
	const host = plugin as ReferencePlugin
	const node = unwrap(ast) as PluginAst & {
		readonly reference?: { toSimpleCellAddress(base: SimpleCellAddress): SimpleCellAddress }
		readonly procedureName?: string
	}

	if (node.type === ("CELL_REFERENCE" as PluginAst["type"]) && node.reference !== undefined) {
		const at = node.reference.toSimpleCellAddress(state.formulaAddress)

		return at.row < 0 || at.col < 0
			? refError()
			: { sheet: at.sheet, startRow: at.row, startCol: at.col, endRow: at.row, endCol: at.col }
	}

	let evaluated = node

	if (node.type === ("FUNCTION_CALL" as PluginAst["type"]) && depth < MAX_REFERENCE_DEPTH) {
		const call = node as unknown as PluginCall

		if (call.procedureName === "XLOOKUP") return lookupArea(host, call, state, depth)

		// INDEX's value form reads out a single cell's value: its reference form gives the cell.
		if (call.procedureName === "INDEX") evaluated = { ...node, procedureName: INDEX_REFERENCE_FUNCTION }
		else {
			const chosen = chosenArgument(host, call, state)

			if (chosen instanceof CellError || chosen === null) return chosen
			if (chosen !== undefined) return referenceArea(host, chosen, state, seen, depth + 1)
		}
	}

	// Unwrapped: evaluateAst gives a one-cell reference's value, no longer the reference.
	const value = (host.interpreter as RawEvaluation).evaluateAstWithoutPostprocessing(evaluated, state)

	if (!(value instanceof SimpleRangeValue) && depth < MAX_REFERENCE_DEPTH) {
		const named = nameExpression(plugin as NameHost, node, state.formulaAddress.sheet)

		if (named !== null) {
			const area = referenceArea(host, named.expression, state, seen, depth + 1)

			// An expression calculating an array fails outside the name (FILTER, SEQUENCE): the name's value stands.
			if (value instanceof CellError || (area !== null && !(area instanceof CellError))) return area
			if (seen !== undefined) seen.value = value

			return null
		}
	}

	if (value instanceof CellError) return value

	if (!(value instanceof SimpleRangeValue) || value.range === undefined) {
		if (seen !== undefined) seen.value = value

		return null
	}

	const range = value.range

	return {
		sheet: range.sheet,
		startRow: range.start.row,
		startCol: range.start.col,
		endRow: range.end.row === Number.POSITIVE_INFINITY ? MAX_ROWS - 1 : range.end.row,
		endCol: range.end.col === Number.POSITIVE_INFINITY ? MAX_COLUMNS - 1 : range.end.col
	}
}

// The argument IF, IFS, SWITCH or CHOOSE gives as its result, its other arguments calculated as it reads them; null
// where that is no argument (IF's omitted value_if_false, an array test or selector), an error a test or selector
// gives, undefined for any other function.
export function chosenArgument(plugin: object, call: PluginCall, state: PluginState): PluginAst | CellError | null | undefined {
	const host = plugin as ReferencePlugin
	const args = call.args

	if (call.procedureName === "IFS") {
		for (let index = 0; index + 1 < args.length; index += 2) {
			const test = host.evaluateAst(args[index] as PluginAst, state)

			if (test instanceof SimpleRangeValue) return null

			// The engine's IFS takes no text for a test, as Excel's.
			const met = typeof test === "string" ? undefined : truthOf(test)

			if (met instanceof CellError) return met
			if (met === undefined) return valueError()
			if (met) return args[index + 1] ?? null
		}

		return naError()
	}

	const read: PluginValue[] = []
	const values = new Proxy(read, {
		get: (target, key, receiver) => {
			if (key === "length") return args.length
			if (typeof key !== "string" || !/^\d+$/.test(key)) return Reflect.get(target, key, receiver)

			const position = Number(key)
			const arg = args[position]

			if (arg === undefined) return undefined

			target[position] ??= host.evaluateAst(arg, state)

			return target[position]
		}
	})
	const passed = passedArgument(call.procedureName, values, host.arithmeticHelper)

	return typeof passed === "number" ? (args[passed] ?? null) : passed
}

// XLOOKUP(lookup_value, lookup_array, return_array, [if_not_found], [match_mode], [search_mode]): the row (or column)
// of return_array where XMATCH finds the value in lookup_array, as a reference; if_not_found followed where it finds
// none. Null where return_array is no reference or the value is an array.
function lookupArea(host: ReferencePlugin, call: PluginCall, state: PluginState, depth: number): IndirectRead | CellError | null {
	const [key, lookup, result, notFound, matchMode, searchMode] = call.args

	if (key === undefined || lookup === undefined || result === undefined || call.args.length > 6) return valueError()

	const area = referenceArea(host, result, state, undefined, depth + 1)

	if (area === null || area instanceof CellError) return area

	const searched = referenceArea(host, lookup, state, undefined, depth + 1)
	let height: number
	let width: number

	if (searched instanceof CellError) return searched

	if (searched === null) {
		const value = host.evaluateAst(lookup, state)

		if (value instanceof CellError) return value
		if (!(value instanceof SimpleRangeValue)) return valueError()

		height = value.height()
		width = value.width()
	} else {
		height = searched.endRow - searched.startRow + 1
		width = searched.endCol - searched.startCol + 1
	}

	const across = height === 1 && width > 1

	if (across ? area.endCol - area.startCol + 1 !== width : area.endRow - area.startRow + 1 !== height) return valueError()

	const empty = { type: "EMPTY" } as PluginAst
	const found = (host.interpreter as RawEvaluation).evaluateAstWithoutPostprocessing(
		{
			...(call as unknown as PluginAst),
			procedureName: "XMATCH",
			args: [key, lookup, matchMode ?? empty, searchMode ?? empty]
		} as PluginAst,
		state
	)

	if (found instanceof CellError) {
		const missing = found.type === ErrorType.NA && notFound !== undefined && notFound.type !== ("EMPTY" as PluginAst["type"])

		return missing ? referenceArea(host, notFound, state, undefined, depth + 1) : found
	}

	if (typeof found !== "number") return null

	const at = found - 1

	return across
		? { ...area, startCol: area.startCol + at, endCol: area.startCol + at }
		: { ...area, startRow: area.startRow + at, endRow: area.startRow + at }
}

// How deeply reference-giving functions are followed inside one another.
const MAX_REFERENCE_DEPTH = 64

// Thrown to unwind a calculation part-way, to be calculated again (functions/lambda.ts): never a cell's error.
export class EvaluationSuspended extends Error {}

// Whether the engine failed on a function giving a range or an array for each value of an array (INDIRECT({"A1","A2"})),
// which it puts into no one array (its FunctionPlugin.runFunction).
export function isArrayOfArrays(error: unknown): boolean {
	return error instanceof Error && error.message === "Function returning array cannot be vectorized."
}

// The error a function's JavaScript failure gives its cell: a number out of what JavaScript can work with (a
// RangeError: digits, lengths, a call stack too deep; SpiderMonkey's InternalError for "too much recursion") is #NUM!,
// an array of arrays keeps the file's result (unmodeledError), anything else #VALUE!. The engine would let it escape the calculation and fail every later edit of the workbook.
function thrown(error: unknown): CellError {
	if (error instanceof CellError) return error
	if (error instanceof EvaluationSuspended) throw error
	if (isArrayOfArrays(error)) return unmodeledError()

	const tooLarge = error instanceof RangeError || (error instanceof Error && error.name === "InternalError")

	return new CellError(tooLarge ? ErrorType.NUM : ErrorType.VALUE)
}

const guarded = new WeakSet<object>()

type PluginMethod = (this: unknown, ...args: unknown[]) => unknown

// A condition as the engine's IF reads it: a logical value, its error, or undefined for text that is neither TRUE nor
// FALSE (empty text is FALSE).
export function truthOf(value: PluginScalar): boolean | CellError | undefined {
	if (value instanceof CellError || typeof value === "boolean") return value
	if (value === EmptyValue) return false
	if (typeof value === "string") {
		const upper = value.toUpperCase()

		return upper === "TRUE" ? true : upper === "FALSE" || upper === "" ? false : undefined
	}

	return (rawNumber(value) ?? 0) !== 0
}

type Comparable = Parameters<Helper["eq"]>[0]

// The arguments (by position) a selecting function's result is read from, given every argument's value; null where it
// may read any of them (an array among them lifts the call position by position). Excel calculates only these: the
// engine calculates every argument first, so an unmodeled error made in another one is not the result's.
type Picker = (values: readonly PluginValue[], helper: Helper) => readonly number[] | null

// Of the positions a selecting function read, the argument it gives as its result, given the number of arguments;
// undefined where it gives none (an error, no match).
type ResultOf = (used: readonly number[], count: number) => number | undefined

// The second position read: IF's value_if_true or value_if_false, CHOOSE's value.
const secondRead: ResultOf = used => (used.length === 2 ? used[1] : undefined)

// The selecting functions: what they read, and for those giving an argument whole (a reference it is passed on as a
// reference, support.microsoft.com "IF function", "CHOOSE function", "SWITCH function"), which.
const PICKERS: Readonly<Record<string, { readonly method: string; readonly pick: Picker; readonly result?: ResultOf }>> = {
	IF: {
		method: "conditionalIf",
		pick: values => {
			const taken = truthOf(values[0] as PluginScalar)

			return taken === true ? [0, 1] : taken === false ? [0, 2] : [0]
		},
		result: secondRead
	},
	IFERROR: { method: "iferror", pick: values => (values[0] instanceof CellError ? [0, 1] : [0]) },
	IFNA: { method: "ifna", pick: values => (values[0] instanceof CellError && values[0].type === ErrorType.NA ? [0, 1] : [0]) },
	CHOOSE: {
		method: "choose",
		pick: values => {
			const selector = values[0] as PluginScalar

			if (selector instanceof CellError) return [0]

			const index = typeof selector === "boolean" || typeof selector === "string" ? undefined : rawNumber(selector)

			if (index === undefined) return null

			const chosen = Math.trunc(index)

			return chosen >= 1 && chosen < values.length ? [0, chosen] : [0]
		},
		result: secondRead
	},
	SWITCH: {
		method: "switch",
		pick: (values, helper) => {
			const selector = values[0] as PluginScalar

			if (selector instanceof CellError) return [0]

			const used = [0]
			const raw = rawValue(selector) as Comparable
			let index = 1

			for (; index + 1 < values.length; index += 2) {
				const value = values[index] as PluginScalar

				used.push(index)

				if (value instanceof CellError) continue
				if (helper.eq(raw, value as Comparable)) return [...used, index + 1]
			}

			return index < values.length ? [...used, index] : used
		},
		// A matched value follows its case (an even position); the default is the last argument after the pairs. With
		// neither, the last position read is a case (odd, before the last).
		result: (used, count) => {
			const last = used.at(-1)

			return last !== undefined && last > 0 && (last % 2 === 0 || last === count - 1) ? last : undefined
		}
	}
}

// The argument (by position) a call of IF, CHOOSE or SWITCH gives whole as its result, from the values its other
// arguments read have (`values`, read on demand): undefined for any other function, null where a value it read is an
// array (the call is lifted position by position), an error where it gives no argument.
function passedArgument(name: string, values: readonly PluginValue[], helper: Helper): number | CellError | null | undefined {
	const selector = PICKERS[name]

	if (selector?.result === undefined) return undefined

	const used = selector.pick(values, helper)

	if (used === null) return null

	const at = selector.result(used, values.length)

	if (used.some(position => position !== at && values[position] instanceof SimpleRangeValue)) return null
	if (at !== undefined) return at

	const first = values[0]

	return first instanceof CellError ? first : name === "SWITCH" ? naError() : valueError()
}

// The calls of IF, IFS, CHOOSE, SWITCH, LET and a LAMBDA in each formula's syntax (the engine shares one between the
// cells holding it), each true where its result is a value, not passed on as a reference: the cell's value, in
// parentheses or not, through another one's result, or the first argument of the INDEX((formula),1,1) an ordinary
// formula with an array function is read through. A name or a parameter keeps a reference (functions/lambda.ts).
const VALUE_CALLS = new WeakMap<PluginAst, ReadonlyMap<PluginAst, boolean>>()

const SELECTING = new Set(["IF", "IFS", "CHOOSE", "SWITCH"])

// Whether `ast` is the INDEX((formula),1,1) an ordinary formula with an array function is read through.
function arrayResultWrapper(ast: PluginAst): boolean {
	const node = ast as unknown as Partial<PluginCall> & { readonly type: string }

	if (node.type !== "FUNCTION_CALL" || node.procedureName !== "INDEX" || node.args?.length !== 3) return false

	const [inner, row, col] = node.args as [PluginAst, PluginAst, PluginAst]
	const one = (arg: PluginAst) => arg.type === ("NUMBER" as PluginAst["type"]) && (arg as { readonly value?: unknown }).value === 1

	return inner.type === ("PARENTHESES" as PluginAst["type"]) && one(row) && one(col) && callsArrayResult(inner)
}

// Whether `ast` calls a function giving an array (ARRAY_RESULTS).
function callsArrayResult(ast: PluginAst): boolean {
	const stack: PluginAst[] = [ast]

	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		const call = node as unknown as Partial<PluginCall>

		if (node.type === ("FUNCTION_CALL" as PluginAst["type"]) && ARRAY_RESULTS.has(call.procedureName ?? "")) return true

		stack.push(...childrenOf(node))
	}

	return false
}

// A syntax node's operands.
export function childrenOf(ast: PluginAst): PluginAst[] {
	const node = ast as unknown as {
		readonly type: string
		readonly args?: readonly (PluginAst | readonly PluginAst[])[]
		readonly expression?: PluginAst
		readonly left?: PluginAst
		readonly right?: PluginAst
		readonly value?: unknown
	}
	const children: PluginAst[] = []

	if (node.type === "ARRAY") {
		for (const row of (node.args ?? []) as readonly (readonly PluginAst[])[]) children.push(...row)
	} else if (node.args !== undefined) children.push(...(node.args as readonly PluginAst[]))

	for (const child of [node.expression, node.left, node.right, node.value]) {
		if (typeof child === "object" && child !== null && "type" in child) children.push(child as PluginAst)
	}

	return children
}

// Whether a call's argument (by position, of `count`) is read as a value (VALUE_CALLS), `value` whether the call is.
function readAsValue(name: string, index: number, count: number, value: boolean): boolean {
	if (SELECTING.has(name)) return value
	if (name === "LET" || name === "LAMBDA") return value && index === count - 1

	return name === CALL_FUNCTION && value && index === 0
}

// VALUE_CALLS of a formula's syntax, `root` its whole formula.
function valueCalls(root: PluginAst): ReadonlyMap<PluginAst, boolean> {
	const cached = VALUE_CALLS.get(root)

	if (cached !== undefined) return cached

	const calls = new Map<PluginAst, boolean>()
	const stack: [PluginAst, boolean][] = [[root, true]]

	if (arrayResultWrapper(root)) stack[0] = [(root as unknown as PluginCall).args[0] as PluginAst, true]

	for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
		const [node, value] = entry

		if (node.type === ("PARENTHESES" as PluginAst["type"])) {
			stack.push([(node as unknown as { readonly expression: PluginAst }).expression, value])

			continue
		}

		if (node.type !== ("FUNCTION_CALL" as PluginAst["type"])) {
			for (const child of childrenOf(node)) stack.push([child, false])

			continue
		}

		const { args, procedureName } = node as unknown as PluginCall

		if (SELECTING.has(procedureName) || procedureName === "LET" || procedureName === CALL_FUNCTION) calls.set(node, value)

		args.forEach((arg, index) => stack.push([arg, readAsValue(procedureName, index, args.length, value)]))
	}

	VALUE_CALLS.set(root, calls)

	return calls
}

// Whether the reference a call of IF, CHOOSE or SWITCH gives is read as a value (VALUE_CALLS) in an ordinary (one-cell)
// formula: Excel then reads it as an ordinary formula does a range alone (implicit intersection, the engine's own IF,
// CHOOSE and SWITCH). A call outside the formula's own syntax (a named LAMBDA's body) gives a value too. Anywhere else
// the reference goes to what reads it: a function taking a range reads it whole, one taking a value (and an operator)
// intersects it.
function wholeFormula(ast: PluginCall, state: PluginState): boolean {
	return cellValue(ast, state) ?? true
}

// Whether the result of a call (VALUE_CALLS) is an ordinary formula's value; undefined for a call outside its syntax. Never
// in a defined name's expression (calculated on no sheet): the formula reading the name reads the reference.
export function cellValue(ast: PluginCall, state: PluginState): boolean | undefined {
	if (state.formulaAddress.sheet < 0) return false

	const vertex = state.formulaVertex as { readonly formula?: PluginAst; readonly array?: unknown } | undefined

	if (vertex?.formula === undefined || vertex.array !== undefined) return false

	return valueCalls(vertex.formula).get(ast as unknown as PluginAst)
}

// Whether a call is the whole of an ordinary (one-cell) formula, in parentheses or not. A defined name's is not: a name
// keeps every value of an array.
export function givesCell(ast: PluginCall, state: PluginState): boolean {
	const vertex = state.formulaVertex as { readonly formula?: PluginAst; readonly array?: unknown } | undefined

	if (vertex?.formula === undefined || vertex.array !== undefined || state.formulaAddress.sheet < 0) return false

	return unwrap(vertex.formula) === (ast as unknown as PluginAst)
}

// The engine's plugin members a selecting function's call reads (protected on the class).
interface SelectingPlugin {
	evaluateAst(ast: PluginAst, state: PluginState): PluginValue
	readonly arithmeticHelper: Helper
}

// A selecting function's call with each argument calculated once, here, so an unmodeled error made by an argument its
// result is not read from is set aside; the engine's own method then reads the values calculated.
// A reference IF, CHOOSE or SWITCH gives (IF(TRUE,A1:A3) is A1:A3, SUMIF(CHOOSE(2,A1:A2,B1:B2),">0") reads B1:B2) is given
// as the reference.
function selecting(run: PluginMethod, name: string, pick: Picker): PluginMethod {
	return function (this: unknown, ...args: unknown[]) {
		const plugin = this as SelectingPlugin
		const [ast, state] = args as [PluginCall, PluginState]
		const start = unmodeledMade
		const values: PluginValue[] = []
		const made: boolean[] = []

		for (const arg of ast.args) {
			const before = unmodeledMade

			values.push(plugin.evaluateAst(arg, state))
			made.push(unmodeledMade !== before)
		}

		const own = Object.prototype.hasOwnProperty.call(plugin, "evaluateAst") ? plugin.evaluateAst : undefined
		const evaluate = plugin.evaluateAst

		plugin.evaluateAst = (node, at) => {
			const position = ast.args.indexOf(node)

			return position === -1 ? evaluate.call(plugin, node, at) : (values[position] as PluginValue)
		}

		const passed =
			values.some(value => value instanceof SimpleRangeValue) && !wholeFormula(ast, state)
				? passedArgument(name, values, plugin.arithmeticHelper)
				: undefined
		const whole = typeof passed === "number" ? values[passed] : undefined

		try {
			return whole instanceof SimpleRangeValue && whole.range !== undefined ? whole : run.apply(this, args)
		} finally {
			if (own === undefined) Reflect.deleteProperty(plugin, "evaluateAst")
			else plugin.evaluateAst = own

			if (unmodeledMade !== start) {
				const used = values.some(value => value instanceof SimpleRangeValue) ? null : pick(values, plugin.arithmeticHelper)

				if (used !== null && !used.some(position => made[position] === true)) unmodeledMade = start
			}
		}
	}
}

// Every function the engine knows (its own and the app's, registered by now) gives a failure as its cell's error, and
// an unmodeled error made while it calculated as its result, so the formula keeps the file's result.
// The engine calls them by method name on each plugin class's instance, so each class's methods are wrapped, once.
// Text past MAX_TEXT characters is #VALUE! too. The engine's text functions are made Excel's first (installExcelText),
// and its SEQUENCE bounded (installSequenceCap).
export function guardFunctionPlugins(): void {
	installExcelText()
	installSequenceCap()

	for (const plugin of HyperFormula.getAllFunctionPlugins()) {
		const prototype = plugin.prototype as unknown as Record<string, unknown>

		for (const [functionName, definition] of Object.entries(plugin.implementedFunctions)) {
			const picker = PICKERS[functionName]

			for (const [name, failed, value] of [
				[definition.method, thrown, true],
				[
					definition.sizeOfResultArrayMethod,
					(error: unknown) => {
						if (error instanceof EvaluationSuspended) throw error

						return ArraySize.scalar()
					},
					false
				]
			] as const) {
				const method = name === undefined ? undefined : prototype[name]

				if (name === undefined || typeof method !== "function" || guarded.has(method)) continue

				const run =
					value && picker !== undefined && picker.method === name
						? selecting(method as PluginMethod, functionName, picker.pick)
						: (method as PluginMethod)
				const wrapped: PluginMethod = function (this: unknown, ...args: unknown[]) {
					const made = unmodeledMade
					let result: unknown

					try {
						result = run.apply(this, args)
						result = typeof result === "string" && result.length > MAX_TEXT ? valueError() : result

						if (value && result === UNTOLD) result = unmodeledError()
					} catch (error) {
						result = failed(error)
					}

					return value && unmodeledMade !== made && !isUnmodeled(result) ? unmodeledError() : result
				}

				guarded.add(wrapped)
				prototype[name] = wrapped
			}
		}
	}
}

// What work tracked (trackLifts) calculated over an array. `functions`: calls of the engine's functions lifted over one (a
// range or array where each takes one value, giving an array of its results: Excel's dynamic arrays, the engine's
// vectorization). `arrays`: those, operators, and ROW and COLUMN calls numbering more than one row or column.
// `arrayOnly`: of those, the ones not within a function that reads arrays in an ordinary formula too (SUMPRODUCT, LOOKUP);
// `blank`: whether one of them was given a blank cell among its array's. `made`: the arrays a function made of no range
// (madeArray).
interface Lifts {
	functions: number
	arrays: number
	arrayOnly: number
	blank: boolean
	made: number
}

// `within`: how many calls are being calculated that read arrays in an ordinary formula too, but for the ARRAYFORMULA the
// formula tracked is.
// `references`: whether the call last sized gives a result for each value of an array.
let lifting: { readonly lifts: Lifts; readonly made: boolean; within: number; references: boolean } | null = null

// Runs work calculating a formula (ARRAYFORMULA(...)), telling what it calculated over an array; without `made`,
// madeArray's arrays are errors to it.
export function trackLifts<T>(work: () => T, made = true): { readonly value: T; readonly lifts: Readonly<Lifts> } {
	const previous = lifting
	const lifts: Lifts = { functions: 0, arrays: 0, arrayOnly: 0, blank: false, made: 0 }

	lifting = { lifts, made, within: -1, references: false }

	try {
		return { value: work(), lifts }
	} finally {
		lifting = previous
	}
}

// Counts a call or operator calculated over an array: over those of more than one cell among `values`.
export function noteArray(...values: readonly unknown[]): void {
	if (lifting === null) return

	lifting.lifts.arrays++

	if (lifting.within > 0) return

	lifting.lifts.arrayOnly++
	noteBlanks(values.filter(many))
}

// Notes a blank cell among the ranges and arrays `values`.
function noteBlanks(values: readonly unknown[]): void {
	if (lifting === null || lifting.within > 0 || lifting.lifts.blank) return

	lifting.lifts.blank = values.some(value => value instanceof SimpleRangeValue && value.data.some(row => row.includes(EmptyValue)))
}

// Counts an array made of no range the formula names: the numbers of ROW(INDIRECT("1:8")), OFFSET's references for an
// array of shifts. False where it is an error to the work tracked.
export function madeArray(): boolean {
	if (lifting === null) return true

	lifting.lifts.made++

	return lifting.made
}

let liftsInstalled = false

// Whether a value is an array an operator writes its results into, being no range.
function writable(value: unknown): value is SimpleRangeValue {
	return value instanceof SimpleRangeValue && value.isAdHoc()
}

function copied(value: SimpleRangeValue): SimpleRangeValue {
	return SimpleRangeValue.onlyValues(value.data.map(row => [...row]))
}

// An operator's two values as the engine may calculate with them. It writes the results into the first of them that is
// an array and no range (both arrays only where they are alike in size): given a copy of it, as a defined name, LET or
// LAMBDA may hold the array and read it again.
function operands(left: unknown, right: unknown): readonly [unknown, unknown] {
	if (left instanceof SimpleRangeValue && right instanceof SimpleRangeValue && !left.sameDimensionsAs(right)) return [left, right]
	if (writable(left)) return [copied(left), right]

	return [left, writable(right) ? copied(right) : right]
}

// The engine's calculation of an operator over its values, ranges and arrays among them.
interface OperatorWrappers {
	unaryRangeWrapper(op: unknown, arg: unknown, state: PluginState): unknown
	binaryRangeWrapper(op: unknown, left: unknown, right: unknown, state: PluginState): unknown
}

// Whether a value is a range or array of more than one cell.
export function many(value: unknown): boolean {
	return value instanceof SimpleRangeValue && (value.height() > 1 || value.width() > 1)
}

// The engine sizes every lifted call's result before calculating it: a size past one cell is a lift. Its operators it
// calculates over an array only where arrays are evaluated; elsewhere they take a range's one cell.
export function installLiftTracking(licenseKey: string): void {
	if (liftsInstalled) return

	liftsInstalled = true

	const prototype = FunctionPlugin.prototype as unknown as {
		calculateSizeOfVectorizedResultArray(values: readonly unknown[], parameters: readonly unknown[]): [number, number]
		isRangePassedAsAScalarArgument(value: unknown, parameter: unknown): boolean
	}
	const size = prototype.calculateSizeOfVectorizedResultArray

	prototype.calculateSizeOfVectorizedResultArray = function (values, parameters) {
		const result = size.call(this, values, parameters)

		if (lifting !== null) {
			lifting.references = result[0] > 1 || result[1] > 1

			if (lifting.references) {
				lifting.lifts.functions++
				noteArray(...values.filter((value, index) => this.isRangePassedAsAScalarArgument(value, parameters[index])))
			}
		}

		return result
	}

	// OFFSET and INDIRECT (one plugin's) lifted give a reference for each value: what reads its cells is calculated over them.
	const references = HyperFormula.getFunctionPlugin("INDIRECT")?.prototype as unknown as
		| { calculateSingleCellOfResultArray: PluginMethod }
		| undefined

	if (references === undefined) throw new Error("No INDIRECT")

	const calculate = references.calculateSingleCellOfResultArray

	references.calculateSingleCellOfResultArray = function (...args) {
		const result = calculate.apply(this, args)

		if (lifting?.references === true) noteBlanks([result])

		return result
	}

	// The functions reading arrays wherever they stand: ARRAYFORMULA around SUMPRODUCT's arguments is one (formulaRefs.ts
	// ARRAY_ARGUMENTS).
	for (const plugin of HyperFormula.getAllFunctionPlugins()) {
		const methods = plugin.prototype as unknown as Record<string, PluginMethod>
		const readers = new Map<string, Set<string>>()

		for (const [name, { method, enableArrayArithmeticForArguments: reads }] of Object.entries(plugin.implementedFunctions))
			if (reads === true) readers.set(method, (readers.get(method) ?? new Set()).add(name))

		for (const [method, names] of readers) {
			const run = methods[method]

			if (run !== undefined)
				methods[method] = function (this: unknown, ...args: unknown[]) {
					const tracked = lifting

					if (tracked === null || !names.has((args[0] as PluginCall).procedureName)) return run.apply(this, args)

					tracked.within++

					try {
						return run.apply(this, args)
					} finally {
						tracked.within--
					}
				}
		}
	}

	const probe = HyperFormula.buildEmpty({ licenseKey })

	try {
		const { interpreter } = probe.evaluator as unknown as { readonly interpreter: object }
		const operators = Object.getPrototypeOf(interpreter) as Partial<OperatorWrappers>
		const { unaryRangeWrapper: unary, binaryRangeWrapper: binary } = operators

		if (unary === undefined || binary === undefined) throw new Error("spreadsheet: no engine operators")

		operators.unaryRangeWrapper = function (op, arg, state) {
			if (!state.arraysFlag) return unary.call(this, op, ownCell(arg, state), state)
			if (many(arg)) noteArray(arg)

			return unary.call(this, op, arg, state)
		}
		operators.binaryRangeWrapper = function (op, left, right, state) {
			if (!state.arraysFlag) return binary.call(this, op, ownCell(left, state), ownCell(right, state), state)
			if (many(left) || many(right)) noteArray(left, right)

			return binary.call(this, op, ...operands(left, right), state)
		}
	} finally {
		probe.destroy()
	}
}

// A whole column's (row's) rows and columns as Excel counts them, wherever the engine ends reading it
// (formula/wholeRanges.ts): its columns have all 1,048,576 rows and its rows 16,384 columns; a block past
// MAX_RANGE_CELLS its own. Null for another value.
export function wholeSize(value: SimpleRangeValue): { readonly rows: number; readonly cols: number } | null {
	const range = value.range

	if (range === undefined) return null

	const columns = range.end.row === Number.POSITIVE_INFINITY
	const rows = range.end.col === Number.POSITIVE_INFINITY

	// A block cut short, read only as far as its sheet's cells reach (wholeRanges.ts blockRead).
	if (!columns && !rows) return hugeBlockSize(range, (value as unknown as { readonly dependencyGraph?: unknown }).dependencyGraph)

	return {
		rows: columns ? MAX_ROWS - range.start.row : range.end.row - range.start.row + 1,
		cols: rows ? MAX_COLUMNS - range.start.col : range.end.col - range.start.col + 1
	}
}

// A block of its sheet (engine sheet id) as the engine reads it.
export interface PluginBlock {
	readonly sheet?: number
	readonly start: { readonly row: number; readonly col: number }
	readonly end: { readonly row: number; readonly col: number }
}

// Whether a smaller block of more than one row is cut short with a block past MAX_RANGE_CELLS spanning its rows, as the
// engine `graph` holds them (formula/wholeRanges.ts).
let cutBlock: ((graph: unknown, range: PluginBlock & { readonly sheet: number }) => boolean) | null = null

export function cutBlocksBy(test: (graph: unknown, range: PluginBlock & { readonly sheet: number }) => boolean): void {
	cutBlock = test
}

// A finite block's rows and columns where the engine reads it cut short: it holds more than MAX_RANGE_CELLS cells, or
// (its sheet and the engine's `graph` given) spans the rows of one that does; null otherwise.
export function hugeBlockSize(range: PluginBlock, graph?: unknown): { readonly rows: number; readonly cols: number } | null {
	const rows = range.end.row - range.start.row + 1
	const cols = range.end.col - range.start.col + 1

	if (!Number.isFinite(rows) || !Number.isFinite(cols)) return null
	if (rows * cols > MAX_RANGE_CELLS) return { rows, cols }

	if (rows < 2 || range.sheet === undefined || graph === undefined || cutBlock === null) return null

	return cutBlock(graph, range as PluginBlock & { readonly sheet: number }) ? { rows, cols } : null
}

// The cells of a whole column (row) past where the engine ends reading it, every one of them empty.
export function wholeTail(value: SimpleRangeValue): number {
	const size = wholeSize(value)

	return size === null ? 0 : Math.max(0, size.rows * size.cols - value.height() * value.width())
}

export function valueError(): CellError {
	return new CellError(ErrorType.VALUE)
}

export function naError(): CellError {
	return new CellError(ErrorType.NA)
}

export function numError(): CellError {
	return new CellError(ErrorType.NUM)
}

export function divError(): CellError {
	return new CellError(ErrorType.DIV_BY_ZERO)
}

// Excel's #CALC! (an array function given nothing to return), which the engine has no type of its own for: an
// error of its generic type with this message, given out as "#CALC!" (formulaEngine.ts).
export const CALC_ERROR = "#CALC!"

export function calcError(): CellError {
	return new CellError(ErrorType.ERROR, CALC_ERROR)
}

// Excel's #NULL! (references that do not intersect), likewise the generic type with this message.
export const NULL_ERROR = "#NULL!"

export function nullError(): CellError {
	return new CellError(ErrorType.ERROR, NULL_ERROR)
}

// Every Excel error the engine has no type for, each the generic type with its text as message, and the number
// ERROR.TYPE gives it ("ERROR.TYPE function": #NULL! 1, #GETTING_DATA 8; #CONNECT! to #CALC! 10 to 14 are Excel's
// numbers for the errors newer than the page's table; #BUSY! has none there, so #N/A).
export const GENERIC_ERRORS: ReadonlyMap<string, number | undefined> = new Map([
	[NULL_ERROR, 1],
	["#GETTING_DATA", 8],
	["#CONNECT!", 10],
	["#BLOCKED!", 11],
	["#UNKNOWN!", 12],
	["#FIELD!", 13],
	[CALC_ERROR, 14],
	["#BUSY!", undefined]
])

// The text of an error of the generic type that stands for one of GENERIC_ERRORS; undefined for any other.
export function genericErrorText(error: { readonly type: ErrorType; readonly message?: string | undefined }): string | undefined {
	return error.type === ErrorType.ERROR && error.message !== undefined && GENERIC_ERRORS.has(error.message) ? error.message : undefined
}

// What a function gives where it reads a whole column past the engine's end and cannot tell what Excel's empty rows
// there give (formula/wholeRanges.ts): the engine's generic error with this message. The formula keeps the file's
// result (formulaEngine.ts), or shows the engine failing on it.
export const UNMODELED = "#FILEN.UNMODELED"

// How many unmodeled errors were made: a function whose calculation made one gives one itself (guardFunctionPlugins),
// as IFERROR, ISERROR or COUNT would read it as any other error and give a result that is not Excel's.
let unmodeledMade = 0

export function unmodeledError(): CellError {
	unmodeledMade++

	return new CellError(ErrorType.ERROR, UNMODELED)
}

// That error for one position of an array: a function that gives it, reading the position, makes one (guardFunctionPlugins);
// one that does not, a lookup finding its row elsewhere, is calculated. Functions given an array holding it that read an
// error as a value of its own give it on (functions/arguments.ts), and a dynamic array of it is not spilled (spill.ts).
export const UNTOLD = new CellError(ErrorType.ERROR, UNMODELED)

let untoldGiven = false

export function untold(): CellError {
	untoldGiven = true

	return UNTOLD
}

// Whether any array may hold UNTOLD: few workbooks ever make one, and only then are values looked through for it.
export function mayHoldUntold(): boolean {
	return untoldGiven
}

export function holdsUntold(value: unknown): boolean {
	return untoldGiven && value instanceof SimpleRangeValue && value.range === undefined && value.data.some(row => row.includes(UNTOLD))
}

function isUnmodeled(value: unknown): boolean {
	return value instanceof CellError && value.type === ErrorType.ERROR && value.message === UNMODELED
}

// The workbook's date base as the engine's configuration gives it (formulaEngine.ts engineConfig): 1904, a Strict
// workbook's 1900 date base counted from 1899-12-30, or the 1900 system.
export function dateBaseOf(config: { readonly nullDate: { readonly year: number; readonly day: number } }): DateBase {
	return config.nullDate.year === 1904 ? true : config.nullDate.day === 30 ? ISO_1900 : false
}

export function refError(): CellError {
	return new CellError(ErrorType.REF)
}

// Excel's error texts by the engine's error types, which the files store and the grid shows.
export const ERROR_TEXT: Readonly<Partial<Record<ErrorType, string>>> = {
	[ErrorType.DIV_BY_ZERO]: "#DIV/0!",
	[ErrorType.NAME]: "#NAME?",
	[ErrorType.VALUE]: "#VALUE!",
	[ErrorType.NUM]: "#NUM!",
	[ErrorType.NA]: "#N/A",
	[ErrorType.REF]: "#REF!",
	[ErrorType.SPILL]: "#SPILL!"
}

// The error an error's text stands for (ERROR_TEXT's and GENERIC_ERRORS'); #VALUE! for any other text.
export function errorOfText(text: string): CellError {
	if (GENERIC_ERRORS.has(text)) return new CellError(ErrorType.ERROR, text)

	for (const [type, shown] of Object.entries(ERROR_TEXT)) if (shown === text) return new CellError(type as ErrorType)

	return new CellError(ErrorType.VALUE)
}

// The plain number of an engine number (dates, percentages and currencies carry their format).
export function rawNumber(value: PluginScalar): number | undefined {
	if (typeof value === "number") return value
	if (typeof value === "object" && !(value instanceof CellError)) return value.val

	return undefined
}

// A value as the engine's lookups index it: its rich numbers (dates, percentages, currencies) as plain ones.
export function rawValue(value: unknown): unknown {
	return typeof value === "object" && value !== null && "val" in value ? (value as { readonly val: unknown }).val : value
}

// The engine's evaluation before a one-cell result is read out of its range (private to the engine).
export interface RawEvaluation {
	evaluateAstWithoutPostprocessing(ast: PluginAst, state: PluginState): PluginValue
}
