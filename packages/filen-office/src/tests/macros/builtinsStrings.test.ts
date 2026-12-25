import { describe, expect, it, vi } from "vitest"
import { MACRO_STRING_BUILTINS } from "../../core/macros/lang/builtins/strings"
import { MacroTermination } from "../../core/macros/lang/errors"
import { type MacroValue, numberValue, stringValue } from "../../core/macros/lang/variant"
import { MacroVm } from "../../core/macros/lang/vm"
import { MACRO_HEAP_LIMITS } from "../../core/macros/limits"
import { errorOf, first, printed, run } from "./builtinsHarness"
import { compileModules } from "./vmHarness"

// Each case: a VBA expression and the text Debug.Print shows for it (trimmed: numbers print with sign spaces).
function check(cases: readonly (readonly [string, string])[]): void {
	for (const [expression, expected] of cases) {
		expect(first(expression).trim(), expression).toBe(expected)
	}
}

describe("macro built-ins: Len, Left, Right, Mid, Trim", () => {
	it("takes strings apart, with Null passing through and the B variants counting bytes", () => {
		check([
			['Len("abc")', "3"],
			["Len(12345)", "5"],
			["Len(Empty)", "0"],
			["Len(Null)", "Null"],
			['LenB("ab")', "4"],
			['Left("hello", 2)', "he"],
			['Left$("hello", 9)', "hello"],
			['Right("hello", 3)', "llo"],
			['Mid("hello", 2, 3)', "ell"],
			['Mid("hello", 2)', "ello"],
			['"[" & Mid("hello", 9) & "]"', "[]"],
			['Left(Null, 1) & ""', ""],
			["TypeName(Left(Null, 1))", "Null"],
			['LeftB("abcd", 4)', "ab"],
			['RightB("abcd", 2)', "d"],
			['MidB("abcd", 3, 2)', "b"],
			['"[" & Trim("  a b  ") & "]"', "[a b]"],
			['"[" & LTrim("  a ") & "]"', "[a ]"],
			['"[" & RTrim("  a ") & "]"', "[  a]"],
			["Len(Trim(Chr(9)))", "1"]
		])
	})

	it("raises VBA's errors for bad arguments", () => {
		expect(errorOf('x = Mid("abc", 0)')).toBe(5)
		expect(errorOf('x = Left("abc", -1)')).toBe(5)
		expect(errorOf('x = Left("abc", Null)')).toBe(94)
		expect(errorOf("x = Len(Array(1))")).toBe(13)
		expect(errorOf("x = Left()")).toBe(449)
		expect(errorOf('x = Left("a", 1, 2)')).toBe(450)
		expect(errorOf('x = Mid(String:="abcdef", Start:=3, Length:=2)')).toBe(0)
		expect(first('Mid(Start:=3, String:="abcdef")')).toBe("cdef")
	})
})

