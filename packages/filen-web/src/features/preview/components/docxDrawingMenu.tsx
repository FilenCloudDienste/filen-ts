import { isImeKeydown } from "@filen/shared/keymap"
import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import {
	BringToFrontIcon,
	CaptionsIcon,
	CropIcon,
	GroupIcon,
	PaintBucketIcon,
	PenLineIcon,
	RotateCwIcon,
	SquarePenIcon,
	Trash2Icon,
	UngroupIcon,
	WrapTextIcon
} from "lucide-react"
import type { DocxEditorCommandType } from "@filen/office/core/docx/edit"
import { cn } from "@filen/shared"
import { keepFocus, type DocxDrawingItem, type DocxToolbarSlotProps } from "@/features/preview/components/docxEditor.logic"
import { ORDER_VARIANTS, ROTATE_VARIANTS, WRAP_VARIANTS } from "@/features/preview/components/docxCommandLabels/drawings"
import { setDrawingCrop, useDrawingCrop } from "@/features/preview/components/docxDrawingCrop"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { DocxColorButton, DocxColorGrid } from "@/features/preview/components/docxFormatControls"
import { OUTLINE_WEIGHTS, STANDARD_SWATCHES, type DocxSwatch } from "@/features/office/lib/officeControls"
import { Button } from "@/components/ui/button"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { TooltipIconButton } from "@/components/ui/tooltipIconButton"

// The ribbon's contextual Picture (Shape Format) tab while a drawing is selected: a shape's Fill and Outline, a new
// text box's Edit Text, Wrap text, Arrange (Bring Forward, Send Backward), Ungroup (a group), Rotate, Crop (page view: its handles on the
// page), Alt text and Delete; resizing and moving are the handles'. With several drawings selected: Group and Delete. In Mobile view the tab shows without cropping. The
// context menu asks for crop, alt text and a new text box's text through the input channel too.

export interface DocxDrawingMenuProps extends DocxToolbarSlotProps {
	// The items offered (drawingItems).
	items: readonly DocxDrawingItem[]
	// The theme part of the fill and outline pickers.
	theme: readonly (readonly DocxSwatch[])[]
}

const EMU_PER_POINT = 12700

// The colour a picker marks: the one a command set ("none" or RRGGBB), else none marked.
function chosenColor(value: string | null): string | undefined {
	return value ?? undefined
}

// Whether the selected picture can be cropped here: the pages show its handles.
function cropPossible(props: DocxToolbarSlotProps): boolean {
	const { commands, snapshot, readOnly, surface } = props

	return (
		surface === "pages" &&
		commands.some(command => command.info.type === "drawing.crop") &&
		snapshot?.context.drawing?.croppable === true &&
		!readOnly &&
		snapshot.enabled["drawing.crop"]
	)
}

// Crop mode's life while a picture is selected, whichever tab shows: it ends with the selection on another picture
// or none, the context menu's Crop starts it, Enter or Escape in the document ends it.
export function DocxPictureCrop(props: DocxToolbarSlotProps) {
	const { execute, inputRequest, onInputDone } = props
	const pos = props.snapshot?.context.drawing?.pos ?? null
	const crop = useDrawingCrop(execute)
	const canCrop = cropPossible(props)
	const cropping = pos !== null && crop === pos
	const cropRequest = inputRequest?.type === "drawing.crop" ? inputRequest.nonce : null

	useEffect(() => {
		if (!canCrop) {
			setDrawingCrop(execute, null)
		}

		return () => {
			setDrawingCrop(execute, null)
		}
	}, [pos, canCrop, execute])

	useEffect(() => {
		if (cropRequest === null) {
			return
		}

		onInputDone(cropRequest)

		if (canCrop && pos !== null) {
			setDrawingCrop(execute, pos)
		}
	}, [cropRequest, canCrop, pos, onInputDone, execute])

	useEffect(() => {
		if (!cropping) {
			return
		}

		// Keys pressed in the document only (its pages and their input): the find field, a ribbon button, a dialog
		// or a menu over it keep their own Enter and Escape.
		const onKey = (event: KeyboardEvent): void => {
			if (!(event.target instanceof Element) || event.target.closest(".fo-docx-editor") === null) {
				return
			}

			if ((event.key === "Escape" || event.key === "Enter") && !isImeKeydown(event)) {
				event.preventDefault()
				event.stopPropagation()
				setDrawingCrop(execute, null)
			}
		}

		window.addEventListener("keydown", onKey, true)

		return () => {
			window.removeEventListener("keydown", onKey, true)
		}
	}, [cropping, execute])

	return null
}

