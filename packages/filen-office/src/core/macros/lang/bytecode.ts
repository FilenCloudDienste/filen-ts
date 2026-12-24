import type { MacroModuleKind } from "../types"
import type { NumberType, ProcedureKind } from "./ast"

// The compiled form of a VBA or StarBasic project: a stack bytecode over one
// Int32Array per procedure, a project-wide constant pool, a pool of lower-case member and global names, a type
// table and per-procedure slot tables. compile.ts writes it and the VM (vm.ts) runs it; nothing here is ever
// turned into JS. Every name is a lower-case key looked up through Maps by the VM, never a JS property key.
//
// Execution model the compiler relies on:
// - Each instruction is an opcode followed by OP_OPERANDS[op] Int32 operands.
// - Loads never copy: loading an array or a user-defined Type pushes the value itself, so an element or field
//   store through it (INDEX_STORE, MEMBER_STORE) changes the variable in place. Copies happen when a value is
//   stored with STORE_LET into a variable, a field or an element, and when a ByVal parameter is bound.
// - A variable, an array element or a Type's field passed ByRef is pushed as a reference (REF_*). A member can only be
//   told apart at run time, so REF_MEMBER decides there; the properties and fields of an object are passed as copies.
// - A ByRef parameter slot holds a reference cell. LOAD_BYREF and STORE_BYREF go through it; REF_LOCAL on such a
//   slot pushes the reference it holds.
// - Arguments of CALL are already in parameter order: omitted optionals are MISSING, and every argument past the
//   last fixed parameter belongs to the ParamArray. Arguments of the late-bound calls (CALL_GLOBAL, MEMBER_*,
//   INDEX_*) are positional, then named in the order of their name list (argNames).
// - Comparisons, Like and Select Case use the Option Compare of the running procedure's module.
// - A module with `error` did not compile: its procedures have empty code, not even RETURN, and other modules
//   still hold fully bound CALLs into them. Every entry into such a procedure (CALL, a method or property of an
//   instance of its class, Class_Initialize and Class_Terminate) and NEW_CLASS or LOAD_INSTANCE of such a module
//   raises the module's compile error (callTargetError) before anything is bound or run. Running the empty code
//   would return Empty as if the call had worked.

// Store modes (the last operand of every store).
export const STORE_LET = 0
// `Set`: the value must be an object or Nothing.
export const STORE_SET = 1
// For Each: Set when the value is an object, Let otherwise.
export const STORE_ANY = 2
// Temporaries, ReDim and Erase results: no coercion and no copy.
export const STORE_RAW = 3

// Call flags.
// A call statement: the result is discarded and nothing is pushed.
export const CALL_DISCARD = 1

// ON_ERROR modes.
export const ON_ERROR_GOTO = 0
export const ON_ERROR_RESUME_NEXT = 1
// `On Error GoTo 0`.
export const ON_ERROR_DISABLE = 2
// `On Error GoTo -1`.
export const ON_ERROR_RESET = 3

// RESUME modes.
export const RESUME_SAME = 0
export const RESUME_NEXT = 1
export const RESUME_LABEL = 2

// PRINT_SEP kinds.
export const PRINT_SEMICOLON = 0
export const PRINT_COMMA = 1

// REDIM flags.
export const REDIM_PRESERVE = 1
// The array is a member of the object below the bounds (and the old array when preserving): the last operand is the
// member's name, and the element type is the one its field is declared with.
export const REDIM_MEMBER = 2

