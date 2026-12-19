import { MACRO_PARSE_LIMITS, MACRO_REGEX_LIMITS } from "../../limits"
import { MacroScalarError } from "../coerce"
import { errorMessage } from "../errors"

// The VBScript.RegExp pattern parser: a pattern string to a small AST that compile.ts
// turns into a Pike VM program. Only the RE2-style subset is accepted; everything that needs backtracking is refused
// with error 5017 naming the feature. The pattern is never handed to a JS RegExp.
//
// Subset: literals and escapes, `.`, classes `[...]` and `[^...]` with ranges, `\d \D \w \W \s \S`, anchors `^ $`,
// `\b \B`, groups `(...)` and `(?:...)`, alternation, and greedy or lazy `* + ? {m} {m,} {m,n}`. Text is UTF-16
// code units, as in VBScript. Caps: pattern length, repetition counts and group nesting are checked here; the
// program size after counted repetitions are expanded is checked by the compiler before it emits anything.

// A class: sorted, merged, inclusive [low, high] code-unit pairs, and whether it is negated.
export interface MacroRegexClass {
	readonly ranges: Int32Array
	readonly negate: boolean
}

export type MacroRegexAssertion = "bol" | "eol" | "wordBoundary" | "notWordBoundary"

export type MacroRegexNode =
	| { readonly kind: "empty" }
	| { readonly kind: "char"; readonly code: number }
	// `.`: any code unit but "\n".
	| { readonly kind: "any" }
	| { readonly kind: "class"; readonly cls: MacroRegexClass }
	| { readonly kind: "assert"; readonly assertion: MacroRegexAssertion }
	// index: the capture group number (1-based), or 0 for `(?:...)`.
	| { readonly kind: "group"; readonly index: number; readonly body: MacroRegexNode }
	| { readonly kind: "concat"; readonly items: readonly MacroRegexNode[] }
	| { readonly kind: "alt"; readonly items: readonly MacroRegexNode[] }
	// max -1: unbounded.
	| { readonly kind: "repeat"; readonly body: MacroRegexNode; readonly min: number; readonly max: number; readonly greedy: boolean }

export interface MacroRegexAst {
	readonly root: MacroRegexNode
	// Capture groups, so SubMatches has groups entries.
	readonly groups: number
}

// VBScript's regular-expression syntax errors.
export const REGEX_SYNTAX = 5017
export const REGEX_QUANTIFIER = 5018
export const REGEX_EXPECTED_BRACKET = 5019
export const REGEX_EXPECTED_PAREN = 5020

// A trappable RegExp error; detail names the refused feature or the cap that was hit.
export function regexError(number: number, detail?: string): never {
	throw new MacroScalarError(number, detail === undefined ? errorMessage(number) : `${errorMessage(number)}: ${detail}`)
}

// Code units.
const BACKSLASH = 0x5c
const CARET = 0x5e
const DOLLAR = 0x24
const DOT = 0x2e
const STAR = 0x2a
const PLUS = 0x2b
const QUESTION = 0x3f
const OPEN_PAREN = 0x28
const CLOSE_PAREN = 0x29
const OPEN_BRACKET = 0x5b
const CLOSE_BRACKET = 0x5d
const OPEN_BRACE = 0x7b
const CLOSE_BRACE = 0x7d
const PIPE = 0x7c
const COMMA = 0x2c
const COLON = 0x3a
const HYPHEN = 0x2d
const LESS = 0x3c
const EQUALS = 0x3d
const BANG = 0x21

// Built-in class ranges.
const DIGIT_RANGES: readonly number[] = [0x30, 0x39]
const WORD_RANGES: readonly number[] = [0x30, 0x39, 0x41, 0x5a, 0x5f, 0x5f, 0x61, 0x7a]
// \s as VBScript documents it: [ \f\n\r\t\v].
const SPACE_RANGES: readonly number[] = [0x09, 0x0d, 0x20, 0x20]

const MAX_UNIT = 0xffff

function isDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39
}

function hexValue(code: number): number {
	if (code >= 0x30 && code <= 0x39) {
		return code - 0x30
	}

	if (code >= 0x41 && code <= 0x46) {
		return code - 0x37
	}

	if (code >= 0x61 && code <= 0x66) {
		return code - 0x57
	}

	return -1
}

