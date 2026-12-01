// Excel's worksheet functions: the 521 names on Microsoft's "Excel functions (alphabetical)"
// (support.microsoft.com), each with its arguments and arity, category, volatility, the prefix a file stores it
// under and how this app calculates it. Data only, for autocomplete, signature help and the coverage tests.
//
// - Arguments: each function's syntax on its own page there (for FIND and the byte variants LEFTB, LENB, MIDB,
//   REPLACEB, RIGHTB, SEARCHB and FINDB, whose pages are retired, the Excel JavaScript API reference,
//   Excel.Functions, on learn.microsoft.com). A function that takes a function argument (LAMBDA's helpers) has it
//   as `function`. An id is the argument's name there in lower case; the numbering of an argument that repeats is
//   dropped ("number1, [number2], ..." is `number [number]...`), other numbered names are distinct arguments.
//   Ids are stable: they key ARGUMENT_LABELS, our own short wording, and later the labels' translations.
// - Arity: what the syntax allows, up to Excel's 255 arguments per function ("Excel specifications and limits").
//   A future function that repeats stops where the [MS-XLSX] 2.2.2 grammar stops it (254 or 253), and REDUCE and
//   SCAN take three there: their optional first argument still holds its place.
// - Prefix: the [MS-XLSX] 2.2.3 future functions are stored as "_xlfn.NAME" ("_xlfn._xlws." for FILTER and SORT).
//   Functions newer than that list, or missing from it and from the built-in table of [MS-XLSB] 2.5.98.10 (Ftab),
//   are stored as "_xlfn." too.
// - Volatility: "always" for those learn.microsoft.com's "Excel Recalculation" names volatile, and RAND and
//   RANDARRAY, which return new numbers at every calculation (their pages); "arguments" for INFO, CELL and SUMIF,
//   volatile depending on their arguments there.
// - Support: "hyperformula" for the names HyperFormula 3.5.0 registers; "cached" for those that need a network
//   service, an add-in, an OLAP connection or a locale's character tables, whose result in the file is kept;
//   "plugin" for those the app's own engine plugins add (core/sheet/formula/functions); "missing" for the rest, whose
//   result in the file is kept until a plugin adds them. (A few "hyperformula" functions are replaced by a plugin
//   where the engine's own differs from Excel: they stay "hyperformula".)
// - Still "missing", each with its reason: CELL and INFO answer about the running Excel and its window (file name,
//   directory, operating system, a cell's width and format code as shown there); GETPIVOTDATA reads a pivot table's
//   cache, which is not calculated here; FORECAST.ETS and its CONFINT, SEASONALITY and STAT variants are Excel's
//   own fit of exponential triple smoothing, whose parameter search Microsoft does not publish; LEFTB, LENB, MIDB,
//   RIGHTB, REPLACEB, FINDB and SEARCHB count bytes only under a double-byte default language of the installation
//   that saved the file, which a file does not record. A formula calling one keeps the result its file stored.

export type FunctionCategory =
	| "addIn"
	| "compatibility"
	| "cube"
	| "database"
	| "dateTime"
	| "engineering"
	| "financial"
	| "information"
	| "logical"
	| "lookup"
	| "math"
	| "statistical"
	| "text"
	| "web"

export type FunctionSupport = "hyperformula" | "plugin" | "missing" | "cached"

export type FunctionPrefix = "" | "_xlfn." | "_xlfn._xlws."

export type FunctionVolatility = "none" | "always" | "arguments"

export interface FunctionArgument {
	readonly id: ArgumentId
	readonly optional: boolean
	// Part of the trailing group that may be given again (up to maxArgs).
	readonly repeats: boolean
}

export interface SheetFunction {
	// As typed and shown: "STDEV.S".
	readonly name: string
	// What a file stores before the name: "_xlfn.STDEV.S".
	readonly prefix: FunctionPrefix
	readonly category: FunctionCategory
	readonly args: readonly FunctionArgument[]
	readonly minArgs: number
	readonly maxArgs: number
	readonly volatility: FunctionVolatility
	readonly support: FunctionSupport
}

// Excel's limit on the arguments of one function call.
export const MAX_FUNCTION_ARGUMENTS = 255

type Row = readonly [
	stored: string,
	category: FunctionCategory,
	signature: string,
	support: FunctionSupport,
	extra?: { readonly min?: number; readonly max?: number; readonly volatility?: FunctionVolatility }
]

