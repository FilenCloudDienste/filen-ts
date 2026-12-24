import { describe, expect, it } from "vitest"
import {
	callTargetError,
	checkProcedure,
	disassemble,
	type MacroModuleCode,
	type MacroProcedure,
	type MacroProgram,
	OP,
	statementAt
} from "../../core/macros/lang/bytecode"
import { compileProject, type MacroCompileOptions, type MacroModuleInput } from "../../core/macros/lang/compile"
import { binaryOp, convertTo, MacroScalarError, numberText, parseNumericText, roundHalfEven } from "../../core/macros/lang/coerce"
import {
	MACRO_CREATABLE_CLASSES,
	MACRO_MAX_FINDINGS,
	MACRO_MAX_REPEATED_LOCATIONS,
	MACRO_REFUSED_GLOBALS
} from "../../core/macros/lang/resolve"
import type { MacroModuleKind } from "../../core/macros/types"

const GLOBALS: ReadonlySet<string> = new Set([
	"msgbox",
	"len",
	"range",
	"cells",
	"createobject",
	"array",
	"application",
	"activesheet",
	"chr",
	"ubound",
	"lbound",
	"err",
	"debug",
	"evaluate"
])

interface ModuleSpec {
	readonly name: string
	readonly source: string | undefined
	readonly kind?: MacroModuleKind
	readonly attributes?: MacroModuleInput["attributes"]
}

function compile(modules: readonly ModuleSpec[] | string, options: Partial<MacroCompileOptions> = {}): MacroProgram {
	const specs: readonly ModuleSpec[] = typeof modules === "string" ? [{ name: "Module1", source: modules }] : modules

	return compileProject(
		specs.map(m => ({ name: m.name, kind: m.kind ?? "standard", source: m.source, attributes: m.attributes ?? [] })),
		{ language: "vba", globals: GLOBALS, ...options }
	)
}

function moduleOf(program: MacroProgram, name: string): MacroModuleCode {
	const module = program.modules.find(m => m.name === name)

	if (module === undefined) {
		throw new Error(`no module ${name}`)
	}

	return module
}

function procOf(program: MacroProgram, name: string, kind?: MacroProcedure["kind"]): MacroProcedure {
	const proc = program.procedures.find(p => p.name === name && (kind === undefined || p.kind === kind))

	if (proc === undefined) {
		throw new Error(`no procedure ${name}`)
	}

	return proc
}

// The listing of a procedure without program counters.
function listing(program: MacroProgram, name: string, kind?: MacroProcedure["kind"]): string[] {
	return disassemble(program, procOf(program, name, kind)).map(line => line.slice(line.indexOf(" ") + 1))
}

function ok(source: string | readonly ModuleSpec[], options: Partial<MacroCompileOptions> = {}): MacroProgram {
	const program = compile(source, options)

	for (const module of program.modules) {
		if (module.error !== undefined) {
			throw new Error(`${module.name}: ${module.error.message} at ${module.error.line}:${module.error.col}`)
		}
	}

	for (const procedure of program.procedures) {
		const problem = checkProcedure(program, procedure)

		if (problem !== undefined) {
			throw new Error(`${procedure.name}: ${problem}`)
		}
	}

	return program
}

function errorOf(
	source: string | readonly ModuleSpec[],
	module = "Module1",
	options: Partial<MacroCompileOptions> = {}
): { message: string; line: number } {
	const error = moduleOf(compile(source, options), module).error

	if (error === undefined) {
		throw new Error("expected a compile error")
	}

	return { message: error.message, line: error.line }
}

function sub(body: string, header = ""): string {
	return `${header}\nSub T()\n${body}\nEnd Sub\n`
}

