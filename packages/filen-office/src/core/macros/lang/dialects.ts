import type { MacroLanguage } from "../types"
import {
	type MacroConstValue,
	type MacroFinding,
	type MacroModuleCode,
	type MacroProcedure,
	type MacroProgram,
	type MacroRefusalKind,
	OP,
	OP_COUNT,
	OP_OPERANDS,
	STORE_ANY,
	STORE_LET
} from "./bytecode"
import { compileProject } from "./compile"
import { raise } from "./errors"
import type { MacroCompileOptions, MacroModuleInput } from "./resolve"
import type { MacroArgNames, MacroNativeContext, MacroNativeResult, MacroValue } from "./variant"
import type { MacroNative } from "./vm"

// The VBA and StarBasic dialects. One project is in one language (an OVBA project is
// VBA, an ODF `Basic/` library StarBasic); a StarBasic module with `Option VBASupport 1` runs in the VBA dialect
// and sees the Office object model, as in LibreOffice. The toggles:
//
// - Set: VBA's `x = obj` stores the object's default value and needs `Set` for the reference; StarBasic has no Set
//   requirement and stores the reference (`oDoc = ThisComponent`).
// - Runtime functions: StarBasic's UNO entry points are refused (CreateUnoService, GetProcessServiceManager,
//   StarDesktop, the library containers…): each reaches services, other documents or the user's own libraries
//   beyond this document. ThisComponent is a StarBasic global; its value is the UNO subset.
// - Constants: StarBasic's MsgBox constants (MB_OK…, IDOK…) and Pi.
// - Object models: the Office model (Application, Range, ActiveDocument) only in modules of the VBA dialect; the UNO
//   model in every module of a StarBasic project.
//
// The compiler is dialect-neutral; compileMacroDialectProject applies the Set toggle to its output per module (a
// rewrite of store modes in place, before anything runs) and lists the refused StarBasic functions the code names
// for the consent dialog. Hosts compose with macroDialectSetup and compileMacroDialectProject only.

// ---------------------------------------------------------------------------------------------------------------
// Dialects

export type MacroDialectId = "vba" | "starbasic"

export type MacroObjectModel = "office" | "uno"

export interface MacroDialect {
	readonly id: MacroDialectId
	// `x = obj` takes obj's default value and a reference needs `Set` (VBA); otherwise the reference is stored.
	readonly setRequired: boolean
	// Which host object model the module sees.
	readonly objectModel: MacroObjectModel
	// StarBasic `Option Compatible`, in either dialect.
	readonly compatible: boolean
}

export const MACRO_VBA_DIALECT: MacroDialect = Object.freeze({
	id: "vba",
	setRequired: true,
	objectModel: "office",
	compatible: false
})

export const MACRO_STARBASIC_DIALECT: MacroDialect = Object.freeze({
	id: "starbasic",
	setRequired: false,
	objectModel: "uno",
	compatible: false
})

export const MACRO_STARBASIC_COMPATIBLE_DIALECT: MacroDialect = Object.freeze({
	id: "starbasic",
	setRequired: false,
	objectModel: "uno",
	compatible: true
})

const MACRO_VBASUPPORT_COMPATIBLE_DIALECT: MacroDialect = Object.freeze({ ...MACRO_VBA_DIALECT, compatible: true })

// The dialect a module of a project in language runs in.
export function macroDialectOf(language: MacroLanguage, module: Pick<MacroModuleCode, "compatible" | "vbaSupport">): MacroDialect {
	if (language === "vba") {
		return MACRO_VBA_DIALECT
	}

	if (module.vbaSupport) {
		return module.compatible ? MACRO_VBASUPPORT_COMPATIBLE_DIALECT : MACRO_VBA_DIALECT
	}

	return module.compatible ? MACRO_STARBASIC_COMPATIBLE_DIALECT : MACRO_STARBASIC_DIALECT
}

// ---------------------------------------------------------------------------------------------------------------
// StarBasic runtime

interface Refused {
	readonly kind: MacroRefusalKind
	// The name shown in the post-run notice and the consent dialog (not attacker text).
	readonly display: string
}

