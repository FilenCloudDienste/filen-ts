import { MACRO_HEAP_LIMITS } from "../limits"
import type { NumberType } from "./ast"
import { type DateParts, dateSerial, ISO_1900, serialDate } from "../../sheet/numfmt/date"
import type { MacroConstValue, MacroScalarType } from "./bytecode"

// VBA's operators and Let-coercion on scalar values, the one implementation of these
// rules: the resolver folds constant expressions with it (resolve.ts), and the VM's operators and conversions on
// scalar Variants are built on it (they never re-implement a rule found here).
//
// A failure is a MacroScalarError with VBA's error number; the resolver turns it into a compile error at the
// expression, the VM raises it as a run-time error.

export class MacroScalarError extends Error {
	// The VBA error number (Err.Number).
	readonly number: number

	constructor(number: number, message: string) {
		super(message)
		this.name = "MacroScalarError"
		this.number = number
	}
}

export function invalidCall(): never {
	throw new MacroScalarError(5, "Invalid procedure call or argument")
}

export function overflow(): never {
	throw new MacroScalarError(6, "Overflow")
}

export function divisionByZero(): never {
	throw new MacroScalarError(11, "Division by zero")
}

export function outOfStringSpace(): never {
	throw new MacroScalarError(14, "Out of string space")
}

export function typeMismatch(): never {
	throw new MacroScalarError(13, "Type mismatch")
}

export function invalidNull(): never {
	throw new MacroScalarError(94, "Invalid use of Null")
}

// What a coercion needs from where it runs.
export interface MacroScalarContext {
	// The running module's `Option Compare Text`.
	readonly compareText: boolean
	// A date as text, and text as a date. Both depend on the locale; the resolver refuses them in constants.
	readonly dateText: (serial: number) => string
	readonly textDate: (text: string) => number
}

// The numeric types, narrowest first.
export type MacroNumberType = "byte" | NumberType

const RANK: ReadonlyMap<MacroNumberType, number> = new Map<MacroNumberType, number>([
	["byte", 0],
	["integer", 1],
	["long", 2],
	["longlong", 3],
	["currency", 4],
	["single", 5],
	["double", 6]
])

// Operand types whose quotient with a Single stays Single.
const SINGLE_DIVISORS: ReadonlySet<MacroNumberType> = new Set<MacroNumberType>(["byte", "integer", "single"])

// Operand types whose sum, difference or product with a Single is Double.
const WIDE_FOR_SINGLE: ReadonlySet<MacroNumberType> = new Set<MacroNumberType>(["long", "longlong", "currency"])

// Currency is an integer count of 1/10000 within ±2^53.
const CURRENCY_LIMIT = 2 ** 53 / 10_000

// OLE dates span 1 January 100 to 31 December 9999.
const DATE_MIN = -657_434
const DATE_END = 2_958_466

export const EMPTY_VALUE: MacroConstValue = Object.freeze({ type: "empty" })
export const NULL_VALUE: MacroConstValue = Object.freeze({ type: "null" })

// ---------------------------------------------------------------------------------------------------------------
// Numbers

// Round half to even (banker's rounding), as CInt, CLng, Round, `\` and `Mod` do.
export function roundHalfEven(value: number): number {
	const floor = Math.floor(value)
	const diff = value - floor

	if (diff > 0.5) {
		return floor + 1
	}

	if (diff < 0.5) {
		return floor
	}

	return floor % 2 === 0 ? floor : floor + 1
}

// VBA's text form of a number (CStr): integers as digits, Single with 7 and Double with 15 significant digits,
// E notation from 1E+15 (1E+7 for Single) and below 1E-04.
export function numberText(value: number, type: MacroNumberType): string {
	if (!Number.isFinite(value)) {
		return String(value)
	}

	if (type !== "single" && type !== "double") {
		return String(value)
	}

	const significant = type === "single" ? 7 : 15
	const rounded = Number(value.toPrecision(significant))

	if (rounded === 0) {
		return "0"
	}

	const exponent = Math.floor(Math.log10(Math.abs(rounded)))

	if (exponent >= significant || exponent < -4) {
		const [mantissa = "0", power = "0"] = rounded.toExponential(significant - 1).split("e")
		const trimmed = mantissa.includes(".") ? mantissa.replace(/0+$/u, "").replace(/\.$/u, "") : mantissa
		const exp = Number(power)
		const digits = String(Math.abs(exp)).padStart(2, "0")

		return `${trimmed}E${exp < 0 ? "-" : "+"}${digits}`
	}

	return String(rounded)
}

// A numeric string (decimal, en-US formatted, or &H/&O), or undefined: the string coercion of CDbl, CLng, IsNumeric
// and the operators (not Val, which stops at the first character that is not part of a plain number). Linear in the
// text, which is attacker data.
export function parseNumericText(text: string): number | undefined {
	const trimmed = text.trim()

	if (isDecimalText(trimmed)) {
		return Number(trimmed)
	}

	if (/^&h[0-9a-f]{1,8}$/iu.test(trimmed)) {
		return Number.parseInt(trimmed.slice(2), 16)
	}

	if (/^&o[0-7]{1,11}$/iu.test(trimmed)) {
		return Number.parseInt(trimmed.slice(2), 8)
	}

	return parseFormattedNumber(trimmed)
}

