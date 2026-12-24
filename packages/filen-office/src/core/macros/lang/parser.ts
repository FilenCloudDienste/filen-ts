import { MACRO_PARSE_LIMITS, MACRO_PROJECT_LIMITS } from "../limits"
import type {
	Argument,
	ArrayBound,
	BinaryOperator,
	CaseClause,
	CaseTest,
	ComparisonOperator,
	ConditionalBlock,
	ConditionalBranch,
	ConditionalConstant,
	ConstantDeclaration,
	ConstantDeclarator,
	DeclarationScope,
	EnumMember,
	Expr,
	IfBranch,
	LetterRange,
	LoopCondition,
	ModuleAst,
	ModuleItem,
	Parameter,
	PrintItem,
	ProcedureKind,
	ReDimTarget,
	Statement,
	TypeMember,
	TypeRef,
	TypeSuffix,
	VariableDeclaration,
	VariableDeclarator,
	Visibility
} from "./ast"
import { Lexer, MacroSyntaxError, type Token, type TokenBudget } from "./lexer"

// Recursive-descent parser for one VBA or StarBasic module. Blocks and
// expressions share one explicit nesting counter capped at MACRO_PARSE_LIMITS.nesting, so the JS stack stays
// bounded whatever the source. A module either parses completely or yields one positioned syntax error; the module
// is then not runnable (the resolver applies the static refusals to a parsed module). The parser never evaluates
// anything and never uses source text as a JS property key.

export interface MacroParseError {
	readonly module: string
	readonly message: string
	readonly line: number
	readonly col: number
}

export type MacroParseResult = { readonly ok: true; readonly module: ModuleAst } | { readonly ok: false; readonly error: MacroParseError }

// Modules of one project pass the same budget, so their tokens are capped together.
export function parseModule(source: string, moduleName: string, project?: TokenBudget): MacroParseResult {
	try {
		if (source.length > MACRO_PROJECT_LIMITS.sourcePerModule) {
			throw new MacroSyntaxError("Module too large", 1, 1)
		}

		return { ok: true, module: new Parser(source, moduleName, project).parseModule() }
	} catch (error) {
		if (error instanceof MacroSyntaxError) {
			return { ok: false, error: { module: moduleName, message: error.message, line: error.line, col: error.col } }
		}

		throw error
	}
}

// Words that can never be a plain name. Bracketed names (`[Next]`) and member names after "." or "!" may be any word.
const RESERVED: ReadonlySet<string> = new Set([
	"addressof",
	"and",
	"as",
	"byref",
	"byval",
	"call",
	"case",
	"const",
	"declare",
	"dim",
	"do",
	"each",
	"else",
	"elseif",
	"empty",
	"end",
	"endif",
	"enum",
	"eqv",
	"erase",
	"exit",
	"false",
	"for",
	"friend",
	"function",
	"global",
	"gosub",
	"goto",
	"if",
	"imp",
	"implements",
	"in",
	"is",
	"let",
	"like",
	"loop",
	"lset",
	"me",
	"mod",
	"new",
	"next",
	"not",
	"nothing",
	"null",
	"on",
	"option",
	"optional",
	"or",
	"paramarray",
	"preserve",
	"private",
	"property",
	"public",
	"raiseevent",
	"redim",
	"resume",
	"rset",
	"select",
	"set",
	"static",
	"stop",
	"sub",
	"then",
	"to",
	"true",
	"type",
	"typeof",
	"until",
	"wend",
	"while",
	"with",
	"withevents",
	"xor"
])

// File I/O statements whose operands are skipped unparsed (error 70 at run time). Labels never use these words.
const FILE_WORDS: ReadonlySet<string> = new Set([
	"open",
	"close",
	"print",
	"write",
	"input",
	"get",
	"put",
	"seek",
	"lock",
	"unlock",
	"width",
	"name",
	"line",
	"reset"
])

// Statements that are file I/O only when "#" follows (`Print #1, x`); otherwise they are ordinary names.
const HASH_FILE_WORDS: ReadonlySet<string> = new Set(["print", "write", "input", "width"])

// Statements whose "#" is optional (`Get 1, , x`): file I/O unless the word is used as an ordinary name.
const OPTIONAL_HASH_FILE_WORDS: ReadonlySet<string> = new Set(["get", "put", "seek", "lock", "unlock"])

// A character after a statement-start word that makes it an ordinary use of the word (`x = …`, `x.y`, `x(…)`,
// `x!y`) or ends the statement (`:`, a comment, the end of the line or of the source).
function isOrdinaryUseChar(c: number): boolean {
	return c === 0x3d || c === 0x2e || c === 0x28 || c === 0x21 || isStatementEndChar(c)
}

function isStatementEndChar(c: number): boolean {
	return c === 0x3a || c === 0x27 || c === 0x0a || c === 0x0d || Number.isNaN(c)
}

const DEF_TYPES: ReadonlySet<string> = new Set([
	"defbool",
	"defbyte",
	"defint",
	"deflng",
	"deflnglng",
	"deflngptr",
	"defcur",
	"defsng",
	"defdbl",
	"defdec",
	"defdate",
	"defstr",
	"defobj",
	"defvar"
])

const END_BLOCKS: ReadonlySet<string> = new Set(["if", "sub", "function", "property", "select", "with", "type", "enum"])

const MISPLACED: ReadonlyMap<string, string> = new Map([
	["next", "Next without For"],
	["loop", "Loop without Do"],
	["wend", "Wend without While"],
	["else", "Else without If"],
	["elseif", "ElseIf without If"],
	["endif", "End If without block If"],
	["case", "Case without Select Case"]
])

const COMPARISON_OPERATORS: ReadonlySet<string> = new Set(["=", "<>", "<", ">", "<=", ">="])

// Binary precedence, higher binds tighter (VBA: ^, unary -, * /, \, Mod, + -, &, comparisons, Not, And, Or, Xor,
// Eqv, Imp).
const PREC_NOT = 6
const PREC_COMPARISON = 7
const PREC_NEGATION = 13
const PREC_POWER = 14

const OPERATOR_PRECEDENCE: ReadonlyMap<string, number> = new Map([
	["^", PREC_POWER],
	["*", 12],
	["/", 12],
	["\\", 11],
	["+", 9],
	["-", 9],
	["&", 8],
	["=", PREC_COMPARISON],
	["<>", PREC_COMPARISON],
	["<", PREC_COMPARISON],
	[">", PREC_COMPARISON],
	["<=", PREC_COMPARISON],
	[">=", PREC_COMPARISON]
])

const WORD_PRECEDENCE: ReadonlyMap<string, number> = new Map([
	["mod", 10],
	["like", PREC_COMPARISON],
	["is", PREC_COMPARISON],
	["and", 5],
	["or", 4],
	["xor", 3],
	["eqv", 2],
	["imp", 1]
])

interface Name {
	readonly name: string
	readonly key: string
	readonly suffix: TypeSuffix | undefined
	readonly line: number
	readonly col: number
}

type IsEnd = () => boolean

class Parser {
	private readonly lexer: Lexer
	private readonly moduleName: string
	private tok: Token
	private depth = 0
	// `Next j, i` closes several loops: the commas still owed to enclosing For statements.
	private pendingNext = 0
	// Inside a single-line If, where Else ends a statement and no statement may leave the line.
	private singleLine = 0

	constructor(source: string, moduleName: string, project: TokenBudget | undefined) {
		this.lexer = new Lexer(source, project)
		this.moduleName = moduleName
		this.tok = this.lexer.next()
	}

