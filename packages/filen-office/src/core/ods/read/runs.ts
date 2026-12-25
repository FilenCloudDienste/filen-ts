import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../../sheet/protocol"
import type { XlsxRestyledRuns, XlsxStyleRuns, XlsxStyleSpan } from "../../xlsx/model/types"
import { crossInBand, shiftAxisSpan, type AxisShift } from "../../xlsx/refs/axis"

// Formats of empty cells kept as runs (XlsxStyleRuns): runs of rows, each with ascending runs of columns. A run of
// rows stands for every row of a repeated table:table-row and for consecutive rows whose runs are equal, so a
// styled block of a million rows costs one entry.
export class StyleRuns implements XlsxStyleRuns {
	readonly rowExtent: number
	readonly colExtent: number
	private readonly rowStarts: Uint32Array
	private readonly rowEnds: Uint32Array
	// rowStarts.length + 1 offsets into the column arrays.
	private readonly firstRun: Uint32Array
	private readonly colStarts: Uint32Array
	private readonly colEnds: Uint32Array
	private readonly styles: Uint32Array

	constructor(
		rowStarts: Uint32Array,
		rowEnds: Uint32Array,
		firstRun: Uint32Array,
		colStarts: Uint32Array,
		colEnds: Uint32Array,
		styles: Uint32Array,
		// Where known.
		colExtent?: number
	) {
		this.rowStarts = rowStarts
		this.rowEnds = rowEnds
		this.firstRun = firstRun
		this.colStarts = colStarts
		this.colEnds = colEnds
		this.styles = styles
		this.rowExtent = rowEnds.length === 0 ? 0 : (rowEnds[rowEnds.length - 1] ?? 0)

		let extent = colExtent ?? 0

		if (colExtent === undefined) for (let k = 0; k < colEnds.length; k++) extent = Math.max(extent, colEnds[k] ?? 0)

		this.colExtent = extent
	}

	get rowRuns(): number {
		return this.rowStarts.length
	}

	get cellRuns(): number {
		return this.colStarts.length
	}

	// The row run holding `row`, -1 for none.
	private rowRun(row: number): number {
		let low = 0
		let high = this.rowStarts.length - 1

		while (low <= high) {
			const mid = (low + high) >>> 1

			if ((this.rowStarts[mid] ?? 0) <= row) low = mid + 1
			else high = mid - 1
		}

		return high >= 0 && row < (this.rowEnds[high] ?? 0) ? high : -1
	}

	lastAlike(row: number): number {
		const run = this.rowRun(row)

		return run < 0 ? -1 : (this.rowEnds[run] ?? 0) - 1
	}

	styleAt(row: number, col: number): number {
		const run = this.rowRun(row)

		if (run < 0) return -1

		let low = this.firstRun[run] ?? 0
		let high = (this.firstRun[run + 1] ?? 0) - 1

		while (low <= high) {
			const mid = (low + high) >>> 1

			if ((this.colStarts[mid] ?? 0) <= col) low = mid + 1
			else high = mid - 1
		}

		return high >= (this.firstRun[run] ?? 0) && col < (this.colEnds[high] ?? 0) ? (this.styles[high] ?? 0) : -1
	}

	forEach(range: SheetRange, visit: (startRow: number, startCol: number, endRow: number, endCol: number, style: number) => void): void {
		let run = this.rowRun(range.startRow)

		if (run < 0) {
			// The first run starting inside the range.
			let low = 0
			let high = this.rowStarts.length - 1

			while (low <= high) {
				const mid = (low + high) >>> 1

				if ((this.rowStarts[mid] ?? 0) < range.startRow) low = mid + 1
				else high = mid - 1
			}

			run = low
		}

		for (; run < this.rowStarts.length && (this.rowStarts[run] ?? 0) <= range.endRow; run++) {
			const startRow = Math.max(range.startRow, this.rowStarts[run] ?? 0)
			const endRow = Math.min(range.endRow, (this.rowEnds[run] ?? 0) - 1)

			for (let k = this.firstRun[run] ?? 0; k < (this.firstRun[run + 1] ?? 0); k++) {
				const startCol = Math.max(range.startCol, this.colStarts[k] ?? 0)
				const endCol = Math.min(range.endCol, (this.colEnds[k] ?? 0) - 1)

				if (startCol <= endCol) visit(startRow, startCol, endRow, endCol, this.styles[k] ?? 0)
			}
		}
	}

	estimateBytes(): number {
		return 4 * (this.rowStarts.length * 3 + 1 + this.colStarts.length * 3)
	}

