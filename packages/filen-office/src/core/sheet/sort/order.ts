import type { SheetSortBy, SheetSortKey } from "../protocol"
import { schemaIcon } from "../cf/layers"

// Excel's sort order ("Sort data in a workbook in the browser", support.microsoft.com, "Default sort orders"): in an
// ascending sort numbers (dates are numbers) come first, from the smallest negative to the largest positive, then
// text, then logical values (FALSE before TRUE), then errors (all equal); blank cells are last whatever the
// direction, and a descending sort reverses everything else. Text sorts left to right, character by character, in
// the order 0-9, space ! " # $ % & ( ) * , . / : ; ? @ [ \ ] ^ _ ` { | } ~ + < = >, then the letters; apostrophes
// and hyphens are ignored, except that of two texts equal but for a hyphen the one with the hyphen sorts last. A
// sort is case-insensitive unless asked: then a lowercase letter sorts before its uppercase one (a A b B ...).
//
// The page is silent on letters outside A-Z: accented Latin letters sort with their base letter, after it when the
// texts are otherwise equal (as Windows sorts them), whether composed or not; letters of other scripts, and Latin
// letters past U+017F with no decomposition (ƒ, ɓ), after Z, by code point; other symbols after the listed ones, by
// code point.

export const SortType = {
	NUMBER: 0,
	TEXT: 1,
	BOOLEAN: 2,
	ERROR: 3,
	BLANK: 4
} as const

export type SortType = (typeof SortType)[keyof typeof SortType]

// One cell as a sort reads it: numbers and booleans by `number` (0 or 1), text by its key (textSortKey).
export interface SortValue {
	readonly type: SortType
	readonly number: number
	readonly key: string
}

export const BLANK_SORT_VALUE: SortValue = { type: SortType.BLANK, number: 0, key: "" }

// A SortValue a reader refills for each cell it hands to sortOrder, so reading a key allocates no object per cell.
export interface SortValueScratch {
	type: SortType
	number: number
	key: string
}

export function sortValueScratch(): SortValueScratch {
	return { type: SortType.BLANK, number: 0, key: "" }
}

// `into` holding one cell's value.
export function fillSortValue(into: SortValueScratch, type: SortType, number: number, key: string): SortValue {
	into.type = type
	into.number = number
	into.key = key

	return into
}

const SYMBOLS = ' !"#$%&()*,./:;?@[\\]^_`{|}~+<=>'
// Weights: the separator 1, digits 2-11, the listed symbols next, other symbols, then letters. Every weight is a
// single UTF-16 unit below the surrogates, so the keys compare as plain strings.
const SEPARATOR = 1
const DIGIT_BASE = 2
const SYMBOL_BASE = DIGIT_BASE + 10
const OTHER_SYMBOL_BASE = SYMBOL_BASE + SYMBOLS.length
// Other symbols by code point, folded into 0x0800 weights (a collision only ties them).
const OTHER_SYMBOL_SPAN = 0x0800
const LETTER_BASE = OTHER_SYMBOL_BASE + OTHER_SYMBOL_SPAN
// Other scripts' letters by the code point they fold to (their lower case), ranked in code point order above the
// ASCII letters. Not every code point fits below the surrogates, so these [start, end) runs that no letter folds to
// are left out (the symbol blocks, upper case letters, the surrogates, the Latin letters folded above), and the private
// use area ties: every other code point of the BMP keeps a weight of its own, in order. One in a run ties with the first
// after it (a letter a later Unicode version adds there); astral letters tie last. The accented Latin letters past
// U+017F (EXTENDED_BASES) leave their ranks here unused.
const OTHER_LETTER_BASE = LETTER_BASE + 26
const UNRANKED = Uint32Array.of(
	0x0,
	0x6b,
	0x6c,
	0xb5,
	0xb6,
	0xdf,
	0xe6,
	0x180,
	0x391,
	0x3a2,
	0x3a3,
	0x3ac,
	0x3fd,
	0x430,
	0x531,
	0x557,
	0x10a0,
	0x10c6,
	0x13a0,
	0x13f6,
	0x1c90,
	0x1cbb,
	0x1f08,
	0x1f10,
	0x1f28,
	0x1f30,
	0x1f38,
	0x1f40,
	0x1f68,
	0x1f70,
	0x1f88,
	0x1f90,
	0x1f98,
	0x1fa0,
	0x1fa8,
	0x1fb0,
	0x2000,
	0x214e,
	0x214f,
	0x2170,
	0x2185,
	0x24d0,
	0x24ea,
	0x2c30,
	0x3000,
	0x3005,
	0x3008,
	0x3040,
	0xd800,
	0xf8ff,
	0xfe30,
	0xfe50,
	0xff00,
	0xff10,
	0xff21,
	0xff3b
)
// Code points left out before each run, and in all (the last entry).
const UNRANKED_BEFORE = new Uint32Array(UNRANKED.length / 2 + 1)