// The complement of sorted, merged ranges over the code-unit space.
function complement(ranges: readonly number[]): number[] {
	const out: number[] = []
	let next = 0

	for (let i = 0; i < ranges.length; i += 2) {
		const low = ranges[i]!

		if (low > next) {
			out.push(next, low - 1)
		}

		next = ranges[i + 1]! + 1
	}

	if (next <= MAX_UNIT) {
		out.push(next, MAX_UNIT)
	}

	return out
}

// Sorts and merges [low, high] pairs.
function normalizeRanges(pairs: readonly number[]): Int32Array {
	const count = pairs.length / 2
	const order = new Int32Array(count)

	for (let i = 0; i < count; i++) {
		order[i] = i
	}

	order.sort((a, b) => pairs[a * 2]! - pairs[b * 2]!)

	const out: number[] = []

	for (let k = 0; k < count; k++) {
		const i = order[k]!
		const low = pairs[i * 2]!
		const high = pairs[i * 2 + 1]!
		const last = out.length - 1

		if (last > 0 && low <= out[last]! + 1) {
			if (high > out[last]!) {
				out[last] = high
			}
		} else {
			out.push(low, high)
		}
	}

	return Int32Array.from(out)
}

function builtinClass(ranges: readonly number[], negate: boolean): MacroRegexClass {
	return { ranges: Int32Array.from(ranges), negate }
}

// The ranges of a class escape letter (d, D, w, W, s, S), or undefined for another letter.
function classEscapeRanges(letter: number): readonly number[] | undefined {
	switch (letter) {
		case 0x64:
			return DIGIT_RANGES
		case 0x44:
			return complement(DIGIT_RANGES)
		case 0x77:
			return WORD_RANGES
		case 0x57:
			return complement(WORD_RANGES)
		case 0x73:
			return SPACE_RANGES
		case 0x53:
			return complement(SPACE_RANGES)
		default:
			return undefined
	}
}

class Parser {
	private readonly pattern: string
	private pos = 0
	private depth = 0
	groups = 0

	constructor(pattern: string) {
		this.pattern = pattern
	}

	private peek(offset = 0): number {
		const at = this.pos + offset

		return at < this.pattern.length ? this.pattern.charCodeAt(at) : -1
	}

	parse(): MacroRegexNode {
		const root = this.alternation()

		if (this.pos < this.pattern.length) {
			// Only an unmatched ")" stops the top-level alternation early.
			regexError(REGEX_SYNTAX, "unmatched ')'")
		}

		return root
	}

	private alternation(): MacroRegexNode {
		const items: MacroRegexNode[] = [this.sequence()]

		while (this.peek() === PIPE) {
			this.pos++
			items.push(this.sequence())
		}

		return items.length === 1 ? items[0]! : { kind: "alt", items }
	}

	private sequence(): MacroRegexNode {
		const items: MacroRegexNode[] = []

		for (;;) {
			const c = this.peek()

			if (c === -1 || c === PIPE || c === CLOSE_PAREN) {
				break
			}

			const atom = this.atom()

			items.push(this.quantified(atom))
		}

		if (items.length === 0) {
			return { kind: "empty" }
		}

		return items.length === 1 ? items[0]! : { kind: "concat", items }
	}

	// A `{m}`, `{m,}` or `{m,n}` quantifier at the current position: [min, max, length], or undefined when the brace
	// does not start one (it is then a literal, as in JScript). A count over the cap is refused.
	private braces(): readonly [number, number, number] | undefined {
		const pattern = this.pattern
		let i = this.pos + 1
		const readCount = (): number => {
			const start = i
			let value = 0

			while (i < pattern.length && isDigit(pattern.charCodeAt(i))) {
				// Clamped: the cap check below only needs to know the count is over it.
				value = Math.min(value * 10 + pattern.charCodeAt(i) - 0x30, MACRO_REGEX_LIMITS.repetitionCount + 1)
				i++
			}

			return i === start ? -1 : value
		}
		const min = readCount()

		if (min < 0) {
			return undefined
		}

		let max = min

		if (pattern.charCodeAt(i) === COMMA) {
			i++

			const upper = readCount()

			max = upper < 0 ? -1 : upper
		}

		if (pattern.charCodeAt(i) !== CLOSE_BRACE) {
			return undefined
		}

		const limit = MACRO_REGEX_LIMITS.repetitionCount

		if (min > limit || max > limit) {
			regexError(REGEX_SYNTAX, `repetition counts above ${limit} are not supported`)
		}

		if (max >= 0 && max < min) {
			regexError(REGEX_SYNTAX, "numbers out of order in {} quantifier")
		}

		return [min, max, i + 1 - this.pos]
	}