function isDigit(c: number): boolean {
	return c >= 0x30 && c <= 0x39
}

function isSign(c: number): boolean {
	return c === 0x2b || c === 0x2d
}

// en-US number text as OLE's locale number parser reads it for a string coercion: thousands separators between the
// digits of the integer part ("1,000", and "1,2,3" as 123), a leading or trailing $, a leading or trailing sign, and
// parentheses for a negative number ("(5)"), around a plain decimal number. undefined otherwise.
function parseFormattedNumber(text: string): number | undefined {
	let start = 0
	let end = text.length
	let negative = false
	let signed = false
	let currency = false

	if (text.charCodeAt(0) === 0x28) {
		if (end < 3 || text.charCodeAt(end - 1) !== 0x29) {
			return undefined
		}

		negative = true
		signed = true
		start++
		end--
	}

	// At most one sign and one $, in either order, before the number and after it.
	for (let k = 0; k < 2 && start < end; k++) {
		const c = text.charCodeAt(start)

		if (isSign(c) && !signed) {
			signed = true
			negative = c === 0x2d
			start++
		} else if (c === 0x24 && !currency) {
			currency = true
			start++
		}
	}

	for (let k = 0; k < 2 && start < end; k++) {
		const c = text.charCodeAt(end - 1)

		if (isSign(c) && !signed) {
			signed = true
			negative = c === 0x2d
			end--
		} else if (c === 0x24 && !currency) {
			currency = true
			end--
		}
	}

	if (start >= end || isSign(text.charCodeAt(start))) {
		return undefined
	}

	// Commas only between two digits of the integer part; a comma after it stays in the body and fails the decimal
	// check below.
	let commas = false
	let intEnd = start

	while (intEnd < end) {
		const c = text.charCodeAt(intEnd)

		if (c === 0x2c) {
			if (intEnd === start || intEnd + 1 >= end || !isDigit(text.charCodeAt(intEnd - 1)) || !isDigit(text.charCodeAt(intEnd + 1))) {
				return undefined
			}

			commas = true
		} else if (!isDigit(c)) {
			break
		}

		intEnd++
	}

	if (!commas && !signed && !currency) {
		return undefined
	}

	const body = commas ? text.slice(start, intEnd).replaceAll(",", "") + text.slice(intEnd, end) : text.slice(start, end)

	if (!isDecimalText(body)) {
		return undefined
	}

	const value = Number(body)

	return negative ? 0 - value : value
}

// [+-] digits [. digits] [e [+-] digits], with a digit before or after the point. One pass, no RegExp.
function isDecimalText(text: string): boolean {
	const length = text.length
	let i = 0
	let digits = 0

	if (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d) {
		i++
	}

	while (i < length && isDigit(text.charCodeAt(i))) {
		i++
		digits++
	}

	if (text.charCodeAt(i) === 0x2e) {
		i++

		while (i < length && isDigit(text.charCodeAt(i))) {
			i++
			digits++
		}
	}

	if (digits === 0) {
		return false
	}

	if (text.charCodeAt(i) === 0x65 || text.charCodeAt(i) === 0x45) {
		i++

		if (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d) {
			i++
		}

		const start = i

		while (i < length && isDigit(text.charCodeAt(i))) {
			i++
		}

		if (i === start) {
			return false
		}
	}

	return i === length
}

function rank(type: MacroNumberType): number {
	return RANK.get(type) ?? 6
}

// The type of an arithmetic result of a and b.
function wider(a: MacroNumberType, b: MacroNumberType): MacroNumberType {
	const result = rank(a) >= rank(b) ? a : b

	// Byte arithmetic with another type is at least Integer.
	return result === "byte" && (a !== "byte" || b !== "byte") ? "integer" : result
}

// The type of a sum, difference or product of a and b: the wider type, but Double for Single with Long, LongLong or
// Currency.
function sumType(a: MacroNumberType, b: MacroNumberType): MacroNumberType {
	const type = wider(a, b)

	return type === "single" && (WIDE_FOR_SINGLE.has(a) || WIDE_FOR_SINGLE.has(b)) ? "double" : type
}

function inRange(value: number, type: MacroNumberType): boolean {
	if (!Number.isFinite(value)) {
		return false
	}

	switch (type) {
		case "byte":
			return value >= 0 && value <= 255
		case "integer":
			return value >= -32_768 && value <= 32_767
		case "long":
			return value >= -2_147_483_648 && value <= 2_147_483_647
		case "longlong":
			return Math.abs(value) <= Number.MAX_SAFE_INTEGER
		case "currency":
			return Math.abs(value) <= CURRENCY_LIMIT
		case "single":
			return Number.isFinite(Math.fround(value))
		default:
			return true
	}
}

