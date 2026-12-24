import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { errorMessage, MacroTermination, type MacroTerminationReason, raise, terminate } from "../../core/macros/lang/errors"
import { arrayCost, ropeCost } from "../../core/macros/lang/ledger"
import {
	detachText,
	EMPTY,
	type MacroNativeContext,
	type MacroNativeObject,
	type MacroNativeResult,
	NOTHING,
	numberValue,
	sliceText,
	stringValue
} from "../../core/macros/lang/variant"
import { type MacroNative, type MacroRunResult, type MacroStep, MacroVm, type MacroVmOptions } from "../../core/macros/lang/vm"
import { MACRO_HEAP_LIMITS, MACRO_LEDGER_COSTS, MACRO_RUN_LIMITS, MACRO_UTF16_UNIT_BYTES } from "../../core/macros/limits"
import { splitAttributes } from "../../core/macros/ovba/modules"
import { budget } from "../timing"
import { allBuiltins, run } from "./builtinsHarness"
import { compileModules, finish, makeVm, output, procedureIndex, runProc, type VmModule } from "./vmHarness"

const main = (body: string): string => `Sub Main()\n${body}\nEnd Sub`

// The engine's collector, to measure what a run leaves alive.
setFlagsFromString("--expose-gc")

const collect = runInNewContext("gc") as () => void

function heapUsed(): number {
	collect()
	collect()

	return process.memoryUsage().heapUsed
}

// A class whose Class_Terminate leaves a trace in the output.
const TRACKED: VmModule = {
	name: "Tracked",
	kind: "class",
	source: `Private Sub Class_Terminate()
    Debug.Print "terminate"
End Sub`
}

describe("macro VM: statements", () => {
	it("runs arithmetic, strings and Debug.Print with VBA's number spacing and print zones", () => {
		expect(output(main('Debug.Print 1 + 2\nDebug.Print "a" & "b"; 3\nDebug.Print -4\nDebug.Print "x", "y"'))).toBe(
			" 3 \nab 3 \n-4 \nx             y\n"
		)
	})

	it("loops and branches", () => {
		const source = main(`Dim i As Integer, s As Long
For i = 1 To 10
    If i Mod 2 = 0 Then s = s + i
Next i
Debug.Print s
Do While s > 0
    s = s - 7
Loop
Debug.Print s
For i = 10 To 1 Step -4: Debug.Print i;: Next
Debug.Print
Select Case s
    Case Is < -3: Debug.Print "low"
    Case -3 To 0: Debug.Print "mid"
    Case Else: Debug.Print "high"
End Select
Do
    s = s + 1
    If s = 0 Then Exit Do
Loop Until s > 100
Debug.Print s`)

		expect(output(source)).toBe(" 30 \n-5 \n 10  6  2 \nlow\n 0 \n")
	})

	it("leaves the Do loop around a While...Wend with Exit Do", () => {
		const source = main(`Dim n As Long, i As Long
Do
    n = n + 1
    i = 0
    While i < 3
        i = i + 1
        If i = 2 Then Exit Do
    Wend
    Debug.Print "after Wend"
Loop While n < 3
Debug.Print n; i
For n = 1 To 3
    While True
        Exit For
    Wend
Next
Debug.Print n`)

		expect(output(source)).toBe(" 1  2 \n 1 \n")
	})

	it("keeps the subject of a Select Case whose test is retried after an error handler with its own Select Case", () => {
		const source = (cases: string, handler: string): string =>
			main(`Dim x As Long, d As Long
x = 5
On Error GoTo h
Select Case x
    ${cases}
    Case Else: Debug.Print "else"
End Select
Exit Sub
h:
${handler}`)
		const inside = "Select Case Err.Number\n    Case 11: d = 2: Resume\nEnd Select"
		const after = "Select Case Err.Number\n    Case 11: d = 2\nEnd Select\nResume"

		for (const handler of [inside, after]) {
			expect(output(source('Case 10 / d: Debug.Print "matched"', handler))).toBe("matched\n")
			expect(output(source('Case 22 / d: Debug.Print "wrong"\n    Case 5: Debug.Print "matched"', handler))).toBe("matched\n")
		}
	})

	it("calls procedures with ByRef and ByVal, Optional defaults, named arguments and ParamArray", () => {
		const source = `Sub Main()
    Dim x As Long
    x = 1
    Bump x
    Debug.Print x
    BumpVal x
    Debug.Print x
    Bump (x)
    Debug.Print x
    Debug.Print Twice(21)
    Debug.Print Opt(), Opt(5), Opt(b:=2, a:=7)
    Debug.Print Total(1, 2, 3); Total()
End Sub
Sub Bump(n As Long)
    n = n + 1
End Sub
Sub BumpVal(ByVal n As Long)
    n = n + 100
End Sub
Function Twice(v)
    Twice = v * 2
End Function
Function Opt(Optional a As Integer = 3, Optional b As Integer) As Integer
    Opt = a * 10 + b
End Function
Function Total(ParamArray xs()) As Long
    Dim v
    For Each v In xs
        Total = Total + v
    Next
End Function`

		expect(output(source)).toBe(" 2 \n 2 \n 2 \n 42 \n 30            50            72 \n 6  0 \n")
	})

	it("handles arrays, ReDim Preserve, Erase and element ByRef", () => {
		const source = `Sub Main()
    Dim a() As Integer, i As Integer
    ReDim a(1 To 3)
    For i = 1 To 3: a(i) = i * i: Next
    ReDim Preserve a(1 To 5)
    a(5) = 7
    Inc a(5)
    Debug.Print a(1); a(3); a(4); a(5)
    Dim b(2) As String
    b(1) = "x"
    Erase b
    Debug.Print "[" & b(1) & "]"
    Dim m(1 To 2, 1 To 3) As Long
    m(2, 3) = 5
    Dim v
    v = m
    m(2, 3) = 6
    Debug.Print v(2, 3); m(2, 3)
End Sub
Sub Inc(ByRef n As Integer)
    n = n + 1
End Sub`

		expect(output(source)).toBe(" 1  9  0  8 \n[]\n 5  6 \n")
	})

	it("stores through With, user-defined Types, fixed-length strings, Mid, LSet and RSet", () => {
		const source = `Type Point
    X As Long
    Label As String * 4
End Type
Sub Main()
    Dim p As Point, q As Point
    p.X = 3
    p.Label = "abcdef"
    q = p
    q.X = 9
    Debug.Print p.X; q.X; "[" & p.Label & "]"
    Dim s As String
    s = "hello world"
    Mid(s, 1, 5) = "HELLO!!"
    Debug.Print s
    Dim f As String
    f = "12345"
    LSet f = "ab"
    Debug.Print "[" & f & "]";
    RSet f = "ab"
    Debug.Print "[" & f & "]"
End Sub`

		expect(output(source)).toBe(" 3  9 [abcd]\nHELLO world\n[ab   ][   ab]\n")
	})

	it("compares with Option Compare Text and matches Like patterns", () => {
		const source = `Option Compare Text
Sub Main()
    Debug.Print "abc" = "ABC"; "a" < "B"; "x" Like "[A-Z]"; "a1b" Like "?#?"; "file.txt" Like "*.TXT"; "ab" Like "[!a]b"
    Dim v
    Debug.Print v = ""; v = 0; 5 = "5"; 5 < "abc"
End Sub`

		expect(output(source)).toBe("TrueTrueTrueTrueTrueFalse\nTrueTrueTrueTrue\n")
		expect(output(main('Debug.Print "abc" = "ABC"; "x" Like "[A-Z]"'))).toBe("FalseFalse\n")
	})

	it("refuses a malformed Like pattern with error 93 and keeps Null", () => {
		const result = runProc(makeVm(main('Debug.Print "a" Like "[a"')))

		expect(result.error?.number).toBe(93)
		expect(output(main('Dim v\nv = Null Like "a"\nDebug.Print v; "a" Like Null'))).toBe("NullNull\n")
	})
})

