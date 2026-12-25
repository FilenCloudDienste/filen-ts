import type { Node } from "prosemirror-model"
import type { EditorState, Transaction } from "prosemirror-state"
import { ZERO_WIDTH_ATOMS, docxSchema } from "./schema"

// AutoCorrect as you type, as Word's (AutoCorrect and AutoFormat As You Type) and Writer's: when a word ends
// (Space, Tab, a line break or Enter; punctuation typed after it is read with it), the replacement list ((c) → ©, teh → the), dashes
// ("a--b" → "a—b", "a - b" → "a – b"), ordinals (1st with a superscript suffix), fractions (1/2 → ½), the first
// letter of a sentence and TWo INitial CApitals. Every change keeps the formatting of the text it replaces.

const nodes = docxSchema.nodes
const marks = docxSchema.marks

export interface AutoCorrectOptions {
	// The replacement list, dashes, ordinals and fractions.
	readonly replace: boolean
	// The first letter of a sentence, and TWo INitial CApitals.
	readonly capitalize: boolean
	// Whether an ordinal's suffix is raised: direct formatting, which document protection may forbid.
	readonly superscript: boolean
	// Straight quotes typed become curly ones: an apostrophe the replacement list adds is curly too.
	readonly quotes: boolean
}

// The longest typed text an entry or a check reads.
const MAX_WORD = 64
// How far back the text before a word is read (the end of the previous sentence).
const MAX_CONTEXT = 24
const OBJECT = "￼"
// Characters around a word that are not part of it: opening quotes and brackets before, closing ones and
// sentence punctuation after.
const OPENERS = new Set(['"', "'", "“", "‘", "„", "‚", "«", "(", "[", "{", "<"])
const CLOSERS = new Set(['"', "'", "”", "’", "»", ")", "]", "}", ">", ".", ",", ";", ":", "!", "?", "…"])
// What completes a symbol entry when typed ("(c)", "-->", "..."): the entry is replaced at once.
export const COMPLETES: ReadonlySet<string> = new Set([")", ">", "."])

// Replacements in every language (Word's and Writer's default symbol entries).
const SYMBOLS: ReadonlyMap<string, string> = new Map([
	["(c)", "©"],
	["(C)", "©"],
	["(r)", "®"],
	["(R)", "®"],
	["(tm)", "™"],
	["(TM)", "™"],
	["(e)", "€"],
	["(E)", "€"],
	["...", "…"],
	["-->", "→"],
	["<--", "←"],
	["==>", "⇒"],
	["<==", "⇐"],
	["<=>", "⇔"]
])

// Fractions with a character of their own (Word's AutoFormat "Fractions (1/2) with fraction character (½)").
const FRACTIONS: ReadonlyMap<string, string> = new Map([
	["1/2", "½"],
	["1/4", "¼"],
	["3/4", "¾"]
])

// Common English typing errors (a part of Word's default English list), in lower case.
const ENGLISH: ReadonlyMap<string, string> = new Map([
	["abbout", "about"],
	["abotu", "about"],
	["accomodate", "accommodate"],
	["acheive", "achieve"],
	["acn", "can"],
	["adn", "and"],
	["agian", "again"],
	["alot", "a lot"],
	["alwasy", "always"],
	["amke", "make"],
	["aslo", "also"],
	["becuase", "because"],
	["beleive", "believe"],
	["bcak", "back"],
	["cna", "can"],
	["comming", "coming"],
	["committment", "commitment"],
	["definately", "definitely"],
	["doens't", "doesn't"],
	["dont", "don't"],
	["doesnt", "doesn't"],
	["didnt", "didn't"],
	["ehr", "her"],
	["embarass", "embarrass"],
	["enviroment", "environment"],
	["existance", "existence"],
	["fo", "of"],
	["foward", "forward"],
	["freind", "friend"],
	["goverment", "government"],
	["hte", "the"],
	["htis", "this"],
	["i", "I"],
	["i'm", "I'm"],
	["i've", "I've"],
	["i'll", "I'll"],
	["i'd", "I'd"],
	["isnt", "isn't"],
	["knwo", "know"],
	["konw", "know"],
	["occured", "occurred"],
	["occurence", "occurrence"],
	["recieve", "receive"],
	["recieved", "received"],
	["seperate", "separate"],
	["shoudl", "should"],
	["taht", "that"],
	["teh", "the"],
	["tehy", "they"],
	["thier", "their"],
	["thsi", "this"],
	["tihs", "this"],
	["tommorow", "tomorrow"],
	["truely", "truly"],
	["untill", "until"],
	["wasnt", "wasn't"],
	["whcih", "which"],
	["wich", "which"],
	["wiht", "with"],
	["wont", "won't"],
	["wouldnt", "wouldn't"],
	["yoru", "your"],
	["youre", "you're"]
])

