import { MACRO_HEAP_LIMITS, MACRO_PARSE_LIMITS, MACRO_PROJECT_LIMITS } from "../limits"
import type { MacroAttribute, MacroLanguage, MacroModuleKind } from "../types"
import type {
	Argument,
	ArrayBound,
	BinaryExpr,
	ConditionalBlock,
	ConstantDeclarator,
	EnumDeclaration,
	Expr,
	Identifier,
	MemberExpr,
	ModuleAst,
	ModuleItem,
	Position,
	ProcedureDeclaration,
	Statement,
	TypeDeclaration,
	TypeRef,
	TypeSuffix,
	VariableDeclarator
} from "./ast"
import {
	binaryOp,
	convertTo,
	EMPTY_VALUE,
	type MacroScalarContext,
	MacroScalarError,
	type MacroUnaryOperator,
	NULL_VALUE,
	parseNumericText,
	unaryOp
} from "./coerce"
import type {
	MacroCompileError,
	MacroConstValue,
	MacroFinding,
	MacroFindingLocation,
	MacroParam,
	MacroRefusalKind,
	MacroScalarType,
	MacroSlot,
	MacroSlotKind,
	MacroTypeDesc,
	MacroUdt,
	MacroUdtMember
} from "./bytecode"
import { keepRuns, skippedDeclares, type SourceRun, sourceRuns } from "./directives"
import type { TokenBudget } from "./lexer"
import { parseModule } from "./parser"

// The resolver: the project's symbol tables, `Option` handling, conditional
// compilation, constant folding, type resolution and the static refusals. compile.ts uses it to bind the
// names in procedure bodies: local, then module, then public in the project, then host globals.
//
// A module with a compile error (a syntax error, a refused construct such as Declare, or a resolution error) is
// marked not runnable with its first error; the other modules still compile. Every name is attacker text: symbols
// live in Maps keyed by lower-case names, never on JS objects. Every recursion here is bounded: the
// parser caps block and parenthesis nesting, chains of constants and Types that refer to each other share one depth
// budget, and walks of an expression (the finding walk here, the compiler's) count its levels (ExpressionBudget),
// since the parser builds a left-deep chain (`1+1+…`, `a.b.c…`) in a loop as deep as the 64 KB logical line allows.

// ---------------------------------------------------------------------------------------------------------------
// Inputs

export interface MacroModuleInput {
	readonly name: string
	readonly kind: MacroModuleKind
	// undefined when the module cannot be read (a password-protected Basic library).
	readonly source: string | undefined
	readonly attributes: readonly MacroAttribute[]
	// A LibreOffice Basic module's library: listed with its procedures, so a Library.Module.Procedure resolves within
	// its own library. Not part of compiling: every library's modules share one namespace.
	readonly library?: string
}

// A refused global of one dialect, and the name its finding shows.
export interface MacroRefusedGlobal {
	readonly kind: MacroRefusalKind
	readonly display: string
}

export interface MacroCompileOptions {
	readonly language: MacroLanguage
	// Built-in and host names resolved at run time, in lower case: functions, objects and constants.
	readonly globals: ReadonlySet<string>
	// The dialect's own refused globals, by lower-case name, beside MACRO_REFUSED_GLOBALS (compileMacroDialectProject).
	readonly refusedGlobals?: ReadonlyMap<string, MacroRefusedGlobal>
	// Values of intrinsic constants (vbCrLf, xlUp), folded into constant expressions and loaded directly.
	readonly intrinsics?: ReadonlyMap<string, MacroConstValue>
	// The dir stream's PROJECTCONSTANTS text, "Name = 1 : Other = -1": conditional compilation arguments.
	readonly projectConstants?: string
}

// ---------------------------------------------------------------------------------------------------------------
// Refusal tables. Each name is still a valid global, so a module that uses it compiles; the run raises the
// refusal (error 70 or 429) and counts it. The tables also feed the consent dialog's list of what the code tries.

// Global functions and statements that are refused at run time, by lower-case name (a type character is not part
// of the name: `Environ$` is `environ`).
export const MACRO_REFUSED_GLOBALS: ReadonlyMap<string, MacroRefusalKind> = new Map<string, MacroRefusalKind>([
	["shell", "os"],
	["sendkeys", "os"],
	["appactivate", "os"],
	["environ", "os"],
	["macscript", "os"],
	["applescripttask", "os"],
	["varptr", "os"],
	["objptr", "os"],
	["strptr", "os"],
	["dir", "files"],
	["kill", "files"],
	["mkdir", "files"],
	["rmdir", "files"],
	["chdir", "files"],
	["chdrive", "files"],
	["curdir", "files"],
	["filecopy", "files"],
	["filelen", "files"],
	["filedatetime", "files"],
	["fileattr", "files"],
	["getattr", "files"],
	["setattr", "files"],
	["freefile", "files"],
	["eof", "files"],
	["lof", "files"],
	["loc", "files"],
	["input", "files"],
	["inputb", "files"],
	["savesetting", "registry"],
	["getsetting", "registry"],
	["getallsettings", "registry"],
	["deletesetting", "registry"],
	["getobject", "documents"],
	["ddeinitiate", "links"],
	["ddeexecute", "links"],
	["ddepoke", "links"],
	["dderequest", "links"],
	["ddeterminate", "links"],
	["ddeterminateall", "links"],
	["load", "forms"],
	["unload", "forms"]
])

// Members refused on any object. The object model enforces them; here they are only listed for the
// consent dialog, by member name.
export const MACRO_REFUSED_MEMBERS: ReadonlyMap<string, MacroRefusalKind> = new Map<string, MacroRefusalKind>([
	["executeexcel4macro", "os"],
	["ontime", "os"],
	["onkey", "os"],
	["sendkeys", "os"],
	["quit", "lifecycle"],
	["save", "lifecycle"],
	["close", "lifecycle"],
	["saveas", "lifecycle"],
	["savecopyas", "lifecycle"],
	["exportasfixedformat", "lifecycle"],
	["printout", "lifecycle"],
	["dialogs", "lifecycle"],
	["vbproject", "selfModification"],
	["vbe", "selfModification"],
	["insertlines", "selfModification"],
	["addfromstring", "selfModification"],
	["addfromfile", "selfModification"],
	["followhyperlink", "links"],
	["hyperlinks", "links"],
	["updatelink", "links"],
	["changelink", "links"],
	["ddeinitiate", "links"],
	["ddeexecute", "links"],
	["ddepoke", "links"],
	["dderequest", "links"],
	["ddeterminate", "links"]
])

// Members refused on the collection they are called on (`Workbooks.Open`, `Documents.Add`, `Modules.Add`), by the
// collection's name, then the member's. Listed for the consent dialog; the object model enforces them.
export const MACRO_REFUSED_COLLECTION_MEMBERS: ReadonlyMap<string, ReadonlyMap<string, MacroRefusalKind>> = new Map<
	string,
	ReadonlyMap<string, MacroRefusalKind>
>([
	[
		"workbooks",
		new Map<string, MacroRefusalKind>([
			["open", "documents"],
			["add", "documents"],
			["opentext", "documents"],
			["openxml", "documents"],
			["opendatabase", "documents"]
		])
	],
	[
		"documents",
		new Map<string, MacroRefusalKind>([
			["open", "documents"],
			["add", "documents"]
		])
	],
	[
		"presentations",
		new Map<string, MacroRefusalKind>([
			["open", "documents"],
			["add", "documents"]
		])
	],
	["modules", new Map<string, MacroRefusalKind>([["add", "selfModification"]])],
	["vbcomponents", new Map<string, MacroRefusalKind>([["add", "selfModification"]])]
])

// Formula functions `Evaluate` and `[…]` refuse, by lower-case name.
const REFUSED_FORMULA_FUNCTIONS: ReadonlyMap<string, MacroRefusalKind> = new Map<string, MacroRefusalKind>([
	["call", "os"],
	["register", "os"],
	["register.id", "os"],
	["exec", "os"],
	["webservice", "links"],
	["filterxml", "links"],
	["rtd", "links"],
	["hyperlink", "links"],
	["indirect", "links"]
])

// Modules of the VBA library: `VBA.Shell` and `Interaction.Shell` are Shell.
const VBA_LIBRARY_MODULES: ReadonlySet<string> = new Set([
	"vba",
	"constants",
	"conversion",
	"datetime",
	"filesystem",
	"financial",
	"global",
	"information",
	"interaction",
	"math",
	"strings",
	"_hiddenmodule"
])

// Classes `New` and CreateObject may create, by lower-case name or ProgID; everything else is error 429.
export const MACRO_CREATABLE_CLASSES: ReadonlySet<string> = new Set([
	"collection",
	"vba.collection",
	"dictionary",
	"scripting.dictionary",
	"regexp",
	"vbscript.regexp",
	"vbscript_regexp_55.regexp"
])

// Conditional compilation constants Office defines (a Declare under them is refused whichever branch is
// active). Filen presents itself as 64-bit VBA 7 on Windows.
const BUILTIN_CONDITIONALS: ReadonlyMap<string, MacroConstValue> = new Map<string, MacroConstValue>([
	["vba6", { type: "boolean", value: true }],
	["vba7", { type: "boolean", value: true }],
	["win16", { type: "boolean", value: false }],
	["win32", { type: "boolean", value: true }],
	["win64", { type: "boolean", value: true }],
	["mac", { type: "boolean", value: false }]
])

// Shared budget of nested constant and Type resolution (expression levels plus references between declarations),
// so a long chain of forward references or a long operator chain cannot exhaust the JS stack.
const RESOLVE_DEPTH = 400

// Expression levels a walk of one expression descends before the module fails with "Expression too complex": far
// above what real code nests (operator chains do not count: they are walked without recursion), and well below what
// exhausts a worker's JS stack on top of the parser's 200 nested blocks.
export const MACRO_EXPRESSION_DEPTH = 256

// Distinct findings kept per project.
export const MACRO_MAX_FINDINGS = 1000

// Locations kept per project beyond each finding's first: a project may repeat all its findings in every module.
export const MACRO_MAX_REPEATED_LOCATIONS = 20_000

// Characters of attacker text a finding's name keeps.
export const MACRO_MAX_FINDING_TEXT = 255

// `String * n`.
const MAX_FIXED_STRING = 65_535

// ---------------------------------------------------------------------------------------------------------------
// Errors

export class MacroCompileFailure extends Error {
	readonly module: number
	readonly line: number
	readonly col: number

