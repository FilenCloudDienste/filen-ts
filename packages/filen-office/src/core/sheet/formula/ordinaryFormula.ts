import { FunctionArgumentType, HyperFormula } from "hyperformula"
import { ARRAY_FUNCTIONS, takesArray, takesOneValue } from "../functions/valueArguments"
import {
	ARRAY_ARGUMENTS,
	ARRAY_RESULTS,
	callPattern,
	engineArrayFormula,
	engineCellFormula,
	holdsArrayConstant,
	referenceSpans
} from "../refs/formulaRefs"
import { isWordChar, readWord, skipQuoted } from "../refs/scan"
import { registerSheetFunctions } from "./functions/index"

// Ordinary formulas as the engine takes them. Excel calculates one holding an array constant over the constant's every
// value without Ctrl+Shift+Enter (SUM(LARGE(A1:A9,{1,2,3})) adds the three largest) and the cell takes the first value
// of what that gives, while a range where one value is read still meets the formula's row or column, and ROW and COLUMN
// number a range's first alone. The arguments functions of arrays take (SLOPE(B1:B9,SQRT(A1:A9))) are calculated whole
// as well. The engine takes all as arrays or none: such a formula is evaluated as an array, those ranges and calls read
// for one value (_xlfn.SINGLE).

// Whether a defined name, with the sheet qualifying it (null for none), may be more than one value.
type RangeName = (name: string, sheet: string | null) => boolean

// Calls giving a reference, read as a range where they stand.
const GIVES_RANGE: ReadonlySet<string> = new Set(["INDEX", "INDIRECT", "OFFSET"])
// Calls numbering a reference's rows or columns: the first alone, but among arguments read as arrays.
const NUMBERS: ReadonlySet<string> = new Set(["ROW", "COLUMN"])
// Calls giving one of their arguments, by whether they may give argument `index` (`last`: their last one): a range there
// is read where the call stands. The others are read for one value.
const CHOOSES: ReadonlyMap<string, (index: number, last: boolean) => boolean> = new Map([
	["IF", index => index > 0],
	["CHOOSE", index => index > 0],
	["IFS", index => index % 2 === 1],
	["SWITCH", (index, last) => index > 0 && (last || index % 2 === 0)]
])

// The tokens an operand starts with.
const OPERANDS: ReadonlySet<string> = new Set(["range", "open", "other"])

const OPERATORS = "+-*/^&=<>%"
const QUOTE = 34
const APOSTROPHE = 39
const BRACE_OPEN = 123
const BRACE_CLOSE = 125
const ERROR_VALUE = /#[A-Z0-9/_]+[!?]?/iy

// How a function's arguments are read.
interface Reading {
	// Whether argument `index` is as an array, ranges within it at any depth too, in an ordinary formula as well: by Excel
	// or the engine's own metadata.
	readonly array: (index: number) => boolean
	// Whether argument `index` is read for one value (the engine's metadata).
	readonly one: (index: number) => boolean
	// Whether the engine calculates its arguments as arrays in an ordinary formula already.
	readonly calculated: boolean
}

const readings = new Map<string, Reading>()

function readingOf(call: string): Reading {
	const known = readings.get(call)

	if (known !== undefined) return known

	registerSheetFunctions()

	const plugin = HyperFormula.getFunctionPlugin(call)
	const metadata = plugin?.implementedFunctions[call] ?? plugin?.implementedFunctions[plugin.aliases?.[call] ?? ""]
	const parameters = metadata?.parameters
	const repeated = metadata?.repeatLastArgs ?? 0
	const reading: Reading = {
		array: index => takesArray(call, index) || (metadata?.enableArrayArithmeticForArguments === true && !takesOneValue(call, index)),
		one: index => {
			if (parameters === undefined) return takesOneValue(call, index)
			// ROW, CELL and the like read a reference, not what it holds.
			if (metadata?.doesNotNeedArgumentsToBeComputed === true || metadata?.expandRanges === true) return false
			if (index >= parameters.length && repeated === 0) return false

			const at = index < parameters.length ? index : parameters.length - repeated + ((index - parameters.length) % repeated)
			const type = parameters[at]?.argumentType

			return type !== undefined && type !== FunctionArgumentType.RANGE && type !== FunctionArgumentType.ANY
		},
		calculated: ARRAY_ARGUMENTS.has(call) || metadata?.enableArrayArithmeticForArguments === true
	}

	readings.set(call, reading)

	return reading
}

