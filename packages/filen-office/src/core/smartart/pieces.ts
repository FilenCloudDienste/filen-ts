import { kinsokuFor } from "../presentation/text/body"
import { EAST_ASIAN_FLAG } from "../text/classes"
import { BREAK_NONE, BreakFinder } from "../text/lineBreak"
import { lineBreakTable } from "../text/unicode"

// The parts of a diagram's text no line breaks inside, for choosing font sizes: they must fit a line whole.

// No character below Hangul Jamo is East Asian.
const MAYBE_EAST_ASIAN = /[\u1100-\u{10ffff}]/u

// Emoji and the ideographic space are wide too, but a text with no other wide character is not East Asian.
const NEUTRAL = /[\u3000\p{Extended_Pictographic}\p{Emoji_Modifier}]/u

const SPACE = /\s/u

let breakFinder: BreakFinder | undefined

function isWide(codePoint: number): boolean {
	return (lineBreakTable().get(codePoint) & EAST_ASIAN_FLAG) !== 0
}

export function hasEastAsian(text: string): boolean {
	if (!MAYBE_EAST_ASIAN.test(text)) return false

	for (const char of text) if (isWide(char.codePointAt(0) ?? 0) && !NEUTRAL.test(char)) return true

	return false
}

// The pieces as [start, end) offsets, one pair after the other, without the spaces that end a line. Text with East
// Asian characters splits where the slide's lines break (core/presentation/text: Korean between words, `lang`'s kinsoku
// lists applied), all other text at its spaces only, so a hyphenated word counts whole, beside an emoji as well.
// Scripts written without spaces that need a dictionary to break (Thai, Lao, Khmer, Burmese) stay whole, as the slide's
// lines keep them.
export function unbreakablePieces(text: string, lang?: string): number[] {
	const out: number[] = []

	if (!hasEastAsian(text)) {
		for (const match of text.matchAll(/\S+/gu)) out.push(match.index, match.index + match[0].length)

		return out
	}

	const breaks = new Uint8Array(text.length + 1)

	breakFinder ??= new BreakFinder()
	breakFinder.find(text, 0, text.length, breaks, { strict: false, kinsoku: kinsokuFor(lang), keepHangul: true })

	let start = 0

	for (let k = 1; k <= text.length; k++) {
		if (breaks[k] === BREAK_NONE) continue

		let end = k

		while (end > start && SPACE.test(text.charAt(end - 1))) end--

		if (end > start) out.push(start, end)

		start = k
	}

	return out
}

// The width of a text in ems without its font: 1 for a wide character (East Asian or emoji), a sans face's average ½ for others.
export function averageEms(text: string): number {
	if (!MAYBE_EAST_ASIAN.test(text)) return text.length / 2

	let ems = 0

	for (const char of text) {
		const codePoint = char.codePointAt(0) ?? 0
		const halfwidth = codePoint >= 0xff61 && codePoint <= 0xffdc

		ems += !halfwidth && isWide(codePoint) ? 1 : char.length / 2
	}

	return ems
}
