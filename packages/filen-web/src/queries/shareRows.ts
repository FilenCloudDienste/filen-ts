import { replaceEqualDeep } from "@tanstack/react-query"

// Structural sharing for a list of rows, matched by key. The default (replaceEqualDeep on the arrays) matches them by
// index: one row added or removed compares every later row with its neighbour and copies it, which costs far more than
// the write and drops whatever is cached or rendered per row. The previous list itself when nothing changed.
export function shareRows<T extends object>(prev: readonly T[], next: readonly T[], keyOf: (row: T) => string): readonly T[] {
	const out: T[] = []
	let positions: Map<string, number> | undefined
	let unchanged = prev.length === next.length
	// Where the next row sits in `prev` if the two still line up.
	let position = 0

	for (const row of next) {
		let index = position

		if (prev[index] !== row) {
			// Rows that only left need no lookup by key.
			index = positions === undefined ? prev.indexOf(row, position) : -1

			if (index === -1) {
				positions ??= new Map(prev.map((known, at) => [keyOf(known), at]))
				index = positions.get(keyOf(row)) ?? -1
			}
		}

		const known = prev[index]
		const shared = known === undefined ? row : replaceEqualDeep(known, row)

		unchanged &&= index === out.length && shared === known
		out.push(shared)

		if (known !== undefined) {
			position = index + 1
		}
	}

	return unchanged ? prev : out
}
