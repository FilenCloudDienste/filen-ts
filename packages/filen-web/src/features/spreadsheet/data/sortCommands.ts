import type { SheetCommand, SheetRange } from "@filen/office/core/sheet"
import { entryText, type SheetGridModel } from "@filen/office/react/sheet"
import { clearTarget, filterAt, guessHeader, headerCellKind, type SortTarget } from "@/features/spreadsheet/data/sortFilter.logic"
import { setSortFilterOpen } from "@/features/spreadsheet/data/sortFilterState"

// The sort and filter commands as the toolbar's menu, the grid's menu and the shortcuts give them, from the grid's
// selection: one cell sorts (or filters) the data around it, or the filter range it is in; a range sorts itself.

function send(model: SheetGridModel, command: SheetCommand): void {
	void model.intent()
	void model.command(command)
}

// Columns the header guess compares.
const GUESSED_COLUMNS = 256

// The cells a sort or a new filter takes: the selection when it is a range; for one cell, the filter it is in (its
// header kept) or the data region around it. Null for a selection of several ranges.
export async function sortRange(model: SheetGridModel): Promise<{ readonly range: SheetRange; readonly filtered: boolean } | null> {
	const { sheet, selection, layout } = model.getSnapshot()

	const range = selection.ranges.length === 1 ? selection.ranges[0] : undefined

	if (range === undefined) return null
	if (range.startRow !== range.endRow || range.startCol !== range.endCol) return { range, filtered: false }

	const { row, col } = selection.active
	const filter = filterAt(layout, row, col)

	if (filter !== null) return { range: filter.range, filtered: true }

	return { range: await model.session.query("dataRegion", { sheet, row, col }), filtered: false }
}

// Those cells and whether their first row is a header, guessed from the first two rows wherever the grid is scrolled
// to. Rejects when they cannot be read: guessing without them would sort the header into the data.
export async function sortTarget(model: SheetGridModel): Promise<SortTarget | null> {
	const { sheet } = model.getSnapshot()
	const found = await sortRange(model)

	if (found === null) return null

	const { range, filtered } = found

	if (filtered) return { range, header: true, filtered }
	if (range.endRow <= range.startRow) return { range, header: false, filtered }

	const cell = await model.loadRange(sheet, {
		...range,
		endRow: range.startRow + 1,
		endCol: Math.min(range.endCol, range.startCol + GUESSED_COLUMNS - 1)
	})
	const header = guessHeader(range, (r, c) => {
		const entry = cell(r, c)

		if (entry === null) return { kind: "empty", style: 0 }

		return {
			kind: headerCellKind(entry.tile.flags[entry.entry] ?? 0, entryText(entry.tile, entry.entry)),
			style: entry.tile.styles[entry.entry] ?? 0
		}
	})

	return { range, header, filtered }
}

// Sort A to Z (Z to A) by the active cell's column. False when the selection is several ranges. Nothing is sorted when
// the cells it needs cannot be read (the grid shows why the sheet does not answer).
export async function quickSort(model: SheetGridModel, descending: boolean): Promise<boolean> {
	// As they are now: the user may move on while the target is read.
	const { sheet, selection } = model.getSnapshot()
	let target: SortTarget | null

	try {
		target = await sortTarget(model)
	} catch {
		return true
	}

	if (target === null) return false

	send(model, {
		type: "sort.apply",
		sheet,
		range: target.range,
		orientation: "rows",
		header: target.header,
		caseSensitive: false,
		keys: [{ index: Math.min(Math.max(selection.active.col, target.range.startCol), target.range.endCol), descending }],
		...(target.filtered && { filtered: true })
	})

	return true
}

// Opens the custom sort dialog over the target. False when the selection is several ranges. It opens on the sheet it
// was asked for only (the dialog sorts the sheet shown), and not when the cells it needs cannot be read.
export async function openCustomSort(model: SheetGridModel): Promise<boolean> {
	const { sheet, selection } = model.getSnapshot()
	let target: SortTarget | null

	try {
		target = await sortTarget(model)
	} catch {
		return true
	}

	if (target === null) return false
	if (model.getSnapshot().sheet !== sheet) return true

	setSortFilterOpen(model, {
		type: "sort",
		range: target.range,
		header: target.header,
		key: Math.min(Math.max(selection.active.col, target.range.startCol), target.range.endCol),
		...(target.filtered && { filtered: true })
	})

	return true
}

// Ctrl+Shift+L: the sheet's filter off, a table's buttons on or off, or a filter on the selection (one cell: its data
// region).
export async function toggleFilter(model: SheetGridModel): Promise<boolean> {
	const { sheet, selection, layout } = model.getSnapshot()
	const own = layout?.extensions?.filters?.ranges.find(range => range.table === null)

	if (own !== undefined) {
		send(model, { type: "filter.toggle", sheet, range: own.range, active: selection.active })

		return true
	}

	const target = await sortRange(model)

	if (target === null) return false

	send(model, { type: "filter.toggle", sheet, range: target.range, active: selection.active })

	return true
}

function filterCell(model: SheetGridModel): { row: number; col: number } | null {
	const { selection, layout } = model.getSnapshot()

	return clearTarget(layout, selection.active.row, selection.active.col)
}

export function clearFilters(model: SheetGridModel): void {
	const cell = filterCell(model)

	if (cell !== null) send(model, { type: "filter.clear", sheet: model.getSnapshot().sheet, ...cell })
}

export function reapplyFilters(model: SheetGridModel): void {
	const cell = filterCell(model)

	if (cell !== null) send(model, { type: "filter.reapply", sheet: model.getSnapshot().sheet, ...cell })
}
