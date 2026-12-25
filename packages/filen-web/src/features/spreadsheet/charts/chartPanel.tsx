import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react"
import type { SheetId, SheetRange } from "@filen/office/core/sheet"
import type {
	ChartAxisInfo,
	ChartAxisPatch,
	ChartColor,
	ChartInfo,
	ChartLabels,
	ChartPlotInfo,
	ChartSeriesFormatPatch,
	ChartSeriesInfo,
	SheetChartEdit
} from "@filen/office/react/sheet/charts"
import { cn } from "@filen/shared"
import { isImeKeydown } from "@filen/shared/keymap"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { FIELD_CONTROL_CLASS } from "@/components/ui/surface"
import { Switch } from "@/components/ui/switch"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { DocxColorGrid } from "@/features/office/components/officeColorGrid"
import type { PreviewKey } from "@/lib/i18n"
import {
	SHEET_CHART_TYPES,
	COLOR_SCHEMES,
	COMBO_TYPES,
	DASH_OPTIONS,
	ERROR_BAR_OPTIONS,
	ERROR_DIRECTION_OPTIONS,
	LEGEND_OPTIONS,
	MARKER_OPTIONS,
	TRENDLINE_OPTIONS,
	axisKey,
	sheetEditableType,
	groupingOptions,
	labelPositionOptions,
	numberField,
	numberText,
	selectionReference,
	seriesLabel,
	seriesLook,
	styleColumn,
	styleWithColumn,
	typeKey,
	valueErrorBars
} from "@/features/spreadsheet/charts/chartPanel.logic"
import { STANDARD_SHEET_SWATCHES } from "@/features/spreadsheet/toolbar/toolbar.logic"

// The chart editor beside the grid: the chart's type, its series and the cells they read, its axes,
// and its title, legend and data labels. Every change is one edit the grid's chart shows at once and one undo step;
// text fields apply on Enter or when they lose focus, and show the chart's value again when an edit is refused. A chart
// holding what the editor cannot change shows read-only. Series edits name their series by its id (c:idx), so a click
// sent before the panel read the chart again acts on the series it was meant for. Opened, the panel takes focus at its
// heading.

export type ChartPanelState =
	| { readonly status: "loading" }
	| { readonly status: "gone" }
	// `lookFixed`: the file cannot hold an edit of the series' look or the chart style (its controls are not shown).
	| { readonly status: "ready"; readonly info: ChartInfo; readonly readOnly: boolean; readonly lookFixed?: boolean }

// Sends an edit. Its answer, when it has one, resolves to false for an edit refused or failed, and never rejects.
type EditHandler = ((edit: SheetChartEdit) => void) | ((edit: SheetChartEdit) => Promise<boolean>)

export interface ChartPanelProps {
	readonly sheet: SheetId
	readonly part: string
	readonly state: ChartPanelState
	readonly canEdit: boolean
	// The grid's selected range (a new series' values).
	readonly selection: SheetRange | undefined
	readonly onEdit: EditHandler
	readonly onClose: () => void
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<Collapsible
			defaultOpen
			className="border-b border-border"
		>
			<CollapsibleTrigger className="flex w-full items-center justify-between px-4 py-3 text-left text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/30 [&[data-panel-open]>svg]:rotate-180">
				{title}
				<ChevronDownIcon className="size-4 transition-transform" />
			</CollapsibleTrigger>
			<CollapsibleContent className="flex flex-col gap-4 px-4 pb-4">{children}</CollapsibleContent>
		</Collapsible>
	)
}

function Choice<T extends string>({
	id,
	label,
	value,
	options,
	disabled,
	onChange
}: {
	id: string
	label: string
	value: T
	options: readonly { readonly value: T; readonly key: PreviewKey }[]
	disabled: boolean
	onChange: (value: T) => void
}) {
	const { t } = useTranslation("preview")
	const items = options.map(option => ({ value: option.value, label: t(option.key) }))

	return (
		<Field>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Select
				items={items}
				value={value}
				disabled={disabled}
				onValueChange={(next: T | null) => {
					if (next !== null && next !== value) onChange(next)
				}}
			>
				<SelectTrigger id={id}>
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
		</Field>
	)
}

