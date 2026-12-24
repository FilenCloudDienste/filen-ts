// Message-text segmentation — splits raw chat-message text into an ordered sequence of typed
// segments via one left-to-right pass over a fixed, priority-ordered alternation (emoji | code | inline code |
// url | mention | linebreak). The alternation ORDER is load-bearing: whichever alternative matches earliest
// at a scan position wins, so a code fence swallows any url/mention inside it, and so on.
//
// Segments are DATA ONLY. A "link" segment carries the raw matched string, not a validated URL — link
// scheme/host policy (which schemes are trusted, private-host guards, domain-trust prompts) and mention
// label resolution (participant lookup, i18n) are each app's own concern, applied at the render layer.

// @<local>@<domain>.<tld> or the literal @everyone.
const MENTION_SOURCE = "@[\\w.%+-]+@[\\w.-]+\\.\\w+|@everyone"
// Triple-backtick fenced block, non-greedy across newlines.
const CODE_SOURCE = "```[\\s\\S]*?```"
// Non-ASCII characters no apostrophe inside a word comes before, as code-unit ranges, without the `u` flag the Unicode
// letter classes need. They are spaces, the punctuation and symbols of Latin-1, Greek, Armenian, Hebrew, Arabic,
// Devanagari and Ethiopic, the general punctuation, symbol, fullwidth and specials blocks, and emoji (the high
// surrogates of U+1F000-U+1FBFF). They are also the letters of the scripts that write no apostrophe inside a word and
// often follow a closing quote with no space, with a Korean particle or the next word of a script written without
// spaces: Thai, Lao, Tibetan, Myanmar, Khmer, Hangul, kana, Bopomofo and Han, whose supplementary planes are the high
// surrogates of U+20000-U+33FFF. The variation selectors and low surrogates are for a check of the character before,
// where an emoji ends in one of them.
const NOT_LETTER =
	"\\s\\u00a1-\\u00bf\\u00d7\\u00f7" +
	"\\u037e\\u0387\\u055a-\\u055f\\u0589\\u058a\\u05be\\u05c0\\u05c3\\u05c6\\u05f3\\u05f4\\u0609\\u060a\\u060c\\u060d" +
	"\\u061b\\u061d-\\u061f\\u066a-\\u066d\\u06d4\\u0964\\u0965\\u0970\\u0e00-\\u109f\\u1100-\\u11ff\\u1360-\\u1368" +
	"\\u1780-\\u17ff\\u2000-\\u2bff\\u2e00-\\u9fff\\ua960-\\ua97f\\uac00-\\ud7ff\\uf900-\\ufaff\\ufe10-\\ufe1f" +
	"\\ufe30-\\ufe6f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uffff\\ud83c-\\ud83e\\ud840-\\ud88f" +
	"\\udc00-\\udfff\\ufe00-\\ufe0f"
// A letter or digit of a script that writes an apostrophe inside a word.
const WORD_CHARACTER = "(?![" + NOT_LETTER + "])[\\dA-Za-z\\u0080-\\uffff]"
// Text on one line between two single backticks. A backtick with another one next to it neither opens nor closes it, so
// a broken fence ("```foo`") stays text. A backtick after a letter or digit can be an apostrophe or an accent typed as
// one: "geht`s, ich hab`s", "la citta` e` bella". It opens code only when neither a space nor closing punctuation and a
// space follow it, and when the closing backtick has no letter or digit after it and no space, opening bracket or
// opening quote before it, where the next code would open: "geht`s mit (`a`)".
const INLINE_CODE_SOURCE =
	"`(?<!``)(?:(?<!" + WORD_CHARACTER + "`)[^`\\n]+`|(?![.,;:!?)\\]}\"']*\\s)[^`\\n]+`(?<![\\s([{][\"']?`)(?!" + WORD_CHARACTER + "))(?!`)"
