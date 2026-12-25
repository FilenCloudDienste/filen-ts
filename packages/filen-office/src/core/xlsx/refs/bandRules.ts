import type { SheetRange } from "../../sheet/protocol"
import { pointsInto, relativeAxis, relativeEnds, rewriteFormula, type FormulaRef, type RefArea } from "../../sheet/refs/formulaRefs"
import { distance, movedSpan, movesArea, spanWithin } from "./areas"
import { axisLimit, inBand, shiftCell, type Axis, type AxisShift } from "./axis"

// The formulas of a conditional format or validation after cells were shifted in a band. A formula is written once, for
// the top-left of the rule's ranges, and through a relative reference each cell of the rule reads cells of its own: the
// edit may move some of the rule's cells, or of the cells they read, and leave the others. Each reference is written as
// is right for most of the cells the rule keeps, a tie as for the first of them (by row, then column), and as #REF! only
// where most read deleted cells.

interface Cell {
	readonly row: number
	readonly col: number
}

export interface BandRule {
	readonly shift: AxisShift
	// Whether the rule is on the edited sheet, so its own cells move too.
	readonly moves: boolean
	// The rule's ranges before the edit, cut into the parts it moves or leaves as a whole (listPieces).
	readonly pieces: readonly SheetRange[]
	// Its top-left cell before and after the edit.
	readonly from: Cell
	readonly to: Cell
}

// How many cells of the rule need a reference written so, and the first of them.
interface Tally {
	readonly area: RefArea
	readonly first: Cell
	cells: number
}

// A reference along one axis: its ends, the relative ones as distances from the cell the formula is written for.
interface Along {
	readonly axis: Axis
	readonly limit: number
	readonly start: number
	readonly end: number
	readonly startAbs: boolean
	readonly endAbs: boolean
	// The rule's top-left before and after the edit.
	readonly from: number
	readonly to: number
	// Ends that cross read round the edge: a range across the whole sheet.
	readonly whole: boolean
}

function alongOf(area: RefArea, axis: Axis, rule: BandRule): Along {
	const rows = axis === "rows"
	const limit = axisLimit(axis)
	const start = rows ? area.startRow : area.startCol
	const end = rows ? area.endRow : area.endCol
	const from = rows ? rule.from.row : rule.from.col

	return {
		axis,
		limit,
		start,
		end,
		startAbs: rows ? area.startRowAbs : area.startColAbs,
		endAbs: rows ? area.endRowAbs : area.endColAbs,
		from,
		to: rows ? rule.to.row : rule.to.col,
		whole: area.range && relativeEnds(area, axis) && start <= end && distance(from, start, limit) > distance(from, end, limit)
	}
}

function wrap(index: number, limit: number): number {
	return ((index % limit) + limit) % limit
}

// Where the ends are read from the cell at `at`: past the sheet's edge for one read round it.
function readFrom(along: Along, at: number): readonly [number, number] {
	const read = (index: number, absolute: boolean): number => (absolute ? index : at + distance(along.from, index, along.limit))

	return [read(along.start, along.startAbs), read(along.end, along.endAbs)]
}

// The ends written for the rule's new top-left, so that a cell the edit moved by `cell` reads them moved by `ends`.
function written(along: Along, relative: boolean, cell: number, ends: readonly [number, number]): readonly [number, number] {
	const by = along.to - along.from - cell
	const [start, end] = relative ? spanWithin(along.start, along.end, along.from, by, along.limit) : [along.start, along.end]
	const at = (index: number, absolute: boolean, moved: number): number =>
		absolute ? index + moved : wrap(index + by + moved, along.limit)

	return [at(start, along.startAbs, ends[0]), at(end, along.endAbs, ends[1])]
}

// The indexes from `start` to `end` as runs, cut before each of `cuts` between them.
function runs(start: number, end: number, cuts: readonly number[]): (readonly [number, number])[] {
	const starts = [start, ...new Set(cuts.filter(cut => cut > start && cut <= end))].sort((a, b) => a - b)

	return starts.map((at, k) => [at, (starts[k + 1] ?? end + 1) - 1])
}

