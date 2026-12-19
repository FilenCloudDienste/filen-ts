import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import type { SheetCommand, SheetSessionApi } from "@filen/office/core/sheet"
import type { SheetGridState } from "@filen/office/react/sheet"
import { ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu"
import type { PreviewKey } from "@/lib/i18n"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import { SheetSeriesDialog } from "@/features/spreadsheet/fill/seriesDialog"
import { SheetCustomListsDialog } from "@/features/spreadsheet/fill/customListsDialog"
import { loadCustomLists, useCustomLists } from "@/features/spreadsheet/fill/customLists"

const DIRECTIONS: readonly { readonly direction: "down" | "right" | "up" | "left"; readonly key: PreviewKey }[] = [
	{ direction: "down", key: "previewSheetFillDown" },
	{ direction: "right", key: "previewSheetFillRight" },
	{ direction: "up", key: "previewSheetFillUp" },
	{ direction: "left", key: "previewSheetFillLeft" }
]

// Filling from the grid's menu: Down, Right, Up and Left (as Ctrl+D and Ctrl+R), the Series dialog and the custom
// lists, as Excel's Home > Fill and Options offer them. The fill handle and the keys are the grid's own; the session
// steps through the custom lists as through the day and month names.
export function useSheetFill({
	grid,
	session,
	canEdit,
	run
}: {
	grid: SheetGridState
	session: SheetSessionApi
	canEdit: boolean
	run: (command: SheetCommand) => void
}): SheetBodyExtension {
	const { t } = useTranslation("preview")
	const [seriesOpen, setSeriesOpen] = useState(false)
	const [listsOpen, setListsOpen] = useState(false)
	const lists = useCustomLists(state => state.lists)

	useEffect(() => {
		if (canEdit) void loadCustomLists()
	}, [canEdit])

	useEffect(() => {
		session.configure({ fillLists: lists })
	}, [session, lists])

	return {
		id: "fill",
		...(canEdit && {
			ribbon: {
				fillSeries: () => {
					setSeriesOpen(true)
				},
				customLists: () => {
					setListsOpen(true)
				}
			}
		}),
		menuItems: canEdit ? (
			<ContextMenuSub>
				<ContextMenuSubTrigger>{t("previewSheetFill")}</ContextMenuSubTrigger>
				<ContextMenuSubContent>
					{DIRECTIONS.map(item => (
						<ContextMenuItem
							key={item.direction}
							onClick={() => {
								run({ type: "fill.copy", sheet: grid.sheet, ranges: grid.selection.ranges, direction: item.direction })
							}}
						>
							{t(item.key)}
						</ContextMenuItem>
					))}
					<ContextMenuItem
						onClick={() => {
							setSeriesOpen(true)
						}}
					>
						{t("previewSheetFillSeries")}
					</ContextMenuItem>
					<ContextMenuItem
						onClick={() => {
							setListsOpen(true)
						}}
					>
						{t("previewSheetFillCustomLists")}
					</ContextMenuItem>
				</ContextMenuSubContent>
			</ContextMenuSub>
		) : undefined,
		dialogs: (
			<>
				<SheetSeriesDialog
					open={seriesOpen && canEdit}
					grid={grid}
					run={run}
					onClose={() => {
						setSeriesOpen(false)
					}}
				/>
				<SheetCustomListsDialog
					open={listsOpen && canEdit}
					onClose={() => {
						setListsOpen(false)
					}}
				/>
			</>
		)
	}
}
