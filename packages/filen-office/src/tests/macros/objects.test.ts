import { describe, expect, it } from "vitest"
import { createMacroObjectBuiltins } from "../../core/macros/lang/builtins/objects"
import { MACRO_LIBRARY_CLASSES } from "../../core/macros/lang/classes"
import type { MacroNative, MacroVmOptions } from "../../core/macros/lang/vm"
import { allBuiltins, main } from "./builtinsHarness"
import { makeVm, output, runProc, type VmModule } from "./vmHarness"

// Collection, Scripting.Dictionary, CreateObject and CallByName.

function options(): MacroVmOptions {
	const natives = new Map<string, MacroNative>([...allBuiltins(), ...createMacroObjectBuiltins(MACRO_LIBRARY_CLASSES)])

	return { natives, classes: MACRO_LIBRARY_CLASSES }
}

function lines(body: string, modules: readonly VmModule[] = []): string[] {
	const source = modules.length === 0 ? main(body) : [{ name: "Module1", source: main(body) }, ...modules]

	return output(source, options()).split("\n").slice(0, -1)
}

// Err.Number after each statement, under On Error Resume Next.
function errors(setup: string, statements: readonly string[], modules: readonly VmModule[] = []): number[] {
	const body = [setup, "On Error Resume Next", ...statements.flatMap(s => [s, "Debug.Print Err.Number", "Err.Clear"])].join("\n")

	return lines(body, modules)
		.filter(line => !line.startsWith("terminate"))
		.map(Number)
}

const TRACKED: VmModule = {
	name: "Tracked",
	kind: "class",
	source: `Public Name As String
Private Sub Class_Terminate()
    Debug.Print "terminate " & Name
End Sub
Public Function Hello(who As String) As String
    Hello = "hello " & who & " from " & Name
End Function
Public Property Get Size() As Long
    Size = 7
End Property
Public Property Let Size(v As Long)
    Debug.Print "size " & v
End Property
Public Property Set Child(v As Object)
    Debug.Print "child " & TypeName(v)
End Property`
}

const ESCAPE_NAMES = ["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty", "__defineGetter__"]

describe("macro objects: Collection", () => {
	it("adds, reads by position and key, counts, removes and enumerates in order", () => {
		const body = `Dim c As New Collection
c.Add "a"
c.Add "b", "KeyB"
c.Add "first", Before:=1
c.Add "after b", , , "keyb"
Debug.Print c.Count; c(1); c.Item(2); c("keyb"); c("KEYB"); c(4)
c.Remove "kEyB"
c.Remove 1
Dim v
For Each v In c
    Debug.Print v
Next
Debug.Print TypeName(c), TypeOf c Is Collection, TypeOf c Is VBA.Collection`

		expect(lines(body)).toEqual([" 4 firstabbafter b", "a", "after b", "Collection    True          True"])
	})

	it("raises VBA's errors", () => {
		expect(
			errors('Dim c As New Collection\nc.Add 1, "k"', [
				'c.Add 2, "K"',
				"x = c(0)",
				"x = c(2)",
				'x = c("missing")',
				"c.Remove 5",
				'c.Remove "nope"',
				"c.Add 3, 5",
				"c.Add 3, , 1, 1",
				"c.Add 3, , 9",
				'c.Add 3, , "nope"',
				"c(1) = 5",
				"x = c",
				"c.Count = 3",
				"c.Frobnicate"
			])
		).toEqual([457, 9, 9, 5, 9, 5, 13, 5, 5, 5, 424, 449, 450, 438])
	})

	it("removes from the end without charging for the whole collection", () => {
		const body = `Dim c As New Collection, i As Long
For i = 1 To 20000
    c.Add i
Next
Do While c.Count > 0
    c.Remove c.Count
Loop
Debug.Print c.Count`
		const result = runProc(makeVm(main(body), options()))

		expect(result.outcome).toBe("done")
		expect(result.output).toBe(" 0 \n")
	})

	it("removes by a rounded position and frees the key of the item removed", () => {
		const body = `Dim c As New Collection
c.Add "a", "ka": c.Add "b", "kb": c.Add "c", "kc": c.Add "d", "kd"
c.Remove 2.5
c.Remove "kc"
c.Add "e", "kb"
Debug.Print c.Count; c(1); c(2); c(3); c("kb")`

		expect(lines(body)).toEqual([" 3 adee"])
		expect(
			errors('Dim c As New Collection\nc.Add 1, "k"', ["c.Remove 0", "c.Remove -1", "c.Remove 2", 'c.Remove "x"', "c.Remove 1"])
		).toEqual([9, 9, 9, 5, 0])
	})

	it("stores a copy of an array, so the variable and the item never alias", () => {
		const body = `Dim c As New Collection, a(1) As Long
a(0) = 1
c.Add a
a(0) = 2
Debug.Print c(1)(0); a(0)`

		expect(lines(body)).toEqual([" 1  2 "])
	})

	it("hands out a copy of an array item, so a store through it is lost as in VBA", () => {
		const body = `Dim c As New Collection, a(1) As Long, v
a(0) = 1
c.Add a
c(1)(0) = 99
Debug.Print c(1)(0)
Change c(1)
Debug.Print c(1)(0)
For Each v In c
    v(0) = 7
Next
Debug.Print c(1)(0)`
		const helper = "Sub Change(x)\n    x(0) = 42\nEnd Sub"

		expect(lines(body, [{ name: "Helpers", source: helper }])).toEqual([" 1 ", " 1 ", " 1 "])
	})

	it("assigns the default member of an object item", () => {
		const body = `Dim c As New Collection, d As Scripting.Dictionary
Set d = New Scripting.Dictionary
c.Add d
c(1)("k") = 5
Debug.Print d("k")`

		expect(lines(body)).toEqual([" 5 "])
	})
})