	constructor(module: number, message: string, at: Position) {
		super(message)
		this.name = "MacroCompileFailure"
		this.module = module
		this.line = at.line
		this.col = at.col
	}
}

// The depth of one walk over expressions (the finding walk, a procedure's compilation). Callers pair a successful
// enter with leave in a finally.
export class ExpressionBudget {
	private readonly project: ResolvedProject
	private readonly module: ResolvedModule
	private depth = 0

	constructor(project: ResolvedProject, module: ResolvedModule) {
		this.project = project
		this.module = module
	}

	enter(at: Position): void {
		if (this.depth >= MACRO_EXPRESSION_DEPTH) {
			this.project.fail(this.module, "Expression too complex", at)
		}

		this.depth++
	}

	leave(): void {
		this.depth--
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Symbols

export interface ConstSymbolState {
	status: "pending" | "busy" | "done" | "failed"
	value: MacroConstValue | undefined
}

export interface EnumState {
	readonly decl: EnumDeclaration
	readonly module: number
	status: "pending" | "busy" | "failed"
	// The members folded so far, from the first one on.
	readonly values: MacroConstValue[]
}

export interface ProcSym {
	readonly index: number
	readonly module: number
	readonly decl: ProcedureDeclaration
	readonly visibility: "public" | "private" | "friend"
	// Set once the signature is resolved; a call into an unresolved procedure binds its arguments as written.
	resolved: boolean
	params: MacroParam[]
	returnType: number
}

export interface ProcGroup {
	readonly key: string
	readonly name: string
	readonly module: number
	isPublic: boolean
	// The Sub or Function.
	callable: ProcSym | undefined
	get: ProcSym | undefined
	let: ProcSym | undefined
	set: ProcSym | undefined
}

export type ValueSymbol =
	| {
			readonly kind: "variable"
			readonly module: number
			readonly name: string
			readonly slot: number
			// A field of the instance (object modules) rather than module storage.
			readonly instance: boolean
			readonly isPublic: boolean
			readonly decl: VariableDeclarator
	  }
	| {
			readonly kind: "constant"
			readonly module: number
			readonly name: string
			readonly isPublic: boolean
			readonly decl: ConstantDeclarator | undefined
			readonly enumMember: { readonly state: EnumState; readonly index: number } | undefined
			readonly state: ConstSymbolState
			readonly at: Position
	  }
	| { readonly kind: "procedures"; readonly module: number; readonly group: ProcGroup }
	| { readonly kind: "module"; readonly module: number }

export type TypeSymbol =
	| { readonly kind: "udt"; readonly module: number; readonly udt: number; readonly isPublic: boolean }
	| { readonly kind: "enum"; readonly module: number; readonly state: EnumState; readonly isPublic: boolean }
	| { readonly kind: "class"; readonly module: number }

interface UdtState {
	readonly decl: TypeDeclaration
	readonly module: number
	status: "pending" | "busy" | "done" | "failed"
	members: MacroUdtMember[]
	cells: number
}

export interface ResolvedModule {
	readonly index: number
	readonly name: string
	readonly key: string
	readonly kind: MacroModuleKind
	// Class, document and form modules: module-level variables are per-instance fields and `Me` is valid.
	readonly instance: boolean
	readonly predeclared: boolean
	readonly attributes: readonly MacroAttribute[]
	ast: ModuleAst | undefined
	error: MacroCompileError | undefined
	explicit: boolean
	optionBase: 0 | 1
	compareText: boolean
	privateModule: boolean
	compatible: boolean
	vbaSupport: boolean
	// Default scalar type per initial letter a-z (DefInt A-Z and friends).
	readonly defTypes: MacroScalarType[]
	readonly values: Map<string, ValueSymbol>
	readonly types: Map<string, TypeSymbol>
	// Module items of the active #If branches, in source order.
	readonly items: ModuleItem[]
	readonly slots: MacroSlot[]
	// Declarators of `slots` that still need their type (resolved in the second pass).
	readonly pendingSlots: { readonly slot: number; readonly decl: VariableDeclarator; readonly kind: MacroSlotKind }[]
	readonly procedures: ProcSym[]
	readonly conditional: Map<string, MacroConstValue>
	readonly implements: number[]
}

// A procedure-local constant lookup for folding (Const declared in the procedure).
export type LocalConstLookup = (key: string) => MacroConstValue | "notConstant" | undefined

const SCALAR_TYPES: ReadonlyMap<string, MacroScalarType> = new Map<string, MacroScalarType>([
	["variant", "variant"],
	["boolean", "boolean"],
	["byte", "byte"],
	["integer", "integer"],
	["long", "long"],
	["longlong", "longlong"],
	["longptr", "longlong"],
	["single", "single"],
	["double", "double"],
	["currency", "currency"],
	["date", "date"],
	["string", "string"],
	["object", "object"]
])

const SUFFIX_TYPES: ReadonlyMap<TypeSuffix, MacroScalarType> = new Map<TypeSuffix, MacroScalarType>([
	["%", "integer"],
	["&", "long"],
	["^", "longlong"],
	["!", "single"],
	["#", "double"],
	["@", "currency"],
	["$", "string"]
])

const DEF_TYPE_SCALARS: ReadonlyMap<string, MacroScalarType> = new Map<string, MacroScalarType>([
	["defbool", "boolean"],
	["defbyte", "byte"],
	["defint", "integer"],
	["deflng", "long"],
	["deflnglng", "longlong"],
	["deflngptr", "longlong"],
	["defcur", "currency"],
	["defsng", "single"],
	["defdbl", "double"],
	["defdate", "date"],
	["defstr", "string"],
	["defobj", "object"],
	["defvar", "variant"]
])

// Constants fold without a locale, so a date as or from text is left to the run.
function refuseDateText(): never {
	throw new MacroScalarError(5, "Not supported in Filen: a date as text in a constant")
}

function refuseTextDate(): never {
	throw new MacroScalarError(5, "Not supported in Filen: a date from text in a constant")
}

const CONSTANT_CONTEXT_BINARY: MacroScalarContext = Object.freeze({
	compareText: false,
	dateText: refuseDateText,
	textDate: refuseTextDate
})
const CONSTANT_CONTEXT_TEXT: MacroScalarContext = Object.freeze({ compareText: true, dateText: refuseDateText, textDate: refuseTextDate })

// ---------------------------------------------------------------------------------------------------------------
// The project

export class ResolvedProject {
	readonly modules: ResolvedModule[] = []
	readonly procedures: ProcSym[] = []
	readonly constants: MacroConstValue[] = []
	readonly names: string[] = []
	readonly argNames: (readonly (string | undefined)[])[] = []
	readonly types: MacroTypeDesc[] = []
	readonly udts: MacroUdt[] = []
	readonly projectValues = new Map<string, ValueSymbol[]>()
	readonly projectTypes = new Map<string, TypeSymbol[]>()
	readonly findings: MacroFinding[] = []
	readonly options: MacroCompileOptions

	private readonly constIndex = new Map<string, number>()
	private readonly nameIndex = new Map<string, number>()
	private readonly typeIndex = new Map<string, number>()
	private readonly udtStates: UdtState[] = []
	private readonly findingIndex = new Map<string, { finding: MacroFinding; count: number; locations: MacroFindingLocation[] }>()
	private repeatedLocations = 0
	private readonly projectConditionals = new Map<string, MacroConstValue>()
	private depth = 0
	// Characters of folded text read or kept (chargeText).
	private textChars = 0
	// Every parse of a module counts, the ones of parseActiveLines too.
	private readonly parsedTokens: TokenBudget = { used: 0 }

	constructor(options: MacroCompileOptions) {
		this.options = options
		readProjectConstants(options.projectConstants, this.projectConditionals)
	}

	// -----------------------------------------------------------------------------------------------------------
	// Pools

	constant(value: MacroConstValue): number {
		const key = constantKey(value)
		const known = this.constIndex.get(key)

		if (known !== undefined) {
			return known
		}

		const index = this.constants.length

		this.constants.push(value)
		this.constIndex.set(key, index)

		return index
	}

	name(key: string): number {
		const known = this.nameIndex.get(key)

		if (known !== undefined) {
			return known
		}

		const index = this.names.length

		this.names.push(key)
		this.nameIndex.set(key, index)

		return index
	}

	argNameList(names: readonly (string | undefined)[]): number {
		this.argNames.push(names)

		return this.argNames.length - 1
	}

	type(desc: Omit<MacroTypeDesc, "cells">, at: Position, from: ResolvedModule): number {
		const known = this.typeIndex.get(typeKey(desc))

		return known ?? this.internType(desc, this.typeCells(desc, at, from))
	}

	// A scalar type, which always takes one cell.
	scalarType(base: MacroScalarType): number {
		const desc = plainType(base)

		return this.typeIndex.get(typeKey(desc)) ?? this.internType(desc, 1)
	}

	private internType(desc: Omit<MacroTypeDesc, "cells">, cells: number): number {
		const index = this.types.length

		this.types.push(
			Object.freeze({ ...desc, bounds: Object.freeze(desc.bounds.map(b => Object.freeze([b[0], b[1]] as const))), cells })
		)
		this.typeIndex.set(typeKey(desc), index)

		return index
	}

	// -----------------------------------------------------------------------------------------------------------
	// Failures and findings

	fail(module: ResolvedModule, message: string, at: Position): never {
		throw new MacroCompileFailure(module.index, message, at)
	}

	setError(module: ResolvedModule, failure: MacroCompileFailure): void {
		if (module.error === undefined) {
			module.error = { module: module.name, message: failure.message, line: failure.line, col: failure.col }
		}
	}

	// Runs fn for a declaration of owner reached from a reference in `from`; a failure inside it is owner's error,
	// and the reference fails too.
	private guard<T>(owner: ResolvedModule, from: ResolvedModule, at: Position, fn: () => T): T {
		if (owner === from) {
			return fn()
		}

		try {
			return fn()
		} catch (error) {
			if (error instanceof MacroCompileFailure) {
				const module = this.modules[error.module]

				if (module !== undefined) {
					this.setError(module, error)
				}

				this.fail(from, `Compile error in module ${owner.name}`, at)
			}

			throw error
		}
	}

	// Callers pair a successful enter with leave in a finally.
	private enter(module: ResolvedModule, at: Position): void {
		if (this.depth >= RESOLVE_DEPTH) {
			this.fail(module, "Expression too complex", at)
		}

		this.depth++
	}

	private leave(): void {
		this.depth--
	}

	// name is attacker text: kept to MACRO_MAX_FINDING_TEXT characters.
	addFinding(kind: MacroRefusalKind, fullName: string, module: ResolvedModule, at: Position): void {
		const name = findingText(fullName)
		const key = `${kind}\u0000${name.toLowerCase()}`
		const known = this.findingIndex.get(key)

		if (known !== undefined) {
			known.count++
			this.addLocation(known.locations, module, at)

			return
		}

		if (this.findingIndex.size >= MACRO_MAX_FINDINGS) {
			return
		}

		this.findingIndex.set(key, {
			finding: { kind, name, module: module.name, line: at.line, col: at.col, count: 1 },
			count: 1,
			locations: [Object.freeze({ module: module.index, line: at.line })]
		})
	}

	// Findings are collected module by module, so a module already listed is the last one.
	private addLocation(locations: MacroFindingLocation[], module: ResolvedModule, at: Position): void {
		if (this.repeatedLocations < MACRO_MAX_REPEATED_LOCATIONS && locations.at(-1)?.module !== module.index) {
			this.repeatedLocations++
			locations.push(Object.freeze({ module: module.index, line: at.line }))
		}
	}

	finishFindings(): void {
		for (const { finding, count, locations } of this.findingIndex.values()) {
			this.findings.push(Object.freeze({ ...finding, count, locations: Object.freeze(locations) }))
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Lookups

	// A value name as seen from module: the module's own symbols, then the project's public ones. undefined when
	// neither has it (a local, a host global or an undeclared name, which compile.ts decides).
	lookupValue(module: ResolvedModule, key: string, at: Position): ValueSymbol | undefined {
		const own = module.values.get(key)

		if (own !== undefined) {
			return own
		}

		const project = this.projectValues.get(key)

		if (project === undefined) {
			return undefined
		}

		if (project.length > 1) {
			this.fail(module, "Ambiguous name detected", at)
		}

		return project[0]
	}

	// The name before a dot. As lookupValue, but a standard module comes before the public names it shares its name
	// with, and a class module's name is a value only when the class is predeclared.
	lookupQualifier(module: ResolvedModule, key: string, at: Position): ValueSymbol | undefined {
		const project = module.values.has(key) ? undefined : this.projectValues.get(key)

		if (project !== undefined && project.length > 1) {
			const standard = project.filter(s => s.kind === "module" && this.modules[s.module]?.instance === false)

			if (standard.length === 1) {
				return standard[0]
			}

			const values = project.filter(s => s.kind !== "module" || this.modules[s.module]?.predeclared === true)

			if (standard.length === 0 && values.length === 1) {
				return values[0]
			}
		}

		return this.lookupValue(module, key, at)
	}

	// A public (or, from the same module, any) member of a module: `Module1.Foo`.
	lookupModuleMember(target: ResolvedModule, from: ResolvedModule, key: string): ValueSymbol | undefined {
		const symbol = target.values.get(key)

		if (symbol === undefined || symbol.kind === "module") {
			return undefined
		}

		if (target === from || isPublicSymbol(symbol)) {
			return symbol
		}

		return undefined
	}

	lookupType(module: ResolvedModule, key: string, at: Position): TypeSymbol | undefined {
		const dot = key.indexOf(".")

		if (dot > 0 && key.indexOf(".", dot + 1) < 0) {
			// `Module1.MyType`, `VBAProject.Class1`.
			const qualifier = key.slice(0, dot)
			const rest = key.slice(dot + 1)
			const owner = this.moduleByKey(qualifier)

			if (owner !== undefined) {
				const symbol = owner.types.get(rest)

				if (symbol !== undefined && (owner === module || symbol.kind === "class" || symbol.isPublic)) {
					return symbol
				}
			}

			return undefined
		}

		const own = module.types.get(key)

		if (own !== undefined) {
			return own
		}

		const project = this.projectTypes.get(key)

		if (project === undefined) {
			return undefined
		}

		if (project.length > 1) {
			this.fail(module, "Ambiguous name detected", at)
		}

		return project[0]
	}

	// Whether a type name is the project's (a Type, Enum or object module), without failing on an ambiguous one.
	isProjectType(module: ResolvedModule, key: string): boolean {
		try {
			return this.lookupType(module, key, { line: 1, col: 1 }) !== undefined
		} catch (error) {
			if (error instanceof MacroCompileFailure) {
				return true
			}

			throw error
		}
	}

	moduleByKey(key: string): ResolvedModule | undefined {
		const symbols = this.projectValues.get(key)

		if (symbols === undefined) {
			return undefined
		}

		for (const symbol of symbols) {
			if (symbol.kind === "module") {
				return this.modules[symbol.module]
			}
		}

		return undefined
	}

	isGlobal(key: string): boolean {
		return this.options.globals.has(key) || MACRO_REFUSED_GLOBALS.has(key) || this.refusedGlobal(key) !== undefined
	}

	refusedGlobal(key: string): MacroRefusedGlobal | undefined {
		return this.options.refusedGlobals?.get(key)
	}

	intrinsic(key: string): MacroConstValue | undefined {
		return this.options.intrinsics?.get(key)
	}

	// -----------------------------------------------------------------------------------------------------------
	// Constants

	// The value of a constant symbol, folding it on first use in its own module's context.
	constantValue(symbol: Extract<ValueSymbol, { kind: "constant" }>, from: ResolvedModule, at: Position): MacroConstValue {
		const owner = this.modules[symbol.module]

		if (owner === undefined) {
			return this.fail(from, "Constant expression required", at)
		}

		if (symbol.enumMember !== undefined) {
			return (
				this.enumValue(symbol.enumMember.state, symbol.enumMember.index, owner, from, at) ??
				this.fail(from, "Constant expression required", at)
			)
		}

		const state = symbol.state

		if (state.status === "done" && state.value !== undefined) {
			return state.value
		}

		if (state.status === "busy") {
			return this.fail(from, "Circular constant reference", at)
		}

		if (state.status === "failed" || symbol.decl === undefined) {
			return this.fail(from, owner === from ? "Constant expression required" : `Compile error in module ${owner.name}`, at)
		}

		const decl = symbol.decl

		return this.guard(owner, from, at, () => {
			state.status = "busy"

			try {
				const value = this.foldDeclaredConstant(decl, owner, undefined)

				state.value = value
				state.status = "done"

				return value
			} catch (error) {
				state.status = "failed"

				throw error
			}
		})
	}

	// A `Const` declarator's value converted to its `As` type or type character.
	foldDeclaredConstant(decl: ConstantDeclarator, module: ResolvedModule, local: LocalConstLookup | undefined): MacroConstValue {
		const value = this.fold(decl.value, module, local)
		let base: MacroScalarType = "variant"

		if (decl.asType !== undefined) {
			const scalar = SCALAR_TYPES.get(decl.asType.key)
			const symbol = scalar === undefined ? this.lookupType(module, decl.asType.key, decl.asType) : undefined

			if (scalar !== undefined) {
				base = scalar
			} else if (symbol?.kind === "enum") {
				base = "long"
			} else {
				this.fail(module, "Invalid type for a constant", decl.asType)
			}
		} else if (decl.suffix !== undefined) {
			base = SUFFIX_TYPES.get(decl.suffix) ?? "variant"
		}

		if (base === "object") {
			if (value.type !== "nothing") {
				this.fail(module, "Constant expression required", decl.value)
			}

			return value
		}

		return this.convert(value, base, module, decl.value)
	}

	private enumValue(
		state: EnumState,
		index: number,
		owner: ResolvedModule,
		from: ResolvedModule,
		at: Position
	): MacroConstValue | undefined {
		return this.guard(owner, from, at, () => this.foldEnum(state, owner, index + 1))[index]
	}

	// Folds the first `count` members. A member may refer to the ones above it, also through constants declared
	// elsewhere, so no member below the ones asked for is read.
	foldEnum(state: EnumState, module: ResolvedModule, count = state.decl.members.length): readonly MacroConstValue[] {
		const { members } = state.decl
		const { values } = state

		if (state.status === "failed") {
			return this.fail(module, "Constant expression required", state.decl)
		}

		if (values.length >= count) {
			return values
		}

		if (state.status === "busy") {
			return this.fail(module, "Circular constant reference", state.decl)
		}

		state.status = "busy"

		try {
			for (const member of members.slice(values.length, count)) {
				const previous = values.at(-1)
				let value = previous?.type === "number" ? previous.value + 1 : 0

				if (member.value !== undefined) {
					const folded = this.convert(this.fold(member.value, module, undefined), "long", module, member.value)

					value = folded.type === "number" ? folded.value : 0
				}

				if (value > 2_147_483_647 || value < -2_147_483_648) {
					this.fail(module, "Overflow", member)
				}

				values.push({ type: "number", value, numberType: "long" })
			}

			state.status = "pending"

			return values
		} catch (error) {
			state.status = "failed"

			throw error
		}
	}

	// Folds a constant expression (Const, enum values, array bounds, String * n, parameter defaults). local looks
	// up procedure-level constants first.
	fold(expr: Expr, module: ResolvedModule, local: LocalConstLookup | undefined): MacroConstValue {
		this.enter(module, expr)

		try {
			return this.foldInner(expr, module, local, false)
		} finally {
			this.leave()
		}
	}

	// `#If` and `#Const` expressions: names are conditional constants; an unknown one is Empty.
	foldConditional(expr: Expr, module: ResolvedModule): MacroConstValue {
		this.enter(module, expr)

		try {
			return this.foldInner(expr, module, undefined, true)
		} finally {
			this.leave()
		}
	}

	conditionalTruth(expr: Expr, module: ResolvedModule): boolean {
		const value = this.foldConditional(expr, module)

		this.chargeText(value, module, expr)

		switch (value.type) {
			case "boolean":
				return value.value
			case "number":
			case "date":
				return value.value !== 0
			case "string": {
				const number = parseNumericText(value.value)

				if (number === undefined) {
					return this.fail(module, "Type mismatch", expr)
				}

				return number !== 0
			}
			default:
				return false
		}
	}

	private foldInner(expr: Expr, module: ResolvedModule, local: LocalConstLookup | undefined, conditional: boolean): MacroConstValue {
		switch (expr.type) {
			case "number":
				return { type: "number", value: expr.value, numberType: expr.numberType }
			case "string":
				return { type: "string", value: expr.value }
			case "date":
				return { type: "date", value: expr.value }
			case "constant":
				switch (expr.value) {
					case "true":
						return { type: "boolean", value: true }
					case "false":
						return { type: "boolean", value: false }
					case "empty":
						return EMPTY_VALUE
					case "null":
						return NULL_VALUE
					default:
						return { type: "nothing" }
				}
			case "paren":
				return conditional ? this.foldConditional(expr.expr, module) : this.fold(expr.expr, module, local)
			case "ident":
				return conditional ? this.conditionalName(expr.key, module) : this.constantName(expr.key, module, local, expr)
			case "member":
				if (!conditional && expr.object?.type === "ident" && !expr.object.bracketed && local?.(expr.object.key) === undefined) {
					return this.qualifiedConstant(expr.object.key, expr.key, module, expr)
				}

				return this.fail(module, "Constant expression required", expr)
			case "unary":
				return this.foldUnary(
					expr.op,
					conditional ? this.foldConditional(expr.operand, module) : this.fold(expr.operand, module, local),
					module,
					expr
				)
			case "binary": {
				// A left-deep chain is folded along its left operands without recursion.
				const chain: BinaryExpr[] = []
				let left: Expr = expr

				while (left.type === "binary") {
					chain.push(left)
					left = left.left
				}

				let value = conditional ? this.foldConditional(left, module) : this.fold(left, module, local)

				for (let i = chain.length - 1; i >= 0; i--) {
					const binary = chain[i]!
					const right = conditional ? this.foldConditional(binary.right, module) : this.fold(binary.right, module, local)

					value = this.foldBinary(binary.op, value, right, module, binary)
				}

				return value
			}
			default:
				return this.fail(module, "Constant expression required", expr)
		}
	}

	private conditionalName(key: string, module: ResolvedModule): MacroConstValue {
		return module.conditional.get(key) ?? this.projectConditionals.get(key) ?? BUILTIN_CONDITIONALS.get(key) ?? EMPTY_VALUE
	}

	private constantName(key: string, module: ResolvedModule, local: LocalConstLookup | undefined, at: Position): MacroConstValue {
		const own = local?.(key)

		if (own === "notConstant") {
			return this.fail(module, "Constant expression required", at)
		}

		if (own !== undefined) {
			return own
		}

		const symbol = this.lookupValue(module, key, at)

		if (symbol !== undefined) {
			if (symbol.kind !== "constant") {
				return this.fail(module, "Constant expression required", at)
			}

			return this.constantValue(symbol, module, at)
		}

		return this.intrinsic(key) ?? this.fail(module, "Constant expression required", at)
	}

	// `MyEnum.Member`, `Module1.SomeConst`, `VBA.vbCrLf`.
	qualifiedConstant(objectKey: string, key: string, module: ResolvedModule, at: Position): MacroConstValue {
		const value = this.lookupQualifier(module, objectKey, at)

		if (value?.kind === "module") {
			const target = this.modules[value.module]
			const member = target === undefined ? undefined : this.lookupModuleMember(target, module, key)

			if (member?.kind === "constant") {
				return this.constantValue(member, module, at)
			}

			return this.fail(module, "Constant expression required", at)
		}

		if (value === undefined) {
			const type = this.lookupType(module, objectKey, at)

			if (type?.kind === "enum") {
				const owner = this.modules[type.module]
				const index = type.state.decl.members.findIndex(m => m.key === key)

				if (owner !== undefined && index >= 0) {
					const member = this.enumValue(type.state, index, owner, module, at)

					if (member !== undefined) {
						return member
					}
				}

				return this.fail(module, "Method or data member not found", at)
			}

			const intrinsic = type === undefined && objectKey === "vba" ? this.intrinsic(key) : undefined

			if (intrinsic !== undefined) {
				return intrinsic
			}
		}

		return this.fail(module, "Constant expression required", at)
	}

	private foldUnary(op: MacroUnaryOperator, value: MacroConstValue, module: ResolvedModule, at: Position): MacroConstValue {
		if (op !== "+") {
			this.chargeText(value, module, at)
		}

		return this.scalar(module, at, () => unaryOp(op, value))
	}

	private foldBinary(op: string, left: MacroConstValue, right: MacroConstValue, module: ResolvedModule, at: Position): MacroConstValue {
		// A join reads neither operand (each join is capped by joinText); any other operator reads its text operands.
		if (!joinsText(op, left, right)) {
			this.chargeText(left, module, at)
			this.chargeText(right, module, at)
		}

		return this.scalar(
			module,
			at,
			context => binaryOp(op, left, right, context) ?? this.fail(module, "Constant expression required", at)
		)
	}

	// Let-coercion of a folded constant to a declared type. The value is kept or parsed, so its text is charged.
	convert(value: MacroConstValue, base: MacroScalarType, module: ResolvedModule, at: Position): MacroConstValue {
		this.chargeText(value, module, at)

		return this.scalar(module, at, context => convertTo(value, base, context))
	}

	// Folded text that is read (compared, parsed) or kept (a declared or conditional constant, a default) counts
	// against one project-wide budget of MACRO_HEAP_LIMITS.stringChars, so doubling constants (`Const b = a & a`) or
	// repeated reads of a large constant stay bounded. Joining is not charged: engines join strings lazily, and a
	// left-deep chain of n pieces costs its final length, not the sum of its intermediate results. A charge past
	// the budget fails without being added, so the failing module leaves the remaining budget to the others.
	chargeText(value: MacroConstValue, module: ResolvedModule, at: Position): void {
		if (value.type !== "string") {
			return
		}

		const total = this.textChars + value.value.length

		if (total > MACRO_HEAP_LIMITS.stringChars) {
			this.fail(module, "Out of string space", at)
		}

		this.textChars = total
	}

	// A `#Const` value, kept for the rest of the module.
	conditionalConstant(expr: Expr, module: ResolvedModule): MacroConstValue {
		const value = this.foldConditional(expr, module)

		this.chargeText(value, module, expr)

		return value
	}

	// Runs an operation of coerce.ts on constants; its failure is a compile error at `at`.
	private scalar(module: ResolvedModule, at: Position, fn: (context: MacroScalarContext) => MacroConstValue): MacroConstValue {
		try {
			return fn(module.compareText ? CONSTANT_CONTEXT_TEXT : CONSTANT_CONTEXT_BINARY)
		} catch (error) {
			if (error instanceof MacroScalarError) {
				return this.fail(module, error.message, at)
			}

			throw error
		}
	}

	// A folded array bound or length as an integer.
	integerConstant(expr: Expr, module: ResolvedModule, local: LocalConstLookup | undefined): number {
		const value = this.convert(this.fold(expr, module, local), "long", module, expr)

		return value.type === "number" ? value.value : 0
	}

	// -----------------------------------------------------------------------------------------------------------
	// Types

	// The type of a declared name: its `As` clause, else its type character, else the module's DefType for its
	// initial letter. bounds: undefined for a scalar, empty for a dynamic array.
	declaredType(
		module: ResolvedModule,
		spec: {
			readonly asType: TypeRef | undefined
			readonly suffix: TypeSuffix | undefined
			readonly key: string
			readonly bounds: readonly ArrayBound[] | undefined
			readonly dynamicArray: boolean
			readonly isNew: boolean
		},
		at: Position,
		local: LocalConstLookup | undefined
	): number {
		let desc: Omit<MacroTypeDesc, "cells">

		if (spec.asType !== undefined) {
			desc = this.typeFromRef(module, spec.asType, local)
		} else if (spec.suffix !== undefined) {
			desc = plainType(SUFFIX_TYPES.get(spec.suffix) ?? "variant")
		} else {
			desc = plainType(defaultType(module, spec.key))
		}

		if (spec.isNew) {
			if (desc.base !== "class" && !(desc.base === "object" && desc.className !== undefined)) {
				this.fail(module, "Invalid use of New keyword", spec.asType ?? at)
			}

			desc = { ...desc, autoNew: true }
		}

		if (spec.bounds !== undefined && spec.bounds.length > 0) {
			if (spec.bounds.length > MACRO_HEAP_LIMITS.arrayDims) {
				this.fail(module, "Too many dimensions", at)
			}

			const bounds: [number, number][] = []

			for (const bound of spec.bounds) {
				const lower = bound.lower === undefined ? module.optionBase : this.integerConstant(bound.lower, module, local)
				const upper = this.integerConstant(bound.upper, module, local)

				if (upper < lower) {
					this.fail(module, "Range has no values", bound.upper)
				}

				bounds.push([lower, upper])
			}

			desc = { ...desc, array: "fixed", bounds }
		} else if (spec.bounds !== undefined || spec.dynamicArray) {
			desc = { ...desc, array: "dynamic" }
		}

		return this.type(desc, at, module)
	}

	private typeFromRef(module: ResolvedModule, ref: TypeRef, local: LocalConstLookup | undefined): Omit<MacroTypeDesc, "cells"> {
		const scalar = SCALAR_TYPES.get(ref.key)

		if (scalar !== undefined) {
			if (ref.stringLength !== undefined) {
				const length = this.integerConstant(ref.stringLength, module, local)

				if (length < 1 || length > MAX_FIXED_STRING) {
					this.fail(module, "Fixed-length string size out of range", ref)
				}

				return { ...plainType("string"), stringLength: length }
			}

			return plainType(scalar)
		}

		if (ref.key === "any" || ref.key === "decimal") {
			return this.fail(module, `Invalid use of ${ref.name}`, ref)
		}

		const symbol = this.lookupType(module, ref.key, ref)

		if (symbol === undefined) {
			// A host or library class (Range, Collection, Scripting.Dictionary): an object of that name.
			return { ...plainType("object"), className: ref.key }
		}

		switch (symbol.kind) {
			case "enum":
				return plainType("long")
			case "class":
				return { ...plainType("class"), module: symbol.module }
			default:
				return { ...plainType("udt"), udt: symbol.udt }
		}
	}

	// Cells of a value of this type (see MacroTypeDesc.cells), refusing more than an array may hold.
	private typeCells(desc: Omit<MacroTypeDesc, "cells">, at: Position, from: ResolvedModule): number {
		let cells = 1

		if (desc.base === "udt") {
			cells = this.udtCells(desc.udt, at, from)
		}

		if (desc.array === "fixed") {
			let count = 1

			for (const [lower, upper] of desc.bounds) {
				count *= upper - lower + 1

				if (count > MACRO_HEAP_LIMITS.arrayElements) {
					return this.fail(from, "Out of memory", at)
				}
			}

			cells *= count
		}

		if (cells > MACRO_HEAP_LIMITS.arrayElements) {
			return this.fail(from, "Out of memory", at)
		}

		return cells
	}

	private udtCells(index: number, at: Position, from: ResolvedModule): number {
		const state = this.udtStates[index]

		if (state === undefined) {
			return this.fail(from, "Type not defined", at)
		}

		const owner = this.modules[state.module]

		if (owner === undefined) {
			return this.fail(from, "Type not defined", at)
		}

		this.guard(owner, from, at, () => this.ensureUdt(index, owner, at))

		return state.cells
	}

	// Resolves a user-defined Type's members (once), refusing a Type that contains itself.
	ensureUdt(index: number, owner: ResolvedModule, at: Position): void {
		const state = this.udtStates[index]

		if (state === undefined) {
			this.fail(owner, "Type not defined", at)
		}

		if (state.status === "done") {
			return
		}

		if (state.status === "busy") {
			this.fail(owner, "Circular Type reference", state.decl)
		}

		if (state.status === "failed") {
			this.fail(owner, "Type has an error", at)
		}

		this.enter(owner, at)
		state.status = "busy"

		try {
			const members: MacroUdtMember[] = []
			const memberIndex = new Map<string, number>()
			let cells = 0

			for (const member of state.decl.members) {
				if (memberIndex.has(member.key)) {
					this.fail(owner, "Duplicate declaration in current scope", member)
				}

				const type = this.declaredType(
					owner,
					{ asType: member.asType, suffix: undefined, key: member.key, bounds: member.bounds, dynamicArray: false, isNew: false },
					member,
					undefined
				)

				memberIndex.set(member.key, members.length)
				members.push(Object.freeze({ name: member.name, key: member.key, type }))
				cells += this.types[type]?.cells ?? 1

				if (cells > MACRO_HEAP_LIMITS.arrayElements) {
					this.fail(owner, "Out of memory", member)
				}
			}

			if (members.length === 0) {
				this.fail(owner, "Type must have at least one member", state.decl)
			}

			state.members = members
			state.cells = cells
			state.status = "done"
			this.udts[index] = Object.freeze({
				name: state.decl.name,
				key: state.decl.key,
				module: state.module,
				members: Object.freeze(members),
				index: memberIndex
			})
		} catch (error) {
			state.status = "failed"

			throw error
		} finally {
			this.leave()
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Building

	addModule(input: MacroModuleInput): ResolvedModule {
		const index = this.modules.length
		const instance = input.kind !== "standard"
		const predeclared =
			input.kind === "document" ||
			input.kind === "form" ||
			input.attributes.some(
				a => a.member === undefined && a.name.toLowerCase() === "vb_predeclaredid" && a.value.toLowerCase() === "true"
			)
		const parsed = input.source === undefined ? undefined : parseModule(input.source, input.name, this.parsedTokens)
		const module: ResolvedModule = {
			index,
			name: input.name,
			key: input.name.toLowerCase(),
			kind: input.kind,
			instance,
			predeclared,
			attributes: input.attributes,
			ast: parsed?.ok === true ? parsed.module : undefined,
			error:
				parsed === undefined
					? { module: input.name, message: "The module cannot be read", line: 1, col: 1 }
					: parsed.ok
						? undefined
						: { ...parsed.error },
			explicit: false,
			optionBase: 0,
			compareText: false,
			privateModule: false,
			compatible: false,
			vbaSupport: false,
			defTypes: Array.from({ length: 26 }, (): MacroScalarType => "variant"),
			values: new Map(),
			types: new Map(),
			items: [],
			slots: [],
			pendingSlots: [],
			procedures: [],
			conditional: new Map(),
			implements: []
		}

		this.modules.push(module)

		if (input.source !== undefined && parsed?.ok === false && input.source.length <= MACRO_PROJECT_LIMITS.sourcePerModule) {
			this.parseActiveLines(module, input.source)
		}

		return module
	}

	// The parser keeps every #If branch, so each must hold whole items or statements. In VBA a branch may hold any lines
	// (a procedure header, a Type member, a Case): the directives are resolved first, and the grammar sees only the lines
	// that remain. A module that does not parse with its directives is read that way, its other lines blanked. A Declare
	// in one of those is kept as an item, to be refused and listed.
	private parseActiveLines(module: ResolvedModule, source: string): void {
		const runs = sourceRuns(source)

		if (!runs.some(run => run.directive)) {
			return
		}

		module.error = undefined
		attempt(this, module, () => {
			// The directives alone, with a declaration standing for the lines between two of them.
			const skeleton = this.parseSource(
				module,
				keepRuns(source, runs, "Dim a", run => run.directive)
			)
			const items: ModuleItem[] = []

			this.flatten(module, skeleton.items, items)

			const textLines = new Set(runs.filter(run => !run.directive).map(run => run.line))
			const stray = items.find(item => !textLines.has(item.line))

			if (stray !== undefined) {
				this.fail(module, "Expected end of statement", stray)
			}

			const active = new Set(items.map(item => item.line))
			const isActive = (run: SourceRun): boolean => !run.directive && active.has(run.line)
			const ast = this.parseSource(module, keepRuns(source, runs, "", isActive))
			const declares = runs.filter(run => !isActive(run)).flatMap(run => skippedDeclares(source, run, module.name, this.parsedTokens))

			// A Declare past the budget was not read.
			if (this.parsedTokens.used > MACRO_PARSE_LIMITS.tokensPerProject) {
				this.fail(module, "Module too large", { line: 1, col: 1 })
			}

			module.ast = { name: ast.name, items: declares.concat(ast.items) }
		})
	}

	private parseSource(module: ResolvedModule, source: string): ModuleAst {
		const parsed = parseModule(source, module.name, this.parsedTokens)

		return parsed.ok ? parsed.module : this.fail(module, parsed.error.message, parsed.error)
	}

	// First pass over one module: conditional compilation, options, DefType and the registration of every module
	// level name. Types of variables and procedure signatures wait for the second pass, when every module's names
	// are known.
	declare(module: ResolvedModule): void {
		const ast = module.ast

		if (ast === undefined) {
			return
		}

		this.flatten(module, ast.items, module.items)

		let seenProcedure = false

		for (const item of module.items) {
			switch (item.type) {
				case "option":
					if (seenProcedure) {
						this.fail(module, "Option must come before any procedure", item)
					}

					this.applyOption(module, item.option, item.value, item)
					break
				case "defType": {
					if (seenProcedure) {
						this.fail(module, "Invalid inside procedure", item)
					}

					const scalar = DEF_TYPE_SCALARS.get(item.keyword)

					if (scalar === undefined) {
						this.fail(module, "Not supported in Filen: Decimal", item)
					}

					for (const range of item.ranges) {
						const from = range.from.charCodeAt(0) - 0x61
						const to = range.to.charCodeAt(0) - 0x61

						for (let letter = Math.min(from, to); letter <= Math.max(from, to); letter++) {
							module.defTypes[letter] = scalar
						}
					}

					break
				}
				case "variables":
					for (const variable of item.variables) {
						this.registerVariable(module, variable, item.scope)
					}

					break
				case "constants":
					for (const constant of item.constants) {
						const isPublic = item.scope === "public" || item.scope === "global"

						if (isPublic && module.instance) {
							this.fail(module, "Constants are not allowed as Public members of object modules", constant)
						}

						this.registerValue(module, constant.key, constant, {
							kind: "constant",
							module: module.index,
							name: constant.name,
							isPublic,
							decl: constant,
							enumMember: undefined,
							state: { status: "pending", value: undefined },
							at: constant
						})
					}

					break
				case "procedure":
					seenProcedure = true
					this.registerProcedure(module, item)
					break
				case "typeDecl": {
					const isPublic = module.instance ? false : item.visibility !== "private"

					if (module.instance && (item.visibility === "public" || item.visibility === "global")) {
						this.fail(module, "Public user-defined types are not allowed in object modules", item)
					}

					this.registerType(module, item.key, item, {
						kind: "udt",
						module: module.index,
						udt: this.udtStates.length,
						isPublic
					})
					this.udtStates.push({ decl: item, module: module.index, status: "pending", members: [], cells: 1 })
					this.udts.push(Object.freeze({ name: item.name, key: item.key, module: module.index, members: [], index: new Map() }))
					break
				}
				case "enumDecl": {
					const isPublic = item.visibility !== "private"
					const state: EnumState = { decl: item, module: module.index, status: "pending", values: [] }

					this.registerType(module, item.key, item, { kind: "enum", module: module.index, state, isPublic })
					item.members.forEach((member, index) => {
						this.registerValue(module, member.key, member, {
							kind: "constant",
							module: module.index,
							name: member.name,
							isPublic,
							decl: undefined,
							enumMember: { state, index },
							state: { status: "pending", value: undefined },
							at: member
						})
					})
					break
				}
				case "declare":
					// The Win32 API is never reachable, whatever branch or visibility.
					return this.fail(module, `Declare statements are not supported in Filen (${item.name})`, item)
				case "implements":
				case "event":
				case "conditionalConstant":
				case "conditional":
					break
			}
		}
	}

	// Collects the active items of #If blocks into out, applying #Const in order. A Declare in an inactive branch
	// is still refused.
	private flatten(module: ResolvedModule, items: readonly ModuleItem[], out: ModuleItem[]): void {
		for (const item of items) {
			if (item.type === "conditionalConstant") {
				module.conditional.set(item.key, this.conditionalConstant(item.value, module))
			} else if (item.type === "conditional") {
				this.refuseInactiveDeclares(module, item)

				const branch = this.activeBranch(module, item)

				if (branch !== undefined) {
					this.flatten(module, branch, out)
				}
			} else {
				out.push(item)
			}
		}
	}

	activeBranch<T>(module: ResolvedModule, block: ConditionalBlock<T>): readonly T[] | undefined {
		for (const branch of block.branches) {
			if (branch.cond === undefined || this.conditionalTruth(branch.cond, module)) {
				return branch.body
			}
		}

		return undefined
	}

	private refuseInactiveDeclares(module: ResolvedModule, block: ConditionalBlock<ModuleItem>): void {
		for (const branch of block.branches) {
			for (const item of branch.body) {
				if (item.type === "declare") {
					this.fail(module, `Declare statements are not supported in Filen (${item.name})`, item)
				}

				if (item.type === "conditional") {
					this.refuseInactiveDeclares(module, item)
				}
			}
		}
	}

	private applyOption(module: ResolvedModule, option: string, value: string | undefined, at: Position): void {
		const basic = this.options.language === "basic"

		switch (option) {
			case "explicit":
				if (value !== undefined && value !== "on") {
					this.fail(module, "Invalid option", at)
				}

				module.explicit = true

				return
			case "base":
				if (value !== "0" && value !== "1") {
					this.fail(module, "Option Base must be 0 or 1", at)
				}

				module.optionBase = value === "1" ? 1 : 0

				return
			case "compare":
				if (value !== "binary" && value !== "text") {
					this.fail(module, "Option Compare must be Binary or Text", at)
				}

				module.compareText = value === "text"

				return
			case "private":
				if (value !== "module") {
					this.fail(module, "Invalid option", at)
				}

				module.privateModule = true

				return
			case "compatible":
				if (!basic || value !== undefined) {
					this.fail(module, "Invalid option", at)
				}

				module.compatible = true

				return
			case "vbasupport":
				if (!basic || (value !== "0" && value !== "1")) {
					this.fail(module, "Invalid option", at)
				}

				module.vbaSupport = value === "1"

				return
			case "classmodule":
				if (!basic || value !== undefined) {
					this.fail(module, "Invalid option", at)
				}

				return
			default:
				this.fail(module, "Invalid option", at)
		}
	}

	private registerValue(module: ResolvedModule, key: string, at: Position, symbol: ValueSymbol): void {
		if (module.values.has(key)) {
			this.fail(module, "Ambiguous name detected", at)
		}

		module.values.set(key, symbol)
	}

	private registerType(module: ResolvedModule, key: string, at: Position, symbol: TypeSymbol): void {
		if (module.types.has(key)) {
			this.fail(module, "Ambiguous name detected", at)
		}

		module.types.set(key, symbol)
	}

	private registerVariable(module: ResolvedModule, variable: VariableDeclarator, scope: string): void {
		const isPublic = scope === "public" || scope === "global" || scope === "friend"

		if (scope === "static") {
			this.fail(module, "Invalid outside procedure", variable)
		}

		if (variable.withEvents && !module.instance) {
			this.fail(module, "Only valid in object module", variable)
		}

		const slot = module.slots.length

		module.slots.push({ name: variable.name, key: variable.key, kind: "variable", type: this.scalarType("variant"), byRef: false })
		module.pendingSlots.push({ slot, decl: variable, kind: "variable" })
		this.registerValue(module, variable.key, variable, {
			kind: "variable",
			module: module.index,
			name: variable.name,
			slot,
			instance: module.instance,
			isPublic,
			decl: variable
		})
	}

	private registerProcedure(module: ResolvedModule, decl: ProcedureDeclaration): void {
		const visibility = decl.visibility === "private" ? "private" : decl.visibility === "friend" ? "friend" : "public"

		if (decl.visibility === "friend" && !module.instance) {
			this.fail(module, "Only valid in object module", decl)
		}

		const proc: ProcSym = {
			index: this.procedures.length,
			module: module.index,
			decl,
			visibility,
			resolved: false,
			params: [],
			returnType: this.scalarType("variant")
		}
		const existing = module.values.get(decl.key)
		let group: ProcGroup

		if (existing === undefined) {
			group = {
				key: decl.key,
				name: decl.name,
				module: module.index,
				isPublic: false,
				callable: undefined,
				get: undefined,
				let: undefined,
				set: undefined
			}
			module.values.set(decl.key, { kind: "procedures", module: module.index, group })
		} else if (existing.kind === "procedures") {
			group = existing.group
		} else {
			return this.fail(module, "Ambiguous name detected", decl)
		}

		const anyProperty = group.get !== undefined || group.let !== undefined || group.set !== undefined
		let taken: boolean

		switch (decl.kind) {
			case "propertyGet":
				taken = group.get !== undefined || group.callable !== undefined
				group.get = proc
				break
			case "propertyLet":
				taken = group.let !== undefined || group.callable !== undefined
				group.let = proc
				break
			case "propertySet":
				taken = group.set !== undefined || group.callable !== undefined
				group.set = proc
				break
			default:
				taken = group.callable !== undefined || anyProperty
				group.callable = proc
		}

		if (taken) {
			this.fail(module, "Ambiguous name detected", decl)
		}

		group.isPublic = group.isPublic || visibility !== "private"
		this.procedures.push(proc)
		module.procedures.push(proc)
	}

	// The project's public namespace: module names, public items of standard modules and public enums of any
	// module. A name defined twice is ambiguous where it is used unqualified.
	buildProjectNamespace(): void {
		const addValue = (key: string, symbol: ValueSymbol): void => {
			const list = this.projectValues.get(key)

			if (list === undefined) {
				this.projectValues.set(key, [symbol])
			} else {
				list.push(symbol)
			}
		}
		const addType = (key: string, symbol: TypeSymbol): void => {
			const list = this.projectTypes.get(key)

			if (list === undefined) {
				this.projectTypes.set(key, [symbol])
			} else {
				list.push(symbol)
			}
		}

		for (const module of this.modules) {
			addValue(module.key, { kind: "module", module: module.index })

			if (module.instance) {
				addType(module.key, { kind: "class", module: module.index })

				if (!module.types.has(module.key)) {
					module.types.set(module.key, { kind: "class", module: module.index })
				}
			}

			for (const [key, symbol] of module.values) {
				const enumMember = symbol.kind === "constant" && symbol.enumMember !== undefined

				if ((!module.instance || enumMember) && isPublicSymbol(symbol)) {
					addValue(key, symbol)
				}
			}

			for (const [key, symbol] of module.types) {
				if (symbol.kind !== "class" && symbol.isPublic) {
					addType(key, symbol)
				}
			}
		}
	}

	// Second pass: variable types, Types, procedure signatures, constants, Implements and WithEvents.
	define(module: ResolvedModule): void {
		for (const symbol of module.types.values()) {
			if (symbol.kind === "udt" && symbol.module === module.index) {
				this.ensureUdt(symbol.udt, module, this.udtStates[symbol.udt]?.decl ?? { line: 1, col: 1 })
			}
		}

		for (const pending of module.pendingSlots) {
			const decl = pending.decl
			const type = this.declaredType(
				module,
				{ asType: decl.asType, suffix: decl.suffix, key: decl.key, bounds: decl.bounds, dynamicArray: false, isNew: decl.isNew },
				decl,
				undefined
			)
			const desc = this.types[type]

			if (decl.withEvents && desc?.base !== "class") {
				// No event sinks on host objects.
				this.fail(module, "WithEvents of host objects is not supported in Filen", decl)
			}

			const symbol = module.values.get(decl.key)
			const publicField = module.instance && symbol?.kind === "variable" && symbol.isPublic

			if (publicField && desc !== undefined && (desc.array === "fixed" || desc.stringLength > 0 || desc.base === "udt")) {
				this.fail(
					module,
					"Fixed-length strings, arrays and user-defined types are not allowed as Public members of object modules",
					decl
				)
			}

			const slot = module.slots[pending.slot]

			if (slot !== undefined) {
				module.slots[pending.slot] = { ...slot, type }
			}
		}

		module.pendingSlots.length = 0

		for (const symbol of module.values.values()) {
			if (symbol.kind === "constant" && symbol.module === module.index) {
				if (symbol.enumMember !== undefined) {
					this.foldEnum(symbol.enumMember.state, module)
				} else {
					this.constantValue(symbol, module, symbol.at)
				}
			}
		}

		for (const proc of module.procedures) {
			this.defineSignature(module, proc)
		}

		for (const item of module.items) {
			if (item.type !== "implements") {
				continue
			}

			const symbol = this.lookupType(module, item.typeName.key, item.typeName)

			if (symbol?.kind !== "class" || !module.instance) {
				// No external type libraries.
				this.fail(module, "Implements of external type libraries is not supported in Filen", item)
			}

			module.implements.push(symbol.module)
		}
	}

	private defineSignature(module: ResolvedModule, proc: ProcSym): void {
		const decl = proc.decl
		const params: MacroParam[] = []
		let optionalSeen = false

		decl.params.forEach((param, i) => {
			const last = i === decl.params.length - 1

			if (param.paramArray) {
				if (!last || param.optional || param.passing === "byVal") {
					this.fail(module, "ParamArray must be the last parameter, ByRef and not Optional", param)
				}

				if (optionalSeen) {
					this.fail(module, "ParamArray cannot be used with Optional parameters", param)
				}
			} else if (param.optional) {
				optionalSeen = true
			} else if (optionalSeen && !(last && (decl.kind === "propertyLet" || decl.kind === "propertySet"))) {
				// The value of a Property Let or Set follows the index parameters, Optional ones included.
				this.fail(module, "Expected Optional", param)
			}

			if (params.some(p => p.key === param.key)) {
				this.fail(module, "Duplicate declaration in current scope", param)
			}

			const type = this.declaredType(
				module,
				{
					asType: param.asType,
					suffix: param.suffix,
					key: param.key,
					bounds: undefined,
					dynamicArray: param.array || param.paramArray,
					isNew: false
				},
				param,
				undefined
			)
			let defaultValue = -1

			if (param.defaultValue !== undefined) {
				if (!param.optional) {
					this.fail(module, "Expected Optional", param)
				}

				const desc = this.types[type]
				const base =
					desc !== undefined && desc.array === "none" && desc.base !== "udt" && desc.base !== "class" ? desc.base : "variant"
				const folded = this.fold(param.defaultValue, module, undefined)

				if (base === "object") {
					this.chargeText(folded, module, param.defaultValue)
				}

				defaultValue = this.constant(base === "object" ? folded : this.convert(folded, base, module, param.defaultValue))
			}

			params.push(
				Object.freeze({
					name: param.name,
					key: param.key,
					byRef: param.passing !== "byVal",
					optional: param.optional,
					paramArray: param.paramArray,
					type,
					defaultValue
				})
			)
		})

		if (decl.kind === "propertyLet" || decl.kind === "propertySet") {
			const last = params[params.length - 1]

			if (last === undefined || last.optional || last.paramArray) {
				this.fail(module, "Property Let and Set need a final value parameter that is neither Optional nor ParamArray", decl)
			}
		}

		let returnType = this.scalarType("variant")

		if (decl.kind === "function" || decl.kind === "propertyGet") {
			returnType = this.declaredType(
				module,
				{
					asType: decl.returnType,
					suffix: decl.suffix,
					key: decl.key,
					bounds: undefined,
					dynamicArray: decl.returnType?.array ?? false,
					isNew: false
				},
				decl,
				undefined
			)
		}

		proc.params = params
		proc.returnType = returnType
		proc.resolved = true
	}

	// -----------------------------------------------------------------------------------------------------------
	// Findings (what the code tries to do, shown before enabling)

	collectFindings(module: ResolvedModule): void {
		const ast = module.ast

		if (ast === undefined) {
			return
		}

		const walker = new FindingWalker(this, module)

		walker.items(ast.items)
	}
}

class FindingWalker {
	private readonly project: ResolvedProject
	private readonly module: ResolvedModule
	private readonly budget: ExpressionBudget
	// The procedure's local names declared so far, in order: like the compiler, a name is local from its declaration on.
	private readonly locals = new Set<string>()
	private readonly declared: string[] = []
	// Each enclosing With object, for the members a `.Name` inside it calls.
	private readonly withObjects: Expr[] = []

	constructor(project: ResolvedProject, module: ResolvedModule) {
		this.project = project
		this.module = module
		this.budget = new ExpressionBudget(project, module)
	}

	items(items: readonly ModuleItem[]): void {
		for (const item of items) {
			switch (item.type) {
				case "declare":
					this.project.addFinding("declare", `${item.lib}!${item.alias ?? item.name}`, this.module, item)
					break
				case "procedure":
					for (const param of item.params) {
						this.bind(param.key)
					}

					for (const param of item.params) {
						if (param.defaultValue !== undefined) {
							this.expr(param.defaultValue)
						}
					}

					this.statements(item.body)
					this.unbind(0)
					break
				case "variables":
					this.declarators(item.variables)
					break
				case "conditional":
					for (const branch of item.branches) {
						this.items(branch.body)
					}

					break
				default:
					break
			}
		}
	}

	private bind(key: string): void {
		if (!this.locals.has(key)) {
			this.locals.add(key)
			this.declared.push(key)
		}
	}

	// Forgets the names declared since `declared` had this length.
	private unbind(length: number): void {
		for (const key of this.declared.splice(length)) {
			this.locals.delete(key)
		}
	}

	private declarators(variables: readonly VariableDeclarator[]): void {
		for (const variable of variables) {
			if (variable.isNew && variable.asType !== undefined) {
				this.newObject(variable.asType)
			}
		}
	}

	private statements(statements: readonly Statement[]): void {
		for (const statement of statements) {
			this.statement(statement)
		}
	}

	private statement(s: Statement): void {
		switch (s.type) {
			case "assign":
			case "lset":
			case "rset":
				this.expr(s.target)
				this.expr(s.value)
				break
			case "midAssign":
				this.expr(s.target)
				this.expr(s.start)
				this.optional(s.length)
				this.expr(s.value)
				break
			case "call":
				this.call(s.callee, s.args)
				break
			case "debugPrint":
				for (const item of s.items) {
					this.optional(item.expr)
				}

				break
			case "if":
				for (const branch of s.branches) {
					this.expr(branch.cond)
					this.statements(branch.body)
				}

				this.statements(s.elseBody ?? [])
				break
			case "select":
				this.expr(s.subject)

				for (const clause of s.cases) {
					for (const test of clause.tests) {
						if (test.kind === "range") {
							this.expr(test.from)
							this.expr(test.to)
						} else {
							this.expr(test.value)
						}
					}

					this.statements(clause.body)
				}

				this.statements(s.elseBody ?? [])
				break
			case "for":
				this.expr(s.from)
				this.expr(s.to)
				this.optional(s.step)
				this.statements(s.body)
				break
			case "forEach":
				this.expr(s.collection)
				this.statements(s.body)
				break
			case "do":
				if (s.condition !== undefined) {
					this.expr(s.condition.expr)
				}

				this.statements(s.body)
				break
			case "while":
				this.expr(s.cond)
				this.statements(s.body)
				break
			case "with":
				this.expr(s.object)
				this.withObjects.push(s.object)
				this.statements(s.body)
				this.withObjects.pop()
				break
			case "redim":
				for (const target of s.targets) {
					this.expr(target.target)

					for (const bound of target.bounds) {
						this.optional(bound.lower)
						this.expr(bound.upper)
					}
				}

				break
			case "refused":
				this.project.addFinding("files", s.statement, this.module, s)
				break
			case "variables":
				this.declarators(s.variables)

				for (const variable of s.variables) {
					this.bind(variable.key)
				}

				break
			case "constants":
				for (const constant of s.constants) {
					this.bind(constant.key)
				}

				break
			case "conditional":
				// Every branch is walked, active or not, so a declaration in one hides no global outside it.
				for (const branch of s.branches) {
					const outer = this.declared.length

					this.statements(branch.body)
					this.unbind(outer)
				}

				break
			default:
				break
		}
	}

	private optional(expr: Expr | undefined): void {
		if (expr !== undefined) {
			this.expr(expr)
		}
	}

	private call(callee: Expr, args: readonly Argument[]): void {
		if (callee.type === "ident") {
			this.name(callee, args)
		} else if (callee.type === "member") {
			this.member(callee, args)
		} else {
			this.expr(callee)
		}

		for (const arg of args) {
			this.optional(arg.value)
		}
	}

	private expr(e: Expr): void {
		this.budget.enter(e)

		try {
			this.exprInner(e)
		} finally {
			this.budget.leave()
		}
	}

	private exprInner(e: Expr): void {
		switch (e.type) {
			case "ident":
				this.name(e, [])
				break
			case "member":
				this.member(e, [])
				break
			case "bang":
				this.optional(e.object)
				break
			case "index":
				this.call(e.target, e.args)
				break
			case "paren":
				this.expr(e.expr)
				break
			case "unary":
				this.expr(e.operand)
				break
			case "binary": {
				// A left-deep chain is walked along its left operands without recursion, in source order.
				const rights: Expr[] = []
				let left: Expr = e

				while (left.type === "binary") {
					rights.push(left.right)
					left = left.left
				}

				this.expr(left)

				for (let i = rights.length - 1; i >= 0; i--) {
					this.expr(rights[i]!)
				}

				break
			}
			case "typeOf":
				this.expr(e.expr)
				break
			case "new":
				this.newObject(e.typeName)
				break
			case "addressOf":
				this.project.addFinding("declare", `AddressOf ${e.name.name}`, this.module, e)
				break
			case "fileNumber":
				this.expr(e.expr)
				break
			default:
				break
		}
	}

	// Whether a name is the project's (a local, the module's or a public one) rather than a global.
	private own(key: string): boolean {
		return this.locals.has(key) || this.module.values.has(key) || this.project.projectValues.has(key)
	}

	// A name in call or value position. Bracketed names bind like any other (`[Shell]` is Shell); one that names
	// nothing is Excel's Evaluate shortcut (`[A1]`), whose text is a formula.
	private name(id: Identifier, args: readonly Argument[]): void {
		if (this.own(id.key)) {
			return
		}

		if (id.bracketed && !this.project.isGlobal(id.key)) {
			this.formula("Evaluate", id.name, id)

			return
		}

		this.global(id.key, id.name, id, args)
	}

	// A global by name: refused globals, CreateObject of anything but the allow-list, Evaluate and Run of what
	// they refuse.
	private global(key: string, name: string, at: Position, args: readonly Argument[]): void {
		const kind = MACRO_REFUSED_GLOBALS.get(key)

		if (kind !== undefined) {
			this.project.addFinding(kind, name, this.module, at)

			return
		}

		const refused = this.project.refusedGlobal(key)

		if (refused !== undefined) {
			this.project.addFinding(refused.kind, refused.display, this.module, at)

			return
		}

		switch (key) {
			case "createobject": {
				const first = argumentAt(args, 0, "class")

				if (first?.type !== "string") {
					this.project.addFinding("com", name, this.module, at)
				} else if (!MACRO_CREATABLE_CLASSES.has(first.value.toLowerCase())) {
					this.project.addFinding("com", first.value, this.module, at)
				}

				break
			}
			case "evaluate":
				this.evaluate(name, argumentAt(args, 0, "name"), at)
				break
			case "run":
				this.run(name, argumentAt(args, 0, "macro"), at)
				break
			case "callbyname":
				this.callByName(name, args, at)
				break
			default:
				break
		}
	}

	// `CallByName object, "Member", kind, args…` dispatches through the member tables, so a literal member
	// name is listed as that member would be.
	private callByName(name: string, args: readonly Argument[], at: Position): void {
		const member = argumentAt(args, 1, "procname")

		if (member?.type !== "string") {
			return
		}

		const key = member.value.toLowerCase()
		const label = `${name} ${member.value}`
		const kind = MACRO_REFUSED_MEMBERS.get(key)

		if (kind !== undefined) {
			this.project.addFinding(kind, label, this.module, at)
		}

		const object = argumentAt(args, 0, "object")
		const owner = object === undefined ? undefined : namedObject(object)
		const collection = owner === undefined ? undefined : MACRO_REFUSED_COLLECTION_MEMBERS.get(owner.key)?.get(key)

		if (owner !== undefined && collection !== undefined) {
			this.project.addFinding(collection, `${name} ${owner.name}.${member.value}`, this.module, at)
		}

		// Args is a ParamArray, which is never passed by name.
		const first = args[3]?.key === undefined ? args[3]?.value : undefined

		if (key === "evaluate") {
			this.evaluate(label, first, at)
		} else if (key === "run" && owner?.key === "application") {
			this.run(label, first, at)
		}
	}

	private member(e: MemberExpr, args: readonly Argument[]): void {
		if (this.libraryQualified(e.object)) {
			// `VBA.Shell`, `Interaction.Environ`: the global itself.
			this.global(e.key, e.name, e, args)

			return
		}

		const kind = MACRO_REFUSED_MEMBERS.get(e.key)

		if (kind !== undefined) {
			this.project.addFinding(kind, e.name, this.module, e)
		}

		const object = e.object ?? this.withObjects[this.withObjects.length - 1]
		const owner = object === undefined ? undefined : namedObject(object)
		const collection = owner === undefined ? undefined : MACRO_REFUSED_COLLECTION_MEMBERS.get(owner.key)?.get(e.key)

		if (owner !== undefined && collection !== undefined) {
			this.project.addFinding(collection, `${owner.name}.${e.name}`, this.module, e)
		}

		if (e.key === "evaluate") {
			this.evaluate(e.name, argumentAt(args, 0, "name"), e)
		} else if (e.key === "run" && owner?.key === "application") {
			this.run(e.name, argumentAt(args, 0, "macro"), e)
		}

		this.optional(e.object)
	}

	// Whether object is a module of the VBA library (`VBA`, `Interaction`, `VBA.Interaction`) the project does not
	// shadow, so a member of it is the global of that name.
	private libraryQualified(object: Expr | undefined): boolean {
		if (object?.type === "ident") {
			return VBA_LIBRARY_MODULES.has(object.key) && !this.own(object.key)
		}

		return (
			object?.type === "member" &&
			VBA_LIBRARY_MODULES.has(object.key) &&
			object.object?.type === "ident" &&
			object.object.key === "vba" &&
			!this.own("vba")
		)
	}

	// `Evaluate(text)`: the refused functions and references a literal formula holds; a formula built at run time is
	// listed as such.
	private evaluate(name: string, text: Expr | undefined, at: Position): void {
		if (text === undefined) {
			return
		}

		if (text.type === "string") {
			this.formula(name, text.value, at)
		} else {
			this.project.addFinding("links", name, this.module, at)
		}
	}

	private formula(name: string, text: string, at: Position): void {
		formulaRefusals(text, (kind, refused) => this.project.addFinding(kind, `${name} ${refused}`, this.module, at))
	}

	// `Application.Run "other.xlsm!Macro"`: a macro of another document, or one named at run time.
	private run(name: string, macro: Expr | undefined, at: Position): void {
		if (macro === undefined) {
			return
		}

		if (macro.type !== "string") {
			this.project.addFinding("documents", name, this.module, at)
		} else if (macro.value.includes("!") || macro.value.includes("[")) {
			this.project.addFinding("documents", `${name} ${macro.value}`, this.module, at)
		}
	}

	private newObject(type: TypeRef): void {
		if (SCALAR_TYPES.has(type.key) || MACRO_CREATABLE_CLASSES.has(type.key)) {
			return
		}

		// Bound exactly as the compiler binds it (lookupType): `New MSXML2.XMLHTTP60` stays a COM class even when a
		// class module is named XMLHTTP60.
		if (this.project.isProjectType(this.module, type.key)) {
			return
		}

		this.project.addFinding("com", type.name, this.module, type)
	}
}

// The argument for the parameter at index, named key: positional (positional arguments come before named ones)
// or passed by name (`ProcName:="SaveAs"`).
function argumentAt(args: readonly Argument[], index: number, key: string): Expr | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!

		if (arg.key === undefined ? i === index : arg.key === key) {
			return arg.value
		}
	}

	return undefined
}

// Whether `op` joins its operands as text, without reading them: `&`, and `+` of text and text or Empty.
function joinsText(op: string, left: MacroConstValue, right: MacroConstValue): boolean {
	if (op === "&") {
		return true
	}

	return (
		op === "+" &&
		(left.type === "string" || right.type === "string") &&
		(left.type === "string" || left.type === "empty") &&
		(right.type === "string" || right.type === "empty")
	)
}

// The name an object expression ends in (`Application.Workbooks` → Workbooks), or undefined.
function namedObject(e: Expr): { readonly key: string; readonly name: string } | undefined {
	return e.type === "ident" || e.type === "member" ? e : undefined
}

// The refused functions a formula text calls (`writtenFormulaProblem` refuses them when the code runs), and a
// bracket, which is a reference to another workbook or a table. One linear pass over attacker text; no RegExp. The
// object model runs it on Evaluate and WorksheetFunction formulas to count their refusals (model/excel.ts).
export function formulaRefusals(text: string, found: (kind: MacroRefusalKind, name: string) => void): void {
	const length = text.length
	let i = 0

	while (i < length) {
		const c = text.charCodeAt(i)

		if (c === 0x22) {
			// A string inside the formula: its text is not called.
			const close = text.indexOf('"', i + 1)

			if (close < 0) {
				return
			}

			i = close + 1

			continue
		}

		if (c === 0x27) {
			// A quoted sheet name (`'Call (2)'!A1`, `'a|b'!A1`): its text is a name, not a call or a link (`''` inside it is
			// a quote). A sheet name cannot hold a bracket, so one inside (`'[Other.xlsx]Sheet'!A1`) names another workbook.
			let bracket = false

			i++

			while (i < length) {
				const q = text.charCodeAt(i)

				if (q === 0x27) {
					if (text.charCodeAt(i + 1) !== 0x27) {
						break
					}

					i++
				} else if (q === 0x5b) {
					bracket = true
				}

				i++
			}

			if (bracket) {
				found("links", "[reference]")
			}

			if (i >= length) {
				return
			}

			i++

			continue
		}

		if (c === 0x5b) {
			found("links", "[reference]")
			i++

			continue
		}

		if (c === 0x7c) {
			// `=cmd|' /c calc'!A0`: a DDE link.
			found("links", "DDE")
			i++

			continue
		}

		if (!isFormulaWordChar(c)) {
			i++

			continue
		}

		const start = i

		while (i < length && isFormulaWordChar(text.charCodeAt(i))) {
			i++
		}

		let next = i

		while (next < length && text.charCodeAt(next) === 0x20) {
			next++
		}

		if (text.charCodeAt(next) === 0x28) {
			const word = text.slice(start, i).toLowerCase()
			const name = word.startsWith("_xlfn.") ? word.slice(6) : word
			const kind = REFUSED_FORMULA_FUNCTIONS.get(name)

			if (kind !== undefined) {
				found(kind, name.toUpperCase())
			}
		}
	}
}

// The first MACRO_MAX_FINDING_TEXT characters of attacker text, not ending inside a surrogate pair.
function findingText(text: string): string {
	if (text.length <= MACRO_MAX_FINDING_TEXT) {
		return text
	}

	const end = MACRO_MAX_FINDING_TEXT - (isHighSurrogate(text.charCodeAt(MACRO_MAX_FINDING_TEXT - 1)) ? 1 : 0)

	return text.slice(0, end)
}

function isHighSurrogate(c: number): boolean {
	return c >= 0xd800 && c <= 0xdbff
}

function isFormulaWordChar(c: number): boolean {
	return (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x2e
}

// ---------------------------------------------------------------------------------------------------------------
// Entry point

// Parses and resolves every module of a project. compile.ts compiles the procedure bodies afterwards.
export function resolveProject(inputs: readonly MacroModuleInput[], options: MacroCompileOptions): ResolvedProject {
	const project = new ResolvedProject(options)

	for (const input of inputs) {
		project.addModule(input)
	}

	for (const module of project.modules) {
		attempt(project, module, () => project.declare(module))
	}

	project.buildProjectNamespace()

	for (const module of project.modules) {
		if (module.error === undefined && module.ast !== undefined) {
			attempt(project, module, () => project.define(module))
		}
	}

	for (const module of project.modules) {
		attempt(project, module, () => project.collectFindings(module))
	}

	project.finishFindings()

	return project
}

// Runs one module's step, recording a compile failure as the module's error. The JS stack running out (a smaller
// worker stack than the depth budgets assume) is that module's failure too, never the project's.
export function attempt(project: ResolvedProject, module: ResolvedModule, fn: () => void): void {
	try {
		fn()
	} catch (caught) {
		const error = engineLimitFailure(module, caught) ?? caught

		if (!(error instanceof MacroCompileFailure)) {
			throw error
		}

		const owner = project.modules[error.module] ?? module

		project.setError(owner, error)

		if (owner !== module) {
			project.setError(module, new MacroCompileFailure(module.index, `Compile error in module ${owner.name}`, error))
		}
	}
}

// An engine limit as the module's failure, never the project's. The stack running out (V8 and JavaScriptCore: a
// RangeError "Maximum call stack size exceeded"; SpiderMonkey: an InternalError "too much recursion") is "Expression
// too complex"; any other (an invalid string or array length) is "Out of memory".
function engineLimitFailure(module: ResolvedModule, error: unknown): MacroCompileFailure | undefined {
	const engine = error instanceof RangeError || (error instanceof Error && error.name === "InternalError")

	if (!engine) {
		return undefined
	}

	const message = error.message.toLowerCase()
	const stack = message.includes("call stack") || message.includes("recursion")

	return new MacroCompileFailure(module.index, stack ? "Expression too complex" : "Out of memory", { line: 1, col: 1 })
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers

export function plainType(base: MacroTypeDesc["base"]): Omit<MacroTypeDesc, "cells"> {
	return { base, className: undefined, module: -1, udt: -1, stringLength: 0, array: "none", bounds: [], autoNew: false }
}

export function defaultType(module: ResolvedModule, key: string): MacroScalarType {
	const letter = key.charCodeAt(0) - 0x61

	return letter >= 0 && letter < 26 ? (module.defTypes[letter] ?? "variant") : "variant"
}

export function suffixType(suffix: TypeSuffix): MacroScalarType {
	return SUFFIX_TYPES.get(suffix) ?? "variant"
}

export function isPublicSymbol(symbol: ValueSymbol): boolean {
	switch (symbol.kind) {
		case "variable":
		case "constant":
			return symbol.isPublic
		case "procedures":
			return symbol.group.isPublic
		default:
			return true
	}
}

function typeKey(desc: Omit<MacroTypeDesc, "cells">): string {
	const bounds = desc.bounds.map(b => `${b[0]}:${b[1]}`).join(",")

	return `${desc.base}|${desc.className ?? ""}|${desc.module}|${desc.udt}|${desc.stringLength}|${desc.array}|${bounds}|${desc.autoNew ? 1 : 0}`
}

function constantKey(value: MacroConstValue): string {
	switch (value.type) {
		case "number":
			return `n|${value.numberType}|${Object.is(value.value, -0) ? "-0" : String(value.value)}`
		case "string":
			return `s|${value.value}`
		case "boolean":
			return value.value ? "b|1" : "b|0"
		case "date":
			return `d|${value.value}`
		default:
			return value.type
	}
}

// "Name = 1 : Other = -1" (dir PROJECTCONSTANTS). Malformed parts are skipped: the text is attacker data and only
// selects #If branches.
function readProjectConstants(text: string | undefined, out: Map<string, MacroConstValue>): void {
	if (text === undefined) {
		return
	}

	let count = 0

	for (const part of text.split(":")) {
		if (++count > 1000) {
			break
		}

		const eq = part.indexOf("=")

		if (eq < 0) {
			continue
		}

		const name = part.slice(0, eq).trim().toLowerCase()
		const value = part.slice(eq + 1).trim()

		if (!/^[a-z][a-z0-9_]{0,254}$/u.test(name) || !/^-?\d{1,5}$/u.test(value)) {
			continue
		}

		const number = Number(value)

		if (number >= -32_768 && number <= 32_767) {
			out.set(name, { type: "number", value: number, numberType: "integer" })
		}
	}
}
