// "preview" namespace, spreadsheet viewer — data tools: Remove duplicates, Text to columns, and creating a table
// (Format as table) or converting one back to a range. Spread into preview.ts; same catalog rules.
export const previewSheetDataTools = {
	/** Spreadsheet ribbon (Data tab) and shortcut — removes rows that repeat earlier ones */
	previewSheetRemoveDuplicates: "Remove duplicates",
	/** Remove duplicates dialog — its title */
	previewSheetRemoveDuplicatesTitle: "Remove duplicates",
	/** Remove duplicates dialog — what it does */
	previewSheetRemoveDuplicatesBody:
		"Rows whose values in every checked column repeat an earlier row are removed. Values compare as the cells show them, ignoring case.",
	/** Remove duplicates dialog — the checkbox saying the first row names the columns (it is kept) */
	previewSheetRemoveDuplicatesHeaders: "My data has headers",
	/** Remove duplicates dialog — the label of the list of columns to compare */
	previewSheetRemoveDuplicatesColumns: "Columns",
	/** Remove duplicates dialog — checks every column */
	previewSheetRemoveDuplicatesSelectAll: "Select all",
	/** Remove duplicates dialog — unchecks every column */
	previewSheetRemoveDuplicatesUnselectAll: "Unselect all",
	/** Remove duplicates dialog — the button that removes them */
	previewSheetRemoveDuplicatesApply: "Remove",
	/** Toast — the duplicates were removed (Excel's message); {{count}} duplicates, {{unique}} rows left */
	previewSheetRemoveDuplicatesDone_one: "{{count}} duplicate value found and removed; {{unique}} unique values remain.",
	/** Toast — the duplicates were removed (Excel's message); {{count}} duplicates, {{unique}} rows left */
	previewSheetRemoveDuplicatesDone_other: "{{count}} duplicate values found and removed; {{unique}} unique values remain.",
	/** Toast — there was nothing to remove (Excel's message) */
	previewSheetRemoveDuplicatesNone: "No duplicate values found.",
	/** Toast — Remove duplicates or Format as table was asked with several ranges selected */
	previewSheetDataToolsOneRange: "This works on one range at a time. Select a single range and try again.",
	/** Spreadsheet ribbon (Data tab) and shortcut — splits the text of a column into several columns */
	previewSheetTextToColumns: "Text to columns",
	/** Text to columns dialog — its title */
	previewSheetTextToColumnsTitle: "Convert text to columns",
	/** Text to columns dialog — what it does */
	previewSheetTextToColumnsBody: "Split the text of each selected cell into several columns.",
	/** Text to columns dialog — how the text is split: the group's label */
	previewSheetTextToColumnsKind: "Split by",
	/** Text to columns dialog — split where characters such as commas or tabs separate the fields */
	previewSheetTextToColumnsDelimited: "Delimiters",
	/** Text to columns dialog — split at fixed character positions */
	previewSheetTextToColumnsFixed: "Fixed width",
	/** Text to columns dialog — the tab character as a delimiter */
	previewSheetTextToColumnsTab: "Tab",
	/** Text to columns dialog — the semicolon as a delimiter */
	previewSheetTextToColumnsSemicolon: "Semicolon",
	/** Text to columns dialog — the comma as a delimiter */
	previewSheetTextToColumnsComma: "Comma",
	/** Text to columns dialog — the space as a delimiter */
	previewSheetTextToColumnsSpace: "Space",
	/** Text to columns dialog — another character as a delimiter, typed into the field beside it */
	previewSheetTextToColumnsOther: "Other",
	/** Text to columns dialog — the field holding the other delimiter (one character) */
	previewSheetTextToColumnsOtherCharacter: "Other delimiter",
	/** Text to columns dialog — several delimiters in a row split once */
	previewSheetTextToColumnsConsecutive: "Treat consecutive delimiters as one",
	/** Text to columns dialog — the character around text that is kept whole */
	previewSheetTextToColumnsQualifier: "Text qualifier",
	/** Text to columns dialog — no text qualifier */
	previewSheetTextToColumnsQualifierNone: "None",
	/** Text to columns dialog — the character positions to split at, typed as numbers separated by commas */
	previewSheetTextToColumnsBreaks: "Split after characters (for example 4, 10)",
	/** Text to columns dialog — the cell the first column goes to */
	previewSheetTextToColumnsDestination: "Destination",
	/** Text to columns dialog — the destination is not a cell address */
	previewSheetTextToColumnsDestinationInvalid: "Enter a cell address, such as B1.",
	/** Text to columns dialog — the label of the preview of the first rows split */
	previewSheetTextToColumnsPreview: "Data preview",
	/** Text to columns dialog — the preview column's format picker, for column {{number}} */
	previewSheetTextToColumnsColumnFormat: "Format of column {{number}}",
	/** Text to columns dialog — a column read as typed: numbers, dates and text */
	previewSheetTextToColumnsGeneral: "General",
	/** Text to columns dialog — a column kept as text */
	previewSheetTextToColumnsText: "Text",
	/** Text to columns dialog — a column left out */
	previewSheetTextToColumnsSkip: "Do not import",
	/** Text to columns dialog — the button that splits the cells */
	previewSheetTextToColumnsApply: "Split",
	/** Toast — text to columns works on one column (Excel's message) */
	previewSheetTextToColumnsOneColumn: "Only one column can be converted at a time.",
	/** Toast — in a text file (CSV), the split rows would land past the file's last row */
	previewSheetTextToColumnsPastEnd: "The destination runs past the last row of the file. Choose a destination higher up.",
	/** Spreadsheet ribbon (Home tab, Styles) — turns the selection into a table */
	previewSheetFormatAsTable: "Format as table",
	/** Spreadsheet ribbon (Insert tab, Tables) — the button that inserts a table */
	previewSheetInsertTable: "Table",
	/** Create table dialog — its title */
	previewSheetCreateTableTitle: "Create table",
	/** Create table dialog — asks for the table's cells (Excel's question) */
	previewSheetCreateTableBody: "Where is the data for your table?",
	/** Create table dialog — the field holding the table's range */
	previewSheetCreateTableRange: "Range",
	/** Create table and Resize table dialogs, Advanced filter dialog (List range) — the field does not hold a range on the current sheet */
	previewSheetCreateTableRangeInvalid: "Enter a range on this sheet, such as A1:D10.",
	/** Create table dialog — the checkbox saying the first row names the columns */
	previewSheetCreateTableHeaders: "My table has headers",
	/** Create table dialog — the button that creates it */
	previewSheetCreateTableApply: "Create",
	/** Toast — the active cell is already in a table, so Format as table has nothing to make */
	previewSheetTableAlready: "The selection is already in a table. Convert the table to a range first to make a new one.",
	/** Toast — a new table would overlap a table already on the sheet */
	previewSheetTableOverlap: "A table can't overlap another table.",
	/** Toast — a new table would overlap an array formula spanning several cells */
	previewSheetTableArrayFormula: "A table can't include an array formula that spans several cells.",
	/** Grid menu — the submenu of the table holding the active cell */
	previewSheetTableMenu: "Table",
	/** Grid menu and confirmation — turns the table into plain cells */
	previewSheetTableToRange: "Convert to range",
	/** Confirmation — asks before turning the table into plain cells (Excel's question) */
	previewSheetTableToRangeBody: "Do you want to convert the table to a normal range?",
	/** Confirmation — the button that converts it */
	previewSheetTableToRangeConfirm: "Convert",
	/** Grid menu — opens the dialog that changes the table's range */
	previewSheetTableResize: "Resize table…",
	/** Resize table dialog — its title */
	previewSheetTableResizeTitle: "Resize table",
	/** Resize table dialog — asks for the table's new cells (Excel's question) */
	previewSheetTableResizeBody: "Select the new data range for your table.",
	/** Resize table dialog — the button that resizes it */
	previewSheetTableResizeApply: "Resize",
	/** Toast — a new table range that moves its header row or misses the table (Excel's rule) */
	previewSheetTableResizeInvalid: "The headers must stay in the same row, and the new range must overlap the table.",
	/** Toast — a table showing a total row cannot gain or lose rows */
	previewSheetTableResizeTotals: "Turn off the total row to change the table's rows.",
	/** Toast — the new range leaves out a column that a formula refers to */
	previewSheetTableColumnNamed: "A formula refers to a column this would remove from the table.",
	/** Toast — the new range leaves no data row between the header row and the total row */
	previewSheetTableRows: "A table needs at least one row of data below its headers.",
	/** Toast — the table is bound to a query or an XML map, whose columns and headers stay as they are */
	previewSheetTableBound: "This table is connected to a query or an XML map, so its rows and columns can't be changed here.",
	/** Toast — the chosen table style is not one of the built-in styles */
	previewSheetTableStyleUnknown: "Choose one of the built-in table styles.",
	/** Grid menu — style option: the table shows a header row */
	previewSheetTableHeaderRow: "Header row",
	/** Grid menu — style option: the table shows a total row */
	previewSheetTableTotalRow: "Total row",
	/** Label written into the sheet in the first cell of a table's new total row */
	previewSheetTableTotalLabel: "Total",
	/** Grid menu — style option: alternate rows are shaded */
	previewSheetTableBandedRows: "Banded rows",
	/** Grid menu — style option: alternate columns are shaded */
	previewSheetTableBandedColumns: "Banded columns",
	/** Grid menu — style option: the first column is emphasised */
	previewSheetTableFirstColumn: "First column",
	/** Grid menu — style option: the last column is emphasised */
	previewSheetTableLastColumn: "Last column",
	/** Grid menu — style option: the header row shows filter buttons */
	previewSheetTableFilterButton: "Filter button",
	/** Grid menu — the submenu choosing the table's style */
	previewSheetTableStyle: "Table style",
	/** Grid menu — no table style */
	previewSheetTableStyleNone: "None",
	/** Grid menu — the group of light table styles */
	previewSheetTableStyleLight: "Light",
	/** Grid menu — the group of medium table styles */
	previewSheetTableStyleMedium: "Medium",
	/** Grid menu — the group of dark table styles */
	previewSheetTableStyleDark: "Dark",
	/** Grid menu — one table style: its group's name and its number ("Medium 2") */
	previewSheetTableStyleItem: "{{group}} {{number}}",
	/** Spreadsheet ribbon (Data tab) — the group holding Edit Links */
	previewSheetRibbonConnections: "Connections",
	/** Spreadsheet ribbon (Data tab) — opens the list of links to other files */
	previewSheetEditLinks: "Edit Links",
	/** Edit Links dialog — title */
	previewSheetLinksTitle: "Edit Links",
	/** Edit Links dialog — description: linked files are never opened */
	previewSheetLinksBody:
		"Formulas that refer to other files use the values saved in this workbook. Linked files are never opened or updated.",
	/** Edit Links dialog — shown when the workbook links to no other file */
	previewSheetLinksEmpty: "This workbook has no links to other files.",
	/** Edit Links dialog — column: where the link points */
	previewSheetLinksSource: "Source",
	/** Edit Links dialog — column: the kind of link */
	previewSheetLinksType: "Type",
	/** Edit Links dialog — column: whether values are saved for the link */
	previewSheetLinksStatus: "Status",
	/** Edit Links dialog — column: how many cell formulas use the link */
	previewSheetLinksFormulas: "Formulas",
	/** Edit Links dialog — a link to another workbook */
	previewSheetLinksTypeWorkbook: "Workbook",
	/** Edit Links dialog — a DDE link */
	previewSheetLinksTypeDde: "DDE",
	/** Edit Links dialog — a link to an embedded or linked object */
	previewSheetLinksTypeOle: "OLE object",
	/** Edit Links dialog — a link that cannot be read */
	previewSheetLinksTypeUnknown: "Unknown",
	/** Edit Links dialog — formulas calculate from the values saved for the link */
	previewSheetLinksStatusSaved: "Saved values",
	/** Edit Links dialog — the file saves no values for the link: its formulas keep their results */
	previewSheetLinksStatusNoValues: "No saved values",
	/** Edit Links dialog — a DDE or OLE link, which is never updated */
	previewSheetLinksStatusNotUpdated: "Not updated",
	/** Edit Links dialog — a link whose details cannot be read */
	previewSheetLinksStatusUnreadable: "Cannot be read",
	/** Edit Links dialog — a link that names no source */
	previewSheetLinksNoSource: "(no source)",
	/** Edit Links dialog — button and confirm action: turn the formulas using the link into values */
	previewSheetLinksBreak: "Break Link",
	/** Edit Links dialog — closes it */
	previewSheetLinksClose: "Close",
	/** Break Link confirmation — title */
	previewSheetLinksBreakTitle: "Break the link?",
	/** Break Link confirmation — body; {{source}} is the linked file */
	previewSheetLinksBreakBody: "Formulas that use {{source}} are replaced with their current values.",
	/** Toast — Break Link refused: formulas using the link are in locked cells of a protected sheet */
	previewSheetLinksBreakProtected:
		"Some formulas that use this link are in locked cells of a protected sheet, so the link can't be broken.",
	/** Toast — Break Link refused: not every sheet of the workbook could be read */
	previewSheetLinksBreakUnread: "Not every sheet of this workbook could be read, so the link can't be broken.",
	/** Toast — Break Link refused: the link is no longer in the workbook */
	previewSheetLinksBreakGone: "That link is no longer in this workbook.",
	/** Spreadsheet ribbon (Data tab, Home ▸ Fill) — fills the column's empty cells by the pattern its typed examples make */
	previewSheetFlashFill: "Flash fill",
	/** Toast — Flash fill could not read a pattern from the column's typed examples */
	previewSheetFlashFillNoPattern: "Flash fill didn't find a pattern. Type a few more examples in the column, then try again.",
	/** Toast — Flash fill needs the active cell in a column beside data */
	previewSheetFlashFillNoData: "Select a cell in a column next to your data, with an example typed in it.",
	/** Spreadsheet ribbon (Data tab, Outline group) — opens the Subtotal dialog */
	previewSheetSubtotal: "Subtotal",
	/** Subtotal dialog — title */
	previewSheetSubtotalTitle: "Subtotal",
	/** Subtotal dialog — description */
	previewSheetSubtotalBody: "Insert a total row below each group of rows that share a value, and a grand total below them all.",
	/** Subtotal dialog — the column whose changes start a new group */
	previewSheetSubtotalGroupBy: "At each change in",
	/** Subtotal dialog — the function the totals use */
	previewSheetSubtotalFunction: "Use function",
	/** Subtotal dialog — the columns that get a total */
	previewSheetSubtotalColumns: "Add subtotal to",
	/** Subtotal dialog — remove the list's existing subtotals first */
	previewSheetSubtotalReplace: "Replace current subtotals",
	/** Subtotal dialog — button: remove every subtotal row from the list */
	previewSheetSubtotalRemoveAll: "Remove all",
	/** Subtotal dialog — apply button */
	previewSheetSubtotalApply: "Insert subtotals",
	/** Function name in the Subtotal and Consolidate dialogs */
	previewSheetSummarySum: "Sum",
	/** Function name in the Subtotal and Consolidate dialogs — counts filled cells */
	previewSheetSummaryCount: "Count",
	/** Function name in the Subtotal and Consolidate dialogs */
	previewSheetSummaryAverage: "Average",
	/** Function name in the Subtotal and Consolidate dialogs */
	previewSheetSummaryMax: "Max",
	/** Function name in the Subtotal and Consolidate dialogs */
	previewSheetSummaryMin: "Min",
	/** Function name in the Subtotal and Consolidate dialogs */
	previewSheetSummaryProduct: "Product",
	/** Function name in the Subtotal and Consolidate dialogs — counts cells holding numbers */
	previewSheetSummaryCountNumbers: "Count numbers",
	/** Function name in the Subtotal and Consolidate dialogs — sample standard deviation */
	previewSheetSummaryStdDev: "StdDev",
	/** Function name in the Subtotal and Consolidate dialogs — population standard deviation */
	previewSheetSummaryStdDevP: "StdDevp",
	/** Function name in the Subtotal and Consolidate dialogs — sample variance */
	previewSheetSummaryVar: "Var",
	/** Function name in the Subtotal and Consolidate dialogs — population variance */
	previewSheetSummaryVarP: "Varp",
	/** Label written into the sheet beside a group's sum (Subtotal's Sum function); keep {value} (the group's value) as it is */
	previewSheetSubtotalGroupLabel: "{value} Total",
	/** Label written into the sheet beside the sum of the whole list (Subtotal's Sum function) */
	previewSheetSubtotalGrandLabel: "Grand Total",
	/** Label written into the sheet beside a group's subtotal by another function, as "North Average"; keep {value} (single braces, the group's value) as it is; {{function}} is the function's name, as "Average", "Count" or "Max" */
	previewSheetSubtotalFunctionGroupLabel: "{value} {{function}}",
	/** Label written into the sheet beside the same function over the whole list, as "Grand Average"; {{function}} is the function's name, as "Average", "Count" or "Max" */
	previewSheetSubtotalFunctionGrandLabel: "Grand {{function}}",
	/** Toast — Subtotal needs a list with a header row and at least one row of data */
	previewSheetSubtotalNeedsList: "Select a list with a header row and at least one row of data.",
	/** Spreadsheet ribbon (Data tab) — opens the Consolidate dialog */
	previewSheetConsolidate: "Consolidate",
	/** Consolidate dialog — title */
	previewSheetConsolidateTitle: "Consolidate",
	/** Consolidate dialog — description; the result starts at the active cell */
	previewSheetConsolidateBody: "Summarize several ranges into one, starting at {{cell}}.",
	/** Consolidate dialog — the function the result uses */
	previewSheetConsolidateFunction: "Function",
	/** Consolidate dialog — the reference being typed */
	previewSheetConsolidateReference: "Reference",
	/** Consolidate dialog — adds the typed reference to the list */
	previewSheetConsolidateAdd: "Add",
	/** Consolidate dialog — removes a reference from the list; {{reference}} is it */
	previewSheetConsolidateDelete: "Remove {{reference}}",
	/** Consolidate dialog — the references added so far */
	previewSheetConsolidateReferences: "All references",
	/** Consolidate dialog — the hint shown while no reference is added */
	previewSheetConsolidateNoReferences: "Add at least one range, such as Sheet1!A1:C10.",
	/** Consolidate dialog — a typed reference that does not read */
	previewSheetConsolidateReferenceInvalid: "Enter a range, such as Sheet1!A1:C10.",
	/** Consolidate dialog — group of label options */
	previewSheetConsolidateLabels: "Use labels in",
	/** Consolidate dialog — the ranges' first row holds labels */
	previewSheetConsolidateTopRow: "Top row",
	/** Consolidate dialog — the ranges' first column holds labels */
	previewSheetConsolidateLeftColumn: "Left column",
	/** Consolidate dialog — apply button */
	previewSheetConsolidateApply: "Consolidate",
	/** Toast — the consolidated result would cover one of its own source ranges */
	previewSheetConsolidateOverlap: "The result would cover one of the ranges it summarizes. Pick another place to start it.",
	/** Spreadsheet ribbon (Data tab, Sort & filter) — opens the Advanced filter dialog */
	previewSheetAdvancedFilter: "Advanced filter",
	/** Advanced filter dialog — title */
	previewSheetAdvancedFilterTitle: "Advanced filter",
	/** Advanced filter dialog — description */
	previewSheetAdvancedFilterBody:
		"Show the rows of a list that meet the conditions of a criteria range: its first row holds column labels of the list, each row below one set of conditions.",
	/** Advanced filter dialog — action: hide the rows that don't meet the criteria */
	previewSheetAdvancedFilterInPlace: "Filter the list, in place",
	/** Advanced filter dialog — action: copy the rows that meet the criteria elsewhere */
	previewSheetAdvancedFilterCopy: "Copy to another location",
	/** Advanced filter dialog — the list's range */
	previewSheetAdvancedFilterList: "List range",
	/** Advanced filter dialog — the criteria range (optional) */
	previewSheetAdvancedFilterCriteria: "Criteria range",
	/** Advanced filter dialog — where the copy goes */
	previewSheetAdvancedFilterCopyTo: "Copy to",
	/** Advanced filter dialog — leave out rows that repeat an earlier one */
	previewSheetAdvancedFilterUnique: "Unique records only",
	/** Advanced filter dialog — the Criteria range field does not hold a range; it may name any sheet of the workbook */
	previewSheetAdvancedFilterRangeInvalid: "Enter a range on this workbook, such as A1:D20.",
	/** Advanced filter dialog — the copy's place does not read */
	previewSheetAdvancedFilterCopyToInvalid: "Enter a cell on this sheet, such as F1.",
	/** Advanced filter dialog — apply button */
	previewSheetAdvancedFilterApply: "Filter",
	/** Toast — a criteria range label that is not a column label of the list */
	previewSheetAdvancedFilterLabel: "Each label in the criteria range's first row must be a column label of the list.",
	/** Toast — a criteria range holding a formula condition, which isn't supported */
	previewSheetAdvancedFilterFormula:
		"Criteria that are formulas aren't supported. Type the conditions as values or comparisons, such as >100.",
	/** Toast — Reapply on an advanced filter whose criteria range no longer exists */
	previewSheetAdvancedFilterCriteriaGone: "The criteria range of this filter is gone. Apply the filter again from Advanced.",
	/** Toast — the copy would cover the list */
	previewSheetAdvancedFilterOverlap: "The copy would cover the list. Pick a place outside it."
}