	private quantified(atom: MacroRegexNode): MacroRegexNode {
		const c = this.peek()
		let min: number
		let max: number

		if (c === STAR) {
			min = 0
			max = -1
			this.pos++
		} else if (c === PLUS) {
			min = 1
			max = -1
			this.pos++
		} else if (c === QUESTION) {
			min = 0
			max = 1
			this.pos++
		} else if (c === OPEN_BRACE) {
			const braces = this.braces()

			if (braces === undefined) {
				return atom
			}

			min = braces[0]
			max = braces[1]
			this.pos += braces[2]
		} else {
			return atom
		}

		// An assertion matches no text, so there is nothing to repeat (`^*`, `\b+`), as in JScript.
		if (atom.kind === "assert") {
			regexError(REGEX_QUANTIFIER)
		}

		let greedy = true

		if (this.peek() === QUESTION) {
			greedy = false
			this.pos++
		}

		const next = this.peek()

		// A quantifier on a quantifier: nothing to repeat.
		if (next === STAR || next === PLUS || next === QUESTION || (next === OPEN_BRACE && this.braces() !== undefined)) {
			regexError(REGEX_QUANTIFIER)
		}

		return { kind: "repeat", body: atom, min, max, greedy }
	}

	private atom(): MacroRegexNode {
		const c = this.peek()

		switch (c) {
			case STAR:
			case PLUS:
			case QUESTION:
				return regexError(REGEX_QUANTIFIER)
			case OPEN_BRACE:
				if (this.braces() !== undefined) {
					return regexError(REGEX_QUANTIFIER)
				}

				this.pos++

				return { kind: "char", code: c }
			case CARET:
				this.pos++

				return { kind: "assert", assertion: "bol" }
			case DOLLAR:
				this.pos++

				return { kind: "assert", assertion: "eol" }
			case DOT:
				this.pos++

				return { kind: "any" }
			case OPEN_PAREN:
				return this.group()
			case OPEN_BRACKET:
				return this.characterClass()
			case BACKSLASH:
				return this.escape()
			default:
				this.pos++

				return { kind: "char", code: c }
		}
	}

	private group(): MacroRegexNode {
		this.pos++

		let index = 0

		if (this.peek() === QUESTION) {
			const kind = this.peek(1)

			if (kind === COLON) {
				this.pos += 2
			} else if (kind === EQUALS || kind === BANG) {
				regexError(REGEX_SYNTAX, "lookahead is not supported")
			} else if (kind === LESS) {
				regexError(REGEX_SYNTAX, "lookbehind and named groups are not supported")
			} else {
				regexError(REGEX_SYNTAX, "invalid group")
			}
		} else {
			this.groups++
			index = this.groups
		}

		this.depth++

		if (this.depth > MACRO_PARSE_LIMITS.nesting) {
			regexError(REGEX_SYNTAX, `groups nested more than ${MACRO_PARSE_LIMITS.nesting} deep are not supported`)
		}

		const body = this.alternation()

		if (this.peek() !== CLOSE_PAREN) {
			regexError(REGEX_EXPECTED_PAREN)
		}

		this.pos++
		this.depth--

		return { kind: "group", index, body }
	}

	// A backslash escape outside a class.
	private escape(): MacroRegexNode {
		const letter = this.peek(1)

		if (letter === -1) {
			return regexError(REGEX_SYNTAX, "trailing backslash")
		}

		const ranges = classEscapeRanges(letter)

		if (ranges !== undefined) {
			this.pos += 2

			return { kind: "class", cls: builtinClass(ranges, false) }
		}

		if (letter === 0x62 || letter === 0x42) {
			this.pos += 2

			return { kind: "assert", assertion: letter === 0x62 ? "wordBoundary" : "notWordBoundary" }
		}

		if (letter >= 0x31 && letter <= 0x39) {
			return regexError(REGEX_SYNTAX, "backreferences are not supported")
		}

		this.pos++

		return { kind: "char", code: this.escapedUnit(false) }
	}

