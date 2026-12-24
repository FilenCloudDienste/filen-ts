import { MACRO_HEAP_LIMITS } from "../limits"
import type {
	Argument,
	BinaryExpr,
	BinaryOperator,
	CaseTest,
	Expr,
	Identifier,
	MemberExpr,
	Position,
	Statement,
	TypeRef,
	TypeSuffix
} from "./ast"
import {
	CALL_DISCARD,
	indexesResult,
	type MacroConstValue,
	type MacroMember,
	type MacroModuleCode,
	type MacroProcedure,
	type MacroProgram,
	type MacroSlot,
	type MacroSlotKind,
	ON_ERROR_DISABLE,
	ON_ERROR_GOTO,
	ON_ERROR_RESET,
	ON_ERROR_RESUME_NEXT,
	OP,
	OP_OPERANDS,
	PRINT_COMMA,
	PRINT_SEMICOLON,
	REDIM_MEMBER,
	REDIM_PRESERVE,
	RESUME_LABEL,
	RESUME_NEXT,
	RESUME_SAME,
	STORE_ANY,
	STORE_LET,
	STORE_RAW,
	STORE_SET
} from "./bytecode"
import {
	attempt,
	defaultType,
	ExpressionBudget,
	type LocalConstLookup,
	type MacroCompileOptions,
	type MacroModuleInput,
	type ProcGroup,
	type ProcSym,
	type ResolvedModule,
	type ResolvedProject,
	resolveProject,
	suffixType,
	type TypeSymbol,
	type ValueSymbol
} from "./resolve"

// The compiler: procedure bodies to the stack bytecode of bytecode.ts. Names bind
// local, then module, then public in the project, then host globals (resolve.ts); what binds at compile time
// (variables, constants, the project's procedures) becomes a slot or a direct call, and only members of objects and
// host globals stay late-bound by name. Nothing is ever compiled to JS.
//
// A compile error ends the module's compilation and marks it not runnable; the other modules compile.

export type { MacroCompileOptions, MacroModuleInput } from "./resolve"

const BINARY_OPS: ReadonlyMap<BinaryOperator, number> = new Map<BinaryOperator, number>([
	["^", OP.POW],
	["*", OP.MUL],
	["/", OP.DIV],
	["\\", OP.IDIV],
	["mod", OP.MOD],
	["+", OP.ADD],
	["-", OP.SUB],
	["&", OP.CONCAT],
	["=", OP.EQ],
	["<>", OP.NE],
	["<", OP.LT],
	[">", OP.GT],
	["<=", OP.LE],
	[">=", OP.GE],
	["like", OP.LIKE],
	["is", OP.IS],
	["and", OP.AND],
	["or", OP.OR],
	["xor", OP.XOR],
	["eqv", OP.EQV],
	["imp", OP.IMP]
])

// The opcode of a binary operator with a Variant operand: +, - and * widen instead of overflowing.
function variantOp(op: number): number {
	switch (op) {
		case OP.ADD:
			return OP.ADD_VARIANT
		case OP.SUB:
			return OP.SUB_VARIANT
		case OP.MUL:
			return OP.MUL_VARIANT
		default:
			return op
	}
}

// Host globals (lower case) whose result has a declared type other than Variant: the conversion functions but CVar
// and CDec, Asc, LBound, UBound and RGB. Every other function result counts as a Variant.
const TYPED_GLOBALS: ReadonlySet<string> = new Set([
	"cbool",
	"cbyte",
	"ccur",
	"cdate",
	"cdbl",
	"cint",
	"clng",
	"clnglong",
	"clngptr",
	"csng",
	"cstr",
	"asc",
	"ascb",
	"ascw",
	"lbound",
	"ubound",
	"rgb"
])

const COMPARISON_OPS: ReadonlyMap<string, number> = new Map([
	["=", OP.EQ],
	["<>", OP.NE],
	["<", OP.LT],
	[">", OP.GT],
	["<=", OP.LE],
	[">=", OP.GE]
])

// Parses, resolves and compiles a project. Modules with a compile error stay in the program with `error` set and
// procedures without code.
export function compileProject(inputs: readonly MacroModuleInput[], options: MacroCompileOptions): MacroProgram {
	const project = resolveProject(inputs, options)
	const compiled = new Map<number, MacroProcedure>()

	for (const module of project.modules) {
		if (module.error !== undefined || module.ast === undefined) {
			continue
		}

		const procedures: MacroProcedure[] = []

		attempt(project, module, () => {
			for (const proc of module.procedures) {
				procedures.push(new ProcedureCompiler(project, module, proc).compile())
			}
		})

		if (module.error === undefined) {
			for (const procedure of procedures) {
				compiled.set(procedure.index, procedure)
			}
		}
	}

	return assemble(project, compiled)
}

// ---------------------------------------------------------------------------------------------------------------
// Bindings

type Access =
	| { readonly kind: "local"; readonly slot: number; readonly byRef: boolean }
	| { readonly kind: "module"; readonly module: number; readonly slot: number }
	| { readonly kind: "field"; readonly slot: number }

type LocalSymbol =
	| { readonly kind: "var"; readonly access: Access; readonly type: number }
	| { readonly kind: "constant"; readonly value: MacroConstValue }

type Binding =
	| { readonly kind: "var"; readonly access: Access; readonly type: number }
	| { readonly kind: "constant"; readonly value: MacroConstValue }
	| { readonly kind: "procedures"; readonly group: ProcGroup }
	| { readonly kind: "module"; readonly module: ResolvedModule }
	| { readonly kind: "global"; readonly key: string }
	| { readonly kind: "none" }

const NONE: Binding = Object.freeze({ kind: "none" })

interface Label {
	pc: number
	readonly fixups: number[]
}

interface UserLabel {
	readonly label: Label
	defined: boolean
	// The first GoTo, On Error GoTo or Resume naming it, for "Label not defined".
	reference: Position | undefined
}

interface Loop {
	readonly kind: "for" | "do"
	readonly exit: Label
}

// A name as the implicit declaration and the Evaluate shortcut need it.
interface NameRef extends Position {
	readonly name: string
	readonly key: string
	readonly suffix: TypeSuffix | undefined
	readonly bracketed: boolean
}

class ProcedureCompiler {
	private readonly project: ResolvedProject
	private readonly module: ResolvedModule
	private readonly proc: ProcSym
	private readonly code: number[] = []
	private readonly statementRegions: number[] = []
	private readonly slots: MacroSlot[] = []
	private readonly locals = new Map<string, LocalSymbol>()
	private readonly labels = new Map<string, UserLabel>()
	private readonly loops: Loop[] = []
	private readonly withSlots: number[] = []
	private readonly freeTemps: number[] = []
	private readonly isStatic: boolean
	private returnSlot = -1
	private readonly localConstants: LocalConstLookup
	private readonly budget: ExpressionBudget
	// Subexpressions already evaluated into a temporary, loaded from it instead of evaluated again (the object and
	// arguments of a target a statement both reads and writes).
	private readonly stashed = new Map<Expr, number>()
	// Names written before a dot: looked up with lookupQualifier wherever they are bound.
	private readonly qualifiers = new Set<Position>()

	constructor(project: ResolvedProject, module: ResolvedModule, proc: ProcSym) {
		this.project = project
		this.module = module
		this.proc = proc
		this.isStatic = proc.decl.isStatic
		this.budget = new ExpressionBudget(project, module)
		this.localConstants = key => {
			const symbol = this.locals.get(key)

			if (symbol === undefined) {
				return undefined
			}

			return symbol.kind === "constant" ? symbol.value : "notConstant"
		}
	}

	compile(): MacroProcedure {
		const decl = this.proc.decl

		this.proc.params.forEach((param, i) => {
			const byRef = param.byRef && !param.paramArray
			const slot = this.addSlot(param.name, param.key, "param", param.type, byRef)
			const source = decl.params[i]

			if (this.locals.has(param.key)) {
				this.fail("Duplicate declaration in current scope", source ?? decl)
			}

			this.locals.set(param.key, { kind: "var", access: { kind: "local", slot, byRef }, type: param.type })
		})

		if (decl.kind === "function" || decl.kind === "propertyGet") {
			this.returnSlot = this.addSlot(decl.name, decl.key, "return", this.proc.returnType, false)

			// The function's name is its result variable, so no parameter or local may take it.
			const param = decl.params.find(p => p.key === decl.key)

			if (param !== undefined) {
				this.fail("Duplicate declaration in current scope", param)
			}
		}

		this.statements(decl.body)
		this.emit(OP.RETURN)

		for (const [, user] of this.labels) {
			if (!user.defined) {
				this.fail("Label not defined", user.reference ?? decl)
			}
		}

		return Object.freeze({
			index: this.proc.index,
			module: this.module.index,
			name: decl.name,
			key: decl.key,
			kind: decl.kind,
			visibility: this.proc.visibility,
			params: this.proc.params,
			returnType: this.proc.returnType,
			slots: Object.freeze(this.slots),
			returnSlot: this.returnSlot,
			code: Int32Array.from(this.code),
			statements: Int32Array.from(this.statementRegions),
			line: decl.line,
			endLine: decl.endLine
		})
	}

