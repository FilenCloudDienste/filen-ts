import { describe, expect, it } from "vitest"
import { createMacroObjectBuiltins } from "../../core/macros/lang/builtins/objects"
import { MACRO_LIBRARY_CLASSES } from "../../core/macros/lang/classes"
import { type MacroNativeContext, type MacroNativeObject, type MacroNativeResult, numberValue } from "../../core/macros/lang/variant"
import type { MacroNative, MacroRunResult, MacroVmOptions } from "../../core/macros/lang/vm"
import { allBuiltins, main } from "./builtinsHarness"
import { compileModules, makeVm, output, procedureIndex, type VmModule } from "./vmHarness"

// Members of values and objects: Type fields and module variables passed ByRef, procedures without parameters whose
// result is indexed, ReDim of a member array, and objects given to scalar parameters.

// `cell`: an object whose default member takes a host call (as a Range's Value does); the page answers 21.
function cell(): MacroNativeObject {
	const value = (ctx: MacroNativeContext, name: string): MacroNativeResult =>
		name === "" || name === "value" ? ctx.suspend("cell", reply => numberValue(Number(reply), "double")) : numberValue(0, "integer")

	return {
		type: "object",
		kind: "native",
		className: "Cell",
		isType: name => name === "cell",
		member: value,
		assign: () => numberValue(0, "integer"),
		bytes: () => 64
	}
}

// `app.Run "Name", args…`: calls a procedure of a standard module, as Application.Run does.
const app: MacroNativeObject = {
	type: "object",
	kind: "native",
	className: "App",
	isType: () => false,
	member: (ctx, _name, args) => {
		const [name, ...rest] = args

		return {
			type: "call",
			procedure: ctx.program.procedures.findIndex(p => name?.type === "string" && p.name === name.value),
			args: rest
		}
	},
	assign: () => numberValue(0, "integer"),
	bytes: () => 64
}

function options(): MacroVmOptions {
	return {
		natives: new Map<string, MacroNative>([
			...allBuiltins(),
			...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES),
			["cell", { call: () => cell() }],
			["app", { call: () => app }]
		]),
		classes: MACRO_LIBRARY_CLASSES
	}
}

const std = (source: string): VmModule => ({ name: "Module1", source })
const cls = (name: string, source: string, defaultMember?: string): VmModule => ({
	name,
	kind: "class",
	source,
	attributes: defaultMember === undefined ? [] : [{ name: "VB_UserMemId", value: "0", member: defaultMember }]
})

function lines(modules: readonly VmModule[] | string): string[] {
	return output(modules, options()).split("\n").slice(0, -1)
}

// lines, answering every read of `cell` with 21.
function cellLines(modules: readonly VmModule[]): string[] {
	const vm = makeVm(modules, options())
	let step = vm.start(procedureIndex(vm, "Main"))
	let result: MacroRunResult | undefined

	while (result === undefined) {
		if (step.kind === "done") {
			result = step.result
		} else {
			step = step.kind === "host" ? vm.resume(8, 21) : vm.step()
		}
	}

	expect(result.error).toBeUndefined()
	expect(result.outcome).toBe("done")

	return result.output.split("\n").slice(0, -1)
}

// Err.Number after each statement, under On Error Resume Next.
function errors(statements: readonly string[], setup: string, modules: readonly VmModule[], header = ""): number[] {
	const body = [setup, "On Error Resume Next", ...statements.flatMap(s => [s, "Debug.Print Err.Number", "Err.Clear"])].join("\n")

	return lines([std(`${header}\n${main(body)}`), ...modules]).map(Number)
}

function compileError(source: string): string | undefined {
	return compileModules(source, options().natives).modules[0]?.error?.message
}

