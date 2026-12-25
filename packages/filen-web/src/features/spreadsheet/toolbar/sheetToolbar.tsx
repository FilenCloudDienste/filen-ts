import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
	ArrowDownAZIcon,
	ArrowDownZAIcon,
	BaselineIcon,
	BoldIcon,
	CalculatorIcon,
	CaptionsIcon,
	ChartColumnIcon,
	ClipboardPasteIcon,
	CodeIcon,
	Columns2Icon,
	CopyXIcon,
	CombineIcon,
	CopyIcon,
	DecimalsArrowLeftIcon,
	DecimalsArrowRightIcon,
	EraserIcon,
	EyeIcon,
	FileTextIcon,
	FilterIcon,
	FilterXIcon,
	GroupIcon,
	HighlighterIcon,
	ImageIcon,
	ItalicIcon,
	Link2Icon,
	LinkIcon,
	ListIndentDecreaseIcon,
	ListIndentIncreaseIcon,
	ListOrderedIcon,
	ListChecksIcon,
	ListFilterIcon,
	MessageSquarePlusIcon,
	PaintBucketIcon,
	PencilIcon,
	PercentIcon,
	Redo2Icon,
	RefreshCwIcon,
	RotateCwIcon,
	Rows3Icon,
	ScissorsIcon,
	ScissorsLineDashedIcon,
	SearchIcon,
	Settings2Icon,
	SheetIcon,
	ShieldCheckIcon,
	SigmaIcon,
	SnowflakeIcon,
	SquareMinusIcon,
	SquarePenIcon,
	SquarePlusIcon,
	SpellCheckIcon,
	StickyNoteIcon,
	StrikethroughIcon,
	Table2Icon,
	TagPlusIcon,
	TagsIcon,
	ZapIcon,
	Grid3x3Icon,
	HashIcon,
	PanelTopIcon,
	ListPlusIcon,
	TableColumnsSplitIcon,
	TableIcon,
	Trash2Icon,
	TypeIcon,
	TextCursorInputIcon,
	SmileIcon,
	SquareCheckIcon,
	ChartSplineIcon,
	UnderlineIcon,
	Undo2Icon,
	UngroupIcon,
	WrapTextIcon,
	ZoomInIcon,
	ZoomOutIcon,
	TrendingUpIcon,
	ArrowRightFromLineIcon,
	ArrowRightToLineIcon,
	LibraryIcon,
	SquareFunctionIcon,
	TriangleAlertIcon,
	CalendarRangeIcon,
	type LucideIcon
} from "lucide-react"
import type {
	SheetAxis,
	SheetBorderEdges,
	SheetCellFill,
	SheetCommand,
	SheetFormatChoices,
	SheetFormatPatch,
	SheetRenderStyle,
	FunctionCategory
} from "@filen/office/core/sheet"
import {
	axisMove,
	cellsEditable,
	detailCommand,
	entryText,
	isMacPlatform,
	outlineCommand,
	roundedGeneral,
	type SheetGridModel,
	type SheetShortcut
} from "@filen/office/react/sheet"
import { Button } from "@/components/ui/button"
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { MenuShortcut } from "@/components/ui/menuShortcut"
import { keepFocus } from "@/features/office/lib/officeControls"
import { useRegionalLanguage } from "@/features/office/lib/regionalFormat"
import { FormatPainterButton } from "@/features/office/components/formatPainterButton"
import { usePainterState, type SheetFormatPainter } from "@/features/spreadsheet/clipboard/sheetFormatPainter"
import { OfficeRibbon, type RibbonGroup, type RibbonTab } from "@/features/office/components/ribbon/officeRibbon"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { Kbd, KbdKeys } from "@/lib/keymap/kbd"
import { SHEET_CHART_TYPES } from "@/features/spreadsheet/charts/chartPanel.logic"
import { requestChart } from "@/features/spreadsheet/charts/chartRequests"
import { requestPivot } from "@/features/spreadsheet/pivot/pivotRequests"
import { requestNameDialog } from "@/features/spreadsheet/names/nameRequests"
import {
	FUNCTION_CATEGORIES,
	LIBRARY_CATEGORIES,
	listedFunctions,
	requestInsertFunction
} from "@/features/spreadsheet/formulas/insertFunction.logic"
import type { SheetRibbonCommands } from "@/features/spreadsheet/components/sheetExtension"
import { PageLayoutControls } from "@/features/spreadsheet/print/pageLayoutRibbon"
import { clearFilters, openCustomSort, quickSort, reapplyFilters, toggleFilter } from "@/features/spreadsheet/data/sortCommands"
import { clearTarget } from "@/features/spreadsheet/data/sortFilter.logic"
import { SortFilterMenu } from "@/features/spreadsheet/data/sortFilterMenu"
import { ConditionalFormattingMenu } from "@/features/spreadsheet/data/cfMenu"
import { CellStylesMenu } from "@/features/spreadsheet/toolbar/cellStyles"
import { FormatCellsDialog } from "@/features/spreadsheet/dialogs/formatCells"
import { lookOf } from "@/features/spreadsheet/dialogs/formatCells.logic"
import { useGridFields, type GridFields } from "@/features/spreadsheet/hooks/useGridFields"
import { sheetLocaleOf } from "@/features/spreadsheet/formulaBar/sheetLocale"
import { openSheetFind } from "@/features/spreadsheet/find/findState"
import { FreezeMenu } from "@/features/spreadsheet/menus/freezeMenu"
import { MergeMenu } from "@/features/spreadsheet/menus/mergeMenu"
import { selectionSpans, spanCount, unhideSpans, type FreezeCell, type FreezeTarget } from "@/features/spreadsheet/menus/structure.logic"
import { requestImage } from "@/features/spreadsheet/objects/insertRequests"
import { requestIcons, requestShape } from "@/features/spreadsheet/objects/shapeRequests"
import { requestSlicerInsert } from "@/features/spreadsheet/slicers/slicerRequests"
import { SheetShapesMenu } from "@/features/spreadsheet/objects/sheetShapesMenu"
import { requestFormControl } from "@/features/spreadsheet/objects/formControlRequests"
import { FORM_CONTROL_KEYS, INSERTABLE_FORM_CONTROLS } from "@/features/spreadsheet/objects/formControls.logic"
import { requestSparklines } from "@/features/spreadsheet/sparklines/sparklineRequests"
import { SPARKLINE_KINDS } from "@/features/spreadsheet/sparklines/sparklines.logic"
import { WORDART_ENTRIES, objectsEditable } from "@/features/spreadsheet/objects/objects.logic"
import { TAB_COLORS, cssColor } from "@/features/spreadsheet/tabs/sheetTabs.logic"
import { requestSheetTab } from "@/features/spreadsheet/tabs/tabRequests"
import { workbookStructureLocks } from "@/features/spreadsheet/lib/modelStore"
import { HorizontalAlignMenu, VerticalAlignMenu } from "@/features/spreadsheet/toolbar/alignMenus"
import { BordersMenu, type BorderLine } from "@/features/spreadsheet/toolbar/bordersMenu"
import { SheetColorButton } from "@/features/spreadsheet/toolbar/colorButton"
import { FontPicker, SizePicker } from "@/features/spreadsheet/toolbar/fontControls"
import { setFormatCellsOpen, useFormatCellsOpen } from "@/features/spreadsheet/toolbar/formatCellsState"
import { NumberFormatMenu } from "@/features/spreadsheet/toolbar/numberFormatMenu"
import {
	COMMA_PATCH,
	ORIENTATIONS,
	PERCENT_PATCH,
	activeFormat,
	alignPatch,
	decimalsPatch,
	fontStep,
	indentPatch,
	rotationPatch,
	sampleOf,
	themeSwatchRows,
	valignPatch,
	zoomStep,
	type ActiveFormat
} from "@/features/spreadsheet/toolbar/toolbar.logic"
import { registerRibbonKeys } from "@/features/spreadsheet/toolbar/ribbonKeys"
import { sheetActionId, type SheetActionShortcut } from "@/features/spreadsheet/lib/keymap"
import { singleOrCountKey, type PreviewKey } from "@/lib/i18n"
import { useBindings } from "@/lib/keymap/registry"
import { useLatestRef } from "@/lib/useLatestRef"
import { setFormulaBarShown, useFormulaBarShown } from "@/features/spreadsheet/components/formulaBarShown"

// The alignment shortcuts' alignments.
const ALIGN_KEYS = { alignLeft: "left", alignCenter: "center", alignRight: "right" } as const

// The spreadsheet editor's ribbon (officeRibbon.tsx), as Excel for the web's simplified ribbon: File, Home (undo,
// clipboard, font, alignment, number, cells, editing), Insert, Data, Review, View, and the contextual Chart and Picture
// tabs while one is selected. A text file (CSV) gets the tabs it can use. Every control shows the active cell and
// applies to the selection.

interface ActiveCell {
	readonly format: ActiveFormat
	// The cell's number (its date as a serial), for the number format previews; null when it holds none.
	readonly sample: number | null
	// The point a General number shows, as its tile says ("." unless the session's locale has another).
	readonly decimal: string
	// The cell's protection format (absent for a text file).
	readonly locked: boolean | undefined
	readonly formulaHidden: boolean | undefined
	// The cell's fill with its colours as the format names them (absent for a text file).
	readonly fill: SheetCellFill | undefined
}

