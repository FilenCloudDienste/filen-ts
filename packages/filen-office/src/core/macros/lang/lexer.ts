import { isBlank } from "../blank"
import { isAsciiLetter, isDigit, isIdentPart, isIdentStart } from "../identifier"
import { MACRO_PARSE_LIMITS } from "../limits"
import type { NumberType, TypeSuffix } from "./ast"

// The VBA/StarBasic lexer. It is pulled one token at a time by the parser, so a module
// never exists as a token array: memory is the source plus a lookahead of a few tokens. Every lexer cap is
// enforced here before the over-cap text is kept: tokens per module and per project, identifier length, line
// continuations per logical line and logical line length. Source text is only ever compared, sliced and lower-cased;
// it never becomes a RegExp, a property key or code.

export class MacroSyntaxError extends Error {
	readonly line: number
	readonly col: number

	constructor(message: string, line: number, col: number) {
		super(message)
		this.name = "MacroSyntaxError"
		this.line = line
		this.col = col
	}
}

export type TokenKind = "word" | "number" | "string" | "date" | "op" | "directive" | "newline" | "eof"

export interface Token {
	readonly kind: TokenKind
	// word: the lower-case name; op: the operator; directive: "if", "elseif", "else", "end", "endif" or "const".
	readonly key: string
	// word: the name as written (no brackets, no type character); string: the decoded value; number: the source.
	readonly text: string
	// number: the value; date: the OLE serial.
	readonly value: number
	readonly numberType: NumberType | undefined
	readonly suffix: TypeSuffix | undefined
	// A `[Name]` word: never a keyword.
	readonly bracketed: boolean
	// Whitespace or a line continuation directly before the token.
	readonly spaceBefore: boolean
	// A line continuation directly before the token (blanks around it allowed).
	readonly afterContinuation: boolean
	// The first token of a logical line (labels and line numbers may only stand here).
	readonly lineStart: boolean
	readonly line: number
	readonly col: number
}

// The tokens read so far in the modules of one project, shared by their lexers and never refunded.
export interface TokenBudget {
	used: number
}

const DIRECTIVES: ReadonlySet<string> = new Set(["if", "elseif", "else", "end", "endif", "const"])

// The longest `#…#` span read as a date literal; longer spans are not dates.
const MAX_DATE_LITERAL = 64

const CH_TAB = 0x09
const CH_LF = 0x0a
const CH_CR = 0x0d
const CH_SPACE = 0x20
const CH_QUOTE = 0x22
const CH_HASH = 0x23
const CH_DOLLAR = 0x24
const CH_PERCENT = 0x25
const CH_AMP = 0x26
const CH_APOS = 0x27
const CH_LPAREN = 0x28
const CH_RPAREN = 0x29
const CH_STAR = 0x2a
const CH_PLUS = 0x2b
const CH_COMMA = 0x2c
const CH_MINUS = 0x2d
const CH_DOT = 0x2e
const CH_SLASH = 0x2f
const CH_COLON = 0x3a
const CH_SEMICOLON = 0x3b
const CH_LT = 0x3c
const CH_EQ = 0x3d
const CH_GT = 0x3e
const CH_AT = 0x40
const CH_LBRACKET = 0x5b
const CH_BACKSLASH = 0x5c
const CH_RBRACKET = 0x5d
const CH_CARET = 0x5e
const CH_UNDERSCORE = 0x5f
const CH_BANG = 0x21

function isNewline(c: number): boolean {
	return c === CH_LF || c === CH_CR
}

// Whether `name` is whole one plain VBA identifier (a procedure or module name), within its length cap in UTF-16 units.
// VBA has none that start with an underscore; the lexer reads those as words for LibreOffice Basic.
export function isMacroIdentifier(name: string): boolean {
	if (name.length === 0 || name.length > MACRO_PARSE_LIMITS.identifierChars || !isIdentStart(name.charCodeAt(0))) {
		return false
	}

	for (let index = 1; index < name.length; index++) {
		if (!isIdentPart(name.charCodeAt(index))) {
			return false
		}
	}

	return true
}

