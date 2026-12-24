import { describe, expect, it } from "vitest"
import type { MacroConstValue } from "../../core/macros/lang/bytecode"
import {
	binaryOp,
	compareStrings,
	compareValues,
	compileLike,
	convertTo,
	dateText,
	likeMatch,
	likeSteps,
	MACRO_SCALAR_BINARY,
	MACRO_SCALAR_TEXT,
	MacroScalarError,
	numberText,
	parseNumericText,
	roundHalfEven,
	textDate
} from "../../core/macros/lang/coerce"

// Property tests of the scalar rules over a seeded generator, so every run checks the
// same few thousand cases and a failure reproduces.

function generator(seed: number): () => number {
	let state = seed >>> 0

	return () => {
		state = (state + 0x6d2b79f5) >>> 0

		let t = state

		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)

		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

function errorNumber(fn: () => unknown): number | undefined {
	try {
		fn()
	} catch (error) {
		if (error instanceof MacroScalarError) {
			return error.number
		}

		throw error
	}

	return undefined
}

const num = (value: number, numberType: "integer" | "long" | "double" | "single" | "currency" = "double"): MacroConstValue => ({
	type: "number",
	value,
	numberType
})
const str = (value: string): MacroConstValue => ({ type: "string", value })

describe("Null in the logical operators", () => {
	const NULL: MacroConstValue = { type: "null" }

	it("leaves non-numeric text beside Null Null and converts every other operand", () => {
		for (const op of ["and", "or", "xor", "eqv", "imp"]) {
			expect(binaryOp(op, str("abc"), NULL, MACRO_SCALAR_BINARY), op).toEqual(NULL)
			expect(binaryOp(op, NULL, str("abc"), MACRO_SCALAR_BINARY), op).toEqual(NULL)
		}

		expect(binaryOp("and", str("0"), NULL, MACRO_SCALAR_BINARY)).toEqual(num(0, "long"))
		expect(binaryOp("or", NULL, num(2.6), MACRO_SCALAR_BINARY)).toEqual(num(3, "long"))
	})
})

describe("banker's rounding", () => {
	it("rounds to the nearest integer and halves to the even neighbour", () => {
		const random = generator(1)

		for (let i = 0; i < 5000; i++) {
			// Exact halves half of the time, arbitrary doubles otherwise.
			const x = i % 2 === 0 ? (Math.floor(random() * 2000) - 1000) / 2 : (random() - 0.5) * 1e6
			const r = roundHalfEven(x)

			expect(Number.isInteger(r)).toBe(true)
			expect(Math.abs(x - r)).toBeLessThanOrEqual(0.5)

			if (Math.abs(x - r) === 0.5) {
				expect(Math.abs(r % 2)).toBe(0)
			}

			expect(roundHalfEven(-x) + r + 0).toBe(0)
		}

		expect([0.5, 1.5, 2.5, 3.5, -0.5, -1.5, -2.5].map(x => roundHalfEven(x) + 0)).toEqual([0, 2, 2, 4, 0, -2, -2])
	})

	it("drives CInt, CLng, CByte and CCur conversions with their ranges", () => {
		const random = generator(2)
		const ranges = [
			["byte", 0, 255],
			["integer", -32_768, 32_767],
			["long", -2_147_483_648, 2_147_483_647]
		] as const

		for (const [type, low, high] of ranges) {
			for (let i = 0; i < 2000; i++) {
				const x = (random() - 0.5) * (high - low) * 2.2
				const rounded = roundHalfEven(x)
				const number = errorNumber(() => convertTo(num(x), type, MACRO_SCALAR_BINARY))

				if (rounded < low || rounded > high) {
					expect(number).toBe(6)
				} else {
					expect(convertTo(num(x), type, MACRO_SCALAR_BINARY)).toEqual({ type: "number", value: rounded, numberType: type })
				}
			}
		}

		expect(convertTo(num(12.345_67), "currency", MACRO_SCALAR_BINARY)).toEqual(num(12.3457, "currency"))
		expect(convertTo(num(-0.000_04), "currency", MACRO_SCALAR_BINARY)).toMatchObject({ value: 0, numberType: "currency" })
	})

	it("rounds the operands of \\ and Mod half to even first", () => {
		const random = generator(3)

		for (let i = 0; i < 2000; i++) {
			const a = Math.floor(random() * 200 - 100) / 2
			const b = Math.floor(random() * 40 - 20) / 2
			const x = roundHalfEven(a)
			const y = roundHalfEven(b)

			if (y === 0) {
				expect(errorNumber(() => binaryOp("\\", num(a), num(b), MACRO_SCALAR_BINARY))).toBe(11)
				continue
			}

			const quotient = binaryOp("\\", num(a), num(b), MACRO_SCALAR_BINARY)
			const remainder = binaryOp("mod", num(a), num(b), MACRO_SCALAR_BINARY)

			expect(quotient).toMatchObject({ value: Math.trunc(x / y) + 0 })
			expect(remainder).toMatchObject({ value: (x % y) + 0 })

			// Whole Integer and Long operands take the allocation-free path: the same results and result type.
			expect(binaryOp("\\", num(x, "integer"), num(y, "long"), MACRO_SCALAR_BINARY)).toEqual(num(Math.trunc(x / y) + 0, "long"))
			expect(binaryOp("mod", num(x, "integer"), num(y, "integer"), MACRO_SCALAR_BINARY)).toEqual(num((x % y) + 0, "integer"))
			expect(binaryOp("<", num(x, "integer"), num(y, "double"), MACRO_SCALAR_BINARY)).toEqual({ type: "boolean", value: x < y })
		}
	})
})

describe("coercion", () => {
	it("widens Integer arithmetic and overflows exactly outside the result type", () => {
		const random = generator(4)

		for (let i = 0; i < 3000; i++) {
			const a = Math.floor(random() * 65_536) - 32_768
			const b = Math.floor(random() * 65_536) - 32_768
			const sum = a + b
			const number = errorNumber(() => binaryOp("+", num(a, "integer"), num(b, "integer"), MACRO_SCALAR_BINARY))

			if (sum < -32_768 || sum > 32_767) {
				expect(number).toBe(6)
			} else {
				expect(binaryOp("+", num(a, "integer"), num(b, "integer"), MACRO_SCALAR_BINARY)).toEqual(num(sum, "integer"))
			}

			expect(binaryOp("+", num(a, "integer"), num(b, "long"), MACRO_SCALAR_BINARY)).toEqual(num(sum, "long"))
		}
	})

	it("reads back every Double it writes as text", () => {
		const random = generator(5)

		for (let i = 0; i < 3000; i++) {
			const x = (random() - 0.5) * 10 ** Math.floor(random() * 40 - 20)
			const text = numberText(x, "double")
			const back = parseNumericText(text)

			expect(back).toBeDefined()
			expect(Math.abs((back ?? 0) - x)).toBeLessThanOrEqual(Math.abs(x) * 1e-14)
		}

		expect(numberText(1e15, "double")).toBe("1E+15")
		expect(numberText(0.0001, "double")).toBe("0.0001")
		expect(numberText(0.00001, "double")).toBe("1E-05")
		expect(numberText(1 / 3, "single")).toBe("0.3333333")
	})

	it('orders values antisymmetrically, with Empty as "" against text and numbers before text', () => {
		const random = generator(6)
		const pick = (): MacroConstValue => {
			const r = random()

			if (r < 0.2) return { type: "empty" }
			if (r < 0.5) return num(Math.floor(random() * 20) - 10)
			if (r < 0.6) return str(String(Math.floor(random() * 20) - 10))
			if (r < 0.7) return { type: "boolean", value: random() < 0.5 }

			return str(["", "a", "B", "ab", "Ab", "b", "zz"][Math.floor(random() * 7)] ?? "")
		}

		for (let i = 0; i < 5000; i++) {
			const a = pick()
			const b = pick()

			for (const context of [MACRO_SCALAR_BINARY, MACRO_SCALAR_TEXT]) {
				expect(Math.sign(compareValues(a, b, context)) + 0).toBe(-Math.sign(compareValues(b, a, context)) + 0)
			}
		}

		expect(compareValues({ type: "empty" }, str(""), MACRO_SCALAR_BINARY)).toBe(0)
		expect(compareValues(num(5), str("abc"), MACRO_SCALAR_BINARY)).toBe(-1)
		expect(compareValues(num(5), str(" 5 "), MACRO_SCALAR_BINARY)).toBe(0)
		expect(binaryOp("=", { type: "empty" }, str(""), MACRO_SCALAR_BINARY)).toEqual({ type: "boolean", value: true })
	})

	it("compares a Boolean or a Date with non-numeric text by its text form", () => {
		const yes: MacroConstValue = { type: "boolean", value: true }
		const day: MacroConstValue = { type: "date", value: 43_832 }

		expect(compareValues(yes, str("True"), MACRO_SCALAR_BINARY)).toBe(0)
		expect(compareValues(yes, str("TRUE"), MACRO_SCALAR_BINARY)).toBe(1)
		expect(compareValues(yes, str("TRUE"), MACRO_SCALAR_TEXT)).toBe(0)
		expect(compareValues(str("False"), yes, MACRO_SCALAR_BINARY)).toBe(-1)
		expect(compareValues(yes, str("-1"), MACRO_SCALAR_BINARY)).toBe(0)
		expect(compareValues(day, str("1/2/2020"), MACRO_SCALAR_BINARY)).toBe(0)
		expect(compareValues(day, str("1/1/2020"), MACRO_SCALAR_BINARY)).toBe(1)
		expect(compareValues(str("1/3/2020"), day, MACRO_SCALAR_BINARY)).toBe(1)
		expect(compareValues(day, str("43832"), MACRO_SCALAR_BINARY)).toBe(0)
	})

	it("compares text case-insensitively under Option Compare Text without changing binary order", () => {
		const random = generator(7)
		const word = (): string => Array.from({ length: Math.floor(random() * 6) }, () => "aAbBzZ09_"[Math.floor(random() * 9)]).join("")

		for (let i = 0; i < 5000; i++) {
			const a = word()
			const b = word()
			const expected = a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0

			expect(compareStrings(a, b, true)).toBe(expected)
			expect(compareStrings(a, b, false)).toBe(a < b ? -1 : a > b ? 1 : 0)
		}

		expect(compareStrings("ÄBC", "äbc", true)).toBe(0)

		// Every code unit folds as its one-unit lower case (the table built on first use), the rest to itself.
		for (let code = 0x80; code < 0x10000; code += 7) {
			const unit = String.fromCharCode(code)
			const lower = unit.toLowerCase()
			const folded = lower.length === 1 ? lower : unit

			expect(compareStrings(unit, folded, true)).toBe(0)
		}

		expect(compareStrings("\u0130", "i", true)).not.toBe(0)
		expect(binaryOp("=", str("ABC"), str("abc"), MACRO_SCALAR_TEXT)).toEqual({ type: "boolean", value: true })
	})
})

// A plain backtracking matcher of the same Like syntax, the reference for small inputs.
function referenceLike(text: string, pattern: string, ti = 0, pi = 0): boolean {
	if (pi === pattern.length) {
		return ti === text.length
	}

	const p = pattern[pi]

	if (p === "*") {
		for (let k = ti; k <= text.length; k++) {
			if (referenceLike(text, pattern, k, pi + 1)) {
				return true
			}
		}

		return false
	}

	if (ti === text.length) {
		return false
	}

	const c = text[ti] ?? ""

	if (p === "[") {
		const close = pattern.indexOf("]", pi + 1)
		const negate = pattern[pi + 1] === "!"
		const body = pattern.slice(pi + (negate ? 2 : 1), close)

		return body.includes(c) !== negate && referenceLike(text, pattern, ti + 1, close + 1)
	}

	const ok = p === "?" || (p === "#" ? c >= "0" && c <= "9" : p === c)

	return ok && referenceLike(text, pattern, ti + 1, pi + 1)
}

describe("Like", () => {
	it("agrees with a backtracking reference on random patterns", () => {
		const random = generator(8)
		const atoms = ["a", "b", "1", "?", "#", "*", "[ab]", "[!a]", "[1b]"]

		for (let i = 0; i < 4000; i++) {
			const pattern = Array.from({ length: Math.floor(random() * 6) }, () => atoms[Math.floor(random() * atoms.length)]).join("")
			const text = Array.from({ length: Math.floor(random() * 7) }, () => "ab1"[Math.floor(random() * 3)]).join("")

			expect(likeMatch(text, compileLike(pattern, false))).toBe(referenceLike(text, pattern))
		}
	})

	it("matches ranges, case under Option Compare Text, and refuses malformed lists with error 93", () => {
		expect(likeMatch("m", compileLike("[a-z]", false))).toBe(true)
		expect(likeMatch("M", compileLike("[a-z]", false))).toBe(false)
		expect(likeMatch("M", compileLike("[a-z]", true))).toBe(true)
		expect(likeMatch("-", compileLike("[a-]", false))).toBe(true)
		expect(likeMatch("[", compileLike("[[]", false))).toBe(true)
		expect(likeMatch("ABC", compileLike("a*c", true))).toBe(true)
		expect(errorNumber(() => compileLike("[abc", false))).toBe(93)
		expect(errorNumber(() => compileLike("[z-a]", false))).toBe(93)
	})

	it("stays linear on pathological patterns and states its step cost up front", () => {
		const text = "a".repeat(20_000)
		const pattern = compileLike(`${"*a".repeat(30)}b`, false)
		const started = performance.now()

		expect(likeMatch(text, pattern)).toBe(false)
		expect(performance.now() - started).toBeLessThan(2000)
		expect(likeSteps(text.length, pattern)).toBe((text.length + 1) * (pattern.length + 1))
	})

	it("states the cost of a set as its range count, since each text character scans them all", () => {
		const set = compileLike(`*[${"a".repeat(1000)}]x[!b-c]`, false)

		expect(set.length).toBe(4)
		expect(set.weight).toBe(1 + 1000 + 1 + 1)
		expect(likeSteps(99, set)).toBe(100 * 1004)
		expect(likeSteps(99, compileLike("*[]", false))).toBe(100 * 3)
		expect(likeMatch("ÄX", compileLike("[à-ä]x", true))).toBe(true)
	})
})

describe("dates as text", () => {
	it("writes VBA's en-US forms and reads them back", () => {
		expect(dateText(0)).toBe("12:00:00 AM")
		expect(dateText(1)).toBe("12/31/1899")
		expect(dateText(43_832)).toBe("1/2/2020")
		expect(dateText(43_832.5)).toBe("1/2/2020 12:00:00 PM")
		expect(dateText(0.75)).toBe("6:00:00 PM")
		expect(textDate("1/2/2020")).toBe(43_832)
		expect(textDate("2020-01-02 13:30")).toBeCloseTo(43_832 + 13.5 / 24, 9)
		expect(textDate("6:00 PM")).toBeCloseTo(0.75, 9)
		expect(textDate("1/2/99")).toBe(textDate("1/2/1999"))

		const random = generator(9)

		for (let i = 0; i < 3000; i++) {
			const serial = Math.floor(random() * 2_900_000 - 600_000) + (random() < 0.5 ? 0 : Math.floor(random() * 86_400) / 86_400)

			if (serial === 0 || Math.trunc(serial) === 0) {
				continue
			}

			expect(textDate(dateText(serial))).toBeCloseTo(serial, 6)
		}
	})

	it("refuses what is not a date with a type mismatch", () => {
		for (const text of ["", "abc", "13/1/2020", "2/30/2020", "1/2", "1/2/2020 25:00", "1/2/2020 x", "9".repeat(100)]) {
			expect(errorNumber(() => textDate(text))).toBe(13)
		}
	})
})
