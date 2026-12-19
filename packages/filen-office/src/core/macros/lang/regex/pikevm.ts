import {
	ASSERT_BOL,
	ASSERT_EOL,
	ASSERT_WORD,
	type MacroRegexProgram,
	OP_ANY,
	OP_ASSERT,
	OP_CHAR,
	OP_CLASS,
	OP_JMP,
	OP_MATCH,
	OP_SAVE,
	OP_SPLIT,
	regexCaseTables
} from "./compile"

// The VBScript.RegExp matcher: a Pike VM, a breadth-first simulation of the compiled
// program over the text with one capture-slot vector per thread. There is no backtracking: every text position visits
// each instruction at most once, so a match is O(program × text) whatever the pattern (`(a*)*b`, `(a|a)*`), and that
// work is charged to the run's instruction budget before it is done, one chunk of positions at a time.
//
// Memory: a matcher's scratch is sized by the program alone (regexScratchBytes, capped at compile time through the
// thread-slot cap) and is charged to the heap ledger before it is allocated. exec returns a view of the matcher's own
// result vector, so a match allocates nothing; a caller that keeps a result copies it and charges the copy.
//
// Results follow the backtracking engines' leftmost-first priority (earlier alternatives and greedy repeats win), so
// Execute and Replace agree with VBScript for the supported subset.

// Positions charged in one go at most: the budget is charged before each chunk, so a long text never runs
// unaccounted. Chunks start at one position and double, so a match that ends early (a Global walk over many short
// matches) is charged at most about twice the positions it scanned, never a whole chunk per match.
const CHUNK = 4096

// Stamps restart before they could overflow an Int32 (one exec advances at most 2 × (text length + 1)).
const STAMP_RESET = 1 << 30

function isWordUnit(code: number): boolean {
	return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || code === 0x5f || (code >= 0x61 && code <= 0x7a)
}

function isLineTerminator(code: number): boolean {
	return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029
}

// Whether code is in sorted, merged inclusive pairs (binary search).
function inRanges(ranges: Int32Array, code: number): boolean {
	let low = 0
	let high = ranges.length / 2 - 1

	while (low <= high) {
		const mid = (low + high) >>> 1

		if (code < ranges[mid * 2]!) {
			high = mid - 1
		} else if (code > ranges[mid * 2 + 1]!) {
			low = mid + 1
		} else {
			return true
		}
	}

	return false
}

// One thread list: the instructions waiting on the next code unit (or MATCH), in priority order, with their slots.
class ThreadList {
	readonly pcs: Int32Array
	readonly caps: Int32Array
	count = 0
	// The generation its members were added in (visited marks).
	stamp = 0

	constructor(capacity: number, slots: number) {
		this.pcs = new Int32Array(capacity)
		this.caps = new Int32Array(capacity * slots)
	}
}

function slotsOf(program: MacroRegexProgram, groups: boolean): number {
	return groups ? 2 * (program.groups + 1) : 2
}

// Steps one text position costs at most: every instruction once, plus two capture-vector copies per thread (one into
// the working vector when the thread is followed, one into the list it lands in) and the new attempt's copy. What a
// match is charged per position (program size × input length).
export function regexStepsPerPosition(program: MacroRegexProgram, groups: boolean): number {
	return program.length + (2 * program.consumers + 1) * slotsOf(program, groups)
}

// Bytes of scratch a matcher for program holds: two thread lists, the visited marks, the explicit stack and three
// slot vectors. A pure function of the program, so it is charged before the matcher allocates anything.
export function regexScratchBytes(program: MacroRegexProgram, groups: boolean): number {
	const slots = slotsOf(program, groups)

	return 4 * (2 * program.consumers * (1 + slots) + program.length + 2 * (2 * program.length + 2) + 3 * slots)
}