describe("macro VM: For counter types", () => {
	const loop = (body: string): string => output(main(body), { natives: allBuiltins() })
	const errorOf = (body: string): number | undefined => run(body).error?.number

	it("gives a Variant counter the widest type of start, end and step", () => {
		expect(loop('For i = 1 To 3: Next\nDebug.Print TypeName(i) & " " & i')).toBe("Integer 4\n")
		expect(loop('For i = 1 To 100000: Next\nDebug.Print TypeName(i) & " " & i')).toBe("Long 100001\n")
		expect(loop("For i = 1& To 3: Next\nDebug.Print TypeName(i)")).toBe("Long\n")
		expect(loop("For i = 1 To 3 Step 1&: Next\nDebug.Print TypeName(i)")).toBe("Long\n")
		expect(loop('For i = 1 To 2 Step 0.5: s = s & i & ";": Next\nDebug.Print s & TypeName(i)')).toBe("1;1.5;2;Double\n")
		expect(loop('For i = 1 To 2.5: s = s & i & ";": Next\nDebug.Print s & TypeName(i)')).toBe("1;2;Double\n")
		expect(loop('For i = 1 To CCur(2) Step CCur(0.5): s = s & i & ";": Next\nDebug.Print s & TypeName(i)')).toBe("1;1.5;2;Currency\n")
		expect(loop("For i = 1& To 2 Step CSng(0.5): Next\nDebug.Print TypeName(i)")).toBe("Double\n")
		expect(loop("For i = CByte(1) To CByte(2): Next\nDebug.Print TypeName(i)")).toBe("Integer\n")
		expect(loop('For i = #1/1/2020# To #1/3/2020#: n = n + 1: Next\nDebug.Print TypeName(i) & " " & n')).toBe("Date 3\n")
	})

	it("counts down with a negative step", () => {
		expect(loop('For i = 40000 To 39998 Step -1: s = s & i & ";": Next\nDebug.Print s & TypeName(i) & " " & i')).toBe(
			"40000;39999;39998;Long 39997\n"
		)
		expect(loop('For i = 5 To 1 Step -2: s = s & i & ";": Next\nDebug.Print s & TypeName(i) & " " & i')).toBe("5;3;1;Integer -1\n")
		expect(loop('For i = 1 To 0.5 Step -0.25: s = s & i & ";": Next\nDebug.Print s & TypeName(i)')).toBe("1;0.75;0.5;Double\n")
		expect(loop('For i = -32767 To -32768 Step -1: Next\nDebug.Print TypeName(i) & " " & i')).toBe("Long -32769\n")
	})

	it("widens a Variant counter past the range of its type as Variant arithmetic does", () => {
		expect(loop('For i = 32766 To 32767: Next\nDebug.Print TypeName(i) & " " & i')).toBe("Long 32768\n")
		expect(loop('For i = CByte(254) To CByte(255) Step CByte(1): Next\nDebug.Print TypeName(i) & " " & i')).toBe("Integer 256\n")
		expect(loop("For i = 2147483646 To 2147483647: Next\nDebug.Print TypeName(i)")).toBe("Double\n")
	})

	it("converts end and step to a typed counter's type", () => {
		expect(loop('Dim i As Long\nFor i = 1 To 2.6: s = s & i & ";": Next\nDebug.Print s & i')).toBe("1;2;3;4\n")
		expect(loop("Dim i As Integer\nFor i = 1 To 3 Step 1&: Next\nDebug.Print TypeName(i)")).toBe("Integer\n")
		expect(loop('Dim d As Double\nFor d = 1 To 2 Step 0.5: s = s & d & ";": Next\nDebug.Print s')).toBe("1;1.5;2;\n")
	})

	it("still raises Overflow where VBA does", () => {
		// A typed counter steps in its own type.
		expect(errorOf("Dim i As Integer\nFor i = 1 To 32767: Next")).toBe(6)
		expect(errorOf("Dim i As Integer\nFor i = -32767 To -32768 Step -1: Next")).toBe(6)
		// An end or step outside the counter's type fails before the first iteration.
		expect(run('Dim i As Integer\nFor i = 1 To 40000: Debug.Print "x": Next')).toMatchObject({
			outcome: "error",
			error: { number: 6, line: 3 },
			output: ""
		})
		expect(errorOf("Dim i As Integer\nFor i = 1 To 10 Step 40000: Next")).toBe(6)
		// A Variant Currency or Double counter has no wider type.
		expect(errorOf("For i = CCur(922337203685477) To CCur(922337203685477): Next")).toBe(6)
		expect(errorOf("For i = 1.7E+308 To 1.7E+308 Step 1E+308: Next")).toBe(6)
		// Null and non-numeric text are no loop bounds.
		expect(errorOf("For i = Null To 3: Next")).toBe(94)
		expect(errorOf('For i = 1 To "x": Next')).toBe(13)
	})
})

describe("macro VM: classes", () => {
	const classModules = (main: string): VmModule[] => [
		{ name: "Module1", source: main },
		{
			name: "Counter",
			kind: "class",
			attributes: [{ name: "VB_UserMemId", value: "0", member: "Value" }],
			source: `Private mValue As Long
Public Label As String
Private Sub Class_Initialize()
    mValue = 10
    Debug.Print "init"
End Sub
Private Sub Class_Terminate()
    Debug.Print "terminate " & Label
End Sub
Public Property Get Value() As Long
    Value = mValue
End Property
Public Property Let Value(v As Long)
    mValue = v
End Property
Public Function Add(n As Long) As Long
    mValue = mValue + n
    Add = mValue
End Function`
		}
	]

	it("uses a default member with a non-ASCII name", () => {
		const source = `Public Property Get Größe() As Long
Attribute Größe.VB_UserMemId = 0
    Größe = 7
End Property`

		expect(
			output([
				{ name: "Module1", source: "Sub Main()\n    Dim o As New Klasse\n    Debug.Print o + 1\nEnd Sub" },
				{ name: "Klasse", kind: "class", ...splitAttributes(source) }
			])
		).toBe(" 8 \n")
	})

	it("creates instances, calls members, uses default members and runs Class_Terminate when the last reference goes", () => {
		const source = `Sub Main()
    Dim c As Counter, d As Counter
    Set c = New Counter
    c.Label = "c"
    Set d = c
    Debug.Print c.Add(5); c; c + 1
    c = 3
    Debug.Print d.Value
    Set c = Nothing
    Debug.Print "still held"
    Set d = Nothing
    Debug.Print "after"
    Dim e As New Counter
    e.Label = "auto"
    Debug.Print TypeOf e Is Counter, TypeOf e Is Collection
End Sub`

		expect(output(classModules(source))).toBe(
			"init\n 15  15  16 \n 3 \nstill held\nterminate c\nafter\ninit\nTrue          False\nterminate auto\n"
		)
	})

	it("runs Class_Terminate of a discarded new instance and of a returned one", () => {
		const source = `Sub Main()
    Dim n As Long
    n = Make().Add(1)
    Debug.Print n
End Sub
Function Make() As Counter
    Set Make = New Counter
    Make.Label = "made"
End Function`

		expect(output(classModules(source))).toBe("init\nterminate made\n 11 \n")
	})

	it("never resolves a member through a JS property", () => {
		const source = `Sub Main()
    Dim c As New Counter
    Dim constructor, prototype
    constructor = 1
    prototype = constructor + 1
    Debug.Print prototype
    On Error Resume Next
    Debug.Print c.constructor
    Debug.Print Err.Number
    Err.Clear
    Debug.Print c.toString
    Debug.Print Err.Number
    Err.Clear
    Debug.Print c.hasOwnProperty("x")
    Debug.Print Err.Number
End Sub`

		expect(output(classModules(source))).toBe(" 2 \ninit\n 438 \n 438 \n 438 \nterminate \n")
	})
})

