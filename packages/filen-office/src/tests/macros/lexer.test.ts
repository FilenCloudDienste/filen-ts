import { describe, expect, it } from "vitest"
import { isMacroIdentifier, Lexer, MacroSyntaxError, parseDateLiteral, type Token } from "../../core/macros/lang/lexer"
import { MACRO_PARSE_LIMITS } from "../../core/macros/limits"

function lex(source: string): Token[] {
	const lexer = new Lexer(source)
	const tokens: Token[] = []

	for (;;) {
		const t = lexer.next()

		tokens.push(t)

		if (t.kind === "eof") {
			return tokens
		}
	}
}

function kinds(source: string): string[] {
	return lex(source).map(t => (t.kind === "word" || t.kind === "op" || t.kind === "directive" ? `${t.kind}:${t.key}` : t.kind))
}

function lexError(source: string): MacroSyntaxError {
	try {
		lex(source)
	} catch (error) {
		if (error instanceof MacroSyntaxError) {
			return error
		}

		throw error
	}

	throw new Error("expected a syntax error")
}

// OLE serial of a date, for expectations.
function serial(year: number, month: number, day: number): number {
	return (Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86_400_000
}

describe("macro lexer", () => {
	it("normalizes names to lower-case keys and keeps the spelling", () => {
		const [t] = lex("MyVar")

		expect(t).toMatchObject({ kind: "word", key: "myvar", text: "MyVar", bracketed: false })
	})

	it("reads type characters, the bang operator and bracketed names", () => {
		expect(
			lex("a% b& c! d# e@ f$ g^")
				.filter(t => t.kind === "word")
				.map(t => t.suffix)
		).toEqual(["%", "&", "!", "#", "@", "$", "^"])
		expect(kinds("rs!Field")).toEqual(["word:rs", "op:!", "word:field", "newline", "eof"])
		expect(kinds("x^2")).toEqual(["word:x", "op:^", "number", "newline", "eof"])
		expect(kinds("a&b")).toEqual(["word:a", "op:&", "word:b", "newline", "eof"])
		expect(lex("[Sheet1!A1:B2]")[0]).toMatchObject({ kind: "word", text: "Sheet1!A1:B2", bracketed: true })
	})

	it("reads & and ^ as type characters before a character no operand starts with", () => {
		const suffixes = (source: string) =>
			lex(source)
				.filter(t => t.kind === "word" || t.kind === "number")
				.map(t => t.suffix)

		expect(kinds("Debug.Print n&; 1")).toEqual(["word:debug", "op:.", "word:print", "word:n", "op:;", "number", "newline", "eof"])
		expect(suffixes("n&; 5&; &HFF&; n^; 5&' note")).toEqual(["&", "&", "&", "^", "&"])
		expect(suffixes("a&*2 b&/2 c&\\2 d&^2 e&<1 f&>1")).toEqual([
			"&",
			undefined,
			"&",
			undefined,
			"&",
			undefined,
			"&",
			undefined,
			"&",
			undefined,
			"&",
			undefined
		])
		// An operand of & may start with a sign: these stay concatenations.
		expect(kinds("a&-1")).toEqual(["word:a", "op:&", "op:-", "number", "newline", "eof"])
		expect(kinds("a&+b")).toEqual(["word:a", "op:&", "op:+", "word:b", "newline", "eof"])
	})

	it("types number literals like VBA", () => {
		const values = (source: string) =>
			lex(source)
				.filter(t => t.kind === "number")
				.map(t => [t.value, t.numberType])

		expect(values("1 32767 32768 2147483648 1.5 1E3 2D2 .5")).toEqual([
			[1, "integer"],
			[32767, "integer"],
			[32768, "long"],
			[2147483647 + 1, "double"],
			[1.5, "double"],
			[1000, "double"],
			[200, "double"],
			[0.5, "double"]
		])
		expect(values("5% 5& 5! 5# 5@ 5^")).toEqual([
			[5, "integer"],
			[5, "long"],
			[5, "single"],
			[5, "double"],
			[5, "currency"],
			[5, "longlong"]
		])
		expect(values("&HFFFF &HFFFF& &H8000 &H10000 &HFFFFFFFF &O17 &HFFFFFFFFFFFFFFFF^")).toEqual([
			[-1, "integer"],
			[65535, "long"],
			[-32768, "integer"],
			[65536, "long"],
			[-1, "long"],
			[15, "integer"],
			[-1, "longlong"]
		])
		expect(lexError("x = 40000%").message).toBe("Overflow")
		expect(lexError("x = &H100000000").message).toBe("Overflow")
		expect(lexError("x = &H7FFFFFFFFFFFFFFF^").message).toBe("Overflow")
		expect(lexError("x = 1E400").message).toBe("Overflow")
	})

	it("decodes strings with doubled quotes", () => {
		expect(lex('"say ""hi"""')[0]).toMatchObject({ kind: "string", text: 'say "hi"' })
		expect(lexError('x = "open').message).toBe("Unterminated string")
	})

	it("reads date literals as OLE serials", () => {
		expect(lex("#1/2/2020#")[0]).toMatchObject({ kind: "date", value: serial(2020, 1, 2) })
		expect(parseDateLiteral("2020-01-02")).toBe(serial(2020, 1, 2))
		expect(parseDateLiteral("12/31/1899 6:00:00 AM")).toBe(1.25)
		expect(parseDateLiteral("12/29/1899 6:00:00 AM")).toBe(-1.25)
		expect(parseDateLiteral("10:30:00 PM")).toBeCloseTo(22.5 / 24, 12)
		expect(parseDateLiteral("12:00 AM")).toBe(0)
		expect(parseDateLiteral("1/1/29")).toBe(serial(2029, 1, 1))
		expect(parseDateLiteral("1/1/30")).toBe(serial(1930, 1, 1))
		expect(parseDateLiteral("2/29/2023")).toBeUndefined()
		expect(parseDateLiteral("13/1/2020")).toBeUndefined()
		expect(parseDateLiteral("25:00")).toBeUndefined()
		expect(parseDateLiteral("5")).toBeUndefined()
		expect(lexError("x = #2/30/2020#").message).toBe("Invalid date literal")
		// A "#" without a closing one is a file number.
		expect(kinds("Input(1, #f)")).toContain("op:#")
	})

	it("reads directives only at the start of a line", () => {
		expect(kinds("#If VBA7 Then\n#Else\n#End If")).toEqual([
			"directive:if",
			"word:vba7",
			"word:then",
			"newline",
			"directive:else",
			"newline",
			"directive:end",
			"word:if",
			"newline",
			"eof"
		])
	})

	it("skips comments, Rem and blank lines", () => {
		expect(kinds("a ' note\n\n\nRem whole line\nb: Rem tail\nIf x Then Rem c")).toEqual([
			"word:a",
			"newline",
			"word:b",
			"op::",
			"newline",
			"word:if",
			"word:x",
			"word:then",
			"newline",
			"eof"
		])
		// Remark is a name, not Rem.
		expect(kinds("Remark = 1")[0]).toBe("word:remark")
		// A comment ending in " _" continues on the next line.
		expect(kinds("a ' note _\nstill comment\nb")).toEqual(["word:a", "newline", "word:b", "newline", "eof"])
	})

	it("joins continued lines and flags the token after a continuation", () => {
		const tokens = lex("x = a _\n  + b")

		expect(tokens.map(t => t.kind)).toEqual(["word", "op", "word", "op", "word", "newline", "eof"])
		expect(tokens[3]).toMatchObject({ key: "+", spaceBefore: true, afterContinuation: true, line: 2, col: 3 })
		expect(tokens[4]?.afterContinuation).toBe(false)
	})

	it("joins a continued line without a blank before the underscore", () => {
		expect(kinds('x = "a" &_\n"b"')).toEqual(kinds('x = "a" & _\n"b"'))
		expect(kinds("Foo 1,_\r\n2")).toEqual(kinds("Foo 1, _\r\n2"))
		expect(kinds("Foo(_ \n1)_\n+ [a]_\n+ 2")).toEqual(kinds("Foo( _\n1) _\n+ [a] _\n+ 2"))
		expect(lex("x = a +_\nb")[4]).toMatchObject({ key: "b", spaceBefore: true, afterContinuation: true, line: 2, col: 1 })
		// An underscore that ends a name belongs to the name.
		expect(kinds("foo_\nbar")).toEqual(["word:foo_", "newline", "word:bar", "newline", "eof"])
		// A comment still needs the blank.
		expect(kinds("a ' note_\nb")).toEqual(["word:a", "newline", "word:b", "newline", "eof"])
		expect(lexError("x = 1" + " +_\n1".repeat(MACRO_PARSE_LIMITS.continuationsPerLine + 1)).message).toBe("Too many line continuations")

		const skipped = new Lexer("Print #1, a,_\nb: c")

		skipped.next()
		skipped.skipStatementRaw()
		expect(skipped.next().key).toBe(":")
	})

	it("reads names that start with an underscore", () => {
		expect(lex("__proto__ = 1")[0]).toMatchObject({ kind: "word", key: "__proto__", text: "__proto__", bracketed: false })
		expect(kinds("obj._Get(_x1)")).toEqual(["word:obj", "op:.", "word:_get", "op:(", "word:_x1", "op:)", "newline", "eof"])
		expect(kinds("a&_b")).toEqual(["word:a", "op:&", "word:_b", "newline", "eof"])
		expect(kinds("x = _\n_y")).toEqual(["word:x", "op:=", "word:_y", "newline", "eof"])
		expect(lexError("_".repeat(MACRO_PARSE_LIMITS.identifierChars + 1)).message).toBe("Identifier too long")
		// The names an action may call stay the ones VBA can store.
		expect(isMacroIdentifier("_x")).toBe(false)

		// `_Else` is a name inside skipped operands too, not the `Else` keyword.
		const skipped = new Lexer("Print #1, _Else, x Else y")

		skipped.next()
		skipped.skipStatementRaw()
		expect(skipped.next()).toMatchObject({ key: "else", col: 20 })
	})

	it("caps continuations per logical line", () => {
		const ok = "x = 1" + " _\n+ 1".repeat(MACRO_PARSE_LIMITS.continuationsPerLine)

		expect(() => lex(ok)).not.toThrow()

		const error = lexError("x = 1" + " _\n+ 1".repeat(MACRO_PARSE_LIMITS.continuationsPerLine + 1))

		expect(error.message).toBe("Too many line continuations")
		expect(error.line).toBe(MACRO_PARSE_LIMITS.continuationsPerLine + 1)
		// The hostile sample: 10^4 nested continuations stop at the cap, not at the end.
		expect(lexError("x = 1" + " _\n".repeat(10_000)).message).toBe("Too many line continuations")
	})

	it("caps the logical line length", () => {
		const half = Math.floor(MACRO_PARSE_LIMITS.logicalLineChars / 2)

		expect(lexError(`x = "${"a".repeat(half)}" _\n& "${"b".repeat(half)}"`).message).toBe("Line too long")
		expect(lexError(`' ${"c".repeat(MACRO_PARSE_LIMITS.logicalLineChars)}`).message).toBe("Line too long")
		expect(() => lex(`x = "${"a".repeat(MACRO_PARSE_LIMITS.logicalLineChars - 10)}"`)).not.toThrow()
	})

	it("caps identifier length before keeping the name", () => {
		expect(() => lex("a".repeat(MACRO_PARSE_LIMITS.identifierChars))).not.toThrow()
		expect(lexError("a".repeat(MACRO_PARSE_LIMITS.identifierChars + 1)).message).toBe("Identifier too long")
		expect(lexError(`[${"a".repeat(MACRO_PARSE_LIMITS.identifierChars + 1)}]`).message).toBe("Identifier too long")
		// The hostile 1 MB identifier fails at the cap.
		expect(lexError("x".repeat(1 << 20)).col).toBe(1)
	})

	it("caps tokens per module", () => {
		const lines = Math.ceil(MACRO_PARSE_LIMITS.tokensPerModule / 9) + 1
		const source = "a = b + c: d = e + f\n".repeat(lines)

		expect(lexError(source).message).toBe("Module too large")
	})

	it("refuses characters outside the language", () => {
		expect(lexError("x = 1 ? 2").message).toBe("Invalid character")
		expect(lexError("x = a\u0000").message).toBe("Invalid character")
		expect(lexError("x = 1 _ 2").message).toBe("Invalid character")
		expect(lexError("x = _\t' note").message).toBe("Invalid character")
		expect(lexError("[a\nb]").message).toBe("Invalid bracketed name")
	})

	it("reports 1-based lines and columns", () => {
		const tokens = lex("Sub A()\r\n\tx = 1\rEnd Sub")
		const x = tokens.find(t => t.key === "x")
		const end = tokens.find(t => t.key === "end")

		expect(x).toMatchObject({ line: 2, col: 2, lineStart: true })
		expect(end).toMatchObject({ line: 3, col: 1 })
		expect(lexError("x = 1\n  y = $").col).toBe(7)
		expect(lexError("x = 1\n  y = $").line).toBe(2)
	})

	it("skips a refused statement's operands without tokenizing them", () => {
		const lexer = new Lexer('Print #1, a#, "x: Else" : y\nz')

		expect(lexer.next().key).toBe("print")
		lexer.skipStatementRaw()
		expect(lexer.next().key).toBe(":")
		expect(lexer.next().key).toBe("y")

		const single = new Lexer("Close #1 Else y")

		single.next()
		single.skipStatementRaw()
		expect(single.next().key).toBe("else")
	})

	it("enforces the line cap while skipping refused operands", () => {
		const skipError = (source: string): MacroSyntaxError => {
			const lexer = new Lexer(source)

			lexer.next()

			try {
				lexer.skipStatementRaw()
			} catch (error) {
				if (error instanceof MacroSyntaxError) {
					return error
				}

				throw error
			}

			throw new Error("expected a syntax error")
		}

		// Fails at the cap, not after scanning the whole line.
		for (const operand of ["[", "a ", "#1", "[a", '"x']) {
			const error = skipError(`Print ${operand.repeat(MACRO_PARSE_LIMITS.logicalLineChars)}`)

			expect(error.message).toBe("Line too long")
			expect(error.col).toBe(MACRO_PARSE_LIMITS.logicalLineChars + 2)
		}

		// One unbroken identifier stops at the identifier cap, the same as the main lexer.
		const word = skipError(`Print ${"a".repeat(MACRO_PARSE_LIMITS.logicalLineChars + 10)}`)

		expect(word.message).toBe("Identifier too long")
		expect(word.col).toBe(7)

		const nested = new Lexer("Print #1, [[Else]: y")

		nested.next()
		nested.skipStatementRaw()
		expect(nested.next().key).toBe(":")
	})
})
