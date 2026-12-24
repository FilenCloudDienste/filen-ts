// Text compare of two versions of a document: the words of every page, in reading order, diffed as one sequence so
// text that moved across a page break is not a change. Words are whitespace-separated and NFC-normalised, so spacing
// and line breaks never count. The diff anchors on the words occurring equally and least often in both sides (once,
// in most text: patience), recursing between anchors; a stretch without such words falls back to a bounded Myers diff,
// and past its bound is reported as one replaced stretch. Runtime stays close to linear in the words, memory linear in them.

// The most words a side may have; a caller stops reading pages past it.
export const PDF_COMPARE_MAX_WORDS = 1_000_000

// The most changes listed; more are counted as `capped`.
export const PDF_COMPARE_MAX_CHANGES = 2_000

// The most characters of a change's text kept on each side.
export const PDF_COMPARE_SNIPPET_CHARS = 240

// Edit distance past which a stretch without unique words is not diffed word by word (bounds Myers' trace to about
// this squared, in ints).
const MYERS_MAX_D = 512
// Longest stretch (words of both sides) handed to Myers: its work grows with the stretch times the distance.
const MYERS_MAX_WORDS = 65_536
// Stretches up to this many words (both sides) go to Myers before anchors are looked for.
const MYERS_FIRST_WORDS = 1_024

// Work (words scanned for anchors plus Myers steps), per word of both sides, before the remaining stretches are only
// trimmed of their common ends: anchors found at a stretch's edge again and again would otherwise rescan it each time
// (quadratic), and many stretches each just past Myers' bound would each cost about its bound squared.
const ANCHOR_SCANS_PER_WORD = 32
// The least work budget, however short the text: a Myers attempt that fails at its bound takes over MYERS_MAX_D² / 2
// steps, more than a short text's words are worth, and the anchor pass after it must still run.
const MIN_SCANS = 1 << 20

export type PdfCompareKind = "added" | "removed" | "changed"

export interface PdfCompareChange {
	readonly kind: PdfCompareKind
	// 0-based pages where the change sits in the earlier and in the current document.
	readonly oldPage: number
	readonly newPage: number
	// The words taken out and put in ("" for none), cut at PDF_COMPARE_SNIPPET_CHARS with "…".
	readonly removed: string
	readonly added: string
}

export interface PdfCompareResult {
	readonly changes: readonly PdfCompareChange[]
	// More changes than listed.
	readonly capped: boolean
	readonly oldWords: number
	readonly newWords: number
}

interface Side {
	readonly tokens: Int32Array
	readonly pages: Int32Array
	readonly words: readonly string[]
}

const WHITESPACE = /\s+/u

function sideOf(pages: readonly string[], ids: Map<string, number>): Side {
	const tokens: number[] = []
	const pageOf: number[] = []
	const words: string[] = []

	pages.forEach((text, page) => {
		for (const word of text.normalize("NFC").split(WHITESPACE)) {
			if (word.length === 0) continue

			let id = ids.get(word)

			if (id === undefined) {
				id = ids.size
				ids.set(word, id)
			}

			tokens.push(id)
			pageOf.push(page)
			words.push(word)
		}
	})

	return { tokens: Int32Array.from(tokens), pages: Int32Array.from(pageOf), words }
}

// Longest increasing subsequence of `values` (distinct), as indices into it.
function longestIncreasing(values: readonly number[]): number[] {
	const tails: number[] = []
	const previous = new Int32Array(values.length).fill(-1)

	values.forEach((value, index) => {
		let lo = 0
		let hi = tails.length

		while (lo < hi) {
			const mid = (lo + hi) >> 1

			if ((values[tails[mid] ?? 0] ?? 0) < value) lo = mid + 1
			else hi = mid
		}

		if (lo > 0) previous[index] = tails[lo - 1] ?? -1

		tails[lo] = index
	})

	const result: number[] = []

	for (let at = tails[tails.length - 1] ?? -1; at !== -1; at = previous[at] ?? -1) result.push(at)

	return result.reverse()
}