function Toggle({
	id,
	label,
	checked,
	disabled,
	onChange
}: {
	id: string
	label: string
	checked: boolean
	disabled: boolean
	onChange: (checked: boolean) => void
}) {
	return (
		<Field orientation="horizontal">
			<Switch
				id={id}
				checked={checked}
				disabled={disabled}
				onCheckedChange={onChange}
			/>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
		</Field>
	)
}

// A text field applied on Enter or blur; it starts again from `value` whenever the chart changes it.
function TextField({
	id,
	label,
	value,
	placeholder,
	hint,
	mono,
	multiline,
	disabled,
	onCommit
}: {
	id: string
	label: string
	value: string
	placeholder?: string
	hint?: string
	mono?: boolean
	// Text of several lines: Shift+Enter adds one.
	multiline?: boolean
	disabled: boolean
	onCommit: (text: string) => ReturnType<EditHandler>
}) {
	// What was typed; null shows the chart's value.
	const [draft, setDraft] = useState<string | null>(null)
	const [shown, setShown] = useState(value)
	// What was last sent and has not come back as the chart's value yet: Enter then blur sends it once.
	const [sent, setSent] = useState<string | null>(null)
	const text = draft ?? value

	// The chart's value changed (this edit landed, an undo, another field): the field shows it.
	if (shown !== value) {
		setShown(value)
		setDraft(null)
		setSent(null)
	}

	const commit = (): void => {
		if (text === value || text === sent) return

		setSent(text)

		void Promise.resolve(onCommit(text)).then(ok => {
			if (ok !== false) return

			// Refused: the chart's value again, unless something else was typed or sent since.
			setDraft(current => (current === text ? null : current))
			setSent(current => (current === text ? null : current))
		})
	}

	const control = {
		id,
		value: text,
		disabled,
		placeholder,
		spellCheck: false,
		autoComplete: "off",
		onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
			setDraft(event.target.value)
		},
		onBlur: commit,
		onKeyDown: (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
			if (isImeKeydown(event.nativeEvent)) {
				// The input method's own key: it neither applies the field nor closes the panel.
				event.stopPropagation()
			} else if (event.key === "Enter" && !(multiline === true && event.shiftKey)) {
				event.preventDefault()
				commit()
			} else if (event.key === "Escape" && text !== value) {
				event.preventDefault()
				event.stopPropagation()
				setDraft(null)
				setSent(null)
			}
		}
	}

	return (
		<Field>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			{multiline === true ? (
				<textarea
					{...control}
					rows={text.split("\n").length}
					className={cn(
						"field-sizing-content min-h-8 w-full resize-none px-2.5 py-1 text-base leading-5.5 placeholder:text-muted-foreground disabled:pointer-events-none md:text-sm",
						FIELD_CONTROL_CLASS
					)}
				/>
			) : (
				<Input
					{...control}
					className={mono === true ? "font-mono" : undefined}
				/>
			)}
			{hint === undefined ? null : <FieldDescription>{hint}</FieldDescription>}
		</Field>
	)
}

// The layout of a 3-D column or bar chart whose series stand in depth: shown as such, not offered to other charts.
const STANDARD_GROUPING = { value: "standard", key: "previewSheetChartGroupingStandard" } as const

function PlotFields({ plot, combo, disabled, onEdit }: { plot: ChartPlotInfo; combo: boolean; disabled: boolean; onEdit: EditHandler }) {
	const { t } = useTranslation("preview")
	const types = combo ? SHEET_CHART_TYPES.filter(entry => COMBO_TYPES.has(entry.value)) : SHEET_CHART_TYPES
	const groupings = groupingOptions(plot.type)
	const id = `chart-plot-${String(plot.index)}`

	if (!sheetEditableType(plot.type) || (combo && !COMBO_TYPES.has(plot.type)))
		return <p className="text-sm text-muted-foreground">{t("previewSheetChartTypeReadOnly", { type: t(typeKey(plot.type)) })}</p>

	return (
		<div className="flex flex-col gap-4">
			{combo ? (
				<p className="text-xs font-medium text-muted-foreground">{t("previewSheetChartPlot", { number: plot.index + 1 })}</p>
			) : null}
			<Choice
				id={`${id}-type`}
				label={t("previewSheetChartType")}
				value={plot.type}
				options={types}
				disabled={disabled}
				onChange={type => {
					void onEdit({ kind: "type", plot: plot.index, type })
				}}
			/>
			{groupings.length === 0 || plot.grouping === null ? null : (
				<Choice
					id={`${id}-grouping`}
					label={t("previewSheetChartGrouping")}
					value={plot.grouping}
					options={
						plot.grouping === "standard" && !groupings.some(option => option.value === "standard")
							? [...groupings, STANDARD_GROUPING]
							: groupings
					}
					disabled={disabled}
					onChange={grouping => {
						if (sheetEditableType(plot.type)) void onEdit({ kind: "type", plot: plot.index, type: plot.type, grouping })
					}}
				/>
			)}
		</div>
	)
}

