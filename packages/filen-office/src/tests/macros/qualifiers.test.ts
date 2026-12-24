import { describe, expect, it } from "vitest"
import { compileProject, type MacroModuleInput } from "../../core/macros/lang/compile"
import { type MacroConstValue, disassemble } from "../../core/macros/lang/bytecode"
import type { MacroModuleKind } from "../../core/macros/types"
import { output, type VmModule } from "./vmHarness"

function lines(...text: readonly string[]): string {
	return text.join("\n")
}

function module(name: string, kind: MacroModuleKind, ...source: readonly string[]): VmModule {
	return { name, kind, source: lines(...source) }
}

function caller(...body: readonly string[]): VmModule {
	return module("Caller", "standard", "Sub Main()", ...body, "End Sub")
}

function errorOf(modules: readonly VmModule[]): string | undefined {
	const inputs: MacroModuleInput[] = modules.map(m => ({
		name: m.name,
		kind: m.kind ?? "standard",
		source: m.source,
		attributes: m.attributes ?? []
	}))

	return compileProject(inputs, { language: "vba", globals: new Set() }).modules.find(m => m.error !== undefined)?.error?.message
}

describe("a module that shares its name with a public name", () => {
	const main = module(
		"Shared",
		"standard",
		"Public v As Long",
		"Public a() As Long",
		"Public Const K = 5",
		"Public Function Shared(Optional n As Long = 1) As Long",
		"Shared = n * 10",
		"End Function",
		"Public Function Other() As Long",
		"Other = 7",
		"End Function"
	)

	it("is the module before a dot", () => {
		expect(
			output(
				[
					main,
					caller(
						"Const Z = Shared.K",
						"Shared.v = 3",
						"ReDim Shared.a(2)",
						"ReDim Preserve Shared.a(3)",
						"Shared.a(3) = 4",
						"Call Shared.Shared",
						"Debug.Print Shared.Shared & Shared.Shared(2) & Shared.Other & Shared.v & Shared.a(3) & Z & Shared.K",
						"Erase Shared.a"
					)
				],
				{},
				"Main"
			).trim()
		).toBe("102073455")
	})

	it("is the module when another module has the public name", () => {
		expect(
			output([
				module("Shared", "standard", "Public Function F()", "F = 1", "End Function"),
				module("Other", "standard", "Public Shared As String"),
				caller("Debug.Print Shared.F")
			]).trim()
		).toBe("1")
	})

	it("stays ambiguous without a dot, and between two public names", () => {
		expect(errorOf([main, caller("x = Shared")])).toBe("Ambiguous name detected")
		expect(errorOf([main, caller("Shared")])).toBe("Ambiguous name detected")
		expect(errorOf([module("A", "standard", "Public v"), module("B", "standard", "Public v"), caller("v.F = 1")])).toBe(
			"Ambiguous name detected"
		)
		expect(errorOf([module("Sheet1", "document", "Public x"), module("B", "standard", "Public Sheet1"), caller("Sheet1.x = 1")])).toBe(
			"Ambiguous name detected"
		)
	})

	it("is the local or the module's own name first", () => {
		expect(
			output([
				main,
				module("C", "class", "Public v As Long"),
				caller("Dim Shared As New C", "Shared.v = 8", "Debug.Print Shared.v")
			]).trim()
		).toBe("8")
	})
})

describe("a class module that shares its name with a public variable", () => {
	it("is the variable before a dot", () => {
		expect(
			output([
				module(
					"Logger",
					"class",
					"Public Level As Long",
					"Public Items As Variant",
					"Public Function Log(s) As String",
					"Log = Level & s",
					"End Function"
				),
				module("Globals", "standard", "Public Logger As New Logger"),
				caller(
					"Logger.Level = 2",
					"Logger.Level = Logger.Level + 1",
					"ReDim Logger.Items(1)",
					"ReDim Preserve Logger.Items(2)",
					"Logger.Items(2) = 6",
					'Debug.Print Logger.Log("x") & Logger.Items(2)',
					"Erase Logger.Items"
				)
			]).trim()
		).toBe("3x6")
	})
})

describe("constants qualified with VBA", () => {
	const intrinsics = new Map<string, MacroConstValue>([["vbred", { type: "number", value: 255, numberType: "long" }]])

	function listing(source: string): string {
		const program = compileProject([{ name: "Module1", kind: "standard", source, attributes: [] }], {
			language: "vba",
			globals: new Set(["len"]),
			intrinsics
		})

		return program.modules[0]?.error?.message ?? disassemble(program, program.procedures[0]!).join("\n")
	}

	it("are the intrinsic constants", () => {
		expect(listing(lines("Option Explicit", "Sub T()", "Dim x", "x = VBA.vbRed", "End Sub"))).toContain("CONST 255:long")
	})

	it("are the project's when it has a VBA of its own", () => {
		expect(listing(lines("Enum VBA", "vbRed = 77", "End Enum", "Sub T()", "x = VBA.vbRed", "End Sub"))).toContain("CONST 77:long")
		expect(listing(lines("Sub T()", "Dim VBA", "x = VBA.vbRed", "End Sub"))).toContain("MEMBER_GET vbred")
		expect(listing(lines("Option Explicit", "Sub T()", "Dim x", "x = VBA.vbNope", "End Sub"))).toBe("Variable not defined")
	})
})
