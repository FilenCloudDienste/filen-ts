// "preview" namespace, spreadsheet viewer — What-If Analysis (Data tab): Goal Seek, Data Table and the Scenario
// Manager. Spread into preview.ts; same catalog rules.
export const previewSheetWhatIf = {
	/** Spreadsheet ribbon (Data tab) — the group holding What-If Analysis */
	previewSheetRibbonForecast: "Forecast",
	/** Spreadsheet ribbon (Data tab) — the menu of what-if tools */
	previewSheetWhatIf: "What-If Analysis",
	/** What-If Analysis menu — opens the Scenario Manager */
	previewSheetScenarioManager: "Scenario Manager…",
	/** What-If Analysis menu — opens Goal Seek */
	previewSheetGoalSeek: "Goal Seek…",
	/** What-If Analysis menu — opens Data Table */
	previewSheetDataTable: "Data Table…",
	/** Goal Seek dialog — its title */
	previewSheetGoalSeekTitle: "Goal Seek",
	/** Goal Seek dialog — what it does */
	previewSheetGoalSeekBody: "Finds the value of one cell that makes a formula give the result you want.",
	/** Goal Seek dialog — the cell holding the formula */
	previewSheetGoalSeekSetCell: "Set cell",
	/** Goal Seek dialog — the result wanted */
	previewSheetGoalSeekToValue: "To value",
	/** Goal Seek dialog — the cell whose value is changed */
	previewSheetGoalSeekByChanging: "By changing cell",
	/** Goal Seek dialog — the button that runs it */
	previewSheetGoalSeekApply: "Seek",
	/** Goal Seek status — its title */
	previewSheetGoalSeekStatusTitle: "Goal Seek status",
	/** Goal Seek status — a solution was found; {{cell}} is the formula cell, e.g. B5 */
	previewSheetGoalSeekFound: "Goal Seeking with cell {{cell}} found a solution.",
	/** Goal Seek status — no exact solution; the nearest value is shown */
	previewSheetGoalSeekNotFound: "Goal Seeking with cell {{cell}} may not have found a solution. The closest value is kept in the sheet.",
	/** Goal Seek status — the label of the result wanted */
	previewSheetGoalSeekTarget: "Target value",
	/** Goal Seek status — the label of the result now */
	previewSheetGoalSeekCurrent: "Current value",
	/** Goal Seek status — keeps the value found (Cancel takes it back) */
	previewSheetGoalSeekKeep: "OK",
	/** Toast — Goal Seek's set cell holds no formula */
	previewSheetGoalSeekNeedsFormula: "The set cell must contain a formula.",
	/** Toast — Goal Seek's changing cell holds a formula or text */
	previewSheetGoalSeekNeedsValue: "The changing cell must contain a number, not a formula or text, and differ from the set cell.",
	/** Toast — no value tried gave the formula a number */
	previewSheetGoalSeekNoResult: "Goal Seek found no value for which the formula gives a number.",
	/** Data Table dialog — its title */
	previewSheetDataTableTitle: "Data Table",
	/** Data Table dialog — what it does; {{range}} is the selected range, e.g. A1:C5 */
	previewSheetDataTableBody:
		"Fills {{range}} with the results of its formulas for each value in its top row or left column. Give the cell those values stand in for.",
	/** Data Table dialog — the input cell for values across the top row */
	previewSheetDataTableRowInput: "Row input cell",
	/** Data Table dialog — the input cell for values down the left column */
	previewSheetDataTableColumnInput: "Column input cell",
	/** Data Table dialog — the button that makes the table */
	previewSheetDataTableApply: "Create",
	/** Toast — Data Table needs a selection of at least two rows and two columns */
	previewSheetDataTableSelect: "Select one range of at least two rows and two columns, its formulas and values included.",
	/** Toast — a Data Table input cell is missing or inside the table */
	previewSheetDataTableInputInvalid: "Give a row or column input cell outside the table.",
	/** Scenario Manager — its title */
	previewSheetScenarioManagerTitle: "Scenario Manager",
	/** Scenario Manager — what it does */
	previewSheetScenarioManagerBody: "Saved sets of values for changing cells. Show puts a scenario's values into its cells.",
	/** Scenario Manager — the accessible name of the list of scenarios */
	previewSheetScenarioList: "Scenarios",
	/** Scenario Manager — the sheet has no scenarios */
	previewSheetScenarioNone: "No scenarios defined. Choose Add to add one.",
	/** Scenario Manager — adds a scenario */
	previewSheetScenarioAdd: "Add…",
	/** Scenario Manager — edits the selected scenario */
	previewSheetScenarioEdit: "Edit…",
	/** Scenario Manager — deletes the selected scenario */
	previewSheetScenarioDelete: "Delete",
	/** Scenario Manager — writes the selected scenario's values into its cells */
	previewSheetScenarioShow: "Show",
	/** Scenario dialogs — the label of the changing cells */
	previewSheetScenarioChangingCells: "Changing cells",
	/** Scenario dialogs — the label of the comment */
	previewSheetScenarioComment: "Comment",
	/** Add scenario dialog — its title */
	previewSheetScenarioAddTitle: "Add scenario",
	/** Edit scenario dialog — its title */
	previewSheetScenarioEditTitle: "Edit scenario",
	/** Scenario dialog — the label of the scenario's name */
	previewSheetScenarioName: "Scenario name",
	/** Scenario dialog — the protection options' group */
	previewSheetScenarioProtection: "Protection",
	/** Scenario dialog — the scenario cannot be changed while the sheet is protected */
	previewSheetScenarioPreventChanges: "Prevent changes",
	/** Scenario dialog — the scenario is not listed while the sheet is protected */
	previewSheetScenarioHide: "Hide",
	/** Scenario dialog — goes on to the values */
	previewSheetScenarioNext: "Next",
	/** Scenario values dialog — its title */
	previewSheetScenarioValuesTitle: "Scenario values",
	/** Scenario values dialog — what it asks */
	previewSheetScenarioValuesBody: "Enter a value for each changing cell.",
	/** Scenario values dialog — saves the scenario */
	previewSheetScenarioSave: "Save",
	/** Scenario dialog and toast — the changing cells do not read */
	previewSheetScenarioCellsInvalid: "Enter up to 32 cells on this sheet, separated by commas, such as A1,B2:B4.",
	/** Toast — the scenario name is empty, too long or taken */
	previewSheetScenarioNameInvalid: "Give the scenario a name no other scenario on this sheet has.",
	/** Toast — a changing cell holds a formula */
	previewSheetScenarioFormula: "Changing cells cannot contain formulas.",
	/** Toast — a value is a formula, or one is missing */
	previewSheetScenarioValuesInvalid: "Enter a value, not a formula, for each changing cell.",
	/** Toast — the scenario is protected on this protected sheet */
	previewSheetScenarioLocked: "This scenario is protected. Unprotect the sheet to change it.",
	/** Toast — the scenario is gone (changed meanwhile) */
	previewSheetScenarioMissing: "That scenario no longer exists."
}