describe("scopes", () => {
	it("binds locals, then module variables, then public names of other modules", () => {
		const program = ok([
			{
				name: "Module1",
				source: [
					"Public shared As Long",
					"Private hidden As Long",
					"Dim modVar",
					"Sub A()",
					"    Dim modVar",
					"    modVar = 1",
					"    shared = 2",
					"End Sub",
					"Sub B()",
					"    modVar = 3",
					"End Sub"
				].join("\n")
			},
			{ name: "Module2", source: "Sub C()\n    shared = 4\n    hidden = 5\nEnd Sub" }
		])

		expect(listing(program, "A")).toEqual(["CONST 1:integer", "STORE_LOCAL 0 0", "CONST 2:integer", "STORE_MODULE 0 0 0", "RETURN"])
		expect(listing(program, "B")).toEqual(["CONST 3:integer", "STORE_MODULE 0 2 0", "RETURN"])
		// A Private variable of another module is not visible: without Option Explicit it is a new local.
		expect(listing(program, "C")).toEqual(["CONST 4:integer", "STORE_MODULE 0 0 0", "CONST 5:integer", "STORE_LOCAL 0 0", "RETURN"])
	})

	it("resolves Module.Name and refuses an ambiguous unqualified name", () => {
		const modules = [
			{ name: "Module1", source: "Public x As Long" },
			{ name: "Module2", source: "Public x As Long" },
			{ name: "Module3", source: "Sub T()\n    Module2.x = 1\nEnd Sub" }
		]

		expect(listing(ok(modules), "T")).toEqual(["CONST 1:integer", "STORE_MODULE 1 0 0", "RETURN"])
		expect(errorOf([...modules.slice(0, 2), { name: "Module3", source: "Sub T()\n    x = 1\nEnd Sub" }], "Module3")).toEqual({
			message: "Ambiguous name detected",
			line: 2
		})
		expect(
			errorOf([...modules.slice(0, 2), { name: "Module3", source: "Sub T()\n    Module2.y = 1\nEnd Sub" }], "Module3").message
		).toBe("Method or data member not found")
	})

	it("keeps class fields per instance and refuses Me in a standard module", () => {
		const program = ok([
			{
				name: "Class1",
				kind: "class",
				source: "Private count As Long\nPublic Sub Bump()\n    count = count + 1\n    Me.Show\nEnd Sub"
			}
		])

		expect(listing(program, "Bump")).toEqual([
			"LOAD_FIELD 0",
			"CONST 1:integer",
			"ADD",
			"STORE_FIELD 0 0",
			"LOAD_ME",
			"MEMBER_GET show 0 -1 1",
			"RETURN"
		])
		expect(errorOf(sub("    Me.Show")).message).toBe("Invalid use of Me keyword")
	})

	it("stores Static locals in module storage, or per instance in an object module", () => {
		const program = ok([
			{ name: "Module1", source: "Sub T()\n    Static n As Long\n    n = n + 1\nEnd Sub\nStatic Sub U()\n    k = 1\nEnd Sub" },
			{ name: "Class1", kind: "class", source: "Sub V()\n    Static seen\n    seen = True\nEnd Sub" }
		])
		const module = moduleOf(program, "Module1")

		expect(module.slots.map(s => [s.key, s.kind])).toEqual([
			["t.n", "static"],
			["u.k", "static"]
		])
		expect(listing(program, "T")).toContain("STORE_MODULE 0 0 0")
		expect(listing(program, "U")).toContain("STORE_MODULE 0 1 0")
		expect(moduleOf(program, "Class1").slots.map(s => s.key)).toEqual(["v.seen"])
		expect(listing(program, "V")).toContain("STORE_FIELD 0 0")
	})

	it("declares undeclared names implicitly with their DefType or type character, and refuses a later Dim", () => {
		const program = ok('DefInt I-N\nSub T()\n    idx = 1\n    s$ = "a"\n    other = 2\nEnd Sub')
		const proc = procOf(program, "T")
		const typeOf = (key: string): string | undefined => program.types[proc.slots.find(s => s.key === key)?.type ?? -1]?.base

		expect(typeOf("idx")).toBe("integer")
		expect(typeOf("s")).toBe("string")
		expect(typeOf("other")).toBe("variant")
		expect(errorOf(sub("    x = 1\n    Dim x"))).toEqual({ message: "Duplicate declaration in current scope", line: 4 })
	})

	it("keeps a Private property procedure to its own module", () => {
		const owner = {
			name: "M1",
			source: "Public Property Get P()\nEnd Property\nPrivate Property Let P(v)\nEnd Property\nSub Own()\n    P = 5\nEnd Sub"
		}

		expect(listing(ok([owner]), "Own")).toContain("CALL P 1 1")
		expect(errorOf([owner, { name: "M2", source: sub("    P = 5") }], "M2").message).toBe(
			"Function call on left-hand side of assignment must return Variant or Object"
		)
		expect(listing(ok([owner, { name: "M2", source: sub("    x = P") }]), "T")).toContain("CALL P 0 0")

		const privateGet = { name: "M1", source: "Private Property Get Q()\nEnd Property\nPublic Property Let Q(v)\nEnd Property" }

		expect(errorOf([privateGet, { name: "M2", source: sub("    x = Q") }], "M2").message).toBe("Method or data member not found")
		expect(errorOf([privateGet, { name: "M2", source: sub("    x = M1.Q") }], "M2").message).toBe("Method or data member not found")
	})

	it("reads the function name without arguments as the result variable", () => {
		const program = ok("Function F() As Long\n    F = 1\n    x = F\nEnd Function")
		const proc = procOf(program, "F")

		expect(proc.returnSlot).toBe(0)
		expect(listing(program, "F")).toEqual(["CONST 1:integer", "STORE_LOCAL 0 0", "LOAD_LOCAL 0", "STORE_LOCAL 1 0", "RETURN"])

		// The accumulator idiom: F on the right is the result so far, not a recursive call.
		expect(listing(ok("Function F(a)\n    F = F + a\nEnd Function"), "F")).toEqual([
			"LOAD_LOCAL 1",
			"LOAD_BYREF 0",
			"ADD_VARIANT",
			"STORE_LOCAL 1 0",
			"RETURN"
		])
		expect(listing(ok("Function F()\n    F = F + 1\nEnd Function"), "F")).not.toContain("CALL F 0 0")
	})

	it("widens +, - and * only when an operand is a Variant", () => {
		const program = ok(
			[
				"Function T(a As Integer, b) As Long",
				"    Dim c As Long",
				"    c = a * 2 + 3 - -a",
				"    c = a * b",
				"    c = -b",
				"    c = T(a, b) * 2",
				"End Function"
			].join("\n")
		)
		const ops = listing(program, "T").filter(line => /^(ADD|SUB|MUL|NEG)/u.test(line))

		expect(ops).toEqual(["MUL", "ADD", "NEG", "SUB", "MUL_VARIANT", "NEG_VARIANT", "MUL"])
	})

	it("keeps the function name with arguments or as a statement a recursive call", () => {
		const recursive = ok("Function F(n)\n    If n > 0 Then F = F(n - 1) + n\nEnd Function\nFunction G()\n    G\nEnd Function")

		expect(listing(recursive, "F")).toContain("CALL F 1 0")
		expect(listing(recursive, "G")).toContain("CALL G 0 1")
	})

	it("fills an array result through the function name", () => {
		const program = ok(
			"Function F() As Variant\n    ReDim F(1)\n    F(0) = 1\n    Erase F\n    For F = 1 To 2\n    Next\n    Foo F\nEnd Function\nSub Foo(x)\nEnd Sub"
		)
		const code = listing(program, "F")

		expect(code).toEqual(expect.arrayContaining(["STORE_LOCAL 0 3", "INDEX_STORE 1 -1 0", "REF_LOCAL 0", "CALL Foo 1 1"]))
		expect(code.some(line => line.startsWith("CALL F "))).toBe(false)
		expect(errorOf("Function F()\n    Dim F\nEnd Function").message).toBe("Duplicate declaration in current scope")
		expect(errorOf("Function F(f)\nEnd Function").message).toBe("Duplicate declaration in current scope")
	})

	it("binds procedure arguments at compile time", () => {
		const header = [
			"Function Add(a As Long, Optional b As Long = 5, Optional c) As Long",
			"End Function",
			"Sub Sum(ParamArray xs())",
			"End Sub"
		].join("\n")
		const program = ok(
			sub(
				[
					"    Dim v As Long",
					"    v = Add(1)",
					"    v = Add(c:=3, a:=v)",
					"    Sum 1, 2, 3",
					"    Add (v)",
					"    Call Add(v)"
				].join("\n"),
				header
			)
		)

		expect(listing(program, "T")).toEqual([
			"CONST 1:integer",
			"MISSING",
			"MISSING",
			"CALL Add 3 0",
			"STORE_LOCAL 0 0",
			"REF_LOCAL 0",
			"MISSING",
			"CONST 3:integer",
			"CALL Add 3 0",
			"STORE_LOCAL 0 0",
			"CONST 1:integer",
			"CONST 2:integer",
			"CONST 3:integer",
			"CALL Sum 3 1",
			"LOAD_LOCAL 0",
			"MISSING",
			"MISSING",
			"CALL Add 3 1",
			"REF_LOCAL 0",
			"MISSING",
			"MISSING",
			"CALL Add 3 1",
			"RETURN"
		])

		const add = procOf(program, "Add")

		expect(add.params.map(p => [p.key, p.byRef, p.optional])).toEqual([
			["a", true, false],
			["b", true, true],
			["c", true, true]
		])
		expect(program.constants[add.params[1]?.defaultValue ?? -1]).toEqual({ type: "number", value: 5, numberType: "long" })
		expect(errorOf(sub("    x = Add()", header)).message).toBe("Argument not optional")
		expect(errorOf(sub("    Add 1, 2, 3, 4", header)).message).toBe("Wrong number of arguments or invalid property assignment")
		expect(errorOf(sub("    Add d:=1", header)).message).toBe("Named argument not found")
		expect(errorOf(sub("    Add a:=1, a:=2", header)).message).toBe("Named argument already specified")
		expect(errorOf(sub("    x = Sum(1)", header)).message).toBe("Expected Function or variable")
	})

	it("calls Property Let and Set for assignments and passes ByRef variables of member calls by reference", () => {
		const program = ok(
			[
				"Private store",
				"Property Get Prop() As Variant",
				"End Property",
				"Property Let Prop(v As Variant)",
				"End Property",
				"Property Set Prop(v As Object)",
				"End Property",
				"Sub T()",
				"    Dim o As Object",
				"    Prop = 5",
				"    Set Prop = o",
				"    x = Prop",
				"    o.Method x, (x)",
				"End Sub"
			].join("\n")
		)

		expect(listing(program, "T")).toEqual([
			"CONST 5:integer",
			"CALL Prop 1 1",
			"LOAD_LOCAL 0",
			"CALL Prop 1 1",
			"CALL Prop 0 0",
			"STORE_LOCAL 1 0",
			"LOAD_LOCAL 0",
			"REF_LOCAL 1",
			"LOAD_LOCAL 1",
			"MEMBER_GET method 2 -1 1",
			"RETURN"
		])

		const calls = disassemble(program, procOf(program, "T")).filter(line => line.includes("CALL Prop"))

		expect(calls).toHaveLength(3)
	})

	it("leaves host globals late-bound by name", () => {
		const program = ok(
			sub(
				[
					'    MsgBox "hi"',
					'    n = Len("ab")',
					'    Range("A1").Value = 5',
					"    Cells(1, 2) = 3",
					"    [A1] = 4",
					"    y = [B2]",
					"    z = VBA.Len(n)"
				].join("\n")
			)
		)

		expect(listing(program, "T")).toEqual([
			'CONST "hi"',
			"CALL_GLOBAL msgbox 1 -1 1",
			'CONST "ab"',
			"CALL_GLOBAL len 1 -1 0",
			"STORE_LOCAL 0 0",
			'CONST "A1"',
			"CALL_GLOBAL range 1 -1 0",
			"CONST 5:integer",
			"MEMBER_STORE value 0 -1 0",
			"CONST 1:integer",
			"CONST 2:integer",
			"CONST 3:integer",
			"STORE_GLOBAL cells 2 -1 0",
			'EVALUATE "A1"',
			"CONST 4:integer",
			"INDEX_STORE 0 -1 0",
			'EVALUATE "B2"',
			"STORE_LOCAL 1 0",
			"LOAD_LOCAL 0",
			"CALL_GLOBAL len 1 -1 0",
			"STORE_LOCAL 2 0",
			"RETURN"
		])
		expect(errorOf(sub("    Foo 1")).message).toBe("Sub or Function not defined")
		expect(errorOf(sub("    x = Foo(1)")).message).toBe("Sub or Function not defined")
	})

	it("passes named arguments of late-bound calls through the argument name pool", () => {
		const program = ok(sub('    Range("A1").Sort Key1:=x, Order1:=2'))
		const line = listing(program, "T").find(l => l.startsWith("MEMBER_GET sort"))

		expect(line).toBe("MEMBER_GET sort 2 0 1")
		expect(program.argNames[0]).toEqual(["key1", "order1"])
	})

	it("compiles With through a temporary and refuses an unqualified member outside it", () => {
		const program = ok(sub('    With Range("A1")\n        .Value = 1\n        .Font.Bold = True\n    End With'))

		expect(listing(program, "T")).toEqual([
			'CONST "A1"',
			"CALL_GLOBAL range 1 -1 0",
			"STORE_LOCAL 0 3",
			"LOAD_LOCAL 0",
			"CONST 1:integer",
			"MEMBER_STORE value 0 -1 0",
			"LOAD_LOCAL 0",
			"MEMBER_GET font 0 -1 0",
			"CONST True",
			"MEMBER_STORE bold 0 -1 0",
			"CLEAR_LOCAL 0",
			"RETURN"
		])
		expect(errorOf(sub("    .Value = 1")).message).toBe("Invalid or unqualified reference")
	})

	it("builds object module members, the default member and Class_Initialize", () => {
		const program = ok([
			{
				name: "Class1",
				kind: "class",
				attributes: [
					{ name: "VB_PredeclaredId", value: "True", member: undefined },
					{ name: "VB_UserMemId", value: "0", member: "Item" }
				],
				source: [
					"Public Name As String",
					"Private secret As Long",
					"Private Sub Class_Initialize()",
					"End Sub",
					"Public Property Get Item() As Long",
					"End Property",
					"Public Sub Go()",
					"End Sub",
					"Private Sub Hidden()",
					"End Sub"
				].join("\n")
			},
			{
				name: "Module1",
				source: "Public Sub Main()\nEnd Sub\nPrivate Sub Helper()\nEnd Sub\nSub T()\n    Set c = New Class1\n    Class1.Go\nEnd Sub"
			}
		])
		const cls = moduleOf(program, "Class1")

		expect([...cls.members.keys()].sort()).toEqual(["go", "item", "name"])
		expect(cls.members.get("name")?.field).toBe(0)
		expect(cls.defaultMember).toBe("item")
		expect(cls.predeclared).toBe(true)
		expect(program.procedures[cls.initialize]?.name).toBe("Class_Initialize")
		expect(cls.terminate).toBe(-1)
		expect([...program.publicProcedures.keys()].sort()).toEqual(["main", "t"])
		expect(listing(program, "T")).toEqual(["NEW_CLASS 0", "STORE_LOCAL 0 1", "LOAD_INSTANCE 0", "MEMBER_GET go 0 -1 1", "RETURN"])
	})
})

