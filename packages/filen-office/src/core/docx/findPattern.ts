// The pattern both DOCX finds (the viewer's over laid-out pages, the editor's over the editing document) search
// with, so the two cannot drift apart. The query is compared in NFC and read as one of three syntaxes:
// - literal: as typed, apart from Word's special characters (^p paragraph mark, ^t tab, ^l line break, ^m page
//   break, ^n column break, ^? any character, ^# any digit, ^$ any letter, ^w white space, ^f / ^e note
//   references, ^g a graphic, ^s, ^~, ^-, ^+, ^=, ^^, ^nnn and ^unnnn character codes; a caret before anything
//   else, a code of no character text can hold included, is itself);
// - wildcards: Word's "Use wildcards" (? * @ < > [a-z] [!a-z] {n,m} ( ) and \ to escape), the special
//   characters too (in a set, those that stand for one character), always matching case (as Word's do);
// - regex: an ECMAScript regular expression (LibreOffice's "Regular expressions"): \t a tab, \n a line break,
//   \u2029 a paragraph mark; ".", classes and \S, \W, \D, \p{...}, \P{...} never match an inline object.
// A whole word (Word's "Find whole words only", literal only) has no letter, mark, digit or underscore next to
// it, checked only at an edge of the query that is itself one of those (as Word does: "the " still matches in
// "the other"; a special character's edge is the character it stands for). Searched text holds FindChar
// stand-ins for what is not a character, one code unit each.

import { CP1252_HIGH } from "../text/codepage"

export type DocxFindSyntax = "literal" | "wildcards" | "regex"

export interface DocxFindPatternOptions {
	readonly caseSensitive?: boolean
	readonly wholeWord?: boolean
	readonly syntax?: DocxFindSyntax
}

// Stand-ins for content that is not a character (lone surrogates and control characters, which document text
// never holds). A paragraph mark separates paragraphs only in a search whose pattern can match one.
export const FindChar = {
	paragraph: " ",
	tab: "\t",
	lineBreak: "\n",
	pageBreak: "\f",
	columnBreak: "\u000E",
	softHyphen: "­",
	noBreakHyphen: "‑",
	noBreakSpace: " ",
	footnote: "\uDFF0",
	endnote: "\uDFF1",
	graphic: "\uDFF2",
	// Any other inline object (a field, a symbol...): matched by no query.
	other: "\uDFFF"
} as const

// Characters a pattern source escapes: a string, so escaping a query runs no pattern per character.
const SPECIAL = ".*+?^${}()|[]\\/"
const WORD_CLASS = "[\\p{L}\\p{M}\\p{N}_]"
const WORD_START = new RegExp(`^${WORD_CLASS}`, "u")
const WORD_END = new RegExp(`${WORD_CLASS}$`, "u")
const PARAGRAPH_SOURCE = "\\u2029"
// A wildcard's "any character": never a paragraph mark or an inline object.
const ANY = "[^\\u2029\\uDFF0-\\uDFFF]"
const OBJECT = "[\\uDFF0-\\uDFFF]"

// Patterns findPattern() made that can match a paragraph mark.
const spanning = new WeakSet<RegExp>()

function escapeChar(char: string): string {
	return char.length === 1 && SPECIAL.includes(char) ? `\\${char}` : char
}

// A character a code (^13, ^u8212) gives, as its stand-in where it has one.
const CODE_CHARS: ReadonlyMap<number, string> = new Map([
	[9, FindChar.tab],
	[11, FindChar.lineBreak],
	[12, FindChar.pageBreak],
	[13, FindChar.paragraph],
	[14, FindChar.columnBreak],
	[30, FindChar.noBreakHyphen],
	[31, FindChar.softHyphen]
])
const STAND_INS: ReadonlySet<string> = new Set(CODE_CHARS.values())

// The character of a code point, as its stand-in where it has one; undefined where document text can hold none.
function codeChar(value: number): string | undefined {
	const standIn = CODE_CHARS.get(value)

	if (standIn !== undefined) return standIn
	if ((value < 0x20 && value !== 10) || (value >= 0xd800 && value <= 0xdfff) || value === 0xfffe || value === 0xffff) return undefined

	return String.fromCodePoint(value)
}