	// Each run as a rectangle [startRow, endRow), [startCol, endCol).
	private rectangles(): Rectangle[] {
		const out: Rectangle[] = []

		for (let run = 0; run < this.rowStarts.length; run++) {
			for (let k = this.firstRun[run] ?? 0; k < (this.firstRun[run + 1] ?? 0); k++)
				out.push({
					startRow: this.rowStarts[run] ?? 0,
					endRow: this.rowEnds[run] ?? 0,
					startCol: this.colStarts[k] ?? 0,
					endCol: this.colEnds[k] ?? 0,
					style: this.styles[k] ?? 0
				})
		}

		return out
	}

	shifted(shift: AxisShift): StyleRuns | undefined {
		const rows = shift.axis === "rows"
		const moved: Rectangle[] = []

		for (const rectangle of this.rectangles()) {
			// A band edit moves only the band's part of a run across it (refs/axis.ts).
			const parts = shift.band === undefined ? [rectangle] : splitAtBand(rectangle, shift)

			for (const part of parts) {
				const start = rows ? part.startRow : part.startCol
				const end = rows ? part.endRow : part.endCol

				if (!crossInBand(rows ? part.startCol : part.startRow, shift)) {
					moved.push(part)

					continue
				}

				const span = shiftAxisSpan(start, end - 1, shift)

				if (span === null) continue

				moved.push(rows ? { ...part, startRow: span[0], endRow: span[1] + 1 } : { ...part, startCol: span[0], endCol: span[1] + 1 })
			}
		}

		return fromRectangles(moved)
	}

	restyled(spans: readonly XlsxStyleSpan[], style: (xf: number, row: number, col: number) => number): XlsxRestyledRuns | null {
		const top = spans[0]
		const bottom = spans[spans.length - 1]

		if (top === undefined || bottom === undefined) return null

		const builder = new StyleRunsBuilder()
		const rows = new RowSpans()
		// The runs of rows the spans reach, with those beside them, which the changed ones may join.
		const runFrom = Math.max(0, this.firstPastRow(top.first) - 1)
		const runTo = Math.min(this.rowStarts.length, this.firstPastRow(bottom.last + 1) + 1)
		let next = 0

		for (let run = runFrom; run < runTo; run++) {
			const end = this.rowEnds[run] ?? 0
			const from = this.firstRun[run] ?? 0
			const to = this.firstRun[run + 1] ?? 0
			let row = this.rowStarts[run] ?? 0

			while (row < end) {
				while (next < spans.length && (spans[next]?.last ?? 0) < row) next++

				const span = spans[next]
				const inside = span !== undefined && span.first <= row
				const stop = span === undefined ? end : Math.min(end, inside ? span.last + 1 : span.first)
				let changed = false

				for (let k = from; k < to; k++) {
					const last = this.colEnds[k] ?? 0
					const xf = this.styles[k] ?? 0
					let col = this.colStarts[k] ?? 0

					if (inside) {
						for (let cut = firstPast(span.cuts, col); col < last; cut++) {
							const until = Math.min(last, span.cuts[cut] ?? last)
							const now = style(xf, row, col)

							changed ||= now !== xf
							builder.add(col, until, now)
							col = until
						}
					} else builder.add(col, last, xf)
				}

				builder.endRows(row, stop)
				if (changed) rows.add(row, stop)
				row = stop
			}
		}

		const runs = rows.spans.length === 0 ? undefined : builder.finish()

		return runs === undefined ? null : { runs: this.replaced(runFrom, runTo, runs), rows: rows.spans }
	}

	// The first run of rows ending past `row`.
	private firstPastRow(row: number): number {
		let low = 0
		let high = this.rowEnds.length

		while (low < high) {
			const mid = (low + high) >>> 1

			if ((this.rowEnds[mid] ?? 0) <= row) low = mid + 1
			else high = mid
		}

		return low
	}

	// These with the runs of rows [from, to) as `by`, which holds the same rows and columns.
	private replaced(from: number, to: number, by: StyleRuns): StyleRuns {
		if (from === 0 && to === this.rowStarts.length) return by

		const start = this.firstRun[from] ?? 0
		const end = this.firstRun[to] ?? 0
		const joined = (own: Uint32Array, first: number, middle: Uint32Array, last: number): Uint32Array => {
			const out = new Uint32Array(first + middle.length + own.length - last)

			out.set(own.subarray(0, first))
			out.set(middle, first)
			out.set(own.subarray(last), first + middle.length)

			return out
		}
		const firstRun = joined(this.firstRun, from, by.firstRun, to + 1)
		const grown = by.colStarts.length - (end - start)

		for (let k = from; k < from + by.firstRun.length; k++) firstRun[k] = (firstRun[k] ?? 0) + start
		if (grown !== 0) for (let k = from + by.firstRun.length; k < firstRun.length; k++) firstRun[k] = (firstRun[k] ?? 0) + grown

		return new StyleRuns(
			joined(this.rowStarts, from, by.rowStarts, to),
			joined(this.rowEnds, from, by.rowEnds, to),
			firstRun,
			joined(this.colStarts, start, by.colStarts, end),
			joined(this.colEnds, start, by.colEnds, end),
			joined(this.styles, start, by.styles, end),
			this.colExtent
		)
	}