	parseModule(): ModuleAst {
		const items = this.parseModuleItems(() => false)

		if (this.tok.kind !== "eof") {
			this.fail("Unexpected directive")
		}

		return { name: this.moduleName, items }
	}

	// -----------------------------------------------------------------------------------------------------------
	// Token helpers

	private advance(): void {
		this.tok = this.lexer.next()
	}

	// The token n places after the current one.
	private peek(n: number): Token {
		return this.lexer.peek(n - 1)
	}

	private fail(message: string, at: Token = this.tok): never {
		throw new MacroSyntaxError(message, at.line, at.col)
	}

	private isWord(key: string, t: Token = this.tok): boolean {
		return t.kind === "word" && !t.bracketed && t.key === key
	}

	private isOp(key: string, t: Token = this.tok): boolean {
		return t.kind === "op" && t.key === key
	}

	private expectWord(key: string, message: string): void {
		if (!this.isWord(key)) {
			this.fail(message)
		}

		this.advance()
	}

	private expectOp(key: string, message: string): void {
		if (!this.isOp(key)) {
			this.fail(message)
		}

		this.advance()
	}

	private enter(): void {
		this.depth++

		if (this.depth > MACRO_PARSE_LIMITS.nesting) {
			this.fail("Too deeply nested")
		}
	}

	private leave(): void {
		this.depth--
	}

	private atStatementEnd(): boolean {
		const t = this.tok

		return t.kind === "newline" || t.kind === "eof" || this.isOp(":") || (this.singleLine > 0 && this.isWord("else"))
	}

	private endStatement(): void {
		const t = this.tok

		if (t.kind === "newline" || this.isOp(":")) {
			this.refuseLineEnd()
			this.advance()

			return
		}

		if (t.kind === "eof" || (this.singleLine > 0 && this.isWord("else"))) {
			return
		}

		this.fail("Expected end of statement")
	}

	private skipSeparators(): void {
		while (this.tok.kind === "newline" || this.isOp(":")) {
			this.refuseLineEnd()
			this.advance()
		}
	}

	// A loop, With or Select after Then has to close on the same logical line.
	private refuseLineEnd(): void {
		if (this.singleLine > 0 && this.tok.kind === "newline") {
			this.fail("Multi-line block inside a single-line If")
		}
	}

	// Discards the rest of the statement unparsed (refused statements whose operands are never evaluated).
	private skipRest(): void {
		while (!this.atStatementEnd() && this.lexer.hasLookahead()) {
			this.advance()
		}

		if (this.atStatementEnd()) {
			return
		}

		this.lexer.skipStatementRaw()
		this.advance()
	}

	// The first character after the current token, without scanning further tokens.
	private nextChar(): number {
		if (this.lexer.hasLookahead()) {
			const t = this.peek(1)

			return t.kind === "op" ? t.key.charCodeAt(0) : t.kind === "date" ? 0x23 : 0x41
		}

		return this.lexer.rawNextChar()
	}

	private isEndOf(key: string): boolean {
		if (key === "if" && this.isWord("endif")) {
			return true
		}

		return this.isWord("end") && this.isWord(key, this.peek(1))
	}

	private consumeEnd(key: string, message: string): Token {
		const t = this.tok

		if (key === "if" && this.isWord("endif")) {
			this.advance()

			return t
		}

		this.expectWord("end", message)
		this.expectWord(key, message)

		return t
	}

	private isBranchDirective(): boolean {
		const t = this.tok

		return t.kind === "directive" && (t.key === "elseif" || t.key === "else" || t.key === "end" || t.key === "endif")
	}

	// -----------------------------------------------------------------------------------------------------------
	// Names and types

	private isPlainName(t: Token = this.tok): boolean {
		return t.kind === "word" && (t.bracketed || !RESERVED.has(t.key))
	}

	// A declared name, with a type character written as `Name&(`, which the lexer reads as an operator.
	private parseDeclName(what: string): Name {
		const t = this.tok

		if (!this.isPlainName()) {
			this.fail(`Expected ${what}`)
		}

		this.advance()

		let suffix = t.suffix

		if (suffix === undefined && !this.tok.spaceBefore && (this.isOp("&") || this.isOp("^") || this.isOp("!"))) {
			suffix = this.tok.key === "&" ? "&" : this.tok.key === "^" ? "^" : "!"
			this.advance()
		}

		return { name: t.text, key: t.key, suffix, line: t.line, col: t.col }
	}

	// A member name after "." or "!": any word, keywords included (`.End`, `.Select`, `.Type`).
	private parseMemberName(): Name {
		const t = this.tok

		if (t.kind !== "word") {
			this.fail("Expected member name")
		}

		this.advance()

		return { name: t.text, key: t.key, suffix: t.suffix, line: t.line, col: t.col }
	}

	private parseTypeRef(allowArray: boolean): TypeRef {
		const t = this.tok

		if (!this.isPlainName()) {
			this.fail("Expected type name")
		}

		let name = t.text
		let key = t.key

		this.advance()

		while (this.isOp(".") && !this.tok.spaceBefore) {
			this.advance()

			const part = this.parseMemberName()

			name += "." + part.name
			key += "." + part.key
		}

		let stringLength: Expr | undefined

		if (key === "string" && this.isOp("*")) {
			// `New String * New String * …` recurses through here, so it counts against the nesting cap.
			this.enter()
			this.advance()
			stringLength = this.parseUnary()
			this.leave()
		}

		let array = false

		if (allowArray && this.isOp("(") && this.isOp(")", this.peek(1))) {
			this.advance()
			this.advance()
			array = true
		}

		return { name, key, stringLength, array, line: t.line, col: t.col }
	}

	private parseLabelRef(): string {
		const t = this.tok

		if (
			t.kind === "number" &&
			t.suffix === undefined &&
			(t.numberType === "integer" || t.numberType === "long") &&
			/^\d+$/.test(t.text)
		) {
			this.advance()

			return String(t.value)
		}

		if (this.isPlainName()) {
			this.advance()

			return t.key
		}

		return this.fail("Expected label")
	}

	// -----------------------------------------------------------------------------------------------------------
	// Module level

	private parseModuleItems(isEnd: IsEnd): ModuleItem[] {
		const items: ModuleItem[] = []

		for (;;) {
			this.skipSeparators()

			if (this.tok.kind === "eof" || this.isBranchDirective() || isEnd()) {
				break
			}

			// `Attribute VB_Name = "…"` lines left in the source carry no code.
			if (this.tok.lineStart && this.isWord("attribute")) {
				this.skipRest()

				continue
			}

			items.push(this.parseModuleItem())
			this.endStatement()
		}

		return items
	}

