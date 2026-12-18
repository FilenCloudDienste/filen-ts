import { useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
	CF_NO_FORMAT,
	type SheetCfRuleChange,
	type SheetCfRuleEntry,
	type SheetCfRuleSpec,
	type SheetCommand,
	type SheetId,
	type SheetRefusal,
	type SheetSessionApi,
	type SheetValidationAlert,
	type SheetValidationRule
} from "@filen/office/core/sheet"
import {
	CF_BAR_DECORATOR,
	CF_ICON_DECORATOR,
	type SheetEntryCheck,
	type SheetGridExtension,
	type SheetGridHandle,
	type SheetGridModel,
	type SheetGridState,
	type SheetShortcut
} from "@filen/office/react/sheet"
import { ContextMenuItem } from "@/components/ui/context-menu"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import { useValidationAlert, type ValidationVerdict } from "@/features/spreadsheet/data/dvAlert"
import { NEW_RULE } from "@/features/spreadsheet/data/dvDialog.logic"
import { ValidationDialog } from "@/features/spreadsheet/data/dvDialog"
import { ValidationOverlay } from "@/features/spreadsheet/data/dvOverlay"
import { columnListKey, columnListShown, listCellKey, listShown } from "@/features/spreadsheet/data/dvOverlay.logic"
import { CF_STYLES, editorStart, type CfMenuAction, type CfQuick } from "@/features/spreadsheet/data/cf.logic"
import { CfManageDialog, CfQuickDialog, CfRuleDialog } from "@/features/spreadsheet/data/cfDialogs"
import { themeSwatchRows, type SheetSwatch } from "@/features/spreadsheet/toolbar/toolbar.logic"

// Conditional formatting and data validation in the sheet view: the grid draws the formats' bars and icons (the
// session evaluates the rules), a typed entry is checked against its cell's validation before it is written, a list
// validation's values open from beside the cell (or with Alt+Down; on another cell Alt+Down lists the column's
// entries), its input message shows under it, and the grid's menu opens the Data validation dialog. The ribbon's
// Conditional formatting menu adds rules to the selection (presets, quick dialogs, the rule editor), clears them and
// opens the rules manager.

// Where a typed entry goes once checked: the session's answer, then the user's for an alert.
export async function checkEntry(
	session: SheetSessionApi,
	entry: SheetEntryCheck,
	ask: (alert: SheetValidationAlert) => Promise<ValidationVerdict>
): Promise<ValidationVerdict> {
	let alert: SheetValidationAlert | null

	try {
		alert = await session.query("validation.check", { sheet: entry.sheet, row: entry.row, col: entry.col, input: entry.text })
	} catch {
		// The session failed (a "failed" event says so): the entry goes on to be refused there.
		return "commit"
	}

	return alert === null ? "commit" : ask(alert)
}

