// Matching two sequences of block keys.

// Snake and diagonal steps one match may spend per block of both sides (with a floor for short ones) before the rest
// of its middles is matched by keys unique to both sides only: the diff stays linear in the document's length.
const WORK_PER_BLOCK = 64
const WORK_FLOOR = 1 << 20

// Outcomes of bisect.
const FOUND = 0
const NONE = 1
const EXHAUSTED = 2

type Split = typeof FOUND | typeof NONE | typeof EXHAUSTED

type Bisect = {
	v1: Int32Array
	v2: Int32Array
	work: number
	budget: number
	x: number
	y: number
}

// Per key id: how often it occurs in a range of a and of b (0, 1 or 2 for more), and its last place in b. Kept
// zeroed between uses, so a short middle costs its own length only.
type Unique = {
	countA: Uint8Array
	countB: Uint8Array
	posB: Int32Array
	// Per key id the next place of it in b still unmatched (-1 for none), and per place in b the next of its key.
	head: Int32Array
	next: Int32Array
}

// How far past the last match the greedy pass of a middle without unique keys looks for a block's key.
const GREEDY_WINDOW = 64

// Longest common subsequence of two key arrays (Myers' linear-space diff: O((n + m) * d) time for d differing
// blocks, O(n + m) memory). Past the work budget, a middle is split at the keys unique to both its sides (patience
// diff) and each piece between them matched the same way.
export function matchBlocks(a: readonly string[], b: readonly string[]): Int32Array {
	const out = new Int32Array(a.length).fill(-1)
	const ids = new Map<string, number>()
	const ai = new Int32Array(a.length)
	const bi = new Int32Array(b.length)

	for (let i = 0; i < a.length; i++) {
		const key = a[i] ?? ""
		let id = ids.get(key)

		if (id === undefined) {
			id = ids.size
			ids.set(key, id)
		}

		ai[i] = id
	}

	let shared = false

	for (let j = 0; j < b.length; j++) {
		// Keys only in b never match: they all share id -1.
		const id = ids.get(b[j] ?? "") ?? -1

		bi[j] = id

		if (id >= 0) shared = true
	}

	if (!shared) return out

	const max = Math.ceil((a.length + b.length) / 2)
	const state: Bisect = {
		v1: new Int32Array(2 * max + 2),
		v2: new Int32Array(2 * max + 2),
		work: 0,
		budget: Math.max(WORK_FLOOR, WORK_PER_BLOCK * (a.length + b.length)),
		x: 0,
		y: 0
	}
	let unique: Unique | undefined
	const stack: number[] = [0, a.length, 0, b.length]

	while (stack.length > 0) {
		const bHi0 = stack.pop() ?? 0
		const bLo0 = stack.pop() ?? 0
		const aHi0 = stack.pop() ?? 0
		const aLo0 = stack.pop() ?? 0
		let aLo = aLo0
		let bLo = bLo0
		let aHi = aHi0
		let bHi = bHi0

		while (aLo < aHi && bLo < bHi && ai[aLo] === bi[bLo]) out[aLo++] = bLo++

		while (aLo < aHi && bLo < bHi && ai[aHi - 1] === bi[bHi - 1]) out[--aHi] = --bHi

		if (aLo === aHi || bLo === bHi) continue

		const found = state.work > state.budget ? EXHAUSTED : bisect(ai, aLo, aHi, bi, bLo, bHi, state)

		if (found === FOUND) {
			const x = aLo + state.x
			const y = bLo + state.y

			if ((x > aLo || y > bLo) && (x < aHi || y < bHi)) {
				stack.push(x, aHi, y, bHi, aLo, x, bLo, y)

				continue
			}
		}

		if (found === NONE) continue

		unique ??= {
			countA: new Uint8Array(ids.size),
			countB: new Uint8Array(ids.size),
			posB: new Int32Array(ids.size),
			head: new Int32Array(ids.size).fill(-1),
			next: new Int32Array(b.length)
		}
		matchUnique(ai, aLo, aHi, bi, bLo, bHi, unique, out, stack)
	}

	return out
}

