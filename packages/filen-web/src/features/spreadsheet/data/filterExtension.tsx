import { useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { ArrowDownAZIcon, ArrowDownZAIcon, FilterIcon, FilterXIcon, RefreshCwIcon } from "lucide-react"
import { CellFlag, type SheetCommand, type SheetFilterCriteria, type SheetId, type SheetRange } from "@filen/office/core/sheet"
import {
	FILTER_BUTTONS_LAYER,
	entryInput,
	entryText,
	filterButtonAt,
	inFilterButton,
	mergeStart,
	type GridPoint,
	type SheetCellPointer,
	type SheetCellPointerResult,
	type SheetGridExtension,
	type SheetGridHandle,
	type SheetGridModel,
	type SheetGridSnapshot,
	type SheetGridState,
	type SheetShortcut
} from "@filen/office/react/sheet"
import { ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { FilterConditionDialog, FilterTop10Dialog } from "@/features/spreadsheet/data/filterDialogs"
import { FilterMenu } from "@/features/spreadsheet/data/filterMenu"
import { clearFilters, openCustomSort, quickSort, reapplyFilters, sortRange, toggleFilter } from "@/features/spreadsheet/data/sortCommands"
import { SortDialog } from "@/features/spreadsheet/data/sortDialog"
import { clearTarget, filterAt, headerCellKind, isFiltered, valueCriteria } from "@/features/spreadsheet/data/sortFilter.logic"
import { setSortFilterOpen, useSortFilterOpen } from "@/features/spreadsheet/data/sortFilterState"
import { useLatestRef } from "@/lib/useLatestRef"

// Sorting and autofilters in the sheet view: the grid draws each filter header's buttons (a press on one opens its
// menu beside it), the grid's menu sorts and filters by the active cell, Ctrl+Shift+L (Cmd+Shift+F on a Mac) turns
// the filter on or off, and the custom sort and condition dialogs open from the menus. A text file holds neither.

export interface SheetSortFilterOptions {
	grid: SheetGridState
	gridRef: RefObject<SheetGridHandle | null>
	handle: SheetHandle
	canEdit: boolean
	// A text file (csv, tsv): no sort or filter is saved in it.
	text: boolean
	run: (command: SheetCommand) => void
}

// What a held cell shows; `version` (the session's, when it was read) is what it depends on beside the cell.
function cellText(model: SheetGridModel, sheet: SheetId, row: number, col: number, version: number): string {
	const found = version < 0 ? null : model.entry(sheet, row, col)

	return found === null ? "" : entryText(found.tile, found.entry)
}

// Runs commands in order as one undo step; one refused takes back those before it.
async function runAsOne(model: SheetGridModel, commands: readonly SheetCommand[]): Promise<void> {
	void model.intent()

	if (!(await model.group("begin")).ok) return

	let done = false

	try {
		for (const command of commands) {
			if (!(await model.command(command)).ok) return
		}

		done = true
	} finally {
		await model.group(done ? "commit" : "rollback")
	}
}

function overlap(a: SheetRange, b: SheetRange): boolean {
	return a.startRow <= b.endRow && b.startRow <= a.endRow && a.startCol <= b.endCol && b.startCol <= a.endCol
}

// Whether every row of the range holds a value or a formula (one that shows no text included) in the range's columns.
async function rowsFilled(model: SheetGridModel, sheet: SheetId, range: SheetRange): Promise<boolean> {
	const cell = await model.loadRange(sheet, range)

	function filled(row: number): boolean {
		for (let col = range.startCol; col <= range.endCol; col++) {
			const found = cell(row, col)

			if (found === null) continue

			const flags = found.tile.flags[found.entry] ?? 0

			if (
				(flags & CellFlag.FORMULA) !== 0 ||
				entryInput(found.tile, found.entry) !== "" ||
				headerCellKind(flags, entryText(found.tile, found.entry)) !== "empty"
			) {
				return true
			}
		}

		return false
	}

	for (let row = range.startRow; row <= range.endRow; row++) if (!filled(row)) return false

	return true
}

// Whether the cell is in the data rows below the range's header: it holds something, or it is a gap in a row and under
// a header that do. A new filter by any other cell would show nothing, or everything.
async function inList(model: SheetGridModel, sheet: SheetId, range: SheetRange, row: number, col: number): Promise<boolean> {
	if (row <= range.startRow) return false

	const cell: SheetRange = { startRow: row, startCol: col, endRow: row, endCol: col }

	return (
		(await rowsFilled(model, sheet, cell)) ||
		((await rowsFilled(model, sheet, { ...cell, startRow: range.startRow, endRow: range.startRow })) &&
			(await rowsFilled(model, sheet, { ...range, startRow: row, endRow: row })))
	)
}

// Filters by a cell no filter holds: its table with the table's buttons on, the sheet's own filter when the cell is in
// the rows directly below it, else a new filter on the cell's data in place of the sheet's own (a sheet has one). A cell
// in no data row is refused, the sheet's filter kept. False when the selection is several ranges.
async function filterOutside(model: SheetGridModel, row: number, col: number, criteria: SheetFilterCriteria): Promise<boolean> {
	const { sheet, layout } = model.getSnapshot()
	const column: SheetCommand = { type: "filter.column", sheet, row, col, criteria }
	const tables = layout?.extensions?.tables?.tables ?? []

	if (tables.some(({ range }) => overlap(range, { startRow: row, endRow: row, startCol: col, endCol: col }))) {
		await runAsOne(model, [{ type: "table.filter", sheet, row, col, show: true }, column])

		return true
	}

	const own = layout?.extensions?.filters?.ranges.find(range => range.table === null)?.range

	if (own === undefined) {
		if (!(await toggleFilter(model))) return false

		void model.intent()
		void model.command(column)

		return true
	}

	// Read before anything else: the user may move on meanwhile.
	const target = await sortRange(model)
	const below: SheetRange = { ...own, startRow: own.endRow + 1, endRow: row }

	if (row > own.endRow && col >= own.startCol && col <= own.endCol && !tables.some(table => overlap(table.range, below))) {
		const region = await model.session.query("dataRegion", { sheet, row, col })
		// Every row the region grew over holds something in the region's columns. Where those are the filter's, only the
		// active row (the region starts there, empty or not) is left to read, however long the list.
		const within = region.startCol >= own.startCol && region.endCol <= own.endCol

		if (region.startRow <= own.endRow && (await rowsFilled(model, sheet, within ? { ...below, startRow: row } : below))) {
			void model.intent()
			// Named by its header: the session finds the filter by the range it has, then grows it over the rows below.
			void model.command({ ...column, row: own.startRow })

			return true
		}
	}

	if (target === null) return false

	if (!(await inList(model, sheet, target.range, row, col))) {
		// Refused, as no filter holds the cell: the sheet's own stays.
		void model.intent()
		void model.command(column)

		return true
	}

	const active = { row, col }

	await runAsOne(model, [
		{ type: "filter.toggle", sheet, range: own, active },
		{ type: "filter.toggle", sheet, range: target.range, active },
		column
	])

	return true
}

export function useSheetSortFilter({ grid, gridRef, handle, canEdit, text, run }: SheetSortFilterOptions): SheetBodyExtension {
	const { t } = useTranslation("preview")
	const model = grid.model
	const open = useSortFilterOpen(model)
	const { layout } = grid
	const rightToLeft = layout?.rightToLeft ?? false
	const usable = canEdit && !text

	function pointer(event: SheetCellPointer): SheetCellPointerResult {
		if (event.kind !== "down" || event.editing || text) return undefined

		const current = model.getSnapshot().layout
		const target = current === null ? null : filterButtonAt(current, event.row, event.col, model.merges(current))
		const cell = target === null ? null : (gridRef.current?.clientRect({ row: event.row, col: event.col }) ?? null)

		if (target === null || cell === null || current === null) return false
		if (!inFilterButton(cell, event.clientX, event.clientY, model.scale(current), current.rightToLeft)) return false

		// A second press on the button of the open menu closes it.
		const shown = open?.type === "menu" && open.row === target.row && open.col === target.col

		setSortFilterOpen(model, shown ? null : { type: "menu", row: target.row, col: target.col })

		return true
	}

	const pointerRef = useLatestRef(pointer)
	const [gridExtension] = useState<SheetGridExtension>(() => ({
		id: "sortFilter",
		layers: [FILTER_BUTTONS_LAYER],
		pointer: event => pointerRef.current(event)
	}))

	function oneRange(done: boolean): void {
		if (!done) {
			toast.error(t("previewSheetSortOneRange"))
		}
	}

	// The active cell, a merge's first for any of its cells.
	function activeCell(shown: SheetGridSnapshot): GridPoint {
		return mergeStart(shown.selection.active, shown.layout === null ? [] : model.merges(shown.layout))
	}

	// Filter by the active cell's value (or fill colour): in the filter it is in, or in a new one on its data.
	async function filterBySelected(by: "value" | "color"): Promise<void> {
		const snapshot = model.getSnapshot()
		const { row, col } = activeCell(snapshot)
		const found = model.entry(snapshot.sheet, row, col)
		const fill = found === null ? undefined : model.style(found.tile.styles[found.entry] ?? 0).fill
		const criteria: SheetFilterCriteria =
			by === "color" ? { kind: "color", cell: true, color: fill ?? null } : valueCriteria(snapshot.active.text)

		if (filterAt(snapshot.layout, row, col) === null) {
			let done: boolean

			try {
				done = await filterOutside(model, row, col, criteria)
			} catch {
				// The cells it needs cannot be read (the grid shows why the sheet does not answer): the filter stays.
				return
			}

			oneRange(done)

			return
		}

		void model.intent()
		void model.command({ type: "filter.column", sheet: snapshot.sheet, row, col, criteria })
	}

	function shortcut(key: SheetShortcut): boolean {
		switch (key) {
			case "filter":
				if (usable) void toggleFilter(model).then(oneRange)

				return true
			case "sortAscending":
			case "sortDescending":
				if (canEdit) void quickSort(model, key === "sortDescending").then(oneRange)

				return true
			// The filters of the active cell's data, as the ribbon's Clear and Reapply act.
			case "clearFilters":
			case "reapplyFilter": {
				const snapshot = model.getSnapshot()

				if (usable && clearTarget(snapshot.layout, snapshot.selection.active.row, snapshot.selection.active.col) !== null) {
					if (key === "clearFilters") clearFilters(model)
					else reapplyFilters(model)
				}

				return true
			}
			default:
				break
		}

		// Alt+Down on a filter header opens its menu; elsewhere another drop-down may take it.
		if (key === "openDropdown") {
			const snapshot = model.getSnapshot()
			const { row, col } = snapshot.selection.active
			const target = snapshot.layout === null ? null : filterButtonAt(snapshot.layout, row, col, model.merges(snapshot.layout))

			if (target === null) return false

			setSortFilterOpen(model, { type: "menu", row: target.row, col: target.col })

			return true
		}

		return false
	}

	// A text file's keys: only the sorts, so the filter keys stay the grid's.
	function textShortcut(key: SheetShortcut): boolean {
		return (key === "sortAscending" || key === "sortDescending") && shortcut(key)
	}

	const active = activeCell(grid)
	const inFilter = filterAt(layout, active.row, active.col)
	const filtered = clearTarget(layout, active.row, active.col) !== null
	const menuRange = open?.type === "menu" ? filterAt(layout, open.row, open.col) : null
	const headerName = inFilter === null ? "" : cellText(model, grid.sheet, inFilter.range.startRow, active.col, grid.state.version)

	const sortItems = (
		<ContextMenuSub>
			<ContextMenuSubTrigger disabled={!canEdit}>{t("previewSheetSortMenu")}</ContextMenuSubTrigger>
			<ContextMenuSubContent data-preview-surface>
				<ContextMenuItem
					onClick={() => {
						void quickSort(model, false).then(oneRange)
					}}
				>
					<ArrowDownAZIcon />
					{t("previewSheetSortAscending")}
				</ContextMenuItem>
				<ContextMenuItem
					onClick={() => {
						void quickSort(model, true).then(oneRange)
					}}
				>
					<ArrowDownZAIcon />
					{t("previewSheetSortDescending")}
				</ContextMenuItem>
				<ContextMenuItem
					onClick={() => {
						void openCustomSort(model).then(oneRange)
					}}
				>
					{t("previewSheetSortCustom")}
				</ContextMenuItem>
			</ContextMenuSubContent>
		</ContextMenuSub>
	)
	const sortDialog =
		open?.type === "sort" ? (
			<SortDialog
				model={model}
				open={open}
				run={run}
			/>
		) : null

	// A text file sorts (its menu's and the sort keys); it holds no filter.
	if (text) return { id: "sortFilter", menuItems: sortItems, dialogs: sortDialog, shortcut: textShortcut }

	return {
		id: "sortFilter",
		grid: gridExtension,
		overlay:
			open?.type === "menu" && menuRange !== null ? (
				<FilterMenu
					key={`${String(grid.sheet)}:${String(open.row)}:${String(open.col)}`}
					model={model}
					gridRef={gridRef}
					session={handle.session}
					range={menuRange}
					row={open.row}
					col={open.col}
					rightToLeft={rightToLeft}
					canEdit={canEdit}
					run={run}
				/>
			) : null,
		menuItems: (
			<>
				{sortItems}
				<ContextMenuSub>
					<ContextMenuSubTrigger disabled={!usable}>{t("previewSheetFilterMenu")}</ContextMenuSubTrigger>
					<ContextMenuSubContent data-preview-surface>
						<ContextMenuItem
							onClick={() => {
								void toggleFilter(model).then(oneRange)
							}}
						>
							<FilterIcon />
							{t("previewSheetFilter")}
						</ContextMenuItem>
						<ContextMenuItem
							onClick={() => {
								void filterBySelected("value")
							}}
						>
							{t("previewSheetFilterBySelected")}
						</ContextMenuItem>
						<ContextMenuItem
							onClick={() => {
								void filterBySelected("color")
							}}
						>
							{t("previewSheetFilterBySelectedColor")}
						</ContextMenuItem>
						<ContextMenuItem
							disabled={inFilter === null || !isFiltered(inFilter, active.col)}
							onClick={() => {
								run({ type: "filter.column", sheet: grid.sheet, row: active.row, col: active.col, criteria: null })
							}}
						>
							<FilterXIcon />
							{t("previewSheetFilterClearColumn", { name: headerName })}
						</ContextMenuItem>
						<ContextMenuItem
							disabled={!filtered}
							onClick={() => {
								clearFilters(model)
							}}
						>
							{t("previewSheetFilterClearAll")}
						</ContextMenuItem>
						<ContextMenuItem
							disabled={!filtered}
							onClick={() => {
								reapplyFilters(model)
							}}
						>
							<RefreshCwIcon />
							{t("previewSheetFilterReapply")}
						</ContextMenuItem>
					</ContextMenuSubContent>
				</ContextMenuSub>
			</>
		),
		dialogs:
			open?.type === "sort" ? (
				sortDialog
			) : open?.type === "condition" ? (
				<FilterConditionDialog
					model={model}
					open={open}
					date1904={model.date1904}
					run={run}
				/>
			) : open?.type === "top10" ? (
				<FilterTop10Dialog
					model={model}
					open={open}
					run={run}
				/>
			) : null,
		shortcut
	}
}