// Myers' diff of a[aLo, aHi) against b[bLo, bHi), its matches written to `match`. Returns the steps taken (diagonals
// tried plus words compared), negated when the edit distance is over `maxD` (nothing written).
function myers(a: Int32Array, aLo: number, aHi: number, b: Int32Array, bLo: number, bHi: number, match: Int32Array, maxD: number): number {
	const n = aHi - aLo
	const m = bHi - bLo
	const limit = Math.min(maxD, n + m)
	const offset = limit + 1
	const v = new Int32Array(2 * limit + 3)
	const trace: Int32Array[] = []
	let steps = 0

	for (let d = 0; d <= limit; d++) {
		// V before this step, for k in [-d-1, d+1].
		trace.push(v.slice(offset - d - 1, offset + d + 2))

		for (let k = -d; k <= d; k += 2) {
			let x =
				k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
					? (v[offset + k + 1] ?? 0)
					: (v[offset + k - 1] ?? 0) + 1
			let y = x - k
			const fromX = x

			while (x < n && y < m && a[aLo + x] === b[bLo + y]) {
				x++
				y++
			}

			steps += x - fromX + 1

			v[offset + k] = x

			if (x >= n && y >= m) {
				backtrack(trace, d, n, m, aLo, bLo, match)

				return steps
			}
		}
	}

	return -steps
}

function backtrack(trace: readonly Int32Array[], last: number, n: number, m: number, aLo: number, bLo: number, match: Int32Array): void {
	let x = n
	let y = m

	for (let d = last; d > 0; d--) {
		const before = trace[d]

		if (before === undefined) break

		const at = (k: number): number => before[k + d + 1] ?? 0
		const k = x - y
		const fromK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
		const fromX = at(fromK)
		const fromY = fromX - fromK
		// The step's own edit lands on (fromX, fromY) moved one along x (a removal) or y (an addition).
		const startX = fromK === k + 1 ? fromX : fromX + 1
		const startY = startX - k

		while (x > startX && y > startY) {
			x--
			y--
			match[aLo + x] = bLo + y
		}

		x = fromX
		y = fromY
	}

	while (x > 0 && y > 0) {
		x--
		y--
		match[aLo + x] = bLo + y
	}
}

// For every word of `a`, the index of the word of `b` it is kept as, -1 when removed.
function matchWords(a: Int32Array, b: Int32Array, vocabulary: number): Int32Array {
	const match = new Int32Array(a.length).fill(-1)
	const countA = new Int32Array(vocabulary)
	const countB = new Int32Array(vocabulary)
	const seen = new Int32Array(vocabulary)
	const regions: number[] = [0, a.length, 0, b.length]
	let scans = Math.max(MIN_SCANS, ANCHOR_SCANS_PER_WORD * (a.length + b.length))

	while (regions.length > 0) {
		let bHi = regions.pop() ?? 0
		let bLo = regions.pop() ?? 0
		let aHi = regions.pop() ?? 0
		let aLo = regions.pop() ?? 0

		while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) match[aLo++] = bLo++

		while (aLo < aHi && bLo < bHi && a[aHi - 1] === b[bHi - 1]) match[--aHi] = --bHi

		if (aLo === aHi || bLo === bHi) continue

		// Past the budget a stretch stays one replaced run.
		if (scans < 0) continue

		const size = aHi - aLo + (bHi - bLo)
		// A short stretch is diffed minimally when it can be; a failed attempt is not repeated below.
		const tryMyers = size <= MYERS_FIRST_WORDS

		if (tryMyers) {
			const steps = myers(a, aLo, aHi, b, bLo, bHi, match, MYERS_MAX_D)

			scans -= Math.abs(steps)

			if (steps > 0) continue
		}

		scans -= size

		if (scans < 0) continue

		for (let i = aLo; i < aHi; i++) {
			const token = a[i] ?? 0

			countA[token] = (countA[token] ?? 0) + 1
		}

		for (let j = bLo; j < bHi; j++) {
			const token = b[j] ?? 0

			countB[token] = (countB[token] ?? 0) + 1
		}

		// The fewest times a word occurs equally often on both sides (once, in most text).
		let rarest = 0

		for (let i = aLo; i < aHi; i++) {
			const token = a[i] ?? 0
			const count = countA[token] ?? 0

			if (count === countB[token] && (rarest === 0 || count < rarest)) rarest = count
		}

		// Those words' occurrences, the k-th in a paired with the k-th in b, in a's order.
		const uniqueA: number[] = []
		const uniqueB: number[] = []

		if (rarest > 0) {
			const inB = new Map<number, number[]>()

			for (let j = bLo; j < bHi; j++) {
				const token = b[j] ?? 0

				if (countB[token] !== rarest || countA[token] !== rarest) continue

				const list = inB.get(token)

				if (list === undefined) inB.set(token, [j])
				else list.push(j)
			}

			for (let i = aLo; i < aHi; i++) {
				const token = a[i] ?? 0
				const list = inB.get(token)

				if (list === undefined) continue

				uniqueA.push(i)
				const nth = seen[token] ?? 0

				uniqueB.push(list[nth] ?? 0)
				seen[token] = nth + 1
			}

			for (let i = aLo; i < aHi; i++) seen[a[i] ?? 0] = 0
		}

		for (let i = aLo; i < aHi; i++) countA[a[i] ?? 0] = 0

		for (let j = bLo; j < bHi; j++) countB[b[j] ?? 0] = 0

		const anchors = longestIncreasing(uniqueB)

		if (anchors.length === 0) {
			if (!tryMyers && size <= MYERS_MAX_WORDS) scans -= Math.abs(myers(a, aLo, aHi, b, bLo, bHi, match, MYERS_MAX_D))

			continue
		}

		let fromA = aLo
		let fromB = bLo

		for (const anchor of anchors) {
			const i = uniqueA[anchor] ?? 0
			const j = uniqueB[anchor] ?? 0

			match[i] = j
			regions.push(fromA, i, fromB, j)
			fromA = i + 1
			fromB = j + 1
		}

		regions.push(fromA, aHi, fromB, bHi)
	}

	return match
}

