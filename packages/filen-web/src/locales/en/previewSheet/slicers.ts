// "preview" namespace, spreadsheet viewer — slicers and timelines (filter panes over tables and pivot tables). Spread
// into preview.ts; same catalog rules.
export const previewSheetSlicers = {
	/** Slicer header button — toggles selecting several items with plain clicks */
	previewSheetSlicerMultiSelect: "Multi-select",
	/** Slicer and timeline header button — selects every item again, removing the filter */
	previewSheetSlicerClear: "Clear filter",
	/** Slicer — shown while its items load */
	previewSheetSlicerLoading: "Loading…",
	/** Slicer — shown when the filter it belongs to can't be found or read */
	previewSheetSlicerUnavailable: "This slicer's data couldn't be read.",
	/** Slicer — more values than it lists */
	previewSheetSlicerMore: "Only the first 10,000 items are shown.",
	/** Accessible name of a slicer with neither alt text nor a name */
	previewSheetObjectSlicer: "Slicer",
	/** Accessible name of a timeline with neither alt text nor a name */
	previewSheetObjectTimeline: "Timeline",
	/** Timeline — the label when every date is included */
	previewSheetTimelineAll: "All periods",
	/** Timeline — accessible name of the level menu, which sets how long a period each cell covers */
	previewSheetTimelineLevel: "Time level",
	/** Timeline — level menu: one cell per year */
	previewSheetTimelineYears: "Years",
	/** Timeline — level menu: one cell per quarter */
	previewSheetTimelineQuarters: "Quarters",
	/** Timeline — level menu: one cell per month */
	previewSheetTimelineMonths: "Months",
	/** Timeline — level menu: one cell per day */
	previewSheetTimelineDays: "Days",
	/** Timeline — a quarter's cell; {{quarter}} is 1 to 4 */
	previewSheetTimelineQuarter: "Q{{quarter}}",
	/** Timeline — shown when the dates it filters can't be read */
	previewSheetTimelineUnavailable: "This timeline's dates couldn't be read.",
	/** Insert ribbon group holding Slicer and Timeline */
	previewSheetRibbonFilters: "Filters",
	/** Insert ribbon button — adds slicers for fields of the table or pivot table at the active cell */
	previewSheetInsertSlicer: "Slicer",
	/** Insert ribbon button — adds a timeline for a date field of the pivot table at the active cell */
	previewSheetInsertTimeline: "Timeline",
	/** Insert Slicers dialog title */
	previewSheetSlicerInsertTitle: "Insert slicers",
	/** Insert Slicers dialog description; {{name}} is the table or pivot table */
	previewSheetSlicerInsertDescription: "Pick the fields of {{name}} to filter by. Each one gets its own slicer.",
	/** Insert Timeline dialog title */
	previewSheetTimelineInsertTitle: "Insert timeline",
	/** Insert Timeline dialog description; {{name}} is the pivot table */
	previewSheetTimelineInsertDescription: "Pick the date field of {{name}} to filter by.",
	/** Insert Slicers / Timeline dialog — accessible name of the field list */
	previewSheetSlicerInsertFields: "Fields",
	/** Insert Slicers dialog — a field whose header is empty */
	previewSheetSlicerInsertUnnamed: "(no name)",
	/** Insert Slicers / Timeline dialog submit button */
	previewSheetSlicerInsertAction: "Insert",
	/** Toast — Insert Slicer with the active cell outside every table and pivot table */
	previewSheetSlicerNoSource: "Select a cell in a table or pivot table first.",
	/** Toast — Insert Timeline with the active cell outside every pivot table with a date field */
	previewSheetTimelineNoSource: "Select a cell in a pivot table that has a date field first.",
	/** Toast — Insert Slicer or Timeline in an OpenDocument spreadsheet */
	previewSheetSlicerOds: "OpenDocument spreadsheets don't keep slicers or timelines. Save as .xlsx to add them.",
	/** Toast — a slicer or timeline can't be used: its table, pivot table or cache is missing or damaged */
	previewSheetSlicerRefused: "This slicer can't filter here: what it filters couldn't be found or read."
}