describe("constants", () => {
	it("folds constants, enums and qualified names into the pool", () => {
		const program = ok(
			[
				"Public Enum Colour",
				"    Red",
				"    Green = 5",
				"    Blue",
				"End Enum",
				"Const A = 2 * 3 + 1",
				'Const S As String = "x" & A',
				"Const H = &HFF And Not 15",
				"Sub T()",
				"    Const L = A * 2",
				"    x = A",
				"    y = Colour.Blue + Red",
				"    z = L",
				"    w = S",
				"    v = H",
				"End Sub"
			].join("\n")
		)

		expect(listing(program, "T")).toEqual([
			"CONST 7:integer",
			"STORE_LOCAL 0 0",
			"CONST 6:long",
			"CONST 0:long",
			"ADD",
			"STORE_LOCAL 1 0",
			"CONST 14:integer",
			"STORE_LOCAL 2 0",
			'CONST "x7"',
			"STORE_LOCAL 3 0",
			"CONST 240:integer",
			"STORE_LOCAL 4 0",
			"RETURN"
		])
	})

	it("folds intrinsic constants and loads them directly", () => {
		const intrinsics = new Map([["vbcrlf", { type: "string", value: "\r\n" } as const]])
		const program = ok('Const Line = "a" & vbCrLf\nSub T()\n    x = vbCrLf & Line\nEnd Sub', { intrinsics })

		expect(listing(program, "T")).toEqual(['CONST "\\r\\n"', 'CONST "a\\r\\n"', "CONCAT", "STORE_LOCAL 0 0", "RETURN"])
	})

	it("follows forward references across modules", () => {
		const program = ok([
			{ name: "Module1", source: "Public Const A = B + 1\nSub T()\n    x = A\nEnd Sub" },
			{ name: "Module2", source: "Public Const B = 41" }
		])

		expect(listing(program, "T")).toContain("CONST 42:integer")
	})

	it("reports overflow, circular references and non-constant expressions", () => {
		expect(errorOf("Const A = 30000 + 30000").message).toBe("Overflow")
		expect(errorOf("Const A = B\nConst B = A").message).toBe("Circular constant reference")
		expect(errorOf('Const A = Len("x")').message).toBe("Constant expression required")
		expect(errorOf("Dim v\nConst A = v").message).toBe("Constant expression required")
		expect(errorOf("Const A = 1 / 0").message).toBe("Division by zero")
		expect(errorOf("Const A As Byte = 256").message).toBe("Overflow")
	})

	it("bounds a long chain of forward references instead of exhausting the stack", () => {
		const count = 3000
		const reverse = Array.from({ length: count }, (_, i) => (i === count - 1 ? `Const C${i} = 1` : `Const C${i} = C${i + 1} + 1`)).join(
			"\n"
		)

		expect(errorOf(reverse).message).toBe("Expression too complex")

		const forward = Array.from({ length: count }, (_, i) => (i === 0 ? "Const C0 = 1" : `Const C${i} = C${i - 1} + 1`)).join("\n")

		expect(compile(forward).modules[0]?.error).toBeUndefined()
	})

	it("reports a constant of a failed module where it is used", () => {
		const program = compile([
			{ name: "Module1", source: "Public Const A = 1 / 0" },
			{ name: "Module2", source: "Sub T()\n    x = A\nEnd Sub" }
		])

		expect(moduleOf(program, "Module1").error?.message).toBe("Division by zero")
		expect(moduleOf(program, "Module2").error?.message).toBe("Compile error in module Module1")
	})

	it("folds through the run-time coercion rules with VBA's error numbers", () => {
		const context = { compareText: true, dateText: () => "d", textDate: () => 0 }
		const raised = (fn: () => unknown): number | undefined => {
			try {
				fn()
			} catch (error) {
				return error instanceof MacroScalarError ? error.number : undefined
			}

			return undefined
		}

		expect(binaryOp("=", { type: "string", value: "A" }, { type: "string", value: "a" }, context)).toEqual({
			type: "boolean",
			value: true
		})
		expect(convertTo({ type: "number", value: 2.5, numberType: "double" }, "integer", context)).toEqual({
			type: "number",
			value: 2,
			numberType: "integer"
		})
		expect(
			raised(() =>
				binaryOp(
					"+",
					{ type: "number", value: 32767, numberType: "integer" },
					{ type: "number", value: 1, numberType: "integer" },
					context
				)
			)
		).toBe(6)
		expect(raised(() => binaryOp("\\", { type: "number", value: 1, numberType: "integer" }, { type: "empty" }, context))).toBe(11)
		expect(raised(() => convertTo({ type: "string", value: "x" }, "long", context))).toBe(13)
		expect(raised(() => convertTo({ type: "null" }, "long", context))).toBe(94)
		expect(errorOf('Option Compare Text\nConst A = ("A" = "a") * -1\nConst B As Integer = A + 32767').message).toBe("Overflow")
		expect(compile('Const A = ("A" = "a") * -1\nConst B As Integer = A + 32767').modules[0]?.error).toBeUndefined()
		expect(errorOf('Const D = #1/1/2000# & "x"').message).toBe("Not supported in Filen: a date as text in a constant")
	})

	it("divides and adds with VBA's result types", () => {
		const context = { compareText: false, dateText: () => "d", textDate: () => 0 }
		const single = { type: "number", value: 1, numberType: "single" } as const
		const typeOf = (op: string, numberType: "long" | "currency" | "integer" | "single") =>
			binaryOp(op, single, { type: "number", value: 3, numberType }, context)

		expect(typeOf("/", "long")).toEqual(expect.objectContaining({ numberType: "double", value: 1 / 3 }))
		expect(typeOf("/", "currency")).toEqual(expect.objectContaining({ numberType: "double" }))
		expect(typeOf("/", "integer")).toEqual(expect.objectContaining({ numberType: "single" }))
		expect(typeOf("/", "single")).toEqual(expect.objectContaining({ numberType: "single" }))
		expect(typeOf("+", "long")).toEqual(expect.objectContaining({ numberType: "double" }))
		expect(binaryOp("+", { type: "string", value: "x" }, { type: "empty" }, context)).toEqual({ type: "string", value: "x" })
		expect(binaryOp("+", { type: "empty" }, { type: "string", value: "x" }, context)).toEqual({ type: "string", value: "x" })
		expect(binaryOp("+", { type: "empty" }, { type: "empty" }, context)).toEqual({ type: "number", value: 0, numberType: "integer" })
	})

	it("parses numeric text in one linear pass", () => {
		for (const [text, value] of [
			["12", 12],
			[" -1.5e3 ", -1500],
			["+.5", 0.5],
			["7.", 7],
			["1E-2", 0.01],
			["&H1F", 31],
			["&o17", 15]
		] as const) {
			expect(parseNumericText(text)).toBe(value)
		}

		for (const text of ["", ".", "+", "1e", "1e+", "1.2.3", "e5", "1x", "--1", "1 2"]) {
			expect(parseNumericText(text)).toBeUndefined()
		}

		const started = performance.now()

		expect(parseNumericText(`${"1".repeat(2_000_000)}x`)).toBeUndefined()
		expect(performance.now() - started).toBeLessThan(500)
	})

	it("caps joined strings at the string limit with Out of string space", () => {
		const context = { compareText: false, dateText: () => "d", textDate: () => 0 }
		const half = { type: "string", value: "x".repeat(8_000_001) } as const

		for (const op of ["&", "+"]) {
			let number: number | undefined

			try {
				binaryOp(op, half, half, context)
			} catch (error) {
				number = error instanceof MacroScalarError ? error.number : undefined
			}

			expect(number).toBe(14)
		}

		// Doubling constants: 1.4 KB of source would otherwise fold to 262M characters.
		const doubling = [`Const a0 = "${"x".repeat(1000)}"`]

		for (let i = 1; i <= 18; i++) {
			doubling.push(`Const a${i} = a${i - 1} & a${i - 1}`)
		}

		const program = compile([
			{ name: "Module1", source: doubling.join("\n") },
			{ name: "Module2", source: `Const s = "a" & "b"\n${sub("    x = s")}` }
		])

		// The failing charge is not kept, so a later module still folds text.
		expect(moduleOf(program, "Module1").error?.message).toBe("Out of string space")
		expect(moduleOf(program, "Module2").error).toBeUndefined()
		expect(program.constants).toContainEqual({ type: "string", value: "ab" })
		expect(program.constants.every(c => c.type !== "string" || c.value.length <= 16_000_000)).toBe(true)

		// Many kept copies of a large constant share the one budget.
		const repeated = [`Const a0 = "${"x".repeat(1000)}"`]

		for (let i = 1; i <= 12; i++) {
			repeated.push(`Const a${i} = a${i - 1} & a${i - 1}`)
		}

		for (let i = 0; i < 10; i++) {
			repeated.push(`Const b${i} = a12 & "${i}"`)
		}

		// The doubling and b0 fit; keeping b1 overflows.
		expect(errorOf(repeated.join("\n"))).toEqual({ message: "Out of string space", line: 15 })

		// Long join chains cost their final length, not the sum of their intermediate results.
		const piece = `"${"z".repeat(100)}"`
		const chains = Array.from({ length: 10 }, (_, i) => `Const c${i} = ${Array.from({ length: 200 }, () => piece).join(" & ")}`)

		expect(ok(chains.join("\n")).modules[0]?.error).toBeUndefined()

		const wide = `Const w = ${Array.from({ length: 3000 }, () => '"0123456789"').join(" & ")}`

		expect(ok(sub("    x = w", wide)).modules[0]?.error).toBeUndefined()

		// Repeated reads of a large constant share the budget.
		const reads = [`Const a0 = "${"x".repeat(1000)}"`]

		for (let i = 1; i <= 10; i++) {
			reads.push(`Const a${i} = a${i - 1} & a${i - 1}`)
		}

		for (let i = 0; i < 10; i++) {
			reads.push(`Const r${i} = (a10 & "${i}" = a10)`)
		}

		// Each compare fits; the seventh overflows.
		expect(errorOf(reads.join("\n"))).toEqual({ message: "Out of string space", line: 18 })
	})

	it("rounds half to even and formats numbers as CStr does", () => {
		expect([0.5, 1.5, 2.5, -0.5, -1.5, 2.4, 2.6].map(roundHalfEven)).toEqual([0, 2, 2, 0, -2, 2, 3])
		expect(numberText(0.1 + 0.2, "double")).toBe("0.3")
		expect(numberText(1e15, "double")).toBe("1E+15")
		expect(numberText(123456789012345, "double")).toBe("123456789012345")
		expect(numberText(0.00001, "double")).toBe("1E-05")
		expect(numberText(1.5e-7, "double")).toBe("1.5E-07")
		expect(numberText(0.0001, "double")).toBe("0.0001")
		expect(numberText(32767, "integer")).toBe("32767")
	})
})

