import { useTranslation } from "react-i18next"
import { ChevronDownIcon } from "lucide-react"
import { formatValue, type NumFmtOptions, type SheetLocale } from "@filen/office/core/sheet"
import { Button } from "@/components/ui/button"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { numberItems, numberLabel, previewOptions } from "@/features/spreadsheet/toolbar/toolbar.logic"
import { sheetLocaleOf } from "@/features/spreadsheet/formulaBar/sheetLocale"
import { useRegionalLanguage } from "@/features/office/lib/regionalFormat"

// The Number Format dropdown: Excel's Home tab list, each item showing the active cell's value in it (when the cell
// holds a number), then "More number formats…" (the Format Cells dialog).

// What a number shows in a code, for a menu item's hint.
function sampleText(sample: number | null, code: string, options: NumFmtOptions): string {
	return sample === null ? "" : formatValue(sample, code, options).text
}

// The currency the Currency and Accounting items write: the regional format's, else the dollar.
function currencySymbol(sheetLocale: SheetLocale): string {
	return sheetLocale.currencies?.[0] ?? "$"
}

function NumberFormatItems({
	sheetLocale,
	numFmt,
	sample,
	date1904,
	ods,
	onFormat,
	onMore
}: {
	sheetLocale: SheetLocale
	numFmt: string
	sample: number | null
	date1904: boolean
	// An OpenDocument file, whose dates and negative times show as its grid shows them.
	ods: boolean
	onFormat: (code: string) => void
	onMore: () => void
}) {
	const { t } = useTranslation("preview")
	const options = previewOptions(date1904, ods, sheetLocale.numFmt)
	const items = numberItems(currencySymbol(sheetLocale))

	return (
		<>
			<DropdownMenuRadioGroup
				value={items.some(item => item.code === numFmt) ? numFmt : ""}
				onValueChange={(code: string) => {
					onFormat(code)
				}}
			>
				{items.map(item => (
					<DropdownMenuRadioItem
						key={item.code}
						value={item.code}
						closeOnClick
					>
						<span className="flex min-w-48 flex-1 items-center justify-between gap-4">
							<span>{t(item.label)}</span>
							<span className="max-w-32 truncate text-xs text-muted-foreground tabular-nums">
								{sampleText(sample, item.code, options)}
							</span>
						</span>
					</DropdownMenuRadioItem>
				))}
			</DropdownMenuRadioGroup>
			<DropdownMenuSeparator />
			<DropdownMenuItem onClick={onMore}>{t("previewSheetNumberMore")}</DropdownMenuItem>
		</>
	)
}

export function NumberFormatMenu({
	numFmt,
	sample,
	date1904,
	ods,
	disabled,
	onFormat,
	onMore
}: {
	numFmt: string
	sample: number | null
	date1904: boolean
	// An OpenDocument file, whose dates and negative times show as its grid shows them.
	ods?: boolean
	disabled: boolean
	onFormat: (code: string) => void
	onMore: () => void
}) {
	const { t } = useTranslation("preview")
	// The regional format the grid shows cells in (separators, month and day names, date patterns, currency),
	// followed live.
	const sheetLocale = sheetLocaleOf(useRegionalLanguage())

	return (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger
					render={
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="sm"
									disabled={disabled}
									aria-label={t("previewSpreadsheetNumberFormat")}
									className="w-28 shrink-0 justify-between gap-0.5 px-2"
								>
									<span className="truncate">{t(numberLabel(numFmt, currencySymbol(sheetLocale)))}</span>
									<ChevronDownIcon className="size-3" />
								</Button>
							}
						/>
					}
				/>
				<TooltipContent>{t("previewSpreadsheetNumberFormat")}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent data-preview-surface>
				<NumberFormatItems
					sheetLocale={sheetLocale}
					numFmt={numFmt}
					sample={sample}
					date1904={date1904}
					ods={ods === true}
					onFormat={onFormat}
					onMore={onMore}
				/>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}