// The active cell's format, asked of the session when the active cell or what it shows changes. The last cell's
// stays until this one's arrives, so the controls do not flicker while the arrows move on. A cell whose tile is not
// held is asked for once the tile is: the answer names its style, and the tile brings that style and the text shown.
// On a sheet that could not be read no tile comes, so the query goes out at once and its refusal ends the wait.
function useActiveCell(grid: GridFields<"sheet" | "selection" | "state">, wanted: boolean, ods: boolean): ActiveCell | undefined {
	const { model, sheet, selection, state } = grid
	const { row, col } = selection.active
	const [cell, setCell] = useState<ActiveCell | undefined>(undefined)
	// The locale the session writes a cell's input in (useSheetFormula configures it from the same language).
	const locale = sheetLocaleOf(useRegionalLanguage())
	const key = `${String(sheet)}:${String(row)}:${String(col)}:${String(state.version)}`
	const canAsk = (): boolean => model.tileHeld(sheet, row, col) || model.getSnapshot().sheetError?.sheet === sheet
	const askable = useSyncExternalStore(model.subscribe, canAsk, canAsk)

	useEffect(() => {
		if (!wanted || !askable) {
			return undefined
		}

		let live = true

		model.session.query("cell", { sheet, row, col }).then(
			detail => {
				if (!live) {
					return
				}

				const found = model.entry(sheet, row, col)
				const shown = found === null ? "" : entryText(found.tile, found.entry)
				const base: SheetRenderStyle = model.style(0)

				setCell({
					format: activeFormat(model.style(detail.style), base, detail.numFmt, shown),
					sample: sampleOf(detail.input, detail.flags, model.date1904, locale, ods),
					decimal: found?.tile.layers?.general?.decimal ?? ".",
					locked: detail.locked,
					formulaHidden: detail.formulaHidden,
					fill: detail.fill
				})
			},
			() => {
				if (live) {
					setFormatCellsOpen(model, false)
				}
			}
		)

		return () => {
			live = false
		}
	}, [model, sheet, row, col, key, wanted, askable, locale, ods])

	return wanted ? cell : undefined
}

// What the pickers offer from the workbook (its theme's colours and fonts, its own fonts): asked once.
function useFormatChoices(model: SheetGridModel, wanted: boolean): SheetFormatChoices | undefined {
	const [choices, setChoices] = useState<SheetFormatChoices | undefined>(undefined)

	useEffect(() => {
		if (!wanted) {
			return undefined
		}

		let live = true

		model.session.query("format.choices", {}).then(
			result => {
				if (live) {
					setChoices(result)
				}
			},
			() => undefined
		)

		return () => {
			live = false
		}
	}, [model, wanted])

	return choices
}

const TOGGLES: readonly {
	readonly key: "bold" | "italic" | "underline" | "strike"
	readonly icon: LucideIcon
	readonly label: PreviewKey
	readonly shortcut: SheetActionShortcut
}[] = [
	{ key: "bold", icon: BoldIcon, label: "previewSpreadsheetBold", shortcut: "bold" },
	{ key: "italic", icon: ItalicIcon, label: "previewSpreadsheetItalic", shortcut: "italic" },
	{ key: "underline", icon: UnderlineIcon, label: "previewSpreadsheetUnderline", shortcut: "underline" },
	{ key: "strike", icon: StrikethroughIcon, label: "previewSpreadsheetStrikethrough", shortcut: "strikethrough" }
]

function togglePatch(key: (typeof TOGGLES)[number]["key"], on: boolean): SheetFormatPatch {
	return key === "underline" ? { underline: on ? null : "single" } : { [key]: !on }
}

const FILL_DIRECTIONS: readonly { readonly direction: "down" | "right" | "up" | "left"; readonly key: PreviewKey }[] = [
	{ direction: "down", key: "previewSheetFillDown" },
	{ direction: "right", key: "previewSheetFillRight" },
	{ direction: "up", key: "previewSheetFillUp" },
	{ direction: "left", key: "previewSheetFillLeft" }
]

// A button's width with its gap, a dropdown trigger's, as the browsers lay them out (ribbonFit's estimates).
const BUTTON = 30
const MENU = 44

// What the ribbon runs beyond formats and commands: the view's own (SheetBody's) and the features' (sheetExtension.ts).
export interface SheetRibbonActions {
	copy: (cut: boolean) => void
	// Values only: the clipboard's text without its formats or formulas.
	paste: (values: boolean) => void
	// The Paste Special dialog.
	pasteSpecial: () => void
	// A shortcut as the keyboard runs it (AutoSum, a link, a note, a new sheet).
	shortcut: (shortcut: SheetShortcut) => void
	// The insert or delete cells dialog.
	insertCells: () => void
	deleteCells: () => void
	// The selection's rows or columns fitted to their content.
	autofit: (axis: SheetAxis) => void
	// Frozen panes, from the first row and column the grid shows.
	freeze: (target: FreezeTarget) => void
	// The first row and column the grid shows, which Freeze Panes freezes from.
	freezeOrigin: () => FreezeCell
	// The window split at the active cell, or the split removed (View ▸ Split).
	split: () => void
	commands: SheetRibbonCommands
}

export interface SheetToolbarProps {
	model: SheetGridModel
	// Nothing edits (a view-only or failed workbook, while editing waits to become possible).
	disabled: boolean
	// A workbook (a text file holds no formats).
	formats: boolean
	onFormat: (patch: SheetFormatPatch) => void
	actions: SheetRibbonActions
	// The Clipboard group's Format Painter (a workbook's; a text file holds no formats).
	painter?: SheetFormatPainter
	// Nothing will edit the file here (a view-only file): Home and View with what reads, as Excel's view mode.
	viewOnly?: boolean
	// The File menu, first in the tab row.
	file?: ReactNode
	// Badges at the tab row's end (the password one).
	status?: ReactNode
	// An OpenDocument workbook: it calculates automatically or not, with no mode holding back data tables alone, and
	// keeps no named cell styles.
	ods?: boolean
}

// Excel's Calculation Options, in its order.
const CALC_MODES = [
	{ mode: "auto", label: "previewSheetCalculationAutomatic" },
	{ mode: "autoNoTable", label: "previewSheetCalculationAutoNoTable" },
	{ mode: "manual", label: "previewSheetCalculationManual" }
] as const

// A command dropdown: items running what they say, each closing it.
interface MenuEntry {
	readonly label: string
	readonly run: () => void
	readonly disabled?: boolean | undefined
	readonly icon?: ReactNode
	readonly checked?: boolean | undefined
	// Its keys at the item's end (Kbd, KbdKeys).
	readonly shortcut?: ReactNode
}