// value as a number of type (Single and Currency rounded to their precision), or Overflow.
export function checkedNumber(value: number, type: MacroNumberType): MacroConstValue {
	if (!inRange(value, type)) {
		return overflow()
	}

	const rounded = type === "single" ? Math.fround(value) : type === "currency" ? roundHalfEven(value * 10_000) / 10_000 : value

	return { type: "number", value: rounded, numberType: type }
}

export function checkedDate(value: number): MacroConstValue {
	if (!Number.isFinite(value) || value < DATE_MIN || value >= DATE_END) {
		return overflow()
	}

	return { type: "date", value }
}

// A number with its type, from an operand.
export function numericOf(value: MacroConstValue): { readonly value: number; readonly type: MacroNumberType } {
	switch (value.type) {
		case "number":
			return { value: value.value, type: value.numberType }
		case "boolean":
			return { value: value.value ? -1 : 0, type: "integer" }
		case "date":
			return { value: value.value, type: "double" }
		case "empty":
			return { value: 0, type: "integer" }
		case "string": {
			const number = parseNumericText(value.value)

			return number === undefined ? typeMismatch() : { value: number, type: "double" }
		}
		case "null":
			return invalidNull()
		default:
			return typeMismatch()
	}
}

// An integer operand of `\`, Mod and the bitwise operators: rounded half to even, at least Integer, at most
// LongLong.
export function integralOf(value: MacroConstValue): { readonly value: number; readonly type: MacroNumberType } {
	const n = numericOf(value)
	const type: MacroNumberType = n.type === "single" || n.type === "double" || n.type === "currency" ? "long" : n.type
	const rounded = roundHalfEven(n.value)

	checkedNumber(rounded, type)

	return { value: rounded, type }
}

// ---------------------------------------------------------------------------------------------------------------
// For loops

// The type of a For loop over a Variant counter: the widest of the types its start, end and step take in a sum, a
// Date above every number (a Date plus a number is a Date). Null is error 94, a non-numeric string error 13.
export function forLoopType(start: MacroConstValue, end: MacroConstValue, step: MacroConstValue): MacroScalarType {
	if (start.type === "date" || end.type === "date" || step.type === "date") {
		numericOf(start)
		numericOf(end)
		numericOf(step)

		return "date"
	}

	return sumType(sumType(numericOf(start).type, numericOf(end).type), numericOf(step).type)
}

// The type a Variant sum widens to past the range of type: Byte to Integer, Integer to Long, Long and Single to
// Double; undefined where the sum overflows instead.
function promoted(type: MacroNumberType): MacroNumberType | undefined {
	switch (type) {
		case "byte":
			return "integer"
		case "integer":
			return "long"
		case "long":
		case "single":
			return "double"
		default:
			return undefined
	}
}

// value as a Variant result of type: widened while it is past that type's range (Variant arithmetic), Overflow only
// past Currency, LongLong or Double.
function widenedNumber(value: number, type: MacroNumberType): MacroConstValue {
	let result = type

	while (!inRange(value, result)) {
		result = promoted(result) ?? overflow()
	}

	return checkedNumber(value, result)
}

// A sum, difference or product of type: widened past its range when an operand is a Variant, Overflow otherwise.
function sumResult(value: number, type: MacroNumberType, widen: boolean): MacroConstValue {
	return widen ? widenedNumber(value, type) : checkedNumber(value, type)
}

// A Variant For counter plus its step: the sum in their common type, widened while it is past that type's range.
export function forCounterSum(counter: number, counterType: MacroNumberType, step: number, stepType: MacroNumberType): MacroConstValue {
	return widenedNumber(counter + step, sumType(counterType, stepType))
}

// ---------------------------------------------------------------------------------------------------------------
// Text

// A value as text (CStr, `&`).
export function textOf(value: MacroConstValue, context: MacroScalarContext): string {
	switch (value.type) {
		case "string":
			return value.value
		case "number":
			return numberText(value.value, value.numberType)
		case "boolean":
			return value.value ? "True" : "False"
		case "empty":
		case "null":
			return ""
		case "date":
			return context.dateText(value.value)
		default:
			return typeMismatch()
	}
}

// a joined to b, or Out of string space past MACRO_HEAP_LIMITS.stringChars: checked before the join, so no
// over-long string is ever built.
export function joinText(a: string, b: string): string {
	if (a.length + b.length > MACRO_HEAP_LIMITS.stringChars) {
		return outOfStringSpace()
	}

	return a + b
}

// ---------------------------------------------------------------------------------------------------------------
// Operators

const TRUE_VALUE: MacroConstValue = Object.freeze({ type: "boolean", value: true })
const FALSE_VALUE: MacroConstValue = Object.freeze({ type: "boolean", value: false })

// Number types the allocation-free path of numberOp takes: their results follow wider() with no Single or Currency
// special case, and their values are already whole for Integer and Long.
function isPlainNumber(type: MacroNumberType): boolean {
	return type === "integer" || type === "long" || type === "double"
}