	private parseModuleItem(): ModuleItem {
		const t = this.tok

		if (t.kind === "directive") {
			if (t.key === "if") {
				return this.parseConditional<ModuleItem>(isEnd => this.parseModuleItems(isEnd))
			}

			if (t.key === "const") {
				return this.parseConditionalConstant()
			}

			return this.fail("Unexpected directive")
		}

		if (t.kind !== "word" || t.bracketed) {
			return this.fail("Invalid outside procedure")
		}

		if (t.key === "option") {
			return this.parseOption()
		}

		if (t.key === "implements") {
			this.advance()

			return { type: "implements", typeName: this.parseTypeRef(false), line: t.line, col: t.col }
		}

		if (DEF_TYPES.has(t.key)) {
			return this.parseDefType()
		}

		let visibility: Visibility | undefined

		if (t.key === "public" || t.key === "private" || t.key === "friend" || t.key === "global") {
			visibility = t.key
			this.advance()
		}

		let isStatic = false

		if (this.isWord("static")) {
			this.advance()
			isStatic = true

			if (!this.isWord("sub") && !this.isWord("function") && !this.isWord("property")) {
				this.fail("Invalid outside procedure")
			}
		}

		const k = this.tok

		if (this.isWord("sub") || this.isWord("function") || this.isWord("property")) {
			return this.parseProcedure(t, visibility, isStatic)
		}

		if (this.isWord("declare")) {
			return this.parseDeclare(t, visibility)
		}

		if (this.isWord("type")) {
			return this.parseTypeDeclaration(t, visibility)
		}

		if (this.isWord("enum")) {
			return this.parseEnumDeclaration(t, visibility)
		}

		if (this.isWord("const")) {
			this.advance()

			return this.parseConstants(t, visibility ?? "dim")
		}

		// StarBasic has variables named Event.
		if (this.isWord("event") && this.isPlainName(this.peek(1))) {
			this.advance()

			const name = this.parseDeclName("event name")
			const params = this.isOp("(") ? this.parseParameters() : []

			return { type: "event", visibility, name: name.name, key: name.key, params, line: t.line, col: t.col }
		}

		if (this.isWord("dim")) {
			this.advance()

			return this.parseVariables(t, visibility ?? "dim")
		}

		if (visibility !== undefined && (this.isPlainName() || this.isWord("withevents"))) {
			return this.parseVariables(t, visibility)
		}

		return this.fail("Invalid outside procedure", k)
	}

	private parseOption(): ModuleItem {
		const t = this.tok

		this.advance()

		const o = this.tok

		if (o.kind !== "word") {
			this.fail("Expected option")
		}

		this.advance()

		let value: string | undefined
		const v = this.tok

		if (v.kind === "word") {
			value = v.key
			this.advance()
		} else if (v.kind === "number") {
			value = String(v.value)
			this.advance()
		}

		return { type: "option", option: o.key, value, line: t.line, col: t.col }
	}

	private parseDefType(): ModuleItem {
		const t = this.tok

		this.advance()

		const ranges: LetterRange[] = []
		const letter = (): string => {
			const l = this.tok

			if (l.kind !== "word" || l.bracketed || l.key.length !== 1 || l.key < "a" || l.key > "z") {
				this.fail("Expected letter")
			}

			this.advance()

			return l.key
		}

		for (;;) {
			const from = letter()
			let to = from

			if (this.isOp("-")) {
				this.advance()
				to = letter()
			}

			ranges.push({ from, to })

			if (!this.isOp(",")) {
				break
			}

			this.advance()
		}

		return { type: "defType", keyword: t.key, ranges, line: t.line, col: t.col }
	}

	private parseProcedure(start: Token, visibility: Visibility | undefined, isStatic: boolean): ModuleItem {
		const word = this.tok.key
		let kind: ProcedureKind = word === "sub" ? "sub" : "function"

		this.advance()

		if (word === "property") {
			if (this.isWord("get")) {
				kind = "propertyGet"
			} else if (this.isWord("let")) {
				kind = "propertyLet"
			} else if (this.isWord("set")) {
				kind = "propertySet"
			} else {
				this.fail("Expected Get, Let or Set")
			}

			this.advance()
		}

		const name = this.parseDeclName("procedure name")
		const params = this.isOp("(") ? this.parseParameters() : []
		let returnType: TypeRef | undefined

		if (this.isWord("as")) {
			this.advance()
			returnType = this.parseTypeRef(true)
		}

		this.endStatement()

		const endMessage = word === "sub" ? "Expected End Sub" : word === "function" ? "Expected End Function" : "Expected End Property"
		const body = this.parseBlock(() => this.isEndOf(word))

		if (this.pendingNext > 0) {
			this.fail("Next without For")
		}

		const end = this.consumeEnd(word, endMessage)

		return {
			type: "procedure",
			kind,
			visibility,
			isStatic,
			name: name.name,
			key: name.key,
			suffix: name.suffix,
			params,
			returnType,
			body,
			endLine: end.line,
			line: start.line,
			col: start.col
		}
	}

	private parseParameters(): Parameter[] {
		this.advance()

		const params: Parameter[] = []

		if (this.isOp(")")) {
			this.advance()

			return params
		}

		this.enter()

		for (;;) {
			const t = this.tok
			let optional = false
			let passing: Parameter["passing"]
			let paramArray = false

			if (this.isWord("optional")) {
				optional = true
				this.advance()
			}

			if (this.isWord("byval") || this.isWord("byref")) {
				passing = this.tok.key === "byval" ? "byVal" : "byRef"
				this.advance()
			}

			if (this.isWord("paramarray")) {
				paramArray = true
				this.advance()
			}

			const name = this.parseDeclName("parameter name")
			let array = false

			if (this.isOp("(")) {
				this.advance()
				this.expectOp(")", "Expected )")
				array = true
			}

			let asType: TypeRef | undefined

			if (this.isWord("as")) {
				this.advance()
				asType = this.parseTypeRef(false)
			}

			let defaultValue: Expr | undefined

			if (this.isOp("=")) {
				this.advance()
				defaultValue = this.parseExpression()
			}

			params.push({
				name: name.name,
				key: name.key,
				suffix: name.suffix,
				passing,
				optional,
				paramArray,
				array,
				asType,
				defaultValue,
				line: t.line,
				col: t.col
			})

			if (!this.isOp(",")) {
				break
			}

			this.advance()
		}

		this.expectOp(")", "Expected )")
		this.leave()

		return params
	}

	private parseDeclare(start: Token, visibility: Visibility | undefined): ModuleItem {
		this.advance()

		if (this.isWord("ptrsafe")) {
			this.advance()
		}

		if (!this.isWord("sub") && !this.isWord("function")) {
			this.fail("Expected Sub or Function")
		}

		this.advance()

		const name = this.parseDeclName("procedure name")

		this.expectWord("lib", "Expected Lib")

		const lib = this.tok

		if (lib.kind !== "string") {
			this.fail("Expected library name")
		}

		this.advance()

		let alias: string | undefined

		if (this.isWord("alias")) {
			this.advance()

			const a = this.tok

			if (a.kind !== "string") {
				this.fail("Expected alias")
			}

			alias = a.text
			this.advance()
		}

		this.skipRest()

		return { type: "declare", visibility, name: name.name, key: name.key, lib: lib.text, alias, line: start.line, col: start.col }
	}

	private parseTypeDeclaration(start: Token, visibility: Visibility | undefined): ModuleItem {
		this.advance()

		const name = this.parseDeclName("type name")
		const members: TypeMember[] = []

		this.endStatement()
		this.enter()

		for (;;) {
			this.skipSeparators()

			if (this.isEndOf("type")) {
				break
			}

			if (this.tok.kind === "eof") {
				this.fail("Expected End Type")
			}

			// A keyword names a member when its type follows (`Type As String`).
			const keyword = this.tok.kind === "word" && !this.isPlainName() && this.isWord("as", this.peek(1))
			const member = keyword ? this.parseMemberName() : this.parseDeclName("member name")
			let bounds: ArrayBound[] | undefined
			let asType: TypeRef | undefined

			if (this.isOp("(")) {
				bounds = this.parseBounds()
			}

			if (this.isWord("as")) {
				this.advance()
				asType = this.parseTypeRef(false)
			}

			members.push({ name: member.name, key: member.key, bounds, asType, line: member.line, col: member.col })
			this.endStatement()
		}

		this.leave()
		this.consumeEnd("type", "Expected End Type")

		return { type: "typeDecl", visibility, name: name.name, key: name.key, members, line: start.line, col: start.col }
	}

