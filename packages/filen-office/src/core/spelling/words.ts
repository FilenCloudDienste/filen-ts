import { WORD_KANA, WORD_LOWER, WORD_NUMBER, WORD_UPPER } from "../text/wordBreak"
import type { SpellingChecker, SpellingKind } from "./checker"

// Spelling word rules: which words are looked up, how a lookup is answered, repeated words, and the timers and
// dictionary choice a spelling pass runs on. Every editor's spelling (documents, slide text) scans by these.

// Longer "words" (identifiers, encoded data) are not checked.
export const MAX_WORD_LENGTH = 100

const RIGHT_QUOTE = "’"
const SOFT_HYPHEN = "\u00ad"
const WORD_JOINER = "\u2060"
const INVISIBLE = /[\u00ad\u2060]/g
// Combining diacritical marks: text with them may be decomposed (NFD), while dictionaries and the user's
// dictionary hold precomposed (NFC) words.
const COMBINING_MARK = /[̀-ͯ]/

// A word without its soft hyphens and word joiners: they stand inside words, and no dictionary lists them.
export function withoutInvisible(word: string): string {
	return word.includes(SOFT_HYPHEN) || word.includes(WORD_JOINER) ? word.replace(INVISIBLE, "") : word
}

// The form a word is looked up in: without invisible characters, in NFC, with typographic apostrophes as ASCII ones,
// which every dictionary lists (some also map U+2019 themselves, others do not). Only words with a combining mark
// are normalised.
export function spellingQuery(word: string): string {
	const plain = withoutInvisible(word)
	const composed = COMBINING_MARK.test(plain) ? plain.normalize("NFC") : plain

	return composed.includes(RIGHT_QUOTE) ? composed.replaceAll(RIGHT_QUOTE, "'") : composed
}

// Suggestions in the apostrophe style of the word they replace.
export function inWordStyle(word: string, suggestions: readonly string[]): readonly string[] {
	return word.includes(RIGHT_QUOTE) ? suggestions.map(suggestion => suggestion.replaceAll("'", RIGHT_QUOTE)) : suggestions
}

// Offsets relative to the paragraph's content start.
export interface RelativeIssue {
	readonly from: number
	readonly to: number
	readonly kind: SpellingKind
	readonly word: string
	readonly language: string
	readonly dictionary: string
}

export interface ParagraphScan {
	readonly issues: readonly RelativeIssue[]
	// Every word had a verdict: the result stays right until the paragraph or the verdicts change.
	readonly complete: boolean
}