// A name LET or LAMBDA binds, as a file stores it.
const PARAMETER = /^_xlpm\./i
const NO_NAMES: ReadonlySet<string> = new Set()
// Calls whose arguments a LAMBDA's name may hold or be calculated with (Token.call).
const HOLDS: ReadonlySet<string | null> = new Set(["", "LAMBDA", "REDUCE"])
const LET_CALL = callPattern(["LET"])

let arrayCall: RegExp | null = null

// Whether a formula may call a function of arrays whose arguments the engine calculates as arrays only when told to.
function callsArrayFunction(formula: string): boolean {
	arrayCall ??= callPattern([...ARRAY_FUNCTIONS].filter(name => !readingOf(name).calculated))

	return arrayCall.test(formula)
}

interface Token {
	readonly kind: "range" | "operator" | "open" | "close" | "comma" | "other"
	readonly start: number
	readonly end: number
	// The function an "open" calls (upper case; "" for what the call before it gives, LAMBDA(x,x)(1)), null for a
	// parenthesis alone.
	readonly call: string | null
}

function skipConstant(formula: string, start: number): number {
	let index = start

	while (index < formula.length && formula.charCodeAt(index) !== BRACE_CLOSE)
		index = formula.charCodeAt(index) === QUOTE ? skipQuoted(formula, index, QUOTE) : index + 1

	return index + 1
}

function tokensOf(formula: string, rangeName: RangeName): Token[] {
	const tokens: Token[] = []
	const spans = referenceSpans(formula)
	let next = 0
	let index = 0

	const push = (kind: Token["kind"], end: number, call: string | null = null): void => {
		tokens.push({ kind, start: index, end, call })
		index = end
	}

	while (index < formula.length) {
		while ((spans[next]?.start ?? Number.POSITIVE_INFINITY) < index) next++

		const span = spans[next]
		const code = formula.charCodeAt(index)
		const char = formula[index] ?? ""

		if (span?.start === index) {
			const area = span.area
			const many = area.kind !== "cell" || (area.range && (area.startRow !== area.endRow || area.startCol !== area.endCol))

			push(many ? "range" : "other", span.end)
		} else if (code === QUOTE) push("other", skipQuoted(formula, index, QUOTE))
		else if (code === BRACE_OPEN) push("other", skipConstant(formula, index))
		else if (code === APOSTROPHE || isWordChar(code)) {
			let from = index
			let end = code === APOSTROPHE ? skipQuoted(formula, index, APOSTROPHE) : readWord(formula, index)
			let sheet: string | null = null

			// A name with the sheet qualifying it ('Q1'!Rates).
			if (formula[end] === "!") {
				sheet = formula.slice(index, end)
				sheet = code === APOSTROPHE ? sheet.slice(1, -1).replaceAll("''", "'") : sheet
				from = end + 1
				end = readWord(formula, from)
			}

			const word = formula.slice(from, end)

			if (formula[end] === "(") push("open", end + 1, word.replace(/^(?:_xlfn\.|_xlws\.)+/i, "").toUpperCase())
			else push(rangeName(word, sheet) ? "range" : "other", end)
		} else if (char === "(") push("open", index + 1, formula[index - 1] === ")" ? "" : null)
		else if (char === ")") push("close", index + 1)
		else if (char === ",") push("comma", index + 1)
		else if (OPERATORS.includes(char)) push("operator", index + 1)
		else if (char === "#") {
			ERROR_VALUE.lastIndex = index
			push("other", index + (ERROR_VALUE.exec(formula)?.[0].length ?? 1))
		} else if (/\s/.test(char)) index++
		else push("other", index + 1)
	}

	return tokens
}

