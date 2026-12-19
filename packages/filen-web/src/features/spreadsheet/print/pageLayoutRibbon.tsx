import { useTranslation } from "react-i18next"
import {
	FileTextIcon,
	LayoutPanelTopIcon,
	PanelTopBottomDashedIcon,
	RectangleHorizontalIcon,
	ScissorsLineDashedIcon,
	SquareDashedIcon,
	TableIcon
} from "lucide-react"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { COMMON_PAPER_SIZES, type SheetPrintPatch } from "@filen/office/core/sheet/print"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator
} from "@/components/ui/dropdown-menu"
import { RibbonButton, RibbonMenuTrigger } from "@/features/office/components/ribbon/ribbonControls"
import type { GridFields } from "@/features/spreadsheet/hooks/useGridFields"
import type { PreviewKey } from "@/lib/i18n"
import { PAPER_KEYS } from "@/features/spreadsheet/print/print.logic"
import {
	MARGIN_PRESETS,
	addedPrintArea,
	breakAt,
	insertBreakPatch,
	marginPresetOf,
	removeBreakPatch,
	resetBreaksPatch,
	type MarginPreset
} from "@/features/spreadsheet/print/pageLayout.logic"
import { usePageSetup } from "@/features/spreadsheet/print/usePageSetup"
import type { SheetPageLayoutCommands } from "@/features/spreadsheet/print/useSheetPrint"

const PRESETS: readonly { readonly preset: MarginPreset; readonly key: PreviewKey }[] = [
	{ preset: "normal", key: "previewSheetPageLayoutMarginsNormal" },
	{ preset: "wide", key: "previewSheetPageLayoutMarginsWide" },
	{ preset: "narrow", key: "previewSheetPageLayoutMarginsNarrow" }
]