describe("macro VM: arguments passed ByRef", () => {
	it("passes `v()` as the whole variable", () => {
		const source = `Sub Fill(a() As Long)
    ReDim a(1 To 2)
    a(2) = 7
End Sub
Sub Grow(v)
    ReDim v(3)
    v(3) = 9
End Sub
Function Last(ParamArray p()) As Variant
    Last = p(0)(3)
End Function
Sub Main()
    Dim n() As Long, v As Variant, d As New Dictionary, c As New Collection, fixed(1 To 2) As Long
    Fill n()
    Debug.Print UBound(n); n(2)
    Grow v()
    Debug.Print v(3); Last(v())
    d.Add "n", n()
    c.Add v()
    Debug.Print d("n")(2); c(1)(3)
    fixed(2) = 5
    Debug.Print First(fixed())
End Sub
Function First(a) As Long
    First = a(2)
End Function`

		expect(lines(source)).toEqual([" 2  7 ", " 9  9 ", " 7  9 ", " 5 "])
	})

	const RECORD = `Private Type Inner
    p As Long
End Type
Private Type Rec
    x As Long
    s As String
    v As Variant
    a() As Long
    f(1 To 2) As Long
    i As Inner
End Type
Sub Inc(n As Long)
    n = n + 1
End Sub
Sub Add(n)
    n = n + 1
End Sub
Sub Swap(a As Long, b As Long)
    Dim t As Long
    t = a: a = b: b = t
End Sub
Sub Fill(a() As Long)
    ReDim a(1 To 3)
    a(3) = 30
End Sub`

	it("passes the fields of a Type and their elements by reference", () => {
		const source = `${RECORD}
Private calls As Long
Private Function Index() As Long
    calls = calls + 1
    Index = 1
End Function
Sub Main()
    Dim r As Rec, rr(1 To 2) As Rec
    ReDim r.a(1 To 2) As Long
    Inc r.x: Inc r.a(1): Inc r.f(2): Inc r.i.p: Inc rr(Index()).x: Inc rr(1).f(Index())
    Debug.Print r.x; r.a(1); r.f(2); r.i.p; rr(1).x; rr(1).f(1); calls
    With r
        Inc .x
        Inc .a(1)
        Swap .x, .f(2)
    End With
    Debug.Print r.x; r.a(1); r.f(2)
    Fill r.a
    Debug.Print UBound(r.a); r.a(3)
    r.v = Array(1, 2)
    Add r.v(1)
    Add r.x
    Debug.Print r.v(1); r.x
    Add r.v()(0)
    Inc (r.x)
    Debug.Print r.v(0); r.x
End Sub`

		expect(lines(source)).toEqual([" 1  1  1  1  1  1  2 ", " 1  2  2 ", " 3  30 ", " 3  2 ", " 1  2 "])
	})

	it("assigns a whole Type in place, so references to its fields and a With block see the new values", () => {
		const source = `${RECORD}
Private m As Rec
Private Function Other() As Rec
    Other.x = 7: Other.i.p = 8: Other.f(2) = 9
    ReDim Other.a(1 To 1): Other.a(1) = 10
End Function
Sub Load(x As Long, p As Long, f As Long)
    m = Other()
    Debug.Print x; p; f
    x = 1: p = 2: f = 3
End Sub
Sub Main()
    Dim r As Rec, rr(1 To 2) As Rec
    Load m.x, m.i.p, m.f(2)
    Debug.Print m.x; m.i.p; m.f(2); m.a(1)
    With m
        .x = 5
        m = Other()
        Debug.Print .x; .i.p; .f(2); .a(1)
        .x = 6
        m = m
    End With
    r = m
    With rr(2)
        rr(2) = r
        r.x = 0: r.f(2) = 0: r.a(1) = 0
        .i.p = 4
    End With
    Debug.Print m.x; r.i.p; rr(2).x; rr(2).i.p; rr(2).f(2); rr(2).a(1)
End Sub`

		expect(lines(source)).toEqual([" 7  8  9 ", " 1  2  3  10 ", " 7  8  9  10 ", " 6  8  6  4  9  10 "])
	})

	it("passes the variables of another module by reference", () => {
		const source = `Sub Inc(n As Long)
    n = n + 1
End Sub
Sub Fill(a() As Long)
    ReDim a(1 To 2)
End Sub
Sub Main()
    Fill Module2.ga
    Inc Module2.g: Inc Module2.ga(2): Inc Module2.C
    Debug.Print Module2.g; Module2.ga(2); UBound(Module2.ga()); Module2.C
End Sub`

		expect(lines([std(source), { name: "Module2", source: "Public g As Long, ga() As Long\nPublic Const C As Long = 4" }])).toEqual([
			" 1  1  2  4 "
		])
	})

	it("passes properties and fields of an object as copies, and one call with its arguments", () => {
		const source = `Sub Inc(n)
    n = n + 1
End Sub
Sub Show(v)
    Debug.Print v
End Sub
Sub Main()
    Dim o As New Obj, d As New Dictionary, c As New Collection
    Inc o.F
    Inc o.Prop
    Inc o.Items(1)
    Debug.Print o.F; o.Reads
    d.Add "k", 5
    c.Add "one"
    Show d.Item("k")
    Show c.Item(1)
    Show o.Plus(2, 3)
    Show o.Plus(b:=4, a:=1)
End Sub`
		const object = cls(
			"Obj",
			`Public F As Long, Reads As Long
Private a(1 To 2) As Long
Property Get Prop() As Long
    Reads = Reads + 1
End Property
Property Get Items(i As Long) As Long
    Reads = Reads + 1
    Items = a(i)
End Property
Function Plus(ByVal a As Long, ByVal b As Long) As Long
    Plus = a * 10 + b
End Function`
		)

		expect(lines([std(source), object])).toEqual([" 0  2 ", " 5 ", "one", " 23 ", " 14 "])
	})

	it("raises the errors of the member read it replaces", () => {
		expect(
			errors(
				["Show r.a(9)", "Show r.x(1)", "Show r.a", "Show o.Missing", "Show o.Missing(1)"],
				"Dim r As R\nReDim r.a(1)\nDim o As New Obj",
				[cls("Obj", "Public F As Long")],
				"Private Type R\n    x As Long\n    a() As Long\nEnd Type\nSub Show(v)\nEnd Sub"
			)
		).toEqual([9, 13, 0, 438, 438])
	})
})

