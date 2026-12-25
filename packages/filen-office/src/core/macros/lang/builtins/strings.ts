import { formatValue, numFmt, showsMinus } from "../../../sheet/numfmt"
import { ISO_1900 } from "../../../sheet/numfmt/date"
import { CP1252_HIGH } from "../../../text/codepage"
import type { MacroTypeDesc } from "../bytecode"
import {
	compareStrings,
	lowerCaseTable,
	type MacroNumberType,
	MacroScalarError,
	numberText,
	numericOf,
	overflow,
	parseNumericText,
	roundHalfEven,
	textOf
} from "../coerce"
import { notSupported, raise } from "../errors"
import {
	type MacroArgNames,
	type MacroArray,
	type MacroNativeContext,
	type MacroScalar,
	type MacroSlotValue,
	type MacroValue,
	EMPTY_STRING,
	NULL,
	numberValue,
	sliceText,
	stringValue
} from "../variant"
import type { MacroNative } from "../vm"
import {
	bindArgs,
	chargeBuilt,
	compareArg,
	longArg,
	type MacroArgs,
	native,
	numberArg,
	optionalBoolean,
	optionalLong,
	required,
	scalarOf,
	shortText,
	TextBuilder,
	textArg,
	typedNumber
} from "./convert"
import {
	dateArg,
	datePartsOf,
	firstDayArg,
	firstWeekArg,
	GREGORIAN_CYCLE_DAYS,
	isOleDate,
	linearOf,
	longDateText,
	longTimeText,
	type MacroDateParts,
	shortDateText,
	weekdayFrom,
	weekOfYear
} from "./dates"

// String built-ins: Len, Left, Right and Mid (and their B variants), InStr, InStrRev,
// Replace, Split, Join, Filter, Trim, LTrim, RTrim, UCase, LCase, StrComp, StrReverse, Space, String, Chr, ChrW, Asc,
// AscW, Val, Str, Hex, Oct, StrConv (case modes), and Format, FormatNumber, FormatCurrency, FormatPercent and
// FormatDateTime.
//
// Every argument is attacker data up to MACRO_HEAP_LIMITS.stringChars long:
// - Searches are linear: KMP over code units (folded for text comparison); only a needle of at most SHORT_NEEDLE
//   units in binary comparison uses the engine's search, whose work is then at most that many steps per character.
//   The work is charged before it is done: InStr and InStrRev charge chunk by chunk, so a loop over every match pays
//   for what it scans; the others charge the whole text once.
// - A result's length is computed before it is built and charged (error 7 over the per-value cap): Replace and Split
//   count their matches in a first pass.
// - Case mapping is per UTF-16 code unit, so a result never grows (VBA keeps the length too).
// - Format runs number and date codes through core/sheet/numfmt after translating VBA's own tokens (n, q, w, ww, y,
//   ddddd, dddddd, ttttt, c, AMPM), and string codes (@ & < > !) through its own placeholder fill. Codes are capped
//   at FORMAT_CODE_CHARS characters (error 5 beyond, a documented deviation).

// Needles this short (binary comparison) are searched with the engine's indexOf: at most this many steps per
// character in the worst case.
const SHORT_NEEDLE = 8

// Characters InStr and InStrRev charge and scan at a time: the first chunk, doubled for each next one up to the last.
const SEARCH_CHUNK_MIN = 64
const SEARCH_CHUNK_MAX = 65_536

// The longest format code Format accepts.
const FORMAT_CODE_CHARS = 1024

// Format's translated number codes kept (code text is attacker data: bounded, cleared when full).
const FORMAT_CACHE_SIZE = 256

// The element type of the String arrays Split and Filter return.
const STRING_ELEMENT: MacroTypeDesc = Object.freeze({
	base: "string",
	className: undefined,
	module: -1,
	udt: -1,
	stringLength: 0,
	array: "none",
	bounds: [],
	autoNew: false,
	cells: 1
})

// ---------------------------------------------------------------------------------------------------------------
// Case mapping

// One code unit's single-unit upper case (the unit itself when the mapping is longer), built on first use: 128 KB,
// once per worker. The lower-case table is coerce.ts's, the one text comparison folds with.
let upperTable: Uint16Array | undefined

function buildUpperTable(): Uint16Array {
	const table = new Uint16Array(0x10000)

	for (let code = 0; code < 0x10000; code++) {
		if (code < 0x80) {
			table[code] = code >= 0x61 && code <= 0x7a ? code - 0x20 : code
			continue
		}

		const mapped = String.fromCharCode(code).toUpperCase()

		table[code] = mapped.length === 1 ? mapped.charCodeAt(0) : code
	}

	return table
}

function caseTable(upper: boolean): Uint16Array {
	if (upper) {
		upperTable ??= buildUpperTable()

		return upperTable
	}

	return lowerCaseTable()
}

function isAscii(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) >= 0x80) {
			return false
		}
	}

	return true
}

// text in upper or lower case, one code unit for one. Charged first.
function mapCase(ctx: MacroNativeContext, text: string, upper: boolean): string {
	chargeBuilt(ctx, text.length)

	if (isAscii(text)) {
		return upper ? text.toUpperCase() : text.toLowerCase()
	}

	const table = caseTable(upper)
	const builder = new TextBuilder()

	for (let i = 0; i < text.length; i++) {
		builder.code(table[text.charCodeAt(i)] ?? 0)
	}

	return builder.finish()
}

// vbProperCase: the first letter of every word upper, the rest lower.
function properCase(ctx: MacroNativeContext, text: string): string {
	chargeBuilt(ctx, text.length)

	const upper = caseTable(true)
	const lower = caseTable(false)
	const builder = new TextBuilder()
	let start = true

	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i)
		const separator = code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c || code === 0

		builder.code(separator ? code : ((start ? upper[code] : lower[code]) ?? code))
		start = separator
	}

	return builder.finish()
}

// ---------------------------------------------------------------------------------------------------------------
// Searching

// A needle prepared for repeated searches, forward or backward (InStrRev).
class Matcher {
	readonly length: number
	private readonly needle: string
	private readonly short: boolean
	private readonly reverse: boolean
	private readonly fold: Uint16Array | undefined
	private readonly units: Uint16Array
	private readonly fail: Int32Array
	// Needle units matched where the last scan stopped: the next chunk of the same search goes on from there.
	private matched = 0

	constructor(ctx: MacroNativeContext, needle: string, compareText: boolean, reverse: boolean) {
		const m = needle.length

		this.length = m
		this.needle = needle
		this.reverse = reverse
		this.short = !compareText && m <= SHORT_NEEDLE
		this.fold = compareText ? caseTable(false) : undefined

		if (this.short || m === 0) {
			this.units = new Uint16Array(0)
			this.fail = new Int32Array(0)

			return
		}

		// The pattern and its failure table: 6 bytes per needle unit, charged before they exist.
		ctx.ledger.charge(64 + 6 * m)
		ctx.chargeSteps(2 * m)

		const units = new Uint16Array(m)
		const fail = new Int32Array(m)

		for (let k = 0; k < m; k++) {
			units[k] = this.unit(needle, reverse ? m - 1 - k : k)
		}

		let j = 0

		for (let q = 1; q < m; q++) {
			while (j > 0 && units[j] !== units[q]) {
				j = fail[j - 1] ?? 0
			}

			if (units[j] === units[q]) {
				j++
			}

			fail[q] = j
		}

		this.units = units
		this.fail = fail
	}

	private unit(text: string, index: number): number {
		const code = text.charCodeAt(index)

		return this.fold === undefined ? code : (this.fold[code] ?? code)
	}

	// Steps of searching span characters (charged before the search).
	cost(span: number): number {
		return this.short ? span * Math.max(1, this.length) : 2 * span
	}

	// The first occurrence starting at from or later, or -1.
	next(text: string, from: number): number {
		const m = this.length

		if (m === 0) {
			return from <= text.length ? from : -1
		}

		if (this.short) {
			return text.indexOf(this.needle, from)
		}

		this.matched = 0

		return this.scan(text, from, text.length)
	}