describe("macro VM: errors", () => {
	it("traps errors with On Error GoTo, Resume Next, Resume and a label", () => {
		const source = `Sub Main()
    On Error GoTo Handler
    Dim x As Integer, tries As Integer
    x = 1 / 0
    Debug.Print "after"
    x = 0
Retry:
    tries = tries + 1
    x = 10 / x
    Debug.Print "x"; x
    Exit Sub
Handler:
    Debug.Print Err.Number; Err.Description; Err.Source
    If tries = 0 Then Resume Next
    x = 5
    Resume
End Sub`

		expect(output(source)).toBe(" 11 Division by zeroVBAProject\nafter\n 11 Division by zeroVBAProject\nx 2 \n")
	})

	it("propagates an unhandled error to the caller's handler and clears Err on exit", () => {
		const source = `Sub Main()
    On Error GoTo Handler
    Inner
    Exit Sub
Handler:
    Debug.Print "caught"; Err.Number
End Sub
Sub Inner()
    Err.Raise 1000, "Inner", "custom"
End Sub`

		expect(output(source)).toBe("caught 1000 \n")

		const raised = runProc(makeVm(main('Err.Raise 513, "Src", "Mine"')))

		expect(raised.error).toMatchObject({ number: 513, description: "Mine", source: "Src" })
		expect(output(main("On Error Resume Next\nErr.Raise 7\nDebug.Print Err.Number; Err.Description"))).toBe(" 7 Out of memory\n")
	})

	it("skips a loop whose header failed under Resume Next, and ends one entered by GoTo", () => {
		const resumed = (header: string): string =>
			output(
				main(
					`Dim m As Variant, i As Long, o As Object\nOn Error Resume Next\n${header}\nDebug.Print "body"\nNext\nDebug.Print "after"`
				)
			)

		expect(resumed("For Each m In o")).toBe("after\n")
		expect(resumed("For Each m In 5")).toBe("after\n")
		expect(resumed('For i = 1 To "x"')).toBe("after\n")
		expect(resumed('For i = "y" To 3 Step "x"')).toBe("after\n")

		// The second time round, the header fails again: the first run's limit and step are not reused.
		expect(
			output(
				main(
					'Dim i As Long, k As Long, t As Variant\nOn Error Resume Next\nFor k = 1 To 2\nIf k = 2 Then t = "x" Else t = 2\nFor i = 1 To t\nDebug.Print k; i\nNext\nNext'
				)
			)
		).toBe(" 1  1 \n 1  2 \n")

		const entered = (header: string): string =>
			output(
				main(
					`Dim m As Variant, i As Long, a(1) As Long\nGoTo inside\n${header}\ninside:\nDebug.Print "body"\nNext\nDebug.Print "after"`
				)
			)

		expect(entered("For Each m In a")).toBe("body\nafter\n")
		expect(entered("For i = 1 To 3")).toBe("body\nafter\n")

		// Loops left by GoTo keep their state in slots no other loop shares: a loop entered by GoTo still ends at
		// its Next, never reading another loop's enumerator, limit or step.
		const left = `Sub Main()
 Dim i, j, k, Y, P, a(2)
 For i = 1 To 1
  For Each Y In a
   GoTo out1
  Next
 Next
out1:
 For k = 5 To 9 Step 2
  GoTo out2
 Next
out2:
 For Each P In a
  GoTo inside
  For j = 1 To 2
inside:
   Debug.Print "x"
  Next
 Next
End Sub`

		expect(output(left)).toBe("x\nx\nx\n")
	})

	it("runs a loop whose step is Empty with the step taken as 0", () => {
		expect(
			output(main("Dim i As Boolean, n As Long\nFor i = 0 To 1 Step Empty\nn = n + 1\nIf n = 3 Then Exit For\nNext\nDebug.Print n"))
		).toBe(" 3 \n")
		expect(
			output(
				main(
					"Dim i As Long, s As Variant, n As Long\nFor i = 1 To 2 Step s\nn = n + 1\nIf n = 3 Then Exit For\nNext\nDebug.Print n"
				)
			)
		).toBe(" 3 \n")
	})

	it("ends the procedure when an error happens inside its handler", () => {
		const source = `Sub Main()
    On Error GoTo Outer
    Inner
    Exit Sub
Outer:
    Debug.Print "outer"; Err.Number
End Sub
Sub Inner()
    On Error GoTo Handler
    Err.Raise 5
    Exit Sub
Handler:
    Err.Raise 6
End Sub`

		expect(output(source)).toBe("outer 6 \n")
	})

	it("reports an unhandled error with its location", () => {
		const result = runProc(makeVm(main("Dim x As Integer\nx = 40000")))

		expect(result.outcome).toBe("error")
		expect(result.error).toMatchObject({ number: 6, description: "Overflow", module: "Module1", procedure: "Main", line: 3 })
		expect(result.termination).toBeUndefined()
	})

	it("raises VBA's error numbers", () => {
		const number = (body: string): number | undefined => runProc(makeVm(main(body))).error?.number

		expect(number('Dim x As Long\nx = "abc"')).toBe(13)
		expect(number("Dim a(3)\na(4) = 1")).toBe(9)
		expect(number("Dim o As Object\no.Foo")).toBe(91)
		expect(number("Dim n\nn = Null + 1\nDim m As Long\nm = n")).toBe(94)
		expect(number("Resume Next")).toBe(20)
		expect(number("Dim v\nv = 5\nv.Foo")).toBe(424)
		expect(number("GoSub X\nX:")).toBe(438)
		expect(errorMessage(438)).toBe("Object doesn't support this property or method")
		expect(errorMessage(9)).toBe("Subscript out of range")
		expect(errorMessage(65_000)).toBe("Application-defined or object-defined error")
	})

	it("raises error 28 for runaway recursion, which On Error can trap", () => {
		const source = `Sub Main()
    On Error GoTo Handler
    Recurse 0
    Exit Sub
Handler:
    Debug.Print Err.Number
End Sub
Sub Recurse(n As Long)
    Recurse n + 1
End Sub`

		expect(output(source)).toBe(" 28 \n")
	})

	it("raises error 7 for a single request over a per-value cap, before charging it", () => {
		const big = MACRO_HEAP_LIMITS.arrayElements + 1
		const arrays = makeVm(
			main(
				`On Error Resume Next\nDim a()\nReDim a(1 To ${big})\nDebug.Print Err.Number\nReDim a(1 To 1000, 1 To 1000, 1 To 1000)\nDebug.Print Err.Number`
			)
		)
		const arrayRun = runProc(arrays)

		expect(arrayRun.output).toBe(" 7 \n 7 \n")
		expect(arrayRun.ledgerPeak).toBeLessThan(arrayCost(1000))

		const strings = output(
			main(`On Error Resume Next
Dim s As String, i As Integer
s = "x"
For i = 1 To 30
    s = s & s
    If Err.Number <> 0 Then Exit For
Next
Debug.Print i; Err.Number`)
		)

		expect(strings).toBe(" 24  7 \n")
	})
})

describe("macro VM: refusals", () => {
	it("refuses OS, file and COM operations with VBA's errors and counts them", () => {
		const source = main(`On Error Resume Next
Shell "calc"
Debug.Print Err.Number
Err.Clear
Kill "x"
Debug.Print Err.Number
Err.Clear
Dim o
Set o = New WinHttpRequest
Debug.Print Err.Number
Err.Clear
Open "f.txt" For Output As #1
Debug.Print Err.Number
Shell "calc"`)
		const result = runProc(makeVm(source))

		expect(result.output).toBe(" 70 \n 70 \n 429 \n 70 \n")
		expect(result.refusals).toEqual(
			expect.arrayContaining([
				{ kind: "os", name: "shell", count: 2 },
				{ kind: "files", name: "kill", count: 1 },
				{ kind: "com", name: "winhttprequest", count: 1 }
			])
		)
	})
})

// ---------------------------------------------------------------------------------------------------------------
// Terminations

interface TerminationCase {
	readonly reason: MacroTerminationReason
	readonly action: string
	readonly options?: MacroVmOptions
	// Drives the run after start (host replies, Stop).
	readonly drive?: (vm: MacroVm, step: MacroStep) => MacroRunResult
}

const hostNatives = (decode: () => never): ReadonlyMap<string, MacroNative> =>
	new Map<string, MacroNative>([["hostcall", { call: ctx => ctx.suspend({ op: "test" }, decode) }]])

// A clock that never advances: no slice ends on time, so a run reaches its first host call in its first slice
// however long the runner takes.
const stoppedClock = (): number => 0

// A clock that advances 1 ms per reading.
function tickingClock(): () => number {
	let now = 0

	return () => now++
}

const TERMINATIONS: readonly TerminationCase[] = [
	{ reason: "instructions", action: "Do: Loop", options: { limits: { instructions: 200_000 } } },
	{ reason: "busy", action: "Do: Loop", options: { clock: tickingClock(), limits: { busyMs: 50, sliceMs: 5 } } },
	{
		reason: "memory",
		action: 'Dim s As String\ns = "x"\nDo\n    s = s & s\nLoop',
		options: { limits: { ledgerBytes: 256 * 1024 } }
	},
	{
		reason: "hostBudget",
		action: "hostcall",
		options: { natives: hostNatives(() => terminate("hostBudget")), clock: stoppedClock },
		drive: (vm, step) => (step.kind === "host" ? finish(vm, vm.resume(16, {})) : finish(vm, step))
	},
	{
		reason: "protocol",
		action: "hostcall",
		options: { natives: hostNatives(() => terminate("internal")), clock: stoppedClock },
		drive: (vm, step) => (step.kind === "host" ? finish(vm, vm.resume(-1, {})) : finish(vm, step))
	},
	{
		reason: "dialogs",
		action: "msgbox",
		options: { natives: new Map<string, MacroNative>([["msgbox", { call: () => terminate("dialogs") }]]) }
	},
	{
		reason: "hostTime",
		action: "hostcall",
		options: { natives: hostNatives(() => terminate("internal")), clock: stoppedClock },
		drive: (vm, step) => {
			vm.stop("hostTime")

			return finish(vm, step.kind === "host" ? vm.step() : step)
		}
	},
	{
		reason: "stop",
		action: "Do: DoEvents: Loop",
		drive: (vm, step) => {
			expect(step.kind).toBe("yield")
			vm.stop()

			return finish(vm, vm.step())
		}
	},
	{
		reason: "watchdog",
		action: "Do: DoEvents: Loop",
		drive: (vm, step) => {
			vm.stop("watchdog")

			return finish(vm, step.kind === "done" ? step : vm.step())
		}
	},
	{ reason: "stopStatement", action: "Stop" }
]

