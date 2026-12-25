import type { ReactNode, SubmitEvent } from "react"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import {
	AlignCenterIcon,
	ArrowDownUpIcon,
	ArrowLeftRightIcon,
	BaselineIcon,
	BrushIcon,
	FileTextIcon,
	LineSquiggleIcon,
	PenLineIcon,
	Rows3Icon,
	SigmaIcon,
	TableRowsSplitIcon,
	ListChecksIcon,
	SlidersHorizontalIcon,
	SquareIcon,
	TextIcon,
	AlignVerticalJustifyCenterIcon,
	BetweenHorizontalEndIcon,
	BetweenHorizontalStartIcon,
	BetweenVerticalEndIcon,
	BetweenVerticalStartIcon,
	Columns3Icon,
	HeadingIcon,
	PaintBucketIcon,
	PaletteIcon,
	TableCellsMergeIcon,
	TableCellsSplitIcon,
	Trash2Icon
} from "lucide-react"
import {
	DEFAULT_CELL_BORDER,
	DOCX_TABLE_STYLE_OPTIONS,
	type DocxBorderStyle,
	type DocxCellBorder,
	type DocxCellTextDirection,
	type DocxCellVAlign,
	type DocxEditorCommand,
	type DocxEditorCommandType,
	type DocxRowHeightRule,
	type DocxTableAlign,
	type DocxTableAutoFit,
	type DocxTableBorderPreset,
	type DocxTableContext,
	type DocxTableStyleOption
} from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import {
	STANDARD_SWATCHES,
	lengthUnit,
	useInputForm,
	type DocxInputChannelProps,
	type DocxSwatch,
	type DocxToolbarSlotProps
} from "@/features/preview/components/docxEditor.logic"
import { DocxColorButton, DocxColorGrid } from "@/features/preview/components/docxFormatControls"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { DocxChoiceField, DocxRowsColumnsDialog } from "@/features/preview/components/docxFields"
import { FORMULA_DETAIL } from "@/features/preview/components/docxTableDialogs"
import {
	TABLE_MARGIN_SIDES,
	tablePropertiesCommands,
	tablePropertiesForm,
	type DocxTablePropertiesForm
} from "@/features/preview/components/docxTableProperties.logic"
import { DocxCommandMenu } from "@/features/preview/components/docxRibbonControls"
import type { DocxMenuEntry } from "@/features/preview/components/docxRibbon.logic"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem
} from "@/components/ui/dropdown-menu"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import type { PreviewKey } from "@/lib/i18n"

// The Word ribbon's contextual Table tab controls (docxRibbonGroups.tsx places them), shown while the caret is in a
// table: rows and columns, merging and splitting cells (a rows × columns dialog) and the table, distributing columns
// and rows, the header row, shading (the shared colour picker), borders with their style, width and colour, the
// table's style and its style options, the table's and the cells' alignment and text direction, AutoFit, the Table
// Properties dialog (row height and breaking, the table's and the cells' margins), and sorting, formulas and
// converting to text (docxTableDialogs.tsx). Column widths are dragged on the pages (docxTableBorderDrag.tsx).

export interface DocxTableTabProps extends DocxToolbarSlotProps {
	// The theme part of the shading picker.
	theme: readonly (readonly DocxSwatch[])[]
	// The pen and the Border Painter, kept by the editor (a pen of the tab's own without it, and no painter).
	borders?: DocxTableBorderTools | undefined
	// Whether the document's format holds what a command makes; what it does not is off (undefined: everything).
	commandHeld?: ((command: DocxEditorCommand) => boolean) | undefined
}

// The pen the Borders menu and the Border Painter draw with (Word's Line Style, Line Weight and Pen Color), and the
// Border Painter: on, a press on the pages draws the pen on the cell edge nearest it (absent where the view cannot
// point at cell edges).
export interface DocxTableBorderTools {
	pen: DocxCellBorder
	onPen: (pen: DocxCellBorder) => void
	painter?: { on: boolean; onChange: (on: boolean) => void } | undefined
}

const ALIGNS: readonly { value: DocxTableAlign; label: PreviewKey }[] = [
	{ value: "start", label: "previewDocxTableAlignStart" },
	{ value: "center", label: "previewDocxTableAlignCenter" },
	{ value: "end", label: "previewDocxTableAlignEnd" }
]

