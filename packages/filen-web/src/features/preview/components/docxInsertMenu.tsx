import { useState } from "react"
import { useTranslation } from "react-i18next"
import {
	ArrowLeftRightIcon,
	BaselineIcon,
	ChartColumnIcon,
	HashIcon,
	ImageIcon,
	NetworkIcon,
	SeparatorHorizontalIcon,
	ShapesIcon,
	SquareCheckIcon,
	TableIcon
} from "lucide-react"
import { DOCX_SHAPE_GALLERY, type DocxSectionBreak, type DocxShapeGalleryGroup } from "@filen/office/core/docx/edit"
import { INSERT_CHART_TYPES } from "@filen/office/core/presentation"
import { SMARTART_LAYOUTS, type SmartArtCategory } from "@filen/office/core/smartart"
import { docxSmartArtPreview } from "@filen/office/react/docx"
import { cn } from "@filen/shared"
import { TABLE_GRID, useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import {
	commandEntry,
	commandOff,
	slotCommand,
	variantEntries,
	type DocxCommandProps
} from "@/features/preview/components/docxRibbon.logic"
import { DocxCommandMenu } from "@/features/preview/components/docxRibbonControls"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { ShapeThumbnail } from "@/features/office/components/shapeGallery"
import { SHAPE_GROUP_KEYS, SHAPE_PRESET_LABELS } from "@/features/office/lib/shapeGallery"
import { CHART_ICONS, sampleCells } from "@/features/presentation/components/ribbon/insertCharts"
import {
	SMARTART_CATEGORY_KEYS,
	SmartArtPreviewCanvas,
	useSmartArtPreviews
} from "@/features/presentation/components/ribbon/insertSmartArt"
import { typeKey } from "@/features/spreadsheet/charts/chartPanel.logic"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator
} from "@/components/ui/dropdown-menu"
import type { PreviewKey } from "@/lib/i18n"

// The Word ribbon's Insert, Layout and References dropdowns (docxRibbonGroups.tsx places them): tables, pictures,
// shapes, WordArt, SmartArt, charts, page numbers, form controls, breaks and converting notes. Items needing input ask for it through the input channel
// (the dialogs in docxInsertDialogs.tsx, the picture sources in docxImageInsert.tsx).

// Insert ▸ Table: a grid of sizes to click.
function TableGrid({ disabled, onPick }: { disabled: boolean; onPick: (cols: number, rows: number) => void }) {
	const { t } = useTranslation("preview")
	const [hover, setHover] = useState<{ cols: number; rows: number } | null>(null)

	return (
		<div className="flex flex-col gap-1 p-1">
			<div
				className="grid gap-0.5"
				style={{ gridTemplateColumns: `repeat(${String(TABLE_GRID.cols)}, 1rem)` }}
				onPointerLeave={() => {
					setHover(null)
				}}
			>
				{Array.from({ length: TABLE_GRID.rows * TABLE_GRID.cols }, (_, index) => {
					const cols = (index % TABLE_GRID.cols) + 1
					const rows = Math.floor(index / TABLE_GRID.cols) + 1
					const lit = hover !== null && cols <= hover.cols && rows <= hover.rows

					return (
						<button
							key={index}
							type="button"
							disabled={disabled}
							aria-label={t("previewDocxInsertTableGrid", { cols, rows })}
							className={cn("size-4 rounded-sm border border-border", lit ? "bg-primary/30" : "bg-background")}
							onPointerEnter={() => {
								setHover({ cols, rows })
							}}
							onFocus={() => {
								setHover({ cols, rows })
							}}
							onClick={() => {
								onPick(cols, rows)
							}}
						/>
					)
				})}
			</div>
			<p
				aria-hidden="true"
				className="h-5 text-center text-xs text-muted-foreground"
			>
				{hover === null ? "" : `${String(hover.cols)} × ${String(hover.rows)}`}
			</p>
		</div>
	)
}