	placed(range: SheetRange, cols: readonly number[], over: XlsxStyleRuns | undefined): XlsxRestyledRuns | null {
		const top: Rectangle[] = []
		const under: Rectangle[] = []

		this.forEach(range, (startRow, startCol, endRow, endCol, style) => {
			for (const col of cols) {
				const shift = col - range.startCol

				top.push({ startRow, startCol: startCol + shift, endRow: endRow + 1, endCol: endCol + shift + 1, style })
			}
		})

		if (top.length === 0) return null

		over?.forEach(
			{ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 },
			(startRow, startCol, endRow, endCol, style) => under.push({ startRow, startCol, endRow: endRow + 1, endCol: endCol + 1, style })
		)

		const rows = new RowSpans()
		const runs = fromRectangles(under, top, rows)

		return runs === undefined || rows.spans.length === 0 ? null : { runs, rows: rows.spans }
	}
}

// Rows [from, to) added ascending, as spans.
class RowSpans {
	readonly spans: { readonly first: number; last: number }[] = []

	add(from: number, to: number): void {
		const last = this.spans[this.spans.length - 1]

		if (last !== undefined && last.last + 1 === from) last.last = to - 1
		else this.spans.push({ first: from, last: to - 1 })
	}
}

// Where the first of the ascending `values` past `value` is.
function firstPast(values: readonly number[], value: number): number {
	let low = 0
	let high = values.length

	while (low < high) {
		const mid = (low + high) >>> 1

		if ((values[mid] ?? 0) <= value) low = mid + 1
		else high = mid
	}

	return low
}

interface Rectangle {
	readonly startRow: number
	readonly endRow: number
	readonly startCol: number
	readonly endCol: number
	readonly style: number
}

// The parts of a run inside and outside a band edit's band (columns for an edit of rows, rows for one of columns).
function splitAtBand(rectangle: Rectangle, shift: AxisShift): Rectangle[] {
	const band = shift.band

	if (band === undefined) return [rectangle]

	const rows = shift.axis === "rows"
	const low = rows ? rectangle.startCol : rectangle.startRow
	const high = rows ? rectangle.endCol : rectangle.endRow
	const cuts = [low, Math.max(low, Math.min(high, band.start)), Math.max(low, Math.min(high, band.end + 1)), high]
	const out: Rectangle[] = []

	for (let k = 0; k < 3; k++) {
		const from = cuts[k] ?? 0
		const to = cuts[k + 1] ?? 0

		if (to > from) out.push(rows ? { ...rectangle, startCol: from, endCol: to } : { ...rectangle, startRow: from, endRow: to })
	}

	return out
}

// The rectangles across the rows from one on, taken for rows ascending, by column.
class Crossing {
	private readonly byStart: readonly Rectangle[]
	private active: Rectangle[] = []
	private next = 0

	constructor(rectangles: readonly Rectangle[]) {
		this.byStart = [...rectangles].sort((a, b) => a.startRow - b.startRow)
	}

	at(row: number): readonly Rectangle[] {
		const { byStart } = this
		const before = this.active.length

		this.active = this.active.filter(rectangle => rectangle.endRow > row)

		let changed = this.active.length !== before

		while (this.next < byStart.length && (byStart[this.next]?.startRow ?? 0) <= row) {
			const rectangle = byStart[this.next++]

			if (rectangle !== undefined && rectangle.endRow > row) {
				this.active.push(rectangle)
				changed = true
			}
		}

		if (changed) this.active.sort((a, b) => a.startCol - b.startCol)

		return this.active
	}
}