describe("macro VM: terminations", () => {
	for (const testCase of TERMINATIONS) {
		it(`terminates on ${testCase.reason} past On Error Resume Next and a handler, without Class_Terminate`, () => {
			for (const handler of ["On Error Resume Next", "On Error GoTo Handler"]) {
				const source = `Public seen As Long
Sub Main()
    ${handler}
    Dim keep As Tracked
    Set keep = New Tracked
    seen = 1
    ${testCase.action}
    Debug.Print "after"
    Exit Sub
Handler:
    Debug.Print "handled"
    Resume Next
End Sub
Sub Probe()
    Debug.Print seen
End Sub`
				const vm = makeVm([{ name: "Module1", source }, TRACKED], testCase.options)
				const first = vm.start(procedureIndex(vm, "Main"))
				const result = testCase.drive === undefined ? finish(vm, first) : testCase.drive(vm, first)

				expect(result.outcome).toBe("terminated")
				expect(result.termination).toBe(testCase.reason)
				expect(result.output).toBe("")
				expect(vm.isRunning).toBe(false)

				// Terminations inside the VM keep the project state; the page removes the frame for the others.
				expect(result.removeFrame).toBe(["busy", "memory", "protocol", "stop", "watchdog"].includes(testCase.reason))
				expect(runProc(vm, "Probe").output).toBe(" 1 \n")
			}
		})
	}

	it("ends with Stop while a Class_Terminate would run and never runs it afterwards", () => {
		const vm = makeVm([
			{ name: "Module1", source: main("Dim t As New Tracked\nt.Ping\nStop") },
			{ name: "Tracked", kind: "class", source: `${TRACKED.source}\nSub Ping()\nEnd Sub` }
		])
		const result = runProc(vm)

		expect(result.termination).toBe("stopStatement")
		expect(result.output).toBe("")
	})

	it("terminates on a call into a module that did not compile, even under On Error Resume Next", () => {
		const program = compileModules([
			{ name: "Module1", source: main('On Error Resume Next\nOther\nDebug.Print "after"') },
			{ name: "Module2", source: "Sub Other()\n    Dim x As Integer\n    Dim x As Long\nEnd Sub" }
		])

		expect(program.modules[1]?.error).toBeDefined()

		const vm = new MacroVm(program)

		expect(vm.runnable(procedureIndex(vm, "Other"))).toBeDefined()

		const result = runProc(vm)

		expect(result.termination).toBe("compileError")
		expect(result.output).toBe("")
	})

	it("keeps terminations apart from VBA errors", () => {
		expect(new MacroTermination("memory")).not.toHaveProperty("number")
	})
})

// ---------------------------------------------------------------------------------------------------------------
// The heap ledger

