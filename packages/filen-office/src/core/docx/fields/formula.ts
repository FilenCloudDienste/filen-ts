// The expressions of formula fields (= ..., ECMA-376 Part 1 §17.16.3) and of IF and COMPARE operands: numbers,
// + - * / ^ and % (a percentage), comparisons = < <= > >= <> (1 or 0), parentheses, Word's functions (ABS, AND,
// AVERAGE, COUNT, DEFINED, FALSE, IF, INT, MAX, MIN, MOD, NOT, OR, PRODUCT, ROUND, SIGN, SUM, TRUE), bookmarks
// holding a number, and in a table the cells around the field (ABOVE, BELOW, LEFT, RIGHT) and cell references
// (A1, A1:B3, R1C2: columns count cells, rows count from 1; A:C, whole columns, in the functions over any number of
// arguments).

export type FormulaDirection = "ABOVE" | "BELOW" | "LEFT" | "RIGHT"

// The cells of rows [top, bottom] and cells [left, right] of each (0-based, inclusive).
export interface CellRange {
	readonly top: number
	readonly bottom: number
	readonly left: number
	readonly right: number
}

// What an expression reads outside itself.
export interface FormulaScope {
	// The numbers of the cells in a direction from the field's cell; undefined outside a table.
	direction(direction: FormulaDirection): readonly number[] | undefined
	// The numbers of the cells of `range` (cells without one left out; a whole column's `bottom` is Infinity);
	// undefined outside a table.
	cells(range: CellRange): readonly number[] | undefined
	// The number a bookmark holds (NaN: none), undefined when the document has no such bookmark.
	bookmark(name: string): number | undefined
}

export interface FormulaSymbols {
	// The decimal symbol numbers are written with, and what separates a function's arguments.
	readonly decimal: string
	readonly list: string
}

export const DEFAULT_SYMBOLS: FormulaSymbols = { decimal: ".", list: "," }

export type FormulaResult =
	| { readonly ok: true; readonly value: number }
	// Word's results for these: "!Syntax Error, <token>", "!Zero Divide", "!Undefined Bookmark, <name>".
	| { readonly ok: false; readonly error: "syntax" | "zero" | "bookmark"; readonly detail: string }

class FormulaError extends Error {
	readonly kind: "syntax" | "zero" | "bookmark"
	readonly detail: string

	constructor(kind: "syntax" | "zero" | "bookmark", detail: string) {
		super(kind)
		this.kind = kind
		this.detail = detail
	}
}

type Token =
	| { readonly kind: "number"; readonly value: number }
	| { readonly kind: "name"; readonly text: string }
	| { readonly kind: "op"; readonly text: string }

// Longest first.
const OPERATORS = ["<=", ">=", "<>", "+", "-", "*", "/", "^", "%", "=", "<", ">", "(", ")"]
// Expressions longer than this are not evaluated (a field code holds 255 characters when typed; one from a file
// may hold more).
const MAX_LENGTH = 4096
const MAX_DEPTH = 64

function tokenize(text: string, symbols: FormulaSymbols): Token[] {
	const out: Token[] = []
	let at = 0

	while (at < text.length) {
		const char = text[at] ?? ""

		if (/\s/u.test(char)) {
			at++

			continue
		}

		if (char === symbols.list) {
			out.push({ kind: "op", text: "," })
			at++

			continue
		}

		if (/\d/u.test(char) || (char === symbols.decimal && /\d/u.test(text[at + 1] ?? ""))) {
			let end = at
			let digits = ""

			while (end < text.length && /\d/u.test(text[end] ?? "")) digits += text[end++]

			if (text[end] === symbols.decimal) {
				digits += "."
				end++

				while (end < text.length && /\d/u.test(text[end] ?? "")) digits += text[end++]
			}

			out.push({ kind: "number", value: Number(digits) })
			at = end

			continue
		}

		if (/[\p{L}_]/u.test(char)) {
			let end = at

			while (end < text.length && /[\p{L}\p{M}\p{N}_:]/u.test(text[end] ?? "")) end++

			out.push({ kind: "name", text: text.slice(at, end) })
			at = end

			continue
		}

		const operator = OPERATORS.find(candidate => text.startsWith(candidate, at))

		if (operator === undefined) throw new FormulaError("syntax", char)

		out.push({ kind: "op", text: operator })
		at += operator.length
	}

	return out
}

