import { describe, expect, it } from "vitest"
import { errorOf, first, printed } from "./builtinsHarness"

function check(cases: readonly (readonly [string, string])[]): void {
	for (const [expression, expected] of cases) {
		expect(first(expression).trim(), expression).toBe(expected)
	}
}

describe("macro built-ins: math", () => {
	it("keeps the argument's type where VBA does", () => {
		check([
			["Abs(-3)", "3"],
			["TypeName(Abs(-3))", "Integer"],
			["TypeName(Abs(-3.5))", "Double"],
			["TypeName(Abs(CCur(-1)))", "Currency"],
			['Abs("-2.5")', "2.5"],
			["Abs(Null)", "Null"],
			["Sgn(-2.5)", "-1"],
			["Sgn(0)", "0"],
			["TypeName(Sgn(5&))", "Integer"],
			["Int(-2.5)", "-3"],
			["Fix(-2.5)", "-2"],
			["TypeName(Int(2.5!))", "Single"],
			["Int(#1/1/2020 3:00:00 PM#)", "1/1/2020"],
			["TypeName(Fix(#1/1/2020 3:00:00 PM#))", "Date"],
			["Int(True)", "-1"]
		])
		expect(errorOf("x = Abs(CInt(-32767) - 1)")).toBe(6)
	})

	it("rounds half to even, at a decimal place as written", () => {
		check([
			["Round(2.5)", "2"],
			["Round(3.5)", "4"],
			["Round(-2.5)", "-2"],
			["Round(2.675, 2)", "2.68"],
			["Round(2.665, 2)", "2.66"],
			["Round(1234.5678, 30)", "1234.5678"],
			["TypeName(Round(2.5!))", "Single"],
			["Round(Null)", "Null"]
		])
		expect(errorOf("x = Round(1, -1)")).toBe(5)
	})

	it("computes the transcendental functions, refusing their invalid arguments", () => {
		check([
			["Sqr(16)", "4"],
			["Log(Exp(1))", "1"],
			["Atn(1) * 4", "3.14159265358979"],
			["Sin(0)", "0"],
			["Cos(0)", "1"],
			["Round(Tan(1), 6)", "1.557408"],
			["Exp(Null)", "Null"]
		])
		expect(errorOf("x = Sqr(-1)")).toBe(5)
		expect(errorOf("x = Log(0)")).toBe(5)
		expect(errorOf("x = Exp(1000)")).toBe(6)
		expect(errorOf('x = Sqr("a")')).toBe(13)
	})

	it("repeats VBA's Rnd sequence, seeds and Randomize", () => {
		expect(
			printed("Debug.Print CLng(Rnd * 10000000)\nDebug.Print CLng(Rnd() * 10000000)\nDebug.Print CLng(Rnd(0) * 10000000)")
		).toEqual([" 7055475 ", " 5334240 ", " 5334240 "])
		expect(first("CLng(Rnd(-1) * 1000000)").trim()).toBe("224007")
		expect(first("TypeName(Rnd)")).toBe("Single")

		const seeded = printed(
			"x = Rnd(-1)\nRandomize 42\nDebug.Print Rnd\nx = Rnd(-1)\nRandomize 42\nDebug.Print Rnd\nx = Rnd(-1)\nRandomize 7\nDebug.Print Rnd"
		)

		expect(seeded[0]).toBe(seeded[1])
		expect(seeded[2]).not.toBe(seeded[0])

		for (const value of printed("Randomize\nFor i = 1 To 100\n    Debug.Print Rnd\nNext")) {
			const n = Number(value)

			expect(n >= 0 && n < 1).toBe(true)
		}
	})
})
