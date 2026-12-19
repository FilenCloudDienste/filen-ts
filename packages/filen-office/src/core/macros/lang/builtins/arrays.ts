import { convertTo } from "../coerce"
import { raise } from "../errors"
import { type MacroArgNames, type MacroNativeContext, type MacroNativeResult, type MacroValue, NULL, numberValue } from "../variant"
import type { MacroNative } from "../vm"
import { native, numberArg, optionalLong, required, scalarOf } from "./convert"

// Array and flow built-ins: Array, LBound, UBound, IIf, Choose and Switch. Their
// arguments arrive as values (objects included, so `Set x = IIf(c, a, b)` works); the VM copies an array or a Type
// when a result is stored, so returning an argument never aliases a variable.

// A ParamArray built-in: every argument positional and given.
function paramArray(impl: (ctx: MacroNativeContext, args: readonly MacroValue[]) => MacroNativeResult): MacroNative {
	return {
		objects: true,
		call: (ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames) => {
			if (names !== undefined) {
				return raise(446)
			}

			return impl(ctx, args)
		}
	}
}

// A condition (IIf, Switch): Null is False, an object or array a type mismatch.
function condition(ctx: MacroNativeContext, value: MacroValue): boolean {
	const scalar = scalarOf(value)

	if (scalar.type === "null") {
		return false
	}

	if (scalar.type === "string") {
		ctx.chargeSteps(scalar.value.length)
	}

	const converted = convertTo(scalar, "boolean", ctx.scalar)

	return converted.type === "boolean" && converted.value
}

// LBound and UBound: the bound of dimension (1 by default); error 9 for an unallocated array or a dimension it does
// not have.
function bound(upper: boolean): MacroNative {
	return native(["arrayname", "dimension"], (ctx, args) => {
		const array = required(args, 0)

		if (array.type !== "array") {
			return raise(13)
		}

		const dimension = optionalLong(ctx, args[1], 1)
		const dims = array.dims[dimension - 1]

		if (dims === undefined || dimension < 1) {
			return raise(9)
		}

		return numberValue(upper ? dims[1] : dims[0], "long")
	})
}

// The array and flow built-ins by lower-case name. Stateless: one map serves every VM.
export const MACRO_ARRAY_BUILTINS: ReadonlyMap<string, MacroNative> = new Map<string, MacroNative>([
	[
		"array",
		paramArray((ctx, args) => {
			const base = ctx.optionBase
			const array = ctx.newArray([[base, base + args.length - 1]])

			for (let i = 0; i < args.length; i++) {
				const value = args[i]!

				array.data[i] = value.type === "missing" ? raise(449) : value
			}

			return array
		})
	],
	["lbound", bound(false)],
	["ubound", bound(true)],
	[
		"iif",
		native(
			["expression", "truepart", "falsepart"],
			(ctx, args) => {
				const test = condition(ctx, required(args, 0))
				const truePart = required(args, 1)
				const falsePart = required(args, 2)

				return test ? truePart : falsePart
			},
			true
		)
	],
	[
		"choose",
		paramArray((ctx, args) => {
			const index = args[0]

			if (index === undefined || index.type === "missing") {
				return raise(449)
			}

			if (index.type === "null") {
				return NULL
			}

			const n = Math.trunc(numberArg(ctx, index))

			if (!(n >= 1 && n < args.length)) {
				return NULL
			}

			const choice = args[n]!

			return choice.type === "missing" ? raise(449) : choice
		})
	],
	[
		"switch",
		paramArray((ctx, args) => {
			if (args.length % 2 !== 0) {
				return raise(5)
			}

			for (let i = 0; i < args.length; i += 2) {
				const test = args[i]!

				if (test.type === "missing") {
					return raise(449)
				}

				if (condition(ctx, test)) {
					const value = args[i + 1]!

					return value.type === "missing" ? raise(449) : value
				}
			}

			return NULL
		})
	]
])
