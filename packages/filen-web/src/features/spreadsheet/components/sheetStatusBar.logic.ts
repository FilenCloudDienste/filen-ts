import {
	cellName,
	type SheetAbortSignal,
	type SheetCell,
	type SheetId,
	type SheetQueryRequest,
	type SheetRange,
	type SheetSelectionStats,
	type SheetSessionApi
} from "@filen/office/core/sheet"

// What Excel's status bar says of circular references ("Remove or allow a circular reference"): the first cell of the
// sheet shown that is on one ("B1"), "" when only other sheets have one, null when none has.
export function circularStatus(circular: readonly SheetCell[], sheet: SheetId): string | null {
	if (circular.length === 0) {
		return null
	}

	const own = circular.find(cell => cell.sheet === sheet)

	return own === undefined ? "" : cellName(own.row, own.col)
}

// What Excel's "Customize Status Bar" offers of the summary, in the order the bar shows them.
export const STATUS_ITEMS = ["average", "count", "numericCount", "min", "max", "sum"] as const

export type StatusItem = (typeof STATUS_ITEMS)[number]

// Excel's default: Average, Count and Sum.
export const DEFAULT_STATUS_ITEMS: readonly StatusItem[] = ["average", "count", "sum"]

// The status bar's summary (Excel's "View summary data on the status bar"): nothing for one cell or for fewer than
// two that hold something; of the items shown, Count and Numerical Count always, and the ones of numbers (Average,
// Minimum, Maximum, Sum) when the cells hold numbers and no error. In STATUS_ITEMS order.
export interface StatusEntry {
	readonly item: StatusItem
	readonly value: string | number
}

export function statusSummary(
	stats: SheetSelectionStats | null,
	shown: readonly StatusItem[] = DEFAULT_STATUS_ITEMS
): StatusEntry[] | null {
	if (stats === null || stats.count < 2) {
		return null
	}

	const numbers = stats.numericCount > 0 && !stats.error
	const entries: StatusEntry[] = []

	for (const item of STATUS_ITEMS) {
		if (!shown.includes(item)) {
			continue
		}

		if (item === "count" || item === "numericCount") {
			entries.push({ item, value: stats[item] })
		} else if (numbers) {
			entries.push({ item, value: stats[item] })
		}
	}

	return entries
}

// One cell selected (a merge's range included): the bar shows nothing, and nothing is asked.
export function singleCell(ranges: readonly SheetRange[]): boolean {
	if (ranges.length !== 1) {
		return false
	}

	const range = ranges[0]

	return range !== undefined && range.startRow === range.endRow && range.startCol === range.endCol
}

// The finished summary of a selection: a walk that stopped for another call queued behind it (a tile request, an edit)
// is asked again with where it stopped, landing after that call.
export async function selectionStats(
	session: Pick<SheetSessionApi, "query">,
	request: SheetQueryRequest<"selectionStats">,
	signal: SheetAbortSignal
): Promise<SheetSelectionStats> {
	let stats = await session.query("selectionStats", request, { signal })

	while (stats.resume !== undefined && !signal.aborted) {
		stats = await session.query("selectionStats", { ...request, resume: stats.resume }, { signal })
	}

	return stats
}

// Asks for the latest request only: while one answer is out, newer requests replace each other, and the last is
// asked once that answer is in (a selection dragged over a large sheet queues no walk per move). An answer is
// delivered only while it answers the latest request; the signal of one no longer wanted is aborted.
export class LatestQuery<Q, R> {
	private readonly run: (request: Q, signal: AbortSignal) => Promise<R>
	private readonly deliver: (result: R) => void
	private inFlight = false
	private pending: { readonly request: Q } | null = null
	private latest = 0
	private controller: AbortController | null = null

	constructor(run: (request: Q, signal: AbortSignal) => Promise<R>, deliver: (result: R) => void) {
		this.run = run
		this.deliver = deliver
	}

	request(request: Q): void {
		this.latest++

		if (this.inFlight) {
			this.controller?.abort()
			this.pending = { request }

			return
		}

		this.start(request)
	}

	// Drops any answer still out, and the request waiting behind it.
	cancel(): void {
		this.latest++
		this.controller?.abort()
		this.pending = null
	}

	private start(request: Q): void {
		const asked = this.latest
		const controller = new AbortController()

		this.inFlight = true
		this.controller = controller

		const settle = (): void => {
			this.inFlight = false
			this.controller = null

			const next = this.pending

			this.pending = null

			if (next !== null) {
				this.start(next.request)
			}
		}

		this.run(request, controller.signal).then(
			result => {
				if (asked === this.latest) {
					this.deliver(result)
				}

				settle()
			},
			() => {
				settle()
			}
		)
	}
}