// StarBasic runtime functions and properties refused in every module of a StarBasic project, by
// lower-case name. A refusal raises 429 (com, documents), 70 (files, self-modification) or "Not supported in Filen"
// (forms), and is counted for the post-run notice.
export const MACRO_STARBASIC_REFUSED: ReadonlyMap<string, Refused> = new Map<string, Refused>(
	(
		[
			["CreateUnoService", "com"],
			["CreateUnoServiceWithArguments", "com"],
			["GetProcessServiceManager", "com"],
			["GetDefaultContext", "com"],
			["CreateUnoStruct", "com"],
			["CreateUnoValue", "com"],
			["CreateUnoListener", "com"],
			["CreateUnoDialog", "forms"],
			["StarDesktop", "documents"],
			["ThisDatabaseDocument", "documents"],
			["BasicLibraries", "selfModification"],
			["DialogLibraries", "selfModification"],
			["GlobalScope", "selfModification"],
			["ConvertToURL", "files"],
			["ConvertFromURL", "files"],
			["FileExists", "files"]
		] as const
	).map(([display, kind]) => [display.toLowerCase(), Object.freeze({ kind, display })])
)

// StarBasic globals a host model supplies: ThisComponent is the UNO subset's document; HasUnoInterfaces,
// IsUnoStruct and EqualUnoObjects only inspect UNO values the code already holds, so they reach nothing beyond the
// document and are not refused. Declared so a module that names them compiles (the name resolves as a global, not an
// undefined procedure or an implicit variable); without a native each is "Not supported in Filen".
const STARBASIC_HOST_GLOBALS: readonly string[] = ["thiscomponent", "hasunointerfaces", "isunostruct", "equalunoobjects"]

// Globals the VM itself supplies (vm.ts): Err and DoEvents.
const VM_GLOBALS: readonly string[] = ["err", "doevents"]

function refusedNative(refused: Refused): MacroNative {
	const refuse = (ctx: MacroNativeContext): never => ctx.refuse(refused.kind, refused.display)

	return {
		call: refuse,
		assign: refuse,
		objects: true
	}
}

// StarBasic's MsgBox constants (button sets, icons, default buttons, modality and results) and Pi, as LibreOffice's
// runtime defines them.
function integer(value: number): MacroConstValue {
	return Object.freeze({ type: "number", value, numberType: "integer" })
}

export const MACRO_STARBASIC_INTRINSICS: ReadonlyMap<string, MacroConstValue> = new Map<string, MacroConstValue>([
	...(
		[
			["MB_OK", 0],
			["MB_OKCANCEL", 1],
			["MB_ABORTRETRYIGNORE", 2],
			["MB_YESNOCANCEL", 3],
			["MB_YESNO", 4],
			["MB_RETRYCANCEL", 5],
			["MB_ICONSTOP", 16],
			["MB_ICONQUESTION", 32],
			["MB_ICONEXCLAMATION", 48],
			["MB_ICONINFORMATION", 64],
			["MB_DEFBUTTON1", 0],
			["MB_DEFBUTTON2", 256],
			["MB_DEFBUTTON3", 512],
			["MB_APPLMODAL", 0],
			["MB_SYSTEMMODAL", 4096],
			["IDOK", 1],
			["IDCANCEL", 2],
			["IDABORT", 3],
			["IDRETRY", 4],
			["IDIGNORE", 5],
			["IDYES", 6],
			["IDNO", 7]
		] as const
	).map(([name, value]): [string, MacroConstValue] => [name.toLowerCase(), integer(value)]),
	["pi", Object.freeze({ type: "number", value: Math.PI, numberType: "double" })]
])

// ---------------------------------------------------------------------------------------------------------------
// Setup

export interface MacroDialectNatives {
	// Every module: the language built-ins (Len, MsgBox, CreateObject…).
	readonly common: ReadonlyMap<string, MacroNative>
	// Modules in the VBA dialect only: the Office object model (Application, Range, ActiveDocument).
	readonly office?: ReadonlyMap<string, MacroNative>
	// Every module of a StarBasic project: the UNO subset (ThisComponent). Unused for a VBA project.
	readonly uno?: ReadonlyMap<string, MacroNative>
}

