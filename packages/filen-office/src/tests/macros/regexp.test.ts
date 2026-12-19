import { describe, expect, it } from "vitest"
import { createMacroObjectBuiltins } from "../../core/macros/lang/builtins/objects"
import { MACRO_LIBRARY_CLASSES } from "../../core/macros/lang/classes"
import type { MacroNative, MacroRunResult, MacroVmOptions } from "../../core/macros/lang/vm"
import { MACRO_REGEX_LIMITS } from "../../core/macros/limits"
import { allBuiltins, main } from "./builtinsHarness"
import { makeVm, output, runProc } from "./vmHarness"

// VBScript.RegExp over the linear-time engine.

function options(extra: Partial<MacroVmOptions> = {}): MacroVmOptions {
	const natives = new Map<string, MacroNative>([...allBuiltins(), ...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES)])

	return { natives, classes: MACRO_LIBRARY_CLASSES, ...extra }
}

function lines(body: string): string[] {
	return output(main(body), options()).split("\n").slice(0, -1)
}

function run(body: string, extra: Partial<MacroVmOptions> = {}): MacroRunResult {
	return runProc(makeVm(main(body), options(extra)))
}

// Err.Number after each statement, under On Error Resume Next.
function errors(setup: string, statements: readonly string[]): number[] {
	const body = [setup, "On Error Resume Next", ...statements.flatMap(s => [s, "Debug.Print Err.Number", "Err.Clear"])].join("\n")

	return lines(body).map(Number)
}

const RE = `Dim re As Object
Set re = CreateObject("VBScript.RegExp")`

describe("VBScript.RegExp: creation and properties", () => {
	it("is created by New and CreateObject under every allowed name, with VBScript's defaults", () => {
		const body = `Dim a As New RegExp, b As Object, c As Object, d As VBScript_RegExp_55.RegExp
Set b = CreateObject("VBScript.RegExp")
Set c = CreateObject("vbscript.regexp")
Set d = New VBScript_RegExp_55.RegExp
Debug.Print TypeName(a); TypeName(b); TypeName(c); TypeName(d)
Debug.Print "[" & a.Pattern & "]"; a.Global; a.IgnoreCase; a.MultiLine
Debug.Print TypeOf b Is RegExp`

		expect(lines(body)).toEqual(["IRegExp2IRegExp2IRegExp2IRegExp2", "[]FalseFalseFalse", "True"])
	})

	it("reads back what was set", () => {
		const body = `${RE}
re.Pattern = "a+"
re.Global = True
re.IgnoreCase = 1
re.MultiLine = "True"
Debug.Print re.Pattern; re.Global; re.IgnoreCase; re.MultiLine`

		expect(lines(body)).toEqual(["a+TrueTrueTrue"])
	})

	it("refuses unknown members, Set and assignments to methods, and Null text", () => {
		expect(
			errors(RE, [
				"re.Frobnicate",
				"x = re.constructor",
				'x = CallByName(re, "__proto__", 2)',
				"re.Test = 1",
				"Set re.Pattern = re",
				"re.Pattern = Null",
				"x = re.Test(Null)",
				'x = re.Replace("a", Null)',
				"x = re",
				"re.Nope = 1"
			])
		).toEqual([438, 438, 438, 450, 450, 94, 94, 94, 438, 438])
	})

	it("treats escape-attempt names as plain pattern text", () => {
		const body = `${RE}
re.Pattern = "__proto__|constructor"
re.Global = True
Debug.Print re.Replace("constructor and __proto__ and prototype", "x")
re.Pattern = "toString"
Debug.Print re.Test("x.toString()"); re.Test("valueOf")`

		expect(lines(body)).toEqual(["x and x and prototype", "TrueFalse"])
	})
})

describe("VBScript.RegExp: Test", () => {
	it("finds a match anywhere, whatever Global says", () => {
		const body = `${RE}
re.Pattern = "\\d{3}-\\d{4}"
Debug.Print re.Test("call 555-1234 now"); re.Test("call 55-1234")
re.Global = True
Debug.Print re.Test("call 555-1234 now")
re.Pattern = ""
Debug.Print re.Test("")`

		expect(lines(body)).toEqual(["TrueFalse", "True", "True"])
	})

	it("follows IgnoreCase and MultiLine, recompiling when they change", () => {
		const body = `${RE}
re.Pattern = "^abc$"
Debug.Print re.Test("ABC"); re.Test("x" & Chr(10) & "abc")
re.IgnoreCase = True
Debug.Print re.Test("ABC")
re.MultiLine = True
Debug.Print re.Test("x" & Chr(10) & "ABC" & Chr(13) & Chr(10) & "y")
re.IgnoreCase = False
Debug.Print re.Test("x" & Chr(10) & "ABC")`

		expect(lines(body)).toEqual(["FalseFalse", "True", "True", "False"])
	})

	it("converts its argument to text", () => {
		const body = `${RE}
re.Pattern = "^4\\.5$"
Debug.Print re.Test(4.5); re.Test(Empty)`

		expect(lines(body)).toEqual(["TrueFalse"])
	})
})