	private parseEnumDeclaration(start: Token, visibility: Visibility | undefined): ModuleItem {
		this.advance()

		const name = this.parseDeclName("enum name")
		const members: EnumMember[] = []

		this.endStatement()
		this.enter()

		for (;;) {
			this.skipSeparators()

			if (this.isEndOf("enum")) {
				break
			}

			if (this.tok.kind === "eof") {
				this.fail("Expected End Enum")
			}

			const member = this.parseDeclName("member name")
			let value: Expr | undefined

			if (this.isOp("=")) {
				this.advance()
				value = this.parseExpression()
			}

			members.push({ name: member.name, key: member.key, value, line: member.line, col: member.col })
			this.endStatement()
		}

		this.leave()
		this.consumeEnd("enum", "Expected End Enum")

		return { type: "enumDecl", visibility, name: name.name, key: name.key, members, line: start.line, col: start.col }
	}

	private parseConditional<T>(parseBody: (isEnd: IsEnd) => T[]): ConditionalBlock<T> {
		const start = this.tok
		const branches: ConditionalBranch<T>[] = []
		const isEnd = (): boolean => this.isBranchDirective()

		this.enter()
		this.advance()

		let cond: Expr | undefined = this.parseExpression()

		this.expectWord("then", "Expected Then")

		let branchTok = start

		for (;;) {
			branches.push({ cond, body: parseBody(isEnd), line: branchTok.line, col: branchTok.col })

			const t = this.tok

			if (t.kind !== "directive") {
				this.fail("Expected #End If")
			}

			if (t.key === "elseif") {
				if (cond === undefined) {
					this.fail("Expected #End If")
				}

				branchTok = t
				this.advance()
				cond = this.parseExpression()
				this.expectWord("then", "Expected Then")

				continue
			}

			if (t.key === "else") {
				if (cond === undefined) {
					this.fail("Expected #End If")
				}

				branchTok = t
				this.advance()
				cond = undefined

				continue
			}

			if (t.key === "end") {
				this.advance()
				this.expectWord("if", "Expected #End If")

				break
			}

			if (t.key === "endif") {
				this.advance()

				break
			}

			this.fail("Expected #End If")
		}

		this.leave()

		return { type: "conditional", branches, line: start.line, col: start.col }
	}

	private parseConditionalConstant(): ConditionalConstant {
		const t = this.tok

		this.advance()

		const name = this.parseDeclName("constant name")

		this.expectOp("=", "Expected =")

		return { type: "conditionalConstant", name: name.name, key: name.key, value: this.parseExpression(), line: t.line, col: t.col }
	}

	// -----------------------------------------------------------------------------------------------------------
	// Declarations (module level and in procedures)

	private parseVariables(start: Token, scope: DeclarationScope): VariableDeclaration {
		const variables: VariableDeclarator[] = []

		for (;;) {
			let withEvents = false

			if (this.isWord("withevents")) {
				withEvents = true
				this.advance()
			}

			const name = this.parseDeclName("variable name")
			let bounds: ArrayBound[] | undefined
			let asType: TypeRef | undefined
			let isNew = false

			if (this.isOp("(")) {
				bounds = this.parseBounds()
			}

			if (this.isWord("as")) {
				this.advance()

				if (this.isWord("new")) {
					isNew = true
					this.advance()
				}

				asType = this.parseTypeRef(false)
			}

			variables.push({
				name: name.name,
				key: name.key,
				suffix: name.suffix,
				bounds,
				asType,
				isNew,
				withEvents,
				line: name.line,
				col: name.col
			})

			if (!this.isOp(",")) {
				break
			}

			this.advance()
		}

		return { type: "variables", scope, variables, line: start.line, col: start.col }
	}

	private parseConstants(start: Token, scope: DeclarationScope): ConstantDeclaration {
		const constants: ConstantDeclarator[] = []

		for (;;) {
			const name = this.parseDeclName("constant name")
			let asType: TypeRef | undefined

			if (this.isWord("as")) {
				this.advance()
				asType = this.parseTypeRef(false)
			}

			this.expectOp("=", "Expected =")
			constants.push({
				name: name.name,
				key: name.key,
				suffix: name.suffix,
				asType,
				value: this.parseExpression(),
				line: name.line,
				col: name.col
			})

			if (!this.isOp(",")) {
				break
			}

			this.advance()
		}

		return { type: "constants", scope, constants, line: start.line, col: start.col }
	}

	// `(…)` of array bounds: `(10)`, `(1 To 10, 0 To 3)`, or `()` for a dynamic array.
	private parseBounds(): ArrayBound[] {
		this.advance()

		const bounds: ArrayBound[] = []

		if (this.isOp(")")) {
			this.advance()

			return bounds
		}

		this.enter()

		for (;;) {
			const first = this.parseExpression()

			if (this.isWord("to")) {
				this.advance()
				bounds.push({ lower: first, upper: this.parseExpression() })
			} else {
				bounds.push({ lower: undefined, upper: first })
			}

			if (!this.isOp(",")) {
				break
			}

			this.advance()
		}

		this.expectOp(")", "Expected )")
		this.leave()

		return bounds
	}

	// -----------------------------------------------------------------------------------------------------------
	// Statements

	private parseBlock(isEnd: IsEnd): Statement[] {
		const body: Statement[] = []

		this.enter()

		for (;;) {
			this.skipSeparators()

			if (this.tok.kind === "eof" || this.pendingNext > 0 || this.isBranchDirective() || isEnd()) {
				break
			}

			if (this.tok.lineStart && this.isWord("attribute")) {
				this.skipRest()

				continue
			}

			const label = this.parseLabel()

			if (label !== undefined) {
				body.push(label)

				continue
			}

			body.push(this.parseStatement())

			if (this.pendingNext === 0) {
				this.endStatement()
			}
		}

		this.leave()

		return body
	}

	// `name:` or a line number at the start of a line.
	private parseLabel(): Statement | undefined {
		const t = this.tok

		if (!t.lineStart) {
			return undefined
		}

		if (t.kind === "number") {
			const key = this.parseLabelRef()

			if (this.isOp(":")) {
				this.advance()
			}

			return { type: "label", name: t.text, key, line: t.line, col: t.col }
		}

		if (
			t.kind === "word" &&
			!t.bracketed &&
			!RESERVED.has(t.key) &&
			!FILE_WORDS.has(t.key) &&
			t.key !== "attribute" &&
			this.isOp(":", this.peek(1))
		) {
			this.advance()
			this.advance()

			return { type: "label", name: t.text, key: t.key, line: t.line, col: t.col }
		}

		return undefined
	}

