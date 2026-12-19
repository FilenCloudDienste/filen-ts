// "preview" namespace, spreadsheet viewer — filling cells (the grid menu's Fill submenu and the
// Series dialog) and moving them by dragging the selection's border. Spread into preview.ts; same catalog rules.
export const previewSheetClipboard = {
	/** Confirmation dialog — title, when cells dragged by the selection's border are dropped over cells holding data */
	previewSheetMoveReplaceTitle: "Replace cells?",
	/** Confirmation dialog — body (Excel's wording): dropping the dragged cells there replaces what the cells hold */
	previewSheetMoveReplaceBody: "There's already data here. Do you want to replace it?",
	/** Confirmation dialog — confirm button: replaces the cells' data with the dragged cells */
	previewSheetMoveReplaceConfirm: "OK",
	/** Spreadsheet grid menu — submenu that fills the selection from its first cells */
	previewSheetFill: "Fill",
	/** Fill submenu — copies the selection's first row into the rest of it (Ctrl+D) */
	previewSheetFillDown: "Down",
	/** Fill submenu — copies the selection's first column into the rest of it (Ctrl+R) */
	previewSheetFillRight: "Right",
	/** Fill submenu — copies the selection's last row into the rest of it */
	previewSheetFillUp: "Up",
	/** Fill submenu — copies the selection's last column into the rest of it */
	previewSheetFillLeft: "Left",
	/** Fill submenu — opens the Series dialog */
	previewSheetFillSeries: "Series…",
	/** Fill submenu — opens the Custom Lists dialog */
	previewSheetFillCustomLists: "Custom lists…",
	/** Custom Lists dialog — title */
	previewSheetCustomListsTitle: "Custom lists",
	/** Custom Lists dialog — what it does */
	previewSheetCustomListsDescription:
		"Dragging the fill handle from an entry of a list fills in the entries after it, as it does with day and month names.",
	/** Custom Lists dialog — heading of the lists */
	previewSheetCustomListsLists: "Lists",
	/** Custom Lists dialog — the first item of the lists, to type a new one */
	previewSheetCustomListsNew: "New list",
	/** Custom Lists dialog — heading of the picked list's entries */
	previewSheetCustomListsEntries: "Entries",
	/** Custom Lists dialog — under the entries box */
	previewSheetCustomListsEntriesHint: "Type each entry on its own line, or separate them with commas.",
	/** Custom Lists dialog — error: fewer than two entries */
	previewSheetCustomListsTooFew: "A list needs at least two entries.",
	/** Custom Lists dialog — error: an entry is too long */
	previewSheetCustomListsTooLong: "Each entry can be at most 80 characters.",
	/** Custom Lists dialog — error: too many entries */
	previewSheetCustomListsTooMany: "A list can have at most 2,000 entries.",
	/** Custom Lists dialog — button: keep the typed entries as a new list */
	previewSheetCustomListsAdd: "Add",
	/** Custom Lists dialog — button: keep the typed entries in place of the picked list */
	previewSheetCustomListsReplace: "Update",
	/** Custom Lists dialog — button: remove the picked list */
	previewSheetCustomListsDelete: "Delete",
	/** Custom Lists dialog — button: keep the lists and close */
	previewSheetCustomListsSave: "Save",
	/** Series dialog — title */
	previewSheetSeriesTitle: "Series",
	/** Series dialog — what it does */
	previewSheetSeriesDescription: "Fill the selection with a series that starts from its first cells.",
	/** Series dialog — heading of whether each row or each column is a series */
	previewSheetSeriesIn: "Series in",
	/** Series dialog — each row of the selection is a series */
	previewSheetSeriesRows: "Rows",
	/** Series dialog — each column of the selection is a series */
	previewSheetSeriesColumns: "Columns",
	/** Series dialog — heading of the kind of series */
	previewSheetSeriesType: "Type",
	/** Series dialog — each value adds the step value */
	previewSheetSeriesLinear: "Linear",
	/** Series dialog — each value is multiplied by the step value */
	previewSheetSeriesGrowth: "Growth",
	/** Series dialog — dates stepping by the date unit */
	previewSheetSeriesDate: "Date",
	/** Series dialog — fills the blank cells from the filled ones, as dragging the fill handle does */
	previewSheetSeriesAutoFill: "AutoFill",
	/** Series dialog — heading of what a date series steps by */
	previewSheetSeriesDateUnit: "Date unit",
	/** Series dialog — date unit: days */
	previewSheetSeriesDay: "Day",
	/** Series dialog — date unit: weekdays (Monday to Friday) */
	previewSheetSeriesWeekday: "Weekday",
	/** Series dialog — date unit: months */
	previewSheetSeriesMonth: "Month",
	/** Series dialog — date unit: years */
	previewSheetSeriesYear: "Year",
	/** Series dialog — field: what each value adds (or multiplies by) */
	previewSheetSeriesStep: "Step value",
	/** Series dialog — field: where the series stops (optional) */
	previewSheetSeriesStop: "Stop value",
	/** Series dialog — placeholder of the stop value field: it may be left empty */
	previewSheetSeriesStopPlaceholder: "Optional",
	/** Series dialog — fits a trend to the starting values instead of using the step value */
	previewSheetSeriesTrend: "Trend",
	/** Series dialog — the step value is not a number */
	previewSheetSeriesStepInvalid: "Enter a number.",
	/** Series dialog — confirm button */
	previewSheetSeriesFill: "Fill",
	/** Toast — the Series dialog's stop value is not a number or a date (dates as 2024-12-31) */
	previewSheetSeriesStopInvalid: "The stop value must be a number or a date like 2024-12-31.",
	/** Paste menu, grid menu — opens the Paste Special dialog */
	previewSheetPasteSpecialMenu: "Paste special…",
	/** Paste Special dialog — title */
	previewSheetPasteSpecialTitle: "Paste Special",
	/** Paste Special dialog — heading of what of the copied cells is pasted */
	previewSheetPasteSpecialPaste: "Paste",
	/** Paste Special dialog — pastes everything: contents, formulas and formats */
	previewSheetPasteSpecialAll: "All",
	/** Paste Special dialog — pastes contents and formulas, without formats */
	previewSheetPasteSpecialFormulas: "Formulas",
	/** Paste Special dialog — pastes values and formulas' results, without formats */
	previewSheetPasteSpecialValues: "Values",
	/** Paste Special dialog — pastes formats only, keeping the cells' contents */
	previewSheetPasteSpecialFormats: "Formats",
	/** Paste Special dialog — pastes the copied cells' notes and comments only */
	previewSheetPasteSpecialComments: "Comments and notes",
	/** Paste Special dialog — pastes the copied cells' data validation rules only */
	previewSheetPasteSpecialValidation: "Validation",
	/** Paste Special dialog — gives the columns the copied columns' widths */
	previewSheetPasteSpecialColumnWidths: "Column widths",
	/** Paste Special dialog — heading of the arithmetic done with the cells pasted over */
	previewSheetPasteSpecialOperation: "Operation",
	/** Paste Special dialog — operation: none, the pasted cells replace the ones there */
	previewSheetPasteSpecialNone: "None",
	/** Paste Special dialog — operation: adds the pasted numbers to the cells' numbers */
	previewSheetPasteSpecialAdd: "Add",
	/** Paste Special dialog — operation: subtracts the pasted numbers from the cells' numbers */
	previewSheetPasteSpecialSubtract: "Subtract",
	/** Paste Special dialog — operation: multiplies the cells' numbers by the pasted numbers */
	previewSheetPasteSpecialMultiply: "Multiply",
	/** Paste Special dialog — operation: divides the cells' numbers by the pasted numbers */
	previewSheetPasteSpecialDivide: "Divide",
	/** Paste Special dialog — checkbox: blank copied cells leave the cells under them as they are */
	previewSheetPasteSpecialSkipBlanks: "Skip blanks",
	/** Paste Special dialog — checkbox: copied rows are pasted as columns and columns as rows */
	previewSheetPasteSpecialTranspose: "Transpose",
	/** Paste Special dialog — button: pastes formulas that refer to the copied cells */
	previewSheetPasteSpecialLink: "Paste link",
	/** Paste Special dialog — confirm button */
	previewSheetPasteSpecialConfirm: "OK",
	/** Toast — Paste Special of formats, comments, validation, column widths or a link, when the clipboard no longer holds cells copied in this spreadsheet */
	previewSheetPasteSpecialNeedsCopy:
		"Copy the cells in this spreadsheet again: only cells copied here paste their formats, comments, validation, column widths or links."
}
