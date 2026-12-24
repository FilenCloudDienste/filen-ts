import { describe, expect, it } from "vitest"
import { excelHarness, FakeSheetHost } from "./fixtures/fakeSheetHost"

// Built-ins that take objects and still read some of their arguments as values (IIf, Choose, Switch), against cells.

const CLASS1 = { name: "Class1", kind: "class" as const, source: "Public Value As Long" }

function lines(body: string): string[] {
	const setup = 'Range("A1") = 2\nRange("A2") = True\nRange("A3") = False\n'
	const h = excelHarness([{ name: "Module1", source: `Sub Main()\n${setup}${body}\nEnd Sub` }, CLASS1], new FakeSheetHost())
	const { result, lines: out } = h.run()

	if (result.outcome !== "done") {
		throw new Error(`${result.outcome}: ${result.error?.number} ${result.error?.description} ${result.terminationMessage ?? ""}`)
	}

	return out
}

function errorOf(statement: string): number {
	return Number(lines(`On Error Resume Next\n${statement}\nDebug.Print Err.Number`)[0])
}

describe("macro built-ins: cells as conditions and indexes", () => {
	it("reads the cell for Choose's index and for IIf's and Switch's conditions", () => {
		expect(
			lines(
				[
					'Debug.Print Choose(Range("A1"), "a", "b"); Choose(Cells(1, 1), "a", "b")',
					'Debug.Print IIf(Range("A2"), "y", "n"); IIf(Cells(3, 1), "y", "n")',
					'Debug.Print Switch(Range("A3"), "first", Range("A2"), "second")'
				].join("\n")
			)
		).toEqual(["bb", "yn", "second"])
	})

	it("reads the cell a For Each variable holds and leaves the variable alone", () => {
		expect(
			lines(
				[
					"Dim c",
					'For Each c In Range("A2:A3")',
					'Debug.Print IIf(c, "y", "n"); Switch(c, "y", True, "n"); TypeName(c)',
					"Next",
					'For Each c In Range("A1:A1")',
					'Debug.Print Choose(c, "a", "b")',
					"Next"
				].join("\n")
			)
		).toEqual(["yyRange", "nnRange", "b"])
	})

	it("finds IIf's condition by its name", () => {
		expect(
			lines(
				[
					'Debug.Print IIf(expression:=Range("A2"), truepart:="y", falsepart:="n")',
					'Debug.Print TypeName(IIf(truepart:=Range("A1"), falsepart:=1, expression:=Range("A2")))'
				].join("\n")
			)
		).toEqual(["y", "Range"])
	})

	it("keeps the objects among the values to choose from", () => {
		expect(
			lines(
				[
					"Dim o As Object",
					"Set o = IIf(True, New Class1, Nothing)",
					"Debug.Print TypeName(o)",
					'Set o = IIf(Range("A3"), Range("A1"), Range("B7"))',
					"Debug.Print o.Address",
					'Set o = Choose(Range("A1"), Range("A1"), Range("B8"))',
					"Debug.Print o.Address",
					'Set o = Switch(Range("A3"), Range("A1"), Range("A2"), Range("B9"))',
					"Debug.Print o.Address"
				].join("\n")
			)
		).toEqual(["Class1", "$B$7", "$B$8", "$B$9"])
	})

	it("refuses a condition or index that is no single value", () => {
		expect(errorOf('x = IIf(Range("A1:B2"), 1, 2)')).toBe(13)
		expect(errorOf('x = Choose(Range("A1:B2"), 1, 2)')).toBe(13)
		expect(errorOf('x = Switch(Range("A1:B2"), 1)')).toBe(13)
		expect(errorOf("x = IIf(Nothing, 1, 2)")).toBe(13)
	})
})
