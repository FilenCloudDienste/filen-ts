import { describe, expect, it } from "vitest"
import { ref } from "../core/docx/layout/edits"
import { entriesAhead, lookupEntries, scanEntries, type AheadFlow, type AheadTest } from "../core/docx/layout/entriesAhead"

// A page snapshot keeps the list markers and note numbers counted for the blocks the page lays out again. Without
// edits the keys of those blocks are looked up (the page costs what it lays out); they must be the very entries a
// scan of every entry finds.

const BODY = 1
const TEXT_BOX = 4

// A body of paragraphs (one item each) and a table at block `table` spanning `rows` items, laid out from block
// `index` with blocks built ahead to `furthest`.
function bodyFlow(blocks: readonly number[], ends: ReadonlyMap<number, number>, index: number, furthest: number): AheadFlow {
	return {
		index,
		furthest,
		count: blocks.length,
		blocks,
		parts: blocks.map(() => BODY),
		partAt: () => ({ end: item => ends.get(item) ?? item + 1 })
	}
}

// What the paginator tests: an item is ahead when a block from the one being laid out to the furthest holds it;
// inside the table under way, only rows from `fromRow` on (what it lays out again).
function aheadTest(flow: AheadFlow, ends: ReadonlyMap<number, number>, fromRow = -1): AheadTest {
	return {
		bodyPart: part => part === BODY,
		ahead(part, item) {
			const last = Math.max(flow.index, flow.furthest)

			for (let k = flow.index; k <= last && k < flow.count; k++) {
				const block = flow.blocks[k] ?? -1
				const end = ends.get(block) ?? block + 1

				if (flow.parts[k] !== part || item < block || item >= end) continue

				return k !== flow.index || item === block || item >= fromRow
			}

			return false
		}
	}
}

function keysOf<T>(found: readonly (readonly [number, T])[]): number[] {
	return found.map(([key]) => key).sort((a, b) => a - b)
}

// Blocks 0, 1, a table at 2 (items 2-41: rows and their cells' paragraphs), then paragraphs 42-60.
const blocks = [0, 1, 2, ...Array.from({ length: 19 }, (_, k) => 42 + k)]
const ends = new Map([[2, 42]])

// A marker on every other item, a footnote (slot 0) and an endnote (slot 1) in some table cells and paragraphs,
// and entries for blocks before the page and of a text box.
function markers(): Map<number, string> {
	const out = new Map<number, string>()

	for (let item = 0; item < 61; item += 2) out.set(ref(BODY, item), `m${item}`)

	out.set(ref(TEXT_BOX, 3), "box")

	return out
}

function notes(): Map<number, number> {
	const out = new Map<number, number>()

	for (const item of [0, 2, 5, 12, 13, 30, 41, 44, 50]) {
		out.set(ref(BODY, item) * 2, item)
		if (item % 2 === 0) out.set(ref(BODY, item) * 2 + 1, item + 100)
	}

	out.set(ref(TEXT_BOX, 7) * 2, 7)

	return out
}

describe("entries counted for the blocks a page lays out again", () => {
	it("looks up what a scan finds, a table spanning past the page with markers and notes in its cells", () => {
		// The page opens inside the table (its rows from item 20 on to lay out again), blocks built ahead to the
		// paragraph of item 49.
		const flow = bodyFlow(blocks, ends, 2, 10)
		const test = aheadTest(flow, ends, 20)

		const cases: [ReadonlyMap<number, string | number>, number][] = [
			[markers(), 1],
			[notes(), 2]
		]

		for (const [entries, per] of cases) {
			const looked = keysOf(lookupEntries(flow, entries, per, test))

			expect(looked).toEqual(keysOf(scanEntries(entries, per, test)))
			expect(looked.length).toBeGreaterThan(0)
			// Rows already laid out (before item 20) are not counted again; the table's own key is.
			expect(looked.filter(key => key / per >= ref(BODY, 3) && key / per < ref(BODY, 20))).toEqual([])
			expect(looked).toContain(ref(BODY, 2) * per)
		}
	})

	it("finds the same entries whether the blocks ahead span just fewer or just more keys than there are entries", () => {
		// Paragraph blocks only: block k spans one key per `per`.
		const paragraphs = Array.from({ length: 40 }, (_, k) => k)
		const none = new Map<number, number>()

		for (const per of [1, 2]) {
			const entries = new Map<number, number>()

			for (let item = 0; item < 40; item += 3) for (let slot = 0; slot < per; slot++) entries.set(ref(BODY, item) * per + slot, item)

			// 14 entries: blocks ahead spanning size - per, size and size + per keys.
			for (const span of [entries.size - per, entries.size, entries.size + per]) {
				const flow = bodyFlow(paragraphs, none, 5, 5 + span / per - 1)
				const test = aheadTest(flow, none)
				const scanned = keysOf(scanEntries(entries, per, test))

				expect(keysOf(entriesAhead(flow, entries, per, test))).toEqual(scanned)
				expect(keysOf(lookupEntries(flow, entries, per, test))).toEqual(scanned)
			}
		}
	})

	it("scans every entry while a block ahead is keyed under another's (an edit's source), and looks up otherwise", () => {
		const flow = bodyFlow(blocks, ends, 0, 1)
		const entries = markers()
		// An edit laid out item 50's paragraph as block 1: its key no longer is a key of the blocks ahead.
		const ahead = (part: number, item: number): boolean => part === BODY && (item === 0 || item === 50)
		const edited: AheadTest = { bodyPart: part => part === BODY, ahead, ownKeys: (_part, block) => block !== 1 }
		const unedited: AheadTest = { bodyPart: part => part === BODY, ahead, ownKeys: () => true }

		expect(keysOf(entriesAhead(flow, entries, 1, edited))).toEqual([ref(BODY, 0), ref(BODY, 50)])
		expect(keysOf(entriesAhead(flow, entries, 1, unedited))).toEqual([ref(BODY, 0)])

		// Blocks ahead past the edited one are looked up.
		const later = bodyFlow(blocks, ends, 5, 6)
		let tested = 0
		const counted: AheadTest = {
			bodyPart: part => part === BODY,
			ahead: (part, item) => {
				tested++

				return aheadTest(later, ends).ahead(part, item)
			},
			ownKeys: (_part, block) => block !== 1
		}

		expect(keysOf(entriesAhead(later, entries, 1, counted))).toEqual(keysOf(scanEntries(entries, 1, aheadTest(later, ends))))
		expect(tested).toBeLessThan(entries.size)
	})

	it("finds nothing when nothing was counted", () => {
		const flow = bodyFlow(blocks, ends, 0, 5)

		expect(entriesAhead(flow, new Map(), 2, aheadTest(flow, ends))).toEqual([])
	})
})
