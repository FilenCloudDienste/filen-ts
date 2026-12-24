import { describe, expect, it } from "vitest"
import { compileProject, type MacroCompileOptions } from "../../core/macros/lang/compile"
import type { MacroProgram } from "../../core/macros/lang/bytecode"
import { MACRO_PARSE_LIMITS } from "../../core/macros/limits"
import type { MacroModuleKind } from "../../core/macros/types"
import { output } from "./vmHarness"

interface ModuleSpec {
	readonly name: string
	readonly source: string
	readonly kind?: MacroModuleKind
}

const GLOBALS: ReadonlySet<string> = new Set(["len", "createobject", "shell", "environ"])

function compile(modules: readonly ModuleSpec[] | string, options: Partial<MacroCompileOptions> = {}): MacroProgram {
	const specs: readonly ModuleSpec[] = typeof modules === "string" ? [{ name: "Module1", source: modules }] : modules

	return compileProject(
		specs.map(m => ({ name: m.name, kind: m.kind ?? "standard", source: m.source, attributes: [] })),
		{ language: "vba", globals: GLOBALS, ...options }
	)
}

// The first error of a project as "Module: message line:col", or undefined when every module compiles.
function errorOf(modules: readonly ModuleSpec[] | string, options: Partial<MacroCompileOptions> = {}): string | undefined {
	const error = compile(modules, options).modules.find(m => m.error !== undefined)?.error

	return error === undefined ? undefined : `${error.module}: ${error.message} ${error.line}:${error.col}`
}

function findings(source: string): string[] {
	return compile(source).findings.map(f => `${f.kind}:${f.name}`)
}

function lines(...text: readonly string[]): string {
	return text.join("\n")
}

function printing(expression: string, header: string): string {
	return output(lines(header, "Sub Main()", `Debug.Print ${expression}`, "End Sub")).trim()
}

describe("Enum members defined from other members", () => {
	it("reads the members above, unqualified or qualified", () => {
		expect(printing("AB", lines("Enum Flags", "A = 1", "B = 2", "AB = A Or B", "End Enum"))).toBe("3")
		expect(printing("B", lines("Enum E", "A = 4", "B = E.A * 2", "End Enum"))).toBe("8")
		expect(printing("B", lines("Enum E", "A = 4", "B = Module1.A * 2", "End Enum"))).toBe("8")
		expect(printing("[_Last]", lines("Enum E", "[_First] = 1", "B", "C", "[_Last] = C", "End Enum"))).toBe("3")
	})

	it("reads the members above through a constant of another module", () => {
		expect(
			output([
				{ name: "Module1", source: lines("Public Enum E", "A = 4", "B = K + 1", "End Enum") },
				{ name: "Module2", source: lines("Public Const K = A * 2", "Sub Main()", "Debug.Print B", "End Sub") }
			]).trim()
		).toBe("9")
	})

	it("reads them whatever is declared first", () => {
		const constant = { name: "Module2", source: "Public Const K = A * 2" }
		const enumeration = { name: "Module1", source: lines("Public Enum E", "A = 4", "B = K + 1", "C", "End Enum") }
		const main = { name: "Main", source: "Sub Main()\nDebug.Print B & C\nEnd Sub" }

		expect(printing("B & C", lines(constant.source, enumeration.source))).toBe("910")
		expect(printing("B & C", lines(enumeration.source, constant.source))).toBe("910")
		expect(output([main, constant, enumeration]).trim()).toBe("910")
		expect(output([main, enumeration, constant]).trim()).toBe("910")
		expect(printing("X & Y", lines("Enum E", "A = 1", "X = F.D", "End Enum", "Enum F", "D = E.A + 1", "Y = E.X * 2", "End Enum"))).toBe(
			"24"
		)
	})

	it("keeps references to itself and to later members circular", () => {
		expect(errorOf(lines("Const K = B", "Enum E", "A = 1", "B = K", "End Enum"))).toBe("Module1: Circular constant reference 4:5")
		expect(errorOf(lines("Enum E", "A = A", "End Enum"))).toBe("Module1: Circular constant reference 1:1")
		expect(errorOf(lines("Enum E", "A = B", "B = 1", "End Enum"))).toBe("Module1: Circular constant reference 1:1")
		expect(errorOf(lines("Enum E", "A = E.B", "B = 1", "End Enum"))).toBe("Module1: Circular constant reference 1:1")
	})

	it("reads no member of an Enum that failed", () => {
		const program = compile([
			{ name: "Module1", source: lines("Public Enum E", "A = 1", "B = Missing", "End Enum") },
			{ name: "Module2", source: "Const K = A" }
		])

		expect(program.modules.map(m => m.error?.message)).toEqual(["Constant expression required", "Compile error in module Module1"])
	})
})

