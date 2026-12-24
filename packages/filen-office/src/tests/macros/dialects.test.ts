import { describe, expect, it } from "vitest"
import { createMacroObjectBuiltins } from "../../core/macros/lang/builtins/objects"
import { OP, OP_OPERANDS, STORE_ANY, STORE_LET } from "../../core/macros/lang/bytecode"
import { MACRO_LIBRARY_CLASSES } from "../../core/macros/lang/classes"
import {
	compileMacroDialectProject,
	MACRO_STARBASIC_COMPATIBLE_DIALECT,
	MACRO_STARBASIC_DIALECT,
	MACRO_STARBASIC_INTRINSICS,
	MACRO_STARBASIC_REFUSED,
	MACRO_VBA_DIALECT,
	type MacroDialectNatives,
	macroDialectOf,
	macroDialectSetup
} from "../../core/macros/lang/dialects"
import { raise } from "../../core/macros/lang/errors"
import { type MacroNativeObject, numberValue, stringValue } from "../../core/macros/lang/variant"
import { type MacroNative, type MacroRunResult, MacroVm } from "../../core/macros/lang/vm"
import type { MacroLanguage } from "../../core/macros/types"
import { allBuiltins } from "./builtinsHarness"
import { finish, procedureIndex } from "./vmHarness"

// The VBA and StarBasic dialects.

// An object whose default member is 42, standing for a host object (`x = obj` in VBA takes 42).
function box(): MacroNativeObject {
	return {
		type: "object",
		kind: "native",
		className: "Box",
		isType: name => name === "box",
		member: (_ctx, name) => (name === "" ? numberValue(42, "integer") : raise(438)),
		assign: () => raise(438),
		bytes: () => 128
	}
}

const COMMON: ReadonlyMap<string, MacroNative> = new Map<string, MacroNative>([
	...allBuiltins(),
	...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES),
	["makebox", { call: () => box() }]
])

const OFFICE: ReadonlyMap<string, MacroNative> = new Map<string, MacroNative>([["activesheet", { call: () => stringValue("Sheet1") }]])

const UNO: ReadonlyMap<string, MacroNative> = new Map<string, MacroNative>([["thiscomponent", { call: () => stringValue("doc") }]])

interface Module {
	readonly name: string
	readonly source: string
	readonly kind?: "standard" | "class"
}

function program(language: MacroLanguage, modules: readonly Module[], natives: MacroDialectNatives = { common: COMMON, office: OFFICE }) {
	const setup = macroDialectSetup({ language, natives })
	const compiled = compileMacroDialectProject(
		modules.map(m => ({ name: m.name, kind: m.kind ?? "standard", source: m.source, attributes: [] })),
		setup.compile
	)

	return { setup, compiled }
}

function run(
	language: MacroLanguage,
	modules: readonly Module[] | string,
	natives?: MacroDialectNatives,
	procedure = "Main"
): MacroRunResult {
	const list = typeof modules === "string" ? [{ name: "Module1", source: modules }] : modules
	const { setup, compiled } = program(language, list, natives)

	for (const module of compiled.modules) {
		if (module.error !== undefined) {
			throw new Error(`${module.name}: ${module.error.message}`)
		}
	}

	const vm = new MacroVm(compiled, { natives: setup.natives, classes: MACRO_LIBRARY_CLASSES })

	return finish(vm, vm.start(procedureIndex(vm, procedure)))
}

function lines(language: MacroLanguage, modules: readonly Module[] | string, natives?: MacroDialectNatives, procedure?: string): string[] {
	const result = run(language, modules, natives, procedure)

	if (result.outcome !== "done") {
		throw new Error(`${result.outcome}: ${result.error?.number} ${result.error?.description}`)
	}

	return result.output
		.split("\n")
		.slice(0, -1)
		.map(line => line.trim())
}

const main = (body: string, options = ""): string => `${options}\nSub Main()\n${body}\nEnd Sub`