// Internet and file addresses, Word's way: whitespace-separated tokens that are URLs (a scheme with "://",
// or www., mailto:, file:), e-mail addresses, or Windows, UNC and Unix paths. Each test is anchored or an
// indexOf on one token, so the cost stays linear however long a token is (encoded data, say).
const TOKEN = /[^\s￼]+/g
const MAYBE_ADDRESS = /[:@\\/]|www/i
const SCHEME_CHAR = /[a-z0-9+.-]/i
const LETTER = /[a-z]/i
const PREFIX = /^(?:www\d{0,3}\.|mailto:|file:)/i
const DRIVE = /^[a-z]:\\/i
const LEADING_PUNCTUATION = /^[("'<[{“‘]*/

function isAddress(token: string): boolean {
	const scheme = token.indexOf("://")

	if (scheme > 0) {
		// The scheme: the scheme characters right before "://", from their first letter.
		let start = scheme

		while (start > 0 && SCHEME_CHAR.test(token.charAt(start - 1))) start--
		while (start < scheme && !LETTER.test(token.charAt(start))) start++

		if (start < scheme) return true
	}

	const at = token.indexOf("@")

	if (at > 0 && token.indexOf(".", at + 2) > at + 1) return true

	const body = token.slice(LEADING_PUNCTUATION.exec(token)?.[0].length ?? 0)

	if (PREFIX.test(body) || DRIVE.test(body) || body.startsWith("\\\\")) return true

	// A Unix path: "/" or "~/" first and a second "/" after a name ("/usr/bin", not "and/or").
	const path = body.startsWith("~/") ? 1 : body.startsWith("/") ? 0 : -1

	return path >= 0 && body.length > path + 1 && body[path + 1] !== "/" && body.indexOf("/", path + 2) > path + 1
}

// The addresses in `text` as [from, to) pairs, ascending.
export function addressSpans(text: string): number[] {
	const spans: number[] = []

	if (!MAYBE_ADDRESS.test(text)) return spans

	TOKEN.lastIndex = 0

	for (let match = TOKEN.exec(text); match !== null; match = TOKEN.exec(text)) {
		const token = withoutInvisible(match[0])

		if (MAYBE_ADDRESS.test(token) && isAddress(token)) spans.push(match.index, match.index + match[0].length)
	}

	return spans
}

export interface SpellingTimers {
	set(callback: () => void, ms: number): unknown
	clear(handle: unknown): void
}

// The host's setTimeout and clearTimeout; `option` names the option that supplies them where there are none.
export function defaultTimers(option: string): SpellingTimers {
	const set: unknown = Reflect.get(globalThis, "setTimeout")
	const clear: unknown = Reflect.get(globalThis, "clearTimeout")

	if (typeof set !== "function" || typeof clear !== "function") throw new Error(`No timers: pass ${option}`)

	return {
		set: (callback, ms) => (set as (callback: () => void, ms: number) => unknown)(callback, ms),
		clear: handle => (clear as (handle: unknown) => void)(handle)
	}
}

// The checker's dictionary per language, asked once.
export class DictionaryChoice {
	private readonly checker: SpellingChecker
	private readonly dictionaries = new Map<string, string | undefined>()

	constructor(checker: SpellingChecker) {
		this.checker = checker
	}

	for(language: string): string | undefined {
		if (this.dictionaries.has(language)) return this.dictionaries.get(language)

		const dictionary = this.checker.dictionaryFor(language)

		this.dictionaries.set(language, dictionary)

		return dictionary
	}
}

// Only spaces (no-break and word joiner included) in [from, to), and at least one: what may stand between a word
// and its repetition.
export function spacesOnly(text: string, from: number, to: number): boolean {
	for (let i = from; i < to; i++) {
		const code = text.charCodeAt(i)

		if (code !== 0x20 && code !== 0xa0 && code !== 0x2060) return false
	}

	return from < to
}

export interface WordRules {
	readonly ignoreUppercase: boolean
	readonly ignoreWordsWithNumbers: boolean
	readonly ignoreAddresses: boolean
}

// The words of one paragraph's text, in order: repeated words, which are looked up and their verdicts. Per word the
// order is repeats (when repeated words are flagged), then looksUp, then the caller's own skips (ignored words, no
// language or dictionary), then verdict.
export class ParagraphWords {
	private readonly text: string
	private readonly rules: WordRules
	private readonly checker: SpellingChecker
	private readonly unknown: Map<string, Set<string>>
	private readonly addresses: readonly number[]
	private address = 0
	// The previous word (lower case) and where it ended, for repeated words.
	private previous: string | undefined = undefined
	private previousEnd = 0

	// `unknown` (dictionary -> words) collects the words without a verdict, for the caller to check.
	constructor(text: string, rules: WordRules, checker: SpellingChecker, unknown: Map<string, Set<string>>) {
		this.text = text
		this.rules = rules
		this.checker = checker
		this.unknown = unknown
		this.addresses = rules.ignoreAddresses ? addressSpans(text) : []
	}

	// A segment without letters at [start, end): anything but spaces parts a word from its repetition.
	between(start: number, end: number): void {
		if (!spacesOnly(this.text, start, end)) this.previous = undefined
	}

	// A word that is not checked (not proofed, no language): it parts the words around it.
	skipped(): void {
		this.previous = undefined
	}

	// The word at [start, end) in lower case and without invisible characters when it repeats the previous word with
	// only spaces between, else undefined. Every checked word passes through here, in text order, while repeated words
	// are flagged.
	repeats(word: string, start: number, end: number): string | undefined {
		const lower = withoutInvisible(word).toLowerCase()
		const repeated = this.previous === lower && spacesOnly(this.text, this.previousEnd, start)

		this.previous = lower
		this.previousEnd = end

		return repeated ? lower : undefined
	}

	// Whether the word at [start, end) (wordSegments flags) is looked up: kana, words with numbers, all capitals,
	// overlong words, internal dots and underscores (abbreviations, domain names, identifiers) and addresses are not.
	// Words are asked in text order.
	looksUp(word: string, start: number, end: number, flags: number): boolean {
		const rules = this.rules

		if ((flags & WORD_KANA) !== 0) return false
		if (rules.ignoreWordsWithNumbers && (flags & WORD_NUMBER) !== 0) return false
		if (rules.ignoreUppercase && (flags & WORD_UPPER) !== 0 && (flags & WORD_LOWER) === 0) return false
		if (word.length > MAX_WORD_LENGTH || word.includes(".") || word.includes("_")) return false

		const addresses = this.addresses

		while (this.address < addresses.length && (addresses[this.address + 1] ?? 0) <= start) this.address += 2

		return this.address >= addresses.length || (addresses[this.address] ?? 0) >= end
	}

	// The verdict on a word's spelling query ending at `end`: true correct, false misspelled, undefined unknown (the
	// query is collected). Dictionaries list abbreviations with their period ("etc."): a word before a period may be one.
	verdict(dictionary: string, query: string, end: number): boolean | undefined {
		const dotted = this.text.charCodeAt(end) === 0x2e
		let correct = this.checker.known(dictionary, query)

		if (correct === false && dotted) correct = this.checker.known(dictionary, `${query}.`)

		if (correct !== undefined) return correct

		let words = this.unknown.get(dictionary)

		if (words === undefined) {
			words = new Set()
			this.unknown.set(dictionary, words)
		}

		words.add(query)

		if (dotted) words.add(`${query}.`)

		return undefined
	}
}