// The Page Layout tab's Page Setup group, as Excel's: Margins, Orientation, Size, Print Area, Breaks, Print Titles and
// the Page Setup dialog. The sheet's setup is read while the tab shows, and again after each change.
export function PageLayoutControls({
	model,
	grid,
	commands,
	disabled
}: {
	model: SheetGridModel
	grid: GridFields<"sheet" | "selection" | "layout">
	commands: SheetPageLayoutCommands
	disabled: boolean
}) {
	const { t } = useTranslation("preview")
	const setup = usePageSetup(model, grid.sheet, grid.layout, true)
	const off = disabled || setup === undefined || setup === null
	const ranges = grid.selection.ranges
	const range = ranges[ranges.length - 1]
	const active = grid.selection.active
	const apply = (patch: SheetPrintPatch | null): void => {
		if (patch !== null) {
			commands.apply(patch)
		}
	}
	const preset = setup === undefined || setup === null ? "custom" : marginPresetOf(setup.margins)

	return (
		<>
			<DropdownMenu>
				<RibbonMenuTrigger
					label={t("previewSheetPageLayoutMargins")}
					icon={<SquareDashedIcon />}
					text={t("previewSheetPageLayoutMargins")}
					disabled={off}
				/>
				<DropdownMenuContent data-preview-surface>
					<DropdownMenuRadioGroup
						value={preset}
						onValueChange={(value: unknown) => {
							const found = PRESETS.find(entry => entry.preset === value)

							if (found !== undefined) {
								apply({ margins: MARGIN_PRESETS[found.preset] })
							}
						}}
					>
						{PRESETS.map(entry => (
							<DropdownMenuRadioItem
								key={entry.preset}
								value={entry.preset}
							>
								{t(entry.key)}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
					<DropdownMenuSeparator />
					<DropdownMenuItem
						onClick={() => {
							commands.pageSetup("margins")
						}}
					>
						{t("previewSheetPageLayoutCustomMargins")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu>
				<RibbonMenuTrigger
					label={t("previewSheetPrintOrientation")}
					icon={<RectangleHorizontalIcon />}
					text={t("previewSheetPrintOrientation")}
					disabled={off}
				/>
				<DropdownMenuContent data-preview-surface>
					<DropdownMenuRadioGroup
						value={setup?.orientation ?? "portrait"}
						onValueChange={(value: unknown) => {
							if (value === "portrait" || value === "landscape") {
								apply({ orientation: value })
							}
						}}
					>
						<DropdownMenuRadioItem value="portrait">{t("previewSheetPrintPortrait")}</DropdownMenuRadioItem>
						<DropdownMenuRadioItem value="landscape">{t("previewSheetPrintLandscape")}</DropdownMenuRadioItem>
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu>
				<RibbonMenuTrigger
					label={t("previewSheetPageLayoutSize")}
					icon={<FileTextIcon />}
					text={t("previewSheetPageLayoutSize")}
					disabled={off}
				/>
				<DropdownMenuContent data-preview-surface>
					<DropdownMenuRadioGroup
						value={setup === undefined || setup === null || setup.customPaper ? "" : String(setup.paperSize)}
						onValueChange={(value: unknown) => {
							const size = COMMON_PAPER_SIZES.find(entry => String(entry) === value)

							if (size !== undefined) {
								apply({ paperSize: size })
							}
						}}
					>
						{COMMON_PAPER_SIZES.map(size => (
							<DropdownMenuRadioItem
								key={size}
								value={String(size)}
							>
								{t(PAPER_KEYS.get(size) ?? "previewSheetPrintPaperLetter")}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu>
				<RibbonMenuTrigger
					label={t("previewSheetPageLayoutPrintArea")}
					icon={<TableIcon />}
					text={t("previewSheetPageLayoutPrintArea")}
					disabled={off}
				/>
				<DropdownMenuContent data-preview-surface>
					<DropdownMenuItem
						onClick={() => {
							apply({ printArea: ranges })
						}}
					>
						{t("previewSheetPageLayoutSetPrintArea")}
					</DropdownMenuItem>
					<DropdownMenuItem
						disabled={setup?.printArea === null}
						onClick={() => {
							if (setup !== undefined && setup !== null) {
								apply({ printArea: addedPrintArea(setup, ranges) })
							}
						}}
					>
						{t("previewSheetPageLayoutAddToPrintArea")}
					</DropdownMenuItem>
					<DropdownMenuItem
						disabled={setup?.printArea === null}
						onClick={() => {
							apply({ printArea: null })
						}}
					>
						{t("previewSheetPageLayoutClearPrintArea")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu>
				<RibbonMenuTrigger
					label={t("previewSheetPageLayoutBreaks")}
					icon={<ScissorsLineDashedIcon />}
					text={t("previewSheetPageLayoutBreaks")}
					disabled={off || range === undefined}
				/>
				<DropdownMenuContent data-preview-surface>
					<DropdownMenuItem
						disabled={
							setup === undefined || setup === null || range === undefined || insertBreakPatch(setup, active, range) === null
						}
						onClick={() => {
							if (setup !== undefined && setup !== null && range !== undefined) {
								apply(insertBreakPatch(setup, active, range))
							}
						}}
					>
						{t("previewSheetPageLayoutInsertBreak")}
					</DropdownMenuItem>
					<DropdownMenuItem
						disabled={setup === undefined || setup === null || range === undefined || !breakAt(setup, active, range)}
						onClick={() => {
							if (setup !== undefined && setup !== null && range !== undefined) {
								apply(removeBreakPatch(setup, active, range))
							}
						}}
					>
						{t("previewSheetPageLayoutRemoveBreak")}
					</DropdownMenuItem>
					<DropdownMenuItem
						disabled={setup === undefined || setup === null || resetBreaksPatch(setup) === null}
						onClick={() => {
							if (setup !== undefined && setup !== null) {
								apply(resetBreaksPatch(setup))
							}
						}}
					>
						{t("previewSheetPageLayoutResetBreaks")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<RibbonButton
				label={t("previewSheetPageLayoutPrintTitles")}
				icon={<LayoutPanelTopIcon />}
				text={t("previewSheetPageLayoutPrintTitles")}
				disabled={off}
				onClick={() => {
					commands.pageSetup("sheet")
				}}
			/>
			<RibbonButton
				label={t("previewSheetPageLayoutHeaderFooter")}
				icon={<PanelTopBottomDashedIcon />}
				text={t("previewSheetPageLayoutHeaderFooter")}
				disabled={off}
				onClick={() => {
					commands.pageSetup("headerFooter")
				}}
			/>
		</>
	)
}