const V_ALIGNS: readonly { value: DocxCellVAlign; label: PreviewKey }[] = [
	{ value: "top", label: "previewDocxTableCellTop" },
	{ value: "center", label: "previewDocxTableCellCenter" },
	{ value: "bottom", label: "previewDocxTableCellBottom" }
]

const BORDER_PRESETS: readonly { value: DocxTableBorderPreset; label: PreviewKey }[] = [
	{ value: "all", label: "previewDocxTableBordersAll" },
	{ value: "outside", label: "previewDocxTableBordersOutside" },
	{ value: "inside", label: "previewDocxTableBordersInside" },
	{ value: "none", label: "previewDocxTableBordersNone" },
	{ value: "top", label: "previewDocxTableBordersTop" },
	{ value: "bottom", label: "previewDocxTableBordersBottom" },
	{ value: "left", label: "previewDocxTableBordersLeft" },
	{ value: "right", label: "previewDocxTableBordersRight" },
	{ value: "insideH", label: "previewDocxTableBordersInsideH" },
	{ value: "insideV", label: "previewDocxTableBordersInsideV" }
]

const AUTO_FITS: readonly { value: DocxTableAutoFit; label: PreviewKey }[] = [
	{ value: "contents", label: "previewDocxTableAutoFitContents" },
	{ value: "window", label: "previewDocxTableAutoFitWindow" },
	{ value: "fixed", label: "previewDocxTableAutoFitFixed" }
]

const TEXT_DIRECTIONS: readonly { value: DocxCellTextDirection; label: PreviewKey }[] = [
	{ value: "lrTb", label: "previewDocxTableTextHorizontal" },
	{ value: "tbRl", label: "previewDocxTableTextDown" },
	{ value: "btLr", label: "previewDocxTableTextUp" }
]

const STYLE_OPTION_LABELS: Readonly<Record<DocxTableStyleOption, PreviewKey>> = {
	headerRow: "previewDocxTableOptionHeaderRow",
	totalRow: "previewDocxTableOptionTotalRow",
	bandedRows: "previewDocxTableOptionBandedRows",
	firstColumn: "previewDocxTableOptionFirstColumn",
	lastColumn: "previewDocxTableOptionLastColumn",
	bandedColumns: "previewDocxTableOptionBandedColumns"
}

// The border styles the pen offers (Word's Line Style list, its common ones).
const PEN_STYLES: readonly { value: DocxBorderStyle; label: PreviewKey }[] = [
	{ value: "single", label: "previewDocxTableBorderSingle" },
	{ value: "thick", label: "previewDocxTableBorderThick" },
	{ value: "double", label: "previewDocxTableBorderDouble" },
	{ value: "dotted", label: "previewDocxTableBorderDotted" },
	{ value: "dashed", label: "previewDocxTableBorderDashed" },
	{ value: "dotDash", label: "previewDocxTableBorderDotDash" },
	{ value: "triple", label: "previewDocxTableBorderTriple" },
	{ value: "wave", label: "previewDocxTableBorderWave" }
]

// Pen widths in eighths of a point (Word's Line Weight list: ¼ to 6 pt).
const PEN_SIZES: readonly number[] = [2, 4, 6, 8, 12, 18, 24, 36, 48]

const HEIGHT_RULES: readonly { value: DocxRowHeightRule; label: PreviewKey }[] = [
	{ value: "auto", label: "previewDocxTableRowHeightAuto" },
	{ value: "atLeast", label: "previewDocxTableRowHeightAtLeast" },
	{ value: "exact", label: "previewDocxTableRowHeightExact" }
]

const MARGIN_LABELS = {
	top: "previewDocxTableMarginTop",
	bottom: "previewDocxTableMarginBottom",
	left: "previewDocxTableMarginLeft",
	right: "previewDocxTableMarginRight"
} as const satisfies Readonly<Record<(typeof TABLE_MARGIN_SIDES)[number], string>>

function labelOf(props: DocxToolbarSlotProps, type: DocxEditorCommandType): PreviewKey | undefined {
	return props.commands.find(command => command.info.type === type)?.label
}

