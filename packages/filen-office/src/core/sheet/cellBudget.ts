// How many cells a file opens with on a platform, shared by the workbook readers and the text path, which must not
// reach the workbook reader.

// The most cells any platform opens: a sheet's own strings are at most one per cell, and a JS Map refuses past
// 2^24 entries.
export const MAX_WORKBOOK_CELLS = 16_000_000
// The fewest: what every platform opened before budgets followed memory.
export const MIN_WORKBOOK_CELLS = 5_000_000
// Where the platform's memory is not known (no navigator.deviceMemory): a million rows of eight columns.
export const DEFAULT_WORKBOOK_CELLS = 8_000_000

// Cells per GiB of device memory: the store takes about 32 B a value cell, a formula cell several times that, and
// the sheet part is held inflated while it is parsed.
const CELLS_PER_GIB = 2_000_000

// The cells a platform with `memoryGiB` of device memory opens (undefined: not known).
export function workbookCellBudget(memoryGiB: number | undefined): number {
	if (memoryGiB === undefined || !Number.isFinite(memoryGiB) || memoryGiB <= 0) return DEFAULT_WORKBOOK_CELLS

	return Math.min(MAX_WORKBOOK_CELLS, Math.max(MIN_WORKBOOK_CELLS, Math.round(memoryGiB * CELLS_PER_GIB)))
}
