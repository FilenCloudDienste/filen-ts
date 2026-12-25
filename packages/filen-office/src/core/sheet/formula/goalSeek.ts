// Goal Seek's search (support.microsoft.com "Use Goal Seek to find the result you want by adjusting an input value";
// LibreOffice's Tools > Goal Seek): the input value for which a formula gives a target, from the input's own value.
// Secant steps from there; once two inputs give results on either side of the target, the root between them is
// closed in on (regula falsi, Illinois variant), which converges wherever the formula is continuous; without such a
// pair, inputs ever nearer zero and then ever further out on both sides are tried until one is found. Where the start
// itself gives no result (a division by it), each side of it is searched on its own: results on either side of the
// target across it are those of a pole. A formula that cannot reach the target (a discontinuity, an error past some
// input) leaves the input that came nearest; of inputs as near (a formula flat there, or one not reading the input),
// the one nearest the start, except while closing in on a step.

export interface GoalSeekResult {
	// The result is the target to within GOAL_SEEK_TOLERANCE of it, or to within rounding (ROUNDING) where no input
	// between two neighbouring ones is left to try.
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

// Inputs tried at most from the start towards zero, each half the one before.
const HALVINGS = 40

// Of those, the most tried while the results are as far from the target as the start's (a formula flat there).
const FLAT_HALVINGS = 20

// The halvings in a row, each changing the result by less than the last (0.75 of it at most) and by less than a quarter of
// what the target is still away, after which the results are settling short of it.
const SETTLED_HALVINGS = 4

// The distance from the target taken for the rounding of a sum: relative to the results' distances from it the search
// began with, and at most well below a cent, so a result rounded to cents is not taken for one.
const ROUNDING = 1e-11
const MAX_ROUNDING = 1e-4

interface Point {
	readonly input: number
	// The result less the target.
	readonly gap: number
}

// Inputs on either side of the target, below first.
type Pair = readonly [Point, Point]

class Search {
	private best: (Point & { readonly result: number }) | null = null
	private tried = 0
	// Between inputs on either side of the target: the later of two as near wins, so the search ends at a step it
	// cannot cross. Before that, the one nearer the start: a flat formula's scan ever further out moves nothing.
	private closing = false
	private tolerance: number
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

		return gap
	}

	private better(input: number, gap: number, best: Point): boolean {
		const near = Math.abs(gap)
		const bestNear = Math.abs(best.gap)

		if (near !== bestNear) return near < bestNear

		return this.closing || Math.abs(input - this.start) < Math.abs(best.input - this.start)
	}

	closeIn(on: boolean): void {
		this.closing = on
	}

	// No input is left between two on either side of the target: a gap of at most `rounding` is that of a sum's.
	exhausted(rounding: number): void {
		if (this.best !== null && Math.abs(this.best.gap) <= rounding) this.tolerance = Math.max(this.tolerance, rounding)
	}

	reached(): boolean {
		return this.best !== null && Math.abs(this.best.gap) <= this.tolerance
	}

	// Steps left to try inputs in.
	left(): number {
		return this.steps - this.tried
	}

	answer(): GoalSeekResult | null {
		const best = this.best

		return best === null ? null : { found: this.reached(), input: best.input, result: best.result }
	}
}

// The inputs tried on one stretch of the line that gave a result.
class Trail {
	// The latest whose results fell above and below the target.
	above: Point | null = null
	below: Point | null = null
	latest: Point | null = null
	private before: Point | null = null
	private readonly search: Search

	constructor(search: Search) {
		this.search = search
	}

	gapAt(input: number): number | null {
		const gap = this.search.gapAt(input)

		if (gap !== null) this.add(input, gap)

		return gap
	}

	add(input: number, gap: number): void {
		if (this.latest === null || this.latest.input !== input) {
			this.before = this.latest
			this.latest = { input, gap }
		}
		if (gap > 0) this.above = { input, gap }
		else if (gap < 0) this.below = { input, gap }
	}

	pair(): Pair | null {
		return pairOf(this.below, this.above)
	}

	// The input a secant step from the last two goes to, null for none.
	secant(): number | null {
		const a = this.before
		const b = this.latest

		if (a === null || b === null || a.gap === b.gap) return null

		const next = b.input - (b.gap * (b.input - a.input)) / (b.gap - a.gap)

		return Number.isFinite(next) && next !== a.input && next !== b.input ? next : null
	}
}

// One side of a start that gave no result: inputs ever further out from it, and secant steps from what they gave.
class Side {
	readonly trail: Trail
	private readonly start: number
	private step: number
	// The input nearest the start that gave a result.
	private nearest: number | null = null
	// Secant steps since the last input further out; SECANT_STEPS until one gives a result.
	private secants = SECANT_STEPS

	constructor(search: Search, start: number, step: number) {
		this.trail = new Trail(search)
		this.start = start
		this.step = step
	}

	// Tries the next input; false when none is left.
	tryNext(): boolean {
		const secant = this.secants < SECANT_STEPS ? this.secant() : null
		const next = secant ?? this.start + this.step

		if (!Number.isFinite(next)) return false
		if (secant === null) this.step *= 2

		if (this.trail.gapAt(next) === null) this.secants = SECANT_STEPS
		else {
			this.secants = secant === null ? 0 : this.secants + 1

			if (this.nearest === null || Math.abs(next - this.start) < Math.abs(this.nearest - this.start)) this.nearest = next
		}

		return true
	}

	// Whether a secant step may follow the last input.
	stepping(): boolean {
		return this.secants < SECANT_STEPS && this.secant() !== null
	}

