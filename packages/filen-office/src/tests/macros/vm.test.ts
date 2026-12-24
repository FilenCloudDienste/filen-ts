import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { errorMessage, MacroTermination, type MacroTerminationReason, raise, terminate } from "../../core/macros/lang/errors"
import { arrayCost, ropeCost } from "../../core/macros/lang/ledger"
import { detachText, numberValue, sliceText, stringValue } from "../../core/macros/lang/variant"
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

	it("charges ReDim Preserve for the old and the new array together", () => {
		const cap = 6 * 1024 * 1024
		const options: MacroVmOptions = { limits: { ledgerBytes: cap } }
		const grow = (to: number): MacroRunResult =>
			runProc(makeVm(main(`Dim a()\nReDim a(1 To 20000)\nReDim Preserve a(1 To ${to})`), options))
		const fits = grow(22_000)

		expect(fits.outcome).toBe("done")
		expect(fits.ledgerPeak).toBeGreaterThanOrEqual(arrayCost(20_000) + arrayCost(22_000))

		// The new array alone fits; with the old one still held, it does not.
		const tooBig = grow(40_000)

		expect(tooBig.outcome).toBe("terminated")
		expect(tooBig.termination).toBe("memory")
		expect(arrayCost(40_000)).toBeLessThan(cap)
		expect(arrayCost(20_000) + arrayCost(40_000)).toBeGreaterThan(cap)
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
})