// The common case of binaryOp, two Integer, Long or Double operands, without the intermediate objects of the
// general path: the same rules (wider result type, Overflow or widening, Division by zero), or undefined to take the
// general path.
function numberOp(
	op: string,
	a: number,
	aType: MacroNumberType,
	b: number,
	bType: MacroNumberType,
	widen: boolean
): MacroConstValue | undefined {
	if (!isPlainNumber(aType) || !isPlainNumber(bType)) {
		return undefined
	}

	switch (op) {
		case "+":
		case "-":
		case "*":
			return sumResult(op === "+" ? a + b : op === "-" ? a - b : a * b, wider(aType, bType), widen)
		case "\\":
		case "mod":
			if (aType === "double" || bType === "double") {
				return undefined
			}

			if (b === 0) {
				return divisionByZero()
			}

			return checkedNumber((op === "mod" ? a % b : Math.trunc(a / b)) + 0, wider(aType, bType))
		case "=":
			return a === b ? TRUE_VALUE : FALSE_VALUE
		case "<>":
			return a !== b ? TRUE_VALUE : FALSE_VALUE
		case "<":
			return a < b ? TRUE_VALUE : FALSE_VALUE
		case ">":
			return a > b ? TRUE_VALUE : FALSE_VALUE
		case "<=":
			return a <= b ? TRUE_VALUE : FALSE_VALUE
		case ">=":
			return a >= b ? TRUE_VALUE : FALSE_VALUE
		default:
			return undefined
	}
}

export type MacroUnaryOperator = "-" | "+" | "not"

// widen: the operand is a Variant, so a negation past the range of its type widens it (Integer -32768 to Long 32768)
// instead of overflowing.
export function unaryOp(op: MacroUnaryOperator, value: MacroConstValue, widen = false): MacroConstValue {
	if (value.type === "null") {
		return NULL_VALUE
	}

	if (op === "+") {
		return value
	}

	if (op === "not") {
		if (value.type === "boolean") {
			return { type: "boolean", value: !value.value }
		}

		const n = integralOf(value)

		return checkedNumber(n.type === "byte" ? 255 - n.value : Number(~BigInt(n.value)), n.type)
	}

	if (value.type === "date") {
		return checkedDate(-value.value)
	}

	const n = numericOf(value)

	return sumResult(-n.value, n.type === "byte" ? "integer" : n.type, widen)
}

// The binary operators but Like and Is (lower-case keys). undefined for an operator this does not handle.
//
// widen: an operand is a Variant, so a sum, difference or product past the range of its type widens it (Byte to
// Integer, Integer to Long, Long and Single to Double) instead of overflowing, as Variant arithmetic does. Typed
// operands (literals, typed variables, CInt …) overflow: `200 * 200` is error 6, `Dim a: a = 200: a * 200` is 40000.
export function binaryOp(
	op: string,
	left: MacroConstValue,
	right: MacroConstValue,
	context: MacroScalarContext,
	widen = false
): MacroConstValue | undefined {
	if (left.type === "number" && right.type === "number") {
		const fast = numberOp(op, left.value, left.numberType, right.value, right.numberType, widen)

		if (fast !== undefined) {
			return fast
		}
	}

	switch (op) {
		case "&":
			if (left.type === "null" && right.type === "null") {
				return NULL_VALUE
			}

			return { type: "string", value: joinText(textOf(left, context), textOf(right, context)) }
		case "+":
			if (left.type === "string" && right.type === "string") {
				return { type: "string", value: joinText(left.value, right.value) }
			}

			// String + Empty is the String.
			if (left.type === "string" && right.type === "empty") {
				return left
			}

			if (left.type === "empty" && right.type === "string") {
				return right
			}

			return arithmetic(op, left, right, widen)
		case "-":
		case "*":
		case "/":
		case "\\":
		case "mod":
		case "^":
			return arithmetic(op, left, right, widen)
		case "=":
		case "<>":
		case "<":
		case ">":
		case "<=":
		case ">=":
			return compare(op, left, right, context)
		case "and":
		case "or":
		case "xor":
		case "eqv":
		case "imp":
			return logical(op, left, right)
		default:
			return undefined
	}
}

function arithmetic(op: string, left: MacroConstValue, right: MacroConstValue, widen: boolean): MacroConstValue {
	if (left.type === "null" || right.type === "null") {
		return NULL_VALUE
	}

	if ((op === "+" || op === "-") && (left.type === "date" || right.type === "date")) {
		const a = numericOf(left).value
		const b = numericOf(right).value

		if (op === "-" && left.type === "date" && right.type === "date") {
			return checkedNumber(a - b, "double")
		}

		return checkedDate(op === "+" ? a + b : a - b)
	}

	const a = numericOf(left)
	const b = numericOf(right)

	switch (op) {
		case "/": {
			if (b.value === 0) {
				return divisionByZero()
			}

			// Single only for Single with Byte, Integer or Single; everything else, Long and Currency included, is Double.
			const single = (a.type === "single" || b.type === "single") && SINGLE_DIVISORS.has(a.type) && SINGLE_DIVISORS.has(b.type)

			return checkedNumber(a.value / b.value, single ? "single" : "double")
		}
		case "\\":
		case "mod": {
			const x = integralOf(left)
			const y = integralOf(right)

			if (y.value === 0) {
				return divisionByZero()
			}

			const result = op === "\\" ? Math.trunc(x.value / y.value) : x.value % y.value

			return checkedNumber(result === 0 ? 0 : result, wider(x.type, y.type))
		}
		case "^": {
			const result = a.value ** b.value

			if (Number.isNaN(result)) {
				return invalidCall()
			}

			return checkedNumber(result, "double")
		}
		default:
			return sumResult(
				op === "+" ? a.value + b.value : op === "-" ? a.value - b.value : a.value * b.value,
				sumType(a.type, b.type),
				widen
			)
	}
}