function off(props: DocxToolbarSlotProps, type: DocxEditorCommandType): boolean {
	return props.snapshot === undefined || props.readOnly || !props.snapshot.enabled[type]
}

function TableButton({
	type,
	icon,
	pressed,
	...props
}: DocxToolbarSlotProps & { type: DocxEditorCommandType; icon: ReactNode; pressed?: boolean | undefined }) {
	const { t } = useTranslation("preview")
	const label = labelOf(props, type)

	return label === undefined ? null : (
		<RibbonButton
			label={t(label)}
			icon={icon}
			pressed={pressed}
			disabled={off(props, type)}
			onClick={() => {
				if (type === "table.cell.split" || type === "table.sort" || type === "table.toText") {
					props.requestInput(type)
				} else {
					props.execute({ type } as DocxEditorCommand)
				}
			}}
		/>
	)
}

// A choice of one (the table's alignment, the cells' alignment, the table's style).
function ChoiceMenu<T extends string>({
	label,
	icon,
	value,
	disabled,
	options,
	onChoose
}: {
	label: string
	icon: ReactNode
	value: string
	disabled: boolean
	options: readonly { value: T; label: string; disabled?: boolean }[]
	onChoose: (value: T) => void
}) {
	const focus = useCommandMenuFocus()

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={label}
				icon={icon}
				disabled={disabled}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
				className="max-h-80 overflow-y-auto"
			>
				<DropdownMenuRadioGroup
					value={value}
					onValueChange={(next: T) => {
						onChoose(next)
						focus.ran()
					}}
				>
					{options.map(option => (
						<DropdownMenuRadioItem
							key={option.value}
							value={option.value}
							disabled={option.disabled === true}
							closeOnClick
						>
							{option.label}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

function DeleteMenu(props: DocxToolbarSlotProps) {
	const { t } = useTranslation("preview")
	const entries: DocxMenuEntry[] = (["table.row.delete", "table.column.delete", "table.delete"] as const).flatMap(type => {
		const label = labelOf(props, type)

		return label === undefined ? [] : [{ label: t(label), disabled: off(props, type), command: { type } }]
	})

	return entries.length === 0 ? null : (
		<DocxCommandMenu
			label={t("previewDocxRibbonTableDelete")}
			icon={<Trash2Icon />}
			entries={entries}
			execute={props.execute}
			requestInput={props.requestInput}
		/>
	)
}

function ShadingButton(props: DocxTableTabProps) {
	const { t } = useTranslation("preview")
	const table = props.snapshot?.context.table ?? null
	const label = labelOf(props, "table.cell.shading")

	if (table === null || label === undefined) {
		return null
	}

	const { shading } = table
	const rgb =
		shading === null || shading === "mixed"
			? undefined
			: shading.startsWith("theme:")
				? props.theme.flat().find(swatch => swatch.key === shading)?.rgb
				: shading

	return (
		<DocxColorButton
			label={t(label)}
			icon={<PaintBucketIcon />}
			rgb={rgb}
			disabled={off(props, "table.cell.shading")}
		>
			{close => (
				<DocxColorGrid
					theme={props.theme}
					standard={STANDARD_SWATCHES}
					chosen={shading === "mixed" ? undefined : (shading ?? "none")}
					none={{ label: t("previewOfficeColorNone"), key: "none" }}
					onPick={swatch => {
						const color = swatch?.color

						close()
						// A theme colour keeps its reference (Word writes w:themeFill with the fill).
						props.execute(
							swatch === null
								? { type: "table.cell.shading", fill: null }
								: {
										type: "table.cell.shading",
										fill: swatch.rgb,
										...(color?.kind === "theme"
											? {
													theme: color.theme,
													...(color.tint === undefined ? {} : { tint: color.tint }),
													...(color.shade === undefined ? {} : { shade: color.shade })
												}
											: {})
									}
						)
					}}
				/>
			)}
		</DocxColorButton>
	)
}

// Rows and columns: insert above, below, left and right; Delete ▾.
export function TableRowsColumns(props: DocxToolbarSlotProps) {
	return (
		<>
			<TableButton
				{...props}
				type="table.row.insertAbove"
				icon={<BetweenHorizontalStartIcon />}
			/>
			<TableButton
				{...props}
				type="table.row.insertBelow"
				icon={<BetweenHorizontalEndIcon />}
			/>
			<TableButton
				{...props}
				type="table.column.insertLeft"
				icon={<BetweenVerticalStartIcon />}
			/>
			<TableButton
				{...props}
				type="table.column.insertRight"
				icon={<BetweenVerticalEndIcon />}
			/>
			<DeleteMenu {...props} />
		</>
	)
}

// Merge: merge cells, split cells, distribute columns.
export function TableMerge(props: DocxToolbarSlotProps) {
	return (
		<>
			<TableButton
				{...props}
				type="table.cells.merge"
				icon={<TableCellsMergeIcon />}
			/>
			<TableButton
				{...props}
				type="table.cell.split"
				icon={<TableCellsSplitIcon />}
			/>
			<TableButton
				{...props}
				type="table.split"
				icon={<TableRowsSplitIcon />}
			/>
			<TableButton
				{...props}
				type="table.distributeColumns"
				icon={<Columns3Icon />}
			/>
			<TableButton
				{...props}
				type="table.distributeRows"
				icon={<Rows3Icon />}
			/>
		</>
	)
}

// Data: sort, a formula field, the table as text.
export function TableData(props: DocxToolbarSlotProps) {
	const { t } = useTranslation("preview")

	return (
		<>
			<TableButton
				{...props}
				type="table.sort"
				icon={<ArrowDownUpIcon />}
			/>
			{/* A formula field (insert.field, a command of the Insert tab's fields). */}
			<RibbonButton
				label={t("previewDocxTableFormula")}
				icon={<SigmaIcon />}
				disabled={off(props, "insert.field")}
				onClick={() => {
					props.requestInput("insert.field", FORMULA_DETAIL)
				}}
			/>
			<TableButton
				{...props}
				type="table.toText"
				icon={<FileTextIcon />}
			/>
		</>
	)
}

// Design: the header row, shading, the table's style.
export function TableDesign(props: DocxTableTabProps) {
	const { t } = useTranslation("preview")
	const table = props.snapshot?.context.table ?? null
	const style = labelOf(props, "table.style")
	const [ownPen, setOwnPen] = useState<DocxCellBorder>(DEFAULT_CELL_BORDER)
	const pen = props.borders?.pen ?? ownPen
	const setPen = (next: DocxCellBorder): void => {
		if (props.borders === undefined) {
			setOwnPen(next)
		} else {
			props.borders.onPen(next)
		}
	}
	const painter = props.borders?.painter
	const painterLabel = labelOf(props, "table.cell.border")

	return table === null ? null : (
		<>
			<TableButton
				{...props}
				type="table.row.header"
				icon={<HeadingIcon />}
				pressed={table.headerRow}
			/>
			<ShadingButton {...props} />
			<BordersMenu
				{...props}
				pen={pen}
			/>
			{painter === undefined || painterLabel === undefined ? null : (
				<RibbonButton
					label={t(painterLabel)}
					icon={<BrushIcon />}
					pressed={painter.on}
					disabled={!painter.on && off(props, "table.cell.border")}
					onClick={() => {
						painter.onChange(!painter.on)
					}}
				/>
			)}
			<PenControls
				{...props}
				pen={pen}
				onPen={setPen}
			/>
			<StyleOptionsMenu
				{...props}
				table={table}
			/>
			{style === undefined || table.styles.length === 0 ? null : (
				<ChoiceMenu
					label={t(style)}
					icon={<PaletteIcon />}
					value={table.styleId ?? ""}
					disabled={off(props, "table.style")}
					options={table.styles.map(entry => ({ value: entry.id, label: entry.name }))}
					onChoose={styleId => {
						props.execute({ type: "table.style", styleId })
					}}
				/>
			)}
		</>
	)
}

// Borders ▾: Word's presets on the selected cells, drawn with the pen; a preset whose edges show the pen already
// takes them away.
function BordersMenu(props: DocxToolbarSlotProps & { pen: DocxCellBorder }) {
	const { t } = useTranslation("preview")
	const label = labelOf(props, "table.borders")

	return label === undefined ? null : (
		<DocxCommandMenu
			label={t(label)}
			icon={<SquareIcon />}
			disabled={off(props, "table.borders")}
			entries={BORDER_PRESETS.map(preset => ({
				label: t(preset.label),
				command: { type: "table.borders", preset: preset.value, border: props.pen }
			}))}
			execute={props.execute}
			requestInput={props.requestInput}
		/>
	)
}

// The pen: its line style, width and colour (for the Borders menu and the Border Painter; nothing changes until a
// preset is chosen or an edge painted).
function PenControls(props: DocxTableTabProps & { pen: DocxCellBorder; onPen: (pen: DocxCellBorder) => void }) {
	const { t } = useTranslation("preview")
	const { pen, onPen } = props
	const disabled = off(props, "table.borders")

	if (labelOf(props, "table.borders") === undefined) {
		return null
	}

	return (
		<>
			<ChoiceMenu
				label={t("previewDocxTableBorderStyle")}
				icon={<LineSquiggleIcon />}
				value={pen.style}
				disabled={disabled}
				options={PEN_STYLES.map(option => ({
					value: option.value,
					label: t(option.label),
					disabled:
						props.commandHeld?.({ type: "table.borders", preset: "all", border: { ...pen, style: option.value } }) === false
				}))}
				onChoose={style => {
					onPen({ ...pen, style })
				}}
			/>
			<ChoiceMenu
				label={t("previewDocxTableBorderWidth")}
				icon={<PenLineIcon />}
				value={String(pen.size)}
				disabled={disabled}
				options={PEN_SIZES.map(size => ({ value: String(size), label: t("previewDocxTableBorderPoints", { points: size / 8 }) }))}
				onChoose={size => {
					onPen({ ...pen, size: Number(size) })
				}}
			/>
			<DocxColorButton
				label={t("previewDocxTableBorderColor")}
				icon={<BaselineIcon />}
				rgb={pen.color === "auto" ? undefined : pen.color}
				disabled={disabled}
			>
				{close => (
					<DocxColorGrid
						theme={props.theme}
						standard={STANDARD_SWATCHES}
						chosen={pen.color === "auto" ? "auto" : pen.color}
						none={{ label: t("previewDocxTableBorderColorAuto"), key: "auto" }}
						onPick={swatch => {
							close()
							onPen({ ...pen, color: swatch === null ? "auto" : swatch.rgb.toUpperCase() })
						}}
					/>
				)}
			</DocxColorButton>
		</>
	)
}

// Style options ▾: which parts of the table style apply (Word's Table Style Options).
function StyleOptionsMenu(props: DocxToolbarSlotProps & { table: DocxTableContext }) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const label = labelOf(props, "table.styleOption")

	return label === undefined ? null : (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={t(label)}
				icon={<ListChecksIcon />}
				disabled={off(props, "table.styleOption")}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				{DOCX_TABLE_STYLE_OPTIONS.map(option => (
					<DropdownMenuCheckboxItem
						key={option}
						checked={props.table.styleOptions[option]}
						closeOnClick
						onClick={() => {
							props.execute({ type: "table.styleOption", option, on: !props.table.styleOptions[option] })
							focus.ran()
						}}
					>
						{t(STYLE_OPTION_LABELS[option])}
					</DropdownMenuCheckboxItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// Cell size: AutoFit ▾ and the Table Properties dialog.
export function TableCellSize(props: DocxTableTabProps) {
	const { t } = useTranslation("preview")
	const table = props.snapshot?.context.table ?? null
	const autoFit = labelOf(props, "table.autoFit")
	const properties = labelOf(props, "table.row.height")

	return table === null ? null : (
		<>
			{autoFit === undefined ? null : (
				<ChoiceMenu
					label={t(autoFit)}
					icon={<ArrowLeftRightIcon />}
					value={table.autoFit ?? ""}
					disabled={off(props, "table.autoFit")}
					options={AUTO_FITS.map(option => ({
						value: option.value,
						label: t(option.label),
						disabled: props.commandHeld?.({ type: "table.autoFit", mode: option.value }) === false
					}))}
					onChoose={mode => {
						props.execute({ type: "table.autoFit", mode })
					}}
				/>
			)}
			{properties === undefined ? null : (
				<RibbonButton
					label={t(properties)}
					icon={<SlidersHorizontalIcon />}
					disabled={off(props, "table.row.height")}
					onClick={() => {
						props.requestInput("table.row.height")
					}}
				/>
			)}
		</>
	)
}

// Alignment: the table's, the selected cells'.
export function TableAlignment(props: DocxTableTabProps) {
	const { t } = useTranslation("preview")
	const table = props.snapshot?.context.table ?? null
	const align = labelOf(props, "table.align")
	const cellAlign = labelOf(props, "table.cell.vAlign")
	const direction = labelOf(props, "table.cell.textDirection")

	return table === null ? null : (
		<>
			{align === undefined ? null : (
				<ChoiceMenu
					label={t(align)}
					icon={<AlignCenterIcon />}
					value={table.align ?? ""}
					disabled={off(props, "table.align")}
					options={ALIGNS.map(option => ({ value: option.value, label: t(option.label) }))}
					onChoose={value => {
						props.execute({ type: "table.align", align: value })
					}}
				/>
			)}
			{cellAlign === undefined ? null : (
				<ChoiceMenu
					label={t(cellAlign)}
					icon={<AlignVerticalJustifyCenterIcon />}
					value={table.vAlign === "mixed" ? "" : (table.vAlign ?? "top")}
					disabled={off(props, "table.cell.vAlign")}
					options={V_ALIGNS.map(option => ({ value: option.value, label: t(option.label) }))}
					onChoose={value => {
						props.execute({ type: "table.cell.vAlign", align: value })
					}}
				/>
			)}
			{direction === undefined ? null : (
				<ChoiceMenu
					label={t(direction)}
					icon={<TextIcon />}
					value={table.textDirection === "mixed" ? "" : table.textDirection}
					disabled={off(props, "table.cell.textDirection")}
					options={TEXT_DIRECTIONS.map(option => ({
						value: option.value,
						label: t(option.label),
						disabled: props.commandHeld?.({ type: "table.cell.textDirection", direction: option.value }) === false
					}))}
					onChoose={value => {
						props.execute({ type: "table.cell.textDirection", direction: value })
					}}
				/>
			)}
		</>
	)
}

export interface DocxTableSplitDialogProps extends DocxInputChannelProps {
	editor: PagedEditor
	// The host's read-only state: nothing is split meanwhile.
	readOnly: boolean
}

// Split cells: the selected cell into rows × columns (table.cell.split's input, from the Table group or the
// context menu).
export function DocxTableSplitDialog({ editor, readOnly, inputRequest, onInputDone }: DocxTableSplitDialogProps) {
	const { t } = useTranslation("preview")

	if (inputRequest?.type !== "table.cell.split") {
		return null
	}

	const nonce = inputRequest.nonce

	return (
		<DocxRowsColumnsDialog
			key={nonce}
			title={t("previewDocxTableSplitTitle")}
			description={t("previewDocxTableSplitBody")}
			submitLabel={t("previewDocxTableSplitAction")}
			initial={{ rows: 1, cols: 2 }}
			accepts={size => size.rows * size.cols > 1}
			// Run here, so a split the table refuses keeps the dialog open and says so.
			onSubmit={size => !readOnly && editor.execute({ type: "table.cell.split", ...size }) === true}
			refusal={t("previewDocxTableSplitRefused")}
			onClose={() => {
				onInputDone(nonce)
			}}
		/>
	)
}

// A set of margin fields under its heading, which names it: both sets' fields have the same labels.
function MarginGroup({ id, heading, children }: { id: string; heading: string; children: ReactNode }) {
	return (
		<div
			role="group"
			aria-labelledby={id}
			className="col-span-2 grid grid-cols-2 gap-4"
		>
			<p
				id={id}
				className="col-span-2 text-sm leading-snug font-medium"
			>
				{heading}
			</p>
			{children}
		</div>
	)
}

export interface DocxTablePropertiesDialogProps extends DocxInputChannelProps {
	table: DocxTableContext | null
	execute: (command: DocxEditorCommand) => void
}

// Table Properties: the selected rows' height (automatic, at least, exactly) and whether they may break across
// pages, the table's default cell margins and the selected cells' own (the Table tab's Properties…).
export function DocxTablePropertiesDialog({ table, execute, inputRequest, onInputDone }: DocxTablePropertiesDialogProps) {
	const { t } = useTranslation(["preview", "common"])
	const unit = lengthUnit(navigator.language)
	const { request, form, setForm } = useInputForm<{ table: DocxTableContext; form: DocxTablePropertiesForm }>(
		inputRequest,
		asked => asked.type === "table.row.height",
		() => (table === null ? null : { table, form: tablePropertiesForm(table, unit) })
	)
	const close = (): void => {
		if (request !== null) {
			onInputDone(request.nonce)
		}
	}
	const set = (patch: Partial<DocxTablePropertiesForm>): void => {
		setForm(previous => ({ ...previous, form: { ...previous.form, ...patch } }))
	}
	const commands = form === null ? null : tablePropertiesCommands(form.table, form.form, unit)
	const draft = form?.form

	return (
		<FormDialog
			open={form !== null}
			pending={false}
			title={t("previewDocxTablePropertiesTitle")}
			description={t("previewDocxTablePropertiesBody")}
			submitLabel={t("previewDocxApplyAction")}
			cancelLabel={t("common:cancel")}
			canSubmit={commands !== null}
			onOpenChange={open => {
				if (!open) {
					close()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				for (const command of commands ?? []) {
					execute(command)
				}

				close()
			}}
		>
			{draft === undefined ? null : (
				<FieldGroup className="grid grid-cols-2 gap-4">
					<DocxChoiceField
						label={t("previewDocxTableRowHeightRule")}
						value={draft.rule}
						items={HEIGHT_RULES.map(rule => ({ value: rule.value, label: t(rule.label) }))}
						onChange={rule => {
							set({ rule })
						}}
					/>
					<Field>
						<FieldLabel htmlFor="docx-table-row-height">{t("previewDocxTableRowHeightValue", { unit })}</FieldLabel>
						<Input
							id="docx-table-row-height"
							inputMode="decimal"
							disabled={draft.rule === "auto"}
							value={draft.height}
							onChange={event => {
								set({ height: event.target.value })
							}}
						/>
					</Field>
					<Field
						orientation="horizontal"
						className="col-span-2"
					>
						<Switch
							id="docx-table-row-break"
							checked={draft.rowBreaks}
							onCheckedChange={rowBreaks => {
								set({ rowBreaks })
							}}
						/>
						<FieldLabel htmlFor="docx-table-row-break">{t("previewDocxTableRowBreak")}</FieldLabel>
					</Field>
					<MarginGroup
						id="docx-table-margins"
						heading={t("previewDocxTableCellMargins")}
					>
						{TABLE_MARGIN_SIDES.map(side => (
							<Field key={side}>
								<FieldLabel htmlFor={`docx-table-margin-${side}`}>{t(MARGIN_LABELS[side], { unit })}</FieldLabel>
								<Input
									id={`docx-table-margin-${side}`}
									inputMode="decimal"
									value={draft[side]}
									onChange={event => {
										set({ [side]: event.target.value })
									}}
								/>
							</Field>
						))}
					</MarginGroup>
					<MarginGroup
						id="docx-table-cell-margins"
						heading={t("previewDocxTableCellOwnMargins")}
					>
						<Field
							orientation="horizontal"
							className="col-span-2"
						>
							<Switch
								id="docx-table-cell-same"
								checked={draft.cellSame}
								onCheckedChange={cellSame => {
									set({ cellSame })
								}}
							/>
							<FieldLabel htmlFor="docx-table-cell-same">{t("previewDocxTableCellMarginsSame")}</FieldLabel>
						</Field>
						{TABLE_MARGIN_SIDES.map(side => (
							<Field key={`cell-${side}`}>
								<FieldLabel htmlFor={`docx-table-cell-margin-${side}`}>{t(MARGIN_LABELS[side], { unit })}</FieldLabel>
								<Input
									id={`docx-table-cell-margin-${side}`}
									inputMode="decimal"
									disabled={draft.cellSame}
									value={draft.cell[side]}
									onChange={event => {
										set({ cell: { ...draft.cell, [side]: event.target.value } })
									}}
								/>
							</Field>
						))}
					</MarginGroup>
					{commands === null ? <FieldError className="col-span-2">{t("previewDocxTablePropertiesInvalid")}</FieldError> : null}
				</FieldGroup>
			)}
		</FormDialog>
	)
}
