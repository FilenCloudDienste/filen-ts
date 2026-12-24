import { describe, expect, it } from "vitest"
import { output } from "./vmHarness"

// Syntax the parser has special rules for, run to its result.

const main = (body: string): string => `Sub Main()\n${body}\nEnd Sub`

describe("macro parser: accepted syntax runs", () => {
	it("reads and writes Type members named by keywords", () => {
		const source = `Type Rec
    Code As String
    Type As String
    Next As Long
    End As Long
End Type
${main(`Dim r As Rec
r.Type = "x"
With r
    .Next = 2: .End = .Next + 1
End With
Debug.Print r.Type; r.Next; r.End; r.Code = ""`)}`

		expect(output(source)).toBe("x 2  3 True\n")
	})

	it("runs block statements on the line of a single-line If", () => {
		const source = `Sub Main()
    Run True
    Run False
End Sub
Sub Run(a As Boolean)
    Dim i As Long, s As Long
    If a Then For i = 1 To 4: s = s + i: Next i Else s = -1
    Debug.Print s;
    If a Then Do: s = s - 3: Loop While s > 0 Else While s < 2: s = s + 1: Wend
    Debug.Print s;
    If a Then Select Case s: Case 0: s = 7: Case Else: s = 8: End Select
    Debug.Print s
End Sub`

		expect(output(source)).toBe(" 10 -2  8 \n-1  2  2 \n")
	})

	it("resizes an array field of an array element, evaluating the index once", () => {
		const source = `Type Rec
    items() As Long
End Type
Dim calls As Long
Function At(i As Long) As Long
    calls = calls + 1
    At = i
End Function
Sub Main()
    Dim arr(1 To 2) As Rec
    ReDim arr(2).items(3)
    arr(2).items(3) = 7
    ReDim Preserve arr(At(2)).items(5)
    arr(2).items(5) = 9
    Debug.Print arr(2).items(3); arr(2).items(5); calls
End Sub`

		expect(output(source)).toBe(" 7  9  1 \n")
	})

	it("keeps names that start with an underscore apart from continuations", () => {
		const source = `Type Rec
    __proto__ As Long
End Type
Private _total As Long
Sub Main()
    Dim __proto__, r As Rec
    __proto__ = 1 +_
        2
    r.__proto__ = 4
    _Add __proto__, _
        r.__proto__
    Debug.Print __proto__; r.__proto__; _total
End Sub
Private Sub _Add(a, b)
    _total = a + b
End Sub`

		expect(output(source)).toBe(" 3  4  7 \n")
	})

	it("runs a module beside a handler with a parameter named Event", () => {
		const source = `Sub OnClick(Event As Object)
    Debug.Print Event.Source
End Sub
Sub Main()
    Dim Event
    Event = 5
    Debug.Print Event
End Sub`

		expect(output(source)).toBe(" 5 \n")
	})
})
