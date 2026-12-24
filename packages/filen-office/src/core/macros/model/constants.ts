import type { MacroConstValue } from "../lang/bytecode"

// Intrinsic constants of the object model: VBA's own (vbCrLf, vbYesNo, vbRed), Office's
// (msoTrue) and Excel's (xlUp, xlCenter, xlErrNA), by lower-case name, as the resolver folds them (resolve.ts
// MacroCompileOptions.intrinsics). Values are those of the type libraries' enumerations. VBA colours are BGR
// (&HBBGGRR); common.ts converts them to the protocol's RGB at the bridge edge.

type Entry = readonly [name: string, value: number]

function longs(entries: readonly Entry[]): [string, MacroConstValue][] {
	return entries.map(([name, value]) => [name.toLowerCase(), Object.freeze({ type: "number", value, numberType: "long" })])
}

function texts(entries: readonly (readonly [name: string, value: string])[]): [string, MacroConstValue][] {
	return entries.map(([name, value]) => [name.toLowerCase(), Object.freeze({ type: "string", value })])
}

// ---------------------------------------------------------------------------------------------------------------
// VBA

const VBA_TEXT: readonly (readonly [string, string])[] = [
	["vbCrLf", "\r\n"],
	["vbNewLine", "\r\n"],
	["vbCr", "\r"],
	["vbLf", "\n"],
	["vbTab", "\t"],
	["vbBack", "\b"],
	["vbFormFeed", "\f"],
	["vbVerticalTab", "\v"],
	["vbNullChar", "\u0000"],
	["vbNullString", ""]
]

const VBA_LONG: readonly Entry[] = [
	["vbObjectError", -2_147_221_504],
	// MsgBox buttons, icons, defaults and modality.
	["vbOKOnly", 0],
	["vbOKCancel", 1],
	["vbAbortRetryIgnore", 2],
	["vbYesNoCancel", 3],
	["vbYesNo", 4],
	["vbRetryCancel", 5],
	["vbCritical", 16],
	["vbQuestion", 32],
	["vbExclamation", 48],
	["vbInformation", 64],
	["vbDefaultButton1", 0],
	["vbDefaultButton2", 256],
	["vbDefaultButton3", 512],
	["vbDefaultButton4", 768],
	["vbApplicationModal", 0],
	["vbSystemModal", 4096],
	["vbMsgBoxHelpButton", 16_384],
	["vbMsgBoxSetForeground", 65_536],
	["vbMsgBoxRight", 524_288],
	["vbMsgBoxRtlReading", 1_048_576],
	// MsgBox results.
	["vbOK", 1],
	["vbCancel", 2],
	["vbAbort", 3],
	["vbRetry", 4],
	["vbIgnore", 5],
	["vbYes", 6],
	["vbNo", 7],
	// Colours (BGR).
	["vbBlack", 0x000000],
	["vbRed", 0x0000ff],
	["vbGreen", 0x00ff00],
	["vbYellow", 0x00ffff],
	["vbBlue", 0xff0000],
	["vbMagenta", 0xff00ff],
	["vbCyan", 0xffff00],
	["vbWhite", 0xffffff],
	// Compare.
	["vbUseCompareOption", -1],
	["vbBinaryCompare", 0],
	["vbTextCompare", 1],
	["vbDatabaseCompare", 2],
	// VarType.
	["vbEmpty", 0],
	["vbNull", 1],
	["vbInteger", 2],
	["vbLong", 3],
	["vbSingle", 4],
	["vbDouble", 5],
	["vbCurrency", 6],
	["vbDate", 7],
	["vbString", 8],
	["vbObject", 9],
	["vbError", 10],
	["vbBoolean", 11],
	["vbVariant", 12],
	["vbDataObject", 13],
	["vbDecimal", 14],
	["vbByte", 17],
	["vbLongLong", 20],
	["vbUserDefinedType", 36],
	["vbArray", 8192],
	// Days and weeks.
	["vbUseSystemDayOfWeek", 0],
	["vbSunday", 1],
	["vbMonday", 2],
	["vbTuesday", 3],
	["vbWednesday", 4],
	["vbThursday", 5],
	["vbFriday", 6],
	["vbSaturday", 7],
	["vbUseSystem", 0],
	["vbFirstJan1", 1],
	["vbFirstFourDays", 2],
	["vbFirstFullWeek", 3],
	// FormatDateTime.
	["vbGeneralDate", 0],
	["vbLongDate", 1],
	["vbShortDate", 2],
	["vbLongTime", 3],
	["vbShortTime", 4],
	// StrConv.
	["vbUpperCase", 1],
	["vbLowerCase", 2],
	["vbProperCase", 3],
	["vbWide", 4],
	["vbNarrow", 8],
	["vbKatakana", 16],
	["vbHiragana", 32],
	["vbUnicode", 64],
	["vbFromUnicode", 128],
	// Tristate.
	["vbTrue", -1],
	["vbFalse", 0],
	["vbUseDefault", -2],
	// CallByName.
	["vbMethod", 1],
	["vbGet", 2],
	["vbLet", 4],
	["vbSet", 8]
]