describe("VBScript.RegExp: Execute", () => {
	it("returns only the first match unless Global is set", () => {
		const body = `${RE}
Dim mc As Object
re.Pattern = "o"
Set mc = re.Execute("foo boo")
Debug.Print mc.Count; mc(0).FirstIndex
re.Global = True
Set mc = re.Execute("foo boo")
Debug.Print mc.Count; mc.Item(3).FirstIndex; TypeName(mc); TypeName(mc(0))`

		expect(lines(body)).toEqual([" 1  1 ", " 4  6 IMatchCollection2IMatch2"])
	})

	it("exposes Value, FirstIndex, Length and SubMatches, Empty for a group that took no part", () => {
		const body = `${RE}
Dim m As Object, s
re.Pattern = "(\\w+)@(\\w+)(\\.com)?"
re.Global = True
For Each m In re.Execute("mail ann@example.com or bob@test")
    Debug.Print m; "|"; m.Value; "|"; m.FirstIndex; m.Length; m.SubMatches.Count
    Debug.Print m.SubMatches(0); "/"; m.SubMatches.Item(1); "/"; IsEmpty(m.SubMatches(2))
    For Each s In m.SubMatches
        Debug.Print "["; s; "]";
    Next
    Debug.Print
Next
Debug.Print TypeName(re.Execute("a@b")(0).SubMatches)`

		expect(lines(body)).toEqual([
			"ann@example.com|ann@example.com| 5  15  3 ",
			"ann/example/False",
			"[ann][example][.com]",
			"bob@test|bob@test| 24  8  3 ",
			"bob/test/True",
			"[bob][test][]",
			"ISubMatches"
		])
	})

	it("moves on one position after an empty match, as VBScript does", () => {
		const body = `${RE}
Dim m As Object, s As String
re.Pattern = "a*"
re.Global = True
For Each m In re.Execute("baac")
    s = s & m.FirstIndex & ":" & m.Value & ","
Next
Debug.Print s; re.Execute("baac").Count`

		expect(lines(body)).toEqual(["0:,1:aa,3:,4:, 4 "])
	})

	it("returns an empty collection when nothing matches, and refuses indexes out of range", () => {
		expect(
			errors(
				`${RE}
re.Pattern = "(x)"
Dim mc As Object, m As Object
Set mc = re.Execute("abc")
Debug.Print mc.Count
re.Pattern = "(b)"
Set m = re.Execute("abc")(0)`,
				["x = mc(0)", 'x = re.Execute("abc")(1)', "x = m.SubMatches(1)", "x = m.SubMatches(-1)", "m.Value = 1", "mc.Count = 2"]
			)
		).toEqual([0, 5, 5, 5, 5, 450, 450])
	})

	it("hands out the matches it holds after the source variable changes", () => {
		const body = `${RE}
Dim text As String, mc As Object
text = "one two three"
re.Pattern = "\\w+"
re.Global = True
Set mc = re.Execute(text)
text = ""
re.Pattern = "zzz"
Debug.Print mc.Count; mc(2).Value; mc(1)`

		expect(lines(body)).toEqual([" 3 threetwo"])
	})

	it("raises error 7 past the matches cap, trappably", () => {
		const n = MACRO_REGEX_LIMITS.matchesPerExecute
		const body = `${RE}
re.Pattern = "a"
re.Global = True
Debug.Print re.Execute(String(${n}, "a")).Count
On Error Resume Next
Set mc = re.Execute(String(${n + 1}, "a"))
Debug.Print Err.Number`

		expect(lines(body)).toEqual([` ${n} `, " 7 "])
	})
})

describe("VBScript.RegExp: Replace", () => {
	it("replaces the first match, or every match under Global", () => {
		const body = `${RE}
re.Pattern = "o"
Debug.Print re.Replace("foo boo", "0")
re.Global = True
Debug.Print re.Replace("foo boo", "0")
Debug.Print re.Replace("xyz", "0")`

		expect(lines(body)).toEqual(["f0o boo", "f00 b00", "xyz"])
	})

	it("expands every $ form as JScript's GetSubstitution does", () => {
		const body = `${RE}
re.Pattern = "(\\w)(\\d)"
Debug.Print re.Replace("<a1>", "[$2$1]")
Debug.Print re.Replace("<a1>", "[$&]")
Debug.Print re.Replace("<a1>", "[$\`]")
Debug.Print re.Replace("<a1>", "[$']")
Debug.Print re.Replace("<a1>", "[$$1]")
Debug.Print re.Replace("<a1>", "[$0][$3][$][$x]$")
Debug.Print re.Replace("<a1>", "[$01][$10][$21]")`

		expect(lines(body)).toEqual(["<[1a]>", "<[a1]>", "<[<]>", "<[>]>", "<[$1]>", "<[$0][$3][$][$x]$>", "<[a][a0][11]>"])
	})

	it("reads two-digit group numbers when the pattern has that many groups", () => {
		const groups = "(.)".repeat(12)
		const body = `${RE}
re.Pattern = "${groups}"
Debug.Print re.Replace("abcdefghijkl", "$12$11$10$1$13")`

		expect(lines(body)).toEqual(["lkjaa3"])
	})

	it("drops a group that took no part and honours IgnoreCase and MultiLine", () => {
		const body = `${RE}
re.Pattern = "(x)?(b)"
re.Global = True
Debug.Print re.Replace("abxb", "[$1$2]")
re.Pattern = "^a"
re.IgnoreCase = True
re.MultiLine = True
Debug.Print re.Replace("Ab" & Chr(10) & "ab", "-")`

		expect(lines(body)).toEqual(["a[b][xb]", "-b", "-b"])
	})

	it("replaces empty matches between every character under Global", () => {
		const body = `${RE}
re.Pattern = ""
re.Global = True
Debug.Print re.Replace("abc", "-")`

		expect(lines(body)).toEqual(["-a-b-c-"])
	})
})

