// The part of a cell's text the Spelling dialog shows around the marked word: at most `context` characters on either
// side, cut at a space where one is near, with an ellipsis where text was left out.
export interface SpellingExcerpt {
	readonly before: string
	readonly word: string
	readonly after: string
}

const ELLIPSIS = "…"

export function spellingExcerpt(text: string, from: number, to: number, context = 60): SpellingExcerpt {
	let start = Math.max(0, from - context)
	let end = Math.min(text.length, to + context)

	if (start > 0) {
		const space = text.indexOf(" ", start)

		if (space >= 0 && space < from) start = space + 1
	}

	if (end < text.length) {
		const space = text.lastIndexOf(" ", end)

		if (space >= to) end = space
	}

	return {
		before: (start > 0 ? ELLIPSIS : "") + text.slice(start, from),
		word: text.slice(from, to),
		after: text.slice(to, end) + (end < text.length ? ELLIPSIS : "")
	}
}
