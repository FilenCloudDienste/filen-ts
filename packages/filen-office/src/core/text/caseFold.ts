// Case-insensitive comparison for find: folded text keeps the original's UTF-16 indices.

// Case folding one code point at a time (a code point whose lower case is longer, U+0130, stays as it is), so indices
// into the folded text are indices into the original. Whole-string lower casing gives the same result unless the text
// holds U+0130 or U+03A3 (whose lower case depends on the letters around it).
export function foldCase(text: string): string {
	if (!text.includes("İ") && !text.includes("Σ")) return text.toLowerCase()

	const chunks: string[] = []

	for (const char of text) {
		const lower = char.toLowerCase()

		chunks.push(lower.length === char.length ? lower : char)
	}

	return chunks.join("")
}

const WORD = /[\p{L}\p{N}_]/u

// Whether a character (one code point) is part of a word for whole-word matching.
export function isWordChar(char: string | undefined): boolean {
	return char !== undefined && WORD.test(char)
}
