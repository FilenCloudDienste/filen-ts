import { describe, expect, it } from "vitest"
import { MacroScalarError } from "../../core/macros/lang/coerce"
import { MacroTermination, terminate } from "../../core/macros/lang/errors"
import { compileRegex, type MacroRegexOptions, REGEX_THREAD_SLOT_CAP } from "../../core/macros/lang/regex/compile"
import { parseRegex } from "../../core/macros/lang/regex/parse"
import { MacroRegexMatcher, regexScratchBytes, regexStepsPerPosition } from "../../core/macros/lang/regex/pikevm"
import { MACRO_REGEX_LIMITS, MACRO_RUN_LIMITS } from "../../core/macros/limits"

const PLAIN: MacroRegexOptions = { ignoreCase: false, multiLine: false }

const noCharge = (): void => {}

function matcher(pattern: string, options: Partial<MacroRegexOptions> = {}): MacroRegexMatcher {
	return new MacroRegexMatcher(compileRegex(pattern, { ...PLAIN, ...options }), true, noCharge)
}

// The whole match and each group (undefined for a group that did not take part), or undefined for no match.
function match(pattern: string, text: string, options: Partial<MacroRegexOptions> = {}, from = 0): (string | undefined)[] | undefined {
	const slots = matcher(pattern, options).exec(text, from, noCharge)

	if (slots === undefined) {
		return undefined
	}

	const out: (string | undefined)[] = []

	for (let i = 0; i < slots.length; i += 2) {
		const start = slots[i]!
		const end = slots[i + 1]!

		out.push(start < 0 || end < 0 ? undefined : text.slice(start, end))
	}

	return out
}

function whole(pattern: string, text: string, options: Partial<MacroRegexOptions> = {}): string | undefined {
	return match(pattern, text, options)?.[0]
}

// Every match, as a Global Execute walks them (an empty match advances one position).
function all(
	pattern: string,
	text: string,
	options: Partial<MacroRegexOptions> = {},
	charge: (steps: number) => void = noCharge
): string[] {
	const m = matcher(pattern, options)
	const out: string[] = []
	let from = 0

	while (from <= text.length) {
		const slots = m.exec(text, from, charge)

		if (slots === undefined) {
			break
		}

		out.push(text.slice(slots[0], slots[1]))
		from = slots[1] === slots[0] ? slots[1]! + 1 : slots[1]!
	}

	return out
}

function regexError(pattern: string, options: Partial<MacroRegexOptions> = {}): MacroScalarError {
	try {
		compileRegex(pattern, { ...PLAIN, ...options })
	} catch (error) {
		if (error instanceof MacroScalarError) {
			return error
		}

		throw error
	}

	throw new Error(`expected a RegExp error for ${pattern}`)
}