function SeriesFields({
	series,
	plot,
	position,
	count,
	disabled,
	lookFixed,
	onEdit,
	onRemove
}: {
	series: ChartSeriesInfo
	plot: ChartPlotInfo
	position: number
	count: number
	disabled: boolean
	lookFixed: boolean
	onEdit: EditHandler
	onRemove: () => void
}) {
	const { t } = useTranslation("preview")
	// Its series read x and y values (a bubble chart's type is "other").
	const points = plot.type === "scatter" || plot.element === "bubbleChart"
	const id = `chart-series-${String(series.index)}`

	return (
		<div
			role="group"
			aria-labelledby={`${id}-title`}
			className="flex flex-col gap-3 rounded-xl border border-border p-3"
		>
			<div className="flex items-center justify-between gap-2">
				<span
					id={`${id}-title`}
					className="truncate text-sm font-medium"
				>
					{seriesLabel(series.name, series.index, number => t("previewSheetChartSeries", { number }))}
				</span>
				<div className="flex shrink-0 items-center">
					<TooltipIconButton
						label={t("previewSheetChartSeriesUp")}
						disabled={disabled || position === 0}
						onClick={() => {
							void onEdit({ kind: "series.move", series: series.index, id: series.idx, to: position - 1 })
						}}
					>
						<ArrowUpIcon />
					</TooltipIconButton>
					<TooltipIconButton
						label={t("previewSheetChartSeriesDown")}
						disabled={disabled || position === count - 1}
						onClick={() => {
							void onEdit({ kind: "series.move", series: series.index, id: series.idx, to: position + 1 })
						}}
					>
						<ArrowDownIcon />
					</TooltipIconButton>
					<TooltipIconButton
						label={t("previewSheetChartSeriesRemove")}
						disabled={disabled}
						onClick={onRemove}
					>
						<Trash2Icon />
					</TooltipIconButton>
				</div>
			</div>
			<TextField
				id={`${id}-name`}
				label={t("previewSheetChartSeriesName")}
				value={series.nameRef === null ? series.name : `=${series.nameRef}`}
				disabled={disabled}
				onCommit={text => {
					return onEdit({ kind: "series.set", series: series.index, id: series.idx, name: text === "" ? null : text })
				}}
			/>
			<TextField
				id={`${id}-values`}
				label={t(points ? "previewSheetChartSeriesY" : "previewSheetChartSeriesValues")}
				value={series.values ?? ""}
				mono
				disabled={disabled}
				onCommit={text => {
					return onEdit({ kind: "series.set", series: series.index, id: series.idx, values: text })
				}}
			/>
			<TextField
				id={`${id}-categories`}
				label={t(points ? "previewSheetChartSeriesX" : "previewSheetChartSeriesCategories")}
				value={series.categories ?? ""}
				hint={t("previewSheetChartRangeHint")}
				mono
				disabled={disabled}
				onCommit={text => {
					return onEdit({
						kind: "series.set",
						series: series.index,
						id: series.idx,
						categories: text.trim() === "" ? null : text
					})
				}}
			/>
			{lookFixed ? null : (
				<SeriesLook
					series={series}
					plot={plot}
					disabled={disabled}
					onEdit={onEdit}
				/>
			)}
		</div>
	)
}

