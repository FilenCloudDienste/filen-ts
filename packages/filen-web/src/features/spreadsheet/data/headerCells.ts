import type { SheetId, SheetRange } from "@filen/office/core/sheet"
import { entryText, type SheetGridModel } from "@filen/office/react/sheet"

// What the sort and data tools dialogs call a list's columns: the texts of its first row, by column (none for an
// empty cell), of at most this many columns.
export const NAMED_COLUMNS = 1024

// The names read whether or not the grid holds the row's tiles.
export async function headerNames(model: SheetGridModel, sheet: SheetId, range: SheetRange): Promise<Map<number, string>> {
	const endCol = Math.min(range.endCol, range.startCol + NAMED_COLUMNS - 1)
	const cell = await model.loadRange(sheet, { ...range, endRow: range.startRow, endCol })
	const names = new Map<number, string>()

	for (let col = range.startCol; col <= endCol; col++) {
		const found = cell(range.startRow, col)
		const text = found === null ? "" : entryText(found.tile, found.entry)

		if (text !== "") names.set(col, text)
	}

	return names
}
