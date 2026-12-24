// Case-insensitive and whole-word comparison for find: folded text keeps the original's UTF-16 indices.

// The Turkish dotted capital I (U+0130) and dotless small i (U+0131, whose upper case is I) both fold to a plain i, so
// a case-insensitive "istanbul" finds "İSTANBUL" and "ıstanbul". Every sigma folds to σ: lower casing gives ς or σ by
// the letters around it. Only U+0130 changes length when lower cased, so it is replaced before.
export function foldCase(text: string): string {
	let folded = (text.includes("İ") ? text.replaceAll("İ", "i") : text).toLowerCase()

	if (folded.includes("ı")) folded = folded.replaceAll("ı", "i")

	return folded.includes("ς") ? folded.replaceAll("ς", "σ") : folded
}

// Regular expression source (u flag) of a word's last character before a position and its first one after it: a letter,
// mark or digit, or one of `more`. A variation selector only picks the glyph of the character before it, so it neither
// carries a word on nor ends it: the character past it decides (a character takes one selector at most). What U+FE0E or
// U+FE0F turns into an emoji (an ℹ, a keycap's digit) is no word character, nor is the keycap mark.
export function wordEdges(more = ""): { readonly last: string; readonly first: string } {
	const word = `(?![\\p{Variation_Selector}\\u20E3])[\\p{L}\\p{M}\\p{N}${more}](?![\\uFE0E\\uFE0F])`

	return { last: `${word}\\p{Variation_Selector}?`, first: `\\p{Variation_Selector}?${word}` }
}

const EDGES = wordEdges("_")
const WORD_BEFORE = new RegExp(`${EDGES.last}$`, "u")
const WORD_AFTER = new RegExp(`^${EDGES.first}`, "u")

// Whether a word reaches up to a UTF-16 index from before it, or on from it, for whole-word matching (an underscore
// counts as part of a word). Text outside [from, to) is not looked at. The slices hold all the expressions can read.
export function isWordBefore(text: string, index: number, from = 0): boolean {
	return index > from && WORD_BEFORE.test(text.slice(Math.max(from, index - 4), index))
}

export function isWordAfter(text: string, index: number, to = text.length): boolean {
	return index < to && WORD_AFTER.test(text.slice(index, Math.min(to, index + 5)))
}
