import { describe, expect, it } from "vitest"
import { allBuiltins, errorOf, first, printed } from "./builtinsHarness"
import { output } from "./vmHarness"

describe("macro built-ins: arrays and flow", () => {
	it("builds arrays with Option Base and reads their bounds", () => {
		expect(printed('Dim a\na = Array(1, "b", 3)\nDebug.Print LBound(a); UBound(a); a(1); TypeName(a)')).toEqual([" 0  2 bVariant()"])
		expect(first("UBound(Array())").trim()).toBe("-1")
		expect(
			output("Option Base 1\nSub Main()\nDim a\na = Array(1, 2)\nDebug.Print LBound(a); UBound(a)\nEnd Sub", {
				natives: allBuiltins()
			})
		).toBe(" 1  2 \n")
		expect(printed("Dim m(1 To 3, 5 To 9)\nDebug.Print LBound(m, 2); UBound(m, 2); UBound(m)")).toEqual([" 5  9  3 "])
		expect(printed("Dim a\na = Array(Array(1, 2), 3)\nDebug.Print UBound(a(0)); a(0)(1)")).toEqual([" 1  2 "])
		expect(errorOf("Dim m(1 To 3)\nx = UBound(m, 2)")).toBe(9)
		expect(errorOf("Dim m(1 To 3)\nx = UBound(m, 0)")).toBe(9)
		expect(errorOf("Dim d()\nx = UBound(d)")).toBe(9)
		expect(errorOf("x = UBound(5)")).toBe(13)
		expect(errorOf("x = Array(a:=1)")).toBe(446)
	})

	it("keeps an array element apart from the variable it came from", () => {
		expect(printed("Dim a, b\na = Array(1, 2)\nb = Array(a)\nb(0)(0) = 9\nDebug.Print a(0); b(0)(0)")).toEqual([" 1  9 "])
	})

	it("chooses values with IIf, Choose and Switch, objects included", () => {
		const lines = printed(
			'Dim o As Object\nSet o = IIf(True, New Class1, Nothing)\nDebug.Print TypeName(o)\nDebug.Print IIf(1 > 0, "y", "n"); IIf(Null, "y", "n"); IIf("False", "y", "n")',
			{},
			[{ name: "Class1", kind: "class", source: "Public Value As Long" }]
		)

		expect(lines).toEqual(["Class1", "ynn"])
		expect(printed('Debug.Print Choose(2, "a", "b", "c"); Choose(2.9, "a", "b", "c"); Choose(5, "a"); Choose(0, "a")')).toEqual([
			"bbNullNull"
		])
		expect(printed('Debug.Print Switch(False, 1, True, 2); Switch(False, 1); Switch(Null, 1, 1, "x")')).toEqual([" 2 Nullx"])
		expect(errorOf("x = Switch(True)")).toBe(5)
		expect(errorOf("x = Choose()")).toBe(449)
		expect(errorOf("x = IIf(Array(1), 1, 2)")).toBe(13)
		expect(errorOf("x = IIf(True, 1)")).toBe(449)
	})

	it("passes an omitted Optional Variant through as a value", () => {
		const rate = {
			name: "Module2",
			source: [
				"Sub Rate(Optional v)",
				"Debug.Print IIf(IsMissing(v), 0.2, v); IIf(falsepart:=v, truepart:=0.3, expression:=IsMissing(v))",
				"Debug.Print IsMissing(IIf(False, 1, v)); IsMissing(Choose(1, v)); IsMissing(Switch(True, v)); IsMissing(Array(1, v)(1))",
				"On Error Resume Next",
				"x = IIf(v, 1, 2)",
				"Debug.Print Err.Number",
				"Err.Clear",
				"x = Choose(v, 1)",
				"Debug.Print Err.Number",
				"Err.Clear",
				"x = Switch(v, 1)",
				"Debug.Print Err.Number",
				"End Sub"
			].join("\n")
		}

		expect(printed("Rate", {}, [rate])).toEqual([" 0.2  0.3 ", "TrueTrueTrueTrue", " 13 ", " 13 ", " 13 "])
		expect(printed("Rate 1", {}, [rate])).toEqual([" 1  1 ", "FalseFalseFalseFalse", " 0 ", " 0 ", " 0 "])
	})

	it("refuses IIf calls that do not match its parameters", () => {
		expect(errorOf("x = IIf()")).toBe(449)
		expect(errorOf("x = IIf(True, falsepart:=1)")).toBe(449)
		expect(errorOf("x = IIf(True, 1, 2, 3)")).toBe(450)
		expect(errorOf("x = IIf(True, 1, other:=2)")).toBe(448)
		expect(errorOf("x = IIf(True, 1, truepart:=2)")).toBe(448)
	})
})