// Each function as a file stores it, then its signature: argument ids in order, `[...]` around an optional group,
// `...` after the group that repeats.
const ROWS: readonly Row[] = [
	["ABS", "math", "number", "hyperformula"],
	["ACCRINT", "financial", "issue first_interest settlement rate par frequency [basis] [calc_method]", "plugin"],
	["ACCRINTM", "financial", "issue settlement rate par [basis]", "plugin"],
	["ACOS", "math", "number", "hyperformula"],
	["ACOSH", "math", "number", "hyperformula"],
	["_xlfn.ACOT", "math", "number", "hyperformula"],
	["_xlfn.ACOTH", "math", "number", "hyperformula"],
	["ADDRESS", "lookup", "row_num column_num [abs_num] [a1] [sheet_text]", "hyperformula"],
	["_xlfn.AGGREGATE", "math", "function_num options ref [ref]...", "plugin", { max: 254 }],
	["AMORDEGRC", "financial", "cost date_purchased first_period salvage period rate [basis]", "plugin"],
	["AMORLINC", "financial", "cost date_purchased first_period salvage period rate [basis]", "plugin"],
	["AND", "logical", "logical [logical]...", "hyperformula"],
	["_xlfn.ARABIC", "math", "text", "hyperformula"],
	["AREAS", "lookup", "reference", "plugin"],
	["_xlfn.ARRAYTOTEXT", "text", "array [format]", "plugin"],
	["ASC", "text", "text", "cached"],
	["ASIN", "math", "number", "hyperformula"],
	["ASINH", "math", "number", "hyperformula"],
	["ATAN", "math", "number", "hyperformula"],
	["ATAN2", "math", "x_num y_num", "hyperformula"],
	["ATANH", "math", "number", "hyperformula"],
	["AVEDEV", "statistical", "number [number]...", "hyperformula"],
	["AVERAGE", "statistical", "number [number]...", "hyperformula"],
	["AVERAGEA", "statistical", "value [value]...", "hyperformula"],
	["AVERAGEIF", "statistical", "range criteria [average_range]", "hyperformula"],
	["AVERAGEIFS", "statistical", "average_range criteria_range criteria [criteria_range criteria]...", "plugin"],
	["BAHTTEXT", "text", "number", "plugin"],
	["_xlfn.BASE", "math", "number radix [min_length]", "hyperformula"],
	["BESSELI", "engineering", "x n", "hyperformula"],
	["BESSELJ", "engineering", "x n", "hyperformula"],
	["BESSELK", "engineering", "x n", "hyperformula"],
	["BESSELY", "engineering", "x n", "hyperformula"],
	["_xlfn.BETA.DIST", "statistical", "x alpha beta cumulative [a] [b]", "hyperformula"],
	["_xlfn.BETA.INV", "statistical", "probability alpha beta [a] [b]", "hyperformula"],
	["BETADIST", "compatibility", "x alpha beta [a] [b]", "hyperformula"],
	["BETAINV", "compatibility", "probability alpha beta [a] [b]", "hyperformula"],
	["BIN2DEC", "engineering", "number", "hyperformula"],
	["BIN2HEX", "engineering", "number [places]", "hyperformula"],
	["BIN2OCT", "engineering", "number [places]", "hyperformula"],
	["_xlfn.BINOM.DIST", "statistical", "number_s trials probability_s cumulative", "hyperformula"],
	["_xlfn.BINOM.DIST.RANGE", "statistical", "trials probability_s number_s [number_s2]", "plugin"],
	["_xlfn.BINOM.INV", "statistical", "trials probability_s alpha", "hyperformula"],
	["BINOMDIST", "compatibility", "number_s trials probability_s cumulative", "hyperformula"],
	["_xlfn.BITAND", "engineering", "number1 number2", "hyperformula"],
	["_xlfn.BITLSHIFT", "engineering", "number shift_amount", "hyperformula"],
	["_xlfn.BITOR", "engineering", "number1 number2", "hyperformula"],
	["_xlfn.BITRSHIFT", "engineering", "number shift_amount", "hyperformula"],
	["_xlfn.BITXOR", "engineering", "number1 number2", "hyperformula"],
	["_xlfn.BYCOL", "logical", "array function", "plugin"],
	["_xlfn.BYROW", "logical", "array function", "plugin"],
	["CALL", "addIn", "register_id [argument]...", "cached"],
	["CEILING", "compatibility", "number significance", "hyperformula"],
	["_xlfn.CEILING.MATH", "math", "number [significance] [mode]", "hyperformula"],
	["_xlfn.CEILING.PRECISE", "math", "number [significance]", "hyperformula"],
	["CELL", "information", "info_type [reference]", "missing", { volatility: "arguments" }],
	["CHAR", "text", "number", "hyperformula"],
	["CHIDIST", "compatibility", "x deg_freedom", "hyperformula"],
	["CHIINV", "compatibility", "probability deg_freedom", "hyperformula"],
	["_xlfn.CHISQ.DIST", "statistical", "x deg_freedom cumulative", "hyperformula"],
	["_xlfn.CHISQ.DIST.RT", "statistical", "x deg_freedom", "hyperformula"],
	["_xlfn.CHISQ.INV", "statistical", "probability deg_freedom", "hyperformula"],
	["_xlfn.CHISQ.INV.RT", "statistical", "probability deg_freedom", "hyperformula"],
	["_xlfn.CHISQ.TEST", "statistical", "actual_range expected_range", "hyperformula"],
	["CHITEST", "compatibility", "actual_range expected_range", "hyperformula"],
	["CHOOSE", "lookup", "index_num value [value]...", "hyperformula"],
	["_xlfn.CHOOSECOLS", "lookup", "array col_num [col_num]...", "plugin", { max: 254 }],
	["_xlfn.CHOOSEROWS", "lookup", "array row_num [row_num]...", "plugin", { max: 254 }],
	["CLEAN", "text", "text", "hyperformula"],
	["CODE", "text", "text", "hyperformula"],
	["COLUMN", "lookup", "[reference]", "hyperformula"],
	["COLUMNS", "lookup", "array", "hyperformula"],
	["COMBIN", "math", "number number_chosen", "hyperformula"],
	["_xlfn.COMBINA", "math", "number number_chosen", "hyperformula"],
	["COMPLEX", "engineering", "real_num i_num [suffix]", "hyperformula"],
	["_xlfn.CONCAT", "text", "text [text]...", "plugin", { max: 254 }],
	["CONCATENATE", "text", "text [text]...", "hyperformula"],
	["CONFIDENCE", "compatibility", "alpha standard_dev size", "hyperformula"],
	["_xlfn.CONFIDENCE.NORM", "statistical", "alpha standard_dev size", "hyperformula"],
	["_xlfn.CONFIDENCE.T", "statistical", "alpha standard_dev size", "hyperformula"],
	["CONVERT", "engineering", "number from_unit to_unit", "plugin"],
	["CORREL", "statistical", "array1 array2", "hyperformula"],
	["COS", "math", "number", "hyperformula"],
	["COSH", "math", "number", "hyperformula"],
	["_xlfn.COT", "math", "number", "hyperformula"],
	["_xlfn.COTH", "math", "number", "hyperformula"],
	["COUNT", "statistical", "value [value]...", "hyperformula"],
	["COUNTA", "statistical", "value [value]...", "hyperformula"],
	["COUNTBLANK", "statistical", "range", "hyperformula"],
	["COUNTIF", "statistical", "range criteria", "hyperformula"],
	["COUNTIFS", "statistical", "criteria_range criteria [criteria_range criteria]...", "hyperformula"],
	["COUPDAYBS", "financial", "settlement maturity frequency [basis]", "plugin"],
	["COUPDAYS", "financial", "settlement maturity frequency [basis]", "plugin"],
	["COUPDAYSNC", "financial", "settlement maturity frequency [basis]", "plugin"],
	["COUPNCD", "financial", "settlement maturity frequency [basis]", "plugin"],
	["COUPNUM", "financial", "settlement maturity frequency [basis]", "plugin"],
	["COUPPCD", "financial", "settlement maturity frequency [basis]", "plugin"],
	["COVAR", "compatibility", "array1 array2", "hyperformula"],
	["_xlfn.COVARIANCE.P", "statistical", "array1 array2", "hyperformula"],
	["_xlfn.COVARIANCE.S", "statistical", "array1 array2", "hyperformula"],
	["CRITBINOM", "compatibility", "trials probability_s alpha", "hyperformula"],
	["_xlfn.CSC", "math", "number", "hyperformula"],
	["_xlfn.CSCH", "math", "number", "hyperformula"],
	["CUBEKPIMEMBER", "cube", "connection kpi_name kpi_property [caption]", "cached"],
	["CUBEMEMBER", "cube", "connection member_expression [caption]", "cached"],
	["CUBEMEMBERPROPERTY", "cube", "connection member_expression property", "cached"],
	["CUBERANKEDMEMBER", "cube", "connection set_expression rank [caption]", "cached"],
	["CUBESET", "cube", "connection set_expression [caption] [sort_order] [sort_by]", "cached"],
	["CUBESETCOUNT", "cube", "set", "cached"],
	["CUBEVALUE", "cube", "connection [member_expression]...", "cached"],
	["CUMIPMT", "financial", "rate nper pv start_period end_period type", "hyperformula"],
	["CUMPRINC", "financial", "rate nper pv start_period end_period type", "hyperformula"],
	["DATE", "dateTime", "year month day", "hyperformula"],
	["DATEDIF", "dateTime", "start_date end_date unit", "hyperformula"],
	["DATEVALUE", "dateTime", "date_text", "hyperformula"],
	["DAVERAGE", "database", "database field criteria", "hyperformula"],
	["DAY", "dateTime", "serial_number", "hyperformula"],
	["_xlfn.DAYS", "dateTime", "end_date start_date", "hyperformula"],
	["DAYS360", "dateTime", "start_date end_date [method]", "hyperformula"],
	["DB", "financial", "cost salvage life period [month]", "hyperformula"],
	["DBCS", "text", "text", "cached"],
	["DCOUNT", "database", "database field criteria", "hyperformula"],
	["DCOUNTA", "database", "database field criteria", "hyperformula"],
	["DDB", "financial", "cost salvage life period [factor]", "hyperformula"],
	["DEC2BIN", "engineering", "number [places]", "hyperformula"],
	["DEC2HEX", "engineering", "number [places]", "hyperformula"],
	["DEC2OCT", "engineering", "number [places]", "hyperformula"],
	["_xlfn.DECIMAL", "math", "text radix", "hyperformula"],
	["DEGREES", "math", "angle", "hyperformula"],
	["DELTA", "engineering", "number1 [number2]", "hyperformula"],
	["_xlfn.DETECTLANGUAGE", "text", "text", "cached"],
	["DEVSQ", "statistical", "number [number]...", "hyperformula"],
	["DGET", "database", "database field criteria", "hyperformula"],
	["DISC", "financial", "settlement maturity pr redemption [basis]", "plugin"],
	["DMAX", "database", "database field criteria", "hyperformula"],
	["DMIN", "database", "database field criteria", "hyperformula"],
	["DOLLAR", "text", "number [decimals]", "plugin"],
	["DOLLARDE", "financial", "fractional_dollar fraction", "hyperformula"],
	["DOLLARFR", "financial", "decimal_dollar fraction", "hyperformula"],
	["DPRODUCT", "database", "database field criteria", "hyperformula"],
	["_xlfn.DROP", "lookup", "array rows [columns]", "plugin"],
	["DSTDEV", "database", "database field criteria", "hyperformula"],
	["DSTDEVP", "database", "database field criteria", "hyperformula"],
	["DSUM", "database", "database field criteria", "hyperformula"],
	["DURATION", "financial", "settlement maturity coupon yld frequency [basis]", "plugin"],
	["DVAR", "database", "database field criteria", "hyperformula"],
	["DVARP", "database", "database field criteria", "hyperformula"],
	["EDATE", "dateTime", "start_date months", "hyperformula"],
	["EFFECT", "financial", "nominal_rate npery", "hyperformula"],
	["_xlfn.ENCODEURL", "web", "text", "plugin"],
	["EOMONTH", "dateTime", "start_date months", "hyperformula"],
	["ERF", "engineering", "lower_limit [upper_limit]", "hyperformula"],
	["_xlfn.ERF.PRECISE", "engineering", "x", "plugin"],
	["ERFC", "engineering", "x", "hyperformula"],
	["_xlfn.ERFC.PRECISE", "engineering", "x", "plugin"],
	["ERROR.TYPE", "information", "error_val", "plugin"],
	["EUROCONVERT", "addIn", "number source target full_precision triangulation_precision", "cached"],
	["EVEN", "math", "number", "hyperformula"],
	["EXACT", "text", "text1 text2", "hyperformula"],
	["EXP", "math", "number", "hyperformula"],
	["_xlfn.EXPAND", "lookup", "array rows [columns] [pad_with]", "plugin"],
	["_xlfn.EXPON.DIST", "statistical", "x lambda cumulative", "hyperformula"],
	["EXPONDIST", "compatibility", "x lambda cumulative", "hyperformula"],
	["_xlfn.F.DIST", "statistical", "x deg_freedom1 deg_freedom2 cumulative", "hyperformula"],
	["_xlfn.F.DIST.RT", "statistical", "x deg_freedom1 deg_freedom2", "hyperformula"],
	["_xlfn.F.INV", "statistical", "probability deg_freedom1 deg_freedom2", "hyperformula"],
	["_xlfn.F.INV.RT", "statistical", "probability deg_freedom1 deg_freedom2", "hyperformula"],
	["_xlfn.F.TEST", "statistical", "array1 array2", "hyperformula"],
	["FACT", "math", "number", "hyperformula"],
	["FACTDOUBLE", "math", "number", "hyperformula"],
	["FALSE", "logical", "", "hyperformula"],
	["FDIST", "compatibility", "x deg_freedom1 deg_freedom2", "hyperformula"],
	["_xlfn._xlws.FILTER", "lookup", "array include [if_empty]", "hyperformula"],
	["_xlfn.FILTERXML", "web", "xml xpath", "cached"],
	["FIND", "text", "find_text within_text [start_num]", "hyperformula"],
	["FINDB", "text", "find_text within_text [start_num]", "missing"],
	["FINV", "compatibility", "probability deg_freedom1 deg_freedom2", "hyperformula"],
	["FISHER", "statistical", "x", "hyperformula"],
	["FISHERINV", "statistical", "y", "hyperformula"],
	["FIXED", "text", "number [decimals] [no_commas]", "plugin"],
	["FLOOR", "compatibility", "number significance", "hyperformula"],
	["_xlfn.FLOOR.MATH", "math", "number [significance] [mode]", "hyperformula"],
	["_xlfn.FLOOR.PRECISE", "math", "number [significance]", "hyperformula"],
	["FORECAST", "statistical", "x known_ys known_xs", "plugin"],
	["_xlfn.FORECAST.ETS", "statistical", "target_date values timeline [seasonality] [data_completion] [aggregation]", "missing"],
	[
		"_xlfn.FORECAST.ETS.CONFINT",
		"statistical",
		"target_date values timeline [confidence_level] [seasonality] [data_completion] [aggregation]",
		"missing"
	],
	["_xlfn.FORECAST.ETS.SEASONALITY", "statistical", "values timeline [data_completion] [aggregation]", "missing"],
	["_xlfn.FORECAST.ETS.STAT", "statistical", "values timeline statistic_type [seasonality] [data_completion] [aggregation]", "missing"],
	["_xlfn.FORECAST.LINEAR", "statistical", "x known_ys known_xs", "plugin"],
	["_xlfn.FORMULATEXT", "lookup", "reference", "hyperformula"],
	["FREQUENCY", "statistical", "data_array bins_array", "plugin"],
	["FTEST", "compatibility", "array1 array2", "hyperformula"],
	["FV", "financial", "rate nper pmt [pv] [type]", "hyperformula"],
	["FVSCHEDULE", "financial", "principal schedule", "hyperformula"],
	["_xlfn.GAMMA", "statistical", "number", "hyperformula"],
	["_xlfn.GAMMA.DIST", "statistical", "x alpha beta cumulative", "hyperformula"],
	["_xlfn.GAMMA.INV", "statistical", "probability alpha beta", "hyperformula"],
	["GAMMADIST", "compatibility", "x alpha beta cumulative", "hyperformula"],
	["GAMMAINV", "compatibility", "probability alpha beta", "hyperformula"],
	["GAMMALN", "statistical", "x", "hyperformula"],
	["_xlfn.GAMMALN.PRECISE", "statistical", "x", "hyperformula"],
	["_xlfn.GAUSS", "statistical", "z", "hyperformula"],
	["GCD", "math", "number [number]...", "hyperformula"],
	["GEOMEAN", "statistical", "number [number]...", "hyperformula"],
	["GESTEP", "engineering", "number [step]", "plugin"],
	["GETPIVOTDATA", "lookup", "data_field pivot_table [field item]...", "missing"],
	[
		"_xlfn.GROUPBY",
		"lookup",
		"row_fields values function [field_headers] [total_depth] [sort_order] [filter_array] [field_relationship]",
		"plugin"
	],
	["GROWTH", "statistical", "known_ys [known_xs] [new_xs] [const]", "plugin"],
	["HARMEAN", "statistical", "number [number]...", "hyperformula"],
	["HEX2BIN", "engineering", "number [places]", "hyperformula"],
	["HEX2DEC", "engineering", "number", "hyperformula"],
	["HEX2OCT", "engineering", "number [places]", "hyperformula"],
	["HLOOKUP", "lookup", "lookup_value table_array row_index_num [range_lookup]", "hyperformula"],
	["HOUR", "dateTime", "serial_number", "hyperformula"],
	["_xlfn.HSTACK", "lookup", "array [array]...", "hyperformula", { max: 254 }],
	["HYPERLINK", "lookup", "link_location [friendly_name]", "hyperformula"],
	["_xlfn.HYPGEOM.DIST", "statistical", "sample_s number_sample population_s number_pop cumulative", "hyperformula"],
	["HYPGEOMDIST", "compatibility", "sample_s number_sample population_s number_pop", "hyperformula"],
	["IF", "logical", "logical_test value_if_true [value_if_false]", "hyperformula"],
	["IFERROR", "logical", "value value_if_error", "hyperformula"],
	["_xlfn.IFNA", "logical", "value value_if_na", "hyperformula"],
	["_xlfn.IFS", "logical", "logical_test value_if_true [logical_test value_if_true]...", "hyperformula"],
	["IMABS", "engineering", "inumber", "hyperformula"],
	["_xlfn.IMAGE", "lookup", "source [alt_text] [sizing] [height] [width]", "cached"],
	["IMAGINARY", "engineering", "inumber", "hyperformula"],
	["IMARGUMENT", "engineering", "inumber", "hyperformula"],
	["IMCONJUGATE", "engineering", "inumber", "hyperformula"],
	["IMCOS", "engineering", "inumber", "hyperformula"],
	["_xlfn.IMCOSH", "engineering", "inumber", "hyperformula"],
	["_xlfn.IMCOT", "engineering", "inumber", "hyperformula"],
	["_xlfn.IMCSC", "engineering", "inumber", "hyperformula"],
	["_xlfn.IMCSCH", "engineering", "inumber", "hyperformula"],
	["IMDIV", "engineering", "inumber1 inumber2", "hyperformula"],
	["IMEXP", "engineering", "inumber", "hyperformula"],
	["IMLN", "engineering", "inumber", "hyperformula"],
	["IMLOG10", "engineering", "inumber", "hyperformula"],
	["IMLOG2", "engineering", "inumber", "hyperformula"],
	["IMPOWER", "engineering", "inumber number", "hyperformula"],
	["IMPRODUCT", "engineering", "inumber [inumber]...", "hyperformula"],
	["IMREAL", "engineering", "inumber", "hyperformula"],
	["_xlfn.IMSEC", "engineering", "inumber", "hyperformula"],
	["_xlfn.IMSECH", "engineering", "inumber", "hyperformula"],
	["IMSIN", "engineering", "inumber", "hyperformula"],
	["_xlfn.IMSINH", "engineering", "inumber", "hyperformula"],
	["IMSQRT", "engineering", "inumber", "hyperformula"],
	["IMSUB", "engineering", "inumber1 inumber2", "hyperformula"],
	["IMSUM", "engineering", "inumber [inumber]...", "hyperformula"],
	["_xlfn.IMTAN", "engineering", "inumber", "hyperformula"],
	["INDEX", "lookup", "reference row_num [column_num] [area_num]", "hyperformula"],
	["INDIRECT", "lookup", "ref_text [a1]", "plugin", { volatility: "always" }],
	["INFO", "information", "type_text", "missing", { volatility: "arguments" }],
	["INT", "math", "number", "hyperformula"],
	["INTERCEPT", "statistical", "known_ys known_xs", "plugin"],
	["INTRATE", "financial", "settlement maturity investment redemption [basis]", "plugin"],
	["IPMT", "financial", "rate per nper pv [fv] [type]", "hyperformula"],
	["IRR", "financial", "values [guess]", "hyperformula"],
	["ISBLANK", "information", "value", "hyperformula"],
	["ISERR", "information", "value", "hyperformula"],
	["ISERROR", "information", "value", "hyperformula"],
	["ISEVEN", "information", "number", "hyperformula"],
	["_xlfn.ISFORMULA", "information", "reference", "hyperformula"],
	["ISLOGICAL", "information", "value", "hyperformula"],
	["ISNA", "information", "value", "hyperformula"],
	["ISNONTEXT", "information", "value", "hyperformula"],
	["ISNUMBER", "information", "value", "hyperformula"],
	["ISO.CEILING", "math", "number [significance]", "hyperformula"],
	["ISODD", "information", "number", "hyperformula"],
	["_xlfn.ISOMITTED", "information", "argument", "plugin"],
	["_xlfn.ISOWEEKNUM", "dateTime", "date", "hyperformula"],
	["ISPMT", "financial", "rate per nper pv", "hyperformula"],
	["ISREF", "information", "value", "hyperformula"],
	["ISTEXT", "information", "value", "hyperformula"],
	["JIS", "text", "text", "cached"],
	["KURT", "statistical", "number [number]...", "plugin"],
	["_xlfn.LAMBDA", "logical", "[parameter]... calculation", "plugin", { max: 253 }],
	["LARGE", "statistical", "array k", "hyperformula"],
	["LCM", "math", "number [number]...", "hyperformula"],
	["LEFT", "text", "text [num_chars]", "hyperformula"],
	["LEFTB", "text", "text [num_bytes]", "missing"],
	["LEN", "text", "text", "hyperformula"],
	["LENB", "text", "text", "missing"],
	["_xlfn.LET", "logical", "name name_value [name name_value]... calculation", "plugin", { max: 253 }],
	["LINEST", "statistical", "known_ys [known_xs] [const] [stats]", "plugin"],
	["LN", "math", "number", "hyperformula"],
	["LOG", "math", "number [base]", "hyperformula"],
	["LOG10", "math", "number", "hyperformula"],
	["LOGEST", "statistical", "known_ys [known_xs] [const] [stats]", "plugin"],
	["LOGINV", "compatibility", "probability mean standard_dev", "hyperformula"],
	["_xlfn.LOGNORM.DIST", "statistical", "x mean standard_dev cumulative", "hyperformula"],
	["_xlfn.LOGNORM.INV", "statistical", "probability mean standard_dev", "hyperformula"],
	["LOGNORMDIST", "compatibility", "x mean standard_dev", "hyperformula"],
	["LOOKUP", "lookup", "lookup_value lookup_vector [result_vector]", "plugin"],
	["LOWER", "text", "text", "hyperformula"],
	["_xlfn.MAKEARRAY", "logical", "rows cols function", "plugin"],
	["_xlfn.MAP", "logical", "array [array]... function", "plugin", { max: 253 }],
	["MATCH", "lookup", "lookup_value lookup_array [match_type]", "hyperformula"],
	["MAX", "statistical", "number [number]...", "hyperformula"],
	["MAXA", "statistical", "value [value]...", "hyperformula"],
	["_xlfn.MAXIFS", "statistical", "max_range criteria_range criteria [criteria_range criteria]...", "hyperformula", { max: 253 }],
	["MDETERM", "math", "array", "plugin"],
	["MDURATION", "financial", "settlement maturity coupon yld frequency [basis]", "plugin"],
	["MEDIAN", "statistical", "number [number]...", "hyperformula"],
	["MID", "text", "text start_num num_chars", "hyperformula"],
	["MIDB", "text", "text start_num num_bytes", "missing"],
	["MIN", "statistical", "number [number]...", "hyperformula"],
	["MINA", "statistical", "value [value]...", "hyperformula"],
	["_xlfn.MINIFS", "statistical", "min_range criteria_range criteria [criteria_range criteria]...", "hyperformula", { max: 253 }],
	["MINUTE", "dateTime", "serial_number", "hyperformula"],
	["MINVERSE", "math", "array", "plugin"],
	["MIRR", "financial", "values finance_rate reinvest_rate", "hyperformula"],
	["MMULT", "math", "array1 array2", "hyperformula"],
	["MOD", "math", "number divisor", "hyperformula"],
	["MODE", "compatibility", "number [number]...", "plugin"],
	["_xlfn.MODE.MULT", "statistical", "number [number]...", "plugin", { max: 254 }],
	["_xlfn.MODE.SNGL", "statistical", "number [number]...", "plugin", { max: 254 }],
	["MONTH", "dateTime", "serial_number", "hyperformula"],
	["MROUND", "math", "number multiple", "hyperformula"],
	["MULTINOMIAL", "math", "number [number]...", "hyperformula"],
	["_xlfn.MUNIT", "math", "dimension", "plugin"],
	["N", "information", "value", "hyperformula"],
	["NA", "information", "", "hyperformula"],
	["_xlfn.NEGBINOM.DIST", "statistical", "number_f number_s probability_s cumulative", "hyperformula"],
	["NEGBINOMDIST", "compatibility", "number_f number_s probability_s", "hyperformula"],
	["NETWORKDAYS", "dateTime", "start_date end_date [holidays]", "hyperformula"],
	["NETWORKDAYS.INTL", "dateTime", "start_date end_date [weekend] [holidays]", "hyperformula"],
	["NOMINAL", "financial", "effect_rate npery", "hyperformula"],
	["_xlfn.NORM.DIST", "statistical", "x mean standard_dev cumulative", "hyperformula"],
	["_xlfn.NORM.INV", "compatibility", "probability mean standard_dev", "hyperformula"],
	["_xlfn.NORM.S.DIST", "statistical", "z cumulative", "hyperformula"],
	["_xlfn.NORM.S.INV", "statistical", "probability", "hyperformula"],
	["NORMDIST", "compatibility", "x mean standard_dev cumulative", "hyperformula"],
	["NORMINV", "statistical", "probability mean standard_dev", "hyperformula"],
	["NORMSDIST", "compatibility", "z", "hyperformula"],
	["NORMSINV", "compatibility", "probability", "hyperformula"],
	["NOT", "logical", "logical", "hyperformula"],
	["NOW", "dateTime", "", "hyperformula", { volatility: "always" }],
	["NPER", "financial", "rate pmt pv [fv] [type]", "hyperformula"],
	["NPV", "financial", "rate value [value]...", "hyperformula"],
	["_xlfn.NUMBERVALUE", "text", "text [decimal_separator] [group_separator]", "plugin"],
	["OCT2BIN", "engineering", "number [places]", "hyperformula"],
	["OCT2DEC", "engineering", "number", "hyperformula"],
	["OCT2HEX", "engineering", "number [places]", "hyperformula"],
	["ODD", "math", "number", "hyperformula"],
	["ODDFPRICE", "financial", "settlement maturity issue first_coupon rate yld redemption frequency [basis]", "plugin"],
	["ODDFYIELD", "financial", "settlement maturity issue first_coupon rate pr redemption frequency [basis]", "plugin"],
	["ODDLPRICE", "financial", "settlement maturity last_interest rate yld redemption frequency [basis]", "plugin"],
	["ODDLYIELD", "financial", "settlement maturity last_interest rate pr redemption frequency [basis]", "plugin"],
	["OFFSET", "lookup", "reference rows cols [height] [width]", "hyperformula", { volatility: "always" }],
	["OR", "logical", "logical [logical]...", "hyperformula"],
	["_xlfn.PDURATION", "financial", "rate pv fv", "hyperformula"],
	["PEARSON", "statistical", "array1 array2", "hyperformula"],
	["PERCENTILE", "compatibility", "array k", "hyperformula"],
	["_xlfn.PERCENTILE.EXC", "statistical", "array k", "hyperformula"],
	["_xlfn.PERCENTILE.INC", "statistical", "array k", "hyperformula"],
	["_xlfn.PERCENTOF", "math", "data_subset data_all", "plugin"],
	["PERCENTRANK", "compatibility", "array x [significance]", "plugin"],
	["_xlfn.PERCENTRANK.EXC", "statistical", "array x [significance]", "plugin"],
	["_xlfn.PERCENTRANK.INC", "statistical", "array x [significance]", "plugin"],
	["PERMUT", "statistical", "number number_chosen", "plugin"],
	["_xlfn.PERMUTATIONA", "statistical", "number number_chosen", "plugin"],
	["_xlfn.PHI", "statistical", "x", "hyperformula"],
	["PHONETIC", "text", "reference", "cached"],
	["PI", "math", "", "hyperformula"],
	[
		"_xlfn.PIVOTBY",
		"lookup",
		"row_fields col_fields values function [field_headers] [row_total_depth] [row_sort_order] [col_total_depth] [col_sort_order] [filter_array] [relative_to]",
		"plugin"
	],
	["PMT", "financial", "rate nper pv [fv] [type]", "hyperformula"],
	["POISSON", "compatibility", "x mean cumulative", "hyperformula"],
	["_xlfn.POISSON.DIST", "statistical", "x mean cumulative", "hyperformula"],
	["POWER", "math", "number power", "hyperformula"],
	["PPMT", "financial", "rate per nper pv [fv] [type]", "hyperformula"],
	["PRICE", "financial", "settlement maturity rate yld redemption frequency [basis]", "plugin"],
	["PRICEDISC", "financial", "settlement maturity discount redemption [basis]", "plugin"],
	["PRICEMAT", "financial", "settlement maturity issue rate yld [basis]", "plugin"],
	["PROB", "statistical", "x_range prob_range [lower_limit] [upper_limit]", "plugin"],
	["PRODUCT", "math", "number [number]...", "hyperformula"],
	["PROPER", "text", "text", "hyperformula"],
	["PV", "financial", "rate nper pmt [fv] [type]", "hyperformula"],
	["QUARTILE", "compatibility", "array quart", "hyperformula"],
	["_xlfn.QUARTILE.EXC", "statistical", "array quart", "hyperformula"],
	["_xlfn.QUARTILE.INC", "statistical", "array quart", "hyperformula"],
	["QUOTIENT", "math", "numerator denominator", "hyperformula"],
	["RADIANS", "math", "angle", "hyperformula"],
	["RAND", "math", "", "hyperformula", { volatility: "always" }],
	["_xlfn.RANDARRAY", "math", "[rows] [columns] [min] [max] [whole_number]", "plugin", { volatility: "always" }],
	["RANDBETWEEN", "math", "bottom top", "hyperformula", { volatility: "always" }],
	["RANK", "compatibility", "number ref [order]", "plugin"],
	["_xlfn.RANK.AVG", "statistical", "number ref [order]", "plugin"],
	["_xlfn.RANK.EQ", "statistical", "number ref [order]", "plugin"],
	["RATE", "financial", "nper pmt pv [fv] [type] [guess]", "hyperformula"],
	["RECEIVED", "financial", "settlement maturity investment discount [basis]", "plugin"],
	["_xlfn.REDUCE", "logical", "[initial_value] array function", "plugin", { min: 3 }],
	["_xlfn.REGEXEXTRACT", "text", "text pattern [return_mode] [case_sensitivity]", "plugin"],
	["_xlfn.REGEXREPLACE", "text", "text pattern replacement [occurrence] [case_sensitivity]", "plugin"],
	["_xlfn.REGEXTEST", "text", "text pattern [case_sensitivity]", "plugin"],
	["REGISTER.ID", "addIn", "module_text procedure [type_text]", "cached"],
	["REPLACE", "text", "old_text start_num num_chars new_text", "hyperformula"],
	["REPLACEB", "text", "old_text start_num num_bytes new_text", "missing"],
	["REPT", "text", "text number_times", "hyperformula"],
	["RIGHT", "text", "text [num_chars]", "hyperformula"],
	["RIGHTB", "text", "text [num_bytes]", "missing"],
	["ROMAN", "math", "number [form]", "hyperformula"],
	["ROUND", "math", "number num_digits", "hyperformula"],
	["ROUNDDOWN", "math", "number num_digits", "hyperformula"],
	["ROUNDUP", "math", "number num_digits", "hyperformula"],
	["ROW", "lookup", "[reference]", "hyperformula"],
	["ROWS", "lookup", "array", "hyperformula"],
	["_xlfn.RRI", "financial", "nper pv fv", "hyperformula"],
	["RSQ", "statistical", "known_ys known_xs", "hyperformula"],
	["RTD", "lookup", "progid server topic [topic]...", "cached"],
	["_xlfn.SCAN", "logical", "[initial_value] array function", "plugin", { min: 3 }],
	["SEARCH", "text", "find_text within_text [start_num]", "hyperformula"],
	["SEARCHB", "text", "find_text within_text [start_num]", "missing"],
	["_xlfn.SEC", "math", "number", "hyperformula"],
	["_xlfn.SECH", "math", "number", "hyperformula"],
	["SECOND", "dateTime", "serial_number", "hyperformula"],
	["_xlfn.SEQUENCE", "math", "rows [columns] [start] [step]", "hyperformula"],
	["SERIESSUM", "math", "x n m coefficients", "hyperformula"],
	["_xlfn.SHEET", "information", "value", "hyperformula"],
	["_xlfn.SHEETS", "information", "reference", "hyperformula"],
	["SIGN", "math", "number", "hyperformula"],
	["SIN", "math", "number", "hyperformula"],
	["SINH", "math", "number", "hyperformula"],
	["SKEW", "statistical", "number [number]...", "hyperformula"],
	["_xlfn.SKEW.P", "statistical", "number [number]...", "hyperformula", { max: 254 }],
	["SLN", "financial", "cost salvage life", "hyperformula"],
	["SLOPE", "statistical", "known_ys known_xs", "hyperformula"],
	["SMALL", "statistical", "array k", "hyperformula"],
	["_xlfn._xlws.SORT", "lookup", "array [sort_index] [sort_order] [by_col]", "hyperformula"],
	["_xlfn.SORTBY", "lookup", "array by_array [sort_order] [by_array sort_order]...", "plugin", { max: 253 }],
	["SQRT", "math", "number", "hyperformula"],
	["SQRTPI", "math", "number", "hyperformula"],
	["STANDARDIZE", "statistical", "x mean standard_dev", "hyperformula"],
	["STDEV", "compatibility", "number [number]...", "hyperformula"],
	["_xlfn.STDEV.P", "statistical", "number [number]...", "hyperformula", { max: 254 }],
	["_xlfn.STDEV.S", "statistical", "number [number]...", "hyperformula", { max: 254 }],
	["STDEVA", "statistical", "value [value]...", "hyperformula"],
	["STDEVP", "compatibility", "number [number]...", "hyperformula"],
	["STDEVPA", "statistical", "value [value]...", "hyperformula"],
	["STEYX", "statistical", "known_ys known_xs", "hyperformula"],
	[
		"STOCKHISTORY",
		"information",
		"stock start_date [end_date] [interval] [headers] [property0] [property1] [property2] [property3] [property4] [property5]",
		"cached"
	],
	["SUBSTITUTE", "text", "text old_text new_text [instance_num]", "hyperformula"],
	["SUBTOTAL", "math", "function_num ref [ref]...", "hyperformula"],
	["SUM", "math", "number [number]...", "hyperformula"],
	["SUMIF", "math", "range criteria [sum_range]", "hyperformula", { volatility: "arguments" }],
	["SUMIFS", "math", "sum_range criteria_range criteria [criteria_range criteria]...", "hyperformula"],
	["SUMPRODUCT", "math", "array [array] [array]...", "hyperformula"],
	["SUMSQ", "math", "number [number]...", "hyperformula"],
	["SUMX2MY2", "math", "array_x array_y", "hyperformula"],
	["SUMX2PY2", "math", "array_x array_y", "hyperformula"],
	["SUMXMY2", "math", "array_x array_y", "hyperformula"],
	["_xlfn.SWITCH", "logical", "expression value result [value result]... [default]", "hyperformula"],
	["SYD", "financial", "cost salvage life per", "hyperformula"],
	["T", "text", "value", "hyperformula"],
	["_xlfn.T.DIST", "statistical", "x deg_freedom cumulative", "hyperformula"],
	["_xlfn.T.DIST.2T", "statistical", "x deg_freedom", "hyperformula"],
	["_xlfn.T.DIST.RT", "statistical", "x deg_freedom", "hyperformula"],
	["_xlfn.T.INV", "statistical", "probability deg_freedom", "hyperformula"],
	["_xlfn.T.INV.2T", "statistical", "probability deg_freedom", "hyperformula"],
	["_xlfn.T.TEST", "statistical", "array1 array2 tails type", "hyperformula"],
	["_xlfn.TAKE", "lookup", "array rows [columns]", "plugin"],
	["TAN", "math", "number", "hyperformula"],
	["TANH", "math", "number", "hyperformula"],
	["TBILLEQ", "financial", "settlement maturity discount", "hyperformula"],
	["TBILLPRICE", "financial", "settlement maturity discount", "hyperformula"],
	["TBILLYIELD", "financial", "settlement maturity pr", "hyperformula"],
	["TDIST", "compatibility", "x deg_freedom tails", "hyperformula"],
	["TEXT", "text", "value format_text", "hyperformula"],
	["_xlfn.TEXTAFTER", "text", "text delimiter [instance_num] [match_mode] [match_end] [if_not_found]", "plugin"],
	["_xlfn.TEXTBEFORE", "text", "text delimiter [instance_num] [match_mode] [match_end] [if_not_found]", "plugin"],
	["_xlfn.TEXTJOIN", "text", "delimiter ignore_empty text [text]...", "hyperformula", { max: 254 }],
	["_xlfn.TEXTSPLIT", "text", "text col_delimiter [row_delimiter] [ignore_empty] [match_mode] [pad_with]", "plugin"],
	["TIME", "dateTime", "hour minute second", "hyperformula"],
	["TIMEVALUE", "dateTime", "time_text", "hyperformula"],
	["TINV", "compatibility", "probability deg_freedom", "hyperformula"],
	["_xlfn.TOCOL", "lookup", "array [ignore] [scan_by_column]", "plugin"],
	["TODAY", "dateTime", "", "hyperformula", { volatility: "always" }],
	["_xlfn.TOROW", "lookup", "array [ignore] [scan_by_column]", "plugin"],
	["_xlfn.TRANSLATE", "text", "text [source_language] [target_language]", "cached"],
	["TRANSPOSE", "lookup", "array", "hyperformula"],
	["TREND", "statistical", "known_ys [known_xs] [new_xs] [const]", "plugin"],
	["TRIM", "text", "text", "hyperformula"],
	["TRIMMEAN", "statistical", "array percent", "plugin"],
	["_xlfn.TRIMRANGE", "lookup", "range [trim_rows] [trim_cols]", "plugin"],
	["TRUE", "logical", "", "hyperformula"],
	["TRUNC", "math", "number [num_digits]", "hyperformula"],
	["TTEST", "compatibility", "array1 array2 tails type", "hyperformula"],
	["TYPE", "information", "value", "plugin"],
	["_xlfn.UNICHAR", "text", "number", "hyperformula"],
	["_xlfn.UNICODE", "text", "text", "hyperformula"],
	["_xlfn.UNIQUE", "lookup", "array [by_col] [exactly_once]", "hyperformula"],
	["UPPER", "text", "text", "hyperformula"],
	["VALUE", "text", "text", "hyperformula"],
	["_xlfn.VALUETOTEXT", "text", "value [format]", "plugin"],
	["VAR", "compatibility", "number [number]...", "hyperformula"],
	["_xlfn.VAR.P", "statistical", "number [number]...", "hyperformula", { max: 254 }],
	["_xlfn.VAR.S", "statistical", "number [number]...", "hyperformula", { max: 254 }],
	["VARA", "statistical", "value [value]...", "hyperformula"],
	["VARP", "compatibility", "number [number]...", "hyperformula"],
	["VARPA", "statistical", "value [value]...", "hyperformula"],
	["VDB", "financial", "cost salvage life start_period end_period [factor] [no_switch]", "plugin"],
	["VLOOKUP", "lookup", "lookup_value table_array col_index_num [range_lookup]", "hyperformula"],
	["_xlfn.VSTACK", "lookup", "array [array]...", "hyperformula", { max: 254 }],
	["_xlfn.WEBSERVICE", "web", "url", "cached"],
	["WEEKDAY", "dateTime", "serial_number [return_type]", "hyperformula"],
	["WEEKNUM", "dateTime", "serial_number [return_type]", "hyperformula"],
	["WEIBULL", "compatibility", "x alpha beta cumulative", "hyperformula"],
	["_xlfn.WEIBULL.DIST", "statistical", "x alpha beta cumulative", "hyperformula"],
	["WORKDAY", "dateTime", "start_date days [holidays]", "hyperformula"],
	["WORKDAY.INTL", "dateTime", "start_date days [weekend] [holidays]", "hyperformula"],
	["_xlfn.WRAPCOLS", "lookup", "vector wrap_count [pad_with]", "plugin"],
	["_xlfn.WRAPROWS", "lookup", "vector wrap_count [pad_with]", "plugin"],
	["XIRR", "financial", "values dates [guess]", "hyperformula"],
	["_xlfn.XLOOKUP", "lookup", "lookup_value lookup_array return_array [if_not_found] [match_mode] [search_mode]", "hyperformula"],
	["_xlfn.XMATCH", "lookup", "lookup_value lookup_array [match_mode] [search_mode]", "plugin"],
	["XNPV", "financial", "rate values dates", "hyperformula"],
	["_xlfn.XOR", "logical", "logical [logical]...", "hyperformula", { max: 254 }],
	["YEAR", "dateTime", "serial_number", "hyperformula"],
	["YEARFRAC", "dateTime", "start_date end_date [basis]", "hyperformula"],
	["YIELD", "financial", "settlement maturity rate pr redemption frequency [basis]", "plugin"],
	["YIELDDISC", "financial", "settlement maturity pr redemption [basis]", "plugin"],
	["YIELDMAT", "financial", "settlement maturity issue rate pr [basis]", "plugin"],
	["_xlfn.Z.TEST", "statistical", "array x [sigma]", "hyperformula"],
	["ZTEST", "compatibility", "array x [sigma]", "hyperformula"]
]