// Opcodes. Operands are listed after the name; "pops" and "pushes" describe the stack.
export const OP = Object.freeze({
	// const: pushes constants[const].
	CONST: 0,
	// Pushes the Missing marker of an omitted optional argument.
	MISSING: 1,
	POP: 2,

	// slot
	LOAD_LOCAL: 3,
	// slot, mode: pops the value.
	STORE_LOCAL: 4,
	// slot: pushes a ByRef reference to the slot (or the reference a ByRef parameter slot holds).
	REF_LOCAL: 5,
	// slot: a ByRef parameter.
	LOAD_BYREF: 6,
	// slot, mode
	STORE_BYREF: 7,
	// slot: releases a temporary (With, Select Case, For Each).
	CLEAR_LOCAL: 8,
	// module, slot: a standard module's variable or a Static local.
	LOAD_MODULE: 9,
	// module, slot, mode
	STORE_MODULE: 10,
	// module, slot
	REF_MODULE: 11,
	// slot: a field of Me (class, document and form modules).
	LOAD_FIELD: 12,
	// slot, mode
	STORE_FIELD: 13,
	// slot
	REF_FIELD: 14,
	LOAD_ME: 15,
	// module: the predeclared instance of a document module or a VB_PredeclaredId class.
	LOAD_INSTANCE: 16,
	// argc: pops target and argc indexes, pushes a reference to the array element (a value when the target is not
	// an array).
	REF_INDEX: 17,

	// procedure, argc, flags: a procedure of the project, bound at compile time; a procedure of an object module
	// runs on the current Me.
	CALL: 18,
	// name, argc, argNames, flags: a built-in or host global (argNames is -1 when every argument is positional).
	CALL_GLOBAL: 19,
	// name, argc, argNames, flags: pops the object and the arguments.
	MEMBER_GET: 20,
	// argc, argNames, flags: an array element or the default member.
	INDEX_GET: 21,
	// name, argc, argNames, mode: pops the arguments and the value.
	STORE_GLOBAL: 22,
	// name, argc, argNames, mode: pops the object, the arguments and the value.
	MEMBER_STORE: 23,
	// argc, argNames, mode: pops the target, the arguments and the value.
	INDEX_STORE: 24,
	// const: Excel's `[A1]` shortcut, Evaluate of the bracketed text.
	EVALUATE: 25,
	// module: `New` of a class module of the project.
	NEW_CLASS: 26,
	// name: `New` of any other class (Collection, Scripting.Dictionary; the rest is refused at run time).
	NEW_OBJECT: 27,
	// module: `TypeOf x Is <class module>`; pops x.
	TYPEOF_CLASS: 28,
	// name: `TypeOf x Is <other type>`; pops x.
	TYPEOF_NAME: 29,

	// Operators: pop the operand(s), push the result.
	NEG: 30,
	NOT: 31,
	ADD: 32,
	SUB: 33,
	MUL: 34,
	DIV: 35,
	IDIV: 36,
	MOD: 37,
	POW: 38,
	CONCAT: 39,
	EQ: 40,
	NE: 41,
	LT: 42,
	GT: 43,
	LE: 44,
	GE: 45,
	LIKE: 46,
	IS: 47,
	AND: 48,
	OR: 49,
	XOR: 50,
	EQV: 51,
	IMP: 52,

	// target
	JUMP: 53,
	// target: pops a condition.
	JUMP_IF_FALSE: 54,
	JUMP_IF_TRUE: 55,
	// slot, target: pops counter, limit and step; jumps when the loop is done or its header never ran (the slot is
	// Empty).
	FOR_CHECK: 56,
	// slot: pops the collection and keeps its enumerator in the temporary.
	FOREACH_INIT: 57,
	// slot, target: pushes the next element, or clears the temporary and jumps when there is none.
	FOREACH_NEXT: 58,
	// Ends the procedure; a Function or Property Get returns its return slot.
	RETURN: 59,
	// mode, target
	ON_ERROR: 60,
	// mode, target
	RESUME: 61,
	// `Stop`: ends the run (a termination).
	STOP: 62,
	// `End`: ends the run and resets the project state.
	END: 63,
	// const: a refused statement (file I/O): error 70, counted for the post-run notice.
	REFUSED: 64,
	// const: a statement outside the supported language: "Not supported in Filen".
	UNSUPPORTED: 65,

	// Debug.Print: PRINT_VALUE pops one item, PRINT_SEP kind adds a separator, PRINT_END newline ends the line.
	PRINT_VALUE: 66,
	PRINT_SEP: 67,
	PRINT_END: 68,
	// dims, flags, type (a name with REDIM_MEMBER): pops [the old array when preserving] then lower and upper per
	// dimension; pushes the new array of element type `type`.
	REDIM: 69,
	// Pops an array, pushes it erased (a fixed array reset in place, a dynamic one deallocated).
	ERASE: 70,
	// bytes: pops current, start, length (or Missing) and value; pushes the new string.
	MID_ASSIGN: 71,
	// Pop current and value; push the padded result.
	LSET: 72,
	RSET: 73,
	// type, hasStep: pops start, end and step (when hasStep) of a For loop over a counter of type `type`; pushes them
	// converted, step included: to the counter's type, or for a Variant counter to the widest of the three types,
	// a missing step counting as the Integer 1.
	FOR_INIT: 74,
	// Pops a Variant For counter and its step; pushes their sum, widened past the range of its type as Variant
	// arithmetic does.
	FOR_STEP: 75,
	// +, - and * with a Variant operand, and negation of a Variant: pop the operand(s), push the result, which widens
	// past the range of its type (Byte to Integer, Integer to Long, Long and Single to Double) instead of overflowing.
	ADD_VARIANT: 76,
	SUB_VARIANT: 77,
	MUL_VARIANT: 78,
	NEG_VARIANT: 79,
	// name, argc, argNames: a member passed ByRef. For a field of a Type value (or, with arguments, an element of its
	// array) pushes a reference to it; anything else is MEMBER_GET.
	REF_MEMBER: 80
})

