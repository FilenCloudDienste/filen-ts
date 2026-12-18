import { CellError, ErrorType, HyperFormula } from "hyperformula"
import { GENERIC_ERRORS, genericErrorText } from "./functions/plugin"

// A cell holding one of Excel's errors the engine has no type for (#NULL!, #CALC!, #GETTING_DATA and the others of
// GENERIC_ERRORS, as a file stores a formula's cached result) is that error, not text: ISERROR is TRUE for it and
// IFERROR catches it. The engine reads only its own error texts so; here it reads these as its generic error with the
// text as message, which the engine and functions/plugin.ts give out as the text again. The same in formula text
// (=ERROR.TYPE(#NULL!), =IFERROR(#CALC!,1)), which the engine's parser refused, and back out as formula text.

type Parse = (this: unknown, content: unknown) => unknown

// What the engine's formula parser and its writer read of a token and of the syntax tree.
interface Token {
	readonly image: string
	readonly startOffset: number
	readonly endOffset: number
	readonly endColumn?: number
	readonly tokenType: { readonly name: string }
}

interface Node {
	readonly type: string
	error?: unknown
	readonly leadingWhitespace?: string
	readonly left?: unknown
	readonly right?: unknown
	readonly value?: unknown
	readonly expression?: unknown
	readonly args?: unknown
}

type Tokenize = (this: unknown, text: string) => { tokens: Token[] }
type ParseTokens = (this: FormulaParser, tokens: Token[], address: unknown) => { ast: Node }
type Image = (this: unknown, ast: Node, ...rest: unknown[]) => string

interface FormulaParser {
	lexerConfig: { readonly errorMapping: Readonly<Record<string, unknown>> }
}

interface Probe {
	readonly _cellContentParser: { parse: Parse }
	readonly _parser: { readonly formulaParser: FormulaParser }
	readonly _unparser: object
}

const ERROR_LITERAL = "ErrorLiteral"
const ERROR_NODE = "ERROR"

// #GETTING_DATA's text past the engine's error pattern (letters, digits and "/"), which reads it as #GETTING and a
// name _DATA: the two are joined back when they touch.
const GETTING = "#GETTING"
const DATA = "_DATA"

function joinGettingData(tokens: Token[]): void {
	for (let i = 0; i < tokens.length - 1; i++) {
		const token = tokens[i] as Token
		const next = tokens[i + 1] as Token

		if (
			token.tokenType.name !== ERROR_LITERAL ||
			next.startOffset !== token.endOffset + 1 ||
			token.image.toUpperCase() !== GETTING ||
			next.image.toUpperCase() !== DATA
		) {
			continue
		}

		tokens.splice(i, 2, {
			...token,
			image: token.image + next.image,
			endOffset: next.endOffset,
			...(next.endColumn === undefined ? {} : { endColumn: next.endColumn })
		})
	}
}

// The engine keys its cache of parsed formulas by the tokens' text as typed, and finds a parsed formula again (moving,
// pasting, adding a sheet's name) by its written text, which has each error in capitals: an error typed in lowercase
// (#null!, #div/0!) is keyed so too. The parser reads an error's text in any case alike.
function upperErrorLiterals(tokens: Token[]): void {
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] as Token

		if (token.tokenType.name !== ERROR_LITERAL) continue

		const image = token.image.toUpperCase()

		if (image !== token.image) tokens[i] = { ...token, image }
	}
}

function isNode(value: unknown): value is Node {
	return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string"
}

// The parser builds an error literal of GENERIC_ERRORS as an error typed with its text (the mapping below); here it
// becomes the engine's generic error with that text as message, as a cell holding it reads.
function settleGenericErrors(node: unknown): void {
	if (Array.isArray(node)) {
		for (const item of node) settleGenericErrors(item)

		return
	}

	if (!isNode(node)) return

	if (node.type === ERROR_NODE) {
		const type = (node.error as { readonly type?: unknown } | undefined)?.type

		if (typeof type === "string" && GENERIC_ERRORS.has(type)) node.error = new CellError(ErrorType.ERROR, type)

		return
	}

	settleGenericErrors(node.left)
	settleGenericErrors(node.right)
	settleGenericErrors(node.value)
	settleGenericErrors(node.expression)
	settleGenericErrors(node.args)
}

