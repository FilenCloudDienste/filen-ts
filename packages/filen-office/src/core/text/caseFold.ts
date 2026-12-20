// Case-insensitive comparison for find: folded text keeps the original's UTF-16 indices.

// Case folding one code point at a time, so indices into the folded text are indices into the original. The Turkish
// dotted capital I (U+0130, whose lower case is two code units) and dotless small i (U+0131, whose upper case is I)
// both fold to a plain i, so a case-insensitive "istanbul" finds "İSTANBUL" and "ıstanbul". Whole-string lower casing
// gives the same result unless the text holds U+0130 or U+03A3 (whose lower case depends on the letters around it).
export function foldCase(text: string): string {
	if (!text.includes("İ") && !text.includes("Σ")) {
		const lower = text.toLowerCase()

		return lower.includes("ı") ? lower.replaceAll("ı", "i") : lower
	}

	const chunks: string[] = []

	for (const char of text) {
		if (char === "İ" || char === "ı") {
			chunks.push("i")

			continue
		}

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