export function DocxDrawingMenu(props: DocxDrawingMenuProps) {
	const { t, i18n } = useTranslation("preview")
	const { snapshot, readOnly, execute, requestInput, items } = props
	const drawing = snapshot?.context.drawing ?? null
	const pos = drawing?.pos ?? null
	const crop = useDrawingCrop(execute)
	const focus = useCommandMenuFocus()
	const off = (type: DocxEditorCommandType): boolean => snapshot === undefined || readOnly || !snapshot.enabled[type]
	const canCrop = cropPossible(props)
	const cropping = pos !== null && crop === pos

	if ((drawing === null && snapshot?.context.drawings == null) || items.length === 0) {
		return null
	}

	// Several drawings selected: what applies to all of them.
	if (drawing === null) {
		return (
			<>
				{items.includes("drawing.group") ? (
					<TooltipIconButton
						label={t("previewDocxShapeGroup")}
						disabled={off("drawing.group")}
						onMouseDown={keepFocus}
						onClick={() => {
							execute({ type: "drawing.group" })
						}}
					>
						<GroupIcon />
					</TooltipIconButton>
				) : null}
				{items.includes("drawing.delete") ? (
					<TooltipIconButton
						label={t("previewDocxPictureDelete")}
						disabled={off("drawing.delete")}
						onMouseDown={keepFocus}
						onClick={() => {
							execute({ type: "drawing.delete" })
						}}
					>
						<Trash2Icon />
					</TooltipIconButton>
				) : null}
			</>
		)
	}

	return (
		<>
			{items.includes("drawing.fill") ? (
				<DocxColorButton
					label={t("previewDocxShapeFill")}
					icon={<PaintBucketIcon />}
					rgb={drawing.fill === null || drawing.fill === "none" ? undefined : drawing.fill}
					disabled={off("drawing.fill")}
				>
					{close => (
						<DocxColorGrid
							theme={props.theme}
							standard={STANDARD_SWATCHES}
							chosen={chosenColor(drawing.fill)}
							none={{ label: t("previewDocxShapeNoFill"), key: "none" }}
							onPick={swatch => {
								close()
								execute({ type: "drawing.fill", color: swatch === null ? "none" : swatch.rgb.toUpperCase() })
							}}
						/>
					)}
				</DocxColorButton>
			) : null}
			{items.includes("drawing.outline") ? (
				<DocxColorButton
					label={t("previewDocxShapeOutline")}
					icon={<PenLineIcon />}
					rgb={drawing.line === null || drawing.line === "none" ? undefined : drawing.line}
					disabled={off("drawing.outline")}
				>
					{close => {
						const numbers = new Intl.NumberFormat(i18n.language)

						return (
							<>
								<DocxColorGrid
									theme={props.theme}
									standard={STANDARD_SWATCHES}
									chosen={chosenColor(drawing.line)}
									none={{ label: t("previewDocxShapeNoOutline"), key: "none" }}
									onPick={swatch => {
										close()
										execute({ type: "drawing.outline", color: swatch === null ? "none" : swatch.rgb.toUpperCase() })
									}}
								/>
								<p className="text-xs text-muted-foreground">{t("previewDocxShapeOutlineWeight")}</p>
								<div
									role="group"
									aria-label={t("previewDocxShapeOutlineWeight")}
									className="grid grid-cols-3 gap-1"
								>
									{OUTLINE_WEIGHTS.map(points => {
										const width = Math.round(points * EMU_PER_POINT)

										return (
											<Button
												key={points}
												variant="ghost"
												size="sm"
												aria-pressed={drawing.lineWidth === width}
												className={cn("justify-start", drawing.lineWidth === width && "bg-accent")}
												onMouseDown={keepFocus}
												onClick={() => {
													close()
													execute({ type: "drawing.outline", width })
												}}
											>
												{t("previewDocxFormatPoints", { points: numbers.format(points) })}
											</Button>
										)
									})}
								</div>
							</>
						)
					}}
				</DocxColorButton>
			) : null}
			{items.includes("drawing.text") ? (
				<TooltipIconButton
					label={t("previewDocxShapeEditText")}
					disabled={off("drawing.text")}
					onMouseDown={keepFocus}
					onClick={() => {
						requestInput("drawing.text")
					}}
				>
					<SquarePenIcon />
				</TooltipIconButton>
			) : null}
			{items.includes("drawing.wrap") ? (
				<DropdownMenu>
					<Tooltip>
						<TooltipTrigger
							render={
								<DropdownMenuTrigger
									render={
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={t("previewDocxPictureWrap")}
											disabled={off("drawing.wrap")}
											onMouseDown={keepFocus}
										>
											<WrapTextIcon />
										</Button>
									}
								/>
							}
						/>
						<TooltipContent>{t("previewDocxPictureWrap")}</TooltipContent>
					</Tooltip>
					<DropdownMenuContent
						data-preview-surface
						finalFocus={focus.finalFocus}
					>
						<DropdownMenuRadioGroup value={drawing.wrap}>
							{WRAP_VARIANTS.map(variant =>
								"command" in variant && variant.command.type === "drawing.wrap" ? (
									<DropdownMenuRadioItem
										key={variant.label}
										value={variant.command.mode}
										closeOnClick
										onClick={() => {
											execute(variant.command)
											focus.ran()
										}}
									>
										{t(variant.label)}
									</DropdownMenuRadioItem>
								) : null
							)}
						</DropdownMenuRadioGroup>
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
			{items.includes("drawing.order") ? (
				<DropdownMenu>
					<Tooltip>
						<TooltipTrigger
							render={
								<DropdownMenuTrigger
									render={
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={t("previewDocxShapeArrange")}
											disabled={off("drawing.order")}
											onMouseDown={keepFocus}
										>
											<BringToFrontIcon />
										</Button>
									}
								/>
							}
						/>
						<TooltipContent>{t("previewDocxShapeArrange")}</TooltipContent>
					</Tooltip>
					<DropdownMenuContent
						data-preview-surface
						finalFocus={focus.finalFocus}
					>
						{ORDER_VARIANTS.map((variant, index) =>
							"command" in variant ? (
								<OrderItem
									key={variant.label}
									separated={index === 2}
									label={t(variant.label)}
									onRun={() => {
										execute(variant.command)
										focus.ran()
									}}
								/>
							) : null
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
			{items.includes("drawing.ungroup") ? (
				<TooltipIconButton
					label={t("previewDocxShapeUngroup")}
					disabled={off("drawing.ungroup")}
					onMouseDown={keepFocus}
					onClick={() => {
						execute({ type: "drawing.ungroup" })
					}}
				>
					<UngroupIcon />
				</TooltipIconButton>
			) : null}
			{items.includes("drawing.rotate") ? (
				<DropdownMenu>
					<Tooltip>
						<TooltipTrigger
							render={
								<DropdownMenuTrigger
									render={
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={t("previewDocxPictureRotate")}
											disabled={off("drawing.rotate")}
											onMouseDown={keepFocus}
										>
											<RotateCwIcon />
										</Button>
									}
								/>
							}
						/>
						<TooltipContent>{t("previewDocxPictureRotate")}</TooltipContent>
					</Tooltip>
					<DropdownMenuContent
						data-preview-surface
						finalFocus={focus.finalFocus}
					>
						{ROTATE_VARIANTS.map(variant =>
							"command" in variant ? (
								<DropdownMenuItem
									key={variant.label}
									onClick={() => {
										execute(variant.command)
										focus.ran()
									}}
								>
									{t(variant.label)}
								</DropdownMenuItem>
							) : null
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
			{items.includes("drawing.crop") ? (
				<TooltipIconButton
					label={t("previewDocxPictureCrop")}
					disabled={!canCrop}
					pressed={cropping}
					className={cn(cropping && "bg-accent text-foreground")}
					onMouseDown={keepFocus}
					onClick={() => {
						setDrawingCrop(execute, cropping ? null : drawing.pos)
					}}
				>
					<CropIcon />
				</TooltipIconButton>
			) : null}
			{items.includes("drawing.altText") ? (
				<TooltipIconButton
					label={t("previewDocxPictureAltText")}
					disabled={off("drawing.altText")}
					onMouseDown={keepFocus}
					onClick={() => {
						requestInput("drawing.altText")
					}}
				>
					<CaptionsIcon />
				</TooltipIconButton>
			) : null}
			{items.includes("drawing.delete") ? (
				<TooltipIconButton
					label={t("previewDocxPictureDelete")}
					disabled={off("drawing.delete")}
					onMouseDown={keepFocus}
					onClick={() => {
						execute({ type: "drawing.delete" })
					}}
				>
					<Trash2Icon />
				</TooltipIconButton>
			) : null}
		</>
	)
}

// One Arrange step; the send steps after a separator, as Word's menus part them.
function OrderItem({ separated, label, onRun }: { separated: boolean; label: string; onRun: () => void }) {
	return (
		<>
			{separated ? <DropdownMenuSeparator /> : null}
			<DropdownMenuItem onClick={onRun}>{label}</DropdownMenuItem>
		</>
	)
}