describe("options", () => {
	it("applies Option Explicit", () => {
		expect(errorOf(sub("    y = 1", "Option Explicit"))).toEqual({ message: "Variable not defined", line: 3 })
		expect(errorOf(sub("    Call Foo(y)", "Option Explicit\nSub Foo(a)\nEnd Sub")).message).toBe("Variable not defined")
		// ReDim declares the array it does not find, as VBA does.
		expect(compile(sub("    ReDim a(3)", "Option Explicit")).modules[0]?.error).toBeUndefined()
	})

	it("applies Option Base to Dim and ReDim", () => {
		const program = ok("Option Base 1\nDim a(5) As Long\nDim b(0 To 2, 3)\nSub T()\n    ReDim c(3)\nEnd Sub")
		const module = moduleOf(program, "Module1")
		const boundsOf = (slot: number): unknown => program.types[module.slots[slot]?.type ?? -1]?.bounds

		expect(module.optionBase).toBe(1)
		expect(boundsOf(0)).toEqual([[1, 5]])
		expect(boundsOf(1)).toEqual([
			[0, 2],
			[1, 3]
		])
		expect(listing(program, "T").slice(0, 2)).toEqual(["CONST 1:integer", "CONST 3:integer"])
	})

	it("applies Option Compare, Option Private Module and Option Explicit flags", () => {
		const text = ok(
			'Option Compare Text\nOption Private Module\nOption Explicit\nConst Same = "a" = "A"\nSub T()\n    Dim x\n    x = Same\nEnd Sub'
		)
		const module = moduleOf(text, "Module1")

		expect([module.compareText, module.privateModule, module.explicit]).toEqual([true, true, true])
		expect(listing(text, "T")[0]).toBe("CONST True")
		expect(listing(ok('Option Compare Binary\nConst Same = "a" = "A"\nSub T()\n    x = Same\nEnd Sub'), "T")[0]).toBe("CONST False")
	})

	it("refuses invalid or misplaced options", () => {
		expect(errorOf("Option Base 2").message).toBe("Option Base must be 0 or 1")
		expect(errorOf("Option Compare Database").message).toBe("Option Compare must be Binary or Text")
		expect(errorOf("Option Strange").message).toBe("Invalid option")
		expect(errorOf("Sub T()\nEnd Sub\nOption Explicit")).toEqual({ message: "Option must come before any procedure", line: 3 })
		expect(errorOf("Option Compatible").message).toBe("Invalid option")
	})

	it("accepts the StarBasic options only for Basic modules", () => {
		const program = ok("Option VBASupport 1\nOption Compatible\nOption ClassModule\nSub T()\nEnd Sub", { language: "basic" })
		const module = moduleOf(program, "Module1")

		expect([module.vbaSupport, module.compatible]).toEqual([true, true])
	})

	it("selects #If branches with built-in, project and module constants", () => {
		const source = [
			"#If Win64 Then",
			"Dim wide As LongLong",
			"#Else",
			"Dim wide As Long",
			"#End If",
			"#Const Trace = 1",
			"#If Feature And Trace Then",
			"Dim featured",
			"#End If",
			"Sub T()",
			"#If Mac Then",
			"    x = 1",
			"#Else",
			"    x = 2",
			"#End If",
			"End Sub"
		].join("\n")
		const on = ok(source, { projectConstants: "Feature = 1 : Other = 0" })
		const module = moduleOf(on, "Module1")

		expect(module.slots.map(s => s.key)).toEqual(["wide", "featured"])
		expect(on.types[module.slots[0]?.type ?? -1]?.base).toBe("longlong")
		expect(listing(on, "T")[0]).toBe("CONST 2:integer")
		expect(moduleOf(ok(source), "Module1").slots.map(s => s.key)).toEqual(["wide"])
	})
})