	private parseStatement(): Statement {
		const t = this.tok

		if (t.kind === "directive") {
			if (t.key === "if") {
				return this.parseConditional<Statement>(isEnd => this.parseBlock(isEnd))
			}

			if (t.key === "const") {
				return this.parseConditionalConstant()
			}

			return this.fail("Unexpected directive")
		}

		if (this.isOp(".") || this.isOp("!")) {
			return this.parseExpressionStatement()
		}

		if (t.kind !== "word") {
			return this.fail("Expected statement")
		}

		if (t.bracketed) {
			return this.parseExpressionStatement()
		}

		const refused = this.parseFileStatement()

		if (refused !== undefined) {
			return refused
		}

		switch (t.key) {
			case "dim":
				this.advance()

				return this.parseVariables(t, "dim")
			case "static":
				this.advance()

				return this.parseVariables(t, "static")
			case "const":
				this.advance()

				return this.parseConstants(t, "dim")
			case "redim":
				return this.parseReDim()
			case "erase":
				return this.parseErase()
			case "if":
				return this.parseIf()
			case "select":
				return this.parseSelect()
			case "for":
				return this.parseFor()
			case "do":
				return this.parseDo()
			case "while":
				return this.parseWhile()
			case "with":
				return this.parseWith()
			case "exit":
				return this.parseExit()
			case "goto":
				this.advance()

				return { type: "goto", label: this.parseLabelRef(), line: t.line, col: t.col }
			case "gosub":
				this.advance()
				this.parseLabelRef()

				return { type: "unsupported", statement: "GoSub", line: t.line, col: t.col }
			case "return":
				this.advance()

				return { type: "unsupported", statement: "Return", line: t.line, col: t.col }
			case "raiseevent":
				this.advance()
				this.skipRest()

				return { type: "unsupported", statement: "RaiseEvent", line: t.line, col: t.col }
			case "on":
				return this.parseOn()
			case "resume":
				return this.parseResume()
			case "set":
				this.advance()

				return this.finishAssignment(t, this.parseTarget(), true)
			case "let":
				this.advance()

				return this.finishAssignment(t, this.parseTarget(), false)
			case "lset":
			case "rset": {
				this.advance()

				const target = this.parseTarget()

				this.expectOp("=", "Expected =")

				return { type: t.key === "lset" ? "lset" : "rset", target, value: this.parseExpression(), line: t.line, col: t.col }
			}
			case "call":
				return this.parseCall()
			case "stop":
				this.advance()

				return { type: "stop", line: t.line, col: t.col }
			case "end": {
				const next = this.peek(1)

				if (next.kind === "word" && !next.bracketed && END_BLOCKS.has(next.key)) {
					return this.fail(`Unexpected End ${next.text}`)
				}

				this.advance()

				return { type: "end", line: t.line, col: t.col }
			}
			case "debug":
				if (this.isOp(".", this.peek(1)) && this.isWord("print", this.peek(2))) {
					return this.parseDebugPrint()
				}

				return this.parseExpressionStatement()
			case "me":
				return this.parseExpressionStatement()
		}

		const misplaced = MISPLACED.get(t.key)

		if (misplaced !== undefined) {
			return this.fail(misplaced)
		}

		if (RESERVED.has(t.key)) {
			return this.fail("Unexpected keyword")
		}

		return this.parseExpressionStatement()
	}

	// File I/O: `Open`, `Close`, `Reset`, `Print #`, `Write #`, `Input #`, `Line Input #`, `Width #`,
	// `Get`, `Put`, `Seek`, `Lock` and `Unlock` (the "#" optional) and `Name … As …`. The operands are skipped unparsed.
	private parseFileStatement(): Statement | undefined {
		const t = this.tok
		const key = t.key
		let statement: string | undefined

		if (key === "open" || key === "close") {
			statement = t.text
		} else if (HASH_FILE_WORDS.has(key)) {
			if (this.nextChar() === 0x23) {
				statement = t.text
			}
		} else if (key === "name") {
			// `Name = …`, `Name.x`, `Name(…)`, `Name!x` and a bare `Name` are ordinary uses of the word.
			if (!isOrdinaryUseChar(this.nextChar())) {
				statement = t.text
			}
		} else if (OPTIONAL_HASH_FILE_WORDS.has(key)) {
			// These are statement keywords in VBA, so `Get (n), , rec` is the Get statement, never a call. Only
			// `Get = …`, `Get.x`, `Get!x` and a bare `Get` are ordinary uses of the word.
			const c = this.nextChar()

			if (c === 0x28 || !isOrdinaryUseChar(c)) {
				statement = t.text
			}
		} else if (key === "reset") {
			// `Reset` takes no operands; anything after it makes the word an ordinary name.
			if (isStatementEndChar(this.nextChar())) {
				statement = t.text
			}
		} else if (key === "line" && this.isWord("input", this.peek(1))) {
			this.advance()
			statement = "Line Input"
		}

		if (statement === undefined) {
			return undefined
		}

		this.skipRest()

		return { type: "refused", statement, line: t.line, col: t.col }
	}

	private parseIf(): Statement {
		const start = this.tok

		this.advance()

		const cond = this.parseExpression()

		this.expectWord("then", "Expected Then")

		if (this.tok.kind === "newline" || this.tok.kind === "eof") {
			if (this.singleLine > 0) {
				this.fail("Block If inside a single-line If")
			}

			return this.parseBlockIf(start, cond)
		}

		this.singleLine++

		const thenBody = this.parseSingleLineBody()
		let elseBody: Statement[] | undefined

		if (this.isWord("else")) {
			this.advance()
			elseBody = this.parseSingleLineBody()
		}

		this.singleLine--

		return {
			type: "if",
			branches: [{ cond, body: thenBody, line: start.line, col: start.col }],
			elseBody,
			singleLine: true,
			line: start.line,
			col: start.col
		}
	}

	private parseSingleLineBody(): Statement[] {
		const body: Statement[] = []
		const t = this.tok

		this.enter()

		// `If x Then 100` jumps to line 100.
		if (t.kind === "number") {
			body.push({ type: "goto", label: this.parseLabelRef(), line: t.line, col: t.col })
		} else {
			for (;;) {
				if (this.isOp(":")) {
					this.advance()

					continue
				}

				if (this.atStatementEnd()) {
					break
				}

				body.push(this.parseStatement())

				if (this.pendingNext > 0) {
					this.fail("Next without For")
				}

				if (!this.atStatementEnd()) {
					this.fail("Expected end of statement")
				}
			}
		}

		this.leave()

		return body
	}

	private parseBlockIf(start: Token, firstCond: Expr): Statement {
		const isEnd = (): boolean => this.isWord("elseif") || this.isWord("else") || this.isEndOf("if")
		const branches: IfBranch[] = [{ cond: firstCond, body: this.parseBlock(isEnd), line: start.line, col: start.col }]
		let elseBody: Statement[] | undefined

		for (;;) {
			const t = this.tok

			if (this.isWord("elseif") && elseBody === undefined) {
				this.advance()

				const cond = this.parseExpression()

				this.expectWord("then", "Expected Then")
				branches.push({ cond, body: this.parseBlock(isEnd), line: t.line, col: t.col })

				continue
			}

			if (this.isWord("else") && elseBody === undefined) {
				this.advance()
				elseBody = this.parseBlock(isEnd)

				continue
			}

			break
		}

		this.consumeEnd("if", "Expected End If")

		return { type: "if", branches, elseBody, singleLine: false, line: start.line, col: start.col }
	}

	private parseSelect(): Statement {
		const start = this.tok

		this.advance()
		this.expectWord("case", "Expected Case")

		const subject = this.parseExpression()
		const cases: CaseClause[] = []
		const isEnd = (): boolean => this.isWord("case") || this.isEndOf("select")
		let elseBody: Statement[] | undefined

		this.endStatement()
		this.enter()

		for (;;) {
			this.skipSeparators()

			const t = this.tok

			if (this.isWord("case") && elseBody === undefined) {
				this.advance()

				if (this.isWord("else")) {
					this.advance()
					elseBody = this.parseBlock(isEnd)

					continue
				}

				const tests = this.parseCaseTests()

				if (!this.atStatementEnd()) {
					this.fail("Expected end of statement")
				}

				cases.push({ tests, body: this.parseBlock(isEnd), line: t.line, col: t.col })

				continue
			}

			break
		}

		this.leave()
		this.consumeEnd("select", "Expected End Select")

		return { type: "select", subject, cases, elseBody, line: start.line, col: start.col }
	}

