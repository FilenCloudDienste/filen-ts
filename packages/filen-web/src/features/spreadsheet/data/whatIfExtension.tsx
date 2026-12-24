import { useEffect, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
	SCENARIO_MAX_CELLS,
	type SheetCellAt,
	type SheetCommand,
	type SheetFileKind,
	type SheetRange,
	type SheetRefusal,
	type SheetScenarios
} from "@filen/office/core/sheet"
import type { SheetGridModel, SheetGridState } from "@filen/office/react/sheet"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import type { WhatIfAction } from "@/features/spreadsheet/data/whatIf.logic"
import {
	DataTableDialog,
	GoalSeekDialog,
	GoalSeekStatusDialog,
	ScenarioEditDialog,
	ScenarioManagerDialog,
	type GoalSeekChoice
} from "@/features/spreadsheet/data/whatIfDialogs"
import { sheetLocaleOf } from "@/features/spreadsheet/formulaBar/sheetLocale"
import { refusalKey } from "@/features/spreadsheet/lib/sheetMessages.logic"
import { useRegionalLanguage } from "@/features/office/lib/regionalFormat"

// Data ▸ What-If Analysis in the sheet view (a workbook's): Goal Seek, whose answer is written into the changing cell
// behind its status (one history group: Cancel takes it back, OK makes it one undo step), Data Table over the
// selection, and the Scenario Manager (neither for an OpenDocument spreadsheet, whose scenarios are sheets of their
// own and which has no data-table formula).

export interface SheetWhatIfOptions {
	grid: SheetGridState
	kind: SheetFileKind
	canEdit: boolean
	// A text file (csv, tsv).
	text: boolean
}

type Open =
	| { readonly type: "goalSeek"; readonly active: SheetCellAt; readonly seeking: boolean }
	| {
			readonly type: "goalSeekStatus"
			readonly choice: GoalSeekChoice
			readonly found: boolean
			readonly result: number
	  }
	| { readonly type: "dataTable"; readonly range: SheetRange }
	| { readonly type: "scenarios"; readonly state: SheetScenarios }
	| { readonly type: "scenario"; readonly state: SheetScenarios; readonly index: number | null; readonly cells: readonly SheetCellAt[] }

// Closes the group a goal seek opened, if one is open: once, whichever way its status ends. `group` resolves to
// whether "begin" opened it; another's group is left alone.
async function endGroup(model: SheetGridModel, group: RefObject<Promise<boolean> | null>, action: "commit" | "rollback"): Promise<void> {
	const begun = group.current

	group.current = null

	try {
		if (begun !== null && (await begun)) {
			await model.group(action)
		}
	} catch {
		// The session failed or closed, its history with it.
	}
}