describe("macro VM: arguments after a procedure without parameters", () => {
	const BAG = cls(
		"Bag",
		`Private d As New Dictionary
Private items_ As New Collection
Private log As String
Public Property Get Data() As Dictionary
    log = log & "d"
    Set Data = d
End Property
Public Property Get Items() As Collection
    log = log & "i"
    Set Items = items_
End Property
Public Property Get Arr() As Variant
    log = log & "a"
    Arr = Array(10, 20, 30)
End Property
Public Function Made() As Object
    Set Made = d
End Function
Public Property Get Pair() As Dictionary
    Set Pair = d
End Property
Public Property Set Pair(v As Dictionary)
    Set d = v
End Property
Public Property Get Typed() As Long()
End Property
Public Property Get Number() As Long
End Property
Public Property Get Opt(Optional i As Long) As Variant
End Property
Public Sub DoIt()
End Sub
Public Property Get Nothing_() As Object
End Property
Public Property Get Fails() As Object
    Err.Raise 5
End Property
Public Property Get Calls() As String
    Calls = log
End Property`,
		"Items"
	)

	it("indexes the object or array a property returns, calling it once", () => {
		const source = main(`Dim b As New Bag, o As Object
Set o = b
b.Items.Add "one", "k1"
b.Items.Add "two"
b.Data("x") = 3
Debug.Print b.Calls
Debug.Print b.Items(2); b.Items("k1"); o.Items(1); b(2); b.Arr(1); b.Made("x"); CallByName(b, "Items", 2, 1)
Debug.Print b.Calls; b.Data()("x")
b.Data("x") = b.Data("x") + 1
b.Pair("y") = 6
b.Made("z") = 7
Debug.Print b.Data("x"); b.Pair("y"); b.Data("z"); b.Items(Index:=2)
Dim key As New Bag
b.Data(key) = 1
Debug.Print b.Data.Exists(key); b.Data(key)`)

		expect(lines([std(source), BAG])).toEqual(["iid", "twooneonetwo 20  3 one", "iidiiiiai 3 ", " 4  6  7 two", "True 1 "])
	})

	it("keeps the error of a call that takes no arguments, and raises the result's at the statement", () => {
		expect(
			errors(
				[
					"b.Items 1",
					"b.DoIt 1",
					"x = b.Typed(1)",
					"x = b.Number(1)",
					"x = b.Opt(1, 2)",
					"b.Number(1) = 2",
					"x = b.Arr(7)",
					"x = b.Items(5)",
					"x = b.Nothing_(1)",
					"b.Nothing_(1) = 1",
					"x = b.Fails(1)",
					"b.Fails(1) = 1",
					"b.Arr(7) = 1"
				],
				"Dim b As New Bag, x",
				[BAG]
			)
		).toEqual([450, 450, 450, 450, 450, 451, 9, 9, 91, 91, 5, 5, 9])
	})

	it("attributes an error of the indexing to the caller's line", () => {
		const vm = makeVm([std("Sub Main()\n    Dim b As New Bag\n    Debug.Print b.Arr(9)\nEnd Sub"), BAG], options())
		const step = vm.start(procedureIndex(vm, "Main"))

		expect(step.kind === "done" ? step.result.error : undefined).toMatchObject({ number: 9, procedure: "Main", line: 3 })
	})

	it("indexes the result of a function or property of a module, for a read and an assignment", () => {
		const source = `Private d As Object, calls As Long
Property Get Cfg() As Object
    calls = calls + 1
    If d Is Nothing Then Set d = CreateObject("Scripting.Dictionary")
    Set Cfg = d
End Property
Property Set Cfg(v As Object)
    Set d = v
End Property
Function Values() As Variant
    Values = Array(1, 2, 3)
    Values(1) = Values(1) * 10
    Bump Values(2)
    Values(0) = Values(1) + Values(2)
End Function
Sub Bump(v)
    v = v + 1
End Sub
Sub Main()
    Cfg("a") = 5
    Cfg("a") = Cfg("a") + 1
    Debug.Print Cfg("a"); calls
    Debug.Print Values(0); Values(1); Module1.Values(2)
    Set Cfg = CreateObject("Scripting.Dictionary")
    Debug.Print Cfg.Count
End Sub`

		expect(lines(source)).toEqual([" 6  4 ", " 24  20  4 ", " 0 "])
	})

	it("still refuses too many arguments when compiling", () => {
		const wrong = "Wrong number of arguments or invalid property assignment"

		expect(compileError(`Function F() As Variant\nEnd Function\n${main("F 1")}`)).toBe(wrong)
		expect(compileError(`Function F() As Long\nEnd Function\n${main("x = F(1)")}`)).toBe(wrong)
		expect(compileError(`Function F() As Long()\nEnd Function\n${main("x = F(1)")}`)).toBe(wrong)
		expect(compileError(`Function F(Optional a) As Variant\nEnd Function\n${main("x = F(1, 2)")}`)).toBe(wrong)
		expect(compileError(`Sub S()\nEnd Sub\n${main("S 1")}`)).toBe(wrong)
	})

	it("takes the default value of an object among the arguments that wait for the result", () => {
		const table = cls(
			"Table",
			`Private calls As Long, last As String
Public Property Get Vals() As Variant
    calls = calls + 1
    Vals = Array(10, 20, 30)
End Property
Public Property Get Grid() As Variant
    Dim g(1 To 25, 1 To 3)
    calls = calls + 1
    g(21, 2) = "g"
    Grid = g
End Property
Public Property Get Self() As Object
    calls = calls + 1
    Set Self = Me
End Property
Public Property Get At(ByVal i As Long) As String
    At = last & i
End Property
Public Property Let At(ByVal i As Long, v As Variant)
    last = i & TypeName(v)
End Property
Public Property Get Count() As Long
    Count = calls
End Property`,
			"At"
		)
		const two = cls("Two", "Public Property Get Value() As Long\n    Value = 2\nEnd Property", "Value")
		const source = main(`Dim t As New Table, n As New Two, o As Object
Set o = t
Debug.Print o.Vals(n); o.Grid(cell, n); " "; o.Self(n); " "; o.Self(i:=cell); " "; CallByName(t, "Vals", 2, n)
Debug.Print t.Count
o.Self(cell) = 5
Debug.Print t(n)
o.Vals(n) = n
CallByName t, "Self", 4, n, n
Debug.Print t(1); t.Count`)

		expect(cellLines([std(source), table, two])).toEqual([" 30 g 2 21  30 ", " 5 ", "21Integer2", "2Long1 8 "])
	})

	it("keeps the elements of an array the call returns counted when one is replaced", () => {
		const node = cls("Node", 'Public Name As String\nPrivate Sub Class_Terminate()\n    Debug.Print "terminate " & Name\nEnd Sub')
		const store = cls("Store", "Public Held As Variant\nPublic Property Get Copy() As Variant\n    Copy = Held\nEnd Property")
		const source = `Private keep As Variant
Function Copy() As Variant
    Copy = keep
End Function
Sub Main()
    Dim s As New Store, n As Node
    Set n = New Node
    n.Name = "a"
    keep = Array(n)
    s.Held = keep
    Set n = New Node
    n.Name = "b"
    Set Copy(0) = n
    Set s.Copy(0) = n
    Set n = Nothing
    Debug.Print "kept " & keep(0).Name
    keep = Empty
    s.Held = Empty
    Debug.Print "end"
End Sub`

		expect(lines([std(source), node, store])).toEqual(["terminate b", "kept a", "terminate a", "end"])
	})
})