for (let run = 0; run < UNRANKED.length / 2; run++)
	UNRANKED_BEFORE[run + 1] = (UNRANKED_BEFORE[run] ?? 0) + (UNRANKED[run * 2 + 1] ?? 0) - (UNRANKED[run * 2] ?? 0)

const ASTRAL_LETTER_RANK = 0x10000 - (UNRANKED_BEFORE[UNRANKED.length / 2] ?? 0)

// A folded letter's rank among the other scripts' letters: never decreasing with the code point, below
// ASTRAL_LETTER_RANK + 1.
function letterRank(code: number): number {
	if (code > 0xffff) return ASTRAL_LETTER_RANK

	// The last run starting at or before `code` (the first starts at 0).
	let low = 0
	let high = UNRANKED.length / 2

	while (low < high) {
		const mid = (low + high) >>> 1

		if ((UNRANKED[mid * 2] ?? 0) <= code) low = mid + 1
		else high = mid
	}

	const run = low - 1
	const start = UNRANKED[run * 2] ?? 0
	const end = UNRANKED[run * 2 + 1] ?? 0

	return (code < end ? start : code - (end - start)) - (UNRANKED_BEFORE[run] ?? 0)
}

const ASCII = new Uint16Array(128)

for (let code = 0; code < 128; code++) {
	if (code >= 48 && code <= 57) ASCII[code] = DIGIT_BASE + code - 48
	else if (code >= 65 && code <= 90) ASCII[code] = LETTER_BASE + code - 65
	else if (code >= 97 && code <= 122) ASCII[code] = LETTER_BASE + code - 97
	else {
		const at = SYMBOLS.indexOf(String.fromCharCode(code))

		ASCII[code] = at >= 0 ? SYMBOL_BASE + at : OTHER_SYMBOL_BASE + code
	}
}

// Accented Latin letters (Latin-1 Supplement and Latin Extended-A) by base letter: "a" for à, with the accent's rank.
// (× and ÷ are symbols: "*" and "/" mark them.)
const LATIN_BASES = [
	// U+00C0-U+00FF
	"AAAAAAA",
	"C",
	"EEEE",
	"IIII",
	"DN",
	"OOOOO*O",
	"UUUU",
	"YTs",
	"aaaaaaa",
	"c",
	"eeee",
	"iiii",
	"dn",
	"ooooo/o",
	"uuuu",
	"yty",
	// U+0100-U+017F
	"AaAaAa",
	"CcCcCcCc",
	"DdDd",
	"EeEeEeEeEe",
	"GgGgGgGg",
	"HhHh",
	"IiIiIiIiIiIi",
	"Jj",
	"Kkk",
	"LlLlLlLlLl",
	"NnNnNnn",
	"Nn",
	"OoOoOoOo",
	"RrRrRr",
	"SsSsSsSs",
	"TtTtTt",
	"UuUuUuUuUuUu",
	"Ww",
	"YyY",
	"ZzZzZz",
	"s"
].join("")

// Each accented Latin letter's accent rank (1 up): its lower case's code point, which its upper case shares (Ÿ the
// rank of ÿ), so accents never tie and neither does case alone; İ, ß, ĸ, ŉ and ſ, with no pair in the block, rank
// alone.
const LATIN_ACCENTS = new Uint8Array(0x180 - 0xc0)

for (let code = 0xc0; code < 0x180; code++) {
	const lower = String.fromCharCode(code).toLowerCase()
	const paired = lower.length === 1 && lower.charCodeAt(0) >= 0xc0 && lower.charCodeAt(0) < 0x180 ? lower.charCodeAt(0) : code

	LATIN_ACCENTS[code - 0xc0] = 1 + paired - 0xc0
}