describe("parentheses in conditional compilation", () => {
	function selected(condition: string, header = ""): string {
		const block = (body: (value: number) => string): string => lines(`#If ${condition} Then`, body(1), "#Else", body(2), "#End If")
		const program = lines(
			header,
			block(value => `Const Chosen = ${value}`),
			"Sub Main()",
			block(value => `Debug.Print Chosen & ${value}`),
			"End Sub"
		)

		return output(program).trim()
	}

	it("binds names in parentheses as conditional constants", () => {
		expect(selected("(VBA7)")).toBe("11")
		expect(selected("VBA7 And (Win64 Or Mac)")).toBe("11")
		expect(selected("Not (Mac)")).toBe("11")
		expect(selected("Mac Or ((VBA7) And Win64)")).toBe("11")
		expect(selected("(Undefined)")).toBe("22")
		expect(selected("Mac And (MAC_OFFICE_VERSION >= 15)")).toBe("22")
		expect(selected("(B)", lines("#Const A = 1", "#Const B = (A)"))).toBe("11")
	})

	it("prefers the #Const to a Const of the same name", () => {
		expect(selected("(Trace)", lines("Const Trace = 0", "#Const Trace = 1"))).toBe("11")
	})

	it("keeps parentheses in ordinary constants", () => {
		expect(printing("B", lines("Const A = (1 + 2)", "Const B = (A) * 2"))).toBe("6")
	})
})

describe("an Optional index of Property Let and Set", () => {
	const indexed = lines(
		"Private values(9) As String",
		"Private held(9) As Object",
		"Public Property Get Item(Optional i As Long = 1) As String",
		"Item = values(i)",
		"End Property",
		"Public Property Let Item(Optional i As Long = 1, ByVal v As String)",
		"values(i) = v",
		"End Property",
		"Public Property Set Ref(Optional i As Long = 1, ByVal v As Object)",
		"Set held(i) = v",
		"End Property",
		"Public Function Has(i As Long) As Boolean",
		"Has = Not held(i) Is Nothing",
		"End Function"
	)
	const body = (target: string): string =>
		lines(
			`${target}.Item = "a"`,
			`${target}.Item(2) = "b"`,
			`${target}.Item(i:=3) = "c"`,
			`Set ${target}.Ref = New Held`,
			`Set ${target}.Ref(5) = New Held`,
			`Debug.Print ${target}.Item & ${target}.Item(1) & ${target}.Item(2) & ${target}.Item(3) & ${target}.Has(1) & ${target}.Has(2) & ${target}.Has(5)`
		)
	const expected = "aabcTrueFalseTrue"
	const held: ModuleSpec = { name: "Held", kind: "class", source: "" }

	it("binds omitted, positional and named indexes of a class", () => {
		for (const type of ["C1", "Object"]) {
			expect(
				output([
					held,
					{ name: "C1", kind: "class", source: indexed },
					{ name: "Module1", source: lines("Sub Main()", `Dim o As ${type}`, "Set o = New C1", body("o"), "End Sub") }
				]).trim()
			).toBe(expected)
		}
	})

	it("binds them for a standard module's property", () => {
		expect(
			output([
				held,
				{ name: "Store", source: indexed },
				{ name: "Module1", source: lines("Sub Main()", body("Store"), "End Sub") }
			]).trim()
		).toBe(expected)
	})

	it("still refuses a required parameter after an Optional one and an Optional or ParamArray value", () => {
		expect(errorOf("Sub A(Optional x, y)\nEnd Sub")).toBe("Module1: Expected Optional 1:19")
		expect(errorOf("Property Get P(Optional x, y)\nEnd Property")).toBe("Module1: Expected Optional 1:28")
		expect(errorOf("Property Let P(Optional x, y, v)\nEnd Property")).toBe("Module1: Expected Optional 1:28")
		expect(errorOf("Property Let P(Optional x, Optional v)\nEnd Property")).toContain("need a final value parameter")
		expect(errorOf("Property Let P(ParamArray x(), v)\nEnd Property")).toContain("ParamArray must be the last parameter")
	})
})

