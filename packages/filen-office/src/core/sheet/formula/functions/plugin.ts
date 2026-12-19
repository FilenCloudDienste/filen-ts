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
import { MAX_COLUMNS, MAX_ROWS } from "../../model/model"
import { MAX_ARRAY_CELLS, MAX_RANGE_CELLS } from "../../refs/formulaRefs"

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

export function withRowState<T>(state: RowState | null, work: () => T): T {
	const previous = rowState

	rowState = state

	try {
		return work()
	} finally {
		rowState = previous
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

	const buildRegex = excel.buildRegex.bind(excel)

	excel.buildRegex = (pattern, matchWholeCell = true) => {
		if (config.useRegularExpressions || !config.useWildcards) return buildRegex(pattern, matchWholeCell)

		// The text the engine tests is normalized as the pattern is (or lower-cased alone, SEARCH's): compared as it stands.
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

let textInstalled = false

// The engine's own text functions as Excel's, once: a number argument read as its General text (numberText, in the
// engine's locale; the engine's gave all 17 digits), REPT past MAX_TEXT characters #VALUE! before it builds the text.
function installExcelText(): void {
	if (textInstalled) return

	textInstalled = true

	const SCALAR: FunctionArgument = { argumentType: FunctionArgumentType.SCALAR }
	type Coerce = (this: FunctionPlugin, arg: unknown, type: FunctionArgument, state: unknown) => unknown
	const plugin = FunctionPlugin.prototype as unknown as { coerceToType: Coerce }
	const coerce = plugin.coerceToType

	plugin.coerceToType = function (arg, type, state) {
		if (type.argumentType !== FunctionArgumentType.STRING) return coerce.call(this, arg, type, state)

		const value = arg instanceof SimpleRangeValue ? coerce.call(this, arg, SCALAR, state) : arg

		return value === undefined ? undefined : textOf(value as PluginScalar, engineLocale(this.config).decimal)
	}

	const text = HyperFormula.getFunctionPlugin("REPT")?.prototype as unknown as
		| {
				flattenArgToStrings?: (this: FunctionPlugin, arg: PluginValue) => string[] | CellError
				rept?: (this: FunctionPlugin, ast: PluginCall, state: PluginState) => unknown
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
}

// Thrown to unwind a calculation part-way, to be calculated again (functions/lambda.ts): never a cell's error.
export class EvaluationSuspended extends Error {}

// The error a function's JavaScript failure gives its cell: a number out of what JavaScript can work with (a
// RangeError: digits, lengths, a call stack too deep; SpiderMonkey's InternalError for "too much recursion") is #NUM!,
// anything else #VALUE!. The engine would let it escape the calculation and fail every later edit of the workbook.
function thrown(error: unknown): CellError {
	if (error instanceof CellError) return error
	if (error instanceof EvaluationSuspended) throw error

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

const PICKERS: Readonly<Record<string, { readonly method: string; readonly pick: Picker }>> = {
	IF: {
		method: "conditionalIf",
		pick: values => {
			const taken = truthOf(values[0] as PluginScalar)

			return taken === true ? [0, 1] : taken === false ? [0, 2] : [0]
		}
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
		}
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
		}
	}
}

// The engine's plugin members a selecting function's call reads (protected on the class).
interface SelectingPlugin {
	evaluateAst(ast: PluginAst, state: PluginState): PluginValue
	readonly arithmeticHelper: Helper
}

// A selecting function's call with each argument calculated once, here, so an unmodeled error made by an argument its
// result is not read from is set aside; the engine's own method then reads the values calculated.
function selecting(run: PluginMethod, pick: Picker): PluginMethod {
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

		try {
			return run.apply(this, args)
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
						? selecting(method as PluginMethod, picker.pick)
						: (method as PluginMethod)
				const wrapped: PluginMethod = function (this: unknown, ...args: unknown[]) {
					const made = unmodeledMade
					let result: unknown

					try {
						result = run.apply(this, args)
						result = typeof result === "string" && result.length > MAX_TEXT ? valueError() : result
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

// Whether a function was lifted over an array while `work` calculated: a range or array where it takes one value,
// so it gave an array of its results (Excel's dynamic arrays; the engine's vectorization).
let lifting: { lifted: boolean } | null = null

export function trackLifts<T>(work: () => T): { readonly value: T; readonly lifted: boolean } {
	const previous = lifting
	const tracked = { lifted: false }

	lifting = tracked

	try {
		return { value: work(), lifted: tracked.lifted }
	} finally {
		lifting = previous
	}
}

let liftsInstalled = false

// The engine sizes every lifted call's result before calculating it: a size past one cell is a lift.
export function installLiftTracking(): void {
	if (liftsInstalled) return

	liftsInstalled = true

	const prototype = FunctionPlugin.prototype as unknown as {
		calculateSizeOfVectorizedResultArray: (...args: unknown[]) => [number, number]
	}
	const size = prototype.calculateSizeOfVectorizedResultArray

	prototype.calculateSizeOfVectorizedResultArray = function (this: unknown, ...args: unknown[]) {
		const result = size.apply(this, args)

		if (lifting !== null && (result[0] > 1 || result[1] > 1)) lifting.lifted = true

		return result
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
