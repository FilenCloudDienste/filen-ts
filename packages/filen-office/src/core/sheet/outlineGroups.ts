// Row and column groups (outline levels, ECMA-376 Part 1 §18.3.1.73 row outlineLevel, §18.3.1.13 col outlineLevel):
// a group of level L is a maximal run of indices whose level is L or more. Indices are described by entries,
// ascending and apart, each a run of alike indices; an index no entry covers is level 0.

export const OUTLINE_MAX_LEVEL = 7

export interface OutlineGroup {
	readonly level: number
	readonly start: number
	readonly end: number
}

export interface OutlineEntries {
	readonly length: number
	first(k: number): number
	// Inclusive.
	last(k: number): number
	level(k: number): number
}

// The groups by level: [k] holds those of level k + 1, ascending. One pass over the entries.
export function outlineGroups(entries: OutlineEntries): OutlineGroup[][] {
	const byLevel: OutlineGroup[][] = Array.from({ length: OUTLINE_MAX_LEVEL }, () => [])
	const open = new Array<number>(OUTLINE_MAX_LEVEL + 1).fill(-1)
	let previous = -2
	const close = (from: number, end: number): void => {
		for (let level = from; level <= OUTLINE_MAX_LEVEL; level++) {
			const start = open[level] ?? -1

			if (start < 0) continue

			byLevel[level - 1]?.push({ level, start, end })
			open[level] = -1
		}
	}

	for (let k = 0; k < entries.length; k++) {
		const first = entries.first(k)
		const level = Math.min(OUTLINE_MAX_LEVEL, entries.level(k))

		// A gap between entries is level 0: every group ends before it.
		if (first !== previous + 1) close(1, previous)

		close(level + 1, first - 1)

		for (let at = 1; at <= level; at++) if ((open[at] ?? -1) < 0) open[at] = first

		previous = entries.last(k)
	}

	close(1, previous)

	return byLevel
}

// The highest level any index has (0: no groups).
export function outlineDepth(byLevel: readonly (readonly OutlineGroup[])[]): number {
	for (let level = byLevel.length; level > 0; level--) if ((byLevel[level - 1]?.length ?? 0) > 0) return level

	return 0
}

// Where a group's summary row (column) is: after it, or before it when the sheet puts summaries above (left).
export function summaryOf(group: OutlineGroup, after: boolean): number {
	return after ? group.end + 1 : group.start - 1
}

// The groups of one level from the first that ends at or after `from` (binary search over the ascending ends).
export function groupsFrom(groups: readonly OutlineGroup[], from: number): number {
	let low = 0
	let high = groups.length

	while (low < high) {
		const middle = (low + high) >>> 1

		if ((groups[middle]?.end ?? 0) < from) low = middle + 1
		else high = middle
	}

	return low
}
