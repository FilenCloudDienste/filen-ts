import type { MacroConstValue, MacroModuleCode, MacroProgram, MacroRefusalKind, MacroTypeDesc, MacroUdt } from "./bytecode"
import { MacroScalarError, type MacroNumberType, type MacroScalarContext } from "./coerce"
import type { MacroLedger } from "./ledger"

// The VM's values. A value is a tagged JS object whose `type` follows VarType:
// - the scalars are the compiler's constant values (bytecode.ts MacroConstValue): Empty, Null, Nothing, Boolean, the
//   numbers with their type, Date (an OLE serial) and String; they are immutable and shared freely;
// - Error (CVErr) and Missing (an omitted optional argument);
// - arrays and user-defined Types, which VBA copies on assignment: a load pushes the value itself, and a Let store
//   copies it (bytecode.ts);
// - objects: class instances of the project (MacroInstance) and native objects (Err, Collection, Dictionary, RegExp
//   and the host proxies of the object model), all reached through handles and Maps, never through JS property
//   access by a VBA name.

export type MacroScalar = MacroConstValue

// A CVErr value.
export interface MacroErrorValue {
	readonly type: "error"
	readonly code: number
}

// The value of an omitted Optional Variant argument (IsMissing).
export interface MacroMissing {
	readonly type: "missing"
}

// An array. data is in column-major order (the first index varies fastest), as VBA stores it, so `ReDim Preserve`
// of the last dimension keeps every element where it is. dims is empty for a dynamic array that is not allocated.
export interface MacroArray {
	readonly type: "array"
	// The element type (array "none").
	readonly element: MacroTypeDesc
	dims: (readonly [number, number])[]
	data: MacroSlotValue[]
	// A fixed-size array (Dim a(3)): Erase resets it in place, ReDim refuses it.
	readonly fixed: boolean
	// The heap-ledger recount's visit mark.
	mark: number
}

// A value of a user-defined Type.
export interface MacroUdtValue {
	readonly type: "udt"
	readonly udt: MacroUdt
	readonly fields: MacroSlotValue[]
	mark: number
}

// An instance of a class, document or form module of the project. fields are the module's per-instance slots.
export class MacroInstance {
	readonly type = "object"
	readonly kind = "instance"
	readonly module: MacroModuleCode
	readonly fields: MacroSlotValue[]
	// References held by variables, array elements, fields, Me of running procedures and native containers.
	refs = 0
	// Class_Terminate has run (or is running); it never runs twice.
	terminated = false
	mark = 0

	constructor(module: MacroModuleCode, fields: MacroSlotValue[]) {
		this.module = module
		this.fields = fields
	}
}

// Argument names of a late-bound call: a lower-case name per argument, undefined for a positional one; undefined
// when every argument is positional.
export type MacroArgNames = readonly (string | undefined)[] | undefined

// The result of a native function or member: a value, a host call the VM suspends for, a late-bound call the VM
// makes in the native's place (CallByName), or a call of one of the project's procedures (Application.Run).
export type MacroNativeResult = MacroValue | MacroSuspension | MacroInvoke | MacroProcedureCall

// A host call: the VM suspends with request and, on resume, charges the reply's declared size to the ledger
// before decode turns the reply into a value. decode may raise a VBA error (a host refusal, 1004) or
// terminate the run (a host budget), and may go on with another host call or a member call that depends on the reply
// (Range.Copy Destination:= copies, then pastes): one call is still outstanding at a time.
export interface MacroSuspension {
	readonly type: "suspend"
	readonly request: unknown
	readonly decode: (reply: unknown) => MacroNativeResult
}

// A member call on an object, made by the VM as if the code had written it: get (assign undefined) or Let/Set.
export interface MacroInvoke {
	readonly type: "invoke"
	readonly target: MacroObjectValue
	// Lower-case; "" for the default member.
	readonly name: string
	readonly args: readonly MacroValue[]
	readonly names: MacroArgNames
	readonly assign: { readonly value: MacroValue; readonly set: boolean } | undefined
}

// A call of a procedure of a standard module, by its index in the program, with positional arguments (MISSING for an
// omitted one), made by the VM as if the code had called it late-bound; its value is the result.
export interface MacroProcedureCall {
	readonly type: "call"
	readonly procedure: number
	readonly args: readonly MacroValue[]
}

