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
	/** Create table dialog — the range field does not hold a range */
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
	previewSheetTableStyleItem: "{{group}} {{number}}"
}