function compare(op: string, left: MacroConstValue, right: MacroConstValue, context: MacroScalarContext): MacroConstValue {
	if (left.type === "null" || right.type === "null") {
		return NULL_VALUE
	}

	const order = compareValues(left, right, context)

	switch (op) {
		case "=":
			return { type: "boolean", value: order === 0 }
		case "<>":
			return { type: "boolean", value: order !== 0 }
		case "<":
			return { type: "boolean", value: order < 0 }
		case ">":
			return { type: "boolean", value: order > 0 }
		case "<=":
			return { type: "boolean", value: order <= 0 }
		default:
			return { type: "boolean", value: order >= 0 }
	}
}

// The order of two non-Null scalars (-1, 0, 1), with the Variant comparison rules:
// - two strings compare as text (Option Compare Text: case-insensitively, without building lower-case copies);
// - Empty against a string compares as "" (`If v = ""` with v never assigned is True);
// - a number, Boolean or Date against a string compares as numbers when the string is numeric text; otherwise a
//   Boolean or Date compares by its text form (`If cell.Value = "True"`), and a number is less;
// - everything else compares as numbers (Empty as 0).
//
// Documented deviation: VBA picks the number-against-string rule by the operands'
// declared types, which the VM's values do not carry (a Long variable and a Variant holding a Long are the same
// value). A typed number against non-numeric text is error 13 in VBA (`Dim n As Long: If n = "" Then`) and "number
// less" here; a numeric Variant against a String Variant holding numeric text is "number less" in VBA and a numeric
// comparison here. The rule used is the one VBA applies to a typed number against numeric text, and the Variant rule
// otherwise. For a Boolean or Date it is the rule of a Variant against a String: VBA calls a Boolean or Date Variant
// less than any String Variant, and converts the text for a declared Boolean or Date (`b = "TRUE"`,
// `d > "9/1/2020"`). No comparison raises where VBA would not.
export function compareValues(left: MacroConstValue, right: MacroConstValue, context: MacroScalarContext): number {
	const compareText = context.compareText

	if (left.type === "string" && right.type === "string") {
		return compareStrings(left.value, right.value, compareText)
	}

	if (left.type === "string" || right.type === "string") {
		const text = left.type === "string" ? left.value : right.type === "string" ? right.value : ""
		const other = left.type === "string" ? right : left
		const sign = left.type === "string" ? -1 : 1

		if (other.type === "empty") {
			return sign * compareStrings("", text, compareText)
		}

		if (other.type === "number" || other.type === "boolean" || other.type === "date") {
			const number = parseNumericText(text)

			if (number === undefined) {
				return sign * (other.type === "number" ? -1 : compareStrings(textOf(other, context), text, compareText))
			}

			const value = numericOf(other).value

			return sign * (value < number ? -1 : value > number ? 1 : 0)
		}
	}

	const a = numericOf(left).value
	const b = numericOf(right).value

	return a < b ? -1 : a > b ? 1 : 0
}

// Lower case of every UTF-16 code unit (the one-character lower case when that is one code unit, the unit itself
// otherwise), built on first use (128 KB, once per worker): a comparison or a Like match then folds each character in
// constant time, without allocating. The string built-ins (LCase, and InStr, Replace, Split and Filter in text
// comparison) read the same table, so they agree with StrComp and =.
let foldTable: Uint16Array | undefined

function buildFoldTable(): Uint16Array {
	const table = new Uint16Array(0x10000)

	for (let code = 0; code < 0x10000; code++) {
		if (code < 0x80) {
			table[code] = code >= 0x41 && code <= 0x5a ? code + 0x20 : code
			continue
		}

		const lower = String.fromCharCode(code).toLowerCase()

		table[code] = lower.length === 1 ? lower.charCodeAt(0) : code
	}

	return table
}

// The lower-case table above, built on first use.
export function lowerCaseTable(): Uint16Array {
	foldTable ??= buildFoldTable()

	return foldTable
}

// One UTF-16 code unit folded to lower case (Option Compare Text): ASCII directly, the rest through the table.
function foldUnit(code: number): number {
	if (code < 0x80) {
		return code >= 0x41 && code <= 0x5a ? code + 0x20 : code
	}

	return lowerCaseTable()[code] ?? code
}