// ---------------------------------------------------------------------------------------------------------------
// Office

const OFFICE_LONG: readonly Entry[] = [
	["msoTrue", -1],
	["msoFalse", 0],
	["msoCTrue", 1],
	["msoTriStateMixed", -2],
	["msoTriStateToggle", -3],
	["msoTextOrientationHorizontal", 1],
	["msoTextOrientationUpward", 2],
	["msoTextOrientationDownward", 3],
	["msoTextOrientationVerticalFarEast", 4],
	["msoTextOrientationVertical", 5],
	["msoTextOrientationHorizontalRotatedFarEast", 6]
]

// ---------------------------------------------------------------------------------------------------------------
// Excel

// The values the Excel model reads (excel.ts), by name, so the code and the table cannot disagree.
export const XL = Object.freeze({
	up: -4162,
	down: -4121,
	toLeft: -4159,
	toRight: -4161,
	left: -4131,
	center: -4108,
	right: -4152,
	general: 1,
	fill: 5,
	justify: -4130,
	centerAcrossSelection: 7,
	distributed: -4117,
	top: -4160,
	bottom: -4107,
	none: -4142,
	automatic: -4105,
	solid: 1,
	underlineSingle: 2,
	underlineDouble: -4119,
	underlineSingleAccounting: 4,
	underlineDoubleAccounting: 5,
	ascending: 1,
	descending: 2,
	yes: 1,
	no: 2,
	guess: 0,
	topToBottom: 1,
	leftToRight: 2,
	values: -4163,
	formulas: -4123,
	comments: -4144,
	whole: 1,
	part: 2,
	byRows: 1,
	byColumns: 2,
	next: 1,
	previous: 2,
	a1: 1,
	r1c1: -4150,
	pasteAll: -4104,
	pasteValues: -4163,
	sheetVisible: -1,
	sheetHidden: 0,
	sheetVeryHidden: 2,
	errNull: 2000,
	errDiv0: 2007,
	errValue: 2015,
	errRef: 2023,
	errName: 2029,
	errNum: 2036,
	errNA: 2042,
	rangeValueDefault: 10
})