	// The first occurrence in text[from, to), or (reverse) the last one, or -1. Charges what it scans.
	search(ctx: MacroNativeContext, text: string, from: number, to: number): number {
		const span = to - from
		let chunk = SEARCH_CHUNK_MIN

		this.matched = 0

		for (let done = 0; done < span;) {
			const size = Math.min(chunk, span - done)

			ctx.chargeSteps(this.cost(size))

			const start = this.reverse ? to - done - size : from + done
			const at = this.short ? this.window(text, start, start + size, from, to) : this.scan(text, start, start + size)

			if (at >= 0) {
				return at
			}

			done += size
			chunk = Math.min(2 * chunk, SEARCH_CHUNK_MAX)
		}

		return -1
	}

	// A short needle's occurrence in text[from, to) that starts, or (reverse) ends, on a character of the chunk
	// [start, end). Searched in a slice: indexOf and lastIndexOf take no bound for where they stop.
	private window(text: string, start: number, end: number, from: number, to: number): number {
		const overlap = this.length - 1

		if (this.reverse) {
			const first = Math.max(from, start - overlap)
			const at = text.slice(first, end).lastIndexOf(this.needle)

			return at < 0 ? -1 : first + at
		}

		const at = text.slice(start, Math.min(to, end + overlap)).indexOf(this.needle)

		return at < 0 ? -1 : start + at
	}