export const ARGUMENT_LABELS = {
	a: "lower bound",
	a1: "A1 style",
	abs_num: "reference type",
	actual_range: "actual range",
	aggregation: "aggregation",
	alpha: "alpha",
	alt_text: "alt text",
	angle: "angle",
	area_num: "area number",
	argument: "argument",
	array: "array",
	array1: "first array",
	array2: "second array",
	array_x: "x array",
	array_y: "y array",
	average_range: "average range",
	b: "upper bound",
	base: "base",
	basis: "basis",
	beta: "beta",
	bins_array: "bins array",
	bottom: "bottom",
	by_array: "by array",
	by_col: "by column",
	calc_method: "accrual method",
	calculation: "calculation",
	caption: "caption",
	case_sensitivity: "case sensitivity",
	coefficients: "coefficients",
	col_delimiter: "column delimiter",
	col_fields: "column fields",
	col_index_num: "column number",
	col_num: "column number",
	col_sort_order: "column sort order",
	col_total_depth: "column total depth",
	cols: "columns",
	column_num: "column number",
	columns: "columns",
	confidence_level: "confidence level",
	connection: "connection",
	const: "fit intercept",
	cost: "cost",
	coupon: "coupon",
	criteria: "criteria",
	criteria_range: "criteria range",
	cumulative: "cumulative",
	data_all: "data all",
	data_array: "data array",
	data_completion: "fill missing points",
	data_field: "data field",
	data_subset: "data subset",
	database: "database",
	date: "date",
	date_purchased: "purchase date",
	date_text: "date text",
	dates: "dates",
	day: "day",
	days: "days",
	decimal_dollar: "decimal dollar",
	decimal_separator: "decimal separator",
	decimals: "decimal places",
	default: "default",
	deg_freedom: "degrees of freedom",
	deg_freedom1: "numerator degrees of freedom",
	deg_freedom2: "denominator degrees of freedom",
	delimiter: "delimiter",
	denominator: "denominator",
	dimension: "dimension",
	discount: "discount",
	divisor: "divisor",
	effect_rate: "effect rate",
	end_date: "end date",
	end_period: "end period",
	error_val: "error value",
	exactly_once: "exactly once",
	expected_range: "expected range",
	expression: "expression",
	factor: "factor",
	field: "field",
	field_headers: "field headers",
	field_relationship: "field relationship",
	filter_array: "filter array",
	finance_rate: "finance rate",
	find_text: "text to find",
	first_coupon: "first coupon date",
	first_interest: "first interest date",
	first_period: "first period end",
	form: "form",
	format: "format",
	format_text: "format",
	fraction: "fraction",
	fractional_dollar: "fractional dollar",
	frequency: "frequency",
	friendly_name: "link text",
	from_unit: "from unit",
	full_precision: "full precision",
	function: "function",
	function_num: "function number",
	fv: "future value",
	group_separator: "group separator",
	guess: "guess",
	headers: "headers",
	height: "height",
	holidays: "holidays",
	hour: "hour",
	i_num: "imaginary part",
	if_empty: "if empty",
	if_not_found: "if not found",
	ignore: "ignore",
	ignore_empty: "skip empty",
	include: "include",
	index_num: "index",
	info_type: "information type",
	initial_value: "initial value",
	instance_num: "occurrence",
	interval: "interval",
	inumber: "complex number",
	inumber1: "first complex number",
	inumber2: "second complex number",
	investment: "investment",
	issue: "issue",
	item: "item",
	k: "k",
	known_xs: "known x values",
	known_ys: "known y values",
	kpi_name: "KPI name",
	kpi_property: "KPI property",
	lambda: "lambda",
	last_interest: "last interest date",
	life: "life",
	link_location: "link",
	logical: "logical",
	logical_test: "logical test",
	lookup_array: "lookup array",
	lookup_value: "lookup value",
	lookup_vector: "lookup vector",
	lower_limit: "lower limit",
	m: "m",
	match_end: "match at end",
	match_mode: "match mode",
	match_type: "match type",
	maturity: "maturity",
	max: "max",
	max_range: "max range",
	mean: "mean",
	member_expression: "member expression",
	method: "method",
	min: "min",
	min_length: "minimum length",
	min_range: "min range",
	minute: "minute",
	mode: "mode",
	module_text: "module",
	month: "month",
	months: "months",
	multiple: "multiple",
	n: "n",
	name: "name",
	name_value: "value",
	new_text: "new text",
	new_xs: "new x values",
	no_commas: "no separators",
	no_switch: "no straight-line switch",
	nominal_rate: "nominal rate",
	nper: "number of periods",
	npery: "periods per year",
	num_bytes: "number of bytes",
	num_chars: "number of characters",
	num_digits: "digits",
	number: "number",
	number1: "first number",
	number2: "second number",
	number_chosen: "number chosen",
	number_f: "failures",
	number_pop: "population size",
	number_s: "successes",
	number_s2: "upper successes",
	number_sample: "sample size",
	number_times: "repeat count",
	numerator: "numerator",
	occurrence: "occurrence",
	old_text: "old text",
	options: "options",
	order: "order",
	pad_with: "padding",
	par: "par value",
	parameter: "parameter",
	pattern: "pattern",
	per: "period",
	percent: "percent",
	period: "period",
	pivot_table: "pivot table",
	places: "places",
	pmt: "payment",
	population_s: "population successes",
	power: "power",
	pr: "price",
	principal: "principal",
	prob_range: "probability range",
	probability: "probability",
	probability_s: "success probability",
	procedure: "procedure",
	progid: "program ID",
	property: "property",
	property0: "property 1",
	property1: "property 2",
	property2: "property 3",
	property3: "property 4",
	property4: "property 5",
	property5: "property 6",
	pv: "present value",
	quart: "quartile",
	radix: "radix",
	range: "range",
	range_lookup: "approximate match",
	rank: "rank",
	rate: "rate",
	real_num: "real part",
	redemption: "redemption",
	ref: "reference",
	ref_text: "reference text",
	reference: "reference",
	register_id: "registration ID",
	reinvest_rate: "reinvest rate",
	relative_to: "relative to",
	replacement: "replacement",
	result: "result",
	result_vector: "result vector",
	return_array: "return array",
	return_mode: "return mode",
	return_type: "return type",
	row_delimiter: "row delimiter",
	row_fields: "row fields",
	row_index_num: "row number",
	row_num: "row number",
	row_sort_order: "row sort order",
	row_total_depth: "row total depth",
	rows: "rows",
	salvage: "salvage",
	sample_s: "sample successes",
	scan_by_column: "by column",
	schedule: "schedule",
	search_mode: "search mode",
	seasonality: "seasonality",
	second: "second",
	serial_number: "date value",
	server: "server",
	set: "set",
	set_expression: "set expression",
	settlement: "settlement",
	sheet_text: "sheet name",
	shift_amount: "shift",
	sigma: "standard deviation",
	significance: "significance",
	size: "size",
	sizing: "sizing",
	sort_by: "sort by",
	sort_index: "sort index",
	sort_order: "sort order",
	source: "source",
	source_language: "source language",
	standard_dev: "standard deviation",
	start: "start",
	start_date: "start date",
	start_num: "start position",
	start_period: "start period",
	statistic_type: "statistic",
	stats: "statistics",
	step: "step",
	stock: "stock",
	suffix: "suffix",
	sum_range: "sum range",
	table_array: "table",
	tails: "tails",
	target: "target",
	target_date: "target date",
	target_language: "target language",
	text: "text",
	text1: "first text",
	text2: "second text",
	time_text: "time text",
	timeline: "timeline",
	to_unit: "to unit",
	top: "top",
	topic: "topic",
	total_depth: "total depth",
	trials: "trials",
	triangulation_precision: "triangulation precision",
	trim_cols: "trim columns",
	trim_rows: "trim rows",
	type: "type",
	type_text: "information type",
	unit: "unit",
	upper_limit: "upper limit",
	url: "URL",
	value: "value",
	value_if_error: "value if error",
	value_if_false: "value if false",
	value_if_na: "value if #N/A",
	value_if_true: "value if true",
	values: "values",
	vector: "vector",
	weekend: "weekend",
	whole_number: "whole numbers",
	width: "width",
	within_text: "text to search",
	wrap_count: "wrap count",
	x: "x",
	x_num: "x",
	x_range: "x range",
	xml: "XML",
	xpath: "XPath",
	y: "y",
	y_num: "y",
	year: "year",
	yld: "yield",
	z: "z"
} as const satisfies Record<string, string>

