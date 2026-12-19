import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { XIcon } from "lucide-react"
import {
	CONSOLIDATE_FUNCTIONS,
	SUBTOTAL_FUNCTIONS,
	cellName,
	columnName,
	rangeName,
	type ConsolidateFunction,
	type SheetId,
	type SheetRange,
	type SheetSummary
} from "@filen/office/core/sheet"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Check } from "@/features/spreadsheet/data/dataToolsDialogs"
import { referenceText, resolveReference, sameReference, type SheetReference } from "@/features/spreadsheet/data/dataSummary.logic"
import { parseNameBox } from "@/features/spreadsheet/lib/nameBox.logic"

// Excel's Subtotal, Consolidate and Advanced Filter dialogs (Data tab).

type SummaryKey =
	| "previewSheetSummarySum"
	| "previewSheetSummaryCount"
	| "previewSheetSummaryAverage"
	| "previewSheetSummaryMax"
	| "previewSheetSummaryMin"
	| "previewSheetSummaryProduct"
	| "previewSheetSummaryCountNumbers"
	| "previewSheetSummaryStdDev"
	| "previewSheetSummaryStdDevP"
	| "previewSheetSummaryVar"
	| "previewSheetSummaryVarP"

// The functions in the dialogs' order; SUBTOTAL's numbers and Consolidate's names side by side.
const SUMMARY_KEYS: readonly SummaryKey[] = [
	"previewSheetSummarySum",
	"previewSheetSummaryCount",
	"previewSheetSummaryAverage",
	"previewSheetSummaryMax",
	"previewSheetSummaryMin",
	"previewSheetSummaryProduct",
	"previewSheetSummaryCountNumbers",
	"previewSheetSummaryStdDev",
	"previewSheetSummaryStdDevP",
	"previewSheetSummaryVar",
	"previewSheetSummaryVarP"
]

// The most columns the Subtotal dialog lists.
const MAX_LISTED = 256

function FunctionSelect({ label, value, onChange }: { label: string; value: number; onChange: (index: number) => void }) {
	const { t } = useTranslation("preview")
	const items = SUMMARY_KEYS.map((key, index) => ({ value: String(index), label: t(key) }))

	return (
		<Select
			items={items}
			value={String(value)}
			onValueChange={(next: string | null) => {
				const index = Number(next)

				onChange(Number.isInteger(index) && index >= 0 && index < SUMMARY_KEYS.length ? index : 0)
			}}
		>
			<SelectTrigger
				aria-label={label}
				className="w-full"
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent data-preview-surface>
				<SelectGroup>
					{items.map(item => (
						<SelectItem
							key={item.value}
							value={item.value}
						>
							{item.label}
						</SelectItem>
					))}
				</SelectGroup>
			</SelectContent>
		</Select>
	)
}

export interface SubtotalChoice {
	readonly groupBy: number
	readonly fn: number
	readonly columns: number[]
	readonly replace: boolean
}

export function SubtotalDialog({
	range,
	names,
	onClose,
	onApply,
	onRemoveAll
}: {
	// The list, its first row the headers.
	range: SheetRange
	names: ReadonlyMap<number, string>
	onClose: () => void
	onApply: (choice: SubtotalChoice) => void
	onRemoveAll: () => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const listed: number[] = []

	for (let col = range.startCol; col <= Math.min(range.endCol, range.startCol + MAX_LISTED - 1); col++) {
		listed.push(col)
	}

	const [groupBy, setGroupBy] = useState(range.startCol)
	const [fn, setFn] = useState(0)
	// Excel checks the last column.
	const [columns, setColumns] = useState<ReadonlySet<number>>(() => new Set([listed[listed.length - 1] ?? range.startCol]))
	const [replace, setReplace] = useState(true)

	function label(col: number): string {
		const name = names.get(col)

		return name !== undefined && name !== "" ? name : t("previewSheetSortColumnName", { name: columnName(col) })
	}

	const columnItems = listed.map(col => ({ value: String(col), label: label(col) }))

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetSubtotalTitle")}
			description={t("previewSheetSubtotalBody")}
			submitLabel={t("previewSheetSubtotalApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={columns.size > 0}
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()
				onApply({
					groupBy,
					fn: SUBTOTAL_FUNCTIONS[fn] ?? 9,
					columns: [...columns].sort((a, b) => a - b),
					replace
				})
			}}
		>
			<div className="flex flex-col gap-3">
				<div className="flex flex-col gap-2">
					<Label>{t("previewSheetSubtotalGroupBy")}</Label>
					<Select
						items={columnItems}
						value={String(groupBy)}
						onValueChange={(next: string | null) => {
							const col = Number(next)

							setGroupBy(listed.includes(col) ? col : range.startCol)
						}}
					>
						<SelectTrigger
							aria-label={t("previewSheetSubtotalGroupBy")}
							className="w-full"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent data-preview-surface>
							<SelectGroup>
								{columnItems.map(item => (
									<SelectItem
										key={item.value}
										value={item.value}
									>
										{item.label}
									</SelectItem>
								))}
							</SelectGroup>
						</SelectContent>
					</Select>
				</div>
				<div className="flex flex-col gap-2">
					<Label>{t("previewSheetSubtotalFunction")}</Label>
					<FunctionSelect
						label={t("previewSheetSubtotalFunction")}
						value={fn}
						onChange={setFn}
					/>
				</div>
				<div
					role="group"
					aria-label={t("previewSheetSubtotalColumns")}
					className="flex flex-col gap-2"
				>
					<Label>{t("previewSheetSubtotalColumns")}</Label>
					<div className="flex max-h-48 scrollbar-gutter-stable flex-col gap-2 overflow-y-auto rounded-xl border p-2">
						{listed.map(col => (
							<Check
								key={col}
								id={`${id}-${String(col)}`}
								label={label(col)}
								checked={columns.has(col)}
								onChange={checked => {
									const next = new Set(columns)

									if (checked) {
										next.add(col)
									} else {
										next.delete(col)
									}

									setColumns(next)
								}}
							/>
						))}
					</div>
				</div>
				<Check
					id={`${id}-replace`}
					label={t("previewSheetSubtotalReplace")}
					checked={replace}
					onChange={setReplace}
				/>
				<div>
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={onRemoveAll}
					>
						{t("previewSheetSubtotalRemoveAll")}
					</Button>
				</div>
			</div>
		</FormDialog>
	)
}

