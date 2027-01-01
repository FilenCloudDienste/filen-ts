import { Fragment, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import {
	AxisFlag,
	MAX_RESIZE_TARGETS,
	resetTargets,
	type LayerKey,
	type SheetAxis,
	type SheetAxisLayout,
	type SheetCommand
} from "@filen/office/core/sheet"
import { axisEntry, axisMove, celllessSheet, wholeAxis, type SheetGridState } from "@filen/office/react/sheet"
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger,
	ContextMenuTrigger
} from "@/components/ui/context-menu"
import { singleOrCountKey } from "@/lib/i18n"
import { useEscapeClosesMenu } from "@/features/spreadsheet/components/menuEscape"
import { useLocalPane } from "@/features/spreadsheet/menus/localPane"
import { FREEZE_ITEMS, MERGE_ITEMS, freezeEnabled, selectionHasMerge } from "@/features/spreadsheet/menus/structureCommands"
import { useMergeCommands } from "@/features/spreadsheet/menus/useMergeCommands"
import { selectionSpans, spanCount, unhideSpans, type FreezeCell } from "@/features/spreadsheet/menus/structure.logic"
import type { SheetRibbonActions } from "@/features/spreadsheet/toolbar/sheetToolbar"

// The structural items, in menu order; a separator follows each axis's delete. `after` inserts past the
// selection's end rather than at its start.
const STRUCTURE_ITEMS = [
	{
		key: "previewSpreadsheetInsertRowsAbove",
		single: "previewSpreadsheetInsertRowsAboveSingle",
		type: "axis.insert",
		axis: "rows",
		after: false
	},
	{
		key: "previewSpreadsheetInsertRowsBelow",
		single: "previewSpreadsheetInsertRowsBelowSingle",
		type: "axis.insert",
		axis: "rows",
		after: true
	},
	{ key: "previewSpreadsheetDeleteRows", single: "previewSpreadsheetDeleteRowsSingle", type: "axis.delete", axis: "rows", after: false },
	{
		key: "previewSpreadsheetInsertColumnsLeft",
		single: "previewSpreadsheetInsertColumnsLeftSingle",
		type: "axis.insert",
		axis: "cols",
		after: false
	},
	{
		key: "previewSpreadsheetInsertColumnsRight",
		single: "previewSpreadsheetInsertColumnsRightSingle",
		type: "axis.insert",
		axis: "cols",
		after: true
	},
	{
		key: "previewSpreadsheetDeleteColumns",
		single: "previewSpreadsheetDeleteColumnsSingle",
		type: "axis.delete",
		axis: "cols",
		after: false
	}
] as const

const HIDE_ITEMS = [
	{ axis: "rows", hide: "previewSheetHideRows", hideSingle: "previewSheetHideRowsSingle", unhide: "previewSheetUnhideRows" },
	{ axis: "cols", hide: "previewSheetHideColumns", hideSingle: "previewSheetHideColumnsSingle", unhide: "previewSheetUnhideColumns" }
] as const

// The ribbon's own handlers, so the clipboard with its refusals, and the dialogs, are reached one way.
export type SheetGridMenuActions = Pick<
	SheetRibbonActions,
	"copy" | "paste" | "pasteSpecial" | "insertCells" | "deleteCells" | "freeze" | "freezeOrigin"
> & {
	formatCells: () => void
}

// An entry may stand for a run of rows or columns: looked up, never listed one by one.
function hiddenIn(layout: SheetAxisLayout): (index: number) => boolean {
	return index => ((axisEntry(layout, index)?.flags ?? 0) & AxisFlag.HIDDEN) !== 0
}