// The accented Latin letters past U+017F (Latin Extended-B, then Latin Extended Additional) by base letter, as
// LATIN_BASES: that of the letter their decomposition starts with, 0 for one without. Their accent ranks continue
// LATIN_ACCENTS' (ẞ has ß's).
const EXTENDED_B = 0x180
const EXTENDED_B_END = 0x250
const EXTENDED_ADDITIONAL = 0x1e00
const EXTENDED_ADDITIONAL_END = 0x1f00
const EXTENDED_B_SIZE = EXTENDED_B_END - EXTENDED_B
const EXTENDED_BASES = new Uint8Array(EXTENDED_B_SIZE + EXTENDED_ADDITIONAL_END - EXTENDED_ADDITIONAL)
const EXTENDED_ACCENTS = new Uint16Array(EXTENDED_BASES.length)

for (let at = 0; at < EXTENDED_BASES.length; at++) {
	const lower = String.fromCharCode(at < EXTENDED_B_SIZE ? EXTENDED_B + at : EXTENDED_ADDITIONAL + at - EXTENDED_B_SIZE).toLowerCase()
	const first = lower.normalize("NFD").charCodeAt(0)

	EXTENDED_BASES[at] = first < 128 ? first : first >= 0xc0 && first < 0x180 ? LATIN_BASES.charCodeAt(first - 0xc0) : 0
	EXTENDED_ACCENTS[at] = 1 + lower.charCodeAt(0) - 0xc0
}

// What fold() makes of a character, kept here so no object is built per character. `foldedPrimary`: the primary
// weight, 0 for a character the order ignores (apostrophe, hyphen); `foldedAccent`: 0 unaccented, else an accent's rank.
let foldedPrimary = 0
let foldedAccent = 0
let foldedUpper = false

function isUpper(char: string): boolean {
	return char !== char.toLowerCase() && char === char.toUpperCase()
}

// `char` the character as text (a surrogate pair is one), read only past ASCII.
function fold(code: number, char: string): void {
	foldedAccent = 0
	foldedUpper = false

	if (code < 128) {
		foldedPrimary = code === 39 || code === 45 ? 0 : (ASCII[code] ?? 0)
		foldedUpper = code >= 65 && code <= 90

		return
	}

	if (code >= 0xc0 && code <= 0x17f) {
		const base = LATIN_BASES.charCodeAt(code - 0xc0)

		// × and ÷ are symbols.
		if (base !== 42 && base !== 47) {
			foldedPrimary = ASCII[base] ?? 0
			foldedAccent = LATIN_ACCENTS[code - 0xc0] ?? 0
			foldedUpper = isUpper(char)

			return
		}
	}

	if ((code >= EXTENDED_B && code < EXTENDED_B_END) || (code >= EXTENDED_ADDITIONAL && code < EXTENDED_ADDITIONAL_END)) {
		const at = code < EXTENDED_B_END ? code - EXTENDED_B : code - EXTENDED_ADDITIONAL + EXTENDED_B_SIZE
		const base = EXTENDED_BASES[at] ?? 0

		if (base !== 0) {
			foldedPrimary = ASCII[base] ?? 0
			foldedAccent = EXTENDED_ACCENTS[at] ?? 0
			foldedUpper = isUpper(char)

			return
		}
	}

	// The right single quotation mark and the hyphens of General Punctuation read as the ASCII ones.
	if (code === 0x2019 || code === 0x2010 || code === 0x2011) {
		foldedPrimary = 0

		return
	}

	// A character with no case is a letter when it is outside the punctuation and symbol blocks.
	const cased = char.toLowerCase() !== char.toUpperCase()
	const symbol =
		!cased &&
		((code >= 0x80 && code <= 0xbf) ||
			code === 0xd7 ||
			code === 0xf7 ||
			(code >= 0x2000 && code <= 0x2bff) ||
			// Not 々, 〆 and 〇.
			(code >= 0x3000 && code <= 0x303f && !(code >= 0x3005 && code <= 0x3007)) ||
			(code >= 0xfe30 && code <= 0xfe4f) ||
			(code >= 0xff00 && code <= 0xff0f))

	if (symbol) {
		foldedPrimary = OTHER_SYMBOL_BASE + 128 + ((code - 128) % (OTHER_SYMBOL_SPAN - 128))

		return
	}

	const lower = cased ? (char.toLowerCase().codePointAt(0) ?? code) : code

	foldedPrimary = OTHER_LETTER_BASE + letterRank(lower)
	foldedUpper = cased && isUpper(char)
}