// Myers' middle snake of a[aLo, aHi) and b[bLo, bHi) (both non-empty, ends already differing): writes the split
// point, relative to aLo and bLo, into state.x and state.y. None means the ranges share no key.
function bisect(a: Int32Array, aLo: number, aHi: number, b: Int32Array, bLo: number, bHi: number, state: Bisect): Split {
	const n = aHi - aLo
	const m = bHi - bLo
	const maxD = Math.ceil((n + m) / 2)
	const offset = maxD
	const length = 2 * maxD
	const { v1, v2 } = state

	v1.fill(-1, 0, length + 2)
	v2.fill(-1, 0, length + 2)
	v1[offset + 1] = 0
	v2[offset + 1] = 0

	const delta = n - m
	const front = delta % 2 !== 0
	let k1Start = 0
	let k1End = 0
	let k2Start = 0
	let k2End = 0

	for (let d = 0; d < maxD; d++) {
		if (state.work > state.budget) return EXHAUSTED

		for (let k1 = -d + k1Start; k1 <= d - k1End; k1 += 2) {
			const k1Offset = offset + k1
			let x1 =
				k1 === -d || (k1 !== d && (v1[k1Offset - 1] ?? -1) < (v1[k1Offset + 1] ?? -1))
					? (v1[k1Offset + 1] ?? 0)
					: (v1[k1Offset - 1] ?? 0) + 1
			let y1 = x1 - k1
			const x1Start = x1

			while (x1 < n && y1 < m && a[aLo + x1] === b[bLo + y1]) {
				x1++
				y1++
			}

			state.work += 1 + x1 - x1Start
			v1[k1Offset] = x1

			if (x1 > n) k1End += 2
			else if (y1 > m) k1Start += 2
			else if (front) {
				const k2Offset = offset + delta - k1

				if (k2Offset >= 0 && k2Offset < length && (v2[k2Offset] ?? -1) !== -1 && x1 >= n - (v2[k2Offset] ?? 0)) {
					state.x = x1
					state.y = y1

					return FOUND
				}
			}
		}

		for (let k2 = -d + k2Start; k2 <= d - k2End; k2 += 2) {
			const k2Offset = offset + k2
			let x2 =
				k2 === -d || (k2 !== d && (v2[k2Offset - 1] ?? -1) < (v2[k2Offset + 1] ?? -1))
					? (v2[k2Offset + 1] ?? 0)
					: (v2[k2Offset - 1] ?? 0) + 1
			let y2 = x2 - k2
			const x2Start = x2

			while (x2 < n && y2 < m && a[aHi - x2 - 1] === b[bHi - y2 - 1]) {
				x2++
				y2++
			}

			state.work += 1 + x2 - x2Start
			v2[k2Offset] = x2

			if (x2 > n) k2End += 2
			else if (y2 > m) k2Start += 2
			else if (!front) {
				const k1Offset = offset + delta - k2

				if (k1Offset >= 0 && k1Offset < length && (v1[k1Offset] ?? -1) !== -1) {
					const x1 = v1[k1Offset] ?? 0

					if (x1 >= n - x2) {
						state.x = x1
						state.y = offset + x1 - k1Offset

						return FOUND
					}
				}
			}
		}
	}

	return NONE
}

// Matches the keys that occur exactly once in both ranges, keeping the longest run of them in order (patience
// diff, O(r log r)), and queues the pieces between them to be matched in turn: a middle too costly to diff in full.
function matchUnique(
	a: Int32Array,
	aLo: number,
	aHi: number,
	b: Int32Array,
	bLo: number,
	bHi: number,
	unique: Unique,
	out: Int32Array,
	stack: number[]
): void {
	const { countA, countB, posB } = unique

	for (let i = aLo; i < aHi; i++) {
		const id = a[i] ?? 0

		if ((countA[id] ?? 0) < 2) countA[id] = (countA[id] ?? 0) + 1
	}

	for (let j = bLo; j < bHi; j++) {
		const id = b[j] ?? -1

		if (id < 0) continue

		if ((countB[id] ?? 0) < 2) countB[id] = (countB[id] ?? 0) + 1

		posB[id] = j
	}

	// Candidate pairs in a order; the longest increasing run of their b positions is the match.
	const pairA: number[] = []
	const pairB: number[] = []

	for (let i = aLo; i < aHi; i++) {
		const id = a[i] ?? 0

		if (countA[id] === 1 && countB[id] === 1) {
			pairA.push(i)
			pairB.push(posB[id] ?? 0)
		}
	}

	for (let i = aLo; i < aHi; i++) countA[a[i] ?? 0] = 0

	for (let j = bLo; j < bHi; j++) {
		const id = b[j] ?? -1

		if (id >= 0) countB[id] = 0
	}

	const tails: number[] = []
	const prev = new Int32Array(pairB.length)

	for (let p = 0; p < pairB.length; p++) {
		const value = pairB[p] ?? 0
		let lo = 0
		let hi = tails.length

		while (lo < hi) {
			const mid = (lo + hi) >>> 1

			if ((pairB[tails[mid] ?? 0] ?? 0) < value) lo = mid + 1
			else hi = mid
		}

		prev[p] = lo > 0 ? (tails[lo - 1] ?? -1) : -1
		tails[lo] = p
	}

	// From the last anchor back: each anchor matched, the piece after it (up to the one before) queued.
	let aEnd = aHi
	let bEnd = bHi

	for (let p = tails[tails.length - 1] ?? -1; p >= 0; p = prev[p] ?? -1) {
		const i = pairA[p] ?? 0
		const j = pairB[p] ?? 0

		out[i] = j

		if (i + 1 < aEnd && j + 1 < bEnd) stack.push(i + 1, aEnd, j + 1, bEnd)

		aEnd = i
		bEnd = j
	}

	if (tails.length > 0) {
		if (aLo < aEnd && bLo < bEnd) stack.push(aLo, aEnd, bLo, bEnd)

		return
	}

	matchGreedy(a, aLo, aHi, b, bLo, bHi, unique, out)
}

// A middle with no key unique to both sides (repeated blocks, such as empty paragraphs, among changed ones): each
// block of a pairs with the next equal one of b at most GREEDY_WINDOW past the last pair. O(n + m).
function matchGreedy(
	a: Int32Array,
	aLo: number,
	aHi: number,
	b: Int32Array,
	bLo: number,
	bHi: number,
	unique: Unique,
	out: Int32Array
): void {
	const { head, next } = unique

	for (let j = bHi - 1; j >= bLo; j--) {
		const id = b[j] ?? -1

		if (id < 0) continue

		next[j] = head[id] ?? -1
		head[id] = j
	}

	let last = bLo - 1

	for (let i = aLo; i < aHi; i++) {
		const id = a[i] ?? 0
		let at = head[id] ?? -1

		while (at !== -1 && at <= last) at = next[at] ?? -1

		head[id] = at

		if (at !== -1 && at - last <= GREEDY_WINDOW) {
			out[i] = at
			last = at
		}
	}

	for (let j = bLo; j < bHi; j++) {
		const id = b[j] ?? -1

		if (id >= 0) head[id] = -1
	}
}
