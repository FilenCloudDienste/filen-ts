import {
	convertTo,
	invalidNull,
	type MacroNumberType,
	MacroScalarError,
	numericOf,
	overflow,
	parseNumericText,
	roundHalfEven,
	textOf,
	typeMismatch
} from "../coerce"
import type { MacroScalarType } from "../bytecode"
import { raise } from "../errors"
import { stringCost } from "../ledger"
import {
	bindNativeArgs,
	booleanValue,
	EMPTY_STRING,
	errorValue,
	type MacroArgNames,
	type MacroNativeContext,
	type MacroNativeResult,
	type MacroScalar,
	type MacroValue,
	numberValue,
	stringValue,
	typeNameOf,
	varTypeOf
} from "../variant"
import type { MacroNative } from "../vm"

// Conversion and inspection built-ins: CBool … CVErr, IsNumeric … IsMissing, TypeName
// and VarType. The file also holds what every built-in file shares: argument binding, scalar coercion of arguments,
// and the charging of results.
//
// Rules every built-in follows:
// - A result is charged to the heap ledger before it is built: its length is known (or bounded) first, a single
//   request over a per-value cap is error 7, and a string built from pieces also pays its working buffer.
// - Work linear in an argument (a scan, a parse, a copy) is charged to the instruction budget before it is done.
// - A kept piece of a longer string is copied (variant.ts sliceText), so it never holds its parent alive.
// - Names arrive lower-case without their type character (`Left$` is `left`); every lookup is a switch or a Map.
// - Documented deviations: a type character does not change the result (`Left$(Null)` is Null, not error 94); the
//   B variants count two bytes per UTF-16 code unit, rounding a half character down; and text reads as a date only
//   through the coerce.ts date grammar, which has no month names, so IsDate is False and CDate, CVDate, DateValue,
//   the date built-ins' arguments and Format of date text raise 13 (or show the text) for "March 15, 2020".

// ---------------------------------------------------------------------------------------------------------------
// Arguments

// Arguments bound to a built-in's parameters: undefined for an omitted one.
export type MacroArgs = readonly (MacroValue | undefined)[]

// The arguments of a call bound to params (lower-case names): positional ones as they are when nothing is named or
// omitted, otherwise through bindNativeArgs (448 for an unknown name, 450 for too many).
export function bindArgs(args: readonly MacroValue[], names: MacroArgNames, params: readonly string[]): MacroArgs {
	if (names === undefined && args.length <= params.length) {
		let plain = true

		for (const arg of args) {
			if (arg.type === "missing") {
				plain = false
				break
			}
		}

		if (plain) {
			return args
		}
	}

	return bindNativeArgs(args, names, params)
}

// A built-in with named parameters. Object arguments arrive as their default values.
export function native(params: readonly string[], impl: (ctx: MacroNativeContext, args: MacroArgs) => MacroNativeResult): MacroNative {
	return { call: (ctx, args, names) => impl(ctx, bindArgs(args, names, params)) }
}

// bindArgs for Variant parameters: Missing passed as an argument (an omitted Optional Variant) stays a value, and only
// a parameter without an argument is undefined.
function bindVariants(args: readonly MacroValue[], names: MacroArgNames, params: readonly string[]): MacroArgs {
	if (names === undefined && args.length <= params.length) {
		return args
	}

	const bound = bindNativeArgs(args, names, params)

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!

		if (arg.type === "missing") {
			const name = names?.[i]
			const at = name === undefined ? i : params.indexOf(name)

			bound[at] = bound[at] === undefined ? arg : raise(448)
		}
	}

	return bound
}

// A built-in whose parameters are Variants (IIf, IsEmpty, CVar). By default objects arrive as their default values.
export function variantNative(
	params: readonly string[],
	impl: (ctx: MacroNativeContext, args: MacroArgs) => MacroNativeResult,
	objectArgs: Pick<MacroNative, "objects" | "valueArgs"> = {}
): MacroNative {
	return { ...objectArgs, call: (ctx, args, names) => impl(ctx, bindVariants(args, names, params)) }
}

// A built-in of one argument that sees it raw, Missing included (IsMissing, TypeName, VarType).
function inspect(param: string, impl: (ctx: MacroNativeContext, value: MacroValue) => MacroNativeResult): MacroNative {
	return {
		objects: true,
		call: (ctx, args, names) => {
			const name = names?.[0]

			if (args.length !== 1 || (names !== undefined && names.length > 1)) {
				return raise(args.length === 0 ? 449 : 450)
			}

			if (name !== undefined && name !== param) {
				return raise(448)
			}

			return impl(ctx, args[0]!)
		}
	}
}

// An argument that must be given (449 otherwise).
export function required(args: MacroArgs, index: number): MacroValue {
	return args[index] ?? raise(449)
}