// A matcher for one compiled program. It owns its scratch buffers (sized by the program, never by the text), so a
// Global Execute or Replace reuses them for every match. The constructor hands regexScratchBytes to chargeBytes (the
// heap ledger) before allocating, so a refusal there leaves nothing allocated.
export class MacroRegexMatcher {
	readonly program: MacroRegexProgram
	// Whether capture groups are tracked (SubMatches); without them only the whole match is.
	readonly groups: boolean
	readonly slots: number
	// Bytes of scratch this matcher holds.
	readonly scratchBytes: number
	readonly stepsPerPosition: number
	private current: ThreadList
	private next: ThreadList
	private readonly visited: Int32Array
	private readonly stack: Int32Array
	private readonly work: Int32Array
	private readonly fresh: Int32Array
	private readonly found: Int32Array
	private stamp = 0
	private readonly upper: Uint16Array | undefined

	constructor(program: MacroRegexProgram, groups: boolean, chargeBytes: (bytes: number) => void) {
		const scratchBytes = regexScratchBytes(program, groups)

		chargeBytes(scratchBytes)

		this.program = program
		this.groups = groups
		this.slots = slotsOf(program, groups)

		const capacity = program.consumers
		const stackWords = 2 * (2 * program.length + 2)

		this.current = new ThreadList(capacity, this.slots)
		this.next = new ThreadList(capacity, this.slots)
		this.visited = new Int32Array(program.length)
		this.stack = new Int32Array(stackWords)
		this.work = new Int32Array(this.slots)
		this.fresh = new Int32Array(this.slots).fill(-1)
		this.found = new Int32Array(this.slots)
		this.scratchBytes = scratchBytes
		this.stepsPerPosition = regexStepsPerPosition(program, groups)

		if (program.ignoreCase) {
			this.upper = regexCaseTables().upper
		}
	}

	// Adds the thread at pc (and everything it reaches without consuming) to list, at text position pos, starting
	// from the slots in source at offset. An explicit stack, never JS recursion; each instruction is visited once per
	// list generation, which also cuts empty loops.
	private addThread(list: ThreadList, pc: number, text: string, pos: number, source: Int32Array, offset: number): void {
		const code = this.program.code
		const visited = this.visited
		const stack = this.stack
		const work = this.work
		const slots = this.slots
		const stamp = list.stamp

		for (let s = 0; s < slots; s++) {
			work[s] = source[offset + s]!
		}

		let sp = 0

		stack[sp++] = pc
		stack[sp++] = 0

		while (sp > 0) {
			const value = stack[--sp]!
			const tag = stack[--sp]!

			// A restore of a capture slot after a SAVE's branch was explored.
			if (tag < 0) {
				work[-1 - tag] = value
				continue
			}

			if (visited[tag] === stamp) {
				continue
			}

			visited[tag] = stamp

			const base = tag * 3
			const op = code[base]!
			const a = code[base + 1]!

			switch (op) {
				case OP_JMP:
					stack[sp++] = a
					stack[sp++] = 0
					break
				case OP_SPLIT:
					// b below a, so a (the preferred branch) is explored first.
					stack[sp++] = code[base + 2]!
					stack[sp++] = 0
					stack[sp++] = a
					stack[sp++] = 0
					break
				case OP_SAVE:
					if (a < slots) {
						stack[sp++] = -1 - a
						stack[sp++] = work[a]!
						work[a] = pos
					}

					stack[sp++] = tag + 1
					stack[sp++] = 0
					break
				case OP_ASSERT:
					if (this.assertion(a, text, pos)) {
						stack[sp++] = tag + 1
						stack[sp++] = 0
					}

					break
				default: {
					const at = list.count++
					const caps = list.caps
					const start = at * slots

					list.pcs[at] = tag

					for (let s = 0; s < slots; s++) {
						caps[start + s] = work[s]!
					}
				}
			}
		}
	}

