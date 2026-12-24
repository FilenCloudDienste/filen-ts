import { describe, expect, it } from "vitest"
import { errorOf, first, printed } from "./builtinsHarness"

function check(cases: readonly (readonly [string, string])[]): void {
	for (const [expression, expected] of cases) {
		expect(first(expression).trim(), expression).toBe(expected)
	}
}

const CLASS1 = { name: "Class1", kind: "class" as const, source: "Public Value As Long" }

describe("macro built-ins: conversions", () => {
	it("converts with VBA's Let-coercion and banker's rounding", () => {
		check([
			["CInt(2.5)", "2"],
			["CInt(3.5)", "4"],
			["CInt(-2.5)", "-2"],
			['CLng("12")', "12"],
			['TypeName(CLng("12"))', "Long"],
			['CBool("True")', "True"],
			["CBool(0)", "False"],
			["CBool(-3)", "True"],
			['CDbl("1.5")', "1.5"],
			["CSng(1.1)", "1.1"],
			["TypeName(CSng(1))", "Single"],
			["CCur(1.23456)", "1.2346"],
			["TypeName(CCur(1))", "Currency"],
			["CByte(255)", "255"],
			["CLngLng(2 ^ 40)", "1099511627776"],
			["TypeName(CLngPtr(1))", "LongLong"],
			["TypeName(CDec(1))", "Double"],
			["CStr(1.5)", "1.5"],
			["CStr(True)", "True"],
			["CStr(#3/15/2020#)", "3/15/2020"],
			["CStr(CVErr(2042))", "Error 2042"],
			['CDate("2020-03-15")', "3/15/2020"],
			["CDate(43905.5)", "3/15/2020 12:00:00 PM"],
			['CVDate("1/2/2020")', "1/2/2020"],
			["TypeName(CVar(1))", "Integer"],
			["UBound(CVar(Array(1, 2)))", "1"]
		])
		expect(errorOf("x = CByte(256)")).toBe(6)
		expect(errorOf("x = CInt(40000)")).toBe(6)
		expect(errorOf('x = CDate("March 15, 2020")')).toBe(13)
		expect(errorOf('x = DateValue("March 15, 2020")')).toBe(13)
		expect(errorOf('x = CInt("abc")')).toBe(13)
		expect(errorOf("x = CInt(Null)")).toBe(94)
		expect(errorOf("x = CStr(Null)")).toBe(94)
		expect(errorOf("x = CLng(Array(1))")).toBe(13)
		expect(errorOf('x = CDate("")')).toBe(13)
		expect(errorOf("x = CVErr(70000)")).toBe(5)
	})
})

describe("macro built-ins: inspection", () => {
	it("tells what a value is", () => {
		check([
			["IsError(CVErr(5))", "True"],
			["IsError(5)", "False"],
			['IsNumeric("12")', "True"],
			['IsNumeric(" 1e3 ")', "True"],
			['IsNumeric("&HFF")', "True"],
			['IsNumeric("abc")', "False"],
			["IsNumeric(Empty)", "True"],
			["IsNumeric(Null)", "False"],
			["IsNumeric(#1/1/2020#)", "False"],
			['IsDate("3/15/2020")', "True"],
			['IsDate("abc")', "False"],
			["IsDate(#1/1/2020#)", "True"],
			["IsDate(43905)", "False"],
			// A documented deviation: no month names in date text.
			['IsDate("March 15, 2020")', "False"],
			['Format("March 15, 2020", "yyyy")', "March 15, 2020"],
			["IsEmpty(Empty)", "True"],
			['IsEmpty("")', "False"],
			["IsNull(Null)", "True"],
			["IsArray(Array())", "True"],
			["IsArray(1)", "False"],
			["IsObject(Nothing)", "True"],
			["IsObject(1)", "False"],
			["TypeName(1)", "Integer"],
			["TypeName(1&)", "Long"],
			['TypeName("a")', "String"],
			["TypeName(Null)", "Null"],
			["TypeName(Empty)", "Empty"],
			["TypeName(Nothing)", "Nothing"],
			["TypeName(Array(1))", "Variant()"],
			['TypeName(Split("a"))', "String()"],
			['VarType("a")', "8"],
			["VarType(Array(1))", "8204"],
			["VarType(CVErr(1))", "10"],
			["VarType(Nothing)", "9"]
		])
	})

	it("sees objects and omitted arguments as themselves", () => {
		const lines = printed(
			"Dim o As Class1, v\nSet o = New Class1\nDebug.Print TypeName(o); IsObject(o); VarType(o); IsEmpty(v)\nShow\nShow 1",
			{},
			[
				CLASS1,
				{
					name: "Module2",
					source: "Sub Show(Optional v)\n    Debug.Print IsMissing(v); TypeName(v); VarType(v); IsError(v)\nEnd Sub"
				}
			]
		)

		expect(lines).toEqual(["Class1True 9 True", "TrueError 10 True", "FalseInteger 2 False"])
		expect(errorOf("x = IsMissing()")).toBe(449)
		expect(errorOf("x = TypeName(1, 2)")).toBe(450)
		expect(errorOf("x = TypeName(Foo:=1)")).toBe(448)
		expect(first("TypeName(VarName:=1)")).toBe("Integer")
	})

	it("takes an omitted Optional Variant as a value where the parameter is a Variant", () => {
		const lines = printed("Show", {}, [
			{
				name: "Module2",
				source: [
					"Sub Show(Optional v)",
					"Debug.Print IsEmpty(v); IsNull(v); IsNumeric(v); IsDate(v)",
					"Debug.Print IsEmpty(Expression:=v); IsMissing(CVar(v)); TypeName(CVar(Expression:=v))",
					"On Error Resume Next",
					"x = CLng(v)",
					"Debug.Print Err.Number",
					"End Sub"
				].join("\n")
			}
		])

		expect(lines).toEqual(["FalseFalseFalseFalse", "FalseTrueError", " 449 "])

		for (const name of ["IsEmpty", "IsNull", "IsNumeric", "IsDate", "CVar"]) {
			expect(errorOf(`x = ${name}()`), name).toBe(449)
			expect(errorOf(`x = ${name}(1, 2)`), name).toBe(450)
			expect(errorOf(`x = ${name}(Foo:=1)`), name).toBe(448)
		}
	})
})