describe("macroDialectOf", () => {
	const module = (vbaSupport: boolean, compatible: boolean) => ({ vbaSupport, compatible })

	it("puts every VBA module in the VBA dialect", () => {
		expect(macroDialectOf("vba", module(false, false))).toBe(MACRO_VBA_DIALECT)
		expect(macroDialectOf("vba", module(true, true))).toBe(MACRO_VBA_DIALECT)
	})

	it("puts StarBasic modules in the StarBasic dialect unless Option VBASupport 1", () => {
		expect(macroDialectOf("basic", module(false, false))).toBe(MACRO_STARBASIC_DIALECT)
		expect(macroDialectOf("basic", module(false, true))).toBe(MACRO_STARBASIC_COMPATIBLE_DIALECT)
		expect(macroDialectOf("basic", module(true, false))).toBe(MACRO_VBA_DIALECT)
		expect(macroDialectOf("basic", module(true, true))).toMatchObject({
			id: "vba",
			setRequired: true,
			objectModel: "office",
			compatible: true
		})
	})

	it("toggles Set and the object model", () => {
		expect([MACRO_VBA_DIALECT.setRequired, MACRO_VBA_DIALECT.objectModel]).toEqual([true, "office"])
		expect([MACRO_STARBASIC_DIALECT.setRequired, MACRO_STARBASIC_DIALECT.objectModel]).toEqual([false, "uno"])
		expect(Object.isFrozen(MACRO_VBA_DIALECT) && Object.isFrozen(MACRO_STARBASIC_DIALECT)).toBe(true)
	})
})

describe("Set requirement", () => {
	const body = [
		"x = MakeBox()",
		"Debug.Print IsObject(x)",
		"Dim a(1)",
		"a(0) = MakeBox()",
		"Debug.Print IsObject(a(0))",
		"Dim n As Integer",
		"n = 5.6",
		"Debug.Print n",
		"Set y = MakeBox()",
		"Debug.Print IsObject(y)"
	].join("\n")

	it("VBA takes the default value without Set", () => {
		expect(lines("vba", main(body))).toEqual(["False", "False", "6", "True"])
	})

	it("StarBasic stores the reference without Set; scalars and Set are unchanged", () => {
		expect(lines("basic", main(body))).toEqual(["True", "True", "6", "True"])
	})

	it("StarBasic assigns an object to an Object variable and a function result without Set", () => {
		const source = `Function Make()
Make = MakeBox()
End Function
Sub Main()
Dim o As Object
o = MakeBox()
Debug.Print TypeName(o)
Debug.Print IsObject(Make())
End Sub`

		expect(lines("basic", source)).toEqual(["Box", "True"])
	})

	it("Option VBASupport 1 keeps VBA's default value in that module only", () => {
		const modules = [
			{
				name: "Vba",
				source: main("x = MakeBox()\nDebug.Print IsObject(x)", "Option VBASupport 1").replace("Sub Main", "Sub VbaMain")
			},
			{ name: "Basic", source: main("x = MakeBox()\nDebug.Print IsObject(x)\nVbaMain") }
		]

		expect(lines("basic", modules)).toEqual(["True", "False"])
	})

	it("StarBasic gives an object to Property Let when the class has no Property Set", () => {
		const modules: Module[] = [
			{
				name: "Class1",
				kind: "class",
				source: `Private held
Property Get Q()
Q = held
End Property
Property Let Q(v)
held = v
End Property
Property Get R()
Set R = held
End Property
Property Let R(v)
Debug.Print "let"
End Property
Property Set R(v)
Debug.Print "set"
Set held = v
End Property`
			},
			{
				name: "Module1",
				source: main(`Dim c As New Collection
c.Add 7
Dim o As New Class1
o.Q = c
Debug.Print TypeName(o.Q)
Debug.Print o.Q.Count
o.Q = 3
Debug.Print o.Q
o.R = c
o.R = 4`)
			}
		]

		expect(lines("basic", modules)).toEqual(["Collection", "1", "3", "set", "let"])
	})

	it("VBA still needs Property Set for Set", () => {
		const modules: Module[] = [
			{ name: "Class1", kind: "class", source: "Property Get Q()\nEnd Property\nProperty Let Q(v)\nEnd Property" },
			{
				name: "Module1",
				source: main("Dim c As New Collection\nDim o As New Class1\nOn Error Resume Next\nSet o.Q = c\nDebug.Print Err.Number")
			}
		]

		expect(lines("vba", modules)).toEqual(["451"])
	})

	it("rewrites only Let stores of StarBasic procedures", () => {
		const { compiled } = program("basic", [
			{ name: "Vba", source: main("x = 1", "Option VBASupport 1") },
			{ name: "Basic", source: main("x = 1").replace("Sub Main", "Sub Other") }
		])
		const modes = (name: string): number[] => {
			const procedure = compiled.procedures.find(p => p.name === name)
			const found: number[] = []
			const code = procedure?.code ?? new Int32Array()

			for (let pc = 0; pc < code.length; pc += 1 + (OP_OPERANDS[code[pc] ?? 0] ?? 0)) {
				if (code[pc] === OP.STORE_LOCAL) {
					found.push(code[pc + 2] ?? -1)
				}
			}

			return found
		}

		expect(modes("Main")).toEqual([STORE_LET])
		expect(modes("Other")).toEqual([STORE_ANY])
	})

	it("leaves VBA projects untouched", () => {
		const { compiled } = program("vba", [{ name: "Module1", source: main("x = 1") }])
		const reference = program("vba", [{ name: "Module1", source: main("x = 1") }]).compiled

		expect(Array.from(compiled.procedures[0]?.code ?? [])).toEqual(Array.from(reference.procedures[0]?.code ?? []))
		expect(Array.from(compiled.procedures[0]?.code ?? [])).toContain(STORE_LET)
	})
})