// Iterates a native collection for For Each. The VM keeps it in the loop's temporary slot, which may be the only
// thing holding the collection (`For Each v In MakeCollection()`).
export interface MacroEnumerator {
	// The next element, or undefined at the end.
	next(): MacroValue | undefined
	// Reports what the loop holds to the heap ledger's recount: the object it runs over and any snapshot it took.
	visit(fn: (value: MacroValue) => void): void
	// Releases what the enumerator retained. The VM calls it once, when the loop ends or its slot or frame goes.
	close?(): void
}

// What the VM offers native functions and objects.
export interface MacroNativeContext {
	readonly program: MacroProgram
	readonly ledger: MacroLedger
	// Of the running procedure's module: Option Compare, and dates as text.
	readonly scalar: MacroScalarContext
	readonly optionBase: 0 | 1
	// The running procedure's module (a host model reads its kind and name: code in a worksheet's document module
	// means that sheet by `Range`), undefined outside a run.
	readonly module: MacroModuleCode | undefined
	// Checks a string of length characters against the per-value cap (error 7) and charges it to the ledger, before
	// the string is built.
	allocString(length: number): void
	// Checks an array of elements elements against the per-value cap (error 7) and charges it, before it is built.
	allocArray(elements: number): void
	// Charges count steps of work (Like, RegExp) to the instruction budget before doing it.
	chargeSteps(count: number): void
	// Counts a refused operation for the post-run notice and raises its error: 429 creation, 70 OS and files, 438
	// forms, or error when given (1004 for a refused member of a host object).
	refuse(kind: MacroRefusalKind, name: string, error?: number): never
	// A new Variant array with the given bounds, every element Empty, charged.
	newArray(dims: readonly (readonly [number, number])[]): MacroArray
	// A reference held by a native container (a Collection item): counted like a variable's.
	retain(value: MacroValue): void
	release(value: MacroValue): void
	suspend(request: unknown, decode: (reply: unknown) => MacroNativeResult): MacroSuspension
}