describe("local names in the finding walk", () => {
	const inSub = (...body: readonly string[]): string => lines("Sub T()", ...body, "End Sub")

	it("lists a refused global used before a declaration of its name", () => {
		expect(findings(inSub('x = Shell("calc")', "Dim Shell"))).toEqual(["os:Shell"])
		expect(findings(inSub('x = Shell("calc")', "Const Shell = 1"))).toEqual(["os:Shell"])
		expect(findings(inSub('x = Shell("calc")', "If False Then", "Static Shell", "End If"))).toEqual(["os:Shell"])
		expect(findings(inSub('x = VBA.Shell("calc")', "Dim VBA"))).toEqual(["os:Shell"])
	})

	it("lets no declaration inside #If hide a global outside its branch", () => {
		const call = 'x = Shell("calc")'

		expect(findings(inSub("#If 0 Then", "Dim Shell", "#End If", call))).toEqual(["os:Shell"])
		expect(findings(inSub("#If 0 Then", "Dim Shell", "#Else", call, "#End If"))).toEqual(["os:Shell"])
		expect(findings(inSub("#If 0 Then", "#If 1 Then", "Dim Shell", "#End If", call, "#End If"))).toEqual(["os:Shell"])
		expect(findings(lines("#Const Z = 1", inSub("#Const Z = 0", "#If Z Then", "Dim Shell", "#End If", call)))).toEqual(["os:Shell"])
	})

	it("keeps a name declared before its use local", () => {
		const use = "x = Shell(1)"

		expect(findings(inSub("Dim Shell(3)", use))).toEqual([])
		expect(findings(inSub("If True Then", "Dim Shell(3)", "End If", use))).toEqual([])
		expect(findings(inSub("Dim Shell(3)", "#If 1 Then", "Dim Shell2", use, "#End If", use))).toEqual([])
		expect(findings(inSub("#If 1 Then", "Dim Shell(3)", use, "#End If"))).toEqual([])
		expect(findings(lines("Sub T(Shell)", use, "End Sub"))).toEqual([])
		expect(findings(lines(inSub("Dim Shell(3)", use), "Sub U()", use, "End Sub"))).toEqual(["os:Shell"])
	})
})

