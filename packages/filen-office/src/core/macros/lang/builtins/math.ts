import { checkedDate, checkedNumber, type MacroNumberType, roundHalfEven } from "../coerce"
import { raise } from "../errors"
import { EMPTY, type MacroNativeContext, type MacroScalar, type MacroValue, NULL, numberValue } from "../variant"
import type { MacroNative } from "../vm"
import { native, numberArg, optionalLong, required, typedNumber } from "./convert"
import { createMacroTimer, type MacroClockOptions } from "./dates"

// Math built-ins: Abs, Sgn, Int, Fix, Round, Sqr, Exp, Log, Sin, Cos, Tan, Atn, Rnd and
// Randomize. Rnd is VBA's own 24-bit generator, so a seeded sequence (`Rnd(-1): Randomize n`) repeats Office's.

// Decimals beyond which Round leaves a Double as it is (its 15 significant digits are all shown already).
const ROUND_MAX_DIGITS = 22

// VBA's Rnd: seed' = (seed * 0x43FD43FD + 0xC39EC3) mod 2^24, the result seed' / 2^24.
const RND_MULTIPLIER = 0x43fd43fd
const RND_INCREMENT = 0xc39ec3
const RND_MASK = 0xffffff
const RND_SCALE = 16_777_216
const RND_INITIAL_SEED = 0x50000

// Null in, Null out; otherwise fn of the value as a Double.
function real(fn: (x: number) => number): MacroNative {
	return native(["number"], (ctx, args) => {
		const value = required(args, 0)

		if (value.type === "null") {
			return NULL
		}

		const result = fn(numberArg(ctx, value))

		return Number.isNaN(result) ? raise(5) : checkedNumber(result, "double")
	})
}

// A number of the argument's type (Int, Fix, Abs keep it: Integer stays Integer, Currency stays Currency), a Date for
// Int and Fix of a Date.
function sameType(ctx: MacroNativeContext, value: MacroValue, fn: (x: number) => number, keepDate: boolean): MacroScalar {
	if (value.type === "null") {
		return NULL
	}

	if (value.type === "date") {
		const result = fn(value.value)

		return keepDate ? checkedDate(result) : checkedNumber(result, "double")
	}

	const number = typedNumber(ctx, value)
	const type: MacroNumberType = number.type

	return checkedNumber(fn(number.value) + 0, type)
}

// Round(number, decimals): half to even at the decimal place, on the value's 15 significant digits so that 2.675 (a
// binary 2.67499…) rounds as written.
function round(value: number, digits: number): number {
	if (digits === 0) {
		return roundHalfEven(value)
	}

	if (digits > ROUND_MAX_DIGITS) {
		return value
	}

	const scale = 10 ** digits
	const scaled = value * scale

	if (!Number.isFinite(scaled)) {
		return value
	}

	return roundHalfEven(Number(scaled.toPrecision(15))) / scale
}

// The bits of a Single.
const singleView = new Float32Array(1)
const singleBits = new Uint32Array(singleView.buffer)

// The upper 32 bits of a Double.
const doubleView = new Float64Array(1)
const doubleWords = new Uint32Array(doubleView.buffer)
// The index of the high word on this platform.
const HIGH_WORD = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 1 : 0

// The math built-ins by lower-case name. Rnd's seed belongs to the VM that runs them (the sandbox), as in Office one
// per project; it persists between runs like module state.
export function createMacroMathBuiltins(options: MacroClockOptions = {}): ReadonlyMap<string, MacroNative> {
	const timer = createMacroTimer(options)
	let seed = RND_INITIAL_SEED

	const next = (): void => {
		seed = (Math.imul(seed, RND_MULTIPLIER) + RND_INCREMENT) & RND_MASK
	}

	return new Map<string, MacroNative>([
		["abs", native(["number"], (ctx, args) => sameType(ctx, required(args, 0), Math.abs, false))],
		[
			"sgn",
			native(["number"], (ctx, args) => {
				const value = required(args, 0)

				return value.type === "null" ? NULL : numberValue(Math.sign(numberArg(ctx, value)) + 0, "integer")
			})
		],
		["int", native(["number"], (ctx, args) => sameType(ctx, required(args, 0), Math.floor, true))],
		["fix", native(["number"], (ctx, args) => sameType(ctx, required(args, 0), Math.trunc, true))],
		[
			"round",
			native(["number", "numdigitsafterdecimal"], (ctx, args) => {
				const digits = optionalLong(ctx, args[1], 0)

				if (digits < 0) {
					return raise(5)
				}

				return sameType(ctx, required(args, 0), x => round(x, digits), false)
			})
		],
		["sqr", real(x => (x < 0 ? Number.NaN : Math.sqrt(x)))],
		["exp", real(Math.exp)],
		["log", real(x => (x <= 0 ? Number.NaN : Math.log(x)))],
		["sin", real(Math.sin)],
		["cos", real(Math.cos)],
		["tan", real(Math.tan)],
		["atn", real(Math.atan)],
		[
			"rnd",
			native(["number"], (ctx, args) => {
				const value = args[0]
				const n = value === undefined ? 1 : numberArg(ctx, value)

				if (n < 0) {
					singleView[0] = n
					const bits = singleBits[0] ?? 0

					seed = (bits + (bits >>> 24)) & RND_MASK
				}

				if (n !== 0) {
					next()
				}

				return numberValue(Math.fround(seed / RND_SCALE), "single")
			})
		],
		[
			"randomize",
			native(["number"], (ctx, args) => {
				const value = args[0]

				doubleView[0] = value === undefined ? timer() : numberArg(ctx, value)

				const high = doubleWords[HIGH_WORD] ?? 0
				const mixed = (((high & 0xffff) ^ (high >>> 16)) << 8) & 0xffff00

				seed = (seed & 0xff0000ff) | mixed

				return EMPTY
			})
		]
	])
}
