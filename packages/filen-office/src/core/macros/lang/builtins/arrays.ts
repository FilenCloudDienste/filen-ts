import { convertTo } from "../coerce"
import { raise } from "../errors"
import { type MacroArgNames, type MacroNativeContext, type MacroNativeResult, type MacroValue, NULL, numberValue } from "../variant"
import type { MacroNative } from "../vm"
import { native, numberArg, optionalLong, required, scalarOf, variantNative } from "./convert"

// Array and flow built-ins: Array, LBound, UBound, IIf, Choose and Switch. Their
// arguments arrive as values (objects included, so `Set x = IIf(c, a, b)` works; only a condition or an index is an
// object's default value); the VM copies an array or a Type when a result is stored, so returning an argument never
// aliases a variable. Missing (an omitted Optional Variant) is a value like any other among the arguments to return.

// A ParamArray built-in: every argument positional. valueArgs: see MacroNative.
function paramArray(
	impl: (ctx: MacroNativeContext, args: readonly MacroValue[]) => MacroNativeResult,
	valueArgs?: MacroNative["valueArgs"]
): MacroNative {
	return {
		objects: true,
		...(valueArgs === undefined ? {} : { valueArgs }),
		call: (ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames) => {
			if (names !== undefined) {
				return raise(446)
			}

			return impl(ctx, args)
		}
	}
}

// A condition (IIf, Switch): Null is False, an array, Nothing or Missing a type mismatch.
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
				array.data[i] = args[i]!
			}

			return array
		})
	],
	["lbound", bound(false)],
	["ubound", bound(true)],
	[
		"iif",
		variantNative(
			["expression", "truepart", "falsepart"],
			(ctx, args) => {
				const test = condition(ctx, required(args, 0))
				const truePart = required(args, 1)
				const falsePart = required(args, 2)

				return test ? truePart : falsePart
			},
			{ objects: true, valueArgs: (index, names) => (names?.[index] === undefined ? index === 0 : names[index] === "expression") }
		)
	],
	[
		"choose",
		paramArray(
			(ctx, args) => {
				const index = required(args, 0)

				if (index.type === "null") {
					return NULL
				}

				const n = Math.trunc(numberArg(ctx, index))

				if (!(n >= 1 && n < args.length)) {
					return NULL
				}

				return args[n]!
			},
			index => index === 0
		)
	],
	[
		"switch",
		// The VM reads the objects among all conditions before the first is tested: one without a default member is an
		// error even after a condition that is True.
		paramArray(
			(ctx, args) => {
				if (args.length % 2 !== 0) {
					return raise(5)
				}

				for (let i = 0; i < args.length; i += 2) {
					if (condition(ctx, args[i]!)) {
						return args[i + 1]!
					}
				}

				return NULL
			},
			index => index % 2 === 0
		)
	]
])
