// "preview" namespace, spreadsheet viewer — defined names: the Formulas ribbon's Defined Names group, the Name
// Manager, the New and Edit Name dialog, Create from Selection, and their messages. Spread into preview.ts; same
// catalog rules.
export const previewSheetNames = {
	/** Spreadsheet ribbon — tab holding the defined-name commands */
	previewSheetRibbonTabFormulas: "Formulas",
	/** Spreadsheet Formulas ribbon — group of the defined-name commands */
	previewSheetNamesRibbonGroup: "Defined Names",
	/** Spreadsheet Formulas ribbon — opens the Name Manager */
	previewSheetNamesManager: "Name Manager",
	/** Spreadsheet Formulas ribbon and grid menu — opens the New Name dialog */
	previewSheetNamesDefine: "Define Name",
	/** Spreadsheet grid menu — opens the New Name dialog for the selected cells */
	previewSheetNamesDefineMenu: "Define Name…",
	/** Spreadsheet Formulas ribbon — opens the Create Names from Selection dialog */
	previewSheetNamesFromSelection: "Create from Selection",
	/** Name Manager — title */
	previewSheetNamesManagerTitle: "Name Manager",
	/** Name Manager — description */
	previewSheetNamesManagerBody: "Names stand for cells, ranges or formulas, and formulas can use them in their place.",
	/** Name Manager — column header: the name */
	previewSheetNamesColumnName: "Name",
	/** Name Manager — column header: what the name refers to */
	previewSheetNamesColumnRefersTo: "Refers to",
	/** Name Manager — column header: where the name can be used (the workbook or one sheet) */
	previewSheetNamesColumnScope: "Scope",
	/** Name Manager — shown when the workbook has no names */
	previewSheetNamesEmpty: "This workbook has no defined names.",
	/** Name Manager — button that opens the New Name dialog */
	previewSheetNamesNew: "New…",
	/** Name Manager — button that opens the Edit Name dialog for the selected name */
	previewSheetNamesEdit: "Edit…",
	/** Name Manager — button that deletes the selected name */
	previewSheetNamesDelete: "Delete",
	/** Name Manager — closes the dialog */
	previewSheetNamesClose: "Close",
	/** Delete name confirmation — title */
	previewSheetNamesDeleteTitle: "Delete name?",
	/** Delete name confirmation — body; {{name}} is the defined name */
	previewSheetNamesDeleteBody: "Formulas that use {{name}} will show #NAME? after it is deleted.",
	/** New Name dialog — title */
	previewSheetNamesNewTitle: "New Name",
	/** Edit Name dialog — title */
	previewSheetNamesEditTitle: "Edit Name",
	/** New and Edit Name dialog — the name field */
	previewSheetNamesFieldName: "Name",
	/** New and Edit Name dialog — the scope field (the workbook or one sheet) */
	previewSheetNamesFieldScope: "Scope",
	/** New and Edit Name dialog — the "refers to" field: a reference or formula starting with = */
	previewSheetNamesFieldRefersTo: "Refers to",
	/** Scope choice and Name Manager scope column — the whole workbook */
	previewSheetNamesScopeWorkbook: "Workbook",
	/** New and Edit Name dialog — confirms */
	previewSheetNamesSave: "OK",
	/** Create Names from Selection dialog — title */
	previewSheetNamesFromSelectionTitle: "Create Names from Selection",
	/** Create Names from Selection dialog — description */
	previewSheetNamesFromSelectionBody: "Create names from the values in the selection's:",
	/** Create Names from Selection dialog — labels in the top row */
	previewSheetNamesTopRow: "Top row",
	/** Create Names from Selection dialog — labels in the left column */
	previewSheetNamesLeftColumn: "Left column",
	/** Create Names from Selection dialog — labels in the bottom row */
	previewSheetNamesBottomRow: "Bottom row",
	/** Create Names from Selection dialog — labels in the right column */
	previewSheetNamesRightColumn: "Right column",
	/** Create Names from Selection dialog — confirms */
	previewSheetNamesCreate: "Create",
	/** Toast — a name with a character names cannot hold, or one they cannot start with */
	previewSheetNameInvalid:
		"Names start with a letter, an underscore or a backslash, and contain only letters, numbers, periods, underscores, backslashes and question marks.",
	/** Toast — no name was entered */
	previewSheetNameEmpty: "Enter a name.",
	/** Toast — a name longer than names may be */
	previewSheetNameTooLong: "Names are at most 255 characters long.",
	/** Toast — a name starting with the prefix kept for built-in names; keep "_xlnm." and "Print_Area" as they are */
	previewSheetNameReserved: "Names cannot start with _xlnm., which is kept for built-in names such as Print_Area.",
	/** Toast — the chosen scope cannot hold the name (a name keeps its scope when edited; a sheet scope must be a worksheet) */
	previewSheetNameScope: "The name cannot have that scope.",
	/** Toast — a name shaped like a cell reference or a logical value */
	previewSheetNameReference: "A name cannot look like a cell reference, such as A1 or R1C1, or be TRUE or FALSE.",
	/** Toast — a name already used in the chosen scope */
	previewSheetNameTaken: "That name is already used in this scope.",
	/** Toast — a name that was deleted meanwhile */
	previewSheetNameMissing: "That name no longer exists.",
	/** Toast — Create from Selection found no labels to make names from */
	previewSheetNameNoLabels: "The selection has no labels to make names from."
}