	// KMP over text[from, to), forward from from or (reverse) backward from to, with matched units already found.
	private scan(text: string, from: number, to: number): number {
		const m = this.length
		const units = this.units
		const fail = this.fail
		const span = to - from
		let j = this.matched

		for (let i = 0; i < span; i++) {
			const c = this.unit(text, this.reverse ? to - 1 - i : from + i)

			while (j > 0 && units[j] !== c) {
				j = fail[j - 1] ?? 0
			}

			if (units[j] === c) {
				j++
			}

			if (j === m) {
				return this.reverse ? to - 1 - i : from + i - m + 1
			}
		}

		this.matched = j

		return -1
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers

// text[start, end) as a value: the argument itself when that is all of it, else a charged, detached copy.
function piece(ctx: MacroNativeContext, value: MacroScalar, text: string, start: number, end: number): MacroScalar {
	if (start === 0 && end === text.length) {
		return value.type === "string" ? value : shortText(ctx, text)
	}

	if (end <= start) {
		return EMPTY_STRING
	}

	chargeBuilt(ctx, end - start)

	return stringValue(sliceText(text, start, end))
}

// The string argument of a Variant string function: Null passes through as undefined.
function stringOrNull(ctx: MacroNativeContext, value: MacroValue): { scalar: MacroScalar; text: string } | undefined {
	const scalar = scalarOf(value)

	if (scalar.type === "null") {
		return undefined
	}

	return { scalar, text: textOf(scalar, ctx.scalar) }
}

// A Long argument that must not be negative (error 5).
function countArg(ctx: MacroNativeContext, value: MacroValue): number {
	const n = longArg(ctx, value)

	return n >= 0 ? n : raise(5)
}

// A fresh String array of count elements (0-based), charged; the caller fills data.
function stringArray(ctx: MacroNativeContext, count: number): MacroArray {
	ctx.allocArray(count)

	return {
		type: "array",
		element: STRING_ELEMENT,
		dims: [[0, count - 1]],
		data: new Array<MacroSlotValue>(count),
		fixed: false,
		mark: 0
	}
}

// A one-dimensional array argument (Join, Filter): error 13 for a non-array, 5 for another shape.
function vectorArg(value: MacroValue): MacroArray {
	if (value.type !== "array") {
		return raise(13)
	}

	return value.dims.length === 1 ? value : raise(5)
}

// An element of an array as text (Join, Filter).
function elementText(ctx: MacroNativeContext, element: MacroSlotValue | undefined): string {
	if (element === undefined || element.type === "ref" || element.type === "enumerator") {
		return ""
	}

	return textArg(ctx, element)
}

// Windows-1252 for Chr, Asc and String with a code (the en-US ANSI code page).
function ansiChar(code: number): number {
	return code >= 0x80 && code <= 0x9f ? (CP1252_HIGH[code - 0x80] ?? code) : code
}

function ansiCode(unit: number): number {
	if (unit < 0x80 || (unit >= 0xa0 && unit <= 0xff)) {
		return unit
	}

	const index = CP1252_HIGH.indexOf(unit)

	return index >= 0 ? 0x80 + index : 0x3f
}

// ---------------------------------------------------------------------------------------------------------------
// Len, Left, Right, Mid

function len(ctx: MacroNativeContext, value: MacroValue, bytes: boolean): MacroScalar {
	if (value.type === "udt") {
		return notSupported("Len of a user-defined type")
	}

	const text = stringOrNull(ctx, value)

	if (text === undefined) {
		return NULL
	}

	return numberValue(text.text.length * (bytes ? 2 : 1), "long")
}

function left(ctx: MacroNativeContext, args: MacroArgs, right: boolean, bytes: boolean): MacroScalar {
	const value = required(args, 0)
	let count = countArg(ctx, required(args, 1))
	const text = stringOrNull(ctx, value)

	if (text === undefined) {
		return NULL
	}

	if (bytes) {
		count = Math.floor(count / 2)
	}

	const length = text.text.length
	const take = Math.min(count, length)

	return right ? piece(ctx, text.scalar, text.text, length - take, length) : piece(ctx, text.scalar, text.text, 0, take)
}

function mid(ctx: MacroNativeContext, args: MacroArgs, bytes: boolean): MacroScalar {
	const value = required(args, 0)
	let start = longArg(ctx, required(args, 1))
	const lengthArg = args[2]
	let count = lengthArg === undefined ? -1 : countArg(ctx, lengthArg)

	if (start < 1) {
		return raise(5)
	}

	const text = stringOrNull(ctx, value)

	if (text === undefined) {
		return NULL
	}

	if (bytes) {
		start = Math.floor((start - 1) / 2) + 1
		count = count < 0 ? count : Math.floor(count / 2)
	}

	const length = text.text.length

	if (start > length) {
		return EMPTY_STRING
	}

	const end = count < 0 ? length : Math.min(length, start - 1 + count)

	return piece(ctx, text.scalar, text.text, start - 1, end)
}

// Trim, LTrim, RTrim: spaces only (not tabs), as VBA.
function trim(ctx: MacroNativeContext, value: MacroValue, leading: boolean, trailing: boolean): MacroScalar {
	const text = stringOrNull(ctx, value)

	if (text === undefined) {
		return NULL
	}

	const s = text.text

	ctx.chargeSteps(s.length)

	let start = 0
	let end = s.length

	while (leading && start < end && s.charCodeAt(start) === 0x20) {
		start++
	}

	while (trailing && end > start && s.charCodeAt(end - 1) === 0x20) {
		end--
	}

	return piece(ctx, text.scalar, s, start, end)
}

// ---------------------------------------------------------------------------------------------------------------
// InStr, InStrRev, Replace, Split, Join, Filter

const INSTR_PARAMS: readonly string[] = ["start", "string1", "string2", "compare"]
const INSTR_SHORT_PARAMS: readonly string[] = ["string1", "string2"]

// InStr([start,] string1, string2[, compare]): with two positional arguments the start is omitted.
function instr(ctx: MacroNativeContext, raw: readonly MacroValue[], names: MacroArgNames): MacroScalar {
	let args: MacroArgs

	if (names === undefined && raw.length <= 2) {
		const short = bindArgs(raw, undefined, INSTR_SHORT_PARAMS)

		args = [undefined, short[0], short[1], undefined]
	} else {
		args = bindArgs(raw, names, INSTR_PARAMS)
	}

	const start = args[0] === undefined ? 1 : longArg(ctx, args[0])
	const first = required(args, 1)
	const second = required(args, 2)
	const compareText = compareArg(ctx, args[3])

	if (start < 1) {
		return raise(5)
	}

	const haystack = stringOrNull(ctx, first)
	const needle = stringOrNull(ctx, second)

	if (haystack === undefined || needle === undefined) {
		return NULL
	}

	const text = haystack.text
	const pattern = needle.text

	if (text.length === 0 || start > text.length) {
		return numberValue(0, "long")
	}

	if (pattern.length === 0) {
		return numberValue(start, "long")
	}

	const matcher = new Matcher(ctx, pattern, compareText, false)

	return numberValue(matcher.search(ctx, text, start - 1, text.length) + 1, "long")
}

function instrRev(ctx: MacroNativeContext, args: MacroArgs): MacroScalar {
	const check = required(args, 0)
	const match = required(args, 1)
	let start = args[2] === undefined ? -1 : longArg(ctx, args[2])
	const compareText = compareArg(ctx, args[3])

	if (start === 0 || start < -1) {
		return raise(5)
	}

	const haystack = stringOrNull(ctx, check)
	const needle = stringOrNull(ctx, match)

	if (haystack === undefined || needle === undefined) {
		return NULL
	}

	const text = haystack.text

	if (start === -1) {
		start = text.length
	}

	if (needle.text.length === 0) {
		return numberValue(start, "long")
	}

	if (start > text.length) {
		return numberValue(0, "long")
	}

	const matcher = new Matcher(ctx, needle.text, compareText, true)

	return numberValue(matcher.search(ctx, text, 0, start) + 1, "long")
}

// Replace(expression, find, replace[, start[, count[, compare]]]): the result starts at start, as in VBA.
function replace(ctx: MacroNativeContext, args: MacroArgs): MacroScalar {
	const expression = required(args, 0)
	const findArg = required(args, 1)
	const replaceArg = required(args, 2)
	const start = args[3] === undefined ? 1 : longArg(ctx, args[3])
	const limit = args[4] === undefined ? -1 : longArg(ctx, args[4])
	const compareText = compareArg(ctx, args[5])

	if (start < 1 || limit < -1) {
		return raise(5)
	}

	// Unlike the other string functions, Replace raises 94 for a Null expression (VBA's reference says so).
	const source = scalarOf(expression)

	if (source.type === "null" || findArg.type === "null" || replaceArg.type === "null") {
		return raise(94)
	}

	const text = textOf(source, ctx.scalar)
	const find = textArg(ctx, findArg)
	const replacement = textArg(ctx, replaceArg)
	const from = start - 1

	if (from >= text.length) {
		return EMPTY_STRING
	}

	if (find.length === 0 || limit === 0) {
		return piece(ctx, source, text, from, text.length)
	}

	const matcher = new Matcher(ctx, find, compareText, false)
	const max = limit < 0 ? Number.POSITIVE_INFINITY : limit

	// Two passes over the text: count, then build.
	ctx.chargeSteps(2 * matcher.cost(text.length - from))

	let count = 0

	for (let at = matcher.next(text, from); at >= 0 && count < max; at = matcher.next(text, at + find.length)) {
		count++
	}

	if (count === 0) {
		return piece(ctx, source, text, from, text.length)
	}

	chargeBuilt(ctx, text.length - from + count * (replacement.length - find.length))

	const builder = new TextBuilder()
	let position = from

	for (let i = 0; i < count; i++) {
		const at = matcher.next(text, position)

		builder.range(text, position, at)
		builder.text(replacement)
		position = at + find.length
	}

	builder.range(text, position, text.length)

	return stringValue(builder.finish())
}

// Split(expression[, delimiter[, limit[, compare]]]): a 0-based String array.
function split(ctx: MacroNativeContext, args: MacroArgs): MacroArray {
	const expression = required(args, 0)
	const delimiterArg = args[1]
	const limit = args[2] === undefined ? -1 : longArg(ctx, args[2])
	const compareText = compareArg(ctx, args[3])

	if (limit < -1) {
		return raise(5)
	}

	if (expression.type === "null" || delimiterArg?.type === "null") {
		return raise(94)
	}

	const text = textArg(ctx, expression)
	const delimiter = delimiterArg === undefined ? " " : textArg(ctx, delimiterArg)

	if (text.length === 0 || limit === 0) {
		return stringArray(ctx, 0)
	}

	if (delimiter.length === 0 || limit === 1) {
		const array = stringArray(ctx, 1)

		array.data[0] = piece(ctx, scalarOf(expression), text, 0, text.length)

		return array
	}

	const matcher = new Matcher(ctx, delimiter, compareText, false)
	const maxCuts = limit < 0 ? Number.POSITIVE_INFINITY : limit - 1

	ctx.chargeSteps(2 * matcher.cost(text.length))

	let cuts = 0

	for (let at = matcher.next(text, 0); at >= 0 && cuts < maxCuts; at = matcher.next(text, at + delimiter.length)) {
		cuts++
	}

	const whole = scalarOf(expression)
	const array = stringArray(ctx, cuts + 1)
	let position = 0

	for (let i = 0; i < cuts; i++) {
		const at = matcher.next(text, position)

		array.data[i] = piece(ctx, whole, text, position, at)
		position = at + delimiter.length
	}

	array.data[cuts] = piece(ctx, whole, text, position, text.length)

	return array
}

// Join(sourcearray[, delimiter]): the length is summed first, then the text is built once.
function join(ctx: MacroNativeContext, args: MacroArgs): MacroScalar {
	const array = vectorArg(required(args, 0))
	const delimiterArg = args[1]

	if (delimiterArg?.type === "null") {
		return raise(94)
	}

	const delimiter = delimiterArg === undefined ? " " : textArg(ctx, delimiterArg)
	const data = array.data

	ctx.chargeSteps(data.length)

	let total = data.length > 0 ? delimiter.length * (data.length - 1) : 0

	for (const element of data) {
		total += elementText(ctx, element).length
	}

	chargeBuilt(ctx, total)

	const builder = new TextBuilder()

	for (let i = 0; i < data.length; i++) {
		if (i > 0) {
			builder.text(delimiter)
		}

		builder.text(elementText(ctx, data[i]))
	}

	return stringValue(builder.finish())
}

// Filter(sourcearray, match[, include[, compare]]): the elements that contain (or do not contain) match.
function filter(ctx: MacroNativeContext, args: MacroArgs): MacroArray {
	const array = vectorArg(required(args, 0))
	const matchArg = required(args, 1)
	const include = optionalBoolean(ctx, args[2], true)
	const compareText = compareArg(ctx, args[3])

	if (matchArg.type === "null") {
		return raise(94)
	}

	const matcher = new Matcher(ctx, textArg(ctx, matchArg), compareText, false)
	const data = array.data
	const keep = (text: string): boolean => {
		ctx.chargeSteps(matcher.cost(text.length) + 1)

		return matcher.next(text, 0) >= 0 === include
	}

	let count = 0

	for (const element of data) {
		if (keep(elementText(ctx, element))) {
			count++
		}
	}

	const result = stringArray(ctx, count)
	let at = 0

	for (const element of data) {
		const text = elementText(ctx, element)

		if (at < count && keep(text)) {
			ctx.allocString(text.length)
			result.data[at++] = stringValue(text)
		}
	}

	return result
}

// ---------------------------------------------------------------------------------------------------------------
// Val, Str, Hex, Oct

// Characters Val skips anywhere in the number.
function isBlank(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
}

function isDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39
}

// Digits Val keeps of each part of a decimal number; more integer digits than this overflow a Double anyway.
const VAL_DIGITS = 400

// Val(string): the leading number of the text, blanks ignored anywhere; &H and &O give an Integer, or a Long above
// &HFFFF or with the suffix &.
function val(ctx: MacroNativeContext, text: string): MacroScalar {
	ctx.chargeSteps(text.length)

	const n = text.length
	let i = 0
	const peek = (): number => {
		while (i < n && isBlank(text.charCodeAt(i))) {
			i++
		}

		return i < n ? text.charCodeAt(i) : -1
	}

	if (peek() === 0x26) {
		i++

		const kind = peek() | 0x20
		const radix = kind === 0x68 ? 16 : kind === 0x6f ? 8 : 0

		if (radix === 0) {
			return numberValue(0, "double")
		}

		i++

		let value = 0

		for (let c = peek(); c >= 0; c = peek()) {
			const lower = c | 0x20
			const digit = isDigit(c) ? c - 0x30 : radix === 16 && lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1

			if (digit < 0 || digit >= radix) {
				break
			}

			value = value * radix + digit

			if (value > 0xffffffff) {
				return overflow()
			}

			i++
		}

		if (value <= 0xffff && peek() !== 0x26) {
			return numberValue(value > 0x7fff ? value - 0x10000 : value, "integer")
		}

		return numberValue(value > 0x7fffffff ? value - 0x100000000 : value, "long")
	}

	let sign = ""
	let first = peek()

	if (first === 0x2d || first === 0x2b) {
		sign = first === 0x2d ? "-" : ""
		i++
		first = peek()
	}

	let integer = ""
	let fraction = ""
	let digits = 0

	for (let c = first; isDigit(c); c = peek()) {
		if (integer.length > 0 || c !== 0x30) {
			if (integer.length >= VAL_DIGITS) {
				return overflow()
			}

			integer += String.fromCharCode(c)
		}

		digits++
		i++
	}

	if (peek() === 0x2e) {
		i++

		for (let c = peek(); isDigit(c); c = peek()) {
			if (fraction.length < VAL_DIGITS) {
				fraction += String.fromCharCode(c)
			}

			digits++
			i++
		}
	}

	if (digits === 0) {
		return numberValue(0, "double")
	}

	let exponent = 0
	const marker = peek() | 0x20

	if (marker === 0x65 || marker === 0x64) {
		const save = i

		i++

		let negative = false
		let c = peek()

		if (c === 0x2d || c === 0x2b) {
			negative = c === 0x2d
			i++
			c = peek()
		}

		if (isDigit(c)) {
			for (; isDigit(c); c = peek()) {
				exponent = Math.min(exponent * 10 + (c - 0x30), 100_000)
				i++
			}

			exponent = negative ? -exponent : exponent
		} else {
			i = save
		}
	}

	const value = Number(`${sign}${integer.length > 0 ? integer : "0"}.${fraction.length > 0 ? fraction : "0"}e${exponent}`)

	return Number.isFinite(value) ? numberValue(value + 0, "double") : overflow()
}

// Str(number): a leading space for a number that is not negative.
function str(ctx: MacroNativeContext, value: MacroValue): MacroScalar {
	const scalar = scalarOf(value)

	switch (scalar.type) {
		case "null":
			return NULL
		case "boolean":
		case "date":
			return shortText(ctx, textOf(scalar, ctx.scalar))
		default: {
			const number = typedNumber(ctx, scalar)
			const text = numberText(number.value, number.type)

			return shortText(ctx, number.value < 0 ? text : ` ${text}`)
		}
	}
}

const LONG_MIN = -2_147_483_648
const LONG_MAX = 2_147_483_647

// Hex and Oct: a negative number in two's complement over its type's width (16 bits for an Integer or a Boolean,
// 32 within the Long range, else 64).
function radixText(ctx: MacroNativeContext, value: MacroValue, radix: 8 | 16): MacroScalar {
	const scalar = scalarOf(value)

	if (scalar.type === "null") {
		return NULL
	}

	if (scalar.type === "empty") {
		return shortText(ctx, "0")
	}

	const number = typedNumber(ctx, scalar)
	const n = roundHalfEven(number.value) + 0
	const type: MacroNumberType = number.type

	if (!Number.isSafeInteger(n)) {
		return overflow()
	}

	let text: string

	if (n >= 0) {
		text = n.toString(radix)
	} else if ((type === "integer" || type === "byte") && n >= -32_768) {
		text = (n + 0x10000).toString(radix)
	} else if (type !== "longlong" && n >= LONG_MIN && n <= LONG_MAX) {
		text = (n + 0x100000000).toString(radix)
	} else {
		text = BigInt.asUintN(64, BigInt(n)).toString(radix)
	}

	return shortText(ctx, text.toUpperCase())
}

// ---------------------------------------------------------------------------------------------------------------
// Format

// Value-dependent parts of a translated number code.
const PART_QUARTER = 0
const PART_WEEKDAY = 1
const PART_WEEK = 2
const PART_DAY_OF_YEAR = 3
const PART_YEAR2 = 4
const PART_YEAR4 = 5
const PART_SHORT_DATE = 6
const PART_LONG_DATE = 7
const PART_LONG_TIME = 8
const PART_GENERAL_DATE = 9
// AM/PM, am/pm, A/P and a/p (AMPM is AM/PM): numfmt's own token in a section with an hour (it switches the hour to
// the 12-hour clock), the value's half of the day as text otherwise (numfmt shows the token as written there).
const PART_AMPM_UPPER = 10
const PART_AMPM_LOWER = 11
const PART_AP_UPPER = 12
const PART_AP_LOWER = 13
// A [condition] of the section ([<0], [>=100]...), in order in NumberSection.conditions.
const PART_CONDITION = 14

// One section of a translated number code (the code's sections are split at unquoted ";").
interface NumberSection {
	readonly parts: readonly (string | number)[]
	readonly conditions: readonly string[]
	// The section shows a date or a time.
	readonly date: boolean
	// Parts other than the year need the value's date parts.
	readonly dynamic: boolean
	// The section has numfmt's hour token (h).
	readonly hour: boolean
	// The section has an elapsed time ([h], [m] or [s]): the value must be a date.
	readonly elapsed: boolean
	// Nothing between the section's semicolons: VBA shows the value with the first section's format.
	readonly empty: boolean
}

// A VBA number or date code as a numfmt code: per section, static text and parts filled in from the value.
interface NumberCode {
	readonly sections: readonly NumberSection[]
	// Some section shows a date or a time.
	readonly date: boolean
	// The first four sections reduced to their conditions and a letter each ("A" the first): numfmt formatting a value
	// with it names the section it picks, by numfmt's own rules (sign, zero, conditions).
	readonly probe: string
	// The whole code for a value whose section has no date (other sections' date parts as placeholders).
	readonly plain: string
	// Some section has a [condition].
	readonly conditional: boolean
}

const numberCodes = new Map<string, NumberCode>()

function lowerAscii(code: number): number {
	return code >= 0x41 && code <= 0x5a ? code + 0x20 : code
}

function isAsciiDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39
}