// textSortKey's scratch: the primary weights from 0, the accents and the cases each one past the text's length on,
// packed together before the key is read out of it as one string. A longer text has a scratch of its own, so none
// stays held.
const keyUnits = new Uint16Array(1024)
// String.fromCharCode's arguments per call.
const KEY_CHUNK = 8192

// A text's sort key: compared as plain strings, two keys order as Excel orders their texts (case-insensitive unless
// `caseSensitive`). Primary weights, then accents, then (when case counts) case, then the ignored characters.
export function textSortKey(text: string, caseSensitive: boolean): string {
	const length = text.length

	// Each part's region one longer than the text, so a separator written after a part never reaches the next.
	const stride = length + 1
	const units = stride * 3 + 1 <= keyUnits.length ? keyUnits : new Uint16Array(stride * 3 + 1)
	let count = 0
	let ignored = 0
	let accented = false
	let composed = false

	for (let i = 0; i < length; i++) {
		let code = text.charCodeAt(i)
		let width = 1

		// A combining mark after a character: the text is weighed composed, normalised only here.
		if (code >= 0x300 && code <= 0x36f && i > 0 && !composed) {
			const nfc = text.normalize("NFC")

			if (nfc !== text) return textSortKey(nfc, caseSensitive)

			composed = true
		}

		// A surrogate pair is one character.
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < length) {
			const low = text.charCodeAt(i + 1)

			if (low >= 0xdc00 && low <= 0xdfff) {
				code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00)
				width = 2
			}
		}

		fold(code, code < 128 ? "" : text.slice(i, i + width))
		i += width - 1

		if (foldedPrimary === 0) {
			ignored++

			continue
		}

		units[count] = foldedPrimary
		units[stride + count] = 1 + foldedAccent
		units[stride * 2 + count] = foldedUpper ? 2 : 1
		count++
		accented ||= foldedAccent !== 0
	}

	// Each part ends in the separator, so a text that is a prefix of another sorts first.
	let end = count

	units[end++] = SEPARATOR

	if (accented) {
		units.copyWithin(end, stride, stride + count)
		end += count
	}

	units[end++] = SEPARATOR

	if (caseSensitive) {
		units.copyWithin(end, stride * 2, stride * 2 + count)
		end += count
	}

	units[end++] = SEPARATOR
	units[end++] = 1 + Math.min(ignored, 0xd000)

	if (end <= KEY_CHUNK) return String.fromCharCode(...units.subarray(0, end))

	let key = ""

	for (let at = 0; at < end; at += KEY_CHUNK) key += String.fromCharCode(...units.subarray(at, Math.min(end, at + KEY_CHUNK)))

	return key
}

// A UTF-16 unit's primary weight, as fold gives it.
function primaryOf(code: number): number {
	fold(code, code < 128 ? "" : String.fromCharCode(code))

	return foldedPrimary
}

function isSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdfff
}

// The characters whose weight differs from that of the same letter in another case: the final sigma, the kelvin and the
// angstrom sign.
const UNEVEN_CASES = "\u03c2\u212a\u212b"

// The marks whose text a sort key is made of composed.
const COMBINING = /[\u0300-\u036f]/

// Whether two characters of different weight may be the same letter, and the texts so the same but for case.
function sameLetters(left: number, right: number, a: string, b: string): boolean {
	return (left > 127 || right > 127) && (isUneven(left) || isUneven(right)) && a.toLowerCase() === b.toLowerCase()
}

function isUneven(code: number): boolean {
	return UNEVEN_CASES.includes(String.fromCharCode(code))
}

