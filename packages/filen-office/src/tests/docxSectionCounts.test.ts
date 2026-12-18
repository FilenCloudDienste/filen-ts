import { describe, expect, it } from "vitest"
import { CountsRebase, SectionPageCounts, countsArray, type PageCounts } from "../core/docx/layout/sectionCounts"

// Page snapshots keep the section page counts as they were when their page opened, sharing the counts of the
// sections before (a document of one section per letter must not keep a copy of every count per page).

function values(counts: PageCounts): (number | undefined)[] {
	return Array.from({ length: counts.length }, (_, section) => counts.at(section))
}

// A kept page's counts after a resync moved section `section` from `then` to `now`, as a plain array.
function rebasedArray(kept: PageCounts, section: number, now: PageCounts, then: PageCounts): (number | undefined)[] {
	const out = values(kept)

	for (let s = 0; s < kept.length && s <= section; s++)
		out[s] = s < section ? (now.at(s) ?? 0) : (kept.at(s) ?? 0) + (now.at(s) ?? 0) - (then.at(s) ?? 0)

	return out
}

function rebase(kept: PageCounts, section: number, now: PageCounts, then: PageCounts, resync = new CountsRebase(now, section)): PageCounts {
	return resync.counts(kept, (kept.at(section) ?? 0) + (now.at(section) ?? 0) - (then.at(section) ?? 0))
}

// The arrays a view reads (its own and those of the views it reads through).
function arraysOf(counts: PageCounts, out = new Set<unknown>()): Set<unknown> {
	const view = counts as unknown as {
		readonly below?: readonly number[]
		readonly buffer?: readonly (number | undefined)[]
		readonly rest?: PageCounts
	}

	if (view.below !== undefined) out.add(view.below)
	if (view.buffer !== undefined) out.add(view.buffer)
	if (view.rest !== undefined) arraysOf(view.rest, out)

	return out
}

function countsOf(list: readonly (number | undefined)[]): PageCounts {
	const counts = new SectionPageCounts()

	list.forEach((count, section) => {
		if (count !== undefined) counts.set(section, count)
	})

	return counts.snapshot()
}