	// A secant step; for one past the start, halfway to it from the input nearest it.
	private secant(): number | null {
		const next = this.trail.secant()

		if (next === null || this.nearest === null || next > this.start === this.nearest > this.start) return next

		const halfway = this.start + (this.nearest - this.start) / 2

		return halfway === this.start || halfway === this.nearest ? null : halfway
	}
}

function pairOf(below: Point | null, above: Point | null): Pair | null {
	return below === null || above === null ? null : [below, above]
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
	const trail = new Trail(search)
	const first = trail.gapAt(start)

	if (search.reached()) return search.answer()

	const second = first === null ? null : trail.gapAt(start === 0 ? 0.01 : start * 1.01)
	const scale = Math.max(Math.abs(first ?? 0), Math.abs(second ?? 0))
	const pair = first === null ? pairBeside(search, start) : pairFrom(search, trail, start, first, scale)

	if (pair !== null && !search.reached()) closeIn(search, pair, scale)

	return search.answer()
}

// Inputs on either side of the target from a start with a result (`first` its gap; `trail`: it and one beside it;
// `scale`: closeIn's), null for none or where the target is reached.
function pairFrom(search: Search, trail: Trail, start: number, first: number, scale: number): Pair | null {
	const open = (): boolean => trail.pair() === null && !search.reached()
	const secants = (): void => {
		for (let k = 0; k < SECANT_STEPS && open(); k++) {
			const next = trail.secant()

			if (next === null || trail.gapAt(next) === null) break
		}
	}

	secants()

	// Towards zero, where a formula dividing by the input grows without bound and secant steps go past it, until that
	// gives a result further from the target than the start's. Half the steps left are kept for the rest, and nearly all
	// of them where the results stay as far as the start's: such a formula may as well change further out only. A pair met
	// here is closed in on at once, as it may lie across a step, with the root further out. Results settling on the one at
	// zero, short of the target, end it too.
	if (start !== 0 && open()) {
		const inward = new Trail(search)
		const halvings = Math.min(HALVINGS, search.left() / 2)
		const flat = Math.min(FLAT_HALVINGS, search.left() / 10)
		const far = Math.abs(first)

		let last = first
		let change = Number.POSITIVE_INFINITY
		let settling = 0

		inward.add(start, first)

		for (let k = 1, input = start / 2; k <= halvings && input !== 0; k++, input /= 2) {
			const gap = inward.gapAt(input)
			const pair = inward.pair()

			if (search.reached()) return null
			if (pair !== null) {
				closeIn(search, pair, scale, search.left() / 2)

				break
			}
			if (gap === null || Math.abs(gap) > far || (Math.abs(gap) === far && k >= flat)) break

			const next = Math.abs(gap - last)

			settling = next > 0 && next <= 0.75 * change && Math.abs(gap) > 4 * next ? settling + 1 : 0

			if (settling === SETTLED_HALVINGS) break

			last = gap
			change = next
		}
	}

	// Further out from the start on both sides, and secant steps again from what they gave.
	for (let step = Math.max(Math.abs(start), 1) * 0.01; open() && search.left() > 0 && Number.isFinite(step); step *= 2) {
		trail.gapAt(start + step)

		if (trail.pair() === null) trail.gapAt(start - step)

		secants()
	}

	return trail.pair()
}

// Inputs on either side of the target beside a start that gave no result, null for none: both from one side of it, the
// two searched in turn; the pair from across it, where there is one, once three quarters of the steps found no such pair.
function pairBeside(search: Search, start: number): Pair | null {
	const step = Math.max(Math.abs(start), 1) * 0.01
	const up = new Side(search, start, step)
	const down = new Side(search, start, -step)
	const quarter = search.left() / 4
	let across: Pair | null = null
	// Steps kept to close in on the pair from across the start.
	let kept = 0

	while (search.left() > kept) {
		let tried = false

		for (const side of [up, down]) {
			// Its secant steps at once where the other side has given no result.
			do {
				if (!side.tryNext()) break

				tried = true
			} while (
				(side === up ? down : up).trail.latest === null &&
				side.trail.pair() === null &&
				search.left() > kept &&
				!search.reached() &&
				side.stepping()
			)

			const pair = side.trail.pair()

			if (pair !== null || search.reached()) return pair

			across ??= pairOf(up.trail.below, down.trail.above) ?? pairOf(down.trail.below, up.trail.above)

			if (across !== null) kept = quarter
		}

		if (!tried) break
	}

	return across
}

// Tries inputs between a pair's until one reaches the target or none is left. `scale`: the largest gap of the inputs the
// search began with; `kept`: steps not to use.
function closeIn(search: Search, pair: Pair, scale: number, kept = 0): void {
	const rounding = Math.min(ROUNDING * Math.max(scale, Math.abs(pair[0].gap), Math.abs(pair[1].gap)), MAX_ROUNDING)
	// Regula falsi, the side that stays halved (Illinois) so it closes in on both.
	let [low, high] = pair
	let side = 0
	// Inputs between the pair found to give no result, ascending. After one, the middle of the widest stretch between
	// them and the pair's ends is tried instead (the root may lie between any two of them) until an input gives a result.
	const holes: number[] = []
	let probing = false
	let turn = 0

	search.closeIn(true)

	while (search.left() > kept && !search.reached()) {
		const span = high.input - low.input
		const from = Math.min(low.input, high.input)
		const to = Math.max(low.input, high.input)

		if (Math.abs(span) <= Number.EPSILON * Math.max(Math.abs(low.input), Math.abs(high.input))) {
			search.exhausted(rounding)

			break
		}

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

	search.closeIn(false)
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