	// -----------------------------------------------------------------------------------------------------------
	// Emission

	private fail(message: string, at: Position): never {
		return this.project.fail(this.module, message, at)
	}

	private emit(op: number, a = 0, b = 0, c = 0, d = 0): void {
		const code = this.code
		const count = OP_OPERANDS[op] ?? 0

		code.push(op)

		if (count > 0) {
			code.push(a)
		}

		if (count > 1) {
			code.push(b)
		}

		if (count > 2) {
			code.push(c)
		}

		if (count > 3) {
			code.push(d)
		}
	}

	private newLabel(): Label {
		return { pc: -1, fixups: [] }
	}

	// Emits op with its operands, the one at targetOperand (1-based) being the label's pc.
	private emitJump(op: number, label: Label, operands: readonly number[] = [], targetOperand = 1): void {
		const all = [...operands]

		all.splice(targetOperand - 1, 0, label.pc)
		this.emit(op, all[0], all[1], all[2], all[3])

		if (label.pc < 0) {
			label.fixups.push(this.code.length - (OP_OPERANDS[op] ?? 0) + targetOperand - 1)
		}
	}

	private place(label: Label): void {
		label.pc = this.code.length

		for (const at of label.fixups) {
			this.code[at] = label.pc
		}

		label.fixups.length = 0
	}

	// Emits a statement's own code as one region (Resume restarts it, Resume Next continues after it).
	private region(line: number, fn: () => void): void {
		const start = this.code.length

		fn()

		const end = this.code.length

		if (end > start) {
			this.statementRegions.push(start, end, line)
		}
	}

	private constant(value: MacroConstValue): void {
		this.emit(OP.CONST, this.project.constant(value))
	}

	private text(value: string): number {
		return this.project.constant({ type: "string", value })
	}

	private addSlot(name: string, key: string, kind: MacroSlotKind, type: number, byRef: boolean): number {
		this.slots.push(Object.freeze({ name, key, kind, type, byRef }))

		return this.slots.length - 1
	}

	private allocTemp(): number {
		return this.freeTemps.pop() ?? this.addSlot("", "", "temp", this.project.scalarType("variant"), false)
	}

	private freeTemp(slot: number): void {
		this.freeTemps.push(slot)
	}

	// A temporary owned by one block for the whole procedure: a GoTo or an error handler can leave the block without its
	// cleanup, and a GoTo or Resume enter its body without its header, so a reused slot could hold another block's state
	// there.
	private blockTemp(): number {
		return this.addSlot("", "", "temp", this.project.scalarType("variant"), false)
	}

	private userLabel(key: string): UserLabel {
		let user = this.labels.get(key)

		if (user === undefined) {
			user = { label: this.newLabel(), defined: false, reference: undefined }
			this.labels.set(key, user)
		}

		return user
	}

	private labelTarget(key: string, at: Position): Label {
		const user = this.userLabel(key)

		user.reference ??= at

		return user.label
	}

	// -----------------------------------------------------------------------------------------------------------
	// Names

	private resolveName(key: string, at: Position): Binding {
		const local = this.locals.get(key)

		if (local !== undefined) {
			return local.kind === "var" ? local : { kind: "constant", value: local.value }
		}

		const symbol = this.qualifiers.has(at)
			? this.project.lookupQualifier(this.module, key, at)
			: this.project.lookupValue(this.module, key, at)

		if (symbol !== undefined) {
			return this.symbolBinding(symbol, at)
		}

		const intrinsic = this.project.intrinsic(key)

		if (intrinsic !== undefined) {
			return { kind: "constant", value: intrinsic }
		}

		if (this.project.isGlobal(key)) {
			return { kind: "global", key }
		}

		return NONE
	}

	private symbolBinding(symbol: ValueSymbol, at: Position): Binding {
		switch (symbol.kind) {
			case "variable": {
				const owner = this.project.modules[symbol.module]
				const type = owner?.slots[symbol.slot]?.type ?? this.project.scalarType("variant")

				if (symbol.instance) {
					return { kind: "var", access: { kind: "field", slot: symbol.slot }, type }
				}

				return { kind: "var", access: { kind: "module", module: symbol.module, slot: symbol.slot }, type }
			}
			case "constant":
				return { kind: "constant", value: this.project.constantValue(symbol, this.module, at) }
			case "procedures":
				return { kind: "procedures", group: symbol.group }
			case "module": {
				const module = this.project.modules[symbol.module]

				return module === undefined ? NONE : { kind: "module", module }
			}
		}
	}

	// `Module1.Foo`, `MyEnum.Member`, `VBA.Len`, `VBA.vbCrLf`: a member access resolved at compile time, or undefined.
	private qualified(m: MemberExpr): Binding | undefined {
		const object = m.object

		if (object?.type !== "ident") {
			return undefined
		}

		this.qualifiers.add(object)

		const binding = this.resolveName(object.key, object)

		if (binding.kind === "module" && !binding.module.instance) {
			const member = this.project.lookupModuleMember(binding.module, this.module, m.key)

			if (member === undefined) {
				return this.fail("Method or data member not found", m)
			}

			return this.symbolBinding(member, m)
		}

		if (binding.kind === "none" || binding.kind === "global") {
			// A project Type or Enum named VBA hides the library's constants.
			const intrinsic =
				object.key === "vba" && this.project.lookupType(this.module, object.key, object) === undefined
					? this.project.intrinsic(m.key)
					: undefined

			if (intrinsic !== undefined) {
				return { kind: "constant", value: intrinsic }
			}

			if (object.key === "vba" && this.project.isGlobal(m.key)) {
				return { kind: "global", key: m.key }
			}

			// An Enum named like a host global takes the members it declares; any other member stays the global's.
			const type =
				binding.kind === "none" ? this.project.lookupType(this.module, object.key, object) : this.enumDeclaring(object.key, m.key)

			if (type?.kind === "enum") {
				return { kind: "constant", value: this.project.qualifiedConstant(object.key, m.key, this.module, m) }
			}
		}

		return undefined
	}

	// The one Enum called key this module sees, when it declares member.
	private enumDeclaring(key: string, member: string): TypeSymbol | undefined {
		const shared = this.project.projectTypes.get(key)
		const type = this.module.types.get(key) ?? (shared?.length === 1 ? shared[0] : undefined)

		return type?.kind === "enum" && type.state.decl.members.some(m => m.key === member) ? type : undefined
	}

	// Declares an undeclared name as a local Variant (or its type character's or DefType's type), as VBA does
	// without Option Explicit.
	private declareImplicit(name: NameRef): Access {
		if (this.module.explicit) {
			return this.fail("Variable not defined", name)
		}

		const type = this.project.scalarType(name.suffix === undefined ? defaultType(this.module, name.key) : suffixType(name.suffix))

		return this.declareLocal(name.name, name.key, type, this.isStatic)
	}

	private declareLocal(name: string, key: string, type: number, isStatic: boolean): Access {
		let access: Access

		if (isStatic) {
			const slots = this.module.slots
			const slot = slots.length

			slots.push(
				Object.freeze({
					name: `${this.proc.decl.name}.${name}`,
					key: `${this.proc.decl.key}.${key}`,
					kind: "static",
					type,
					byRef: false
				})
			)
			access = this.module.instance ? { kind: "field", slot } : { kind: "module", module: this.module.index, slot }
		} else {
			access = { kind: "local", slot: this.addSlot(name, key, "local", type, false), byRef: false }
		}

		this.locals.set(key, { kind: "var", access, type })

		return access
	}

	// Inside a Function or Property Get, its name without an argument list is the result variable (MS-VBAL simple
	// names); with arguments, or as a call statement, it is a recursive call.
	private isReturnName(key: string): boolean {
		return this.returnSlot >= 0 && key === this.proc.decl.key
	}