// Words a period follows without ending the sentence (lower case, without the period).
const ABBREVIATIONS: ReadonlySet<string> = new Set([
	"al",
	"approx",
	"ca",
	"cf",
	"co",
	"dept",
	"dr",
	"e.g",
	"eg",
	"etc",
	"fig",
	"i.e",
	"ie",
	"inc",
	"jr",
	"ltd",
	"mr",
	"mrs",
	"ms",
	"no",
	"nr",
	"p",
	"pp",
	"prof",
	"sr",
	"st",
	"vol",
	"vs",
	"a.m",
	"p.m",
	"z.b",
	"bzw",
	"usw",
	"ggf",
	"vgl"
])

// Words two capitals start that stay as typed (Word's INitial CAps exceptions): units with a decimal prefix.
const TWO_CAPITALS_EXCEPTIONS: ReadonlySet<string> = new Set(
	["Hz", "Wh", "Pa", "Bq", "Gy", "Sv", "Wb", "Ah", "Bps", "Ws"].flatMap(unit =>
		["K", "M", "G", "T", "P", "E"].map(prefix => prefix + unit)
	)
)

const LOWER_WORD = /^\p{Ll}[\p{Ll}'’-]*$/u
const TWO_CAPITALS = /^\p{Lu}\p{Lu}\p{Ll}+$/u
const DOUBLE_HYPHEN = /^([\p{L}\p{N}]+)--([\p{L}\p{N}]+)$/u
const ORDINAL = /^(\d+)(st|nd|rd|th)$/
const DUTCH = /^nl(?:-|$)/i
const ADDRESS = /[@/\\]|:\/\/|^www\./i

// One change: text in [from, to) replaced, or a mark added there.
type Edit =
	| { readonly kind: "text"; readonly from: number; readonly to: number; readonly text: string }
	| { readonly kind: "superscript"; readonly from: number; readonly to: number }

// The text of a paragraph before `end`: its last characters (MAX_WORD + MAX_CONTEXT at most) with the document
// position of each. Range markers and proofing marks are skipped (they have no text); a tab reads "\t", a break
// "\n", any other inline node and deleted, moved-away or linked text OBJECT. `start`: whether it reaches the
// paragraph's start. Undefined in a field's code or result.
interface TextBefore {
	readonly text: string
	readonly positions: readonly number[]
	readonly start: boolean
}

function textBefore(paragraph: Node, paragraphStart: number, end: number): TextBefore | undefined {
	const keep = MAX_WORD + MAX_CONTEXT
	let fields = 0
	let count = 0
	let pos = paragraphStart

	// The children before `end`, and whether it lies in a field.
	for (; count < paragraph.childCount && pos < end; count++) {
		const child = paragraph.child(count)

		if (child.type === nodes.field_char) {
			const kind = child.attrs["kind"] as string

			if (kind === "begin") fields++
			else if (kind === "end") fields = Math.max(0, fields - 1)
		}

		pos += child.nodeSize
	}

	if (fields > 0) return undefined

	// Read back from `end`, at most `keep` characters (collected last first).
	const chars: string[] = []
	const positions: number[] = []
	let k = count - 1

	for (; k >= 0 && chars.length < keep; k--) {
		const child = paragraph.child(k)

		pos -= child.nodeSize

		if (child.isText) {
			const text = child.text ?? ""
			const unusable = child.marks.some(
				mark => mark.type === marks.link || mark.type === marks.deletion || mark.type === marks.move_from
			)

			for (let c = Math.min(text.length, end - pos) - 1; c >= 0 && chars.length < keep; c--) {
				chars.push(unusable ? OBJECT : text.charAt(c))
				positions.push(pos + c)
			}
		} else if (child.type === nodes.tab) {
			chars.push("\t")
			positions.push(pos)
		} else if (child.type === nodes.break) {
			chars.push("\n")
			positions.push(pos)
		} else if (!ZERO_WIDTH_ATOMS.has(child.type)) {
			chars.push(OBJECT)
			positions.push(pos)
		}
	}

	// It reaches the paragraph's start when nothing but zero-width marks is left before it.
	let start = chars.length < keep

	for (; k >= 0 && start; k--) {
		start = ZERO_WIDTH_ATOMS.has(paragraph.child(k).type)
	}

	return { text: chars.reverse().join(""), positions: positions.reverse(), start }
}

// The span [from, to) of the text's characters (indices), as document positions; undefined when a skipped node
// (a zero-width mark) lies inside it, which a replacement would remove.
function span(before: TextBefore, from: number, to: number): { readonly from: number; readonly to: number } | undefined {
	const first = before.positions[from]
	const last = before.positions[to - 1]

	if (first === undefined || last === undefined || last - first !== to - from - 1) return undefined

	return { from: first, to: last + 1 }
}

// The entry for `word` in `table`: as listed, or capitalised or in capitals as typed ("Teh" → "The", "TEH" → "THE").
function lookup(table: ReadonlyMap<string, string>, word: string): string | undefined {
	const exact = table.get(word)

	if (exact !== undefined) return exact

	const lower = word.toLowerCase()

	if (lower === word) return undefined

	const found = table.get(lower)

	if (found === undefined) return undefined
	if (word.length > 1 && word === word.toUpperCase()) return found.toUpperCase()
	if (word.charAt(0) !== lower.charAt(0) && word.slice(1) === lower.slice(1)) return found.charAt(0).toUpperCase() + found.slice(1)

	return undefined
}

// The ENGLISH entry for `word`, its apostrophe read as either form and kept as typed; one the entry adds ("dont" →
// "don't") is curly with `quotes`.
function englishEntry(word: string, quotes: boolean): string | undefined {
	const entry = lookup(ENGLISH, word.replaceAll("’", "'"))
	const curly = word.includes("’") || (quotes && !word.includes("'"))

	return curly ? entry?.replaceAll("'", "’") : entry
}

function upperFirst(word: string, language: string | null | undefined): string {
	// Dutch ij is one letter.
	if (language !== null && language !== undefined && DUTCH.test(language) && word.startsWith("ij")) return `IJ${word.slice(2)}`

	const first = String.fromCodePoint(word.codePointAt(0) ?? 0)
	let upper = first.toUpperCase()

	if (language !== null && language !== undefined) {
		try {
			upper = first.toLocaleUpperCase(language)
		} catch {
			// An invalid language tag: the default mapping.
		}
	}

	return upper + word.slice(first.length)
}

function isEnglish(language: string | null | undefined): boolean {
	return language === null || language === undefined || /^en(?:-|$)/i.test(language)
}

// Whether the text before a word (`prefix`, ending in white space) ends a sentence, or `start` the paragraph.
function sentenceStart(prefix: string, start: boolean): boolean {
	const trimmed = prefix.replace(/[ \t\n ]+$/u, "")

	if (trimmed === "") return start
	if (trimmed.length === prefix.length) return false

	let end = trimmed.length

	while (end > 0 && CLOSERS.has(trimmed.charAt(end - 1)) && !".!?".includes(trimmed.charAt(end - 1))) end--

	const mark = trimmed.charAt(end - 1)

	if (mark === "!" || mark === "?") return true
	if (mark !== ".") return false

	// An ellipsis ("..."), an abbreviation or an initial before the period does not end the sentence.
	if (trimmed.charAt(end - 2) === ".") return false

	const space = Math.max(trimmed.lastIndexOf(" ", end - 1), trimmed.lastIndexOf("\t", end - 1), trimmed.lastIndexOf("\n", end - 1))
	let word = trimmed.slice(space + 1, end - 1)

	while (word !== "" && OPENERS.has(word.charAt(0))) word = word.slice(1)

	// A word with periods inside ("U.S.", "Ph.D.", "a.k.a.") is an abbreviation.
	if (word === "" || /^\d+$/.test(word) || [...word].length === 1 || word.includes(".")) return false

	return !ABBREVIATIONS.has(word.toLowerCase())
}

// The AutoCorrect of the word that ends at `end` in `paragraph` (whose content starts at `paragraphStart`): the
// transaction, or null when nothing changes. `typed`: the character typed at `end` that ended the word (a space,
// or a character that completes a symbol entry, see COMPLETES); undefined for a tab, a break or Enter.
// `language`: the w:lang of the text there.
export function autoCorrect(
	state: EditorState,
	paragraph: Node,
	paragraphStart: number,
	end: number,
	options: AutoCorrectOptions,
	language: string | null | undefined,
	typed?: string
): Transaction | null {
	if (paragraph.type !== nodes.paragraph || (!options.replace && !options.capitalize)) return null

	const before = textBefore(paragraph, paragraphStart, end)

	if (before === undefined) return null

	const text = before.text
	let wordStart = text.length

	while (wordStart > 0 && !/[\s\ufffc]/u.test(text.charAt(wordStart - 1))) wordStart--

	const raw = text.slice(wordStart)

	if (raw.length > MAX_WORD) return null

	const edits: Edit[] = []

	// A symbol entry the typed character completes ("(c)", "-->", "..."): replaced at once, as Word does.
	if (typed !== undefined && COMPLETES.has(typed) && options.replace) {
		const symbol = symbolEntry(raw + typed, true)
		const at = symbol === undefined ? undefined : span(before, text.length - symbol.length + 1, text.length)

		if (symbol !== undefined && (at === undefined ? symbol.length === 1 : at.to === end)) {
			edits.push({ kind: "text", from: at?.from ?? end, to: end + 1, text: symbol.replacement })

			return apply(state, edits)
		}
	}

	if (raw === "" || (typed !== undefined && typed !== " ")) return null

	if (options.replace) {
		const symbol = symbolEntry(raw, false)

		if (symbol !== undefined) {
			const at = span(before, text.length - symbol.length, text.length)

			if (at !== undefined) edits.push({ kind: "text", ...at, text: symbol.replacement })

			return apply(state, edits)
		}
	}

	// The word without the quotes and brackets around it and the punctuation after it.
	let from = wordStart
	let to = text.length

	while (from < to && OPENERS.has(text.charAt(from))) from++
	while (to > from && CLOSERS.has(text.charAt(to - 1))) to--

	const word = text.slice(from, to)

	if (word === "" || (ADDRESS.test(word) && !FRACTIONS.has(word))) return null

	let corrected = word

	if (options.replace) {
		const entry = (isEnglish(language) ? englishEntry(word, options.quotes) : undefined) ?? FRACTIONS.get(word)
		const dashed = DOUBLE_HYPHEN.exec(word)

		if (entry !== undefined) corrected = entry
		else if (dashed !== null) corrected = `${dashed[1]}—${dashed[2]}`

		const ordinal = options.superscript && entry === undefined && isEnglish(language) ? ORDINAL.exec(word) : null

		if (ordinal !== null && ordinalSuffix(Number(ordinal[1])) === ordinal[2]) {
			const suffix = span(before, to - 2, to)

			if (suffix !== undefined && !superscriptAt(state.doc, suffix.from)) edits.push({ kind: "superscript", ...suffix })
		}

		// "a - b" and "a -- b": an en dash, once the word after the hyphens ends.
		const hyphens = /\S[ \u00a0](--?)[ \u00a0]$/u.exec(text.slice(0, wordStart))

		if (hyphens !== null && /[\p{L}\p{N}]/u.test(word)) {
			const length = hyphens[1]?.length ?? 1
			const at = span(before, wordStart - 1 - length, wordStart - 1)

			if (at !== undefined) edits.push({ kind: "text", ...at, text: "–" })
		}
	}

	if (options.capitalize) {
		if (
			TWO_CAPITALS.test(corrected) &&
			corrected.slice(2) !== "s" &&
			!TWO_CAPITALS_EXCEPTIONS.has(corrected) &&
			// The Dutch letter IJ (IJsland), in Dutch names in any language.
			!corrected.startsWith("IJ") &&
			// A unit after a number ("5 GHz").
			!/\d[ \u00a0]$/u.test(text.slice(0, from))
		) {
			corrected = corrected.charAt(0) + corrected.slice(1).toLowerCase()
		} else if (LOWER_WORD.test(corrected) && sentenceStart(text.slice(0, wordStart), before.start)) {
			corrected = upperFirst(corrected, language)
		}
	}

	if (corrected !== word) {
		const at = span(before, from, to)

		if (at !== undefined) edits.push({ kind: "text", ...at, text: corrected })
	}

	return apply(state, edits)
}

// The symbol entry `raw` ends with: as a whole word, after opening quotes or brackets, or
// right after a word when the entry starts with a symbol ("Brand(tm)"). With `completed`, one whose last
// character completes it (see COMPLETES), else one ending otherwise.
function symbolEntry(raw: string, completed: boolean): { readonly length: number; readonly replacement: string } | undefined {
	for (let start = 0; start < raw.length; start++) {
		const key = raw.slice(start)

		if (start > 0 && !OPENERS.has(raw.charAt(start - 1)) && /^[\p{L}\p{N}]/u.test(key)) continue

		const replacement = SYMBOLS.get(key)

		if (replacement !== undefined && /[^\p{L}\p{N}]$/u.test(key) && COMPLETES.has(key.charAt(key.length - 1)) === completed)
			return { length: key.length, replacement }
	}

	return undefined
}

// The English ordinal suffix of `value` (1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st).
function ordinalSuffix(value: number): string {
	const tens = value % 100

	if (tens >= 11 && tens <= 13) return "th"

	switch (value % 10) {
		case 1:
			return "st"
		case 2:
			return "nd"
		case 3:
			return "rd"
		default:
			return "th"
	}
}

function superscriptAt(doc: Node, pos: number): boolean {
	return marks.vert_align.isInSet(doc.resolve(pos + 1).marks())?.attrs["value"] === "superscript"
}

// The edits as one transaction (last first, so earlier positions hold), each new text with the formatting of the
// text it replaces; null without any.
function apply(state: EditorState, edits: readonly Edit[]): Transaction | null {
	if (edits.length === 0) return null

	const tr = state.tr
	const sorted = [...edits].sort((a, b) => b.from - a.from)

	for (const edit of sorted) {
		if (edit.kind === "superscript") {
			tr.addMark(edit.from, edit.to, marks.vert_align.create({ value: "superscript" }))
		} else {
			const formatting = tr.doc.resolve(edit.from + 1).marks()

			tr.replaceWith(edit.from, edit.to, docxSchema.text(edit.text, formatting))
		}
	}

	// What is typed next keeps the formatting it was to have.
	if (state.storedMarks !== null) tr.setStoredMarks(state.storedMarks)

	return tr
}