export interface MacroDialectSetupOptions {
	readonly language: MacroLanguage
	readonly natives: MacroDialectNatives
	// The host's intrinsic constants (VBA's, Office's, the application's).
	readonly intrinsics?: ReadonlyMap<string, MacroConstValue>
	readonly projectConstants?: string
}

export interface MacroDialectSetup {
	// For compileMacroDialectProject.
	readonly compile: MacroCompileOptions
	// MacroVmOptions.natives.
	readonly natives: ReadonlyMap<string, MacroNative>
}

// A native of the Office model, in a StarBasic project: in a module of the StarBasic dialect the name is not
// defined (error 35), or is the fallback when a common or UNO native has the same name. Both must agree on object
// arguments and on assignment, so a store through the global without assign stays the VM's (into the default member
// of what the call returns) and is never re-implemented here.
function officeOnly(native: MacroNative, fallback: MacroNative | undefined, name: string): MacroNative {
	if (fallback !== undefined && (fallback.objects === true) !== (native.objects === true)) {
		throw new Error(`Office and StarBasic natives of ${name} disagree on object arguments`)
	}

	if (fallback !== undefined && (fallback.assign === undefined) !== (native.assign === undefined)) {
		throw new Error(`Office and StarBasic natives of ${name} disagree on assignment`)
	}

	const pick = (ctx: MacroNativeContext): MacroNative | undefined => {
		const module = ctx.module

		return module !== undefined && macroDialectOf("basic", module).objectModel === "office" ? native : fallback
	}

	const call = (ctx: MacroNativeContext, args: readonly MacroValue[], names: MacroArgNames): MacroNativeResult => {
		const chosen = pick(ctx)

		return chosen === undefined ? raise(35) : chosen.call(ctx, args, names)
	}

	const assign = (
		ctx: MacroNativeContext,
		args: readonly MacroValue[],
		names: MacroArgNames,
		value: MacroValue,
		set: boolean
	): MacroNativeResult => {
		// Both have assign when the wrapper has it (checked above); no fallback is error 35, as for a call.
		const chosen = pick(ctx)?.assign

		return chosen === undefined ? raise(35) : chosen(ctx, args, names, value, set)
	}

	return {
		call,
		...(native.assign !== undefined ? { assign } : {}),
		...(native.objects === true ? { objects: true } : {})
	}
}