// The index after a [condition] starting at from ("[" then <, >, =, <=, >= or <>, then a number with an optional sign
// and fraction, then "]"), or -1 when the text there is not one.
function conditionEnd(code: string, from: number): number {
	let i = from + 1
	const op = code.charCodeAt(i)

	if (op !== 0x3c && op !== 0x3e && op !== 0x3d) {
		return -1
	}

	i++

	const next = code.charCodeAt(i)

	if ((op === 0x3c && (next === 0x3d || next === 0x3e)) || (op === 0x3e && next === 0x3d)) {
		i++
	}

	if (code.charCodeAt(i) === 0x2d || code.charCodeAt(i) === 0x2b) {
		i++
	}

	let digits = 0

	while (isAsciiDigit(code.charCodeAt(i))) {
		digits++
		i++
	}

	if (code.charCodeAt(i) === 0x2e) {
		i++

		while (isAsciiDigit(code.charCodeAt(i))) {
			digits++
			i++
		}
	}

	return digits > 0 && code.charCodeAt(i) === 0x5d ? i + 1 : -1
}

// [h], [hh], [m], [s]...: an elapsed time (one letter repeated).
function isElapsed(code: string, from: number, close: number): boolean {
	const letter = lowerAscii(code.charCodeAt(from + 1))

	if (close <= from + 1 || (letter !== 0x68 && letter !== 0x6d && letter !== 0x73)) {
		return false
	}

	for (let i = from + 2; i < close; i++) {
		if (lowerAscii(code.charCodeAt(i)) !== letter) {
			return false
		}
	}

	return true
}