// The code point of a Windows-1252 code (at most 0xff).
function ansiCodePoint(code: number): number {
	return code >= 0x80 && code < 0xa0 ? (CP1252_HIGH[code - 0x80] ?? code) : code
}

// Word's special characters standing for one character, in a find and a replacement alike.
const CARET_CHARS: Readonly<Record<string, string>> = {
	p: FindChar.paragraph,
	t: FindChar.tab,
	l: FindChar.lineBreak,
	m: FindChar.pageBreak,
	n: FindChar.columnBreak,
	s: FindChar.noBreakSpace,
	"~": FindChar.noBreakHyphen,
	"-": FindChar.softHyphen,
	"+": "—",
	"=": "–",
	"^": "^"
}

// Those a find alone understands, as pattern source.
const CARET_FIND: Readonly<Record<string, string>> = {
	"?": ANY,
	"#": "\\p{Nd}",
	$: "\\p{L}",
	w: "[ \\u00A0\\t]+",
	f: "\\uDFF0",
	e: "\\uDFF1",
	g: "\\uDFF2"
}

// ^unnnn a Unicode code point; ^0nnn and ^nnn (at most three digits) a Windows-1252 code, as Word reads them.
const CODE = /^(?:u(\d{1,6})|(0\d{3})|(\d{1,3}))/

interface NumericCode {
	readonly value: number
	// Whether it is a Windows-1252 code, not a code point.
	readonly ansi: boolean
	readonly length: number
}

// The numeric code at `at` (just past a caret), whether or not it names a character.
function numericCode(text: string, at: number): NumericCode | undefined {
	const code = CODE.exec(text.slice(at, at + 7))

	return code === null ? undefined : { value: Number(code[1] ?? code[2] ?? code[3]), ansi: code[1] === undefined, length: code[0].length }
}

// The special character at `at` (just past a caret): the character it stands for, or the pattern source a find
// takes for it (`find`), and its length past the caret; undefined when none starts there (the caret is literal).
function caret(
	text: string,
	at: number,
	find: boolean
): { readonly char?: string; readonly source?: string; readonly length: number } | undefined {
	const code = numericCode(text, at)

	if (code !== undefined) {
		const { value, ansi, length } = code
		const char = value > (ansi ? 0xff : 0x10ffff) ? undefined : codeChar(ansi ? ansiCodePoint(value) : value)

		return char === undefined ? undefined : { char, length }
	}

	const key = text.charAt(at)
	const lower = key.toLowerCase()
	const char = CARET_CHARS[lower] ?? CARET_CHARS[key]

	if (char !== undefined) return { char, length: 1 }

	const source = find ? (CARET_FIND[lower] ?? CARET_FIND[key]) : undefined

	return source === undefined ? undefined : { source, length: 1 }
}

function charSource(char: string): string {
	return char === FindChar.paragraph ? PARAGRAPH_SOURCE : escapeChar(char)
}

// A query as pattern source: whether it can match a paragraph mark, and the text at its edges a whole-word check
// reads ("" where the edge is a pattern, not a character).
interface Built {
	readonly source: string
	readonly spans: boolean
	readonly start: string
	readonly end: string
}

// A literal query with its special characters as pattern source.
function literalSource(query: string): Built {
	let source = ""
	let spans = false
	let start: string | undefined
	let end = ""
	// Where the query's last plain character ends (-1: it ends in a special character, `end`).
	let endAt = -1

	for (let at = 0; at < query.length; at++) {
		const char = query.charAt(at)
		const special = char === "^" ? caret(query, at + 1, true) : undefined

		if (special === undefined) {
			source += charSource(char)
			spans ||= char === FindChar.paragraph
			start ??= query.slice(at)
			endAt = at + 1

			continue
		}

		const edge = special.char ?? ""

		source += special.source ?? charSource(edge)
		spans ||= edge === FindChar.paragraph
		start ??= edge
		end = edge
		endAt = -1
		at += special.length
	}

	return { source, spans, start: start ?? "", end: endAt < 0 ? end : query.slice(0, endAt) }
}