describe("macro objects: Dictionary", () => {
	it("adds, reads, overwrites, renames, lists and removes entries", () => {
		const body = `Dim d As Object
Set d = CreateObject("Scripting.Dictionary")
d.Add "a", 1
d.Add 2, "two"
d("b") = 3
d("a") = 10
Debug.Print d.Count; d("a"); d(2); d.Item("b"); d.Exists("A"); d.Exists(2#)
d.Key("b") = "c"
Dim k
For Each k In d
    Debug.Print k; "="; d(k)
Next
Debug.Print UBound(d.Keys); Join(d.Items, ",")
d.Remove "a"
Debug.Print d.Count, d.Exists("a")
Debug.Print IsEmpty(d("new")), d.Count
d.RemoveAll
Debug.Print d.Count; UBound(d.Keys)
Debug.Print TypeName(d), TypeOf d Is Dictionary, TypeOf d Is Scripting.Dictionary`

		expect(lines(body)).toEqual([
			" 3  10 two 3 FalseTrue",
			"a= 10 ",
			" 2 =two",
			"c= 3 ",
			" 2 10,two,3",
			" 2            False",
			"True           3 ",
			" 0 -1 ",
			"Dictionary    True          True"
		])
	})

	it("enumerates the keys as they were when For Each started and stores copies of arrays", () => {
		const body = `Dim d As New Dictionary, k, a(1)
d.Add "a", 1: d.Add "b", 2
For Each k In d
    d.Remove k
    d.Add k & k, 0
    Debug.Print k;
Next
Debug.Print
a(0) = "x"
d("arr") = a
a(0) = "y"
Debug.Print d("arr")(0); Join(d.Keys, ",")`

		expect(lines(body)).toEqual(["ab", "xaa,bb,arr"])
	})

	it("hands out copies of array items through Item and Items", () => {
		const body = `Dim d As New Dictionary, a(1), x
a(0) = 1
d("k") = a
d("k")(0) = 55
Debug.Print d("k")(0)
x = d.Items
x(0)(0) = 66
d.Items()(0)(0) = 77
Debug.Print d("k")(0)`

		expect(lines(body)).toEqual([" 1 ", " 1 "])
	})

	it("applies one argument of Keys and Items as an index", () => {
		const body = `Dim d As New Dictionary, a(1), i As Long
a(0) = 1
d("x") = 10: d("y") = a
For i = 0 To d.Count - 1
    Debug.Print d.Keys(i);
Next
Debug.Print d.Items(0); d.Items(1)(0); d.Keys(0.5)
d.Items(1)(0) = 5
Debug.Print d("y")(0)`

		expect(lines(body)).toEqual(["xy 10  1 x", " 1 "])
		expect(
			errors('Dim d As New Dictionary, e As New Dictionary\nd.Add "k", 1', [
				"x = d.Keys(1)",
				"x = d.Items(1)",
				"x = d.Keys(-1)",
				"x = e.Items(0)",
				'x = d.Keys("k")',
				"x = d.Keys(0, 0)",
				"x = d.Items(Index:=0)",
				"x = d.Keys(0)"
			])
		).toEqual([9, 9, 9, 9, 13, 450, 450, 0])
	})

	it("keeps keys of different types apart and matches numbers by value", () => {
		const body = `Dim d As New Dictionary
d.Add 1, "number"
d.Add "1", "text"
d.Add True, "boolean"
d.Add #1/1/2020#, "date"
d.Add 43831, "serial"
d.Add Empty, "empty"
d.Add Null, "null"
d.Add CVErr(5), "error"
Debug.Print d.Count; d(1&); d(1.0); d("1"); d(True); d(#1/1/2020#); d(43831); d(Empty); d(Null); d(CVErr(5))`

		expect(lines(body)).toEqual([" 8 numbernumbertextbooleandateserialemptynullerror"])
	})

	it("compares text keys by CompareMode, which can change only while empty", () => {
		const body = `Dim d As New Dictionary, e As New Dictionary
d.Add "Key", 1
Debug.Print d.Exists("KEY"), d.CompareMode
e.CompareMode = 1
e.Add "Key", 1
Debug.Print e.Exists("KEY"), e.Exists("kEy"), e.CompareMode
On Error Resume Next
e.CompareMode = 0
Debug.Print Err.Number`

		expect(lines(body)).toEqual(["False          0 ", "True          True           1 ", " 5 "])
	})

	it("uses objects as keys by identity", () => {
		const body = `Dim d As New Dictionary, a As Collection, b As Collection
Set a = New Collection
Set b = New Collection
d.Add a, "a"
d.Add b, "b"
Debug.Print d(a); d(b); d.Exists(New Collection)`

		expect(lines(body)).toEqual(["abFalse"])
	})

	it("raises VBA's errors", () => {
		expect(
			errors('Dim d As New Dictionary, a(1)\nd.Add "k", 1', [
				'd.Add "k", 2',
				'd.Remove "nope"',
				'd.Key("nope") = "x"',
				'd.Add "j", 2: d.Key("j") = "k"',
				"d.Add a, 1",
				"x = d(a)",
				'd.Add "only"',
				"d.Count = 3",
				"d.Nope"
			])
		).toEqual([457, 32811, 32811, 457, 13, 13, 449, 450, 438])
	})
})