// a against b by code unit (Option Compare Binary) or case-insensitively (Option Compare Text): -1, 0 or 1. Linear,
// and it allocates nothing for ASCII text.
export function compareStrings(a: string, b: string, compareText: boolean): number {
	if (!compareText) {
		return a < b ? -1 : a > b ? 1 : 0
	}

	const length = Math.min(a.length, b.length)

	for (let i = 0; i < length; i++) {
		const x = a.charCodeAt(i)
		const y = b.charCodeAt(i)

		if (x === y) {
			continue
		}

		const fx = foldUnit(x)
		const fy = foldUnit(y)

		if (fx !== fy) {
			return fx < fy ? -1 : 1
		}
	}

	return a.length < b.length ? -1 : a.length > b.length ? 1 : 0
}

// A logical operator with one Null operand: the other operand where it decides the result (0 And Null, n Or Null and
// Null Imp n for n other than 0), Not n for n Imp Null unless n is -1, Null otherwise. Non-numeric text gives Null
// instead of error 13.
function logicalWithNull(op: string, operand: MacroConstValue, nullLeft: boolean): MacroConstValue {
	if (operand.type === "string" && parseNumericText(operand.value) === undefined) {
		return NULL_VALUE
	}

	const n = integralOf(operand)
	const value = operand.type === "boolean" ? operand : checkedNumber(n.value, n.type)

	switch (op) {
		case "and":
			return n.value === 0 ? value : NULL_VALUE
		case "or":
			return n.value !== 0 ? value : NULL_VALUE
		case "imp":
			if (nullLeft) {
				return n.value !== 0 ? value : NULL_VALUE
			}

			return n.value === -1 ? NULL_VALUE : unaryOp("not", value)
		default:
			return NULL_VALUE
	}
}

function logical(op: string, left: MacroConstValue, right: MacroConstValue): MacroConstValue {
	if (left.type === "null") {
		return right.type === "null" ? NULL_VALUE : logicalWithNull(op, right, true)
	}

	if (right.type === "null") {
		return logicalWithNull(op, left, false)
	}

	if (left.type === "boolean" && right.type === "boolean") {
		const a = left.value
		const b = right.value
		const value = op === "and" ? a && b : op === "or" ? a || b : op === "xor" ? a !== b : op === "eqv" ? a === b : !a || b

		return { type: "boolean", value }
	}

	const x = integralOf(left)
	const y = integralOf(right)
	const a = BigInt(x.value)
	const b = BigInt(y.value)
	const value = op === "and" ? a & b : op === "or" ? a | b : op === "xor" ? a ^ b : op === "eqv" ? ~(a ^ b) : ~a | b

	return checkedNumber(Number(BigInt.asIntN(64, value)), wider(x.type, y.type))
}

// ---------------------------------------------------------------------------------------------------------------
// Let-coercion