	private assertion(kind: number, text: string, pos: number): boolean {
		const n = text.length

		switch (kind) {
			case ASSERT_BOL:
				return pos === 0 || (this.program.multiLine && isLineTerminator(text.charCodeAt(pos - 1)))
			case ASSERT_EOL:
				return pos === n || (this.program.multiLine && isLineTerminator(text.charCodeAt(pos)))
			default: {
				const before = pos > 0 && isWordUnit(text.charCodeAt(pos - 1))
				const after = pos < n && isWordUnit(text.charCodeAt(pos))

				return kind === ASSERT_WORD ? before !== after : before === after
			}
		}
	}

	private consumes(op: number, a: number, unit: number): boolean {
		switch (op) {
			case OP_CHAR:
				return (this.upper === undefined ? unit : (this.upper[unit] ?? unit)) === a
			case OP_ANY:
				return unit !== 0x0a
			case OP_CLASS: {
				// Under IgnoreCase the class ranges were closed under case folding at compile time, so the canonical
				// unit is in them exactly when some member folds to it (ECMAScript's CharacterSetMatcher).
				const cls = this.program.classes[a]!

				return inRanges(cls.ranges, this.upper === undefined ? unit : (this.upper[unit] ?? unit)) !== cls.negate
			}
			default:
				return false
		}
	}

	// The leftmost-first match in text starting at or after from: its slot vector ([start, end] of the match, then of
	// each group when groups are tracked; -1 for a group that did not take part), or undefined. The vector is the
	// matcher's own and is overwritten by the next exec: copy (and charge) what is kept. charge receives the steps of
	// each chunk of positions before the chunk is scanned; it throws to stop the match (a termination). stopAtFirst
	// returns as soon as any match is reached (Test only needs whether one exists).
	exec(text: string, from: number, charge: (steps: number) => void, stopAtFirst = false): Int32Array | undefined {
		const n = text.length

		if (from < 0 || from > n) {
			return undefined
		}

		if (this.stamp > STAMP_RESET) {
			this.visited.fill(0)
			this.stamp = 0
		}

		const code = this.program.code
		const slots = this.slots
		const perPosition = this.stepsPerPosition
		let matched = false
		let chargedTo = from
		let chunkSize = 1
		let clist = this.current
		let nlist = this.next

		clist.count = 0
		clist.stamp = ++this.stamp

		for (let pos = from; pos <= n; pos++) {
			if (pos >= chargedTo) {
				const chunk = Math.min(chunkSize, n + 1 - pos)

				charge(chunk * perPosition)
				chargedTo = pos + chunk

				if (chunkSize < CHUNK) {
					chunkSize *= 2
				}
			}

			// A new attempt at this position, below every thread already running (they started further left).
			if (!matched) {
				this.addThread(clist, 0, text, pos, this.fresh, 0)
			}

			if (clist.count === 0) {
				if (matched) {
					break
				}

				clist.stamp = ++this.stamp
				continue
			}

			nlist.count = 0
			nlist.stamp = ++this.stamp

			const unit = pos < n ? text.charCodeAt(pos) : -1

			for (let i = 0; i < clist.count; i++) {
				const pc = clist.pcs[i]!
				const op = code[pc * 3]!

				if (op === OP_MATCH) {
					this.found.set(clist.caps.subarray(i * slots, i * slots + slots))
					matched = true

					if (stopAtFirst) {
						return this.found
					}

					// Lower-priority threads are cut: this match beats them.
					break
				}

				if (unit >= 0 && this.consumes(op, code[pc * 3 + 1]!, unit)) {
					this.addThread(nlist, pc + 1, text, pos + 1, clist.caps, i * slots)
				}
			}

			const swap = clist

			clist = nlist
			nlist = swap

			if (matched && clist.count === 0) {
				break
			}
		}

		this.current = clist
		this.next = nlist

		return matched ? this.found : undefined
	}

	// Whether text has a match at or after from.
	test(text: string, from: number, charge: (steps: number) => void): boolean {
		return this.exec(text, from, charge, true) !== undefined
	}
}