interface Intersected {
	readonly text: string
	// Whether something is calculated over arguments read as arrays that the engine would not calculate as arrays in an
	// ordinary formula.
	readonly lifted: boolean
	// Whether each range is known to be read for one value or not. It is not where a LET or LAMBDA name may hold an array,
	// a LAMBDA gives a range or a defined name's LAMBDA, whose ranges are not in the formula, is used.
	readonly known: boolean
}

// The formula with each range read for one value intersected and each ROW and COLUMN giving one number, those among
// arguments read as arrays left whole. `bound`: names LET and LAMBDA bind are intersected as ranges are; without, the
// value a LAMBDA is called with in place is (LAMBDA(x,x*2)(A1:A9)).
function intersected(formula: string, rangeName: RangeName, lambdas: ReadonlySet<string>, bound: boolean): Intersected {
	const tokens = tokensOf(formula, bound ? (name, sheet) => PARAMETER.test(name) || rangeName(name, sheet) : rangeName)
	// By token: the "open" it stands within (-1: none) and which argument it is part of there; by "open", its "close".
	const within: number[] = []
	const argument: number[] = []
	const closes = new Map<number, number>()
	const opened: { readonly at: number; argument: number }[] = []

	tokens.forEach((token, at) => {
		if (token.kind === "close") closes.set(opened.pop()?.at ?? -1, at)

		const top = opened.at(-1)

		if (token.kind === "comma" && top !== undefined) top.argument++

		within[at] = top?.at ?? -1
		argument[at] = top?.argument ?? 0

		if (token.kind === "open") opened.push({ at, argument: 0 })
	})

	const whole = (at: number): boolean => {
		for (let part = at, open = within[at] ?? -1; open >= 0; part = open, open = within[open] ?? -1) {
			const call = tokens[open]?.call ?? null

			if (call !== null && readingOf(call).array(argument[part] ?? 0)) return true
		}

		return false
	}
	// Whether token `at`, read whole, stands within a call whose arguments the engine calculates so already.
	const calculated = (at: number): boolean => {
		for (let open = within[at] ?? -1; open >= 0; open = within[open] ?? -1) {
			const call = tokens[open]?.call ?? null

			if (call !== null && readingOf(call).calculated) return true
		}

		return false
	}
	// Whether token `at` stands where a LAMBDA's name may hold it, or be calculated with it.
	const held = (at: number): boolean => {
		for (let open = within[at] ?? -1; open >= 0; open = within[open] ?? -1) if (HOLDS.has(tokens[open]?.call ?? null)) return true

		return false
	}
	// Whether what tokens `first` to `last` give is read for one value there; null for what a LAMBDA gives, read where it
	// is called.
	const single = (first: number, last: number): boolean | null => {
		let left = first - 1
		let right = last + 1

		while (
			tokens[left]?.kind === "open" &&
			(tokens[left]?.call === null || (!bound && tokens[left]?.call === "")) &&
			tokens[right]?.kind === "close"
		) {
			left--
			right++
		}

		const before = tokens[left]
		const after = tokens[right]

		if (before === undefined && after === undefined) return true
		if (before?.kind === "operator" || after?.kind === "operator") return true

		const open = within[left + 1] ?? -1
		const call = tokens[open]?.call ?? null

		// The whole of an argument.
		if (call === null || (before?.kind !== "open" && before?.kind !== "comma") || (after?.kind !== "close" && after?.kind !== "comma"))
			return false

		if (after.kind === "close" && call === "LAMBDA") return null
		if (after.kind === "close" && call === "LET") return single(open, closes.get(open) ?? tokens.length)

		const index = argument[left + 1] ?? 0
		const chooses = CHOOSES.get(call)

		if (chooses !== undefined) return !chooses(index, after.kind === "close") || single(open, closes.get(open) ?? tokens.length)

		return readingOf(call).one(index)
	}
	// The tokens read as part of the reference an earlier one starts.
	const joined = new Set<number>()
	// Where the references and calls read for one value start, and how many of them end at a position.
	const starts = new Set<number>()
	const ends = new Map<number, number>()
	let lifted = false
	// Whether a LET or LAMBDA name is intersected, and arrays are calculated that one may hold (cut to their first value
	// there).
	let named = false
	let arrays = false
	let known = true

	tokens.forEach((token, at) => {
		if (!OPERANDS.has(token.kind) || joined.has(at)) return

		let last = at
		let range = false

		// Operands with no operator between them are one reference (A1:B9 A4:C4, A1:INDEX(...)).
		for (let part = at; OPERANDS.has(tokens[part]?.kind ?? "comma"); part = last + 1) {
			const operand = tokens[part]

			range ||= operand?.kind === "range" || GIVES_RANGE.has(operand?.call ?? "")
			last = operand?.kind === "open" ? (closes.get(part) ?? part) : part
			joined.add(part)
		}

		const end = tokens[last]?.end
		const numbers = NUMBERS.has(token.call ?? "")
		const array = ARRAY_RESULTS.has(token.call ?? "")

		// A defined name's LAMBDA called, or to be under another name (LET(f,Double,f(A1:A9))).
		const lambda =
			lambdas.size > 0 && lambdas.has(token.call ?? formula.slice(token.start, token.end).replace(/^.*!/, "").toUpperCase())

		if (whole(at)) {
			const many = numbers
				? tokens.slice(at, last).some(part => part.kind === "range" || GIVES_RANGE.has(part.call ?? ""))
				: (range || array) && single(at, last) === true

			lifted ||= (many || lambda) && !calculated(at)

			return
		}

		arrays ||= array || (formula.charCodeAt(token.start) === BRACE_OPEN && held(at))

		if (lambda) known = false

		if (!(range || numbers) || end === undefined) return

		const one = numbers || single(at, last)

		if (one === null) known = false
		if (one !== true) return

		named ||= PARAMETER.test(formula.slice(token.start, end))
		starts.add(token.start)
		ends.set(end, (ends.get(end) ?? 0) + 1)
	})

	let text = ""
	let written = 0

	for (const { start, end } of tokens) {
		text += `${formula.slice(written, start)}${starts.has(start) ? "_xlfn.SINGLE(" : ""}${formula.slice(start, end)}${")".repeat(ends.get(end) ?? 0)}`
		written = end
	}

	return { text: text + formula.slice(written), lifted, known: known && !(named && arrays) }
}

// A cell's ordinary formula as the engine takes it (engineCellFormula), one holding an array constant calculated over its
// every value, and the arguments of functions of arrays over their every cell. A defined name `rangeName` knows is
// intersected as a range is.
export function engineOrdinaryFormula(
	written: string,
	aliases?: ReadonlyMap<string, string>,
	lambdas?: ReadonlySet<string>,
	rangeName: RangeName = () => false
): string | null {
	const constant = holdsArrayConstant(written)

	if (!constant && !callsArrayFunction(written)) return engineCellFormula(written, aliases, lambdas)

	const names = lambdas ?? NO_NAMES
	let read: Intersected | null = null

	// Beside a constant, a LET name is read whole; the ranges a LAMBDA is called with in place are where its body reads
	// them.
	if (!constant || (written.includes(")(") && !LET_CALL.test(written))) read = intersected(written, rangeName, names, true)
	if (constant && read?.known !== true) read = intersected(written, rangeName, names, false)
	if (read === null || !(constant || (read.known && read.lifted))) return engineCellFormula(written, aliases, lambdas)

	const text = engineArrayFormula(read.text, aliases, lambdas)

	return text === null ? null : `=INDEX(${text.slice(1)},1,1)`
}
