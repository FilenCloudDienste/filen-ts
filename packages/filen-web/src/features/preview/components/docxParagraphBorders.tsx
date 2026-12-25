import { useTranslation } from "react-i18next"
import { PaintBucketIcon, SquareDashedIcon } from "lucide-react"
import type { DocxEditorCommand, DocxParagraphBorderSide, DocxValuesSnapshot } from "@filen/office/core/docx/edit"
import { STANDARD_SWATCHES, single, type DocxSwatch } from "@/features/preview/components/docxEditor.logic"
import { DocxColorButton, DocxColorGrid } from "@/features/preview/components/docxFormatControls"
import { useCommandMenuFocus } from "@/features/preview/components/docxInsert.logic"
import { bordersCommand, bordersPresets, bordersShown, isSide } from "@/features/preview/components/docxParagraphBorders.logic"
import { RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"

// Home > Paragraph's Borders ▾ and Shading: the selected paragraphs' borders (paragraph.borders) and background
// (paragraph.shading, the shared colour picker).

export function DocxBordersMenu({
	values,
	sides,
	disabled,
	execute
}: {
	values: DocxValuesSnapshot | undefined
	// The sides the document's format holds a border at (undefined: every one).
	sides: readonly DocxParagraphBorderSide[] | undefined
	disabled: boolean
	execute: (command: DocxEditorCommand) => void
}) {
	const { t } = useTranslation("preview")
	const focus = useCommandMenuFocus()
	const shown = bordersShown(values)

	return (
		<DropdownMenu onOpenChange={focus.opened}>
			<RibbonMenuTrigger
				label={t("previewDocxParagraphBorders")}
				icon={<SquareDashedIcon />}
				disabled={disabled}
			/>
			<DropdownMenuContent
				finalFocus={focus.finalFocus}
				data-preview-surface
			>
				{bordersPresets(sides).map(({ preset, label }) => {
					const run = (): void => {
						execute(bordersCommand(preset, shown, sides))
						focus.ran()
					}

					return isSide(preset) ? (
						<DropdownMenuCheckboxItem
							key={preset}
							checked={shown?.[preset] === true}
							closeOnClick
							onClick={run}
						>
							{t(label)}
						</DropdownMenuCheckboxItem>
					) : (
						<DropdownMenuItem
							key={preset}
							onClick={run}
						>
							{t(label)}
						</DropdownMenuItem>
					)
				})}
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

export function DocxParagraphShadingButton({
	values,
	theme,
	disabled,
	execute
}: {
	values: DocxValuesSnapshot | undefined
	theme: readonly (readonly DocxSwatch[])[]
	disabled: boolean
	execute: (command: DocxEditorCommand) => void
}) {
	const { t } = useTranslation("preview")
	const fill = single(values?.paragraphShading ?? null)

	return (
		<DocxColorButton
			label={t("previewDocxParagraphShading")}
			icon={<PaintBucketIcon />}
			rgb={fill === undefined || fill === "none" ? undefined : fill}
			disabled={disabled}
		>
			{close => (
				<DocxColorGrid
					theme={theme}
					standard={STANDARD_SWATCHES}
					chosen={fill}
					none={{ label: t("previewOfficeColorNone"), key: "none" }}
					onPick={swatch => {
						const color = swatch?.color

						close()
						// A theme colour keeps its reference (Word writes w:themeFill with the fill).
						execute(
							swatch === null
								? { type: "paragraph.shading", fill: null }
								: {
										type: "paragraph.shading",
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