// A wildcard query (Word's syntax) as pattern source; null when it is not one.
function wildcardSource(query: string): Built | null {
	let source = ""
	let spans = false
	// Whether something a repeat (@, {n,m}) can apply to ends the source.
	let repeatable = false

	for (let at = 0; at < query.length; at++) {
		const char = query.charAt(at)

		switch (char) {
			case "\\": {
				const next = query.charAt(at + 1)

				if (next === "") return null

				source += /\d/.test(next) ? `\\${next}` : charSource(next)
				spans ||= next === FindChar.paragraph
				repeatable = true
				at++

				break
			}

			case "^": {
				const special = caret(query, at + 1, true)

				if (special === undefined) source += "\\^"
				else {
					source += special.source ?? charSource(special.char ?? "")
					spans ||= special.char === FindChar.paragraph
					at += special.length
				}

				repeatable = true

				break
			}

			case "?":
				source += ANY
				repeatable = true

				break

			case "*":
				source += `${ANY}*?`
				repeatable = false

				break

			case "@":
				if (!repeatable) return null

				source += "+"
				repeatable = false

				break

			case "<":
				source += `(?<!${WORD_CLASS})(?=${WORD_CLASS})`
				repeatable = false

				break

			case ">":
				source += `(?<=${WORD_CLASS})(?!${WORD_CLASS})`
				repeatable = false

				break

			case "[": {
				const close = query.indexOf("]", at + 2)

				if (close < 0) return null

				let body = query.slice(at + 1, close)
				const negated = body.startsWith("!")

				if (negated) body = body.slice(1)

				const set = setSource(body)

				if (set === null) return null

				source += negated ? `[^${set}\\u2029\\uDFF0-\\uDFFF]` : `[${set}]`
				spans ||= !negated && setHoldsParagraph(set)
				repeatable = true
				at = close

				break
			}

			case "{": {
				const close = query.indexOf("}", at)
				const counts = close < 0 ? null : /^(\d*)(?:([,;])(\d*))?$/.exec(query.slice(at + 1, close))

				if (!repeatable || close < 0 || counts === null || (counts[1] === "" && counts[2] === undefined)) return null

				source +=
					counts[2] === undefined ? `{${counts[1] ?? ""}}` : `{${counts[1] === "" ? "0" : (counts[1] ?? "0")},${counts[3] ?? ""}}`
				repeatable = false
				at = close

				break
			}

			case "(":
				source += "("
				repeatable = false

				break

			case ")":
				source += ")"
				repeatable = true

				break

			default:
				source += charSource(char)
				spans ||= char === FindChar.paragraph
				repeatable = true
		}
	}

	return { source, spans, start: "", end: "" }
}

function setChar(char: string): string {
	return char === "-" ? "\\-" : charSource(char)
}

// A wildcard set's members as the source of a class; null when a range in it has no order or the set no character.
function setSource(body: string): string | null {
	let set = ""

	for (let at = 0; at < body.length;) {
		const range = setRange(body, at)

		if (range === null) return null

		if (range !== undefined) {
			set += range.source
			at += range.length

			continue
		}

		const special = body.charAt(at) === "^" ? caret(body, at + 1, false) : undefined
		const char = special?.char ?? String.fromCodePoint(body.codePointAt(at) ?? 0)

		set += setChar(char)
		at += special === undefined ? char.length : special.length + 1
	}

	return set === "" && body !== "" ? null : set
}

// An end of a range in a wildcard set, and its length in the query.
interface RangeEnd {
	// Its code point; undefined where that is not its place among the characters (^p, a mapped Windows-1252 code).
	readonly code: number | undefined
	// The Windows-1252 code it was given as.
	readonly ansi?: number
	// Whether it is a special character, and whether it is a ^nnn that names no character (literal elsewhere).
	readonly special: boolean
	readonly refused: boolean
	readonly length: number
}