// Translates a VBA code to numfmt's grammar: VBA's own date tokens become parts filled in from the value (n, the
// minute, becomes numfmt's minute letter), and letters VBA shows as written are escaped so numfmt never reads them
// as its own tokens (e, b, g, t, other letters and non-ASCII characters).
function translate(code: string): NumberCode {
	const cached = numberCodes.get(code)

	if (cached !== undefined) {
		return cached
	}

	const sections: NumberSection[] = []
	let parts: (string | number)[] = []
	let conditions: string[] = []
	let text = ""
	let date = false
	let dynamic = false
	let hour = false
	let elapsed = false
	let anyDate = false
	let conditional = false
	let probe = ""
	let hasDigit = false
	const endSection = (): void => {
		if (text.length > 0) {
			parts.push(text)
			text = ""
		}

		sections.push({ parts, conditions, date, dynamic, hour, elapsed, empty: parts.length === 0 })
		anyDate ||= date || elapsed
		conditional ||= conditions.length > 0
		// numfmt shows a number in one of the first four sections at most.
		if (sections.length <= 4) {
			probe += `${sections.length > 1 ? ";" : ""}${conditions.join("")}"${String.fromCharCode(0x40 + sections.length)}"`
		}
		parts = []
		conditions = []
		date = false
		dynamic = false
		hour = false
		elapsed = false
	}
	const part = (kind: number): void => {
		if (text.length > 0) {
			parts.push(text)
			text = ""
		}

		parts.push(kind)

		if (kind === PART_CONDITION) {
			return
		}

		date = true

		if (kind !== PART_YEAR2 && kind !== PART_YEAR4) {
			dynamic = true
		}
	}
	const n = code.length
	let i = 0

	while (i < n) {
		const ch = code.charAt(i)
		const c = lowerAscii(code.charCodeAt(i))
		// The length of the run of this letter, measured only where a letter is read as a token (each run once).
		const runOf = (): number => {
			let end = i + 1

			while (end < n && lowerAscii(code.charCodeAt(end)) === c) {
				end++
			}

			return end - i
		}

		switch (c) {
			case 0x22: {
				const close = code.indexOf('"', i + 1)
				const end = close < 0 ? n : close + 1

				text += code.slice(i, end)
				i = end
				continue
			}
			case 0x5f:
				// numfmt's "_" shows a space for the next character; VBA has no such token.
				text += "\\_"
				i++
				continue
			case 0x5c:
			case 0x2a:
				text += code.slice(i, i + 2)
				i += 2
				continue
			case 0x5b: {
				const close = code.indexOf("]", i + 1)
				const condition = conditionEnd(code, i)

				if (condition > 0) {
					conditions.push(code.slice(i, condition))
					part(PART_CONDITION)
					i = condition
				} else if (close < 0) {
					text += "\\["
					i++
				} else if (code.charCodeAt(i + 1) === 0x3d) {
					// Not a well-formed condition: shown as written (an unquoted < or > makes the code a string code).
					text += literal(code.slice(i, close + 1))
					i = close + 1
				} else {
					elapsed ||= isElapsed(code, i, close)
					text += code.slice(i, close + 1)
					i = close + 1
				}

				continue
			}
			case 0x30:
			case 0x23:
			case 0x3f:
				hasDigit = true
				text += ch
				i++
				continue
			case 0x3b:
				hasDigit = false
				endSection()
				i++
				continue
			case 0x79: {
				const run = runOf()

				part(run === 1 ? PART_DAY_OF_YEAR : run === 2 ? PART_YEAR2 : PART_YEAR4)
				i += run
				continue
			}
			case 0x71: {
				const run = runOf()

				for (let k = 0; k < run; k++) {
					part(PART_QUARTER)
				}

				i += run
				continue
			}
			case 0x77: {
				const run = runOf()

				for (let k = 0; k + 1 < run; k += 2) {
					part(PART_WEEK)
				}

				if (run % 2 === 1) {
					part(PART_WEEKDAY)
				}

				i += run
				continue
			}
			case 0x6e: {
				const run = runOf()

				date = true
				text += "น".repeat(run)
				i += run
				continue
			}
			case 0x64: {
				const run = runOf()

				if (run >= 6) {
					part(PART_LONG_DATE)
				} else if (run === 5) {
					part(PART_SHORT_DATE)
				} else {
					date = true
					text += "d".repeat(run)
				}

				i += run
				continue
			}
			case 0x74: {
				const run = runOf()

				if (run === 5) {
					part(PART_LONG_TIME)
				} else {
					text += "\\t".repeat(run)
				}

				i += run
				continue
			}
			case 0x63: {
				const run = runOf()

				for (let k = 0; k < run; k++) {
					part(PART_GENERAL_DATE)
				}

				i += run
				continue
			}
			case 0x68:
			case 0x6d:
			case 0x73: {
				const run = runOf()

				date = true
				hour ||= c === 0x68
				text += code.slice(i, i + run)
				i += run
				continue
			}
			case 0x61:
				// The first letter's case picks the case shown (VBA documents AM/PM and am/pm, A/P and a/p).
				if (code.slice(i, i + 5).toLowerCase() === "am/pm") {
					part(ch === "a" ? PART_AMPM_LOWER : PART_AMPM_UPPER)
					i += 5
				} else if (code.slice(i, i + 3).toLowerCase() === "a/p") {
					part(ch === "a" ? PART_AP_LOWER : PART_AP_UPPER)
					i += 3
				} else if (code.slice(i, i + 4).toLowerCase() === "ampm") {
					part(PART_AMPM_UPPER)
					i += 4
				} else {
					text += `\\${ch}`
					i++
				}

				continue
			case 0x65:
				if (hasDigit && (code.charAt(i + 1) === "+" || code.charAt(i + 1) === "-")) {
					text += code.slice(i, i + 2)
					i += 2
				} else {
					text += `\\${ch}`
					i++
				}

				continue
			default:
				break
		}

		// Other letters and every non-ASCII character are shown as written.
		text += (c >= 0x61 && c <= 0x7a) || c >= 0x80 || c === 0x21 ? `\\${ch}` : ch
		i++
	}

	endSection()

	// Another section's date parts never show there: numfmt only needs them to be valid tokens.
	let plain = ""

	for (let k = 0; k < sections.length; k++) {
		const item = sections[k]

		if (item === undefined) {
			continue
		}

		const shown = k === 1 || k === 2 ? emptyFallback(sections, k) : undefined

		plain +=
			(k > 0 ? ";" : "") +
			(shown === undefined
				? sectionCode(item, undefined, false, false, 1, 1)
				: // Without conditions the negative section shows the absolute value: the sign is written back.
					(k === 1 && !conditional ? "-" : "") + sectionCode(shown, undefined, true, false, 1, 1))
	}

	const translated: NumberCode = { sections, date: anyDate, probe, plain, conditional }

	if (numberCodes.size >= FORMAT_CACHE_SIZE) {
		numberCodes.clear()
	}

	numberCodes.set(code, translated)

	return translated
}

// The first section, when the index'th (the negative or the zero section) is empty and the first is not: VBA shows
// "the missing section ... using the format of the positive value" (numfmt, like Excel, shows nothing there).
function emptyFallback(sections: readonly NumberSection[], index: number): NumberSection | undefined {
	const first = sections[0]

	return (index === 1 || index === 2) && sections[index]?.empty === true && first !== undefined && !first.empty ? first : undefined
}

// text as numfmt literals (each character escaped).
function literal(text: string): string {
	let result = ""

	for (let i = 0; i < text.length; i++) {
		result += `\\${text.charAt(i)}`
	}

	return result
}