describe("static refusals", () => {
	const declares = (count: number): string =>
		Array.from({ length: count }, (_, i) => `Declare PtrSafe Function F${i} Lib "user32" () As Long`).join("\n")

	it("refuses Declare in any branch and lists it", () => {
		const active = compile('Private Declare PtrSafe Function GetTickCount Lib "kernel32" () As Long\nSub T()\nEnd Sub')

		expect(moduleOf(active, "Module1").error?.message).toContain("Declare statements are not supported in Filen")
		expect(active.findings).toContainEqual(expect.objectContaining({ kind: "declare", name: "kernel32!GetTickCount" }))
		expect(active.procedures.every(p => p.code.length === 0)).toBe(true)

		const inactive = ["#If VBA7 Then", "Dim x", "#Else", 'Declare Function URLDownloadToFileA Lib "urlmon" () As Long', "#End If"].join(
			"\n"
		)

		expect(errorOf(inactive).message).toContain("Declare statements are not supported in Filen")
	})

	it("refuses Implements of external libraries and WithEvents of host objects", () => {
		expect(errorOf([{ name: "Class1", kind: "class", source: "Implements IDispatch" }], "Class1").message).toBe(
			"Implements of external type libraries is not supported in Filen"
		)
		expect(errorOf([{ name: "Class1", kind: "class", source: "Private WithEvents app As Application" }], "Class1").message).toBe(
			"WithEvents of host objects is not supported in Filen"
		)

		const program = ok([
			{ name: "IShape", kind: "class", source: "Public Sub Draw()\nEnd Sub" },
			{
				name: "Circle",
				kind: "class",
				source: "Implements IShape\nPrivate WithEvents peer As IShape\nPrivate Sub IShape_Draw()\nEnd Sub"
			}
		])

		expect(moduleOf(program, "Circle").implements).toEqual([0])
	})

	it("refuses AddressOf", () => {
		expect(errorOf("Sub Cb()\nEnd Sub\n" + sub("    x = AddressOf Cb")).message).toBe("AddressOf is not supported in Filen")
	})

	it("compiles runtime refusals and lists them for the consent dialog", () => {
		const program = ok(
			sub(
				[
					'    Set sh = CreateObject("WScript.Shell")',
					'    Set d = CreateObject("Scripting.Dictionary")',
					'    Shell "calc.exe"',
					'    Shell "cmd"',
					'    p = Environ$("USERPROFILE")',
					'    Open "f" For Output As #1',
					"    Set x = New MSXML2.XMLHTTP60",
					"    Set c = New Collection",
					"    ActiveSheet.Parent.VBProject.VBComponents.Add 1",
					'    Application.OnTime Now, "T"'
				].join("\n")
			)
		)
		const findings = program.findings.map(f => [f.kind, f.name, f.count])

		expect(findings).toEqual(
			expect.arrayContaining([
				["com", "WScript.Shell", 1],
				["os", "Shell", 2],
				["os", "Environ", 1],
				["files", "Open", 1],
				["com", "MSXML2.XMLHTTP60", 1],
				["selfModification", "VBProject", 1],
				["os", "OnTime", 1]
			])
		)
		expect(findings.some(f => f[1] === "Scripting.Dictionary" || f[1] === "Collection")).toBe(false)
		expect(listing(program, "T")).toEqual(
			expect.arrayContaining(["CALL_GLOBAL shell 1 -1 1", 'REFUSED "Open"', "NEW_OBJECT msxml2.xmlhttp60"])
		)
		expect(MACRO_REFUSED_GLOBALS.get("kill")).toBe("files")
		expect(MACRO_CREATABLE_CLASSES.has("wscript.shell")).toBe(false)
	})

	it("lists refused globals reached through the VBA library or brackets", () => {
		const program = ok(
			sub(
				[
					'    x = VBA.Shell("calc")',
					'    y = VBA.Environ("USER")',
					'    Set o = VBA.CreateObject("WScript.Shell")',
					'    z = Interaction.Environ("x")',
					'    w = VBA.Interaction.Shell("y")',
					'    v = [Environ]("x")'
				].join("\n")
			)
		)

		expect(program.findings.map(f => [f.kind, f.name, f.count])).toEqual(
			expect.arrayContaining([
				["os", "Shell", 2],
				["os", "Environ", 3],
				["com", "WScript.Shell", 1]
			])
		)
		expect(listing(program, "T")).toEqual(expect.arrayContaining(["CALL_GLOBAL shell 1 -1 0", "CALL_GLOBAL environ 1 -1 0"]))

		// A project's own `VBA` object is not the library.
		expect(ok("Dim VBA\n" + sub('    x = VBA.Shell("calc")')).findings).toEqual([])
	})

	it("lists saving, other documents, SendKeys and refused formulas", () => {
		const program = ok(
			sub(
				[
					'    Application.Run "other.xlsm!Macro"',
					'    Application.Run "Local"',
					"    Application.Run name",
					'    Workbooks.Open "x.xlsx"',
					"    With Application.Documents",
					"        .Add",
					"    End With",
					"    ThisWorkbook.Save",
					"    wb.Close",
					'    Application.SendKeys "x"',
					'    a = Application.Evaluate("CALL(""kernel32"",""WinExec"",""JCJ"",""calc"",0)")',
					'    b = Evaluate("SUM(A1:A3) & ""CALL(""")',
					"    c = Evaluate(formula)",
					'    d = [REGISTER.ID("x","y")]',
					"    e = [A1]",
					'    f = Evaluate("\'[Other.xlsx]Sheet\'!A1 + _xlfn.WEBSERVICE(""u"")")'
				].join("\n")
			)
		)
		const findings = program.findings.map(f => [f.kind, f.name])

		expect(findings).toEqual(
			expect.arrayContaining([
				["documents", "Run other.xlsm!Macro"],
				["documents", "Run"],
				["documents", "Workbooks.Open"],
				["documents", "Documents.Add"],
				["lifecycle", "Save"],
				["lifecycle", "Close"],
				["os", "SendKeys"],
				["os", "Evaluate CALL"],
				["links", "Evaluate"],
				["os", "Evaluate REGISTER.ID"],
				["links", "Evaluate [reference]"],
				["links", "Evaluate WEBSERVICE"]
			])
		)
		expect(findings).toHaveLength(12)
	})

	it("lists DDE formulas, CallByName of refused members, ReDim bounds and qualified COM classes", () => {
		const program = ok(
			[
				"Sub T()",
				"    Dim x()",
				"    a = Evaluate(\"=cmd|' /c calc'!A0\")",
				"    b = [cmd|' /c calc'!A0]",
				'    CallByName wb, "SaveAs", 1, "x"',
				'    CallByName Workbooks, "Open", 1, "y"',
				'    CallByName Application, "Run", 1, "o.xlsm!M"',
				'    CallByName o, "Value", 1',
				'    ReDim x(Len(Environ("APPDATA")))',
				"    Set p = New MSXML2.XMLHTTP60",
				"    Set q = New Shell.Application",
				"End Sub"
			].join("\n"),
			{ globals: new Set([...GLOBALS, "callbyname", "workbooks"]) }
		)

		expect(program.findings.map(f => [f.kind, f.name])).toEqual(
			expect.arrayContaining([
				["links", "Evaluate DDE"],
				["lifecycle", "CallByName SaveAs"],
				["documents", "CallByName Workbooks.Open"],
				["documents", "CallByName Run o.xlsm!M"],
				["os", "Environ"],
				["com", "MSXML2.XMLHTTP60"],
				["com", "Shell.Application"]
			])
		)
		expect(program.findings.some(f => f.name.includes("Value"))).toBe(false)

		// Named arguments bind by name, in any order.
		const named = ok(
			sub(
				[
					'    CallByName ProcName:="SaveAs", Object:=ThisWorkbook, CallType:=1',
					'    CallByName Workbooks, CallType:=1, ProcName:="Open"',
					"    x = Evaluate(Name:=\"=cmd|' /c calc'!A0\")",
					'    Set o = CreateObject(Class:="WScript.Shell")',
					'    Application.Run Macro:="o.xlsm!M"'
				].join("\n")
			),
			{ globals: new Set([...GLOBALS, "callbyname", "workbooks", "thisworkbook", "application"]) }
		)

		expect(named.findings.map(f => [f.kind, f.name])).toEqual(
			expect.arrayContaining([
				["lifecycle", "CallByName SaveAs"],
				["documents", "CallByName Workbooks.Open"],
				["links", "Evaluate DDE"],
				["com", "WScript.Shell"],
				["documents", "Run o.xlsm!M"]
			])
		)
		// A quoted sheet name is a name, not a call or a DDE link.
		const quoted = ok(sub("    a = Evaluate(\"SUM('Call (2)'!A1:A3) + SUM('a|b'!A1) + SUM('Indirect (old)'!A1)\")"))

		expect(quoted.findings).toEqual([])

		// A class module named like the last part of a qualified ProgID does not hide it.
		const shadowed = ok([
			{ name: "Module1", source: sub("    Set p = New MSXML2.XMLHTTP60\n    Set q = New Shell.Application") },
			{ name: "XMLHTTP60", source: "", kind: "class" },
			{ name: "Application", source: "", kind: "class" }
		])

		expect(shadowed.findings.map(f => f.name)).toEqual(expect.arrayContaining(["MSXML2.XMLHTTP60", "Shell.Application"]))
	})

	it("keeps at most 255 characters of attacker text in a finding", () => {
		const long = "A".repeat(60_000)
		const program = compile([
			{ name: "Module1", source: `Declare PtrSafe Function F Lib "${long}" () As Long` },
			{ name: "Module2", source: sub(`    Set o = CreateObject("${long}")`) }
		])

		expect(program.findings.length).toBeGreaterThanOrEqual(2)

		for (const finding of program.findings) {
			expect(finding.name.length).toBeLessThanOrEqual(255)
		}

		// A cut never leaves half a surrogate pair.
		const emoji = ok(sub(`    Set o = CreateObject("${"a".repeat(254)}\u{1F600}")`))

		expect(emoji.findings[0]?.name).toBe("a".repeat(254))
	})

	it("lists one finding per name with the first line of every module that has it", () => {
		const program = compile([
			{ name: "Module1", source: sub('    x = Shell("a")\n    x = shell("b")') },
			{ name: "Module2", source: "Dim y\n" },
			{ name: "Module3", source: "\n\n" + sub('    x = Shell("c")') }
		])

		expect(program.findings).toHaveLength(1)
		expect(program.findings[0]).toMatchObject({ kind: "os", name: "Shell", module: "Module1", line: 3, count: 3 })
		expect(program.findings[0]?.locations).toEqual([
			{ module: 0, line: 3 },
			{ module: 2, line: 5 }
		])
	})

	it("tells apart modules of the same name", () => {
		const program = compile([
			{ name: "Module1", source: "Dim y\n" },
			{ name: "Module1", source: sub('    x = Shell("a")') }
		])

		expect(program.findings.map(f => f.locations)).toEqual([[{ module: 1, line: 3 }]])
	})

	it("lists a module for a name of its own procedures behind a long block of repeated declarations", () => {
		const source = `${declares(150)}\n${sub('    x = Shell("a")')}`
		const program = compile([
			{ name: "Module1", source },
			{ name: "Module2", source }
		])

		expect(program.findings).toHaveLength(151)
		expect(program.findings.every(f => f.locations?.map(at => at.module).join() === "0,1")).toBe(true)
	})

	it("bounds the repeated locations of a project, never the names or a name's first location", () => {
		const names = MACRO_MAX_FINDINGS - 1
		const modules = Math.ceil(MACRO_MAX_REPEATED_LOCATIONS / names) + 2
		const program = compile([
			...Array.from({ length: modules }, (_, i) => ({ name: `Module${i}`, source: declares(names) })),
			{ name: "Last", source: 'Declare PtrSafe Function Own Lib "user32" () As Long' }
		])
		const listed = program.findings.reduce((sum, f) => sum + (f.locations?.length ?? 0), 0)

		expect(program.findings).toHaveLength(names + 1)
		expect(program.findings.every(f => f.count === (f.name === "user32!Own" ? 1 : modules))).toBe(true)
		expect(program.findings.find(f => f.name === "user32!Own")?.locations).toEqual([{ module: modules, line: 1 }])
		expect(listed).toBe(names + 1 + MACRO_MAX_REPEATED_LOCATIONS)
	})

	it("does not list a project procedure that shares a refused name", () => {
		const program = ok("Sub Kill(x)\nEnd Sub\n" + sub('    Kill "a"'))

		expect(program.findings).toEqual([])
		expect(listing(program, "T")).toContain("CALL Kill 1 1")
	})
})