function isHighSurrogate(unit: number): boolean {
	return unit >= 0xd800 && unit <= 0xdbff
}

function snippet(words: readonly string[], from: number, to: number): string {
	let text = ""

	for (let at = from; at < to; at++) {
		const word = words[at] ?? ""
		const next = text.length === 0 ? word : `${text} ${word}`

		if (next.length > PDF_COMPARE_SNIPPET_CHARS) {
			// Never end inside a surrogate pair.
			const cut = isHighSurrogate(next.charCodeAt(PDF_COMPARE_SNIPPET_CHARS - 1))
				? PDF_COMPARE_SNIPPET_CHARS - 1
				: PDF_COMPARE_SNIPPET_CHARS

			return `${next.slice(0, cut)}…`
		}

		text = next
	}

	return text
}

// The page a change sits on in a side: its first word's, else (nothing there) the next word's, else the last's.
function pageAt(side: Side, from: number): number {
	const count = side.tokens.length

	if (count === 0) return 0

	return side.pages[Math.min(from, count - 1)] ?? 0
}

// The changes from `oldPages` to `newPages` (each a page's text), in the current document's order.
export function comparePdfText(oldPages: readonly string[], newPages: readonly string[]): PdfCompareResult {
	const ids = new Map<string, number>()
	const before = sideOf(oldPages, ids)
	const after = sideOf(newPages, ids)
	const match = matchWords(before.tokens, after.tokens, ids.size)
	const n = before.tokens.length
	const m = after.tokens.length
	const changes: PdfCompareChange[] = []
	let capped = false
	let i = 0
	let j = 0

	while (i < n || j < m) {
		if (i < n && match[i] === j) {
			i++
			j++

			continue
		}

		const fromA = i
		const fromB = j

		while (i < n && match[i] === -1) i++

		j = i < n ? (match[i] ?? m) : m

		if (changes.length === PDF_COMPARE_MAX_CHANGES) {
			capped = true

			break
		}

		const removed = i > fromA
		const added = j > fromB

		changes.push({
			kind: removed && added ? "changed" : removed ? "removed" : "added",
			oldPage: pageAt(before, fromA),
			newPage: pageAt(after, fromB),
			removed: snippet(before.words, fromA, i),
			added: snippet(after.words, fromB, j)
		})
	}

	return { changes, capped, oldWords: n, newWords: m }
}