// "c": the short date, the long time, or both.
function generalDate(parts: MacroDateParts): string {
	const time = parts.hour !== 0 || parts.minute !== 0 || parts.second !== 0

	if (parts.dayNumber === 0 && time) {
		return longTimeText(parts)
	}

	return time ? `${shortDateText(parts)} ${longTimeText(parts)}` : shortDateText(parts)
}

function partText(kind: number, parts: MacroDateParts, firstDay: number, firstWeek: number): string {
	switch (kind) {
		case PART_QUARTER:
			return String(Math.ceil(parts.month / 3))
		case PART_WEEKDAY:
			return String(weekdayFrom(parts.weekday, firstDay))
		case PART_WEEK:
			return String(weekOfYear(parts, firstDay, firstWeek))
		case PART_DAY_OF_YEAR:
			return String(parts.dayOfYear)
		case PART_YEAR2:
			return String(parts.year % 100).padStart(2, "0")
		case PART_YEAR4:
			return String(parts.year)
		case PART_SHORT_DATE:
			return shortDateText(parts)
		case PART_LONG_DATE:
			return longDateText(parts)
		case PART_LONG_TIME:
			return longTimeText(parts)
		default:
			return generalDate(parts)
	}
}

// numfmt's own token for an AM/PM part, in a section with an hour. numfmt shows "AM/PM" in capitals whatever its
// case, so am/pm is its a/p (which keeps its case) and a literal m.
function nativeHalfDay(kind: number): string {
	switch (kind) {
		case PART_AMPM_UPPER:
			return "AM/PM"
		case PART_AMPM_LOWER:
			return "a/p\\m"
		case PART_AP_UPPER:
			return "A/P"
		default:
			return "a/p"
	}
}

// An AM/PM part as the value's half of the day.
function halfDayText(kind: number, parts: MacroDateParts): string {
	const pm = parts.hour >= 12

	switch (kind) {
		case PART_AMPM_UPPER:
			return pm ? "PM" : "AM"
		case PART_AMPM_LOWER:
			return pm ? "pm" : "am"
		case PART_AP_UPPER:
			return pm ? "P" : "A"
		default:
			return pm ? "p" : "a"
	}
}

// The section numfmt shows value in (its index), or -1 for none (numfmt then shows General).
function pickedSection(ctx: MacroNativeContext, translated: NumberCode, value: number): number {
	const first = translated.sections[0]

	if (translated.sections.length === 1 && first !== undefined && first.conditions.length === 0) {
		return 0
	}

	ctx.chargeSteps(translated.probe.length)

	const shown = formatValue(value, translated.probe, { date1904: ISO_1900 }).text

	for (let i = 0; i < shown.length; i++) {
		const letter = shown.charCodeAt(i) - 0x41

		if (letter >= 0 && letter < 4) {
			return letter
		}
	}

	return -1
}

// A number (or a Date's serial) through a VBA number or date code. Date rules (the OLE range, and the shift of a date
// before 1899-12-30) apply only when the section the value shows in has a date or a time: that section is then
// formatted alone, with the value numfmt would show in it (the second and third sections show the absolute value).
// An elapsed time ([h], [m], [s]) is never shifted: numfmt shows no negative elapsed time in this date base, so it
// formats the absolute value and the sign is written in front where a number would show it (numfmt's showsMinus). An
// empty negative or zero section shows as the first.
function formatNumber(ctx: MacroNativeContext, value: number, code: string, firstDay: number, firstWeek: number): string {
	const translated = translate(code)
	const picked = translated.date ? pickedSection(ctx, translated, value) : -1
	const fallback = picked < 0 ? undefined : emptyFallback(translated.sections, picked)
	const section = fallback ?? (picked < 0 ? undefined : translated.sections[picked])
	let numfmt = translated.plain
	let x = value
	let sign = ""

	if (section !== undefined && (section.date || section.elapsed)) {
		// An empty section shows the value as the first section would (with its sign).
		const shown = picked > 0 && fallback === undefined ? Math.abs(value) : value

		if (!isOleDate(shown)) {
			return overflow()
		}

		x = shown

		if (section.elapsed) {
			sign = (translated.conditional ? showsMinus(numFmt(translated.probe), value) : shown < 0) ? "-" : ""
			x = Math.abs(shown)
		}

		if (!section.date) {
			numfmt = sectionCode(section, undefined, true, false, firstDay, firstWeek)
		}
	}

	if (section !== undefined && section.date) {
		// Before 1899-12-30 numfmt shows no date: the value moves forward whole 400-year cycles (the calendar and the
		// weekdays repeat) and the years are written in as text.
		const shifted = x < 0
		const parts = section.dynamic || shifted ? datePartsOf(x) : undefined

		if (shifted) {
			const linear = Math.round(linearOf(x) * 86_400) / 86_400

			x = linear + Math.ceil(-Math.floor(linear) / GREGORIAN_CYCLE_DAYS) * GREGORIAN_CYCLE_DAYS
		}

		numfmt = sectionCode(section, parts, true, shifted, firstDay, firstWeek)
	}

	// The result is at most four characters per code character (an elapsed [s] shows up to 12 digits for 3) plus a
	// number's 309 digits and their separators.
	const bound = 4 * numfmt.length + 512

	ctx.chargeSteps(numfmt.length + bound)
	ctx.allocString(bound)

	const compiled = numFmt(numfmt)

	// numfmt cuts a clock's seconds down where VBA shows the nearest one. Not with decimals of a second, nor for an
	// elapsed time, which numfmt rounds.
	if (section?.date === true && !section.elapsed && compiled.sections[0]?.subsecond === 0) {
		const rounded = Math.round(x * 86_400) / 86_400

		// The last half second of the date range would round out of it.
		x = isOleDate(rounded) ? rounded : x
	}

	return sign + formatValue(x, compiled, { date1904: ISO_1900 }).text
}

// One section as numfmt code: parts filled in from the value's date parts (when given; placeholders otherwise), its
// conditions kept only when the section is not formatted alone.
function sectionCode(
	section: NumberSection,
	parts: MacroDateParts | undefined,
	alone: boolean,
	shifted: boolean,
	firstDay: number,
	firstWeek: number
): string {
	let numfmt = ""
	let condition = 0

	for (const item of section.parts) {
		if (typeof item === "string") {
			numfmt += item
		} else if (item === PART_CONDITION) {
			numfmt += alone ? "" : (section.conditions[condition] ?? "")
			condition++
		} else if (item >= PART_AMPM_UPPER) {
			numfmt += section.hour || parts === undefined ? nativeHalfDay(item) : literal(halfDayText(item, parts))
		} else if (parts === undefined || (!shifted && (item === PART_YEAR2 || item === PART_YEAR4))) {
			numfmt += item === PART_YEAR2 ? "yy" : "yyyy"
		} else {
			numfmt += literal(partText(item, parts, firstDay, firstWeek))
		}
	}

	return numfmt
}

// The index after the section that starts at from (at an unquoted ";" or the end).
function sectionEnd(code: string, from: number): number {
	let i = from

	while (i < code.length) {
		const c = code.charCodeAt(i)

		if (c === 0x22) {
			const close = code.indexOf('"', i + 1)

			i = close < 0 ? code.length : close + 1
		} else if (c === 0x5c) {
			i += 2
		} else if (c === 0x3b) {
			return i
		} else {
			i++
		}
	}

	return code.length
}

// The section'th section of code (0-based), or undefined.
function section(code: string, index: number): string | undefined {
	let start = 0

	for (let k = 0; k < index; k++) {
		const end = sectionEnd(code, start)

		if (end >= code.length) {
			return undefined
		}

		start = end + 1
	}

	return code.slice(start, sectionEnd(code, start))
}