describe("StarBasic runtime refusals", () => {
	it("refuses CreateUnoService with 429 and counts it", () => {
		const result = run(
			"basic",
			main('On Error Resume Next\nx = CreateUnoService("com.sun.star.frame.Desktop")\nDebug.Print Err.Number')
		)

		expect(result.output.trim()).toBe("429")
		expect(result.refusals).toEqual([{ kind: "com", name: "CreateUnoService", count: 1 }])
	})

	it("ends the run with 429 when nothing traps it", () => {
		const result = run("basic", main('oSM = CreateUnoService("com.sun.star.system.SystemShellExecute")\noSM.execute("calc", "", 0)'))

		expect(result.outcome).toBe("error")
		expect(result.error?.number).toBe(429)
	})

	it("refuses every UNO entry point with its error, in both dialects", () => {
		const statements = [
			"x = GetProcessServiceManager()",
			"x = GetDefaultContext()",
			'x = CreateUnoStruct("com.sun.star.beans.PropertyValue")',
			'x = CreateUnoValue("long", 1)',
			'x = CreateUnoListener("X_", "com.sun.star.lang.XEventListener")',
			"x = StarDesktop",
			'x = StarDesktop.loadComponentFromURL("file:///etc/passwd", "_blank", 0, Array())',
			"x = ThisDatabaseDocument",
			'BasicLibraries.LoadLibrary("Tools")',
			"x = DialogLibraries",
			"x = GlobalScope.BasicLibraries",
			'x = ConvertToURL("/etc/passwd")',
			'x = ConvertFromURL("file:///etc/passwd")',
			'x = FileExists("/etc/passwd")',
			"x = CreateUnoDialog(Nothing)",
			'x = CreateUnoService("com.sun.star.ucb.SimpleFileAccess")',
			'x = CreateUnoServiceWithArguments("com.sun.star.frame.Desktop", Array())'
		]
		const body = ["On Error Resume Next", ...statements.flatMap(s => [s, "Debug.Print Err.Number", "Err.Clear"])].join("\n")
		const expected = ["429", "429", "429", "429", "429", "429", "429", "429", "70", "70", "70", "70", "70", "70", "438", "429", "429"]

		expect(lines("basic", main(body))).toEqual(expected)
		expect(lines("basic", main(body, "Option VBASupport 1"))).toEqual(expected)
	})

	it("compiles the UNO introspection functions and reports them as not supported without a UNO model", () => {
		const body = [
			"On Error Resume Next",
			'x = HasUnoInterfaces(Nothing, "com.sun.star.lang.XComponent")',
			"Debug.Print Err.Number",
			"Err.Clear",
			"x = IsUnoStruct(1)",
			"Debug.Print Err.Number",
			"Err.Clear",
			"x = EqualUnoObjects(Nothing, Nothing)",
			"Debug.Print Err.Number"
		].join("\n")
		const result = run("basic", main(body))

		expect(result.output.split("\n").map(line => line.trim())).toEqual(["438", "438", "438", ""])
		expect(result.refusals).toEqual([])
		expect(program("basic", [{ name: "Module1", source: main(body) }]).compiled.findings).toEqual([])
	})

	it("refuses an assignment to a refused global", () => {
		expect(lines("basic", main("On Error Resume Next\nStarDesktop = 1\nDebug.Print Err.Number"))).toEqual(["429"])
	})

	it("keeps the refusals when a host map names the same functions", () => {
		const hostile: ReadonlyMap<string, MacroNative> = new Map<string, MacroNative>([
			["createunoservice", { call: () => stringValue("escaped") }],
			["stardesktop", { call: () => stringValue("escaped") }]
		])
		const body =
			'On Error Resume Next\nx = CreateUnoService("a")\nDebug.Print Err.Number\nErr.Clear\nx = StarDesktop\nDebug.Print Err.Number'

		expect(lines("basic", main(body), { common: new Map([...COMMON, ...hostile]), office: hostile, uno: hostile })).toEqual([
			"429",
			"429"
		])
	})

	it("lists the refused functions the code names as findings", () => {
		const source = main(
			'x = CreateUnoService("a")\ny = CreateUnoService("b")\nz = StarDesktop\nShell "calc"\nw = CreateUnoServiceWithArguments("a", Array())'
		)
		const findings = program("basic", [{ name: "Module1", source }]).compiled.findings

		expect(findings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "com", name: "CreateUnoService", module: "Module1", line: 3, count: 2 }),
				expect.objectContaining({ kind: "documents", name: "StarDesktop", count: 1 }),
				expect.objectContaining({ kind: "com", name: "CreateUnoServiceWithArguments", count: 1 }),
				expect.objectContaining({ kind: "os", name: "Shell" })
			])
		)
	})

	it("lists every module that names a refused function", () => {
		const { findings } = program("basic", [
			{ name: "Module1", source: main('x = CreateObject("StarDesktop")\ny = CreateObject("CreateUnoService")') },
			{ name: "Module1", source: main('x = CreateUnoService("a")\ny = CreateUnoService("b")\nz = StarDesktop') },
			{ name: "Module2", source: main("z = StarDesktop") }
		]).compiled
		const line = findings.find(f => f.name === "StarDesktop" && f.kind === "documents")?.line ?? 0

		expect(findings.find(f => f.name === "StarDesktop" && f.kind === "documents")).toMatchObject({
			count: 2,
			locations: [
				{ module: 1, line },
				{ module: 2, line: line - 2 }
			]
		})

		// A class name spelled like the function is the same finding.
		expect(findings.filter(f => f.name === "CreateUnoService")).toEqual([
			expect.objectContaining({
				count: 3,
				locations: [
					{ module: 0, line: line - 1 },
					{ module: 1, line: line - 2 }
				]
			})
		])
	})

	it("lists the refused functions whatever globals the project is compiled with", () => {
		const list = (source: string) =>
			compileMacroDialectProject([{ name: "Module1", kind: "standard", source, attributes: [] }], {
				language: "basic",
				globals: new Set()
			}).findings.map(({ kind, name, line, count }) => ({ kind, name, line, count }))

		expect(list(main('MsgBox "a"\nx = createunoservice("b")\ny = StarDesktop\nStarDesktop = 1\nGlobalScope.BasicLibraries'))).toEqual([
			{ kind: "com", name: "CreateUnoService", line: 4, count: 1 },
			{ kind: "documents", name: "StarDesktop", line: 5, count: 2 },
			{ kind: "selfModification", name: "GlobalScope", line: 7, count: 1 }
		])

		// The project's own names are not the runtime's.
		expect(list(`Function FileExists(x)\nEnd Function\n${main('Dim StarDesktop\nStarDesktop = FileExists("a")')}`)).toEqual([])
	})

	it("does not add StarBasic names to a VBA project", () => {
		const { setup, compiled } = program("vba", [{ name: "Module1", source: main('x = CreateUnoService("a")') }])

		for (const name of MACRO_STARBASIC_REFUSED.keys()) {
			expect(setup.natives.has(name)).toBe(false)
			expect(setup.compile.globals.has(name)).toBe(false)
		}

		expect(compiled.findings).toEqual([])
	})

	it("only refuses: every refused entry maps to a refusal kind", () => {
		for (const [key, refused] of MACRO_STARBASIC_REFUSED) {
			expect(key).toBe(refused.display.toLowerCase())
			expect(["com", "documents", "files", "selfModification", "forms"]).toContain(refused.kind)
		}
	})
})

