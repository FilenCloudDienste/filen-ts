import { ref, refItem, refPart } from "./edits"

// Entries counted for the blocks a page lays out again (list markers, `per` 1, or note numbers, `per` 2: keyed by
// ref(part, item) * per plus under per), as a page snapshot keeps them.

// What is read of the flow: its blocks from the one being laid out to the last one built ahead of it.
export interface AheadFlow {
	readonly index: number
	readonly furthest: number
	readonly count: number
	readonly blocks: ArrayLike<number>
	readonly parts: ArrayLike<number>
	partAt(k: number): { end(item: number): number } | undefined
}

export interface AheadTest {
	// Whether item `item` of `part` lies in a block the flow lays out again.
	ahead(part: number, item: number): boolean
	bodyPart(part: number): boolean
	// Whether every entry the flow's block of `part` spanning items [block, end) is ahead for is keyed under an item
	// of that block (none under another block's key, as an edit's): without it, every key is its item's own.
	ownKeys?: ((part: number, block: number, end: number) => boolean) | undefined
}

// Every entry, tested: what a layout reads while blocks ahead are edited (a key is its source's, anywhere in the flow).
export function scanEntries<T>(entries: ReadonlyMap<number, T>, per: number, test: AheadTest): [number, T][] {
	const out: [number, T][] = []

	for (const [key, value] of entries) {
		const reference = Math.floor(key / per)
		const part = refPart(reference)

		// Note numbers of any part: a text box's references count under their paragraph's key.
		if ((per === 2 || test.bodyPart(part)) && test.ahead(part, refItem(reference))) out.push([key, value])
	}

	return out
}

// The keys of the flow's blocks ahead, looked up: for blocks keyed as their own (see AheadTest.ownKeys).
export function lookupEntries<T>(flow: AheadFlow, entries: ReadonlyMap<number, T>, per: number, test: AheadTest): [number, T][] {
	const out: [number, T][] = []
	const last = Math.min(Math.max(flow.index, flow.furthest), flow.count - 1)

	for (let k = flow.index; k <= last; k++) {
		const part = flow.parts[k] ?? -1
		const block = flow.blocks[k] ?? -1
		const end = flow.partAt(k)?.end(block) ?? block + 1

		if (!test.bodyPart(part)) continue

		for (let item = block; item < end; item++)
			for (let slot = 0; slot < per; slot++) {
				const key = ref(part, item) * per + slot
				const value = entries.get(key)

				if (value !== undefined && test.ahead(part, item)) out.push([key, value])
			}
	}

	return out
}

// Whether looking up the keys of the flow's blocks ahead finds the entries a scan does (every block ahead keyed
// as its own) and costs less: they span at most `limit` keys.
function lookupFits(flow: AheadFlow, per: number, limit: number, test: AheadTest): boolean {
	const last = Math.min(Math.max(flow.index, flow.furthest), flow.count - 1)
	let span = 0

	for (let k = flow.index; k <= last; k++) {
		const block = flow.blocks[k] ?? -1
		const end = flow.partAt(k)?.end(block) ?? block + 1

		span += (end - block) * per

		if (span > limit || (test.ownKeys !== undefined && !test.ownKeys(flow.parts[k] ?? -1, block, end))) return false
	}

	return true
}

// The entries counted for blocks the flow lays out again. The keys of the blocks ahead are looked up when there are
// no more of them than entries and every one is its block's own (none an edit keeps under its source's), so a page
// costs what it lays out again rather than what was counted so far; otherwise every entry is scanned.
export function entriesAhead<T>(flow: AheadFlow, entries: ReadonlyMap<number, T>, per: number, test: AheadTest): [number, T][] {
	if (entries.size === 0) return []

	return lookupFits(flow, per, entries.size, test) ? lookupEntries(flow, entries, per, test) : scanEntries(entries, per, test)
}