// A series' colour: the standard colours, or Automatic (the chart style's).
function ColorField({
	id,
	color,
	disabled,
	onPick
}: {
	id: string
	color: ChartColor
	disabled: boolean
	onPick: (rgb: string | null) => void
}) {
	const { t } = useTranslation("preview")
	const [open, setOpen] = useState(false)
	const label = t("previewSheetChartSeriesColor")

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
								className="size-4 rounded-sm ring-1 ring-border"
								style={{ backgroundColor: color.kind === "rgb" ? `#${color.rgb}` : "transparent" }}
							/>
							{color.kind === "rgb"
								? `#${color.rgb}`
								: t(color.kind === "auto" ? "previewSheetChartAutomatic" : "previewSheetChartColorCustom")}
						</Button>
					}
				/>
				<PopoverContent
					data-preview-surface
					aria-label={label}
					className="w-auto gap-2 p-3"
				>
					<DocxColorGrid
						theme={[]}
						standard={STANDARD_SHEET_SWATCHES}
						chosen={
							color.kind === "auto"
								? "auto"
								: color.kind === "rgb"
									? STANDARD_SHEET_SWATCHES.find(swatch => swatch.rgb === color.rgb)?.key
									: undefined
						}
						none={{ label: t("previewSheetChartAutomatic"), key: "auto" }}
						onPick={swatch => {
							setOpen(false)
							onPick(swatch === null ? null : swatch.rgb)
						}}
					/>
				</PopoverContent>
			</Popover>
		</Field>
	)
}

// Error bars of cells' own amounts show as such; choosing another kind replaces them.
const CUSTOM_ERROR_BARS = { value: "cust", key: "previewSheetChartErrorBarsCustom" } as const

// A number field's edit: empty is automatic (null), text that is no number NaN (the session refuses it).
function numberEdit(text: string): number | null {
	const value = numberField(text)

	return value === undefined ? Number.NaN : value
}