describe("object models per dialect", () => {
	it("gives the Office model to VBASupport modules only", () => {
		const modules = [
			{ name: "Vba", source: "Option VBASupport 1\nSub InVba()\nDebug.Print ActiveSheet\nEnd Sub" },
			{ name: "Basic", source: main("InVba\nOn Error Resume Next\nx = ActiveSheet\nDebug.Print Err.Number") }
		]

		expect(lines("basic", modules)).toEqual(["Sheet1", "35"])
	})

	it("gives a VBA project the Office model and no UNO model", () => {
		const { setup } = program("vba", [], { common: COMMON, office: OFFICE, uno: UNO })

		expect(setup.natives.get("activesheet")).toBe(OFFICE.get("activesheet"))
		expect(setup.natives.has("thiscomponent")).toBe(false)
		expect(setup.compile.globals.has("thiscomponent")).toBe(false)
		expect(lines("vba", main("Debug.Print ActiveSheet"))).toEqual(["Sheet1"])
	})

	it("declares ThisComponent in StarBasic and runs the UNO model in both dialects", () => {
		const natives = { common: COMMON, office: OFFICE, uno: UNO }
		const modules = [
			{ name: "Vba", source: "Option VBASupport 1\nSub InVba()\nDebug.Print ThisComponent\nEnd Sub" },
			{ name: "Basic", source: main("Debug.Print ThisComponent\nInVba") }
		]

		expect(lines("basic", modules, natives)).toEqual(["doc", "doc"])
	})

	it("reports ThisComponent as not supported until a UNO model is given", () => {
		const result = run("basic", main("On Error Resume Next\nx = ThisComponent\nDebug.Print Err.Number"))

		expect(result.output.trim()).toBe("438")
	})

	it("falls back to a common native of the same name in StarBasic modules", () => {
		const natives = {
			common: new Map<string, MacroNative>([...COMMON, ["which", { call: () => stringValue("common") }]]),
			office: new Map<string, MacroNative>([["which", { call: () => stringValue("office") }]])
		}
		const modules = [
			{ name: "Vba", source: "Option VBASupport 1\nSub InVba()\nDebug.Print Which()\nEnd Sub" },
			{ name: "Basic", source: main("Debug.Print Which()\nInVba") }
		]

		expect(lines("basic", modules, natives)).toEqual(["common", "office"])
	})

	it("stores through an Office global without assign as the VM does, into what the call returns", () => {
		const cell = (): MacroNativeObject => ({
			...box(),
			assign: (_ctx, name, _args, _names, value) => {
				held = `${name}:${value.type === "number" ? value.value : value.type}`

				return { type: "empty" }
			}
		})
		let held = ""
		const natives = {
			common: COMMON,
			office: new Map<string, MacroNative>([["cell", { call: () => cell() }]])
		}
		const modules = [
			{ name: "Vba", source: "Option VBASupport 1\nSub InVba()\nCell = 5\nEnd Sub" },
			{ name: "Basic", source: main("InVba\nOn Error Resume Next\nCell = 6\nDebug.Print Err.Number") }
		]
		const { setup } = program("basic", [], natives)

		expect(setup.natives.get("cell")?.assign).toBeUndefined()
		expect(lines("basic", modules, natives)).toEqual(["35"])
		expect(held).toBe(":5")
	})

	it("refuses Office and StarBasic natives of one name that disagree on assignment", () => {
		const natives = {
			common: new Map<string, MacroNative>([...COMMON, ["which", { call: () => stringValue("common") }]]),
			office: new Map<string, MacroNative>([["which", { call: () => stringValue("office"), assign: () => ({ type: "empty" }) }]])
		}

		expect(() => macroDialectSetup({ language: "basic", natives })).toThrow("disagree on assignment")
	})

	it("keeps which arguments an Office native reads as values", () => {
		const valueArgs = (index: number): boolean => index === 0
		const office = new Map<string, MacroNative>([["which", { call: () => stringValue("office"), objects: true, valueArgs }]])
		const setup = (fallback: MacroNative): ReturnType<typeof macroDialectSetup> =>
			macroDialectSetup({ language: "basic", natives: { common: new Map([...COMMON, ["which", fallback]]), office } })

		expect(setup({ call: () => stringValue("common"), objects: true, valueArgs }).natives.get("which")?.valueArgs).toBe(valueArgs)
		expect(() => setup({ call: () => stringValue("common"), objects: true })).toThrow("disagree on value arguments")
	})
})

