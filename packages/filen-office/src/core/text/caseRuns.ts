// Small capitals: which characters are drawn as smaller capitals. Shared by the layout, which measures them, and by
// the painters, so both split a run at the same places.

// A piece of a small-caps run: text[from, to), its letters lower-case (drawn as smaller capitals) or not.
export interface CaseRun {
	readonly from: number
	readonly to: number
	readonly lower: boolean
}

export function isTrail(unit: number): boolean {
	return unit >= 0xdc00 && unit < 0xe000
}

export function isLower(text: string, at: number): boolean {
	const c = text.charCodeAt(at)

	if (c < 0x80) return c >= 0x61 && c <= 0x7a
	if (isTrail(c)) return false

	const char = text[at] ?? ""

	return char !== char.toUpperCase()
}

const MARK = /^\p{M}/u

// Whether the character at `at` is a combining mark or the zero-width joiner: drawn with the letter before it, whatever
// its own case.
export function isMark(text: string, at: number): boolean {
	const c = text.charCodeAt(at)

	return c >= 0x300 && (c === 0x200d || MARK.test(text.slice(at, at + 2)))
}

// Splits text[start, end) into its lower-case stretches and what lies between them, in order.
export function caseRuns(text: string, start: number, end: number): CaseRun[] {
	const runs: CaseRun[] = []

	for (let at = start; at < end;) {
		const lower = isLower(text, at)
		let next = at + 1

		while (next < end) {
			if (!isTrail(text.charCodeAt(next)) && isLower(text, next) !== lower && !isMark(text, next)) break

			next++
		}

		runs.push({ from: at, to: next, lower })
		at = next
	}

	return runs
}
