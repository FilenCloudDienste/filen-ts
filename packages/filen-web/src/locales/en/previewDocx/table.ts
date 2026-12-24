// "preview" namespace, Word document editor — the editor's table commands. Spread into preview.ts; same catalog rules.
export const previewDocxTable = {
	/** Docx editor — toolbar's contextual Table group button (shown while the caret is in a table) */
	previewDocxTableGroup: "Table",
	/** Docx editor — table command: deletes the whole table */
	previewDocxTableDelete: "Delete table",
	/** Docx editor — table command */
	previewDocxTableRowAbove: "Insert row above",
	/** Docx editor — table command */
	previewDocxTableRowBelow: "Insert row below",
	/** Docx editor — table command */
	previewDocxTableRowDelete: "Delete rows",
	/** Docx editor — table command */
	previewDocxTableColumnLeft: "Insert column left",
	/** Docx editor — table command */
	previewDocxTableColumnRight: "Insert column right",
	/** Docx editor — table command */
	previewDocxTableColumnDelete: "Delete columns",
	/** Docx editor — table command */
	previewDocxTableMerge: "Merge cells",
	/** Docx editor — table command opening the split dialog */
	previewDocxTableSplit: "Split cells…",
	/** Docx editor — table toggle: the first selected row repeats as a header row */
	previewDocxTableHeaderRow: "Header row",
	/** Docx editor — Table group submenu: the document's table styles */
	previewDocxTableStyle: "Table style",
	/** Docx editor — Table group submenu: where the table sits on the page */
	previewDocxTableAlign: "Table alignment",
	/** Docx editor — table alignment option (left in left-to-right text) */
	previewDocxTableAlignStart: "Start",
	/** Docx editor — table alignment option */
	previewDocxTableAlignCenter: "Center",
	/** Docx editor — table alignment option (right in left-to-right text) */
	previewDocxTableAlignEnd: "End",
	/** Docx editor — label of dragging a column border */
	previewDocxTableColumnWidth: "Column width",
	/** Docx editor — Table group submenu: the selected cells' fill colour */
	previewDocxTableShading: "Shading",
	/** Docx editor — Table group submenu: vertical alignment of the selected cells' text */
	previewDocxTableCellAlign: "Cell alignment",
	/** Docx editor — cell vertical alignment option */
	previewDocxTableCellTop: "Top",
	/** Docx editor — cell vertical alignment option */
	previewDocxTableCellCenter: "Center",
	/** Docx editor — cell vertical alignment option */
	previewDocxTableCellBottom: "Bottom",
	/** Docx editor — table command: makes the selected columns equally wide */
	previewDocxTableDistribute: "Distribute columns",
	/** Docx editor — split cells dialog title */
	previewDocxTableSplitTitle: "Split cells",
	/** Docx editor — split cells dialog description */
	previewDocxTableSplitBody: "Split the selected cell into rows and columns.",
	/** Docx editor — rows × columns dialog field (a new table, a cell split) */
	previewDocxTableRows: "Rows",
	/** Docx editor — rows × columns dialog field (a new table, a cell split) */
	previewDocxTableColumns: "Columns",
	/** Docx editor — split cells dialog error: the table refused the split (the dialog stays open) */
	previewDocxTableSplitRefused: "This cell can't be split into that many rows and columns.",
	/** Docx editor — split cells dialog submit */
	previewDocxTableSplitAction: "Split",
	/** Docx editor — accessible label of the guide shown while dragging a table column border */
	previewDocxTableBorderGuide: "New column border",
	/** Docx editor — Table tab menu: borders of the selected cells */
	previewDocxTableBorders: "Borders",
	/** Docx editor — Borders menu item: every edge of the selected cells */
	previewDocxTableBordersAll: "All borders",
	/** Docx editor — Borders menu item: the outer edges of the selection */
	previewDocxTableBordersOutside: "Outside borders",
	/** Docx editor — Borders menu item: the edges between the selected cells */
	previewDocxTableBordersInside: "Inside borders",
	/** Docx editor — Borders menu item: removes the selected cells' borders */
	previewDocxTableBordersNone: "No border",
	/** Docx editor — Borders menu item */
	previewDocxTableBordersTop: "Top border",
	/** Docx editor — Borders menu item */
	previewDocxTableBordersBottom: "Bottom border",
	/** Docx editor — Borders menu item */
	previewDocxTableBordersLeft: "Left border",
	/** Docx editor — Borders menu item */
	previewDocxTableBordersRight: "Right border",
	/** Docx editor — Borders menu item: the horizontal edges between the selected cells */
	previewDocxTableBordersInsideH: "Inside horizontal border",
	/** Docx editor — Borders menu item: the vertical edges between the selected cells */
	previewDocxTableBordersInsideV: "Inside vertical border",
	/** Docx editor — Table tab button opening the table properties dialog (row height, row breaking, cell margins) */
	previewDocxTableProperties: "Properties…",
	/** Docx editor — table properties dialog title */
	previewDocxTablePropertiesTitle: "Table properties",
	/** Docx editor — table properties dialog description */
	previewDocxTablePropertiesBody: "Set the selected rows' height and the table's default cell margins.",
	/** Docx editor — table properties dialog field: how the row height applies */
	previewDocxTableRowHeightRule: "Row height",
	/** Docx editor — row height option: as tall as the content */
	previewDocxTableRowHeightAuto: "Automatic",
	/** Docx editor — row height option: at least the given height */
	previewDocxTableRowHeightAtLeast: "At least",
	/** Docx editor — row height option: exactly the given height */
	previewDocxTableRowHeightExact: "Exactly",
	/** Docx editor — table properties dialog field; {{unit}} is "in" or "cm" */
	previewDocxTableRowHeightValue: "Height ({{unit}})",
	/** Docx editor — table properties dialog checkbox and table command (w:cantSplit off) */
	previewDocxTableRowBreak: "Allow row to break across pages",
	/** Docx editor — table properties dialog section and table command: the table's default cell margins */
	previewDocxTableCellMargins: "Default cell margins",
	/** Docx editor — cell margin field; {{unit}} is "in" or "cm" */
	previewDocxTableMarginTop: "Top ({{unit}})",
	/** Docx editor — cell margin field; {{unit}} is "in" or "cm" */
	previewDocxTableMarginBottom: "Bottom ({{unit}})",
	/** Docx editor — cell margin field; {{unit}} is "in" or "cm" */
	previewDocxTableMarginLeft: "Left ({{unit}})",
	/** Docx editor — cell margin field; {{unit}} is "in" or "cm" */
	previewDocxTableMarginRight: "Right ({{unit}})",
	/** Docx editor — table properties dialog error: a length that is no number or out of range */
	previewDocxTablePropertiesInvalid: "Enter a size between 0 and 22 inches (56 cm).",
	/** Docx editor — Table tab menu: AutoFit */
	previewDocxTableAutoFit: "AutoFit",
	/** Docx editor — AutoFit option: columns sized by their content */
	previewDocxTableAutoFitContents: "AutoFit contents",
	/** Docx editor — AutoFit option: the table as wide as the page's text */
	previewDocxTableAutoFitWindow: "AutoFit window",
	/** Docx editor — AutoFit option */
	previewDocxTableAutoFitFixed: "Fixed column width",
	/** Docx editor — Table tab menu: which parts of the table style apply */
	previewDocxTableStyleOptions: "Style options",
	/** Docx editor — table style option */
	previewDocxTableOptionHeaderRow: "Header row",
	/** Docx editor — table style option */
	previewDocxTableOptionTotalRow: "Total row",
	/** Docx editor — table style option */
	previewDocxTableOptionBandedRows: "Banded rows",
	/** Docx editor — table style option */
	previewDocxTableOptionFirstColumn: "First column",
	/** Docx editor — table style option */
	previewDocxTableOptionLastColumn: "Last column",
	/** Docx editor — table style option */
	previewDocxTableOptionBandedColumns: "Banded columns",
	/** Docx editor — Table tab menu: the selected cells' text direction */
	previewDocxTableTextDirection: "Text direction",
	/** Docx editor — text direction option */
	previewDocxTableTextHorizontal: "Horizontal",
	/** Docx editor — text direction option: text running top to bottom */
	previewDocxTableTextDown: "Rotate text down",
	/** Docx editor — text direction option: text running bottom to top */
	previewDocxTableTextUp: "Rotate text up",
	/** Docx editor — table properties dialog section and table command: the selected cells' own margins */
	previewDocxTableCellOwnMargins: "Cell margins",
	/** Docx editor — table properties dialog switch: the selected cells take the table's default margins */
	previewDocxTableCellMarginsSame: "Same as the whole table",
	/** Docx editor — table command: makes the selected rows equally tall */
	previewDocxTableDistributeRows: "Distribute rows",
	/** Docx editor — table command opening the sort dialog */
	previewDocxTableSort: "Sort…",
	/** Docx editor — table command: splits the table above the selected row */
	previewDocxTableSplitTable: "Split table",
	/** Docx editor — Insert > Table menu item opening the convert dialog */
	previewDocxTableFromText: "Convert text to table…",
	/** Docx editor — table command opening the convert dialog */
	previewDocxTableToText: "Convert to text…",
	/** Docx editor — Table tab button opening the formula dialog */
	previewDocxTableFormula: "Formula…",
	/** Docx editor — Table tab group label: sort, formula, convert to text */
	previewDocxTableData: "Data",
	/** Docx editor — sort dialog title */
	previewDocxTableSortTitle: "Sort",
	/** Docx editor — sort dialog description */
	previewDocxTableSortBody: "Sort the selected rows, or the whole table, by one column.",
	/** Docx editor — sort dialog field: the column to sort by */
	previewDocxTableSortBy: "Sort by",
	/** Docx editor — sort dialog column option; {{number}} counts from 1 */
	previewDocxTableSortColumn: "Column {{number}}",
	/** Docx editor — sort dialog field: how cells are compared */
	previewDocxTableSortType: "Type",
	/** Docx editor — sort type option */
	previewDocxTableSortText: "Text",
	/** Docx editor — sort type option */
	previewDocxTableSortNumber: "Number",
	/** Docx editor — sort type option */
	previewDocxTableSortDate: "Date",
	/** Docx editor — sort dialog field */
	previewDocxTableSortOrder: "Order",
	/** Docx editor — sort order option */
	previewDocxTableSortAscending: "Ascending",
	/** Docx editor — sort order option */
	previewDocxTableSortDescending: "Descending",
	/** Docx editor — sort dialog switch: the first row stays at the top */
	previewDocxTableSortHeader: "My list has a header row",
	/** Docx editor — sort dialog error: rows merged across cannot be sorted, or nothing to sort */
	previewDocxTableSortRefused: "These rows can't be sorted. Rows with vertically merged cells can't change places.",
	/** Docx editor — sort dialog submit */
	previewDocxTableSortAction: "Sort",
	/** Docx editor — convert text to table dialog title */
	previewDocxTableFromTextTitle: "Convert text to table",
	/** Docx editor — convert text to table dialog description */
	previewDocxTableFromTextBody: "Each selected paragraph becomes a row, split into cells where the separator is.",
	/** Docx editor — convert table to text dialog title */
	previewDocxTableToTextTitle: "Convert table to text",
	/** Docx editor — convert table to text dialog description */
	previewDocxTableToTextBody: "Each row becomes a paragraph, its cells separated by the separator.",
	/** Docx editor — convert dialogs field */
	previewDocxTableSeparator: "Separate text with",
	/** Docx editor — separator option */
	previewDocxTableSeparatorTab: "Tabs",
	/** Docx editor — separator option */
	previewDocxTableSeparatorComma: "Commas",
	/** Docx editor — separator option */
	previewDocxTableSeparatorSemicolon: "Semicolons",
	/** Docx editor — separator option: each paragraph a cell */
	previewDocxTableSeparatorParagraph: "Paragraphs",
	/** Docx editor — separator option: a character the user types */
	previewDocxTableSeparatorOther: "Other",
	/** Docx editor — convert dialogs field: the separator character for "Other" */
	previewDocxTableSeparatorChar: "Character",
	/** Docx editor — convert dialogs error: no separator character, or the conversion was refused */
	previewDocxTableConvertRefused:
		"This can't be converted. Type one separator character, and select whole paragraphs outside a section break.",
	/** Docx editor — convert dialogs submit */
	previewDocxTableConvertAction: "Convert",
	/** Docx editor — formula dialog title */
	previewDocxTableFormulaTitle: "Formula",
	/** Docx editor — formula dialog description */
	previewDocxTableFormulaBody: "Insert a formula field that calculates from the table's cells, such as =SUM(ABOVE).",
	/** Docx editor — formula dialog field */
	previewDocxTableFormulaField: "Formula",
	/** Docx editor — formula dialog field: the result's number format */
	previewDocxTableFormulaFormat: "Number format",
	/** Docx editor — number format option: as the formula gives it */
	previewDocxTableFormulaFormatNone: "General",
	/** Docx editor — formula dialog error */
	previewDocxTableFormulaInvalid: "Start the formula with =.",
	/** Docx editor — formula dialog submit */
	previewDocxTableFormulaAction: "Insert",
	/** Docx editor — Table tab toggle: while on, clicking a table cell's edge on the pages draws the chosen border style, width and colour on it */
	previewDocxTableBorderPainter: "Border painter",
	/** Docx editor — Table tab menu: the style of borders the Borders menu draws */
	previewDocxTableBorderStyle: "Border style",
	/** Docx editor — Table tab menu: the width of borders the Borders menu draws */
	previewDocxTableBorderWidth: "Border width",
	/** Docx editor — border width option; {{points}} is a number of points */
	previewDocxTableBorderPoints: "{{points, number}} pt",
	/** Docx editor — Table tab colour picker: the colour of borders the Borders menu draws */
	previewDocxTableBorderColor: "Border color",
	/** Docx editor — border colour option */
	previewDocxTableBorderColorAuto: "Automatic",
	/** Docx editor — border style option */
	previewDocxTableBorderSingle: "Single",
	/** Docx editor — border style option */
	previewDocxTableBorderThick: "Thick",
	/** Docx editor — border style option */
	previewDocxTableBorderDouble: "Double",
	/** Docx editor — border style option */
	previewDocxTableBorderDotted: "Dotted",
	/** Docx editor — border style option */
	previewDocxTableBorderDashed: "Dashed",
	/** Docx editor — border style option */
	previewDocxTableBorderDotDash: "Dot dash",
	/** Docx editor — border style option */
	previewDocxTableBorderTriple: "Triple",
	/** Docx editor — border style option */
	previewDocxTableBorderWave: "Wave"
} as const