// A cell reference: A1 (column letters, row number) or R1C1, both 1-based; undefined for other names.
function cellReference(text: string): { row: number; column: number } | undefined {
	const a1 = /^([A-Za-z]{1,2})(\d{1,5})$/u.exec(text)

	if (a1 !== null) return { row: Number(a1[2]) - 1, column: columnOf(a1[1] ?? "") }

	const r1c1 = /^R(\d{1,5})C(\d{1,5})$/iu.exec(text)

	return r1c1 === null ? undefined : { row: Number(r1c1[1]) - 1, column: Number(r1c1[2]) - 1 }
}

// The 0-based column of letters A to ZZ.
function columnOf(letters: string): number {
	let column = 0

	for (const letter of letters.toUpperCase()) column = column * 26 + (letter.charCodeAt(0) - 64)

	return column - 1
}

// Whole columns (B:B, A:C); undefined for other names.
function columnRange(text: string): CellRange | undefined {
	const match = /^([A-Za-z]{1,2}):([A-Za-z]{1,2})$/u.exec(text)

	if (match === null) return undefined

	const from = columnOf(match[1] ?? "")
	const to = columnOf(match[2] ?? "")

	return { top: 0, bottom: Infinity, left: Math.min(from, to), right: Math.max(from, to) }
}

function cellRange(text: string): CellRange | undefined {
	const [first, second, extra] = text.split(":")

	if (first === undefined || extra !== undefined) return undefined

	const from = cellReference(first)
	const to = second === undefined ? from : cellReference(second)

	if (from === undefined || to === undefined || from.row < 0 || from.column < 0 || to.row < 0 || to.column < 0) return undefined

	return {
		top: Math.min(from.row, to.row),
		bottom: Math.max(from.row, to.row),
		left: Math.min(from.column, to.column),
		right: Math.max(from.column, to.column)
	}
}

const DIRECTIONS: ReadonlySet<string> = new Set(["ABOVE", "BELOW", "LEFT", "RIGHT"])
// Functions over any number of arguments, each a value, a direction or a range of cells.
const LIST_FUNCTIONS: ReadonlySet<string> = new Set(["AVERAGE", "COUNT", "MAX", "MIN", "PRODUCT", "SUM"])

class Parser {
	private at = 0
	private depth = 0
	private readonly tokens: readonly Token[]
	private readonly scope: FormulaScope

	constructor(tokens: readonly Token[], scope: FormulaScope) {
		this.tokens = tokens
		this.scope = scope
	}

	parse(): number {
		const value = this.comparison()
		const rest = this.tokens[this.at]

		if (rest !== undefined) throw new FormulaError("syntax", tokenText(rest))

		return value
	}

	private peek(text: string): boolean {
		const token = this.tokens[this.at]

		return token?.kind === "op" && token.text === text
	}

	private expect(text: string): void {
		if (!this.peek(text)) {
			const token = this.tokens[this.at]

			throw new FormulaError("syntax", token === undefined ? text : tokenText(token))
		}

		this.at++
	}

	private comparison(): number {
		const left = this.additive()
		const token = this.tokens[this.at]

		if (token?.kind !== "op" || !["=", "<", ">", "<=", ">=", "<>"].includes(token.text)) return left

		this.at++

		return compareNumbers(left, token.text, this.additive()) ? 1 : 0
	}

	private additive(): number {
		let value = this.multiplicative()

		while (this.peek("+") || this.peek("-")) {
			const plus = this.peek("+")

			this.at++

			const right = this.multiplicative()

			value = plus ? value + right : value - right
		}

		return value
	}

	private multiplicative(): number {
		let value = this.power()

		while (this.peek("*") || this.peek("/")) {
			const times = this.peek("*")

			this.at++

			const right = this.power()

			if (!times && right === 0) throw new FormulaError("zero", "")

			value = times ? value * right : value / right
		}

		return value
	}

	private power(): number {
		const base = this.unary()

		if (!this.peek("^")) return base

		this.at++

		return base ** this.power()
	}

	private unary(): number {
		if (this.peek("-") || this.peek("+")) {
			const minus = this.peek("-")

			this.at++

			const value = this.unary()

			return minus ? -value : value
		}

		let value = this.primary()

		while (this.peek("%")) {
			this.at++
			value /= 100
		}

		return value
	}