function rangeEnd(body: string, at: number): RangeEnd {
	const special = body.charAt(at) === "^" ? caret(body, at + 1, false) : undefined
	const numeric = body.charAt(at) === "^" ? numericCode(body, at + 1) : undefined

	if (numeric !== undefined) {
		const { value, ansi } = numeric
		const length = numeric.length + 1

		if (!ansi) return { code: value, special: true, refused: false, length }

		const placed = value <= 0xff && ansiCodePoint(value) === value

		return { code: placed ? value : undefined, ansi: value, special: true, refused: special === undefined, length }
	}

	const char = special?.char ?? String.fromCodePoint(body.codePointAt(at) ?? 0)

	return {
		code: special !== undefined && STAND_INS.has(char) ? undefined : char.codePointAt(0),
		special: special !== undefined,
		refused: false,
		length: special === undefined ? char.length : special.length + 1
	}
}

// The range at `at` in a wildcard set; undefined when none starts there, null when its ends have no order. A code
// that names no character still bounds one, except a ^nnn against a plain character: "[^0-9]" is a caret and the
// digits.
function setRange(body: string, at: number): { readonly source: string; readonly length: number } | null | undefined {
	const from = rangeEnd(body, at)
	const dash = at + from.length

	if (body.charAt(dash) !== "-" || dash === body.length - 1) return undefined

	let to = rangeEnd(body, dash + 1)

	if (from.refused && !to.special) return undefined
	if (to.refused && !from.special) to = { code: 0x5e, special: false, refused: false, length: 1 }

	const length = from.length + 1 + to.length

	// Between two ^nnn the range is of Windows-1252 codes.
	if (from.ansi !== undefined && to.ansi !== undefined) {
		if (from.ansi > to.ansi || to.ansi > 0xff) return null

		let source = ""

		for (let code = from.ansi; code <= to.ansi; code++) source += setChar(codeChar(ansiCodePoint(code)) ?? "")

		return { source, length }
	}

	if (from.code === undefined || to.code === undefined || from.code > to.code) return null

	return { source: codePointRange(from.code, to.code, from.special || to.special), length }
}

// The code points a range can take in: no paragraph mark (code 13 is one, its stand-in is not) or inline object.
const RANGED: readonly (readonly [first: number, last: number])[] = [
	[9, 14],
	[0x20, 0x2028],
	[0x202a, 0xd7ff],
	[0xe000, 0xfffd],
	[0x10000, 0x10ffff]
]

// A range of code points as class source, with the stand-ins of the codes in it when given by code (`coded`).
function codePointRange(from: number, to: number, coded: boolean): string {
	let source = ""

	for (const [first, last] of RANGED) {
		const low = Math.max(from, first)
		const high = Math.min(to, last)

		if (low <= high) source += `\\u{${low.toString(16)}}-\\u{${high.toString(16)}}`
	}

	if (coded) {
		for (const [code, char] of CODE_CHARS) if (code >= from && code <= to) source += setChar(char)
	}

	return source
}

// Whether a wildcard set ([...]) takes in a paragraph mark.
function setHoldsParagraph(set: string): boolean {
	try {
		return new RegExp(`[${set}]`, "u").test(FindChar.paragraph)
	} catch {
		return false
	}
}

// An atom of a regular expression that could match an inline object's stand-in, made not to.
function guarded(atom: string): string {
	return `(?:(?!${OBJECT})${atom})`
}

const REGEX_PARAGRAPH = /\\u2029|\\u\{0*2029\}/i

// A regular expression with ".", its classes and its negated escapes kept off inline objects (whose stand-ins
// text cannot give back, so a replace would drop them). What is not valid is left for RegExp to refuse.
function regexSource(query: string): Built {
	let source = ""

	for (let at = 0; at < query.length; at++) {
		const char = query.charAt(at)

		if (char === "\\") {
			const next = query.charAt(at + 1)

			if ((next === "p" || next === "P") && query.charAt(at + 2) === "{") {
				const close = query.indexOf("}", at + 3)

				if (close < 0) return { source: query, spans: false, start: "", end: "" }

				source += guarded(query.slice(at, close + 1))
				at = close

				continue
			}

			source += next === "S" || next === "W" || next === "D" ? guarded(`\\${next}`) : `\\${next}`
			at++

			continue
		}

		if (char === "[") {
			let close = at + 1

			if (query.charAt(close) === "^") close++

			while (close < query.length && query.charAt(close) !== "]") close += query.charAt(close) === "\\" ? 2 : 1

			if (close >= query.length) return { source: query, spans: false, start: "", end: "" }

			source += guarded(query.slice(at, close + 1))
			at = close

			continue
		}

		source += char === "." ? guarded(".") : char
	}

	return { source, spans: REGEX_PARAGRAPH.test(query) || query.includes(FindChar.paragraph), start: "", end: "" }
}

