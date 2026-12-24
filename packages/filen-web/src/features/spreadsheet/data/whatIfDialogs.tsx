import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { cn } from "@filen/shared"
import {
	cellName,
	type SheetCellAt,
	type SheetId,
	type SheetLocale,
	type SheetRange,
	type SheetRefusal,
	type SheetScenario,
	type SheetScenarioInput,
	type SheetScenarios,
	type SheetSummary
} from "@filen/office/core/sheet"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { FIELD_CONTROL_CLASS } from "@/components/ui/surface"
import { Check } from "@/features/spreadsheet/data/dataToolsDialogs"
import { cellsText, scenarioNameTaken, shownNumber, typedCell, typedCells, typedNumber } from "@/features/spreadsheet/data/whatIf.logic"

// Excel's What-If Analysis dialogs (Data tab): Goal Seek and its status, Data Table, and the Scenario Manager with its
// Add / Edit Scenario and Scenario Values steps.

const TEXTAREA_CLASS = cn("w-full resize-y px-2.5 py-1.5 text-base leading-5 md:text-sm", FIELD_CONTROL_CLASS)

function CellField({
	id,
	label,
	value,
	invalid,
	onChange
}: {
	id: string
	label: string
	value: string
	invalid: boolean
	onChange: (value: string) => void
}) {
	return (
		<div className="flex flex-col gap-2">
			<Label htmlFor={id}>{label}</Label>
			<Input
				id={id}
				className="leading-5"
				value={value}
				aria-invalid={invalid}
				onChange={event => {
					onChange(event.target.value)
				}}
			/>
		</div>
	)
}

export interface GoalSeekChoice {
	readonly formula: SheetCellAt
	readonly target: number
	readonly input: SheetCellAt
}