// A native object (Err, Collection, Dictionary, RegExp, host proxies). Every member name reaches it lower-case and
// is looked up with a switch or a Map, never as a JS property key.
export interface MacroNativeObject {
	readonly type: "object"
	readonly kind: "native"
	// TypeName.
	readonly className: string
	// `TypeOf x Is <name>` and typed variables (`As Collection`), by lower-case name.
	isType(name: string): boolean
	// A member read or call; name "" is the default member.
	member(ctx: MacroNativeContext, name: string, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult
	// A member Let or Set; name "" is the default member.
	assign(
		ctx: MacroNativeContext,
		name: string,
		args: readonly MacroValue[],
		names: MacroArgNames,
		value: MacroValue,
		set: boolean
	): MacroNativeResult
	enumerate?(ctx: MacroNativeContext): MacroEnumerator
	// Ledger bytes of the object itself; the values it holds are reported through visit.
	bytes(): number
	visit?(fn: (value: MacroValue) => void): void
}

export type MacroObjectValue = MacroInstance | MacroNativeObject

export type MacroValue = MacroScalar | MacroErrorValue | MacroMissing | MacroArray | MacroUdtValue | MacroObjectValue

// A ByRef reference: a slot of a frame, module storage, an instance, an array element or a temporary cell, with the
// declared type stores through it are coerced to.
export interface MacroRef {
	readonly type: "ref"
	readonly store: MacroSlotValue[]
	readonly index: number
	readonly desc: MacroTypeDesc
	// A temporary cell holding an expression passed ByRef: released with the callee's frame.
	readonly cell?: true
	// The array or Type value store belongs to, for an element or a field: the reference keeps all of it alive, so the
	// heap ledger's recount counts it even when its variable has been given another value.
	readonly owner?: MacroArray | MacroUdtValue
}

// A For Each enumerator, kept in a temporary slot.
export interface MacroEnumState {
	readonly type: "enumerator"
	readonly array: MacroArray | undefined
	readonly native: MacroEnumerator | undefined
	// The elements at the start of a loop over an array that nothing else may hold (a function's result), retained for
	// the loop: the loop itself reads the live array, whose elements its body may replace.
	readonly kept: MacroArray | undefined
	index: number
	readonly end: number
}

// What a variable slot can hold: a value, or (a ByRef parameter) a reference, or (a For Each temporary) an
// enumerator.
export type MacroSlotValue = MacroValue | MacroRef | MacroEnumState

// ---------------------------------------------------------------------------------------------------------------
// Constants

export const EMPTY: MacroScalar = Object.freeze({ type: "empty" })
export const NULL: MacroScalar = Object.freeze({ type: "null" })
export const NOTHING: MacroScalar = Object.freeze({ type: "nothing" })
export const MISSING: MacroMissing = Object.freeze({ type: "missing" })
export const TRUE: MacroScalar = Object.freeze({ type: "boolean", value: true })
export const FALSE: MacroScalar = Object.freeze({ type: "boolean", value: false })
export const EMPTY_STRING: MacroScalar = Object.freeze({ type: "string", value: "" })
export const ZERO_DATE: MacroScalar = Object.freeze({ type: "date", value: 0 })

const ZEROS: ReadonlyMap<MacroNumberType, MacroScalar> = new Map<MacroNumberType, MacroScalar>(
	(["byte", "integer", "long", "longlong", "single", "double", "currency"] as const).map(type => [
		type,
		Object.freeze({ type: "number", value: 0, numberType: type })
	])
)

export function zeroOf(type: MacroNumberType): MacroScalar {
	return ZEROS.get(type) ?? { type: "number", value: 0, numberType: type }
}

export function numberValue(value: number, numberType: MacroNumberType): MacroScalar {
	return { type: "number", value, numberType }
}

export function stringValue(value: string): MacroScalar {
	return value.length === 0 ? EMPTY_STRING : { type: "string", value }
}

// text as a string that holds only its own characters. An engine may represent a slice or a concatenation as a view
// that keeps the whole parent alive (V8 for slices of 13 or more characters; JavaScriptCore for substrings, even
// through a concatenate-and-cut, and even of one character past U+00FF), while the ledger charges and recounts only the
// result's length: a short slice kept from a 16M-character string would hold all of it. So the code units are copied
// into a buffer and a new string is built from them with String.fromCharCode, which every engine materializes as fresh
// storage; lone surrogates survive because nothing decodes. Chunked to stay well under engines' argument-count limits;
// the parts are joined into one flat string. O(text.length): callers charge that work.
const DETACH_CHUNK = 8192

// Reused across calls (the VM is single-threaded); holds at most DETACH_CHUNK small integers.
const detachCodes: number[] = []

export function detachText(text: string): string {
	const length = text.length

	if (length === 0) {
		return text
	}

	if (length === 1) {
		return String.fromCharCode(text.charCodeAt(0))
	}

	const parts: string[] = []

	for (let start = 0; start < length; start += DETACH_CHUNK) {
		const count = Math.min(DETACH_CHUNK, length - start)

		detachCodes.length = count

		for (let i = 0; i < count; i++) {
			detachCodes[i] = text.charCodeAt(start + i)
		}

		parts.push(String.fromCharCode.apply(null, detachCodes))
	}

	detachCodes.length = 0

	// join builds one flat string in every engine (a + chain would be a rope over the parts).
	return parts.length === 1 ? (parts[0] ?? "") : parts.join("")
}

// text.slice(start, end) that keeps only its own characters (detachText), for any slice the VM stores.
export function sliceText(text: string, start: number, end: number): string {
	const part = text.slice(start, end)

	return part.length === text.length ? part : detachText(part)
}

export function booleanValue(value: boolean): MacroScalar {
	return value ? TRUE : FALSE
}

export function errorValue(code: number): MacroErrorValue {
	return { type: "error", code }
}

// ---------------------------------------------------------------------------------------------------------------
// Tests

export function isObject(value: MacroSlotValue): value is MacroObjectValue {
	return value.type === "object"
}

// An object or Nothing: what `Set` accepts.
export function isObjectOrNothing(value: MacroSlotValue): value is MacroObjectValue | MacroScalar {
	return value.type === "object" || value.type === "nothing"
}

export function isInstance(value: MacroSlotValue): value is MacroInstance {
	return value.type === "object" && value.kind === "instance"
}

// An array's element count (the product of its dimensions; 0 when not allocated).
export function elementCount(dims: readonly (readonly [number, number])[]): number {
	if (dims.length === 0) {
		return 0
	}

	let count = 1

	for (const [lower, upper] of dims) {
		count *= upper - lower + 1
	}

	return count
}

// The column-major position of indices in array, or -1 when out of range (a wrong count of indices included).
export function flatIndex(array: MacroArray, indices: readonly number[]): number {
	const dims = array.dims

	if (indices.length !== dims.length || dims.length === 0) {
		return -1
	}

	let position = 0
	let stride = 1

	for (let i = 0; i < dims.length; i++) {
		const [lower, upper] = dims[i]!
		const index = indices[i]!

		if (index < lower || index > upper) {
			return -1
		}

		position += (index - lower) * stride
		stride *= upper - lower + 1
	}

	return position
}

// ---------------------------------------------------------------------------------------------------------------
// TypeName and VarType

const SCALAR_TYPE_NAMES: ReadonlyMap<string, string> = new Map([
	["byte", "Byte"],
	["integer", "Integer"],
	["long", "Long"],
	["longlong", "LongLong"],
	["single", "Single"],
	["double", "Double"],
	["currency", "Currency"],
	["boolean", "Boolean"],
	["date", "Date"],
	["string", "String"],
	["object", "Object"],
	["variant", "Variant"]
])

const VAR_TYPES: ReadonlyMap<string, number> = new Map([
	["empty", 0],
	["null", 1],
	["integer", 2],
	["long", 3],
	["single", 4],
	["double", 5],
	["currency", 6],
	["date", 7],
	["string", 8],
	["object", 9],
	["error", 10],
	["boolean", 11],
	["variant", 12],
	["byte", 17],
	["longlong", 20],
	["udt", 36]
])

// vbArray.
const VB_ARRAY = 8192

function descTypeName(desc: MacroTypeDesc, program: MacroProgram): string {
	if (desc.base === "udt") {
		return program.udts[desc.udt]?.name ?? "Variant"
	}

	if (desc.base === "class") {
		return program.modules[desc.module]?.name ?? "Object"
	}

	return SCALAR_TYPE_NAMES.get(desc.base) ?? "Variant"
}

// TypeName(value).
export function typeNameOf(value: MacroValue, program: MacroProgram): string {
	switch (value.type) {
		case "empty":
			return "Empty"
		case "null":
			return "Null"
		case "nothing":
			return "Nothing"
		case "boolean":
			return "Boolean"
		case "string":
			return "String"
		case "date":
			return "Date"
		case "number":
			return SCALAR_TYPE_NAMES.get(value.numberType) ?? "Double"
		case "error":
		case "missing":
			return "Error"
		case "array":
			return `${descTypeName(value.element, program)}()`
		case "udt":
			return value.udt.name
		case "object":
			return value.kind === "instance" ? value.module.name : value.className
	}
}

// VarType(value).
export function varTypeOf(value: MacroValue): number {
	switch (value.type) {
		case "number":
			return VAR_TYPES.get(value.numberType) ?? 5
		case "nothing":
			return 9
		case "missing":
			return 10
		case "array": {
			const element = value.element
			const base = element.base === "class" ? "object" : element.base

			return VB_ARRAY + (VAR_TYPES.get(base) ?? 12)
		}
		default:
			return VAR_TYPES.get(value.type) ?? 12
	}
}

// Binds the arguments of a native call to its parameters (lower-case names, in order): positional first, then
// named. An omitted argument is undefined; MISSING (`f(, 2)`) counts as omitted. Error 448 for a name that is not a
// parameter or one given twice, 450 for too many arguments.
export function bindNativeArgs(args: readonly MacroValue[], names: MacroArgNames, params: readonly string[]): (MacroValue | undefined)[] {
	const bound: (MacroValue | undefined)[] = Array.from({ length: params.length }, (): MacroValue | undefined => undefined)

	for (let i = 0; i < args.length; i++) {
		const name = names?.[i]
		const value = args[i]!
		let at = i

		if (name !== undefined) {
			at = params.indexOf(name)

			if (at < 0 || bound[at] !== undefined) {
				throw new MacroScalarError(448, "Named argument not found")
			}
		} else if (i >= params.length) {
			throw new MacroScalarError(450, "Wrong number of arguments or invalid property assignment")
		}

		bound[at] = value.type === "missing" ? undefined : value
	}

	return bound
}