// value converted to a declared scalar type (an assignment, a typed Const, a parameter default). Object types are
// not scalar: the caller handles them.
export function convertTo(value: MacroConstValue, base: MacroScalarType, context: MacroScalarContext): MacroConstValue {
	if (base === "variant") {
		return value
	}

	if (value.type === "null") {
		return invalidNull()
	}

	switch (base) {
		case "string":
			return { type: "string", value: textOf(value, context) }
		case "boolean":
			if (value.type === "boolean") {
				return value
			}

			if (value.type === "string") {
				const lower = value.value.trim().toLowerCase()

				if (lower === "true" || lower === "false") {
					return { type: "boolean", value: lower === "true" }
				}
			}

			return { type: "boolean", value: numericOf(value).value !== 0 }
		case "date":
			return checkedDate(value.type === "string" ? context.textDate(value.value) : numericOf(value).value)
		case "single":
		case "double":
		case "currency":
			return checkedNumber(numericOf(value).value, base)
		case "byte":
		case "integer":
		case "long":
		case "longlong":
			return checkedNumber(roundHalfEven(numericOf(value).value), base)
		default:
			return typeMismatch()
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Like

// Kinds of a compiled Like pattern element.
const LIKE_CHAR = 0
const LIKE_ANY = 1
const LIKE_DIGIT = 2
const LIKE_STAR = 3
const LIKE_SET = 4
const LIKE_NOT_SET = 5

// A compiled Like pattern: one element per position, typed arrays only (a pattern may be millions of characters).
export interface MacroLikePattern {
	readonly kinds: Uint8Array
	// LIKE_CHAR: the character (folded under Option Compare Text); a set: the start of its ranges in ranges.
	readonly values: Int32Array
	// A set's range count.
	readonly counts: Int32Array
	// Inclusive [low, high] pairs of every set, folded under Option Compare Text.
	readonly ranges: Int32Array
	readonly length: number
	// The work of one text character at most: each position costs one step, a set one per range (inSet scans them).
	readonly weight: number
	readonly compareText: boolean
}

function invalidPattern(): never {
	throw new MacroScalarError(93, "Invalid pattern string")
}

// Compiles a Like pattern in one pass (`?`, `#`, `*`, `[list]`, `[!list]` with ranges): error 93 for an unterminated
// list or a descending range. Never a JS RegExp.
export function compileLike(pattern: string, compareText: boolean): MacroLikePattern {
	const length = pattern.length
	const kinds = new Uint8Array(length)
	const values = new Int32Array(length)
	const counts = new Int32Array(length)
	const ranges: number[] = []
	let n = 0
	let i = 0

	while (i < length) {
		const c = pattern.charCodeAt(i)

		if (c === 0x3f) {
			kinds[n] = LIKE_ANY
			i++
		} else if (c === 0x23) {
			kinds[n] = LIKE_DIGIT
			i++
		} else if (c === 0x2a) {
			// Consecutive stars are one.
			if (n === 0 || kinds[n - 1] !== LIKE_STAR) {
				kinds[n] = LIKE_STAR
			} else {
				n--
			}

			i++
		} else if (c === 0x5b) {
			i++

			let negate = false

			if (pattern.charCodeAt(i) === 0x21) {
				negate = true
				i++
			}

			const start = ranges.length
			let closed = false

			while (i < length) {
				const low = pattern.charCodeAt(i)

				if (low === 0x5d) {
					closed = true
					i++
					break
				}

				let high = low

				if (pattern.charCodeAt(i + 1) === 0x2d && i + 2 < length && pattern.charCodeAt(i + 2) !== 0x5d) {
					high = pattern.charCodeAt(i + 2)

					if (high < low) {
						invalidPattern()
					}

					i += 3
				} else {
					i++
				}

				ranges.push(low, high)
			}

			if (!closed) {
				invalidPattern()
			}

			kinds[n] = negate ? LIKE_NOT_SET : LIKE_SET
			values[n] = start
			counts[n] = (ranges.length - start) / 2
		} else {
			kinds[n] = LIKE_CHAR
			values[n] = compareText ? foldUnit(c) : c
			i++
		}

		n++
	}

	let weight = 0

	for (let k = 0; k < n; k++) {
		weight += Math.max(1, counts[k]!)
	}

	return { kinds, values, counts, ranges: Int32Array.from(ranges), length: n, weight, compareText }
}

function inSet(pattern: MacroLikePattern, at: number, code: number): boolean {
	const ranges = pattern.ranges
	const start = pattern.values[at]!
	const end = start + pattern.counts[at]! * 2
	const folded = pattern.compareText ? foldUnit(code) : code

	for (let r = start; r < end; r += 2) {
		const low = ranges[r]!
		const high = ranges[r + 1]!

		if (code >= low && code <= high) {
			return true
		}

		if (pattern.compareText && folded >= foldUnit(low) && folded <= foldUnit(high)) {
			return true
		}
	}

	return false
}

// The work a match of text against pattern does at most, in steps: what the VM charges to the instruction budget
// before it runs.
// Every text character may visit every pattern position, and a set position scans all of its ranges.
export function likeSteps(textLength: number, pattern: MacroLikePattern): number {
	return (textLength + 1) * (pattern.weight + 1)
}

// text Like pattern: a breadth-first simulation over pattern positions, O(text × pattern) with no backtracking, so a
// pathological pattern cannot stall the VM between yields.
export function likeMatch(text: string, pattern: MacroLikePattern): boolean {
	const m = pattern.length
	const kinds = pattern.kinds
	const values = pattern.values
	let current = new Uint8Array(m + 1)
	let next = new Uint8Array(m + 1)
	let active: number[] = []
	let upcoming: number[] = []
	const add = (set: Uint8Array, list: number[], state: number): void => {
		let s = state

		while (s <= m && set[s] === 0) {
			set[s] = 1
			list.push(s)

			// A star also matches nothing: its successor is active too.
			if (s < m && kinds[s] === LIKE_STAR) {
				s++
			} else {
				break
			}
		}
	}

	add(current, active, 0)

	for (let i = 0; i < text.length && active.length > 0; i++) {
		const code = text.charCodeAt(i)

		for (const state of active) {
			if (state === m) {
				continue
			}

			let advance = false

			switch (kinds[state]) {
				case LIKE_CHAR:
					advance = values[state] === (pattern.compareText ? foldUnit(code) : code)
					break
				case LIKE_ANY:
					advance = true
					break
				case LIKE_DIGIT:
					advance = code >= 0x30 && code <= 0x39
					break
				case LIKE_STAR:
					add(next, upcoming, state)
					break
				case LIKE_SET:
					advance = inSet(pattern, state, code)
					break
				default:
					advance = !inSet(pattern, state, code)
			}

			if (advance) {
				add(next, upcoming, state + 1)
			}
		}

		for (const state of active) {
			current[state] = 0
		}

		const set = current
		const list = active

		current = next
		next = set
		active = upcoming
		upcoming = list
		upcoming.length = 0
	}

	return current[m] === 1
}

// ---------------------------------------------------------------------------------------------------------------
// Dates as text

const DATE_PARTS: DateParts = { year: 0, month: 0, day: 0, weekday: 0 }

// An OLE date serial as VBA's text (CStr) in the en-US short formats Filen runs with: "1/2/2020", "3:04:05 PM",
// "1/2/2020 3:04:05 PM". A whole serial is the date alone, a serial within one day of 0 the time alone.
export function dateText(serial: number): string {
	const day = Math.trunc(serial)
	let seconds = Math.round(Math.abs(serial - day) * 86_400)
	let whole = day

	if (seconds >= 86_400) {
		seconds -= 86_400
		whole += serial < 0 ? -1 : 1
	}

	const parts = serialDate(whole, ISO_1900, DATE_PARTS)
	const date = `${parts.month}/${parts.day}/${parts.year}`

	if (seconds === 0 && whole !== 0) {
		return date
	}

	const hours = Math.floor(seconds / 3600)
	const minutes = Math.floor((seconds % 3600) / 60)
	const secs = seconds % 60
	const time = `${hours % 12 === 0 ? 12 : hours % 12}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`

	return whole === 0 ? time : `${date} ${time}`
}

// Characters of text a date is read from at most; longer text is not a date.
const DATE_TEXT_CHARS = 64

// Reads up to `max` digits at text[at], or -1.
function digitsAt(text: string, at: number, max: number): { value: number; end: number } | undefined {
	let end = at
	let value = 0

	while (end < text.length && end - at < max && isDigit(text.charCodeAt(end))) {
		value = value * 10 + text.charCodeAt(end) - 0x30
		end++
	}

	return end === at ? undefined : { value, end }
}

function skipSpaces(text: string, at: number): number {
	let i = at

	while (i < text.length && text.charCodeAt(i) === 0x20) {
		i++
	}

	return i
}

// The time "h:mm[:ss] [AM|PM]" at text[at] as a fraction of a day, with where it ends; undefined when there is none.
function timeAt(text: string, at: number): { value: number; end: number } | undefined {
	const hours = digitsAt(text, at, 2)

	if (hours === undefined || text.charCodeAt(hours.end) !== 0x3a) {
		return undefined
	}

	const minutes = digitsAt(text, hours.end + 1, 2)

	if (minutes === undefined) {
		return undefined
	}

	let end = minutes.end
	let seconds = 0

	if (text.charCodeAt(end) === 0x3a) {
		const s = digitsAt(text, end + 1, 2)

		if (s === undefined) {
			return undefined
		}

		seconds = s.value
		end = s.end
	}

	let hour = hours.value
	const marker = skipSpaces(text, end)
	const suffix = text.slice(marker, marker + 2).toLowerCase()

	if (suffix === "am" || suffix === "pm") {
		if (hour < 1 || hour > 12) {
			return undefined
		}

		hour = (hour % 12) + (suffix === "pm" ? 12 : 0)
		end = marker + 2
	}

	if (hour > 23 || minutes.value > 59 || seconds > 59) {
		return undefined
	}

	return { value: (hour * 3600 + minutes.value * 60 + seconds) / 86_400, end }
}

// Text as an OLE date serial (CDate, a String stored into a Date): "m/d/yyyy", "yyyy-mm-dd" (`-` or `/`), either
// followed by a time, or a time alone. Two-digit years 0-29 are 20xx and 30-99 are 19xx. Type mismatch otherwise.
// One linear pass over at most DATE_TEXT_CHARS characters.
export function textDate(text: string): number {
	const trimmed = text.trim()

	if (trimmed.length === 0 || trimmed.length > DATE_TEXT_CHARS) {
		return typeMismatch()
	}

	const timeOnly = timeAt(trimmed, 0)

	if (timeOnly !== undefined && skipSpaces(trimmed, timeOnly.end) === trimmed.length) {
		return timeOnly.value
	}

	const first = digitsAt(trimmed, 0, 4)
	const separator = first === undefined ? 0 : trimmed.charCodeAt(first.end)

	if (first === undefined || (separator !== 0x2f && separator !== 0x2d)) {
		return typeMismatch()
	}

	const second = digitsAt(trimmed, first.end + 1, 2)

	if (second === undefined || trimmed.charCodeAt(second.end) !== separator) {
		return typeMismatch()
	}

	const third = digitsAt(trimmed, second.end + 1, 4)

	if (third === undefined) {
		return typeMismatch()
	}

	const isoOrder = first.end === 4
	let year = isoOrder ? first.value : third.value
	const month = isoOrder ? second.value : first.value
	const day = isoOrder ? third.value : second.value

	if (!isoOrder && third.end - (second.end + 1) <= 2) {
		year += year < 30 ? 2000 : 1900
	}

	if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
		return typeMismatch()
	}

	let serial = dateSerial(year, month, day, ISO_1900)
	let end = third.end

	if (end < trimmed.length) {
		const time = timeAt(trimmed, skipSpaces(trimmed, end))

		if (time === undefined) {
			return typeMismatch()
		}

		serial += serial < 0 ? -time.value : time.value
		end = time.end
	}

	if (skipSpaces(trimmed, end) !== trimmed.length) {
		return typeMismatch()
	}

	return serial
}

function daysInMonth(year: number, month: number): number {
	if (month === 2) {
		return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
	}

	return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

// The scalar contexts of a module's Option Compare, with the en-US date text above.
export const MACRO_SCALAR_BINARY: MacroScalarContext = Object.freeze({ compareText: false, dateText, textDate })
export const MACRO_SCALAR_TEXT: MacroScalarContext = Object.freeze({ compareText: true, dateText, textDate })