describe("VBScript.RegExp: refusals and errors", () => {
	it("raises the engine's trappable errors from Test, Execute and Replace, never from setting Pattern", () => {
		expect(
			errors(RE, [
				're.Pattern = "(a)\\1"',
				'x = re.Test("aa")',
				're.Pattern = "a(?=b)"',
				'Set x = re.Execute("ab")',
				're.Pattern = "(a{1000}){1000}"',
				'x = re.Replace("a", "b")',
				're.Pattern = "a{2000}"',
				'x = re.Test("a")',
				`re.Pattern = String(${MACRO_REGEX_LIMITS.patternChars + 1}, "a")`,
				'x = re.Test("a")',
				're.Pattern = "(a"',
				'x = re.Test("a")'
			])
		).toEqual([0, 5017, 0, 5017, 0, 5017, 0, 5017, 0, 5017, 0, 5020])
	})
})

describe("VBScript.RegExp: budget and ledger", () => {
	it("charges a pathological pattern's scan to the instruction budget, linearly", () => {
		const body = `${RE}
re.Pattern = "(a*)*b"
Debug.Print re.Test(String(200000, "a"))`
		const result = run(body)

		expect(result.outcome).toBe("done")
		expect(result.output).toBe("False\n")
		// At least one step per position, far under quadratic.
		expect(result.instructions).toBeGreaterThan(200_000)
		expect(result.instructions).toBeLessThan(50_000_000)

		const stopped = run(body, { limits: { instructions: 1_000_000 } })

		expect(stopped.outcome).toBe("terminated")
		expect(stopped.termination).toBe("instructions")
	})

	it("charges Replace's template walk per part, even where every part expands to nothing", () => {
		// 2001 empty matches, each walking 2000 `$&` parts that copy nothing: 4M parts, every one paid.
		const body = `${RE}
re.Pattern = "x*"
re.Global = True
Debug.Print Len(re.Replace(String(2000, "a"), Replace(String(2000, "#"), "#", "$&")))`
		const result = run(body)

		expect(result.outcome).toBe("done")
		expect(result.output).toBe(" 2000 \n")
		expect(result.instructions).toBeGreaterThan(4_000_000)

		const stopped = run(body, { limits: { instructions: 2_000_000 } })

		expect(stopped.outcome).toBe("terminated")
		expect(stopped.termination).toBe("instructions")
	})

	it("terminates a Replace whose output grows past the ledger, untrappably", () => {
		const body = `${RE}
On Error Resume Next
re.Pattern = "a"
re.Global = True
x = re.Replace(String(20000, "a"), "$\`")
Debug.Print "survived"`
		const result = run(body, { limits: { ledgerBytes: 4 * 1024 * 1024 } })

		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("memory")
		expect(result.output).toBe("")
	})

	it("charges Execute's matches to the ledger and terminates when they cannot fit", () => {
		const body = `${RE}
Dim keep As New Collection, i As Long
re.Pattern = "(a)(a)?"
re.Global = True
For i = 1 To 50
    keep.Add re.Execute(String(50000, "a"))
Next
Debug.Print "survived"`
		const result = run(body, { limits: { ledgerBytes: 8 * 1024 * 1024 } })

		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("memory")
		expect(result.ledgerPeak).toBeLessThanOrEqual(8 * 1024 * 1024)
	})

	it("lets the ledger reclaim a dropped collection", () => {
		const body = `${RE}
Dim mc As Object, i As Long
re.Pattern = "a"
re.Global = True
For i = 1 To 40
    Set mc = re.Execute(String(5000, "a"))
Next
Debug.Print mc.Count`
		const result = run(body, { limits: { ledgerBytes: 8 * 1024 * 1024 } })

		expect(result.outcome).toBe("done")
		expect(result.output).toBe(" 5000 \n")
	})
})