	private primary(): number {
		const token = this.tokens[this.at]

		if (token === undefined) throw new FormulaError("syntax", "")

		if (token.kind === "number") {
			this.at++

			return token.value
		}

		if (token.kind === "op") {
			if (token.text !== "(") throw new FormulaError("syntax", token.text)

			this.at++

			if (++this.depth > MAX_DEPTH) throw new FormulaError("syntax", "(")

			const value = this.comparison()

			this.depth--
			this.expect(")")

			return value
		}

		this.at++

		const name = token.text.toUpperCase()

		if (this.peek("(")) return this.call(name, token.text)
		if (name === "TRUE") return 1
		if (name === "FALSE") return 0

		const values = this.reference(token.text)

		if (values !== undefined) return values.length === 0 ? 0 : (values[0] ?? 0)

		const bookmark = this.scope.bookmark(token.text)

		// No bookmark name holds a colon: a reference that cannot be read.
		if (bookmark === undefined) throw new FormulaError(token.text.includes(":") ? "syntax" : "bookmark", token.text)

		return Number.isNaN(bookmark) ? 0 : bookmark
	}

	// The numbers a direction or a cell reference (whole columns too, for a list function: `list`) names, undefined
	// for another name.
	private reference(text: string, list = false): readonly number[] | undefined {
		const upper = text.toUpperCase()

		if (DIRECTIONS.has(upper)) {
			const values = this.scope.direction(upper as FormulaDirection)

			if (values === undefined) throw new FormulaError("syntax", text)

			return values
		}

		const range = cellRange(text) ?? (list ? columnRange(text) : undefined)

		if (range === undefined) return undefined

		return this.scope.cells(range)
	}

	// The arguments of a call, the "(" already read: a list function's each as the numbers it names.
	private args(list: boolean): number[][] {
		const out: number[][] = []

		this.expect("(")

		if (++this.depth > MAX_DEPTH) throw new FormulaError("syntax", "(")

		if (this.peek(")")) {
			this.at++
			this.depth--

			return out
		}

		for (;;) {
			const token = this.tokens[this.at]
			const next = this.tokens[this.at + 1]
			const alone = next === undefined || (next.kind === "op" && (next.text === "," || next.text === ")"))
			const named = list && token?.kind === "name" && alone ? this.reference(token.text, true) : undefined

			if (named !== undefined) {
				this.at++
				out.push([...named])
			} else {
				out.push([this.comparison()])
			}

			if (this.peek(",")) {
				this.at++

				continue
			}

			this.expect(")")
			this.depth--

			return out
		}
	}

	private call(name: string, written: string): number {
		if (name === "DEFINED") {
			const start = this.at
			const depth = this.depth

			try {
				this.args(false)

				return 1
			} catch (error) {
				if (!(error instanceof FormulaError) || error.kind === "syntax") throw error

				// Skips to the call's closing parenthesis.
				this.at = start
				this.depth = depth
				this.skipCall()

				return 0
			}
		}

		const list = LIST_FUNCTIONS.has(name)
		const args = this.args(list)
		const flat = list ? args.flat() : args.map(arg => arg[0] ?? 0)
		const arity = (count: number): void => {
			if (flat.length !== count) throw new FormulaError("syntax", written)
		}

		switch (name) {
			case "SUM":
				return flat.reduce((sum, value) => sum + value, 0)
			case "PRODUCT":
				return flat.reduce((product, value) => product * value, 1)
			case "AVERAGE":
				return flat.length === 0 ? 0 : flat.reduce((sum, value) => sum + value, 0) / flat.length
			case "COUNT":
				return flat.length
			case "MAX":
				return flat.length === 0 ? 0 : flat.reduce((max, value) => Math.max(max, value), -Infinity)
			case "MIN":
				return flat.length === 0 ? 0 : flat.reduce((min, value) => Math.min(min, value), Infinity)
			case "ABS":
				arity(1)

				return Math.abs(flat[0] ?? 0)
			case "INT":
				arity(1)

				return Math.trunc(flat[0] ?? 0)
			case "SIGN":
				arity(1)

				return Math.sign(flat[0] ?? 0)
			case "NOT":
				arity(1)

				return flat[0] === 0 ? 1 : 0
			case "AND":
				arity(2)

				return flat[0] !== 0 && flat[1] !== 0 ? 1 : 0
			case "OR":
				arity(2)

				return flat[0] !== 0 || flat[1] !== 0 ? 1 : 0
			case "MOD": {
				arity(2)

				const divisor = flat[1] ?? 0

				if (divisor === 0) throw new FormulaError("zero", "")

				return (flat[0] ?? 0) % divisor
			}
			case "ROUND": {
				arity(2)

				const places = Math.trunc(flat[1] ?? 0)
				const factor = 10 ** places

				return Math.sign(flat[0] ?? 0) * (Math.round(Math.abs(flat[0] ?? 0) * factor) / factor)
			}
			case "IF":
				arity(3)

				return flat[0] !== 0 ? (flat[1] ?? 0) : (flat[2] ?? 0)
			case "TRUE":
				arity(0)

				return 1
			case "FALSE":
				arity(0)

				return 0
			default:
				throw new FormulaError("syntax", written)
		}
	}

