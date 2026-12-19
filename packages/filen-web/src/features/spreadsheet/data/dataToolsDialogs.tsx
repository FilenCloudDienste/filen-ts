import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { columnName, rangeName, cellName, type SheetRange, type SheetSplitFormat, type SheetTextSplit } from "@filen/office/core/sheet"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { splitOf, splitPreview, type SplitChoices } from "@/features/spreadsheet/data/dataTools.logic"
import { parseNameBox } from "@/features/spreadsheet/lib/nameBox.logic"

// The data tools' dialogs, as Excel's: Remove Duplicates (the columns to compare, whether the first row is a header),
// Convert Text to Columns (delimiters or fixed widths, a preview with each column's format, the destination) and
// Create Table (its range, whether it has headers).

// The most columns a dialog lists (a wider range splits them all the same; Remove duplicates checks the rest with
// Select all and unchecks them with Unselect all).
const MAX_LISTED = 256

export function Check({
	id,
	label,
	checked,
	onChange
}: {
	id: string
	label: string
	checked: boolean
	onChange: (checked: boolean) => void
}) {
	return (
		<div className="flex items-center gap-2">
			<input
				id={id}
				type="checkbox"
				className="size-4 accent-primary"
				checked={checked}
				onChange={event => {
					onChange(event.target.checked)
				}}
			/>
			<Label htmlFor={id}>{label}</Label>
		</div>
	)
}

export function RemoveDuplicatesDialog({
	range,
	header: guessed,
	names,
	onClose,
	onApply
}: {
	range: SheetRange
	header: boolean
	// The first row's texts, by column.
	names: ReadonlyMap<number, string>
	onClose: () => void
	onApply: (header: boolean, columns: number[]) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [header, setHeader] = useState(guessed)
	const listed: number[] = []

	for (let col = range.startCol; col <= Math.min(range.endCol, range.startCol + MAX_LISTED - 1); col++) {
		listed.push(col)
	}

	const [unchecked, setUnchecked] = useState<ReadonlySet<number>>(() => new Set())
	// The columns past the listed ones, not shown: checked or unchecked together, by Select all and Unselect all.
	const [restChecked, setRestChecked] = useState(true)
	const columns = listed.filter(col => !unchecked.has(col))

	if (restChecked) {
		for (let col = range.startCol + listed.length; col <= range.endCol; col++) {
			columns.push(col)
		}
	}

	function label(col: number): string {
		const name = header ? names.get(col) : undefined

		return name !== undefined && name !== "" ? name : t("previewSheetSortColumnName", { name: columnName(col) })
	}

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetRemoveDuplicatesTitle")}
			description={t("previewSheetRemoveDuplicatesBody")}
			submitLabel={t("previewSheetRemoveDuplicatesApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={columns.length > 0}
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()
				onApply(header, columns)
			}}
		>
			<div className="flex flex-col gap-3">
				<div className="flex flex-wrap items-center gap-1">
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => {
							setUnchecked(new Set())
							setRestChecked(true)
						}}
					>
						{t("previewSheetRemoveDuplicatesSelectAll")}
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => {
							setUnchecked(new Set(listed))
							setRestChecked(false)
						}}
					>
						{t("previewSheetRemoveDuplicatesUnselectAll")}
					</Button>
				</div>
				<Check
					id={`${id}-header`}
					label={t("previewSheetRemoveDuplicatesHeaders")}
					checked={header}
					onChange={setHeader}
				/>
				<div
					role="group"
					aria-label={t("previewSheetRemoveDuplicatesColumns")}
					className="flex max-h-64 scrollbar-gutter-stable flex-col gap-2 overflow-y-auto rounded-xl border p-2"
				>
					{listed.map(col => (
						<Check
							key={col}
							id={`${id}-${String(col)}`}
							label={label(col)}
							checked={!unchecked.has(col)}
							onChange={checked => {
								const next = new Set(unchecked)

								if (checked) {
									next.delete(col)
								} else {
									next.add(col)
								}

								setUnchecked(next)
							}}
						/>
					))}
				</div>
			</div>
		</FormDialog>
	)
}

