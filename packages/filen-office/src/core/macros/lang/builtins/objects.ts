import { MACRO_LEDGER_COSTS } from "../../limits"
import { raise } from "../errors"
import { MACRO_CREATABLE_CLASSES, MACRO_REFUSED_COLLECTION_MEMBERS, MACRO_REFUSED_MEMBERS } from "../resolve"
import { bindNativeArgs, type MacroArgNames, type MacroNativeContext, type MacroNativeResult, type MacroValue } from "../variant"
import type { MacroClassFactory, MacroNative } from "../vm"
import { bindArgs, longArg, required, textArg } from "./convert"

// Object built-ins: CreateObject over the allow-list and CallByName over the
// member tables.
//
// - CreateObject creates only what the class table holds (classes.ts MACRO_LIBRARY_CLASSES, plus what later tasks
//   add); any other ProgID is refused with error 429 and counted for the post-run notice, and so is a remote server.
// - CallByName never looks a name up itself: it hands the VM a late-bound member call (MacroInvoke), which resolves
//   the lower-cased name through the same Maps and switches as written code, so `constructor` or
//   `__proto__` is just a member no object has (438). The members refused on any library or host object (resolve.ts
//   MACRO_REFUSED_MEMBERS, `Workbooks.Open`-style collection members) are refused here too before the call is made,
//   on native objects only: a class module of the project may well have its own Save or Close.

// The longest identifier VBA accepts: a longer name cannot be a member of anything.
const MAX_MEMBER_NAME = 255

// CallByName's call types.
const VB_METHOD = 1
const VB_GET = 2
const VB_LET = 4
const VB_SET = 8

const CREATE_PARAMS: readonly string[] = ["class", "servername"]
const CALL_BY_NAME_PARAMS: readonly string[] = ["object", "procname", "calltype"]

// CreateObject(Class, [ServerName]) over classes, the VM's class table.
function createObject(classes: ReadonlyMap<string, MacroClassFactory>): MacroNative {
	return {
		call: (ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult => {
			const bound = bindArgs(args, names, CREATE_PARAMS)
			const name = textArg(ctx, required(bound, 0))
			const server = bound[1]

			// A ProgID longer than any identifier is never on the allow-list; refuse names it, cut and detached.
			if (name.length > MAX_MEMBER_NAME) {
				return ctx.refuse("com", name)
			}

			ctx.chargeSteps(name.length)

			// Another machine is never reached, whatever the class.
			if (server !== undefined && textArg(ctx, server).length > 0) {
				return ctx.refuse("com", name)
			}

			const key = name.toLowerCase()
			const factory = classes.get(key)

			if (factory === undefined) {
				return MACRO_CREATABLE_CLASSES.has(key) ? raise(429) : ctx.refuse("com", name)
			}

			ctx.ledger.charge(MACRO_LEDGER_COSTS.objectEntry)

			return factory(ctx)
		}
	}
}

// CallByName(Object, ProcName, CallType, Args…): the member call the VM makes in the native's place.
const callByName: MacroNative = {
	objects: true,
	call: (ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult => {
		let fixed: readonly (MacroValue | undefined)[]
		let rest: readonly MacroValue[]

		if (names !== undefined && names.some(name => name !== undefined)) {
			// Only the three fixed parameters can be named; Args is a ParamArray.
			if (args.length > CALL_BY_NAME_PARAMS.length) {
				return raise(446)
			}

			fixed = bindNativeArgs(args, names, CALL_BY_NAME_PARAMS)
			rest = []
		} else {
			fixed = args.slice(0, CALL_BY_NAME_PARAMS.length).map(arg => (arg.type === "missing" ? undefined : arg))
			rest = args.slice(CALL_BY_NAME_PARAMS.length)
		}

		const target = required(fixed, 0)
		const procName = required(fixed, 1)
		const callType = required(fixed, 2)

		if (target.type === "nothing") {
			return raise(91)
		}

		if (target.type !== "object") {
			return raise(424)
		}

		const name = textArg(ctx, procName)

		if (name.length === 0 || name.length > MAX_MEMBER_NAME) {
			return raise(438)
		}

		ctx.chargeSteps(name.length)

		const key = name.toLowerCase()

		if (target.kind === "native") {
			const refused = MACRO_REFUSED_MEMBERS.get(key)

			// A member refused on an object is a refused host call: error 1004, as the object model raises it.
			if (refused !== undefined) {
				return ctx.refuse(refused, name, 1004)
			}

			const owner = target.className.toLowerCase()
			const collection = MACRO_REFUSED_COLLECTION_MEMBERS.get(owner)?.get(key)

			if (collection !== undefined) {
				return ctx.refuse(collection, `${target.className}.${name}`, 1004)
			}
		}

		const kind = longArg(ctx, callType)

		switch (kind) {
			case VB_METHOD:
			case VB_GET:
				return { type: "invoke", target, name: key, args: rest, names: undefined, assign: undefined }
			case VB_LET:
			case VB_SET: {
				const value = rest[rest.length - 1]

				if (value === undefined || value.type === "missing") {
					return raise(449)
				}

				return {
					type: "invoke",
					target,
					name: key,
					args: rest.slice(0, -1),
					names: undefined,
					assign: { value, set: kind === VB_SET }
				}
			}
			default:
				return raise(5)
		}
	}
}

// The object built-ins over the VM's class table (the same map passed as MacroVmOptions.classes, so `New` and
// CreateObject create the same things).
export function createMacroObjectBuiltins(classes: ReadonlyMap<string, MacroClassFactory>): ReadonlyMap<string, MacroNative> {
	return new Map<string, MacroNative>([
		["createobject", createObject(classes)],
		["callbyname", callByName]
	])
}
