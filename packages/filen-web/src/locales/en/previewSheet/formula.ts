// "preview" namespace, spreadsheet viewer — typing formulas: function suggestions, the syntax of
// the function being typed, and AutoSum. Spread into preview.ts; same catalog rules.
export const previewSheetFormula = {
	/** Spreadsheet formula typing — accessible name of the list of function names offered while a formula is typed */
	previewSheetFormulaSuggestions: "Functions",
	/** Spreadsheet formula typing — accessible name of the hint showing the arguments of the function being typed */
	previewSheetFormulaSignature: "Function arguments",
	/** Spreadsheet formula bar — button that adds up the numbers above or to the left of the selection (Excel's AutoSum) */
	previewSheetAutoSum: "AutoSum",
	/** Spreadsheet formula bar — icon and tooltip beside a formula whose result this app does not calculate: the cell shows the result saved in the file, which may be out of date after edits */
	previewSheetCachedResult: "Not recalculated here: this shows the result saved in the file",
	/** Spreadsheet status bar — while a formula on the sheet shown refers to its own cell, directly or through other cells (a circular reference); {{cell}} is the first such cell, e.g. "B1" */
	previewSheetCircularStatus: "Circular References: {{cell}}",
	/** Spreadsheet status bar — while a formula on another sheet, not the one shown, refers to its own cell (a circular reference) */
	previewSheetCircularStatusElsewhere: "Circular References",
	/** Spreadsheet circular reference warning — title of the dialog shown once an edit makes a formula refer to its own cell */
	previewSheetCircularTitle: "Circular reference",
	/** Spreadsheet circular reference warning — the dialog's message */
	previewSheetCircularBody:
		"There are one or more circular references where a formula refers to its own cell either directly or indirectly. This might cause them to calculate incorrectly.\n\nTry removing or changing these references, or moving the formulas to different cells.",
	/** Spreadsheet circular reference warning — button that closes the dialog */
	previewSheetCircularOk: "OK",
	/** Spreadsheet editor — Formulas tab group: when the workbook calculates its formulas */
	previewSheetCalculationGroup: "Calculation",
	/** Spreadsheet editor — Formulas tab menu: when the workbook calculates its formulas */
	previewSheetCalculationOptions: "Calculation Options",
	/** Spreadsheet editor — Calculation Options choice: formulas are calculated after every edit */
	previewSheetCalculationAutomatic: "Automatic",
	/** Spreadsheet editor — Calculation Options choice: formulas are calculated after every edit, except data tables, which wait for Calculate Now */
	previewSheetCalculationAutoNoTable: "Automatic Except for Data Tables",
	/** Spreadsheet editor — Calculation Options choice: formulas are calculated only when asked (Calculate Now) instead of after every edit */
	previewSheetCalculationManual: "Manual",
	/** Spreadsheet editor — Formulas tab toggle: formulas calculate with numbers rounded as their cells show them, and the numbers the cells hold are rounded so */
	previewSheetPrecisionAsDisplayed: "Precision as displayed",
	/** Spreadsheet editor — Formulas tab button: calculates every formula of the workbook that waits to be calculated */
	previewSheetCalculateNow: "Calculate Now",
	/** Spreadsheet editor — Formulas tab button: calculates the formulas of the active sheet that wait to be calculated */
	previewSheetCalculateSheet: "Calculate Sheet",
	/** Spreadsheet editor — Formulas tab group: inserting functions */
	previewSheetFunctionLibraryGroup: "Function Library",
	/** Spreadsheet editor — Formulas tab button and formula bar fx button: opens the dialog that finds a function and asks for its arguments */
	previewSheetInsertFunction: "Insert Function",
	/** Spreadsheet editor — Formulas tab menu holding the function categories not on the tab */
	previewSheetMoreFunctions: "More Functions",
	/** Insert Function dialog — title */
	previewSheetInsertFunctionTitle: "Insert Function",
	/** Insert Function dialog — label of the field that searches function names */
	previewSheetFunctionSearch: "Search for a function",
	/** Insert Function dialog — label of the category picker */
	previewSheetFunctionCategory: "Category",
	/** Insert Function dialog — category picker: every function */
	previewSheetFunctionCategoryAll: "All",
	/** Insert Function dialog — accessible name of the list of functions */
	previewSheetFunctionList: "Functions",
	/** Insert Function dialog — shown when no function matches the search */
	previewSheetFunctionNone: "No function matches.",
	/** Insert Function dialog — button that goes on to the chosen function's arguments */
	previewSheetFunctionNext: "Next",
	/** Function Arguments dialog — title; {{name}} is the function, e.g. "SUM" */
	previewSheetFunctionArgumentsTitle: "Function Arguments: {{name}}",
	/** Function Arguments dialog — label of an argument that may be left out; {{name}} is the argument's name */
	previewSheetFunctionOptionalArgument: "{{name}} (optional)",
	/** Function Arguments dialog — the result of the function with the arguments typed; {{value}} is that result */
	previewSheetFunctionResult: "Result: {{value}}",
	/** Function Arguments dialog — button back to the list of functions */
	previewSheetFunctionBack: "Back to functions",
	/** Function Arguments dialog — button that puts the function into the cell being edited */
	previewSheetInsertFunctionAction: "Insert",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_financial: "Financial",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_logical: "Logical",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_text: "Text",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_dateTime: "Date & Time",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_lookup: "Lookup & Reference",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_math: "Math & Trig",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_statistical: "Statistical",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_engineering: "Engineering",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_cube: "Cube",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_information: "Information",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_compatibility: "Compatibility",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_web: "Web",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_database: "Database",
	/** Function categories, as Excel names them */
	previewSheetFunctionCategory_addIn: "Add-in",
	/** Spreadsheet editor — Formulas tab group: tracing formulas and finding errors */
	previewSheetFormulaAuditingGroup: "Formula Auditing",
	/** Spreadsheet editor — Formulas tab button: draws arrows from the cells the active cell's formula reads (one level more each click) */
	previewSheetTracePrecedents: "Trace Precedents",
	/** Spreadsheet editor — Formulas tab button: draws arrows to the formulas that read the active cell (one level more each click) */
	previewSheetTraceDependents: "Trace Dependents",
	/** Spreadsheet editor — Formulas tab button: removes the tracing arrows */
	previewSheetRemoveArrows: "Remove Arrows",
	/** Spreadsheet editor — Formulas tab button: goes to the next cell holding an error value */
	previewSheetErrorChecking: "Error Checking",
	/** Toast after Trace Precedents when the active cell's formula reads no cells */
	previewSheetTraceNoPrecedents: "This cell's formula refers to no other cells.",
	/** Toast after Trace Dependents when no formula reads the active cell */
	previewSheetTraceNoDependents: "No formula refers to this cell.",
	/** Toast after Error Checking when no cell of the sheet holds an error */
	previewSheetErrorCheckingNone: "No cells on this sheet hold an error.",
	/** Toast after Trace Precedents, Trace Dependents or Error Checking when the workbook could not be read to answer (not that nothing was found) */
	previewSheetAuditFailed: "This spreadsheet couldn't be checked.",
	/** Spreadsheet status bar — shown while manual calculation leaves formulas waiting to be calculated */
	previewSheetCalculateStatus: "Calculate"
}