	// The name before an argument list. Inside a Function or Property Get without parameters its own name is the result
	// variable there too: the arguments index the result.
	private resolveIndexed(id: Identifier, args: readonly Argument[]): Binding {
		return args.length > 0 && this.isReturnName(id.key) && this.takesIndexes(this.proc)
			? { kind: "var", ...this.returnVariable() }
			: this.resolveName(id.key, id)
	}

	// Whether the arguments written after a call of proc go to its result.
	private takesIndexes(proc: ProcSym): boolean {
		return proc.resolved && indexesResult(proc.decl.kind, proc.params, this.project.types[proc.returnType])
	}

	private returnVariable(): { access: Access; type: number } {
		return { access: { kind: "local", slot: this.returnSlot, byRef: false }, type: this.proc.returnType }
	}

	private requireMe(at: Position): void {
		if (!this.module.instance) {
			this.fail("Invalid use of Me keyword", at)
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Variable access

	private load(access: Access): void {
		switch (access.kind) {
			case "local":
				this.emit(access.byRef ? OP.LOAD_BYREF : OP.LOAD_LOCAL, access.slot)
				break
			case "module":
				this.emit(OP.LOAD_MODULE, access.module, access.slot)
				break
			case "field":
				this.emit(OP.LOAD_FIELD, access.slot)
				break
		}
	}

	private store(access: Access, mode: number): void {
		switch (access.kind) {
			case "local":
				this.emit(access.byRef ? OP.STORE_BYREF : OP.STORE_LOCAL, access.slot, mode)
				break
			case "module":
				this.emit(OP.STORE_MODULE, access.module, access.slot, mode)
				break
			case "field":
				this.emit(OP.STORE_FIELD, access.slot, mode)
				break
		}
	}

	private ref(access: Access): void {
		switch (access.kind) {
			case "local":
				this.emit(OP.REF_LOCAL, access.slot)
				break
			case "module":
				this.emit(OP.REF_MODULE, access.module, access.slot)
				break
			case "field":
				this.emit(OP.REF_FIELD, access.slot)
				break
		}
	}

	// A variable assignment the declared type allows: not a whole fixed array, and `Set` only into an object or
	// Variant.
	private checkAssignable(type: number, mode: number, at: Position): void {
		const desc = this.project.types[type]

		if (desc === undefined) {
			return
		}

		if (desc.array === "fixed") {
			this.fail("Can't assign to array", at)
		}

		if (mode === STORE_SET && desc.array === "none" && desc.base !== "variant" && desc.base !== "object" && desc.base !== "class") {
			this.fail("Object required", at)
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Arguments

	// One argument: a ByRef reference when byRef and the expression is a variable, an element of one or a Type's field,
	// else its value.
	private argument(value: Expr, byRef: boolean): void {
		const stashed = this.stashed.size > 0 ? this.stashed.get(value) : undefined

		if (stashed !== undefined) {
			this.emit(OP.LOAD_LOCAL, stashed)

			return
		}

		if (byRef) {
			if (value.type === "ident") {
				if (this.isReturnName(value.key)) {
					this.emit(OP.REF_LOCAL, this.returnSlot)

					return
				}

				const binding = this.resolveName(value.key, value)

				if (binding.kind === "var") {
					this.ref(binding.access)

					return
				}

				if (binding.kind === "none" && !value.bracketed) {
					this.ref(this.declareImplicit(value))

					return
				}
			} else {
				const target = value.type === "index" ? value.target : value
				const args = value.type === "index" ? value.args : []

				if (target.type === "ident" && this.elementRef(this.resolveIndexed(target, args), args)) {
					return
				}

				if (target.type === "member" && this.memberRef(target, args)) {
					return
				}
			}
		}

		this.expr(value)
	}

	// Pushes a reference to a variable (args empty: `a()` is all of it) or to an element of it; false when binding is not
	// a variable or args are not plain indexes.
	private elementRef(binding: Binding, args: readonly Argument[]): boolean {
		if (binding.kind !== "var" || args.some(a => a.name !== undefined || a.value === undefined)) {
			return false
		}

		if (args.length === 0) {
			this.ref(binding.access)

			return true
		}

		this.load(binding.access)

		for (const arg of args) {
			if (arg.value !== undefined) {
				this.expr(arg.value)
			}
		}

		this.emit(OP.REF_INDEX, args.length)

		return true
	}

	// elementRef for `Module1.v` and `Module1.v(1)`; a member of a value is told apart at run time (REF_MEMBER).
	private memberRef(m: MemberExpr, args: readonly Argument[]): boolean {
		const binding = this.qualified(m)

		if (binding !== undefined) {
			return this.elementRef(binding, args)
		}

		this.budget.enter(m)

		try {
			this.objectOf(m.object, m)

			const { argc, names } = this.lateArgs(args, true)

			this.emit(OP.REF_MEMBER, this.project.name(m.key), argc, names)
		} finally {
			this.budget.leave()
		}

		return true
	}

	// Arguments of a late-bound call: positional, then named. refs passes variables ByRef (member calls may reach a
	// class module of the project).
	private lateArgs(args: readonly Argument[], refs: boolean): { argc: number; names: number } {
		const names: (string | undefined)[] = []
		let named = false

		for (const arg of args) {
			if (arg.key !== undefined) {
				named = true
			} else if (named) {
				this.fail("Expected named argument", arg)
			}

			names.push(arg.key)

			if (arg.value === undefined) {
				this.emit(OP.MISSING)
			} else {
				this.argument(arg.value, refs && !arg.byVal)
			}
		}

		return { argc: args.length, names: named ? this.project.argNameList(names) : -1 }
	}

	// A call to a procedure of the project, with the arguments bound to its parameters at compile time. value, when
	// set, emits the final value argument of a Property Let or Set.
	private staticCall(proc: ProcSym, args: readonly Argument[], value: (() => void) | undefined, flags: number, at: Position): void {
		if (!proc.resolved) {
			// The procedure's signature did not resolve (its module failed to compile): the arguments are passed as
			// written, and the VM raises that module's compile error at the call (callTargetError in bytecode.ts).
			for (const arg of args) {
				if (arg.value === undefined) {
					this.emit(OP.MISSING)
				} else {
					this.expr(arg.value)
				}
			}

			value?.()
			this.emit(OP.CALL, proc.index, args.length + (value === undefined ? 0 : 1), flags)

			return
		}

		const params = value === undefined ? proc.params : proc.params.slice(0, -1)
		const last = params[params.length - 1]
		const paramArray = last?.paramArray === true
		const fixed = paramArray ? params.length - 1 : params.length
		const bound: (Argument | undefined)[] = Array.from({ length: fixed }, (): Argument | undefined => undefined)
		const extras: Argument[] = []
		let position = 0
		let named = false

		for (const arg of args) {
			if (arg.key === undefined) {
				if (named) {
					this.fail("Expected named argument", arg)
				}

				if (position < fixed) {
					bound[position] = arg
				} else if (paramArray) {
					extras.push(arg)
				} else {
					this.fail("Wrong number of arguments or invalid property assignment", arg)
				}

				position++

				continue
			}

			named = true

			const index = params.findIndex(p => p.key === arg.key && !p.paramArray)

			if (index < 0) {
				this.fail("Named argument not found", arg)
			}

			if (bound[index] !== undefined) {
				this.fail("Named argument already specified", arg)
			}

			bound[index] = arg
		}

		for (let i = 0; i < fixed; i++) {
			const param = params[i]
			const arg = bound[i]

			if (param === undefined) {
				continue
			}

			if (arg?.value === undefined) {
				if (!param.optional) {
					this.fail("Argument not optional", arg ?? at)
				}

				this.emit(OP.MISSING)
			} else {
				this.argument(arg.value, param.byRef && !arg.byVal)
			}
		}

		for (const arg of extras) {
			if (arg.value === undefined) {
				this.emit(OP.MISSING)
			} else {
				this.argument(arg.value, !arg.byVal)
			}
		}

		value?.()
		this.emit(OP.CALL, proc.index, fixed + extras.length + (value === undefined ? 0 : 1), flags)
	}

	// A procedure of a group as this module sees it: a Private one only from its own module (a group is public when
	// any of its property procedures is).
	private visible(proc: ProcSym | undefined): ProcSym | undefined {
		return proc !== undefined && proc.visibility === "private" && proc.module !== this.module.index ? undefined : proc
	}

	// A Sub, Function or Property Get of a group, as a value or as a call statement.
	private callGroup(group: ProcGroup, args: readonly Argument[], at: Position, flags: number): void {
		const discard = (flags & CALL_DISCARD) !== 0
		let proc = this.visible(group.callable)

		if (proc === undefined) {
			const get = this.visible(group.get)

			if (discard || get === undefined) {
				this.fail(
					discard
						? "Invalid use of property"
						: group.get === undefined
							? "Expected Function or variable"
							: "Method or data member not found",
					at
				)
			}

			proc = get
		}

		if (!discard && proc.decl.kind === "sub") {
			this.fail("Expected Function or variable", at)
		}

		if (!discard && args.length > 0 && this.takesIndexes(proc)) {
			this.staticCall(proc, [], undefined, 0, at)

			const { argc, names } = this.lateArgs(args, false)

			this.emit(OP.INDEX_GET, argc, names, 0)

			return
		}

		this.staticCall(proc, args, undefined, flags, at)
	}

	// -----------------------------------------------------------------------------------------------------------
	// Expressions

	private expr(e: Expr): void {
		const stashed = this.stashed.size > 0 ? this.stashed.get(e) : undefined

		if (stashed !== undefined) {
			this.emit(OP.LOAD_LOCAL, stashed)

			return
		}

		this.budget.enter(e)

		try {
			this.exprInner(e)
		} finally {
			this.budget.leave()
		}
	}

	// Whether e has a declared type other than Variant (MS-VBAL 5.6.9.3: arithmetic on a Variant operand widens past
	// the range of its value type, on typed operands it overflows): literals, constants, typed variables and array
	// elements, typed Function results, the typed conversion functions, and operators on typed operands. Anything
	// else, late-bound members included, is a Variant. Only called for expressions already compiled, so every name
	// here resolved once without error; walks unary and left-deep binary chains without recursion.
	private isTyped(expr: Expr): boolean {
		let e = expr

		for (;;) {
			switch (e.type) {
				case "number":
				case "string":
				case "date":
					return true
				case "constant":
					return e.value === "true" || e.value === "false"
				case "paren":
					e = e.expr
					break
				case "unary":
					e = e.operand
					break
				case "binary": {
					let left: Expr = e

					while (left.type === "binary") {
						if (!this.isTyped(left.right)) {
							return false
						}

						left = left.left
					}

					e = left
					break
				}
				case "ident":
					return this.isReturnName(e.key) ? this.typedDesc(this.proc.returnType) : this.typedBinding(this.resolveName(e.key, e))
				case "member": {
					const binding = this.qualified(e)

					return binding !== undefined && this.typedBinding(binding)
				}
				case "index": {
					const target = e.target

					if (target.type === "ident") {
						if (this.isReturnName(target.key)) {
							return this.typedDesc(this.proc.returnType)
						}

						return this.typedBinding(this.resolveName(target.key, target))
					}

					if (target.type === "member") {
						const binding = this.qualified(target)

						return binding !== undefined && this.typedBinding(binding)
					}

					return false
				}
				default:
					return false
			}
		}
	}

	private typedBinding(binding: Binding): boolean {
		switch (binding.kind) {
			case "var":
				return this.typedDesc(binding.type)
			case "constant":
				return binding.value.type !== "empty" && binding.value.type !== "null"
			case "procedures": {
				const proc = binding.group.callable ?? binding.group.get

				return proc?.resolved === true && this.typedDesc(proc.returnType)
			}
			case "global":
				return TYPED_GLOBALS.has(binding.key)
			default:
				return false
		}
	}

	// A declared scalar type other than Variant: an array of typed elements counts by its element type. An object,
	// class or Type value is not typed: an operator reads its default member (Item of a Dictionary or Collection,
	// Value of a Range), which is a Variant, and so is an element read through `d(key)`.
	private typedDesc(type: number): boolean {
		const desc = this.project.types[type]

		return desc !== undefined && desc.base !== "variant" && desc.base !== "object" && desc.base !== "class" && desc.base !== "udt"
	}

	private exprInner(e: Expr): void {
		switch (e.type) {
			case "number":
				this.constant({ type: "number", value: e.value, numberType: e.numberType })
				break
			case "string":
				this.constant({ type: "string", value: e.value })
				break
			case "date":
				this.constant({ type: "date", value: e.value })
				break
			case "constant":
				this.constant(this.project.fold(e, this.module, undefined))
				break
			case "me":
				this.requireMe(e)
				this.emit(OP.LOAD_ME)
				break
			case "ident":
				if (this.isReturnName(e.key)) {
					this.emit(OP.LOAD_LOCAL, this.returnSlot)
				} else {
					this.bindingCall(this.resolveName(e.key, e), undefined, e, 0)
				}

				break
			case "member":
				this.member(e, undefined, 0)
				break
			case "bang":
				this.objectOf(e.object, e)
				this.emit(OP.CONST, this.text(e.name))
				this.emit(OP.INDEX_GET, 1, -1, 0)
				break
			case "index":
				this.index(e.target, e.args, 0)
				break
			case "paren":
				this.expr(e.expr)
				break
			case "unary":
				if (e.op === "-" && e.operand.type === "number") {
					this.constant(this.project.fold(e, this.module, undefined))
				} else {
					this.expr(e.operand)

					if (e.op === "-") {
						this.emit(this.isTyped(e.operand) ? OP.NEG : OP.NEG_VARIANT)
					} else if (e.op === "not") {
						this.emit(OP.NOT)
					}
				}

				break
			case "binary": {
				// A left-deep chain (`a & b & c …`, as long as the line allows) is walked along its left operands
				// without recursion.
				const chain: BinaryExpr[] = []
				let left: Expr = e

				while (left.type === "binary") {
					chain.push(left)
					left = left.left
				}

				this.expr(left)

				// Whether the operand so far has a declared type other than Variant: +, - and * on a Variant widen.
				let typed = this.isTyped(left)

				for (let i = chain.length - 1; i >= 0; i--) {
					const binary = chain[i]!

					this.expr(binary.right)

					const op = BINARY_OPS.get(binary.op)

					if (op === undefined) {
						this.fail("Expected expression", binary)
					}

					const both = typed && this.isTyped(binary.right)

					this.emit(both ? op : variantOp(op))
					typed = both
				}

				break
			}
			case "typeOf":
				this.expr(e.expr)
				this.typeOf(e.typeName)
				break
			case "new":
				this.newObject(e.typeName)
				break
			case "addressOf":
				// AddressOf only serves Declare callbacks, which are refused.
				return this.fail("AddressOf is not supported in Filen", e)
			case "fileNumber":
				this.emit(OP.REFUSED, this.text("#"))
				break
		}
	}

	// The object of a member or bang access: the expression, or the innermost With object.
	private objectOf(object: Expr | undefined, at: Position): void {
		if (object !== undefined) {
			this.expr(object)

			return
		}

		const slot = this.withSlots[this.withSlots.length - 1]

		if (slot === undefined) {
			this.fail("Invalid or unqualified reference", at)
		}

		this.emit(OP.LOAD_LOCAL, slot)
	}

	// The value of a binding, called with args when given (undefined: a bare name). flags carries CALL_DISCARD for a
	// call statement.
	private bindingCall(binding: Binding, args: readonly Argument[] | undefined, name: NameRef, flags: number): void {
		const discard = (flags & CALL_DISCARD) !== 0

		switch (binding.kind) {
			case "var":
				if (discard) {
					this.fail("Expected procedure, not variable", name)
				}

				this.load(binding.access)

				if (args !== undefined) {
					const { argc, names } = this.lateArgs(args, false)

					this.emit(OP.INDEX_GET, argc, names, 0)
				}

				return
			case "constant":
				if (discard) {
					this.fail("Expected procedure, not variable", name)
				}

				if (args !== undefined) {
					this.fail("Expected array", name)
				}

				this.constant(binding.value)

				return
			case "procedures":
				this.callGroup(binding.group, args ?? [], name, flags)

				return
			case "module":
				if (!binding.module.instance || !binding.module.predeclared) {
					this.fail("Expected variable or procedure, not module", name)
				}

				if (args === undefined && discard) {
					this.fail("Expected procedure, not variable", name)
				}

				this.emit(OP.LOAD_INSTANCE, binding.module.index)

				if (args !== undefined) {
					const { argc, names } = this.lateArgs(args, false)

					this.emit(OP.INDEX_GET, argc, names, flags)
				}

				return
			case "global": {
				const { argc, names } = args === undefined ? { argc: 0, names: -1 } : this.lateArgs(args, false)

				this.emit(OP.CALL_GLOBAL, this.project.name(binding.key), argc, names, flags)

				return
			}
			case "none":
				if (name.bracketed) {
					// Excel's `[A1]`: Evaluate of the bracketed text.
					this.emit(OP.EVALUATE, this.text(name.name))

					if (args !== undefined) {
						const { argc, names } = this.lateArgs(args, false)

						this.emit(OP.INDEX_GET, argc, names, flags)
					} else if (discard) {
						this.fail("Expected procedure, not variable", name)
					}

					return
				}

				if (args !== undefined || discard) {
					this.fail("Sub or Function not defined", name)
				}

				this.load(this.declareImplicit(name))
		}
	}

	// target(args): an array element, a call or a default member.
	private index(target: Expr, args: readonly Argument[], flags: number): void {
		if (target.type === "ident") {
			this.bindingCall(this.resolveIndexed(target, args), args, target, flags)

			return
		}

		if (target.type === "member") {
			this.member(target, args, flags)

			return
		}

		this.expr(target)

		const { argc, names } = this.lateArgs(args, false)

		this.emit(OP.INDEX_GET, argc, names, flags)
	}

	private member(m: MemberExpr, args: readonly Argument[] | undefined, flags: number): void {
		const binding = this.qualified(m)

		if (binding !== undefined) {
			this.bindingCall(binding, args, memberName(m), flags)

			return
		}

		this.objectOf(m.object, m)

		const { argc, names } = args === undefined ? { argc: 0, names: -1 } : this.lateArgs(args, true)

		this.emit(OP.MEMBER_GET, this.project.name(m.key), argc, names, flags)
	}

	private typeOf(ref: TypeRef): void {
		const symbol = this.project.lookupType(this.module, ref.key, ref)

		if (symbol?.kind === "class") {
			this.emit(OP.TYPEOF_CLASS, symbol.module)

			return
		}

		if (symbol !== undefined || isScalarTypeName(ref.key)) {
			this.fail("Object required", ref)
		}

		this.emit(OP.TYPEOF_NAME, this.project.name(ref.key))
	}

	private newObject(ref: TypeRef): void {
		const symbol = this.project.lookupType(this.module, ref.key, ref)

		if (symbol?.kind === "class") {
			const target = this.project.modules[symbol.module]

			if (target === undefined || target.kind === "document") {
				this.fail("Invalid use of New keyword", ref)
			}

			this.emit(OP.NEW_CLASS, symbol.module)

			return
		}

		if (symbol !== undefined || isScalarTypeName(ref.key)) {
			this.fail("Invalid use of New keyword", ref)
		}

		this.emit(OP.NEW_OBJECT, this.project.name(ref.key))
	}

	// -----------------------------------------------------------------------------------------------------------
	// Assignment

	// Stores the value emitted by value() into target. For an element, member or property target, the target's
	// object and arguments are emitted first.
	private assign(target: Expr, mode: number, value: () => void): void {
		switch (target.type) {
			case "ident":
				this.assignName(target, mode, value)

				return
			case "member": {
				const binding = this.qualified(target)

				if (binding !== undefined) {
					this.assignBinding(binding, undefined, mode, value, memberName(target))

					return
				}

				this.objectOf(target.object, target)
				value()
				this.emit(OP.MEMBER_STORE, this.project.name(target.key), 0, -1, mode)

				return
			}
			case "index": {
				const inner = target.target

				if (inner.type === "ident") {
					// `F(i) = x` inside Function F: an element of the result (an array the function returns).
					const binding = this.isReturnName(inner.key)
						? { kind: "var" as const, ...this.returnVariable() }
						: this.resolveName(inner.key, inner)

					this.assignBinding(binding, target.args, mode, value, inner)

					return
				}

				if (inner.type === "member") {
					const binding = this.qualified(inner)

					if (binding !== undefined) {
						this.assignBinding(binding, target.args, mode, value, memberName(inner))

						return
					}

					this.objectOf(inner.object, inner)

					const { argc, names } = this.lateArgs(target.args, true)

					value()
					this.emit(OP.MEMBER_STORE, this.project.name(inner.key), argc, names, mode)

					return
				}

				this.expr(inner)

				const { argc, names } = this.lateArgs(target.args, false)

				value()
				this.emit(OP.INDEX_STORE, argc, names, mode)

				return
			}
			case "bang":
				this.objectOf(target.object, target)
				this.emit(OP.CONST, this.text(target.name))
				value()
				this.emit(OP.INDEX_STORE, 1, -1, mode)

				return
			case "me":
				return this.fail("Invalid use of Me keyword", target)
			default:
				return this.fail("Expected variable or procedure", target)
		}
	}

	private assignName(id: Identifier, mode: number, value: () => void): void {
		if (this.isReturnName(id.key)) {
			value()
			this.emit(OP.STORE_LOCAL, this.returnSlot, mode)

			return
		}

		const binding = this.resolveName(id.key, id)

		if (binding.kind === "none") {
			if (id.bracketed) {
				this.emit(OP.EVALUATE, this.text(id.name))
				value()
				this.emit(OP.INDEX_STORE, 0, -1, mode)

				return
			}

			const access = this.declareImplicit(id)

			value()
			this.store(access, mode)

			return
		}

		this.assignBinding(binding, undefined, mode, value, id)
	}

	private assignBinding(binding: Binding, args: readonly Argument[] | undefined, mode: number, value: () => void, at: NameRef): void {
		switch (binding.kind) {
			case "var": {
				if (args !== undefined) {
					this.load(binding.access)

					const { argc, names } = this.lateArgs(args, false)

					value()
					this.emit(OP.INDEX_STORE, argc, names, mode)

					return
				}

				this.checkAssignable(binding.type, mode, at)
				value()
				this.store(binding.access, mode)

				return
			}
			case "constant":
				return this.fail("Assignment to constant not permitted", at)
			case "procedures": {
				const group = binding.group
				const setter = this.visible(mode === STORE_SET ? group.set : group.let)
				const getter = this.visible(group.get ?? (group.callable?.decl.kind === "function" ? group.callable : undefined))
				const indexed = args !== undefined && args.length > 0 && getter !== undefined && this.takesIndexes(getter)

				// A setter that takes only the value leaves the arguments to what the getter returns.
				if (setter !== undefined && !(indexed && setter.resolved && setter.params.length === 1)) {
					this.staticCall(setter, args ?? [], value, CALL_DISCARD, at)

					return
				}

				if (indexed) {
					// The temporary holds a returned array while an element of it is replaced.
					const slot = this.allocTemp()

					this.staticCall(getter, [], undefined, 0, at)
					this.emit(OP.STORE_LOCAL, slot, STORE_RAW)
					this.emit(OP.LOAD_LOCAL, slot)

					const { argc, names } = this.lateArgs(args, false)

					value()
					this.emit(OP.INDEX_STORE, argc, names, mode)
					this.emit(OP.CLEAR_LOCAL, slot)
					this.freeTemp(slot)

					return
				}

				if (getter === undefined || args === undefined) {
					this.fail("Function call on left-hand side of assignment must return Variant or Object", at)
				}

				// `Foo(1) = x`: the default member of the object Foo(1) returns.
				this.staticCall(getter, args, undefined, 0, at)
				value()
				this.emit(OP.INDEX_STORE, 0, -1, mode)

				return
			}
			case "module": {
				if (!binding.module.instance || !binding.module.predeclared) {
					this.fail("Expected variable or procedure, not module", at)
				}

				this.emit(OP.LOAD_INSTANCE, binding.module.index)

				const { argc, names } = args === undefined ? { argc: 0, names: -1 } : this.lateArgs(args, false)

				value()
				this.emit(OP.INDEX_STORE, argc, names, mode)

				return
			}
			case "global": {
				const { argc, names } = args === undefined ? { argc: 0, names: -1 } : this.lateArgs(args, false)

				value()
				this.emit(OP.STORE_GLOBAL, this.project.name(binding.key), argc, names, mode)

				return
			}
			case "none":
				this.fail("Sub or Function not defined", at)
		}
	}

	// A statement that reads its target and stores a new value into it (Mid, LSet, RSet): the target's object and
	// arguments are evaluated once, then the current value is pushed and transform() turns it into the new one.
	private modify(target: Expr, transform: () => void): void {
		const stash = this.stashTarget(target)

		this.assign(target, STORE_LET, () => {
			this.expr(target)
			transform()
		})
		this.unstash(stash)
	}

	// Evaluates the object and the arguments of a target that is both read and written into temporaries, which the
	// read and the write then load (expr and argument look them up), so side effects happen once.
	private stashTarget(target: Expr): Expr[] {
		const stash: Expr[] = []
		const keep = (e: Expr | undefined): void => {
			if (e === undefined || this.stashed.has(e) || this.pure(e)) {
				return
			}

			const slot = this.allocTemp()

			this.expr(e)
			this.emit(OP.STORE_LOCAL, slot, STORE_RAW)
			this.stashed.set(e, slot)
			stash.push(e)
		}

		switch (target.type) {
			case "member":
				if (this.qualified(target) === undefined) {
					keep(target.object)
				}

				break
			case "bang":
				keep(target.object)
				break
			case "index": {
				const inner = target.target

				if (inner.type === "member") {
					if (this.qualified(inner) === undefined) {
						keep(inner.object)
					}
				} else if (inner.type !== "ident") {
					keep(inner)
				}

				for (const arg of target.args) {
					keep(arg.value)
				}

				break
			}
			default:
				break
		}

		return stash
	}

	private unstash(stash: readonly Expr[]): void {
		for (const e of stash) {
			const slot = this.stashed.get(e)

			if (slot !== undefined) {
				this.emit(OP.CLEAR_LOCAL, slot)
				this.freeTemp(slot)
				this.stashed.delete(e)
			}
		}
	}

	// Whether evaluating e twice is the same as once: literals, Me, variables, constants and module names.
	private pure(e: Expr): boolean {
		switch (e.type) {
			case "number":
			case "string":
			case "date":
			case "constant":
			case "me":
				return true
			case "ident": {
				if (this.isReturnName(e.key)) {
					return true
				}

				const kind = this.resolveName(e.key, e).kind

				return kind === "var" || kind === "constant" || kind === "module" || (kind === "none" && !e.bracketed)
			}
			default:
				return false
		}
	}

	// The variable a For, For Each, ReDim or Erase statement names.
	private variable(target: Expr, declare: boolean, message: string): { access: Access; type: number } {
		if (target.type !== "ident") {
			return this.fail(message, target)
		}

		if (this.isReturnName(target.key)) {
			return this.returnVariable()
		}

		const binding = this.resolveName(target.key, target)

		if (binding.kind === "var") {
			return binding
		}

		if (binding.kind === "none" && declare && !target.bracketed) {
			const access = this.declareImplicit(target)
			const local = this.locals.get(target.key)

			return { access, type: local?.kind === "var" ? local.type : this.project.scalarType("variant") }
		}

		return this.fail(message, target)
	}

	// -----------------------------------------------------------------------------------------------------------
	// Statements

	private statements(list: readonly Statement[]): void {
		for (const statement of list) {
			this.statement(statement)
		}
	}

	private statement(s: Statement): void {
		switch (s.type) {
			case "assign":
				this.region(s.line, () => this.assign(s.target, s.set ? STORE_SET : STORE_LET, () => this.expr(s.value)))
				break
			case "midAssign":
				this.region(s.line, () =>
					this.modify(s.target, () => {
						this.expr(s.start)

						if (s.length === undefined) {
							this.emit(OP.MISSING)
						} else {
							this.expr(s.length)
						}

						this.expr(s.value)
						this.emit(OP.MID_ASSIGN, s.bytes ? 1 : 0)
					})
				)
				break
			case "lset":
			case "rset":
				this.region(s.line, () =>
					this.modify(s.target, () => {
						this.expr(s.value)
						this.emit(s.type === "lset" ? OP.LSET : OP.RSET)
					})
				)
				break
			case "call":
				this.region(s.line, () => this.callStatement(s.callee, s.args))
				break
			case "debugPrint":
				this.region(s.line, () => {
					let newline = 1

					for (const item of s.items) {
						if (item.expr !== undefined) {
							this.expr(item.expr)
							this.emit(OP.PRINT_VALUE)
						}

						if (item.separator !== undefined) {
							this.emit(OP.PRINT_SEP, item.separator === ";" ? PRINT_SEMICOLON : PRINT_COMMA)
						}

						newline = item.separator === undefined ? 1 : 0
					}

					this.emit(OP.PRINT_END, newline)
				})
				break
			case "if":
				this.ifStatement(s)
				break
			case "select":
				this.selectStatement(s)
				break
			case "for":
				this.forStatement(s)
				break
			case "forEach":
				this.forEachStatement(s)
				break
			case "do":
				this.doStatement(s)
				break
			case "while":
				// Not a Do loop: Exit Do inside it leaves the Do around it.
				this.loop(s.line, { kind: "while", position: "pre", expr: s.cond }, s.body, false)
				break
			case "with": {
				const slot = this.blockTemp()

				this.region(s.line, () => {
					this.expr(s.object)
					this.emit(OP.STORE_LOCAL, slot, STORE_RAW)
				})
				this.withSlots.push(slot)
				this.statements(s.body)
				this.withSlots.pop()
				this.emit(OP.CLEAR_LOCAL, slot)
				break
			}
			case "exit":
				this.region(s.line, () => this.exitStatement(s.what, s))
				break
			case "label": {
				const user = this.userLabel(s.key)

				if (user.defined) {
					this.fail("Duplicate label", s)
				}

				user.defined = true
				this.place(user.label)
				break
			}
			case "goto":
				this.region(s.line, () => this.emitJump(OP.JUMP, this.labelTarget(s.label, s)))
				break
			case "onError":
				this.region(s.line, () => {
					switch (s.action.kind) {
						case "goto":
							this.emitJump(OP.ON_ERROR, this.labelTarget(s.action.label, s), [ON_ERROR_GOTO], 2)
							break
						case "resumeNext":
							this.emit(OP.ON_ERROR, ON_ERROR_RESUME_NEXT, 0)
							break
						case "disable":
							this.emit(OP.ON_ERROR, ON_ERROR_DISABLE, 0)
							break
						case "reset":
							this.emit(OP.ON_ERROR, ON_ERROR_RESET, 0)
							break
					}
				})
				break
			case "resume":
				this.region(s.line, () => {
					switch (s.target.kind) {
						case "same":
							this.emit(OP.RESUME, RESUME_SAME, 0)
							break
						case "next":
							this.emit(OP.RESUME, RESUME_NEXT, 0)
							break
						case "label":
							this.emitJump(OP.RESUME, this.labelTarget(s.target.label, s), [RESUME_LABEL], 2)
							break
					}
				})
				break
			case "redim":
				this.region(s.line, () => {
					for (const target of s.targets) {
						this.reDim(target.target, target.bounds, target.asType, s.preserve, target)
					}
				})
				break
			case "erase":
				this.region(s.line, () => {
					for (const target of s.targets) {
						this.erase(target)
					}
				})
				break
			case "stop":
				this.region(s.line, () => this.emit(OP.STOP))
				break
			case "end":
				this.region(s.line, () => this.emit(OP.END))
				break
			case "refused":
				this.region(s.line, () => this.emit(OP.REFUSED, this.text(s.statement)))
				break
			case "unsupported":
				this.region(s.line, () => this.emit(OP.UNSUPPORTED, this.text(s.statement)))
				break
			case "variables":
				for (const v of s.variables) {
					if (v.withEvents) {
						this.fail("Invalid inside procedure", v)
					}

					if (this.locals.has(v.key) || this.isReturnName(v.key)) {
						this.fail("Duplicate declaration in current scope", v)
					}

					const type = this.project.declaredType(
						this.module,
						{ asType: v.asType, suffix: v.suffix, key: v.key, bounds: v.bounds, dynamicArray: false, isNew: v.isNew },
						v,
						this.localConstants
					)

					this.declareLocal(v.name, v.key, type, s.scope === "static" || this.isStatic)
				}

				break
			case "constants":
				for (const c of s.constants) {
					if (this.locals.has(c.key) || this.isReturnName(c.key)) {
						this.fail("Duplicate declaration in current scope", c)
					}

					this.locals.set(c.key, {
						kind: "constant",
						value: this.project.foldDeclaredConstant(c, this.module, this.localConstants)
					})
				}

				break
			case "conditional": {
				const branch = this.project.activeBranch(this.module, s)

				if (branch !== undefined) {
					this.statements(branch)
				}

				break
			}
			case "conditionalConstant":
				this.module.conditional.set(s.key, this.project.conditionalConstant(s.value, this.module))
				break
		}
	}

	private callStatement(callee: Expr, args: readonly Argument[]): void {
		switch (callee.type) {
			case "ident":
				this.bindingCall(this.resolveName(callee.key, callee), args, callee, CALL_DISCARD)

				return
			case "member":
				this.member(callee, args, CALL_DISCARD)

				return
			case "index":
				this.index(callee.target, callee.args, 0)
				break
			default:
				this.expr(callee)
		}

		if (args.length === 0) {
			this.emit(OP.POP)

			return
		}

		const { argc, names } = this.lateArgs(args, false)

		this.emit(OP.INDEX_GET, argc, names, CALL_DISCARD)
	}

	private ifStatement(s: Extract<Statement, { type: "if" }>): void {
		const end = this.newLabel()

		for (const branch of s.branches) {
			const next = this.newLabel()

			this.region(branch.line, () => {
				this.expr(branch.cond)
				this.emitJump(OP.JUMP_IF_FALSE, next)
			})
			this.statements(branch.body)
			this.emitJump(OP.JUMP, end)
			this.place(next)
		}

		if (s.elseBody !== undefined) {
			this.statements(s.elseBody)
		}

		this.place(end)
	}

	private selectStatement(s: Extract<Statement, { type: "select" }>): void {
		const subject = this.blockTemp()
		const end = this.newLabel()

		this.region(s.line, () => {
			this.expr(s.subject)
			this.emit(OP.STORE_LOCAL, subject, STORE_RAW)
		})

		for (const clause of s.cases) {
			const body = this.newLabel()
			const next = this.newLabel()

			this.region(clause.line, () => {
				for (const test of clause.tests) {
					this.caseTest(subject, test, body)
				}

				this.emitJump(OP.JUMP, next)
			})
			this.place(body)
			this.statements(clause.body)
			this.emitJump(OP.JUMP, end)
			this.place(next)
		}

		if (s.elseBody !== undefined) {
			this.statements(s.elseBody)
		}

		this.place(end)
		this.emit(OP.CLEAR_LOCAL, subject)
	}

	private caseTest(subject: number, test: CaseTest, body: Label): void {
		switch (test.kind) {
			case "value":
				this.emit(OP.LOAD_LOCAL, subject)
				this.expr(test.value)
				this.emit(OP.EQ)
				this.emitJump(OP.JUMP_IF_TRUE, body)
				break
			case "is":
				this.emit(OP.LOAD_LOCAL, subject)
				this.expr(test.value)
				this.emit(COMPARISON_OPS.get(test.op) ?? OP.EQ)
				this.emitJump(OP.JUMP_IF_TRUE, body)
				break
			case "range": {
				const skip = this.newLabel()

				this.emit(OP.LOAD_LOCAL, subject)
				this.expr(test.from)
				this.emit(OP.GE)
				this.emitJump(OP.JUMP_IF_FALSE, skip)
				this.emit(OP.LOAD_LOCAL, subject)
				this.expr(test.to)
				this.emit(OP.LE)
				this.emitJump(OP.JUMP_IF_TRUE, body)
				this.place(skip)
				break
			}
		}
	}

	private forStatement(s: Extract<Statement, { type: "for" }>): void {
		const counter = this.variable(s.counter, true, "Invalid For control variable")

		if (s.next !== undefined && (s.next.type !== "ident" || s.counter.type !== "ident" || s.next.key !== s.counter.key)) {
			this.fail("Invalid Next control variable reference", s.next)
		}

		const desc = this.project.types[counter.type]
		const variant = desc?.array === "none" && desc.base === "variant"
		const limit = this.blockTemp()
		const step = this.blockTemp()
		// True once the header ran; Empty when the loop is entered by GoTo without it.
		const entered = this.blockTemp()
		const top = this.newLabel()
		const exit = this.newLabel()

		// Start, end and step are all evaluated, then converted together: a Variant counter takes the widest of
		// their types.
		this.region(s.line, () => {
			this.expr(s.from)
			this.expr(s.to)

			if (s.step !== undefined) {
				this.expr(s.step)
			}

			this.emit(OP.FOR_INIT, counter.type, s.step === undefined ? 0 : 1)
			this.emit(OP.STORE_LOCAL, step, STORE_RAW)
			this.emit(OP.STORE_LOCAL, limit, STORE_RAW)
			this.store(counter.access, STORE_LET)
			this.constant({ type: "boolean", value: true })
			this.emit(OP.STORE_LOCAL, entered, STORE_RAW)
			this.emitJump(OP.JUMP, top)
		})
		// On Error Resume Next after an error in the header resumes at the header's end: the loop is skipped, never
		// run with a limit and step that were not set.
		this.emitJump(OP.JUMP, exit)
		this.place(top)
		this.region(s.line, () => {
			this.load(counter.access)
			this.emit(OP.LOAD_LOCAL, limit)
			this.emit(OP.LOAD_LOCAL, step)
			this.emitJump(OP.FOR_CHECK, exit, [entered], 2)
		})
		this.loops.push({ kind: "for", exit })
		this.statements(s.body)
		this.loops.pop()
		this.region(s.next?.line ?? s.line, () => {
			this.load(counter.access)
			this.emit(OP.LOAD_LOCAL, step)
			this.emit(variant ? OP.FOR_STEP : OP.ADD)
			this.store(counter.access, STORE_LET)
			this.emitJump(OP.JUMP, top)
		})
		this.place(exit)
		this.emit(OP.CLEAR_LOCAL, entered)
	}

	private forEachStatement(s: Extract<Statement, { type: "forEach" }>): void {
		const element = this.variable(s.element, true, "For Each control variable must be Variant or Object")

		if (s.next !== undefined && (s.next.type !== "ident" || s.element.type !== "ident" || s.next.key !== s.element.key)) {
			this.fail("Invalid Next control variable reference", s.next)
		}

		const enumerator = this.blockTemp()
		const top = this.newLabel()
		const exit = this.newLabel()

		this.region(s.line, () => {
			this.expr(s.collection)
			this.emit(OP.FOREACH_INIT, enumerator)
		})
		this.place(top)
		this.region(s.line, () => {
			this.emitJump(OP.FOREACH_NEXT, exit, [enumerator], 2)
			this.store(element.access, STORE_ANY)
		})
		this.loops.push({ kind: "for", exit })
		this.statements(s.body)
		this.loops.pop()
		this.emitJump(OP.JUMP, top)
		this.place(exit)
		this.emit(OP.CLEAR_LOCAL, enumerator)
	}

	private doStatement(s: Extract<Statement, { type: "do" }>): void {
		this.loop(s.line, s.condition, s.body, true)
	}

	private loop(
		line: number,
		condition: { readonly kind: "while" | "until"; readonly position: "pre" | "post"; readonly expr: Expr } | undefined,
		body: readonly Statement[],
		exitDo: boolean
	): void {
		const top = this.newLabel()
		const exit = this.newLabel()

		this.place(top)

		if (condition?.position === "pre") {
			this.region(line, () => {
				this.expr(condition.expr)
				this.emitJump(condition.kind === "while" ? OP.JUMP_IF_FALSE : OP.JUMP_IF_TRUE, exit)
			})
		}

		if (exitDo) {
			this.loops.push({ kind: "do", exit })
			this.statements(body)
			this.loops.pop()
		} else {
			this.statements(body)
		}

		if (condition?.position === "post") {
			this.region(condition.expr.line, () => {
				this.expr(condition.expr)
				this.emitJump(condition.kind === "while" ? OP.JUMP_IF_TRUE : OP.JUMP_IF_FALSE, top)
			})
		} else {
			this.emitJump(OP.JUMP, top)
		}

		this.place(exit)
	}

	private exitStatement(what: "do" | "for" | "sub" | "function" | "property", at: Position): void {
		if (what === "do" || what === "for") {
			for (let i = this.loops.length - 1; i >= 0; i--) {
				const loop = this.loops[i]

				if (loop?.kind === what) {
					this.emitJump(OP.JUMP, loop.exit)

					return
				}
			}

			this.fail(what === "do" ? "Exit Do not within Do...Loop" : "Exit For not within For...Next", at)
		}

		const kind = this.proc.decl.kind
		const matches = what === "sub" ? kind === "sub" : what === "function" ? kind === "function" : kind !== "sub" && kind !== "function"

		if (!matches) {
			this.fail(`Exit ${what === "sub" ? "Sub" : what === "function" ? "Function" : "Property"} not allowed here`, at)
		}

		this.emit(OP.RETURN)
	}

	private reDim(
		target: Expr,
		bounds: readonly { readonly lower: Expr | undefined; readonly upper: Expr }[],
		asType: TypeRef | undefined,
		preserve: boolean,
		at: Position
	): void {
		if (bounds.length > MACRO_HEAP_LIMITS.arrayDims) {
			this.fail("Too many dimensions", at)
		}

		const flags = preserve ? REDIM_PRESERVE : 0
		const pushBounds = (): void => {
			for (const bound of bounds) {
				if (bound.lower === undefined) {
					this.constant({ type: "number", value: this.module.optionBase, numberType: "integer" })
				} else {
					this.expr(bound.lower)
				}

				this.expr(bound.upper)
			}
		}
		const written =
			asType === undefined
				? undefined
				: this.project.declaredType(
						this.module,
						{ asType, suffix: undefined, key: "", bounds: undefined, dynamicArray: false, isNew: false },
						asType,
						this.localConstants
					)

		let binding: Binding | undefined

		if (target.type === "ident") {
			binding = this.isReturnName(target.key) ? { kind: "var", ...this.returnVariable() } : this.resolveName(target.key, target)

			if (binding.kind === "none" && !target.bracketed) {
				// ReDim declares a dynamic array it does not find (even under Option Explicit).
				const type = this.project.declaredType(
					this.module,
					{ asType, suffix: target.suffix, key: target.key, bounds: [], dynamicArray: true, isNew: false },
					target,
					this.localConstants
				)

				binding = { kind: "var", access: this.declareLocal(target.name, target.key, type, this.isStatic), type }
			}
		} else if (target.type === "member") {
			// `ReDim Module1.arr(n)`.
			binding = this.qualified(target)
		} else {
			this.fail("Expected array", target)
		}

		if (binding !== undefined) {
			if (binding.kind !== "var") {
				this.fail("Expected array", target)
			}

			const desc = this.project.types[binding.type]

			if (desc?.array === "fixed") {
				this.fail("Array already dimensioned", target)
			}

			const element =
				written ??
				(desc === undefined
					? this.project.scalarType("variant")
					: this.project.type({ ...desc, array: "none", bounds: [], autoNew: desc.autoNew }, target, this.module))

			if (preserve) {
				this.load(binding.access)
			}

			pushBounds()
			this.emit(OP.REDIM, bounds.length, flags, element)
			this.store(binding.access, STORE_RAW)

			return
		}

		if (target.type !== "member") {
			return this.fail("Expected array", target)
		}

		// A member array (a Type's field, a With member): its object is evaluated once, for the store and the read
		// of the old array when preserving.
		const name = this.project.name(target.key)
		const stash = preserve ? this.stashTarget(target) : []

		this.objectOf(target.object, target)

		if (preserve) {
			this.objectOf(target.object, target)
			this.emit(OP.MEMBER_GET, name, 0, -1, 0)
		}

		pushBounds()
		this.emit(OP.REDIM, bounds.length, written === undefined ? flags | REDIM_MEMBER : flags, written ?? name)
		this.emit(OP.MEMBER_STORE, name, 0, -1, STORE_RAW)
		this.unstash(stash)
	}

	private erase(target: Expr): void {
		let variable: { access: Access; type: number } | undefined

		if (target.type === "member") {
			const binding = this.qualified(target)

			if (binding === undefined) {
				// A member array: its object is evaluated once, for the read and the store.
				const name = this.project.name(target.key)
				const stash = this.stashTarget(target)

				this.objectOf(target.object, target)
				this.objectOf(target.object, target)
				this.emit(OP.MEMBER_GET, name, 0, -1, 0)
				this.emit(OP.ERASE)
				this.emit(OP.MEMBER_STORE, name, 0, -1, STORE_RAW)
				this.unstash(stash)

				return
			}

			// `Erase Module1.arr`.
			variable = binding.kind === "var" ? binding : this.fail("Expected array", target)
		} else {
			variable = this.variable(target, false, "Expected array")
		}

		this.load(variable.access)
		this.emit(OP.ERASE)
		this.store(variable.access, STORE_RAW)
	}
}

function memberName(m: MemberExpr): NameRef {
	return { name: m.name, key: m.key, suffix: m.suffix, bracketed: false, line: m.line, col: m.col }
}

function isScalarTypeName(key: string): boolean {
	switch (key) {
		case "variant":
		case "boolean":
		case "byte":
		case "integer":
		case "long":
		case "longlong":
		case "longptr":
		case "single":
		case "double":
		case "currency":
		case "decimal":
		case "date":
		case "string":
		case "object":
		case "any":
			return true
		default:
			return false
	}
}

// ---------------------------------------------------------------------------------------------------------------
// The program

function assemble(project: ResolvedProject, compiled: ReadonlyMap<number, MacroProcedure>): MacroProgram {
	const procedures = project.procedures.map(proc => compiled.get(proc.index) ?? stub(project, proc))
	const publicProcedures = new Map<string, number[]>()
	const modules = project.modules.map((module): MacroModuleCode => {
		const members = new Map<string, MacroMember>()
		let initialize = -1
		let terminate = -1

		for (const [key, symbol] of module.values) {
			if (symbol.module !== module.index) {
				continue
			}

			if (symbol.kind === "procedures") {
				const group = symbol.group
				const callable = group.callable
				const pick = (proc: ProcSym | undefined): number => (proc !== undefined && proc.visibility !== "private" ? proc.index : -1)

				if (module.instance) {
					if (callable?.decl.kind === "sub" && callable.params.length === 0) {
						if (key === "class_initialize") {
							initialize = callable.index
						} else if (key === "class_terminate") {
							terminate = callable.index
						}
					}

					const member: MacroMember = Object.freeze({
						name: group.name,
						field: -1,
						method: pick(callable),
						get: pick(group.get),
						let: pick(group.let),
						set: pick(group.set)
					})

					if (member.method >= 0 || member.get >= 0 || member.let >= 0 || member.set >= 0) {
						members.set(key, member)
					}
				} else if (callable !== undefined && callable.visibility !== "private") {
					const list = publicProcedures.get(key)

					if (list === undefined) {
						publicProcedures.set(key, [callable.index])
					} else {
						list.push(callable.index)
					}
				}
			} else if (symbol.kind === "variable" && module.instance && symbol.isPublic) {
				members.set(key, Object.freeze({ name: symbol.name, field: symbol.slot, method: -1, get: -1, let: -1, set: -1 }))
			}
		}

		const defaultAttribute = module.attributes.find(
			a => a.member !== undefined && a.name.toLowerCase() === "vb_usermemid" && a.value === "0"
		)

		return Object.freeze({
			index: module.index,
			name: module.name,
			key: module.key,
			kind: module.kind,
			error: module.error,
			explicit: module.explicit,
			optionBase: module.optionBase,
			compareText: module.compareText,
			privateModule: module.privateModule,
			compatible: module.compatible,
			vbaSupport: module.vbaSupport,
			instance: module.instance,
			predeclared: module.predeclared,
			slots: Object.freeze([...module.slots]),
			procedures: Object.freeze(module.procedures.map(p => p.index)),
			members,
			defaultMember: defaultAttribute?.member?.toLowerCase(),
			initialize,
			terminate,
			implements: Object.freeze([...module.implements])
		})
	})

	return Object.freeze({
		modules: Object.freeze(modules),
		procedures: Object.freeze(procedures),
		constants: Object.freeze(project.constants),
		names: Object.freeze(project.names),
		argNames: Object.freeze(project.argNames.map(list => Object.freeze([...list]))),
		types: Object.freeze(project.types),
		udts: Object.freeze(project.udts),
		publicProcedures,
		findings: Object.freeze(project.findings)
	})
}

// A procedure of a module that did not compile: listed with its signature, without code.
function stub(project: ResolvedProject, proc: ProcSym): MacroProcedure {
	const decl = proc.decl
	const variant = project.scalarType("variant")

	return Object.freeze({
		index: proc.index,
		module: proc.module,
		name: decl.name,
		key: decl.key,
		kind: decl.kind,
		visibility: proc.visibility,
		params: proc.params,
		returnType: proc.resolved ? proc.returnType : variant,
		slots: Object.freeze(
			proc.params.map((param): MacroSlot =>
				Object.freeze({
					name: param.name,
					key: param.key,
					kind: "param",
					type: param.type,
					byRef: param.byRef && !param.paramArray
				})
			)
		),
		returnSlot: -1,
		code: new Int32Array(0),
		statements: new Int32Array(0),
		line: decl.line,
		endLine: decl.endLine
	})
}