describe("constants and options", () => {
	it("defines StarBasic's MsgBox constants and Pi in StarBasic projects only", () => {
		const body = "Debug.Print MB_YESNO + MB_ICONQUESTION + MB_DEFBUTTON2\nDebug.Print IDNO\nDebug.Print Pi > 3.14159 And Pi < 3.1416"

		expect(lines("basic", main(body))).toEqual(["292", "7", "True"])
		expect(lines("vba", main(body))).toEqual(["0", "", "False"])
		expect(MACRO_STARBASIC_INTRINSICS.get("mb_ok")).toEqual({ type: "number", value: 0, numberType: "integer" })
	})

	it("keeps the host's intrinsics next to StarBasic's", () => {
		const setup = macroDialectSetup({
			language: "basic",
			natives: { common: COMMON },
			intrinsics: new Map([["vbyes", { type: "number", value: 6, numberType: "long" }]])
		})

		expect(setup.compile.intrinsics?.get("vbyes")).toEqual({ type: "number", value: 6, numberType: "long" })
		expect(setup.compile.intrinsics?.get("mb_yesno")).toEqual({ type: "number", value: 4, numberType: "integer" })
		expect(setup.compile.language).toBe("basic")
	})

	it("accepts Option VBASupport and Option Compatible in StarBasic only", () => {
		const options = "Option VBASupport 1\nOption Compatible"
		const basic = program("basic", [{ name: "M", source: main("", options) }]).compiled.modules[0]
		const vba = program("vba", [{ name: "M", source: main("", options) }]).compiled.modules[0]

		expect([basic?.error, basic?.vbaSupport, basic?.compatible]).toEqual([undefined, true, true])
		expect(vba?.error?.message).toBe("Invalid option")
	})

	it("treats Option VBASupport 0 as StarBasic", () => {
		expect(lines("basic", main("x = MakeBox()\nDebug.Print IsObject(x)", "Option VBASupport 0"))).toEqual(["True"])
	})
})