// -1 or 1 where a primary weight orders the texts, as it does their sort keys; 0 where none does, or only the keys tell
// (a surrogate pair). Stops at the first difference; of ASCII text it builds no string.
function primaryOrder(a: string, b: string): number {
	let i = 0
	let j = 0

	while (i < a.length && j < b.length) {
		const left = a.charCodeAt(i)
		const right = b.charCodeAt(j)

		if (left !== right) {
			if (isSurrogate(left) || isSurrogate(right)) return 0

			const x = primaryOf(left)
			const y = primaryOf(right)

			// A character the order ignores is stepped over in its own text alone.
			if (x === 0 || y === 0) {
				if (x === 0) i++
				if (y === 0) j++

				continue
			}

			if (x !== y) return sameLetters(left, right, a, b) ? 0 : x < y ? -1 : 1
		}

		i++
		j++
	}

	// One text ended: the other comes after it unless the order ignores the rest of it.
	const [rest, from, side] = i < a.length ? [a, i, 1] : [b, j, -1]

	for (let at = from; at < rest.length; at++) {
		const code = rest.charCodeAt(at)

		if (isSurrogate(code)) return 0
		if (primaryOf(code) !== 0) return sameLetters(code, code, a, b) ? 0 : side
	}

	return 0
}

// Orders texts against `text` as a sort does, without regard to case: -1 before it, 1 after it, 0 for the same text. Sort
// keys are made only for texts whose primary weights tie or that hold combining marks, that of `text` once.
export function textOrder(text: string): (other: string) => number {
	const combining = COMBINING.test(text)
	let folded: string | null = null
	let key: string | null = null

	return other => {
		if (other === text) return 0

		// Weighed composed, a text with combining marks is ordered by its key alone.
		const order = combining || COMBINING.test(other) ? 0 : primaryOrder(other, text)

		if (order !== 0) return order

		const lower = other.toLowerCase()

		folded ??= text.toLowerCase()

		if (lower === folded) return 0

		const otherKey = textSortKey(other, false)

		key ??= textSortKey(text, false)

		if (otherKey !== key) return otherKey < key ? -1 : 1

		return lower < folded ? -1 : 1
	}
}

// -1, 0 or 1 for a before, equal to, or after b, ascending; blanks last in either direction.
export function compareSortValues(a: SortValue, b: SortValue, descending: boolean): number {
	if (a.type === SortType.BLANK || b.type === SortType.BLANK) return a.type === b.type ? 0 : a.type === SortType.BLANK ? 1 : -1

	let order = 0

	if (a.type !== b.type) order = a.type < b.type ? -1 : 1
	else if (a.type === SortType.TEXT) order = a.key < b.key ? -1 : a.key > b.key ? 1 : 0
	else if (a.type !== SortType.ERROR) order = a.number < b.number ? -1 : a.number > b.number ? 1 : 0

	return descending ? -order : order
}

// The order of `count` items by their keys (the first key first), stable: items equal on every key keep their order.
// `value(key, item)` reads one key of one item; what it returns is read at once, so it may hand back one object it
// refills. Each key is held as a column of types and of numbers, text by its rank among the key's texts (one sort of
// the texts), so the sort compares numbers only and keeps no object per item.
export function sortOrder(
	count: number,
	keys: readonly { readonly descending: boolean }[],
	value: (key: number, item: number) => SortValue
): Int32Array {
	const types: Uint8Array[] = []
	const numbers: Float64Array[] = []
	const descending: boolean[] = []

	for (let key = 0; key < keys.length; key++) {
		const type = new Uint8Array(count)
		const number = new Float64Array(count)
		// The key's texts and the items holding them, in item order.
		const texts: string[] = []
		const textItems: number[] = []

		for (let item = 0; item < count; item++) {
			const read = value(key, item)

			type[item] = read.type

			if (read.type === SortType.TEXT) {
				texts.push(read.key)
				textItems.push(item)
			} else number[item] = read.number
		}

		if (texts.length > 0) {
			const byKey = new Int32Array(texts.length)

			for (let k = 0; k < byKey.length; k++) byKey[k] = k

			byKey.sort((a, b) => {
				const x = texts[a] as string
				const y = texts[b] as string

				return x < y ? -1 : x > y ? 1 : 0
			})

			// Equal texts share a rank.
			let rank = 0

			for (let k = 0; k < byKey.length; k++) {
				const at = byKey[k] as number

				if (k > 0 && texts[at] !== texts[byKey[k - 1] as number]) rank++

				number[textItems[at] as number] = rank
			}
		}

		types.push(type)
		numbers.push(number)
		descending.push((keys[key] as { descending: boolean }).descending)
	}

	const order = new Int32Array(count)

	for (let item = 0; item < count; item++) order[item] = item

	order.sort((a, b) => {
		for (let key = 0; key < types.length; key++) {
			const type = types[key] as Uint8Array
			const typeA = type[a] as number
			const typeB = type[b] as number

			// Blanks last in either direction.
			if (typeA === SortType.BLANK || typeB === SortType.BLANK) {
				if (typeA === typeB) continue

				return typeA === SortType.BLANK ? 1 : -1
			}

			let compared = 0

			if (typeA !== typeB) compared = typeA < typeB ? -1 : 1
			else if (typeA !== SortType.ERROR) {
				const number = numbers[key] as Float64Array
				const x = number[a] as number
				const y = number[b] as number

				compared = x < y ? -1 : x > y ? 1 : 0
			}

			if (compared !== 0) return descending[key] === true ? -compared : compared
		}

		return a - b
	})

	return order
}

