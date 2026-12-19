// "preview" namespace, spreadsheet viewer — find and replace, and the insert and delete
// dialogs (Ctrl+Shift+Plus, Ctrl+Minus). Spread into preview.ts; same catalog rules.
export const previewSheetKeys = {
	/** Spreadsheet find bar — the bar's accessible name */
	previewSheetFindBar: "Find in spreadsheet",
	/** Spreadsheet find bar — the button opening the find options */
	previewSheetFindOptions: "Find options",
	/** Find options — matches only cells whose whole content is the text searched */
	previewSheetFindWholeCell: "Match entire cell contents",
	/** Find options — matches only cells formatted as the active cell is (taken when checked); finds every such cell when the search is empty */
	previewSheetFindFormat: "Match format of active cell",
	/** Find options — the format option while on: matches only cells formatted as the named cell (e.g. B2) */
	previewSheetFindFormatOf: "Match format of {{cell}}",
	/** Find options — heading of the order cells are searched in */
	previewSheetFindSearch: "Search",
	/** Find options — searches across each row, then the next row */
	previewSheetFindByRows: "By rows",
	/** Find options — searches down each column, then the next column */
	previewSheetFindByColumns: "By columns",
	/** Find options — heading of where to search */
	previewSheetFindWithin: "Within",
	/** Find options — searches the sheet shown */
	previewSheetFindWithinSheet: "Sheet",
	/** Find options — searches every visible sheet */
	previewSheetFindWithinWorkbook: "Workbook",
	/** Find options — heading of what to search in */
	previewSheetFindLookIn: "Look in",
	/** Find options — searches what the cells show */
	previewSheetFindLookInValues: "Values",
	/** Find options — searches what was typed into the cells (formulas included) */
	previewSheetFindLookInFormulas: "Formulas",
	/** Find options — searches the cells' notes */
	previewSheetFindLookInNotes: "Notes",
	/** Find options — searches the cells' threaded comments */
	previewSheetFindLookInComments: "Comments",
	/** Insert dialog (Ctrl+Shift+Plus on cells) — title, and its confirm button */
	previewSheetInsertDialogTitle: "Insert",
	/** Insert dialog — what it does */
	previewSheetInsertDialogBody: "Insert cells at the selection, moving the cells there aside, or insert whole rows or columns.",
	/** Delete dialog (Ctrl+Minus on cells) — title, and its confirm button */
	previewSheetDeleteDialogTitle: "Delete",
	/** Delete dialog — what it does */
	previewSheetDeleteDialogBody: "Delete the selected cells, moving the cells after them in, or delete whole rows or columns.",
	/** Insert and delete dialogs — the whole rows of the selection */
	previewSheetDialogEntireRow: "Entire row",
	/** Insert and delete dialogs — the whole columns of the selection */
	previewSheetDialogEntireColumn: "Entire column"
}
