import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import type { SheetQueryRequest, SheetSelectionStats, SheetSessionApi } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { useGridFields } from "@/features/spreadsheet/hooks/useGridFields"
import { ContextMenu, ContextMenuCheckboxItem, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import {
	circularStatus,
	LatestQuery,
	selectionStats,
	singleCell,
	STATUS_ITEMS,
	statusSummary,
	type StatusItem
} from "@/features/spreadsheet/components/sheetStatusBar.logic"
import { loadStatusItems, toggleStatusItem, useStatusItems } from "@/features/spreadsheet/components/statusBarItems"

type StatsRequest = SheetQueryRequest<"selectionStats">

const ITEM_LABELS = {
	average: "previewSheetStatusAverage",
	count: "previewSheetStatusCount",
	numericCount: "previewSheetStatusNumericCount",
	min: "previewSheetStatusMin",
	max: "previewSheetStatusMax",
	sum: "previewSheetStatusSum"
} as const satisfies Record<StatusItem, string>

const ITEM_NAMES = {
	average: "previewSheetStatusAverageItem",
	count: "previewSheetStatusCountItem",
	numericCount: "previewSheetStatusNumericCountItem",
	min: "previewSheetStatusMinItem",
	max: "previewSheetStatusMaxItem",
	sum: "previewSheetStatusSumItem"
} as const satisfies Record<StatusItem, string>

// Excel's status bar under the sheet tabs: the Average, Count and Sum of the selection's cells (and, chosen from its
// context menu as Excel's "Customize Status Bar" offers them, Numerical Count, Minimum and Maximum), worked out in the
// session's worker beside the cells (one walk over the cells the sheet holds, only for a selection of more than one
// cell, only the latest selection asked).
// What the summary reads: an entry's keystrokes change none of it.
const STATUS_FIELDS = ["failed", "selection", "sheet", "state", "engine", "circular"] as const

export function SheetStatusBar({ model, session, cellless }: { model: SheetGridModel; session: SheetSessionApi; cellless: boolean }) {
	const { t } = useTranslation("preview")
	const grid = useGridFields(model, STATUS_FIELDS)
	const items = useStatusItems(state => state.items)
	const [stats, setStats] = useState<SheetSelectionStats | null>(null)
	const [query] = useState(
		() =>
			new LatestQuery<StatsRequest, SheetSelectionStats>(
				(request, signal) => selectionStats(session, request, signal),
				result => {
					setStats(result)
				}
			)
	)
	const asked = !cellless && grid.failed === null && !singleCell(grid.selection.ranges)
	const sheet = grid.sheet
	const ranges = grid.selection.ranges
	const version = grid.state.version
	const engine = grid.engine

	useEffect(() => {
		void loadStatusItems()
	}, [])

	useEffect(() => {
		if (!asked) {
			return undefined
		}

		query.request({ sheet, ranges })

		return () => {
			query.cancel()
		}
		// A new version or the engine's results landing change what the cells show: asked again then too.
	}, [query, asked, sheet, ranges, version, engine])

	const summary = asked ? statusSummary(stats, items) : null
	const circular = circularStatus(grid.circular, sheet)
	// Excel's "Calculate": manual calculation left formulas waiting for Calculate Now.
	const calculate = grid.state.extensions?.calculation?.pending === true

	return (
		<ContextMenu>
			<ContextMenuTrigger className="flex h-6 shrink-0 items-center justify-end gap-4 border-t border-border bg-muted/40 px-3 text-xs text-muted-foreground tabular-nums">
				{/* Excel's status bar shows "Calculate" and names a circular reference at its left, apart from the summary. */}
				{calculate ? <span className={circular === null ? "mr-auto" : undefined}>{t("previewSheetCalculateStatus")}</span> : null}
				{circular === null ? null : (
					<span className="mr-auto">
						{circular === "" ? t("previewSheetCircularStatusElsewhere") : t("previewSheetCircularStatus", { cell: circular })}
					</span>
				)}
				{summary?.map(entry => (
					<span key={entry.item}>{t(ITEM_LABELS[entry.item], { value: entry.value })}</span>
				))}
			</ContextMenuTrigger>
			<ContextMenuContent>
				{STATUS_ITEMS.map(item => (
					<ContextMenuCheckboxItem
						key={item}
						checked={items.includes(item)}
						onCheckedChange={checked => {
							toggleStatusItem(item, checked)
						}}
					>
						{t(ITEM_NAMES[item])}
					</ContextMenuCheckboxItem>
				))}
			</ContextMenuContent>
		</ContextMenu>
	)
}