// Table ▾: the size grid and the size dialog.
export function TableMenu(props: DocxCommandProps) {
	const { t } = useTranslation("preview")
	const [open, setOpen] = useState(false)
	const focus = useCommandMenuFocus()
	const off = commandOff(props.commands, props.snapshot, props.readOnly, "table.insert")

	if (slotCommand(props.commands, "table.insert") === undefined) {
		return null
	}

	return (
		<DropdownMenu
			open={open}
			onOpenChange={next => {
				focus.opened(next)
				setOpen(next)
			}}
		>
			<RibbonMenuTrigger
				label={t("previewDocxInsertTable")}
				icon={<TableIcon />}
				text={t("previewDocxInsertTable")}
				disabled={off}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				<TableGrid
					disabled={off}
					onPick={(cols, rows) => {
						setOpen(false)
						props.execute({ type: "table.insert", cols, rows })
						focus.ran()
					}}
				/>
				<DropdownMenuSeparator />
				<DropdownMenuItem
					onClick={() => {
						props.requestInput("table.insert")
						focus.kept()
					}}
				>
					{t("previewDocxInsertTableCustom")}
				</DropdownMenuItem>
				{slotCommand(props.commands, "table.fromText") === undefined ? null : (
					<DropdownMenuItem
						disabled={commandOff(props.commands, props.snapshot, props.readOnly, "table.fromText")}
						onClick={() => {
							props.requestInput("table.fromText")
							focus.kept()
						}}
					>
						{t("previewDocxTableFromText")}
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// Breaks ▾ (Insert and Layout): page, column and line breaks, then each kind of section break, those the document's
// format does not hold (`sectionBreaks`) off.
export function DocxBreaksMenu({
	sectionBreaks,
	...props
}: DocxCommandProps & { sectionBreaks?: readonly DocxSectionBreak[] | undefined }) {
	const { t } = useTranslation("preview")
	const label = (key: PreviewKey): string => t(key)
	const entries = [
		...commandEntry(props, "insert.pageBreak", label),
		...commandEntry(props, "insert.columnBreak", label),
		...commandEntry(props, "insert.lineBreak", label),
		...variantEntries(props, "insert.sectionBreak", label).map(entry => ({
			...entry,
			disabled:
				entry.disabled === true ||
				(entry.command?.type === "insert.sectionBreak" && sectionBreaks?.includes(entry.command.kind) === false)
		}))
	]

	if (entries.length === 0) {
		return null
	}

	return (
		<DocxCommandMenu
			label={t("previewDocxInsertBreaks")}
			icon={<SeparatorHorizontalIcon />}
			text={t("previewDocxInsertBreaks")}
			entries={entries}
			execute={props.execute}
			requestInput={props.requestInput}
		/>
	)
}

export function PicturesMenu(props: DocxCommandProps) {
	const { t } = useTranslation("preview")
	const command = slotCommand(props.commands, "image.insert")

	if (command === undefined) {
		return null
	}

	const disabled = commandOff(props.commands, props.snapshot, props.readOnly, "image.insert")

	return (
		<DocxCommandMenu
			label={t(command.label)}
			icon={<ImageIcon />}
			text={t(command.label)}
			entries={[
				{ label: t("previewDocxPictureFromDevice"), disabled, input: { type: "image.insert", detail: "device" } },
				{ label: t("previewDocxPictureFromDrive"), disabled, input: { type: "image.insert", detail: "drive" } }
			]}
			execute={props.execute}
			requestInput={props.requestInput}
		/>
	)
}

// Shapes ▾: Word's gallery, a grid of thumbnails by group, each named for assistive technology and on hover. A shape
// goes in front of the text where the caret is, selected.
export function ShapesMenu(props: DocxCommandProps) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const command = slotCommand(props.commands, "shape.insert")

	if (command === undefined) {
		return null
	}

	const off = commandOff(props.commands, props.snapshot, props.readOnly, "shape.insert")

	return (
		<DropdownMenu
			onOpenChange={focus.opened}
			onOpenChangeComplete={focus.closed}
		>
			<RibbonMenuTrigger
				label={t(command.label)}
				icon={<ShapesIcon />}
				text={t(command.label)}
				disabled={off}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
				className="max-h-96 w-[19.5rem] overflow-y-auto"
			>
				{(Object.keys(DOCX_SHAPE_GALLERY) as DocxShapeGalleryGroup[]).map((group, index) => (
					<DropdownMenuGroup key={group}>
						{index === 0 ? null : <DropdownMenuSeparator />}
						<DropdownMenuLabel>{t(SHAPE_GROUP_KEYS[group])}</DropdownMenuLabel>
						<div className="grid grid-cols-9 gap-0.5 px-1 pb-1">
							{DOCX_SHAPE_GALLERY[group].map(preset => {
								const label = t(SHAPE_PRESET_LABELS[preset])

								return (
									<DropdownMenuItem
										key={preset}
										aria-label={label}
										title={label}
										disabled={off}
										className="size-8 justify-center p-0"
										onClick={() => {
											props.execute({ type: "shape.insert", preset })
											focus.ran()
										}}
									>
										<ShapeThumbnail preset={preset} />
									</DropdownMenuItem>
								)
							})}
						</div>
					</DropdownMenuGroup>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// Chart ▾: a chart of each type over sample data in the user's language (Word's Insert > Chart), inline where the
// caret is and selected; its data is embedded as a workbook.
export function ChartMenu(props: DocxCommandProps) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const command = slotCommand(props.commands, "chart.insert")

	if (command === undefined) {
		return null
	}

	const off = commandOff(props.commands, props.snapshot, props.readOnly, "chart.insert")

	return (
		<DropdownMenu
			onOpenChange={focus.opened}
			onOpenChangeComplete={focus.closed}
		>
			<RibbonMenuTrigger
				label={t(command.label)}
				icon={<ChartColumnIcon />}
				text={t(command.label)}
				disabled={off}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				<DropdownMenuGroup>
					<DropdownMenuLabel>{t("previewPptxInsertChartTypes")}</DropdownMenuLabel>
					{INSERT_CHART_TYPES.map(({ type }) => {
						const Icon = CHART_ICONS[type]

						return (
							<DropdownMenuItem
								key={type}
								disabled={off}
								onClick={() => {
									props.execute({ type: "chart.insert", chart: type, cells: sampleCells(type, t) })
									focus.ran()
								}}
							>
								<Icon />
								{t(typeKey(type))}
							</DropdownMenuItem>
						)
					})}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// The gallery's categories in Word's order, those with layouts.
const SMARTART_CATEGORIES: readonly SmartArtCategory[] = (
	["list", "process", "cycle", "hierarchy", "relationship", "matrix", "pyramid", "picture"] as const
).filter(category => SMARTART_LAYOUTS.some(layout => layout.category === category))

// The previews of the document gallery: each layout laid out as smartArt.insert lays it out, drawn in this realm.
const DOCX_SMARTART_PREVIEWS = { smartArtPreview: docxSmartArtPreview }
// A preview's width (CSS px): three to a row of the menu.
const SMARTART_TILE_PX = 84

// The layouts by category, each a preview and its name; previews are drawn as they scroll into view and let go when
// the menu closes (the gallery unmounts with it).
function SmartArtGallery({ off, onPick }: { off: boolean; onPick: (uniqueId: string) => void }) {
	const { t } = useTranslation("preview")
	const previews = useSmartArtPreviews(DOCX_SMARTART_PREVIEWS)

	return SMARTART_CATEGORIES.map((category, index) => (
		<DropdownMenuGroup key={category}>
			{index === 0 ? null : <DropdownMenuSeparator />}
			<DropdownMenuLabel>{t(SMARTART_CATEGORY_KEYS[category])}</DropdownMenuLabel>
			<div className="grid grid-cols-3 gap-1 px-1 pb-1">
				{SMARTART_LAYOUTS.filter(layout => layout.category === category).map(layout => {
					const name = t(layout.nameKey as PreviewKey)

					return (
						<DropdownMenuItem
							key={layout.uniqueId}
							title={name}
							disabled={off}
							className="flex min-w-0 flex-col items-center gap-1 p-1 text-xs"
							onClick={() => {
								onPick(layout.uniqueId)
							}}
						>
							<SmartArtPreviewCanvas
								previews={previews}
								request={{ layout: { uniqueId: layout.uniqueId, source: "gallery" } }}
								width={SMARTART_TILE_PX}
							/>
							<span className="w-full truncate text-center leading-4">{name}</span>
						</DropdownMenuItem>
					)
				})}
			</div>
		</DropdownMenuGroup>
	))
}

// SmartArt ▾: the gallery's layouts by category with their previews (Word's Insert > SmartArt); the one chosen asks
// for its text (an outline, a shape per line) and goes inline where the caret is, selected.
export function SmartArtMenu(props: DocxCommandProps) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const command = slotCommand(props.commands, "smartArt.insert")

	if (command === undefined || SMARTART_LAYOUTS.length === 0) {
		return null
	}

	const off = commandOff(props.commands, props.snapshot, props.readOnly, "smartArt.insert")

	return (
		<DropdownMenu
			onOpenChange={focus.opened}
			onOpenChangeComplete={focus.closed}
		>
			<RibbonMenuTrigger
				label={t(command.label)}
				icon={<NetworkIcon />}
				text={t("previewPptxSmartArtGroup")}
				disabled={off}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
				className="max-h-96 w-[19.5rem] overflow-y-auto"
			>
				<SmartArtGallery
					off={off}
					onPick={uniqueId => {
						props.requestInput("smartArt.insert", uniqueId)
						focus.kept()
					}}
				/>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// WordArt: a text box of large styled text, its text asked for first.
export function WordArtButton(props: DocxCommandProps) {
	const { t } = useTranslation("preview")

	if (slotCommand(props.commands, "textBox.insert") === undefined) {
		return null
	}

	return (
		<RibbonButton
			label={t("previewDocxInsertWordArt")}
			icon={<BaselineIcon />}
			disabled={commandOff(props.commands, props.snapshot, props.readOnly, "textBox.insert")}
			onClick={() => {
				props.requestInput("textBox.insert", "wordArt")
			}}
		/>
	)
}

export function PageNumbersMenu(props: DocxCommandProps) {
	const { t } = useTranslation("preview")
	const label = (key: PreviewKey): string => t(key)
	const entries = [...commandEntry(props, "insert.pageNumber", label), ...commandEntry(props, "insert.pageCount", label)]

	return entries.length === 0 ? null : (
		<DocxCommandMenu
			label={t("previewDocxInsertPageNumbers")}
			icon={<HashIcon />}
			entries={entries}
			execute={props.execute}
			requestInput={props.requestInput}
		/>
	)
}

export function FormControlMenu(props: DocxCommandProps) {
	const { t } = useTranslation("preview")
	const command = slotCommand(props.commands, "control.insert")
	const entries = variantEntries(props, "control.insert", key => t(key))

	return command === undefined || entries.length === 0 ? null : (
		<DocxCommandMenu
			label={t(command.label)}
			icon={<SquareCheckIcon />}
			entries={entries}
			execute={props.execute}
			requestInput={props.requestInput}
		/>
	)
}

export function ConvertNotesMenu(props: DocxCommandProps) {
	const { t } = useTranslation("preview")
	const command = slotCommand(props.commands, "note.convertAll")

	if (command === undefined) {
		return null
	}

	const disabled = commandOff(props.commands, props.snapshot, props.readOnly, "note.convertAll")

	return (
		<DocxCommandMenu
			label={t(command.label)}
			icon={<ArrowLeftRightIcon />}
			entries={[
				{ label: t("previewDocxNoteConvertAllToEndnotes"), disabled, command: { type: "note.convertAll", to: "endnote" } },
				{ label: t("previewDocxNoteConvertAllToFootnotes"), disabled, command: { type: "note.convertAll", to: "footnote" } }
			]}
			execute={props.execute}
			requestInput={props.requestInput}
		/>
	)
}