// The series' look (Excel's Format Data Series): colour, line or border, markers, trendline and error bars.
function SeriesLook({
	series,
	plot,
	disabled,
	onEdit
}: {
	series: ChartSeriesInfo
	plot: ChartPlotInfo
	disabled: boolean
	onEdit: EditHandler
}) {
	const { t } = useTranslation("preview")
	const look = seriesLook(plot)
	const id = `chart-series-${String(series.index)}-look`
	const { format } = series
	const trendline = series.trendlines[0] ?? null
	const errorBars = valueErrorBars(series, plot)
	const formatEdit = (patch: ChartSeriesFormatPatch): ReturnType<EditHandler> => {
		return onEdit({ kind: "series.format", series: series.index, id: series.idx, format: patch })
	}

	if (!look.color && !look.line && !look.trendline && !look.errorBars) return null

	return (
		<Collapsible className="rounded-lg border border-border">
			<CollapsibleTrigger className="flex w-full items-center justify-between px-3 py-2 text-left text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/30 [&[data-panel-open]>svg]:rotate-180">
				{t("previewSheetChartSeriesFormat")}
				<ChevronDownIcon className="size-4 transition-transform" />
			</CollapsibleTrigger>
			<CollapsibleContent className="flex flex-col gap-3 px-3 pb-3">
				{look.color ? (
					<ColorField
						id={`${id}-color`}
						color={format.color}
						disabled={disabled}
						onPick={color => {
							void formatEdit({ color })
						}}
					/>
				) : null}
				{look.line ? (
					<div className="grid grid-cols-2 gap-3">
						<Choice
							id={`${id}-dash`}
							label={t(look.lined ? "previewSheetChartSeriesLine" : "previewSheetChartSeriesBorder")}
							value={format.dash ?? "auto"}
							options={DASH_OPTIONS}
							disabled={disabled}
							onChange={dash => {
								void formatEdit({ dash: dash === "auto" ? null : dash })
							}}
						/>
						<TextField
							id={`${id}-width`}
							label={t("previewSheetChartSeriesWidth")}
							value={numberText(format.width)}
							placeholder={t("previewSheetChartAuto")}
							disabled={disabled}
							onCommit={text => {
								return formatEdit({ width: numberEdit(text) })
							}}
						/>
					</div>
				) : null}
				{look.lined ? (
					<div className="grid grid-cols-2 gap-3">
						<Choice
							id={`${id}-marker`}
							label={t("previewSheetChartSeriesMarker")}
							value={format.marker ?? "auto"}
							options={MARKER_OPTIONS}
							disabled={disabled}
							onChange={marker => {
								void formatEdit({ marker: marker === "auto" ? null : marker })
							}}
						/>
						<TextField
							id={`${id}-marker-size`}
							label={t("previewSheetChartSeriesMarkerSize")}
							value={numberText(format.markerSize)}
							placeholder={t("previewSheetChartAuto")}
							disabled={disabled}
							onCommit={text => {
								return formatEdit({ markerSize: numberEdit(text) })
							}}
						/>
					</div>
				) : null}
				{look.trendline ? (
					<>
						<Choice
							id={`${id}-trendline`}
							label={t("previewSheetChartTrendline")}
							value={trendline?.type ?? "none"}
							options={TRENDLINE_OPTIONS}
							disabled={disabled}
							onChange={type => {
								void onEdit({
									kind: "series.trendline",
									series: series.index,
									id: series.idx,
									trendline: type === "none" ? null : { type }
								})
							}}
						/>
						{trendline !== null && (trendline.type === "poly" || trendline.type === "movingAvg") ? (
							<TextField
								id={`${id}-trendline-order`}
								label={t(
									trendline.type === "poly" ? "previewSheetChartTrendlineOrder" : "previewSheetChartTrendlinePeriod"
								)}
								value={numberText(trendline.type === "poly" ? trendline.order : trendline.period)}
								placeholder="2"
								disabled={disabled}
								onCommit={text => {
									const value = numberEdit(text) ?? 2

									return onEdit({
										kind: "series.trendline",
										series: series.index,
										id: series.idx,
										trendline:
											trendline.type === "poly"
												? { type: "poly", order: value }
												: { type: "movingAvg", period: value }
									})
								}}
							/>
						) : null}
						{trendline !== null && trendline.type !== "movingAvg" ? (
							<div className="grid grid-cols-2 gap-3">
								{(["forward", "backward"] as const).map(direction => (
									<TextField
										key={direction}
										id={`${id}-trendline-${direction}`}
										label={t(
											direction === "forward"
												? "previewSheetChartTrendlineForward"
												: "previewSheetChartTrendlineBackward"
										)}
										value={numberText(trendline[direction])}
										placeholder="0"
										disabled={disabled}
										onCommit={text => {
											return onEdit({
												kind: "series.trendline",
												series: series.index,
												id: series.idx,
												trendline: {
													type: trendline.type,
													...(trendline.order === null ? {} : { order: trendline.order }),
													...(direction === "forward"
														? { forward: numberEdit(text) }
														: { backward: numberEdit(text) })
												}
											})
										}}
									/>
								))}
							</div>
						) : null}
					</>
				) : null}
				{look.errorBars ? (
					<>
						<Choice
							id={`${id}-error-bars`}
							label={t("previewSheetChartErrorBars")}
							value={errorBars?.valueType ?? "none"}
							options={errorBars?.valueType === "cust" ? [...ERROR_BAR_OPTIONS, CUSTOM_ERROR_BARS] : ERROR_BAR_OPTIONS}
							disabled={disabled}
							onChange={valueType => {
								if (valueType === "cust") return

								void onEdit({
									kind: "series.errorBars",
									series: series.index,
									id: series.idx,
									errorBars:
										valueType === "none"
											? null
											: { type: errorBars?.type ?? "both", valueType, endCap: errorBars?.endCap ?? true }
								})
							}}
						/>
						{errorBars !== null && errorBars.valueType !== "cust" ? (
							<>
								<div className="grid grid-cols-2 gap-3">
									<Choice
										id={`${id}-error-direction`}
										label={t("previewSheetChartErrorBarsDirection")}
										value={errorBars.type}
										options={ERROR_DIRECTION_OPTIONS}
										disabled={disabled}
										onChange={type => {
											void onEdit({
												kind: "series.errorBars",
												series: series.index,
												id: series.idx,
												errorBars: {
													type,
													valueType: errorBars.valueType === "cust" ? "fixedVal" : errorBars.valueType,
													...(errorBars.value === null ? {} : { value: errorBars.value }),
													endCap: errorBars.endCap
												}
											})
										}}
									/>
									{errorBars.valueType === "stdErr" ? null : (
										<TextField
											id={`${id}-error-amount`}
											label={t("previewSheetChartErrorBarsAmount")}
											value={numberText(errorBars.value)}
											disabled={disabled}
											onCommit={text => {
												const value = numberEdit(text)

												return onEdit({
													kind: "series.errorBars",
													series: series.index,
													id: series.idx,
													errorBars: {
														type: errorBars.type,
														valueType: errorBars.valueType === "cust" ? "fixedVal" : errorBars.valueType,
														...(value === null ? {} : { value }),
														endCap: errorBars.endCap
													}
												})
											}}
										/>
									)}
								</div>
								<Toggle
									id={`${id}-error-cap`}
									label={t("previewSheetChartErrorBarsCap")}
									checked={errorBars.endCap}
									disabled={disabled}
									onChange={endCap => {
										void onEdit({
											kind: "series.errorBars",
											series: series.index,
											id: series.idx,
											errorBars: {
												type: errorBars.type,
												valueType: errorBars.valueType === "cust" ? "fixedVal" : errorBars.valueType,
												...(errorBars.value === null ? {} : { value: errorBars.value }),
												endCap
											}
										})
									}}
								/>
							</>
						) : null}
					</>
				) : null}
			</CollapsibleContent>
		</Collapsible>
	)
}