describe("macro VM: heap ledger", () => {
	it("caps Debug.Print output at 1 MB of UTF-16 code units (512k), not at a ledger cost", () => {
		const result = runProc(
			makeVm(main('Dim s As String, i As Long\ns = "x"\nFor i = 1 To 16\ns = s & s\nNext\nFor i = 1 To 9\nDebug.Print s;\nNext'))
		)

		expect(result.outcome).toBe("done")
		expect(result.output.length).toBe(MACRO_RUN_LIMITS.debugPrintBytes / MACRO_UTF16_UNIT_BYTES)
	})

	// Runs half a million statements to reach the output cap: about a second and a half alone.
	it("charges each Debug.Print piece its string header and slot, and joins runs of pieces", { timeout: budget(20_000) }, () => {
		const loop = (count: number, body: string): MacroRunResult =>
			runProc(makeVm(main(`Dim i As Long, s As String\nFor i = 1 To ${String(count)}\n${body}\nNext`)))
		const piece = MACRO_LEDGER_COSTS.stringBase + MACRO_LEDGER_COSTS.arrayPerElement + MACRO_LEDGER_COSTS.stringPerChar
		const printed = loop(255, 'Debug.Print "x";')
		const computed = loop(255, 's = "x"')

		expect(printed.outcome).toBe("done")
		expect(printed.output.length).toBe(255)
		expect(printed.ledgerPeak - computed.ledgerPeak).toBeGreaterThanOrEqual(255 * piece)

		// A one-character print per iteration up to the output cap keeps a string per 256 pieces, so it fits the ledger
		// (a string per piece would not: 512k pieces at their header and slot are over 64 MB).
		const chars = MACRO_RUN_LIMITS.debugPrintBytes / MACRO_UTF16_UNIT_BYTES
		const long = loop(chars + 10, 'Debug.Print "x";')

		expect(long.outcome).toBe("done")
		expect(long.outputTruncated).toBe(true)
		expect(long.output.length).toBe(chars)
	})

	it("charges each further dimension of an array", () => {
		const one = runProc(makeVm(main("Dim a()\nReDim a(1 To 1)")))
		const eight = runProc(makeVm(main("Dim a()\nReDim a(1 To 1, 1 To 1, 1 To 1, 1 To 1, 1 To 1, 1 To 1, 1 To 1, 1 To 1)")))

		expect(eight.ledgerPeak - one.ledgerPeak).toBe(arrayCost(1, 8) - arrayCost(1))
	})

	it("charges ReDim Preserve for the elements it adds, and for both arrays when it shrinks", () => {
		const cap = 6 * 1024 * 1024
		const options: MacroVmOptions = { limits: { ledgerBytes: cap } }
		const resize = (from: number, to: number): MacroRunResult =>
			runProc(makeVm(main(`Dim a()\nReDim a(1 To ${from})\nReDim Preserve a(1 To ${to})`), options))
		const grown = resize(20_000, 40_000)

		expect(grown.outcome).toBe("done")
		expect(grown.ledgerPeak).toBeGreaterThanOrEqual(arrayCost(40_000))
		expect(grown.ledgerPeak).toBeLessThan(arrayCost(20_000) + arrayCost(40_000))

		// The elements added do not fit beside the ones held.
		expect(resize(20_000, 60_000).termination).toBe("memory")
		expect(arrayCost(60_000)).toBeGreaterThan(cap)

		const shrunk = resize(22_000, 20_000)

		expect(shrunk.outcome).toBe("done")
		expect(shrunk.ledgerPeak).toBeGreaterThanOrEqual(arrayCost(20_000) + arrayCost(22_000))
		expect(resize(40_000, 30_000).termination).toBe("memory")
	})

	// A reference to an element keeps its whole array alive, also one that ReDim replaced in its variable.
	it("counts an array that only a reference to one of its elements still holds", () => {
		const source = `Private hh() As Variant
Private Type Rec
    x As Long
    big(1 To 500) As Variant
End Type
Private rr() As Rec, rec As Rec, blank As Rec
Sub Take(ByRef x, ByVal depth As Long)
    ReDim hh(500)
    If depth > 0 Then Take hh(0), depth - 1
End Sub
Sub TakeField(ByRef x, ByVal depth As Long)
    ReDim rr(0)
    If depth > 0 Then TakeField rr(0).x, depth - 1
End Sub
Sub Elements()
    ReDim hh(500)
    Take hh(0), 100
End Sub
Sub Fields()
    ReDim rr(0)
    TakeField rr(0).x, 100
End Sub
Sub Plain()
    Dim i As Long
    For i = 1 To 100
        ReDim hh(500)
        rec = blank
    Next
End Sub`
		const options: MacroVmOptions = { limits: { ledgerBytes: 2 * 1024 * 1024 } }

		expect(arrayCost(500) * 100).toBeGreaterThan(2 * 1024 * 1024)
		expect(runProc(makeVm(source, options), "Elements").termination).toBe("memory")
		expect(runProc(makeVm(source, options), "Fields").termination).toBe("memory")
		expect(runProc(makeVm(source, options), "Plain").outcome).toBe("done")
	})

	it("charges a concatenation as a rope of its flattened length", () => {
		const text = "x".repeat(1000)
		const base = runProc(makeVm(main(`Dim s As String, t As String\ns = "${text}"\nt = s`)))
		const joined = runProc(makeVm(main(`Dim s As String, t As String\ns = "${text}"\nt = s & s`)))

		expect(joined.ledgerPeak - base.ledgerPeak).toBeGreaterThanOrEqual(ropeCost(2000))
	})

	it("charges a host reply by its declared size before decoding it, and refuses an invalid size", () => {
		let decoded = 0
		const natives = new Map<string, MacroNative>([
			[
				"hostcall",
				{
					call: ctx =>
						ctx.suspend({ op: "read" }, reply => {
							decoded++

							return numberValue(Number(reply), "long")
						})
				}
			]
		])
		const source = main("Debug.Print hostcall()")
		const replyRun = (bytes: number, cap?: number): MacroRunResult => {
			const vm = makeVm(source, { natives, clock: stoppedClock, limits: cap === undefined ? {} : { ledgerBytes: cap } })
			const step = vm.start(procedureIndex(vm, "Main"))

			expect(step).toEqual({ kind: "host", request: { op: "read" } })

			return finish(vm, vm.resume(bytes, 42))
		}
		const small = replyRun(10)
		const large = replyRun(100_000)

		expect(small.output).toBe(" 42 \n")
		expect(large.ledgerPeak - small.ledgerPeak).toBeGreaterThanOrEqual(100_000 - 10)

		decoded = 0

		const over = replyRun(1_000_000, 64 * 1024)

		expect(over.termination).toBe("memory")
		expect(decoded).toBe(0)

		for (const bytes of [-1, 1.5, Number.NaN, Infinity, 2 ** 53]) {
			expect(replyRun(bytes).termination).toBe("protocol")
		}

		// A declared size in ledger units may pass the message cap: past the ledger, it is out of memory.
		expect(replyRun(64 * 1024 * 1024).termination).toBe("memory")

		expect(decoded).toBe(0)
	})

	it("does not keep the replies of earlier host calls of one instruction live", () => {
		const natives = new Map<string, MacroNative>([
			[
				"hostchain",
				{
					call: ctx => {
						let left = 50
						const next = (): ReturnType<MacroNative["call"]> =>
							ctx.suspend({ op: "read" }, () => {
								left--

								return left > 0 ? next() : numberValue(50, "long")
							})

						return next()
					}
				}
			]
		])
		const vm = makeVm(main("Debug.Print hostchain()"), { natives, clock: stoppedClock, limits: { ledgerBytes: 1024 * 1024 } })
		let step = vm.start(procedureIndex(vm, "Main"))

		while (step.kind === "host") {
			step = vm.resume(100_000, "x")
		}

		const result = finish(vm, step)

		expect(result.termination).toBeUndefined()
		expect(result.output).toBe(" 50 \n")
	})

	it("recounts what is reachable before giving up, so garbage does not end a run", () => {
		const result = runProc(
			makeVm(main(`Dim i As Long, s As String\nFor i = 1 To 2000\n    s = "${"y".repeat(500)}" & i\nNext`), {
				limits: { ledgerBytes: 256 * 1024 }
			})
		)

		expect(result.outcome).toBe("done")
	})

	// A slice of 13 or more characters is a view on its parent in V8: 40 kept 20-character slices of ~850k-character
	// strings would hold ~34 MB while the ledger counts 40 × 20 characters. Debug.Print keeps one cut (the output is
	// truncated after it), so its parent is one ~13.6M-character string.
	const SLICE_SITES: readonly {
		readonly site: string
		readonly decl: string
		readonly keep: string
		readonly last?: number
		readonly doublings?: number
		readonly options?: MacroVmOptions
	}[] = [
		{ site: "a fixed-length string", decl: "Private keep(39) As String * 20", keep: "keep(i) = s" },
		{ site: "LSet", decl: "Private keep(39)", keep: 't = "12345678901234567890"\n        LSet t = s\n        keep(i) = t' },
		{ site: "RSet", decl: "Private keep(39)", keep: 't = "12345678901234567890"\n        RSet t = s\n        keep(i) = t' },
		{
			site: "the Mid statement",
			decl: "Private keep(39)",
			keep: 't = "12345678901234567890"\n        Mid(t, 1) = s\n        keep(i) = t'
		},
		{
			site: "truncated Debug.Print output",
			decl: "Private keep(39)",
			keep: "Debug.Print s",
			last: 0,
			doublings: 19,
			options: { limits: { debugPrintBytes: 64 } }
		}
	]

	for (const { site, decl, keep, last = 39, doublings = 15, options } of SLICE_SITES) {
		it(`keeps no parent string alive behind a short slice stored by ${site}`, () => {
			const source = `${decl}
Sub Main()
    Dim i As Long, k As Long, s As String, t As String
    For i = 0 To ${last}
        s = "abcdefghijklmnopqrstuvwxyz" & i
        For k = 1 To ${doublings}
            s = s & s
        Next
        ${keep}
        s = ""
    Next
End Sub`
			const before = heapUsed()
			const vm = makeVm(source, options)
			const result = runProc(vm)
			const growth = heapUsed() - before

			expect(result.outcome).toBe("done")
			// The VM and the result stay reachable while measuring.
			expect(vm.isRunning).toBe(false)
			expect(result.output.length).toBeLessThanOrEqual(64)
			expect(growth).toBeLessThan(8 * 1024 * 1024)
		})
	}

	it("copies text exactly, across chunks and with lone surrogates", () => {
		const long = Array.from({ length: 20_000 }, (_, i) => String.fromCharCode((i * 7919) % 65_536)).join("")
		const odd = "a\uD800b\uDC00c\uD83D\uDE00"

		expect(detachText("")).toBe("")
		expect(detachText("x")).toBe("x")
		expect(detachText("\u4E00")).toBe("\u4E00")
		expect(detachText("\uD800")).toBe("\uD800")
		expect(detachText(long)).toBe(long)
		expect(detachText(long.slice(3, 8195))).toBe(long.slice(3, 8195))
		expect(detachText(long.slice(5, 16_389))).toBe(long.slice(5, 16_389))
		expect(detachText(odd)).toBe(odd)
		expect(sliceText(odd, 1, 6)).toBe(odd.slice(1, 6))
	})

	it("detaches cut strings, so a kept name holds none of its parent", () => {
		const before = heapUsed()
		const parents = Array.from({ length: 40 }, (_, i) => `${"abcdefghijklmnopqrstuvwxyz".repeat(32_768)}${i}`)
		const kept = parents.map(parent => detachText(parent.slice(0, 255)))
		const cut = parents.map(parent => sliceText(parent, 10, 40))

		parents.length = 0

		const growth = heapUsed() - before

		expect(kept[3]).toBe("abcdefghijklmnopqrstuvwxyz".repeat(10).slice(0, 255))
		expect(cut[5]).toBe("abcdefghijklmnopqrstuvwxyz".repeat(2).slice(10, 40))
		expect(growth).toBeLessThan(8 * 1024 * 1024)
	})

	it("refuses a run that holds more than the cap", () => {
		const result = runProc(
			makeVm(
				main(
					`On Error Resume Next\nDim a(), i As Long\nReDim a(1 To 2000)\nFor i = 1 To 2000\n    a(i) = "${"y".repeat(500)}" & i\nNext\nDebug.Print "done"`
				),
				{
					limits: { ledgerBytes: 256 * 1024 }
				}
			)
		)

		expect(result.termination).toBe("memory")
		expect(result.output).toBe("")
	})
})

// ---------------------------------------------------------------------------------------------------------------
// Work per instruction: an instruction that reads a long string charges its length, so the budget bounds it
// and the clock and Stop are checked right after it.

describe("macro VM: work per instruction", () => {
	it("charges a Like set by its ranges, not as one step", () => {
		const source = main(`Debug.Print "${"b".repeat(2000)}" Like "*[${"a".repeat(2000)}]"`)
		const result = runProc(makeVm(source, { limits: { instructions: 1_000_000 } }))

		expect(result.termination).toBe("instructions")
		expect(output(main(`Debug.Print "${"b".repeat(200)}" Like "*[${"a".repeat(200)}b]"`))).toBe("True\n")
	})

	const comparisons = (count: number): string => `Option Compare Text
Sub Main()
    Dim s As String, t As String, k As Long, i As Long, same As Boolean
    s = "ab"
    t = "AB"
    For k = 1 To 19
        s = s & s
        t = t & t
    Next
    For i = 1 To ${count}
        same = s = t
    Next
    Debug.Print same
End Sub`

	it("charges a string comparison by the length compared", () => {
		const result = runProc(makeVm(comparisons(20), { limits: { instructions: 10_000_000 } }))

		expect(result.termination).toBe("instructions")
		expect(output(comparisons(2))).toBe("True\n")
	})

	it("yields right after an instruction that charged more than a slice", () => {
		const vm = makeVm(comparisons(5), { clock: stoppedClock })
		let step = vm.start(procedureIndex(vm, "Main"))
		let yields = 0

		while (step.kind === "yield") {
			yields++
			step = vm.step()
		}

		expect(step.kind === "done" && step.result.output).toBe("True\n")
		// Each comparison reads 2 × 1M characters: two slices of 1M instructions.
		expect(yields).toBeGreaterThanOrEqual(5)
	})
})