// Bare http(s) URL — only http(s) auto-links; other schemes stay plain text. It ends before `<>"` and the
// backtick, which a URL never holds unencoded, so a quoted or bracketed link leaves the closing character
// out. An apostrophe ends it in the host, and in the path when what follows is no letter or digit, or one
// of the letters NOT_LETTER holds: a closing quote. So "Hitchhiker's_Guide" stays whole, and a closing quote
// before "를" or "を" ends the link. Punctuation and brackets at the end are cut afterwards, see linkEnd.
const URL_SOURCE = "https?://[^\\s<>\"'`/?#]*(?:[/?#][^\\s<>\"'`]*(?:'(?=" + WORD_CHARACTER + ")[^\\s<>\"'`]*)*)?"
// Sentence punctuation, ASCII and CJK, that is no part of the link it follows.
const SENTENCE_PUNCTUATION = ".,;:!?\u2026\u3001\u3002\uff01\uff0c\uff0e\uff1a\uff1b\uff1f\uff61\uff64"
// Bracket pairs, ASCII and CJK: the closer of an opener has the same index.
const OPENING_BRACKETS = "([{\uff08\uff3b\uff5b\u3008\u300a\u300c\u300e\u3010"
const CLOSING_BRACKETS = ")]}\uff09\uff3d\uff5d\u3009\u300b\u300d\u300f\u3011"
// :shortcode: (optionally ::skin-tone-N:). Detected so the ordering slot exists and the emoji-only
// heuristic below can be computed; resolving a shortcode to a glyph or image is a render-layer concern.
const EMOJI_SOURCE = ":[\\d+_a-z-]+(?:::skin-tone-\\d+)?:"
const LINE_BREAK_SOURCE = "\\n"

// Order — emoji | code | inline code | url | mention | linebreak. `g` so every match can be walked; the alternation
// gives priority when two alternatives could start at the same index.
const COMBINED = new RegExp(
	`${EMOJI_SOURCE}|${CODE_SOURCE}|${INLINE_CODE_SOURCE}|${URL_SOURCE}|${MENTION_SOURCE}|${LINE_BREAK_SOURCE}`,
	"g"
)
// No other alternative can hold a backtick, so these are the code segments of the full pass.
const ANY_CODE = new RegExp(`${CODE_SOURCE}|${INLINE_CODE_SOURCE}`, "g")

export type MessageSegment =
	| { kind: "text"; value: string }
	| { kind: "linebreak" }
	| { kind: "code"; code: string }
	| { kind: "inlineCode"; code: string }
	| { kind: "link"; raw: string }
	| { kind: "mention"; everyone: boolean; email: string | null }
	// `raw` is the matched text: an unresolved shortcode renders it as sent, since `shortcode` drops
	// every colon (":thumbsup::skin-tone-2:" is "thumbsupskin-tone-2").
	| { kind: "emoji"; shortcode: string; raw: string }

// Strips the ``` fences and surrounding blank lines from a code match. The first line of a multi-line block keeps its
// indentation.
function extractCode(match: string): string {
	const code = match.split("```").join("")

	return code.includes("\n") ? code.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd() : code.trim()
}

// Per bracket pair, how many more closers than openers a link holds.
function countUnopenedBrackets(link: string): number[] {
	const counts = new Array<number>(CLOSING_BRACKETS.length).fill(0)

	for (let i = 0; i < link.length; i++) {
		const char = link.charAt(i)
		const closing = CLOSING_BRACKETS.indexOf(char)
		const pair = closing === -1 ? OPENING_BRACKETS.indexOf(char) : closing

		if (pair !== -1) {
			counts[pair] = (counts[pair] ?? 0) + (closing === -1 ? -1 : 1)
		}
	}

	return counts
}

// Where a URL match ends without the sentence punctuation and the closing brackets it holds no opener for, in any
// order: "(see https://example.com/a.)" links "https://example.com/a", and "/wiki/Foo_(bar)" stays whole. The brackets
// are counted once, so a long run of them stays linear.
function linkEnd(link: string): number {
	let unopened: number[] | null = null
	let end = link.length

	while (end > 0) {
		const char = link.charAt(end - 1)

		if (!SENTENCE_PUNCTUATION.includes(char)) {
			const pair = CLOSING_BRACKETS.indexOf(char)

			if (pair === -1) {
				break
			}

			unopened ??= countUnopenedBrackets(link)

			const count = unopened[pair] ?? 0

			if (count <= 0) {
				break
			}

			unopened[pair] = count - 1
		}

		end--
	}

	return end
}