// A value as a scalar: arrays, Types, objects, error values and Missing are a type mismatch.
export function scalarOf(value: MacroValue): MacroScalar {
	switch (value.type) {
		case "array":
		case "udt":
		case "object":
		case "error":
		case "missing":
			return typeMismatch()
		default:
			return value
	}
}

// A scalar as text (Null as ""; callers that propagate Null check first). Dates use the module's date text.
export function textArg(ctx: MacroNativeContext, value: MacroValue): string {
	return textOf(scalarOf(value), ctx.scalar)
}

// A scalar as a number. Parsing text is linear in it: charged first. Null is error 94.
export function numberArg(ctx: MacroNativeContext, value: MacroValue): number {
	if (value.type === "number") {
		return value.value
	}

	const scalar = scalarOf(value)

	if (scalar.type === "string") {
		ctx.chargeSteps(scalar.value.length)
	}

	return numericOf(scalar).value
}

const LONG_MIN = -2_147_483_648
const LONG_MAX = 2_147_483_647

// A scalar rounded half to even to a Long (Overflow outside its range).
export function longArg(ctx: MacroNativeContext, value: MacroValue): number {
	const rounded = roundHalfEven(numberArg(ctx, value))

	return rounded >= LONG_MIN && rounded <= LONG_MAX ? rounded + 0 : overflow()
}

// An optional Long argument with its default.
export function optionalLong(ctx: MacroNativeContext, value: MacroValue | undefined, fallback: number): number {
	return value === undefined ? fallback : longArg(ctx, value)
}

// An optional Boolean argument.
export function optionalBoolean(ctx: MacroNativeContext, value: MacroValue | undefined, fallback: boolean): boolean {
	if (value === undefined) {
		return fallback
	}

	const converted = convertTo(chargedScalar(ctx, value), "boolean", ctx.scalar)

	return converted.type === "boolean" && converted.value
}

// A Compare argument (vbUseCompareOption -1, vbBinaryCompare 0, vbTextCompare 1, vbDatabaseCompare 2) as "compare as
// text"; the module's Option Compare when omitted.
export function compareArg(ctx: MacroNativeContext, value: MacroValue | undefined): boolean {
	if (value === undefined) {
		return ctx.scalar.compareText
	}

	switch (longArg(ctx, value)) {
		case -1:
			return ctx.scalar.compareText
		case 0:
			return false
		case 1:
		case 2:
			return true
		default:
			return raise(5)
	}
}

// A scalar whose text was paid for: a String argument costs its length to coerce.
function chargedScalar(ctx: MacroNativeContext, value: MacroValue): MacroScalar {
	const scalar = scalarOf(value)

	if (scalar.type === "string") {
		ctx.chargeSteps(scalar.value.length)
	}

	return scalar
}

// ---------------------------------------------------------------------------------------------------------------
// Results

// Charges a string of length characters built from pieces (a copy, a join, a replacement): the result itself (error 7
// over the per-value cap) and the working buffer it is assembled in, plus the work of writing it. Before anything is
// built.
export function chargeBuilt(ctx: MacroNativeContext, length: number): void {
	ctx.allocString(length)

	if (length > 1) {
		ctx.ledger.charge(stringCost(length))
	}

	ctx.chargeSteps(length)
}

// Code units a TextBuilder copies into one flat piece at a time (well under engines' argument-count limits).
const BUILD_CHUNK = 8192

// Builds a long string from parts of other strings as flat pieces that hold only their own characters (never a view
// of a parent), joined once at the end. Callers charge the result with chargeBuilt first.
export class TextBuilder {
	private readonly codes: number[] = []
	private readonly parts: string[] = []

	private flush(): void {
		if (this.codes.length > 0) {
			this.parts.push(String.fromCharCode.apply(null, this.codes))
			this.codes.length = 0
		}
	}

	code(unit: number): void {
		this.codes.push(unit)

		if (this.codes.length >= BUILD_CHUNK) {
			this.flush()
		}
	}

	range(text: string, start: number, end: number): void {
		for (let i = start; i < end; i++) {
			this.code(text.charCodeAt(i))
		}
	}

	text(text: string): void {
		this.range(text, 0, text.length)
	}

	finish(): string {
		this.flush()

		const parts = this.parts
		const result = parts.length === 1 ? (parts[0] ?? "") : parts.join("")

		parts.length = 0

		return result
	}
}

// A string result that is short and freshly built (a number's text): charged, then wrapped.
export function shortText(ctx: MacroNativeContext, text: string): MacroScalar {
	ctx.allocString(text.length)

	return stringValue(text)
}

// ---------------------------------------------------------------------------------------------------------------
// Conversions

// The value of a conversion function: the argument Let-coerced to base.
function convertArg(ctx: MacroNativeContext, value: MacroValue, base: MacroScalarType): MacroScalar {
	return convertTo(chargedScalar(ctx, value), base, ctx.scalar)
}