export function useSheetConditional({
	grid,
	model,
	gridRef,
	session,
	canEdit,
	text,
	run
}: {
	grid: SheetGridState
	model: SheetGridModel
	gridRef: RefObject<SheetGridHandle | null>
	session: SheetSessionApi
	canEdit: boolean
	// A text file (csv, tsv): it holds no formats or validations.
	text: boolean
	run: (command: SheetCommand) => void
}): SheetBodyExtension {
	const { t } = useTranslation("preview")
	const alerts = useValidationAlert(gridRef, grid.editing !== null)
	const [rule, setRule] = useState<SheetValidationRule | null>(null)
	// The cell whose list validation's values are open (dvOverlay.listCellKey).
	const [openList, setOpenList] = useState<string | null>(null)
	const [quick, setQuick] = useState<CfQuick | null>(null)
	const [editing, setEditing] = useState<{ readonly rule: SheetCfRuleSpec; readonly isNew: boolean } | null>(null)
	// The rules manager's rules, with the sheet and active cell they were listed for (their ids are positions there).
	const [managed, setManaged] = useState<{
		readonly rules: readonly SheetCfRuleEntry[]
		readonly sheet: SheetId
		readonly at: { readonly row: number; readonly col: number }
	} | null>(null)
	const [theme, setTheme] = useState<SheetSwatch[][] | null>(null)
	const { sheet, selection } = grid
	const checking = canEdit && !text
	const gridExtension: SheetGridExtension = {
		id: "conditional",
		decorators: [CF_BAR_DECORATOR, CF_ICON_DECORATOR],
		// Asked before a typed entry is written.
		entry: entry => (checking ? checkEntry(session, entry, alerts.ask) : "commit")
	}

	function openDialog(): void {
		const { row, col } = selection.active

		session.query("validation.rule", { sheet, row, col }).then(
			found => {
				setRule(found ?? NEW_RULE)
			},
			() => undefined
		)
	}

	// The dialog shows a refused rule itself, so the model's toast stays quiet.
	async function apply(next: SheetValidationRule): Promise<SheetRefusal | null> {
		void model.intent()

		const result = await model.command(
			{ type: "validation.set", sheet, ranges: selection.ranges, rule: next, at: selection.active },
			false
		)

		return result.ok ? null : result.refusal
	}

	// The dialog closes on Clear all, so a refusal toasts through the model's handler.
	function clear(): void {
		void model.intent()
		void model.command({ type: "validation.set", sheet, ranges: selection.ranges, rule: null, at: selection.active })
	}

	// The workbook's theme colours for the rule dialogs' pickers, asked once.
	function loadTheme(): void {
		if (theme !== null) return

		session.query("format.choices", {}).then(
			choices => {
				setTheme(themeSwatchRows(choices.themeColors))
			},
			() => undefined
		)
	}

	// The rule dialogs show a refused rule themselves, so the model's toast stays quiet.
	async function addRule(rule: SheetCfRuleSpec): Promise<SheetRefusal | null> {
		void model.intent()

		const result = await model.command(
			{ type: "conditionalFormat.add", sheet, ranges: selection.ranges, rule, at: selection.active },
			false
		)

		return result.ok ? null : result.refusal
	}

	async function manageRules(rules: readonly SheetCfRuleChange[]): Promise<SheetRefusal | null> {
		if (managed === null) return null

		void model.intent()

		const result = await model.command({ type: "conditionalFormat.manage", sheet: managed.sheet, rules, at: managed.at }, false)

		return result.ok ? null : result.refusal
	}

	function conditionalFormat(action: CfMenuAction): void {
		switch (action.kind) {
			case "quick":
				setQuick(action.quick)
				break
			case "apply":
				void model.intent()
				void model.command({
					type: "conditionalFormat.add",
					sheet,
					ranges: selection.ranges,
					rule: action.rule,
					at: selection.active
				})
				break
			case "newRule":
				loadTheme()
				setEditing({ rule: editorStart("cellIs", CF_STYLES[0]?.format ?? CF_NO_FORMAT), isNew: true })
				break
			case "clear":
				void model.intent()
				void model.command({ type: "conditionalFormat.clear", sheet, ranges: action.sheet ? null : selection.ranges })
				break
			case "manage": {
				const at = selection.active

				loadTheme()
				// Rules that do not read are not offered for editing (the manager would write them away).
				session.query("conditionalFormat.rules", { sheet, at }).then(
					found => {
						if (found === null) toast.error(t("previewSheetCfManageUnreadable"), { id: "cfManage" })
						else setManaged({ rules: found.rules, sheet, at })
					},
					() => {
						toast.error(t("previewSheetCfManageFailed"), { id: "cfManage" })
					}
				)
				break
			}
		}
	}

	// Alt+Down on a cell with a list validation opens its values, on another cell the column's entries (Excel's
	// AutoComplete list); a filter header's menu takes it first.
	function shortcut(key: SheetShortcut): boolean {
		if (key !== "openDropdown") return false

		const { row, col } = selection.active

		if (!text && listShown(grid, canEdit)) setOpenList(listCellKey(sheet, row, col))
		else if (columnListShown(grid, canEdit)) setOpenList(columnListKey(sheet, row, col))
		else return false

		return true
	}

	return {
		id: "conditional",
		grid: gridExtension,
		shortcut,
		overlay: (
			<ValidationOverlay
				grid={grid}
				gridRef={gridRef}
				session={session}
				canEdit={canEdit}
				run={run}
				openList={openList}
				onOpenList={setOpenList}
			/>
		),
		...(checking && {
			ribbon: { dataValidation: openDialog, conditionalFormat },
			menuItems: (
				<ContextMenuItem
					data-sheet-menu="validation"
					onClick={openDialog}
				>
					{t("previewSheetDataValidation")}
				</ContextMenuItem>
			)
		}),
		dialogs: (
			<>
				{alerts.dialog}
				<ValidationDialog
					rule={rule}
					kind={model.kind}
					onClose={() => {
						setRule(null)
					}}
					onApply={apply}
					onClear={clear}
				/>
				<CfQuickDialog
					quick={quick}
					kind={model.kind}
					onClose={() => {
						setQuick(null)
					}}
					onApply={addRule}
					onCustom={rule => {
						loadTheme()
						setEditing({ rule, isNew: true })
					}}
				/>
				<CfRuleDialog
					editing={editing}
					kind={model.kind}
					theme={theme ?? []}
					onClose={() => {
						setEditing(null)
					}}
					onApply={addRule}
				/>
				<CfManageDialog
					rules={managed?.rules ?? null}
					selection={selection.ranges}
					kind={model.kind}
					theme={theme ?? []}
					onClose={() => {
						setManaged(null)
					}}
					onApply={manageRules}
				/>
			</>
		)
	}
}
