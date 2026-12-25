import { AxisFlag, type SheetLayout } from "../../core/sheet/protocol"
import { axisEntry } from "./axis"

// Whether a cell that has no entry in its (held) tile is locked, on a protected sheet: by the row's format when the
// row has one, else its column's, else the default one.
export function blankLocked(layout: Pick<SheetLayout, "rows" | "cols" | "protection">, row: number, col: number): boolean {
	if (layout.protection === null) return false

	for (const entry of [axisEntry(layout.rows, row), axisEntry(layout.cols, col)])
		if (entry !== null && (entry.flags & AxisFlag.STYLED) !== 0) return (entry.flags & AxisFlag.UNLOCKED) === 0

	return layout.protection.defaultUnlocked !== true
}
