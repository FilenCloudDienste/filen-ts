import { useTranslation } from "react-i18next"
import { PaletteIcon } from "lucide-react"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { STANDARD_SWATCHES, type DocxSwatch } from "@/features/preview/components/docxEditor.logic"
import { DocxColorButton, DocxColorGrid } from "@/features/preview/components/docxFormatControls"

// Layout > Page background's Page Color (Word's Design > Page Color): the colour every page is drawn on, or none.
// A theme colour goes as the colour it shows (w:background keeps no theme reference the command writes).

export function DocxPageColorButton({
	color,
	theme,
	disabled,
	execute
}: {
	// The page colour in effect: six hex digits, "" for none.
	color: string
	theme: readonly (readonly DocxSwatch[])[]
	disabled: boolean
	execute: (command: DocxEditorCommand) => void
}) {
	const { t } = useTranslation("preview")
	const rgb = color === "" ? undefined : color.toUpperCase()

	return (
		<DocxColorButton
			label={t("previewDocxPageColor")}
			icon={<PaletteIcon />}
			rgb={rgb}
			disabled={disabled}
		>
			{close => (
				<DocxColorGrid
					theme={theme}
					standard={STANDARD_SWATCHES}
					chosen={rgb ?? "none"}
					none={{ label: t("previewDocxPageColorNone"), key: "none" }}
					onPick={swatch => {
						close()
						execute({ type: "page.color", color: swatch === null ? null : swatch.rgb.toUpperCase() })
					}}
				/>
			)}
		</DocxColorButton>
	)
}