// --- Keys beyond the values ---

// One comparison sortOrder makes for a sort key (SheetSortKey): its cells' values, whether each matches the key's
// colour or icon (0) or not (1), or a custom list's rank. A custom list key compares its rank, then the values (for
// those not in it).
export interface SortPass {
	readonly key: number
	readonly read: "value" | "match" | "list"
	readonly descending: boolean
}

export function sortPasses(keys: readonly SheetSortKey[]): SortPass[] {
	const passes: SortPass[] = []

	keys.forEach((key, index) => {
		const by = key.by

		if (by === undefined) passes.push({ key: index, read: "value", descending: key.descending })
		else if (by.kind === "list") {
			passes.push({ key: index, read: "list", descending: false })
			passes.push({ key: index, read: "value", descending: key.descending })
		} else passes.push({ key: index, read: "match", descending: key.descending })
	})

	return passes
}

// Whether a key's `by` cannot be sorted on: a list of no items (or too many, or an item holding a comma, which a sort
// condition's comma-separated customList (§18.3.1.91) cannot hold), a colour that is no rgb, an icon a sort condition's
// iconSet (§18.18.42 ST_IconSetType) cannot name, "no icon" included (schemaIcon).
export function sortByProblem(by: SheetSortBy | undefined): boolean {
	if (by === undefined) return false

	switch (by.kind) {
		case "cellColor":
		case "fontColor":
			return by.color !== null && (!Number.isInteger(by.color) || by.color < 0 || by.color > 0xffffff)
		case "icon":
			return !schemaIcon(by.iconSet, by.iconId)
		case "list":
			return by.items.length === 0 || by.items.length > MAX_SORT_LIST_ITEMS || by.items.some(item => item.includes(","))
	}
}

// The most items a custom list key takes.
export const MAX_SORT_LIST_ITEMS = 10_000

// A custom list's ranks: each item's place, any case (the first of equal ones).
export class SortListRanks {
	private readonly ranks = new Map<string, number>()
	readonly size: number

	constructor(items: readonly string[], descending: boolean) {
		this.size = items.length

		items.forEach((item, index) => {
			const key = item.trim().toLowerCase()

			if (!this.ranks.has(key)) this.ranks.set(key, descending ? items.length - 1 - index : index)
		})
	}

	// A cell's value as the list key's pass reads it, into `into`: its rank, past every rank when the list does not hold
	// it, blank last. `text` is a text cell's text (null for another kind).
	fill(into: SortValueScratch, type: SortType, text: string | null): SortValue {
		if (type === SortType.BLANK) return fillSortValue(into, SortType.BLANK, 0, "")

		const rank = text === null ? undefined : this.ranks.get(text.trim().toLowerCase())

		return fillSortValue(into, SortType.NUMBER, rank ?? this.size, "")
	}
}

// A match pass's value: 0 for a cell that matches, 1 for one that does not.
export function fillMatchValue(into: SortValueScratch, matches: boolean): SortValue {
	return fillSortValue(into, SortType.NUMBER, matches ? 0 : 1, "")
}