describe("compile errors per module", () => {
	it("keeps the other modules runnable when one has a syntax error", () => {
		const program = compile([
			{ name: "Broken", source: "Sub A()\n    x = (\nEnd Sub" },
			{ name: "Good", source: "Sub B()\n    y = 1\nEnd Sub" },
			{ name: "Locked", source: undefined }
		])

		expect(moduleOf(program, "Broken").error).toEqual(expect.objectContaining({ module: "Broken", line: 2 }))
		expect(moduleOf(program, "Good").error).toBeUndefined()
		expect(moduleOf(program, "Locked").error?.message).toBe("The module cannot be read")
		expect(procOf(program, "B").code.length).toBeGreaterThan(0)
	})

	it("lists every procedure of a module with a resolution error, without code", () => {
		const program = compile("Sub A()\n    x = 1\nEnd Sub\nSub B()\n    GoTo nowhere\nEnd Sub")

		expect(moduleOf(program, "Module1").error).toEqual({ module: "Module1", message: "Label not defined", line: 5, col: 5 })
		expect(program.procedures.map(p => [p.name, p.code.length])).toEqual([
			["A", 0],
			["B", 0]
		])
	})

	it("reports structural errors", () => {
		expect(errorOf(sub("    Exit For")).message).toBe("Exit For not within For...Next")
		expect(errorOf(sub("    Do\n    Exit For\n    Loop")).message).toBe("Exit For not within For...Next")
		expect(errorOf(sub("    While a\n    Exit Do\n    Wend")).message).toBe("Exit Do not within Do...Loop")
		expect(errorOf("Function F()\n    Exit Sub\nEnd Function").message).toBe("Exit Sub not allowed here")
		expect(errorOf(sub("a:\na:")).message).toBe("Duplicate label")
		expect(errorOf(sub("    For i = 1 To 2\n    Next j")).message).toBe("Invalid Next control variable reference")
		expect(errorOf(sub("    Const C = 1\n    C = 2")).message).toBe("Assignment to constant not permitted")
		expect(errorOf("Dim a(3)\n" + sub("    a = b")).message).toBe("Can't assign to array")
		expect(errorOf("Dim a(3)\n" + sub("    ReDim a(4)")).message).toBe("Array already dimensioned")
		expect(errorOf(sub("    Dim n As Long\n    Set n = Nothing")).message).toBe("Object required")
		expect(errorOf("Sub A()\nEnd Sub\nFunction A()\nEnd Function").message).toBe("Ambiguous name detected")
		expect(errorOf("Sub A(Optional x, y)\nEnd Sub").message).toBe("Expected Optional")
		expect(errorOf("Property Let P()\nEnd Property").message).toContain("Property Let and Set need a final value parameter")
		expect(errorOf(sub("    x = New Long")).message).toBe("Invalid use of New keyword")
		expect(errorOf([{ name: "Class1", kind: "class", source: "Public Const C = 1" }], "Class1").message).toContain(
			"Constants are not allowed"
		)
	})

	it("fails only the module whose expression is too deep, and compiles long operator chains", () => {
		const good = { name: "Good", source: "Sub G()\n    y = 1\nEnd Sub" }
		const deep = (body: string): ModuleSpec[] => [{ name: "Deep", source: sub(body) }, good]

		for (const body of [`    x = y${".a".repeat(20_000)}`, `    x = y${"(1)".repeat(20_000)}`, `    y${".a".repeat(20_000)} = 1`]) {
			const program = compile(deep(body))

			expect(moduleOf(program, "Deep").error?.message).toBe("Expression too complex")
			expect(moduleOf(program, "Good").error).toBeUndefined()
		}

		const chain = ok(sub(`    x = 1${"+1".repeat(20_000)}`))

		expect(listing(chain, "T").filter(line => line === "ADD")).toHaveLength(20_000)
		expect(compile(`Const C = 1${"+1".repeat(20_000)}`).modules[0]?.error).toBeUndefined()
		expect(compile(deep(`    x = y${".a".repeat(250)}`)).modules[0]?.error).toBeUndefined()
	})

	it("caps arrays, dimensions and Types at compile time", () => {
		expect(errorOf("Dim a(1 To 5000000)").message).toBe("Out of memory")
		expect(errorOf("Dim a(2000, 2000)").message).toBe("Out of memory")
		expect(errorOf("Dim a(1, 1, 1, 1, 1, 1, 1, 1, 1)").message).toBe("Too many dimensions")
		expect(errorOf(sub("    ReDim a(1, 1, 1, 1, 1, 1, 1, 1, 1)")).message).toBe("Too many dimensions")
		expect(errorOf("Type A\n    b As B\nEnd Type\nType B\n    a As A\nEnd Type").message).toBe("Circular Type reference")
		expect(errorOf("Type A\n    x(1 To 3000) As Long\nEnd Type\nType B\n    y(1 To 3000) As A\nEnd Type").message).toBe("Out of memory")
		expect(errorOf("Dim s As String * 70000").message).toBe("Fixed-length string size out of range")

		const chain = Array.from({ length: 2000 }, (_, i) => `Type T${i}\n    m As ${i === 1999 ? "Long" : `T${i + 1}`}\nEnd Type`).join(
			"\n"
		)

		expect(errorOf(chain).message).toBe("Expression too complex")
	})
})