describe("section page counts", () => {
	it("keeps each snapshot's counts as they were while the run counts on", () => {
		const counts = new SectionPageCounts()
		const taken: PageCounts[] = []

		for (let section = 0; section < 50; section++) {
			for (let page = 0; page < 3; page++) {
				taken.push(counts.snapshot())
				counts.add(section)
			}
		}

		expect(values(taken[0] ?? counts)).toEqual([])
		expect(values(taken[1] ?? counts)).toEqual([1])
		expect(values(taken[4] ?? counts)).toEqual([3, 1])
		expect(values(taken[149] ?? counts)).toEqual([...Array.from({ length: 49 }, () => 3), 2])
		expect(values(counts)).toEqual(Array.from({ length: 50 }, () => 3))
	})

	it("gives the same snapshot while nothing was counted", () => {
		const counts = new SectionPageCounts()

		counts.add(0)

		const first = counts.snapshot()

		expect(counts.snapshot()).toBe(first)

		counts.set(0, 1)

		expect(counts.snapshot()).toBe(first)
	})

	it("copies before changing a count a snapshot shares", () => {
		const counts = new SectionPageCounts()

		counts.add(0)
		counts.add(1)
		counts.add(2)

		const before = counts.snapshot()

		counts.set(0, 7)

		expect(values(before)).toEqual([1, 1, 1])
		expect(values(counts)).toEqual([7, 1, 1])
	})

	it("continues from a snapshot, sections without pages left empty", () => {
		const counts = new SectionPageCounts()

		counts.add(0)
		counts.add(2)
		counts.add(2)

		const kept = counts.snapshot()

		counts.add(3)
		counts.clear()

		expect(counts.length).toBe(0)

		counts.assign(kept)

		expect(counts.snapshot()).toBe(kept)
		expect(values(counts)).toEqual([1, undefined, 2])
		expect(countsArray(kept)).toEqual(counts.toArray())

		counts.add(2)

		expect(values(kept)).toEqual([1, undefined, 2])
		expect(values(counts)).toEqual([1, undefined, 3])
	})

	it("rebases kept pages' counts without a copy per page", () => {
		// Sections 0-39 of 3 pages laid out; an edit in section 5 added one page there.
		const counts = new SectionPageCounts()
		const kept: PageCounts[] = []

		for (let section = 0; section < 40; section++)
			for (let page = 0; page < 3; page++) {
				counts.add(section)
				if (section >= 5) kept.push(counts.snapshot())
			}

		const then = kept[0] ?? counts
		const now = countsOf([3, 3, 3, 3, 3, 2])
		const resync = new CountsRebase(now, 5)
		const below = resync.below
		const rebased = kept.map(page => rebase(page, 5, now, then, resync))

		for (const [k, page] of kept.entries()) {
			const view = rebased[k] ?? page

			expect(values(view)).toEqual(rebasedArray(page, 5, now, then))
		}

		// One array of counts before the section for every page; past it each reads its own kept counts.
		const shared = rebased.map(view => (view as unknown as { readonly below?: readonly number[] }).below)

		expect(shared.every(array => array === below)).toBe(true)
		expect(below).toHaveLength(5)
	})

	it("keeps a kept page's counts when the resync moved none of them", () => {
		const kept = countsOf([3, 3, 1])
		const then = countsOf([3, 1])
		const now = countsOf([3, 1])

		expect(rebase(kept, 1, now, then)).toBe(kept)
	})

	it("leaves counts after a page's own sections and holes as they were", () => {
		const kept = countsOf([2, undefined, 4, 1])
		const then = countsOf([2, undefined, 3])
		const now = countsOf([1, undefined, 5])
		const view = rebase(kept, 2, now, then)

		expect(values(view)).toEqual(rebasedArray(kept, 2, now, then))
		expect(values(view)).toEqual([1, 0, 6, 1])

		// A section past the kept counts changes only those before it.
		const short = countsOf([2, 1])

		expect(values(rebase(short, 4, countsOf([3, 1, 1, 1, 1]), countsOf([2, 1, 1, 1, 1])))).toEqual([3, 1])
	})

	it("rebases again through earlier and later sections, every time as an array would", () => {
		let kept = countsOf(Array.from({ length: 30 }, () => 2))
		let reference = values(kept)

		// Edits each in another section, ever earlier ones past the views' depth.
		for (const section of [20, 25, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 22, 3]) {
			const then = countsOf(reference.slice(0, section + 1))
			const now = countsOf([...Array.from({ length: section }, (_, s) => s + 1), (reference[section] ?? 0) + 1])
			const expected = rebasedArray(countsOf(reference), section, now, then)

			kept = rebase(kept, section, now, then)
			reference = expected

			expect(values(kept)).toEqual(expected)
		}
	})

	it("keeps one array per resync, not per page, when edits move pages of ever earlier sections", () => {
		// One page per section (a letter each) laid out; edits from letter 60 up each push a letter onto a second
		// page, every kept page after it rebased (139 pages and more, past the views' depth).
		const sections = 200
		const counts = new SectionPageCounts()
		let kept: PageCounts[] = []

		for (let section = 0; section < sections; section++) {
			counts.add(section)
			kept.push(counts.snapshot())
		}

		let reference = kept.map(values)
		let layout = values(counts)

		for (let section = 60; section > 20; section--) {
			const then = countsOf(layout.slice(0, section + 1))

			layout = layout.map((count, s) => (s === section ? (count ?? 0) + 1 : count))

			const now = countsOf(layout.slice(0, section + 1))
			const resync = new CountsRebase(now, section)

			// The pages after the edited letter are kept.
			reference = reference.map((page, k) => (k > section ? rebasedArray(countsOf(page), section, now, then) : page))
			kept = kept.map((page, k) => (k > section ? rebase(page, section, now, then, resync) : page))

			for (const [k, page] of kept.entries()) expect(values(page)).toEqual(reference[k])
		}

		// Past the views' depth the pages share arrays: at most two per resync (the counts before its section and the
		// views it made flat), not one per page.
		const arrays = new Set<unknown>()

		for (const page of kept) arraysOf(page, arrays)

		expect(arrays.size).toBeLessThanOrEqual(2 * 40 + 1)
	})
})
