// The status bar's summary of a selection (Excel's "View summary data on the status bar"): Count of its cells that
// hold something, Numerical Count, and the Sum, Average, Minimum and Maximum of its numbers, each cell of each range
// once (overlapping ranges count twice, as Excel's do). Hidden rows and columns are left out, as Excel's status bar
// leaves them. One walk over the cells a sheet holds, never over the empty ones a range covers. It stops for a call
// queued behind it, its caller asking again with where it stopped.

import { sliceClock, type SliceClock } from "../../slicing"
import type { SheetId, SheetQueryRequest, SheetRange } from "../protocol"
import type { SheetReadContext } from "../registry"

declare module "../protocol" {
	interface SheetQueryMap {
		selectionStats: {
			request: { readonly sheet: SheetId; readonly ranges: readonly SheetRange[]; readonly resume?: SelectionStatsResume }
			result: SheetSelectionStats
		}
	}
}

export interface SheetSelectionStats {
	// Cells that hold something (COUNTA).
	readonly count: number
	// Cells that hold a number (a date and a formula's numeric result are numbers).
	readonly numericCount: number
	// Sum, Average, Minimum and Maximum as the first number's cell format shows them; "" without numbers or with an
	// error.
	readonly sum: string
	readonly average: string
	readonly min: string
	readonly max: string
	// A cell shows an error: Excel shows no Sum or Average then.
	readonly error: boolean
	// The session's version the answer reflects.
	readonly version: number
	// The walk stopped, for a call queued behind it or aborted, the rest being what it had read by then: ask the same
	// ranges again with it. Absent from a finished answer.
	readonly resume?: SelectionStatsResume
}

// Where a stopped walk goes on: the sheet and session version it was read at (it starts over at another), the range it
// was in, the first row there not read yet, and the tally before it (`format`: null without a number).
export interface SelectionStatsResume {
	readonly sheet: SheetId
	readonly version: number
	readonly range: number
	readonly row: number
	readonly count: number
	readonly numericCount: number
	readonly sum: number
	readonly min: number
	readonly max: number
	readonly error: boolean
	readonly format: number | true | null
}

// Cells and rows read between two looks at the clock.
const CLOCK_CELLS = 4_096

// One walk's part: folds cells into a summary, on from where an earlier part stopped. `F`: what shows a number as the
// first number's cell shows it.
export class SelectionStatsWalk<F extends number | true> {
	private count = 0
	private numericCount = 0
	private sum = 0
	private min = Infinity
	private max = -Infinity
	private error = false
	private format: F | null = null
	private readonly context: SheetReadContext<unknown>
	private readonly request: SheetQueryRequest<"selectionStats">
	private readonly from: SelectionStatsResume | undefined
	private readonly clock: SliceClock | undefined
	private unlooked = 0
	private stopped: { readonly range: number; readonly row: number } | null = null

	constructor(context: SheetReadContext<unknown>, request: SheetQueryRequest<"selectionStats">) {
		const resume = request.resume
		const slicing = context.slicing ?? context.yielding?.slicing

		this.context = context
		this.request = request
		this.from = resume !== undefined && resume.sheet === request.sheet && resume.version === context.version ? resume : undefined
		// Started with the part: each reads a whole slice before it can stop.
		this.clock = slicing === undefined ? undefined : sliceClock(slicing)

		if (this.from !== undefined) {
			this.count = this.from.count
			this.numericCount = this.from.numericCount
			this.sum = this.from.sum
			this.min = this.from.min
			this.max = this.from.max
			this.error = this.from.error
			this.format = this.from.format as F | null
		}
	}

	// The first range to read, and the first row to read of a range.
	get firstRange(): number {
		return this.from?.range ?? 0
	}

	firstRow(index: number, range: SheetRange): number {
		return this.from !== undefined && index === this.from.range ? this.from.row : range.startRow
	}

	text(): void {
		this.count++
	}

	number(value: number, format: F): void {
		this.count++
		this.numericCount++
		this.sum += value

		if (value < this.min) this.min = value
		if (value > this.max) this.max = value

		if (this.format === null) this.format = format
	}

	fail(): void {
		this.count++
		this.error = true
	}

	// After a row of `cells` cells: whether the slice is up (then `stops`; looked at first, no promise per row).
	due(cells: number): boolean {
		this.unlooked += cells + 1

		if (this.unlooked < CLOCK_CELLS) return false

		this.unlooked = 0

		return this.clock?.due === true
	}

	// Gives a turn, then whether to stop, the walk to go on from `row` of the range: aborted, or another call waits
	// behind this one.
	async stops(range: number, row: number): Promise<boolean> {
		await this.clock?.pause()

		if (this.context.signal?.aborted !== true && this.context.yielding?.waiting() !== true) return false

		this.stopped = { range, row }

		return true
	}

	result(show: (format: F | null, value: number) => string): SheetSelectionStats {
		const { count, numericCount, sum, min, max, error, format } = this
		const version = this.context.version
		const shown = numericCount > 0 && !error

		return {
			count,
			numericCount,
			sum: shown ? show(format, sum) : "",
			average: shown ? show(format, sum / numericCount) : "",
			min: shown ? show(format, min) : "",
			max: shown ? show(format, max) : "",
			error,
			version,
			...(this.stopped !== null && {
				resume: { sheet: this.request.sheet, version, ...this.stopped, count, numericCount, sum, min, max, error, format }
			})
		}
	}
}