describe("macro VM: ReDim Preserve", () => {
	it("grows an array one element at a time for work that follows the elements added", () => {
		for (const type of ["", " As Long"]) {
			const source = `Private Type R
    a()${type}
End Type
Sub Main()
    Dim a()${type}, r As R, i As Long
    For i = 1 To 20000
        ReDim Preserve a(1 To i)
        a(i) = i
        ReDim Preserve r.a(1 To i)
        r.a(i) = i
    Next
    Debug.Print UBound(a); a(1); a(20000); UBound(r.a); r.a(20000)
End Sub`

			const result = runProc(makeVm(source, { natives: allBuiltins(), limits: { instructions: 2_000_000 } }))

			expect(result.termination).toBeUndefined()
			expect(result.output).toBe(" 20000  1  20000  20000  20000 \n")
		}
	})

	it("keeps references to elements and a running For Each valid when the array grows or shrinks", () => {
		const source = `Private a() As Long
Sub Shrink(x As Long)
    ReDim Preserve a(1 To 1)
    x = x + 1
    Debug.Print x
End Sub
Sub Grow(x As Long)
    ReDim Preserve a(1 To 50)
    x = x + 1
End Sub
Sub Main()
    Dim v, w()
    ReDim a(1 To 3)
    a(3) = 8
    Grow a(3)
    Debug.Print a(3); UBound(a)
    Shrink a(3)
    Debug.Print UBound(a)
    ReDim w(1 To 3)
    w(1) = 1: w(2) = 2: w(3) = 3
    For Each v In w
        Debug.Print v;
        If v = 1 Then ReDim Preserve w(1 To 5)
        If v = 2 Then ReDim Preserve w(1 To 2)
    Next
    Dim g()
    ReDim g(1 To 2, 1 To 2)
    g(2, 1) = "k": g(1, 2) = "l"
    ReDim Preserve g(1 To 2, 1 To 3)
    Debug.Print g(2, 1); g(1, 2); UBound(g, 2); IsEmpty(g(2, 3))
End Sub`

		expect(output(source, { natives: allBuiltins() })).toBe(" 9  50 \n 10 \n 1 \n 1  2  3 kl 3 True\n")
	})

	it("terminates an instance cut off by a shrink once, and none when the array grows", () => {
		const source = main(`Dim a(), i As Long
ReDim a(1 To 1)
Set a(1) = New Tracked
ReDim Preserve a(1 To 4)
Set a(4) = New Tracked
Debug.Print "grown"
ReDim Preserve a(1 To 3)
Debug.Print "shrunk"
Set a(1) = Nothing
Debug.Print "end"`)

		expect(output([{ name: "Module1", source }, TRACKED])).toBe("grown\nterminate\nshrunk\nterminate\nend\n")
	})
})

describe("macro VM: copies of a user-defined Type", () => {
	const RECORD = `Private Type Inner
    y(1 To 2) As Long
End Type
Private Type Rec
    x(1 To 3) As Long
    i As Inner
    v As Variant
End Type
Private Function Make() As Rec
    Make.x(1) = 9
End Function
Sub Main()
    Dim a As Rec, b As Rec, rs(1 To 2) As Rec, v`

	it("keeps their fixed-size arrays fixed", () => {
		expect(
			output(
				`${RECORD}
    a.x(1) = 5: a.i.y(2) = 6
    b = a
    Erase b.x: Erase b.i.y
    Debug.Print b.x(1); b.i.y(2); a.x(1); a.i.y(2)
    rs(1) = a
    b = rs(1)
    Erase b.x
    Debug.Print b.x(3); rs(1).x(1)
    b = Make()
    Debug.Print b.x(1);
    Erase b.x
    Debug.Print b.x(1)
    v = b.x
    ReDim Preserve v(1 To 9)
    b.v = a.x
    ReDim Preserve b.v(1 To 7)
    a = b
    Erase a.v
    Debug.Print UBound(v); UBound(b.v)
End Sub`,
				{ natives: allBuiltins() }
			)
		).toBe(" 0  0  5  6 \n 0  5 \n 9  0 \n 9  7 \n")
	})
})

// ---------------------------------------------------------------------------------------------------------------
// When instances end

