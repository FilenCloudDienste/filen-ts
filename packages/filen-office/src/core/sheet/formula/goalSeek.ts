// Goal Seek's search (support.microsoft.com "Use Goal Seek to find the result you want by adjusting an input value";
// LibreOffice's Tools > Goal Seek): the input value for which a formula gives a target, from the input's own value.
// Secant steps from there; once two inputs give results on either side of the target, the root between them is
// closed in on (regula falsi, Illinois variant), which converges wherever the formula is continuous; without such a
// pair, inputs ever further out on both sides are tried until one is found. A formula that cannot reach the target
// (a discontinuity, an error past some input) leaves the input that came nearest; of inputs as near (a formula flat
// there, or one not reading the input), the one nearest the start, except while closing in on a step.

export interface GoalSeekResult {
	// The result is the target to within GOAL_SEEK_TOLERANCE of it.
	readonly found: boolean
	readonly input: number
	readonly result: number
}

// The result's distance from the target accepted as reaching it, relative to the target (absolute below 1).
export const GOAL_SEEK_TOLERANCE = 1e-9

// Inputs tried at most (LibreOffice's Goal Seek also stops at 1000 steps).
export const GOAL_SEEK_STEPS = 1000

// Secant steps tried before the search turns to looking for inputs on either side.
const SECANT_STEPS = 64

interface Point {
	readonly input: number
	// The result less the target.
	readonly gap: number
}

class Search {
	private best: (Point & { readonly result: number }) | null = null
	// The latest inputs whose results fell above and below the target.
	private above: Point | null = null
	private below: Point | null = null
	// The last two inputs that gave a result, the latest last.
	private before: Point | null = null
	private latest: Point | null = null
	private tried = 0
	// Between inputs on either side of the target: the later of two as near wins, so the search ends at a step it
	// cannot cross. Before that, the one nearer the start: a flat formula's scan ever further out moves nothing.
	private closing = false
	private readonly tolerance: number
	private readonly start: number
	private readonly f: (input: number) => number | null
	private readonly target: number
	private readonly steps: number

	constructor(f: (input: number) => number | null, start: number, target: number, steps: number) {
		this.f = f
		this.start = start
		this.target = target
		this.steps = steps
		this.tolerance = GOAL_SEEK_TOLERANCE * Math.max(1, Math.abs(target))
	}

	// The result's gap at `input`, null for none (or no steps left).
	gapAt(input: number): number | null {
		if (!Number.isFinite(input) || this.tried >= this.steps) return null

		this.tried++

		const result = this.f(input)

		if (result === null || !Number.isFinite(result)) return null

		const gap = result - this.target

		if (this.best === null || this.better(input, gap, this.best)) this.best = { input, gap, result }
		if (this.latest === null || this.latest.input !== input) {
			this.before = this.latest
			this.latest = { input, gap }
		}
		if (gap > 0) this.above = { input, gap }
		else if (gap < 0) this.below = { input, gap }

		return gap
	}

	private better(input: number, gap: number, best: Point): boolean {
		const near = Math.abs(gap)
		const bestNear = Math.abs(best.gap)

		if (near !== bestNear) return near < bestNear

		return this.closing || Math.abs(input - this.start) < Math.abs(best.input - this.start)
	}

	closeIn(): void {
		this.closing = true
	}

	reached(): boolean {
		return this.best !== null && Math.abs(this.best.gap) <= this.tolerance
	}

	spent(): boolean {
		return this.tried >= this.steps
	}

	// The last two inputs that gave a result, the latest last; null before there are two.
	lastTwo(): readonly [Point, Point] | null {
		return this.before === null || this.latest === null ? null : [this.before, this.latest]
	}

	// Inputs on either side of the target, below first; null before both are known.
	pair(): readonly [Point, Point] | null {
		return this.above === null || this.below === null ? null : [this.below, this.above]
	}

	answer(): GoalSeekResult | null {
		const best = this.best

		return best === null ? null : { found: Math.abs(best.gap) <= this.tolerance, input: best.input, result: best.result }
	}
}