function AxisFields({
	axis,
	axes,
	disabled,
	onEdit
}: {
	axis: ChartAxisInfo
	axes: readonly ChartAxisInfo[]
	disabled: boolean
	onEdit: EditHandler
}) {
	const { t } = useTranslation("preview")
	const id = `chart-axis-${String(axis.id)}`
	const scaled = axis.kind === "val" || axis.kind === "date"
	const patch = (value: ChartAxisPatch): ReturnType<EditHandler> => {
		return onEdit({ kind: "axis", axis: axis.id, patch: value })
	}
	const bound = (key: "min" | "max" | "major") => (text: string) => {
		const value = numberField(text)

		// Text that is no number is refused by the session, as Excel's own field refuses it.
		return patch({ [key]: value === undefined ? Number.NaN : value })
	}

	return (
		<fieldset className="flex flex-col gap-3">
			<legend className="mb-1 text-xs font-medium text-muted-foreground">{t(axisKey(axis, axes))}</legend>
			<Toggle
				id={`${id}-show`}
				label={t("previewSheetChartAxisShow")}
				checked={axis.visible}
				disabled={disabled}
				onChange={visible => {
					void patch({ visible })
				}}
			/>
			<TextField
				id={`${id}-title`}
				label={t("previewSheetChartAxisTitle")}
				value={axis.title ?? ""}
				multiline
				disabled={disabled}
				onCommit={text => {
					return patch({ title: text === "" ? null : text })
				}}
			/>
			{scaled ? (
				<div className="grid grid-cols-2 gap-3">
					<TextField
						id={`${id}-min`}
						label={t("previewSheetChartAxisMin")}
						value={numberText(axis.min)}
						placeholder={t("previewSheetChartAuto")}
						disabled={disabled}
						onCommit={bound("min")}
					/>
					<TextField
						id={`${id}-max`}
						label={t("previewSheetChartAxisMax")}
						value={numberText(axis.max)}
						placeholder={t("previewSheetChartAuto")}
						disabled={disabled}
						onCommit={bound("max")}
					/>
					<TextField
						id={`${id}-major`}
						label={t("previewSheetChartAxisMajor")}
						value={numberText(axis.major)}
						placeholder={t("previewSheetChartAuto")}
						disabled={disabled}
						onCommit={bound("major")}
					/>
				</div>
			) : null}
			<TextField
				id={`${id}-format`}
				label={t("previewSheetChartAxisFormat")}
				value={axis.format ?? ""}
				placeholder={t("previewSheetChartLinked")}
				mono
				disabled={disabled}
				onCommit={text => {
					return patch({ format: text === "" ? null : text })
				}}
			/>
			<Toggle
				id={`${id}-grid`}
				label={t("previewSheetChartGridlines")}
				checked={axis.majorGridlines}
				disabled={disabled}
				onChange={gridlines => {
					void patch({ gridlines })
				}}
			/>
		</fieldset>
	)
}

const NO_LABELS: ChartLabels = { value: false, category: false, series: false, percent: false, position: null }

