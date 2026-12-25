import { CellError, EmptyValue, type SimpleRangeValue } from "hyperformula"
import { criteriaNumbers, type CriteriaGraph } from "../criteriaCache"
import { divError, naError, numError, rawNumber, type PluginScalar } from "./plugin"

// Statistics over plain numbers, as the Excel functions of the same names define them (support.microsoft.com), and
// the readings of ranges they share.

// The numbers of a range or array: text, logical values and empty cells left out; the first error raised.
export function rangeNumbers(rows: readonly (readonly PluginScalar[])[], out: number[]): CellError | null {
	for (const row of rows)
		for (const value of row) {
			if (value instanceof CellError) return value

			const number = rawNumber(value)

			if (number !== undefined) out.push(number)
		}

	return null
}

// The numbers of a reference in ascending order as its engine (its dependency graph) keeps them for the calls over it
// (criteriaCache.ts), or its first error; null where none are kept: a computed array, a small range, or the first call.
export function keptNumbers(graph: unknown, value: SimpleRangeValue): Float64Array | CellError | null {
	const range = value.range

	if (range === undefined) return null

	return criteriaNumbers(graph as CriteriaGraph, {
		sheet: range.sheet,
		top: range.start.row,
		left: range.start.col,
		height: value.height(),
		width: value.width()
	})
}

// The numbers of a range or array in ascending order, or its first error: those kept, else sorted for this call.
export function sortedNumbers(graph: unknown, value: SimpleRangeValue): Float64Array | CellError {
	const kept = keptNumbers(graph, value)

	if (kept !== null) return kept

	const numbers: number[] = []

	return rangeNumbers(value.data, numbers) ?? Float64Array.from(numbers).sort()
}

// How many of `sorted`, ascending, are below `value` (`orEqual`: or equal to it).
export function countBelow(sorted: Float64Array, value: number, orEqual: boolean): number {
	let low = 0
	let high = sorted.length

	while (low < high) {
		const mid = (low + high) >>> 1
		const number = sorted[mid] as number

		if (number < value || (orEqual && number === value)) low = mid + 1
		else high = mid
	}

	return low
}

// The value at `index` of a range or array read row by row.
export function at(value: SimpleRangeValue, index: number): PluginScalar {
	const width = value.width()

	return value.data[Math.floor(index / width)]?.[index % width] ?? EmptyValue
}

export interface LinearFit {
	readonly slope: number
	readonly xMean: number
	readonly yMean: number
}

// The least-squares line through the paired numbers of two arrays of one size, by position (row by row), centred on
// the means (taken as centre takes one, from the first pair); a pair is left out where either is not a number. Arrays of
// different sizes, or no pairs, are #N/A; the first error of a pair raised; no spread in x is #DIV/0!. Two passes,
// nothing copied.
export function linearFit(ys: SimpleRangeValue, xs: SimpleRangeValue): LinearFit | CellError {
	const size = ys.width() * ys.height()

	if (size !== xs.width() * xs.height()) return naError()

	let count = 0
	let yFirst = 0
	let xFirst = 0
	let ySum = 0
	let xSum = 0

	for (let index = 0; index < size; index++) {
		const y = at(ys, index)
		const x = at(xs, index)

		if (y instanceof CellError) return y
		if (x instanceof CellError) return x

		const yNumber = rawNumber(y)
		const xNumber = rawNumber(x)

		if (yNumber === undefined || xNumber === undefined) continue

		if (count === 0) {
			yFirst = yNumber
			xFirst = xNumber
		}

		count++
		ySum += yNumber - yFirst
		xSum += xNumber - xFirst
	}

	if (count === 0) return naError()

	const yMean = yFirst + ySum / count
	const xMean = xFirst + xSum / count
	let covariance = 0
	let variance = 0

	for (let index = 0; index < size; index++) {
		const yNumber = rawNumber(at(ys, index))
		const xNumber = rawNumber(at(xs, index))

		if (yNumber === undefined || xNumber === undefined) continue

		covariance += (xNumber - xMean) * (yNumber - yMean)
		variance += (xNumber - xMean) ** 2
	}

	if (variance === 0) return divError()

	return { slope: covariance / variance, xMean, yMean }
}

