import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { DriveFilePickerDialog } from "@/features/drive/components/driveFilePickerDialog"
import type { DriveItem } from "@/features/drive/lib/item"
import { itemTypeExtension } from "@/features/drive/lib/preview.logic"
import { ReuseSlidesDialog, type ReuseSource } from "@/features/presentation/components/reuseSlides"
import { useRibbonDialog } from "@/features/presentation/components/ribbon/ribbonDialogs"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import { PRESENTATION_EXTENSIONS } from "@/features/presentation/lib/fileKind"

function isPresentationItem(item: DriveItem): boolean {
	return PRESENTATION_EXTENSIONS.includes(itemTypeExtension(item))
}

// Opens the file chooser for a presentation (inside the click: it needs the user's activation).
function choosePresentation(onFile: (file: File) => void): void {
	const input = document.createElement("input")

	input.type = "file"
	input.accept = PRESENTATION_EXTENSIONS.map(extension => `.${extension}`).join(",")
	input.addEventListener(
		"change",
		() => {
			const file = input.files?.[0]

			if (file !== undefined) onFile(file)
		},
		{ once: true }
	)
	input.click()
}

// The New Slide menu's Reuse Slides entries and their dialog (rendered by the caller beside the menu: a ribbon dialog
// outlives the menu that asked for it): a PresentationML or ODP deck takes slides of another deck (a 97–2003 deck is
// only viewed).
export function useReuseSlides(ribbon: PresentationRibbonEditor): { readonly items: ReactNode; readonly view: ReactNode } {
	const { t } = useTranslation("preview")
	const dialog = useRibbonDialog(ribbon)
	const reuse = (source: ReuseSource): void => {
		dialog.open((_live, close) => (
			<ReuseSlidesDialog
				source={source}
				onClose={close}
			/>
		))
	}

	if (ribbon.info.format !== "pptx" && ribbon.info.format !== "odp") return { items: null, view: dialog.view }

	return {
		items: (
			<>
				<DropdownMenuSeparator />
				<DropdownMenuItem
					onClick={() => {
						choosePresentation(file => {
							reuse({ kind: "file", file })
						})
					}}
				>
					{t("previewPptxReuseFromDevice")}
				</DropdownMenuItem>
				<DropdownMenuItem
					onClick={() => {
						dialog.open((_live, close) => (
							<DriveFilePickerDialog
								title={t("previewPptxReuseDriveTitle")}
								description={t("previewPptxReuseDriveDescription")}
								accept={isPresentationItem}
								onPick={item => {
									reuse({ kind: "drive", item })

									return Promise.resolve()
								}}
								onClose={close}
							/>
						))
					}}
				>
					{t("previewPptxReuseFromDrive")}
				</DropdownMenuItem>
			</>
		),
		view: dialog.view
	}
}