const FORMATS: readonly {
	readonly value: SheetSplitFormat
	readonly key: "previewSheetTextToColumnsGeneral" | "previewSheetTextToColumnsText" | "previewSheetTextToColumnsSkip"
}[] = [
	{ value: "general", key: "previewSheetTextToColumnsGeneral" },
	{ value: "text", key: "previewSheetTextToColumnsText" },
	{ value: "skip", key: "previewSheetTextToColumnsSkip" }
]

const INITIAL_SPLIT: SplitChoices = {
	kind: "delimited",
	delimiters: { tab: true, semicolon: false, comma: false, space: false, other: "" },
	consecutive: false,
	qualifier: '"',
	breaks: ""
}

// The preview's rows shown.
const PREVIEW_ROWS = 8

export function TextToColumnsDialog({
	range,
	samples,
	onClose,
	onApply
}: {
	range: SheetRange
	// The first cells' texts.
	samples: readonly string[]
	onClose: () => void
	onApply: (to: { row: number; col: number }, split: SheetTextSplit, formats: SheetSplitFormat[]) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [choices, setChoices] = useState<SplitChoices>(() => {
		// Commas when the first texts hold them and no tab, as the data most often is.
		const comma = samples.some(text => text.includes(",")) && !samples.some(text => text.includes("\t"))

		return comma ? { ...INITIAL_SPLIT, delimiters: { ...INITIAL_SPLIT.delimiters, tab: false, comma: true } } : INITIAL_SPLIT
	})
	const [formats, setFormats] = useState<readonly SheetSplitFormat[]>([])
	const [destination, setDestination] = useState(() => cellName(range.startRow, range.startCol))
	const split = splitOf(choices)
	const preview = splitPreview(samples.slice(0, PREVIEW_ROWS), split)
	const target = parseNameBox(destination)
	const to = target?.kind === "range" && target.sheet === null ? { row: target.range.startRow, col: target.range.startCol } : null
	const columns = Math.min(preview.columns, MAX_LISTED)
	const qualifiers = [
		{ value: '"', label: '"' },
		{ value: "'", label: "'" },
		{ value: "none", label: t("previewSheetTextToColumnsQualifierNone") }
	]

	function setDelimiter(key: "tab" | "semicolon" | "comma" | "space", checked: boolean): void {
		setChoices({ ...choices, delimiters: { ...choices.delimiters, [key]: checked } })
	}

	function formatOf(index: number): SheetSplitFormat {
		return formats[index] ?? "general"
	}

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetTextToColumnsTitle")}
			description={t("previewSheetTextToColumnsBody")}
			submitLabel={t("previewSheetTextToColumnsApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={split !== null && to !== null}
			wide
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				if (split !== null && to !== null) {
					onApply(
						to,
						split,
						Array.from({ length: preview.columns }, (_, index) => formatOf(index))
					)
				}
			}}
		>
			<div className="flex flex-col gap-4">
				<RadioGroup
					aria-label={t("previewSheetTextToColumnsKind")}
					name={`${id}-kind`}
					value={choices.kind}
					onValueChange={next => {
						setChoices({ ...choices, kind: next === "fixed" ? "fixed" : "delimited" })
						setFormats([])
					}}
				>
					{(["delimited", "fixed"] as const).map(value => (
						<div
							key={value}
							className="flex items-center gap-2"
						>
							<RadioGroupItem
								id={`${id}-${value}`}
								value={value}
							/>
							<Label htmlFor={`${id}-${value}`}>
								{t(value === "delimited" ? "previewSheetTextToColumnsDelimited" : "previewSheetTextToColumnsFixed")}
							</Label>
						</div>
					))}
				</RadioGroup>
				{choices.kind === "delimited" ? (
					<div className="flex flex-col gap-3">
						<div className="flex flex-wrap items-center gap-4">
							<Check
								id={`${id}-tab`}
								label={t("previewSheetTextToColumnsTab")}
								checked={choices.delimiters.tab}
								onChange={checked => {
									setDelimiter("tab", checked)
								}}
							/>
							<Check
								id={`${id}-semicolon`}
								label={t("previewSheetTextToColumnsSemicolon")}
								checked={choices.delimiters.semicolon}
								onChange={checked => {
									setDelimiter("semicolon", checked)
								}}
							/>
							<Check
								id={`${id}-comma`}
								label={t("previewSheetTextToColumnsComma")}
								checked={choices.delimiters.comma}
								onChange={checked => {
									setDelimiter("comma", checked)
								}}
							/>
							<Check
								id={`${id}-space`}
								label={t("previewSheetTextToColumnsSpace")}
								checked={choices.delimiters.space}
								onChange={checked => {
									setDelimiter("space", checked)
								}}
							/>
							<div className="flex items-center gap-2">
								<Label htmlFor={`${id}-other`}>{t("previewSheetTextToColumnsOther")}</Label>
								<Input
									id={`${id}-other`}
									aria-label={t("previewSheetTextToColumnsOtherCharacter")}
									className="w-12 leading-5"
									maxLength={1}
									value={choices.delimiters.other}
									onChange={event => {
										setChoices({
											...choices,
											delimiters: { ...choices.delimiters, other: event.target.value.slice(0, 1) }
										})
									}}
								/>
							</div>
						</div>
						<Check
							id={`${id}-consecutive`}
							label={t("previewSheetTextToColumnsConsecutive")}
							checked={choices.consecutive}
							onChange={checked => {
								setChoices({ ...choices, consecutive: checked })
							}}
						/>
						<div className="flex items-center gap-2">
							<Label>{t("previewSheetTextToColumnsQualifier")}</Label>
							<Select
								items={qualifiers}
								value={choices.qualifier === "" ? "none" : choices.qualifier}
								onValueChange={(next: string | null) => {
									setChoices({ ...choices, qualifier: next === '"' || next === "'" ? next : "" })
								}}
							>
								<SelectTrigger
									aria-label={t("previewSheetTextToColumnsQualifier")}
									className="w-28"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent data-preview-surface>
									<SelectGroup>
										{qualifiers.map(item => (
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
					</div>
				) : (
					<div className="flex flex-col gap-2">
						<Label htmlFor={`${id}-breaks`}>{t("previewSheetTextToColumnsBreaks")}</Label>
						<Input
							id={`${id}-breaks`}
							className="leading-5"
							inputMode="numeric"
							value={choices.breaks}
							onChange={event => {
								setChoices({ ...choices, breaks: event.target.value })
								setFormats([])
							}}
						/>
					</div>
				)}
				<div className="flex flex-col gap-2">
					<Label htmlFor={`${id}-destination`}>{t("previewSheetTextToColumnsDestination")}</Label>
					<Input
						id={`${id}-destination`}
						className="w-40 leading-5"
						value={destination}
						aria-invalid={to === null}
						onChange={event => {
							setDestination(event.target.value)
						}}
					/>
					{to === null ? <p className="text-sm text-destructive">{t("previewSheetTextToColumnsDestinationInvalid")}</p> : null}
				</div>
				<div className="flex flex-col gap-2">
					<span className="text-sm font-medium">{t("previewSheetTextToColumnsPreview")}</span>
					<div className="max-h-64 overflow-auto rounded-xl border">
						<table className="text-sm">
							<thead>
								<tr>
									{Array.from({ length: columns }, (_, index) => (
										<th
											key={index}
											className="p-1 text-left font-normal"
										>
											<Select
												items={FORMATS.map(format => ({ value: format.value, label: t(format.key) }))}
												value={formatOf(index)}
												onValueChange={(next: string | null) => {
													const chosen = FORMATS.find(format => format.value === next)?.value ?? "general"
													const updated = Array.from({ length: preview.columns }, (_, at) => formatOf(at))

													updated[index] = chosen
													setFormats(updated)
												}}
											>
												<SelectTrigger
													aria-label={t("previewSheetTextToColumnsColumnFormat", { number: index + 1 })}
													className="w-32"
												>
													<SelectValue />
												</SelectTrigger>
												<SelectContent data-preview-surface>
													<SelectGroup>
														{FORMATS.map(format => (
															<SelectItem
																key={format.value}
																value={format.value}
															>
																{t(format.key)}
															</SelectItem>
														))}
													</SelectGroup>
												</SelectContent>
											</Select>
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{preview.rows.map((row, rowIndex) => (
									// The preview's rows are the first texts, in order: their place is their identity.
									<tr key={rowIndex}>
										{Array.from({ length: columns }, (_, index) => (
											<td
												key={index}
												className="max-w-48 truncate border-t px-2 py-1 whitespace-pre aria-disabled:text-muted-foreground aria-disabled:line-through"
												aria-disabled={formatOf(index) === "skip"}
											>
												{row[index] ?? ""}
											</td>
										))}
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</div>
			</div>
		</FormDialog>
	)
}

export function CreateTableDialog({
	range,
	header: guessed,
	onClose,
	onApply
}: {
	range: SheetRange
	header: boolean
	onClose: () => void
	onApply: (range: SheetRange, header: boolean) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [text, setText] = useState(() => rangeName(range))
	const [header, setHeader] = useState(guessed)
	const target = parseNameBox(text)
	const chosen = target?.kind === "range" && target.sheet === null ? target.range : null

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetCreateTableTitle")}
			description={t("previewSheetCreateTableBody")}
			submitLabel={t("previewSheetCreateTableApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={chosen !== null}
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				if (chosen !== null) {
					onApply(chosen, header)
				}
			}}
		>
			<div className="flex flex-col gap-3">
				<div className="flex flex-col gap-2">
					<Label htmlFor={`${id}-range`}>{t("previewSheetCreateTableRange")}</Label>
					<Input
						id={`${id}-range`}
						className="leading-5"
						value={text}
						aria-invalid={chosen === null}
						onChange={event => {
							setText(event.target.value)
						}}
					/>
					{chosen === null ? <p className="text-sm text-destructive">{t("previewSheetCreateTableRangeInvalid")}</p> : null}
				</div>
				<Check
					id={`${id}-header`}
					label={t("previewSheetCreateTableHeaders")}
					checked={header}
					onChange={setHeader}
				/>
			</div>
		</FormDialog>
	)
}

// Excel's Resize Table: the table's new range, its header row in the same row and overlapping the table.
export function ResizeTableDialog({
	range,
	onClose,
	onApply
}: {
	range: SheetRange
	onClose: () => void
	onApply: (range: SheetRange) => void
}) {
	const { t } = useTranslation(["preview", "common"])
	const id = useId()
	const [text, setText] = useState(() => rangeName(range))
	const target = parseNameBox(text)
	const chosen = target?.kind === "range" && target.sheet === null ? target.range : null

	return (
		<FormDialog
			open
			pending={false}
			title={t("previewSheetTableResizeTitle")}
			description={t("previewSheetTableResizeBody")}
			submitLabel={t("previewSheetTableResizeApply")}
			cancelLabel={t("common:cancel")}
			canSubmit={chosen !== null}
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={event => {
				event.preventDefault()

				if (chosen !== null) {
					onApply(chosen)
				}
			}}
		>
			<div className="flex flex-col gap-2">
				<Label htmlFor={`${id}-range`}>{t("previewSheetCreateTableRange")}</Label>
				<Input
					id={`${id}-range`}
					className="leading-5"
					value={text}
					aria-invalid={chosen === null}
					onChange={event => {
						setText(event.target.value)
					}}
				/>
				{chosen === null ? <p className="text-sm text-destructive">{t("previewSheetCreateTableRangeInvalid")}</p> : null}
			</div>
		</FormDialog>
	)
}