export interface ConsolidateChoice {
	readonly fn: ConsolidateFunction
	readonly sources: SheetReference[]
	readonly topRow: boolean
	readonly leftColumn: boolean
}

export function ConsolidateDialog({
	sheets,
	sheet,
	at,
	initial,
	onClose,
	onApply
}: {
	sheets: readonly SheetSummary[]
	sheet: SheetId
	// Where the result starts: the active cell.
	at: { readonly row: number; readonly col: number }
	// The selection, offered as the first reference.
	initial: SheetReference | null
	onClose: () => void
	onApply: (choice: ConsolidateChoice) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [fn, setFn] = useState(0)
	const [text, setText] = useState(() => (initial === null ? "" : referenceText(initial, sheets)))
	const [sources, setSources] = useState<readonly SheetReference[]>([])
	const [topRow, setTopRow] = useState(false)
	const [leftColumn, setLeftColumn] = useState(false)
	const typed = text.trim() === "" ? null : resolveReference(text, sheets, sheet)

	function add(): void {
		if (typed === null) {
			return
		}

		if (!sources.some(source => sameReference(source, typed))) {
			setSources([...sources, typed])
		}

		setText("")
	}

	// A reference typed and not yet added goes in with the rest, as Excel takes it.
	const all = typed !== null && !sources.some(source => sameReference(source, typed)) ? [...sources, typed] : sources

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetConsolidateTitle")}
			description={t("previewSheetConsolidateBody", { cell: cellName(at.row, at.col) })}
			submitLabel={t("previewSheetConsolidateApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={all.length > 0}
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()
				onApply({ fn: CONSOLIDATE_FUNCTIONS[fn] ?? "sum", sources: [...all], topRow, leftColumn })
			}}
		>
			<div className="flex flex-col gap-3">
				<div className="flex flex-col gap-2">
					<Label>{t("previewSheetConsolidateFunction")}</Label>
					<FunctionSelect
						label={t("previewSheetConsolidateFunction")}
						value={fn}
						onChange={setFn}
					/>
				</div>
				<div className="flex flex-col gap-2">
					<Label htmlFor={`${id}-reference`}>{t("previewSheetConsolidateReference")}</Label>
					<div className="flex items-center gap-2">
						<Input
							id={`${id}-reference`}
							className="leading-5"
							value={text}
							aria-invalid={text.trim() !== "" && typed === null}
							onChange={event => {
								setText(event.target.value)
							}}
							onKeyDown={event => {
								if (event.key === "Enter" && typed !== null) {
									event.preventDefault()
									add()
								}
							}}
						/>
						<Button
							type="button"
							variant="outline"
							disabled={typed === null}
							onClick={add}
						>
							{t("previewSheetConsolidateAdd")}
						</Button>
					</div>
					{text.trim() !== "" && typed === null ? (
						<p className="text-sm text-destructive">{t("previewSheetConsolidateReferenceInvalid")}</p>
					) : null}
				</div>
				<div
					role="group"
					aria-label={t("previewSheetConsolidateReferences")}
					className="flex flex-col gap-2"
				>
					<Label>{t("previewSheetConsolidateReferences")}</Label>
					<div className="flex max-h-40 scrollbar-gutter-stable flex-col gap-1 overflow-y-auto rounded-xl border p-2">
						{sources.length === 0 ? (
							<p className="text-sm text-muted-foreground">{t("previewSheetConsolidateNoReferences")}</p>
						) : null}
						{sources.map(source => {
							const name = referenceText(source, sheets)

							return (
								<div
									key={name}
									className="flex items-center justify-between gap-2 text-sm"
								>
									<span className="truncate">{name}</span>
									<Button
										type="button"
										variant="ghost"
										size="icon-sm"
										aria-label={t("previewSheetConsolidateDelete", { reference: name })}
										onClick={() => {
											setSources(sources.filter(other => other !== source))
										}}
									>
										<XIcon />
									</Button>
								</div>
							)
						})}
					</div>
				</div>
				<div
					role="group"
					aria-label={t("previewSheetConsolidateLabels")}
					className="flex flex-col gap-2"
				>
					<Label>{t("previewSheetConsolidateLabels")}</Label>
					<Check
						id={`${id}-top`}
						label={t("previewSheetConsolidateTopRow")}
						checked={topRow}
						onChange={setTopRow}
					/>
					<Check
						id={`${id}-left`}
						label={t("previewSheetConsolidateLeftColumn")}
						checked={leftColumn}
						onChange={setLeftColumn}
					/>
				</div>
			</div>
		</FormDialog>
	)
}

