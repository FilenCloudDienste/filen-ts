// "preview" namespace, spreadsheet viewer — printing: the print dialog (what prints, paper,
// orientation, scaling, gridlines and headings, with a page preview) and its messages. Spread into preview.ts; same
// catalog rules.
export const previewSheetPrint = {
	/** Spreadsheet viewer — file menu item and print dialog title */
	previewSheetPrint: "Print",
	/** Spreadsheet viewer — file menu item that opens the print dialog */
	previewSheetPrintMenu: "Print…",
	/** Print dialog — description under the title */
	previewSheetPrintDescription: "Choose what prints and how it fits on the paper.",
	/** Print dialog — label of the choice of what prints */
	previewSheetPrintWhat: "Print what",
	/** Print dialog — prints the sheet on show (its print area when it has one) */
	previewSheetPrintActiveSheet: "Active sheet",
	/** Print dialog — prints every visible sheet of the workbook */
	previewSheetPrintWorkbook: "Entire workbook",
	/** Print dialog — prints only the selected cells */
	previewSheetPrintSelection: "Selection",
	/** Print dialog — checkbox: print the whole used range even where the sheet sets a print area */
	previewSheetPrintIgnoreArea: "Ignore print area",
	/** Print dialog — label of the paper size choice */
	previewSheetPrintPaper: "Paper",
	/** Print dialog — paper size the file gives in its own measurements (not a standard size) */
	previewSheetPrintPaperCustom: "Custom size",
	/** Print dialog — paper size: US Letter, 8.5 × 11 in */
	previewSheetPrintPaperLetter: "Letter (8.5 × 11 in)",
	/** Print dialog — paper size: US Legal, 8.5 × 14 in */
	previewSheetPrintPaperLegal: "Legal (8.5 × 14 in)",
	/** Print dialog — paper size: Tabloid, 11 × 17 in */
	previewSheetPrintPaperTabloid: "Tabloid (11 × 17 in)",
	/** Print dialog — paper size: Executive, 7.25 × 10.5 in */
	previewSheetPrintPaperExecutive: "Executive (7.25 × 10.5 in)",
	/** Print dialog — paper size: A4, 210 × 297 mm */
	previewSheetPrintPaperA4: "A4 (210 × 297 mm)",
	/** Print dialog — paper size: A3, 297 × 420 mm */
	previewSheetPrintPaperA3: "A3 (297 × 420 mm)",
	/** Print dialog — paper size: A5, 148 × 210 mm */
	previewSheetPrintPaperA5: "A5 (148 × 210 mm)",
	/** Print dialog — paper size: B5 of the Japanese standard (JIS B5, not ISO B5), 182 × 257 mm */
	previewSheetPrintPaperB5: "B5 (JIS) 182 × 257 mm",
	/** Print dialog — paper size the file names that is not in the list above; {{size}} is its number in the file */
	previewSheetPrintPaperOther: "Paper size {{size}}",
	/** Print dialog — label of the orientation choice */
	previewSheetPrintOrientation: "Orientation",
	/** Print dialog — portrait orientation */
	previewSheetPrintPortrait: "Portrait",
	/** Print dialog — landscape orientation */
	previewSheetPrintLandscape: "Landscape",
	/** Print dialog — label of the scaling choice */
	previewSheetPrintScaling: "Scaling",
	/** Print dialog — scaling: print at actual size (100 %) */
	previewSheetPrintNoScaling: "No scaling",
	/** Print dialog — scaling: shrink so the whole sheet fits on one page */
	previewSheetPrintFitSheet: "Fit sheet on one page",
	/** Print dialog — scaling: shrink so all columns fit on one page wide */
	previewSheetPrintFitColumns: "Fit all columns on one page",
	/** Print dialog — scaling: shrink so all rows fit on one page tall */
	previewSheetPrintFitRows: "Fit all rows on one page",
	/** Print dialog — scaling: a percentage the user types */
	previewSheetPrintCustomScale: "Custom scale",
	/** Print dialog — scaling: fit to the page counts the file sets; {{wide}} and {{tall}} are numbers, or "any" */
	previewSheetPrintFitPages: "Fit to {{wide}} wide by {{tall}} tall",
	/** Print dialog — stands for an automatic number of pages in "Fit to … wide by … tall" */
	previewSheetPrintFitAny: "any",
	/** Print dialog — label of the percentage input for a custom scale */
	previewSheetPrintScalePercent: "Scale (%)",
	/** Print dialog — the percentage is not a whole number from 10 to 400 */
	previewSheetPrintScaleInvalid: "Enter a whole number from 10 to 400.",
	/** Print dialog — checkbox: print the cell gridlines */
	previewSheetPrintGridlines: "Gridlines",
	/** Print dialog — checkbox: print row numbers and column letters */
	previewSheetPrintHeadings: "Row and column headings",
	/** Print dialog — button downloading the pages as they would print as a PDF file instead of printing them */
	previewSheetPrintSaveAsPdf: "Save as PDF",
	/** Print dialog — the button that prints */
	previewSheetPrintButton: "Print",
	/** Print dialog — accessible label of the page preview */
	previewSheetPrintPreview: "Page preview",
	/** Print dialog — the page shown in the preview; {{page}} and {{pages}} are numbers */
	previewSheetPrintPageOf: "Page {{page}} of {{pages}}",
	/** Print dialog — previous page button */
	previewSheetPrintPreviousPage: "Previous page",
	/** Print dialog — next page button */
	previewSheetPrintNextPage: "Next page",
	/** Print dialog — nothing on the chosen sheets or selection prints */
	previewSheetPrintNothing: "There's nothing to print.",
	/** Print dialog — shown while the pages are prepared */
	previewSheetPrintPreparing: "Preparing pages…",
	/** Print dialog — progress while pages are prepared for the printer; {{done}} and {{pages}} are numbers */
	previewSheetPrintProgress: "Preparing page {{done}} of {{pages}}…",
	/** Print dialog — the print is cut short at the page limit; {{pages}} is the number that prints */
	previewSheetPrintTooMany: "Only the first {{pages}} pages print. Set a print area or scale to print fewer.",
	/** Print dialog — sheets without cells or a chart (dialog and macro sheets) are not printed; {{names}} lists the sheet names */
	previewSheetPrintSkipped: "These sheets don't print here: {{names}}",
	/** Print dialog — the settings are not saved into the file (read-only, or a CSV or TSV file) */
	previewSheetPrintNotSaved: "These settings apply to this print only.",
	/** Print dialog preview and toast — one page holds more cells than a page can be drawn with; {{page}} is its number */
	previewSheetPrintPageTooLarge: "Page {{page}} holds too many cells to print. Set a print area, a larger scale or a smaller paper size.",
	/** Toast — the pages could not be prepared */
	previewSheetPrintFailed: "This spreadsheet couldn't be printed.",
	/** Printed page listing a sheet's notes at the end — the line naming a note's cell; {{cell}} is a cell reference such as B2 */
	previewSheetPrintNoteCell: "Cell: {{cell}}",
	/** Printed page listing a sheet's notes at the end — the line with a note's text; {{note}} is the note */
	previewSheetPrintNoteText: "Note: {{note}}",
	/** Saved PDF — text a screen reader reads for a chart that has no description of its own */
	previewSheetPrintChartAlt: "Chart",
	/** Saved PDF — text a screen reader reads for a picture that has no description of its own */
	previewSheetPrintPictureAlt: "Picture",
	/** Saved PDF — text a screen reader reads for a chart sheet's chart; {{name}} is the sheet's name */
	previewSheetPrintChartSheetAlt: "Chart: {{name}}",
	/** Print dialog — margins choice: the sheet's own margins, which match no preset */
	previewSheetPrintMarginsSheet: "Sheet's margins",
	/** Ribbon — the Page Layout tab */
	previewSheetRibbonTabPageLayout: "Page Layout",
	/** Ribbon, View tab — group holding Page Break Preview */
	previewSheetRibbonWorkbookViews: "Workbook Views",
	/** Ribbon, View tab — toggle drawing where pages break on the grid */
	previewSheetPageBreakPreview: "Page Break Preview",
	/** Page Layout tab — margins menu, and the print dialog's margins choice */
	previewSheetPageLayoutMargins: "Margins",
	/** Margins preset: Excel's normal margins */
	previewSheetPageLayoutMarginsNormal: "Normal",
	/** Margins preset: wide margins (1 in) */
	previewSheetPageLayoutMarginsWide: "Wide",
	/** Margins preset: narrow margins (0.25 in left and right) */
	previewSheetPageLayoutMarginsNarrow: "Narrow",
	/** Margins menu — opens Page Setup on its margins */
	previewSheetPageLayoutCustomMargins: "Custom margins…",
	/** Page Layout tab — paper size menu */
	previewSheetPageLayoutSize: "Size",
	/** Page Layout tab — print area menu */
	previewSheetPageLayoutPrintArea: "Print Area",
	/** Print Area menu — the selection becomes the print area */
	previewSheetPageLayoutSetPrintArea: "Set print area",
	/** Print Area menu — the selection is added to the print area */
	previewSheetPageLayoutAddToPrintArea: "Add to print area",
	/** Print Area menu — the sheet prints its used range again */
	previewSheetPageLayoutClearPrintArea: "Clear print area",
	/** Page Layout tab — page breaks menu */
	previewSheetPageLayoutBreaks: "Breaks",
	/** Breaks menu — a new page starts above and left of the active cell */
	previewSheetPageLayoutInsertBreak: "Insert page break",
	/** Breaks menu — removes the page break at the active cell */
	previewSheetPageLayoutRemoveBreak: "Remove page break",
	/** Breaks menu — removes every manual page break on the sheet */
	previewSheetPageLayoutResetBreaks: "Reset all page breaks",
	/** Page Layout tab — opens Page Setup on the rows and columns repeated on every page */
	previewSheetPageLayoutPrintTitles: "Print Titles",
	/** Page Layout tab — opens Page Setup on the header and footer */
	previewSheetPageLayoutHeaderFooter: "Header & Footer",
	/** Page Setup dialog title, and the Page Layout tab's group */
	previewSheetPageSetup: "Page Setup",
	/** Page Setup dialog — the button that applies the choices */
	previewSheetPageSetupOk: "OK",
	/** Page Setup dialog — tab with the margins */
	previewSheetPageSetupMargins: "Margins",
	/** Page Setup dialog — tab with the header and footer */
	previewSheetPageSetupHeaderFooter: "Header/Footer",
	/** Page Setup dialog — tab with the print area and print titles */
	previewSheetPageSetupSheet: "Sheet",
	/** Page Setup dialog — top margin */
	previewSheetPageSetupTop: "Top",
	/** Page Setup dialog — bottom margin */
	previewSheetPageSetupBottom: "Bottom",
	/** Page Setup dialog — left margin */
	previewSheetPageSetupLeft: "Left",
	/** Page Setup dialog — right margin */
	previewSheetPageSetupRight: "Right",
	/** Page Setup dialog — distance from the paper's top edge to the header */
	previewSheetPageSetupHeaderMargin: "Header",
	/** Page Setup dialog — distance from the paper's bottom edge to the footer */
	previewSheetPageSetupFooterMargin: "Footer",
	/** Page Setup dialog — the unit the margins are in */
	previewSheetPageSetupInches: "Margins are in inches.",
	/** Page Setup dialog — a margin is not a number from 0 to under 50 */
	previewSheetPageSetupMarginInvalid: "Enter each margin as a number of inches, 0 or more and less than 50.",
	/** Page Setup dialog — checkbox: center the printed cells across the page */
	previewSheetPageSetupCenterHorizontally: "Center horizontally",
	/** Page Setup dialog — checkbox: center the printed cells down the page */
	previewSheetPageSetupCenterVertically: "Center vertically",
	/** Page Setup dialog — the header's sections */
	previewSheetPageSetupHeader: "Header",
	/** Page Setup dialog — the footer's sections */
	previewSheetPageSetupFooter: "Footer",
	/** Page Setup dialog — the left section of a header or footer */
	previewSheetPageSetupLeftSection: "Left section",
	/** Page Setup dialog — the center section of a header or footer */
	previewSheetPageSetupCenterSection: "Center section",
	/** Page Setup dialog — the right section of a header or footer */
	previewSheetPageSetupRightSection: "Right section",
	/** Page Setup dialog — a header or footer is longer than 255 characters */
	previewSheetPageSetupTooLong: "A header or footer holds at most 255 characters.",
	/** Page Setup dialog — a section holds a code that moves text into another section; keep the codes (&L, &C, &R, &&, &") as they are */
	previewSheetPageSetupStrayCode:
		'A section cannot hold &L, &C or &R, end in a single & (write && for an ampersand) or leave a font name (&") open.',
	/** Page Setup dialog — the codes a header or footer section can hold; keep the codes (&P, &N, ...) as they are */
	previewSheetPageSetupCodes:
		"Codes: &P page number, &N number of pages, &D date, &T time, &F file name, &A sheet name, && an ampersand.",
	/** Page Setup dialog — the print area field */
	previewSheetPageSetupPrintArea: "Print area",
	/** Page Setup dialog — what the print area field takes */
	previewSheetPageSetupPrintAreaHint: "Ranges such as $A$1:$F$40, separated by commas. Leave empty to print the used range.",
	/** Page Setup dialog — the rows repeated at the top of every page */
	previewSheetPageSetupTitleRows: "Rows to repeat at top",
	/** Page Setup dialog — what the rows to repeat field takes */
	previewSheetPageSetupTitleRowsHint: "Whole rows, such as $1:$2.",
	/** Page Setup dialog — the columns repeated at the left of every page */
	previewSheetPageSetupTitleCols: "Columns to repeat at left",
	/** Page Setup dialog — what the columns to repeat field takes */
	previewSheetPageSetupTitleColsHint: "Whole columns, such as $A:$B.",
	/** Page Setup dialog — a reference does not read */
	previewSheetPageSetupInvalidReference: "This isn't a valid reference."
}
