import { useEffect, useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import { EllipsisIcon, PaletteIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react"
import type { SheetCellStyleEntry } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { cn } from "@filen/shared"
import { FormDialog } from "@/components/dialogs/formDialog"
import { Button } from "@/components/ui/button"
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { useGridFields } from "@/features/spreadsheet/hooks/useGridFields"
import {
	filterStyles,
	groupedStyles,
	newStyleName,
	redefinable,
	styleNameProblem,
	styleSwatchCss
} from "@/features/spreadsheet/toolbar/cellStyles.logic"
import { setCellStylesPaneOpen, useCellStylesPaneOpen } from "@/features/spreadsheet/toolbar/cellStylesState"

// Excel's Home > Cell Styles gallery and Calc's Styles sidebar: the workbook's named styles and Excel's built-in ones,
// each shown in its own look; a press applies one to the selection, New cell style makes one from the active cell,
// and the pane's menu redefines one to match it.

const LIST_FIELDS = ["sheet", "selection", "state"] as const

interface StyleList {
	readonly styles: readonly SheetCellStyleEntry[]
	readonly current: string | null
}

// The styles and the active cell's, asked while `wanted` and again when the active cell or the workbook changes.
function useCellStyleList(model: SheetGridModel, wanted: boolean): StyleList | undefined {
	const grid = useGridFields(model, LIST_FIELDS)
	const { sheet } = grid
	const { row, col } = grid.selection.active
	const version = grid.state.version
	const [list, setList] = useState<StyleList | undefined>(undefined)

	useEffect(() => {
		if (!wanted) {
			return undefined
		}

		let live = true

		model.session.query("cellStyle.list", { sheet, row, col }).then(
			result => {
				if (live) {
					setList(result)
				}
			},
			() => undefined
		)

		return () => {
			live = false
		}
	}, [model, sheet, row, col, version, wanted])

	return wanted ? list : undefined
}

function applyStyle(model: SheetGridModel, name: string): void {
	const { sheet, selection } = model.getSnapshot()

	void model.intent()
	void model.command({ type: "cellStyle.apply", sheet, ranges: selection.ranges, name })
}

function defineStyle(model: SheetGridModel, name: string): void {
	const { sheet, selection } = model.getSnapshot()

	void model.intent()
	void model.command({ type: "cellStyle.define", sheet, row: selection.active.row, col: selection.active.col, name })
}

// A style's name in its look.
function StyleSwatch({ style, className }: { style: SheetCellStyleEntry; className?: string }) {
	return (
		<span
			className={cn("block truncate rounded-sm px-1.5 py-0.5 leading-5", className)}
			style={styleSwatchCss(style.look)}
		>
			{style.name}
		</span>
	)
}

// The ribbon's Cell Styles gallery.
export function CellStylesMenu({ model, disabled }: { model: SheetGridModel; disabled: boolean }) {
	const { t } = useTranslation("preview")
	const [open, setOpen] = useState(false)
	const [creating, setCreating] = useState(false)
	const list = useCellStyleList(model, (open || creating) && !disabled)
	const paneOpen = useCellStylesPaneOpen(model)

	return (
		<>
			<DropdownMenu
				open={open}
				onOpenChange={setOpen}
			>
				<RibbonMenuTrigger
					label={t("previewSheetCellStyles")}
					icon={<PaletteIcon />}
					text={t("previewSheetCellStyles")}
					disabled={disabled}
				/>
				<DropdownMenuContent
					data-preview-surface
					className="max-h-[min(32rem,70vh)] w-[min(36rem,90vw)] overflow-y-auto"
				>
					{groupedStyles(list?.styles ?? []).map(section => (
						<DropdownMenuGroup key={section.group}>
							<DropdownMenuLabel>{t(section.key)}</DropdownMenuLabel>
							<div className="grid grid-cols-3 gap-1 px-1 pb-1 sm:grid-cols-6">
								{section.styles.map((style, index) => (
									<DropdownMenuItem
										key={`${style.name}:${String(index)}`}
										title={style.name}
										className={cn("min-w-0 p-0.5", list?.current === style.name && "ring-2 ring-ring")}
										onClick={() => {
											applyStyle(model, style.name)
										}}
									>
										<StyleSwatch
											style={style}
											className="w-full"
										/>
									</DropdownMenuItem>
								))}
							</div>
						</DropdownMenuGroup>
					))}
					<DropdownMenuSeparator />
					<DropdownMenuItem
						disabled={list === undefined}
						onClick={() => {
							setCreating(true)
						}}
					>
						<PlusIcon />
						{t("previewSheetCellStylesNew")}
					</DropdownMenuItem>
					<DropdownMenuCheckboxItem
						checked={paneOpen}
						closeOnClick
						onCheckedChange={checked => {
							setCellStylesPaneOpen(model, checked)
						}}
					>
						{t("previewSheetCellStylesShowPane")}
					</DropdownMenuCheckboxItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<NewCellStyleDialog
				open={creating && list !== undefined}
				styles={list?.styles ?? []}
				onClose={() => {
					setCreating(false)
				}}
				onCreate={name => {
					defineStyle(model, name)
					setCreating(false)
				}}
			/>
		</>
	)
}

// Excel's Style dialog for a new style by example: its name (a style's own refused).
function NewCellStyleDialog({
	open,
	styles,
	onClose,
	onCreate
}: {
	open: boolean
	styles: readonly SheetCellStyleEntry[]
	onClose: () => void
	onCreate: (name: string) => void
}) {
	const { t } = useTranslation(["preview", "common"])

	return (
		<FormDialog
			open={open}
			pending={false}
			title={t("previewSheetCellStyleNewTitle")}
			description={t("previewSheetCellStyleNewBody")}
			submitLabel={t("previewSheetCellStyleCreate")}
			cancelLabel={t("common:cancel")}
			canSubmit={open}
			onOpenChange={next => {
				if (!next) {
					onClose()
				}
			}}
			onSubmit={(event: SubmitEvent) => {
				event.preventDefault()

				const name = new FormData(event.currentTarget as HTMLFormElement).get("name")

				if (typeof name === "string" && styleNameProblem(name, styles) === null) {
					onCreate(name.trim())
				}
			}}
		>
			{open ? <NewStyleName styles={styles} /> : null}
		</FormDialog>
	)
}

// Mounted per opening, so it starts from the suggested name each time.
function NewStyleName({ styles }: { styles: readonly SheetCellStyleEntry[] }) {
	const { t } = useTranslation("preview")
	const [name, setName] = useState(() => newStyleName(styles, number => t("previewSheetCellStyleNameDefault", { number })))
	const problem = styleNameProblem(name, styles)

	return (
		<FieldGroup>
			<Field data-invalid={problem === "taken" || problem === "tooLong" || problem === "unwritable" ? true : undefined}>
				<FieldLabel htmlFor="sheet-cell-style-name">{t("previewSheetCellStyleName")}</FieldLabel>
				<Input
					id="sheet-cell-style-name"
					name="name"
					value={name}
					autoFocus
					autoComplete="off"
					className="leading-5"
					onChange={event => {
						setName(event.target.value)
					}}
				/>
				{problem === "taken" ? <FieldError>{t("previewSheetCellStyleNameTaken")}</FieldError> : null}
				{problem === "tooLong" ? <FieldError>{t("previewSheetCellStyleNameTooLong")}</FieldError> : null}
				{problem === "unwritable" ? <FieldError>{t("previewSheetCellStyleNameInvalid")}</FieldError> : null}
			</Field>
		</FieldGroup>
	)
}

// The Styles pane beside the grid: every style filtered by name, the active cell's marked.
export function CellStylesPane({ model, canEdit, onClose }: { model: SheetGridModel; canEdit: boolean; onClose: () => void }) {
	const { t } = useTranslation("preview")
	const list = useCellStyleList(model, true)
	const [query, setQuery] = useState("")
	const [creating, setCreating] = useState(false)
	const styles = list?.styles ?? []
	const shown = filterStyles(styles, query)

	return (
		<aside
			aria-label={t("previewSheetCellStyles")}
			data-preview-surface
			className="flex h-full flex-col bg-background"
		>
			<div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2">
				<h2 className="text-sm font-semibold">{t("previewSheetCellStyles")}</h2>
				<TooltipIconButton
					label={t("previewSheetCellStylesPaneClose")}
					onClick={onClose}
				>
					<XIcon />
				</TooltipIconButton>
			</div>
			<div className="relative flex shrink-0 items-center px-3 py-2">
				<SearchIcon
					aria-hidden
					className="pointer-events-none absolute left-5 size-3.5 text-muted-foreground"
				/>
				<Input
					type="search"
					aria-label={t("previewSheetCellStylesFilter")}
					placeholder={t("previewSheetCellStylesFilter")}
					value={query}
					className="pl-7 leading-5"
					onChange={event => {
						setQuery(event.target.value)
					}}
				/>
			</div>
			<ul
				aria-label={t("previewSheetCellStyles")}
				className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2"
			>
				{list !== undefined && shown.length === 0 ? (
					<li className="px-2 py-1.5 text-sm text-muted-foreground">{t("previewSheetCellStylesNone")}</li>
				) : null}
				{shown.map((style, index) => (
					<CellStyleRow
						key={`${style.name}:${String(index)}`}
						style={style}
						current={list?.current === style.name}
						canEdit={canEdit}
						onApply={() => {
							applyStyle(model, style.name)
						}}
						onUpdate={() => {
							defineStyle(model, style.name)
						}}
					/>
				))}
			</ul>
			<div className="shrink-0 border-t px-3 py-2">
				<Button
					variant="outline"
					size="sm"
					className="w-full"
					disabled={!canEdit || list === undefined}
					onClick={() => {
						setCreating(true)
					}}
				>
					<PlusIcon data-icon="inline-start" />
					{t("previewSheetCellStylesNew")}
				</Button>
			</div>
			<NewCellStyleDialog
				open={creating}
				styles={styles}
				onClose={() => {
					setCreating(false)
				}}
				onCreate={name => {
					defineStyle(model, name)
					setCreating(false)
				}}
			/>
		</aside>
	)
}

function CellStyleRow({
	style,
	current,
	canEdit,
	onApply,
	onUpdate
}: {
	style: SheetCellStyleEntry
	current: boolean
	canEdit: boolean
	onApply: () => void
	onUpdate: () => void
}) {
	const { t } = useTranslation("preview")

	return (
		<li className={cn("group flex items-center gap-1 rounded-md", current && "bg-accent")}>
			<button
				type="button"
				aria-current={current ? "true" : undefined}
				disabled={!canEdit}
				className="flex min-w-0 flex-1 items-center rounded-md px-1 py-1 text-left text-sm hover:bg-muted disabled:opacity-50"
				onClick={onApply}
			>
				<StyleSwatch style={style} />
			</button>
			{redefinable(style) ? (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={t("previewSheetCellStyleActions", { name: style.name })}
								disabled={!canEdit}
								className="shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100"
							/>
						}
					>
						<EllipsisIcon />
					</DropdownMenuTrigger>
					<DropdownMenuContent data-preview-surface>
						<DropdownMenuItem onClick={onUpdate}>{t("previewSheetCellStyleUpdate")}</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
		</li>
	)
}