export interface AdvancedFilterChoice {
	readonly range: SheetRange
	readonly criteria: SheetReference | null
	readonly unique: boolean
	readonly copyTo: { readonly row: number; readonly col: number } | null
}

export function AdvancedFilterDialog({
	sheets,
	sheet,
	list,
	onClose,
	onApply
}: {
	sheets: readonly SheetSummary[]
	sheet: SheetId
	// The data around the active cell, offered as the list.
	list: SheetRange | null
	onClose: () => void
	onApply: (choice: AdvancedFilterChoice) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [copy, setCopy] = useState(false)
	const [listText, setListText] = useState(() => (list === null ? "" : rangeName(list)))
	const [criteriaText, setCriteriaText] = useState("")
	const [copyText, setCopyText] = useState("")
	const [unique, setUnique] = useState(false)
	const listTarget = parseNameBox(listText)
	const range = listTarget?.kind === "range" && listTarget.sheet === null ? listTarget.range : null
	const criteria = criteriaText.trim() === "" ? null : resolveReference(criteriaText, sheets, sheet)
	const criteriaBad = criteriaText.trim() !== "" && criteria === null
	const copyTarget = parseNameBox(copyText)
	const copyTo =
		copyTarget?.kind === "range" && copyTarget.sheet === null
			? { row: copyTarget.range.startRow, col: copyTarget.range.startCol }
			: null
	const copyBad = copy && copyTo === null

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetAdvancedFilterTitle")}
			description={t("previewSheetAdvancedFilterBody")}
			submitLabel={t("previewSheetAdvancedFilterApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={range !== null && !criteriaBad && !copyBad}
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				if (range !== null && !criteriaBad && !copyBad) {
					onApply({ range, criteria, unique, copyTo: copy ? copyTo : null })
				}
			}}
		>
			<div className="flex flex-col gap-3">
				<RadioGroup
					name={`${id}-action`}
					value={copy ? "copy" : "inPlace"}
					onValueChange={next => {
						setCopy(next === "copy")
					}}
				>
					{(["inPlace", "copy"] as const).map(value => (
						<div
							key={value}
							className="flex items-center gap-2"
						>
							<RadioGroupItem
								id={`${id}-${value}`}
								value={value}
							/>
							<Label htmlFor={`${id}-${value}`}>
								{t(value === "copy" ? "previewSheetAdvancedFilterCopy" : "previewSheetAdvancedFilterInPlace")}
							</Label>
						</div>
					))}
				</RadioGroup>
				<div className="flex flex-col gap-2">
					<Label htmlFor={`${id}-list`}>{t("previewSheetAdvancedFilterList")}</Label>
					<Input
						id={`${id}-list`}
						className="leading-5"
						value={listText}
						aria-invalid={range === null}
						onChange={event => {
							setListText(event.target.value)
						}}
					/>
					{range === null ? <p className="text-sm text-destructive">{t("previewSheetAdvancedFilterRangeInvalid")}</p> : null}
				</div>
				<div className="flex flex-col gap-2">
					<Label htmlFor={`${id}-criteria`}>{t("previewSheetAdvancedFilterCriteria")}</Label>
					<Input
						id={`${id}-criteria`}
						className="leading-5"
						value={criteriaText}
						aria-invalid={criteriaBad}
						onChange={event => {
							setCriteriaText(event.target.value)
						}}
					/>
					{criteriaBad ? <p className="text-sm text-destructive">{t("previewSheetAdvancedFilterRangeInvalid")}</p> : null}
				</div>
				{copy ? (
					<div className="flex flex-col gap-2">
						<Label htmlFor={`${id}-copy`}>{t("previewSheetAdvancedFilterCopyTo")}</Label>
						<Input
							id={`${id}-copy`}
							className="leading-5"
							value={copyText}
							aria-invalid={copyBad}
							onChange={event => {
								setCopyText(event.target.value)
							}}
						/>
						{copyBad ? <p className="text-sm text-destructive">{t("previewSheetAdvancedFilterCopyToInvalid")}</p> : null}
					</div>
				) : null}
				<Check
					id={`${id}-unique`}
					label={t("previewSheetAdvancedFilterUnique")}
					checked={unique}
					onChange={setUnique}
				/>
			</div>
		</FormDialog>
	)
}