	// The code unit of a character escape whose letter is at the current position (past the backslash); advances
	// past it. Inside a class, \b is a backspace and a digit starts an octal escape.
	private escapedUnit(inClass: boolean): number {
		const letter = this.peek()

		this.pos++

		switch (letter) {
			case 0x74:
				return 0x09
			case 0x6e:
				return 0x0a
			case 0x76:
				return 0x0b
			case 0x66:
				return 0x0c
			case 0x72:
				return 0x0d
			case 0x62:
				return inClass ? 0x08 : letter
			case 0x63: {
				const control = this.peek()

				if ((control >= 0x41 && control <= 0x5a) || (control >= 0x61 && control <= 0x7a)) {
					this.pos++

					return control % 32
				}

				return letter
			}
			case 0x78:
				return this.hexEscape(2, letter)
			case 0x75:
				return this.hexEscape(4, letter)
			default:
				break
		}

		if (letter >= 0x30 && letter <= 0x37 && (letter === 0x30 || inClass)) {
			// Octal: up to three digits, at most 0o377.
			let value = letter - 0x30
			let digits = 1

			while (digits < 3) {
				const next = this.peek()

				if (next < 0x30 || next > 0x37 || value * 8 + next - 0x30 > 0xff) {
					break
				}

				value = value * 8 + next - 0x30
				this.pos++
				digits++
			}

			return value
		}

		// An identity escape: the character itself.
		return letter
	}

	// \xhh or \uhhhh; without enough hex digits, the letter itself.
	private hexEscape(length: number, letter: number): number {
		let value = 0

		for (let k = 0; k < length; k++) {
			const digit = hexValue(this.peek(k))

			if (digit < 0) {
				return letter
			}

			value = value * 16 + digit
		}

		this.pos += length

		return value
	}

	private characterClass(): MacroRegexNode {
		this.pos++

		let negate = false

		if (this.peek() === CARET) {
			negate = true
			this.pos++
		}

		const pairs: number[] = []

		for (;;) {
			const c = this.peek()

			if (c === -1) {
				return regexError(REGEX_EXPECTED_BRACKET)
			}

			if (c === CLOSE_BRACKET) {
				this.pos++
				break
			}

			const low = this.classAtom(pairs)

			if (low < 0) {
				continue
			}

			// A range, unless the hyphen is last or an end is a class escape (then the hyphen is a literal).
			if (this.peek() === HYPHEN && this.peek(1) !== CLOSE_BRACKET && this.peek(1) !== -1) {
				const save = this.pos

				this.pos++

				const high = this.classAtom(pairs)

				if (high < 0) {
					pairs.push(low, low, HYPHEN, HYPHEN)
					continue
				}

				if (high < low) {
					this.pos = save

					return regexError(REGEX_SYNTAX, "invalid range in character set")
				}

				pairs.push(low, high)
				continue
			}

			pairs.push(low, low)
		}

		return { kind: "class", cls: { ranges: normalizeRanges(pairs), negate } }
	}

	// One class member: its code unit, or -1 when it was a class escape (\d, \w...) whose ranges went into pairs.
	private classAtom(pairs: number[]): number {
		const c = this.peek()

		if (c !== BACKSLASH) {
			this.pos++

			return c
		}

		const letter = this.peek(1)

		if (letter === -1) {
			return regexError(REGEX_EXPECTED_BRACKET)
		}

		const ranges = classEscapeRanges(letter)

		if (ranges !== undefined) {
			this.pos += 2

			for (const value of ranges) {
				pairs.push(value)
			}

			return -1
		}

		this.pos++

		return this.escapedUnit(true)
	}
}

// Parses a VBScript.RegExp pattern. Throws a trappable MacroScalarError (5017-5020) for a syntax error, a refused
// feature (backreferences, lookahead) or a cap; never builds a JS RegExp.
export function parseRegex(pattern: string): MacroRegexAst {
	if (pattern.length > MACRO_REGEX_LIMITS.patternChars) {
		regexError(REGEX_SYNTAX, `patterns longer than ${MACRO_REGEX_LIMITS.patternChars} characters are not supported`)
	}

	const parser = new Parser(pattern)
	const root = parser.parse()

	return { root, groups: parser.groups }
}