export function GoalSeekDialog({
	sheets,
	sheet,
	active,
	locale,
	pending,
	onClose,
	onApply
}: {
	sheets: readonly SheetSummary[]
	sheet: SheetId
	active: SheetCellAt
	locale: SheetLocale
	// The search and its write run: the form takes no second submit.
	pending: boolean
	onClose: () => void
	onApply: (choice: GoalSeekChoice) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [formulaText, setFormulaText] = useState(() => cellName(active.row, active.col))
	const [targetText, setTargetText] = useState("")
	const [inputText, setInputText] = useState("")
	const formula = typedCell(formulaText, sheets, sheet)
	const target = typedNumber(targetText, locale)
	const input = typedCell(inputText, sheets, sheet)

	return (
		<FormDialog
			open
			pending={pending}
			title={t("previewSheetGoalSeekTitle")}
			description={t("previewSheetGoalSeekBody")}
			submitLabel={t("previewSheetGoalSeekApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={formula !== null && target !== null && input !== null}
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				if (!pending && formula !== null && target !== null && input !== null) {
					onApply({ formula, target, input })
				}
			}}
		>
			<div className="flex flex-col gap-3">
				<CellField
					id={`${id}-set`}
					label={t("previewSheetGoalSeekSetCell")}
					value={formulaText}
					invalid={formulaText.trim() !== "" && formula === null}
					onChange={setFormulaText}
				/>
				<CellField
					id={`${id}-to`}
					label={t("previewSheetGoalSeekToValue")}
					value={targetText}
					invalid={targetText.trim() !== "" && target === null}
					onChange={setTargetText}
				/>
				<CellField
					id={`${id}-by`}
					label={t("previewSheetGoalSeekByChanging")}
					value={inputText}
					invalid={inputText.trim() !== "" && input === null}
					onChange={setInputText}
				/>
			</div>
		</FormDialog>
	)
}

// Goal Seek's status, the value it found already in the sheet: OK keeps it, Cancel takes it back.
export function GoalSeekStatusDialog({
	formula,
	found,
	target,
	result,
	locale,
	onKeep,
	onRevert
}: {
	formula: SheetCellAt
	found: boolean
	target: number
	result: number
	locale: SheetLocale
	onKeep: () => void
	onRevert: () => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const cell = cellName(formula.row, formula.col)

	return (
		<Dialog
			open
			onOpenChange={next => {
				if (!next) {
					onRevert()
				}
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("previewSheetGoalSeekStatusTitle")}</DialogTitle>
					<DialogDescription>
						{found ? t("previewSheetGoalSeekFound", { cell }) : t("previewSheetGoalSeekNotFound", { cell })}
					</DialogDescription>
				</DialogHeader>
				<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
					<dt className="text-muted-foreground">{t("previewSheetGoalSeekTarget")}</dt>
					<dd className="tabular-nums">{shownNumber(target, locale)}</dd>
					<dt className="text-muted-foreground">{t("previewSheetGoalSeekCurrent")}</dt>
					<dd className="tabular-nums">{shownNumber(result, locale)}</dd>
				</dl>
				<DialogFooter>
					<Button
						type="button"
						variant="outline"
						onClick={onRevert}
					>
						{t("common:cancel")}
					</Button>
					<Button
						type="button"
						onClick={onKeep}
					>
						{t("previewSheetGoalSeekKeep")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}

export function DataTableDialog({
	sheets,
	sheet,
	range,
	onClose,
	onApply
}: {
	sheets: readonly SheetSummary[]
	sheet: SheetId
	range: SheetRange
	onClose: () => void
	onApply: (rowInput: SheetCellAt | null, colInput: SheetCellAt | null) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [rowText, setRowText] = useState("")
	const [colText, setColText] = useState("")
	const rowInput = typedCell(rowText, sheets, sheet)
	const colInput = typedCell(colText, sheets, sheet)
	const rowValid = rowText.trim() === "" || rowInput !== null
	const colValid = colText.trim() === "" || colInput !== null

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetDataTableTitle")}
			description={t("previewSheetDataTableBody", {
				range: `${cellName(range.startRow, range.startCol)}:${cellName(range.endRow, range.endCol)}`
			})}
			submitLabel={t("previewSheetDataTableApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={rowValid && colValid && (rowInput !== null || colInput !== null)}
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()
				onApply(rowInput, colInput)
			}}
		>
			<div className="flex flex-col gap-3">
				<CellField
					id={`${id}-row`}
					label={t("previewSheetDataTableRowInput")}
					value={rowText}
					invalid={!rowValid}
					onChange={setRowText}
				/>
				<CellField
					id={`${id}-col`}
					label={t("previewSheetDataTableColumnInput")}
					value={colText}
					invalid={!colValid}
					onChange={setColText}
				/>
			</div>
		</FormDialog>
	)
}

// The scenarios the manager lists: on a protected sheet a hidden one is left out, as Excel leaves it.
function listed(state: SheetScenarios): { readonly scenario: SheetScenario; readonly index: number }[] {
	return state.scenarios.flatMap((scenario, index) => (state.protected && scenario.hidden ? [] : [{ scenario, index }]))
}

export function ScenarioManagerDialog({
	state,
	onAdd,
	onEdit,
	onDelete,
	onShow,
	onClose
}: {
	state: SheetScenarios
	onAdd: () => void
	onEdit: (index: number) => void
	onDelete: (index: number) => void
	onShow: (index: number) => void
	onClose: () => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const shown = listed(state)
	const [chosen, setChosen] = useState<number | null>(() => (state.current >= 0 ? state.current : (shown[0]?.index ?? null)))
	const selected = shown.find(entry => entry.index === chosen) ?? shown[0]
	const locked = selected !== undefined && selected.scenario.locked && state.protected

	return (
		<Dialog
			open
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
		>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>{t("previewSheetScenarioManagerTitle")}</DialogTitle>
					<DialogDescription>{t("previewSheetScenarioManagerBody")}</DialogDescription>
				</DialogHeader>
				<div className="flex flex-col gap-3 sm:flex-row">
					<div
						role="listbox"
						aria-label={t("previewSheetScenarioList")}
						className="flex max-h-48 min-h-24 flex-1 scrollbar-gutter-stable flex-col gap-1 overflow-y-auto rounded-xl border p-2"
					>
						{shown.length === 0 ? <p className="text-sm text-muted-foreground">{t("previewSheetScenarioNone")}</p> : null}
						{shown.map(({ scenario, index }) => (
							<button
								key={index}
								type="button"
								role="option"
								aria-selected={selected?.index === index}
								className="truncate rounded-md px-2 py-1 text-left text-sm aria-selected:bg-accent"
								onClick={() => {
									setChosen(index)
								}}
								onDoubleClick={() => {
									onShow(index)
								}}
							>
								{scenario.name}
							</button>
						))}
					</div>
					<div className="flex flex-row flex-wrap gap-2 sm:flex-col">
						<Button
							type="button"
							variant="outline"
							onClick={onAdd}
						>
							{t("previewSheetScenarioAdd")}
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={selected === undefined || locked}
							onClick={() => {
								if (selected !== undefined) {
									onEdit(selected.index)
								}
							}}
						>
							{t("previewSheetScenarioEdit")}
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={selected === undefined || locked}
							onClick={() => {
								if (selected !== undefined) {
									onDelete(selected.index)
								}
							}}
						>
							{t("previewSheetScenarioDelete")}
						</Button>
					</div>
				</div>
				{selected === undefined ? null : (
					<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
						<dt className="text-muted-foreground">{t("previewSheetScenarioChangingCells")}</dt>
						<dd className="break-all">{cellsText(selected.scenario.cells)}</dd>
						<dt className="text-muted-foreground">{t("previewSheetScenarioComment")}</dt>
						<dd className="break-words whitespace-pre-wrap">{selected.scenario.comment}</dd>
					</dl>
				)}
				<DialogFooter>
					<Button
						type="button"
						variant="outline"
						onClick={onClose}
					>
						{t("common:close")}
					</Button>
					<Button
						type="button"
						disabled={selected === undefined}
						onClick={() => {
							if (selected !== undefined) {
								onShow(selected.index)
							}
						}}
					>
						{t("previewSheetScenarioShow")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}

// Add / Edit Scenario, then its values: the first step names the changing cells, `values` reads what they hold now
// (a new scenario starts from them, as Excel's does), the second takes a value for each. A refused save keeps the form,
// on the step that corrects it.
export function ScenarioEditDialog({
	sheets,
	sheet,
	initial,
	initialCells,
	otherNames,
	values,
	onClose,
	onApply
}: {
	sheets: readonly SheetSummary[]
	sheet: SheetId
	// The scenario edited; null to add one.
	initial: SheetScenario | null
	// A new scenario's changing cells: the selection.
	initialCells: readonly SheetCellAt[]
	// The sheet's other scenarios' names.
	otherNames: readonly string[]
	values: (cells: readonly SheetCellAt[]) => Promise<string[]>
	onClose: () => void
	// Resolves with the refusal, already shown; null once saved.
	onApply: (scenario: SheetScenarioInput) => Promise<SheetRefusal | null>
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [name, setName] = useState(initial?.name ?? "")
	const [cellsInput, setCellsInput] = useState(() => cellsText(initial?.cells ?? initialCells))
	const [comment, setComment] = useState(initial?.comment ?? "")
	const [locked, setLocked] = useState(initial?.locked ?? true)
	const [hidden, setHidden] = useState(initial?.hidden ?? false)
	const [step, setStep] = useState<{ readonly cells: readonly SheetCellAt[]; readonly values: readonly string[] } | null>(null)
	// Each value typed, by its cell's name: kept when the first step seeds the values again.
	const [typed, setTyped] = useState<Readonly<Record<string, string>>>({})
	const [pending, setPending] = useState(false)
	const cells = typedCells(cellsInput, sheets, sheet)
	const nameTaken = scenarioNameTaken(name, otherNames)

	async function save(scenario: SheetScenarioInput): Promise<void> {
		setPending(true)

		const refusal = await onApply(scenario).catch(() => null)

		setPending(false)

		switch (refusal?.detail) {
			case "scenarioName":
			case "scenarioCells":
			case "scenarioFormula":
				setStep(null)
				break
		}
	}

	if (step !== null) {
		const entries = step.cells.map((cell, index) => {
			const key = cellName(cell.row, cell.col)
			const seeded = step.values[index] ?? ""

			// By the seeded value, so the field is not swapped while its text is typed.
			return { key, value: typed[key] ?? seeded, multiline: /[\r\n]/.test(seeded) }
		})

		return (
			<FormDialog
				open
				pending={pending}
				title={t("previewSheetScenarioValuesTitle")}
				description={t("previewSheetScenarioValuesBody")}
				submitLabel={t("previewSheetScenarioSave")}
				cancelLabel={t("common:cancel")}
				canSubmit
				onOpenChange={next => {
					if (!next) {
						onClose()
					}
				}}
				onSubmit={event => {
					event.preventDefault()

					if (!pending) {
						void save({
							name: name.trim(),
							comment,
							locked,
							hidden,
							cells: step.cells,
							values: entries.map(entry => entry.value)
						})
					}
				}}
			>
				<div className="flex max-h-[50dvh] flex-col gap-2 overflow-y-auto">
					{entries.map(({ key, value, multiline }, index) => (
						<div
							key={key}
							className="grid grid-cols-[4rem_1fr] items-center gap-2"
						>
							<Label htmlFor={`${id}-value-${String(index)}`}>{key}</Label>
							{multiline ? (
								<textarea
									id={`${id}-value-${String(index)}`}
									value={value}
									rows={2}
									className={TEXTAREA_CLASS}
									onChange={event => {
										setTyped({ ...typed, [key]: event.target.value })
									}}
								/>
							) : (
								<Input
									id={`${id}-value-${String(index)}`}
									className="leading-5"
									value={value}
									onChange={event => {
										setTyped({ ...typed, [key]: event.target.value })
									}}
								/>
							)}
						</div>
					))}
				</div>
			</FormDialog>
		)
	}

	return (
		<FormDialog
			open
			pending={false}
			title={initial === null ? t("previewSheetScenarioAddTitle") : t("previewSheetScenarioEditTitle")}
			submitLabel={t("previewSheetScenarioNext")}
			cancelLabel={t("common:cancel")}
			canSubmit={name.trim() !== "" && !nameTaken && cells !== null}
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				if (cells === null || nameTaken) {
					return
				}

				// Kept values for the cells the scenario had; what the others hold now for the rest.
				void values(cells).then(current => {
					setStep({
						cells,
						values: cells.map(
							(cell, index) =>
								initial?.cells.find(known => known.row === cell.row && known.col === cell.col)?.value ??
								current[index] ??
								""
						)
					})
				})
			}}
		>
			<div className="flex flex-col gap-3">
				<CellField
					id={`${id}-name`}
					label={t("previewSheetScenarioName")}
					value={name}
					invalid={nameTaken}
					onChange={setName}
				/>
				{nameTaken ? <p className="text-sm text-destructive">{t("previewSheetScenarioNameInvalid")}</p> : null}
				<CellField
					id={`${id}-cells`}
					label={t("previewSheetScenarioChangingCells")}
					value={cellsInput}
					invalid={cellsInput.trim() !== "" && cells === null}
					onChange={setCellsInput}
				/>
				{cellsInput.trim() !== "" && cells === null ? (
					<p className="text-sm text-destructive">{t("previewSheetScenarioCellsInvalid")}</p>
				) : null}
				<div className="flex flex-col gap-2">
					<Label htmlFor={`${id}-comment`}>{t("previewSheetScenarioComment")}</Label>
					<textarea
						id={`${id}-comment`}
						value={comment}
						rows={3}
						className={TEXTAREA_CLASS}
						onChange={event => {
							setComment(event.target.value)
						}}
					/>
				</div>
				<div
					role="group"
					aria-label={t("previewSheetScenarioProtection")}
					className="flex flex-col gap-2"
				>
					<Label>{t("previewSheetScenarioProtection")}</Label>
					<Check
						id={`${id}-locked`}
						label={t("previewSheetScenarioPreventChanges")}
						checked={locked}
						onChange={setLocked}
					/>
					<Check
						id={`${id}-hidden`}
						label={t("previewSheetScenarioHide")}
						checked={hidden}
						onChange={setHidden}
					/>
				</div>
			</div>
		</FormDialog>
	)
}