function classify(match: string): MessageSegment {
	// Mention — @everyone or @<email>. The alternation can only hand us one of these two forms.
	if (match === "@everyone") {
		return { kind: "mention", everyone: true, email: null }
	}

	if (match.startsWith("@")) {
		const email = match.slice(1).trim()

		return { kind: "mention", everyone: false, email: email.includes("@") ? email : null }
	}

	// Code fence.
	if (match.startsWith("```")) {
		return { kind: "code", code: extractCode(match) }
	}

	if (match.startsWith("`")) {
		return { kind: "inlineCode", code: match.slice(1, -1) }
	}

	// URL — raw and unvalidated; the caller applies its own link policy before treating this as a
	// clickable link.
	if (match.startsWith("http")) {
		return { kind: "link", raw: match }
	}

	if (match === "\n") {
		return { kind: "linebreak" }
	}

	// Emoji shortcode (the only remaining alternative).
	return { kind: "emoji", shortcode: match.split(":").join("").trim(), raw: match }
}

// Splits raw message text into ordered typed segments, interleaving the plain-text runs between
// matches. Returns [] for empty/undecryptable text (the caller renders its own undecryptable
// placeholder instead).
export function segmentMessage(text: string | undefined): MessageSegment[] {
	if (text === undefined || text.length === 0) {
		return []
	}

	const segments: MessageSegment[] = []
	let lastIndex = 0
	// Fresh lastIndex per call — COMBINED is module-level + global, so it must be reset each walk.
	COMBINED.lastIndex = 0

	let match = COMBINED.exec(text)

	while (match !== null) {
		if (match.index > lastIndex) {
			segments.push({ kind: "text", value: text.slice(lastIndex, match.index) })
		}

		const matched = match[0].startsWith("http") ? match[0].slice(0, linkEnd(match[0])) : match[0]

		segments.push(classify(matched))
		lastIndex = match.index + matched.length
		// What was cut off a link is scanned as the text after it.
		COMBINED.lastIndex = lastIndex

		// Zero-length guard: no alternative can match empty, but keep the loop total-safe.
		if (matched.length === 0) {
			COMBINED.lastIndex += 1
		}

		match = COMBINED.exec(text)
	}

	if (lastIndex < text.length) {
		segments.push({ kind: "text", value: text.slice(lastIndex) })
	}

	return segments
}

// The message text with its fences and inline code taken out, for a scan of its own for links.
export function stripMessageCode(text: string): string {
	return text.replace(ANY_CODE, " ")
}

// The inline code or fence of the message text that holds [start, end), its backticks included, or null. A caret (start
// equals end) at the outer edge of one is not in it.
export function messageCodeAround(text: string, start: number, end: number): { start: number; end: number; inline: boolean } | null {
	for (const match of text.matchAll(ANY_CODE)) {
		const matchEnd = match.index + match[0].length

		if (match.index >= end) {
			break
		}

		if (match.index <= start && (start === end ? end < matchEnd : end <= matchEnd)) {
			return { start: match.index, end: matchEnd, inline: !match[0].startsWith("```") }
		}
	}

	return null
}

// A message is "emoji-only" (jumbo-sizing candidate) when, once blank text and line breaks at either
// end are skipped, what remains is one or more emoji segments and nothing else.
export function isEmojiOnly(segments: readonly MessageSegment[]): boolean {
	let start = 0
	let end = segments.length

	while (start < end && isBlank(segments[start])) {
		start++
	}

	while (end > start && isBlank(segments[end - 1])) {
		end--
	}

	if (start === end) {
		return false
	}

	for (let i = start; i < end; i++) {
		if (segments[i]?.kind !== "emoji") {
			return false
		}
	}

	return true
}

function isBlank(segment: MessageSegment | undefined): boolean {
	return segment?.kind === "linebreak" || (segment?.kind === "text" && segment.value.trim().length === 0)
}