describe("macro objects: CreateObject and New", () => {
	it("creates the allow-listed classes under every accepted name", () => {
		const body = `Dim a As New VBA.Collection, b As Scripting.Dictionary
Set b = New Scripting.Dictionary
Debug.Print TypeName(a); TypeName(b); TypeName(CreateObject("SCRIPTING.DICTIONARY")); TypeName(New Dictionary)`

		expect(lines(body)).toEqual(["CollectionDictionaryDictionaryDictionary"])
	})

	it("creates VBScript.RegExp and refuses every other class and a remote server, counting each refusal", () => {
		const body = `On Error Resume Next
Set x = CreateObject("WScript.Shell")
Debug.Print Err.Number: Err.Clear
Set x = CreateObject("MSXML2.XMLHTTP")
Debug.Print Err.Number: Err.Clear
Set x = CreateObject("Scripting.Dictionary", "evil.example")
Debug.Print Err.Number: Err.Clear
Set x = CreateObject("VBScript.RegExp")
Debug.Print Err.Number: Err.Clear
Set x = CreateObject(String(300, "a"))
Debug.Print Err.Number: Err.Clear
Set x = CreateObject("constructor")
Debug.Print Err.Number: Err.Clear
Set x = CreateObject("__proto__")
Debug.Print Err.Number`
		const result = runProc(makeVm(main(body), options()))

		expect(result.outcome).toBe("done")
		expect(result.output.split("\n").slice(0, -1).map(Number)).toEqual([429, 429, 429, 0, 429, 429, 429])
		expect(result.refusals.map(r => [r.kind, r.name])).toEqual([
			["com", "WScript.Shell"],
			["com", "MSXML2.XMLHTTP"],
			["com", "Scripting.Dictionary"],
			["com", "a".repeat(255)],
			["com", "constructor"],
			["com", "__proto__"]
		])
	})
})