describe("macro VM: instances nothing counts yet", () => {
	const CHILD: VmModule = {
		name: "Child",
		kind: "class",
		source: `Public Name As String
Private Sub Class_Terminate()
    Debug.Print "terminate " & Name
End Sub`
	}
	// No Class_Terminate of its own.
	const PARENT: VmModule = {
		name: "Parent",
		kind: "class",
		source: `Public C As Child
Private Sub Class_Initialize()
    Set C = New Child
    C.Name = "c"
End Sub`
	}
	const printed = (source: string): string[] =>
		output([{ name: "Module1", source }, CHILD, PARENT], { natives: allBuiltins() })
			.split("\n")
			.slice(0, -1)

	it("keeps what a new or returned object holds until the object goes", () => {
		const source = `Function Make() As Parent
    Set Make = New Parent
End Function
Function Both() As Variant
    Dim p As New Parent
    p.C.Name = "in array"
    Both = Array(p)
End Function
Sub Main()
    Dim p As Parent, v
    Set p = New Parent
    Debug.Print "alive " & p.C.Name
    Set p = Nothing
    Debug.Print "1"
    Set p = Make()
    Debug.Print "alive " & p.C.Name
    Set p = Nothing
    Debug.Print "2"
    v = Both()
    Debug.Print "alive " & v(0).C.Name
    v = Empty
    Debug.Print "3"
    With New Parent
        Debug.Print "with " & .C.Name
    End With
    Debug.Print "4"
    Make
    Debug.Print "5"
End Sub`

		expect(printed(source)).toEqual([
			"alive c",
			"terminate c",
			"1",
			"alive c",
			"terminate c",
			"2",
			"alive in array",
			"terminate in array",
			"3",
			"with c",
			"terminate c",
			"4",
			"terminate c",
			"5"
		])
	})

	it("keeps an instance that waits on a caller's operand stack, also inside an array or a Type", () => {
		const source = `Private Type R
    p As Parent
End Type
Private Function Other() As Long
    Dim i As Long, t As Parent
    For i = 1 To 3
        Set t = New Parent
        t.C.Name = "other " & i
        Set t = Nothing
        Inner
    Next
    Debug.Print "other"
End Function
Private Sub Inner()
    Debug.Print "inner"
End Sub
Private Function Arr() As Variant
    Arr = Array(New Parent)
End Function
Private Function Rec() As R
    Set Rec.p = New Parent
End Function
Private Sub Use(ByVal p As Variant, ByVal n As Long)
    If IsObject(p) Then Debug.Print "use " & p.C.Name Else Debug.Print "use " & p(0).C.Name
End Sub
Private Sub UseRec(r As R, ByVal n As Long)
    Debug.Print "use " & r.p.C.Name
End Sub
Sub Main()
    Use New Parent, Other()
    Debug.Print "1"
    Use Arr(), Other()
    Debug.Print "2"
    UseRec Rec(), Other()
    Debug.Print "3"
End Sub`
		const other = ["terminate other 1", "inner", "terminate other 2", "inner", "terminate other 3", "inner", "other"]
		const round = [...other, "use c", "terminate c"]

		expect(printed(source)).toEqual([...round, "1", ...round, "2", ...round, "3"])
	})

	const RECORD = `Private Type Inner
    o As Child
End Type
Private Type Rec
    o As Child
    v As Variant
    i As Inner
    a(1) As Child
End Type
Private Function Named(ByVal n As String) As Child
    Set Named = New Child
    Named.Name = n
End Function
Private Function Mk() As Rec
    Set Mk.o = Named("o")
    Set Mk.v = Named("v")
    Set Mk.i.o = Named("i")
    Set Mk.a(1) = Named("a")
End Function
Private Function Other() As Long
    Debug.Print "other"
    Debug.Print "done"
End Function`

	it("keeps an object of a returned Type for the procedure it is passed to", () => {
		const uses = (field: string, declared: string, name: string): string[] =>
			printed(`${RECORD}
Private Sub Use(x${declared}, ByVal n As Long)
    Debug.Print "in"
    Debug.Print "use " & x.Name
End Sub
Sub Main()
    Use ${field}, 1
    Debug.Print "1"
    Use ${field}, Other()
    Debug.Print "2"
End Sub`).filter(line => !line.startsWith("terminate ") || line === `terminate ${name}`)

		for (const [field, name] of [
			["Mk().o", "o"],
			["Mk.o", "o"],
			["Mk().a(1)", "a"],
			["Mk().i.o", "i"]
		] as const) {
			for (const declared of ["", " As Child"]) {
				expect(uses(field, declared, name), field + declared).toEqual([
					"in",
					`use ${name}`,
					`terminate ${name}`,
					"1",
					"other",
					"done",
					"in",
					`use ${name}`,
					`terminate ${name}`,
					"2"
				])
			}
		}
	})

	it("counts what is assigned to a field of a returned Type or of a With block's Type once", () => {
		const source = `${RECORD}
Private Function None() As Rec
End Function
Private Sub Change(x As Child, ByVal n As String)
    Set x = Named(n)
End Sub
Sub Main()
    Dim r As Rec
    Change None().o, "lost"
    Debug.Print "1"
    With r
        Set .o = Named("old")
        Set .o = Named("set")
        Change .i.o, "passed"
    End With
    Debug.Print "2"
    Debug.Print r.o.Name & " " & r.i.o.Name
    Set r.o = Nothing
    Set r.i.o = Nothing
    Debug.Print "3"
    With None()
        Change .o, "with"
        Debug.Print .o.Name
    End With
    Debug.Print "4"
End Sub`

		expect(printed(source)).toEqual([
			"terminate lost",
			"1",
			"terminate old",
			"2",
			"set passed",
			"terminate set",
			"terminate passed",
			"3",
			"with",
			"terminate with",
			"4"
		])
	})

	it("keeps the objects of a Type assigned whole, and ends those it held, inside a With block over it", () => {
		const source = `${RECORD}
Sub Main()
    Dim r As Rec, s As Rec
    Set r.o = Named("a"): Set r.i.o = Named("b")
    Set s.o = r.i.o: Set s.i.o = Named("c")
    With r
        r = s
        Debug.Print "1"
        r = r
        Debug.Print .o.Name & " " & .i.o.Name
        Set .o = Nothing
        Set s.o = Nothing
    End With
    Debug.Print "2"
End Sub`

		expect(printed(source)).toEqual(["terminate a", "1", "b c", "terminate b", "2", "terminate c"])
	})

	it("keeps what an array inside a returned array, or in a field of a returned object, holds", () => {
		const holder: VmModule = { name: "Holder", kind: "class", source: "Public Items As Variant" }
		const source = `${RECORD}
Private Function Nested() As Variant
    Nested = Array(Array(Named("n")))
End Function
Private Function Held() As Holder
    Set Held = New Holder
    Held.Items = Array(Named("h"))
End Function
Private Sub Use(x, ByVal n As Long)
    Debug.Print "use " & x(0).Name
End Sub
Sub Main()
    Use Nested()(0), Other()
    Debug.Print "1"
    Use Nested(0), Other()
    Debug.Print "2"
    Use Held().Items, Other()
    Debug.Print "3"
End Sub`
		const round = (name: string): string[] => ["other", "done", `use ${name}`, `terminate ${name}`]

		expect(
			output([{ name: "Module1", source }, CHILD, holder], { natives: allBuiltins() })
				.split("\n")
				.slice(0, -1)
		).toEqual([...round("n"), "1", ...round("n"), "2", ...round("h"), "3"])
	})

	it("keeps the object of an expression that a ByRef parameter passes on, and ends one only a member is read of", () => {
		const source = `${RECORD}
Private Sub Outer(x As Child)
    Inner x
    Debug.Print "back"
    Debug.Print x.Name
End Sub
Private Sub Inner(x As Child)
    Debug.Print "inner " & x.Name
End Sub
Sub Main()
    Outer Named("c")
    Debug.Print "1"
    Debug.Print Len(Named("d").Name)
    Debug.Print "2"
End Sub`

		expect(printed(source).filter(line => line !== "")).toEqual([
			"inner c",
			"back",
			"c",
			"terminate c",
			"1",
			expect.stringMatching(/^ 1 /),
			"2"
		])
	})

	it("looks at the operand stack of the calling procedures once for a loop deep in a recursion", () => {
		const node: VmModule = { name: "Node", kind: "class", source: "Public Link As Node" }
		const source = `Private Function Make() As Long
    Dim t As Node
    Set t = New Node
    Set t.Link = New Node
End Function
Private Function Down(ByVal d As Long) As Long
    Dim i As Long, t As Node
    If d > 0 Then
        Down = 1 + Down(d - 1)
    Else
        For i = 1 To 5000
            Set t = New Node
            Set t.Link = New Node
            Down = 0 + Make()
        Next
    End If
End Function
Sub Main()
    Debug.Print Down(400)
End Sub`

		expect(runProc(makeVm([{ name: "Module1", source }, node], { limits: { instructions: 500_000 } })).output).toBe(" 400 \n")
	})

	it("looks again at what an operand stack keeps only when its own procedure runs on", () => {
		const row: VmModule = {
			name: "Row",
			kind: "class",
			source: `Public Parts As Variant
Private Sub Class_Initialize()
    Dim p(1) As Long
    Parts = p
End Sub`
		}
		const lists = `Private Function Fields(ByVal i As Long) As Variant
    Dim p(1) As Long
    p(1) = i
    Fields = p
End Function
Private Function Fill(ByVal r As Row, ByVal parts As Variant) As Row
    r.Parts = parts
    Set Fill = r
End Function
Private Function LoadRows(ByVal n As Long) As Variant
    Dim v() As Row, i As Long
    ReDim v(1 To n)
    For i = 1 To n
        Set v(i) = Fill(New Row, Fields(i))
    Next
    LoadRows = v
End Function
Private Function Diff(a, b) As Long
    Diff = a(2).Parts(1) + b(3).Parts(1)
End Function
Sub Main()
    Debug.Print Diff(LoadRows(3000), LoadRows(3000))
End Sub`
		const siblings = `Private Function Many(ByVal n As Long) As Variant
    Dim v() As Row, i As Long
    ReDim v(1 To n)
    For i = 1 To n
        Set v(i) = New Row
    Next
    Many = v
End Function
Private Function One() As Row
    Set One = New Row
End Function
Private Function Zero() As Long
    Dim r As Row
    Set r = New Row
End Function
Private Function Two(ByVal r As Row, ByVal n As Long) As Long
    Two = r.Parts(1) + n
End Function
Private Function Count() As Long
    Dim i As Long
    For i = 1 To 2000
        Count = Count + Two(One(), Zero()) + 2
    Next
End Function
Private Function Report(a, ByVal n As Long) As Long
    Report = a(1).Parts(1) + n
End Function
Sub Main()
    Debug.Print Report(Many(2000), Count())
End Sub`
		const run = (source: string): string =>
			runProc(makeVm([{ name: "Module1", source }, row], { limits: { instructions: 1_500_000 } })).output

		expect(run(lists)).toBe(" 5 \n")
		expect(run(siblings)).toBe(" 4000 \n")
	})

	it("does not walk a variable's array again for every call made while it is on the operand stack", () => {
		const source = `Private Function Make(ByVal i As Long) As Long
    Dim t As Parent
    Set t = New Parent
    t.C.Name = ""
    Set t = Nothing
    Make = i
End Function
Sub Main()
    Dim v(), i As Long
    ReDim v(1 To 50000)
    For i = 1 To 200
        v(i) = Make(i)
    Next
    Debug.Print v(200)
End Sub`
		const silent: VmModule = { ...CHILD, source: "Public Name As String" }
		const result = runProc(makeVm([{ name: "Module1", source }, silent, PARENT], { limits: { instructions: 1_000_000 } }))

		expect(result.output).toBe(" 200 \n")
	})

	it("ends a long chain of objects without Class_Terminate, and what hangs at its end", () => {
		const node: VmModule = { name: "Node", kind: "class", source: "Public Link As Node, Tail As Child" }
		const source = main(`Dim first As Node, n As Node, i As Long
For i = 1 To 5000
    Set n = New Node
    If i = 1 Then
        Set n.Tail = New Child
        n.Tail.Name = "tail"
    End If
    Set n.Link = first
    Set first = n
Next
Set n = Nothing
Debug.Print "built"
Set first = Nothing
Debug.Print "end"`)

		expect(output([{ name: "Module1", source }, node, CHILD])).toBe("built\nterminate tail\nend\n")
	})

	const LOOP = `Private Function Mk() As Variant
    Dim a As New Child, b As New Child
    a.Name = "a": b.Name = "b"
    Mk = Array(a, b)
End Function
Private Sub Leave()
    Dim x
    For Each x In Mk()
        Exit Sub
    Next
End Sub
Private Sub Fail()
    Dim x
    For Each x In Mk()
        Err.Raise 5
    Next
End Sub`

	it("keeps the elements of a returned array for the whole loop over it", () => {
		const body = `Sub Main()
    Dim x
    For Each x In Mk()
        Debug.Print "body " & x.Name
    Next
    Debug.Print "after"
    Set x = Nothing
    For Each x In Mk()
        Exit For
    Next
    Debug.Print "exit"
    Set x = Nothing
    Leave
    Debug.Print "left"
    On Error Resume Next
    Fail
    Debug.Print "failed"
End Sub`

		expect(printed(`${LOOP}\n${body}`)).toEqual([
			"body a",
			"body b",
			"terminate a",
			"after",
			"terminate b",
			"terminate b",
			"exit",
			"terminate a",
			"terminate a",
			"terminate b",
			"left",
			"terminate a",
			"terminate b",
			"failed"
		])
	})

	it("keeps them when the loop drops what else holds them", () => {
		const list: VmModule = {
			name: "List",
			kind: "class",
			source: `Private items As Variant
Public Property Get All() As Variant
    All = items
End Property
Public Sub Init(v)
    items = v
End Sub
Public Sub Clear()
    items = Empty
End Sub`
		}
		const source = `Private Function Mk() As Variant
    Dim a As New Child, b As New Child
    a.Name = "a": b.Name = "b"
    Mk = Array(a, b)
End Function
Sub Main()
    Dim x, l As New List
    l.Init Mk()
    For Each x In l.All
        l.Clear
        Debug.Print "body " & x.Name
    Next
    Set x = Nothing
    Debug.Print "end"
End Sub`

		expect(
			output([{ name: "Module1", source }, CHILD, list], { natives: allBuiltins() })
				.split("\n")
				.slice(0, -1)
		).toEqual(["body a", "body b", "terminate a", "terminate b", "end"])
	})

	it("counts the elements of a variable's array right when the loop replaces them", () => {
		const source = `Sub Main()
    Dim v(1 To 2), x, i As Long, gone As Child
    Set gone = New Child
    gone.Name = "gone"
    For i = 1 To 2
        Set v(i) = New Child
        v(i).Name = "old " & i
    Next
    Set gone = Nothing: For Each x In v
        i = i + 1
        Set v(i - 3) = New Child
        v(i - 3).Name = "new " & (i - 3)
    Next
    Set x = Nothing
    Debug.Print "loop"
    Debug.Print v(1).Name; v(2).Name
    Set v(1) = Nothing
    Set v(2) = Nothing
    Debug.Print "end"
End Sub`

		expect(printed(source)).toEqual([
			"terminate gone",
			"terminate old 1",
			"terminate old 2",
			"loop",
			"new 1new 2",
			"terminate new 1",
			"terminate new 2",
			"end"
		])
	})
})