describe("macro built-ins: searching and replacing", () => {
	it("finds text forward and backward, binary or as text", () => {
		check([
			['InStr("abcabc", "c")', "3"],
			['InStr(4, "abcabc", "c")', "6"],
			['InStr(1, "ABC", "b")', "0"],
			['InStr(1, "ABC", "b", 1)', "2"],
			['InStr("abc", "")', "1"],
			['InStr("", "a")', "0"],
			['InStr(9, "abc", "a")', "0"],
			['InStr(Null, "a")', "Null"],
			['InStr(String(50, "a") & "b", String(20, "a") & "b")', "31"],
			['InStr(1, "xxHELLOworldHELLOWORLD", "helloWORLD", 1)', "3"],
			['InStr(4, "xxHELLOworldHELLOWORLD", "helloWORLD", 1)', "13"],
			['InStrRev("abcabc", "b")', "5"],
			['InStrRev("abcabc", "b", 4)', "2"],
			['InStrRev("abcabc", "")', "6"],
			['InStrRev("ab" & String(30, "x") & "ab" & String(30, "x"), "ab" & String(30, "x"))', "33"],
			['InStrRev("ABCabc", "BCA", -1, 1)', "2"],
			['InStrRev("abc", "c", 2)', "0"]
		])
		expect(errorOf('x = InStr(0, "a", "a")')).toBe(5)
		expect(errorOf('x = InStr(1, "a", "a", 7)')).toBe(5)
		expect(errorOf('x = InStrRev("a", "a", 0)')).toBe(5)
	})

	it("replaces from start, with count and compare, as VBA", () => {
		check([
			['Replace("aaa", "a", "bb")', "bbbbbb"],
			['Replace("abcabc", "b", "X", 3)', "caXc"],
			['Replace("abcabc", "B", "x", 1, 1, 1)', "axcabc"],
			['Replace("abcabc", "b", "", 1, -1)', "acac"],
			['Replace("abc", "", "x")', "abc"],
			['"[" & Replace("abc", "a", "x", 9) & "]"', "[]"],
			['Replace("abc", "a", "x", 1, 0)', "abc"],
			['Replace("Mississippi", "SS", "s", 1, -1, 1)', "Misisippi"]
		])
		expect(errorOf('x = Replace(Null, "a", "b")')).toBe(94)
		expect(errorOf('x = Replace("a", Null, "b")')).toBe(94)
		expect(errorOf('x = Replace("a", "a", "b", 0)')).toBe(5)
		expect(errorOf('x = Replace("a", "a", "b", 1, -2)')).toBe(5)
	})

	it("splits into a String array and joins and filters it back", () => {
		expect(printed('Dim a\na = Split("a,b,,c", ",")\nDebug.Print UBound(a); TypeName(a); a(0); a(1); "[" & a(2) & "]"; a(3)')).toEqual([
			" 3 String()ab[]c"
		])
		expect(first('UBound(Split(""))')).toBe("-1 ")
		expect(printed('Dim a\na = Split("a b c", " ", 2)\nDebug.Print UBound(a); a(1)')).toEqual([" 1 b c"])
		expect(first('UBound(Split("a b", " ", 0))')).toBe("-1 ")
		expect(first('Split("aXbxc", "x", -1, 1)(2)')).toBe("c")
		expect(first('Split("abc", "")(0)')).toBe("abc")
		expect(first('Join(Array("a", "b", 1, True), "-")')).toBe("a-b-1-True")
		expect(first('Join(Split("x y z"))')).toBe("x y z")
		expect(first('"[" & Join(Array()) & "]"')).toBe("[]")
		expect(first('Join(Filter(Array("apple", "berry", "grape"), "ap"), ",")')).toBe("apple,grape")
		expect(first('Join(Filter(Array("apple", "berry", "grape"), "AP", False, 1), ",")')).toBe("berry")
		expect(first('UBound(Filter(Array("a"), "z"))')).toBe("-1 ")
		expect(errorOf("x = Split(Null)")).toBe(94)
		expect(errorOf("x = Join(1)")).toBe(13)
		expect(errorOf("Dim m(1, 1)\nx = Join(m)")).toBe(5)
	})

	it("searches pathological inputs in linear time", () => {
		const started = performance.now()

		expect(first('InStr(String(200000, "a"), String(100000, "a") & "b")').trim()).toBe("0")
		expect(first('InStr(1, String(200000, "a"), String(100000, "A") & "b", 1)').trim()).toBe("0")
		expect(first('InStrRev(String(200000, "a"), "b" & String(100000, "a"))').trim()).toBe("0")
		expect(first('Len(Replace(String(200000, "a"), String(1000, "a") & "b", "x"))').trim()).toBe("200000")
		expect(performance.now() - started).toBeLessThan(5000)
	})

	it("walks every match of a long text within the instruction budget", () => {
		const forward = (needle: string, compare: number): string =>
			`p = InStr(1, s, "${needle}", ${compare})\nDo While p > 0\n    n = n + 1\n    p = InStr(p + 1, s, "${needle}", ${compare})\nLoop`
		const backward = (needle: string, compare: number): string =>
			`p = InStrRev(s, "${needle}", -1, ${compare})\nDo While p > 1\n    n = n + 1\n    p = InStrRev(s, "${needle}", p - 1, ${compare})\nLoop`

		for (const loop of [
			forward("the", 0),
			forward("THE", 1),
			forward("quick brown", 0),
			backward("the", 0),
			backward("THE", 1),
			backward("quick brown", 0)
		]) {
			const result = run(
				`Dim s As String, p As Long, n As Long\ns = Replace(Space(10000), " ", "and the quick brown ")\n${loop}\nDebug.Print Len(s); n`
			)

			expect(result.outcome, loop).toBe("done")
			expect(result.output.trim(), loop).toBe("200000  10000")
		}
	})

	it("finds a match wherever it lies in the text", () => {
		const body = (needle: string, compare: number): string =>
			[
				"Dim s As String, i As Long, misses As Long",
				"For i = 1 To 500",
				`    s = String(i - 1, "a") & "${needle}" & String(500 - i, "a")`,
				`    If InStr(1, s, "${needle}", ${compare}) <> i Then misses = misses + 1`,
				`    If InStrRev(s, "${needle}", -1, ${compare}) <> i Then misses = misses + 1`,
				`    If InStr(i + 1, s, "${needle}", ${compare}) <> 0 Then misses = misses + 1`,
				`    If InStrRev(s, "${needle}", i + ${needle.length - 2}, ${compare}) <> 0 Then misses = misses + 1`,
				"Next",
				"Debug.Print misses"
			].join("\n")

		for (const needle of ["ba", "aab", "baa", "aaaaaaaaab", "baaaaaaaaa"]) {
			const unique = needle.replace("b", "bcb")

			expect(printed(body(unique, 0)), unique).toEqual([" 0 "])
			expect(printed(body(unique, 1)), unique).toEqual([" 0 "])
		}
	})
})

