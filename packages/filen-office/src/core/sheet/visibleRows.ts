import type { SheetRange } from "./protocol"

// The rows a selection's edits pass over on a filtered sheet: Excel's clear, format and fill act on the visible cells
// of filtered data only ("Filter data in a range or table"), so each range is taken as the runs of its rows between
// the hidden ones.

// Hidden rows `first` to `last`: ascending, apart from each other.
export interface RowSpan {
	readonly first: number
	readonly last: number
}

// The first span ending at or after `row` (binary search).
export function spanFrom(hidden: readonly RowSpan[], row: number): number {
	let low = 0
	let high = hidden.length

	while (low < high) {
		const middle = (low + high) >>> 1

		if ((hidden[middle]?.last ?? 0) < row) low = middle + 1
		else high = middle
	}

	return low
}

export function rowHidden(hidden: readonly RowSpan[], row: number): boolean {
	return rowInSpans(hidden, row)
}

export function rowInSpans(spans: readonly RowSpan[], row: number): boolean {
	const span = spans[spanFrom(spans, row)]

	return span !== undefined && span.first <= row
}

// The rows in either of two lists of spans, as one.
export function joinedSpans(a: readonly RowSpan[], b: readonly RowSpan[]): readonly RowSpan[] {
	if (b.length === 0) return a

	// The common case, one edit's rows after another's.
	if ((a[a.length - 1]?.last ?? Infinity) + 1 < (b[0]?.first ?? 0)) return a.concat(b)

	const out: { readonly first: number; last: number }[] = []
	let i = 0
	let k = 0

	while (i < a.length || k < b.length) {
		const span = (k >= b.length || (a[i]?.first ?? Infinity) <= (b[k]?.first ?? 0) ? a[i++] : b[k++]) as RowSpan
		const previous = out[out.length - 1]

		if (previous !== undefined && span.first <= previous.last + 1) previous.last = Math.max(previous.last, span.last)
		else out.push({ first: span.first, last: span.last })
	}

	return out
}

// Each range as the runs of its rows no span hides, in order. Without spans, or crossing none, the ranges as given.
export function visibleRanges(ranges: readonly SheetRange[], hidden: readonly RowSpan[]): readonly SheetRange[] {
	if (hidden.length === 0) return ranges

	let out: SheetRange[] | null = null

	for (let r = 0; r < ranges.length; r++) {
		const range = ranges[r] as SheetRange
		let k = spanFrom(hidden, range.startRow)
		let span = hidden[k]

		if (span === undefined || span.first > range.endRow) {
			out?.push(range)

			continue
		}

		out ??= ranges.slice(0, r)

		let start = range.startRow

		for (; span !== undefined && span.first <= range.endRow; span = hidden[++k]) {
			if (span.first > start) out.push({ ...range, startRow: start, endRow: span.first - 1 })

			start = span.last + 1
		}

		if (start <= range.endRow) out.push({ ...range, startRow: start, endRow: range.endRow })
	}

	return out ?? ranges
}