// The grid's menu, in Excel's order: cut, copy and paste (`actions`), cells, rows and columns inserted, deleted,
// hidden and shown, contents cleared, cells formatted, panes frozen, cells merged, sizes reset. Read-only, it holds
// only copy, the size resets (and a text file's frozen panes, which it keeps beside the
// file: `localPane`, the file's key, for a text file). Features add groups of their own (`items`, each followed by a
// separator), shown read-only too: an item that edits checks for itself.
export function SheetGridMenu({
	grid,
	canEdit,
	run,
	text,
	localPane,
	items,
	actions,
	onOpenChange,
	children
}: {
	grid: SheetGridState
	canEdit: boolean
	run: (command: SheetCommand) => void
	// A text file: no formats, merges or hidden rows; its panes freeze though it is read-only.
	text?: boolean
	localPane?: LayerKey
	items?: readonly { readonly id: string; readonly node: ReactNode }[]
	actions?: SheetGridMenuActions
	// Hears the menu open and close (the touch menu's ⋯ opens it with finger-sized items).
	onOpenChange?: (open: boolean) => void
	children: ReactNode
}) {
	const { t } = useTranslation("preview")
	const { sheet, selection, layout } = grid
	const range = selection.ranges[selection.ranges.length - 1]
	const textFile = text === true
	const merges = useMergeCommands(grid)
	const [menuOpen, setOpen] = useState(false)
	// The first row and column the grid showed as the menu opened: Freeze Panes freezes from them.
	const [origin, setOrigin] = useState<FreezeCell>({ row: 0, col: 0 })
	const setMenuOpen = (open: boolean): void => {
		if (open && actions !== undefined) {
			setOrigin(actions.freezeOrigin())
		}

		setOpen(open)
		onOpenChange?.(open)
	}

	useEscapeClosesMenu(menuOpen, () => {
		setMenuOpen(false)
	})

	useLocalPane(grid, localPane ?? { kind: "session", id: "" }, textFile && localPane !== undefined)

	// Every range's rows (columns), at most as many in all as one resize takes.
	function resets(axis: SheetAxis): number[] {
		if (layout === null) {
			return []
		}

		const sizes = axis === "cols" ? layout.cols : layout.rows
		const used = axis === "cols" ? layout.colCount : layout.rowCount
		const isHidden = hiddenIn(sizes)
		const targets: number[] = []

		for (const span of selectionSpans(selection.ranges, axis)) {
			for (const index of resetTargets(span.start, span.end, used, isHidden)) {
				if (targets.length === MAX_RESIZE_TARGETS) {
					return targets
				}

				targets.push(index)
			}
		}

		return targets
	}

	// Through the grid's model, as a header drag is: sizes the file cannot hold are the app's to reset. A refusal
	// reaches the model's refusal handler; a session that died says so by its own event.
	function reset(axis: SheetAxis, indices: number[]): void {
		grid.model.resize(sheet, axis, Uint32Array.from(indices), new Float32Array(indices.length).fill(Number.NaN)).catch(() => undefined)
	}

	// A chartsheet or dialog sheet has no cells: only the features' groups (its chart's) are shown.
	const cellless = celllessSheet(grid, sheet)
	const freezes = actions !== undefined && (canEdit || textFile) && !cellless
	const whole = wholeAxis(selection)
	// Excel's Insert… and Delete… ask how cells shift; whole rows or columns have their own items below.
	const cellDialogs = actions !== undefined && whole === null
	// Whole rows reach over every column, so only the rows' items mean anything there, as in Excel (and the other way
	// round).
	const ofSelection = (item: { readonly axis: SheetAxis }): boolean => (whole !== "rows" && whole !== "cols") || item.axis === whole

	return (
		<>
			<ContextMenu
				open={menuOpen}
				onOpenChange={setMenuOpen}
			>
				<ContextMenuTrigger className="flex min-h-0 flex-1 flex-col">{children}</ContextMenuTrigger>
				<ContextMenuContent aria-label={t("previewSheetGridMenu")}>
					{actions !== undefined && range !== undefined && !cellless ? (
						<>
							{canEdit ? (
								<ContextMenuItem
									onClick={() => {
										actions.copy(true)
									}}
								>
									{t("previewSheetTouchCut")}
								</ContextMenuItem>
							) : null}
							<ContextMenuItem
								onClick={() => {
									actions.copy(false)
								}}
							>
								{t("previewSheetTouchCopy")}
							</ContextMenuItem>
							{canEdit ? (
								<>
									<ContextMenuItem
										onClick={() => {
											actions.paste(false)
										}}
									>
										{t("previewSheetTouchPaste")}
									</ContextMenuItem>
									{/* A text file holds no formats: its paste is values already. */}
									{textFile ? null : (
										<>
											<ContextMenuItem
												onClick={() => {
													actions.paste(true)
												}}
											>
												{t("previewSheetRibbonPasteValues")}
											</ContextMenuItem>
											<ContextMenuItem onClick={actions.pasteSpecial}>
												{t("previewSheetPasteSpecialMenu")}
											</ContextMenuItem>
										</>
									)}
								</>
							) : null}
							<ContextMenuSeparator />
						</>
					) : null}
					{canEdit && range !== undefined && !cellless ? (
						<>
							{cellDialogs ? (
								<>
									<ContextMenuItem onClick={actions.insertCells}>{t("previewSheetRibbonInsertCells")}</ContextMenuItem>
									<ContextMenuItem onClick={actions.deleteCells}>{t("previewSheetRibbonDeleteCells")}</ContextMenuItem>
									<ContextMenuSeparator />
								</>
							) : null}
							{STRUCTURE_ITEMS.filter(ofSelection).map(item => {
								// Every range's rows (columns), each inserted at or deleted on its own.
								const move = axisMove(item.type, sheet, item.axis, selection.ranges, item.after)
								const count = "spans" in move ? move.spans.reduce((sum, span) => sum + span.count, 0) : move.count

								return (
									<Fragment key={item.key}>
										<ContextMenuItem
											onClick={() => {
												run(move)
											}}
										>
											{t(singleOrCountKey(count, item.single, item.key), { count })}
										</ContextMenuItem>
										{item.type === "axis.delete" ? <ContextMenuSeparator /> : null}
									</Fragment>
								)
							})}
							{textFile ? null : (
								<>
									{HIDE_ITEMS.filter(ofSelection).map(item => {
										const spans = selectionSpans(selection.ranges, item.axis)
										const shown = unhideSpans(spans, layout, item.axis)
										const hideCount = spanCount(spans)

										return (
											<Fragment key={item.axis}>
												<ContextMenuItem
													onClick={() => {
														run({ type: "axis.hide", sheet, axis: item.axis, spans, hidden: true })
													}}
												>
													{t(singleOrCountKey(hideCount, item.hideSingle, item.hide), { count: hideCount })}
												</ContextMenuItem>
												<ContextMenuItem
													disabled={shown === null}
													onClick={() => {
														if (shown !== null) {
															run({ type: "axis.hide", sheet, axis: item.axis, spans: shown, hidden: false })
														}
													}}
												>
													{t(item.unhide)}
												</ContextMenuItem>
											</Fragment>
										)
									})}
									<ContextMenuSeparator />
									<ContextMenuSub>
										<ContextMenuSubTrigger>{t("previewSheetMerge")}</ContextMenuSubTrigger>
										<ContextMenuSubContent>
											{MERGE_ITEMS.map(item => (
												<ContextMenuItem
													key={item.mode}
													onClick={() => {
														merges.merge(item.mode)
													}}
												>
													{t(item.key)}
												</ContextMenuItem>
											))}
											<ContextMenuItem
												disabled={!selectionHasMerge(grid)}
												onClick={merges.unmerge}
											>
												{t("previewSheetUnmerge")}
											</ContextMenuItem>
										</ContextMenuSubContent>
									</ContextMenuSub>
								</>
							)}
							<ContextMenuItem
								onClick={() => {
									run({ type: "cells.clear", sheet, ranges: selection.ranges, what: "contents" })
								}}
							>
								{t("previewSpreadsheetClearCells")}
							</ContextMenuItem>
							{actions === undefined || textFile ? null : (
								<ContextMenuItem onClick={actions.formatCells}>{t("previewSheetFormatCells")}</ContextMenuItem>
							)}
							<ContextMenuSeparator />
						</>
					) : null}
					{items?.map(group => (
						<Fragment key={group.id}>
							{group.node}
							<ContextMenuSeparator />
						</Fragment>
					))}
					{freezes ? (
						<>
							<ContextMenuSub>
								<ContextMenuSubTrigger>{t("previewSheetFreeze")}</ContextMenuSubTrigger>
								<ContextMenuSubContent>
									{FREEZE_ITEMS.map(item => (
										<ContextMenuItem
											key={item.target}
											disabled={!freezeEnabled(grid, item.target, origin)}
											onClick={() => {
												actions.freeze(item.target)
											}}
										>
											{t(item.key)}
										</ContextMenuItem>
									))}
								</ContextMenuSubContent>
							</ContextMenuSub>
							<ContextMenuSeparator />
						</>
					) : null}
					{cellless || !grid.model.canResize() ? null : (
						<ResetItems
							resets={resets}
							onReset={reset}
						/>
					)}
				</ContextMenuContent>
			</ContextMenu>
			{merges.dialog}
		</>
	)
}

// Its own component so the targets are worked out only while the menu is open.
function ResetItems({ resets, onReset }: { resets: (axis: SheetAxis) => number[]; onReset: (axis: SheetAxis, indices: number[]) => void }) {
	const { t } = useTranslation("preview")
	const cols = resets("cols")
	const rows = resets("rows")

	return (
		<>
			<ContextMenuItem
				disabled={cols.length === 0}
				onClick={() => {
					onReset("cols", cols)
				}}
			>
				{t(singleOrCountKey(cols.length, "previewSpreadsheetResetColumnWidthSingle", "previewSpreadsheetResetColumnWidth"), {
					count: cols.length
				})}
			</ContextMenuItem>
			<ContextMenuItem
				disabled={rows.length === 0}
				onClick={() => {
					onReset("rows", rows)
				}}
			>
				{t(singleOrCountKey(rows.length, "previewSpreadsheetResetRowHeightSingle", "previewSpreadsheetResetRowHeight"), {
					count: rows.length
				})}
			</ContextMenuItem>
		</>
	)
}