describe("macro built-ins: case, comparison and characters", () => {
	it("maps case one code unit for one", () => {
		check([
			['UCase("abcé")', "ABCÉ"],
			['LCase("ABCÉ")', "abcé"],
			['Len(UCase("ß"))', "1"],
			["Len(LCase(ChrW(&H130)))", "1"],
			['StrConv("hello wORLD", 3)', "Hello World"],
			['StrConv("abc", 1)', "ABC"],
			['StrConv("ABC", 2)', "abc"],
			['StrComp("a", "B", 1)', "-1"],
			['StrComp("a", "A", 0)', "1"],
			['StrComp("a", "A", 1)', "0"],
			['StrComp("a", Null)', "Null"],
			['StrReverse("abc")', "cba"]
		])
		expect(errorOf('x = StrConv("a", 64)')).toBe(438)
		expect(errorOf('x = StrConv("a", 0)')).toBe(5)
		expect(errorOf("x = StrReverse(Null)")).toBe(94)
	})

	it("builds characters through Windows-1252 and UTF-16", () => {
		check([
			['"[" & Space(3) & "]"', "[   ]"],
			['String(3, "xy")', "xxx"],
			["String(2, 65)", "AA"],
			["String(2, 321)", "AA"],
			["Chr(65)", "A"],
			["Chr(128)", "€"],
			["ChrW(8364)", "€"],
			["AscW(ChrW(-1))", "-1"],
			['Asc("€")', "128"],
			["Asc(ChrW(&H4E00))", "63"],
			['AscW("€")', "8364"],
			['Asc("Abc")', "65"]
		])
		expect(errorOf("x = Chr(256)")).toBe(5)
		expect(errorOf("x = ChrW(65536)")).toBe(5)
		expect(errorOf('x = Asc("")')).toBe(5)
		expect(errorOf("x = Space(-1)")).toBe(5)
		expect(errorOf('x = String(1, "")')).toBe(5)
	})

	it("reads and writes numbers as text", () => {
		check([
			['Val("  12 34abc")', "1234"],
			['Val("&HFF")', "255"],
			['Val("&HFFFF")', "-1"],
			['TypeName(Val("&HFFFF"))', "Integer"],
			['Val("&H10000")', "65536"],
			['Val("&O17")', "15"],
			['Val("&HFFFF&")', "65535"],
			['Val("&H8000&")', "32768"],
			['TypeName(Val("&H8000&"))', "Long"],
			['Val("&H" & Hex(40000) & "&")', "40000"],
			['Val("&O177777&")', "65535"],
			['Val("&H7FFFFFFF&")', "2147483647"],
			['Val("&HFFFFFFFF&")', "-1"],
			['Val("&H&")', "0"],
			['Val("1.5e2")', "150"],
			['Val("1d2")', "100"],
			['Val("2e")', "2"],
			['Val("abc")', "0"],
			['Val("-3.5x")', "-3.5"],
			['Val(".5")', "0.5"],
			['"[" & Str(5) & "]"', "[ 5]"],
			['"[" & Str(-5) & "]"', "[-5]"],
			['"[" & Str(1.5) & "]"', "[ 1.5]"],
			["Hex(255)", "FF"],
			["Hex(-1)", "FFFF"],
			["Hex(CLng(-1))", "FFFFFFFF"],
			["Hex(True)", "FFFF"],
			["Hex(2.5)", "2"],
			["Hex(Empty)", "0"],
			["Hex(CLngLng(-1))", "FFFFFFFFFFFFFFFF"],
			["Oct(8)", "10"],
			["Oct(-1)", "177777"]
		])
		expect(errorOf('x = Val("1" & String(500, "0"))')).toBe(6)
		expect(errorOf('x = Val("&H1FFFFFFFF")')).toBe(6)
	})
})