function hasGenericLiteral(tokens: readonly Token[]): boolean {
	return tokens.some(token => token.tokenType.name === ERROR_LITERAL && GENERIC_ERRORS.has(token.image.toUpperCase()))
}

// An error node's text where it is one of GENERIC_ERRORS, as the engine writes a formula back (and keys its cache of
// parsed formulas): the engine's own would be #ERROR! for each.
function genericImage(ast: Node): string | undefined {
	if (ast.type !== ERROR_NODE || !(ast.error instanceof CellError)) return undefined

	const text = genericErrorText(ast.error)

	return text === undefined ? undefined : (ast.leadingWhitespace ?? "") + text
}

function wrapImage(prototype: Record<string, unknown>, name: string): void {
	const original = prototype[name]

	if (typeof original !== "function") throw new Error(`No ${name}`)

	const image = original as Image

	prototype[name] = function (this: unknown, ast: Node, ...rest: unknown[]): string {
		return genericImage(ast) ?? image.call(this, ast, ...rest)
	}
}

const extended = new WeakSet<FormulaParser>()

function installFormulaLiterals(probe: Probe): void {
	const caching = Object.getPrototypeOf(probe._parser) as Record<string, unknown>
	const tokenize = caching["tokenizeFormula"]

	if (typeof tokenize !== "function") throw new Error("No tokenizeFormula")

	caching["tokenizeFormula"] = function (this: unknown, text: string) {
		const result = (tokenize as Tokenize).call(this, text)

		if (text.includes("#")) {
			if (text.includes("_")) joinGettingData(result.tokens)

			upperErrorLiterals(result.tokens)
		}

		return result
	}

	wrapImage(caching, "computeHashOfAstNode")
	wrapImage(Object.getPrototypeOf(probe._unparser) as Record<string, unknown>, "unparseAst")

	const formula = Object.getPrototypeOf(probe._parser.formulaParser) as Record<string, unknown>
	const parseTokens = formula["parseFromTokens"]

	if (typeof parseTokens !== "function") throw new Error("No parseFromTokens")

	formula["parseFromTokens"] = function (this: FormulaParser, tokens: Token[], address: unknown) {
		if (!hasGenericLiteral(tokens)) return (parseTokens as ParseTokens).call(this, tokens, address)

		if (!extended.has(this)) {
			extended.add(this)

			// Each of GENERIC_ERRORS a known literal, typed (for now) with its own text.
			const errorMapping = { ...this.lexerConfig.errorMapping }

			for (const text of GENERIC_ERRORS.keys()) errorMapping[text] = text

			this.lexerConfig = { ...this.lexerConfig, errorMapping }
		}

		const result = (parseTokens as ParseTokens).call(this, tokens, address)

		settleGenericErrors(result.ast)

		return result
	}
}
type ErrorContent = new (type: ErrorType, message?: string) => unknown

let installed = false

export function installErrorValues(licenseKey: string): void {
	if (installed) return

	installed = true

	const probe = HyperFormula.buildEmpty({ licenseKey })

	try {
		installFormulaLiterals(probe as unknown as Probe)

		const parser = (probe as unknown as Probe)._cellContentParser
		const prototype = Object.getPrototypeOf(parser) as { parse: Parse }
		const parse = prototype.parse
		const sample = parse.call(parser, "#DIV/0!") as { readonly value?: unknown } | null
		const Content = (sample as object | null)?.constructor as ErrorContent | undefined

		if (Content === undefined || !(sample?.value instanceof CellError)) return

		prototype.parse = function (content) {
			if (typeof content === "string" && content.charCodeAt(0) === 35 && content.length <= 16) {
				const text = content.toUpperCase()

				if (GENERIC_ERRORS.has(text)) return new Content(ErrorType.ERROR, text)
			}

			return parse.call(this, content)
		}
	} finally {
		probe.destroy()
	}
}
