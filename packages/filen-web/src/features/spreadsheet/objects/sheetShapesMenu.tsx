import { useTranslation } from "react-i18next"
import { ShapesIcon } from "lucide-react"
import { SHEET_SHAPE_GALLERY, type SheetShapeGalleryGroup, type SheetShapePreset } from "@filen/office/core/sheet"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator
} from "@/components/ui/dropdown-menu"
import { RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import { ShapeThumbnail } from "@/features/office/components/shapeGallery"
import { SHAPE_GROUP_KEYS, SHAPE_PRESET_LABELS } from "@/features/office/lib/shapeGallery"

// Insert ▸ Shapes: Excel's gallery by group, each shape inserted at the active cell and selected.

export function SheetShapesMenu({ disabled, onPick }: { disabled: boolean; onPick: (preset: SheetShapePreset) => void }) {
	const { t } = useTranslation("preview")

	return (
		<DropdownMenu>
			<RibbonMenuTrigger
				label={t("previewSheetShapesMenu")}
				icon={<ShapesIcon />}
				text={t("previewSheetShapesMenu")}
				disabled={disabled}
			/>
			<DropdownMenuContent
				data-preview-surface
				className="max-h-96 w-[19.5rem] overflow-y-auto"
			>
				{(Object.keys(SHEET_SHAPE_GALLERY) as SheetShapeGalleryGroup[]).map((group, index) => (
					<DropdownMenuGroup key={group}>
						{index === 0 ? null : <DropdownMenuSeparator />}
						<DropdownMenuLabel>{t(SHAPE_GROUP_KEYS[group])}</DropdownMenuLabel>
						<div className="grid grid-cols-9 gap-0.5 px-1 pb-1">
							{SHEET_SHAPE_GALLERY[group].map(preset => {
								const label = t(SHAPE_PRESET_LABELS[preset])

								return (
									<DropdownMenuItem
										key={preset}
										aria-label={label}
										title={label}
										className="size-8 justify-center p-0"
										onClick={() => {
											onPick(preset)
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