	private parseCaseTests(): CaseTest[] {
		const tests: CaseTest[] = []

		for (;;) {
			let explicitIs = false

			if (this.isWord("is")) {
				explicitIs = true
				this.advance()
			}

			if (this.tok.kind === "op" && COMPARISON_OPERATORS.has(this.tok.key)) {
				const op = this.tok.key as ComparisonOperator

				this.advance()
				tests.push({ kind: "is", op, value: this.parseExpression() })
			} else if (explicitIs) {
				this.fail("Expected comparison operator")
			} else {
				const value = this.parseExpression()

				if (this.isWord("to")) {
					this.advance()
					tests.push({ kind: "range", from: value, to: this.parseExpression() })
				} else {
					tests.push({ kind: "value", value })
				}
			}

			if (!this.isOp(",")) {
				break
			}

			this.advance()
		}

		return tests
	}

	private parseFor(): Statement {
		const start = this.tok

		this.advance()

		const isEnd = (): boolean => this.isWord("next")

		if (this.isWord("each")) {
			this.advance()

			const element = this.parseTarget()

			this.expectWord("in", "Expected In")

			const collection = this.parseExpression()

			this.endStatement()

			const body = this.parseBlock(isEnd)

			return { type: "forEach", element, collection, body, next: this.parseNext(), line: start.line, col: start.col }
		}

		const counter = this.parseTarget()

		this.expectOp("=", "Expected =")

		const from = this.parseExpression()

		this.expectWord("to", "Expected To")

		const to = this.parseExpression()
		let step: Expr | undefined

		if (this.isWord("step")) {
			this.advance()
			step = this.parseExpression()
		}

		this.endStatement()

		const body = this.parseBlock(isEnd)

		return { type: "for", counter, from, to, step, body, next: this.parseNext(), line: start.line, col: start.col }
	}

	// `Next`, `Next i`, or `Next j, i` (the comma hands the rest to the enclosing For).
	private parseNext(): Expr | undefined {
		let next: Expr | undefined

		if (this.pendingNext > 0) {
			this.pendingNext--
			next = this.parseTarget()
		} else {
			this.expectWord("next", "For without Next")

			if (!this.atStatementEnd()) {
				next = this.parseTarget()
			}
		}

		if (this.isOp(",")) {
			this.advance()
			this.pendingNext++
		}

		return next
	}

	private parseDo(): Statement {
		const start = this.tok

		this.advance()

		let condition: LoopCondition | undefined

		if (this.isWord("while") || this.isWord("until")) {
			const kind = this.tok.key === "while" ? "while" : "until"

			this.advance()
			condition = { kind, position: "pre", expr: this.parseExpression() }
		}

		this.endStatement()

		const body = this.parseBlock(() => this.isWord("loop"))

		if (this.pendingNext > 0) {
			this.fail("Next without For")
		}

		this.expectWord("loop", "Do without Loop")

		if (this.isWord("while") || this.isWord("until")) {
			if (condition !== undefined) {
				this.fail("Expected end of statement")
			}

			const kind = this.tok.key === "while" ? "while" : "until"

			this.advance()
			condition = { kind, position: "post", expr: this.parseExpression() }
		}

		return { type: "do", condition, body, line: start.line, col: start.col }
	}

	private parseWhile(): Statement {
		const start = this.tok

		this.advance()

		const cond = this.parseExpression()

		this.endStatement()

		const body = this.parseBlock(() => this.isWord("wend"))

		if (this.pendingNext > 0) {
			this.fail("Next without For")
		}

		this.expectWord("wend", "While without Wend")

		return { type: "while", cond, body, line: start.line, col: start.col }
	}

	private parseWith(): Statement {
		const start = this.tok

		this.advance()

		const object = this.parseExpression()

		this.endStatement()

		const body = this.parseBlock(() => this.isEndOf("with"))

		if (this.pendingNext > 0) {
			this.fail("Next without For")
		}

		this.consumeEnd("with", "Expected End With")

		return { type: "with", object, body, line: start.line, col: start.col }
	}

	private parseExit(): Statement {
		const start = this.tok

		this.advance()

		const t = this.tok

		if (this.isWord("do") || this.isWord("for") || this.isWord("sub") || this.isWord("function") || this.isWord("property")) {
			this.advance()

			return { type: "exit", what: t.key as "do" | "for" | "sub" | "function" | "property", line: start.line, col: start.col }
		}

		return this.fail("Expected Do, For, Sub, Function or Property")
	}

	private parseOn(): Statement {
		const start = this.tok

		this.advance()

		if (this.isWord("local")) {
			this.advance()
		}

		if (!this.isWord("error")) {
			// `On n GoTo a, b` and `On n GoSub a, b`.
			this.skipRest()

			return { type: "unsupported", statement: "On GoTo", line: start.line, col: start.col }
		}

		this.advance()

		if (this.isWord("resume")) {
			this.advance()
			this.expectWord("next", "Expected Next")

			return { type: "onError", action: { kind: "resumeNext" }, line: start.line, col: start.col }
		}

		this.expectWord("goto", "Expected GoTo or Resume")

		const t = this.tok

		if (t.kind === "number" && t.value === 0 && t.suffix === undefined) {
			this.advance()

			return { type: "onError", action: { kind: "disable" }, line: start.line, col: start.col }
		}

		if (this.isOp("-")) {
			const one = this.peek(1)

			if (one.kind !== "number" || one.value !== 1 || one.suffix !== undefined) {
				this.fail("Expected label")
			}

			this.advance()
			this.advance()

			return { type: "onError", action: { kind: "reset" }, line: start.line, col: start.col }
		}

		return { type: "onError", action: { kind: "goto", label: this.parseLabelRef() }, line: start.line, col: start.col }
	}

	private parseResume(): Statement {
		const start = this.tok

		this.advance()

		if (this.atStatementEnd()) {
			return { type: "resume", target: { kind: "same" }, line: start.line, col: start.col }
		}

		if (this.isWord("next")) {
			this.advance()

			return { type: "resume", target: { kind: "next" }, line: start.line, col: start.col }
		}

		const t = this.tok

		if (t.kind === "number" && t.value === 0 && t.suffix === undefined) {
			this.advance()

			return { type: "resume", target: { kind: "same" }, line: start.line, col: start.col }
		}

		return { type: "resume", target: { kind: "label", label: this.parseLabelRef() }, line: start.line, col: start.col }
	}