// The compile options and the VM's natives of a project in options.language.
export function macroDialectSetup(options: MacroDialectSetupOptions): MacroDialectSetup {
	const { language, natives: groups } = options
	const natives = new Map<string, MacroNative>(groups.common)

	if (language === "vba") {
		for (const [name, native] of groups.office ?? []) {
			natives.set(name, native)
		}
	} else {
		for (const [name, native] of groups.uno ?? []) {
			natives.set(name, native)
		}

		for (const [name, native] of groups.office ?? []) {
			natives.set(name, officeOnly(native, natives.get(name), name))
		}

		// Last, so no host map can shadow a refusal.
		for (const [name, refused] of MACRO_STARBASIC_REFUSED) {
			natives.set(name, refusedNative(refused))
		}
	}

	const globals = new Set<string>([...VM_GLOBALS, ...natives.keys()])

	if (language === "basic") {
		for (const name of STARBASIC_HOST_GLOBALS) {
			globals.add(name)
		}
	}

	const intrinsics =
		language === "basic"
			? new Map<string, MacroConstValue>([...(options.intrinsics ?? []), ...MACRO_STARBASIC_INTRINSICS])
			: options.intrinsics

	return {
		compile: {
			language,
			globals,
			...(intrinsics === undefined ? {} : { intrinsics }),
			...(options.projectConstants === undefined ? {} : { projectConstants: options.projectConstants })
		},
		natives
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Compilation

// Compiles a project and applies its dialects: the stores of every StarBasic-dialect procedure take references
// without Set, and the refused StarBasic functions the code names join the findings.
export function compileMacroDialectProject(inputs: readonly MacroModuleInput[], options: MacroCompileOptions): MacroProgram {
	const program = compileProject(inputs, options)

	if (options.language !== "basic") {
		return program
	}

	const found = new Map<string, { finding: MacroFinding; count: number }>()

	for (const procedure of program.procedures) {
		const module = program.modules[procedure.module]

		if (module === undefined || module.error !== undefined) {
			continue
		}

		if (!macroDialectOf("basic", module).setRequired) {
			relaxSet(procedure.code)
		}

		collectRefusals(program, module, procedure, found)
	}

	if (found.size === 0) {
		return program
	}

	const findings: MacroFinding[] = []
	const index = new Map<string, number>()

	for (const finding of program.findings) {
		index.set(`${finding.kind}\u0000${finding.name.toLowerCase()}`, findings.length)
		findings.push(finding)
	}

	// Bounded by MACRO_STARBASIC_REFUSED: names come from the table, never from the code.
	for (const [key, { finding, count }] of found) {
		const at = index.get(key)
		const known = at === undefined ? undefined : findings[at]

		if (at !== undefined && known !== undefined) {
			findings[at] = Object.freeze({ ...known, count: known.count + count })
		} else {
			findings.push(Object.freeze({ ...finding, count }))
		}
	}

	return { ...program, findings }
}

// The mode operand's position after the opcode, for the stores into variables, fields, elements and members.
// STORE_GLOBAL keeps Let: a host global's assign receives Set only for STORE_SET, and no global of the StarBasic
// dialect takes a reference (the Office model is VBA-only, ThisComponent read-only).
function storeModeOperand(op: number): number {
	switch (op) {
		case OP.STORE_LOCAL:
		case OP.STORE_BYREF:
		case OP.STORE_FIELD:
			return 2
		case OP.STORE_MODULE:
		case OP.INDEX_STORE:
			return 3
		case OP.MEMBER_STORE:
			return 4
		default:
			return 0
	}
}

// Let stores become "Set when the value is an object, Let otherwise" (STORE_ANY): a scalar is stored as before,
// an object as a reference instead of its default value.
function relaxSet(code: Int32Array): void {
	let pc = 0

	while (pc < code.length) {
		const op = code[pc] ?? -1

		if (op < 0 || op >= OP_COUNT) {
			throw new Error(`Invalid opcode ${op} at ${pc}`)
		}

		const operands = OP_OPERANDS[op] ?? 0
		const mode = storeModeOperand(op)

		if (mode > 0 && code[pc + mode] === STORE_LET) {
			code[pc + mode] = STORE_ANY
		}

		pc += 1 + operands
	}
}

// The line of the statement containing pc (procedure.statements holds start, end, line triples sorted by start).
function lineAt(procedure: MacroProcedure, pc: number): number {
	const regions = procedure.statements

	for (let i = 0; i + 2 < regions.length; i += 3) {
		const start = regions[i] ?? 0
		const end = regions[i + 1] ?? 0

		if (pc >= start && pc < end) {
			return regions[i + 2] ?? procedure.line
		}

		if (start > pc) {
			break
		}
	}

	return procedure.line
}

function collectRefusals(
	program: MacroProgram,
	module: MacroModuleCode,
	procedure: MacroProcedure,
	found: Map<string, { finding: MacroFinding; count: number }>
): void {
	const code = procedure.code
	let pc = 0

	while (pc < code.length) {
		const op = code[pc] ?? -1
		const operands = OP_OPERANDS[op] ?? 0

		if (op === OP.CALL_GLOBAL || op === OP.STORE_GLOBAL) {
			const refused = MACRO_STARBASIC_REFUSED.get(program.names[code[pc + 1] ?? -1] ?? "")

			if (refused !== undefined) {
				const key = `${refused.kind}\u0000${refused.display.toLowerCase()}`
				const known = found.get(key)

				if (known !== undefined) {
					known.count++
				} else {
					found.set(key, {
						finding: {
							kind: refused.kind,
							name: refused.display,
							module: module.name,
							line: lineAt(procedure, pc),
							col: 1,
							count: 1
						},
						count: 1
					})
				}
			}
		}

		pc += 1 + operands
	}
}