// The query as a global, Unicode-aware pattern, case-insensitive unless asked; null for an empty query or one
// that is not valid in its syntax.
export function findPattern(query: string, options: DocxFindPatternOptions = {}): RegExp | null {
	const normalised = query.normalize("NFC")

	if (normalised.length === 0) return null

	const syntax = options.syntax ?? "literal"
	const built =
		syntax === "regex" ? regexSource(normalised) : syntax === "wildcards" ? wildcardSource(normalised) : literalSource(normalised)

	if (built === null) return null

	let source = built.source

	if (syntax === "literal" && options.wholeWord === true) {
		if (WORD_START.test(built.start)) source = `(?<!${WORD_CLASS})${source}`
		if (WORD_END.test(built.end)) source = `${source}(?!${WORD_CLASS})`
	}

	let pattern: RegExp

	try {
		pattern = new RegExp(source, options.caseSensitive === true || syntax === "wildcards" ? "gu" : "giu")
	} catch {
		return null
	}

	if (built.spans) spanning.add(pattern)

	return pattern
}

// Moves `pattern` on past an empty match, by a whole code point: from inside a surrogate pair a search with the u flag
// goes back to the pair's start, and would find the same match for ever.
export function passEmptyMatch(pattern: RegExp, match: RegExpExecArray): void {
	const at = match.index

	pattern.lastIndex = at + ((match.input.codePointAt(at) ?? 0) > 0xffff ? 2 : 1)
}

// Whether a find with `pattern` (made by findPattern()) can match a paragraph mark (so goes across paragraphs).
export function findSpansParagraphs(pattern: RegExp): boolean {
	return spanning.has(pattern)
}

// How a query writes a stand-in: with Word's special characters, or in a regular expression (which has none for an
// inline object: it matches none).
const WORD_QUERY: ReadonlyMap<string, string> = new Map([
	...["t", "l", "m", "n", "~", "-", "^"].map((key): [string, string] => [CARET_CHARS[key] ?? "", `^${key}`]),
	[FindChar.footnote, "^f"],
	[FindChar.endnote, "^e"],
	[FindChar.graphic, "^g"]
])
const REGEX_QUERY: ReadonlyMap<string, string> = new Map([
	[FindChar.tab, "\\t"],
	[FindChar.lineBreak, "\\n"],
	[FindChar.pageBreak, "\\f"],
	[FindChar.columnBreak, "\\x0E"],
	[FindChar.softHyphen, "\\xAD"]
])
// What a wildcard query reads as more than itself (outside a set).
const WILDCARDS = "\\?*@<>[]{}()"
const OBJECT_CHAR = new RegExp(OBJECT, "u")

// The query that finds `text` (as searched text holds it: FindChar stand-ins for what is not a character) as it
// is; undefined when `syntax` has none for an inline object in it.
export function findQuery(text: string, syntax: DocxFindSyntax = "literal"): string | undefined {
	const codes = syntax === "regex" ? REGEX_QUERY : WORD_QUERY
	let query = ""

	// By code point: half of a character outside the BMP can equal an object's stand-in.
	for (const char of text) {
		const code = codes.get(char)

		if (code !== undefined) query += code
		else if (OBJECT_CHAR.test(char)) return undefined
		else if (syntax === "regex") query += escapeChar(char)
		else query += syntax === "wildcards" && WILDCARDS.includes(char) ? `\\${char}` : char
	}

	return query
}