// A string code: any unquoted @, &, <, > or ! outside a number code's [condition].
function isTextCode(code: string): boolean {
	let i = 0

	while (i < code.length) {
		const c = code.charCodeAt(i)
		const condition = c === 0x5b ? conditionEnd(code, i) : -1

		if (condition > 0) {
			i = condition
		} else if (c === 0x22) {
			const close = code.indexOf('"', i + 1)

			i = close < 0 ? code.length : close + 1
		} else if (c === 0x5c) {
			i += 2
		} else if (c === 0x40 || c === 0x26 || c === 0x3c || c === 0x3e || c === 0x21) {
			return true
		} else {
			i++
		}
	}

	return false
}

// A string through a VBA string code: @ shows a character or a space, & a character or nothing, < and > change the
// case, ! fills the placeholders from the left (from the right by default). Characters beyond the placeholders show
// before them (after them with !). The second section is for Null and "".
function formatText(ctx: MacroNativeContext, text: string, empty: boolean, code: string): string {
	const body = (empty ? section(code, 1) : undefined) ?? section(code, 0) ?? ""
	const items: (string | number)[] = []
	let placeholders = 0
	let caseMode = 0
	let fromLeft = false
	let i = 0

	while (i < body.length) {
		const ch = body.charAt(i)

		if (ch === '"') {
			const close = body.indexOf('"', i + 1)
			const end = close < 0 ? body.length : close

			items.push(body.slice(i + 1, end))
			i = end + 1
		} else if (ch === "\\") {
			items.push(body.charAt(i + 1))
			i += 2
		} else if (ch === "@" || ch === "&") {
			items.push(ch === "@" ? 0 : 1)
			placeholders++
			i++
		} else if (ch === "<" || ch === ">") {
			caseMode = ch === ">" ? 1 : 2
			i++
		} else if (ch === "!") {
			fromLeft = true
			i++
		} else {
			items.push(ch)
			i++
		}
	}

	chargeBuilt(ctx, body.length + text.length)

	const table = caseMode === 0 ? undefined : caseTable(caseMode === 1)
	const builder = new TextBuilder()
	const emit = (start: number, end: number): void => {
		for (let k = start; k < end; k++) {
			const unit = text.charCodeAt(k)

			builder.code(table === undefined ? unit : (table[unit] ?? unit))
		}
	}
	const length = text.length
	// The text index the first placeholder takes, which may be negative (empty placeholders first).
	let next = fromLeft ? 0 : length - placeholders
	let seen = 0

	for (const item of items) {
		if (typeof item === "string") {
			builder.text(item)
			continue
		}

		if (seen === 0 && !fromLeft && next > 0) {
			emit(0, next)
		}

		seen++

		if (next >= 0 && next < length) {
			emit(next, next + 1)
		} else if (item === 0) {
			builder.code(0x20)
		}

		next++

		if (seen === placeholders && fromLeft && next < length) {
			emit(next, length)
		}
	}

	if (placeholders === 0) {
		emit(0, length)
	}

	return builder.finish()
}

// The named formats, as VBA codes; the rest are handled in namedFormat.
const NAMED_CODES: ReadonlyMap<string, string> = new Map([
	["currency", '"$"#,##0.00;("$"#,##0.00)'],
	["fixed", "0.00"],
	["standard", "#,##0.00"],
	["percent", "0.00%"],
	["scientific", "0.00E+00"],
	["general date", "c"],
	["long date", "dddddd"],
	["medium date", "dd-mmm-yy"],
	["short date", "ddddd"],
	["long time", "ttttt"],
	["medium time", "hh:nn AMPM"],
	["short time", "hh:nn"]
])

const NAMED_WORDS: ReadonlyMap<string, readonly [string, string]> = new Map([
	["yes/no", ["Yes", "No"]],
	["true/false", ["True", "False"]],
	["on/off", ["On", "Off"]]
])

// The longest named format.
const NAMED_CHARS = 14

// The number a numeric code formats: a number, a Boolean (-1 or 0), a Date's serial, or text that reads as a number or
// a date; undefined for other text, which Format returns as it is.
function formattable(ctx: MacroNativeContext, scalar: MacroScalar): { readonly value: number; readonly type: MacroNumberType } | undefined {
	switch (scalar.type) {
		case "number":
			return { value: scalar.value, type: scalar.numberType }
		case "boolean":
			return numericOf(scalar)
		case "date":
			return { value: scalar.value, type: "double" }
		case "string": {
			ctx.chargeSteps(scalar.value.length)

			const number = parseNumericText(scalar.value)

			if (number !== undefined) {
				return { value: number, type: "double" }
			}

			try {
				return { value: dateArg(ctx, scalar), type: "double" }
			} catch (error) {
				// Only a VBA error means "not a date"; a termination (a budget) ends the run.
				if (error instanceof MacroScalarError) {
					return undefined
				}

				throw error
			}
		}
		default:
			return undefined
	}
}

function format(ctx: MacroNativeContext, args: MacroArgs): MacroScalar {
	const value = required(args, 0)
	const codeArg = args[1]
	const firstDay = firstDayArg(ctx, args[2])
	const firstWeek = firstWeekArg(ctx, args[3])
	const scalar: MacroScalar = value.type === "error" ? stringValue(`Error ${value.code}`) : scalarOf(value)
	const code = codeArg === undefined || codeArg.type === "null" ? "" : textArg(ctx, codeArg)

	if (code.length > FORMAT_CODE_CHARS) {
		return raise(5)
	}

	ctx.chargeSteps(code.length)

	if (code.length === 0) {
		switch (scalar.type) {
			case "null":
				return NULL
			case "string":
				return scalar
			default:
				return shortText(ctx, textOf(scalar, ctx.scalar))
		}
	}

	if (isTextCode(code)) {
		const text = scalar.type === "null" ? "" : textOf(scalar, ctx.scalar)

		return stringValue(formatText(ctx, text, text.length === 0, code))
	}

	if (scalar.type === "null") {
		const nullSection = section(code, 3)

		return nullSection === undefined ? NULL : shortText(ctx, formatNumber(ctx, 0, nullSection, firstDay, firstWeek))
	}

	if (scalar.type === "empty") {
		return EMPTY_STRING
	}

	const number = formattable(ctx, scalar)

	if (number === undefined) {
		return scalar
	}

	const named = code.length <= NAMED_CHARS ? code.toLowerCase() : ""

	if (named === "general number") {
		return shortText(ctx, numberText(number.value, number.type))
	}

	const words = NAMED_WORDS.get(named)

	if (words !== undefined) {
		return shortText(ctx, number.value !== 0 ? words[0] : words[1])
	}

	return stringValue(formatNumber(ctx, number.value, NAMED_CODES.get(named) ?? code, firstDay, firstWeek))
}

// A Tristate argument: vbTrue (-1) or any other non-zero, vbFalse (0), vbUseDefault (-2) for the default.
function tristate(ctx: MacroNativeContext, value: MacroValue | undefined, fallback: boolean): boolean {
	const n = value === undefined ? -2 : longArg(ctx, value)

	return n === -2 ? fallback : n !== 0
}

// Decimals FormatNumber and its siblings show at most.
const FORMAT_MAX_DIGITS = 99

// FormatNumber, FormatCurrency and FormatPercent: the code their options describe, then Format.
function formatFixed(ctx: MacroNativeContext, args: MacroArgs, prefix: string, suffix: string, scale: boolean): MacroScalar {
	const value = required(args, 0)
	let digits = optionalLong(ctx, args[1], -1)
	const leading = tristate(ctx, args[2], true)
	const parens = tristate(ctx, args[3], false)
	const group = tristate(ctx, args[4], true)

	if (digits === -1) {
		digits = 2
	}

	if (digits < 0 || digits > FORMAT_MAX_DIGITS) {
		return raise(5)
	}

	const number = numberArg(ctx, value)
	let integer = group ? "#,##0" : "0"

	if (!leading && digits > 0) {
		integer = group ? "#,###" : "#"
	}

	const body = `${prefix}${integer}${digits > 0 ? `.${"0".repeat(digits)}` : ""}${scale ? "%" : ""}${suffix}`

	return stringValue(formatNumber(ctx, number, parens ? `${body};(${body})` : body, 1, 1))
}