describe("macro built-ins: Format", () => {
	it("formats numbers and dates through core/sheet/numfmt", () => {
		check([
			['Format(1234.5, "#,##0.00")', "1,234.50"],
			['Format(0.5, "0%")', "50%"],
			['Format(1.5, "# ?/?")', "1 1/2"],
			['Format(12345, "0.00E+00")', "1.23E+04"],
			['Format(-5, "0;(0)")', "(5)"],
			['Format(0, "0;(0);\\z\\e\\r\\o")', "zero"],
			['Format(#3/15/2020#, "yyyy-mm-dd")', "2020-03-15"],
			['Format(#3/15/2020 1:05:09 PM#, "hh:nn:ss")', "13:05:09"],
			['Format(#3/15/2020 1:05:09 PM#, "h:mm AM/PM")', "1:05 PM"],
			['Format(0.25, "hh:nn AMPM")', "06:00 AM"],
			['Format(#3/15/2020#, "q")', "1"],
			['Format(#3/15/2020#, "ww")', "12"],
			['Format(#3/15/2020#, "w")', "1"],
			['Format(#3/15/2020#, "w", 2)', "7"],
			['Format(#3/15/2020#, "y")', "75"],
			['Format(#3/15/2020#, "dddd, mmmm d")', "Sunday, March 15"],
			['Format(#3/15/2020#, "ddddd")', "3/15/2020"],
			['Format(#3/15/2020 1:05:09 PM#, "c")', "3/15/2020 1:05:09 PM"],
			['Format(#3/15/2020 1:05:09 PM#, "ttttt")', "1:05:09 PM"],
			['Format(#1/1/1800#, "yyyy-mm-dd ddd")', "1800-01-01 Wed"],
			['Format(#12/29/1899 6:00:00 AM#, "yy/m/d hh:nn")', "99/12/29 06:00"],
			['Format("12", "0.00")', "12.00"],
			['Format("x", "0.00")', "x"],
			['Format("3/15/2020", "mmm yyyy")', "Mar 2020"],
			["Format(123)", "123"],
			["Format(0.1 + 0.2)", "0.3"],
			["Format(True)", "True"],
			['Format(Null, "0")', "Null"],
			['Format(Null, "0;0;0;\\n\\o\\n\\e")', "none"],
			['Format("abc", "\\x0")', "abc"],
			['Format(5, "\\m\\i\\n 0")', "min 5"]
		])
	})

	it("shows an underscore as written", () => {
		check([
			['Format(#1/2/2020 3:04:05 AM#, "yyyymmdd_hhnnss")', "20200102_030405"],
			['Format(#1/2/2020 3:04:05 AM#, "yyyymmdd_hhmmss")', "20200102_030405"],
			['Format(#1/2/2020#, "yyyy_mm_dd")', "2020_01_02"],
			['Format(#1/2/2020#, "yyyy\\_mm\\_dd")', "2020_01_02"],
			['Format(12, "000_000")', "000_012"],
			['Format(-12, "0_;(0)")', "(12)"]
		])
	})

	it("shows a time to the nearest second, as CStr, Day and Second do", () => {
		check([
			['Format(#1/1/2020 11:59:59 PM# + 0.7 / 86400, "yyyy-mm-dd hh:nn:ss")', "2020-01-02 00:00:00"],
			['Format(#1/1/2020 11:59:59 PM# + 0.7 / 86400, "Short Date")', "1/2/2020"],
			["Day(#1/1/2020 11:59:59 PM# + 0.7 / 86400)", "2"],
			['Format(#1/1/2020 11:59:59 PM# + 0.3 / 86400, "yyyy-mm-dd hh:nn:ss")', "2020-01-01 23:59:59"],
			['Format(#12/31/2020 11:59:59 PM# + 0.7 / 86400, "q yyyy")', "1 2021"],
			['Format(#10:29:59 AM# + 0.7 / 86400, "hh:nn")', "10:30"],
			['Format(#10:29:59 AM# + 0.7 / 86400, "Short Time")', "10:30"],
			['Format(1 / 7, "hh:nn:ss")', "03:25:43"],
			['Format(-1 / 7, "hh:nn:ss")', "03:25:43"],
			// Decimals of a second and elapsed times show the value itself.
			['Format(#10:29:59 AM# + 0.7 / 86400, "hh:nn:ss.000")', "10:29:59.700"],
			['Format(1.5 + 0.7 / 86400, "[h]:nn:ss.0")', "36:00:00.7"],
			// The section is picked by the value itself, and the last half second stays within the range.
			['Format(0.7 / 86400, "[<0.00001]\\n\\o;ss")', "no"],
			['Format(#12/31/9999 11:59:59 PM# + 0.7 / 86400, "yyyy-mm-dd hh:nn:ss")', "9999-12-31 23:59:59"]
		])
	})

	it("applies date rules only in the section the value shows in", () => {
		check([
			['Format(-1, "0.00;-0.00;0.00;N/A")', "-1.00"],
			['Format(1, "0.00;-0.00;0.00;N/A")', "1.00"],
			['Format(0, "0.00;-0.00;0.00;N/A")', "0.00"],
			['Format(3000000, "#,##0;-#,##0;0;N/A")', "3,000,000"],
			['Format(-3000000, "#,##0;-#,##0;0;N/A")', "-3,000,000"],
			['Format(5, "0;yyyy-mm-dd")', "5"],
			['Format(-43905, "0;yyyy-mm-dd")', "2020-03-15"],
			['Format(-1, "0;yyyy-mm-dd ddd")', "1899-12-31 Sun"],
			['Format(1, "yyyy-mm-dd;0")', "1899-12-31"],
			['Format(-5, "yyyy-mm-dd;(0)")', "(5)"],
			['Format(-1, "yyyy-mm-dd")', "1899-12-29"],
			['Format(5, "[=5]0;yyyy")', "5"],
			['Format(50, "[=5]0;yyyy")', "1900"]
		])
		// The negative section shows; its h and s are the hour and the second of day 2 (unescaped letters are tokens).
		expect(first('Format(-2, "0 hrs;(0) hrs")')).toBe("(0) 0r0")
		expect(errorOf('x = Format(3000000, "yyyy;0")')).toBe(6)
	})

	it("shows an empty section with the first section's format", () => {
		check([
			['Format(-5, "0;;0")', "-5"],
			['Format(-5, "0;")', "-5"],
			['Format(-5, "$#,##0;;\\Z\\e\\r\\o")', "-$5"],
			['Format(0, "$#,##0;;\\Z\\e\\r\\o")', "Zero"],
			['Format(0, "0;-0;")', "0"],
			['Format(0, "0.0;-0;;x")', "0.0"],
			['Format(-5, "0.0;-0;;x")', "-5"],
			['Format(0, "yyyy;0;")', "1899"],
			['Format(-1, "yyyy-mm-dd;")', "1899-12-29"],
			['Format(5, ";0")', ""],
			['Format(-5, "0;""""")', ""]
		])
	})

	it("reads [<n], [>n] and [=n] as conditions of a number code", () => {
		check([
			['Format(2, "[<0]0")', "2"],
			['Format(5, "[<0]0;[>3]0.00")', "5.00"],
			['Format(-5, "[>3]0.0;[<0]0")', "5"],
			['Format(5, "[>=5]\\h\\i;0")', "hi"],
			['Format(4, "[<=-1.5]0;0.0")', "4.0"],
			['Format(5, "[>3]yyyy;0")', "1900"],
			['Format(1, "[>3]yyyy;0")', "1"]
		])
		// A malformed condition is shown as written; an unquoted < or > makes the code a string code.
		expect(first('Format(5, "[=x]0")')).toBe("[=x]5")
		expect(first('Format(5, "[<x]0")')).toBe("[x]05")
		expect(first('Format(5, "[>x]0")')).toBe("[x]05")
	})

	it("checks the date range for elapsed times", () => {
		check([
			['Format(1.5, "[h]")', "36"],
			['Format(0.5, "[m]")', "720"]
		])
	})

	it("shows a negative elapsed time with the sign a number would show", () => {
		check([
			['Format(-1.5, "[h]")', "-36"],
			['Format(-1.5, "0;[h]")', "36"],
			['Format(-1.5, "0;[h]:mm")', "36:00"],
			['Format(-5, "[h];")', "-120"],
			['Format(-5, "[s];;")', "-432000"],
			['Format(-0.5, "[h];")', "-12"],
			['Format(-0.5, "[h]:mm;")', "-12:00"],
			['Format(0, "0;0;[h]")', "0"],
			['Format(-1.5, "[<0][h];0")', "36"],
			['Format(-1.5, "[>5]0;[h]")', "-36"],
			['Format(-1.5, "[<5][h];0")', "-36"],
			['Format(-1.5, "[>=0]0;[h]")', "36"]
		])
		expect(errorOf('x = Format(1e15, "[s]")')).toBe(6)
		expect(errorOf('x = Format(-1e15, "0;[h]")')).toBe(6)
	})

	it("shows AM/PM and A/P without an hour as the half of the day", () => {
		check([
			['Format(1.5, "AMPM")', "PM"],
			['Format(1.25, "AMPM")', "AM"],
			['Format(1.5, "AM/PM")', "PM"],
			['Format(1.5, "am/pm")', "pm"],
			['Format(1.5, "A/P")', "P"],
			['Format(1.25, "a/p")', "a"],
			['Format(0.75, "h am/pm")', "6 pm"],
			['Format(0.25, "h a/p")', "6 a"],
			['Format(0.75, "h:nn A/P")', "6:00 P"]
		])
	})

	it("knows VBA's named formats", () => {
		check([
			['Format(1234.567, "Standard")', "1,234.57"],
			['Format(1234.567, "Currency")', "$1,234.57"],
			['Format(-5, "Currency")', "($5.00)"],
			['Format(1234.567, "Fixed")', "1234.57"],
			['Format(0.256, "Percent")', "25.60%"],
			['Format(1234.5, "Scientific")', "1.23E+03"],
			['Format(1234.5, "General Number")', "1234.5"],
			['Format(1, "Yes/No")', "Yes"],
			['Format(0, "On/Off")', "Off"],
			['Format(True, "True/False")', "True"],
			['Format(#3/15/2020#, "Long Date")', "Sunday, March 15, 2020"],
			['Format(#3/15/2020#, "Medium Date")', "15-Mar-20"],
			['Format(#3/15/2020#, "Short Date")', "3/15/2020"],
			['Format(#1:05:09 PM#, "Long Time")', "1:05:09 PM"],
			['Format(#1:05:09 PM#, "Medium Time")', "01:05 PM"],
			['Format(#1:05:09 PM#, "Short Time")', "13:05"],
			['Format(#3/15/2020 1:05:09 PM#, "General Date")', "3/15/2020 1:05:09 PM"]
		])
	})

	it("fills string placeholders as VBA", () => {
		check([
			['Format("abc", ">")', "ABC"],
			['Format("ABC", "<")', "abc"],
			['"[" & Format("abc", "@@@@@") & "]"', "[  abc]"],
			['"[" & Format("abc", "!@@@@@") & "]"', "[abc  ]"],
			['"[" & Format("abc", "&&&&&") & "]"', "[abc]"],
			['Format("abcdef", "@@@")', "abcdef"],
			['Format("abcdef", "!@@@")', "abcdef"],
			['Format("5551234", "@@@-@@@@")', "555-1234"],
			['Format("abc", ">@-@@")', "A-BC"],
			['Format("", "@;\\e\\m\\p\\t\\y")', "empty"],
			['Format(123, "@@@@@")', "123"]
		])
		expect(first('"[" & Format(123, "@@@@@") & "]"')).toBe("[  123]")
	})

	it("formats with FormatNumber, FormatCurrency, FormatPercent and FormatDateTime", () => {
		check([
			["FormatNumber(1234.567)", "1,234.57"],
			["FormatNumber(1234.567, 0)", "1,235"],
			["FormatNumber(-0.5, 1, 0)", "-.5"],
			["FormatNumber(-1, 0, , -1)", "(1)"],
			["FormatNumber(1234.5, 1, , , 0)", "1234.5"],
			["FormatCurrency(1234.5)", "$1,234.50"],
			["FormatPercent(0.256)", "25.60%"],
			["FormatPercent(0.256, 0)", "26%"],
			["FormatDateTime(#3/15/2020 1:05:09 PM#)", "3/15/2020 1:05:09 PM"],
			["FormatDateTime(#3/15/2020 1:05:09 PM#, 1)", "Sunday, March 15, 2020"],
			["FormatDateTime(#3/15/2020 1:05:09 PM#, 2)", "3/15/2020"],
			["FormatDateTime(#3/15/2020 1:05:09 PM#, 3)", "1:05:09 PM"],
			["FormatDateTime(#3/15/2020 1:05:09 PM#, 4)", "13:05"]
		])
		expect(errorOf("x = FormatDateTime(Now, 5)")).toBe(5)
		expect(errorOf("x = FormatNumber(1, 100)")).toBe(5)
		expect(errorOf('x = FormatNumber("abc")')).toBe(13)
	})

	it("refuses an over-long code and a date outside the OLE range", () => {
		expect(errorOf('x = Format(1, String(2000, "0"))')).toBe(5)
		expect(errorOf('x = Format(3000000, "yyyy")')).toBe(6)
	})
})