	private parseReDim(): Statement {
		const start = this.tok

		this.advance()

		let preserve = false

		if (this.isWord("preserve")) {
			preserve = true
			this.advance()
		}

		const targets: ReDimTarget[] = []

		for (;;) {
			const t = this.tok
			let target: Expr

			if (this.isOp(".")) {
				this.advance()

				const member = this.parseMemberName()

				target = {
					type: "member",
					object: undefined,
					name: member.name,
					key: member.key,
					suffix: member.suffix,
					line: t.line,
					col: t.col
				}
			} else if (this.isWord("me")) {
				this.advance()
				target = { type: "me", line: t.line, col: t.col }
			} else {
				const name = this.parseDeclName("array name")

				target = {
					type: "ident",
					name: name.name,
					key: name.key,
					suffix: name.suffix,
					bracketed: t.bracketed,
					line: t.line,
					col: t.col
				}
			}

			let bounds: ArrayBound[]

			for (;;) {
				while (this.isOp(".") || this.isOp("!")) {
					const { key, line, col } = this.tok

					this.advance()

					const member = this.parseMemberName()

					target =
						key === "!"
							? { type: "bang", object: target, name: member.name, line, col }
							: { type: "member", object: target, name: member.name, key: member.key, suffix: member.suffix, line, col }
				}

				const open = this.tok

				if (target.type === "me" || !this.isOp("(")) {
					this.fail("Expected (")
				}

				bounds = this.parseBounds()

				if (!this.isOp(".") && !this.isOp("!")) {
					break
				}

				// The array is a member further on: this list indexes an element (`ReDim groups(i).items(n)`).
				target = { type: "index", target, args: this.indexArguments(bounds, open), line: open.line, col: open.col }
			}

			if (bounds.length === 0) {
				this.fail("Expected array bounds")
			}

			let asType: TypeRef | undefined

			if (this.isWord("as")) {
				this.advance()
				asType = this.parseTypeRef(false)
			}

			targets.push({ target, bounds, asType, line: t.line, col: t.col })

			if (!this.isOp(",")) {
				break
			}

			this.advance()
		}

		return { type: "redim", preserve, targets, line: start.line, col: start.col }
	}

	// Bounds that turned out to be the index of an element.
	private indexArguments(bounds: readonly ArrayBound[], open: Token): Argument[] {
		if (bounds.length === 0 || bounds.some(bound => bound.lower !== undefined)) {
			this.fail("Expected array index", open)
		}

		return bounds.map(({ upper }) => ({
			name: undefined,
			key: undefined,
			value: upper,
			byVal: false,
			line: upper.line,
			col: upper.col
		}))
	}

	private parseErase(): Statement {
		const start = this.tok
		const targets: Expr[] = []

		this.advance()

		for (;;) {
			targets.push(this.parseTarget())

			if (!this.isOp(",")) {
				break
			}

			this.advance()
		}

		return { type: "erase", targets, line: start.line, col: start.col }
	}

	private parseDebugPrint(): Statement {
		const start = this.tok
		const items: PrintItem[] = []

		this.advance()
		this.advance()
		this.advance()

		while (!this.atStatementEnd()) {
			if (this.isOp(";") || this.isOp(",")) {
				items.push({ expr: undefined, separator: this.tok.key === ";" ? ";" : "," })
				this.advance()

				continue
			}

			const expr = this.parseExpression()
			let separator: PrintItem["separator"]

			if (this.isOp(";") || this.isOp(",")) {
				separator = this.tok.key === ";" ? ";" : ","
				this.advance()
			}

			items.push({ expr, separator })
		}

		return { type: "debugPrint", items, line: start.line, col: start.col }
	}

	private parseCall(): Statement {
		const start = this.tok

		this.advance()

		const head = this.parseTarget()

		if (!this.atStatementEnd()) {
			this.fail("Expected end of statement")
		}

		return this.makeCall(start, head, undefined, true)
	}

	// A name, member chain or index, as an assignment target, loop variable or call target.
	private parseTarget(): Expr {
		const expr = this.parsePostfix(this.parsePrimary(), false)

		if (!isTarget(expr)) {
			this.fail("Expected variable or procedure")
		}

		return expr
	}

	// An assignment or a call that starts with a name: `x = 1`, `Foo a, b`, `Foo (a)`, `obj.Method`, `.Value = 1`.
	private parseExpressionStatement(): Statement {
		const start = this.tok
		let head = this.parsePostfix(this.parsePrimary(), true)

		if (!isTarget(head)) {
			this.fail("Expected statement", start)
		}

		for (;;) {
			if (this.isOp("=")) {
				return this.finishAssignment(start, head, false)
			}

			if (this.atStatementEnd()) {
				return this.makeCall(start, head, undefined, false)
			}

			if (!this.isOp("(")) {
				break
			}

			// A spaced "(" after a call target: `Foo (a)` passes a by value, `x (1) = 2` indexes, and
			// `Foo (a) + 1, b` starts the first argument with a parenthesized expression.
			const group = this.tok
			const args = this.parseArgumentList()

			if (this.isOp("=") || this.isOp(".") || this.isOp("!") || (this.isOp("(") && !this.tok.spaceBefore)) {
				head = this.parsePostfix({ type: "index", target: head, args, line: group.line, col: group.col }, true)

				continue
			}

			const only = singlePositional(args)

			if (this.atStatementEnd()) {
				if (only === undefined) {
					return this.makeCall(start, head, args, false)
				}

				return this.makeCall(start, head, [byValue(only, group)], false)
			}

			if (only === undefined) {
				this.fail("Expected end of statement")
			}

			const first = this.parseBinaryRest({ type: "paren", expr: only, line: group.line, col: group.col }, 1)
			const rest: Argument[] = [{ name: undefined, key: undefined, value: first, byVal: false, line: group.line, col: group.col }]

			if (this.isOp(",")) {
				this.advance()
				rest.push(...this.parseCallArguments())
			}

			return this.makeCall(start, head, rest, false)
		}

		return this.makeCall(start, head, this.parseCallArguments(), false)
	}

	private finishAssignment(start: Token, target: Expr, set: boolean): Statement {
		this.expectOp("=", "Expected =")

		const value = this.parseExpression()

		if (
			!set &&
			target.type === "index" &&
			target.target.type === "ident" &&
			(target.target.suffix === undefined || target.target.suffix === "$")
		) {
			const fn = target.target.key

			if (fn === "mid" || fn === "midb") {
				const args = target.args

				if (args.length < 2 || args.length > 3 || args.some(a => a.value === undefined || a.name !== undefined)) {
					this.fail("Invalid Mid statement", start)
				}

				const [s, from, length] = args

				if (s?.value === undefined || from?.value === undefined) {
					return this.fail("Invalid Mid statement", start)
				}

				return {
					type: "midAssign",
					bytes: fn === "midb",
					target: s.value,
					start: from.value,
					length: length?.value,
					value,
					line: start.line,
					col: start.col
				}
			}
		}

		return { type: "assign", set, target, value, line: start.line, col: start.col }
	}

	private makeCall(start: Token, head: Expr, args: readonly Argument[] | undefined, explicit: boolean): Statement {
		if (args === undefined && head.type === "index") {
			return { type: "call", callee: head.target, args: head.args, explicit, line: start.line, col: start.col }
		}

		if (head.type === "me") {
			this.fail("Expected procedure", start)
		}

		return { type: "call", callee: head, args: args ?? [], explicit, line: start.line, col: start.col }
	}

	// Arguments of a call statement without parentheses, up to the end of the statement.
	private parseCallArguments(): Argument[] {
		const args: Argument[] = []

		for (;;) {
			if (this.isOp(",") || this.atStatementEnd()) {
				args.push({ name: undefined, key: undefined, value: undefined, byVal: false, line: this.tok.line, col: this.tok.col })
			} else {
				args.push(this.parseArgument())
			}

			if (!this.isOp(",")) {
				break
			}

			this.advance()
		}

		return args
	}

	// `(args)`; the current token is "(".
	private parseArgumentList(): Argument[] {
		this.enter()
		this.advance()

		const args: Argument[] = []

		if (!this.isOp(")")) {
			for (;;) {
				if (this.isOp(",") || this.isOp(")")) {
					args.push({ name: undefined, key: undefined, value: undefined, byVal: false, line: this.tok.line, col: this.tok.col })
				} else {
					args.push(this.parseArgument())
				}

				if (!this.isOp(",")) {
					break
				}

				this.advance()
			}
		}

		this.expectOp(")", "Expected )")
		this.leave()

		return args
	}