export function useSheetWhatIf({ grid, kind, canEdit, text }: SheetWhatIfOptions): SheetBodyExtension {
	const { t } = useTranslation("preview")
	const model = grid.model
	const locale = sheetLocaleOf(useRegionalLanguage())
	const [open, setOpen] = useState<Open | null>(null)
	const group = useRef<Promise<boolean> | null>(null)
	const live = useRef(false)
	const ods = kind === "ods" || kind === "ots"

	// A group left open would hold undo and redo.
	useEffect(() => {
		live.current = true

		return () => {
			live.current = false
			void endGroup(model, group, "rollback")
		}
	}, [model])

	function refused(refusal: SheetRefusal): void {
		toast.error(t(refusalKey(refusal, kind)), { id: refusal.reason })
	}

	function close(): void {
		setOpen(null)
	}

	// The refusal, already shown; null once the command ran.
	async function run(command: SheetCommand): Promise<SheetRefusal | null> {
		void model.intent()

		const result = await model.command(command, false)

		if (result.ok) {
			return null
		}

		refused(result.refusal)

		return result.refusal
	}

	// Writes a goal seek's answer in a history group of its own, open until the status closes: whatever joins it
	// meanwhile (a row fitted to the new value) is kept or taken back with it. Nothing is written outside the group.
	async function writeSought(command: SheetCommand): Promise<void> {
		if (model.getSnapshot().readOnly) {
			refused({ reason: "readOnly" })

			return
		}

		const begun = model.group("begin").then(result => {
			if (!result.ok) {
				refused(result.refusal)
			}

			return result.ok
		})

		group.current = begun

		// The view may have gone, and closed the group, while it opened.
		if (!(await begun) || group.current !== begun) {
			return
		}

		if ((await run(command)) !== null) {
			await endGroup(model, group, "rollback")
		}
	}

	async function openScenarios(): Promise<void> {
		const state = await model.session.query("scenario.list", { sheet: model.getSnapshot().sheet })

		if ("refused" in state) {
			refused(state.refused)
			close()

			return
		}

		setOpen({ type: "scenarios", state })
	}

	// One search at a time: a second submit would write a second value.
	async function seek(active: SheetCellAt, choice: GoalSeekChoice): Promise<void> {
		const sheet = model.getSnapshot().sheet

		setOpen({ type: "goalSeek", active, seeking: true })
		void model.intent()

		const answer = await model.session.query("whatIf.goalSeek", { sheet, ...choice })

		if (!live.current) {
			return
		}

		if ("refused" in answer) {
			refused(answer.refused)
			close()

			return
		}

		// As Excel's: the value is in the sheet while the status shows.
		await writeSought({ type: "whatIf.setValue", sheet, at: choice.input, value: answer.input })

		setOpen({ type: "goalSeekStatus", choice, found: answer.found, result: answer.result })
	}

	function start(action: WhatIfAction): void {
		const { selection } = model.getSnapshot()

		switch (action) {
			case "goalSeek":
				setOpen({ type: "goalSeek", active: selection.active, seeking: false })
				break
			case "dataTable": {
				const range = selection.ranges.length === 1 ? selection.ranges[0] : undefined

				if (range === undefined || range.endRow <= range.startRow || range.endCol <= range.startCol) {
					toast.error(t("previewSheetDataTableSelect"))

					return
				}

				setOpen({ type: "dataTable", range })
				break
			}
			case "scenarios":
				void openScenarios()
				break
		}
	}

	// What the cells hold now, as typed: a new scenario's values start from them.
	async function currentValues(cells: readonly SheetCellAt[]): Promise<string[]> {
		const sheet = model.getSnapshot().sheet

		return Promise.all(cells.map(cell => model.session.query("cell", { sheet, ...cell }).then(detail => detail.input)))
	}

	const sheet = grid.sheet
	let dialog = null

	switch (open?.type) {
		case "goalSeek":
			dialog = (
				<GoalSeekDialog
					sheets={grid.sheets}
					sheet={sheet}
					active={open.active}
					locale={locale}
					pending={open.seeking}
					onClose={close}
					onApply={choice => {
						if (!open.seeking) {
							// A session that fails mid-search leaves no form held pending, and no group open.
							seek(open.active, choice).catch(() => {
								close()
								void endGroup(model, group, "rollback")
							})
						}
					}}
				/>
			)
			break
		case "goalSeekStatus":
			dialog = (
				<GoalSeekStatusDialog
					formula={open.choice.formula}
					found={open.found}
					target={open.choice.target}
					result={open.result}
					locale={locale}
					onKeep={() => {
						close()
						void endGroup(model, group, "commit")
					}}
					onRevert={() => {
						close()
						void endGroup(model, group, "rollback")
					}}
				/>
			)
			break
		case "dataTable":
			dialog = (
				<DataTableDialog
					sheets={grid.sheets}
					sheet={sheet}
					range={open.range}
					onClose={close}
					onApply={(rowInput, colInput) => {
						close()
						void run({ type: "whatIf.dataTable", sheet, range: open.range, rowInput, colInput })
					}}
				/>
			)
			break
		case "scenarios":
			dialog = (
				<ScenarioManagerDialog
					state={open.state}
					onClose={close}
					onAdd={() => {
						const range = grid.selection.ranges[0]
						const cells: SheetCellAt[] = []

						if (
							range !== undefined &&
							(range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1) <= SCENARIO_MAX_CELLS
						) {
							for (let row = range.startRow; row <= range.endRow; row++) {
								for (let col = range.startCol; col <= range.endCol; col++) {
									cells.push({ row, col })
								}
							}
						}

						setOpen({ type: "scenario", state: open.state, index: null, cells })
					}}
					onEdit={index => {
						setOpen({ type: "scenario", state: open.state, index, cells: [] })
					}}
					onDelete={index => {
						void run({ type: "scenario.delete", sheet, index }).then(() => openScenarios())
					}}
					onShow={index => {
						void run({ type: "scenario.show", sheet, index }).then(() => openScenarios())
					}}
				/>
			)
			break
		case "scenario":
			dialog = (
				<ScenarioEditDialog
					sheets={grid.sheets}
					sheet={sheet}
					initial={open.index === null ? null : (open.state.scenarios[open.index] ?? null)}
					initialCells={open.cells}
					otherNames={open.state.scenarios.filter((_, index) => index !== open.index).map(scenario => scenario.name)}
					values={currentValues}
					onClose={() => {
						setOpen({ type: "scenarios", state: open.state })
					}}
					onApply={async scenario => {
						const refusal = await run({ type: "scenario.set", sheet, index: open.index, scenario })

						// Refused, the form stays to be corrected, unless its scenario is gone.
						if (refusal === null || refusal.detail === "scenarioMissing") {
							await openScenarios()
						}

						return refusal
					}}
				/>
			)
			break
		case undefined:
			break
	}

	return {
		id: "whatIf",
		dialogs: dialog,
		...(canEdit && !text && { ribbon: { whatIf: { run: start, scenarios: !ods, dataTable: !ods } } })
	}
}