export type ArgumentId = keyof typeof ARGUMENT_LABELS

const PREFIXES: readonly FunctionPrefix[] = ["_xlfn._xlws.", "_xlfn."]

function split(stored: string): { prefix: FunctionPrefix; name: string } {
	const prefix = PREFIXES.find(candidate => stored.startsWith(candidate)) ?? ""

	return { prefix, name: stored.slice(prefix.length) }
}

function isArgumentId(id: string): id is ArgumentId {
	return Object.hasOwn(ARGUMENT_LABELS, id)
}

function parseArguments(signature: string, name: string): FunctionArgument[] {
	const args: FunctionArgument[] = []
	// The optional group being read, until its closing bracket.
	let group: ArgumentId[] | null = null

	for (const token of signature.split(" ")) {
		if (token === "") {
			continue
		}

		const repeats = token.endsWith("...")
		const body = repeats ? token.slice(0, -3) : token
		const opens = body.startsWith("[")
		const closes = body.endsWith("]")
		const id = body.slice(opens ? 1 : 0, closes ? -1 : undefined)

		if (!isArgumentId(id)) {
			throw new Error(`function catalogue: ${name} has an unlabelled argument ${id}`)
		}

		if (opens) {
			group = []
		}

		if (group === null) {
			args.push({ id, optional: false, repeats })

			continue
		}

		group.push(id)

		if (closes) {
			for (const member of group) {
				args.push({ id: member, optional: true, repeats })
			}

			group = null
		}
	}

	return args
}