function LabelFields({ plots, disabled, onEdit }: { plots: readonly ChartPlotInfo[]; disabled: boolean; onEdit: EditHandler }) {
	const { t } = useTranslation("preview")
	const first = plots.flatMap(plot => plot.series.map(series => series.labels ?? plot.labels)).find(labels => labels !== null) ?? null
	const labels = first ?? NO_LABELS
	const pie = plots.some(plot => plot.type === "pie" || plot.type === "doughnut")
	const positions = labelPositionOptions(plots)
	const set = (next: ChartLabels): void => {
		const shown = next.value || next.category || next.series || next.percent

		void onEdit({ kind: "labels", plot: null, labels: shown ? next : null })
	}
	const flags: readonly { readonly key: "value" | "category" | "series" | "percent"; readonly label: PreviewKey }[] = [
		{ key: "value", label: "previewSheetChartLabelValue" },
		{ key: "category", label: "previewSheetChartLabelCategory" },
		{ key: "series", label: "previewSheetChartLabelSeries" },
		...(pie ? [{ key: "percent" as const, label: "previewSheetChartLabelPercent" as const }] : [])
	]

	return (
		<fieldset className="flex flex-col gap-3">
			<legend className="mb-1 text-xs font-medium text-muted-foreground">{t("previewSheetChartLabels")}</legend>
			{flags.map(flag => (
				<Toggle
					key={flag.key}
					id={`chart-labels-${flag.key}`}
					label={t(flag.label)}
					checked={labels[flag.key]}
					disabled={disabled}
					onChange={checked => {
						set({ ...labels, [flag.key]: checked })
					}}
				/>
			))}
			{positions.length > 1 && first !== null ? (
				<Choice
					id="chart-labels-position"
					label={t("previewSheetChartLabelPosition")}
					value={
						labels.position !== null && positions.some(option => option.value === labels.position) ? labels.position : "default"
					}
					options={positions}
					disabled={disabled}
					onChange={position => {
						set({ ...labels, position: position === "default" ? null : position })
					}}
				/>
			) : null}
		</fieldset>
	)
}

