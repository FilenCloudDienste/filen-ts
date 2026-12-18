// Pages laid out per section, as a layout run counts them, and the counts as a page snapshot keeps them.
// A run adds pages to one section at a time, its last: a snapshot shares the counts before that section with
// the run (and every other snapshot taken since) and keeps that section's own count, so a page's snapshot takes
// the same memory whatever the number of sections.

// Section page counts by section index (undefined: none counted).
export interface PageCounts {
	readonly length: number
	at(section: number): number | undefined
}

class SharedCounts implements PageCounts {
	// Entries below `shared` of `buffer` are never written again; `last` is entry `shared` (when length says so).
	private readonly buffer: readonly (number | undefined)[]
	private readonly shared: number
	private readonly last: number | undefined
	readonly length: number

	constructor(buffer: readonly (number | undefined)[], length: number, last = length === 0 ? undefined : buffer[length - 1]) {
		this.buffer = buffer
		this.length = length
		this.shared = Math.max(0, length - 1)
		this.last = last
	}

	at(section: number): number | undefined {
		if (section < this.shared) return this.buffer[section]

		return section === this.shared && section < this.length ? this.last : undefined
	}
}

// The counts as an array of their own (sections without a count are holes).
export function countsArray(counts: PageCounts): number[] {
	const out: number[] = []

	for (let section = 0; section < counts.length; section++) {
		const count = counts.at(section)

		if (count !== undefined) out[section] = count
	}

	out.length = counts.length

	return out
}

const NO_COUNTS: PageCounts = new SharedCounts([], 0)

// Rebased views a view may read through before one is made flat (edits moving pages ever earlier sections each add
// one; an edit at or after a view's section reads past it).
const MAX_REBASED_DEPTH = 8

// A kept page's counts after a resync moved the pages of section `section`: before it the counts as laid out now
// (`below`, one array every page the resync keeps reads), its own count at it, the kept counts after it.
class RebasedCounts implements PageCounts {
	readonly below: readonly number[]
	readonly section: number
	private readonly own: number
	readonly rest: PageCounts
	readonly length: number
	readonly depth: number

	constructor(below: readonly number[], section: number, own: number, rest: PageCounts, length: number, depth: number) {
		this.below = below
		this.section = section
		this.own = own
		this.rest = rest
		this.length = length
		this.depth = depth
	}

	at(section: number): number | undefined {
		if (section >= this.length) return undefined

		if (section < this.section) return this.below[section]

		return section === this.section ? this.own : this.rest.at(section)
	}
}

// One resync's rebase of the kept pages' counts, the pages of section `section` moved: what it allocates is shared by
// every page it rebases, so its memory is the same whatever the number of pages (its time is a pass over the counts
// before the section per page).
export class CountsRebase {
	// The counts before the section as laid out now (holes counted 0).
	readonly below: readonly number[]
	readonly section: number
	// The counts of the views made flat (a page's own last count apart): entries below `filled` are never written
	// again, those after it come from the next view made flat.
	private flat: (number | undefined)[] = []
	private filled = 0

	constructor(now: PageCounts, section: number) {
		const below = new Array<number>(section)

		for (let s = 0; s < section; s++) below[s] = now.at(s) ?? 0

		this.below = below
		this.section = section
	}

	// `kept` (a kept page's counts) with the counts before the section read from `below` and `own` at it: `kept`
	// itself when that changes none of its entries.
	counts(kept: PageCounts, own: number): PageCounts {
		const below = this.below
		const section = this.section
		const length = kept.length
		let changed = section < length && own !== kept.at(section)

		for (let s = 0; s < section && s < length && !changed; s++) changed = below[s] !== kept.at(s)

		if (!changed) return kept

		// After the section the kept counts are read through: a view over a section at or before this one reads its
		// own rest there, so it is skipped.
		let rest = kept
		let depth = 1

		if (kept instanceof RebasedCounts) {
			if (kept.section <= section) {
				rest = kept.rest
				depth = kept.depth
			} else depth = kept.depth + 1
		}

		const view = new RebasedCounts(below, section, own, rest, length, depth)

		return depth > MAX_REBASED_DEPTH ? this.flatten(view) : view
	}

	// `view` as counts of `flat`: pages before a section all hold its count, so every page this rebase makes flat
	// shares the one buffer (a page that holds another count starts a new one).
	private flatten(view: PageCounts): PageCounts {
		const end = view.length - 1
		let flat = this.flat

		for (let s = 0; s < end && s < this.filled; s++) {
			if (flat[s] !== view.at(s)) {
				flat = []
				this.flat = flat
				this.filled = 0

				break
			}
		}

		for (let s = this.filled; s < end; s++) flat[s] = view.at(s)

		if (end > this.filled) this.filled = end

		return new SharedCounts(flat, view.length, end < 0 ? undefined : view.at(end))
	}
}

export class SectionPageCounts implements PageCounts {
	private buffer: number[] = []
	// Entries below it are shared with snapshots: writing one copies the buffer first.
	private shared = 0
	// The last snapshot, while the counts are as it holds them.
	private view: PageCounts | undefined

	get length(): number {
		return this.buffer.length
	}

	at(section: number): number | undefined {
		return this.buffer[section]
	}

	set(section: number, count: number): void {
		if (this.buffer[section] === count) return

		if (section < this.shared) {
			this.buffer = this.buffer.slice()
			this.shared = 0
		}

		this.buffer[section] = count
		this.view = undefined
	}

	add(section: number): void {
		this.set(section, (this.buffer[section] ?? 0) + 1)
	}

	clear(): void {
		this.buffer = []
		this.shared = 0
		this.view = NO_COUNTS
	}

	// The counts `counts` holds (a snapshot's, layout restarting at its page).
	assign(counts: PageCounts): void {
		this.buffer = countsArray(counts)
		this.shared = 0
		this.view = counts
	}

	snapshot(): PageCounts {
		if (this.view !== undefined) return this.view

		const view = this.buffer.length === 0 ? NO_COUNTS : new SharedCounts(this.buffer, this.buffer.length)

		this.shared = Math.max(0, this.buffer.length - 1)
		this.view = view

		return view
	}

	toArray(): number[] {
		return this.buffer.slice()
	}
}