describe("regex subset", () => {
	it("matches literals and leftmost", () => {
		expect(whole("abc", "xxabcxx")).toBe("abc")
		expect(whole("abc", "ab")).toBeUndefined()
		expect(whole("", "abc")).toBe("")
		expect(matcher("b").exec("abcb", 2, noCharge)?.[0]).toBe(3)
	})

	it("decodes escapes", () => {
		expect(whole("\\t\\n\\r\\f\\v", "\t\n\r\f\v")).toBe("\t\n\r\f\v")
		expect(whole("\\x41\\u0042", "AB")).toBe("AB")
		expect(whole("\\cJ", "\n")).toBe("\n")
		expect(whole("\\0", "a\0")).toBe("\0")
		expect(whole("\\012", "\n")).toBe("\n")
		expect(whole("\\.\\*\\(\\)\\[\\{\\\\", ".*()[{\\")).toBe(".*()[{\\")
		// Incomplete hex escapes are the letter itself, as in JScript.
		expect(whole("\\xg", "xg")).toBe("xg")
		expect(whole("\\u12", "u12")).toBe("u12")
	})

	it("matches dot and classes", () => {
		expect(whole("a.c", "abc")).toBe("abc")
		expect(whole("a.c", "a\nc")).toBeUndefined()
		expect(whole("a.c", "a\rc")).toBe("a\rc")
		expect(whole("[a-c]+", "xxbcaxx")).toBe("bca")
		expect(whole("[^a-c]+", "abxyzc")).toBe("xyz")
		expect(whole("[-a]+", "-a-b")).toBe("-a-")
		expect(whole("[a-]+", "a--b")).toBe("a--")
		expect(whole("[\\d-z]+", "1-z!")).toBe("1-z")
		expect(whole("[\\]]", "]")).toBe("]")
		expect(whole("[\\b]", "\b")).toBe("\b")
		expect(whole("[]", "abc")).toBeUndefined()
		expect(whole("[^]", "\n")).toBe("\n")
		expect(whole("]}", "]}")).toBe("]}")
	})

	it("matches class escapes", () => {
		expect(whole("\\d+", "ab123c")).toBe("123")
		expect(whole("\\D+", "12ab3")).toBe("ab")
		expect(whole("\\w+", "  foo_1 ")).toBe("foo_1")
		expect(whole("\\W+", "ab, cd")).toBe(", ")
		expect(whole("\\s+", "a \t\r\n\f\vb")).toBe(" \t\r\n\f\v")
		expect(whole("\\S+", "  ab  ")).toBe("ab")
		expect(whole("[\\s\\d]+", "a1 2b")).toBe("1 2")
		expect(whole("[\\D]+", "1ab2")).toBe("ab")
	})

	it("honours anchors and MultiLine", () => {
		expect(whole("^b", "ab")).toBeUndefined()
		expect(whole("^a", "ab")).toBe("a")
		expect(whole("a$", "ab\na")).toBe("a")
		expect(match("a$", "a\nb")).toBeUndefined()
		expect(all("^\\w", "ab\ncd\r\nef")).toEqual(["a"])
		expect(all("^\\w", "ab\ncd\r\nef", { multiLine: true })).toEqual(["a", "c", "e"])
		expect(all("\\w$", "ab\ncd\r\nef", { multiLine: true })).toEqual(["b", "d", "f"])
	})

	it("honours word boundaries", () => {
		expect(all("\\bcat\\b", "cat concat cat_ cat.")).toEqual(["cat", "cat"])
		expect(all("\\Bat\\B", "cat bath at")).toEqual(["at"])
		expect(whole("\\b", "")).toBeUndefined()
		expect(whole("\\B", "")).toBe("")
	})

	it("captures groups and leaves non-capturing groups out", () => {
		expect(match("(\\d+)-(\\d+)", "tel 12-345")).toEqual(["12-345", "12", "345"])
		expect(match("(?:a)(b)", "ab")).toEqual(["ab", "b"])
		expect(match("(a)|(b)", "b")).toEqual(["b", undefined, "b"])
		// A repeated group keeps its last iteration.
		expect(match("(a|b)+", "abab")).toEqual(["abab", "b"])
		expect(match("(a*)*", "b")).toEqual(["", undefined])
		expect(match("((a)(b))", "ab")).toEqual(["ab", "ab", "a", "b"])
		expect(parseRegex("(a)(?:b)((c))").groups).toBe(3)
	})

	it("prefers earlier alternatives and greedy or lazy repeats like VBScript", () => {
		expect(whole("a|ab", "ab")).toBe("a")
		expect(whole("ab|a", "ab")).toBe("ab")
		expect(whole("a+", "aaa")).toBe("aaa")
		expect(whole("a+?", "aaa")).toBe("a")
		expect(whole("a*?b", "aaab")).toBe("aaab")
		expect(whole("<.+>", "<a><b>")).toBe("<a><b>")
		expect(whole("<.+?>", "<a><b>")).toBe("<a>")
		expect(whole("a??", "a")).toBe("")
		expect(whole("a?", "a")).toBe("a")
	})

	it("expands counted repetitions", () => {
		expect(whole("a{2}", "aaaa")).toBe("aa")
		expect(whole("a{2,}", "aaaa")).toBe("aaaa")
		expect(whole("a{2,3}", "aaaa")).toBe("aaa")
		expect(whole("a{2,3}?", "aaaa")).toBe("aa")
		expect(whole("a{0}", "a")).toBe("")
		expect(whole("a{3}", "aa")).toBeUndefined()
		expect(match("(ab){2}", "ababab")).toEqual(["abab", "ab"])
		// A brace that does not form a quantifier is a literal, as in JScript.
		expect(whole("a{", "a{")).toBe("a{")
		expect(whole("a{x}", "a{x}")).toBe("a{x}")
		expect(whole("a{1,x}", "a{1,x}")).toBe("a{1,x}")
	})

	it("folds case under IgnoreCase", () => {
		expect(whole("abc", "xABCx", { ignoreCase: true })).toBe("ABC")
		expect(whole("[a-c]+", "xBcAx", { ignoreCase: true })).toBe("BcA")
		expect(whole("[^a-c]+", "BcAxy", { ignoreCase: true })).toBe("xy")
		expect(whole("ÄÖ", "äö", { ignoreCase: true })).toBe("äö")
		expect(whole("abc", "ABC")).toBeUndefined()
		// No mapping into ASCII from outside it (the Kelvin sign is not "k").
		expect(whole("k", "K", { ignoreCase: true })).toBeUndefined()
		expect(whole("[k]", "K", { ignoreCase: true })).toBeUndefined()
	})

	it("folds classes exactly as single characters, as ECMAScript's /i does", () => {
		// Final sigma, micro sign and long s fold through their upper case, not their lower case.
		for (const [pattern, text] of [
			["ς", "σ"],
			["[ς]", "σ"],
			["[σ]", "ς"],
			["[µ]", "μ"],
			["[μ]", "µ"],
			["[µ]", "Μ"],
			["[ΰ-ω]+", "Σςµ"],
			["[^ς]", "σ"]
		] as const) {
			const expected = new RegExp(pattern, "i").exec(text)?.[0]

			expect(whole(pattern, text, { ignoreCase: true }), `${pattern} on ${text}`).toBe(expected)
		}

		// Every BMP unit against single-member and range classes, compared with the JS engine.
		const probes = ["[ς]", "[µ]", "[a-z]", "[À-ÿ]", "[Ѐ-ӿ]", "[^σ]", "[\\w]"]

		for (const pattern of probes) {
			const ours = matcher(pattern, { ignoreCase: true })
			const theirs = new RegExp(pattern, "i")

			for (let code = 0; code < 0x10000; code++) {
				const unit = String.fromCharCode(code)

				if ((ours.exec(unit, 0, noCharge) !== undefined) !== theirs.test(unit)) {
					expect.fail(`${pattern} disagrees with /i on U+${code.toString(16)}`)
				}
			}
		}
	})

	it("matches escape-attempt names as plain text", () => {
		for (const name of ["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
			expect(whole(name, `x ${name} y`)).toBe(name)
			expect(whole(name, "x y")).toBeUndefined()
		}
	})

	it("walks global matches including empty ones", () => {
		expect(all("\\d+", "a1b22c333")).toEqual(["1", "22", "333"])
		expect(all("x*", "ab")).toEqual(["", "", ""])
	})

	it("works in Test mode", () => {
		const m = matcher("(a|b)c")

		expect(m.test("xxbc", 0, noCharge)).toBe(true)
		expect(m.test("xxbd", 0, noCharge)).toBe(false)
		expect(m.test("bc", 1, noCharge)).toBe(false)
	})

	it("tracks only the whole match when groups are not wanted", () => {
		const program = compileRegex("(a)(b)", PLAIN)
		const m = new MacroRegexMatcher(program, false, noCharge)

		expect(Array.from(m.exec("ab", 0, noCharge) ?? [])).toEqual([0, 2])
		expect(m.stepsPerPosition).toBeLessThan(new MacroRegexMatcher(program, true, noCharge).stepsPerPosition)
	})

	it("returns its own result vector, never a fresh copy per match", () => {
		const m = matcher("(a)")
		const first = m.exec("xa", 0, noCharge)
		const second = m.exec("ax", 0, noCharge)

		expect(first).toBe(second)
		expect(Array.from(second ?? [])).toEqual([0, 1, 0, 1])
	})
})

describe("regex refusals and syntax errors", () => {
	it("refuses backreferences and lookahead with 5017 naming the feature", () => {
		for (const pattern of ["(a)\\1", "\\9", "(?=a)", "(?!a)", "a(?=b)c"]) {
			const error = regexError(pattern)

			expect(error.number).toBe(5017)
			expect(error.message).toMatch(/backreferences|lookahead/)
		}

		expect(regexError("(?<=a)").number).toBe(5017)
		expect(regexError("(?<name>a)").number).toBe(5017)
		expect(regexError("(?x)").number).toBe(5017)
	})

	it("raises VBScript's syntax error numbers", () => {
		expect(regexError("*a").number).toBe(5018)
		expect(regexError("a**").number).toBe(5018)
		expect(regexError("a{2}{3}").number).toBe(5018)
		expect(regexError("{2}").number).toBe(5018)
		expect(regexError("(|+)").number).toBe(5018)
		expect(regexError("[abc").number).toBe(5019)
		expect(regexError("[a\\").number).toBe(5019)
		expect(regexError("(abc").number).toBe(5020)
		expect(regexError("((a)").number).toBe(5020)
		expect(regexError("a)").number).toBe(5017)
		expect(regexError("a\\").number).toBe(5017)
		expect(regexError("[z-a]").number).toBe(5017)
		expect(regexError("a{3,2}").number).toBe(5017)
		// An assertion has nothing to repeat.
		for (const pattern of ["^*", "$+", "\\b+", "\\B?", "a^{2}", "\\b*?"]) {
			expect(regexError(pattern).number, pattern).toBe(5018)
		}

		// A group around one is still a repeatable atom, and a brace that is no quantifier is a literal.
		expect(whole("(^)*a", "a")).toBe("a")
		expect(whole("^{", "{")).toBe("{")
	})

	it("raises a trappable error, never a termination", () => {
		expect(regexError("(?=a)")).not.toBeInstanceOf(MacroTermination)
	})
})

describe("regex caps at compile time", () => {
	it("caps the pattern length", () => {
		const limit = MACRO_REGEX_LIMITS.patternChars

		expect(() => compileRegex("a".repeat(limit), PLAIN)).not.toThrow()
		expect(regexError("a".repeat(limit + 1)).number).toBe(5017)
	})

	it("caps repetition counts", () => {
		const limit = MACRO_REGEX_LIMITS.repetitionCount

		expect(compileRegex(`a{${limit}}`, PLAIN).length).toBe(limit + 3)
		expect(regexError(`a{${limit + 1}}`).number).toBe(5017)
		expect(regexError(`a{0,${limit + 1}}`).number).toBe(5017)
		expect(regexError(`a{1,${limit + 1}}`).message).toMatch(/repetition/)
		expect(regexError("a{99999999999999999999}").number).toBe(5017)
	})

	it("caps the program after counted repetitions are expanded", () => {
		const started = performance.now()
		const error = regexError("(a{1000}){1000}")

		expect(error.number).toBe(5017)
		expect(error.message).toMatch(/instructions/)
		// Refused before anything is expanded.
		expect(performance.now() - started).toBeLessThan(100)
		expect(regexError("(?:a{100}){100}").number).toBe(5017)
		expect(regexError("((((a{10}){10}){10}){10})").number).toBe(5017)
		expect(regexError("(?:a|b|c|d|e|f|g|h|i|j){1000}").number).toBe(5017)

		// Exactly at the cap compiles: SAVE 0, the body, SAVE 1, MATCH.
		const fits = "(?:abcdefghij){999}abcdefg"

		expect(compileRegex(fits, PLAIN).length).toBe(MACRO_REGEX_LIMITS.programInstructions)
		expect(regexError(`${fits}h`).number).toBe(5017)
	})

	it("compiles repetitions of an empty body to nothing, without expanding them", () => {
		const started = performance.now()
		const deep = compileRegex("(?:(?:(?:(?:){1000}){1000}){1000}){1000}", PLAIN)

		expect(performance.now() - started).toBeLessThan(100)
		// SAVE 0, SAVE 1, MATCH.
		expect(deep.length).toBe(3)
		expect(whole("a(?:(?:){1000}){1000}b", "xaby")).toBe("ab")
		expect(whole("a(?:)*b", "ab")).toBe("ab")
		expect(whole("a(?:)+?b", "ab")).toBe("ab")
		expect(whole("a(?:){2,5}b", "ab")).toBe("ab")
		// A capture group is never empty: it still compiles and reports its empty match.
		expect(match("a(){3}b", "ab")).toEqual(["ab", ""])
	})

	it("holds one class per parsed class, however many copies a repetition expands", () => {
		for (const ignoreCase of [false, true]) {
			const program = compileRegex("[a-fx-zµς]{1000}", { ...PLAIN, ignoreCase })

			expect(program.classes.length).toBe(1)
			expect(whole("[a-c]{3}", "xBcAx", { ignoreCase })).toBe(ignoreCase ? "BcA" : undefined)
		}
	})

	it("caps the matcher's thread lists before any scratch is allocated", () => {
		// Within the pattern and program caps, but its thread lists would need about 134 MB.
		const hostile = `${"()".repeat(1250)}(?:a{1000}){7}`

		expect(hostile.length).toBeLessThan(MACRO_REGEX_LIMITS.patternChars)

		const error = regexError(hostile)

		expect(error.number).toBe(5017)
		expect(error.message).toMatch(/capture groups/)

		// The largest program that compiles keeps the scratch of its largest matcher bounded.
		for (const pattern of [`${"()".repeat(100)}(?:a{1000}){5}`, "(?:abcdefghij){999}abcdefg", `${"()".repeat(2000)}a`]) {
			const program = compileRegex(pattern, PLAIN)

			expect(program.consumers * 2 * (program.groups + 1)).toBeLessThanOrEqual(REGEX_THREAD_SLOT_CAP)
			expect(regexScratchBytes(program, true)).toBeLessThan(16 * 1024 * 1024)
		}
	})

	it("charges the matcher's scratch before allocating it", () => {
		const program = compileRegex("(a)(b)c", PLAIN)
		const charges: number[] = []
		const m = new MacroRegexMatcher(program, true, bytes => {
			charges.push(bytes)
		})

		expect(charges).toEqual([regexScratchBytes(program, true)])
		expect(m.scratchBytes).toBe(charges[0])

		const before = process.memoryUsage().arrayBuffers

		expect(
			() =>
				new MacroRegexMatcher(compileRegex(`${"()".repeat(100)}(?:a{1000}){5}`, PLAIN), true, () => {
					terminate("memory")
				})
		).toThrow(MacroTermination)
		// Nothing of the refused matcher's ~4 MB was allocated.
		expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(1024 * 1024)
	})

	it("caps group nesting", () => {
		expect(() => compileRegex(`${"(".repeat(200)}a${")".repeat(200)}`, PLAIN)).not.toThrow()
		expect(regexError(`${"(".repeat(201)}a${")".repeat(201)}`).number).toBe(5017)
		expect(regexError(`${"(?:".repeat(1000)}a${")".repeat(1000)}`).number).toBe(5017)
	})
})

describe("regex step accounting and linear time", () => {
	// Charges the steps a match is charged, and the number of charges.
	function charged(pattern: string, text: string): { steps: number; calls: number; result: Int32Array | undefined } {
		const m = matcher(pattern)
		let steps = 0
		let calls = 0
		const result = m.exec(text, 0, count => {
			steps += count
			calls++
		})

		return { steps, calls, result }
	}

	it("charges program size × positions scanned, before each chunk", () => {
		const text = "x".repeat(10_000)
		const m = matcher("(a)b")
		const per = regexStepsPerPosition(m.program, true)
		const { steps, calls, result } = charged("(a)b", text)

		expect(result).toBeUndefined()
		expect(per).toBe(m.stepsPerPosition)
		expect(steps).toBe(per * (text.length + 1))
		// Chunks of 1, 2, 4, … 4096 positions (8191 in all), then 4096 each.
		expect(calls).toBe(13 + Math.ceil((text.length + 1 - 8191) / 4096))
	})

	it("charges at most about twice what an early match scanned", () => {
		const per = matcher("ab").stepsPerPosition
		// The match ends at position 2: positions 0-2 are scanned, chunks 1 + 2 charged.
		const { steps, calls } = charged("ab", `ab${"x".repeat(100_000)}`)

		expect(calls).toBe(2)
		expect(steps).toBe(3 * per)
		expect(charged("ab", `${"x".repeat(1000)}ab${"x".repeat(100_000)}`).steps).toBeLessThanOrEqual(2 * 1003 * per)
	})

	it("walks a Global match over 100k one-character matches within the run's instruction budget", () => {
		let budget = MACRO_RUN_LIMITS.instructions
		const charge = (count: number): void => {
			budget -= count

			if (budget < 0) {
				terminate("instructions")
			}
		}
		const text = "a".repeat(MACRO_REGEX_LIMITS.matchesPerExecute)

		expect(all("a", text, {}, charge)).toHaveLength(text.length)
		expect(all("(a)", text, { ignoreCase: true }, charge)).toHaveLength(text.length)
		// Both walks together take a small share of the budget (about 6%), not all of it.
		expect(MACRO_RUN_LIMITS.instructions - budget).toBeLessThan(MACRO_RUN_LIMITS.instructions / 10)
	})

	it("stops a match when the charge terminates the run, and the matcher stays usable", () => {
		const m = matcher("(a*)*b")
		let budget = 100_000
		const charge = (count: number): void => {
			budget -= count

			if (budget < 0) {
				terminate("instructions")
			}
		}

		expect(() => m.exec("a".repeat(1_000_000), 0, charge)).toThrow(MacroTermination)
		expect(m.exec("aab", 0, noCharge)?.[1]).toBe(3)
	})

	// Wall-clock time of the matcher over text.
	function time(m: MacroRegexMatcher, text: string): number {
		const started = performance.now()

		m.exec(text, 0, noCharge)

		return performance.now() - started
	}

	it.each(["(a*)*b", "(a|a)*b", "(a|aa)*b", "(?:a+)+b", "(.*)*x", "(a?){30}a{30}"])("runs %s in time linear in the input", pattern => {
		const m = matcher(pattern)
		const small = "a".repeat(100_000)
		const large = "a".repeat(1_000_000)

		// Warm up, then compare: 10× the text may cost about 10× the time, never the square.
		time(m, small)

		const smallMs = time(m, small)
		const largeMs = time(m, large)

		expect(largeMs).toBeLessThan(smallMs * 40 + 200)
		expect(largeMs).toBeLessThan(5000)

		// The charge is exactly linear too.
		let steps = 0

		m.exec(large, 0, count => {
			steps += count
		})

		expect(steps).toBeLessThanOrEqual(m.stepsPerPosition * (large.length + 1))
	})

	it("matches pathological patterns correctly", () => {
		expect(whole("(a*)*b", `${"a".repeat(50)}b`)).toBe(`${"a".repeat(50)}b`)
		expect(whole("(a|a)*", "aaaa")).toBe("aaaa")
		expect(whole("(a*)*b", "a".repeat(1000))).toBeUndefined()
	})
})