export function mean(numbers: readonly number[]): number {
	let total = 0

	for (const number of numbers) total += number

	return total / numbers.length
}

// The mean deviations are taken from: the first number plus the mean distance from it, so it is the number itself where
// all are one (ten times 0.1 summed and divided by ten is not 0.1).
export function centre(numbers: ArrayLike<number>): number {
	const first = numbers[0] ?? 0
	let total = 0

	for (let index = 1; index < numbers.length; index++) total += (numbers[index] as number) - first

	return first + total / numbers.length
}

// The sum of squared deviations from the mean, in two passes (exactly 0 for constant data).
function squares(numbers: readonly number[]): number {
	const average = centre(numbers)
	let total = 0

	for (const number of numbers) total += (number - average) ** 2

	return total
}

// VAR.S: n - 1 in the denominator.
export function sampleVariance(numbers: readonly number[]): number | CellError {
	return numbers.length < 2 ? divError() : squares(numbers) / (numbers.length - 1)
}

// VAR.P.
export function populationVariance(numbers: readonly number[]): number | CellError {
	return numbers.length === 0 ? divError() : squares(numbers) / numbers.length
}

// MODE.SNGL: the value that repeats most, the first of them in order on a tie; #N/A when none repeats.
export function mode(numbers: readonly number[]): number | CellError {
	const counts = new Map<number, number>()
	let best = 0
	let value = 0

	for (const number of numbers) {
		const count = (counts.get(number) ?? 0) + 1

		counts.set(number, count)

		if (count > best) {
			best = count
			value = number
		}
	}

	if (best < 2) return naError()

	// The first value in order among those that reach the highest count.
	for (const number of numbers) if (counts.get(number) === best) return number

	return value
}

// MODE.MULT: every value that repeats most, in the order each first appears.
export function modes(numbers: readonly number[]): number[] | CellError {
	const counts = new Map<number, number>()
	let best = 0

	for (const number of numbers) {
		const count = (counts.get(number) ?? 0) + 1

		counts.set(number, count)
		best = Math.max(best, count)
	}

	if (best < 2) return naError()

	const seen = new Set<number>()
	const out: number[] = []

	for (const number of numbers) {
		if (counts.get(number) !== best || seen.has(number)) continue

		seen.add(number)
		out.push(number)
	}

	return out
}

// LARGE (largest true) and SMALL over numbers sorted ascending: the k-th value, k from 1.
export function kth(sorted: readonly number[], k: number | CellError, largest: boolean): number | CellError {
	if (typeof k !== "number") return k

	const index = Math.ceil(k)

	return sorted[largest ? sorted.length - index : index - 1] ?? numError()
}

// PERCENTILE.INC over sorted numbers, k in [0, 1].
export function percentileInclusive(sorted: readonly number[], k: number): number {
	const position = k * (sorted.length - 1)
	const low = Math.floor(position)
	const lower = sorted[low] ?? 0
	const upper = sorted[Math.min(low + 1, sorted.length - 1)] ?? lower

	return lower + (position - low) * (upper - lower)
}

// PERCENTILE.EXC over sorted numbers, k in (0, 1): #NUM! when k falls outside 1/(n+1) .. n/(n+1).
export function percentileExclusive(sorted: readonly number[], k: number): number | CellError {
	const position = k * (sorted.length + 1)

	if (position < 1 || position > sorted.length) return numError()

	const low = Math.floor(position)
	const lower = sorted[low - 1] ?? 0
	const upper = sorted[Math.min(low, sorted.length - 1)] ?? lower

	return lower + (position - low) * (upper - lower)
}

// KURT: the sample excess kurtosis; at least four values and a deviation that is not 0.
export function kurtosis(numbers: readonly number[]): number | CellError {
	const n = numbers.length

	if (n < 4) return divError()

	const average = centre(numbers)
	let second = 0
	let fourth = 0

	for (const number of numbers) {
		const d = (number - average) ** 2

		second += d
		fourth += d * d
	}

	const variance = second / (n - 1)

	if (variance === 0) return divError()

	return ((n * (n + 1)) / ((n - 1) * (n - 2) * (n - 3))) * (fourth / variance ** 2) - (3 * (n - 1) ** 2) / ((n - 2) * (n - 3))
}
