// "preview" namespace, spreadsheet viewer — conditional formatting: the toolbar's menu of presets, the quick rule
// dialogs, the formatting rule editor and the rules manager. Spread into preview.ts; same catalog rules.
export const previewSheetConditionalFormatting = {
	/** Spreadsheet ribbon — the Home tab group holding the conditional formatting menu */
	previewSheetRibbonStyles: "Styles",
	/** Spreadsheet ribbon — the conditional formatting menu's button */
	previewSheetCf: "Conditional formatting",
	/** Conditional formatting menu — submenu of rules comparing cell values */
	previewSheetCfHighlight: "Highlight cells rules",
	/** Conditional formatting menu — submenu of rules for the highest or lowest values */
	previewSheetCfTopBottom: "Top/bottom rules",
	/** Conditional formatting menu — submenu of data bar presets */
	previewSheetCfDataBars: "Data bars",
	/** Conditional formatting menu — submenu of colour scale presets */
	previewSheetCfColorScales: "Color scales",
	/** Conditional formatting menu — submenu of icon set presets */
	previewSheetCfIconSets: "Icon sets",
	/** Conditional formatting menu — opens the formatting rule editor for a new rule */
	previewSheetCfNewRule: "New rule…",
	/** Conditional formatting menu — submenu removing rules */
	previewSheetCfClear: "Clear rules",
	/** Conditional formatting menu — removes the rules from the selected cells */
	previewSheetCfClearSelection: "Clear rules from selected cells",
	/** Conditional formatting menu — removes every rule of the sheet */
	previewSheetCfClearSheet: "Clear rules from entire sheet",
	/** Conditional formatting menu — opens the rules manager */
	previewSheetCfManage: "Manage rules…",
	/** Highlight cells rules item */
	previewSheetCfQuickGreater: "Greater than…",
	/** Highlight cells rules item */
	previewSheetCfQuickLess: "Less than…",
	/** Highlight cells rules item */
	previewSheetCfQuickBetween: "Between…",
	/** Highlight cells rules item */
	previewSheetCfQuickEqual: "Equal to…",
	/** Highlight cells rules item */
	previewSheetCfQuickText: "Text that contains…",
	/** Highlight cells rules item */
	previewSheetCfQuickDate: "A date occurring…",
	/** Highlight cells rules item */
	previewSheetCfQuickDuplicates: "Duplicate values…",
	/** Top/bottom rules item */
	previewSheetCfQuickTop: "Top 10 items…",
	/** Top/bottom rules item */
	previewSheetCfQuickTopPercent: "Top 10%…",
	/** Top/bottom rules item */
	previewSheetCfQuickBottom: "Bottom 10 items…",
	/** Top/bottom rules item */
	previewSheetCfQuickBottomPercent: "Bottom 10%…",
	/** Top/bottom rules item */
	previewSheetCfQuickAbove: "Above average…",
	/** Top/bottom rules item */
	previewSheetCfQuickBelow: "Below average…",
	/** Quick rule dialog — what the value field means */
	previewSheetCfPromptGreater: "Format cells that are greater than:",
	/** Quick rule dialog — what the value field means */
	previewSheetCfPromptLess: "Format cells that are less than:",
	/** Quick rule dialog — what the value fields mean */
	previewSheetCfPromptBetween: "Format cells that are between:",
	/** Quick rule dialog — what the value field means */
	previewSheetCfPromptEqual: "Format cells that are equal to:",
	/** Quick rule dialog — what the text field means */
	previewSheetCfPromptText: "Format cells that contain the text:",
	/** Quick rule dialog — what the date choice means */
	previewSheetCfPromptDate: "Format cells that contain a date occurring:",
	/** Quick rule dialog — what the duplicate choice means */
	previewSheetCfPromptDuplicates: "Format cells that contain:",
	/** Quick rule dialog — what the count field means */
	previewSheetCfPromptTop: "Format cells that rank in the top:",
	/** Quick rule dialog — what the count field means */
	previewSheetCfPromptBottom: "Format cells that rank in the bottom:",
	/** Quick rule dialog — the rule needs no value */
	previewSheetCfPromptAbove: "Format cells that are above the average of the selected range.",
	/** Quick rule dialog — the rule needs no value */
	previewSheetCfPromptBelow: "Format cells that are below the average of the selected range.",
	/** Quick rule dialog — the second value of a between rule */
	previewSheetCfAnd: "and",
	/** Quick rule dialog — the look applied to matching cells */
	previewSheetCfWith: "with",
	/** Quick rule dialog — hint under a value field */
	previewSheetCfValueHint: "A number, text, or a formula starting with =.",
	/** Highlight style preset */
	previewSheetCfStyleLightRed: "Light red fill with dark red text",
	/** Highlight style preset */
	previewSheetCfStyleYellow: "Yellow fill with dark yellow text",
	/** Highlight style preset */
	previewSheetCfStyleGreen: "Green fill with dark green text",
	/** Highlight style preset */
	previewSheetCfStyleLightRedFill: "Light red fill",
	/** Highlight style preset */
	previewSheetCfStyleRedText: "Red text",
	/** Highlight style preset */
	previewSheetCfStyleRedBorder: "Red border",
	/** Highlight style choice — the formatting rule editor's own format */
	previewSheetCfStyleCustom: "Custom format…",
	/** Duplicate values choice */
	previewSheetCfDuplicate: "Duplicate",
	/** Duplicate values choice */
	previewSheetCfUnique: "Unique",
	/** Date occurring choice */
	previewSheetCfPeriodYesterday: "Yesterday",
	/** Date occurring choice */
	previewSheetCfPeriodToday: "Today",
	/** Date occurring choice */
	previewSheetCfPeriodTomorrow: "Tomorrow",
	/** Date occurring choice */
	previewSheetCfPeriodLast7Days: "In the last 7 days",
	/** Date occurring choice */
	previewSheetCfPeriodLastWeek: "Last week",
	/** Date occurring choice */
	previewSheetCfPeriodThisWeek: "This week",
	/** Date occurring choice */
	previewSheetCfPeriodNextWeek: "Next week",
	/** Date occurring choice */
	previewSheetCfPeriodLastMonth: "Last month",
	/** Date occurring choice */
	previewSheetCfPeriodThisMonth: "This month",
	/** Date occurring choice */
	previewSheetCfPeriodNextMonth: "Next month",
	/** Data bars submenu — heading */
	previewSheetCfGradientFill: "Gradient fill",
	/** Data bars submenu — heading */
	previewSheetCfSolidFill: "Solid fill",
	/** Data bar colour */
	previewSheetCfColorBlue: "Blue",
	/** Data bar colour */
	previewSheetCfColorGreen: "Green",
	/** Data bar colour */
	previewSheetCfColorRed: "Red",
	/** Data bar colour */
	previewSheetCfColorOrange: "Orange",
	/** Data bar colour */
	previewSheetCfColorLightBlue: "Light blue",
	/** Data bar colour */
	previewSheetCfColorPurple: "Purple",
	/** Data bar preset — {{color}} is a colour name */
	previewSheetCfDataBarPreset: "{{color}} data bar",
	/** Colour scale preset — its colours from the highest value's */
	previewSheetCfScaleGreenYellowRed: "Green - yellow - red",
	/** Colour scale preset */
	previewSheetCfScaleRedYellowGreen: "Red - yellow - green",
	/** Colour scale preset */
	previewSheetCfScaleGreenWhiteRed: "Green - white - red",
	/** Colour scale preset */
	previewSheetCfScaleRedWhiteGreen: "Red - white - green",
	/** Colour scale preset */
	previewSheetCfScaleBlueWhiteRed: "Blue - white - red",
	/** Colour scale preset */
	previewSheetCfScaleRedWhiteBlue: "Red - white - blue",
	/** Colour scale preset */
	previewSheetCfScaleWhiteRed: "White - red",
	/** Colour scale preset */
	previewSheetCfScaleRedWhite: "Red - white",
	/** Colour scale preset */
	previewSheetCfScaleGreenWhite: "Green - white",
	/** Colour scale preset */
	previewSheetCfScaleWhiteGreen: "White - green",
	/** Colour scale preset */
	previewSheetCfScaleGreenYellow: "Green - yellow",
	/** Colour scale preset */
	previewSheetCfScaleYellowGreen: "Yellow - green",
	/** Icon sets submenu — heading */
	previewSheetCfIconsDirectional: "Directional",
	/** Icon sets submenu — heading */
	previewSheetCfIconsShapes: "Shapes",
	/** Icon sets submenu — heading */
	previewSheetCfIconsIndicators: "Indicators",
	/** Icon sets submenu — heading */
	previewSheetCfIconsRatings: "Ratings",
	/** Icon set */
	previewSheetCfIcon3Arrows: "3 arrows (colored)",
	/** Icon set */
	previewSheetCfIcon3ArrowsGray: "3 arrows (gray)",
	/** Icon set */
	previewSheetCfIcon3Flags: "3 flags",
	/** Icon set */
	previewSheetCfIcon3TrafficLights1: "3 traffic lights (unrimmed)",
	/** Icon set */
	previewSheetCfIcon3TrafficLights2: "3 traffic lights (rimmed)",
	/** Icon set */
	previewSheetCfIcon3Signs: "3 signs",
	/** Icon set */
	previewSheetCfIcon3Symbols: "3 symbols (circled)",
	/** Icon set */
	previewSheetCfIcon3Symbols2: "3 symbols (uncircled)",
	/** Icon set */
	previewSheetCfIcon4Arrows: "4 arrows (colored)",
	/** Icon set */
	previewSheetCfIcon4ArrowsGray: "4 arrows (gray)",
	/** Icon set */
	previewSheetCfIcon4RedToBlack: "Red to black",
	/** Icon set */
	previewSheetCfIcon4Rating: "4 ratings",
	/** Icon set */
	previewSheetCfIcon4TrafficLights: "4 traffic lights",
	/** Icon set */
	previewSheetCfIcon5Arrows: "5 arrows (colored)",
	/** Icon set */
	previewSheetCfIcon5ArrowsGray: "5 arrows (gray)",
	/** Icon set */
	previewSheetCfIcon5Rating: "5 ratings",
	/** Icon set */
	previewSheetCfIcon5Quarters: "5 quarters",
	/** Formatting rule editor — title for a new rule */
	previewSheetCfNewRuleTitle: "New formatting rule",
	/** Formatting rule editor — title for an existing rule */
	previewSheetCfEditRuleTitle: "Edit formatting rule",
	/** Formatting rule editor — what it does */
	previewSheetCfRuleBody: "Choose which cells the rule formats and how they look.",
	/** Formatting rule editor — the kind of rule */
	previewSheetCfRuleType: "Rule type",
	/** Rule type */
	previewSheetCfTypeScale2: "2-color scale",
	/** Rule type */
	previewSheetCfTypeScale3: "3-color scale",
	/** Rule type */
	previewSheetCfTypeDataBar: "Data bar",
	/** Rule type */
	previewSheetCfTypeIconSet: "Icon set",
	/** Rule type */
	previewSheetCfTypeCellIs: "Cell value",
	/** Rule type */
	previewSheetCfTypeText: "Specific text",
	/** Rule type */
	previewSheetCfTypeDate: "Dates occurring",
	/** Rule type */
	previewSheetCfTypeBlanks: "Blanks",
	/** Rule type */
	previewSheetCfTypeErrors: "Errors",
	/** Rule type */
	previewSheetCfTypeTop: "Top or bottom ranked values",
	/** Rule type */
	previewSheetCfTypeAverage: "Above or below average",
	/** Rule type */
	previewSheetCfTypeDuplicates: "Unique or duplicate values",
	/** Rule type */
	previewSheetCfTypeFormula: "Use a formula",
	/** Rule editor — comparison of a cell value */
	previewSheetCfOperator: "Comparison",
	/** Comparison */
	previewSheetCfOpBetween: "between",
	/** Comparison */
	previewSheetCfOpNotBetween: "not between",
	/** Comparison */
	previewSheetCfOpEqual: "equal to",
	/** Comparison */
	previewSheetCfOpNotEqual: "not equal to",
	/** Comparison */
	previewSheetCfOpGreater: "greater than",
	/** Comparison */
	previewSheetCfOpLess: "less than",
	/** Comparison */
	previewSheetCfOpGreaterOrEqual: "greater than or equal to",
	/** Comparison */
	previewSheetCfOpLessOrEqual: "less than or equal to",
	/** Text comparison */
	previewSheetCfOpContains: "containing",
	/** Text comparison */
	previewSheetCfOpNotContains: "not containing",
	/** Text comparison */
	previewSheetCfOpBeginsWith: "beginning with",
	/** Text comparison */
	previewSheetCfOpEndsWith: "ending with",
	/** Rule editor field */
	previewSheetCfValue: "Value",
	/** Rule editor field */
	previewSheetCfMinimum: "Minimum",
	/** Rule editor field */
	previewSheetCfMaximum: "Maximum",
	/** Rule editor field */
	previewSheetCfText: "Text",
	/** Rule editor field — a formula deciding which cells are formatted */
	previewSheetCfFormula: "Format values where this formula is true",
	/** Rule editor field */
	previewSheetCfPeriod: "Date",
	/** Rule editor choice — blanks or not */
	previewSheetCfCells: "Cells",
	/** Blanks choice */
	previewSheetCfBlanks: "Blank",
	/** Blanks choice */
	previewSheetCfNoBlanks: "Not blank",
	/** Errors choice */
	previewSheetCfErrors: "With errors",
	/** Errors choice */
	previewSheetCfNoErrors: "Without errors",
	/** Top/bottom choice */
	previewSheetCfTop: "Top",
	/** Top/bottom choice */
	previewSheetCfBottom: "Bottom",
	/** Top/bottom rule — how many items */
	previewSheetCfRank: "Rank",
	/** Top/bottom rule — rank is a percentage of the range */
	previewSheetCfPercentOfRange: "% of the selected range",
	/** Average rule choice */
	previewSheetCfAbove: "Above",
	/** Average rule choice */
	previewSheetCfBelow: "Below",
	/** Average rule choice */
	previewSheetCfEqualOrAbove: "Equal to or above",
	/** Average rule choice */
	previewSheetCfEqualOrBelow: "Equal to or below",
	/** Average rule — standard deviations from it */
	previewSheetCfStdDev: "Standard deviations",
	/** Rule editor — heading of a colour scale's or bar's lowest point */
	previewSheetCfLowest: "Minimum",
	/** Rule editor — heading of a colour scale's middle point */
	previewSheetCfMidpoint: "Midpoint",
	/** Rule editor — heading of a colour scale's or bar's highest point */
	previewSheetCfHighest: "Maximum",
	/** Rule editor — accessible name of a threshold's list of kinds (number, percent, formula…) */
	previewSheetCfValueType: "Value type",
	/** Threshold kind */
	previewSheetCfKindAuto: "Automatic",
	/** Threshold kind */
	previewSheetCfKindMin: "Lowest value",
	/** Threshold kind */
	previewSheetCfKindMax: "Highest value",
	/** Threshold kind */
	previewSheetCfKindNumber: "Number",
	/** Threshold kind */
	previewSheetCfKindPercent: "Percent",
	/** Threshold kind */
	previewSheetCfKindPercentile: "Percentile",
	/** Threshold kind */
	previewSheetCfKindFormula: "Formula",
	/** Rule editor field */
	previewSheetCfColor: "Color",
	/** Data bar fill choice */
	previewSheetCfFill: "Fill",
	/** Rule editor switch — data bars and icons without the cell's value */
	previewSheetCfShowOnly: "Show bar or icon only",
	/** Icon set — style choice */
	previewSheetCfIconStyle: "Icon style",
	/** Icon set switch */
	previewSheetCfReverse: "Reverse icon order",
	/** Icon set — label of a threshold row, {{number}} counts from the second icon */
	previewSheetCfIconWhen: "Icon {{number}} when value is",
	/** Icon set threshold comparison */
	previewSheetCfAtLeast: ">=",
	/** Icon set threshold comparison */
	previewSheetCfMoreThan: ">",
	/** Rule editor — heading of the format section */
	previewSheetCfFormat: "Format",
	/** Rule editor — format option */
	previewSheetCfBold: "Bold",
	/** Rule editor — format option */
	previewSheetCfItalic: "Italic",
	/** Rule editor — format option */
	previewSheetCfUnderline: "Underline",
	/** Rule editor — format option */
	previewSheetCfStrikethrough: "Strikethrough",
	/** Rule editor — format colour */
	previewSheetCfFontColor: "Font color",
	/** Rule editor — format colour */
	previewSheetCfFillColor: "Fill color",
	/** Rule editor — format colour */
	previewSheetCfBorderColor: "Border color",
	/** Rule editor — colour picker choice for no colour */
	previewSheetCfNoColor: "None",
	/** Rule editor — sample text showing the format */
	previewSheetCfPreview: "AaBbCcYyZz",
	/** Rule dialogs — a value or formula the file cannot take */
	previewSheetCfInvalidValue: "Enter a valid number, text or formula.",
	/** Rule dialogs — text or a list longer than the file takes */
	previewSheetCfTooLong: "That is longer than a rule can hold.",
	/** Rules manager — title */
	previewSheetCfManageTitle: "Conditional formatting rules",
	/** Rules manager — what it does */
	previewSheetCfManageBody: "Rules higher in the list are applied first.",
	/** Rules manager — the sheet's rules do not read, or are too many to edit */
	previewSheetCfManageUnreadable: "This sheet's conditional formatting can't be edited here.",
	/** Rules manager — the rules could not be loaded */
	previewSheetCfManageFailed: "Couldn't load the conditional formatting rules.",
	/** Rules manager — which rules it lists */
	previewSheetCfShowFor: "Show rules for",
	/** Rules manager — list choice */
	previewSheetCfShowSelection: "Current selection",
	/** Rules manager — list choice */
	previewSheetCfShowSheet: "This worksheet",
	/** Rules manager — button */
	previewSheetCfEditRule: "Edit rule…",
	/** Rules manager — button */
	previewSheetCfDeleteRule: "Delete rule",
	/** Rules manager — button */
	previewSheetCfMoveUp: "Move up",
	/** Rules manager — button */
	previewSheetCfMoveDown: "Move down",
	/** Rules manager — column heading */
	previewSheetCfColumnRule: "Rule",
	/** Rules manager — column heading */
	previewSheetCfColumnAppliesTo: "Applies to",
	/** Rules manager — column heading */
	previewSheetCfColumnStop: "Stop if true",
	/** Rules manager — no rule to list */
	previewSheetCfNoRules: "No conditional formatting rules.",
	/** Rules manager — a range list that does not read */
	previewSheetCfInvalidRange: "Enter cells such as =$A$1:$B$10.",
	/** Rule dialogs and rules manager — applies the changes and closes */
	previewSheetCfOk: "OK",
	/** Rules manager description — {{value}} is the compared value */
	previewSheetCfDescCellIs: "Cell value {{operator}} {{value}}",
	/** Rules manager description — {{first}} and {{second}} are the compared values */
	previewSheetCfDescCellBetween: "Cell value {{operator}} {{first}} and {{second}}",
	/** Rules manager description */
	previewSheetCfDescText: 'Cell value {{operator}} "{{text}}"',
	/** Rules manager description */
	previewSheetCfDescDate: "Date occurring: {{period}}",
	/** Rules manager description */
	previewSheetCfDescTop: "Top {{rank}}",
	/** Rules manager description */
	previewSheetCfDescTopPercent: "Top {{rank}}%",
	/** Rules manager description */
	previewSheetCfDescBottom: "Bottom {{rank}}",
	/** Rules manager description */
	previewSheetCfDescBottomPercent: "Bottom {{rank}}%",
	/** Rules manager description */
	previewSheetCfDescAbove: "Above average",
	/** Rules manager description */
	previewSheetCfDescBelow: "Below average",
	/** Rules manager description */
	previewSheetCfDescEqualOrAbove: "Equal to or above average",
	/** Rules manager description */
	previewSheetCfDescEqualOrBelow: "Equal to or below average",
	/** Rules manager description — {{deviations}} is how many standard deviations from the average */
	previewSheetCfDescAboveDeviations: "Above average, standard deviations: {{deviations}}",
	/** Rules manager description — {{deviations}} is how many standard deviations from the average */
	previewSheetCfDescBelowDeviations: "Below average, standard deviations: {{deviations}}",
	/** Rules manager description — {{deviations}} is how many standard deviations from the average */
	previewSheetCfDescEqualOrAboveDeviations: "Equal to or above average, standard deviations: {{deviations}}",
	/** Rules manager description — {{deviations}} is how many standard deviations from the average */
	previewSheetCfDescEqualOrBelowDeviations: "Equal to or below average, standard deviations: {{deviations}}",
	/** Rules manager description */
	previewSheetCfDescFormula: "Formula: {{formula}}",
	/** Rules manager description */
	previewSheetCfDescDuplicate: "Duplicate values",
	/** Rules manager description */
	previewSheetCfDescUnique: "Unique values",
	/** Rules manager description */
	previewSheetCfDescScale: "Graded color scale",
	/** Rules manager description — a rule this editor lists but cannot change */
	previewSheetCfDescOther: "Other rule (kept as it is)"
}
