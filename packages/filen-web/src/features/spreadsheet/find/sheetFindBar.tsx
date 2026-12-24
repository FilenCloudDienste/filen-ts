import { useEffect, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { SlidersHorizontalIcon } from "lucide-react"
import { cellName, type SheetQueryRequest } from "@filen/office/core/sheet"
import type { SheetGridHandle, SheetGridModel } from "@filen/office/react/sheet"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { DocxFindField } from "@/features/preview/components/docxToolbar"
import { setSheetFindStep, useSheetFindOpen } from "@/features/spreadsheet/find/findState"
import { FIND_FIELDS, useSheetFind, type SheetFindOptions } from "@/features/spreadsheet/find/useSheetFind"
import { useGridFields } from "@/features/spreadsheet/hooks/useGridFields"

// The find bar (Mod+F; Mod+H with the replace field): the document editor's find field, with Excel's find options
// beside it (match entire cell contents, the format of a chosen cell, within the sheet or the workbook, search by rows
// or by columns, look in values, formulas, notes or comments). A row of its own under the toolbar, at its end, while
// it is open.

const LOOK_IN: readonly SheetQueryRequest<"find">["lookIn"][] = ["values", "formulas", "notes", "comments"]
export function SheetFindBar({
	model,
	gridRef,
	canEdit
}: {
	model: SheetGridModel
	gridRef: RefObject<SheetGridHandle | null>
	canEdit: boolean
}) {
	const open = useSheetFindOpen(model)

	if (open === null) {
		return null
	}

	return (
		<OpenFindBar
			// A Mod+H while finding opens the replace field: the field starts again with it.
			key={open.mode}
			model={model}
			gridRef={gridRef}
			canEdit={canEdit}
			mode={open.mode}
			focus={open.focus}
		/>
	)
}

function OpenFindBar({
	model,
	gridRef,
	canEdit,
	mode,
	focus
}: {
	model: SheetGridModel
	gridRef: RefObject<SheetGridHandle | null>
	canEdit: boolean
	mode: "find" | "replace"
	focus: number
}) {
	const { t } = useTranslation("preview")
	const grid = useGridFields(model, FIND_FIELDS)
	// Replacing looks in formulas, as Excel's Replace does.
	const [options, setOptions] = useState<SheetFindOptions>({
		wholeCell: false,
		lookIn: mode === "replace" ? "formulas" : "values",
		within: "sheet",
		byColumns: false,
		format: null
	})
	const find = useSheetFind({ grid, gridRef, canEdit, options })

	// Shift+F4 from the grid steps these matches.
	useEffect(() =>
		setSheetFindStep(model, direction => {
			if (find.count === 0) {
				return false
			}

			find.step(direction)

			return true
		})
	)

	return (
		<div
			role="search"
			aria-label={t("previewSheetFindBar")}
			// Escape on one of its buttons gives the cells the focus (onRibbonEscape), as in the other editors' ribbons.
			data-office-pane
			className="flex shrink-0 items-center justify-end gap-1 overflow-x-auto border-b border-border px-2 py-1"
		>
			<DocxFindField
				find={find}
				focus={focus}
				replaceOpen={mode === "replace"}
				replaceAction="sheet.replace"
				onClosed={() => undefined}
			/>
			<DropdownMenu>
				<Tooltip>
					<TooltipTrigger
						render={
							<DropdownMenuTrigger
								render={
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label={t("previewSheetFindOptions")}
									>
										<SlidersHorizontalIcon />
									</Button>
								}
							/>
						}
					/>
					<TooltipContent>{t("previewSheetFindOptions")}</TooltipContent>
				</Tooltip>
				<DropdownMenuContent align="end">
					<DropdownMenuCheckboxItem
						checked={options.wholeCell}
						onCheckedChange={checked => {
							setOptions({ ...options, wholeCell: checked })
						}}
					>
						{t("previewSheetFindWholeCell")}
					</DropdownMenuCheckboxItem>
					{/* Excel's "Choose Format From Cell": the active cell's format, taken once when checked. */}
					<DropdownMenuCheckboxItem
						checked={options.format !== null}
						onCheckedChange={checked => {
							if (!checked) {
								setOptions(current => ({ ...current, format: null }))

								return
							}

							const { sheet, selection } = model.getSnapshot()
							const cell = { sheet, row: selection.active.row, col: selection.active.col }

							void model.session.query("find.format", cell).then(
								key => {
									if (key !== null) {
										setOptions(current => ({ ...current, format: { cell, key } }))
									}
								},
								() => undefined
							)
						}}
					>
						{options.format === null
							? t("previewSheetFindFormat")
							: t("previewSheetFindFormatOf", { cell: cellName(options.format.cell.row, options.format.cell.col) })}
					</DropdownMenuCheckboxItem>
					<DropdownMenuSeparator />
					<DropdownMenuGroup>
						<DropdownMenuLabel>{t("previewSheetFindWithin")}</DropdownMenuLabel>
						<DropdownMenuRadioGroup
							value={options.within}
							onValueChange={(value: string) => {
								setOptions({ ...options, within: value === "workbook" ? "workbook" : "sheet" })
							}}
						>
							<DropdownMenuRadioItem value="sheet">{t("previewSheetFindWithinSheet")}</DropdownMenuRadioItem>
							<DropdownMenuRadioItem value="workbook">{t("previewSheetFindWithinWorkbook")}</DropdownMenuRadioItem>
						</DropdownMenuRadioGroup>
					</DropdownMenuGroup>
					<DropdownMenuSeparator />
					<DropdownMenuGroup>
						<DropdownMenuLabel>{t("previewSheetFindSearch")}</DropdownMenuLabel>
						<DropdownMenuRadioGroup
							value={options.byColumns ? "columns" : "rows"}
							onValueChange={(value: string) => {
								setOptions({ ...options, byColumns: value === "columns" })
							}}
						>
							<DropdownMenuRadioItem value="rows">{t("previewSheetFindByRows")}</DropdownMenuRadioItem>
							<DropdownMenuRadioItem value="columns">{t("previewSheetFindByColumns")}</DropdownMenuRadioItem>
						</DropdownMenuRadioGroup>
					</DropdownMenuGroup>
					<DropdownMenuSeparator />
					<DropdownMenuGroup>
						<DropdownMenuLabel>{t("previewSheetFindLookIn")}</DropdownMenuLabel>
						<DropdownMenuRadioGroup
							value={options.lookIn}
							onValueChange={(value: string) => {
								setOptions({ ...options, lookIn: LOOK_IN.find(entry => entry === value) ?? "values" })
							}}
						>
							{/* Replace looks in what was typed: Excel's Replace offers Formulas alone. */}
							{mode === "replace" ? null : (
								<DropdownMenuRadioItem value="values">{t("previewSheetFindLookInValues")}</DropdownMenuRadioItem>
							)}
							<DropdownMenuRadioItem value="formulas">{t("previewSheetFindLookInFormulas")}</DropdownMenuRadioItem>
							{mode === "replace" ? null : (
								<>
									<DropdownMenuRadioItem value="notes">{t("previewSheetFindLookInNotes")}</DropdownMenuRadioItem>
									<DropdownMenuRadioItem value="comments">{t("previewSheetFindLookInComments")}</DropdownMenuRadioItem>
								</>
							)}
						</DropdownMenuRadioGroup>
					</DropdownMenuGroup>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	)
}