describe("macro built-ins: limits", () => {
	it("refuses a single over-cap string with error 7 before building it", () => {
		const over = MACRO_HEAP_LIMITS.stringChars + 1

		expect(errorOf(`x = Space(${over})`)).toBe(7)
		expect(errorOf(`x = String(${over}, "x")`)).toBe(7)
		expect(errorOf('x = Replace(String(1000, "a"), "a", String(20000, "b"))')).toBe(7)
		expect(errorOf('x = Split(String(4100000, ","), ",")')).toBe(7)
	})

	it("ends the run when a result does not fit the heap ledger, even under On Error Resume Next", () => {
		const result = run('On Error Resume Next\nDim s As String\ns = Space(3000000)\nDebug.Print "after"', {
			limits: { ledgerBytes: 4 * 1024 * 1024 }
		})

		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("memory")
		expect(result.output).toBe("")
	})

	it("charges searches to the instruction budget", () => {
		const result = run('Dim s As String, i As Long\ns = Space(1000000)\nFor i = 1 To 1000\n    x = InStr(s, "x")\nNext', {
			limits: { instructions: 5_000_000 }
		})

		expect(result.termination).toBe("instructions")
	})

	it("charges every result before allocating it", () => {
		const program = compileModules("Sub Main()\nEnd Sub", MACRO_STRING_BUILTINS)
		const repeat = vi.spyOn(String.prototype, "repeat")
		const fromCharCode = vi.spyOn(String, "fromCharCode")
		const upper = vi.spyOn(String.prototype, "toUpperCase")
		const long = stringValue("ab".repeat(200_000))
		const cases: readonly (readonly [string, (vm: MacroVm) => readonly MacroValue[]])[] = [
			["space", () => [numberValue(1_000_000, "long")]],
			["string", () => [numberValue(1_000_000, "long"), stringValue("x")]],
			["replace", () => [long, stringValue("a"), stringValue("xyz")]],
			[
				"join",
				vm => {
					const array = vm.newArray([[0, 1]])

					array.data[0] = long
					array.data[1] = long

					return [array]
				}
			],
			["strreverse", () => [long]],
			["ucase", () => [long]],
			["split", () => [long, stringValue("a")]],
			["mid", () => [long, numberValue(2, "long")]],
			["format", () => [long, stringValue("@")]]
		]

		try {
			for (const [name, makeArgs] of cases) {
				const vm = new MacroVm(program, { limits: { ledgerBytes: 64 * 1024 } })
				const args = makeArgs(vm)

				repeat.mockClear()
				fromCharCode.mockClear()
				upper.mockClear()

				expect(() => MACRO_STRING_BUILTINS.get(name)!.call(vm, args, undefined), name).toThrow(MacroTermination)
				expect(repeat, name).not.toHaveBeenCalled()
				expect(fromCharCode, name).not.toHaveBeenCalled()
				expect(upper, name).not.toHaveBeenCalled()
			}
		} finally {
			repeat.mockRestore()
			fromCharCode.mockRestore()
			upper.mockRestore()
		}
	})
})