function CommandMenu({
	label,
	icon,
	text,
	disabled,
	shortcut,
	entries,
	children
}: {
	label: string
	icon: ReactNode
	text?: string | undefined
	disabled?: boolean | undefined
	shortcut?: ReactNode
	entries: readonly (MenuEntry | null)[]
	// After the entries (submenus).
	children?: ReactNode
}) {
	return (
		<DropdownMenu>
			<RibbonMenuTrigger
				label={label}
				icon={icon}
				text={text}
				disabled={disabled}
				shortcut={shortcut}
			/>
			<DropdownMenuContent data-preview-surface>
				{entries.map((entry, index) =>
					entry === null ? (
						<DropdownMenuSeparator key={`separator-${String(index)}`} />
					) : entry.checked === undefined ? (
						<DropdownMenuItem
							key={entry.label}
							disabled={entry.disabled}
							onClick={entry.run}
						>
							{entry.icon}
							{entry.label}
							{entry.shortcut === undefined ? null : <MenuShortcut>{entry.shortcut}</MenuShortcut>}
						</DropdownMenuItem>
					) : (
						<DropdownMenuCheckboxItem
							key={entry.label}
							checked={entry.checked}
							closeOnClick
							disabled={entry.disabled}
							onCheckedChange={entry.run}
						>
							{entry.icon}
							{entry.label}
							{entry.shortcut === undefined ? null : <MenuShortcut>{entry.shortcut}</MenuShortcut>}
						</DropdownMenuCheckboxItem>
					)
				)}
				{children}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// Format ▾'s hide and unhide, worked out only while the menu is open.
function HideItems({ grid, run }: { grid: GridFields<"sheet" | "selection" | "layout">; run: (command: SheetCommand) => void }) {
	const { t } = useTranslation("preview")
	const items = [
		{ axis: "rows", hide: "previewSheetHideRows", hideSingle: "previewSheetHideRowsSingle", unhide: "previewSheetUnhideRows" },
		{ axis: "cols", hide: "previewSheetHideColumns", hideSingle: "previewSheetHideColumnsSingle", unhide: "previewSheetUnhideColumns" }
	] as const

	return (
		<>
			{items.map(item => {
				const spans = selectionSpans(grid.selection.ranges, item.axis)
				const shown = unhideSpans(spans, grid.layout, item.axis)
				const hideCount = spanCount(spans)

				return (
					<div
						key={item.axis}
						className="contents"
					>
						<DropdownMenuItem
							onClick={() => {
								run({ type: "axis.hide", sheet: grid.sheet, axis: item.axis, spans, hidden: true })
							}}
						>
							{t(singleOrCountKey(hideCount, item.hideSingle, item.hide), { count: hideCount })}
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={shown === null}
							onClick={() => {
								if (shown !== null) {
									run({ type: "axis.hide", sheet: grid.sheet, axis: item.axis, spans: shown, hidden: false })
								}
							}}
						>
							{t(item.unhide)}
						</DropdownMenuItem>
					</div>
				)
			})}
		</>
	)
}

// What a view-only file's ribbon keeps: copying, finding, zooming and the formulas shown.
const VIEW_ONLY_GROUPS: ReadonlySet<string> = new Set(["clipboard", "editing", "zoom", "show", "workbookViews"])

function tabsOf(
	t: (key: PreviewKey) => string,
	formats: boolean,
	object: SheetRibbonCommands["object"],
	viewOnly: boolean,
	pageLayout: boolean
): RibbonTab[] {
	if (viewOnly) {
		return [
			{ id: "home", label: t("previewOfficeRibbonTabHome") },
			{ id: "view", label: t("previewOfficeRibbonTabView") }
		]
	}

	return [
		{ id: "home", label: t("previewOfficeRibbonTabHome") },
		...(formats ? [{ id: "insert", label: t("previewOfficeRibbonTabInsert") }] : []),
		...(pageLayout ? [{ id: "pageLayout", label: t("previewSheetRibbonTabPageLayout") }] : []),
		// A text file holds no defined names.
		...(formats ? [{ id: "formulas", label: t("previewSheetRibbonTabFormulas") }] : []),
		{ id: "data", label: t("previewSheetRibbonTabData") },
		...(formats ? [{ id: "review", label: t("previewOfficeRibbonTabReview") }] : []),
		{ id: "view", label: t("previewOfficeRibbonTabView") },
		...(object === undefined
			? []
			: [{ id: "object", label: t(object.chart ? "previewSheetRibbonTabChart" : "previewSheetRibbonTabPicture"), contextual: true }])
	]
}

// What the ribbon reads of the grid: an entry's keystrokes and the active cell's text change none of it.
const TOOLBAR_FIELDS = ["sheet", "sheets", "selection", "state", "layout", "showFormulas", "zoom"] as const

// The Format Painter's button, on the painter's own state: the ribbon is not rendered again when it changes.
function SheetPainterButton({ painter, disabled }: { painter: SheetFormatPainter; disabled: boolean }) {
	const { t } = useTranslation("preview")
	const state = usePainterState(painter)

	return (
		<FormatPainterButton
			state={state}
			disabled={disabled}
			onCopy={sticky => {
				void painter.copy(sticky).then(result => {
					if (result === "tooLarge") {
						toast.error(t("previewSpreadsheetCopyTooLarge"))
					}
				})
			}}
			onCancel={() => {
				painter.cancel()
			}}
		/>
	)
}

export function SheetToolbar({ model, disabled, formats, onFormat, actions, painter, viewOnly, file, status, ods }: SheetToolbarProps) {
	const { t } = useTranslation("preview")
	const grid = useGridFields(model, TOOLBAR_FIELDS)
	const [mac] = useState(isMacPlatform)
	const bindings = useBindings()
	const wanted = formats && !disabled
	const cell = useActiveCell(grid, wanted, ods === true)
	const choices = useFormatChoices(model, formats)
	const [line, setLine] = useState<BorderLine>({ style: "thin", color: null, rgb: undefined })
	const [selected, setSelected] = useState("home")
	const dialogOpen = useFormatCellsOpen(model)
	const setDialogOpen = (open: boolean): void => {
		setFormatCellsOpen(model, open)
	}

	// Ctrl+1 while the ribbon is off has no cell format to start from: the dialog does not wait to open later.
	useEffect(() => {
		if (dialogOpen && !wanted) {
			setFormatCellsOpen(model, false)
		}
	}, [model, dialogOpen, wanted])

	const theme = choices === undefined ? [] : themeSwatchRows(choices.themeColors)
	const active = cell?.format
	// A chartsheet, dialog sheet or macro sheet takes no cell command (the session refuses them): only undo and redo.
	const noCells = disabled || !cellsEditable(grid)
	const formulaBarShown = useFormulaBarShown(state => state.shown)
	const off = noCells || active === undefined
	const automatic = t("previewOfficeColorAutomatic")
	const noFill = t("previewSpreadsheetColorNone")
	const { commands } = actions
	const tabs = tabsOf(key => t(key), formats, commands.object, viewOnly === true, commands.pageLayout !== undefined)
	const tab = tabs.some(entry => entry.id === selected) ? selected : "home"
	const range = grid.selection.ranges[grid.selection.ranges.length - 1]
	// The zoom drawn: the app's (the ribbon's, a key's or a gesture's) over the sheet's own.
	const percent = grid.layout === null ? (grid.zoom ?? 100) : Math.round(model.scale(grid.layout) * 100)
	// A command's keys as the user has them bound; none when it has no keys.
	const keys = (shortcut: SheetActionShortcut): ReactNode => {
		const id = sheetActionId(shortcut)
		const combo: string | undefined = bindings[id]

		return combo === undefined || combo === "" ? undefined : <Kbd action={id} />
	}
	const sheetProtected = (grid.layout?.protection ?? null) !== null
	// The workbook's calculation as the session's state carries it (none: automatic, nothing waiting).
	const calculation = grid.state.extensions?.calculation
	// The workbook's structure protection as the sheet tabs last read it (one query for both).
	const structureLocked = workbookStructureLocks.useValue(model)
	const filtered = clearTarget(grid.layout, grid.selection.active.row, grid.selection.active.col) !== null
	const filterOn = grid.layout?.extensions?.filters?.ranges.some(entry => entry.table === null) === true

	function command(next: SheetCommand): void {
		void model.intent()
		void model.command(next)
	}

	function borders(edges: SheetBorderEdges): void {
		command({ type: "format.borders", sheet: grid.sheet, ranges: grid.selection.ranges, edges })
	}

	function decimals(delta: 1 | -1): void {
		if (active === undefined) {
			return
		}

		// A General number a narrow cell rounds starts from what it shows, as Excel's does.
		const { row, col } = grid.selection.active
		const patch = decimalsPatch(active.numFmt, roundedGeneral(model, grid.sheet, row, col) ?? active.shown, delta, cell?.decimal ?? ".")

		if (patch !== null) {
			onFormat(patch)
		}
	}

	function indent(delta: 1 | -1): void {
		const patch = active === undefined ? null : indentPatch(active, delta)

		if (patch !== null) {
			onFormat(patch)
		}
	}

	// Whole rows or columns at the selection (Insert ▸ Insert sheet rows, Delete ▸ Delete sheet columns): every
	// range's, in one step.
	function axis(type: "axis.insert" | "axis.delete", which: SheetAxis): void {
		if (range === undefined) {
			return
		}

		command(axisMove(type, grid.sheet, which, grid.selection.ranges))
	}

	// The selection's rows or columns grouped or ungrouped (Data ▸ Group ▸ Rows), in one step.
	function outline(op: "group" | "ungroup", which: SheetAxis): void {
		command(outlineCommand(op, grid.sheet, grid.selection.ranges, which))
	}

	// Data ▸ Show Detail and Hide Detail at the active cell.
	function detail(op: "showDetail" | "hideDetail"): void {
		command(detailCommand(op, grid.sheet, grid.selection))
	}

	// Data ▸ Group ▸ Auto Outline and Ungroup ▸ Clear Outline: the sheet's rows and columns, in one step.
	function sheetOutline(op: "auto" | "clear"): void {
		command({ type: "outline.sheet", sheet: grid.sheet, op })
	}

	function zoomTo(next: number | null): void {
		model.setZoom(next)
	}

	function oneRange(done: boolean): void {
		if (!done) {
			toast.error(t("previewSheetSortOneRange"))
		}
	}

	// A keyboard shortcut of the ribbon's buttons, run as the button runs it (and not while the button is off).
	function ribbonKey(shortcut: SheetShortcut): boolean {
		switch (shortcut) {
			case "zoomIn":
			case "zoomOut": {
				const step = zoomStep(percent, shortcut === "zoomIn" ? 1 : -1)

				if (step !== percent) {
					zoomTo(step)
				}

				return true
			}
			case "zoomReset":
				zoomTo(100)

				return true
			default:
				break
		}

		if (!formats) {
			return false
		}

		switch (shortcut) {
			case "wrap":
				if (!off) onFormat({ wrap: !active.wrap })

				return true
			case "alignLeft":
			case "alignCenter":
			case "alignRight": {
				const align = ALIGN_KEYS[shortcut]

				// The button pressed again takes the cells back to General, as Excel's alignment buttons do.
				if (!off) onFormat(alignPatch(active.align === align ? "general" : align))

				return true
			}
			case "indentIncrease":
			case "indentDecrease":
				if (!off) indent(shortcut === "indentIncrease" ? 1 : -1)

				return true
			case "decimalsIncrease":
			case "decimalsDecrease":
				if (!off) decimals(shortcut === "decimalsIncrease" ? 1 : -1)

				return true
			case "fontGrow":
			case "fontShrink": {
				const size = off ? null : fontStep(active.size, shortcut === "fontGrow" ? 1 : -1)

				if (size !== null) onFormat({ size })

				return true
			}
			default:
				return false
		}
	}

	const ribbonKeyRef = useLatestRef(ribbonKey)

	useEffect(() => registerRibbonKeys(model, shortcut => ribbonKeyRef.current(shortcut)), [model, ribbonKeyRef])

	const history = [
		<TooltipIconButton
			key="undo"
			label={t("previewSpreadsheetUndo")}
			disabled={disabled || !grid.state.canUndo}
			shortcut={keys("undo")}
			onMouseDown={keepFocus}
			onClick={() => {
				void model.undo()
			}}
		>
			<Undo2Icon />
		</TooltipIconButton>,
		<TooltipIconButton
			key="redo"
			label={t("previewSpreadsheetRedo")}
			disabled={disabled || !grid.state.canRedo}
			shortcut={keys("redo")}
			onMouseDown={keepFocus}
			onClick={() => {
				void model.redo()
			}}
		>
			<Redo2Icon />
		</TooltipIconButton>
	]
	const pasteKeys = <KbdKeys keys={[mac ? "⌘" : "Ctrl", "V"]} />
	const clipboard = (
		<>
			<CommandMenu
				label={t("previewSheetTouchPaste")}
				icon={<ClipboardPasteIcon />}
				disabled={noCells}
				shortcut={pasteKeys}
				entries={[
					{
						label: t("previewSheetTouchPaste"),
						shortcut: pasteKeys,
						run: () => {
							actions.paste(false)
						}
					},
					{
						label: t("previewSheetRibbonPasteValues"),
						shortcut: keys("pasteValues"),
						run: () => {
							actions.paste(true)
						}
					},
					// A text file holds no formats, links or numbers to combine.
					...(formats
						? [
								{
									label: t("previewSheetPasteSpecialMenu"),
									shortcut: keys("pasteSpecial"),
									run: () => {
										actions.pasteSpecial()
									}
								}
							]
						: [])
				]}
			/>
			<TooltipIconButton
				label={t("previewSheetTouchCut")}
				disabled={noCells}
				shortcut={<KbdKeys keys={[mac ? "⌘" : "Ctrl", "X"]} />}
				onMouseDown={keepFocus}
				onClick={() => {
					actions.copy(true)
				}}
			>
				<ScissorsIcon />
			</TooltipIconButton>
			<TooltipIconButton
				label={t("previewSheetTouchCopy")}
				disabled={!cellsEditable(grid)}
				shortcut={<KbdKeys keys={[mac ? "⌘" : "Ctrl", "C"]} />}
				onMouseDown={keepFocus}
				onClick={() => {
					actions.copy(false)
				}}
			>
				<CopyIcon />
			</TooltipIconButton>
			{painter === undefined ? null : (
				<SheetPainterButton
					painter={painter}
					disabled={noCells}
				/>
			)}
		</>
	)
	const find = (
		<CommandMenu
			label={t("previewSheetRibbonFind")}
			icon={<SearchIcon />}
			shortcut={keys("find")}
			entries={[
				{
					label: t("previewSheetRibbonFind"),
					shortcut: keys("find"),
					run: () => {
						openSheetFind(model, "find")
					}
				},
				{
					label: t("previewSheetRibbonReplace"),
					shortcut: keys("replace"),
					disabled: disabled,
					run: () => {
						openSheetFind(model, "replace")
					}
				}
			]}
		/>
	)
	const zoomGroup: RibbonGroup = {
		id: "zoom",
		label: t("previewOfficeRibbonZoom"),
		icon: ZoomInIcon,
		width: 3 * BUTTON,
		priority: 3,
		content: (
			<>
				<RibbonButton
					label={t("previewSheetRibbonZoomOut")}
					shortcut={keys("zoomOut")}
					icon={<ZoomOutIcon />}
					disabled={percent <= 25}
					onClick={() => {
						zoomTo(zoomStep(percent, -1))
					}}
				/>
				<RibbonButton
					label={t("previewSheetRibbonZoomIn")}
					shortcut={keys("zoomIn")}
					icon={<ZoomInIcon />}
					disabled={percent >= 400}
					onClick={() => {
						zoomTo(zoomStep(percent, 1))
					}}
				/>
				<RibbonButton
					label={t("previewSheetRibbonZoom100")}
					shortcut={keys("zoomReset")}
					icon={<span className="text-[0.625rem] font-semibold">100</span>}
					onClick={() => {
						zoomTo(100)
					}}
				/>
			</>
		)
	}
	const groups: RibbonGroup[] = []

	switch (tab) {
		case "home":
			groups.push(
				{
					id: "history",
					label: t("previewOfficeRibbonUndo"),
					icon: Undo2Icon,
					width: 2 * BUTTON,
					priority: Infinity,
					content: history
				},
				{
					id: "clipboard",
					label: t("previewOfficeRibbonClipboard"),
					icon: ClipboardPasteIcon,
					width: MENU + (painter === undefined ? 2 : 3) * BUTTON,
					priority: 3,
					content: clipboard
				}
			)

			if (formats) {
				groups.push(
					{
						id: "font",
						label: t("previewOfficeRibbonFont"),
						icon: TypeIcon,
						width: 146 + 66 + MENU + 2 * BUTTON,
						priority: 6,
						content: (
							<>
								<FontPicker
									choices={choices}
									font={active?.font ?? ""}
									disabled={off}
									onFont={font => {
										onFormat({ font })
									}}
								/>
								<SizePicker
									size={active?.size ?? 11}
									disabled={off}
									onSize={size => {
										onFormat({ size })
									}}
								/>
								<BordersMenu
									disabled={off}
									line={line}
									theme={theme}
									automaticLabel={automatic}
									onApply={borders}
									onLine={setLine}
								/>
								<SheetColorButton
									label={t("previewSpreadsheetFillColor")}
									icon={<PaintBucketIcon />}
									rgb={active?.fill}
									disabled={off}
									theme={theme}
									noneLabel={noFill}
									onPick={fill => {
										onFormat({ fill })
									}}
								/>
								<SheetColorButton
									label={t("previewSpreadsheetTextColor")}
									icon={<BaselineIcon />}
									rgb={active?.color}
									disabled={off}
									theme={theme}
									noneLabel={automatic}
									onPick={color => {
										onFormat({ color })
									}}
								/>
							</>
						)
					},
					{
						id: "formatting",
						label: t("previewOfficeRibbonFormatting"),
						icon: BoldIcon,
						width: TOGGLES.length * BUTTON,
						priority: 7,
						content: (
							<>
								{TOGGLES.map(toggle => {
									const Icon = toggle.icon
									const on = active?.[toggle.key] === true

									return (
										<TooltipIconButton
											key={toggle.key}
											label={t(toggle.label)}
											disabled={off}
											pressed={on}
											shortcut={keys(toggle.shortcut)}
											onMouseDown={keepFocus}
											onClick={() => {
												onFormat(togglePatch(toggle.key, on))
											}}
										>
											<Icon />
										</TooltipIconButton>
									)
								})}
							</>
						)
					},
					{
						id: "alignment",
						label: t("previewOfficeRibbonAlignment"),
						icon: WrapTextIcon,
						width: 4 * MENU + 3 * BUTTON,
						priority: 5,
						content: (
							<>
								<VerticalAlignMenu
									valign={active?.valign ?? "bottom"}
									disabled={off}
									onValign={valign => {
										onFormat(valignPatch(valign))
									}}
								/>
								<HorizontalAlignMenu
									align={active?.align ?? "general"}
									disabled={off}
									onAlign={align => {
										onFormat(alignPatch(align))
									}}
								/>
								<TooltipIconButton
									label={t("previewSheetFormatWrap")}
									shortcut={keys("wrap")}
									disabled={off}
									pressed={active?.wrap === true}
									onMouseDown={keepFocus}
									onClick={() => {
										onFormat({ wrap: active?.wrap !== true })
									}}
								>
									<WrapTextIcon />
								</TooltipIconButton>
								<MergeMenu
									grid={grid}
									disabled={noCells}
								/>
								<TooltipIconButton
									label={t("previewSheetRibbonIndentDecrease")}
									shortcut={keys("indentDecrease")}
									disabled={off || active.indent === 0}
									onMouseDown={keepFocus}
									onClick={() => {
										indent(-1)
									}}
								>
									<ListIndentDecreaseIcon />
								</TooltipIconButton>
								<TooltipIconButton
									label={t("previewSheetRibbonIndentIncrease")}
									shortcut={keys("indentIncrease")}
									disabled={off}
									onMouseDown={keepFocus}
									onClick={() => {
										indent(1)
									}}
								>
									<ListIndentIncreaseIcon />
								</TooltipIconButton>
								<CommandMenu
									label={t("previewSheetRibbonOrientation")}
									icon={<RotateCwIcon />}
									disabled={off}
									entries={[
										...ORIENTATIONS.map(orientation => ({
											label: t(orientation.label),
											checked: active?.rotation === orientation.rotation,
											run: () => {
												onFormat(rotationPatch(active?.rotation ?? 0, orientation.rotation))
											}
										})),
										null,
										{
											label: t("previewSheetRibbonShrinkToFit"),
											checked: active?.shrink === true,
											run: () => {
												onFormat({ shrink: active?.shrink !== true })
											}
										}
									]}
								/>
							</>
						)
					},
					{
						id: "number",
						label: t("previewSheetRibbonNumber"),
						icon: PercentIcon,
						width: 114 + 5 * BUTTON,
						priority: 4,
						content: (
							<>
								<NumberFormatMenu
									numFmt={active?.numFmt ?? "General"}
									sample={cell?.sample ?? null}
									date1904={model.date1904}
									ods={ods === true}
									disabled={off}
									onFormat={numFmt => {
										onFormat({ numFmt })
									}}
									onMore={() => {
										setDialogOpen(true)
									}}
								/>
								<TooltipIconButton
									label={t("previewSheetPercentStyle")}
									disabled={off}
									onMouseDown={keepFocus}
									onClick={() => {
										onFormat(PERCENT_PATCH)
									}}
								>
									<PercentIcon />
								</TooltipIconButton>
								<TooltipIconButton
									label={t("previewSheetCommaStyle")}
									disabled={off}
									onMouseDown={keepFocus}
									onClick={() => {
										onFormat(COMMA_PATCH)
									}}
								>
									<span className="text-sm font-semibold">,</span>
								</TooltipIconButton>
								<TooltipIconButton
									label={t("previewSheetDecreaseDecimal")}
									shortcut={keys("decimalsDecrease")}
									disabled={off}
									onMouseDown={keepFocus}
									onClick={() => {
										decimals(-1)
									}}
								>
									<DecimalsArrowLeftIcon />
								</TooltipIconButton>
								<TooltipIconButton
									label={t("previewSheetIncreaseDecimal")}
									shortcut={keys("decimalsIncrease")}
									disabled={off}
									onMouseDown={keepFocus}
									onClick={() => {
										decimals(1)
									}}
								>
									<DecimalsArrowRightIcon />
								</TooltipIconButton>
								<TooltipIconButton
									label={t("previewSheetFormatCells")}
									disabled={off}
									shortcut={keys("formatCells")}
									onMouseDown={keepFocus}
									onClick={() => {
										setDialogOpen(true)
									}}
								>
									<Settings2Icon />
								</TooltipIconButton>
							</>
						)
					}
				)

				groups.push({
					id: "styles",
					label: t("previewSheetRibbonStyles"),
					icon: HighlighterIcon,
					width: 190 + BUTTON + (ods === true ? 0 : 120),
					priority: 1,
					content: (
						<>
							<ConditionalFormattingMenu run={commands.conditionalFormat} />
							{ods === true ? null : (
								<CellStylesMenu
									model={model}
									disabled={noCells}
								/>
							)}
							<RibbonButton
								label={t("previewSheetFormatAsTable")}
								shortcut={keys("formatAsTable")}
								icon={<TableIcon />}
								disabled={commands.formatAsTable === undefined}
								onClick={commands.formatAsTable ?? (() => undefined)}
							/>
						</>
					)
				})
			}

			groups.push({
				id: "cells",
				label: t("previewSheetRibbonCells"),
				icon: Rows3Icon,
				width: 3 * MENU,
				priority: 3,
				content: (
					<>
						<CommandMenu
							label={t("previewSheetRibbonInsert")}
							icon={<Rows3Icon />}
							disabled={noCells}
							shortcut={keys("insertCells")}
							entries={[
								{ label: t("previewSheetRibbonInsertCells"), run: actions.insertCells },
								{
									label: t("previewSheetRibbonInsertRows"),
									run: () => {
										axis("axis.insert", "rows")
									}
								},
								{
									label: t("previewSheetRibbonInsertColumns"),
									run: () => {
										axis("axis.insert", "cols")
									}
								},
								...(formats
									? [
											null,
											{
												label: t("previewSheetInsertSheet"),
												run: () => {
													actions.shortcut("newSheet")
												}
											}
										]
									: [])
							]}
						/>
						<CommandMenu
							label={t("previewSheetRibbonDelete")}
							icon={<Trash2Icon />}
							disabled={noCells}
							shortcut={keys("deleteCells")}
							entries={[
								{ label: t("previewSheetRibbonDeleteCells"), run: actions.deleteCells },
								{
									label: t("previewSheetRibbonDeleteRows"),
									run: () => {
										axis("axis.delete", "rows")
									}
								},
								{
									label: t("previewSheetRibbonDeleteColumns"),
									run: () => {
										axis("axis.delete", "cols")
									}
								},
								...(formats
									? [
											null,
											{
												label: t("previewSheetRibbonDeleteSheet"),
												run: () => {
													requestSheetTab(model, "delete")
												}
											}
										]
									: [])
							]}
						/>
						<CommandMenu
							label={t("previewSheetRibbonFormat")}
							icon={<SquarePenIcon />}
							disabled={disabled}
							entries={[
								{
									label: t("previewSheetRibbonAutofitRows"),
									disabled: !model.canResize(),
									run: () => {
										actions.autofit("rows")
									}
								},
								{
									label: t("previewSheetRibbonAutofitColumns"),
									disabled: !model.canResize(),
									run: () => {
										actions.autofit("cols")
									}
								}
							]}
						>
							{formats ? (
								<>
									<DropdownMenuSub>
										<DropdownMenuSubTrigger disabled={noCells}>
											{t("previewSheetRibbonHideUnhide")}
										</DropdownMenuSubTrigger>
										<DropdownMenuSubContent>
											<HideItems
												grid={grid}
												run={command}
											/>
										</DropdownMenuSubContent>
									</DropdownMenuSub>
									<DropdownMenuSeparator />
									<DropdownMenuItem
										onClick={() => {
											requestSheetTab(model, "rename")
										}}
									>
										{t("previewSheetRibbonRenameSheet")}
									</DropdownMenuItem>
									<DropdownMenuSub>
										<DropdownMenuSubTrigger>{t("previewSheetTabColor")}</DropdownMenuSubTrigger>
										<DropdownMenuSubContent>
											{TAB_COLORS.map(color => (
												<DropdownMenuItem
													key={color.rgb}
													onClick={() => {
														command({ type: "sheet.tabColor", sheet: grid.sheet, color: color.rgb })
													}}
												>
													<span
														aria-hidden
														className="size-3.5 rounded-sm ring-1 ring-border"
														style={{ backgroundColor: cssColor(color.rgb) }}
													/>
													{t(color.key)}
												</DropdownMenuItem>
											))}
											<DropdownMenuSeparator />
											<DropdownMenuItem
												onClick={() => {
													command({ type: "sheet.tabColor", sheet: grid.sheet, color: null })
												}}
											>
												{t("previewSheetTabColorNone")}
											</DropdownMenuItem>
										</DropdownMenuSubContent>
									</DropdownMenuSub>
									<DropdownMenuItem
										onClick={() => {
											requestSheetTab(model, "protectSheet")
										}}
									>
										{t(sheetProtected ? "previewSheetUnprotect" : "previewSheetProtect")}
									</DropdownMenuItem>
									<DropdownMenuSeparator />
									<DropdownMenuItem
										disabled={off}
										onClick={() => {
											setDialogOpen(true)
										}}
									>
										{t("previewSheetFormatCells")}
									</DropdownMenuItem>
								</>
							) : null}
						</CommandMenu>
					</>
				)
			})
			groups.push({
				id: "editing",
				label: t("previewOfficeRibbonEditing"),
				icon: SearchIcon,
				width: (formats ? BUTTON + MENU : 0) + 3 * MENU,
				priority: 2,
				content: (
					<>
						{formats ? (
							<TooltipIconButton
								label={t("previewSheetAutoSum")}
								disabled={noCells}
								shortcut={keys("autoSum")}
								onMouseDown={keepFocus}
								onClick={() => {
									actions.shortcut("autoSum")
								}}
							>
								<SigmaIcon />
							</TooltipIconButton>
						) : null}
						{formats ? (
							<CommandMenu
								label={t("previewSheetFill")}
								icon={<ListOrderedIcon />}
								disabled={noCells}
								entries={[
									...FILL_DIRECTIONS.map(item => ({
										label: t(item.key),
										run: () => {
											command({
												type: "fill.copy",
												sheet: grid.sheet,
												ranges: grid.selection.ranges,
												direction: item.direction
											})
										}
									})),
									{
										label: t("previewSheetFillSeries"),
										disabled: commands.fillSeries === undefined,
										run: commands.fillSeries ?? (() => undefined)
									},
									{
										label: t("previewSheetFlashFill"),
										disabled: commands.flashFill === undefined,
										run: commands.flashFill ?? (() => undefined)
									},
									{
										label: t("previewSheetFillCustomLists"),
										disabled: commands.customLists === undefined,
										run: commands.customLists ?? (() => undefined)
									}
								]}
							/>
						) : null}
						<CommandMenu
							label={t("previewSheetRibbonClear")}
							icon={<EraserIcon />}
							disabled={noCells}
							entries={[
								...(formats
									? [
											{
												label: t("previewSheetRibbonClearAll"),
												run: () => {
													command({
														type: "cells.clear",
														sheet: grid.sheet,
														ranges: grid.selection.ranges,
														what: "all"
													})
												}
											},
											{
												label: t("previewSheetClearFormats"),
												run: () => {
													command({
														type: "cells.clear",
														sheet: grid.sheet,
														ranges: grid.selection.ranges,
														what: "formats"
													})
												}
											}
										]
									: []),
								{
									label: t("previewSpreadsheetClearCells"),
									run: () => {
										command({ type: "cells.clear", sheet: grid.sheet, ranges: grid.selection.ranges, what: "contents" })
									}
								}
							]}
						/>
						<SortFilterMenu
							grid={grid}
							disabled={noCells}
							filterKeys={keys("filter")}
						/>
						{find}
					</>
				)
			})
			break
		case "insert":
			groups.push(
				{
					id: "tables",
					label: t("previewSheetPivotRibbonTables"),
					icon: Table2Icon,
					width: 168,
					priority: 5,
					content: (
						<>
							<RibbonButton
								label={t("previewSheetPivotDialogTitle")}
								icon={<Table2Icon />}
								text={t("previewSheetPivotInsert")}
								disabled={noCells || !formats}
								onClick={() => {
									requestPivot(model)
								}}
							/>
							<RibbonButton
								label={t("previewSheetFormatAsTable")}
								shortcut={keys("formatAsTable")}
								icon={<TableIcon />}
								text={t("previewSheetInsertTable")}
								disabled={noCells || commands.formatAsTable === undefined}
								onClick={commands.formatAsTable ?? (() => undefined)}
							/>
						</>
					)
				},
				{
					id: "charts",
					label: t("previewSheetRibbonCharts"),
					icon: ChartColumnIcon,
					width: 84,
					priority: 5,
					single: true,
					content: (
						<CommandMenu
							label={t("previewSheetChartInsertMenu")}
							icon={<ChartColumnIcon />}
							text={t("previewSheetChartInsert")}
							disabled={noCells}
							entries={SHEET_CHART_TYPES.map(type => ({
								label: t(type.key),
								run: () => {
									requestChart(model, type.value)
								}
							}))}
						/>
					)
				},
				{
					id: "illustrations",
					label: t("previewOfficeRibbonIllustrations"),
					icon: ImageIcon,
					width: 292,
					priority: 4,
					content: (
						<>
							<CommandMenu
								label={t("previewSheetRibbonPictures")}
								icon={<ImageIcon />}
								text={t("previewSheetRibbonPictures")}
								disabled={noCells || !objectsEditable(grid.layout)}
								entries={[
									{
										label: t("previewSheetObjectImageFromFile"),
										run: () => {
											requestImage(model, "file")
										}
									},
									{
										label: t("previewSheetObjectImageFromDrive"),
										run: () => {
											requestImage(model, "drive")
										}
									}
								]}
							/>
							<SheetShapesMenu
								disabled={noCells || !objectsEditable(grid.layout)}
								onPick={preset => {
									requestShape(model, preset)
								}}
							/>
							<RibbonButton
								label={t("previewSheetIcons")}
								icon={<SmileIcon />}
								text={t("previewSheetIcons")}
								disabled={noCells || !objectsEditable(grid.layout)}
								onClick={() => {
									requestIcons(model)
								}}
							/>
							<RibbonButton
								label={t("previewSheetTextBox")}
								icon={<TextCursorInputIcon />}
								text={t("previewSheetTextBox")}
								disabled={noCells || !objectsEditable(grid.layout)}
								onClick={() => {
									requestShape(model, "textBox")
								}}
							/>
							<CommandMenu
								label={t("previewSheetWordArt")}
								icon={<TypeIcon />}
								text={t("previewSheetWordArt")}
								disabled={noCells || !objectsEditable(grid.layout)}
								entries={WORDART_ENTRIES.map(entry => ({
									label: t(entry.key),
									run: () => {
										requestShape(model, `wordArt:${entry.style}`)
									}
								}))}
							/>
						</>
					)
				},
				{
					id: "filters",
					label: t("previewSheetRibbonFilters"),
					icon: ListFilterIcon,
					width: 150,
					priority: 3,
					content: (
						<>
							<RibbonButton
								label={t("previewSheetInsertSlicer")}
								icon={<ListFilterIcon />}
								text={t("previewSheetInsertSlicer")}
								disabled={noCells || !objectsEditable(grid.layout)}
								onClick={() => {
									requestSlicerInsert(model, "slicer")
								}}
							/>
							<RibbonButton
								label={t("previewSheetInsertTimeline")}
								icon={<CalendarRangeIcon />}
								text={t("previewSheetInsertTimeline")}
								disabled={noCells || !objectsEditable(grid.layout)}
								onClick={() => {
									requestSlicerInsert(model, "timeline")
								}}
							/>
						</>
					)
				},
				{
					id: "formControls",
					label: t("previewSheetFormControlsGroup"),
					icon: SquareCheckIcon,
					width: 90,
					priority: 2,
					single: true,
					content: (
						<CommandMenu
							label={t("previewSheetFormControlsMenu")}
							icon={<SquareCheckIcon />}
							text={t("previewSheetFormControlsMenu")}
							disabled={noCells || !objectsEditable(grid.layout)}
							entries={INSERTABLE_FORM_CONTROLS.map(kind => ({
								label: t(FORM_CONTROL_KEYS[kind]),
								run: () => {
									requestFormControl(model, kind)
								}
							}))}
						/>
					)
				},
				{
					id: "sparklines",
					label: t("previewSheetSparklinesGroup"),
					icon: ChartSplineIcon,
					width: 110,
					priority: 3,
					single: true,
					content: (
						<CommandMenu
							label={t("previewSheetSparklinesGroup")}
							icon={<ChartSplineIcon />}
							text={t("previewSheetSparklinesGroup")}
							disabled={noCells || !formats}
							entries={SPARKLINE_KINDS.map(entry => ({
								label: t(entry.key),
								run: () => {
									requestSparklines(model, entry.kind)
								}
							}))}
						/>
					)
				},
				{
					id: "links",
					label: t("previewOfficeRibbonLinks"),
					icon: LinkIcon,
					width: 70,
					priority: 3,
					single: true,
					content: (
						<RibbonButton
							label={t("previewSheetInsertLink")}
							icon={<LinkIcon />}
							text={t("previewSheetRibbonLink")}
							disabled={noCells}
							shortcut={keys("hyperlink")}
							onClick={() => {
								actions.shortcut("hyperlink")
							}}
						/>
					)
				},
				{
					id: "comments",
					label: t("previewOfficeRibbonComments"),
					icon: MessageSquarePlusIcon,
					width: 210,
					priority: 2,
					content: (
						<>
							<RibbonButton
								label={t("previewSheetCommentNew")}
								shortcut={keys("newComment")}
								icon={<MessageSquarePlusIcon />}
								text={t("previewSheetCommentNew")}
								disabled={commands.newComment === undefined}
								onClick={commands.newComment ?? (() => undefined)}
							/>
							<RibbonButton
								label={t("previewSheetInsertNote")}
								icon={<StickyNoteIcon />}
								text={t("previewSheetInsertNote")}
								disabled={noCells}
								shortcut={keys("note")}
								onClick={() => {
									actions.shortcut("note")
								}}
							/>
						</>
					)
				}
			)
			break
		case "pageLayout":
			if (commands.pageLayout !== undefined) {
				groups.push({
					id: "pageSetup",
					label: t("previewSheetPageSetup"),
					icon: FileTextIcon,
					width: 640,
					priority: 4,
					content: (
						<PageLayoutControls
							model={model}
							grid={grid}
							commands={commands.pageLayout}
							disabled={disabled}
						/>
					)
				})
			}

			break
		case "formulas": {
			const tools = commands.formulaTools
			const insertFunction = tools?.insertFunction
			const pickFunction = (name: string) => () => {
				requestInsertFunction(model, name)
			}
			const categoryEntries = (category: FunctionCategory): MenuEntry[] =>
				listedFunctions(category, "").map(entry => ({ label: entry.name, run: pickFunction(entry.name) }))

			groups.push({
				id: "functionLibrary",
				label: t("previewSheetFunctionLibraryGroup"),
				icon: SquareFunctionIcon,
				width: BUTTON + (LIBRARY_CATEGORIES.length + 1) * MENU + 80,
				priority: 3,
				content: (
					<>
						<RibbonButton
							label={t("previewSheetInsertFunction")}
							icon={<SquareFunctionIcon />}
							text={t("previewSheetInsertFunction")}
							shortcut={keys("insertFunction")}
							disabled={noCells || insertFunction === undefined}
							onClick={() => {
								insertFunction?.()
							}}
						/>
						{LIBRARY_CATEGORIES.map(category => {
							const label = t(
								FUNCTION_CATEGORIES.find(item => item.category === category)?.key ?? "previewSheetFunctionCategoryAll"
							)

							return (
								<CommandMenu
									key={category}
									label={label}
									icon={<LibraryIcon />}
									text={label}
									disabled={noCells || insertFunction === undefined}
									entries={categoryEntries(category)}
								/>
							)
						})}
						<CommandMenu
							label={t("previewSheetMoreFunctions")}
							icon={<LibraryIcon />}
							text={t("previewSheetMoreFunctions")}
							disabled={noCells || insertFunction === undefined}
							entries={[]}
						>
							{FUNCTION_CATEGORIES.filter(item => !LIBRARY_CATEGORIES.includes(item.category)).map(item => (
								<DropdownMenuSub key={item.category}>
									<DropdownMenuSubTrigger>{t(item.key)}</DropdownMenuSubTrigger>
									<DropdownMenuSubContent data-preview-surface>
										{categoryEntries(item.category).map(entry => (
											<DropdownMenuItem
												key={entry.label}
												onClick={entry.run}
											>
												{entry.label}
											</DropdownMenuItem>
										))}
									</DropdownMenuSubContent>
								</DropdownMenuSub>
							))}
						</CommandMenu>
					</>
				)
			})
			groups.push({
				id: "definedNames",
				label: t("previewSheetNamesRibbonGroup"),
				icon: TagsIcon,
				width: 380,
				priority: 4,
				content: (
					<>
						<RibbonButton
							label={t("previewSheetNamesManager")}
							icon={<TagsIcon />}
							text={t("previewSheetNamesManager")}
							disabled={disabled}
							onClick={() => {
								requestNameDialog(model, "manager")
							}}
						/>
						<RibbonButton
							label={t("previewSheetNamesDefine")}
							icon={<TagPlusIcon />}
							text={t("previewSheetNamesDefine")}
							disabled={noCells}
							onClick={() => {
								requestNameDialog(model, "define")
							}}
						/>
						<RibbonButton
							label={t("previewSheetNamesFromSelection")}
							icon={<ListPlusIcon />}
							text={t("previewSheetNamesFromSelection")}
							disabled={noCells}
							onClick={() => {
								requestNameDialog(model, "fromSelection")
							}}
						/>
					</>
				)
			})
			groups.push({
				id: "formulaAuditing",
				label: t("previewSheetFormulaAuditingGroup"),
				icon: ArrowRightFromLineIcon,
				width: 640,
				priority: 3,
				content: (
					<>
						<RibbonButton
							label={t("previewSheetTracePrecedents")}
							icon={<ArrowRightToLineIcon />}
							text={t("previewSheetTracePrecedents")}
							shortcut={keys("tracePrecedents")}
							disabled={tools?.tracePrecedents === undefined}
							onClick={() => {
								tools?.tracePrecedents?.()
							}}
						/>
						<RibbonButton
							label={t("previewSheetTraceDependents")}
							icon={<ArrowRightFromLineIcon />}
							text={t("previewSheetTraceDependents")}
							shortcut={keys("traceDependents")}
							disabled={tools?.traceDependents === undefined}
							onClick={() => {
								tools?.traceDependents?.()
							}}
						/>
						<RibbonButton
							label={t("previewSheetRemoveArrows")}
							icon={<EraserIcon />}
							text={t("previewSheetRemoveArrows")}
							shortcut={keys("removeArrows")}
							disabled={tools?.removeArrows === undefined}
							onClick={() => {
								tools?.removeArrows?.()
							}}
						/>
						<RibbonButton
							label={t("previewSheetRibbonShowFormulas")}
							icon={<CodeIcon />}
							text={t("previewSheetRibbonShowFormulas")}
							pressed={grid.showFormulas}
							shortcut={keys("showFormulas")}
							onClick={() => {
								model.setShowFormulas(!grid.showFormulas)
							}}
						/>
						<RibbonButton
							label={t("previewSheetErrorChecking")}
							icon={<TriangleAlertIcon />}
							text={t("previewSheetErrorChecking")}
							shortcut={keys("errorChecking")}
							disabled={tools?.errorChecking === undefined}
							onClick={() => {
								tools?.errorChecking?.()
							}}
						/>
					</>
				)
			})
			groups.push({
				id: "calculation",
				label: t("previewSheetCalculationGroup"),
				icon: CalculatorIcon,
				width: 520,
				priority: 3,
				content: (
					<>
						<CommandMenu
							label={t("previewSheetCalculationOptions")}
							icon={<Settings2Icon />}
							text={t("previewSheetCalculationOptions")}
							disabled={disabled}
							entries={CALC_MODES.filter(mode => ods !== true || mode.mode !== "autoNoTable").map(mode => ({
								label: t(mode.label),
								checked: (calculation?.mode ?? "auto") === mode.mode,
								run: () => {
									command({ type: "calc.mode", mode: mode.mode })
								}
							}))}
						/>
						<RibbonButton
							label={t("previewSheetPrecisionAsDisplayed")}
							icon={<EyeIcon />}
							text={t("previewSheetPrecisionAsDisplayed")}
							pressed={calculation?.displayedPrecision === true}
							disabled={disabled}
							onClick={() => {
								command({ type: "calc.precision", displayed: calculation?.displayedPrecision !== true })
							}}
						/>
						<RibbonButton
							label={t("previewSheetCalculateNow")}
							icon={<CalculatorIcon />}
							text={t("previewSheetCalculateNow")}
							shortcut={keys("calculateNow")}
							disabled={disabled}
							onClick={() => {
								command({ type: "calc.now" })
							}}
						/>
						<RibbonButton
							label={t("previewSheetCalculateSheet")}
							icon={<SheetIcon />}
							text={t("previewSheetCalculateSheet")}
							shortcut={keys("calculateSheet")}
							disabled={noCells}
							onClick={() => {
								command({ type: "calc.now", sheet: grid.sheet })
							}}
						/>
					</>
				)
			})
			break
		}
		case "data":
			groups.push({
				id: "sortFilter",
				label: t("previewSheetRibbonSortFilter"),
				icon: FilterIcon,
				width: 2 * BUTTON + 64 + (formats ? 4 * BUTTON : 0),
				priority: 4,
				content: (
					<>
						<RibbonButton
							label={t("previewSheetSortAscending")}
							shortcut={keys("sortAscending")}
							icon={<ArrowDownAZIcon />}
							disabled={noCells}
							onClick={() => {
								void quickSort(model, false).then(oneRange)
							}}
						/>
						<RibbonButton
							label={t("previewSheetSortDescending")}
							shortcut={keys("sortDescending")}
							icon={<ArrowDownZAIcon />}
							disabled={noCells}
							onClick={() => {
								void quickSort(model, true).then(oneRange)
							}}
						/>
						<RibbonButton
							label={t("previewSheetSortCustom")}
							icon={<ArrowDownAZIcon />}
							text={t("previewSheetRibbonCustomSort")}
							disabled={noCells}
							onClick={() => {
								void openCustomSort(model).then(oneRange)
							}}
						/>
						{formats ? (
							<>
								<RibbonButton
									label={t("previewSheetFilter")}
									icon={<FilterIcon />}
									pressed={filterOn}
									disabled={noCells}
									shortcut={keys("filter")}
									onClick={() => {
										void toggleFilter(model).then(oneRange)
									}}
								/>
								<RibbonButton
									label={t("previewSheetFilterClearAll")}
									shortcut={keys("clearFilters")}
									icon={<FilterXIcon />}
									disabled={noCells || !filtered}
									onClick={() => {
										clearFilters(model)
									}}
								/>
								<RibbonButton
									label={t("previewSheetFilterReapply")}
									shortcut={keys("reapplyFilter")}
									icon={<RefreshCwIcon />}
									disabled={noCells || !filtered}
									onClick={() => {
										reapplyFilters(model)
									}}
								/>
								<RibbonButton
									label={t("previewSheetAdvancedFilter")}
									icon={<ListFilterIcon />}
									disabled={commands.advancedFilter === undefined}
									onClick={commands.advancedFilter ?? (() => undefined)}
								/>
							</>
						) : null}
					</>
				)
			})

			if (formats) {
				groups.push({
					id: "outline",
					label: t("previewSheetRibbonOutline"),
					icon: GroupIcon,
					width: 2 * MENU + 3 * BUTTON,
					priority: 2,
					content: (
						<>
							<CommandMenu
								label={t("previewSheetRibbonGroup")}
								icon={<GroupIcon />}
								disabled={noCells}
								shortcut={keys("groupOutline")}
								entries={[
									{
										label: t("previewSheetRibbonGroupRows"),
										run: () => {
											outline("group", "rows")
										}
									},
									{
										label: t("previewSheetRibbonGroupColumns"),
										run: () => {
											outline("group", "cols")
										}
									},
									null,
									{
										label: t("previewSheetRibbonAutoOutline"),
										run: () => {
											sheetOutline("auto")
										}
									}
								]}
							/>
							<CommandMenu
								label={t("previewSheetRibbonUngroup")}
								icon={<UngroupIcon />}
								disabled={noCells}
								shortcut={keys("ungroupOutline")}
								entries={[
									{
										label: t("previewSheetRibbonUngroupRows"),
										run: () => {
											outline("ungroup", "rows")
										}
									},
									{
										label: t("previewSheetRibbonUngroupColumns"),
										run: () => {
											outline("ungroup", "cols")
										}
									},
									null,
									{
										label: t("previewSheetRibbonClearOutline"),
										run: () => {
											sheetOutline("clear")
										}
									}
								]}
							/>
							<RibbonButton
								label={t("previewSheetRibbonShowDetail")}
								icon={<SquarePlusIcon />}
								disabled={noCells}
								onClick={() => {
									detail("showDetail")
								}}
							/>
							<RibbonButton
								label={t("previewSheetRibbonHideDetail")}
								icon={<SquareMinusIcon />}
								disabled={noCells}
								onClick={() => {
									detail("hideDetail")
								}}
							/>
							<RibbonButton
								label={t("previewSheetSubtotal")}
								icon={<SigmaIcon />}
								disabled={commands.subtotal === undefined}
								onClick={commands.subtotal ?? (() => undefined)}
							/>
						</>
					)
				})
			}

			groups.push({
				id: "dataTools",
				label: t("previewSheetRibbonDataTools"),
				icon: ListChecksIcon,
				width: (formats ? 140 + MENU : 0) + 3 * BUTTON,
				priority: 3,
				content: (
					<>
						<RibbonButton
							label={t("previewSheetTextToColumns")}
							shortcut={keys("textToColumns")}
							icon={<TableColumnsSplitIcon />}
							disabled={commands.textToColumns === undefined}
							onClick={commands.textToColumns ?? (() => undefined)}
						/>
						<RibbonButton
							label={t("previewSheetRemoveDuplicates")}
							shortcut={keys("removeDuplicates")}
							icon={<CopyXIcon />}
							disabled={commands.removeDuplicates === undefined}
							onClick={commands.removeDuplicates ?? (() => undefined)}
						/>
						<RibbonButton
							label={t("previewSheetFlashFill")}
							shortcut={keys("flashFill")}
							icon={<ZapIcon />}
							disabled={commands.flashFill === undefined}
							onClick={commands.flashFill ?? (() => undefined)}
						/>
						{formats ? (
							<RibbonButton
								label={t("previewSheetConsolidate")}
								icon={<CombineIcon />}
								disabled={commands.consolidate === undefined}
								onClick={commands.consolidate ?? (() => undefined)}
							/>
						) : null}
						{formats ? (
							<CommandMenu
								label={t("previewSheetDataValidationTitle")}
								icon={<ListChecksIcon />}
								text={t("previewSheetDataValidationTitle")}
								disabled={commands.dataValidation === undefined && commands.validationCircles === undefined}
								entries={[
									{
										label: t("previewSheetDataValidation"),
										shortcut: keys("dataValidation"),
										disabled: commands.dataValidation === undefined,
										run: commands.dataValidation ?? (() => undefined)
									},
									{
										label: t("previewSheetCircleInvalidData"),
										disabled: commands.validationCircles === undefined,
										run: commands.validationCircles?.circle ?? (() => undefined)
									},
									{
										label: t("previewSheetClearValidationCircles"),
										disabled: commands.validationCircles?.clear === undefined,
										run: commands.validationCircles?.clear ?? (() => undefined)
									}
								]}
							/>
						) : null}
					</>
				)
			})

			if (formats) {
				const whatIf = commands.whatIf

				groups.push({
					id: "forecast",
					label: t("previewSheetRibbonForecast"),
					icon: TrendingUpIcon,
					width: 110,
					priority: 2,
					single: true,
					content: (
						<CommandMenu
							label={t("previewSheetWhatIf")}
							icon={<TrendingUpIcon />}
							text={t("previewSheetWhatIf")}
							disabled={whatIf === undefined}
							entries={[
								{
									label: t("previewSheetScenarioManager"),
									disabled: whatIf?.scenarios !== true,
									run: () => {
										whatIf?.run("scenarios")
									}
								},
								{
									label: t("previewSheetGoalSeek"),
									run: () => {
										whatIf?.run("goalSeek")
									}
								},
								{
									label: t("previewSheetDataTable"),
									disabled: whatIf?.dataTable !== true,
									run: () => {
										whatIf?.run("dataTable")
									}
								}
							]}
						/>
					)
				})
				groups.push({
					id: "connections",
					label: t("previewSheetRibbonConnections"),
					icon: Link2Icon,
					width: 90,
					priority: 2,
					single: true,
					content: (
						<RibbonButton
							label={t("previewSheetEditLinks")}
							icon={<Link2Icon />}
							text={t("previewSheetEditLinks")}
							disabled={commands.editLinks === undefined}
							onClick={commands.editLinks ?? (() => undefined)}
						/>
					)
				})
			}

			break
		case "review": {
			const note = commands.note

			groups.push(
				{
					id: "proofing",
					label: t("previewSheetRibbonProofing"),
					icon: SpellCheckIcon,
					width: 100,
					priority: 4,
					single: true,
					content: (
						<RibbonButton
							label={t("previewSheetSpelling")}
							shortcut={keys("spelling")}
							icon={<SpellCheckIcon />}
							text={t("previewSheetSpelling")}
							disabled={commands.spelling === undefined}
							onClick={commands.spelling ?? (() => undefined)}
						/>
					)
				},
				{
					id: "comments",
					label: t("previewOfficeRibbonComments"),
					icon: MessageSquarePlusIcon,
					width: 124,
					priority: 4,
					single: true,
					content: (
						<RibbonButton
							label={t("previewSheetCommentNew")}
							shortcut={keys("newComment")}
							icon={<MessageSquarePlusIcon />}
							text={t("previewSheetCommentNew")}
							disabled={commands.newComment === undefined}
							onClick={commands.newComment ?? (() => undefined)}
						/>
					)
				},
				{
					id: "notes",
					label: t("previewSheetRibbonNotes"),
					icon: StickyNoteIcon,
					width: 110 + 2 * BUTTON,
					priority: 3,
					contentKey: String(note?.exists === true),
					content: (
						<>
							<RibbonButton
								label={t(note?.exists === true ? "previewSheetNoteEdit" : "previewSheetNoteInsert")}
								icon={note?.exists === true ? <PencilIcon /> : <StickyNoteIcon />}
								text={t(note?.exists === true ? "previewSheetNoteEdit" : "previewSheetNoteInsert")}
								disabled={note === undefined}
								shortcut={keys("note")}
								onClick={() => {
									actions.shortcut("note")
								}}
							/>
							<RibbonButton
								label={t(note?.shown === true ? "previewSheetNoteHide" : "previewSheetNoteShow")}
								icon={<CaptionsIcon />}
								pressed={note?.exists === true ? note.shown : undefined}
								disabled={note?.exists !== true}
								onClick={note?.toggle ?? (() => undefined)}
							/>
							<RibbonButton
								label={t("previewSheetRibbonDeleteNote")}
								icon={<Trash2Icon />}
								disabled={note?.exists !== true}
								onClick={note?.remove ?? (() => undefined)}
							/>
						</>
					)
				},
				{
					id: "protect",
					label: t("previewSheetRibbonProtect"),
					icon: ShieldCheckIcon,
					width: 290,
					priority: 2,
					contentKey: `${String(sheetProtected)} ${String(structureLocked)}`,
					content: (
						<>
							<RibbonButton
								label={t(sheetProtected ? "previewSheetUnprotect" : "previewSheetProtect")}
								icon={<ShieldCheckIcon />}
								text={t(sheetProtected ? "previewSheetUnprotect" : "previewSheetProtect")}
								disabled={disabled}
								onClick={() => {
									requestSheetTab(model, "protectSheet")
								}}
							/>
							<RibbonButton
								label={t(structureLocked ? "previewSheetUnprotectWorkbook" : "previewSheetProtectWorkbook")}
								icon={<ShieldCheckIcon />}
								text={t(structureLocked ? "previewSheetUnprotectWorkbook" : "previewSheetProtectWorkbook")}
								disabled={disabled}
								onClick={() => {
									requestSheetTab(model, "protectWorkbook")
								}}
							/>
						</>
					)
				}
			)
			break
		}
		case "view":
			if (formats) {
				groups.push({
					id: "window",
					label: t("previewSheetRibbonWindow"),
					icon: SnowflakeIcon,
					width: MENU + BUTTON,
					priority: 4,
					content: (
						<>
							<FreezeMenu
								grid={grid}
								disabled={noCells}
								onFreeze={actions.freeze}
								origin={actions.freezeOrigin}
							/>
							<RibbonButton
								label={t("previewSheetSplit")}
								icon={<Columns2Icon />}
								pressed={(grid.layout?.split ?? null) !== null}
								disabled={noCells}
								onClick={actions.split}
							/>
						</>
					)
				})
			}

			if (commands.pageBreakPreview !== undefined) {
				const preview = commands.pageBreakPreview

				groups.push({
					id: "workbookViews",
					label: t("previewSheetRibbonWorkbookViews"),
					icon: ScissorsLineDashedIcon,
					width: 150,
					priority: 2,
					single: true,
					content: (
						<RibbonButton
							label={t("previewSheetPageBreakPreview")}
							icon={<ScissorsLineDashedIcon />}
							text={t("previewSheetPageBreakPreview")}
							pressed={preview.shown}
							onClick={preview.toggle}
						/>
					)
				})
			}

			groups.push(zoomGroup)

			{
				// Gridlines and headings are the sheet's (a workbook's view, a text file's session); the formula bar the app's.
				const gridLines = grid.layout?.gridLines ?? true
				const headings = grid.layout?.headings ?? true
				const showDisabled = formats && noCells
				const show = (patch: { readonly gridLines?: boolean; readonly headings?: boolean }): void => {
					void model.intent()
					void model.command({ type: "view.show", sheet: grid.sheet, ...patch })
				}

				groups.push({
					id: "show",
					label: t("previewOfficeRibbonShow"),
					icon: Grid3x3Icon,
					width: (formats ? 130 : 0) + 3 * BUTTON,
					priority: 2,
					content: (
						<>
							{formats ? (
								<RibbonButton
									label={t("previewSheetRibbonShowFormulas")}
									icon={<CodeIcon />}
									text={t("previewSheetRibbonShowFormulas")}
									pressed={grid.showFormulas}
									shortcut={keys("showFormulas")}
									onClick={() => {
										model.setShowFormulas(!grid.showFormulas)
									}}
								/>
							) : null}
							<RibbonButton
								label={t("previewSheetRibbonShowGridlines")}
								icon={<Grid3x3Icon />}
								pressed={gridLines}
								disabled={showDisabled}
								onClick={() => {
									show({ gridLines: !gridLines })
								}}
							/>
							<RibbonButton
								label={t("previewSheetRibbonShowHeadings")}
								icon={<HashIcon />}
								pressed={headings}
								disabled={showDisabled}
								onClick={() => {
									show({ headings: !headings })
								}}
							/>
							<RibbonButton
								label={t("previewSheetRibbonShowFormulaBar")}
								icon={<PanelTopIcon />}
								pressed={formulaBarShown}
								onClick={() => {
									setFormulaBarShown(!formulaBarShown)
								}}
							/>
						</>
					)
				})
			}

			break
		case "object": {
			const object = commands.object

			if (object !== undefined) {
				groups.push({
					id: "object",
					label: t(object.chart ? "previewSheetRibbonTabChart" : "previewSheetRibbonTabPicture"),
					icon: object.chart ? ChartColumnIcon : ImageIcon,
					width: (commands.editChart === undefined ? 0 : 110) + 2 * BUTTON,
					priority: 3,
					content: (
						<>
							{commands.editChart === undefined ? null : (
								<RibbonButton
									label={t("previewSheetChartEdit")}
									icon={<ChartColumnIcon />}
									text={t("previewSheetChartEdit")}
									onClick={commands.editChart}
								/>
							)}
							<RibbonButton
								label={t("previewSheetObjectAltText")}
								icon={<CaptionsIcon />}
								disabled={object.altText === undefined}
								onClick={object.altText ?? (() => undefined)}
							/>
							<RibbonButton
								label={t("previewSheetObjectDelete")}
								icon={<Trash2Icon />}
								disabled={object.remove === undefined}
								onClick={object.remove ?? (() => undefined)}
							/>
						</>
					)
				})
			}

			break
		}
	}

	return (
		<>
			<OfficeRibbon
				label={t("previewOfficeRibbon")}
				commandsLabel={t("previewOfficeRibbonCommands")}
				tabs={tabs}
				tab={tab}
				onTab={setSelected}
				file={file}
				status={
					<>
						{status}
						<Tooltip>
							<TooltipTrigger
								render={
									<Button
										variant="ghost"
										size="xs"
										aria-label={t("previewSheetRibbonZoomReset", { percent })}
										className="w-12 shrink-0 px-0 text-muted-foreground tabular-nums max-sm:hidden"
										onMouseDown={keepFocus}
										onClick={() => {
											zoomTo(100)
										}}
									>
										{t("previewSheetRibbonZoomLevel", { percent })}
									</Button>
								}
							/>
							<TooltipContent>{t("previewSheetRibbonZoom100")}</TooltipContent>
						</Tooltip>
					</>
				}
				groups={viewOnly === true ? groups.filter(group => VIEW_ONLY_GROUPS.has(group.id)) : groups}
			/>
			{formats && cell !== undefined ? (
				<FormatCellsDialog
					open={dialogOpen}
					numFmt={cell.format.numFmt}
					sample={cell.sample}
					date1904={model.date1904}
					ods={ods === true}
					look={lookOf(cell.format, cell)}
					theme={theme}
					onOpenChange={setDialogOpen}
					onApply={onFormat}
				/>
			) : null}
		</>
	)
}
