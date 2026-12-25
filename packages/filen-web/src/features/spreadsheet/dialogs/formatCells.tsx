import { useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import {
	formatValue,
	numFmtProblem,
	type NumFmtCategory,
	type NumFmtProblem,
	type SheetFormatPatch,
	type SheetHorizontalAlign,
	type SheetPatternType,
	type SheetUnderline,
	type SheetVerticalAlign
} from "@filen/office/core/sheet"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { PreviewKey } from "@/lib/i18n"
import {
	MAX_DECIMALS,
	MAX_DEGREES,
	NEGATIVE_STYLES,
	PATTERNS,
	TYPES,
	UNDERLINES,
	codeOf,
	lookPatch,
	offers,
	optionsOf,
	symbolsOf,
	withAlign,
	withIndent,
	type CellLook,
	type ColorChoice,
	type FormatOptions
} from "@/features/spreadsheet/dialogs/formatCells.logic"
import { SheetColorGrid } from "@/features/spreadsheet/toolbar/colorButton"
import { previewOptions } from "@/features/spreadsheet/toolbar/toolbar.logic"
import {
	CATEGORIES,
	CATEGORY_LABELS,
	HORIZONTAL_ALIGNS,
	MAX_INDENT,
	VERTICAL_ALIGNS,
	wholeIndent,
	type SheetSwatch
} from "@/features/spreadsheet/toolbar/toolbar.logic"
import { sheetLocaleOf } from "@/features/spreadsheet/formulaBar/sheetLocale"
import { useRegionalLanguage } from "@/features/office/lib/regionalFormat"

// Excel's Format Cells dialog. Number: a category, its options, the code they make (editable: an edited code is a
// custom one), and the active cell's value shown in it; the session refuses what numFmtProblem refuses, so the two
// agree. Alignment, Font, Fill and Protection: what the ribbon offers no control for (any angle, an indent level,
// underline styles, superscript and subscript, patterned fills, locked cells and hidden formulas). Apply sends only
// what changed from the active cell's settings.

const PROBLEM_KEYS: Readonly<Record<NumFmtProblem, PreviewKey>> = {
	empty: "previewSheetFormatCodeEmpty",
	tooLong: "previewSheetFormatCodeTooLong",
	sections: "previewSheetFormatCodeSections",
	unclosed: "previewSheetFormatCodeUnclosed",
	characters: "previewSheetFormatCodeCharacters"
}

// Shown when the cell holds no number: a value every category shows something for.
const DEFAULT_SAMPLE = 1234.5
// What the negative styles show (Excel's list: -1,234.10 and its variants).
const SAMPLE_NEGATIVE = 1234.1

export interface FormatCellsDialogProps {
	open: boolean
	// The active cell's code and number (null when it holds none).
	numFmt: string
	sample: number | null
	date1904: boolean
	// An OpenDocument file, whose dates and negative times show as its grid shows them.
	ods?: boolean
	// The active cell's other settings.
	look: CellLook
	// The workbook theme's colours for the Fill tab's pickers.
	theme: readonly (readonly SheetSwatch[])[]
	onOpenChange: (open: boolean) => void
	onApply: (patch: SheetFormatPatch) => void
}

export function FormatCellsDialog(props: FormatCellsDialogProps) {
	return (
		<Dialog
			open={props.open}
			onOpenChange={props.onOpenChange}
		>
			<DialogContent className="sm:max-w-lg">{props.open ? <FormatCellsForm {...props} /> : null}</DialogContent>
		</Dialog>
	)
}

// Mounted per opening, so it starts from the cell's code each time.
function FormatCellsForm({ numFmt, sample, date1904, ods, look: initial, theme, onOpenChange, onApply }: FormatCellsDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const sheetLocale = sheetLocaleOf(useRegionalLanguage())
	const regionSymbol = sheetLocale.currencies?.[0] ?? "$"
	const [options, setOptions] = useState<FormatOptions>(() => optionsOf(numFmt, regionSymbol))
	// Those of the opening: the cell's own symbol stays offered once another is chosen.
	const [symbols] = useState(() => symbolsOf(options.symbol, regionSymbol))
	// The number format is sent only once one of its options was touched.
	const [numberTouched, setNumberTouched] = useState(false)
	const [look, setLook] = useState<CellLook>(initial)
	const code = codeOf(options)
	const problem = numFmtProblem(code)
	const offered = offers(options.category)
	const value = sample ?? DEFAULT_SAMPLE
	// Shown in the regional format the grid shows cells in (separators, month and day names, date patterns), so the
	// preview reads as the cell will; followed live.
	const sampleOptions = previewOptions(date1904, ods === true, sheetLocale.numFmt)
	// A value through a code, or nothing for a code Excel would refuse.
	const shown = (candidate: string, of = value): string =>
		numFmtProblem(candidate) === null ? formatValue(of, candidate, sampleOptions).text : ""
	const change = (next: Partial<FormatOptions>): void => {
		setNumberTouched(true)
		setOptions(current => {
			const merged = { ...current, ...next }

			// The code field follows the options until it is edited itself.
			return next.code === undefined ? { ...merged, code: codeOf(merged) } : merged
		})
	}
	const categoryItems = CATEGORIES.map(category => ({ value: category, label: t(CATEGORY_LABELS[category]) }))

	function handleSubmit(event: SubmitEvent): void {
		event.preventDefault()

		if (numberTouched && problem !== null) {
			return
		}

		const patch = lookPatch(initial, look)
		const full: SheetFormatPatch = numberTouched ? { ...patch, numFmt: code } : patch

		if (Object.keys(full).length > 0) {
			onApply(full)
		}

		onOpenChange(false)
	}

	return (
		<form
			// The fields clamp what is typed themselves; a half-typed number must not hold Enter back.
			noValidate
			onSubmit={handleSubmit}
			className="flex flex-col gap-5"
		>
			<DialogHeader>
				<DialogTitle>{t("previewSheetFormatCellsTitle")}</DialogTitle>
				<DialogDescription>{t("previewSheetFormatCellsBody")}</DialogDescription>
			</DialogHeader>
			<Tabs defaultValue="number">
				<TabsList className="w-full">
					<TabsTrigger value="number">{t("previewSheetFormatTabNumber")}</TabsTrigger>
					<TabsTrigger value="alignment">{t("previewSheetFormatTabAlignment")}</TabsTrigger>
					<TabsTrigger value="font">{t("previewSheetFormatTabFont")}</TabsTrigger>
					<TabsTrigger value="fill">{t("previewSheetFormatTabFill")}</TabsTrigger>
					<TabsTrigger value="protection">{t("previewSheetFormatTabProtection")}</TabsTrigger>
				</TabsList>
				<TabsContent
					value="number"
					className="flex flex-col gap-5 pt-3"
				>
					<div className="grid gap-4 sm:grid-cols-2">
						<Field>
							<FieldLabel htmlFor="format-cells-category">{t("previewSheetFormatCategory")}</FieldLabel>
							<Select
								items={categoryItems}
								value={options.category}
								onValueChange={(next: NumFmtCategory | null) => {
									if (next !== null) {
										change({ category: next, type: 0 })
									}
								}}
							>
								<SelectTrigger id="format-cells-category">
									<SelectValue />
								</SelectTrigger>
								<SelectContent data-preview-surface>
									<SelectGroup>
										{categoryItems.map(item => (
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
						</Field>
						<Field>
							<FieldLabel htmlFor="format-cells-sample">{t("previewSheetFormatSample")}</FieldLabel>
							<output
								id="format-cells-sample"
								aria-live="polite"
								className="flex h-9 items-center truncate rounded-md border border-border px-3 text-sm tabular-nums"
							>
								{problem === null ? shown(code) : ""}
							</output>
						</Field>
						{offered.decimals ? (
							<Field>
								<FieldLabel htmlFor="format-cells-decimals">{t("previewSheetFormatDecimals")}</FieldLabel>
								<Input
									id="format-cells-decimals"
									type="number"
									inputMode="numeric"
									min={0}
									max={MAX_DECIMALS}
									value={options.decimals}
									onChange={event => {
										const next = Number.parseInt(event.target.value, 10)

										change({ decimals: Number.isFinite(next) ? Math.max(0, Math.min(MAX_DECIMALS, next)) : 0 })
									}}
								/>
							</Field>
						) : null}
						{offered.symbol ? (
							<Field>
								<FieldLabel htmlFor="format-cells-symbol">{t("previewSheetFormatSymbol")}</FieldLabel>
								<Select
									items={symbols.map(symbol => ({
										value: symbol,
										label: symbol === "" ? t("previewSheetFormatSymbolNone") : symbol
									}))}
									value={options.symbol}
									onValueChange={(next: string | null) => {
										if (next !== null) {
											change({ symbol: next })
										}
									}}
								>
									<SelectTrigger id="format-cells-symbol">
										<SelectValue />
									</SelectTrigger>
									<SelectContent data-preview-surface>
										<SelectGroup>
											{symbols.map(symbol => (
												<SelectItem
													key={symbol}
													value={symbol}
												>
													{symbol === "" ? t("previewSheetFormatSymbolNone") : symbol}
												</SelectItem>
											))}
										</SelectGroup>
									</SelectContent>
								</Select>
							</Field>
						) : null}
						{offered.thousands ? (
							<Field orientation="horizontal">
								<Switch
									id="format-cells-thousands"
									checked={options.thousands}
									onCheckedChange={checked => {
										change({ thousands: checked })
									}}
								/>
								<FieldLabel htmlFor="format-cells-thousands">{t("previewSheetFormatThousands")}</FieldLabel>
							</Field>
						) : null}
						{offered.negative ? (
							<NegativePicker
								options={options}
								shown={shown}
								onNegative={negative => {
									change({ negative })
								}}
							/>
						) : null}
						{offered.types ? (
							<TypePicker
								options={options}
								shown={shown}
								onType={type => {
									change({ type })
								}}
							/>
						) : null}
					</div>
					{options.category === "general" ? <FieldDescription>{t("previewSheetFormatGeneralNote")}</FieldDescription> : null}
					{options.category === "text" ? <FieldDescription>{t("previewSheetFormatTextNote")}</FieldDescription> : null}
					<Field data-invalid={problem === null ? undefined : true}>
						<FieldLabel htmlFor="format-cells-code">{t("previewSheetFormatCode")}</FieldLabel>
						<Input
							id="format-cells-code"
							value={code}
							spellCheck={false}
							autoComplete="off"
							className="font-mono"
							aria-invalid={problem === null ? undefined : true}
							aria-describedby={problem === null ? undefined : "format-cells-code-error"}
							onChange={event => {
								change({ category: "custom", code: event.target.value })
							}}
						/>
						{problem === null ? null : <FieldError id="format-cells-code-error">{t(PROBLEM_KEYS[problem])}</FieldError>}
					</Field>
				</TabsContent>
				<TabsContent
					value="alignment"
					className="pt-3"
				>
					<AlignmentTab
						look={look}
						onLook={setLook}
					/>
				</TabsContent>
				<TabsContent
					value="font"
					className="pt-3"
				>
					<FontTab
						look={look}
						onLook={setLook}
					/>
				</TabsContent>
				<TabsContent
					value="fill"
					className="pt-3"
				>
					<FillTab
						look={look}
						theme={theme}
						onLook={setLook}
					/>
				</TabsContent>
				<TabsContent
					value="protection"
					className="pt-3"
				>
					<ProtectionTab
						look={look}
						onLook={setLook}
					/>
				</TabsContent>
			</Tabs>
			<DialogFooter>
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						onOpenChange(false)
					}}
				>
					{t("common:cancel")}
				</Button>
				<Button
					type="submit"
					disabled={numberTouched && problem !== null}
				>
					{t("previewSheetFormatApply")}
				</Button>
			</DialogFooter>
		</form>
	)
}

function NegativePicker({
	options,
	shown,
	onNegative
}: {
	options: FormatOptions
	shown: (code: string, of?: number) => string
	onNegative: (negative: number) => void
}) {
	const { t } = useTranslation("preview")
	// Each style showing the sample as a negative, as Excel's list does.
	const styles = Array.from({ length: NEGATIVE_STYLES }, (_, negative) => ({
		value: String(negative),
		label: shown(codeOf({ ...options, negative }), -Math.abs(SAMPLE_NEGATIVE)),
		red: negative === 1 || negative === 3
	}))

	return (
		<Field>
			<FieldLabel htmlFor="format-cells-negative">{t("previewSheetFormatNegative")}</FieldLabel>
			<Select
				items={styles}
				value={String(options.negative)}
				onValueChange={(next: string | null) => {
					if (next !== null) {
						onNegative(Number(next))
					}
				}}
			>
				<SelectTrigger id="format-cells-negative">
					<SelectValue />
				</SelectTrigger>
				<SelectContent data-preview-surface>
					<SelectGroup>
						{styles.map(style => (
							<SelectItem
								key={style.value}
								value={style.value}
								className={style.red ? "text-red-600 dark:text-red-400" : undefined}
							>
								{style.label}
							</SelectItem>
						))}
					</SelectGroup>
				</SelectContent>
			</Select>
		</Field>
	)
}

function TypePicker({
	options,
	shown,
	onType
}: {
	options: FormatOptions
	shown: (code: string) => string
	onType: (type: number) => void
}) {
	const { t } = useTranslation("preview")
	const types = (TYPES[options.category] ?? []).map((code, index) => ({ value: String(index), label: shown(code) || code }))

	return (
		<Field>
			<FieldLabel htmlFor="format-cells-type">{t("previewSheetFormatType")}</FieldLabel>
			<Select
				items={types}
				value={String(options.type)}
				onValueChange={(next: string | null) => {
					if (next !== null) {
						onType(Number(next))
					}
				}}
			>
				<SelectTrigger id="format-cells-type">
					<SelectValue />
				</SelectTrigger>
				<SelectContent
					data-preview-surface
					className="max-h-80"
				>
					<SelectGroup>
						{types.map(type => (
							<SelectItem
								key={type.value}
								value={type.value}
							>
								{type.label}
							</SelectItem>
						))}
					</SelectGroup>
				</SelectContent>
			</Select>
		</Field>
	)
}

interface TabProps {
	look: CellLook
	onLook: (update: (look: CellLook) => CellLook) => void
}

// A labelled picker of a fixed list.
function ChoiceField<V extends string>({
	id,
	label,
	value,
	items,
	disabled,
	onValue
}: {
	id: string
	label: string
	value: V
	items: readonly { readonly value: V; readonly label: string }[]
	disabled?: boolean
	onValue: (value: V) => void
}) {
	return (
		<Field>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Select
				items={items}
				value={value}
				disabled={disabled}
				onValueChange={(next: V | null) => {
					if (next !== null) {
						onValue(next)
					}
				}}
			>
				<SelectTrigger id={id}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent
					data-preview-surface
					className="max-h-80"
				>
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
		</Field>
	)
}

function SwitchField({
	id,
	label,
	checked,
	disabled,
	onChecked
}: {
	id: string
	label: string
	checked: boolean
	disabled?: boolean
	onChecked: (checked: boolean) => void
}) {
	return (
		<Field orientation="horizontal">
			<Switch
				id={id}
				checked={checked}
				disabled={disabled}
				onCheckedChange={onChecked}
			/>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
		</Field>
	)
}

// A number field kept within min..max; an empty or unreadable entry is min (0). What is typed stays shown until the
// field is left, so a minus sign is not replaced before its digits follow.
function NumberField({
	id,
	label,
	value,
	min,
	max,
	disabled,
	onValue
}: {
	id: string
	label: string
	value: number
	min: number
	max: number
	disabled?: boolean
	onValue: (value: number) => void
}) {
	const [draft, setDraft] = useState<string | null>(null)

	return (
		<Field>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Input
				id={id}
				type="number"
				inputMode="numeric"
				min={min}
				max={max}
				value={draft ?? value}
				disabled={disabled}
				onBlur={() => {
					setDraft(null)
				}}
				onChange={event => {
					const next = Number.parseInt(event.target.value, 10)

					setDraft(event.target.value)
					onValue(Number.isFinite(next) ? Math.max(min, Math.min(max, next)) : Math.max(min, 0))
				}}
			/>
		</Field>
	)
}

function AlignmentTab({ look, onLook }: TabProps) {
	const { t } = useTranslation("preview")
	const horizontal = HORIZONTAL_ALIGNS.map(entry => ({ value: entry.align, label: t(entry.label) }))
	const vertical = VERTICAL_ALIGNS.map(entry => ({ value: entry.valign, label: t(entry.label) }))

	return (
		<div className="grid gap-4 sm:grid-cols-2">
			<ChoiceField<SheetHorizontalAlign | "general">
				id="format-cells-align"
				label={t("previewSheetFormatHorizontalAlign")}
				value={look.align}
				items={horizontal}
				onValue={align => {
					onLook(current => withAlign(current, align))
				}}
			/>
			<NumberField
				id="format-cells-indent"
				label={t("previewSheetFormatIndent")}
				value={wholeIndent(look.indent)}
				min={0}
				max={MAX_INDENT}
				onValue={indent => {
					onLook(current => withIndent(current, indent))
				}}
			/>
			<ChoiceField<SheetVerticalAlign>
				id="format-cells-valign"
				label={t("previewSheetFormatVerticalAlign")}
				value={look.valign}
				items={vertical}
				onValue={valign => {
					onLook(current => ({ ...current, valign }))
				}}
			/>
			<NumberField
				id="format-cells-degrees"
				label={t("previewSheetFormatDegrees")}
				value={look.degrees}
				min={-MAX_DEGREES}
				max={MAX_DEGREES}
				disabled={look.stacked}
				onValue={degrees => {
					onLook(current => ({ ...current, degrees }))
				}}
			/>
			<SwitchField
				id="format-cells-wrap"
				label={t("previewSheetFormatWrap")}
				checked={look.wrap}
				onChecked={wrap => {
					onLook(current => ({ ...current, wrap }))
				}}
			/>
			<SwitchField
				id="format-cells-stacked"
				label={t("previewSheetRotationVertical")}
				checked={look.stacked}
				onChecked={stacked => {
					onLook(current => ({ ...current, stacked }))
				}}
			/>
			<SwitchField
				id="format-cells-shrink"
				label={t("previewSheetRibbonShrinkToFit")}
				checked={look.shrink}
				onChecked={shrink => {
					onLook(current => ({ ...current, shrink }))
				}}
			/>
		</div>
	)
}

function FontTab({ look, onLook }: TabProps) {
	const { t } = useTranslation("preview")
	const underlines = UNDERLINES.map(entry => ({ value: entry.underline, label: t(entry.label) }))

	return (
		<div className="grid gap-4 sm:grid-cols-2">
			<ChoiceField<SheetUnderline | "none">
				id="format-cells-underline"
				label={t("previewSheetFormatUnderline")}
				value={look.underline}
				items={underlines}
				onValue={underline => {
					onLook(current => ({ ...current, underline }))
				}}
			/>
			<div className="flex flex-col justify-end gap-3">
				<SwitchField
					id="format-cells-strike"
					label={t("previewSpreadsheetStrikethrough")}
					checked={look.strike}
					onChecked={strike => {
						onLook(current => ({ ...current, strike }))
					}}
				/>
				<SwitchField
					id="format-cells-superscript"
					label={t("previewSheetFormatSuperscript")}
					checked={look.script === "superscript"}
					onChecked={on => {
						onLook(current => ({ ...current, script: on ? "superscript" : "none" }))
					}}
				/>
				<SwitchField
					id="format-cells-subscript"
					label={t("previewSheetFormatSubscript")}
					checked={look.script === "subscript"}
					onChecked={on => {
						onLook(current => ({ ...current, script: on ? "subscript" : "none" }))
					}}
				/>
			</div>
		</div>
	)
}

// A colour picker behind a button showing the colour, as Excel's Fill tab has.
function ColorField({
	id,
	label,
	color,
	noneLabel,
	theme,
	disabled,
	onColor
}: {
	id: string
	label: string
	color: ColorChoice
	noneLabel: string
	theme: readonly (readonly SheetSwatch[])[]
	disabled?: boolean
	onColor: (color: ColorChoice) => void
}) {
	const [open, setOpen] = useState(false)

	return (
		<Field>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Popover
				open={open}
				onOpenChange={setOpen}
			>
				<PopoverTrigger
					render={
						<Button
							id={id}
							type="button"
							variant="outline"
							disabled={disabled}
							className="justify-start gap-2"
						>
							<span
								aria-hidden="true"
								className="size-4 shrink-0 rounded-sm ring-1 ring-border"
								style={{
									backgroundColor: color.rgb === undefined ? "transparent" : `#${color.rgb.toString(16).padStart(6, "0")}`
								}}
							/>
							<span className="truncate">
								{color.rgb === undefined ? noneLabel : `#${color.rgb.toString(16).padStart(6, "0").toUpperCase()}`}
							</span>
						</Button>
					}
				/>
				<PopoverContent
					data-preview-surface
					aria-label={label}
					className="w-auto gap-2 p-3"
				>
					<SheetColorGrid
						theme={theme}
						rgb={color.rgb}
						noneLabel={noneLabel}
						onPick={(input, rgb) => {
							setOpen(false)
							onColor({ input, rgb })
						}}
					/>
				</PopoverContent>
			</Popover>
		</Field>
	)
}

function FillTab({ look, theme, onLook }: TabProps & { theme: readonly (readonly SheetSwatch[])[] }) {
	const { t } = useTranslation("preview")
	const patterns = PATTERNS.map(entry => ({ value: entry.pattern, label: t(entry.label) }))

	return (
		<div className="grid gap-4 sm:grid-cols-2">
			<ColorField
				id="format-cells-background"
				label={t("previewSheetFormatBackground")}
				color={look.background}
				noneLabel={t("previewSpreadsheetColorNone")}
				theme={theme}
				onColor={background => {
					onLook(current => ({ ...current, background }))
				}}
			/>
			<ChoiceField<SheetPatternType | "none">
				id="format-cells-pattern"
				label={t("previewSheetFormatPatternStyle")}
				value={look.pattern}
				items={patterns}
				onValue={pattern => {
					onLook(current => ({ ...current, pattern }))
				}}
			/>
			<ColorField
				id="format-cells-pattern-color"
				label={t("previewSheetFormatPatternColor")}
				color={look.patternColor}
				noneLabel={t("previewOfficeColorAutomatic")}
				theme={theme}
				disabled={look.pattern === "none"}
				onColor={patternColor => {
					onLook(current => ({ ...current, patternColor }))
				}}
			/>
		</div>
	)
}

function ProtectionTab({ look, onLook }: TabProps) {
	const { t } = useTranslation("preview")

	return (
		<div className="flex flex-col gap-4">
			<SwitchField
				id="format-cells-locked"
				label={t("previewSheetFormatLocked")}
				checked={look.locked}
				onChecked={locked => {
					onLook(current => ({ ...current, locked }))
				}}
			/>
			<SwitchField
				id="format-cells-formula-hidden"
				label={t("previewSheetFormatFormulaHidden")}
				checked={look.formulaHidden}
				onChecked={formulaHidden => {
					onLook(current => ({ ...current, formulaHidden }))
				}}
			/>
			<FieldDescription>{t("previewSheetFormatProtectionNote")}</FieldDescription>
		</div>
	)
}