// A replacement: text (FindChar stand-ins for breaks and tabs) and groups of the match to insert (0: all of it).
export type ReplacementPiece = string | number

// A replacement as `syntax` reads it: literal and wildcards take Word's special characters (^p, ^t, ^& the
// found text...), wildcards \1 to \9 the groups; regex takes LibreOffice's ($0 to $9 and & the groups, \n a
// paragraph break, \t a tab, \ escaping the next character).
export function replacementPieces(replacement: string, syntax: DocxFindSyntax = "literal"): readonly ReplacementPiece[] {
	const out: ReplacementPiece[] = []
	let text = ""
	const group = (index: number): void => {
		if (text.length > 0) out.push(text)

		text = ""
		out.push(index)
	}

	for (let at = 0; at < replacement.length; at++) {
		const char = replacement.charAt(at)
		const next = replacement.charAt(at + 1)

		if (syntax === "regex") {
			if (char === "&") group(0)
			else if (char === "$" && /\d/.test(next)) {
				group(Number(next))
				at++
			} else if (char === "\\" && next !== "") {
				text += next === "n" ? FindChar.paragraph : next === "t" ? FindChar.tab : next
				at++
			} else text += char

			continue
		}

		if (char === "^") {
			if (next === "&") {
				group(0)
				at++

				continue
			}

			const special = caret(replacement, at + 1, false)

			if (special?.char !== undefined) {
				text += special.char
				at += special.length

				continue
			}
		} else if (char === "\\" && syntax === "wildcards" && next !== "") {
			if (/\d/.test(next)) group(Number(next))
			else text += next

			at++

			continue
		}

		text += char
	}

	if (text.length > 0) out.push(text)

	return out
}

// What a special-character menu inserts for `kind` in `field` under `syntax`; undefined where it has none.
export type FindSpecial =
	| "paragraph"
	| "tab"
	| "lineBreak"
	| "pageBreak"
	| "anyCharacter"
	| "anyDigit"
	| "anyLetter"
	| "whiteSpace"
	| "foundText"
	| "footnote"
	| "endnote"
	| "graphic"

export const FIND_SPECIALS: readonly FindSpecial[] = [
	"paragraph",
	"tab",
	"lineBreak",
	"pageBreak",
	"anyCharacter",
	"anyDigit",
	"anyLetter",
	"whiteSpace",
	"footnote",
	"endnote",
	"graphic",
	"foundText"
]

const WORD_SPECIALS: Readonly<Record<FindSpecial, readonly [find: string | undefined, replace: string | undefined]>> = {
	paragraph: ["^p", "^p"],
	tab: ["^t", "^t"],
	lineBreak: ["^l", "^l"],
	pageBreak: ["^m", "^m"],
	anyCharacter: ["^?", undefined],
	anyDigit: ["^#", undefined],
	anyLetter: ["^$", undefined],
	whiteSpace: ["^w", undefined],
	footnote: ["^f", undefined],
	endnote: ["^e", undefined],
	graphic: ["^g", undefined],
	foundText: [undefined, "^&"]
}

const REGEX_SPECIALS: Readonly<Record<FindSpecial, readonly [find: string | undefined, replace: string | undefined]>> = {
	paragraph: [undefined, "\\n"],
	tab: ["\\t", "\\t"],
	lineBreak: ["\\n", undefined],
	pageBreak: ["\\f", undefined],
	anyCharacter: [".", undefined],
	anyDigit: ["\\d", undefined],
	anyLetter: ["\\p{L}", undefined],
	whiteSpace: ["\\s+", undefined],
	footnote: [undefined, undefined],
	endnote: [undefined, undefined],
	graphic: [undefined, undefined],
	foundText: [undefined, "$0"]
}

export function findSpecialCode(kind: FindSpecial, field: "find" | "replace", syntax: DocxFindSyntax = "literal"): string | undefined {
	const codes = (syntax === "regex" ? REGEX_SPECIALS : WORD_SPECIALS)[kind]

	if (syntax === "wildcards" && field === "find" && kind === "anyCharacter") return "?"

	return field === "find" ? codes[0] : codes[1]
}
