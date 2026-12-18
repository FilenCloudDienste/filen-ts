import { useState, type ReactNode, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react"
import {
	CF_NO_FORMAT,
	cfAppliesTo,
	parseCfAppliesTo,
	type SheetCfFormat,
	type SheetCfRuleChange,
	type SheetCfRuleEntry,
	type SheetCfRuleSpec,
	type SheetCfThreshold,
	type SheetCfThresholdKind,
	type SheetFileKind,
	type SheetRange,
	type SheetRefusal,
	type SheetRgb
} from "@filen/office/core/sheet"
import { cn } from "@filen/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { DocxColorGrid } from "@/features/office/components/officeColorGrid"
import type { PreviewKey } from "@/lib/i18n"
import { refusalKey } from "@/features/spreadsheet/lib/sheetMessages.logic"
import { STANDARD_SHEET_SWATCHES, swatchKeyOf, type SheetSwatch } from "@/features/spreadsheet/toolbar/toolbar.logic"
import {
	CF_CELL_OPERATOR_KEYS,
	CF_ICON_SETS_LISTED,
	CF_PERIODS,
	CF_QUICK_PROMPTS,
	CF_QUICK_TITLES,
	CF_STYLES,
	CF_TEXT_OPERATOR_KEYS,
	CF_THRESHOLD_KINDS,
	cfEditorTypes,
	cfOpenDocument,
	cfRefusalKey,
	cssRgb,
	describeRule,
	editorStart,
	editorTypeOf,
	formatOf,
	iconPreset,
	moveRow,
	quickFields,
	quickRule,
	quickStart,
	ruleComplete,
	sameCfRule,
	thresholdKinds,
	thresholdTakesValue,
	withFormat,
	type CfEditorType,
	type CfManagedRule,
	type CfQuick
} from "@/features/spreadsheet/data/cf.logic"

// Excel's conditional formatting dialogs: a quick rule from the menu (a value and a highlight style), the formatting
// rule editor (New rule, Edit rule) and the rules manager (priorities, Applies to, Stop if true). Each sends its
// rule to the session; a refusal shows in the dialog.

type Apply = () => Promise<SheetRefusal | null>

function useRefusal(kind: SheetFileKind) {
	const [refused, setRefused] = useState<PreviewKey | null>(null)
	const [pending, setPending] = useState(false)

	async function run(apply: Apply, done: () => void): Promise<void> {
		if (pending) return

		setPending(true)

		const refusal = await apply()

		setPending(false)

		if (refusal === null) {
			done()

			return
		}

		setRefused(cfRefusalKey(refusal.reason) ?? refusalKey(refusal, kind))
	}

	return {
		refused,
		pending,
		clear: () => {
			setRefused(null)
		},
		run
	}
}

function Choice<T extends string | number>({
	id,
	label,
	value,
	options,
	className,
	onChange
}: {
	id: string
	label?: string
	value: T
	options: readonly { readonly value: T; readonly label: string }[]
	className?: string
	onChange: (value: T) => void
}) {
	const items = options.map(option => ({ value: option.value, label: option.label }))
	const select = (
		<Select
			items={items}
			value={value}
			onValueChange={(next: T | null) => {
				if (next !== null) onChange(next)
			}}
		>
			<SelectTrigger
				id={id}
				aria-label={label}
				className={label === undefined ? className : undefined}
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent data-preview-surface>
				<SelectGroup>
					{items.map(item => (
						<SelectItem
							key={String(item.value)}
							value={item.value}
						>
							{item.label}
						</SelectItem>
					))}
				</SelectGroup>
			</SelectContent>
		</Select>
	)

	if (label === undefined) return select

	return (
		<Field className={className}>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			{select}
		</Field>
	)
}

function TextField({
	id,
	label,
	value,
	mono,
	className,
	onChange
}: {
	id: string
	label: string
	value: string
	mono?: boolean
	className?: string
	onChange: (value: string) => void
}) {
	return (
		<Field className={className}>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Input
				id={id}
				value={value}
				spellCheck={false}
				autoComplete="off"
				className={mono === true ? "font-mono" : undefined}
				onChange={event => {
					onChange(event.target.value)
				}}
			/>
		</Field>
	)
}

function Toggle({ id, label, checked, onChange }: { id: string; label: string; checked: boolean; onChange: (checked: boolean) => void }) {
	return (
		<Field orientation="horizontal">
			<Switch
				id={id}
				checked={checked}
				onCheckedChange={onChange}
			/>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
		</Field>
	)
}

// A sample of a highlighting rule's format.
export function FormatSample({ format, className }: { format: SheetCfFormat | null; className?: string }) {
	const { t } = useTranslation("preview")
	const decoration = [format?.underline === true ? "underline" : "", format?.strike === true ? "line-through" : ""].join(" ").trim()

	return (
		<span
			className={cn("inline-block truncate border px-2 py-0.5 text-sm", className)}
			style={{
				color: format?.color === null || format === null ? undefined : cssRgb(format.color),
				backgroundColor: format?.fill === null || format === null ? undefined : cssRgb(format.fill),
				borderColor: format?.border === null || format === null ? "transparent" : cssRgb(format.border),
				fontWeight: format?.bold === true ? 700 : undefined,
				fontStyle: format?.italic === true ? "italic" : undefined,
				textDecoration: decoration === "" ? undefined : decoration
			}}
		>
			{format === null ? "" : t("previewSheetCfPreview")}
		</span>
	)
}

// A colour button opening the workbook's theme and standard colours; `none` offers no colour.
function ColorPicker({
	label,
	rgb,
	theme,
	none,
	onPick
}: {
	label: string
	rgb: SheetRgb | null
	theme: readonly (readonly SheetSwatch[])[]
	none: boolean
	onPick: (rgb: SheetRgb | null) => void
}) {
	const { t } = useTranslation("preview")
	const [open, setOpen] = useState(false)
	const all = [...theme.flat(), ...STANDARD_SHEET_SWATCHES]

	return (
		<Field>
			<FieldLabel>{label}</FieldLabel>
			<Popover
				open={open}
				onOpenChange={setOpen}
			>
				<PopoverTrigger
					render={
						<Button
							type="button"
							variant="outline"
							aria-label={label}
							className="justify-start gap-2"
						>
							<span
								aria-hidden="true"
								className="size-4 rounded-sm ring-1 ring-border"
								style={{ backgroundColor: rgb === null ? "transparent" : cssRgb(rgb) }}
							/>
							{rgb === null ? t("previewSheetCfNoColor") : cssRgb(rgb).toUpperCase()}
						</Button>
					}
				/>
				<PopoverContent
					data-preview-surface
					aria-label={label}
					className="w-auto gap-2 p-3"
				>
					<DocxColorGrid
						theme={theme}
						standard={STANDARD_SHEET_SWATCHES}
						chosen={rgb === null ? "none" : swatchKeyOf(rgb, all)}
						none={none ? { label: t("previewSheetCfNoColor"), key: "none" } : undefined}
						onPick={swatch => {
							setOpen(false)
							onPick(swatch === null ? null : Number.parseInt(swatch.rgb, 16))
						}}
					/>
				</PopoverContent>
			</Popover>
		</Field>
	)
}

// --- Quick rule ---

export interface CfQuickDialogProps {
	quick: CfQuick | null
	kind: SheetFileKind
	onClose: () => void
	onApply: (rule: SheetCfRuleSpec) => Promise<SheetRefusal | null>
	// Custom format…: the rule editor, starting from the dialog's rule.
	onCustom: (rule: SheetCfRuleSpec) => void
}

export function CfQuickDialog(props: CfQuickDialogProps) {
	return (
		<Dialog
			open={props.quick !== null}
			onOpenChange={open => {
				if (!open) props.onClose()
			}}
		>
			<DialogContent className="sm:max-w-md">
				{props.quick === null ? null : (
					<QuickForm
						{...props}
						quick={props.quick}
					/>
				)}
			</DialogContent>
		</Dialog>
	)
}

const CUSTOM = -1

function QuickForm({ quick, kind, onClose, onApply, onCustom }: CfQuickDialogProps & { quick: CfQuick }) {
	const { t } = useTranslation(["preview", "common"])
	const [state, setState] = useState(() => quickStart(quick))
	const refusal = useRefusal(kind)
	const fields = quickFields(quick)
	const format = CF_STYLES[state.style]?.format ?? CF_NO_FORMAT
	const rule = quickRule(quick, state, format)
	const change = (next: Partial<typeof state>): void => {
		refusal.clear()
		setState(current => ({ ...current, ...next }))
	}

	function handleSubmit(event: SubmitEvent): void {
		event.preventDefault()

		if (rule !== null) void refusal.run(() => onApply(rule), onClose)
	}

	return (
		<form
			onSubmit={handleSubmit}
			className="flex flex-col gap-4"
		>
			<DialogHeader>
				<DialogTitle>{t(CF_QUICK_TITLES[quick]).replace(/…$/u, "")}</DialogTitle>
				<DialogDescription>{t(CF_QUICK_PROMPTS[quick])}</DialogDescription>
			</DialogHeader>
			<div className="grid gap-4 sm:grid-cols-2">
				{fields === "value" || fields === "values" || fields === "text" ? (
					<TextField
						id="cf-quick-value"
						label={t(
							fields === "text" ? "previewSheetCfText" : fields === "values" ? "previewSheetCfMinimum" : "previewSheetCfValue"
						)}
						value={state.value1}
						onChange={value1 => {
							change({ value1 })
						}}
					/>
				) : null}
				{fields === "values" ? (
					<TextField
						id="cf-quick-value2"
						label={t("previewSheetCfAnd")}
						value={state.value2}
						onChange={value2 => {
							change({ value2 })
						}}
					/>
				) : null}
				{fields === "period" ? (
					<Choice
						id="cf-quick-period"
						label={t("previewSheetCfPeriod")}
						value={state.period}
						options={CF_PERIODS.map(entry => ({ value: entry.value, label: t(entry.key) }))}
						onChange={period => {
							change({ period })
						}}
					/>
				) : null}
				{fields === "duplicates" ? (
					<Choice
						id="cf-quick-duplicates"
						label={t("previewSheetCfCells")}
						value={state.unique ? "unique" : "duplicate"}
						options={[
							{ value: "duplicate", label: t("previewSheetCfDuplicate") },
							{ value: "unique", label: t("previewSheetCfUnique") }
						]}
						onChange={value => {
							change({ unique: value === "unique" })
						}}
					/>
				) : null}
				{fields === "rank" ? (
					<TextField
						id="cf-quick-rank"
						label={t(
							quick === "topPercent" || quick === "bottomPercent" ? "previewSheetCfPercentOfRange" : "previewSheetCfRank"
						)}
						value={state.rank}
						onChange={rank => {
							change({ rank })
						}}
					/>
				) : null}
				<Choice
					id="cf-quick-style"
					label={t("previewSheetCfWith")}
					value={state.style}
					className="sm:col-span-2"
					options={[
						...CF_STYLES.map((style, index) => ({ value: index, label: t(style.key) })),
						{ value: CUSTOM, label: t("previewSheetCfStyleCustom") }
					]}
					onChange={style => {
						if (style === CUSTOM) {
							onCustom(
								quickRule(quick, state, format) ??
									quickRule(quick, { ...state, value1: "", value2: "", rank: "10" }, format) ??
									editorStart("cellIs", format)
							)
							onClose()

							return
						}

						change({ style })
					}}
				/>
			</div>
			{fields === "value" || fields === "values" ? <FieldDescription>{t("previewSheetCfValueHint")}</FieldDescription> : null}
			{refusal.refused === null ? null : <FieldError>{t(refusal.refused)}</FieldError>}
			<DialogFooter>
				<Button
					type="button"
					variant="outline"
					onClick={onClose}
				>
					{t("common:cancel")}
				</Button>
				<Button
					type="submit"
					disabled={rule === null || refusal.pending}
				>
					{t("previewSheetCfOk")}
				</Button>
			</DialogFooter>
		</form>
	)
}

// --- Rule editor ---

export interface CfRuleDialogProps {
	// The rule to start from and whether it is new; null while closed.
	editing: { readonly rule: SheetCfRuleSpec; readonly isNew: boolean } | null
	kind: SheetFileKind
	theme: readonly (readonly SheetSwatch[])[]
	onClose: () => void
	// Resolves with why the rule was refused, null once taken.
	onApply: (rule: SheetCfRuleSpec) => Promise<SheetRefusal | null>
}

export function CfRuleDialog(props: CfRuleDialogProps) {
	return (
		<Dialog
			open={props.editing !== null}
			onOpenChange={open => {
				if (!open) props.onClose()
			}}
		>
			<DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
				{props.editing === null ? null : (
					<RuleForm
						{...props}
						initial={props.editing.rule}
						isNew={props.editing.isNew}
					/>
				)}
			</DialogContent>
		</Dialog>
	)
}

function ThresholdRow({
	id,
	label,
	threshold,
	place,
	odf,
	children,
	onChange
}: {
	id: string
	label: string
	threshold: SheetCfThreshold
	place: Parameters<typeof thresholdKinds>[0]
	// An OpenDocument spreadsheet's: an icon threshold is met at its value.
	odf?: boolean
	children?: ReactNode
	onChange: (threshold: SheetCfThreshold) => void
}) {
	const { t } = useTranslation("preview")
	const kinds = thresholdKinds(place)

	return (
		<fieldset className="grid gap-3 sm:grid-cols-3">
			<legend className="mb-1 text-sm font-medium">{label}</legend>
			{place === "icon" && !odf ? (
				<Choice
					id={`${id}-gte`}
					value={threshold.gte ? "gte" : "gt"}
					options={[
						{ value: "gte", label: t("previewSheetCfAtLeast") },
						{ value: "gt", label: t("previewSheetCfMoreThan") }
					]}
					onChange={value => {
						onChange({ ...threshold, gte: value === "gte" })
					}}
				/>
			) : null}
			<Choice
				id={`${id}-kind`}
				value={threshold.kind}
				options={CF_THRESHOLD_KINDS.filter(entry => kinds.includes(entry.value)).map(entry => ({
					value: entry.value,
					label: t(entry.key)
				}))}
				onChange={(kind: SheetCfThresholdKind) => {
					onChange({ ...threshold, kind, value: thresholdTakesValue(kind) ? threshold.value : "" })
				}}
			/>
			{thresholdTakesValue(threshold.kind) ? (
				<Input
					id={`${id}-value`}
					aria-label={t("previewSheetCfValue")}
					value={threshold.value}
					spellCheck={false}
					autoComplete="off"
					onChange={event => {
						onChange({ ...threshold, value: event.target.value })
					}}
				/>
			) : null}
			{children}
		</fieldset>
	)
}

function FormatFields({
	format,
	theme,
	onChange
}: {
	format: SheetCfFormat
	theme: readonly (readonly SheetSwatch[])[]
	onChange: (format: SheetCfFormat) => void
}) {
	const { t } = useTranslation("preview")
	const toggles = [
		{ key: "bold", label: "previewSheetCfBold" },
		{ key: "italic", label: "previewSheetCfItalic" },
		{ key: "underline", label: "previewSheetCfUnderline" },
		{ key: "strike", label: "previewSheetCfStrikethrough" }
	] as const

	return (
		<div className="flex flex-col gap-3">
			<div className="flex items-center justify-between gap-3">
				<span className="text-sm font-medium">{t("previewSheetCfFormat")}</span>
				<FormatSample format={format} />
			</div>
			<div className="flex flex-wrap gap-x-6 gap-y-3">
				{toggles.map(toggle => (
					<Toggle
						key={toggle.key}
						id={`cf-format-${toggle.key}`}
						label={t(toggle.label)}
						checked={format[toggle.key]}
						onChange={checked => {
							onChange({ ...format, [toggle.key]: checked })
						}}
					/>
				))}
			</div>
			<div className="grid gap-4 sm:grid-cols-3">
				<ColorPicker
					label={t("previewSheetCfFontColor")}
					rgb={format.color}
					theme={theme}
					none
					onPick={color => {
						onChange({ ...format, color })
					}}
				/>
				<ColorPicker
					label={t("previewSheetCfFillColor")}
					rgb={format.fill}
					theme={theme}
					none
					onPick={fill => {
						onChange({ ...format, fill })
					}}
				/>
				<ColorPicker
					label={t("previewSheetCfBorderColor")}
					rgb={format.border}
					theme={theme}
					none
					onPick={border => {
						onChange({ ...format, border })
					}}
				/>
			</div>
		</div>
	)
}

function RuleFields({
	rule,
	odf,
	theme,
	onChange
}: {
	rule: SheetCfRuleSpec
	// An OpenDocument spreadsheet's: only what LibreOffice holds is offered.
	odf: boolean
	theme: readonly (readonly SheetSwatch[])[]
	onChange: (rule: SheetCfRuleSpec) => void
}) {
	const { t } = useTranslation("preview")

	switch (rule.kind) {
		case "cellIs": {
			const two = rule.operator === "between" || rule.operator === "notBetween"

			return (
				<div className="grid gap-4 sm:grid-cols-3">
					<Choice
						id="cf-rule-operator"
						label={t("previewSheetCfOperator")}
						value={rule.operator}
						options={CF_CELL_OPERATOR_KEYS.map(entry => ({ value: entry.value, label: t(entry.key) }))}
						onChange={operator => {
							onChange({ ...rule, operator })
						}}
					/>
					<TextField
						id="cf-rule-value1"
						label={t(two ? "previewSheetCfMinimum" : "previewSheetCfValue")}
						value={rule.value1}
						onChange={value1 => {
							onChange({ ...rule, value1 })
						}}
					/>
					{two ? (
						<TextField
							id="cf-rule-value2"
							label={t("previewSheetCfMaximum")}
							value={rule.value2}
							onChange={value2 => {
								onChange({ ...rule, value2 })
							}}
						/>
					) : null}
				</div>
			)
		}
		case "text":
			return (
				<div className="grid gap-4 sm:grid-cols-2">
					<Choice
						id="cf-rule-text-operator"
						label={t("previewSheetCfOperator")}
						value={rule.operator}
						options={CF_TEXT_OPERATOR_KEYS.map(entry => ({ value: entry.value, label: t(entry.key) }))}
						onChange={operator => {
							onChange({ ...rule, operator })
						}}
					/>
					<TextField
						id="cf-rule-text"
						label={t("previewSheetCfText")}
						value={rule.text}
						onChange={text => {
							onChange({ ...rule, text })
						}}
					/>
				</div>
			)
		case "timePeriod":
			return (
				<Choice
					id="cf-rule-period"
					label={t("previewSheetCfPeriod")}
					value={rule.period}
					options={CF_PERIODS.map(entry => ({ value: entry.value, label: t(entry.key) }))}
					onChange={period => {
						onChange({ ...rule, period })
					}}
				/>
			)
		case "blanks":
		case "errors":
			return (
				<Choice
					id="cf-rule-blanks"
					label={t("previewSheetCfCells")}
					value={rule.not ? "not" : "is"}
					options={[
						{ value: "is", label: t(rule.kind === "blanks" ? "previewSheetCfBlanks" : "previewSheetCfErrors") },
						{ value: "not", label: t(rule.kind === "blanks" ? "previewSheetCfNoBlanks" : "previewSheetCfNoErrors") }
					]}
					onChange={value => {
						onChange({ ...rule, not: value === "not" })
					}}
				/>
			)
		case "duplicates":
			return (
				<Choice
					id="cf-rule-duplicates"
					label={t("previewSheetCfCells")}
					value={rule.unique ? "unique" : "duplicate"}
					options={[
						{ value: "duplicate", label: t("previewSheetCfDuplicate") },
						{ value: "unique", label: t("previewSheetCfUnique") }
					]}
					onChange={value => {
						onChange({ ...rule, unique: value === "unique" })
					}}
				/>
			)
		case "top10":
			return (
				<div className="flex flex-col gap-3">
					<div className="grid gap-4 sm:grid-cols-2">
						<Choice
							id="cf-rule-top"
							label={t("previewSheetCfCells")}
							value={rule.bottom ? "bottom" : "top"}
							options={[
								{ value: "top", label: t("previewSheetCfTop") },
								{ value: "bottom", label: t("previewSheetCfBottom") }
							]}
							onChange={value => {
								onChange({ ...rule, bottom: value === "bottom" })
							}}
						/>
						<TextField
							id="cf-rule-rank"
							label={t("previewSheetCfRank")}
							value={Number.isFinite(rule.rank) ? String(rule.rank) : ""}
							onChange={value => {
								onChange({ ...rule, rank: value.trim() === "" ? Number.NaN : Number(value) })
							}}
						/>
					</div>
					<Toggle
						id="cf-rule-percent"
						label={t("previewSheetCfPercentOfRange")}
						checked={rule.percent}
						onChange={percent => {
							onChange({ ...rule, percent })
						}}
					/>
				</div>
			)
		case "average":
			return (
				<div className={cn("grid gap-4", !odf && "sm:grid-cols-2")}>
					<Choice
						id="cf-rule-average"
						label={t("previewSheetCfCells")}
						value={`${rule.above ? "above" : "below"}${rule.equal ? "Equal" : ""}`}
						options={[
							{ value: "above", label: t("previewSheetCfAbove") },
							{ value: "below", label: t("previewSheetCfBelow") },
							{ value: "aboveEqual", label: t("previewSheetCfEqualOrAbove") },
							{ value: "belowEqual", label: t("previewSheetCfEqualOrBelow") }
						]}
						onChange={value => {
							onChange({ ...rule, above: value.startsWith("above"), equal: value.endsWith("Equal") })
						}}
					/>
					{odf ? null : (
						<Choice
							id="cf-rule-stddev"
							label={t("previewSheetCfStdDev")}
							value={rule.stdDev}
							options={[0, 1, 2, 3].map(value => ({ value, label: String(value) }))}
							onChange={stdDev => {
								onChange({ ...rule, stdDev })
							}}
						/>
					)}
				</div>
			)
		case "expression":
			return (
				<TextField
					id="cf-rule-formula"
					label={t("previewSheetCfFormula")}
					value={rule.formula}
					mono
					onChange={formula => {
						onChange({ ...rule, formula })
					}}
				/>
			)
		case "colorScale":
			return (
				<div className="flex flex-col gap-4">
					{rule.points.map((point, index) => {
						const last = index === rule.points.length - 1
						const place = index === 0 ? "min" : last ? "max" : "mid"

						return (
							<ThresholdRow
								key={place}
								id={`cf-scale-${place}`}
								label={t(index === 0 ? "previewSheetCfLowest" : last ? "previewSheetCfHighest" : "previewSheetCfMidpoint")}
								threshold={point.threshold}
								place={place}
								onChange={threshold => {
									onChange({
										...rule,
										points: rule.points.map((entry, i) => (i === index ? { ...entry, threshold } : entry))
									})
								}}
							>
								<ColorPicker
									label={t("previewSheetCfColor")}
									rgb={point.color}
									theme={theme}
									none={false}
									onPick={color => {
										if (color !== null)
											onChange({
												...rule,
												points: rule.points.map((entry, i) => (i === index ? { ...entry, color } : entry))
											})
									}}
								/>
							</ThresholdRow>
						)
					})}
				</div>
			)
		case "dataBar":
			return (
				<div className="flex flex-col gap-4">
					<ThresholdRow
						id="cf-bar-min"
						label={t("previewSheetCfLowest")}
						threshold={rule.min}
						place="barMin"
						onChange={min => {
							onChange({ ...rule, min })
						}}
					/>
					<ThresholdRow
						id="cf-bar-max"
						label={t("previewSheetCfHighest")}
						threshold={rule.max}
						place="barMax"
						onChange={max => {
							onChange({ ...rule, max })
						}}
					/>
					<div className="grid gap-4 sm:grid-cols-2">
						<Choice
							id="cf-bar-fill"
							label={t("previewSheetCfFill")}
							value={rule.gradient ? "gradient" : "solid"}
							options={[
								{ value: "gradient", label: t("previewSheetCfGradientFill") },
								{ value: "solid", label: t("previewSheetCfSolidFill") }
							]}
							onChange={value => {
								onChange({ ...rule, gradient: value === "gradient" })
							}}
						/>
						<ColorPicker
							label={t("previewSheetCfColor")}
							rgb={rule.color}
							theme={theme}
							none={false}
							onPick={color => {
								if (color !== null) onChange({ ...rule, color })
							}}
						/>
					</div>
					<Toggle
						id="cf-bar-only"
						label={t("previewSheetCfShowOnly")}
						checked={!rule.showValue}
						onChange={only => {
							onChange({ ...rule, showValue: !only })
						}}
					/>
				</div>
			)
		case "iconSet":
			return (
				<div className="flex flex-col gap-4">
					<Choice
						id="cf-icon-set"
						label={t("previewSheetCfIconStyle")}
						value={rule.set}
						options={CF_ICON_SETS_LISTED.map(entry => ({ value: entry.set, label: t(entry.key) }))}
						onChange={set => {
							const preset = iconPreset(set)

							onChange(preset.kind === "iconSet" ? { ...preset, reverse: rule.reverse, showValue: rule.showValue } : preset)
						}}
					/>
					{rule.thresholds.map((threshold, index) => (
						<ThresholdRow
							key={String(index)}
							id={`cf-icon-${String(index)}`}
							label={t("previewSheetCfIconWhen", { number: index + 2 })}
							threshold={threshold}
							place="icon"
							odf={odf}
							onChange={next => {
								onChange({ ...rule, thresholds: rule.thresholds.map((entry, i) => (i === index ? next : entry)) })
							}}
						/>
					))}
					<div className="flex flex-wrap gap-x-6 gap-y-3">
						{odf ? null : (
							<Toggle
								id="cf-icon-reverse"
								label={t("previewSheetCfReverse")}
								checked={rule.reverse}
								onChange={reverse => {
									onChange({ ...rule, reverse })
								}}
							/>
						)}
						<Toggle
							id="cf-icon-only"
							label={t("previewSheetCfShowOnly")}
							checked={!rule.showValue}
							onChange={only => {
								onChange({ ...rule, showValue: !only })
							}}
						/>
					</div>
				</div>
			)
	}
}

function RuleForm({ initial, isNew, kind, theme, onClose, onApply }: CfRuleDialogProps & { initial: SheetCfRuleSpec; isNew: boolean }) {
	const { t } = useTranslation(["preview", "common"])
	const [rule, setRule] = useState(initial)
	const refusal = useRefusal(kind)
	const format = formatOf(rule)
	const change = (next: SheetCfRuleSpec): void => {
		refusal.clear()
		setRule(next)
	}

	function handleSubmit(event: SubmitEvent): void {
		event.preventDefault()

		if (ruleComplete(rule)) void refusal.run(() => onApply(rule), onClose)
	}

	return (
		<form
			onSubmit={handleSubmit}
			className="flex flex-col gap-5"
		>
			<DialogHeader>
				<DialogTitle>{t(isNew ? "previewSheetCfNewRuleTitle" : "previewSheetCfEditRuleTitle")}</DialogTitle>
				<DialogDescription>{t("previewSheetCfRuleBody")}</DialogDescription>
			</DialogHeader>
			<Choice
				id="cf-rule-type"
				label={t("previewSheetCfRuleType")}
				value={editorTypeOf(rule)}
				options={cfEditorTypes(kind).map(entry => ({ value: entry.value, label: t(entry.key) }))}
				onChange={(type: CfEditorType) => {
					change(editorStart(type, format ?? CF_STYLES[0]?.format ?? CF_NO_FORMAT))
				}}
			/>
			<RuleFields
				rule={rule}
				odf={cfOpenDocument(kind)}
				theme={theme}
				onChange={change}
			/>
			{format === null ? null : (
				<>
					<Separator />
					<FormatFields
						format={format}
						theme={theme}
						onChange={next => {
							change(withFormat(rule, next))
						}}
					/>
				</>
			)}
			{refusal.refused === null ? null : <FieldError>{t(refusal.refused)}</FieldError>}
			<DialogFooter>
				<Button
					type="button"
					variant="outline"
					onClick={onClose}
				>
					{t("common:cancel")}
				</Button>
				<Button
					type="submit"
					disabled={!ruleComplete(rule) || refusal.pending}
				>
					{t("previewSheetCfOk")}
				</Button>
			</DialogFooter>
		</form>
	)
}

// --- Rules manager ---

export interface CfManageDialogProps {
	// The sheet's rules as listed when it opened; null while closed.
	rules: readonly SheetCfRuleEntry[] | null
	// The selection, for "Current selection" and a new rule's ranges.
	selection: readonly SheetRange[]
	kind: SheetFileKind
	theme: readonly (readonly SheetSwatch[])[]
	onClose: () => void
	onApply: (rules: readonly SheetCfRuleChange[]) => Promise<SheetRefusal | null>
}

export function CfManageDialog(props: CfManageDialogProps) {
	return (
		<Dialog
			open={props.rules !== null}
			onOpenChange={open => {
				if (!open) props.onClose()
			}}
		>
			<DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
				{props.rules === null ? null : (
					<ManageForm
						{...props}
						initial={props.rules}
					/>
				)}
			</DialogContent>
		</Dialog>
	)
}

function intersects(ranges: readonly SheetRange[], selection: readonly SheetRange[]): boolean {
	return ranges.some(range =>
		selection.some(
			cut =>
				cut.startRow <= range.endRow && cut.endRow >= range.startRow && cut.startCol <= range.endCol && cut.endCol >= range.startCol
		)
	)
}

function ManageForm({ initial, selection, kind, theme, onClose, onApply }: CfManageDialogProps & { initial: readonly SheetCfRuleEntry[] }) {
	const { t } = useTranslation(["preview", "common"])
	const [rows, setRows] = useState<CfManagedRule[]>(() =>
		initial.map(entry => ({
			key: entry.id,
			id: entry.id,
			rule: entry.rule,
			type: entry.type,
			format: entry.format,
			appliesTo: cfAppliesTo(entry.ranges),
			stopIfTrue: entry.stopIfTrue,
			edited: false
		}))
	)
	const [scope, setScope] = useState<"selection" | "sheet">("selection")
	const [picked, setPicked] = useState<number | null>(null)
	const [editing, setEditing] = useState<{ key: number | null; rule: SheetCfRuleSpec } | null>(null)
	const [nextKey, setNextKey] = useState(-1)
	const refusal = useRefusal(kind)
	// LibreOffice has no Stop If True.
	const stops = !cfOpenDocument(kind)
	const columns = stops ? "sm:grid-cols-[1fr_8rem_12rem_6rem]" : "sm:grid-cols-[1fr_8rem_12rem]"
	const shown = rows.filter(row => {
		if (scope === "sheet") return true

		const ranges = parseCfAppliesTo(row.appliesTo)

		return ranges === null || intersects(ranges, selection)
	})
	// The chosen rule among those shown (the first while none is): a hidden rule is never acted on.
	const shownKeys = new Set(shown.map(row => row.key))
	const chosen = picked !== null && shownKeys.has(picked) ? picked : (shown[0]?.key ?? null)
	const shownIndex = shown.findIndex(row => row.key === chosen)
	const current = shown[shownIndex]
	const index = rows.findIndex(row => row.key === chosen)
	const isShown = (row: CfManagedRule): boolean => shownKeys.has(row.key)
	const invalid = rows.some(row => parseCfAppliesTo(row.appliesTo) === null)
	const update = (key: number, next: Partial<CfManagedRule>): void => {
		refusal.clear()
		setRows(list => list.map(row => (row.key === key ? { ...row, ...next } : row)))
	}

	function changes(): SheetCfRuleChange[] | null {
		const out: SheetCfRuleChange[] = []

		for (const row of rows) {
			const ranges = parseCfAppliesTo(row.appliesTo)

			if (ranges === null) return null

			out.push({ id: row.id, ranges, stopIfTrue: row.stopIfTrue, rule: row.edited ? row.rule : null })
		}

		return out
	}

	function apply(): void {
		const list = changes()

		if (list !== null) void refusal.run(() => onApply(list), onClose)
	}

	return (
		<div className="flex flex-col gap-4">
			<DialogHeader>
				<DialogTitle>{t("previewSheetCfManageTitle")}</DialogTitle>
				<DialogDescription>{t("previewSheetCfManageBody")}</DialogDescription>
			</DialogHeader>
			<div className="flex flex-wrap items-end gap-2">
				<Choice
					id="cf-manage-scope"
					label={t("previewSheetCfShowFor")}
					value={scope}
					options={[
						{ value: "selection", label: t("previewSheetCfShowSelection") },
						{ value: "sheet", label: t("previewSheetCfShowSheet") }
					]}
					onChange={next => {
						setScope(next)
						setPicked(null)
					}}
				/>
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						setEditing({ key: null, rule: editorStart("cellIs", CF_STYLES[0]?.format ?? CF_NO_FORMAT) })
					}}
				>
					{t("previewSheetCfNewRule")}
				</Button>
				<Button
					type="button"
					variant="outline"
					disabled={current?.rule === null || current === undefined}
					onClick={() => {
						if (current?.rule !== null && current !== undefined) setEditing({ key: current.key, rule: current.rule })
					}}
				>
					{t("previewSheetCfEditRule")}
				</Button>
				<Button
					type="button"
					variant="outline"
					disabled={current === undefined}
					onClick={() => {
						refusal.clear()
						setRows(list => list.filter(row => row.key !== chosen))
						setPicked(shown[shownIndex + 1]?.key ?? shown[shownIndex - 1]?.key ?? null)
					}}
				>
					{t("previewSheetCfDeleteRule")}
				</Button>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					aria-label={t("previewSheetCfMoveUp")}
					disabled={shownIndex <= 0}
					onClick={() => {
						setRows(list => moveRow(list, index, -1, isShown))
					}}
				>
					<ArrowUpIcon />
				</Button>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					aria-label={t("previewSheetCfMoveDown")}
					disabled={shownIndex < 0 || shownIndex >= shown.length - 1}
					onClick={() => {
						setRows(list => moveRow(list, index, 1, isShown))
					}}
				>
					<ArrowDownIcon />
				</Button>
			</div>
			{shown.length === 0 ? (
				<p className="py-6 text-center text-sm text-muted-foreground">{t("previewSheetCfNoRules")}</p>
			) : (
				<div
					role="listbox"
					aria-label={t("previewSheetCfManageTitle")}
					className="flex flex-col divide-y rounded-md border"
				>
					<div className={cn("hidden gap-3 px-3 py-2 text-xs font-medium text-muted-foreground sm:grid", columns)}>
						<span>{t("previewSheetCfColumnRule")}</span>
						<span>{t("previewSheetCfFormat")}</span>
						<span>{t("previewSheetCfColumnAppliesTo")}</span>
						{stops ? <span>{t("previewSheetCfColumnStop")}</span> : null}
					</div>
					{shown.map(row => {
						const description = describeRule(row)
						const translated = Object.fromEntries(Object.entries(description.translate).map(([name, key]) => [name, t(key)]))
						const valid = parseCfAppliesTo(row.appliesTo) !== null

						return (
							<div
								key={row.key}
								role="option"
								aria-selected={row.key === chosen}
								tabIndex={0}
								className={cn(
									"grid grid-cols-1 items-center gap-2 px-3 py-2 sm:gap-3",
									columns,
									row.key === chosen && "bg-accent"
								)}
								onClick={() => {
									setPicked(row.key)
								}}
								onKeyDown={event => {
									if (event.key === "Enter" || event.key === " ") setPicked(row.key)
								}}
							>
								<span className="truncate text-sm">{t(description.key, { ...description.values, ...translated })}</span>
								<FormatSample format={row.format} />
								<Input
									aria-label={t("previewSheetCfColumnAppliesTo")}
									aria-invalid={valid ? undefined : true}
									value={row.appliesTo}
									spellCheck={false}
									autoComplete="off"
									className="font-mono"
									onChange={event => {
										update(row.key, { appliesTo: event.target.value })
									}}
								/>
								{stops ? (
									<Switch
										aria-label={t("previewSheetCfColumnStop")}
										checked={row.stopIfTrue}
										onCheckedChange={stopIfTrue => {
											update(row.key, { stopIfTrue })
										}}
									/>
								) : null}
							</div>
						)
					})}
				</div>
			)}
			{invalid ? <FieldError>{t("previewSheetCfInvalidRange")}</FieldError> : null}
			{refusal.refused === null ? null : <FieldError>{t(refusal.refused)}</FieldError>}
			<DialogFooter>
				<Button
					type="button"
					variant="outline"
					onClick={onClose}
				>
					{t("common:cancel")}
				</Button>
				<Button
					type="button"
					disabled={invalid || refusal.pending}
					onClick={apply}
				>
					{t("previewSheetCfOk")}
				</Button>
			</DialogFooter>
			<CfRuleDialog
				editing={editing === null ? null : { rule: editing.rule, isNew: editing.key === null }}
				kind={kind}
				theme={theme}
				onClose={() => {
					setEditing(null)
				}}
				onApply={rule => {
					const key = editing?.key ?? null

					refusal.clear()

					if (key === null) {
						setRows(list => [
							{
								key: nextKey,
								id: null,
								rule,
								type: null,
								format: formatOf(rule),
								appliesTo: cfAppliesTo(selection),
								stopIfTrue: false,
								edited: true
							},
							...list
						])
						setPicked(nextKey)
						setNextKey(value => value - 1)
					} else {
						const row = rows.find(candidate => candidate.key === key)
						// A rule confirmed as it was listed stays as written.
						const edited = row === undefined || row.edited || row.rule === null || !sameCfRule(row.rule, rule)

						update(key, { rule, format: formatOf(rule), edited })
					}

					return Promise.resolve(null)
				}}
			/>
		</div>
	)
}
