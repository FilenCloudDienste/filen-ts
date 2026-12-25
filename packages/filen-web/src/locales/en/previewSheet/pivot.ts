// "preview" namespace, spreadsheet viewer — pivot tables: the Create PivotTable dialog, the PivotTable Fields side
// pane, and their messages. Spread into preview.ts; same catalog rules.
export const previewSheetPivot = {
	/** Spreadsheet Insert ribbon — button that opens the Create PivotTable dialog */
	previewSheetPivotInsert: "PivotTable",
	/** Spreadsheet Insert ribbon — the group holding the PivotTable button */
	previewSheetPivotRibbonTables: "Tables",
	/** Spreadsheet grid menu — opens the Create PivotTable dialog for the selected cells */
	previewSheetPivotInsertMenu: "Insert PivotTable…",
	/** Create PivotTable dialog — title */
	previewSheetPivotDialogTitle: "Create PivotTable",
	/** Create PivotTable dialog — description */
	previewSheetPivotDialogBody: "Choose the data to summarize and where the PivotTable goes.",
	/** Create PivotTable dialog — the cells the PivotTable reads, as a reference */
	previewSheetPivotDialogSource: "Table or range",
	/** Create PivotTable dialog — label of the choice of where the PivotTable goes */
	previewSheetPivotDialogPlace: "Where to put the PivotTable",
	/** Create PivotTable dialog — on a new sheet */
	previewSheetPivotDialogNewSheet: "New worksheet",
	/** Create PivotTable dialog — at a cell of a sheet the workbook has */
	previewSheetPivotDialogExisting: "Existing worksheet",
	/** Create PivotTable dialog — the cell the PivotTable starts at, as a reference */
	previewSheetPivotDialogLocation: "Location",
	/** Create PivotTable dialog — the reference typed is not one */
	previewSheetPivotDialogInvalid: "Enter a reference such as Sheet1!A1:D20.",
	/** Create PivotTable dialog — submit button */
	previewSheetPivotDialogCreate: "Create",
	/** PivotTable Fields side pane — heading */
	previewSheetPivotPanel: "PivotTable Fields",
	/** PivotTable Fields side pane — close button */
	previewSheetPivotPanelClose: "Close PivotTable Fields",
	/** Spreadsheet grid menu, on a PivotTable — opens the PivotTable Fields pane */
	previewSheetPivotShowFields: "Show Field List",
	/** PivotTable Fields pane and grid menu — calculates the PivotTable again from its data */
	previewSheetPivotRefresh: "Refresh",
	/** PivotTable Fields pane — while the PivotTable is read */
	previewSheetPivotLoading: "Reading the PivotTable…",
	/** PivotTable Fields pane — the PivotTable it showed was removed (undone, deleted) */
	previewSheetPivotGone: "This PivotTable is no longer here.",
	/** PivotTable Fields pane — the PivotTable holds what this editor can't change without losing it */
	previewSheetPivotReadOnly: "This PivotTable has settings that can't be changed here. It can still be refreshed.",
	/** PivotTable Fields pane — the PivotTable uses what this app can't calculate */
	previewSheetPivotNoRefresh: "This PivotTable uses features that can't be calculated here.",
	/** PivotTable Fields pane — above the list of the source's columns */
	previewSheetPivotFieldsHint: "Choose fields to add to the report",
	/** PivotTable Fields pane — the four areas fields go in */
	previewSheetPivotAreaFilters: "Filters",
	previewSheetPivotAreaColumns: "Columns",
	previewSheetPivotAreaRows: "Rows",
	previewSheetPivotAreaValues: "Values",
	/** PivotTable Fields pane — an area holding no field */
	previewSheetPivotAreaEmpty: "No fields",
	/** PivotTable Fields pane — the menu of a field in an area */
	previewSheetPivotFieldMenu: "Options for {{name}}",
	previewSheetPivotMoveUp: "Move up",
	previewSheetPivotMoveDown: "Move down",
	/** PivotTable Fields pane — moves a field to another area ({{area}}: Filters, Columns, Rows, Values) */
	previewSheetPivotMoveTo: "Move to {{area}}",
	previewSheetPivotRemove: "Remove field",
	/** PivotTable Fields pane — submenu of how a value field is summarized */
	previewSheetPivotSummarize: "Summarize values by",
	/** PivotTable Fields pane — button that filters a field's items */
	previewSheetPivotFilterItems: "Filter {{name}}",
	/** PivotTable Fields pane — the item filter's first checkbox, for every item */
	previewSheetPivotSelectAll: "(Select all)",
	/** PivotTable Fields pane — applies the item filter */
	previewSheetPivotFilterApply: "OK",
	/** PivotTable Fields pane — the item filter lists only the first items */
	previewSheetPivotMoreItems: "Only the first {{count}} items are listed.",
	/** PivotTable Fields pane — the cells the PivotTable reads */
	previewSheetPivotSource: "Data source",
	/** PivotTable Fields pane — applies a new data source */
	previewSheetPivotChangeSource: "Change source",
	/** PivotTable Fields pane — compact or tabular layout */
	previewSheetPivotLayout: "Report layout",
	previewSheetPivotLayoutCompact: "Compact form",
	previewSheetPivotLayoutTabular: "Tabular form",
	/** Summary functions of a value field */
	previewSheetPivotFnSum: "Sum",
	previewSheetPivotFnCount: "Count",
	previewSheetPivotFnAverage: "Average",
	previewSheetPivotFnMax: "Max",
	previewSheetPivotFnMin: "Min",
	previewSheetPivotFnProduct: "Product",
	previewSheetPivotFnCountNums: "Count Numbers",
	previewSheetPivotFnStdDev: "StdDev",
	previewSheetPivotFnStdDevp: "StdDevp",
	previewSheetPivotFnVar: "Var",
	previewSheetPivotFnVarp: "Varp",
	/** Label a new PivotTable writes into the sheet above its row items */
	previewSheetPivotRowLabels: "Row Labels",
	/** Label a new PivotTable writes into the sheet above its column items */
	previewSheetPivotColumnLabels: "Column Labels",
	/** Heading a PivotTable writes into the sheet above a value field, as "Sum of Sales"; {{function}} is the summary function's name (Sum, Count, Average…), {{field}} the name of the summarized column */
	previewSheetPivotDataField: "{{function}} of {{field}}",
	/** Toast — a PivotTable edit refused for what it holds */
	previewSheetPivotUnsupported: "This PivotTable uses features that can't be changed here.",
	/** Toast — the PivotTable would cover cells in use */
	previewSheetPivotOverlap: "A PivotTable can't cover cells that hold data, another PivotTable, a table or merged cells.",
	/** Toast — the PivotTable's data can't be read */
	previewSheetPivotSourceInvalid: "Every column of the PivotTable's data needs a heading in its first row."
}