describe("macro VM: ReDim of a member array", () => {
	const TYPES = `Private Type P
    q As Long
End Type
Private Type T
    a() As Long
    s() As String
    f() As String * 3
    p() As P
    v As Variant
End Type
Sub Main()
    Dim t As T, i As Long`

	it("keeps the element type the field is declared with", () => {
		const source = `${TYPES}
    ReDim t.a(1)
    t.a(1) = 3.7
    Debug.Print TypeName(t.a); t.a(0); t.a(1)
    t.a(1) = "12"
    Debug.Print t.a(1) + t.a(1)
    Erase t.a
    ReDim Preserve t.a(2)
    Debug.Print TypeName(t.a); t.a(2)
    With t
        ReDim .s(1)
        ReDim .f(1)
        .f(1) = "x"
    End With
    Debug.Print TypeName(t.s); "[" & t.s(1) & "]"; "[" & t.f(1) & "]"
    For i = 1 To 3
        ReDim Preserve t.p(1 To i)
        t.p(i).q = i * i
    Next
    Debug.Print t.p(1).q; t.p(3).q
End Sub`

		expect(lines(source)).toEqual(["Long() 0  4 ", " 24 ", "Long() 0 ", "String()[][x  ]", " 1  9 "])
	})

	it("uses the written type, and Variant for a Variant field or anything not declared an array", () => {
		const source = `${TYPES}
    Dim n() As Long, o As New Obj
    ReDim n(1)
    t.v = n
    ReDim t.v(2)
    Debug.Print TypeName(t.v)
    ReDim t.a(2) As String
    Debug.Print TypeName(t.a)
    ReDim o.Pub(2)
    Debug.Print TypeName(o.Pub)
    ReDim o.Prop(2)
    Debug.Print o.Seen
End Sub`
		const object = cls(
			"Obj",
			`Public Pub() As Long, Seen As String
Public Property Get Prop() As Variant
    Seen = Seen & "read "
End Property
Public Property Let Prop(v As Variant)
    Seen = Seen & TypeName(v)
End Property`
		)

		expect(lines([std(source), object])).toEqual(["Variant()", "String()", "Long()", "Variant()"])
	})
})