// Rectangles that do not overlap, as runs: swept row boundary by row boundary. Those of `over`, which do not overlap
// either, hide what is under them; `changed` takes the rows where that shows.
function fromRectangles(
	rectangles: readonly Rectangle[],
	over: readonly Rectangle[] = [],
	changed: RowSpans | null = null
): StyleRuns | undefined {
	const edges = new Set<number>()

	for (const list of [rectangles, over]) for (const { startRow, endRow } of list) edges.add(startRow).add(endRow)

	const bounds = Uint32Array.from(edges).sort()
	const under = new Crossing(rectangles)
	const above = new Crossing(over)
	const builder = new StyleRunsBuilder()

	for (let k = 0; k + 1 < bounds.length; k++) {
		const from = bounds[k] ?? 0
		const to = bounds[k + 1] ?? 0
		const lower = under.at(from)
		const upper = above.at(from)
		let next = 0
		// The part of `lower` before `col` no `upper` one hides, then on from `past`.
		let at = 0
		const reach = (col: number, past: number): void => {
			for (; next < lower.length; next++) {
				const { startCol, endCol, style } = lower[next] as Rectangle

				if (startCol >= col) break
				if (Math.min(endCol, col) > Math.max(startCol, at)) builder.add(Math.max(startCol, at), Math.min(endCol, col), style)
				if (endCol > past) break
			}

			at = past
		}

		for (const { startCol, endCol, style } of upper) {
			reach(startCol, endCol)
			builder.add(startCol, endCol, style)
		}

		reach(SHEET_MAX_COLS, SHEET_MAX_COLS)
		if (changed !== null && !builder.holds(lower)) changed.add(from, to)
		builder.endRows(from, to)
	}

	return builder.finish()
}

// Collects runs row by row, ascending: a row run equal to the one before and adjacent to it extends it.
export class StyleRunsBuilder {
	private rowStarts: number[] = []
	private rowEnds: number[] = []
	private firstRun: number[] = [0]
	private colStarts: number[] = []
	private colEnds: number[] = []
	private styles: number[] = []
	// The row under way's column runs.
	private pendingStarts: number[] = []
	private pendingEnds: number[] = []
	private pendingStyles: number[] = []

	// A run of columns [start, end) of the row under way; ascending, not overlapping.
	add(start: number, end: number, style: number): void {
		const last = this.pendingEnds.length - 1

		if (last >= 0 && this.pendingEnds[last] === start && this.pendingStyles[last] === style) {
			this.pendingEnds[last] = end

			return
		}

		this.pendingStarts.push(start)
		this.pendingEnds.push(end)
		this.pendingStyles.push(style)
	}

	get pending(): boolean {
		return this.pendingStarts.length > 0
	}

	// Whether the runs added for the row under way are these: those beside each other of one format are one run in both.
	holds(runs: readonly { readonly startCol: number; readonly endCol: number; readonly style: number }[]): boolean {
		return (
			runs.length === this.pendingStarts.length &&
			runs.every(
				(run, k) =>
					run.startCol === this.pendingStarts[k] && run.endCol === this.pendingEnds[k] && run.style === this.pendingStyles[k]
			)
		)
	}

	// Ends the runs added since the last call: they hold for rows [startRow, endRow).
	endRows(startRow: number, endRow: number): void {
		const count = this.pendingStarts.length

		if (count === 0) return

		const previous = this.rowStarts.length - 1

		if (previous >= 0 && this.rowEnds[previous] === startRow && this.sameAsLast(count)) {
			this.rowEnds[previous] = endRow
		} else {
			this.rowStarts.push(startRow)
			this.rowEnds.push(endRow)

			for (let k = 0; k < count; k++) {
				this.colStarts.push(this.pendingStarts[k] ?? 0)
				this.colEnds.push(this.pendingEnds[k] ?? 0)
				this.styles.push(this.pendingStyles[k] ?? 0)
			}

			this.firstRun.push(this.colStarts.length)
		}

		if (this.pendingStarts.length > 0) {
			this.pendingStarts.length = 0
			this.pendingEnds.length = 0
			this.pendingStyles.length = 0
		}
	}

	private sameAsLast(count: number): boolean {
		const from = this.firstRun[this.firstRun.length - 2] ?? 0

		if (this.colStarts.length - from !== count) return false

		for (let k = 0; k < count; k++) {
			if (
				this.colStarts[from + k] !== this.pendingStarts[k] ||
				this.colEnds[from + k] !== this.pendingEnds[k] ||
				this.styles[from + k] !== this.pendingStyles[k]
			) {
				return false
			}
		}

		return true
	}

	finish(): StyleRuns | undefined {
		if (this.rowStarts.length === 0) return undefined

		return new StyleRuns(
			Uint32Array.from(this.rowStarts),
			Uint32Array.from(this.rowEnds),
			Uint32Array.from(this.firstRun),
			Uint32Array.from(this.colStarts),
			Uint32Array.from(this.colEnds),
			Uint32Array.from(this.styles)
		)
	}
}
