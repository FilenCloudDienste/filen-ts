import { shiftSpan, type RefArea } from "../../sheet/refs/formulaRefs"
import { axisLimit, type AxisShift } from "./axis"

// What a structure edit does to the area of a reference.

// Whether an edit moves the area: it names the shifted axis and, for cells shifted in a band, lies across the band
// alone (whole rows and whole columns stay).
export function movesArea(area: RefArea, shift: AxisShift): boolean {
	const rows = shift.axis === "rows"
	const band = shift.band

	if (band === undefined) return area.kind !== (rows ? "cols" : "rows")
	if (area.kind !== "cell") return false

	const crossLow = rows ? Math.min(area.startCol, area.endCol) : Math.min(area.startRow, area.endRow)
	const crossHigh = rows ? Math.max(area.startCol, area.endCol) : Math.max(area.startRow, area.endRow)

	return crossLow >= band.start && crossHigh <= band.end
}

// An area an edit moves (movesArea) after it: the same object when nothing changed, null when it was deleted.
export function movedSpan(area: RefArea, shift: AxisShift): RefArea | null {
	const rows = shift.axis === "rows"
	const start = rows ? area.startRow : area.startCol
	const end = rows ? area.endRow : area.endCol
	const moved = shiftSpan(Math.min(start, end), Math.max(start, end), shift, axisLimit(shift.axis), area.range)

	if (moved === null) return null

	const [nextStart, nextEnd] = start <= end ? moved : [moved[1], moved[0]]

	if (nextStart === start && nextEnd === end) return area

	return rows ? { ...area, startRow: nextStart, endRow: nextEnd } : { ...area, startCol: nextStart, endCol: nextEnd }
}

// From one index of an axis to another the shorter way, across the sheet or round its edge.
export function distance(from: number, to: number, limit: number): number {
	const ahead = (to - from + limit) % limit

	return ahead > limit / 2 ? ahead - limit : ahead
}

// A relative span read from `from`, to be read from `by` further on: one across the whole sheet (its ends cross read
// round the edge: rows 1 to 1048576) is cut where its far end would pass the edge and leave a few cells of it.
export function spanWithin(start: number, end: number, from: number, by: number, limit: number): readonly [number, number] {
	if (start <= end && distance(from, start, limit) > distance(from, end, limit)) {
		if (start + by < 0 && end + by >= 0) return [-by, end]
		if (start + by < limit && end + by >= limit) return [start, limit - 1 - by]
	}

	return [start, end]
}
