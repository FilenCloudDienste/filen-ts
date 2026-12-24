import { useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
	TABLE_STYLE_GROUPS,
	type SheetCommand,
	type SheetFileKind,
	type SheetId,
	type SheetRange,
	type SheetRefusal,
	type SheetTableLayout
} from "@filen/office/core/sheet"
import { entryText, type SheetGridState, type SheetShortcut } from "@filen/office/react/sheet"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import {
	ContextMenuCheckboxItem,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger
} from "@/components/ui/context-menu"
import { useMoveReplace } from "@/features/spreadsheet/components/moveReplaceDialog"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import { tableAt, tableDataRange } from "@/features/spreadsheet/data/dataTools.logic"
import {
	CreateTableDialog,
	RemoveDuplicatesDialog,
	ResizeTableDialog,
	TextToColumnsDialog
} from "@/features/spreadsheet/data/dataToolsDialogs"
import { AdvancedFilterDialog, ConsolidateDialog, SubtotalDialog, type SummaryKey } from "@/features/spreadsheet/data/dataSummaryDialogs"
import { headerNames } from "@/features/spreadsheet/data/headerCells"
import { sortRange, sortTarget } from "@/features/spreadsheet/data/sortCommands"
import { refusalKey } from "@/features/spreadsheet/lib/sheetMessages.logic"

// Excel's Data Tools in the sheet view: Remove duplicates and Text to columns (Data tab), Format as table (Home tab,
// Insert ▸ Table, Ctrl+L), and from the grid menu inside a table its Table Design: Resize table, the table style,
// the style options (header row, total row, banded rows and columns, first and last column, filter button) and
// Convert to range. A text file splits and removes duplicates; it holds no table.

export interface SheetDataToolsOptions {
	grid: SheetGridState
	kind: SheetFileKind
	canEdit: boolean
	// A text file (csv, tsv).
	text: boolean
}

type Open =
	| { readonly type: "duplicates"; readonly range: SheetRange; readonly header: boolean; readonly names: ReadonlyMap<number, string> }
	| { readonly type: "split"; readonly range: SheetRange; readonly samples: readonly string[] }
	| { readonly type: "table"; readonly range: SheetRange; readonly header: boolean }
	| { readonly type: "toRange"; readonly row: number; readonly col: number }
	| { readonly type: "resize"; readonly row: number; readonly col: number; readonly range: SheetRange }
	| { readonly type: "subtotal"; readonly range: SheetRange; readonly names: ReadonlyMap<number, string> }
	| { readonly type: "consolidate"; readonly at: { readonly row: number; readonly col: number } }
	| { readonly type: "advancedFilter"; readonly list: SheetRange | null }

const STYLE_GROUP_KEYS = {
	light: "previewSheetTableStyleLight",
	medium: "previewSheetTableStyleMedium",
	dark: "previewSheetTableStyleDark"
} as const

// The rows Text to columns looks for samples in, how many it reads at a time, and the samples it takes.
const SAMPLED_ROWS = 1024
const SAMPLED_STEP = 64
const SAMPLES = 16

