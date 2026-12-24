import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "../../sheet/protocol"
import type { AxisShift } from "../refs/axis"

// Where the cells a held copy was made of are now, as rows and columns are inserted and deleted: the copy itself keeps
// the addresses its cells had, which its formulas are written from.

interface Cut {
	readonly edit: AxisShift
	readonly moment: number
}

function undoes(edit: AxisShift, other: AxisShift): boolean {
	return (
		edit.type !== other.type &&
		edit.at === other.at &&
		edit.count === other.count &&
		edit.band?.start === other.band?.start &&
		edit.band?.end === other.band?.end
	)
}

// The copied rows (or columns), which move together or are cut.
class SourceSpan {
	readonly copied: number
	start: number
	private readonly size: number
	// Whole columns (or rows) copied: they stay whole whatever is inserted or deleted in them.
	private readonly full: boolean
	// The edit that cut through the span and those of its axis since: undone in turn, the span is whole again.
	private readonly cuts: Cut[] = []

	constructor(start: number, end: number, limit: number) {
		this.copied = start
		this.start = start
		this.size = end - start + 1
		this.full = this.size >= limit
	}

	get end(): number {
		return this.start + this.size - 1
	}

	// How far the span moved since the copy, null while it is cut.
	get moved(): number | null {
		return this.cuts.length > 0 ? null : this.start - this.copied
	}

	meets(start: number, end: number): boolean {
		return start <= this.end && end >= this.start
	}

	// `moment`: the edit under way, 0 for an undo or redo. A user's own opposite edit brings back no deleted cells.
	shift(edit: AxisShift, across: SourceSpan, moment: number): void {
		const last = this.cuts.at(-1)

		if (last !== undefined) {
			if (undoes(edit, last.edit) && (moment === 0 || moment === last.moment)) this.cuts.pop()
			else this.cuts.push({ edit, moment })

			return
		}

		const { band } = edit

		if (edit.at > this.end || (band !== undefined && (band.start > across.end || band.end < across.start))) return

		const whole = band === undefined || (band.start <= across.start && band.end >= across.end)

		if (whole && this.full) return

		if (whole && edit.type === "insert" && edit.at <= this.start) this.start += edit.count
		else if (whole && edit.type === "delete" && edit.at + edit.count <= this.start) this.start -= edit.count
		else this.cuts.push({ edit, moment })
	}
}

export class ClipSource {
	private readonly rows: SourceSpan
	private readonly cols: SourceSpan
	// The columns themselves, whose widths cells inserted or deleted leave alone.
	private readonly widths: SourceSpan
	// The moves of cells since the copy that did not go back, and the one that took copied cells elsewhere (null for none).
	private readonly moves = new WeakSet()
	private taken: object | null = null

	constructor(range: SheetRange) {
		this.rows = new SourceSpan(range.startRow, range.endRow, SHEET_MAX_ROWS)
		this.cols = new SourceSpan(range.startCol, range.endCol, SHEET_MAX_COLS)
		this.widths = new SourceSpan(range.startCol, range.endCol, SHEET_MAX_COLS)
	}

	shift(edit: AxisShift, moment: number): void {
		if (edit.axis === "rows") this.rows.shift(edit, this.cols, moment)
		else {
			this.cols.shift(edit, this.rows, moment)

			if (edit.band === undefined) this.widths.shift(edit, this.rows, moment)
		}
	}

	// `move`, made or undone, took the cells of `range` elsewhere (null: another sheet's): the copied ones among them are
	// gone until it goes the other way, which puts back what was there.
	leave(range: SheetRange | null, move: object): void {
		if (this.moves.delete(move)) {
			if (this.taken === move) this.taken = null

			return
		}

		this.moves.add(move)

		if (range === null || this.cells() === null) return

		if (this.rows.meets(range.startRow, range.endRow) && this.cols.meets(range.startCol, range.endCol)) this.taken = move
	}

	// How far the copied cells moved since the copy; null when an edit cut through them or took some of them elsewhere.
	cells(): { readonly rows: number; readonly cols: number } | null {
		const rows = this.rows.moved
		const cols = this.cols.moved

		return this.taken !== null || rows === null || cols === null ? null : { rows, cols }
	}

	columns(): { readonly rows: number; readonly cols: number } | null {
		const cols = this.widths.moved

		return cols === null ? null : { rows: 0, cols }
	}
}