export function ChartPanel(props: ChartPanelProps) {
	const { t } = useTranslation("preview")
	const { state, onEdit } = props
	const heading = useRef<HTMLHeadingElement>(null)
	// The control that last had focus: when an edit takes it away (a removed series' buttons), focus goes to the
	// heading rather than out of the panel.
	const lastFocused = useRef<HTMLElement | null>(null)
	// Series removed since the chart was last read: a second click on one, even in the same task, sends nothing. By
	// place, as series of one chart may share an id; the ones after a removed series have moved up by then.
	const removed = useRef<{ state: ChartPanelState; readonly indexes: Set<number> } | null>(null)

	useEffect(() => {
		heading.current?.focus()
	}, [])

	useEffect(() => {
		const last = lastFocused.current

		if (last !== null && !last.isConnected && (document.activeElement === null || document.activeElement === document.body)) {
			lastFocused.current = null
			heading.current?.focus()
		}
	})

	const body = (() => {
		if (state.status === "loading") return <p className="p-4 text-sm text-muted-foreground">{t("previewSheetChartLoading")}</p>
		if (state.status === "gone") return <p className="p-4 text-sm text-muted-foreground">{t("previewSheetChartGone")}</p>

		const { info } = state
		const disabled = !props.canEdit || state.readOnly
		const combo = info.plots.length > 1
		// Keyed by id, so a removed series' fields go with it rather than showing the next one's.
		const ids = new Set<number>()
		const series = info.plots.flatMap(plot =>
			plot.series.map((entry, position) => {
				const key = ids.has(entry.idx) ? `${String(entry.idx)}@${String(entry.index)}` : String(entry.idx)

				ids.add(entry.idx)

				return { key, entry, plot, position, count: plot.series.length }
			})
		)
		const addTo = info.plots.findIndex(plot => sheetEditableType(plot.type))
		const values = selectionReference(props.selection)

		return (
			<>
				{state.readOnly ? <p className="m-4 rounded-xl bg-muted p-3 text-sm">{t("previewSheetChartReadOnly")}</p> : null}
				<Section title={t("previewSheetChartSectionType")}>
					{info.plots.map(plot => (
						<PlotFields
							key={plot.index}
							plot={plot}
							combo={combo}
							disabled={disabled}
							onEdit={onEdit}
						/>
					))}
					{combo ? <p className="text-xs text-muted-foreground">{t("previewSheetChartComboHint")}</p> : null}
					{state.lookFixed === true ? null : (
						<div className="flex flex-col gap-1">
							<Choice
								id="chart-colors"
								label={t("previewSheetChartColors")}
								value={styleColumn(info.style)}
								options={COLOR_SCHEMES}
								disabled={disabled}
								onChange={column => {
									void onEdit({ kind: "style", style: styleWithColumn(info.style, column) })
								}}
							/>
							<p className="text-xs text-muted-foreground">{t("previewSheetChartColorsHint")}</p>
						</div>
					)}
				</Section>
				<Section title={t("previewSheetChartSectionData")}>
					{series.map(({ key, entry, plot, position, count }) => (
						<SeriesFields
							key={key}
							series={entry}
							plot={plot}
							position={position}
							count={count}
							disabled={disabled}
							lookFixed={state.lookFixed === true}
							onEdit={onEdit}
							onRemove={() => {
								if (removed.current?.state !== state) removed.current = { state, indexes: new Set() }
								if (removed.current.indexes.has(entry.index)) return

								const { indexes } = removed.current
								const before = [...indexes].filter(index => index < entry.index).length

								indexes.add(entry.index)
								void Promise.resolve(onEdit({ kind: "series.remove", series: entry.index - before, id: entry.idx })).then(
									ok => {
										// Refused: the series is still there.
										if (ok === false) indexes.delete(entry.index)
									}
								)
							}}
						/>
					))}
					<Button
						variant="outline"
						disabled={disabled || addTo < 0 || values === null}
						onClick={() => {
							if (values !== null) void onEdit({ kind: "series.add", plot: addTo, name: null, categories: null, values })
						}}
					>
						<PlusIcon data-icon="inline-start" />
						{t("previewSheetChartSeriesAdd")}
					</Button>
				</Section>
				{info.axes.length === 0 ? null : (
					<Section title={t("previewSheetChartSectionAxes")}>
						{info.axes.map(axis => (
							<AxisFields
								key={axis.id}
								axis={axis}
								axes={info.axes}
								disabled={disabled}
								onEdit={onEdit}
							/>
						))}
					</Section>
				)}
				<Section title={t("previewSheetChartSectionTitles")}>
					<Toggle
						id="chart-title-show"
						label={t("previewSheetChartTitleShow")}
						checked={info.title !== null}
						disabled={disabled}
						onChange={show => {
							void onEdit({ kind: "title", text: show ? "" : null })
						}}
					/>
					{info.title === null ? null : (
						<TextField
							id="chart-title"
							label={t("previewSheetChartTitle")}
							value={info.title}
							placeholder={t("previewSheetChartTitleAuto")}
							multiline
							disabled={disabled}
							onCommit={text => {
								return onEdit({ kind: "title", text })
							}}
						/>
					)}
					<Choice
						id="chart-legend"
						label={t("previewSheetChartLegend")}
						value={info.legend ?? "none"}
						options={LEGEND_OPTIONS}
						disabled={disabled}
						onChange={position => {
							void onEdit({ kind: "legend", position: position === "none" ? null : position })
						}}
					/>
					<LabelFields
						plots={info.plots}
						disabled={disabled}
						onEdit={onEdit}
					/>
				</Section>
			</>
		)
	})()

	return (
		<aside
			aria-label={t("previewSheetChartPanel")}
			data-preview-surface
			className="flex h-full min-h-0 w-full flex-col bg-background"
			onFocus={event => {
				lastFocused.current = event.target
			}}
			// Escape inside the panel closes it (a field reverting its draft takes Escape first). F6 is the view's, which
			// cycles its panes.
			onKeyDown={event => {
				if (event.key === "Escape" && !event.defaultPrevented) {
					event.preventDefault()
					props.onClose()
				}
			}}
		>
			<header className="flex items-center justify-between border-b border-border px-4 py-2">
				<h2
					ref={heading}
					tabIndex={-1}
					className="text-sm font-semibold outline-none"
				>
					{t("previewSheetChartPanel")}
				</h2>
				<TooltipIconButton
					label={t("previewSheetChartPanelClose")}
					onClick={props.onClose}
				>
					<XIcon />
				</TooltipIconButton>
			</header>
			<div className="min-h-0 flex-1 scrollbar-gutter-stable overflow-y-auto">{body}</div>
		</aside>
	)
}