describe("#If around partial declarations and statements", () => {
	const record = lines("Type R", "#If VBA7 Then", "h As LongLong", "#Else", "h As Long", "n As Long", "#End If", "End Type")

	it("selects Type and Enum members", () => {
		const program = compile(record)

		expect(program.modules[0]?.error).toBeUndefined()
		expect(program.udts[0]?.members.map(m => program.types[m.type]?.base)).toEqual(["longlong"])
		expect(printing("B & C", lines("Enum E", "A = 1", "#If Mac Then", "B = 5", "#Else", "B = 7", "#End If", "C", "End Enum"))).toBe(
			"78"
		)
	})

	it("selects a procedure header, a Case and a block header", () => {
		expect(
			output(
				lines(
					"#Const Late = 1",
					"#If Late Then",
					"Private Function F(d As Variant) As String",
					"#Else",
					"Private Function F(d As Missing.Type) As String",
					"#End If",
					"Select Case d",
					"#If Mac Then",
					'Case 1: F = "mac"',
					"#ElseIf Win64 Then",
					'Case 1: F = "win"',
					"#End If",
					'Case Else: F = "other"',
					"End Select",
					"End Function",
					"Sub Main()",
					"#If Late Then",
					"For i = 1 To 2",
					"#Else",
					"For i = 1 To 9",
					"#End If",
					"Debug.Print F(i)",
					"Next",
					"End Sub"
				)
			)
		).toBe("win\nother\n")
	})

	it("ignores text that is not code in an inactive branch", () => {
		expect(
			output(
				lines("#If 0 Then", 'Notes: it\'s "not" code € _', "#End If", "#End If", "Sub Main()", "Debug.Print 1", "End Sub")
			).trim()
		).toBe("1")
	})

	it("applies #Const in source order, project constants and the constants of a procedure", () => {
		const source = lines(
			record,
			"#Const A = Debugging",
			"Sub Main()",
			"#Const A = A + 1",
			"#If A = 3 Then",
			"Debug.Print 1",
			"#End If",
			"#Const A = 0",
			"#If A Then",
			"Debug.Print 2",
			"#End If",
			"End Sub"
		)
		const program = compile(source, { projectConstants: "Debugging = 2" })

		expect(program.modules[0]?.error).toBeUndefined()
		expect(output(source)).toBe("")
		expect(program.constants).toContainEqual({ type: "number", value: 1, numberType: "integer" })
		expect(program.constants).not.toContainEqual({ type: "number", value: 2, numberType: "integer" })
	})

	it("keeps line and column numbers", () => {
		for (const eol of ["\n", "\r\n", "\r"]) {
			const source = [record, "#If 0 Then _", "", "dead _", "  code", "#End If", "Sub Main()", "  x = )", "End Sub"].join("\n")

			expect(errorOf(source.replaceAll("\n", eol))).toBe("Module1: Expected expression 15:7")
		}
	})

	it("refuses a Declare in a skipped line and lists it", () => {
		const declare = 'Private Declare PtrSafe Function Tick Lib "kernel32" Alias "T" () As Long'
		const skipped = (...text: readonly string[]): string => lines(record, "#If 0 Then", ...text, "#End If")

		for (const [text, at] of [
			[declare, "10:1"],
			[`not code: ${declare}`, "10:11"],
			[`x = "a:b""": ${declare}`, "10:14"],
			[declare.replaceAll(" ", " _\n "), "10:1"],
			[`oops ( _\n  : ${declare}`, "11:5"]
		] as const) {
			const program = compile(skipped(text))

			expect(program.modules[0]?.error).toMatchObject({
				message: "Declare statements are not supported in Filen (Tick)",
				line: Number(at.split(":")[0]),
				col: Number(at.split(":")[1])
			})
			expect(program.findings.map(f => `${f.kind}:${f.name}`)).toEqual(["declare:kernel32!T"])
		}

		for (const text of [`' ${declare}`, `' note _\n${declare}`, `Rem note: ${declare}`, `x = "a: ${declare.replaceAll('"', '""')}"`]) {
			expect(errorOf(skipped(text))).toBeUndefined()
		}
	})

	it("keeps the errors of directives and conditions", () => {
		const cap = MACRO_PARSE_LIMITS.nesting

		expect(errorOf(lines(record, "#If 1 Then", "Dim x"))).toContain("Expected #End If")
		expect(errorOf(lines(record, "#If 1", "#End If"))).toBe("Module1: Expected Then 9:6")
		expect(errorOf(lines(record, "  #If 1 / 0 Then", "#End If"))).toBe("Module1: Division by zero 9:9")
		expect(errorOf(lines(record, "#If 1 Then Dim y", "#End If"))).toBe("Module1: Expected end of statement 9:12")
		expect(errorOf(lines(record, "#If 1 Then\n".repeat(cap + 1), "#End If\n".repeat(cap + 1)))).toContain("Too deeply nested")
		expect(errorOf(lines("#If A Then", "Sub X()", "#Else", "End Sub", "#End If"))).toBe("Module1: Invalid outside procedure 4:1")
	})

	it("stays linear in the source size", () => {
		const count = 100_000
		const started = performance.now()

		expect(
			errorOf(lines(record, "#If 0 Then", "x: declare _\n".repeat(count), "#End If", "#If 1 Then\n#End If\n".repeat(count)))
		).toBeUndefined()
		expect(performance.now() - started).toBeLessThan(10_000)
	})
})