describe("bytecode", () => {
	it("compiles control flow with jump targets on instructions and disjoint statement regions", () => {
		const program = ok(
			[
				"Function Calc(ByVal a As Long) As Long",
				"    On Error GoTo fail",
				"    Dim i As Long, s As String, v",
				"    For i = 1 To 10 Step 2",
				"        If i > 5 Then Exit For Else s = s & i",
				"    Next i",
				"    For Each v In Array(1, 2)",
				'        Debug.Print v; "x",',
				"    Next",
				"    Select Case a",
				"        Case 1, 2 To 3, Is > 10",
				"            Calc = 1",
				"        Case Else",
				"            Calc = 2",
				"    End Select",
				"    Do While a > 0",
				"        a = a \\ 2",
				"        If a = 3 Then Exit Do",
				"    Loop",
				"    Do",
				"    Loop Until a < 0",
				"    While a: a = a - 1: Wend",
				'    Mid$(s, 1, 1) = "Z"',
				"    ReDim Preserve arr(1 To a, 0 To 1)",
				"    Erase arr",
				"    Exit Function",
				"fail:",
				"    Resume Next",
				"End Function"
			].join("\n")
		)
		const calc = procOf(program, "Calc")
		const lines = listing(program, "Calc")

		expect(lines.filter(l => l.startsWith("FOR_CHECK"))).toHaveLength(1)
		expect(lines.some(l => l.startsWith("FOREACH_NEXT"))).toBe(true)
		expect(lines).toContain("PRINT_VALUE")
		expect(lines).toContain("PRINT_SEP 0")
		expect(lines).toContain("PRINT_SEP 1")
		expect(lines).toContain("PRINT_END 0")
		expect(lines).toContain("MID_ASSIGN 0")
		expect(lines.some(l => l.startsWith("REDIM 2 1"))).toBe(true)
		expect(lines).toContain("ERASE")
		expect(lines).toContain("RESUME 1 0")
		expect(lines.some(l => l.startsWith("ON_ERROR 0 "))).toBe(true)
		expect(calc.params[0]?.byRef).toBe(false)
		expect(calc.slots[0]?.byRef).toBe(false)
		expect(checkProcedure(program, calc)).toBeUndefined()
	})

	it("maps a pc to its statement region for Resume and Resume Next", () => {
		const program = ok(sub("    x = 1\n    If x > 0 Then\n        y = 2\n    End If"))
		const proc = procOf(program, "T")
		const regions: number[][] = []

		for (let i = 0; i < proc.statements.length; i += 3) {
			regions.push([proc.statements[i] ?? 0, proc.statements[i + 1] ?? 0, proc.statements[i + 2] ?? 0])
		}

		expect(regions.map(r => r[2])).toEqual([3, 4, 5])

		// The If condition's region ends before its body: Resume Next after an error in the condition enters it, as
		// in VBA.
		const [, condition, body] = regions

		expect(condition?.[1]).toBe(body?.[0])
		expect(statementAt(proc.statements, condition?.[0] ?? -1)).toBe(1)
		expect(statementAt(proc.statements, proc.code.length - 1)).toBe(-1)
	})

	it("emits one CONST per distinct constant and keeps names as plain lower-case keys", () => {
		const program = ok(sub('    a = 1\n    b = 1\n    c = "1"\n    Range("x").Value = Range("x").VALUE'))

		expect(program.constants.filter(c => c.type === "number" && c.value === 1)).toHaveLength(1)
		expect(program.names.filter(n => n === "value")).toHaveLength(1)
		expect(OP.CONST).toBe(0)
	})
})

describe("read and write targets", () => {
	it("evaluates the object and arguments of a Mid, LSet, RSet, ReDim Preserve or Erase target once", () => {
		const program = ok(
			"Function G()\nEnd Function\n" +
				sub(
					[
						"    Dim a(3) As String",
						'    Mid(Application.Cells(G(), 2), 1, 2) = "q"',
						'    LSet a(G()) = "y"',
						'    RSet Application!x = "z"',
						"    ReDim Preserve Application.arr(5)",
						"    Erase Application.arr"
					].join("\n")
				)
		)
		const code = listing(program, "T")

		expect(code.filter(line => line === "CALL G 0 0")).toHaveLength(2)
		expect(code.filter(line => line === "CALL_GLOBAL application 0 -1 0")).toHaveLength(4)
		expect(code.filter(line => line.startsWith("CLEAR_LOCAL"))).toHaveLength(6)
	})
})

describe("Enums named like a host global", () => {
	const globals = new Set([...GLOBALS, "month", "columns"])
	const uses = sub("    a = Month.Jan\n    b = Columns.colName\n    c = Columns.Count\n    d = Columns(1)\n    e = Month(2)")
	const enums = "Enum Month\n    Jan = 1\nEnd Enum\nEnum Columns\n    colName = 3\nEnd Enum"
	const late = ["CALL_GLOBAL columns 0 -1 0", "MEMBER_GET count 0 -1 0", "CALL_GLOBAL columns 1 -1 0", "CALL_GLOBAL month 1 -1 0"]
	const reads = (program: MacroProgram): string[] => listing(program, "T").filter(line => /^(CALL_GLOBAL|MEMBER_GET)/.test(line))

	it("take the members they declare, in their module and, when public, in the others", () => {
		const own = ok(enums + uses, { globals })
		const shared = ok(
			[
				{ name: "Module1", source: uses },
				{ name: "Module2", source: enums.replaceAll("Enum M", "Public Enum M").replaceAll("Enum C", "Public Enum C") }
			],
			{ globals }
		)

		for (const program of [own, shared]) {
			expect(listing(program, "T")).toEqual(expect.arrayContaining(["CONST 1:long", "CONST 3:long"]))
			expect(reads(program)).toEqual(late)
		}
	})

	it("leave everything else to the global: other members, a hidden Enum, one of two of the name", () => {
		const both = ["CALL_GLOBAL month 0 -1 0", "MEMBER_GET jan 0 -1 0", "CALL_GLOBAL columns 0 -1 0", "MEMBER_GET colname 0 -1 0"]
		const hidden = enums.replaceAll("Enum M", "Private Enum M").replaceAll("Enum C", "Private Enum C")
		const main = { name: "Module1", source: uses }

		expect(reads(ok(uses, { globals }))).toEqual([...both, ...late])
		expect(reads(ok([main, { name: "Module2", source: hidden }], { globals }))).toEqual([...both, ...late])
		expect(reads(ok([main, { name: "Module2", source: enums }, { name: "Module3", source: enums }], { globals }))).toEqual([
			...both,
			...late
		])
	})
})