export type OpCode = (typeof OP)[keyof typeof OP]

export const OP_COUNT = 81

// Operand count per opcode.
export const OP_OPERANDS: Uint8Array = (() => {
	const counts = new Uint8Array(OP_COUNT)
	const set = (count: number, ...ops: number[]): void => {
		for (const op of ops) {
			counts[op] = count
		}
	}

	set(1, OP.CONST, OP.LOAD_LOCAL, OP.REF_LOCAL, OP.LOAD_BYREF, OP.CLEAR_LOCAL, OP.LOAD_FIELD, OP.REF_FIELD, OP.LOAD_INSTANCE)
	set(1, OP.REF_INDEX, OP.EVALUATE, OP.NEW_CLASS, OP.NEW_OBJECT, OP.TYPEOF_CLASS, OP.TYPEOF_NAME)
	set(1, OP.JUMP, OP.JUMP_IF_FALSE, OP.JUMP_IF_TRUE, OP.FOREACH_INIT, OP.REFUSED, OP.UNSUPPORTED)
	set(1, OP.PRINT_SEP, OP.PRINT_END, OP.MID_ASSIGN)
	set(2, OP.STORE_LOCAL, OP.STORE_BYREF, OP.LOAD_MODULE, OP.REF_MODULE, OP.STORE_FIELD, OP.FOREACH_NEXT, OP.ON_ERROR, OP.RESUME)
	set(2, OP.FOR_INIT, OP.FOR_CHECK)
	set(3, OP.STORE_MODULE, OP.CALL, OP.INDEX_GET, OP.INDEX_STORE, OP.REDIM, OP.REF_MEMBER)
	set(4, OP.CALL_GLOBAL, OP.MEMBER_GET, OP.STORE_GLOBAL, OP.MEMBER_STORE)

	return counts
})()

export const OP_NAMES: readonly string[] = (() => {
	const names: string[] = []

	for (const [name, code] of Object.entries(OP)) {
		names[code] = name
	}

	return names
})()