	private parseArgument(): Argument {
		const t = this.tok

		// A keyword names an argument too (`Application.InputBox "x", Type:=8`): only a name comes before ":=".
		if (t.kind === "word" && this.isOp(":=", this.peek(1))) {
			this.advance()
			this.advance()

			return { name: t.text, key: t.key, value: this.parseExpression(), byVal: false, line: t.line, col: t.col }
		}

		let byVal = false

		if (this.isWord("byval")) {
			byVal = true
			this.advance()
		}

		return { name: undefined, key: undefined, value: this.parseExpression(), byVal, line: t.line, col: t.col }
	}

	// -----------------------------------------------------------------------------------------------------------
	// Expressions

	private parseExpression(): Expr {
		this.enter()

		const expr = this.parseBinaryRest(this.parseUnary(), 1)

		this.leave()

		return expr
	}

	private binaryPrecedence(): number {
		const t = this.tok

		if (t.kind === "op") {
			return OPERATOR_PRECEDENCE.get(t.key) ?? 0
		}

		if (t.kind === "word" && !t.bracketed) {
			return WORD_PRECEDENCE.get(t.key) ?? 0
		}

		return 0
	}

	// Precedence climbing from an already parsed left operand; every binary operator is left-associative.
	private parseBinaryRest(first: Expr, minPrecedence: number): Expr {
		let left = first

		for (;;) {
			const precedence = this.binaryPrecedence()

			if (precedence === 0 || precedence < minPrecedence) {
				return left
			}

			const t = this.tok

			this.advance()

			const right = this.parseBinaryRest(this.parseUnary(), precedence + 1)

			left = { type: "binary", op: t.key as BinaryOperator, left, right, line: t.line, col: t.col }
		}
	}

	private parseUnary(): Expr {
		const t = this.tok

		if (this.isOp("-") || this.isOp("+") || this.isWord("not")) {
			this.enter()
			this.advance()

			const not = t.key === "not"
			// Negation binds tighter than everything but ^; Not binds looser than the comparisons.
			const operand = this.parseBinaryRest(this.parseUnary(), not ? PREC_NOT + 1 : PREC_NEGATION + 1)

			this.leave()

			return { type: "unary", op: not ? "not" : t.key === "-" ? "-" : "+", operand, line: t.line, col: t.col }
		}

		return this.parsePostfix(this.parsePrimary(), false)
	}

	private parsePrimary(): Expr {
		const t = this.tok

		switch (t.kind) {
			case "number":
				this.advance()

				return { type: "number", value: t.value, numberType: t.numberType ?? "double", line: t.line, col: t.col }
			case "string":
				this.advance()

				return { type: "string", value: t.text, line: t.line, col: t.col }
			case "date":
				this.advance()

				return { type: "date", value: t.value, line: t.line, col: t.col }
			case "op":
				return this.parseOperatorPrimary(t)
			case "word":
				return this.parseWordPrimary(t)
			default:
				return this.fail("Expected expression")
		}
	}

	private parseOperatorPrimary(t: Token): Expr {
		if (t.key === "(") {
			this.enter()
			this.advance()

			const expr = this.parseExpression()

			this.expectOp(")", "Expected )")
			this.leave()

			return { type: "paren", expr, line: t.line, col: t.col }
		}

		// `.Member` and `!Member` inside With.
		if (t.key === "." || t.key === "!") {
			this.advance()

			const member = this.parseMemberName()

			if (t.key === "!") {
				return { type: "bang", object: undefined, name: member.name, line: t.line, col: t.col }
			}

			return {
				type: "member",
				object: undefined,
				name: member.name,
				key: member.key,
				suffix: member.suffix,
				line: t.line,
				col: t.col
			}
		}

		if (t.key === "#") {
			this.enter()
			this.advance()

			const expr = this.parsePostfix(this.parsePrimary(), false)

			this.leave()

			return { type: "fileNumber", expr, line: t.line, col: t.col }
		}

		return this.fail("Expected expression")
	}

	private parseWordPrimary(t: Token): Expr {
		if (t.bracketed) {
			this.advance()

			return { type: "ident", name: t.text, key: t.key, suffix: undefined, bracketed: true, line: t.line, col: t.col }
		}

		switch (t.key) {
			case "true":
			case "false":
			case "nothing":
			case "empty":
			case "null":
				this.advance()

				return { type: "constant", value: t.key, line: t.line, col: t.col }
			case "me":
				this.advance()

				return { type: "me", line: t.line, col: t.col }
			case "new":
				this.advance()

				return { type: "new", typeName: this.parseTypeRef(false), line: t.line, col: t.col }
			case "typeof": {
				this.enter()
				this.advance()

				const expr = this.parseBinaryRest(this.parseUnary(), PREC_COMPARISON + 1)

				this.expectWord("is", "Expected Is")

				const typeName = this.parseTypeRef(false)

				this.leave()

				return { type: "typeOf", expr, typeName, line: t.line, col: t.col }
			}
			case "addressof":
				this.advance()

				return { type: "addressOf", name: this.parseTypeRef(false), line: t.line, col: t.col }
		}

		if (RESERVED.has(t.key)) {
			return this.fail("Expected expression")
		}

		this.advance()

		return { type: "ident", name: t.text, key: t.key, suffix: t.suffix, bracketed: false, line: t.line, col: t.col }
	}

	// Member access, bang access and argument lists after a primary. In a statement head (`head`), whitespace
	// before "(" ends the chain (`Foo (a)`), and so does whitespace before "." or "!" after a name on the same line
	// (`Foo .Bar` passes a With member, while `Foo _` + newline + `.Bar` continues the chain).
	private parsePostfix(primary: Expr, head: boolean): Expr {
		let expr = primary

		for (;;) {
			const t = this.tok

			if (this.isOp(".") || this.isOp("!")) {
				if (head && t.spaceBefore && !t.afterContinuation && expr.type !== "index") {
					return expr
				}

				if (!canHaveMembers(expr)) {
					return expr
				}

				this.advance()

				const member = this.parseMemberName()

				expr =
					t.key === "!"
						? { type: "bang", object: expr, name: member.name, line: t.line, col: t.col }
						: {
								type: "member",
								object: expr,
								name: member.name,
								key: member.key,
								suffix: member.suffix,
								line: t.line,
								col: t.col
							}

				continue
			}

			if (this.isOp("(")) {
				if ((head && t.spaceBefore) || !canHaveMembers(expr)) {
					return expr
				}

				expr = { type: "index", target: expr, args: this.parseArgumentList(), line: t.line, col: t.col }

				continue
			}

			return expr
		}
	}
}

function isTarget(expr: Expr): boolean {
	return expr.type === "ident" || expr.type === "member" || expr.type === "bang" || expr.type === "index" || expr.type === "me"
}

function canHaveMembers(expr: Expr): boolean {
	return isTarget(expr) || expr.type === "paren"
}

function singlePositional(args: readonly Argument[]): Expr | undefined {
	const [only] = args

	return args.length === 1 && only !== undefined && only.name === undefined && !only.byVal ? only.value : undefined
}

function byValue(value: Expr, at: Token): Argument {
	return {
		name: undefined,
		key: undefined,
		value: { type: "paren", expr: value, line: at.line, col: at.col },
		byVal: false,
		line: at.line,
		col: at.col
	}
}