export function useSheetDataTools({ grid, kind, canEdit, text }: SheetDataToolsOptions): SheetBodyExtension {
	const { t } = useTranslation(["preview", "common"])
	const model = grid.model
	const [open, setOpen] = useState<Open | null>(null)
	const replace = useMoveReplace()
	const active = grid.selection.active
	const table = text ? null : tableAt(grid.layout, active.row, active.col)

	function refused(refusal: SheetRefusal): void {
		toast.error(t(refusalKey(refusal, kind)), { id: refusal.reason })
	}

	function send(command: SheetCommand, done?: () => void): void {
		void model.intent()
		void model.command(command, false).then(
			result => {
				if (result.ok) {
					done?.()

					return
				}

				// Replacing the cells takes no second question.
				if (
					result.refusal.reason === "occupied" &&
					(command.type === "data.textToColumns" || command.type === "data.consolidate" || command.type === "filter.advanced")
				) {
					replace.ask(() => {
						void model.intent()
						void model.command({ ...command, replace: true }, false).then(
							replaced => {
								if (replaced.ok) done?.()
								else refused(replaced.refusal)
							},
							() => undefined
						)
					})

					return
				}

				refused(result.refusal)
			},
			() => undefined
		)
	}

	// Opens a dialog over what was read of `sheet`, unless another sheet is shown by now (a dialog acts on the one shown).
	function show(sheet: SheetId, next: Open): void {
		if (model.getSnapshot().sheet === sheet) {
			setOpen(next)
		}
	}

	// The data Remove duplicates and Format as table take: the table the active cell is in, else the selection or the
	// data around the active cell (sortTarget). Null for a selection of several ranges.
	async function dataTarget(): Promise<{ range: SheetRange; header: boolean } | null> {
		const snapshot = model.getSnapshot()
		const inside = text ? null : tableAt(snapshot.layout, snapshot.selection.active.row, snapshot.selection.active.col)

		if (inside !== null) {
			return { range: tableDataRange(inside), header: inside.headerRows > 0 }
		}

		const target = await sortTarget(model)

		return target === null ? null : { range: target.range, header: target.header }
	}

	async function openDuplicates(): Promise<void> {
		const { sheet } = model.getSnapshot()
		const target = await dataTarget()

		if (target === null) {
			toast.error(t("previewSheetDataToolsOneRange"))

			return
		}

		const names = await headerNames(model, sheet, target.range)

		show(sheet, { type: "duplicates", range: target.range, header: target.header, names })
	}

	async function openSplit(): Promise<void> {
		const { sheet, selection } = model.getSnapshot()
		const range = selection.ranges.length === 1 ? selection.ranges[0] : undefined

		if (range === undefined || range.startCol !== range.endCol) {
			toast.error(t("previewSheetTextToColumnsOneColumn"))

			return
		}

		// One cell: the column's cells of the data around it.
		const column =
			range.startRow === range.endRow
				? await model.session.query("dataRegion", { sheet, row: range.startRow, col: range.startCol }).then(region => ({
						...region,
						startCol: range.startCol,
						endCol: range.startCol
					}))
				: range
		const last = Math.min(column.endRow, column.startRow + SAMPLED_ROWS - 1)
		const samples: string[] = []

		for (let from = column.startRow; from <= last && samples.length < SAMPLES; from += SAMPLED_STEP) {
			const to = Math.min(last, from + SAMPLED_STEP - 1)
			const cell = await model.loadRange(sheet, { ...column, startRow: from, endRow: to })

			for (let row = from; row <= to && samples.length < SAMPLES; row++) {
				const found = cell(row, column.startCol)
				const value = found === null ? "" : entryText(found.tile, found.entry)

				if (value !== "") {
					samples.push(value)
				}
			}
		}

		show(sheet, { type: "split", range: column, samples })
	}

	async function openSubtotal(): Promise<void> {
		const { sheet } = model.getSnapshot()
		const target = await dataTarget()

		if (target === null || target.range.endRow <= target.range.startRow) {
			toast.error(t("previewSheetSubtotalNeedsList"))

			return
		}

		const names = await headerNames(model, sheet, target.range)

		show(sheet, { type: "subtotal", range: target.range, names })
	}

	function openConsolidate(): void {
		setOpen({ type: "consolidate", at: model.getSnapshot().selection.active })
	}

	async function openAdvancedFilter(): Promise<void> {
		const { sheet } = model.getSnapshot()
		const target = await sortRange(model)

		show(sheet, { type: "advancedFilter", list: target?.range ?? null })
	}

	// Flash fill: the column of the active cell, over the data around it.
	async function flashFill(): Promise<void> {
		const { sheet, selection } = model.getSnapshot()
		const { row, col } = selection.active
		const region = await model.session.query("dataRegion", { sheet, row, col })

		if (region.startCol === region.endCol) {
			toast.error(t("previewSheetFlashFillNoData"))

			return
		}

		send({ type: "fill.flash", sheet, range: region, col })
	}

	async function openTable(): Promise<void> {
		const snapshot = model.getSnapshot()

		if (tableAt(snapshot.layout, snapshot.selection.active.row, snapshot.selection.active.col) !== null) {
			toast.info(t("previewSheetTableAlready"))

			return
		}

		const target = await sortTarget(model)

		if (target === null) {
			toast.error(t("previewSheetDataToolsOneRange"))

			return
		}

		show(snapshot.sheet, { type: "table", range: target.range, header: target.header })
	}

	async function removeDuplicates(range: SheetRange, header: boolean, columns: number[]): Promise<void> {
		const sheet = model.getSnapshot().sheet
		const counted = await model.session.query("data.duplicates", { sheet, range, header, columns })

		if ("refused" in counted) {
			refused(counted.refused)

			return
		}

		if (counted.duplicates === 0) {
			toast.info(t("previewSheetRemoveDuplicatesNone"))

			return
		}

		send({ type: "data.removeDuplicates", sheet, range, header, columns }, () => {
			toast.success(t("previewSheetRemoveDuplicatesDone", { count: counted.duplicates, unique: counted.unique }))
		})
	}

	// What the inserted rows are called: totals for a sum, else by the function (counting numbers is a count too).
	function subtotalLabels(summary: SummaryKey): { group: string; grand: string } {
		if (summary === "previewSheetSummarySum") {
			return { group: t("previewSheetSubtotalGroupLabel"), grand: t("previewSheetSubtotalGrandLabel") }
		}

		const name = t(summary === "previewSheetSummaryCountNumbers" ? "previewSheetSummaryCount" : summary)

		return {
			group: t("previewSheetSubtotalFunctionGroupLabel", { function: name }),
			grand: t("previewSheetSubtotalFunctionGrandLabel", { function: name })
		}
	}

	function close(): void {
		setOpen(null)
	}

	// A dialog whose cells cannot be read does not open (the grid shows why the sheet does not answer).
	function start(opening: Promise<void>): void {
		opening.catch(() => undefined)
	}

	const usable = canEdit
	const ribbon = usable
		? {
				removeDuplicates: () => {
					start(openDuplicates())
				},
				textToColumns: () => {
					start(openSplit())
				},
				flashFill: () => {
					void flashFill()
				},
				...(!text && {
					subtotal: () => {
						start(openSubtotal())
					},
					consolidate: openConsolidate,
					advancedFilter: () => {
						start(openAdvancedFilter())
					},
					formatAsTable: () => {
						start(openTable())
					}
				})
			}
		: undefined

	function shortcut(key: SheetShortcut): boolean {
		switch (key) {
			case "removeDuplicates":
				ribbon?.removeDuplicates()

				return true
			case "textToColumns":
				ribbon?.textToColumns()

				return true
			case "flashFill":
				ribbon?.flashFill()

				return true
			case "formatAsTable":
				if (text) {
					return false
				}

				ribbon?.formatAsTable?.()

				return true
			default:
				return false
		}
	}

	const sheet = grid.sheet
	let dialog = null

	switch (open?.type) {
		case "duplicates":
			dialog = (
				<RemoveDuplicatesDialog
					range={open.range}
					header={open.header}
					names={open.names}
					onClose={close}
					onApply={(header, columns) => {
						close()
						void removeDuplicates(open.range, header, columns)
					}}
				/>
			)
			break
		case "split":
			dialog = (
				<TextToColumnsDialog
					range={open.range}
					samples={open.samples}
					onClose={close}
					onApply={(to, split, formats) => {
						close()
						send({ type: "data.textToColumns", sheet, range: open.range, to, split, formats })
					}}
				/>
			)
			break
		case "table":
			dialog = (
				<CreateTableDialog
					range={open.range}
					header={open.header}
					onClose={close}
					onApply={(range, header) => {
						close()
						send({ type: "table.create", sheet, range, header })
					}}
				/>
			)
			break
		case "resize":
			dialog = (
				<ResizeTableDialog
					range={open.range}
					onClose={close}
					onApply={range => {
						close()
						send({ type: "table.resize", sheet, row: open.row, col: open.col, range })
					}}
				/>
			)
			break
		case "toRange":
			dialog = (
				<ConfirmDialog
					open
					pending={false}
					title={t("previewSheetTableToRange")}
					body={t("previewSheetTableToRangeBody")}
					confirmLabel={t("previewSheetTableToRangeConfirm")}
					cancelLabel={t("common:cancel")}
					onOpenChange={next => {
						if (!next) {
							close()
						}
					}}
					onConfirm={() => {
						close()
						send({ type: "table.toRange", sheet, row: open.row, col: open.col })
					}}
				/>
			)
			break
		case "subtotal":
			dialog = (
				<SubtotalDialog
					range={open.range}
					names={open.names}
					onClose={close}
					onRemoveAll={() => {
						close()
						send({ type: "data.removeSubtotals", sheet, range: open.range })
					}}
					onApply={(choice, summary) => {
						close()
						send({
							type: "data.subtotal",
							sheet,
							range: open.range,
							...choice,
							labels: subtotalLabels(summary)
						})
					}}
				/>
			)
			break
		case "consolidate":
			dialog = (
				<ConsolidateDialog
					sheets={grid.sheets}
					sheet={sheet}
					at={open.at}
					onClose={close}
					onApply={choice => {
						close()
						send({ type: "data.consolidate", sheet, to: open.at, ...choice })
					}}
				/>
			)
			break
		case "advancedFilter":
			dialog = (
				<AdvancedFilterDialog
					sheets={grid.sheets}
					sheet={sheet}
					list={open.list}
					onClose={close}
					onApply={({ copyTo, ...choice }) => {
						close()
						send({ type: "filter.advanced", sheet, ...choice, ...(copyTo !== null && { copyTo }) })
					}}
				/>
			)
			break
		case undefined:
			break
	}

	// One style option of the table holding the active cell.
	function option(label: string, checked: boolean, command: (show: boolean) => SheetCommand) {
		return (
			<ContextMenuCheckboxItem
				checked={checked}
				onCheckedChange={next => {
					send(command(next))
				}}
			>
				{label}
			</ContextMenuCheckboxItem>
		)
	}

	function tableMenu(table: SheetTableLayout) {
		const at = { sheet, row: active.row, col: active.col }

		return (
			<ContextMenuSub>
				<ContextMenuSubTrigger disabled={!usable}>{t("previewSheetTableMenu")}</ContextMenuSubTrigger>
				<ContextMenuSubContent data-preview-surface>
					<ContextMenuItem
						onClick={() => {
							setOpen({ type: "resize", row: active.row, col: active.col, range: table.range })
						}}
					>
						{t("previewSheetTableResize")}
					</ContextMenuItem>
					<ContextMenuSub>
						<ContextMenuSubTrigger>{t("previewSheetTableStyle")}</ContextMenuSubTrigger>
						<ContextMenuSubContent data-preview-surface>
							{option(t("previewSheetTableStyleNone"), table.style === null, () => ({
								type: "table.style",
								...at,
								style: null
							}))}
							{TABLE_STYLE_GROUPS.map(({ group, prefix, count }) => (
								<ContextMenuSub key={group}>
									<ContextMenuSubTrigger>{t(STYLE_GROUP_KEYS[group])}</ContextMenuSubTrigger>
									<ContextMenuSubContent
										data-preview-surface
										className="max-h-96 overflow-y-auto"
									>
										{Array.from({ length: count }, (_, k) => {
											const name = `${prefix}${String(k + 1)}`

											return (
												<ContextMenuCheckboxItem
													key={name}
													checked={table.style === name}
													onCheckedChange={() => {
														send({ type: "table.style", ...at, style: name })
													}}
												>
													{t("previewSheetTableStyleItem", { group: t(STYLE_GROUP_KEYS[group]), number: k + 1 })}
												</ContextMenuCheckboxItem>
											)
										})}
									</ContextMenuSubContent>
								</ContextMenuSub>
							))}
						</ContextMenuSubContent>
					</ContextMenuSub>
					<ContextMenuSeparator />
					{option(t("previewSheetTableHeaderRow"), table.headerRows > 0, show => ({ type: "table.header", ...at, show }))}
					{option(t("previewSheetTableTotalRow"), table.totalsRows > 0, show => ({ type: "table.totals", ...at, show }))}
					{option(t("previewSheetTableBandedRows"), table.rowStripes, show => ({ type: "table.style", ...at, rowStripes: show }))}
					{option(t("previewSheetTableBandedColumns"), table.columnStripes, show => ({
						type: "table.style",
						...at,
						columnStripes: show
					}))}
					{option(t("previewSheetTableFirstColumn"), table.firstColumn, show => ({
						type: "table.style",
						...at,
						firstColumn: show
					}))}
					{option(t("previewSheetTableLastColumn"), table.lastColumn, show => ({ type: "table.style", ...at, lastColumn: show }))}
					{table.headerRows > 0
						? option(t("previewSheetTableFilterButton"), table.filter, show => ({ type: "table.filter", ...at, show }))
						: null}
					<ContextMenuSeparator />
					<ContextMenuItem
						onClick={() => {
							setOpen({ type: "toRange", row: active.row, col: active.col })
						}}
					>
						{t("previewSheetTableToRange")}
					</ContextMenuItem>
				</ContextMenuSubContent>
			</ContextMenuSub>
		)
	}

	return {
		id: "dataTools",
		menuItems: table === null ? null : tableMenu(table),
		dialogs: (
			<>
				{dialog}
				{replace.dialog}
			</>
		),
		shortcut,
		...(ribbon !== undefined && { ribbon })
	}
}