const EXCEL_LONG: readonly Entry[] = [
	["xlUp", XL.up],
	["xlDown", XL.down],
	["xlToLeft", XL.toLeft],
	["xlToRight", XL.toRight],
	["xlShiftUp", XL.up],
	["xlShiftDown", XL.down],
	["xlShiftToLeft", XL.toLeft],
	["xlShiftToRight", XL.toRight],
	["xlLeft", XL.left],
	["xlCenter", XL.center],
	["xlRight", XL.right],
	["xlGeneral", XL.general],
	["xlFill", XL.fill],
	["xlJustify", XL.justify],
	["xlCenterAcrossSelection", XL.centerAcrossSelection],
	["xlDistributed", XL.distributed],
	["xlTop", XL.top],
	["xlBottom", XL.bottom],
	// XlHAlign and XlVAlign, which recorded macros write.
	["xlHAlignGeneral", XL.general],
	["xlHAlignLeft", XL.left],
	["xlHAlignCenter", XL.center],
	["xlHAlignRight", XL.right],
	["xlHAlignFill", XL.fill],
	["xlHAlignJustify", XL.justify],
	["xlHAlignCenterAcrossSelection", XL.centerAcrossSelection],
	["xlHAlignDistributed", XL.distributed],
	["xlVAlignTop", XL.top],
	["xlVAlignCenter", XL.center],
	["xlVAlignBottom", XL.bottom],
	["xlVAlignJustify", XL.justify],
	["xlVAlignDistributed", XL.distributed],
	["xlNone", XL.none],
	["xlAutomatic", XL.automatic],
	["xlColorIndexNone", XL.none],
	["xlColorIndexAutomatic", XL.automatic],
	["xlSolid", XL.solid],
	["xlUnderlineStyleNone", XL.none],
	["xlUnderlineStyleSingle", XL.underlineSingle],
	["xlUnderlineStyleDouble", XL.underlineDouble],
	["xlUnderlineStyleSingleAccounting", XL.underlineSingleAccounting],
	["xlUnderlineStyleDoubleAccounting", XL.underlineDoubleAccounting],
	["xlAscending", XL.ascending],
	["xlDescending", XL.descending],
	["xlYes", XL.yes],
	["xlNo", XL.no],
	["xlGuess", XL.guess],
	["xlTopToBottom", XL.topToBottom],
	["xlLeftToRight", XL.leftToRight],
	["xlSortNormal", 0],
	["xlSortTextAsNumbers", 1],
	["xlSortOnValues", 0],
	["xlSortColumns", XL.topToBottom],
	["xlSortRows", XL.leftToRight],
	["xlSortValues", 1],
	["xlSortLabels", 2],
	["xlPinYin", 1],
	["xlStroke", 2],
	["xlFormatFromLeftOrAbove", 0],
	["xlFormatFromRightOrBelow", 1],
	["xlValues", XL.values],
	["xlFormulas", XL.formulas],
	["xlComments", XL.comments],
	["xlWhole", XL.whole],
	["xlPart", XL.part],
	["xlByRows", XL.byRows],
	["xlByColumns", XL.byColumns],
	["xlNext", XL.next],
	["xlPrevious", XL.previous],
	["xlA1", XL.a1],
	["xlR1C1", XL.r1c1],
	["xlPasteAll", XL.pasteAll],
	["xlPasteValues", XL.pasteValues],
	["xlPasteFormats", -4122],
	["xlPasteFormulas", -4123],
	["xlPasteComments", XL.comments],
	["xlPasteValidation", 6],
	["xlPasteAllExceptBorders", 7],
	["xlPasteColumnWidths", 8],
	["xlPasteFormulasAndNumberFormats", 11],
	["xlPasteValuesAndNumberFormats", 12],
	["xlPasteAllUsingSourceTheme", 13],
	["xlPasteAllMergingConditionalFormats", 14],
	["xlPasteSpecialOperationNone", XL.none],
	["xlPasteSpecialOperationAdd", 2],
	["xlPasteSpecialOperationSubtract", 3],
	["xlPasteSpecialOperationMultiply", 4],
	["xlPasteSpecialOperationDivide", 5],
	["xlCopy", 1],
	["xlCut", 2],
	["xlCalculationAutomatic", -4105],
	["xlCalculationManual", -4135],
	["xlCalculationSemiautomatic", 2],
	["xlSheetVisible", XL.sheetVisible],
	["xlSheetHidden", XL.sheetHidden],
	["xlSheetVeryHidden", XL.sheetVeryHidden],
	["xlWorksheet", -4167],
	["xlChart", -4109],
	["xlErrNull", XL.errNull],
	["xlErrDiv0", XL.errDiv0],
	["xlErrValue", XL.errValue],
	["xlErrRef", XL.errRef],
	["xlErrName", XL.errName],
	["xlErrNum", XL.errNum],
	["xlErrNA", XL.errNA],
	["xlRangeValueDefault", XL.rangeValueDefault]
]

// Excel's default 56-colour palette (ColorIndex 1-56), as RGB (0xRRGGBB).
export const EXCEL_PALETTE: readonly number[] = Object.freeze([
	0x000000, 0xffffff, 0xff0000, 0x00ff00, 0x0000ff, 0xffff00, 0xff00ff, 0x00ffff, 0x800000, 0x008000, 0x000080, 0x808000, 0x800080,
	0x008080, 0xc0c0c0, 0x808080, 0x9999ff, 0x993366, 0xffffcc, 0xccffff, 0x660066, 0xff8080, 0x0066cc, 0xccccff, 0x000080, 0xff00ff,
	0xffff00, 0x00ffff, 0x800080, 0x800000, 0x008080, 0x0000ff, 0x00ccff, 0xccffff, 0xccffcc, 0xffff99, 0x99ccff, 0xff99cc, 0xcc99ff,
	0xffcc99, 0x3366ff, 0x33cccc, 0x99cc00, 0xffcc00, 0xff9900, 0xff6600, 0x666699, 0x969696, 0x003366, 0x339966, 0x003300, 0x333300,
	0x993300, 0x993366, 0x333399, 0x333333
])

// Intrinsics every host has: VBA's and Office's.
export const MACRO_COMMON_INTRINSICS: ReadonlyMap<string, MacroConstValue> = new Map<string, MacroConstValue>([
	...texts(VBA_TEXT),
	...longs(VBA_LONG),
	...longs(OFFICE_LONG)
])

// The Excel host's intrinsics: the common ones and Excel's.
export const MACRO_EXCEL_INTRINSICS: ReadonlyMap<string, MacroConstValue> = new Map<string, MacroConstValue>([
	...MACRO_COMMON_INTRINSICS,
	...longs(EXCEL_LONG)
])
