// Kashida justification: Arabic words lengthened with tatweels (U+0640) between joined letters instead of wider
// spaces. Each word takes one position, its last gap between a letter joining forward and the letter it joins
// (before the final letter where that one joins), never inside a lam-alef ligature. Joining types are
// ArabicShaping.txt's for the Arabic and Arabic Supplement blocks.

export const TATWEEL = String.fromCharCode(0x0640)

const NONE = 0
const RIGHT = 1
const DUAL = 2
const TRANSPARENT = 3

// Right-joining letters of U+0620–U+06FF and U+0750–U+077F, as ranges [first, last].
const RIGHT_JOINING = [
	0x0622, 0x0625, 0x0627, 0x0627, 0x0629, 0x0629, 0x062f, 0x0632, 0x0648, 0x0648, 0x0671, 0x0673, 0x0675, 0x0677, 0x0688, 0x0699, 0x06c0,
	0x06c0, 0x06c3, 0x06cb, 0x06cd, 0x06cd, 0x06cf, 0x06cf, 0x06d2, 0x06d3, 0x06d5, 0x06d5, 0x06ee, 0x06ef, 0x0759, 0x075b, 0x076b, 0x076c,
	0x0771, 0x0771, 0x0773, 0x0774, 0x0778, 0x0779
] as const

// Dual-joining letters of U+0620–U+06FF (the Arabic Supplement's are dual unless right-joining).
const DUAL_JOINING = [
	0x0620, 0x0620, 0x0626, 0x0626, 0x0628, 0x0628, 0x062a, 0x062e, 0x0633, 0x063f, 0x0640, 0x0647, 0x0649, 0x064a, 0x066e, 0x066f, 0x0678,
	0x0687, 0x069a, 0x06bf, 0x06c1, 0x06c2, 0x06cc, 0x06cc, 0x06ce, 0x06ce, 0x06d0, 0x06d1, 0x06fa, 0x06fc, 0x06ff, 0x06ff
] as const

function inRanges(ranges: readonly number[], unit: number): boolean {
	for (let k = 0; k + 1 < ranges.length; k += 2) {
		if (unit < (ranges[k] ?? 0)) return false
		if (unit <= (ranges[k + 1] ?? 0)) return true
	}

	return false
}

function isTransparent(unit: number): boolean {
	return (
		(unit >= 0x0610 && unit <= 0x061a) ||
		(unit >= 0x064b && unit <= 0x065f) ||
		unit === 0x0670 ||
		(unit >= 0x06d6 && unit <= 0x06dc) ||
		(unit >= 0x06df && unit <= 0x06e4) ||
		unit === 0x06e7 ||
		unit === 0x06e8 ||
		(unit >= 0x06ea && unit <= 0x06ed)
	)
}

function joining(unit: number): number {
	if (isTransparent(unit)) return TRANSPARENT
	if (inRanges(RIGHT_JOINING, unit)) return RIGHT
	if (inRanges(DUAL_JOINING, unit) || (unit >= 0x0750 && unit <= 0x077f)) return DUAL

	return NONE
}

// Arabic letters and marks, and the joiners: what a word is made of.
function inWord(unit: number): boolean {
	return (unit >= 0x0610 && unit <= 0x06ff) || (unit >= 0x0750 && unit <= 0x077f) || unit === 0x200c || unit === 0x200d
}

function isAlef(unit: number): boolean {
	return unit === 0x0622 || unit === 0x0623 || unit === 0x0625 || unit === 0x0627 || (unit >= 0x0671 && unit <= 0x0673) || unit === 0x0675
}

// Where the word at `from` ends (lastInWord's second result).
let wordEnd = 0

// The kashida position of the word starting at `from` in text before `end` (the offset tatweels go before), or
// -1; sets wordEnd.
function lastInWord(text: string, from: number, end: number): number {
	let last = -1
	let previous = NONE
	let previousUnit = 0
	let k = from

	for (; k < end; k++) {
		const unit = text.charCodeAt(k)

		if (!inWord(unit)) break

		const type = joining(unit)

		if (type === TRANSPARENT) continue
		if (previous === DUAL && (type === DUAL || type === RIGHT) && unit !== 0x0640 && !(previousUnit === 0x0644 && isAlef(unit))) {
			last = k
		}

		previous = type
		previousUnit = unit
	}

	wordEnd = k

	return last
}

// A text fragment's aux (displayList.ts): `tatweels` at each kashida position, one more at the first `extra`.
const EXTRA = 0x10000

export function kashidaAux(tatweels: number, extra: number): number {
	return tatweels + extra * EXTRA
}

// The tatweels at position `index` (of the fragment's kashidaPositions) of a fragment with `aux`.
export function kashidaTatweels(aux: number, index: number): number {
	return (aux % EXTRA) + (index < Math.floor(aux / EXTRA) ? 1 : 0)
}

// The tatweels at the first `count` positions of a fragment with `aux`.
export function kashidaTatweelsBefore(aux: number, count: number): number {
	return count * (aux % EXTRA) + Math.min(count, Math.floor(aux / EXTRA))
}

// Two neighbouring pieces' auxes as one fragment's (extra tatweels go to a prefix of a line's positions, in logical
// order); undefined when their base counts differ.
export function mergedKashida(a: number, b: number): number | undefined {
	return a % EXTRA === b % EXTRA ? a + b - (b % EXTRA) : undefined
}

// The kashida positions of text[start, end) before `before`.
export function kashidaCount(text: string, start: number, end: number, before: number = end): number {
	let count = 0

	for (let k = start; k < end && k < before;) {
		if (!inWord(text.charCodeAt(k))) {
			k++

			continue
		}

		const at = lastInWord(text, k, end)

		if (at >= 0 && at < before) count++

		k = wordEnd
	}

	return count
}

// The kashida positions of text[start, end), ascending.
export function kashidaPositions(text: string, start: number, end: number): number[] {
	const out: number[] = []

	for (let k = start; k < end;) {
		if (!inWord(text.charCodeAt(k))) {
			k++

			continue
		}

		const at = lastInWord(text, k, end)

		if (at >= 0) out.push(at)

		k = wordEnd
	}

	return out
}
