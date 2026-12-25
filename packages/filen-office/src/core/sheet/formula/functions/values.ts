import { CellError, EmptyValue, SimpleRangeValue } from "hyperformula"
import { wildcardMatcher } from "../../find/match"
import { textOrder } from "../../sort/order"
import { rawNumber, type PluginScalar, type PluginValue } from "./plugin"

// Values as Excel's lookup and array functions read them.

// A value of a lookup: kept as given, with its class for comparing (Excel orders numbers before text before
// logical values; errors and empty cells match nothing).
export type Lookup = number | string | boolean

export function lookupValue(value: PluginScalar): Lookup | null {
	if (value === EmptyValue || value instanceof CellError) return null
	if (typeof value === "string" || typeof value === "boolean") return value

	return rawNumber(value) ?? null
}

// Whether two values can be compared at all: the same class.
export function sameClass(a: Lookup, b: Lookup): boolean {
	return typeof a === typeof b
}

// Whether a value equals `key`: the same class, text without regard to case.
export function lookupEquals(key: Lookup): (value: Lookup) => boolean {
	if (typeof key !== "string") return value => value === key

	const folded = key.toLowerCase()

	return value => typeof value === "string" && value.toLowerCase() === folded
}

// Orders values of key's class against it (negative before it, 0 equal, positive after it): text as a sort does, FALSE
// before TRUE.
function lookupOrder(key: Lookup): (value: Lookup) => number {
	if (typeof key === "string") {
		const order = textOrder(key)

		return value => order(String(value))
	}

	return value => (value < key ? -1 : value > key ? 1 : 0)
}

// The rows of a value: a range's or array's, or one row of one value.
export function rowsOf(value: PluginValue): PluginScalar[][] {
	return value instanceof SimpleRangeValue ? value.data : [[value]]
}

// The values of a one-row or one-column array in order, or null for a block.
export function vectorOf(rows: readonly (readonly PluginScalar[])[]): PluginScalar[] | null {
	if (rows.length === 1) return [...(rows[0] ?? [])]
	if (rows.every(row => row.length === 1)) return rows.map(row => row[0] ?? EmptyValue)

	return null
}

// Every value of an array, row by row.
export function flatten(rows: readonly (readonly PluginScalar[])[]): PluginScalar[] {
	const out: PluginScalar[] = []

	for (const row of rows) for (const value of row) out.push(value)

	return out
}

// A row or column read value by value: a range's cells straight from the engine's graph, so a search reads only the
// cells it compares and copies nothing (the range's `data` builds a row array per cell at each call).
export interface Vector {
	readonly length: number
	at(index: number): PluginScalar
	// One past the last value that is not blank, or more.
	filled(): number
}

export function arrayVector(values: readonly PluginScalar[]): Vector {
	return { length: values.length, at: index => values[index] ?? EmptyValue, filled: () => values.length }
}

// The last value at most `key` in an ascending vector (descending: at least it), by binary search over the values of the
// key's class alone, as Excel compares (numbers, text without regard to case, logical values each among their own; empty
// cells and errors left out: LOOKUP(2,1/(A1:A9="x"),B1:B9) finds the last match). Reads O(log n) cells of a vector of one
// class, the blank ones past its last value aside. -1 when none.
export function approximate(vector: Vector, key: Lookup, descending: boolean): number {
	const order = lookupOrder(key)
	const read = (index: number): Lookup | null => {
		const value = lookupValue(vector.at(index))

		return value !== null && sameClass(value, key) ? value : null
	}
	let low = 0
	let high = vector.length - 1
	let best = -1
	let exact = false
	// Asked for once a probe meets a blank or a value of another class.
	let filled = -1

	while (low <= high) {
		const mid = (low + high) >> 1
		let index = mid
		let value = read(index)

		if (value === null) {
			if (filled < 0) filled = vector.filled()

			const end = Math.min(high, filled - 1)

			// The first value of the key's class from mid on; none: what is left is below mid.
			while (value === null && index < end) value = read(++index)

			if (value === null) {
				high = mid - 1

				continue
			}
		}

		const side = order(value)

		if (side === 0) {
			// The last of equal values, as a sorted search ends there; once one is found only another equal one replaces
			// it.
			best = index
			exact = true
			low = index + 1
		} else if (descending ? side > 0 : side < 0) {
			if (!exact) best = index

			low = index + 1
		} else high = mid - 1
	}

	return best
}

// The value equal to `key` in a sorted vector, by binary search (the last of several), else with `mode` the next smaller
// (-1) or larger (1) one; -1 when none.
export function sortedIndex(vector: Vector, key: Lookup, descending: boolean, mode: -1 | 0 | 1): number {
	const found = approximate(vector, key, descending)
	const value = found < 0 ? null : lookupValue(vector.at(found))

	if (value !== null && lookupEquals(key)(value)) return found
	if (mode === 0) return -1
	// The search ends on the next smaller (ascending) or larger (descending) value; the other side is its neighbour, the
	// next value of key's class.
	if ((mode === -1) !== descending) return found

	let end = vector.length

	for (let index = found + 1; index < end; index++) {
		const next = lookupValue(vector.at(index))

		if (next !== null && sameClass(next, key)) return index
		if (index === found + 1) end = Math.min(end, vector.filled())
	}

	return -1
}

// The exact match, else the next smaller (-1) or larger (1) value of key's class; -1 when none.
// One pass: the first exact match in search order ends it.
export function nearestIndex(vector: Vector, key: Lookup, mode: -1 | 1, fromEnd: boolean): number {
	const order = lookupOrder(key)
	const count = vector.length
	let best = -1
	let bestOrder: ((value: Lookup) => number) | null = null

	for (let step = 0; step < count; step++) {
		const index = fromEnd ? count - 1 - step : step
		const value = lookupValue(vector.at(index))

		if (value === null || !sameClass(value, key)) continue

		const side = order(value)

		if (side === 0) return index
		if (mode === -1 ? side > 0 : side < 0) continue
		if (bestOrder === null || (mode === -1 ? bestOrder(value) > 0 : bestOrder(value) < 0)) {
			best = index
			bestOrder = lookupOrder(value)
		}
	}

	return best
}

// A wildcard pattern (* any run, ? one character, ~ escaping the next) as a test of a whole text, without regard to
// case. A linear walk (find/match.ts), never a backtracking regular expression.
export function wildcard(pattern: string): (text: string) => boolean {
	const matcher = wildcardMatcher(pattern, false)

	return text => matcher.test(text, true)
}