describe("macro objects: As New arguments", () => {
	const COUNTER: VmModule = {
		name: "Counter",
		kind: "class",
		source: `Public N As Long
Private Sub Class_Initialize()
    N = 41
    Debug.Print "init"
End Sub`
	}

	it("creates an As New variable passed to a library method, so the object stored is the variable's", () => {
		const body = `Dim d As New Collection, c As New Collection, k As New Dictionary
c.Add d
Debug.Print TypeName(c(1))
d.Add 5
Debug.Print c(1).Count
k.Add "a", d
Debug.Print TypeName(k("a")); k("a") Is d
Debug.Print TypeName(d)`

		expect(lines(body)).toEqual(["Collection", " 1 ", "CollectionTrue", "Collection"])
	})

	it("runs Class_Initialize of an As New class instance before the library call takes it", () => {
		const body = `Dim item As New Counter, c As New Collection
c.Add item
Debug.Print c(1).N; c(1) Is item
c.Add item
Debug.Print c.Count`

		expect(lines(body, [COUNTER])).toEqual(["init", " 41 True", " 2 "])
	})

	it("creates it for a ByVal parameter, and leaves a ByRef parameter of its type to create it on first use", () => {
		const module = `Sub Main()
    Dim a As New Counter, b As New Counter
    ByValue a
    ByReference b
    Debug.Print "after"
    Debug.Print b.N
End Sub
Sub ByValue(ByVal x As Counter)
    Debug.Print x.N
End Sub
Sub ByReference(x As Counter)
    Debug.Print "byref"
End Sub`

		expect(
			output([{ name: "Module1", source: module }, COUNTER], options())
				.split("\n")
				.slice(0, -1)
		).toEqual(["init", " 41 ", "byref", "after", "init", " 41 "])
	})
})

describe("macro objects: CallByName", () => {
	it("calls methods, reads and assigns properties of class instances and library objects", () => {
		const body = `Dim t As New Tracked, c As New Collection, d As New Dictionary
t.Name = "t"
Debug.Print CallByName(t, "Hello", 1, "you")
Debug.Print CallByName(t, "SIZE", 2)
CallByName t, "Size", 4, 9
CallByName t, "Child", 8, c
CallByName c, "Add", 1, "x", "k"
Debug.Print CallByName(c, "Count", 2); CallByName(c, "Item", 1, "k")
CallByName d, "Item", 4, "key", 5
Debug.Print d("key"); CallByName(Object:=d, ProcName:="Count", CallType:=2)`

		expect(lines(body, [TRACKED])).toEqual(["hello you from t", " 7 ", "size 9", "child Collection", " 1 x", " 5  1 ", "terminate t"])
	})

	it("raises VBA's errors", () => {
		expect(
			errors("Dim c As New Collection, n As Collection", [
				'x = CallByName(n, "Count", 2)',
				'x = CallByName(5, "Count", 2)',
				'x = CallByName(c, "", 2)',
				'x = CallByName(c, String(300, "c"), 2)',
				'x = CallByName(c, "Count", 3)',
				'CallByName c, "Count", 4',
				'x = CallByName(c, "Nope", 1)'
			])
		).toEqual([91, 424, 438, 438, 5, 449, 438])
	})

	it("refuses the members refused on any library or host object, but not a class module's own", () => {
		const body = `Dim c As New Collection
On Error Resume Next
CallByName c, "VBE", 2
Debug.Print Err.Number: Err.Clear
CallByName c, "SaveAs", 1, "x"
Debug.Print Err.Number: Err.Clear
CallByName New Closer, "Close", 1
Debug.Print Err.Number`
		const closer: VmModule = { name: "Closer", kind: "class", source: 'Public Sub Close()\n    Debug.Print "closed"\nEnd Sub' }
		const result = runProc(makeVm([{ name: "Module1", source: main(body) }, closer], options()))

		expect(result.output).toBe(" 1004 \n 1004 \nclosed\n 0 \n")
		expect(result.refusals.map(r => [r.kind, r.name])).toEqual([
			["selfModification", "VBE"],
			["lifecycle", "SaveAs"]
		])
	})

	it("does not reach private procedures, Class_Terminate included", () => {
		expect(
			errors("Dim t As New Tracked", ['CallByName t, "Class_Terminate", 1', 'CallByName t, "class_initialize", 1'], [TRACKED])
		).toEqual([438, 438])
	})
})