// The most arguments a signature allows: each once, or with a repeating group, as many copies of the group as
// fit within Excel's limit.
function widest(args: readonly FunctionArgument[]): number {
	const size = args.filter(arg => arg.repeats).length

	if (size === 0) {
		return args.length
	}

	const fixed = args.length - size

	return fixed + size * Math.floor((MAX_FUNCTION_ARGUMENTS - fixed) / size)
}

function build([stored, category, signature, support, extra]: Row): SheetFunction {
	const { prefix, name } = split(stored)
	const args = parseArguments(signature, name)

	return {
		name,
		prefix,
		category,
		args,
		minArgs: extra?.min ?? args.filter(arg => !arg.optional).length,
		maxArgs: extra?.max ?? widest(args),
		volatility: extra?.volatility ?? "none",
		support
	}
}

interface Catalogue {
	readonly list: readonly SheetFunction[]
	readonly byName: ReadonlyMap<string, SheetFunction>
}

let catalogue: Catalogue | null = null

function load(): Catalogue {
	if (catalogue === null) {
		const list = ROWS.map(build)

		catalogue = { list, byName: new Map(list.map(entry => [entry.name, entry])) }
	}

	return catalogue
}

// Every function, in alphabetical order. Built on first use.
export function sheetFunctions(): readonly SheetFunction[] {
	return load().list
}

// The prefix a file stores a function under, by its name as typed in upper case ("STDEV.S"); undefined for a name
// that is no worksheet function.
export function functionPrefix(name: string): FunctionPrefix | undefined {
	return load().byName.get(name)?.prefix
}

// How a function is calculated, by its name as typed in upper case; undefined for a name that is no worksheet
// function.
export function functionSupport(name: string): FunctionSupport | undefined {
	return load().byName.get(name)?.support
}

// When a function recalculates, by its name as typed in upper case; undefined for a name that is no worksheet
// function.
export function functionVolatility(name: string): FunctionVolatility | undefined {
	return load().byName.get(name)?.volatility
}

// A function by its name as typed ("stdev.s") or as a file stores it ("_xlfn.STDEV.S").
export function sheetFunction(name: string): SheetFunction | undefined {
	return load().byName.get(split(name.toUpperCase().replace(/^_XLFN\.(_XLWS\.)?/u, "_xlfn.")).name)
}