// FormatDateTime's named formats: vbGeneralDate, vbLongDate, vbShortDate, vbLongTime, vbShortTime.
const DATE_TIME_CODES: readonly string[] = ["c", "dddddd", "ddddd", "ttttt", "hh:nn"]

// ---------------------------------------------------------------------------------------------------------------
// The map

function stringFunction(impl: (ctx: MacroNativeContext, text: string, scalar: MacroScalar) => MacroScalar): MacroNative {
	return native(["string"], (ctx, args) => {
		const text = stringOrNull(ctx, required(args, 0))

		return text === undefined ? NULL : impl(ctx, text.text, text.scalar)
	})
}

// The string built-ins by lower-case name. Stateless: one map serves every VM.
export const MACRO_STRING_BUILTINS: ReadonlyMap<string, MacroNative> = new Map<string, MacroNative>([
	["len", native(["expression"], (ctx, args) => len(ctx, required(args, 0), false))],
	["lenb", native(["expression"], (ctx, args) => len(ctx, required(args, 0), true))],
	["left", native(["string", "length"], (ctx, args) => left(ctx, args, false, false))],
	["leftb", native(["string", "length"], (ctx, args) => left(ctx, args, false, true))],
	["right", native(["string", "length"], (ctx, args) => left(ctx, args, true, false))],
	["rightb", native(["string", "length"], (ctx, args) => left(ctx, args, true, true))],
	["mid", native(["string", "start", "length"], (ctx, args) => mid(ctx, args, false))],
	["midb", native(["string", "start", "length"], (ctx, args) => mid(ctx, args, true))],
	["instr", { call: instr }],
	["instrrev", native(["stringcheck", "stringmatch", "start", "compare"], instrRev)],
	["replace", native(["expression", "find", "replace", "start", "count", "compare"], replace)],
	["split", native(["expression", "delimiter", "limit", "compare"], split)],
	["join", native(["sourcearray", "delimiter"], join)],
	["filter", native(["sourcearray", "match", "include", "compare"], filter)],
	["trim", native(["string"], (ctx, args) => trim(ctx, required(args, 0), true, true))],
	["ltrim", native(["string"], (ctx, args) => trim(ctx, required(args, 0), true, false))],
	["rtrim", native(["string"], (ctx, args) => trim(ctx, required(args, 0), false, true))],
	["ucase", stringFunction((ctx, text) => stringValue(mapCase(ctx, text, true)))],
	["lcase", stringFunction((ctx, text) => stringValue(mapCase(ctx, text, false)))],
	[
		"strconv",
		native(["string", "conversion", "localeid"], (ctx, args) => {
			const conversion = longArg(ctx, required(args, 1))

			optionalLong(ctx, args[2], 0)

			if ((conversion & ~3) !== 0) {
				return notSupported(`StrConv conversion ${conversion}`)
			}

			if (conversion === 0) {
				return raise(5)
			}

			const text = stringOrNull(ctx, required(args, 0))

			if (text === undefined) {
				return NULL
			}

			return stringValue(conversion === 3 ? properCase(ctx, text.text) : mapCase(ctx, text.text, conversion === 1))
		})
	],
	[
		"strcomp",
		native(["string1", "string2", "compare"], (ctx, args) => {
			const a = stringOrNull(ctx, required(args, 0))
			const b = stringOrNull(ctx, required(args, 1))
			const compareText = compareArg(ctx, args[2])

			if (a === undefined || b === undefined) {
				return NULL
			}

			ctx.chargeSteps(Math.min(a.text.length, b.text.length))

			return numberValue(compareStrings(a.text, b.text, compareText), "integer")
		})
	],
	[
		"strreverse",
		native(["expression"], (ctx, args) => {
			const value = required(args, 0)

			if (value.type === "null") {
				return raise(94)
			}

			const text = textArg(ctx, value)

			chargeBuilt(ctx, text.length)

			const builder = new TextBuilder()

			for (let i = text.length - 1; i >= 0; i--) {
				builder.code(text.charCodeAt(i))
			}

			return stringValue(builder.finish())
		})
	],
	[
		"space",
		native(["number"], (ctx, args) => {
			const count = countArg(ctx, required(args, 0))

			chargeBuilt(ctx, count)

			return stringValue(" ".repeat(count))
		})
	],
	[
		"string",
		native(["number", "character"], (ctx, args) => {
			const count = countArg(ctx, required(args, 0))
			const character = required(args, 1)

			if (character.type === "null") {
				return NULL
			}

			let unit: number

			if (character.type === "string") {
				unit = character.value.length > 0 ? character.value.charCodeAt(0) : raise(5)
			} else {
				const code = longArg(ctx, character)

				unit = code >= 0 ? ansiChar(code % 256) : raise(5)
			}

			chargeBuilt(ctx, count)

			return stringValue(String.fromCharCode(unit).repeat(count))
		})
	],
	[
		"chr",
		native(["charcode"], (ctx, args) => {
			const code = longArg(ctx, required(args, 0))

			return code >= 0 && code <= 255 ? shortText(ctx, String.fromCharCode(ansiChar(code))) : raise(5)
		})
	],
	[
		"chrw",
		native(["charcode"], (ctx, args) => {
			const code = longArg(ctx, required(args, 0))

			return code >= -32_768 && code <= 65_535 ? shortText(ctx, String.fromCharCode(code < 0 ? code + 0x10000 : code)) : raise(5)
		})
	],
	[
		"asc",
		native(["string"], (ctx, args) => {
			const value = required(args, 0)

			if (value.type === "null") {
				return raise(94)
			}

			const text = textArg(ctx, value)

			return text.length > 0 ? numberValue(ansiCode(text.charCodeAt(0)), "integer") : raise(5)
		})
	],
	[
		"ascw",
		native(["string"], (ctx, args) => {
			const value = required(args, 0)

			if (value.type === "null") {
				return raise(94)
			}

			const text = textArg(ctx, value)
			const unit = text.length > 0 ? text.charCodeAt(0) : raise(5)

			return numberValue(unit > 0x7fff ? unit - 0x10000 : unit, "integer")
		})
	],
	[
		"val",
		native(["string"], (ctx, args) => {
			const value = required(args, 0)

			return value.type === "null" ? raise(94) : val(ctx, textArg(ctx, value))
		})
	],
	["str", native(["number"], (ctx, args) => str(ctx, required(args, 0)))],
	["hex", native(["number"], (ctx, args) => radixText(ctx, required(args, 0), 16))],
	["oct", native(["number"], (ctx, args) => radixText(ctx, required(args, 0), 8))],
	["format", native(["expression", "format", "firstdayofweek", "firstweekofyear"], format)],
	[
		"formatnumber",
		native(["expression", "numdigitsafterdecimal", "includeleadingdigit", "useparensfornegativenumbers", "groupdigits"], (ctx, args) =>
			formatFixed(ctx, args, "", "", false)
		)
	],
	[
		"formatcurrency",
		native(["expression", "numdigitsafterdecimal", "includeleadingdigit", "useparensfornegativenumbers", "groupdigits"], (ctx, args) =>
			formatFixed(ctx, args, '"$"', "", false)
		)
	],
	[
		"formatpercent",
		native(["expression", "numdigitsafterdecimal", "includeleadingdigit", "useparensfornegativenumbers", "groupdigits"], (ctx, args) =>
			formatFixed(ctx, args, "", "", true)
		)
	],
	[
		"formatdatetime",
		native(["date", "namedformat"], (ctx, args) => {
			const serial = dateArg(ctx, required(args, 0))
			const code = DATE_TIME_CODES[optionalLong(ctx, args[1], 0)]

			return code === undefined ? raise(5) : stringValue(formatNumber(ctx, serial, code, 1, 1))
		})
	]
])