describe("macro objects: escape-attempt names", () => {
	it("treats JS-significant names as ordinary keys of a Dictionary and a Collection", () => {
		const statements = ESCAPE_NAMES.map(
			(name, i) => `d.Add "${name}", ${i}: c.Add ${i}, "${name}": Debug.Print d.Exists("${name}"); d("${name}"); c("${name}")`
		)
		const body = `Dim d As New Dictionary, c As New Collection, e As New Dictionary, k
Debug.Print e.Exists("constructor"), e.Exists("__proto__"), e.Count
${statements.join("\n")}
For Each k In d
    Debug.Print k;
Next
Debug.Print
d.Key("__proto__") = "prototype2"
d.Remove "constructor"
c.Remove "__PROTO__"
Debug.Print d.Count; c.Count; d.Exists("__proto__"); Join(d.Keys, ",")`
		const printed = lines(body)

		expect(printed[0]).toBe("False         False          0 ")
		expect(printed.slice(1, 1 + ESCAPE_NAMES.length)).toEqual(ESCAPE_NAMES.map((_, i) => `True ${i}  ${i} `))
		expect(printed[1 + ESCAPE_NAMES.length]).toBe(ESCAPE_NAMES.join(""))
		expect(printed[2 + ESCAPE_NAMES.length]).toBe(` 6  6 False${["prototype2", ...ESCAPE_NAMES.slice(2)].join(",")}`)

		// Nothing reached a JS prototype.
		expect(Object.getPrototypeOf({})).toBe(Object.prototype)
		expect(({} as Record<string, unknown>)["prototype2"]).toBeUndefined()
		expect(typeof ({} as Record<string, unknown>)["constructor"]).toBe("function")
	})

	it("finds no member of that name on a library object, a class instance or through CallByName", () => {
		const statements = ESCAPE_NAMES.flatMap(name => [
			`x = CallByName(d, "${name}", 2)`,
			`x = CallByName(c, "${name}", 1)`,
			`x = CallByName(t, "${name}", 2)`,
			`CallByName d, "${name}", 4, 1`
		])

		const body = `Dim d As New Dictionary, c As New Collection, t As New Tracked
On Error Resume Next
${statements.map(s => `${s}\nDebug.Print Err.Number\nErr.Clear`).join("\n")}
x = d.constructor
Debug.Print Err.Number: Err.Clear
x = c.toString
Debug.Print Err.Number: Err.Clear
d.valueOf = 1
Debug.Print Err.Number: Err.Clear
Debug.Print d.Count`
		const printed = output([{ name: "Module1", source: main(body) }, TRACKED], options())
			.split("\n")
			.slice(0, -1)

		expect(printed.slice(0, -2).filter(line => line !== " 438 ")).toEqual([])
		expect(printed.slice(-2)).toEqual([" 0 ", "terminate "])
	})
})

describe("macro objects: Class_Terminate timing", () => {
	const run = (body: string): string[] => lines(body, [TRACKED])

	it("keeps an instance a Collection holds alive and terminates it when the collection removes it", () => {
		const body = `Dim c As New Collection, t As Tracked
Set t = New Tracked
t.Name = "one"
c.Add t
Set t = Nothing
Debug.Print "released variable"
c.Remove 1
Debug.Print "removed"`

		expect(run(body)).toEqual(["released variable", "terminate one", "removed"])
	})

	it("terminates a replaced Dictionary item, a removed key object and everything on RemoveAll", () => {
		const body = `Dim d As New Dictionary, t As Tracked
Set t = New Tracked: t.Name = "item"
Set d("a") = t
Set t = New Tracked: t.Name = "key"
d.Add t, 1
Set t = Nothing
Debug.Print "held"
d("a") = 2
Debug.Print "replaced"
Set t = New Tracked: t.Name = "x"
Set d("x") = t
Set t = New Tracked: t.Name = "y"
Set d("y") = t
Set t = Nothing
d.RemoveAll
Debug.Print "cleared"`

		const printed = run(body)

		expect(printed.slice(0, 3)).toEqual(["held", "terminate item", "replaced"])
		expect(printed.slice(3, -1).sort()).toEqual(["terminate key", "terminate x", "terminate y"])
		expect(printed[printed.length - 1]).toBe("cleared")
	})

	it("keeps the key objects of a For Each snapshot alive until the loop ends", () => {
		const body = `Dim d As New Dictionary, t As Tracked, k
Set t = New Tracked: t.Name = "a"
d.Add t, 1
Set t = New Tracked: t.Name = "b"
d.Add t, 2
Set t = Nothing
For Each k In d
    Debug.Print "visit " & k.Name
    d.RemoveAll
Next
Debug.Print "after loop"
k = Empty
Debug.Print "cleared"`

		expect(run(body)).toEqual(["visit a", "visit b", "terminate a", "after loop", "terminate b", "cleared"])
	})

	it("releases the snapshot of a loop left by Exit For, Exit Sub or an error", () => {
		const source = `Sub Main()
    Dim d As New Dictionary, t As Tracked
    Set t = New Tracked: t.Name = "a"
    d.Add t, 1
    Set t = Nothing
    Walk d
    Debug.Print "walked"
    Leave d
    Debug.Print "left"
    Fail d
    Debug.Print "failed"
    d.RemoveAll
    Debug.Print "cleared"
End Sub
Sub Walk(d As Dictionary)
    Dim k
    For Each k In d
        Exit For
    Next
    k = Empty
End Sub
Sub Leave(d As Dictionary)
    Dim k
    For Each k In d
        k = Empty
        Exit Sub
    Next
End Sub
Sub Fail(d As Dictionary)
    Dim k
    On Error GoTo Handler
    For Each k In d
        k = Empty
        Err.Raise 5
    Next
Handler:
End Sub`

		const printed = output([{ name: "Module1", source }, TRACKED], options())
			.split("\n")
			.slice(0, -1)

		expect(printed).toEqual(["walked", "left", "failed", "terminate a", "cleared"])
	})

	it("terminates an instance a CallByName call returns and nothing keeps", () => {
		const factory: VmModule = {
			name: "Factory",
			kind: "class",
			source: 'Public Function Make() As Tracked\n    Set Make = New Tracked\n    Make.Name = "made"\nEnd Function'
		}
		const body = `Dim f As New Factory
CallByName f, "Make", 1
Debug.Print "after"`

		expect(lines(body, [TRACKED, factory])).toEqual(["terminate made", "after"])
	})

	it("never runs Class_Terminate of contained instances after a termination", () => {
		const body = `Dim c As New Collection, t As Tracked
Set t = New Tracked: t.Name = "held"
c.Add t
Set t = Nothing
Stop`
		const result = runProc(makeVm([{ name: "Module1", source: main(body) }, TRACKED], options()))

		expect(result.termination).toBe("stopStatement")
		expect(result.output).toBe("")
	})
})