// ---------------------------------------------------------------------------------------------------------------
// Project state

describe("macro VM: project state", () => {
	const source = `Public count As Long
Private names() As String
Sub Bump()
    Static calls As Long
    calls = calls + 1
    count = count + 10
    Debug.Print count; calls
End Sub
Sub Finish()
    count = count + 1
    End
    Debug.Print "never"
End Sub
Sub Fail()
    count = count + 100
    Err.Raise 5
End Sub`

	it("keeps module-level variables and Static locals between runs", () => {
		const vm = makeVm(source)

		expect(runProc(vm, "Bump").output).toBe(" 10  1 \n")
		expect(runProc(vm, "Bump").output).toBe(" 20  2 \n")
		expect(runProc(vm, "Fail").outcome).toBe("error")
		expect(runProc(vm, "Bump").output).toBe(" 130  3 \n")
	})

	it("resets them on End", () => {
		const vm = makeVm(source)

		runProc(vm, "Bump")

		const ended = runProc(vm, "Finish")

		expect(ended.outcome).toBe("end")
		expect(ended.output).toBe("")
		expect(runProc(vm, "Bump").output).toBe(" 10  1 \n")
	})

	it("keeps a predeclared document module instance between runs and drops it on End", () => {
		const vm = makeVm([
			{
				name: "Module1",
				source: "Sub Main()\n    ThisWorkbook.Hits = ThisWorkbook.Hits + 1\n    Debug.Print ThisWorkbook.Hits\nEnd Sub\nSub Reset()\n    End\nEnd Sub"
			},
			{ name: "ThisWorkbook", kind: "document", source: "Public Hits As Long" }
		])

		expect(runProc(vm).output).toBe(" 1 \n")
		expect(runProc(vm).output).toBe(" 2 \n")
		runProc(vm, "Reset")
		expect(runProc(vm).output).toBe(" 1 \n")
	})

	it("refuses to start a second run while one is in progress", () => {
		const vm = makeVm(main("Do: DoEvents: Loop"))
		const step = vm.start(procedureIndex(vm, "Main"))

		expect(step.kind).toBe("yield")
		expect(() => vm.start(procedureIndex(vm, "Main"))).toThrow()
		vm.stop()
		expect(finish(vm, vm.step()).termination).toBe("stop")
	})
})

describe("macro VM: host calls", () => {
	it("suspends at a host call, resumes with the decoded reply and maps a host refusal to its VBA error", () => {
		const natives = new Map<string, MacroNative>([
			["hostget", { call: ctx => ctx.suspend("get", reply => stringValue(String(reply))) }],
			["hostbad", { call: ctx => ctx.suspend("bad", () => raise(1004, "The sheet is protected")) }]
		])
		const vm = makeVm(main('Debug.Print hostget() & "!"'), { natives, clock: stoppedClock })
		let step = vm.start(procedureIndex(vm, "Main"))

		expect(step).toEqual({ kind: "host", request: "get" })
		expect(() => vm.step()).toThrow()
		step = vm.resume(3, "ok")
		expect(finish(vm, step).output).toBe("ok!\n")
		expect(() => vm.resume(0, "late")).toThrow()

		const failing = makeVm(main('On Error Resume Next\nhostbad\nDebug.Print "after"; Err.Number; Err.Description'), {
			natives,
			clock: stoppedClock
		})

		expect(failing.start(procedureIndex(failing, "Main")).kind).toBe("host")
		expect(finish(failing, failing.resume(0, undefined)).output).toBe("after 1004 The sheet is protected\n")
	})

	it("gets the object a global stands for, through host calls and member calls, before the assignment to its default", () => {
		const stored: string[] = []
		const seen: string[] = []
		const target = (name: string, result: (ctx: MacroNativeContext) => MacroNativeResult): MacroNativeObject => ({
			type: "object",
			kind: "native",
			className: name,
			isType: () => false,
			member: (ctx, member) => {
				seen.push(`${name}.${member}`)

				return result(ctx)
			},
			assign: (_ctx, member, _args, _names, value, set) => {
				stored.push(`${name}.${member}=${value.type === "string" ? value.value.length : value.type}${set ? " set" : ""}`)

				return EMPTY
			},
			bytes: () => 64
		})
		const range = target("range", () => EMPTY)
		const sheet = target("sheet", ctx => ctx.suspend("names", () => range))
		const invoke: MacroNativeResult = { type: "invoke", target: sheet, name: "range", args: [], names: undefined, assign: undefined }
		const natives = new Map<string, MacroNative>([
			["cells", { call: ctx => ctx.suspend("sheets", () => invoke), objects: true }],
			["empties", { call: ctx => ctx.suspend("sheets", () => EMPTY) }],
			["nothings", { call: ctx => ctx.suspend("sheets", () => NOTHING) }]
		])
		const drive = (body: string, limits = {}): MacroRunResult => {
			const vm = makeVm(main(body), { natives, clock: stoppedClock, limits })
			let step = vm.start(procedureIndex(vm, "Main"))

			while (step.kind === "host") {
				step = vm.resume(1000, undefined)
			}

			return finish(vm, step)
		}

		expect(drive('Cells(1, 1) = "abc"\nSet Cells(1, 1) = Cells(1, 1)\nDebug.Print "after"').output).toBe("after\n")
		expect(stored).toEqual(["range.=3", "range.=object set"])
		expect(seen).toEqual(["sheet.range", "sheet.range", "sheet.range"])
		expect(drive("empties(1) = 5").error?.number).toBe(438)
		expect(drive("nothings(1) = 5").error?.number).toBe(91)

		// The value stays charged while the host calls are outstanding.
		const text = drive('Dim s As String, i As Long\ns = "x"\nFor i = 1 To 16\ns = s & s\nNext\nCells(1, 1) = s & "y"', {
			ledgerBytes: 1024 * 1024
		})

		expect(text.outcome).toBe("done")
		expect(stored[2]).toBe("range.=65537")
	})
})