// Operand positions (1-based after the opcode) that are jump targets, per opcode.
function jumpOperand(op: number): number {
	switch (op) {
		case OP.JUMP:
		case OP.JUMP_IF_FALSE:
		case OP.JUMP_IF_TRUE:
			return 1
		case OP.FOR_CHECK:
		case OP.FOREACH_NEXT:
		case OP.ON_ERROR:
		case OP.RESUME:
			return 2
		default:
			return 0
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Constants and types

export type MacroConstValue =
	| { readonly type: "number"; readonly value: number; readonly numberType: NumberType | "byte" }
	| { readonly type: "string"; readonly value: string }
	| { readonly type: "boolean"; readonly value: boolean }
	// An OLE date serial.
	| { readonly type: "date"; readonly value: number }
	| { readonly type: "empty" }
	| { readonly type: "null" }
	| { readonly type: "nothing" }

export type MacroScalarType =
	| "variant"
	| "boolean"
	| "byte"
	| "integer"
	| "long"
	| "longlong"
	| "single"
	| "double"
	| "currency"
	| "date"
	| "string"
	| "object"

export interface MacroTypeDesc {
	// "udt": a user-defined Type (udt); "class": a class, document or form module of the project (module).
	readonly base: MacroScalarType | "udt" | "class"
	// For "object": the class name as written in lower case ("range", "scripting.dictionary"), or undefined for
	// `As Object`.
	readonly className: string | undefined
	readonly module: number
	readonly udt: number
	// `String * n`; 0 for a variable-length string.
	readonly stringLength: number
	readonly array: "none" | "dynamic" | "fixed"
	// Fixed arrays: [lower, upper] per dimension.
	readonly bounds: readonly (readonly [number, number])[]
	// `As New`: created on first use.
	readonly autoNew: boolean
	// Variant slots one value of this type holds (a fixed array: its elements times the element's cells; a Type:
	// the sum of its members), capped by MACRO_HEAP_LIMITS.arrayElements at compile time.
	readonly cells: number
}

export interface MacroUdtMember {
	readonly name: string
	readonly key: string
	readonly type: number
}

export interface MacroUdt {
	readonly name: string
	readonly key: string
	readonly module: number
	readonly members: readonly MacroUdtMember[]
	// Member key → index into members.
	readonly index: ReadonlyMap<string, number>
}

// ---------------------------------------------------------------------------------------------------------------
// Procedures and modules

export type MacroSlotKind = "param" | "return" | "local" | "temp" | "variable" | "static"

export interface MacroSlot {
	readonly name: string
	readonly key: string
	readonly kind: MacroSlotKind
	readonly type: number
	// A ByRef parameter: the slot holds a reference cell.
	readonly byRef: boolean
}

export interface MacroParam {
	readonly name: string
	readonly key: string
	readonly byRef: boolean
	readonly optional: boolean
	readonly paramArray: boolean
	readonly type: number
	// Constant index of the default value, -1 when there is none.
	readonly defaultValue: number
}

export interface MacroProcedure {
	readonly index: number
	readonly module: number
	readonly name: string
	readonly key: string
	readonly kind: ProcedureKind
	readonly visibility: "public" | "private" | "friend"
	readonly params: readonly MacroParam[]
	readonly returnType: number
	// Parameters first (slot i is params[i]), then the return slot when there is one, then locals and temporaries.
	readonly slots: readonly MacroSlot[]
	// -1 for a Sub or Property Let/Set.
	readonly returnSlot: number
	readonly code: Int32Array
	// Statement regions as triples (start pc, end pc, line), sorted by start and disjoint. Resume restarts at
	// start, Resume Next continues at end; a pc outside every region belongs to no statement.
	readonly statements: Int32Array
	readonly line: number
	readonly endLine: number
}

// A public member of an object module: a field, a method or property procedures (indexes into procedures, -1 when
// absent).
export interface MacroMember {
	readonly name: string
	readonly field: number
	readonly method: number
	readonly get: number
	readonly let: number
	readonly set: number
}

export interface MacroCompileError {
	readonly module: string
	readonly message: string
	readonly line: number
	readonly col: number
}

export interface MacroModuleCode {
	readonly index: number
	readonly name: string
	readonly key: string
	readonly kind: MacroModuleKind
	// A compile error makes the module not runnable; its procedures are listed but have no code.
	readonly error: MacroCompileError | undefined
	readonly explicit: boolean
	readonly optionBase: 0 | 1
	readonly compareText: boolean
	// `Option Private Module`: its procedures are not offered in the Run list.
	readonly privateModule: boolean
	// StarBasic `Option Compatible` and `Option VBASupport 1`.
	readonly compatible: boolean
	readonly vbaSupport: boolean
	// Class, document and form modules: `slots` are per-instance fields; otherwise module storage.
	readonly instance: boolean
	readonly predeclared: boolean
	readonly slots: readonly MacroSlot[]
	readonly procedures: readonly number[]
	// Public members of an object module by key (empty for a standard module).
	readonly members: ReadonlyMap<string, MacroMember>
	// The member key of `VB_UserMemId = 0`.
	readonly defaultMember: string | undefined
	// Class_Initialize and Class_Terminate, -1 when absent.
	readonly initialize: number
	readonly terminate: number
	// Class modules of the project this one Implements.
	readonly implements: readonly number[]
}

// What a refused construct found statically belongs to, for the consent dialog.
export const MACRO_REFUSAL_KINDS = Object.freeze([
	"declare",
	"os",
	"files",
	"registry",
	"com",
	"documents",
	"links",
	"lifecycle",
	"selfModification",
	"forms"
] as const)

export type MacroRefusalKind = (typeof MACRO_REFUSAL_KINDS)[number]

// Distinct refusals a run lists, and the length a refusal's name is cut to (the names of refused classes are attacker
// text). The page validates the sandbox's run result against the same caps.
export const MACRO_MAX_REFUSALS = 100
export const MACRO_MAX_REFUSAL_NAME = 255

// The first line of a module that has a finding. module is its index in the project, whose modules may share a name.
export interface MacroFindingLocation {
	readonly module: number
	readonly line: number
}

// A refused construct the code contains, found without running it. name is attacker text (sanitize for display).
export interface MacroFinding {
	readonly kind: MacroRefusalKind
	readonly name: string
	readonly module: string
	readonly line: number
	readonly col: number
	// Occurrences of the same kind and name across the project.
	readonly count: number
	// The modules that have it, in order: always the first one, further ones up to MACRO_MAX_REPEATED_LOCATIONS a project.
	readonly locations?: readonly MacroFindingLocation[]
}

export interface MacroProgram {
	readonly modules: readonly MacroModuleCode[]
	readonly procedures: readonly MacroProcedure[]
	readonly constants: readonly MacroConstValue[]
	// Lower-case member and global names.
	readonly names: readonly string[]
	// Named-argument lists of late-bound calls: a lower-case name per argument, undefined for a positional one.
	readonly argNames: readonly (readonly (string | undefined)[])[]
	readonly types: readonly MacroTypeDesc[]
	readonly udts: readonly MacroUdt[]
	// Public procedures of standard modules by key (Application.Run and unqualified lookups by name).
	readonly publicProcedures: ReadonlyMap<string, readonly number[]>
	readonly findings: readonly MacroFinding[]
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers for the VM and the tests

// The compile error a call into procedure index raises instead of running it: its module's, when that module did not
// compile. undefined when the procedure runs.
export function callTargetError(program: MacroProgram, index: number): MacroCompileError | undefined {
	const procedure = program.procedures[index]

	return procedure === undefined ? undefined : program.modules[procedure.module]?.error
}

// Whether arguments written after a procedure without parameters go to its result: a Function or Property Get is then
// called without them, and they index the array or the object it returns. A result of a declared scalar, Type or array
// type takes none.
export function indexesResult(kind: ProcedureKind, params: readonly MacroParam[], result: MacroTypeDesc | undefined): boolean {
	return (
		(kind === "function" || kind === "propertyGet") &&
		params.length === 0 &&
		result?.array === "none" &&
		(result.base === "variant" || result.base === "object" || result.base === "class")
	)
}

// The statement region index containing pc, or -1.
export function statementAt(statements: Int32Array, pc: number): number {
	let lo = 0
	let hi = statements.length / 3 - 1

	while (lo <= hi) {
		const mid = (lo + hi) >> 1
		const start = statements[mid * 3]!

		if (start > pc) {
			hi = mid - 1
		} else if (statements[mid * 3 + 1]! <= pc) {
			lo = mid + 1
		} else {
			return mid
		}
	}

	return -1
}

// Structural check of a compiled procedure: opcodes known, operands present, jump targets, slots, constants, names
// and procedures in range, statement regions sorted and disjoint. Returns the first problem, or undefined. The VM
// only ever runs compiler output; this pins the compiler's invariants in tests and fuzzing.
export function checkProcedure(program: MacroProgram, procedure: MacroProcedure): string | undefined {
	const code = procedure.code
	const starts = new Uint8Array(code.length + 1)
	let pc = 0

	while (pc < code.length) {
		const op = code[pc]!

		if (op < 0 || op >= OP_COUNT) {
			return `bad opcode ${op} at ${pc}`
		}

		starts[pc] = 1

		const count = OP_OPERANDS[op]!

		if (pc + count >= code.length) {
			return `truncated ${OP_NAMES[op]} at ${pc}`
		}

		const problem = checkOperands(program, procedure, op, code, pc)

		if (problem !== undefined) {
			return problem
		}

		pc += 1 + count
	}

	starts[code.length] = 1
	pc = 0

	while (pc < code.length) {
		const op = code[pc]!
		const at = jumpOperand(op)

		if (at > 0) {
			const target = code[pc + at]!

			if (target < 0 || target > code.length || starts[target] !== 1) {
				return `bad jump target ${target} at ${pc}`
			}
		}

		pc += 1 + OP_OPERANDS[op]!
	}

	const statements = procedure.statements
	let previousEnd = 0

	for (let i = 0; i < statements.length; i += 3) {
		const start = statements[i]!
		const end = statements[i + 1]!

		if (start < previousEnd || end < start || end > code.length || starts[start] !== 1 || starts[end] !== 1) {
			return `bad statement region ${start}-${end}`
		}

		previousEnd = end
	}

	return undefined
}

function checkOperands(program: MacroProgram, procedure: MacroProcedure, op: number, code: Int32Array, pc: number): string | undefined {
	const a = code[pc + 1] ?? 0
	const b = code[pc + 2] ?? 0
	const c = code[pc + 3] ?? 0
	const slotOk = (slot: number): boolean => slot >= 0 && slot < procedure.slots.length
	const moduleOk = (module: number): boolean => module >= 0 && module < program.modules.length
	const nameOk = (name: number): boolean => name >= 0 && name < program.names.length
	const argNamesOk = (index: number): boolean => index === -1 || (index >= 0 && index < program.argNames.length)
	const constOk = (index: number): boolean => index >= 0 && index < program.constants.length
	const ok = ((): boolean => {
		switch (op) {
			case OP.CONST:
			case OP.EVALUATE:
			case OP.REFUSED:
			case OP.UNSUPPORTED:
				return constOk(a)
			case OP.LOAD_LOCAL:
			case OP.STORE_LOCAL:
			case OP.REF_LOCAL:
			case OP.LOAD_BYREF:
			case OP.STORE_BYREF:
			case OP.CLEAR_LOCAL:
			case OP.FOREACH_INIT:
			case OP.FOREACH_NEXT:
			case OP.FOR_CHECK:
				return slotOk(a)
			case OP.LOAD_MODULE:
			case OP.STORE_MODULE:
			case OP.REF_MODULE: {
				const module = program.modules[a]

				return module !== undefined && !module.instance && b >= 0 && b < module.slots.length
			}
			case OP.LOAD_FIELD:
			case OP.STORE_FIELD:
			case OP.REF_FIELD: {
				const module = program.modules[procedure.module]

				return module !== undefined && module.instance && a >= 0 && a < module.slots.length
			}
			case OP.LOAD_INSTANCE:
			case OP.NEW_CLASS:
			case OP.TYPEOF_CLASS:
				return moduleOk(a)
			case OP.CALL:
				return a >= 0 && a < program.procedures.length && b >= 0
			case OP.CALL_GLOBAL:
			case OP.MEMBER_GET:
			case OP.REF_MEMBER:
			case OP.STORE_GLOBAL:
			case OP.MEMBER_STORE:
				return nameOk(a) && b >= 0 && argNamesOk(c)
			case OP.INDEX_GET:
			case OP.INDEX_STORE:
			case OP.REF_INDEX:
				return a >= 0 && (op === OP.REF_INDEX || argNamesOk(b))
			case OP.NEW_OBJECT:
			case OP.TYPEOF_NAME:
				return nameOk(a)
			case OP.REDIM:
				return a >= 1 && ((b & REDIM_MEMBER) !== 0 ? nameOk(c) : c >= 0 && c < program.types.length)
			case OP.FOR_INIT:
				return a >= 0 && a < program.types.length && (b === 0 || b === 1)
			default:
				return true
		}
	})()

	return ok ? undefined : `bad operand of ${OP_NAMES[op]} at ${pc}`
}

// A readable listing, one instruction per line ("12 CALL_GLOBAL msgbox 1 -1 1"), for tests and diagnostics.
export function disassemble(program: MacroProgram, procedure: MacroProcedure): string[] {
	const lines: string[] = []
	const code = procedure.code
	let pc = 0

	while (pc < code.length) {
		const op = code[pc]!
		const count = OP_OPERANDS[op] ?? 0
		const parts = [String(pc), OP_NAMES[op] ?? `?${op}`]

		for (let i = 1; i <= count; i++) {
			const operand = code[pc + i]!

			if (i === 1 && (op === OP.CONST || op === OP.EVALUATE || op === OP.REFUSED || op === OP.UNSUPPORTED)) {
				parts.push(showConstant(program.constants[operand]))
			} else if (
				i === 1 &&
				(op === OP.CALL_GLOBAL ||
					op === OP.MEMBER_GET ||
					op === OP.REF_MEMBER ||
					op === OP.STORE_GLOBAL ||
					op === OP.MEMBER_STORE ||
					op === OP.NEW_OBJECT ||
					op === OP.TYPEOF_NAME)
			) {
				parts.push(program.names[operand] ?? "?")
			} else if (i === 1 && op === OP.CALL) {
				parts.push(program.procedures[operand]?.name ?? "?")
			} else {
				parts.push(String(operand))
			}
		}

		lines.push(parts.join(" "))
		pc += 1 + count
	}

	return lines
}

function showConstant(value: MacroConstValue | undefined): string {
	if (value === undefined) {
		return "?"
	}

	switch (value.type) {
		case "number":
			return `${value.value}:${value.numberType}`
		case "string":
			return JSON.stringify(value.value)
		case "boolean":
			return value.value ? "True" : "False"
		case "date":
			return `#${value.value}#`
		default:
			return value.type
	}
}