describe("macro objects: limits", () => {
	it("charges entries to the heap ledger, so filling a container ends in an out-of-memory termination", () => {
		for (const fill of ["c.Add i", "d.Add i, i"]) {
			const body = `Dim c As New Collection, d As New Dictionary, i As Long
On Error Resume Next
Do
    ${fill}
    i = i + 1
Loop`
			const result = runProc(makeVm(main(body), { ...options(), limits: { ledgerBytes: 1_000_000 } }))

			expect(result.termination).toBe("memory")
			// 128 B per entry: well under 8k entries fit in 1 MB.
			expect(result.output).toBe("")
		}
	})

	it("counts a collection only a For Each loop holds in the ledger's recount", () => {
		const source = `Function Big() As Collection
    Dim c As New Collection, i As Long
    For i = 1 To 6000
        c.Add i
    Next
    Set Big = c
End Function
Sub Rec(n As Long)
    Dim v
    If n = 0 Then Exit Sub
    For Each v In Big()
        Rec n - 1
        Exit For
    Next
End Sub
Sub Main()
    Rec 60
End Sub`
		const result = runProc(makeVm(source, { ...options(), limits: { ledgerBytes: 1_000_000 } }))

		expect(result.termination).toBe("memory")
	})

	it("counts the key snapshot of a Dictionary For Each in the ledger's recount", () => {
		const source = `Public d As Dictionary
Sub Rec(n As Long)
    Dim k
    If n = 0 Then Exit Sub
    For Each k In d
        Rec n - 1
        Exit For
    Next
End Sub
Sub Main()
    Dim i As Long
    Set d = New Dictionary
    For i = 1 To 5000
        d.Add i, Empty
    Next
    Rec 200
End Sub`
		const result = runProc(makeVm(source, { ...options(), limits: { ledgerBytes: 1_000_000 } }))

		expect(result.termination).toBe("memory")
	})

	it("counts what containers hold in the ledger's recount", () => {
		const source = `Public c As Collection, d As Dictionary
Sub Main()
    Dim i As Long
    Set c = New Collection
    Set d = New Dictionary
    For i = 1 To 100
        c.Add String(1000, "x")
        d.Add String(1000, ChrW(65 + i Mod 26)) & i, String(1000, "y")
    Next
End Sub`
		const vm = makeVm(source, options())

		expect(runProc(vm).outcome).toBe("done")

		// The project state outlives the run; a recount finds the strings through the containers it holds.
		vm.ledger.collect()
		expect(vm.ledger.used).toBeGreaterThan(300 * 2000)
	})
})