function conversion(base: MacroScalarType): MacroNative {
	return native(["expression"], (ctx, args) => convertArg(ctx, required(args, 0), base))
}

// CStr: an error value is "Error n"; numbers, Booleans and dates are freshly built and charged.
function cstr(ctx: MacroNativeContext, value: MacroValue): MacroScalar {
	if (value.type === "error") {
		return shortText(ctx, `Error ${value.code}`)
	}

	if (value.type === "string") {
		return value
	}

	const converted = convertArg(ctx, value, "string")

	return converted.type === "string" ? shortText(ctx, converted.value) : EMPTY_STRING
}

// CVErr's codes: VBA keeps a 16-bit code.
const MAX_ERROR_CODE = 65_535

// IsDate: a Date, or text that reads as one (the coerce.ts date grammar; no month names, a deviation listed above).
function isDate(ctx: MacroNativeContext, value: MacroValue): boolean {
	if (value.type === "date") {
		return true
	}

	if (value.type !== "string") {
		return false
	}

	ctx.chargeSteps(value.value.length)

	try {
		convertTo(value, "date", ctx.scalar)

		return true
	} catch (error) {
		if (error instanceof MacroScalarError) {
			return false
		}

		throw error
	}
}

// IsNumeric: numbers, Booleans, Empty and numeric text (decimal, E notation, &H and &O); dates and Null are not.
function isNumeric(ctx: MacroNativeContext, value: MacroValue): boolean {
	switch (value.type) {
		case "number":
		case "boolean":
		case "empty":
			return true
		case "string":
			ctx.chargeSteps(value.value.length)

			return parseNumericText(value.value) !== undefined
		default:
			return false
	}
}

const CONVERSIONS: readonly (readonly [string, MacroScalarType])[] = [
	["cbool", "boolean"],
	["cbyte", "byte"],
	["ccur", "currency"],
	["cdate", "date"],
	["cvdate", "date"],
	["cdbl", "double"],
	// Decimal is approximated as Double (a documented deviation).
	["cdec", "double"],
	["cint", "integer"],
	["clng", "long"],
	["clnglng", "longlong"],
	["clngptr", "longlong"],
	["csng", "single"]
]

// The conversion and inspection built-ins by lower-case name. Stateless: one map serves every VM.
export const MACRO_CONVERT_BUILTINS: ReadonlyMap<string, MacroNative> = new Map<string, MacroNative>([
	...CONVERSIONS.map(([name, base]) => [name, conversion(base)] as const),
	["cstr", native(["expression"], (ctx, args) => cstr(ctx, required(args, 0)))],
	// CVar keeps the value as it is (an array stays an array).
	["cvar", variantNative(["expression"], (_ctx, args) => required(args, 0))],
	[
		"cverr",
		native(["expression"], (ctx, args) => {
			const code = longArg(ctx, required(args, 0))

			return code >= 0 && code <= MAX_ERROR_CODE ? errorValue(code) : raise(5)
		})
	],
	["isnumeric", variantNative(["expression"], (ctx, args) => booleanValue(isNumeric(ctx, required(args, 0))))],
	["isdate", variantNative(["expression"], (ctx, args) => booleanValue(isDate(ctx, required(args, 0))))],
	// IsEmpty, IsNull and IsError see an object's default value (`IsEmpty(Range("A1"))`).
	["isempty", variantNative(["expression"], (_ctx, args) => booleanValue(required(args, 0).type === "empty"))],
	["isnull", variantNative(["expression"], (_ctx, args) => booleanValue(required(args, 0).type === "null"))],
	["iserror", inspect("expression", (_ctx, value) => booleanValue(value.type === "error" || value.type === "missing"))],
	["isarray", inspect("varname", (_ctx, value) => booleanValue(value.type === "array"))],
	["isobject", inspect("expression", (_ctx, value) => booleanValue(value.type === "object" || value.type === "nothing"))],
	["ismissing", inspect("argname", (_ctx, value) => booleanValue(value.type === "missing"))],
	// TypeName and VarType see objects as objects: VarType of an object is vbObject (9), a documented deviation where
	// VBA reports its default value's type.
	["typename", inspect("varname", (ctx, value) => shortText(ctx, typeNameOf(value, ctx.program)))],
	["vartype", inspect("varname", (_ctx, value) => numberValue(varTypeOf(value), "integer"))]
])

// ---------------------------------------------------------------------------------------------------------------
// Number helpers shared by the other files

// A numeric argument's value with its type (Integer for Boolean and Empty, Double for text and dates).
export function typedNumber(ctx: MacroNativeContext, value: MacroValue): { readonly value: number; readonly type: MacroNumberType } {
	if (value.type === "number") {
		return { value: value.value, type: value.numberType }
	}

	const scalar = chargedScalar(ctx, value)

	return scalar.type === "null" ? invalidNull() : numericOf(scalar)
}