describe("qualified constants", () => {
	const main = { name: "Main", source: lines("Public Const K = 5", "Public Const J = 6", "Public Sub Main()", "End Sub") }

	it("takes a standard module before a public name it shares", () => {
		expect(errorOf([main, { name: "Module1", source: lines("Const Z = Main.K", "Dim a(Main.J)") }])).toBeUndefined()
		expect(
			errorOf([
				{ name: "Main", source: "Public Const K = 5" },
				{ name: "Other", source: "Public Sub Main()\nEnd Sub" },
				{ name: "Module1", source: "Const Z = Main.K" }
			])
		).toBeUndefined()
	})

	it("keeps an unqualified shared name and two public names ambiguous", () => {
		expect(errorOf([main, { name: "Module1", source: "Const Z = Main" }])).toBe("Module1: Ambiguous name detected 1:11")
		expect(
			errorOf([
				{ name: "Module2", source: "Public v" },
				{ name: "Module3", source: "Public v" },
				{ name: "Module1", source: "Const Z = v.K" }
			])
		).toBe("Module1: Ambiguous name detected 1:12")
	})

	const intrinsics = new Map([
		["vbcrlf", { type: "string", value: "\r\n" } as const],
		["vbred", { type: "number", value: 255, numberType: "long" } as const]
	])

	it("reads intrinsic constants through VBA", () => {
		const program = compile(
			lines("Const C = VBA.vbCrLf", "Dim a(VBA.vbRed)", "Sub T(Optional s = VBA.vbCrLf)", "Const D = VBA.vbCrLf", "End Sub"),
			{
				intrinsics
			}
		)

		expect(program.modules[0]?.error).toBeUndefined()
		expect(errorOf("Const C = VBA.Missing", { intrinsics })).toBe("Module1: Constant expression required 1:14")
		expect(errorOf("Const C = Other.vbCrLf", { intrinsics })).toBe("Module1: Constant expression required 1:16")
	})

	it("prefers the project's own VBA", () => {
		const own = (vba: readonly ModuleSpec[], source: string): string | undefined =>
			errorOf([...vba, { name: "Module1", source }], { intrinsics })

		expect(own([{ name: "VBA", source: "Public Const Other = 1" }], "Const C = VBA.vbRed")).toContain("Constant expression required")
		expect(own([], lines("Dim VBA", "Const C = VBA.vbRed"))).toContain("Constant expression required")
		expect(own([], lines("Type VBA", "x As Long", "End Type", "Const C = VBA.vbRed"))).toContain("Constant expression required")
		expect(own([], lines("Sub T()", "Dim VBA", "Const C = VBA.vbRed", "End Sub"))).toContain("Constant expression required")
		expect(own([], lines("Enum VBA", "x = 77", "End Enum", "Const C = VBA.vbRed"))).toContain("Method or data member not found")

		const program = compile(lines("Enum VBA", "vbRed = 77", "End Enum", "Sub T()", "x = VBA.vbRed", "End Sub"), { intrinsics })

		expect(program.constants).toContainEqual({ type: "number", value: 77, numberType: "long" })
		expect(program.constants).not.toContainEqual({ type: "number", value: 255, numberType: "long" })
	})
})