function hexDigitValue(c: number): number {
	if (isDigit(c)) {
		return c - 0x30
	}

	if (c >= 0x41 && c <= 0x46) {
		return c - 0x41 + 10
	}

	if (c >= 0x61 && c <= 0x66) {
		return c - 0x61 + 10
	}

	return -1
}

// A character after which `&` or `^` directly behind a name or number is a type character rather than an
// operator: the end of the operand, or a character no operand of `&` or `^` can start with (a Print separator, a
// comment, a closing bracket, a binary operator other than the unary + and -).
function endsOperand(c: number): boolean {
	switch (c) {
		case CH_COMMA:
		case CH_RPAREN:
		case CH_COLON:
		case CH_EQ:
		case CH_SEMICOLON:
		case CH_APOS:
		case CH_RBRACKET:
		case CH_STAR:
		case CH_SLASH:
		case CH_BACKSLASH:
		case CH_CARET:
		case CH_LT:
		case CH_GT:
			return true
		default:
			return Number.isNaN(c) || isBlank(c) || isNewline(c)
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Date literals: en-US as VBA stores them, `#m/d/yyyy h:mm:ss AM#`, plus `yyyy-mm-dd` and time-only forms.

const DATE_LITERAL = /^ *(?:(\d{1,4})([/-])(\d{1,2})\2(\d{1,4}))? *(?:(\d{1,2})(?::(\d{1,2})(?::(\d{1,2}))?)? *([ap]m)?)? *$/i

// Days since 1970-01-01 of a proleptic Gregorian date.
function daysFromCivil(year: number, month: number, day: number): number {
	const y = month <= 2 ? year - 1 : year
	const era = Math.floor(y / 400)
	const yoe = y - era * 400
	const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
	const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy

	return era * 146097 + doe - 719468
}

function daysInMonth(year: number, month: number): number {
	if (month === 2) {
		return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
	}

	return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

// The OLE serial of a date literal's content, or undefined when it is not a valid date or time.
export function parseDateLiteral(content: string): number | undefined {
	if (content.length > MAX_DATE_LITERAL) {
		return undefined
	}

	const match = DATE_LITERAL.exec(content)

	if (!match) {
		return undefined
	}

	const [, p1, , p2, p3, hh, mm, ss, ampm] = match
	const hasDate = p1 !== undefined && p2 !== undefined && p3 !== undefined

	if (!hasDate && hh === undefined) {
		return undefined
	}

	let days = 0

	if (hasDate) {
		let year: number
		let month: number
		let day: number

		if (p1.length >= 3) {
			year = Number(p1)
			month = Number(p2)
			day = Number(p3)
		} else {
			month = Number(p1)
			day = Number(p2)
			year = Number(p3)

			if (p3.length <= 2) {
				year += year < 30 ? 2000 : 1900
			}
		}

		if (year < 100 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
			return undefined
		}

		// The OLE epoch is 1899-12-30.
		days = daysFromCivil(year, month, day) + 25569
	}

	let fraction = 0

	if (hh !== undefined) {
		let hours = Number(hh)
		const minutes = mm === undefined ? 0 : Number(mm)
		const seconds = ss === undefined ? 0 : Number(ss)

		if (ampm !== undefined) {
			if (hours < 1 || hours > 12) {
				return undefined
			}

			const pm = ampm.toLowerCase() === "pm"

			hours = (hours % 12) + (pm ? 12 : 0)
		} else if (mm === undefined) {
			// A bare number is not a time.
			return undefined
		}

		if (hours > 23 || minutes > 59 || seconds > 59) {
			return undefined
		}

		fraction = (hours * 3600 + minutes * 60 + seconds) / 86400
	}

	// OLE dates before the epoch keep a positive time of day: -1.25 is 1899-12-29 06:00.
	return days < 0 ? days - fraction : days + fraction
}

// ---------------------------------------------------------------------------------------------------------------
// Number literals

const MAX_CURRENCY = 2 ** 53 / 10000
const MAX_SINGLE = 3.4028234663852886e38

function classifyDecimal(value: number, integral: boolean, suffix: TypeSuffix | undefined): NumberType | undefined {
	if (!Number.isFinite(value)) {
		return undefined
	}

	switch (suffix) {
		case "%":
			return integral && value <= 32767 ? "integer" : undefined
		case "&":
			return integral && value <= 2147483647 ? "long" : undefined
		case "^":
			// LongLong is kept within ±2^53 (a deliberate deviation).
			return integral && value <= 2 ** 53 ? "longlong" : undefined
		case "@":
			return value <= MAX_CURRENCY ? "currency" : undefined
		case "!":
			return value <= MAX_SINGLE ? "single" : undefined
		case "#":
			return "double"
		case "$":
			return undefined
		case undefined:
			if (!integral) {
				return "double"
			}

			return value <= 32767 ? "integer" : value <= 2147483647 ? "long" : "double"
	}
}

// ---------------------------------------------------------------------------------------------------------------

export class Lexer {
	private readonly src: string
	private readonly length: number
	private readonly project: TokenBudget
	private pos = 0
	private line = 1
	// Offset of the current physical line and of the current logical line.
	private physStart = 0
	private logicalStart = 0
	private continuations = 0
	private tokens = 0
	// The next token starts a logical line / a statement (after a newline, ":", Then or Else; `Rem` is a comment
	// there).
	private atLineStart = true
	private atStatementStart = true
	private readonly lookahead: Token[] = []
	// A continuation was consumed since the last token.
	private continuedBefore = false

	constructor(source: string, project: TokenBudget = { used: 0 }) {
		this.src = source
		this.length = source.length
		this.project = project
	}

	next(): Token {
		return this.lookahead.shift() ?? this.scan()
	}

	// The token n places after the one next() returns next (peek(0) is that token).
	peek(n: number): Token {
		while (this.lookahead.length <= n) {
			this.lookahead.push(this.scan())
		}

		const token = this.lookahead[n]

		if (token === undefined) {
			throw new Error("lexer lookahead out of range")
		}

		return token
	}

	hasLookahead(): boolean {
		return this.lookahead.length > 0
	}

	// The next non-blank character after the last scanned token, without scanning it (NaN at the end). Only valid
	// with no lookahead buffered.
	rawNextChar(): number {
		this.assertNoLookahead()

		let p = this.pos

		while (isBlank(this.code(p))) {
			p++
		}

		return this.code(p)
	}

	// Skips the rest of a statement without tokenizing it: up to the end of the logical line, a ":" separator, a
	// comment or an `Else` word, outside string literals. Used for the operands of refused file statements and of
	// `Declare`, which are never evaluated.
	skipStatementRaw(): void {
		this.assertNoLookahead()

		let inString = false

		for (;;) {
			this.checkLogicalLine()

			const c = this.code(this.pos)

			if (Number.isNaN(c) || isNewline(c)) {
				break
			}

			if (inString) {
				if (c === CH_QUOTE) {
					if (this.code(this.pos + 1) === CH_QUOTE) {
						this.pos += 2

						continue
					}

					inString = false
				}

				this.pos++

				continue
			}

			if (c === CH_QUOTE) {
				inString = true
				this.pos++

				continue
			}

			if (c === CH_HASH) {
				// A date literal is skipped whole, so the ":" of a time inside it does not end the statement.
				const end = this.dateLiteralEnd(this.pos)

				this.pos = end !== undefined && parseDateLiteral(this.src.slice(this.pos + 1, end)) !== undefined ? end + 1 : this.pos + 1

				continue
			}

			if (c === CH_LBRACKET) {
				// A bracketed name (`[Else]`) is skipped whole; it never ends the statement. The window stops at the next
				// "[", so scans never overlap and a run of "[" stays linear.
				let p = this.pos + 1

				while (p - this.pos <= MACRO_PARSE_LIMITS.identifierChars + 1) {
					const b = this.code(p)

					if (b === CH_RBRACKET || b === CH_LBRACKET || Number.isNaN(b) || isNewline(b)) {
						break
					}

					p++
				}

				this.pos = this.code(p) === CH_RBRACKET ? p + 1 : this.pos + 1

				continue
			}

			if (c === CH_UNDERSCORE && this.isContinuation(this.pos)) {
				this.consumeContinuation()

				continue
			}

			if (c === CH_APOS || (c === CH_COLON && this.code(this.pos + 1) !== CH_EQ)) {
				break
			}

			if (this.isWordStart(this.pos, c)) {
				const start = this.pos

				while (isIdentPart(this.code(this.pos))) {
					this.pos++

					if (this.pos - start > MACRO_PARSE_LIMITS.identifierChars) {
						this.fail("Identifier too long", start)
					}
				}

				// A member name after "." or "!" (`x.Else`) is not the `Else` keyword.
				const prev = this.code(start - 1)

				if (
					this.pos - start === 4 &&
					prev !== CH_DOT &&
					prev !== CH_BANG &&
					this.src.slice(start, this.pos).toLowerCase() === "else"
				) {
					this.pos = start

					break
				}

				continue
			}

			this.pos++
		}

		this.checkLogicalLine()
	}

	private assertNoLookahead(): void {
		if (this.lookahead.length > 0) {
			throw new Error("raw lexer access with tokens in lookahead")
		}
	}

	private code(p: number): number {
		return this.src.charCodeAt(p)
	}

	private fail(message: string, offset: number): never {
		throw new MacroSyntaxError(message, this.line, offset - this.physStart + 1)
	}

	private checkLogicalLine(): void {
		if (this.pos - this.logicalStart > MACRO_PARSE_LIMITS.logicalLineChars) {
			this.fail("Line too long", this.pos)
		}
	}

	// A name starts with a letter or, in StarBasic, with a "_" that more of the name follows.
	private isWordStart(p: number, c: number): boolean {
		return isIdentStart(c) || (c === CH_UNDERSCORE && isIdentPart(this.code(p + 1)))
	}

	// "_" at the end of a physical line (trailing blanks allowed). VBA always writes a blank before it, StarBasic needs
	// none; an underscore that ends a name was read with the name.
	private isContinuation(p: number): boolean {
		let q = p + 1

		while (isBlank(this.code(q))) {
			q++
		}

		const c = this.code(q)

		return Number.isNaN(c) || isNewline(c)
	}

	// Consumes "_", trailing blanks and the line break of a continuation.
	private consumeContinuation(): void {
		this.continuations++

		if (this.continuations > MACRO_PARSE_LIMITS.continuationsPerLine) {
			this.fail("Too many line continuations", this.pos)
		}

		this.pos++

		while (isBlank(this.code(this.pos))) {
			this.pos++
		}

		this.consumeLineBreak()
	}

	private consumeLineBreak(): void {
		const c = this.code(this.pos)

		if (c === CH_CR) {
			this.pos++

			if (this.code(this.pos) === CH_LF) {
				this.pos++
			}
		} else if (c === CH_LF) {
			this.pos++
		} else {
			return
		}

		this.line++
		this.physStart = this.pos
	}

	// A comment runs to the end of the line; like VBA, a comment line ending in " _" continues on the next line.
	private skipComment(): void {
		for (;;) {
			let end = this.pos

			while (end < this.length && !isNewline(this.code(end))) {
				end++
			}

			let last = end - 1

			while (last >= this.pos && isBlank(this.code(last))) {
				last--
			}

			const continued = last >= this.pos && this.code(last) === CH_UNDERSCORE && isBlank(this.code(last - 1)) && end < this.length

			this.pos = end

			if (this.pos - this.logicalStart > MACRO_PARSE_LIMITS.logicalLineChars) {
				this.fail("Line too long", this.pos)
			}

			if (!continued) {
				return
			}

			this.continuations++

			if (this.continuations > MACRO_PARSE_LIMITS.continuationsPerLine) {
				this.fail("Too many line continuations", this.pos)
			}

			this.consumeLineBreak()
		}
	}

	private make(
		kind: TokenKind,
		key: string,
		text: string,
		value: number,
		numberType: NumberType | undefined,
		suffix: TypeSuffix | undefined,
		bracketed: boolean,
		spaceBefore: boolean,
		line: number,
		col: number
	): Token {
		if (kind !== "eof") {
			this.tokens++
			this.project.used++

			if (this.tokens > MACRO_PARSE_LIMITS.tokensPerModule || this.project.used > MACRO_PARSE_LIMITS.tokensPerProject) {
				throw new MacroSyntaxError("Module too large", line, col)
			}
		}

		const token: Token = {
			kind,
			key,
			text,
			value,
			numberType,
			suffix,
			bracketed,
			spaceBefore,
			afterContinuation: this.continuedBefore,
			lineStart: this.atLineStart,
			line,
			col
		}

		this.atLineStart = kind === "newline"
		this.continuedBefore = false
		// A line number keeps the statement start open, so `10 Rem …` is a comment.
		this.atStatementStart =
			kind === "newline" ||
			(kind === "op" && key === ":") ||
			(kind === "word" && !bracketed && (key === "then" || key === "else")) ||
			(kind === "number" && token.lineStart)

		if (kind !== "newline" && kind !== "eof") {
			this.checkLogicalLine()
		}

		return token
	}

	private scan(): Token {
		let space = false

		for (;;) {
			const c = this.code(this.pos)

			if (isBlank(c)) {
				this.pos++
				space = true

				continue
			}

			if (c === CH_UNDERSCORE && this.isContinuation(this.pos)) {
				this.consumeContinuation()
				space = true
				this.continuedBefore = true

				continue
			}

			if (c === CH_APOS) {
				this.skipComment()

				continue
			}

			if (isNewline(c)) {
				const line = this.line
				const col = this.pos - this.physStart + 1

				this.consumeLineBreak()
				this.logicalStart = this.pos
				this.continuations = 0
				space = false

				// Blank lines and comment-only lines collapse into one newline token.
				if (this.atLineStart) {
					continue
				}

				return this.make("newline", "", "", 0, undefined, undefined, false, false, line, col)
			}

			if (Number.isNaN(c)) {
				const line = this.line
				const col = this.pos - this.physStart + 1

				if (!this.atLineStart) {
					return this.make("newline", "", "", 0, undefined, undefined, false, false, line, col)
				}

				return this.make("eof", "", "", 0, undefined, undefined, false, false, line, col)
			}

			const token = this.scanToken(c, space)

			if (token !== undefined) {
				return token
			}

			// A `Rem` comment was skipped.
			space = true
		}
	}

	private scanToken(c: number, space: boolean): Token | undefined {
		const start = this.pos
		const line = this.line
		const col = start - this.physStart + 1

		if (this.isWordStart(start, c)) {
			return this.scanWord(start, space, line, col)
		}

		if (isDigit(c) || (c === CH_DOT && isDigit(this.code(start + 1)) && !this.afterOperand(start))) {
			return this.scanNumber(start, space, line, col)
		}

		switch (c) {
			case CH_QUOTE:
				return this.scanString(start, space, line, col)
			case CH_LBRACKET:
				return this.scanBracketed(start, space, line, col)
			case CH_HASH:
				return this.scanHash(start, space, line, col)
			case CH_AMP: {
				const radix = this.radixAfterAmp(start)

				if (radix !== 0) {
					return this.scanRadixNumber(start, radix, space, line, col)
				}

				return this.op("&", 1, space, line, col)
			}
			case 0x3c: {
				// <
				const n = this.code(start + 1)

				if (n === CH_EQ) {
					return this.op("<=", 2, space, line, col)
				}

				if (n === 0x3e) {
					return this.op("<>", 2, space, line, col)
				}

				return this.op("<", 1, space, line, col)
			}
			case 0x3e:
				// >
				return this.code(start + 1) === CH_EQ ? this.op(">=", 2, space, line, col) : this.op(">", 1, space, line, col)
			case CH_COLON:
				return this.code(start + 1) === CH_EQ ? this.op(":=", 2, space, line, col) : this.op(":", 1, space, line, col)
			case CH_LPAREN:
				return this.op("(", 1, space, line, col)
			case CH_RPAREN:
				return this.op(")", 1, space, line, col)
			case CH_COMMA:
				return this.op(",", 1, space, line, col)
			case CH_DOT:
				return this.op(".", 1, space, line, col)
			case CH_BANG:
				return this.op("!", 1, space, line, col)
			case 0x3b:
				return this.op(";", 1, space, line, col)
			case CH_EQ:
				return this.op("=", 1, space, line, col)
			case CH_PLUS:
				return this.op("+", 1, space, line, col)
			case CH_MINUS:
				return this.op("-", 1, space, line, col)
			case 0x2a:
				return this.op("*", 1, space, line, col)
			case 0x2f:
				return this.op("/", 1, space, line, col)
			case 0x5c:
				return this.op("\\", 1, space, line, col)
			case CH_CARET:
				return this.op("^", 1, space, line, col)
			default:
				return this.fail("Invalid character", start)
		}
	}

	private op(key: string, width: number, space: boolean, line: number, col: number): Token {
		this.pos += width

		return this.make("op", key, key, 0, undefined, undefined, false, space, line, col)
	}

	// Whether the character before offset ends an operand, so a following "." is member access, not a number.
	private afterOperand(offset: number): boolean {
		if (offset === 0) {
			return false
		}

		const p = this.code(offset - 1)

		return isIdentPart(p) || p === CH_RPAREN || p === CH_RBRACKET
	}

	private scanWord(start: number, space: boolean, line: number, col: number): Token | undefined {
		this.pos++

		while (isIdentPart(this.code(this.pos))) {
			this.pos++

			if (this.pos - start > MACRO_PARSE_LIMITS.identifierChars) {
				this.fail("Identifier too long", start)
			}
		}

		const text = this.src.slice(start, this.pos)
		const key = text.toLowerCase()

		if (key === "rem" && this.atStatementStart) {
			this.skipComment()

			return undefined
		}

		const suffix = this.wordSuffix()

		return this.make("word", key, text, 0, undefined, suffix, false, space, line, col)
	}

	// A type character directly after a name.
	private wordSuffix(): TypeSuffix | undefined {
		const c = this.code(this.pos)
		const n = this.code(this.pos + 1)
		let suffix: TypeSuffix | undefined

		switch (c) {
			case CH_PERCENT:
				suffix = "%"
				break
			case CH_AT:
				suffix = "@"
				break
			case CH_DOLLAR:
				suffix = "$"
				break
			case CH_HASH:
				suffix = "#"
				break
			case CH_BANG:
				// `rs!Field` is the bang operator.
				suffix = isIdentStart(n) || n === CH_LBRACKET ? undefined : "!"
				break
			case CH_AMP:
				suffix = endsOperand(n) ? "&" : undefined
				break
			case CH_CARET:
				suffix = endsOperand(n) ? "^" : undefined
				break
		}

		if (suffix !== undefined) {
			this.pos++
		}

		return suffix
	}

	private scanNumber(start: number, space: boolean, line: number, col: number): Token {
		let integral = true

		while (isDigit(this.code(this.pos))) {
			this.pos++
		}

		if (this.code(this.pos) === CH_DOT && !isIdentStart(this.code(this.pos + 1))) {
			integral = false
			this.pos++

			while (isDigit(this.code(this.pos))) {
				this.pos++
			}
		}

		const e = this.code(this.pos)

		if (e === 0x45 || e === 0x65 || e === 0x44 || e === 0x64) {
			const sign = this.code(this.pos + 1)
			const digitAt = sign === CH_PLUS || sign === CH_MINUS ? this.pos + 2 : this.pos + 1

			if (isDigit(this.code(digitAt))) {
				integral = false
				this.pos = digitAt

				while (isDigit(this.code(this.pos))) {
					this.pos++
				}
			}
		}

		const text = this.src.slice(start, this.pos)
		let value = Number(text.replace(/[dD]/, "e"))

		const suffix = this.numberSuffix()

		if (suffix === "!") {
			value = Math.fround(value)
		}

		const numberType = classifyDecimal(value, integral, suffix)

		if (numberType === undefined) {
			this.fail("Overflow", start)
		}

		return this.make("number", "", text, value, numberType, suffix, false, space, line, col)
	}

	private numberSuffix(): TypeSuffix | undefined {
		const c = this.code(this.pos)
		let suffix: TypeSuffix | undefined

		switch (c) {
			case CH_PERCENT:
				suffix = "%"
				break
			case CH_AT:
				suffix = "@"
				break
			case CH_HASH:
				suffix = "#"
				break
			case CH_BANG:
				suffix = "!"
				break
			case CH_AMP:
				suffix = endsOperand(this.code(this.pos + 1)) ? "&" : undefined
				break
			case CH_CARET:
				suffix = endsOperand(this.code(this.pos + 1)) ? "^" : undefined
				break
		}

		if (suffix !== undefined) {
			this.pos++
		}

		return suffix
	}

	// 16 for `&H`, 8 for `&O`, 2 for `&B` (StarBasic) when a digit of that radix follows; 0 otherwise.
	private radixAfterAmp(start: number): number {
		const letter = this.code(start + 1) | 0x20
		const digit = hexDigitValue(this.code(start + 2))
		const radix = letter === 0x68 ? 16 : letter === 0x6f ? 8 : letter === 0x62 ? 2 : 0

		return radix !== 0 && digit >= 0 && digit < radix ? radix : 0
	}

	private scanRadixNumber(start: number, radix: number, space: boolean, line: number, col: number): Token {
		this.pos += 2

		const digitsStart = this.pos

		while (this.pos - digitsStart <= MACRO_PARSE_LIMITS.identifierChars) {
			const d = hexDigitValue(this.code(this.pos))

			if (d < 0 || d >= radix) {
				break
			}

			this.pos++
		}

		let digits = this.src.slice(digitsStart, this.pos)
		const text = this.src.slice(start, this.pos)
		const c = this.code(this.pos)
		let suffix: TypeSuffix | undefined

		if (c === CH_PERCENT) {
			suffix = "%"
		} else if ((c === CH_AMP || c === CH_CARET) && endsOperand(this.code(this.pos + 1))) {
			suffix = c === CH_AMP ? "&" : "^"
		}

		if (suffix !== undefined) {
			this.pos++
		}

		digits = digits.replace(/^0+/, "")

		if (digits === "") {
			digits = "0"
		}

		if (suffix === "^") {
			// 64-bit two's complement, kept within ±2^53. At most identifierChars digits reach here.
			const prefix = radix === 16 ? "0x" : radix === 8 ? "0o" : "0b"
			const unsigned = BigInt(prefix + digits)

			if (unsigned >= 1n << 64n) {
				this.fail("Overflow", start)
			}

			const signed = Number(BigInt.asIntN(64, unsigned))

			if (Math.abs(signed) > 2 ** 53) {
				this.fail("Overflow", start)
			}

			return this.make("number", "", text, signed, "longlong", suffix, false, space, line, col)
		}

		if (digits.length > 32) {
			this.fail("Overflow", start)
		}

		const unsigned = parseInt(digits, radix)

		if (suffix !== "&" && unsigned <= 0xffff) {
			return this.make(
				"number",
				"",
				text,
				unsigned > 0x7fff ? unsigned - 0x10000 : unsigned,
				"integer",
				suffix,
				false,
				space,
				line,
				col
			)
		}

		if (suffix === "%" || unsigned > 0xffffffff) {
			this.fail("Overflow", start)
		}

		return this.make(
			"number",
			"",
			text,
			unsigned > 0x7fffffff ? unsigned - 0x100000000 : unsigned,
			"long",
			suffix,
			false,
			space,
			line,
			col
		)
	}

	private scanString(start: number, space: boolean, line: number, col: number): Token {
		let p = start + 1
		let value = ""
		let chunk = p

		for (;;) {
			const c = this.code(p)

			if (Number.isNaN(c) || isNewline(c)) {
				this.fail("Unterminated string", start)
			}

			if (c === CH_QUOTE) {
				if (this.code(p + 1) === CH_QUOTE) {
					value += this.src.slice(chunk, p + 1)
					p += 2
					chunk = p

					continue
				}

				value += this.src.slice(chunk, p)
				p++

				break
			}

			p++

			if (p - this.logicalStart > MACRO_PARSE_LIMITS.logicalLineChars) {
				this.fail("Line too long", p)
			}
		}

		this.pos = p

		return this.make("string", "", value, 0, undefined, undefined, false, space, line, col)
	}

	private scanBracketed(start: number, space: boolean, line: number, col: number): Token {
		let p = start + 1

		for (;;) {
			const c = this.code(p)

			if (c === CH_RBRACKET) {
				break
			}

			if (Number.isNaN(c) || isNewline(c) || (c < 0x20 && c !== CH_TAB) || c === 0x7f) {
				this.fail("Invalid bracketed name", start)
			}

			p++

			if (p - start - 1 > MACRO_PARSE_LIMITS.identifierChars) {
				this.fail("Identifier too long", start)
			}
		}

		if (p === start + 1) {
			this.fail("Invalid bracketed name", start)
		}

		const text = this.src.slice(start + 1, p)

		this.pos = p + 1

		return this.make("word", text.toLowerCase(), text, 0, undefined, undefined, true, space, line, col)
	}

	// The offset of the closing "#" of a date-literal-shaped span opening at `start` (bounded scan), or undefined.
	private dateLiteralEnd(start: number): number | undefined {
		let p = start + 1

		while (p - start <= MAX_DATE_LITERAL + 1) {
			const c = this.code(p)

			if (!(isDigit(c) || isAsciiLetter(c) || c === CH_SPACE || c === 0x2f || c === CH_MINUS || c === CH_COLON || c === CH_DOT)) {
				break
			}

			p++
		}

		return this.code(p) === CH_HASH && p > start + 1 ? p : undefined
	}

	// `#If`/`#Const`… at the start of a line, a date literal `#…#`, or a lone "#" (a file number).
	private scanHash(start: number, space: boolean, line: number, col: number): Token {
		if (this.atLineStart && isAsciiLetter(this.code(start + 1))) {
			let p = start + 1

			while (isAsciiLetter(this.code(p)) && p - start <= 8) {
				p++
			}

			const key = this.src.slice(start + 1, p).toLowerCase()

			if (DIRECTIVES.has(key) && !isIdentPart(this.code(p))) {
				this.pos = p

				return this.make("directive", key, key, 0, undefined, undefined, false, space, line, col)
			}
		}

		const p = this.dateLiteralEnd(start)

		if (p !== undefined) {
			const value = parseDateLiteral(this.src.slice(start + 1, p))

			if (value === undefined) {
				this.fail("Invalid date literal", start)
			}

			this.pos = p + 1

			return this.make("date", "", this.src.slice(start, p + 1), value, undefined, undefined, false, space, line, col)
		}

		return this.op("#", 1, space, line, col)
	}
}