	private skipCall(): void {
		let depth = 0

		while (this.at < this.tokens.length) {
			const token = this.tokens[this.at++]

			if (token?.kind !== "op") continue
			if (token.text === "(") depth++
			if (token.text === ")" && --depth === 0) return
		}

		throw new FormulaError("syntax", "")
	}
}

function tokenText(token: Token): string {
	return token.kind === "number" ? String(token.value) : token.text
}

export function compareNumbers(left: number, operator: string, right: number): boolean {
	switch (operator) {
		case "=":
			return left === right
		case "<":
			return left < right
		case ">":
			return left > right
		case "<=":
			return left <= right
		case ">=":
			return left >= right
		default:
			return left !== right
	}
}

// The value of `expression`.
export function evaluateFormula(expression: string, scope: FormulaScope, symbols: FormulaSymbols = DEFAULT_SYMBOLS): FormulaResult {
	if (expression.length > MAX_LENGTH) return { ok: false, error: "syntax", detail: "" }

	try {
		const tokens = tokenize(expression, symbols)

		if (tokens.length === 0) return { ok: false, error: "syntax", detail: "" }

		const value = new Parser(tokens, scope).parse()

		return Number.isFinite(value) ? { ok: true, value } : { ok: false, error: "zero", detail: "" }
	} catch (error) {
		if (error instanceof FormulaError) return { ok: false, error: error.kind, detail: error.detail }

		throw error
	}
}

// Word's text for a formula that cannot be evaluated (en-US).
export function formulaErrorText(result: Extract<FormulaResult, { ok: false }>): string {
	switch (result.error) {
		case "zero":
			return "!Zero Divide"
		case "bookmark":
			return `!Undefined Bookmark, ${result.detail}`
		default:
			return result.detail === "" ? "!Syntax Error" : `!Syntax Error, ${result.detail}`
	}
}

// The number text in a cell or bookmark holds: its first number, grouping separators left out; NaN for none. Negative
// when a minus stands directly before it, when the text starts with a minus and only currency symbols or spaces separate
// the two ("-$4.00", "-   5.00"), or when the whole text is one amount in parentheses ("($4.00)").
export function textNumber(text: string, symbols: FormulaSymbols = DEFAULT_SYMBOLS): number {
	const group = symbols.decimal === "," ? "." : ","
	const escape = (char: string): string => char.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
	const number = `\\d[\\d${escape(group)}]*(?:${escape(symbols.decimal)}\\d+)?|${escape(symbols.decimal)}\\d+`
	const match =
		new RegExp(`^\\s*(\\()[\\s\\p{Sc}]*(${number})[\\s\\p{Sc}%]*\\)\\s*$`, "u").exec(text) ??
		new RegExp(`(^\\s*[-−][\\s\\p{Sc}]*|[-−]?)(${number})`, "u").exec(text)

	if (match === null) return Number.NaN

	const digits = (match[2] ?? "").split(group).join("").replace(symbols.decimal, ".")
	const value = Number(digits.startsWith(".") ? `0${digits}` : digits)

	return match[1] === "" ? value : -value
}

// A formula's value as Word shows it without a numeric picture: at most two decimal places, trailing zeros left out.
export function formulaText(value: number, symbols: FormulaSymbols = DEFAULT_SYMBOLS): string {
	const rounded = Math.round(Math.abs(value) * 100) / 100
	const text = rounded.toFixed(2).replace(/\.?0+$/u, "")

	return (value < 0 && rounded !== 0 ? "-" : "") + text.replace(".", symbols.decimal)
}