// A reference of the rule's formula after the edit: undefined when it stays, null for #REF!.
function ruleReference(area: RefArea, into: boolean, rule: BandRule): RefArea | null | undefined {
	const { shift } = rule
	const rows = shift.axis === "rows"
	const across: Axis = rows ? "cols" : "rows"
	const main = alongOf(area, shift.axis, rule)
	const cross = alongOf(area, across, rule)
	const named = { main: area.kind !== across, cross: area.kind !== shift.axis }
	const relative = { main: area.range && relativeEnds(area, shift.axis), cross: area.range && relativeEnds(area, across) }
	const band = shift.band ?? { start: 0, end: cross.limit - 1 }
	const cellAt = (at: number, side: number): Cell => (rows ? { row: at, col: side } : { row: side, col: at })
	const areaAt = (ends: readonly [number, number], sides: readonly [number, number]): RefArea =>
		rows
			? { ...area, startRow: ends[0], endRow: ends[1], startCol: sides[0], endCol: sides[1] }
			: { ...area, startCol: ends[0], endCol: ends[1], startRow: sides[0], endRow: sides[1] }

	// The reference as a rule's cell needs it that was at `at`, `side` and the edit moved by `by`; null when what it reads
	// was deleted.
	const needed = (at: number, side: number, by: number): RefArea | null => {
		let moved: readonly [number, number] = [0, 0]
		const read = readFrom(main, at)
		const inside = read.every(index => index >= 0 && index < main.limit)

		// A reference round the sheet's edge keeps its distance from the cell.
		if (!inside && relativeEnds(area, shift.axis) && !main.whole) moved = [by, by]
		else if (into && !main.whole && !cross.whole) {
			const ends: readonly [number, number] = [wrap(read[0], main.limit), wrap(read[1], main.limit)]
			const [first, last] = readFrom(cross, side)
			const reads = areaAt(ends, [wrap(first, cross.limit), wrap(last, cross.limit)])

			if (movesArea(reads, shift)) {
				const next = movedSpan(reads, shift)

				if (next === null) return null

				moved = rows ? [next.startRow - ends[0], next.endRow - ends[1]] : [next.startCol - ends[0], next.endCol - ends[1]]
			}
		}

		return areaAt(
			named.main ? written(main, relative.main, by, moved) : [main.start, main.end],
			named.cross ? written(cross, relative.cross, 0, [0, 0]) : [cross.start, cross.end]
		)
	}
	const outcome = (next: RefArea | null): RefArea | null | undefined =>
		next !== null &&
		next.startRow === area.startRow &&
		next.endRow === area.endRow &&
		next.startCol === area.startCol &&
		next.endCol === area.endCol
			? undefined
			: next

	// Every cell reads the same ones.
	if (!relativeAxis(area, "rows") && !relativeAxis(area, "cols")) return outcome(needed(main.to, cross.to, 0))

	// Where along the sheet a cell or an end it reads starts to move otherwise, for a cell and each relative end.
	const cutsOf = (along: Along, edges: readonly number[]): number[] => [
		...edges,
		...(along.startAbs ? [] : edges.map(edge => edge - distance(along.from, along.start, along.limit))),
		...(along.endAbs ? [] : edges.map(edge => edge - distance(along.from, along.end, along.limit)))
	]
	const mainCuts = cutsOf(main, [0, shift.at, shift.at + shift.count, main.limit - shift.count, main.limit])
	const crossCuts = cutsOf(cross, [0, band.start, band.end + 1, cross.limit])
	const tallies = new Map<string, Tally>()
	let lost = 0
	let total = 0

	for (const piece of rule.pieces) {
		const [start, end, low, high] = rows
			? [piece.startRow, piece.endRow, piece.startCol, piece.endCol]
			: [piece.startCol, piece.endCol, piece.startRow, piece.endRow]
		// A part reaching outside the band stays where it is: cells the edit moves off it leave the rule.
		const stays = !inBand(piece, shift)
		const leaves = shift.type === "insert" ? end + 1 - shift.count : start + shift.count

		for (const [side, lastSide] of runs(low, high, crossCuts)) {
			for (const [at, last] of runs(start, end, stays ? [...mainCuts, leaves] : mainCuts)) {
				const was = cellAt(at, side)
				const now = rule.moves ? shiftCell(was.row, was.col, shift) : was

				if (now === null) continue

				const place = rows ? now.row : now.col

				if (stays && (place < start || place > end)) continue

				const by = place - at
				const next = needed(at, side, by)
				const key = keyOf(next)
				// Within a run only a range the edit cuts into changes from cell to cell: then each needs it otherwise.
				const alike = at === last || keyOf(needed(last, side, by)) === key
				const cells = (alike ? last - at + 1 : 1) * (lastSide - side + 1)

				total += (last - at + 1) * (lastSide - side + 1)

				if (next === null) {
					lost += cells

					continue
				}

				const tally = tallies.get(key)

				if (tally === undefined) tallies.set(key, { area: next, first: now, cells })
				else {
					tally.cells += cells

					if (before(now, tally.first)) tallies.set(key, { ...tally, first: now })
				}
			}
		}
	}

	if (total === 0) return outcome(needed(main.to, cross.to, 0))
	if (lost * 2 > total) return null

	let most: Tally | null = null

	for (const tally of tallies.values())
		if (most === null || tally.cells > most.cells || (tally.cells === most.cells && before(tally.first, most.first))) most = tally

	return most === null ? null : outcome(most.area)
}

function before(a: Cell, b: Cell): boolean {
	return a.row < b.row || (a.row === b.row && a.col < b.col)
}

function keyOf(area: RefArea | null): string {
	return area === null ? "" : `${String(area.startRow)},${String(area.startCol)},${String(area.endRow)},${String(area.endCol)}`
}

// A rule's formula after the edit, written for its new top-left. `own`: whether the rule is on the edited sheet,
// `target`.
export function bandRule(text: string, own: boolean, target: string, rule: BandRule): string {
	return rewriteFormula(text, (ref: FormulaRef) => {
		if (ref.area === null) return undefined

		const next = ruleReference(ref.area, pointsInto(ref, own, target), rule)

		return next === undefined || next === null ? next : { ...ref, area: next }
	})
}
