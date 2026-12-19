// "preview" namespace, spreadsheet viewer — sparklines (small charts in cells). Spread into preview.ts; same catalog
// rules.
export const previewSheetSparklines = {
	/** Spreadsheet Insert ribbon — the group and menu inserting sparklines for the selection */
	previewSheetSparklinesGroup: "Sparklines",
	/** Sparkline type — a line through the values */
	previewSheetSparklineLine: "Line",
	/** Sparkline type — a column per value */
	previewSheetSparklineColumn: "Column",
	/** Sparkline type — a bar up for each gain and down for each loss */
	previewSheetSparklineWinLoss: "Win/Loss",
	/** Spreadsheet grid menu — submenu changing the selected cells' sparklines */
	previewSheetSparklineMenu: "Sparkline",
	/** Sparkline menu — marks the highest value */
	previewSheetSparklineHigh: "High point",
	/** Sparkline menu — marks the lowest value */
	previewSheetSparklineLow: "Low point",
	/** Sparkline menu — marks the values below zero */
	previewSheetSparklineNegative: "Negative points",
	/** Sparkline menu — marks the first value */
	previewSheetSparklineFirst: "First point",
	/** Sparkline menu — marks the last value */
	previewSheetSparklineLast: "Last point",
	/** Sparkline menu — marks every value on a line */
	previewSheetSparklineMarkers: "Markers",
	/** Sparkline menu — removes the sparklines in the selected cells */
	previewSheetSparklineClear: "Clear selected sparklines",
	/** Create sparklines dialog — title */
	previewSheetSparklineDialogTitle: "Create sparklines",
	/** Create sparklines dialog — what it asks for */
	previewSheetSparklineDialogBody: "Choose the data the sparklines show and the cells they go in.",
	/** Create sparklines dialog — the cells plotted */
	previewSheetSparklineDialogData: "Data range",
	/** Create sparklines dialog — the cells the sparklines go in */
	previewSheetSparklineDialogLocation: "Location range",
	/** Create sparklines dialog — creates them */
	previewSheetSparklineDialogCreate: "Create",
	/** Create sparklines dialog — a range that does not read */
	previewSheetSparklineDialogInvalid: "Enter a range of cells, such as A1:D4 or Sheet1!A1:D4.",
	/** Create sparklines dialog — the location does not fit the data */
	previewSheetSparklineDialogMismatch: "The location must be one row or column, with a cell for each row or column of the data.",
	/** Create sparklines dialog — the data range is on a sheet that holds no cells, such as a chart sheet */
	previewSheetSparklineDialogSheet: "The data must be on a worksheet.",
	/** Toast — an OpenDocument spreadsheet keeps no sparklines */
	previewSheetSparklineOds: "OpenDocument spreadsheets can't hold sparklines. Save as .xlsx to add them."
}