describe("members passed ByRef and ReDim of a member", () => {
	it("decide at run time what the member is, with its arguments in one instruction", () => {
		const program = ok(
			"Sub Inc(n)\nEnd Sub\n" + sub("    Inc Application.x\n    Inc Application.Item(1, b:=2)\n    Application.F Application.y")
		)

		expect(listing(program, "T").filter(line => /MEMBER/.test(line))).toEqual([
			"REF_MEMBER x 0 -1",
			"REF_MEMBER item 2 0",
			"REF_MEMBER y 0 -1",
			"MEMBER_GET f 1 -1 1"
		])
	})

	it("names the member for the element type unless one is written", () => {
		const program = ok(sub("    ReDim Application.a(2)\n    ReDim Preserve Application.a(2)\n    ReDim Application.a(2) As Long"))
		const name = program.names.indexOf("a")
		const redims = listing(program, "T").filter(line => line.startsWith("REDIM"))

		expect(redims.slice(0, 2)).toEqual([`REDIM 1 2 ${name}`, `REDIM 1 3 ${name}`])
		expect(redims[2]).toMatch(/^REDIM 1 0 /)
	})
})

describe("calls into a module that did not compile", () => {
	it("binds the call and names the compile error the VM raises", () => {
		const program = compile([
			{ name: "Bad", source: "Public Sub Foo(a)\nEnd Sub\nSub X()\n    y = AddressOf Foo\nEnd Sub" },
			{ name: "Good", source: "Sub T()\n    Foo 1\nEnd Sub" }
		])
		const foo = procOf(program, "Foo")

		expect(foo.code.length).toBe(0)
		expect(listing(program, "T")).toContain("CALL Foo 1 1")
		expect(callTargetError(program, foo.index)?.message).toBe("AddressOf is not supported in Filen")
		expect(callTargetError(program, procOf(program, "T").index)).toBeUndefined()
	})
})

describe("escape attempts", () => {
	it("treats JS property names as ordinary VBA names", () => {
		const program = ok(
			[
				{
					name: "Module1",
					source: [
						"Public constructor As Long",
						"Private Type Rec",
						"    [__proto__] As Long",
						"    prototype As String",
						"End Type",
						"Sub toString()",
						"End Sub",
						"Sub T()",
						"    Dim hasOwnProperty, r As Rec",
						"    constructor = 1",
						"    hasOwnProperty = constructor",
						"    r.[__proto__] = 2",
						"    x = r.prototype",
						"    toString",
						'    Set d = CreateObject("Scripting.Dictionary")',
						'    d("__proto__") = 1',
						"    d.valueOf = 2",
						'    CallByName d, "constructor", 1',
						"constructor:",
						"    GoTo constructor",
						"End Sub"
					].join("\n")
				}
			],
			{ globals: new Set([...GLOBALS, "callbyname"]) }
		)
		const rec = program.udts[0]

		expect(rec?.members.map(m => m.key)).toEqual(["__proto__", "prototype"])
		expect(rec?.index.get("__proto__")).toBe(0)
		expect(listing(program, "T")).toEqual(
			expect.arrayContaining([
				"STORE_MODULE 0 0 0",
				"LOAD_MODULE 0 0",
				"MEMBER_STORE __proto__ 0 -1 0",
				"MEMBER_GET prototype 0 -1 0",
				"CALL toString 0 1",
				"MEMBER_STORE valueof 0 -1 0"
			])
		)
		expect(Object.getPrototypeOf({})).toBe(Object.prototype)
		expect(({} as Record<string, unknown>)["constructor"]).toBe(Object)
		expect(program.names).toEqual(expect.arrayContaining(["__proto__", "prototype", "valueof"]))
	})
})

// Mutated modules: compiling never throws, and every module either has an error or only well-formed procedures.
describe("compile fuzz", () => {
	const SEED_SOURCE = [
		"Option Explicit",
		"Private Type Rec: a As Long: b(1 To 3) As String * 4: End Type",
		"Public Enum E: x = 1: y: End Enum",
		"Const K = 3",
		"Public Function Calc&(ByVal a As Long, b As Variant, ParamArray r()) As Long",
		"    On Error GoTo fail",
		"    Dim i As Long, s$, d As New Collection, v, arr()",
		"    For i = 1 To 10 Step 2: s = s & Chr$(i + 64): Next i",
		"    For Each v In Array(1, 2, 3)",
		'        If v > 1 Then Debug.Print v; "x", Else Debug.Print "y"',
		"    Next",
		"    Select Case a",
		"        Case 1, 2 To 3, Is > 10: Calc = 1",
		"        Case Else: Calc = -2 ^ 2",
		"    End Select",
		"    Do While a > 0: a = a \\ 2: Loop",
		'    With d: .Add 1, key:="k": End With',
		'    Mid$(s, 1, 1) = "Z"',
		"    ReDim Preserve arr(1 To a, 0 To 1)",
		"    Exit Function",
		"fail:",
		"    Resume Next",
		"End Function",
		"Sub Worker()",
		"    Dim x, o",
		"10  x = #1/2/2020# + &HFF& + 1.5E3 + K + E.y",
		'    Set o = CreateObject("Scripting.Dictionary")',
		'    o("a") = TypeOf o Is Collection And Not x Like "a*"',
		"    If x Then GoTo 10 Else GoTo 20",
		"20  While x: x = x - 1: Wend",
		'    Call Range("A1").Offset(1, 0).Select',
		"    x = Calc(1, 2, 3, 4)",
		"End Sub"
	].join("\n")

	it("never throws and only emits well-formed code", () => {
		let state = 2027
		const random = (limit: number): number => {
			state ^= state << 13
			state ^= state >>> 17
			state ^= state << 5

			return (state >>> 0) % Math.max(1, limit)
		}
		const pieces = [
			"(",
			")",
			",",
			":",
			"\n",
			" _\n",
			"=",
			".",
			"!",
			"#If 1 Then\n",
			"#End If\n",
			"Dim ",
			"End Sub\n",
			"Sub Q()\n",
			"x",
			"1",
			'"s"',
			" Then ",
			" To "
		]
		let compiled = 0

		for (let n = 0; n < 600; n++) {
			let source = SEED_SOURCE

			for (let edits = 1 + random(4); edits > 0; edits--) {
				const at = random(source.length)

				switch (random(3)) {
					case 0:
						source = source.slice(0, at) + source.slice(at + 1 + random(8))
						break
					case 1:
						source = source.slice(0, at) + (pieces[random(pieces.length)] ?? "") + source.slice(at)
						break
					default: {
						const from = random(source.length)

						source = source.slice(0, at) + source.slice(from, from + random(40)) + source.slice(at)
					}
				}
			}

			const program = compile([
				{ name: "Module1", source },
				{ name: "Class1", kind: "class", source: source.replace("Option Explicit", "") }
			])

			for (const procedure of program.procedures) {
				const module = program.modules[procedure.module]

				if (module?.error === undefined) {
					compiled++
					expect(checkProcedure(program, procedure)).toBeUndefined()
				} else {
					expect(procedure.code).toHaveLength(0)
				}
			}
		}

		expect(compiled).toBeGreaterThan(0)
	})
})