// The input value for which `f` (a result, or null for none: an error or no number) gives `target`, starting at
// `start`; null when no input tried gives a result. `steps`: inputs tried at most.
export function seekGoal(
	f: (input: number) => number | null,
	start: number,
	target: number,
	steps = GOAL_SEEK_STEPS
): GoalSeekResult | null {
	const search = new Search(f, start, target, steps)

	search.gapAt(start)

	if (search.reached()) return search.answer()

	search.gapAt(start === 0 ? 0.01 : start * 1.01)

	// Secant steps from the last two inputs with a result; without a pair on either side of the target after them,
	// inputs further out from the start on both sides, and secant steps again from what they gave.
	for (let step = Math.max(Math.abs(start), 1) * 0.01; search.pair() === null && !search.reached() && !search.spent(); step *= 2) {
		for (let k = 0; k < SECANT_STEPS && search.pair() === null && !search.reached(); k++) {
			const two = search.lastTwo()

			if (two === null) break

			const [a, b] = two

			if (a.gap === b.gap) break

			const next = b.input - (b.gap * (b.input - a.input)) / (b.gap - a.gap)

			if (!Number.isFinite(next) || next === b.input || next === a.input || search.gapAt(next) === null) break
		}

		if (search.pair() !== null || search.reached() || !Number.isFinite(step)) break

		search.gapAt(start + step)

		if (search.pair() === null) search.gapAt(start - step)
	}

	const pair = search.pair()

	if (search.reached() || pair === null) return search.answer()

	// Regula falsi between them, the side that stays halved (Illinois) so it closes in on both.
	let [low, high] = pair
	let side = 0
	// Inputs between the pair found to give no result, ascending. After one, the middle of the widest stretch between
	// them and the pair's ends is tried instead (the root may lie between any two of them) until an input gives a result.
	const holes: number[] = []
	let probing = false
	let turn = 0

	search.closeIn()

	while (!search.spent() && !search.reached()) {
		const span = high.input - low.input
		const from = Math.min(low.input, high.input)
		const to = Math.max(low.input, high.input)

		if (Math.abs(span) <= Number.EPSILON * Math.max(Math.abs(low.input), Math.abs(high.input))) break

		let next: number

		if (probing) {
			const probe = probeBetween(holes, from, to, turn++)

			if (probe === null) break

			next = probe
		} else {
			next = low.input - (low.gap * span) / (high.gap - low.gap)

			// Outside the pair (a rounding of the gaps): the middle.
			if (!(next > from && next < to)) next = low.input + span / 2
		}

		const gap = search.gapAt(next)

		if (gap === null) {
			if (search.spent()) break

			const at = insertionIndex(holes, next)

			if (holes[at] !== next) holes.splice(at, 0, next)

			probing = true

			continue
		}

		probing = false

		if (gap < 0) {
			low = { input: next, gap }

			if (side === -1) high = { input: high.input, gap: high.gap / 2 }

			side = -1
		} else {
			high = { input: next, gap }

			if (side === 1) low = { input: low.input, gap: low.gap / 2 }

			side = 1
		}

		// Holes the pair has closed past are no longer between them.
		if (holes.length > 0) {
			const first = insertionIndex(holes, Math.min(low.input, high.input))
			const last = insertionIndex(holes, Math.max(low.input, high.input))

			holes.splice(last)
			holes.splice(0, first)
		}
	}

	return search.answer()
}

// An input between the pair's ends (`from`, `to`) and the holes (ascending, between them): in turn the middle of the
// stretch next to the upper end, of the one next to the lower end, and of the widest, as a region with no result may sit
// next to either end or between holes. Null when no stretch leaves an input to try.
function probeBetween(holes: readonly number[], from: number, to: number, turn: number): number | null {
	const kind = turn % 3

	if (kind !== 2) {
		const beside = kind === 0 ? midpointInside(holes[holes.length - 1] ?? from, to) : midpointInside(from, holes[0] ?? to)

		if (beside !== null) return beside
	}

	let widest: number | null = null
	let width = 0
	let lo = from

	for (let i = 0; i <= holes.length; i++) {
		const hi = holes[i] ?? to

		if (hi - lo > width) {
			const mid = midpointInside(lo, hi)

			if (mid !== null) {
				widest = mid
				width = hi - lo
			}
		}

		lo = hi
	}

	return widest
}

function midpointInside(lo: number, hi: number): number | null {
	const mid = lo + (hi - lo) / 2

	return mid > lo && mid < hi ? mid : null
}

// The index of the first value in `sorted` (ascending) not below `value`.
function insertionIndex(sorted: readonly number[], value: number): number {
	let lo = 0
	let hi = sorted.length

	while (lo < hi) {
		const mid = (lo + hi) >>> 1

		if ((sorted[mid] ?? value) < value) lo = mid + 1
		else hi = mid
	}

	return lo
}
