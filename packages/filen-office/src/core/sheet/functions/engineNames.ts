// Names of the engine-only functions the engine's formula text calls (refs/formulaRefs.ts writes them; the plugins in formula/functions
// define them). Kept apart from the plugins so formula text can be written without loading the engine.

// FILEN.CRITERION(value): a criteria argument of COUNTIF and its kind, an empty cell read as 0.
export const CRITERION_FUNCTION = "FILEN.CRITERION"

// FILEN.INTERSECT(range): the cell of a range in the formula's own row or column, as Excel reads a range where one
// value is wanted (implicit intersection), on any sheet.
export const INTERSECT_FUNCTION = "FILEN.INTERSECT"

// FILEN.CALL(lambda, value1, ...): a LAMBDA called, one a LET or LAMBDA name holds (f(1)) or written in place
// (LAMBDA(x,x+1)(1)), which the engine has no syntax for.
export const CALL_FUNCTION = "FILEN.CALL"

// FILEN.SPILL(formula): a dynamic-array formula, its array spilled over the cells beside and below it.
export const SPILL_FUNCTION = "FILEN.SPILL"

// FILEN.ANCHOR(cell): the cells the dynamic-array formula at the cell spills over (A1#, stored as ANCHORARRAY(A1)).
export const ANCHOR_FUNCTION = "FILEN.ANCHOR"

// FILEN.NULL(): Excel's #NULL!, what an intersection of references that do not meet gives (A1:A3 B1:B3).
export const NULL_FUNCTION = "FILEN.NULL"

// FILEN.OFFSET(reference, rows, cols, [height], [width]): OFFSET with an argument the engine cannot resolve as it
// parses (anything but an integer literal, or one left empty).
export const OFFSET_FUNCTION = "FILEN.OFFSET"

// FILEN.RANGE(reference, reference): the range from one reference to the other (A1:INDEX(A:A,3)), either a function's.
export const RANGE_FUNCTION = "FILEN.RANGE"

// FILEN.INDEXREF(reference, row_num, [column_num], [area_num]): INDEX giving the reference, a single cell's too, at an
// end of a range.
export const INDEX_REFERENCE_FUNCTION = "FILEN.INDEXREF"

// FILEN.TABLE(mode, formulas, input, values, [input2, values2]): a data table (Excel's TABLE(), a what-if analysis)
// calculated whole: each of its cells is a formula cell's result with an input cell taking a value of the table's row
// or column of values. Mode 0: values down a column, a formula per column; 1: values across a row, a formula per row;
// 2: one formula, `input` taking the row of values and `input2` the column.
export const TABLE_FUNCTION = "FILEN.TABLE"

// FILEN.MULTIPLEOPERATIONS(formula, input, value, [input2, value2]): OpenFormula's MULTIPLE.OPERATIONS (ODF 1.3 Part 4):
// the formula cell's result with the input cell (and input2) taking the value cell's value, calculated as one
// case of a data table.
export const MULTIPLE_OPERATIONS_FUNCTION = "FILEN.MULTIPLEOPERATIONS"

// LibreOffice functions with no SpreadsheetML counterpart, as an OpenDocument spreadsheet's engine calculates them
// (formula/functions/openDocument.ts): EASTERSUNDAY(year); ORG.OPENOFFICE.DAYSINMONTH(date), DAYSINYEAR(date),
// WEEKSINYEAR(date), ISLEAPYEAR(date); ORG.OPENOFFICE.WEEKS(start, end, mode), MONTHS, YEARS; ORG.OPENOFFICE.ROT13(text);
// ORG.OPENOFFICE.STYLE(style, [time], [style2]).
export const EASTER_SUNDAY_FUNCTION = "FILEN.EASTERSUNDAY"
export const DAYS_IN_MONTH_FUNCTION = "FILEN.DAYSINMONTH"
export const DAYS_IN_YEAR_FUNCTION = "FILEN.DAYSINYEAR"
export const WEEKS_IN_YEAR_FUNCTION = "FILEN.WEEKSINYEAR"
export const IS_LEAP_YEAR_FUNCTION = "FILEN.ISLEAPYEAR"
export const WEEKS_FUNCTION = "FILEN.WEEKS"
export const MONTHS_FUNCTION = "FILEN.MONTHS"
export const YEARS_FUNCTION = "FILEN.YEARS"
export const ROT13_FUNCTION = "FILEN.ROT13"
export const STYLE_FUNCTION = "FILEN.STYLE"

// FILEN.EXTERNAL(id): the cells of another workbook a reference names, as the values the file keeps of them
// (formula/externalValues.ts).
export const EXTERNAL_FUNCTION = "FILEN.EXTERNAL"

// FILEN.GOALSEEK(formula, target, input): Goal Seek (a what-if analysis), calculated where no cell holds it: the value
// of the input cell for which the formula cell gives the target, found by calculating the cells between them with the
// input taking values in turn, nothing written. A row of three: 1 when found (0 for the nearest it came), the input's
// value, the formula's result there.
export const GOAL_SEEK_FUNCTION = "FILEN.GOALSEEK"