describe("macro VM: objects given to the scalar parameters of a member", () => {
	const CALC = cls(
		"Calc",
		`Private stored As Double
Public Function Twice(ByVal n As Double) As Double
    Twice = n * 2
End Function
Public Function Half(n As Double) As Double
    Half = n / 2
End Function
Public Function Kind(v As Variant) As String
    Kind = TypeName(v)
End Function
Public Function KindOf(v As Object, Optional ByVal n As Long) As String
    KindOf = TypeName(v) & n
End Function
Public Function Count(ByVal n As Long, ParamArray rest()) As String
    Count = n & TypeName(rest(0))
End Function
Public Property Get At(ByVal i As Long) As Double
    At = stored + i
End Property
Public Property Let At(ByVal i As Long, ByVal v As Double)
    stored = i * 100 + v
End Property
Public Sub Me_()
    Debug.Print Me.Twice(cell)
End Sub`,
		"At"
	)

	it("passes the default value, for methods, properties and the default member, positional and named", () => {
		const source = `Function Std(ByVal n As Long) As Long
    Std = n + 1
End Function
Sub Main()
    Dim c As New Calc, o As Object
    Debug.Print c.Twice(cell); c.Half(cell); c.Twice(n:=cell)
    Debug.Print c.Kind(cell); " "; c.KindOf(cell, cell); " "; c.Count(cell, cell); " "; c.KindOf(n:=cell, v:=cell)
    c.At(cell) = 1
    Debug.Print c.At(cell); c(cell)
    c(cell) = cell
    Debug.Print c.At(0)
    c.Me_
    Set o = cell
    Debug.Print CallByName(c, "Twice", 1, o); CallByName(c, "KindOf", 1, o, o); app.Run("Std", o)
    CallByName c, "At", 4, o, o
    Debug.Print c.At(0)
End Sub`

		expect(cellLines([std(source), CALC])).toEqual([
			" 42  10.5  42 ",
			"Cell Cell21 21Cell Cell21",
			" 2122  2122 ",
			" 2121 ",
			" 42 ",
			" 42 Cell21 22 ",
			" 2121 "
		])
	})

	it("passes the object CallByName assigns to a Property Let that takes one", () => {
		const target = cls(
			"Target",
			`Public F As Variant
Public Property Let AsClass(v As Collection)
    Debug.Print "class " & TypeName(v)
End Property
Public Property Let AsObject(v As Object)
    Debug.Print "object " & TypeName(v)
End Property
Public Property Let AsVariant(v As Variant)
    Debug.Print "variant " & TypeName(v)
End Property
Public Property Let Item(ByVal i As Long, v As Variant)
    Debug.Print "item " & i & TypeName(v)
End Property
Public Property Let AsLong(ByVal v As Long)
    Debug.Print "long " & v
End Property`
		)
		const num = cls("Num", "Public Property Get Value() As Long\n    Value = 3\nEnd Property", "Value")
		const source = main(`Dim t As New Target, n As New Num, c As New Collection
CallByName t, "AsClass", 4, c
CallByName t, "AsObject", 4, t
CallByName t, "AsVariant", 4, c
CallByName t, "AsVariant", 4, n
CallByName t, "Item", 4, n, n
CallByName t, "AsLong", 4, n
CallByName t, "F", 4, n
Debug.Print t.F`)

		expect(lines([std(source), target, num])).toEqual([
			"class Collection",
			"object Target",
			"variant Collection",
			"variant Num",
			"item 3Num",
			"long 3",
			" 3 "
		])
	})

	it("leaves the count and the names of the arguments to their errors", () => {
		const num = cls("Num", "Public Property Get Value() As Long\n    Value = 3\nEnd Property", "Value")

		expect(
			errors(["x = c.Twice(n)", "x = c.Twice(n, n)", "x = c.Twice(m:=n)"], "Dim c As New Calc, n As New Num, x", [CALC, num])
		).toEqual([0, 450, 448])
	})
})
